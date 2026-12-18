# Observer over workflows (observer p3)

Observer watches workflow runs, not conversations. It reads WFE's observation
(`agdev core observe --json`, `core/docs/observation.md`),
decides mechanically what is moving, waiting or stopped, opens one incident
per interruption episode, asks a recovery recipient to investigate through
a WFE submission, and records a recovery only when later observations show useful
work. Front, `#front` conversations, traces and serving probes are not part
of it.

## Who does what

| Party | Responsibility | Never |
| --- | --- | --- |
| WFE | run state, validated transitions (`run.recover`), the observation | infers liveness from silence |
| Executor (autolab `wfexec`) | processes, the queue, heartbeat, reconcile | decides a recovery |
| warden (coordination runs, improve_wfrun p4) | which queued work starts where, and when a deferral is looked at again (WFE `docs/coordination.md`) | — Observer never admits or defers work |
| Observer | discovery, classification, incidents, assignment and delivery, verification, its own health; **one agreed exception**: `run.recover` by an agreed rule (below) | changes a run otherwise, resumes, accepts, kills |
| Recovery agent (runs of the recovery role's workflow, e.g. `warden/recover`) | investigates the evidence and decides: continue (`agdev core run recover`), repair the environment, or hand the question to a person | writes while the old attempt lives, replays side effects, accepts results |
| Person | holds, answers, cancellation, acceptance, anything outside the recovery authority | — |
| Watchdog (`agobserver.watchdog`, separate process) | Observer's loop and source freshness, the executor heartbeat, recovery backlog; for 90 s after its own start it does not judge a record older than that start (`starting`) | depends on Observer's process |

### Agreed automation (controllable_run p3 ex1)

A judgment moves from the recovery agent to Observer only by a person's agreement, recorded by warden's
`discuss-automation` workflow in `devdocs/automation/<id>.md`, and only while its setting exists in
`automation.toml` beside `workflow.toml` (`<state>/agobserver/`; the installer renders `workflow.toml`'s
`[recovery]` from roles.json but never touches this file). Read at every look; deleting an entry switches it off
for the next incident.

```toml
[left_ready]                                 # the agreement's observer.autoRecover.leftReady
agreement = "auto-left-ready-continue"       # warden devdocs/automation/auto-left-ready-continue.md
bad_limit = 3                                # bad endings that switch it off
review_after = 30                            # actions after which the owners are told a review is due
```

`left_ready` (`wfrecover.continue_by_rule`): for a new incident with no assignment, Observer continues the run
itself — `agdev core run recover --by observer-rule` with a fixed reason that names the agreement — instead of
submitting a recovery request, when **all** hold; otherwise the recovery agent is asked as before, and the
incident's event `rule-not-applied` says why:

- the hold's cause is `left-ready`, an executor's interruption (not a person's hold, no hand-off), the attempt
  exited cleanly, nothing is running, and it is the run's latest attempt;
- the run has no earlier recovery of any cause, no earlier `left-ready` incident, and no `run.resume` or
  `run.recover` by anyone but its own agent before the incident;
- no question of the run is open, no person placed it (a `run.assign` not by coordination, or a node the request
  named), and no checkpoint is unpublished or integration failed;
- every ready node is an agent's by its type in the run's definition (`study`, `do`, `delegate`); `talk`,
  `workflow__talk` and `review` are a person's. The name is not read.

Visible as: the assignment's recipient `rule:<agreement>`, route `rule`, actor `{by: rule, agreement}`; the
target's history `run.recover` by `observer-rule` with the agreement in its reason; the incident note
"Continued by rule". Verification is the same as for an agent's recovery. A `run.recover` the rule could not make
(`rule-refused`) asks the recovery agent at once. **Review:** `bad_limit` actions ending badly
(interrupted-again, held, manual, handed-off, stuck, no-action, or escalated) switch the rule off and tell the
owners once (`rule-off`); `review_after` actions tell them a review is due (`rule-review`).

## Classification

Each look classifies every observed run from its own facts. Elapsed time
makes a suspicion, never a verdict.

| Observation | Condition | Response |
| --- | --- | --- |
| `hold.human` (stopped), or an unanswered question to a person | `respected-hold`, `awaiting-person` | none; stays observed |
| `node.wait` on an external reference | `awaiting-external` | none; observed, with its age |
| an `interrupted` / `unknown` hold handed to a person (`hold.handoff`, `agdev core run handoff`, failure_farming p2) | `awaiting-person` (`handed-off`) | quiet; the owners are told once in the hand-off's words (`needs`, `then`; marker per run and hand-off entry), and the open incident on that episode closes `handed-off` with its assignments — no further recovery |
| `interrupted` / `unknown` hold, no recovery recorded for that attempt | `interrupted` | incident (family `attempt`) → recovery request. The fact leads with the hold's cause in a few words when the hold has one (project_migration p8 ex1: `talk left running at exit`, `d1 completed #1 not taken up`, `ended with nothing of its work recorded`, `process lost; outcome unconfirmed`), the sentence after it; `affected` names the children a missed fact concerns |
| an `interrupted` hold WFE handed off itself for a lost login (`hold.cause.kind = auth`, `handoff.by = wfe`; failure_farming p3) | `awaiting-person` (`handed-off`) | quiet; the owners are told **once per node and episode** in one message naming every run WFE holds there for it (marker `obs login <node> <episode>`; the episode is the node's health `since`, else the first hand-off's time). Nothing is assigned: WFE continues the runs when the node's login check passes |
| the same interruption (cause signature: its code and what it names; `process:<kind>` for an end of a known kind, failure_farming p3) after two recoveries in a row (`attempts.ends`) | `interrupted` (`repeated`) | incident (family `attempt`) told to the owners, not recovered a third time: another recovery would lift the hold without addressing its cause |
| an attempt open in the record, process gone or the attempt row ended | `lost-attempt` | grace for the executor's reconcile (180 s), then incident (family `attempt`) |
| an attempt alive with an open tool call inside its declared timeout (+60 s), or log/CPU advancing | `working` | none |
| an attempt alive with an open tool call past its declared timeout (+60 s) | `uncertain` (`tool-overrun`) | as below, suspected from the moment the bound passed |
| an attempt alive, log silent ≥ 900 s, no open tool call with a timeout, CPU not advancing | `uncertain` (`silent`) | suspected from the moment the silence crossed 900 s; judged by the local model 300 s later; `waiting` postpones (30 min, doubling to 2 h, only while the evidence digest still matches, at most 6 h in all); `stalled`/`unclear` are told to the owners at 900 s, never before a pending judgment; never a second writer |
| a node failed and nothing else runs (execution `stopped`) | `awaiting-person` (`failed`) | none: the failure is a record, the person decides |
| execution `stopped` with no failed node, no hold, no question and nobody named (`waiting.responsible: none`) — a delegated child too (failure_farming p2, ch-0006) | `unowned-stop` (family `continuation`, episode `seq:<n>`) | grace 1800 s, then told to the owners: the run, what is left, that nobody is named, the parent that waits for it (in `affected`), and `agdev core run adjust` / `agdev core run cancel`. Never sent to recovery: there is no hold for `agdev core run recover` to lift. Since cancelled nodes stopped blocking it should be rare; it is the net under that rule |
| an external wait past its declared `deadline` | `uncertain` (family `wait`) | told to the owners |
| ready work, an answer recorded and not taken up, or input no attempt was given (requested changes, a correction, an instruction after the last attempt) — also while a node of the run waits on someone else (fixes/run_selflock) — no hold, no attempt, no queued job | `unowned` | grace 180 s (the executor's reconcile re-queues answers), then incident (family `continuation`) → recovery request |
| a queued job behind a healthy executing attempt, or awaiting warden's decision, or deferred by warden inside its time (improve_wfrun p4: `queue.job.admission`) | `queued` (kind `awaiting-decision`, `deferred`, `admitted`) | none (a legitimate wait; the decision is warden's) |
| a deferral past its reconsideration time with no later decision (`deferUntil` passed, still `deferred`) | `uncertain` (`reconsideration-overdue`, family `coordination`) | told to the owners after 600 s (WFE's reconcile wakes warden itself within a minute); closes when a later decision admits or defers again |
| coordination turns ending without a decision while work awaits one (`coordination.stalled`), or jobs awaiting a decision for 900 s with no turn open or opening | `coordination-stalled` (family `coordination`, uid `coordination`) | one incident naming the waiting runs → owners at once (WFE already paused automatic turns; `agdev core coordinate wake`); closes when a turn decides again or nothing awaits |
| a coordination run's own interruption | `interrupted` (`[recovery] exempt` names `warden/coordinate`) | told to the owners, never sent to recovery: WFE's own path opens the next turn |
| a delegate node waiting on its child (workflow_editor p10; `waiting.responsible = delegation:<child uid>`) | `awaiting-delegation` | none, however long it lasts: the child is a run of its own with its own finding — its failure, hold, lost process or interruption is the child's incident, never a second one on the parent |
| a delegate node waiting on a child whose record cannot be read here (`delegations[].problem`) | `unobservable` (`child-unreadable`, family `observation`) | nothing concluded; told to the owners if it persists 30 min |
| a relayed child fact the parent has not taken up, no queued job | `unowned` | as any unowned continuation (recovery request) |
| a child fact that wakes the parent, not recorded on the parent for 300 s (`delegations[].unrelayed`) | `uncertain` (`relay-stalled`, family `delegation`) | told to the owners: the relay is WFE's, nothing a recovery agent can redo |
| a dispatch with no child (`delegation-unbound:`) whose request delivery failed, may have been posted, or is older than 900 s | `uncertain` (`unbound-dispatch`, family `delegation`) | told to the owners (`wfe notify deliveries`, `wfe intake status`) |
| a queued job the run's own state keeps from starting (`queue.job.blocked`: its context cannot be prepared) for 300 s | `queue-stalled` (kind `blocked`) | incident (family `queue`, episode the job id) → owners; WFE tries the job again every minute, and the incident closes when it is claimed (fixes/run_selflock) |
| an admitted job (or any job, without coordination), its worker healthy, not blocked, not claimed for 300 s | `queue-stalled` | incident (family `queue`) → owners (not implemented in code as of improve_wfrun p4: the coordination stall above and the executor outage cover the observed cases) |
| a worker whose agent login is lost (`workers[].health`, failure_farming p3) | `worker-login` (family `executor`) | told to the owners once per episode, the same message as for the runs WFE handed off for it (marker `obs login <node> <since>`); once more when the login is back (`obs login-back`). No incident: WFE keeps the node's work waiting and continues the handed-off runs itself |
| executor heartbeat older than 180 s | `executor-down` | one infrastructure incident naming every affected run → owners (independent route); no per-run requests |
| failed/attention checkpoint, failed/refused/attention integration | `publication` / `integration` | separate incident; recovery may retry publication, never re-run work or accept |
| `source.state` not ok, `ambiguous`, or the observation command failing | `unobservable` | observation problem recorded once; nothing concluded, nobody asked |
| completed or cancelled with nothing outstanding | `terminal` | an open incident closes with that outcome |

## Review policy findings (situation_aware_workflow p3, `wfpolicy.py`)

Beside the status classification, and independent of it (an expected person wait or a terminal status hides
nothing here), each look compares what the person agreed to review with what actually waits or finished:

| Candidate | Read from | Confirmed when |
| --- | --- | --- |
| `cycle-wait`: an ordinary cycle waits on the person | WFE `GET api/person/requests` (P2; its `sources` and `complete`), joined by the request ID to the owning run's record, and the runs it was delegated from | the policy frozen at the claim (`input.cycle`, here or carried by the delegating run) is `delegated`, no reserved point precedes the wait, and the wait is routine feedback: a round on a node the run added itself without `routine-review`, a `required` disposition without a reason the policy allows, or a question blocking a node about a delivered result with no instruction from the person before it |
| `missing-review`: a completed one-off result without the person's review | WFE `GET api/runs/finished` from a cursor (`kv.finished_cursor`, first pass `initial_days`, 1 h overlap, `per_pass` (300) runs a pass, every `finished_every` s), each run's record at its result sequence | the obligation (`obligations`, WFE `delivery.require`; or a `routine-review` node in its frozen graph) covers a presentation revision that no round decided by the person covers (here or a linked round elsewhere, `review_links`); a look-over, a synthetic or agent round, or a round on an earlier revision does not count; an open round is tracked, not a finding |

Verdicts (`policy_findings`, one row per occurrence with expected policy and basis, the observed event, affected
work): `confirmed`, `expected`, `undetermined` (no contemporaneous policy, a question not tied to blocked work, a
person's instruction before the wait, a pre-P3 request without graph evidence). A source that is failed or a record
that cannot be read is no verdict: the cursor stays before an unread run and nothing is opened or closed on absence.
Each pass is an event `policy-pass` (range, counts, unreadable workspaces, sources).

**Incidents.** A confirmed finding opens one incident `(run uid, policy, episode)`: `wait:<P2 request id>` or
`delivery:<obligation>@<result seq>`, kind `cycle-wait` / `missing-review`, condition `policy-mismatch`, never
recoverable by `run.recover`. It is journaled and submitted once to the recovery role's workflow (`agdev core submit`,
receipt `submission:Observer:<incident>:<n>`; warden's `agent/incidents.md` *Review policy findings* says what to
do). Repeated observations, restarts and retries find the same incident and receipt. Status verification skips it;
`wfpolicy` verifies it from the source records: a withdrawn question whose node went on → `corrected`; the person's
own answer or decision → `person-answered` / `person-decided`; a linked or own round open on the revision → event
`policy-review-offered` (state `verifying`), then decided → `reviewed`; a cancelled run → `cancelled`.
Settings: `[policy]` in `workflow.toml` (`enabled`, `api` — this installation's service base URL, written by
`agdevctl`; a malformed value stops the Observer at start; without it, legacy: the launcher's `WFE_PORT`, else 8098,
noted in the log — and the numbers above). Health: `policy.last` (the last pass's coverage).

## Delivery incidents (fixes/stall p2, `wfdelivery.py`)

A transfer between two runs (an answer, instruction or correction a parent recorded for its delegated child) is
watched beside the run classification and independently of it. The pass reads WFE's transfer evidence
(`delegations[].evidence`, core [observation.md](../../core/docs/observation.md) *Transfer evidence*) and keys its
findings by the transfer, never by the run. One parent can therefore have several incidents, and a busy sibling
delegation cannot hide a blocked one. The scope is open, local delegations that WFE delivers directly. Peer
delegations keep the agdev link's own freshness and acknowledgment rules.

Every unresolved item gets one verdict (`delivery_findings`, one row per delegation, child and item, with an event
when it changes):

| Facts | Verdict |
| --- | --- |
| A refusal the journal classifies as permanent is still being retried. The parent was told an item was applied that the child does not hold. A refusal settled with nothing owed while the child's question still waits. | incident `inconsistent` (`permanent-retried`, `applied-not-held`, `no-actor`), after a second look (`CONFIRM_GRACE`, 60 s) |
| The head item has no outcome past `relay_grace`, measured from its first blockage (or from its recording when it was never tried). The items behind it are listed in the head's finding. | incident `stalled-head` (`never-tried`, `retrying`) |
| The head item is exhausted. | incident `exhausted`, at once |
| A settled outcome is owed to the parent past `relay_grace` from when it became owed. | incident `relay-owed` |
| An applied item that the child neither took up nor has a job, open attempt or hold for, past `relay_grace` | incident `wake-missing` |
| The same refusal code was told twice for the same open question. | incident `repeated-refusal` (told to the owners, never repaired) |
| A refusal the parent can correct | `allowed`: the parent's normal correction |
| The child's (or, for a relay, the parent's) own run finding already owns the continuation: an attempt, queue, executor or continuation finding | `covered`, with the link to that incident; nothing competes with it |
| A linked person question for the item's question, a person's stop or hand-off on either run, a cancelled run | `respected` |
| The child cannot be read, is another run, or the journal is unavailable | `evidence-missing`: nothing is concluded, and the delegation's suspicions keep their first sight |

**Episodes.** An incident is `(parent uid, delivery, <delegation uid>|<child uid>|<anchor receipt>)`. The anchor is
the receipt of the item that first stalled. A correction of the same question (same question event) joins that
episode while it is open, and its receipt is kept as the successor to verify (`delivery_episodes.receipts`, event
`delivery-successor`). An unrelated question gets its own episode. Retries, a re-description, sibling progress,
missing data and a restart neither close the episode nor reset its clock: the clock is the record's first blockage,
and suspicions and incidents are durable.

**Assignment.** A recoverable delivery incident goes to the recovery role through the same path as any other
(`wfrecover`: journal, then `agdev core submit` under `submission:Observer:<incident>:<n>`, bounds, acknowledgement by
the bound run). The request (`delivery_request_text`) names both runs, the delegation, the item and its blocking
receipt, the journal facts and the `agdev core delegate inspect` command. It asks for the one repair `inspect`
allows (`agdev core delegate repair`, core [delegation.md](../../core/docs/delegation.md) *Repairing a stalled
transfer*) and to stop after it. Nothing is assigned while the executor is down, while assignments are paused, or for
a condition not seen in this look. A covered finding never gets its own incident. **Action** is a repair recorded
for this incident on one of the episode's items (`lrepairs`, read from the evidence or `inspect`). A repair is not a
`run.recover`. The assignment becomes `performed` (its actor: the repair receipt, who, the operation and its outcome),
and the incident becomes `verifying`. A recovery run that ends without a recorded repair is a hand-off, and one that
takes too long gets the next assignment or goes to the owners, as for other families.

**Verification** comes only from a later observation of the episode's current item (the anchor, or its latest
successor). The item comes from the run's evidence while it is unresolved; once it is not, from `agdev core delegate
inspect`.

| Seen | Outcome |
| --- | --- |
| The child took up that answer, acknowledged that instruction, or took up or addressed that correction | `restored` (a repair of ours on the episode), else `resumed` |
| The question was answered by anyone else (the Catalog page, another answer) | `settled-independently`: nothing is credited |
| Withdrawn by the child, the child ended, the item retired, the delegation judged or closed, a run cancelled | `withdrawn`, `child-ended`, `delegation-settled`, `cancelled` |
| A refusal with nothing owed | `refused-settled` |
| A person's stop or hand-off on either run | `handed-off` |
| A refusal the parent must correct | stays open (event `delivery-refusal-relayed`) until the corrected item, which becomes the successor to verify |
| The run not observed, the child unreadable, the journal unavailable | stays open (event `delivery-verification-pending`) |

An empty transfer list, a queued job or a recovery agent's report is never verification.

**The owners.** A delivery incident that a repair cannot change (`repeated-refusal`, `applied-not-held`,
`no-actor`), or one repaired but not verified within `verify_timeout`, is told to the owners once. The message names
both runs, the blocking receipt, the assignments and repairs already made, and the inspection command for the
decision left. It is filed through the failure-record flow (signature `delivery:<kind>:<project>/<workflow>`).

**Alert ownership.** WFE's P1 owner alert for a blocked transfer (an item exhausted after 12 tries, or an outcome not
told after 12 relays; event `delegation-delivery`, key the blocking receipt, `:relay` for the outcome) moves to Observer
when `<area>/delivery.json` says `{"alerts": "observer"}`. WFE reads the same file and then writes nothing. Observer
sends the alert from the evidence with the same event and key, once per blocking receipt. It skips a receipt whose
WFE alert was sent (`journal.alerted = sent`) and keeps a failed or routeless one eligible.

Status verification skips these incidents. The delivery pass assigns and verifies them itself. Settings:
`[delivery]` in `workflow.toml` (`enabled`, default true; `assign`), overridden by `delivery.toml` beside it. The
installer does not render that file, so a pause survives an activation. Health: `delivery` (`enabled`, `assign`, the
last pass's verdicts).

## Cleanup incidents (fixes/stall p6, `wfcleanup.py`)

A pass beside the others reads `managedProcesses` (core `docs/observation.md` *Managed process cleanup*). An episode is
`<worker>|<handle>|<launch>` (table `cleanup_episodes`, with the first due time and the scan generations that
confirmed it), so a new revision of the same launch is the same incident and a reused handle is another. The first due
time survives restarts and missing observations; a tracked episode missing from a look keeps its suspicion.

| Evidence | Verdict |
| --- | --- |
| a live instance with no stop due (an attempt process, a durable job between attempts or held, a reservation) | `respected` |
| a stop due within the worker's own window (its grace, two scans, one report) | `allowed` |
| still due after it, on a scan made after the window and confirmed by a later scan of another generation | `stop-overdue` (recoverable) |
| ended with cleanup failed or uncertain, survivors listed (0 or more) | `cleanup-failed` (recoverable at once) |
| survivors unreadable, a record unreadable, evidence not `ok` (stale, unavailable, unsupported, incomplete) | `evidence-missing`: withheld; an incident after 15 min, told to the owners once |
| ended with cleanup verified (whatever the work outcome) | `settled`: no assignment; result delivery stays its owner's |

**Assignment** (`[cleanup] assign`, or `cleanup.toml` beside the settings; off by default; `workers = [...]` limits it to validated workers) uses the recovery path
(one submission per incident, subject the owner run) with `cleanup_request_text`: inspect, request the one guarded
repair once, report the receipt, stop. Only with `ok` evidence and a healthy executor.

**Verification** needs a later inspection (a generation after the one the incident was opened on) of the same launch:

| Later evidence | Outcome |
| --- | --- |
| the worker's `repair` for this incident, `done`, result `verified`, a scan after its generation | `restored` (credited) |
| cleanup verified without our repair (reconciliation, an independent exit, a reboot) | `settled-independently` (nothing credited) |
| no stop due any more (a live instance) | `settled-independently` |
| a repair that ran but did not verify, a refused request (other than stale), no verification within `verify_timeout` | told to the owners once (signature `cleanup:<condition>:<worker>`), with the owner run, the instance, the evidence time, the blocker, what was tried and `agdev core process inspect <worker> <mp-id>`; never retried automatically |
| the instance absent, another launch, evidence not `ok`, the same scan | stays open (`cleanup-verification-pending`) |

A submitted request, an absent row, a repeated cached report or a finished recovery run closes nothing. Health:
`cleanup` (`enabled`, `assign`, the last pass's verdicts).

## Worker-transfer incidents (agdev ch-0012 p4, `wftransfer.py`)

A pass beside the others reads `runs[].transfers` (core `docs/observation.md` *Worker transfers*): the record's
obligation joined with the executor's index, source checkpoint, decisions, events, jobs, attempts and workers. Every
open transfer is judged, whatever the run classification returned first (a queued job, an open attempt or a hold
cannot hide it). It compares the obligation with those independent facts; the scheduler's own verdict
(`store.awaitingDecision`) is only quoted. The run classification names a run with an open transfer `transferring`
(quiet), so the transfer's continuation is never also an `unowned` continuation recovered by `run.recover`.

| Phase / evidence | Finding (`condition`) | Clock start | Grace | Owner | Permitted operation | Proof of recovery |
| --- | --- | --- | --- | --- | --- | --- |
| yielding, launched (attempt open) | — quiet; a run finding of the attempt covers it | — | — | the attempt | — | — |
| uncertain, held | — covered by the run's interruption incident (ordinary recovery resolves it) | | | | | |
| uncertain or refused, not held | `resolution-owed` | phase entry | `transfer_resolution_grace` 1800 s | owner / recovery | none (told to the owners) | a resolution recorded (phase changes) |
| yielded, source attempt still open in the store | — quiet | | | executor | | |
| yielded, no checkpoint of the source attempt | `checkpoint-missing` | phase entry | `transfer_publication_grace` 300 s | WFE | `resubmit-checkpoint` | phase leaves `yielded` |
| yielded, checkpoint pending (WFE's copy) | `publication-pending` | the later of phase entry and the checkpoint's creation | 300 s | WFE | `resubmit-checkpoint` | phase leaves `yielded` |
| yielded, checkpoint pending on the source worker | `publication-pending` (quiet while the worker is unavailable or cannot take part) | renewed eligibility | 300 s | the source worker | none (told) | phase leaves `yielded` |
| yielded, checkpoint failed / attention | covered by the run's `publication` incident when open; else `publication-failed` | the checkpoint's update | 300 s | WFE (worker: told) | `resubmit-checkpoint` (WFE's copy only) | phase leaves `yielded` |
| yielded, `nothing` with an error (no copy) | `copy-unverified` | phase entry | 300 s | owner | none (only `transfer-resolve --proceed`, the owner's) | phase leaves `yielded` |
| yielded, checkpoint verified | `publish-not-recorded` | the later of phase entry and the checkpoint's update | 300 s | WFE | `record-publication` | `transfer.publish` recorded |
| published, coordination, a deferral not due or indefinite; a disposition naming the target | — quiet | | | coordination | | |
| published, coordination, the index cannot show it (no row, another phase or uid) | `need-missing` | phase entry, or the deferral's due trigger | `transfer_need_grace` 300 s | WFE | `restore-need` | the index row and WFE's needs agree, or coordination decided |
| published, coordination, the need visible and undecided | `decision-overdue` | phase entry, or the deferral's due trigger (`until`, or the first event it named, taken or not) | `coordination_grace` 600 s | coordination | none (told to the owners) | a decision (phase changes) |
| published, no coordination | `assignment-missing`; `constraint-conflict` when a requirement names another worker | phase entry | `transfer_assign_grace` 300 s | WFE; owner | `derive-assignment`; none | `run.assign` to the target |
| assigned, a hold | — a person's: respected; `transfer-untaken`: covered by the run's interruption incident | | | | | |
| assigned, destination unavailable, not accepting or without transfer support | — quiet (legitimate outage) | (the clock restarts at renewed eligibility) | | the worker | | |
| assigned, no open job, no open attempt | `continuation-missing` | the latest of phase entry and renewed eligibility | `transfer_continuation_grace` 300 s | WFE | `derive-continuation` | an eligible job of the run, or a destination attempt |
| assigned, a job awaiting admission or deferred | — quiet (coordination's own findings own it) | | | coordination | | |
| assigned, a job admitted and not claimed | `unclaimed` | the latest of phase entry, the job's creation and renewed eligibility | `queue_stall` 300 s | executor | none (told) | a destination attempt |
| assigned, a job claimed and no attempt begun | `claim-without-begin` | the claim | `lost_grace` 180 s | executor | none (told) | a destination attempt |
| taken-up, withdrawn, superseded, cancelled | — retired; verification closes by how it ended | | | | | |
| a record unreadable or read while changing, the store unreadable, contradictory evidence | `evidence-missing`: nothing concluded, suspicions kept, no write | | | | | a consistent read |

The total phase age is kept beside the clock (`evidence.clock.phaseAgeSeconds`). Without a placeable phase entry the
first observation stands in (`first-observed`, table `transfer_clocks`). Renewed eligibility is the first look after
a blocked one at which the worker is eligible again; it is per transfer, phase and generation.

**Identity.** `(run uid, transfer, <transfer uid>|<effect>|g<generation>)`: the same across polls, notes, retries and
restarts; a new launch generation or a retarget (a new uid) is a new episode. A covering run incident (attempt,
queue, executor, continuation, publication, coordination) is linked (`transfer_findings.link`), never doubled.

**Assignment** (`[transfer] assign`, or `transfer.toml` beside the settings; **off by default**) uses the recovery
path (one submission per incident, subject the run) with `transfer_request_text`: inspect, the one guarded repair
the inspection allows, report the receipt, stop. Only recoverable effects (`op` other than none) with a healthy
executor. The others are told to the owners once, with the transfer, the clock, what was tried and the commands.

**Verification** reads a later observation: a missing publication is restored when the phase leaves `yielded`; a need
when the index and WFE's needs agree or coordination decided; a decision or assignment when the phase leaves
`published`; a continuation when an eligible job is open or a destination attempt began. Outcomes: `restored` (a
repair of this incident is recorded on the transfer) or `resumed` (without one); `transferred`, `withdrawn`,
`superseded`, `cancelled` when the transfer closed first. A restored incident's take-up is followed apart
(`transfer_followups`, event `transfer-taken-up` when the destination's `node.start` closes the transfer). A transient
read failure or a run missing from a look closes nothing and opens nothing new. Health: `transfer` (`enabled`,
`assign`, the last pass's verdicts).

## Failure records (failure_farming p3)

When Observer tells the owners about a hand-off (one per run, or one per node for WFE's lost-login hand-offs), an
`unowned-stop`, a `repeated` cause or a node whose own login check failed before any run lost it (signature `end:auth`,
the case `<node> login-check`), it also files the case as a failure record in the catalog (`wffile.py`, through
`agdev core challenge` as `observer`). It does this once, when the message is first owed. The signatures, the matching, the
reopening and the daily cap of 5 new records are described in
[core/docs/challenges.md](../../core/docs/challenges.md) *Signatures, and records Observer files*.
The journal keeps `failure-filed`, `failure-filed-new` and `failure-not-filed` events. The message carries the
record's id. A failure to file is said in the message and never stops it.

## Incident identity

An incident is `(run uid, family, episode)`:

| Family | Episode |
| --- | --- |
| `attempt` (interrupted, unknown, lost-attempt, uncertain) | the attempt id whose end (or silence) is the problem; a silence that ended (`false-alarm`, `resumed`) and returns reopens it with a new first suspicion |
| `wait` | the waiting node and its deadline |
| `observation` | the source state |
| `continuation` | the record sequence at which the run became unowned |
| `queue` | the job id |
| `coordination` | a deferral's decision id (`defer:<id>`), or the stall's start (`stall:<since>`, `idle:<oldest>`) |
| `publication` | the checkpoint id |
| `integration` | the integration row id |
| `executor` | the last heartbeat time seen before the outage |
| `policy` | `wait:<P2 request id>`, or `delivery:<obligation>@<result seq>` (situation_aware_workflow p3) |
| `delivery` | `<delegation uid>\|<child uid>\|<anchor receipt>`: the transfer that first stalled; a correction of the same question joins it (fixes/stall p2, *Delivery incidents*) |

The kind and its description are attributes: `lost-attempt` becoming
`unknown` after the executor's reconcile is the same incident, and so is a
different wording of the same evidence. Retry budgets belong to the
incident and are never replenished by a re-description. A later attempt
interrupted again is a new episode; the same cause after two recoveries in a
row (`repeated`) is told to the owners instead. WFE counts no budget of its
own (failure_farming p2 removed the unchecked `RECOVERY_BUDGET`).

## Records (`agobserver/.local/workflow/observer.sqlite`)

| Record | Fields |
| --- | --- |
| incident | id, run uid, workspace, ref, family, episode, kind, state (`open`, `assigned`, `recovering`, `verifying`, `escalated`, `closed`), first suspicion, detected, next review, outcome (`restored`, `handed-off`, `completed`, `cancelled`, `held`, `false-alarm`, `withdrawn`, `escalated`), outcome evidence |
| evidence | incident, observed at, observation digest, the run facts the decision used |
| judgment | incident, evidence digest, verdict, model, prompt/input/transcript paths, invalidated |
| assignment | incident, n (≤ 2), recipient, request text digest, journaled, delivery state (`owed` → `sending` → `sent` \| `failed` \| `uncertain`), message id, acknowledged by (recovery run uid), performed (`run.recover` seq), actor, outcome |
| event | append-only log of every transition above |

Workflow records and Git stay authoritative; these records say what
Observer saw, asked and verified.

## Recovery path

1. **Journal, then submit.** The assignment row carries its receipt `submission:<requester>:<incident>:<n>`
   (requester `Observer`, `[recovery] requester`); `agdev core submit` hands the request text to WFE's own intake
   (`POST /api/submissions`, workflow `[recovery] workflow`, workspace `[recovery] workspace`). WFE creates the
   recovery run once per receipt — input `request`, requester Observer, source `{kind: submission, receipt}` —
   and queues its start. Who may submit to which workflow: `<area>/submitters.json` only. The request carries
   the hold's cause in short and the run's recent attempt ends, and for a parent run every delegation by
   identity, with the rule that a child is never replaced or repeated from a recovery (project_migration p8 ex1).
   Since controllable_run p3 it also carries one line read from `incidents` (no counter of its own): how many
   closed incidents had the same cause code, in this project's workflow and on this run, and how they ended.
   The recovery agent reads the remedy per cause in warden's `agent/incidents.md`. A routine recovery writes no
   report: Observer never read `report.md`, it verifies from `run.recover` and later progress as before.
2. **Pending while WFE is unreachable**: retried each look, never a second run; past `ack_timeout` the owners
   are told (an alert).
3. **Acknowledgement** is the run WFE bound to the receipt; **performance** is `run.recover` naming the incident in the target
   run's history; **restoration** is a later observation showing the
   continued attempt's agent reporting work (a progress, completion, a
   question to a person, or the run completed) after the recovery. A new PID,
   an ack or a promise is none of these.
4. **Bounds.** At most 2 assignments per incident, the second after 30 min
   without acknowledgement or with the recovery run ended without action.
   A recovery run is never itself the target of a recovery request: an
   incident on an `warden` run is told to the owners. A failed submission or
   alert is recorded and retried; it never stops observation or erases an
   assignment.
   A recovery run that finished is seen finished at the next look (failure_farming p2): Observer observes the
   bound recovery runs by name (`--run`), and WFE's observation no longer stops at 500 runs per workspace — on
   agdev-a warden's `coordinate` runs filled those 500, so a finished recovery run was never seen and its
   assignment was closed `stuck` after `verify_timeout` (voxelarts freework/run-011, ch-0007). Such an
   assignment now closes `no-action` within a look and the incident `handed-off`.
5. **Outcomes.** `restored` (verified progress), `handed-off` (the run's hold was handed to a person with
   `agdev core run handoff` — the owners get its words — or the recovery run ended without continuing, its report
   saying why), `completed` / `cancelled` / `held` (the run reached that state
   by someone else's record), `false-alarm` (the next observation shows it
   was never stopped), `escalated` (owners told; the incident stays open
   until one of the others).

Assignments journaled by the Zulip route before cluster_teamwork p4 (`route` unset) stay in the store as history; one still open is closed `retired-route` and the next assignment is submitted.

## Sessions

Run = the work; session = a retained harness conversation; attempt = one
execution interval. The observation carries the attempt's session id when
the log names one (`process.log.session`, from the harness's `init` event).
Monitoring obligations attach to the run and incidents to attempts:

- two intervals sharing a session id are two attempts, two episodes, each
  with its own first suspicion (`test_a_fresh_session_and_two_intervals_…`);
- a process restart within an attempt is the same episode and keeps its age
  (`test_a_process_restart_within_an_attempt_…`);
- an idle retained session can wait legitimately (a question, an external
  result with a deadline); its existence does not prove a process, and its
  waits are judged from the run's record, not from the session;
- a background job does not become durable because a session is kept: the
  `wfrun` guide's foreground-wait rule stands until the job-lifetime
  contract changes.

**The attempt time budget is not a session lifetime** (agent_session p1).
`wfexec` stops an attempt after `timeout_seconds` (4 h), one process per
attempt. Under a workflow's `run` session policy later attempts resume the
run's retained conversation, and the budget stays per execution interval: a
retained session holds no slot and no process while it waits, and its age is
no stall timer. A wait keeps its own deadline (`node.wait --deadline`).
The observation reads the session from the record: `session` (policy, the
current session with its attempts, the last replaced/retired ones and why)
and `process.session` (the session the attempt ran in, and whether it was
resumed); the log's `session` is supporting evidence. Both go into an
incident's evidence. The recovery request names the policy and the sessions,
and under `run` says how to retire the conversation (`agdev core run session <run>
--retire`) when it should not be carried on; a continued run otherwise
resumes it with the recovery finding in its brief. Replacing or retiring a
session resets no recovery budget (only a person's control does).
Delegation will add parent/child run and result-wait references; until then
no conversation ancestry is inferred.

## Retired (observer p3 step 5)

The conversation monitor (`monitor`, its `triage`, `health` probes,
`review`/`review_status`, `hold`, `disposition`, `withdraw`, `trial`) is
removed with its tests: it discovered `#front` conversations, traced them,
probed listener servings and asked Front to recover. The watch entrance
(`listener`, `intake`, `worker`, `observe`, `notify`, `anchor`,
`destination`, `store`) stays as a library and is not started.
`python -m agobserver.retire_legacy [--dry-run]` archives the old local
state (incidents, watches, health files) with an inventory, once, at the
cutover; nothing is replayed and nothing is claimed complete. The process is
`com.agdev.agobserver` (`service/workflow.sh`,
`devenv/launchd/com.agdev.agobserver.plist.in`); it writes `agag.status.v1`
to `AGAG_STATUS_PATH` after each look whose observation came back, which is
how nodeutils and nctl see Observer alive.

## Running it

`python -m agobserver.wfmonitor [--once] [--settings .local/workflow.toml]`
(`agobserver-workflow`). Settings (ignored, per host):

```toml
wfe = ["<area>/bin/agdev", "core"]  # agdev's built-in commands (any argv; agdev_core_redesign p4)
channel = "agobserver-a"          # the name incident notes are kept under (outbox state `local`); owner notices go
                                  # to the alert sender (`alerted`)
interval_seconds = 60
judge = true                      # local-model judgments (role wftriage)
[timing]                          # optional overrides for trials (seconds; wfclassify.TIMING)
roles = "<area>/roles.json"       # when present, [recovery] follows its recovery role at each look after it
                                  # changes (summoner p5); without the file the section below stands
[recovery]                        # the recovery path (wfrecover); agdevctl renders it from <area>/roles.json
enabled = true                    # with no workflow (the recovery role not filled), there is no recovery path:
                                  # recoverable incidents are told to the owners (summoner p2)
workflow = "warden/recover"       # <project>/<workflow> of the recovery role's holder (no default)
workspace = "warden"              # its workspace: the bound recovery runs are observed by name while assignments are open (failure_farming p2)
exempt = ["warden/coordinate"]    # the coordination role's workflow: never sent to recovery
# ack_timeout = 1800, max_assignments = 2, verify_timeout = 3600
```

**Owner notices and alerts (cluster_teamwork p5).** When the installation has an alert route
(`AGDEV_ALERT_TOOL` and `AGDEV_ALERTS`, rendered by agdevctl from `[alerts]`), every message to the
owners (escalations, closures, WFE-down past `ack_timeout`) is queued to that sender as event
`observer:<marker>` and the outbox row becomes `alerted` — independent of WFE (without an alert route it
stays `failed`, visible); the
watchdog sends its own changes there too (event `watchdog:<component>`, occurrence and recovery) and
retries what the sender owes every check. An alert is a notice: it never acknowledges or replaces a
recovery assignment, which stays a WFE submission bound to its run.

Store: `.local/workflow/observer.sqlite`; health: `.local/workflow-health.json`
(`agobserver.workflow-health.v1`: cycle, observation source, run conditions,
open incidents by state, judgments, unacknowledged recovery assignments,
outbox). While the executor is down, lost attempts and unowned work are
listed as affected runs of the one executor incident, not incidents of
their own.
