# Run storage (`ag.wfe-run-copy.v1`, p9)

A run the execution host performs keeps its work in **its own working copy**
of the project: the root and every submodule the project workspace has
checked out, each on the run's own branch. The copy exists for the run's
whole life, across all its attempts. A held run therefore keeps its plan,
records and unfinished work without holding the project. Other runs of the
same project work in their own copies, and nothing a run saves reaches a
shared branch until it is integrated. The run contract is in
[runs.md](runs.md). A run performed by a remote execution node (project_migration p7)
keeps this copy on the coordinator as its **record copy** and is worked in a
copy of the worker's own; [workers.md](workers.md) says how the two relate.

Code: `server/runspace.ts` (resolver, allocation, creation, index). The
person's project workspace, the one in the registry, stays theirs. Editing
workflows, the project and its own Git state happens there.

## The workspace (better_git_strategy p1)

A project workspace is an **unversioned local folder** (the envelope) around the
project's Gitea checkout. The registry names the envelope; Git and every
repository-relative path (`project.yaml`, `devdocs/workflows`, `devdocs/runs/…`,
API file paths) work in `source/`, and the repository's history has no
`source/` prefix.

```text
<workspace>/                    registered path (workspaceRoot); never in Git
  source/                       the checkout (sourceRoot): project.yaml, devdocs/, submodules
  .agdev/                       agdev's state (stateRoot)
    workspace.json              layout marker (agdev.workspace.v1): provisioning | ready
    runs/<workflow>/<run>/      run envelopes (below)
    character-dialogue/         the dialogue archive (only in the archive workspace)
  <project-chosen entries>      local resources: host notes, settings, caches, outputs
```

- **Reserved** at a workspace root: `source/`, `.agdev/` and `published/` (the public
  checkout(s) of external publication, created by `agdev-external-publish`, with its journal
  in `.agdev/publication/`; see `docs/external-publication.md`). There is **no workspace `.local/`**: the
  whole workspace is local, so a project names its local folders and files directly.
  A project may still ignore a `.local/` inside its checkout for its own reasons; that
  is project content, not an agdev convention.
- **Ownership.** `source/` belongs to Git and the project; `.agdev/` to agdev; every
  other entry to the project. Local does not mean disposable: run records, unfinished
  work and project resources are never removed as a side effect.
- **Declared layout** (`project.yaml`, optional):

  ```yaml
  workspace:
    directories: [out]                                      # created at provisioning
    files: [{from: tools/forge.env.example, to: forge.env}]   # source-relative → workspace-relative; written only when absent
    run-files: [localenv.md]                                # copied into each run envelope at the same path
  ```

  Paths are workspace-relative; absolute paths, `..`, reserved names, `.local/` and
  the names a run envelope uses are validation errors. There are no hooks: anything
  project-specific that must *run* is a workflow.
- **Provisioning** (`server/provision.ts`) is the one way a workspace is made: project
  creation (`agdev core create`, New project) and obtaining (`agdev core project obtain`, Obtain,
  `agdevctl bootstrap-projects`) both allocate the envelope under the project root
  (`placement.md`), put the checkout in `source/` (clone, or create), initialize
  submodules, apply the declared layout, mark it ready and register it. Only a ready
  envelope is registered. An interrupted provisioning leaves the marker at
  `provisioning`; the same request continues it (a partial clone is moved aside to
  `.agdev/source.partial-<time>`, never deleted). A folder that is not absent, empty or
  an unfinished provisioning is refused.
- A consumer that needs a project-local file reads it beside the checkout
  (`<checkout>/../<file>`) or from `$AGDEV_WORKSPACE`; in a run, the run envelope holds
  the declared run files at the same relative place, so the same code works in both.
  `$AGDEV_PROJECT_WORKSPACE` names the person's workspace for what a run reads there
  by name (and never changes).
- A run's agent also gets the cluster's service environment (`<area>/service-env.json`: facts
  many projects need, e.g. `OURWAY_SAVE_URL`), below the profile's and the run's own
  variables ([services.md](services.md#for-runs)).
- **The old layout** (the folder itself was the checkout; agdev state in
  `.local/wfe/`) is not read: such a workspace is reported unavailable with "convert
  it with `agdev core workspace migrate`". See *Converting a workspace*.

## Where a run lives

```text
<workspace>/.agdev/runs/<workflow>/<run>/     the run envelope; local to the run
  copy.json      the manifest (host-local)
  record/        the run's durable record (improve_wfrun p2)
    devdocs/runs/<workflow>/<run>/run.json   the run's one live record
    .git         an invalid gitfile: Git run here fails, instead of finding the workspace above
  source/        the run's working copy: a clone of the project; disposable; the agent's cwd
    devdocs/runs/<workflow>/<run>            a relative link to the folder in record/
  inputs/<id>/   staged input sets (`../inputs/<id>` from the checkout)
  integration/   integration worktrees
  <run files>    the project's declared run files, copied at creation
  …              run-local outputs, environments and logs the run makes ($AGDEV_WORKSPACE)
```

Run-local writable things go in the run's own envelope, never in the project
workspace or another run's: two runs never share a writable folder. Nothing in a
run record names a host path.

**The record and the tree have separate lifetimes.** An agent reads and writes the
documented run path as ever and reaches the one set of bytes through the link; a
worker's own copy keeps a real folder, which is a synchronized snapshot as before
([workers.md](workers.md)). `server/runrecord.ts` holds the mechanics.

- Git does not see the link (`.git/info/exclude`) and leaves the folder's index
  entries alone (skip-worktree). `git add -A` never captures it; `git add <file in the
  folder>` fails with "beyond a symbolic link"; a `reset --hard` or `checkout` across a
  different snapshot of the folder refuses rather than overwrites. An agent saves the file
  and leaves the folder out of its own Git commands.
- **A publication stages the folder as a snapshot** (`stageRecord`) into the repository
  that owns it (the root, or the devdocs submodule), honouring that repository's ignore
  rules. What a branch holds is that snapshot, never the link.
- **One lock.** `server/lock.ts` keys a lock by real path, so a writer holding the lock through
  the link and one holding it on the durable path exclude each other, and the key does not depend
  on the tree existing.
- If something replaced the link with a real folder (a Git operation, an agent), the next
  write folds it in (a file the record lacks or holds older moves in; `run.json` never does)
  and links again. A plain read repairs nothing.

The folders under `.agdev/runs/` are the host's **index**: one manifest
per run. No second database can drift from them. `agdev core runs index` lists
them.

**Two resolvers.** `runSpace(workspace, run)` returns where a run's files are
read and written, and never materializes anything. `treeSpace(workspace, run)` returns a
working tree for what needs the project's code (publication, integration, execution), or refuses
with the state and the action.

| The run has | `runSpace` | `treeSpace` |
| --- | --- | --- |
| a ready copy | the copy (a `Workspace` with the same logical id, rooted at `tree/`) | the same |
| a durable record but a missing tree | its record root (a `Workspace` rooted at `record/`, `copyOf.treeless`); the tree stays reported as missing | refused, `run-copy` |
| been deleted (see *Lifetime*) | its record from the checkout or the default branch, read-only (`copyOf.deleted`) | refused, `run-deleted` |
| no copy | the project workspace: runs recorded before p9 and not migrated (completed, cancelled), and runs an IDE agent created there with `agdev core run create` | the same |
| a copy being created or damaged | nothing: the operation is refused with the problem, naming the run | refused |

A copy that cannot be used is never replaced by the project tree's snapshot
of the same run, and reading never creates, repairs or restarts anything.
The logical workspace (registry id) of a copy is its project workspace's.
Its physical root is the copy. `agdev core` run in a copy finds its workspace by the
usual rule (the copy is inside the registered workspace's folder).

## Identity and branches

| Fact | Form |
| --- | --- |
| Run identity | project id + workflow id + run id (as in runs.md) |
| Run branch | `wfe/<project>/<workflow>/<run>` in every repository the run owns |
| Integration target | each repository's default branch on Gitea for a published copy (improve_wfrun p1); for a copy made from the workspace, the branch the workspace had checked out (a detached submodule: its remote's default branch) |

The project id in the branch keeps runs of different projects apart in a
repository they share (a study, a wedo).
The run id keeps runs of different installations apart in a project they share
(shared_remote p1, [summon.md](summon.md#shared-remote-one-repository-for-several-installations-shared_remote-p1)):
an explicit run name there must begin with `run-<slug>-`.

**Allocation.** A run number is reserved under the workspace's allocation
lock (`server/lock.ts`) by creating the run's folder and manifest. The next
number (`run-<slug>-NNN`, the installation's slug; docs/runs.md) is one past this installation's highest that
is recorded in the project tree
(`devdocs/runs/<workflow>/`), held by a copy, or named by a run branch that
Git knows (local, or `origin/…` as last fetched). Two requests never get the
same number. A request's receipt is kept in the manifest: the same request
finds its run again, finished or not.

## What a copy is made from

**Published (improve_wfrun p1)** — every run a host with Gitea creates for an
execution host (a person's or conversation's request, a submission, a
delegation's child):

- The root starts at the **resolved root commit of the project's published
  source** ([runs.md](runs.md), *Definition snapshot*), the same commit the
  definition is read at. `copy.json` has `baseFrom: "published"` and `source`
  (`project`, `repository`, `branch`, `commit`, `selector`).
- It is cloned from the access cache (`<area>/.local/access-cache/`,
  [access.md](access.md)), and **every** submodule the revision pins is
  initialized at its gitlink, nested ones too, whether or not the workspace has
  it checked out. A submodule that cannot be read (outside this Gitea, its pin
  on no branch) stays uninitialized with its `problem`; a definition binding it
  is refused.
- **Integration targets** are each repository's default branch on Gitea, never
  the workspace's checked-out branch. Per-binding policies (`integrate:
  if-unchanged`) are unchanged.
- The same request (receipt) keeps the revision its copy was reserved with: a
  creation interrupted after the reservation and retried after the default
  branch moved on still uses the reserved commit for definition and code.
- Run numbers also count the run folders of that revision and the run branches
  in the root's access cache.
- Nothing in the workspace is read for content, fetched into or changed.

**From the workspace** — only where no published source exists (a host without
Gitea), and for reconstruction:

- **The committed project, never the person's uncommitted edits.**
  - The root starts at the project workspace's `HEAD`.
  - Results integrated from other runs' copies reach the remote, not the
    workspace. So the workspace's branch upstream is fetched first (best
    effort). When the workspace is only behind it, the copy starts at the
    upstream commit instead. The manifest's `baseFrom` says which.
  - A workspace with commits of its own that are not pushed keeps its
    `HEAD`.
  - Each initialized submodule starts at the gitlink that commit records. A
    commit the workspace has and its remote does not is taken from the
    workspace. A gitlink the workspace lacks is fetched from the submodule's
    remote.
  - Nothing in the person's workspace is changed.
- The **definition** the run follows is read from the project workspace and
  frozen into the run folder; `definition.source` says `workspace` (runs.md,
  *Definition snapshot*).
- **Remotes.** Every repository of the copy has the project's own `origin`
  (the root's remote, each submodule's remote), not the workspace it was
  cloned from. A copy pushes nowhere but its run branches (see runs.md,
  *Publication*).
- **Submodules** use the standard layout (`.git/modules/…` under the copy's
  root). Each one the workspace has checked out gets the run branch at its
  base gitlink. A submodule the workspace has not checked out stays
  uninitialized. A **nested** submodule (a submodule's own) is treated the
  same way (project_migration p6 ex1): when the workspace has it checked
  out, it gets the run branch at the gitlink its parent's base records, and
  it is published and integrated like any other repository of the run. A
  backend superproject whose submodules carry the work is therefore one
  binding, and its gitlinks are the pins integration records.
- **Git configuration** is the copy's own (`.git/config`: remotes, submodule
  URLs). Identity and credentials come from the host's environment as for
  every other Git operation here.
- **Local resources.** The files the project declares in `workspace.run-files`
  (regular files, up to 16 MiB each) are copied from the project workspace to the
  same place in the run envelope and listed in the manifest (`local`). Nothing else
  of the project workspace is copied or shared; a run that needs more reads it
  from `$AGDEV_PROJECT_WORKSPACE` by name, and its absence is that run's problem.
  Git ignores `.local/` in the copy (`.git/info/exclude`) only so that transport
  leftovers (a worker's forwarded files) are never committed. Ignored files, environments and
  generated data are never preserved by commits; they stay in the copy, which
  is kept (see *Lifetime*).

**Creation is idempotent.** `prepareCopy` reserves, then `materialize` makes
or finishes the copy: a clone that did not finish is removed and made again,
an existing branch is kept as it is (its commits are the run's saved work),
and a finished copy is returned unchanged. Its manifest says `creating`
until the last step and `ready` after it. An interrupted creation is finished
by the same request, under the same run number.

## The manifest (`copy.json`)

```json
{
  "schema": "ag.wfe-run-copy.v1",
  "project": "jevlab", "workspace": "jevlab", "workflow": "experiment", "run": "run-002",
  "branch": "wfe/jevlab/experiment/run-002",
  "state": "ready", "created": "…", "ready": "…", "receipt": "request:…",
  "repositories": [
    { "path": ".", "kind": "root", "initialized": true, "base": "<commit>", "branch": "wfe/jevlab/experiment/run-002", "target": "main", "url": "<remote>" },
    { "path": "study/study-x", "kind": "submodule", "initialized": true, "base": "<gitlink>", "branch": "wfe/…", "target": "main", "url": "<remote>" }
  ],
  "local": ["localenv.md"]
}
```

It never leaves the host, but it still holds no credentials. What the run
records about its storage is portable: `run.json` `storage` (from
`run.create`) has the branch and, per repository, `path`, `base`, `branch`
and `target`, with no paths on this host and no URLs.

## The workspace and the published source (improve_wfrun p1)

The registered workspace is the editing area. Its age, its local commits and
its uncommitted changes do not decide which workflows exist or what a run
follows. How it relates to the published revision is read, never assumed
(`server/workspaceSync.ts`; `agdev core workspace status`, Developer details in the editor's Workflows card):

- per repository (the root and every submodule the published revision pins):
  `same`, `behind`, `ahead`, `diverged` or `unknown`, with counts, decided from
  commits a side is known to have (the access cache holds every Gitea branch);
  uncommitted changes are counted apart; `atCommitted` alone is never the
  relation;
- the situation in a sentence and the next action (`none`, `sync`,
  `resolve-by-hand`).

Viewing, editing, trying and applying a workflow do not use the checkout
([drafts.md](drafts.md)); drafts live in `<area>/.local/wfe-drafts/`. A checkout
remains the working area for whoever chooses to work in one, and the base a
run's copy is cloned beside.

**Synchronization is optional** (`agdev core workspace sync [--dry-run]`, Update workspace
in Developer details). It only fast-forwards: the root on the published branch,
clean and only behind; each submodule whose pin moved, clean and at its old pin
(a branch is fast-forwarded, a detached checkout moved to the pin). Anything
else is refused with the concrete reasons and nothing changes. State is read
again before each change; nothing is stashed, reset, merged or rebased. Each
repository's step is reported (`moved`, `refused`, `failed`, `unchanged`); after
a partial update the named repository is fixed by hand and sync runs again,
continuing from what already moved.

**The service runs it by itself** (update_from_parent p3): the follow timer (every
5 minutes, on every installation, whether it follows anything or not) runs this
synchronization for every registered project's workspace after its follow
checks. A workspace that is clean and only behind arrives at its published branch
without anyone asking; anything else is left as it is and shown where it always
is (Developer details, `agdev core workspace status`), and said once in the service log
per reason. `WFE_NO_FOLLOW=1` turns the timer off, this included.

A workspace nothing has changed for is cheap on that pass (idle_cost_watch p1,
`server/workspaceSweep.ts`). After a full comparison finds it settled (at the
published revision in the root and every checked-out submodule), later passes
read only the root repository's published default branch and tip (`git ls-remote
--symref`, once per root and pass; nothing is fetched into the access cache) and,
locally, the git directory, symbolic HEAD and commit of the root and of each
submodule path the published revision pins. When all of them are as they were, the
workspace is skipped. Anything else runs the full synchronization above: a moved
tip (an integration, an external push, a renamed default branch), a checkout
moved, switched or newly initialized by hand (also one moved *behind* while the
tip stayed), a cheap read that failed, and every workspace the last pass left
blocked or partly updated, so cleaning or committing it lets the next pass
continue. What was settled is remembered only by the service process; after a
restart every workspace is compared in full once. One synchronization per
workspace runs at a time across processes: the timer skips a workspace another
one holds and looks again on its next pass; a followed repository that moved
synchronizes its project's workspaces at once and waits for that lock. The
5-minute bound for finding an external push or a local change is unchanged;
manual `agdev core workspace status`/`sync` (and `--dry-run`) always compare in full.

## One live record

The durable `run.json` is the run's only writable record, and the run's lock
is taken on it. A copy of it that reaches a branch (a publication, an integration, or
a run recorded there before p9) is a **snapshot**: it is never written and
never read as the run's state while the run has a copy.

## What a run commits (controllable_run p1, `server/runrecord.ts`, `shared/runSummary.ts`)

What a run leaves in the repository is its record mode, resolved at creation
(controllable_run p4) from, in order:

1. the workflow's `record.repository` ([contract.md](contract.md));
2. the project's `record.repository` in `project.yaml`;
3. the installation's `<area>/record.json`, `{"repository": "documents"}` (a file
   that names no mode refuses run creation until it is fixed);
4. otherwise `all`.

The run freezes it as `definition.record`, with `definition.recordFrom`
(`workflow`, `project`, `installation`, `builtin`); runs created before p4 carry
only a non-`all` mode, and absent reads as `all`. A later edit of any of the three
does not change a run in progress. The run's brief names the mode in force and what
it commits; so does `agdev core run show`. `execution.copy: none` still requires the
workflow itself to declare `none`. `stageRecord` applies the mode at every
publication and integration, after the project's ignore rules:

| Declaration | Committed of `devdocs/runs/<wf>/<run>/` |
| --- | --- |
| `all` | the whole folder |
| `documents` | prose (`*.md`, `*.txt`) outside `definition/` and `context/`, including a presentation's `review.md`; each presentation's `manifest.json` (names, sizes, digests); the shared input and output manifests (`inputs/i<n>.json`, `outputs/o<n>.json`); and `summary.json` written from the live record at staging. `definition/` only when no commit holds its bytes (a trial, a workspace source, an adjusted run). No `run.json`, no `context/`, no presentation `content/`, `files/` or other outputs: they live as long as the envelope. A result that must last longer is published to a shared area by the run (`agdev core run publish`, [shares.md](shares.md)) and named in its report |
| `none` | nothing |

What a declaration excludes and a branch already had is removed from that branch
at the next publication. `summary.json` (`ag.wfe-run-summary.v1`) says what the run
was and how it ended: project, workflow, run, the declaration, created / started /
ended / updated / seq, execution state, cancellation, the input's metadata (not its
words), the executor, the definition by reference (root, source repository and
commit, sha256 of each bundled file, method, number of revisions), the catalog by
reference (state, sha256, repository, commit), each node's state, outcome text and
failure, the decisions, the number of recoveries, whether it was integrated, and
(p4) the outputs it published to a shared area (id, reference, title, candidate,
digest, count, bytes).

**After the envelope is deleted** (p4). A `documents` run is read from its committed
documents and `summary.json`, else from its tombstone: `agdev core run show` prints the
summary, the committed files and the shared outputs; the web run view shows the
summary card with its *Shared data*; a committed document is opened by its
run-relative path (`presentations/p1/review.md`). A delegated child that commits no
`run.json` keeps its envelope until its parent has taken in its end (the discard
judgement names the delegation), since its end is relayed from the live record only.

Under `none`, a publication with no change of the project's own files makes no
commit and pushes no run branch (checkpoint `nothing`); integration reads a run
branch that was never pushed and is still at its base as unchanged (`already`), so
the run is published and integrated, and discarded on time.

Fixed, whatever the declaration: the live record (`run.json` in the envelope) is
never lost while the envelope exists; a publication never commits a file the
declaration excludes; a failed or interrupted run keeps its envelope by the rules of
*Lifetime*.

## Runs without a copy (controllable_run p2)

A workflow that declares `execution.copy: none` ([contract.md](contract.md)) gets no
working copy: no clone, no run branch, no submodules. Validation requires
`record.repository: none` and no `editable` binding, since such a run can neither edit
nor commit. The run freezes it at creation as `definition.copy: none`.

- **Envelope.** It is reserved and numbered as usual (`copy.json` with `"copy": "none"` and
  `repositories: []`). It holds `record/` with the run folder and the project's declared run
  files, and nothing else. `run.json` has no `storage`.
- **Where it works.** The attempt's working directory is the record root `record/`. So
  `devdocs/runs/<wf>/<run>/` is the run folder there, as in a copy, and Git fails there
  instead of finding the workspace above. `$AGDEV_WORKSPACE` is the envelope. Guides are
  read at the published revision the run was created from (`definition.source.commit`).
- **Resolver.** `runSpace` gives the record workspace (`treeless` and `copyless`), and
  `treeSpace` returns it. A run whose copy went *missing* is still refused, as before.
- **Saving.** Every checkpoint is `nothing`. No integration is queued, and an acceptance
  or `agdev core run integrate` answers that the run has no copy by declaration. The discard pass
  deletes the envelope after its keep and writes the tombstone (with its summary). There
  is no branch and no worker copy.
- **Placement.** Only a local worker of the coordinator performs such a run. Creation on a
  remote placement is refused (`copyless-remote`), and a job assigned to a remote worker
  is dropped with the reason.

## Reconstruction

`agdev core runs index --rebuild` reconstructs a missing manifest from the copy
itself. The run branch it has checked out must name this folder's workflow
and run, and its `run.json` must name the same project. Base commits and
targets come from the run's recorded `storage`. Nothing is cloned, checked
out, restarted or deleted. A copy whose repository is gone stays reported,
together with the branch that holds its saved work. Without `--rebuild` the
index is only read.

## Lifetime (fixes/longtask_board p3, `server/discard.ts`, `server/discardPass.ts`)

A run's folder is temporary. When the run is finished — completed or cancelled,
its work published and its integration done — the whole folder
`.agdev/runs/<wf>/<run>/` is deleted 24 hours after its record last changed, or
after the workflow's `execution.keep` (`<n>h` or `<n>d`, 1 h to 30 d, read from
the workflow's current definition). The tree, the record copy, the run files and
outputs in the envelope, the copies on workers and the run's branches on their
remotes go with it. Nothing is archived and nothing restores a run: a redo is a
new run. What must outlive the run is the run's own duty: commit it (checkpoints
and integration put it on the default branch; of the run's own folder only what its
record mode commits, *What a run commits*), or publish it to a shared area (`agdev core run
publish`), before the run ends. Every run's brief says so, naming the mode in force.

- A finished run whose checkpoint or integration failed or conflicts, or that
  something still needs (an open attempt, a queued job, an available
  presentation, an open review, a process working in its folder), is kept. A
  refusal older than a day is a problem of its workspace: `discard-refused`.
- A hold on a finished run does not keep it. A run waiting for a person is never
  deleted by age.
- An unfinished run held `interrupted` (only recovery could move it) whose record
  has not changed for 14 days is deleted, and so is a copy whose creation never
  wrote a record (14 days) or is still `creating` with no job after an hour.

**The pass.** The WFE service deletes due runs once an hour (the first pass 10
minutes after it starts): one run at a time, 5 s apart, at most 20 a pass,
skipped while the one-minute load is above 0.75 × CPUs, stopped when a refresh
of the observation took over 5 s. A due run that was refused is tried again only
when its manifest or record changes. `<area>/.local/discard-pass.json`
`"enabled": false` turns it off (it survives a release), and so does
`WFE_NO_DISCARD_PASS=1`. `agdev core runs discard [--dry-run] [--limit <n>]` runs one
pass by hand; `agdev core run discard <run>` deletes one finished run now, whatever its
keep; `agdev core runs storage` shows each folder's keep, due time and refusal.

**How.** Under the run's lifecycle and record locks, the run is judged again; its
tombstone is appended to `.agdev/runs/<wf>/.deleted.jsonl` (when, by whom, why,
its last state, its branch); the folder is renamed into `.agdev/runs/.deleting/`
(no listing reads it, so no reader sees half a run) and removed; each remote
worker that ran it is told to remove its copy; then the run branch of every
repository the copy owned is deleted on its remote, with the workspace's refs of
it. A branch that cannot be deleted is logged, not retried.

**Run numbers.** `.agdev/runs/<wf>/.last` holds the highest number given, so a
deleted run's number is never given again, even when no record, folder or branch
of it is left. Tombstones count too.

**Reading a deleted run.** By name, a deleted run reads from its record in the
project's checkout, else from the default branch as last fetched (extracted once
into `.agdev/runs/.deleted/<wf>/<run>/`), read-only: every write is refused as
`run-deleted`. Without a record anywhere, the run view says it was deleted, with
its tombstone. A run whose declaration was `documents` or `none` has no `run.json`
there: its tombstone carries `summary` (the same shape as `summary.json`), and the run
view, the run list and a request's duplicate check read the committed `summary.json`,
else the tombstone's summary, saying which. The prose files of a `documents` run are
listed and read as before. The observation names it `source.state: deleted` (with its last
situation) and leaves it out of its full listing. agobserver closes its incidents
as `deleted`; signaller counts it as ended.

## Relocation (`agdev core runs relocate`, `server/relocate.ts`)

Copies made before improve_wfrun p2 keep their folder in the tree until moved, and the resolver reads them as before.
Relocation is explicit, once, and separate from any deletion.

- `--dry-run` lists what would move, what is blocked (an open attempt, a damaged copy) and changes nothing.
- It is refused while the executor reports. Stop the executor and the service (a lock's key changes with the real path, so
  writers must be quiet at cutover), then each run is moved under its lock; a worker's forwarded commands go
  through the stopped service and retry.
- Recovery copies come first (`<area>/.local/backups/p2-records-…`: consistent store copies, settings, refs, each manifest as it
  was); the journal is `<area>/.local/migrations/p2-records.json`.
- Per run: copy the folder to `record.staging`, compare every file, rename to `record/`, swap the tree's folder for the link, mark the
  index, stamp the manifest, remove the old folder. Unpublished documents move with it. Running again continues
  each run from where it stopped, and changes nothing that is done.
- Going back: a pre-p2 release cannot read relocated records (it finds a run folder link it does not understand).
  Moving folders back from `record/` into the tree by hand, after saving any newer events, is unverified.

## Migration (`agdev core runs migrate`)

Runs recorded in a project workspace before p9 move into copies of their
own, explicitly and only once (code: `server/migrate.ts`).

- **`--dry-run`** prints an inventory and writes nothing. For every run it
  lists the execution state, the hold, an open attempt, queued jobs,
  unpublished checkpoints, open presentations and the action:

  | Action | Meaning |
  | --- | --- |
  | `migrate` | It moves (or continues an interrupted move). |
  | `migrated` | It already moved. |
  | `keep-terminal` | It is completed or cancelled and stays in the project tree, read through the resolver as before. |
  | `keep-ide` | An IDE agent performs it, so it stays in the project workspace. |
  | `blocked` | An attempt is open, or the record cannot be read. |

  It also lists each repository's head and branch, and the uncommitted files
  of the project workspace outside run folders.
- **Preconditions.** It is refused while the executor reports (heartbeat
  younger than 45 s); claims stay paused until the migration is
  done. Before writing, it takes host-local recovery copies in
  `<area>/.local/backups/p9-migrate-<time>/`:
  - consistent copies of `exec` and `present` (`VACUUM INTO`; until
    cluster_teamwork p5 also the Zulip notifier's and intake's stores);
  - the area's settings;
  - each workspace's refs, heads and uncommitted files;
  - the inventory.
- **What it does, per run.** The run gets its copy under its own id
  (`reserve` with `adopt`, receipt `migrate:<workspace>/<run>`). The copy is
  made from the committed project. The run's folder **as it is in the project
  workspace** is placed there, including records that were never published.
  `run.relocate` then records its storage.
- **What does not change:**
  - nodes, questions, answers, holds, decisions, receipts and jobs;
  - nothing is queued, resumed or announced (`run.relocate` is not a
    coordination event);
  - what the run published before stays on the shared branches, and those
    commits stay intact;
  - checkpoints keep the mode they were made with: an old one still
    publishes the project workspace's branches when retried, never the run
    branch.
- **Not attributed by guess.** Uncommitted files of the project workspace
  outside run folders are reported with their paths and left alone.
- **Restartable.** The journal is `<area>/.local/migrations/p9.json`.
  Running the migration again continues each unfinished run from its last
  step, and a copy reserved before a crash is finished rather than made
  twice. A finished run is not touched again.

## Renaming a project

`agdev core rename-project <from> <to> --repository <name>` renames a managed project on this host
(`server/renameProject.ts`). The Gitea repository is renamed first, by its id, so history and
numeric bindings stay. Writers are stopped first. `--preview`
changes nothing; a journal in `<area>/.local/migrations/` makes a repeat continue.

- **A run keeps its creation identity**: uid, branch, creation hash, frozen definition and source.
  Its current project moves through `run.rename-project`, which records `createdAs`.
- **Stores and settings follow the current project**: the execution, delegation and conversation
  stores, `submitters.json` workflows and `workspaces.json` projects. Receipts, sent content, message
  text and hashed snapshots stay. (The retired Zulip notifier's and intake's stores are not rewritten.)
- **The registry's `formerly`** resolves what existing records stored: a child's workspace in a
  parent's record, a parent's project in a child's, a committed snapshot. Routing, publication
  and new requests do not consult it, so the old name offers nothing new. A new run allocates a number above the existing copies.

## Converting a workspace

`agdev core workspace migrate <id>...|--all [--apply]` (`server/layoutMigrate.ts`) converts
old-layout workspaces in place. Without `--apply` it previews: run checkouts,
the dialogue store, top-level `.local/` files that move to the workspace
root, project folders that stay in `source/.local/`, uncommitted entries, linked
worktrees, session folders, presentation configs, and refusals (open attempts or
queued jobs). With `--apply`, journaled per workspace in
`<area>/.local/migrations/layout/<id>.json` and continued by running it again:

1. snapshot of refs, status and submodules; the folder is renamed into `<ws>/source/`;
2. `.local/wfe/runs` → `.agdev/runs`, `.local/character-dialogue` → `.agdev/character-dialogue`;
3. each run's `tree/` → `source/`;
4. top-level files of `.local/` → the workspace root (declare in `run-files` what runs need,
   and update their readers);
5. repairs: `git worktree repair`, absolute submodule worktree settings, the model
   harness's session folders (renamed to the new cwd's name, a link left at the old
   one), presentation configs (`config.json.before-layout` kept);
6. the snapshot must read the same; the envelope is marked ready.

Everything is a rename on the same volume: nothing is copied or deleted, and
uncommitted work stays. Undo is by hand in reverse order from the journal. Historical
records and reports are not rewritten.

**Sequence for an installation:** no open attempts; stop `agdev core`, `executor`, `observer`,
`watchdog` (`agdevctl stop …`); run `agdev core workspace migrate --all` (preview) and
`--apply` with the new release's `agdev core`; `agdevctl activate <commit>`. A release with
this layout must not serve unconverted workspaces for long: they read as unavailable
until converted (nothing is written to them).

**Conversion at service start.** The service converts what is left of the old layout
itself before it listens (`convertAtStart`, journal by `wfe service start`), so an
installation updated by its parent (`agdev core manage update`) converts during the update:
its lifecycle has drained attempts and stopped the executor, and no claim reaches a
workspace before the API answers. A workspace with open work or a failed phase is left
unavailable with its journal and the others are served; the next start or `wfe
workspace migrate` continues it. `WFE_NO_LAYOUT_CONVERT=1` turns it off.

