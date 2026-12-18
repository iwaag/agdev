# External publication

External publication makes an edited, selected **public** derivative of a project's internal
repositories, for example on GitHub. It is not the workflow publication of runs to Gitea and not
a mirror: the internal (Gitea) repositories stay the development authority, the public
repositories have their own histories, and every transfer between them is explicit and reviewed.

Tool: `install/agdev-external-publish` (Python 3.11+ standard library), installed with each
activation as `<installation>/config/install/agdev-external-publish`. `--help` lists the commands.

## What stays local, what is published

Five principles. Every publication tool and agent guide of agdev refers to this section and does
not restate it.

1. **The local repository is the authority; a public repository is a derivative.** This holds
   for the catalog as for a project. The installation acts on its Gitea catalog only. A public
   catalog, the owner's own included, is a reference: reading it adopts nothing, and a local rule
   may say the opposite of what a public one says.
2. **Private unless decided.** What no decision covers stays local. Widening what is public is
   decided by the owner, or by Omni on the concrete change; narrowing needs no decision.
3. **One chain of grounds.** A braindump states a policy; a rule adopts a sentence of it; a
   contract selects files; a journal records what was published. Each link names the one before
   it. These are the only three places that carry disclosure (tags with their rules, the
   catalog's `rules.yaml`, one contract per repository); there is no fourth store and no per-file
   attribute.
4. **Nothing is more public than what it names.** A rule, a review, a run record or a comment
   that names or quotes something private is private in that place. The public `rules.yaml` of a
   catalog is therefore derived (*The owner's words*, below), and a name of a private project in
   any candidate stops it unless the contract records why the name is needed.
5. **Agents propose, the owner or Omni decides.** The owner is not asked per item: an agent reads
   the stated policy and proposes; the answer is given on the proposal as a whole. An agent never
   widens what is public on its own reading.

## Where things live

| What | Where | Versioned with |
| --- | --- | --- |
| Contract (what each public file is made from, destination, licence, forbidden strings, reviewed exceptions, submodules) | `<repository>/publication/github.toml` | the owning internal repository |
| Overlay (public-only text: README, NOTICE, licences, examples) | `<repository>/publication/overlay/` | the owning internal repository |
| Public checkout | `<workspace>/published/` (one repository) or `<workspace>/published/<name>/` (each repository of a graph) | the public repository |
| Journal (source/public pairs, staged work, conflicts, operations) | `<workspace>/.agdev/publication/github.json` | not versioned (internal) |
| Admitted workspace inputs, kept by sha256 | `<workspace>/.agdev/publication/inputs/` | not versioned |

Editorial decisions live in the contract and overlay, never only in a public checkout. Host
names, editorial rules and project settings stay in the project's contract; the tool has none.
`local_secrets` names workspace KEY=VALUE files whose values must not occur in a candidate; a
finding names the key, never the value.

## The contract (schema `agdev.publication.v1`)

```toml
schema = "agdev.publication.v1"            # forge.publication.v1 (P2) is still read at old revisions
destination = "https://github.com/<owner>/<repo>.git"
branch = "main"
visibility = "public"
license = "CC0-1.0"
because = "rule:project-example-publish"   # the project's own ground (improve_publish p2)
local_secrets = ["forge.env"]              # optional
forbidden = ["internal-host", "/Users/"]   # literal, case-insensitive

[[allow]]                                  # a reviewed exception: file glob + finding label + reason
file = "NOTICE.md"
found = "internal-host"
why = "…"

[[allow]]                                  # the name of a project kept private, where the text needs it
file = "docs/packs.md"
found = "private:example"
why = "the name of a pack made for it; nothing else of the project"

[[tree]]                                   # a directory: every file under it, minus exclusions
public = ""                                # where it goes in the public tree ("" = the root)
from = "source:core"                       # source:<dir> | overlay:<dir>; "source:" = the whole repository
exclude = ["**/*.local.*"]                 # globs relative to `from`; a glob matching a directory drops it
because = "project"                        # why it is public (every source: or workspace: selection)

[[file]]                                   # one per public path; decides a path a [[tree]] also selects
public = "docs/route.md"
from = "overlay:docs/route.md"             # source:<path> | overlay:<path> | workspace:<path> (+ sha256 = "…")
[[file.edit]]                              # literal replacement; must occur `count` times (default 1)
old = "…"
new = "…"

[[submodule]]                              # published with this repository, dependencies first
path = "wedo/wedo-sfx"
contract = "publication/github.toml"       # the child's contract, inside the child repository

[[exclude]]                                # a submodule deliberately left out of the public tree
path = "private/thing"
why = "…"

[[run]]                                    # a run record (improve_publish p2)
id = "freework/run-018"
files = ["request.md", "report.md"]        # the default; other text files of the run folder may be named
because = "rule:runs-suggest-publish"

[[local]]                                  # a source path kept local by a decision
path = "devdocs/runs/freework/run-012"
because = "answer:publisher/publish/run-031"

[[node]]                                   # a catalog's node template as a public example (bd-to-wfnode p3)
id = "prestudy"
revision = 2                               # the template revision whose public text was reviewed
because = "owner:iwaag"
include = []                               # optional: "target", "knowledge" (left out otherwise)
[node.wording]                             # optional: reviewed public wording for that revision
description = "…"                          # name, description, expectation or expectations

[[workflow]]                               # a catalog's shared workflow as a public example (general_workflow p5)
id = "freework"                            # [[fragment]] the same, for workflows/fragments/<id>.yaml
revision = 3                               # the revision whose public text was reviewed
because = "owner:iwaag"
[workflow.wording]                         # optional: reviewed public wording for that revision
"nodes.talk.description" = "…"             # name, intent, nodes.<id>.name|description|note,
                                           # parameters.<name>.description|default

[runs]
judged = "<source commit>"                 # how far the publisher judged the runs
```

**Grounds.** Every selection from the source names why it is public: `because` at the top (the
project's own ground) and on each `[[tree]]` and `[[file]]` whose `from` is `source:` or
`workspace:`, each `[[submodule]]`, `[[run]]` and `[[local]]`. A ground is `rule:<id>` (a rule of the
installation's catalog), `answer:<project>/<workflow>/<run>` (the owner's or Omni's answer recorded
in that run), `answer:before-improve_publish` (decided before grounds were recorded), `project`
(part of what the project is public for: code, documents, the workflows a reader can request) or
`owner:<name>` (the owner's own act, as the catalog's *Add to the public list*). Overlay entries
need none. A missing or malformed one refuses `build` and `stage` (code `contract`; `plan` lists it
as `not_grounded`); a `rule:<id>` that
is no longer in the catalog is listed as `grounds_stale` and stops nothing (retiring a rule does
not withdraw what is public).

**Run records.** A run is public only by its own `[[run]]`: its `files` at
`devdocs/runs/<id>/<file>`, by default `request.md` and `report.md` (the intent and the result). A
`[[tree]]` never copies anything below `devdocs/runs/`; a `[[file]]` there is refused (code
`contract`). `run.json`, `original-input.md`, `context/` and `definition/` are never public,
whatever the contract says. A run's media is published as the project's own asset or example. A
`[[run]]` needs an adopted `runs` rule `suggest-publish` that applies to the project, and a `runs`
rule `never-publish` refuses it (code `rule`); a selection below `devdocs/episodes/` needs an
`episodes` rule in the same way; a `workflows` rule `never-publish` refuses a selection below
`devdocs/workflows/` (`core/docs/mycatalog.md`, *Rules on run records*). A `[[local]]`
path is left out of every `[[tree]]`, and a `[[file]]` or `[[run]]` at or below it is refused.
`agdev-external-publish runs` (or `agdev core catalog disclosure runs <project>`) lists the runs not yet
judged: the criterion, the files each run changed outside its folder (the commits whose message
names it), the sizes of its request and report and the private ids in them. A run folder unchanged
since `[runs] judged`, with neither a `[[run]]` nor a `[[local]]`, is not listed again, until a
`runs` rule is adopted after that commit.

A `[[tree]]` selects a whole directory at the pinned revision. It never copies gitlinks (submodules are
`[[submodule]]`s), `.gitmodules`, symbolic links, or the source's own `publication/` folder. Two trees
selecting one public path stop the build; a `[[file]]` for a path a tree selects replaces the tree's copy,
which is how a file inside a tree gets edits (for example dropping a workflow's `node:` pin). A tree that
selects nothing stops the build. The forbidden and secret searches cover every selected file, and every
selected file is still read before publication: a new file under a selected directory becomes public
with the next update, so read the delta.

Everything is read at one pinned revision (`git cat-file`), never from a work tree. A child's
input commit is the parent's **gitlink** at that revision; its relative `.gitmodules` URL is
resolved against the parent's internal remote; its own contract is read at that commit.

## Repository graph

- **Identity** of a repository = the path of its internal URL (`owner/name`), host-independent.
- **Traversal** is recursive: a declared submodule is prepared before its parent. The public
  `.gitmodules` is generated with each child's public destination, and the public gitlink is the
  child's *public* commit for that source commit, never a locally checked-out HEAD. A child published
  under the same host and owner as its parent gets `../<name>.git`: Git and `agdev core summon` resolve it
  beside wherever the parent came from, and summon accepts only that form. A repository first
  published with absolute URLs keeps them publicly until that line is edited there (an update
  applies only the change between two candidates, and both now say `../<name>.git`).
- **Mapping** (journal, per repository): each publication records `source_rev`, `candidate_tree`
  (what the contract assembled), `public_commit` and `public_tree` (what was committed, which can
  differ once public edits were preserved), `public_base`, `gitlinks` (path, repository, child
  source revision, child public commit) and `status`. An internal-only change whose candidate
  equals the last published one is recorded as a pair that reuses that public commit.
- **Stopped before any write:** a submodule neither declared nor excluded; a declared one missing
  at the revision; a pinned commit not available locally or from the internal remote; a cycle;
  two repositories with one destination; a contract destination that differs from the journal's;
  a public file path colliding with a submodule path; a selected `.gitmodules`; and — **not
  supported** — one repository needed at two different revisions in one graph (the same revision
  at two paths is deduplicated).

## Operations

| Command | Effect |
| --- | --- |
| `plan [--rev R]` | the graph: identities, pins, destinations, checkouts, last pairs, problems |
| `build [--rev R] --out DIR` | every candidate in `DIR/<name>/` with its tree id, search findings, grounds and its **scope change** |
| `runs [--rev R]` | the project's run records not yet judged (above, *Run records*) |
| `stage [--rev R] --message M [--owner O] [--scope-answer RUN#Q]` | refused (code `scope`) when the candidate widens what is public and no answer is named; with an answer, the decision is resolved and verified first (below, *One bound choice*); then, per repository, dependencies first: a first publication is a root commit; an update rebuilds the last published candidate, and applies the change from it to the new candidate onto the public head (fetched first). Refuses a checkout whose head is neither the remote nor the staged candidate |
| `verify [--rev R] --owner O --scope-answer RUN#Q` | read only: `stage`'s checks, the decision's included, with nothing written (fixes/stall p3) |
| `resolve --repo ID --note …` / `abort --repo ID` | after a conflict: accept the resolved checkout (re-searched as the actual candidate) or drop it |
| `push [--stop-before ID]` | dependencies first; each push only after every gitlink's child commit is on its public branch; the remote is read before (already there → recorded as published, nothing pushed) and after (decides the outcome) |
| `facts [--rev R] [--runs]` | read only: per repository what is public (the journal's last publication and its scope), every selection with its state (public, selected and not published yet, widening), each `[[local]]` with a known public commit that held it, the staged and conflicted work, the holds, and for a catalog each rule's public form; `--runs` adds `runs` |
| `hold add --path P --request R [--repo ID] --by A [--note N]` / `withdraw --request R` / `list` | the owner's request to keep `P` local from now on (below, *Seeing and changing it from the Catalog page*) |
| `status` | the journal |
| `convert-journal` | P2 forge journal → this schema, keeping `github.forge-v1.json` |

Pushes are ordinary branch pushes (`<commit>:refs/heads/<branch>`): no force, no mirror, no tags.
Pushes of several repositories are not atomic: a failed parent leaves an already published child in
place (it is a valid public commit), and `push` resumes from the journal. One lock file serialises
operations on a workspace.

**Ownership of a whole publication.** The lock covers one command. `stage --owner <O>` (a workflow run,
e.g. `publisher/publish/run-003`) records who the staging belongs to; `push`, `resolve` and `abort` then
need the same `--owner`; `push --operation <stage id>` refuses when the staging the caller assessed was
replaced; staging over another owner's unfinished staging (staged, partial, conflict) is refused unless
`--take-over <reason>`, which supersedes it and is recorded (`took_over`). Before each push the tool also
checks that the remote is still the recorded public base and the checkout is the staged commit.
Stagings without an owner (by hand) behave as before.

**The scope and its one answer (improve_publish p2).** Each publication records in the journal its
selections (`scope`: each `[[tree]]`, `[[file]]`, `[[submodule]]`, `[[run]]` with its ground) and
the answer each was published under. A selection of a new candidate that no answered selection
covers is a **scope change**: a new `[[file]]` outside every answered tree, a `[[tree]]` with an
`exclude` removed, a new `[[run]]` or a file added to one, a new submodule. `build` prints it per
repository, grouped as run records, workflows and the rest, each with its ground and the files it
adds. `stage` refuses it (code `scope`) unless `--scope-answer <project>/<workflow>/<run>#<question>`
names the answered question that covers exactly that list; the answer is recorded on each item.
New files under an answered `[[tree]]` are not a scope change (read the delta, as always), and
narrowing (an entry removed, a `[[local]]` added) never is. A first publication is a scope change as
a whole; a contract whose `because` is an adopted `project … publish` rule has the repository
answered by it, not its run records. A journal from before this records nothing: its last published
contract counts as answered (`answer:before-improve_publish`).

**One bound choice (fixes/stall p3).** `build` prints the scope change as one `scope_proposal`: stable item keys
(`<repository> <selection>`), the short `version` (SHA-256 of Python `json.dumps(sort_keys=True)` over the
repositories' id, candidate tree and source revision and the items' key, repository, selection, group, added files
and ground), and since P3 the `target` and root revision, each repository's destination, place in the graph
(`edges`), baseline (the answered basis, the last published revision and tree), `[[local]]` exclusions and
gitlinks, each item's selection `detail`, and the `digest`: `sha256:` over the whole proposal without `digest` in
one canonical encoding (sorted keys, no whitespace, UTF-8, no ASCII escaping), shared with WFE's `canonicalJson`.

- **Asked once, bound.** The publisher asks with `agdev core run ask … --scope-proposal scope-proposal.json`. WFE
  recomputes the version and digest, checks unique keys and a target, writes an immutable copy
  `scope-proposal.<digest16>.json` in the run folder, and records the binding on the question (version, digest,
  target, keys, the asking event). One bound question is open per run: a revised proposal withdraws the displaced
  question first. A question asked before P3 cannot be settled (`scope-binding-legacy`): it is asked again.
- **One structured decision.** `approve-all`, `decline-all` or `select` (both lists, every key in exactly one),
  naming the version, digest and event shown; words never settle it. WFE records who decided (the person on a page,
  the operator at a terminal, or the person's choice on a parent's linked question relayed by its agent: `delegate
  answer --scope-from`), on what authority, and who transmitted it, and renders the answer's text. A request to
  publish is no authority; an agent's own choice is refused (`scope-authority-insufficient`). One decision stands
  (`scope-answered` names the winner); a retry is that decision.
- **The lookup.** `GET api/catalog/publication/decision?ref=<run>#<q>` (`agdev core catalog publication decision`):
  the binding, the immutable proposal, the decision with its receipt, and whether it applies; stable codes otherwise.
- **Verified at staging.** `stage --owner <run> --scope-answer <run>#<q>` (and `verify`) resolve the decision
  through the lookup (`$WFE_URL`, `127.0.0.1:$WFE_PORT`, or the installation's `[ports] wfe`) and, before the journal
  or a checkout is touched, check every repository: target, graph, destinations, baselines; the scope change exactly
  the approved items; the contract the decided one with only the declined items' entries removed and `[[local]]`
  exclusions grounded on this answer added; the decided candidate rebuilt from its pinned input; the integrated files
  equal to that permitted reconstruction (a different revision with equal output passes). `scope-decision`: the
  decision cannot be used (lookup down, undecided, withdrawn, another run or owner). `scope-mismatch`: the candidate is
  not what it permits. The verification is recorded on the stage operation (`scope_verification`), and each item it
  approved records the question, receipt and event beside its `answer:<run>` ground. A full decline verifies the
  exclusions and zero widening, and grants nothing.

**Stop codes.** Every refusal prints `agdev-external-publish [<code>]: <reason>` and exits 1:
`conflict`, `stale-public-head`, `unavailable-source`, `child-not-public`, `graph`, `contract`,
`check-failed`, `checkout-state`, `owner`, `busy`, `infrastructure`, `usage`, `rule`, `scope`, `scope-decision`,
`scope-mismatch`, `hold`. A workflow maps them to
its next action; the code is a category, the reason says what to look at.

## Procedures

Run the installed tool (`<installation>/config/install/agdev-external-publish`) with
`--workspace <project workspace>`; the root source is `<workspace>/source`.

**First publication or update.** Change the internal repositories as usual; change the contract
and overlay where the public text must follow; commit and push them to Gitea (a child first, then
the parent's pin). `plan`, then `build --out <scratch>` and read every candidate file — the
searches assist, they do not prove a file may be public. `stage --message …`, check what the
delta touches, `push`. A new repository, visibility, licence or a scope change needs the owner's
(or Omni's) answer on the concrete list `build` prints; routine updates inside an answered scope do
not.

**Partial graph publication.** Pushes are per repository, dependencies first, and each result
is journaled. After any stop (`--stop-before`, a refused or failed push, a lost session) run
`status`, then `push` again: repositories already published are skipped, a staged commit already
on its remote is recorded as published without pushing, and a parent waits until its children's
public commits are verifiable on their remotes. Nothing is rolled back.

**Public-side edits.** Edits made in a public repository (by the owner or a contributor) are
kept: `stage` fetches the public head and applies only the change between the last published
candidate and the new one onto it. The journal then records a public tree that differs from the
candidate tree. If a public edit is worth keeping internally, import it (below); otherwise it simply
stays public-only.

**Conflicts.** When the internal change and a public edit touch the same lines, `stage` stops with
the checkout in a cherry-pick and records base, desired candidates, files and output; `push` and
`stage` refuse until the conflict is settled. Either (a) `abort --repo ID`, change the contract,
overlay or source so the decision is recorded where it is owned, and stage again; or (b) resolve
in the checkout (`git add`, `git cherry-pick --continue`) and `resolve --repo ID --note …`, which
re-searches the resolved tree. When both sides changed the same line, recording the decision in the
overlay is not enough for a clean 3-way (the last *published* candidate still differs on both
sides): record it, stage, and resolve by taking the candidate side. Once that is published, later
updates apply cleanly.

**Importing a public correction.** Take the public commit's diff of the files concerned
(`git -C published/<repo> diff <base> <commit> -- <path>`) and apply it to the owning file — the
overlay (`git apply --directory=publication/overlay`), or the source file a `source:` entry selects
— commit with the public URL and author of the change, and push to Gitea. Do not merge the public
history. The next `stage` reports "already contained in the public head" and records the pair
without pushing.

**What is decided by people or agents, not by the tool.** What to select; how internal facts
become public statements (with dates, scope and evidence limits); reading every file; which
exceptions are acceptable; which samples may be published; how to resolve an overlap; which checks a
delta needs; whether a change of scope needs a new decision. The tool does the repeatable parts:
pinned builds, searches, deltas, graph order, public pins, journaled pushes and reconciliation.

## As a workflow

The managed project `publisher` serves publication requests about other projects with its `publish`
workflow (investigate and scope, edit a draft, assess and revise, have the owning project integrate the
change through its `publication-edit` workflow, publish and verify, record the outcome). It runs this
tool with `--workspace <target workspace> --source <draft clone>`, so the target's checkout is never
edited, and stages with its run as owner. See the publisher project's `agent/publish.md`.

A target project needs a `publication-edit` workflow (the project's own agent, the publisher's
`agent/source-change.md` guide) for the delegation; the core has one too. A project without one
gets it with its first publication, delegated to its `freework`.

**The owner's words (user_catalog p8).** On an installation with a catalog, the tool refuses
`build`, `stage` and `push` for the workspace of a project the owner's braindumps keep private: an
adopted rule `project: <id>, follows: never-publish` in the catalog's `rules.yaml`, or such a
statement the summoner proposed that the owner has not declined (code `rule`; it names the rule or
the proposal and its sentence). The tool finds the installation's area through `$WFE_AREA`, the
folder of `$WFE_REGISTRY`, or `<root>/data/area` beside the installed tool, reads `catalog.json`
there, `rules.yaml` at `HEAD` of the service's clone and the open proposals; an installation
without a catalog, or a catalog without such a rule, is not affected. The publisher reads the same
facts with `agdev core catalog disclosure` and declines in `scope`; a `publish` rule authorizes a new
repository, a `default-licence` rule its licence.

**A private name is a forbidden word the installation supplies (improve_publish p1).** On the same
installation, `build`, `stage` and `resolve` of *any* workspace search every candidate file for the
id of each project kept private (the same reading), case-insensitive, as a word: the characters
around it are not `[A-Za-z0-9]`, so `pj-<id>`, `<id>_pack` and `<id>/run-001` are found. A finding is
labelled `private:<id>`; it stops `stage` (`check-failed`) and makes `build` exit 1, as a forbidden
word does, unless the contract has an `[[allow]]` for that file with `found = "private:<id>"` and the
reason the public text needs the name. No contract lists the words. An `[[allow]]` covers the name
only: what tells more (run ids, states, contents of the project) is generalized, and the publisher
still reads every allowed place. The journal records per staging the ids searched and each allowed
place with its reason (`checks.private_names`).

**The public `rules.yaml` of a catalog is derived.** In a repository with `mycatalog.yaml` at its
root, a selected `rules.yaml` from the source's root is replaced, at build time, by its public
form: the rules whose source braindump the same candidate selects, that are not `never-publish` on
a project (such a rule names what is private) and not `share: never` (the default licence always
is); `source.commit` is dropped (an internal commit), `adopted.by` becomes the destination's
account. Nothing says that rules were left out. It takes no `[[file.edit]]` (code `contract`): no
agent edits it, so it cannot be stale. `agdev core catalog publication status` prints which rules are
public and why the others are not.

**A braindump's attachments follow its tag rules (attach_to_braindump p1).** In a catalog, a
`never-publish` tag rule refuses (code `rule`) not only the `braindump.md` and `review.md` of a
braindump tagged so, but each of its registered attachments (`metadata.yaml` `attachments`) that a
`[[file]]` or a `[[tree]]` selects, alone or with the text. A selected `braindump.md` that links to
one of its attachments the contract leaves out is a `notice` on stderr and in the `build` report
(`notices`): reported, never refused.

**A catalog's node templates are published as derived examples (bd-to-wfnode p3).** The internal
`node-catalog.json` is never published: a `[[tree]]` or `[[file]]` that selects it, or writes below
`node-examples/`, refuses `build` (code `contract`). Each `[[node]]` instead derives one file,
`node-examples/<id>.json` (`ag.node-example.v1`: `template`, `revision`, `content`, and `cited` only for a
grounding braindump the same candidate selects), from the template at the pinned revision. The content is the
portable template (name, type, description, expectation, appearance, expectations, example), with the reviewed
`wording` replacing fields and `target` or `knowledge` only when `include` names them. Authors, dates, origin,
grounds' commits, adopters, retired ids and the list of other templates are never in it. A template whose revision
is no longer the `[[node]]`'s `revision`, or that was retired, refuses the build: its public text is read again
before it moves on. The searches cover the derived file, and a node example is also searched for references a
reader cannot resolve (`repo:<owner>/<name>`, `shared://…`, labelled `internal-ref:<match>`; an `[[allow]]` can
record why). Adding a `[[node]]` is a scope change (group *node examples*) even when other examples are already
public; a new revision of an answered one is not (read the delta). A `[[local]]` at `node-examples/<id>.json`
keeps it out. `facts` gives each example's public text, the file as last published and whether it is new,
changed or unchanged; the Catalog page shows them under *Node examples*. Importing them is
`agdev core summon style` (`core/docs/mycatalog.md`, *Importing a development style*).

**Shared workflows and fragments are published the same way (general_workflow p5).** The internal
`workflows/` is never selected itself: a `[[tree]]` or `[[file]]` that selects it, or writes below
`workflow-examples/`, refuses `build` (code `contract`). Each `[[workflow]]` derives
`workflow-examples/<id>.yaml`, each `[[fragment]]` `workflow-examples/fragments/<id>.yaml`
(`ag.workflow-example.v1`: `kind`, `id`, `revision`, `requires`, `cited` only for a grounding braindump the
same candidate selects, and `definition`: the stored file without `grounds`, with the reviewed `wording`).
`requires` lists every node template and fragment it names (its nodes, and its positions' `replace` nodes),
each at its present revision. The build stops, naming the reason, when: the present revision is not the
selected one; a required template or fragment has no `[[node]]` or `[[fragment]]` at that revision; a top-level
guide is of a project this candidate does not publish (`projects.yaml`, minus projects kept private); any text
(intent, a node's, a position's `with` or `replace`, a parameter's description or default) holds a `repo:` or
`shared://<share>/…` reference, a forbidden word, or the name of a project kept private. A bare mention of the
scheme (`shared:// references`) names no share and is not refused. Adding one is a scope change of its own group
(*workflow examples*); a new revision of an answered one is a delta. `facts` gives each one's public text and
change; the Catalog page shows them under *Workflow examples*, and the page *Shared workflows* (`#/shared`)
marks the rows *published rN* (or *published r2 · now r3*) with a section *Published* on the item's page.

**The catalog as a target.** The publisher's target `mycatalog` is the owner's catalog, published
from the folder `agdev core catalog publication status` names; its owning agent is the summoner (workflow
`catalog-publication-edit`), which writes the catalog through `agdev core catalog`. Omni or a person no
longer publishes the catalog by hand.

## Seeing and changing it from the Catalog page (improve_publish p3)

The Catalog page's **Public** section has one row per published (or to be published) project and the
catalog itself. Opening a row reads the project with `facts` once (the service caches it until the source,
the journal, the holds or the catalog change; *Fetch and read again* in Detail fetches the source first). It
reads the source's integrated `main` as last fetched, not the workspace checkout. CLI: `agdev core catalog publication
facts <project> [--runs]`; API: `GET api/catalog/publication/facts/<project>[?runs=1]`.

**What it shows, kept apart.** Per repository and grouped as run records, workflows, code and other files
(a grouping for reading, not a rule):

- **Public**: selected by the last journaled publication, under the answer named. Only the journal makes
  something public; a selection alone is never shown as public.
- **Selected, not published yet**, and **Selected, needs your answer** (a scope change: the publisher asks once).
- **Kept local**: a `[[local]]`, with whose decision. **Previously public; remains in history** (or *still in the
  public head*, until the next publication) names a journaled public commit that held it. The search covers the
  journal only: a path published before the journal existed is not found, and the commit shown is a known one,
  not claimed to be the last.
- Run records **not yet judged**, and those **judged before and unchanged**: the latter have no individual reason,
  only the publisher's judgment in its run, and the page says so.
- In Detail: the revision read, staged and conflicted work, `not_grounded`, the holds, and for the catalog each
  rule's public form and its `share` (*Rules and their public form*).

An unreadable state (a tool refusal, a missing workspace) is shown as *unavailable* with the reason and the
revision tried; reading never stages, fetches without being asked, edits or publishes.

**One chain of grounds, shown in place.** *Why* beside an item walks principle 3 backwards. For gimmickimg's
run record `partial-animation/run-001`:

1. the owner's sentence, in one of the owner's internal braindumps (quoted on the page, which is internal; it
   is not published by this: the braindump is not in the catalog's public list);
2. the rule adopted from it, `runs-suggest-publish`, by the owner (`rules.yaml`);
3. the contract's selection, `[[run]] id = "partial-animation/run-001"` with `because = "rule:runs-suggest-publish"`
   (`publication/github.toml` of `pj-gimmickimg`);
4. the answer it was published under, `publisher/publish/run-041#q1` (the journal's `scope` and the operation's
   `scope_answer`);
5. the public commit `ddd1d69` of `github.com/iwaag/pj-gimmickimg`.

A `project` ground shows the project's own (here the adopted `project-gimmickimg-publish`); a selection decided
before grounds were recorded is labelled *legacy* rather than given a reason it never had.

**Keep local from now on (narrowing).** Beside a selected item, or any path: the page shows what it covers and,
for a public item, that history keeps it. Sending it:

1. The tool records a **hold** under its lock (`.agdev/publication/holds.json`): from then on `stage` refuses a
   revision that still selects the path, and `push` and `resolve` refuse a candidate staged from such a revision —
   an older candidate cannot slip through (code `hold`). Only then is the request reported accepted. A hold is
   coordination, not a fourth policy store: it names the request and ends.
2. The owning agent's `publication-edit` (the summoner's `catalog-publication-edit` for the catalog) is asked to
   write `[[local]] path = "…"`, `because = "owner:<name> (Catalog page request <id>)"`, and to remove a `[[run]]`
   or `[[file]]` at or under it. The page writes no contract.
3. The row shows the request's state: *blocked; contract update pending* → *exclusion integrated* → *removal from
   public head pending* (the next publication carries the removal) → *removal published*, or *kept local* for a path
   never public. A stage from a revision that no longer selects the path makes the hold `integrated`; the publication
   from it (or *nothing to push*) `released`. Only the hold is released; the `[[local]]` stays.
4. If the contract change fails, the state is *failed; protection retained*: the hold keeps refusing. Ask again
   (the same request and run while it is open), or **Withdraw** it in Detail with the reason; withdrawing ends the
   hold, a `[[local]]` already written stays.

A push that had already started when the request arrived is not undone: the answer says that the path was public
at that commit, and the next publication removes it from the head. The public history is never rewritten.

**Propose publication (widening).** Beside a kept-local item, on ticked unjudged run records, or in words
(*Propose something else*): the page asks the publisher (`publish`, with the items and the words). Proposing
approves nothing: the publisher judges the items against the owner's rules, prepares and assesses the candidate,
and, if it widens the scope, asks once bound to the build's `scope_proposal` (`run ask --scope-proposal`, above,
*One bound choice*).

**Answering, with exceptions.** The question appears under **Waiting for you** (and the project's row points to
it) as one proposal, by repository, each item with the files it adds and its ground: **Approve all N**, **Approve
selected (keep M local)** after unticking, or **Decline all**. The answer is one structured decision on the
question's binding in your name (`POST api/catalog/publication/answer` with `mode`, `version`, `digest`, `event`
and, for a selection, both lists); WFE renders its words (a line and the `agdev-scope-answer` block). The publisher
writes each declined item as a grounded `[[local]]` and stages with `--scope-answer <run>#<question>`, which the tool
verifies. A binding that changed since the page read it is refused (`stale-proposal`) and the page reads it again
(pending ticks are kept per binding and cleared when it changes); a decision that won meanwhile is named; the same
answer sent twice is recorded once. A question blocked by missing evidence or from before P3 says so and offers no
words in its place. A question without a proposal is answered in words.

**Resuming.** Requests are listed with their runs under the project (*Your requests*) after a reload or on another
device; a failed send keeps what was typed on the page.

## What is public, and where

| Public repository | What it is | Internal authority |
| --- | --- | --- |
| `github.com/iwaag/agdev` | this core (WFE, executor, observer, installer, docs) | the core's Gitea repository |
| `github.com/iwaag/pj-warden` | warden: the `recovery` and `coordination` roles | `pj-warden` |
| `github.com/iwaag/pj-ponderer` with `study-argue`, `wedo-argue` | ponderer: `facilitation`, `conversation-archive` | `pj-ponderer` and its submodules |
| `github.com/iwaag/pj-aghangout` | aghangout: `conversation-page`, `dialogue-renderer` | `pj-aghangout` |
| `github.com/iwaag/mycatalog` | the published part of the owner's catalog (`projects.yaml`, `mycatalog.yaml`, and the braindumps and challenges its file list names) | the owner's catalog on Gitea (`<owner>/mycatalog`) |
| `github.com/iwaag/pj-forge`, `pj-agsfx`, `wedo-sfx` | other shared projects (not role projects) | their Gitea repositories |

Each is an edited derivative with its own history. A public commit's message names the internal
commit it was made from, and the target workspace's journal records the pair. `projects.yaml` in
`mycatalog` is where a summoner finds the role projects (`core/docs/mycatalog.md`), and it
names their public commits. An installation that already has a project (an `adopted` plan entry)
keeps its internal one; nothing compares the two histories.

**Publishing an update** of a project: request `publisher/publish` for it ("update", with what
changed). The publisher builds from the integrated `main`, and the public history continues. A new
public commit of a role project is then a change of `projects.yaml` (its `commit`) in the catalog, and
`mycatalog` is republished by a `publish` run with the target `mycatalog`. Installations that summoned the project move to it by a
plan revision (fast-forward).

**The catalog's file list.** In `mycatalog`, `publication/github.toml` chooses what is public per
braindump and per challenge: one `[[tree]]` for each folder (`braindumps/episodes/<path>`,
`challenges/<id>`), with `exclude` globs for evidence files that should stay internal. Everything not
listed is internal. `agdev core catalog publication status` shows what the list selects and the last public
commit; `build` shows the candidate and the forbidden-word result before anything is pushed
(`core/docs/mycatalog.md`, "The published part").

## Not covered

Atomic multi-repository publication (impossible with separate remotes); one repository needed at two
revisions in one graph; deeper
submodule nesting than one level has not been run on a real project.

The evidence behind this is in the development episode notes of the core, which are not published.
