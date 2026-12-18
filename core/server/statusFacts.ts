// What the execution host knows of a run, for its status (shared/status.ts):
// the queued job and its admission, a recovery on it (fixes/run-status-gaps),
// and whether its saved work reaches its branch. One reading for the run
// list, the run view, conversations and `agdev core run show`.
import type { RunRecord, RunRef } from '../shared/run.ts'
import { deliveryOf, type StatusFacts } from '../shared/status.ts'
import type { ExecStore } from './exec.ts'

export function hostFacts(exec: ExecStore, workspace: string, ref: RunRef, rec: Pick<RunRecord, 'control'> & Partial<Pick<RunRecord, 'delegations'>>, rows = exec.runRows(workspace, ref)): Pick<StatusFacts, 'job' | 'recovery' | 'delivery' | 'deliveries'> {
  const j = rows.jobs.find(x => x.state === 'queued' || x.state === 'claimed') ?? null
  const coordinated = !!exec.workers().coordination
  const hold = rec.control.hold
  return {
    job: j && { state: j.state as 'queued' | 'claimed', reason: j.reason, ...(coordinated ? { decision: j.decision ?? null, deferUntil: j.defer_until ?? null } : {}) },
    recovery: hold && hold.kind !== 'stopped' ? exec.recoveryOf(workspace, ref, hold.since) : null,
    delivery: deliveryOf(rows),
    // fixes/stall p1: the delivery journal's facts of the run's open direct delegations.
    ...(rec.delegations && Object.keys(rec.delegations).length ? { deliveries: (() => { try { return exec.delegate.deliveryFacts(rec as Pick<RunRecord, 'delegations'>) } catch { return undefined } })() } : {}),
  }
}
