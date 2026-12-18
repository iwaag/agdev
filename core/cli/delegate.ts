// `agdev core delegate …` (p10, docs/delegation.md): a run's agent entrusts a
// delegate node's work to another managed workflow, reads what its child
// asks and delivers, answers it and judges the result. Thin over
// server/delegate.ts and the run operations; no command needs the service.
import { bindingLines, decisionLines } from '../shared/scopeChoice.ts'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { delegationState, latestResult, originText, pendingEvents, transferLines, type Delegation, type DelegationEvent } from '../shared/delegation.ts'
import { assessmentLines, type Assessment } from '../shared/assessment.ts'
import { activeTransfer, holderOf, lastClosedTransfer, placementLine, transferProgress, placementOf, profileFacts, relayLinks, profileLines, runKey, type BecauseRef, type RunRecord, type RunRef } from '../shared/run.ts'
import { readRun, resolveRef, runDir, runOp } from '../server/runs.ts'
import { assessDelegation } from '../server/delegate.ts'
import { runSpace } from '../server/runspace.ts'
import { RequestError } from '../server/workspace.ts'
import type { RunCli } from './run.ts'

const COMMON = `Common options: --by <name> (outside an attempt: who records; an executing
  attempt (WFE_ATTEMPT) records as the run's agent), --attempt <id> (default
  WFE_ATTEMPT), --receipt <id> (a retransmission is recorded once), --json,
  --workspace <id> (default: the workspace containing the current directory).
<run> is <workflow>/<run-id> of the delegating (parent) run; <d> is its
delegation id (d1, d2, …).`

export const DELEGATE_HELP: Record<string, string> = {
  request: `agdev core delegate request <run> <node> --request <file|-> [--original <file>] [--replaces <d>] [--run-profile <name>] [--node <worker>]

Entrusts the running delegate node's work to the workflow it names
(project/workflow in the run's definition). Before anything is written the
target is resolved to its one workspace on this host (an ambiguous or
missing one is refused, never guessed), checked to validate and to accept
requests (every workflow does unless it opts out: intake.requests: false, or
the older intake: {zulip: ""}), and
checked for cycles (its definitions delegating back here, or this run
descending from that workflow). A refusal is about that definition or this
host, not about whether the project takes work: agdev core request still reaches
the workflow, but as a plain request, so nothing brings its questions or its
result back to this run (front/converse/run-045). Then:
  Writes  delegations/<d>/request.md (your request, exactly as the child
          receives it) and delegations/<d>/original-input.md (the person's
          own words this run started from, or --original), and records the
          dispatch: the node waits on the delegation.
  Then    WFE delivers it directly: it creates the child run (found again
          by its receipt) and binds it; the child works in its worker's
          execution slot (one per worker). Nothing polls: end your attempt when
          only the child's work remains; its questions and its result resume
          this run.
  Ending  an attempt with any other node still recorded as running holds
          the run as interrupted, however normal the wait (front/converse/
          run-027: its talk node). Complete such a node when its own part is
          done, and give what is done with the child's result a node after
          the delegate node (agdev core run adjust; --completing completes the
          running node in the same change). The output names nodes still
          running.
Write the request for someone who knows nothing of this run: what is wanted,
the constraints, what you need back and in what form.
The output also shows (information, not a requirement) the target's current
node catalog expectations, who accepts its result (accepts) and that you
relay its questions and presentations to the person you act for. What the
child is actually given is frozen when it is created; its result is
assessed against that snapshot when it comes back (agdev core delegate show).
One delegation per delegate node at a time. To replace a failed or rejected
child, judge it first (dispose), then --replaces <d>. A retransmission of
the same request is recorded once.
--node <worker> (ch-0012 p1; docs/delegation.md *Requiring the child's worker*)
requires the execution node (worker) of this installation the child must be
performed on, as agdev core request --node does for a plain request. <node>
(the second argument) is the delegate node of this run's graph; --node is a
worker id (agdev core coordinate view lists them). Checked before anything is
written: an unknown worker, a delegate node targeting another installation,
or a target declared execution.copy: none with a remote worker is refused.
Recorded on the dispatch, frozen into the child's input.placement, kept by its
retries; coordination never moves the child elsewhere (only the owner amends
it: agdev core run assign … --amend). Not inherited by grandchildren, a
hand-back or a replacement (--replaces gets one only when given again).
Independent of --run-profile. A delivery that can no longer honour it (the
worker left the configuration) is refused and told to this run.
--run-profile <name> (agdev_core_redesign p12; docs/delegation.md *Choosing the
child's profile*) chooses the execution profile of this child alone: recorded
on the dispatch (and agdev core delegate show), frozen into the child's
input.runProfile, kept by its retries and corrections; the child chooses its
own children's profiles. Omit it to keep the defaults (the task's assignment,
the workflow's, the host's). It is never inherited from this run, and a
replacement (--replaces) gets one only when given again. Unknown names are
not guessed: a name no worker offers leaves the child waiting with the
reason (agdev core coordinate view --json lists workers[].profiles). The same
request again with another choice (or none) is refused as a conflict.
Refused for a delegate node targeting another installation. This is not
agdev core run start, which starts a node inside an existing run.
The target is the workflow as published on its project's default branch
(fetched now), whatever that project's workspace here holds; the dispatch
records that revision and the child is created from it (agdev core delegate targets
shows what is offered and ready).
Creating a workflow and running it are separate results (improve_wfrun p1:
gimmickimg's freework was asked to define partial-animation and to make a
scene; it made the scene itself, and partial-animation never ran). When both
are wanted, delegate the creation, check the new workflow with agdev core delegate
targets once that child's work is integrated, then delegate to it from a
delegate node naming it (agdev core run adjust). agdev core delegate show says which
workflow and revision a child actually ran.`,
  targets: `agdev core delegate targets [<project>[/<workflow>]]

What a delegate node can reach now: every project with a workspace here, each
workflow as published on its default branch (repository@commit, fetch state),
and whether a delegation to it would be delivered: it validates (the first
errors are shown), it accepts requests (intake), and the project has a
workspace here for the child's copy. "ready" means all three.
A workflow that is only in a workspace, not on the default branch, is not
offered. Reads only; the published side may be read from a cache up to 30 s
old, said as "recent".`,
  list: `agdev core delegate list <run>

The run's delegations: node, target, state (dispatching, working,
attention, answer-owed, delivering, awaiting-person, result, correcting,
stopped, satisfied, rejected, abandoned, orphaned), the child, and the facts
not yet taken up — or who has the next move when it is not simply the
child's (an answer or correction you owe, a delivery WFE owes with its cause
and age, a person asked for it). \`working\` says only that the child has the
move: its own record (agdev core run state <run> --workspace <its workspace>)
says what it does. Reads only.`,
  show: `agdev core delegate show <run> <d>

One delegation in full: the request and original by hash, the child (its
run and workspace), every relayed fact (questions with the documents or
deliverables they present, the result manifest, failures, holds, refusals),
your answers, instructions and correction requests each with what became of
it (applied at the child's seq, refused and why, pending or retrying with its
first blockage and next retry), the next moves that are not the child's, and
the disposition. Reads only.
With a result, its assessment (workflow_editor fix6): what the child's
records show as of that result beside what its frozen node catalog expects —
whether what it produced was presented, whether the person's own answer
about it is traceable (accepts: person), whether a page of it is still
serving — and what is unknown. The same checks come back as reminders when
you judge the result satisfied and when you report it.
It starts with the findings (or that there are none in what WFE checks),
then the child's claim (outcome, report) beside its records (files changed
and removed, outputs, report paths not in its copy), and ends with what WFE
cannot judge, as questions that fit the child's work (tidy p2): read the
files with agdev core delegate file before judging. A corrected result says which
correction it answers; an earlier judgement does not cover it.`,
  'take-up': `agdev core delegate take-up <run> <d> <n>...

Records that you read relayed facts n… of delegation <d> (agdev core delegate show).
The delegate node is running while you owe a move on it (an answer, a
judgment of the result, a decision on a stopped child) and waits on the child
otherwise. Taking up a result prints its assessment. Taking up tells the record you read
the facts; answering and disposing do not wait for it. An attempt that ends
with a fact it was started for not taken up is held as interrupted, like
work left ready, so recovery or the person looks at it.`,
  answer: `agdev core delegate answer <run> <d> <question> --answer <text> [--because answer:<q>[:<n>]]
agdev core delegate answer <run> <d> <question> --scope-from <your linked question>
agdev core delegate answer <run> <d> <question> --scope approve-all|decline-all|select --version <v> --digest <d> --event <seq> [--approve <key>]... [--decline <key>]...

fixes/stall p3: a child question bound to a scope proposal (delegate show lists
its exact keys, version, digest and event) is answered with a structured
decision, never words. From an agent's attempt, only a person's decision is
relayed: ask them with agdev core run ask <run> --relays <d>:<question> (the
same binding), then --scope-from that question once they chose; the person
stays the decider. --scope records the operator's own decision (no attempt).
The outcome is P1's: applied, refused (scope-answered: another decision won,
nothing owed; stale-proposal or scope-question-retired: the publisher asked
again, so withdraw your linked question and relay the new one; never resend),
or recorded and not yet confirmed.

Answers the child's question (its id, as the child asked it). A local child's
question is checked first, with the child's own validation: a question it
closed, a decided scope question, or a scope answer that is not one JSON block
naming every item of the current proposal by its exact key is refused, and
nothing is recorded. Otherwise the answer is recorded here and WFE applies it
to the child as the child's answer, from you (or from the person whose words
you relay with --because). The output says what became of it: applied (the
child's seq), refused by the child (why; exit status 1; a corrected answer is
owed when the question is still open), or recorded and not yet confirmed. The
delegate node waits again. When only a person can decide, ask them instead
(agdev core run ask <run> --to <person> --relays <d>:<question>).
  A question that agrees the child's plan, or anything else within this
  run's request, is yours to answer.
  A question that confirms the child's result (it presents deliverables) is
  an acceptance: when the delegate node says accepts: person, answer it only
  with your person's taken-up answer (--because answer:<q>); ask your person
  first with agdev core run ask. With accepts: parent you may accept it yourself.
  Read what a question presents first: agdev core delegate file <run> <d> <path>.
A retry with the same --receipt returns the recorded answer's current outcome.`,
  instruct: `agdev core delegate instruct <run> <d> --instruction <text> [--because answer:<q>[:<n>]|instruction:<i>]

Sends the child a further instruction (it is recorded as the child's
additional instruction, read at its next step; nothing running is
interrupted). --because when you relay your person's words.`,
  dispose: `agdev core delegate dispose <run> <d> --disposition satisfied|rejected|abandoned --note <text> [--event <n>] [--manifest <digest>] [--yes]

Judges the delegation, and closes it:
  satisfied  the child's latest result (its completed event, taken up)
             serves the request; the delegate node may complete now.
  rejected   that result does not serve it; replace the child (request
             --replaces <d>), fail the node, or ask your person.
  abandoned  no usable result will come (a failure, a cancellation, a
             delivery that never became a child); no result is needed.
To have the same child add what is missing instead, keep the delegation
open and return the result: agdev core delegate revise.
--event / --manifest name the result you assessed; a newer result, or one
returned for correction, is refused (never passed with --yes).
Before satisfied is recorded the result is assessed (agdev core delegate show):
when the child's records show something left out, WFE answers with
reminders and records nothing. Repair (revise, relay the person's actual
answer) and judge again, or give the same command with --yes when you judge
it right as it is (for this command only; a later report is assessed again).
This is your receipt of the result, not the child's acceptance (that is its
own decision, from its confirmation) and not your run's result decision.`,
  revise: `agdev core delegate revise <run> <d> --instruction <text> --reason <text> [--event <n>] [--manifest <digest>] [--evidence <what you checked>] [--because answer:<q>[:<n>]|instruction:<i> | --follow-up <rv> | --reopen]

Returns the child's current completed result to the same child for
correction (workflow_editor fix6), instead of closing the delegation:
  Records  the result returned (its event and manifest), why (--reason) and
           what the child is to add (--instruction); the delegate node
           waits again (state correcting).
  Then     WFE delivers it to the child, which records it as a
           correction; that reopens the completed
           child: its agent adds the missing work as new nodes (its ordinary
           adjustment) and performs it — completed work is kept, not
           repeated — and its next completion comes back as a new result
           to take up and assess.
The result must be the latest, taken up, and not already returned; the
child must be completed (not cancelled, failed or executing). A closed
delegation is not reopened: dispose rejected and --replaces is replacement.
Returning what the commissioned work left out is part of assessing it:
it needs nobody's go-ahead. Without --because or --follow-up the
correction is your own finding, recorded as yours; name what you
checked (--evidence: the file you read, the command you ran and its
output). Materially new work, or a change of what was asked, is the
person's to decide: ask them instead.
--reopen --evidence: a result you judged satisfied and now find
deficient (tidy p3). Your own finding reopens your own judgement of the
latest result: the satisfied disposition is kept in the record
(reopened, origin agent). Do not cite the person's words for it; a
go-ahead or an instruction is not their finding, and nothing here
records that anyone reviewed the result.
--because when the correction carries your person's words. Those words
also reopen a result you had judged satisfied (p18: the person asks later
for a change to what you accepted): the same child corrects it, and the
satisfied disposition is kept in the record (reopened).
--follow-up <rv> (p17): the person's human review <rv> of this child's
presentation asked for changes after you had judged the result satisfied.
The satisfied disposition is kept in the record (reopened) and the
delegation is open again for this child; the delegate node waits for the
corrected result. Name the person's feedback in --instruction. A child
that is cancelled, executing or whose workspace is unavailable is refused,
never reopened in appearance only.
Acceptances and integrations of the earlier result stay as they were; the
corrected result is accepted and integrated by the child's own rules.`,
  cancel: `agdev core delegate cancel <run> <d> --reason <text> [--because answer:<q>[:<n>]|instruction:<i>]

Cancels the delegation's child run, as its requester: its queued work is
dropped and a running attempt of it is stopped; its records, copy and
branch stay. This is the explicit act: holding or cancelling your own run
never cancels the child. The cancellation comes back as a relayed fact;
then judge the delegation (dispose --disposition abandoned).`,
  attribute: `agdev core delegate attribute <run> <d> <correction n> --origin agent|person|review --from <whose finding> --reason <evidence> --by <you>

Corrects, explicitly and later, whose finding a recorded correction
request was (tidy p3). The request keeps what it recorded (its from and
because); the attribution is appended beside it with who recorded it,
when and why, and readers show both. It sends nothing to the child, and
a correction is never a review of the result, whoever it is attributed to.`,
  verify: `agdev core delegate verify <run> <d> [--event <n>]

For a child on another installation (improve_multinodes p2): fetches the
commit the result names from the repository it names (Git only; nothing
else of that installation is read) and hashes each report and artifact the
manifest records as committed there. VERIFIED: the bytes match; DIFFERS or
MISSING: they do not, or the path is not in the commit; NOT VERIFIABLE: the
manifest records it as not committed (its hash is the child's claim), or the
commit cannot be fetched. Exit 1 when something differs or is missing, or
nothing could be fetched. The manifest's digest alone is never verification.`,
  file: `agdev core delegate file <run> <d> <path> [--out <file>]

Prints a file of the child's working copy (a path of the child's project,
as its questions and result name it), or copies it to --out. Says whether
its bytes are the ones the delegation's facts recorded (by hash).`,
  inspect: `agdev core delegate inspect <run> <d> [--item <answer:N|instruction:N|revision:N>] [--json]

The transfer evidence of one delegation as Observer sees it (fixes/stall p2,
docs/observation.md *Transfer evidence*): both runs' UIDs and sequence
numbers, the child's binding, both runs' jobs and holds, linked person
questions, and per item its receipt, queue place, journal facts, application
on the child, the outcome told to the parent, the child's take-up and any
independent settlement — and the one repair the evidence allows
(journal-from-child, relay, retry, continue-child, continue-parent or none,
with what remains). Reads only. No item's words.`,
  repair: `agdev core delegate repair <run> <d> --item <item> --incident <id> --reason <text>
      --child <child uid> --receipt <item receipt> --parent-seq <n> --child-seq <n> [--json]

The recovery role's guarded repair of ONE item (fixes/stall p2,
docs/delegation.md *Repairing a stalled transfer*). Only the open attempt of a
recovery run that Observer assigned this incident on this run may repair
(WFE_ATTEMPT, or --attempt); a name alone grants nothing. Under the
delegation's lock both records and the journal are read again; a changed
binding, receipt or sequence number returns the fresh evidence and writes
nothing. Then the one operation the evidence allows: rebuild the journal from
the child's receipt, tell the parent a settled outcome under its existing
receipt, retry the same payload under its receipt (the child validates it),
or ask the scheduler to continue the child or the parent. Anything else
(a settled question, a competing decision, a hold, an ambiguous effect) is
refused with the evidence. Recorded under repair:<incident>:<receipt>; a
repeat returns the recorded outcome. It never writes an answer, lifts a hold
or publishes anything. Stop after it: Observer verifies the outcome.`,
  sync: `agdev core delegate sync [--retry]

Relays what every bound child recorded to its parent now, delivers what
open local delegations owe their children (the executor's reconcile does
both by itself) and queues the parents' continuations. Safe to repeat.
An item the child cannot apply for a reason that does not change (a closed
question, an invalid choice) is refused, told to the parent, and the next
item goes on; any other failure is retried in order with backoff (the
items after it wait) and, after 12 attempts, left for a person: --retry
tries waiting and exhausted items now (fixes/stall p1). agdev core delegate
show <run> <d> says each item's outcome.`,
}

export const DELEGATE_INDEX = `agdev core delegate <subcommand> … (p10: entrusting a delegate node's work to another workflow)

  request <run> <node> --request <file>   dispatch the delegate node's request
  list <run>                              the run's delegations and their state
  show <run> <d>                          one delegation: child, facts, answers
  take-up <run> <d> <n>...                record that you read relayed facts
  answer <run> <d> <q> --answer <text>    answer the child's question
  instruct <run> <d> --instruction <text> send the child a further instruction
  dispose <run> <d> --disposition …       judge the result (satisfied / rejected / abandoned)
  revise <run> <d> --instruction <text>   return the result to the same child for correction
  cancel <run> <d> --reason <text>        cancel the child run (an explicit act of its own)
  attribute <run> <d> <n> --origin …      correct later whose finding correction request <n> was
  file <run> <d> <path>                   read a file the child presents
  verify <run> <d> [--event <n>]          a remote result: fetch its commit and check the manifest's hashes
  inspect <run> <d> [--item <item>]       the transfer evidence Observer sees, and the repair it allows
  repair <run> <d> --item … --incident …  the recovery role's guarded repair of one item
  targets [<project>[/<workflow>]]        published workflows a delegation can reach, and whether each is ready
  sync                                    relay children's facts now

Contract: core/docs/delegation.md. Details: agdev core delegate help <subcommand>.`

function eventLines(e: DelegationEvent): string[] {
  const out = [`  ${String(e.n).padStart(2)}. ${e.type}${e.question ? ` ${e.question}` : ''}${e.confirms ? ' (confirms the result)' : e.plan ? ' (agrees the plan)' : ''}${e.to ? ` to ${e.to}` : ''} — ${e.takenUp ? `taken up by ${e.takenUp.by}` : e.wakes ? 'NOT TAKEN UP' : 'recorded'} (child seq ${e.child.seq}, ${e.at})`]
  for (const l of e.text.split('\n')) if (l.trim()) out.push(`      ${l}`)
  if (e.document) out.push(`      document: ${e.document.path} (${e.document.sha256.slice(0, 12)}, ${e.document.bytes} bytes)`)
  for (const f of e.subject ?? []) out.push(`      presents: ${f.path} (${f.sha256.slice(0, 12)}, ${f.bytes} bytes)`)
  if (e.presentation) out.push(`      presentation ${e.presentation.id} (revision ${e.presentation.revision.slice(7, 19)})`)
  if (e.manifest) {
    const m = e.manifest
    out.push(`      result manifest ${m.digest.slice(7, 19)}: execution ${m.execution}${m.decision ? `, decision ${m.decision.decision} by ${m.decision.by}` : ', no decision'}${m.branch ? `, branch ${m.branch}` : ''}`)
    if (m.outcome) out.push(`      outcome: ${m.outcome}`)
    for (const f of [...(m.report ? [m.report] : []), ...m.artifacts]) out.push(`      ${f === m.report ? 'report' : 'artifact'}: ${f.path} (${f.sha256.slice(0, 12)}, ${f.bytes} bytes${f.commit ? `, in ${f.commit.slice(0, 10)}` : ', not committed yet'})`)
  }
  return out
}

// The agdev link's view of a remote delegation (improve_multinodes p1).
// The link's view of a remote delegation (improve_multinodes p2): delivery
// and acceptance, each operation and its receipt, the latest observation of
// the remote run with its freshness, what waits, what is kept aside.
export function linkLines(l: import('../server/peerlink.ts').LinkView): string[] {
  const o = l.observed
  return [
    `  link: request ${l.request} to ${l.peer} — delivery: ${l.delivery}; acceptance: ${l.acceptance}`,
    `  remote run: ${l.remoteRun ?? 'none yet'}${l.remoteUrl ? ` (${l.remoteUrl})` : ''}; ${l.freshness}${o ? `; last observed ${o.execution}${o.cancelled ? ', cancelled' : ''}${o.attempt ? ', an attempt open' : ''}${o.hold ? `, held (${o.hold})` : ''}, seq ${o.seq}${o.questions.length ? `, open questions ${o.questions.join(', ')}` : ''}${o.corrections.length ? `, open corrections ${o.corrections.join(', ')}` : ''} (told ${o.told ?? '?'})` : ''}`,
    `  the other installation applies: ${l.capabilities.join(', ') || 'nothing beyond peer/1 (answers, instructions, corrections and cancellation are refused here)'}`,
    ...l.operations.map(x => { const n = x.id.split(':').slice(2).join(''); return `  sent ${x.kind}${n ? ` ${n}` : ''}: ${x.delivery}; ${x.outcome}` }),
    ...l.waiting.map(w => `  waiting: ${w}`),
    ...l.kept.map(k => `  kept aside: ${k}`),
    ...(l.problem ? [`  link problem: ${l.problem}`] : []),
  ]
}

async function peerLink(store: import('../server/delegate.ts').DelegateStore, d: Delegation) {
  if (!store.ctx.exec) return null
  const { PeerStore, selfInstance } = await import('../server/peerlink.ts')
  const self = selfInstance(store.ctx.area)
  if (!self) return null
  const s = new PeerStore({ area: store.ctx.area, registryFile: store.ctx.registryFile, exec: store.ctx.exec })
  try { return s.linkOf(d, self) } finally { s.close() }
}

function outcomeWords(o: import('../server/delegate.ts').ItemOutcome): string {
  switch (o.outcome) {
    case 'applied': return `applied at child seq ${o.childSeq}${o.relay === 'pending' ? ' (not yet told here)' : ''}`
    case 'refused': return `REFUSED by the child${o.code ? ` (${o.code})` : ''}${o.correction === true ? ', a correction is owed' : o.correction === false ? ', settled' : ''}`
    case 'retired': return `not delivered (${o.reason ?? 'settled first'})`
    case 'pending': return o.blocker ? `pending, blocked by ${o.blocker.item}` : 'pending (not attempted yet)'
    default: return `${o.outcome.toUpperCase()}: ${o.attempts} attempt(s) since ${o.firstBlocked} (${o.code ?? 'no code'})${o.nextRetry ? `, next ${o.nextRetry}` : ''}`
  }
}
export function describeDelegation(d: Delegation, rec: RunRecord, assessment?: Assessment | null, outcomes: import('../server/delegate.ts').ItemOutcome[] = []): string[] {
  const oc = (item: string) => { const o = outcomes.find(x => x.item === item); return o ? ` — ${outcomeWords(o)}` : '' }
  const undelivered = new Set(outcomes.filter(o => ['retrying', 'exhausted'].includes(o.outcome) || (o.outcome === 'pending' && !!o.blocker)).map(o => o.item))
  const lines = transferLines(d, relayLinks(rec), rec.executor.name, { undelivered })
  return [
    `Delegation ${d.id} (${d.uid}) from node ${d.node} to ${d.target.project}/${d.target.workflow}${d.target.source ? ` at ${d.target.source.repository}@${d.target.source.commit.slice(0, 10)}` : ''} (${d.target.instance ? `installation ${d.target.instance}` : `workspace ${d.target.workspace}`}): ${delegationState(d, relayLinks(rec), { undelivered })}`,
    `  request: ${d.request.path} (${d.request.sha256.slice(0, 12)})${d.original ? `; original: ${d.original.path}` : ''}; requester ${d.requester}${d.onBehalfOf ? ` for ${d.onBehalfOf}` : ''}; result acceptance: ${d.accepts === 'parent' ? 'this run\'s agent may accept' : 'the person\'s (relay their answer)'}`,
    `  dispatched ${d.dispatched.at} by ${d.dispatched.by}${d.predecessor ? `, replacing ${d.predecessor}` : ''}`,
    d.child?.instance ? `  child: ${d.child.project} ${d.child.workflow}/${d.child.run} (${d.child.uid}) on installation ${d.child.instance}${d.child.url ? ` — ${d.child.url}` : ''}; its record is that installation's` : d.target.instance ? '  child: none yet (agdev core peer status shows the delivery and whether it was accepted)' : d.child ? `  child: ${d.child.project} ${d.child.workflow}/${d.child.run} (${d.child.uid}) in workspace ${d.child.workspace}${d.transport && 'route' in d.transport && d.transport.route === 'direct' ? `; created directly by WFE (receipt ${d.transport.delivery})` : d.transport && !('route' in d.transport) ? `; bound from Zulip request post ${d.transport.message} in #${d.transport.stream} › ${d.transport.topic} (retired route)` : ''}` : d.delivery === 'direct' ? '  child: none yet (WFE delivers it directly: the next reconcile, or agdev core delegate sync)' : '  child: none — dispatched on the retired notifier → intake route; nothing delivers it now (judge or abandon it)',
    // workflow_oriented p3: children handed back before the current one.
    ...(d.previous ?? []).map(x => `  handed back: ${x.project} ${x.workflow}/${x.run} (${x.uid}); the request went on in the child above`),
    ...(d.target.instance ? [] : [`  delivery: ${d.rerouted ? `notifier post → intake (retired) until seq ${d.rerouted.seq}, then direct (WFE; rerouted ${d.rerouted.at} by ${d.rerouted.by}: ${d.rerouted.reason.replace(/\s+/g, ' ').slice(0, 120)})` : d.delivery === 'direct' ? 'direct (WFE)' : 'notifier post → intake (the retired route it was dispatched on; nothing is delivered for it now)'}`]),
    ...(d.events.length ? ['  facts relayed:', ...d.events.flatMap(eventLines)] : ['  facts relayed: none yet']),
    ...(() => { const m = latestResult(d)?.manifest?.remote; return m ? [`  remote result: ${m.repository ?? 'repository unknown'} @ ${m.commit ?? 'commit unknown'} — ${m.published === true ? 'published on its run branch' : m.published === false ? 'NOT on its published run branch' : 'publication unknown'}; ${m.integrated ? 'integrated there' : 'not integrated there'}; accepting it here is this run's disposition`] : [] })(),
    ...d.answers.map(a => `  answer ${a.n} to ${a.question} from ${a.from}${a.from !== a.by ? ` (relayed by ${a.by})` : ''} at ${a.at}${oc(`answer:${a.n}`)}: ${a.text.replace(/\s+/g, ' ').slice(0, 200)}`),
    ...d.instructions.map(a => `  instruction ${a.n} from ${a.from} at ${a.at}${oc(`instruction:${a.n}`)}: ${a.text.replace(/\s+/g, ' ').slice(0, 200)}`),
    ...(d.revisions ?? []).map(r => `  correction request ${r.n} (returns result event ${r.event}${r.manifest ? `, manifest ${r.manifest.slice(7, 19)}` : ''}) at ${r.at}${oc(`revision:${r.n}`)}, ${originText(r, d)}: ${r.instruction.replace(/\s+/g, ' ').slice(0, 200)} — because: ${r.reason.replace(/\s+/g, ' ').slice(0, 160)}`),
    ...(d.reopened ?? []).map(x => `  reopened at ${x.at} by ${x.by}: the ${x.disposition.kind} judgement of event ${x.disposition.event ?? '—'} (${x.disposition.by}) set aside — ${x.review ? `human review ${x.review} asked for changes` : x.because ? `${x.because.from}'s words` : `${x.by}'s own finding${x.evidence ? ` (checked: ${x.evidence.replace(/\s+/g, ' ').slice(0, 160)})` : ''}`}`),
    d.disposition ? `  judged ${d.disposition.kind} by ${d.disposition.by} at ${d.disposition.at}${d.disposition.manifest ? ` (manifest ${d.disposition.manifest.slice(7, 19)})` : ''}: ${d.disposition.note}` : d.closed ? `  closed: ${d.closed.reason}` : '',
    ...(rec.nodes[d.node] ? [`  node ${d.node}: ${rec.nodes[d.node].state}${rec.nodes[d.node].wait ? `; next move: ${lines[0] && !pendingEvents(d).length ? `${lines[0].who} (${lines[0].text})` : holderOf(rec, d.node)}` : ''}`] : []),
    // fixes/stall p1: who acts next on what is not simply the child's (a busy sibling never hides it).
    ...(lines.length ? ['  next moves:', ...lines.map(t => `   - ${t.who}: ${t.text} (since ${t.since})${t.item ? oc(t.item) : ''}`)] : []),
    ...(assessment ? assessmentLines(assessment) : []),
  ].filter(Boolean)
}

// Published workflows a delegation can reach and whether a request to each
// would be delivered (improve_wfrun p1): it validates, accepts requests and
// its project has a workspace here. workflow_oriented p1: the rows are those of
// `agdev core workflows` (server/workflowChoice.ts), with what each serves.
async function targets(c: RunCli, store: import('../server/delegate.ts').DelegateStore, which?: string): Promise<number> {
  const access = store.ctx.exec?.ctx.gitea ? store.ctx.exec.accessContext() : undefined
  if (!access) throw c.refused('published workflows are read from Gitea, which is not configured here')
  const [project, workflow] = (which ?? '').split('/')
  const { loadRegistry } = await import('../server/registry.ts')
  const { projectChoice } = await import('../server/workflowChoice.ts')
  const reg = await loadRegistry(store.ctx.registryFile)
  const projects = [...new Set(reg.workspaces.map(w => w.project).filter((p): p is string => !!p))].filter(p => !project || p === project).sort()
  if (project && !projects.length) throw c.refused(`project ${project} has no workspace on this host, so a delegation cannot create its child here`)
  const rows: Record<string, unknown>[] = []
  const lines: string[] = []
  for (const p of projects) {
    const pc = await projectChoice(access, reg.workspaces.find(w => w.project === p)!, { validate: true })
    if (pc.problem || !pc.source) { lines.push(`${p}: ${pc.problem ?? 'published workflows cannot be read'}`); rows.push({ project: p, problem: pc.problem ?? null }); continue }
    const src = pc.source
    lines.push(`${p}  ${src.repository}@${src.commit.slice(0, 10)} (${src.branch}, ${src.fetch.state} ${src.fetch.at})`)
    const shown = pc.workflows.filter(w => !workflow || w.id === workflow || w.file === `${workflow}.yaml`)
    if (workflow && !shown.length) lines.push(`  ${workflow}: not on the default branch at this revision`)
    for (const w of shown) {
      lines.push(`  ${(w.id ?? w.file).padEnd(24)} ${w.ready ? 'ready' : 'NOT READY'}  valid: ${w.problem ? `unreadable (${w.problem})` : w.errors.length ? `${w.errors.length} error${w.errors.length === 1 ? '' : 's'} — ${w.errors.slice(0, 2).map(i => i.message).join('; ')}` : 'yes'}; requests: ${w.requests ? 'yes' : 'opted out'}${w.own ? '' : `; shared r${w.shared?.revision}`}`)
      if (w.requests) lines.push(`  ${' '.repeat(24)} serves: ${w.serves ? w.serves.when : '(does not say)'}`)
      rows.push({ project: p, workflow: w.id, file: w.file, source: src, ready: w.ready, problem: w.problem, errors: w.errors, intake: w.requests, serves: w.serves, own: w.own })
    }
  }
  if (!workflow) lines.push('', 'Which is for what, with the fragments and what to do when nothing fits: agdev core workflows <project>.')
  c.out(lines.join('\n') || 'No project with a workspace here.', { targets: rows })
  return 0
}

export async function delegateCommand(c: RunCli): Promise<number> {
  const [sub, ...args] = c.positional
  if (!sub || sub === 'help') {
    const topic = args[0]
    console.log(topic && DELEGATE_HELP[topic] ? `${DELEGATE_HELP[topic]}\n\n${COMMON}` : DELEGATE_INDEX)
    return topic && !DELEGATE_HELP[topic] ? 2 : 0
  }
  if (!DELEGATE_HELP[sub]) throw c.usage(`no delegate subcommand "${sub}" (see: agdev core delegate help)`)
  if (c.flag('help')) { console.log(`${DELEGATE_HELP[sub]}\n\n${COMMON}`); return 0 }
  const store = c.exec().delegate
  const wrap = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f() } catch (e) {
      if (e instanceof RequestError) throw c.refused(e.message, e.detail)
      throw e
    }
  }
  if (sub === 'sync') {
    // cluster_teamwork p4: and what open direct delegations owe their children.
    const notes = await wrap(async () => [...await store.rebuild(), ...await store.relay(), ...await store.deliver({ manual: c.flag('retry'), quiet: false })])
    c.out(notes.join('\n') || 'Nothing new to relay or deliver.', { ok: true, notes })
    return 0
  }
  if (sub === 'targets') return targets(c, store, args[0]) // needs no workspace of the caller's
  const ws = await c.workspace()
  const ref = async (): Promise<RunRef> => {
    if (!args[0]) throw c.usage('<run> is required')
    return wrap(() => resolveRef(ws, args[0]))
  }
  const attempt = c.opt('attempt') ?? process.env.WFE_ATTEMPT ?? undefined
  const by = c.opt('by')
  const receipt = c.opt('receipt')
  const record = async (r: RunRef) => {
    const rec = (await wrap(async () => readRun(await runSpace(ws, r), r))).record
    if (!rec) throw c.refused(`run ${runKey(r)} cannot be read`)
    return rec
  }
  // Who records: the same rules as agdev core run (an attempt records as the
  // run's agent; outside one, a host-performed run needs --by).
  const recorder = (rec: RunRecord) => {
    if (attempt) {
      if (by?.trim() && by.trim() !== rec.executor.name) throw c.refused(`this process is attempt ${attempt} of ${rec.executor.name}; it records as ${rec.executor.name}, not as ${by.trim()} (name your person's words with --because)`)
      return rec.executor.name
    }
    if (!by?.trim() && rec.executor.host) throw c.refused(`who records this? Pass --by <your name>: run ${rec.workflow}/${rec.run} is performed by ${rec.executor.name} on the execution host, and only its executing attempt records under that name.`)
    return by?.trim() || undefined
  }
  const because = (): BecauseRef | undefined => {
    const v = c.opt('because')
    if (!v) return undefined
    const m = /^(answer|instruction):([a-z0-9]+)(?::(\d+))?$/.exec(v)
    if (!m) throw c.usage('--because is answer:<question>[:<answer index>] or instruction:<instruction id>')
    return m[1] === 'answer' ? { kind: 'answer', question: m[2], ...(m[3] ? { answer: Number(m[3]) } : {}) } : { kind: 'instruction', instruction: m[2] }
  }
  const meta = () => ({ ...(attempt ? { attempt } : {}), ...(receipt ? { receipt } : {}) })
  const need = (k: string, what: string) => { const v = c.opt(k); if (!v?.trim()) throw c.usage(`--${k} is required: ${what}`); return v }
  const delegation = (rec: RunRecord, id: string | undefined) => {
    if (!id) throw c.usage('<d> is required (d1, d2, …; agdev core delegate list <run>)')
    const d = rec.delegations?.[id]
    if (!d) throw c.refused(`run ${rec.workflow}/${rec.run} has no delegation ${id}${rec.delegations ? ` (it has ${Object.keys(rec.delegations).join(', ')})` : ''}`)
    return d
  }
  const after = (rec: RunRecord, d: Delegation, what: string, outcome?: import('../server/delegate.ts').ItemOutcome) => {
    const n = rec.nodes[d.node]
    const refused = outcome?.outcome === 'refused'
    c.out([what, `Delegation ${d.id}: ${delegationState(d, relayLinks(rec))}; node ${d.node} is ${n?.state}${n?.wait ? ` (next move: ${holderOf(rec, d.node)})` : ''}.`].join('\n'), { ok: !refused, ref: runKey(rec), seq: rec.seq, delegation: d, ...(outcome ? { outcome } : {}) })
    return refused ? 1 : 0
  }
  // fixes/stall p1: what became of the item just recorded, read again after its immediate delivery — applied (with
  // the child's seq), refused (why, and whether a correction is owed), or recorded and not yet confirmed. Never more.
  const itemResult = async (r: RunRef, d: Delegation, item: string, what: string, checked?: string): Promise<number> => {
    const rec = await record(r)
    const nd = rec.delegations![d.id]
    if (nd.target.instance) return after(rec, nd, `${what}; it goes to ${nd.target.instance} over the agdev link, which records it on its run and says so (agdev core delegate show: link operations). Refused there, it comes back as answer-refused.`)
    const o = store.outcomeOf(nd, item)
    const child = nd.child ? `${nd.child.workflow}/${nd.child.run}` : 'the child'
    const text = o.outcome === 'applied' ? `${what}; applied to ${child} at its seq ${o.childSeq} (receipt ${o.receipt}). The child's executor takes it up; its own record says when.`
      : o.outcome === 'refused' ? `${what}, but the child refused it${o.code ? ` (${o.code})` : ''}: ${(o.reason ?? '').replace(/^.*? was not applied to the child: /, '')}\nNothing was applied. ${o.correction === false ? 'Nothing more is needed for it: the question is settled on the child.' : 'A corrected item is owed: send it again in the form the refusal names.'}`
      : o.outcome === 'retired' ? `${what}; not delivered: ${o.reason}`
      : `${what}; recorded, not yet confirmed on ${child}: ${o.outcome === 'pending' ? (o.blocker ? `${o.blocker.item} blocks it (${o.blocker.code ?? 'no code'}, since ${o.blocker.since})` : 'WFE delivers it at the next reconcile') : `${o.outcome}, ${o.attempts} attempt(s) since ${o.firstBlocked} (${o.code ?? 'no code'}); ${o.next}`}. agdev core delegate show ${runKey(r)} ${d.id} says what became of it.`
    return after(rec, nd, `${text}${checked ? `\n(${checked}.)` : ''}`, o)
  }
  switch (sub) {
    case 'request': {
      const r = await ref()
      const node = args[1]
      if (!node) throw c.usage('<node> is required: the running delegate node')
      const file = need('request', 'the request text (a file, or - for stdin)')
      const text = readFileSync(file === '-' ? 0 : resolve(file), 'utf8')
      const original = c.opt('original') ? readFileSync(resolve(c.opt('original')!), 'utf8') : undefined
      // agdev_core_redesign p12: the child's own execution profile, checked before anything is written.
      let runProfile: string | undefined
      try { runProfile = (await import('./common.ts')).runProfileOf(c.opts('run-profile')) } catch (e) { throw c.usage((e as Error).message) }
      // ch-0012 p1: the worker the child must run on (a worker id, not a graph node).
      const workers = c.opts('node') ?? []
      if (workers.length > 1) throw c.usage('--node is given once: the worker the child must be performed on')
      const worker = workers[0]?.trim() || undefined
      const rec = await record(r)
      const res = await wrap(() => store.dispatch(ws, r, node, { request: text, original, predecessor: c.opt('replaces'), by: recorder(rec), via: 'cli', ...(runProfile ? { runProfile } : {}), ...(worker ? { worker } : {}), ...meta() }))
      const context = res.duplicate ? [] : await dispatchContext(store, res.delegation)
      // workflow_oriented p1: what the chosen workflow serves, and the target project's others.
      const access = store.ctx.exec?.ctx.gitea ? store.ctx.exec.accessContext() : undefined
      if (access && !res.duplicate && !res.delegation.target.instance) context.push(...await (await import('../server/workflowChoice.ts')).choiceNote(access, res.delegation.target.project, res.delegation.target.workflow, { delegated: true }))
      const running = res.record.execution.active
      const next = running.length
        ? `Still recorded as running: ${running.join(', ')}. Ending the attempt now would hold this run as interrupted: complete ${running.length === 1 ? 'it' : 'them'} (or fail, or wait on something) first; work that needs the child's result belongs in a node after ${node}.`
        : 'When only the child\'s work remains, end your attempt: its questions and its result resume this run.'
      // workflow_oriented p3 ex1: a workflow with a consultation may ask where the request belongs; that
      // question is the requester's to answer when it comes, not in the request (misc/freework/run-033).
      const consults = access && !res.duplicate && !res.delegation.target.instance ? await (await import('../server/workflowChoice.ts')).workflowDetails(access, res.delegation.target.project, res.delegation.target.workflow).then(d => d.nodes.some(n => n.type === 'workflow__talk'), () => false) : false
      const ask = consults ? `\n${res.delegation.target.project}/${res.delegation.target.workflow} has a consultation: the child may ask you where this request belongs (there or here). Answer it when it comes, with the requester's words; an answer written into the request in advance means it is never asked.` : ''
      return after(res.record, res.delegation, `${res.duplicate ? 'Already dispatched (same request); nothing changed.' : `Dispatched ${res.delegation.id}: ${node} → ${res.delegation.target.project}/${res.delegation.target.workflow} (workspace ${res.delegation.target.workspace}).`} WFE creates and binds the child directly.${res.notes.length ? `\n${res.notes.join('\n')}` : ''}${context.length ? `\n${context.join('\n')}` : ''}\n${next}${ask}`)
    }
    case 'list': {
      const rec = await record(await ref())
      const all = Object.values(rec.delegations ?? {})
      // fixes/stall p1: the state says who has the move (answer-owed, delivering, awaiting-person); a failing
      // delivery is named with its cause and age — `working` alone never stands for a stuck transfer.
      const links = relayLinks(rec)
      const facts = (() => { try { return store.deliveryFacts(rec) } catch { return {} as ReturnType<typeof store.deliveryFacts> } })()
      const { undeliveredOf } = await import('../server/delegate.ts')
      const note = (d: Delegation) => { const t = transferLines(d, links, rec.executor.name, { undelivered: undeliveredOf(facts, d.id) })[0]; if (!t) return ''; const f = t.item ? facts[d.id]?.[t.item] : undefined; return `  — ${t.who}: ${t.text}${f && f.outcome !== 'pending' ? ` [${f.outcome}${f.code ? ` ${f.code}` : ''}${f.firstBlocked ? ` since ${f.firstBlocked}` : ''}]` : ''}` }
      c.out(all.length ? all.map(d => `${d.id}  ${d.node.padEnd(16)} → ${`${d.target.project}/${d.target.workflow}`.padEnd(24)} ${delegationState(d, links, { undelivered: undeliveredOf(facts, d.id) }).padEnd(15)} ${d.child ? `${d.child.workflow}/${d.child.run}` : '(no child yet)'}${pendingEvents(d).length ? `  — ${pendingEvents(d).map(e => `${e.type} #${e.n}`).join(', ')} not taken up` : note(d)}`).join('\n') : 'No delegations.', { ref: runKey(rec), delegations: all.map(d => ({ ...d, state: delegationState(d, links, { undelivered: undeliveredOf(facts, d.id) }), transfers: transferLines(d, links, rec.executor.name, { undelivered: undeliveredOf(facts, d.id) }), deliveries: facts[d.id] ?? {} })) })
      return 0
    }
    case 'show': {
      const rec = await record(await ref())
      const d = delegation(rec, args[1])
      const a = latestResult(d) ? await wrap(() => assessDelegation(store, rec, d)) : null
      const link = d.target.instance ? await peerLink(store, d) : null
      // agdev_core_redesign p12: the child's requested profile beside what its latest attempt ran on.
      const childProfile = d.child && !d.child.instance ? await (async () => {
        const cws = await store.workspace(d.child!.workspace)
        const cref = { workflow: d.child!.workflow, run: d.child!.run }
        const crec = (await readRun(await runSpace(cws, cref), cref)).record
        return crec ? profileFacts(crec) : null
      })().catch(() => null) : null
      // ch-0012 p1: the worker required for the child, and where the child is (constraint and current worker).
      const childPlacement = d.child && !d.child.instance ? await (async () => {
        const cws = await store.workspace(d.child!.workspace)
        const cref = { workflow: d.child!.workflow, run: d.child!.run }
        const crec = (await readRun(await runSpace(cws, cref), cref)).record
        return crec ? placementOf(crec) : null
      })().catch(() => null) : null
      // ch-0012 p4: the child's transfer, if it moves (never rebinds the child: the delegation stays with the same run).
      const childTransfer = d.child && !d.child.instance ? await (async () => {
        const cws = await store.workspace(d.child!.workspace)
        const cref = { workflow: d.child!.workflow, run: d.child!.run }
        const crec = (await readRun(await runSpace(cws, cref), cref)).record
        const t = crec ? activeTransfer(crec) ?? lastClosedTransfer(crec) : null
        return crec && t ? transferProgress(crec, t) : null
      })().catch(() => null) : null
      const placementText = [...(d.worker ? [`  worker required for the child: ${d.worker} (by ${d.dispatched.by} at ${d.dispatched.at}; the child's alone)`] : d.target.instance ? [] : ['  worker required for the child: none (the installation places it; coordination may move it)']),
        ...(childPlacement ? [`  child: ${placementLine(childPlacement)}`] : []),
        ...(childTransfer ? [`  child transfer ${childTransfer.id}: ${childTransfer.node} ${childTransfer.from} → ${childTransfer.to} — ${childTransfer.phase.toUpperCase()}${childTransfer.since ? ` since ${childTransfer.since}` : ''}; ${childTransfer.open ? `waits for: ${childTransfer.blocker}; next: ${childTransfer.next}` : childTransfer.confirmed}`] : [])]
      const profileText = [...placementText, ...(d.runProfile ? [`  run profile requested for the child: ${d.runProfile} (by ${d.dispatched.by} at ${d.dispatched.at}; the child's alone)`] : d.target.instance ? [] : ['  run profile requested for the child: none (the child follows its task, workflow or host default)']),
        ...(childProfile ? profileLines(childProfile).filter(l => !l.startsWith('Run profile requested')).map(l => `  child: ${l}`) : [])]
      const { itemsOf } = await import('../server/delegate.ts')
      const outcomes = d.delivery === 'direct' && !d.target.instance ? itemsOf(d).map(it => store.outcomeOf(d, it.item)) : []
      // fixes/stall p3: each bound child question's exact choices, and the decision recorded here for it.
      const bound = [...new Map(d.events.filter(e => e.type === 'question' && e.scope).map(e => [e.question!, e])).values()]
      const scopeText = bound.flatMap(e => [`  ${e.question} is bound:`, ...bindingLines(e.scope!, '    '), ...d.answers.filter(x => x.question === e.question && x.scope).flatMap(x => [`    answer ${x.n}:`, ...decisionLines(x.scope!, '      ')])])
      c.out([...describeDelegation(d, rec, a, outcomes), ...scopeText, ...profileText, ...(link ? linkLines(link) : [])].join('\n'), { ref: runKey(rec), delegation: { ...d, state: delegationState(d, relayLinks(rec)) }, transfers: transferLines(d, relayLinks(rec), rec.executor.name), items: outcomes, assessment: a, ...(childProfile ? { childProfile } : {}), ...(childPlacement ? { childPlacement } : {}), ...(childTransfer ? { childTransfer } : {}), ...(link ? { link } : {}) })
      return 0
    }
    case 'inspect': {
      const r = await ref()
      const id = args[1]
      if (!id) throw c.usage('<d> is required (d1, d2, …; agdev core delegate list <run>)')
      const ev = await wrap(() => store.inspect(ws, r, id, { ...(c.opt('item') ? { item: c.opt('item')! } : {}) }))
      c.out(inspectLines(ev).join('\n'), { ok: true, ref: runKey(r), delegation: id, ...ev })
      return 0
    }
    case 'repair': {
      const r = await ref()
      const id = args[1]
      if (!id) throw c.usage('<d> is required')
      const incident = need('incident', 'the Observer incident you were assigned')
      const seq = (k: string) => { const v = Number(need(k, 'the sequence number of the evidence you acted on')); if (!Number.isInteger(v)) throw c.usage(`--${k} is a sequence number`); return v }
      const actor = await wrap(() => store.recoveryActor(attempt, incident, { workspace: ws.reg.id, ref: r }))
      const res = await wrap(() => store.repair(ws, r, id, { item: need('item', 'answer:N, instruction:N or revision:N'), incident, reason: need('reason', 'what you checked'), childUid: need('child', 'the bound child\'s uid'), receipt: need('receipt', 'the item\'s receipt'), parentSeq: seq('parent-seq'), childSeq: seq('child-seq'), actor }))
      const head = res.recorded && !res.written && res.state !== 'refused' ? `Repair ${res.receipt} was already recorded: ${res.operation} → ${res.outcome}.` : res.state === 'refused' && !res.recorded ? `Nothing was written (${res.outcome}): ${res.detail}` : `Repair ${res.receipt}: ${res.operation} → ${res.outcome}.`
      c.out([head, ...(res.recorded ? res.detail.split('\n').map(l => `  ${l}`) : []), ...(res.remaining ? [`Remaining: ${res.remaining}`] : []), 'Fresh evidence:', ...inspectLines(res.evidence).map(l => `  ${l}`), 'Stop here: Observer verifies the outcome from a later observation.'].join('\n'), { ok: res.state !== 'refused', ...res })
      return res.state === 'refused' ? 1 : 0
    }
    case 'take-up': {
      const r = await ref()
      const rec = await record(r)
      const d = delegation(rec, args[1])
      const ns = args.slice(2).map(Number)
      if (!ns.length || ns.some(n => !Number.isInteger(n) || n < 1)) throw c.usage('<n>... is required: the fact numbers (agdev core delegate show)')
      const res = await wrap(async () => runOp(await runSpace(ws, r), r, { op: 'delegation.take-up', delegation: d.id, events: ns, notices: 'owed', ...meta() } as never, { by: recorder(rec), via: 'cli' }))
      // A result taken up comes with its assessment (fix6), once, with the take-up.
      const nd = res.record.delegations![d.id]
      const result = nd.events.find(e => ns.includes(e.n) && e.type === 'completed' && e.n === latestResult(nd)?.n)
      const a = result && !res.duplicate ? await wrap(() => assessDelegation(store, res.record, nd, result)) : null
      // workflow_oriented p2 (from ponderer's conduct guide; cluster_building p1, agdev-PC conduct/run-077):
      // said where it happens, to every parent, instead of in one project's guide.
      const { owedAnswers } = await import('../shared/delegation.ts')
      const { relayLinks } = await import('../shared/run.ts')
      const owedNow = owedAnswers(nd, relayLinks(res.record))
      const asked = owedNow.filter(o => !o.refused && ns.includes(o.event)).map(o => o.question)
      const corrections = owedNow.filter(o => o.refused && nd.events.some(e => ns.includes(e.n) && e.type === 'answer-refused' && e.answer === o.refused!.answer))
      const questionLine = asked.length && !res.duplicate ? [`${asked.join(', ')} ${asked.length === 1 ? 'is a question' : 'are questions'} of the child: taking it up does not answer it. Answer with agdev core delegate answer ${runKey(r)} ${d.id} <q> --answer … (also when the child only presents its graph and says it proceeds: "agreed, go on" is an answer). While the answer is owed your node is running; an attempt that ends so is held interrupted, and the child's next question then wakes nobody. Once answered, the node waits again and you may end the attempt.`] : []
      const correctionLine = corrections.length && !res.duplicate ? corrections.map(o => `Your answer ${o.refused!.answer} to ${o.question} was refused${o.refused!.code ? ` (${o.refused!.code})` : ''} and ${o.question} is still open on the child: a corrected answer is owed. Answer again in the form the refusal names (agdev core delegate answer ${runKey(r)} ${d.id} ${o.question} --answer …), or ask the person with agdev core run ask ${runKey(r)} --to <person> --relays ${d.id}:${o.question}. Until then your node is running.`) : []
      return after(res.record, nd, [res.duplicate ? 'Already recorded (same receipt); nothing changed.' : `Taken up: ${ns.map(n => `#${n}`).join(', ')} of ${d.id}.`, ...questionLine, ...correctionLine, ...(a ? [`Result event ${result!.n} of ${d.id}:`, ...assessmentLines(a), nextAfterAssessment(rec, d, a)] : [])].join('\n'))
    }
    case 'answer': {
      const r = await ref()
      const rec = await record(r)
      const d = delegation(rec, args[1])
      const q = args[2]
      if (!q) throw c.usage('<question> is required: the child\'s question id (q1, q2, …)')
      // fixes/stall p3: a bound question takes a structured decision: the person's, relayed (--scope-from), or the operator's.
      const scopeFrom = c.opt('scope-from'), scopeMode = c.opt('scope')
      const scope = scopeMode !== undefined ? { mode: scopeMode, version: c.opt('version'), digest: c.opt('digest'), event: c.opt('event') !== undefined ? Number(c.opt('event')) : undefined, ...(scopeMode === 'select' ? { approve: c.opts('approve'), decline: c.opts('decline') } : {}) } : undefined
      const text = scopeFrom || scope ? '' : need('answer', 'the answer text')
      const res = await wrap(() => store.answer(ws, r, d.id, q, text, { by: recorder(rec), via: 'cli', because: because(), ...meta(), ...(scopeFrom ? { scopeFrom } : {}), ...(scope ? { scope } : {}) }))
      const a = (scopeFrom || scope ? res.record.delegations![d.id].answers.filter(x => x.question === q).at(-1) : [...res.record.delegations![d.id].answers].reverse().find(x => x.question === q && x.text === text)) ?? res.record.delegations![d.id].answers.at(-1)!
      return itemResult(r, d, `answer:${a.n}`, `${res.duplicate ? 'Already recorded (same receipt): answer' : 'Answer'} ${a.n} to ${q} of ${d.id}`, res.checked)
    }
    case 'instruct': {
      const r = await ref()
      const rec = await record(r)
      const d = delegation(rec, args[1])
      const why = because()
      const res = await wrap(() => store.instruct(ws, r, d.id, need('instruction', 'the instruction'), { by: recorder(rec), via: 'cli', ...(why ? { because: why } : {}), ...meta() }))
      const ni = res.record.delegations![d.id].instructions.at(-1)!
      return itemResult(r, d, `instruction:${ni.n}`, `${res.duplicate ? 'Already recorded (same receipt): instruction' : 'Instruction'} ${ni.n} for ${d.id}`)
    }
    case 'dispose': {
      const r = await ref()
      const rec = await record(r)
      const d = delegation(rec, args[1])
      const kind = need('disposition', 'satisfied, rejected or abandoned')
      const ev = c.opt('event') !== undefined ? Number(c.opt('event')) : undefined
      const res = await wrap(() => store.dispose(ws, r, d.id, { disposition: kind, note: need('note', 'what you found'), event: ev, manifest: c.opt('manifest'), yes: c.flag('yes') }, { by: recorder(rec), via: 'cli', ...meta() }))
      return after(res.record, res.record.delegations![d.id], res.duplicate ? 'Already recorded (same receipt); nothing changed.' : `Delegation ${d.id} judged ${kind}.${kind === 'satisfied' ? ` Node ${d.node} may complete now (agdev core run complete).` : ''}`)
    }
    case 'revise': {
      const r = await ref()
      const rec = await record(r)
      const d = delegation(rec, args[1])
      const ev = c.opt('event') !== undefined ? Number(c.opt('event')) : undefined
      const res = await wrap(() => store.revise(ws, r, d.id, { instruction: need('instruction', 'what the child is to add or change'), reason: need('reason', 'why the result is returned'), event: ev, manifest: c.opt('manifest'), because: because(), ...(c.opt('follow-up') ? { followUp: c.opt('follow-up') } : {}), ...(c.flag('reopen') ? { reopen: true } : {}), ...(c.opt('evidence') ? { evidence: c.opt('evidence') } : {}) }, { by: recorder(rec), via: 'cli', ...meta() }))
      const rv = res.record.delegations![d.id].revisions?.at(-1)
      return itemResult(r, d, `revision:${rv!.n}`, `${res.duplicate ? 'Already recorded (same receipt): ' : ''}Result event ${rv?.event} of ${d.id} returned to the child for correction (request ${rv?.n}); once applied the child reopens, adds the work and completes again — its new result resumes this run. End your attempt when only the child's work remains`)
    }
    case 'attribute': {
      const r = await ref()
      const rec = await record(r)
      const d = delegation(rec, args[1])
      const n = Number(args[2])
      if (!Number.isInteger(n) || n < 1) throw c.usage('<correction n> is required (agdev core delegate show lists the correction requests)')
      const res = await wrap(async () => runOp(await runSpace(ws, r), r, { op: 'delegation.attribute', delegation: d.id, revision: n, origin: need('origin', 'agent, person or review'), from: need('from', 'whose finding it was'), reason: need('reason', 'the evidence for the attribution'), ...meta() } as never, { by: recorder(rec), via: 'cli' }))
      const rv = res.record.delegations![d.id].revisions?.find(x => x.n === n)
      c.out(`Correction request ${n} of ${d.id}: ${rv ? originText(rv) : '?'}.`, { ok: true, revision: rv })
      return 0
    }
    case 'cancel': {
      const r = await ref()
      const rec = await record(r)
      const d = delegation(rec, args[1])
      if (!d.child && !d.target.instance) throw c.refused(`delegation ${d.id} has no child yet; nothing to cancel (abandon it instead: dispose --disposition abandoned)`)
      const who = recorder(rec) ?? rec.executor.name
      const why = because()
      const reason = need('reason', 'why the child is cancelled')
      if (d.target.instance) {
        // improve_multinodes p2: the other installation cancels its own run.
        const res = await wrap(() => store.cancelRemote(ws, r, d.id, { reason: `${reason}${why ? ` (on ${why.kind === 'answer' ? `answer ${why.question}` : `instruction ${why.instruction}`} of ${rec.workflow}/${rec.run})` : ''}`, by: who }))
        c.out(res.duplicate ? `A cancellation of ${d.id}'s remote run was already asked (${res.state}); nothing new is sent.` : `Asked ${d.target.instance} to cancel ${d.child ? `${d.child.project} ${d.child.workflow}/${d.child.run}` : `the request (not accepted yet: it is refused when it arrives)`} over the agdev link. Its receipt says whether it was applied, is being applied (an attempt is stopped) or refused (for a run that completed first: its result stands); a cancellation comes back as a relayed fact. Then judge the delegation (dispose --disposition abandoned).`, { ok: true, cancel: res })
        return 0
      }
      const kid = d.child!
      const cws = await wrap(() => store.workspace(kid.workspace))
      const cref = { workflow: kid.workflow, run: kid.run }
      const child = await wrap(async () => (await readRun(await runSpace(cws, cref), cref)).record)
      if (child?.cancelled) throw c.refused(`the child ${cref.workflow}/${cref.run} is already cancelled (${child.cancelled.reason})`)
      const res = await wrap(() => c.exec().cancel(cws, cref, who, `cancelled by its requester ${who} (delegation ${d.uid}): ${reason}${why ? ` (on ${why.kind === 'answer' ? `answer ${why.question}` : `instruction ${why.instruction}`} of ${rec.workflow}/${rec.run})` : ''}`, 'delegation'))
      const notes = await wrap(() => store.relay())
      c.out([`Cancelled the child ${kid.project} ${cref.workflow}/${cref.run}.`, ...notes, 'Judge the delegation next: agdev core delegate dispose … --disposition abandoned.'].join('\n'), { ok: true, child: { ...cref, cancelled: res.record.cancelled }, notes })
      return 0
    }
    case 'verify': {
      const rec = await record(await ref())
      const d = delegation(rec, args[1])
      const ev = c.opt('event') !== undefined ? d.events.find(e => e.n === Number(c.opt('event'))) : latestResult(d)
      const r = await wrap(() => store.verifyRemote(d, ev))
      const counts = (k: string) => r.files.filter(f => f.status === k).length
      c.out([`${d.id} result event ${ev?.n ?? '?'}: ${r.detail}.`, ...r.files.map(f => `  ${f.status.toUpperCase().padEnd(12)} ${f.path} (${f.sha256.slice(0, 12)}) — ${f.detail}`),
        `${counts('verified')} verified, ${counts('differs')} differ, ${counts('missing')} missing, ${counts('unverifiable')} not verifiable by Git. Verified means: the bytes in the fetched commit hash as the manifest says; it says nothing about whether the content serves the request.`,
        ...(r.outputs.length ? ['Shared outputs the result names (against this host\'s share):', ...r.outputs.map(o => `  ${o.status.toUpperCase().padEnd(12)} ${o.id} ${o.ref} (${o.manifest.slice(0, 19)}…) — ${o.detail}`), 'Verified means: the folder\'s manifest is the one the result names and every file hashes as it says; an UNAVAILABLE share is not evidence of an absent output.'] : [])].join('\n'), r)
      return r.files.some(f => f.status === 'differs' || f.status === 'missing') || r.outputs.some(o => o.status === 'altered' || o.status === 'missing') || !r.available ? 1 : 0
    }
    case 'file': {
      const rec = await record(await ref())
      const d = delegation(rec, args[1])
      const path = args[2]
      if (!path) throw c.usage('<path> is required: a path of the child\'s project')
      const check = (sha: string, expected: string | null) => expected ? (expected === sha ? 'matches the recorded hash' : `DIFFERS from the recorded hash ${expected.slice(0, 12)} (changed since the child presented it)`) : 'not named by any recorded fact'
      if (c.opt('out')) {
        const r = await wrap(() => store.copyChildFile(d, path, resolve(c.opt('out')!)))
        c.out(`Copied ${r.path} (${r.bytes} bytes, ${r.sha256.slice(0, 12)}) to ${c.opt('out')}; ${check(r.sha256, r.expected)}.`, r)
        return 0
      }
      const r = await wrap(() => store.childFile(d, path))
      if (c.flag('json')) { c.out('', { path: r.path, sha256: r.sha256, expected: r.expected, bytes: r.bytes.length, text: r.bytes.toString('utf8') }); return 0 }
      process.stdout.write(r.bytes)
      console.error(`\n[${r.path}: ${r.bytes.length} bytes, ${r.sha256.slice(0, 12)}; ${check(r.sha256, r.expected)}]`)
      return 0
    }
  }
  return 2
}

// What a dispatch tells the parent (fix6): information, not a requirement —
// the target's catalog expectations now (a preview: the child freezes its own
// at creation), who accepts its result, and the parent's relay role.
async function dispatchContext(store: { ctx: { area: string } }, d: Delegation): Promise<string[]> {
  const { snapshotForRun } = await import('../server/nodeCatalog.ts')
  const snap = await snapshotForRun(store.ctx.area).catch(() => null)
  const out = [`For ${d.onBehalfOf ?? 'the person this run serves'}: ${d.accepts === 'person' ? `the child's result is theirs to accept (accepts: person) — relay their own answer, not yours` : 'this run\'s agent may accept the child\'s result (accepts: parent)'}. The child asks you, and presents to you; you relay its questions and presentations to them.`]
  if (snap?.state === 'supplied' && snap.snapshot.templates.length) {
    out.push(`The node catalog the child will be given, as it is now (${snap.snapshot.templates.length} template${snap.snapshot.templates.length === 1 ? '' : 's'}; its result is assessed against the snapshot it actually receives):`)
    for (const t of snap.snapshot.templates) out.push(`  - ${t.id} r${t.revision}: ${t.expectation.trim().split('\n').join(' ')}`)
  } else if (snap?.state === 'unavailable') out.push(`The node catalog cannot be read now (${snap.problem}).`)
  return out
}

// After an assessment shown at take-up: the parent's next moves (fix6).
function nextAfterAssessment(rec: RunRecord, d: Delegation, a: Assessment): string {
  const run = runKey(rec)
  const open = a.checks.filter(c => c.status !== 'ok')
  return open.length
    ? `Next: inspect what the child left out, then return it to the same child (agdev core delegate revise ${run} ${d.id} --instruction "…" --reason "…"), relay the person's actual answer, or judge it right as it is (dispose … --yes). Nothing here acts for the child.`
    : `Next: compare the claim with the files (to judge, above), then judge it (agdev core delegate dispose ${run} ${d.id} --disposition satisfied|rejected --note "what you checked"), or return it for correction (agdev core delegate revise).`
}

// Where a parent's delegation files are (for messages and the browser).
export const delegationDir = (r: RunRef, d: string) => `${runDir(r)}/delegations/${d}`

// fixes/stall p2: the transfer evidence in words (agdev core delegate inspect, and after a repair).
function inspectLines(ev: import('../server/delegate.ts').DeliveryEvidence & { proposals?: Record<string, import('../server/delegate.ts').RepairProposal> }): string[] {
  const out = [`scope ${ev.scope}; parent ${ev.parentUid} at seq ${ev.seqs.parent}; child ${ev.binding.childUid ?? 'none'} (${ev.binding.state}${ev.binding.problem ? `: ${ev.binding.problem}` : ''})${ev.seqs.child !== null ? ` at seq ${ev.seqs.child}` : ''}; journal ${ev.store}`,
    `jobs: parent ${ev.jobs.parent ? `${ev.jobs.parent.id} ${ev.jobs.parent.kind} ${ev.jobs.parent.state}` : 'none'}, child ${ev.jobs.child ? `${ev.jobs.child.id} ${ev.jobs.child.kind} ${ev.jobs.child.state}` : 'none'}; holds: parent ${ev.parent.hold?.kind ?? 'none'}, child ${ev.child?.hold?.kind ?? 'none'}; open attempts: parent ${ev.parent.attempt ?? 'none'}, child ${ev.child?.attempt ?? 'none'}`,
    `${ev.queued} item(s) without a delivery outcome${ev.head ? `, head ${ev.head}` : ''}${ev.personWaits.length ? `; asked of a person: ${ev.personWaits.map(w => `${w.childQuestion} in ${w.question} (${w.to})`).join(', ')}` : ''}`]
  for (const it of ev.items) {
    const j = it.journal
    out.push(`${it.item}${it.question ? ` (${it.question}, event ${it.questionEvent})` : ''}: receipt ${it.receipt}; recorded at parent seq ${it.recorded.parentSeq}${it.queue ? `, queue #${it.queue.position}${it.queue.head ? ' (head)' : ` behind ${it.queue.behind}`}` : ''}`,
      `    journal ${j.state}${j.attempts ? ` ×${j.attempts}` : ''}${j.code ? ` ${j.code}${j.permanent ? ' (permanent)' : ''}` : ''}${j.firstBlocked ? `, first blocked ${j.firstBlocked}` : ''}${j.nextRetry ? `, next ${j.nextRetry}` : ''}${j.exhausted ? ', EXHAUSTED' : ''}${j.relay ? `, relay ${j.relay}` : ''}${j.alerted ? `, owner alert ${j.alerted}` : ''}`,
      `    child: ${it.application.state}${it.application.childSeq ? ` at seq ${it.application.childSeq}` : ''}, take-up ${it.takeUp.state}; parent told: ${it.outcome.type ?? 'nothing'}${it.outcome.code ? ` (${it.outcome.code}${it.outcome.correction ? ', correction owed' : ''})` : ''}; settlement ${it.settlement.state}${it.obligation ? `; next: ${it.obligation.actor} (${it.obligation.why})` : ''}${it.resolved ? '; RESOLVED' : ''}`,
      ...it.repairs.map(r => `    repair ${r.receipt} by ${r.by}: ${r.operation} → ${r.outcome} (${r.at})`),
      ...(ev.proposals?.[it.item] ? [`    repair allowed: ${ev.proposals[it.item].operation} — ${ev.proposals[it.item].why}${ev.proposals[it.item].remaining ? `; remaining: ${ev.proposals[it.item].remaining}` : ''}`] : []))
  }
  return out
}
