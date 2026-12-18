// A run's status as people read it (project_migration p8 ex1): one short
// state, one short reason, and the waits behind them, derived from the
// record's work, control and execution facts and — where the reader has
// them — the execution host's queue and a child's current situation. No
// second status ledger: every word here is recomputed from those facts, and
// the full sentences (a hold's reason, a wait's reason) stay available as
// detail. Shared by the service, the CLI, the browser and the Front Desk.
import { isOpenDelegation, transferLines, type Delegation, type TransferLine } from './delegation.ts'
import { isAwaitingPerson, reviewStateText } from './humanReview.ts'
import { dueReason, expectationStates, relayLinks, transferNext, type HoldCause, type RunState } from './run.ts'

export type StatusState =
  | 'working' | 'stopping' // an attempt is open
  | 'waiting' // the next move is someone else's: a person, a child run, an external result
  | 'queued' | 'due' | 'stalled' // the next move is the executor's: queued, owed (host facts unknown), owed with nothing queued
  | 'paused' | 'interrupted' | 'unknown' // held
  | 'failed' | 'done' | 'cancelled' | 'handed-back' | 'not-started' | 'idle' // handed-back: workflow_oriented p3
  | 'listening' | 'suspended' | 'closed' // p18: a standing conductor at rest (open for input, facilitation ended, room closed)

// One thing the run waits on. `kind` person: a question; delegation: a child
// run's work; external: a named result. `text` is the short form, `detail`
// the record's own words, `condition` what continues it.
export interface StatusWait {
  node: string
  kind: 'person' | 'review' | 'delegation' | 'external' // review (p17): a human review round
  target: string
  text: string
  condition: string
  detail: string
  child?: { project: string; workflow: string; run: string | null; state: string | null }
}

export interface RunStatus {
  state: StatusState
  label: string // Waiting, Queued, Paused, Interrupted, …
  reason: string // the short reason
  text: string // `${label} · ${reason}`
  tone: 'working' | 'waiting' | 'queued' | 'held' | 'warn' | 'done' | 'muted'
  waits: StatusWait[]
  hold?: { kind: string; cause: HoldCause | null; reason: string; since: string; by: string }
  detail: string | null // the full sentence behind the reason, when there is one
  // fixes/stall p1: every open delegation whose next move is not simply the child's (an answer or correction owed
  // by this run's agent, a delivery WFE owes, a person asked for it), whatever else the run is doing — a busy
  // sibling never hides it. `delivery`: what the journal says of the item (attempts, cause, next retry).
  transfers?: StatusTransfer[]
}
export interface StatusTransfer extends TransferLine { delivery?: { outcome: string; code: string | null; attempts: number | null; firstBlocked: string | null; nextRetry: string | null; blocker: string | null } | null }

// What the reader knows beyond the record. `job`: the run's queued or
// claimed job on its execution host (null: none; undefined: not known).
// `children`: a delegation's child as read now (keyed by delegation id).
// `person`: whose answers read as "Your answer". `names`: node labels.
export interface StatusFacts {
  // `decision` (improve_wfrun p4): how the queued job is admitted — start
  // (warden decided), defer (deferred; `deferUntil`), null: awaiting warden's
  // decision; absent: the host has no coordination (admitted as queued).
  job?: { state: 'queued' | 'claimed'; reason?: string; decision?: 'start' | 'defer' | null; deferUntil?: string | null; deferReason?: string | null } | null
  children?: Record<string, { situation: string | null; hold?: string | null; execution?: string | null; run?: string | null }>
  person?: string | null
  names?: Record<string, string>
  // fixes/run-status-gaps: a recovery run submitted about this run since its
  // hold (Observer through `agdev core submit --subject`), while it is still open.
  recovery?: { run: string; state: 'queued' | 'working'; since: string } | null
  // fixes/stall p1: the delivery journal's facts of a delegation's items, keyed by delegation id and item.
  deliveries?: Record<string, Record<string, NonNullable<StatusTransfer['delivery']>>>
  // Whose agent the run is (for "owed by …"); the record's executor otherwise.
  executor?: string
  // fixes/run-status-gaps: the run's saved work does not reach its target
  // branch (a checkpoint that keeps failing or a stuck integration) — read
  // from the execution host's journal (deliveryOf).
  delivery?: { problem: string; since: string } | null
}

// How long a checkpoint may stay pending, or an integration queued, before
// it reads as stuck.
const STUCK_MS = 10 * 60_000

// Whether a run's saved work is on its way to its target branch, from the
// execution host's rows (fixes/run-status-gaps). particlelives/freework/
// run-024 read "Done · Every step completed" for a day while its last
// checkpoint failed at every retry and its integration stayed queued.
export function deliveryOf(rows: { checkpoints: { id: number; state: string; error: string | null; updated: string; created?: string }[]; integrations?: { id: number; state: string; error: string | null; updated: string; created?: string }[] }, now = Date.now()): StatusFacts['delivery'] {
  const lastPublished = Math.max(0, ...rows.checkpoints.filter(c => c.state === 'published' || c.state === 'nothing').map(c => c.id))
  const open = rows.checkpoints.filter(c => c.id > lastPublished)
  const bad = open.find(c => c.state === 'failed' || c.state === 'attention')
  if (bad) return { problem: `its saved work is not published: checkpoint ${bad.id} ${bad.state}${bad.error ? ` (${short(bad.error, 90)})` : ''}`, since: bad.created ?? bad.updated }
  const slow = open.find(c => c.state === 'pending' && now - Date.parse(c.created ?? c.updated) > STUCK_MS)
  if (slow) return { problem: `its saved work is not published: checkpoint ${slow.id} pending since ${slow.created ?? slow.updated}`, since: slow.created ?? slow.updated }
  const last = rows.integrations?.at(-1)
  if (!last) return null
  if (['conflict', 'failed', 'attention', 'target-changed', 'needs-agreement', 'partial'].includes(last.state)) return { problem: `not integrated: ${last.state}${last.error ? ` (${short(last.error, 90)})` : ''}`, since: last.updated }
  if ((last.state === 'queued' || last.state === 'running') && now - Date.parse(last.created ?? last.updated) > STUCK_MS) return { problem: `not integrated: integration ${last.id} ${last.state} since ${last.created ?? last.updated}`, since: last.created ?? last.updated }
  return null
}

const cap = (s: string) => s ? s[0].toUpperCase() + s.slice(1) : s
const list = (xs: string[]) => xs.length <= 2 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`
const short = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

// A hold's cause in a few words. Holds recorded before causes existed are
// read from their sentence as far as it says.
export function causeText(cause: HoldCause | null | undefined, reason = '', names: Record<string, string> = {}): string {
  const named = (ids: string[]) => list(ids.map(id => names[id] ?? id))
  const nodes = (ids: string[], what: string) => ids.length === 1 ? `${cap(named(ids))} node ${what}` : `${cap(named(ids))} ${what}`
  if (cause) {
    switch (cause.code) {
      case 'left-running': return `${nodes(cause.nodes, 'left running at exit')}`
      case 'left-ready': return `${nodes(cause.nodes, 'left ready at exit')}, nothing waiting`
      case 'review-unprepared': return `${nodes(cause.nodes, 'ready, not handed to the person')} (no agdev core review prepare)`
      case 'left-examples': return `${cap(named(cause.nodes))} not specialized at exit`
      case 'nothing-recorded': return 'Ended with none of its work recorded'
      case 'missed-event': return `${cause.events.map(e => `${e.type === 'completed' ? 'Result' : cap(e.type)} of ${e.delegation}`).join(', ')} not taken up`
      case 'owed-answer': return `Owes an answer: ${cause.owed.map(o => `${o.delegation} ${o.question}`).join(', ')} taken up, not answered`
      case 'process':
        // failure_farming p3: an end WFE or the executor knows the kind of.
        if (cause.kind === 'auth') return `The agent's login was lost${cause.worker ? ` on ${cause.worker}` : ''}`
        if (cause.kind === 'timeout') { const n = /(\d+) s\b/.exec(cause.detail)?.[1]; return `Stopped at the time limit${n ? ` (${n} s)` : ''}` }
        return cap(short(cause.detail, 70))
      case 'lost': return 'Process lost; outcome unconfirmed'
      case 'transfer-untaken': return `${nodes(cause.nodes, 'not taken up')} on the destination of transfer ${cause.transfer}`
    }
  }
  let m = /exited with (.+?) recorded as running/.exec(reason)
  if (m) return nodes(m[1].split(', '), 'left running at exit')
  m = /exited with (.+?) ready and nothing waiting/.exec(reason)
  if (m) return `${nodes(m[1].split(', '), 'left ready at exit')}, nothing waiting`
  if (/without taking up delegation event/.test(reason)) return 'Delegation fact not taken up'
  if (/process was gone|not known/.test(reason)) return 'Process lost; outcome unconfirmed'
  return reason ? cap(short(reason.replace(/^the executor /, ''), 70)) : 'Attempt ended with work unfinished'
}

function childWords(state: string | null | undefined, hold?: string | null): string | null {
  if (hold === 'stopped') return 'paused by its person'
  if (hold === 'interrupted' || hold === 'unknown') return 'interrupted'
  switch (state) {
    case 'executing': return 'working'
    case 'stopping': return 'stopping'
    case 'awaiting-person': return 'waiting for an answer'
    case 'awaiting-review': return 'awaiting a human review'
    case 'awaiting-delegation': return 'waiting for its own delegation'
    case 'awaiting-external': return 'waiting for an external result'
    case 'transferring': return 'moving to another worker'
    case 'due': return 'continuing'
    case 'not-started': return 'queued to start'
    case 'completed': return 'done'
    case 'cancelled': return 'cancelled'
    case 'handed-back': return 'handed back to another workflow'
    case 'stopped': return 'paused by its person'
    case 'interrupted': return 'interrupted'
    case 'unknown': return 'interrupted (process lost)'
    default: return null
  }
}

// The child of a delegation as its own facts relayed to the parent say,
// without reading it: a recorded hold not resumed since.
function relayedChild(d: Delegation): { hold: string | null } {
  let hold: string | null = null
  for (const e of d.events) {
    if (e.type === 'held') hold = e.hold ?? 'interrupted'
    if (e.type === 'resumed') hold = null
  }
  return { hold }
}

export function waitsOf(s: Pick<RunState, 'nodes' | 'questions' | 'delegations' | 'execution' | 'input'> & Partial<Pick<RunState, 'reviews' | 'executor' | 'transfers'>>, facts: StatusFacts = {}): StatusWait[] {
  const person = facts.person ?? s.input.author ?? s.input.onBehalfOf ?? null
  const out: StatusWait[] = []
  for (const w of s.execution.waiting) {
    const n = s.nodes[w.node]
    const detail = n?.wait?.reason ?? ''
    if ('question' in w.on) {
      const q = s.questions[w.on.question]
      const to = q?.to ?? w.holder
      out.push({ node: w.node, kind: 'person', target: to, text: person && to === person ? 'Your answer' : `Answer from ${to}`, condition: 'an answer continues it', detail: q ? `${q.id}: ${short(q.text, 160)}` : detail })
    } else if ('delegation' in w.on) {
      const d = s.delegations?.[w.on.delegation]
      const target = d ? `${d.target.project} ${d.target.workflow}` : w.holder
      const now = d ? facts.children?.[d.id] : undefined
      const words = d ? childWords(now?.situation, now?.hold ?? relayedChild(d).hold) : null
      const troubled = !!words && /interrupted|paused|stopping|cancelled/.test(words)
      // fixes/stall p1: a delivery pending, a correction owed or a person asked comes before "the child's result".
      const t = d ? transfersOf(s, d, facts)[0] : undefined
      if (t) { out.push({ node: w.node, kind: t.actor === 'person' ? 'person' : 'delegation', target: t.who, text: transferText(t, target), condition: t.actor === 'wfe' ? 'WFE delivers it to the child' : t.actor === 'person' ? `${t.who}'s answer, relayed to the child` : 'this run\'s agent answers the child', detail: `${detail}; ${t.text}${transferDelivery(t)}${words ? `; the child is ${words}` : ''}`, ...(d ? { child: { project: d.target.project, workflow: d.target.workflow, run: d.child?.run ?? null, state: words } } : {}) }); continue }
      out.push({
        node: w.node, kind: 'delegation', target, text: `${target} result${troubled ? ` (child ${words})` : ''}`,
        condition: 'the child\'s question or result continues it', detail: `${detail}${words ? `; the child is ${words}` : ''}`,
        ...(d ? { child: { project: d.target.project, workflow: d.target.workflow, run: d.child?.run ?? null, state: words } } : {}),
      })
    } else if ('review' in w.on) {
      const r = s.reviews?.[w.on.review]
      const open = !r || isAwaitingPerson(r)
      const who = r?.reviewer ?? w.holder
      out.push({ node: w.node, kind: 'review', target: open ? who : 'WFE', text: open ? (person && who === person ? 'Your review' : `Review by ${who}`) : r ? reviewStateText(r) : 'Human review', condition: open ? 'the person starts the review and approves or requests changes' : 'WFE stops what the review started', detail: r ? `${r.id}: ${r.summary.replace(/\s+/g, ' ').slice(0, 160)}` : detail })
    } else if ('transfer' in w.on) {
      // ch-0012 p3: the node's work is moving to another worker (an external fact for the person: WFE holds it).
      const t = s.transfers?.[w.on.transfer]
      out.push({ node: w.node, kind: 'external', target: t ? `transfer ${t.id} to ${t.to}` : `transfer ${w.on.transfer}`, text: t ? `Moving to ${t.to} (${t.phase})` : 'Moving to another worker', condition: t ? `${transferNext(t).holder}: ${transferNext(t).text}` : 'the transfer continues it on its destination', detail: `${detail} (${w.holder})` })
    } else {
      const deadline = n?.wait?.deadline
      const over = deadline && Date.parse(deadline) < Date.now()
      out.push({ node: w.node, kind: 'external', target: w.on.external, text: `${short(detail || w.on.external, 60)}${over ? ' (overdue)' : ''}`, condition: `the result ${w.on.external} continues it${deadline ? `, expected by ${deadline}` : ''}`, detail: `${detail} (${w.holder})` })
    }
  }
  return out
}

// What a standing run holds for an explicit resume (p18), as detail.
const heldDetail = (s: Partial<Pick<RunState, 'standing'>>): string | null => s.standing?.held.length ? `Held until the person resumes: ${s.standing.held.join(', ')}` : null

const status = (state: StatusState, label: string, reason: string, tone: RunStatus['tone'], waits: StatusWait[], extra: Partial<RunStatus> = {}): RunStatus =>
  ({ state, label, reason, text: `${label} · ${reason}`, tone, waits, detail: null, ...extra })

// fixes/stall p1: a delegation's transfers with the journal's facts of their items.
function transfersOf(s: Pick<RunState, 'questions'> & { executor?: { name: string } }, d: Delegation, facts: StatusFacts): StatusTransfer[] {
  const undelivered = new Set(Object.entries(facts.deliveries?.[d.id] ?? {}).filter(([, f]) => !f.outcome.startsWith('applied')).map(([k]) => k))
  return transferLines(d, relayLinks(s), facts.executor ?? s.executor?.name ?? 'the run\'s agent', { undelivered }).map(t => ({ ...t, delivery: t.item ? facts.deliveries?.[d.id]?.[t.item] ?? null : null }))
}
function transferText(t: StatusTransfer, target: string): string {
  const dl = t.delivery
  if (t.actor === 'wfe') return dl?.outcome === 'exhausted' ? `Delivery to ${target} failed (${dl.code ?? 'no code'})` : dl?.outcome === 'retrying' ? `Delivery to ${target} retrying (${dl.code ?? 'no code'})` : dl?.blocker ? `Delivery to ${target} blocked by ${dl.blocker}` : `Delivery to ${target} pending`
  if (t.actor === 'person') return person(t.who)
  return t.why === 'correction-owed' ? `Correction owed to ${target}` : t.why === 'unread' ? `${target} asked ${t.question}` : `Answer owed to ${target}`
  function person(w: string) { return `Answer from ${w} for ${target}` }
}
const transferDelivery = (t: StatusTransfer) => t.delivery ? ` (${t.delivery.outcome}${t.delivery.attempts ? `, ${t.delivery.attempts} attempt${t.delivery.attempts === 1 ? '' : 's'}` : ''}${t.delivery.firstBlocked ? `, blocked since ${t.delivery.firstBlocked}` : ''}${t.delivery.nextRetry ? `, next ${t.delivery.nextRetry}` : ''})` : ''
export function runStatus(s: Pick<RunState, 'nodes' | 'questions' | 'delegations' | 'execution' | 'control' | 'cancelled' | 'decisions' | 'instructions' | 'input'> & Partial<Pick<RunState, 'reviews' | 'corrections' | 'standing' | 'definition' | 'handedBack' | 'executor'>>, facts: StatusFacts = {}): RunStatus {
  const st = runStatusOf(s, facts)
  const transfers = s.cancelled ? [] : Object.values(s.delegations ?? {}).filter(isOpenDelegation).flatMap(d => transfersOf(s, d, facts))
  return transfers.length ? { ...st, transfers } : st
}
function runStatusOf(s: Pick<RunState, 'nodes' | 'questions' | 'delegations' | 'execution' | 'control' | 'cancelled' | 'decisions' | 'instructions' | 'input'> & Partial<Pick<RunState, 'reviews' | 'corrections' | 'standing' | 'definition' | 'handedBack' | 'executor'>>, facts: StatusFacts = {}): RunStatus {
  const waits = waitsOf(s, facts)
  const names = facts.names ?? {}
  const ctl = s.control
  if (s.handedBack) { const t = s.handedBack.to; return status('handed-back', 'Handed back', `to ${t.project}/${t.workflow}/${t.run}`, 'muted', [], { detail: `${s.handedBack.from} answered ${s.handedBack.question} "there": the request was made again in ${t.project}/${t.workflow}/${t.run}` }) }
  if (s.cancelled) return status('cancelled', 'Cancelled', short(s.cancelled.reason), 'muted', [], { detail: s.cancelled.reason })
  if (ctl.attempt) {
    if (ctl.stop) return status('stopping', 'Stopping', `Stop requested by ${ctl.stop.by}`, 'warn', waits, { detail: ctl.stop.reason })
    const doing = s.execution.active.map(id => names[id] ?? id)
    return status('working', 'Working', doing.length ? `On ${list(doing)}` : 'Between steps', 'working', waits)
  }
  if (ctl.hold) {
    const h = ctl.hold
    const hold = { kind: h.kind, cause: h.cause ?? null, reason: h.reason, since: h.since, by: h.by }
    if (h.kind === 'stopped') return status('paused', 'Paused', short(h.reason) || `by ${h.by}`, 'held', waits, { hold, detail: `Stopped by ${h.by}: ${h.reason}` })
    // failure_farming p2: handed to a person — what they must do, and what runs afterwards.
    if (h.handoff) return status('waiting', 'Needs a person', short(h.handoff.needs, 80), 'waiting', waits, { hold, detail: `${h.handoff.to} must act: ${h.handoff.needs}${h.handoff.then ? `. Afterwards: ${h.handoff.then}` : ''} (handed over by ${h.handoff.by}; ${causeText(h.cause, h.reason, names)})` })
    // fixes/run-status-gaps: a recovery is on it — not a run nobody looks at.
    const rc = facts.recovery
    if (rc) return status(h.kind === 'unknown' ? 'unknown' : 'interrupted', 'Recovering', `${rc.run} ${rc.state === 'working' ? 'is on it' : 'is queued for it'}`, 'queued', waits, { hold, detail: `${causeText(h.cause, h.reason, names)}: ${h.reason}` })
    return status(h.kind === 'unknown' ? 'unknown' : 'interrupted', h.kind === 'unknown' ? 'Unknown' : 'Interrupted', causeText(h.cause, h.reason, names), 'held', waits, { hold, detail: h.reason })
  }
  // p18: a standing conductor whose room is closed is finalized until it reopens.
  if (s.execution.state === 'completed' && s.standing?.state === 'closed') return status('closed', 'Closed', 'Conversation closed; reopening continues this run', 'done', [], { detail: heldDetail(s) })
  if (s.execution.state === 'completed') {
    const d = s.decisions.at(-1)?.decision
    // improve_wfnode p1: finished work does not make a required expectation met.
    const unmet = s.definition ? expectationStates({ definition: s.definition, nodes: s.nodes }).filter(x => x.strength === 'required' && x.status === 'unmet') : []
    const reason = d === 'accepted' ? 'Result accepted' : d === 'rejected' ? 'Result rejected' : 'Every step completed'
    // fixes/run-status-gaps: done, but its work has not reached its branch.
    if (facts.delivery && d !== 'rejected') return status('done', 'Done', `${reason}; ${facts.delivery.problem}`, 'warn', [], { detail: facts.delivery.problem })
    if (unmet.length) return status('done', 'Done', `${reason}; required unmet: ${list(unmet.map(x => `${x.label} on ${names[x.node] ?? x.node}`))}`, 'warn', [])
    return status('done', 'Done', reason, 'done', [])
  }
  const due = dueReason(s)
  if (facts.job) {
    const j = facts.job
    if (j.state === 'claimed') return status('queued', 'Starting', 'Its execution node took the job', 'queued', waits, { detail: due ?? j.reason ?? null })
    // improve_wfrun p4: what the job waits for is warden's decision, not a slot.
    if (j.decision === 'defer') return status('queued', 'Deferred', `By coordination${j.deferUntil ? `, until ${j.deferUntil.replace(/\.\d{3}Z$/, 'Z')}` : ''}${j.deferReason ? `: ${short(j.deferReason, 60)}` : ''}`, 'queued', waits, { detail: j.deferReason ?? due ?? j.reason ?? null })
    if (j.decision === 'start') return status('queued', 'Queued', 'Starts when its execution node next claims', 'queued', waits, { detail: due ?? j.reason ?? null })
    if (j.decision === null) return status('queued', 'Queued', 'Awaiting coordination\'s decision', 'queued', waits, { detail: due ?? j.reason ?? null })
    return status('queued', 'Queued', 'Waiting for its execution node', 'queued', waits, { detail: due ?? j.reason ?? null })
  }
  if (s.execution.state === 'not-started') return facts.job === null ? status('stalled', 'Not started', 'Nothing is queued to start it', 'warn', waits) : status('not-started', 'Not started', 'Waiting to be started', 'muted', waits)
  if (due) return facts.job === null
    ? status('stalled', 'Stalled', `${cap(due)}; nothing queued to continue it`, 'warn', waits, { detail: due })
    : status('due', 'Continuing', cap(due), 'queued', waits, { detail: due })
  // p17: everything but human reviews is done: the agent's work is
  // complete, and the run is not (its review is the person's).
  if (waits.length && waits.every(w => w.kind === 'review') && Object.entries(s.nodes).every(([id, n]) => n.state === 'completed' || n.state === 'cancelled' || waits.some(w => w.node === id))) {
    const open = waits.filter(w => w.target !== 'WFE')
    return status('waiting', 'Work complete', open.length ? `Awaiting human review${waits.length > 1 ? ` (${waits.length} rounds)` : ''}` : waits[0].text, open.length ? 'waiting' : 'queued', waits, { detail: waits.map(w => w.detail).join('; ') })
  }
  if (waits.length) {
    const order = ['person', 'review', 'delegation', 'external']
    const first = [...waits].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))[0]
    const more = waits.length - 1
    return status('waiting', 'Waiting', `${first.text}${more ? ` (+${more} more)` : ''}`, 'waiting', waits, { detail: waits.map(w => w.detail).join('; ') })
  }
  // p18: at rest between turns — not work, not stalled, no slot.
  if (s.execution.state === 'idle') return s.standing?.state === 'open'
    ? status('listening', 'Idle', 'Ready for the conversation\'s next message', 'muted', [], { detail: heldDetail(s) })
    : status('suspended', 'Suspended', 'Facilitation ended; nothing unsolicited comes to it', 'muted', [], { detail: heldDetail(s) })
  if (s.execution.failed.length) return status('failed', 'Failed', `${list(s.execution.failed.map(id => names[id] ?? id))} failed`, 'warn', [], { detail: s.execution.failed.map(id => s.nodes[id]?.failure?.reason ?? '').filter(Boolean).join('; ') || null })
  // failure_farming p2 (ch-0006): stopped, nothing failed, nothing held or asked — nobody is named to continue it.
  if (s.execution.state === 'stopped' && !s.control.hold) return status('stalled', 'Stopped', 'Nobody is named to continue it', 'warn', [], { detail: 'Nothing failed, runs, waits or is ready. Adjust what is left (agdev core run adjust, then resume) or cancel the run; Observer tells the owners after 30 minutes.' })
  return status('idle', 'Idle', 'Nothing to do now', 'muted', [])
}
