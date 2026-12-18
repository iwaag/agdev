# Summoning: a plan's projects arrive in an installation (summoner p2)

A summonplan (`ag.summonplan.v1`, [mycatalog.md](mycatalog.md)) says which projects an
installation has, from which Git URL, at which commit, and which roles of the
core each fills. `agdev core summon apply` makes the installation match it: it
acquires what is missing into the local Gitea, registers it, obtains a
workspace, and wires the roles. It is how projects arrive in a new
installation. The installer names no project.

## Acquisition

For an entry with `state: summoned`:

1. **Fetch.** The source is fetched into a service-owned bare mirror,
   `<area>/.local/summon/mirrors/<host>/<path>.git`, all branches, once per apply
   (a dry run fetches too: it is how it knows the commit exists). The entry's
   `commit` must be a commit of that mirror, on any branch; otherwise the entry is
   refused. The root's `project.yaml` at `commit` must name the entry's `project`.
2. **Local repository.** The target is `<gitea owner>/<repository name>` on this
   installation's Gitea. The name is the last path segment of `source`
   without `.git`. It is created when absent.
3. **Push, fast-forward only.** `commit` is pushed to the local `main`, with
   its history as it is. Nothing is stripped. If the local `main` already is
   `commit`, or contains it, nothing is pushed. If the local `main` is an
   ancestor of `commit`, `main` moves forward. Otherwise the entry is refused,
   and the refusal names both heads and their merge base. When they have no
   common history, the refusal says that they are unrelated. Merging is a
   person's or an agent's work, not apply's (*A site copy that diverged*, below).
   `agdev core summon acquire` accepts an abbreviated `<commit>` (7 to 39 hex): it is expanded after
   fetching `source`, and refused when it names no commit or more than one there. A plan's `commit` stays a full id.
4. **Submodules.** `.gitmodules` is read at `commit`, and so is the gitlink of
   each path. A relative URL (`../x.git`) is resolved against `source`. Each
   submodule is acquired, recursively, at the commit the superproject pins and
   under the same owner, so that the relative URLs still resolve there. A
   submodule whose URL leaves that owner (`../../other/x.git`) or is absolute
   to another host is refused. It would not resolve after acquisition.
   For a submodule, fast-forward is checked against the pinned commit in the
   same way.
5. **Registration.** The root is registered as the project (`registerGiteaProject`,
   project id from its `project.yaml`). That id must equal the entry's
   `project`. Each submodule is registered with the category its path gives
   (`devdocs`, `study/…`, `wedo/…`, else `other`), the same rule the workspace
   view uses (`server/workspace.ts` `categoryOf`). Every acquired repository's
   registry entry records `upstream: {url, commit}`.
6. **Workspace.** When the project has no workspace here, one is obtained
   (`obtainWorkspace`). When it has one and `main` moved, its checkout is
   fast-forwarded if it is on `main` and clean. Otherwise apply reports that
   it was left as it is.

`state: adopted` and `state: created` entries are never fetched. Apply only uses their registered
project and workspace for the role wiring.

### A project made here: `state: created` (cluster_building p1)

`agdev core summon create <id> --name <n> --intent <t> [--goal …] [--because <ground>]… --author <who>
[--note <text>] [--role <role>[=<workflow>]]…` makes a project that exists nowhere yet: the grounds given are checked
first (each present in this catalog or the cluster's), then `agdev core create` into the
project root on this Gitea (registered, workspace, `freework`), then the entry is appended to this
installation's plan and put:

```yaml
  - project: <id>
    source: http://<this gitea>/<owner>/pj-<id>.git   # its root repository here
    commit: <its first commit>
    because: [cluster:braindumps/episodes/<path>/braindump.md]
    state: created
    roles: {execution-methods: true}                  # with --role (doer p1)
```

`--subrepo <study|wedo|path>[=<description>]` (repeatable) makes sub-repositories with the project:
each its own repository on this Gitea with a README, added as a submodule (`../<name>.git`) in the
first commit and registered. `study` is `study/study-<id>` (category study), `wedo` is
`wedo/wedo-<id>` (category wedo); another path is category other, named by its last segment.

A refused plan put leaves the project made and says so; `agdev core summon create <id> --entry-only
[--because …] --author …` writes the entry later. The entry stays `created` here whatever happens to
the repository later. A project may be made before any braindump says why (a whim, a braindump
written afterwards): without `--because` the entry is `because: []`, shown as "no ground", and
`--note` keeps whose wish it was and where it was said; a braindump is linked to it later like to any
project (the Catalog page's links, or the plan). Another installation that takes the project summons it (`summoned` from this
source), and a publication changes nothing in this plan. The summoner's workflow `create` is the
way a person or an agent asks for it.

Repeating apply for a satisfied entry does nothing. Every step looks at what is
there.

### Reading a source that needs a credential

A source URL is fetched with no credential unless one of these applies:

- its origin is this installation's Gitea: the service's own token
  (`gitea.json`);
- the credential inventory (`<root>/config/credentials.json`, [credentials](../../docs/credentials.md))
  has an `active` entry of type `gitea-token` or `token` whose `target` has
  the same origin (scheme, host, port), stored as a file. Its value then
  reaches Git as an HTTP header for that origin only.

The value is never written into a URL, a remote, the mirror's configuration or a
record.

The same entry is what a followed copy pushes to its home with (*Follow*).

## Follow: a copy whose truth is its home (update_from_parent p1)

A knowledge repository (`wedo-*`, `study-*`) shared by several installations of one owner has one **home**: the
installation whose Gitea holds the truth (today agdev-A for `wedo-orchestrate`, `wedo-argue`, `study-argue`).
Another installation holds a **followed copy**: same name, same owner (`developer`), registered as usual, with
`upstream: {url, commit, follow: true, branch?}` in its registry entry.

```sh
agdev core summon follow developer/wedo-argue                      # its upstream is its home
agdev core summon follow developer/wedo-orchestrate --from http://<parent>:3000/developer/wedo-orchestrate.git
agdev core summon follow                                           # the listing: home, local head, home head, last check, unreachable since
agdev core summon follow --now [<repository>]                      # check now
agdev core summon follow <repository> --off
```

**Parent → child.** Following is acquisition aimed at the home's branch head (`main` unless `--branch`): the
branch is fetched into the mirror, the local `main` fast-forwarded, `upstream.commit` recorded. It runs on the
service's timer (every 5 minutes, one fetch per followed repository), before a run copy of a project that records
the repository as a submodule, before and after an integration into the home, and on `--now`. What each check saw
is kept in `<area>/.local/summon/follow.json`.

**Child → parent: the home rule.** An integration into a followed copy's `main` goes to the home: follow first,
combine with the home's head as integration always does, push to the home with the credential the inventory has
for its origin (below), follow again. A home that moved meanwhile is combined with again (three tries in all). Run
branches, checkpoints and the consuming project's own `main` stay on the local Gitea. So a followed copy never
diverges and there is nothing to publish, acquire by hand or merge.

**Pins stay per consumer.** A project's submodule pin moves only by its own commit (an ordinary pin move);
following moves the repository, never a consumer.

**Pinned repositories are brought** (update_from_parent p3). A followed project root (a registered project's root
repository, either mode) brings what its `main` pins: at each check that leaves it at a known commit (`equal`,
`moved`, `merged`, `ahead`), every submodule whose URL resolves beside the home's (`../<name>.git`) and that is not
registered here is acquired from the home at the pinned commit and registered (as `agdev core summon acquire`), and followed
when it is a `study/` or `wedo/` submodule. One already registered is left as it is, followed or not. The check's
result and the listing name what was brought ("brought …: acquired developer/wedo-orchestrate (wedo/wedo-orchestrate,
create at 47af391130), now followed: …"); a refusal is said there and tried again at the next check. So a knowledge
repository the parent adds to a shared project reaches the child with the pin, without a hand registration.

**Divergence** (a local `main` that is not an ancestor of the home's head, e.g. from a push around WFE) is reported
in the listing and as an owner alert (`follow-diverged`, when the service has an alert route), never repaired:
bring the commits to the home, then follow again.

**Home unreachable.** The copy is read as it is; the listing says *unreachable since*. An integration that needs
the home stays queued with "waiting for the home" and continues by itself (tried every two minutes); nothing is
committed to the local `main` meanwhile.

The credential to write the home is the owner's own token on the home's Gitea, with ordinary write scope, as an
inventory entry (`agdev-child` `[child] home_token` places it on a child; see *Reading a source that needs a
credential*). On Linux it is kept where the core account can read it (`data/state/gitea/`), not in the root-only
`config/secrets/`.

### A site copy that diverged (merging the public version)

A site's copy of a public project (`<owner>/<project>` on its Gitea) gains that site's own run records, so it
is no fast-forward of the public version and `acquire` refuses it ("diverged from …"). Two supported ways:

- **Standing:** `agdev core summon follow <owner>/<project> --from <public url> --merge` (below). Each check merges the
  home's head into the local `main` and pushes the merge; a conflict changes nothing and is reported. After it, `acquire`
  of a commit the copy now contains answers `main … already contains …`. Use it for a project whose public version the
  site keeps taking.
- **Once, by hand:** clone the site's copy, fetch the public `main`, merge the wanted full commit, push to the site's
  Gitea (`agdev core gitea git -- push origin HEAD:main`, which carries the credential), then `acquire` the same commit.
  The checkout an agent account owns is touched as that account (`sudo -u <account>`), or from a temporary clone, because
  git refuses another user's checkout (`dubious ownership`).

A site that took neither `--merge` nor the hand merge stays at its own `main`; nothing is lost, and apply only refuses.

### Follow with merge: a system project with its own history (update_from_parent p2)

A system project shared by two installations (`pj-ponderer`, `pj-signaller`, `pj-curator`, `pj-warden`,
`pj-aghangout` on agdev-B) cannot be a fast-forward copy: each installation keeps its own run records in it. It
is followed **with merge**: `upstream.merge: true`.

```sh
agdev core summon follow developer/pj-ponderer --from http://<parent>:3000/developer/pj-ponderer.git --merge
agdev core summon follow developer/pj-ponderer --ff-only           # back to fast-forward only
agdev core summon follow developer/pj-ponderer --give              # this installation's main goes to the home once
```

- **Each check** (the same timer, `--now`): a local `main` behind the home's head is fast-forwarded; one that
  already holds it is left (`ahead`); when both have commits the home's head is merged without a checkout
  (`git merge-tree --write-tree` in the mirror, a merge commit `agdev follow` with both parents, pushed to the
  local `main` without force) — status `merged`.
- **Conflicts** change nothing: status `conflict`, the paths in the listing, one owner alert per pair of heads
  (`follow-conflict`; a recovery alert when it follows again). Resolve by hand on this installation's `main`
  (merge the home's branch there); the next check continues. Run ids carry the installation (docs/runs.md), so
  run records never conflict; what can is a definition changed on both, or a file both write (curator's
  `boast/expo/index.json` when both hold an expo between two checks).
- **Integrations stay local**: the home rule above applies only to fast-forward copies. The installation's own
  runs integrate into its own `main`, as for any project.
- **Give** (`--give`) is the one way back, by an act: follow, combine the local `main` with the home's head
  (refused with the conflicting paths), push the result to the home's branch with the inventory's credential, follow
  again. The home moving meanwhile is combined again (three tries).
  It carries this installation's whole history, its run records included. Old `run-NNN` records that collided
  before p2 were resolved on the child in its own favour (the last hand merge), so a give of such a project
  (ponderer, curator, warden on agdev-B) would put the child's version of those records at the head of the home's
  `main`. Give those only after looking at what differs; aghangout and signaller have no such records.
- **After a move or a merge** the project's workspace is brought forward by the conservative sync (clean and only
  behind; otherwise left, with the reason, shown in the listing). Its services need nothing: they follow the
  committed `main` (docs/services.md).

## Shared remote: one repository for several installations (shared_remote p1)

Installations of one owner on a LAN can develop a project from **one** repository instead of each holding a copy.
The project is used in place on the Gitea that holds it (today agdev-A's); every installation keeps its own
workspace, run copies, execution state, WFE and run ids (`run-<slug>-NNN`). A plan entry says so with
`state: shared`:

```yaml
  - project: signaller
    source: http://<parent>:3000/developer/pj-signaller.git   # the shared repository
    commit: <a commit of its default branch>                      # at least this
    state: shared
```

or by hand, without a plan: `agdev core summon acquire <source> <commit> --shared --project <id> [--dry-run]`.

- **Checked.** The source is fetched into the mirror with the inventory's credential for its origin (as any
  source, *Reading a source that needs a credential*). The commit must exist and lie on the repository's default
  branch; the root's `project.yaml` at it must name the project. Each submodule must resolve beside its parent on
  the same server (`../<name>.git`) and have the commit its parent pins. Nothing is pushed anywhere.
- **Registered with its origin.** The root and its submodules are registered as repositories with
  `gitea.origin` (`http://host:port`) and keys `gitea:<id>@<host:port>`: the ids and owner/name pairs of two
  servers can coincide, and a same-named repository on this Gitea (a former copy) stays a separate entry. The
  project is bound to the shared root. A project already registered with another root is **converted**: rebound to
  the shared root; its former root stays registered with its history (readable as `gitea:<id>`), and stops
  following (*Follow*) if it did.
- **Workspace.** None: obtained by cloning from the shared remote. One already here: **retargeted**: `origin` (and,
  through `git submodule sync`, its submodules) set to the shared URL, fetched, and `main` fast-forwarded only when
  it is clean and only behind. Local commits and uncommitted changes are kept and said.
- **Repeating** it (apply, acquire) changes nothing. `agdev core summon status` compares the plan's commit with the shared
  `main` (`applied`, `ahead` when it contains it).

**Using it.** Every Git operation of the project goes to the server the registry names: published reads (the
access cache keeps one bare repository per server and id), the run copy (`copy.json` records each repository's
URL), checkpoints, integration (into the shared default branch, with the journal, the submodule-first order and the
conflict handling as before), the workspace sync, run-branch cleanup, workflow publication from the editor and the
services' checkouts. The service's Git environment carries one header per origin the registry names, with the
inventory's token for that origin (`server/remotes.ts`); a credential never enters a URL, a remote or a record. An
unreachable remote is named in the failing step (integration: `failed`, retried at the same target; publication
and checkout as before). The project page and `agdev core projects` show the shared remote's URL and branch.

**Not followed.** A shared repository is the truth itself: `agdev core summon follow` refuses it, the follow timer and
`--give` never touch it. Projects developed independently keep their acquisition (`summoned`, `adopted`,
`created`).

**Run names.** Run ids carry the installation's slug, and so must an explicit run name (`agdev core run create --name`)
in a shared project: `run-<slug>-…`, else refused, so a run branch, its records and its cleanup always name the
installation that made it.

**Records.** What a run commits follows its record mode (storage.md). A shared project should declare it in its
`project.yaml` (`record.repository`), so every installation commits the same; detailed records stay in the
producing installation's run envelope for their lifetime and open in that installation's WFE.

**Reversing** a conversion: pause new runs of the project, note what reached the shared `main` since, then bind
the project back to its former root by hand (the former entry is still registered) and set the workspace's origin
back; commits made on the shared repository meanwhile are brought by a merge.

## Roles

`<area>/roles.json` is the one record of who fills which role here. Apply
writes it from the plan (adopted and summoned entries alike):

```json
{
  "schema": "ag.roles.v1",
  "plan": "my-plan", "catalog": "<catalog head the plan was read at>", "applied": "<time>",
  "roles": {
    "recovery":     { "project": "warden", "workspace": "warden", "workflow": "recover" },
    "coordination": { "project": "warden", "workspace": "warden", "workflow": "coordinate" },
    "facilitation": { "project": "ponderer", "workspace": "ponderer", "workflow": "conduct" },
    "conversation-archive": { "project": "ponderer", "workspace": "ponderer" },
    "conversation-page":    { "project": "aghangout", "workspace": "aghangout" },
    "dialogue-renderer":    { "project": "aghangout", "workspace": "aghangout" },
    "editor-page":          { "project": "agdevgui", "workspace": "agdevgui" },
    "workbench-page":       { "project": "ourway", "workspace": "ourway" },
    "execution-methods":    { "project": "doer", "workspace": "doer" }
  }
}
```

The workspace is the project's registered workspace on this host (its first).
A role whose project has no workspace is reported and left unfilled.

Apply derives only the keys the roles own, and keeps every other key:

| Role | Derived key |
| --- | --- |
| `coordination` | `workers.json` `coordination` `{worker, lane, workspace, workflow}`. `worker` and `lane` are kept when present, else the default worker and `coordination`; other keys (`admit`) are kept. |
| `facilitation` | `conversations.json` `facilitator` `{workspace, workflow}` |
| `conversation-archive` | `conversations.json` `archive` `{workspace}` |
| `dialogue-renderer` | `conversations.json` `dialogue.renderer` (the contract's path below). The other `dialogue` keys are kept. |
| `recovery` | `submitters.json`: the `Observer` submitter's workflows are `["<project>/<workflow>"]`. Other submitters are kept. |

A role that is not filled removes its key. The `Observer` submitter is then
removed. A file is written only when its parsed content changes. WFE reads
these files on each request, so no restart is needed.

The observer follows the recovery role by itself (summoner p5): its
`workflow.toml` names `roles = "<area>/roles.json"`, and at each look after the
file changed it takes `[recovery]` from it (the recovery role's workflow and
workspace, the coordination workflow exempt, off when the role is not filled).
An apply that changes the holder therefore needs no restart. The installer
still renders the same section as a starting value: `agdevctl services-config`
(and `area-init`, `bootstrap-projects`) render `[recovery]` of the Observer's
`workflow.toml` from `roles.json`. They use `workflow = "<project>/<workflow>"`,
`workspace`, and `exempt` = the coordination workflow. When the recovery role
is not filled, they write `enabled = false`. Without a `roles.json` (an
installation that never applied a plan), the existing `[recovery]` section is
kept exactly as it is.

### What a project provides for a role

| Role | The project provides |
| --- | --- |
| `recovery`, `coordination`, `facilitation` | the named workflow in `devdocs/workflows/` |
| `conversation-archive` | a checkout WFE may write the archive into (`conversations/`, `discussions/`) |
| `conversation-page` | `scripts/deploy.sh`: builds the page from the checkout's `HEAD` and installs it under `$AGDEV_DEPLOY_DIR`, with `$AGDEV_DEPLOY_DIR/current/` being what `/hangout/` serves |
| `dialogue-renderer` | the same `scripts/deploy.sh`, leaving the renderer at `$AGDEV_DEPLOY_DIR/renderer-current/renderer/render.ts` (`node <it> <command>`, `ag.dialogue-renderer.v1`) |
| `editor-page` | `scripts/deploy.sh`, run with its own `$AGDEV_DEPLOY_DIR` (`<area>/editor-page`): builds the editor page and its embed from the checkout's `HEAD` (a complete release of the same commit is reused), installs it as `$AGDEV_DEPLOY_DIR/releases/<commit>/` (`index.html`, its assets, `embed/graph.js`, `RELEASE.json`) and moves `$AGDEV_DEPLOY_DIR/current` to it last, atomically. `current/` is what `/wfe/` serves. |
| `workbench-page` | a project service with the id `workbench` and a `port` ([services.md](services.md)), whose page shows a project at `<its address>#/<project id>` |
| `execution-methods` | `methods/<id>/method.yaml` (`ag.execution-method.v1`) on its default branch, one folder per method, each read when a run that names it is created ([execution-methods.md](execution-methods.md)) |

The `workbench-page` role (aggressive_modularization p1) has no deployment and derives no key: the page
is the project's own service, run by the cluster like any other. The core only links to it: *Workbench* in
the links of its top-level pages, and *Open in the workbench* beside a project's services on the project's
page (`<address>#/<project id>`), both from the address that service reports (`GET api/site`,
`workbench`). The core reads nothing from the page and gives it nothing but its public HTTP API; what the
page asks of other projects is the holder's own standard, not the core's.

`AGDEV_DEPLOY_DIR` is `<area>/hangout` for `conversation-page` and `dialogue-renderer`, and
`<area>/editor-page` for `editor-page`; the web origin mounts both folders read-only (the folder, not
its pointer, so a switch of the pointer on the host is served at once). Apply runs the deployment as the
service's account in the workspace's checkout, once per folder and project per apply (one project filling
both hangout roles deploys once), when:

- the workspace was obtained or moved;
- a pointer of the role (`current`, `renderer-current`) is missing (first assignment, a deployment lost);
- the role's holder changed since the last apply (a change of provider);
- the last deployment of that folder by the same project failed (`agdev core summon apply` retries it);
- the project's checkout is at a different commit than the last successful deployment of that folder recorded
  (`commit` in `deployments.json`): a workspace advanced by `summon acquire` (which moves the checkout itself, so apply
  does not count it as moved) is deployed by the next apply. A deployment recorded before commits were kept counts once as
  unknown and is repeated; the repeat reuses a complete release of the same commit.

Its last output line is reported. A failure is reported with what the folder still serves
(`current` is moved only by a complete deployment), and recorded in
`<area>/.local/summon/deployments.json`, so the next apply tries again. A role removed from the plan
has its pointer removed (the page stops being served); `releases/` stays for recovery. A repeat apply
with nothing of this deploys nothing. `agdev core summon status` shows, per deployed role, what its pointer
serves and how the folder's last deployment ended.

A project's own release work moves its pointer too (for example agdevgui's `scripts/deploy.sh activate
<commit>` for a switch or a rollback): the core never builds the page.

### Conversation participants

`conversations.json` `projects` is not a role. When apply obtains a summoned
project, the project takes part in conversations with the workflows it has:
`converse` when `devdocs/workflows/converse.yaml` exists, `discuss` when
`discuss.yaml` does. Apply adds such a project when it is not yet listed and
never removes one. Adopted entries leave the list as it is.

### Absent roles

The core assumes roles are filled. When one is not:

| Role | Behaviour |
| --- | --- |
| `recovery` | The observer opens the incident and alerts the owner. No recovery request is made. |
| `coordination` | One attempt per lane, as before coordination existed. |
| `facilitation`, `conversation-archive`, `conversation-page`, `dialogue-renderer` | The feature that needs the role says which role is not filled. |
| `editor-page` | `/wfe/` answers 503 naming the role and `agdev core summon status`; the API (`/wfe/api/…`), the local views, the CLI and the service run as usual. A run link opens nothing until a holder deploys; the CLI does everything the page does. |
| `workbench-page` | No link to a workbench is shown; the same while the holder's service `workbench` is not running. Nothing else changes. |
| `execution-methods` | Only `builtin` exists. A workflow that names another method is refused at creation (`method-role`); the *Execution* page and `agdev core methods` say the role is not filled. Nothing else changes. |

## The journal

`<area>/.local/summon/journal.json` holds one apply: the plan, the catalog commit
it was read at, its start, and for each entry the outcome so far (`done`,
`nothing`, `refused`, `failed`) with its steps. An entry an interrupted apply
finished stays `done` when the continuation finds nothing left. The journal is written after every
entry. An apply that finds an unfinished journal for the same plan continues it.
Entries already `done` are checked again, which is cheap and changes nothing,
and the rest are performed. A finished journal is kept as `last.json`.

## Status

`agdev core summon status` compares, per entry, the plan's commit with the present
`main` of the project's registered root repository (the local `main` is fetched
into the mirror for that, never the source) and gives one indicator:

| Indicator | Meaning |
| --- | --- |
| `applied` | summoned, `main` is the plan's commit, workspace present, roles as planned |
| `ahead` | `main` contains the plan's commit and local work after it (run records, local changes). Normal after use. |
| `differs` | `main` is behind (apply moves it), diverged (apply refuses), or not comparable; the detail says which |
| `adopted` | adopted entry, registered with a workspace, roles as planned |
| `created` | made here (`agdev core summon create`), registered with a workspace, roles as planned; the detail names `main` against its first commit |
| `absent` | not on this Gitea, not registered, or no workspace |
| `unwired` | the roles in effect (`roles.json`) are not the planned ones |

Without a catalog or a plan, status lists every role as not filled.
An installation's own runs make its entries `ahead` quickly. A plan revision can
then only fast-forward to a commit that contains that local work; otherwise
apply refuses and someone merges first (summoner p2, step 7).

## Bootstrap

`agdevctl bootstrap-projects --plan <file> [--dry-run]` is how a new
installation receives its projects: `agdev core catalog init` when there is no
catalog, `agdev core catalog plan put` and `plan use` for the file, the dry run, then
`agdev core summon apply --yes`, and the observer's settings rendered from
`roles.json` (the observer follows the file itself). Without `--plan` it applies the plan `catalog.json`
names, and continues an interrupted apply ([install.md](../../docs/install.md)).

When `catalog.json` names no plan yet, `bootstrap-projects` without `--plan` uses the
core's one reference, `install/bootstrap/summonplan.yaml`: one `summoned` entry,
the **summoner** (`https://github.com/iwaag/pj-summoner`), at an exact commit,
with no roles and no grounds. It is written as the plan named after the
installation's slug. The summoner's `propose` workflow then turns the person's
braindumps into the rest of the plan: it reads catalogs (`<user>/mycatalog`, `projects.yaml`),
proposes, asks, and only after agreement calls `agdev core catalog plan put` and
`agdev core summon apply`. That is the only project the core names.

The summoner also keeps the catalog's reviews and its index of what is not
yet real: its workflows `review` and `index`, requested with `agdev core catalog
review request [<path>]` and `agdev core catalog index request` or from the Catalog
page, write `review.md` files and `challenges.md` through `agdev core catalog` as
`summoner-agent` ([mycatalog.md](mycatalog.md#who-keeps-reviews-and-the-index)).
They ask nobody first and change no braindump, challenge or plan. Moving the
reference to a newer summoner is a change of that file's `commit`, published
with the core.

## Surfaces

| CLI | API | |
| --- | --- | --- |
| `agdev core summon apply [<plan>] [--dry-run] [--yes]` | `POST api/summon/apply {plan?, dryRun?}` | default plan: `catalog.json` `plan`. The CLI always shows the dry run first; without `--yes` it asks, and without a terminal it does not apply. |
| `agdev core summon status [<plan>]` | `GET api/summon` | as above |
| `agdev core summon acquire <source> <commit> [--name] [--project --register] [--dry-run]` | | one repository and its submodules, without a plan |
| `agdev core summon style <github user> \| --from <git url> --author <who> [--dry-run]` | `POST api/summon/style {user \| source, author, dryRun?}` | reads `projects.yaml` and `node-examples/` of `github.com/<user>/mycatalog` (or the URL) at one commit; requests `summoner/propose` with the projects ([mycatalog.md](mycatalog.md#importing-a-development-style)) |
| `agdev core summon example <github user> \| --from <git url> <template> --at <commit> [--as] [--revise] [--wording] [--braindump] [--skip] --author <who>` | `POST api/summon/style/example {source, commit, template, op, as?, revise?, wording?, braindump?, author}` | adopts (or skips) one published node example into this installation's catalog ([node-catalog.md](node-catalog.md#examples-from-another-catalog-bd-to-wfnode-p3)) |
| `agdev core summon workflow-example <github user> \| --from <git url> <id> --at <commit> [--kind fragment] [--as] [--revise] [--text <file>] [--skip] --author <who>` | `POST api/summon/style/workflow-example {source, commit, kind, id, op: adopt\|prepare\|skip, as?, revise?, text?, author}` | adopts (or skips) one published shared workflow or fragment, with what it requires ([shared-workflows.md](shared-workflows.md#importing-someones-workflows-p5)) |

The Catalog page shows the indicator as a chip in the Entry column of "Projects and
why they are here", with the detail, upstream and roles in its tooltip.
`/hangout/` answers 503 naming the conversation-page role while nothing is
deployed, `/wfe/` the editor-page role.
