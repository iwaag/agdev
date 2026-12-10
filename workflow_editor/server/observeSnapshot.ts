// The shared observation (fixes/longtask_board p1, design D6–D8): the WFE
// server keeps the last whole observation (default scope, no terminal runs)
// and refreshes it in the background, one refresh at a time, the next one
// REFRESH_MS after the last ended. Every reader is served from it with its
// age; `maxAge` says how old an answer may be. Named runs and terminal
// readings are not served from here: they are computed directly.
import type { ExecStore } from './exec.ts'
import { Observer, type Observation, type ObservedRun } from './observe.ts'

export const REFRESH_MS = 15_000
export const WAIT_MS = 10_000 // how long a reader waits for a refresh before it is served the old one
export const FULL_EVERY_MS = 24 * 3600_000 // the daily refresh that ignores the settled index (D6)

export interface SnapshotMeta { computedAt: string | null; ageSeconds: number | null; durationMs: number | null; refreshing: boolean; lastError: string | null; full: boolean }
export type Served = Observation & { snapshot: SnapshotMeta }

// view=work (D8): what is in progress.
export const WORK_SITUATIONS = new Set(['executing', 'stopping', 'due', 'not-started', 'interrupted', 'unknown'])
export const isWork = (r: ObservedRun) => !!r.queue.job || !!r.attempts.open || r.process?.state === 'launching' || r.process?.state === 'running' || WORK_SITUATIONS.has(r.situation ?? '')

export class ObservationSnapshot {
  private current: { obs: Observation; started: number; ended: number; full: boolean } | null = null
  private inflight: { started: number; done: Promise<void> } | null = null
  private lastError: string | null = null
  private lastFull = 0
  private timer: NodeJS.Timeout | null = null
  private stopped = false
  private readonly observer: Observer
  private readonly area: string | null
  constructor(exec: ExecStore | null, registryFile: string) { this.observer = new Observer(exec, registryFile); this.area = exec?.ctx.area ?? null }

  start() { if (!this.timer && !this.inflight) void this.refresh() }
  stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer) }

  // One refresh at a time; asking while one runs joins it.
  refresh(): Promise<void> {
    if (this.inflight) return this.inflight.done
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    const started = Date.now()
    const full = started - this.lastFull >= FULL_EVERY_MS
    const done = (async () => {
      try {
        const obs = await this.observer.observe({ index: full ? 'full' : 'use' })
        this.current = { obs, started, ended: Date.now(), full }
        if (full) this.lastFull = started
        this.lastError = null
      } catch (e) {
        this.lastError = `${new Date().toISOString()}: ${(e as Error).message}`
      } finally {
        this.inflight = null
        if (!this.stopped) { this.timer = setTimeout(() => { this.timer = null; void this.refresh() }, REFRESH_MS); this.timer.unref?.() }
      }
    })()
    this.inflight = { started, done }
    return done
  }

  meta(now = Date.now()): SnapshotMeta {
    const c = this.current
    return { computedAt: c ? new Date(c.ended).toISOString() : null, ageSeconds: c ? Math.round((now - c.ended) / 100) / 10 : null, durationMs: c ? c.ended - c.started : null, refreshing: !!this.inflight, lastError: this.lastError, full: c?.full ?? false }
  }

  // The snapshot no older than `maxAge` seconds when a refresh gives one
  // within WAIT_MS; else the old one, said to be old. `maxAge` 0: a refresh
  // that began after the request. Null only before the first refresh ended.
  async get(maxAge: number): Promise<Served | null> {
    const asked = Date.now()
    const fresh = () => !!this.current && (maxAge <= 0 ? this.current.started >= asked : asked - this.current.ended <= maxAge * 1000)
    if (!fresh()) {
      const wait = (async () => {
        if (maxAge <= 0 && this.inflight && this.inflight.started < asked) await this.inflight.done
        if (!fresh()) await this.refresh()
      })()
      await Promise.race([wait, new Promise(r => setTimeout(r, WAIT_MS).unref?.())])
    }
    const c = this.current
    if (!c) return null
    const meta = this.meta()
    const problems = [...c.obs.problems]
    if (this.lastError) problems.push({ code: 'snapshot-error', message: `the last refresh of the observation failed (${this.lastError}); this snapshot is from ${meta.computedAt}` })
    // fixes/longtask_board p3: finished runs due for deletion and refused for a day.
    try {
      const { readState, refusedProblems } = await import('./discardPass.ts')
      if (this.area) problems.push(...refusedProblems(await readState(this.area)))
    } catch { /* the rule's state is context, never a failure of the observation */ }
    if (!fresh()) problems.push({ code: 'snapshot-stale', message: `no refresh ended within ${WAIT_MS / 1000} s; this snapshot is ${meta.ageSeconds} s old (asked: at most ${maxAge} s)` })
    return { ...c.obs, problems, snapshot: meta }
  }
}

// One snapshot per server process.
let shared: ObservationSnapshot | null = null
export function observationSnapshot(exec: ExecStore | null, registryFile: string): ObservationSnapshot {
  shared ??= new ObservationSnapshot(exec, registryFile)
  return shared
}

// A projection of the snapshot: one workspace and/or the work view. The run objects are the same.
export function project(s: Served, o: { workspace?: string; view?: string }): Served {
  let runs = s.runs
  if (o.workspace) runs = runs.filter(r => r.identity.workspace === o.workspace)
  if (o.view === 'work') runs = runs.filter(isWork)
  const out: Served = { ...s, runs, workspaces: o.workspace ? s.workspaces.filter(w => w.id === o.workspace) : s.workspaces }
  if (o.view === 'work') delete (out as Partial<Served>).workspaces
  return out
}
