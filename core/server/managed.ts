// fixes/stall p6 (docs/observation.md *Managed process cleanup*, docs/workers.md *Managed processes*): the
// worker-level projection of managed processes. One function, read by the observation (`managedProcesses`),
// `agdev core exec processes` and `agdev core process inspect`, so they agree on the same revision and the
// same evidence age. It reads what each worker's last heartbeat carried (`facts.managed`) and the coordinator's
// cleanup repair receipts; it never signals, and it never infers a process's state from absence.
//
// Raw command lines, environment, paths, tokens and exception text stay on the worker: a summary never carries
// them, and this projection drops the work outcome's free-text detail.

export const STALE_SECONDS = 120
// A scan older than this (the worker scans every 10 s and reports at least every 15 s) is stale evidence.
export const SCAN_STALE_SECONDS = 60
export const REPAIR_VALID_SECONDS = 600

export type Evidence = 'ok' | 'stale' | 'unavailable' | 'unsupported' | 'incomplete'

export interface Inspection { at?: string | null; generation?: number | null; lastSuccess?: string | null; complete?: boolean | null; status?: string; problem?: string | null; failedAt?: string | null; everyMs?: number; reportMs?: number }
export interface InstanceFacts {
  id: string; launch?: string; receipt?: string; scope: string; name?: string | null; state: string; revision?: number; deadline?: string | null; created?: string | null; started?: string | null; ended?: string | null; grace?: number | null
  owner?: { workspace?: string | null; workflow?: string | null; run?: string | null; node?: string | null; attempt?: string | null; worker?: string | null; uid?: string | null }
  ready?: { at?: string; how?: string; seconds?: number } | null // fixes/stall p7: a presentation's readiness acknowledgment
  present?: { receipt?: string | null } | null
  containment?: { kind?: string } | null; outcome?: { work?: string; exit?: number | null } | null; cleanup?: { state?: string; detail?: string; at?: string } | null; cleanupNow?: { state?: string; detail?: string; at?: string } | null
  delivery?: { state?: string } | null; stop?: { reason?: string; at?: string | null; kind?: string } | null
  repair?: { receipt?: string; incident?: string; state?: string; result?: string; action?: string; before?: number; after?: number; at?: string; claimed?: string; generation?: number | null; acked?: string } | null
  inspected?: { boot?: string; supervisor?: string; workload?: string; survivors?: number | null } | null
  problem?: string
}
export interface ManagedFactsLike { at?: string; status?: string; capabilities?: Record<string, unknown> | null; inspection?: Inspection; instances?: InstanceFacts[] }
export interface WorkerLike { id: string; label?: string | null; ageSeconds?: number | null; facts?: { managed?: ManagedFactsLike } | null }
export interface RepairRow { receipt: string; incident: string; worker: string; handle: string; launch: string; expect_revision: number; reason: string; actor: string; state: string; code: string | null; detail: string | null; outcome: string | null; requested: string; valid_until: string; dispatched: string | null; updated: string }

export interface ProjectedInstance {
  worker: string; handle: string; launch: string | null; revision: number | null; scope: string; name: string | null; state: string
  owner: { workspace: string | null; workflow: string | null; run: string | null; node: string | null; attempt: string | null }; runUid: string | null
  presentation: { receipt: string | null; ready: string | null } | null // fixes/stall p7: a native review window
  lifetime: { created: string | null; started: string | null; ended: string | null; deadline: string | null; graceSeconds: number | null }
  containment: string | null; stop: { reason: string | null; at: string | null; kind: string | null } | null
  ownership: { boot: string | null; supervisor: string | null; workload: string | null; survivors: number | null } | null
  work: { state: string | null; exit: number | null }; cleanup: { state: string | null; detail: string | null; at: string | null } | null
  cleanupNow: { state: string | null; detail: string | null; at: string | null } | null; delivery: string | null
  repair: InstanceFacts['repair'] | null; request: { receipt: string; state: string; code: string | null; incident: string; requested: string; validUntil: string; dispatched: string | null } | null
  problem: string | null
}
export interface ProjectedWorker {
  worker: string; label: string | null; heartbeatAgeSeconds: number | null; evidence: Evidence; why: string | null; durableJobs: boolean | null
  inspection: { at: string | null; generation: number | null; lastSuccess: string | null; ageSeconds: number | null; complete: boolean | null; status: string | null; problem: string | null; everyMs: number | null; reportMs: number | null } | null
  instances: ProjectedInstance[]
}

const ageOf = (at: string | null | undefined, now: number) => { const t = at ? Date.parse(at) : NaN; return Number.isNaN(t) ? null : Math.round((now - t) / 100) / 10 }

// The evidence a worker's last report gives, in the order a monitor must respect: a worker that cannot report
// managed processes, a host without a recent heartbeat, a scan that failed or is old, a scan that could not
// read every record. Only `ok` supports an action.
export function evidenceOf(w: WorkerLike, now = Date.now()): { evidence: Evidence; why: string | null } {
  const m = w.facts?.managed
  const age = typeof w.ageSeconds === 'number' ? w.ageSeconds : null
  if (!m) return { evidence: 'unsupported', why: 'this worker reports no managed processes (its release predates fixes/stall p5, or it has not reported yet)' }
  if (age === null || age > STALE_SECONDS) return { evidence: 'unavailable', why: `no heartbeat for ${age === null ? '?' : Math.round(age)} s: the last report is shown but may be out of date` }
  const i = m.inspection
  if (!i || !i.generation) return { evidence: 'unsupported', why: 'this worker reports no inspection generation (its release predates fixes/stall p6): evidence only, nothing is acted on' }
  if (i.status === 'error') return { evidence: 'stale', why: `the last scan failed (${i.problem ?? 'unknown'} at ${i.failedAt ?? '?'}); the observations of ${i.lastSuccess ?? 'no successful scan'} are shown` }
  const sa = ageOf(i.at, now)
  if (sa === null || sa > SCAN_STALE_SECONDS) return { evidence: 'stale', why: `the last successful scan is ${sa ?? '?'} s old` }
  if (i.complete === false) return { evidence: 'incomplete', why: i.problem ?? 'a record could not be read' }
  return { evidence: 'ok', why: null }
}

export function projectWorker(w: WorkerLike, o: { repairs?: RepairRow[]; runUid?: (ws: string, wf: string, run: string) => string | null; now?: number } = {}): ProjectedWorker {
  const now = o.now ?? Date.now()
  const m = w.facts?.managed
  const { evidence, why } = evidenceOf(w, now)
  const i = m?.inspection
  const caps = m?.capabilities as { durable?: boolean; selfTest?: unknown } | null | undefined
  const reqs = (o.repairs ?? []).filter(r => r.worker === w.id)
  const instances = (m?.instances ?? []).map((x): ProjectedInstance => {
    const ow = x.owner ?? {}
    const req = reqs.filter(r => r.handle === x.id && (!x.launch || r.launch === x.launch)).at(-1) ?? null
    const cl = (c: InstanceFacts['cleanup']) => c ? { state: c.state ?? null, detail: c.detail ?? null, at: c.at ?? null } : null
    return {
      worker: w.id, handle: x.id, launch: x.launch ?? null, revision: typeof x.revision === 'number' ? x.revision : null, scope: x.scope, name: x.name ?? null, state: x.state,
      owner: { workspace: ow.workspace ?? null, workflow: ow.workflow ?? null, run: ow.run ?? null, node: ow.node ?? null, attempt: ow.attempt ?? null },
      // fixes/stall p7: the creation identity the record carries (resolved durably by WFE when it opened a window) is
      // used first; P6 found null here for a completed run outside the active snapshot.
      runUid: ow.uid ?? (ow.workspace && ow.workflow && ow.run && o.runUid ? o.runUid(ow.workspace, ow.workflow, ow.run) : null),
      presentation: x.scope === 'presentation' ? { receipt: x.present?.receipt ?? null, ready: x.ready?.at ?? null } : null,
      lifetime: { created: x.created ?? null, started: x.started ?? null, ended: x.ended ?? null, deadline: x.deadline ?? null, graceSeconds: typeof x.grace === 'number' ? x.grace : null },
      containment: x.containment?.kind ?? null,
      stop: x.stop ? { reason: x.stop.reason ?? null, at: x.stop.at ?? null, kind: x.stop.kind ?? null } : null,
      ownership: x.inspected ? { boot: x.inspected.boot ?? null, supervisor: x.inspected.supervisor ?? null, workload: x.inspected.workload ?? null, survivors: x.inspected.survivors === undefined ? null : x.inspected.survivors } : null,
      work: { state: x.outcome?.work ?? null, exit: x.outcome?.exit ?? null },
      cleanup: cl(x.cleanup), cleanupNow: cl(x.cleanupNow ?? x.cleanup), delivery: x.delivery?.state ?? null,
      repair: x.repair ?? null,
      request: req ? { receipt: req.receipt, state: req.state, code: req.code, incident: req.incident, requested: req.requested, validUntil: req.valid_until, dispatched: req.dispatched } : null,
      problem: x.state === 'unreadable' ? (x.problem ?? 'unreadable') : null,
    }
  })
  return {
    worker: w.id, label: w.label ?? null, heartbeatAgeSeconds: typeof w.ageSeconds === 'number' ? Math.round(w.ageSeconds * 10) / 10 : null, evidence, why,
    durableJobs: m ? (caps?.selfTest ? !!caps.durable : null) : null,
    inspection: i ? { at: i.at ?? null, generation: i.generation ?? null, lastSuccess: i.lastSuccess ?? null, ageSeconds: ageOf(i.at, now), complete: i.complete ?? null, status: i.status ?? null, problem: i.problem ?? null, everyMs: i.everyMs ?? null, reportMs: i.reportMs ?? null } : null,
    instances,
  }
}

// What a guarded repair of one instance would do now, or why none may be requested (the blockers). The worker
// decides again under its lock; this is the inspection a recovery agent acts on.
export interface Proposal { operation: 'stop-due' | 'clean-survivors' | 'record-disappearance' | 'none'; why: string; blockers: string[]; target: { worker: string; handle: string; launch: string | null; expectRevision: number | null; generation: number | null } }
export function proposeRepair(pw: ProjectedWorker, x: ProjectedInstance, now = Date.now()): Proposal {
  const target = { worker: pw.worker, handle: x.handle, launch: x.launch, expectRevision: x.revision, generation: pw.inspection?.generation ?? null }
  const blockers: string[] = []
  if (pw.evidence !== 'ok') blockers.push(`evidence ${pw.evidence}: ${pw.why}`)
  if (!x.launch || x.revision === null) blockers.push('the instance reports no launch identity or revision')
  if (x.problem) blockers.push(`the record cannot be read on the worker (${x.problem})`)
  if (x.repair?.state === 'claimed') blockers.push(`a repair is in progress (${x.repair.receipt})`)
  if (x.request && ['requested'].includes(x.request.state)) blockers.push(`a repair is already requested (${x.request.receipt}, ${x.request.state})`)
  const none = (why: string): Proposal => ({ operation: 'none', why, blockers, target })
  if (x.state === 'ended') {
    const c = x.cleanupNow?.state
    if (c === 'verified') return none(`ended (${x.work.state}) and its cleanup is verified${x.repair?.state === 'done' ? ` (repair ${x.repair.receipt})` : ''}: nothing to repair`)
    if (x.repair?.state === 'done' && x.repair.result !== 'verified') blockers.push(`repair ${x.repair.receipt} already ran (${x.repair.action} → ${x.repair.result}): another automatic retry would repeat it; the owners decide`)
    const s = x.ownership?.survivors
    if (s === null || s === undefined) { blockers.push('the owned processes could not be listed in the last scan: unproven ownership'); return none(`ended with cleanup ${c ?? 'unknown'}; survivors unknown`) }
    if (s === 0) return { operation: 'record-disappearance', why: `ended with cleanup ${c}; the last scan found no owned process: the worker verifies and records that without a signal`, blockers, target }
    return { operation: 'clean-survivors', why: `ended with cleanup ${c}; ${s} owned process(es) remain in the last scan`, blockers, target }
  }
  if (x.state === 'unreadable') return none('the record cannot be read on the worker')
  if (!x.stop) return none(x.scope === 'presentation' ? `${x.state} (presentation): an open review window with no stop due; its lifetime is respected (protected)` : `${x.state} (${x.scope}) with no stop due: its lifetime is respected (a live attempt process, a durable job, a reservation)`)
  const grace = (x.lifetime.graceSeconds ?? 10) + 2 * ((pw.inspection?.everyMs ?? 10000) / 1000) + (pw.inspection?.reportMs ?? 15000) / 1000
  const since = x.stop.at ? Date.parse(x.stop.at) : NaN
  if (Number.isNaN(since)) blockers.push('the stop obligation has no time')
  else if ((now - since) / 1000 < grace) blockers.push(`the stop is due since ${x.stop.at}; the worker's own stop has ${Math.round(grace)} s (grace, two scans and a report) before a repair`)
  return { operation: 'stop-due', why: `${x.state}; a stop is due (${x.stop.kind}: ${x.stop.reason}) since ${x.stop.at}`, blockers, target }
}

export const cleanupReceipt = (incident: string, worker: string, handle: string, launch: string) => `cleanup:${incident}:${worker}/${handle}#${launch}`
