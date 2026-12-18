# Human review (workflow_editor p17)

A **human review** is a person's assessment of completed work, recorded
apart from any agent's acceptance of it. The run's agent prepares it on a
`review` node after its own review, and its work is done: the attempt ends,
the execution slot is free and no process waits. WFE then manages the
review for the person:

1. **Start review** — one action starts every presentation the review
   names, through each presentation's owning run, and shows them when they
   answer;
2. **Approve** — records the person's decision about exactly those
   revisions, then WFE stops what the review used, through each page's
   owner, and the work after the review continues by itself; or
3. **Request changes** — records the feedback, closes this round and hands
   the work back to the responsible agent, which appends work and a new
   review node.

Why: in workflow_editor fix6 trial A, ponderer accepted
misc/freework/run-007 itself (`accepts: parent`), told the child to stop
its page 23 s after the child presented it, and the person never had a
usable review. Agent review and early cleanup are allowed; what was missing
was a durable, person-controlled way to review the result later.

## Facts kept apart

| Fact | Record | Who |
| --- | --- | --- |
| An agent accepted a delegated result | the parent's `delegation.dispose satisfied` | the parent's agent |
| The work was handed to a person's review | `review.prepare` (round, summary, frozen subjects) | the run's agent (its attempt) |
| The person asked to see it | `review.start` | the person (browser, conversation, CLI) |
| What served it | `review.serve`, and the owning run's `presentation.observe` | WFE's host |
| The person's assessment | `review.decide` (approved, or changes with feedback) | the person, or an identified synthetic actor |
| Cleanup | `review.cleanup`, and the owning run's `presentation.observe stopped` | WFE's host |
| The agent read requested changes | `review.take-up` | the responsible agent |

None implies another. A Start review click is not a view and not an
approval; an approval is not permission to run agents, revise a workflow,
deploy or integrate anything (integration keeps its own rules,
[integration.md](integration.md)); a child's `run.decide`, a parent's
`dispose satisfied` and a review approval are three records. An agent's
own assessment is never recorded as the person's decision: `review.decide`
from an executing attempt (or another run's) is refused unless it relays
the person's own words (`because: answer:<q>` or `instruction:<i>`), and
then records the person as `by` and the agent as `relayed.by`.

## The node

```yaml
nodes:
  review:
    type: review
    name: Human review
    description: The person reviews the delivered figure.
edges:
  - {from: deliver, to: review}
```

- `review` is a node type of its own because no agent performs it: once
  prepared, its waiting, start, decision and cleanup are WFE's records.
  It is not a prompt convention on a talk or do node.
- Compiler `ag.wfe-compile.v5`: a review node gets no report step, and the
  final report follows the work before it (the nodes whose successors are
  all reviews), never the review itself. So the agent finishes its own work,
  final report included, and the run waits for the person alone. Graphs
  without review nodes compile exactly as under v4.
- A review node binds no repository (`review-repositories` warns) and is
  not a discussion activity.
- The node catalog's `human-review` template makes one; `agdev core nodes
  instantiate human-review --run <run> --after <node>` adds it to a run.
- **No agent starts, waits on or completes a review node.** `node.start`,
  `node.wait` and `node.complete` on one are refused (`review-node`) for new
  entries; records written before replay as they were. Only `review.prepare`
  opens it and only the round (approval with cleanup, or requested changes)
  ends it. A request from another agent does not change who reviews: the
  round waits for the person (the installation's one person: `onBehalfOf` or the named reviewer,
  recorded as that person whatever the spelling, [conversations.md](conversations.md#the-person-expo-p1-ex3)), never
  for the requesting agent. (double_layer_network: two runs had their agents
  complete the review node themselves and hand it to the requesting agent,
  so the person saw a finished review they never wrote.)
- **Unprepared is not the person's move.** Until `agdev core review prepare`
  records a round, the person has nothing to start. An attempt that ends
  with only unprepared review nodes ready is held `interrupted`, cause
  `review-unprepared`, and the executor resumes it once per review node
  with the steps. Prepare names at least one presentation, and a
  presentation is registered only from a running node, so completing the
  node that makes a review ready while the run has no presentation answers
  with the `review-unpresented` reminder: register while that node runs.
  (particlelives/freework/run-016: present launched a native app and
  completed with nothing registered; two attempts ended without a round, a
  recovery took it for the person's review, and the person was told the run
  waited for a resume.)
- **Agent review first (recommended).** The agent's own check is a node of
  its own, right before the human review: the catalog's `agent-review`
  example (a `do` node) opens each presentation the way the person will,
  compares it with the request and expectations, fixes what it can and
  records what it could not judge. Graph: `… → present → agent-review →
  human-review → cleanup`. It never replaces the human review.

## A routine review in a long task's cycle (situation_aware_workflow p1)

A review node marked `conditional` / `condition: routine-review` is evaluated by WFE once, when it
becomes ready (`review.condition`): in one-off work the person did not reserve it for (ensure_notification
p1), and in an ordinary cycle whose accepted manifest delegates the cycle's review, it is **skipped** — completed with the reason and evidence, no round, no person's decision,
no authority — and `review.prepare` on it is refused (`review-skipped`); otherwise it is **required**
and the round below applies. [cycles.md](cycles.md).

**The round's addressee** (ensure_notification p1). A round is prepared only on a review node that is the
person's (not skipped), so `review.prepare` addresses it to the installation's person and records its
`assignment` (`shared/assignment.ts`: basis `reserved`, `policy`, `workflow` or `delegation`, the reason, the
evidence, what it blocks, and `represented` — an agent's name the work was asked for, e.g. "Omni Agent for iwaag",
kept as provenance, never as the decider). A round that was addressed to an agent's name before that is corrected
with `agdev core review reassign <run> <rv> --because …` (open rounds only, guarded by state and seq; history kept).

## A round

`run.json` → `reviews.<rv>` (`rv1`, `rv2`, … per run; uid `<run uid>/<rv>`):

| Field | Content |
| --- | --- |
| `node`, `previous` | the review node; the round whose requested changes this one answers |
| `prepared` | `{at, by, attempt, seq}` — the agent that prepared it |
| `summary` | what was done and what to check (shown to the person first) |
| `responsible`, `reviewer` | the agent requested changes go back to; the person it waits for (the run's author or `onBehalfOf` unless named) |
| `subjects[]` | each `{n, workspace, project, workflow, run, creation, presentation, revision, title, delegation?, result?, repositories?}` |
| `state` | below |
| `starts[]` | every Start review request `{n, at, by, via, seq}` |
| `serving[]` | what the host found for the latest start, per subject: `available` with the instance and `started`/`reused`, or `failed` with why |
| `decision` | `{outcome, by, at, via, seq, feedback, subjects: [{n, revision}], synthetic?, relayed?}` |
| `cleanup` | `{state: pending/failed/done/handed, owner, results[], attempts}` |
| `continuation` | after requested changes: `{takenUp, addressed, during}` |
| `release` | after approval completed the round (p17 ex1): `{seq, at, during, unlocked, continued}` — below |

**Subjects are frozen when the round is prepared.** Each names its owning
run (workspace and creation-qualified identity), the presentation id and
its manifest revision, and what it represents: a delegated result (event,
manifest digest, child seq) and the trees of the owning run's repositories
then. A later child result or a later presentation never replaces them; it
is shown beside the round as newer material, and the person's decision is
about the frozen revisions only (`revisions` in the decision is checked
against them: `review-superseded`).

## States

| State | Meaning | Next |
| --- | --- | --- |
| `awaiting` | prepared; nothing serves it; no process waits | the person: Start review |
| `starting` | a start request is recorded; the host starts and verifies each subject | the host: `review.serve` |
| `reviewing` | every subject answered | the person: Approve or Request changes |
| `start-failed` | some subject did not start (named, with why); nothing is rebuilt or lost | the person: Start review again, or Request changes |
| `approved` | the decision is recorded once; cleanup is pending or failed | the host: stop and verify, retried |
| `complete` | cleanup verified; the node is completed | the run's agent, when the node's completion made work ready (below) |
| `changes-requested` | feedback recorded; the round and its node are closed | the responsible agent: take up, append work and a new review node |
| `cancelled` | the run was cancelled before a decision | the host: stop what the review started |

The review node waits on its round (`wait.on: {review: <rv>}`): on the
person while it is undecided, on WFE's cleanup once approved. The run's
situation is `awaiting-review`, its status **Work complete · Awaiting
human review** when everything else is done (then `Work complete ·
Approved · cleanup pending`). It is never the executor's move, never
stalled work, and an attempt that ends with only review waits ends
normally.

**Requested changes keep the run open.** The node completes with the
feedback as its outcome, but the run's execution stays `in-progress` while
the continuation is not addressed: its situation is `due` ("changes
requested in review rv1 by …"), a continuation job is queued (receipt
`review:<ws>/<wf>/<run>/<rv>`, again by reconcile and after an attempt that
ended while it arrived), and nothing announces a final success. It is
addressed by the first entry after which the run has work again — an
adjustment that adds nodes, a completed node started again, work recorded
as done, the same child asked again (`agdev core delegate revise --follow-up`), a
new round — or by `review.take-up --no-change` with why. An attempt that
ends leaving it unaddressed is held `interrupted` (`missed-review`), like a
correction. The rejected round stays in the record with its evidence; the
next round names it as `previous` and is reviewed on its own, with new
frozen subjects: an old approval never covers it.

**Feedback given as an instruction** (agdev_philosophy p7). The person
often answers a presentation by speaking about the work in the
conversation instead of opening the review: an instruction that reaches the
run (directly, or relayed by a delegating run's agent with `agdev core delegate
instruct --because instruction:<i>`) while a round is still undecided. Its
round's subjects are frozen, so rework presented afterwards is only *newer
material* beside it, and nobody would bring it to the person. The receiving
agent therefore decides the round first with those words (recorded as the
person's decision, `relayed.by` the agent): their acceptance with `wfe
review approve <run> <rv> --because instruction:<i>` — recorded without a
Start review while the round is `awaiting` or `start-failed`, since they saw
the work and said so — or their feedback with `agdev core review request-changes
<run> <rv> --feedback … --because instruction:<i>`, after which the
continuation above makes the new round. An `incorporate` ack of an
instruction that arrived after an undecided round was prepared is refused
(`review-undecided`) until the round is decided, unless the ack says why the
instruction does not concern it (`--not-review <why>`, kept as
`ack.notReview`). Asking about it (`clarify`) or sending it to a new run
needs neither.
(Why: particlelives/freework/run-019 rv1, 2026-11-23: the person's #705
reached the child as an instruction during rv1; the child redid the work,
presented p2 and ended; rv1 still waited on p1, the parent on the child.)
(ex2: particlelives/freework/run-023 rv1, the same day: the person's
"合格" (#749) reached the child as an instruction; only requested changes
were offered, an agent's approval needed a Start review, so the child did
the follow-up work without deciding the round and rv1 kept waiting.)

## After approval (p17 ex1)

Why: conversation `20261025-013759-jz8ebz`. gimmickimg/freework/run-013
had `present → review → cleanup`; its page served before the review and
was reused by it. Approval recorded cleanup `left` ("that run stops it"),
although that run was the review's own, so the page kept serving. The
round completed and `cleanup` became ready, but nothing queued it:
continuations existed only for requested changes. Recovery-agent resumed
the run 4.5 minutes later.

**Cleanup decides by ownership, not by how the review got the page.**
`reused` says the page was serving before; it is no exemption. For each
instance the round served:

| Found | Result | Serving afterwards |
| --- | --- | --- |
| another undecided (or handed) round uses it | `kept`, `owner` that round | yes, for it |
| the person asked to keep it (`agdev core present keep`) | `kept`, `owner` who stops it | yes |
| reused, owned by a **different** run still under way | `left`, `owner` that run | yes: that run serves it and stops it |
| otherwise — including the review's own run's page, started or reused | stopped and verified; `presentation.observe stopped` on the owning run | no |
| the stop could not be verified | `stop-failed`: the round stays `approved`, cleanup `failed`, retried by reconcile | — (owed) |

A `left` or `kept` result resolves the round's cleanup, but never reads as
stopped: the round's text is "Approved · complete · a page still serving
(for <owner>)", the review page shows the subject "Still serving for its
run · <owner>" or "Kept serving", and `agdev core review show` lists it under
`still serving`. A failed stop never completes the round and never asks the
person again.

**The work an approval made ready continues by itself.** When the cleanup
completes an approved round, the review node completes; the entry records
`release`:

- `unlocked`: the review node's successors that became ready;
- `during`: the attempt open at that moment, if any;
- `continued`: set by the first `attempt.begin` afterwards — that attempt
  owns the work from then on, with the ordinary rules (it is held
  `left-ready` if it ends leaving it).

The executor (`ExecStore.continue`, its `release` input) queues one ordinary `resume` for it, receipt
`review-approved:<ws>/<round uid>@<seq>` (the uid carries the run's
creation, the seq the completing entry). One rule decides for all three
deliveries:

1. the cleanup's callback, at once (browser, CLI, reconcile's retry);
2. the end of the attempt that was open meanwhile (`during`): that end is
   not `left-ready` because of the unlocked nodes — only its own ready
   work counts — and the continuation is queued after it;
3. reconcile, after a lost callback or queue write, from the run read
   again after its review host work.

It queues only when the run is not executing (an open attempt is
reassessed when it ends), not held (a resume picks the work up and its
attempt consumes the release), not cancelled and not completed, and the
release is not consumed. The job goes to the run's assigned node through
the ordinary queue (a remote worker claims it there); the browser acting
on the coordinator does not matter. A final review with no successors
makes nothing ready: the run completes on the host with no agent turn.

An explicit cleanup node after the review is still ordinary work: the run's
agent does it. When the review already stopped the page, `agdev core present stop`
reports it already stopped by the review's cleanup and succeeds. The brief
of the continuing attempt says the approval, what it made ready and what
the review stopped or left serving. The approval reopens nothing and asks
the person for nothing more.

Entries before p17 ex1 have no `release` flag and replay as they were
decided.

## Edges of the lifecycle

- **Stale actions.** A decided or cancelled round refuses another decision
  (`review-closed`); a decision naming other revisions than the round's is
  refused (`review-superseded`). A start while one is in progress is
  refused (`review-starting`); the host's result for an older start is
  refused (`review-stale`). The browser and the CLI always name the round.
- **Double clicks and retries** record one start (the second is refused or
  carries the same receipt) and never a decision.
- **Partial availability.** Approval requires `reviewing`: every subject
  available as last observed. A subject that cannot start is named in
  `start-failed` and never dropped from the round.
- **Service restart.** The round's state is durable. A round left
  `starting` is started again by reconcile (presentations already serving
  are reused, never duplicated); an approved round's cleanup is retried; a
  person returning to a `reviewing` round gets links resolved from the
  host's state now, and Start review again when an instance is gone.
- **Cancellation.** `run.cancel` closes undecided and approved rounds
  (`cancelled`); what their reviews started stays owned by WFE's
  cancellation cleanup (`cleanup.owner`) until verified stopped.
- **After requested changes**, the instances the review started are the
  responsible agent's (`cleanup: handed`): it may keep one for comparison
  or stop it (`agdev core review cleanup <run> <rv>`); the next round's approval
  stops what earlier rounds handed over and nobody stopped. No round leaves
  an unowned serving process.

- **Native subjects** (fixes/stall p7, [presentations.md](presentations.md)
  *Native presentations*). Start review names the display PC and lifetime
  (`--on`, `--hours`; the page shows them beside the button;
  defaults `present.json` `native`), recorded with the start
  (`starts[].native`). Each native subject opens there with the receipt
  `open:<round uid>:s<start>:n<subject>` and is `available` only after its
  app acknowledged its window (bounded by `native.readySeconds` plus the
  dispatch). The person closing the app shows the subject `closed`; the
  round and its answers stay, approval rules are unchanged (closing is not
  approval), and another Start review opens it again. Cleanup stops a
  native window through its worker and counts it stopped only when the
  worker verified the end; until then the round's cleanup is `failed` and
  retried, so completion happens once, after the cleanup is resolved.

## Operations

| Operation (`shared/run.ts`) | Who | Effect |
| --- | --- | --- |
| `review.prepare` | the run's agent (attempt) | resolves and freezes the subjects (file layer), opens the round; the node waits |
| `review.start` | person | a durable start request (with `native {worker, hours}` when it opens native subjects) |
| `review.serve` | WFE's host | what serves each subject for that start; `reviewing` or `start-failed` |
| `review.decide` | person (or relayed words) | approved (cleanup pending) or changes (round closed, continuation owed) |
| `review.cleanup` | WFE's host (or the responsible agent for handed instances) | what was stopped, kept or left (with `owner`); completes an approved round when verified, recording `release` (`release: true` entries) |
| `review.take-up` | the responsible agent (attempt) | the requested changes were read (`noChange`: nothing changes, with why) |

Error codes: `review-unknown`, `review-open`, `review-subjects`,
`review-state`, `review-starting`, `review-stale`, `review-closed`,
`review-unavailable`, `review-superseded`, `review-agent`, `review-undecided`.

## Reviews and deletion (fixes/longtask_board p3)

An open review round, and a presentation still available, keep a finished run from deletion ([storage.md](storage.md)
*Lifetime*). A settled review does not: it stays in the run's record, which outlives the folder on the default branch.

## Looked over together (expo p2)

A weaker fact than a review, kept apart from it: **the person looked over the
results of several finished runs together, on some occasion, without
assessing each one.** An expo closed by the person is one such occasion; a
demo day, a weekly read-through or a hand-over are others. The core does not
know what an expo is: the occasion is a free label.

| | |
| --- | --- |
| Record | `run.json` `lookedOver[]`: `{by, at, seq, occasion: {label, ref?}, via, service?, receipt?, relayed?}`, operation `run.look-over` |
| Who | the installation's person only. From a page or a project service (no attempt) it is recorded as the person, the service kept as `service`. From an executing attempt it is refused unless it relays the person's own words of **the attempt's own run** (`--because instruction:<i>` or `answer:<q>`); then `by` is the person and `relayed: {by, run, because}` the agent |
| Allowed on | a completed run; a cancelled or unfinished run is skipped with the reason |
| What it is not | not written into `reviews` or `decisions`; not an approval, not an acceptance of a delegated result, not permission to integrate. It changes no node, wakes nothing and queues nothing |
| One call, many runs | `POST api/look-over {runs: ["<project>/<workflow>/<run>", …], occasion: {label, ref?}, via?, receipt?}` or `agdev core run look-over <file|-> --occasion <label> [--ref …] [--receipt …]`. Each run is written under its own lock; the same receipt records nothing twice (`already`); the answer says per run `recorded`, `already` or `skipped` with why. One run that cannot be recorded does not fail the others. The generic `runs/<wf>/<run>/ops` route does not take it |

**The level** of a finished run is derived when it is read, never stored:
`reviewed` (a round a person approved) > `looked-over` > `none`. A synthetic
check (`--synthetic`) is not a person's review: the run counts as `none` and
is shown as "a synthetic check only". It is in WFE's run list (個別レビュー済み /
まとめて確認済み / 未確認) and run view, in `agdev core run list` and `--json`
(`level`, `levelOf`), and in the listing across projects:

```
agdev core runs finished --since <date> [--level none|looked-over|reviewed] [--project <id>] [--plumbing]
GET api/runs/finished?since=<date>&level=none&project=<id>
```

which answers every completed run that ended since the date, with its level
and, when looked over, on which occasion. Coordination's own runs are left out
unless asked. An agent asked to "prefer what I have not looked at yet" reads
this instead of every run.

