# Shared workflows and fragments (general_workflow p1–p5)

A workflow need not belong to a project. A **shared workflow** states how the owner wants a kind
of work done in any project; it lives in the owner's catalog, a project refers to it, and a run of
it is given a definition made for that project when the run is created. A **fragment** is a part of
a graph with one entry and one exit (the usual work → present → agent review → human review →
cleanup) that is put into a run or a workflow at a position. Workflows a project owns stay what
that project has learned; they are not replaced.

Before this, `freework` was copied into every project at creation and never written over, so 34
copies drifted into 24 contents. Now there is one `freework`, in the catalog.

## Where they live

| Provider (as for node templates, [node-catalog.md](node-catalog.md)) | Shared workflows | Fragments |
| --- | --- | --- |
| `catalog.json` `"nodes": "catalog"` | `workflows/<id>.yaml` of the owner's catalog repository, at Gitea's head | `workflows/fragments/<id>.yaml` |
| `"nodes": "cluster"` (a child, p3) | the parent's `workflows/<id>.yaml`, from the read-only clone of the cluster's catalog at the commit its `node-catalog.json` is read at | the parent's `workflows/fragments/<id>.yaml` |
| otherwise (`area`) | `<area>/workflows/<id>.yaml`; when there is none, the core's built-in freework (talk → workflow__talk) | `<area>/workflows/fragments/<id>.yaml` |

One setting for both: `catalog.json` `nodes` names where the node templates *and* the shared
workflows come from, because a shared workflow is made of templates and both must be read at one
commit.

An unreachable or unreadable catalog is *unavailable*: no shared workflow is listed and nothing
else is consulted (a run of `freework` is then refused, and the refusal says why). The one reader
and writer is `server/sharedWorkflows.ts`; the format, the checks and materialization are
`shared/sharedWorkflow.ts`.

## The file: `ag.shared-workflow.v1`

The body of an ordinary `ag.workflow.v2` definition — `id`, `name`, `intent`, `documentation`,
`intake`, `nodes`, `edges` — **without `repositories`, and with no execution of a project's** (agent,
profile, node and the project's guides are the project's), plus:

- `serves` (workflow_oriented p1), **required** of a shared workflow and of a fragment: `{when, not?,
  needs?}`, which requests it is for, in their words (`when` at most 300 characters; parameters are
  substituted as in the intent). For a fragment it says what it can stand for at freework's placeholder
  or a position. See [contract.md](contract.md) *Serves*.
- `revision`: 1 for a new file, one more for every change (`agdev core workflow shared put` refuses
  another number: the stale-write check).
- `scope` (shared workflows): `every-project` (every project has it, no reference needed) or
  `on-reference` (only projects whose `project.yaml` names it).
- `origin` (workflow_oriented p3 ex2): where it comes from, a list of what it stands on — see
  [*Where a workflow comes from*](#where-a-workflow-comes-from-workflow_oriented-p3-ex2).
- Fragments: `entry` and `exit`, two of its nodes (nothing enters the entry and nothing leaves the
  exit inside the fragment). A fragment may hold a fragment (p2; `standard-work` is work →
  `handover`); a fragment that contains itself, at any depth, is refused by the check.
- `parameters` (p2): what differs per project inside the texts,
  `{<name>: {description, required?, default?}}`. `{{name}}` in the `intent`, the workflow's
  `name` and node names and descriptions is replaced when the workflow is materialized for a
  project; `{{project}}` (the project's id) and `{{project.name}}` (its `project.yaml` name) are
  always there, and a default may use them. A placeholder the file does not declare is a problem of
  the store; a fragment knows only the two built-ins.
- `guides` (p2): guides that belong to the workflow in every project — guides of another project,
  `<project>:<path>` (e.g. `publisher:agent/source-change.md`). A project's own guides stay in its
  reference.
- `execution` (p2), limited to `lane` and `session`: execution traits true in every project
  (`lane: conversation` for a conversational turn). Agent, profile and node are placement and stay
  the project's.

A node is one of:

```yaml
nodes:
  talk: {type: talk, name: Talk, description: …}   # written out, as in ag.workflow.v2
  work: {template: work}                           # a node template of the catalog, at its present revision
  review: {template: human-review, name: Review}   # … with overrides (name, description, repositories, confirms, activity, expectations)
  workflow__talk: {system: workflow__talk, note: …} # the core's built-in consultation; note is appended to its text
  doit: {fragment: standard-work}                  # a position the fragment's nodes take
```

**Node repositories** (p2). A node of a shared workflow names bindings of the project it is
materialized for. A `do` or `study` node that names none binds **all** of the project's bindings
(in p1 a template node bound none; node bindings are what the agent is told the step works in, the
run's copy holds every bound repository either way). `repositories: [project]` names the project
root only: the binding of path `.` (whatever its key in that project). Talk, review and delegate
nodes keep what they name (normally nothing).

The checks (on every read, and before every write): the schema, that every template and fragment
named exists, and that the materialized result is a valid `ag.workflow.v2` graph.
`agdev core workflow shared list` prints the problems.

### A node's guide (workflow_oriented p2)

A node of a shared file (written out, a template node, a `with` or `replace` at a fragment's position)
may have `guide`: a text of its own, with `{{parameters}}` as in descriptions, or `<project>:<path>`.
It is given when the node starts (docs/contract.md *A node's guide*); a template node takes the
template's unless the file gives its own. `make-workflow` r3 keeps each node's commands there. The
`#/shared` editor has a *Guide* field per node.

## A project's shared workflows

```yaml
# project.yaml
workflows:
  shared:
    - review-loop                                   # an on-reference one
    - {id: freework, execution: {session: fresh}}   # settings of this project's runs of it
    - id: discuss                                   # p2: parameter values and the project's guides
      with: {speaks_from: "what this project has surveyed and measured …"}
      execution: {guides: [agent/discuss.md]}
```

A reference gives, each optional: `repositories` (all of them, replacing the resolved ones),
`execution` (each key it names wins over the resolved one and the workflow's; its `guides` are
added after the workflow's), and `with` (parameter values). A **required parameter without a value**
is a problem of that project's listing: the workflow is shown with the problem, and a run of it is
refused with the reason; the store is fine.

- **Listed** with the project's own workflows, as `shared:<id>` (a file name a `devdocs/workflows`
  file cannot have), marked *Shared · revision n* and read-only in the editor (it is edited in the
  catalog). Every caller that lists or finds workflows by id — run creation, the API, intake,
  conversations, submissions, delegation, peers, the cluster's project list — goes through
  `Workspace.workflowFiles` / `readWorkflowFile` and sees them without a change of its own.
- **A project's own file with the same id wins** and is shown as the project's (the project's
  knowledge is not overridden); the listing marks it *own copy · a shared freework rN exists*.
  `agdev core workflow shared adopt` removes such a copy.
- **Materialized** for the project: templates and fragments expanded at their present revisions
  (nodes keep their `template` provenance, and nodes of a fragment `fragment: {id, revision, at}`);
  the parameters replaced; `repositories` from the reference when it gives them, otherwise
  resolved as for any basic workflow (`server/basics.ts` `resolveSettings`: every path the
  project's other valid workflows bind, editable); `execution` resolved the same way (the agent
  and profile they agree on), then the workflow's `lane`/`session` and `guides`, then each key the
  reference gives; and `shared: {id, revision, catalog}`, where `catalog` is the catalog commit
  that last changed `workflows/` or `node-catalog.json`.
  `agdev core workflow shared materialize <id> --workspace <w>` prints it with how each setting was
  resolved.

## Fragments in a project's own workflow (p2)

A workflow a project owns names a fragment the same way, and holds no copy of it:

```yaml
# devdocs/workflows/lod-chain.yaml
nodes:
  build: {type: do, name: Build the chain, description: …, repositories: [project]}
  handover: {fragment: handover}
edges:
  - {from: build, to: handover}
```

The position is expanded when the file is read (`Workspace.readOwnWorkflowFile`, for the checkout
and the published view alike), with the same code as inside a shared workflow
(`shared/sharedWorkflow.ts` `expandPositions`): validation, the editor's view, delegation targets
and runs see the fragment's nodes, each marked `fragment: {id, revision, at}`; `{{project}}` and
`{{project.name}}` in them are the project's, and a `do`/`study` node of the fragment that names no
binding binds all of the workflow's. A run freezes the **expanded** text, and `run.json`
`definition.workflows.<id>.fragments` records `[{id, revision, at}]`. Saving the file (the editor,
drafts) writes the position back as `{fragment: <id>}` (`server/yamlDoc.ts renderWorkflow`
collapses the nodes of a position the file holds): the editor shows those nodes with the chip
*Fragment · handover rN*, read-only. A fragment the catalog does not have, or an unavailable
catalog, leaves the position unexpanded with the problem (and a run is refused).

## A fragment specialized at its position (p3)

A position may say what is this workflow's own inside the fragment, by the fragment's node ids
(after its own nested fragments are expanded). The same in a shared workflow and in a project's
own file:

```yaml
nodes:
  handover:
    fragment: handover
    with:                        # texts changed, as a template node's overrides
      present: {description: Build the comparison page with the project's page builder …}
    replace:                     # a whole node of the workflow's own at that place; its edges are kept
      human-review: {type: talk, name: Listen and judge, description: …, confirms: result}
    omit: [agent-review]         # left out; its neighbours are joined
```

- `with: {<inner node>: {name?, description?, repositories?, confirms?, expectations?}}`; any other
  key is refused (a different node is `replace`).
- `replace: {<inner node>: <node>}`: in a project's file a node written out (`type`, `name`,
  `description`, …); in a shared file also `{template: <id>, …}` or `{system: workflow__talk}`.
- `omit: [<inner node>, …]`: every edge into it is joined to every edge out of it. The entry and
  the exit can be replaced, not omitted (a position keeps one entry and one exit).
- A node is named by one of the three at most; a name the fragment does not have is a problem
  (listed, a run refused), as is a shape the format does not know.
- Expanded nodes carry `fragment: {…, own: with|replace, specialized: {with, replace, omit}}`; the
  editor's chip says *Fragment · handover r1 · own talk* (replaced), *· own texts* (with), and the
  entry *· without agent-review* when nodes were omitted. A run's `run.json`
  `definition.workflows.<id>.fragments` records `[{id, revision, at, with?, replace?, omit?}]` (the
  inner node ids), and the frozen text holds the specialized nodes. Saving writes the position back
  with its `with`/`replace`/`omit` as the file has them.
- `agdev core run adjust <run> --fragment <id> --at <node> [--with <yaml>] [--replace=<yaml>] [--omit a,b]`
  does the same in a run (`--replace=` with `=`: `--replace` alone is another command's flag).

## A child reads the parent's (p3)

With `"nodes": "cluster"` (`agdev core nodes provider cluster`, [node-catalog.md](node-catalog.md) *A child
reads the parent's templates*) a child reads `workflows/` and `workflows/fragments/` of the cluster's
catalog from the read-only clone the cluster reader keeps (`<area>/.local/catalog-cluster/`), with
`node-catalog.json` **at the same resolved commit**, and validates them as a whole (every file
parses, every template and fragment named is there, every shared workflow materializes) before
anything is exposed (`server/sharedWorkflows.ts readCluster`, `server/catalogCluster.ts
clusterTreeRead`). The clone is fetched at most once a refresh interval (60 s); when the parent
cannot be reached, the last commit at which everything validated is served again and the source line
says so (*the last validated commit … validated <time>*). A head that does not validate is
unavailable: an older commit is not served over it.

- **Portable only.** The texts of `origin` (braindump passages and notes, a wish's words and where they were
  said) stay with the provider: a child sees each entry's kind (and whose wish, which agent), withheld, in
  the API, the editor, `agdev core workflow shared show`; never in a materialized text or a snapshot.
- **Provenance.** The materialized text's head names the parent's catalog and commit, and its
  `shared` (so `run.json` `definition.workflows.<id>.shared`) carries
  `source: {kind: cluster, repository, branch, commit}` beside `revision` and `catalog`.
- **Read-only on the child.** `put` and `promote` are refused (409 `cluster-workflows`) with the
  parent's page; `list`, `show`, `materialize`, `compare`, `copy` and `adopt` work: a child's
  projects and their `project.yaml` references are the child's.
- **What a child may lack.** A workflow's guide of a project the child does not have
  (`publisher:agent/source-change.md`) is a problem of that project's listing on the child (shown,
  a run refused with the reason), not of the store.
- **Between installations.** The advertisement lists each offered workflow with `shared: {id,
  revision, catalog}`, so the directory and `agdev core cluster resolve <project>/<workflow> --instance
  <child>` show a child's shared workflows as its others, with the revision it has. A remote
  delegation's result manifest (`remote.shared`) names the shared revision and catalog commit the
  child run was made from; the parent's run view shows it beside its own present revision.

## Runs

- A run of a shared workflow reads the catalog fresh at creation and freezes the materialized text
  in `definition/<id>.yaml`, as every run's definition is frozen. `run.json`
  `definition.workflows.<id>` records `source: shared:<id>` and `shared: {id, revision, catalog}`.
  Run folders stay `devdocs/runs/<id>/run-NNN`. A resumed or adjusted run reads its frozen
  definition only; the run view's source comparison says `changed` once the catalog's
  materialization differs.
- **Fragments in a run**: the run's catalog snapshot (`context/node-catalog.json`) lists the
  fragments, expanded with the snapshot's templates; `agdev core run nodes <run>` shows them, and
  `agdev core run adjust <run> --fragment <id> --at <node>` replaces a node that has not started (the
  placeholder) with the fragment's nodes, keeping the edges to and from it (taken ids get a
  suffix). The built-in `workflow__talk` text tells the agent to do so when a fragment fits, and to
  say which and why when it builds another graph.

## Commands

```
agdev core workflow shared [list]                          the store, its fragments and problems
agdev core workflow shared show <id> [--kind fragment]     one file as stored
agdev core workflow shared materialize <id> --workspace <w>
agdev core workflow shared put --file <yaml|-> --by <who> [--message <m>]   one catalog commit (a fragment: the file has entry:)
agdev core workflow shared adopt [--dry-run] [--commit [--push]] [--only <ids>] [--workspace <id> | --all]
agdev core workflow shared adopt --refer --only <ids> [--with <json>] [--dry-run] [--commit [--push]] [--workspace <id> | --all]
agdev core workflow shared promote <project>/<id> [--scope …] [--checkout] [--out <file>]
agdev core workflow shared compare <id> [--file <draft>] [--refs <json>] [--checkout] [--workspace <w>]
agdev core workflow shared copy <id> --workspace <w> --as <new id> [--name <name>]
agdev core workflow basics [--workspace <id> | --all]      where each project's freework comes from
```

`adopt` removes a project's own file that has a shared workflow's id, in a path-limited commit (as
`basics` placed files before). An execution value the file set that the project would not get by
itself (agent, profile, session) moves to its `project.yaml` reference, so its runs keep it. Runs in
progress keep their frozen definitions.

## Over HTTP (p4)

The pages (*Shared workflows*, `#/shared`; the editor; a project's *Shared workflows*) read and write
the store through these routes of the service. They call the same modules as the CLI
(`server/sharedService.ts` over `sharedWorkflows.ts` and `sharedPromote.ts`); the CLI still calls the
modules directly.

| Route | What |
| --- | --- |
| `GET api/shared[?fresh=1]` | the reading: source and its line, `child` (on a child: the parent's catalog, commit and page), `writable`, problems; each shared workflow with its referring projects (the reference, a required parameter without a value, an own copy that shadows it) and the fragments it holds; each fragment with where it is used (shared workflows and fragments by position, project workflows by position, with what each specializes) |
| `GET api/shared/<workflow\|fragment>/<id>` | the stored text and parsed form, its catalog path and web link, its revisions (the catalog's commits of the file), referring projects or uses. the `origin`'s texts only on a catalog (or area) provider |
| `PUT api/shared/<kind>/<id>` `{text, by, message?, expectRevision?}` | `putShared`: one catalog commit. A lost race is 409 `shared-stale` with `detail.current` (the stored revision and text) |
| `POST api/shared/<kind>/<id>/compare` `{text?}` | a draft (or the stored file) against every referring project's present materialization (`unchanged`, `changed` with a diff, `problem`, `new`, `gone` when the scope no longer reaches it), for a fragment against every position that holds it (in shared workflows and fragments, and project workflows), with the runs in progress and the store's check with the draft in it |
| `GET api/shared/workflow/<id>/materialize?workspace=<w>` | the text and graph for one project, and how repositories, execution and guides were resolved |
| `GET api/shared/<kind>/<id>/runs` | runs in progress made from it (or holding the fragment) and the revision each `run.json` names; `older` when it is not the present one |
| `POST api/shared/promote` `{workspace, id, scope?}` | a project's own workflow (its checkout) → the proposed shared file, nothing written |
| `GET api/workspaces/<w>/shared-workflows` | what the project has (every-project ones, its references, with lacking values), the on-reference ones it could add, references to ids the store lacks |
| `POST api/workspaces/<w>/shared-workflows/<id>/copy` `{as, name?, by}` | `copy`, then a path-limited commit, pushed |
| `GET\|PUT\|DELETE api/workspaces/<w>/shared-references/<id>` | the `project.yaml` reference (`{reference: {with, execution, repositories}, by}`), in a path-limited commit on the published head, pushed (as `adopt --refer` makes it); GET and a DELETE answer with what names the workflow (delegate nodes of every project, its runs in progress) |

On a child every writing route of the store (`PUT`, `promote`) answers 409 `cluster-workflows` with
the parent's page (`refuseClusterWrite`); a copy and the references are the child's own and work.

## Promotion and its reverse (p2)

- **`promote <project>/<id>`** reads the project's *published* workflow (`--checkout`: the
  checkout) and prints it as a shared file: `repositories`, the placement part of `execution`
  (agent, profile, node), the project's own guides, `layout`, `approvals` and node bindings taken
  out and listed in its head; `lane`/`session` and other projects' guides kept as the workflow's;
  `{template: <id>}` proposed for a node with a template's type and description, `{fragment: <id>}`
  for a chain of nodes that equals a fragment's. Nothing about parameters is guessed and nothing is
  written: edit the printed file, then `put` it (the one writer, with its `origin`).
- **`compare <id>`** diffs, per project, its own workflow of that id (fragments expanded) against
  the shared one materialized for it — the stored one, or a draft (`--file`) before it is put;
  `--refs <json>` (`{<project>: {with, execution, repositories}}`) tries the references the
  projects would get. Layout, approvals and provenance are left out; the diff is what a reference
  still has to carry, or what the shared text does differently. When every diff is only that, the
  copies are one workflow.
- **`adopt --refer --only <ids>`**: for a project with an own file of an on-reference id, adds the
  `project.yaml` reference — `with:` values from `--with` (a JSON file `{<project>: {<id>:
  {<parameter>: value}}}`), the execution values of the file the project would not get otherwise
  (agent, profile, session, lane; a node other than the project's or the area's default; its own
  guides), its repositories when it binds a path the project's other workflows do not — and
  removes the file, in one path-limited commit. It works on the published head: the checkout is
  fast-forwarded first, and a checkout with unpublished edits of that file is refused, naming them.
  A required parameter without a value keeps the file.
- **`copy <id> --workspace <w> --as <new id>`**: the project's own copy of a shared workflow
  (materialized for it, provenance removed) as a new file of `devdocs/workflows` in the checkout,
  not committed. The creation template *Free work* is the same for freework.

Project creation and `agdev core workflow basics` no longer write `freework.yaml`. The creation template
*Free work* (a project's own copy under another id) stays.

## In the browser (p4)

- **Shared workflows** (`#/shared`, linked from Home, the Catalog page, a project's *Shared · rN* chip
  and a fragment chip): the store and where it is read from, the shared workflows with who refers
  (and who lacks a required value or has an own copy), the fragments as small graphs with where each
  is put; one of them read-only with its origin (linked to the braindump's card,
  `#/catalog/braindump/<id>`), revisions and runs in progress; its materialization for one
  referring project (`…/for/<workspace>`).
- **The editor** (`…/edit`, `#/shared/new/<kind>[/from/<id>]`, `#/shared/promote/<w>/<id>`): the stored
  form on the canvas (written-out node, template node with its overrides, the built-in
  consultation, a fragment position as one card), a side panel for the rest (parameters, guides,
  lane/session, intake, documentation, entry/exit, origin: the five kinds), the store's checks as one edits, *who
  is affected* always in view, and a save that is one catalog commit (`PUT` with the revision the
  edit started from; the change is applied onto the stored document, so comments and styles of what
  did not change stay). No layout is stored: the graph is arranged when it is opened.
- **A project's editor**: a fragment position is one card (*Open* expands it in place, read-only;
  *Fragments expanded* keeps them all expanded); the palette adds positions; the inspector edits
  `with`/`replace`/`omit`; *Make these nodes this workflow's own* writes the nodes out. *Share this
  workflow* opens the promotion in the editor; *Make this project's own copy* copies a shared one.
- **A project's *Shared workflows*** card: its references with parameter values and the execution and
  guides of its runs of each, added, changed and removed as commits of `project.yaml`.
- On a child the page is read-only, names the parent's commit and links to the parent's page; its
  projects' references and copies are its own.

The browser cannot yet: delete a shared workflow or fragment (a catalog commit by hand), rename one,
edit a template node's expectations or a written-out node's appearance and knowledge in the shared
editor (the file's text does), store a layout, or remove a project's own file after a promotion
(`agdev core workflow shared adopt --refer`).

## Published examples (p5)

The owner publishes a shared workflow or a fragment by a `[[workflow]]` or `[[fragment]]` line of the
catalog's publication contract (`id`, `revision`, `because`, optional `wording`); the build derives
`workflow-examples/<id>.yaml` or `workflow-examples/fragments/<id>.yaml` (`ag.workflow-example.v1`) without
origin, with `requires` (the templates and fragments it names, each of which must be selected too at its
present revision). What the build refuses and why: agdev `docs/external-publication.md`, *Shared workflows and
fragments are published the same way*. On `#/shared` a row says *published rN* (or *published r2 · now r3*,
or *selected rN · not published yet*), and an item's page has a section *Published* with the public text, read
from the publication facts of the catalog (`GET api/catalog/publication/facts/mycatalog`).


## Importing someone's workflows (p5)

*Import a development style* (the Catalog page, `agdev core summon style <user> | --from <url>`, `POST
api/summon/style`) reads `workflow-examples/` beside `node-examples/`, at the one commit it read. Per example,
against this installation's store:

| State | Meaning |
| --- | --- |
| `new` | not here; adopting it adopts with it what it requires (templates, then fragments) |
| `same` | a workflow or fragment of the same id here says the same (whatever its revision) |
| `exists` | one of the same id here differs (or it is the core's built-in freework): adopt it as its next revision, after *Who is affected*, or under another id; it never replaces yours silently |
| `adopted` | adopted earlier from this repository and nothing new upstream |
| `upstream-changed` | adopted earlier; upstream is at a newer revision: adopting makes your next revision |
| `skipped` | you skipped this revision |
| `unadoptable` | with the reason: a required template you skipped, one of yours of the same id that differs, a fragment of yours that differs, or one the publisher does not publish |

Adoption (`agdev core summon workflow-example <user> | --from <url> <id> --at <commit> [--kind fragment] [--as <id>]
[--revise <r>] [--text <file>] [--skip]`, `POST api/summon/style/workflow-example {op: adopt | prepare | skip}`;
on the page *Adopt as shown*, *Adapt…*, *Skip*) is one `putShared`: your revision 1 (or the next) with
`origin: [{kind: external, repository, commit, id, revision, adapted?, by, at}]` and none of the publisher's
origin. Its requirements come first in the same decision: a template through the node example adoption, a
fragment by this same adoption. A template you adopted earlier under another id is followed: the file says
`template: <your id>`. *Adapt…* (`prepare`) adopts the requirements and opens the shared editor on the file
(`#/shared/adopt`); nothing of the workflow itself is written until you save there. A skip is local
(`<area>/.local/workflow-example-skips.json`).

Where the store is the area or the built-in (an installation without a catalog), adoption writes
`<area>/workflows/`: a fresh installation that imports a style runs that owner's freework. A catalog without
a `freework` of its own has the core's built-in one too, so an imported freework is offered against it.

On `#/shared` such a row says *imported from <user> · upstream rN*. Afterwards it is yours: an upstream change
is a difference in the next preview, never applied by itself.

**From your own catalog as it is kept (double_layer_network p5).** `--whole` with `--from <git url>` (API:
`whole: true` on `api/summon/style` and both decisions) reads `workflows/`, `workflows/fragments/` and
`node-catalog.json` of a catalog its reader may read in full instead of its published examples; `requires` is
what each file names, at the revisions that commit holds. Everything else above is the same. It is how a
standalone installation takes the owner's workflows from another installation's catalog
([mycatalog.md](mycatalog.md#importing-from-your-own-catalog-double_layer_network-p5)).

## Proposals from braindumps (p5)

The summoner's review reads a braindump against the shared workflows and fragments as it does against the
node templates (`server/workflowProposals.ts`, beside `nodeProposals.ts`, with its rules). An expectation
about one step stays a node proposal; one about the order of work, what a kind of run starts or ends with,
or what every project should have is a workflow proposal. `agdev core catalog workflows propose <braindump path>
--base <commit> --version <n> --file <json>` records one item per shared workflow or fragment it concerns:

| Action | What it carries |
| --- | --- |
| `revise` | the whole new file (`text`) at the next revision |
| `create` | the whole new file, revision 1, a new id (a retired id is refused) |
| `link` | the passage is the present revision's origin as it is (a `braindump` entry) |
| `retire` | the passage says the flow is no longer wanted |
| `insufficient` | read; the text says too little |

or `none`. Each names the revision it read and quotes a passage that must be in the braindump at `--base`.
Readings are local (`<area>/.local/workflow-proposals.json`) because they quote the braindump; `agdev core catalog
workflows show <path>` prints the store, the definitions whose origin names the braindump and the last reading.

On the braindump's Catalog card, *Shared workflows* beside *Workflow nodes*: each open item with its diff,
*Who is affected* for a revision (`POST api/shared/<kind>/<id>/compare` with the proposed file), *Adopt*,
*Adapt…* (the shared editor on the proposal with its ground filled in; saving there records the item as
adopted), *Decline*. Adoption (`agdev core catalog workflows adopt <path> <n>`) is one catalog commit through
`putShared`: the file with the passage as a `braindump` entry of its origin; a `link` adds it and keeps the
revision (the file changes in its origin only, which nothing a run is given depends on). A changed braindump or revision
makes the item stale; an archived, removed or renamed braindump withdraws or follows its items. A child
refuses proposals and adoptions (its store is the parent's).

## Retiring (p5)

`agdev core workflow shared retire <id> [--kind fragment] --by <who> [--why <text>] [--dry-run]`, `POST
api/shared/<kind>/<id>/retire`, or *Retire* on the item's page: the file is removed and the id recorded in
`workflows/retired.json` (`ag.shared-retired.v1`), in one commit; a retired id is never reused (a `put` or a
`create` of it is refused). Refused while it is used, naming who: a project that refers to it, an
every-project workflow (every project has it), a shared workflow or project workflow that puts the fragment at
a position. Runs in progress keep their frozen definitions and are named.

## What runs did with them (p5)

`agdev core workflow shared usage [--since <date>] [--project <id>]` and `GET api/shared/usage[?since=&project=&fresh=1]`
(`server/sharedUsage.ts`) read the completed runs of every registered project (run copies included): the
definition each was given (`definition.workflows.*.shared`, `.fragments` with `with`/`replace`/`omit`) and the
graph in force at its end (after every adjustment; a node's `fragment` provenance says what came from a
fragment, also one put in by `agdev core run adjust --fragment`). They report:

- per shared workflow and fragment its runs, by project, and how each fragment was specialized;
- for `freework`, what took the placeholder's position: a fragment (which, how specialized), nodes built by
  hand (their chain), the placeholder left in place, or nothing after `workflow__talk`;
- **built by hand several times**: chains of 2–4 nodes without a fragment's provenance (labelled by template
  id, else by the node id normalized: `agent_review`, `agent-review-2` → `agent-review`) that recur in at
  least three runs of at least two projects and are not a fragment's whole sequence; a chain that is a part
  of a fragment is listed apart (*built by hand where the fragment exists*); a shorter chain inside a longer
  one seen as often is left out;
- **specialized the same way most of the time**: a fragment whose most common non-trivial specialization is
  in more than half of at least two uses;
- **never used**: fragments and on-reference workflows without a completed run in the reading;
- **order check refusals** (p3), by workflow: the CLI's *cannot start / complete: it follows … not completed
  yet* as the agents saw it, from the attempt logs of the period (default: the last 14 days; a refusal is not a
  run record).

On `#/shared`: a card *Candidates* at the top (each chain, its runs and projects, examples; *Open as a draft*
opens the shared editor on a new fragment made of it, its origin `{kind: runs, sequence, runs, projects}`) and a
section *In runs* on an item's page. A candidate comes from below: nothing is adopted from the reading by itself,
and what is saved from it stays marked *from runs* until a person takes it (the person's save in `#/shared` does). The reading is
kept ten minutes (`fresh=1` reads again).

## Agreed automation: `discuss-automation` (controllable_run p3 ex1)

`discuss-automation` (on-reference; parameter `evidence`: where the project's past cases are recorded)
settles with a requester whether one judgment of a project's work moves to a deterministic rule. Its
nodes: **evidence** (count the past cases from the stores, `evidence.md`), **discuss** (a talk: a
proposal with the six parts below, `agdev core run ask`), **record** (the agreement or the refusal), **hand
over** (a request to whoever implements it; the run does not wait). pj-warden is its first project.

**The agreement file** is `devdocs/automation/<id>.md` in the project's repository, one per agreed or
refused automation, outside the run folder: `record.repository` (which governs `devdocs/runs/<wf>/<run>/`
only) does not touch it, and it reaches the project with the run's integration. It holds:

1. the judgment that moves, and from whom to what;
2. the exact condition under which the rule acts, and what it leaves to the agent or the person;
3. the evidence at the time of agreement, with where it was read;
4. how each automatic action is visible afterwards (a recorded decision naming the rule and the agreement);
5. how it is switched off, and by whom;
6. when it is reviewed without anyone asking (a number of automatic actions that ended badly returns the
   judgment and reopens the discussion);

plus who agreed with the answer it rests on, and the state: `agreed`, `implemented`, `refused`, `revoked`.

**Fixed, not for a discussion to change:**

- An automation that removes or moves a judgment (who decides, who is asked, what is checked before
  acting) needs a person's agreement. An agent requester relays the question to its person; two agents do
  not settle it between themselves. Mechanical steps inside what the project was already entrusted with
  may be agreed by an agent requester.
- An agreement is not an implementation: nothing acts until the rule exists as a declared setting the
  agreement names. The pattern is `coordination.admit` ([coordination.md](coordination.md) *Admission by
  rule*): declared in configuration, each action a recorded decision `by: rule`, visible, removed by
  deleting the setting.
- The workflow's own runs keep a full record (the default `record.repository: all`, with a copy).

## Where a workflow comes from (workflow_oriented p3 ex2)

A workflow can be a first expression of a wish — *this is how I want such work to go* — of the same rank as a
braindump, not a second expression derived from one. So a shared workflow or fragment records **`origin`**, a list
of what it stands on, each entry one of:

| kind | fields | what it is |
| --- | --- | --- |
| `wish` | `by`, `said`, `quote?`, `review?`, `at?` | a person's own words. `said`: `<conversation>#<message>`, `<project>/<workflow>/<run>` (its request), or the words given at the save (then they are their own quote). `review`: the approved round that took it |
| `braindump` | `braindump`, `passage`, `note?` | a braindump passage that says how this work should go (the former `grounds` entry) |
| `runs` | `sequence?`, `runs?`, `projects?`, `note?` | found in what runs did: the usage reading's candidate |
| `agent` | `by`, `run?`, `note?` | proposed by an agent without being asked |
| `external` | `repository`, `commit`, `id`, `revision`, `adapted?`, `by?`, `at?` | imported with someone's style |

- **A person's own words are a full origin**, not a missing ground. A definition is **marked** only when it has no
  `wish`, no `braindump` and no `external`: *from runs, not yet taken by a person*, *an agent's proposal, not yet
  taken by a person*, or *its origin is not recorded*. `#/shared` shows the kinds as a chip (the mark in its
  place) and the item's *Origin* section; `agdev core workflow shared list|show|check` print them; the `serves` page's row
  carries the chip.
- **Checked at the put.** A `braindump` entry's passage must be in that braindump at the catalog's head: a put
  whose passage is not is refused (422 `shared-origin`), naming the nearest lines. A `wish`'s quote must be in the
  conversation message or the run's request it names, where this installation can read it (otherwise a note
  says it was not checked). `agdev core workflow shared check` reports both without writing.
- **Taking.** A person's approved review of a `make-workflow` draft, when that run's request was a person's,
  adds `{kind: wish, by: <the reviewer>, said: <the run>, review: review <round>}` to what is put; a person's
  save of a marked one from `#/shared` (or the `serves` page) adds `{kind: wish, by, said: "#/shared r<n>"}`.
  The approved draft's hash is checked before the entry is added; the commit message says it was taken.
- A braindump may still be an origin — where it says how this work should go. One that is about something else
  (the trial's theme, say) is not: name the person's words instead.
- Portable as before: a child sees the kinds, not the texts; the public form (`workflow-examples/`) carries none.

The stored files were rewritten once (`grounds` → `origin`, one catalog commit); a file with `grounds` is refused
with a pointer here.

## Written by the service (workflow_oriented p3 ex2)

What a make-workflow run writes after its approved review is written by the service on the published head, not
carried on the run's branch, so that no trial waits for a run's integration:

- **A reference in another project**: `agdev core workflow shared refer <id> --workspace <project> [--with <name>=<value>]…`
  (and `unrefer`) is the path-limited commit of that project's `project.yaml` on its published head that the
  project view's *Shared workflows* card makes (`PUT …/shared-references/<id>`). From an executing attempt it is
  accepted only from a `make-workflow` run whose latest decided review round is approved, presented that workflow
  (`agdev core review prepare … --draft <file>`, the round records the id the draft names) and named that project as
  where it is tried (`--trial <project>`); otherwise 403 `shared-refer-refused`. The commit names the run and the
  review. Outside an attempt (a person, the Omni Agent) nothing is asked.
- **A project's own new workflow**: `agdev core workflow apply --file <draft>` writes `devdocs/workflows/<id>.yaml` on the
  project's published head through the editor's draft-and-apply path (as the `serves` page's edit does), the file
  byte for byte the draft. From an attempt: only a `make-workflow` run's approved draft (by hash, as `put`), in the
  run's own project. The run's copy takes it by its next fetch.

## Making a workflow (workflow_oriented p1)

Making a workflow is itself a workflow every project has: the shared **`make-workflow`** (scope
`every-project`, the second after `freework`), requested as `<any project>/make-workflow`. Its nodes carry the
commands of each position (none of it is in a guide): **talk** (the desire, which projects, what past runs did:
`agdev core workflows`, `agdev core workflow shared usage`; a new one or a revision; its reach) → **draft** (the file in the run
folder, checked without writing: `agdev core validate` for a project's own, `agdev core workflow shared check --file <draft>`
for a shared one) → `handover` with *Present the draft* and *Review the draft* → **put** → **trial** (a delegate
node to the agreed project with a real small request) → **read the trial** → `confirm`.

**The reach is a property of the result**, not a kind of run: this project's own (`devdocs/workflows/<id>.yaml`
of the project the run is in, committed in the run's copy and published by integration), or a shared one of the
owner's catalog (on-reference or every-project), written with `agdev core workflow shared put` from whichever project
the run is in. Where it is not clear, the narrow one first; `promote` widens a project's own later, `copy`
takes a shared one as a project's own.

**`agdev core workflow shared check --file <draft>`** checks a draft against the store without writing anything and
without a referring project: the store's checks with it, who would be affected per project (`new`, `changed`,
`unchanged`, `gone`, `problem`), a project's own file of the same id (it wins), and for a fragment the
positions that hold it. It is the text the review shows; the browser's `#/shared` preview of a file was not
added (a rendered page of the draft, the graph, `serves` and this check is the presentation).

**Who may write the catalog from a run.** The catalog is written through the service's own credentials, so
any run's agent could `put`. A `put` or `retire` made from an executing attempt (`WFE_ATTEMPT` set) is accepted
only from a run of `make-workflow` whose latest human review round is **approved** (`server/sharedGuard.ts`);
otherwise it is refused (403, `shared-run-refused` from another workflow, `shared-review-pending` before the
approval), and the commit names the run and the review. Outside an attempt — the Omni Agent, a person at the
CLI or in the browser — nothing changes. An every-project workflow makes every agent a possible writer of
what every project runs; the person's review is what stands between.
