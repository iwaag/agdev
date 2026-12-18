# Execution coordination (`ag.wfe-coordination.v1`, improve_wfrun p4)

Ordinary work starts when an agent decided it should: **warden** judges how
queued work proceeds — start on the run's node, place it on another worker,
wait, look closer, or arrange a practical change — and WFE records the
decision and carries it out. There is no slot count, no resource lock, no
compatibility matrix and no load threshold in code: what a worker holds is
what warden admitted, or what the one declared admission rule admitted
(*Admission by rule*, controllable_run p3). Nothing else is automatic.
Mistaken judgments are tolerated and revised from what is observed; nothing
here is a hidden fallback policy.

Code: `server/exec.ts` (admission, events, turns, decisions, the view),
`server/workers.ts` (configuration), `cli/coordinate.ts` (`agdev core coordinate`),
`shared/status.ts` (how a queued job reads).
The agent's side (the warden project's guides) is not WFE's.

## Configuration

`<area>/workers.json` names where coordination runs:

```json
{ "default": "main",
  "coordination": { "worker": "main", "lane": "coordination", "workspace": "warden", "workflow": "coordinate" },
  "workers": { "main": { "local": true, "lanes": ["conversation", "coordination"] }, "gpu-worker": { "tokenFile": "workers/gpu-worker.token" } } }
```

- `workspace`/`workflow`: the registered workspace of the coordinating
  project and its coordination workflow, published on the project's default
  branch ([access.md](access.md)). WFE creates coordination runs of it.
- `admit` (optional): the declared admission rule, below.
- `worker`/`lane`: the worker and lane that carry them. The lane is declared
  on that worker; its executor serves it as a loop of its own.
- Without `coordination`, an area keeps **one attempt per lane** as before
  p4 (a fixture, an isolated area): every job is admitted as it is queued.

Lanes have no capacity any more ([workers.md](workers.md), "Lanes"): a lane
is the loop that claims, not a slot count. The conversation lane keeps its
runs' label; its runs are admitted like any other.

## Admission

Every queued job of ordinary work carries its admission (`jobs.decision`,
store version 5):

| `decision` | Meaning | A claim |
| --- | --- | --- |
| NULL | awaiting warden's decision | leaves it, with the note `awaiting warden's coordination decision` |
| `start` | warden decided it starts (`decision_id`) | takes it, when its worker claims; the attempt row records the decision |
| `defer` | warden deferred it; `defer_until` when its time comes | leaves it, with the deferral's reason and reconsideration |

A decision of scope **run** (the default of `start` and `defer`) stands for
the run's later jobs on that worker: a continuation queued afterwards (an
answer, a child's fact, a resume, a recovery) is admitted or deferred at
once by the run's latest standing decision, without asking warden again. A
decision of scope **job** applies to the queued job only. A later decision
on the run supersedes the earlier one for what comes after it.

### Admission by rule

`coordination.admit` in `workers.json` declares what is admitted without a
turn (controllable_run p3):

```json
"admit": { "workflows": ["warden/recover"], "idle": true }
```

It acts once, when a job is queued, on a job whose run has no standing
decision (a standing decision of warden's is never overridden):

- `workflows`: a job of a listed `<workspace>/<workflow>` is admitted. The
  decision names no worker, so it holds wherever the run is placed.
- `idle`: a job is admitted when its worker is known, available (heard
  within 45 s), open to new runs and not degraded, holds no ordinary attempt
  (every lane but coordination counts), and has no other admitted job
  queued or claimed. A burst therefore starts one job and leaves the rest
  to warden's turn.

Each such admission is a decision like warden's: `by: rule`, `start`, scope
`run`, `detail: admit.<rule>`, the rule named in its reason. The `queued`
event says `admitted by rule admit.<rule> (decision N)`; an event opens no
turn, so the next turn reads it. `agdev core coordinate view` names the rule in
force; the decision lines and the run view say `by rule`. Removing the
setting ends it; jobs it admitted keep their decision. Measured basis
(controllable_run p3 report 1): 81 % of single-start turns had decided a
job on such an idle worker, and no deferral of warden's would have been
bypassed.

Coordination runs themselves are admitted by their lane: the coordination
lane claims the oldest queued coordination run while none is open there,
without any decision. A decision about a coordination run is refused
(`decision-self`).

A worker claims **every** admitted job of its own, however many attempts it
already holds (`agdev core exec claim` takes one per call; the executor claims once
per tick). One open attempt per run stays the record's rule; a worker's
stops, ends, logs, publication and adoption are per attempt
([workers.md](workers.md)).

## Events and turns

What prompts warden to look is an **event** (`coordination_events`):

| Kind | When |
| --- | --- |
| `queued` | an ordinary job was queued (with what its standing decision did, if any) |
| `attempt-ended` | an ordinary attempt ended (outcome and situation) |
| `worker-available` / `worker-unavailable` | a worker reported after silence, or fell silent (45 s) |
| `worker-degraded` (failure_farming p3) | an agent's login is lost on a worker: its queued work for that agent waits there; a run whose placement is not a person's may be placed elsewhere. `worker-available` follows when the login check passes again ([workers.md](workers.md) *Agent login*) |
| `worker-degraded` / `worker-available` (worker_gate p1) | a person closed a remote worker to new runs, or opened it ([workers.md](workers.md) *Accepting new runs*). A job waiting for a closed worker reads `servable: false` (note "closed to new runs"); a run that already worked there goes on |
| `reconsider` | someone asked for another look (`agdev core coordinate reconsider`): a working agent, recovery, a person |
| `wake` | a deferral's time came (`--until`) |
| `transfer` (ch-0012 p3) | a transfer's phase changed (requested, verified, refused, resolved): informational; a **published** transfer with no standing decision is itself a need, whether or not it has a job |

Events are durable and are **taken** by the coordination attempt that had
them (`agdev core coordinate events --take`; every event older than an attempt is
taken by it when it ends). Events alone wake nothing: a **turn** (one
coordination run, `coordination_batches`) is opened when something awaits a
decision — a job with no decision, a deferral whose time came or whose
named event happened, a reconsideration request, a published transfer
without a decision (ch-0012 p3, read from the transfers index, so taking
the event cannot erase it) — and no turn is open. The
claim, the end of an attempt and the executor's reconcile all call it; a
burst makes one turn, and events that arrive while it runs are read by it
(`agdev core coordinate events`) or by the next turn. A turn closes when its
attempt ends, with the number of decisions it applied.

The turn's run is an ordinary run of the configured workflow (requester
`WFE`, receipt `coordinate:turn-<n>`), with its own record, log and folder.
Its request names why it was opened.

**Judgment unavailable.** A coordination attempt that ends without a
decision (a model failure, an interruption) closes its turn; whatever still
awaits a decision opens the next one. After three turns in a row without a
decision, automatic turns pause for ten minutes: the pause is visible
(`agdev core coordinate view` STALLED, the observation's `coordination.stalled`,
Observer tells the owners), `agdev core coordinate wake` opens a turn at once, and
the pause ends by itself. Nothing is admitted by a hidden rule meanwhile,
and nothing queued is dropped. A turn whose run disappeared (its job dropped
or cancelled, no attempt open) is closed as `lost` by the next look. A
coordination run is never sent to recovery (Observer's `[recovery] exempt`);
its failure is told to the owners and retried by this path.

## Decisions

`agdev core coordinate start|defer|assign|note` records one decision (`decisions`):
who (the coordination run's agent inside its attempt, else `--by`), the
action, the run, the job, the worker, the scope, the reason, observations and
assumptions as given, the reconsideration of a deferral (`until`, `on`), the
basis it was made on, its state and what came of it (`attempt`: the attempt
it admitted; `batch`: the turn).

- **start** `[--worker <id>]`: the job is admitted on the run's node; with
  `--worker` the run is moved first (below).
- **defer** `--until <time>` / `--on <events>`: the job waits; the wake time
  is an event, a named event kind happening is a reason to look again, and
  without either the next turn looks at it anyway.
- **assign** `--worker <id>`: moves the run between attempts without
  admitting it (`run.assign` by warden, `via: coordination`).
- **note** `--text`: a note the run's agent reads in its next brief
  (`Execution coordination:` — the decision it started by, who shares its
  node, the notes), and anyone reads with `agdev core coordinate notes`.

**Basis.** The view gives each queued job a basis token: the record's
sequence, the job and its state, the run's node, the ordinary attempts open
on the worker. A decision made with `--basis` whose token no longer holds
is recorded as `stale`, applies nothing, and answers the facts as they are
now (`agdev core coordinate` exits 1). A changed load sample is not part of the basis.
Without `--basis` the decision applies to what is there now.

**Placement.** `executor.placed` records where a run's node came from at
creation (`request`, `workflow`, `project`, `default`), and `run.assign`
keeps who moved it and why. A node the request named (`input.placement`), its
owner's amendment, or a node a person (anyone outside coordination) assigned
last, is a **placement constraint**: warden's move is refused
(`placement-constraint`, recorded as such) and the view says so — the queued
row and the run facts carry `placement {revision, required, source,
uncertain}` (ch-0012 p1, [workers.md](workers.md#placement-ch-0012-p1)). A
history that cannot be explained is `uncertain`, and nothing moves it
automatically. A node a workflow, a project or the area's default chose is a
preference warden may change; its own moves are not constraints. A move
happens between attempts only; a run with a retained session gets a new one
on the other node (the record replaces it at the next attempt), worker-held
files follow the worker's publication, and a dependency the other node lacks
is a fact in the view (the worker's profiles and host facts), not something
this operation checks.

**Bound to a placement** (ch-0012 p1, store version 13). Every decision
records the placement revision it was made at (`decisions.placement`; after
its own move, the new one). A `start` — warden's or a rule's — admits only
while the run is still at that revision on that worker: after a move (away,
or away and back) an earlier start no longer authorizes anything, the job
awaits a decision again with a note saying why, and a `reconsider` event
makes it visible to the next turn. A `defer` is about time and survives a
move; a hold is the record's and is untouched. A row from before revisions
were kept counts only when made after the run's last placement change.

**What a decision did.** `start`, `defer` and `assign` answer `effects`
(`assigned {from, to, revision}`, `standing {worker, revision}`, `admitted
{job, worker}`, `deferred`, `queuedJob`) and, when no job is queued,
`blockers`: what the run waits for, who acts next and what wakes it (an open
attempt, a hold, a node's external wait with its holder and deadline, no owed
input). A permission or a move alone starts nothing; a job-scoped start with
no job stays refused (`no-job`). `agdev core coordinate … --json` carries both
beside the notes.

| Historical decision | Behaviour now |
| --- | --- |
| 1423 (admit.idle started a request bound to a GPU worker on studio) | A direct delegation declaring `--node <gpu-worker>` creates the child on that worker; idle capacity on studio cannot admit it. A text-only request stays unconstrained until its producer names the worker (ch-0012 p2) |
| 1430 (start, scope run, no job, after a move) | Answers `standing` on the worker at the new revision, `queuedJob: null`, and the blockers: the node's external wait (holder, deadline) and no owed input |
| 1432 (start with no job, then an instruction) | The instruction queues a resume job; the standing start (same revision) admits it; the claim begins the attempt — each a separate fact |
| 1444 (move refused during an open attempt) | Still refused; a standing start on studio could still admit a job before the move is recorded (fenced from an accepted transfer in ch-0012 p3) |

**Racing.** Decisions and claims are serialized in the store: two decisions
on one job leave the later one in force and the earlier `superseded`; a
decision on a run whose attempt is open is refused (`attempt-open`); two
claims of one job make one attempt; a job keeps its decision through a
restart. `agdev core coordinate apply --file` applies several decisions one by one
and reports each, so a failed batch is retried for its failed members only.

## The view

`agdev core coordinate view [--json]` (`ExecStore.coordinationView`) is what
warden decides from — small, with deeper reads on demand:

- every worker: contact, measured load (`load`: cpus, load averages, memory,
  GPUs; from the executor's heartbeat, with its time), profiles, host facts,
  and its open attempts with the run's request (first lines), active nodes,
  last recorded progress and log time;
- every queued ordinary job: admission, its decision, why it was queued, its
  request (its first 600 characters, whitespace collapsed — a requester that
  has something for warden says it first: signaller heads a long task's
  scheduled piece with whether it may wait and when it should start,
  big_long_task p2), what is ready, whether its worker can serve it now, the placement
  constraint, the basis token;
- recent decisions, pending events, the open turn, a stall, recent turns;
- (ch-0012 p3) open transfers, with or without a job: run, node, source and
  target worker, phase, who holds the next move and what it waits for, the
  source checkpoint and its state, the placement revision, the transfer's
  `uid`, and whether it awaits a decision.

### Transfers (ch-0012 p3)

A transfer ([runs.md *Transfers*](runs.md#transfers-ch-0012-p3)) reaches
coordination once WFE verified the source's publication (`published`).
Coordination decides it like a move, with the transfer's facts:

- **approve**: `agdev core coordinate assign <run> --worker <target>` (the
  assignment is the approval; the continuation is queued at once and awaits
  admission like any job) or `start <run> --worker <target> --scope run`
  (approved and admitted for the new placement). Another worker is refused
  (`transfer-target`); only the owner retargets. Under the run's lock the
  reducer re-reads the transfer's phase, any open attempt and P1's
  constraint; an approval is used once.
- **defer**: `defer <run> --until … --on worker-available`, e.g. while the
  target is busy or offline. A deferral without a job is kept: it stands
  until its time or its named event, and an unavailable target does not make
  coordination look again by itself.
- **refuse**: `agdev core coordinate refuse <run> --reason …`. Nothing moves;
  the node stays parked and the refusal stays visible until the owner, a
  person or a recovery resolves it (`agdev core run transfer-resolve`); a
  delegating parent is woken through its delegation (`needs-person`). An idle
  worker is never a reason to send the work elsewhere.

An area without coordination applies the same checks automatically: WFE
assigns the run to the target as soon as the publication is verified
(`via: transfer`, movable), and the job waits for that worker like any other.
The transfer's facts for the observation (P4): its uid, phase and transition
times, the next actor, the decision, the source checkpoint, the job, the
attempts and the take-up or refusal, all from the record and this view.

Deeper: `agdev core run show <run> --history`, `agdev core exec status <run>`, `agdev core run
state`, the attempt's log, `agdev core observe`. Missing facts are shown as missing
(a request that cannot be read, a worker never heard from), never guessed.

## Where it shows

- `agdev core observe`: `coordination` (configured, turn, stalled, awaiting,
  deferred, needs, pending events, overdue deferrals, last turn);
  per run `queue.job.admission` and `decision`; a queued job awaiting or
  deferred has `waiting.responsible = coordination`; `workers[].slots` every
  open attempt with its decision, `workers[].load`.
- Status in short ([runs.md](runs.md)): `Queued · Awaiting warden's
  decision`, `Deferred · By warden, until …: <reason>`, `Queued · Starts when
  its execution node next claims`, `Starting · Its execution node took the
  job`.
- The run view: Execution node with its provenance and moves; Coordination
  (the last decisions); in Detail, who shares the node and the decision the
  attempt started by. Home: every open attempt per node, queued jobs by
  admission, the measured load.
- Observer (agobserver `docs/workflow.md`): a job awaiting or deferred is a
  legitimate queue wait; a deferral past its time without a later decision,
  and turns ending without a decision, are told to the owners (family
  `coordination`); a coordination run's own failure is told, not recovered.

## Limits

- Every turn is a model run; the rule above exists to open fewer of them. Measured in improve_wfrun p4: about 20 s and US$0.13 per turn on
  `sonnet`. Since controllable_run p2, warden's `coordinate` declares `execution.copy: none`: a turn
  makes no copy of the project and commits nothing ([storage.md](storage.md) *Runs without a copy*). A run's first job costs a turn unless it joins one; a run's
  later jobs are admitted by its standing decision without one.
- The status reads `By warden` for any deferral, also one recorded by hand with `--by`; the decision names
  the actual actor.
- A coordination run that is interrupted stays held, and its incident stays open until someone cancels it:
  the next turn has already taken over its work.

- Nothing predicts a collision. Shared host state (`/tmp`, ports, displays,
  GPU memory, process names) is shared between attempts on a node; the brief
  says so and warden's notes can name paths. A collision is observed after
  the fact, reconsidered and revised.
- A decision admits a job; whether the worker can serve it (profile, copy,
  dispatch) is still the worker's, and the job's note says so.
- Live migration of a running attempt does not exist: a move takes effect
  at the next attempt. Stopping an attempt is `agdev core run stop`, with its
  actual outcome.
- Recovery of an unavailable executor is unchanged: no execution service,
  no turns; the owners are told.
