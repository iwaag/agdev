// An opt-in timing breakdown of one observation (fixes/longtask_board p1):
// where the time of `Observer.observe()` goes, per phase, and what the runs
// it looked at turned out to be. On with AGDEV_OBSERVE_PROFILE=1 (the CLI,
// or the server's environment) or `?profile=1` on GET /api/observe; the
// answer then carries `profile`. It reads nothing and changes nothing; off,
// it costs one AsyncLocalStorage lookup per timed call.
import { AsyncLocalStorage } from 'node:async_hooks'

export interface ObserveProfile {
  totalMs: number
  phases: Record<string, { ms: number; calls: number }>
  counts: Record<string, number>
  workspaces: Record<string, { refs: number; settled: number; unsettled: number; ms: number; situations: Record<string, number> }>
}

export class Profiler {
  readonly started = performance.now()
  readonly phases: ObserveProfile['phases'] = {}
  readonly counts: ObserveProfile['counts'] = {}
  readonly workspaces: ObserveProfile['workspaces'] = {}
  add(phase: string, ms: number) { const p = this.phases[phase] ??= { ms: 0, calls: 0 }; p.ms += ms; p.calls++ }
  count(name: string, n = 1) { this.counts[name] = (this.counts[name] ?? 0) + n }
  result(): ObserveProfile {
    const round = (x: number) => Math.round(x * 10) / 10
    return {
      totalMs: round(performance.now() - this.started),
      phases: Object.fromEntries(Object.entries(this.phases).sort((a, b) => b[1].ms - a[1].ms).map(([k, v]) => [k, { ms: round(v.ms), calls: v.calls }])),
      counts: this.counts,
      workspaces: Object.fromEntries(Object.entries(this.workspaces).sort((a, b) => b[1].ms - a[1].ms).map(([k, v]) => [k, { ...v, ms: round(v.ms) }])),
    }
  }
}

const store = new AsyncLocalStorage<Profiler>()
export const profileOn = () => process.env.AGDEV_OBSERVE_PROFILE === '1'
export const currentProfile = () => store.getStore()
export function withProfile<T>(p: Profiler | undefined, f: () => Promise<T>): Promise<T> { return p ? store.run(p, f) : f() }

// Times `f` under `phase` when a profile is being taken.
export async function timed<T>(phase: string, f: () => Promise<T> | T): Promise<T> {
  const p = store.getStore()
  if (!p) return f()
  const t = performance.now()
  try { return await f() } finally { p.add(phase, performance.now() - t) }
}
export function timedSync<T>(phase: string, f: () => T): T {
  const p = store.getStore()
  if (!p) return f()
  const t = performance.now()
  try { return f() } finally { p.add(phase, performance.now() - t) }
}
