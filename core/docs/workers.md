# Execution nodes (workers, project_migration p7)

One **coordinator** — the WFE service of an area and its execution store —
keeps every run's record. Runs are performed by **workers** (execution
nodes): each has its own processes and its own disk, and holds as many
attempts at once as warden's coordination admitted (improve_wfrun p4,
[coordination.md](coordination.md)); an area without coordination keeps one
attempt per lane.
Code: `server/workers.ts` (configuration, node choice, record-copy
alignment), `server/exec.ts` (the store), `server/workerApi.ts` (HTTP),
`cli/remote.ts` (`agdev core` on a remote worker).
A remote worker runs this repository's `agautolab` and `core/cli`
from a release of its own, installed and updated by `agdevctl worker …` and
`agdevctl worker-host …` ([install.md](../../docs/install.md#workers)); it
reports that release with its heartbeat (`release`, `releaseDiffers` in
`GET /api/workers`) and follows the coordinator's by itself: its follower builds
a new release, claims nothing new once it is built and switches when no attempt
is live (`update` in `GET /api/workers`; double_layer_network p3).
A worker host may be Linux (systemd user units) or a Mac (LaunchAgents in the user's GUI session, which is where
Claude Code's keychain login is readable): [install.md](../../docs/install.md#a-mac-as-a-worker-host).
When a node should be a worker rather than an installation: [nodes.md](../../docs/nodes.md).
A worker also runs the **project services** declared for it, from each project's `main` ([services.md](services.md)).

## Configuration

`<area>/workers.json` on the coordinator:

```json
{ "default": "main",
  "coordination": { "worker": "main", "lane": "coordination", "workspace": "warden", "workflow": "coordinate" },
  "workers": {
    "main": { "local": true, "label": "the coordinator's host", "lanes": ["conversation", "coordination"] },
    "gpu-worker":  { "label": "the GPU PC", "tokenFile": "workers/gpu-worker.token" } } }
```

- Ids match `^[a-z][a-z0-9-]{0,31}$`; they are logical names recorded in
  runs, not host names.
- `"address"` (optional, any worker): the host name people's browsers reach
  the node by, for links to its project services ([services.md](services.md)
  *Seeing it*). Without it: the name the node reports, its host's own.
- Exactly one worker is `local`: it shares the coordinator's files, its
  agents work in the run's record copy itself, and its executor reaches the
  store through the CLI (`agdev core exec … [--worker <id>]`, the local one by
  default).
- Every other worker reaches the coordinator over HTTP with its token.
- No file: one local worker, `local`.
- `lanes` (optional, p8): the extra lane names the worker's executor serves
  beside `default` (see "Lanes" below). A legacy object (`{"conversation":
  1}`) is read as its names.
- `coordination` (optional, improve_wfrun p4): the worker and lane that carry
  coordination runs, and the workspace and workflow they are created from
  ([coordination.md](coordination.md)). Without it every job is admitted as
  it is queued and each lane holds one attempt. `coordination.admit`
  (controllable_run p3) declares the admission rule: listed workflows, and
  jobs on an idle worker, are admitted without a turn
  ([coordination.md](coordination.md) *Admission by rule*).

On a remote worker, `<worker area>/worker.json`:

```json
{ "coordinator": "http://<coordinator>:8098/", "worker": "gpu-worker", "label": "…",
  "tokenFile": "worker.token", "facts": { "os": "…", "godot": "…", "display": "…" } }
```

beside `worker.token`, `gitea.json` (+ its token file) for Git, `shares.json`
for the host's shared areas, `copies/` (run copies), `overlays/<project>/`
(host files copied into a run's envelope beside its checkout) and `.local/` (logs, state). Its
launcher sets `WFE_WORKER_AREA`; with it and no `WFE_REGISTRY`, `agdev core` is the
coordinator's client.

## Which node performs a run

Chosen once, when the run is created, and recorded as `executor.node` in
`run.create`. The first given wins:

1. the request's `--node` (`agdev core request`, the browser's request route);
2. the workflow's `execution.node`;
3. the project's `execution.node` (`project.yaml`);
4. the area's `default`.

An unknown node is refused before anything is created, saying who named it (the request, which workflow, which
project's `project.yaml`) and which nodes this installation has. A project names a node only when it needs that
one (a GPU, a display); without the name the installation's default runs it, so the same source runs on any
installation (double_layer_network p6). The lane needs no node name either: a lane the node does not declare is
served by its default lane. Every attempt of the
run is performed by that node. `agdev core run assign <run> --node <id> --reason …
--by …` (`run.assign`) changes it between attempts, recorded with who and
why; nothing changes it by itself, and a lost worker's run is never sent
elsewhere. A record without a node (made before p7) is read as the default's;
`agdev core runs assign-nodes --by …` records the node of every unfinished run.

## Placement (ch-0012 p1)

Where a run is performed is a property of the work, decided once and kept through dispatch, admission, recovery and
claim. One calculation (`placementOf` in `shared/run.ts`, `ExecStore.placementOf`/`stampOf`) is read by creation,
coordination, the claim, `agdev core run show` (text and `placement` in its JSON), the run detail route
(`RunResponse.placement`), `agdev core delegate show` and the coordination view. The facts it keeps apart:

| Fact | Where it is recorded | Authority and lifetime |
| --- | --- | --- |
| Required worker | `input.placement {node, by, at, via?}`, with `executor.placed: request` | The request's explicit `--node` (`agdev core request`, the browser's request, `agdev core delegate request --node` — `via` the delegation UID). Frozen with the request, never inferred from its text, never rewritten. A record made before carries only `executor.placed: request`; the requirement is replayed from it (the node at creation: the first assignment's `previous`, else `executor.node`) and marked `replayed` |
| Preferred worker | `executor.placed: workflow \| project \| default` | When nothing is required: the workflow's `execution.node`, the project's, else the installation's default. A preference: coordination may move it |
| Current assignment | `executor.node` and `assignments[]` (`node, previous, at, by, reason, seq, via, amends?`) | Creation, then each `run.assign` in order, with its cause and actor. `via: coordination` is warden's move |
| Effective constraint | derived | The requirement; or an explicit, authorized **amendment** of it (`run.assign` with `amends`); or, without a requirement, the last assignment by anyone outside coordination (a person's manual pin, as before). Coordination never moves a constrained run |
| Eligibility | derived at admission and claim | The effective constraint, plus the worker known to this installation, available and open to new runs, its lane, the run's copy (`execution.copy: none` runs only on a local worker), profile, session and gate |
| Admission | `decisions` (`placement`: the revision it was made at) | Permission to claim eligible work for one placement: a start stands only while the run's placement revision is the one it was made at |
| Continuation | the record's owed inputs, resume, recovery | What warrants another attempt. A permission or a move alone starts nothing |

The **placement revision** is `p<seq>` of the entry that last changed placement (`run.create` → `p1`, else the last
`run.assign`); unrelated progress does not change it. A worker id belongs to one installation; a model profile, a
graph's node id (a delegate node) and a worker are different things, and resource availability is a fact of the
worker, not of the run.

**Changing it.** `agdev core run assign <run> --node <w> --reason … --by …` moves a run between attempts. A run with a
required worker (or an amended one) moves elsewhere only with `--amend`, and only through a channel that establishes
the owner's authority: the owner's own shell on the coordinator — not an executing attempt (`WFE_ATTEMPT`), not a
command a worker forwarded (`AGDEV_FORWARDED_BY`). `--by` names who is recorded; it never authorizes. Without `--amend`
the conflict is refused (`placement-required`, naming who set the requirement); without authority it is refused
(`placement-authority`). The reducer enforces the same rule for records that carry `input.placement`. A move
withdraws a start admitted for the earlier placement (the job awaits a decision again, visibly: its note and a
`reconsider` event), keeps deferrals and holds, and applies a standing decision made for the new placement.

**Decision table.**

| Case | Behaviour |
| --- | --- |
| Required worker named, known, available | created there; admitted there (rule, standing or warden); claimed there only |
| Required worker unknown at request or dispatch | refused before anything is written (`node-unknown`) |
| Required remote worker for a run without a copy | refused before anything is written (`copyless-remote`) |
| Required worker temporarily unavailable or closed | the job waits; the view shows the blocking fact and who acts next; nothing falls back |
| Required worker removed from `workers.json` after creation | the job waits with the note *blocked: … nothing falls back* until the worker is back or the owner amends; a delegation not yet delivered is refused and told to the parent |
| Contradictory: a repeated receipt with another (or no) worker | refused (`placement-conflict`), plain request and delegation alike; the original stands |
| Contradictory: coordination or an agent moves a required run | refused (`placement-constraint` / `placement-required` / `placement-authority`) |
| No requirement | the preference places it; coordination may move it between attempts |
| A history the calculation cannot explain (a move recorded against a requirement before it was enforced) | the actual assignment is kept, marked `uncertain`; no automatic move; only the owner moves it |

**Fences.** The claim marks its job claimed only while the job is still for the claiming worker (the store), then
begins the attempt with the placement it read (`attempt.begin` `placement {worker, revision}`); a move recorded in
between refuses the begin under the run's lock (`placement-changed`), and the job is queued again for the run's
current placement — not dropped. Lock order: the run's lock (run.json) is never taken inside a store transaction;
`run.assign` takes the run's lock, then the store follows; the claim takes the store, then the run's lock. If only one
write succeeds, the record is the authority: a claim re-points the job to the record's worker and a stale admission no
longer holds; a fenced begin leaves the attempt row `refused` and the job queued.

### Transfers between workers (ch-0012 p3)

A run's work moves to another worker after it began through a **transfer** ([runs.md *Transfers*](runs.md#transfers-ch-0012-p3)):
the attempt executing a node asks for it (`agdev core run transfer`), ends normally, and WFE carries the obligation
to the destination. Placement facts it keeps: the requirement and P1's constraint stay authoritative (a transfer
is refused when the run is required, amended or pinned elsewhere: `placement-required`); the placement revision
stays the same from intent until the assignment to the target, which changes it like any move (standing starts
for the old placement no longer hold); a move WFE records itself because the area has no coordination is
`via: transfer`, a movable placement like coordination's, never a person's pin. After the take-up the ordinary
rules govern later moves.

Both sides must run a release with transfer support: a remote worker reports `facts.transfer` with its heartbeat
(`v1`); the request names a worker that does not (`transfer-unsupported`), and the claim of a transfer's
continuation waits on a destination that does not, until it has updated. Ordinary work goes on on older workers.
The source worker publishes its copy as after any attempt (`agdev core exec finished`, its `reconcile`); WFE counts
that checkpoint only once the coordinator's record copy is aligned with it; a worker without the copy verifies
nothing. A copyless run moves only between local workers (`copyless-remote`).

## The queue and the attempts

- A worker claims only jobs of runs assigned to it, oldest first among those
  warden admitted (improve_wfrun p4: `jobs.decision = start`; a job awaiting a
  decision or deferred waits with that in its note). Jobs of other workers
  are left as they are: neither taken nor dropped. Without coordination
  configured, it claims when its lane's one attempt is free.
- A job its worker cannot serve now waits with the reason in its note
  (`waiting for worker …`): a profile it does not offer, a session policy
  its harness cannot keep, a dispatch that could not be published. It is
  not dropped and not given to another worker. A run that is cancelled,
  held or already open still has its job dropped, as before.
- One open attempt per run (the record). A worker holds several attempts at
  once (the store, p4): each with its own process, log, stop, end, checkpoint
  and adoption; a worker's `slots` lists them.
- A claim may carry the worker's receipt: the same receipt again gets the
  same answer (a lost answer is not a second attempt).

## Lanes (project_migration p8, improve_wfrun p4)

A lane names which claim loop of a worker's executor serves a run. Before p4
each lane had a capacity (the conversation lane let a Front answer while a
long attempt held the one default slot); since p4 a lane has none: ordinary
work in every lane is admitted by warden's decisions, and the one lane with
a rule of its own is the **coordination lane**, which takes coordination
runs one at a time without a decision ([coordination.md](coordination.md)).
A worker declares its extra lanes in `workers.json` (`"lanes":
["conversation", "coordination"]`).

- A workflow names its lane with `execution.lane: <name>` (the project's
  `execution.lane` is the fallback; same pattern as node ids). It is part of
  the approved definition and frozen into the run at creation as
  `executor.lane`; absent means `default` and is not recorded.
- A claim is made in one lane: `agdev core exec claim --lane <name>` (HTTP: `lane`
  in the claim body); without it, `default`. In the coordination lane it
  takes the oldest queued coordination run while none is open there; in any
  other lane it takes the oldest admitted ordinary job of the worker,
  whatever lane its run names (the run's lane, `executor.lane` when the
  worker declares it, else `default`, is recorded on the attempt). A claim
  in a lane the worker does not declare is refused (`lane-unknown`). Without
  coordination configured a claim takes only its own lane's jobs and is idle
  while that lane's one attempt is open (as before p4).
- The attempt row records its lane (`lane`, NULL = default; store
  version 4). `agdev core exec adopt` answers each attempt with its lane, so a
  restarted executor hands it back to that lane's loop.
- Views: a worker's `busy` (observation: `slot`) is its first open
  default-lane attempt (what "the slot" was); `slots` lists every open
  attempt with its lane and the decision that admitted it, `lanes` the
  extra lane names, `load` what its executor measured of its host.
- The executor (autolab `wfexec`, setting `lanes = ["coordination"]`) runs
  one claim loop per extra lane and tends every attempt it holds on its
  own; heartbeat (with the host's load, `--facts-json`), reconcile
  (`--holding` with every lane's attempts), notifications and intake stay
  with the default lane's, on a keeper thread.
- The coordination lane is the coordinator's host's: a remote worker's
  `agdev core exec claim --lane` is refused. A remote worker holds several
  attempts too; its bookkeeping (`state.json`) is changed under a lock, so
  its executor's keeper, claims and ends may run at once.

## Reports and their owner

Every report names its attempt, and only the attempt's worker may make it:
`started`, `session`, `context`, `finished`, the worker's checkpoint. A
report from another worker is refused (`attempt-foreign`). `started` and
`finished` repeated are accepted and answer what was recorded. A late report
of an ended attempt changes nothing. Stops are per worker (`agdev core exec stops`):
a requested stop stays pending in the views until the owning worker reports
the end; the coordinator never looks at a remote worker's process ids.

## Where a remote worker's run lives

| | Coordinator | Remote worker |
| --- | --- | --- |
| Copy | the **record copy** (`<workspace>/.agdev/runs/…/source`, as in [storage.md](storage.md)) | its working copy, `copies/<workspace>/<workflow>/<run>/source` (the run envelope above it; announced as `facts.layout: envelope`, an older worker keeps `tree`) |
| `run.json` | the authority, in the durable record beside the tree (improve_wfrun p2): every operation writes it, under the run's lock | a snapshot brought back after each command; never written there, never uploaded |
| Run folder documents | uploaded into the durable record before each forwarded command and at the end | written by the agent, in a real folder |
| Code | follows the worker's commits at each worker checkpoint | edited, built and run by the agent |
| Attempt log | `<area>/.local/exec/logs/<attempt>.jsonl`, shipped by offset with every heartbeat and at the end | written by the harness |

**Dispatch.** A remote worker's claim first publishes the run's branches
(a checkpoint `dispatch to <worker>`) and answers with every repository of
the copy, its run branch and the published commit. The worker clones or
fetches them (submodules, nested ones included, initialized as the copy
has them), moves each branch only forward to that commit, brings the run
folder and stages copied input sets from its own share, checking each file
against the recorded hashes. A commit it cannot reach, a branch that went
another way, a share it does not have: the attempt ends interrupted with
`preparation on <worker> failed: …` and the run is held with that reason.

**Forwarded commands.** On the worker, every `agdev core` command but `exec` and
`share` goes to the coordinator: the run folder and the files the command
names (relative paths, absolute paths inside the copy, and files outside it,
carried into `.local/wfe-forward/`) are uploaded first; the coordinator's
own `agdev core` runs it in the record copy with the attempt's id; its output comes
back with the record copy's paths rewritten to the worker's; the run folder
comes back after. `agdev core share …` reads the worker's own shared areas.

**The end.** `finished` uploads the run folder, ships the log and reports the
end. The coordinator records `attempt.end` and opens a checkpoint of mode
`worker`; the worker brings the record back into its copy, commits and pushes
its run branches (submodules first, as [runs.md](runs.md) *Publication*), and
reports the steps. The coordinator then aligns the record copy: each
repository fetched and moved forward to the pushed commit (never backwards,
never forced), `run.json` kept as it is. Until that checkpoint is published,
the coordinator publishes nothing of the run and integration waits; then
integration runs on the coordinator as before, on the worker's commits.

**Deletion** ([storage.md](storage.md) *Lifetime*). A deleted run's worker copies are removed: each worker that ran it gets
a storage task `remove`, picked up on its heartbeat.

## Contact lost, restarts

- A worker whose last heartbeat is older than 45 s is `unavailable` in the
  views: contact is lost. Its open attempt stays open and assigned; nothing
  is ended, rerun or moved because of the silence.
- A worker that cannot reach the coordinator claims nothing. Its running
  attempt goes on; its reports are retried. Its agent's forwarded commands
  fail with the reason.
- The worker keeps its bookkeeping in `<worker area>/.local/worker/state.json`
  (every held attempt: copy, log offset, process id; changed under a lock
  since p4). The executor's launch gate writes
  `<log>.exit` when the agent's process ends. After a restart the executor
  re-adopts a live process (`agdev core exec adopt`); `agdev core exec reconcile` ends an
  attempt whose process is gone with what its exit file says, or as lost
  (`unknown`, held); a launch that never registered is lost after two minutes.
  A checkpoint still owed is published again; without a copy on the worker it
  is recorded as `nothing`.
- A session (`execution.session: run`) is resumed only on the worker that
  holds it: a session missing from a worker's store is replaced through the
  existing record (`attempt.session replaced`), and an assignment to another
  worker starts a new session.

## Agent login (failure_farming p3)

A node whose agent cannot log in takes no work that needs that agent. The **offer** already decides what a node
claims; this rule only removes from it the profiles that need the lost agent. Today the only such agent is
Claude Code (`claude`): a profile or default whose backend is `claude_code / …`.

- **Health.** The coordinator keeps one entry per worker and agent: `{ok, reason, since, by, attempt, checked}`
  (exec store, table `health`).
  - It turns false when an attempt there ends with kind `auth`: WFE reads that from the attempt's log
    ([observation.md](observation.md) *End kinds*), by `agdev core`. It also turns false when the worker's own check fails,
    by the worker.
  - It turns true only when a passing check made **after `since`** arrives.
  - A node with no entry is healthy.
- **The worker's check.** The executor (`wfexec`) runs `claude auth status`, as `agdevctl host_checks` does at
  install. It runs the check at start, every 10 minutes, every 30 seconds while the last check failed (so a
  login made on the host is seen at once), and at once after an attempt it ran ended with a non-zero exit. The check passes when the output says `loggedIn` and its `loginExpiresAt` (if any) has not passed. The result
  (`{ok, at, detail}`) travels with the next heartbeat as `facts.agentLogin.claude`, on the local and the remote
  path alike. A worker on an older release sends nothing: the coordinator still marks the loss from an `auth` end,
  but only a check clears it (workers follow the coordinator's release by themselves).
- **While false:**
  - a queued job that would launch that agent on the node waits with the note "waiting for worker <id>: the agent's
    login is lost on <id> (…)", and reads `servable: false` in the coordination view; work of other agents goes on;
  - `agdev core exec workers` and `GET /api/workers` show `health`, `degraded` (the reason) and "(degraded: …)" in
    `detail`; `agdev core observe` shows `workers[].health` and `degraded`;
  - coordination hears `worker-degraded` once per episode, so warden may place a waiting run on another node where
    the placement is not a person's.
- **When it returns:** coordination hears `worker-available`. WFE then continues every run it handed off itself
  for that node's lost login (`run.recover` by `agdev core`, incident `login:<node>:<attempt>`, reason "login restored on
  <node>"), once per run and node. If a run ends `auth` again after that, the new hand-off says that the check
  passes while sessions fail, and the run stays with the person. A hand-off written by anyone else (warden, a person)
  is never lifted this way.
- **Observer** tells the owners once per episode ("the agent's login is lost on <node>"). The message names the
  runs held for it, if any; it is the same message as for the hand-offs. A second message says when the login is
  back.

## Godot processes on a worker (fixes/stall p4)

Every heartbeat (at most every 30 s) carries `facts.godot`, a read-only inventory of the host's Godot processes
taken by `agautolab/godotps.py`: pid, start time, parent, group, CPU and a class from the evidence that is there.

- `attempt`: it descends, through its live parent chain, from the harness of an attempt the worker holds now.
- `service`: it descends from a project service's process (the worker's last services pass).
- `possible`: no live owner, but its `--path` or working directory is in a run copy (`run`) or a service checkout:
  typically a detached child of an ended attempt, but a person may run a copy's build too.
- `external`: none of this (the person's window, another tool, unknown).

`agdev core exec processes [<worker>]` shows each worker's last inventory; a worker that sent none (a release
before p4) or whose heartbeat is older than 2 minutes is `unavailable`, never an empty list. On a host,
`python -m agautolab.godotps` (the release's agautolab venv) takes one now. Command lines are read for `--path` and
never reported. Nothing stops a process from this inventory, and no class authorizes a stop: a process group, PPID 1,
a file name or idle CPU proves nothing about its owner. Supervised processes are stopped by their handle (*Managed
processes* below).

## Managed processes (fixes/stall p5)

Long or background work is started through the worker's supervisor, never by detaching a shell:
`agdev core process start|status|wait|logs|stop|take-up|collect|capabilities` (`cli/cmd-process.ts`; the worker-local
half is `agautolab/procsup.py`). Design and evidence: devdocs `fixes/stall/p5`.

- **Instances.** Each has a handle `mp-<hex>` and a folder under the worker's `.local/procs/` (the coordinator's host:
  `<area>/.local/procs/`): `record.json` (`ag.managed-process.v1`, revisioned), `out.log`, `exit`, `progress`, `control/`
  (local only), and for a durable job `work/inputs/` (pinned copies) and `work/out/` (outputs). One supervisor per
  instance, in a session of its own, owns the workload: it records the workload's identity (boot, pid, start time) and
  its containment (`group`, `+pdeathsig` on Linux, `cgroup` where the user's cgroup is delegated) before releasing it,
  enforces the deadline, carries out stops and records the work outcome and the cleanup result separately.
- **Lifetimes.** `attempt` (default; deadline 30 min, at most 6 h): stopped when its attempt ends (`finish`, `abandon`,
  stops, timeouts and session-end cleanup in `wfexec`), when the attempt's harness is gone (its gate's identity, kept in
  `AGDEV_ATTEMPT_LEADER`), at its deadline or by `process stop`. `durable` (`--durable --node <n> --deadline <d>`, at
  most 7 days): survives the agent, the attempt, executor restarts and holds; it is ended by its own exit, a stop, the
  run's or node's cancellation, a terminal run or its deadline. A lost supervisor's durable job is adopted by identity;
  an attempt one is stopped. A missing exit is `unknown`, never success, and nothing is relaunched by itself.
- **A durable job and its run.** Before the worker releases the job the run records `process.register` (the
  reservation and the node's wait, `external: process:<id>`, holder `worker <id>`), fenced to the open attempt and
  keyed by the launch receipt (the same `--name` in the same node is the same job). The worker's keeper reports durable
  instances and results with `agdev core exec process-sync` (`POST /api/workers/<id>/processes`): each result is
  recorded once (`process.result`, receipt `process-result:<id>`), which owes the run input kind `process` ([runs.md](runs.md)
  *Continuation*); a held run keeps it until resumed, a cancelled one is not woken. The answer carries the stops the
  worker carries out: the run cancelled or completed, the node cancelled, or `process.stop` recorded. A later attempt
  records `process.take-up` (the node runs again) and copies the verified outputs with `process collect`.
- **Admission and views.** The exec store keeps each durable instance's latest report (table `processes`, store
  version 11). `exec workers`, `/api/workers` and the coordination view show `managed` per worker (outstanding instances
  with their declared resources: `--gpu`, `--display`, `--resources-json`) and `durableJobs` (whether the worker's
  self-test passed). A worker holding an outstanding durable job is not idle for `admit.idle`. Heartbeats carry
  `facts.managed` (capabilities and summaries; no command lines, paths or control data).
- **Capabilities.** At start the executor runs the supervisor's self-test once per boot and release (`sleep` only:
  supervisor SIGKILLed beside an unrelated process, reconcile, stop by handle). Durable launches are refused
  (`unsupported`) where it has not passed, and while the worker drains for a release switch (`draining`).
- **Engines in a session of their own** (a launcher that calls `setsid`/`start_new_session`) are reached only if the
  launcher registers them: the empty file `$AGDEV_PROCESS_DIR/control/children.d/<pid>` (acknowledged with `<pid>.ack`; on
  a worker host also `python -m agautolab.procsup register-child <pid>`).
  Without that (or a Linux cgroup) a stop cannot reach them; the Godot inventory still shows them.
  Since ch-0010 p2 a registration is recorded only with proof of membership, read when it is first seen: the pid
  descends from the workload leader (same start identity), from a member of the workload's own group while that
  group is provably ours, or from a proven child. Register while the engine is still the launcher's child. The ack
  is written after the record: `ok`, `unproven` (never signalled; counted in the cleanup detail) or `gone`. Children
  recorded before p2 carry no proof and are never signal targets; if one is still alive at the end the cleanup is
  `uncertain`, which P6 settles.
- **Rollback control.** `touch <procs root>/launches.disabled` on a host refuses new managed launches there
  (`disabled`); `<area>/managed-processes.json` `{"launches": false}` on the coordinator refuses new durable jobs
  everywhere. Inspection, stops, deadlines, result delivery and cleanup of existing instances go on. A code rollback to a
  release before p5 removes the command; supervisors still enforce their deadlines and their records keep the results
  until a p5 release reports them.
- **Storage.** A deleted run's copy is removed from a worker only after its durable jobs there have ended (they are
  asked to stop first). Job folders are not in the copy, so `finished`, a dispatch, integration and workspace cleanup
  do not touch them. Ended instances are pruned after 7 days once their result was recorded and their cleanup verified.

### Native review windows (fixes/stall p7)

A third lifetime, `presentation`, is a native review window on a display worker ([presentations.md](presentations.md)
*Native presentations*). It is created only by the keeper from a WFE opening in its heartbeat answer
(`presentations.starts`), with the opening's receipt, the launch id WFE assigned, a dispatch validity, the expiry and
the readiness bound (`reservation`); `procsup start --scope presentation` without one is refused, and `agdev core process
start` never makes one. It is outside attempt cleanup (`end-attempt`), result delivery and admission; its deadline is
the opening's expiry (at most 24 h), enforced by the supervisor. Before release the supervisor rechecks the validity,
the expiry and a stop. The viewer gets `AGDEV_PRESENT_READY` and `AGDEV_PRESENT_LAUNCH`; its acknowledgment is recorded
as `ready`, and without it within the bound the instance is stopped (`not-ready`). An exit without a stop is the person
closing it and is never restarted. A lost supervisor's window is adopted by identity (like a durable job).

The keeper reports `facts.display` (`platform`, `session`, `launch`; `touch <procs root>/presentations.disabled` pauses
new openings on that host, `paused`) and the instances in `facts.managed` (with `ready`, `present.receipt` and
`owner.uid`, the owning run's creation identity resolved by WFE). A stop (`presentations.stops`) is bound to the launch:
another launch's stop is refused (`launch`), and a stop that arrives first records the opening as never launched (its
late start is refused). For P6 an open window with no stop due is `respected` and a repair is refused `protected`; a
due stop is the only obligation Observer acts on.

### Missed cleanup and the guarded repair (fixes/stall p6)

The worker still owns normal cleanup. P6 makes a missed one observable until it is settled, and gives the recovery
role exactly one operation to retry it. Design and evidence: devdocs `fixes/stall/p6`.

- **Launch identity.** Every record has `launch` (`ln-<hex>`), fixed at creation (derived from the immutable fields for
  a record written before p6). A handle derives from its receipt and may name another instance after pruning; the
  launch never does.
- **Inspection.** The keeper scans every 10 s. `facts.managed.inspection` gives the scan's own time (`at`), its
  `generation` (the scan's start in ms), `lastSuccess`, `complete` (every record read) and `status`
  (`ok`, `incomplete`, `error`) apart from the heartbeat's time. A failed scan keeps the last observations under their
  own time and says `error`; a newer heartbeat alone proves nothing. Each instance carries `inspected` (boot `same` or
  `changed`; for a live one the supervisor and workload `alive`/`gone`; for an ended one whose cleanup is not verified
  the owned processes left, `survivors`, or null when the process table could not be read), its stop obligation
  (`stop`: requested, stopping or deadline, with its time) and `cleanupNow` (a finished repair's cleanup, else its
  own). An unreadable record is reported as `unreadable` with the error's type only.
- **Retention.** Past the hour (counted from its end, or from a repair, whichever is later), an instance stays in the heartbeat while its cleanup is not verified, its record is
  unreadable, or a repair receipt is not acknowledged. The keeper's process sync keeps running for those (and the
  store row keeps `cleanupNow`). Pruning skips them. The records are on disk, so a worker or coordinator restart shows
  them again.
- **The guarded repair** (`procsup repair`, reached only through the coordinator). Requested by the recovery role with
  `agdev core process repair <worker> <mp-id> --launch --expect-revision --incident --reason`: the open attempt of
  the recovery run Observer submitted for that incident on the instance's owner run (the same check as `delegate
  repair`). No PID, signal, shell or host is accepted. The coordinator records one receipt per incident and launch
  (`cleanup:<incident>:<worker>/<mp-id>#<launch>`, table `process_repairs`, store version 12): the same request
  returns it, a changed one is refused (`receipt-conflict`) unless the earlier one was refused as stale. It is
  dispatched in the worker's heartbeat answer (`cleanups`), local and remote alike, for 10 minutes. At dispatch the
  coordinator checks the validity, the launch and the expected revision against the worker's latest report again and
  refuses a stale one (`expired`, `launch`, `revision`); a replacement worker has no such launch.
- **On the worker** the operation runs under the instance's operation lock (reconciliation skips the instance
  meanwhile) and compares the launch and the expected revision under the record lock, even when a stop was asked
  before. It writes its claim (`repair.state = claimed`) before acting. A live instance with a stop due is stopped by
  the ordinary stop path (a live one without a due stop is `protected`). An ended instance whose cleanup failed has its
  owned members listed again (the workload itself too, when its identity matches; never zero when unreadable): none
  left is recorded as verified without a signal; survivors get SIGTERM, then SIGKILL, each revalidated (boot, group,
  identities). A reboot is recorded without a signal. The terminal state, work outcome, outputs, delivery and end time
  are never changed and `finalize` is not run again; the result is `repair` (`receipt`, `before`/`after` revisions,
  `action`, `result`, `cleanup`, `generation`). An interrupted claim is settled by reconciliation from the evidence
  read again, without signalling survivors. The outcome travels in the next process sync (`repairs`) and is
  acknowledged (`repairAcks`); a refusal travels as `refusals`.
- **Inspection commands.** `agdev core process inspect [<worker> [<mp-id>]]` and `agdev core exec processes` print
  the same projection as the observation's `managedProcesses` (`server/managed.ts`), with the repair each instance
  allows now or what blocks it.
- **Switch.** Observer's cleanup assignments are off unless `[cleanup] assign` (or `cleanup.toml` beside its settings)
  says so; normal cleanup, detection, receipts and verification do not depend on it. A plain `process stop` stays
  idempotent; with `--expect-revision` it is compared even after an earlier stop.

### Who may stop what (fixes/ch0010 p2)

Every stop names its target by worker, handle and launch, and its caller by evidence the worker or the coordinator
holds. Neither a name (`--by`), an environment variable (`WFE_ATTEMPT`), a handle, a PID nor a PID file is authority:
they select, they do not prove. Design and evidence: devdocs `fixes/ch0010/p2`.

| Request | Required authority and target | Route |
| --- | --- | --- |
| Ordinary attempt stop | The live creating attempt on the owning worker: the caller descends from that attempt's launch gate (pid and start identity in the executor's binding), or from the supervisor of a live instance of the same attempt; the instance's run creation UID and launch match | `agdev core process stop <mp-id>` inside the attempt; checked by `procsup` before any control write |
| Durable job stop | The current attempt of the original run (its creation UID), including a later continuation, under its node rules; recorded in the run, carried out by the registered worker | `process stop` (local or not) → `run process-stop` → structured stop obligation in the worker's process sync |
| Owner administration | A person's or the host's route: a terminal (`--owner`), never from inside an attempt; explicit target and reason | `agdev core process stop <mp-id> --owner --reason …`; `install/agdevctl` |
| Timeout, attempt end, harness loss, cancellation | The supervisor or the executor applying a recorded obligation; no agent need be alive | `procsup` deadline, `end-attempt`, reconcile; lifecycle stops in process sync |
| Missed cleanup | The assigned recovery run for the incident, the owner run, launch and due state (P6) | `agdev core process repair` |
| Trial, presentation, shared service | Its own lifecycle; an ordinary agent process stop is refused (`scope`) | `run service end`, `present stop`, the service node |

**Launch binding.** Before it opens an attempt's launch gate the executor writes `<procs root>/attempts/<attempt>.json`
(`ag.attempt-binding.v1`: the gate's pid, start identity and boot, the worker, the run creation UID from the claim,
workspace, workflow, run and scoped node); it is removed at `finish`, and bindings whose gate is gone are pruned
hourly. `process start` takes owner, UID and leader from the binding after `procsup` has found the gate (or a live
supervisor of the same attempt) in the caller's ancestry (`owner.bound`); `process stop` checks the same before it
writes `control/stop.json`, which now names the launch, the caller and a receipt. The check and the write take the
instance's operation lock (as P6 repair and reconciliation do), never while waiting for the supervisor; the
supervisor rechecks the launch in `stop.json` before it signals and sets a request for another launch aside
(`stop.stale.json`). A record started before p2 has no `owner.bound` and is refused to agents (`unverifiable`); its
attempt end, deadline and the owner's route still stop it. A repeated request returns `already-requested`.

Without the evidence the request is refused, never widened: no binding for the attempt (`attempt-unverified`), a
caller outside the attempt's process tree (`not-owner`), another run or attempt (`foreign`), another launch under the
same handle (`launch`), an ended instance (answered as `already-ended`, no signal). A missing attempt context is never
owner authority: `--owner` needs a terminal and refuses any caller inside an attempt's tree.

### Broad termination is refused before it runs (fixes/ch0010 p2)

An ordinary attempt's command tool is checked before anything of the command runs (`agautolab/cmdguard.py`, policy
`cg-1`). The whole request is refused when any executable position in it (pipelines, `;`/`&&` lists, subshells,
`$( )` and backticks, `sh -c`/`bash -lc`, `eval`, `ssh host '…'`, heredocs fed to a shell, wrappers such as `sudo`,
`env`, `timeout`, `nohup`, `xargs`, absolute paths) is: `pkill`/`killall`/`skill` (`broad-name`); `kill` of a group,
`-1` or `0` (`group`); of a PID read from a file (`pidfile`); of targets computed in the command or found by a search
or a port (`derived-targets`, `xargs kill`); `fuser -k` (`port`); `launchctl bootout|kill|stop|remove|unload|disable`,
`orb`/`orbctl stop|restart|shutdown|kill|reset`, `brew services stop|restart`, `shutdown`/`reboot`/`halt`
(`host-service`); or unparseable text that names one of these (`unparsed`). Allowed: the same words as data (quoted,
`echo`, `grep`, a heredoc fed to a non-shell, a commit message), `kill` of a literal positive PID, of `$!` or a variable
set from `$!` in the same command, of `%job`, and `agdev core process stop`. Nothing is evaluated or rewritten.

| Harness | Interception | State |
| --- | --- | --- |
| claude_code (sonnet, opus) | PreToolUse hook on `Bash` passed with `--settings` at every launch (new and resumed sessions); runs under `--dangerously-skip-permissions`; the person's own settings are not changed | enforced |
| agcode | `agautolab.agcode_run` wraps the `run` tool of every preset before `subprocess.run` | enforced |
| codex | a configured hook runs only after the person trusts it in their own Codex config (`trusted_hash`); not enabled | unsupported |
| gemini_cli, agy, trial command | no verified blocking interface | unsupported |

Scripts, interpreters (`python -c`, `node -e`, a script file) and the programs they start are not inspected; direct
signals from any same-account process remain possible (P3). The refusal says why and names the managed route; no part
of the command ran. Each refusal is recorded without command text in `<procs root>/../guard/decisions.jsonl` (time,
policy, worker, harness, attempt, code, outcome); no alert is raised. Mode per worker and harness:
`<procs root>/../command-guard.json` `{"mode": "enforce"|"observe"|"off", "harnesses": {"agcode": "observe"}}` (absent:
`enforce`); `observe` records what would be refused and lets it run. The heartbeat's `facts.managed.commandGuard`
shows the policy and each harness's mode or `unsupported`; `facts.managed.stopAuth` the stop authority version.
`python -m agautolab.cmdguard check '<command>'` classifies a text without running it.

### Execution identities (fixes/ch0010 p3)

Command checks and stop authority cover what passes through a harness hook or `agdev core process`. The OS boundary
that covers everything else (scripts, unsupported harnesses, detached descendants, direct writes) is a **leased
execution identity**: each concurrent attempt runs as one non-admin OS account of the worker's pool, so `kill(2)`
and file modes keep it away from the worker, the person's desktop, services and every other attempt.

| Part | Where | Who writes it |
| --- | --- | --- |
| Pool and mode | `<procs root>/../isolation.json` `{"mode": "off"\|"observe"\|"enforce", "pool": ["agrun01", …], "launcher", "base"}` (absent: `off`) | the owner's provisioning, then the worker account |
| Accounts | `agrun01 …`, primary group `agrun`, home = lease root `/var/agdev/leases/<id>` (2750 `<id>:agdevw`); never in admin/staff/sudo/docker | `install/runtime/agdev-lease-provision` as root (the owner's action), `--remove` undoes it |
| Launcher | `/usr/local/libexec/agdev/agdev-lease`, root-owned; `probe`, `sweep TERM\|KILL` (`kill(-1)` as the identity), `clean`, `exec` (a launch gate whose `go` is a JSON header: argv, cwd in the lease root, the exact environment) | provisioning |
| The only privileged path | sudoers: the worker account may run the launcher, only as the pool's identities, without a password; it refuses to run as root | provisioning |
| Lease store | `<procs root>/../leases/<id>.json` (0700): `free → reserved → running → releasing → free`, or `quarantined`; a generation per lease, the worker, boot, run creation UID, attempt, scope and gate | `agautolab.leases`, under one lock |

A lease is reserved before anything of the attempt runs and bound to the gate before the gate opens (the P2 order).
Release sweeps the identity's processes, confirms that none of its uid is left and empties the lease root; anything
not confirmed (an unreadable process table, a survivor, a failed clean) leaves it `quarantined`, never reused. A lease
of another boot, or of an attempt the worker no longer holds, is reconciled the same way. A full pool is a capacity
wait, an unprovisioned worker a named blocker. `facts.managed.isolation` (`ag.isolation.v1`) reports mode, pool counts
by state, `ready` and blockers (an account that is missing or holds a forbidden group, a launcher not root-only, a
protected path the identity can read or write). `python -m agautolab.leases status|probe|release --root <procs root>`
shows and settles leases on the worker.

Publication and integration never run code a copy carries: every Git command of the service runs with
`core.hooksPath=/dev/null` and `core.fsmonitor=false` (`server/git.ts`). The leased launch itself, the attempt-scoped
client and enforcement are staged in ch-0010 P3 (an episode record kept local); until a worker
reports `ready`, its attempts run as before under the worker account and no coverage is claimed for them.

## Accepting new runs (worker_gate p1)

A person can close a remote worker to new runs, and open it again, from aghangout's top page, the long-task
dashboard, the CLI or HTTP.

- **The flag.** One row per worker that was ever switched, in the coordinator's exec store (table `gate`:
  `worker, accepting, since, by, reason`). No row means accepting. It is not configuration: `workers.json` is not
  touched, and each change records who and when.
- **Closed** means the worker starts no attempt of a run it has **not worked on yet**:
  - a run that already has an attempt on that worker goes on to its end there (continuations, later nodes, resumed
    sessions), so a half-done run never hangs on a node that refuses it;
  - running attempts are never stopped by the switch (the stop controls do that);
  - a new job for the worker stays queued with the note "waiting for worker <id>: closed to new runs (by <who>,
    since <time>[; reason])"; it is not dropped. It reads `servable: false` in the coordination view, so warden may
    place it elsewhere where the placement is not a person's or a project's requirement. A run that needs that node
    waits until it is opened;
  - the check is made in `claim`, before admission, so warden is not asked to admit a start that cannot happen.
    Every start passes `claim` on the coordinator, so nothing changes on the worker hosts.
- **The coordinator's host has no gate.** The local worker (coordination, conversations) always accepts; switching
  it is refused (`gate-local`), and the pages draw no switch for it.
- **Coordination** hears `worker-degraded` when a worker is closed and `worker-available` when it is opened, once per
  change, the detail naming the gate.
- **Where it shows.** `agdev core exec workers` and `GET /api/workers`: `gate: {accepting, since, by, reason} | null` (null
  for the local worker and a worker never switched), `accepting`, and "(closed to new runs)" in `detail`. `wfe
  observe` and the coordination view: `workers[].accepting`.
- **Switching.**
  - `agdev core exec gate <worker> --close|--open [--reason <text>] [--by <name>]`;
  - `POST /api/workers/<id>/gate` with `{"accepting": true|false, "by"?: <name>, "reason"?: <text>}`, no token
    (like the person's other writes from a browser). `by` defaults to the installation's person. It answers
    `{worker: <state>}`; 404 for an unknown worker, 400 `gate-local` for the local one.

## HTTP (`/api/workers`)

`GET /api/workers` — every worker's state (no token). `POST /api/workers/<id>/gate` — a person opens or closes
a remote worker to new runs (no token; *Accepting new runs*). With `Authorization:
Bearer <token>`, for `/api/workers/<id>/…`: `POST heartbeat`, `POST claim`,
`POST started`, `POST finished`, `POST session`, `POST context`, `GET stops`,
`GET due` (open attempts, owed checkpoints), `GET queued`, `POST checkpoint`,
`GET|POST log?attempt=&offset=`, `POST manifest`, `GET|POST services`, `PUT|GET files`
(tar streams of a run's record copy, confined to its tree), `POST cli`.
Every route acts for that worker and refuses runs assigned to another.

`GET queued` (idle_cost_watch p3) answers `{"queued": <bool>}`: whether any job of any worker or lane is
queued (`jobs.state = 'queued'`, indexed). It decides nothing. A remote worker's executor asks it before a claim and
skips that pass's `agdev core exec claim` (one CLI start, ≈ 0.4 CPU-s on a worker host) only on `false` with no claim
receipt pending in its client state (`.local/worker/state.json` `claim`: an answer that never arrived is replayed by
the next claim). It still claims in full at its first pass and at least every 60 s. A queued job of another worker
costs one extra full claim. While the update follower drains (`update.json` `drain`) the executor asks nothing; the
claim would answer idle. A coordinator without the route (404) is not asked again for 10 minutes, and a failed or
slow check (5 s limit) means the ordinary claim, with its failure backoff. The coordinator's own local worker keeps
reading its SQLite store directly.

## Attempts in a window (big_long_task p7)

`GET /api/attempts?from=<ISO>&to=<ISO>[&after=<cursor>][&limit=<n>]` (no token, read-only;
`ExecStore.attemptsWindow`): which worker ran what, when, for a timetable. Every attempt that overlaps
`[from, to)` — begun before `to` and not ended before `from`, so an attempt begun before the window and still
open, or ended inside it, is included — in `(began, id)` order, `limit` per page (default 500, at most 1000).
`next` is the cursor of the following page (`<began>|<id>`), `null` on the last; it stays valid while new
attempts are added. Answer `ag.wfe-attempts.v1`: `observed` (the store's read time), `total` (the store's count
for the window, to check coverage), `attempts[]` (`id`, `worker` (a pre-p7 row: the default worker),
`workspace`, `workflow`, `run`, `lane`, `job`, `state`, `began`, `ended`, `outcome`, `stopRequested`, and the
coordination `decision` that admitted it: `id`, `by`, `at`, `action`, `reason`) and, on the first page only,
`queued[]`: the jobs queued or claimed now with their admission (`admitted`, `deferred`, `awaiting`),
`deferUntil` and the deciding decision's worker, reason and reconsideration. Nothing is read from logs; cost
and tokens stay in `/api/usage`. Checked once: 620 attempts over seven days in 4 pages of 200, equal to the
store's count. The long-task dashboard (aghangout `?cluster`) reads it.
