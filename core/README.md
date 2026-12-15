# agdev core (`core/`; the workflow and project editor of `workflow_editor` p1, p2/pre1, p3/pre1, p4)

**A system component of agdev (p4/ex1).** This package is agdev
code: it lives in the agdev repository, is developed like the rest of
agdev, and is built and deployed by agdev's own scripts
(`scripts/wfe-release.sh`, see [docs/install.md](../docs/install.md)). It is
not a project of the catalog it manages: it has no `project.yaml`, no
workflow, no workspace and no registration, and the operating service refuses
to register or execute anything on its source, its releases or its control
data. Its early history was kept in earlier repositories, which are retired and
not published.

**The browser UI is a separate project (purify_agdev p2).** This package is the
service (HTTP API), the CLI (`agdev core`) and the browser contract (`shared/client.ts`,
exported by `scripts/client-surface.ts`, [docs/client-contract.md](docs/client-contract.md)).
The editor page and the embeddable graph are the managed project `agdevgui`
(`pj-agdevgui`), which fills the installation's `editor-page` role
([docs/summon.md](docs/summon.md#roles)) and is served by the web origin at `/wfe/`.
The descriptions of pages, views and `src/` modules below are that project's
behaviour, kept here as the history of the features; its own README is current.
An installation without the role runs everything from the CLI and the API.

**The service in use is an installed release, never a source tree.** A
release is built from one agdev commit, checked, and only then made
current. Deployment verifies that the service and launcher report that release.

A standalone MVP that edits Git-backed project and workflow definitions from a
browser UI while the same YAML files stay editable in any text editor or agent
IDE. The file contract is in [docs/contract.md](docs/contract.md); workflow
runs (execution records) are in [docs/runs.md](docs/runs.md); where a run's
work is kept (its own working copy and branches, p9) is in
[docs/storage.md](docs/storage.md), and how an accepted result reaches the
project's shared branches in [docs/integration.md](docs/integration.md).

**Published and drafts (improve_wfrun p1, workflow_editor p20).** Which workflows a project offers,
and what an ordinary run follows, is the project's committed default branch on Gitea
([docs/access.md](docs/access.md) *Published workflows*, [docs/runs.md](docs/runs.md)
*Definition snapshot*). The editor shows that graph; a person edits it in a durable
draft, tries a saved revision on the published code, and applies it from the GUI:
merged with upstream changes, validated, published and read back, with no Git
operation and no checkout involved ([docs/drafts.md](docs/drafts.md)). A checkout is
for whoever chooses to work in one (`agdev core workspace status|sync`).

**Writers take turns.** UI edits and external edits are assumed not to overlap.

## Layout

| Path | Purpose |
| --- | --- |
| `shared/` | Models, validation, canonicalization and digests; `compile.ts`, the effective execution graph of a documentation policy (p5); `run.ts`, the run reducer (service, CLI and browser); p13: `context.ts`, the scoped-context model (bundles, rendering, differences) |
| `server/` | Local service: YAML round-trip, Git inspection, file persistence, watching, project creation and registration; `runs.ts`, run folders and operations; p9: `runspace.ts` (each run's own working copy, the resolver, allocation, the index), `integrate.ts` (accepted results into shared branches), `reversal.ts` (what undoing a run involves), `migrate.ts` (pre-p9 runs into copies); observer p3: `observe.ts` (the read-only observation for monitors); project_migration p4: `access.ts` (reading any managed project, docs/access.md); improve_wfrun p1: `published.ts` (a project's published source and its read-only view), `workspaceSync.ts` (the workspace's relation to it, fast-forward sync); p13: `context.ts` (the scoped-context resolver), `contextStore.ts` (local context blocks — p14 — with revisions, evidence and details; snapshots), `contextView.ts` (the matrix and a run's used-versus-next view), docs/context.md; p12: `boast.ts` (a project's `boast/index.html`, served by commit or from a working tree, docs/boast.md) and `staticServe.ts` (media types, byte ranges) |
| `cli/agdev.ts`, `cli/discovery.ts` | `agdev`, the installed CLI: chooses the namespace (`core` for the built-ins, argv passed on unchanged; `commands` and `pj-<id>` describe the commands projects declare, docs/services.md *Commands*) (agdev_core_redesign p1, p2) |
| `cli/core.ts`, `cli/run.ts` | the built-in commands, `agdev core <command>` (`agdev core help`, `agdev core run help`); `cli/core.ts` is the internal entry (no public bin) that `agdev core` and a coordinator's worker forwarding run (agdev_core_redesign p6) |
| `shared/client.ts`, `shared/views/` | The browser contract: the declarations and pure functions a browser client uses, and the response types of the HTTP API (purify_agdev p1, [docs/client-contract.md](docs/client-contract.md)); `scripts/client-surface.ts` checks and exports it |
| `src/` | (moved) The browser UI is the project `agdevgui` (purify_agdev p2) |
| `examples/` | Synthetic project and workflow files for the local fixture |
| `scripts/seed.ts` | Builds the local fixture repositories and workspaces |

## agdev operation (p4)

The operating instance serves the **agdev dashboard** (`#/`) and the Project
Editor for the operating area's registry (an installation's `data/area/`):

| File | Content |
| --- | --- |
| `registry.json` | projects (id → Gitea root repository), repositories (by Gitea id: owner/name as registered, category, description), workspaces on this host |
| `gitea.json` | `{"url", "owner", "tokenFile"}`; the token file is outside every repository. Optional `"principals": {"<name>": {"tokenFile"}}`: other Gitea users an agent may act as with `agdev core gitea … --as <name>` (p9); the service never uses them |
| `system.json` | the operating boundary (below); system configuration, outside every managed project |
| `pj-<id>/` | workspaces created here or obtained from Gitea |
| `service/`, `bin/agdev` | installed releases and the launcher (agdev's `scripts/wfe-release.sh`); it says so when the current release has no `cli/agdev.ts` |

The registry is always given explicitly (`--registry` / `WFE_REGISTRY`; the
area's `bin/agdev` sets it). There is no default: moved code must never open a
different, empty catalog.

### The operating boundary (p4/ex1, `server/boundary.ts`)

The supported management and execution operations never register, create,
request, claim or open a workspace whose real path overlaps a protected path
(the path itself, inside it, or containing it — after resolving symbolic
links), and never take up a retired repository:

| Protected | Source |
| --- | --- |
| The package directory this process runs (a source checkout or an installed release) | implicit |
| `registry.json`, `gitea.json`, `system.json`, `service/`, `bin/`, `.local/` of the area | implicit |
| Further paths (agdev's source, autolab, the frozen experiment) | `system.json` → `protectedPaths` |
| Retired repositories, by Gitea id and owner/name | `system.json` → `retiredRepositories` |

`system.json` sits beside the registry, outside every managed project, so no
project file or workflow declaration can change it; a malformed one refuses
these operations rather than reading as empty. The checks are in the shared
operations, so the browser, the API and the CLI meet the same refusal (403,
or exit 1):

- registration (`agdev core register`, the dashboard's register by path, a
  workspace obtained from Gitea, project creation's destination, checked
  before anything is written);
- every workspace resolution (API, CLI), a request, and the executor's claim
  — a job for a protected or retired workspace is dropped with the reason,
  so a hand-edited registry gains nothing;
- a retired repository as a registered repository, a project root, a
  workspace's `origin`, a shared repository added to a project, or a
  submodule location.

The dashboard shows a registration that is refused as unavailable, with the
refusal. These checks protect the supported operations; they are not an OS
sandbox (an agent with shell access under the same account can still reach
the files).

`agdev core project unregister <id>` removes a project, its workspaces and its root
repository entry from the registry, and nothing else (folders and Gitea
stay); it is refused while a workspace of the project has a queued job or an
open attempt.

agdev reaches it same-origin at `http://<host>:8093/wfe/`: its nginx
listens on 8093, published on every interface, and proxies `/wfe/` to the
service with the request's own `Host` and an `x-wfe-route` header (since
workflow_editor p11 the service gates no operation on that header). Since
retire_old_ui p1 the dashboard is the site's Home: a bare `/` on either
agdev listener is redirected there. Its header links Usage
(docs/usage.md) and aghangout (`/hangout/`, a managed project's application
for talking with the project agents; workflow_editor p15).

- **Gitea.** New projects and shared repositories live on Gitea
  (`server/gitea.ts`). The token reaches Git as an HTTP header through
  `GIT_CONFIG_*` variables scoped to the Gitea URL; it is never in a URL, a
  remote, a Git config file, a project file or a run record. Submodule URLs are
  relative (`../<name>.git`). Creation, registration and workspace retrieval
  are `agdev core create` (with the setting), `agdev core project register|obtain`, `agdev core repo
  register|create|add`, `agdev core dashboard`, and the dashboard's forms. Creation
  journals each step with the Gitea ids it created, so `--resume` continues
  after a partial failure without creating anything twice; a same-named
  repository it did not create is a collision (`--reuse` adopts an empty one
  on purpose). Gitea's API lags behind pushes, so contents are read through
  `git ls-remote` / a shallow fetch into `<area>/.local/gitea-cache/`.
- **Dashboard and Project Editor.** The dashboard lists every project (purpose,
  workspaces here, ongoing runs and waits, where its definition was read) and
  every shared repository once (category, description, Gitea link, every
  project that uses it, read from that project's workspace or Gitea commit). A
  read failure is shown as such, never as an empty list. The Project Editor's
  "Add existing repository" searches the registry and adds one as a submodule
  of that project only; other projects keep their gitlinks.
- **Catalog (user_catalog p1).** `<owner>/mycatalog` on Gitea (`<area>/catalog.json`,
  registry category `catalog`) is the user's catalog. It holds braindumps
  (`braindumps/episodes/<path>/braindump.md`, free text: the grounds of this
  installation's projects), a free-text `review.md` beside each, and
  `projects.yaml` (the projects the user shares). Summonplans
  (`summonplans/<name>.yaml`, `ag.summonplan.v1`) say which projects make them
  concrete, from which Git URL at which commit, filling which roles. `agdev core catalog`,
  `api/catalog`, the **Catalog** page (`#/catalog`) and each project's "Why this project
  exists". [docs/mycatalog.md](docs/mycatalog.md). The catalog also holds the shared workflows and
  fragments (`workflows/`, [docs/shared-workflows.md](docs/shared-workflows.md)).

### Execution by autolab

`agautolab.wfexec` (`agautolab/` of the core, through the area's installed `bin/agdev core`) is the executor: one slot, the
agent launched in the project's workspace in its own process group with
`WFE_ATTEMPT`, its guide `agautolab/agent/guides/wfrun/guide.md`, its role
`wfrun` in `agents.toml`. It reaches this host's execution management only
through `agdev core exec` (claim, started, finished, stops, heartbeat, reconcile);
the rules are in `shared/run.ts` and `server/exec.ts` (docs/runs.md,
"Execution by autolab").

## Fixture

```sh
npm ci
npm run seed -- --reset
```

The seed creates bare source repositories, a project `pj-demo` with `devdocs`,
`study/*`, `wedo/*` and `assets/shared` submodules (relative URLs), and two
workspaces `a` and `b` cloned from it, under agdev's `.local/wfe-fixture/`
(ignored; outside this package, whose own directory the editor never registers). Workspace A leaves `assets/shared` uninitialized. The registry of
workspaces is `registry.json` there; it is machine-specific and never tracked.
Local file transport for submodules is enabled per command
(`-c protocol.file.allow=always`), not in any Git config file.

## Start the service

```sh
npm run service   # the API on http://127.0.0.1:8095 (the fixture's registry)
```

The service reads the registry it is given (`--registry <file>` or `WFE_REGISTRY`, required;
`npm run service` gives the fixture's `../.local/wfe-fixture/registry.json`; `--area`, `--port`,
`--poll-ms` (definitions, default 1000), `--git-poll-ms` (Git state, default 3000)). `agdev core serve`
starts it for the registry it is given. It serves `/api/…` only; `GET /` says where the page is.
The page for development is agdevgui's dev server (`npm run dev` in its `editor/`, with
`WFE_ORIGIN` naming this service).

The service binds to every interface (`--bind`, default `0.0.0.0`) and
answers to any host name, so it is reached from the LAN under any of the
host's names. Browser writes are accepted from the page's own origin (the
origin matching the request's `Host`), the Vite dev origin and `--origins`;
a page of another site cannot write. Clients without an `Origin` header
(curl, scripts) may write too.

## Projects: create and register

A project is created or registered from the browser's home page (`#/`,
"Create project" / "Register workspace") or with `agdev core create` /
`agdev core register`. Both run the same operations (`server/create.ts`,
`server/registry.ts`):

- **Create** makes a Git repository with `project.yaml`, `.gitignore`
  (`.local/`), an empty `.local/` and `devdocs` as a submodule, then registers
  it. devdocs comes from a new local source `sources/<id>-devdocs.git` in the
  authoring area, or from a given existing repository. The submodule URL is
  relative to the project root. Two commits are made with the person's Git
  identity (the new source's initial commit and the root's); a missing
  identity stops creation before anything is written. An occupied destination
  is refused. A creation that stops partway reports what was done and is
  continued with resume ("Continue creation" / `--resume`).
- **Register** records the Git root containing a directory. Repeating it
  changes nothing. What the project lacks is reported with its fix.

The browser creates projects only beneath the service's authoring area
(`--area`, default: the registry's directory); `agdev core create` is the caller's
own process and takes any destination. A missing registry is an empty setup
state; a malformed one is shown as an error and never overwritten.

## Authoring area (person + IDE agent)

```sh
node cli/agdev.ts core setup <area> --port 8097
```

creates or refreshes an ignored authoring area, separate from the p1 fixture:

| File | Content |
| --- | --- |
| `AGENTS.md` | the IDE agent's guide, from `templates/AGENTS.md` |
| `CLAUDE.md` | `@AGENTS.md`, so Claude Code reads the same guide |
| `START.md` | the person's steps, from `templates/START.md` |
| `agdev` | the launcher pinning the area's registry, area and port (`./agdev core <command>`); an old `wfe` launcher setup wrote is removed |
| `registry.json` | the area's workspaces (created empty if missing, never rewritten) |
| `.claude/settings.json` | Claude Code permissions for `agdev`, `agdev core`, Git and edits in the area (created once, then kept) |
| `sources/` | local repositories that projects use as submodules |

The machine-specific paths are filled in only in these generated files. A
generated Markdown file whose first-line stamp was removed counts as edited
by hand, and setup keeps it; the stamp of earlier releases (`agdev core setup`) still counts as generated. Setup never creates a project. The person opens
the area in VS Code and starts the agent there; `START.md` gives the service
command, the URL and a first prompt.

## Command line

`agdev --help` describes the namespaces. `agdev core help` lists the built-in
commands; `agdev core help <command>` says what each reads or changes, its
inputs and its result. No built-in needs the running service or any project.

```sh
node cli/agdev.ts --help          # from the checkout (or: npm run agdev -- --help)
node cli/agdev.ts core help run
```

Projects add their own commands (`agdev pj-<project> <verb>`) and describe them in their
`project.yaml` — a one-line summary on `agdev --help`, an overview on `agdev pj-<project> --help`,
and examples, result and caveats on `agdev pj-<project> <verb> --help`; `agdev commands --search
<words>` finds them. See [docs/services.md](docs/services.md) *Commands* and *Project help*.

`agdev core <args>` runs `cli/core.ts` `main` with the same argv: the same stdout, JSON, exit codes,
locks and sequence checks; a remote worker forwards the unprefixed argv to its coordinator. Unknown
namespaces are usage errors (exit 2). The old `wfe` command was retired in agdev_core_redesign p6.

| Command | Purpose |
| --- | --- |
| `create`, `register`, `list`, `status` | projects, workspaces, Git state |
| `add-repo` | `git submodule add`, as the project view does |
| `workflow new`, `validate`, `approve`, `arrange` | workflows: template, validation, approvals, auto-arrange |
| `workflow shared list|show|materialize|put|adopt`, `workflow basics` | shared workflows and fragments of the owner's catalog (docs/shared-workflows.md) |
| `run create`, `list`, `show`, `check`, `access`, `start`, `complete`, `ask`, `answer`, … | workflow runs (docs/runs.md) |
| `present register|start|status|stop|reconcile` | presentations of a run's result (docs/presentations.md) |
| `share list|resolve|ls|verify`, `run input|inputs|publish|outputs` | shared areas: large inputs and outputs outside Git, by `shared://` reference and manifest (docs/shares.md) |
| `runs index [--rebuild]` | runs' own working copies on this host (docs/storage.md) |
| `workspace status|sync` | this workspace against the published source; fast-forward it when safe (docs/storage.md, improve_wfrun p1) |
| `delegate targets` | published workflows a delegation can reach and whether each is ready (docs/delegation.md) |
| `observe` | a read-only snapshot of every run for monitors (docs/observation.md) |
| `peer status|set|check|credential …`, `manage …` | other installations over HTTP: delegation, observation and updates (docs/peers.md, docs/management.md) |
| `submit` | a machine requester's submission, permitted by `submitters.json` (docs/submissions.md) |
| `projects list|show|tree|read|search|runs|run` | read any managed project, committed by default, at a revision, with provenance (docs/access.md, project_migration p4) |
| `serve` | build the UI and start the service for this registry |

`--registry` / `WFE_REGISTRY`, `--area` / `WFE_AREA` and `--port` /
`WFE_PORT` select the registry (required), area (default: the registry's
directory) and service port.

## Runs

A run is one execution of a workflow, recorded in
`devdocs/runs/<workflow-id>/<run-id>/` (p4): the run's `request.md` (a person's words or an
agent's request), the executor's `plan.md` and reports, a fixed byte copy
of the workflow in `definition/`, and
`run.json`, whose current state must equal the replay of its history by
`shared/run.ts`. `agdev core run create` makes one; `agdev core run start/complete/wait/
ask/answer/take-up/…` append one history entry each; `agdev core run show`
and the browser show it: the project view lists runs, and the run view
(`#/ws/<ws>/run/<workflow>/<run>`, or `…/at/[root:]<commit>` for history)
draws the run's fixed graph with each node's state as text and color, what
waits for whom, questions (the person can record an answer there), related
runs, reports and history. Workflows with delegate nodes can be edited and
shown, but no run of them is created (p4).
Nothing executes nodes; the executor records what it does, and the tools
enforce readiness (a join waits for every predecessor; failures never satisfy
a dependency). Files are saved, never committed. See
[docs/runs.md](docs/runs.md).

**Documentation policy (p5).** A workflow declares `documentation.policy`
(`default` or `manual`; chosen at creation, changed in Workflow settings
in the editor). Under `default` the editor previews what a run adds, from
the same compiler run creation uses (`shared/compile.ts`): a normal-sized
plan talk card before the entry cards, a small report icon inside each
card's lower-right corner (it moves with its card; it has no position of its
own) and a dashed final-report endpoint. Selecting one shows its document, what
it waits for and the instructions the agent gets. The run view draws the
run's frozen graph the same way: work and reporting are separate states, a
report being written is highlighted and labelled "Writing report", states
carry a glyph and an accessible label besides their color, and the detail
view says whether the document is missing, being written or checked (and
opens it). Work and documentation steps are counted apart. Under `manual`
nothing is added. Changing the policy changes the preview and makes the
definition approval stale; it never changes a saved run.

**The two screens (p8).** The workflow view has a slim header (crumbs,
Refresh, save state, the source's actions: Edit on a published definition; Try draft,
Save draft, Apply or Save and apply, Discard draft on a draft), a band saying what the
definition is, a title band (the editable name, the intent's
first line, both approval states, a validation chip and two explicit entries:
**Intent & approvals** — the authoritative intent, the declared approver and
the two approvals — and **Workflow settings** — policy, bindings, the full
validation list), an **Add node** menu (base types and the person's
templates), and an inspector that opens only for a selection or settings and
closes with × or Escape. The run view has a header with the connection, a
title band that keeps recorded progress, the decision and executor activity
apart (**Run details** holds timestamps, backend, attempts and provenance), a
**focus card** chosen from the run's state — the person's current task, with
the canonical answer forms, the resume form while held and the decision when
a completed run has none — above the graph, and a side pane of labelled,
expandable record sections. The canvas opens whole at up to 100 % when the
graph fits at a readable scale (72 %); otherwise at that scale from the
graph's start (a run: its current position) with an in-view count and Fit.
A size change never resets the person's zoom or pan.

**Simple and Detail (p8/ex1).** Every screen's top bar ends with the same
**Simple | Detail** toggle (`src/displayMode.ts`). It is a per-browser
preference (`workflow-editor.display`), Simple by default and when storage is
unreadable, and separate from the graph's Compact/Mini (`workflow-editor.mode`,
offered in Detail only). Simple shows the purpose, the situation and the
person's next action: the Dashboard's project tiles (name, purpose, status
icons, waiting runs, Open project); the project's name and purpose, the
request form, recent runs and workflows with one state each; the
workflow's name, purpose, one approval state, Add node, Save and the graph;
the run's title, progress, focus card with its forms and the graph; User
nodes' cards. Simple cards carry an icon, a name and a state; a selection
shows its compact explanation and everyday edit. Commit ids, remotes,
branches, paths, backend identifiers, exact times, record sections and the
outcome list are Detail's. Contextual entries ("Project settings", "New
project", the approval state, "More details", "Reports & files", "All
records", "Adjust future work", "Edit template") switch to Detail and reveal
their target. Both modes are one DOM — `.d-only` and `.s-only` elements,
nothing rebuilt or cloned — so drafts, selections, open panels and sections,
scroll positions (per screen and mode) and file offsets survive a switch; a
switch asked during an IME composition waits for it to end. The top bars stay
in view, so the toggle is one click away anywhere.

**Creating a workflow (p8/ex2).** The project's workflow list has
**Create workflow** in its head in both modes; an empty list offers the same
entry (`src/createWorkflow.ts`). The form asks for a name; the id (derived
from the name until the person changes it, never an id already taken), the
starting template (`server/templates.ts`, `agdev core workflow templates`) and the
documentation policy are behind **More settings**, which opens by itself when
one of them is refused. Refusals carry the field they concern
(`detail.field`) and are shown beside it. The form is built once and moved
by re-renders, so a background reload or a switch keeps the text, the open
state and the keyboard.

**freework (p8/ex2; general_workflow p1).** Every project has the basic workflow *Free work*: a
talk with the person followed by the built-in `workflow__talk`, which adds
and presents actual work nodes for agreement before substantive execution (usually the fragment
`standard-work` at its placeholder), and ends with a final report (docs/contract.md,
*Basic workflows*). It is a **shared workflow** of the owner's catalog
(`workflows/freework.yaml`), listed in every project as `shared:freework`, read-only, and
materialized for the project when a run is created; fragments (`workflows/fragments/`) are put
into runs with `agdev core run adjust --fragment`. `agdev core workflow shared …`, [docs/shared-workflows.md](docs/shared-workflows.md).
The Create workflow form offers it as the template *Free work* under another id.

**Documentation settings (p8/ex2).** Besides `default` (plan talk, a report
per step, final report) and `manual` (none), a workflow can be `custom`:
the three generated documents chosen one by one (docs/contract.md,
*Documentation policy*). Workflow settings and the creation form use one
control (`src/docPolicy.ts`): the policy, and under Custom three checkboxes
that start from what the previous policy generated. The policy chip and the
canvas preview follow each change; without node reports the final report is
drawn after the last card itself. Views decide from the graph's generated
steps, never from the policy's name.

**The activity line (p8/ex2).** Under the run's progress, one line says that
the run moves without showing the log: *Working on Implement · 24 turns this
session · last activity 8 s ago*. The turns are the current session's, counted
from its own output on this host (`server/activity.ts`); the age ticks every
second without announcing anything, and a new turn makes the line pulse once
(not under reduced motion). Waiting, queued, held, stopping, a lost process,
another host, a lost connection, finished and cancelled each replace the count
with what they are (docs/runs.md, *Activity*). Detail lists the turns with
each attempt. A run whose plan has grown (adjustments) shows its done steps
without a fraction, so the bar is never read as time left.

**How the run view stays live (p7/ex2).** The view is built once and kept up
to date in place, so whatever arrives never interrupts typing or reading:

- **One refresh coordinator per view** (`src/runRefresh.ts`). The first load,
  SSE changes, reconnection, the 3 s host-facts cadence and the person's own
  operations all request a `full` or a `host` refresh. One batch runs at a
  time; requests made meanwhile merge into the next, and `full` subsumes
  `host`. A batch's reads are concurrent, and their results are published
  together, each with its own error. An operation awaits the batch that
  shows its result. Leaving the view aborts reads and ignores anything that
  still completes. File reads carry their own identity, so a late response
  never replaces another file.
- **Persistent focus card and side pane** (`src/runSide.ts`). Each section
  has one root. Display is patched (`src/patch.ts`): unchanged nodes are not
  written, and keyed items (questions, history entries, attempts, …) keep
  their elements. Controls are created once, attached when their operation
  applies, and never rebuilt. A control's home may change with the state
  (an open question is answered in the focus card, a resolved one is a
  record at the side), but only while it holds no draft and has no focus.
  Built display carries no listeners: links and buttons name a `data-action`
  that the view handles with the state of that moment; the listener on the
  shared app root is removed with the view (p8).
- **Disclosure (p8).** Side sections are closed until the person opens them
  (kept per browser); background updates never open or close one, and
  explicit navigation (a file link, "Adjust future work", a resolved
  question) opens the one it leads to. A closed section's label carries its
  counts and marks a problem or an action; the focus card lists what needs
  the person. A closed section keeps its controls attached.
- **Input ownership.** The text in a control is the draft, and no background
  update writes it. A submission clears only the exact text it sent. Typing
  while it is in flight is kept, and a second submission waits for the first.
  When an operation stops applying (question withdrawn, run cancelled or no
  longer held), submission is disabled at once. A composing control stays
  editable until the composition ends, then turns read-only with the text
  kept and the reason shown. An adjustment preview enables Apply only for the
  text, reason, revision and sequence it inspected.
- **Reading position.** The pane holds its own anchor
  (`overflow-anchor: none`): the first visible item keeps its place when
  content changes above it; a closed section is held by its label. At the top of the history, new entries show
  beneath the heading. The open file keeps its scroll offsets when its
  content changes, and starts at the top when another file is opened. The
  person's own navigation is not anchored.
- **Scoped updates.** A host refresh whose only change is the executor's
  heartbeat time renders nothing. Other host changes update only Questions,
  Presentations, Execution, Coordination and the summary. Connection changes
  update only the live pill and banners. The canvas is drawn again only when
  its graph, states or selection change.

## Check

```sh
npm run check   # type check (tsc): server, CLI, shared/ (the browser contract) and scripts
```

This is what a coordinator's release runs (`scripts/wfe-release.sh`); a worker's release installs
the runtime dependencies only. There is no browser build. The package has no automated test suites.

## Not in p1

Workflow execution, agent chat, Gitea, agdev integration, migration of
existing projects, remote workspace discovery, conditional branches, loops,
retries, author authentication, OS-level readonly enforcement and concurrent
editing. The editor never commits or pushes after a project's initial
commits; Git publishing is done by hand.
