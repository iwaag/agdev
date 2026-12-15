# User node catalog (p7/ex1)

Whether an activity is its own workflow node or a part of another one is a
design choice, and people differ in what they expect to see. The **node
catalog** is where a person states that choice once: the activities they
recognize as distinct workflow steps, each as a reusable node **template**
over an existing node type. The catalog is a statement of the person's
expectations, plus the tools to act on them. It does not force an expansion of
the graph. A designer (a person in the editor or an agent planning a run) still
decides whether and where an activity becomes a node.

Origin: the RTS `improve-game/run-004` trial (2026-10-12). The person asked
for Web research before the implementation. The agent did one search,
summarized it in `plan.md` without a study node and kept no sources, and the
implementation report it pointed to did not contain the research. Asking for
research once in a request did not tell the agent that this person expects
research to be a visible step.

## Where it lives

| Information | Authority |
| --- | --- |
| The person's templates | **catalog provider** (bd-to-wfnode p1): `node-catalog.json` at the root of the owner's catalog repository (`<owner>/mycatalog` on Gitea, [mycatalog.md](mycatalog.md)), when `<area>/catalog.json` says `"nodes": "catalog"`. **Cluster provider** (bd-to-wfnode p2), on a child, when it says `"nodes": "cluster"`: the parent's `node-catalog.json`, read-only from the cluster catalog's clone (*A child reads the parent's templates*, below). **Area provider** otherwise: `<area>/node-catalog.json`, beside `registry.json` in the operating area |
| Why a template revision exists | its `grounds` in the same file: the braindump passages adopted for it (*Grounds*, below) |
| A proposal to create or change a template | `<area>/.local/node-proposals.json`, local and outside Git (*Proposals from braindumps*, below) |
| A workflow node made from a template | the workflow file, as an ordinary node with `template` provenance |
| What a run was given | `<run>/context/node-catalog.json`, frozen at creation, by hash in `run.json`, with the catalog commit it was read at |

An installation uses exactly one provider. Everything that reads or writes
templates goes through `server/nodeCatalog.ts`: the dashboard's **User nodes**,
`agdev core nodes`, `GET/POST/PUT/DELETE api/nodes`, the workflow editor's palette, run
creation, the delegation preview and adoption. The provider is read from
`catalog.json` on every operation, so a switch needs no restart.

- **Catalog provider.** Every change is one commit, authored by whoever made it,
  computed on Gitea's fresh head through the catalog's commit path (a push that
  loses a race is computed again on the new head). Template revisions and
  `expectRevision` work as before; the commit is the catalog's own identity of the
  whole set. An absent `node-catalog.json`, an unreachable Gitea or an unreadable
  file is `unavailable` (the existing path below). Nothing seeds it and the area
  file is not consulted: it never becomes a second writer. The file is not part of
  the catalog's published selection.
- **Cluster provider.** A child that follows the parent's adopted templates;
  read-only there (below).
- **Area provider.** For an installation that has not opted in (a child that does
  not follow the parent, a fresh installation without a catalog). The file is user data, outside every managed
  project workspace and outside the installed release, so a new release does not
  replace it.

Contents are portable preferences: names, descriptions, expectations and display
tokens. They never hold host facts, ports, credentials or repository names.
Machine-specific settings and private placement stay in their own files
(`present.json`, `gitea.json`, `guidance.json`, …). Grounds name braindumps and
quote them, so they stay in the private catalog and never reach a run snapshot,
a workflow file or a node.

### Moving an area's templates into the catalog

`agdev core nodes import --expect-generation <n> [--expect-head <catalog commit>] [--no-switch] --by <who>`
holds the area file's lock for the whole operation:

| The catalog's `node-catalog.json` | Result |
| --- | --- |
| absent, head as expected | one commit: the area's generation and records as they are (revisions, authors, times, retired ids), each template `origin: {kind: area-import}`, the catalog `imported: {generation, sha256, at, by}`. No braindump is attached: there is no evidence for any specific revision |
| present with the same records | nothing is written (a repeated or interrupted import converges) |
| present and different | refused (`diverged`): one side was edited; nothing is overwritten |

Then the file is fetched from Gitea again and compared with the area's records.
Only an equal readback switches `catalog.json` to `"nodes": "catalog"`
(`--no-switch` leaves it). The area file stays as it was, as the rollback point:
removing `"nodes"` returns the installation to it (edits made in the catalog
since then are not in it).

### A child reads the parent's templates (bd-to-wfnode p2)

Since general_workflow p3 the same setting also brings the parent's shared workflows and fragments,
read at the same commit as this file ([shared-workflows.md](shared-workflows.md), *A child reads the
parent's*).

A child installation whose `catalog.json` names the cluster's catalog
(`cluster: {url, branch, page?}`, [mycatalog.md](mycatalog.md#the-clusters-catalog-cluster_building-p1))
may say `"nodes": "cluster"`. It then reads `node-catalog.json` from the read-only
clone the cluster reader already keeps (`<area>/.local/catalog-cluster/`), with
the same lock, Git access and refresh interval (60 s; a run's snapshot and a
switch fetch first). A `nodes: cluster` without a configured cluster is
`unavailable`.

- **One commit.** The file is read at one resolved commit and validated as
  `ag.node-catalog.v1` before anything is exposed. The commit is the reading's
  `source: {kind: "cluster", repository: <Git URL>, branch, commit}`.
- **Portable records only.** What leaves the provider is the template content
  (id, revision, name, type, description, expectation, appearance, target,
  expectations, example, knowledge), `updated` and `by`, the generation and the
  retired ids with their revision, time and author. `grounds`, `origin`,
  `imported`, a retirement's grounds and `retiredBy` are the parent's own adoption
  history and quote private braindumps; they reach neither `api/nodes`, the
  editor, `agdev core nodes`, the brief, a log nor a snapshot. (The clone itself is the
  parent's repository; this boundary is about what the node provider delivers.)
  Host placement still uses the child's own environment (`workers.json`,
  `present.json`, …).
- **Read-only.** Create, update, delete, example, import and the adoption of
  proposals are refused (409 `cluster-nodes`) with a link to the parent's User
  nodes (`cluster.page` with `#/nodes`). Instantiating a template into a
  workflow or a run draft of the child stays a local workflow edit.
- **Refresh and failure.** The last commit at which the file validated is kept in
  `<area>/.local/catalog-cluster.node-catalog.json.state.json` with its URL and
  branch. When a fetch fails, that commit (same URL and branch) is served again
  with `refresh.stale: true`. Without one, or when the file is absent or invalid at
  a successfully fetched head, the reading is `unavailable`; the area file and the
  defaults are never used instead. The reading's `refresh` separates the commit
  used (`source.commit`, `validatedAt`) from the latest attempt
  (`attempt: {at, ok, head?, problem?}`). User nodes, the palette and
  `agdev core nodes list` show both.
- **Switching.** `agdev core nodes provider cluster --preview` reads the parent's file
  fresh and compares it by id, revision and content with the area file, and
  prints the area file's sha256. `agdev core nodes provider cluster --expect-area-sha256
  <h> --by <who>` switches only against a fresh read and that digest. The area
  file is kept as it was; `agdev core nodes provider area` goes back to it.
- **History.** A run created before the switch keeps its own snapshot. A node
  copied into a child's workflow keeps the expectation and revision it received;
  its origin is never derived by looking up today's parent template of that id
  (a node copied from another installation's repository before the switch is
  legacy provenance and is labelled so).

## `ag.node-catalog.v1`

```json
{
  "schema": "ag.node-catalog.v1",
  "generation": 7,
  "initialized": { "by": "workflow_editor p7/ex1", "at": "2026-10-12T10:00:00.000Z", "seeded": ["present", "cleanup"] },
  "templates": [
    {
      "id": "preliminary-research",
      "revision": 2,
      "name": "Preliminary research",
      "type": "study",
      "description": "Research how this kind of change is usually done before implementing it …",
      "expectation": "When I ask for research before work, I expect a study node before the work it informs.",
      "appearance": { "icon": "study", "color": "violet" },
      "updated": "2026-10-12T10:05:00.000Z",
      "by": "iwaag"
    }
  ],
  "deleted": [ { "id": "old-review", "revision": 3, "at": "2026-10-12T10:06:00.000Z", "by": "iwaag" } ]
}
```

| Field | Meaning |
| --- | --- |
| `id` | Stable identity (`^[a-z0-9][a-z0-9_.-]{0,63}$`). It never changes. An id that was deleted is not reused (`deleted`), so provenance in old workflows never points at a different template |
| `revision` | 1 at creation, +1 whenever the template's content (name, type, description, expectation, appearance) changes. A save that changes nothing keeps the revision |
| `name` | The card label of nodes made from it. Required |
| `type` | `study`, `do`, `talk`, (p10) `delegate` or (p17) `review`, the execution types |
| `target` | delegate templates only (p10): `{project?, workflow?, accepts?}`, copied into the node made from it; any of them may be left to the workflow's author ([delegation.md](delegation.md)) |
| `description` | For the agent **performing** the activity: what to do and what to record. Copied into the node's `description`. Required |
| `expectation` | For the agent or person **designing** the workflow: how the person expects this activity to appear. Required. It is not copied into the executed description |
| `appearance` | Optional p7 tokens (`icon`, `color`; contract.md, *Appearance*). In the catalog an unknown token is an error, not a warning, because the catalog is written only through validated operations |
| `updated`, `by` | When the content last changed and who declared the change |

Catalog fields: `generation` is +1 on every successful write. `initialized`
records the one-time initialization (below). `deleted` lists retired ids.

### Knowledge (improve_workflow p3)

`knowledge` is optional, in a node's form ([knowledge.md](knowledge.md) *On a node*), and is
copied into the node as expectations are. A template that names only a category lists what
exists when it is used; a template that selects a finding stays at that revision until
it is edited.

### Guide (workflow_oriented p2)

A template may have `guide`: a text (or one file the projects have) copied into the node it becomes,
given to the agent when that node starts (docs/contract.md *A node's guide*). What an agent must know
only at this activity goes there instead of into a guide every run of the project is given. The
browser's *User nodes* editor has a *Guide* field.

### Expectations and example status (improve_wfnode p1)

`expectations` (a list of `{key, strength?, note?}`) and `example: true` are optional
template content, validated like a node's, part of the revision and of a run's
snapshot. `expectations` says what the node's result should satisfy. The older singular
`expectation` says how the person expects the activity to appear in a workflow, for its
designer. The two are separate.

### Origin and grounds (bd-to-wfnode p1)

Two optional fields of a template in the catalog provider. Neither is content: they do
not change the revision, and they are not copied into a snapshot or a node.

- `origin`: `{kind: "area-import", generation, at, by}` for a template moved from an
  area's file, `{kind: "adoption", at, by}` for one created by adopting a proposal,
  `{kind: "external", at, by, repository, commit, template, upstreamRevision}` for one
  created by adopting another catalog's published example (bd-to-wfnode p3).
- `external` (bd-to-wfnode p3): one entry per adoption of a published example,
  `{repository, commit, path, template, upstreamRevision, revision, adapted, by, at,
  braindump?}`. `revision` is the local revision it made; `braindump` is a local
  braindump that motivated the import (`{id, commit}`). It is not a ground: the
  publisher's words are not the local owner's statement.
- `grounds`: one entry per adopted passage, `{braindump, commit, passage, revision, kind,
  proposal, proposer, adopter, at, run?, replaced?}`. `revision` is the template revision
  it was adopted for. `kind` is `revised` (the adoption changed the content), `linked`
  (the passage grounds the revision as it was) or `created`. A later adoption from the
  same braindump marks the earlier ground `replaced`; nothing is removed.

What grounds the **present** revision is the grounds adopted for it. A manual edit
(User nodes, `agdev core nodes update`) makes a new revision with none. It is shown as *edited
by hand after its adoption*, never as approved against the old passage. A deleted
template keeps its grounds in `deleted`.

### Policy (use_braindump_more p3)

`policy` is optional: the owner's own instruction on how the templates are used, for whoever
designs or performs a workflow. It says, for example, when a matching template must become a
node, how work that was missed is recorded afterwards, and when a placeholder is resolved.

```json
"policy": { "revision": 1, "text": "…", "updated": "…", "by": "…",
            "grounds": [ { "braindump": "<path>", "commit": "<its commit>", "passage": "…", "revision": 1, "by": "…", "at": "…" } ] }
```

- **Its own revision.** It goes +1 when the text changes (`agdev core nodes policy set --file <f>
  --expect-revision <n>`, 0 when there is none; a stale revision is refused). The same text
  changes nothing.
- **Grounds.** A ground is the braindump passage the text was written from, at the braindump's
  commit, which must be its present revision. The passage must be in it. Grounds stay in the
  catalog, like a template's. The author's text stays the braindump; the policy is the
  operational wording, traced back to it.
- **Who receives it.** The same version reaches every reader of the templates:
  - A run's snapshot carries `policy` (revision, text, updated, by). The brief gives it in
    place of the general meaning (*Delivered*, below). `agdev core run nodes` shows it too.
  - An authoring session gets it as the context source `system/node-policy` (authoring
    only: a run has its frozen copy).
  - A child that reads the parent's templates gets it without grounds.
  - `GET api/nodes` and `agdev core nodes policy` show it.
- **History.** A snapshot taken before the policy existed has none, and its brief keeps the
  general meaning. A later revision affects new runs only.

### Tags (use_braindump_more p4)

`tags` is optional: the owner's adopted wording of the tags a node can carry (its expectation
keys, docs/contract.md *Expectations*). Each key has its own revision, like the policy.

```json
"tags": [ { "key": "conditional", "revision": 1, "label": "Conditional", "about": "control",
            "meaning": "<when to use it>", "updated": "…", "by": "…",
            "grounds": [ { "braindump": "<path>", "commit": "…", "passage": "…", "revision": 1,
                           "by": "…", "at": "…", "proposal": "<reading>.<n>", "proposer": "…", "adopter": "…" } ] } ]
```

- **Defaults.** A key with no entry has WFE's default wording, revision 0. The six documented keys
  and `conditional` always exist and keep their kind (`about`).
- **Behavior stays in WFE.** For a control key (`conditional`) the adopted wording says when to use
  it. WFE's execution contract (check the condition, `Skipped:` outcome, dependants proceed) is
  appended after it and cannot be replaced. A key the owner adds is `descriptive` (or `use`,
  `audience`, `delivery`): it carries its meaning and note and nothing executes it. It is never
  `control`.
- **Writing.** `agdev core nodes tags set <key> --expect-revision <n> --meaning …` edits by hand (0 for a key
  with no entry; a stale revision is refused). Adoption from a braindump (`agdev core catalog nodes`) does
  the same change with its ground. `agdev core nodes tags` lists the effective vocabulary.
- **Who receives it.** It is pinned with the policy. A run's snapshot carries `vocabulary`: every key
  with its effective meaning and revision. The run's compilation, adjustments, `record-done` and
  resumed attempts use it, also after the parent adopts another revision. The compiled graph
  (`ag.wfe-compile.v9`) freezes the meanings of the keys it uses, with their revision. An authoring
  session gets the vocabulary in `system/node-policy`. A child gets `tags` without grounds. The
  editor's tag picker reads the live catalog's vocabulary.
- **History.** A snapshot without `vocabulary` reads as WFE's default wording. A v7 or v8 graph keeps
  the meanings it froze.

### Type-specific fields

A template has no type-specific fields. When a node is made from a template,
its type-specific fields come from the target workflow:

- `repositories`: chosen at instantiation from the target workflow's
  declared binding keys. An unknown key is refused (`template-binding`).
  Instantiation never declares a binding, so it never grants access.
- `workflow`, `project`, `accepts` (a delegate's target): only what a delegate template's own `target` states (p10).
- `confirms: result`: never set. A workflow has one result confirmation,
  and the designer marks it on the node.

## Reading and writing

The browser (HTTP), the CLI (`agdev core nodes`) and run creation all call the same
operations (`server/nodeCatalog.ts`), with the same validation.

| State of the file | Read result | Writes |
| --- | --- | --- |
| absent | area provider: initialized first (below), then `ok`. Catalog provider: `unavailable`, never seeded | — |
| valid `ag.node-catalog.v1` | `ok` with the templates (an empty list is `ok` with none) | allowed |
| unreadable, malformed JSON, another schema, invalid content | `unavailable` with the problem | refused; the file is never replaced by defaults |

- **Writes** read the file, check it, apply one change, validate the result
  and replace the file atomically (temporary file, rename), all under a
  cross-process lock (`server/lock.ts`). In the catalog provider the same
  steps run on Gitea's fresh head and end in one commit.
- **Stale edits.** An update or a deletion names the revision it was based on
  (`expectRevision`) and is refused (`template-stale`) when the template has
  moved on. A creation is refused when the id exists or was deleted
  (`template-exists`, `template-retired`).
- **Initialization.** The first operation that finds no file creates it
  exclusively (it never overwrites a file that appeared meanwhile). It holds
  the two p7 palette presets as templates, `present` (*Present*: `do`,
  `present`/`teal`) and `cleanup` (*Clean up*: `do`, `cleanup`/`slate`), with
  their existing descriptions and an expectation each. It records
  `initialized`. Since the file then exists, a later release never seeds
  again, so deleting or editing these templates sticks. The palette has no
  built-in presets any more: they are catalog entries.
- **Examples.** A *Preliminary research* example and (p17) a *Human
  review* example (`human-review`, type `review`, [reviews.md](reviews.md))
  are offered (UI: "Add example", CLI: `agdev core nodes example`), never added by
  itself. Choosing it
  creates an ordinary template that the person edits. No preference is
  declared on the person's behalf.

## Instantiation

`instantiate(workflow, template, options)` (`shared/nodeCatalog.ts`) is a pure
function. The browser applies it to its draft, and the CLI and HTTP route
apply it to a saved file or to a draft of a run revision. It produces an
ordinary node:

```yaml
nodes:
  research:
    type: study
    name: Preliminary research
    description: |
      Research how this kind of change is usually done …
    repositories: [rts]
    appearance: {icon: study, color: violet}
    template:
      id: preliminary-research
      revision: 2
      expectation: |
        When I ask for research before work, I expect a study node …
```

- **Node id.** By default it is the template id, made unique in the workflow
  (`research`, `research-2`, …). An explicit id that is taken is refused.
- **Copied content.** Type, name, description, appearance, expectations, knowledge and
  example status are copied ([contract.md](contract.md) *Expectations*, *Examples*).
  Group membership is not: a template owns no workflow's group ids, and a node joins
  a list through that workflow's `groups`.
  The node is then edited like any other. Editing it never touches the
  catalog, and editing the catalog never touches the node.
- **Provenance** (`template`: `id`, `revision`, and the `expectation` at
  that revision) records where the node came from. The expectation is kept
  so that the node can still be explained after the template changes or is
  deleted. Provenance is not executable meaning.
- **Placement** (optional): `after` and `before` node ids add edges, so a
  node can be inserted between two others (`--after _ --before implement`).
  Without them the node is unconnected, as the palette's other additions are.
- YAML round trip, node copy and run snapshots keep `template` as written.
  A hand-written `template` with the wrong shape is a shape problem. An
  unknown `template.id` is not an error: the catalog is a source of copies,
  not a dependency.

### Digests, approvals, adjustments

| Part of a node | Definition digest, plan, adjustment |
| --- | --- |
| `type`, `name`, `description`, `repositories` (copied or edited) | semantic, as before: a change makes definition approval stale and is an executable change in an adjustment |
| `appearance` | display only (p7) |
| `template` (provenance) | outside both digests and the compiled graph. A change of provenance alone leaves approval as it was and is not an adjustment (`adjust-nothing`). The provenance of started work cannot be rewritten in an adjustment (`adjust-started`) |

The compiler is unchanged (`ag.wfe-compile.v2`): a node made from a template
compiles exactly as a node written by hand with the same type and edges.

## A run's catalog snapshot

**At creation** every entrance (`agdev core request`, the dashboard and Project
Editor request, a conversation, a submission, a delegation, `agdev core run create`) reads the operating area's
catalog through the shared read and freezes it:

| Catalog | `run.json` `context.catalog` | File |
| --- | --- | --- |
| `ok`, templates | `{state: "supplied", file: "context/node-catalog.json", sha256, generation, templates: <n>, commit?, repository?}` (`commit`: the catalog commit it was read at, catalog provider; cluster provider also `provider: "cluster"`, `branch`, and `stale: true` when the parent could not be reached and its last validated commit was used) | the snapshot |
| `ok`, empty | the same with `templates: 0` | an explicit empty snapshot |
| `unavailable` | `{state: "unavailable", problem}` | none |

The snapshot file (`ag.node-catalog-snapshot.v1`) holds `generation`, the
time it was taken, `source` (`{kind: "catalog", repository, commit}` when read
from the catalog repository, `{kind: "cluster", repository, branch, commit}` from the parent's) and the templates (id, revision, name, type, description,
expectation, appearance). `initialized` and `deleted` are not part of it.
Reading a run checks the file against its `sha256`, like the definition
bundle. A missing or changed snapshot makes the record unusable (`bundle`)
and is never re-read from the live catalog.

An unavailable catalog does not refuse the run: the work the person asked for
goes on. The record, the run view, `agdev core run show` and the agent's brief all
say that the person's expectations could not be read and why.

**Attempts.** Every attempt, first or resumed, is given the run's snapshot
and never the live catalog. `attempt.begin`'s `settings` records it
(`catalog: {sha256, templates}` or `{state: "unavailable"}`), beside the
contract and guides it already records by hash. A catalog edit after creation
affects new runs only.

**Delivered.** The brief (`server/exec.ts`) states the meaning once:

> The person recognizes these activities as distinct steps. When one is
> relevant to this request, perform it as a node of its own as far as
> possible (a node the workflow has, or one you add first), not inside
> another node such as a talk. It is not an absolute rule: where that work
> fits no node of its own, do it the way that serves the request. Where the
> nodes go is your design, from the request and the current workflow.

"As far as possible" is workflow_editor fix3: the earlier "they generally
expect … choose whether and where" read as optional, and every
gimmickimg/freework run (001–004) did all its work inside the one talk,
`present` included. A hard rule would close off the cases a node does not
fit, so the wording asks for the most, not for always.

When the snapshot carries the owner's policy (*Policy*, above), the brief gives
the policy instead of that sentence, headed with its revision and author. The
owner's own words decide how strictly the templates are used.

It then lists each template's id, name, type and expectation, and names the
tools. Their usage lives in their help:

- `agdev core run nodes <run> [--show <id>]`: the run's snapshot, with each
  template's full description.
- `agdev core nodes instantiate <template> --run <run> --file <draft>`: a node from
  the snapshot into a draft of the run's definition, which `agdev core run adjust`
  then applies (adjustments.md).
- `agdev core run help adjust`: the adjustment overview.

**Runs created before p7/ex1** have no `context.catalog`. They are shown as
"no catalog was supplied" and are not converted. No completed run is changed
to claim that it received a catalog.

## Proposals from braindumps (bd-to-wfnode p1)

A braindump of the owner's catalog can create or change a template. The owner writes it once.
The summoner's review reads it against the templates. The owner adopts or declines what the
review proposes, on the braindump's card ([mycatalog.md](mycatalog.md) *Workflow node templates*).

**The reading** (`agdev core catalog nodes propose <path> --base <braindump commit> --version <n>`,
`server/nodeProposals.ts`). There is one item per template the braindump concerns:

| Action | Meaning | Carries |
| --- | --- | --- |
| `revise` | the passage changes what the template expects or does | the fields that change, merged into the whole new content |
| `create` | the passage names an activity no template has | a whole new template (an id never used or retired) |
| `link` | the passage grounds the present revision as it is | — |
| `retire` | the passage says the activity is no longer a step of its own | — |
| `insufficient` | read against the text, which does not say enough | the reason (recorded, nothing to adopt) |

Or `{"none": "…"}`: the braindump concerns no workflow step, as an idea about a project
usually does. Each item names the template revision it read and quotes the passage, which must
be in the braindump at `--base`. The reading is refused when the braindump or the reading
version moved. A new reading supersedes the open items of the previous one.

Readings are local (`<area>/.local/node-proposals.json`, `ag.wfe-node-proposals.v1`), never in
Git, because they quote the braindump.

**Adoption** (the card's *Adopt*, `agdev core catalog nodes adopt <path> <n>`) is one change of the
catalog, authored by the adopter:

- **The definition and its grounds together.** A revise makes the next revision with the new
  content and a `revised` ground. A link adds a `linked` ground to the present revision. A create
  makes revision 1 with `origin: adoption` and a `created` ground. A retire moves the template to
  `deleted` with its grounds.
- **Earlier grounds.** Those from the same braindump are marked `replaced`.
- **Stale items are refused.** An item is stale when the braindump's revision or the template's
  revision is not the one it was proposed against (or, for a create, the id was taken). It is shown
  and refused, and the next review reads it again.
- **Applied once.** A repeated adoption returns the first one: under the readings' lock, and a ground
  already carrying the item's key `<reading>.<n>` counts as the adoption that happened.

*Decline* changes nothing in the catalog.

**Later changes of the source.**
- **An edit** keeps every adopted revision and its grounds. A ground whose commit is not the
  braindump's present one is shown as *for review* (the card's chip, `agdev core catalog nodes show`), and
  the next review links it again, revises it, or proposes a retirement through the same path.
- **A rename** moves the readings and the grounds to the new path (one catalog commit).
- **An archive or a removal** withdraws the open items. Its grounds show it as gone, for review.

**Privacy.** Passages and template texts reach only the proposal and the catalog. The summoner's
run files hold the reading id and the actions and template ids. A run snapshot and a node carry
only the template content.

## Examples from another catalog (bd-to-wfnode p3)

A catalog's owner can publish chosen templates as examples: `node-examples/<id>.json`
(`ag.node-example.v1`: `template`, `revision`, `content`, `cited?`) in their public
catalog, derived from this file by the publication tool (agdev
docs/external-publication.md, *A catalog's node templates are published as derived
examples*). Nothing else of this file is ever published.

Another installation imports them with the development style (`agdev core summon style`,
the Catalog page's *Import a development style*; [mycatalog.md](mycatalog.md#importing-a-development-style)).
The catalog's main is fetched once and every file is read at that commit. Each example
is validated (its path names its template, the content passes the same checks as a
template) and shown against the local catalog:

| State | Meaning |
| --- | --- |
| `new` | no local template has the id |
| `same` | the local template of that id says the same |
| `collision` | a local template of that id says something else: revise it with the example (`--revise <its revision>`, the next revision) or adopt under another id (`--as`) |
| `retired` | the id was retired here and is not reused: adopt under another id |
| `adopted` | an earlier adoption from this repository made a local template of it; upstream has nothing new |
| `upstream-changed` | upstream moved on since that adoption: the difference from the local revision, and the revision adopting it would make |
| `skipped` | skipped by a person for this upstream revision (`<area>/.local/node-example-skips.json`, no commit) |

A delegate target or knowledge reference is listed as needing a local choice.

**Adopting** is `agdev core summon example <user> | --from <url> <template> --at <commit>
[--as <id>] [--revise <r>] [--wording <file>] [--braindump <path>] --author <who>`,
or *Adopt as shown*, *Adapt…*, *Skip* on the Catalog page (`POST
api/summon/style/example`). It re-reads the file at the given commit and writes one
catalog commit by the adopter. That commit records `origin` (new template) and an
`external` entry. Content equal to the latest adoption from the same example is
already adopted: nothing is written. The revision check refuses a stale preview.

**Ownership.** From then on the template is the recipient's. Their own edits, a later
upstream revision and an upstream retirement change nothing here. The next preview
shows the difference and names the upstream revision and the local revision it would
change. A child that follows its parent's templates (`"nodes": "cluster"`) adopts on
the parent.

## Original-request adjustments

A run's initial request can authorize future-work changes it already asks
for, such as "research before implementing". The adjustment source is
`{kind: "request"}`, bound to the run's input (adjustments.md, *Who
authorizes it*). This states why the change was made. It is not the person's
approval of a particular graph. Plan agreement stays a separate record, and a
material change of scope still needs `agreement`.

## Interfaces

| Operation | CLI | HTTP | Browser |
| --- | --- | --- | --- |
| List, show | `agdev core nodes list`, `agdev core nodes show <id>` | `GET /api/nodes` | dashboard → User nodes |
| Create | `agdev core nodes create <id> --name … --type … --description … --expectation … [--icon --color]` | `POST /api/nodes` | User nodes → New |
| Update | `agdev core nodes update <id> --expect-revision <n> [fields]` | `PUT /api/nodes/<id>` | User nodes → Edit |
| Delete | `agdev core nodes delete <id> --expect-revision <n>` | `DELETE /api/nodes/<id>?revision=<n>` | User nodes → Delete |
| Add the example | `agdev core nodes example preliminary-research` | `POST /api/nodes/examples/<id>` | User nodes → Add example |
| Instantiate into a workflow | `agdev core nodes instantiate <template> --workflow <id> [--id] [--bind <key>]… [--after <n>]… [--before <n>]…` | `POST /api/workspaces/<ws>/workflows/<file>/instantiate` | workflow editor → Add node |
| Instantiate into a draft file | `agdev core nodes instantiate <template> --file <path> [--run <run>] …` | — | — |
| A run's snapshot | `agdev core run nodes <run> [--show <id>]` | `GET runs/<wf>/<run>` (`catalog`) | run view → Node catalog |
| Import an area's file into the catalog | `agdev core nodes import --expect-generation <n> [--expect-head <c>] [--no-switch]` | — | — |
| A child: follow the parent's templates, or not | `agdev core nodes provider [cluster\|area] [--preview] [--expect-area-sha256 <h>]` | `GET /api/nodes` (`source`, `refresh`) | User nodes (read-only, links to the parent) |
| A braindump's node reading, grounds | `agdev core catalog nodes show [<path>]` | `GET api/catalog/nodes?path=<path>` | Catalog → braindump card → Workflow nodes |
| Propose (the review) | `agdev core catalog nodes propose <path> --file … --base … --version …` | `POST api/catalog/nodes/propose` | — |
| Adopt, decline | `agdev core catalog nodes adopt \| decline <path> <n>` | `POST api/catalog/nodes/decide` | Workflow nodes → Adopt / Decline |
