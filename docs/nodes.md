# Adding a node: a worker or an installation

agdev joins machines in two layers. Read this before adding a node, and choose
one layer for it.

## The execution layer: workers

One installation, the **coordinator**, owns the catalog, the run records and
the decisions. **Workers** lend it processes, disk and hardware: they claim the
coordinator's jobs, run agents in copies on their own disk and report back
([workers.md](../workflow_editor/docs/workers.md)).

- A worker has no projects, catalog, conversations or acceptance of its own.
- A worker does not work while it cannot reach its coordinator: its running
  attempt goes on, but it claims nothing new, and nothing it holds is moved
  elsewhere.
- A worker also keeps the coordinator's projects' **services** running: programs a project declares in its
  `project.yaml`, run from its default branch and outliving every run
  ([services.md](../workflow_editor/docs/services.md)). A project's page shows the node its runs are performed
  on and its services; Home can list the projects by node.
- A worker is light: one executor service and a release of agdev's code, no
  Gitea, web origin, Observer or lifecycle service. `agdevctl worker …`
  installs and updates it ([install.md](install.md#workers)).

## The installation layer: installations linked by messages

An **installation** has its own identity, stores, catalog and acceptance.
Installations are linked by messages: delegation between them
([peers.md](../workflow_editor/docs/peers.md)) and the cluster directory
([cluster.md](../workflow_editor/docs/cluster.md)). They may differ in style
and purpose, belong to different owners, and keep working alone when the
others are gone.

Each installation costs a full set of services, its own updates and the
synchronisation of whatever it shares with the others.

## The choice

A node is an **installation** when it must keep working without the parent,
belongs to another owner or purpose, or exists to try agdev itself (a clean
install, a candidate release).

Every other node is a **worker**. Sharing the coordinator's catalog and its
goals is the sign of a worker: if the work on the node is the coordinator's
work, the node is the coordinator's worker.

## One role per node

A node is a worker or an installation, not both. A host that runs an
installation and a worker of another installation at once is in a migration
from one role to the other, and is named as such where it is recorded, until
one of them is retired.

## Turning an installation into a worker

An installation whose work is the coordinator's becomes a worker in four steps
(double_layer_network p2). Nothing is deleted on the way.

1. **Inventory.** On the installation: its projects and which of them hold
   work found nowhere else (runs, branches, conversations), open requests and
   delegations with its peers, unpushed commits, offers in its `cluster.json`.
   Ask the owner which projects to keep and which to drop.
2. **Move what exists only there.** Each kept project goes to the coordinator
   with every branch, its run records and the conversations that made it,
   and names the future worker as its `execution.node` when it needs that
   host's hardware. One run there proves the move.
3. **Retire and keep.** Remove the installation as a peer (`wfe peer unlink
   --remove`; the directory drops it), and whatever pointed at it (watch
   checks, link settings, examples); stop and disable its services and
   containers with no restart, and keep its root and volumes until the owner
   says they may go.
4. **Install the worker** on the host (`worker add` on the coordinator,
   `worker-host install` there; [install.md](install.md#workers)). The install
   checks the host first: Node, uv, git, Python, lingering, the agent harness
   logged in, the shares answering, the coordinator and its Gitea reachable
   with the join file's tokens.

## How workers follow releases

A worker pulls; the coordinator never reaches into it. Its follower (a
timer, every three minutes) compares its release with the coordinator's,
builds a new one beside its own while it goes on claiming, then claims
nothing new and switches once no attempt is live. An attempt whose agent has
ended does not hold the switch: what it still owes (its end, a checkpoint, an
upload) is done by the new release. Work that keeps arriving cannot postpone
an update, and an update never ends an attempt.

What the owner sees, in `GET /api/workers` and on Home's *Execution nodes*:
a node whose release is not the coordinator's, and why — `building`,
`switching … waiting for <attempt>`, `build failed: <reason>` (it stays on its
release and claims, and tries again at the coordinator's next release), or
`pinned` by its operator. A worker behind for three hours is told to the owner
once by the coordinator's watchdog. The operator can still `update` (and
`--now`, switching while attempts are live) or `switch` back, which pins.

## While the coordinator is away

Tried with the coordinator's services stopped for five minutes, twice, with
attempts open on two workers:

- **Continues:** the agents, in their own copies.
- **Fails at once, with the reason:** each forwarded `wfe` command ("the
  coordinator … cannot be reached"); an agent told to go on goes on.
- **Waits:** heartbeats, log shipping, end reports, checkpoints and claims;
  the executor retries with a growing wait and says a repeated failure once a
  minute.
- **After it returns:** the workers are `available` within seconds, an attempt
  that ended meanwhile is recorded from its exit file within seconds, its
  checkpoint published, every log complete. No repair, no rerun, nothing for
  the owner to do. The coordinator's own watchdog stops with it, so its
  absence is not itself alerted.

## Two forms of a second installation (double_layer_network p5)

A second installation of the same owner takes one of two forms:

| Form | Its catalog | What it takes from the other | Fits |
| --- | --- | --- | --- |
| **Standalone** | its own, for everything: braindumps, plan, node templates, shared workflows, manifests and their acceptance | **imports** on request: braindumps (`wfe catalog braindump import`), workflows and templates (`wfe summon … --from <url> --whole`), support projects at exact commits (its plan). One direction, pinned to a commit, recorded with its source, the copy its own; nothing follows the source afterwards | an installation driven by its own agents: a test bed, the disposable child, one that must keep working alone |
| **Member** | its own holds the plan only; braindumps, templates and shared workflows are the parent's, read-only (`cluster`, `"nodes": "cluster"`) | everything, live: the parent's catalog is read every minute | kept as it is, not extended; used by no installation since p5 |

A member cannot write what it needs: a braindump, a template, a manifest acceptance all have to be made on
the parent, by the parent's people and agents. That is why agdev-B, the child, is standalone
([mycatalog.md](../workflow_editor/docs/mycatalog.md#importing-from-your-own-catalog-double_layer_network-p5)).
Either form keeps the parent's management (`observe`, `update`) and the delegation the peers agree on.

A second installation is the **same owner's**: its Gitea owner is the parent's (`developer`, name, full name and
e-mail), not an account of its own (update_from_parent p1). Its catalog and projects are its own, but the
knowledge repositories it shares with the parent are **followed copies** whose home is the parent
([summon.md](../workflow_editor/docs/summon.md), *Follow*): they move forward by themselves when the parent's do,
and what a run on the child integrates into them is written to the parent's Gitea. There is no restriction on
what the child may write there; it writes with the owner's own token.

The **system projects** both hold (ponderer, signaller, curator, warden, aghangout) are followed **with merge**
(update_from_parent p2): each keeps its own `main` with its own runs (run ids carry the installation,
`run-b-…`), and the parent's `main` is merged into it by itself when the merge is clean; a conflict changes nothing
and reaches the owner as an alert (the child takes the parent's `[alerts]` route). What the child changes in such a
project goes to the parent only by an act, `wfe summon follow <repository> --give`. Nothing is carried by hand.

## The disposable child

The installation that exists to try agdev itself is thrown away and remade,
on a VM with one snapshot, `clean`: the OS prepared as install.md's *Before
you start* asks, nothing of agdev. It is the starting point of every remake and
the clean-install check (does the current source install on a host that never
had it). No other snapshot is kept: the child is used as it is and remade when
it is no longer wanted, never rolled back to a saved state (the owner, expo p1
ex2: keeping snapshots "to return to later" cost disk and decisions and was
not used). No snapshot beyond `clean` is made unless the owner asks for one, not
even before or after a phase of work (update_from_parent p3).

One routine on the parent (`install/agdev-child`, its inputs in a host file)
rolls the VM back to `clean`, installs from the parent's source at its active release as
install.md says, restores the model login from the credential inventory,
brings the summoner, links the child (the previous child's entry removed: the
parent keeps one child), makes it a candidate, proves both layers (a request
answered over the link, a worker run on the child) and imports its list from the
parent's catalog. It says the minutes of each part; a
remake from `clean` takes about twelve. The
child's identity is new at each remake; nothing on the parent keeps the old
one. A disagreement between install.md and the host is corrected in
install.md: that is the check's product.

The disposable child is **standalone**: the routine makes it no member (it names no `cluster` and leaves the
node templates the installer seeds). What it should hold of the parent's catalog — support projects,
workflows and templates, braindumps — the routine's `import` phase takes from a list in its inputs, at one
commit of the parent's catalog ([install.md](install.md), *A child's catalog*; double_layer_network p6).

**A project's source is the same on every installation** (double_layer_network p6). A project names an
execution node only when it needs that node (a GPU, a display); without the name each installation's default
runs it, and a lane needs no node name. A project's service reaches the core through `AGDEV_CORE_URL`, which
every installation gives every service and run (`present.json` `answerBase`), and other services through
`api/services`, never by a host or port written in its files. A name the installation lacks is refused with who
named it and which nodes there are.

## Linking a second cluster

A cluster of another owner and style links to this one through the
installation layer only; nothing of the execution layer crosses (workers serve
one coordinator, in one cluster). What it needs, from the link's contract
([peers.md](../workflow_editor/docs/peers.md),
[management.md](../workflow_editor/docs/management.md),
[cluster.md](../workflow_editor/docs/cluster.md)):

- **An installation of its own** with an instance id, reachable over HTTP at
  its WFE API, and agdev's link (`peer/2` over HTTP) in its release.
- **Two peer entries**, one on each side, naming each other's id and endpoint,
  with what each may ask the other (`request`) and what each takes
  (`accept`, project/workflow pairs). Nothing else is shared: catalogs,
  styles, stores and owners stay apart, and each side decides alone whether
  to accept a request.
- **Work credentials**, each issued by its receiver and carried by the owners
  over a route they trust. A credential authenticates its holder for
  envelopes only.
- **No management**: `parentage` none, no `grant`, no `manage`. Updates and
  observation belong to the owner of each cluster; a peer never updates the
  other.
- **Optionally the directory**: each side may consult the other's
  advertisement to see what it offers.

The result of a delegated request comes back as a commit and a manifest that
the asking side can verify (`wfe delegate verify`), so trust in the other
cluster's work rests on what it published, not on access to it.
