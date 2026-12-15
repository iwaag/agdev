// Delegation (p10, docs/delegation.md): one run entrusting work to a run of
// another managed workflow. The relationship lives in the parent's run.json
// (`delegations.<d>`, reduced by shared/run.ts); this module holds its shape,
// the state a reader derives from it, and which facts of a child's history
// are relayed to the parent. Pure: no files, no stores, no clocks.
import type { Because, DocumentEvidence, RunRecord } from './run.ts'
import { canonicalJson, sha256Plain } from './canonical.ts'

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
export const EVENT_TYPES = ['question', 'withdrawn', 'answer-refused', 'completed', 'failed', 'held', 'resumed', 'decided', 'integrated', 'cancelled', 'correcting', 'declined', 'review-ready', 'reviewed', 'handed-back', 'needs-person'] as const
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
  answer?: number // answer-refused: the parent's answer that was not applied
  revision?: number // answer-refused: the parent's correction request that was not applied; correcting: the one received (fix6)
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
export interface DelegationAnswer { n: number; question: string; event: number; text: string; from: string; by: string; at: string; attempt: string | null; seq: number; because?: Because }
export interface DelegationInstruction { n: number; text: string; from: string; by: string; at: string; attempt: string | null; seq: number; because?: Because }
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
export interface DelegationRevision { n: number; event: number; manifest: string | null; childSeq: number; instruction: string; reason: string; from: string; by: string; at: string; attempt: string | null; seq: number; because?: Because; origin?: CorrectionOrigin; evidence?: string; followUp?: string; attributed?: Attribution[] }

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

export type DelegationState = 'dispatching' | 'working' | 'attention' | 'result' | 'correcting' | 'stopped' | DispositionKind | 'orphaned'
export function delegationState(d: Delegation): DelegationState {
  if (d.disposition) return d.disposition.kind
  if (d.closed) return 'orphaned'
  if (pendingEvents(d).length) return 'attention'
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
// cluster_building p2: the child's questions this run took up and did not
// answer — the latest question event is taken up, no answer was recorded
// for it since, and the child neither withdrew it nor ended after it. An
// attempt does not end silently while it owes one (shared/run.ts attempt.end).
export interface OwedAnswer { delegation: string; question: string; event: number; takenUp: string }
export function owedAnswers(d: Pick<Delegation, 'id' | 'events' | 'answers' | 'disposition' | 'closed'>): OwedAnswer[] {
  if (!isOpenDelegation(d)) return []
  const out: OwedAnswer[] = []
  for (const q of new Set(d.events.filter(e => e.type === 'question' && e.question).map(e => e.question!))) {
    const e = questionEvent(d, q)
    if (!e?.takenUp) continue
    if (d.answers.some(a => a.question === q && a.event >= e.n)) continue
    if (d.events.some(x => x.n > e.n && ((x.type === 'withdrawn' && x.question === q) || ['completed', 'failed', 'cancelled', 'declined', 'handed-back'].includes(x.type)))) continue
    out.push({ delegation: d.id, question: q, event: e.n, takenUp: e.takenUp.at })
  }
  return out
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
export type ParentMove = { owes: 'answer'; answers: OwedAnswer[] } | { owes: 'result'; event: number } | { owes: 'stop'; event: number }
export function parentMove(d: Pick<Delegation, 'id' | 'events' | 'answers' | 'revisions' | 'disposition' | 'closed'>): ParentMove | null {
  if (!isOpenDelegation(d)) return null
  const answers = owedAnswers(d)
  if (answers.length) return { owes: 'answer', answers }
  const last = [...d.events].reverse().find(e => ['completed', 'failed', 'cancelled', 'declined', 'resumed'].includes(e.type))
  if (!last?.takenUp) return null
  if (last.type === 'completed') return openRevision(d) ? null : { owes: 'result', event: last.n }
  if (last.type === 'resumed') return null
  return { owes: 'stop', event: last.n }
}
export const owedText = (o: OwedAnswer[]) => o.map(x => `question ${x.question} of delegation ${x.delegation} (event ${x.event})`).join(', ')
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
      })
    }
    // workflow_oriented p3: the hand-back question the service composed with the child's choice.
    if (h.op === 'run.choice' && e.mode === 'other' && h.change.question?.[1]) {
      const q = child.questions[h.change.question[1]]
      if (q) push('question', q.text, { question: q.id, to: q.to })
    }
    if (h.op === 'question.withdraw') push('withdrawn', String(e.reason ?? ''), { question: e.question as string })
    if (h.op === 'node.fail') push('failed', `${String(e.node)} failed: ${String(e.reason ?? '')}`)
    if (h.change.hold?.[1]) push('held', h.op === 'attempt.end' ? String(e.detail || e.outcome || '') : String(e.reason ?? ''), { hold: h.change.hold[1] })
    if (h.op === 'run.resume' || h.op === 'run.recover') push('resumed', String(e.reason ?? ''))
    // failure_farming p2: the child's hold was handed to a person — the parent is woken to tell
    // its own person or re-plan; it never does the person's part.
    if ((h.op as string) === 'run.handoff') push('needs-person', `${String(e.to)} must act: ${String(e.needs ?? '')}${e.then ? ` — then: ${String(e.then)}` : ''}`)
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
