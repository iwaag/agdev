// The workflow observation (observer p3, docs/observation.md): a read-only
// snapshot of every run this host knows, for monitors that must tell work
// that moves from work that waits legitimately and work that stopped.
//
// It reads the same authorities every other entrance reads — the registry,
// each run's live record through `runSpace`, the executor's store, the
// attempt's log on this host — and changes none of them: it reconciles
// nothing, queues nothing, creates no copy, writes no record and posts
// nothing. Unavailable evidence is said (`unavailable`, `source.state`),
// never filled in, so absence is never read as completion.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { execFile } from 'node:child_process'
import { hostname } from 'node:os'
import { promisify } from 'node:util'
import { canonicalJson } from '../shared/canonical.ts'
import { EXECUTOR_OPS, hostOf, owedInputs, placementOf, questionState, relayLinks, replay, runKey, runUid, situation, transferNext, transferOpen, transferPhaseEntry, type Handoff, type HoldCause, type RunRecord, type RunRef, type Transfer, type TransferEntry, type TransferLaunch, type TransferPhase } from '../shared/run.ts'
import { transferLines } from '../shared/delegation.ts'
import { requestFrom } from '../shared/run.ts'
import { hostOwes, reviewStateText } from '../shared/humanReview.ts'
import { DEFAULT_LANE, sessionPolicyOf } from '../shared/model.ts'
import { methodSessionPolicy } from '../shared/method.ts'
import { laneOn } from './workers.ts'
import { projectWorker } from './managed.ts'
import { activityOf, logFacts } from './activity.ts'
import type { AttemptRow, ExecStore, JobRow } from './exec.ts'
import { loadRegistry, observe as observeRegistration, recordedWorkspace } from './registry.ts'
import { readRun, runExists, runNames } from './runs.ts'
import { copyKey, execChanged, INDEX_SCHEMA, readIndex, runKeyOf as indexKeyOf, currentKey, workspaceKey, writeIndex, type IndexEntry, type SettledIndex } from './observeIndex.ts'
import { readCopy } from './runspace.ts'
import { Profiler, profileOn, timed, timedSync, withProfile, currentProfile, type ObserveProfile } from './observeProfile.ts'
import { areaInstance, codeVersion } from './version.ts'
import { Workspace } from './workspace.ts'

export const OBSERVATION_SCHEMA = 'ag.wfe-observation.v1'
const MAX_READS = 3
const pexec = promisify(execFile)

export interface ObserveOptions {
  workspace?: string // only this workspace
  runs?: string[] // only these runs: "<workspace>:<workflow>/<run>" or "<workflow>/<run>"
  terminal?: boolean // also completed/cancelled runs with nothing outstanding
  now?: () => Date
  between?: (ref: RunRef) => Promise<void> // tests: runs between the executor rows and the second record read
  profile?: boolean // a timing breakdown in the answer (also AGDEV_OBSERVE_PROFILE=1)
  // The settled index (fixes/longtask_board p1, D4): `use` reads and rewrites
  // it, `read` reads it only (the CLI's local fallback), `full` ignores and
  // rewrites it (the daily safety net). Absent: not used. Never used with
  // `terminal` or named runs.
  index?: 'use' | 'read' | 'full'
}

export interface RunIdentity { project: string; workspace: string; workflow: string; run: string; creation: string; uid: string; created: string; receipt: string | null; branch: string | null }
type SourceState = 'ok' | 'unreadable' | 'copy-missing' | 'copy-damaged' | 'copy-creating' | 'deleted'
export interface ObservedRun {
  identity: RunIdentity
  source: { state: SourceState; problem: string | null; location: 'copy' | 'workspace'; readAt: string; reads: number; consistent: boolean }
  seq: number | null
  updated: string | null
  situation: string | null
  execution: { state: string; ready: string[]; active: string[]; failed: string[]; blocked: string[]; waiting: { node: string; on: unknown; holder: string; since: string | null; deadline: string | null }[] } | null
  // `cause` (project_migration p8 ex1): why the attempt's end held the run, when its entry recorded it.
  hold: { kind: string; since: string; by: string; reason: string; because: unknown; human: boolean; cause: HoldCause | null; handoff: Handoff | null } | null
  stop: unknown
  cancelled: unknown
  // `ends` (p8 ex1): the last attempt ends, oldest first, each with the
  // hold it derived (and its cause) and whether a recovery followed it — what
  // tells a cause that keeps coming back from one seen once.
  attempts: { count: number; beganSeq: number | null; open: { id: string; began: string; reason: string; backend: string | null; agent: string | null } | null; last: { id: string; outcome: string; ended: string; detail: string } | null; ends?: AttemptEnd[] }
  // agent_session p1: the run's frozen session policy and its sessions, from
  // the record (a session is a conversation, not a process: it says nothing
  // about liveness and its age is no stall timer).
  session: SessionFacts | null
  process: ProcessFacts | null
  // `job.decision` (improve_wfrun p4): how the job is admitted — `start`
  // (warden decided), `defer` (deferred; `deferUntil`, `reconsider`), null:
  // awaiting warden's decision. `admission` reads the same in one word.
  queue: { job: (Pick<JobRow, 'id' | 'kind' | 'state' | 'created' | 'reason' | 'receipt'> & { decision: 'start' | 'defer' | null; decisionId: number | null; deferUntil: string | null; reconsider: import('./exec.ts').Reconsider | null; admission: 'awaiting' | 'deferred' | 'admitted' | 'claimed'; blocked: { since: string; reason: string } | null }) | null; position: number | null; ahead: { uid: string | null; ref: string; workspace: string; kind: 'attempt' | 'job'; state: string }[] }
  inputs: { questions: { id: string; node: string | null; to: string; asked: string; state: string }[]; answeredNotTakenUp: string[]; instructionsPending: number }
  // fixes/stall p1: `actor` (new) tells a delegated agent from a person and names WFE's delivery; `responsible`
  // keeps its earlier values for the installed Observer.
  waiting: { reason: string; responsible: string; since: string | null; actor?: { kind: 'person' | 'delegated-agent' | 'wfe' | 'agent'; name: string; delegation?: string } } | null
  progress: { seq: number; at: string; op: string; by: string; attempt: string | null } | null
  recoveries: { seq: number; at: string; by: string; incident: string; attempt: string; agent: unknown }[]
  publication: { failed: CheckpointFact[]; attention: CheckpointFact[]; pending: CheckpointFact[] }
  integration: Record<'queued' | 'running' | 'failed' | 'refused' | 'attention', { id: number; decision: number; error: string | null; updated: string }[]>
  input: { kind: string; from?: 'person' | 'agent'; requester: string | null; source: unknown }
  executor: { name: string; host: string; node: string | null; lane: string } | null // node (p7): the worker that performs it; lane (p8): the lane its record names (`default` when none)
  problems: { code: string; message: string }[]
  unavailable: Record<string, string>
  // p10 (docs/delegation.md): the run's delegations — present when it has any.
  delegations?: DelegationFacts[]
  // ch-0012 p4 (docs/observation.md *Worker transfers*): the run's worker transfers — the open one and the last closed
  // one — joined from the record (the authority) and the executor's store, whatever the waiting summary says. Distinct
  // from a delegation's question/item `transfers`. Present when the record has any.
  transfers?: TransferFacts[]
}
// One worker transfer as a monitor needs it: identities, the phase and the entry that began it, what each authority
// holds (record, index, checkpoint, decisions, jobs, attempts, workers), who moves next and what wakes it, and what
// is absent, unavailable or contradictory — said, never filled in. No hand-off text, inputs or worker-private data.
export interface TransferFacts {
  id: string; uid: string | null; run: string; node: string; previous: string | null
  source: { worker: string | null; attempt: string }; target: string
  phase: TransferPhase; open: boolean
  entered: TransferEntry | null // the history entry that began the current phase (null: the history cannot place it)
  requested: { seq: number; at: string; by: string }
  revision: string // the placement revision at intent
  placement: { node: string | null; revision: string; constraint: { node: string; source: string } | null; uncertain: string | null }
  generation: number // destination launches so far (the owed continuation is @generation)
  launches: TransferLaunch[]
  yielded: Transfer['yielded'] | null; publication: Transfer['publication'] | null; refusal: Pick<NonNullable<Transfer['refusal']>, 'seq' | 'at' | 'by'> | null
  assignment: Transfer['assignment'] | null; takenUp: Transfer['takenUp'] | null; closed: Pick<NonNullable<Transfer['closed']>, 'seq' | 'at' | 'by'> | null
  resolutions: { seq: number; at: string; by: string; action: string; to?: string }[]
  next: { holder: string; text: string }
  owner: { kind: 'agent' | 'wfe' | 'worker' | 'coordination' | 'person' | 'none'; name: string }
  trigger: string
  hold: { kind: string; human: boolean; cause: string | null } | null
  recordSeq: number
  store: import('./exec.ts').TransferStoreEvidence | null
  absent: string[]; unavailable: Record<string, string>; contradictions: string[]
}
// One delegation as a monitor needs it: whose move it is, the child's
// situation now, the parent's facts not yet taken up, the child's facts not
// yet relayed (a stalled relay), and how the request's delivery stands (an
// unbound dispatch).
export interface DelegationFacts {
  id: string; uid: string; node: string; state: string; target: string; dispatchedAt: string; closed: boolean
  childUid: string | null // the bound child's uid, also when its record cannot be read here (p8 ex1)
  child: { uid: string; workspace: string; ref: string; situation: string | null; execution: string | null; waitingFor: string[]; hold: string | null; failed: string[] } | null
  pending: { n: number; type: string; at: string }[]
  unrelayed: { type: string; childSeq: number; at: string; wakes: boolean }[]
  delivery: { state: string; error: string | null; message: number | null; since: string } | null
  problem: string | null
  // fixes/stall p1 (new fields; `state` keeps its earlier values for the installed Observer until P2 reads these):
  // the next moves that are not simply the child's — an answer or correction the parent owes, a delivery WFE owes
  // (with the journal's outcome, cause, attempts, first blockage and next retry; never the item's words), a person
  // asked for it — and the state they give.
  transfers?: { question: string | null; item: string | null; actor: string; who: string; why: string; text: string; since: string; delivery: { outcome: string; code: string | null; attempts: number | null; firstBlocked: string | null; nextRetry: string | null; blocker: string | null } | null }[]
  next?: string
  // fixes/stall p2: the transfer evidence (DelegateStore.deliveryEvidence; docs/observation.md *Transfer evidence*):
  // identities, sequence numbers and every unresolved item's facts, independent of `transfers`. Local direct
  // delegations only (peer and old-route ones say their scope); absent where execution is not configured.
  evidence?: import('./delegate.ts').DeliveryEvidence
}
export interface SessionFacts {
  policy: 'fresh' | 'run'
  current: { id: string | null; began: string; attempts: string[]; attached: string | null; mismatch: boolean } | null
  count: number
  ended: { id: string | null; state: string; at: string; by: string; reason: string }[] // the last three replaced or retired sessions
}
interface CheckpointFact { id: number; kind: string; state: string; error: string | null; updated: string }
export interface ProcessFacts {
  attempt: string; state: string; host: string; local: boolean; pid: number | null; alive: boolean | null
  began: string; ended: string | null; exit: number | null; signal: string | null; outcome: string | null; stopRequested: string | null
  group: { members: number; cpuSeconds: number } | null
  log: { last: string | null; bytes: number; turns: number | null; session: string | null; problem: string | null; openTool: unknown; ended: unknown; backgroundStopped: number; partial: boolean } | null
  // agent_session p1: the session the record says this attempt ran in, and
  // whether it was resumed (an earlier attempt served it) — read from the
  // record, the log's session id being supporting evidence.
  session: { id: string | null; resumed: boolean } | null
}
export interface Observation {
  schema: string
  observedAt: string
  instance: string | null
  host: string
  release: string | null
  executor: { state: string; heartbeatAt: string | null; ageSeconds: number | null; name: string | null; pid: number | null; detail: string | null; slot: { attempt: string; workspace: string; run: string; uid: string | null } | null; queued: number }
  // project_migration p7: every execution node. `executor` above is the
  // local worker's (what it always was); a remote worker's state is its last
  // contact — `unavailable` means contact is lost, not that its work ended.
  workers: { id: string; label: string; local: boolean; default: boolean; state: string; heartbeatAt: string | null; ageSeconds: number | null; detail: string; slot: { attempt: string; workspace: string; run: string; uid: string | null; stopRequested: string | null } | null; slots: { attempt: string; workspace: string; run: string; uid: string | null; stopRequested: string | null; lane: string; decision: number | null }[]; lanes: string[]; coordination: boolean; load: import('./exec.ts').WorkerLoad | null; health: import('./exec.ts').AgentHealth[]; degraded: string | null; accepting: boolean; queued: number; awaiting: number; deferred: number; waiting: { job: number; run: string; note: string; decision: string | null; deferUntil: string | null }[]; profiles: string[] | null }[]
  // improve_wfrun p4: the coordination path's own state. `configured` false:
  // every job is admitted as queued. `turn`: the coordination run open now;
  // `stalled`: turns keep ending without a decision while something awaits
  // one; `awaiting`/`deferred`: queued ordinary jobs by admission;
  // `overdue`: deferrals whose time passed without a later decision.
  coordination: { configured: boolean; worker: string | null; lane: string | null; workflow: string | null; turn: { id: number; run: string | null; attempt: string | null; since: string } | null
    stalled: { since: string; failures: number; until: string; last: string } | null; awaiting: number; deferred: number; needs: string[]; pendingEvents: number; oldestPendingEvent: string | null
    overdue: { job: number; workspace: string; run: string; uid: string | null; until: string; decision: number }[]; lastTurn: { id: number; state: string; ended: string | null; outcome: string | null; decisions: number } | null }
  workspaces: { id: string; available: boolean; problem: string | null }[]
  runs: ObservedRun[]
  managedProcesses?: { workers: import('./managed.ts').ProjectedWorker[] }
  problems: { code: string; message: string }[]
  profile?: ObserveProfile
}

const alive = (pid: number | null) => { if (!pid) return false; try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }

// "[[dd-]hh:]mm:ss[.ss]" → seconds (ps's cumulative CPU time).
export function cpuSeconds(text: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim())
  if (!m) return null
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4])
}

// One `ps` for the whole look: members and CPU time per process group.
async function processGroups(): Promise<Map<number, { members: number; cpuSeconds: number }> | string> {
  try {
    const { stdout } = await pexec('ps', ['-axo', 'pid=,pgid=,time='], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 })
    const groups = new Map<number, { members: number; cpuSeconds: number }>()
    for (const line of stdout.split('\n')) {
      const [pid, pgid, time] = line.trim().split(/\s+/)
      if (!pid || !pgid || !time) continue
      const g = groups.get(Number(pgid)) ?? { members: 0, cpuSeconds: 0 }
      g.members++
      g.cpuSeconds += cpuSeconds(time) ?? 0
      groups.set(Number(pgid), g)
    }
    return groups
  } catch (e) {
    return `ps failed: ${(e as Error).message}`
  }
}

export const creationOf = (r: RunRecord) => createHash('sha256').update(canonicalJson(r.history[0] ?? null)).digest('hex').slice(0, 16)

// The run's source: where its live record is and whether it can be read.
async function sourceOf(ws: Workspace, ref: RunRef): Promise<{ state: SourceState; problem: string | null; location: 'copy' | 'workspace'; tombstone?: import('./discard.ts').Tombstone }> {
  const c = await readCopy(ws, ref).catch(e => ({ problem: (e as Error).message, manifest: null }))
  if (!c) {
    // fixes/longtask_board p3: a deleted run is finished by construction; it is named as such, never as a problem.
    const t = await (await import('./discard.ts')).tombstoneOf(ws, ref)
    if (t) return { state: 'deleted', problem: `the run was deleted on ${t.at} (${t.why}; last state ${t.cancelled ? 'cancelled' : t.state ?? 'unknown'})`, location: 'copy', tombstone: t }
    return { state: 'ok', problem: null, location: 'workspace' }
  }
  if (!c.problem && c.manifest) return { state: 'ok', problem: null, location: 'copy' }
  const p = c.problem ?? 'the copy cannot be read'
  return { state: /still being created/.test(p) ? 'copy-creating' : /is missing|has no/.test(p) ? 'copy-missing' : 'copy-damaged', problem: p, location: 'copy' }
}

function waitingOf(r: RunRecord, job: JobRow | null, coordinated = false): ObservedRun['waiting'] {
  const ctl = r.control
  if (r.cancelled) return { reason: 'cancelled', responsible: 'none', since: r.cancelled.at }
  if (r.execution.state === 'completed') return null
  if (ctl.attempt) return ctl.stop
    ? { reason: `stopping (requested by ${ctl.stop.by})`, responsible: 'executor', since: ctl.stop.at }
    : { reason: `executing ${r.execution.active.join(', ') || '(between nodes)'}`, responsible: `agent:${r.executor.name}`, since: ctl.attempt.began }
  if (ctl.hold) {
    if (ctl.hold.kind === 'stopped') return { reason: `held by ${ctl.hold.by}: ${ctl.hold.reason}`, responsible: `person:${ctl.hold.because?.from ?? ctl.hold.by}`, since: ctl.hold.since }
    // failure_farming p2: a hold handed to a person is theirs, with what they must do.
    const ho = ctl.hold.handoff
    if (ho) return { reason: `needs ${ho.to}: ${ho.needs}${ho.then ? ` (then: ${ho.then})` : ''}`, responsible: `person:${ho.to}`, since: ho.at }
    return { reason: `held: ${ctl.hold.kind} (${ctl.hold.reason})`, responsible: 'recovery', since: ctl.hold.since }
  }
  // improve_wfrun p4: a queued job is warden's move until a decision admits it.
  if (job && job.state === 'queued' && coordinated && job.decision !== 'start') return { reason: `${job.kind} queued${job.worker ? ` for ${job.worker}` : ''}, ${job.decision === 'defer' ? `deferred by coordination${job.defer_until ? ` until ${job.defer_until}` : ''}` : 'awaiting coordination\'s decision'} (${job.reason})`, responsible: 'coordination', since: job.created }
  if (job) return { reason: `${job.kind} ${job.state}${job.worker ? ` for ${job.worker}` : ''} (${job.note ?? job.reason})`, responsible: 'executor', since: job.created }
  // fixes/run_selflock, fixes/chat_stall p1: input the record owes the
  // executor comes before any waiting node's holder, from the one list
  // (owedInputs) the scheduler and the status read. audioanlys
  // freework/run-005 had requested changes and an instruction nobody would
  // take up behind a stale external wait; ponderer conduct/run-099 had two
  // answers to a question no node waited on behind its delegation.
  const owed = owedInputs(r).filter(x => x.kind !== 'start' && x.kind !== 'work')
  if (owed.length) return { reason: `${owed.map(x => x.reason).join('; ')}: not taken up, no job queued`, responsible: 'executor', since: owed[0].since ?? r.updated }
  for (const w of r.execution.waiting) {
    if ('question' in w.on) {
      const q = r.questions[w.on.question]
      // A child's question to the agent that delegated to it is that agent's move (by the binding), not a person's.
      const ent = r.input.entrustedBy
      const delegated = !!q && ent?.kind === 'delegation' && q.to === r.input.requester
      if (q) return { reason: `question ${q.id} to ${q.to}${delegated ? ` (the delegating run ${ent.parent.project}/${ent.parent.workflow}/${ent.parent.run})` : ''}`, responsible: `person:${q.to}`, since: q.asked, actor: delegated ? { kind: 'delegated-agent', name: q.to, delegation: ent.delegation } : { kind: 'person', name: q.to } }
    } else if ('delegation' in w.on) {
      const d = r.delegations?.[w.on.delegation]
      // The child's move (its own record says whose), or a dispatch that has no child yet.
      // fixes/stall p1: a delivery WFE owes, a correction the agent owes or a person asked is named (actor).
      const t = d?.child ? transferLines(d, relayLinks(r), r.executor.name)[0] : undefined
      if (d?.child && t) return { reason: `delegation ${d.id} to ${d.target.project}/${d.target.workflow}: ${t.text}`, responsible: `delegation:${d.child.uid}`, since: t.since, actor: t.actor === 'wfe' ? { kind: 'wfe', name: 'WFE (delegation delivery)', delegation: d.uid } : t.actor === 'person' ? { kind: 'person', name: t.who, delegation: d.uid } : { kind: 'agent', name: t.who, delegation: d.uid } }
      if (d?.child) return { reason: `delegation ${d.id} to ${d.target.project}/${d.target.workflow}: child ${d.child.run}`, responsible: `delegation:${d.child.uid}`, since: r.nodes[w.node]?.updated ?? null }
      if (d) return { reason: `delegation ${d.id} to ${d.target.project}/${d.target.workflow}: dispatched ${d.dispatched.at}, no child yet`, responsible: `delegation-unbound:${d.uid}`, since: d.dispatched.at }
    } else if ('review' in w.on) {
      // p17: a human review is the person's move while open, WFE's while
      // its start or cleanup is owed; never the agent's.
      const v = r.reviews?.[w.on.review]
      if (v && hostOwes(v)) return { reason: `human review ${v.id}: ${reviewStateText(v)} (WFE's host)`, responsible: 'wfe:review', since: r.nodes[w.node]?.updated ?? null }
      if (v) return { reason: `human review ${v.id}: ${reviewStateText(v)}${v.reviewer ? ` for ${v.reviewer}` : ''}`, responsible: `person:${v.reviewer ?? 'the person'}`, since: v.prepared.at }
    } else if ('transfer' in w.on) {
      // ch-0012 p3: the transfer's own phase says who holds the move.
      const t = r.transfers?.[w.on.transfer]
      if (t) { const nx = transferNext(t); return { reason: `transfer ${t.id} of ${t.node} to ${t.to} (${t.phase}): ${nx.text}`, responsible: `transfer:${t.id}:${t.phase}`, since: r.nodes[w.node]?.updated ?? null, actor: { kind: t.phase === 'yielding' || t.phase === 'launched' ? 'agent' : t.phase === 'uncertain' || t.phase === 'refused' ? 'person' : 'wfe', name: nx.holder } } as never }
      return { reason: `transfer ${w.on.transfer}: not in the record`, responsible: `transfer:${w.on.transfer}`, since: r.nodes[w.node]?.updated ?? null }
    } else {
      const deadline = r.nodes[w.node]?.wait?.deadline
      return { reason: `external: ${w.on.external}${deadline ? ` (expected by ${deadline})` : ''}`, responsible: `external:${w.on.external}`, since: r.nodes[w.node]?.updated ?? null }
    }
  }
  if (r.execution.ready.length || r.execution.active.length) return { reason: `${r.execution.active.length ? `${r.execution.active.join(', ')} recorded as running` : `${r.execution.ready.join(', ')} ready`}, no attempt and no job`, responsible: 'executor', since: r.updated }
  if (r.execution.examples?.length) return { reason: `${r.execution.examples.join(', ')} not specialized, no attempt and no job`, responsible: 'executor', since: r.updated }
  if (r.execution.state === 'not-started') return { reason: 'not started, no job', responsible: 'executor', since: r.created }
  // p18: a standing conductor at rest is the conversation's next event's to
  // continue — not stalled, not anyone's work (words it was not woken for
  // are owed input, above).
  if (r.execution.state === 'idle' && r.standing) {
    return { reason: `at rest: the standing conductor of ${r.standing.conversation} (${r.standing.state}); the conversation's next event continues it`, responsible: `conversation:${r.standing.conversation}`, since: r.standing.since }
  }
  return { reason: `execution ${r.execution.state}`, responsible: 'none', since: r.updated }
}

function nodeSince(r: RunRecord, node: string): string | null { return r.nodes[node]?.updated ?? null }

export interface AttemptEnd { attempt: string; seq: number; at: string; outcome: string; held: string | null; cause: HoldCause | null; recovered: boolean }
// The last five attempt ends; a hold's cause is replayed only for the
// latest (the state keeps only the current hold), older ones carry their
// entry's outcome.
function attemptEnds(r: RunRecord): AttemptEnd[] {
  const ends = r.history.filter(h => h.op === 'attempt.end').slice(-5)
  return ends.map((h, i) => {
    const next = ends[i + 1]?.seq ?? Infinity
    const e = h as unknown as { attempt: string; outcome: string }
    const held = h.change.hold?.[1] ?? null
    const cause = !held ? null : h.seq === [...r.history].reverse().find(x => x.change.hold?.[1])?.seq && r.control.hold ? r.control.hold.cause ?? null : causeAt(r, h.seq)
    return { attempt: e.attempt, seq: h.seq, at: h.at, outcome: held ?? e.outcome, held, cause, recovered: r.history.some(x => (x.op as string) === 'run.recover' && x.seq > h.seq && x.seq < next) }
  })
}
function causeAt(r: RunRecord, seq: number): HoldCause | null {
  const eff = r.definition.effective
  if (!eff) return null
  try { return replay(r.history.slice(0, seq), { nodes: eff.nodes, edges: eff.edges }).state.control.hold?.cause ?? null } catch { return null }
}

// The last report the run's agent made itself (an executor operation in its name).
function progressOf(r: RunRecord): ObservedRun['progress'] {
  const last = [...r.history].reverse().find(e => EXECUTOR_OPS.includes(e.op) && e.by === r.executor.name)
  return last ? { seq: last.seq, at: last.at, op: last.op, by: last.by, attempt: last.attempt ?? null } : null
}

export class Observer {
  readonly exec: ExecStore | null
  readonly registryFile: string
  // `indexArea`: where the settled index lives, when not the execution area (checks on a scratch copy).
  readonly indexArea: string | undefined
  // fixes/stall p2: the delegate store the transfer evidence is read from — the executor's, or one given (checks on a
  // scratch copy, where no executor runs).
  readonly delegate: import('./delegate.ts').DelegateStore | null
  constructor(exec: ExecStore | null, registryFile: string, indexArea?: string, delegate?: import('./delegate.ts').DelegateStore) { this.exec = exec; this.registryFile = registryFile; this.indexArea = indexArea; this.delegate = delegate ?? exec?.delegate ?? null }

  async observe(o: ObserveOptions = {}): Promise<Observation> {
    const prof = o.profile || profileOn() ? new Profiler() : undefined
    return withProfile(prof, async () => { const out = await this.observeAll(o); if (prof) out.profile = prof.result(); return out })
  }

  private async observeAll(o: ObserveOptions): Promise<Observation> {
    const prof = currentProfile()
    const now = o.now ?? (() => new Date())
    const host = hostname()
    const problems: Observation['problems'] = []
    const reg = await timed('registry', () => loadRegistry(this.registryFile))
    const queue = this.exec ? timedSync('queueView', () => this.exec!.queueView()) : null
    const groups = await timed('ps', () => processGroups())
    if (typeof groups === 'string') problems.push({ code: 'ps', message: groups })
    const workspaces: Observation['workspaces'] = []
    const runs: ObservedRun[] = []
    const wanted = (o.runs ?? []).map(s => { const m = /^(?:([^:]+):)?([a-z0-9][a-z0-9_.-]*)\/(run-[a-z0-9][a-z0-9_.-]*)$/.exec(s); if (!m) throw new Error(`--run "${s}" is <workspace>:<workflow>/<run> or <workflow>/<run>`); return { ws: m[1], workflow: m[2], run: m[3] } })
    // The settled index applies to the default question only (D4).
    const useIndex = o.index && !o.terminal && !wanted.length ? o.index : undefined
    const area = this.indexArea ?? this.exec?.ctx.area ?? dirname(this.registryFile)
    const started = now().toISOString()
    const old = useIndex === 'use' || useIndex === 'read' ? await timed('index.read', () => readIndex(area)) : null
    const changed = old ? timedSync('index.execChanged', () => execChanged(this.exec, old.watermark)) : new Set<string>()
    const next: SettledIndex | null = useIndex && useIndex !== 'read' ? { schema: INDEX_SCHEMA, written: '', watermark: started, workspaces: {} } : null
    for (const w of reg.workspaces) {
      if (o.workspace && w.id !== o.workspace) continue
      if (wanted.length && !wanted.some(x => !x.ws || x.ws === w.id)) continue
      const wt = performance.now()
      const avail = await timed('availability', () => observeRegistration(w))
      workspaces.push({ id: w.id, available: avail.available, problem: avail.available ? null : avail.reason ?? 'unavailable' })
      if (!avail.available) {
        // An unavailable workspace keeps what was known of it: nothing about it changed here.
        if (next && old?.workspaces[w.id]) next.workspaces[w.id] = old.workspaces[w.id]
        continue
      }
      const ws = new Workspace(w)
      // Named runs are resolved directly, by their names (D10): no listing.
      if (wanted.length) {
        for (const x of wanted) {
          if (x.ws && x.ws !== w.id) continue
          const ref = { workflow: x.workflow, run: x.run }
          if (!(await timed('named.exists', () => runExists(ws, ref)))) continue
          runs.push(await this.observeRun(ws, ref, groups, now, o.between))
        }
        continue
      }
      let refs: RunRef[]
      try { refs = await timed('list', () => runNames(ws)) } catch (e) { problems.push({ code: 'workspace', message: `${w.id}: runs cannot be listed: ${(e as Error).message}` }); continue }
      const wkey = useIndex ? await workspaceKey(ws) : ''
      const known: Record<string, IndexEntry> = old && old.workspaces[w.id]?.key === wkey ? old.workspaces[w.id].runs : {}
      const keep: Record<string, IndexEntry> | null = next ? (next.workspaces[w.id] = { key: wkey, runs: {} }).runs : null
      for (const ref of refs) {
        const k = `${ref.workflow}/${ref.run}`
        const e = known[k]
        if (e && !changed.has(`${w.id}\0${k}`) && await timed('index.stat', () => currentKey(ws, ref, e.dir)) === e.key) {
          if (keep) keep[k] = e
          prof?.count('index.skipped')
          continue
        }
        let got = null as IndexEntry | null
        const run = await this.observeRun(ws, ref, groups, now, o.between, useIndex ? g => { got = g } : undefined)
        const isSettled = this.settled(run)
        if (keep && isSettled && got) keep[k] = got
        if (prof) {
          prof.count(e ? 'index.reread' : 'index.new')
          const s = prof.workspaces[w.id] ??= { refs: 0, settled: 0, unsettled: 0, ms: 0, situations: {} }
          s.refs++
          if (isSettled) { s.settled++; if (run.process?.log) prof.count('log.readForSettled') } else s.unsettled++
          const sk = run.situation ?? run.source.state
          s.situations[sk] = (s.situations[sk] ?? 0) + 1
        }
        if (!o.terminal && isSettled) continue
        runs.push(run)
      }
      if (prof) (prof.workspaces[w.id] ??= { refs: 0, settled: 0, unsettled: 0, ms: 0, situations: {} }).ms += performance.now() - wt
    }
    if (next && !o.workspace) {
      next.written = now().toISOString()
      await timed('index.write', () => writeIndex(area, next)).catch(e => problems.push({ code: 'index', message: `the settled index cannot be written: ${(e as Error).message}` }))
    }
    // The same display identity from two registrations: listed apart, never merged.
    const byKey = new Map<string, ObservedRun[]>()
    for (const r of runs) if (r.identity.project) byKey.set(`${r.identity.project}/${r.identity.workflow}/${r.identity.run}`, [...(byKey.get(`${r.identity.project}/${r.identity.workflow}/${r.identity.run}`) ?? []), r])
    for (const [key, same] of byKey) {
      if (same.length < 2) continue
      for (const r of same) r.problems.push({ code: 'ambiguous', message: `${key} is also observed in workspace${same.length > 2 ? 's' : ''} ${same.filter(x => x !== r).map(x => `${x.identity.workspace} (creation ${x.identity.creation})`).join(', ')}; not merged` })
    }
    const uidOf = (workspace: string, ref: string) => runs.find(r => r.identity.workspace === workspace && `${r.identity.workflow}/${r.identity.run}` === ref)?.identity.uid ?? null
    const hb = queue?.heartbeat ?? null
    const age = hb ? Math.max(0, (now().getTime() - Date.parse(hb.at)) / 1000) : null
    const state = this.exec ? this.exec.executorState() : { state: 'unknown', detail: 'execution is not configured here' }
    const release = codeVersion().release?.agdevworld ?? null
    const instanceId = areaInstance(dirname(this.registryFile))
    // Work ahead of each queued job: the slot's attempt, then earlier jobs.
    for (const r of runs) {
      if (!r.queue.job || r.queue.job.state !== 'queued' || !queue) continue
      // Work ahead is the run's own worker's (p7): its slot, then its earlier jobs.
      const worker = r.executor?.node ?? null
      const own = (w: string | null) => !worker || (w ?? this.exec!.workers().default) === worker
      const queued = queue.jobs.filter(j => j.state === 'queued' && own(j.worker))
      // The slot ahead is the one of the lane the run is claimed in (p8).
      const lane = worker ? laneOn(this.exec!.workers().workers[worker], r.executor?.lane) : DEFAULT_LANE
      const busy = queue.slots.find(a => own(a.worker) && (a.lane ?? DEFAULT_LANE) === lane) ?? null
      const i = queued.findIndex(j => j.id === r.queue.job!.id)
      r.queue.position = i >= 0 ? i + 1 : null
      r.queue.ahead = [
        ...(busy ? [{ uid: uidOf(busy.workspace, `${busy.workflow}/${busy.run}`), ref: `${busy.workflow}/${busy.run}`, workspace: busy.workspace, kind: 'attempt' as const, state: busy.state }] : []),
        ...queued.slice(0, Math.max(0, i)).map(j => ({ uid: uidOf(j.workspace, `${j.workflow}/${j.run}`), ref: `${j.workflow}/${j.run}`, workspace: j.workspace, kind: 'job' as const, state: j.state })),
      ]
    }
    return {
      schema: OBSERVATION_SCHEMA, observedAt: now().toISOString(), host, release, instance: instanceId,
      executor: {
        state: state.state, heartbeatAt: hb?.at ?? null, ageSeconds: age === null ? null : Math.round(age * 10) / 10, name: hb?.name ?? null, pid: hb?.pid ?? null, detail: state.detail ?? null,
        slot: queue?.busy ? { attempt: queue.busy.id, workspace: queue.busy.workspace, run: `${queue.busy.workflow}/${queue.busy.run}`, uid: uidOf(queue.busy.workspace, `${queue.busy.workflow}/${queue.busy.run}`) } : null,
        queued: queue ? queue.jobs.filter(j => j.state === 'queued' && (j.worker ?? this.exec!.localWorker) === this.exec!.localWorker).length : 0,
      },
      workers: (queue?.workers ?? []).map(w => ({ id: w.id, label: w.label, local: w.local, default: w.default, state: w.state, heartbeatAt: w.at, ageSeconds: w.ageSeconds === null ? null : Math.round(w.ageSeconds * 10) / 10, detail: w.detail,
        slot: w.busy ? { attempt: w.busy.attempt, workspace: w.busy.workspace, run: `${w.busy.workflow}/${w.busy.run}`, uid: uidOf(w.busy.workspace, `${w.busy.workflow}/${w.busy.run}`), stopRequested: w.busy.stopRequested } : null,
        // Every open attempt with its lane (p8); `slot` stays the default lane's.
        slots: w.slots.map(a => ({ attempt: a.attempt, workspace: a.workspace, run: `${a.workflow}/${a.run}`, uid: uidOf(a.workspace, `${a.workflow}/${a.run}`), stopRequested: a.stopRequested, lane: a.lane, decision: a.decision })), lanes: w.lanes, coordination: w.coordination, load: w.load, health: w.health, degraded: w.degraded, accepting: w.accepting,
        queued: w.queued.length, awaiting: w.queued.filter(j => !j.decision).length, deferred: w.queued.filter(j => j.decision === 'defer').length,
        waiting: w.queued.filter(j => j.note || j.decision !== 'start').map(j => ({ job: j.id, run: `${j.workflow}/${j.run}`, note: j.note ?? (j.decision === 'defer' ? 'deferred by coordination' : 'awaiting coordination\'s decision'), decision: j.decision, deferUntil: j.deferUntil })), profiles: w.profiles })),
      coordination: timedSync('coordination', () => this.coordinationFacts(uidOf)),
      // fixes/stall p6 (*Managed process cleanup*): every worker's managed processes as its last inspection saw them.
      managedProcesses: timedSync('managed', () => this.managedFacts(queue?.workers ?? [], uidOf)),
      workspaces, runs, problems,
    }
  }

  // fixes/stall p6: the worker-level projection of managed processes (server/managed.ts), bound to run UIDs where the
  // owner run is observed here. The same projection `agdev core exec processes` and `process inspect` print.
  private managedFacts(workers: import('./exec.ts').WorkerState[], uidOf: (workspace: string, ref: string) => string | null): Observation['managedProcesses'] {
    if (!this.exec) return { workers: [] }
    let repairs: import('./managed.ts').RepairRow[] = []
    try { repairs = this.exec.cleanupRepairs() } catch { repairs = [] }
    const now = Date.now()
    return { workers: workers.map(w => projectWorker(w as never, { repairs, now, runUid: (ws, wf, run) => uidOf(ws, `${wf}/${run}`) })) }
  }

  // The coordination path as a monitor reads it (improve_wfrun p4).
  private coordinationFacts(uidOf: (workspace: string, ref: string) => string | null): Observation['coordination'] {
    const none = { configured: false, worker: null, lane: null, workflow: null, turn: null, stalled: null, awaiting: 0, deferred: 0, needs: [], pendingEvents: 0, oldestPendingEvent: null, overdue: [], lastTurn: null }
    if (!this.exec) return none
    const cfg = this.exec.workers()
    if (!cfg.coordination) return none
    const x = this.exec
    const jobs = x.queueView().jobs.filter(j => j.state === 'queued' && !(cfg.coordination!.workspace === j.workspace && cfg.coordination!.workflow === j.workflow))
    const t = new Date().toISOString()
    const overdue: Observation['coordination']['overdue'] = []
    for (const j of jobs) {
      if (j.decision !== 'defer' || !j.defer_until || j.defer_until > t) continue
      overdue.push({ job: j.id, workspace: j.workspace, run: `${j.workflow}/${j.run}`, uid: uidOf(j.workspace, `${j.workflow}/${j.run}`), until: j.defer_until, decision: j.decision_id ?? 0 })
    }
    const turn = x.openBatch()
    const last = x.recentBatches(1).at(-1) ?? null
    const events = x.pendingEvents()
    const needs = x.needsCoordination()
    return { configured: true, worker: cfg.coordination.worker, lane: cfg.coordination.lane, workflow: `${cfg.coordination.workspace}/${cfg.coordination.workflow}`,
      turn: turn ? { id: turn.id, run: turn.run, attempt: turn.attempt, since: turn.created } : null, stalled: x.coordinationStall(),
      awaiting: jobs.filter(j => !j.decision).length, deferred: jobs.filter(j => j.decision === 'defer').length, needs: needs.why, pendingEvents: events.length, oldestPendingEvent: events[0]?.at ?? null, overdue,
      lastTurn: last ? { id: last.id, state: last.state, ended: last.ended, outcome: last.outcome, decisions: last.decisions } : null }
  }

  // A run with nothing left to watch: completed or cancelled, nothing
  // unpublished or unintegrated, no recovery since its last attempt.
  // Invariant (fixes/longtask_board p1, D3): a pure function of the record,
  // the copy's state, the run's problems and its `checkpoints` and
  // `integrations` rows — never of the clock, nor of any other table. The
  // settled index keys exactly that evidence; a rule that needs more must
  // keep the run out of the index, not change this function.
  private settled(r: ObservedRun): boolean {
    if (r.source.state !== 'ok' || r.problems.length) return false
    const terminal = r.execution?.state === 'completed' || r.cancelled
    if (!terminal) return false
    if (r.publication.failed.length || r.publication.attention.length || r.publication.pending.length) return false
    if (Object.entries(r.integration).some(([k, v]) => k !== 'refused' && v.length)) return false
    if (r.recoveries.length && r.recoveries.at(-1)!.seq > (r.attempts.beganSeq ?? 0)) return false
    return !r.attempts.open
  }

  // `keyOut` (D1): told the run's index key, made of stats taken before the reads it keys.
  async observeRun(ws: Workspace, ref: RunRef, groups: Map<number, { members: number; cpuSeconds: number }> | string, now: () => Date, between?: (ref: RunRef) => Promise<void>, keyOut?: (k: { dir: string; key: string }) => void): Promise<ObservedRun> {
    const unavailable: Record<string, string> = {}
    const problems: ObservedRun['problems'] = []
    const copy = keyOut ? await timed('index.stat', () => copyKey(ws, ref)) : ''
    let place: { dir: string; runSig: string | null } | null = null
    const source = await timed('run.source', () => sourceOf(ws, ref))
    const blank = (state: SourceState, problem: string | null, location: 'copy' | 'workspace'): ObservedRun => ({
      identity: { project: '', workspace: ws.reg.id, workflow: ref.workflow, run: ref.run, creation: '', uid: '', created: '', receipt: null, branch: null },
      source: { state, problem, location, readAt: now().toISOString(), reads: 1, consistent: true },
      seq: null, updated: null, situation: null, execution: null, hold: null, stop: null, cancelled: null,
      attempts: { count: 0, beganSeq: null, open: null, last: null }, session: null, process: null, queue: { job: null, position: null, ahead: [] },
      inputs: { questions: [], answeredNotTakenUp: [], instructionsPending: 0 }, waiting: null, progress: null, recoveries: [],
      publication: { failed: [], attention: [], pending: [] }, integration: { queued: [], running: [], failed: [], refused: [], attention: [] },
      input: { kind: 'unknown', requester: null, source: null }, executor: null, problems, unavailable: { record: problem ?? state },
    })
    if (source.state === 'deleted') {
      const b = blank(source.state, source.problem, source.location)
      const t = source.tombstone!
      return this.withRows({ ...b, situation: t.cancelled ? 'cancelled' : t.state === 'completed' ? 'completed' : b.situation }, ws, ref, groups)
    }
    if (source.state !== 'ok') return this.withRows(blank(source.state, source.problem, source.location), ws, ref, groups)
    // Record, rows, record again: a transition in between is read again.
    let reads = 0
    let rec: RunRecord | undefined
    let rows: ReturnType<ExecStore['runRows']> | null = null
    let consistent = false
    let readProblem: string | null = null
    let policy: 'fresh' | 'run' = 'fresh'
    for (; reads < MAX_READS && !consistent;) {
      reads++
      const first = await timed('run.read', () => readRun(ws, ref)).catch(e => ({ record: undefined, problem: { message: (e as Error).message }, bundle: undefined }))
      if (!first.record) { readProblem = first.problem?.message ?? 'the record cannot be read'; break }
      policy = (((first.record.definition.method ? methodSessionPolicy(first.record.definition.method) : null)) ?? sessionPolicyOf(first.bundle?.entries[first.record.definition.root]?.workflow?.execution))
      rows = this.exec ? timedSync('run.execRows', () => this.exec!.runRows(ws.reg.id, ref)) : null
      if (between) await between(ref)
      const second = await timed('run.read', () => readRun(ws, ref)).catch(() => ({ record: undefined }))
      rec = second.record ?? first.record
      place = second.record ? second as { dir: string; runSig: string | null } : first as { dir: string; runSig: string | null }
      consistent = !!second.record && second.record.seq === first.record.seq && (second.record.control.attempt?.id ?? null) === (first.record.control.attempt?.id ?? null)
    }
    if (!rec) return this.withRows(blank('unreadable', readProblem, source.location), ws, ref, groups)
    const r = rec
    const bt = performance.now()
    const openJob = rows?.jobs.find(j => j.state === 'queued' || j.state === 'claimed') ?? null
    const hold = r.control.hold
    const out: ObservedRun = {
      identity: {
        project: r.project, workspace: ws.reg.id, workflow: r.workflow, run: r.run, creation: creationOf(r),
        uid: runUid(r, creationOf(r)), created: r.created,
        receipt: r.history[0]?.receipt ?? null, branch: r.storage?.branch ?? null,
      },
      source: { ...source, readAt: now().toISOString(), reads, consistent },
      seq: r.seq, updated: r.updated, situation: situation(r),
      execution: {
        state: r.execution.state, ready: r.execution.ready, active: r.execution.active, failed: r.execution.failed, blocked: r.execution.blocked,
        waiting: r.execution.waiting.map(w => ({ node: w.node, on: w.on, holder: w.holder, since: nodeSince(r, w.node), deadline: r.nodes[w.node]?.wait?.deadline ?? null })),
      },
      hold: hold ? { kind: hold.kind, since: hold.since, by: hold.by, reason: hold.reason, because: hold.because ?? null, human: hold.kind === 'stopped', cause: hold.cause ?? null, handoff: hold.handoff ?? null } : null,
      stop: r.control.stop, cancelled: r.cancelled,
      attempts: {
        count: r.control.attempts,
        beganSeq: [...r.history].reverse().find(e => e.op === 'attempt.begin')?.seq ?? null,
        open: r.control.attempt ? { id: r.control.attempt.id, began: r.control.attempt.began, reason: r.control.attempt.reason, backend: r.control.attempt.backend, agent: r.control.attempt.settings?.agent ?? r.executor.name } : null,
        last: r.control.last ? { id: r.control.last.id, outcome: r.control.last.outcome, ended: r.control.last.ended, detail: r.control.last.detail } : null,
        ends: attemptEnds(r),
      },
      session: sessionFacts(r, policy),
      process: null,
      queue: { job: openJob ? jobFacts(openJob, this.exec) : null, position: null, ahead: [] },
      inputs: {
        questions: Object.values(r.questions).map(q => ({ id: q.id, node: q.node, to: q.to, asked: q.asked, state: questionState(q) })),
        answeredNotTakenUp: Object.values(r.questions).filter(q => questionState(q) === 'answered').map(q => q.id),
        instructionsPending: Object.values(r.instructions ?? {}).filter(i => !i.ack).length,
      },
      waiting: waitingOf(r, openJob, !!this.exec?.workers().coordination),
      progress: progressOf(r),
      recoveries: r.history.filter(e => (e.op as string) === 'run.recover').map(e => { const x = e as unknown as { seq: number; at: string; by: string; incident: string; attempt: string; agent?: unknown }; return { seq: x.seq, at: x.at, by: x.by, incident: x.incident, attempt: x.attempt, agent: x.agent ?? null } }),
      publication: { failed: [], attention: [], pending: [] },
      integration: { queued: [], running: [], failed: [], refused: [], attention: [] },
      input: { kind: r.input.kind, from: requestFrom(r.input), requester: r.input.requester ?? null, source: r.input.source ?? null },
      executor: { name: r.executor.name, host: hostOf(r.executor), node: this.exec ? this.exec.nodeOf(r) : r.executor.node ?? null, lane: r.executor.lane ?? DEFAULT_LANE },
      problems, unavailable,
    }
    currentProfile()?.add('run.build', performance.now() - bt)
    if (!consistent) problems.push({ code: 'changing', message: `the record changed while it was read ${reads} times; its facts may straddle a transition` })
    if (!rows) unavailable.executor = 'execution is not configured on this host'
    if (keyOut && place) keyOut({ dir: place.dir, key: indexKeyOf(copy, place.runSig) })
    if (r.delegations) out.delegations = await timed('run.delegations', () => this.delegationFacts(r, ws.reg.id)).catch(e => { unavailable.delegations = (e as Error).message; return [] })
    if (r.transfers) out.transfers = transferFacts(r, ws.reg.id, ref, this.exec, out.identity.uid)
    return this.withRows(out, ws, ref, groups, rows ?? undefined, r)
  }

  // A run's delegations (p10): each child read from its own record, the
  // parent's untaken facts, the child's facts the relay has not recorded on
  // the parent yet, and an unbound request's delivery (WFE's direct delivery
  // journal, or the agdev link's). Reads only.
  private async delegationFacts(r: RunRecord, parentWs: string): Promise<DelegationFacts[]> {
    const { childFacts, delegationState, isOpenDelegation, WAKING } = await import('../shared/delegation.ts')
    const regs = (await loadRegistry(this.registryFile)).workspaces
    const deliveries = (() => { try { return this.exec?.delegate.deliveryFacts(r) ?? {} } catch { return {} } })()
    {
      const out: DelegationFacts[] = []
      for (const d of Object.values(r.delegations ?? {})) {
        let child: DelegationFacts['child'] = null
        let unrelayed: DelegationFacts['unrelayed'] = []
        let problem: string | null = null
        let childRead: { record: RunRecord | null; why?: string; deleted?: boolean } = { record: null, why: 'no child is bound' }
        if (d.child?.instance) {
          // improve_multinodes p1: the child's record is its installation's;
          // what it told is in the parent's record, nothing more is read.
        } else if (d.child) {
          const reg = recordedWorkspace(regs, d.child!.workspace)
          const cref = { workflow: d.child.workflow, run: d.child.run }
          const c = reg ? (await readRun(new Workspace(reg), cref).catch(() => null))?.record : undefined
          const gone = !c && reg ? await (await import('./discard.ts')).tombstoneOf(new Workspace(reg), cref) : null
          // fixes/longtask_board p3: a deleted child was finished; its last state is its tombstone's.
          childRead = c ? { record: c } : { record: null, deleted: !!gone, why: gone ? `the child was deleted on ${gone.at}` : `the child ${d.child.project} ${cref.workflow}/${cref.run} cannot be read here` }
          if (gone) child = { uid: d.child.uid, workspace: d.child.workspace, ref: `${cref.workflow}/${cref.run}`, situation: gone.cancelled ? 'cancelled' : gone.state === 'completed' ? 'completed' : null, execution: gone.state, waitingFor: [], hold: null, failed: [] }
          else if (!c) problem = `the child ${d.child.project} ${cref.workflow}/${cref.run} cannot be read here`
          else if (runUid(c, creationOf(c)) !== d.child.uid) problem = `the child's record is another run now (bound ${d.child.uid})`
          else {
            child = { uid: d.child.uid, workspace: d.child.workspace, ref: `${cref.workflow}/${cref.run}`, situation: situation(c), execution: c.execution.state, waitingFor: c.execution.waiting.map(w => w.holder), hold: c.control.hold?.kind ?? null, failed: c.execution.failed }
            const recorded = new Set(r.history.map(h => h.receipt).filter(Boolean))
            if (isOpenDelegation(d) && !r.cancelled) unrelayed = childFacts(d.uid, c, 0).filter(f => !recorded.has(f.receipt)).map(f => ({ type: f.event.type, childSeq: f.event.child.seq, at: f.due, wakes: WAKING.has(f.event.type) }))
          }
        }
        let delivery: DelegationFacts['delivery'] = null
        if (d.target.instance && !d.child) {
          delivery = await this.peerDelivery(d)
        } else if (!d.child) {
          // cluster_teamwork p5: a dispatch without `delivery: direct` was made on the retired
          // notifier → intake route; nothing delivers it now.
          const row = d.delivery === 'direct' ? this.exec?.delegate.deliveries(d.uid).find(x => x.item === 'request') : undefined
          delivery = d.delivery !== 'direct' ? { state: 'old-route', error: 'dispatched on the retired notifier → intake route; nothing delivers it now', message: null, since: d.dispatched.at }
            : row ? { state: row.state, error: row.note, message: null, since: row.created } : { state: this.exec ? 'not-delivered' : 'unknown', error: null, message: null, since: d.dispatched.at }
        }
        out.push({
          id: d.id, uid: d.uid, node: d.node, state: delegationState(d), target: `${d.target.project}/${d.target.workflow}${d.target.instance ? `@${d.target.instance}` : ''}`, dispatchedAt: d.dispatched.at, closed: !isOpenDelegation(d), childUid: d.child?.uid ?? null,
          child, pending: d.events.filter(e => e.wakes && !e.takenUp).map(e => ({ n: e.n, type: e.type, at: e.at })), unrelayed, delivery, problem,
          transfers: transferLines(d, relayLinks(r), r.executor.name, { undelivered: new Set(Object.entries(deliveries[d.id] ?? {}).filter(([, f]) => !f.outcome.startsWith('applied')).map(([k]) => k)) }).map(t => ({ question: t.question ?? null, item: t.item ?? null, actor: t.actor, who: t.who, why: t.why, text: t.text, since: t.since, delivery: t.item ? deliveries[d.id]?.[t.item] ?? null : null })),
          next: delegationState(d, relayLinks(r), { undelivered: new Set(Object.entries(deliveries[d.id] ?? {}).filter(([, f]) => !f.outcome.startsWith('applied')).map(([k]) => k)) }),
          ...(this.delegate ? { evidence: (() => { try { return this.delegate!.deliveryEvidence(parentWs, r, d, childRead) } catch { return undefined } })() } : {}),
        })
      }
      return out
    }
  }

  // A remote request's delivery as the agdev link journal has it
  // (improve_multinodes p1): read only.
  private async peerDelivery(d: import('../shared/delegation.ts').Delegation): Promise<DelegationFacts['delivery']> {
    const area = this.exec?.ctx.area ?? dirname(this.registryFile)
    const file = join(area, '.local', 'peerlink', 'peerlink.sqlite')
    const { selfInstance } = await import('./peerlink.ts')
    const { requestIdOf } = await import('../shared/peers.ts')
    const self = selfInstance(area)
    if (!self || !existsSync(file)) return { state: 'not-queued', error: null, message: null, since: d.dispatched.at }
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const row = db.prepare('SELECT state, error, message, created FROM outbox WHERE id = ?').get(`${requestIdOf(self, d.uid)}:request`) as { state: string; error: string | null; message: number | null; created: string } | undefined
      return row ? { state: row.state === 'sent' ? 'sent (acceptance unknown)' : row.state === 'failed' ? 'failed' : 'queued', error: row.error, message: row.message, since: row.created } : { state: 'not-queued', error: null, message: null, since: d.dispatched.at }
    } finally { db.close() }
  }

  // The executor's facts of one run: its process (the open or last
  // attempt), publication and integration problems.
  private async withRows(out: ObservedRun, ws: Workspace, ref: RunRef, groups: Map<number, { members: number; cpuSeconds: number }> | string, given?: ReturnType<ExecStore['runRows']>, rec?: RunRecord): Promise<ObservedRun> {
    const rows = given ?? (this.exec ? timedSync('run.execRows', () => this.exec!.runRows(ws.reg.id, ref)) : null)
    if (!rows) return out
    if (!out.queue.job) { const j = rows.jobs.find(x => x.state === 'queued' || x.state === 'claimed'); if (j) out.queue.job = jobFacts(j, this.exec) }
    const a: AttemptRow | undefined = rows.attempts.find(x => x.state !== 'ended') ?? rows.attempts.at(-1)
    if (a) {
      const remote = this.exec?.isRemote(a.worker) ?? false
      const local = !remote && a.host === hostname()
      const isOpen = a.state !== 'ended'
      const group = local && isOpen && a.pid && typeof groups !== 'string' ? groups.get(a.pid) ?? { members: 0, cpuSeconds: 0 } : null
      if (local && isOpen && typeof groups === 'string') out.unavailable['process.group'] = groups
      // A remote worker's process is its own (p7): its log is shipped here, its
      // liveness is what the worker last reported.
      if (remote) {
        const w = this.exec!.workersState().find(x => x.id === a.worker)
        if (isOpen) out.unavailable.process = `attempt ${a.id} runs on worker ${a.worker} (${a.host}); its process is that worker's to observe — last contact ${w?.at ?? 'never'}${w?.ageSeconds != null ? ` (${Math.round(w.ageSeconds)} s ago, ${w.state})` : ''}`
      } else if (!local) out.unavailable.process = `attempt ${a.id} runs on ${a.host}; its process and log are observable there only`
      let log: ProcessFacts['log'] = null
      if ((local || remote) && a.log) {
        currentProfile()?.count(isOpen ? 'log.readOpen' : 'log.readEnded')
        const [act, facts] = await timed('run.log', () => Promise.all([activityOf(a.log).catch(e => ({ problem: (e as Error).message, last: null, bytes: 0, count: null, unit: null })), logFacts(a.log).catch(() => null)]))
        log = { last: act?.last ?? null, bytes: act?.bytes ?? 0, turns: act?.count ?? null, session: facts?.session ?? null, problem: act?.problem ?? null, openTool: facts?.openTool ?? null, ended: facts?.ended ?? null, backgroundStopped: facts?.backgroundStopped ?? 0, partial: facts?.partial ?? false }
      }
      const ses = rec?.sessions?.find(x => x.attempts.includes(a.id))
      out.process = {
        attempt: a.id, state: a.state, host: a.host, local, pid: a.pid, alive: !isOpen ? false : local ? alive(a.pid) : null,
        began: a.began, ended: a.ended, exit: a.exit_code, signal: a.signal, outcome: a.outcome, stopRequested: a.stop_requested,
        group, log, session: ses ? { id: ses.id, resumed: ses.attempt !== a.id } : null,
      }
    }
    // A checkpoint superseded by a later published one of the same run is history, not a problem.
    const lastPublished = Math.max(0, ...rows.checkpoints.filter(c => c.state === 'published' || c.state === 'nothing').map(c => c.id))
    for (const c of rows.checkpoints) {
      if (c.id < lastPublished) continue
      const f = { id: c.id, kind: c.kind, state: c.state, error: c.error, updated: c.updated }
      if (c.state === 'failed') out.publication.failed.push(f)
      else if (c.state === 'attention') out.publication.attention.push(f)
      else if (c.state === 'pending') out.publication.pending.push(f)
    }
    for (const i of rows.integrations) {
      const k = i.state as keyof ObservedRun['integration']
      if (k in out.integration) out.integration[k].push({ id: i.id, decision: i.decision, error: i.error, updated: i.updated })
    }
    return out
  }
}

// ch-0012 p4: the open transfer and the last closed one, each joined across the record and the store.
const TRIGGER: Record<TransferPhase, string> = {
  yielding: 'attempt-end', uncertain: 'resolution', yielded: 'publication', published: 'decision', refused: 'resolution',
  assigned: 'continuation', launched: 'node-start', 'taken-up': 'none', withdrawn: 'none', superseded: 'none', cancelled: 'none',
}
export function transferFacts(r: RunRecord, workspace: string, ref: RunRef, exec: ExecStore | null, runUidText: string): TransferFacts[] {
  const all = Object.values(r.transfers ?? {}).sort((a, b) => a.seq - b.seq)
  const open = all.filter(transferOpen)
  const closed = all.filter(t => !transferOpen(t)).at(-1)
  const pl = placementOf(r)
  return [...(closed ? [closed] : []), ...open].map(t => {
    const absent: string[] = [], unavailable: Record<string, string> = {}, contradictions: string[] = []
    let store: import('./exec.ts').TransferStoreEvidence | null = null
    if (exec) { try { store = exec.transferEvidence(workspace, ref, r, t) } catch (e) { unavailable.store = (e as Error).message.slice(0, 300) } } else unavailable.store = 'execution is not configured on this host'
    const entered = transferPhaseEntry(r.history, t)
    if (!entered) absent.push('phase-entry')
    const isOpen = transferOpen(t)
    if (store) {
      if (!store.index) { if (isOpen) absent.push('index') }
      else {
        if (store.index.phase !== t.phase) contradictions.push(`index says ${store.index.phase}, the record ${t.phase}`)
        if (store.index.uid !== store.uid) contradictions.push(`index row is ${store.index.uid}, the record's transfer is ${store.uid}`)
      }
      if (t.phase === 'yielded' && !store.checkpoint) absent.push('source-checkpoint')
      if (t.phase === 'assigned' && !store.jobs.some(j => j.state === 'queued' || j.state === 'claimed')) absent.push('continuation-job')
      if (t.phase === 'launched' && store.attempt && store.attempt.state === 'ended') contradictions.push(`destination attempt ${store.attempt.id} ended in the store (${store.attempt.outcome}) while the record has it open`)
      if (t.phase === 'yielded' && store.checkpoint?.verified) contradictions.push(`source checkpoint ${store.checkpoint.id} is ${store.checkpoint.state}, but the publication is not recorded`)
    }
    const nx = transferNext(t)
    const owner: TransferFacts['owner'] = !isOpen ? { kind: 'none', name: 'nobody' }
      : t.phase === 'yielding' || t.phase === 'launched' ? { kind: 'agent', name: nx.holder }
      : t.phase === 'uncertain' || t.phase === 'refused' ? { kind: 'person', name: nx.holder }
      : t.phase === 'yielded' ? (store?.checkpoint?.mode === 'worker' ? { kind: 'worker', name: t.from.worker ?? 'the source worker' } : { kind: 'wfe', name: nx.holder })
      : t.phase === 'published' ? (store?.coordination ?? true ? { kind: 'coordination', name: 'coordination' } : { kind: 'wfe', name: 'WFE (automatic assignment)' })
      : { kind: 'wfe', name: nx.holder }
    const h = r.control.hold
    return {
      id: t.id, uid: store?.uid ?? null, run: runUidText, node: t.node, previous: t.previous ?? null,
      source: { worker: t.from.worker, attempt: t.from.attempt }, target: t.to, phase: t.phase, open: isOpen,
      entered, requested: { seq: t.seq, at: t.at, by: t.by }, revision: t.revision,
      placement: { node: r.executor.node ?? null, revision: pl.revision, constraint: pl.constraint ? { node: pl.constraint.node, source: pl.constraint.source } : null, uncertain: pl.uncertain ?? null },
      generation: t.launches.length, launches: t.launches,
      yielded: t.yielded ?? null, publication: t.publication ?? null, refusal: t.refusal ? { seq: t.refusal.seq, at: t.refusal.at, by: t.refusal.by } : null,
      assignment: t.assignment ?? null, takenUp: t.takenUp ?? null, closed: t.closed ? { seq: t.closed.seq, at: t.closed.at, by: t.closed.by } : null,
      resolutions: (t.resolutions ?? []).map(x => ({ seq: x.seq, at: x.at, by: x.by, action: x.action, ...(x.to ? { to: x.to } : {}) })),
      next: nx, owner, trigger: TRIGGER[t.phase],
      hold: h ? { kind: h.kind, human: h.kind === 'stopped' || !!h.handoff, cause: h.cause?.code ?? null } : null,
      recordSeq: r.seq, store, absent, unavailable, contradictions,
    }
  })
}

export const runKeyOf = (r: ObservedRun) => runKey({ workflow: r.identity.workflow, run: r.identity.run })

// A queued or claimed job with its admission (improve_wfrun p4).
function jobFacts(j: JobRow, exec: ExecStore | null): NonNullable<ObservedRun['queue']['job']> {
  const d = j.decision_id && exec ? exec.db.prepare('SELECT reconsider FROM decisions WHERE id = ?').get(j.decision_id) as { reconsider: string | null } | undefined : undefined
  return { id: j.id, kind: j.kind, state: j.state, created: j.created, reason: j.reason, receipt: j.receipt, decision: j.decision, decisionId: j.decision_id, deferUntil: j.defer_until,
    reconsider: d?.reconsider ? JSON.parse(d.reconsider) as import('./exec.ts').Reconsider : null,
    admission: j.state === 'claimed' ? 'claimed' : j.decision === 'start' ? 'admitted' : j.decision === 'defer' ? 'deferred' : exec?.workers().coordination ? 'awaiting' : 'admitted',
    // fixes/run_selflock: queued, and the run's own state keeps it from starting.
    blocked: j.state === 'queued' && j.blocked ? { since: j.blocked, reason: (j.note ?? '').replace(/^blocked: /, '') } : null }
}

// agent_session p1: what the record says of the run's sessions.
function sessionFacts(r: RunRecord, policy: 'fresh' | 'run'): SessionFacts {
  const all = r.sessions ?? []
  const last = all.at(-1)
  const cur = last && last.state === 'open' ? last : null
  return {
    policy,
    current: cur ? { id: cur.id, began: cur.began, attempts: cur.attempts, attached: cur.attached ?? null, mismatch: !!cur.mismatch } : null,
    count: all.length,
    ended: all.filter(x => x.state !== 'open').slice(-3).map(x => ({ id: x.id, state: x.state, at: x.ended?.at ?? '', by: x.ended?.by ?? '', reason: x.ended?.reason ?? '' })),
  }
}
