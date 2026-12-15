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
