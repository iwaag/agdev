// Workflow runs (ag.workflow-run.v1): the one reducer that turns a run's
// history into its current state, readiness and the execution summary.
// Shared by the service, the CLI and the browser; it touches no files.
// See docs/runs.md for the contract.
import { canonicalJson } from './canonical.ts'
import { normalizeChoice, renderScopeAnswer, ScopeChoiceError, type ScopeBinding, type ScopeDecisionRecord } from './scopeChoice.ts'
import { knowledgeSemantic, type KnowledgeAttachment } from './knowledge.ts'
import { contextChanges, changeWords, type AttemptContext, type ContextDelivery } from './context.ts'
import { docStepsOf, type EffectiveGraph, type EffectiveGroup, type EffectiveNode, type StepSpec } from './compile.ts'
import type { DocSteps } from './model.ts'
import type { AttemptCatalog, CatalogContext } from './nodeCatalog.ts'
import { INSTRUCTION_RESPONSES, sourceLabel, type AttachmentRef, type BraindumpAttachmentRef, type ChallengeAttachmentRef, type FileAttachmentRef, type SourceRef } from './intake.ts'
import {
  CANDIDATE, INPUT_ID, OUTPUT_ID, SET_OBSERVATIONS, STAGINGS, outputNumber, parseRef,
  type ExternalOutput, type InputSet, type SetObservation, type ShareRef, type Staging,
} from './shares.ts'
import { ID_PATTERN, INSTANCE_ID, NODE_PATTERN, PROFILE_PATTERN, normalizeRepoPath, type Edge } from './model.ts'
import { WORKFLOW_TALK } from './workflowTalk.ts'
import type { Disposition, ReservedPoint, ReviewObligation, RunCycle } from './cycle.ts'
import { validAssignment as validWaitAssignment, type Assignment as WaitAssignment } from './assignment.ts'
import {
  DELEGATION_ID, DISPOSITIONS, EVENT_TYPES, WAKING, isOpenDelegation, latestResult, openRevision, owedAnswers, owedText, parentMove, pendingEvents, questionEvent, questionObligations, type RelayLink,
  type ChildRef, type Delegation, type DelegationEvent, type DelegationRevision, type DelegationTarget, type ResultManifest, type TransportRef,
} from './delegation.ts'
import {
  REVIEW_ID, REVIEW_OUTCOMES, isAwaitingPerson, openContinuations, openReleases, startedInstances,
  type CleanupResult, type ReviewRound, type ReviewSubject, type SubjectServing,
} from './humanReview.ts'

export const RUN_SCHEMA = 'ag.workflow-run.v2'
// "plan, reports, final report" / "no generated documents", for messages.
export const describeSteps = (d: DocSteps) => [d.plan && 'plan talk', d.reports && 'node reports', d.final && 'final report'].filter(Boolean).join(', ') || 'no generated documents'
// Where run folders live in a project (docs/runs.md).
export const RUNS_ROOT = 'devdocs/runs'
export const runFolder = (r: RunRef) => `${RUNS_ROOT}/${r.workflow}/${r.run}`
// A run's frozen files (definition bundle and catalog snapshot): fixed when the
// run is created, checked by hash on every read, changed only by the
// coordinator (run.adjust). A worker's upload never changes them
// (double_layer_network p2). `path` is relative to the run's tree.
export const isFrozenRunFile = (r: RunRef, path: string) => {
  const p = path.replace(/^\.\//, '').replace(/\/$/, ''), dir = runFolder(r)
  // p9: a recorded output's manifest is the coordinator's too: an upload may carry it back unchanged, never alter it.
  return p.startsWith(`${dir}/definition/`) || p === `${dir}/context/node-catalog.json` || /^outputs\/o[0-9]+\.json$/.test(p.slice(dir.length + 1))
}
export const RUN_ID = /^run-[a-z0-9][a-z0-9_.-]{0,59}$/
// update_from_parent p2: a new run's id carries the installation, `run-<slug>-NNN` (`run-b-014`), numbered
// among this installation's own ids, so two installations never write the same record path in a shared
// project. Older `run-NNN` ids stay as they are. Without a slug (a bare checkout) the old form is made.
export const INSTALLATION_SLUG = /^[a-z0-9]{1,16}$/
export function nextRunName(used: Iterable<string>, slug: string | null): string {
  const s = slug && INSTALLATION_SLUG.test(slug) ? slug : null
  const own = s ? new RegExp(`^run-${s}-(\\d+)$`) : /^run-(\d+)$/
  const nums = [...used].map(r => own.exec(r)?.[1]).filter((x): x is string => !!x).map(Number)
  return `run-${s ? `${s}-` : ''}${String((nums.length ? Math.max(...nums) : 0) + 1).padStart(3, '0')}`
}
// A run id inside a reference (`<project>/<workflow>/<run>`, a path): either form.
export const RUN_ID_TEXT = 'run-[a-z0-9][a-z0-9_.-]*'
export const QUESTION_ID = /^q[0-9]{1,6}$/
export const NODE_STATES = ['pending', 'running', 'waiting', 'completed', 'failed', 'cancelled'] as const
export type NodeState = typeof NODE_STATES[number]
// `idle` (workflow_editor p18): a standing run (a conversation's conductor)
// whose recorded work is all done rests between turns: open for the
// conversation's next event, never completed by its last node.
// `handed-back` (workflow_oriented p3): the requester answered that the request belongs in another
// workflow; the run is final (not failed, not completed, not integrated) and the request was made
// again there (docs/runs.md *Choice and hand-back*).
export const EXECUTION_STATES = ['not-started', 'in-progress', 'stopped', 'completed', 'cancelled', 'idle', 'handed-back'] as const
export type ExecutionState = typeof EXECUTION_STATES[number]

export class RunError extends Error {
  code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}
const fail = (code: string, message: string): never => { throw new RunError(code, message) }
// fixes/stall p3: the scope helpers' refusals as the reducer's.
function scoped<T>(f: () => T): T {
  try { return f() } catch (e) { if (e instanceof ScopeChoiceError) fail(e.code, e.message); throw e }
}
const AUTHORITY_KINDS = ['person', 'operator', 'relay']
function decisionShape(d: unknown, where: string): ScopeDecisionRecord {
  const x = d as ScopeDecisionRecord
  if (!x || typeof x !== 'object') fail('scope-answer-required', `${where} is bound to a scope proposal: settle it with a structured choice (approve-all, decline-all or select), not words`)
  if (typeof x.decider !== 'string' || !x.decider.trim() || !x.authority || !AUTHORITY_KINDS.includes(x.authority.kind) || typeof x.authority.ref !== 'string' || typeof x.transmitter !== 'string') fail('shape', `${where}: a scope decision names its decider, authority {kind, ref} and transmitter`)
  return x
}
// The answer's text for a bound question: the stored decision rendered; words beside it are refused.
function scopeAnswerOf(b: ScopeBinding, d: unknown, given: unknown, q: { id: string; answers: Answer[] }, by: string): string {
  const x = decisionShape(d, q.id)
  if (q.answers.length) {
    const w = q.answers.at(-1)!
    fail('scope-answered', `${q.id} already has its scope decision (by ${w.scope?.decider ?? w.from} at ${w.at}); one decision stands, nothing was added`)
  }
  const n = scoped(() => normalizeChoice(b, x, q.id))
  if (canonicalJson(n.approve) !== canonicalJson(x.approve) || canonicalJson(n.decline) !== canonicalJson(x.decline) || n.mode !== x.mode) fail('scope-answer-invalid', `${q.id}: the decision is not in its normal form (a complete partition in proposal order)`)
  const t = renderScopeAnswer(x)
  if (typeof given === 'string' && given.trim() && given !== t) fail('scope-answer-invalid', `${q.id}: words cannot accompany a scope choice; WFE renders the answer from the decision`)
  void by
  return t
}
// A delegated decision on the child's bound question, normalized, with its authority checked on the parent's record.
function delegatedScope(s: RunState, d: Delegation, qe: DelegationEvent, e: Record<string, unknown>, by: string): ScopeDecisionRecord {
  const x = decisionShape(e.scope, `the child's ${qe.question}`)
  const n = scoped(() => normalizeChoice(qe.scope!, x, `the child's ${qe.question}`))
  if (typeof e.text === 'string' && e.text.trim() && e.text !== renderScopeAnswer({ ...x, ...n })) fail('scope-answer-invalid', `the child's ${qe.question}: words cannot accompany a scope choice`)
  if (x.authority.kind === 'relay') {
    const lq = s.questions[x.authority.ref]
    if (!lq || lq.relays?.delegation !== d.id || lq.relays.question !== qe.question) fail('scope-authority-insufficient', `${x.authority.ref} is not this run's question to a person for ${d.id} ${qe.question}`)
    const w = lq!.answers.at(-1)
    if (!w?.scope) fail('scope-authority-insufficient', `${lq!.id} has no person's decision yet; relay it once ${lq!.to} has chosen`)
    if (w!.scope!.digest !== qe.scope!.digest || canonicalJson(w!.scope!.approve) !== canonicalJson(n.approve) || canonicalJson(w!.scope!.decline) !== canonicalJson(n.decline)) fail('scope-authority-insufficient', `${lq!.id} decided otherwise (approve ${w!.scope!.approve.length}, decline ${w!.scope!.decline.length}); relay the person's exact choice`)
    return { ...n, version: qe.scope!.version, digest: qe.scope!.digest, event: qe.scope!.event, decider: w!.scope!.decider, authority: { kind: 'relay', ref: `${lq!.id}` }, transmitter: by }
  }
  // An agent's attempt is no authority of its own: a person's decision is relayed (run ask --relays).
  if (e.attempt) fail('scope-authority-insufficient', `an agent's own choice does not approve publication scope: ask the person with agdev core run ask --relays ${d.id}:${qe.question}, then relay their decision (--scope-from <question>)`)
  return { ...n, version: qe.scope!.version, digest: qe.scope!.digest, event: qe.scope!.event, decider: x.decider, authority: x.authority, transmitter: by }
}

// ---- record shape -------------------------------------------------------------

// A run is identified by Project, Workflow and Run together. Inside one
// project's records the project is implicit; `run.json` names it.
export interface RunRef { workflow: string; run: string }
export type EntrustRef =
  // `project` (project_migration p8): a run of another project, e.g. the
  // conversational run of Front that wrote the request.
  | { kind: 'run'; workflow: string; run: string; node?: string; project?: string }
  | { kind: 'file'; path: string }
  | { kind: 'note'; text: string }
  // p10 (docs/delegation.md): a child created from a delegation's request.
  // improve_multinodes p1: `peer` — the delegating run is on another
  // installation (its instance id and the link request id); its record is
  // that host's and is never looked up here.
  | { kind: 'delegation'; delegation: string; parent: { project: string; workflow: string; run: string; creation: string; node: string }; accepts: 'person' | 'parent'; peer?: { instance: string; request: string } }

// A run's input is its request, in request.md (user_catalog p3): from a
// person (their words; `author`, `recordedBy`) or from an agent (`requester`,
// `entrustedBy`). Records written before that are read as they are and never
// rewritten: `kind: braindump`, `file: braindump.md` is a person's request,
// and `kind: request` without `from` an agent's. Read `from` through
// requestFrom(), never from the fields.
export interface RunInput {
  kind: 'request' | 'braindump' // 'braindump': old records only
  from?: 'person' | 'agent' // absent in old records
  file: 'request.md' | 'braindump.md' // 'braindump.md': old records only
  author?: string // from a person: whose words these are
  recordedBy?: string // from a person: who saved them, when not the author
  requester?: string // request: the agent that constructed it
  onBehalfOf?: string
  givenAs?: Record<string, string> // expo p1 ex3: a person's name as it was given, when it differs from the installation's person (recorded as that person)
  entrustedBy?: EntrustRef
  original?: string // run-relative file keeping the input a request was derived from
  source?: SourceRef // where the words were said or posted
  sha256?: string // of the input file as written at creation (p7/ex1); what a request-sourced adjustment binds to
  // Shared-area references written in the input (project_migration p6,
  // docs/shares.md), in order: what the person pointed at. Whether a host
  // can reach them is observed when they are used, never recorded here.
  references?: ShareRef[]
  // Challenges attached to the words (challenge p1, docs/challenges.md),
  // each as it was at the attached commit: the file in the run folder
  // (attachments/<id>@<commit12>.md) is that revision's text. Files a
  // message carried (p19, docs/message-files.md) are named by occurrence;
  // their bytes stay on the share (agdev core conversation fetch). Braindumps of the
  // catalog cited with the words (user_catalog p4): each as it was at the
  // cited commit, with its review and the projects grounded on it
  // (attachments/braindump-<path>@<commit12>.md).
  attachments?: InputAttachment[]
  // big_long_task p3 (docs/manifests.md): the accepted manifest this run was
  // given — an English agreement for a long task, frozen as a version of its
  // conversation's manifest. Its bytes are `file` in the run folder; every
  // delegation from this run carries the same version on (`via` names the run
  // that handed it on).
  // big_long_task p4: `manifest` is its id and `catalog` the commit holding its bytes; a reference written
  // before p4 names the conversation instead (resolved through the manifests' aliases).
  manifest?: { manifest?: string; conversation?: string; version: number; sha256: string; bytes: number; accepted: { at: string; by: string }; catalog?: { commit: string; path: string }; file: string; purpose: string; via?: string }
  handedBackFrom?: string // workflow_oriented p3: <project>/<workflow>/<run> this request was handed back from
  workflowChosen?: false // workflow_oriented p3: a person's request that named no workflow (a freework run; its consultation chooses)
  // ultracheap_task p1 (docs/assignments.md): the task this run serves and the execution profiles it assigns,
  // frozen with the request. Every delegation of the run carries it on (`via`); the run's own profile is the
  // task's for its project, else the task's default, before its workflow's (a person's resume choice still wins).
  assignment?: RunAssignment
  // agdev_core_redesign p12 (docs/runs.md *Choosing a run's profile*): the execution profile the creator chose
  // for this run alone, frozen with the request. Never carried to delegations or hand-backs; it comes after a
  // person's resume choice and before the task's assignment. `by`/`at` are the recorded operation's actor and
  // time, `via` the delegation UID when a dispatch made the run.
  runProfile?: RunProfileChoice
  // situation_aware_workflow p1 (docs/cycles.md): the cycle of a long task this run serves, frozen when signaller
  // claimed it (task, cycle, pinned manifest, the review policy then). Absent: one-off work. Carried by every local
  // delegation and hand-back (`via`); a retry or resume reads this frozen copy.
  cycle?: RunCycle
  // ch-0012 p1 (docs/workers.md *Placement*): the worker this run must be performed on, as the request named it,
  // frozen with the request beside its provenance (`by`/`at`: the recorded operation; `via`: the delegation UID when
  // a dispatch made the run). Never inferred from the request's text and never rewritten; a later authorized
  // amendment is a `run.assign` with `amend`. Absent: no requirement (a workflow, project or installation default
  // only prefers a worker).
  placement?: PlacementChoice
}

// ch-0012 p1: one run's required worker (input.placement).
export interface PlacementChoice { node: string; by: string; at: string; via?: string }
// The conflict a repeated receipt meets when its required worker differs from the recorded one (absence included).
export function placementConflict(saved: string | null | undefined, incoming: string | null | undefined, what: string): string | null {
  const a = saved || null, b = incoming || null
  if (a === b) return null
  return `${what} was recorded ${a ? `requiring worker "${a}"` : 'with no required worker (the defaults place it)'}, and is now repeated ${b ? `requiring "${b}"` : 'without one'}; nothing was changed. Repeat it with the recorded choice, or make a new request for a different one.`
}

export interface RunAssignment { task: string; profiles: { default?: string; projects?: Record<string, string> }; by: string; at: string; via?: string }

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

// agdev_core_redesign p12: one run's own profile choice (input.runProfile).
export interface RunProfileChoice { name: string; by: string; at: string; via?: string }
// An explicit profile name, checked with the same syntax an assignment uses. Throws on an empty or malformed value.
export function validRunProfileName(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw new Error('a run profile is a profile name; omit it to keep the defaults')
  const name = v.trim()
  if (!PROFILE_NAME.test(name)) throw new Error(`"${name}" is not a profile name (1–64 of A-Z a-z 0-9 . _ -, starting with a letter or digit)`)
  return name
}
export function validRunProfile(v: unknown): RunProfileChoice {
  const o = (v ?? {}) as Partial<RunProfileChoice>
  return { name: validRunProfileName(o.name), by: typeof o.by === 'string' && o.by.trim() ? o.by.trim() : 'unknown', at: typeof o.at === 'string' && o.at ? o.at : new Date().toISOString(), ...(typeof o.via === 'string' && o.via ? { via: o.via } : {}) }
}
// The conflict a repeated receipt meets when its choice differs from the saved one (absence included); null when the same.
export function runProfileConflict(saved: string | null | undefined, incoming: string | null | undefined, what: string): string | null {
  const a = saved || null, b = incoming || null
  if (a === b) return null
  return `${what} was recorded with ${a ? `run profile "${a}"` : 'no run profile (the defaults)'}, and is now repeated with ${b ? `"${b}"` : 'none'}; nothing was changed. Repeat it with the recorded choice, or make a new request for a different one.`
}
// A request's assignment, checked: a task id and at least one profile name.
export function validAssignment(a: unknown): RunAssignment {
  const o = (a ?? {}) as Partial<RunAssignment>
  if (typeof o.task !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/.test(o.task)) throw new Error('an assignment names its task (1–128 of A-Z a-z 0-9 : . _ / -)')
  const p = (o.profiles ?? {}) as RunAssignment['profiles']
  const out: RunAssignment['profiles'] = {}
  if (p.default !== undefined) { if (typeof p.default !== 'string' || !PROFILE_NAME.test(p.default)) throw new Error(`assignment: "${String(p.default)}" is not a profile name`); out.default = p.default }
  if (p.projects !== undefined) {
    const projects: Record<string, string> = {}
    for (const [k, v] of Object.entries(p.projects ?? {})) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(k) || typeof v !== 'string' || !PROFILE_NAME.test(v)) throw new Error(`assignment: "${k}=${String(v)}" is not <project>=<profile>`)
      projects[k] = v
    }
    if (Object.keys(projects).length) out.projects = projects
  }
  if (!out.default && !out.projects) throw new Error('an assignment names at least one profile (a default, or one for a project)')
  return { task: o.task, profiles: out, by: typeof o.by === 'string' && o.by.trim() ? o.by.trim() : 'unknown', at: typeof o.at === 'string' ? o.at : new Date().toISOString(), ...(typeof o.via === 'string' && o.via ? { via: o.via } : {}) }
}

// The profile a run's assignment gives it: its project's, else the default; null when the assignment names none for it.
export function assignedProfile(a: RunAssignment | undefined, project: string | undefined): string | null {
  if (!a) return null
  return (project ? a.profiles.projects?.[project] : undefined) ?? a.profiles.default ?? null
}

// agdev_core_redesign p12: what was asked for this run's profile, and what its latest attempt actually ran on.
export interface ProfileFacts {
  requested: RunProfileChoice | null // input.runProfile
  task: { task: string; profile: string | null; via?: string } | null // the assignment's profile for this project (else its default)
  resumed: { name: string; seq: number; by: string } | null
  latest: { attempt: string; profile: string | null; profileFrom: string | null } | null // null: no attempt has begun
}
export function profileFacts(rec: Pick<RunRecord, 'input' | 'project' | 'history'> & { control?: { profile?: { name?: string | null; seq: number; by: string } | null } }): ProfileFacts {
  const a = rec.input.assignment
  const begin = [...(rec.history ?? [])].reverse().find(h => h.op === 'attempt.begin') as { attempt?: string; settings?: AttemptSettings } | undefined
  const r = rec.control?.profile
  return {
    requested: rec.input.runProfile ?? null,
    task: a ? { task: a.task, profile: assignedProfile(a, rec.project), ...(a.via ? { via: a.via } : {}) } : null,
    resumed: r?.name ? { name: r.name, seq: r.seq, by: r.by } : null,
    latest: begin ? { attempt: begin.attempt ?? '?', profile: begin.settings?.profile ?? null, profileFrom: begin.settings?.profileFrom ?? null } : null,
  }
}
export function profileLines(f: ProfileFacts): string[] {
  const out: string[] = []
  if (f.requested) out.push(`Run profile requested: ${f.requested.name} (by ${f.requested.by} at ${f.requested.at}${f.requested.via ? `, delegation ${f.requested.via}` : ''})`)
  if (f.resumed) out.push(`Profile chosen on resume: ${f.resumed.name} (seq ${f.resumed.seq} by ${f.resumed.by}; comes first)`)
  out.push(f.latest ? `Latest attempt ${f.latest.attempt}: profile ${f.latest.profile ?? '(host default)'}${f.latest.profileFrom ? ` from ${f.latest.profileFrom}` : ' (source not recorded)'}` : `Latest attempt: none has begun${f.requested ? '' : ' (the task, workflow or host default will apply)'}`)
  return out
}

export function requestFrom(input: Pick<RunInput, 'kind' | 'from'>): 'person' | 'agent' {
  return input.from ?? (input.kind === 'braindump' ? 'person' : 'agent')
}
export type InputAttachment = (ChallengeAttachmentRef & { file: string }) | (BraindumpAttachmentRef & { file: string }) | FileAttachmentRef
// `name` is the agent identity the run is performed as (p6: the workflow's
// execution.agent); `host` the execution host that launches it, when that is
// not the agent itself (autolab executing for ppt-agent).
// node (project_migration p7): the execution node (worker) that performs the
// run's attempts, chosen at creation (request, workflow, project or area
// default) and changed only by run.assign between attempts. Absent: the
// area's default worker (records made before p7).
// lane (project_migration p8): the worker lane its attempts are claimed in,
// frozen at creation like the node; absent = `default`.
// placed (improve_wfrun p4): where the node came from at creation — the
// request's explicit choice, the workflow's, the project's or the area's
// default. A request's choice is a placement constraint coordination keeps.
export type Placed = 'request' | 'workflow' | 'project' | 'default'
export interface Executor { name: string; backend: string | null; host?: string; node?: string; lane?: string; placed?: Placed }
export const hostOf = (e: Executor) => e.host ?? e.name
export { NODE_PATTERN }
// Who assigned the run's node, when it was not chosen at creation (p7).
// `via` is not stored (a replayed history must reproduce the stored state exactly): placementOf reads it from the
// history entry (`coordination` for warden's moves). `amends`: the required worker this assignment explicitly and with
// authority replaced (ch-0012 p1); from then on the assignment is the run's effective constraint.
export interface NodeAssignment { node: string; previous: string | null; at: string; by: string; reason: string; seq: number; via?: string; amends?: string }

// ---- placement (ch-0012 p1, docs/workers.md *Placement*) ------------------------------------------------------
//
// One calculation every view and every path to execution reads: what the request required, what chose the worker
// otherwise, where the run is assigned now, which constraint holds and who set it, and a revision that changes only
// when placement changes (so unrelated progress never invalidates a decision bound to it).
export type PlacementSource = 'request' | 'amendment' | 'manual' | 'workflow' | 'project' | 'default'
export interface PlacementFacts {
  // The original requirement, as recorded (input.placement), or replayed from executor.placed: request on a record
  // made before ch-0012 p1 (`replayed`: its provenance is the creation's).
  required: (PlacementChoice & { replayed?: true }) | null
  preferred: 'workflow' | 'project' | 'default' | null // what chose the worker when nothing was required
  node: string | null // the current assignment (null: the area's default, a record made before project_migration p7)
  constraint: { node: string; source: 'request' | 'amendment' | 'manual'; by: string; at: string; seq: number; reason?: string } | null
  source: PlacementSource // where the current node comes from
  movable: boolean // whether coordination may move the run (no constraint)
  revision: string // `p<seq>`: the entry that last changed placement (run.create or run.assign)
  uncertain: string | null // a history this calculation cannot fully explain; no automatic move is made then
  assignments: NodeAssignment[]
}
export function placementOf(rec: Pick<RunRecord, 'executor' | 'input' | 'created' | 'assignments'> & { history?: RunRecord['history'] }): PlacementFacts {
  const history = rec.history ?? []
  const assignments = (rec.assignments ?? []).map(a => ({ ...a, via: a.via ?? (history.find(h => h.seq === a.seq) as { via?: string } | undefined)?.via }))
  const first = assignments[0]
  const createdOn = first ? first.previous : rec.executor.node ?? null
  const create = history.find(h => h.op === 'run.create') as { by?: string; at?: string; via?: string } | undefined
  let required: PlacementFacts['required'] = rec.input.placement ? { ...rec.input.placement } : null
  let uncertain: string | null = null
  if (!required && rec.executor.placed === 'request') {
    if (createdOn) required = { node: createdOn, by: create?.by ?? 'unknown', at: rec.created, ...(create?.via ? { via: create.via } : {}), replayed: true }
    else uncertain = 'the record says the request named its worker, but neither it nor the assignments say which'
  }
  const preferred = required ? null : rec.executor.placed && rec.executor.placed !== 'request' ? rec.executor.placed : rec.executor.node ? null : 'default'
  let constraint: PlacementFacts['constraint'] = required ? { node: required.node, source: 'request', by: required.by, at: required.at, seq: 1 } : null
  let source: PlacementSource = required ? 'request' : (preferred ?? 'default')
  for (const a of assignments) {
    if (a.amends) { constraint = { node: a.node, source: 'amendment', by: a.by, at: a.at, seq: a.seq, reason: a.reason }; source = 'amendment'; continue }
    // ch-0012 p3: WFE's automatic placement of a transfer (no coordination) is no person's pin either.
    if (a.via === 'coordination' || a.via === 'migration' || a.via === 'transfer') {
      // A coordination move of a constrained run: recorded before the requirement was enforced (replay keeps it).
      if (constraint && a.node !== constraint.node) uncertain = `${a.by} moved it to ${a.node} at seq ${a.seq} although ${constraint.source === 'manual' ? `${constraint.by} had assigned it to ${constraint.node}` : `the request required ${constraint.node}`} (recorded before requirements were enforced)`
      if (!constraint) source = a.via === 'migration' ? source : preferred ?? 'default'
      continue
    }
    // Anyone outside coordination assigning it is a person's (or an operator's) explicit choice: protected.
    if (constraint && constraint.source !== 'manual' && a.node !== constraint.node) uncertain = `${a.by} assigned it to ${a.node} at seq ${a.seq} without amending the requirement of ${constraint.node} (recorded before requirements were enforced)`
    if (!constraint || constraint.source === 'manual') { constraint = { node: a.node, source: 'manual', by: a.by, at: a.at, seq: a.seq, reason: a.reason }; source = 'manual' }
  }
  const node = rec.executor.node ?? null
  const last = assignments.at(-1)
  return { required, preferred, node, constraint, source, movable: !constraint, revision: `p${last ? last.seq : 1}`, uncertain, assignments }
}
// One line for people: required, preferred, current, constraint.
export function placementLine(f: PlacementFacts, defaultNode?: string): string {
  const cur = f.node ?? (defaultNode ? `${defaultNode} (the default)` : 'the default worker')
  const req = f.required ? `required ${f.required.node} (by ${f.required.by}${f.required.via ? `, ${f.required.via}` : ''}${f.required.replayed ? ', replayed from executor.placed' : ''})` : `no requirement (${f.preferred ? `${f.preferred} chose it` : 'its source was not recorded'})`
  const con = f.constraint ? `; constraint ${f.constraint.node} (${f.constraint.source}${f.constraint.source === 'request' ? '' : ` by ${f.constraint.by}, seq ${f.constraint.seq}`})` : '; movable by coordination'
  return `Placement: on ${cur}; ${req}${con}; revision ${f.revision}${f.uncertain ? `; UNCERTAIN: ${f.uncertain}` : ''}`
}
// What one attempt was launched with (p6), recorded with attempt.begin so its
// behaviour can be explained later: the agent identity, the host's profile
// and the backend it resolved to, and the guides composed into its
// instructions — the host's common contract and the project's guides — by
// content hash.
// catalog (p7/ex1): the run's node-catalog snapshot this attempt was given.
// session (agent_session p1): the run's session policy and the harness
// conversation this attempt was launched in.
// context (workflow_editor p13, docs/context.md): the scoped context bundle
// it was prepared with — the local snapshot's opaque id, the fingerprint
// and each source's identity and hash, never override text or a host path.
// Attempts before p13 recorded only `guides` (the workflow's guides by hash).
export interface AttemptSettings { agent: string; profile: string | null; profileFrom?: string; backend: string | null; contract: { name: string; sha256: string } | null; guides?: { path: string; sha256: string }[]; context?: AttemptContext; catalog?: AttemptCatalog; session?: AttemptSession; method?: { id: string; sha256: string } }
// How an attempt uses a harness conversation (agent_session p1,
// docs/sessions.md). `mode` new: a session created for this attempt, under
// `id` when the host's harness takes a caller-chosen id (null otherwise:
// the id becomes known only from the harness, attempt.session). `resume`:
// the run's current session, by its id — never "the latest conversation".
// `replaces`: the session this one supersedes and why. `reconstruct`
// (agent_session p1 ex2): why a resumed session is given the whole
// bootstrap again instead of a continuation (it was compacted, or a
// compaction cannot be ruled out).
export interface AttemptSession { policy: 'fresh' | 'run'; mode: 'new' | 'resume'; id: string | null; replaces?: { id: string | null; reason: string }; reconstruct?: string }
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
// One harness conversation of this run. Portable identity only: the id, the
// configuration it was created under (by hash) and the attempts it served;
// transcripts stay on the execution host. `state`: open (the run's current
// session), replaced (a later session superseded it: `reason`) or retired
// (a person or a recovering agent ended it: `reason`; the next attempt
// starts a new one). `attached`: the id the harness itself reported, when
// it reported one; `mismatch` when that differs from the intended id.
export interface SessionRecord {
  id: string | null
  policy: 'fresh' | 'run'
  began: string
  attempt: string // the attempt that created it
  attempts: string[] // every attempt it served, in order
  config: SessionConfig // what it was created under (sessionConfig)
  state: 'open' | 'replaced' | 'retired'
  attached?: string
  attachedIn?: string // the attempt whose harness last reported it
  mismatch?: boolean
  ended?: { at: string; by: string; reason: string }
}
// The configuration a retained session is bound to: what the conversation
// was instructed with and runs as. A later attempt with another
// configuration starts a new session (an old conversation does not learn
// new instructions by itself).
export interface SessionConfig { agent: string; profile: string | null; backend: string | null; contract: { name: string; sha256: string } | null; guides?: { path: string; sha256: string }[]; context?: { fingerprint: string; sources: { key: string; delivery: ContextDelivery; sha256: string | null }[] } }
type ConfigInput = Pick<AttemptSettings, 'agent' | 'profile' | 'backend' | 'contract' | 'guides' | 'context'>
// The context part of a configuration: the effective sources (no run input,
// no common contract — compared by its own hash) by identity and content.
// Metadata-only changes of a source leave it as it was.
const effectiveContext = (c: AttemptContext) => ({ fingerprint: c.fingerprint, sources: c.sources.filter(x => x.scope !== 'run' && x.key !== 'system/contract').map(x => ({ key: x.key, delivery: x.delivery, sha256: x.sha256 ?? null })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) })
export function sessionConfig(st: ConfigInput | SessionConfig): SessionConfig {
  const base = { agent: st.agent, profile: st.profile ?? null, backend: st.backend ?? null, contract: st.contract ? { name: st.contract.name, sha256: st.contract.sha256 } : null }
  const c = st.context
  if (c) return { ...base, context: 'snapshot' in c ? effectiveContext(c as AttemptContext) : c }
  return { ...base, guides: [...(st.guides ?? [])].map(g => ({ path: g.path, sha256: g.sha256 })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) }
}
export const sameConfig = (a: SessionConfig, b: SessionConfig) => canonicalJson(sessionConfig(a)) === canonicalJson(sessionConfig(b))
// What differs between a session's configuration and an attempt's, in words.
export function configChanges(was: SessionConfig | undefined, nowIn: ConfigInput | SessionConfig): string[] {
  if (!was) return ['the configuration it was created under is not recorded']
  const now = sessionConfig(nowIn)
  const out: string[] = []
  if (was.agent !== now.agent) out.push(`agent ${was.agent} → ${now.agent}`)
  if ((was.profile ?? null) !== (now.profile ?? null)) out.push(`profile ${was.profile ?? '(host default)'} → ${now.profile ?? '(host default)'}`)
  if ((was.backend ?? null) !== (now.backend ?? null)) out.push(`backend ${was.backend ?? '(unknown)'} → ${now.backend ?? '(unknown)'}`)
  if ((was.contract?.sha256 ?? null) !== (now.contract?.sha256 ?? null)) out.push(`common contract ${was.contract?.name ?? ''} changed`)
  if (was.context && now.context) out.push(...contextChanges(was.context.sources, now.context.sources).map(c => `context ${changeWords(c)}`))
  else if (!was.context && now.context) out.push('context: the session was created before scoped context (it was given guides only)')
  else {
    const g = (l: { path: string; sha256: string }[]) => new Map(l.map(x => [x.path, x.sha256]))
    const a = g(was.guides ?? []), b = g(now.guides ?? [])
    for (const [path, h] of b) if (!a.has(path)) out.push(`guide ${path} added`); else if (a.get(path) !== h) out.push(`guide ${path} changed`)
    for (const path of a.keys()) if (!b.has(path)) out.push(`guide ${path} removed`)
  }
  return out
}
export const currentSession = (s: Pick<RunState, 'sessions'>): SessionRecord | null => { const l = s.sessions?.at(-1); return l && l.state === 'open' ? l : null }
// The run's current session when it must not be continued automatically
// (agent_session p1 ex1): under `run`, a session whose harness reported
// another id than the one it was launched with. Nothing resumes it; a person
// or a recovering agent looks at the run and what that attempt did, then
// retires it (session.retire), and the next attempt starts a new session.
export function unverifiedSession(s: Pick<RunState, 'sessions'>): SessionRecord | null {
  const cur = currentSession(s)
  return cur && cur.policy === 'run' && cur.mismatch ? cur : null
}
export const unverifiedReason = (cur: SessionRecord, run = '<run>') =>
  `session ${cur.id} is unverified: the harness reported ${cur.attached ?? '(another id)'} instead${cur.attachedIn ? ` in attempt ${cur.attachedIn}` : ''}, so that attempt was stopped. The run does not continue in that conversation: look at the run and what the attempt did, then retire the session (agdev core run session ${run} --retire --reason "<what you found>"); the next attempt starts a new session from the records`
export interface BundleEntry {
  file: string // run-relative, definition/<id>.yaml
  source: string // project-relative file it was copied from
  sha256: string // of the copied bytes
  definitionDigest: string
  approvals: { intent: string; definition: string }
  // general_workflow p1: copied from a shared workflow of the owner's catalog (source
  // shared:<id>): its id, revision and the catalog commit it was materialized at.
  shared?: { id: string; revision: number; catalog: string }
  // general_workflow p2: the fragments of the catalog expanded into it (at a position
  // of the project's own file, or inside the shared workflow), with their revisions.
  fragments?: { id: string; revision: number; at: string; with?: string[]; replace?: string[]; omit?: string[] }[] // p3: what the position specialized (inner node ids)
}
// `effective` (p5): the graph the run follows, compiled from the root
// workflow and its documentation policy at creation and frozen here. A run
// created before p5 has none and follows its authored graph.
// `revisions` and `active` (p7, docs/adjustments.md): adjustments of the
// run's future work, each a complete authored definition (by file and hash)
// and its complete compiled graph; `effective` stays the original (r1).
// Where a run's frozen definition was read (improve_wfrun p1, docs/runs.md
// *Definition snapshot*): portable, repository names and commits only.
// `published`: the project's published source, the same root commit the
// run's copy starts from. `workspace`: a workspace's files, said as such (an
// IDE agent's run in the workspace, or an area without Gitea). `trial`: the
// exact editing bytes a person or agent chose to try, on a named code
// baseline; uncommitted project code is never implied.
export type DefinitionSource =
  | { kind: 'published'; project: string; selector: 'default-branch' | 'commit'; repository: string; branch: string; commit: string; definitions: { path: string; repository: string; commit: string } | null; fetch: { state: string; at: string } }
  | { kind: 'workspace'; workspace: string; reason: string; head?: string | null; branch?: string | null; dirty?: boolean }
  | { kind: 'trial'; workspace: string; file: string; sha256: string; head: string | null; dirty: boolean; baseline: { project: string; repository: string; branch: string; commit: string }; draft?: { id: string; revision: number; author: string } }
// method (doer p1, docs/execution-methods.md): the execution method the run follows, frozen at creation; absent: created before, carried by builtin.
// record (controllable_run p1, docs/storage.md *What a run commits*): what the run leaves in the repository, frozen from the workflow's record.repository; absent: all.
// copy (controllable_run p2): 'none' when the run has no working copy by declaration (execution.copy); absent: a copy.
export interface DefinitionRef { root: string; workflows: Record<string, BundleEntry>; warnings: string[]; effective?: EffectiveGraph; active?: string; revisions?: Revision[]; source?: DefinitionSource; method?: import('./method.ts').MethodRef; record?: 'all' | 'documents' | 'none'; recordFrom?: 'workflow' | 'project' | 'installation' | 'builtin'; copy?: 'none' }
export const REVISION_ID = /^r[0-9]{1,4}$/
export type AdjustSource =
  | { kind: 'answer'; question: string; answer?: number } // the person asked for it in an answer that was taken up
  | { kind: 'instruction'; instruction: string } // an acknowledged additional instruction asked for it
  | { kind: 'agreement'; question: string } // the person agreed to this exact proposal (the question's document)
  | { kind: 'agent' } // an agent-selected revision, recorded with its actual actor
  | { kind: 'person'; by?: string } // a person applies it themselves
  | { kind: 'request'; input: string; sha256: string } // the run's original request asks for this work (p7/ex1); by file and hash
  | { kind: 'record-done'; node: string } // fix5: the revision of run.record-done, adding work already done
  | { kind: 'wake'; events: string[] } // p18: WFE continues a resting standing run for these events (a new ponder node)
export interface GroupDiff { added: string[]; removed: string[]; changed: string[]; reordered: string[] }
export interface AdjustDiff { added: string[]; removed: string[]; changed: string[]; edgesAdded: [string, string][]; edgesRemoved: [string, string][]; groups?: GroupDiff }
// What became of an example in a revision (improve_wfnode p1): the nodes that
// replace it (itself, when it became concrete in place), none when the realized
// work omits it, in which case the revision's reason explains. Provenance by
// the revision's record, never inferred from names.
export interface ExampleResolution { example: string; group?: string; replacedBy: string[] }
export interface Revision {
  revision: string // r2, r3, …
  parent: string // the revision it was made from (r1 = the original)
  file: string // run-relative: definition/<revision>/<workflow>.yaml
  sha256: string // of the file's bytes
  definitionDigest: string // the definition-approval projection of that file
  effective: EffectiveGraph // the whole compiled graph, frozen
  reason: string
  source: AdjustSource
  diff: AdjustDiff
  examples?: ExampleResolution[]
  at: string
  by: string
}
// The revision in force and its graph: the latest adjustment, or the
// original snapshot.
export const activeRevision = (d: Pick<DefinitionRef, 'active' | 'revisions'>): string => d.active ?? 'r1'
export const effectiveOf = (r: { definition: DefinitionRef }): EffectiveGraph | undefined => r.definition.revisions?.at(-1)?.effective ?? r.definition.effective
// Every node any revision of the run had, for reading history entries
// (a node id means the same thing in every revision that has it).
export function anyRevisionNode(r: { definition: DefinitionRef }, id: string): EffectiveGraph['nodes'][string] | undefined {
  for (const rev of [...(r.definition.revisions ?? [])].reverse()) if (rev.effective.nodes[id]) return rev.effective.nodes[id]
  return r.definition.effective?.nodes[id]
}
export interface RepoContext { path: string; head: string | null; branch: string | null; dirty: number | null }

// `review` (p17, docs/reviews.md): a review node waits on its round: on the
// person while it is open, on WFE's cleanup once approved.
export type WaitOn = { question: string } | { external: string } | { delegation: string } | { review: string } | { transfer: string } // transfer: ch-0012 p3
// `deadline` (observer p3): when the awaited result is expected at the latest,
// as the waiter declared it; a monitor treats a wait past it as uncertain. A
// statement, not a timer: nothing changes state because of it.
export interface Wait { reason: string; holder: string; on: WaitOn; deadline?: string }
export interface Note { at: string; by: string; text: string }
// A document a step was checked to have written (p5): project-relative path,
// content hash and size at the moment of the check. File presence, not a
// claim that the prose is right.
export interface DocumentEvidence { path: string; sha256: string; bytes: number }
export interface NodeRecord {
  state: NodeState
  updated: string | null
  started: string | null
  ended: string | null
  wait: Wait | null
  outcome: { text: string; artifacts: string[] } | null
  failure: { reason: string; at: string; by: string } | null
  cancellation: { reason: string; at: string; by: string } | null
  notes: Note[]
  document?: DocumentEvidence // a documentation step's checked document (p5)
  agreement?: { question: string } // the plan step: the question whose taken-up answer agreed to that document
  retrospective?: Retrospective // recorded afterwards (fix5): work done before it was a node
  assessments?: Record<string, ExpectationAssessment> // improve_wfnode p1, by expectation key: the latest statement of each
  handover?: string // doer p2: what the next agent must know that the outcome and the diff do not say (required in a scoped attempt)
  disposition?: Disposition // situation_aware_workflow p1: WFE's evaluation of the node's machine condition, recorded once (review.condition)
}
// Whether a result met one expectation of its node (docs/runs.md *Expectation
// assessments*). A statement by whoever recorded it, with what shows it; none
// recorded reads as unverified. `reporter`: agent when an attempt recorded it.
export const ASSESSMENTS = ['met', 'unmet', 'unverified'] as const
export type AssessmentStatus = typeof ASSESSMENTS[number]
export interface ExpectationAssessment { status: AssessmentStatus; note: string; evidence: RetroEvidence[]; reporter: 'agent' | 'person'; by: string; at: string; seq: number }
// Work recorded as done after it happened (workflow_editor fix5,
// docs/adjustments.md "Recording work already done"): the node was added and
// completed in one entry (run.record-done). Nothing ran it then; `at` and
// `by` say when and by whom it was recorded, `reported` the work's own times
// as the recorder stated them (null: unknown), `evidence` what shows it
// happened, each checked to exist when it was recorded.
export interface Retrospective { seq: number; at: string; by: string; reason: string; reported: { started: string | null; ended: string | null }; evidence: RetroEvidence[] }
export interface EvidenceClaims { artifacts?: string[]; commits?: { commit: string; repository?: string }[]; entries?: number[]; questions?: string[]; outputs?: string[]; presentations?: string[] }
export type RetroEvidence =
  | { kind: 'artifact'; path: string; sha256: string; bytes: number }
  | { kind: 'commit'; repository: string; commit: string }
  | { kind: 'entry'; seq: number; op: string }
  | { kind: 'presentation'; id: string; revision: string }
  | { kind: 'output'; id: string; digest: string }
  | { kind: 'question'; id: string }
// `from` gave the answer; `by` recorded it (the same unless someone relays it).
// `delegation` (p10): the answer came from the parent's agent of a delegated
// request — which delegation and which of its answers.
export interface Answer {
  text: string; from: string; by: string; at: string; via: string; source?: SourceRef; delegation?: { uid: string; answer: number }
  // fixes/stall p3: the structured decision that settled a scope-bound question (its text is rendered from it)
  scope?: ScopeDecisionRecord
  // fixes/chat_stall p1, standing runs only: an answer to a question no node
  // waits on is one of the conductor's words, briefed to the attempt that
  // began after it arrived, as an instruction's `seen`.
  seen?: { attempt: string; seq: number }
}
// An additional instruction (p6): the person's further input to a run that
// is not an answer. Receiving it changes no node; the executing attempt
// acknowledges it at a node boundary with what it will do.
export interface Instruction {
  id: string
  text: string
  from: string // the person whose words these are
  by: string // who recorded them
  at: string
  via: string
  source?: SourceRef
  during: string[] // nodes recorded as running when it arrived
  // notReview (agdev_philosophy p7): acknowledged during an undecided review
  // round as not concerning it, and why.
  ack: { by: string; at: string; attempt: string | null; response: string; note: string; notReview?: string } | null
  // p18, standing runs only: the attempt that began after it arrived and
  // was therefore briefed with it. Once that attempt has ended the
  // instruction is consumed, acknowledged or not: it wakes nothing again.
  seen?: { attempt: string; seq: number }
}
export const INSTRUCTION_ID = /^i[0-9]{1,6}$/
// A correction a delegating run returned this run's completed result with
// (fix6, docs/delegation.md "Correction"): recorded by the intake from the
// parent's delivered request, on a completed execution only. While it is
// not addressed the run is not completed: its agent owes the next move.
// `addressed`: work was added or reopened after it arrived (`work`: the
// ordinary adjustment, or a completed node started again), or the agent
// recorded that nothing needs to change (`no-change`).
export interface Correction {
  id: string
  // Who returned it: a delegating run's correction request (fix6), or the
  // run that requested this one (`request`, tidy p3: input.entrustedBy names
  // it, <project>/<workflow>/<run>), returning its result directly.
  delegation?: { uid: string; revision: number }
  request?: { run: string }
  evidence?: string // tidy p3: what the requester checked
  result: { seq: number } // the completing entry of the result it returns
  text: string // what the child is asked to add
  reason: string // why the result was returned
  from: string // whose words (the parent's agent, or the person it relays)
  by: string
  at: string
  via: string
  source?: SourceRef
  during: string | null // the attempt open when it arrived
  takenUp: { at: string; by: string; attempt: string | null; note: string } | null
  addressed: { seq: number; at: string; how: 'work' | 'no-change' } | null
}
export const CORRECTION_ID = /^c[0-9]{1,4}$/
export const openCorrections = (s: Pick<RunState, 'corrections'>): Correction[] => Object.values(s.corrections ?? {}).filter(c => !c.addressed)
export interface Question {
  id: string
  node: string | null
  text: string
  to: string
  askedBy: string
  asked: string
  answers: Answer[]
  takenUp: { by: string; at: string; answer: number } | null
  withdrawn: { by: string; at: string; reason: string } | null
  document?: DocumentEvidence // asked from the plan step: the plan.md it asked about (p5)
  subject?: DocumentEvidence[] // asked from the result-confirmation node: the deliverables it presents (p6)
  presentation?: { id: string; revision: string } // the presentation it asks about (p7); subject = its files
  output?: { id: string; digest: string } // the external output it asks about (project_migration p6); its manifest is in the subject
  handBack?: ChoiceTarget // workflow_oriented p3: the service's question whether the request belongs there (answers: there | here)
  // fixes/stall p1: the child's question of a delegation this question asks a person on the parent's behalf (the
  // linked wait): while it is open the person holds the move; their answer wakes the run to relay it.
  relays?: { delegation: string; question: string; event: number }
  // fixes/stall p3: the immutable scope proposal this question asks about (WFE's binding, never the caller's), or
  // the binding of the child's question it relays (with `origin`)
  scope?: ScopeBinding
}
// workflow_oriented p3 (docs/runs.md *Choice and hand-back*): whether this workflow serves the
// request or another does, as the executing agent recorded it (`agdev core run choice`). `other` asks the
// requester (`question`); `kept` is their answer *here*, `handedBack` their answer *there*.
export interface ChoiceTarget { project: string; workflow: string }
export interface Choice {
  mode: 'here' | 'other'
  target: ChoiceTarget | null
  because: string
  at: string; by: string; seq: number
  question?: string
  kept?: { by: string; at: string; answer: string }
}
export interface HandedBack { to: ChoiceTarget & { run: string; workspace: string }; question: string; from: string; answer: string; at: string; by: string; seq: number }
export const HAND_BACK_ANSWER = /^\s*(there|here)\b/i
export const handBackAnswer = (text: string): 'there' | 'here' | null => (HAND_BACK_ANSWER.exec(text)?.[1].toLowerCase() as 'there' | 'here' | undefined) ?? null
// The hand-back question still waiting for the requester's answer (or for the service to act on it).
export const openHandBack = (s: Pick<RunState, 'questions'>): Question | undefined => Object.values(s.questions ?? {}).find(q => q.handBack && !q.takenUp && !q.withdrawn)
export interface Artifact { path: string; node: string | null; title: string; by: string; at: string }
// A presentation (p7, docs/presentations.md): one frozen revision of the
// run's result, copied into the run folder by the file layer, served on this
// host for a person's review. The record names its files by hash, the
// revision (the manifest digest) and the lifecycle facts this host
// observed; where it is served (port, process) is host state, referenced
// here only by the instance id.
export const PRESENTATION_ID = /^p[0-9]{1,6}$/
export const PRESENTATION_STATES = ['registered', 'available', 'stopped', 'failed', 'stop-failed'] as const
export type PresentationState = typeof PRESENTATION_STATES[number]
export const OBSERVATIONS = ['available', 'stopped', 'failed', 'stop-failed'] as const
export type Observation = typeof OBSERVATIONS[number]
export interface PresentationManifest {
  revision: string // sha256:<hex> of the canonical manifest
  entry: string // folder-relative: content/<path>
  review: string // folder-relative: review.md
  files: DocumentEvidence[] // project-relative paths inside the presentation folder
  // fixes/stall p7 (docs/presentations.md *Native presentations*): a desktop program launched on a review PC instead
  // of a page served here. Absent: the web kind (unchanged). `native.launch` null: manual launch only (no managed window).
  kind?: 'native'
  native?: NativeSpec
  executables?: string[] // folder-relative files frozen with their executable mode (native only)
}
// What a native presentation launches, frozen in its revision: the platform it runs on, the executable (folder-relative,
// inside content/; for a macOS .app the binary in Contents/MacOS), its arguments, what the review PC must provide, and
// how readiness is acknowledged (the viewer writes its launch id to $AGDEV_PRESENT_READY once its window is drawn).
export interface NativeSpec { platform: 'darwin' | 'linux' | 'windows'; launch: string | null; args: string[]; requires: string[]; ready: 'viewer'; manual?: string }
export const NATIVE_PLATFORMS = ['darwin', 'linux', 'windows'] as const
// One explicit opening of a native presentation (fixes/stall p7): who asked, on which display worker, who closes it,
// until when, and for which review round (if any). Recorded with the observation that made it available.
export interface PresentationOpening { receipt: string; worker: string; launch: string; requestedBy: string; closer: string; expires: string; review?: string; because?: string }
// How a native opening ended: the person closed the app (`closed`), an explicit stop or review cleanup (`stopped`),
// its expiry (`expired`), the run's cancellation (`cancelled`), the display session went away (`session-lost`), or it
// never became ready (`failed`). Closing is never approval.
export interface PresentationClosure { at: string; reason: 'closed' | 'stopped' | 'expired' | 'cancelled' | 'session-lost' | 'failed'; detail: string; launch: string }
export interface Presentation extends PresentationManifest {
  id: string
  node: string // the node that registered it
  title: string
  folder: string // project-relative: devdocs/runs/<wf>/<run>/presentations/<p>
  registered: { at: string; by: string; attempt: string | null }
  state: PresentationState
  instance: string | null // the serving instance last observed (a logical reference)
  last: { at: string; by: string; status: Observation; detail: string } | null
  // Nodes recorded afterwards that this presentation shows (fix5): the
  // registration stays as it was; a link is a later provenance record.
  links?: { node: string; seq: number; at: string; by: string }[]
  // fix6: the person asked for it to stay available after the review; who
  // stops it later (`owner`), on whose words. Serving on is then not a
  // forgotten cleanup.
  retained?: { at: string; by: string; note: string; owner: string; because?: Because }
  opening?: PresentationOpening | null // fixes/stall p7: the native opening last made available
  closure?: PresentationClosure | null // fixes/stall p7: how the last native opening ended
}
export const isNative = (p: Pick<PresentationManifest, 'kind'>) => p.kind === 'native'
// A durable managed process (fixes/stall p5, docs/workers.md *Managed processes*): a job a worker's supervisor
// runs beyond the attempt that started it. The record holds the reservation, the node that waits on it, the
// result the worker reported and who collected it; the process itself (pids, command, files) is the worker's.
export const PROCESS_ID = /^mp-[a-z0-9]{6,32}$/
export const PROCESS_WORK = ['succeeded', 'failed', 'timed-out', 'stopped', 'start-failed', 'unknown'] as const
export interface ManagedProcessOutput { path: string; sha256: string; bytes: number }
export interface ManagedProcessResult { at: string; by: string; seq: number; work: typeof PROCESS_WORK[number]; exit: number | null; detail: string; cleanup: string; outputs: ManagedProcessOutput[]; missing: string[]; count?: number }
export interface ManagedProcess {
  id: string
  node: string
  worker: string
  receipt: string // the launch's receipt: the same receipt is the same launch
  digest: string // of its immutable launch parameters
  name: string
  deadline: string
  resources?: Record<string, unknown>
  registered: { at: string; by: string; attempt: string | null; seq: number }
  state: 'registered' | 'running' | 'ended'
  last: { at: string; by: string; status: string; detail: string } | null
  result: ManagedProcessResult | null
  takenUp: { at: string; by: string; attempt: string | null; seq: number; note: string } | null
  // fixes/ch0010 p2: who asked (the run's own attempt, or nobody's attempt: a person), for which launch.
  stop: { at: string; by: string; reason: string; seq: number; attempt?: string | null; launch?: string | null } | null
  launch?: string // fixes/ch0010 p2: the first launch its worker confirmed (process.observe); a stop is bound to it
}
export const processWaitRef = (id: string) => `process:${id}`
// Open: something may still be serving it.
export const isOpen = (p: Pick<Presentation, 'state'>) => p.state === 'available' || p.state === 'stop-failed'
export const openPresentations = (s: Pick<RunState, 'presentations'>): Presentation[] => Object.values(s.presentations ?? {}).filter(isOpen)
export const presentationFolder = (r: RunRef, id: string) => `${runFolder(r)}/presentations/${id}`
const presentationNumber = (id: string) => Number(id.slice(1))
// The exact revision an acceptance is of (p9): the tree of each repository
// the run owns, as its copy held it when the decision was recorded.
export interface RevisionEntry { path: string; tree: string }
// A completed integration of an accepted result (p9, docs/integration.md):
// per repository, the shared target, the target commit it found, the run
// branch commit it integrated, how and the resulting commit.
export interface IntegrationRecord {
  decision: number // index into decisions
  at: string; by: string
  repositories: { path: string; target: string; observed: string; candidate: string; method: 'already' | 'fast-forward' | 'merge'; result: string }[]
  definitions?: DefinitionCheck // improve_wfrun p2: the workflows this integration added or changed, as they validate there
}
// `invalid` is the definitions' own content; `incomplete` means the check could
// not finish and says nothing about them.
export interface DefinitionFinding { file: string; status: string; state: 'valid' | 'invalid' | 'unchecked'; issues?: string[] }
export interface DefinitionCheck { revision: string; state: 'valid' | 'invalid' | 'incomplete'; detail?: string; findings: DefinitionFinding[] }

export function definitionLine(c: DefinitionCheck): string {
  const invalid = c.findings.filter(f => f.state === 'invalid')
  if (c.state === 'invalid') return `A workflow this run changed cannot run: ${invalid.map(f => `${f.file}: ${f.issues?.join('; ') ?? 'invalid'}`).join(' · ')}. It is on the default branch at ${c.revision.slice(0, 10)} and stays NOT READY until corrected (agdev core delegate targets).`
  if (c.state === 'incomplete') return `The workflows this run changed could not be fully checked (${c.detail ?? 'unknown'}): ${c.findings.map(f => f.file).join(', ')}. That is no verdict on them; agdev core delegate targets shows their readiness.`
  return `The workflows this run changed validate at ${c.revision.slice(0, 10)}: ${c.findings.map(f => f.file).join(', ')}.`
}
export interface Decision {
  decision: 'accepted' | 'rejected'; by: string; at: string; evidence: string; note: string
  revision?: RevisionEntry[] // p9: what an acceptance binds to (recorded by the file layer)
  // A decision the person gave by answering the result-confirmation
  // question (p6): which question and answer, whose words, and the
  // deliverables (by hash) it confirmed.
  confirmation?: { question: string; answer: number; from: string; source?: SourceRef; subject: DocumentEvidence[]; presentation?: { id: string; revision: string }; output?: { id: string; digest: string } }
}
export interface Execution {
  state: ExecutionState
  counts: Record<NodeState, number>
  ready: string[]
  blocked: string[]
  active: string[]
  waiting: { node: string; holder: string; on: WaitOn }[]
  failed: string[]
  // improve_wfnode p1, when there are any: examples not yet specialized. Not
  // work: outside counts, ready and blocked; the run owes a revision for them.
  examples?: string[]
}

// Execution control (p4): which launch of the executor is current, how the
// last one ended, and whether the work is held until a person resumes it.
// `running` on a node says work started; whether a process is alive is a
// fact of the execution host, not of this record.
export const ATTEMPT_OUTCOMES = ['exited', 'stopped', 'interrupted', 'unknown'] as const
export type AttemptOutcome = typeof ATTEMPT_OUTCOMES[number]
export type HoldKind = 'stopped' | 'interrupted' | 'unknown'
// doer p2 (docs/execution-methods.md *Scope node*): a run branch's head when an attempt began, and what
// changed in the copy since then when it ended (paths in all, inside the run folder, outside it, and a few
// of those outside).
export interface AttemptHead { path: string; commit: string }
export interface AttemptChanges { from: AttemptHead[]; paths: number; run: number; outside: number; sample: string[] }
// Why an attempt's end held the run (project_migration p8 ex1), recorded on
// holds derived from entries that ask for it (`attempt.end` `explain:
// cause`); the hold's reason keeps the full sentence. `left-running` and
// `left-ready`: work the attempt left; `nothing-recorded`: it ended with no
// work ever recorded (agops recover/run-013…025 ran, recovered their target
// and recorded nothing of their own); `missed-event`: a child's fact it was
// launched for and did not take up; `process`: the executor saw the process
// fail (`detail`); `lost`: the process was gone and its outcome is unknown.
export type HoldCause =
  | { code: 'left-running' | 'left-ready' | 'left-examples' | 'nothing-recorded' | 'review-unprepared' | 'node-untouched'; nodes: string[] }
  | { code: 'missed-event'; events: { delegation: string; n: number; type: string }[] }
  | { code: 'missed-correction'; corrections: string[] } // fix6: a correction left unaddressed
  | { code: 'missed-review'; reviews: string[] } // p17: requested changes left unaddressed
  | { code: 'owed-answer'; owed: { delegation: string; question: string; event: number }[] } // cluster_building p2: a child's question taken up and not answered
  | { code: 'process'; detail: string; kind?: EndKind; worker?: string }
  | { code: 'transfer-untaken'; transfer: string; nodes: string[] } // ch-0012 p3: a destination attempt ended before starting the transferred node
  | { code: 'lost' }
// failure_farming p3: what an attempt's end is known to be, beyond its exit code, decided by WFE (`auth`: the
// session's log says the agent's login was lost) or reported by the executor (`timeout`: it stopped the attempt at
// its time limit). Absent: not known. Carried by `attempt.end` entries written since p3 (with the worker that ran
// it) into the hold's `process` cause; older entries replay as they were.
export const END_KINDS = ['auth', 'timeout'] as const
export type EndKind = typeof END_KINDS[number]
// The person's words a recorder acted on (p9): when an agent stops, resumes
// or cancels a run because of an answer or an instruction, it records the
// operation as itself and names them here.
// expo p2 (docs/reviews.md *Looked over together*): the person looked over
// this finished run together with others on an occasion, without assessing it
// on its own. Weaker than a review, stronger than nothing; no approval, no
// acceptance, no permission to integrate. `occasion` is free text the core
// does not interpret; `service` the page or service that recorded it;
// `relayed` an agent that recorded the person's own words (in its own run).
export interface LookedOver { by: string; at: string; seq: number; occasion: { label: string; ref?: string }; via: string; service?: string; receipt?: string; relayed?: { by: string; run: string; because: Because } }
export const LEVELS = ['reviewed', 'looked-over', 'none'] as const
export type RunLevel = typeof LEVELS[number]
// The derived level (never stored): a round a person approved > looked over > none.
// A synthetic check is not a person's review: it counts as none and is said so.
export function runLevel(s: Pick<RunState, 'reviews' | 'lookedOver'>): { level: RunLevel; synthetic?: boolean; reviewed?: { review: string; by: string; at: string }; lookedOver?: { by: string; at: string; occasion: { label: string; ref?: string } } } {
  const approved = Object.values(s.reviews ?? {}).filter(r => r.decision?.outcome === 'approved')
  const real = approved.filter(r => !r.decision!.synthetic).at(-1)
  const synthetic = approved.some(r => r.decision!.synthetic) || undefined
  const last = s.lookedOver?.at(-1)
  const lookedOver = last ? { by: last.by, at: last.at, occasion: last.occasion } : undefined
  if (real) return { level: 'reviewed', reviewed: { review: real.id, by: real.decision!.by, at: real.decision!.at }, ...(lookedOver ? { lookedOver } : {}), ...(synthetic ? { synthetic } : {}) }
  if (lookedOver) return { level: 'looked-over', lookedOver, ...(synthetic ? { synthetic } : {}) }
  return { level: 'none', ...(synthetic ? { synthetic } : {}) }
}
export type Because = { kind: 'answer'; question: string; answer: number; from: string } | { kind: 'instruction'; instruction: string; from: string }
export interface Control {
  // node (doer p2, scope node): the node the core began this attempt for (null: none, rule 4); absent under scope run.
  attempt: { id: string; reason: string; began: string; backend: string | null; settings?: AttemptSettings; node?: string | null } | null // the open attempt; backend: what served it (Agent ≠ Model)
  attempts: number
  last: { id: string; outcome: AttemptOutcome; ended: string; detail: string; backend: string | null; node?: string | null } | null
  hold: { kind: HoldKind; since: string; by: string; reason: string; because?: Because; cause?: HoldCause; handoff?: Handoff } | null // nothing resumes it but run.resume
  stop: { at: string; by: string; reason: string; because?: Because } | null // stop requested; not yet confirmed by the attempt's end
  // The execution profile a person chose when resuming (project_migration
  // p6 ex2): later attempts resolve it instead of the definition's. Which
  // model serves the run is the person's choice; who performs it (the
  // agent) and what it may touch stay the definition's. Absent: the
  // definition's profile. `previous`: the choice it replaced (null: the
  // definition's).
  profile?: { name: string; seq: number; at: string; by: string; previous: string | null }
}

// failure_farming p2 (docs/observation.md *Hand-off*): an interrupted or unknown hold handed to a
// person by whoever concluded that a person must act (a recovering agent, Omni, a person): who,
// what they must do, the command to run afterwards, and the incident it was concluded for. The
// hold stays; run.recover or run.resume lifts it with the hand-off.
export interface Handoff { to: string; needs: string; then: string | null; by: string; at: string; seq: number; incident: string | null }
// A recovery (observer p3, docs/observation.md): an interrupted or unknown
// hold lifted by a recovering agent for an incident, naming the attempt
// whose end held the run and the recovering agent's own run and attempt.
export interface RecoveryAgent { workspace: string; workflow: string; run: string; attempt: string }
// `lifted`: the hold the recovery lifted, or null for an unowned continuation
// (work left ready or an answer recorded, nothing queued, no hold).
export interface Recovery { seq: number; at: string; by: string; incident: string; attempt: string; lifted: HoldKind | null; reason: string; agent?: RecoveryAgent }
export const INCIDENT_ID = /^[A-Za-z0-9][A-Za-z0-9:._#-]{0,79}$/

// ---- transfers (ch-0012 p3, docs/runs.md *Transfers*) -----------------------------------------------------------
//
// A running attempt that finds its node needs another worker of this installation asks for the move
// (transfer.request), parks the node on the transfer and ends normally. The record then carries the obligation from
// accepted intent to take-up on the destination; no queue row, event or clock settles it. One active transfer per run
// (an assignment covers the whole run). Its id is `t<seq>` of the opening entry; with the run's creation identity it
// is unique (server: transferUid). Phases are derived from the entries below; holds, stops and cancellation stay
// orthogonal and keep their meanings.
//
//   yielding   intent accepted, the source attempt open: it finishes its hand-off and exits; nothing new begins
//   uncertain  the source attempt ended without a clean yield (interrupted, lost): an authorized resolution decides
//   yielded    clean end recorded; the source checkpoint is not confirmed yet (WFE or the source worker publishes)
//   published  WFE verified the source's publication (transfer.publish): coordination (or the automatic policy) decides
//   refused    coordination refused the destination: visible until the owner or a recovery resolves it
//   assigned   an assignment to the target is recorded: WFE owes one continuation there (owedInputs kind transfer)
//   launched   a destination attempt began with the transfer's evidence: it starts the node first
//   taken-up | withdrawn | superseded | cancelled   closed; late effects are refused, the entries stay
export const TRANSFER_PHASES = ['yielding', 'uncertain', 'yielded', 'published', 'refused', 'assigned', 'launched', 'taken-up', 'withdrawn', 'superseded', 'cancelled'] as const
export type TransferPhase = typeof TRANSFER_PHASES[number]
export const TRANSFER_CLOSED: readonly TransferPhase[] = ['taken-up', 'withdrawn', 'superseded', 'cancelled']
export const TRANSFER_ID = /^t[0-9]{1,9}$/
export interface TransferLaunch { attempt: string; seq: number; at: string; ended?: { seq: number; at: string; outcome: AttemptOutcome } }
export interface Transfer {
  id: string; seq: number; at: string; by: string
  node: string // the work node that continues on the destination
  from: { attempt: string; worker: string | null } // the source attempt and the worker it ran on (null: the area's default)
  to: string // the destination worker
  reason: string; handoff: string // why, and what the destination needs to know (the remaining work)
  inputs: string[] // durable references the hand-off names (paths in the run's copy, revisions, artifacts)
  revision: string // the placement revision at intent (P1's, unchanged until the assignment)
  previous?: string // the transfer this one supersedes (an owner's retarget)
  phase: TransferPhase
  yielded?: { attempt: string; seq: number; at: string; outcome: AttemptOutcome; clean: boolean; detail?: string }
  publication?: { checkpoint: number | null; state: 'published' | 'nothing' | 'accepted'; seq: number; at: string; by: string; note?: string }
  refusal?: { seq: number; at: string; by: string; reason: string }
  assignment?: { seq: number; at: string; by: string }
  launches: TransferLaunch[]
  takenUp?: { attempt: string; seq: number; at: string }
  closed?: { seq: number; at: string; by: string; reason: string }
  resolutions?: { seq: number; at: string; by: string; action: 'withdraw' | 'proceed' | 'retarget'; reason: string; to?: string }[]
}
export const transferOpen = (t: Pick<Transfer, 'phase'>) => !TRANSFER_CLOSED.includes(t.phase)
// The run's one open transfer, if any.
export function activeTransfer(s: Partial<Pick<RunState, 'transfers'>>): Transfer | null {
  return Object.values(s.transfers ?? {}).find(transferOpen) ?? null
}
// Who holds the transfer's next move, and what wakes it (views, coordination, observation).
export function transferNext(t: Transfer): { holder: string; text: string } {
  switch (t.phase) {
    case 'yielding': return { holder: `attempt ${t.from.attempt}`, text: `the source attempt finishes its hand-off and ends normally` }
    case 'uncertain': return { holder: 'the owner or a recovery (agdev core run transfer-resolve)', text: `the source attempt ${t.yielded?.attempt ?? t.from.attempt} ended ${t.yielded?.outcome ?? 'without a clean yield'}${t.yielded?.detail ? ` (${t.yielded.detail})` : ''}; proceed or withdraw is an authorized resolution` }
    case 'yielded': return { holder: `WFE (publication of the source copy${t.from.worker ? ` on ${t.from.worker}` : ''})`, text: 'the source checkpoint is not confirmed yet' }
    case 'published': return { holder: 'coordination (or WFE\'s automatic policy)', text: `approve the move to ${t.to} (an assignment), defer or refuse it` }
    case 'refused': return { holder: 'the owner or a recovery (agdev core run transfer-resolve)', text: `coordination refused the move to ${t.to}: ${t.refusal?.reason ?? ''}` }
    case 'assigned': return { holder: `WFE (one continuation on ${t.to})`, text: t.launches.some(l => l.ended) ? `the last destination attempt ended before taking it up; a recovery or resume continues it` : 'queued for the destination, subject to admission and holds' }
    case 'launched': return { holder: `attempt ${t.launches.at(-1)?.attempt ?? '?'} on ${t.to}`, text: `it starts ${t.node} first` }
    default: return { holder: 'nobody', text: `closed (${t.phase})` }
  }
}
// ch-0012 p4: the history entry that put the transfer in its current phase (the phase's clock). Only an entry whose
// change names this transfer and this phase counts, so an index refresh, an unrelated node update, a note or a
// repeated permission never moves it. Null when the history carries no such entry (a record written before p3's
// change field, or a phase the history cannot place): callers say so instead of guessing.
export interface TransferEntry { seq: number; at: string; by: string; op: string }
export function transferPhaseEntry(history: readonly { seq: number; at: string; by: string; op: string; change?: Change }[] | undefined, t: Pick<Transfer, 'id' | 'phase'>): TransferEntry | null {
  for (let i = (history?.length ?? 0) - 1; i >= 0; i--) {
    const h = history![i]
    const c = h.change?.transfer
    if (c && c[0] === t.id && c[2] === t.phase) return { seq: h.seq, at: h.at, by: h.by, op: h.op }
  }
  return null
}
// ch-0012 p4: the transfer in a person's words: where the work is, the phase and since when, what was last confirmed,
// what blocks it and who moves next (views: CLI, GUI, Signaller; Observer reads the structured facts instead).
export interface TransferProgress { id: string; node: string; from: string; to: string; phase: TransferPhase; since: string | null; sinceSeq: number | null; confirmed: string; blocker: string; next: string; trigger: string; open: boolean }
export function transferProgress(rec: Pick<RunState, 'transfers'> & { history?: HistoryEntry[] }, t: Transfer): TransferProgress {
  const e = transferPhaseEntry(rec.history, t)
  const last = t.takenUp ? `taken up by attempt ${t.takenUp.attempt} at ${t.takenUp.at}`
    : t.launches.at(-1) ? `destination attempt ${t.launches.at(-1)!.attempt} began ${t.launches.at(-1)!.at}${t.launches.at(-1)!.ended ? `, ended ${t.launches.at(-1)!.ended!.outcome} ${t.launches.at(-1)!.ended!.at}` : ''}`
    : t.assignment ? `assigned to ${t.to} at ${t.assignment.at} by ${t.assignment.by}`
    : t.refusal ? `refused at ${t.refusal.at} by ${t.refusal.by}`
    : t.publication ? `source copy ${t.publication.state === 'accepted' ? 'accepted as it is' : 'verified'} at ${t.publication.at}${t.publication.checkpoint ? ` (checkpoint ${t.publication.checkpoint})` : ''}`
    : t.yielded ? `source attempt ${t.yielded.attempt} ended ${t.yielded.outcome} at ${t.yielded.at}`
    : `requested at ${t.at} by attempt ${t.from.attempt}`
  const nx = transferNext(t)
  const trigger: Record<TransferPhase, string> = {
    yielding: 'the source attempt\'s end', uncertain: 'an authorized resolution (transfer-resolve)', yielded: 'the source checkpoint\'s publication',
    published: 'coordination\'s decision (or WFE\'s automatic assignment)', refused: 'an authorized resolution (transfer-resolve)',
    assigned: 'the continuation\'s admission and claim on the destination', launched: `the destination attempt's start of ${t.node}`,
    'taken-up': 'nothing (closed)', withdrawn: 'nothing (closed)', superseded: 'nothing (closed)', cancelled: 'nothing (closed)',
  }
  return { id: t.id, node: t.node, from: t.from.worker ?? 'the default worker', to: t.to, phase: t.phase, since: e?.at ?? null, sinceSeq: e?.seq ?? null,
    confirmed: last, blocker: transferOpen(t) ? nx.text : t.closed?.reason ?? `closed (${t.phase})`, next: nx.holder, trigger: trigger[t.phase], open: transferOpen(t) }
}
// The run's last closed transfer, for a compact outcome once nothing is open (views).
export function lastClosedTransfer(s: Partial<Pick<RunState, 'transfers'>>): Transfer | null {
  return Object.values(s.transfers ?? {}).filter(t => !transferOpen(t)).sort((a, b) => b.seq - a.seq)[0] ?? null
}

// Where the run's work is kept (p9, docs/storage.md): its own branch in
// each repository it owns, the commit each started from and the branch an
// integration goes to. Portable: names and commits, never paths or URLs.
// Absent for a run kept in the project workspace (created there by an IDE
// agent, or recorded before p9 and not migrated).
export interface RunStorage {
  kind: 'run-copy'
  branch: string
  repositories: { path: string; base: string | null; branch: string | null; target: string | null }[]
}

// A standing run (workflow_editor p18, docs/runs.md *Standing runs*): a
// conversation's conductor, one run for the conversation's life. Its graph
// grows turn by turn; when its recorded work is all done it rests (`idle`)
// instead of completing, holds no attempt and no slot, and the
// conversation's next event continues it. `state` follows the room: `open`
// (facilitated and open: its events continue it), `suspended`
// (facilitation ended: nothing unsolicited comes to it, what it asked
// still does), `closed` (the room is closed: nothing continues it; resting
// then, its execution is finalized as `completed` until the room reopens).
// The conversation records the same transitions on its side; this is the
// run's own reading of them, kept with its history.
export const STANDING_STATES = ['open', 'suspended', 'closed'] as const
export type StandingState = typeof STANDING_STATES[number]
// One continuation from rest: the ponder node WFE appended for the events
// that arrived while nothing of the run was ready or running.
export interface StandingWake { n: number; node: string; seq: number; at: string; by: string; events: string[] }
export interface Standing {
  role: 'conductor'
  conversation: string
  state: StandingState
  since: string; seq: number; by: string; reason: string // the transition that set `state`
  replaces?: string // <project>/<workflow>/<run>: the cancelled conductor this one explicitly replaces
  wakes: StandingWake[]
  // Events present at a transition (establishing an existing run, reopening
  // a closed room): instruction ids (`i4`), answers to a question no node
  // waits on (`q1#0`: answer 0 of q1) and delegation facts (`d1#3`).
  // They continue nothing until released (standing.release, the person's
  // resume); a later attempt may read them, and the brief says they are held.
  held: string[]
}
export const STANDING_EVENT = /^(i[0-9]{1,6}|d[0-9]{1,6}#[0-9]{1,6}|q[0-9]{1,6}#[0-9]{1,6})$/
const RUN_NAME = /^[a-z0-9][a-z0-9_.-]{0,63}\/[a-z0-9][a-z0-9_.-]{0,63}\/run-[a-z0-9][a-z0-9_.-]{0,59}$/

export interface RunState {
  schema: string
  project: string
  // failure_farming p2: cancelled nodes are dropped (their dependants proceed) from the
  // first entry that carries `drops: 'cancelled'`. Every new entry carries it until the
  // state has it; a history recorded before replays as it was (a cancelled node blocked).
  drops?: 'cancelled'
  createdAs?: string // rename/warden: the project this run was created in, when it has since been renamed; its uid keeps it
  workflow: string
  run: string
  created: string
  input: RunInput
  executor: Executor
  predecessor: RunRef | null
  definition: DefinitionRef
  context: { repositories: RepoContext[]; catalog?: CatalogContext } // catalog (p7/ex1): what the run was given of the person's node catalog
  storage?: RunStorage // p9: present when the run has its own working copy
  nodes: Record<string, NodeRecord>
  questions: Record<string, Question>
  instructions?: Record<string, Instruction> // present once the first one arrives (p6)
  presentations?: Record<string, Presentation> // present once the first one is registered (p7)
  processes?: Record<string, ManagedProcess> // present once the first durable managed process is registered (fixes/stall p5)
  inputs?: Record<string, InputSet> // present once the first input set is selected (project_migration p6)
  outputs?: Record<string, ExternalOutput> // present once the first external output is published (project_migration p6)
  integrations?: IntegrationRecord[] // present once the first one completed (p9)
  recoveries?: Recovery[] // present once the first run.recover is recorded (observer p3)
  assignments?: NodeAssignment[] // present once the first run.assign is recorded (project_migration p7)
  sessions?: SessionRecord[] // present once an attempt recorded its session (agent_session p1); the last open one is current
  delegations?: Record<string, Delegation> // present once the first dispatch is recorded (p10, docs/delegation.md)
  transfers?: Record<string, Transfer> // present once the first transfer is requested (ch-0012 p3)
  corrections?: Record<string, Correction> // present once a delegating run first returned this run's result (fix6)
  reserved?: Record<string, ReservedPoint> // situation_aware_workflow p1: points reserved for the person this cycle run reached (cycle.reserve)
  obligations?: Record<string, ReviewObligation> // situation_aware_workflow p3: the person's review of what this one-off run delivers (delivery.require, by WFE)
  reviews?: Record<string, ReviewRound> // present once the first human review round is prepared (p17, docs/reviews.md)
  lookedOver?: LookedOver[] // present once the person first looked it over together with others (expo p2)
  standing?: Standing // present while the run is (or was) a conversation's standing conductor (p18)
  choice?: Choice // workflow_oriented p3: the latest choice recorded (agdev core run choice)
  handedBack?: HandedBack // workflow_oriented p3: handed back to another workflow (with `cancelled` set: nothing executes it again)
  artifacts: Artifact[]
  decisions: Decision[]
  cancelled: { reason: string; at: string; by: string; because?: Because } | null
  control: Control
  execution: Execution
  started: string | null
  ended: string | null
  updated: string
  seq: number
}

// ---- operations (history entries) ---------------------------------------------

export type OpInput =
  | { op: 'run.create'; project: string; workflow: string; run: string; input: RunInput; executor: Executor; predecessor: RunRef | null; definition: DefinitionRef; context: RunState['context']; nodes: string[]; storage?: RunStorage; standing?: { conversation: string; replaces?: string } }
  | { op: 'node.start'; node: string; reason?: string; guide?: { ref: string; sha256: string; bytes: number } } // guide (workflow_oriented p2): the node's guide its brief gave, by hash
  | { op: 'node.progress'; node: string; text: string }
  | { op: 'node.wait'; node: string; reason: string; holder?: string; external?: string; deadline?: string; delegation?: string }
  // asGuided (workflow_oriented p3 ex1): completed after the completion check (a node with a guide or
  // expectations completed under WFE_NODE_MIN_SECONDS after its start, no progress note between), with
  // how soon and where its text had been given.
  | { op: 'node.complete'; node: string; outcome: string; artifacts?: string[]; document?: DocumentEvidence; agreement?: string; asGuided?: { seconds: number; given: string[] }; handover?: string }
  // workflow_oriented p3 ex1: nodes' briefs given to the executing agent, by hash, and at which moment:
  // `ready` (the attempt's brief, or the answer of the completion that made the node ready), `start`
  // (also on node.start's own `guide`), `complete-check` (a completion that came too soon).
  | { op: 'node.given'; given: NodeGiven[] }
  // `claims` is what the caller names; the file layer checks it into `evidence`.
  | { op: 'expectation.assess'; node: string; key: string; status: string; note?: string; evidence?: RetroEvidence[]; claims?: EvidenceClaims }
  | { op: 'node.fail'; node: string; reason: string }
  | { op: 'node.cancel'; node: string; reason: string }
  | { op: 'question.ask'; question: string; node?: string; text: string; to: string; document?: DocumentEvidence; plan?: boolean; subjects?: string[]; subject?: DocumentEvidence[]; presentation?: string; output?: string; adjustment?: string; relays?: { delegation: string; question: string }; scopeProposal?: string; scope?: ScopeBinding }
  | { op: 'question.answer'; question: string; text: string; from?: string; source?: SourceRef; delegation?: { uid: string; answer: number }; ifOpen?: boolean; scope?: ScopeDecisionRecord }
  | { op: 'instruction.receive'; instruction?: string; text: string; from: string; source?: SourceRef }
  | { op: 'instruction.ack'; instructions: string[]; response: string; note: string; notReview?: string }
  | { op: 'question.take-up'; question: string; answer?: number }
  | { op: 'question.withdraw'; question: string; reason: string }
  // workflow_oriented p3: the executing agent's choice; `other` carries the question the service composed.
  | { op: 'run.choice'; mode: 'here' | 'other'; target?: ChoiceTarget; because: string; question?: { id?: string; text: string; to: string } }
  // workflow_oriented p3: the service acting on the requester's answer to a hand-back question.
  | { op: 'run.hand-back'; question: string; answer: 'there' | 'here'; to?: ChoiceTarget & { run: string; workspace: string } }
  | { op: 'artifact.attach'; path: string; node?: string; title?: string }
  | { op: 'run.cancel'; reason: string; because?: BecauseRef }
  | { op: 'run.decide'; decision: 'accepted' | 'rejected'; evidence?: string; note?: string; question?: string; answer?: number; subject?: DocumentEvidence[]; revision?: RevisionEntry[] }
  | { op: 'run.integrate'; decision: number; repositories: IntegrationRecord['repositories']; integration?: string; definitions?: DefinitionCheck }
  // p9 migration: a run recorded in the project workspace now lives in its
  // own copy. Nothing else changes: nodes, questions, holds and decisions
  // stay as they were; what it published before stays published.
  | { op: 'run.relocate'; storage: RunStorage; note: string }
  // rename/warden: the project was renamed. The run's current project changes;
  // its creation identity (uid, branch, frozen definition) does not.
  | { op: 'run.rename-project'; from: string; to: string; note: string }
  // project_migration p7: the run is performed by another execution node
  // from its next attempt on. Never automatic: recorded with who and why,
  // only while no attempt is open.
  | { op: 'run.assign'; node: string; reason: string; amend?: boolean }
  // node, heads (doer p2): under scope node, the node the core began the attempt for (null: none) and the
  // run branches' heads at its beginning (the start of its commit range).
  | { op: 'attempt.begin'; attempt: string; reason: string; backend?: string; settings?: AttemptSettings; node?: string | null; heads?: AttemptHead[]; keepsProfileFrom?: true; placement?: { worker: string; revision: string }; transfer?: string }
  // `waits` (project_migration p8): ready work beside a wait is left for the
  // attempt the wait's answer starts. Absent on entries written before, which
  // replay as they were decided.
  // `explain` (project_migration p8 ex1): a hold this end derives records its
  // structured cause; absent on entries written before, which replay as they were.
  // changes (doer p2, scope node): what the copy changed since the attempt's heads, before the checkpoint commits it.
  | { op: 'attempt.end'; attempt: string; outcome: AttemptOutcome; detail?: string; waits?: 'defer-ready'; explain?: 'cause'; owes?: 'check'; reviews?: 'prepare'; changes?: AttemptChanges; kind?: EndKind; worker?: string }
  // agent_session p1: what the harness reported of the open attempt's
  // session (`attached`: its id), or a replacement before anything was
  // launched in it (`replaced`: the resumed session is missing on the host;
  // `id` is the new one).
  | { op: 'attempt.session'; attempt: string; event: 'attached' | 'replaced'; id: string | null; reason?: string }
  // workflow_editor p13: whether the prepared context reached the launched
  // process (`delivered`: the prompt carrying it was written to the
  // harness; `undelivered`: the launch failed before that). Delivery is not
  // proof that the agent read or used it.
  | { op: 'attempt.context'; attempt: string; event: 'delivered' | 'undelivered'; snapshot: string; detail?: string }
  // A person or a recovering agent ends the run's current session; the next
  // attempt starts a new one from the records.
  | { op: 'session.retire'; reason: string; because?: BecauseRef }
  | { op: 'run.stop'; reason: string; because?: BecauseRef }
  | { op: 'run.resume'; reason: string; because?: BecauseRef; profile?: string }
  // observer p3: a recovering agent continues an interrupted/unknown hold for an incident.
  | { op: 'run.recover'; incident: string; attempt: string; reason: string; agent?: RecoveryAgent }
  // failure_farming p2: an interrupted/unknown hold handed to a person.
  | { op: 'run.handoff'; to: string; needs: string; then?: string | null; incident?: string | null }
  // ch-0012 p3 (docs/runs.md *Transfers*): the move of a running node's work to another worker of this installation.
  // request and withdraw: the source attempt's own; publish: WFE's verification of the source copy; refuse:
  // coordination's; resolve: an authorized resolution (the owner's shell, a person, a recovery) outside any attempt.
  | { op: 'transfer.request'; node: string; to: string; reason: string; handoff: string; inputs?: string[]; worker?: string | null }
  | { op: 'transfer.withdraw'; transfer: string; reason: string }
  | { op: 'transfer.publish'; transfer: string; checkpoint: number | null; state: 'published' | 'nothing'; note?: string }
  | { op: 'transfer.refuse'; transfer: string; reason: string }
  | { op: 'transfer.resolve'; transfer: string; action: 'withdraw' | 'proceed' | 'retarget'; reason: string; to?: string }
  | { op: 'presentation.register'; presentation?: string; node: string; title: string; manifest?: PresentationManifest }
  | { op: 'presentation.observe'; presentation: string; status: Observation; instance?: string; detail?: string; opening?: PresentationOpening; closure?: PresentationClosure }
  // fixes/stall p5: a durable managed process. register is the executor's (the reservation and its node's wait, in
  // one entry, before the worker releases the job); observe and result are what the owning worker reported; take-up
  // is the executor's (a later attempt collects the result, and the node runs again); stop is anyone's request.
  | { op: 'process.register'; process: string; node: string; worker: string; digest: string; name: string; deadline: string; resources?: Record<string, unknown> }
  | { op: 'process.observe'; process: string; status: string; detail?: string; launch?: string }
  | { op: 'process.result'; process: string; work: string; exit?: number | null; detail?: string; cleanup?: string; outputs?: ManagedProcessOutput[]; missing?: string[]; count?: number }
  | { op: 'process.take-up'; process: string; note?: string }
  | { op: 'process.stop'; process: string; reason: string; launch?: string }
  // project_migration p6 (docs/shares.md). The file layer reads the share,
  // writes the manifest and gives its facts; select and publish are the
  // executor's, observe is a host fact (like presentation.observe).
  | { op: 'input.select'; input?: string; node: string; ref: string; staging: Staging; manifest?: { file: string; digest: string; count: number; bytes: number } }
  | { op: 'input.observe'; input: string; status: SetObservation; detail?: string }
  | { op: 'output.publish'; output?: string; node: string; title: string; candidate: string; ref?: string; manifest?: { file: string; digest: string; count: number; bytes: number; inputs: string[] } }
  | { op: 'output.observe'; output: string; status: SetObservation; detail?: string }
  // completing (p8/ex2): the adjustment is made at the completion of that
  // running node; the next entry is its node.complete (one locked write).
  | { op: 'run.adjust'; revision: string; parent: string; file: string; sha256: string; definitionDigest: string; effective: EffectiveGraph; reason: string; source: AdjustSource; diff?: AdjustDiff; completing?: string }
  // fix5: a revision that adds one node and records it as already done, in
  // one entry: no start, no completion event, nothing scheduled in between.
  | { op: 'run.record-done'; revision: string; parent: string; file: string; sha256: string; definitionDigest: string; effective: EffectiveGraph; diff?: AdjustDiff; node: string; outcome: string; reason: string; artifacts?: string[]; evidence?: RetroEvidence[]; reported?: { started?: string | null; ended?: string | null }; presentation?: string }
  // p10 (docs/delegation.md). The parent agent's: dispatch, take-up, answer,
  // instruct, dispose. The system's: bind (the child the intake created
  // from the request post) and event (a fact of the child relayed).
  | { op: 'delegation.dispatch'; delegation: string; uid: string; node: string; target: DelegationTarget; request?: DocumentEvidence; original?: DocumentEvidence; onBehalfOf?: string; predecessor?: string; targetDigest?: string; delivery?: 'direct'; runProfile?: string; worker?: string }
  | { op: 'delegation.bind'; delegation: string; child: ChildRef; transport: TransportRef }
  | { op: 'delegation.event'; delegation: string; event: Omit<DelegationEvent, 'n' | 'at' | 'seq' | 'during' | 'wakes' | 'takenUp'> }
  | { op: 'delegation.take-up'; delegation: string; events: number[]; notices?: 'wait' | 'owed' }
  | { op: 'delegation.answer'; delegation: string; question: string; text: string; because?: BecauseRef; child?: string; scope?: ScopeDecisionRecord }
  | { op: 'delegation.instruct'; delegation: string; text: string; because?: BecauseRef; child?: string }
  | { op: 'delegation.dispose'; delegation: string; disposition: string; note: string; event?: number; manifest?: string }
  // fix6: the parent returns the child's current completed result to the
  // same child for correction (event and manifest name the result it saw);
  // the child's side: the intake records the delivered request on the
  // child, its agent takes it up (`noChange`: nothing needs to change).
  | { op: 'delegation.revise'; delegation: string; instruction: string; reason: string; event?: number; manifest?: string; because?: BecauseRef; followUp?: string; reopen?: boolean; evidence?: string; child?: string }
  | { op: 'delegation.attribute'; delegation: string; revision: number; origin: string; from: string; reason: string }
  // cluster_teamwork p5: a bound local delegation of the notifier/intake route
  // moves to direct delivery for what is recorded after this entry.
  | { op: 'delegation.reroute'; delegation: string; to: 'direct'; reason: string }
  | { op: 'correction.receive'; correction?: string; delegation?: { uid: string; revision: number }; request?: { run: string }; result: { seq: number }; text: string; reason: string; from: string; evidence?: string; source?: SourceRef }
  | { op: 'correction.take-up'; correction: string; note: string; noChange?: boolean }
  // fix6: the person asked for a presentation to stay available after its
  // review; who stops it, and on whose words. A record, not a stop or a keep-alive.
  | { op: 'presentation.retain'; presentation: string; note: string; owner: string; because?: BecauseRef }
  // p17 (docs/reviews.md): a human review round. prepare and take-up are the
  // run's agent's (its attempt); start and decide the person's (or an
  // identified actor's); serve and cleanup what WFE's host observed.
  | { op: 'review.reassign'; review: string; to: string; because: string; evidence?: string[]; expectState?: string; expectSeq?: number; assignment?: unknown }
  | { op: 'review.prepare'; review: string; uid: string; node: string; summary: string; subjects?: Omit<ReviewSubject, 'n'>[]; reviewer?: string; assignment?: unknown; previous?: string; drafts?: { path: string; sha256: string; bytes: number; id?: string; kind?: 'workflow' | 'fragment' }[]; trial?: string }
  | { op: 'review.start'; review: string; native?: { worker: string; hours: number } }
  | { op: 'review.serve'; review: string; start: number; subjects: Omit<SubjectServing, 'at' | 'start'>[] }
  | { op: 'review.decide'; review: string; outcome: string; feedback?: string; revisions?: string[]; synthetic?: boolean; because?: BecauseRef }
  | { op: 'review.cleanup'; review: string; results: Omit<CleanupResult, 'at'>[]; release?: boolean }
  | { op: 'review.take-up'; review: string; note: string; noChange?: boolean }
  // situation_aware_workflow p1 (docs/cycles.md): WFE's evaluation of a review node's machine condition when it
  // became reachable (skipped: the node is completed; required: the ordinary round follows), and a point reserved
  // for the person that a cycle run reached (its clause and what needs the person's judgment).
  | { op: 'review.condition'; node: string; outcome: 'required' | 'skipped'; condition: string; reason: string; evidence: string[]; basis: string }
  | { op: 'delivery.require'; obligation: string; kind: 'person-review'; subject: 'delivered-results'; reviewer: string | null; basis: 'workflow' | 'planning' | 'request'; source: ReviewObligation['source']; reason: string }
  | { op: 'cycle.reserve'; reserve: string; point?: string; kind?: 'milestone' | 'reserved'; clause?: string; needs: string; node?: string; question?: string }
  | { op: 'run.look-over'; occasion: { label: string; ref?: string }; service?: string; relayed?: { by: string; run: string; because: Because } }
  // p18 (docs/runs.md *Standing runs*): the conductor's lifecycle, recorded
  // by WFE as the conversation's transitions happen. A wake is a run.adjust
  // whose source is { kind: 'wake', events }.
  | { op: 'standing.establish'; conversation: string; state: StandingState; reason: string; replaces?: string }
  | { op: 'standing.facilitate'; reason: string }
  | { op: 'standing.suspend'; reason: string }
  | { op: 'standing.close'; reason: string }
  | { op: 'standing.reopen'; reason: string; state: 'open' | 'suspended' }
  | { op: 'standing.release'; reason: string; events?: string[] }

// What a recorder gives: the answer (by question and index, default the
// latest) or the instruction; the reducer resolves and records whose words.
export type BecauseRef = { kind: 'answer'; question: string; answer?: number } | { kind: 'instruction'; instruction: string }
// Control operations (p9): an executing agent records them as itself; when
// it carries its attempt id, that attempt must be the open one.
export const CONTROL_OPS: readonly string[] = ['run.stop', 'run.resume', 'run.cancel']

// workflow_oriented p3 ex1: one giving of a node's brief.
export type GivenMoment = 'ready' | 'start' | 'complete-check'
export interface NodeGiven { node: string; moment: GivenMoment; guide?: { ref: string; sha256: string; bytes: number } }
// Every moment a node's brief was given, from the history, first first: node.given entries and
// node.start's own guide (phase 2's record).
export function givenMoments(r: Pick<RunRecord, 'history'>, node: string): { at: string; seq: number; moment: GivenMoment; attempt?: string; sha256?: string }[] {
  const out: { at: string; seq: number; moment: GivenMoment; attempt?: string; sha256?: string }[] = []
  for (const h of r.history) {
    const e = h as unknown as { op: string; node?: string; given?: NodeGiven[]; guide?: { sha256: string }; attempt?: string }
    if (e.op === 'node.start' && e.node === node && e.guide) out.push({ at: h.at, seq: h.seq, moment: 'start', ...(e.attempt ? { attempt: e.attempt } : {}), sha256: e.guide.sha256 })
    if (e.op === 'node.given') for (const g of e.given ?? []) if (g.node === node && !(g.moment === 'start')) out.push({ at: h.at, seq: h.seq, moment: g.moment, ...(e.attempt ? { attempt: e.attempt } : {}), ...(g.guide ? { sha256: g.guide.sha256 } : {}) })
  }
  return out
}

// A dispatched target's published revision (improve_wfrun p1), kept as given
// when it has the shape; a record without one (before p1) has none.
function targetSourceOf(v: unknown): { source?: import('./delegation.ts').DelegationTargetSource } {
  if (!isObj(v) || v.kind !== 'published' || ![v.repository, v.branch].every(x => typeof x === 'string' && x) || typeof v.commit !== 'string' || !/^[0-9a-f]{40,64}$/.test(v.commit)) return {}
  const d = isObj(v.definitions) && typeof v.definitions.path === 'string' && typeof v.definitions.repository === 'string' && typeof v.definitions.commit === 'string' ? { path: v.definitions.path, repository: v.definitions.repository, commit: v.definitions.commit } : null
  return { source: { kind: 'published', repository: v.repository as string, branch: v.branch as string, commit: v.commit, definitions: d } }
}

export const OPS = ['run.create', 'node.start', 'node.progress', 'node.wait', 'node.complete', 'node.fail', 'node.cancel', 'expectation.assess',
  'question.ask', 'question.answer', 'question.take-up', 'question.withdraw', 'instruction.receive', 'instruction.ack', 'artifact.attach', 'run.cancel', 'run.decide',
  'run.choice', 'run.hand-back', 'node.given',
  'attempt.begin', 'attempt.end', 'run.stop', 'run.resume', 'presentation.register', 'presentation.observe', 'run.adjust', 'run.record-done', 'run.integrate', 'run.relocate', 'run.rename-project', 'run.assign', 'run.recover', 'run.handoff', 'attempt.session', 'attempt.context', 'session.retire',
  'delegation.dispatch', 'delegation.bind', 'delegation.event', 'delegation.take-up', 'delegation.answer', 'delegation.instruct', 'delegation.dispose',
  'delegation.revise', 'delegation.attribute', 'delegation.reroute', 'correction.receive', 'correction.take-up', 'presentation.retain',
  'review.prepare', 'review.start', 'review.serve', 'review.decide', 'review.cleanup', 'review.take-up', 'run.look-over', 'review.condition', 'cycle.reserve', 'delivery.require', 'review.reassign',
  'standing.establish', 'standing.facilitate', 'standing.suspend', 'standing.close', 'standing.reopen', 'standing.release',
  'input.select', 'input.observe', 'output.publish', 'output.observe',
  'process.register', 'process.observe', 'process.result', 'process.take-up', 'process.stop',
  'transfer.request', 'transfer.withdraw', 'transfer.publish', 'transfer.refuse', 'transfer.resolve'] as const
// The executor's own reports. While an attempt is open they must carry its
// id (`attempt`), so a stopped or superseded attempt cannot write into the
// record of the one that replaced it.
export const EXECUTOR_OPS: readonly string[] = ['node.start', 'node.progress', 'node.wait', 'node.complete', 'node.fail', 'question.ask', 'question.take-up', 'question.withdraw', 'instruction.ack', 'artifact.attach', 'expectation.assess', 'presentation.register', 'run.choice',
  'delegation.dispatch', 'delegation.take-up', 'delegation.answer', 'delegation.instruct', 'delegation.dispose', 'delegation.revise', 'correction.take-up',
  'review.prepare', 'review.take-up', 'cycle.reserve',
  'input.select', 'output.publish', 'process.register', 'process.take-up', 'transfer.request', 'transfer.withdraw']

// doer p2: the entries an executing attempt's id goes on — the executor's reports, and node.cancel, which a
// person records too (so it is not required of everyone, only carried and fenced when an attempt records it).
export const ATTEMPT_OPS: readonly string[] = [...EXECUTOR_OPS, 'node.cancel', 'process.stop'] // fixes/ch0010 p2: process.stop too

// ---- scope node (doer p2, docs/execution-methods.md *Scope node*) ---------------------
export const scopedRun = (s: { definition?: Pick<DefinitionRef, 'method'> }) => s.definition?.method?.scope === 'node'
export const reportOf = (node: string) => `_report.${node}`
// Node types a person answers: a scoped attempt never cancels one.
export const PERSON_NODE_TYPES: readonly string[] = ['talk', 'review']
// What an attempt begun for `own` may record about: its node and its node's report.
export function ownNodes(graph: Pick<RunGraph, 'nodes'>, own: string | null | undefined): string[] {
  if (!own) return []
  return [own, ...(reportOf(own) in graph.nodes ? [reportOf(own)] : [])]
}
// Kahn's order of a run's graph, ties by node order (as the workflow's graph screen).
export function runGraphOrder(graph: Pick<RunGraph, 'nodes' | 'edges'>): string[] {
  const ids = Object.keys(graph.nodes)
  const indeg = new Map(ids.map(i => [i, 0]))
  for (const e of graph.edges) if (indeg.has(e.to)) indeg.set(e.to, indeg.get(e.to)! + 1)
  const out: string[] = []
  const ready = ids.filter(i => indeg.get(i) === 0)
  while (ready.length) {
    const n = ready.shift()!
    out.push(n)
    for (const e of graph.edges.filter(x => x.from === n)) { indeg.set(e.to, indeg.get(e.to)! - 1); if (indeg.get(e.to) === 0) ready.push(e.to) }
  }
  return [...out, ...ids.filter(i => !out.includes(i))]
}
// Rules 2 and 3 of the claim: a node recorded as running, else the first ready node in graph order.
export function scopedNext(s: Pick<RunState, 'execution'>, graph: Pick<RunGraph, 'nodes' | 'edges'>): { node: string; running: boolean } | null {
  const order = runGraphOrder(graph)
  const running = order.find(id => s.execution.active.includes(id))
  if (running) return { node: running, running: true }
  const ready = order.find(id => s.execution.ready.includes(id))
  return ready ? { node: ready, running: false } : null
}
// The seq a `node` job's receipt carries: the last entry that changed the node or a predecessor, or
// resumed, recovered or adjusted the run (so a resume owes the same node again under a new receipt).
export function madeReadySeq(history: { seq: number; op: string; change?: Change }[] | undefined, graph: RunGraph, node: string, fallback: number): number {
  if (!history?.length) return fallback
  const watch = new Set([node, ...(predecessors(graph).get(node) ?? [])])
  let seq = 0
  for (const h of history) if (['run.resume', 'run.recover', 'run.adjust', 'run.record-done'].includes(h.op) || Object.keys(h.change?.nodes ?? {}).some(n => watch.has(n))) seq = h.seq
  return seq || fallback
}

// Received instructions the executor has not acknowledged, in arrival order.
export const pendingInstructions = (s: Pick<RunState, 'instructions'>): Instruction[] => Object.values(s.instructions ?? {}).filter(i => !i.ack)
// Every entry may carry `attempt` (the executor's launch) and `receipt` (an
// idempotency key: a retransmitted request with the same receipt is not
// recorded twice).
// `operator` (project_migration p8): the executing attempt of *another* run
// that recorded this entry — an agent operating this run from its own work,
// as a person does from the run view. `by` is that run's agent; `attempt`
// stays this run's own attempt fencing and is never the other run's.
export interface OperatorRef { run: string; attempt: string }
// passed (doer p1): the reminder codes an operation continued past with --yes, as they applied when it was recorded.
export interface EntryMeta { attempt?: string; receipt?: string; operator?: OperatorRef; passed?: string[]; drops?: 'cancelled'; givenAs?: Record<string, string> }

// What one entry changed, kept in the entry for readers of the raw history.
export interface Change {
  nodes?: Record<string, [NodeState | null, NodeState]>
  handoff?: [string | null, string] // failure_farming p2: the person a hold was handed to
  question?: [string | null, string]
  instruction?: [string | null, string]
  execution?: [ExecutionState | null, ExecutionState]
  hold?: [HoldKind | null, HoldKind | null]
  presentation?: [string, PresentationState | null, PresentationState] // id, from, to (p7)
  revision?: [string, string] // the revision in force before and after (p7)
  correction?: [string | null, string] // fix6: a correction received (null → id), or addressed (id → id)
  review?: [string, string | null, string] // p17: a review round: id, from, to (or the continuation addressed: state → state)
  standing?: [StandingState | null, StandingState] // p18: the standing state before and after
  transfer?: [string, TransferPhase | null, TransferPhase] // ch-0012 p3: a transfer: id, phase before, after
}
export type HistoryEntry = OpInput & EntryMeta & { seq: number; at: string; by: string; via: string; change: Change }
export interface RunRecord extends RunState { history: HistoryEntry[] }

// One title rule for the run list and the opened run, including stopped
// presentations: their title still names the result after serving ends.
export function runDisplayTitle(rec: Pick<RunRecord, 'workflow' | 'presentations'>, workflowName?: string): string {
  return Object.values(rec.presentations ?? {}).at(-1)?.title || workflowName || rec.workflow
}

// The graph the run follows: its frozen effective graph (p5), or, for a run
// created before p5, the root workflow of its bundle. A node with `step` is a
// generated documentation step.
export interface RunGraph { nodes: Record<string, EffectiveNode>; edges: Edge[]; groups?: Record<string, EffectiveGroup> }
export const stepOf = (graph: RunGraph, node: string): StepSpec | undefined => graph.nodes[node]?.step
// The document a step writes, project-relative.
export const documentPath = (r: RunRef, step: StepSpec) => `${runFolder(r)}/${step.output}`

// A run's delegate nodes. Since p10 they execute (docs/delegation.md): a
// dispatch entrusts their work to another workflow's run.
export const delegateNodes = (graph: RunGraph) => Object.entries(graph.nodes).filter(([, n]) => n.type === 'delegate').map(([id]) => id).sort()

// ---- readiness and summary ------------------------------------------------------

export function predecessors(graph: RunGraph): Map<string, string[]> {
  const preds = new Map<string, string[]>(Object.keys(graph.nodes).map(id => [id, []]))
  for (const e of graph.edges) {
    const list = preds.get(e.to)
    if (list && e.from in graph.nodes && e.from !== e.to && !list.includes(e.from)) list.push(e.from)
  }
  return preds
}

// failure_farming p2 (docs/runs.md *Order*): a cancelled node is dropped — final, and the
// steps after it go on without it. Its report step goes with it: never written,
// never waited for. A failed node is not dropped: it blocks what follows it.
// `rule` is the run's `drops`: without it (a history recorded before the rule) a cancelled
// node blocks what follows it, as it did then.
export function droppedNode(nodes: Record<string, { state: NodeState }>, graph: RunGraph, id: string, rule: RunState['drops'] = 'cancelled'): boolean {
  if (nodes[id]?.state === 'cancelled') return true
  if (rule !== 'cancelled') return false
  const step = graph.nodes[id]?.step
  return nodes[id]?.state === 'pending' && step?.kind === 'report' && !!step.for && nodes[step.for]?.state === 'cancelled'
}

// Ready: pending with every predecessor completed or dropped. Blocked: pending behind a
// failed predecessor, or behind a pending one that is itself blocked (failure never
// satisfies a dependency). Dropped steps are neither.
export function readiness(nodes: Record<string, { state: NodeState }>, graph: RunGraph, rule?: RunState['drops']): { ready: string[]; blocked: string[] } {
  const preds = predecessors(graph)
  const memo = new Map<string, boolean>()
  const dropped = (id: string) => rule === 'cancelled' ? droppedNode(nodes, graph, id) : false
  const isBlocked = (id: string, seen = new Set<string>()): boolean => {
    if (memo.has(id)) return memo.get(id)!
    if (seen.has(id)) return false
    seen.add(id)
    const b = (preds.get(id) ?? []).some(p => nodes[p]?.state === 'failed' || (rule !== 'cancelled' && nodes[p]?.state === 'cancelled') || (nodes[p]?.state === 'pending' && !dropped(p) && isBlocked(p, seen)))
    memo.set(id, b)
    return b
  }
  const ready: string[] = [], blocked: string[] = []
  for (const id of Object.keys(graph.nodes).sort()) {
    if (nodes[id]?.state !== 'pending' || graph.nodes[id]?.example || dropped(id)) continue
    if ((preds.get(id) ?? []).every(p => nodes[p]?.state === 'completed' || dropped(p))) ready.push(id)
    else if (isBlocked(id)) blocked.push(id)
  }
  return { ready, blocked }
}

// general_workflow p3 (docs/runs.md *Order*): the predecessors of a node that are
// neither completed nor dropped (cancelled). Starting or completing a node while one
// is open is refused (orderCheck, at the service, for new entries only: a history
// recorded before the check replays as it was).
// A workflow__talk waiting on its agreement question does not hold the work after it:
// its instructions keep the invitation open while an authorized task goes on.
export function openPredecessors(nodes: Record<string, { state: NodeState }>, graph: RunGraph, node: string): string[] {
  return (predecessors(graph).get(node) ?? []).filter(p => nodes[p]?.state !== 'completed' && !droppedNode(nodes, graph, p) && !(graph.nodes[p]?.type === WORKFLOW_TALK && nodes[p]?.state === 'waiting'))
}
// A start that resumes a waiting node, or a progress note, is not a transition into
// the node: only a start from pending, failed or completed (reopening) and a completion are checked.
export function orderCheck(s: Pick<RunState, 'nodes'>, graph: RunGraph, input: { op: string; node?: string }, run?: string) {
  if (input.op !== 'node.start' && input.op !== 'node.complete') return
  const id = input.node
  if (!id || !(id in graph.nodes) || !s.nodes[id]) return
  if (input.op === 'node.start' && s.nodes[id].state === 'waiting') return
  const open = openPredecessors(s.nodes, graph, id)
  if (!open.length) return
  const words = open.map(p => `${p} (${s.nodes[p]?.state ?? 'not in the run'})`).join(', ')
  const r = run ?? '<run>'
  fail('order', `${id} cannot ${input.op === 'node.start' ? 'start' : 'complete'}: it follows ${words}, not completed yet. Finish ${open.length === 1 ? 'it' : 'them'} first (agdev core run start/complete ${r} ${open[0]}). If this run's work really goes in another order, change the edges with a reason: agdev core run adjust ${r} --definition <file> --reason <why> (the run view shows the revision), or drop a node with agdev core run cancel ${r} <node>.`)
}

// workflow_oriented p3 (docs/runs.md *Choice and hand-back*), new entries only: while a hand-back
// question is open no node starts (the requester's answer decides whether this run goes on), and
// the built-in consultation (workflow__talk) is not completed before the run records whether this
// workflow serves the request or another does.
export function choiceCheck(s: Pick<RunState, 'nodes' | 'questions'> & Partial<Pick<RunState, 'choice'>>, graph: RunGraph, input: { op: string; node?: string }, run = '<run>') {
  if (input.op !== 'node.start' && input.op !== 'node.complete') return
  const id = input.node
  if (!id || !s.nodes[id]) return
  const open = openHandBack(s)
  if (input.op === 'node.start' && open && s.nodes[id].state !== 'waiting') fail('choice-open', `${id} cannot start: question ${open.id} asks ${open.to} whether this request belongs in ${open.handBack!.project}/${open.handBack!.workflow}. Nothing starts until they answer (there: the request is made there and this run ends; here: it goes on). End your turn here.`)
  if (input.op === 'node.complete' && graph.nodes[id]?.type === WORKFLOW_TALK && !s.choice) fail('choice-missing', `${id} cannot complete before the run records which workflow serves this request (agdev core workflows <project> says which serves what): agdev core run choice ${run} --here --because "<the workflows you considered, and why this one>", or agdev core run choice ${run} --other <workflow>|<project>/<workflow> --because "<why that one serves it>" — the service then asks the requester, whose choice it is.`)
}

// An unaddressed correction (fix6) keeps a run whose nodes are all done
// in progress: its agent owes the next move (adding the work), and the
// result it returned is not announced again.
export function summarize(s: Pick<RunState, 'nodes' | 'cancelled'> & Partial<Pick<RunState, 'corrections' | 'reviews' | 'standing' | 'handedBack' | 'drops'>>, graph: RunGraph): Execution {
  const counts = Object.fromEntries(NODE_STATES.map(k => [k, 0])) as Record<NodeState, number>
  // Examples (improve_wfnode p1) are no work: they count for nothing, and
  // keep the run from reading as completed until a revision resolves them.
  const examples = Object.keys(s.nodes).sort().filter(id => graph.nodes[id]?.example)
  const ids = Object.keys(s.nodes).sort().filter(id => !graph.nodes[id]?.example)
  for (const id of ids) counts[s.nodes[id].state]++
  const { ready, blocked } = readiness(s.nodes, graph, s.drops)
  const active = ids.filter(id => s.nodes[id].state === 'running')
  const waiting = ids.filter(id => s.nodes[id].state === 'waiting').map(id => ({ node: id, holder: s.nodes[id].wait?.holder ?? '', on: s.nodes[id].wait?.on ?? { external: '' } }))
  const failed = ids.filter(id => s.nodes[id].state === 'failed')
  let state: ExecutionState
  if (s.cancelled) state = s.handedBack ? 'handed-back' : 'cancelled'
  else if (ids.length > 0 && !examples.length && ids.filter(id => !graph.nodes[id]?.step || ['running', 'waiting', 'failed'].includes(s.nodes[id].state)).every(id => s.nodes[id].state === 'completed' || s.nodes[id].state === 'cancelled')) state = 'completed'
  else if (counts.pending === ids.length) state = 'not-started'
  else if (active.length || waiting.length || ready.length || examples.length) state = 'in-progress'
  else state = 'stopped'
  // p17: so do changes a person requested in a human review.
  if (state === 'completed' && (openCorrections(s).length || openContinuations(s).length)) state = 'in-progress'
  // p18: a standing run rests instead of completing, until its room closes.
  if (state === 'completed' && s.standing && s.standing.state !== 'closed') state = 'idle'
  return { state, counts, ready, blocked, active, waiting, failed, ...(examples.length ? { examples } : {}) }
}

// Who holds the next move on a waiting node, as the view states it.
export function holderOf(s: RunState, node: string): string {
  const w = s.nodes[node]?.wait
  if (!w) return ''
  if ('question' in w.on) {
    const q = s.questions[w.on.question]
    if (q && q.answers.length && !q.takenUp && !q.withdrawn) return `${s.executor.name} (answer recorded, not yet taken up)`
  }
  // fixes/stall p5: a durable managed process's result, recorded and not yet collected.
  if ('external' in w.on && w.on.external.startsWith('process:')) {
    const p = s.processes?.[w.on.external.slice('process:'.length)]
    if (p?.result && !p.takenUp) return `${s.executor.name} (managed process ${p.id} ended: ${p.result.work}; not yet taken up)`
  }
  if ('delegation' in w.on) {
    const d = s.delegations?.[w.on.delegation]
    const pending = d ? pendingEvents(d) : []
    if (pending.length) return `${s.executor.name} (delegation ${d!.id}: ${pending.map(e => `${e.type} #${e.n}`).join(', ')} not yet taken up)`
    // fixes/stall p1: the delegation's questions say who has the move before the child's own work does.
    const ob = d ? questionObligations(d, relayLinks(s)) : []
    const own = ob.filter(o => o.actor === 'parent')
    if (own.length) return `${s.executor.name} (delegation ${d!.id}: ${own.map(o => o.why === 'correction-owed' ? `answer ${o.refused!.answer} to ${o.question} refused${o.refused!.code ? ` (${o.refused!.code})` : ''}, a correction owed` : o.why === 'relay-owed' ? `${o.link!.question}'s answer to relay to ${o.question}` : `${o.question} to answer`).join('; ')})`
    const wfe = ob.filter(o => o.actor === 'wfe')
    if (wfe.length) return `WFE (delegation ${d!.id}: delivery of ${wfe.map(o => `answer ${o.answer} to ${o.question}`).join(', ')} pending since ${wfe[0].since})`
    const person = ob.filter(o => o.actor === 'person')
    if (person.length) return `${person[0].link!.to} (asked in ${person.map(o => `${o.link!.question} for ${d!.id} ${o.question}`).join(', ')})`
  }
  if ('review' in w.on) {
    const r = s.reviews?.[w.on.review]
    if (r && !isAwaitingPerson(r)) return r.state === 'approved' ? 'WFE (review cleanup)' : w.holder
  }
  return w.holder
}

// fixes/stall p1: the run's own questions asked to a person for a child's question (question.ask relays).
export function relayLinks(s: Pick<RunState, 'questions'>): RelayLink[] {
  return Object.values(s.questions ?? {}).filter(q => q.relays).map(q => ({ question: q.id, delegation: q.relays!.delegation, childQuestion: q.relays!.question, event: q.relays!.event, to: q.to, at: q.asked, state: questionState(q) }))
}
// fixes/stall p1: linked questions still open whose child question was settled meanwhile — stale requests to the
// person, for the views to surface (never closed by WFE on its own).
export function staleRelays(s: Pick<RunState, 'questions' | 'delegations'>): { question: string; delegation: string; childQuestion: string; why: string }[] {
  const links = relayLinks(s)
  return links.filter(l => l.state === 'open').flatMap(l => {
    const d = s.delegations?.[l.delegation]
    if (!d) return []
    const ob = questionObligations(d, links).find(o => o.question === l.childQuestion)
    if (ob && ob.event === l.event && ob.actor === 'person') return []
    return [{ question: l.question, delegation: l.delegation, childQuestion: l.childQuestion, why: !ob ? `delegation ${d.id} is ${d.disposition?.kind ?? 'closed'}` : ob.event !== l.event ? `the child asked ${l.childQuestion} again (event ${ob.event})` : `${l.childQuestion} is ${ob.why} on the child` }]
  })
}
export function questionState(q: Question): 'open' | 'answered' | 'taken-up' | 'withdrawn' {
  return q.withdrawn ? 'withdrawn' : q.takenUp ? 'taken-up' : q.answers.length ? 'answered' : 'open'
}

// ---- standing runs (p18) ----------------------------------------------------------

// Whether an operation ends the run's work: it completes the run, or (p18)
// leaves a standing run at rest — the conductor's turn ends there, and the
// reminders that ask about finished work ask then.
export const endsWork = (before: Pick<RunState, 'execution'>, after: Pick<RunState, 'execution'>) =>
  (after.execution.state === 'completed' && before.execution.state !== 'completed') || (after.execution.state === 'idle' && before.execution.state !== 'idle')

// A standing conductor's words (p18, fixes/chat_stall p1): instructions not
// acknowledged, and answers to a question no node waits on, not taken up —
// both "words no attempt was briefed with" while not `seen` and not held.
// Each is an event id: `i3`, or `q1#0` for answer 0 of q1. An answer a node
// waits on continues that node, as on any run; delegation facts,
// corrections and review decisions likewise continue what waits for them.
export interface StandingWord { id: string; at: string; kind: 'instruction' | 'answer'; question?: string; answer?: number }
// `attempt`: read as before that attempt began (its brief: the words it was briefed with).
export function standingWords(s: Pick<RunState, 'standing' | 'instructions' | 'execution'> & Partial<Pick<RunState, 'questions'>>, o: { attempt?: string } = {}): StandingWord[] {
  if (!s.standing) return []
  const held = (id: string) => s.standing!.held.includes(id)
  const unseen = (x: { seen?: { attempt: string } }) => !x.seen || (!!o.attempt && x.seen.attempt === o.attempt)
  const out: StandingWord[] = []
  for (const i of Object.values(s.instructions ?? {})) if (!i.ack && unseen(i) && !held(i.id)) out.push({ id: i.id, at: i.at, kind: 'instruction' })
  for (const q of nodelessAnswered(s)) {
    for (let k = 0; k < q.answers.length; k++) if (unseen(q.answers[k]) && !held(`${q.id}#${k}`)) out.push({ id: `${q.id}#${k}`, at: q.answers[k].at, kind: 'answer', question: q.id, answer: k })
  }
  return out.sort((a, b) => a.at.localeCompare(b.at))
}
export function standingEvents(s: Pick<RunState, 'standing' | 'instructions' | 'execution'> & Partial<Pick<RunState, 'questions'>>): string[] {
  return standingWords(s).map(w => w.id)
}
// Questions answered, not taken up nor withdrawn, that no node waits on.
function nodelessAnswered(s: Pick<RunState, 'execution'> & Partial<Pick<RunState, 'questions'>>): Question[] {
  const waited = new Set(s.execution.waiting.flatMap(w => 'question' in w.on ? [w.on.question] : []))
  return Object.values(s.questions ?? {}).filter(q => !waited.has(q.id) && questionState(q) === 'answered')
}
// What a transition finds and holds: unconsumed instructions and relayed
// delegation facts not taken up. Establishing an existing run (the p18
// transition) holds every unacknowledged instruction: nothing it recorded
// before it stood may start work by itself.
function heldAt(s: RunState, establishing: boolean): string[] {
  const ins = Object.values(s.instructions ?? {}).filter(i => !i.ack && (establishing || !i.seen)).map(i => i.id)
  const answers = nodelessAnswered(s).flatMap(q => q.answers.flatMap((a, k) => establishing || !a.seen ? [`${q.id}#${k}`] : []))
  const facts = Object.values(s.delegations ?? {}).filter(isOpenDelegation).flatMap(d => pendingEvents(d).map(x => `${d.id}#${x.n}`))
  return [...new Set([...(s.standing?.held ?? []), ...ins, ...answers, ...facts])]
}
// Why a standing run's run-level events (a child's fact) are not continued
// now, or null: the room is closed. Facilitation that ended stops nothing the
// conductor asked for itself (docs/conversations.md *Facilitation*).
export function standingHold(s: Pick<RunState, 'standing'>): string | null {
  return s.standing?.state === 'closed' ? `the conversation ${s.standing.conversation} is closed; reopening and the person's resume continue it` : null
}
const heldFact = (s: Pick<RunState, 'standing'>, d: string, n: number) => !!s.standing?.held.includes(`${d}#${n}`)

// ---- the reducer --------------------------------------------------------------

const text = (v: unknown, what: string): string => (typeof v === 'string' && v.trim() ? v : fail('missing', `${what} is required`))
// Words that may be empty when the message they come from carried files (p19):
// a pasted image alone is what the person said.
const withFiles = (v: unknown, source: unknown, what: string): string => (typeof v === 'string' && !v.trim() && isObj(source) && Array.isArray((source as { attachments?: unknown }).attachments) && ((source as { attachments: { kind?: unknown }[] }).attachments).some(a => isObj(a) && a.kind === 'file') ? v : text(v, what))
const optText = (v: unknown, what: string): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : fail('shape', `${what} must be text`))
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function validRunRef(r: unknown, what: string): RunRef {
  if (!isObj(r) || typeof r.workflow !== 'string' || !ID_PATTERN.test(r.workflow) || typeof r.run !== 'string' || !RUN_ID.test(r.run)) fail('shape', `${what} must be {workflow, run} with valid ids`)
  return { workflow: (r as RunRef).workflow, run: (r as RunRef).run }
}

const SHA = /^[0-9a-f]{40,64}$/
export function validStorage(v: unknown): RunStorage {
  if (!isObj(v) || v.kind !== 'run-copy' || typeof v.branch !== 'string' || !/^wfe\/[a-z0-9][a-z0-9_.\/-]*$/.test(v.branch) || !Array.isArray(v.repositories) || !v.repositories.length) fail('shape', 'storage must be {kind: run-copy, branch: wfe/…, repositories: [...]}')
  const s = v as unknown as RunStorage
  const repositories = s.repositories.map((r, i) => {
    const path = isObj(r) && typeof r.path === 'string' ? normalizeRepoPath(r.path) : null
    if (!path) fail('shape', `storage.repositories[${i}] needs a project-relative path`)
    for (const k of ['base', 'branch', 'target'] as const) if (r[k] !== null && typeof r[k] !== 'string') fail('shape', `storage.repositories[${i}].${k} must be text or null`)
    if (r.base !== null && !SHA.test(r.base)) fail('shape', `storage.repositories[${i}].base must be a commit id`)
    return { path: path!, base: r.base, branch: r.branch, target: r.target }
  })
  if (!repositories.some(r => r.path === '.')) fail('shape', 'storage names the project root (".")')
  return { kind: 'run-copy', branch: s.branch, repositories }
}

// The revision evidence the file layer adds to an acceptance (p9).
function revisionOf(e: { decision?: string; revision?: unknown }): { revision?: RevisionEntry[] } {
  if (e.revision === undefined || e.revision === null) return {}
  if (e.decision !== 'accepted') fail('shape', 'only an acceptance records a revision')
  if (!Array.isArray(e.revision) || !e.revision.every(r => isObj(r) && typeof r.path === 'string' && typeof r.tree === 'string' && /^[0-9a-f]{40,64}$/.test(r.tree))) fail('shape', 'revision must list {path, tree} per repository')
  return { revision: (e.revision as RevisionEntry[]).map(r => ({ path: r.path, tree: r.tree })) }
}

export function validArtifactPath(p: unknown): string {
  const n = typeof p === 'string' ? normalizeRepoPath(p) : null
  if (!n || n === '.') fail('artifact-path', `artifact path "${String(p)}" must be project-relative, inside the project`)
  return n!
}

function evidence(v: unknown, what: string, expected: string): DocumentEvidence {
  if (!isObj(v)) return fail('document-missing', `${what} needs the checked document ${expected} (the file layer records it; write the file first)`)
  const d = v as Record<string, unknown>
  if (d.path !== expected) fail('document-path', `${what}: the document is ${expected}, not ${String(d.path)}`)
  if (typeof d.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(d.sha256)) fail('shape', `${what}: document sha256 must be 64 hex digits`)
  if (typeof d.bytes !== 'number' || !Number.isInteger(d.bytes) || d.bytes <= 0) fail('document-empty', `${what}: ${expected} is empty`)
  return { path: expected, sha256: d.sha256 as string, bytes: d.bytes as number }
}

// Challenge references (challenge p1): pinned to a commit, never a moving
// name. File references (p19): an occurrence of one message, by the identity
// WFE allocated, with its size and hash.
export function fileAttachmentOf(o: Record<string, unknown>, what: string): FileAttachmentRef {
  const t = (k: string, re: RegExp) => (typeof o[k] === 'string' && re.test(o[k] as string) ? o[k] as string : fail('shape', `${what}.${k} is not valid`))
  const n = (k: string, min: number) => (typeof o[k] === 'number' && Number.isInteger(o[k]) && (o[k] as number) >= min ? o[k] as number : fail('shape', `${what}.${k} must be a whole number ≥ ${min}`))
  if (typeof o.name !== 'string' || !o.name) fail('shape', `${what}.name is required`)
  return { kind: 'file', id: t('id', /^f-[0-9a-f]{24}$/), bundle: t('bundle', /^b-[0-9]{8}t[0-9]{6}z-[0-9a-f]{8}$/), conversation: t('conversation', /^[a-z0-9][a-z0-9-]{0,47}$/), message: n('message', 1), ordinal: n('ordinal', 1), name: o.name as string, mime: typeof o.mime === 'string' ? o.mime : 'application/octet-stream', bytes: n('bytes', 0), sha256: t('sha256', /^[0-9a-f]{64}$/), ref: t('ref', /^shared:\/\/\S+$/) }
}
export function attachmentsOf(v: unknown): AttachmentRef[] {
  if (!Array.isArray(v)) return fail('shape', 'source.attachments must be a list')
  return v.map((a, i) => {
    const o = isObj(a) ? a as Record<string, unknown> : fail('shape', `source.attachments[${i}] must be an object`)
    if (o.kind === 'file') return fileAttachmentOf(o, `source.attachments[${i}]`)
    if (o.kind === 'braindump') {
      if (typeof o.id !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}(\/[a-z0-9][a-z0-9_.-]{0,63})*$/.test(o.id)) fail('shape', `source.attachments[${i}].id must be a braindump path`)
      if (typeof o.commit !== 'string' || !/^[0-9a-f]{40,64}$/.test(o.commit)) fail('shape', `source.attachments[${i}].commit must be a full commit id`)
      if (typeof o.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(o.sha256)) fail('shape', `source.attachments[${i}].sha256 must be 64 hex digits`)
      return { kind: 'braindump' as const, id: o.id as string, commit: o.commit as string, title: typeof o.title === 'string' ? o.title : '', sha256: o.sha256 as string }
    }
    if (o.kind !== 'challenge' || typeof o.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(o.id)) fail('shape', `source.attachments[${i}] must be a challenge (ch-0001), a cited braindump or a file`)
    if (typeof o.commit !== 'string' || !/^[0-9a-f]{40,64}$/.test(o.commit)) fail('shape', `source.attachments[${i}].commit must be a full commit id`)
    if (typeof o.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(o.sha256)) fail('shape', `source.attachments[${i}].sha256 must be 64 hex digits`)
    return { kind: 'challenge' as const, id: o.id as string, commit: o.commit as string, title: typeof o.title === 'string' ? o.title : '', sha256: o.sha256 as string }
  })
}

export function sourceOf(v: unknown): SourceRef {
  if (!isObj(v)) return fail('shape', 'a source must be an object')
  const o = v as Record<string, unknown>
  const int = (x: unknown, what: string) => (typeof x === 'number' && Number.isInteger(x) && x > 0 ? x : fail('shape', `source.${what} must be a positive integer`))
  if (o.kind === 'conversation') return { kind: 'conversation', conversation: text(o.conversation, 'source.conversation'), message: int(o.message, 'message'), author: text(o.author, 'source.author'), at: text(o.at, 'source.at'), ...(o.invitation !== undefined ? { invitation: int(o.invitation, 'invitation') } : {}), ...(o.attachments !== undefined ? { attachments: attachmentsOf(o.attachments) } : {}) }
  if (o.kind === 'peer') {
    if (o.route !== 'http' || typeof o.peer !== 'string' || !INSTANCE_ID.test(o.peer)) fail('shape', 'a peer source is {kind: peer, route: http, peer: <instance>, message, at}')
    return { kind: 'peer', route: 'http', peer: o.peer as string, message: text(o.message, 'source.message'), at: text(o.at, 'source.at') }
  }
  if (o.kind === 'delegation') {
    if (o.route !== 'direct' || typeof o.delegation !== 'string' || typeof o.item !== 'string' || !/^(request|answer:\d+|instruction:\d+|revision:\d+)$/.test(o.item)) fail('shape', 'a delegation source is {kind: delegation, route: direct, delegation: <uid>, item: request | answer:<n> | instruction:<n> | revision:<n>, at}')
    return { kind: 'delegation', route: 'direct', delegation: o.delegation as string, item: o.item as string, at: text(o.at, 'source.at') }
  }
  if (o.kind === 'submission') return { kind: 'submission', requester: text(o.requester, 'source.requester'), receipt: text(o.receipt, 'source.receipt'), at: text(o.at, 'source.at'), ...(typeof o.about === 'string' && o.about ? { about: o.about.slice(0, 300) } : {}), ...(typeof o.subject === 'string' && o.subject ? { subject: o.subject.slice(0, 200) } : {}) }
  if (o.kind !== 'zulip') fail('shape', 'source.kind must be zulip, conversation, peer, delegation or submission')
  // A post of the retired Zulip intake, as recorded histories carry it.
  return { kind: 'zulip', realm: text(o.realm, 'source.realm'), message: int(o.message, 'message'), stream: int(o.stream, 'stream'), topic: text(o.topic, 'source.topic'), sender: int(o.sender, 'sender'), senderName: text(o.senderName, 'source.senderName'), at: text(o.at, 'source.at') }
}

// A deliverable's evidence: a project-relative file, its hash and size.
function subjectOf(v: unknown, what: string): DocumentEvidence {
  if (!isObj(v)) return fail('shape', `${what} must be {path, sha256, bytes}`)
  const d = v as Record<string, unknown>
  const path = typeof d.path === 'string' ? normalizeRepoPath(d.path) : null
  if (!path || path === '.') fail('shape', `${what}: path must be project-relative`)
  if (typeof d.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(d.sha256)) fail('shape', `${what}: sha256 must be 64 hex digits`)
  if (typeof d.bytes !== 'number' || !Number.isInteger(d.bytes) || d.bytes <= 0) fail('document-empty', `${what}: ${path} is empty`)
  return { path: path!, sha256: d.sha256 as string, bytes: d.bytes as number }
}

function adjustSource(v: unknown): AdjustSource {
  if (v === undefined) return { kind: 'agent' }
  if (!isObj(v)) return fail('shape', 'source must be an object')
  const o = v as Record<string, unknown>
  if (o.kind === 'agent') return { kind: 'agent' }
  if (o.kind === 'answer') return { kind: 'answer', question: text(o.question, 'source.question'), ...(o.answer !== undefined ? { answer: Number(o.answer) } : {}) }
  if (o.kind === 'instruction') return { kind: 'instruction', instruction: text(o.instruction, 'source.instruction') }
  if (o.kind === 'agreement') return { kind: 'agreement', question: text(o.question, 'source.question') }
  if (o.kind === 'person') return { kind: 'person', ...(typeof o.by === 'string' && o.by.trim() ? { by: o.by.trim() } : {}) }
  if (o.kind === 'request') {
    if (typeof o.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(o.sha256)) fail('shape', 'a request source names the input by hash (source.sha256)')
    return { kind: 'request', input: text(o.input, 'source.input'), sha256: o.sha256 as string }
  }
  if (o.kind === 'wake') {
    const events = Array.isArray(o.events) ? [...new Set(o.events)] : []
    if (!events.length || !events.every(x => typeof x === 'string' && STANDING_EVENT.test(x))) fail('shape', 'a wake names the events it continues the run for (source.events)')
    return { kind: 'wake', events: events as string[] }
  }
  return fail('shape', 'source.kind is answer, instruction, agreement, person, request or wake')
}

const isoOrNull = (v: unknown, what: string): string | null => {
  if (v === undefined || v === null || v === '') return null
  if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) return fail('shape', `${what} must be an ISO 8601 time`)
  return new Date(v).toISOString()
}

// Evidence of work recorded afterwards (fix5): each item names something
// that exists — in this record (an earlier entry, a presentation, an output,
// a question) or as the file layer checked it (a file by hash, a commit).
function retroEvidence(v: unknown, s: RunState, seq: number): RetroEvidence[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) return fail('shape', 'evidence must be a list')
  return v.map((x, i): RetroEvidence => {
    if (!isObj(x)) return fail('shape', `evidence ${i + 1} must be an object`)
    if (x.kind === 'artifact') return { kind: 'artifact', ...subjectOf(x, `evidence ${i + 1}`) }
    if (x.kind === 'commit') {
      if (typeof x.commit !== 'string' || !SHA.test(x.commit)) fail('shape', `evidence ${i + 1}: commit must be a full commit id`)
      return { kind: 'commit', repository: typeof x.repository === 'string' && normalizeRepoPath(x.repository) ? normalizeRepoPath(x.repository)! : '.', commit: x.commit as string }
    }
    if (x.kind === 'entry') {
      if (typeof x.seq !== 'number' || !Number.isInteger(x.seq) || x.seq < 1 || x.seq >= seq) fail('evidence-unknown', `evidence ${i + 1}: entry ${String(x.seq)} is not an earlier entry of this run`)
      return { kind: 'entry', seq: x.seq as number, op: text(x.op, `evidence ${i + 1}: the entry's operation`) }
    }
    if (x.kind === 'presentation') {
      const p = typeof x.id === 'string' ? s.presentations?.[x.id] : undefined
      if (!p) fail('evidence-unknown', `evidence ${i + 1}: presentation ${String(x.id)} does not exist in this run`)
      return { kind: 'presentation', id: p!.id, revision: p!.revision }
    }
    if (x.kind === 'output') {
      const o = typeof x.id === 'string' ? s.outputs?.[x.id] : undefined
      if (!o) fail('evidence-unknown', `evidence ${i + 1}: output ${String(x.id)} does not exist in this run`)
      return { kind: 'output', id: o!.id, digest: o!.digest }
    }
    if (x.kind === 'question') {
      const q = typeof x.id === 'string' ? s.questions[x.id] : undefined
      if (!q) fail('evidence-unknown', `evidence ${i + 1}: question ${String(x.id)} does not exist in this run`)
      return { kind: 'question', id: q!.id }
    }
    return fail('shape', `evidence ${i + 1}: kind is artifact, commit, entry, presentation, output or question`)
  })
}

const hasCycle = (ids: string[], next: (id: string) => string[]): boolean => {
  const st = new Map<string, number>()
  const visit = (id: string): boolean => { st.set(id, 1); for (const t of next(id)) { if (st.get(t) === 1) return true; if (!st.has(t) && visit(t)) return true } st.set(id, 2); return false }
  return ids.some(id => !st.has(id) && visit(id))
}

// What an adjustment changed, node by node and edge by edge.
export function graphDiff(a: RunGraph, b: RunGraph): AdjustDiff {
  const key = (e: Edge) => `${e.from}\0${e.to}`
  const ea = new Set(a.edges.map(key)), eb = new Set(b.edges.map(key))
  return {
    added: Object.keys(b.nodes).filter(n => !(n in a.nodes)).sort(),
    removed: Object.keys(a.nodes).filter(n => !(n in b.nodes)).sort(),
    changed: Object.keys(b.nodes).filter(n => n in a.nodes && canonicalJson(a.nodes[n]) !== canonicalJson(b.nodes[n])).sort(),
    edgesAdded: b.edges.filter(e => !ea.has(key(e))).map(e => [e.from, e.to] as [string, string]).sort(),
    edgesRemoved: a.edges.filter(e => !eb.has(key(e))).map(e => [e.from, e.to] as [string, string]).sort(),
    ...groupChanges(a.groups ?? {}, b.groups ?? {}),
  }
}
function groupChanges(a: NonNullable<RunGraph['groups']>, b: NonNullable<RunGraph['groups']>): { groups?: GroupDiff } {
  const shared = Object.keys(b).filter(g => g in a).sort()
  const bare = (x: EffectiveGroup, members: string[]) => canonicalJson({ ...x, members })
  const groups: GroupDiff = {
    added: Object.keys(b).filter(g => !(g in a)).sort(),
    removed: Object.keys(a).filter(g => !(g in b)).sort(),
    changed: shared.filter(g => bare(a[g], [...a[g].members].sort()) !== bare(b[g], [...b[g].members].sort())),
    reordered: shared.filter(g => bare(a[g], [...a[g].members].sort()) === bare(b[g], [...b[g].members].sort()) && canonicalJson(a[g].members) !== canonicalJson(b[g].members)),
  }
  return Object.values(groups).some(l => l.length) ? { groups } : {}
}

// The graph of a revision of this run, for provenance.
export function revisionGraph(s: { definition: DefinitionRef }, revision: string): EffectiveGraph | undefined {
  return revision === 'r1' ? s.definition.effective : s.definition.revisions?.find(r => r.revision === revision)?.effective
}

// What a revision does to the examples in force (docs/adjustments.md
// *Specializing examples*). A removed example's dependencies stay intended: what
// led through it still leads to what followed it, through its replacements when
// it has any. Boundary edges are the agent's to state; none is guessed from list
// order, so a revision that loses one is refused with the edge to add.
function resolveExamples(graph: RunGraph, next: RunGraph): ExampleResolution[] {
  const out = new Map<string, string[]>()
  for (const e of next.edges) out.set(e.from, [...(out.get(e.from) ?? []), e.to])
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set([from]), todo = [from]
    while (todo.length) for (const t of out.get(todo.pop()!) ?? []) { if (t === to) return true; if (!seen.has(t)) { seen.add(t); todo.push(t) } }
    return false
  }
  const authored = (id: string) => (id.startsWith('_report.') ? id.slice('_report.'.length) : id)
  const groupOf = (id: string) => Object.entries(graph.groups ?? {}).find(([, g]) => g.members.includes(id))?.[0]
  const resolved: ExampleResolution[] = []
  for (const id of Object.keys(graph.nodes).filter(n => graph.nodes[n].example).sort()) {
    const stays = next.nodes[id]
    if (stays?.example) continue
    const named = Object.keys(next.nodes).filter(n => n !== id && next.nodes[n].specializes?.examples.includes(id)).sort()
    const group = groupOf(id)
    resolved.push({ example: id, ...(group ? { group } : {}), replacedBy: stays ? [id, ...named] : named })
    if (stays) continue
    const before = graph.edges.filter(e => e.to === id && e.from in next.nodes).map(e => e.from)
    const after = graph.edges.filter(e => e.from === id && e.to in next.nodes).map(e => e.to)
    for (const p of before) for (const f of after) if (!reaches(p, f)) fail('example-boundary', `removing example "${id}" loses its dependency: ${authored(p)} led through it to ${authored(f)}. Add the edge the concrete graph needs, such as - {from: ${authored(p)}, to: ${named[0] ?? authored(f)}}`)
    if (!named.length) continue
    for (const p of before) if (!named.some(r => reaches(p, r))) fail('example-boundary', `example "${id}" waited for ${authored(p)}, and none of its replacements (${named.join(', ')}) does. Add the edge, such as - {from: ${authored(p)}, to: ${named[0]}}`)
    for (const f of after) if (!named.some(r => reaches(r, f))) fail('example-boundary', `${authored(f)} waited for example "${id}", and for none of its replacements (${named.join(', ')}). Add the edge, such as - {from: ${named.at(-1)}, to: ${authored(f)}}`)
  }
  return resolved
}

// The definition's groups, examples and expectations as this run was given
// them, for the agent's brief; empty when it has none.
export function definitionMeaningBrief(r: { workflow: string; run: string; definition: DefinitionRef; nodes: Record<string, NodeRecord>; execution: Execution }): string[] {
  const eff = effectiveOf(r)
  if (!eff) return []
  const out: string[] = []
  const groups = Object.entries(eff.groups ?? {})
  if (groups.length) out.push('', `Groups of this run's definition. A list's members are its work in order; the order creates no dependency, and the example count does not fix the item count:`,
    ...groups.map(([id, g]) => `- ${id} "${g.name}" (${g.kind}, ${g.cardinality}): ${g.members.join(', ') || '(no items)'}${g.description.trim() ? `. ${g.description.trim().split('\n').join(' ')}` : ''}`))
  const examples = r.execution.examples ?? []
  if (examples.length) out.push('', `Examples not yet specialized: ${examples.join(', ')}. Each is a model for concrete work, not a task: it cannot be started, and the run is not finished while it stands. Choose the concrete work and its count from the request and the group's description, then replace the examples in one revision, before performing that work (agdev core run help specialize).`)
  const concrete = expectationStates(r)
  const models = Object.entries(eff.nodes).filter(([, n]) => n.example && n.expectations?.length)
  const says = (key: string, x: { strength?: string; note?: string }) => `${eff.meanings?.[key]?.label ?? key} (${key}), ${x.strength ?? 'preferred'}${eff.meanings?.[key] ? `: ${eff.meanings[key].meaning}` : ''}${x.note ? ` Note: ${x.note}` : ''}`
  if (concrete.length || models.length) out.push('', `What the author expects of results. Preferred: prioritize it; explain a different choice and what you delivered instead. Required: a condition of a satisfactory result; when it is not met it stays visible as unmet. A key states an intent and establishes nothing: say what actually holds with agdev core run expectation (agdev core run help expectation); a statement left unmade reads as unverified. Hosts and storage endpoints are environment facts from your context.`,
    ...concrete.map(x => `- ${x.node}: ${says(x.key, x)} [${assessmentWords(x)}]`),
    ...models.flatMap(([id, n]) => (n.expectations ?? []).map(x => `- ${id} (example; carry it onto what replaces it): ${says(x.key, x)}`)))
  const pointed = Object.entries(eff.nodes).filter(([, n]) => n.knowledge?.length)
  if (pointed.length) out.push('', `Knowledge the author pointed at on nodes. A reference, not a requirement: use, adapt or reject it, or use something else (agdev core run help knowledge). agdev core knowledge show <id> --rev <commit> reads what was selected; agdev core knowledge list --category <c> shows candidates for a category. Selecting does not show that anything was read. A reader sees these beside what you state: when you settle on a finding for a node, or find that a selected one does not fit, change the node's knowledge with a reason, and say what you did in your report's knowledge-decisions block. Silence reads as nothing recorded (knowledge-choice/run-001 chose findings and left the node empty; knowledge-contrast/run-001 passed over a selection without a word).`,
    ...pointed.flatMap(([id, n]) => n.knowledge!.map(a => `- ${id}${n.example ? ' (example; carry the intent onto what replaces it)' : ''}: ${a.category ?? 'no category'}${a.note ? ` (${a.note})` : ''}: ${a.findings?.length ? a.findings.map(f => `${f.id}@${f.commit.slice(0, 10)}${f.title ? ` "${f.title}"` : ''}`).join(', ') : 'nothing selected'}`)))
  return out
}

// How a node's selection developed (improve_workflow p3, docs/knowledge.md *On a
// node*), derived from each revision's frozen graph and reason: there is no other
// store. `origin` says what the node started from: its own first form, or the
// examples it specializes, whose references stay readable in their revision.
export interface KnowledgeChange { revision: string; reason: string; before: KnowledgeAttachment[]; after: KnowledgeAttachment[] }
export interface KnowledgeHistory {
  current: KnowledgeAttachment[]
  origin: { revision: string; knowledge: KnowledgeAttachment[]; from?: { examples: string[]; revision: string } } | null
  changes: KnowledgeChange[]
}
export function knowledgeHistory(s: { definition: DefinitionRef }, node: string): KnowledgeHistory {
  const steps = [{ revision: 'r1', reason: '', graph: s.definition.effective as EffectiveGraph | undefined }, ...(s.definition.revisions ?? []).map(r => ({ revision: r.revision, reason: r.reason, graph: r.effective as EffectiveGraph | undefined }))]
  const same = (a?: KnowledgeAttachment[], b?: KnowledgeAttachment[]) => canonicalJson(knowledgeSemantic(a)) === canonicalJson(knowledgeSemantic(b))
  let origin: KnowledgeHistory['origin'] = null
  let last: KnowledgeAttachment[] = []
  let current: KnowledgeAttachment[] = []
  const changes: KnowledgeChange[] = []
  for (const st of steps) {
    const n = st.graph?.nodes[node]
    if (!n) { if (origin) last = []; current = []; continue } // removed in this revision: its record stays in the earlier ones
    const here = n.knowledge ?? []
    if (!origin) {
      const made = n.specializes
      if (made) {
        const was = revisionGraph(s, made.revision)
        const from = made.examples.flatMap(x => was?.nodes[x]?.knowledge ?? [])
        origin = { revision: made.revision, knowledge: from, from: made }
        if (!same(from, here)) changes.push({ revision: st.revision, reason: st.reason, before: from, after: here })
      } else origin = { revision: st.revision, knowledge: here }
    } else if (!same(last, here)) changes.push({ revision: st.revision, reason: st.reason, before: last, after: here })
    last = here
    current = here
  }
  return { current, origin, changes }
}

// Every expectation of the graph's concrete nodes as the records stand, for
// views and the brief: a key with no statement is unverified.
export interface ExpectationState { node: string; key: string; strength: string; note: string; label: string; meaning: string; status: AssessmentStatus; assessment: ExpectationAssessment | null }
export function expectationStates(r: { definition: DefinitionRef; nodes: Record<string, NodeRecord> }): ExpectationState[] {
  const eff = effectiveOf(r)
  if (!eff) return []
  return Object.entries(eff.nodes).filter(([, n]) => !n.example).flatMap(([node, n]) => (n.expectations ?? []).map(x => {
    const assessment = r.nodes[node]?.assessments?.[x.key] ?? null
    return { node, key: x.key, strength: x.strength ?? 'preferred', note: x.note ?? '', label: eff.meanings?.[x.key]?.label ?? x.key, meaning: eff.meanings?.[x.key]?.meaning ?? '', status: assessment?.status ?? 'unverified' as AssessmentStatus, assessment }
  }))
}
// The words for a state. A preferred expectation that was not met is an
// alternative the agent explained; a required one stays unmet.
export const assessmentWords = (x: Pick<ExpectationState, 'strength' | 'status'>): string => x.status === 'met' ? 'Met' : x.status === 'unverified' ? 'Unverified' : x.strength === 'required' ? 'Unmet' : 'Alternative'

// A registered presentation's manifest (p7): computed by the file layer;
// here only its shape and that every path lies in the presentation's folder.
function manifestOf(v: unknown, folder: string): PresentationManifest {
  if (!isObj(v)) return fail('presentation-missing', 'a presentation needs the manifest the file layer writes (agdev core present register copies the files first)')
  const m = v as Record<string, unknown>
  if (typeof m.revision !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(m.revision)) fail('shape', 'the manifest revision must be sha256:<64 hex digits>')
  if (!Array.isArray(m.files) || !m.files.length) fail('shape', 'the manifest lists no files')
  const files = (m.files as unknown[]).map((f, i) => subjectOf(f, `manifest file ${i + 1}`))
  for (const f of files) if (!f.path.startsWith(`${folder}/`)) fail('shape', `manifest file ${f.path} is outside ${folder}/`)
  const local = (x: unknown, what: string) => {
    const p = typeof x === 'string' ? normalizeRepoPath(x) : null
    if (!p || p === '.' || !files.some(f => f.path === `${folder}/${p}`)) fail('shape', `the manifest ${what} "${String(x)}" is not one of its files`)
    return p!
  }
  const base = { revision: m.revision as string, entry: local(m.entry, 'entry'), review: local(m.review, 'review'), files }
  if (m.kind === undefined || m.kind === null) return base
  // fixes/stall p7: a native presentation's launch, frozen in its revision.
  if (m.kind !== 'native' || !isObj(m.native)) fail('shape', 'a manifest kind is native, with native {platform, launch, args, requires, ready}')
  const n = m.native as Record<string, unknown>
  if (!(NATIVE_PLATFORMS as readonly string[]).includes(n.platform as string)) fail('shape', `native.platform is one of ${NATIVE_PLATFORMS.join(', ')}`)
  if (!Array.isArray(n.args) || n.args.some(a => typeof a !== 'string') || !Array.isArray(n.requires) || n.requires.some(a => typeof a !== 'string')) fail('shape', 'native.args and native.requires are lists of text')
  const launch = n.launch === null ? null : local(n.launch, 'native launch')
  const executables = Array.isArray(m.executables) ? (m.executables as unknown[]).map(x => local(x, 'executable')) : []
  if (launch && !executables.includes(launch)) fail('shape', `native.launch ${launch} is not frozen as an executable`)
  return { ...base, kind: 'native', native: { platform: n.platform as NativeSpec['platform'], launch, args: n.args as string[], requires: n.requires as string[], ready: 'viewer', ...(typeof n.manual === 'string' && n.manual ? { manual: n.manual } : {}) }, executables }
}

// A child's result manifest (p10): computed by the file layer from the
// child's record and files; here only its shape.
function remoteShape(r: Record<string, unknown>): NonNullable<ResultManifest['remote']> {
  const s = (v: unknown) => (typeof v === 'string' && v ? v : null)
  if (typeof r.instance !== 'string' || !INSTANCE_ID.test(r.instance) || typeof r.run !== 'string') fail('shape', 'manifest.remote is {instance, run, url, repository, commit, published, integrated}')
  const outputs = r.outputs === undefined ? undefined : Array.isArray(r.outputs) ? r.outputs.map((o, i) => {
    const p = isObj(o) ? o.producer as Record<string, unknown> : null
    if (!isObj(o) || ![o.id, o.ref, o.manifest, o.title, o.candidate, o.at].every(x => typeof x === 'string') || !/^sha256:[0-9a-f]{64}$/.test(o.manifest as string) || ![o.count, o.bytes].every(x => typeof x === 'number' && Number.isInteger(x) && x >= 0)
      || !isObj(p) || ![p.instance, p.project, p.workflow, p.run].every(x => typeof x === 'string' && x)) return fail('shape', `manifest.remote.outputs[${i}] is {id, ref, manifest, count, bytes, title, candidate, at, producer {instance, project, workflow, run}}`)
    return { id: o.id as string, ref: o.ref as string, manifest: o.manifest as string, count: o.count as number, bytes: o.bytes as number, title: o.title as string, candidate: o.candidate as string, at: o.at as string, producer: { instance: p.instance as string, project: p.project as string, workflow: p.workflow as string, run: p.run as string } }
  }) : fail('shape', 'manifest.remote.outputs is a list')
  return { instance: r.instance as string, run: r.run as string, url: s(r.url), repository: s(r.repository), commit: s(r.commit), published: typeof r.published === 'boolean' ? r.published : null, integrated: r.integrated === true, ...(outputs ? { outputs } : {}) }
}
function manifestShape(v: unknown): ResultManifest {
  if (!isObj(v)) return fail('shape', 'a result manifest is an object')
  const m = v as Record<string, unknown>
  if (typeof m.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(m.digest)) fail('shape', 'manifest.digest is sha256:<hex>')
  const file = (f: unknown, what: string) => {
    if (!isObj(f) || typeof f.path !== 'string' || typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256) || typeof f.bytes !== 'number' || (f.commit !== null && typeof f.commit !== 'string')) return fail('shape', `${what} is {path, sha256, bytes, commit}`)
    return { path: f.path, sha256: f.sha256, bytes: f.bytes, commit: (f.commit as string | null) ?? null }
  }
  if (!Array.isArray(m.artifacts)) fail('shape', 'manifest.artifacts is a list')
  const dec = m.decision as Record<string, unknown> | null
  return {
    digest: m.digest as string, child: text(m.child, 'manifest.child'), execution: text(m.execution, 'manifest.execution'), outcome: optText(m.outcome, 'manifest.outcome'),
    report: m.report === null || m.report === undefined ? null : file(m.report, 'manifest.report'),
    artifacts: (m.artifacts as unknown[]).map((f, i) => file(f, `manifest.artifacts[${i}]`)),
    decision: isObj(dec) ? { decision: String(dec.decision), by: String(dec.by), at: String(dec.at) } : null,
    branch: typeof m.branch === 'string' ? m.branch : null,
    ...(isObj(m.remote) ? { remote: remoteShape(m.remote as Record<string, unknown>) } : {}),
  }
}

function attemptSettings(v: unknown, keepFrom = false): AttemptSettings {
  if (!isObj(v)) return fail('shape', 'attempt settings must be an object')
  const o = v as Record<string, unknown>
  const hash = (h: unknown, what: string) => (typeof h === 'string' && /^[0-9a-f]{64}$/.test(h) ? h : fail('shape', `${what}: sha256 must be 64 hex digits`))
  const contract = o.contract === null || o.contract === undefined ? null : isObj(o.contract) ? { name: text((o.contract as Record<string, unknown>).name, 'the contract name'), sha256: hash((o.contract as Record<string, unknown>).sha256, 'the contract') } : fail('shape', 'settings.contract must be {name, sha256}')
  if (o.guides !== undefined && !Array.isArray(o.guides)) fail('shape', 'settings.guides must be a list')
  if (o.guides === undefined && o.context === undefined) fail('shape', 'settings name their context (or, before p13, their guides)')
  const guides = o.guides === undefined ? undefined : (o.guides as unknown[]).map((g, i) => {
    if (!isObj(g)) return fail('shape', `settings.guides[${i}] must be {path, sha256}`)
    const path = normalizeRepoPath(String((g as Record<string, unknown>).path ?? ''))
    if (!path || path === '.') fail('shape', `settings.guides[${i}] path must be project-relative`)
    return { path: path!, sha256: hash((g as Record<string, unknown>).sha256, `settings.guides[${i}]`) }
  })
  let context: AttemptContext | undefined
  if (o.context !== undefined) {
    const c = o.context as Record<string, unknown>
    if (!isObj(c) || typeof c.snapshot !== 'string' || !/^ctx-[0-9a-f]{24}$/.test(c.snapshot) || typeof c.fingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(c.fingerprint) || !Array.isArray(c.sources)) fail('shape', 'settings.context must be {snapshot: ctx-<hex>, fingerprint: sha256:<hex>, sources}')
    const sources = (c.sources as unknown[]).map((x, i) => {
      const y = x as Record<string, unknown>
      if (!isObj(y) || typeof y.key !== 'string' || !['system', 'project', 'workflow', 'run'].includes(y.scope as string) || !['default', 'override', 'input'].includes(y.category as string) || !['body', 'reference', 'absent', 'error'].includes(y.delivery as string)) return fail('shape', `settings.context.sources[${i}] must be {key, scope, category, delivery, sha256?}`)
      return { key: y.key, scope: y.scope, category: y.category, delivery: y.delivery, ...(y.sha256 !== undefined ? { sha256: hash(y.sha256, `settings.context.sources[${i}]`) } : {}) } as AttemptContext['sources'][number]
    })
    context = { snapshot: c.snapshot as string, fingerprint: c.fingerprint as string, sources }
  }
  let catalog: AttemptCatalog | undefined
  if (o.catalog !== undefined) {
    const c = o.catalog as Record<string, unknown>
    if (isObj(c) && c.state === 'unavailable') catalog = { state: 'unavailable' }
    else if (isObj(c) && c.state === 'supplied' && typeof c.templates === 'number' && Number.isInteger(c.templates) && c.templates >= 0) catalog = { state: 'supplied', sha256: hash(c.sha256, 'settings.catalog'), templates: c.templates }
    else fail('shape', 'settings.catalog must be {state: supplied, sha256, templates} or {state: unavailable}')
  }
  let session: AttemptSession | undefined
  if (o.session !== undefined) {
    const x = o.session as Record<string, unknown>
    if (!isObj(x) || (x.policy !== 'fresh' && x.policy !== 'run') || (x.mode !== 'new' && x.mode !== 'resume')) fail('shape', 'settings.session must be {policy: fresh|run, mode: new|resume, id}')
    const id = x.id === null || x.id === undefined ? null : typeof x.id === 'string' && SESSION_ID.test(x.id) ? x.id : fail('shape', `settings.session.id must match ${SESSION_ID.source}`)
    if (x.mode === 'resume' && !id) fail('shape', 'a resumed session names its id')
    let replaces: AttemptSession['replaces']
    if (x.replaces !== undefined && x.replaces !== null) {
      const r = x.replaces as Record<string, unknown>
      if (!isObj(r)) fail('shape', 'settings.session.replaces must be {id, reason}')
      replaces = { id: typeof r.id === 'string' ? r.id : null, reason: text(r.reason, 'settings.session.replaces.reason') }
    }
    if (x.reconstruct !== undefined && x.mode !== 'resume') fail('shape', 'settings.session.reconstruct belongs to a resumed session')
    const reconstruct = x.reconstruct === undefined ? undefined : text(x.reconstruct, 'settings.session.reconstruct')
    session = { policy: x.policy as 'fresh' | 'run', mode: x.mode as 'new' | 'resume', id, ...(replaces ? { replaces } : {}), ...(reconstruct ? { reconstruct } : {}) }
  }
  let method: AttemptSettings['method']
  if (o.method !== undefined) {
    const m = o.method as Record<string, unknown>
    if (!isObj(m) || typeof m.id !== 'string' || !m.id) fail('shape', 'settings.method must be {id, sha256}')
    method = { id: m.id as string, sha256: hash(m.sha256, 'settings.method') }
  }
  // agdev_core_redesign p12: where the profile came from, kept for begins that say so (older ones dropped it, and
  // their stored states omit it).
  const profileFrom = keepFrom && typeof o.profileFrom === 'string' && o.profileFrom ? o.profileFrom : undefined
  return { agent: text(o.agent, 'settings.agent'), profile: optText(o.profile, 'settings.profile') || null, ...(profileFrom ? { profileFrom } : {}), backend: optText(o.backend, 'settings.backend') || null, contract, ...(guides ? { guides } : {}), ...(context ? { context } : {}), ...(catalog ? { catalog } : {}), ...(session ? { session } : {}), ...(method ? { method } : {}) }
}

function emptyNode(): NodeRecord {
  return { state: 'pending', updated: null, started: null, ended: null, wait: null, outcome: null, failure: null, cancellation: null, notes: [] }
}

const TERMINAL: ExecutionState[] = ['completed', 'stopped', 'cancelled', 'handed-back']

// Applies one entry. Returns the next state and what changed; throws RunError
// for an operation the current state does not allow.
// A run's identity across projects: <the project it was created in>/<workflow>/<run>#<creation>.
export const runUid = (r: { project: string; createdAs?: string; workflow: string; run: string }, creation: string) => `${r.createdAs ?? r.project}/${r.workflow}/${r.run}#${creation}`

export const emptyControl = (): Control => ({ attempt: null, attempts: 0, last: null, hold: null, stop: null })

export function apply(prev: RunState | null, e: HistoryEntry | (OpInput & EntryMeta & { seq: number; at: string; by: string; via: string }), graph: RunGraph): { state: RunState; change: Change } {
  const at = text(e.at, 'at'), by = text(e.by, 'by')
  text(e.via, 'via')
  if (Number.isNaN(Date.parse(at))) fail('shape', `history ${e.seq}: "at" is not a timestamp`)
  if (e.drops !== undefined && e.drops !== 'cancelled') fail('shape', 'drops is "cancelled" or absent')
  if (e.op === 'run.create') {
    if (prev) fail('order', 'run.create may only be the first entry')
    if (typeof e.project !== 'string' || !ID_PATTERN.test(e.project)) fail('shape', `project id "${String(e.project)}" is invalid`)
    if (!ID_PATTERN.test(e.workflow)) fail('shape', `workflow id "${e.workflow}" is invalid`)
    if (!RUN_ID.test(e.run)) fail('run-id', `run id "${e.run}" must match ${RUN_ID.source}`)
    const ids = [...(e.nodes ?? [])].sort()
    if (canonicalJson(ids) !== canonicalJson(Object.keys(graph.nodes).sort())) fail('graph', 'the nodes in run.create differ from the bundled definition')
    const eff = e.definition?.effective
    if (eff && canonicalJson({ nodes: eff.nodes, edges: eff.edges }) !== canonicalJson({ nodes: graph.nodes, edges: graph.edges })) fail('graph', 'the graph followed differs from the frozen effective graph')
    if (e.executor?.node !== undefined && (typeof e.executor.node !== 'string' || !NODE_PATTERN.test(e.executor.node))) fail('shape', `executor.node "${String(e.executor.node)}" must match ${NODE_PATTERN.source}`)
    if (e.executor?.lane !== undefined && (typeof e.executor.lane !== 'string' || !NODE_PATTERN.test(e.executor.lane))) fail('shape', `executor.lane "${String(e.executor.lane)}" must match ${NODE_PATTERN.source}`)
    if (e.executor?.placed !== undefined && !['request', 'workflow', 'project', 'default'].includes(String(e.executor.placed))) fail('shape', `executor.placed "${String(e.executor.placed)}" is request, workflow, project or default`)
    if (e.input?.source !== undefined) sourceOf(e.input.source) // checked, recorded as given
    if (e.input?.placement !== undefined) {
      const c = e.input.placement as unknown as Record<string, unknown>
      if (!isObj(c) || typeof c.node !== 'string' || !NODE_PATTERN.test(c.node) || typeof c.by !== 'string' || !c.by || typeof c.at !== 'string' || !c.at || (c.via !== undefined && typeof c.via !== 'string')) fail('shape', 'input.placement is {node, by, at, via?}')
      if (e.executor?.node !== c.node || e.executor?.placed !== 'request') fail('shape', `input.placement requires ${String(c.node)}, so the run is created there (executor.node) with executor.placed request`)
    }
    if (e.input?.runProfile !== undefined) {
      const c = e.input.runProfile as unknown as Record<string, unknown>
      if (!isObj(c) || typeof c.by !== 'string' || !c.by || typeof c.at !== 'string' || !c.at || (c.via !== undefined && typeof c.via !== 'string')) fail('shape', 'input.runProfile is {name, by, at, via?}')
      try { validRunProfileName(c.name) } catch (x) { fail('shape', `input.runProfile: ${(x as Error).message}`) }
    }
    if (e.input?.references !== undefined) {
      if (!Array.isArray(e.input.references)) fail('shape', 'input.references must be a list')
      for (const r of e.input.references) if (!isObj(r) || typeof r.ref !== 'string' || parseRef(r.ref)?.ref !== r.ref) fail('shape', `input reference "${String((r as { ref?: unknown })?.ref)}" is not a shared:// reference`)
    }
    const nodes = Object.fromEntries(ids.map(id => [id, emptyNode()]))
    const state: RunState = {
      schema: RUN_SCHEMA, project: e.project, workflow: e.workflow, run: e.run, created: at,
      input: e.input, executor: e.executor, predecessor: e.predecessor ?? null,
      definition: e.definition, context: e.context, ...(e.storage !== undefined ? { storage: validStorage(e.storage) } : {}),
      nodes, questions: {}, artifacts: [], decisions: [], cancelled: null, control: emptyControl(),
      execution: summarize({ nodes, cancelled: null, ...(e.drops === 'cancelled' ? { drops: 'cancelled' as const } : {}) }, graph), started: null, ended: null, updated: at, seq: e.seq,
      ...(e.drops === 'cancelled' ? { drops: 'cancelled' as const } : {}),
    }
    // p18: created as a conversation's standing conductor.
    if (e.standing !== undefined) {
      const st = e.standing as unknown as Record<string, unknown>
      if (!isObj(st) || typeof st.conversation !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(st.conversation)) fail('shape', 'standing names its conversation')
      if (st.replaces !== undefined && (typeof st.replaces !== 'string' || !RUN_NAME.test(st.replaces))) fail('shape', 'standing.replaces is <project>/<workflow>/<run>')
      state.standing = { role: 'conductor', conversation: st.conversation as string, state: 'open', since: at, seq: e.seq, by, reason: 'created as the conversation\'s conductor', ...(st.replaces ? { replaces: st.replaces as string } : {}), wakes: [], held: [] }
      return { state, change: { execution: [null, state.execution.state], standing: [null, 'open'] } }
    }
    return { state, change: { execution: [null, state.execution.state] } }
  }
  if (!prev) return fail('order', 'the first history entry must be run.create')
  // The definition is replaced, never changed in place (run.adjust,
  // run.record-done): it is shared with the previous state rather than
  // copied for every entry, so a long-lived run (p18: a standing conductor,
  // whose revisions grow with its turns) replays in time linear in them.
  const s = Object.fromEntries(Object.entries(prev).map(([key, v]) => [key, key === 'definition' ? v : structuredClone(v)])) as unknown as RunState
  s.seq = e.seq
  s.updated = at
  if (e.drops === 'cancelled') s.drops = 'cancelled'
  const change: Change = {}
  const node = (id: unknown): NodeRecord => {
    if (typeof id !== 'string' || !(id in s.nodes)) fail('node-unknown', `node "${String(id)}" is not in this run's definition`)
    return s.nodes[id as string]
  }
  // An example (improve_wfnode p1) is resolved by a revision. Performing it
  // is a semantic error, not something a person's permission could allow.
  const concrete = (id: string, what: string) => {
    if (graph.nodes[id]?.example) fail('example-not-executable', `"${id}" is an example, a model for concrete work; it cannot be ${what}. Replace it with the concrete work through agdev core run adjust (agdev core run help specialize), then perform that`)
  }
  const move = (id: string, to: NodeState) => {
    const n = s.nodes[id]
    const from = change.nodes?.[id]?.[0] ?? n.state
    n.state = to
    n.updated = at
    change.nodes = { ...change.nodes, [id]: [from, to] }
  }
  const question = (id: unknown): Question => {
    if (typeof id !== 'string' || !(id in s.questions)) fail('question-unknown', `question "${String(id)}" does not exist in this run`)
    return s.questions[id as string]
  }
  const live = () => { if (s.cancelled) fail('run-cancelled', 'the run is cancelled; no further execution is recorded') }
  const ctl = s.control
  const holdBefore = ctl.hold?.kind ?? null
  // Fencing: the executor's reports belong to the open attempt.
  if (EXECUTOR_OPS.includes(e.op)) {
    if (e.attempt !== undefined && e.attempt !== null) {
      if (!ctl.attempt || ctl.attempt.id !== e.attempt) fail('attempt-stale', `attempt ${e.attempt} is not the current attempt of this run (${ctl.attempt ? `${ctl.attempt.id} is` : 'none is open'}); a stopped or superseded attempt records nothing`)
    } else if (ctl.attempt) fail('attempt-required', `attempt ${ctl.attempt.id} is executing this run; its reports carry its id (WFE_ATTEMPT), and nobody else records execution meanwhile`)
  }
  if (CONTROL_OPS.includes(e.op) && e.attempt !== undefined && e.attempt !== null && (!ctl.attempt || ctl.attempt.id !== e.attempt)) fail('attempt-stale', `attempt ${e.attempt} is not the current attempt of this run (${ctl.attempt ? `${ctl.attempt.id} is` : 'none is open'}); a stopped or superseded attempt records nothing`)
  // doer p2: node.cancel carries its attempt's id when an attempt records it, fenced like the reports.
  if (e.op === 'node.cancel' && e.attempt !== undefined && e.attempt !== null && (!ctl.attempt || ctl.attempt.id !== e.attempt)) fail('attempt-stale', `attempt ${e.attempt} is not the current attempt of this run (${ctl.attempt ? `${ctl.attempt.id} is` : 'none is open'}); a stopped or superseded attempt records nothing`)
  // doer p2 (scope node): an attempt begun for one node records about that node and its report only.
  const scopedHere = !!ctl.attempt && ctl.attempt.node !== undefined && e.attempt === ctl.attempt.id && ATTEMPT_OPS.includes(e.op)
  if (scopedHere) {
    const x = e as unknown as { node?: unknown; question?: string; delegation?: string; review?: string }
    const about = e.op === 'question.take-up' || e.op === 'question.withdraw' ? s.questions[x.question ?? '']?.node ?? null
      : e.op.startsWith('delegation.') && x.delegation ? s.delegations?.[x.delegation]?.node ?? null
        : e.op === 'review.take-up' && x.review ? s.reviews?.[x.review]?.node ?? null
          : typeof x.node === 'string' ? x.node : null
    const own = ctl.attempt!.node ?? null
    const mine = ownNodes(graph, own)
    if (about && !mine.includes(about)) {
      const m = s.definition.method
      fail('method-scope', `attempt ${ctl.attempt!.id} was begun for ${own ? `node ${own}` : 'no node (an input with nothing ready)'} (${m?.id ?? 'scope node'}: one node per attempt); ${e.op} of ${about} is not its own. ${about} is the next attempt's: the system begins it for that node. ${own ? `Finish ${mine.join(' and ')} (complete, wait, ask or fail) and end your turn.` : 'Acknowledge or answer what this attempt was begun for, and end your turn.'}`)
    }
  }
  // The person's words a control operation names must exist in this run.
  const because = (v: unknown): Because | undefined => {
    if (v === undefined || v === null) return undefined
    if (!isObj(v)) return fail('shape', 'because must be {kind: answer, question, answer?} or {kind: instruction, instruction}')
    if (v.kind === 'answer') {
      const q = question(v.question)
      if (!q.answers.length) fail('because', `question ${q.id} has no answer to act on`)
      const i = v.answer === undefined || v.answer === null ? q.answers.length - 1 : v.answer
      if (typeof i !== 'number' || !Number.isInteger(i) || !q.answers[i]) fail('because', `question ${q.id} has no answer ${String(v.answer)}`)
      return { kind: 'answer', question: q.id, answer: i as number, from: q.answers[i as number].from }
    }
    if (v.kind === 'instruction') {
      const ins = typeof v.instruction === 'string' ? s.instructions?.[v.instruction] : undefined
      if (!ins) fail('because', `instruction ${String(v.instruction)} does not exist in this run`)
      return { kind: 'instruction', instruction: ins!.id, from: ins!.from }
    }
    return fail('shape', 'because.kind must be answer or instruction')
  }

  // ch-0012 p3: while a transfer is open, its node is the destination's; while the source yields, only safe
  // finalization is recorded (no new work, questions, delegations, processes or presentations).
  const tOpen = activeTransfer(s)
  if (tOpen) {
    const x = e as unknown as { node?: unknown; attempt?: string }
    if (['node.complete', 'node.fail', 'node.wait', 'node.cancel'].includes(e.op) && x.node === tOpen.node) fail('transfer-pending', `${tOpen.node} is being transferred (${tOpen.id} to ${tOpen.to}, ${tOpen.phase}); it is started on the destination first. To keep it here: agdev core run transfer-withdraw (the source attempt, before it ends) or an authorized agdev core run transfer-resolve --withdraw`)
    if (tOpen.phase === 'yielding' && x.attempt && x.attempt === tOpen.from.attempt && ['node.start', 'question.ask', 'delegation.dispatch', 'process.register', 'presentation.register', 'review.prepare', 'input.select', 'output.publish', 'cycle.reserve'].includes(e.op)) fail('transfer-yielding', `attempt ${x.attempt} asked for transfer ${tOpen.id} (${tOpen.node} to ${tOpen.to}); it finishes its hand-off and ends now — ${e.op} is new work. Withdraw the transfer first (agdev core run transfer-withdraw) to go on here`)
  }

  switch (e.op) {
    case 'node.start': {
      live()
      const n = node(e.node)
      concrete(e.node, 'started')
      // ch-0012 p3: the destination's attempt resumes the transferred node first; that start consumes the transfer.
      if (tOpen) {
        const l = tOpen.launches.at(-1)
        if (tOpen.phase !== 'launched' || !l) fail('transfer-pending', `transfer ${tOpen.id} of ${tOpen.node} to ${tOpen.to} is ${tOpen.phase} (${transferNext(tOpen).text}); nothing starts until its destination attempt takes it up`)
        if (e.node !== tOpen.node) fail('transfer-first', `attempt ${l!.attempt} continues transfer ${tOpen.id}: start ${tOpen.node} first (agdev core run start ${s.workflow}/${s.run} ${tOpen.node})`)
        if (e.attempt !== l!.attempt) fail('transfer-pending', `${tOpen.node} is started by attempt ${l!.attempt}, which began for transfer ${tOpen.id}`)
        tOpen.phase = 'taken-up'
        tOpen.takenUp = { attempt: l!.attempt, seq: e.seq, at }
        tOpen.closed = { seq: e.seq, at, by, reason: `taken up on ${tOpen.to} by attempt ${l!.attempt}` }
        change.transfer = [tOpen.id, 'launched', 'taken-up']
      }
      if (n.state === 'pending') {
        n.started = at
        if (!s.started) s.started = at
      } else if (n.state === 'waiting') {
        n.wait = null
      } else if (n.state === 'failed') {
        n.failure = null; n.ended = null
      } else {
        n.ended = null; n.wait = null; n.failure = null; n.cancellation = null
      }
      if (e.reason) n.notes.push({ at, by, text: e.reason })
      move(e.node, 'running')
      break
    }
    case 'node.given': {
      // Bookkeeping: what the agent was given and when; it changes no state.
      if (!Array.isArray(e.given) || !e.given.length) fail('shape', 'given is a list of {node, moment, guide?}')
      for (const g of e.given) {
        if (!isObj(g) || typeof g.node !== 'string' || !['ready', 'start', 'complete-check'].includes(g.moment as string)) fail('shape', 'given is a list of {node, moment: ready|start|complete-check, guide?}')
        if (!(g.node in s.nodes)) fail('node-unknown', `node "${g.node}" is not in this run`)
      }
      break
    }
    case 'node.progress': {
      live()
      const n = node(e.node)
      if (n.state !== 'running' && n.state !== 'waiting') fail('state', `node "${e.node}" is ${n.state}; progress notes apply to running or waiting nodes`)
      n.notes.push({ at, by, text: text(e.text, 'the note text') })
      n.updated = at
      break
    }
    case 'node.wait': {
      live()
      const n = node(e.node)
      if (n.state !== 'running') fail('state', `node "${e.node}" is ${n.state}; only a running node can start waiting`)
      // A delegate node back to waiting on its open delegation (ponderer/
      // conduct/run-086: running after a notice was taken up, the child
      // still owing its result).
      if (e.delegation !== undefined) {
        const d = delegation(e.delegation)
        if (d.node !== e.node) fail('state', `delegation ${d.id} belongs to node ${d.node}, not ${e.node}`)
        if (!isOpenDelegation(d)) fail('delegation-closed', `delegation ${d.id} is ${d.disposition?.kind ?? 'closed'}; nothing is awaited from it`)
        const owed = d.events.filter(x => x.wakes && !x.takenUp)
        if (owed.length) fail('delegation-event', `delegation ${d.id} has facts not taken up (${owed.map(x => `#${x.n} ${x.type}`).join(', ')}); take them up first`)
        if (e.reason) n.notes.push({ at, by, text: String(e.reason) })
        waitOnDelegation(d)
        break
      }
      n.wait = { reason: text(e.reason, 'the reason'), holder: text(e.holder, 'the holder of the next move'), on: { external: text(e.external, 'the external result reference') } }
      if (e.deadline !== undefined && e.deadline !== null) {
        if (typeof e.deadline !== 'string' || Number.isNaN(Date.parse(e.deadline))) fail('shape', 'deadline must be an ISO 8601 time')
        n.wait.deadline = new Date(e.deadline).toISOString()
      }
      move(e.node, 'waiting')
      break
    }
    case 'node.complete': {
      live()
      const n = node(e.node)
      if (n.state !== 'running') fail('state', `node "${e.node}" is ${n.state}; only a running node completes${n.state === 'waiting' ? ' (resume it with start first)' : ''}`)
      const artifacts = (e.artifacts ?? []).map(validArtifactPath)
      const step = stepOf(graph, e.node)
      let doc: DocumentEvidence | undefined
      if (step) {
        if (e.document) {
          doc = evidence(e.document, `completing ${e.node}`, documentPath(s, step))
          n.document = doc
          if (!artifacts.includes(doc.path)) artifacts.unshift(doc.path)
        }
        const recordedAgreement = e.agreement ? s.questions[e.agreement] : Object.values(s.questions).filter(q => q.node === e.node && q.takenUp && q.document?.sha256 === doc?.sha256).at(-1)
        if (step.kind === 'plan' && doc && recordedAgreement?.takenUp && recordedAgreement.document?.sha256 === doc.sha256) n.agreement = { question: recordedAgreement.id }
      } else if (e.document !== undefined || e.agreement !== undefined) fail('shape', `node "${e.node}" is authored work; documents and plan agreement belong to documentation steps`)
      // doer p2: in a scoped attempt the next session knows only what it is given.
      const handover = optText(e.handover, 'the hand-over').trim()
      // doer p3: not under attempt.session continue — the session remembers.
      if (scopedHere && !step && graph.nodes[e.node]?.type !== 'talk' && !handover && s.definition?.method?.session !== 'continue') fail('handover-missing', `${e.node} is completed in an attempt of its own (one node per attempt): the next node's agent starts a new session and knows only the outcome, the diff and what you hand over. Add --handover "<what was left, what to distrust, where to look>" (or --handover @<file>)`)
      if (handover) n.handover = handover
      n.outcome = { text: text(e.outcome, 'the outcome'), artifacts }
      n.ended = at
      for (const path of artifacts) s.artifacts.push({ path, node: e.node, title: '', by, at })
      move(e.node, 'completed')
      break
    }
    case 'node.fail': {
      live()
      const n = node(e.node)
      if (n.state !== 'running' && n.state !== 'waiting') fail('state', `node "${e.node}" is ${n.state}; only running or waiting nodes fail`)
      n.failure = { reason: text(e.reason, 'the reason'), at, by }
      n.wait = null; n.ended = at
      move(e.node, 'failed')
      break
    }
    case 'expectation.assess': {
      live()
      const n = node(e.node)
      concrete(e.node, 'assessed')
      const known = graph.nodes[e.node]?.expectations ?? []
      if (!known.some(x => x.key === e.key)) fail('expectation-unknown', `node "${e.node}" has no expectation "${e.key}" (${known.map(x => x.key).join(', ') || 'none'})`)
      if (!(ASSESSMENTS as readonly string[]).includes(e.status)) fail('shape', `status must be one of ${ASSESSMENTS.join(', ')}`)
      const note = optText(e.note, 'the note')
      const proof = retroEvidence(e.evidence ?? [], s, e.seq)
      if (e.status === 'met' && !note.trim() && !proof.length) fail('expectation-evidence', `saying "${e.key}" is met needs evidence or an explanation; attaching a key or completing a node establishes nothing`)
      if (e.status === 'unmet' && !note.trim()) fail('expectation-evidence', `saying "${e.key}" is unmet needs an explanation: what was delivered instead, and why`)
      n.assessments = { ...n.assessments, [e.key]: { status: e.status as AssessmentStatus, note, evidence: proof, reporter: e.attempt ? 'agent' : 'person', by, at, seq: e.seq } }
      break
    }
    case 'node.cancel': {
      live()
      const n = node(e.node)
      concrete(e.node, 'cancelled')
      if (n.state === 'completed' || n.state === 'cancelled') fail('state', `node "${e.node}" is ${n.state}; it cannot be cancelled`)
      // doer p2: a scoped attempt never cancels a node a person answers.
      if (scopedHere && PERSON_NODE_TYPES.includes(graph.nodes[e.node]?.type ?? '')) fail('method-scope', `${e.node} is a ${graph.nodes[e.node]!.type} a person answers: an attempt of one node does not cancel it. Ask the person (agdev core run ask … --node ${e.node}) and wait, or fail it with the reason (agdev core run fail)`)
      n.cancellation = { reason: text(e.reason, 'the reason'), at, by }
      n.wait = null; n.ended = at
      move(e.node, 'cancelled')
      break
    }
    case 'question.ask': {
      live()
      if (!QUESTION_ID.test(e.question)) fail('shape', `question id "${e.question}" must match ${QUESTION_ID.source}`)
      if (e.question in s.questions) fail('question-exists', `question ${e.question} already exists`)
      const q: Question = { id: e.question, node: e.node ?? null, text: text(e.text, 'the question'), to: text(e.to, 'to whom the question is addressed'), askedBy: by, asked: at, answers: [], takenUp: null, withdrawn: null }
      const step = e.node ? stepOf(graph, e.node) : undefined
      // The plan is written before it is consulted on, and the question
      // records which plan.md it asked about.
      if (step?.kind === 'plan' && e.document) q.document = evidence(e.document, `asking from ${e.node}`, documentPath(s, step))
      else if (e.plan) {
        // A revised plan after the plan step (p6: an instruction changed the
        // agreed work): asked about with the same document evidence, so the
        // renewed agreement names the plan.md it agreed to.
        const plan = Object.values(graph.nodes).find(n => n.step?.kind === 'plan')?.step
        if (!plan) fail('shape', 'this run has no plan step; there is no plan.md to ask about')
        q.document = evidence(e.document, 'asking about the revised plan', documentPath(s, plan!))
      } else if (e.adjustment) {
        // A proposed adjustment (p7): the question records the proposal's
        // file by hash, so an agreement names exactly what it agreed to.
        if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(e.adjustment)) fail('shape', `proposal name "${e.adjustment}" is invalid`)
        q.document = evidence(e.document, 'asking about a proposed adjustment', `${runFolder(s)}/definition/proposals/${e.adjustment}.yaml`)
      } else if (e.document !== undefined) fail('shape', 'only a question about the plan records a document')
      // The result confirmation presents deliverables; the question records
      // them by hash (the file layer checks them), so a confirmation is of
      // exactly those files.
      if (e.node && graph.nodes[e.node]?.confirms === 'result') {
        if (!Array.isArray(e.subject) || !e.subject.length) fail('subject-missing', `${e.node} confirms the result: name the deliverables it presents (--presentation <p>, --output <o>, or --subject <path> written first)`)
        q.subject = e.subject!.map((d, i) => subjectOf(d, `subject ${i + 1}`))
        // A presentation (p7): the question asks about exactly its files,
        // checked on disk by the file layer against the registered manifest.
        if (e.presentation !== undefined) {
          const p = s.presentations?.[e.presentation]
          if (!p) fail('presentation-unknown', `presentation "${e.presentation}" does not exist in this run`)
          if (p!.state !== 'available') fail('presentation-unavailable', `presentation ${p!.id} is ${p!.state}; ask about it once it is served (agdev core present start)`)
          const same = p!.files.every(f => q.subject!.some(x => x.path === f.path && x.sha256 === f.sha256))
          if (!same) fail('presentation-changed', `the files of presentation ${p!.id} differ from its manifest; register the result again`)
          q.presentation = { id: p!.id, revision: p!.revision }
        }
        // An external output (project_migration p6): its manifest, by hash,
        // is a subject; the file layer verified the payload against it in
        // full just before (an earlier failed check does not block a repaired one).
        if (e.output !== undefined) {
          const o = s.outputs?.[e.output]
          if (!o) fail('output-unknown', `output "${e.output}" does not exist in this run`)
          if (!q.subject.some(x => x.path === o!.file)) fail('output-unverified', `the manifest ${o!.file} of output ${o!.id} is not among the subjects`)
          q.output = { id: o!.id, digest: o!.digest }
        }
        // With a presentation, the subjects are exactly its files (and an
        // output's manifest, when one is presented with it).
        if (q.presentation) {
          const p = s.presentations![q.presentation.id]
          const extra = q.subject.filter(x => !p.files.some(f => f.path === x.path) && x.path !== (q.output ? s.outputs![q.output.id].file : null))
          if (extra.length) fail('presentation-changed', `${extra.map(x => x.path).join(', ')} ${extra.length === 1 ? 'is' : 'are'} not in presentation ${p.id}; present loose files without a presentation`)
        }
      } else if (e.subject !== undefined || e.presentation !== undefined || e.output !== undefined) fail('shape', 'only a question from the result-confirmation node presents deliverables')
      // fixes/stall p1: the linked wait — the child's question this one asks a person about, while it is open.
      let linked: Delegation | undefined
      if (e.relays !== undefined && e.relays !== null) {
        const r = e.relays as unknown as Record<string, unknown>
        if (!isObj(r) || typeof r.delegation !== 'string' || typeof r.question !== 'string') fail('shape', 'relays is {delegation, question}: the child\'s question this question asks a person about')
        const d = delegation(r.delegation as string)
        if (!isOpenDelegation(d)) fail('delegation-closed', `delegation ${d.id} is ${d.disposition?.kind ?? 'closed'}; nothing of it is relayed`)
        const qe = questionEvent(d, r.question as string)
        if (!qe) fail('question-unknown', `the child of ${d.id} asked no question "${String(r.question)}" that reached this run`)
        const ob = questionObligations(d, relayLinks(s)).find(o => o.question === qe!.question)
        if (!ob || ob.actor === 'none' || ob.actor === 'child') fail('question-closed', `${d.id} ${qe!.question} is ${ob?.why ?? 'settled'} on the child; nothing is asked for it`)
        if (ob!.actor === 'person') fail('question-linked', `${d.id} ${qe!.question} is already asked of ${ob!.link!.to} in ${ob!.link!.question}`)
        q.relays = { delegation: d.id, question: qe!.question!, event: qe!.n }
        linked = d
        // fixes/stall p3: a person asked for a bound child question decides on the same binding.
        if (qe!.scope) {
          const c = d.child!
          q.scope = { ...qe!.scope, origin: qe!.scope.origin ?? { workspace: c.workspace, uid: c.uid, run: `${c.project}/${c.workflow}/${c.run}`, question: qe!.question!, event: qe!.scope.event } }
        }
      }
      // fixes/stall p3: the scope proposal this question asks about, bound by WFE's file layer (prepareOp); a run asks
      // one bound question at a time: the displaced one is withdrawn first, so an old form cannot settle the new one.
      if (e.scope !== undefined && e.scope !== null) {
        if (q.relays) fail('shape', 'a question relaying a child\'s question carries that question\'s binding; it names no proposal of its own')
        const b = e.scope as ScopeBinding
        if (!isObj(b) || b.schema !== 'agdev.scope-binding.v1' || typeof b.version !== 'string' || typeof b.digest !== 'string' || !Array.isArray(b.keys) || !b.keys.length || typeof b.evidence !== 'string' || typeof b.target !== 'string') fail('shape', 'scope is the binding WFE computes from --scope-proposal')
        const open = Object.values(s.questions).find(x => x.scope && !x.scope.origin && !x.withdrawn && !x.answers.length)
        if (open) fail('scope-question-open', `${open.id} still asks about scope proposal ${open.scope!.version}: withdraw it (agdev core run withdraw ${open.id} --reason "replaced by a revised proposal") before asking about another`)
        q.scope = { schema: b.schema, version: b.version, digest: b.digest, target: b.target, keys: [...b.keys], repositories: [...(b.repositories ?? [])], evidence: b.evidence, event: e.seq }
      }
      if (e.node !== undefined && e.node !== null) {
        const n = node(e.node)
        if (n.state !== 'running') fail('state', `node "${e.node}" is ${n.state}; a question waits from a running node${n.state === 'waiting' ? ' (it already waits on something)' : ''}`)
        n.wait = { reason: `question ${q.id}`, holder: q.to, on: { question: q.id } }
        move(e.node, 'waiting')
      }
      s.questions[q.id] = q
      change.question = [null, q.id]
      if (linked) settleDelegate(linked, [])
      break
    }
    case 'question.answer': {
      const q = question(e.question)
      if (q.withdrawn) fail('question-closed', `question ${q.id} was withdrawn`)
      if (q.takenUp) fail('question-closed', `the answer to ${q.id} was already taken up; ask a new question`)
      // situation_aware_workflow p2: an answer typed against an open question (an older tab, a second screen) is not
      // added beside an answer recorded meanwhile; a retry with the same receipt is a retransmission, answered before this.
      if (e.ifOpen === true && q.answers.length) fail('question-answered', `${q.id} was already answered (by ${q.answers.at(-1)!.from} at ${q.answers.at(-1)!.at}); nothing was added`)
      const answer: Answer = { text: q.scope ? '' : withFiles(e.text, e.source, 'the answer'), from: optText(e.from, 'from').trim() || by, by, at, via: e.via }
      // fixes/stall p3: a bound question is settled by one structured decision on its binding, never by words.
      if (q.scope) answer.text = scopeAnswerOf(q.scope, e.scope, e.text, q, by)
      else if (e.scope !== undefined) fail('shape', `${q.id} is not bound to a scope proposal; it takes an answer in words`)
      if (q.scope) answer.scope = e.scope as ScopeDecisionRecord
      if (q.handBack && !handBackAnswer(answer.text)) fail('hand-back-answer', `${q.id} asks whether this request belongs in ${q.handBack.project}/${q.handBack.workflow}: answer "there" (the run ends and the request is made there with the same words) or "here" (the run goes on), then anything you add`)
      if (e.source !== undefined) answer.source = sourceOf(e.source)
      if (e.delegation !== undefined && e.delegation !== null) {
        const dl = e.delegation as unknown as Record<string, unknown>
        if (!isObj(dl) || typeof dl.uid !== 'string' || !dl.uid || typeof dl.answer !== 'number' || !Number.isInteger(dl.answer) || dl.answer < 1) fail('shape', 'delegation is {uid, answer}: the delegation and which of its answers this is')
        if (s.input.entrustedBy?.kind !== 'delegation' || s.input.entrustedBy.delegation !== dl.uid) fail('delegate-relation', `this run was not created from delegation ${String(dl.uid)}; an answer for that delegation does not belong here`)
        answer.delegation = { uid: dl.uid as string, answer: dl.answer as number }
      }
      q.answers.push(answer)
      change.question = [q.id, 'answered']
      if (q.node) s.nodes[q.node].updated = at
      break
    }
    case 'question.take-up': {
      live()
      const q = question(e.question)
      if (q.withdrawn || q.takenUp) fail('question-closed', `question ${q.id} is ${questionState(q)}`)
      if (!q.answers.length) fail('no-answer', `question ${q.id} has no answer to take up`)
      const index = e.answer ?? q.answers.length - 1
      if (!Number.isInteger(index) || index < 0 || index >= q.answers.length) fail('shape', `question ${q.id} has no answer ${index}`)
      q.takenUp = { by, at, answer: index }
      change.question = [q.id, 'taken-up']
      resumeFrom(q)
      // fixes/stall p1: the person's answer to a linked question, read: the relay is owed on the delegation.
      if (q.relays && s.delegations?.[q.relays.delegation]) settleDelegate(s.delegations[q.relays.delegation], [])
      break
    }
    case 'question.withdraw': {
      live()
      const q = question(e.question)
      if (q.handBack) fail('hand-back-open', `${q.id} is the requester's to answer (there or here); it is not withdrawn`)
      if (q.withdrawn || q.takenUp) fail('question-closed', `question ${q.id} is ${questionState(q)}`)
      q.withdrawn = { by, at, reason: text(e.reason, 'the reason') }
      change.question = [q.id, 'withdrawn']
      resumeFrom(q)
      // fixes/stall p1: a linked question withdrawn gives the move on the child's question back to this run.
      if (q.relays && s.delegations?.[q.relays.delegation]) settleDelegate(s.delegations[q.relays.delegation], [])
      break
    }
    case 'instruction.receive': {
      // Received, not read: no node changes, nothing is interrupted. On a
      // completed run it is kept for an attempt that reopens work; nothing
      // continues the run for it (server/exec.ts continue, owedInputs).
      live()
      const all = s.instructions ?? {}
      const id = e.instruction || `i${Object.keys(all).length + 1}`
      if (!INSTRUCTION_ID.test(id)) fail('shape', `instruction id "${id}" must match ${INSTRUCTION_ID.source}`)
      if (id in all) fail('instruction-exists', `instruction ${id} already exists`)
      const ins: Instruction = { id, text: withFiles(e.text, e.source, 'the instruction'), from: text(e.from, 'whose instruction it is (from)'), by, at, via: e.via, during: Object.keys(s.nodes).filter(n => s.nodes[n].state === 'running').sort(), ack: null }
      if (e.source !== undefined) ins.source = sourceOf(e.source)
      s.instructions = { ...all, [id]: ins }
      change.instruction = [null, id]
      break
    }
    case 'instruction.ack': {
      live()
      if (!(INSTRUCTION_RESPONSES as readonly string[]).includes(e.response)) fail('shape', `response must be one of ${INSTRUCTION_RESPONSES.join(', ')}`)
      const ids = Array.isArray(e.instructions) ? [...new Set(e.instructions)] : []
      if (!ids.length) fail('missing', 'name the instructions acknowledged')
      const note = text(e.note, 'what you will do about it (the note)')
      const notReview = optText(e.notReview, 'why the instruction does not concern the review (not-review)').trim()
      const all = { ...(s.instructions ?? {}) }
      for (const id of ids) {
        const ins = all[id]
        if (!ins) fail('instruction-unknown', `instruction "${id}" does not exist in this run`)
        if (ins.ack) fail('instruction-acknowledged', `instruction ${id} was already acknowledged (${ins.ack.response}) by ${ins.ack.by} at ${ins.ack.at}`)
        all[id] = { ...ins, ack: { by, at, attempt: e.attempt ?? null, response: e.response, note, ...(notReview ? { notReview } : {}) } }
      }
      s.instructions = all
      change.instruction = [ids.join(','), 'acknowledged']
      break
    }
    case 'artifact.attach': {
      const path = validArtifactPath(e.path)
      if (e.node !== undefined && e.node !== null) node(e.node).updated = at
      s.artifacts.push({ path, node: e.node ?? null, title: optText(e.title, 'title'), by, at })
      break
    }
    case 'run.cancel': {
      live()
      const reason = text(e.reason, 'the reason')
      const why = because(e.because)
      s.cancelled = { reason, at, by, ...(why ? { because: why } : {}) }
      closeAll(reason)
      break
    }
    case 'run.choice': {
      live()
      if (e.mode !== 'here' && e.mode !== 'other') fail('shape', 'mode is here or other')
      const why = text(e.because, 'because: the workflows considered and why')
      const open = openHandBack(s)
      if (open) fail('choice-open', `question ${open.id} already asks the requester whether this request belongs in ${open.handBack!.project}/${open.handBack!.workflow}; its answer settles the choice`)
      let target: ChoiceTarget | null = null
      if (e.mode === 'other') {
        const t = e.target as unknown as Record<string, unknown>
        if (!isObj(t) || typeof t.project !== 'string' || !ID_PATTERN.test(t.project) || typeof t.workflow !== 'string' || !ID_PATTERN.test(t.workflow)) fail('shape', 'target is {project, workflow}')
        target = { project: t.project as string, workflow: t.workflow as string }
        if (target.project === s.project && target.workflow === s.workflow) fail('shape', `${s.project}/${s.workflow} is this run's own workflow; that is --here`)
        const qv = e.question as unknown as Record<string, unknown>
        if (!isObj(qv) || typeof qv.text !== 'string' || !qv.text.trim() || typeof qv.to !== 'string' || !qv.to.trim()) fail('shape', 'a hand-back carries the question the service composed {text, to}')
        const id = typeof qv.id === 'string' && qv.id ? qv.id : `q${Object.keys(s.questions).length + 1}`
        if (!QUESTION_ID.test(id) || id in s.questions) fail('question-exists', `question ${id} already exists`)
        // The question waits from the node the run is at (its consultation first): the run then waits without a slot.
        const running = Object.keys(s.nodes).filter(n => s.nodes[n].state === 'running')
        const at_ = running.find(n => graph.nodes[n]?.type === WORKFLOW_TALK) ?? running[0]
        if (!at_) fail('state', 'no node is running: start the node you are at (agdev core run start <run> <node>), then record the choice from it')
        const q: Question = { id, node: at_, text: qv.text as string, to: qv.to as string, askedBy: by, asked: at, answers: [], takenUp: null, withdrawn: null, handBack: target }
        s.nodes[at_].wait = { reason: `question ${id}: hand back to ${target.project}/${target.workflow}?`, holder: q.to, on: { question: id } }
        move(at_, 'waiting')
        s.questions[id] = q
        change.question = [null, id]
        s.choice = { mode: 'other', target, because: why, at, by, seq: e.seq, question: id }
      } else s.choice = { mode: 'here', target: null, because: why, at, by, seq: e.seq }
      break
    }
    case 'run.hand-back': {
      live()
      const q = question(e.question)
      if (!q.handBack) fail('shape', `question ${q.id} is not a hand-back question`)
      if (q.withdrawn || q.takenUp) fail('question-closed', `question ${q.id} is ${questionState(q)}`)
      if (!q.answers.length) fail('no-answer', `question ${q.id} has no answer yet`)
      const k = q.answers.length - 1
      const a = q.answers[k]
      const said = handBackAnswer(a.text)
      if (said !== e.answer) fail('shape', `the answer to ${q.id} says ${said ?? 'neither there nor here'}, not ${String(e.answer)}`)
      q.takenUp = { by, at, answer: k }
      change.question = [q.id, 'taken-up']
      if (e.answer === 'here') {
        if (s.choice?.question === q.id) s.choice.kept = { by: a.from, at, answer: a.text }
        // The answer is the requester's instruction to go on here.
        const all = s.instructions ?? {}
        const iid = `i${Object.keys(all).length + 1}`
        s.instructions = { ...all, [iid]: { id: iid, text: `Kept here by ${a.from}: ${a.text}\n(the answer to ${q.id}: this request stays in ${s.project}/${s.workflow}, not ${q.handBack!.project}/${q.handBack!.workflow}; go on with it here)`, from: a.from, by, at, via: e.via, during: [], ack: null } }
        change.instruction = [null, iid]
        resumeFrom(q)
        break
      }
      const t = e.to as unknown as Record<string, unknown>
      if (!isObj(t) || [t.project, t.workflow, t.run, t.workspace].some(v => typeof v !== 'string' || !v)) fail('shape', 'to is {project, workflow, run, workspace}: the run the request was made again in')
      if (t.project !== q.handBack!.project || t.workflow !== q.handBack!.workflow) fail('shape', `${q.id} names ${q.handBack!.project}/${q.handBack!.workflow}, not ${String(t.project)}/${String(t.workflow)}`)
      const to = { project: t.project as string, workflow: t.workflow as string, run: t.run as string, workspace: t.workspace as string }
      s.handedBack = { to, question: q.id, from: a.from, answer: a.text, at, by, seq: e.seq }
      const reason = `handed back to ${to.project}/${to.workflow}/${to.run} (${a.from} answered ${q.id}: there)`
      s.cancelled = { reason, at, by }
      closeAll(reason)
      break
    }
    case 'attempt.begin': {
      live()
      if (typeof e.attempt !== 'string' || !/^a[0-9a-z-]{1,64}$/.test(e.attempt)) fail('shape', 'attempt id must match a[0-9a-z-]+')
      if (ctl.attempt) fail('attempt-open', `attempt ${ctl.attempt.id} is still open; it ends before another begins`)
      if (ctl.hold) fail('held', `the run is held (${ctl.hold.kind}: ${ctl.hold.reason}); a person resumes it first (run.resume)`)
      if (ctl.stop) fail('held', 'a stop was requested; nothing begins until it is confirmed and the run is resumed')
      // ch-0012 p1: the claim's view of placement must still hold under the run's lock (a move recorded between the
      // claim's read and this begin fences it: the job is queued again for the run's current worker).
      if (e.placement !== undefined) {
        const pl = placementOf(s)
        const cur = s.executor.node ?? null
        if (pl.revision !== e.placement.revision || (cur !== null && cur !== e.placement.worker)) fail('placement-changed', `the run's placement changed since the claim read it (claimed on ${e.placement.worker} at ${e.placement.revision}; now ${cur ?? 'the default'} at ${pl.revision}); nothing begins here`)
      }
      // ch-0012 p3: from accepted intent on, an attempt begins only for the transfer's assignment, carrying its id
      // (the claim's evidence, re-read here under the run's lock).
      const tb = activeTransfer(s)
      if (tb) {
        if (tb.phase !== 'assigned') fail('transfer-pending', `transfer ${tb.id} of ${tb.node} to ${tb.to} is ${tb.phase} (${transferNext(tb).text}); nothing begins until it is assigned there`)
        if (e.transfer !== tb.id) fail('transfer-evidence', `transfer ${tb.id} is assigned to ${tb.to}; the attempt that begins carries it (the claim carried ${e.transfer ?? 'none'})`)
        if ((s.executor.node ?? null) !== tb.to) fail('transfer-evidence', `transfer ${tb.id} goes to ${tb.to}, but the run is assigned to ${s.executor.node ?? 'the default'}`)
      } else if (e.transfer !== undefined) fail('transfer-stale', `transfer ${String(e.transfer)} is not open in this run; the claim read an earlier state`)
      ctl.attempt = { id: e.attempt, reason: text(e.reason, 'the reason'), began: at, backend: optText(e.backend, 'backend') || null }
      if (e.settings !== undefined) ctl.attempt.settings = attemptSettings(e.settings, e.keepsProfileFrom === true)
      // doer p2: under scope node the core names the attempt's node (null: none); nothing else does.
      if (scopedRun(s)) {
        if (e.node === undefined) fail('shape', 'under scope node an attempt is begun for a node: node is <id> or null')
        if (e.node !== null && (typeof e.node !== 'string' || !(e.node in s.nodes))) fail('node-unknown', `node "${String(e.node)}" is not in this run's definition`)
        ctl.attempt.node = e.node
      } else if (e.node !== undefined) fail('shape', `node is recorded with attempt.begin only under scope node (this run follows ${s.definition.method?.id ?? 'builtin'})`)
      if (e.heads !== undefined && (!Array.isArray(e.heads) || e.heads.some(h => !isObj(h) || typeof h.path !== 'string' || typeof h.commit !== 'string' || !/^[0-9a-f]{7,64}$/.test(h.commit)))) fail('shape', 'heads is a list of {path, commit}')
      if (tb) {
        if (ctl.attempt.node !== undefined && ctl.attempt.node !== tb.node) fail('transfer-evidence', `transfer ${tb.id} continues ${tb.node}; the attempt is begun for it, not for ${ctl.attempt.node ?? 'no node'}`)
        tb.launches.push({ attempt: e.attempt, seq: e.seq, at })
        tb.phase = 'launched'
        change.transfer = [tb.id, 'assigned', 'launched']
      }
      ctl.attempts++
      // Work an approval made ready (p17 ex1) is this attempt's from now on.
      for (const r of Object.values(s.reviews ?? {})) if (r.release && !r.release.continued) r.release.continued = { attempt: e.attempt, seq: e.seq }
      // p18: the conversation's words a standing run has received are this
      // attempt's to read (held ones stay held).
      if (s.standing) for (const i of Object.values(s.instructions ?? {})) if (!i.ack && !i.seen && !s.standing.held.includes(i.id)) i.seen = { attempt: e.attempt, seq: e.seq }
      // fixes/chat_stall p1: so are its answers to questions no node waits on.
      if (s.standing) for (const q of nodelessAnswered(s)) q.answers.forEach((a, k) => { if (!a.seen && !s.standing!.held.includes(`${q.id}#${k}`)) a.seen = { attempt: e.attempt, seq: e.seq } })
      // The attempt's session (agent_session p1): a resumed one must be the
      // run's current session; a new one supersedes it.
      const ss = ctl.attempt.settings?.session
      if (ss) {
        const cur = currentSession(s)
        if (ss.mode === 'resume') {
          if (!cur || cur.id !== ss.id) fail('session-mismatch', `attempt ${e.attempt} resumes session ${ss.id}, but the run's current session is ${cur ? cur.id ?? '(id not known)' : 'none'}`)
          cur!.attempts.push(e.attempt)
        } else {
          if (ss.id && s.sessions?.some(x => x.id === ss.id)) fail('session-mismatch', `session ${ss.id} already belongs to this run; a new session has a new id`)
          if (cur) { cur.state = 'replaced'; cur.ended = { at, by, reason: ss.replaces?.reason ?? (ss.policy === 'fresh' ? 'fresh policy: every attempt starts a new session' : 'replaced by a new session') } }
          const st = ctl.attempt.settings!
          s.sessions = [...(s.sessions ?? []), { id: ss.id, policy: ss.policy, began: at, attempt: e.attempt, attempts: [e.attempt], config: sessionConfig(st), state: 'open' }]
        }
      }
      break
    }
    case 'attempt.session': {
      live()
      if (!ctl.attempt || ctl.attempt.id !== e.attempt) fail('attempt-stale', `attempt ${String(e.attempt)} is not open (${ctl.attempt ? `${ctl.attempt.id} is` : 'none is'}); its session is recorded only while it is open`)
      const cur = currentSession(s)
      if (!cur || !cur.attempts.includes(e.attempt)) fail('session-mismatch', `attempt ${e.attempt} has no session recorded with it`)
      const id = e.id === null || e.id === undefined ? null : typeof e.id === 'string' && SESSION_ID.test(e.id) ? e.id : fail('shape', `session id must match ${SESSION_ID.source}`)
      if (e.event === 'attached') {
        if (!id) fail('shape', 'an attached session names the id the harness reported')
        cur!.attached = id!
        cur!.attachedIn = e.attempt
        if (!cur!.id) cur!.id = id // a harness that chooses its own ids
        else if (cur!.id !== id) cur!.mismatch = true
      } else if (e.event === 'replaced') {
        // Only before anything ran in it: the resumed session is missing on
        // the host, so this attempt starts a new one instead.
        if (cur!.attempts.at(-1) !== e.attempt || cur!.attachedIn === e.attempt) fail('state', `session ${cur!.id} is attached to attempt ${e.attempt}; it is not replaced now`)
        if (id && s.sessions?.some(x => x.id === id)) fail('session-mismatch', `session ${id} already belongs to this run`)
        const reason = text(e.reason, 'the reason for the replacement')
        cur!.attempts.pop()
        cur!.state = 'replaced'; cur!.ended = { at, by, reason }
        const st = ctl.attempt!.settings!
        s.sessions!.push({ id, policy: cur!.policy, began: at, attempt: e.attempt, attempts: [e.attempt], config: sessionConfig(st), state: 'open' })
        if (st.session) { const { reconstruct: _, ...rest } = st.session; st.session = { ...rest, mode: 'new', id, replaces: { id: cur!.id, reason } } }
      } else fail('shape', 'event must be attached or replaced')
      break
    }
    case 'attempt.context': {
      live()
      if (!ctl.attempt || ctl.attempt.id !== e.attempt) fail('attempt-stale', `attempt ${String(e.attempt)} is not open (${ctl.attempt ? `${ctl.attempt.id} is` : 'none is'}); its context delivery is recorded only while it is open`)
      const c = ctl.attempt!.settings?.context
      if (!c) fail('state', `attempt ${e.attempt} was not prepared with a context bundle`)
      if (c!.snapshot !== e.snapshot) fail('shape', `attempt ${e.attempt} was prepared with snapshot ${c!.snapshot}, not ${String(e.snapshot)}`)
      if (e.event !== 'delivered' && e.event !== 'undelivered') fail('shape', 'event must be delivered or undelivered')
      optText(e.detail, 'detail')
      break
    }
    case 'session.retire': {
      live()
      if (ctl.attempt) fail('attempt-open', `attempt ${ctl.attempt.id} is still open; a session is retired between attempts`)
      const cur = currentSession(s)
      if (!cur) fail('state', 'the run has no current session')
      const reason = text(e.reason, 'the reason')
      const why = because(e.because)
      cur!.state = 'retired'; cur!.ended = { at, by, reason: why ? `${reason} (${why.kind === 'answer' ? `answer ${why.answer} to ${why.question}` : `instruction ${why.instruction}`} from ${why.from})` : reason }
      break
    }
    case 'attempt.end': {
      if (!ctl.attempt || ctl.attempt.id !== e.attempt) fail('attempt-stale', `attempt ${String(e.attempt)} is not open (${ctl.attempt ? `${ctl.attempt.id} is` : 'none is'})`)
      if (!(ATTEMPT_OUTCOMES as readonly string[]).includes(e.outcome)) fail('shape', `outcome must be one of ${ATTEMPT_OUTCOMES.join(', ')}`)
      const detail = optText(e.detail, 'detail')
      if (e.explain !== undefined && e.explain !== 'cause') fail('shape', 'explain is "cause" or absent')
      if (e.kind !== undefined && !(END_KINDS as readonly string[]).includes(e.kind)) fail('shape', `kind must be one of ${END_KINDS.join(', ')} or absent`)
      if (e.worker !== undefined && (typeof e.worker !== 'string' || !e.worker)) fail('shape', 'worker is a worker id or absent')
      // An exit is a normal end only when nothing is left as running and
      // the remaining work waits on someone; anything else needs a person to
      // look and resume (side effects may have happened after the last record).
      // Ready work beside a wait is left for the attempt the wait's answer
      // starts, on entries that say so (`waits: defer-ready`, written since
      // project_migration p8: agsfx create/run-002 and front converse/run-002
      // asked, ended, and were held interrupted for their report steps, so the
      // answer could not continue them). Older entries replay as decided.
      const ex = summarize(s, graph)
      let outcome: AttemptOutcome = e.outcome
      let why = detail
      let cause: HoldCause | undefined = outcome === 'unknown' ? { code: 'lost' } : outcome === 'interrupted' ? { code: 'process', detail: detail || 'the process did not end normally', ...(e.kind ? { kind: e.kind } : {}), ...(e.kind && e.worker ? { worker: e.worker } : {}) } : undefined
      const deferred = e.waits === 'defer-ready' && ex.waiting.length > 0
      // Work an approval made ready while this attempt ran (p17 ex1) is the
      // next attempt's: the executor queues it after this end.
      const arrived = new Set(Object.values(s.reviews ?? {}).flatMap(r => r.release && !r.release.continued && r.release.during === e.attempt ? r.release.unlocked : []))
      const ownReady = ex.ready.filter(id => !arrived.has(id))
      // doer p2 (scope node): ready nodes are the next attempts', never left-ready; the attempt's own node
      // never started is node-untouched.
      const own = ctl.attempt!.node
      const scoped = own !== undefined
      const readyLeft = scoped ? [] : ownReady
      if (e.changes !== undefined) {
        const c = e.changes as unknown as Record<string, unknown>
        if (!isObj(c) || !Array.isArray(c.from) || !['paths', 'run', 'outside'].every(k => typeof c[k] === 'number') || !Array.isArray(c.sample)) fail('shape', 'changes is {from, paths, run, outside, sample}')
      }
      // Examples left with nothing else happening (improve_wfnode p1): the run
      // owes their specialization, and no one but its agent can do that.
      if (outcome === 'exited' && !s.cancelled && ex.examples?.length && !ex.active.length && !ownReady.length && !ex.waiting.length) {
        outcome = 'interrupted'
        why = `the executor exited with ${ex.examples.join(', ')} not specialized and nothing waiting${detail ? `; ${detail}` : ''}`
        cause = { code: 'left-examples', nodes: ex.examples }
      }
      if (outcome === 'exited' && !s.cancelled && ex.state === 'in-progress' && (ex.active.length || (readyLeft.length && !deferred))) {
        outcome = 'interrupted'
        why = `the executor exited with ${ex.active.length ? `${ex.active.join(', ')} recorded as running` : `${readyLeft.join(', ')} ready and nothing waiting`}${detail ? `; ${detail}` : ''}`
        cause = ex.active.length ? { code: 'left-running', nodes: ex.active } : { code: 'left-ready', nodes: readyLeft }
        // Only human review nodes left, none prepared (particlelives/freework/
        // run-016): the person has nothing to start, and the move is still the
        // agent's — agdev core review prepare — not the person's.
        const unprepared = readyLeft.filter(id => graph.nodes[id]?.type === 'review' && !Object.values(s.reviews ?? {}).some(r => r.node === id))
        // New entries only (`reviews: 'prepare'`): older ends replay as decided.
        if (e.reviews === 'prepare' && !ex.active.length && unprepared.length && unprepared.length === readyLeft.length) {
          why = `the executor exited with the human review ${unprepared.join(', ')} ready and not prepared: the person has nothing to start (agdev core review prepare)${detail ? `; ${detail}` : ''}`
          cause = { code: 'review-unprepared', nodes: unprepared }
        }
      }
      // An attempt after which nothing of the run's work is recorded (p8 ex1,
      // new entries only): the work it did is in no record.
      if (scoped && own && outcome === 'exited' && !s.cancelled && s.nodes[own]?.state === 'pending' && !Object.values(s.reviews ?? {}).some(r => r.node === own)) {
        outcome = 'interrupted'
        why = `the attempt was begun for ${own} and ended without starting it${detail ? `; ${detail}` : ''}`
        cause = { code: 'node-untouched', nodes: [own] }
      }
      if (!scoped && e.explain === 'cause' && outcome === 'exited' && !s.cancelled && ex.state === 'not-started' && ex.ready.length && !Object.values(s.delegations ?? {}).length && !Object.values(s.questions).some(q => !q.takenUp && !q.withdrawn)) {
        outcome = 'interrupted'
        why = `the executor exited with nothing of the run's work recorded (${ex.ready.join(', ')} never started)${detail ? `; ${detail}` : ''}`
        cause = { code: 'nothing-recorded', nodes: ex.ready }
      }
      // A child's fact that was waiting for this attempt and was not taken
      // up (p10): like work left ready. One that arrived during it queues
      // the next attempt instead.
      const missedEvents = Object.values(s.delegations ?? {}).filter(isOpenDelegation).flatMap(d => pendingEvents(d).filter(x => x.during !== e.attempt && !heldFact(s, d.id, x.n)).map(x => ({ delegation: d.id, n: x.n, type: x.type })))
      const missed = missedEvents.map(x => `${x.delegation} ${x.type} #${x.n}`)
      if (outcome === 'exited' && !s.cancelled && missed.length) {
        outcome = 'interrupted'
        why = `the executor exited without taking up delegation event${missed.length === 1 ? '' : 's'} ${missed.join(', ')}${detail ? `; ${detail}` : ''}`
        cause = { code: 'missed-event', events: missedEvents }
      }
      // fix6: a correction that was waiting for this attempt and is still
      // not addressed: like a fact not taken up. One that arrived during it
      // queues the next attempt instead.
      const missedCorrections = openCorrections(s).filter(c => c.during !== e.attempt).map(c => c.id)
      if (outcome === 'exited' && !s.cancelled && missedCorrections.length) {
        outcome = 'interrupted'
        why = `the executor exited with correction${missedCorrections.length === 1 ? '' : 's'} ${missedCorrections.join(', ')} not addressed (no work added, no agdev core run correction ${missedCorrections[0]} --no-change)${detail ? `; ${detail}` : ''}`
        cause = { code: 'missed-correction', corrections: missedCorrections }
      }
      // p17: requested changes that were waiting for this attempt, likewise.
      const missedReviews = openContinuations(s).filter(r => r.continuation!.during !== e.attempt).map(r => r.id)
      if (outcome === 'exited' && !s.cancelled && missedReviews.length) {
        outcome = 'interrupted'
        why = `the executor exited with the changes requested in review ${missedReviews.join(', ')} not addressed (no work added, no agdev core review take-up ${missedReviews[0]} --no-change)${detail ? `; ${detail}` : ''}`
        cause = { code: 'missed-review', reviews: missedReviews }
      }
      // cluster_building p2: a child's question this run took up and did not
      // answer (p1: ponderer took up q1 and ended; nothing could tell that an
      // answer was owed). Entries that say so (`owes: check`) only.
      if (e.owes !== undefined && e.owes !== 'check') fail('shape', 'owes is "check" or absent')
      const owed = e.owes === 'check' ? Object.values(s.delegations ?? {}).flatMap(d => owedAnswers(d, relayLinks(s))) : []
      // It names what is owed even where another check already found the end abnormal
      // (run-077: the delegate node was also left running).
      if (e.outcome === 'exited' && !ctl.stop && !s.cancelled && owed.length) {
        outcome = 'interrupted'
        why = `the attempt ended owing an answer: ${owedText(owed)}${owed.some(o => o.refused || o.relay) ? '' : ' was taken up and not answered'}. Answer it with agdev core delegate answer ${s.workflow}/${s.run} ${owed[0].delegation} ${owed[0].question} --answer "…" — when it cannot be answered, answer that and why, so the child is not left waiting${detail ? `; ${detail}` : ''}`
        cause = { code: 'owed-answer', owed: owed.map(o => ({ delegation: o.delegation, question: o.question, event: o.event })) }
      }
      // ch-0012 p3: the source's end settles whether it yielded cleanly; a destination's end before take-up keeps the
      // obligation (assigned again) and holds the run for the existing recovery authority, never a retry loop.
      const te = activeTransfer(s)
      if (te && te.phase === 'yielding' && te.from.attempt === e.attempt) {
        // A person's stop after the request suspends the move (the run is held until resumed); the hand-off was declared
        // and the copy is still verified. Lost, killed or otherwise abnormal ends are uncertain.
        const clean = !s.cancelled && (outcome === 'exited' || (e.outcome === 'stopped' && !!ctl.stop && !ex.active.length))
        te.yielded = { attempt: e.attempt, seq: e.seq, at, outcome: ctl.stop && outcome !== 'unknown' ? 'stopped' : outcome, clean, ...(!clean && why ? { detail: why } : {}) }
        te.phase = clean ? 'yielded' : 'uncertain'
        change.transfer = [te.id, 'yielding', te.phase]
      } else if (te && te.phase === 'launched' && te.launches.at(-1)?.attempt === e.attempt) {
        if (outcome === 'exited' && !s.cancelled) {
          outcome = 'interrupted'
          why = `attempt ${e.attempt} began for transfer ${te.id} and ended without starting ${te.node}${detail ? `; ${detail}` : ''}`
          cause = { code: 'transfer-untaken', transfer: te.id, nodes: [te.node] }
        }
        te.launches.at(-1)!.ended = { seq: e.seq, at, outcome: ctl.stop && outcome !== 'unknown' ? 'stopped' : outcome }
        te.phase = 'assigned'
        change.transfer = [te.id, 'launched', 'assigned']
      }
      if (ctl.stop && outcome !== 'unknown') outcome = 'stopped'
      ctl.last = { id: ctl.attempt!.id, outcome, ended: at, detail: why, backend: ctl.attempt!.backend, ...(scoped ? { node: own } : {}) }
      ctl.attempt = null
      // A stop is the person's: the hold names who stopped and why.
      if (!s.cancelled && outcome !== 'exited') ctl.hold = outcome === 'stopped' && ctl.stop ? { kind: 'stopped', since: at, by: ctl.stop.by, reason: ctl.stop.reason, ...(ctl.stop.because ? { because: ctl.stop.because } : {}) } : { kind: outcome as HoldKind, since: at, by, reason: why || outcome, ...(e.explain === 'cause' && cause && outcome !== 'stopped' ? { cause } : {}) }
      ctl.stop = null
      break
    }
    case 'run.stop': {
      live()
      const reason = text(e.reason, 'the reason')
      if (ctl.hold?.kind === 'stopped' || ctl.stop) fail('state', 'the run is already stopped or stopping')
      const why = because(e.because)
      if (ctl.attempt) ctl.stop = { at, by, reason, ...(why ? { because: why } : {}) } // confirmed by the attempt's end
      else ctl.hold = { kind: 'stopped', since: at, by, reason, ...(why ? { because: why } : {}) }
      break
    }
    case 'run.recover': {
      // Only the holds the executor derived from how a process ended. A
      // person's stop, a pending stop and a cancellation stay binding.
      live()
      const held = ctl.hold
      if (ctl.attempt) fail('attempt-open', `attempt ${ctl.attempt.id} is still open`)
      if (held?.kind === 'stopped') fail('recover-human-hold', `the run is held by ${held.by} (stopped: ${held.reason}); a recovery never lifts a person's hold`)
      if (typeof e.incident !== 'string' || !INCIDENT_ID.test(e.incident)) fail('shape', `incident "${String(e.incident)}" must match ${INCIDENT_ID.source}`)
      const lastAttempt = ctl.last?.id ?? 'none'
      if (lastAttempt !== e.attempt) fail('recover-stale', `the run's last attempt is ${lastAttempt}, not ${String(e.attempt)}; the recovery was decided on another episode`)
      const unverified = unverifiedSession(s)
      if (unverified) fail('session-mismatch', unverifiedReason(unverified, runKey({ workflow: s.workflow, run: s.run })))
      if (!held) {
        // An unowned continuation: no hold, and work that only the executor
        // can take up — ready work, a node recorded as running, an answer
        // recorded and not taken up, or a run never started. (Whether a job
        // is queued is the execution host's fact: ExecStore.recover checks it.)
        const answered = s.execution.waiting.some(w => 'question' in w.on && (() => { const q = s.questions[w.on.question]; return !!q && q.answers.length > 0 && !q.takenUp && !q.withdrawn })())
        const relayed = Object.values(s.delegations ?? {}).some(d => isOpenDelegation(d) && pendingEvents(d).length > 0)
        const owed = openContinuations(s).length > 0
        if (!s.execution.ready.length && !s.execution.active.length && !s.execution.examples?.length && !answered && !relayed && !owed && s.execution.state !== 'not-started') fail('state', 'the run is not held and nothing in it waits for the executor; there is nothing to recover')
      }
      const reason = text(e.reason, 'the reason for the recovery')
      let agent: RecoveryAgent | undefined
      if (e.agent !== undefined && e.agent !== null) {
        const a = e.agent as unknown as Record<string, unknown>
        if (!isObj(a) || ![a.workspace, a.workflow, a.run, a.attempt].every(v => typeof v === 'string' && v)) fail('shape', 'agent is {workspace, workflow, run, attempt}: the recovering agent\'s own run and attempt')
        agent = { workspace: a.workspace as string, workflow: a.workflow as string, run: a.run as string, attempt: a.attempt as string }
      }
      s.recoveries = [...(s.recoveries ?? []), { seq: e.seq, at, by, incident: e.incident, attempt: e.attempt, lifted: held?.kind ?? null, reason, ...(agent ? { agent } : {}) }]
      ctl.hold = null
      break
    }
    case 'transfer.request': {
      live()
      if (!ctl.attempt || e.attempt !== ctl.attempt.id) fail('attempt-required', 'a transfer is asked for by the attempt executing the node (WFE_ATTEMPT): it yields its own slot')
      if (ctl.stop) fail('state', 'a stop was requested; the attempt ends for it (a stop suspends any move)')
      const open = activeTransfer(s)
      if (open) fail('transfer-open', `transfer ${open.id} (${open.node} to ${open.to}) is ${open.phase}; a run has one transfer at a time (another destination is the owner's retarget)`)
      const n = node(e.node)
      if (n.state !== 'running') fail('state', `node "${e.node}" is ${n.state}; only a running node's work is transferred`)
      const to = text(e.to, 'the destination worker')
      if (!NODE_PATTERN.test(to)) fail('shape', `worker "${to}" must match ${NODE_PATTERN.source}`)
      const worker = e.worker === undefined || e.worker === null ? s.executor.node ?? null : String(e.worker)
      if (to === worker) fail('transfer-same-worker', `the run already runs on ${to}: no move is needed. ${e.node} stays running — continue its work here`)
      const pl = placementOf(s)
      if (pl.uncertain) fail('placement-uncertain', `the run's placement history is uncertain (${pl.uncertain}); only the owner moves it`)
      if (pl.constraint && pl.constraint.node !== to) fail('placement-required', `the run must be performed on ${pl.constraint.node} (${pl.constraint.source === 'request' ? `the request's requirement, by ${pl.constraint.by}` : `${pl.constraint.source} by ${pl.constraint.by}`}); a running attempt cannot amend a requirement. Ask the owner (agdev core run assign … --amend) or record the blocker (fail or ask)`)
      const blocking: string[] = []
      const others = s.execution.active.filter(x => x !== e.node)
      if (others.length) blocking.push(`${others.join(', ')} also running (finish or park ${others.length === 1 ? 'it' : 'them'} first: a transfer moves the whole run)`)
      for (const q of Object.values(s.questions)) if (q.node === e.node && (questionState(q) === 'open' || questionState(q) === 'answered')) blocking.push(`question ${q.id} is ${questionState(q)} (take it up or withdraw it)`)
      for (const d of Object.values(s.delegations ?? {})) if (d.node === e.node && isOpenDelegation(d) && pendingEvents(d).length) blocking.push(`delegation ${d.id} has facts not taken up (${pendingEvents(d).map(x => `#${x.n} ${x.type}`).join(', ')})`)
      for (const p of Object.values(s.processes ?? {})) if (p.node === e.node && !p.result && p.state !== 'ended') blocking.push(`managed process ${p.id} (${p.name}) holds resources on ${p.worker} (collect its result or stop it)`)
      for (const p of Object.values(s.presentations ?? {})) if (p.node === e.node && (p.state === 'registered' || p.state === 'available')) blocking.push(`presentation ${p.id} is ${p.state} (served from this worker; stop it or let it close)`)
      if (blocking.length) fail('transfer-blocked', `${e.node} cannot move to ${to} now: ${blocking.join('; ')}. Nothing was recorded; the node stays running`)
      const inputs = e.inputs === undefined ? [] : Array.isArray(e.inputs) && e.inputs.length <= 40 && e.inputs.every(v => typeof v === 'string' && v.trim() && v.length <= 400) ? e.inputs.map(v => v.trim()) : fail('shape', 'inputs is a list of up to 40 references (paths in the run\'s copy, revisions, artifacts)')
      const id = `t${e.seq}`
      const t: Transfer = { id, seq: e.seq, at, by, node: e.node, from: { attempt: ctl.attempt!.id, worker }, to, reason: text(e.reason, 'the reason for the move'), handoff: text(e.handoff, 'the hand-off (what the destination continues with)'), inputs, revision: pl.revision, phase: 'yielding', launches: [] }
      s.transfers = { ...(s.transfers ?? {}), [id]: t }
      n.wait = { reason: `transfer ${id} to ${to}: ${t.reason}`, holder: `WFE (transfer ${id})`, on: { transfer: id } }
      move(e.node, 'waiting')
      change.transfer = [id, null, 'yielding']
      break
    }
    case 'transfer.withdraw': {
      live()
      const t = s.transfers?.[String(e.transfer)]
      if (!t) fail('transfer-unknown', `transfer ${String(e.transfer)} does not exist in this run`)
      if (t!.phase !== 'yielding' || !ctl.attempt || e.attempt !== t!.from.attempt) fail('state', `transfer ${t!.id} is ${t!.phase}; its source attempt withdraws it only while it is still open (afterwards: agdev core run transfer-resolve --withdraw, an authorized resolution)`)
      const reason = text(e.reason, 'the reason')
      t!.phase = 'withdrawn'
      t!.closed = { seq: e.seq, at, by, reason: `withdrawn by attempt ${t!.from.attempt}: ${reason}` }
      const n = s.nodes[t!.node]
      if (n.state === 'waiting' && n.wait && 'transfer' in n.wait.on && n.wait.on.transfer === t!.id) { n.wait = null; move(t!.node, 'running') }
      change.transfer = [t!.id, 'yielding', 'withdrawn']
      break
    }
    case 'transfer.publish': {
      live()
      if (e.attempt) fail('state', 'the source publication is verified by WFE, not by an attempt')
      const t = s.transfers?.[String(e.transfer)]
      if (!t || !transferOpen(t)) fail('transfer-stale', `transfer ${String(e.transfer)} is ${t ? t.phase : 'not in this run'}; its publication is no longer awaited`)
      if (t!.phase !== 'yielded') fail('state', `transfer ${t!.id} is ${t!.phase}; a publication is confirmed after a clean yield`)
      if (e.state !== 'published' && e.state !== 'nothing') fail('shape', 'state is published or nothing (verified unchanged)')
      if (e.checkpoint !== null && (typeof e.checkpoint !== 'number' || !Number.isInteger(e.checkpoint))) fail('shape', 'checkpoint is the checkpoint id or null')
      t!.publication = { checkpoint: e.checkpoint, state: e.state, seq: e.seq, at, by, ...(e.note ? { note: optText(e.note, 'note') } : {}) }
      t!.phase = 'published'
      change.transfer = [t!.id, 'yielded', 'published']
      break
    }
    case 'transfer.refuse': {
      live()
      const t = s.transfers?.[String(e.transfer)]
      if (!t || t.phase !== 'published') fail('state', `transfer ${String(e.transfer)} is ${t ? t.phase : 'not in this run'}; coordination refuses a published transfer`)
      t!.refusal = { seq: e.seq, at, by, reason: text(e.reason, 'the reason for the refusal') }
      t!.phase = 'refused'
      change.transfer = [t!.id, 'published', 'refused']
      break
    }
    case 'transfer.resolve': {
      live()
      if (e.attempt) fail('state', 'a transfer is resolved outside its attempts: the owner, a person or a recovery')
      if (ctl.attempt) fail('attempt-open', `attempt ${ctl.attempt.id} is still open`)
      const t = s.transfers?.[String(e.transfer)]
      if (!t || !transferOpen(t)) fail('transfer-stale', `transfer ${String(e.transfer)} is ${t ? t.phase : 'not in this run'}; nothing to resolve`)
      const reason = text(e.reason, 'the reason for the resolution')
      const from = t!.phase
      t!.resolutions = [...(t!.resolutions ?? []), { seq: e.seq, at, by, action: e.action, reason, ...(e.to ? { to: e.to } : {}) }]
      if (e.action === 'withdraw') {
        if (from === 'launched') fail('state', `transfer ${t!.id} was launched on ${t!.to}; its attempt is open`)
        t!.phase = 'withdrawn'
        t!.closed = { seq: e.seq, at, by, reason: `withdrawn: ${reason}` }
        const n = s.nodes[t!.node]
        if (n.state === 'waiting' && n.wait && 'transfer' in n.wait.on && n.wait.on.transfer === t!.id) { n.wait = null; move(t!.node, 'running') }
      } else if (e.action === 'proceed') {
        // uncertain → yielded: the source's end is accepted as a yield (its copy is still verified next);
        // yielded → published: the owner accepts the source copy as it is (a missing or unverifiable publication);
        // refused → published: coordination looks again.
        if (from === 'uncertain') t!.phase = 'yielded'
        else if (from === 'yielded') { t!.phase = 'published'; t!.publication = { checkpoint: null, state: 'accepted', seq: e.seq, at, by, note: reason } }
        else if (from === 'refused') t!.phase = 'published'
        else fail('state', `transfer ${t!.id} is ${from}; proceed resolves an uncertain yield, an unverified publication or a refusal`)
      } else if (e.action === 'retarget') {
        const to = text(e.to, 'the new destination worker')
        if (!NODE_PATTERN.test(to)) fail('shape', `worker "${to}" must match ${NODE_PATTERN.source}`)
        if (from === 'launched' || from === 'yielding') fail('state', `transfer ${t!.id} is ${from}; it is retargeted between attempts`)
        if (to === t!.to) fail('state', `transfer ${t!.id} already goes to ${to}`)
        if (to === (s.executor.node ?? null)) fail('state', `the run is on ${to} already: withdraw the transfer instead`)
        const pl = placementOf(s)
        if (pl.constraint && pl.constraint.node !== to) fail('placement-required', `the run must be performed on ${pl.constraint.node}; amend that first (agdev core run assign … --amend)`)
        t!.phase = 'superseded'
        t!.closed = { seq: e.seq, at, by, reason: `retargeted to ${to}: ${reason}` }
        const id = `t${e.seq}`
        // A new identity tied to the previous one; its publication is verified again (WFE re-reads the checkpoint).
        const nt: Transfer = { id, seq: e.seq, at, by, node: t!.node, from: t!.from, to, reason: t!.reason, handoff: t!.handoff, inputs: t!.inputs, revision: pl.revision, previous: t!.id, phase: from === 'uncertain' ? 'uncertain' : 'yielded', launches: [], ...(t!.yielded ? { yielded: t!.yielded } : {}) }
        s.transfers = { ...(s.transfers ?? {}), [id]: nt }
        const n = s.nodes[t!.node]
        if (n.state === 'waiting' && n.wait && 'transfer' in n.wait.on && n.wait.on.transfer === t!.id) n.wait = { reason: `transfer ${id} to ${to}: ${nt.reason}`, holder: `WFE (transfer ${id})`, on: { transfer: id } }
        change.transfer = [id, null, nt.phase]
        break
      } else fail('shape', 'action is withdraw, proceed or retarget')
      change.transfer = [t!.id, from, t!.phase]
      break
    }
    case 'run.handoff': {
      // failure_farming p2: the conclusion that a person must act, as a record. Only
      // on a hold the executor derived from how a process ended; it stays held.
      live()
      if (ctl.attempt) fail('attempt-open', `attempt ${ctl.attempt.id} is still open`)
      const held = ctl.hold
      if (!held || (held.kind !== 'interrupted' && held.kind !== 'unknown')) fail('state', held ? `the run is held ${held.kind} by ${held.by}; only an interrupted or unknown hold is handed to a person (a person's stop already is theirs)` : 'the run is not held; a hand-off names what a person must do about a hold')
      const to = text(e.to, 'to whom (a person)')
      const needs = text(e.needs, 'what the person must do')
      const then = e.then === undefined || e.then === null ? null : text(e.then, 'the command to run afterwards')
      if (e.incident !== undefined && e.incident !== null && (typeof e.incident !== 'string' || !INCIDENT_ID.test(e.incident))) fail('shape', `incident "${String(e.incident)}" must match ${INCIDENT_ID.source}`)
      held!.handoff = { to, needs, then, by, at, seq: e.seq, incident: (e.incident as string | null | undefined) ?? null }
      change.handoff = [null, to]
      break
    }
    case 'run.resume': {
      live()
      if (ctl.attempt) fail('attempt-open', `attempt ${ctl.attempt.id} is still open`)
      const unverified = unverifiedSession(s)
      if (unverified) fail('session-mismatch', unverifiedReason(unverified, runKey({ workflow: s.workflow, run: s.run })))
      text(e.reason, 'the resume instruction')
      because(e.because)
      if (e.profile !== undefined && e.profile !== null) {
        if (typeof e.profile !== 'string' || !PROFILE_PATTERN.test(e.profile)) fail('shape', `profile "${String(e.profile)}" is not a profile name (${PROFILE_PATTERN.source})`)
        const previous = ctl.profile?.name ?? null // null: the definition's
        ctl.profile = { name: e.profile, seq: e.seq, at, by, previous }
      }
      ctl.hold = null
      break
    }
    case 'run.decide': {
      if (e.decision !== 'accepted' && e.decision !== 'rejected') fail('shape', 'decision must be accepted or rejected')
      if (e.question === undefined || e.question === null) {
        // The person's own decision (browser, CLI).
        s.decisions.push({ decision: e.decision, by, at, evidence: text(e.evidence, 'the evidence'), note: optText(e.note, 'note'), ...revisionOf(e) })
        break
      }
      // The decision the person's answer to the result-confirmation question
      // is (p6), recorded by the executor that took it up. It may precede the
      // execution's completion; the two stay separate facts.
      live()
      if (ctl.attempt && e.attempt !== ctl.attempt.id) fail(e.attempt ? 'attempt-stale' : 'attempt-required', `attempt ${ctl.attempt.id} is executing this run; the decision it records from a confirmation carries its id`)
      if (!ctl.attempt && e.attempt) fail('attempt-stale', `attempt ${e.attempt} is not open`)
      const q = question(e.question)
      const confirming = q.node ? graph.nodes[q.node]?.confirms === 'result' : false
      if (!confirming) fail('not-result-confirmation', `question ${q.id} was ${q.node ? `asked from ${q.node}` : 'asked from no node'}, which does not confirm the result${q.node && stepOf(graph, q.node)?.kind === 'plan' ? ' (plan agreement is not acceptance of the result)' : ''}; only the result-confirmation question's answer becomes a decision`)
      // The latest question from any result-confirmation node (p7: a
      // correction adds a new confirming node; the old one keeps its meaning).
      const latest = Object.values(s.questions).filter(x => x.node && graph.nodes[x.node]?.confirms === 'result').at(-1)!
      if (latest.id !== q.id) fail('not-result-confirmation', `question ${latest.id} was asked after ${q.id}; the decision is the answer to the latest confirmation question`)
      const taken = q.takenUp
      if (!taken) return fail('no-answer', `question ${q.id} is ${questionState(q)}; a decision is an answer that was taken up`)
      const index = e.answer ?? taken.answer
      if (index !== taken.answer) fail('shape', `answer ${index} of ${q.id} was not the one taken up (${taken.answer})`)
      if (s.decisions.some(d => d.confirmation?.question === q.id)) fail('decision-exists', `a decision from ${q.id} is already recorded`)
      // An answer about one presentation never accepts a later one (p7).
      if (q.presentation) {
        const later = Object.values(s.presentations ?? {}).filter(p => presentationNumber(p.id) > presentationNumber(q.presentation!.id)).map(p => p.id)
        if (later.length) fail('presentation-superseded', `${q.id} asked about presentation ${q.presentation.id}; ${later.join(', ')} ${later.length === 1 ? 'was' : 'were'} registered after it. Ask about the latest presentation`)
      }
      // An answer about one output never accepts a later output of the same
      // candidate (project_migration p6): a replaced result is a new revision.
      if (q.output) {
        const asked = s.outputs?.[q.output.id]
        const later = Object.values(s.outputs ?? {}).filter(o => asked && o.candidate === asked.candidate && outputNumber(o.id) > outputNumber(asked.id)).map(o => o.id)
        if (later.length) fail('output-superseded', `${q.id} asked about output ${q.output.id}; ${later.join(', ')} of the same candidate ${later.length === 1 ? 'was' : 'were'} published after it. Ask about the latest output`)
      }
      const now = (e.subject ?? []).map((d, i) => subjectOf(d, `subject ${i + 1}`))
      const asked = q.subject ?? []
      const changed = asked.filter(a => !now.some(n => n.path === a.path && n.sha256 === a.sha256))
      if (changed.length) fail('subject-changed', `${changed.map(c => c.path).join(', ')} changed since ${q.id} presented ${changed.length === 1 ? 'it' : 'them'}; present the current deliverables again`)
      const a = q.answers[index]
      // A delegated child (p10): the parent's agent accepts only when the
      // delegate node granted it (accepts: parent); otherwise acceptance is
      // the parent's person's, relayed with their words.
      s.decisions.push({
        decision: e.decision, by, at, note: optText(e.note, 'note'),
        evidence: optText(e.evidence, 'evidence') || `${q.id} answer ${index} from ${a.from}${a.source ? ` (${sourceLabel(a.source)})` : ''}, confirming ${q.output ? `output ${q.output.id} (${q.output.digest.slice(7, 19)})${q.presentation ? ` and presentation ${q.presentation.id}` : ''}` : q.presentation ? `presentation ${q.presentation.id} (revision ${q.presentation.revision.slice(7, 19)}, ${asked.length} files)` : asked.map(x => `${x.path} (${x.sha256.slice(0, 12)})`).join(', ')}`,
        confirmation: { question: q.id, answer: index, from: a.from, ...(a.source ? { source: a.source } : {}), subject: asked, ...(q.presentation ? { presentation: q.presentation } : {}), ...(q.output ? { output: q.output } : {}) },
        ...revisionOf(e),
      })
      break
    }
    case 'run.relocate': {
      if (s.storage) fail('state', `the run already has its own working copy (${s.storage.branch})`)
      if (ctl.attempt) fail('attempt-open', `attempt ${ctl.attempt.id} is still open; a run moves only while nothing executes it`)
      text(e.note, 'a note on what moved')
      s.storage = validStorage(e.storage)
      break
    }
    case 'run.rename-project': {
      if (ctl.attempt) fail('attempt-open', `attempt ${ctl.attempt.id} is still open; a run's project is renamed only while nothing executes it`)
      if (e.from !== s.project) fail('state', `the run's project is ${s.project}, not ${String(e.from)}`)
      if (typeof e.to !== 'string' || !ID_PATTERN.test(e.to) || e.to === e.from) fail('shape', `project id "${String(e.to)}" is invalid`)
      text(e.note, 'a note on the rename')
      s.createdAs ??= s.project
      s.project = e.to
      break
    }
    case 'run.assign': {
      if (ctl.attempt) fail('attempt-open', `attempt ${ctl.attempt.id} is still open; a run changes its execution node only between attempts`)
      const node = text(e.node, 'the execution node')
      if (!NODE_PATTERN.test(node)) fail('shape', `node "${node}" must match ${NODE_PATTERN.source}`)
      const previous = s.executor.node ?? null
      if (previous === node) fail('state', `the run is already assigned to ${node}`)
      // ch-0012 p1: a required worker (or an earlier amendment of it) is changed only by an explicit amendment,
      // which the service records only from a channel that establishes the owner's authority. Enforced here for
      // records that carry input.placement (created since); a record made before keeps replaying as it was, and the
      // service applies the same rule to its replayed requirement.
      const pl = placementOf(s)
      const bound = s.input.placement && pl.constraint && pl.constraint.source !== 'manual' ? pl.constraint : null
      if (e.amend && !bound && !(pl.constraint && pl.constraint.source !== 'manual')) fail('shape', 'nothing to amend: the run has no required worker')
      const amended = e.amend ? (bound ?? pl.constraint) : null
      if (bound && node !== bound.node && !e.amend) fail('placement-required', `the run must be performed on ${bound.node} (${bound.source === 'request' ? `the request's requirement, by ${bound.by}` : `amended by ${bound.by} at seq ${bound.seq}`}); moving it is an explicit amendment by the owner (agdev core run assign … --amend), not a reassignment`)
      // ch-0012 p3: an open transfer is assigned only after its source publication is verified, and only to its
      // target; that assignment is its approval (once). Another destination is the owner's retarget.
      const ta = activeTransfer(s)
      if (ta) {
        if (ta.phase !== 'published' && ta.phase !== 'refused') fail('transfer-pending', `transfer ${ta.id} of ${ta.node} to ${ta.to} is ${ta.phase} (${transferNext(ta).text}); the run is assigned only once its source publication is verified, and only to ${ta.to}`)
        if (node !== ta.to) fail('transfer-target', `transfer ${ta.id} moves the run to ${ta.to}; assigning it to ${node} instead is the owner's retarget (agdev core run transfer-resolve ${s.workflow}/${s.run} ${ta.id} --retarget ${node} --reason …), not a reassignment`)
        const from = ta.phase
        ta.phase = 'assigned'
        ta.assignment = { seq: e.seq, at, by }
        change.transfer = [ta.id, from, 'assigned']
      }
      s.executor = { ...s.executor, node }
      s.assignments = [...(s.assignments ?? []), { node, previous, at, by, reason: text(e.reason, 'the reason'), seq: e.seq, ...(amended ? { amends: amended.node } : {}) }]
      break
    }
    case 'run.integrate': {
      // Recorded once every repository's integration is done (p9); partial
      // progress is the execution host's journal, not this record.
      if ((s.integrations ?? []).some(i => i.decision === e.decision)) fail('state', `decision ${e.decision} is already integrated`)
      if (!Array.isArray(e.repositories) || !e.repositories.length) fail('shape', 'repositories must list each integrated repository')
      const repositories = e.repositories.map((r, i) => {
        if (!isObj(r) || !normalizeRepoPath(String(r.path)) || ![r.target, r.observed, r.candidate, r.result].every(v => typeof v === 'string' && v) || !['already', 'fast-forward', 'merge'].includes(r.method)) fail('shape', `repositories[${i}] needs path, target, observed, candidate, method and result`)
        return { path: r.path, target: r.target, observed: r.observed, candidate: r.candidate, method: r.method, result: r.result }
      })
      s.integrations = [...(s.integrations ?? []), { decision: e.decision as number, at, by, repositories, ...(e.definitions ? { definitions: e.definitions as DefinitionCheck } : {}) }]
      break
    }
    case 'presentation.register': {
      live()
      const n = node(e.node)
      if (n.state !== 'running') fail('state', `node "${e.node}" is ${n.state}; a presentation is registered from a running node`)
      const all = s.presentations ?? {}
      const id = e.presentation || `p${Object.keys(all).length + 1}`
      if (!PRESENTATION_ID.test(id)) fail('shape', `presentation id "${id}" must match ${PRESENTATION_ID.source}`)
      if (id in all) fail('presentation-exists', `presentation ${id} already exists`)
      const m = manifestOf(e.manifest, presentationFolder(s, id))
      const p: Presentation = { id, node: e.node, title: text(e.title, 'the title'), folder: presentationFolder(s, id), ...m, registered: { at, by, attempt: e.attempt ?? null }, state: 'registered', instance: null, last: null }
      s.presentations = { ...all, [id]: p }
      n.updated = at
      change.presentation = [id, null, 'registered']
      break
    }
    case 'input.select': {
      // An input set (project_migration p6): the files a reference held when
      // the file layer read and hashed them, by manifest. A later selection
      // of the same reference is a new set; nothing replaces one.
      live()
      const n = node(e.node)
      if (n.state !== 'running') fail('state', `node "${e.node}" is ${n.state}; input is selected from a running node`)
      const r = typeof e.ref === 'string' ? parseRef(e.ref) : null
      if (!r) fail('shape', `"${String(e.ref)}" is not a shared:// reference`)
      if (!STAGINGS.includes(e.staging)) fail('shape', `staging is ${STAGINGS.join(' or ')}`)
      const all = s.inputs ?? {}
      const id = e.input || `i${Object.keys(all).length + 1}`
      if (!INPUT_ID.test(id)) fail('shape', `input id "${id}" must match ${INPUT_ID.source}`)
      if (id in all) fail('input-exists', `input set ${id} already exists`)
      const m = e.manifest
      if (!isObj(m) || m.file !== `${runFolder(s)}/inputs/${id}.json` || typeof m.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(m.digest) || !Number.isInteger(m.count) || m.count < 1 || !Number.isInteger(m.bytes) || m.bytes < 0) fail('input-missing', 'an input set needs the manifest the file layer writes (agdev core run input reads and hashes the files first)')
      s.inputs = { ...all, [id]: { id, ref: r!.ref, node: e.node, file: m!.file, digest: m!.digest, count: m!.count, bytes: m!.bytes, staging: e.staging, selected: { at, by, attempt: e.attempt ?? null }, last: { at, by, status: 'verified', detail: e.staging === 'copy' ? 'staged and verified' : 'read and hashed in place' } } }
      n.updated = at
      break
    }
    case 'output.publish': {
      // An external output (project_migration p6): a finished publication
      // folder on a share, by manifest; the payload stays outside Git.
      live()
      const n = node(e.node)
      if (n.state !== 'running') fail('state', `node "${e.node}" is ${n.state}; an output is published from a running node`)
      const all = s.outputs ?? {}
      const id = e.output || `o${Object.keys(all).length + 1}`
      if (!OUTPUT_ID.test(id)) fail('shape', `output id "${id}" must match ${OUTPUT_ID.source}`)
      if (id in all) fail('output-exists', `output ${id} already exists`)
      if (typeof e.candidate !== 'string' || !CANDIDATE.test(e.candidate)) fail('shape', `candidate "${String(e.candidate)}" must match ${CANDIDATE.source}`)
      const r = typeof e.ref === 'string' ? parseRef(e.ref) : null
      if (!r || !r.folder) fail('output-missing', 'an output names its publication folder on a share (the file layer publishes it first)')
      const m = e.manifest
      if (!isObj(m) || m.file !== `${runFolder(s)}/outputs/${id}.json` || typeof m.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(m.digest) || !Number.isInteger(m.count) || m.count < 1 || !Number.isInteger(m.bytes) || m.bytes < 0 || !Array.isArray(m.inputs)) fail('output-missing', 'an output needs the manifest the file layer writes (a delivery is linked by the coordinator after the provider verified every file)')
      for (const d of m!.inputs) if (!Object.values(s.inputs ?? {}).some(i => i.digest === d)) fail('input-unknown', `input digest ${String(d).slice(0, 19)}… is not an input set of this run`)
      s.outputs = { ...all, [id]: { id, ref: r!.ref, node: e.node, title: text(e.title, 'the title'), candidate: e.candidate, file: m!.file, digest: m!.digest, count: m!.count, bytes: m!.bytes, inputs: [...m!.inputs], published: { at, by, attempt: e.attempt ?? null }, last: { at, by, status: 'verified', detail: 'published and verified' } } }
      n.updated = at
      break
    }
    case 'process.register': {
      live()
      const n = node(e.node)
      if (n.state !== 'running') fail('state', `node "${e.node}" is ${n.state}; a durable process is started from a running node, which then waits on it`)
      if (typeof e.process !== 'string' || !PROCESS_ID.test(e.process)) fail('shape', `process id "${String(e.process)}" must match ${PROCESS_ID.source}`)
      const all = s.processes ?? {}
      if (e.process in all) fail('process-exists', `managed process ${e.process} is already registered`)
      if (typeof e.worker !== 'string' || !NODE_PATTERN.test(e.worker)) fail('shape', 'worker names the execution node that runs it')
      if (typeof e.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(e.digest)) fail('shape', 'digest is sha256:<hex> of the launch parameters')
      if (typeof e.deadline !== 'string' || Number.isNaN(Date.parse(e.deadline))) fail('shape', 'deadline is an ISO 8601 time')
      if (e.resources !== undefined && !isObj(e.resources)) fail('shape', 'resources is an object')
      const receipt = typeof (e as { receipt?: unknown }).receipt === 'string' ? (e as { receipt: string }).receipt : `process:${e.process}`
      s.processes = { ...all, [e.process]: { id: e.process, node: e.node, worker: e.worker, receipt, digest: e.digest, name: text(e.name, 'the name'), deadline: new Date(e.deadline).toISOString(),
        ...(e.resources ? { resources: e.resources } : {}), registered: { at, by, attempt: e.attempt ?? null, seq: e.seq }, state: 'registered', last: null, result: null, takenUp: null, stop: null } }
      n.wait = { reason: `waits on managed process ${e.process} (${e.name}) on ${e.worker}`, holder: `worker ${e.worker}`, on: { external: processWaitRef(e.process) }, deadline: new Date(e.deadline).toISOString() }
      move(e.node, 'waiting')
      break
    }
    case 'process.observe': {
      const p = s.processes?.[e.process]
      if (!p) return fail('process-unknown', `managed process "${String(e.process)}" is not registered in this run`)
      if (p.state === 'ended') break // a late observation changes nothing
      // fixes/ch0010 p2: the reservation is bound to its first confirmed launch; another launch never replaces it.
      if (typeof e.launch === 'string' && /^ln-[0-9a-z-]{4,64}$/.test(e.launch) && !p.launch) p.launch = e.launch
      if (e.status === 'running') p.state = 'running'
      p.last = { at, by, status: text(e.status, 'the status'), detail: optText(e.detail, 'detail') }
      break
    }
    case 'process.result': {
      // What the owning worker recorded at the end. Kept on a held or cancelled run (nothing is woken there);
      // never completes the node: an exit code is not the node's outcome.
      const p = s.processes?.[e.process]
      if (!p) return fail('process-unknown', `managed process "${String(e.process)}" is not registered in this run`)
      if (p.result) fail('process-result-exists', `managed process ${p.id} already has its result (seq ${p.result.seq})`)
      if (!(PROCESS_WORK as readonly string[]).includes(e.work)) fail('shape', `work is one of ${PROCESS_WORK.join(', ')}`)
      const outputs = (e.outputs ?? []).slice(0, 2000).map(o => {
        if (!isObj(o) || typeof o.path !== 'string' || typeof o.sha256 !== 'string' || !Number.isInteger(o.bytes)) fail('shape', 'outputs are {path, sha256, bytes}')
        return { path: o.path, sha256: o.sha256, bytes: o.bytes }
      })
      p.result = { at, by, seq: e.seq, work: e.work as ManagedProcessResult['work'], exit: typeof e.exit === 'number' ? e.exit : null, detail: optText(e.detail, 'detail'), cleanup: optText(e.cleanup, 'cleanup') || 'unknown', outputs,
        missing: (e.missing ?? []).map(String), ...(typeof e.count === 'number' && e.count > outputs.length ? { count: e.count } : {}) }
      p.state = 'ended'
      break
    }
    case 'process.take-up': {
      live()
      const p = s.processes?.[e.process]
      if (!p) return fail('process-unknown', `managed process "${String(e.process)}" is not registered in this run`)
      if (!p.result) fail('process-running', `managed process ${p.id} has no result yet (${p.state}); wait with agdev core process wait ${p.id}`)
      if (p.takenUp) fail('process-taken', `managed process ${p.id}'s result was taken up at seq ${p.takenUp.seq}`)
      p.takenUp = { at, by, attempt: e.attempt ?? null, seq: e.seq, note: optText(e.note, 'note') }
      const n = s.nodes[p.node]
      if (n && n.state === 'waiting' && n.wait && 'external' in n.wait.on && n.wait.on.external === processWaitRef(p.id)) {
        n.wait = null
        n.notes.push({ at, by, text: `took up managed process ${p.id}: ${p.result!.work}${p.result!.detail ? ` (${p.result!.detail})` : ''}` })
        move(p.node, 'running')
      }
      break
    }
    case 'process.stop': {
      const p = s.processes?.[e.process]
      if (!p) return fail('process-unknown', `managed process "${String(e.process)}" is not registered in this run`)
      // fixes/ch0010 p2 (docs/workers.md *Who may stop what*): the run's own current attempt (fenced like its
      // reports), or a person; never another run's attempt, whatever name it gives.
      if (e.attempt !== undefined && e.attempt !== null && (!ctl.attempt || ctl.attempt.id !== e.attempt)) fail('attempt-stale', `attempt ${e.attempt} is not the current attempt of this run (${ctl.attempt ? `${ctl.attempt.id} is` : 'none is open'}); a stopped or superseded attempt stops nothing`)
      if (typeof e.launch === 'string' && p.launch && e.launch !== p.launch) fail('launch', `managed process ${p.id} is launch ${p.launch}, not ${e.launch}: nothing was recorded`)
      if (p.state === 'ended' || p.stop) break // already ended or asked: the same request again changes nothing
      p.stop = { at, by, reason: text(e.reason, 'the reason'), seq: e.seq, attempt: e.attempt ?? null, launch: p.launch ?? (typeof e.launch === 'string' ? e.launch : null) }
      break
    }
    case 'input.observe':
    case 'output.observe': {
      // What a check on this host found about the bytes (a host fact, not
      // an execution report): verified, changed or missing.
      const which = e.op === 'input.observe' ? s.inputs?.[e.input] : s.outputs?.[e.output]
      if (!which) return fail(e.op === 'input.observe' ? 'input-unknown' : 'output-unknown', `${e.op === 'input.observe' ? `input set "${String(e.input)}"` : `output "${String(e.output)}"`} does not exist in this run`)
      if (!(SET_OBSERVATIONS as readonly string[]).includes(e.status)) fail('shape', `status must be one of ${SET_OBSERVATIONS.join(', ')}`)
      which.last = { at, by, status: e.status, detail: optText(e.detail, 'detail') }
      break
    }
    case 'standing.establish': {
      live()
      if (s.standing) fail('standing-exists', `the run already stands for ${s.standing.conversation} (${s.standing.state})`)
      if (typeof e.conversation !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(e.conversation)) fail('shape', 'standing.establish names its conversation')
      if (!(STANDING_STATES as readonly string[]).includes(e.state)) fail('shape', `state is ${STANDING_STATES.join(', ')}`)
      if (e.replaces !== undefined && (typeof e.replaces !== 'string' || !RUN_NAME.test(e.replaces))) fail('shape', 'replaces is <project>/<workflow>/<run>')
      s.standing = { role: 'conductor', conversation: e.conversation, state: e.state, since: at, seq: e.seq, by, reason: text(e.reason, 'the reason'), ...(e.replaces ? { replaces: e.replaces } : {}), wakes: [], held: [] }
      s.standing.held = heldAt(s, true)
      change.standing = [null, e.state]
      break
    }
    case 'standing.facilitate':
    case 'standing.suspend':
    case 'standing.close':
    case 'standing.reopen': {
      live()
      const st = s.standing
      if (!st) fail('standing-none', 'the run is not a standing conductor')
      const from = st!.state
      const allowed: Record<string, StandingState[]> = { 'standing.facilitate': ['suspended'], 'standing.suspend': ['open'], 'standing.close': ['open', 'suspended'], 'standing.reopen': ['closed'] }
      if (!allowed[e.op].includes(from)) fail('standing-state', `the run stands ${from}; ${e.op} applies to ${allowed[e.op].join(' or ')}`)
      const to: StandingState = e.op === 'standing.facilitate' ? 'open' : e.op === 'standing.suspend' ? 'suspended' : e.op === 'standing.close' ? 'closed'
        : (e as { state?: string }).state === 'open' || (e as { state?: string }).state === 'suspended' ? (e as { state: StandingState }).state : fail('shape', 'a reopened conductor stands open or suspended')
      // What waited while the room was closed continues nothing by itself
      // (docs/conversations.md *Closing and reopening*).
      if (e.op === 'standing.reopen') st!.held = heldAt(s, false)
      Object.assign(st!, { state: to, since: at, seq: e.seq, by, reason: text(e.reason, 'the reason') })
      change.standing = [from, to]
      break
    }
    case 'standing.release': {
      live()
      const st = s.standing
      if (!st) fail('standing-none', 'the run is not a standing conductor')
      text(e.reason, 'the reason')
      const which = e.events === undefined ? st!.held : [...new Set(e.events)]
      if (!which.length) fail('standing-held', 'nothing is held')
      for (const x of which) if (!st!.held.includes(x)) fail('standing-held', `${String(x)} is not held (${st!.held.join(', ') || 'nothing is'})`)
      st!.held = st!.held.filter(x => !which.includes(x))
      change.standing = [st!.state, st!.state]
      break
    }
    case 'run.adjust':
    case 'run.record-done': {
      // A change of the run's future work (p7, docs/adjustments.md), at a
      // node boundary, authorized by the person's records. run.record-done
      // (fix5) is a revision that adds one node already done: the same
      // revision rules, and the node is completed in the same entry.
      live()
      const retro = e.op === 'run.record-done' ? e : null
      const source: AdjustSource = retro ? { kind: 'record-done', node: text(retro.node, 'the node') } : adjustSource((e as { source?: unknown }).source)
      // p18: a wake continues a resting standing run, outside any attempt,
      // only while nothing of it is ready or running and its room is not
      // closed (one suspended is woken only on the person's resume: WFE's
      // decision, server/standing.ts), for events that are its to continue for.
      if (source.kind === 'wake') {
        const st = s.standing
        if (!st) fail('standing-none', 'only a standing run is woken')
        if (st!.state === 'closed') fail('standing-state', `the run stands closed in ${st!.conversation}; a closed room's conductor is not woken`)
        if (s.execution.ready.length || s.execution.active.length) fail('standing-busy', `${[...s.execution.active, ...s.execution.ready].join(', ')} ${s.execution.active.length ? 'is running' : 'is ready'}; the run is continued there, not woken`)
        const due = standingEvents(s)
        for (const x of source.events) if (!due.includes(x)) fail('standing-event', `${x} is not an event this run waits to be continued for (${due.join(', ') || 'none'})`)
      }
      if (ctl.attempt) {
        if (e.attempt !== ctl.attempt.id) fail(e.attempt ? 'attempt-stale' : 'attempt-open', `attempt ${ctl.attempt.id} is executing this run; only it adjusts the run meanwhile${source.kind === 'person' ? ' (a person\'s adjustment waits until no attempt is open)' : ''}`)
      } else if (e.attempt) fail('attempt-stale', `attempt ${e.attempt} is not open`)
      const revisions = s.definition.revisions ?? []
      const active = activeRevision(s.definition)
      if (e.parent !== active) fail('revision-outdated', `the adjustment was made from ${String(e.parent)}, but ${active} is in force; read the run again and adjust the current revision`)
      const id = `r${revisions.length + 2}`
      if (e.revision !== id) fail('shape', `the next revision is ${id}, not ${String(e.revision)}`)
      if (typeof e.file !== 'string' || e.file !== `definition/${id}/${s.workflow}.yaml`) fail('shape', `the revision file is definition/${id}/${s.workflow}.yaml`)
      if (typeof e.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256)) fail('shape', 'sha256 must be 64 hex digits')
      if (typeof e.definitionDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(e.definitionDigest)) fail('shape', 'definitionDigest must be sha256:<hex>')
      // At a node's completion (p8/ex2): that node may still be running —
      // its completion is the next entry — and nothing else may.
      const completing = retro ? undefined : (e as { completing?: string }).completing
      if (completing !== undefined) {
        if (typeof completing !== 'string' || !(completing in s.nodes)) fail('node-unknown', `node "${String(completing)}" is not in this run's definition`)
        if (s.nodes[completing].state !== 'running') fail('state', `${completing} is ${s.nodes[completing].state}; an adjustment at a completion names the running node it completes`)
      }
      const next = e.effective
      if (!isObj(next) || !isObj(next.nodes) || !Array.isArray(next.edges) || typeof next.compiler !== 'string') fail('shape', 'the adjustment carries its whole compiled graph')
      const nodes = next.nodes as Record<string, RunGraph['nodes'][string]>
      const edges = next.edges as Edge[]
      for (const ed of edges) if (!(ed?.from in nodes) || !(ed?.to in nodes) || ed.from === ed.to) fail('adjust-graph', `edge ${String(ed?.from)} → ${String(ed?.to)} names an unknown node or loops`)
      const outs = new Map<string, string[]>()
      for (const ed of edges) outs.set(ed.from, [...(outs.get(ed.from) ?? []), ed.to])
      if (hasCycle(Object.keys(nodes), x => outs.get(x) ?? [])) fail('adjust-graph', 'the adjusted graph has a cycle')
      for (const [nid, n] of Object.entries(nodes)) if (n.type === 'delegate' && !n.workflow) fail('adjust-graph', `delegate node "${nid}" names no target workflow`)
      for (const nid of Object.keys(nodes)) if (!(nid.startsWith('_') ? /^_[a-z0-9_.-]+$/.test(nid) : ID_PATTERN.test(nid))) fail('adjust-graph', `node id "${nid}" is invalid`)
      // An explicitly cited source is provenance, never authority. Agent
      // revisions need no citation; a named request still names actual bytes.
      if (source.kind === 'request') {
        if (source.input !== s.input.file || !s.input.sha256 || source.sha256 !== s.input.sha256) fail('adjust-source', 'the request citation does not identify the original input; use source kind agent for an agent-selected revision')
      }
      const groups = next.groups as RunGraph['groups']
      const diff = graphDiff(graph, { nodes, edges, groups })
      // Examples (improve_wfnode p1): the record's rules for what replaces them.
      for (const [nid, n] of Object.entries(nodes)) {
        const had = s.nodes[nid]
        if (n.example && had && (had.state !== 'pending' || had.started || had.retrospective)) fail('example-history', `"${nid}" is ${had.state} with execution history, so it cannot become an example: its history would read as a model's. Add a separate example node`)
        if (n.specializes) for (const x of n.specializes.examples) if (!revisionGraph(s, n.specializes.revision)?.nodes[x]?.example) fail('specializes-unknown', `"${nid}" says it specializes "${x}" of ${n.specializes.revision}, which ${revisionGraph(s, n.specializes.revision) ? 'has no such example' : 'is not a revision of this run'}`)
      }
      const resolved = resolveExamples(graph, { nodes, edges })
      if (retro) {
        // Only the one node and its generated steps are new; nothing else
        // changes and nothing goes.
        const node = retro.node
        if (!ID_PATTERN.test(node)) fail('shape', `node id "${node}" is invalid`)
        if (node in s.nodes) fail('node-exists', `node "${node}" is already in this run; recording work done afterwards adds a new node`)
        if (!(node in nodes)) fail('adjust-graph', `the revision does not add node "${node}"`)
        const extra = diff.added.filter(n => n !== node && !nodes[n]?.step)
        // Edges that go: those of generated steps (a final report follows the
        // last nodes), and the direct edge a placement between two nodes bypasses.
        const isStep = (n: string) => !!(nodes[n]?.step ?? graph.nodes[n]?.step)
        const pre = new Set(edges.filter(ed => ed.to === node).map(ed => ed.from)), post = new Set(edges.filter(ed => ed.from === node).map(ed => ed.to))
        const cut = diff.edgesRemoved.filter(([a, b]) => !isStep(a) && !isStep(b) && !(pre.has(a) && post.has(b)))
        if (extra.length || diff.removed.length || diff.changed.some(n => n !== node && !nodes[n]?.step) || cut.length) fail('adjust-graph', `a revision recording work done adds only "${node}" (and its generated steps); it ${extra.length ? `adds ${extra.join(', ')}` : diff.removed.length ? `removes ${diff.removed.join(', ')}` : cut.length ? `removes the edge${cut.length === 1 ? '' : 's'} ${cut.map(([a, b]) => `${a} → ${b}`).join(', ')}` : 'changes other nodes'}`)
        if (nodes[node].step) fail('adjust-graph', `"${node}" is a generated step`)
        if (nodes[node].example) fail('adjust-graph', `"${node}" is an example; work already done is concrete work`)
        // It follows nodes that were done or under way when the work happened
        // (a talk it was done inside is still running), never future work.
        for (const ed of edges) if (ed.to === node && !['completed', 'running', 'waiting'].includes(s.nodes[ed.from]?.state ?? '')) fail('state', `${node} would follow ${ed.from}, which is ${s.nodes[ed.from]?.state ?? 'new'}; work already done follows nodes that are completed or under way, not future work`)
      }
      const rev: Revision = { revision: id, parent: active, file: e.file, sha256: e.sha256, definitionDigest: e.definitionDigest, effective: next as EffectiveGraph, reason: text(e.reason, 'the reason'), source, diff, ...(resolved.length ? { examples: resolved } : {}), at, by }
      s.definition = { ...s.definition, active: id, revisions: [...revisions, rev] }
      // Unchanged nodes keep their records; new work starts pending; removed
      // (pending) work leaves the state, its history stays as it was.
      for (const nid of Object.keys(s.nodes)) if (!(nid in nodes)) delete s.nodes[nid]
      for (const nid of Object.keys(nodes).sort()) if (!(nid in s.nodes)) s.nodes[nid] = emptyNode()
      s.nodes = Object.fromEntries(Object.keys(s.nodes).sort().map(k2 => [k2, s.nodes[k2]]))
      change.revision = [active, id]
      graph = { nodes, edges, ...(groups ? { groups } : {}) }
      if (source.kind === 'wake') {
        const added = diff.added.filter(n => !nodes[n]?.step)
        if (added.length !== 1 || diff.removed.length || diff.changed.some(n => !nodes[n]?.step)) fail('adjust-graph', 'a wake adds one node and changes nothing else')
        s.standing!.wakes.push({ n: s.standing!.wakes.length + 1, node: added[0], seq: e.seq, at, by, events: source.events })
      }
      if (retro) {
        // The node as done: its outcome and evidence, who recorded it and
        // when, the work's own times only as reported. No start, no end.
        const n = s.nodes[retro.node]
        const artifacts = (retro.artifacts ?? []).map(validArtifactPath)
        const reported = { started: isoOrNull(retro.reported?.started, 'reported.started'), ended: isoOrNull(retro.reported?.ended, 'reported.ended') }
        if (reported.started && reported.ended && reported.started > reported.ended) fail('shape', 'reported.started is after reported.ended')
        for (const t of [reported.started, reported.ended]) if (t && t > at) fail('shape', `the reported work time ${t} is after this recording (${at}); work recorded as done happened before it`)
        const evidence = retroEvidence(retro.evidence, s, e.seq)
        n.outcome = { text: text(retro.outcome, 'the outcome'), artifacts }
        n.retrospective = { seq: e.seq, at, by, reason: text(retro.reason, 'why it is recorded afterwards'), reported, evidence }
        for (const path of artifacts) s.artifacts.push({ path, node: retro.node, title: '', by, at })
        move(retro.node, 'completed')
        change.nodes = { ...change.nodes, [retro.node]: [null, 'completed'] } // added already done
        if (retro.presentation !== undefined) {
          const p = s.presentations?.[retro.presentation]
          if (!p) fail('presentation-unknown', `presentation "${String(retro.presentation)}" does not exist in this run`)
          s.presentations = { ...s.presentations, [p!.id]: { ...p!, links: [...(p!.links ?? []), { node: retro.node, seq: e.seq, at, by }] } }
        }
      }
      break
    }
    case 'presentation.observe': {
      // A fact this host observed about a serving instance: not an
      // execution report, not fenced by an attempt. After a cancellation
      // only the shutdown is still recorded.
      const p = s.presentations?.[e.presentation]
      if (!p) return fail('presentation-unknown', `presentation "${String(e.presentation)}" does not exist in this run`)
      if (!(OBSERVATIONS as readonly string[]).includes(e.status)) fail('shape', `status must be one of ${OBSERVATIONS.join(', ')}`)
      if (e.status === 'available' || e.status === 'failed') {
        live()
      }
      if (e.status === 'failed' && p.state === 'available') fail('state', `presentation ${p.id} is available (instance ${p.instance}); a failed start does not replace it`)
      const instance = optText(e.instance, 'instance') || null
      if (e.status === 'available' && !instance) fail('missing', 'an available presentation names its serving instance')
      if (instance && !/^pi-[0-9a-z-]{4,64}$/.test(instance)) fail('shape', 'an instance id is pi-<letters and digits>')
      const before = p.state
      // fixes/stall p7: a native opening and how it ended (host facts, shaped here).
      const opening = e.opening === undefined ? undefined : (isObj(e.opening) && ['receipt', 'worker', 'launch', 'requestedBy', 'closer', 'expires'].every(k => typeof (e.opening as unknown as Record<string, unknown>)[k] === 'string') ? e.opening : fail('shape', 'opening is {receipt, worker, launch, requestedBy, closer, expires, review?}'))
      const closure = e.closure === undefined ? undefined : (isObj(e.closure) && ['closed', 'stopped', 'expired', 'cancelled', 'session-lost', 'failed'].includes((e.closure as PresentationClosure).reason) ? e.closure : fail('shape', 'closure is {at, reason, detail, launch}'))
      if ((opening || closure) && !isNative(p)) fail('shape', `presentation ${p.id} is not native; an opening is a native presentation's`)
      const next: Presentation = { ...p, state: e.status, instance: instance ?? p.instance, last: { at, by, status: e.status, detail: optText(e.detail, 'detail') }, ...(opening ? { opening, closure: null } : {}), ...(closure ? { closure } : {}) }
      s.presentations = { ...s.presentations, [p.id]: next }
      change.presentation = [p.id, before, e.status]
      break
    }
    case 'delegation.dispatch': {
      // The parent's agent entrusts its running delegate node's work to
      // another workflow (p10). The file layer resolved the target and wrote
      // the request; here, identity, the node and the one open delegation.
      live()
      const n = node(e.node)
      const gn = graph.nodes[e.node]
      if (gn?.type !== 'delegate') fail('state', `node "${e.node}" is ${gn?.type ?? 'unknown'}; only a delegate node dispatches`)
      const all = s.delegations ?? {}
      const id = `d${Object.keys(all).length + 1}`
      if (e.delegation !== id) fail('shape', `the next delegation is ${id}, not ${String(e.delegation)}`)
      if (typeof e.uid !== 'string' || !e.uid.endsWith(`/${id}`) || !e.uid.startsWith(`${s.createdAs ?? s.project}/${s.workflow}/${s.run}#`)) fail('shape', `the delegation uid is <this run's uid>/${id}`)
      const t = e.target as unknown as Record<string, unknown>
      if (!isObj(t) || ![t.project, t.workflow].every(v => typeof v === 'string' && ID_PATTERN.test(v)) || typeof t.workspace !== 'string' || !t.workspace) fail('shape', 'target is {project, workflow, workspace}')
      // improve_multinodes p1: a target on another installation is the node's.
      if ((t.instance ?? null) !== (gn!.instance ?? null)) fail('delegate-target', `${e.node} delegates to ${gn!.instance ? `instance ${gn!.instance}` : 'this installation'}, not ${t.instance ? `instance ${String(t.instance)}` : 'this installation'}`)
      if (t.instance !== undefined && (typeof t.instance !== 'string' || !INSTANCE_ID.test(t.instance) || t.workspace !== `peer:${t.instance}`)) fail('shape', 'a remote target is {project, workflow, workspace: peer:<instance>, instance}')
      if (t.project !== (gn!.project ?? s.project) || t.workflow !== gn!.workflow) fail('delegate-target', `${e.node} delegates to ${gn!.project ?? s.project}/${gn!.workflow}, not ${String(t.project)}/${String(t.workflow)}`)
      const mine = Object.values(all).filter(d => d.node === e.node)
      const open = mine.find(isOpenDelegation)
      if (open) fail('delegation-open', `${e.node} already has delegation ${open.id} (${open.child ? `child ${open.child.workflow}/${open.child.run}` : 'not bound yet'}); one child per delegate node: judge or abandon it first (agdev core delegate dispose)`)
      if (mine.length && e.predecessor !== mine.at(-1)!.id) fail('delegation-predecessor', `${e.node} delegated before (${mine.at(-1)!.id}, ${mine.at(-1)!.disposition?.kind ?? 'closed'}); a replacement names it as its predecessor (--replaces ${mine.at(-1)!.id})`)
      if (!mine.length && e.predecessor !== undefined && e.predecessor !== null) fail('delegation-predecessor', `${e.node} has no earlier delegation to replace`)
      if (n.state !== 'running') fail('state', `node "${e.node}" is ${n.state}; a delegate node dispatches while it is running (start it first)`)
      // agdev_core_redesign p12: the child's own execution profile, chosen by the dispatcher; local targets only.
      if (e.runProfile !== undefined) {
        try { validRunProfileName(e.runProfile) } catch (x) { fail('shape', `runProfile: ${(x as Error).message}`) }
        if (t.instance !== undefined) fail('delegate-target', 'a delegation to another installation carries no run profile (the peer protocol cannot represent it)')
      }
      // ch-0012 p1: the worker the child must be performed on, required by the dispatcher; this installation's only.
      if (e.worker !== undefined) {
        if (typeof e.worker !== 'string' || !NODE_PATTERN.test(e.worker)) fail('shape', `worker "${String(e.worker)}" must match ${NODE_PATTERN.source}`)
        if (t.instance !== undefined) fail('delegate-target', 'a delegation to another installation carries no required worker (the peer contract cannot scope one yet)')
      }
      const folder = `${runFolder(s)}/delegations/${id}`
      const request = evidence(e.request, `dispatching ${id}`, `${folder}/request.md`)
      const original = e.original !== undefined && e.original !== null ? evidence(e.original, `dispatching ${id}`, `${folder}/original-input.md`) : undefined
      const d: Delegation = {
        id, uid: e.uid, node: e.node, target: { project: t.project as string, workflow: t.workflow as string, workspace: t.workspace as string, ...(typeof t.instance === 'string' ? { instance: t.instance } : {}), ...(targetSourceOf(t.source)) },
        ...(typeof e.targetDigest === 'string' && /^sha256:[0-9a-f]{64}$/.test(e.targetDigest) ? { targetDigest: e.targetDigest } : {}),
        request, ...(original ? { original } : {}),
        requester: s.executor.name, onBehalfOf: optText(e.onBehalfOf, 'onBehalfOf').trim() || null, accepts: gn!.accepts === 'parent' ? 'parent' : 'person',
        dispatched: { at, by, attempt: e.attempt ?? null, seq: e.seq }, ...(e.predecessor ? { predecessor: e.predecessor } : {}),
        ...(e.runProfile !== undefined ? { runProfile: e.runProfile } : {}),
        ...(e.worker !== undefined ? { worker: e.worker } : {}),
        // cluster_teamwork p4: who delivers it — WFE directly; absent: the retired notifier and intake (recorded histories).
        ...(e.delivery === 'direct' && t.instance === undefined ? { delivery: 'direct' as const } : {}),
        child: null, transport: null, events: [], answers: [], instructions: [], disposition: null, closed: null,
      }
      s.delegations = { ...all, [id]: d }
      n.wait = { reason: `delegation ${id} to ${d.target.project}/${d.target.workflow}`, holder: `${d.target.project}/${d.target.workflow}`, on: { delegation: id } }
      move(e.node, 'waiting')
      break
    }
    case 'delegation.bind': {
      // The intake created the child from the request post (p10).
      live()
      const d = delegation(e.delegation)
      if (!isOpenDelegation(d)) fail('delegation-closed', `delegation ${d.id} is closed (${d.disposition?.kind ?? d.closed?.reason}); a child is not bound to it`)
      const c = e.child as unknown as Record<string, unknown>
      if (!isObj(c) || ![c.uid, c.workspace, c.project, c.workflow, c.run, c.created].every(v => typeof v === 'string' && v)) fail('shape', 'child is {uid, workspace, project, workflow, run, created}')
      if (c.project !== d.target.project || c.workflow !== d.target.workflow) fail('delegate-relation', `delegation ${d.id} goes to ${d.target.project}/${d.target.workflow}, not ${String(c.project)}/${String(c.workflow)}`)
      if (d.child && d.child.uid !== c.uid) fail('delegate-relation', `delegation ${d.id} is bound to ${d.child.uid}; one child per delegation`)
      const tr = e.transport as unknown as Record<string, unknown>
      const http = isObj(tr) && tr.route === 'http'
      const direct = isObj(tr) && tr.route === 'direct'
      if (direct) { if (d.delivery !== 'direct' || typeof tr.delivery !== 'string' || !tr.delivery || typeof tr.at !== 'string') fail('shape', 'a direct transport is {route: direct, delivery, at}, for a delegation WFE delivers directly') }
      else if (http ? !(typeof tr.peer === 'string' && typeof tr.message === 'string' && tr.message && typeof tr.at === 'string') : (!isObj(tr) || typeof tr.realm !== 'string' || ![tr.message, tr.stream].every(v => typeof v === 'number' && Number.isInteger(v) && v > 0) || typeof tr.topic !== 'string')) fail('shape', 'transport is {realm, message, stream, topic} or {route: http, peer, message, at}')
      if ((c.instance ?? null) !== (d.target.instance ?? null)) fail('delegate-relation', `delegation ${d.id} goes to ${d.target.instance ? `instance ${d.target.instance}` : 'this installation'}; the child is ${c.instance ? `on ${String(c.instance)}` : 'local'}`)
      d.child = { uid: c.uid as string, workspace: c.workspace as string, project: c.project as string, workflow: c.workflow as string, run: c.run as string, created: c.created as string, ...(typeof c.instance === 'string' ? { instance: c.instance } : {}), ...(typeof c.url === 'string' && c.url ? { url: c.url } : {}) }
      d.transport = direct ? { route: 'direct', delivery: tr.delivery as string, at: tr.at as string } : http ? { route: 'http', peer: tr.peer as string, message: tr.message as string, at: tr.at as string } : { realm: tr.realm as string, message: tr.message as number, stream: tr.stream as number, topic: tr.topic as string }
      break
    }
    case 'delegation.event': {
      // A fact of the child relayed (p10). Recorded while the parent lives;
      // a cancelled parent records nothing more (the child stays readable).
      live()
      const d = delegation(e.delegation)
      if (d.closed) fail('delegation-closed', `delegation ${d.id} is closed: ${d.closed.reason}`)
      const v = e.event as unknown as Record<string, unknown>
      if (!isObj(v) || !(EVENT_TYPES as readonly string[]).includes(v.type as string)) fail('shape', `event.type is one of ${EVENT_TYPES.join(', ')}`)
      const ch = v.child as Record<string, unknown>
      if (!isObj(ch) || typeof ch.seq !== 'number' || typeof ch.at !== 'string' || typeof ch.by !== 'string') fail('shape', 'event.child is {seq, at, by}: the child\'s entry it comes from')
      if (v.type !== 'answer-refused' && v.type !== 'declined' && !d.child) fail('delegation-unbound', `delegation ${d.id} has no child yet`)
      if (v.type === 'declined' && !d.target.instance) fail('shape', 'declined is told by another installation; a local delegation has no such fact')
      const ev: DelegationEvent = { ...(v as unknown as DelegationEvent), n: d.events.length + 1, at, seq: e.seq, during: ctl.attempt?.id ?? null, wakes: WAKING.has(v.type as string), text: optText(v.text, 'event.text'), takenUp: null }
      // fixes/stall p1: an item's outcome names the item; a refusal says whether a correction is required.
      const outcome = ev.type === 'applied' || (ev.type === 'answer-refused' && v.item !== undefined)
      if (outcome) {
        const m = typeof v.item === 'string' ? /^(answer|instruction|revision):([1-9][0-9]*)$/.exec(v.item) : null
        if (!m) fail('shape', 'event.item is answer:<n>, instruction:<n> or revision:<n>')
        const n = Number(m![2])
        const list = m![1] === 'answer' ? d.answers : m![1] === 'instruction' ? d.instructions : d.revisions ?? []
        if (!list.some(x => x.n === n)) fail('delegation-item', `delegation ${d.id} has no ${m![1]} ${n}`)
        if (ev.type === 'answer-refused' && typeof v.correction !== 'boolean') fail('shape', 'an item\'s refusal says whether a correction is required (correction: true|false)')
        if (ev.type === 'answer-refused' && v.code !== undefined && typeof v.code !== 'string') fail('shape', 'event.code is the child\'s cause code')
        if (ev.type === 'answer-refused') { delete ev.answer; delete ev.instruction; delete ev.revision; ev[m![1] === 'answer' ? 'answer' : m![1] === 'instruction' ? 'instruction' : 'revision'] = n }
      }
      if (ev.type === 'answered' && typeof v.question !== 'string') fail('shape', 'an answered event names the child\'s question')
      if (ev.type === 'completed' && v.manifest !== undefined) ev.manifest = manifestShape(v.manifest)
      // workflow_oriented p3: the child was handed back; the request's new run is the child from now on.
      if (ev.type === 'handed-back') {
        const c = v.next as Record<string, unknown>
        if (!isObj(c) || ![c.uid, c.workspace, c.project, c.workflow, c.run, c.created].every(x => typeof x === 'string' && x)) fail('shape', 'a handed-back event names the new child: next {uid, workspace, project, workflow, run, created}')
        ev.next = { uid: c.uid as string, workspace: c.workspace as string, project: c.project as string, workflow: c.workflow as string, run: c.run as string, created: c.created as string, ...(typeof c.instance === 'string' && c.instance ? { instance: c.instance } : {}), ...(typeof c.url === 'string' && c.url ? { url: c.url } : {}) }
        if (d.child) d.previous = [...(d.previous ?? []), d.child]
        d.child = ev.next
      }
      d.events.push(ev)
      // fixes/stall p1: a refusal wakes only while it is the correction owed — not when the question is settled, a
      // newer answer superseded it, or no correction is required.
      if (ev.type === 'answer-refused' && ev.item) {
        if (ev.correction === false) ev.wakes = false
        else if (ev.answer !== undefined) {
          const ob = questionObligations(d, relayLinks(s)).find(o => o.refused?.event === ev.n)
          if (!ob || ob.why !== 'correction-owed') ev.wakes = false
        }
      }
      // A result after the delegation was judged is kept and changes nothing.
      if (d.disposition) ev.wakes = false
      // fixes/stall p1: a quiet outcome (applied, answered elsewhere, a settled refusal) can end what the parent owed.
      if (!ev.wakes && (ev.type === 'applied' || ev.type === 'answered' || (ev.type === 'answer-refused' && ev.item))) settleDelegate(d, [])
      if (d.node in s.nodes) s.nodes[d.node].updated = at
      break
    }
    case 'delegation.take-up': {
      live()
      const d = delegation(e.delegation)
      const ns = Array.isArray(e.events) ? [...new Set(e.events)] : []
      if (!ns.length) fail('missing', 'name the events taken up')
      for (const k of ns) {
        const ev = d.events.find(x => x.n === k)
        if (!ev) fail('delegation-event', `delegation ${d.id} has no event ${String(k)}`)
        if (ev!.takenUp) fail('delegation-event', `event ${k} of ${d.id} was already taken up by ${ev!.takenUp.by} at ${ev!.takenUp.at}`)
        ev!.takenUp = { at, by, attempt: e.attempt ?? null }
      }
      // A child's review handed to the person is a notice: once told, the
      // delegate node still waits on the child (ponderer/conduct/run-086 took
      // up review-ready, its node went running, and the attempt that told the
      // person was held left-running). Other facts resume the node.
      // New entries only (`notices: 'wait'`): older take-ups replay as decided.
      // fixes/delegate_node_state (`notices: 'owed'`, new entries): the node's
      // state follows what the facts read so far ask of this run, whatever the
      // order of take-up and answer (parentMove, shared/delegation.ts).
      if (e.notices === 'owed') { settleDelegate(d, ns); break }
      const notice = e.notices === 'wait' && ns.every(k => d.events.find(x => x.n === k)!.type === 'review-ready') && !d.events.some(x => x.wakes && !x.takenUp)
      if (!notice) resumeDelegate(d)
      break
    }
    case 'delegation.answer': {
      live()
      const d = delegation(e.delegation)
      if (!isOpenDelegation(d)) fail('delegation-closed', `delegation ${d.id} is ${d.disposition?.kind ?? 'closed'}; nothing more is sent to its child`)
      if (!d.child) fail('delegation-unbound', `delegation ${d.id} has no child yet; there is no question to answer`)
      const q = typeof e.question === 'string' ? questionEvent(d, e.question) : undefined
      if (!q) fail('question-unknown', `the child of ${d.id} asked no question "${String(e.question)}" that reached this run`)
      if (d.events.some(x => x.n > q!.n && x.type === 'withdrawn' && x.question === q!.question)) fail('question-closed', `the child withdrew ${q!.question}; nothing is answered`)
      const why = because(e.because)
      if (why && why.from === s.executor.name) fail('because', `the words named are ${s.executor.name}'s own; because names a person's answer or instruction`)
      const n = d.answers.length + 1
      // fixes/stall p3: the child's bound question takes the structured decision; its authority is checked here, on
      // this run's own record (a person's answer to the linked question), or is the operator who recorded it.
      let scope: ScopeDecisionRecord | undefined
      if (q!.scope) {
        scope = delegatedScope(s, d, q!, e as unknown as Record<string, unknown>, by)
        if (d.answers.some(a => a.question === q!.question && a.scope && !d.events.some(x => x.type === 'answer-refused' && x.answer === a.n))) fail('scope-answered', `${q!.question} of ${d.id} already has a decision recorded here; one decision stands`)
      } else if (e.scope !== undefined) fail('shape', `the child's ${q!.question} is not bound to a scope proposal; it takes an answer in words`)
      d.answers.push({ n, question: q!.question!, event: q!.n, text: scope ? renderScopeAnswer(scope) : text(e.text, 'the answer'), from: scope?.decider ?? why?.from ?? by, by, at, attempt: e.attempt ?? null, seq: e.seq, ...(why ? { because: why } : {}), ...boundChild(d, e.child), ...(scope ? { scope } : {}) })
      waitOnDelegation(d)
      break
    }
    case 'delegation.instruct': {
      live()
      const d = delegation(e.delegation)
      if (!isOpenDelegation(d)) fail('delegation-closed', `delegation ${d.id} is ${d.disposition?.kind ?? 'closed'}; nothing more is sent to its child`)
      if (!d.child) fail('delegation-unbound', `delegation ${d.id} has no child yet; wait for its creation before instructing it`)
      const why = because(e.because)
      if (why && why.from === s.executor.name) fail('because', `the words named are ${s.executor.name}'s own; because names a person's answer or instruction`)
      d.instructions.push({ n: d.instructions.length + 1, text: text(e.text, 'the instruction'), from: why?.from ?? by, by, at, attempt: e.attempt ?? null, seq: e.seq, ...(why ? { because: why } : {}), ...boundChild(d, e.child) })
      waitOnDelegation(d)
      break
    }
    case 'delegation.dispose': {
      live()
      const d = delegation(e.delegation)
      if (d.disposition) fail('delegation-closed', `delegation ${d.id} was already judged ${d.disposition.kind} by ${d.disposition.by}`)
      if (d.closed) fail('delegation-closed', `delegation ${d.id} is closed: ${d.closed.reason}`)
      if (!(DISPOSITIONS as readonly string[]).includes(e.disposition)) fail('shape', `disposition is one of ${DISPOSITIONS.join(', ')}`)
      const note = text(e.note, 'what you found (the note)')
      let ev: DelegationEvent | undefined
      if (e.disposition !== 'abandoned') {
        const latest = latestResult(d)
        ev = e.event !== undefined && e.event !== null ? d.events.find(x => x.n === e.event) : latest
        if (!ev || ev.type !== 'completed') fail('delegation-result', `delegation ${d.id} has ${ev ? `no result at event ${e.event} (it is ${ev.type})` : 'no result yet'}; a result is judged once the child completed (abandoned needs none)`)
        if (latest && ev!.n !== latest.n) fail('result-superseded', `event ${ev!.n} is not ${d.id}'s latest result (event ${latest.n} is); judge the latest`)
        if (e.manifest !== undefined && e.manifest !== null && e.manifest !== (ev!.manifest?.digest ?? null)) fail('result-superseded', `result event ${ev!.n} carries manifest ${ev!.manifest?.digest ?? 'none'}, not ${String(e.manifest)}; the result you judged is not the one recorded`)
        // fix6: a result returned for correction is not judged as it was;
        // the corrected result comes back as a new event (abandoning stays open).
        const back = openRevision(d)
        if (back) fail('result-returned', `result event ${back.event} of ${d.id} was returned to the child for correction (revision ${back.n}, ${back.at}); judge the corrected result when it comes back, or abandon the delegation`)
      }
      d.disposition = { kind: e.disposition as typeof DISPOSITIONS[number], note, event: ev?.n ?? null, manifest: ev?.manifest?.digest ?? null, at, by }
      break
    }
    case 'delegation.revise': {
      // fix6: the parent returns the child's current completed result to the
      // same child, with what to add. The delegation stays open; the node
      // waits for the corrected result. WFE delivers it (or the agdev link to
      // a remote child); the child records it (correction.receive).
      live()
      const d = delegation(e.delegation)
      // p17: a follow-up after a person's requested changes reopens a
      // delegation the agent had judged satisfied, for the same child; the
      // earlier disposition is kept (`reopened`), never erased.
      if (e.followUp !== undefined && e.followUp !== null) {
        const v = review(e.followUp)
        if (v.state !== 'changes-requested') fail('review-state', `${v.id} is ${v.state}; a follow-up answers changes a person requested`)
        const covers = v.subjects.some(x => x.delegation === d.id || (d.child && x.project === d.child.project && x.workflow === d.child.workflow && x.run === d.child.run))
        if (!covers) fail('delegate-relation', `${v.id} reviewed nothing of ${d.id}'s child; its changes are not this child's to make`)
        if (d.closed) fail('delegation-closed', `delegation ${d.id} is closed: ${d.closed.reason}`)
        if (d.disposition) {
          if (d.disposition.kind !== 'satisfied') fail('delegation-closed', `delegation ${d.id} was judged ${d.disposition.kind}; a follow-up reopens only a result judged satisfied (dispatch a replacement with --replaces ${d.id})`)
          d.reopened = [...(d.reopened ?? []), { disposition: d.disposition, review: v.id, at, by, seq: e.seq }]
          d.disposition = null
          const dn = s.nodes[d.node]
          if (dn?.state === 'completed') { dn.ended = null; move(d.node, 'running') }
        }
      }
      // p18: a standing conductor hears later words about a result it
      // already accepted. The person's words (an answer or an instruction,
      // named by `because`) reopen a delegation judged satisfied for the same
      // child, as a review's requested changes do; the disposition is kept.
      // tidy p3: the agent's own finding reopens its own earlier judgement
      // (`reopen`), with what it checked (`evidence`). The person's words are
      // not borrowed for it (p2: ponderer's finding was recorded as the
      // person's go-ahead), and nothing here says anyone reviewed the result.
      const evidence = e.evidence === undefined || e.evidence === null ? undefined : text(e.evidence, 'what you checked (the evidence)')
      const ownReopen = !!e.reopen && (e.followUp === undefined || e.followUp === null)
      if (ownReopen && e.because) fail('because', 'a reopening is either your own finding (--reopen --evidence) or the person\'s words (--because), not both')
      if (d.disposition?.kind === 'satisfied' && (e.followUp === undefined || e.followUp === null)) {
        const said = because(e.because)
        if ((said && said.from !== s.executor.name) || ownReopen) {
          if (d.closed) fail('delegation-closed', `delegation ${d.id} is closed: ${d.closed.reason}`)
          if (ownReopen && !evidence) fail('evidence', `reopening your own judgement of ${d.id} names what you checked that shows the defect (--evidence)`)
          if (ownReopen && d.disposition.event !== null && d.disposition.event !== latestResult(d)?.n) fail('result-superseded', `${d.id} was judged on event ${d.disposition.event}, and event ${latestResult(d)?.n} came since; judge the latest result`)
          d.reopened = [...(d.reopened ?? []), { disposition: d.disposition, review: null, ...(said ? { because: said } : { origin: 'agent' as const, evidence }), at, by, seq: e.seq }]
          d.disposition = null
          const dn = s.nodes[d.node]
          if (dn?.state === 'completed') { dn.ended = null; move(d.node, 'running') }
        }
      } else if (ownReopen && !d.disposition) fail('state', `${d.id} is not judged; nothing to reopen (return it without --reopen)`)
      if (d.disposition) fail('delegation-closed', `delegation ${d.id} was judged ${d.disposition.kind} by ${d.disposition.by}; a closed delegation is not reopened (dispatch a replacement with --replaces ${d.id}; after a person's review asked for changes: --follow-up <rv>; a result judged satisfied that the person now wants changed: --because with their words; a result you judged satisfied and now find deficient: --reopen --evidence with what you checked)`)
      if (d.closed) fail('delegation-closed', `delegation ${d.id} is closed: ${d.closed.reason}`)
      if (!d.child) fail('delegation-unbound', `delegation ${d.id} has no child yet; there is no result to return`)
      const latest = latestResult(d)
      if (!latest) fail('delegation-result', `delegation ${d.id} has no result yet; a correction returns a completed result`)
      const ev = e.event !== undefined && e.event !== null ? d.events.find(x => x.n === e.event) : latest
      if (!ev || ev.type !== 'completed') fail('delegation-result', `delegation ${d.id} has no result at event ${String(e.event)}`)
      if (ev!.n !== latest!.n) fail('result-superseded', `event ${ev!.n} is not ${d.id}'s latest result (event ${latest!.n} is); return the latest`)
      if (e.manifest !== undefined && e.manifest !== null && e.manifest !== (ev!.manifest?.digest ?? null)) fail('result-superseded', `result event ${ev!.n} carries manifest ${ev!.manifest?.digest ?? 'none'}, not ${String(e.manifest)}; the result you assessed is not the one recorded`)
      if (!ev!.takenUp) fail('delegation-result', `result event ${ev!.n} of ${d.id} is not taken up yet; read it first (agdev core delegate take-up)`)
      const back = openRevision(d)
      if (back) fail('delegation-correcting', `result event ${back.event} of ${d.id} was already returned for correction (revision ${back.n}, ${back.at}); the corrected result has not come back yet`)
      const after = d.events.filter(x => x.n > ev!.n)
      const stop = after.find(x => x.type === 'cancelled' || x.type === 'failed')
      if (stop) fail('child-stopped', `the child ${stop.type === 'cancelled' ? 'was cancelled' : 'failed'} after this result (event ${stop.n}); a correction does not undo that`)
      const why = because(e.because)
      if (why && why.from === s.executor.name) fail('because', `the words named are ${s.executor.name}'s own; because names a person's answer or instruction`)
      // Only what a p3 operation supplies is stored (evidence, a reopening's
      // origin): a record written before p3 replays to the same state, and
      // originOf derives the origin of every correction alike.
      const r: DelegationRevision = { n: (d.revisions?.length ?? 0) + 1, event: ev!.n, manifest: ev!.manifest?.digest ?? null, childSeq: ev!.child.seq, instruction: text(e.instruction, 'what the child is asked to add (the instruction)'), reason: text(e.reason, 'why the result is returned (the reason)'), from: why?.from ?? by, by, at, attempt: e.attempt ?? null, seq: e.seq, ...(why ? { because: why } : {}),
        ...(evidence ? { evidence } : {}), ...boundChild(d, e.child) }
      d.revisions = [...(d.revisions ?? []), r]
      waitOnDelegation(d)
      break
    }
    case 'delegation.attribute': {
      // tidy p3: an explicit, later correction of whose finding a recorded
      // correction request was (p2: conduct/run-051 d1 correction 1 was
      // ponderer's own finding, recorded as relaying a go-ahead).
      // The original entry stays as it was recorded; readers show both.
      const d = delegation(e.delegation)
      const r = (d.revisions ?? []).find(x => x.n === e.revision)
      if (!r) fail('revision-unknown', `${d.id} has no correction request ${String(e.revision)}`)
      if (!['agent', 'person', 'review'].includes(String(e.origin))) fail('shape', 'origin is agent, person or review')
      const a = { origin: e.origin as 'agent' | 'person' | 'review', from: text(e.from, 'whose finding it was (from)'), reason: text(e.reason, 'the evidence for the attribution (reason)'), by, at, seq: e.seq }
      d.revisions = (d.revisions ?? []).map(x => x.n === r!.n ? { ...x, attributed: [...(x.attributed ?? []), a] } : x)
      break
    }
    case 'delegation.reroute': {
      // cluster_teamwork p5: the explicit move of a pre-P4 local delegation
      // (notifier post → intake) to WFE's direct delivery, so a later answer,
      // instruction or correction needs no Zulip. Only a bound, local
      // delegation of the old route that can still receive something; the
      // caller has checked the old route owes nothing. History is not
      // rewritten: the dispatch and transport stay as recorded. The
      // transition is over and no command records it any more; the case
      // stays so recorded entries replay (replay and new entries share it).
      live()
      const d = delegation(e.delegation)
      if (d.target.instance) fail('delegate-relation', `delegation ${d.id} goes to another installation; its route is the agdev link`)
      if (d.delivery === 'direct') fail('delegation-direct', `delegation ${d.id} is delivered directly${d.rerouted ? ` since seq ${d.rerouted.seq}` : ''}`)
      if (d.closed || (d.disposition && d.disposition.kind !== 'satisfied')) fail('delegation-closed', `delegation ${d.id} is closed (${d.disposition?.kind ?? d.closed?.reason}); nothing more is sent to its child, so it has no route to change`)
      if (!d.child) fail('delegation-unbound', `delegation ${d.id} has no child: its request belongs to the route it was posted on`)
      if (e.to !== 'direct') fail('shape', 'to is direct')
      d.delivery = 'direct'
      d.rerouted = { from: 'notifier', to: 'direct', at, by, seq: e.seq, reason: text(e.reason, 'why the route changes (reason)') }
      break
    }
    case 'correction.receive': {
      // fix6: a delegating run returned this run's completed result (the
      // intake records the delivered request). Only on a completed execution,
      // and only for the result it returns: the latest completion.
      live()
      const ent = s.input.entrustedBy
      const dl = e.delegation as unknown as Record<string, unknown> | undefined
      const rq = e.request as unknown as Record<string, unknown> | undefined
      if (rq !== undefined && rq !== null) {
        // tidy p3: the requesting run returns this run's result itself. Its
        // authority is the recorded relation, never a topic or recency.
        if (dl !== undefined && dl !== null) fail('shape', 'a correction comes from a delegation or from the requesting run, not both')
        if (!isObj(rq) || typeof rq.run !== 'string') fail('shape', 'request is {run}')
        const owner = ent?.kind === 'run' ? `${ent.project ?? s.project}/${ent.workflow}/${ent.run}` : null
        if (owner !== rq.run) fail('request-relation', `${String(rq.run)} did not request this run (${ent?.kind === 'run' ? `requested by ${owner}` : ent?.kind === 'delegation' ? 'it is a delegated child: its parent returns it with agdev core delegate revise' : 'no requesting run is recorded'}); only its requester returns its result`)
      } else {
        if (!isObj(dl) || typeof dl!.uid !== 'string' || typeof dl!.revision !== 'number' || !Number.isInteger(dl!.revision) || (dl!.revision as number) < 1) fail('shape', 'delegation is {uid, revision}')
        if (ent?.kind !== 'delegation' || ent.delegation !== dl!.uid) fail('delegate-relation', `this run was not created from delegation ${String(dl!.uid)}; its correction does not belong here`)
      }
      const base = summarize({ nodes: s.nodes, cancelled: s.cancelled, drops: s.drops }, graph)
      if (base.state !== 'completed' || openCorrections(s).length) fail('correction-state', `this run is ${openCorrections(s).length ? `already open for correction ${openCorrections(s)[0].id}` : base.state}; a correction returns a completed result`)
      // Which completion it returns is checked against the history by the
      // file layer (server/runs.ts), under the same lock.
      const res = e.result as unknown as Record<string, unknown>
      if (!isObj(res) || typeof res.seq !== 'number' || !Number.isInteger(res.seq) || res.seq < 1 || res.seq > s.seq) fail('shape', 'result is {seq}: the completing entry of the result it returns')
      const all = s.corrections ?? {}
      const id = e.correction || `c${Object.keys(all).length + 1}`
      if (!CORRECTION_ID.test(id)) fail('shape', `correction id "${id}" must match ${CORRECTION_ID.source}`)
      if (id in all) fail('correction-exists', `correction ${id} already exists`)
      const c: Correction = { id, ...(rq ? { request: { run: rq.run as string } } : { delegation: { uid: dl!.uid as string, revision: dl!.revision as number } }), result: { seq: res.seq as number }, text: text(e.text, 'the instruction'), reason: text(e.reason, 'the reason'), from: text(e.from, 'whose words they are (from)'), ...(e.evidence ? { evidence: text(e.evidence, 'the evidence') } : {}), by, at, via: e.via, during: ctl.attempt?.id ?? null, takenUp: null, addressed: null }
      if (e.source !== undefined) c.source = sourceOf(e.source)
      s.corrections = { ...all, [id]: c }
      change.correction = [null, id]
      break
    }
    case 'correction.take-up': {
      // fix6: the child's agent read the correction. With noChange it records
      // that nothing needs to change (the run completes again as it is);
      // otherwise the work it adds addresses it.
      live()
      const c = typeof e.correction === 'string' ? s.corrections?.[e.correction] : undefined
      if (!c) fail('correction-unknown', `correction "${String(e.correction)}" does not exist in this run`)
      if (c!.takenUp && !e.noChange) fail('correction-closed', `correction ${c!.id} was already taken up by ${c!.takenUp.by} at ${c!.takenUp.at}`)
      if (c!.addressed) fail('correction-closed', `correction ${c!.id} is already addressed (${c!.addressed.how} at seq ${c!.addressed.seq})`)
      const note = e.noChange ? text(e.note, 'why nothing needs to change (the note)') : optText(e.note, 'note')
      c!.takenUp = c!.takenUp ?? { at, by, attempt: e.attempt ?? null, note }
      if (e.noChange) { c!.addressed = { seq: e.seq, at, how: 'no-change' }; change.correction = [c!.id, c!.id] }
      break
    }
    case 'presentation.retain': {
      // fix6: the person asked for the page to stay available after its
      // review. Recorded with whose words and who stops it later; nothing
      // starts, stops or keeps a process.
      live()
      const p = s.presentations?.[e.presentation]
      if (!p) fail('presentation-unknown', `presentation "${String(e.presentation)}" does not exist in this run`)
      const why = because(e.because)
      s.presentations = { ...s.presentations, [p!.id]: { ...p!, retained: { at, by, note: text(e.note, 'what the person asked for (the note)'), owner: text(e.owner, 'who stops it later (the owner)'), ...(why ? { because: why } : {}) } } }
      break
    }
    case 'review.prepare': {
      // p17: the run's agent hands its completed work to a person's review.
      // The subjects were resolved and checked by the file layer (frozen by
      // presentation revision); here, the node, the one open round per node
      // and the shape. The node waits on the person; no process does.
      live()
      const n = node(e.node)
      const gn = graph.nodes[e.node]
      if (gn?.type !== 'review') fail('state', `node "${e.node}" is ${gn?.type ?? 'unknown'}; a human review is prepared on a review node`)
      if (n.disposition?.outcome === 'skipped') fail('review-skipped', `${e.node} was skipped by WFE at seq ${n.disposition.seq} (${n.disposition.condition}: ${n.disposition.reason}); no round is opened on it. A decision the person must make is recorded with agdev core run reserve (and a new review node or a question)`)
      const all = s.reviews ?? {}
      const id = `rv${Object.keys(all).length + 1}`
      if (e.review !== id) fail('shape', `the next review round is ${id}, not ${String(e.review)}`)
      if (typeof e.uid !== 'string' || !e.uid.endsWith(`/${id}`) || !e.uid.startsWith(`${s.createdAs ?? s.project}/${s.workflow}/${s.run}#`)) fail('shape', `the review uid is <this run's uid>/${id}`)
      const open = Object.values(all).find(r => r.node === e.node && r.state !== 'changes-requested' && r.state !== 'cancelled')
      if (open) fail('review-open', `${e.node} already has review round ${open.id} (${open.state}); a new round is a new review node`)
      if (n.state === 'pending') {
        const ex = summarize(s, graph)
        if (!ex.ready.includes(e.node)) fail('state', `${e.node} is not ready: ${(predecessors(graph).get(e.node) ?? []).filter(p => s.nodes[p]?.state !== 'completed').join(', ')} not completed yet; the review comes after the work it reviews`)
        n.started = at
        if (!s.started) s.started = at
      } else if (n.state !== 'running') fail('state', `node "${e.node}" is ${n.state}; a review is prepared on a ready or running review node`)
      if (!Array.isArray(e.subjects) || !e.subjects.length) fail('review-subjects', 'a review names at least one presentation for the person to look at (the file layer resolves --subject)')
      const subjects: ReviewSubject[] = e.subjects!.map((x, i) => {
        const o = x as unknown as Record<string, unknown>
        if (!isObj(o) || ![o.workspace, o.project, o.workflow, o.run, o.creation, o.presentation, o.title].every(v => typeof v === 'string' && v)) return fail('shape', `subject ${i + 1} is {workspace, project, workflow, run, creation, presentation, revision, title}`)
        if (typeof o.revision !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(o.revision)) fail('shape', `subject ${i + 1}: revision is the presentation's manifest digest`)
        if (!PRESENTATION_ID.test(o.presentation as string)) fail('shape', `subject ${i + 1}: presentation "${String(o.presentation)}" is not a presentation id`)
        return { ...(x as Omit<ReviewSubject, 'n'>), n: i + 1 }
      })
      const keys = subjects.map(x => `${x.project}/${x.workflow}/${x.run}/${x.presentation}`)
      if (new Set(keys).size !== keys.length) fail('review-subjects', 'a presentation is named twice')
      let previous: string | null = null
      if (e.previous !== undefined && e.previous !== null) {
        const p = all[e.previous]
        if (!p) fail('review-unknown', `review round "${String(e.previous)}" does not exist in this run`)
        if (p!.state !== 'changes-requested') fail('review-state', `${p!.id} is ${p!.state}; a round follows one whose changes were requested`)
        previous = p!.id
      } else {
        // The latest round whose requested changes no later round answers yet.
        const answered = new Set(Object.values(all).map(r => r.previous))
        previous = Object.values(all).filter(r => r.state === 'changes-requested' && !answered.has(r.id)).at(-1)?.id ?? null
      }
      // ensure_notification p1: the service resolves the person after establishing the assignment (server/reviews.ts);
      // the fallback stays for older callers.
      const reviewer = optText(e.reviewer, 'reviewer').trim() || s.input.author || s.input.onBehalfOf || null
      let assignment: WaitAssignment | undefined
      if (e.assignment !== undefined && e.assignment !== null) { try { assignment = validWaitAssignment(e.assignment) } catch (x) { fail('shape', (x as Error).message) } }
      const r: ReviewRound = {
        id, uid: e.uid, node: e.node, previous,
        prepared: { at, by, attempt: e.attempt ?? null, seq: e.seq }, summary: text(e.summary, 'the review summary (what was done and what to check)'),
        responsible: s.executor.name, reviewer, ...(assignment ? { assignment } : {}), subjects, state: 'awaiting', starts: [], serving: [], decision: null, cleanup: null, continuation: null,
      }
      if (e.drafts !== undefined) {
        if (!Array.isArray(e.drafts) || e.drafts.some(d => !isObj(d) || typeof d.path !== 'string' || typeof d.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(d.sha256.replace(/^sha256:/, '')) || typeof d.bytes !== 'number')) fail('shape', 'drafts are {path, sha256, bytes}, checked by the file layer')
        r.drafts = e.drafts.map(d => ({ path: d.path, sha256: d.sha256.replace(/^sha256:/, ''), bytes: d.bytes, ...(typeof d.id === 'string' && d.id ? { id: d.id } : {}), ...(d.kind === 'workflow' || d.kind === 'fragment' ? { kind: d.kind } : {}) }))
      }
      if (e.trial !== undefined && e.trial !== null) {
        if (typeof e.trial !== 'string' || !/^[a-z0-9][a-z0-9_.-]*$/.test(e.trial)) fail('shape', 'trial is a project id')
        r.trial = e.trial as string
      }
      s.reviews = { ...all, [id]: r }
      n.wait = { reason: `human review ${id}`, holder: reviewer ?? 'the person', on: { review: id } }
      move(e.node, 'waiting')
      change.review = [id, null, 'awaiting']
      break
    }
    case 'review.reassign': {
      // ensure_notification p1: correct the addressee of a round that is still open (a reserved human review that was
      // addressed to an agent's name). Not a decision: the round, its subjects and its history stay; the node keeps
      // waiting on the same round. Guarded by the state and record sequence the corrector read.
      const r = review(e.review)
      if (!['awaiting', 'start-failed'].includes(r.state)) fail('review-state', `${r.id} is ${r.state}; only a round nobody has started (awaiting, start-failed) is reassigned`)
      if (e.expectState !== undefined && e.expectState !== r.state) fail('review-changed', `${r.id} is ${r.state} now, not ${String(e.expectState)}: read it again`)
      if (e.expectSeq !== undefined && e.expectSeq !== e.seq - 1) fail('review-changed', `the run is at seq ${e.seq - 1} now, not ${String(e.expectSeq)}: read it again`)
      const to = text(e.to, 'to (the person the round is for)')
      if (to === r.reviewer) fail('review-same', `${r.id} is already addressed to ${to}`)
      const evidence = Array.isArray(e.evidence) ? e.evidence.filter((x): x is string => typeof x === 'string').map(x => x.slice(0, 600)).slice(0, 20) : []
      let assignment: WaitAssignment | undefined
      if (e.assignment !== undefined && e.assignment !== null) { try { assignment = validWaitAssignment(e.assignment) } catch (x) { fail('shape', (x as Error).message) } }
      r.reassigned = [...(r.reassigned ?? []), { from: r.reviewer, to, because: text(e.because, 'because (why the round is the person\'s)'), evidence, at, by, seq: e.seq }]
      r.reviewer = to
      if (assignment) r.assignment = assignment
      const n = s.nodes[r.node]
      if (n?.wait && 'review' in n.wait.on && n.wait.on.review === r.id) n.wait = { ...n.wait, holder: to }
      change.review = [r.id, r.state, r.state]
      break
    }
    case 'review.start': {
      // The person's Start review: a durable request; the host starts the
      // subjects and records what it found (review.serve). Not proof that
      // anyone looked at anything.
      live()
      const r = review(e.review)
      if (r.state === 'starting') fail('review-starting', `${r.id} is starting already (start ${r.starts.at(-1)!.n}); its result is recorded when the host finishes`)
      if (!['awaiting', 'start-failed', 'reviewing'].includes(r.state)) fail('review-state', `${r.id} is ${r.state}; only an undecided round is started`)
      const before = r.state
      // fixes/stall p7: the display PC and lifetime the person's Start review authorized for its native subjects.
      const nat = e.native === undefined ? undefined : (isObj(e.native) && typeof e.native.worker === 'string' && /^[a-z0-9][a-z0-9_.-]*$/i.test(e.native.worker) && typeof e.native.hours === 'number' && e.native.hours > 0 && e.native.hours <= 24 ? { worker: e.native.worker, hours: e.native.hours } : fail('shape', 'native is {worker, hours (0–24]}'))
      r.starts.push({ n: r.starts.length + 1, at, by, via: e.via, seq: e.seq, ...(nat ? { native: nat } : {}) })
      r.state = 'starting'
      change.review = [r.id, before, 'starting']
      break
    }
    case 'review.serve': {
      // What the host found for one start request: every subject available,
      // or which ones are not. A subject that did not start is never
      // dropped from the round.
      live()
      const r = review(e.review)
      if (r.state !== 'starting') fail('review-state', `${r.id} is ${r.state}, not starting`)
      if (e.start !== r.starts.at(-1)!.n) fail('review-stale', `start ${String(e.start)} is not ${r.id}'s latest start (${r.starts.at(-1)!.n})`)
      if (!Array.isArray(e.subjects)) fail('shape', 'subjects lists what the host found for each subject')
      const found = new Map<number, SubjectServing>()
      for (const x of e.subjects) {
        if (!isObj(x) || !r.subjects.some(y => y.n === x.subject) || !['available', 'failed'].includes(x.status as string)) fail('shape', 'each served subject is {subject, status: available|failed, instance, mode, detail}')
        if (x.status === 'available' && (typeof x.instance !== 'string' || !/^pi-[0-9a-z-]{4,64}$/.test(x.instance) || !['started', 'reused'].includes(x.mode as string))) fail('shape', `subject ${x.subject}: an available subject names its instance and whether the review started or reused it`)
        found.set(x.subject, { subject: x.subject, start: e.start, status: x.status, instance: x.instance ?? null, mode: x.status === 'available' ? x.mode : null, detail: optText(x.detail, 'detail'), at })
      }
      const missing = r.subjects.filter(y => !found.has(y.n))
      if (missing.length) fail('review-subjects', `the host's result names no outcome for subject ${missing.map(y => y.n).join(', ')}; every subject is accounted for`)
      r.serving = r.subjects.map(y => found.get(y.n)!)
      r.state = r.serving.every(x => x.status === 'available') ? 'reviewing' : 'start-failed'
      change.review = [r.id, 'starting', r.state]
      break
    }
    case 'review.decide': {
      // The person's decision on the round, bound to its frozen subjects.
      // An agent's own assessment is never recorded as it: from an attempt
      // (or another run's), only with the person's own words (`because`).
      live()
      const r = review(e.review)
      if (r.decision) fail('review-closed', `${r.id} was already decided (${r.decision.outcome === 'approved' ? 'approved' : 'changes requested'} by ${r.decision.by} at ${r.decision.at}); a later round is reviewed on its own`)
      if (r.state === 'cancelled') fail('review-closed', `${r.id} was cancelled with the run`)
      if (!(REVIEW_OUTCOMES as readonly string[]).includes(e.outcome)) fail('shape', `outcome is ${REVIEW_OUTCOMES.join(' or ')}`)
      const why = because(e.because)
      if ((e.attempt || e.operator) && !why) fail('review-agent', `an agent's own review is not the person's: ${r.id} is decided by the person (Start review, then Approve or Request changes), or relayed with their words (--because answer:<q> or instruction:<i>)`)
      if (why && why.from === s.executor.name) fail('because', `the words named are ${s.executor.name}'s own; because names a person's answer or instruction`)
      if (e.revisions !== undefined && e.revisions !== null) {
        if (!Array.isArray(e.revisions) || e.revisions.length !== r.subjects.length || e.revisions.some((v, i) => v !== r.subjects[i].revision)) fail('review-superseded', `the decision was made about other material than ${r.id} presents (${r.subjects.map(x => `${x.presentation} ${x.revision.slice(7, 19)}`).join(', ')}); reload the review`)
      }
      const feedback = optText(e.feedback, 'feedback').trim()
      const before = r.state
      // The person's approval relayed with their words (agdev_philosophy p7
      // ex2): they saw the presented work and said so in the conversation
      // instead of starting the review, so it is recorded without a Start
      // review. Their own approval in the review still needs every subject
      // served (`reviewing`).
      const relayedApproval = !!why && (r.state === 'awaiting' || r.state === 'start-failed')
      if (e.outcome === 'approved') {
        if (r.state !== 'reviewing' && !relayedApproval) fail('review-unavailable', r.state === 'start-failed' ? `${r.id} cannot be approved: ${r.serving.filter(x => x.status !== 'available').map(x => `subject ${x.subject} (${r.subjects[x.subject - 1].presentation}) did not start: ${x.detail}`).join('; ')}. Start the review again, or request changes` : `${r.id} is ${r.state}; it is approved once every subject is available (Start review)`)
      } else if (!feedback) fail('missing', 'requested changes need the feedback (what to change)')
      const relayed = why && (e.attempt || e.operator) ? { by, because: why } : undefined
      r.decision = { outcome: e.outcome as 'approved' | 'changes', by: relayed ? why!.from : by, at, via: e.via, seq: e.seq, feedback, subjects: r.subjects.map(x => ({ n: x.n, revision: x.revision })), ...(e.synthetic ? { synthetic: true } : {}), ...(relayed ? { relayed } : {}) }
      const n = s.nodes[r.node]
      const started = startedInstances(r)
      if (e.outcome === 'approved') {
        r.state = 'approved'
        r.cleanup = { state: 'pending', owner: 'WFE (review cleanup)', results: [], attempts: 0 }
        if (n?.state === 'waiting') n.wait = { reason: `cleanup of human review ${r.id} (approved by ${r.decision.by})`, holder: 'WFE (review cleanup)', on: { review: r.id } }
      } else {
        r.state = 'changes-requested'
        r.cleanup = started.length ? { state: 'handed', owner: r.responsible, results: [], attempts: 0 } : null
        r.continuation = { takenUp: null, addressed: null, during: ctl.attempt?.id ?? null }
        if (n && (n.state === 'waiting' || n.state === 'running')) {
          n.wait = null; n.ended = at
          n.outcome = { text: `Changes requested by ${r.decision.by} in ${r.id}: ${feedback}`, artifacts: [] }
          move(r.node, 'completed')
        }
      }
      change.review = [r.id, before, r.state]
      break
    }
    case 'run.look-over': {
      // expo p2: a fact of its own. It changes no node, wakes nothing and
      // queues nothing; never written into reviews or decisions. The route
      // (server/lookOver.ts) says who: the installation's person, or an
      // agent relaying the person's words from its own run.
      if (s.cancelled) fail('run-cancelled', 'the run is cancelled; it is not looked over')
      if (s.execution.state !== 'completed') fail('run-not-completed', `the run is ${s.execution.state}; only a completed run is looked over`)
      if (e.attempt || e.operator) fail('look-over-agent', 'a look-over is the person\'s: recorded through agdev core run look-over or POST api/look-over, never as an attempt\'s report')
      const o = e.occasion as unknown
      if (!isObj(o) || typeof o.label !== 'string' || !o.label.trim() || o.label.length > 200) fail('shape', 'occasion is {label: 1–200 characters, ref?}')
      const occ = o as { label: string; ref?: unknown }
      if (occ.ref !== undefined && (typeof occ.ref !== 'string' || occ.ref.length > 500)) fail('shape', 'occasion.ref is a URL or a run, at most 500 characters')
      if (e.service !== undefined && (typeof e.service !== 'string' || !e.service.trim())) fail('shape', 'service names the page or service that recorded it')
      const rl = e.relayed
      if (rl !== undefined && (!isObj(rl) || typeof rl.by !== 'string' || typeof rl.run !== 'string' || !isObj(rl.because) || typeof (rl.because as Because).from !== 'string')) fail('shape', 'relayed is {by, run, because: {kind, …, from}}')
      if (rl && by !== rl.because.from) fail('because', `a relayed look-over is recorded as the person whose words it relays (${rl.because.from}), not as ${by}`)
      const entry: LookedOver = { by, at, seq: e.seq, occasion: { label: occ.label.trim(), ...(typeof occ.ref === 'string' && occ.ref ? { ref: occ.ref } : {}) }, via: e.via, ...(e.service ? { service: e.service.trim() } : {}), ...(e.receipt ? { receipt: e.receipt } : {}), ...(rl ? { relayed: rl } : {}) }
      s.lookedOver = [...(s.lookedOver ?? []), entry]
      break
    }
    case 'review.cleanup': {
      // What WFE's cleanup did with the instances the review started:
      // stopped (verified), kept for another active review or on request,
      // left to its own run, or a stop that failed (retried; never asks the
      // person again). Recorded after a cancellation too.
      const r = review(e.review)
      if (!r.cleanup) fail('review-state', `${r.id} has no cleanup to record (${r.state})`)
      if (!Array.isArray(e.results)) fail('shape', 'results lists what cleanup did with each instance')
      const results: CleanupResult[] = e.results.map((x, i) => {
        if (!isObj(x) || !r.subjects.some(y => y.n === x.subject) || !['stopped', 'stop-failed', 'kept', 'left'].includes(x.status as string)) return fail('shape', `result ${i + 1} is {subject, instance, status: stopped|stop-failed|kept|left, detail}`)
        const owner = optText(x.owner, 'owner')
        return { subject: x.subject, instance: x.instance ?? null, status: x.status, detail: optText(x.detail, 'detail'), at, ...(owner ? { owner } : {}) }
      })
      const before = r.state
      const cl = r.cleanup!
      cl.results = [...cl.results, ...results]
      cl.attempts++
      const failed = results.some(x => x.status === 'stop-failed')
      const outstanding = startedInstances(r).filter(x => !cl.results.some(c => c.instance === x.instance && c.status === 'left'))
      cl.state = failed || outstanding.length ? (cl.state === 'handed' ? 'handed' : 'failed') : 'done'
      if (r.state === 'approved' && cl.state === 'done') {
        r.state = 'complete'
        const n = s.nodes[r.node]
        if (n?.state === 'waiting' && n.wait && 'review' in n.wait.on && n.wait.on.review === r.id) {
          n.wait = null; n.ended = at
          n.outcome = { text: `Approved by ${r.decision!.by}${r.decision!.synthetic ? ' (synthetic check actor)' : ''} in ${r.id}${r.decision!.feedback ? `: ${r.decision!.feedback}` : ''}; review cleanup verified`, artifacts: [] }
          move(r.node, 'completed')
          // p17 ex1 (entries that say so): the successors this made ready
          // are the executor's to continue; an attempt open now is not
          // blamed for them at its end.
          if (e.release === true) {
            const next = new Set(graph.edges.filter(x => x.from === r.node).map(x => x.to))
            r.release = { seq: e.seq, at, during: ctl.attempt?.id ?? null, unlocked: readiness(s.nodes, graph, s.drops).ready.filter(id => next.has(id)), continued: null }
          }
        }
      }
      change.review = [r.id, before, r.state]
      break
    }
    case 'review.condition': {
      // situation_aware_workflow p1 (docs/cycles.md): WFE evaluated a review node's machine condition once, when the
      // node became reachable. Skipped: the node completes with the reason and evidence, so its successors are
      // runnable; no human decision exists and no authority is granted. Required: the ordinary round follows.
      live()
      const n = node(e.node)
      if (graph.nodes[e.node]?.type !== 'review') fail('state', `node "${e.node}" is ${graph.nodes[e.node]?.type ?? 'unknown'}; a condition is evaluated on a review node`)
      if (n.disposition) fail('disposition-recorded', `${e.node}'s condition was evaluated at seq ${n.disposition.seq ?? '?'}: ${n.disposition.outcome}`)
      if (e.outcome !== 'required' && e.outcome !== 'skipped') fail('shape', 'outcome is required or skipped')
      if (!Array.isArray(e.evidence) || e.evidence.some(x => typeof x !== 'string')) fail('shape', 'evidence is a list of lines')
      const d: Disposition = { outcome: e.outcome, condition: text(e.condition, 'the condition'), reason: text(e.reason, 'the reason'), evidence: [...e.evidence], basis: text(e.basis, 'the basis'), at, seq: e.seq }
      if (e.outcome === 'skipped') {
        if (n.state !== 'pending' || !readiness(s.nodes, graph, s.drops).ready.includes(e.node)) fail('state', `${e.node} is ${n.state}; WFE skips a review node only when it has just become ready`)
        if (Object.values(s.reviews ?? {}).some(r => r.node === e.node)) fail('review-open', `${e.node} has a review round; it is not skipped`)
        n.started = at; n.ended = at
        n.outcome = { text: `Skipped: ${d.reason}. Condition ${d.condition}; basis: ${d.basis}. Evidence: ${d.evidence.join(' | ')}. No human decision was made and none is implied.`, artifacts: [] }
        if (!s.started) s.started = at
        move(e.node, 'completed')
      }
      n.disposition = d
      break
    }
    case 'delivery.require': {
      // situation_aware_workflow p3 (docs/cycles.md *Review obligation*): WFE recorded that what this one-off run
      // delivers is the person's to review, once, with its basis and source. It stays when the review node goes.
      if (by !== 'wfe') fail('shape', 'a review obligation is recorded by WFE itself')
      if (s.input.cycle) fail('state', 'a cycle run\'s review follows its policy (review.condition), not an obligation')
      const all = s.obligations ?? {}
      const id = `o${Object.keys(all).length + 1}`
      if (e.obligation !== id) fail('shape', `the next obligation is ${id}, not ${String(e.obligation)}`)
      if (!['workflow', 'planning', 'request'].includes(e.basis)) fail('shape', 'basis is workflow, planning or request')
      const ob: ReviewObligation = { id, kind: 'person-review', subject: 'delivered-results', reviewer: e.reviewer ?? null, basis: e.basis, source: { ...e.source }, reason: text(e.reason, 'the reason'), at, by, seq: e.seq }
      s.obligations = { ...all, [id]: ob }
      break
    }
    case 'cycle.reserve': {
      // situation_aware_workflow p1: a cycle run reached a point reserved for the person (a named milestone or a
      // decision/operation only the person makes). Recorded once per point; the routine review then stays required.
      live()
      // ensure_notification p1: also one-off work, where the clause is the person's own words asking to be consulted.
      const c = s.input.cycle
      if (!c && (e.point !== undefined && e.point !== null)) fail('cycle-none', 'this run has no cycle context (one-off work): reserve with --kind and --clause (the person\'s own words), not a policy point')
      const all = s.reserved ?? {}
      const id = `r${Object.keys(all).length + 1}`
      if (e.reserve !== id) fail('shape', `the next reserved point is ${id}, not ${String(e.reserve)}`)
      let kind = e.kind, clause = e.clause
      if (e.point !== undefined && e.point !== null) {
        const p = c?.policy.points?.find(x => x.id === e.point)
        if (!p) fail('point-unknown', `the cycle's policy (${c!.manifest}) names no point "${String(e.point)}"; its points: ${(c!.policy.points ?? []).map(x => x.id).join(', ') || 'none'} (or give --clause with the manifest's words)`)
        if (Object.values(all).some(x => x.point === e.point)) fail('reserve-exists', `point ${e.point} is already recorded on this run`)
        kind = kind ?? p!.kind; clause = clause ?? p!.clause
      }
      if (kind !== 'milestone' && kind !== 'reserved') fail('shape', 'kind is milestone or reserved')
      if (e.node !== undefined && e.node !== null) node(e.node)
      const rp: ReservedPoint = { id, point: e.point ?? null, kind: kind!, clause: text(clause, 'the clause (the manifest\'s words that reserve it)'), needs: text(e.needs, 'what needs the person\'s judgment'), node: e.node ?? null, question: e.question ?? null, at, by, seq: e.seq }
      s.reserved = { ...all, [id]: rp }
      break
    }
    case 'review.take-up': {
      // The responsible agent read the requested changes. With noChange it
      // records why nothing changes; otherwise the work it adds addresses them.
      live()
      const r = review(e.review)
      if (r.state !== 'changes-requested' || !r.continuation) fail('review-state', `${r.id} is ${r.state}; only requested changes are taken up`)
      if (r.continuation!.takenUp && !e.noChange) fail('review-closed', `the changes requested in ${r.id} were already taken up by ${r.continuation!.takenUp.by} at ${r.continuation!.takenUp.at}`)
      if (r.continuation!.addressed) fail('review-closed', `the changes requested in ${r.id} are already addressed (${r.continuation!.addressed.how} at seq ${r.continuation!.addressed.seq})`)
      const note = e.noChange ? text(e.note, 'why nothing changes (the note)') : optText(e.note, 'note')
      r.continuation!.takenUp = r.continuation!.takenUp ?? { at, by, attempt: e.attempt ?? null, note }
      if (e.noChange) { r.continuation!.addressed = { seq: e.seq, at, how: 'no-change' }; change.review = [r.id, r.state, r.state] }
      break
    }
    default:
      fail('op-unknown', `unknown operation "${(e as { op: string }).op}"`)
  }

  // The plan step completes on agreement to the plan.md it completes with: a
  function review(id: unknown): ReviewRound {
    if (typeof id !== 'string' || !REVIEW_ID.test(id) || !s.reviews?.[id]) fail('review-unknown', `review round "${String(id)}" does not exist in this run`)
    return s.reviews![id as string]
  }
  function delegation(id: unknown): Delegation {
    if (typeof id !== 'string' || !DELEGATION_ID.test(id) || !s.delegations?.[id]) fail('delegation-unknown', `delegation "${String(id)}" does not exist in this run`)
    return s.delegations![id as string]
  }
  // The delegate node resumes when its agent takes up a fact of the child,
  // and waits again once it sent the child an answer or an instruction.
  function resumeDelegate(d: Delegation) {
    const n = s.nodes[d.node]
    if (n?.state === 'waiting' && n.wait && 'delegation' in n.wait.on && n.wait.on.delegation === d.id) { n.wait = null; move(d.node, 'running') }
  }
  // fixes/delegate_node_state: running while the parent owes a move on the
  // delegation, waiting on the child otherwise. A stop read earlier keeps the
  // node as its agent left it (deciding, or waiting for the child's holder);
  // facts not taken up yet are the next take-up's to settle.
  function settleDelegate(d: Delegation, taken: number[]) {
    const owed = parentMove(d, relayLinks(s))
    if (owed && (owed.owes !== 'stop' || taken.includes(owed.event))) resumeDelegate(d)
    else if (!owed && isOpenDelegation(d) && !pendingEvents(d).length) waitOnDelegation(d)
  }
  // fixes/stall p1: an item names the child it was recorded for (new entries carry it); never another child's.
  function boundChild(d: Delegation, child: unknown): { child?: string } {
    if (child === undefined || child === null) return {}
    if (typeof child !== 'string' || child !== d.child?.uid) fail('delegate-relation', `the item was meant for child ${String(child)}; delegation ${d.id}'s child is ${d.child?.uid ?? 'none'}`)
    return { child: child as string }
  }
  function waitOnDelegation(d: Delegation) {
    const n = s.nodes[d.node]
    if (n?.state !== 'running') return
    n.wait = { reason: `delegation ${d.id} to ${d.target.project}/${d.target.workflow}`, holder: `${d.target.project}/${d.target.workflow}`, on: { delegation: d.id } }
    move(d.node, 'waiting')
  }

  // What a cancellation or a hand-back closes (run.cancel, run.hand-back).
  function closeAll(reason: string) {
    // ch-0012 p3: a cancellation retires the open transfer; its late effects are refused.
    const tc = activeTransfer(s)
    if (tc) { const from = tc.phase; tc.phase = 'cancelled'; tc.closed = { seq: e.seq, at, by, reason: `run cancelled: ${reason}` }; change.transfer = [tc.id, from, 'cancelled'] }
    // Open delegations close with the parent (p10); their children are
    // not cancelled by this — that is an explicit act of its own.
    // Undecided and approved review rounds close with it (p17); what their
    // reviews started is WFE's to stop (review.cleanup after the cancellation).
    for (const r of Object.values(s.reviews ?? {})) {
      if (r.state === 'complete' || r.state === 'cancelled') continue
      const handed = r.state === 'changes-requested'
      if (!handed) { r.cancelled = { at, by, reason }; r.state = 'cancelled' }
      if (startedInstances(r).length && (!r.cleanup || r.cleanup.state !== 'done')) r.cleanup = { state: 'pending', owner: 'WFE (cancellation cleanup)', results: r.cleanup?.results ?? [], attempts: r.cleanup?.attempts ?? 0 }
      else if (!handed) r.cleanup = r.cleanup ?? null
    }
    for (const d of Object.values(s.delegations ?? {})) if (isOpenDelegation(d)) d.closed = { at, by, reason: `the parent run was cancelled: ${reason}; the child ${d.child ? `${d.child.workflow}/${d.child.run} in ${d.child.project}` : '(not created yet)'} is left as it is` }
    for (const [id, n] of Object.entries(s.nodes)) {
      if (n.state === 'pending' || n.state === 'running' || n.state === 'waiting') {
        n.cancellation = { reason: `run cancelled: ${reason}`, at, by }
        n.wait = null; n.ended = at
        move(id, 'cancelled')
      }
    }
  }
  function resumeFrom(q: Question) {
    if (!q.node) return
    const n = s.nodes[q.node]
    if (n.state === 'waiting' && n.wait && 'question' in n.wait.on && n.wait.on.question === q.id) {
      n.wait = null
      move(q.node, 'running')
    }
  }

  // fix6: a correction is addressed once the run has work again after it
  // arrived — an adjustment that adds work, a completed node started again.
  if (e.op !== 'correction.receive') {
    const open = openCorrections(s)
    if (open.length && summarize({ nodes: s.nodes, cancelled: s.cancelled, drops: s.drops }, graph).state !== 'completed') {
      for (const c of open) c.addressed = { seq: e.seq, at, how: 'work' }
      change.correction = [open[0].id, open[0].id]
    }
  }
  // p17: requested changes are addressed once the run has work again after
  // them — an adjustment that adds work, a completed node started again,
  // work recorded as done, the same child asked again — or a new round.
  if (e.op !== 'review.decide') {
    const owed = openContinuations(s)
    const added = (e.op === 'run.adjust' || e.op === 'run.record-done') && !!s.definition.revisions?.at(-1)?.diff.added.some(x => !x.startsWith('_'))
    const reopened = e.op === 'node.start' && change.nodes?.[(e as { node: string }).node]?.[0] === 'completed'
    if (owed.length && (added || reopened || e.op === 'delegation.revise' || e.op === 'review.prepare')) {
      for (const r of owed) r.continuation!.addressed = { seq: e.seq, at, how: 'work' }
      if (!change.review) change.review = [owed[0].id, owed[0].state, owed[0].state]
    }
  }
  const before = prev.execution.state
  s.execution = summarize(s, graph)
  if (s.execution.state !== before) {
    change.execution = [before, s.execution.state]
    s.ended = TERMINAL.includes(s.execution.state) ? at : null
  }
  if ((ctl.hold?.kind ?? null) !== holdBefore) change.hold = [holdBefore, ctl.hold?.kind ?? null]
  return { state: s, change }
}

// Replays a whole history. Throws RunError naming the entry that fails.
export function replay(history: unknown[], graph: RunGraph): { state: RunState; changes: Change[] } {
  let state: RunState | null = null
  // The graph in force: the original until an adjustment, then the one it carries (p7).
  let g = graph
  const changes: Change[] = []
  // An adjustment made at a node's completion is followed by that
  // completion (p8/ex2), so no record shows work changed in mid-node.
  let owed: { node: string; seq: number } | null = null
  history.forEach((raw, i) => {
    if (!isObj(raw)) fail('shape', `history entry ${i + 1} is not an object`)
    const e = raw as HistoryEntry
    if (e.seq !== i + 1) fail('sequence', `history entry ${i + 1} has seq ${String(e.seq)}; expected ${i + 1}`)
    if (!(OPS as readonly string[]).includes(e.op)) fail('op-unknown', `history ${e.seq}: unknown operation "${String(e.op)}"`)
    if (owed && !(e.op === 'node.complete' && (e as { node?: string }).node === owed.node)) fail('completion-owed', `history ${e.seq} (${e.op}): the adjustment at ${owed.seq} was made at the completion of ${owed.node}, so the next entry completes ${owed.node}`)
    owed = e.op === 'run.adjust' && typeof (e as { completing?: unknown }).completing === 'string' ? { node: (e as { completing: string }).completing, seq: e.seq } : null
    try {
      const r = apply(state, e, g)
      state = r.state
      changes.push(r.change)
      if (e.op === 'run.adjust' || e.op === 'run.record-done') g = graphOfState(r.state) ?? g
    } catch (err) {
      if (err instanceof RunError) throw new RunError(err.code, `history ${e.seq} (${e.op}): ${err.message}`)
      throw new RunError('shape', `history ${e.seq} (${e.op}): ${(err as Error).message}`)
    }
  })
  if (!state) fail('empty', 'the history is empty')
  if (owed) fail('completion-owed', `the adjustment at ${(owed as { seq: number }).seq} was made at the completion of ${(owed as { node: string }).node}, which is not recorded`)
  return { state: state!, changes }
}

// The graph a run follows now: its latest revision's, or the one it was
// created with (p7). Undefined for records without a frozen graph.
export function graphOfState(s: { definition: DefinitionRef }): RunGraph | undefined {
  const eff = effectiveOf(s)
  return eff ? { nodes: eff.nodes, edges: eff.edges, ...(eff.groups ? { groups: eff.groups } : {}) } : undefined
}

export function stateOf(record: RunRecord): RunState {
  const { history: _, ...state } = record
  return state
}

// Reads a parsed run.json against its graph: the history must replay and the
// stored state and per-entry changes must equal the replay.
export function checkRecord(raw: unknown, graph: RunGraph): { ok: true; record: RunRecord } | { ok: false; code: string; message: string } {
  try {
    if (!isObj(raw)) fail('shape', 'run.json must be an object')
    const r = raw as Record<string, unknown>
    if (r.schema !== RUN_SCHEMA) fail('schema', `schema is "${String(r.schema)}"; expected ${RUN_SCHEMA}`)
    if (!Array.isArray(r.history)) fail('shape', 'history must be a list')
    const { state, changes } = replay(r.history as unknown[], graph)
    const record = raw as unknown as RunRecord
    if (canonicalJson(stateOf(record)) !== canonicalJson(state)) {
      const keys = new Set([...Object.keys(state), ...Object.keys(stateOf(record))])
      const differ = [...keys].filter(k => canonicalJson((state as unknown as Record<string, unknown>)[k] ?? null) !== canonicalJson((stateOf(record) as unknown as Record<string, unknown>)[k] ?? null))
      fail('inconsistent', `the stored state differs from its history in: ${differ.join(', ')}`)
    }
    record.history.forEach((e, i) => {
      if (canonicalJson(e.change ?? null) !== canonicalJson(changes[i])) fail('inconsistent', `history ${e.seq}: the recorded change differs from what the operation does`)
    })
    return { ok: true, record }
  } catch (e) {
    if (e instanceof RunError) return { ok: false, code: e.code, message: e.message }
    return { ok: false, code: 'shape', message: (e as Error).message }
  }
}

// Appends one operation: the next record, written by the caller in one
// atomic replacement. `expectSeq` refuses an operation based on an outdated view.
export function operate(record: RunRecord | null, input: OpInput & EntryMeta, ctx: { at: string; by: string; via: string; graph: RunGraph; expectSeq?: number }): RunRecord {
  if (input.receipt !== undefined && (typeof input.receipt !== 'string' || !/^[A-Za-z0-9:._/#-]{1,200}$/.test(input.receipt))) fail('shape', 'a receipt is 1–200 characters of A-Z a-z 0-9 : . _ / # -')
  const dup = input.receipt ? record?.history.find(h => h.receipt === input.receipt) : undefined
  if (dup) {
    if (dup.op !== input.op) fail('receipt-reused', `receipt ${input.receipt} already recorded ${dup.op} at seq ${dup.seq}`)
    return record! // a retransmission: already recorded, nothing changes
  }
  for (const k of ['attempt', 'receipt', 'operator'] as const) if (input[k] === undefined || input[k] === null) delete input[k]
  if (input.operator !== undefined && (!isObj(input.operator) || typeof input.operator.run !== 'string' || typeof input.operator.attempt !== 'string')) fail('shape', 'operator is {run, attempt}: the other run whose executing attempt records this')
  const seq = (record?.seq ?? 0) + 1
  if (ctx.expectSeq !== undefined && ctx.expectSeq !== (record?.seq ?? 0)) {
    fail('outdated', `the run changed since it was read (now at ${record?.seq ?? 0}, expected ${ctx.expectSeq}); reload and retry`)
  }
  const entry = { ...input, ...(record?.drops ? {} : { drops: 'cancelled' as const }), seq, at: ctx.at, by: ctx.by, via: ctx.via } as HistoryEntry
  // general_workflow p3: a new start or completion follows the graph's order.
  if (record) orderCheck(record, ctx.graph, input as { op: string; node?: string }, `${record.workflow}/${record.run}`)
  // workflow_oriented p3: the choice of workflow, where it is open.
  if (record) choiceCheck(record, ctx.graph, input as { op: string; node?: string }, `${record.workflow}/${record.run}`)
  const { state, change } = apply(record ? stateOf(record) : null, entry, ctx.graph)
  entry.change = change
  return { ...state, history: [...(record?.history ?? []), entry] }
}

export const runKey = (r: RunRef) => `${r.workflow}/${r.run}`

// ---- what the control state means to a reader -------------------------------------

// The run's situation as the views state it. `executing` means an attempt is
// open in the record; whether its process is alive is said separately by
// the execution host. Waits are told apart by whose move they are
// (project_migration p8 ex1): a person's answer, a child run's work, an
// external result — and `due` when the record owes the executor the next
// move (an answer or a child's fact not taken up, an instruction not read,
// work left ready). Short words and reasons: shared/status.ts.
// p18: `awaiting-input` — a standing conductor resting, open for the
// conversation's next event (no slot, no polling turn); `suspended` — one
// resting while nothing unsolicited comes to it (facilitation ended).
export type Situation = 'executing' | 'stopping' | 'awaiting-person' | 'awaiting-review' | 'awaiting-delegation' | 'awaiting-external' | 'due' | 'stopped' | 'interrupted' | 'unknown' | 'completed' | 'cancelled' | 'handed-back' | 'not-started' | 'idle' | 'awaiting-input' | 'suspended' | 'transferring'
export function situation(s: Pick<RunState, 'control' | 'execution' | 'cancelled'> & Partial<Pick<RunState, 'questions' | 'delegations' | 'instructions' | 'corrections' | 'reviews' | 'standing' | 'transfers'>>): Situation {
  if (s.cancelled) return s.execution.state === 'handed-back' ? 'handed-back' : 'cancelled'
  if (s.control.attempt) return s.control.stop ? 'stopping' : 'executing'
  // failure_farming p2: a hold handed to a person is theirs to act on.
  if (s.control.hold) return s.control.hold.handoff ? 'awaiting-person' : s.control.hold.kind
  if (s.execution.state === 'completed') return 'completed'
  if (s.execution.state === 'idle') return dueReason(s) ? 'due' : s.standing?.state === 'open' ? 'awaiting-input' : 'suspended'
  if (s.execution.state === 'not-started') return 'not-started'
  // ch-0012 p3: a transfer between its intent and its assignment: WFE, a worker or coordination holds the move.
  const t = activeTransfer(s)
  if (t && t.phase !== 'assigned' && t.phase !== 'launched') return 'transferring'
  if (dueReason(s)) return 'due'
  const on = s.execution.waiting.map(w => w.on)
  if (on.some(o => 'question' in o)) return 'awaiting-person'
  // p17: a human review the person (or WFE's cleanup) holds; never the executor's.
  if (on.some(o => 'review' in o)) return 'awaiting-review'
  if (on.some(o => 'delegation' in o)) return 'awaiting-delegation'
  if (on.length) return 'awaiting-external'
  return 'idle'
}

// ---- continuation (fixes/chat_stall p1, docs/runs.md *Continuation*) ----------

// What the record holds that the executor has not taken up, in the order a
// continuation takes it. The only place that knows the kinds of input: the
// scheduler (ExecStore.continue), the status (dueReason) and the observation
// read this list. `receipt` is the job's receipt without its workspace
// (`answer:<run>/q1/0`; receiptOf adds it); `work` entries have none — a
// reading of work an attempt left, not scheduled (recovery's). `word`: one
// of a standing conductor's words (standingWords), which wake it at rest.
// `node` (doer p2): under scope node, the node the next attempt is begun for (rules 2 and 3), scheduled.
export type OwedKind = 'answer' | 'delegation' | 'instruction' | 'correction' | 'review' | 'release' | 'start' | 'work' | 'node' | 'process' | 'transfer'
export interface OwedInput { kind: OwedKind; id: string; reason: string; since: string | null; receipt: string | null; word?: boolean }
type OwedSource = Pick<RunState, 'execution'> & Partial<Pick<RunState, 'questions' | 'delegations' | 'instructions' | 'corrections' | 'reviews' | 'standing' | 'control' | 'workflow' | 'run' | 'updated' | 'created' | 'definition' | 'seq' | 'processes' | 'nodes' | 'cancelled' | 'transfers'>> & { history?: { seq: number; op: string; change?: Change }[] }
// `resume`: the person's explicit resume, which also continues a conductor
// that stands suspended for its words. `attempt`: as standingWords.
export function owedInputs(s: OwedSource, o: { resume?: boolean; attempt?: string } = {}): OwedInput[] {
  const out: OwedInput[] = []
  const run = s.workflow && s.run ? `${s.workflow}/${s.run}` : '?'
  // ch-0012 p3: an open transfer comes first. Until it is assigned nothing is scheduled (the inputs stay in the
  // record); once assigned, one continuation is owed on the destination, by a receipt of the transfer and of its
  // launches so far (a launch that ended before take-up is retried only after an authorized recovery lifts the hold).
  const tr = s.cancelled ? null : activeTransfer(s)
  if (tr && tr.phase !== 'assigned' && tr.phase !== 'launched') return out
  if (tr && tr.phase === 'assigned') out.push({ kind: 'transfer', id: tr.id, reason: `transfer ${tr.id}: ${tr.node} continues on ${tr.to} (${tr.reason})`, since: tr.assignment?.at ?? null, receipt: `transfer:${run}/${tr.id}@${tr.launches.length}` })
  const st = s.standing
  // p18: a closed room continues nothing; a suspended one only what its conductor asked for itself.
  const closed = !!st && !!standingHold({ standing: st })
  const wordsOpen = !!st && (st.state === 'open' || (st.state === 'suspended' && !!o.resume))
  const words = st ? standingWords({ standing: st, instructions: s.instructions, execution: s.execution, questions: s.questions }, { attempt: o.attempt }) : []
  const completed = s.execution.state === 'completed'
  // Answers: to a question a node waits on (any run), or no node waits on
  // (a standing conductor's word; on other runs owed until taken up).
  const waited = new Set(s.execution.waiting.flatMap(w => 'question' in w.on ? [w.on.question] : []))
  for (const q of Object.values(s.questions ?? {})) {
    if (questionState(q) !== 'answered') continue
    if (q.handBack) continue // workflow_oriented p3: the service acts on it (server/handBack.ts), not the run's agent
    const k = q.answers.length - 1
    if (waited.has(q.id) || !st) {
      if (closed) continue
      out.push({ kind: 'answer', id: q.id, reason: `answer to ${q.id} arrived`, since: q.answers[k].at, receipt: `answer:${run}/${q.id}/${k}` })
      continue
    }
    if (!wordsOpen) continue
    const mine = words.filter(w => w.question === q.id)
    if (!mine.length) continue
    const last = mine.at(-1)!
    out.push({ kind: 'answer', id: q.id, reason: `answer to ${q.id} arrived`, since: last.at, receipt: `answer:${run}/${q.id}/${last.answer}`, word: true })
  }
  for (const d of Object.values(s.delegations ?? {})) {
    const e = isOpenDelegation(d) && !closed ? pendingEvents(d).find(x => !heldFact(s, d.id, x.n)) : undefined
    if (e) out.push({ kind: 'delegation', id: `${d.id}#${e.n}`, reason: `${e.type === 'completed' ? 'result' : e.type} from ${d.target.project} ${d.target.workflow} arrived`, since: e.at, receipt: `delegation:${run}/${d.id}/${e.n}` })
  }
  // A standing run owes only the words no attempt was briefed with (p18).
  const ins = st ? (wordsOpen ? words.filter(w => w.kind === 'instruction').map(w => s.instructions![w.id]) : []) : Object.values(s.instructions ?? {}).filter(i => !i.ack)
  if (!completed) for (const i of ins) out.push({ kind: 'instruction', id: i.id, reason: `instruction ${i.id} arrived`, since: i.at, receipt: `instruction:${run}/${i.id}`, ...(st ? { word: true } : {}) })
  // fixes/stall p5: a durable process's result, recorded and not taken up, while its node still waits on it.
  if (!s.cancelled) for (const p of Object.values(s.processes ?? {})) {
    if (!p.result || p.takenUp) continue
    const w = s.nodes?.[p.node]?.wait
    if (s.nodes && !(s.nodes[p.node]?.state === 'waiting' && w && 'external' in w.on && w.on.external === processWaitRef(p.id))) continue
    out.push({ kind: 'process', id: p.id, reason: `managed process ${p.id} (${p.name}) ended: ${p.result.work}`, since: p.result.at, receipt: `process:${run}/${p.id}` })
  }
  for (const c of openCorrections(s)) out.push({ kind: 'correction', id: c.id, reason: `correction ${c.id} from ${c.from} arrived`, since: c.at, receipt: `correction:${run}/${c.id}` })
  for (const v of openContinuations(s)) out.push({ kind: 'review', id: v.id, reason: `changes requested in review ${v.id} by ${v.decision?.by ?? 'the person'}`, since: v.decision?.at ?? null, receipt: `review:${run}/${v.id}` })
  const and = (xs: string[]) => xs.length <= 2 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`
  if (!completed) for (const v of openReleases(s)) {
    const ready = v.release!.unlocked.filter(n => s.execution.ready.includes(n))
    out.push({ kind: 'release', id: v.id, reason: `${and(ready)} ready after ${v.decision?.by ?? 'the person'} approved review ${v.id}`, since: v.decision?.at ?? null, receipt: `review-approved:${v.uid}@${v.release!.seq}` })
  }
  if (s.execution.state === 'not-started' && s.control && s.control.attempts === 0) out.push({ kind: 'start', id: run, reason: 'not started', since: s.created ?? null, receipt: `start:${run}` })
  // doer p2: under scope node the next node is scheduled, one job per node becoming ready (or resumed).
  const scopedGraph = s.definition && scopedRun(s) ? graphOfState(s as { definition: DefinitionRef }) : undefined
  // A completed run still owes its final report its own attempt (run-009: completion counts optional
  // documentation as done, so _final-report was never begun).
  const finalReady = scopedGraph && completed ? runGraphOrder(scopedGraph).find(id => scopedGraph.nodes[id]?.step?.kind === 'final-report' && s.execution.ready.includes(id) && !s.history?.some(h => h.op === 'attempt.begin' && (h as { node?: string }).node === id)) : undefined
  const next = scopedGraph && !completed ? scopedNext(s, scopedGraph) : finalReady ? { node: finalReady, running: false } : null
  if (next) out.push({ kind: 'node', id: next.node, reason: next.running ? `${next.node} recorded as running` : `${next.node} ready`, since: s.updated ?? null, receipt: `node:${run}/${next.node}@${madeReadySeq(s.history, scopedGraph!, next.node, s.seq ?? 0)}` })
  else if (scopedGraph) { if (s.execution.examples?.length && !s.execution.waiting.length) out.push({ kind: 'work', id: s.execution.examples.join(','), reason: `${and(s.execution.examples)} not specialized`, since: s.updated ?? null, receipt: null }) }
  else if (s.execution.ready.length && !s.execution.waiting.length) out.push({ kind: 'work', id: s.execution.ready.join(','), reason: `${and(s.execution.ready)} ready`, since: s.updated ?? null, receipt: null })
  else if (s.execution.active.length) out.push({ kind: 'work', id: s.execution.active.join(','), reason: `${and(s.execution.active)} recorded as running`, since: s.updated ?? null, receipt: null })
  else if (s.execution.examples?.length && !s.execution.waiting.length) out.push({ kind: 'work', id: s.execution.examples.join(','), reason: `${and(s.execution.examples)} not specialized`, since: s.updated ?? null, receipt: null })
  return out
}
// A job's receipt for an owed input in workspace `ws`.
export const receiptOf = (ws: string, x: Pick<OwedInput, 'receipt'>) => x.receipt ? x.receipt.replace(':', `:${ws}/`) : null

// Why the executor owes the run its next move, from the record alone; null
// when the next move is someone else's (or nobody's): the first owed input.
// A run not started is said by its own situation, not here.
export function dueReason(s: OwedSource): string | null {
  return owedInputs(s).find(x => x.kind !== 'start')?.reason ?? null
}

// ---- coordination events (p4 selection) ----------------------------------

// What a coordinator announces, selected from committed history entries:
// the facts a person or another agent needs to know what happened, what is
// uncertain and who acts next — not every record. Each event has a stable
// id `<project>/<workflow>/<run>#<seq>:<type>` (one entry may give more than
// one type) and points at the record for details (`agdev core run events`; until
// cluster_teamwork p5 also what the Zulip notifier delivered).
//
// `critical` events (questions, failures, holds, the completed execution, a
// decision, a cancellation) are always sent on their own; routine ones may
// be combined with adjacent routine ones.
export type NotableType = 'started' | 'question' | 'answered' | 'reported' | 'node-completed' | 'failed' | 'held' | 'resumed' | 'completed' | 'decided' | 'cancelled'
  | 'instructed' | 'acknowledged' // p6: an additional instruction received, and taken up
  | 'presented' | 'cleanup-failed' // p7: a presentation became available for review; its shutdown could not be verified
  | 'adjusted' // p7: the run's future work was adjusted (a new revision)
  | 'integrated' // p9: the accepted result reached the project's shared branches
  | 'delegated' | 'delegation' // p10: a delegate node's dispatch; a child's result, failure or cancellation relayed
  | 'corrected' // fix6: the delegating run returned this run's completed result for correction
  | 'review-ready' | 'reviewed' | 'review-cleanup-failed' // p17: a human review prepared; the person's decision; its cleanup failed
export interface NotableEvent {
  id: string
  seq: number
  type: NotableType
  at: string
  by: string
  critical: boolean
  node?: string // the authored node concerned (a report's node, not the step)
  step?: string // the documentation step, when it is one
  question?: string
  holder?: string // who holds the next move
  text: string // the event's own words: a question, an outcome, a reason
  document?: string // project-relative document the event refers to
  hold?: HoldKind
  heldBy?: string // held: who stopped it (p9), and the person's words they acted on
  because?: Because
  decision?: 'accepted' | 'rejected'
  subject?: string[] // the deliverables a result-confirmation question presents (p6)
  confirmation?: { question: string; from: string } // a decision from the person's confirmation (p6)
  instructions?: string[] // instructed / acknowledged (p6)
  correction?: string // corrected (fix6)
  review?: string // review-ready / reviewed / review-cleanup-failed (p17)
  outcome?: string // reviewed: approved | changes
  response?: string // acknowledged: incorporate | clarify | new-run
  confirms?: boolean // a question from the result-confirmation node
  presentation?: string // presented / cleanup-failed, and a question about a presentation (p7)
  title?: string // the presentation's title
  revision?: string // adjusted: the revision now in force
  adjusted?: { added: string[]; removed: string[] } // adjusted: authored work added and removed
  delegation?: string // delegated / delegation: the delegation id (p10)
  delegationEvent?: string // delegation: the relayed fact's type
}
// The hold an entry recorded, as the reducer worded it at that point (the
// state keeps only the current hold): replayed from the frozen graph.
function holdAt(r: RunRecord, seq: number): Control['hold'] {
  const lastHold = [...r.history].reverse().find(h => h.change.hold?.[1])
  if (lastHold?.seq === seq && r.control.hold) return r.control.hold
  const eff = r.definition.effective
  if (!eff) return null
  try { return replay(r.history.slice(0, seq), { nodes: eff.nodes, edges: eff.edges }).state.control.hold } catch { return null }
}

export function notableEvents(r: RunRecord, sinceSeq = 0): NotableEvent[] {
  const out: NotableEvent[] = []
  const eff = r.definition.effective
  // Node completions are news when no report step tells of them (p8/ex2:
  // the reports setting, not the policy's name).
  const reporting = !!eff && docStepsOf(eff).reports
  const stepAt = (id: string) => anyRevisionNode(r, id)?.step
  // p17: with human review nodes, the final report is the end of the agent's
  // work, not of the run: the run completes when its review does.
  const reviewing = [...(r.definition.revisions ?? []).map(x => x.effective), ...(eff ? [eff] : [])].some(g => Object.values(g.nodes).some(n => n.type === 'review'))
  let started = false
  for (const e of r.history) {
    const d = e as unknown as Record<string, string>
    if (e.op === 'attempt.begin' && !started) started = true
    else if (e.op === 'attempt.begin') { /* a later launch is not news; holds and resumptions are */ }
    if (e.seq <= sinceSeq) continue
    const push = (type: NotableType, critical: boolean, text: string, extra: Partial<NotableEvent> = {}) =>
      out.push({ id: `${r.project}/${r.workflow}/${r.run}#${e.seq}:${type}`, seq: e.seq, type, at: e.at, by: e.by, critical, text, ...extra })
    const step = typeof d.node === 'string' ? stepAt(d.node) : undefined
    if (e.op === 'attempt.begin' && r.history.find(h => h.op === 'attempt.begin')!.seq === e.seq) push('started', false, d.reason ?? '')
    else if (e.op === 'question.ask') {
      const q = r.questions[d.question]
      push('question', true, d.text, { question: d.question, holder: d.to, node: step ? undefined : d.node, step: step ? d.node : undefined, document: q?.document?.path, ...(q?.subject ? { subject: q.presentation ? [] : q.subject.map(x => x.path), confirms: true } : {}), ...(q?.presentation ? { presentation: q.presentation.id } : {}) })
    } else if (e.op === 'question.answer') push('answered', false, `answer to ${d.question} recorded`, { question: d.question, holder: r.executor.name })
    else if (e.op === 'node.complete' && step?.kind === 'report') push('reported', false, d.outcome, { node: step.for ?? undefined, step: d.node, document: (e as unknown as { document?: DocumentEvidence }).document?.path })
    else if (e.op === 'node.complete' && step?.kind === 'final-report' && reviewing && e.change.execution?.[1] !== 'completed') push('reported', false, d.outcome, { step: d.node, document: (e as unknown as { document?: DocumentEvidence }).document?.path })
    else if (e.op === 'node.complete' && step?.kind === 'final-report') push('completed', true, d.outcome, { step: d.node, document: (e as unknown as { document?: DocumentEvidence }).document?.path })
    // The node whose completion completes the execution is told once, as
    // the completion.
    else if (e.op === 'node.complete' && !step && !reporting && e.change.execution?.[1] !== 'completed') push('node-completed', false, d.outcome, { node: d.node })
    else if (e.op === 'node.fail') push('failed', true, d.reason, { node: step ? step.for ?? undefined : d.node, step: step ? d.node : undefined })
    // The hold's reason is derived by the reducer (an exit with work left
    // running is an interruption); the latest hold carries it in the state.
    if (e.change.hold?.[1]) {
      const h = holdAt(r, e.seq)
      push('held', true, h?.reason || d.detail || d.reason || e.change.hold[1], { hold: e.change.hold[1], ...(h?.kind === 'stopped' ? { heldBy: h.by, ...(h.because ? { because: h.because } : {}) } : {}) })
    }
    if (e.op === 'run.resume') push('resumed', false, d.reason)
    // observer p3: continued by a recovering agent, said as such.
    if ((e.op as string) === 'run.recover') push('resumed', false, `continued by recovery (${e.by}, incident ${String(d.incident)}): ${String(d.reason)}`)
    if ((e.op as string) === 'run.handoff') push('held', true, `handed to ${String(d.to)} by ${e.by}: ${String(d.needs)}${d.then ? ` — then: ${String(d.then)}` : ''}`)
    // p18: a standing conductor completes only when its room closes while it rests.
    if (e.change.execution?.[1] === 'completed' && !(step?.kind === 'final-report')) push('completed', true, e.op === 'standing.close' ? `conversation ${r.standing?.conversation ?? ''} closed while the conductor rested: finalized until it reopens (${d.reason})` : d.outcome ?? 'every node completed', e.op === 'node.complete' && !step ? { node: d.node } : {})
    if (e.op === 'run.decide') {
      const dec = r.decisions.find(x => x.at === e.at && x.by === e.by && x.decision === d.decision)
      push('decided', true, dec?.evidence ?? d.evidence ?? '', { decision: d.decision as 'accepted' | 'rejected', ...(dec?.confirmation ? { confirmation: { question: dec.confirmation.question, from: dec.confirmation.from }, subject: dec.confirmation.presentation ? [] : dec.confirmation.subject.map(x => x.path), ...(dec.confirmation.presentation ? { presentation: dec.confirmation.presentation.id } : {}) } : {}) })
    }
    if (e.op === 'instruction.receive') push('instructed', false, d.text, { instructions: [e.change.instruction?.[1] ?? ''], holder: r.executor.name })
    if (e.op === 'instruction.ack') push('acknowledged', false, d.note, { instructions: (e as unknown as { instructions: string[] }).instructions, response: d.response })
    // fix6: a correction the delegating run returned the result with.
    if (e.op === 'correction.receive') push('corrected', true, `${d.reason}\n\n${d.text}`, { correction: e.change.correction?.[1] ?? '', holder: r.executor.name })
    if (e.op === 'run.cancel') push('cancelled', true, d.reason)
    if (e.op === 'review.prepare') {
      const v = r.reviews?.[d.review]
      push('review-ready', true, d.summary, { review: d.review, node: d.node, holder: v?.reviewer ?? 'the person', title: v?.subjects.map(x => x.title).join(' / ') })
    }
    if (e.op === 'review.decide' && e.change.review) {
      const v = r.reviews?.[d.review]
      push('reviewed', true, v?.decision?.feedback ?? d.feedback ?? '', { review: d.review, outcome: d.outcome, holder: d.outcome === 'changes' ? r.executor.name : 'WFE (review cleanup)', node: v?.node })
    }
    if (e.op === 'review.cleanup' && (e as unknown as { results: { status: string }[] }).results.some(x => x.status === 'stop-failed')) push('review-cleanup-failed', true, (e as unknown as { results: { status: string; detail: string }[] }).results.filter(x => x.status === 'stop-failed').map(x => x.detail).join('; '), { review: d.review })
    if (e.op === 'run.integrate') push('integrated', false, (d.repositories as unknown as IntegrationRecord['repositories']).filter(x => x.method !== 'already').map(x => `${x.path === '.' ? 'project root' : x.path} → ${x.target} (${x.method}, ${x.result.slice(0, 10)})`).join('; ') + (d.definitions ? `\n${definitionLine(d.definitions as unknown as DefinitionCheck)}` : ''))
    if (e.op === 'run.record-done') push('adjusted', false, `recorded afterwards as done: ${d.node} — ${d.reason}`, { revision: d.revision, node: d.node, adjusted: { added: [d.node], removed: [] } })
    if (e.op === 'run.adjust') {
      const diff = (e as unknown as { diff?: AdjustDiff }).diff ?? r.definition.revisions?.find(x => x.revision === d.revision)?.diff
      push('adjusted', false, d.reason, { revision: d.revision, ...(diff ? { adjusted: { added: diff.added.filter(x => !x.startsWith('_')), removed: diff.removed.filter(x => !x.startsWith('_')) } } : {}) })
    }
    if (e.op === 'delegation.dispatch') {
      const dl = r.delegations?.[d.delegation]
      push('delegated', false, '', { node: d.node, delegation: d.delegation, holder: dl ? `${dl.target.project}/${dl.target.workflow}` : '' })
    }
    if (e.op === 'delegation.event') {
      const ev = (e as unknown as { event: { type: string; text?: string } }).event
      const dl = r.delegations?.[d.delegation]
      if (dl && ['completed', 'failed', 'cancelled'].includes(ev.type)) push('delegation', false, ev.text ?? '', { node: dl.node, delegation: dl.id, delegationEvent: ev.type, holder: `${dl.target.project}/${dl.target.workflow}` })
    }
    if (e.op === 'presentation.observe' && (d.status === 'available' || d.status === 'stop-failed')) {
      const p = r.presentations?.[d.presentation]
      const extra = { presentation: d.presentation, title: p?.title ?? d.presentation, node: p?.node }
      if (d.status === 'available') push('presented', true, d.detail ?? '', extra)
      else push('cleanup-failed', true, d.detail ?? '', extra)
    }
  }
  return out
}
