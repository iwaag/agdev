# Scoped context (workflow_editor p13, p14, p14 ex1)

What WFE gives an agent besides a run's own records, from which scope, and
from whose storage. One resolver (`server/context.ts`) serves every consumer:
a run's claim, the "next attempt" preview, the browser's editors and Context overview,
`agdev core context` and an authoring session. Tool usage is in `agdev core context --help`.

## The matrix

| Scope | Default (in the project's repositories) | Local (this WFE area, not in Git) |
| --- | --- | --- |
| System | the common execution contract (the execution host's, by hash at claim); for authoring, the authoring area's `AGENTS.md` and `docs/contract.md` (a reference); the owner's standing preferences, `preferences/<name>.md` of the catalog ([mycatalog.md](mycatalog.md#preferences)) | blocks in `<area>/.local/contexts/system/`: facts about this environment, e.g. cagent's cluster summary |
| Project | `project.yaml` intent and goals; why the project is here (the catalog's plan entry, its braindumps and their reviews, [mycatalog.md](mycatalog.md#why-a-project-is-here-in-its-runs)); the braindumps the owner bound to the project, each with the owner's note ([mycatalog.md](mycatalog.md#binding-a-braindump-to-a-project-bind_braindump_to_projects-p1)); `project.yaml` `guides`; operating guidance given to the project (*Operating guidance* below) | blocks in `<area>/.local/contexts/projects/<project>/project/` |
| Workflow | the workflow's intent; its `execution.guides`; operating guidance given to the workflow (*Operating guidance* below) | blocks in `<area>/.local/contexts/projects/<project>/workflows/<workflow>/` |
| Run | none: a run is created, not pre-authored | the run's input — its request, answers and instructions (run.json, `agdev core run`) |

Run input keeps its own contract: `request.md` is the run's original
request and may be committed with the run; it is not a preference store, and
there is no run-level block editor.

**Default and local describe ownership and storage, not precedence.**
Each source is shown with its scope and provenance, and the agent reads it as
an instruction of that breadth: an explicit request or a more specific
instruction refines a general one ("English unless otherwise requested" does
not erase a project whose deliverable is Japanese). Nothing parses prose into
settings, and WFE does not claim to resolve semantic conflicts. Environment
information is delivered as facts and advice, labelled apart from
instructions. Removing a block removes its contribution; inherited defaults
stay.

## Sources

A bundle (`shared/context.ts`, `ag.wfe-context.v1`) lists sources, each with:

| Field | Meaning |
| --- | --- |
| `key` | `system/contract`, `system/authoring`, `system/preference/<name>`, `system/node-policy` (authoring; [node-catalog.md](node-catalog.md#policy-use_braindump_more-p3)), `system/block/<id>`, `project/intent`, `project/grounds`, `project/bound/<braindump path>` (the cluster's: `project/bound/cluster/<path>`), `guide/<path or project:path>`, `project/guidance/<binding>`, `workflow/guidance/<binding>`, `project/block/<id>`, `workflow/intent`, `workflow/serves` (workflow_oriented p1: what the workflow serves, beside its intent, with where its details and the project's other workflows are read; present when the workflow says), `workflow/block/<id>`, `run/input`, `run/record` (p13 snapshots: `<scope>/override`) |
| `scope`, `category` | system/project/workflow/run; default/override (a local block)/input |
| `applies` | `execution`, `authoring`: the execution contract is for run executors only, the authoring entry for IDE sessions only; everything else applies to both |
| `origin`, `provenance` | file, project and commit (a cross-project guide; the catalog, for a preference and for the grounds), the store's logical file (a block); every declaration naming it |
| `delivery` | `body` (in the text), `reference` (named, not included — "reference supplied" does not mean "agent read it"), `absent` (nothing configured), `error` (configured but unreadable) |
| `sha256` | of the delivered body (a block: its rendered section) or the referenced file |
| `block` | a block's id, kind, manager, last editor, revision, evidence, check, failed refresh, details and consultation workflow |

- **Guides.** `project.yaml` `guides` (since p13) are inherited by every
  workflow of the project; a workflow's `execution.guides` add its own. Both
  use the same notation (a project-relative path, or `<project>:<path>` read
  from that project's committed main, its commit recorded). A guide named by
  both is one source with both declarations, delivered once. A guide that
  several workflows reference is not promoted to project scope by WFE; the
  project declares it.
- **Where a run's defaults come from.** The project as it was at the run's
  base (fixes/run_selflock): `project.yaml` and the project's own guide files
  are read at the commit the run's copy was made from (`run.storage`, the
  repository that owns the path), and the source's origin names that commit.
  What a run changes in them applies to runs created after its integration,
  never to its own later attempts: a run cannot change or break what it is
  launched with (audioanlys freework/run-005 made `project.yaml` unreadable
  in its copy and could not be continued). A guide that is not at the base
  (one an adjusted definition names, added by the run) is read from the
  copy; so is everything when no base is recorded. A standing run's guides
  come from its project's `main`. Beside them, its definition in force (frozen, or the
  active adjusted revision). Overrides come from the owning area's current
  settings. Authoring reads the selected project workspace and workflow file;
  a workflow without an identity yet gets system and project context only.
- **Grounds.** `project/grounds` is the project's entry in the plan the
  installation's `catalog.json` names (state, source and commit, roles, note),
  the full text of each braindump it gives as `because`, and after each
  braindump its review when it has one (labelled as a review, with author
  and date, and a note when the braindump changed after it), read from the
  service's clone of the catalog (fetched at most every five
  minutes). It is information about purpose, not a request. Without a
  catalog, or for a project the plan does not name, it is absent; a catalog
  that cannot be read makes it absent with the reason, never an error that
  stops an attempt.
- **Bound braindumps** (bind_braindump_to_projects p1). Each `bound` item of
  the project's plan entry is one source `project/bound/<braindump path>`,
  kind `bound`, for execution and authoring, placed after the grounds: the
  owner's note as a quotation, then the braindump whole. Unlike the grounds
  it is to be followed: the text says that an instruction of the run that
  says otherwise decides for that run, and that the note says which part of
  a braindump covering several cases applies to this project. The review is
  not included. A braindump that is also in the entry's `because` is not
  repeated: the source points at the grounds. A bound braindump that is
  missing, or a catalog that cannot be read, is `absent` with the reason and
  stops no attempt. The key names the braindump's path, and run records keep
  keys: a binding is written in the plan in Git, unlike a guidance record.
  A **plan-wide binding** (p2: `bound` of the plan itself) is the same item
  for every project of the plan: a project is given its entry's own bindings,
  then each plan-wide one whose braindump the entry does not bind. The key
  is the same either way; the plan-wide text says "bound … to every project
  of plan <plan>" and "This project has no binding of its own for it." One
  delivery: a guidance record of a braindump a binding gives a project
  (its own or the plan's) gives that project and its workflows nothing.
- **Operating guidance** (use_braindump_more p1): a catalog braindump that
  says how one decision is to be made, given to the agents that make it.
  See *Operating guidance* below.
- **Order.** System, project, workflow; within a scope the defaults first,
  then its blocks: instructions before information, each by id.
- **Absence and errors.** A scope without blocks contributes nothing; a
  removed block contributes nothing (its history stays). A block or a
  configured source that cannot be read is an `error` source; an attempt is
  not prepared while one is. The job is not dropped (fixes/run_selflock): it
  stays queued as *blocked* with the reason in its note, the claim looks
  again once a minute, and it starts by itself when the source reads again.
  `agdev core exec status <run>` shows it, the observation carries it
  (`queue.job.blocked`), and the observer tells the owners when it lasts
  ([observation.md](observation.md)).

## Scope node and weighing (workflow_oriented p2)

- **Scope node.** Beside system, project, workflow and run, a node's guide is a source of its own
  (`node/<node>/guide`), given when that node becomes ready and at its start (`agdev core run start` answers with
  it, docs/runs.md *A node's brief* and *before its work*), not in the start's prompt. `agdev core context run <run>`
  lists them with every moment each was given (`ready`, `start`, `complete-check`), by hash, and how soon after
  its start the node was completed. A consultation node (`workflow__talk`) carries the node catalog.
- **Grounds as a reference.** `project/grounds` gives the plan entry (state, roles, note) and each
  braindump's first sentences, and names where they are read in full with their reviews:
  `agdev core context detail context:grounds/<project>` (or `agdev core catalog why <project>`). Bound braindumps
  and the owner's preferences stay as body: the owner put them there to be read.
- **Weighing.** `agdev core context weigh [<project>[/<workflow>]] [--detail]` (`GET api/context/weigh?target=`)
  gives the bytes a run of a workflow is given at its start, by source — contract (the run guide as
  the host composes it), system, project, workflow, headings, brief (node catalog, consultation,
  graph, the rest about 2 KB) — from the published heads, without creating a run, and what is given
  later (each node's guide). Over all projects: one table, heaviest first. A start whose project and
  workflow guides together exceed the budget (8 KB, `WFE_GUIDE_BUDGET`) is marked; the budget is
  shown, never enforced. The browser's Context overview shows the same numbers.

## Operating guidance (use_braindump_more p1, p2)

The owner writes how a decision should be made once, as an ordinary
braindump in the catalog, for example on which machines suit a job or how a
result is handed over for checking. The catalog's upkeep says which entries
are such guidance and for whom, and this installation gives each one to the
agents that make the decision. The mapping is local and not in Git
(`<area>/guidance.json`, `server/guidance.ts`). It names private paths and
quotes.

```json
{ "schema": "ag.wfe-guidance.v2",
  "records": [ { "id": "g1", "braindump": "<path>", "version": 3, "state": "bound",
                 "revision": "<the braindump commit it was decided at>", "passage": "<the owner's words>",
                 "recipients": [ { "project": "warden", "workflow": "coordinate", "purpose": ["execution"],
                                   "occasion": "choosing the execution node a queued job starts on" } ],
                 "by": "summoner-agent", "run": "summoner/review/run-031", "at": "…", "history": [] } ] }
```

- **Who writes it.** The summoner's `review` reads each braindump it reviews
  and assesses it: `agdev core catalog guidance assess <path> --base <braindump
  commit> --version <n>`. The assessment is one of three:
  - *guidance*: the passage that says how a decision is made, and the
    recipients;
  - *none*, with the reason. An idea, a wish for a project, an open question
    or a project's reason to exist is not guidance, and a privacy tag is no
    evidence either way;
  - *guidance with a question*: the clear recipients are applied, and the
    recipients the reader is unsure of are `proposed` beside a concrete
    question.

  The owner sees the record on the braindump's card on the Catalog page and
  can do four things there (also `agdev core catalog guidance …`, `POST
  api/catalog/guidance/owner`):
  - answer the question: the follow-up asks the review again, and the
    review reads the answer;
  - give it to the proposed recipients;
  - set the recipients by hand;
  - say it is not guidance.

  A file of the p1 form (`ag.wfe-guidance.v1`, `bindings[]`) is read as
  records in state `bound` and written as v2 at its next change.
- **States.** These are `bound` (delivered), `none` (read, not guidance),
  `asked` (guidance whose recipients are all asked, so nothing is delivered
  yet) and `withdrawn` (archived, removed, or the owner said no). Only
  `bound` records deliver.
- **Recipient.** A project, and optionally one of its workflows. `purpose`
  is `execution` and/or `authoring`; without it, both apply. A
  workflow's own recipient wins over a project-wide one of the same record.
  For delegated work, name the workflow that makes the decision. A child
  resolves its own project and workflow, so it receives guidance only when
  it is named itself, and the parent only when the parent is named.
  Recipients are named per project. A project that arrives later is
  reached when the entry is next reviewed.
- **What is delivered.** A source `<scope>/guidance/<record id>`, kind
  `guidance`, with provenance from the catalog (repository, path, the commit
  of the entry's last change) and the record's version. The text does four
  things:
  - it says that this is the owner's operating guidance;
  - it names the recipient, the occasion, who assigned it and from which
    revision;
  - it leaves machine availability to the environment information;
  - it gives the entry's full text at the present revision.

  Only the entries a record binds contribute. Grounds stay `because`, and
  standing preferences stay `preferences/`.
- **Changes.**
  - **Edit.** The text and the hash change, so the next attempt shows the
    source as *changed* and a session is replaced. Until the review has read
    the new revision, the recipients get the present text with a note that
    they were assigned at an earlier revision. The follow-up counts a review
    as done only when the review is current and the guidance was read at the
    present revision.
  - **Rename.** The record follows the new path in the same operation.
  - **Archive and removal.** The record is `withdrawn` in the same operation,
    so its source leaves the bundle, and the next attempt's comparison shows
    it removed.
  - **Late assessments.** An assessment whose `--base` or `--version` is no
    longer current is refused. A late review can therefore not restore a
    withdrawn record or overwrite the owner's correction.
  - **Other means.** An entry missing from a catalog changed by other means,
    or a catalog that cannot be read, is `absent`, with the reason. Its last
    text is never served as current. A mapping file that is not valid is one
    `absent` `project/guidance` source that names the problem.
- **One delivery per braindump and project** (bind_braindump_to_projects p1).
  When the plan binds a braindump to a project, a guidance record of that
  braindump gives that project and its workflows no source: the owner's
  binding is the delivery, and its text names the record in one line. The
  record itself is not changed, and its other recipients still get it.
- **Privacy.** Run records keep source keys and hashes (`attempt.begin`
  `settings.context`, `sessions[].config`), so the key names the record,
  never the entry. The path, title and text stay in the local snapshot and
  `guidance.json`. For an entry tagged `private`, the text asks the agent not
  to quote it into files or messages that may be published. The summoner's
  run records name such an entry by path only.

## Local context blocks (p14)

Each scope holds any number of **independently managed blocks**. The system
scope is this one WFE area. Examples: a cagent cluster summary in the system
scope (the owner's standing preferences are not blocks: they are in the
catalog, user_catalog p3); the forge project's human
guidance and a separate cagent resource-advice block in its project scope.
Any agent can use the same model.

| Field | Meaning |
| --- | --- |
| `id` | stable within its scope (`ID_PATTERN`) |
| `title` | one line |
| `kind` | `instruction` (guidance to follow) or `information` (facts and advice about the environment) |
| `manager` | who maintains the block (default: its first writer) |
| `editor` | who last changed what it delivers, when, from which run (`run`) and by which entrance (`via`) |
| `body` | Markdown, at most 64 KiB |
| `evidence` | `{ref, basis, status, observed?, coverage?, title?}[]` — see *Evidence and age* |
| `consult` | `<project>/<workflow>` where to ask the manager (e.g. `cagent/consult`) |
| `details` | named documents read on demand (`context:<scope>/<block>/<name>`), content-addressed |
| `checked` | the latest verification that the content still holds (bookkeeping) |
| `refresh` | the latest refresh that failed or was partial |

Manager and last editor are records, **not authentication claims or write
permissions**: anyone may edit any block (a human may correct cagent's), and
both are shown everywhere. Editing never changes the manager unless asked.

### The store

`server/contextStore.ts`, in the WFE area's ignored `.local/contexts/`, the
one authority (browser, CLI, the service's HTTP API alike):

    system/<block>.json                       projects/<p>/project/<block>.json
    projects/<p>/workflows/<w>/<block>.json   … each with <block>.revisions.jsonl
    <block>.details/<sha256>                  snapshots/ctx-<hash>.json

- **One file per block**, replaced atomically under a per-block lock: an
  update to one block never rewrites its siblings.
- **Revisions.** `<block>.revisions.jsonl` records every operation — `set`,
  `check`, `refresh`, `remove`, `external` (found edited by hand),
  `converted` — with who, when, run, entrance, note and the block as it was
  after it. History is per block; human edits inside an agent-managed block
  are revisions like any other.
- **Optimistic concurrency.** A write that changes content names the
  content revision it read (`base`; `0` for a new block; `agdev core context get`
  prints it). A different current content revision refuses the write
  (`409 context-conflict`, with the current state): an unseen edit is never
  overwritten. A writer that read the current revision may revise it
  deliberately; there is no approval step. Checks and failed refreshes do
  not change the content revision writers base on.
- **Idempotent publication.** Writing exactly what is there (title,
  manager, kind, body, evidence, details, consultation, refresh state) is no
  revision and no conflict.
- **Hand edits** of a block file are recorded as an `external` revision
  before the next write; a writer who read the hand-edited state names its
  revision (`base` = revision + 1).
- **Conversion from p13.** The p13 single overrides (`system.md`,
  `projects/<p>/project.md`, `projects/<p>/workflows/<w>.md` with their
  revisions) are converted once, on first use, into a Developer-managed
  instruction block `developer` of the same scope, keeping every revision,
  and moved to `contexts/archive/p13/`. Nothing reads or writes the old
  files afterwards; there is one writable store.
- Project, workflow, block and detail ids are validated and resolve inside
  the store; a detail is at most 1 MiB.

The system scope is this one WFE area, not an OS account. Operational
configuration is not duplicated in prose: shared storage is `shares.json`
and `shared://` references (docs/shares.md), cluster state is whatever inventory the owner keeps;
a block explains purpose, usage and relevance of that state.

### Writing blocks

| CLI (`agdev core context …`) | HTTP |
| --- | --- |
| `list [<scope>] [--all]` | `GET api/context/blocks?scope=&project=&workflow=` · `?all=1` |
| `get <scope> <block>` · `history <scope> <block>` | `GET api/context/block?scope=&project=&workflow=&block=` (state and revisions) |
| `set` · `check` · `refresh-failed` · `remove` | `PUT api/context/block` `{op: set\|check\|refresh\|remove, scope, project?, workflow?, block, base, by, run?, attempt?, note?, …fields}` |
| `detail <context:…>` | `GET api/context/detail?ref=` (`&raw=1`: the text itself) |

- **Explicit targets.** A write names its scope, `--project` (required for
  project and workflow writes: a run copy's own project is never assumed),
  `--workflow`, the block and `--base`. Every result names where it was
  written.
- **Remote writers.** `--service <url>` or `WFE_SERVICE` sends every block
  command to that WFE service (the area's published editor address), so a
  writer on another host reaches the authoritative store instead of a local
  copy. Without it the CLI uses the launcher's area (`WFE_AREA`). Writes
  without an `Origin` header (CLI, scripts) are accepted like the page's own.
- **Provenance.** An executing attempt's writes carry `WFE_ATTEMPT`; the
  service records the attempt's run (`<workspace>/<workflow>/<run>`) as the
  editor's `run`. `--run` names it explicitly. Only identities are recorded;
  no block text enters any run record.

### Evidence and age

Three times are kept apart: **publication** (`editor.at`, when the content
was written), **observation** (`evidence[].observed`, when the source itself
was observed — given by the writer, never filled with the publication time)
and **verification** (`checked.at`, a later check that the content still
holds).

- `basis`: `observed` (collected from the cluster), `reported` (someone said
  so), `desired` (declared intent: a placement, a converged drift — not an
  application-level test), `recommendation` (advice).
- `status`: `ok`, `partial` (coverage incomplete — say what in `coverage`),
  `failed` (the observation failed), `unknown`.
- An information block without evidence is delivered as unverified.
- **A failed refresh** (`refresh-failed`, `--partial` for a partial one)
  keeps the last successful content and evidence and delivers the failure
  with its day and detail. It is never an empty replacement; a block with no
  content refuses it. A later `set` with evidence clears it.
- An unreadable store is not a failed refresh: it is an `error` source
  under the explicit error contract above.

### What is delivered, and what is bookkeeping

A block delivers exactly its rendered section (`renderBlock`): the scope
and kind (`System instruction`, `Project environment information`, …), the
title, *facts and advice, not instructions* for information, the manager,
the last editor with the day and run, every evidence reference with its
basis, observation time (to the minute), status and coverage, a failed or
partial refresh with its day and detail, the detail references, the
consultation workflow, then the body. The source's `sha256` is the hash of
that section, so:

- **changes that affect decisions change delivery and the fingerprint**:
  facts (body), meaning (kind, title, manager), freshness (evidence times
  and statuses, a refresh failure or its clearing), the routes (details,
  consultation), and who last edited it on which day;
- **bookkeeping does not**: a check, revision numbers, the time of day of an
  edit, detail contents (read on demand), the history. A recheck of
  unchanged facts is a `check` and keeps every session.

No age is computed into the prompt (times are absolute); the browser shows
ages from the recorded times. Each attempt's snapshot keeps the exact
section, so it explains the evidence available when the attempt was
prepared.

### Detail and consultation routes

- **Details** are read on demand, never expanded into prompts:
  `agdev core context detail context:<scope>/<block>/<name>` or `GET
  api/context/detail?ref=` on the area's service (from the executor and the
  browser alike, without any host path). A full inventory belongs here, not
  in the body.
- **Consultation**: `consult: <project>/<workflow>` names a workflow that
  answers questions (cagent's is `cagent/consult`): a delegate node to it,
  or a request in its channel `wf-<project>.<workflow>`.
- Existing read routes stay authoritative for their content: `agdev core projects
  read|run` (managed project files and run files), `shared://` (shares).

## Execution

1. **Claim** resolves the bundle once, renders its text
   (`renderContext`), and saves both as one content-addressed snapshot,
   `<area>/.local/contexts/snapshots/ctx-<hash>.json`. `attempt.begin`
   records `settings.context = {snapshot, fingerprint, sources: [{key, scope,
   category, delivery, sha256}]}` — no block text, no host path. The claim
   hands the executor `execution.context.text`, the snapshot's exact bytes,
   so preview, record and launch payload cannot disagree.
2. **The prompt** of a new session is the host's common contract, then that
   context text, then the brief (autolab `wfexec`). The project's guides are
   no longer appended separately.
3. **Delivery.** After writing the prompt to the harness the executor records
   `attempt.context delivered` (`agdev core exec context <attempt> --delivered`);
   a launch that failed first records `undelivered` with the reason. That is
   delivery, not proof of comprehension or use.
4. **Sessions** (docs/sessions.md). The session configuration includes the
   context fingerprint and its effective sources (everything but run input
   and the common contract, which has its own hash). An unchanged bundle
   resumes; a changed one starts a new session on the next attempt, and the
   replacement reason names each source added, changed or removed. An edit
   that leaves content unchanged (metadata only) keeps the session. A
   reconstruction after compaction gives the whole bootstrap, the same
   context included. Sessions recorded before p13 (guides only) are replaced
   once.
5. **Saving a block** affects the next attempt of each affected run. It
   never interrupts or changes an open attempt, and it starts or resumes
   nothing. Steering current work is an additional instruction (the run
   view's *Add an instruction for this run*, a post in the request
   conversation, or `agdev core run instruct`).
6. **Delegation.** A child run resolves its own project and workflow: the
   parent's blocks do not reach it; its request carries the delegated work
   explicitly.

Snapshots and blocks stay in the area's `.local/`, outside every run copy,
checkpoint, publication and integration. Another host reading a run sees the
snapshot id and reports the snapshot as unavailable; it is never rebuilt from
today's settings. A p13 snapshot (`ag.wfe-context.v1`) stays readable. (An
agent can still quote a block in a file it writes; that is its output, not
the store.)

## What WFE does not control

The WFE bundle is not the whole model prompt. Also present:

- the executor's common contract (autolab `agent/guides/wfrun/guide.md`),
  composed by the host and recorded by hash;
- the brief and continuation (run state, pending answers and instructions in
  full, catalog, documentation steps);
- whatever the harness loads itself: Claude Code reads `CLAUDE.md` files of
  the working directory's ancestors, user settings and their hooks; codex reads
  `AGENTS.md` up the tree. A run copy lives under
  `<workspace>/.agdev/runs/…`, so the area and the workspace must
  not hold such files (the installed authoring entry is therefore in
  `<area>/authoring/`, not an ancestor of any run copy);
- an IDE session's own configuration. WFE does not launch IDE sessions: the
  authoring context is available (`agdev core context show`, the Context overview's
  copy action), never verified as injected.

## Where it is edited in the browser (p13 ex1, p14, p14 ex1)

Context is part of each editor, in Simple and in Detail alike; a display
switch changes how much provenance is shown, not what can be done.

**A list, and a reading panel (p14 ex1).** Each section lists its items as
rows in the shape of the Workflows list: a title, one short line (the
manager; the scope where the grouping does not already say it; at most
two exceptions such as *Unsaved changes*, *Last refresh failed*, *Partly
verified*, *Not verified*, *No evidence recorded*) and one action. A short
instruction (two rendered rows at the list's width or fewer, wide
characters counted twice) reads in full in its row and its action is
*Edit*; anything longer is *Open*. Times, coverage, editors, runs, sizes
and Remove are not in the list.

*Open* shows the item in the page's side panel (below the header, full
width on a phone), so the editor, the selected run or node, the scroll
position and other drafts stay: the title, kind, manager and scope; the
body as prose; *View resource details*, *Ask <manager>* (the consultation
workflow's project, in a new tab) and *Edit*; *Evidence & history* (last
editor with time and run, each evidence item's status, basis, observation
time, coverage and link, the check, a failed refresh, every revision).
Editing happens in the panel: title, kind (new blocks), text with its size,
Save, Discard, the author, **Remove**, and the notes on someone else's
block or a wider scope. Closing the panel (Esc or *Close*) keeps a draft —
the row then says *Unsaved changes* — and returns focus to the row. Detail
adds the store file, revisions, section hash, delivered size and detail
references. A conflicting save shows what is saved now and offers *Use the
saved text* or *Save mine over it*. Ownership is visible, not enforced.
One *Add* per list offers *Instruction* or *Environment information*.

Disclosure is presentation only: what a row shows or hides changes no
saved body, no delivery and no fingerprint.

| Editor | Context section |
| --- | --- |
| Home (`#/home/context`) | *For all projects · only in this environment*: the system blocks (cagent's cluster summary, …) and *Add*, with a link to the catalog's preferences |
| Project (`#/ws/<ws>/context`) | *In the repository*: one row for purpose, goals and `guides` of `project.yaml` (opens the editor's one draft and *Save project.yaml* in the panel) and one per guide's content; *For this project · only in this environment* (the project's blocks, *Add*); *Inherited*: the system blocks, each naming its scope, editable in place |
| Workflow (`#/ws/<ws>/wf/<file>/context`) | *In the repository*: the intent and `execution.guides` (edited in a draft, [drafts.md](drafts.md); read-only on the published view) and the workflow's guides, read at the published revision; the workflow's blocks; *Inherited*: project purpose and goals, project guides, the project's blocks and the system blocks in one list — more than five fold behind *Show all*, keeping short instructions and drafts; *What a new run is given* (saved settings, in the panel) |
| Run (the *Context* card) | the original request (read only); *Instructions for this run* with *Add an instruction* (`instruction.receive`); *Used for this attempt* (each block by kind, title and manager); *Changes for the next attempt* (the blocks added, changed or removed, by title); *Settings for future attempts* (*Workflow context*, *Project context*, *Context for all projects*: the block rows in place, opening beside the run); Detail: every attempt |

- One value has one control: the intent and goals live only in Context;
  *Intent & approvals* shows the saved intent it approves.
- Definition values save with their file; each block has its own Save.
  No single save writes both; each reports its own result. A view's
  navigation guard counts both kinds of draft, and a live refresh never
  replaces a draft (a newer saved block is announced, and saving then
  asks which to keep).
- Editing a wider scope from a narrower editor names the wider scope and
  never creates a narrower block. An inherited row names its scope.
- `#/context[/<ws>[/<workflow>]]` is the overview: the scope matrix (each
  local cell lists its blocks with kind and manager; Detail adds the last
  editor and size), links to the owning editor's section, a quick edit with
  the same rows and panel, and the resolved text.

## Read surfaces

| Surface | What |
| --- | --- |
| `GET api/context?workspace=<id>[&workflow=<id>]` | the matrix: the three scopes' blocks, the authoring bundle and the execution preview with their rendered text |
| `GET api/context/blocks…`, `GET`/`PUT api/context/block`, `GET api/context/detail?ref=` | blocks, one block and its revisions, a write, a detail (*Writing blocks*) |
| `GET api/workspaces/<ws>/runs/<wf>/<run>/context` | each attempt's recorded context, snapshot (or why unavailable) and delivery; the next attempt's bundle; the differences; what the session would do |
| `agdev core context show\|list\|get\|set\|check\|refresh-failed\|remove\|history\|detail\|run` | the same from the CLI (`--service` for another host) |
