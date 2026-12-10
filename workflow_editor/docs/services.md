# Project services (fixes/project-services)

A **project service** is a program that keeps running for a project: a
helper a Boast page's buttons talk to, a controller page, a small API. The
project declares it; an execution node runs it from a checkout of the
project's committed default branch (`main`) and restarts it when that branch
moves. Nobody starts it by hand and no run leaves it behind.

Code: `shared/model.ts` (`ProjectService`), `server/services.ts` (the
coordinator's desired state and the views), `server/trials.ts` (trials: the
request, the ports, the end), `server/serviceHost.ts` (what a node does),
`cli/wfe.ts` and `cli/remote.ts` (`wfe exec services`, `wfe services secret`),
`cli/run.ts` (`wfe run service`), `agautolab/wfexec.py` (the executor's
`wfexec-services` thread).

Why: particlelives' Boast buttons asked a helper that freework/run-017 had
started from its own run copy. A run copy never follows `main`, so the
buttons kept starting the code of that run while `main` moved on.

## The declaration

In the project's `project.yaml`, on its default branch:

```yaml
services:
  boast-helper:
    description: Starts the humanoid and the browser launcher for the Boast page's buttons
    node: worker-1              # default: the project's execution.node, else the area's default node
    start: python3 tools/boast_helper.py
    cwd: .                   # optional, project-relative (default: the root)
    port: 9070               # optional: up = this port accepts a connection on the node
    health: /status          # optional: an HTTP path on that port that must answer below 500
    watch: [tools, bridge]   # optional: restart only when these paths changed (default: any change)
    secrets: [HELPER_TOKEN]  # optional: names of secrets the owner sets for this service (see *Secrets*)
```

| Key | Meaning |
| --- | --- |
| id (the map key) | `^[a-z][a-z0-9-]{0,31}$`, unique in the project |
| `start` | required: a shell command line (`/bin/sh -c`), run in `cwd` of the checkout. It stays in the foreground: the service is the process it becomes (`exec` a program started through a wrapper) |
| `node` | the execution node (a worker id of `workers.json`) that runs it |
| `port`, `health` | how "up" is judged; without them, up = the process lives |
| `watch` | paths whose change restarts the service. The checkout follows every commit either way |
| `secrets` | names only (`[A-Z][A-Z0-9_]*`, not `AGDEV_*`, each once): the service gets each as an environment variable of that name once the owner set its value; until then it is not started |

`wfe validate` reports a declaration that cannot be used (`service-id`,
`service-start`, `service-node`, `service-path`, `service-port`,
`service-health`, `service-secret`). The editor keeps `services` as written when it rewrites
`project.yaml`; it does not edit them.

Only what is committed on the default branch counts: a declaration in a run
copy or on a run branch starts nothing until it is integrated. The one
exception is asked for, and ends by itself: a **trial** (below).

## How it runs

```
project.yaml on main ──► coordinator's pass ──► desired.json ──► each node's pass ──► processes
   (the project's)        (every minute)        (who runs what,     (wfe exec services,   (from the checkout
                                                 at which commit)    every minute)         of that commit)
                                         ◄── reports with the node's facts ──┘
```

1. **The coordinator's pass** (`refreshDesired`, in the local executor's
   reconcile) reads the committed `project.yaml` of every registered project
   through the access caches and writes
   `<area>/.local/services/desired.json`: each valid service with its node,
   the project's root repository, its default branch and that branch's
   commit. A project that declares services is read every pass, the others
   every ten minutes. While a project's `main` cannot be fetched or its
   `project.yaml` cannot be parsed, its services stay as they were and the
   reason is listed as a problem.
2. **Each node's pass** (`wfe exec services`; the executor's
   `wfexec-services` thread, every minute while the node holds services,
   every five while it holds none). The coordinator's local node reads the
   file; a remote worker asks for its part (`GET
   /api/workers/<id>/services`) and clones from its own Gitea setting. The
   coordinator never reaches into a node.
3. **The node reports** each service (`POST …/services`, or through the
   store on the coordinator's host): state, the checkout's commit, the
   commit the process was started from, pid, since when, how often it was
   restarted, and a detail.

So a change reaches a running service within about two minutes of reaching
`main`: one pass of the coordinator, one of the node.

A project's **first** declaration takes longer by itself: a project without
services is read every ten minutes, and a node without services passes every
five. `wfe services --refresh` reads every project now.

## On the node

| Path | What |
| --- | --- |
| `<root>/<project>/source` | the checkout, detached at the desired commit; one per project |
| `<root>/<project>/<service>/state.json` | pid, the process's start time, the commit it was started from, since when, the declaration it was started with |
| `<root>/<project>/<service>/service.log` | its output; every start writes a header line with the commit and why |
| `<root>/<project>/<service>/data/` | the service's own durable files (`AGDEV_SERVICE_DATA`) |
| `<root>/<project>/discarded-<time>.patch` | local changes a move of the checkout dropped |
| `<root>/<project>/trial-<id>/` | a trial (*Trials*): `trial.json`, its own `source`, and `<service>/{state.json, service.log, data/}`; removed with the trial |

`<root>` is `<area>/.local/services/host` on the coordinator's host and
`<worker area>/services` on a remote worker.

- **The checkout is the service's, not a workspace.** Nobody edits it. A
  service that writes into tracked files loses those changes when a later
  commit touches the same files: they are saved as a patch beside the
  checkout and dropped. What must survive belongs in `AGDEV_SERVICE_DATA`.
  Untracked files stay. Submodules are updated when the tree has
  `.gitmodules`; a failure there is a note in the report.
- **The process** is `/bin/sh -c <start>` in `cwd`, in a session of its
  own: it outlives the command that started it, the executor and a release
  switch. Its environment is the executor's (a worker's display and PATH
  included) plus `AGDEV_SERVICE_PROJECT`, `AGDEV_SERVICE_NAME`,
  `AGDEV_SERVICE_COMMIT`, `AGDEV_SERVICE_DATA` and, with `port`,
  `AGDEV_SERVICE_PORT`: the port of the service being started. Beside it
  (service_needs p2), `AGDEV_SERVICE_PORT_<NAME>` for **every** service of
  the project that declares a port, whatever node runs it (`<NAME>`: the id
  in capitals, `-` as `_`: `annotator-api` → `AGDEV_SERVICE_PORT_ANNOTATOR_API`),
  so services of one project find each other without variables of their
  own, live and in a trial alike (*Trials*). Only the port is told, no
  host: services of one project on different nodes are not helped. A
  service gets these at its next start; a change of another service's port
  alone restarts nothing. It is known again by its pid and that process's
  start time.
- **The cluster's service environment** (save_load p2). `<area>/service-env.json`
  on the coordinator's host, written by hand, holds entries that every node
  gives to every project service it starts, between the executor's
  environment and the `AGDEV_SERVICE_*` variables:
  `{"env": {"OURWAY_SAVE_URL": "http://<host>:8760/v1"}}`. It is for
  facts of the cluster that many projects' services need (the address of a
  shared service), not for secrets: every service of every project reads it,
  and a remote worker receives it with its desired services. Names are
  `[A-Za-z_][A-Za-z0-9_]*`, values text; an entry of another shape, or named
  `AGDEV_SERVICE_*`, is left out. A change of the file restarts every
  service at its node's next pass. A node of an older release gives its
  services none of it. A secret does not belong here: see *Secrets*.
- **The core's address is built in** (double_layer_network p6): `AGDEV_CORE_URL`, this core's address as a
  browser opens it (`present.json` `answerBase` without its trailing slash, e.g.
  `http://<host>:8093/wfe`), which the installer writes from `instance.toml`. It is part of the
  cluster's service environment, so every service and every run's agent gets it, on every node. A project's
  service reads the core through it (and finds the other services through `api/services`) instead of naming a
  host or port of one installation; then the same source runs on any installation. An entry of that name in
  `service-env.json` still wins.
- **The order of the environment**, later replacing earlier: the executor's
  own; the cluster's service environment; `AGDEV_SERVICE_*`; the service's
  declared secrets.
- **It is restarted** when the branch moved (with `watch`: when one of
  those paths changed since the commit it was started from), when its
  declaration changed (`start`, `cwd`, `port`, `health`), when the
  cluster's service environment changed, when one of its secrets was set,
  replaced or unset, and when it is gone. Stopping signals its process group (TERM, KILL after five seconds):
  what it started in sessions of their own is its own to stop.
- **It is stopped** when it is no longer declared for the node (removed,
  or moved to another node): before anything is started, reported once as
  `stopped`, then forgotten. The checkout stays.
- **A start that fails** (the command ends at once) is `failed` with the
  tail of its log, and tried again at every pass. **A port that is
  taken**: a service that is not running and whose `port` already accepts
  a connection is not started; it is `failed`, naming the process that
  holds the port, and looked at again at every pass. (Started anyway it
  would end on the port while the other process answers its health check:
  it read as `running` and was restarted every minute.) A commit the node cannot
  reach leaves the checkout and the running process where they were.

## A wait on a service (big_long_task p1)

A node that waits on something a project service holds names the service logically:
`wfe run wait <run> <node> --holder <project> --external service:<project>/<service>[/<path>]`.
The record carries no host or port. The run view resolves the reference to where the service answers
now (`api/services`) and links to it: in the waiting node's details and, for every such wait of the
run, in the focus card ("Scheduled work waits on …: open its view"). The focus card keeps the link for
every `service:` reference the record's history names in a `node.wait` (big_long_task p2): after the
waiting node has closed, during a question and after completion it reads "Its schedule, waits and
timeline are kept by …: open its view". An `http(s)` reference links as
written. First use: the nodes of a `ponderer/long-task` run that wait for signaller's schedule to
release them link to that task's view (`service:signaller/schedule/task/<project>/<workflow>/<run>`).
Code: `src/serviceRef.ts`, `src/runSide.ts`.

## Secrets (service_needs p1)

A service that needs a credential (a token for a store, a key for an outside
API) gets it by two hands, like every other grant:

1. **The project declares the name** under `services.<id>.secrets` in its
   committed `project.yaml`. Names only; a value never goes into Git.
2. **The owner sets the value** for that project and that service, on the
   coordinator's host:

```
wfe services secret set <project>/<service>[@trial] <NAME> (--file <path> | -)   the value from a file or standard input, never on the command line
wfe services secret unset <project>/<service>[@trial] <NAME>
wfe services secret list [--project <id>] [--json]                        names, set or missing, since when, the first 8 hex of the value's SHA-256; never a value
```

Neither alone gives anything. A declared name without a value: the service
is **not started** (and stopped, if its value was taken away), `failed` with
"secret `NAME` is not set for `<project>/<service>`; the owner sets it with
`wfe services secret set …`", and looked at again at every pass. That
sentence, on the project's page and in `wfe services`, is also how an agent
that declared a secret asks for it: its report points there. A value nobody
declares is kept and given to nothing (`list` says so).

- **Where values live:** `<area>/service-secrets.json` on the coordinator's
  host, mode 0600, written whole and atomically, only by these commands. One
  trailing newline of the given value is dropped; an empty value is refused.
- **Who may run the commands:** a person or the Omni Agent on the
  coordinator's host. Refused inside a run's attempt (`WFE_ATTEMPT`), on a
  worker (its `wfe` does not forward them), and by the coordinator when a
  worker's forwarded command asks for them.
- **How a value reaches the process:** as an environment variable of the
  declared name, last in the order above, for that service's declared names
  only. Another service of the same project gets none of it.
- **A remote worker** receives, with its desired services (`GET
  /api/workers/<id>/services`), the values of the secrets of *its own*
  services, and of no other node's. That request needs the worker's bearer
  token (`workers.json` `tokenFile`, compared in constant time,
  `server/workerApi.ts` `authorize`) and travels as plain HTTP on the LAN:
  it is as protected as the worker's token itself, which goes the same way
  with every request, and not against someone who can read the LAN's
  traffic. The worker keeps a value nowhere but in the service's process.
  A worker of a release before this one ignores `secrets` and starts the
  service without the variable.
- **What is recorded:** in the service's `state.json`, a digest of its
  declared names and their values (16 hex of a SHA-256), so a set, replaced
  or unset value restarts the service as a changed declaration does. In the
  views (`wfe services`, `GET /api/services`, the project page's Detail):
  each declared name and *set* / *missing*. No value is in `desired.json`,
  a node's report, a log header, `service.log`'s start line, or an API answer
  other than the worker's own above.
- **Names:** a secret named like an entry of the cluster's service
  environment is refused by `secret set`, and listed as a problem when
  declared (the service would get the secret under that name).

**What a secret protects against, and what not.** Everything on a node runs
as one user (*Boundaries*): a program on the coordinator's host that goes
looking can read `service-secrets.json`, and one on the service's node can
read the service's environment. A secret here is kept out of everything that
is **recorded or shown** — Git, run records, the logs the core writes,
contexts, API answers, the pages, reports — and it is given only to the
service it was set for. No more than that. What the service itself prints
into its `service.log` is the service's own doing (the tail of that log in a
failed start's report has the service's own secret values replaced by
`<secret NAME>`). The file is not encrypted.

## Trials (service_needs p2)

A run that changes a project service can have it **run from the run's own
commit, beside the live one**, so a person or the run itself sees it working
before the run ends, not first on `main`. The run asks; the service's node
runs it; the cluster ends it.

```
wfe run service try [<service>…] [--data empty|copy]    inside an attempt: this run. A person: --run <workspace>/<workflow>/<run>
wfe run service show
wfe run service end
```

- **What is tried.** Every service the project declares **at the run's
  commit**, each on its declared node, or only the named ones. The commit is
  the head of the run's branch (`wfe/<project>/<workflow>/<run>`) on Gitea
  at the moment of asking: the node clones it like any other, so the run
  commits and pushes that branch first (`git push origin
  HEAD:refs/heads/<branch>`; the executor's own save happens only when an
  attempt ends). The declarations are read at that commit and must be
  usable, like `main`'s. One trial per run: asking again replaces it (the
  new commit, the same ports where possible, its data anew).
- **Who runs it.** The node's service pass, never the agent: "a run leaves
  no program behind" stays whole. The coordinator keeps the asked trials in
  `<area>/.local/services/trials.json` and hands each node its part beside
  its desired services (`trials` in `GET /api/workers/<id>/services`; a
  worker of an older release ignores it).
- **Where.** `<root>/<project>/trial-<id>/source` (a checkout of its own,
  cloned with the live checkout's objects where the node has them, then
  independent of it) and `<root>/<project>/trial-<id>/<service>/`. Never the
  live checkout, never the live data folder. Untracked files the live
  checkout gathered (an environment, a build) are not there: the start
  command prepares what it needs, as on a node's first start.
- **Ports.** Each tried service that declares a port gets one from the range
  its node keeps for trials: 18700–18799, or `"trialPorts": [first, last]`
  in the worker's entry of `workers.json`. Up and health are judged on that
  port. The environment is a live service's, with:

  | Variable | In a trial |
  | --- | --- |
  | `AGDEV_SERVICE_PORT` | the trial's port |
  | `AGDEV_SERVICE_PORT_<NAME>` | for the tried services their trial ports, for the project's other services their live ports |
  | `AGDEV_SERVICE_DATA` | the trial's own folder |
  | `AGDEV_SERVICE_COMMIT` | the run's commit |
  | `AGDEV_SERVICE_TRIAL` | `<project>/<workflow>/<run>`; set only in a trial |

  So services of one project find each other the same way live and tried.
  A service that listens on a port written into its code cannot be tried:
  its trial reads `unhealthy`, "it does not listen on the port it was given
  (`AGDEV_SERVICE_PORT`)", or `failed` when it ends on the live service's
  port. Services of one project on different nodes that talk to each other
  are not helped (no host is told), as when live.
- **Data.** `--data empty` (default): an empty folder. `--data copy`: the
  live service's data folder as it is when the trial is first started,
  copied on the node; refused when the service is not live there, and not
  started (`failed`, the size said) over 5 GiB. A trial's data is deleted
  with the trial. **A trial is not a place to keep anything.**
- **The cluster's service environment** is given to a trial as to a live
  service, so a tried tool knows the shared services. **A tried service must
  not write where the live one keeps the person's work**:
  `AGDEV_SERVICE_TRIAL` is how it knows. (What that means for a shared
  service is that service's rule: ourway's save service has one, in its
  `save-load/CONSUMING.md`.)
- **Secrets.** A trial runs a commit nobody reviewed, so it never gets the
  live service's secret. It gets a declared secret only when the owner set
  it for trials: `wfe services secret set <project>/<service>@trial <NAME>
  (--file <path> | -)`. Missing: that service of the trial is not started,
  `failed` with "secret `NAME` is not set for `<project>/<service>@trial`;
  the owner sets it with …"; `try` says the same at once.
- **The end.** The coordinator's pass drops a trial when its run is
  `completed`, `stopped` or `cancelled` (or its record is gone), when `wfe
  run service end` was called, when a newer trial of the run replaced it, or
  48 hours after it was asked (asking again starts the count anew). A run
  that waits for a person keeps its trial: that is what it is for. The
  node's next pass stops what is no longer wanted and removes the trial's
  folder. Nothing depends on the agent remembering. When a node's range is
  full, the request is refused and names the trials that hold it.
- **Seeing it.** `wfe services`, `GET /api/services` (`trials`) and the
  project's page list a trial under its service: the run, since when, when
  it ends, *Open*. The run's page shows its trial at the top, with *Open*.
  `wfe run service try` prints the address for the agent's own use; tracked
  files and reports never hold it ("the trial on this run's page").
- **A node that held no service** looks every five minutes, so its first
  trial may take that long to start; otherwise about a minute.

## Seeing it

| Where | What |
| --- | --- |
| `wfe services [--project <id>] [--refresh]` | each declared service, its node, status, its secrets' names (set / MISSING) and detail; under it, each trial of it (the run, the commit, the port, status, since, ends); unusable declarations |
| `wfe run service show` | the trial of one run |
| A run's page | at the top, while the run has a trial: each tried service, its state and *Open* |
| `wfe services secret list` | every declared or set secret: name, set or missing, since when, a short digest |
| A project's page, *Runs on / Services* (bette_gui p1) | at the top, in Simple and Detail: the project's default execution node and its contact, then each service of the project: status, the reason when it is not simply running, and *Open* (`http://<node's host>:<port>/`) when it declares a port. Detail adds the checkout's commit beside `main`'s, the commit it was started from, pid, since when, restarts, the declaration (with its secrets' names, set or missing), and the checkout and log paths on the node. Read again every 20 s |
| Home, the project list | each project's node and a line for its services (`2 services running`, `1 of 2 services not running`), with links to the running ones that declare a port. *Group by node* lists the projects under each execution node |
| Home, *Execution nodes* | each node's services, linked to their project; marked when not simply running at `main` |
| `wfe coordinate view` | each worker's services, for warden and agents |
| The workbench (a page of the project that fills the `workbench-page` role; [summon.md](summon.md)) | every project's services that declare a port, as that project's tools, opened in one page; the core links to it from its pages while the holder's service `workbench` runs |
| `GET /api/services[?project=<id>]` | the same as data (`ServicesView`, `shared/services.ts`), readable from any origin (a Boast page finds its project's service here; boast.md); with `project`, only that project's, and `execution`: its default node. `trials`: each tried service (`TrialServiceView`) |

| Status | Meaning |
| --- | --- |
| `running` | up, from a checkout at `main`'s commit |
| `behind` | up, but its node has not moved to `main`'s commit yet |
| `starting` | started less than 45 s ago and not up yet |
| `unhealthy` | the process lives but `port` or `health` does not answer |
| `failed` | it could not be started, the checkout could not be made, or a declared secret is not set |
| `stopped` | no longer declared; the node just stopped it |
| `not-reported` | declared; its node has not run a pass since |
| `node-silent` | its node does not report (contact lost) |
| `undeclared` | a node still reports it; it stops it at its next pass |

A service's link uses the host name its node reports (the worker host's own name; for the coordinator's node,
the coordinator host's). When people's browsers reach a node by another name, `"address": "<name>"` in that
worker's entry of `<area>/workers.json` replaces it. A node of an older release reports no name and no paths:
its services are listed without a link.

The node a project is shown on is the `execution.node` of its committed `project.yaml`; when it names none, the
node most of its attempts of the last 14 days ran on (a run placed by default may be moved by coordination, or
its request may name a node); when nothing ran, the area's default node. The views say which of the three it is,
and name the other nodes recent attempts ran on. The declared node is read by the same pass that reads the
declarations, so a change shows within a minute for a project that declares services and within ten for one
that does not (`wfe services --refresh` reads now).

## For runs

A run changes a service by changing the project: the declaration or the
code. When that is integrated into `main`, the node follows. A run does not
start a service itself and does not leave a program running from its copy
(the common execution contract says so): a run copy never follows `main`.

**A change of a project service is shown with a trial before the run ends**
(*Trials*), not first seen on `main`: the run commits, pushes its branch and
asks (`wfe run service try`); it looks itself, and when the request asks to
be shown, or the change is to something a person works with, it hands the
trial to the person (a question or a human review) while it is up, says "the
trial on this run's page", and completes only after their answer: completing
the run ends the trial. The run does not start the service by itself, and a
trial is not a place to keep anything. Other results are shown with a presentation
([presentations.md](presentations.md)): one frozen revision of files,
stopped at review or cleanup.

**A run reads no service's data folder.** A service's `AGDEV_SERVICE_DATA`
is the service's own, on its node; nothing declares that a run may read it,
and on another node it could not. Nothing replaces it, because nothing
needs it: what a person's work is goes through the service that keeps it
(the save service answers a run on any node, by the variable below), and a
service's folder then holds caches and environments. The one use left is a
trial that starts with the live data: `--data copy`, done by the node.

**A run's own environment gets the cluster's service environment**
(service_needs p1): the entries of `<area>/service-env.json` are in every
agent's environment in a run, below the profile's and the run's own
variables (`WFE_ATTEMPT`, `AGDEV_WORKSPACE`, …), so an agent reads e.g.
`OURWAY_SAVE_URL` like a service does. They travel in the claim: a remote
worker's agent gets them from the coordinator, read at the moment of the
claim (an attempt keeps what it was started with). Secrets never do: a run
is not a service. An executor of an older release gives its agents none.

A Boast page ([boast.md](boast.md)) is committed content in a sandbox: its
buttons can only ask a program that already runs. That program is a project
service, so the page (from `main`) and what its buttons start (from `main`)
agree.

## Boundaries

- A service runs with the node user's rights, like an agent on that node.
  Declaring one is committing code that node will run. A service's secret
  is therefore not hidden from other programs of that node (*Secrets*).
- **A trial makes a run's unreviewed commit run on the service's node**,
  which may not be the run's node. It runs as the node's user, as the run's
  agent does on its own node and as the same commit will after integration.
  It gets no secret of the live service and its own data folder, but it is
  not confined: it can reach what that user can reach.
- Trials: only of the run's own project's services; no resource limits; no
  host told for services on different nodes; a presentation does not link
  to a trial.
- No secrets for runs or presentations; no secret shared by several
  services under one name (set it for each); no page to set one.
- No detection of programs a run left behind from its copy.
- No restart policy beyond one attempt per pass; no resource limits.
- One node per service. Services on another installation are that
  installation's own (its projects, its nodes).
- A port already held by a foreign process is the start command's to deal
  with; the pass only reports that the service did not come up.
