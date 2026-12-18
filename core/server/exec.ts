// Execution management on this host (p4): the queue, the execution slots,
// execution attempts, publication checkpoints and the executors' heartbeats.
// Since project_migration p7 this host is the coordinator of several
// execution nodes (workers, server/workers.ts): one slot per worker (and,
// since p8, the extra slots of the lanes it declares), each
// job claimed only by the worker its run is assigned to, every report fenced
// by the attempt and the worker that owns it.
//
// What is durable work record lives in run.json (shared/run.ts: attempt
// begin and end, stop, hold, resume). What is a fact of this host lives here,
// in <area>/.local/exec/exec.sqlite: which jobs wait, which attempt holds the
// slot, its process id, when it started and ended, its log, and the state of
// publication. The executor (autolab) and the service reach it only through
// these functions (`agdev core exec …`, the HTTP routes), so the rules live once.
//
// Recovery never repeats work by itself: a process that is gone without a
// recorded end becomes `unknown`, a non-zero exit `interrupted`; both hold the
// run until a person resumes it. A request or answer sent twice (same
// receipt) is queued once.
import { BUILTIN_ID, SCOPE_TEXT, methodSessionPolicy, steeredMethod } from '../shared/method.ts'
import { recordCitations } from './citations.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join, posix } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { DEFAULT_LANE, sessionPolicyOf, type Workflow } from '../shared/model.ts'
import { attemptContext, renderContext, type AttemptContext } from '../shared/context.ts'
import { contextErrors, resolveContext } from './context.ts'
import { ContextStore } from './contextStore.ts'
import { placementOf, type PlacementFacts } from '../shared/run.ts'
import { configChanges, currentSession, definitionMeaningBrief, unverifiedReason, unverifiedSession, describeSteps, effectiveOf, holderOf, hostOf, openCorrections, owedInputs, pendingInstructions, receiptOf, runKey, sameConfig, sessionConfig, situation, type AttemptSession, type AttemptSettings, type BecauseRef, type RecoveryAgent, type RunRecord, type RunRef } from '../shared/run.ts'
import { givenMoments, relayLinks, requestFrom, type EndKind } from '../shared/run.ts'
import { activeTransfer, runUid, transferNext, transferPhaseEntry, type Transfer } from '../shared/run.ts'
import { canonicalJson } from '../shared/canonical.ts'
import { cycleLine } from '../shared/cycle.ts'
import { safeWorkerUpdate, type WorkerUpdate } from '../shared/workerUpdate.ts'
import { authLostIn, loginContinued, loginIncident, logTail } from './endKind.ts'
import { wake } from './standing.ts'
import { git } from './git.ts'
import { docStepsOf } from '../shared/compile.ts'
import { WORKFLOW_TALK, WORKFLOW_TALK_INSTRUCTIONS } from '../shared/workflowTalk.ts'
import { assertWorkspaceAllowed, loadBoundary } from './boundary.ts'
import type { Gitea } from './gitea.ts'
import { baseline, publish, publishRun, type Baseline, type RepoStep } from './publish.ts'
import { guardsFor, HOME_WAIT, integrate, type Guard, type IntegrationState, type IntegrationStep } from './integrate.ts'
import { loadRegistry, available, observe, recordedWorkspace, type Registration } from './registry.ts'
import { catalogOf, createRunInCopy, listRuns, readRun, RUN_FILE, runDir, runOp } from './runs.ts'
import { readCopy, runSpace, treeSpace } from './runspace.ts'
import { recordModeAt } from './runrecord.ts'
import { atomicWrite } from './files.ts'
import type { DefinitionCheck } from '../shared/run.ts'
import { LockTimeout, withLock } from './lock.ts'
import { catalogBrief } from '../shared/nodeCatalog.ts'
import { codeVersion } from './version.ts'
import { activityOf } from './activity.ts'
import { DelegateStore, assessDelegation } from './delegate.ts'
import { ReviewHost } from './reviews.ts'
import { hostOwes, owedContinuation, roundLine, roundOf, startedInstances, stillServing } from '../shared/humanReview.ts'
import { assessmentLines } from '../shared/assessment.ts'
import { delegationState, isOpenDelegation, owedAnswers, pendingEvents, transferLines } from '../shared/delegation.ts'
import { ensureIndexes, named, openStore, transaction } from './sqlite.ts'
import { briefedSteps, changeLines, newStepLines, pendingAnswerLines, stateLines } from './continuation.ts'
import { RequestError, Workspace } from './workspace.ts'
import { alignRecordCopy, isCoordinationLane, isCoordinationRun, isLocalNode, laneOn, loadWorkers, nodeOfRecord, workerTree, type WorkersConfig } from './workers.ts'

export const EXECUTOR = 'autolab'

// What the execution host says about itself when it claims (p6): the
// profiles it can launch (name → backend label) and the common workflow
// contract it composes every prompt from. A run's workflow chooses among the
// profiles; the host never launches one it does not have.
//
// sessions (agent_session p1): per profile name ('' = the host's default
// profile), how its harness keeps conversations — `explicit`: a session is
// created under a caller-chosen id and resumed by that id. A profile absent
// here keeps no conversation the host can resume: the `run` policy is
// refused for it, and `fresh` attempts carry no session id.
// What the views say about one worker (p7).
// `busy` is the first open attempt of the default lane (what "the slot" was
// before improve_wfrun p4); `slots` every open attempt of the worker with its
// lane, `lanes` the extra lane names it serves, `load` what its executor last
// measured of its host (p4: evidence for warden's judgment, never a gate).
export interface WorkerState { id: string; label: string; local: boolean; default: boolean; address: string | null; state: 'available' | 'unavailable' | 'unknown'; at: string | null; ageSeconds: number | null; pid: number | null; reported: string | null; detail: string
  // fixes/stall p5: managed processes outstanding on the worker (durable ones from the store, attempt ones from its
  // last heartbeat) with their declared resources; and whether it may run durable jobs (its self-test passed).
  managed: { id: string; scope: string; name: string | null; state: string; workspace: string | null; workflow: string | null; run: string | null; node: string | null; deadline: string | null; resources: Record<string, unknown> | null; outcome: string | null; cleanup: string | null; reported: string | null }[]
  durableJobs: boolean | null
  busy: { attempt: string; workspace: string; workflow: string; run: string; state: string; stopRequested: string | null } | null
  slots: { attempt: string; workspace: string; workflow: string; run: string; state: string; stopRequested: string | null; lane: string; decision: number | null }[]
  lanes: string[]
  coordination: boolean
  queued: { id: number; workspace: string; workflow: string; run: string; kind: string; note: string | null; decision: string | null; deferUntil: string | null }[]
  profiles: string[] | null; facts: WorkerFacts | null; load: WorkerLoad | null
  // failure_farming p3: the worker's health per agent, and why it is degraded (an agent's login lost), or null.
  health: AgentHealth[]; degraded: string | null
  // worker_gate p1 (docs/workers.md *Accepting new runs*): whether the worker starts new runs, as a person
  // switched it; null: never switched (accepting). Always null for the local worker, which has no gate.
  gate: WorkerGate | null; accepting: boolean
  // The agdev release (commit) the worker runs (double_layer_network p1): a remote worker
  // reports its own with its heartbeat; the local one runs the coordinator's. `releaseDiffers`:
  // it is not the coordinator's (null when either is unknown, e.g. a source checkout).
  release: string | null; coordinatorRelease: string | null; releaseDiffers: boolean | null
  // What the worker's follower does about a release that differs (double_layer_network p3): `building` it,
  // `waiting` for live attempts before switching (claiming nothing new), `failed` (the reason; it stays on its
  // release and claims), `pinned` by its operator. Null: nothing to do, or a worker without a follower.
  update: WorkerUpdate | null }
export type { WorkerUpdate } from '../shared/workerUpdate.ts'
export interface HostOffer { profiles?: Record<string, string>; contract?: { name: string; sha256: string }; sessions?: Record<string, 'explicit'> }
// What a worker says about itself (p7) beside its offer: a label, where its
// run copies are, the facts of its host an agent works under (OS, tools,
// display) and the software it runs. Shown in briefs and views; not a gate.
// `load` (improve_wfrun p4): what the executor measured when it reported.
// `services` (fixes/project-services, docs/services.md): the project services the node holds, as its last pass left them.
// `godot` (fixes/stall p4): the read-only Godot inventory of the host (agautolab/godotps.py; `agdev core exec processes`).
export interface WorkerFacts { transfer?: string; label?: string; root?: string; address?: string; servicesRoot?: string; layout?: string; host?: Record<string, string>; software?: Record<string, string>; load?: WorkerLoad; release?: string | null; update?: WorkerUpdate | null; services?: import('../shared/services.ts').ServiceReport[]; agentLogin?: Record<string, AgentLoginCheck>; godot?: { at?: string; host?: string; status?: string; detail?: string; processes?: Record<string, unknown>[] }; managed?: ManagedFacts }
// fixes/stall p5 (docs/workers.md *Managed processes*): what a worker reports of its managed processes — its
// capabilities (the supervisor's self-test) and summaries of its instances (no command lines, paths or control data).
export interface ManagedSummary { id: string; receipt?: string; scope: 'attempt' | 'durable'; name?: string | null; state: string; revision?: number; deadline?: string | null; created?: string | null; started?: string | null; ended?: string | null
  resources?: Record<string, unknown> | null; outcome?: { work?: string; exit?: number | null; detail?: string } | null; cleanup?: { state?: string; detail?: string } | null; delivery?: { state?: string } | null; containment?: { kind?: string } | null
  owner?: { workspace?: string | null; workflow?: string | null; run?: string | null; node?: string | null; attempt?: string | null; worker?: string | null; uid?: string | null }; launch?: string; progress?: string; outputs?: { count: number; missing: string[] } }
export interface ManagedFacts { at?: string; status?: string; capabilities?: Record<string, unknown> | null; inspection?: import('./managed.ts').Inspection; instances?: ManagedSummary[] }
export interface RepairReport { id: string; receipt: string; launch?: string; revision?: number; incident?: string; result?: string; action?: string; cleanup?: { state?: string; detail?: string; at?: string } | null; before?: number; after?: number; at?: string; generation?: number | null }
export type CleanupRepairRow = import('./managed.ts').RepairRow & { tries: number }
export interface ManagedDelivery extends ManagedSummary { result: { receipt: string; outcome: { work: string; exit?: number | null; detail?: string } | null; cleanup: { state?: string; detail?: string } | null; outputs: { files: { path: string; sha256: string; bytes: number }[]; missing: string[] } | null } }
// failure_farming p3 (docs/workers.md *Agent login*): the executor's own check of an agent's login on its host
// (`claude auth status`), with when it was made; it travels with the heartbeat.
export interface AgentLoginCheck { ok: boolean; at: string; detail?: string }
// A worker's health for one agent: false from an `auth` end (by wfe) or a failing check (by the worker); true again
// only from a passing check made after `since`. While false, the worker is offered no work for that agent.
// A worker's gate (worker_gate p1): closed, it starts no attempt of a run it has not worked on yet.
export interface WorkerGate { accepting: boolean; since: string; by: string; reason: string | null }
export interface AgentHealth { worker: string; agent: string; ok: boolean; reason: string; since: string; by: string; attempt: string | null; checked: string | null }
// The agent a backend label needs logged in ("claude_code / anthropic/…" → claude), or null.
export const agentOfBackend = (backend: string | null | undefined): string | null => backend && /^claude_code\b/.test(backend) ? 'claude' : null
export interface WorkerLoad { at: string; cpus?: number; load1?: number; load5?: number; memTotalMB?: number; memFreeMB?: number; gpu?: { name?: string; memUsedMB?: number; memTotalMB?: number; utilPercent?: number }[]; processes?: number; detail?: string }
// How a remote worker sees one run (p7): its own copy, never the
// coordinator's paths.
export interface WorkerView { worker: string; root: string; facts: WorkerFacts }
// Options of a claim (p7): which worker claims (default: the local one), the
// worker's own receipt for this claim (a retransmitted claim gets the same
// answer) and its facts; p8: the lane it claims in (default: `default`).
export interface ClaimOptions { worker?: string; receipt?: string; facts?: WorkerFacts; lane?: string }
// The repositories a remote worker materializes (p7): per repository of the
// copy, its run branch at the commit the coordinator published at dispatch.
export interface DispatchRepo { path: string; kind: string; initialized: boolean; branch: string | null; target: string | null; base: string | null; head: string | null; url: string | null }
// What one attempt is launched with: the recorded settings plus the context
// text the host composes into the prompt.
// session: the conversation this attempt is launched in (agent_session p1);
// a resumed session gets a continuation prompt, a new one the whole bootstrap.
// context (workflow_editor p13, docs/context.md): the scoped context the
// attempt is prepared with, resolved once at claim and persisted as a local
// snapshot; `text` is the snapshot's rendered section, the exact bytes the
// host composes after its common contract (only identities and hashes are
// recorded in run.json).
export interface AttemptExecution { agent: string; profile: string | null; profileFrom?: string; backend: string | null; context: AttemptContext & { text: string }; session?: AttemptSession }

// What the run's frozen documentation policy asks of this attempt (p5): the
// policy, and for every documentation step that is running or ready, its
// purpose, its document and the instructions frozen with the run.
// The run folder is named as a path whatever the policy (tidy p1): "this
// run's folder" in a request or a node's description was resolved against
// the copy's root about half the time, so root report.md / answer.md /
// review.md files read as the project's own and each run overwrote the last.
export const runFolderLine = (r: RunRef) => `Run folder: ${runDir(r)}/ (relative to your working directory, the copy's root). The run's own documents go there: its plan and reports, an answer or review notes, whatever the request or a node asks to write "in the run folder". A file of the same name at the project root reads as the project's own and the next run overwrites it (tidy p1: a freework run wrote its final report as the root report.md, replacing another run's; agops recover runs did the same eleven times). Saving a file there is enough: WFE publishes the folder itself, so leave it out of your own git commands (git refuses them there, improve_wfrun p2).`

// Deliver the built-in contract even while the node follows the initial talk.
// It must not depend on an optional guide read or an editable local catalog.
export function workflowTalkBrief(r: RunRecord): string[] {
  const nodes = Object.entries(effectiveOf(r)?.nodes ?? {}).filter(([id, n]) => n.type === WORKFLOW_TALK && ['pending', 'running', 'waiting'].includes(r.nodes[id]?.state))
  return nodes.length ? ['', `Workflow consultation (${nodes.map(([id]) => `${id}: ${r.nodes[id].state}`).join('; ')}):`, WORKFLOW_TALK_INSTRUCTIONS] : []
}

export function documentationBrief(r: RunRecord): string[] {
  const eff = effectiveOf(r) // the revision in force (p7)
  if (!eff) return ['Documentation policy: none (this run was created before p5); plans and reports are available as optional records.', runFolderLine(r)]
  const d = docStepsOf(eff)
  if (!d.plan && !d.reports && !d.final) return [`Documentation policy: ${eff.policy}. No plan or report is a step of this run; documents can still be written when useful.`, runFolderLine(r)]
  // The steps this run has (p8/ex2: any of the three), by name.
  const named = [d.plan && '_plan', d.reports && '_report.<node>', d.final && '_final-report'].filter(Boolean).join(', ')
  const absent = [!d.plan && 'no plan talk', !d.reports && 'no per-node reports', !d.final && 'no final report'].filter(Boolean)
  const out = [`Documentation policy: ${eff.policy} (${describeSteps(d)}). ${named} ${named.includes(',') ? 'are steps' : 'is a step'} of this run, recorded like any node (start, complete); each is optional; available documents are recorded by hash.${absent.length ? ` This run has ${absent.join(' and ')}: documents can still be written when useful.` : ''}`, runFolderLine(r)]
  const now = [...new Set([...r.execution.active, ...r.execution.ready, ...r.execution.waiting.map(w => w.node)])]
  for (const id of now) {
    const step = eff.nodes[id]?.step
    if (!step) continue
    const state = r.nodes[id]?.state
    out.push('', `Step ${id} (${state === 'pending' ? 'ready' : state}): ${step.purpose}. Document: ${runDir(r)}/${step.output}.${step.for && r.nodes[step.for]?.state === 'completed' ? ` Node ${step.for} is completed; only its report remains.` : ''}`, step.instructions)
  }
  // Steps not reached yet still have a place (tidy p1: run-003 was briefed
  // while only its talk was ready, and never learned where report.md goes).
  const later = Object.entries(eff.nodes).filter(([id, n]) => n.step && !now.includes(id) && r.nodes[id]?.state === 'pending')
  if (later.length) out.push('', `Documents of steps not reached yet: ${later.map(([id, n]) => `${id} → ${runDir(r)}/${n.step!.output}`).join('; ')}.`)
  return out
}
// The person's additional instructions as the attempt starts (p6): the
// unacknowledged ones in full, in arrival order. More may arrive while it
// works; agdev core run state shows them. Acknowledgment is a record, not a gate (p11).
// Challenges the input carried (challenge p1, docs/challenges.md): each as
// it was when attached, its summary in the run folder, and how to read its
// files and trials then and its current revision — a separate, explicit read.
// Files a message carried (p19, docs/message-files.md): each occurrence with
// its source message and how to get its verified bytes on this host.
const fileLine = (a: import('../shared/intake.ts').FileAttachmentRef) => `"${a.name}" (${a.mime}, ${a.bytes} bytes, sha256 ${a.sha256.slice(0, 12)}…) from ${a.conversation} #${a.message}, file ${a.ordinal}: agdev core conversation fetch ${a.conversation} --message ${a.message} --attachment ${a.id}`
export function attachmentBrief(r: RunRecord, dir: string): string[] {
  const all = r.input.attachments ?? []
  if (!all.length) return []
  const challenges = all.filter(a => a.kind === 'challenge'), files = all.filter(a => a.kind === 'file'), cited = all.filter(a => a.kind === 'braindump')
  const words = requestFrom(r.input) === 'agent' ? 'request' : 'person\'s words'
  return [
    // user_catalog p4: named apart from challenges and files, and as what it is.
    ...(cited.length ? [`Braindumps of the catalog cited with the ${words} (${cited.length}): the ground of this request — what the person stands on when asking. Not an instruction to carry out in full, and not a preference. Each as it was when cited, with its review then and the projects grounded on it:`,
      ...cited.map(a => `- ${a.id} "${a.title}" at ${a.commit.slice(0, 12)}: ${dir}/${a.file}; its present text: agdev core catalog braindump show ${a.id}`)] : []),
    ...(challenges.length ? [`Attached to the ${words} (${challenges.length}): durable challenges, each as it was when attached (agdev core challenge help):`,
      ...challenges.map(a => `- ${a.id} "${a.title}" at ${a.commit.slice(0, 12)}: ${dir}/${a.file}; its files and trials then: agdev core challenge show ${a.id} --at ${a.commit.slice(0, 12)}; its latest revision: agdev core challenge show ${a.id}`)] : []),
    ...(files.length ? [`Files the ${words} carried (${files.length}; the original bytes are on the share, checked against their hash when fetched; fetch writes into .local/attachments/ unless --out says otherwise):`,
      ...files.map(a => `- ${fileLine(a)}`)] : []),
  ]
}
// The accepted manifest the run was given (big_long_task p3, docs/manifests.md):
// a readable file, its version and hash, why it is there, and that a delegation carries it on.
export function manifestBrief(r: RunRecord, dir: string): string[] {
  const m = r.input.manifest
  if (!m) return []
  const name = `${m.manifest ?? m.conversation}@v${m.version}`
  return [`Manifest of this task: ${dir}/${m.file} — ${name}${m.catalog ? ` (catalog ${m.catalog.path} at ${m.catalog.commit.slice(0, 12)})` : ''}, sha256 ${m.sha256.slice(0, 12)}… (${m.bytes} bytes), accepted by ${m.accepted.by} at ${m.accepted.at}${m.via ? `; handed on by ${m.via}` : '; given with the request'}. ${m.purpose} Where the request and the manifest differ, the request's explicit words for this piece of work come first. Its bytes again, checked: agdev core manifest get ${name}.`, ...cycleBrief(r)]
}
// situation_aware_workflow p1 (docs/cycles.md): one-off work or a long task's cycle, and what WFE does with its
// routine reviews. Told on every attempt, beside the manifest.
export function cycleBrief(r: RunRecord): string[] {
  const c = r.input.cycle
  const routine = Object.entries(r.nodes).filter(([, n]) => !!n.disposition).map(([id, n]) => `${id}: ${n.disposition!.outcome} (${n.disposition!.reason})`)
  const reserved = Object.values(r.reserved ?? {}).map(x => `${x.id} ${x.kind}${x.point ? ` ${x.point}` : ''}: "${x.clause}" — ${x.needs}${x.question ? ` (question ${x.question})` : ''}`)
  if (!c) return []
  return [
    `Situation: ${cycleLine(c)}`,
    c.policy.ordinaryCycle === 'delegated'
      ? `So: deliver this cycle's result (present it, check it yourself as the agent review says, keep the result link reachable after cleanup) and go on without waiting for the person. A review node marked conditional/routine-review is skipped by WFE once the node before it completes (recorded on the node: no human decision is made). If this work reaches a point the manifest reserves for the person (a named milestone, an operation only the person can do, an irreversible deletion, a direction it does not cover), record it BEFORE completing the node before that review: agdev core run reserve ${runKey(r)} (--point <id> | --kind reserved --clause "<the manifest's words>") --needs "<what needs their judgment>" [--node <n> --ask "<question>" --to ${r.input.onBehalfOf ?? r.input.author ?? 'the person'}]. The review then stays required and is prepared as usual; work that does not depend on the answer goes on.`
      : c.policy.ordinaryCycle === 'required' ? 'So: the person reviews each cycle\'s result; prepare the routine review as usual.' : 'So: the cycle\'s review policy is unspecified; routine reviews stay as the workflow says (required).',
    ...(reserved.length ? [`Reserved points recorded on this run: ${reserved.join('; ')}.`] : []),
    ...(routine.length ? [`WFE's evaluation of review conditions so far: ${routine.join('; ')}.`] : []),
  ]
}
// What an answer's or an instruction's source carried.
export const attachedLines = (s: import('../shared/intake.ts').SourceRef | undefined, indent = '    ') =>
  s?.kind === 'conversation' && s.attachments?.length ? s.attachments.map(a => a.kind === 'file' ? `${indent}file: ${fileLine(a)}` : a.kind === 'braindump' ? `${indent}cited braindump (the ground of these words): ${a.id} "${a.title}" at ${a.commit.slice(0, 12)} — ${a.id.startsWith('cluster:') ? `agdev core catalog cluster show ${a.id.slice(8)}` : `agdev core catalog braindump show ${a.id}`}` : `${indent}attached: ${a.id} "${a.title}" at ${a.commit.slice(0, 12)} — agdev core challenge show ${a.id} --at ${a.commit.slice(0, 12)}`) : []

// What the record owes the run as the attempt starts (fixes/chat_stall p1):
// the same list the scheduler queued from (owedInputs), so the attempt is
// told exactly what it was continued for, node-less answers included.
// Each input's full text is in the sections that follow.
// ch-0012 p3: what a destination attempt is told of the transfer it continues (also in a fresh session).
export function transferBrief(r: RunRecord): string[] {
  const t = activeTransfer(r)
  if (!t || (t.phase !== 'launched' && t.phase !== 'assigned')) return []
  const pub = t.publication ? `${t.publication.state === 'accepted' ? `accepted as it is by ${t.publication.by} (${t.publication.note ?? ''})` : `verified (checkpoint ${t.publication.checkpoint ?? '—'}, ${t.publication.state})`}` : 'not verified'
  return ['', `This attempt continues transfer ${t.id}: ${t.node} moved here (${t.to}) from ${t.from.worker ?? 'the default worker'} (attempt ${t.from.attempt}), asked ${t.at} by ${t.by}.`,
    `- Why it moved: ${t.reason}`, `- Hand-off from the source (the remaining work): ${t.handoff}`, ...(t.inputs.length ? [`- What it names: ${t.inputs.join(', ')}`] : []),
    `- The source's copy: ${pub}; this copy was materialized from it. Worker-local files the source did not commit are not here.`,
    `Start ${t.node} first: agdev core run start ${runKey(r)} ${t.node} (that takes the transfer up), then continue from the hand-off and what the record and the copy already hold — do not redo recorded work. What else is owed (below) comes after. If this worker cannot do it either, record that (fail or ask); do not end silently.`]
}
export function owedBrief(r: RunRecord): string[] {
  const owed = owedInputs(r, { attempt: r.control.attempt?.id }).filter(x => x.kind !== 'start' && x.kind !== 'work' && x.kind !== 'node')
  if (!owed.length) return []
  const waited = new Set(r.execution.waiting.flatMap(w => 'question' in w.on ? [w.on.question] : []))
  const note = (x: (typeof owed)[number]) => x.kind === 'answer' && !waited.has(x.id) ? ` — no node waits on ${x.id}: read it, act on it (reply, ask, add work) and take it up (agdev core run take-up ${runKey(r)} ${x.id})` : ''
  return ['', `Owed to this run now (${owed.length}), first first:`, ...owed.map(x => `- ${x.reason}${x.since ? ` (${x.since})` : ''}${note(x)}`)]
}
export function instructionBrief(r: RunRecord): string[] {
  const all = Object.values(r.instructions ?? {})
  if (!all.length) return []
  const pending = pendingInstructions(r)
  if (!pending.length) return [`Additional instructions: ${all.length}, all acknowledged (agdev core run instructions <run>).`]
  return [
    '', `Additional instructions received and not yet acknowledged (${pending.length}); optional acknowledgment records what you will do (agdev core run ack <run> <id>… --response incorporate|clarify|new-run --note …):`,
    ...pending.flatMap(i => [`- ${i.id}, from ${i.from} at ${i.at}${i.during.length ? ` (while ${i.during.join(', ')} ran)` : ''}:`, ...i.text.split('\n').map(l => `    ${l}`), ...attachedLines(i.source)]),
  ]
}
// The run's presentations as the attempt starts (p7): which revision each
// is, its recorded state, and which questions asked about it. Whether one
// is served now is `agdev core present status <run>`.
// Shared areas (project_migration p6, docs/shares.md): the references the
// input wrote and the run's input sets and outputs, with this host's state.
// A continued attempt first re-checks each input set (sizes, bounded) and
// records what it found, so a changed or missing set is a recorded fact and
// never silently consumed.
async function shareBrief(ws: Workspace, ref: RunRef, r: RunRecord, check: { by: string } | null, view: WorkerView | null = null): Promise<string[]> {
  if (!r.input.references?.length && !r.inputs && !r.outputs) return []
  const m = await import('./shares.ts')
  const run = runKey(ref)
  const unavailableInputs = new Map<string, string>()
  if (check) {
    for (const i of Object.values(r.inputs ?? {})) {
      // cluster_teamwork p3: bounded; an unreachable share records nothing
      // (no input.observe) and the brief says it is unavailable, not missing.
      const { withinBudget } = await import('./shareProbe.ts')
      const found = await withinBudget(
        m.verifyInput(ws, ref, i.id, { by: check.by, via: 'exec', quick: true }).catch(e => e instanceof m.ShareUnavailable
          ? { record: null, status: 'unavailable' as const, detail: e.message }
          : { record: null, status: 'missing' as const, detail: (e as Error).message }),
        () => ({ record: null, status: 'unavailable' as const, detail: 'the check did not finish within its budget (the share does not answer)' }))
      if (found.record) r = found.record
      else if (found.status === 'unavailable') unavailableInputs.set(i.id, found.detail)
      else i.last = { at: new Date().toISOString(), by: check.by, status: found.status, detail: found.detail }
    }
  }
  const { withinBudget } = await import('./shareProbe.ts')
  const a = await withinBudget(m.availability(r).catch(() => null), () => null)
  const out = ['', `Shared areas (agdev core run inputs / outputs ${run}; agdev core share):`]
  const where = view ? 'on the coordinator (agdev core share resolve says where it is on this node)' : 'on this host'
  for (const [k, x] of (r.input.references ?? []).entries()) out.push(`  the input names ${x.ref} — ${a?.references[k]?.state ?? 'unknown (not read within its budget)'} ${where}`)
  for (const i of Object.values(r.inputs ?? {})) out.push(`  input set ${i.id} from ${i.ref}: ${i.count} files, ${i.digest.slice(0, 19)}…, ${i.staging === 'copy' ? `staged in ../inputs/${i.id}/ (the run envelope, beside your checkout)` : 'read in place on the share'}${unavailableInputs.has(i.id) ? `; NOT CHECKED NOW — ${unavailableInputs.get(i.id)}. Wait for the share (agdev core share list) or say that you could not verify it; do not record another source as this set` : ''}; last check ${i.last ? `${i.last.status}${i.last.status !== 'verified' ? ` — ${i.last.detail}. Do not work from it as if it were the selected set: select again (a new set) or report it` : ''}` : 'none'}`)
  for (const o of Object.values(r.outputs ?? {})) out.push(`  output ${o.id} (${o.candidate}) "${o.title}": ${o.digest.slice(0, 19)}… at ${o.ref}; last check ${o.last?.status ?? 'none'}`)
  if (r.input.references?.length && !r.inputs) out.push(`  No input set is selected yet: agdev core run input ${run} <node> --ref <reference> records exactly what you use.`)
  return out
}

// Who resumed: a person, or WFE refusing an end that owed an answer (cluster_building p2).
const resumeLine = (h: { reason?: string; by: string; receipt?: string }) => h.receipt?.startsWith('resume:owed:') || h.receipt?.startsWith('resume:nothing-recorded:')
  ? `WFE did not let the previous attempt end: ${h.reason?.replace(/^Not ended: /, '')}. Do that first.`
  : `The person resumed the run: "${h.reason}" (${h.by}).`

// The facts a remote worker offered about its host (p7), for the brief.
function workerFactLines(f: WorkerFacts): string[] {
  const host = Object.entries(f.host ?? {})
  return host.length ? ['This execution node:', ...host.map(([k, v]) => `  ${k}: ${v}`)] : []
}

// p18: a long-lived run's lists stay short — what is open in full, the
// latest few closed ones, and a count of the rest with where to read them.
const BRIEF_CLOSED = 3
function recentClosed<T>(all: T[], open: (x: T) => boolean): { shown: T[]; folded: number } {
  const closed = all.filter(x => !open(x))
  const keep = new Set(closed.slice(-BRIEF_CLOSED))
  const shown = all.filter(x => open(x) || keep.has(x))
  return { shown, folded: all.length - shown.length }
}
// A standing conductor's own facts (p18, docs/runs.md *Standing runs*).
export function standingBrief(r: RunRecord): string[] {
  const st = r.standing
  if (!st) return []
  const out = ['', `This run is the standing conductor of conversation ${st.conversation} (${st.state} since ${st.since}): one run for the conversation's whole life. When nothing of it is ready or running it rests, holding no attempt and no slot, and the conversation's next words wake it with a new ponder node. Its graph keeps every earlier turn as recorded; agdev core conversation state ${st.conversation} shows the current stretch and what is open in full and folds completed stretches.`]
  const w = st.wakes.at(-1)
  if (w && r.nodes[w.node] && r.nodes[w.node].state !== 'completed') out.push(`This turn: wake ${w.n}, node ${w.node}, for ${w.events.join(', ')} (the instructions below). Completed nodes stay completed and are not repeated; earlier work that is still open (an ask, a review, a child) keeps its own nodes and does not wait on this one.`)
  if (st.held.length) out.push(`Held until the person resumes (agdev core conversation resume ${st.conversation}): ${st.held.join(', ')}. They waited while the room was closed (or before this run stood); they are here for context, not to be taken up unless the person asks.`)
  return out
}

export function presentationBrief(r: RunRecord): string[] {
  const every = Object.values(r.presentations ?? {})
  if (!every.length) return []
  const { shown: all, folded } = recentClosed(every, p => p.state !== 'stopped')
  return ['', `Presentations of this run (agdev core present status <run> says what is served now)${folded ? `; ${folded} earlier stopped one${folded === 1 ? ' is' : 's are'} not listed` : ''}:`,
    ...all.map(p => `- ${p.id} "${p.title}" from ${p.node}: ${p.state}${p.last ? ` (${p.last.detail})` : ''}; revision ${p.revision.slice(7, 19)}…${Object.values(r.questions).filter(q => q.presentation?.id === p.id).map(q => `; asked in ${q.id}`).join('')}`)]
}
// The run's delegations as the attempt starts (p10, docs/delegation.md):
// each with its state, the facts relayed and not yet taken up in full, and
// what is owed. A child created from a delegation is told who asked.
// `assessed` (fix6): the assessment lines of each delegation's result that
// is not taken up yet, from the file layer (ExecStore.assessedLines).
export function delegationBrief(r: RunRecord, assessed: Record<string, string[]> = {}, o: { peerAnswers?: boolean; deliveries?: Record<string, Record<string, { outcome: string; code: string | null; attempts: number | null; firstBlocked: string | null; nextRetry: string | null; blocker: string | null }>> } = {}): string[] {
  const out: string[] = []
  const ent = r.input.entrustedBy
  if (ent?.kind === 'delegation') {
    // Whom the work is for, and who relays it (fix6): misc/freework/run-001…004
    // were asked by ponderer's agent and ended with a file-path report to it;
    // the person it asked for never saw a presentation.
    const person = r.input.onBehalfOf
    out.push('', `This run was requested by another run's agent: ${r.input.requester}, delegating node ${ent.parent.node} of ${ent.parent.project}/${ent.parent.workflow}/${ent.parent.run}${ent.peer ? ` on another agdev installation (${ent.peer.instance}, link request ${ent.peer.request})` : ''}${person ? `, on behalf of ${person}` : ''}. Its request is ${runDir(r)}/${r.input.file}, exactly as that agent wrote it${r.input.original ? ` (the person's own words: ${runDir(r)}/${r.input.original})` : ''}.`,
      `${person ? `The work is for ${person}; ` : ''}${r.input.requester} relays between you: your questions reach it through the request topic, as they would a person (ask them --to ${r.input.requester}), and what you present reaches ${person ?? 'its person'} through it — a presentation you register and ask about is relayed with its link. A report of file paths to ${r.input.requester} is not a presentation to ${person ?? 'the person'}. Who accepts the result: ${ent.accepts === 'person' ? `${person ?? 'the person'} (their answer, relayed)` : `${r.input.requester}`}; the requesting agent records its own answers and decisions.`,
      ...(ent.peer ? [o.peerAnswers
        ? `The requesting installation receives this run's progress and result over the agdev link (docs/peers.md), and its answers, instructions, corrections and cancellation come back the same way: ask ${r.input.requester} as you would (agdev core run ask … --to ${r.input.requester}); the answer arrives as an ordinary answer, a further instruction as an ordinary instruction. It cannot read your files: name what it needs in the question, and commit your work in the run's repositories — the requester receives the commit and the run branch, and fetches them with Git.`
        : `The requesting installation receives this run's progress and result over the agdev link (docs/peers.md). It has not said it can answer over the link (an installation on an older release): work from the request alone, and do not ask ${r.input.requester} anything — a question would leave this run waiting with nobody to answer it. Commit your work in the run's repositories: the requester receives the commit and the run branch, not your files.`] : []),
      `Your result is assessed where ${r.input.requester} receives it: your outcome and report beside the files your copy changed, removed and published (tidy p2). Say what changed and at which commit, which checks actually ran with their results, and what is unverified or left; the paths you name are looked up. When only reporting is left, WFE prints the questions that fit your changes.`)
  }
  out.push(...correctionBrief(r))
  out.push(...reviewBrief(r))
  const every = Object.values(r.delegations ?? {})
  if (!every.length) return out
  const { shown: all, folded } = recentClosed(every, d => isOpenDelegation(d) || pendingEvents(d).length > 0)
  out.push('', `Delegations of this run (agdev core delegate show <run> <d>; help: agdev core delegate help)${folded ? `; ${folded} earlier closed one${folded === 1 ? ' is' : 's are'} not listed (agdev core delegate list ${runKey(r)})` : ''}:`)
  for (const d of all) {
    out.push(`- ${d.id} from ${d.node} to ${d.target.project}/${d.target.workflow}: ${delegationState(d, relayLinks(r), { undelivered: new Set(Object.entries(o.deliveries?.[d.id] ?? {}).filter(([, f]) => !f.outcome.startsWith('applied')).map(([k]) => k)) })}${d.target.instance ? ` on installation ${d.target.instance}` : ''}${d.child ? `; child ${d.child.workflow}/${d.child.run} ${d.child.instance ? `there${d.child.url ? ` (${d.child.url})` : ''}` : `in ${d.child.workspace}`}` : d.target.instance ? '; no run there yet (delivery and acceptance: agdev core peer status)' : '; no child yet (the request is being delivered)'}${d.disposition ? ` — judged ${d.disposition.kind}: ${d.disposition.note}` : ''}`)
    for (const e of pendingEvents(d)) {
      out.push(`  - event ${e.n} (${e.type}${e.question ? ` ${e.question}` : ''}${e.confirms ? ', confirms the result' : e.plan ? ', agrees the plan' : ''}), not taken up:`, ...e.text.split('\n').map(l => `      ${l}`))
      if (e.document) out.push(`      document: ${e.document.path} (${e.document.sha256.slice(0, 12)})`)
      for (const f of e.subject ?? []) out.push(`      presented: ${f.path} (${f.sha256.slice(0, 12)})`)
      if (e.manifest) out.push(`      result manifest ${e.manifest.digest.slice(7, 19)}: ${e.manifest.execution}; report ${e.manifest.report?.path ?? '(none)'}; ${e.manifest.artifacts.length} artifact(s)`)
      if (e.type === 'completed' && assessed[d.id]) out.push(...assessed[d.id].map(l => `    ${l}`))
      // particlelives/freework/run-016: the child's review round reached nobody through the parent.
      if (e.type === 'review-ready' && e.review && d.child) out.push(`      The child handed its result to ${e.review.reviewer}'s human review ${e.review.id}${e.review.subjects.length ? ` (${e.review.subjects.join(' / ')})` : ''}. It waits for ${e.review.reviewer}, not for you: tell them where they are asked, in the words of the conversation or request this run serves — what to look at and that the review page has Start review and the decision (${d.child.instance ? `on installation ${d.child.instance}${d.child.url ? `, from the child's run view ${d.child.url}` : ''}` : `agdev core review show ${d.child.workflow}/${d.child.run} ${e.review.id} --workspace ${d.child.workspace} prints the page link`}). Never review, approve or request changes yourself. Then take the event up (agdev core delegate take-up ${runKey(r)} ${d.id} ${e.n}); their decision continues the child, and its result comes back as an ordinary result.`)
      if (e.type === 'reviewed' && e.review) out.push(`      ${e.review.reviewer || 'The person'} ${e.decision === 'approved' ? 'approved' : 'requested changes in'} review ${e.review.id} of the child; ${e.decision === 'approved' ? 'its cleanup and final steps follow there' : 'the child takes the changes up'}. Nothing for you to decide.`)
    }
    // cluster_building p2: a question taken up and not answered is owed.
    // fixes/stall p1: and a refused answer read, owing its correction; a linked person's answer read, owing its relay.
    for (const o of owedAnswers(d, relayLinks(r))) out.push(o.refused
      ? `  - OWES A CORRECTED ANSWER: your answer ${o.refused.answer} to the child's ${o.question} was refused by the child${o.refused.code ? ` (${o.refused.code})` : ''} and the question is still open there. Read why (agdev core delegate show ${runKey(r)} ${d.id}), then answer again in the form it asks for (agdev core delegate answer ${runKey(r)} ${d.id} ${o.question} --answer "…"), or ask the person with agdev core run ask ${runKey(r)} --to <person> --relays ${d.id}:${o.question} when only they can decide. An attempt that ends owing it is not let end once, and then held.`
      : o.relay ? `  - OWES A RELAY: the person answered ${o.relay}, asked for the child's ${o.question}. Pass their answer on: agdev core delegate answer ${runKey(r)} ${d.id} ${o.question} --answer "…" --because answer:${o.relay}. An attempt that ends owing it is not let end once, and then held.`
      : `  - OWES AN ANSWER: the child's question ${o.question} (event ${o.event}) was taken up ${o.takenUp} and is not answered. Answer it (agdev core delegate answer ${runKey(r)} ${d.id} ${o.question} --answer "…"); when it cannot be answered, answer that and why, or ask the person (agdev core run ask ${runKey(r)} --to <person> --relays ${d.id}:${o.question}). An attempt that ends owing it is not let end once, and then held.`)
    if (isOpenDelegation(d) && d.child && !d.child.instance) out.push(`  - what the child does is its own record's to say: agdev core run state ${d.child.workflow}/${d.child.run} --workspace ${d.child.workspace} (a failed lookup leaves its progress unverified; never report progress from this list alone)`)
    // fixes/stall p1 (16:19 on run-a-017: "agguild is integrating and publishing" while its child still waited on
    // q1): what WFE has not confirmed on the child, and what a person holds, said as such.
    const undelivered = new Set(Object.entries(o.deliveries?.[d.id] ?? {}).filter(([, f]) => !f.outcome.startsWith('applied')).map(([k]) => k))
    for (const t of transferLines(d, relayLinks(r), r.executor.name, { undelivered }).filter(x => x.actor !== 'parent')) {
      const f = t.item ? o.deliveries?.[d.id]?.[t.item] : undefined
      out.push(t.actor === 'person'
        ? `  - WAITS FOR ${t.who}: ${t.text}. Their answer wakes you; relay it with --because. Until then nothing of it has reached the child.`
        : `  - NOT CONFIRMED ON THE CHILD: ${t.text}${f ? ` (${f.outcome}${f.code ? `, ${f.code}` : ''}${f.attempts ? `, ${f.attempts} attempt(s)` : ''}${f.firstBlocked ? `, since ${f.firstBlocked}` : ''}${f.blocker ? `, behind ${f.blocker}` : ''})` : ''}. WFE delivers it; a refusal comes back to you. Until it is applied, do not report the child as acting on it.`)
    }
    // tidy p3: trial 6's account (#481) presented a result returned once as
    // simply done; the correction history reached it only in the reply's output.
    if ((d.revisions ?? []).length || d.reopened?.length) out.push(`  - its history, for your account: ${(d.revisions ?? []).map(r => `result event ${r.event} returned for correction (request ${r.n}: ${r.reason.replace(/\s+/g, ' ').slice(0, 100)})`).join('; ')}${d.reopened?.length ? `; ${d.reopened.length === 1 ? 'a satisfied judgement was' : `${d.reopened.length} satisfied judgements were`} set aside` : ''}`)
    // improve_multinodes p2: how a remote child is reached and judged.
    if (d.target.instance && isOpenDelegation(d)) out.push(`  - on another installation: answer, instruct, revise and cancel go over the agdev link (its receipt, or a refusal as answer-refused, comes back; agdev core delegate show lists both with the remote run's freshness). Its files are read by Git, not agdev core delegate file: git fetch <repository> <commit> as its result names them, and agdev core delegate verify ${runKey(r)} ${d.id} for the manifest's hashes.`)
    const rv = (d.revisions ?? []).at(-1)
    if (rv && delegationState(d) === 'correcting') out.push(`  - result event ${rv.event} was returned for correction (request ${rv.n}, ${rv.at}); the child continues and its next completion comes back as a new result.`)
  }
  if (all.some(d => isOpenDelegation(d) && pendingEvents(d).length)) out.push('Facts can be marked taken up (agdev core delegate take-up <run> <d> <n>…); answer with agdev core delegate answer, record a result judgment with agdev core delegate dispose, or return a result to the same child for what it left out with agdev core delegate revise. When only the child\'s work remains, end the attempt: your attempt holds your worker\'s slot, the child may need it, and its next fact resumes you.')
  return out
}

// The resume reason after an end that left a human review unprepared
// (particlelives/freework/run-016): the person sees nothing until the round
// is prepared, and prepare needs a registered presentation, which is
// registered only from a running node.
export function reviewUnpreparedReason(r: RunRecord, nodes: string[], attempt: string): string {
  const run = runKey(r)
  const graph = effectiveOf(r)
  const pres = Object.values(r.presentations ?? {})
  const before = [...new Set(nodes.flatMap(n => (graph?.edges ?? []).filter(e => e.to === n).map(e => e.from)))]
  const host = before.find(id => graph?.nodes[id]?.type === 'do') ?? before[0] ?? '<the node before it>'
  return [`Not ended: attempt ${attempt} exited with the human review ${nodes.join(', ')} ready and not prepared. The person has nothing to start until you hand it over; waiting does not move the run, and you must not start or complete a review node.`,
    pres.length
      ? `Hand it over now: agdev core review prepare ${run} ${nodes[0]} --summary "<what was done, what to check>" --subject ${pres.at(-1)!.id} (this run's presentations: ${pres.map(p => p.id).join(', ')}).`
      : `This run has registered no presentation, and prepare needs one. A presentation is registered from a running node: start ${host} again (agdev core run start ${run} ${host}), register what the person should look at (agdev core present register ${run} ${host} --source <dir> --entry <file> --review <file.md> --title <text>; for a native app or another PC's screen, a small page with the recording and screenshots and how to see it live), complete ${host} again, then agdev core review prepare ${run} ${nodes[0]} --summary "<what was done, what to check>" --subject p1.`,
    'Then end the attempt: the round waits for the person, and their decision resumes the run.'].join(' ')
}

// Human reviews (p17, docs/reviews.md): a review node ready to be prepared,
// rounds and where they stand, and requested changes in full.
export function reviewBrief(r: RunRecord): string[] {
  const run = runKey(r)
  const graph = effectiveOf(r)
  const ready = r.execution.ready.filter(id => graph?.nodes[id]?.type === 'review' && !roundOf(r, id))
  const every = Object.values(r.reviews ?? {})
  if (!ready.length && !every.length) return []
  const { shown: rounds, folded } = recentClosed(every, v => v.state !== 'complete' && v.state !== 'cancelled' || owedContinuation(v) || !!v.release?.unlocked.some(n => r.execution.ready.includes(n)))
  const out = ['', `Human review (agdev core review help)${folded ? `; ${folded} earlier finished round${folded === 1 ? ' is' : 's are'} not listed (agdev core review list ${run})` : ''}:`]
  for (const id of ready) out.push(`- ${id} is a human review node, ready: after your own review, hand the result to the person with agdev core review prepare ${run} ${id} --summary "<what was done, what to check>" --subject <p1 | d1[:p2] | workspace:workflow/run:p1>…. Until you prepare it the person has nothing to start, and ending the attempt holds the run (review-unprepared).${Object.keys(r.presentations ?? {}).length ? '' : ' This run has registered no presentation and prepare needs one: register it from a running node first (start the node before the review again if it is completed, agdev core present register, complete it).'} Never start, wait on or complete it yourself (refused), and never hand it to the requesting agent instead: the review is the person's even when an agent asked. Their review needs no process: end the attempt once your other work is done; the person starts it with one button, and approval or requested changes come back as records.`)
  for (const v of rounds) {
    out.push(`- ${roundLine(v)}`)
    if (owedContinuation(v)) {
      const handed = v.cleanup?.state === 'handed' ? startedInstances(v) : []
      out.push(`    ${v.decision!.by}${v.decision!.synthetic ? ' (a synthetic check actor)' : ''} requested changes at ${v.decision!.at}: ${v.decision!.feedback.split('\n').join('\n    ')}`,
        `    Take them up (agdev core review take-up ${run} ${v.id}) and append the work as nodes after ${v.node} — your own work node, or the same child again (reopen its delegate node with agdev core run start ${run} <node> --reason "…", then agdev core delegate revise ${run} <d> --follow-up ${v.id} --instruction "…" --reason "…") — and a new human review node after it (agdev core nodes instantiate human-review --run ${run} --after <work>), prepared with the corrected presentations. The run stays open until then. If nothing should change: agdev core review take-up ${run} ${v.id} --no-change --note "why".`,
        ...(handed.length ? [`    The review left ${handed.map(x => x.instance).join(', ')} serving; it is yours now: keep it to compare, or stop it (agdev core review cleanup ${run} ${v.id}). The next approval stops what is left.`] : []))
    }
    // The work an approval made ready (p17 ex1), while it is still ready.
    const next = v.release?.unlocked.filter(n => r.execution.ready.includes(n)) ?? []
    if (v.state === 'complete' && next.length) {
      const stopped = v.cleanup?.results.filter(c => c.status === 'stopped').map(c => c.instance) ?? []
      const on = stillServing(v)
      out.push(`    ${v.decision!.by}${v.decision!.synthetic ? ' (a synthetic check actor)' : ''} approved it at ${v.decision!.at}${v.decision!.feedback ? `: ${v.decision!.feedback.split('\n').join('\n    ')}` : ''}`,
        `    Ready now because of it: ${next.join(', ')}. Do that work as usual. ${stopped.length ? `WFE's review cleanup already stopped and verified ${stopped.join(', ')}; stopping it again reports that nothing serves it. ` : ''}${on.length ? `Not stopped by the review: ${on.map(c => `${c.instance} (${c.status === 'left' ? `serving for ${c.owner ?? 'its run'}` : `kept${c.owner ? ` for ${c.owner}` : ''}`})`).join(', ')}. ` : ''}The approval asks for nothing more of the person.`)
    }
  }
  return out
}

// Corrections the delegating run returned this run's result with, not yet
// addressed (fix6), in full.
export function correctionBrief(r: RunRecord): string[] {
  const open = openCorrections(r)
  if (!open.length) return []
  const run = runKey(r)
  return ['', `The delegating run returned your completed result for correction; this run is open for it again (agdev core run correction ${run}):`,
    ...open.flatMap(k => [`- ${k.id} from ${k.from}${k.by !== k.from ? ` (relayed by ${k.by})` : ''} at ${k.at}, returning the result completed at seq ${k.result.seq}:`, `    why: ${k.reason.split('\n').join(' ')}`, `    add: ${k.text.split('\n').join('\n    ')}`]),
    `Add the missing work as new nodes with your ordinary adjustment (agdev core nodes instantiate <template> --run ${run} --file <draft> …, then agdev core run adjust ${run} --definition <draft> --reason "…") and perform it; completed work stays as it is and is not repeated to obtain a new result. Present what the person should see through a present node, take its feedback and plan its cleanup as the catalog expects. If nothing needs to change: agdev core run correction ${run} ${open[0].id} --no-change --note "why". Your next completion is a new result for the delegating run.`]
}

// The attempts of a session from the last one that was given the whole
// bootstrap (the session's first attempt, or a reconstruction) on, of
// `attempts` (the session's attempts, in order).
function sinceBootstrap(r: RunRecord, attempts: string[]): string[] {
  const cur = currentSession(r)
  const out: string[] = []
  for (const a of [...attempts].reverse()) {
    out.unshift(a)
    const begin = r.history.find(e => e.op === 'attempt.begin' && (e as { attempt?: string }).attempt === a) as { settings?: AttemptSettings } | undefined
    if (a === cur?.attempt || begin?.settings?.session?.reconstruct) break
  }
  return out
}

// `operator` (project_migration p8): the executing attempt of another run
// that performs this control act (an agent operating the run, as a person would).
export interface ControlMeta { because?: BecauseRef; attempt?: string; operator?: { run: string; attempt: string }; receipt?: string }
const controlMeta = (m: ControlMeta) => ({ ...(m.because ? { because: m.because } : {}), ...(m.attempt ? { attempt: m.attempt } : {}), ...(m.operator ? { operator: m.operator } : {}), ...(m.receipt ? { receipt: m.receipt } : {}) })
const now = () => new Date().toISOString()
const posixJoin = posix.join
// The end the executor's launch gate wrote beside an attempt's log
// (`exit <code>` / `signal <name>`, project_migration p7), or null.
function exitFile(file: string): { code: number | null; signal: string | null } | null {
  let t: string
  try { t = readFileSync(file, 'utf8').trim() } catch { return null }
  const [kind, v] = t.split(/\s+/)
  if (kind === 'exit' && /^\d+$/.test(v ?? '')) return { code: Number(v), signal: null }
  if (kind === 'signal' && v) return { code: null, signal: v }
  return null
}
const alive = (pid: number | null) => { if (!pid) return false; try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }

// fixes/longtask_board p3 (docs/storage.md *Lifetime*): every run's agent is told its copy is temporary.
// controllable_run p4: it names the record mode in force and what of the run folder that commits.
const RECORD_FROM_TEXT = { workflow: 'the workflow\'s declaration', project: 'the project\'s default', installation: 'the installation\'s default', builtin: 'the default' } as const
function lifetimeLine(r: import('../shared/run.ts').RunRecord): string {
  const mode = r.definition.record ?? 'all'
  const from = RECORD_FROM_TEXT[r.definition.recordFrom ?? 'builtin']
  const head = 'This copy and its envelope are deleted about a day after the run finishes.'
  if (mode === 'none') return `${head} Record: none (${from}) — nothing of the run folder is committed; what must last is handed over as a delivery through the project command that offers \`artifact.submit.v1\` (\`agdev commands --capability artifact.submit.v1\`) before the run ends.`
  if (mode === 'documents') return `${head} Record: documents (${from}) — of the run folder only its .md and .txt files (and presentation and shared-output manifests) are committed; any other result to keep is handed over as a delivery through the project command that offers \`artifact.submit.v1\` (\`agdev commands --capability artifact.submit.v1\`) before the run ends. Work on the project itself is committed as usual.`
  return `${head} Record: all (${from}) — the whole run folder is committed. What must last goes into the repository (commit it; integration brings it to the default branch) or, if large, is handed over as a delivery through the project command that offers \`artifact.submit.v1\` (\`agdev commands --capability artifact.submit.v1\`), before the run ends.`
}

export interface ExecContext { registryFile: string; area: string; gitea?: Gitea; executor?: string }

// `decision` (improve_wfrun p4, docs/coordination.md): how the job is
// admitted — `start` (warden's decision, or a standing one of its run),
// `defer` (warden deferred it; `defer_until` when it is looked at again by
// time), NULL: awaiting warden's decision. `decision_id` names the row.
export const BLOCKED_RETRY_MS = 60_000
export interface Continued { job: JobRow | null; why: string }
export interface JobRow { id: number; receipt: string; kind: 'start' | 'resume'; workspace: string; workflow: string; run: string; reason: string; state: 'queued' | 'claimed' | 'done' | 'dropped'; created: string; claimed: string | null; attempt: string | null; note: string | null; worker: string | null; decision: 'start' | 'defer' | null; decision_id: number | null; defer_until: string | null; subject?: string | null; blocked?: string | null; blocked_checked?: string | null }
export interface AttemptRow { id: string; job: number; workspace: string; workflow: string; run: string; host: string; pid: number | null; state: 'launching' | 'running' | 'ended'; began: string; ended: string | null; exit_code: number | null; signal: string | null; outcome: string | null; log: string | null; stop_requested: string | null; backend: string | null; baseline: string | null; worker: string | null; claim: string | null; response: string | null; lane: string | null; decision: number | null }
// One coordination decision (improve_wfrun p4): what warden decided about a
// run's queued work, why, on what it looked at, and what came of it.
// `scope` run: a `start` stands for the run's later jobs on that worker and a
// `defer` for them too, until a later decision; job: this job only.
// `state`: applied, stale (the basis it was made on had changed; nothing
// applied), refused (a constraint or the record refused it), superseded.
export interface DecisionRow { id: number; at: string; by: string; action: 'start' | 'defer' | 'assign' | 'note' | 'refuse'; workspace: string; workflow: string; run: string; job: number | null; worker: string | null; scope: 'run' | 'job'; reason: string; observations: string | null; assumptions: string | null; reconsider: string | null; basis: string | null; state: 'applied' | 'stale' | 'refused' | 'superseded'; detail: string | null; agent: string | null; attempt: string | null; woken: string | null; batch: number | null; placement?: string | null }
// ch-0012 p1: where a run is placed now, as admission binds to it: the worker, the placement revision, and since when.
export interface PlacementStamp { node: string; revision: string; since: string }
// What a decision did, apart (ch-0012 p1): a changed assignment, a standing permission, a specific job's admission —
// and, when none of that can advance the run by itself, what it waits for and what wakes it.
export interface DecisionEffects { assigned: { from: string; to: string; revision: string } | null; standing: { worker: string; revision: string } | null; admitted: { job: number; worker: string } | null; deferred: { job: number | null } | null; queuedJob: number | null }
export interface AdvanceBlocker { kind: 'no-job' | 'attempt-open' | 'held' | 'stop-pending' | 'waiting' | 'cancelled' | 'completed' | 'worker-unavailable' | 'worker-unknown' | 'placement-uncertain'; text: string; holder?: string | null; wake?: string | null; deadline?: string | null }
export interface Reconsider { until?: string; on?: string[] }
// Attempts in a window (big_long_task p7, ExecStore.attemptsWindow).
export interface AttemptsWindow {
  schema: 'ag.wfe-attempts.v1'; observed: string; from: string; to: string; total: number; next: string | null
  attempts: { id: string; worker: string; workspace: string; workflow: string; run: string; lane: string; job: number; state: AttemptRow['state']; began: string; ended: string | null; outcome: string | null; stopRequested: string | null; decision: { id: number; by: string | null; at: string | null; action: string | null; reason: string | null } | null }[]
  queued?: { job: number; workspace: string; workflow: string; run: string; kind: string; reason: string; state: string; created: string; worker: string | null; admission: 'admitted' | 'deferred' | 'awaiting'; deferUntil: string | null; note: string | null; decision: { id: number; by: string | null; at: string | null; worker: string | null; reason: string | null; reconsider: Reconsider | null } | null }[]
}
// What prompts warden to look (p4): a job queued, an attempt ended, a
// worker's contact gained or lost, an explicit request to reconsider, a
// deferral's wake time. `taken_by` is the coordination attempt that had it.
export type CoordinationEventKind = 'queued' | 'attempt-ended' | 'worker-available' | 'worker-unavailable' | 'worker-degraded' | 'reconsider' | 'wake' | 'transfer' // transfer: ch-0012 p3, a transfer's phase changed
export interface CoordinationEventRow { id: number; at: string; kind: CoordinationEventKind; workspace: string | null; workflow: string | null; run: string | null; job: number | null; attempt: string | null; worker: string | null; detail: string | null; taken_by: string | null; taken_at: string | null }
// One coordination run's turn (p4): created when something awaits a
// decision, one at a time; ended with how many decisions it applied.
export interface CoordinationBatchRow { id: number; created: string; state: 'creating' | 'open' | 'ended' | 'failed' | 'lost'; workspace: string | null; workflow: string | null; run: string | null; job: number | null; attempt: string | null; ended: string | null; outcome: string | null; decisions: number; error: string | null }
// Why a queued job is not claimable yet, or is (p4).
export type Admission = { ok: true; decision: number | null; how: 'decision' | 'standing' | 'coordination' } | { ok: false; why: string; awaiting: boolean; decision: number | null }
export interface CoordinationRunFacts { readable: boolean; project: string | null; request: string | null; active: string[]; ready: string[]; progress: { op: string; at: string; node: string | null; text: string | null } | null; situation: string | null; hold: string | null; placed: string | null; constraint: string | null; requester: string | null; created: string | null; seq: number | null; placement?: { revision: string; required: string | null; source: string; uncertain: string | null } | null }
// What warden reads before deciding (p4): every worker with its contact,
// load and open attempts; every queued ordinary job with its admission;
// recent decisions, pending events, the coordination path's own state.
export interface CoordinationView {
  schema: 'ag.wfe-coordination.v1'; observedAt: string; configured: boolean; coordination: import('./workers.ts').CoordinationSetting | null
  transfers?: { workspace: string; workflow: string; run: string; transfer: string; uid: string; node: string; from: string | null; to: string; phase: string; since: string; reason: string | null; holder: string | null; next: string | null; checkpoint: { id: number; state: string; error: string | null } | null; placement: string | null; awaitingDecision: boolean }[] // ch-0012 p3
  turn: { id: number; state: string; run: string | null; attempt: string | null; since: string } | null
  stalled: { since: string; failures: number; until: string; last: string } | null
  recentTurns: { id: number; state: string; run: string | null; created: string; ended: string | null; outcome: string | null; decisions: number; error: string | null }[]
  workers: { id: string; label: string; local: boolean; default: boolean; coordination: boolean; accepting: boolean; state: string; heartbeatAt: string | null; ageSeconds: number | null; load: WorkerLoad | null; profiles: string[] | null; host: Record<string, string> | null; services: import('../shared/services.ts').ServiceReport[]
    attempts: { attempt: string; workspace: string; workflow: string; run: string; project: string | null; lane: string; coordination: boolean; state: string; began: string; stopRequested: string | null; decision: number | null; request: string | null; active: string[]; progress: CoordinationRunFacts['progress']; logLast: string | null; pid: number | null }[] }[]
  queued: { job: number; workspace: string; workflow: string; run: string; project: string | null; kind: string; reason: string; created: string; worker: string; lane: string; admission: 'awaiting' | 'deferred' | 'admitted'; decision: { id: number; by: string; at: string; action: string; scope: string; reason: string; reconsider: Reconsider | null } | null; note: string | null; servable: boolean; request: string | null; requester: string | null; created_run: string | null; ready: string[]; situation: string | null; placed: string | null; constraint: string | null; basis: string | null; placement?: CoordinationRunFacts['placement'] }[]
  decisions: (Omit<DecisionRow, 'observations' | 'assumptions' | 'reconsider' | 'agent'> & { observations: string[] | null; assumptions: string[] | null; reconsider: Reconsider | null; agent: RecoveryAgent | null })[]
  events: CoordinationEventRow[]
  needs: { yes: boolean; why: string[] }
}
// One integration of an accepted result (p9, server/integrate.ts): queued
// when the acceptance exists, carried out once the run is completed and
// saved, its steps the per-repository journal.
export interface IntegrationRow { id: number; workspace: string; workflow: string; run: string; decision: number; state: 'queued' | 'running' | 'superseded' | IntegrationState; created: string; updated: string; steps: string; error: string | null; requested_by: string }
// ch-0012 p3: the index of open transfers (rebuildable from the records).
// ch-0012 p4: the store's side of one transfer (ExecStore.transferEvidence; docs/observation.md *Worker transfers*).
export interface TransferStoreEvidence {
  uid: string
  index: { phase: string; since: string; uid: string; target: string; updated: string } | null
  checkpoint: { id: number; attempt: string | null; state: string; mode: string | null; error: string | null; created: string; updated: string; verified: boolean } | null
  decisions: { id: number; at: string; by: string; action: string; worker: string | null; scope: string; job: number | null; state: string; reconsider: Reconsider | null }[]
  decision: TransferStoreEvidence['decisions'][number] | null // the last applied one since the phase entry
  dueEvent: { id: number; kind: string; at: string; taken: boolean } | null // the first event a deferral named, after it
  owed: string | null // the receipt of the continuation the record owes (assigned)
  jobs: { id: number; receipt: string; kind: string; state: string; worker: string | null; decision: string | null; decisionId: number | null; deferUntil: string | null; note: string | null; created: string; claimed: string | null; attempt: string | null; owedReceipt: boolean }[]
  attempt: { id: string; worker: string | null; state: string; began: string; ended: string | null; outcome: string | null } | null // the last destination attempt
  sourceAttempt: TransferStoreEvidence['attempt'] // the source attempt's row (its end decides the yield)
  claim: { id: string; worker: string | null; state: string; began: string; ended: string | null } | null // the attempt a claimed job made
  source: { id: string; state: string; accepting: boolean; heartbeatAt: string | null; transfer: boolean; local: boolean } | null
  target: TransferStoreEvidence['source']
  coordination: boolean
  awaitingDecision: boolean | null // the scheduler's own predicate, for comparison only
  repairs: TransferRepairRow[] // the guarded repairs recorded for this transfer (ch-0012 p4)
}
// ch-0012 p4 (docs/runs.md *Repairing a stalled transfer*): one effect a recovery may ask WFE to restore, and its journal.
export const TRANSFER_REPAIR_EFFECTS = ['resubmit-checkpoint', 'record-publication', 'restore-need', 'derive-assignment', 'derive-continuation'] as const
export type TransferRepairEffect = typeof TRANSFER_REPAIR_EFFECTS[number]
export interface TransferBasis { transfer: string; phase: string; phaseSeq: number | null; generation: number; revision: string }
export interface TransferRepairRow { receipt: string; uid: string; incident: string; effect: string; basis: TransferBasis; by: string; state: 'started' | 'done' | 'refused'; outcome: string; detail: string; at: string }
export interface TransferProposal { effect: TransferRepairEffect | 'none'; why: string; prerequisites: string[]; basis: TransferBasis | null }
export interface TransferRepairResult { receipt: string; effect: string; outcome: string; state: 'done' | 'refused'; written: boolean; recorded: boolean; detail: string; inspection: TransferInspection }
export interface TransferInspection { run: string; ref: string; workspace: string; recordSeq: number | null; transfer: import('./observe.ts').TransferFacts | null; proposal: TransferProposal; record: { hold: string | null; stop: boolean; cancelled: boolean; attempt: string | null } }
// ch-0012 p4: the index's closed phases (the record's TRANSFER_CLOSED, and `retired`: a row no record names any more).
export const TRANSFER_CLOSED_SQL = "'taken-up', 'withdrawn', 'superseded', 'cancelled', 'retired'"
export interface TransferRow { workspace: string; workflow: string; run: string; transfer: string; uid: string; node: string; source: string | null; target: string; phase: string; since: string; checkpoint: number | null; updated: string }
export interface CheckpointRow { id: number; workspace: string; workflow: string; run: string; kind: string; attempt: string | null; state: 'pending' | 'published' | 'nothing' | 'attention' | 'failed'; created: string; updated: string; steps: string; error: string | null; baseline: string | null; mode: 'run-copy' | 'worker' | null }

// The workflow definition in force for a run: its active adjusted revision
// (p7), or the frozen root definition.
export function activeWorkflow(rec: RunRecord, bundle: import('./runs.ts').Bundle): Workflow | undefined {
  const rev = rec.definition.active ? bundle.revisions?.find(x => x.revision === rec.definition.active)?.workflow : undefined
  return rev ?? bundle.entries[rec.definition.root]?.workflow
}

// A worker's part in a run's deletion (fixes/longtask_board p3): remove its copy.
export interface StorageTask { workspace: string; workflow: string; run: string; action: 'remove' }

export interface ProcessRow { id: string; worker: string; workspace: string | null; workflow: string | null; run: string | null; node: string | null; scope: string; name: string | null; state: string; revision: number | null
  deadline: string | null; resources: string | null; outcome: string | null; cleanup: string | null; progress: string | null; delivered: string | null; reported: string }
// The note of a job that waits for a closed worker (worker_gate p1); `closed to new runs` makes it unservable.
const gateNote = (worker: string, g: WorkerGate): string => `waiting for worker ${worker}: closed to new runs (by ${g.by}, since ${g.since}${g.reason ? `; ${g.reason}` : ''})`

// The coordination turn a job was queued for (improve_wfrun p4), from its receipt.
const turnOfReceipt = (receipt: string): number | null => { const m = /^request:coordinate:turn-(\d+)$/.exec(receipt); return m ? Number(m[1]) : null }

export interface ProcessStopObligation { schema: 'ag.process-stop.v1'; id: string; worker: string; launch: string | null; reservation: string; runUid: string; cause: 'run-cancelled' | 'run-completed' | 'requested' | 'node-cancelled'; reason: string; receipt: string }
export class ExecStore {
  readonly db: DatabaseSync
  readonly ctx: ExecContext
  constructor(ctx: ExecContext) {
    this.ctx = ctx
    const dir = join(ctx.area, '.local', 'exec')
    mkdirSync(join(dir, 'logs'), { recursive: true })
    this.db = openStore('exec store', join(dir, 'exec.sqlite'), [{
      version: 1, // p4/p5 tables (created before versions were kept; adopted as they are)
      up: db => db.exec(`
        CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY, receipt TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, workspace TEXT NOT NULL, workflow TEXT NOT NULL, run TEXT NOT NULL,
          reason TEXT NOT NULL, state TEXT NOT NULL, created TEXT NOT NULL, claimed TEXT, attempt TEXT, note TEXT);
        CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, job INTEGER NOT NULL, workspace TEXT NOT NULL, workflow TEXT NOT NULL, run TEXT NOT NULL, host TEXT NOT NULL,
          pid INTEGER, state TEXT NOT NULL, began TEXT NOT NULL, ended TEXT, exit_code INTEGER, signal TEXT, outcome TEXT, log TEXT, stop_requested TEXT, backend TEXT, baseline TEXT);
        CREATE TABLE IF NOT EXISTS checkpoints (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, workflow TEXT NOT NULL, run TEXT NOT NULL, kind TEXT NOT NULL, attempt TEXT,
          state TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, steps TEXT NOT NULL, error TEXT, baseline TEXT);
        CREATE TABLE IF NOT EXISTS heartbeat (name TEXT PRIMARY KEY, at TEXT NOT NULL, pid INTEGER, detail TEXT);
      `),
    }, {
      version: 2, // p9: the integration journal, one row per accepted decision of a run
      up: db => db.exec(`
        CREATE TABLE integrations (id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, workflow TEXT NOT NULL, run TEXT NOT NULL, decision INTEGER NOT NULL,
          state TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, steps TEXT NOT NULL, error TEXT, requested_by TEXT NOT NULL,
          UNIQUE (workspace, workflow, run, decision));
        -- How a checkpoint publishes, fixed when it is made: 'run-copy' (its
        -- run branches) or NULL (the project workspace's branches, before p9).
        -- A retry never reinterprets an old checkpoint after its run moved.
        ALTER TABLE checkpoints ADD COLUMN mode TEXT;
      `),
    }, {
      version: 3, // project_migration p7: execution nodes. Everything recorded so far ran on the local worker.
      up: db => {
        db.exec(`
          ALTER TABLE attempts ADD COLUMN worker TEXT;
          -- the worker's receipt of the claim that made the attempt, and the
          -- claim's answer for a retransmission (remote workers)
          ALTER TABLE attempts ADD COLUMN claim TEXT;
          ALTER TABLE attempts ADD COLUMN response TEXT;
          ALTER TABLE jobs ADD COLUMN worker TEXT;
          ALTER TABLE heartbeat ADD COLUMN offer TEXT;
        `)
        const local = loadWorkers(ctx.area).local
        db.prepare('UPDATE attempts SET worker = ?').run(local)
        db.prepare('UPDATE jobs SET worker = ?').run(local)
        // The heartbeat was keyed by the executor's name; it is the local worker's.
        db.prepare('DELETE FROM heartbeat WHERE name = ?').run(local)
        db.prepare('UPDATE heartbeat SET name = ?').run(local)
      },
    }, {
      // project_migration p8: worker lanes. The lane an attempt was claimed
      // in; NULL is the default lane, which every attempt so far held.
      version: 4,
      up: db => db.exec('ALTER TABLE attempts ADD COLUMN lane TEXT'),
    }, {
      // improve_wfrun p4: agent-directed execution coordination. Jobs carry
      // warden's decision; decisions, the events that prompt them and the
      // coordination runs' turns are journaled here. Jobs queued before this
      // release await a decision like any other.
      version: 5,
      up: db => db.exec(`
        ALTER TABLE jobs ADD COLUMN decision TEXT;
        ALTER TABLE jobs ADD COLUMN decision_id INTEGER;
        ALTER TABLE jobs ADD COLUMN defer_until TEXT;
        ALTER TABLE attempts ADD COLUMN decision INTEGER;
        ALTER TABLE heartbeat ADD COLUMN seen_state TEXT;
        CREATE TABLE decisions (id INTEGER PRIMARY KEY, at TEXT NOT NULL, by TEXT NOT NULL, action TEXT NOT NULL, workspace TEXT NOT NULL, workflow TEXT NOT NULL, run TEXT NOT NULL,
          job INTEGER, worker TEXT, scope TEXT NOT NULL, reason TEXT NOT NULL, observations TEXT, assumptions TEXT, reconsider TEXT, basis TEXT, state TEXT NOT NULL, detail TEXT,
          agent TEXT, attempt TEXT, woken TEXT, batch INTEGER);
        CREATE INDEX decisions_run ON decisions (workspace, workflow, run, id);
        CREATE TABLE coordination_events (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, workspace TEXT, workflow TEXT, run TEXT, job INTEGER, attempt TEXT, worker TEXT, detail TEXT, taken_by TEXT, taken_at TEXT);
        CREATE TABLE coordination_batches (id INTEGER PRIMARY KEY, created TEXT NOT NULL, state TEXT NOT NULL, workspace TEXT, workflow TEXT, run TEXT, job INTEGER, attempt TEXT, ended TEXT, outcome TEXT, decisions INTEGER NOT NULL DEFAULT 0, error TEXT);
      `),
    }, {
      // fixes/run-status-gaps: the run a submission's job is about
      // (`<workspace>:<workflow>/<run>`; Observer's recovery requests), so
      // the run it recovers can say a recovery is on it.
      version: 6,
      up: db => db.exec(`
        ALTER TABLE jobs ADD COLUMN subject TEXT;
        CREATE INDEX jobs_subject ON jobs (subject, id);
      `),
    }, {
      // fixes/run_selflock: a job the run's own state keeps from starting
      // (its context cannot be prepared) stays queued as blocked: since when,
      // and when the claim last looked.
      version: 7,
      up: db => db.exec(`
        ALTER TABLE jobs ADD COLUMN blocked TEXT;
        ALTER TABLE jobs ADD COLUMN blocked_checked TEXT;
      `),
    }, {
      // doer p3 (docs/execution-methods.md *Adherence*): each operation of an open attempt the
      // record refused — the attempt, when, the operation, its node and the code; no text.
      version: 8,
      up: db => db.exec(`
        CREATE TABLE refusals (id INTEGER PRIMARY KEY, attempt TEXT NOT NULL, at TEXT NOT NULL, op TEXT NOT NULL, node TEXT, code TEXT NOT NULL);
        CREATE INDEX refusals_attempt ON refusals (attempt, id);
      `),
    }, {
      // failure_farming p3 (docs/workers.md *Agent login*): a worker's health per agent.
      version: 9,
      up: db => db.exec(`
        CREATE TABLE health (worker TEXT NOT NULL, agent TEXT NOT NULL, ok INTEGER NOT NULL, reason TEXT NOT NULL, since TEXT NOT NULL, by TEXT NOT NULL,
          attempt TEXT, checked TEXT, PRIMARY KEY (worker, agent));
      `),
    }, {
      // worker_gate p1 (docs/workers.md *Accepting new runs*): a person's switch per remote worker. No row: accepting.
      version: 10,
      up: db => db.exec(`
        CREATE TABLE gate (worker TEXT PRIMARY KEY, accepting INTEGER NOT NULL, since TEXT NOT NULL, by TEXT NOT NULL, reason TEXT);
      `),
    }, {
      // fixes/stall p5 (docs/workers.md *Managed processes*): the latest report of each durable managed process by
      // its worker. Views, admission and the stops a worker is asked to carry out read it; it authorizes no signal.
      version: 11,
      up: db => db.exec(`
        CREATE TABLE processes (id TEXT PRIMARY KEY, worker TEXT NOT NULL, workspace TEXT, workflow TEXT, run TEXT, node TEXT, scope TEXT NOT NULL,
          name TEXT, state TEXT NOT NULL, revision INTEGER, deadline TEXT, resources TEXT, outcome TEXT, cleanup TEXT, progress TEXT, delivered TEXT, reported TEXT NOT NULL);
        CREATE INDEX processes_worker ON processes (worker, state);
      `),
    }, {
      // fixes/stall p6 (docs/workers.md *Managed processes*): one guarded cleanup repair per incident and immutable
      // target (`cleanup:<incident>:<worker>/<handle>#<launch>`), from the request through the worker's claim to its
      // outcome. The worker is asked through its heartbeat answer and reports through its process sync.
      version: 12,
      up: db => db.exec(`
        CREATE TABLE process_repairs (receipt TEXT PRIMARY KEY, incident TEXT NOT NULL, worker TEXT NOT NULL, handle TEXT NOT NULL, launch TEXT NOT NULL,
          expect_revision INTEGER NOT NULL, reason TEXT NOT NULL, actor TEXT NOT NULL, state TEXT NOT NULL, code TEXT, detail TEXT, outcome TEXT,
          requested TEXT NOT NULL, valid_until TEXT NOT NULL, dispatched TEXT, tries INTEGER NOT NULL DEFAULT 1, updated TEXT NOT NULL);
        CREATE INDEX process_repairs_worker ON process_repairs (worker, state);
      `),
    }, {
      // ch-0012 p1 (docs/coordination.md *Placement*): the placement revision a decision was made at. A start admits
      // only while the run's placement is still that revision; rows from before carry none and are read by time.
      version: 13,
      up: db => db.exec(`
        ALTER TABLE decisions ADD COLUMN placement TEXT;
      `),
    }, {
      // ch-0012 p3 (docs/runs.md *Transfers*): a rebuildable index of the open transfers, so coordination finds one
      // that has no job. The run's history is the authority; reconcile rewrites a row from it.
      version: 14,
      up: db => db.exec(`
        CREATE TABLE transfers (workspace TEXT NOT NULL, workflow TEXT NOT NULL, run TEXT NOT NULL, transfer TEXT NOT NULL, uid TEXT NOT NULL, node TEXT NOT NULL,
          source TEXT, target TEXT NOT NULL, phase TEXT NOT NULL, since TEXT NOT NULL, checkpoint INTEGER, updated TEXT NOT NULL, PRIMARY KEY (workspace, workflow, run, transfer));
        CREATE INDEX transfers_phase ON transfers (phase);
      `),
    }])
    // A run's checkpoints and attempts, asked per run (lighter_services p4).
    ensureIndexes(this.db, [
      { name: 'checkpoints_run', sql: 'CREATE INDEX IF NOT EXISTS checkpoints_run ON checkpoints (workspace, workflow, run, id)' },
      { name: 'attempts_run', sql: 'CREATE INDEX IF NOT EXISTS attempts_run ON attempts (workspace, workflow, run, began)' },
      // A remote worker's idle check (idle_cost_watch p3) and every claim's scan read the queued jobs only.
      { name: 'jobs_state', sql: 'CREATE INDEX IF NOT EXISTS jobs_state ON jobs (state, id)' },
    ])
  }
  // The workers of this area (p7), read from <area>/workers.json when it changes.
  workers(): WorkersConfig { return loadWorkers(this.ctx.area) }
  get localWorker(): string { return this.workers().local }
  nodeOf(r: Pick<RunRecord, 'executor'>): string { return nodeOfRecord(this.workers(), r.executor) }
  // ch-0012 p1: the one placement calculation (shared/run.ts placementOf) with this area's default filled in.
  placementOf(r: RunRecord): PlacementFacts & { worker: string } { return { ...placementOf(r), worker: this.nodeOf(r) } }
  stampOf(r: RunRecord): PlacementStamp {
    const pl = placementOf(r)
    const last = pl.assignments.at(-1)
    return { node: this.nodeOf(r), revision: pl.revision, since: last ? last.at : r.created }
  }
  isRemote(worker: string | null | undefined): boolean { return !!worker && !isLocalNode(this.workers(), worker) }
  // A report of an attempt is accepted only from the worker that owns it (p7).
  fence(attempt: string, worker?: string | null): AttemptRow {
    const a = this.attemptRow(attempt)
    if (!a) throw new RequestError(404, `no attempt ${attempt}`)
    if (worker && (a.worker ?? this.localWorker) !== worker) throw new RequestError(409, `attempt ${attempt} belongs to worker ${a.worker ?? this.localWorker}, not to ${worker}`, { code: 'attempt-foreign' })
    return a
  }
  // Whether the process of an attempt can be looked at from this process:
  // only the local worker's pids are this host's (p7).
  private localPid(a: AttemptRow): boolean { return !this.isRemote(a.worker) && a.host === hostname() }
  close() { this.db.close(); this._delegate?.close(); this._reviews?.close() }
  get logsDir() { return join(this.ctx.area, '.local', 'exec', 'logs') }
  get executor() { return this.ctx.executor ?? EXECUTOR }

  private tx<T>(f: () => T): T { return transaction(this.db, f, 'exec store') }
  private all<T>(sql: string, ...a: (string | number | null)[]): T[] { return named('exec store', 'a read', () => this.db.prepare(sql).all(...a) as T[]) }
  private one<T>(sql: string, ...a: (string | number | null)[]): T | undefined { return named('exec store', 'a read', () => this.db.prepare(sql).get(...a) as T | undefined) }
  // cluster_teamwork p4: the job a receipt started (a submission's acknowledgement).
  jobByReceipt(receipt: string): JobRow | undefined { return this.one<JobRow>('SELECT * FROM jobs WHERE receipt = ?', receipt) }
  private run(sql: string, ...a: (string | number | null)[]) { return named('exec store', 'a write', () => this.db.prepare(sql).run(...a)) }

  // The run an attempt belongs to (<workspace>/<workflow>/<run>), for
  // provenance of what an executing attempt writes elsewhere (p14 context).
  attemptRun(id: string): string | null {
    const a = this.one<{ workspace: string; workflow: string; run: string }>('SELECT workspace, workflow, run FROM attempts WHERE id = ?', id)
    return a ? `${a.workspace}/${a.workflow}/${a.run}` : null
  }

  async workspace(id: string): Promise<Workspace> {
    const reg = recordedWorkspace((await loadRegistry(this.ctx.registryFile)).workspaces, id)
    if (!reg) throw new RequestError(404, `workspace "${id}" is not registered`)
    await assertWorkspaceAllowed(await loadBoundary(this.ctx.registryFile, this.ctx.area), reg, 'Execution')
    const o = await observe(reg)
    if (!o.available) throw new RequestError(409, `workspace "${id}" is not available: ${o.reason}`)
    return new Workspace(reg)
  }

  // ---- requests and the queue ------------------------------------------------------

  // A person's request: create the run (their words as request.md) in its
  // own working copy and queue its start. The receipt makes a retransmitted
  // request a no-op. No other run reserves the project (p9): a held, waiting
  // or working run keeps its own copy; the execution slots (one per worker,
  // p7) are the only
  // thing requests share.
  // `input` (project_migration p8): an agent's request instead of a person's
  // words — the run's request.md, with its requester, what entrusted it, the
  // person it serves and the original words it was derived from.
  // `source`: where the person's words were said (a conversation message, p8).
  // `attachments` (challenge p1): challenges the words carried, each with its
  // file's text at the attached commit, written into the new run's folder.
  // `standing` (p18): the run is created as a conversation's standing conductor.
  // user_catalog p6 ex1: one open request per key. A key (the work and what it is
  // asked on, e.g. a review of one braindump at one catalog head) is sent as
  // receipts key, key.2, …: while the run of the newest is not completed,
  // cancelled or stopped, asking again returns it (duplicate); once it is, the
  // next receipt makes a new run.
  async requestOnce(o: Parameters<ExecStore['request']>[0]): Promise<{ job: JobRow; ref: RunRef; duplicate: boolean }> {
    for (let n = 1; n <= 50; n++) {
      const receipt = n === 1 ? o.receipt : `${o.receipt}.${n}`
      const seen = this.one<JobRow>('SELECT * FROM jobs WHERE receipt = ?', `request:${receipt}`)
      if (!seen) return this.request({ ...o, receipt })
      const state = await this.runState(seen.workspace, { workflow: seen.workflow, run: seen.run })
      if (state !== 'completed' && state !== 'cancelled' && state !== 'stopped') return { job: seen, ref: { workflow: seen.workflow, run: seen.run }, duplicate: true }
    }
    throw new RequestError(409, `asked 50 times already: ${o.receipt}`)
  }

  // A run's execution state as a request sees it ('cancelled' for a cancelled run; undefined when it cannot be read).
  async runState(workspace: string, ref: RunRef): Promise<string | undefined> {
    const ws = await this.workspace(workspace)
    const state = await readRun(ws, ref).then(r => r.record?.cancelled ? 'cancelled' : r.record?.execution?.state, () => undefined)
    if (state !== undefined) return state
    // controllable_run p1: a deleted run that committed no run.json is read by its summary.
    const s = await (await import('./runs.ts')).recordSummary(ws, ref).catch(() => null)
    return s ? (s.summary.cancelled ? 'cancelled' : s.summary.state) : undefined
  }

  async request(o: { workspace: string; workflow: string; text: string; author: string; receipt: string; by?: string; via: string; predecessor?: RunRef; node?: string; source?: import('../shared/intake.ts').SourceRef; input?: Extract<import('./runs.ts').CreateRunOptions['input'], { from: 'agent' }>; attachments?: import('./runs.ts').PinnedAttachment[]; manifest?: import('./runs.ts').GivenManifest; standing?: { conversation: string; replaces?: string }; trial?: import('./runs.ts').CreateRunOptions['trial']; handedBackFrom?: string; notChosen?: boolean; assignment?: import('../shared/run.ts').RunAssignment; runProfile?: string; cycle?: import('../shared/cycle.ts').RunCycle }): Promise<{ job: JobRow; ref: RunRef; duplicate: boolean }> {
    if (!/^[A-Za-z0-9:._/#-]{8,200}$/.test(o.receipt)) throw new RequestError(400, 'a request needs a receipt id (8–200 of A-Z a-z 0-9 : . _ / # -)')
    // agdev_core_redesign p12: the run's own profile choice, checked before anything is allocated.
    const { validRunProfileName } = await import('../shared/run.ts')
    let runProfile: string | null = null
    if (o.runProfile !== undefined) { try { runProfile = validRunProfileName(o.runProfile) } catch (e) { throw new RequestError(400, (e as Error).message, { code: 'run-profile-invalid' }) } }
    const seen = this.one<JobRow>('SELECT * FROM jobs WHERE receipt = ?', `request:${o.receipt}`)
    if (seen) {
      const sref = { workflow: seen.workflow, run: seen.run }
      const had = await (async () => (await readRun(await runSpace(await this.workspace(seen.workspace), sref), sref)).record)().catch(() => undefined)
      if (had) (await import('./runs.ts')).sameRunProfile(had, runProfile, `request ${o.receipt}`)
      if (had) (await import('./runs.ts')).samePlacement(had, o.node || null, `request ${o.receipt}`)
      return { job: seen, ref: { workflow: seen.workflow, run: seen.run }, duplicate: true }
    }
    const ws = await this.workspace(o.workspace)
    // The run gets its own working copy (p9); the same receipt finds it again.
    const env = this.ctx.gitea ? await this.ctx.gitea.gitEnv() : {}
    const attachments = { ...(o.attachments?.length ? { attachments: o.attachments } : {}), ...(o.manifest ? { manifest: o.manifest } : {}), ...(o.assignment ? { assignment: o.assignment } : {}), ...(runProfile ? { runProfile: { name: runProfile } } : {}), ...(o.cycle ? { cycle: o.cycle } : {}) }
    const created = await createRunInCopy(ws, { workflow: o.workflow, input: o.input ? { ...o.input, ...attachments } : { from: 'person', text: o.text, author: o.author, recordedBy: o.by, ...(o.source ? { source: o.source } : {}), ...attachments, ...(o.handedBackFrom ? { handedBackFrom: o.handedBackFrom } : {}), ...(o.notChosen ? { workflowChosen: false as const } : {}) }, executor: { host: this.executor, ...(o.node ? { node: o.node } : {}) }, by: o.by ?? o.author, via: o.via, area: this.ctx.area, receipt: `request:${o.receipt}`, ...(o.predecessor ? { predecessor: o.predecessor } : {}), ...(o.standing ? { standing: o.standing } : {}), ...(this.ctx.gitea ? { access: this.accessContext() } : {}), ...(o.trial ? { trial: o.trial } : {}) }, env)
    // user_catalog p4: a braindump cited with the request itself is a back
    // reference to this run (one cited by a conversation's message was
    // recorded with that message).
    if (!created.existing && o.source?.kind !== 'conversation') recordCitations(this.ctx.area, o.attachments ?? [], o.input?.requester ?? o.author, { kind: 'run', workspace: ws.reg.id, ...(ws.reg.project ? { project: ws.reg.project } : {}), workflow: created.ref.workflow, run: created.ref.run })
    // cluster_teamwork p5: the receipt found a run made before (its first start may have been queued under
    // another receipt, e.g. a reconcile's `start:`): a run that has started is not started again (PC
    // warden/recover/run-004 was relaunched after it had completed by a repeated submission).
    if (created.existing && (created.record.control.attempts > 0 || created.record.execution?.state === 'completed' || created.record.cancelled)) {
      const last = this.one<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY id DESC LIMIT 1', ws.reg.id, created.ref.workflow, created.ref.run)
      if (last) return { job: last, ref: created.ref, duplicate: true }
    }
    const job = this.enqueue(ws.reg.id, created.ref, 'start', `request:${o.receipt}`, o.input ? `start: ${o.input.requester}'s request` : 'start: the person\'s request', this.nodeOf(created.record), this.stampOf(created.record))
    return { job, ref: created.ref, duplicate: !!created.existing }
  }

  // Queues one job; an existing job with the same receipt, or a queued or
  // claimed job of the same run, is returned instead.
  // `worker`: the node the run is assigned to, when the caller knows it (a
  // view fact; the claim reads the record again).
  // improve_wfrun p4: an ordinary job is admitted by warden's decision. A
  // standing decision of its run (on this worker) admits or defers it at
  // once; otherwise it awaits one, and the queued event prompts warden.
  // `stamp` (ch-0012 p1): the run's placement as the caller read it; admission at enqueue binds to it. Without it
  // (a caller that has no record) only a standing decision of the same worker made after nothing moved can admit.
  enqueue(workspace: string, ref: RunRef, kind: 'start' | 'resume', receipt: string, reason: string, worker: string | null = null, stamp: PlacementStamp | null = null): JobRow {
    return this.tx(() => {
      const same = this.one<JobRow>('SELECT * FROM jobs WHERE receipt = ?', receipt)
      if (same) return same
      const open = this.one<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? AND state IN (\'queued\', \'claimed\')', workspace, ref.workflow, ref.run)
      if (open) return open
      const id = Number(this.run('INSERT INTO jobs (receipt, kind, workspace, workflow, run, reason, state, created, worker) VALUES (?, ?, ?, ?, ?, ?, \'queued\', ?, ?)', receipt, kind, workspace, ref.workflow, ref.run, reason, now(), worker).lastInsertRowid)
      const cfg = this.workers()
      if (cfg.coordination && !isCoordinationRun(cfg, workspace, ref.workflow)) {
        const job = this.one<JobRow>('SELECT * FROM jobs WHERE id = ?', id)!
        const a = this.standingAdmission(job, worker ?? cfg.default, stamp)
        const r = a ? null : this.ruleAdmission(job, worker, stamp)
        this.event('queued', { workspace, workflow: ref.workflow, run: ref.run, job: id, worker, detail: `${kind}: ${reason}${a ? `; ${a.ok ? 'admitted' : 'deferred'} by standing decision ${a.decision}` : ''}${r ? `; admitted by rule admit.${r.rule} (decision ${r.decision})` : ''}` })
      }
      return this.one<JobRow>('SELECT * FROM jobs WHERE id = ?', id)!
    })
  }

  // ---- continuation (fixes/chat_stall p1, docs/runs.md *Continuation*) --------------

  // The one scheduler entry: every caller that records an input calls it
  // (persisted first), as do the end of an attempt and reconcile. It reads
  // the record, applies the guards once, and queues one job for the first
  // owed input (shared/run.ts owedInputs) whose receipt is not spent: a
  // receipt with a queued or claimed job returns that job, one whose job
  // ended is spent (one job per input: an input an attempt was briefed with
  // and left is recovery's) and the next input is looked at. A standing
  // conductor whose first input is one of its words while nothing of it is
  // ready or running is first woken: WFE appends one ponder node under the
  // run's lock (two callers append one) and queues one attempt for it.
  // `resume`: the person's explicit resume, which also continues a
  // conductor standing suspended for its words. Returns the job, or why none.
  async continue(ws: Workspace, ref: RunRef, o: { resume?: boolean } = {}): Promise<Continued> {
    // workflow_oriented p3: an answered hand-back question is the service's to act on first.
    let r = (await readRun(ws, ref)).record ?? null
    if (r && !r.cancelled && !r.control.attempt && hostOf(r.executor) === this.executor && Object.values(r.questions).some(q => q.handBack && !q.takenUp && q.answers.length)) {
      const { actOnHandBack } = await import('./handBack.ts')
      const note = await actOnHandBack(this, ws, ref).catch(e => `hand-back of ${runKey(ref)} not done yet: ${(e as Error).message}`)
      if (note) console.error(`[wfe] ${note}`)
      r = (await readRun(ws, ref)).record ?? null
    }
    const guard = this.continueGuard(r)
    if (guard) return { job: null, why: guard }
    const wsId = ws.shared.reg.id
    const runJobs = () => this.all<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ?', wsId, ref.workflow, ref.run)
    const spent: string[] = []
    for (const x of owedInputs(r!, o)) {
      const receipt = receiptOf(wsId, x)
      if (!receipt) continue
      // ch-0012 p3: an input is not spent by a job that never launched because a transfer held it back (or, for the
      // transfer's own continuation, a fenced claim): once nothing blocks it, that job is queued again.
      {
        const was = this.one<JobRow>('SELECT * FROM jobs WHERE receipt = ?', receipt)
        const held = was && was.state === 'dropped' && (/^transfer-held/.test(was.note ?? '') || (x.kind === 'transfer' && /^claim fenced/.test(was.note ?? '')))
        const blocking = activeTransfer(r!)
        if (was && held && (!blocking || x.kind === 'transfer') && !runJobs().some(j => j.state === 'queued' || j.state === 'claimed')) {
          this.run('UPDATE jobs SET state = \'queued\', note = NULL, decision = NULL, decision_id = NULL, defer_until = NULL, claimed = NULL, attempt = NULL, worker = ? WHERE id = ?', this.nodeOf(r!), was.id)
          return { job: this.one<JobRow>('SELECT * FROM jobs WHERE id = ?', was.id)!, why: x.reason }
        }
      }
      // A run never started is queued again only when its request's job was lost.
      if (x.kind === 'start') { if (runJobs().length) continue; return { job: this.enqueue(wsId, ref, 'start', receipt, 'start: recovered (the request created the run but was not queued)', this.nodeOf(r!), this.stampOf(r!)), why: 'not started' } }
      const same = this.one<JobRow>('SELECT * FROM jobs WHERE receipt = ?', receipt)
      if (same && (same.state === 'queued' || same.state === 'claimed')) return { job: same, why: x.reason }
      if (same) { spent.push(`${x.id} (job ${same.id} ${same.state})`); continue }
      if (x.word && !r!.execution.ready.length && !r!.execution.active.length) {
        const w = await wake(ws, ref, o)
        if (w.wake) return { job: this.enqueue(wsId, ref, 'resume', `wake:${wsId}/${runKey(ref)}/w${w.wake.n}`, `resume: woken by the conversation for ${w.wake.events.join(', ')} (node ${w.wake.node})`, this.nodeOf(w.record ?? r!), this.stampOf(w.record ?? r!)), why: x.reason }
        r = (await readRun(ws, ref)).record ?? r
        const again = this.continueGuard(r)
        if (again) return { job: null, why: again }
        if (!r!.execution.ready.length && !r!.execution.active.length) return { job: null, why: `not woken: ${w.skipped ?? 'no wake recorded'}` }
      }
      return { job: this.enqueue(wsId, ref, 'resume', receipt, `resume: ${x.reason}`, this.nodeOf(r!), this.stampOf(r!)), why: x.reason }
    }
    return { job: null, why: spent.length ? `every owed input already had its job: ${spent.join(', ')}` : 'nothing owed' }
  }
  // Why no job is queued for the run now, before anything owed is looked at.
  private continueGuard(r: RunRecord | null): string | null {
    if (!r) return 'no record'
    if (hostOf(r.executor) !== this.executor) return `its executor is ${hostOf(r.executor)}, not ${this.executor}`
    if (r.cancelled) return 'cancelled'
    if (r.control.hold) return `held (${r.control.hold.kind}); its resume continues it`
    if (r.control.stop) return 'a stop is pending'
    if (r.control.attempt) return `attempt ${r.control.attempt.id} is open; it reads the input at its next boundary`
    // ch-0012 p3: from intent to assignment nothing is queued; the inputs stay in the record.
    const t = activeTransfer(r)
    if (t && t.phase !== 'assigned') return `transfer ${t.id} of ${t.node} to ${t.to} is ${t.phase}: ${transferNext(t).holder} — ${transferNext(t).text}`
    return null
  }
  // The host side of human reviews: starting subjects, cleanup (p17).
  private _reviews?: ReviewHost
  get reviews(): ReviewHost { return this._reviews ??= new ReviewHost({ registryFile: this.ctx.registryFile, area: this.ctx.area, continued: async (ws, ref) => (await this.continue(ws, ref)).job, released: async (ws, ref) => (await this.continue(ws, ref)).job }) }

  // The assessment of each delegated result the run has not taken up yet
  // (fix6), as brief lines: shown once with the result, not on every attempt.
  // A run created for another installation's request (improve_multinodes
  // p2): whether that installation said it applies answers over the link.
  async peerAnswers(r: RunRecord): Promise<boolean> {
    const peer = r.input.entrustedBy?.kind === 'delegation' ? r.input.entrustedBy.peer : undefined
    if (!peer) return false
    try {
      const { PeerStore } = await import('./peerlink.ts')
      const s = new PeerStore({ area: this.ctx.area, registryFile: this.ctx.registryFile, exec: this })
      try { return s.capabilitiesOf(peer.instance).capabilities.includes('answer') } finally { s.close() }
    } catch { return false }
  }

  async assessedLines(r: RunRecord): Promise<Record<string, string[]>> {
    const out: Record<string, string[]> = {}
    for (const d of Object.values(r.delegations ?? {})) {
      if (!isOpenDelegation(d) || !pendingEvents(d).some(e => e.type === 'completed')) continue
      const a = await assessDelegation(this.delegate, r, d).catch(() => null)
      if (a) out[d.id] = assessmentLines(a, '')
    }
    return out
  }

  // The parent's continuation for a delegation fact (p10): one job per fact.
  private _delegate?: DelegateStore
  get delegate(): DelegateStore { return this._delegate ??= new DelegateStore({ registryFile: this.ctx.registryFile, area: this.ctx.area, exec: this }) }

  // ---- the slot ----------------------------------------------------------------------

  // Takes the oldest queued job of the claiming worker when its slot is free
  // and records the attempt's beginning in run.json. Jobs whose run is
  // cancelled, held or already open are dropped with the reason.
  // `workspace` is the logical workspace; `cwd` is where the attempt works:
  // the run's own copy (p9), or the project workspace for a run without one.
  // `brief` is the whole "This attempt" text a new session is given;
  // `continuation` (agent_session p1 ex2) the compact text an ordinary resume
  // of the run's session is given instead (null: the session is new, or it is
  // resumed for a reconstruction and gets the whole bootstrap).
  // Workers (project_migration p7): a job is claimed only by the worker its
  // run is assigned to; one another worker cannot serve is left queued for its
  // own, untouched. A job its worker cannot serve now (a profile it does not
  // offer, a dispatch that could not be published) waits with the reason in
  // its note: it is neither dropped nor given to another worker. A remote
  // worker's claim publishes the run's branches first (dispatch), carries the
  // repositories to materialize (`copy`) and a brief written for its own copy.
  // Lanes (project_migration p8): a claim is made in one lane of the worker
  // and is idle while that lane's slots are all held; it takes only the jobs
  // whose run is claimed in that lane there (laneOn: the lane its record
  // names when the worker offers it, else `default`), so a conversation is
  // answered while a long attempt holds the default slot, and the default
  // lane behaves exactly as the one slot of before.
  async claim(backend: string | null, offer: HostOffer = {}, o: ClaimOptions = {}): Promise<{ job: JobRow; attempt: AttemptRow; workspace: Registration; cwd: string; ref: RunRef; brief: string; begin?: string; continuation: string | null; execution: AttemptExecution; worker: string; lane: string; copy?: DispatchRepo[] } | { idle: string }> {
    const cfg = this.workers()
    const worker = o.worker ?? cfg.local
    if (!cfg.workers[worker]) throw new RequestError(404, `worker "${worker}" is not a worker of this area (${Object.keys(cfg.workers).sort().join(', ')})`, { code: 'worker-unknown' })
    const remote = this.isRemote(worker)
    // An update of this installation drains it (<area>/.local/exec/drain, install/agdevctl): the local
    // executor reads the file itself; a remote worker is told here, so it starts nothing either and the
    // update does not wait on attempts it keeps taking (double_layer_network p1).
    if (remote && existsSync(join(this.ctx.area, '.local', 'exec', 'drain'))) return { idle: 'the coordinator is draining for an update of its release; nothing starts until it has switched' }
    const lane = o.lane ?? DEFAULT_LANE
    if (lane !== DEFAULT_LANE && !cfg.workers[worker].lanes.includes(lane)) throw new RequestError(400, `worker "${worker}" has no lane "${lane}" (${[DEFAULT_LANE, ...cfg.workers[worker].lanes].join(', ')}); declare it in workers.json`, { code: 'lane-unknown' })
    // improve_wfrun p4: the coordination lane serves coordination runs, one
    // at a time, admitted by nothing but their queue; every other lane of the
    // worker serves ordinary work, each job once warden decided it starts.
    const coordination = isCoordinationLane(cfg, worker, lane)
    const where = lane === DEFAULT_LANE ? '' : ` in lane ${lane}`
    if (o.receipt) {
      const again = this.one<AttemptRow>('SELECT * FROM attempts WHERE worker = ? AND claim = ?', worker, o.receipt)
      if (again?.response && again.state === 'launching') return JSON.parse(again.response)
      if (again) return { idle: `claim ${o.receipt} was answered with attempt ${again.id}, which is ${again.state}` }
    }
    // An area without coordination (no `coordination` in workers.json: a
    // fixture, an isolated area) keeps one attempt per lane, as before p4.
    const legacy = !cfg.coordination
    const laneHeld = () => this.all<AttemptRow>('SELECT * FROM attempts WHERE state != \'ended\' AND worker = ? AND coalesce(lane, ?) = ? ORDER BY began', worker, DEFAULT_LANE, lane)
    if (coordination || legacy) {
      const held = laneHeld()
      if (held.length) return { idle: `the ${coordination ? 'coordination lane' : 'slot'}${remote ? ` of ${worker}` : ''}${coordination ? '' : where} is held by ${held.map(b => `attempt ${b.id} (${b.workspace} ${b.workflow}/${b.run})`).join(', ')}` }
    }
    const waiting: string[] = []
    let awaiting = 0
    const gate = remote ? this.gate(worker) : null
    const closed = gate && !gate.accepting ? gateNote(worker, gate) : null
    for (const job of this.all<JobRow>('SELECT * FROM jobs WHERE state = \'queued\' ORDER BY id')) {
      const ref = { workflow: job.workflow, run: job.run }
      const mine = (job.worker ?? cfg.default) === worker
      const drop = (note: string) => this.run('UPDATE jobs SET state = \'dropped\', note = ? WHERE id = ?', note, job.id)
      const wait = (note: string) => { if (job.note !== note) this.run('UPDATE jobs SET note = ? WHERE id = ? AND state = \'queued\'', note, job.id); waiting.push(`job ${job.id} (${runKey(ref)}): ${note}`) }
      let ws: Workspace, space: Workspace
      try { ws = await this.workspace(job.workspace); space = await runSpace(ws, ref) } catch (e) { if (mine) drop((e as Error).message); continue }
      const reading = await readRun(space, ref)
      const rec = reading.record
      if (!rec) { if (mine) drop('the run cannot be read'); continue }
      const node = this.nodeOf(rec)
      if (job.worker !== node) { this.run('UPDATE jobs SET worker = ? WHERE id = ?', node, job.id); job.worker = node }
      // ch-0012 p1: a run placed on a worker this installation does not have (any more) is never sent elsewhere:
      // the job waits, saying so, until the worker is back or the owner amends the requirement.
      if (!cfg.workers[node]) {
        const pl = placementOf(rec)
        const note = `blocked: the run is placed on worker ${node} (${pl.constraint ? `${pl.constraint.source}${pl.constraint.source === 'request' ? '' : ` by ${pl.constraint.by}`}` : pl.source}), which this installation does not have (${Object.keys(cfg.workers).sort().join(', ')}); nothing falls back — restore the worker, or the owner moves it (agdev core run assign … ${pl.constraint && pl.constraint.source !== 'manual' ? '--amend ' : ''}--reason …)`
        if (job.note !== note) this.run('UPDATE jobs SET note = ? WHERE id = ? AND state = \'queued\'', note, job.id)
        continue
      }
      if (node !== worker) continue
      const stamp = this.stampOf(rec)
      // The coordination lane's jobs are its own; every other job is ordinary
      // work (p4). Without coordination each lane takes its own jobs (p8).
      const jobLane = laneOn(cfg.workers[worker], rec.executor.lane)
      if (legacy ? jobLane !== lane : isCoordinationLane(cfg, worker, jobLane) !== coordination) continue
      // One execution mode (p9): a run works in its own copy. A run recorded
      // in the project workspace before p9 is migrated first.
      if (space.copyOf?.deleted) { drop(`the run was deleted on ${space.copyOf.deleted.at}; a redo is a new run`); continue }
      if (!space.copyOf) { drop(`the run has no working copy of its own (recorded before p9); migrate it first (agdev core runs migrate --workspace ${job.workspace})`); continue }
      if (rec.cancelled) { drop('the run is cancelled'); continue }
      if (rec.control.hold) { drop(`the run is held (${rec.control.hold.kind}); a person resumes it`); continue }
      if (rec.control.attempt) { drop(`attempt ${rec.control.attempt.id} is still open in run.json`); continue }
      if (space.copyOf.copyless && remote) { drop(`the run has no working copy by declaration (execution.copy: none) and is performed by a local worker of the coordinator only; assign it to one (agdev core run assign)`); continue }
      if (space.copyOf.treeless && !space.copyOf.copyless) { drop(`the run's working copy is missing; nothing can be executed there`); continue }
      // p18: a standing conductor at rest (or finalized with its room closed) has nothing to do; the conversation wakes it.
      if (rec.standing && (rec.execution.state === 'idle' || rec.execution.state === 'completed')) { drop(`the run rests (${rec.execution.state}): nothing is ready; the conversation's next event wakes it`); continue }
      // worker_gate p1: a closed worker starts no run it has not worked on yet; one it has goes on to its end.
      if (closed && !this.one('SELECT 1 FROM attempts WHERE worker = ? AND workspace = ? AND workflow = ? AND run = ? LIMIT 1', worker, job.workspace, job.workflow, job.run)) { wait(closed); continue }
      // ch-0012 p3: a run with an open transfer starts only the transfer's continuation, once it is assigned here.
      const tr = activeTransfer(rec)
      if (tr && tr.phase !== 'assigned') { wait(`transfer ${tr.id} of ${tr.node} to ${tr.to} is ${tr.phase}: ${transferNext(tr).text}`); continue }
      if (tr && remote && !this.workersState().find(x => x.id === worker)?.facts?.transfer) { wait(`transfer ${tr.id}: worker ${worker} runs a release without transfers; it continues once it has updated`); continue }
      // improve_wfrun p4: ordinary work starts when coordination decided it does.
      let admission: Admission = { ok: true, decision: null, how: 'coordination' }
      if (!coordination && cfg.coordination) {
        admission = this.admission(job, worker, stamp)
        if (!admission.ok) { wait(admission.why); if (admission.awaiting) awaiting++; continue }
      }
      // fixes/run_selflock: a blocked job is looked at again once a minute.
      if (job.blocked && job.blocked_checked && Date.now() - Date.parse(job.blocked_checked) < BLOCKED_RETRY_MS) { waiting.push(`job ${job.id} (${runKey(ref)}): ${job.note}`); continue }
      const execution = await this.execution(space, rec, activeWorkflow(rec, reading.bundle), backend, offer, worker)
      if ('refused' in execution) {
        if (execution.wait) wait(`waiting for worker ${worker}: ${execution.refused}`)
        else if (execution.blocked) { const note = `blocked: ${execution.refused}`; this.run('UPDATE jobs SET note = ?, blocked = coalesce(blocked, ?), blocked_checked = ? WHERE id = ? AND state = \'queued\'', note, now(), now(), job.id); waiting.push(`job ${job.id} (${runKey(ref)}): ${note}`) }
        else drop(execution.refused)
        continue
      }
      // doer p3: under scope node the policy is the method's (continue → run, fresh → fresh).
      const methodPolicy = rec.definition.method ? methodSessionPolicy(rec.definition.method) : null
      const session = this.sessionFor(rec, execution, methodPolicy ?? sessionPolicyOf(reading.bundle.entries[rec.definition.root]?.workflow?.execution), offer)
      if ('refused' in session) { wait(`waiting for worker ${worker}: ${session.refused}`); continue }
      // A resumed conversation that was compacted (or whose compaction cannot
      // be ruled out) no longer reliably holds its bootstrap: it is resumed
      // with the whole bootstrap again, and the attempt records why.
      if (session.mode === 'resume') {
        const why = this.reconstructionNeeded(rec)
        if (why) session.reconstruct = why
      }
      execution.session = session
      // A remote worker materializes the run from its published branches.
      if (remote) {
        const cp = await this.checkpoint(ws.shared, ref, `dispatch to ${worker}`, null, null).catch(e => ({ state: 'failed', error: (e as Error).message, id: 0 }))
        if (cp.state !== 'published' && cp.state !== 'nothing') { wait(`dispatch to ${worker}: the run's branches could not be published (checkpoint ${cp.id || '—'}: ${cp.state}${cp.error ? `, ${cp.error}` : ''})`); continue }
      }
      const id = `a${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
      const label = remote ? (o.facts?.label || cfg.workers[worker].label) : hostname()
      const claimed = this.tx(() => {
        if ((coordination || legacy) && laneHeld().length) return false
        // ch-0012 p1: fenced on the worker the job is for now (a move recorded since our read re-pointed it).
        const r = this.run('UPDATE jobs SET state = \'claimed\', claimed = ?, attempt = ?, note = CASE WHEN blocked IS NULL THEN note ELSE NULL END, blocked = NULL, blocked_checked = NULL WHERE id = ? AND state = \'queued\' AND coalesce(worker, ?) = ?', now(), id, job.id, cfg.default, worker)
        if (Number(r.changes) !== 1) return false
        this.run('INSERT INTO attempts (id, job, workspace, workflow, run, host, state, began, backend, worker, claim, lane, decision) VALUES (?, ?, ?, ?, ?, ?, \'launching\', ?, ?, ?, ?, ?, ?)', id, job.id, job.workspace, job.workflow, job.run, label, now(), execution.backend, worker, o.receipt ?? null, jobLane === DEFAULT_LANE ? null : jobLane, admission.ok ? admission.decision : null)
        if (admission.ok && admission.decision) this.run('UPDATE decisions SET attempt = coalesce(attempt, ?) WHERE id = ?', id, admission.decision)
        // The turn is named by the job's receipt: the executor can claim the job
        // before ensureCoordination has written the job and run on the turn (p4, turn 14).
        const turn = coordination ? turnOfReceipt(job.receipt) : null
        if (turn) this.run('UPDATE coordination_batches SET attempt = ?, job = ?, run = ?, state = \'open\' WHERE id = ? AND state IN (\'creating\', \'open\')', id, job.id, job.run, turn)
        return true
      })
      if (!claimed) return { idle: 'another executor claimed it first' }
      const base: Baseline = space.copyOf ? {} : await baseline(ws) // a copy holds only the run's own work
      try {
        // The run's catalog snapshot (p7/ex1): every attempt is given the same one.
        const cat = rec.context?.catalog
        const catalog = cat ? (cat.state === 'supplied' ? { state: 'supplied' as const, sha256: cat.sha256, templates: cat.templates } : { state: 'unavailable' as const }) : undefined
        const settings: AttemptSettings = { agent: execution.agent, profile: execution.profile, ...(execution.profileFrom ? { profileFrom: execution.profileFrom } : {}), backend: execution.backend, contract: offer.contract ?? null, context: { snapshot: execution.context.snapshot, fingerprint: execution.context.fingerprint, sources: execution.context.sources }, ...(catalog ? { catalog } : {}), ...(execution.session ? { session: execution.session } : {}), method: methodOfRun(rec) }
        // doer p2: under scope node the core begins the attempt for one node, and records which.
        const scoped = scopedRun(rec) ? { node: claimNode(rec, job.receipt), heads: remote ? [] : await runHeads(space.root, rec) } : null
        // ch-0012 p1: the record is re-read under the run's lock; a placement changed since our read refuses the begin.
        await runOp(space, ref, { op: 'attempt.begin', attempt: id, reason: tr ? `${job.kind}: transfer ${tr.id}` : job.kind, ...(execution.backend ? { backend: execution.backend } : {}), settings, keepsProfileFrom: true, ...(scoped ? { node: scoped.node, ...(scoped.heads.length ? { heads: scoped.heads } : {}) } : {}), placement: { worker, revision: stamp.revision }, ...(tr ? { transfer: tr.id } : {}) }, { by: this.executor, via: 'exec' })
      } catch (e) {
        this.run('UPDATE attempts SET state = \'ended\', ended = ?, outcome = \'refused\' WHERE id = ?', now(), id)
        const fenceCode = ((e as RequestError).detail as { code?: string } | undefined)?.code ?? (e as { code?: string }).code
        if (fenceCode === 'placement-changed' || (typeof fenceCode === 'string' && fenceCode.startsWith('transfer-'))) {
          // Not dropped: the job is the run's still, for wherever it is placed now; its admission is looked at again.
          this.run('UPDATE jobs SET state = \'queued\', claimed = NULL, attempt = NULL, note = ? WHERE id = ? AND state = \'claimed\' AND attempt = ?', `claim fenced: ${(e as Error).message}`.slice(0, 500), job.id, id)
          if (admission.ok && admission.decision) this.run('UPDATE decisions SET attempt = NULL WHERE id = ? AND attempt = ?', admission.decision, id)
          const again = (await readRun(space, ref)).record
          if (again) this.replaced(job.workspace, ref, this.stampOf(again), 'a move fenced the claim')
          continue
        }
        this.run('UPDATE jobs SET state = \'dropped\', note = ? WHERE id = ?', `attempt refused: ${(e as Error).message}`, job.id)
        continue
      }
      this.run('UPDATE attempts SET baseline = ?, log = ? WHERE id = ?', JSON.stringify(base), join(this.logsDir, `${id}.jsonl`), id)
      const view: WorkerView | null = remote ? { worker, root: workerTree(o.facts?.root ?? '', job.workspace, ref, o.facts?.layout ?? 'tree'), facts: o.facts ?? {} } : null
      const given: import('../shared/run.ts').NodeGiven[] = [], givenC: import('../shared/run.ts').NodeGiven[] = []
      const continuation = execution.session?.mode === 'resume' && !execution.session.reconstruct ? await this.continuation(space, ref, job, view, givenC) : null
      const brief = await this.brief(space, ref, job, view, given)
      // workflow_oriented p3 ex1: what the agent is given of its nodes now, by hash (`ready`).
      const handed = continuation ? givenC : given
      if (handed.length) await runOp(space, ref, { op: 'node.given', given: handed, attempt: id, receipt: `given:${id}` } as never, { by: this.executor, via: 'exec' }).catch(() => null)
      // doer p2: the prompt's last line — a scoped attempt begins with its node, not with reading the whole run.
      const begun = scopedRun(rec) ? (await readRun(space, ref)).record?.control.attempt?.node : undefined
      const begin = begun === undefined ? undefined : begun === null ? `Begin with the input above: this attempt was begun for no node (nothing is ready). Acknowledge or answer it (agdev core run state ${runKey(ref)} shows it), and end your turn.` : `Begin with your node ${begun}: its brief and what the nodes before it recorded are above (agdev core run state ${runKey(ref)} for the current state). ${rec.nodes[begun]?.state === 'pending' ? `Start it (agdev core run start ${runKey(ref)} ${begun}), do its work, ` : 'Look at the copy and its notes, then '}${steeredMethod(rec.definition.method) ? 'complete it, write its report if it has one, and end your turn: the next prompt in this conversation names the next node.' : 'complete it with --handover, write its report if it has one, and end your turn: the next node is the next attempt\'s.'}`
      const { creationOf } = await import('./observe.ts')
      // fixes/ch0010 p2: the run's creation identity and the scoped node travel with the claim; the executor binds the
      // attempt's launch gate to them (procsup attempts/<id>.json), which managed starts and stops are checked against.
      const answer = { job: this.one<JobRow>('SELECT * FROM jobs WHERE id = ?', job.id)!, attempt: { ...this.attemptRow(id)!, node: begun ?? null }, runUid: runUid(rec, creationOf(rec)), workspace: ws.reg, cwd: space.root, ...(begin ? { begin } : {}), ...(remote ? {} : { envelope: space.envelope, projectWorkspace: space.shared.envelope }), ref, brief, continuation, execution, worker, lane, serviceEnv: await (await import('./services.ts')).serviceEnv(this.ctx.area), ...(remote ? { copy: await this.dispatchCopy(ws, ref) } : {}) }
      if (remote) this.run('UPDATE attempts SET response = ? WHERE id = ?', JSON.stringify({ ...answer, attempt: { ...answer.attempt, response: null } }), id)
      return answer
    }
    // Something awaits a decision: the coordination path is woken (once; a
    // batch already open or being created is left to itself).
    if (awaiting && !coordination) await this.ensureCoordination().catch(() => null)
    return { idle: waiting.length ? `nothing ${worker}${where} can take now: ${waiting.join('; ')}` : `no queued job${where}` }
  }

  // What a remote worker materializes for a run (p7): every repository of
  // the run's copy with its run branch at the commit the dispatch published.
  async dispatchCopy(ws: Workspace, ref: RunRef): Promise<DispatchRepo[]> {
    const copy = await readCopy(ws.shared, ref)
    const out: DispatchRepo[] = []
    for (const r of copy?.manifest?.repositories ?? []) {
      const head = r.initialized && r.branch ? (await git(join(copy!.tree, r.path), ['rev-parse', '--verify', '-q', `refs/heads/${r.branch}`])).stdout.trim() || null : null
      out.push({ path: r.path, kind: r.kind, initialized: r.initialized, branch: r.branch ?? null, target: r.target ?? null, base: r.base ?? null, head, url: r.url ?? null })
    }
    return out
  }

  // The settings an attempt of this run is launched with (p6), from the
  // run's frozen definition: the agent it is performed as, the host profile
  // the workflow asks for, and its scoped context (p13): resolved from the
  // run's copy, its definition in force and this area's overrides, and saved
  // as the snapshot the attempt is prepared with. A profile the host does
  // not offer, or a configured source that cannot be read, refuses the job
  // with the reason instead of launching something else.
  // `wait` (p7): the refusal is about what this worker offers, not about the
  // run; the job waits for its worker instead of being dropped.
  // `blocked` (fixes/run_selflock): the run's context cannot be prepared.
  // The job carries a person's or an agent's input and is the only thing
  // that would continue the run, so it stays queued with the reason, is
  // tried again, and starts once the cause is gone; the observer tells the
  // owners when it lasts (audioanlys freework/run-005 lost two such jobs
  // silently).
  async execution(ws: Workspace, rec: RunRecord, workflow: Workflow | undefined, backend: string | null, offer: HostOffer, worker?: string): Promise<AttemptExecution | { refused: string; wait?: boolean; blocked?: boolean }> {
    // A profile a person chose when resuming (project_migration p6 ex2)
    // replaces the definition's for every later attempt.
    // ultracheap_task p1 (docs/assignments.md): a task's assignment, frozen in the run's input, comes before the
    // workflow's; a person's resume choice before both. Every attempt of the run reads the same input, so retries,
    // reconciles and resumes keep the choice.
    const resumed = rec.control?.profile
    const ex = workflow?.execution
    // agdev_core_redesign p12: the run's own choice (input.runProfile) comes after a person's resume and before the
    // task's assignment; the name, its source and the wait reason are chosen together.
    const own = rec.input.runProfile
    const a = rec.input.assignment
    const forProject = rec.project ? a?.profiles.projects?.[rec.project] : undefined
    const pick: { profile: string | null; from: string; asker: string } =
      resumed?.name ? { profile: resumed.name, from: `resume seq ${resumed.seq} by ${resumed.by}`, asker: `the run was resumed (seq ${resumed.seq}, by ${resumed.by}) on execution profile` }
      : own?.name ? { profile: own.name, from: `run choice by ${own.by}${own.via ? ` via ${own.via}` : ''}`, asker: `the run's own choice (by ${own.by}${own.via ? `, delegation ${own.via}` : ''}) is execution profile` }
      : forProject ? { profile: forProject, from: `task ${a!.task} project ${rec.project}${a!.via ? ` via ${a!.via}` : ''}`, asker: `the run's task ${a!.task} assigns its project ${rec.project} execution profile` }
      : a?.profiles.default ? { profile: a.profiles.default, from: `task ${a.task} default${a.via ? ` via ${a.via}` : ''}`, asker: `the run's task ${a.task} assigns by default execution profile` }
      : ex?.profile ? { profile: ex.profile, from: 'workflow', asker: 'the workflow asks for execution profile' }
      : { profile: null, from: 'host default', asker: '' }
    const { profile, from: profileFrom } = pick
    let chosen = backend
    if (profile && offer.profiles) {
      if (!(profile in offer.profiles)) return { refused: `${pick.asker} "${profile}", which this execution host does not offer (${Object.keys(offer.profiles).sort().join(', ')})`, wait: true }
      chosen = offer.profiles[profile]
    }
    // failure_farming p3: a worker whose agent login is lost is offered no work for that agent.
    const needs = agentOfBackend(chosen)
    const health = worker && needs ? this.health(worker, needs) : null
    if (health && !health.ok) return { refused: `the agent's login is lost on ${worker} (${health.reason}; since ${health.since})`, wait: true }
    const bundle = await resolveContext(this.accessContext(), { purpose: 'execution', ws, workflow: workflow ?? null, run: rec, contract: offer.contract ?? null, host: this.executor })
    const errors = contextErrors(bundle)
    if (errors.length) return { refused: `the run's context cannot be prepared: ${errors.join('; ')}`, blocked: true }
    const text = renderContext(bundle)
    const saved = await new ContextStore(this.ctx.area).saveSnapshot(bundle, text)
    return { agent: rec.executor.name, profile, profileFrom, backend: chosen, context: { ...attemptContext(bundle, saved.id), text } }
  }

  accessContext(): import('./access.ts').AccessContext {
    return { registryFile: this.ctx.registryFile, area: this.ctx.area, gitea: this.ctx.gitea, giteaProblem: this.ctx.gitea ? undefined : 'no Gitea setting' }
  }

  // The context the next attempt of a run would be prepared with now, and
  // the one each earlier attempt was (p13): read-only; nothing is saved or
  // queued. The common contract is the host's at claim; the last attempt's
  // is shown for it.
  async nextContext(ws: Workspace, ref: RunRef) {
    const space = await runSpace(ws, ref)
    const reading = await readRun(space, ref)
    const rec = reading.record
    if (!rec) throw new RequestError(409, `run ${runKey(ref)} cannot be read: ${reading.problem?.message ?? 'no record'}`)
    const last = [...rec.history].reverse().find(e => e.op === 'attempt.begin' && (e as { settings?: AttemptSettings }).settings?.contract) as { settings?: AttemptSettings } | undefined
    return { record: rec, bundle: await resolveContext(this.accessContext(), { purpose: 'execution', ws: space, workflow: activeWorkflow(rec, reading.bundle) ?? null, run: rec, contract: last?.settings?.contract ?? null, host: this.executor }) }
  }

  // Whether the prepared context reached the launched process (p13), as
  // the execution host saw it. Fenced like every executor report.
  async contextDelivery(attempt: string, report: { delivered: boolean; detail?: string }, worker?: string) {
    const a = this.fence(attempt, worker)
    const ws = await this.workspace(a.workspace)
    const ref = { workflow: a.workflow, run: a.run }
    const space = await runSpace(ws, ref)
    const rec = (await readRun(space, ref)).record
    const c = rec?.control.attempt?.id === attempt ? rec.control.attempt.settings?.context : undefined
    if (!c) throw new RequestError(409, `attempt ${attempt} is not open with a prepared context`, { code: 'attempt-stale' })
    await runOp(space, ref, { op: 'attempt.context', attempt, event: report.delivered ? 'delivered' : 'undelivered', snapshot: c.snapshot, ...(report.detail ? { detail: report.detail } : {}), receipt: `context:${attempt}:${report.delivered ? 'delivered' : 'undelivered'}` } as never, { by: this.executor, via: 'exec' })
    return { snapshot: c.snapshot, event: report.delivered ? 'delivered' : 'undelivered' }
  }

  // The session an attempt is launched in (agent_session p1), from the run's
  // frozen policy, its recorded sessions and what the host's harness can do.
  // `run` resumes the current session when it was created under the same
  // configuration (agent, profile, backend, contract, context fingerprint
  // and sources); otherwise a
  // new one replaces it, and the reason is recorded. `run` on a profile
  // whose harness keeps no resumable conversation is refused: it never
  // silently becomes fresh. Ids are minted here (UUIDs) for harnesses that
  // take a caller-chosen id, so the record names the session before launch.
  sessionFor(rec: RunRecord, ex: AttemptExecution, policy: 'fresh' | 'run', offer: HostOffer): AttemptSession | { refused: string } {
    const capability = offer.sessions?.[ex.profile ?? ''] ?? null
    if (policy === 'run' && capability !== 'explicit') return { refused: `the workflow's session policy is "run", but ${ex.profile ? `profile "${ex.profile}"` : 'the host\'s default profile'} (${ex.backend ?? 'unknown backend'}) keeps no conversation this host can resume; choose fresh, or a profile that supports sessions` }
    const mint = () => (capability === 'explicit' ? randomUUID() : null)
    const cur = currentSession(rec)
    if (policy === 'fresh') return { policy, mode: 'new', id: mint() }
    // A session whose harness reported another id is never reused by itself.
    const unverified = unverifiedSession(rec)
    if (unverified) return { refused: unverifiedReason(unverified, runKey({ workflow: rec.workflow, run: rec.run })) }
    const now = sessionConfig({ agent: ex.agent, profile: ex.profile, backend: ex.backend, contract: offer.contract ?? null, context: ex.context })
    if (cur && cur.id && sameConfig(cur.config, now)) return { policy, mode: 'resume', id: cur.id }
    const last = rec.sessions?.at(-1)
    const replaces = cur
      ? { id: cur.id, reason: cur.id ? `configuration changed: ${configChanges(cur.config, now).join('; ') || 'not comparable'}` : 'the previous session\'s id was never reported by the harness' }
      : last?.state === 'retired' ? { id: last.id, reason: `retired: ${last.ended?.reason ?? ''}`.trim() }
        : last ? { id: last.id, reason: `the previous session ended: ${last.ended?.reason ?? last.state}` } : undefined
    return { policy, mode: 'new', id: mint(), ...(replaces ? { replaces } : {}) }
  }

  // The harness's report of the open attempt's session (agent_session p1):
  // `attached` with the id it reported; `missing` when the session to resume
  // is not on this host — nothing was launched in it yet, so a new session
  // replaces it now (a new id when the harness takes one) and the reason is
  // recorded. Fenced like every executor report: only the open attempt.
  async session(attempt: string, report: { attached?: string; missing?: string }, worker?: string): Promise<{ id: string | null; event: 'attached' | 'replaced' }> {
    const a = this.attemptRow(attempt)
    if (a) this.fence(attempt, worker)
    if (!a || a.state === 'ended') throw new RequestError(409, `attempt ${attempt} is not open on this host`, { code: 'attempt-stale' })
    const ws = await this.workspace(a.workspace)
    const ref = { workflow: a.workflow, run: a.run }
    const space = await runSpace(ws, ref)
    if (report.attached) {
      await runOp(space, ref, { op: 'attempt.session', attempt, event: 'attached', id: report.attached, receipt: `session:${attempt}:attached:${report.attached}` } as never, { by: this.executor, via: 'exec' })
      return { id: report.attached, event: 'attached' }
    }
    const rec = (await readRun(space, ref)).record
    // A repeated report (same attempt) is the replacement already recorded.
    const done = rec?.history.find(h => h.receipt === `session:${attempt}:replaced`) as { id?: string | null } | undefined
    if (done) return { id: done.id ?? null, event: 'replaced' }
    const cur = rec ? currentSession(rec) : null
    // Only a resumed session can be missing, and only explicit-id harnesses
    // resume: the replacement gets a new caller-chosen id.
    const id = randomUUID()
    await runOp(space, ref, { op: 'attempt.session', attempt, event: 'replaced', id, reason: `session ${cur?.id ?? '(unknown)'} is missing on ${a.host}${report.missing ? `: ${report.missing}` : ''}; nothing ran in it in this attempt, so a new session starts from the run's records`, receipt: `session:${attempt}:replaced` } as never, { by: this.executor, via: 'exec' })
    return { id, event: 'replaced' }
  }

  // A person or a recovering agent ends the run's current session; the next
  // attempt starts a new one (agent_session p1). Refused while any process
  // of the run lives here: a conversation has one writer at a time.
  async retireSession(ws: Workspace, ref: RunRef, by: string, reason: string, via: string, meta: ControlMeta = {}) {
    for (const a of this.all<AttemptRow>('SELECT * FROM attempts WHERE workspace = ? AND workflow = ? AND run = ?', ws.reg.id, ref.workflow, ref.run)) {
      if (a.state !== 'ended') throw new RequestError(409, `attempt ${a.id} of run ${runKey(ref)} is ${a.state}; a session is retired between attempts`, { code: 'attempt-open' })
      if (this.localPid(a) && a.pid && alive(a.pid)) throw new RequestError(409, `process ${a.pid} of attempt ${a.id} still lives`, { code: 'attempt-open' })
    }
    const space = await runSpace(ws, ref)
    return (await runOp(space, ref, { op: 'session.retire', reason, ...controlMeta(meta) } as never, { by, via })).record
  }

  // Work of these workspaces that is not finished here: queued or claimed
  // jobs and attempts that have not ended. A catalog removal waits for none.
  pendingFor(workspaces: string[]): { jobs: JobRow[]; attempts: AttemptRow[] } {
    const jobs = this.all<JobRow>('SELECT * FROM jobs WHERE state IN (\'queued\', \'claimed\')').filter(j => workspaces.includes(j.workspace))
    const attempts = this.all<AttemptRow>('SELECT * FROM attempts WHERE state != \'ended\'').filter(a => workspaces.includes(a.workspace))
    return { jobs, attempts }
  }

  // doer p3: a refusal of an operation that carries an attempt's id, counted when that attempt is open
  // here. Never throws: counting must not change what the caller is told.
  refused(attempt: string | undefined, op: { op?: unknown; node?: unknown }, e: unknown) {
    try {
      const code = (((e as { detail?: { code?: unknown } })?.detail?.code) ?? (e as { code?: unknown })?.code)
      if (!attempt || typeof code !== 'string' || !code) return
      const a = this.attemptRow(attempt)
      if (!a || a.state === 'ended') return
      this.run('INSERT INTO refusals (attempt, at, op, node, code) VALUES (?, ?, ?, ?, ?)', attempt, now(), String(op.op ?? '?'), typeof op.node === 'string' ? op.node : null, code)
    } catch { /* counting only */ }
  }
  refusalsOf(attempts: string[]): { attempt: string; at: string; op: string; node: string | null; code: string }[] {
    if (!attempts.length) return []
    return this.all<{ attempt: string; at: string; op: string; node: string | null; code: string }>(`SELECT attempt, at, op, node, code FROM refusals WHERE attempt IN (${attempts.map(() => '?').join(', ')}) ORDER BY id`, ...attempts)
  }
  // The run's adherence (doer p3): its record, its refusals, its attempts' logs.
  async adherence(ws: Workspace, ref: RunRef) {
    const { usableRun } = await import('./runs.ts')
    const { adherenceOf } = await import('./adherence.ts')
    const { record, graph } = await usableRun(await runSpace(ws, ref), ref)
    const rows = this.all<AttemptRow>('SELECT * FROM attempts WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY began', ws.reg.id, ref.workflow, ref.run)
    return adherenceOf(record, graph, rows, this.refusalsOf(rows.map(x => x.id)))
  }

  attemptRow(id: string): AttemptRow | undefined { return this.one<AttemptRow>('SELECT * FROM attempts WHERE id = ?', id) }
  // Every attempt this store holds, for the usage read (server/usage.ts).
  allAttempts(): AttemptRow[] { return this.all<AttemptRow>('SELECT * FROM attempts ORDER BY began') }

  // Idempotent (p7): the same report again (a retransmission) is accepted.
  started(attempt: string, pid: number, worker?: string) {
    const a = this.fence(attempt, worker)
    if (a.state === 'running' && a.pid === pid) return
    const r = this.run('UPDATE attempts SET pid = ?, state = \'running\' WHERE id = ? AND state = \'launching\'', pid, attempt)
    if (Number(r.changes) !== 1) throw new RequestError(409, `attempt ${attempt} is not launching`)
  }

  // The facts an attempt starts from, for its prompt: what to do now and
  // where the record is. The guide (autolab's) says how.
  // `view` (p7): the attempt runs on a remote worker, in a copy of its own;
  // the brief names that copy and that host, never the coordinator's paths.
  // `given` (workflow_oriented p3 ex1): the node briefs this brief gives in full, to be recorded.
  async brief(ws: Workspace, ref: RunRef, job: JobRow, view: WorkerView | null = null, given: import('../shared/run.ts').NodeGiven[] = []): Promise<string> {
    const reading = await readRun(ws, ref)
    const r = reading.record!
    const lines = [`Run: ${r.project} / ${runKey(ref)} (record ${runDir(ref)}/run.json)`, `Agent: you perform this run as ${r.executor.name}${hostOf(r.executor) !== r.executor.name ? `; the execution host ${hostOf(r.executor)} launched you and publishes your work` : ''}.`]
    if (view && r.storage) {
      const owned = r.storage.repositories.filter(x => x.branch).map(x => x.path === '.' ? 'the root' : x.path)
      lines.push(`Working copy: ${view.root} — this run's own copy of the project on execution node ${view.worker}${view.facts.label ? ` (${view.facts.label})` : ''}; it is saved to branch ${r.storage.branch} (${owned.join(', ')}), never to a shared branch.`,
        'The run\'s record is kept by the coordinator. `wfe` here sends every run operation there; before it does, it uploads your run folder and the files you name in the command, and afterwards brings the record back into this copy. Your copy\'s run.json is that copy of the record: read it, never edit it.',
        `The run envelope is ${posix.dirname(view.root)} (beside your checkout: the project's declared run files, staged inputs in inputs/, and any run-local outputs you make). The person's project workspace is not on this node.`,
        lifetimeLine(r))
      for (const line of workerFactLines(view.facts)) lines.push(line)
    } else if (ws.copyOf && r.storage) {
      const owned = r.storage.repositories.filter(x => x.branch).map(x => x.path === '.' ? 'the root' : x.path)
      lines.push(`Working copy: ${ws.root} — this run's own copy of the project; it is saved to branch ${r.storage.branch} (${owned.join(', ')}), never to a shared branch.`,
        `Run envelope: ${ws.envelope} ($AGDEV_WORKSPACE) — local to this run, outside Git: the project's declared run files at their workspace paths, staged inputs in inputs/, and the place for run-local outputs, environments and logs (e.g. ${ws.envelope}/out/). Never put them in another run's or the project workspace's folders, or in an ignored folder of the copy.`,
        `Project workspace: ${ws.shared.envelope} ($AGDEV_PROJECT_WORKSPACE) — the person's; read what you need from it by name and change nothing in it.`,
        lifetimeLine(r))
    } else if (ws.copyOf?.copyless) {
      // controllable_run p2: no checkout; the working directory is the run's record root.
      lines.push(`Working directory: ${ws.root} — this run's record folder only; the run has no copy of the project by declaration (execution.copy: none), so nothing here is in Git and nothing is committed. Read the project through wfe (agdev core projects …) and its published files; change nothing in any project.`,
        `Run envelope: ${ws.envelope} ($AGDEV_WORKSPACE) — local to this run, outside Git.`,
        lifetimeLine(r))
    } else lines.push(`Workspace: ${ws.root}`)
    lines.push(`Why this attempt: ${job.reason}`)
    // doer p1: a method other than builtin is named in one line (docs/execution-methods.md).
    const m = r.definition.method
    if (m && m.id !== BUILTIN_ID) lines.push(`Execution method: ${m.id} (${m.title}) — ${steeredMethod(m) ? 'The system names one node per attempt; all attempts of this run continue one session (this conversation).' : SCOPE_TEXT[m.scope]}${m.guide ? ` Its guide ${m.guide} is in your context.` : ''}`)
    lines.push(...standingBrief(r))
    // The original requirement and the current plan, on every attempt of a
    // new session (agent_session p1 ex2): a replacement or a fresh session
    // reconstructs from them, not only the run's first attempt.
    lines.push(`The ${requestFrom(r.input) === 'agent' ? 'request' : 'person\'s request'} is ${runDir(ref)}/${r.input.file} (${requestFrom(r.input) === 'agent' ? `requester ${r.input.requester}` : `author ${r.input.author}`})${r.input.original ? `; the person's own words are ${runDir(ref)}/${r.input.original}` : ''}.`)
    lines.push(...attachmentBrief(r, runDir(ref)))
    lines.push(...manifestBrief(r, runDir(ref)))
    // big_long_task p3, p4: a conversation's run is told of the manifests linked to its room, each by id.
    if (r.input.source?.kind === 'conversation') lines.push(...await (await import('./manifests.ts')).sessionLines(this.ctx.area, r.input.source.conversation).catch(() => []))
    if (job.kind !== 'start' && existsSync(join(ws.root, runDir(ref), 'plan.md'))) lines.push(`The current plan is ${runDir(ref)}/plan.md${r.nodes._plan?.agreement ? ` (agreed in ${r.nodes._plan.agreement.question})` : ''}.`)
    // The run this one follows (p9): its records and saved work, to reuse,
    // repair or reverse; agdev core run reversal <run> lists what its integration brought.
    if (r.predecessor) {
      const pred = await runSpace(ws.shared, r.predecessor).catch(() => null)
      const pr = pred ? (await readRun(pred, r.predecessor)).record : undefined
      lines.push(`This run follows ${runKey(r.predecessor)}: ${pr ? `its records are ${view ? 'with the coordinator' : `in ${join(pred!.root, runDir(r.predecessor))}`} (agdev core run show ${runKey(r.predecessor)})${pr.storage ? `, its work saved on branch ${pr.storage.branch}` : ''}${pr.integrations?.length ? `; its result is integrated (agdev core run reversal ${runKey(r.predecessor)})` : ''}.` : 'its record cannot be read on this host.'}`)
    }
    const resume = [...r.history].reverse().find(e => e.op === 'run.resume') as (RunRecord['history'][number] & { reason?: string }) | undefined
    if (job.kind === 'resume') {
      if (r.control.last) lines.push(`The previous attempt ${r.control.last.id} ended: ${r.control.last.outcome}${r.control.last.detail ? ` — ${r.control.last.detail}` : ''}.`)
      // Continued by a recovery (observer p3): who decided it, for which incident, and why.
      const rc = r.recoveries?.at(-1)
      if (rc && (!r.control.last || rc.at >= r.control.last.ended)) lines.push(`This run was continued by recovery: ${rc.by}${rc.agent ? ` (run ${rc.agent.workflow}/${rc.agent.run} in ${rc.agent.workspace})` : ''} ${rc.lifted ? `lifted the ${rc.lifted} hold after attempt ${rc.attempt}` : `queued its continuation, which nothing had queued (after attempt ${rc.attempt})`} for incident ${rc.incident}: "${rc.reason}". That is the recovering agent's finding, not a fact about side effects: look at your copy and the record before repeating anything that may already have happened.`)
      if (resume && (!r.control.last || resume.at > r.control.last.ended)) lines.push(resumeLine(resume))
      lines.push(...await this.sinceBase(ws, r, view))
      for (const w of r.execution.waiting) lines.push(`Node ${w.node} waits; next move: ${holderOf(r, w.node)}.`)
    }
    const nb = await import('./nodeBrief.ts')
    const eff = activeWorkflow(r, reading.bundle)
    // doer p2 (scope node): the attempt's node, its brief in full, and what the nodes before it recorded.
    const scopedAttempt = r.control.attempt && r.control.attempt.node !== undefined ? r.control.attempt : null
    if (scopedAttempt && eff) lines.push(...await scopedBrief(this.accessContext(), ws, r, eff, scopedAttempt.node ?? null, given, catalogOf(r, reading.bundle)))
    else lines.push(`Ready: ${r.execution.ready.join(', ') || '(none)'}; running: ${r.execution.active.join(', ') || '(none)'}.`)
    // workflow_oriented p2: the workflow in one screen; a node's own text arrives when it starts
    // (agdev core run start answers with its brief). A new session with a node already running is given
    // that node's brief here, since it will not start the node again.
    if (eff && !scopedAttempt) {
      const access = this.accessContext()
      lines.push(...nb.graphScreen(eff, r, await nb.guideSizes(access, ws, r, eff).catch(() => ({}))))
      const catalog = catalogOf(r, reading.bundle)
      for (const id of r.execution.active) {
        if (!eff.nodes[id]) continue
        const b = await nb.nodeBriefOf(access, ws, r, eff, id, { catalog }).catch(e => ({ text: `The brief of ${id} cannot be composed (${(e as Error).message}): agdev core run node ${runKey(ref)} ${id}.` }))
        lines.push('', `${id} is already running; its brief, as agdev core run start gave it:`, '', b.text)
      }
      // workflow_oriented p3 ex1: the brief of every node ready now, before its work (in full when
      // there is one, named with sizes when several).
      lines.push(...await nb.readyBriefs(access, ws, r, eff, r.execution.ready.filter(id => !r.execution.active.includes(id)), given, { catalog, heading: 'Ready now' }))
    }
    lines.push(...nb.talkLine(r, eff))
    lines.push(...transferBrief(r), ...owedBrief(r))
    lines.push(...pendingAnswerLines(r))
    lines.push(...instructionBrief(r))
    lines.push(...this.coordinationBrief(ws.reg.id, ref, job))
    lines.push(...presentationBrief(r))
    lines.push(...await shareBrief(ws, ref, r, job.kind === 'start' ? null : { by: this.executor }, view))
    lines.push(...delegationBrief(r, await this.assessedLines(r), { peerAnswers: await this.peerAnswers(r), deliveries: (() => { try { return this.delegate.deliveryFacts(r) } catch { return {} } })() }))
    lines.push(...definitionMeaningBrief(r))
    // workflow_oriented p2: the catalog in full only where the graph is open (the built-in
    // consultation, a placeholder); otherwise one line naming agdev core run nodes.
    // p3 ex1: where a consultation is open, the catalog belongs to its node's brief.
    lines.push(...(nb.catalogAtStart(eff) || r.context?.catalog?.state !== 'supplied' ? catalogBrief(catalogOf(r, reading.bundle), runKey(ref)) : ['', nb.catalogLine(eff, r, runKey(ref))]))
    if (r.definition.revisions?.length) lines.push('', `Definition: revision ${r.definition.active} is in force (adjusted ${r.definition.revisions.length} time${r.definition.revisions.length === 1 ? '' : 's'}; agdev core run revisions <run>); the original is definition/${r.definition.root}.yaml.`)
    lines.push(...documentationBrief(r))
    return lines.join('\n')
  }

  // What an ordinary resume of the run's session is told (agent_session p1
  // ex2, server/continuation.ts): why it runs and how the previous attempt
  // ended, what was recorded since the session's previous attempt began
  // that it did not write, the compact state, the pending input in full and
  // the instructions of documentation steps it reaches for the first time.
  // Identity paths, the catalog, the documentation policy and the steps it
  // was already briefed with are in the conversation and unchanged.
  async continuation(ws: Workspace, ref: RunRef, job: JobRow, view: WorkerView | null = null, given: import('../shared/run.ts').NodeGiven[] = []): Promise<string> {
    const reading = await readRun(ws, ref)
    const r = reading.record!
    if (steeredMethod(r.definition.method)) return this.steering(ws, ref, job, reading, given)
    const cur = currentSession(r)!
    const attempts = cur.attempts
    const previous = attempts.at(-2)
    const begin = (a?: string) => r.history.find(e => e.op === 'attempt.begin' && (e as { attempt?: string }).attempt === a)
    const since = begin(previous)?.seq ?? 0
    const lines = [`Run: ${r.project} / ${runKey(ref)} (record ${runDir(ref)}/run.json).`, `Why this attempt: ${job.reason}`, ...standingBrief(r)]
    const last = r.control.last
    if (last) {
      lines.push(`The previous attempt ${last.id} ended: ${last.outcome}${last.detail ? ` — ${last.detail}` : ''}.`)
      if (last.outcome !== 'exited') lines.push('It did not end normally: work may have happened after its last record, and commands it started may or may not have taken effect. Look at the files (git status, git diff) and the record before repeating any of them.')
    }
    const rc = r.recoveries?.at(-1)
    if (rc && (!last || rc.at >= last.ended)) lines.push(`This run was continued by recovery: ${rc.by}${rc.agent ? ` (run ${rc.agent.workflow}/${rc.agent.run} in ${rc.agent.workspace})` : ''} ${rc.lifted ? `lifted the ${rc.lifted} hold after attempt ${rc.attempt}` : `queued its continuation, which nothing had queued (after attempt ${rc.attempt})`} for incident ${rc.incident}: "${rc.reason}". That is the recovering agent's finding, not a fact about side effects.`)
    const resume = [...r.history].reverse().find(e => e.op === 'run.resume') as (RunRecord['history'][number] & { reason?: string }) | undefined
    if (resume && (!last || resume.at > last.ended)) lines.push(resumeLine(resume))
    lines.push(...await this.sinceBase(ws, r, view))
    const delta = changeLines(r, since, [previous, attempts.at(-1)].filter((a): a is string => !!a))
    lines.push('', delta.count ? `Recorded since your previous attempt began (after seq ${since}), not by it (${delta.count}):` : `Nothing was recorded since your previous attempt began (seq ${since}) except by it.`, ...delta.lines)
    lines.push('', ...stateLines(r))
    const nb = await import('./nodeBrief.ts')
    const eff = activeWorkflow(r, reading.bundle)
    if (eff) {
      // workflow_oriented p3 ex1: ready nodes whose brief was never given.
      const fresh = r.execution.ready.filter(id => !r.execution.active.includes(id) && !givenMoments(r, id).length)
      lines.push(...await nb.readyBriefs(this.accessContext(), ws, r, eff, fresh, given, { catalog: catalogOf(r, reading.bundle), heading: 'Ready now, not given before' }))
    }
    lines.push(...nb.talkLine(r, eff))
    lines.push(...transferBrief(r), ...owedBrief(r), ...pendingAnswerLines(r), ...instructionBrief(r), ...this.coordinationBrief(ws.reg.id, ref, job), ...delegationBrief(r, await this.assessedLines(r), { peerAnswers: await this.peerAnswers(r), deliveries: (() => { try { return this.delegate.deliveryFacts(r) } catch { return {} } })() }))
    lines.push(...await shareBrief(ws, ref, r, { by: this.executor }, view))
    lines.push(...newStepLines(r, briefedSteps(r, sinceBootstrap(r, attempts.slice(0, -1)))))
    lines.push('', `Unchanged and not repeated: the contract, the context (the same bundle, fingerprint ${currentSession(r)?.config.context?.fingerprint.slice(7, 19) ?? 'not recorded'}), the node catalog (agdev core run nodes ${runKey(ref)}) and the documentation policy you were given. This is the record at seq ${r.seq}; agdev core run state ${runKey(ref)} --since ${r.seq} shows what is recorded after it, agdev core run show ${runKey(ref)} the full record.`)
    return lines.join('\n')
  }

  // doer p3 (attempt.session continue): the short prompt of a resumed steered session. The attempt
  // identity is the executor's; then the node this attempt is for, what others recorded since the
  // session's previous attempt began, the pending input, and a node's brief only when it changed since
  // it was last given in this session or it was never given (a node added later). Nothing else.
  async steering(ws: Workspace, ref: RunRef, job: JobRow, reading: Awaited<ReturnType<typeof readRun>>, given: import('../shared/run.ts').NodeGiven[]): Promise<string> {
    const r = reading.record!
    const run = runKey(ref)
    const cur = currentSession(r)!
    const attempts = cur.attempts
    const previous = attempts.at(-2)
    const since = (r.history.find(e => e.op === 'attempt.begin' && (e as { attempt?: string }).attempt === previous)?.seq) ?? 0
    const own = r.control.attempt?.node ?? null
    const report = own && reportOf(own) in r.nodes ? reportOf(own) : null
    const state = own ? r.nodes[own]?.state : undefined
    const lines: string[] = [`Now: ${own ?? '(no node)'}${own ? ` (${state})` : ''} — ${run}. Why: ${job.reason}.`]
    const last = r.control.last
    if (last && last.outcome !== 'exited') lines.push(`The previous attempt ${last.id} ended: ${last.outcome}${last.detail ? ` — ${last.detail}` : ''}. Work may have happened after its last record: look at the files and the record before repeating anything.`)
    if (own) lines.push(state === 'pending' ? `Start ${own} (agdev core run start ${run} ${own}), do its work as its brief says, complete it${report ? `, write and complete ${report}` : ''}, and end your turn.` : state === 'running' ? `${own} is recorded as running: look at the copy and finish it${report ? `, then ${report}` : ''}; end your turn.` : state === 'waiting' ? `${own} waits; take up what it waits for (below), then complete it, ask again or fail it; end your turn.` : `Finish ${report ?? own} and end your turn.`)
    else lines.push('Nothing is ready: acknowledge or answer the input below, and end your turn. Start no node.')
    const delta = changeLines(r, since, [previous, attempts.at(-1)].filter((a): a is string => !!a))
    if (delta.count) lines.push('', `Recorded since your previous attempt began, not by you (${delta.count}):`, ...delta.lines)
    const eff = activeWorkflow(r, reading.bundle)
    if (own && eff?.nodes[own]) {
      const nb = await import('./nodeBrief.ts')
      const b = await nb.nodeBriefOf(this.accessContext(), ws, r, eff, own, { catalog: catalogOf(r, reading.bundle) }).catch(() => null)
      const moments = givenMoments(r, own).filter(g => !g.attempt || attempts.includes(g.attempt))
      const lastSha = moments.at(-1)?.sha256
      const changed = !moments.length ? 'it was not in the workflow you were given (added later)' : b?.guide && lastSha && b.guide.sha256 !== lastSha ? 'it changed since you were given it' : null
      if (b && changed) {
        given.push({ node: own, moment: 'ready', ...(b.guide ? { guide: b.guide } : {}) })
        lines.push('', `${own}'s brief (${changed}):`, '', b.text)
      }
    }
    lines.push(...transferBrief(r), ...owedBrief(r), ...pendingAnswerLines(r), ...instructionBrief(r), ...delegationBrief(r, await this.assessedLines(r), { peerAnswers: await this.peerAnswers(r), deliveries: (() => { try { return this.delegate.deliveryFacts(r) } catch { return {} } })() }))
    lines.push(...newStepLines(r, briefedSteps(r, sinceBootstrap(r, attempts.slice(0, -1)))))
    lines.push('', `Record at seq ${r.seq}; agdev core run state ${run} for the current state.`)
    return lines.join('\n')
  }

  // Whether a resume of the run's current session must give the whole
  // bootstrap again (agent_session p1 ex2): a compaction in any of its
  // attempts since it was last given the bootstrap (the harness's
  // `compact_boundary` in the attempt's log), or a log that cannot be read,
  // so that a compaction cannot be ruled out. Null: an ordinary
  // continuation.
  reconstructionNeeded(r: RunRecord): string | null {
    const cur = currentSession(r)
    if (!cur) return null
    for (const a of sinceBootstrap(r, cur.attempts)) {
      const log = this.attemptRow(a)?.log
      let text: string
      try { text = log ? readFileSync(log, 'utf8') : '' } catch { return `the log of attempt ${a} cannot be read, so a compaction of the conversation cannot be ruled out` }
      if (!log) return `attempt ${a} has no log on this host, so a compaction of the conversation cannot be ruled out`
      if (/"subtype"\s*:\s*"compact_boundary"/.test(text)) return `the conversation was compacted in attempt ${a}`
    }
    return null
  }

  // What happened in the project while this run was held or waiting (p9):
  // the commits its shared targets gained since its base. Nothing of them is
  // in the copy; the agent looks and, when they change the plan or the
  // reviewed result, asks again.
  async sinceBase(ws: Workspace, r: RunRecord, view: WorkerView | null = null): Promise<string[]> {
    if (!ws.copyOf || ws.copyOf.treeless || !r.storage) return []
    const out: string[] = []
    const env = this.ctx.gitea ? await this.ctx.gitea.gitEnv() : {}
    for (const repo of r.storage.repositories) {
      if (!repo.base || !repo.target) continue
      const dir = join(ws.shared.root, repo.path)
      // Other runs' integrations reach the remote, the person's commits the
      // workspace: both are counted (the remote fetched first, best effort).
      await git(dir, ['fetch', '-q', 'origin', `+refs/heads/${repo.target}:refs/remotes/origin/${repo.target}`], { env, timeoutMs: 30_000 })
      const count = async (ref: string) => Number((await git(dir, ['rev-list', '--count', `${repo.base}..${ref}`])).stdout.trim()) || 0
      const [local, remote] = [await count(`refs/heads/${repo.target}`), await count(`refs/remotes/origin/${repo.target}`)]
      const n = Math.max(local, remote)
      const ref = remote > local ? `origin/${repo.target}` : repo.target
      const how = view ? `git -C ${posixJoin(view.root, repo.path)} log ${repo.base.slice(0, 12)}..origin/${repo.target}, fetched when this attempt was prepared` : `git -C ${dir} log ${repo.base.slice(0, 12)}..${ref}`
      if (n > 0) out.push(`Since this run's copy was made, ${repo.path === '.' ? 'the project' : repo.path} gained ${n} commit${n === 1 ? '' : 's'} on ${repo.target} (${how}); none of them is in this copy. Look before relying on files they may change; when they change the agreed plan or a reviewed result, ask again.`)
    }
    // fixes/run_selflock: the copy's own project.yaml, when it cannot be read.
    // The run is launched from its base, so it still runs; its result is not
    // integrated with the file like this.
    const mine = await ws.readProject().catch(() => null)
    if (mine?.problem && mine.text !== null) out.push(`project.yaml in this run's copy cannot be read as a project (${mine.problem.message}). This run's attempts are prepared from the project as it was at the run's base, so they continue; integration refuses a result whose project.yaml cannot be read. Repair the file before finishing (quote YAML values that contain ": ").`)
    return out
  }

  // ---- the end of an attempt ------------------------------------------------------------

  // Records how the process ended and publishes the checkpoint. The record
  // derives the hold (shared/run.ts attempt.end); this only says how the
  // process ended.
  // agent_session p1 ex1: `interrupted` — the execution host ended the
  // attempt itself for this reason (a failed launch, a session mismatch), so
  // it holds the run whatever the exit code; `attached` — a session id the
  // harness reported that is not recorded yet, recorded before the end (or
  // named in the end's detail when that fails).
  // A repeated end report of an ended attempt (a retransmission) answers
  // what was recorded, with its checkpoint (p7: a worker retries it).
  // failure_farming p3: `kind` — what the end is known to be (shared/run.ts END_KINDS). The executor reports
  // `timeout`; WFE reads `auth` from the attempt's log here, for every node.
  async finished(attempt: string, exit: { code: number | null; signal: string | null; lost?: boolean; interrupted?: string; attached?: string; kind?: string }, worker?: string): Promise<{ outcome: string; checkpoint: CheckpointRow | null; resumeJob: JobRow | null }> {
    const a = this.fence(attempt, worker)
    if (a.state === 'ended') return { outcome: a.outcome ?? 'ended', checkpoint: this.one<CheckpointRow>('SELECT * FROM checkpoints WHERE attempt = ? ORDER BY id DESC LIMIT 1', attempt) ?? null, resumeJob: null }
    let unrecorded = ''
    if (exit.attached) await this.session(attempt, { attached: exit.attached }, worker).catch(e => { unrecorded = `the harness reported session ${exit.attached}, which could not be recorded: ${(e as Error).message}` })
    const how = `process ended with ${exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`}`
    const node = a.worker ?? this.localWorker
    const authText = exit.lost || a.stop_requested || exit.kind === 'timeout' ? null : authLostIn(logTail(a.log))
    const kind: EndKind | undefined = exit.kind === 'timeout' ? 'timeout' : authText !== null ? 'auth' : undefined
    // A lost login ends the session whatever its exit code: the run is held as interrupted with that reason.
    const interrupted = exit.interrupted ?? (kind === 'auth' ? `the agent's login was lost on ${node}${authText ? ` ("${authText.slice(0, 160)}")` : ''}` : undefined)
    const outcome = exit.lost ? 'unknown' : a.stop_requested ? 'stopped' : exit.code === 0 && !interrupted ? 'exited' : 'interrupted'
    const detail = [exit.lost ? 'the process was gone when the execution host looked; whether its work finished is not known' : interrupted ? `${interrupted} (${how})` : exit.code === 0 ? '' : how, unrecorded].filter(Boolean).join('; ')
    this.run('UPDATE attempts SET state = \'ended\', ended = ?, exit_code = ?, signal = ?, outcome = ? WHERE id = ?', now(), exit.code, exit.signal, outcome, attempt)
    this.run('UPDATE jobs SET state = \'done\' WHERE attempt = ?', attempt)
    const ws = await this.workspace(a.workspace)
    const ref = { workflow: a.workflow, run: a.run }
    let rec: RunRecord | undefined
    // doer p2: a scoped attempt's changes since its heads, before the checkpoint commits them (local copies only).
    let changes: AttemptChanges | undefined
    try {
      const before = (await readRun(ws, ref)).record
      const begin = before?.history.find(h => h.op === 'attempt.begin' && (h as { attempt?: string }).attempt === attempt) as { heads?: AttemptHead[] } | undefined
      if (before && scopedRun(before) && begin?.heads?.length && !this.isRemote(a.worker)) changes = await attemptChanges((await runSpace(ws, ref)).root, before, begin.heads)
    } catch { /* unknown: the end is recorded without them */ }
    try {
      rec = (await runOp(ws, ref, { op: 'attempt.end', attempt, outcome: outcome as 'exited', detail, waits: 'defer-ready', explain: 'cause', owes: 'check', reviews: 'prepare', ...(changes ? { changes } : {}), ...(kind && outcome === 'interrupted' ? { kind, worker: node } : {}) }, { by: this.executor, via: 'exec' })).record
    } catch (e) {
      rec = (await readRun(ws, ref)).record // already ended, or unreadable: keep what is there
      if (!rec) throw e
    }
    // cluster_building p2: an end owing an answer is refused once — the run is
    // resumed with what is owed (one resume per owed question, by receipt); a
    // second end owing the same answer stays held with the reason, for recovery.
    const owedHold = rec.control.hold?.cause?.code === 'owed-answer' ? rec.control.hold : null
    if (owedHold && owedHold.cause?.code === 'owed-answer' && outcome === 'exited') {
      const key = owedHold.cause.owed.map(o => `${o.delegation}:${o.question}:${o.event}`).join(',')
      if (!rec.history.some(h => h.receipt === `resume:owed:${key}`)) {
        try { rec = (await this.resume(ws, ref, this.executor, `Not ended: ${owedHold.reason}`, 'exec', `owed:${key}`)).record } catch { /* left held, with the reason */ }
      }
    }
    // use_braindump_more p4: an attempt that exited with nothing of the run's work recorded
    // (particlelives/freework/run-005: it edited the README and wrote its report with no
    // WFE command, so no boundary of the run was reached) is resumed once per run, told
    // what the copy shows and how to record it, before a recovery is asked to look.
    if (outcome === 'exited' && rec.control.hold?.cause?.code === 'nothing-recorded' && !rec.history.some(h => h.receipt === `resume:nothing-recorded:${runKey(ref)}`)) {
      try { rec = (await this.resume(ws, ref, this.executor, await this.nothingRecordedReason(ws, ref, rec, attempt), 'exec', `nothing-recorded:${runKey(ref)}`)).record } catch { /* left held, with the reason */ }
    }
    // doer p2: an attempt begun for a node that ended without starting it is resumed once per node.
    const untouched = rec.control.hold?.cause?.code === 'node-untouched' ? rec.control.hold.cause.nodes[0] : null
    if (outcome === 'exited' && untouched && !rec.history.some(h => h.receipt === `resume:node-untouched:${runKey(ref)}/${untouched}`)) {
      try { rec = (await this.resume(ws, ref, this.executor, `Not ended: attempt ${attempt} was begun for ${untouched} and ended without starting it. One node per attempt: the next attempt is begun for ${untouched} again; start it (agdev core run start ${runKey(ref)} ${untouched}), do its work, and complete it with a hand-over, or ask or fail it with the reason.`, 'exec', `node-untouched:${runKey(ref)}/${untouched}`)).record } catch { /* left held, with the reason */ }
    }
    // particlelives/freework/run-016: an attempt that ends with only an
    // unprepared human review left is resumed once per review node, told the
    // exact steps, before a recovery is asked (which took it for the person's
    // move: the person had nothing to start).
    const unprep = rec.control.hold?.cause?.code === 'review-unprepared' ? rec.control.hold.cause.nodes : []
    if (outcome === 'exited' && unprep.length && !rec.history.some(h => h.receipt === `resume:review-unprepared:${runKey(ref)}:${unprep.join(',')}`)) {
      try { rec = (await this.resume(ws, ref, this.executor, reviewUnpreparedReason(rec, unprep, attempt), 'exec', `review-unprepared:${runKey(ref)}:${unprep.join(',')}`)).record } catch { /* left held, with the reason */ }
    }
    // failure_farming p3: a lost login is a person's to fix; WFE hands the hold to them at once instead of
    // leaving it for a recovery that can only conclude the same.
    if (kind === 'auth') this.markLoginLost(node, 'claude', `an attempt there lost its login (${attempt}${authText ? `: "${authText.slice(0, 120)}"` : ''})`, 'wfe', attempt)
    if (kind === 'auth' && rec.control.hold?.kind === 'interrupted' && !rec.control.hold.handoff) {
      try { rec = await this.handOffLogin(ws, ref, rec, attempt, node) } catch { /* left held; Observer sees the hold */ }
    }
    const sit = situation(rec)
    // improve_wfrun p4: the end is an event for warden; a coordination
    // attempt's end closes its turn, and what it left is looked at again.
    const cfg = this.workers()
    if (cfg.coordination) {
      if (isCoordinationRun(cfg, a.workspace, a.workflow)) this.closeBatch(a, outcome, sit)
      else this.event('attempt-ended', { workspace: a.workspace, workflow: a.workflow, run: a.run, attempt, worker: a.worker, detail: `${outcome}: ${sit}${kind ? ` (${kind})` : ''}${detail ? ` — ${detail}` : ''}` })
    }
    const checkpoint = await this.checkpoint(ws, ref, `after attempt ${attempt}: ${sit}`, attempt, a.baseline)
    // ch-0012 p3: the source's end of a transfer: its exact checkpoint is verified (now for a local copy; a remote
    // worker's report does it), then coordination or the automatic policy decides; an end before take-up stays held.
    const tEnd = rec.transfers ? Object.values(rec.transfers).find(t => t.yielded?.attempt === attempt || t.launches.some(l => l.attempt === attempt)) : undefined
    if (tEnd) {
      this.indexTransfers(a.workspace, ref, rec)
      if (tEnd.phase === 'yielded') for (const n of await this.advanceTransfer(ws, ref).catch(e => [`transfer ${tEnd.id}: ${(e as Error).message}`])) console.error(`[wfe] ${runKey(ref)}: ${n}`)
    }
    // A completed run is integrated (p9). So is an acceptance the attempt
    // recorded from a confirmation, as a person's decision through the
    // service or the CLI is (afterDecision): it need not wait for the run's
    // completion, which may itself wait on a delegation that wants this
    // result on main (workflow_editor p12).
    const accepted = rec.decisions.at(-1)?.decision === 'accepted' && rec.decisions.some(d => d.decision === 'accepted' && d.at >= a.began)
    // p18: a standing conductor at rest publishes what its turn changed, as a completed run does.
    if ((rec.execution.state === 'completed' || rec.execution.state === 'idle' || accepted) && rec.storage) await this.queueIntegration(ws, ref, this.executor).catch(() => null)
    // Input recorded while the attempt ran (answers, children's facts,
    // instructions, corrections, review decisions, a conductor's words).
    const resumeJob = (await this.continue(ws, ref)).job
    if (cfg.coordination) await this.ensureCoordination().catch(() => null)
    return { outcome: rec.control.last?.outcome ?? outcome, checkpoint, resumeJob }
  }

  // failure_farming p3: the hand-off WFE records for an end of kind `auth` — the person the run acts for must log
  // the agent in on that node; afterwards the run continues (WFE continues it itself once the node's login check
  // passes, step 4; the command is for a person who does not wait). A run WFE already continued once after a
  // login came back on that node is not continued by WFE again: the check passes while sessions fail.
  async handOffLogin(ws: Workspace, ref: RunRef, rec: RunRecord, attempt: string, node: string): Promise<RunRecord> {
    const label = this.workers().workers[node]?.label
    const to = rec.input.onBehalfOf?.trim() || 'the owner'
    const again = loginContinued(rec, node)
    const incident = loginIncident(node, attempt)
    const needs = again
      ? `Log in to Claude Code on ${node}${label ? ` (${label})` : ''} again, or find why its sessions fail to authenticate: WFE continued this run once after the login check there passed, and the session lost its login again. WFE does not continue it a second time.`
      : `Log in to Claude Code on ${node}${label ? ` (${label})` : ''}: run claude /login there as the executor's user (or renew its expired credential). Every attempt there fails until then; WFE continues this run when the node's login check passes.`
    const then = `agdev core run recover ${runKey(ref)} --workspace ${ws.reg.id} --incident ${incident} --attempt ${attempt} --reason "login restored on ${node}" --by <you>`
    const space = await runSpace(ws, ref)
    return (await runOp(space, ref, { op: 'run.handoff', to, needs, then, incident: null } as never, { by: 'wfe', via: 'exec' })).record
  }

  // What a resume after a nothing-recorded end says (use_braindump_more p4): what the copy
  // shows (changed paths outside the run's records; WFE cannot tell which activity made them)
  // and the two repairs — record work already done with its real outcome, or add the
  // matching node before work that is still ahead.
  async nothingRecordedReason(ws: Workspace, ref: RunRef, rec: RunRecord, attempt: string): Promise<string> {
    const run = runKey(ref)
    let paths: string[] = []
    try { const { changedPaths } = await import('./reminders.ts'); paths = ((await changedPaths(await runSpace(ws, ref), rec)) ?? []).map(p => p.path) } catch { /* unknown: said below */ }
    const reading = await readRun(await runSpace(ws, ref), ref).catch(() => null)
    const cat = reading?.record ? catalogOf(reading.record, reading.bundle) : { state: 'none' as const }
    const templates = cat.state === 'supplied' ? cat.snapshot.templates.filter(t => t.type === 'do' || t.type === 'study').map(t => t.id) : []
    const t = templates.includes('work') ? 'work' : templates[0] ?? '<template>'
    const first = (rec.control.hold?.cause as { nodes?: string[] } | undefined)?.nodes?.[0] ?? 'talk'
    const seen = paths.length ? `The run's copy changed outside its records: ${paths.slice(0, 6).join(', ')}${paths.length > 6 ? ', …' : ''}.` : 'The run\'s copy shows no change outside its records.'
    return [`Not ended: attempt ${attempt} exited with nothing of the run's work recorded (${first} never started). ${seen} WFE cannot see which activity made a change or whether a final message answered anyone: only the records count.`,
      paths.length ? `If those changes are the requested work, it was done without its node: record the nodes as they happened (agdev core run start / complete ${run} ${first} …), then record the work afterwards with agdev core run record-done ${run} --template ${t} --after <node> --outcome "<what was actually done>" --reason "done in attempt ${attempt} without a node" and its evidence: --artifact ${paths[0]} for the files, --commit-id for the run branch's commit "after attempt ${attempt}" (git log). Do not redo it.` : '',
      `If work is still ahead, add the matching template as a node before starting it (agdev core nodes instantiate ${t} --run ${run} --file <draft>; agdev core run adjust ${run} --definition <draft>) and do the work there.${templates.length ? ` The run's templates for work: ${templates.join(', ')}.` : ''}`].filter(Boolean).join(' ')
  }

  // ---- stop, resume, cancel ---------------------------------------------------------

  // `meta` (p9): the person's words an agent acted on (`because`) and the
  // attempt that records it; a browser stop is the person's own.
  async stop(ws: Workspace, ref: RunRef, by: string, reason: string, via: string, meta: ControlMeta = {}) {
    const r = await runOp(ws, ref, { op: 'run.stop', reason, ...controlMeta(meta) }, { by, via })
    this.run('UPDATE attempts SET stop_requested = ? WHERE workspace = ? AND workflow = ? AND run = ? AND state != \'ended\'', now(), ws.reg.id, ref.workflow, ref.run)
    this.run('UPDATE jobs SET state = \'dropped\', note = \'stopped\' WHERE workspace = ? AND workflow = ? AND run = ? AND state = \'queued\'', ws.reg.id, ref.workflow, ref.run)
    return r.record
  }

  // `profile` (project_migration p6 ex2): the execution profile later
  // attempts resolve instead of the definition's.
  async resume(ws: Workspace, ref: RunRef, by: string, reason: string, via: string, receipt?: string, meta: ControlMeta & { profile?: string } = {}) {
    const r = await runOp(ws, ref, { op: 'run.resume', reason, ...controlMeta(meta), ...(meta.profile ? { profile: meta.profile } : {}), ...(receipt ? { receipt: `resume:${receipt}` } : {}) }, { by, via })
    const job = hostOf(r.record.executor) === this.executor ? this.enqueue(ws.reg.id, ref, 'resume', `resume:${ws.reg.id}/${runKey(ref)}/${r.record.seq}`, `resume: ${reason}`, this.nodeOf(r.record), this.stampOf(r.record)) : null
    return { record: r.record, job }
  }

  // The run is performed by another execution node from its next attempt on
  // (project_migration p7): a person's or an operator's explicit choice,
  // recorded with why, between attempts. Never done by itself.
  // ch-0012 p1 (docs/workers.md *Placement*): a run with a required worker moves elsewhere only by an explicit
  // amendment (`amend`) through a channel that establishes the owner's authority (`authority: 'owner'`: the
  // owner's own shell on the coordinator — not an executing attempt, not a command a worker forwarded). A name
  // given with --by is who is recorded, never what authorizes. Otherwise the conflict is refused naming who set the
  // requirement. Lock order: the run's lock (run.assign), then the store (its queued job follows, admissions bound
  // to the earlier placement are withdrawn); a crash between them is repaired by the claim, which reads the record.
  async assign(ws: Workspace, ref: RunRef, node: string, by: string, reason: string, via: string, o: { amend?: boolean; authority?: 'owner' | null } = {}): Promise<RunRecord & { placementNotes?: string[] }> {
    const cfg = this.workers()
    if (!cfg.workers[node]) throw new RequestError(400, `execution node "${node}" is not a worker of this area (${Object.keys(cfg.workers).sort().join(', ')})`, { code: 'node-unknown' })
    const space = await runSpace(ws, ref)
    const before = (await readRun(space, ref)).record
    if (!before) throw new RequestError(409, `run ${runKey(ref)} cannot be read`)
    const pl = this.placementOf(before)
    const bound = pl.constraint && pl.constraint.source !== 'manual' ? pl.constraint : null
    if (space.copyOf?.copyless && !isLocalNode(cfg, node)) throw new RequestError(409, `run ${runKey(ref)} has no working copy by declaration (execution.copy: none); only a local worker of this coordinator performs it, not ${node}`, { code: 'copyless-remote' })
    if (bound && node !== bound.node) {
      const owner = bound.source === 'request' ? `the request required ${bound.node} (${bound.by} at ${bound.at}${pl.required?.via ? `, ${pl.required.via}` : ''})` : `${bound.by} amended it to ${bound.node} at seq ${bound.seq} (${bound.reason ?? ''})`
      if (!o.amend) throw new RequestError(409, `run ${runKey(ref)} stays on ${pl.worker}: ${owner}. Moving it elsewhere is an amendment of that requirement by the owner: agdev core run assign ${runKey(ref)} --node ${node} --amend --reason "<why>" from the owner's shell. Nothing was changed.`, { code: 'placement-required', required: bound.node, source: bound.source, owner: bound.by })
      if (o.authority !== 'owner') throw new RequestError(403, `run ${runKey(ref)}: amending its required worker (${owner}) needs the owner's authority, which this channel (${via}${process.env.WFE_ATTEMPT ? `, inside attempt ${process.env.WFE_ATTEMPT}` : ''}) does not establish; --by names who is recorded, not who may. Ask the owner (${bound.by}) or the person to amend it. Nothing was changed.`, { code: 'placement-authority', required: bound.node, owner: bound.by })
    }
    if (o.amend && !bound) throw new RequestError(400, `run ${runKey(ref)} has no required worker to amend (${pl.source} placed it); assign it without --amend`, { code: 'placement-nothing-to-amend' })
    if (pl.uncertain && !o.amend && o.authority !== 'owner') throw new RequestError(409, `run ${runKey(ref)}'s placement history is uncertain (${pl.uncertain}); only the owner moves it now. Nothing was changed.`, { code: 'placement-uncertain' })
    const r = await runOp(space, ref, { op: 'run.assign', node, reason, ...(o.amend && bound ? { amend: true } : {}) } as never, { by, via })
    const notes = this.replaced(ws.reg.id, ref, this.stampOf(r.record), `${by} assigned it to ${node}`)
    // ch-0012 p3: an assignment that approved a transfer queues its continuation.
    if (activeTransfer(r.record)?.phase === 'assigned') notes.push(...await this.advanceTransfer(ws, ref))
    return Object.assign(r.record, { placementNotes: notes })
  }

  // ---- transfers (ch-0012 p3, docs/runs.md *Transfers*) -------------------------------------------------------
  //
  // A running attempt asks to move its node's work to another worker of this installation. The record is the
  // authority from intent to take-up (shared/run.ts Transfer); this store keeps a rebuildable index (transfers) so
  // coordination finds a transfer that has no job, and holds queued jobs back (`transfer-held`) without spending
  // their inputs. Lock order as P1: the run's lock (runOp) first, then the store.

  // The transfer's identity across installations' records: the run's creation identity and the opening entry.
  transferUid(rec: RunRecord, t: Pick<Transfer, 'id'>): string { return `${runUid(rec, createHash('sha256').update(canonicalJson(rec.history[0] ?? null)).digest('hex').slice(0, 16))}~${t.id}` } // the creation hash as observe.ts creationOf
  // Why a worker cannot take part in a transfer now (null: it can). A remote worker says so in its facts
  // (`transfer`, sent by releases that carry this phase); the local workers run this release.
  transferSupport(worker: string): string | null {
    const cfg = this.workers()
    if (!cfg.workers[worker]) return `worker "${worker}" is not a worker of this area (${Object.keys(cfg.workers).sort().join(', ')})`
    if (!this.isRemote(worker)) return null
    const w = this.workersState().find(x => x.id === worker)
    if (!w?.facts) return null // never heard from: it reports its release before it claims anything; the claim checks again
    return w.facts.transfer ? null : `worker ${worker} runs a release without transfers (${w.facts.release?.slice(0, 12) ?? 'release not reported'}); it updates itself to the coordinator's release`
  }
  // Writes the run's transfers into the index (the record decides; this only mirrors).
  // ch-0012 p4: `since` is when the current phase began — the history entry whose change put the transfer in it
  // (transferPhaseEntry) — not the latest timestamp a field carries: a failed launch back to assigned, an authorized
  // proceed and a retarget's inherited yield each had a stale fallback. A row whose identity (uid) is not the
  // record's (a reused run name, a rewritten history) is rewritten whole, and the run's rows no transfer of the
  // record names any more are retired (`retired`, a closed phase); the records keep the history.
  indexTransfers(workspace: string, ref: RunRef, rec: RunRecord) {
    const uids: string[] = []
    for (const t of Object.values(rec.transfers ?? {})) {
      const since = transferPhaseEntry(rec.history, t)?.at ?? t.closed?.at ?? t.launches.at(-1)?.ended?.at ?? t.launches.at(-1)?.at ?? t.assignment?.at ?? t.refusal?.at ?? t.publication?.at ?? t.yielded?.at ?? t.at
      const uid = this.transferUid(rec, t)
      uids.push(uid)
      this.run('INSERT INTO transfers (workspace, workflow, run, transfer, uid, node, source, target, phase, since, checkpoint, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace, workflow, run, transfer) DO UPDATE SET uid = excluded.uid, node = excluded.node, source = excluded.source, phase = excluded.phase, since = excluded.since, checkpoint = excluded.checkpoint, target = excluded.target, updated = excluded.updated WHERE transfers.uid != excluded.uid OR transfers.phase != excluded.phase OR transfers.since != excluded.since OR coalesce(transfers.checkpoint, -1) != coalesce(excluded.checkpoint, -1) OR transfers.target != excluded.target',
        workspace, ref.workflow, ref.run, t.id, uid, t.node, t.from.worker, t.to, t.phase, since, t.publication?.checkpoint ?? null, now())
    }
    this.run(`UPDATE transfers SET phase = 'retired', updated = ? WHERE workspace = ? AND workflow = ? AND run = ? AND phase NOT IN (${TRANSFER_CLOSED_SQL}) AND uid NOT IN (${uids.map(() => '?').join(', ') || "''"})`, now(), workspace, ref.workflow, ref.run, ...uids)
  }
  private transferEvent(workspace: string, ref: RunRef, rec: RunRecord, t: Transfer, what: string) {
    this.indexTransfers(workspace, ref, rec)
    if (this.workers().coordination) this.event('transfer', { workspace, workflow: ref.workflow, run: ref.run, worker: t.to, detail: `transfer ${t.id} (${this.transferUid(rec, t)}) of ${t.node} from ${t.from.worker ?? 'the default'} to ${t.to}: ${what}`.slice(0, 500) })
  }

  // The source attempt's request (agdev core run transfer). Refused before anything is written when the target,
  // copy, lane or a worker's release cannot carry it; the reducer refuses the rest (same worker, constraint,
  // unresolved work). Accepted: the node waits on the transfer, the run's queued jobs are held back.
  async requestTransfer(ws: Workspace, ref: RunRef, o: { node: string; to: string; reason: string; handoff: string; inputs?: string[]; attempt: string; by: string; via: string; receipt?: string }): Promise<{ record: RunRecord; transfer: Transfer; duplicate: boolean; notes: string[] }> {
    const cfg = this.workers()
    const space = await runSpace(ws, ref)
    const rec = (await readRun(space, ref)).record
    if (!rec) throw new RequestError(409, `run ${runKey(ref)} cannot be read`)
    const seen = o.receipt ? rec.history.find(h => h.receipt === `transfer:${o.receipt}`) : undefined
    if (!seen) {
      const a = this.attemptRow(o.attempt)
      if (!a || a.state === 'ended' || a.workspace !== ws.reg.id || a.workflow !== ref.workflow || a.run !== ref.run) throw new RequestError(409, `attempt ${o.attempt} is not an open attempt of run ${runKey(ref)}; a transfer is asked for by the attempt executing the node (WFE_ATTEMPT)`, { code: 'attempt-required' })
      if (!cfg.workers[o.to]) throw new RequestError(404, `worker "${o.to}" is not a worker of this area (${Object.keys(cfg.workers).sort().join(', ')}); agdev core coordinate view lists them`, { code: 'worker-unknown' })
      if (space.copyOf?.copyless && !isLocalNode(cfg, o.to)) throw new RequestError(409, `run ${runKey(ref)} has no working copy by declaration (execution.copy: none); only a local worker of this coordinator performs it, not ${o.to}`, { code: 'copyless-remote' })
      if (space.copyOf?.treeless && !space.copyOf.copyless) throw new RequestError(409, `run ${runKey(ref)}'s working copy is missing here; nothing could be handed over`, { code: 'copy-missing' })
      const lane = rec.executor.lane
      if (lane && lane !== DEFAULT_LANE && !cfg.workers[o.to].lanes.includes(lane)) throw new RequestError(409, `run ${runKey(ref)} runs in lane ${lane}, which ${o.to} does not offer (${[DEFAULT_LANE, ...cfg.workers[o.to].lanes].join(', ')})`, { code: 'transfer-lane' })
      for (const w of [a.worker ?? this.localWorker, o.to]) { const why = this.transferSupport(w); if (why) throw new RequestError(409, `${why}; the transfer is not recorded`, { code: 'transfer-unsupported', worker: w }) }
    }
    const r = await runOp(space, ref, { op: 'transfer.request', node: o.node, to: o.to, reason: o.reason, handoff: o.handoff, ...(o.inputs?.length ? { inputs: o.inputs } : {}), worker: this.nodeOf(rec), attempt: o.attempt, ...(o.receipt ? { receipt: `transfer:${o.receipt}` } : {}) } as never, { by: o.by, via: o.via })
    const t = Object.values(r.record.transfers ?? {}).filter(x => x.node === o.node && x.from.attempt === o.attempt).at(-1)!
    const notes: string[] = []
    if (!r.duplicate) {
      // Held back, not spent: the inputs stay owed and their jobs are restored after the take-up (continue).
      const held = this.run('UPDATE jobs SET state = \'dropped\', note = ? WHERE workspace = ? AND workflow = ? AND run = ? AND state = \'queued\'', `transfer-held: transfer ${t.id} to ${t.to}; queued again by its input once the transfer no longer blocks it`, ws.reg.id, ref.workflow, ref.run)
      if (Number(held.changes)) notes.push(`${held.changes} queued job${Number(held.changes) === 1 ? '' : 's'} of this run held back until the destination takes the transfer up.`)
      this.transferEvent(ws.reg.id, ref, r.record, t, `requested by attempt ${o.attempt}: ${o.reason}`)
    }
    return { record: r.record, transfer: t, duplicate: !!r.duplicate, notes }
  }
  async withdrawTransfer(ws: Workspace, ref: RunRef, o: { transfer: string; reason: string; attempt: string; by: string; via: string }): Promise<RunRecord> {
    const space = await runSpace(ws, ref)
    const r = await runOp(space, ref, { op: 'transfer.withdraw', transfer: o.transfer, reason: o.reason, attempt: o.attempt } as never, { by: o.by, via: o.via })
    const t = r.record.transfers?.[o.transfer]
    if (t && !r.duplicate) this.transferEvent(ws.reg.id, ref, r.record, t, `withdrawn by its attempt: ${o.reason}`)
    return r.record
  }
  // An authorized resolution outside any attempt (the owner's shell, a person's page, a recovering agent). After it,
  // what the record now owes is looked at again: publication of a retarget, coordination, a continuation.
  async resolveTransfer(ws: Workspace, ref: RunRef, o: { transfer: string; action: 'withdraw' | 'proceed' | 'retarget'; to?: string; reason: string; by: string; via: string; authority: 'owner' | 'recovery' | 'person' | null }): Promise<{ record: RunRecord; notes: string[] }> {
    if (!o.authority) throw new RequestError(403, `resolving transfer ${o.transfer} of run ${runKey(ref)} needs the owner's shell, a person's page or a recovery; this channel (${o.via}${process.env.WFE_ATTEMPT ? `, inside attempt ${process.env.WFE_ATTEMPT}` : ''}) is none of them. Nothing was changed.`, { code: 'transfer-authority' })
    const cfg = this.workers()
    if (o.action === 'retarget') {
      if (!o.to || !cfg.workers[o.to]) throw new RequestError(404, `worker "${o.to ?? ''}" is not a worker of this area`, { code: 'worker-unknown' })
      const why = this.transferSupport(o.to)
      if (why) throw new RequestError(409, why, { code: 'transfer-unsupported', worker: o.to })
    }
    const space = await runSpace(ws, ref)
    // A recovery resolves what it can establish (an uncertain source end, a refusal, a withdrawal); accepting an
    // unverified copy as it is, or another destination, is the owner's or a person's.
    if (o.authority === 'recovery') {
      const cur = (await readRun(space, ref)).record?.transfers?.[o.transfer]
      if (o.action === 'retarget' || (o.action === 'proceed' && cur?.phase === 'yielded')) throw new RequestError(403, `a recovery does not ${o.action === 'retarget' ? 'choose another destination' : 'accept an unverified source copy'} for transfer ${o.transfer}; that is the owner's (hand the hold over: agdev core run handoff). Nothing was changed.`, { code: 'transfer-authority' })
    }
    const r = await runOp(space, ref, { op: 'transfer.resolve', transfer: o.transfer, action: o.action, reason: o.reason, ...(o.to ? { to: o.to } : {}) } as never, { by: o.by, via: o.via })
    const notes: string[] = []
    const t = activeTransfer(r.record) ?? r.record.transfers?.[o.transfer]
    if (t) this.transferEvent(ws.reg.id, ref, r.record, t, `${o.action}${o.to ? ` to ${o.to}` : ''} by ${o.by} (${o.authority}): ${o.reason}`)
    if (o.action === 'withdraw' && !r.duplicate) {
      // The node is running again with no attempt: the run continues where it is, by the resolution's own receipt.
      if (!r.record.control.hold && hostOf(r.record.executor) === this.executor) { const j = this.enqueue(ws.reg.id, ref, 'resume', `transfer-withdrawn:${ws.reg.id}/${runKey(ref)}/${o.transfer}`, `resume: transfer ${o.transfer} withdrawn by ${o.by}: ${o.reason}`, this.nodeOf(r.record), this.stampOf(r.record)); notes.push(`Job ${j.id} continues ${t?.node ?? 'the node'} on ${this.nodeOf(r.record)}.`) }
    }
    notes.push(...await this.advanceTransfer(ws, ref))
    return { record: (await readRun(space, ref)).record ?? r.record, notes }
  }
  // The source checkpoint of a transfer: the checkpoint after its source attempt (never an earlier one, never a
  // later dispatch). Verified: published, or `nothing` without an error (nothing changed); a worker that holds no
  // copy reports `nothing` with an error, which verifies nothing.
  sourceCheckpoint(workspace: string, ref: RunRef, t: Transfer): CheckpointRow | null {
    const attempt = t.yielded?.attempt ?? t.from.attempt
    return this.one<CheckpointRow>('SELECT * FROM checkpoints WHERE workspace = ? AND workflow = ? AND run = ? AND attempt = ? ORDER BY id DESC LIMIT 1', workspace, ref.workflow, ref.run, attempt) ?? null
  }
  static verified(cp: CheckpointRow | null): boolean { return !!cp && (cp.state === 'published' || (cp.state === 'nothing' && !cp.error)) }

  // One idempotent step for an open transfer, from whatever the record and the store say now (after a source end,
  // a worker's publication, a decision, reconcile). Each effect re-reads the record and records under its lock.
  async advanceTransfer(ws: Workspace, ref: RunRef): Promise<string[]> {
    const notes: string[] = []
    const space = await runSpace(ws, ref)
    let rec = (await readRun(space, ref)).record
    if (!rec || rec.cancelled) return notes
    let t = activeTransfer(rec)
    if (!t) { this.indexTransfers(ws.reg.id, ref, rec); return notes }
    const cfg = this.workers()
    // Clean end, publication unconfirmed: confirm the exact source checkpoint, or complete it once when the service
    // stopped between the end and the checkpoint (local source only: a worker publishes its own copy).
    if (t.phase === 'yielded') {
      let cp = this.sourceCheckpoint(ws.reg.id, ref, t)
      const src = this.attemptRow(t.yielded!.attempt)
      if (!cp && src?.state === 'ended' && !this.isRemote(src.worker)) {
        cp = await this.checkpoint(ws, ref, `after attempt ${src.id}: transfer ${t.id} (completed after a restart)`, src.id, src.baseline).catch(e => { notes.push(`transfer ${t!.id}: source publication failed: ${(e as Error).message}`); return null })
      } else if (!cp && src?.state === 'ended' && this.isRemote(src.worker) && (src.worker ?? null) === (t.from.worker ?? null) && src.workspace === ws.reg.id && src.workflow === ref.workflow && src.run === ref.run) {
        // ch-0012 p4: a remote source whose checkpoint row was never written (the service stopped between the end and
        // the row): the worker finds what it owes only through that row (workerDue), so it is written now — for the
        // verified source attempt only (the record's yielded attempt, this run, the worker the transfer names). The
        // worker publishes from its own copy; one that holds none reports so, which verifies nothing.
        cp = await this.checkpoint(ws, ref, `after attempt ${src.id}: transfer ${t.id} (owed to ${src.worker} after a restart)`, src.id, src.baseline).catch(e => { notes.push(`transfer ${t!.id}: source checkpoint not owed yet: ${(e as Error).message}`); return null })
      } else if (cp && cp.mode !== 'worker' && !ExecStore.verified(cp) && cp.state !== 'nothing') {
        cp = await this.publishCheckpoint(cp.id).catch(e => { notes.push(`transfer ${t!.id}: source publication retry: ${(e as Error).message}`); return cp })
      }
      if (!ExecStore.verified(cp)) {
        notes.push(`transfer ${t.id}: source publication ${cp ? `checkpoint ${cp.id} is ${cp.state}${cp.error ? ` (${cp.error})` : ''}` : 'not made yet'}; ${cp?.mode === 'worker' || this.isRemote(src?.worker ?? null) ? `worker ${src?.worker ?? '?'} publishes it from its copy (its reconcile retries)` : !src || src.state !== 'ended' ? `the source attempt ${t.yielded!.attempt} is ${src ? src.state : 'not in this store'}; nothing is published before its end` : 'WFE retries it'}${cp?.state === 'nothing' && cp.error ? '; a missing copy is accepted only by an authorized resolution (agdev core run transfer-resolve --proceed)' : ''}`)
        this.indexTransfers(ws.reg.id, ref, rec)
        return notes
      }
      rec = (await runOp(space, ref, { op: 'transfer.publish', transfer: t.id, checkpoint: cp!.id, state: cp!.state === 'published' ? 'published' : 'nothing', ...(cp!.mode === 'worker' ? { note: `published by ${src?.worker ?? 'the source worker'} and aligned on the coordinator` } : {}), receipt: `transfer-publish:${t.id}:${cp!.id}` } as never, { by: this.executor, via: 'exec' })).record
      t = activeTransfer(rec)!
      this.transferEvent(ws.reg.id, ref, rec, t, `source copy verified (checkpoint ${cp!.id}, ${cp!.state})`)
      notes.push(`transfer ${t.id}: source publication verified (checkpoint ${cp!.id})`)
    }
    // Published, no decision: coordination decides (its view and needs list it); without coordination WFE assigns it
    // under the same checks, as a movable placement (no person's pin).
    if (t.phase === 'published' && !cfg.coordination) {
      try {
        rec = (await runOp(space, ref, { op: 'run.assign', node: t.to, reason: `transfer ${t.id}: ${t.reason} (automatic: this area has no coordination)`, receipt: `transfer-assign:${t.id}` } as never, { by: this.executor, via: 'transfer' })).record
        notes.push(...this.replaced(ws.reg.id, ref, this.stampOf(rec), `transfer ${t.id} moved it to ${t.to}`))
        t = activeTransfer(rec)!
        this.indexTransfers(ws.reg.id, ref, rec)
        notes.push(`transfer ${t.id}: assigned to ${t.to} (automatic)`)
      } catch (e) { notes.push(`transfer ${t.id}: not assigned: ${(e as Error).message}`); this.indexTransfers(ws.reg.id, ref, rec); return notes }
    }
    if (t.phase === 'published') { this.indexTransfers(ws.reg.id, ref, rec); if (cfg.coordination) await this.ensureCoordination().catch(() => null); return notes }
    // Assigned: one continuation on the destination (continue derives it from the record).
    if (t.phase === 'assigned') {
      this.indexTransfers(ws.reg.id, ref, rec)
      const c = await this.continue(space, ref)
      if (c.job) notes.push(`transfer ${t.id}: job ${c.job.id} (${c.job.receipt}) for ${t.to}`)
      else notes.push(`transfer ${t.id}: no job queued: ${c.why}`)
      return notes
    }
    this.indexTransfers(ws.reg.id, ref, rec)
    return notes
  }
  // ch-0012 p4 (docs/observation.md *Worker transfers*): what this store holds about one transfer, read only, for
  // the observation and the inspection. Raw rows, never the scheduler's verdicts (except `awaitingDecision`, carried
  // for comparison): Observer decides from these whether an effect is missing.
  transferEvidence(workspace: string, ref: RunRef, rec: RunRecord, t: Transfer): TransferStoreEvidence {
    const uid = this.transferUid(rec, t)
    const index = this.one<TransferRow>('SELECT * FROM transfers WHERE workspace = ? AND workflow = ? AND run = ? AND transfer = ?', workspace, ref.workflow, ref.run, t.id) ?? null
    const cp = t.yielded ? this.sourceCheckpoint(workspace, ref, t) : null
    const entered = transferPhaseEntry(rec.history, t)
    const from = entered?.at ?? t.at
    const decisions = this.all<DecisionRow>('SELECT * FROM decisions WHERE workspace = ? AND workflow = ? AND run = ? AND at >= ? AND action != \'note\' ORDER BY id', workspace, ref.workflow, ref.run, from)
    const d = [...decisions].reverse().find(x => x.state === 'applied') ?? null
    const rc = d?.reconsider ? JSON.parse(d.reconsider) as Reconsider : null
    // Every event after the deferral of a kind it named, taken or not: consumption does not undo that it happened.
    const due = d?.action === 'defer' && rc?.on?.length ? this.one<CoordinationEventRow>(`SELECT * FROM coordination_events WHERE at > ? AND kind IN (${rc.on.map(() => '?').join(', ')}) ORDER BY id LIMIT 1`, d.at, ...rc.on) ?? null : null
    const owed = t.phase === 'assigned' ? `transfer:${ref.workflow}/${ref.run}/${t.id}@${t.launches.length}` : null
    const jobs = this.all<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? AND (state IN (\'queued\', \'claimed\') OR receipt LIKE ? OR (created >= ? AND note LIKE \'transfer-held%\')) ORDER BY id', workspace, ref.workflow, ref.run, `transfer:%/${t.id}@%`, t.at)
    const last = t.launches.at(-1)
    const attempt = last ? this.attemptRow(last.attempt) ?? null : null
    const claimAttempt = jobs.find(j => j.state === 'claimed')?.attempt
    const claimed = claimAttempt ? this.attemptRow(claimAttempt) ?? null : null
    const states = this.workersState()
    const worker = (id: string | null) => {
      const w = states.find(x => x.id === (id ?? this.workers().default))
      return w ? { id: w.id, state: w.state, accepting: w.accepting, heartbeatAt: w.at, transfer: this.transferSupport(w.id) === null, local: w.local } : null
    }
    const cfg = this.workers()
    return {
      uid, index: index ? { phase: index.phase, since: index.since, uid: index.uid, target: index.target, updated: index.updated } : null,
      checkpoint: cp ? { id: cp.id, attempt: cp.attempt, state: cp.state, mode: cp.mode, error: cp.error, created: cp.created, updated: cp.updated, verified: ExecStore.verified(cp) } : null,
      decisions: decisions.slice(-5).map(x => ({ id: x.id, at: x.at, by: x.by, action: x.action, worker: x.worker, scope: x.scope, job: x.job, state: x.state, reconsider: x.reconsider ? JSON.parse(x.reconsider) as Reconsider : null })),
      decision: d ? { id: d.id, at: d.at, by: d.by, action: d.action, worker: d.worker, scope: d.scope, job: d.job, state: d.state, reconsider: rc } : null,
      dueEvent: due ? { id: due.id, kind: due.kind, at: due.at, taken: !!due.taken_by } : null,
      owed, jobs: jobs.map(j => ({ id: j.id, receipt: j.receipt, kind: j.kind, state: j.state, worker: j.worker, decision: j.decision, decisionId: j.decision_id, deferUntil: j.defer_until, note: j.note, created: j.created, claimed: j.claimed, attempt: j.attempt, owedReceipt: !!owed && j.receipt === owed })),
      attempt: attempt ? { id: attempt.id, worker: attempt.worker, state: attempt.state, began: attempt.began, ended: attempt.ended, outcome: attempt.outcome } : null,
      sourceAttempt: (() => { const a = this.attemptRow(t.yielded?.attempt ?? t.from.attempt); return a ? { id: a.id, worker: a.worker, state: a.state, began: a.began, ended: a.ended, outcome: a.outcome } : null })(),
      claim: claimed ? { id: claimed.id, worker: claimed.worker, state: claimed.state, began: claimed.began, ended: claimed.ended } : null,
      source: worker(t.from.worker), target: worker(t.to),
      coordination: !!cfg.coordination, awaitingDecision: cfg.coordination && t.phase === 'published' ? this.transfersAwaitingDecision().some(x => x.workspace === workspace && x.workflow === ref.workflow && x.run === ref.run && x.transfer === t.id) : null,
      repairs: this.transferRepairs(uid),
    }
  }

  // ---- transfer repair (ch-0012 p4, docs/runs.md *Repairing a stalled transfer*) -------------------------------
  //
  // The recovery role's guarded request that WFE restore ONE missing effect of a transfer, through the same routines
  // as the normal path, each phase-specific (never a broad advance that could apply a later effect outside the
  // inspected basis). Journal: `transfer_repairs`, created on first use (no store version change, so P3's rollback
  // boundary stays store v14). Receipt `transfer-repair:<incident>:<transfer uid>:<effect>:<phase seq>:g<generation>`.
  private _trepairs = false
  private ensureTransferRepairs() {
    if (this._trepairs) return
    this.db.exec(`CREATE TABLE IF NOT EXISTS transfer_repairs (receipt TEXT PRIMARY KEY, uid TEXT NOT NULL, incident TEXT NOT NULL, effect TEXT NOT NULL, basis TEXT NOT NULL,
      by TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT NOT NULL, state TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT, created TEXT NOT NULL, updated TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS transfer_repairs_uid ON transfer_repairs (uid);`)
    this._trepairs = true
  }
  transferRepairs(uid: string): TransferRepairRow[] {
    this.ensureTransferRepairs()
    return this.all<{ receipt: string; uid: string; incident: string; effect: string; basis: string; by: string; state: TransferRepairRow['state']; outcome: string; detail: string | null; updated: string }>('SELECT * FROM transfer_repairs WHERE uid = ? ORDER BY created', uid)
      .map(r => ({ receipt: r.receipt, uid: r.uid, incident: r.incident, effect: r.effect, basis: JSON.parse(r.basis) as TransferBasis, by: r.by, state: r.state, outcome: r.outcome, detail: (r.detail ?? '').slice(0, 500), at: r.updated }))
  }
  // The one effect the evidence allows now, with what must hold for it, or why none.
  static proposeTransferRepair(rec: RunRecord, f: import('./observe.ts').TransferFacts | null): TransferProposal {
    const none = (why: string, basis: TransferBasis | null = null): TransferProposal => ({ effect: 'none', why, prerequisites: [], basis })
    if (!f) return none('the run has no transfer')
    const basis: TransferBasis = { transfer: f.uid ?? f.id, phase: f.phase, phaseSeq: f.entered?.seq ?? null, generation: f.generation, revision: f.placement.revision }
    if (!f.open) return none(`transfer ${f.id} is ${f.phase}: nothing is owed`, basis)
    if (rec.cancelled) return none('the run is cancelled', basis)
    if (rec.control.hold) return none(`the run is held (${rec.control.hold.kind}${rec.control.hold.cause ? `, ${rec.control.hold.cause.code}` : ''}): ${rec.control.hold.kind === 'stopped' || rec.control.hold.handoff ? 'a person\'s hold stays theirs' : 'ordinary recovery lifts it (agdev core run recover), not a transfer repair'}`, basis)
    if (rec.control.stop) return none('a stop is pending', basis)
    if (rec.control.attempt) return none(`attempt ${rec.control.attempt.id} is open: it moves the transfer itself`, basis)
    if (!f.store) return none(`the executor's store cannot be read: ${f.unavailable.store ?? 'unknown'}`, basis)
    if (f.contradictions.some(c => !c.startsWith('index ') && !c.includes('publication is not recorded'))) return none(`the evidence disagrees (${f.contradictions.join('; ')}): inspect again later`, basis)
    const st = f.store
    const cp = st.checkpoint
    const pre = (...p: string[]) => p
    switch (f.phase) {
      case 'yielded': {
        if (!cp) {
          if (st.sourceAttempt && st.sourceAttempt.state !== 'ended') return none(`the source attempt ${st.sourceAttempt.id} is ${st.sourceAttempt.state}; its end makes the checkpoint`, basis)
          return { effect: 'resubmit-checkpoint', why: `no checkpoint of the source attempt ${f.yielded?.attempt} exists: ${st.source && !st.source.local ? `owe it to ${st.source.id} (its due path publishes from its own copy)` : 'WFE makes and publishes it'}`, prerequisites: pre('the source attempt ended', 'still no checkpoint of it', 'phase still yielded at the same entry'), basis }
        }
        if (cp.verified) return { effect: 'record-publication', why: `checkpoint ${cp.id} is ${cp.state}; the transfer's publication is not recorded`, prerequisites: pre(`checkpoint ${cp.id} still verified`, 'phase still yielded at the same entry'), basis }
        if (cp.state === 'nothing' && cp.error) return none(`checkpoint ${cp.id}: ${cp.error} — only the owner accepts a missing copy (agdev core run transfer-resolve --proceed)`, basis)
        if (cp.mode === 'worker') return none(`checkpoint ${cp.id} (${cp.state}) is published by worker ${st.source?.id ?? '?'} from its own copy; it is owed there already (its due path retries)`, basis)
        return { effect: 'resubmit-checkpoint', why: `checkpoint ${cp.id} is ${cp.state}${cp.error ? ` (${cp.error})` : ''}: WFE publishes it again`, prerequisites: pre(`checkpoint ${cp.id} not verified`, 'phase still yielded at the same entry'), basis }
      }
      case 'published': {
        if (st.coordination) {
          if (!st.index || st.index.phase !== 'published' || st.index.uid !== st.uid) return { effect: 'restore-need', why: `coordination cannot see the transfer (index ${st.index ? `${st.index.phase}, ${st.index.uid}` : 'row missing'}): rewrite the row from the record and ask coordination to look`, prerequisites: pre('phase still published at the same entry'), basis }
          return none('the need is visible to coordination; its decision is coordination\'s (agdev core coordinate view)', basis)
        }
        if (f.placement.constraint && f.placement.constraint.node !== f.target) return none(`the run must be performed on ${f.placement.constraint.node} (${f.placement.constraint.source}): only the owner amends or retargets`, basis)
        return { effect: 'derive-assignment', why: `no coordination here: WFE's automatic assignment to ${f.target} is owed`, prerequisites: pre('phase still published at the same entry', 'placement revision unchanged'), basis }
      }
      case 'assigned': {
        const open = st.jobs.filter(j => j.state === 'queued' || j.state === 'claimed')
        if (open.length) return none(`job ${open.at(-1)!.id} (${open.at(-1)!.receipt}, ${open.at(-1)!.state}) is the continuation; admission and the claim go on`, basis)
        return { effect: 'derive-continuation', why: `assigned to ${f.target} with no open job and no attempt: the continuation ${st.owed} is owed`, prerequisites: pre('no open job', 'no open attempt', 'phase still assigned at the same entry and generation'), basis }
      }
      default: return none(`transfer ${f.id} is ${f.phase}: ${f.next.holder} — ${f.next.text}`, basis)
    }
  }
  // The run's record for an inspection or a repair (one place, read under no lock: the repair's own effects re-read it
  // under the run's lock through runOp and continue).
  protected async transferRecord(ws: Workspace, ref: RunRef): Promise<RunRecord> {
    const rec = (await readRun(await runSpace(ws, ref), ref)).record
    if (!rec) throw new RequestError(409, `run ${runKey(ref)} cannot be read`)
    return rec
  }
  async inspectTransfer(ws: Workspace, ref: RunRef): Promise<TransferInspection> {
    const rec = await this.transferRecord(ws, ref)
    const { transferFacts, creationOf } = await import('./observe.ts')
    const uid = runUid(rec, creationOf(rec))
    const facts = transferFacts(rec, ws.reg.id, ref, this, uid)
    const f = facts.find(x => x.open) ?? facts.at(-1) ?? null
    return { run: uid, ref: runKey(ref), workspace: ws.reg.id, recordSeq: rec.seq, transfer: f, proposal: ExecStore.proposeTransferRepair(rec, f),
      record: { hold: rec.control.hold?.kind ?? null, stop: !!rec.control.stop, cancelled: !!rec.cancelled, attempt: rec.control.attempt?.id ?? null } }
  }
  async repairTransfer(ws: Workspace, ref: RunRef, o: { transfer: string; effect: string; phaseSeq: number; generation: number; revision: string; incident: string; reason: string; actor: { by: string; attempt: string; run: string } }): Promise<TransferRepairResult> {
    if (!o.incident.trim() || !o.reason.trim()) throw new RequestError(400, 'a repair names its incident and its reason', { code: 'repair-shape' })
    if (!(TRANSFER_REPAIR_EFFECTS as readonly string[]).includes(o.effect)) throw new RequestError(400, `effect is one of ${TRANSFER_REPAIR_EFFECTS.join(', ')}`, { code: 'repair-shape' })
    const key = join(this.ctx.area, '.local', 'exec', 'transfer-repair', createHash('sha256').update(o.transfer).digest('hex').slice(0, 24))
    mkdirSync(dirname(key), { recursive: true })
    try { return await withLock(key, () => this.repairTransferLocked(ws, ref, o), { what: `the repair of transfer ${o.transfer}`, timeoutMs: 20_000 }) } catch (e) {
      if (e instanceof LockTimeout) throw new RequestError(409, `another repair of ${o.transfer} runs now; inspect again and repeat with the fresh evidence`, { code: 'repair-busy' })
      throw e
    }
  }
  private async repairTransferLocked(ws: Workspace, ref: RunRef, o: Parameters<ExecStore['repairTransfer']>[2]): Promise<TransferRepairResult> {
    this.ensureTransferRepairs()
    const receipt = `transfer-repair:${o.incident}:${o.transfer}:${o.effect}:${o.phaseSeq}:g${o.generation}`
    const ins = await this.inspectTransfer(ws, ref)
    const prior = this.one<{ state: TransferRepairRow['state']; outcome: string; detail: string | null; effect: string }>('SELECT * FROM transfer_repairs WHERE receipt = ?', receipt)
    if (prior && prior.state !== 'started') return { receipt, effect: prior.effect, outcome: prior.outcome, state: prior.state, written: false, recorded: true, detail: prior.detail ?? '', inspection: ins }
    const refuse = (code: string, why: string): TransferRepairResult => ({ receipt, effect: o.effect, outcome: code, state: 'refused', written: false, recorded: false, detail: why, inspection: ins })
    const f = ins.transfer
    const b = ins.proposal.basis
    if (!f || !b || b.transfer !== o.transfer) return refuse('transfer-changed', `the run's transfer is ${b?.transfer ?? 'none'}, not ${o.transfer}`)
    // A started row whose effect is durably there (a crash after the effect, before the answer) is settled from that proof.
    const proof = (): string | null => {
      const st = f.store
      switch (o.effect) {
        case 'resubmit-checkpoint': return st?.checkpoint && (st.checkpoint.verified || st.checkpoint.mode === 'worker' && st.checkpoint.state === 'pending') ? `checkpoint ${st.checkpoint.id} is ${st.checkpoint.state}` : f.phase !== 'yielded' ? `the transfer is ${f.phase}` : null
        case 'record-publication': return f.phase !== 'yielded' ? `the publication is recorded (${f.phase})` : null
        case 'restore-need': return st?.index?.phase === 'published' && st.index.uid === st.uid ? 'the index shows the published transfer' : f.phase !== 'published' ? `the transfer is ${f.phase}` : null
        case 'derive-assignment': return f.phase !== 'published' ? `the transfer is ${f.phase}` : null
        case 'derive-continuation': { const j = st?.jobs.find(x => x.state === 'queued' || x.state === 'claimed'); return j ? `job ${j.id} (${j.receipt}) is ${j.state}` : f.phase !== 'assigned' || f.generation !== o.generation ? `the transfer is ${f.phase} (generation ${f.generation})` : null }
      }
      return null
    }
    if (prior) {
      const p = proof()
      if (p) { this.run('UPDATE transfer_repairs SET state = \'done\', outcome = ?, detail = coalesce(detail, \'\') || ?, updated = ? WHERE receipt = ?', 'applied', `\nsettled from its durable proof after an interruption: ${p}`, now(), receipt); return { receipt, effect: o.effect, outcome: 'applied', state: 'done', written: false, recorded: true, detail: `settled from its durable proof: ${p}`, inspection: ins } }
    }
    // The target as the caller saw it, or nothing is written.
    if (b.phaseSeq !== o.phaseSeq || b.generation !== o.generation || b.revision !== o.revision) return refuse('stale', `the transfer moved since the evidence you acted on: phase ${b.phase} entered at seq ${b.phaseSeq} (you saw ${o.phaseSeq}), generation ${b.generation} (${o.generation}), placement ${b.revision} (${o.revision}); inspect again`)
    if (ins.proposal.effect === 'none') return refuse('no-repair', ins.proposal.why)
    if (ins.proposal.effect !== o.effect) return refuse('other-effect', `the evidence allows ${ins.proposal.effect} now, not ${o.effect}: ${ins.proposal.why}`)
    const at = now()
    if (!prior) this.run('INSERT INTO transfer_repairs (receipt, uid, incident, effect, basis, by, actor, reason, state, outcome, detail, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'started\', \'started\', ?, ?, ?)',
      receipt, o.transfer, o.incident, o.effect, JSON.stringify(b), o.actor.by, JSON.stringify(o.actor), o.reason.slice(0, 1000), ins.proposal.why.slice(0, 500), at, at)
    const notes: string[] = []
    let state: 'done' | 'refused' = 'done'
    try {
      const rec = await this.transferRecord(ws, ref)
      const t = activeTransfer(rec)!
      const space = () => runSpace(ws, ref)
      switch (o.effect as TransferRepairEffect) {
        case 'resubmit-checkpoint': {
          const cp = this.sourceCheckpoint(ws.reg.id, ref, t)
          const src = this.attemptRow(t.yielded!.attempt)
          if (!cp && src?.state === 'ended') { const c = await this.checkpoint(ws, ref, `after attempt ${src.id}: transfer ${t.id} (repair ${o.incident})`, src.id, src.baseline); notes.push(`checkpoint ${c.id} ${c.mode === 'worker' ? `owed to ${src.worker} (its due path publishes it)` : c.state}`) }
          else if (cp && cp.mode !== 'worker') { const c = await this.publishCheckpoint(cp.id); notes.push(`checkpoint ${c.id} ${c.state}${c.error ? ` (${c.error})` : ''}`) }
          else notes.push('nothing to resubmit (the evidence changed under the lock)')
          break
        }
        case 'record-publication': {
          const cp = this.sourceCheckpoint(ws.reg.id, ref, t)!
          const src = this.attemptRow(t.yielded!.attempt)
          const r2 = (await runOp(await space(), ref, { op: 'transfer.publish', transfer: t.id, checkpoint: cp.id, state: cp.state === 'published' ? 'published' : 'nothing', ...(cp.mode === 'worker' ? { note: `published by ${src?.worker ?? 'the source worker'} and aligned on the coordinator` } : {}), receipt: `transfer-publish:${t.id}:${cp.id}` } as never, { by: this.executor, via: 'exec' })).record
          this.transferEvent(ws.reg.id, ref, r2, activeTransfer(r2)!, `source copy verified (checkpoint ${cp.id}, ${cp.state}; repair ${o.incident})`)
          notes.push(`transfer ${t.id}: publication recorded (checkpoint ${cp.id})`)
          break
        }
        case 'restore-need': {
          this.indexTransfers(ws.reg.id, ref, rec)
          this.event('reconsider', { workspace: ws.reg.id, workflow: ref.workflow, run: ref.run, worker: t.to, detail: `transfer ${t.id} (${o.transfer}) of ${t.node} to ${t.to} is published and awaits a decision (repair ${o.incident})`.slice(0, 500) })
          await this.ensureCoordination().catch(() => null)
          notes.push(`index rewritten from the record; coordination asked to look (reconsider event)`)
          break
        }
        case 'derive-assignment': {
          const r2 = (await runOp(await space(), ref, { op: 'run.assign', node: t.to, reason: `transfer ${t.id}: ${t.reason} (automatic: this area has no coordination; repair ${o.incident})`, receipt: `transfer-assign:${t.id}` } as never, { by: this.executor, via: 'transfer' })).record
          notes.push(...this.replaced(ws.reg.id, ref, this.stampOf(r2), `transfer ${t.id} moved it to ${t.to}`))
          this.indexTransfers(ws.reg.id, ref, r2)
          notes.push(`transfer ${t.id}: assigned to ${t.to}`)
          break
        }
        case 'derive-continuation': {
          const c = await this.continue(await space(), ref)
          notes.push(c.job ? `job ${c.job.id} (${c.job.receipt}, ${c.job.state}) for ${t.to}` : `no job queued: ${c.why}`)
          if (!c.job) state = 'refused'
          break
        }
      }
    } catch (e) { notes.push(`the ${o.effect} failed: ${(e as Error).message.slice(0, 300)}`); state = 'refused' }
    const after = await this.inspectTransfer(ws, ref)
    const outcome = state === 'refused' ? 'not-applied' : 'applied'
    this.run('UPDATE transfer_repairs SET state = ?, outcome = ?, detail = ?, updated = ? WHERE receipt = ?', state, outcome, [ins.proposal.why, ...notes].join('\n').slice(0, 2000), now(), receipt)
    return { receipt, effect: o.effect, outcome, state, written: true, recorded: true, detail: [ins.proposal.why, ...notes].join('\n'), inspection: after }
  }
  // What the coordination view shows of open transfers (from the index, refreshed by reconcile).
  openTransfers(): TransferRow[] { return this.all<TransferRow>(`SELECT * FROM transfers WHERE phase NOT IN (${TRANSFER_CLOSED_SQL}) ORDER BY since`) }
  // A transfer that needs coordination's decision: published, and no decision about the run since it was published
  // that still stands (a deferral not due yet, a refusal). An unavailable target does not make it ask again: the
  // decision's reconsideration (until, on worker-available) does.
  // ch-0012 p4: only a disposition of this transfer counts — a deferral of the run (indefinite: until a later decision;
  // with `until` or `on`: until it is due), or an assignment, start or refusal naming its target (the index may lag the
  // record by a reconcile). A standing start on the source, a no-op assignment to where the run already is, or a note
  // never suppresses a still-published transfer. A deferral's named event is read from the durable event log, taken
  // or not: a turn that consumed the event without deciding, or a restart, does not make the need disappear.
  transfersAwaitingDecision(): TransferRow[] {
    const t = now()
    return this.all<TransferRow>('SELECT * FROM transfers WHERE phase = \'published\' ORDER BY since').filter(x => {
      const d = this.one<DecisionRow>('SELECT * FROM decisions WHERE workspace = ? AND workflow = ? AND run = ? AND state = \'applied\' AND at >= ? AND (action = \'defer\' OR (action IN (\'refuse\', \'assign\', \'start\') AND worker = ?)) ORDER BY id DESC LIMIT 1', x.workspace, x.workflow, x.run, x.since, x.target)
      if (!d) return true
      if (d.action !== 'defer') return false
      const rc = d.reconsider ? JSON.parse(d.reconsider) as Reconsider : {}
      if (rc.until && rc.until <= t) return true
      return !!rc.on?.length && !!this.one(`SELECT 1 FROM coordination_events WHERE at > ? AND kind IN (${rc.on.map(() => '?').join(', ')}) LIMIT 1`, d.at, ...rc.on)
    })
  }

  // project_migration p7: every run of this area that an execution host
  // performs and that is not finished gets its node recorded (run.assign,
  // via migration), so no live or held run depends on the area's default.
  // Completed and cancelled runs stay as recorded and are read as the
  // default's. A dry run lists what would be assigned.
  async migrateNodes(o: { dryRun?: boolean; by: string }): Promise<string[]> {
    const notes: string[] = []
    const local = this.localWorker
    for (const w of (await loadRegistry(this.ctx.registryFile)).workspaces) {
      if (!(await available(w))) continue
      const ws = new Workspace(w)
      for (const s of await listRuns(ws)) {
        if (s.problem || s.executorHost !== this.executor) continue
        const ref = { workflow: s.workflow, run: s.run }
        const space = await runSpace(ws, ref).catch(() => null)
        const rec = space ? (await readRun(space, ref)).record : undefined
        if (!rec || rec.executor.node || rec.cancelled || rec.execution.state === 'completed') continue
        if (rec.control.attempt) { notes.push(`${w.id} ${s.ref}: attempt ${rec.control.attempt.id} is open; assign it after it ends`); continue }
        if (!o.dryRun) await runOp(space!, ref, { op: 'run.assign', node: local, reason: 'project_migration p7: every unfinished run was performed by the local worker; recorded explicitly' } as never, { by: o.by, via: 'migration' })
        notes.push(`${w.id} ${s.ref}: ${o.dryRun ? 'would be assigned' : 'assigned'} to ${local} (${rec.execution.state}${rec.control.hold ? `, held ${rec.control.hold.kind}` : ''})`)
      }
    }
    return notes
  }

  // A recovering agent continues an interrupted or unknown hold (observer
  // p3, docs/observation.md *agdev core run recover*). Not a person's resume: the
  // record names the incident, the attempt whose end held the run and the
  // recovering agent's own run and attempt. Refused while any process of the
  // run lives here (one writer per copy), beyond the budget since the last
  // person-originated control, and on a person's hold (the reducer).
  async recover(ws: Workspace, ref: RunRef, o: { incident: string; attempt: string; reason: string; by?: string; recoveryAttempt?: string; expectSeq?: number; via: string }): Promise<{ record: RunRecord; job: JobRow | null; duplicate: boolean }> {
    const space = await runSpace(ws, ref)
    const rec = (await readRun(space, ref)).record
    if (!rec) throw new RequestError(409, `run ${runKey(ref)} cannot be read`)
    // Who recovers: inside an attempt of another run, that run's agent.
    let by = o.by?.trim() || ''
    let agent: RecoveryAgent | undefined
    if (o.recoveryAttempt) {
      const own = this.attemptRow(o.recoveryAttempt)
      if (!own || own.state === 'ended') throw new RequestError(409, `attempt ${o.recoveryAttempt} is not an open attempt on this host; a recovery is recorded by the recovering run's open attempt, or with --by outside one`, { code: 'recover-actor' })
      if (own.workspace === ws.reg.id && own.workflow === ref.workflow && own.run === ref.run) throw new RequestError(409, `attempt ${own.id} belongs to run ${runKey(ref)} itself; a run does not recover its own hold`, { code: 'recover-actor' })
      const ownWs = await this.workspace(own.workspace)
      const ownRec = (await readRun(ownWs, { workflow: own.workflow, run: own.run })).record
      if (!ownRec) throw new RequestError(409, `the recovering run ${own.workflow}/${own.run} cannot be read`, { code: 'recover-actor' })
      if (by && by !== ownRec.executor.name) throw new RequestError(409, `this process is attempt ${own.id} of ${ownRec.executor.name}; it records as ${ownRec.executor.name}, not as ${by}`, { code: 'recover-actor' })
      by = ownRec.executor.name
      agent = { workspace: own.workspace, workflow: own.workflow, run: own.run, attempt: own.id }
    }
    if (!by) throw new RequestError(400, 'who recovers? Pass --by <name>, or run it from the recovering run\'s attempt (WFE_ATTEMPT)', { code: 'recover-actor' })
    const receipt = `recover:${o.incident}:${o.attempt}`
    if (rec.history.some(h => h.receipt === receipt)) return { record: rec, job: this.one<JobRow>('SELECT * FROM jobs WHERE receipt = ?', `recover:${ws.reg.id}/${runKey(ref)}/${o.incident}/${o.attempt}`) ?? null, duplicate: true }
    // One writer per copy: no attempt of this run may be open or alive here.
    for (const a of this.all<AttemptRow>('SELECT * FROM attempts WHERE workspace = ? AND workflow = ? AND run = ?', ws.reg.id, ref.workflow, ref.run)) {
      if (a.state !== 'ended') throw new RequestError(409, `attempt ${a.id} of run ${runKey(ref)} is ${a.state}; a recovery waits until it has ended`, { code: 'recover-process-alive' })
      if (this.localPid(a) && a.pid && alive(a.pid)) throw new RequestError(409, `process ${a.pid} of attempt ${a.id} still lives; the run's copy has one writer at a time`, { code: 'recover-process-alive' })
    }
    // An unowned continuation (no hold): only when nothing is queued for it.
    if (!rec.control.hold) {
      const job = this.one<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? AND state IN (\'queued\', \'claimed\')', ws.reg.id, ref.workflow, ref.run)
      if (job) throw new RequestError(409, `run ${runKey(ref)} is not held and job ${job.id} (${job.kind}) is ${job.state}: its continuation is owned`, { code: 'recover-owned' })
    }
    const r = await runOp(space, ref, { op: 'run.recover', incident: o.incident, attempt: o.attempt, reason: o.reason, ...(agent ? { agent } : {}), receipt } as never, { by, via: o.via, expectSeq: o.expectSeq })
    const job = hostOf(r.record.executor) === this.executor ? this.enqueue(ws.reg.id, ref, 'resume', `recover:${ws.reg.id}/${runKey(ref)}/${o.incident}/${o.attempt}`, `recover: incident ${o.incident} (${o.reason})`, this.nodeOf(r.record), this.stampOf(r.record)) : null
    return { record: r.record, job, duplicate: !!r.duplicate }
  }

  // Cancellation is final; what the run serves is stopped through this path
  // of its own (p7), whatever successors the graph has. A failed stop is
  // recorded (stop-failed) beside the cancellation and retried with
  // `agdev core present stop <run> --all`.
  async cancel(ws: Workspace, ref: RunRef, by: string, reason: string, via: string, meta: ControlMeta = {}): Promise<{ record: RunRecord; cleanup: { presentation: string; ok: boolean; detail: string }[] }> {
    const r = await runOp(ws, ref, { op: 'run.cancel', reason, ...controlMeta(meta) }, { by, via })
    this.run('UPDATE attempts SET stop_requested = ? WHERE workspace = ? AND workflow = ? AND run = ? AND state != \'ended\'', now(), ws.reg.id, ref.workflow, ref.run)
    this.run('UPDATE jobs SET state = \'dropped\', note = \'cancelled\' WHERE workspace = ? AND workflow = ? AND run = ? AND state = \'queued\'', ws.reg.id, ref.workflow, ref.run)
    let cleanup: { presentation: string; ok: boolean; detail: string }[] = []
    if (r.record.presentations) {
      const { Presenter } = await import('./present.ts')
      const pr = new Presenter({ registryFile: this.ctx.registryFile, area: this.ctx.area, by })
      try { cleanup = await pr.stop(ws, ref, 'all', { by, waitMs: 20_000 }) } catch (e) { cleanup = [{ presentation: '*', ok: false, detail: (e as Error).message }] } finally { pr.close() }
    }
    // What its human reviews started (p17) is stopped through the owning runs.
    for (const v of Object.values(r.record.reviews ?? {}).filter(hostOwes)) {
      const after = await this.reviews.cleanup(ws, ref, v.id).catch(e => { cleanup.push({ presentation: `${v.id}`, ok: false, detail: (e as Error).message }); return null })
      if (after) cleanup.push({ presentation: `review ${v.id}`, ok: after.cleanup?.state === 'done', detail: after.cleanup?.results.map(c => `${c.instance}: ${c.status} (${c.detail})`).join('; ') || 'nothing to stop' })
    }
    return { record: (await readRun(ws, ref)).record ?? r.record, cleanup }
  }

  // Whether any job is queued, of any worker or lane (idle_cost_watch p3): a remote worker's executor asks
  // this before it starts a claim. Only `false` proves that a claim would find nothing; a queued job of another
  // worker still answers `true` (the claim decides, and may correct the job's worker from its run record).
  anyQueued(): boolean { return !!this.one<{ x: number }>('SELECT 1 AS x FROM jobs WHERE state = \'queued\' LIMIT 1') }

  // Attempts whose process should be terminated now (stop or cancel requested).
  // `worker` (p7): only the attempts that worker owns; it alone stops them.
  stopsDue(worker?: string): AttemptRow[] {
    const all = this.all<AttemptRow>('SELECT * FROM attempts WHERE state != \'ended\' AND stop_requested IS NOT NULL')
    return worker ? all.filter(a => (a.worker ?? this.localWorker) === worker) : all
  }

  // ---- publication ------------------------------------------------------------------------

  // The end of an attempt on a remote worker (p7) is published by that
  // worker from its own copy (mode `worker`): the row waits for its report
  // (workerCheckpoint). Every other checkpoint is the coordinator's.
  async checkpoint(ws: Workspace, ref: RunRef, kind: string, attempt: string | null, base: string | null): Promise<CheckpointRow> {
    const by = attempt ? this.attemptRow(attempt)?.worker : null
    if (attempt && this.isRemote(by)) {
      const id = Number(this.run('INSERT INTO checkpoints (workspace, workflow, run, kind, attempt, state, created, updated, steps, baseline, mode) VALUES (?, ?, ?, ?, ?, \'pending\', ?, ?, \'[]\', NULL, \'worker\')', ws.reg.id, ref.workflow, ref.run, kind, attempt, now(), now()).lastInsertRowid)
      return this.one<CheckpointRow>('SELECT * FROM checkpoints WHERE id = ?', id)!
    }
    // A later record of a run whose tree is missing (a rejection, a late review)
    // has nothing to commit: the durable record holds it.
    if ((await runSpace(ws, ref)).copyOf?.treeless) {
      const id = Number(this.run('INSERT INTO checkpoints (workspace, workflow, run, kind, attempt, state, created, updated, steps, baseline, mode) VALUES (?, ?, ?, ?, ?, \'nothing\', ?, ?, \'[]\', NULL, \'run-copy\')', ws.reg.id, ref.workflow, ref.run, kind, attempt, now(), now()).lastInsertRowid)
      return this.one<CheckpointRow>('SELECT * FROM checkpoints WHERE id = ?', id)!
    }
    const mode = (await treeSpace(ws, ref)).copyOf ? 'run-copy' : null
    const id = Number(this.run('INSERT INTO checkpoints (workspace, workflow, run, kind, attempt, state, created, updated, steps, baseline, mode) VALUES (?, ?, ?, ?, ?, \'pending\', ?, ?, \'[]\', ?, ?)', ws.reg.id, ref.workflow, ref.run, kind, attempt, now(), now(), base, mode).lastInsertRowid)
    return this.publishCheckpoint(id)
  }

  // Publishes (or retries) one checkpoint. Finished steps are not repeated.
  // A run with its own copy (p9) publishes to its run branches and waits
  // only for its own attempt; other runs work in other copies. A run kept in
  // the project workspace waits for every attempt there, as before.
  // Publications of one run take turns (another try, a decision's checkpoint).
  async publishCheckpoint(id: number): Promise<CheckpointRow> {
    const cp = this.one<CheckpointRow>('SELECT * FROM checkpoints WHERE id = ?', id)
    if (!cp) throw new RequestError(404, `no checkpoint ${id}`)
    if (cp.state === 'published' || cp.state === 'nothing') return cp
    if (cp.mode === 'worker') throw new RequestError(409, `checkpoint ${id} is published by worker ${this.attemptRow(cp.attempt ?? '')?.worker ?? '?'} from its own copy, which holds the work; that worker retries it`, { code: 'checkpoint-worker' })
    const ws = await this.workspace(cp.workspace)
    const ref = { workflow: cp.workflow, run: cp.run }
    // The record copy holds a remote worker's work only once the worker's
    // own checkpoint is published and aligned (p7).
    const owed = this.workerCheckpointOwed(cp.workspace, ref)
    if (owed) throw new RequestError(409, `run ${runKey(ref)} waits for worker ${this.attemptRow(owed.attempt ?? '')?.worker ?? '?'} to publish checkpoint ${owed.id} (${owed.state}${owed.error ? `: ${owed.error}` : ''}); the coordinator publishes after it`, { code: 'checkpoint-worker' })
    // The checkpoint's own mode decides (p9): one made before the run moved
    // to its copy still publishes the project workspace's branches.
    const space = cp.mode === 'run-copy' ? await treeSpace(ws, ref) : ws.shared
    const live = space.copyOf
      ? this.one<AttemptRow>('SELECT * FROM attempts WHERE workspace = ? AND workflow = ? AND run = ? AND state != \'ended\'', cp.workspace, cp.workflow, cp.run)
      : this.one<AttemptRow>('SELECT * FROM attempts WHERE workspace = ? AND state != \'ended\'', cp.workspace)
    if (live) throw new RequestError(409, `attempt ${live.id} is executing ${space.copyOf ? `run ${runKey(ref)}` : `in ${cp.workspace}`}; publication waits until it has ended`)
    return withLock(join(space.root, '.git', 'wfe-publication'), async () => {
      const fresh = this.one<CheckpointRow>('SELECT * FROM checkpoints WHERE id = ?', id)!
      if (fresh.state === 'published' || fresh.state === 'nothing') return fresh
      const env = this.ctx.gitea ? await this.ctx.gitea.gitEnv() : {}
      const message = `${runKey(ref)}: ${fresh.kind}`
      const previous = JSON.parse(fresh.steps) as RepoStep[]
      let result
      try {
        if (space.copyOf) {
          const copy = await readCopy(ws, ref)
          const targets = Object.fromEntries((copy?.manifest?.repositories ?? []).filter(r => r.initialized && r.branch).map(r => [r.path, r.branch!]))
          const record = join(space.root, runDir(ref), RUN_FILE)
          // controllable_run p1: a run that commits nothing of its record pushes no branch for nothing.
          const quiet = space.copyOf.recordRoot && await recordModeAt(join(space.copyOf.recordRoot, runDir(ref))) === 'none'
          const unpushed = quiet ? Object.fromEntries((copy?.manifest?.repositories ?? []).filter(r => r.initialized && r.branch).map(r => [r.path, r.base])) : {}
          result = await publishRun(space, message, previous, env, targets, f => withLock(record, f, { what: `run ${runKey(ref)}` }), unpushed)
        } else {
          const info = await ws.devdocs()
          const dir = runDir(ref)
          const own: Record<string, string> = info.owner === 'devdocs' ? { devdocs: dir.slice('devdocs/'.length) } : { '.': dir }
          result = await publish(ws, fresh.baseline ? JSON.parse(fresh.baseline) as Baseline : {}, message, previous, env, own)
        }
      } catch (e) {
        result = { state: 'failed' as const, steps: previous, error: (e as Error).message }
      }
      this.run('UPDATE checkpoints SET state = ?, steps = ?, error = ?, updated = ? WHERE id = ?', result.state, JSON.stringify(result.steps), result.error ?? null, now(), id)
      return this.one<CheckpointRow>('SELECT * FROM checkpoints WHERE id = ?', id)!
    }, { what: `publication of run ${runKey(ref)}`, timeoutMs: 600_000 })
  }

  // A remote worker's checkpoint of this run that is not published yet (p7).
  workerCheckpointOwed(workspace: string, ref: RunRef): CheckpointRow | undefined {
    return this.one<CheckpointRow>('SELECT * FROM checkpoints WHERE workspace = ? AND workflow = ? AND run = ? AND mode = \'worker\' AND state NOT IN (\'published\', \'nothing\') ORDER BY id LIMIT 1', workspace, ref.workflow, ref.run)
  }

  // A remote worker's report of the checkpoint it published from its copy
  // (p7): its steps, as publishRun gives them. Once published, the record
  // copy is aligned with the pushed commits (alignRecordCopy) so the
  // coordinator's views, later checkpoints and integration build on them.
  // A repeated report of a settled checkpoint answers the row.
  async workerCheckpoint(id: number, worker: string, result: { state: CheckpointRow['state']; steps: RepoStep[]; error?: string }): Promise<CheckpointRow> {
    const cp = this.one<CheckpointRow>('SELECT * FROM checkpoints WHERE id = ?', id)
    if (!cp) throw new RequestError(404, `no checkpoint ${id}`)
    if (cp.mode !== 'worker') throw new RequestError(409, `checkpoint ${id} is the coordinator's`, { code: 'checkpoint-foreign' })
    this.fence(cp.attempt ?? '', worker)
    if (cp.state === 'published' || cp.state === 'nothing') return cp
    if (!['published', 'nothing', 'attention', 'failed'].includes(result.state) || !Array.isArray(result.steps)) throw new RequestError(400, 'state is published, nothing, attention or failed, with the steps')
    let state = result.state, error = result.error ?? null
    if (state === 'published' || state === 'nothing') {
      const ws = await this.workspace(cp.workspace)
      const ref = { workflow: cp.workflow, run: cp.run }
      const env = this.ctx.gitea ? await this.ctx.gitea.gitEnv() : {}
      const aligned = await alignRecordCopy(ws, ref, result.steps, env).catch(e => (e as Error).message)
      if (typeof aligned === 'string') { state = 'attention'; error = `published by ${worker}, but the coordinator's record copy could not follow: ${aligned}` }
    }
    this.run('UPDATE checkpoints SET state = ?, steps = ?, error = ?, updated = ? WHERE id = ?', state, JSON.stringify(result.steps), error, now(), id)
    // ch-0012 p3: a remote source's publication of a transfer, reported and aligned: the transfer goes on.
    if (state === 'published' || state === 'nothing') {
      const ws = await this.workspace(cp.workspace).catch(() => null)
      const ref = { workflow: cp.workflow, run: cp.run }
      const rec = ws ? (await readRun(ws, ref).catch(() => ({ record: undefined }))).record : undefined
      const t = rec ? activeTransfer(rec) : null
      if (ws && t && t.phase === 'yielded' && t.yielded?.attempt === cp.attempt) for (const n of await this.advanceTransfer(ws, ref).catch(e => [`transfer ${t.id}: ${(e as Error).message}`])) console.error(`[wfe] ${runKey(ref)}: ${n}`)
    }
    return this.one<CheckpointRow>('SELECT * FROM checkpoints WHERE id = ?', id)!
  }

  // What a remote worker owes or holds (p7): its open attempts (it alone
  // judges their processes) and its checkpoints still to publish.
  workerDue(worker: string): { attempts: AttemptRow[]; checkpoints: CheckpointRow[] } {
    const attempts = this.all<AttemptRow>('SELECT * FROM attempts WHERE state != \'ended\' AND worker = ?', worker).map(a => ({ ...a, response: null }))
    const checkpoints = this.all<CheckpointRow>('SELECT c.* FROM checkpoints c JOIN attempts a ON a.id = c.attempt WHERE c.mode = \'worker\' AND c.state NOT IN (\'published\', \'nothing\') AND a.worker = ? ORDER BY c.id', worker)
    return { attempts, checkpoints }
  }

  // The result decision is a checkpoint of its own (only run.json changes).
  async afterDecision(ws: Workspace, ref: RunRef, decision: string): Promise<CheckpointRow> {
    const space = await runSpace(ws, ref)
    const cp = await this.checkpoint(ws.shared, ref, `result ${decision}`, null, space.copyOf ? null : JSON.stringify(await baseline(ws.shared)))
    // An acceptance queues its integration (p9); it is carried out once the
    // run is completed and saved (integrateDue).
    if (decision === 'accepted' && space.copyOf) await this.queueIntegration(ws, ref, this.executor).catch(() => null)
    return cp
  }

  // ---- integration (p9, docs/integration.md) ------------------------------------------

  integrations(workspace: string, ref: RunRef): IntegrationRow[] {
    return this.all<IntegrationRow>('SELECT * FROM integrations WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY id', workspace, ref.workflow, ref.run)
  }

  // Why the run's latest decision cannot be integrated now, or null: the
  // acceptance, the run's own copy and storage, the revision it binds to,
  // a completed execution and no open attempt.
  private async integrable(ws: Workspace, ref: RunRef): Promise<{ space: Workspace; record: RunRecord; decision: number } | { refused: string; wait?: boolean; superseded?: boolean }> {
    const space = await runSpace(ws, ref)
    if (space.copyOf?.copyless) return { refused: `run ${runKey(ref)} has no working copy by declaration (execution.copy: none); there is nothing to integrate` }
    if (space.copyOf?.treeless) return { refused: `run ${runKey(ref)}: its working copy is missing; nothing can be integrated from it` }
    const record = (await readRun(space, ref)).record
    if (!record) return { refused: `run ${runKey(ref)} cannot be read` }
    if (record.cancelled || record.control.hold?.kind === 'stopped' || record.control.stop) return { refused: `run ${runKey(ref)} was explicitly stopped or cancelled; resume it before integration` }
    if (!space.copyOf || !record.storage) return { refused: `run ${runKey(ref)} has no working copy of its own; what it published is already on the project's branches` }
    if (record.control.attempt) return { refused: `attempt ${record.control.attempt.id} is executing run ${runKey(ref)}; integration waits until it has ended and its work is saved`, wait: true }
    const owed = this.workerCheckpointOwed(ws.reg.id, ref)
    if (owed) return { refused: `run ${runKey(ref)} waits for its worker to publish checkpoint ${owed.id} (${owed.state}); integration builds on it`, wait: true }
    return { space, record, decision: record.seq }
  }

  // The workflows this integration added or changed, validated at the revision
  // that reached the default branch (improve_wfrun p2). A failure of the check is
  // reported as its own state; it never affects the integration.
  private async integratedDefinitions(ws: Workspace, space: Workspace, project: string, repositories: { path: string; observed: string; result: string; method: string }[]): Promise<DefinitionCheck | null> {
    const { changedDefinitions, checkDefinitions } = await import('./definitionCheck.ts')
    const root = repositories.find(r => r.path === '.')
    const owner = (await space.devdocs().catch(() => null))?.owner === 'devdocs' ? 'devdocs' : '.'
    const step = repositories.find(r => r.path === owner)
    if (!root || !step || step.method === 'already') return null
    try {
      const changed = await changedDefinitions(owner === '.' ? space.root : join(space.root, owner), owner === '.' ? 'devdocs/workflows' : 'workflows', step.observed, step.result)
      if (!changed.some(c => c.status !== 'D')) return null
      if (this.ctx.gitea) await (await import('./access.ts')).invalidate(this.accessContext(), project).catch(() => [])
      return await checkDefinitions(this.ctx.gitea ? this.accessContext() : null, ws.reg, root.result, changed)
    } catch (e) {
      return { revision: root.result, state: 'incomplete', detail: (e as Error).message, findings: [] }
    }
  }

  // ---- a run's deletion (fixes/longtask_board p3, docs/storage.md *Lifetime*) ---------------

  // What in this store still needs the run's tree.
  storageBlockers(workspace: string, ref: RunRef): string[] {
    const where = [workspace, ref.workflow, ref.run]
    const out: string[] = []
    for (const a of this.all<AttemptRow>('SELECT * FROM attempts WHERE workspace = ? AND workflow = ? AND run = ? AND state != \'ended\'', ...where)) out.push(`attempt ${a.id} is ${a.state}`)
    for (const j of this.all<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? AND state IN (\'queued\', \'claimed\')', ...where)) out.push(`job ${j.id} (${j.kind}) is ${j.state}: a continuation is queued`)
    for (const c of this.all<CheckpointRow>('SELECT * FROM checkpoints WHERE workspace = ? AND workflow = ? AND run = ? AND state NOT IN (\'published\', \'nothing\')', ...where)) out.push(`checkpoint ${c.id} (${c.kind}) is ${c.state}: the run is not fully saved`)
    for (const i of this.all<IntegrationRow>('SELECT * FROM integrations WHERE workspace = ? AND workflow = ? AND run = ? AND state NOT IN (\'integrated\', \'superseded\', \'refused\')', ...where)) out.push(`integration ${i.id} is ${i.state}`)
    return out
  }

  // The remote workers that may hold a copy of the run: every worker an attempt
  // ran on, and the one the record names.
  remoteHostsOf(workspace: string, ref: RunRef, record: RunRecord): string[] {
    const cfg = this.workers()
    const hosts = new Set(this.all<{ worker: string | null }>('SELECT DISTINCT worker FROM attempts WHERE workspace = ? AND workflow = ? AND run = ?', workspace, ref.workflow, ref.run).map(a => a.worker ?? cfg.default))
    hosts.add(this.nodeOf(record))
    return [...hosts].filter(h => cfg.workers[h] && !isLocalNode(cfg, h)).sort()
  }

  // A task for a worker's own copy; a file per run, picked up on its heartbeat.
  private storageTaskDir(worker: string) { return join(this.ctx.area, '.local', 'exec', 'storage-tasks', worker) }
  async storageTask(worker: string, t: StorageTask): Promise<void> {
    const dir = this.storageTaskDir(worker)
    await mkdir(dir, { recursive: true })
    await atomicWrite(join(dir, `${t.workspace}__${t.workflow}__${t.run}.json`), `${JSON.stringify(t)}\n`)
  }
  async storageTasks(worker: string): Promise<StorageTask[]> {
    const dir = this.storageTaskDir(worker)
    const out: StorageTask[] = []
    for (const f of await readdir(dir).catch(() => [] as string[])) if (f.endsWith('.json')) out.push(JSON.parse(await readFile(join(dir, f), 'utf8')))
    return out
  }
  async storageTaskDone(worker: string, t: Pick<StorageTask, 'workspace' | 'workflow' | 'run'>): Promise<void> {
    await rm(join(this.storageTaskDir(worker), `${t.workspace}__${t.workflow}__${t.run}.json`), { force: true })
  }

  // The guarded bindings (project_migration p4) of the definition the run
  // follows now: its latest adjusted revision, else its frozen root.
  private async guards(space: Workspace, ref: RunRef, record: RunRecord): Promise<Guard[]> {
    const { bundle } = await readRun(space, ref)
    const w = bundle.revisions?.at(-1)?.workflow ?? bundle.entries[record.definition.root]?.workflow
    return w && record.storage ? guardsFor(w.repositories, record.storage) : []
  }

  // Queues the integration of the latest accepted decision (once per decision).
  async queueIntegration(ws: Workspace, ref: RunRef, by: string): Promise<IntegrationRow> {
    const space = await runSpace(ws, ref)
    const record = (await readRun(space, ref)).record
    if (!record) throw new RequestError(409, `run ${runKey(ref)} cannot be read`)
    const decision = record.seq
    return this.tx(() => {
      const have = this.one<IntegrationRow>('SELECT * FROM integrations WHERE workspace = ? AND workflow = ? AND run = ? AND state NOT IN (\'integrated\', \'superseded\', \'refused\') ORDER BY id DESC LIMIT 1', ws.reg.id, ref.workflow, ref.run)
      if (have) return have
      const id = Number(this.run('INSERT INTO integrations (workspace, workflow, run, decision, state, created, updated, steps, requested_by) VALUES (?, ?, ?, ?, \'queued\', ?, ?, \'[]\', ?)', ws.reg.id, ref.workflow, ref.run, decision, now(), now(), by).lastInsertRowid)
      return this.one<IntegrationRow>('SELECT * FROM integrations WHERE id = ?', id)!
    })
  }

  // Integrates the run's accepted result now, or shows the plan (dryRun:
  // the combined commits are made locally and nothing is pushed or
  // recorded). The copy is saved first when it holds unsaved records; the
  // binding to the accepted revision decides whether anything else changed.
  async integrateRun(ws: Workspace, ref: RunRef, o: { by: string; via: string; dryRun?: boolean; integration?: number }): Promise<{ state: IntegrationRow['state']; steps: IntegrationStep[]; error?: string; row: IntegrationRow | null }> {
    const ok = await this.integrable(ws, ref)
    if ('refused' in ok) throw new RequestError(409, ok.refused)
    const { space } = ok
    const copy = await readCopy(ws, ref)
    const env = this.ctx.gitea ? await this.ctx.gitea.gitEnv() : {}
    const lockDir = join(this.ctx.area, '.local', 'exec', 'integration-locks')
    const guards = await this.guards(space, ref, ok.record)
    // update_from_parent p1: a followed copy's main is integrated at its home.
    const sctx = { registryFile: this.ctx.registryFile, area: this.ctx.area, gitea: this.ctx.gitea }
    const home = async (url: string, target: string) => (await import('./summon.ts')).homeRoute(sctx, url, target)
    if (o.dryRun) {
      const r = await integrate({ space, ref, project: ok.record.project, storage: ok.record.storage!, accepted: [], previous: [], env, lockDir, dryRun: true, guards, home, save: () => {} })
      return { state: r.state, steps: r.steps, error: r.error, row: null }
    }
    // The final checkpoint: everything in the copy saved on its branches.
    const cp = await this.checkpoint(ws.shared, ref, 'before integration', null, null)
    if (cp.state !== 'published' && cp.state !== 'nothing') throw new RequestError(409, `the run's copy could not be saved before integration (checkpoint ${cp.id}: ${cp.state}${cp.error ? `, ${cp.error}` : ''}); retry the publication first`)
    const row = o.integration ? this.one<IntegrationRow>('SELECT * FROM integrations WHERE id = ?', o.integration)! : await this.queueIntegration(ws, ref, o.by)
    if (row.state === 'integrated') return { state: row.state, steps: JSON.parse(row.steps), row }
    return withLock(join(copy!.dir, 'integration'), async () => {
      this.run('UPDATE integrations SET state = \'running\', error = NULL, updated = ? WHERE id = ?', now(), row.id)
      const save = (steps: IntegrationStep[]) => this.run('UPDATE integrations SET steps = ?, updated = ? WHERE id = ?', JSON.stringify(steps), now(), row.id)
      let r
      try {
        r = await integrate({ space, ref, project: ok.record.project, storage: ok.record.storage!, accepted: [], previous: JSON.parse(row.steps) as IntegrationStep[], env, lockDir, guards, home, save })
      } catch (e) {
        r = { state: 'failed' as const, steps: JSON.parse(this.one<IntegrationRow>('SELECT * FROM integrations WHERE id = ?', row.id)!.steps) as IntegrationStep[], error: (e as Error).message }
      }
      if (r.state === 'integrated') {
        const repositories = r.steps.map(s => ({ path: s.repo, target: s.target, observed: s.observed!, candidate: s.candidate!, method: s.method!, result: s.result! }))
        const definitions = await this.integratedDefinitions(ws, space, ok.record.project, repositories)
        try {
          await runOp(space, ref, { op: 'run.integrate', decision: row.decision, repositories, integration: String(row.id), receipt: `integration:${row.id}`, ...(definitions ? { definitions } : {}) }, { by: o.by, via: o.via })
        } catch (e) {
          r = { ...r, state: 'attention' as const, error: `integrated, but the record could not say so: ${(e as Error).message}; retry to record it` }
        }
      }
      // A home that does not answer: the integration stays queued with that reason and is tried again (integrateDue).
      const waiting = (r.state === 'failed' || r.state === 'partial') && !!r.error?.includes(HOME_WAIT)
      this.run('UPDATE integrations SET state = ?, steps = ?, error = ?, updated = ? WHERE id = ?', waiting ? 'queued' : r.state, JSON.stringify(r.steps), r.error ?? null, now(), row.id)
      if (r.state === 'integrated') await this.checkpoint(ws.shared, ref, 'integrated', null, null).catch(() => null) // the record of it, on the run branch
      // What reached Gitea is read on the next discovery, not after a cache
      // window (improve_wfrun p1): a workflow the run added becomes routable.
      if ((r.state === 'integrated' || r.state === 'partial') && this.ctx.gitea) await (await import('./access.ts')).invalidate(this.accessContext(), ok.record.project).catch(() => [])
      return { state: r.state, steps: r.steps, error: r.error, row: this.one<IntegrationRow>('SELECT * FROM integrations WHERE id = ?', row.id)! }
    }, { what: `integration of run ${runKey(ref)}`, timeoutMs: 600_000 })
  }

  // Queued integrations whose run is now completed and saved are carried out
  // (by the executor's periodic reconcile). A failure or a refusal stays on
  // its row for a person or agent; nothing is retried by itself.
  async integrateDue(): Promise<string[]> {
    const notes: string[] = []
    for (const { id } of this.all<{ id: number }>('SELECT id FROM integrations WHERE state = \'queued\' ORDER BY id')) {
      // Each row as it is now: an earlier row's integration may have settled it
      // (project_migration p3/ex1 found a stale list overwrite an integrated row).
      const row = this.one<IntegrationRow>('SELECT * FROM integrations WHERE id = ?', id)
      if (!row || row.state !== 'queued') continue
      // Waiting for a followed copy's home (update_from_parent p1): asked again every two minutes.
      if (row.error?.includes(HOME_WAIT) && Date.now() - Date.parse(row.updated) < 120_000) continue
      const ref = { workflow: row.workflow, run: row.run }
      let ws: Workspace
      try { ws = await this.workspace(row.workspace) } catch (e) { notes.push(`integration ${row.id} (${runKey(ref)}): ${(e as Error).message}`); continue }
      const ok = await this.integrable(ws, ref).catch(e => ({ refused: (e as Error).message, wait: false, superseded: false }))
      if ('refused' in ok) {
        if (!ok.wait) { this.run('UPDATE integrations SET state = ?, error = ?, updated = ? WHERE id = ? AND state = \'queued\'', ok.superseded ? 'superseded' : 'refused', ok.refused, now(), row.id); notes.push(`integration ${row.id} (${runKey(ref)}): ${ok.superseded ? 'superseded' : 'refused'} — ${ok.refused}`) }
        continue
      }
      const r = await this.integrateRun(ws, ref, { by: this.executor, via: 'exec', integration: row.id }).catch(e => ({ state: 'failed', error: (e as Error).message }))
      notes.push(`integration ${row.id} (${runKey(ref)}): ${r.state}${r.error ? ` — ${r.error}` : ''}`)
    }
    return notes
  }

  // ---- recovery -------------------------------------------------------------------------------

  // After a restart of the executor or the service: attempts whose process
  // is gone end as `unknown` (never completed, failed or rerun by
  // themselves); runs a request created but never queued, and answers
  // recorded but never queued, are queued again under their receipts.
  // `holding` (agent_session p1 ex1): attempts whose process the calling
  // executor still owns — e.g. one it spawned but could not register or
  // confirm stopped. They keep the slot whatever their row says. A
  // `launching` row the caller does not hold is stale after two minutes:
  // the executor's launch gate lets a process start work only after
  // `started` registered it, so an unregistered process never worked.
  async reconcile(holding: string[] = []): Promise<string[]> {
    const notes: string[] = []
    for (const a of this.all<AttemptRow>('SELECT * FROM attempts WHERE state != \'ended\'')) {
      if (!this.localPid(a) || holding.includes(a.id)) continue // a remote worker judges its own (p7)
      const stale = a.state === 'launching' ? Date.now() - Date.parse(a.began) > 120_000 : !alive(a.pid)
      if (!stale) continue
      // How it ended, when the executor's launch gate could record it (p7).
      const ended = a.state === 'running' && a.log ? exitFile(`${a.log}.exit`) : null
      const r = await this.finished(a.id, ended ?? { code: null, signal: null, lost: true }).catch(e => ({ outcome: `not recorded: ${(e as Error).message}` }))
      notes.push(`attempt ${a.id} (${a.workflow}/${a.run}): process gone; recorded ${r.outcome}`)
    }
    const reg = await loadRegistry(this.ctx.registryFile)
    // ch-0012 p4: runs the index still lists as transferring (a record that no longer names its transfer retires it).
    const indexed = new Set(this.openTransfers().map(x => `${x.workspace}\0${x.workflow}\0${x.run}`))
    for (const w of reg.workspaces) {
      if (!(await available(w))) continue
      const ws = new Workspace(w)
      for (const s of await listRuns(ws)) {
        if (s.problem) continue
        const ref = { workflow: s.workflow, run: s.run }
        let rec = (await readRun(ws, ref)).record
        // Human review rounds whose start or cleanup is owed (p17): WFE's
        // host work, whatever the run's executor or hold. What it changed is
        // read again before anything is scheduled from it (p17 ex1).
        if (rec && Object.values(rec.reviews ?? {}).some(hostOwes)) {
          notes.push(...await this.reviews.reconcileRun(ws, rec).catch(e => [`${w.id} ${s.ref}: reviews: ${(e as Error).message}`]))
          rec = (await readRun(ws, ref)).record
        }
        if (s.executorHost !== this.executor) continue
        // ch-0012 p3: an open transfer is advanced from its last durable fact (publication, policy, continuation),
        // whether or not the run is held; the index is rewritten from the record.
        if (rec?.transfers) {
          if (activeTransfer(rec) && !rec.control.attempt) for (const n of await this.advanceTransfer(ws, ref).catch(e => [`${(e as Error).message}`])) notes.push(`${w.id} ${s.ref}: ${n}`)
          else this.indexTransfers(w.id, ref, rec)
          rec = (await readRun(ws, ref)).record
        } else if (rec && indexed.has(`${w.id}\0${s.workflow}\0${s.run}`)) this.indexTransfers(w.id, ref, rec)
        if (!rec || rec.cancelled || rec.control.hold || rec.control.attempt) continue
        const jobs = this.all<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ?', w.id, s.workflow, s.run)
        // Whatever the record owes whose job was lost or never queued (chat_stall p1).
        const c = await this.continue(ws, ref)
        if (c.job && !jobs.some(x => x.id === c.job!.id)) notes.push(`${w.id} ${s.ref}: continued (job ${c.job.id}: ${c.job.reason})`)
        // A resume or recovery recorded after the last attempt ended whose
        // job was lost (p8 ex1): the record says the run continues, so it does.
        const lastEnd = [...rec.history].reverse().find(h => h.op === 'attempt.end')
        const lift = [...rec.history].reverse().find(h => h.op === 'run.resume' || (h.op as string) === 'run.recover')
        if (lift && (!lastEnd || lift.seq > lastEnd.seq) && rec.execution.state !== 'completed' && !jobs.some(x => x.state === 'queued' || x.state === 'claimed')) {
          const receipt = lift.op === 'run.resume' ? `resume:${w.id}/${s.ref}/${lift.seq}` : `recover:${w.id}/${s.ref}/${String((lift as { incident?: string }).incident)}/${String((lift as { attempt?: string }).attempt)}`
          if (!this.one<JobRow>('SELECT * FROM jobs WHERE receipt = ?', receipt)) {
            this.enqueue(w.id, ref, 'resume', receipt, `${lift.op === 'run.resume' ? 'resume' : 'recover'}: queued again (its job was lost after seq ${lift.seq})`, this.nodeOf(rec), this.stampOf(rec))
            notes.push(`${w.id} ${s.ref}: ${lift.op} at seq ${lift.seq} queued again`)
          }
        }
      }
    }
    // Delegations: indexed from their records, then relayed (p10).
    try { notes.push(...await this.delegate.rebuild(), ...await this.delegate.relay()) } catch (e) { notes.push(`delegation relay: ${(e as Error).message}`) }
    // cluster_teamwork p4: direct local delivery of what open delegations owe their children.
    try { notes.push(...await this.delegate.deliver()) } catch (e) { notes.push(`delegation delivery: ${(e as Error).message}`) }
    notes.push(...await this.integrateDue())
    // Coordination (improve_wfrun p4): deferrals whose time came, workers
    // fallen silent, a coordination turn whose run is gone, and anything
    // awaiting a decision with no turn open.
    notes.push(...await this.reconcileCoordination().catch(e => [`coordination: ${(e as Error).message}`]))
    return notes
  }


  // ---- coordination (improve_wfrun p4, docs/coordination.md) ------------------------------

  // The latest standing decision about a run (a `start` or `defer` of scope
  // `run`, applied, on this worker), or null.
  // ch-0012 p1: a start stands only for the placement it was made at — the same revision, or (a row from before
  // revisions were kept) made after the run's last placement change. A deferral is about time, not place: it stands.
  private standing(workspace: string, ref: RunRef, worker: string, stamp: PlacementStamp | null = null): DecisionRow | null {
    const d = this.one<DecisionRow>('SELECT * FROM decisions WHERE workspace = ? AND workflow = ? AND run = ? AND action IN (\'start\', \'defer\') AND state = \'applied\' ORDER BY id DESC LIMIT 1', workspace, ref.workflow, ref.run)
    if (!d || d.scope !== 'run') return null
    if (!(d.worker === null || d.worker === worker)) return null
    if (d.action === 'start' && !this.boundHolds(d, stamp)) return null
    return d
  }
  // Whether a start decision still authorizes the run's current placement (ch-0012 p1). Without a stamp (a caller
  // that did not read the record) only a revisioned decision is trusted no further than its worker.
  boundHolds(d: Pick<DecisionRow, 'placement' | 'at' | 'worker'>, stamp: PlacementStamp | null): boolean {
    if (!stamp) return true
    if (d.worker && d.worker !== stamp.node) return false
    if (d.placement) return d.placement === stamp.revision
    return Date.parse(d.at) >= Date.parse(stamp.since)
  }
  // Applies a run's standing decision to a job that has none yet; returns
  // what it did, or null when the job keeps awaiting a decision.
  private standingAdmission(job: JobRow, worker: string, stamp: PlacementStamp | null = null): { ok: boolean; decision: number } | null {
    if (job.decision) return null
    const d = this.standing(job.workspace, { workflow: job.workflow, run: job.run }, worker, stamp)
    if (!d) return null
    const rc = d.reconsider ? JSON.parse(d.reconsider) as Reconsider : {}
    this.run('UPDATE jobs SET decision = ?, decision_id = ?, defer_until = ? WHERE id = ? AND state = \'queued\' AND decision IS NULL', d.action, d.id, d.action === 'defer' ? rc.until ?? null : null, job.id)
    job.decision = d.action as 'start' | 'defer'; job.decision_id = d.id
    return { ok: d.action === 'start', decision: d.id }
  }
  // The declared admission rule (controllable_run p3, docs/coordination.md
  // *Admission by rule*): a job with no standing decision is admitted at once
  // when its workflow is listed (`admit.workflows`), or (`admit.idle`) when
  // its worker is known, available, open to new runs and not degraded, holds
  // no ordinary attempt, and has no other admitted job waiting to be claimed.
  // The admission is a decision `by: rule` of scope run, as warden's starts
  // are; everything else still awaits warden's turn.
  // ch-0012 p1: idle capacity admits only eligible work — the job's worker is the run's current placement (the
  // stamp), known here and not blocked; the decision is bound to that placement revision.
  private ruleAdmission(job: JobRow, worker: string | null, stamp: PlacementStamp | null = null): { rule: 'workflows' | 'idle'; decision: number } | null {
    const cfg = this.workers()
    const admit = cfg.coordination?.admit
    if (!admit || job.decision) return null
    if (stamp && worker && stamp.node !== worker) return null
    let rule: 'workflows' | 'idle' | null = null
    let why = ''
    if (admit.workflows.includes(`${job.workspace}/${job.workflow}`)) { rule = 'workflows'; why = `rule admit.workflows: ${job.workspace}/${job.workflow} is admitted when queued` }
    else if (admit.idle && worker && cfg.workers[worker]) {
      const w = this.workersState().find(x => x.id === worker)
      const open = this.all<AttemptRow>('SELECT id, lane FROM attempts WHERE state != \'ended\' AND worker = ?', worker).filter(x => !isCoordinationLane(cfg, worker, x.lane ?? DEFAULT_LANE))
      const admitted = this.all<JobRow>('SELECT * FROM jobs WHERE state IN (\'queued\', \'claimed\') AND decision = \'start\' AND coalesce(worker, ?) = ? AND id != ?', cfg.default, worker, job.id).filter(j => !isCoordinationRun(cfg, j.workspace, j.workflow))
      // fixes/stall p5: a durable managed process holds its reservation on the worker after its attempt ended.
      const jobsThere = this.outstandingProcesses(worker)
      if (w && w.state === 'available' && w.accepting && !w.degraded && !open.length && !admitted.length && !jobsThere.length) { rule = 'idle'; why = `rule admit.idle: ${worker} holds no ordinary attempt, no durable managed process and nothing else admitted` }
    }
    if (!rule) return null
    const id = Number(this.run('INSERT INTO decisions (at, by, action, workspace, workflow, run, job, worker, scope, reason, state, detail, placement) VALUES (?, \'rule\', \'start\', ?, ?, ?, ?, ?, \'run\', ?, \'applied\', ?, ?)',
      now(), job.workspace, job.workflow, job.run, job.id, rule === 'idle' ? worker : null, why, `admit.${rule}`, stamp?.revision ?? null).lastInsertRowid)
    this.run('UPDATE jobs SET decision = \'start\', decision_id = ?, defer_until = NULL WHERE id = ? AND state = \'queued\' AND decision IS NULL', id, job.id)
    job.decision = 'start'; job.decision_id = id
    return { rule, decision: id }
  }
  // Whether a queued ordinary job may be claimed by this worker now (p4).
  // ch-0012 p1: a start admits only the placement it was made for; one made for another worker or an earlier
  // placement revision no longer authorizes the job, which goes back to awaiting a decision (said in its note and in
  // a reconsider event, so coordination sees it).
  admission(job: JobRow, worker: string, stamp: PlacementStamp | null = null): Admission {
    if (!job.decision) this.standingAdmission(job, worker, stamp)
    const d = job.decision_id ? this.one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', job.decision_id) ?? null : null
    if (job.decision === 'start') {
      if (d && ((d.worker && d.worker !== worker) || !this.boundHolds(d, stamp))) {
        const why = `decision ${d.id} admitted it ${d.worker ? `on ${d.worker}` : ''}${d.placement ? ` at placement ${d.placement}` : ` at ${d.at}`}, but the run is now placed on ${worker}${stamp ? ` (${stamp.revision} since ${stamp.since})` : ''}; that admission no longer holds — awaiting the coordination decision`
        this.unadmit(job, why)
        return { ok: false, why, awaiting: true, decision: d.id }
      }
      return { ok: true, decision: job.decision_id, how: d?.scope === 'run' && d.job !== job.id ? 'standing' : 'decision' }
    }
    if (job.decision === 'defer') {
      const rc = d?.reconsider ? JSON.parse(d.reconsider) as Reconsider : {}
      const when = [rc.until ? `at ${rc.until}` : '', rc.on?.length ? `on ${rc.on.join(', ')}` : ''].filter(Boolean).join(' or ')
      return { ok: false, why: `deferred by ${d?.by ?? 'coordination'} (decision ${d?.id ?? job.decision_id}): ${d?.reason ?? ''}${when ? `; reconsidered ${when}` : '; reconsidered at coordination\'s next look'}`, awaiting: false, decision: d?.id ?? null }
    }
    return { ok: false, why: 'awaiting the coordination decision', awaiting: true, decision: null }
  }

  // ch-0012 p1: a queued job's start no longer holds (its run moved): it awaits a decision again, visibly.
  unadmit(job: JobRow, why: string) {
    const r = this.run('UPDATE jobs SET decision = NULL, decision_id = NULL, defer_until = NULL, note = ? WHERE id = ? AND state = \'queued\' AND decision = \'start\'', why.slice(0, 500), job.id)
    if (Number(r.changes) === 1) this.event('reconsider', { workspace: job.workspace, workflow: job.workflow, run: job.run, job: job.id, worker: job.worker, detail: `placement changed: ${why}`.slice(0, 500) })
    job.decision = null; job.decision_id = null
  }
  // After a run's placement changed (ch-0012 p1): its queued job follows the new worker; a start admitted for the
  // old placement is withdrawn (a deferral is about time and stays); the new placement's standing start, if any,
  // applies. Returns what happened, for the caller's answer.
  replaced(workspace: string, ref: RunRef, stamp: PlacementStamp, cause: string): string[] {
    const notes: string[] = []
    for (const job of this.all<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? AND state = \'queued\'', workspace, ref.workflow, ref.run)) {
      this.run('UPDATE jobs SET worker = ?, note = NULL WHERE id = ? AND state = \'queued\'', stamp.node, job.id)
      job.worker = stamp.node
      if (job.decision === 'start') {
        const d = job.decision_id ? this.one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', job.decision_id) ?? null : null
        if (!d || !this.boundHolds(d, stamp)) { this.unadmit(job, `${cause}: the admission of decision ${job.decision_id ?? '?'} was for the earlier placement`); notes.push(`Job ${job.id}: its admission (decision ${job.decision_id ?? '?'}) was for the earlier placement; it awaits a decision for ${stamp.node}.`) }
      }
      if (!job.decision) { const a = this.standingAdmission(job, stamp.node, stamp); if (a) notes.push(`Job ${job.id}: ${a.ok ? 'admitted' : 'deferred'} on ${stamp.node} by standing decision ${a.decision}.`) }
    }
    return notes
  }

  // Appends one event for warden (p4). Nothing is woken here: the claim,
  // the end of an attempt and the reconcile call ensureCoordination.
  event(kind: CoordinationEventKind, e: { workspace?: string | null; workflow?: string | null; run?: string | null; job?: number | null; attempt?: string | null; worker?: string | null; detail?: string | null }): number {
    return Number(this.run('INSERT INTO coordination_events (at, kind, workspace, workflow, run, job, attempt, worker, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', now(), kind, e.workspace ?? null, e.workflow ?? null, e.run ?? null, e.job ?? null, e.attempt ?? null, e.worker ?? null, e.detail ?? null).lastInsertRowid)
  }
  // Events not yet taken by a coordination attempt, oldest first.
  pendingEvents(): CoordinationEventRow[] { return this.all<CoordinationEventRow>('SELECT * FROM coordination_events WHERE taken_by IS NULL ORDER BY id') }
  recentEvents(n = 30): CoordinationEventRow[] { return this.all<CoordinationEventRow>('SELECT * FROM coordination_events ORDER BY id DESC LIMIT ?', n).reverse() }
  // A coordination attempt takes the pending events: they are its to consider.
  takeEvents(attempt: string, worker?: string): CoordinationEventRow[] {
    const a = this.fence(attempt, worker)
    if (a.state === 'ended') throw new RequestError(409, `attempt ${attempt} has ended`, { code: 'attempt-stale' })
    return this.tx(() => {
      const events = this.pendingEvents()
      if (events.length) this.run('UPDATE coordination_events SET taken_by = ?, taken_at = ? WHERE taken_by IS NULL AND id <= ?', attempt, now(), events.at(-1)!.id)
      return events
    })
  }

  // Whether something waits for warden's look (p4): a job with no decision,
  // a deferral whose time came or whose named event happened, or an explicit
  // request to reconsider. Informational events alone wake nothing.
  needsCoordination(): { yes: boolean; why: string[] } {
    const cfg = this.workers()
    if (!cfg.coordination) return { yes: false, why: [] }
    const why: string[] = []
    const queued = this.all<JobRow>('SELECT * FROM jobs WHERE state = \'queued\' ORDER BY id').filter(j => !isCoordinationRun(cfg, j.workspace, j.workflow))
    const awaiting = queued.filter(j => !j.decision)
    if (awaiting.length) why.push(`${awaiting.length} queued job${awaiting.length === 1 ? '' : 's'} awaiting a decision (${awaiting.slice(0, 5).map(j => `${j.workspace} ${j.workflow}/${j.run}`).join(', ')}${awaiting.length > 5 ? ', …' : ''})`)
    const t = now()
    const pending = this.pendingEvents()
    for (const j of queued.filter(j => j.decision === 'defer')) {
      const d = j.decision_id ? this.one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', j.decision_id) : null
      const rc = d?.reconsider ? JSON.parse(d.reconsider) as Reconsider : {}
      if (rc.until && rc.until <= t) why.push(`deferral of ${j.workspace} ${j.workflow}/${j.run} is due since ${rc.until}`)
      else if (rc.on?.length && pending.some(e => rc.on!.includes(e.kind) && e.at > (d?.at ?? ''))) why.push(`deferral of ${j.workspace} ${j.workflow}/${j.run} named ${rc.on.join(', ')}, which happened`)
    }
    // ch-0012 p3: a published transfer with no standing decision (it may have no job at all).
    const tw = this.transfersAwaitingDecision()
    if (tw.length) why.push(`${tw.length} transfer${tw.length === 1 ? '' : 's'} awaiting a decision (${tw.slice(0, 5).map(x => `${x.workspace} ${x.workflow}/${x.run} ${x.transfer} → ${x.target}`).join(', ')})`)
    const asked = pending.filter(e => e.kind === 'reconsider')
    if (asked.length) why.push(`${asked.length} reconsideration request${asked.length === 1 ? '' : 's'} (${asked.slice(0, 3).map(e => e.detail ?? '').join('; ')})`)
    return { yes: why.length > 0, why }
  }

  // The coordination turn that is open now, if any (p4): its run's job is
  // queued or claimed, or its attempt is open.
  openBatch(): CoordinationBatchRow | null {
    const b = this.one<CoordinationBatchRow>('SELECT * FROM coordination_batches WHERE state IN (\'creating\', \'open\') ORDER BY id DESC LIMIT 1')
    if (!b) return null
    if (b.state === 'creating') return Date.now() - Date.parse(b.created) < 10 * 60_000 ? b : this.closeBatchRow(b, 'lost', 'the coordination run was never created (creation did not finish)')
    const job = b.job ? this.one<JobRow>('SELECT * FROM jobs WHERE id = ?', b.job) : null
    const open = b.run ? this.one<AttemptRow>('SELECT * FROM attempts WHERE workspace = ? AND workflow = ? AND run = ? AND state != \'ended\'', b.workspace!, b.workflow!, b.run!) : null
    if ((job && (job.state === 'queued' || job.state === 'claimed')) || open) return b
    return this.closeBatchRow(b, 'lost', job ? `its job ${job.id} is ${job.state}${job.note ? ` (${job.note})` : ''} and no attempt is open` : 'its run has no job and no open attempt')
  }
  private closeBatchRow(b: CoordinationBatchRow, state: 'ended' | 'failed' | 'lost', outcome: string): null {
    const n = b.attempt ? this.one<{ n: number }>('SELECT count(*) AS n FROM decisions WHERE attempt IS NOT NULL AND agent LIKE ? AND state = \'applied\'', `%"attempt":"${b.attempt}"%`)?.n ?? 0 : 0
    this.run('UPDATE coordination_batches SET state = ?, ended = ?, outcome = ?, decisions = ? WHERE id = ? AND state IN (\'creating\', \'open\')', state, now(), outcome, n, b.id)
    return null
  }
  // The end of a coordination attempt closes its turn (p4): events created
  // before it began were its to see, and are taken by it now.
  private closeBatch(a: AttemptRow, outcome: string, kind: string) {
    const b = this.one<CoordinationBatchRow>('SELECT * FROM coordination_batches WHERE attempt = ? AND state IN (\'creating\', \'open\')', a.id)
      ?? this.one<CoordinationBatchRow>('SELECT * FROM coordination_batches WHERE workspace = ? AND workflow = ? AND run = ? AND state IN (\'creating\', \'open\')', a.workspace, a.workflow, a.run)
    this.run('UPDATE coordination_events SET taken_by = ?, taken_at = ? WHERE taken_by IS NULL AND at <= ?', a.id, now(), a.began)
    const decided = this.one<{ n: number }>('SELECT count(*) AS n FROM decisions WHERE agent LIKE ? AND state = \'applied\'', `%"attempt":"${a.id}"%`)?.n ?? 0
    if (b) this.run('UPDATE coordination_batches SET state = \'ended\', ended = ?, outcome = ?, decisions = ?, attempt = coalesce(attempt, ?) WHERE id = ?', now(), `${outcome}: ${kind}; ${decided} decision${decided === 1 ? '' : 's'} applied`, decided, a.id, b.id)
  }
  // When coordination turns keep ending without a decision while something
  // awaits one, the next turn waits (p4): three such turns in a row pause
  // automatic creation for ten minutes; the state stays visible, and
  // `agdev core coordinate wake` (or the next event after the pause) tries again.
  coordinationStall(): { since: string; failures: number; until: string; last: string } | null {
    const last = this.all<CoordinationBatchRow>('SELECT * FROM coordination_batches WHERE state IN (\'ended\', \'failed\', \'lost\') ORDER BY id DESC LIMIT 3')
    if (last.length < 3 || last.some(b => b.decisions > 0 || b.outcome?.startsWith('exited'))) return null
    const until = new Date(Date.parse(last[0].ended ?? last[0].created) + 10 * 60_000).toISOString()
    if (until <= now()) return null
    return { since: last[2].created, failures: last.length, until, last: `${last[0].state}: ${last[0].outcome ?? last[0].error ?? ''}` }
  }

  // Opens a coordination turn when something awaits a decision and none is
  // open (p4): one coordination run, created from the configured project's
  // published workflow and queued in the coordination lane. Idempotent: a
  // turn already open is answered; a stall pauses creation.
  async ensureCoordination(o: { force?: boolean } = {}): Promise<CoordinationBatchRow | null> {
    const cfg = this.workers()
    const c = cfg.coordination
    if (!c) return null
    // Checked and reserved together: the claim, an end and the reconcile may
    // ask at once from different processes, and one turn opens.
    const need = this.needsCoordination()
    const reserved = this.tx(() => {
      const open = this.openBatch()
      if (open) return open
      if (!need.yes && !o.force) return null
      if (!o.force && this.coordinationStall()) return null
      return Number(this.run('INSERT INTO coordination_batches (created, state, workspace, workflow) VALUES (?, \'creating\', ?, ?)', now(), c.workspace, c.workflow).lastInsertRowid)
    })
    if (reserved === null || typeof reserved !== 'number') return reserved
    const id = reserved
    const text = [`Coordination turn ${id}.`, '', ...(need.why.length ? need.why.map(w => `- ${w}`) : ['- requested explicitly']), '',
      'Look at the queue and the workers (agdev core coordinate view), take the pending events (agdev core coordinate events --take), decide what starts, moves or waits, apply it (agdev core coordinate start|defer|assign|note), and end. agdev core coordinate --help explains the operations.'].join('\n')
    try {
      const r = await this.request({ workspace: c.workspace, workflow: c.workflow, text, author: 'WFE', receipt: `coordinate:turn-${id}`, via: 'coordination', node: c.worker,
        input: { from: 'agent', text, requester: 'WFE', entrustedBy: { kind: 'note', text: `coordination turn ${id}: ${need.why.join('; ') || 'requested explicitly'}` } } })
      // The claim may already have linked it, or the turn may even have ended.
      this.run('UPDATE coordination_batches SET state = CASE WHEN state = \'creating\' THEN \'open\' ELSE state END, run = ?, job = ? WHERE id = ?', r.ref.run, r.job.id, id)
      return this.one<CoordinationBatchRow>('SELECT * FROM coordination_batches WHERE id = ?', id)!
    } catch (e) {
      this.run('UPDATE coordination_batches SET state = \'failed\', ended = ?, error = ? WHERE id = ?', now(), (e as Error).message, id)
      return null
    }
  }

  // The reconcile's part (p4): wake events for deferrals whose time came,
  // workers fallen silent, lost turns, and a turn for whatever awaits one.
  async reconcileCoordination(): Promise<string[]> {
    const cfg = this.workers()
    if (!cfg.coordination) return []
    const notes: string[] = []
    const t = now()
    for (const d of this.all<DecisionRow>('SELECT * FROM decisions WHERE action = \'defer\' AND state = \'applied\' AND woken IS NULL AND reconsider IS NOT NULL')) {
      const rc = JSON.parse(d.reconsider!) as Reconsider
      if (!rc.until || rc.until > t) continue
      const job = this.one<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? AND state = \'queued\'', d.workspace, d.workflow, d.run)
      this.run('UPDATE decisions SET woken = ? WHERE id = ?', t, d.id)
      if (!job) continue
      this.event('wake', { workspace: d.workspace, workflow: d.workflow, run: d.run, job: job.id, worker: job.worker, detail: `deferral ${d.id} (${d.reason}) reached ${rc.until}` })
      notes.push(`coordination: deferral ${d.id} of ${d.workspace} ${d.workflow}/${d.run} is due`)
    }
    for (const hb of this.all<{ name: string; at: string; seen_state: string | null }>('SELECT name, at, seen_state FROM heartbeat')) {
      if (!cfg.workers[hb.name] || hb.seen_state !== 'available' || Date.now() - Date.parse(hb.at) < 45_000) continue
      this.run('UPDATE heartbeat SET seen_state = \'unavailable\' WHERE name = ?', hb.name)
      this.event('worker-unavailable', { worker: hb.name, detail: `${hb.name} has not reported since ${hb.at}` })
      notes.push(`coordination: worker ${hb.name} has not reported since ${hb.at}`)
    }
    const before = this.openBatch()
    const b = await this.ensureCoordination()
    if (b && !before) notes.push(`coordination: turn ${b.id} opened (${b.workflow}/${b.run})`)
    const stall = this.coordinationStall()
    if (stall && this.needsCoordination().yes) notes.push(`coordination: ${stall.failures} turns ended without a decision; the next automatic turn waits until ${stall.until} (agdev core coordinate wake starts one now)`)
    return notes
  }

  // A decision of warden's about a run's queued work (p4). Who decides is
  // the coordination run's agent (inside its attempt) or --by. The job and
  // the record are read now; a basis the caller names that no longer holds
  // makes the decision stale: nothing is applied and the changed facts are
  // answered. A placement a person chose is not moved.
  // ch-0012 p1: the answer says apart what changed (`effects`: an assignment, a standing permission, a job's
  // admission) and, when that cannot advance the run by itself, what it waits for (`blockers`).
  async decide(o: { action: DecisionRow['action']; workspace: string; ref: RunRef; worker?: string; scope?: 'run' | 'job'; reason: string; observations?: string[]; assumptions?: string[]; reconsider?: Reconsider; basis?: string; by?: string; attempt?: string; via: string }): Promise<{ decision: DecisionRow; applied: boolean; changed?: { basis: string; facts: Record<string, unknown> }; job: JobRow | null; record: RunRecord | null; notes: string[]; effects?: DecisionEffects; blockers?: AdvanceBlocker[] }> {
    const cfg = this.workers()
    const ws = await this.workspace(o.workspace)
    const space = await runSpace(ws, o.ref)
    const rec = (await readRun(space, o.ref)).record
    if (!rec) throw new RequestError(409, `run ${runKey(o.ref)} cannot be read`)
    let by = o.by?.trim() || ''
    let agent: RecoveryAgent | undefined
    if (o.attempt) {
      const own = this.attemptRow(o.attempt)
      if (!own || own.state === 'ended') throw new RequestError(409, `attempt ${o.attempt} is not an open attempt on this host; a decision is recorded by the coordination run's open attempt, or with --by outside one`, { code: 'decision-actor' })
      const ownRec = (await readRun(await this.workspace(own.workspace), { workflow: own.workflow, run: own.run })).record
      if (!ownRec) throw new RequestError(409, `the deciding run ${own.workflow}/${own.run} cannot be read`, { code: 'decision-actor' })
      by = ownRec.executor.name
      agent = { workspace: own.workspace, workflow: own.workflow, run: own.run, attempt: own.id }
    }
    if (!by) throw new RequestError(400, 'who decides? Pass --by <name>, or run it from the coordination run\'s attempt (WFE_ATTEMPT)', { code: 'decision-actor' })
    if (isCoordinationRun(cfg, o.workspace, o.ref.workflow)) throw new RequestError(409, `${runKey(o.ref)} is a coordination run; it is admitted by its own lane, not by a decision`, { code: 'decision-self' })
    const job = this.one<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? AND state = \'queued\'', o.workspace, o.ref.workflow, o.ref.run) ?? null
    const node = this.nodeOf(rec)
    // The basis is the view's: over the run's current node, whatever node the decision names.
    const facts = () => this.basisFacts(o.workspace, o.ref, rec, job, node)
    const notes: string[] = []
    const scope = o.scope ?? (o.action === 'note' || o.action === 'assign' ? 'job' : 'run')
    let revision = placementOf(rec).revision // the placement this decision is made at (after a move: the new one)
    const insert = (state: DecisionRow['state'], detail: string | null, worker: string | null, batch: number | null) => {
      const id = Number(this.run('INSERT INTO decisions (at, by, action, workspace, workflow, run, job, worker, scope, reason, observations, assumptions, reconsider, basis, state, detail, agent, batch, placement) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        now(), by, o.action, o.workspace, o.ref.workflow, o.ref.run, job?.id ?? null, worker, scope, o.reason, o.observations?.length ? JSON.stringify(o.observations) : null, o.assumptions?.length ? JSON.stringify(o.assumptions) : null, o.reconsider && (o.reconsider.until || o.reconsider.on?.length) ? JSON.stringify(o.reconsider) : null, o.basis ?? null, state, detail, agent ? JSON.stringify(agent) : null, batch, revision).lastInsertRowid)
      return this.one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', id)!
    }
    const batch = agent ? this.one<CoordinationBatchRow>('SELECT * FROM coordination_batches WHERE attempt = ?', agent.attempt)?.id ?? null : null
    const current = facts()
    if (o.basis && o.basis !== current.basis) {
      const d = insert('stale', `the basis ${o.basis} no longer holds (now ${current.basis}): nothing applied`, o.worker ?? null, batch)
      return { decision: d, applied: false, changed: current, job, record: rec, notes }
    }
    if (o.action === 'note') {
      const d = insert('applied', null, null, batch)
      return { decision: d, applied: true, job, record: rec, notes: ['The note reaches the run\'s agent in its next brief (and agdev core coordinate notes shows it now).'] }
    }
    // ch-0012 p3: a published transfer is coordination's to approve (assign or start --worker <its target>), defer
    // (with a reconsideration) or refuse (the requester's parent or the owner is told, nothing moves).
    const tr = activeTransfer(rec)
    if (o.action === 'refuse') {
      if (!tr || tr.phase !== 'published') throw new RequestError(409, `run ${runKey(o.ref)} has no published transfer to refuse${tr ? ` (transfer ${tr.id} is ${tr.phase})` : ''}`, { code: 'transfer-none' })
      const r2 = await runOp(space, o.ref, { op: 'transfer.refuse', transfer: tr.id, reason: o.reason } as never, { by, via: 'coordination' })
      const d = insert('applied', `transfer ${tr.id} to ${tr.to} refused`, tr.to, batch)
      this.transferEvent(o.workspace, o.ref, r2.record, activeTransfer(r2.record)!, `refused by ${by}: ${o.reason}`)
      return { decision: d, applied: true, job, record: r2.record, notes: [`Transfer ${tr.id} refused: ${tr.node} stays parked; the owner or a recovery resolves it (agdev core run transfer-resolve ${runKey(o.ref)} ${tr.id} --withdraw | --proceed | --retarget <worker>). A delegating parent is told (needs-person).`] }
    }
    // Where the run runs (p4): a move is a run.assign between attempts,
    // recorded as warden's; a placement a person chose, or anyone's explicit
    // assignment, is a constraint this does not override.
    let worker = o.worker ?? node
    let record = rec
    let assigned: DecisionEffects['assigned'] = null
    if ((o.action === 'assign' || o.action === 'start') && o.worker && o.worker !== node) {
      if (!cfg.workers[o.worker]) throw new RequestError(400, `execution node "${o.worker}" is not a worker of this area (${Object.keys(cfg.workers).sort().join(', ')})`, { code: 'node-unknown' })
      const constraint = this.placementConstraint(rec)
      if (constraint) { const d = insert('refused', `not moved: ${constraint}`, o.worker, batch); throw new RequestError(409, `run ${runKey(o.ref)} stays on ${node}: ${constraint} (decision ${d.id} recorded as refused)`, { code: 'placement-constraint', decision: d.id }) }
      if (rec.control.attempt) { const d = insert('refused', `not moved: attempt ${rec.control.attempt.id} is open`, o.worker, batch); throw new RequestError(409, `run ${runKey(o.ref)} is executing (attempt ${rec.control.attempt.id}); it moves between attempts (decision ${d.id} recorded as refused)`, { code: 'attempt-open', decision: d.id }) }
      try {
        record = (await runOp(space, o.ref, { op: 'run.assign', node: o.worker, reason: `coordination: ${o.reason}` } as never, { by, via: 'coordination' })).record
      } catch (e) {
        const d = insert('refused', `not moved: ${(e as Error).message}`, o.worker, batch)
        throw new RequestError(409, `${(e as Error).message} (decision ${d.id} recorded as refused)`, { code: 'assign-refused', decision: d.id })
      }
      revision = placementOf(record).revision
      notes.push(...this.replaced(o.workspace, o.ref, this.stampOf(record), `coordination moved it to ${o.worker}`))
      worker = o.worker
      notes.push(`Moved: from its next attempt ${runKey(o.ref)} runs on ${o.worker} (was ${node}).${this.sessionNote(rec, o.worker)}`)
      assigned = { from: node, to: o.worker, revision }
    }
    const queuedNow = () => this.one<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? AND state = \'queued\'', o.workspace, o.ref.workflow, o.ref.run) ?? null
    if (o.action === 'assign') {
      const d = insert('applied', null, worker, batch)
      // ch-0012 p3: the assignment approved a transfer: its continuation is queued now (admission still applies).
      if (assigned && activeTransfer(record)?.phase === 'assigned') notes.push(...await this.advanceTransfer(ws, o.ref))
      const j = queuedNow()
      const blockers = j ? [] : this.advanceBlockers(o.workspace, o.ref, record)
      if (!j) notes.push(`No job is queued: the move alone starts nothing.${blockers.length ? ` ${blockers.map(b => b.text).join('; ')}.` : ''}`)
      return { decision: d, applied: true, job: j, record, notes, effects: { assigned, standing: null, admitted: null, deferred: null, queuedJob: j?.id ?? null }, blockers }
    }
    // start / defer: the job now, and (scope run) the run's later jobs.
    if (o.action === 'start' && rec.control.attempt) throw new RequestError(409, `run ${runKey(o.ref)} is already executing (attempt ${rec.control.attempt.id})`, { code: 'attempt-open' })
    if (o.action === 'start' && !job && scope === 'job') throw new RequestError(409, `run ${runKey(o.ref)} has no queued job to start; a standing admission for its later jobs is --scope run`, { code: 'no-job' })
    const d = insert('applied', null, worker, batch)
    if (job) {
      this.run('UPDATE jobs SET decision = ?, decision_id = ?, defer_until = ?, note = NULL WHERE id = ? AND state = \'queued\'', o.action as 'start' | 'defer', d.id, o.action === 'defer' ? o.reconsider?.until ?? null : null, job.id)
      // An earlier decision on this job is superseded by this one.
      this.run('UPDATE decisions SET state = \'superseded\' WHERE job = ? AND id != ? AND state = \'applied\' AND action IN (\'start\', \'defer\')', job.id, d.id)
    }
    if (o.action === 'start') notes.push(job ? `Job ${job.id} (${job.kind}) starts on ${worker} when its executor next claims${scope === 'run' ? '; the run\'s later jobs on that worker start without another decision until one says otherwise' : ''}.` : `Standing: the run's later jobs on ${worker} start without another decision until one says otherwise (bound to placement ${revision}; a move ends it).`)
    else notes.push(`${job ? `Job ${job.id} waits` : 'The run\'s jobs wait'}${o.reconsider?.until ? ` until ${o.reconsider.until}` : ''}${o.reconsider?.on?.length ? ` or until ${o.reconsider.on.join(', ')}` : ''}${!o.reconsider?.until && !o.reconsider?.on?.length ? ' until a later decision' : ''}.`)
    // ch-0012 p3: a start that moved the run approved its transfer: the continuation is queued under that standing start.
    if (assigned && activeTransfer(record)?.phase === 'assigned' && !job) notes.push(...await this.advanceTransfer(ws, o.ref))
    const effects: DecisionEffects = { assigned, standing: o.action === 'start' && scope === 'run' ? { worker, revision } : null, admitted: o.action === 'start' && job ? { job: job.id, worker } : null, deferred: o.action === 'defer' ? { job: job?.id ?? null } : null, queuedJob: job?.id ?? null }
    const blockers = job ? [] : this.advanceBlockers(o.workspace, o.ref, record)
    if (o.action === 'start' && !job) notes.push(`No job is queued now, so nothing starts yet${blockers.length ? `: ${blockers.map(b => `${b.text}${b.holder ? ` (next: ${b.holder})` : ''}${b.wake ? `; wakes on ${b.wake}` : ''}`).join('; ')}` : ''}.`)
    return { decision: d, applied: true, job: job ? this.one<JobRow>('SELECT * FROM jobs WHERE id = ?', job.id)! : null, record, notes, effects, blockers }
  }
  // Why a run's placement is not warden's to change (p4): the request named
  // the node, or someone other than coordination assigned it last.
  // ch-0012 p1: read from the one placement calculation; an amendment is a constraint too, and a history the
  // calculation cannot explain blocks any automatic move.
  placementConstraint(rec: RunRecord): string | null {
    const pl = placementOf(rec)
    if (pl.uncertain) return `its placement history is uncertain (${pl.uncertain}); only the owner moves it`
    const c = pl.constraint
    if (!c) return null
    if (c.source === 'request') return `the request required ${c.node} (${c.by}${pl.required?.via ? `, ${pl.required.via}` : ''}${pl.required?.replayed ? '; replayed from executor.placed' : ''})`
    if (c.source === 'amendment') return `${c.by} amended its required worker to ${c.node} at seq ${c.seq} (${c.reason ?? ''})`
    return `${c.by} assigned it to ${c.node} (${c.reason ?? ''})`
  }
  // ch-0012 p1: when a permission alone cannot advance the run — what it waits for, who acts next, what wakes it.
  advanceBlockers(workspace: string, ref: RunRef, rec: RunRecord): AdvanceBlocker[] {
    const out: AdvanceBlocker[] = []
    const cfg = this.workers()
    const node = this.nodeOf(rec)
    const pl = placementOf(rec)
    if (pl.uncertain) out.push({ kind: 'placement-uncertain', text: pl.uncertain, holder: 'the owner' })
    if (!cfg.workers[node]) out.push({ kind: 'worker-unknown', text: `worker ${node} is not configured here; nothing falls back`, holder: 'the owner', wake: 'the worker restored in workers.json, or an amendment' })
    else if (this.isRemote(node)) {
      const w = this.workersState().find(x => x.id === node)
      if (w && (w.state !== 'available' || !w.accepting)) out.push({ kind: 'worker-unavailable', text: `worker ${node} is ${w.state}${w.accepting ? '' : ', not accepting new runs'}`, holder: `${node}'s host`, wake: `${node} available again (worker-available event)` })
    }
    if (rec.cancelled) { out.push({ kind: 'cancelled', text: 'the run is cancelled' }); return out }
    if (rec.execution.state === 'completed') { out.push({ kind: 'completed', text: 'the run is completed' }); return out }
    if (rec.control.attempt) out.push({ kind: 'attempt-open', text: `attempt ${rec.control.attempt.id} is open`, holder: rec.executor.name, wake: 'its end (attempt-ended event)' })
    if (rec.control.hold) out.push({ kind: 'held', text: `held (${rec.control.hold.kind}): ${rec.control.hold.reason}`, holder: 'a person (run resume) or recovery', wake: 'run.resume / run.recover' })
    if (rec.control.stop) out.push({ kind: 'stop-pending', text: 'a stop is pending', holder: 'the executor' })
    const queued = this.one<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? AND state IN (\'queued\', \'claimed\') ORDER BY id DESC LIMIT 1', workspace, ref.workflow, ref.run)
    if (!queued && !rec.control.attempt) {
      const owed = owedInputs(rec)
      if (!owed.length) out.push({ kind: 'no-job', text: 'no job is queued and nothing the record owes the run asks for another attempt', holder: rec.executor.name, wake: 'an input recorded for the run (an answer, an instruction, a child\'s fact), a resume or a recovery — a permission or a move alone starts nothing' })
      for (const [id, n] of Object.entries(rec.nodes)) if (n.state === 'waiting' && n.wait) out.push({ kind: 'waiting', text: `node ${id} waits: ${n.wait.reason}`, holder: n.wait.holder, wake: 'external' in n.wait.on ? `external ${(n.wait.on as { external: string }).external}` : JSON.stringify(n.wait.on), deadline: n.wait.deadline ?? null })
    }
    return out
  }
  private sessionNote(rec: RunRecord, worker: string): string {
    const cur = currentSession(rec)
    return cur ? ` Its retained session ${cur.id ?? ''} is on its former node; ${worker} replaces it through the record at the next attempt.` : ''
  }
  // What a decision is made on (p4): the record's sequence, the job and the
  // worker's open attempts. A load sample is not part of it.
  basisFacts(workspace: string, ref: RunRef, rec: RunRecord, job: JobRow | null, worker: string): { basis: string; facts: Record<string, unknown> } {
    // Coordination attempts are not work on the node: they are left out.
    const cfg = this.workers()
    const open = this.all<AttemptRow>('SELECT id, lane FROM attempts WHERE state != \'ended\' AND worker = ? ORDER BY id', worker).filter(a => !isCoordinationLane(cfg, worker, a.lane ?? DEFAULT_LANE)).map(a => a.id)
    const facts = { run: `${workspace}/${runKey(ref)}`, seq: rec.seq, job: job ? { id: job.id, state: job.state, decision: job.decision } : null, worker, node: this.nodeOf(rec), attemptsOn: open, hold: rec.control.hold?.kind ?? null, openAttempt: rec.control.attempt?.id ?? null }
    const basis = `b${createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 10)}`
    return { basis, facts }
  }
  decisionsOf(workspace: string, ref: RunRef, n = 20): DecisionRow[] { return this.all<DecisionRow>('SELECT * FROM decisions WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY id DESC LIMIT ?', workspace, ref.workflow, ref.run, n).reverse() }
  recentDecisions(n = 20): DecisionRow[] { return this.all<DecisionRow>('SELECT * FROM decisions ORDER BY id DESC LIMIT ?', n).reverse() }
  recentBatches(n = 5): CoordinationBatchRow[] { return this.all<CoordinationBatchRow>('SELECT * FROM coordination_batches ORDER BY id DESC LIMIT ?', n).reverse() }

  // What a run's agent is told of coordination at the start of an attempt
  // (p4): warden's notes to it, and who shares its node now.
  coordinationBrief(workspace: string, ref: RunRef, job: JobRow): string[] {
    const cfg = this.workers()
    if (!cfg.coordination || isCoordinationRun(cfg, workspace, ref.workflow)) return []
    const out: string[] = []
    const notes = this.all<DecisionRow>('SELECT * FROM decisions WHERE workspace = ? AND workflow = ? AND run = ? AND action = \'note\' ORDER BY id DESC LIMIT 5', workspace, ref.workflow, ref.run).reverse()
    const d = job.decision_id ? this.one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', job.decision_id) : null
    const others = this.all<AttemptRow>('SELECT * FROM attempts WHERE state != \'ended\' AND worker = ? AND NOT (workspace = ? AND workflow = ? AND run = ?) ORDER BY began', job.worker ?? cfg.default, workspace, ref.workflow, ref.run).filter(a => !isCoordinationRun(cfg, a.workspace, a.workflow))
    if (!notes.length && !others.length && !d) return []
    out.push('', `Execution coordination (the coordination role decides what runs where; agdev core coordinate --help):`)
    if (d) out.push(`- this attempt starts by decision ${d.id} (${d.by}, ${d.at}): ${d.reason}${d.assumptions ? `; assumptions: ${(JSON.parse(d.assumptions) as string[]).join('; ')}` : ''}`)
    if (others.length) out.push(`- sharing this execution node now: ${others.map(a => `${a.workspace} ${a.workflow}/${a.run} (attempt ${a.id}, since ${a.began})`).join('; ')}. Shared host state (/tmp paths, ports, displays, process names) is shared with them; use paths and names of your own.`)
    for (const n of notes) out.push(`- note from ${n.by} (${n.at}): ${n.reason}`)
    out.push(`- if another run's work interferes with yours, or your work becomes much heavier than it looked: agdev core coordinate reconsider --reason "<what you see>" (coordination looks again; it may move, defer or note).`)
    return out
  }

  // The concise read view warden decides from (p4, docs/coordination.md).
  async coordinationView(): Promise<CoordinationView> {
    const cfg = this.workers()
    const observedAt = now()
    const workers: CoordinationView['workers'] = []
    const runFacts = async (workspace: string, ref: RunRef): Promise<CoordinationRunFacts> => {
      try {
        const ws = await this.workspace(workspace)
        const space = await runSpace(ws, ref)
        const r = (await readRun(space, ref)).record
        if (!r) return { readable: false, project: null, request: null, active: [], ready: [], progress: null, situation: null, hold: null, placed: null, constraint: null, requester: null, created: null, seq: null }
        let request: string | null = null
        try { request = readFileSync(join(space.copyOf?.recordRoot ?? space.root, runDir(ref), r.input.file), 'utf8').replace(/\s+/g, ' ').trim().slice(0, 600) } catch { request = null }
        const p = [...r.history].reverse().find(e => ['node.progress', 'node.start', 'node.complete', 'question.ask', 'node.wait', 'delegation.dispatch'].includes(e.op))
        return { readable: true, project: r.project, request, active: r.execution.active, ready: r.execution.ready, progress: p ? { op: p.op, at: p.at, node: (p as { node?: string }).node ?? null, text: (p as { text?: string; outcome?: string }).text ?? (p as { outcome?: string }).outcome ?? null } : null,
          situation: situation(r), hold: r.control.hold?.kind ?? null, placed: r.executor.placed ?? null, constraint: this.placementConstraint(r), requester: r.input.requester ?? r.input.author ?? null, created: r.created, seq: r.seq, placement: (() => { const p = placementOf(r); return { revision: p.revision, required: p.required?.node ?? null, source: p.source, uncertain: p.uncertain } })() }
      } catch (e) { return { readable: false, project: null, request: `(${(e as Error).message})`, active: [], ready: [], progress: null, situation: null, hold: null, placed: null, constraint: null, requester: null, created: null, seq: null } }
    }
    for (const w of this.workersState()) {
      const attempts: CoordinationView['workers'][number]['attempts'] = []
      for (const a of this.all<AttemptRow>('SELECT * FROM attempts WHERE state != \'ended\' AND worker = ? ORDER BY began', w.id)) {
        const f = await runFacts(a.workspace, { workflow: a.workflow, run: a.run })
        const log = a.log && (this.localPid(a) || this.isRemote(a.worker)) ? await activityOf(a.log).catch(() => null) : null
        attempts.push({ attempt: a.id, workspace: a.workspace, workflow: a.workflow, run: a.run, project: f.project, lane: a.lane ?? DEFAULT_LANE, coordination: isCoordinationRun(cfg, a.workspace, a.workflow), state: a.state, began: a.began, stopRequested: a.stop_requested, decision: a.decision, request: f.request, active: f.active, progress: f.progress, logLast: log?.last ?? null, pid: a.pid })
      }
      workers.push({ id: w.id, label: w.label, local: w.local, default: w.default, coordination: w.coordination, accepting: w.accepting, state: w.state, heartbeatAt: w.at, ageSeconds: w.ageSeconds === null ? null : Math.round(w.ageSeconds), load: w.load, profiles: w.profiles, host: w.facts?.host ?? null, services: w.facts?.services ?? [], attempts })
    }
    const queued: CoordinationView['queued'] = []
    for (const j of this.all<JobRow>('SELECT * FROM jobs WHERE state = \'queued\' ORDER BY id')) {
      if (isCoordinationRun(cfg, j.workspace, j.workflow)) continue
      const ref = { workflow: j.workflow, run: j.run }
      const f = await runFacts(j.workspace, ref)
      const worker = j.worker ?? cfg.default
      const d = j.decision_id ? this.one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', j.decision_id) ?? null : null
      const w = workers.find(x => x.id === worker)
      const servable = (w?.profiles && j.note?.includes('does not offer')) || j.note?.includes('login is lost') || j.note?.includes('closed to new runs') ? false : true
      queued.push({ job: j.id, workspace: j.workspace, workflow: j.workflow, run: j.run, project: f.project, kind: j.kind, reason: j.reason, created: j.created, worker, lane: j.worker ? laneOn(cfg.workers[worker], undefined) : DEFAULT_LANE,
        admission: j.decision === 'start' ? 'admitted' : j.decision === 'defer' ? 'deferred' : 'awaiting', decision: d ? { id: d.id, by: d.by, at: d.at, action: d.action, scope: d.scope, reason: d.reason, reconsider: d.reconsider ? JSON.parse(d.reconsider) as Reconsider : null } : null,
        note: j.note, servable, request: f.request, requester: f.requester, created_run: f.created, ready: f.ready, situation: f.situation, placed: f.placed, constraint: f.constraint, placement: f.placement ?? null, basis: f.seq !== null ? this.basisFacts(j.workspace, ref, { seq: f.seq, control: { hold: f.hold ? { kind: f.hold } : null, attempt: null }, executor: { node: worker } } as never, j, worker).basis : null })
    }
    const stall = this.coordinationStall()
    const open = this.openBatch()
    return { schema: 'ag.wfe-coordination.v1', observedAt, configured: !!cfg.coordination, coordination: cfg.coordination, turn: open ? { id: open.id, state: open.state, run: open.run, attempt: open.attempt, since: open.created } : null,
      stalled: stall, recentTurns: this.recentBatches(5).map(b => ({ id: b.id, state: b.state, run: b.run, created: b.created, ended: b.ended, outcome: b.outcome, decisions: b.decisions, error: b.error })),
      workers, queued, decisions: this.recentDecisions(12).map(d => ({ ...d, observations: d.observations ? JSON.parse(d.observations) as string[] : null, assumptions: d.assumptions ? JSON.parse(d.assumptions) as string[] : null, reconsider: d.reconsider ? JSON.parse(d.reconsider) as Reconsider : null, agent: d.agent ? JSON.parse(d.agent) as RecoveryAgent : null })),
      events: this.pendingEvents(), needs: this.needsCoordination(),
      // ch-0012 p3: open transfers, with or without a job: who holds the move and what it waits for.
      transfers: await Promise.all(this.openTransfers().map(async x => {
        const ref = { workflow: x.workflow, run: x.run }
        const rec = await this.workspace(x.workspace).then(ws => readRun(ws, ref)).then(r => r.record ?? null).catch(() => null)
        const t = rec?.transfers?.[x.transfer]
        const cp = t ? this.sourceCheckpoint(x.workspace, ref, t) : null
        const nx = t ? transferNext(t) : null
        return { workspace: x.workspace, workflow: x.workflow, run: x.run, transfer: x.transfer, uid: x.uid, node: x.node, from: x.source, to: x.target, phase: t?.phase ?? x.phase, since: x.since, reason: t?.reason ?? null, holder: nx?.holder ?? null, next: nx?.text ?? null,
          checkpoint: cp ? { id: cp.id, state: cp.state, error: cp.error } : null, placement: rec ? placementOf(rec).revision : null, awaitingDecision: this.transfersAwaitingDecision().some(y => y.uid === x.uid) }
      })) }
  }

  // ---- views ------------------------------------------------------------------------------

  // One heartbeat per worker (p7), keyed by the worker id. A remote worker
  // sends its offer and facts with it, so the views say what it can do.
  // `offer.facts.load` (improve_wfrun p4): what the executor measured of its
  // host now; kept with the heartbeat as evidence for coordination. A worker
  // heard from again after silence is an event for warden.
  heartbeat(worker: string, pid: number, detail: string, offer?: { offer?: HostOffer; facts?: WorkerFacts }) {
    const cfg = this.workers()
    if (!cfg.workers[worker]) throw new RequestError(404, `worker "${worker}" is not a worker of this area`, { code: 'worker-unknown' })
    // p10: the follower's state is rebuilt from its allowlisted fields; an older worker's raw reason is never stored.
    if (offer?.facts && 'update' in offer.facts) offer = { ...offer, facts: { ...offer.facts, update: safeWorkerUpdate(offer.facts.update) } }
    this.tx(() => {
      const before = this.one<{ at: string; offer: string | null; seen_state: string | null }>('SELECT at, offer, seen_state FROM heartbeat WHERE name = ?', worker)
      let merged = offer ? JSON.stringify(offer) : null
      // The load alone, from a local executor that offers nothing else here, joins the kept offer.
      if (offer && !offer.offer && before?.offer) { try { const kept = JSON.parse(before.offer) as { offer?: HostOffer; facts?: WorkerFacts }; merged = JSON.stringify({ ...kept, facts: { ...kept.facts, ...offer.facts } }) } catch { /* keep the new one */ } }
      // A full report that says nothing of the node's project services keeps what its last services pass reported.
      else if (offer?.facts && offer.facts.services === undefined && before?.offer) { try { const kept = JSON.parse(before.offer) as { facts?: WorkerFacts }; if (kept.facts?.services) merged = JSON.stringify({ ...offer, facts: { ...offer.facts, services: kept.facts.services } }) } catch { /* keep the new one */ } }
      this.run('INSERT INTO heartbeat (name, at, pid, detail, offer, seen_state) VALUES (?, ?, ?, ?, ?, \'available\') ON CONFLICT(name) DO UPDATE SET at = excluded.at, pid = excluded.pid, detail = excluded.detail, offer = coalesce(excluded.offer, heartbeat.offer), seen_state = \'available\'', worker, now(), pid, detail, merged)
      if (cfg.coordination && before?.seen_state !== 'available') this.event('worker-available', { worker, detail: before ? `${worker} reports again (last heard ${before.at})` : `${worker} reports for the first time` })
    })
    for (const [agent, check] of Object.entries(offer?.facts?.agentLogin ?? {})) {
      if (check && typeof check.ok === 'boolean' && typeof check.at === 'string') this.loginChecked(worker, agent, check)
    }
  }

  // ---- the gate (worker_gate p1, docs/workers.md *Accepting new runs*) --------------------------------

  // A remote worker's gate, or null (never switched: accepting). The local worker has none.
  gate(worker: string): WorkerGate | null {
    if (!this.isRemote(worker)) return null
    const r = this.one<{ accepting: number; since: string; by: string; reason: string | null }>('SELECT accepting, since, by, reason FROM gate WHERE worker = ?', worker)
    return r ? { accepting: !!r.accepting, since: r.since, by: r.by, reason: r.reason } : null
  }

  // A person opens or closes a remote worker to new runs. Coordination hears it once per change.
  setGate(worker: string, accepting: boolean, by: string, reason: string | null = null): WorkerState {
    const cfg = this.workers()
    if (!cfg.workers[worker]) throw new RequestError(404, `worker "${worker}" is not a worker of this area (${Object.keys(cfg.workers).sort().join(', ')})`, { code: 'worker-unknown' })
    if (!this.isRemote(worker)) throw new RequestError(400, `worker "${worker}" is the coordinator's host; it has no gate and always accepts`, { code: 'gate-local' })
    this.tx(() => {
      const before = this.gate(worker)
      if ((before?.accepting ?? true) === accepting) return
      const at = now()
      this.run('INSERT INTO gate (worker, accepting, since, by, reason) VALUES (?, ?, ?, ?, ?) ON CONFLICT(worker) DO UPDATE SET accepting = excluded.accepting, since = excluded.since, by = excluded.by, reason = excluded.reason',
        worker, accepting ? 1 : 0, at, by, reason)
      if (cfg.coordination) this.event(accepting ? 'worker-available' : 'worker-degraded', { worker, detail: accepting
        ? `${worker}: opened to new runs by ${by}${reason ? ` (${reason})` : ''}; its waiting work can start again`
        : `${worker}: closed to new runs by ${by}${reason ? ` (${reason})` : ''} (the gate); runs it already worked on go on; place a waiting run elsewhere where its placement is not a person's` })
    })
    return this.workersState().find(w => w.id === worker)!
  }

  // ---- agent health (failure_farming p3, docs/workers.md *Agent login*) ------------------------------

  health(worker: string, agent: string): AgentHealth | null {
    const r = this.one<{ worker: string; agent: string; ok: number; reason: string; since: string; by: string; attempt: string | null; checked: string | null }>('SELECT * FROM health WHERE worker = ? AND agent = ?', worker, agent)
    return r ? { ...r, ok: !!r.ok } : null
  }

  healthOf(worker: string): AgentHealth[] {
    return this.all<{ worker: string; agent: string; ok: number; reason: string; since: string; by: string; attempt: string | null; checked: string | null }>('SELECT * FROM health WHERE worker = ? ORDER BY agent', worker).map(r => ({ ...r, ok: !!r.ok }))
  }

  // The agent's login is lost on the worker: from an `auth` end (by wfe) or a failing check (by the worker).
  // Its queued work for that agent waits; coordination hears `worker-degraded` once per episode.
  markLoginLost(worker: string, agent: string, reason: string, by: string, attempt: string | null = null, checked: string | null = null) {
    const h = this.health(worker, agent)
    if (h && !h.ok) { if (checked) this.run('UPDATE health SET checked = ? WHERE worker = ? AND agent = ?', checked, worker, agent); return }
    const at = now()
    this.run('INSERT INTO health (worker, agent, ok, reason, since, by, attempt, checked) VALUES (?, ?, 0, ?, ?, ?, ?, ?) ON CONFLICT(worker, agent) DO UPDATE SET ok = 0, reason = excluded.reason, since = excluded.since, by = excluded.by, attempt = excluded.attempt, checked = excluded.checked',
      worker, agent, reason, at, by, attempt, checked)
    if (this.workers().coordination) this.event('worker-degraded', { worker, attempt, detail: `${worker}: the ${agent} login is lost (${reason}); its queued ${agent} work waits; place a waiting run elsewhere where its placement is not a person's` })
  }

  // The worker's own check. A failing one marks the login lost without waiting for a run to die; a passing one
  // made after the loss was marked clears it and continues the runs WFE handed off for it.
  loginChecked(worker: string, agent: string, check: AgentLoginCheck) {
    if (!check.ok) return this.markLoginLost(worker, agent, `the login check failed: ${check.detail || 'not logged in'}`, worker, null, check.at)
    const h = this.health(worker, agent)
    if (!h) return
    this.run('UPDATE health SET checked = ? WHERE worker = ? AND agent = ?', check.at, worker, agent)
    if (h.ok || !(Date.parse(check.at) > Date.parse(h.since))) return
    const at = now()
    this.run('UPDATE health SET ok = 1, reason = ?, since = ?, by = ?, attempt = NULL WHERE worker = ? AND agent = ?', `the login check passed at ${check.at}`, at, worker, worker, agent)
    if (this.workers().coordination) this.event('worker-available', { worker, detail: `${worker}: the ${agent} login is back (check at ${check.at}); its ${agent} work can start again` })
    void this.continueLogin(worker, h.since).catch(() => null)
  }

  // The runs WFE handed to a person for a lost login on this worker are continued, once each (a run WFE
  // already continued once for this node stays with the person). A hand-off by anyone else is never lifted here.
  async continueLogin(worker: string, since: string): Promise<string[]> {
    const done: string[] = []
    const runs = this.all<{ workspace: string; workflow: string; run: string }>('SELECT DISTINCT workspace, workflow, run FROM attempts WHERE state = \'ended\' AND coalesce(worker, ?) = ? AND ended >= ?', this.localWorker, worker, since)
    for (const r of runs) {
      try {
        const ws = await this.workspace(r.workspace)
        const ref = { workflow: r.workflow, run: r.run }
        const rec = (await readRun(await runSpace(ws, ref), ref)).record
        const hold = rec?.control.hold
        const cause = hold?.cause?.code === 'process' ? hold.cause : null
        if (!rec || !hold?.handoff || hold.handoff.by !== 'wfe' || cause?.kind !== 'auth' || cause.worker !== worker || !rec.control.last || loginContinued(rec, worker)) continue
        const attempt = rec.control.last.id
        await this.recover(ws, ref, { incident: loginIncident(worker, attempt), attempt, reason: `login restored on ${worker}`, by: 'wfe', via: 'exec' })
        done.push(`${r.workspace}:${runKey(ref)}`)
      } catch { /* left with the person; the hand-off's command still works */ }
    }
    return done
  }

  // What a node's services pass left (fixes/project-services): kept with its
  // facts, without touching when it was last heard. A node that never
  // reported a heartbeat has no row yet; its next pass reports again.
  reportServices(worker: string, services: import('../shared/services.ts').ServiceReport[]) {
    if (!this.workers().workers[worker]) throw new RequestError(404, `worker "${worker}" is not a worker of this area`, { code: 'worker-unknown' })
    this.tx(() => {
      const before = this.one<{ offer: string | null }>('SELECT offer FROM heartbeat WHERE name = ?', worker)
      if (!before) return
      let kept: { offer?: HostOffer; facts?: WorkerFacts } = {}
      try { kept = before.offer ? JSON.parse(before.offer) as typeof kept : {} } catch { kept = {} }
      this.run('UPDATE heartbeat SET offer = ? WHERE name = ?', JSON.stringify({ ...kept, facts: { ...kept.facts, services } }), worker)
    })
  }

  // The local worker's state: what "the executor" meant before p7, and what
  // the dashboard and the watchdog read.
  // Which nodes performed each workspace's attempts lately (bette_gui p1): per workspace, the workers of the
  // attempts begun in the last `days`, most attempts first. Where a project's runs are really performed: a run
  // placed by default may be moved by coordination (`run.assign`), which no declaration shows.
  recentWorkers(days = 14): Map<string, { node: string; attempts: number; last: string }[]> {
    const since = new Date(Date.now() - days * 86_400_000).toISOString()
    const out = new Map<string, { node: string; attempts: number; last: string }[]>()
    for (const r of this.all<{ workspace: string; node: string; attempts: number; last: string }>('SELECT workspace, coalesce(worker, ?) AS node, COUNT(*) AS attempts, MAX(began) AS last FROM attempts WHERE began >= ? GROUP BY workspace, node ORDER BY attempts DESC, last DESC', this.workers().default, since)) {
      out.set(r.workspace, [...(out.get(r.workspace) ?? []), { node: r.node, attempts: r.attempts, last: r.last }])
    }
    return out
  }

  executorState(): { state: 'available' | 'unavailable' | 'unknown'; detail?: string; at?: string } {
    const w = this.workersState().find(x => x.id === this.localWorker)!
    if (!w.at) return { state: 'unknown', detail: 'the executor has never reported on this host' }
    return w.state === 'available' ? { state: 'available', detail: w.detail, at: w.at } : { state: 'unavailable', detail: `${w.id} last reported ${Math.round(w.ageSeconds ?? 0)} s ago`, at: w.at }
  }

  // Every worker (p7): when it last reported (`unavailable` past 45 s: contact
  // is lost, which is not a statement about its processes), what it holds,
  // what waits for it and what it offered.
  workersState(): WorkerState[] {
    const cfg = this.workers()
    const ours = codeVersion().release?.agdevworld ?? null
    return Object.values(cfg.workers).map(w => {
      const hb = this.one<{ name: string; at: string; pid: number | null; detail: string; offer: string | null }>('SELECT * FROM heartbeat WHERE name = ?', w.id)
      const age = hb ? (Date.now() - Date.parse(hb.at)) / 1000 : null
      const open = this.all<AttemptRow>('SELECT * FROM attempts WHERE state != \'ended\' AND worker = ? ORDER BY began', w.id)
      const busy = open.find(a => !a.lane || a.lane === DEFAULT_LANE) ?? null
      const extra = open.filter(a => a !== busy)
      const jobs = this.all<JobRow>('SELECT * FROM jobs WHERE state = \'queued\' AND coalesce(worker, ?) = ? ORDER BY id', cfg.default, w.id)
      const offered = hb?.offer ? JSON.parse(hb.offer) as { offer?: HostOffer; facts?: WorkerFacts } : null
      // p10: an update stored before the coordinator rebuilt it on receipt is rebuilt again for every view.
      if (offered?.facts && 'update' in offered.facts) offered.facts = { ...offered.facts, update: safeWorkerUpdate(offered.facts.update) }
      const state = !hb ? 'unknown' as const : age! < 45 ? 'available' as const : 'unavailable' as const
      const awaiting = jobs.filter(j => !j.decision).length, deferred = jobs.filter(j => j.decision === 'defer').length
      const health = this.healthOf(w.id)
      const lost = health.filter(h => !h.ok)
      const degraded = lost.length ? lost.map(h => `the ${h.agent} login is lost (${h.reason}; since ${h.since})`).join('; ') : null
      const gate = w.local ? null : this.gate(w.id)
      const accepting = gate?.accepting ?? true
      const detail = `${w.id}${accepting ? '' : ' (closed to new runs)'}${degraded ? ` (degraded: ${degraded})` : ''}${busy ? `; executing ${busy.workflow}/${busy.run} (${busy.id})` : '; idle'}${extra.map(a => `; ${a.lane ?? DEFAULT_LANE} lane: ${a.workflow}/${a.run} (${a.id})`).join('')}${jobs.length ? `; ${jobs.length} queued${awaiting ? ` (${awaiting} awaiting a decision)` : ''}${deferred ? ` (${deferred} deferred)` : ''}` : ''}`
      // bette_gui p1: the host name a browser reaches the node by: the setting's, else this host's for the local node, else what the worker reports.
      return { id: w.id, label: w.label, local: w.local, default: cfg.default === w.id, address: w.address ?? (w.local ? hostname() : offered?.facts?.address || null), state, at: hb?.at ?? null, ageSeconds: age, pid: hb?.pid ?? null, reported: hb?.detail ?? null, detail,
        busy: busy ? { attempt: busy.id, workspace: busy.workspace, workflow: busy.workflow, run: busy.run, state: busy.state, stopRequested: busy.stop_requested } : null,
        slots: open.map(a => ({ attempt: a.id, workspace: a.workspace, workflow: a.workflow, run: a.run, state: a.state, stopRequested: a.stop_requested, lane: a.lane ?? DEFAULT_LANE, decision: a.decision })),
        lanes: [...w.lanes], coordination: !!cfg.coordination && cfg.coordination.worker === w.id,
        queued: jobs.map(j => ({ id: j.id, workspace: j.workspace, workflow: j.workflow, run: j.run, kind: j.kind, note: j.note, decision: j.decision, deferUntil: j.defer_until })),
        profiles: offered?.offer?.profiles ? Object.keys(offered.offer.profiles).sort() : null, facts: offered?.facts ?? null, load: offered?.facts?.load ?? null,
        ...((release: string | null) => ({ release, coordinatorRelease: ours, releaseDiffers: release && ours ? release !== ours : null }))(w.local ? ours : offered?.facts?.release ?? null),
        update: w.local ? null : offered?.facts?.update ?? null, health, degraded, gate, accepting,
        ...this.managedOf(w.id, offered?.facts?.managed ?? null) }
    })
  }

  // ---- managed processes (fixes/stall p5, docs/workers.md *Managed processes*) ---------------------

  // Durable managed processes of a worker not ended, or ended with their result not yet recorded.
  outstandingProcesses(worker: string): ProcessRow[] {
    return this.all<ProcessRow>('SELECT * FROM processes WHERE worker = ? AND scope = \'durable\' AND (state != \'ended\' OR delivered IS NULL) ORDER BY reported', worker)
  }
  private managedOf(worker: string, facts: ManagedFacts | null): Pick<WorkerState, 'managed' | 'durableJobs'> {
    const durable = this.outstandingProcesses(worker).map(p => ({ id: p.id, scope: p.scope, name: p.name, state: p.state, workspace: p.workspace, workflow: p.workflow, run: p.run, node: p.node, deadline: p.deadline,
      resources: p.resources ? JSON.parse(p.resources) as Record<string, unknown> : null, outcome: p.outcome, cleanup: p.cleanup, reported: p.reported }))
    const attempt = (facts?.instances ?? []).filter(i => i.scope === 'attempt' && i.state !== 'ended').map(i => ({ id: i.id, scope: i.scope, name: i.name ?? null, state: i.state, workspace: i.owner?.workspace ?? null, workflow: i.owner?.workflow ?? null,
      run: i.owner?.run ?? null, node: i.owner?.node ?? null, deadline: i.deadline ?? null, resources: i.resources ?? null, outcome: null, cleanup: null, reported: facts?.at ?? null }))
    const caps = facts?.capabilities as { durable?: boolean } | null | undefined
    return { managed: [...durable, ...attempt], durableJobs: facts ? !!caps?.durable : null }
  }
  // A worker's report of its durable managed processes and their ended results: each result is recorded in its run
  // once by its receipt (process.result) and continues the run (ExecStore.continue: never a held or cancelled one);
  // each instance's latest state is kept for views and admission. Answers the results it recorded (the worker then
  // stops sending them) and the stops it should carry out: the run cancelled or completed, the node no longer
  // waiting on it, or a stop requested in the record (process.stop).
  // fixes/ch0010 p2: `obligations` are those stops, structured (ag.process-stop.v1: handle, worker, the launch the run
  // bound, the run's creation UID, cause, a stable receipt); a p2 worker applies them only to the matching record.
  // `stops` (handle → reason) keeps the lifecycle causes for a worker before p2; an agent's or a person's recorded
  // stop is sent only as an obligation, never as an unchecked handle.
  async processSync(worker: string, report: { instances?: ManagedSummary[]; results?: ManagedDelivery[]; repairs?: RepairReport[]; refusals?: { id: string; receipt: string; code: string; detail?: string }[] }): Promise<{ acks: { id: string; receipt: string }[]; stops: Record<string, string>; obligations: ProcessStopObligation[]; notes: string[]; repairAcks: { id: string; receipt: string }[] }> {
    const notes: string[] = []
    const acks: { id: string; receipt: string }[] = []
    // fixes/stall p6: the outcomes of guarded cleanup repairs, recorded once by receipt; acknowledged so the worker may
    // prune its receipt. An outcome for a receipt this store never requested is acknowledged and noted, never credited.
    const repairAcks: { id: string; receipt: string }[] = []
    for (const r of report.repairs ?? []) {
      if (typeof r?.id !== 'string' || typeof r.receipt !== 'string') continue
      const row = this.one<CleanupRepairRow>('SELECT * FROM process_repairs WHERE receipt = ?', r.receipt)
      if (!row) notes.push(`${r.id}: repair ${r.receipt} was not requested here; its outcome is kept on ${worker} as evidence only`)
      else if (row.worker !== worker || row.handle !== r.id) { notes.push(`${r.id}: repair ${r.receipt} belongs to ${row.worker}/${row.handle}; refused`); continue }
      else if (row.state !== 'done') this.run('UPDATE process_repairs SET state = \'done\', outcome = ?, code = NULL, detail = ?, updated = ? WHERE receipt = ?',
        JSON.stringify({ result: r.result ?? null, action: r.action ?? null, cleanup: r.cleanup ?? null, before: r.before ?? null, after: r.after ?? null, at: r.at ?? null, generation: r.generation ?? null, revision: r.revision ?? null }),
        `${r.action ?? '?'} → ${r.result ?? '?'}`, now(), r.receipt)
      repairAcks.push({ id: r.id, receipt: r.receipt })
    }
    for (const r of report.refusals ?? []) {
      const row = typeof r?.receipt === 'string' ? this.one<CleanupRepairRow>('SELECT * FROM process_repairs WHERE receipt = ?', r.receipt) : null
      if (row && row.worker === worker && row.state === 'requested') this.run('UPDATE process_repairs SET state = \'refused\', code = ?, detail = ?, updated = ? WHERE receipt = ?', String(r.code ?? 'refused'), String(r.detail ?? '').slice(0, 500), now(), r.receipt)
    }
    const stops: Record<string, string> = {}
    const obligations: ProcessStopObligation[] = []
    const { creationOf } = await import('./observe.ts')
    const at = now()
    const records = new Map<string, Promise<{ ws: Awaited<ReturnType<ExecStore['workspace']>>; ref: RunRef; record: RunRecord } | null>>()
    const recordOf = (o: ManagedSummary['owner']) => {
      if (!o?.workspace || !o.workflow || !o.run) return Promise.resolve(null)
      const key = `${o.workspace}:${o.workflow}/${o.run}`
      if (!records.has(key)) records.set(key, (async () => {
        try {
          const ws = await this.workspace(o.workspace!)
          const ref = { workflow: o.workflow!, run: o.run! }
          const record = (await readRun(ws, ref)).record
          return record ? { ws, ref, record } : null
        } catch { return null }
      })())
      return records.get(key)!
    }
    const upsert = (i: ManagedSummary, delivered: string | null) => this.run(`INSERT INTO processes (id, worker, workspace, workflow, run, node, scope, name, state, revision, deadline, resources, outcome, cleanup, progress, delivered, reported)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET state = excluded.state, revision = excluded.revision, outcome = excluded.outcome, cleanup = excluded.cleanup,
      progress = excluded.progress, delivered = coalesce(processes.delivered, excluded.delivered), reported = excluded.reported WHERE processes.worker = excluded.worker`,
      i.id, worker, i.owner?.workspace ?? null, i.owner?.workflow ?? null, i.owner?.run ?? null, i.owner?.node ?? null, i.scope, i.name ?? null, i.state, i.revision ?? null, i.deadline ?? null,
      i.resources ? JSON.stringify(i.resources) : null, i.outcome?.work ?? null, (i as { cleanupNow?: { state?: string } }).cleanupNow?.state ?? i.cleanup?.state ?? null, i.progress ?? null, delivered, at)
    for (const i of report.instances ?? []) {
      if (i.scope !== 'durable' || typeof i.id !== 'string') continue
      upsert(i, null)
      const got = await recordOf(i.owner)
      const p = got?.record.processes?.[i.id]
      if (!got || !p) { if (i.state !== 'ended') notes.push(`${i.id}: no run records it; left to its deadline`); continue }
      if (p.worker !== worker) { notes.push(`${i.id}: registered for ${p.worker}, not ${worker}; ignored`); continue }
      const r = got.record
      const uid = runUid(r, creationOf(r))
      const ln = (i as { launch?: string }).launch
      // A recreated run under the same name, or another launch under the same handle, is not this reservation.
      if (i.owner?.uid && i.owner.uid !== uid) { notes.push(`${i.id}: reported for run ${i.owner.uid}, the record is ${uid}; ignored`); continue }
      if (ln && p.launch && ln !== p.launch) { notes.push(`${i.id}: launch ${ln} is not the run's ${p.launch}; ignored`); continue }
      const n = r.nodes[p.node]
      const cause = r.cancelled ? 'run-cancelled' : r.execution.state === 'completed' ? 'run-completed' : p.stop ? 'requested' : n?.state === 'cancelled' ? 'node-cancelled' : null
      const why = r.cancelled ? `the run was cancelled by ${r.cancelled.by}`
        : r.execution.state === 'completed' ? 'the run is completed'
          : p.stop ? `stop requested by ${p.stop.by}: ${p.stop.reason}`
            : n?.state === 'cancelled' ? `node ${p.node} was cancelled`
              : null
      if (why && cause && i.state !== 'ended') {
        if (cause !== 'requested') stops[i.id] = why
        obligations.push({ schema: 'ag.process-stop.v1', id: i.id, worker, launch: p.launch ?? p.stop?.launch ?? null, reservation: p.receipt, runUid: uid, cause, reason: why.slice(0, 300),
          receipt: `process-stop:${i.id}:${cause === 'requested' ? p.stop!.seq : cause}` })
      }
      if (i.state !== 'ended' && ((i.state === 'running' && p.state === 'registered') || (ln && !p.launch))) {
        await runOp(got.ws, got.ref, { op: 'process.observe', process: i.id, status: i.state === 'running' ? 'running' : i.state, detail: `supervised on ${worker} (${i.containment?.kind ?? 'unknown containment'})`, ...(ln ? { launch: ln } : {}) } as never, { by: `worker ${worker}`, via: 'worker' }).catch(e => notes.push(`${i.id}: observation not recorded: ${(e as Error).message}`))
      }
    }
    for (const d of report.results ?? []) {
      const receipt = d.result?.receipt
      if (typeof d.id !== 'string' || typeof receipt !== 'string' || receipt !== `process-result:${d.id}`) { notes.push(`${String(d.id)}: a result without its receipt; ignored`); continue }
      const got = await recordOf(d.owner)
      const p = got?.record.processes?.[d.id]
      if (!got || !p) { notes.push(`${d.id}: no run records it; its result stays on ${worker}`); continue }
      if (p.worker !== worker) { notes.push(`${d.id}: registered for ${p.worker}, not ${worker}; its result is refused`); continue }
      if (d.owner?.uid && d.owner.uid !== runUid(got.record, creationOf(got.record))) { notes.push(`${d.id}: its result belongs to run ${d.owner.uid}, not this record's; refused`); continue }
      const o = d.result.outcome ?? { work: 'unknown' }
      const files = d.result.outputs?.files ?? []
      if (!p.result) {
        try {
          await runOp(got.ws, got.ref, { op: 'process.result', process: d.id, work: o.work, exit: o.exit ?? null, detail: o.detail ?? '', cleanup: d.result.cleanup?.state ?? 'unknown', outputs: files.slice(0, 2000),
            missing: d.result.outputs?.missing ?? [], count: files.length, receipt } as never, { by: `worker ${worker}`, via: 'worker' })
        } catch (e) {
          if ((e as { code?: string }).code !== 'process-result-exists') { notes.push(`${d.id}: result not recorded: ${(e as Error).message}`); continue }
        }
        const c = await this.continue(got.ws, got.ref).catch(e => ({ job: null, why: (e as Error).message }))
        notes.push(`${d.id}: result ${o.work} recorded in ${runKey(got.ref)}; ${c.job ? `job ${c.job.id} continues it` : `not continued now: ${c.why}`}`)
      }
      upsert(d, at)
      this.run('UPDATE processes SET delivered = coalesce(delivered, ?) WHERE id = ?', at, d.id)
      acks.push({ id: d.id, receipt })
    }
    return { acks, stops, obligations, notes, repairAcks }
  }

  // ---- guarded cleanup repairs (fixes/stall p6, docs/workers.md *Managed processes*) ---------------------

  cleanupRepairs(worker?: string): CleanupRepairRow[] {
    return worker ? this.all<CleanupRepairRow>('SELECT * FROM process_repairs WHERE worker = ? ORDER BY requested', worker) : this.all<CleanupRepairRow>('SELECT * FROM process_repairs ORDER BY requested')
  }
  // A recovery attempt's request, already authorized by the caller (cli/cmd-process.ts). One receipt per incident and
  // immutable target: the same payload returns the same row; another expected revision is refused unless the earlier
  // request was refused as stale (then the same receipt is asked again on the fresh inspection). A finished repair
  // is never asked again automatically.
  requestCleanup(o: { incident: string; worker: string; handle: string; launch: string; expectRevision: number; reason: string; actor: Record<string, unknown> }): { row: CleanupRepairRow; duplicate: boolean } {
    const receipt = `cleanup:${o.incident}:${o.worker}/${o.handle}#${o.launch}`
    const at = now()
    const until = new Date(Date.now() + 600_000).toISOString()
    const prior = this.one<CleanupRepairRow>('SELECT * FROM process_repairs WHERE receipt = ?', receipt)
    if (prior) {
      if (prior.expect_revision === o.expectRevision && prior.state !== 'refused') return { row: prior, duplicate: true }
      if (prior.state === 'refused' && ['revision', 'expired', 'stale', 'busy'].includes(prior.code ?? '')) {
        this.run('UPDATE process_repairs SET expect_revision = ?, reason = ?, actor = ?, state = \'requested\', code = NULL, detail = NULL, requested = ?, valid_until = ?, dispatched = NULL, tries = tries + 1, updated = ? WHERE receipt = ?',
          o.expectRevision, o.reason.slice(0, 1000), JSON.stringify(o.actor), at, until, at, receipt)
        return { row: this.one<CleanupRepairRow>('SELECT * FROM process_repairs WHERE receipt = ?', receipt)!, duplicate: false }
      }
      throw new RequestError(409, `${receipt} was already requested at revision ${prior.expect_revision} (${prior.state}${prior.code ? `: ${prior.code}` : ''}); a changed request is refused. Inspect again and report what you found`, { code: 'receipt-conflict', receipt, state: prior.state })
    }
    this.run('INSERT INTO process_repairs (receipt, incident, worker, handle, launch, expect_revision, reason, actor, state, requested, valid_until, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'requested\', ?, ?, ?)',
      receipt, o.incident, o.worker, o.handle, o.launch, o.expectRevision, o.reason.slice(0, 1000), JSON.stringify(o.actor), at, until, at)
    return { row: this.one<CleanupRepairRow>('SELECT * FROM process_repairs WHERE receipt = ?', receipt)!, duplicate: false }
  }
  // What this worker is asked to repair now (its heartbeat answer). Checked again here, at dispatch: the request is
  // still valid, and the worker's latest inspection shows the same launch at the expected revision (or our own claim).
  // A stale or changed target is refused here and never dispatched; a replacement worker has no such launch.
  cleanupsDue(worker: string): { receipt: string; handle: string; launch: string; expectRevision: number; incident: string; reason: string; validUntil: number }[] {
    let rows: CleanupRepairRow[]
    try { rows = this.all<CleanupRepairRow>('SELECT * FROM process_repairs WHERE worker = ? AND state = \'requested\'', worker) } catch { return [] }
    if (!rows.length) return []
    const hb = this.one<{ offer: string | null }>('SELECT offer FROM heartbeat WHERE name = ?', worker)
    const facts = hb?.offer ? (JSON.parse(hb.offer) as { facts?: WorkerFacts }).facts : undefined
    const inst = (facts?.managed?.instances ?? []) as (ManagedSummary & { launch?: string; repair?: { receipt?: string } })[]
    const out = []
    for (const r of rows) {
      const refuse = (code: string, detail: string) => this.run('UPDATE process_repairs SET state = \'refused\', code = ?, detail = ?, updated = ? WHERE receipt = ?', code, detail, now(), r.receipt)
      if (Date.parse(r.valid_until) < Date.now()) { refuse('expired', `not carried out before ${r.valid_until}`); continue }
      const x = inst.find(i => i.id === r.handle)
      if (x && x.launch && x.launch !== r.launch) { refuse('launch', `${r.handle} is launch ${x.launch} on ${worker} now, not ${r.launch}`); continue }
      if (x && x.repair?.receipt !== r.receipt && typeof x.revision === 'number' && x.revision !== r.expect_revision) { refuse('revision', `${r.handle} moved to revision ${x.revision} before dispatch (expected ${r.expect_revision}); inspect again`); continue }
      if (!r.dispatched) this.run('UPDATE process_repairs SET dispatched = ?, updated = ? WHERE receipt = ?', now(), now(), r.receipt)
      out.push({ receipt: r.receipt, handle: r.handle, launch: r.launch, expectRevision: r.expect_revision, incident: r.incident, reason: r.reason, validUntil: Date.parse(r.valid_until) / 1000 })
    }
    return out
  }

  // ---- observation (observer p3, docs/observation.md) -----------------------------------

  // Reads in one SQLite read transaction, so the rows of one look agree
  // with each other (WAL: a snapshot, no write lock).
  readSnapshot<T>(f: () => T): T {
    named('exec store', 'a read transaction', () => this.db.exec('BEGIN'))
    try { return f() } finally { try { this.db.exec('COMMIT') } catch { /* nothing to commit */ } }
  }

  // The host facts of the whole queue: the attempt holding the slot, the
  // queued and claimed jobs in claim order, and the heartbeat.
  // `busy` and `heartbeat` are the local worker's (what they were before
  // p7; `busy` is its default lane's slot, p8); `slots` has every open
  // attempt of every lane, `workers` every worker.
  queueView(): { busy: AttemptRow | null; slots: AttemptRow[]; jobs: JobRow[]; heartbeat: { name: string; at: string; pid: number | null; detail: string } | null; workers: WorkerState[] } {
    const local = this.localWorker
    return this.readSnapshot(() => ({
      busy: this.one<AttemptRow>('SELECT * FROM attempts WHERE state != \'ended\' AND coalesce(worker, ?) = ? AND coalesce(lane, ?) = ? ORDER BY began LIMIT 1', local, local, DEFAULT_LANE, DEFAULT_LANE) ?? null,
      slots: this.all<AttemptRow>('SELECT * FROM attempts WHERE state != \'ended\' ORDER BY began'),
      jobs: this.all<JobRow>('SELECT * FROM jobs WHERE state IN (\'queued\', \'claimed\') ORDER BY id'),
      heartbeat: this.one<{ name: string; at: string; pid: number | null; detail: string }>('SELECT name, at, pid, detail FROM heartbeat WHERE name = ?', local) ?? null,
      workers: this.workersState(),
    }))
  }

  // Attempts in a time window (big_long_task p7, docs/workers.md "Attempts in a window"): every attempt
  // that overlaps [from, to) — begun before `to` and not ended before `from`, so one begun before the window
  // and still open, or ended inside it, is included — in (began, id) order, a page at a time. `after` is the
  // previous page's `next` (`<began>|<id>`), stable while attempts are added (a new one begins after every
  // cursor). Only placement, identity, time and state; with the deciding coordination decision's reason, and
  // the jobs queued now (only on the first page). Nothing from logs is read.
  attemptsWindow(o: { from: string; to: string; after?: string | null; limit?: number }): AttemptsWindow {
    const limit = Math.max(1, Math.min(1000, Math.floor(o.limit ?? 500)))
    const fallback = this.workers().default
    const [afterBegan, afterId] = o.after ? [o.after.slice(0, o.after.lastIndexOf('|')), o.after.slice(o.after.lastIndexOf('|') + 1)] : [null, null]
    return this.readSnapshot(() => {
      const observed = new Date().toISOString()
      const where = 'a.began < ? AND (a.ended IS NULL OR a.ended >= ?)'
      const total = this.one<{ n: number }>(`SELECT COUNT(*) AS n FROM attempts a WHERE ${where}`, o.to, o.from)?.n ?? 0
      const rows = this.all<AttemptRow & { d_by: string | null; d_at: string | null; d_reason: string | null; d_action: string | null }>(
        `SELECT a.*, d.by AS d_by, d.at AS d_at, d.reason AS d_reason, d.action AS d_action FROM attempts a LEFT JOIN decisions d ON d.id = a.decision
         WHERE ${where}${afterBegan !== null ? ' AND (a.began > ? OR (a.began = ? AND a.id > ?))' : ''} ORDER BY a.began, a.id LIMIT ?`,
        o.to, o.from, ...(afterBegan !== null ? [afterBegan, afterBegan, afterId!] : []), limit + 1)
      const page = rows.slice(0, limit)
      const last = page[page.length - 1]
      const attempts = page.map(a => ({
        id: a.id, worker: a.worker ?? fallback, workspace: a.workspace, workflow: a.workflow, run: a.run, lane: a.lane ?? DEFAULT_LANE, job: a.job,
        state: a.state, began: a.began, ended: a.ended, outcome: a.outcome, stopRequested: a.stop_requested,
        decision: a.decision === null ? null : { id: a.decision, by: a.d_by, at: a.d_at, action: a.d_action, reason: a.d_reason },
      }))
      const queued = afterBegan !== null ? undefined : this.all<JobRow & { d_by: string | null; d_at: string | null; d_reason: string | null; d_worker: string | null; d_reconsider: string | null }>(
        `SELECT j.*, d.by AS d_by, d.at AS d_at, d.reason AS d_reason, d.worker AS d_worker, d.reconsider AS d_reconsider FROM jobs j LEFT JOIN decisions d ON d.id = j.decision_id
         WHERE j.state IN ('queued', 'claimed') ORDER BY j.id`).map(j => ({
        job: j.id, workspace: j.workspace, workflow: j.workflow, run: j.run, kind: j.kind, reason: j.reason, state: j.state, created: j.created,
        worker: j.worker, admission: (j.decision === 'start' ? 'admitted' : j.decision === 'defer' ? 'deferred' : 'awaiting') as 'admitted' | 'deferred' | 'awaiting', deferUntil: j.defer_until, note: j.note,
        decision: j.decision_id === null ? null : { id: j.decision_id, by: j.d_by, at: j.d_at, worker: j.d_worker, reason: j.d_reason, reconsider: j.d_reconsider ? JSON.parse(j.d_reconsider) as Reconsider : null },
      }))
      return { schema: 'ag.wfe-attempts.v1' as const, observed, from: o.from, to: o.to, total, attempts, next: rows.length > limit && last ? `${last.began}|${last.id}` : null, ...(queued ? { queued } : {}) }
    })
  }

  // One run's rows, read together.
  runRows(workspace: string, ref: RunRef): { attempts: AttemptRow[]; jobs: JobRow[]; checkpoints: CheckpointRow[]; integrations: IntegrationRow[] } {
    const w = [workspace, ref.workflow, ref.run] as const
    return this.readSnapshot(() => ({
      attempts: this.all<AttemptRow>('SELECT * FROM attempts WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY began', ...w),
      jobs: this.all<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY id', ...w),
      checkpoints: this.all<CheckpointRow>('SELECT * FROM checkpoints WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY id', ...w),
      integrations: this.all<IntegrationRow>('SELECT * FROM integrations WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY id', ...w),
    }))
  }

  // fixes/run-status-gaps: the latest recovery submitted about this run
  // since `since` (its hold), while that recovery run still has a queued or
  // claimed job or an open attempt. Null when none is on it now.
  recoveryOf(workspace: string, ref: RunRef, since: string): { run: string; state: 'queued' | 'working'; since: string } | null {
    const j = this.one<JobRow>('SELECT * FROM jobs WHERE subject = ? AND created >= ? ORDER BY id DESC LIMIT 1', `${workspace}:${ref.workflow}/${ref.run}`, since)
    if (!j) return null
    const w = [j.workspace, j.workflow, j.run] as const
    const live = this.one<AttemptRow>('SELECT * FROM attempts WHERE workspace = ? AND workflow = ? AND run = ? AND state != \'ended\' LIMIT 1', ...w)
    if (live) return { run: `${j.workspace}/${j.workflow}/${j.run}`, state: 'working', since: j.created }
    const queued = this.one<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? AND state IN (\'queued\', \'claimed\') LIMIT 1', ...w)
    return queued ? { run: `${j.workspace}/${j.workflow}/${j.run}`, state: 'queued', since: j.created } : null
  }
  setJobSubject(job: number, subject: string) { this.run('UPDATE jobs SET subject = ? WHERE id = ? AND subject IS NULL', subject, job) }

  // `activity` (p8/ex2, server/activity.ts): what the attempt's own log says,
  // observed only on the host that has the log (null elsewhere).
  async runView(workspace: string, ref: RunRef) {
    const rows = this.all<AttemptRow>('SELECT * FROM attempts WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY began', workspace, ref.workflow, ref.run)
    // A remote worker's process is not this host's to look at (p7); its log is
    // shipped here, so its activity is read like the local worker's.
    const attempts = await Promise.all(rows.map(async a => ({ ...a, baseline: undefined, response: undefined, alive: a.state === 'ended' ? false : this.localPid(a) ? alive(a.pid) : null,
      activity: this.localPid(a) || this.isRemote(a.worker) ? await activityOf(a.log) : null })))
    const jobs = this.all<JobRow>('SELECT * FROM jobs WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY id', workspace, ref.workflow, ref.run)
    const checkpoints = this.all<CheckpointRow>('SELECT * FROM checkpoints WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY id', workspace, ref.workflow, ref.run)
      .map(c => ({ ...c, baseline: undefined, steps: JSON.parse(c.steps) as RepoStep[] }))
    const integrations = this.integrations(workspace, ref).map(i => ({ ...i, steps: JSON.parse(i.steps) as IntegrationStep[] }))
    // improve_wfrun p4: how this host admits work, and warden's decisions about the run.
    const coordinated = !!this.workers().coordination
    const decisions = coordinated ? this.decisionsOf(workspace, ref, 20).map(d => ({ id: d.id, at: d.at, by: d.by, action: d.action, worker: d.worker, scope: d.scope, reason: d.reason, state: d.state, detail: d.detail, attempt: d.attempt, reconsider: d.reconsider })) : []
    // fixes/run-status-gaps: an open recovery about this run (its status says so while it is held).
    const recovery = this.recoveryOf(workspace, ref, '')
    // doer p3: the run's adherence, when it can be read.
    const { adherenceLine } = await import('./adherence.ts')
    const adherence = await this.workspace(workspace).then(ws => this.adherence(ws, ref)).then(a => ({ ...a, line: adherenceLine(a) })).catch(() => null)
    return { attempts, jobs, checkpoints, integrations, executor: this.executorState(), workers: this.workersState(), coordinated, decisions, recovery, adherence }
  }
}

// The method an attempt records (doer p1): the run's frozen one; a run created before it, builtin.
export function methodOfRun(r: RunRecord): { id: string; sha256: string } {
  const m = r.definition.method
  return m ? { id: m.id, sha256: m.sha256 } : { id: BUILTIN_ID, sha256: BUILTIN_METHOD_SHA }
}
import { BUILTIN_SHA as BUILTIN_METHOD_SHA } from './methods.ts'

// ---- scope node (doer p2, docs/execution-methods.md *Scope node*) ---------------------

// Which node an attempt of a scoped run is begun for: the node the job's input names (an answer's or a
// child's fact's waiting node, a review's node, a `node` job's node), else a node recorded as running,
// else the first ready node in graph order, else none.
export function claimNode(rec: RunRecord, receipt: string): string | null {
  const graph = graphOfState(rec)
  if (!graph) return null
  const open = (id: string | null | undefined): id is string => !!id && !!rec.nodes[id] && !['completed', 'cancelled'].includes(rec.nodes[id].state)
  // ch-0012 p3: a transfer's continuation begins with the transferred node, whatever the job's receipt.
  const t = activeTransfer(rec)
  if (t && (t.phase === 'assigned' || t.phase === 'launched') && open(t.node)) return t.node
  const m = /^(answer|delegation|review|node):[^/]+\/[^/]+\/[^/]+\/(.+)$/.exec(receipt)
  if (m) {
    const key = m[2].split('/')[0]
    const named = m[1] === 'answer' ? rec.questions[key]?.node : m[1] === 'delegation' ? rec.delegations?.[key]?.node : m[1] === 'review' ? rec.reviews?.[key]?.node : m[2].replace(/@\d+$/, '')
    if (open(named)) return named
  }
  return scopedNext(rec, graph)?.node ?? null
}

// The run branches' heads in the run's copy (the start of an attempt's commit range).
export async function runHeads(root: string, rec: RunRecord): Promise<AttemptHead[]> {
  const out: AttemptHead[] = []
  for (const r of rec.storage?.repositories ?? []) {
    if (!r.branch) continue
    const h = (await git(join(root, r.path), ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim()
    if (/^[0-9a-f]{7,64}$/.test(h)) out.push({ path: r.path, commit: h })
  }
  return out
}

// What the copy changed since an attempt's heads (committed or not, untracked included), before the
// checkpoint commits it: paths in all, inside the run folder, outside it, and a few of those outside.
export async function attemptChanges(root: string, rec: RunRecord, from: AttemptHead[]): Promise<AttemptChanges> {
  const own = `${runFolder(rec)}/`
  const subs = (rec.storage?.repositories ?? []).filter(r => r.path !== '.').map(r => r.path)
  const all = new Set<string>()
  for (const h of from) {
    const dir = h.path === '.' ? root : join(root, h.path)
    const prefix = h.path === '.' ? '' : `${h.path}/`
    const d = await git(dir, ['diff', '--name-only', h.commit, '--'])
    const u = await git(dir, ['status', '--porcelain', '--untracked-files=all'])
    const rels = [...(d.code === 0 ? d.stdout.split('\n') : []), ...(u.code === 0 ? u.stdout.split('\n').filter(l => l.length > 3).map(l => l.slice(3)) : [])].map(l => l.trim().replace(/^"|"$/g, '')).filter(Boolean)
    for (const rel of rels) {
      const p = `${prefix}${rel}`
      if ((h.path === '.' && subs.includes(p)) || p.startsWith('.local/') || rel.startsWith('.local/')) continue
      all.add(p)
    }
  }
  const paths = [...all].sort()
  const outside = paths.filter(p => !p.startsWith(own))
  return { from, paths: paths.length, run: paths.length - outside.length, outside: outside.length, sample: outside.slice(0, 8) }
}
import { graphOfState, runFolder, scopedNext, scopedRun, type AttemptChanges, type AttemptHead } from '../shared/run.ts'

// The brief of a scoped attempt (doer p2): its node and the rules in a few lines, the workflow in one
// screen, the node's brief in full, and for every completed node before it (graph order) the outcome,
// the hand-over, the artifacts, its report in full (the path alone over 8 KB) and the commit range of
// the attempt that completed it; then which attempts changed paths outside the run folder.
const REPORT_INLINE = 8 * 1024
async function scopedBrief(ctx: import('./access.ts').AccessContext, ws: Workspace, r: RunRecord, w: Workflow, own: string | null, given: import('../shared/run.ts').NodeGiven[], catalog: ReturnType<typeof catalogOf>): Promise<string[]> {
  const nb = await import('./nodeBrief.ts')
  const run = runKey(r)
  const m = r.definition.method!
  const graph = graphOfState(r)!
  const order = runGraphOrder(graph)
  const report = own && reportOf(own) in r.nodes ? reportOf(own) : null
  const steered = steeredMethod(m)
  const out: string[] = steered ? ['', `${m.id} (${m.title}): this conversation carries the whole run, one node per prompt. The agreement:`,
    '1. Each prompt names one node (Now: <node>); the system chose it and it is in the record (attempt.begin). The workflow below is yours to know; which node is done now is the prompt\'s to name.',
    `2. Do that node and its report, nothing of another node: a record about another node is refused (method-scope), and work for it waits for its prompt.`,
    '3. Then end your turn. The next prompt names the next node.',
    '', `This attempt is begun for ${own ? `node ${own}${report ? ` (and its report ${report})` : ''}` : 'no node: an input arrived while nothing is ready'}.`] : ['', `This attempt is begun for ${own ? `node ${own}${report ? ` (and its report ${report})` : ''}` : 'no node: an input arrived while nothing is ready'} — ${m.id} (${m.title}): one node per attempt, each in a session of its own. The system chose the node; it is in the record (attempt.begin).`,
    own ? `Record only about ${report ? `${own} and ${report}` : own}: anything about another node is refused (method-scope) — the next node is the next attempt's, begun for it by the system. Complete ${own} with --handover "<what the next agent must know that the outcome and the diff do not say: what was left, what to distrust, where to look>"${report ? `, then write and complete ${report}` : ''}, and end your turn.` : 'Acknowledge or answer what this attempt was begun for (below), adjust the run if that is what it asks, and end your turn. Start no node.']
  if (steered && !own) out.push('Acknowledge or answer what this attempt was begun for (below), adjust the run if that is what it asks, and end your turn. Start no node.')
  out.push(`Ready: ${r.execution.ready.join(', ') || '(none)'}; running: ${r.execution.active.join(', ') || '(none)'}; waiting: ${r.execution.waiting.map(x => x.node).join(', ') || '(none)'}.`)
  out.push(...nb.graphScreen(w, r, await nb.guideSizes(ctx, ws, r, w).catch(() => ({}))))
  // doer p3: the workflow whole — every node's brief in full, in graph order, recorded as given.
  if (steered) {
    const ids = nb.graphOrder(w).filter(id => w.nodes[id])
    out.push('', `Every node's brief (${ids.length}, graph order). They are the workflow you carry through; do each only when a prompt names it:`)
    for (const id of ids) {
      const b = await nb.nodeBriefOf(ctx, ws, r, w, id, { catalog }).catch(e => ({ text: `The brief of ${id} cannot be composed (${(e as Error).message}): agdev core run node ${run} ${id}.`, guide: undefined }))
      const g = (b as { guide?: { ref: string; sha256: string; bytes: number } }).guide
      given.push({ node: id, moment: 'ready', ...(g ? { guide: g } : {}) })
      out.push('', `### ${id} (${w.nodes[id].type}, ${r.nodes[id]?.state ?? 'pending'})`, '', b.text)
    }
  }
  // What came before: every completed node in graph order, the attempt that completed it, its range.
  const begins = r.history.filter(e => e.op === 'attempt.begin') as unknown as { attempt: string; node?: string | null; heads?: AttemptHead[]; seq: number }[]
  const headsAfter = (a: string): AttemptHead[] | null => { const i = begins.findIndex(b => b.attempt === a); return i >= 0 && begins[i + 1]?.heads?.length ? begins[i + 1].heads! : null }
  const rangeOf = (a: string | undefined): string | null => {
    const b = begins.find(x => x.attempt === a)
    if (!b?.heads?.length) return null
    const to = headsAfter(a!)
    const parts = b.heads.map(h => { const t = to?.find(x => x.path === h.path)?.commit; return t === h.commit ? null : `${h.path === '.' ? 'git' : `git -C ${h.path}`} log --stat ${h.commit.slice(0, 12)}..${t ? t.slice(0, 12) : 'HEAD'}` }).filter(Boolean)
    return parts.length ? parts.join('; ') : 'no commit (nothing changed)'
  }
  const doneBy = (id: string) => (r.history.filter(e => e.op === 'node.complete' && (e as { node?: string }).node === id).at(-1) as { attempt?: string } | undefined)?.attempt
  const before = order.filter(id => id !== own && id !== report && ['completed', 'cancelled'].includes(r.nodes[id]?.state) && !id.startsWith('_report.'))
  if (before.length) out.push('', `What the nodes before it recorded (${before.length}, graph order). The files and diffs are in your copy; read them only where a hand-over or a report points:`)
  for (const id of before) {
    const n = r.nodes[id]
    if (n.state === 'cancelled') { out.push('', `- ${id}: cancelled by ${n.cancellation?.by ?? '?'} — ${n.cancellation?.reason ?? ''}`); continue }
    const a = doneBy(id)
    out.push('', `- ${id} (${graph.nodes[id]?.type ?? '?'}${a ? `, attempt ${a}` : ''}): ${n.outcome?.text ?? '(no outcome)'}`)
    if (n.handover) out.push(`  Hand-over: ${n.handover.split('\n').join('\n  ')}`)
    const arts = (n.outcome?.artifacts ?? []).filter(p => p !== n.document?.path)
    if (arts.length) out.push(`  Artifacts: ${arts.join(', ')}`)
    const range = rangeOf(a)
    if (range) out.push(`  Commits: ${range}`)
    for (const docNode of [id, reportOf(id)]) {
      const d = r.nodes[docNode]?.state === 'completed' ? r.nodes[docNode].document : undefined
      if (!d) continue
      const text = d.bytes <= REPORT_INLINE ? await readFile(join(ws.root, d.path), 'utf8').catch(() => null) : null
      out.push(text !== null ? `  ${docNode === id ? 'Its document' : 'Its report'} ${d.path}:\n\n${text.trim().split('\n').map(l => `    ${l}`).join('\n')}\n` : `  ${docNode === id ? 'Its document' : 'Its report'}: ${d.path} (${d.bytes} bytes; read it)`)
    }
  }
  // Work before its node, made visible: attempts whose changes reached outside the run folder.
  const ends = r.history.filter(e => e.op === 'attempt.end' && (e as { changes?: AttemptChanges }).changes?.outside) as unknown as { attempt: string; changes: AttemptChanges }[]
  for (const e of ends) {
    const node = begins.find(b => b.attempt === e.attempt)?.node
    out.push('', `The copy already holds changes made during ${node ? `${node}'s attempt` : `attempt ${e.attempt}`} (${e.attempt}): ${e.changes.outside} path${e.changes.outside === 1 ? '' : 's'} outside the run folder (${e.changes.sample.join(', ')}${e.changes.outside > e.changes.sample.length ? ', …' : ''}).`)
  }
  if (own && w.nodes[own] && steered) {
    const state = r.nodes[own]?.state
    out.push('', `Now: ${own} (${state}). ${state === 'running' ? 'It is recorded as running, left by an earlier attempt: look at the copy (git status, git diff) and its notes before repeating anything.' : state === 'waiting' ? 'It waits; what it waits for is below. Take it up, then complete it (or ask again, or fail it).' : `Start it first (agdev core run start ${run} ${own}), then do its work as its brief above says.`}`)
  } else if (own && w.nodes[own]) {
    const state = r.nodes[own]?.state
    const b = await nb.nodeBriefOf(ctx, ws, r, w, own, { catalog }).catch(e => ({ text: `The brief of ${own} cannot be composed (${(e as Error).message}): agdev core run node ${run} ${own}.`, guide: undefined }))
    given.push({ node: own, moment: 'ready', ...((b as { guide?: { ref: string; sha256: string; bytes: number } }).guide ? { guide: (b as { guide: { ref: string; sha256: string; bytes: number } }).guide } : {}) })
    out.push('', `Your node: ${own} (${state}). ${state === 'running' ? 'It is recorded as running, left by an earlier attempt: look at the copy (git status, git diff) and its notes before repeating anything.' : state === 'waiting' ? 'It waits; what it waits for is below. Take it up, then complete it (or ask again, or fail it).' : `Start it first (agdev core run start ${run} ${own}), then do its work.`} Its brief:`, '', b.text)
  }
  return out
}
import { reportOf, runGraphOrder } from '../shared/run.ts'
