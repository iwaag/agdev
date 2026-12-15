// The deletion pass (fixes/longtask_board p3, docs/storage.md *Lifetime*). Once
// an hour the service deletes the runs that are due (discard.ts `judge`): finished
// runs past their workflow's keep, stale and shell copies past theirs. One run
// at a time, with a pause; at most PASS_LIMIT a pass; skipped while the host is
// loaded; stopped when a refresh of the observation became slow (R5).
//
// A due run that is refused is remembered with its reasons under the stat of its
// manifest and record, and tried again only when one of them changes. A refusal
// older than a day is a problem of its workspace (`discard-refused`).
//
// Switch: `<area>/.local/discard-pass.json` `"enabled": false` (it survives a
// release; agdevctl rewrites the service's environment), or WFE_NO_DISCARD_PASS=1.
import { cpus, loadavg } from 'node:os'
import { mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ID_PATTERN, KEEP_DEFAULT_MS } from '../shared/model.ts'
import { RUN_ID, runFolder, type RunRef } from '../shared/run.ts'
import { discardRun, judge, keepsOf, isDue, STALE_MS, sweepDeleting, type DiscardResult } from './discard.ts'
import type { ExecStore } from './exec.ts'
import { atomicWrite } from './files.ts'
import { loadRegistry } from './registry.ts'
import { copiesRootOf, copyDir } from './runspace.ts'
import type { Workspace } from './workspace.ts'

export const PASS_BY = 'discard-pass'
export const PASS_EVERY_MS = 3600_000
export const FIRST_PASS_MS = 10 * 60_000
export const PASS_LIMIT = 20
export const PAUSE_MS = 5_000
export const LOAD_BOUND = 0.75 // of the CPUs, one-minute load
export const SLOW_REFRESH_MS = 5_000
export const REFUSED_PROBLEM_MS = 24 * 3600_000

export interface Refusal { key: string; since: string; at: string; reasons: string[] }
export interface PassState {
  schema: 'ag.wfe-discard-pass.v1'
  enabled: boolean
  lastPass: { at: string; ended: string; deleted: number; refused: number; due: number; skipped: string | null } | null
  refused: Record<string, Record<string, Refusal>> // workspace -> "<wf>/<run>" -> refusal
}

export const stateFile = (area: string) => join(area, '.local', 'discard-pass.json')
export async function readState(area: string): Promise<PassState> {
  try {
    const s = JSON.parse(await readFile(stateFile(area), 'utf8')) as PassState
    if (s?.schema === 'ag.wfe-discard-pass.v1') return { ...s, enabled: s.enabled !== false, refused: s.refused ?? {} }
  } catch { /* none yet */ }
  return { schema: 'ag.wfe-discard-pass.v1', enabled: true, lastPass: null, refused: {} }
}
export async function writeState(area: string, s: PassState) {
  await mkdir(dirname(stateFile(area)), { recursive: true })
  await atomicWrite(stateFile(area), `${JSON.stringify(s, null, 1)}\n`)
}
export const enabled = async (area: string) => !process.env.WFE_NO_DISCARD_PASS && (await readState(area)).enabled

const sig = async (p: string) => { const s = await stat(p).catch(() => null); return s ? `${s.size}:${s.mtimeMs}` : '-' }
const recordFile = (ws: Workspace, ref: RunRef) => join(copyDir(ws, ref), 'record', runFolder(ref), 'run.json')
const treeRecordFile = (ws: Workspace, ref: RunRef) => join(copyDir(ws, ref), 'source', runFolder(ref), 'run.json')
const keyOf = async (ws: Workspace, ref: RunRef) => `${await sig(join(copyDir(ws, ref), 'copy.json'))}|${await sig(recordFile(ws, ref))}|${await sig(treeRecordFile(ws, ref))}`

// The run folders of a workspace, by directory names only.
export async function folders(ws: Workspace): Promise<RunRef[]> {
  const root = copiesRootOf(ws.shared)
  const out: RunRef[] = []
  for (const wf of (await readdir(root, { withFileTypes: true }).catch(() => [])).filter(d => d.isDirectory() && ID_PATTERN.test(d.name)).map(d => d.name).sort()) {
    for (const d of (await readdir(join(root, wf), { withFileTypes: true }).catch(() => [])).filter(d => d.isDirectory() && RUN_ID.test(d.name)).map(d => d.name).sort()) out.push({ workflow: wf, run: d })
  }
  return out
}

// Cheap first look: a run whose record (or, without one, its manifest) is
// younger than the shortest age that could make it due is skipped unread. The
// age is the record's, as `judge` takes it; a manifest changes for storage reasons.
async function youngest(ws: Workspace, ref: RunRef): Promise<number> {
  const ms = await Promise.all([recordFile(ws, ref), treeRecordFile(ws, ref)].map(p => stat(p).then(s => s.mtimeMs, () => 0)))
  const rec = Math.max(...ms)
  return rec || (await stat(join(copyDir(ws, ref), 'copy.json')).then(s => s.mtimeMs, () => 0))
}

export interface PassContext {
  exec: ExecStore
  area: string
  registryFile: string
  slowRefresh?: () => boolean
  log?: (line: string) => void
  limit?: number
  pauseMs?: number
  dryRun?: boolean
  workspace?: string
  ignoreLoad?: boolean
  now?: () => number
}
export interface PassResult { deleted: DiscardResult[]; refused: DiscardResult[]; due: number; skipped: string | null; dryRun: boolean; perWorkspace: Record<string, { deleted: number; refused: number; due: number; kept: number }> }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms)) // not unref: a CLI pass must not end while it pauses

export async function discardPass(o: PassContext): Promise<PassResult> {
  const now = o.now ?? Date.now
  const log = o.log ?? (() => {})
  const started = new Date(now()).toISOString()
  const state = await readState(o.area)
  const result: PassResult = { deleted: [], refused: [], due: 0, skipped: null, dryRun: !!o.dryRun, perWorkspace: {} }
  const load = loadavg()[0], bound = LOAD_BOUND * Math.max(1, cpus().length)
  if (!o.ignoreLoad && load > bound) result.skipped = `load ${load.toFixed(1)} above ${bound.toFixed(1)}`
  const limit = o.limit ?? PASS_LIMIT
  const reg = await loadRegistry(o.registryFile)
  if (!result.skipped) {
    outer: for (const w of reg.workspaces) {
      if (o.workspace && w.id !== o.workspace) continue
      let ws: Workspace
      try { ws = await o.exec.workspace(w.id) } catch { continue }
      const per = result.perWorkspace[w.id] = { deleted: 0, refused: 0, due: 0, kept: 0 }
      if (!o.dryRun) await sweepDeleting(ws).catch(() => null)
      const keeps = await keepsOf(ws)
      const memo = state.refused[w.id] ?? {}
      const keep: Record<string, Refusal> = {}
      for (const ref of await folders(ws)) {
        const k = `${ref.workflow}/${ref.run}`
        const shortest = Math.min(keeps.get(ref.workflow) ?? KEEP_DEFAULT_MS, STALE_MS)
        if (now() - await youngest(ws, ref) < shortest) { per.kept++; continue }
        const j = await judge(o.exec, ws, ref, { keeps, now: now() }).catch(() => null)
        if (!j || !isDue(j, now())) { per.kept++; continue }
        const rkey = await keyOf(ws, ref)
        const known = memo[k]
        if (known && known.key === rkey && !o.dryRun) { keep[k] = known; per.kept++; continue }
        result.due++; per.due++
        if (result.deleted.length + result.refused.length >= limit) continue
        if (o.slowRefresh?.()) { result.skipped = `a refresh of the observation took over ${SLOW_REFRESH_MS / 1000} s`; if (Object.keys(memo).length) state.refused[w.id] = { ...memo, ...keep }; break outer }
        const r = await discardRun(o.exec, ws, ref, { by: PASS_BY, dryRun: o.dryRun, keeps }).catch(e => ({ ref: k, workspace: w.id, outcome: 'failed' as const, kind: j.kind, due: j.due, reasons: [(e as Error).message] }))
        if (r.outcome === 'deleted' || r.outcome === 'dry-run') {
          result.deleted.push(r); per.deleted++
          log(`discard: ${o.dryRun ? 'would delete' : 'deleted'} ${w.id}/${k} (${r.kind}, due ${r.due})${r.branches?.some(b => b.result.startsWith('failed')) ? `; branches: ${r.branches.filter(b => b.result.startsWith('failed')).map(b => `${b.branch} ${b.result}`).join('; ')}` : ''}`)
        } else {
          result.refused.push(r); per.refused++
          keep[k] = { key: await keyOf(ws, ref), since: known?.since ?? new Date(now()).toISOString(), at: new Date(now()).toISOString(), reasons: r.reasons }
          log(`discard: ${w.id}/${k} is due and was ${r.outcome}: ${r.reasons.join('; ') || '(no reason given)'}`)
        }
        if (!o.dryRun) await sleep(o.pauseMs ?? PAUSE_MS)
      }
      if (!o.dryRun) { if (Object.keys(keep).length) state.refused[w.id] = keep; else delete state.refused[w.id] }
    }
  }
  if (!o.dryRun) {
    const fresh = await readState(o.area) // the switch may have changed meanwhile
    fresh.refused = state.refused
    fresh.lastPass = { at: started, ended: new Date(now()).toISOString(), deleted: result.deleted.length, refused: result.refused.length, due: result.due, skipped: result.skipped }
    await writeState(o.area, fresh).catch(e => log(`discard: its state cannot be written: ${(e as Error).message}`))
  }
  return result
}

// Workspace problems for the observation: due runs refused for over a day.
export function refusedProblems(s: PassState, now = Date.now()): { code: string; message: string }[] {
  const out: { code: string; message: string }[] = []
  for (const [ws, runs] of Object.entries(s.refused)) {
    const old = Object.entries(runs).filter(([, r]) => now - Date.parse(r.since) > REFUSED_PROBLEM_MS)
    if (!old.length) continue
    out.push({ code: 'discard-refused', message: `workspace ${ws}: ${old.length} finished run(s) are due for deletion and cannot be deleted: ${old.slice(0, 3).map(([k, r]) => `${k} (${r.reasons[0] ?? 'no reason'})`).join('; ')}${old.length > 3 ? '; …' : ''} (agdev core runs storage --workspace ${ws})` })
  }
  return out
}

// The service's loop: the first pass FIRST_PASS_MS after the start, then every
// PASS_EVERY_MS after the last one ended. One pass at a time; the switch is read each time.
export class DiscardLoop {
  private timer: NodeJS.Timeout | null = null
  private running = false
  private readonly o: PassContext
  constructor(o: PassContext) { this.o = o }
  start() { this.schedule(FIRST_PASS_MS) }
  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null }
  private schedule(ms: number) {
    this.timer = setTimeout(() => { this.timer = null; void this.pass() }, ms)
    this.timer.unref?.()
  }
  async pass(): Promise<PassResult | null> {
    if (this.running) return null
    this.running = true
    try {
      if (!(await enabled(this.o.area))) return null
      const r = await discardPass(this.o)
      if (r.deleted.length || r.refused.length || r.skipped) this.o.log?.(`discard pass: ${r.deleted.length} deleted, ${r.refused.length} refused, ${r.due} due${r.skipped ? `; stopped: ${r.skipped}` : ''}`)
      return r
    } catch (e) {
      this.o.log?.(`discard pass failed: ${(e as Error).message}`)
      return null
    } finally {
      this.running = false
      this.schedule(PASS_EVERY_MS)
    }
  }
}
