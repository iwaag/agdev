// Delegation (p10, docs/delegation.md): one run entrusting work to a run of
// another managed workflow. The relationship lives in the parent's run.json
// (`delegations.<d>`, reduced by shared/run.ts); this module holds its shape,
// the state a reader derives from it, and which facts of a child's history
// are relayed to the parent. Pure: no files, no stores, no clocks.
import type { Because, DocumentEvidence, RunRecord } from './run.ts'
import { canonicalJson, sha256Plain } from './canonical.ts'
import type { ScopeBinding, ScopeDecisionRecord } from './scopeChoice.ts'

export const DELEGATION_ID = /^d[0-9]{1,4}$/
export const DISPOSITIONS = ['satisfied', 'rejected', 'abandoned'] as const
export type DispositionKind = typeof DISPOSITIONS[number]

// Where a dispatch goes: identities, and the workspace resolved for it.
// `source` (improve_wfrun p1): the target's published revision the parent
// dispatched to; the intake creates the child from that root commit.
// `instance` (improve_multinodes p1, docs/peers.md): the target runs on
// another installation; `workspace` is then `peer:<instance>`, never a
// workspace of this host.
export interface DelegationTarget { project: string; workflow: string; workspace: string; instance?: string; source?: DelegationTargetSource }
export interface DelegationTargetSource { kind: 'published'; repository: string; branch: string; commit: string; definitions: { path: string; repository: string; commit: string } | null }
// The child once it was created and bound (directly by WFE; on records from
// before cluster_teamwork p4, by the Zulip intake from the request post).
// A remote child (improve_multinodes p1): `instance` and its run view `url`
// as the other installation reported them; its record is that host's.
export interface ChildRef { uid: string; workspace: string; project: string; workflow: string; run: string; created: string; instance?: string; url?: string }
// The Zulip request post the retired intake bound the child from (a
// reference, not an identity): recorded histories carry it; nothing makes it now.
export interface ZulipTransportRef { realm: string; message: number; stream: number; topic: string }
// cluster_teamwork p2: the acceptance arrived over HTTP from `peer`.
export interface HttpTransportRef { route: 'http'; peer: string; message: string; at: string }
// cluster_teamwork p4: WFE created the child directly (its delivery receipt).
export interface DirectTransportRef { route: 'direct'; delivery: string; at: string }
export type TransportRef = ZulipTransportRef | HttpTransportRef | DirectTransportRef

// Facts of the child relayed to the parent. `wakes`: the parent's agent is
// owed a look (a continuation is queued, and an attempt that ends without
// taking it up is interrupted); the others are recorded for the record.
// `correcting` (fix6): the child received a correction the parent returned
// its result with, and is open for it again (no wake: the next completion is
// what the parent waits for).
// `declined` (improve_multinodes p1): another installation refused the
// request explicitly; no child exists. Not a transport failure.
// `review-ready` / `reviewed` (particlelives/freework/run-016): the child
// handed its result to the person's human review, and the person decided it.
// The parent is woken by the first, to tell the person where the review is
// (ponderer/conduct/run-086 waited on "the child's result" while the round
// sat unseen in the conversation); it never reviews or decides it itself.
// `needs-person` (failure_farming p2): the child's hold was handed to a person (`run.handoff`):
// who, what they must do and what to run afterwards. It wakes the parent.
// `handed-back` (workflow_oriented p3): the requester answered *there* to the child's hand-back
// question; the child ended and the request was made again in the workflow it named. The
// delegation's child is that new run from this event on (`next`; the earlier one in `previous`).
// fixes/stall p1: `applied` — WFE applied the parent's item to the bound child (its seq): a quiet fact; `answered` —
// the child's question was answered or closed there by someone else (the Catalog page, the person), not by an item
// of this delegation: the parent's obligation for it ends and no item of its own is credited.
export const EVENT_TYPES = ['question', 'withdrawn', 'answer-refused', 'completed', 'failed', 'held', 'resumed', 'decided', 'integrated', 'cancelled', 'correcting', 'declined', 'review-ready', 'reviewed', 'handed-back', 'needs-person', 'applied', 'answered'] as const
export type DelegationEventType = typeof EVENT_TYPES[number]
export const WAKING: ReadonlySet<string> = new Set(['question', 'answer-refused', 'completed', 'failed', 'cancelled', 'declined', 'review-ready', 'handed-back', 'needs-person'])

// What the parent receives with a completed child: its outcome, its final
// report and artifacts by hash (and the published commit holding them, when
// one does), its latest decision and its branch. `digest` names the
// manifest a disposition judged.
export interface ManifestFile { path: string; sha256: string; bytes: number; commit: string | null }
export interface ResultManifest {
  digest: string // sha256:<hex> of the canonical manifest without it
  child: string // uid
  execution: string
  outcome: string
  report: ManifestFile | null
  artifacts: ManifestFile[]
  decision: { decision: string; by: string; at: string } | null
  branch: string | null
  // improve_multinodes p1: a result from another installation — where its
  // work is (repository, commit), whether that commit is published there,
  // and the run's view. Distinct from integration and from this run's
  // acceptance of it.
  remote?: RemoteResult
}
// general_workflow p3: `shared` — the shared workflow the child run was made from (its
// revision and the catalog commit it read: on a child, the parent's), from its record.
export interface RemoteResult { instance: string; run: string; url: string | null; repository: string | null; commit: string | null; published: boolean | null; integrated: boolean; outputs?: RemoteOutput[]; shared?: { id: string; revision: number; catalog: string; source?: { kind: 'cluster'; repository: string; branch: string; commit: string } } }
// cluster_teamwork p2: an output the remote run published to a share, as its
// record had it when the result was sent (a recorded run output): the share
// reference, the output manifest's digest (sha256 of its canonical body, the
// same digest `.wfe-output.json` in the folder carries), its size, and who
// produced it — the instance, project, workflow and creation-qualified run.
// Part of the result's digest. A later correction is a new result with its
// own list; an earlier publication is never rewritten.
export interface RemoteOutput { id: string; ref: string; manifest: string; count: number; bytes: number; title: string; candidate: string; at: string; producer: { instance: string; project: string; workflow: string; run: string } }
export const isRemote = (d: Pick<Delegation, 'target'>) => !!d.target.instance

export interface DelegationEvent {
  n: number
  type: DelegationEventType
  at: string // when the parent recorded it
  seq: number // the parent's history entry
  during: string | null // the parent attempt open when it was recorded
  child: { seq: number; at: string; by: string } // the child's entry it comes from (seq 0: not from the child's history)
  wakes: boolean
  text: string
  question?: string
  to?: string
  confirms?: boolean // asked from the child's result-confirmation node
  plan?: boolean // asked from the child's plan step, or about its revised plan
  document?: DocumentEvidence // the child's plan.md (or proposal) the question asks about, by hash
  subject?: DocumentEvidence[] // what a result confirmation presents, by hash
  presentation?: { id: string; revision: string }
  scope?: ScopeBinding // fixes/stall p3: the child's question is bound to this scope proposal
  answer?: number // answer-refused: the parent's answer that was not applied
  revision?: number // answer-refused: the parent's correction request that was not applied; correcting: the one received (fix6)
  // fixes/stall p1 (applied, answer-refused): the parent's item (`answer:<n>`, `instruction:<n>`, `revision:<n>`), the
  // bound child's UID, and for a refusal the child's cause code and whether a correction is still required. An
  // `answer-refused` without `item` was recorded before p1 and keeps its meaning then (a notice).
  item?: string
  instruction?: number // answer-refused: the parent's instruction that was not applied (never matched to an answer)
  code?: string
  correction?: boolean
  childUid?: string
  hold?: string
  decision?: string // decided: the child's decision; reviewed: the person's outcome (approve | changes)
  review?: { id: string; node: string; reviewer: string; subjects: string[] } // review-ready, reviewed
  manifest?: ResultManifest
  next?: ChildRef // handed-back: the run the request was made again in
  // ensure_notification p4: the child's own request of the person this event relays (question:, review:, handoff:<child
  // uid>…), as the child's installation names it; on a remote child it is that installation's native ID. A parent
  // relays it and never opens a second request (docs/person-requests.md *Across installations*)
  request?: string
  takenUp: { at: string; by: string; attempt: string | null } | null
}
// What the parent's agent sent. `from` is whose words they are: the agent's
// own, or the person's it relays (`because`).
// `child` (fixes/stall p1, new entries): the child the item was recorded for; never delivered to another one.
export interface DelegationAnswer { n: number; question: string; event: number; text: string; from: string; by: string; at: string; attempt: string | null; seq: number; because?: Because; child?: string; scope?: ScopeDecisionRecord }
export interface DelegationInstruction { n: number; text: string; from: string; by: string; at: string; attempt: string | null; seq: number; because?: Because; child?: string }
export interface Disposition { kind: DispositionKind; note: string; event: number | null; manifest: string | null; at: string; by: string }
// A completed result the parent returned to the same child for correction
// (fix6, `agdev core delegate revise`): the result it returns (event and manifest
// digest), why, and what the child is asked to add. The child adds and
// performs the missing work itself; its next completion is a new result.
// tidy p3: `origin` is whose finding the correction is — the recording
// agent's own (`agent`, with what it checked in `evidence`), the person's
// words it relays (`person`, `because`), or a human review's requested
// changes (`review`). Records before p3 have none: read with originOf.
// `attributed`: later, explicit corrections of who the finding was (the
// original `from` stays as recorded).
export type CorrectionOrigin = 'agent' | 'person' | 'review'
export interface Attribution { origin: CorrectionOrigin; from: string; reason: string; by: string; at: string; seq: number }
export interface DelegationRevision { n: number; event: number; manifest: string | null; childSeq: number; instruction: string; reason: string; from: string; by: string; at: string; attempt: string | null; seq: number; because?: Because; origin?: CorrectionOrigin; evidence?: string; followUp?: string; attributed?: Attribution[]; child?: string }

export interface Delegation {
  id: string
  uid: string // <parent uid>/<id>
  node: string
  target: DelegationTarget
  targetDigest?: string // the target definition's digest the dispatch saw; the child freezes its own
  request: DocumentEvidence // delegations/<id>/request.md
  original?: DocumentEvidence // delegations/<id>/original-input.md
  requester: string
  onBehalfOf: string | null
  accepts: 'person' | 'parent'
  dispatched: { at: string; by: string; attempt: string | null; seq: number }
  predecessor?: string
  runProfile?: string // agdev_core_redesign p12: the execution profile the dispatcher chose for the child alone (absent: the defaults)
  // ch-0012 p1: the worker (execution node of this installation) the dispatcher required for the child alone; frozen
  // into the child's input.placement. Not the delegate node (`node`, a node of the parent's graph), not a profile.
  worker?: string
  delivery?: 'direct' // cluster_teamwork p4: WFE delivers it; every local dispatch records it now. Absent: dispatched on the retired notifier/intake route (nothing delivers it)
  // cluster_teamwork p5: an explicit route transition of a delegation dispatched
  // on the notifier/intake route — items recorded after `seq` are delivered
  // directly by WFE; the dispatch, the binding and every earlier item keep the
  // route they had (their posts and the intake's records are the history).
  rerouted?: { from: 'notifier'; to: 'direct'; at: string; by: string; seq: number; reason: string }
  child: ChildRef | null
  previous?: ChildRef[] // workflow_oriented p3: children handed back, in order (the current one is `child`)
  transport: TransportRef | null
  events: DelegationEvent[]
  answers: DelegationAnswer[]
  instructions: DelegationInstruction[]
  revisions?: DelegationRevision[] // present once the first correction is requested (fix6)
  // p17: dispositions set aside by a follow-up after a person's requested
  // changes (the agent had judged the result satisfied; the person's review
  // asked for more). Kept in order; the delegation is open again.
  // tidy p3: or the agent's own finding (`origin: agent`, with its evidence).
  reopened?: { disposition: Disposition; review: string | null; because?: Because; origin?: CorrectionOrigin; evidence?: string; at: string; by: string; seq: number }[] // p17 a review's follow-up; p18 the person's words
  disposition: Disposition | null
  closed: { at: string; by: string; reason: string } | null
}

export const delegationFolder = (runFolder: string, id: string) => `${runFolder}/delegations/${id}`
export const isOpenDelegation = (d: Pick<Delegation, 'disposition' | 'closed'>) => !d.disposition && !d.closed
export const pendingEvents = (d: Pick<Delegation, 'events'>) => d.events.filter(e => e.wakes && !e.takenUp)

// fixes/stall p1: `answer-owed` — the parent's agent read a question (or a refusal requiring a correction) and owes
// the answer; `delivering` — an answer is recorded and not yet applied (WFE's move); `awaiting-person` — the parent
// asked a person for it (a linked question). `working` alone never claims progress: the child's own record does.
export type DelegationState = 'dispatching' | 'working' | 'attention' | 'answer-owed' | 'delivering' | 'awaiting-person' | 'result' | 'correcting' | 'stopped' | DispositionKind | 'orphaned'
export function delegationState(d: Delegation, links: RelayLink[] = [], o: { undelivered?: ReadonlySet<string> } = {}): DelegationState {
  if (d.disposition) return d.disposition.kind
  if (d.closed) return 'orphaned'
  if (pendingEvents(d).length) return 'attention'
  const ob = questionObligations(d, links, o)
  if (ob.some(o => o.actor === 'parent')) return 'answer-owed'
  if (ob.some(o => o.actor === 'wfe')) return 'delivering'
  if (ob.some(o => o.actor === 'person')) return 'awaiting-person'
  if (openRevision(d)) return 'correcting'
  const last = [...d.events].reverse().find(e => ['completed', 'failed', 'cancelled', 'resumed'].includes(e.type))
  if (last?.type === 'completed') return 'result'
  if (last?.type === 'failed' || last?.type === 'cancelled' || d.events.some(e => e.type === 'declined')) return 'stopped'
  return d.child ? 'working' : 'dispatching'
}
// The latest question event for a child question, and whether the child has
// closed it since (withdrawn, or an answer the intake could not apply).
export function questionEvent(d: Pick<Delegation, 'events'>, question: string): DelegationEvent | undefined {
  return [...d.events].reverse().find(e => e.type === 'question' && e.question === question)
}
// fixes/stall p1: who acts next on each question of the child that reached this run, from the parent's history
// alone (docs/delegation.md *Who acts next on a delegated question*). The latest question event for a question
// counts; after it:
//   ended      the child withdrew it, it was answered there by someone else (`answered`), or the child ended
//   parent     no answer yet (`unread` until the question is taken up, then `answer-owed`); the latest answer
//              refused with a correction required (`correction-owed` once the refusal is read); a linked person
//              question answered or withdrawn (`relay-owed`)
//   person     the parent asked its own question to a person for it (`relays`), still open
//   wfe        the latest answer is recorded and has no outcome yet (`pending`)
//   child      the latest answer was applied (`applied`)
//   none       the latest answer was refused and nothing more is needed (`settled`), or a refusal recorded before
//              p1 (`legacy`: a notice, as decided then)
// `binding`: the obligation holds the parent's attempt (owedAnswers): it was read, and it is not from before p1.
// A link is one of the parent's own questions asked with `relays` (shared/run.ts question.ask).
export interface RelayLink { question: string; delegation: string; childQuestion: string; event: number; to: string; at: string; state: 'open' | 'answered' | 'taken-up' | 'withdrawn' }
export type NextActor = 'parent' | 'person' | 'wfe' | 'child' | 'none'
export interface QuestionObligation {
  delegation: string; question: string; event: number
  actor: NextActor
  why: 'unread' | 'answer-owed' | 'correction-owed' | 'relay-owed' | 'linked' | 'pending' | 'applied' | 'withdrawn' | 'answered-elsewhere' | 'ended' | 'settled' | 'legacy'
  binding: boolean
  since: string
  answer?: number
  refused?: { answer: number; event: number; code: string | null; text: string }
  applied?: { event: number; childSeq: number }
  link?: RelayLink
  takenUp?: string
}
const ENDS = ['completed', 'failed', 'cancelled', 'declined', 'handed-back']
// `undelivered` (readers only, never the reducer): items the delivery journal shows as not applied; an answer
// recorded before p1 among them is WFE's, not the child's.
export function questionObligations(d: Pick<Delegation, 'id' | 'events' | 'answers' | 'disposition' | 'closed'>, links: RelayLink[] = [], o: { undelivered?: ReadonlySet<string> } = {}): QuestionObligation[] {
  if (!isOpenDelegation(d)) return []
  const out: QuestionObligation[] = []
  for (const q of new Set(d.events.filter(e => e.type === 'question' && e.question).map(e => e.question!))) {
    const e = questionEvent(d, q)!
    const base = { delegation: d.id, question: q, event: e.n }
    const after = d.events.filter(x => x.n > e.n)
    const closing = after.find(x => (x.type === 'withdrawn' && x.question === q) || (x.type === 'answered' && x.question === q) || ENDS.includes(x.type))
    if (closing) { out.push({ ...base, actor: 'none', why: closing.type === 'withdrawn' ? 'withdrawn' : closing.type === 'answered' ? 'answered-elsewhere' : 'ended', binding: false, since: closing.at }); continue }
    const answers = d.answers.filter(a => a.question === q && a.event >= e.n)
    const last = answers.at(-1)
    const link = [...links].reverse().find(l => l.delegation === d.id && l.childQuestion === q && l.event === e.n && l.state !== 'withdrawn' && (!last || l.at > last.at)) // a withdrawn link gives the move back
    if (!last || isCorrectionOwed(d, last.n)) {
      const refusal = last ? refusalOf(d, last.n) : undefined
      if (link && link.state === 'open') { out.push({ ...base, actor: 'person', why: 'linked', binding: false, since: link.at, link, ...(last ? { answer: last.n } : {}) }); continue }
      if (link) { out.push({ ...base, actor: 'parent', why: 'relay-owed', binding: link.state === 'taken-up', since: link.at, link, ...(last ? { answer: last.n } : {}) }); continue }
      if (!last) { out.push({ ...base, actor: 'parent', why: e.takenUp ? 'answer-owed' : 'unread', binding: !!e.takenUp, since: e.takenUp?.at ?? e.at, ...(e.takenUp ? { takenUp: e.takenUp.at } : {}) }); continue }
      out.push({ ...base, actor: 'parent', why: 'correction-owed', binding: !!refusal!.takenUp, since: refusal!.at, answer: last.n, refused: { answer: last.n, event: refusal!.n, code: refusal!.code ?? null, text: refusal!.text }, ...(refusal!.takenUp ? { takenUp: refusal!.takenUp.at } : {}) })
      continue
    }
    const outcome = [...d.events].reverse().find(x => (x.type === 'applied' || x.type === 'answer-refused') && x.item === `answer:${last.n}`)
    const legacy = [...d.events].reverse().find(x => x.type === 'answer-refused' && !x.item && x.answer === last.n)
    if (outcome?.type === 'applied') out.push({ ...base, actor: 'child', why: 'applied', binding: false, since: outcome.at, answer: last.n, applied: { event: outcome.n, childSeq: outcome.child.seq } })
    else if (outcome) out.push({ ...base, actor: 'none', why: 'settled', binding: false, since: outcome.at, answer: last.n, refused: { answer: last.n, event: outcome.n, code: outcome.code ?? null, text: outcome.text } })
    else if (legacy) out.push({ ...base, actor: 'none', why: 'legacy', binding: false, since: legacy.at, answer: last.n, refused: { answer: last.n, event: legacy.n, code: null, text: legacy.text } })
    // An answer recorded before p1 (no `child`) has no outcome event: its delivery is what it was then (the journal).
    else if (!last.child && !o.undelivered?.has(`answer:${last.n}`)) out.push({ ...base, actor: 'child', why: 'legacy', binding: false, since: last.at, answer: last.n })
    else out.push({ ...base, actor: 'wfe', why: 'pending', binding: false, since: last.at, answer: last.n })
  }
  return out
}
// The refusal of answer `n` recorded since p1 (with its item).
function refusalOf(d: Pick<Delegation, 'events'>, n: number): DelegationEvent | undefined {
  return [...d.events].reverse().find(x => x.type === 'answer-refused' && x.item === `answer:${n}`)
}
// Whether answer `n` was refused with a correction required (since p1).
function isCorrectionOwed(d: Pick<Delegation, 'events'>, n: number): boolean { return refusalOf(d, n)?.correction === true }

// cluster_building p2: the child's questions this run took up and did not answer. fixes/stall p1: and the
// corrections it read and did not send, and a linked person's answer it read and did not relay — every binding
// obligation of the parent (questionObligations). An attempt does not end silently while it owes one
// (shared/run.ts attempt.end). Records from before p1 derive exactly what they did then.
export interface OwedAnswer { delegation: string; question: string; event: number; takenUp: string; refused?: { answer: number; code: string | null }; relay?: string }
export function owedAnswers(d: Pick<Delegation, 'id' | 'events' | 'answers' | 'disposition' | 'closed'>, links: RelayLink[] = []): OwedAnswer[] {
  return questionObligations(d, links).filter(o => o.actor === 'parent' && o.binding).map(o => ({
    delegation: d.id, question: o.question, event: o.event, takenUp: o.takenUp ?? o.link?.at ?? o.since,
    ...(o.refused ? { refused: { answer: o.refused.answer, code: o.refused.code } } : {}), ...(o.link ? { relay: o.link.question } : {}),
  }))
}
// fixes/delegate_node_state: what an open delegation asks of the parent's agent
// once it has read the child's facts. The delegate node's state is settled
// from this — running while a move is owed, waiting otherwise — and not from
// which command happened to come last (ponderer/conduct/run-106: q1 answered
// and then taken up left the node running with nothing owed; two notices taken
// up later could not return it to waiting; three attempts were held
// left-running and the child's next question woke nobody).
//   answer: a question taken up and not answered (owedAnswers)
//   result: the latest result read and neither judged nor returned
//   stop:   the child's end (failed, cancelled, declined) read; the parent
//           decides, or says it waits for the child's holder (agdev core run wait)
// Nothing is owed after a notice (review-ready, reviewed, handed-back, an
// answer the child refused): the child still has the move.
// fixes/stall p1: the one projection every reader states (delegate list/show, run state, the views, the status, the
// brief, the observation): per open delegation, who acts next on each question that is not simply the child's, and
// each item recorded since p1 that has no outcome yet. Words only; the server joins the journal's live facts.
export interface TransferLine { delegation: string; question?: string; item?: string; actor: Exclude<NextActor, 'child' | 'none'>; who: string; why: QuestionObligation['why'] | 'item-pending'; text: string; since: string }
export function transferLines(d: Pick<Delegation, 'id' | 'events' | 'answers' | 'instructions' | 'revisions' | 'disposition' | 'closed' | 'target'>, links: RelayLink[], executor: string, o: { undelivered?: ReadonlySet<string> } = {}): TransferLine[] {
  if (!isOpenDelegation(d)) return []
  const out: TransferLine[] = []
  const to = `${d.target.project}/${d.target.workflow}`
  for (const ob of questionObligations(d, links, o)) {
    const o = ob
    if (o.actor === 'parent') out.push({ delegation: d.id, question: o.question, actor: 'parent', who: executor, why: o.why, since: o.since,
      text: o.why === 'unread' ? `${to} asked ${o.question}; not read yet` : o.why === 'correction-owed' ? `answer ${o.refused!.answer} to ${o.question} was refused by the child${o.refused!.code ? ` (${o.refused!.code})` : ''}${o.binding ? '; a corrected answer is owed' : '; the refusal is not read yet'}` : o.why === 'relay-owed' ? `${o.link!.question} was answered; its answer is to be relayed to ${o.question}` : `${o.question} of ${to} is owed an answer` })
    else if (o.actor === 'wfe') out.push({ delegation: d.id, question: o.question, item: `answer:${o.answer}`, actor: 'wfe', who: 'WFE', why: o.why, since: o.since, text: `answer ${o.answer} to ${o.question} recorded, delivery to ${to} pending` })
    else if (o.actor === 'person') out.push({ delegation: d.id, question: o.question, actor: 'person', who: o.link!.to, why: o.why, since: o.since, text: `${o.question} of ${to} is asked of ${o.link!.to} in ${o.link!.question}` })
  }
  const told = new Set(d.events.filter(e => (e.type === 'applied' || e.type === 'answer-refused') && e.item).map(e => e.item!))
  for (const [kind, list] of [['instruction', d.instructions], ['revision', d.revisions ?? []]] as const)
    for (const x of list) if ((x.child || o.undelivered?.has(`${kind}:${x.n}`)) && !told.has(`${kind}:${x.n}`)) out.push({ delegation: d.id, item: `${kind}:${x.n}`, actor: 'wfe', who: 'WFE', why: 'item-pending', since: x.at, text: `${kind === 'revision' ? 'correction request' : kind} ${x.n} recorded, delivery to ${to} pending` })
  return out
}

export type ParentMove = { owes: 'answer'; answers: OwedAnswer[] } | { owes: 'result'; event: number } | { owes: 'stop'; event: number }
export function parentMove(d: Pick<Delegation, 'id' | 'events' | 'answers' | 'revisions' | 'disposition' | 'closed'>, links: RelayLink[] = []): ParentMove | null {
  if (!isOpenDelegation(d)) return null
  const answers = owedAnswers(d, links)
  if (answers.length) return { owes: 'answer', answers }
  const last = [...d.events].reverse().find(e => ['completed', 'failed', 'cancelled', 'declined', 'resumed'].includes(e.type))
  if (!last?.takenUp) return null
  if (last.type === 'completed') return openRevision(d) ? null : { owes: 'result', event: last.n }
  if (last.type === 'resumed') return null
  return { owes: 'stop', event: last.n }
}
export const owedText = (o: OwedAnswer[]) => o.map(x => `question ${x.question} of delegation ${x.delegation} (event ${x.event})${x.refused ? ` — answer ${x.refused.answer} was refused${x.refused.code ? ` (${x.refused.code})` : ''} and needs a correction` : ''}${x.relay ? ` — ${x.relay}'s answer is to be relayed` : ''}`).join(', ')
export const latestResult = (d: Pick<Delegation, 'events'>) => [...d.events].reverse().find(e => e.type === 'completed')
// The correction request that returned the latest result and still stands
// (fix6): no newer result came back, and the child did not refuse it.
// Whose finding a correction is, as last attributed (tidy p3). A record
// before p3 carries none: a follow-up is a review's, relayed words are the
// person's, anything else the recording agent's.
// A review's follow-up is known by the reopening recorded with the same
// entry (`d`); without it, a correction relaying no words is the agent's.
export function originOf(r: DelegationRevision, d?: Pick<Delegation, 'reopened'>): { origin: CorrectionOrigin; from: string; corrected: Attribution | null; review: string | null } {
  const a = r.attributed?.at(-1)
  const review = r.followUp ?? d?.reopened?.find(x => x.seq === r.seq && x.review)?.review ?? null
  if (a) return { origin: a.origin, from: a.from, corrected: a, review }
  return { origin: r.origin ?? (review ? 'review' : r.because ? 'person' : 'agent'), from: r.from, corrected: null, review }
}
export function originText(r: DelegationRevision, d?: Pick<Delegation, 'reopened'>): string {
  const o = originOf(r, d)
  const what = o.origin === 'agent' ? `${o.from}'s own finding${r.evidence ? ` (checked: ${r.evidence.replace(/\s+/g, ' ').slice(0, 160)})` : ''}`
    : o.origin === 'review' ? `${o.from}'s requested changes in human review ${o.review ?? ''}`.trim()
      : `${o.from}'s words, relayed by ${r.by}`
  return o.corrected ? `${what}; attributed so by ${o.corrected.by} at ${o.corrected.at} (${o.corrected.reason.replace(/\s+/g, ' ').slice(0, 160)}), recorded at first as from ${r.from}` : what
}

export function openRevision(d: Pick<Delegation, 'events' | 'revisions'>): DelegationRevision | undefined {
  const r = d.revisions?.at(-1)
  const latest = latestResult(d)
  if (!r || !latest || r.event !== latest.n) return undefined
  if (d.events.some(e => e.type === 'answer-refused' && e.revision === r.n)) return undefined
  return r
}

// ---- relaying a child's history --------------------------------------------------

// One fact of the child's history the parent is told, with its receipt
// (`delegation:<uid>:<child seq>:<type>`: recorded once however often the
// relay passes). `manifest` is added by the file layer for `completed`.
// `due`: when the child's history made it tellable (a completion: when the
// attempt that completed it ended), for readers judging a delay.
export interface ChildFact { receipt: string; event: Omit<DelegationEvent, 'n' | 'at' | 'seq' | 'during' | 'wakes' | 'takenUp'>; due: string }
// A completed execution is told once the child's attempt that completed it
// has ended (or at once when it was completed outside an attempt), under the
// completing entry's identity: documentation steps reopen and recomplete
// the execution within one attempt, and front/converse/run-027 was told the
// one result of jevlab study/run-002 five times (project_migration p8 ex1).
// Reopened and completed again after that is a new result.
// `tag` (workflow_oriented p3): a child after a hand-back has its own receipts (its seqs start again).
export function childFacts(uid: string, child: RunRecord, sinceSeq = 0, tag?: string): ChildFact[] {
  const key = tag ? `${uid}:${tag}` : uid
  const out: ChildFact[] = []
  const childUid = `${(child as { createdAs?: string }).createdAs ?? child.project}/${child.workflow}/${child.run}#${sha256Plain(new TextEncoder().encode(canonicalJson(child.history[0] ?? null))).slice(0, 16)}`
  const graph = child.definition.revisions?.at(-1)?.effective ?? child.definition.effective
  let open = false // an attempt of the child is open
  let completing: { seq: number; at: string; by: string; text: string } | null = null // the latest entry that completed the execution
  let told = 0 // the completing entry last told
  for (const h of child.history) {
    if (h.op === 'attempt.begin') open = true
    if (h.op === 'attempt.end') open = false
    const exec = h.change.execution?.[1]
    if (exec === 'completed') completing = { seq: h.seq, at: h.at, by: h.by, text: String((h as unknown as { outcome?: unknown }).outcome ?? 'every node completed') }
    else if (exec) completing = null
    if (completing && !open && completing.seq !== told) {
      told = completing.seq
      if (h.seq > sinceSeq) out.push({ receipt: `delegation:${key}:${completing.seq}:completed`, event: { type: 'completed', child: { seq: completing.seq, at: completing.at, by: completing.by }, text: completing.text }, due: h.at })
    }
    if (h.seq <= sinceSeq) continue
    const at = { seq: h.seq, at: h.at, by: h.by }
    const push = (type: DelegationEventType, text: string, extra: Partial<ChildFact['event']> = {}) => {
      const request = type === 'question' || type === 'withdrawn' ? (extra.question ? `question:${childUid}/${extra.question}` : undefined)
        : type === 'review-ready' || type === 'reviewed' ? (extra.review ? `review:${childUid}/${extra.review.id}` : undefined)
        : type === 'needs-person' ? `handoff:${childUid}@${h.seq}` : undefined
      out.push({ receipt: `delegation:${key}:${h.seq}:${type}`, event: { type, child: at, text, ...extra, ...(request ? { request } : {}) }, due: h.at })
    }
    const e = h as unknown as Record<string, unknown>
    if (h.op === 'question.ask') {
      const q = child.questions[e.question as string]
      const node = q?.node ? graph?.nodes[q.node] : undefined
      push('question', String(e.text ?? ''), {
        question: e.question as string, to: e.to as string,
        ...(node?.confirms === 'result' ? { confirms: true } : {}),
        ...(node?.step?.kind === 'plan' || e.plan ? { plan: true } : {}),
        ...(q?.document ? { document: q.document } : {}),
        ...(q?.subject ? { subject: q.subject } : {}),
        ...(q?.presentation ? { presentation: q.presentation } : {}),
        ...(q?.scope ? { scope: q.scope } : {}),
      })
    }
    // workflow_oriented p3: the hand-back question the service composed with the child's choice.
    if (h.op === 'run.choice' && e.mode === 'other' && h.change.question?.[1]) {
      const q = child.questions[h.change.question[1]]
      if (q) push('question', q.text, { question: q.id, to: q.to })
    }
    if (h.op === 'question.withdraw') push('withdrawn', String(e.reason ?? ''), { question: e.question as string })
    // fixes/stall p1: the question answered there by someone else (the Catalog page, the person): the parent's
    // obligation for it ends, and none of its own items is credited for it.
    if (h.op === 'question.answer' && (e.delegation as { uid?: string } | undefined)?.uid !== uid) {
      const via = (e.source as { kind?: string } | undefined)?.kind
      push('answered', `${String(e.question)} was answered on the child by ${String(e.from ?? h.by)}${h.via ? ` (${h.via}${via ? `, ${via}` : ''})` : ''}`, { question: e.question as string })
    }
    if (h.op === 'node.fail') push('failed', `${String(e.node)} failed: ${String(e.reason ?? '')}`)
    if (h.change.hold?.[1]) push('held', h.op === 'attempt.end' ? String(e.detail || e.outcome || '') : String(e.reason ?? ''), { hold: h.change.hold[1] })
    if (h.op === 'run.resume' || h.op === 'run.recover') push('resumed', String(e.reason ?? ''))
    // failure_farming p2: the child's hold was handed to a person — the parent is woken to tell
    // its own person or re-plan; it never does the person's part.
    if ((h.op as string) === 'run.handoff') push('needs-person', `${String(e.to)} must act: ${String(e.needs ?? '')}${e.then ? ` — then: ${String(e.then)}` : ''}`)
    // ch-0012 p3: coordination refused the child's transfer: the parent is woken (needs-person) to clarify or cancel
    // within its authority; only the child's owner amends a requirement, and a corrected transfer needs approval again.
    if ((h.op as string) === 'transfer.refuse') { const t = child.transfers?.[String(e.transfer)]; push('needs-person', `the child's transfer ${String(e.transfer)}${t ? ` (${t.node} to ${t.to}: ${t.reason})` : ''} was refused by ${h.by}: ${String(e.reason ?? '')}. Remedies: clarify (delegate instruct), cancel the child, or the owner resolves it (agdev core run transfer-resolve <child> ${String(e.transfer)} --withdraw | --proceed | --retarget <worker>)`) }
    if (h.op === 'run.decide') push('decided', String(e.evidence ?? e.note ?? ''), { decision: e.decision as string })
    if (h.op === 'run.integrate') push('integrated', 'the accepted result was integrated into the child project\'s shared branches')
    if (h.op === 'run.cancel') push('cancelled', String(e.reason ?? ''))
    if (h.op === 'review.prepare') {
      const v = child.reviews?.[e.review as string]
      push('review-ready', String(e.summary ?? ''), { review: { id: String(e.review), node: String(e.node), reviewer: v?.reviewer ?? child.input.onBehalfOf ?? 'the person', subjects: (v?.subjects ?? []).map(x => x.title) } })
    }
    if (h.op === 'review.decide' && h.change.review) {
      const v = child.reviews?.[e.review as string]
      push('reviewed', v?.decision?.feedback ?? String(e.feedback ?? ''), { decision: String(v?.decision?.outcome ?? e.outcome ?? ''), review: { id: String(e.review), node: v?.node ?? '', reviewer: v?.decision?.by ?? v?.reviewer ?? '', subjects: (v?.subjects ?? []).map(x => x.title) } })
    }
    if (h.op === 'correction.receive') {
      const dl = e.delegation as { uid?: string; revision?: number } | undefined
      if (dl?.uid === uid) push('correcting', `the child received correction ${String(h.change.correction?.[1] ?? '')} and is open for it again`, { revision: dl.revision })
    }
  }
  return out
}
