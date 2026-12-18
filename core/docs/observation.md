# Workflow observation and recovery (`ag.wfe-observation.v1`, observer p3)

A read-only snapshot of every run this host knows, for monitors (Observer)
that must decide whether work is moving, legitimately waiting or stopped,
and the one operation through which a recovering agent continues an
interrupted run. The run contract is in [runs.md](runs.md); where a run
lives is in [storage.md](storage.md).

## Authority

| Subject | Authority | Owner |
| --- | --- | --- |
| Request, plan, questions, answers, instructions, holds, completion | `run.json` (the run's own copy) and the documents it references | WFE operations |
| Work products, checkpoints, integrated changes | the run copy, its run branches, the publication and integration journals | WFE / executor |
| Attempts, process identity, queue and admission, heartbeat and load, activity | `<area>/.local/exec/exec.sqlite` and the attempt's log | executor (autolab) through `agdev core exec` |
| Coordination decisions, events, turns | `<area>/.local/exec/exec.sqlite` (`decisions`, `coordination_events`, `coordination_batches`) | warden through `agdev core coordinate` ([coordination.md](coordination.md)) |
| Incidents, recovery assignments, verified outcomes | Observer's own store, linked to the run identity below | Observer |
| Agent-to-agent requests and replies | WFE conversations, submissions and delegations; other installations over the agdev link ([peers.md](peers.md)) | WFE |

The observation is a **view**. It reads these authorities, reconciles
nothing, enqueues nothing, creates no copy, writes no record and posts
nothing. Absence in it is never evidence that work finished.

## Run identity

A display reference (`<workflow>/<run>`), a directory, a branch label or a
conversation title is not an identity. A run is identified by:

| Field | Meaning |
| --- | --- |
| `project` | `run.json` `project` |
| `workflow`, `run` | the run reference |
| `creation` | the first 16 hex digits of the SHA-256 of the canonical `run.create` history entry: different creations that reuse the same display identifiers differ here |
| `uid` | `<project>/<workflow>/<run>#<creation>` — the key a monitor stores |
| `workspace` | the registry workspace whose copy (or tree) holds the live record |
| `created`, `receipt` | when and from what request (`run.create` receipt) it was created |
| `branch` | the run branch (`storage.branch`), null for a run kept in the project tree |

When two registrations yield the same `<project>/<workflow>/<run>`, both
are listed and each carries the problem `ambiguous` naming the other
workspace: a monitor never merges them and never guesses which is live.

## Delegations (p10)

A run with delegations ([delegation.md](delegation.md)) carries
`delegations: [{id, uid, node, state, target, dispatchedAt, closed, childUid,
child, pending, unrelayed, delivery, problem}]` (`childUid`: the bound child,
also when its record cannot be read here):

| Field | Content |
| --- | --- |
| `child` | `{uid, workspace, ref, situation, execution, waitingFor, hold, failed}` read from the child's own record, or null before it exists |
| `pending` | facts relayed to this run that wake it and are not taken up (`{n, type, at}`) |
| `unrelayed` | facts of the child's history not yet recorded on this run (`{type, childSeq, at, wakes}`; `at` is when the child's history made the fact tellable — a completion, when the attempt that completed it ended): a growing list means the relay is not running |
| `transfers`, `next` | (fixes/stall p1) the next moves that are not simply the child's — `{question, item, actor: parent\|wfe\|person, who, why, text, since, delivery}`, where `delivery` is the delivery journal's `{outcome, code, attempts, firstBlocked, nextRetry, blocker}` for an item (never its words) — and the state they give (`answer-owed`, `delivering`, `awaiting-person`, …). Every open delegation has them, whatever its siblings do. `state` keeps its earlier meaning for readers that do not know these yet |
| `delivery` | before a child exists: the request's delivery — local: WFE's direct-delivery journal (`applied`, `refused`, `failed`, `not-delivered`; `old-route` for a delegation dispatched on the retired notifier → intake route, which nothing delivers now); remote: the agdev link's (`not-queued`, …) |

### Transfer evidence (fixes/stall p2)

`evidence` (where execution is configured) is the same facts `agdev core delegate inspect` returns
(`DelegateStore.deliveryEvidence`), independent of `transfers`: what Observer's delivery pass decides from and
verifies against. Never an item's words, an answer's text or a raw error text.

| Field | Content |
| --- | --- |
| `scope` | `direct` (an open local delegation WFE delivers; the only scope with items), `peer` (the agdev link's own rules), `old-route`, `closed` |
| `parentUid`, `binding` | the parent's UID; `{state, childUid, problem}` — `bound` (the child's record was read and is the bound run), `unbound`, `unreadable`, `deleted`, `mismatch` (another run under the child's name). Only `bound` gives application and take-up facts |
| `store`, `storeProblem` | whether the delivery journal could be read; an absent row in a readable journal is `journal.state = absent`, an unreadable journal `unavailable` |
| `seqs` | `{parent, child}`: both records' sequence numbers as read (a repair names them as its expected revisions) |
| `jobs`, `parent`, `child` | the open job of each run (`{id, kind, state, created}`), each run's hold (`{kind, human}`: a person's stop or hand-off), open attempt, and the child's execution state |
| `personWaits` | the parent's open linked questions to a person for this delegation's questions (`run ask --relays`) |
| `queued`, `head` | how many items have no delivery outcome yet, and the first of them in the parent's order (the head the others wait behind) |
| `items` | every unresolved item (inspection: every item), below |

An item: `{item, kind, number, receipt, question, questionEvent, recorded: {at, parentSeq, forChild}, queue: {position,
head, behind} | null, journal: {state, attempts, firstBlocked, lastAttempt, nextRetry, code, permanent, exhausted, relay,
relayAttempts, alerted, owedSince}, application: {state, childSeq}, outcome: {type, event, at, code, correction,
readByParent}, takeUp: {state, at}, settlement: {state, at}, obligation: {actor, why, since}, repairs: [...], resolved}`.

- `journal.state`: `absent` (never attempted, or recorded before the journal), `failed`, `applied`, `refused`,
  `retired`, `unavailable`. `permanent`: the code is one the child's refusal can never change by resending (P1's
  classification). `alerted`: the owner alert's status as one word (`sent`, `no route`, `failed`). `owedSince`: when a
  settled outcome became owed to the parent (its relay pending).
- `application`: the child holds the item's receipt (`applied`, with the child's seq) or not (`absent`).
- `outcome`: the `applied` / `answer-refused` event told to the parent, and whether the parent read it.
- `takeUp`: the child's own use of what was applied — an answer the child took up (`taken-up`) or another answer it
  took up (`other-answer`), an instruction acknowledged, a correction taken up or addressed.
- `settlement`: the question settled without this item: answered elsewhere (a Catalog answer, anyone else's answer),
  superseded (a later answer of the same delegation, such as a correction), withdrawn, or the child ended.
- `repairs`: the guarded repairs recorded for the item (`{receipt, incident, operation, outcome, by, at}`;
  [delegation.md](delegation.md) *Repairing a stalled transfer*).
- `resolved`: settled independently, retired, refused with nothing owed, or applied and taken up by the child. A
  refusal that requires a correction stays unresolved until the parent records the corrected item or the question
  settles.

A delegate node's wait names its responsible party: `delegation:<child
uid>` (the child's move — the child is observed as a run of its own),
`delegation-unbound:<delegation uid>` (no child yet), or `executor` when a
relayed fact waits for this run's agent and no job is queued (an unowned
continuation, recoverable like any other).

## Worker transfers (ch-0012 p4)

A run whose record has a worker transfer ([runs.md](runs.md) *Transfers*) carries `transfers: [...]`: its open
transfer and its last closed one, whatever the waiting summary (`waiting`) says — a hold, a queued job or an open
attempt may win the summary while the transfer still owes an effect. These are not a delegation's question/item
`transfers` above. The record is read first: a transfer missing from WFE's index, or whose event was taken or lost, is
still listed, because nothing here is found through the index. The hand-off text, the inputs and worker-private facts
are never included.

| Field | Authority | Content |
| --- | --- | --- |
| `id`, `node`, `source`, `target`, `previous`, `requested` | record (`transfer.request`, a retarget) | `t<seq>`; the node; `{worker, attempt}` of the source; the destination; the superseded transfer |
| `uid` | record + store (`ExecStore.transferUid`) | `<run uid>~<id>`, unique across reused run names |
| `run` | record (creation entry) | the run's UID |
| `phase`, `open` | record | the current phase (reducer); closed phases are `taken-up`, `withdrawn`, `superseded`, `cancelled` |
| `entered` | record history | `{seq, at, by, op}` of the entry whose `change.transfer` put the transfer in this phase — the phase clock. An index refresh, an unrelated node update, a note or a repeated permission never moves it. Null (and `absent: phase-entry`) when the history cannot place it |
| `revision`, `placement` | record (P1 `placementOf`) | the placement revision at intent; now: `{node, revision, constraint, uncertain}` |
| `generation`, `launches` | record | destination launches so far (the owed continuation's receipt ends `@generation`) and each `{attempt, seq, at, ended}` |
| `yielded`, `publication`, `refusal`, `assignment`, `takenUp`, `closed`, `resolutions` | record | each transition's entry (no reasons' text for refusals and closures) |
| `next`, `owner`, `trigger` | derived from the record and `store.checkpoint.mode` | who moves next (`agent`, `wfe`, `worker`, `coordination`, `person`, `none`) and what wakes it (`attempt-end`, `publication`, `decision`, `continuation`, `node-start`, `resolution`, `none`) |
| `hold` | record | the run's hold `{kind, human, cause}`: a person's stop or hand-off, or `transfer-untaken` |
| `recordSeq` | record | the record's seq as read (the observation reads it twice; `source.consistent`) |
| `store.index` | exec store (`transfers`) | the index row `{phase, since, uid, target, updated}` — compared, never trusted |
| `store.checkpoint` | exec store (`checkpoints`) | the source attempt's own checkpoint `{id, attempt, state, mode, error, verified}`; `mode: worker` is published by the remote source worker |
| `store.decisions`, `store.decision`, `store.dueEvent` | exec store (`decisions`, `coordination_events`) | decisions about the run since the phase entry (the last five), the last applied one, and the first event a deferral named that happened after it — taken or not |
| `store.owed`, `store.jobs` | record (`owedInputs`) + exec store (`jobs`) | the receipt the record owes (assigned) and the run's open jobs, the transfer's own jobs and the jobs held back for it, each with `owedReceipt` |
| `store.attempt`, `store.claim` | exec store (`attempts`) | the last destination attempt's row; the attempt a claimed job made |
| `store.source`, `store.target` | exec store (worker heartbeats, facts) | `{state, accepting, heartbeatAt, transfer, local}`: `transfer` false for a remote worker whose release cannot take part |
| `store.coordination`, `store.awaitingDecision` | configuration; scheduler | whether coordination decides here; the scheduler's own verdict, for comparison only — a monitor does not use it as the health test |
| `absent`, `unavailable`, `contradictions` | derived | what is missing (`phase-entry`, `index`, `source-checkpoint`, `continuation-job`), what could not be read, and facts that disagree (index phase or uid, an ended destination attempt the record has open, a verified checkpoint without the publication recorded) |

A job queued under another receipt (an answer, a resume) can be a valid launch: once the transfer is assigned the
claim begins whatever open job the run has with the transfer's evidence, and `continue` returns that job instead of
queuing a second one (one open job per run). So "no job with the owed receipt" is not a missing effect while another
open job exists; "no open job, no open attempt, assigned" is.

## `agdev core observe [--json] [--workspace <id>] [--run <wf>/<run>] [--terminal] [--view work] [--max-age <s>] [--local]`

Without `--terminal`, completed or cancelled runs are listed only when they
have outstanding publication or integration work, a problem, or a recovery
not yet followed by an attempt. A monitor that tracks a run asks for it by
name (`--run <workspace>:<workflow>/<run>`, repeatable), which lists it
whatever its state. The same document is served at `GET /api/observe`
(`?workspace=`, `?run=` repeatable, `?terminal=1`, `?view=work`,
`?maxAge=<s>`, `?profile=1`). `agdev core observe` reads it through the running
service, and computes it in its own process only with `--local` or when no
service answers. How fresh an answer is, and what each question costs, is
below in *Cost and freshness*. The document:

```json
{
  "schema": "ag.wfe-observation.v1",
  "observedAt": "2026-10-14T05:00:00.000Z",
  "host": "dev-host",
  "release": "c100f56…",
  "executor": {
    "state": "available | unavailable | unknown",
    "heartbeatAt": "…", "ageSeconds": 3.1, "name": "autolab", "pid": 68404, "detail": "autolab; idle",
    "slot": { "attempt": "a…", "workspace": "jevlab", "run": "study/run-001", "uid": "…" },
    "queued": 0
  },
  "workers": [ { "id": "main", "state": "available", "slot": { … }, "slots": [ { "attempt": "a…", "run": "…", "lane": "default", "decision": 12 } ], "lanes": ["conversation", "coordination"], "coordination": true, "load": { "at": "…", "cpus": 12, "load1": 2.1, "memFreeMB": 20480 }, "queued": 2, "awaiting": 1, "deferred": 1, "waiting": [ { "job": 9, "run": "…", "note": "…", "decision": "defer", "deferUntil": "…" } ] } ],
  "coordination": { "configured": true, "worker": "main", "lane": "coordination", "workflow": "warden/coordinate", "turn": { "id": 4, "run": "run-004", "attempt": "a…", "since": "…" } | null,
    "stalled": { "since": "…", "failures": 3, "until": "…", "last": "…" } | null, "awaiting": 1, "deferred": 1, "needs": ["…"], "pendingEvents": 3, "oldestPendingEvent": "…",
    "overdue": [ { "job": 9, "workspace": "…", "run": "…", "uid": "…", "until": "…", "decision": 7 } ], "lastTurn": { "id": 3, "state": "ended", "ended": "…", "outcome": "…", "decisions": 2 } },
  "workspaces": [ { "id": "jevlab", "available": true, "problem": null } ],
  "runs": [ { …one run, below… } ],
  "problems": [ { "code": "…", "message": "…" } ],
  "snapshot": { "computedAt": "…", "ageSeconds": 4.2, "durationMs": 310, "refreshing": false, "lastError": null, "full": false }
}
```

`workers[]` (project_migration p7, p8, improve_wfrun p4): every execution
node with its contact, every open attempt (`slots`, with the decision that
admitted it) and its measured load. `coordination` (p4,
[coordination.md](coordination.md)): the coordination path's own state — a
monitor reads a stall or an overdue deferral there, never infers one from a
queue wait.

One run:

| Field | Content |
| --- | --- |
| `identity` | the table above |
| `source` | `{state: ok \| unreadable \| copy-missing \| copy-damaged \| copy-creating, problem, location: copy \| workspace, readAt, reads, consistent}` — `reads` is how many times the record was read to get a consistent snapshot; `consistent: false` means it kept changing and the facts may straddle a transition |
| `seq`, `updated` | the record's last sequence and its time |
| `situation` | `shared/run.ts` `situation()` (`executing`, `stopping`, `awaiting-person`, `awaiting-delegation`, `awaiting-external`, `due`, `stopped`, `interrupted`, `unknown`, `completed`, `cancelled`, `not-started`, `idle`). Since project_migration p8 ex1 a wait is named by whose move it is, and `due` is the executor's move the record owes (an answer or a child's fact not taken up, an instruction not read, work left ready); whether a job is queued for it is `queue.job` |
| `execution` | `state`, `ready`, `active`, `failed`, `blocked`, `waiting: [{node, on, holder, since, deadline}]` (`deadline`: an external wait's declared latest time, `agdev core run wait --deadline`) |
| `hold` | `{kind, since, by, reason, because, human, cause}` — `human` is true for `stopped` (a person's or a person's words) and false for the executor-derived `interrupted`/`unknown`; `cause` is the structured cause of a hold derived since project_migration p8 ex1 ([runs.md](runs.md), *Why a hold was derived*), null before |
| `stop`, `cancelled` | as recorded |
| `attempts` | `{count, beganSeq, open: {id, began, reason, backend, agent} \| null, last: {id, outcome, ended, detail} \| null, ends: [{attempt, seq, at, outcome, held, cause, recovered}]}` — `beganSeq` is the sequence of the latest `attempt.begin`; `ends` (p8 ex1) the last five attempt ends with the hold each derived, its cause and whether a recovery followed it |
| `session` | agent_session p1, from the record ([sessions.md](sessions.md)): `{policy: fresh \| run, current: {id, began, attempts, attached, mismatch} \| null, count, ended: [{id, state, at, by, reason}]}` (the last three replaced or retired). A session is a conversation, not a process: it proves no liveness and its age is no stall timer |
| `process` | the open (or last) attempt's host facts: `{attempt, state: launching \| running \| ended, host, local, pid, alive, began, ended, exit, signal, outcome, stopRequested, session: {id, resumed} \| null (from the record), group: {members, cpuSeconds} \| null, log: {last, bytes, turns, session, problem, openTool: {name, since, timeoutSeconds, summary} \| null, ended: {subtype, stopReason} \| null, backgroundStopped, partial}}`; `alive`/`group`/`log` are `null` with a reason in `unavailable` when not observable here. `log.ended` is the harness's own end of the session; `backgroundStopped` counts background tasks the harness reported stopped (they die with the session); `partial` says the tail did not reach the log's start |
| `queue` | `{job: {id, kind, state, created, reason, receipt, decision, decisionId, deferUntil, reconsider, admission, blocked} \| null, position, ahead: [{uid, kind, state}]}` — `admission` (p4): `awaiting` (warden's decision), `deferred` (`deferUntil`, `reconsider`), `admitted` (its node's next claim), `claimed`; an area without coordination reads `admitted`; `blocked` (fixes/run_selflock): `{since, reason}` while the run's own state keeps the queued job from starting (its context cannot be prepared), else null |
| `inputs` | `{questions: [{id, node, to, asked, state}], answeredNotTakenUp: [q…], instructionsPending: n}` |
| `waiting` | `{reason, responsible, since, actor?}` — (fixes/stall p1) `actor: {kind: person\|delegated-agent\|wfe\|agent, name, delegation?}` tells a child's question to the agent that delegated it (by the binding) from a person's, and names WFE when a delegation's delivery is pending; `responsible` keeps its earlier values for the installed Observer until P2 reads `actor` — what the run waits for and whose move it is: `person:<name>`, `executor` (an answer recorded, ready work, an admitted job), `coordination` (p4: a queued job awaiting warden's decision or deferred by it), `external:<ref>`, `recovery` (an interrupted/unknown hold; `person:<to>` once it is handed off, failure_farming p2) or `none`. Input the record owes the executor with no job — every entry of `owedInputs()` but the work readings: an answer not taken up (also to a question no node waits on), a child's fact, an instruction, a correction, requested changes, released work ([runs.md *Continuation*](runs.md#continuation-fixeschat_stall-p1)) — is `executor`, its reasons joined, before any waiting node's holder is named (fixes/run_selflock, fixes/chat_stall p1): the same list the status and the scheduler read, so owed input is never read as a child's or a person's move |
| `progress` | `{seq, at, op, by, attempt}` of the last report the run's agent made itself (an executor operation in its name); null when it never reported |
| `recoveries` | `run.recover` entries: `{seq, at, by, incident, attempt, agent: {run, attempt}}` |
| `publication` | `{failed: [{id, kind, error}], attention: […], pending: […]}` checkpoints that are not published |
| `integration` | `{queued, running, failed, refused, attention}` rows of the integration journal |
| `input` | `{kind, requester, source}` — how the run was requested (`source` is run.json's `input.source`: a conversation message, a submission `{requester, receipt, about}`, a delegation item, another installation's message, or on older runs a Zulip post's realm, message, channel, topic; a recovery run carries its incident in its submission) |
| `executor` | `{name, host}` — the agent the run is performed as and its execution host |
| `problems` | `[{code, message}]` — `ambiguous` (the same display identity in another registration), `changing` (not consistent after three reads) |
| `unavailable` | `{<field>: <why>}` for every fact that could not be read |

### Consistency

A run is read as: `run.json` (its `seq` and `control.attempt`), the
executor's rows for it, then `run.json` again. When the sequence or the
open attempt changed in between, the whole run is read again (up to three
times); still changing, it is reported with `consistent: false`. The
executor's rows are read in one SQLite read transaction. A decision made on
an observation must still be revalidated at the operation it leads to
(`--expect-seq`, the attempt guard of `run.recover`).

### Cost and freshness (fixes/longtask_board p1)

The whole observation is a **snapshot** the WFE service keeps and refreshes
in the background:

- One refresh runs at a time. The next one starts 15 s after the last one
  ended.
- Every answer carries
  `snapshot: {computedAt, ageSeconds, durationMs, refreshing, lastError, full}`.
- `?maxAge=<s>` (`--max-age`, default 30) says how old an answer may be.
  - An older snapshot waits up to 10 s for a refresh.
  - If none ends in time, the old snapshot is served with the problem
    `snapshot-stale`.
  - `maxAge=0` waits for a refresh that began after the request.
- A failed refresh keeps the last snapshot, with the problem
  `snapshot-error`.
- Before the first refresh has ended, the answer is
  `503 snapshot-not-ready`.

A refresh costs the runs that can still change. Runs found settled are kept
in `<area>/.local/observe/settled.json`, each with the evidence it was judged
on. A settled run is read again when any of these changes:

- the stat of its `run.json`, of its copy's `copy.json`, or of its copy's
  `source/.git`;
- its workspace's `project.yaml`;
- one of its `checkpoints` or `integrations` rows, updated since the last
  refresh (one query, with a 60 s overlap).

Otherwise it costs those stats only.

The index is a cache, never an authority:

- deleting it only makes the next refresh full;
- once a day a refresh ignores it (`snapshot.full`);
- `--terminal` and named runs never use it.

Whether a run is settled is a pure function of:

- its record;
- its copy's state;
- its problems;
- its `checkpoints` and `integrations` rows.

It never depends on the clock. A rule that needs more must keep the run out
of the index.

Which question to ask:

| Consumer | Query | Cost |
| --- | --- | --- |
| "What is in progress?" (signaller, boards) | `?view=work`: runs with a queue job, an open attempt, a launching or running process, or the situation `executing`, `stopping`, `due`, `not-started`, `interrupted` or `unknown`. `workspaces` is left out. | from the snapshot |
| A monitor of everything (agobserver) | the default, with the `maxAge` it can accept | from the snapshot |
| One workspace's open runs | `?workspace=<id>` | from the snapshot |
| One known run, fresh | `?run=<ws>:<wf>/<run>[&terminal=1]` | its cost follows the names given: no listing |
| History | `?terminal=1`, computed in full each time | for people and audits, not for polling |
| Where the time goes | `?profile=1` (or `AGDEV_OBSERVE_PROFILE=1` for the CLI): a fresh computation with the index read only, and `profile: {totalMs, phases, counts, workspaces}` | one computation |

### Bounded reads

The record is re-read only when its size, modification time or inode
changed (the service's cache); an attempt's log is read incrementally from
its last offset (`server/activity.ts`); process facts come from one `ps`
call for the whole observation.

## Managed process cleanup (fixes/stall p6)

`managedProcesses: {workers: [...]}` is the worker-level projection of managed processes (`server/managed.ts`), the
same one `agdev core exec processes` and `agdev core process inspect` print. Per worker:

| Field | Content |
| --- | --- |
| `evidence`, `why` | `ok`; `unsupported` (no managed facts, or no inspection generation: a release before p6); `unavailable` (no heartbeat for 120 s); `stale` (the last scan failed, or is over 60 s old); `incomplete` (a record could not be read). Only `ok` supports an action |
| `inspection` | `{at, generation, lastSuccess, ageSeconds, complete, status, problem, everyMs, reportMs}`: the scan's own facts, never the heartbeat's time |
| `instances[]` | below |

Per instance: `worker`, `handle`, `launch` (immutable), `revision`, `scope`, `name`, `state`, `owner` (`workspace`,
`workflow`, `run`, `node`, `attempt`), `runUid` (the owner run's UID when it is observed here), `lifetime` (`created`,
`started`, `ended`, `deadline`, `graceSeconds`), `containment`, `stop` (`kind`: requested, stopping, deadline;
`reason`, `at`), `ownership` (`boot`, `supervisor`, `workload`, `survivors`), `work` (`state`, `exit`; no free-text
detail), `cleanup` (as the instance recorded it), `cleanupNow` (a finished repair's, else the same), `delivery`,
`repair` (the worker's receipt: `receipt`, `incident`, `state`, `action`, `result`, `before`, `after`, `generation`,
`acked`), `request` (the coordinator's receipt for it: `receipt`, `state`, `code`, `incident`, `validUntil`) and
`problem` (an unreadable record). No command line, environment, path, token or exception text.

An instance absent from a worker's list is never evidence that it ended or was cleaned up.

## Process evidence

Executor heartbeat, attempt process liveness, harness activity, tool
activity and workflow progress are separate facts:

| Fact | Source | What it does not prove |
| --- | --- | --- |
| executor heartbeat | `heartbeat` row | that any attempt is healthy |
| process alive | `kill(pid, 0)` on the attempt's host | that it is doing anything |
| process group CPU | `ps` over the attempt's process group | that the work is useful |
| harness activity | the attempt log's last write, turns, session id (supporting evidence; the record's `process.session` is authoritative) | that the run moves |
| retained session | the record's `session` | that any process exists |
| open tool call | the last `tool_use` without its `tool_result` in the stream-json log, with its declared timeout | that the command will finish |
| workflow progress | the run's agent's last report (`progress`) | that the process still lives |

## `agdev core run recover` (`run.recover`)

The operation a recovering agent uses to continue an interrupted run
instead of impersonating a person's `run resume`.

```text
agdev core run recover <run> --incident <id> --attempt <the ended attempt> --reason <text>
                      [--expect-seq <n>] [--by <name>] [--recovery-attempt <own attempt>]
```

- **Holds it may lift:** `interrupted` and `unknown` only — holds the
  executor derived from how a process ended. Without a hold it may queue a
  continuation nothing owns: ready work, a node recorded as running, an
  answer recorded and not taken up, or a run never started, with no job
  queued or claimed (`recover-owned` otherwise); `--attempt` is then the
  run's last attempt, or `none`. A `stopped` hold (a person, or
  an agent acting on a person's words), a pending stop and a cancellation
  stay binding (`recover-human-hold`, `held`, `run-cancelled`).
- **Guards:** the hold's attempt must be the one named (`--attempt`, the
  record's `control.last.id`; `recover-stale` otherwise), `--expect-seq`
  refuses a decision made on an older view, and no attempt of the run may be
  open in the record or alive on this host (`recover-process-alive`): one
  writer per run copy.
- **No budget here** (failure_farming p2: the `RECOVERY_BUDGET` WFE declared
  was never checked, and is removed). Observer bounds the chain: at most
  `max_assignments` recovery assignments per incident (2 by default), and
  the same cause after two recoveries in a row is told to the owners instead
  (agobserver `docs/workflow.md`). The same `--incident` and
  attempt are recorded once (receipt `recover:<incident>:<attempt>`), so a
  retransmission or a second recovery task for the same episode is a no-op.
- **Who:** inside a recovery attempt (`WFE_ATTEMPT` of another run), the
  actor is that run's agent, verified against the executor's open attempt
  and recorded as `agent: {run, attempt}`; outside an attempt `--by` names
  the recorder. The recovering agent never records as the target run's agent.
- **Effect:** the hold is lifted, the entry records `incident`, the ended
  `attempt`, the reason and the actor, and the run's resumption is queued
  (receipt `recover:<workspace>/<run>/<incident>/<attempt>`). The next
  attempt's brief says that the run was continued by recovery, for which
  incident and why, and that side effects after the last record are the
  recovering agent's findings, not facts.
- **Not granted:** replaying side effects, accepting a result, changing the
  plan, answering a question. An interrupted attempt is not permission for
  any of these.
- A recovery lifts a hand-off (below) with the hold.

## `agdev core run handoff` (`run.handoff`, failure_farming p2)

When whoever looked at an interrupted or unknown hold concludes that a retry
cannot help and a person must act — a lost login on the execution node, a
credential, a missing machine, a decision outside the run — the conclusion
becomes a record instead of a sentence in a report.

```text
agdev core run handoff <run> --needs <what a person must do> [--to <person>]
                      [--then <command to run afterwards>] [--incident <id>] [--by <name>]
```

- **Allowed on** a hold of kind `interrupted` or `unknown` with no open
  attempt (`state`, `attempt-open` otherwise). The hold stays; it gains
  `handoff: {to, needs, then, by, at, seq, incident}`. `--to` defaults to the
  person the run acts for (`input.onBehalfOf`).
- **What reads it:** `agdev core observe` names `waiting.responsible: person:<to>`
  with `needs` (and `then`) as the reason, and `hold.handoff`; `situation()`
  is `awaiting-person`; the status reads **Needs a person · <needs>** with
  `then` in its detail; `agdev core run show` prints both. A delegating parent gets
  the child fact `needs-person`, which wakes it ([delegation.md](delegation.md)).
  Observer classifies the run `awaiting-person` (`handed-off`, quiet), closes
  the open incident on that episode `handed-off`, assigns no further recovery
  for it, and tells the owners once in the hand-off's own words (Slack DM).
- **Lifted by** `agdev core run recover` (after the person acted: usually the
  `--then` command) or a person's `agdev core run resume`, with the hold.

## End kinds (failure_farming p3)

An attempt's end may carry a **kind**: what is known about why it ended, beyond its exit code. Kinds are added
only after a real case has been seen.

| kind | decided by | how |
| --- | --- | --- |
| `auth` | WFE (`ExecStore.finished`, `server/endKind.ts`), for every node | the tail of the attempt's log (256 KiB; every node ships its log before it reports the end) has an event with `"error":"authentication_failed"`, and no successful `result` comes after it. Claude Code writes "Not logged in · Please run /login" or "Failed to authenticate: OAuth session expired …". The end is `interrupted` whatever the exit code |
| `timeout` | the executor (`wfexec` stopped it at `timeout_seconds`) | `agdev core exec finished … --interrupted "stopped at the time limit (<n> s)" --kind timeout` |

- The `attempt.end` entry carries `kind` and `worker`. The hold's cause becomes
  `{code: process, detail, kind, worker}`, visible in `agdev core observe` as `hold.cause` and in `attempts.ends[]`. The
  status reads "The agent's login was lost on <node>" or "Stopped at the time limit (<n> s)". Only entries written
  since p3 carry a kind; older histories replay as they were.
- **A lost login is handed to a person at once.** Right after an `auth` end, WFE records `run.handoff` by `agdev core`:
  - to the person the run acts for (`input.onBehalfOf`, else "the owner");
  - needs: "Log in to Claude Code on <node> (<label>) …";
  - then: `agdev core run recover <run> --workspace <ws> --incident login:<node>:<attempt> --attempt <attempt> --reason
    "login restored on <node>" --by <you>`.

  No recovery is assigned. A delegating parent is woken (`needs-person`). Observer tells the owners once per node
  and episode, in one message naming every run held there. WFE continues these runs itself when the node's login
  check passes ([workers.md](workers.md) *Agent login*), once per run and node. If a run ends `auth` again after that,
  its hand-off says that the check passes while sessions fail, and it stays with the person.
- Observer's repeat signature for such a hold is `process:<kind>`, so a later crash is not "the same cause".
