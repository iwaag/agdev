# Installing and operating an agdev installation

An installation is one agdev: its WFE, executor, Observer, watchdog, web origin and
lifecycle service on one host, with a Gitea. The core (WFE, executor and its
agents, Observer, watchdog) runs natively from an installed release, under systemd on
Linux or as the user's LaunchAgents on macOS. The web origin (nginx) runs in Docker.
Gitea is either the installation's own, in Docker, or an existing service it attaches to
([Attached Gitea](#attached-gitea)). People work with it through WFE's conversation and run views; the
owner's alerts go to a destination of their own ([Alerts](#the-owners-alerts)). There is no chat
service: Zulip was retired.
Everything specific to it comes from one input file and is generated under its root;
nothing here names a host. On Linux, run agents inside a VM dedicated to the installation:
the VM is their isolation boundary.

Before adding a node, decide whether it is an installation or a worker of an existing one:
[nodes.md](nodes.md). A worker is installed with `agdevctl worker …` ([Workers](#workers)).

Requirements: a host name that browsers, the host and its service accounts resolve, Docker,
and Python 3.11+ for `agdevctl`. Linux x86-64: `install/prepare-host` (root) installs Docker,
system packages and the pinned Node, uv and Claude Code at versioned, root-owned paths.
macOS: see [macOS](#macos-launchd); the tools are the user's own and `[tools]` names them.

## What goes where

| Thing | Place | Owner |
| --- | --- | --- |
| Inputs | `instance.toml` (see `install/instance.example.toml`) | root |
| Display name, parent, Boast links, Catalog links (generated into `area/site.json`) | `[display]` in `instance.toml` | root |
| Instance id, generated Compose env, service env files, the installed `agdevctl` and clock gate | `<root>/config/`, `<root>/config/install/` | root |
| Secrets | `<root>/config/secrets/` (mode 0700), `compose.env` (0600) | root |
| Operating area: registry, stores, area configuration | `<root>/data/area/` | core account, group-writable |
| Workspaces (projects), with their run copies and records | the project root: `[projects] root`, default `<root>/projects/`; may be another volume | core account |
| Source checkout the operator installs from (optional) | `<root>/source/`: never what runs | the operator |
| Service logs (macOS) | `<root>/logs/<service>.log` | the user |
| Releases and the `agdev`, `agdev core` launchers | `<root>/data/area/service/`, `bin/` | build account, not group-writable: a run does not edit what runs by accident |
| Executor and WFE state, Gitea credential | `<root>/data/state/{agautolab,gitea,system}/` (0700) | core account |
| Observer state | `<root>/data/state/agobserver/` (0700) | monitor account |
| Alert spool and its destination credential | `<root>/data/state/alerts/` (2770) | monitor account |
| Shared area for message files and published outputs (`agshare`) | `<root>/data/share/agshare/` (standalone), or the parent's NFS export mounted at `/mnt/agshare` ([storage.md](storage.md)); outside the area | core account |
| Update requests, outcomes, clock status | `<root>/data/lifecycle/` | root; core group writes `requests/` and `status/` |
| Model harness login and caches | the core account's home; survives releases and restarts | core account |
| Source bundles (the core's) | `<root>/bundles/`; a removal keeps them | root |
| Who fills the core's roles, from the applied summonplan | `<root>/data/area/roles.json` (`agdev core summon status`); the catalog (`<owner>/mycatalog`) on Gitea holds the plan | core account |
| Mirrors of summoned sources, the apply journal | `<root>/data/area/.local/summon/` | core account |
| Pages the web origin serves: role releases, local views | `<root>/data/area/{hangout,editor-page,local-views}/` | core account |
| Gitea data | Docker volumes named `agdev-<slug>_*`, listed by `agdevctl inventory`; none for an attached service | Docker |

Accounts. WFE, the executor and its agents share one account, because the `agdev core` CLI that
agents run writes the same stores and Git copies as the service; separating them would
need broad permissions and protect nothing. Observer and the watchdog have their own: they
reach the area through the core group (`agdev core observe` opens the WAL stores) and keep their state and
credential private, so an agent cannot edit the monitor's records. The build account owns
releases and has no secrets. None of the three is in `docker`, `sudo` or `adm`; `init` refuses
one that is. Docker administration belongs to `agdevctl` and the lifecycle service, which run as root.
Services run with umask 0002, so the group can share the stores and nginx can read aghangout's release.

A release is code only: `area/service/releases/<core commit>/` holds the built WFE
and, under `system/`, the executor and Observer of the same commit with their own
environments and `install/` resources. `service/current` selects one for every service.
`RELEASE.json` records the commits and tool versions.

## Setup

### From GitHub, on a new Linux host

The shortest path, on the host itself. The installation's own Gitea then holds the core, and the
installation develops it from there. Tried once end to end: a Proxmox VM from the
Ubuntu 24.04 cloud image, 4 vCPU, 8 GiB, 64 GB disk, DHCP on the home LAN; about 5 minutes from
`apt-get` to a healthy core.

Before you start:

- an Ubuntu 24.04 x86-64 host (a VM is the agents' isolation boundary) with about 4 vCPU, 8 GiB
  and 60 GB free, and a user that can `sudo`;
- outbound access to GitHub, the Ubuntu archive, nodejs.org, the npm registry and Docker Hub;
- a Claude account for the model login (a browser on any machine is enough);
- a host name that the host itself and your browsers resolve to its LAN address. On a home LAN
  without your own DNS, mDNS (`<hostname>.local`, avahi, below) does it.

```sh
sudo apt-get install -y git python3 avahi-daemon libnss-mdns
# mDNS on the LAN interface only: otherwise avahi also answers with Docker's bridge address,
# and the host resolves its own name to 172.17.0.1
IF=$(ip -o route get 1.1.1.1 | sed -n 's/.* dev \([^ ]*\).*/\1/p')
sudo sed -i "s/^#\?allow-interfaces=.*/allow-interfaces=$IF/" /etc/avahi/avahi-daemon.conf
sudo systemctl restart avahi-daemon
getent ahostsv4 "$(hostname).local"            # must print the LAN address

git clone https://github.com/iwaag/agdev ~/agdev && cd ~/agdev
sudo install/prepare-host                      # Docker, packages, Node, uv, Claude Code under /opt/agdev-tools
sudo mkdir -p /srv/agdev/config                # the installation root; any path
sudo install/make-bundles --core . --out /srv/agdev/bundles
sudo cp install/instance.example.toml /srv/agdev/config/instance.toml
sudoedit /srv/agdev/config/instance.toml
```

In `instance.toml`, change:

| Key | To |
| --- | --- |
| `slug` | a short name, e.g. `g`; it scopes units, containers and volumes |
| `root` | `/srv/agdev` (the folder above) |
| `public_host` | the name above, e.g. `<hostname>.local` |
| `[owner]` `name`, `full_name`, `email` | the Gitea account `provision-gitea` creates for you; it owns the repositories (the email is only Gitea's) |
| `[owner]` `person` (optional) | the installation's one person, as pages and records name them (`conversations.json` `person`); default `name` |
| `[execution]` `timezone` | yours, e.g. `Asia/Tokyo` |
| `[display]` `name` | what the pages call this installation |

Everything else can stay: the ports, the accounts (created by `init`), and `[tools]`, whose paths
are the versions `prepare-host` installs (its last lines print them; change them only if they
differ). Leave `[source]` out: the core is built from `<owner>/agdev` on this installation's Gitea,
which `import-sources` fills from the bundle. Leave `[alerts]` out unless you have a Slack bot
token; without it, owner notices are kept, unsent, in the Observer's outbox (its health record
counts them). `pyagag`, the one external dependency, is fetched from GitHub when the release is
built. Then, still in the clone:

```sh
C=/srv/agdev/config/instance.toml
sudo install/agdevctl --config $C init         # installs its own copy into /srv/agdev/config/install/
A="sudo /srv/agdev/config/install/agdevctl --config $C"
$A up infra && $A provision-gitea && $A import-sources && $A area-init
$A activate main                               # builds the release from this Gitea, starts everything
$A install-lifecycle
$A status                                      # every service running; urls
# the model login, once, as the core account (follow the URL it prints in any browser):
sudo -u agdev-exec -H env PATH=/opt/agdev-tools/claude-2.1.302/bin:/opt/agdev-tools/node-v24.22.2/bin:/usr/bin:/bin claude auth login
$A bootstrap-projects --dry-run && $A bootstrap-projects      # the summoner arrives
```

The core starts headless: it has no browser page of its own (purify_agdev p2). The CLI is
`W="sudo -u agdev-exec /srv/agdev/data/area/bin/agdev core"`; the API answers at
`http://<public_host>:8082/wfe/api/` (and on the service port, `/api/`). Gitea is
`http://<public_host>:<gitea port>/` (`[ports] gitea` in `instance.toml`, default 8080; the owner's password is in `/srv/agdev/config/secrets/gitea_owner_password`).
`/wfe/` answers 503 naming the `editor-page` role and `/hangout/` the `conversation-page` role until
projects fill them. From the CLI: write what this machine is for in the system context, then request
`summoner/propose` with your wish, which can include the pages (the editor page: project `agdevgui`,
`editor-page`; the conversation page: `aghangout`, `conversation-page`):

```sh
$W context set system <block> --base new --by <you> < what-this-machine-is-for.md
$W request propose --workspace summoner --author <you> --request /tmp/my-wish.md   # prints the run: propose/run-…
$W run show <run> --workspace summoner      # after a few minutes: "Waiting · Your answer", question q1
$W run answer <run> q1 --answer agree --by <you> --workspace summoner   # or 'change …', 'decline'
$W summon status               # once the run is completed: the roles and what each deployed page serves
```

Put the files where the core account can read them (`/tmp`): it cannot read your home folder. `<you>` is the
installation's person (`[owner] person`, else `[owner] name`). `run show` shortens the question; the whole
proposal is `proposal.md` in the run's folder.

Once the plan's `editor-page` holder is applied, the WFE page is `http://<public_host>:8082/wfe/` and
everything below can be done there as well (*Context overview*, project **summoner** → *Request a run*).

To take a newer public core later: `git pull` in the clone, push it to `<owner>/agdev` on this
Gitea (`git push http://<owner>@<public_host>:8080/<owner>/agdev.git main`, the owner's password),
then `$A activate main`.

### The steps

```sh
# On a machine with the core repository: the core's bundle (projects are summoned, not bundled).
install/make-bundles --core . [--core-ref <rev>] --out <bundles>
# Transfer <bundles> to <root>/bundles, unpack the core's tree beside them and write
# <root>/config/instance.toml. On the host, as root:
install/prepare-host
install/agdevctl --config <instance.toml> init       # accounts, folders, identity, secrets, units
A="<root>/config/install/agdevctl --config <instance.toml>"
$A up infra
$A provision-gitea
$A import-sources
$A area-init
$A activate main      # builds and checks the release under the build account, starts the core and the web origin
$A install-lifecycle
```

Every step can be repeated after an interruption; what exists is kept. The installation
now holds the core only, and works: no role is filled yet (below). Then log the model
harness in as the core account and verify:

```sh
sudo -u <core account> -H env PATH=<claude bin>:<node bin>:/usr/bin:/bin claude auth login
sudo -u <core account> -H env PATH=<claude bin>:<node bin>:/usr/bin:/bin claude auth status
```

The stack works without this, but no agent can run. Finally, the projects arrive from a
summonplan ([core/docs/summon.md](../core/docs/summon.md)). A new
installation starts with the **summoner**, the one project the core refers to
(`install/bootstrap/summonplan.yaml`: its public URL and exact commit):

```sh
$A bootstrap-projects --dry-run   # no plan yet: the core's reference becomes plan <slug>; shows the one entry
$A bootstrap-projects             # the summoner is acquired, registered and obtained; it fills no role
```

Then say what you want. Write it down, for example "reproduce iwaag's development style
and start developing", and request the summoner's `propose` workflow with it, in the WFE page
(project **summoner** → *Request a run* → `propose`, once an editor page is deployed) or:

```sh
agdev core request propose --workspace summoner --author <you> --request <file>
```

To import the development style of a GitHub user who publishes `<user>/mycatalog`, naming the
user is enough: *Import a development style* on the Catalog page, or

```sh
agdev core summon style <user> --dry-run           # the catalog it would propose from
agdev core summon style <user> --author <you>      # requests summoner/propose with that wish
```

The run reads your braindumps, the installation's plan and the catalogs your wish points at
(`<user>/mycatalog`, `projects.yaml`; it knows `iwaag/mycatalog`), proposes a revised plan
with the reasons for each project, and asks you. When you agree, it adds your wish to your catalog
as a braindump, writes the plan and runs `agdev core summon apply`. The observer takes the recovery role
from `area/roles.json` at its next look; nothing needs a restart.

With a plan of your own instead:

```sh
$A bootstrap-projects --plan <summonplan.yaml> --dry-run   # what would arrive and which roles it fills
$A bootstrap-projects --plan <summonplan.yaml>
```

It creates or attaches the catalog (`agdev core catalog init`), writes the plan there as
`summonplans/<name>.yaml` and names it in `catalog.json`, then runs `agdev core summon apply`: each
`summoned` entry is acquired from its source into this Gitea at its commit (with history
and submodules), registered and obtained; the roles are recorded in `area/roles.json`, the
keys they own in `workers.json`, `conversations.json` and `submitters.json` follow, the
conversation page is deployed, and the Observer follows the recovery role in `roles.json`.
Without `--plan` it applies the plan `catalog.json` names, or, when it names none, the
core's reference above; repeating it continues an interrupted apply. A source that needs a credential to read takes it from `agdev-cred`
(an active `gitea-token` entry whose target is the source's origin).

Until a plan fills them, the roles are absent: no recovery (the Observer tells the owner),
one attempt per lane (no coordination), and conversations and the conversation page say
which role is not filled. No installation stays there: recovery and coordination are part
of normal operation. `agdev core summon status` shows who fills what.

## Operation

`agdevctl --config <instance.toml> status` reports native units, containers, clock state per
service, release, drain and last update. `stop [service…]`, `start [service…]`, `up infra|core|all`,
`inventory`. Native service logs: `journalctl -u agdev-<slug>-<service>`. The Compose file has
no core services, so no generic start can revive a containerized core beside the units.
Do not run Docker prune commands on a shared host; `remove` names this installation's resources exactly.

The web origin (`install/web/nginx.conf.template`) is the one address people use:

| Request | Served from |
| --- | --- |
| `/wfe/api/…` | the native WFE's `/api/…` through the container's host gateway (`agdev-core`): query strings, `Host`, `x-wfe-route: agdev`, unbuffered event streams, a 1 h read timeout and 100 MB uploads. The service port answers `/api/…` directly too. |
| `/wfe/`, its assets, `/wfe/RELEASE.json` | `area/editor-page/current/`: the release of the project filling the `editor-page` role (core [docs/summon.md](../core/docs/summon.md#roles)). Links are hash routes (`/wfe/#/ws/…`). Nothing deployed: 503 naming the role and `agdev core summon status`; the API and the local views still answer. |
| `/wfe/embed/graph.js` | the same release's embed module (`text/javascript`, `Cache-Control: no-cache`); a missing file is an error, never the page |
| `/wfe/local-views/<view>/…` | `area/local-views/<view>/`: this installation's own static pages, deployed by their owner (agdev-a: the catalog map, from its catalog's `views/catalog-map/`); a missing file is a 404 |
| `/hangout/` | `area/hangout/current/` (the `conversation-page` role) |

`area/hangout`, `area/editor-page` and `area/local-views` are mapped read-only as folders, so a release
switch on the host (a new `current` link) is served at once. `area-init` and every installation of the
Compose resources (setup, activation, a lifecycle update) create them with the core account as owner.

The executor unit has `KillMode=process`: restarting it leaves running agents alone and the
next executor adopts them (`agdev core exec adopt`). `stop` on the executor therefore does not stop agents;
a run's stop does, and `remove` kills whatever is left in the unit.

The executor's and Observer's settings (`data/state/agautolab/wfexec.toml`,
`data/state/agobserver/workflow.toml`) are written by `agdevctl` (`services-config`, setup, adoption),
not by an activation. Since agdev_core_redesign p4 they name `wfe = ["<area>/bin/agdev", "core"]`
and say where to look explicitly: the executor's `exec_store` (`<area>/.local/exec/exec.sqlite`)
and the Observer's `[policy] api` (`http://127.0.0.1:<wfe port>`); a worker's `wfexec.toml` names
`worker_area` (its root). Upgrade order: activate a release that reads these keys, then
`agdevctl services-config --restart` at an idle point (workers: their next switch, or
`worker-host agents --input <worker.toml>` from the selected release). Since p6 a file without the keys is not read through a launcher any more: the executor claims on
every pass and the Observer's policy watch stays off, each saying in its start log which `agdevctl`
command writes the setting.

Administration (agdev_core_redesign p5) calls the installed `<area>/bin/agdev core …` by path, never
`bin/wfe` and never PATH: lifecycle health (`agdev core version --json` as the core account,
`agdev core observe --json` as the monitor account; `health.cli` and `health.agdev` are that one
answer), bootstrap (`catalog init`, `catalog plan put|use`, `summon apply`), adoption (`workspace
relocate`), the release script's `healthy`, `status` and authoring (`agdev core setup`),
`agdev-child` (parent and guest) and `agdev-remote` (`agdev core gitea git -- push …`, the `agdev` beside
it in `bin/`, else plain git). A failing `agdev core` call is reported as such; nothing retries
through another command. Since p6 no `bin/wfe` is written; an installer-written one is removed on the next activation (A) or
`worker-host agents` (a worker); a file the installer did not write is left alone.

Recovery. With the service down, the installed tools still work without the core:
`config/install/agdevctl --config config/instance.toml status`, `logs`, `start|stop <service>`,
`services-config --restart` (rewrites the executor's and Observer's settings from the inputs) and
`scripts/wfe-release.sh status <area>` (`data/lifecycle/release-script.sh`). To go back to an earlier
working release, request it through the lifecycle like any other (`data/area/bin/agdev-update
request <full sha> --reason …`); a P4 or later release reads the same settings, so none need
rewriting.

`remove --confirm-instance <id> [--keep-evidence <folder>] [--purge-accounts]` disables and deletes
the units, then the containers, networks, volumes and `config`, `data`, `logs` of this
installation, and keeps `bundles`, the tools and, unless purged, the accounts with their homes
(model login, caches). Pulled dependency images stay. Run `export-sources` first: Gitea is the
development authority, and its current `main` is lost otherwise. Recreating is the setup
above; it generates a new instance id. Only `main` of each repository survives in the bundles
(see [What has been tried](#what-has-been-tried)).

## Where projects go

`[projects] root` (default `<root>/projects`) is where WFE creates and obtains workspaces
(`area/placement.json`, `core/docs/placement.md`). Under the root it is created;
elsewhere, for example another volume, it must already exist and is never created, so an
unmounted volume is refused rather than replaced by an empty folder. A marker file names the
area that owns it; another installation's root is a collision. Change it with
`agdevctl placement` after editing the input: what exists stays where it is until
`agdev core workspace relocate` moves it (a verified copy; the source is kept). Runs live inside
their workspace and move with it. Workspaces need not share a volume.

## macOS (launchd)

On macOS (`service_manager = "launchd"`, the default there) the installing user is the
installation: `core`, `monitor` and `build` in `[accounts]` must all name that user, and
`agdevctl` runs as that user without `sudo`. The native services and the lifecycle service
are LaunchAgents `com.agdev.<slug>.<service>` in `~/Library/LaunchAgents`, started at the
user's login (`RunAtLoad`) and restarted when they exit (`KeepAlive`); the executor's agent
has `AbandonProcessGroup`, so its agents survive an executor restart as with `KillMode=process`.
A written agent stays disabled until its service is first started. `stop` unloads a service
until the next `start` or login. Logs are `<root>/logs/<service>.log`. The clock gate reads
the kernel's NTP state (`ntp_adjtime`).

Boundary: there is no account separation. Agents, WFE, the monitors and the builds share the
user's account, its keychain (the model login) and its Docker. That is the accepted model of a
personal workstation for the services. Attempts can be separated from it on a Mac too, by execution identities
([Boundaries](#boundaries); fixes/ch0010 p3).

`[tools]` names the user's Node, uv and Claude Code folders, and `python` a Python 3.11+ folder
put first in `PATH` (the system `/usr/bin/python3` may be older). Persistence needs the user to
be logged in (automatic login after a power loss is the host's setting).

## Attached Gitea

`[dependencies] gitea = "external"` attaches to a Gitea that exists and is someone else's (an
existing installation's, or shared). Its inputs are explicit:

- `[gitea] url, owner, token_file`: `provision-gitea` checks that the token acts as `owner` and
  keeps a copy in `config/secrets`. It creates no account; `import-sources` imports nothing and
  only reports manifest repositories missing there.

`up`, `start`, `stop` and `remove` act only on this installation's Compose project, which then
holds only the web origin: an attached Gitea is never started, stopped or removed, and naming
it is refused. The core's `[source]` is independent of both.

### Git LFS, for ourway's save service

The core does not use Git LFS. The shared save/load foundation of the `ourway` project
(`save-load/` there) does: its service keeps the large files of saved documents as LFS objects on
the cluster's Gitea. A cluster that uses it needs LFS served by its Gitea:

- Gitea's Docker image starts with `LFS_START_SERVER = false`. Add
  `GITEA__server__LFS_START_SERVER=true` to the Gitea container's environment and recreate the
  container; Gitea writes `LFS_JWT_SECRET` into `app.ini` at that start. An owned Gitea
  (`install/compose.yaml`) does not set it yet; an attached one is changed by whoever runs it.
- Check: `curl <gitea>/api/v1/settings/repository` answers `"lfs_disabled": false`.
- The objects live under `[lfs] PATH` (`/data/git/lfs` in the image), in the same volume as the
  repositories: a backup of that volume holds them, and its free space is the limit for saved
  documents.

Done on the author's Gitea (1.27.1) on 2026-11-26 (save_load p1).

## The owner's alerts

**Alerts** reach the owner independently of WFE through `runtime/agdev_alert.py`, installed
with the lifecycle tool (outside releases):

```toml
[alerts]
route = "slack"
token_file = "<root>/config/secrets/alert_slack_token"   # a Slack bot token with chat:write
channel = "<the owner's DM channel or member id>"
```

`services-config` renders `<state>/alerts/alerts.json` and a private token copy for the monitor
account. The watchdog (Observer's and the executor's health, every 30 s), Observer's owner notices
and the lifecycle's update outcomes queue alerts there (`agdev.alert.v1`: instance, severity, event,
occurrence/recovery, time, text, evidence path); a transient failure stays queued with backoff, a
refusal stays visible and is retried hourly, nothing is dropped. `agdevctl alerts` shows the route and
what is owed (also in `agdevctl status` and the watchdog's `watchdog.json`); `agdevctl alerts
--diagnostic` sends one alert labelled as a diagnostic. Without `[alerts]` the watchdog, Observer and
the lifecycle only write their records (`watchdog.json`, Observer's store, `lifecycle/updates/`).

Who may submit work to WFE as a machine requester (Observer's recovery requests) is `<area>/submitters.json`;
which workspace a project's delegations and submissions go to when it has several here is
`<area>/workspaces.json` (`area-init` writes both).

`agdevctl render --out <new folder>` writes what the inputs make — service settings, units or
LaunchAgents, and a `summary.json` of the infrastructure and alert route —
without touching anything live: compare it with the running files before applying a change.

New-instance initialization (`area-init`, `bootstrap-projects`) writes fresh
area configuration where none exists. Continuing an existing installation's state on the same
Gitea is a different operation: [migration.md](migration.md).

## Two installations on one host

Each has its own slug, root, ports (`[ports]` web, wfe, the presentation range `present`, and
gitea when owned), Compose project, LaunchAgents or units, logs, locks (`WFE_LOCK_DIR` in
its state) and project root. `init` refuses a slug whose agents belong to another root and a project
root that another area owns, and refuses ports in use. Stopping, starting, updating or removing one
names only its own services.

## Time

Services that reason about time (WFE, executor, Observer, watchdog) start through
`install/runtime/entry.sh`, which gates on the kernel's clock status (`adjtimex` on Linux,
`ntp_adjtime` on macOS). Ordering a unit after
time-sync would prove nothing and could hold the boot target; here the unit counts as started and
holds nothing else up. While waiting each one writes why to its journal and to
`lifecycle/status/clock-<service>.json`, shown by `status`. The wait has no bound while time is
really unavailable; it is never unexplained. The lifecycle service also acts on no request until
the clock is synchronized. Gitea only stores time and is not gated. Observer and the
watchdog start 60 s after the gate so a boot does not read as an outage.

## Source

`[source] url` names the Git repository the core is built from. Without it, an installation builds from
`<owner>/agdev` on its own Gitea and is its own development authority. An installation built from another
host's repository names it instead (the main installation and its children: the canonical repository on the main installation's Gitea; a candidate: its
development host's) (`url = "http://<host>:<port>/<owner>/agdev.git"`, optionally
`token_file`, a path on the host, when that repository needs a credential to read). Its own Gitea then holds
no copy of the core: `import-sources` and `export-sources` skip it, so its
Gitea serves only its local managed work.

The lifecycle keeps a bare mirror of every branch of the source in `<root>/data/sources/core.git`,
fetched before each resolution. Update records carry `source` beside the built `release`.

Changing `[source] url` (for example to move an installation from one parent's repository to the canonical one): edit the
file; the lifecycle service restarts itself between updates to read it (older releases' services need
`systemctl restart agdev-lifecycle-<slug>`). Each fetch names the configured URL and prunes, so branches only
the old source had leave the mirror; the mirror's `origin` remote is not used. Copy the mirror first if
those branches hold unique work.

## Updating

A request names one exact commit; a branch name is refused, and a branch that moves later changes
nothing. From a run on the installation itself (the executor's environment names the lifecycle folder):

```sh
agdev-update request <commit> --reason <why>    # resolved to the full hash here; prints an id; then end your run
agdev-update status [<id>]
```

This adopts a commit on the installation the run is on, so it is the last step of a change that was
first tried on a candidate installation (next section). `agdev-update` also records `onBranch: main`:
the commit must be on `main` of the source, which makes the adopted release integrated work.

The request is a file; the lifecycle service (`agdev-lifecycle-<slug>`), outside the
replaceable runtime, performs it. It refuses a request for another instance id, then:

0. `awaiting-requester` (only for a request made from an attempt of this installation, which records
   `run` and `attempt`): the service waits until the requesting attempt has ended and the run, looked up in
   this installation's execution store by attempt id, has no other open attempt. The wait is bounded
   (6 hours, counted from the recorded `awaitingSince`, so a restart of the service resumes it and does not
   extend it); past the bound, or if the attempt is not in the execution store, the update ends `failed`
   with the reason. The open attempts waited for are kept in `awaitingFor`. Requests that arrive meanwhile
   stay as files in `requests/` and are taken in order after this one ends. A request without an attempt,
   including every request from another installation, skips this state.
1. `building`: fetches the source and checks that the commit is there (and on `onBranch` when the request
   names one). A request from an attempt retries within 5 minutes, because the run's work reaches the
   source only after its attempt ends; otherwise the update ends `failed` naming the commit, and nothing
   is built or switched. It then builds and checks that release under the build account, at low priority,
   with no Docker access and no area environment. A failure changes nothing in use and is recorded.
2. `draining`: holds `area/.local/exec/drain`, so the executor starts no new attempt (and the
   coordinator answers remote workers' claims with nothing), and waits for the open attempts on the
   coordinator's local worker and on the workers the request names (`agdev-update request … --wait-for
   <worker>`). An attempt on another remote worker keeps running and is listed under `deferred`: that
   worker follows the new release by itself once its own work is done (`worker-host follow`), and its
   reports reach the restarted service. (Before ensure_notification p1 every worker's attempts held the
   switch, so one long remote attempt stopped all new work on the installation; the owner chose this.)
3. `stopping`: copies the execution store, records its integrity and whether the store
   code changed between the releases; stops watchdog, Observer, executor, WFE; switches
   the release, CLI, installed lifecycle tool, Compose resources and units together.
4. `starting`: releases the drain, starts WFE and web, executor, Observer and watchdog, and
   checks the API, the CLI, the instance id, the executor's heartbeat and that Observer has
   looked through the new release. Gitea and its state are not touched: a dependency
   upgrade is its own explicit change. It ends `succeeded` and tells the owner, naming the requesting
   installation and run when the request came from another installation.

The new lifecycle tool takes over when the service is next between updates: it sees the installed
copy changed, exits, and systemd restarts it. An update left mid-way continues from its
recorded state under whichever version resumes it.

State is durable at each transition. A restart of the service continues from the recorded
state, and the outcome reaches the owner directly, through the alert sender. There is no automatic
rollback: a failed health check leaves the release selected, with evidence in
`lifecycle/updates/<id>.json` and a store copy in `lifecycle/backups/<id>/`. A person or the
development host repairs with `agdevctl` (or `agdev-remote repair`), or by deploying another commit.

### Which launcher a site has, by core version

The CLI of an installed core is `<area>/bin/wfe` before the agdev_core_redesign p6 rename, and
`<area>/bin/agdev core …` after it (the public core `3358dad` is after it; a site reports `460e423` as one before it, not checked against the
public history here). No `bin/wfe` is written after the rename, and an installer-written one is removed on the next activation. `agdev core` does not exist before the rename. A site
that has not taken the newer core keeps `bin/wfe`; use what `ls <area>/bin` shows. A guide that writes `$W` names the
launcher of the core it was written for.

### Changing the Gitea port

`[ports] gitea` (default 8080) is where the owned Gitea listens. `init`/`activate` refuse a port that is in use
(`ports in use on this host: gitea=8080`); on WSL2 in mirrored networking mode a Windows service can hold it.
Choose another port in `instance.toml` before the first `init` (`gitea = 8081`; `web`, `wfe` and `present`
are set the same way) and use it wherever a guide writes 8080. Changing it on an installation that already exists
also changes every remote and registered URL that names it, which this guide has no tested recipe for: do it at
an idle point and check `agdevctl status` and `git ls-remote` against the Gitea afterwards.

### Taking a newer core (`activate`) and going back

Merge the public core into the site's `<owner>/agdev` on its Gitea, push, then `agdevctl activate main`
(or request it through `agdev-update request <full sha>`). `activate` stops the native services, selects the
release, starts them, and prints the health check; the check is the last step, so a failure of it leaves the new
release selected and running. There is no automatic rollback. To go back, activate the earlier commit
(`agdevctl activate <earlier full sha>`, or `agdev-update request <earlier full sha> --reason …`): a release
reads the same settings, so none need rewriting. When the health check itself cannot run (the old tool
calling a launcher the new release removed), nothing else was skipped: see `agdevctl status` (release,
services running) and run `agdevctl activate main` again with the installed tool, which is by then the newer one.

`activate` does not write the executor's and Observer's settings (see the paragraph on them above), so *a release
reads the same settings* holds for a site whose settings are from p4 or later. A site whose core is from before p4
(its `data/state/agautolab/wfexec.toml` and `data/state/agobserver/workflow.toml` say
`wfe = ["<area>/bin/wfe"]`, no `exec_store`, no `[policy] api`) activated to a release after p6 (no `bin/wfe`): the
executor and Observer of that release read `<area>/bin/wfe`, find it gone while `<area>/bin/agdev` is there, and use
`["<area>/bin/agdev", "core"]` instead, saying so in their start log. They run, but without the explicit
`exec_store` and policy `api` (the executor claims on every pass, the policy watch stays off). Finish the update with
`agdevctl services-config --restart` at an idle point; it writes the settings, and the log line stops. A release
from before this fallback does not have it: there, every executor tick fails with `No such file … bin/wfe` and the
node goes silent until `services-config --restart` is run (it needs no running service:
`config/install/agdevctl --config config/instance.toml services-config --restart`).

An `agdevctl` from before p5 (a9e65e0) checks health through `<area>/bin/wfe`; run with a release built after p6
(which removes that launcher) it ends `FileNotFoundError … bin/wfe`, exit 1, *after* the release was selected and the
services and web were started: the health print is the only step `activate` has after that. The running tool is the old
one, but the activation already installed the new `agdevctl` in `config/install/`. Check with
`config/install/agdevctl --config config/instance.toml status` (release, services running); nothing needs undoing, and
a later `activate` (a full stop, select, start, check) runs the new tool. This tool, and `agdev-child`, `agdev-remote`
and the release script, no longer call `bin/wfe` anywhere; only a stale old installed tool does.

### Who may reach `/wfe/` and the API

None of the core's HTTP surfaces (`/wfe/`, `/wfe/api/`, the service port, a guild page) has a login. The core
binds `bind` (default `0.0.0.0`) and answers anyone who can reach `<public_host>:<web port>`. The `--origins` list only
decides which *browser pages* may write (a cross-origin check, not authentication); a script can still send a write.
Keep the port on a trusted network or behind a firewall or reverse proxy that authenticates; `bind = "127.0.0.1"`
limits it to the host. Worker and peer routes use bearer tokens, and the instance id catches a wrong destination
(see *Instance identity*); that is not user authentication either. This run adds none.

## Workers

A worker lends this installation (its coordinator) processes, disk and hardware
([nodes.md](nodes.md), [workers.md](../core/docs/workers.md)). It is not an installation: one
root under the worker host's own user, releases built from the coordinator's source, and one service
running the executor, and a timer that follows the coordinator's release: on Linux a systemd user unit and
timer, on macOS two LaunchAgents ([below](#a-mac-as-a-worker-host)). The host
needs git, Python 3.11+, Node ≥ 24 with npm, uv, the agents' harnesses (Claude Code, logged in) and,
on Linux, systemd lingering for its user (on macOS, the user's GUI session); `install` checks them first.

On the coordinator (an attached Gitea needs `[gitea] password_file`, the owner's password or an env file
with a `*_PASSWORD` line, to make the worker's Gitea token; or pass `--gitea-token-file`):

```sh
agdevctl --config <instance.toml> worker add <id> --label "<what people read>"   # token, Gitea token, workers.json, join file
agdevctl --config <instance.toml> worker list                                    # state and release of each worker
agdevctl --config <instance.toml> worker join <id>                               # the join file again (existing tokens)
agdevctl --config <instance.toml> worker remove <id>                             # refused while it holds an attempt
agdevctl --config <instance.toml> worker rotate-gitea <id> [--source-host <name>] # a new Gitea token; the old one revoked
```

`rotate-gitea` replaces the worker's Gitea token only (the coordinator token stays, so the worker keeps
reporting) and writes a new join file; the worker applies it with `worker-host install --join`.
`--source-host` (also on `join`; `""` clears it) records in `workers.json` the host name by which that
worker reaches the source and Gitea, e.g. the coordinator's DNS name for a worker on another network
that cannot resolve its mDNS name.

A failed follow is reported as a stage (`coordinator`, `fetch`, `resolve`, `build`, `switch`), the
error's class and the exit status, never the error's text: a git command carries the Gitea token in its
arguments. The coordinator rebuilds the record from those fields when the heartbeat arrives and again
for every view, so an older worker's raw reason is neither stored nor shown.

`add` writes `<area>/workers/<id>.join.json` (mode 0600: the worker's two tokens, the coordinator's URL,
its source and active release). On the worker host, as its user, put `agdevctl` (from the coordinator's
`config/install/` or the source), the join file and `<root>/worker.toml` there:

```toml
# <root>/worker.toml: the worker's counterpart of instance.toml. Its folder is the root unless root names one.
unit = "agdev-worker"                  # the systemd user unit (macOS: the LaunchAgent label is com.agdev.worker.<unit>)
label = "the GPU PC"                   # optional: overrides the coordinator's label
follow = true                          # optional: false turns the follower off (updates by hand only)
path = []                              # optional: more PATH entries for the executor and its agents
agents_local = ""                      # optional: more lines of the executor's agents.local.toml

[tools]                                # bin folders (default: what PATH finds); claude is the program
node = "/usr/local/bin"
uv = "~/.local/bin"
claude = "~/.local/bin/claude"

[display]                              # optional: the desktop agents may draw on
display = ":0"
xauthority = "/run/user/1000/gdm/Xauthority"

[shares]                               # shared:// areas on this host
agshare = "/mnt/agshare"

[facts]                                # more facts every attempt's brief names
godot = "/home/me/.local/bin/godot (4.7.2)"

[env]                                  # more environment of the executor ([env] of wfexec.toml)
```

```sh
python3 agdevctl worker-host install --input <root>/worker.toml --join <id>.join.json   # then delete the join file
<root>/bin/agdevctl worker-host status  --input <root>/worker.toml
<root>/bin/agdevctl worker-host update  --input <root>/worker.toml [--commit <sha>] [--now]   # default: the coordinator's release
<root>/bin/agdevctl worker-host switch  --input <root>/worker.toml [--commit <sha>] [--now]   # back to a built one (default: the previous); pins it
<root>/bin/agdevctl worker-host uninstall --input <root>/worker.toml --confirm-worker <id> [--delete-root]
```

`install` checks the host before it writes anything, and stops naming each missing item with the
command that provides it: Node ≥ 24 and npm (in `[tools] node`), uv, git, Python ≥ 3.11, lingering
for the user, the agent harness present and logged in (`claude auth status`), each `[shares]` entry
answering and mounted (an empty folder where a mount was meant fails; a non-empty plain folder is a
warning; a network mount that does not answer within 40 s fails, as a dead NFS server hangs every
access to it), the coordinator reachable with the join file's worker token, and the coordinator's
source readable on its Gitea with the worker's Gitea token. `status` runs the same checks on an
installed worker (in its JSON, `checks`) and exits non-zero when one fails.

The root holds `service/releases/<commit>/` with `service/current`, as an installation's `service/`
does, but a worker's release (`WFE_RELEASE_KIND=worker` of `scripts/wfe-release.sh`) is
`core` with its runtime dependencies (no web build) and `system/agautolab` (no Observer).
Beside it: `worker.json`, `worker.token`, `gitea.json`, `gitea.token`, `shares.json`, `wfexec.toml`,
`bin/agdev` (the coordinator's client: `agdev core <command>`), `bin/agdevctl` (the current release's), `copies/`, `overlays/`,
`state/agautolab/agents.local.toml` (the release's `system/agautolab/.local`) and `.local/` (logs, the
worker's bookkeeping, the source mirror, `install.json`). The unit has `KillMode=process`.

An update builds the named release beside the current one, then switches once no attempt of the
worker is **live**: from then on the worker claims nothing new (`drain` in
`.local/worker/update.json`, which its `agdev core exec claim` reads), so arriving work cannot postpone the
switch. Live is an agent process that still runs, a claimed attempt still being prepared, or a claim
in flight. An attempt whose process has ended and that still owes its end report, its checkpoint or
an upload does not hold the switch: it stays in the worker's bookkeeping and the new release's
reconcile does what is owed. The switch stops the executor (agents keep running), checks again,
moves run copies of the older layout (`copies/…/<run>/tree`) to the envelope (`<run>/source`),
switches `current`, rewrites the settings from `worker.toml` and restarts the executor. An update
never ends an attempt; by hand it waits (`--wait`, default an hour) and gives up leaving the new
release built and the worker draining. `--now` switches while attempts are live: their agents keep
running and the new executor adopts them. The previous release stays for `switch`; three are kept.
Every install, update and switch ends when the coordinator sees the worker `available` at that
release.

**The worker follows the coordinator by itself.** A systemd user timer (`<unit>-follow.timer`, every
three minutes) runs `agdevctl worker-host follow`: it reads the coordinator's release
(`/api/version`) and, when it is not the worker's, builds it beside the current one (`nice`, the
worker goes on claiming meanwhile), then drains and switches as above. Nothing is asked of the
operator and the coordinator never reaches into the worker. A build that fails leaves the worker on
its release, claiming, and is tried again only at the coordinator's next release (or by `update`);
its log is `.local/worker/build-<commit>.log`. `switch` pins the release it chose: the follower leaves
it until the next `update`. `follow = false` in `worker.toml` turns the follower off.

**A follow hold** (fixes/stall p1) keeps one worker on its release until a condition holds, without
touching the worker: `<area>/follow-holds.json` on the coordinator,
`{"holds": [{"worker": "<id>", "reason": "…", "by": "…", "at": "…", "expires": "<ISO>", "until": {"url":
"<agguild request API URL>", "participant": "local", "state": "delivered"}}]}`. While the named request's local
participant has not reached that state (and before `expires`), `GET /api/version` answers requests from that
worker's address with the worker's own release and a `followHold` field. Its follower then has nothing to follow:
no build, no drain, no switch, in idle gaps too. An unreadable condition keeps the hold. The worker keeps claiming.
When the hold ends, the next round follows as usual. Remove the entry to end it early.

The worker reports its release with its heartbeat: `GET /api/workers` gives each worker's
`release`, `coordinatorRelease`, `releaseDiffers` and `update` (its follower's state: `building`,
`waiting` with the live attempts, `failed` with the reason, `pinned`, and `since`). Home's *Execution
nodes* card marks a node whose release is not the coordinator's and says which of these it is in. The
coordinator's watchdog tells the owner once (an owner alert) when a remote worker has been behind for
three hours, and once when it catches up. A release built before worker releases existed cannot be
a worker's, and a release before followers existed (`c216028` and older) is followed once by hand.

### A Mac as a worker host

`worker-host install | update | switch | follow | status | agents | uninstall` work the same on macOS, run as the
Mac's user (no sudo), with launchd in place of systemd:

| | Linux | macOS |
|---|---|---|
| executor | `~/.config/systemd/user/<unit>.service` | `~/Library/LaunchAgents/com.agdev.worker.<unit>.plist` (`RunAtLoad`, `KeepAlive`) |
| follower | `<unit>-follow.timer` + `.service` | `com.agdev.worker.<unit>.follow.plist` (`StartInterval` 180 s) |
| agents survive an executor restart | `KillMode=process` | `AbandonProcessGroup` |
| runs while | the user is lingering | the user is **logged in at the console** |
| logs | `journalctl --user -u <unit>` | `<root>/.local/exec/logs/<unit>.log` and `<unit>-follow.log` |

**The agents' logins live in the GUI session.** Both agents are loaded into the user's GUI (Aqua)
session, `gui/<uid>`, never into a background domain, because Claude Code keeps its login in the *login
keychain* (item `Claude Code-credentials`). Over plain SSH that keychain is locked: `claude auth status`
there says `loggedIn: false` although the item exists, and `claude -p` fails. In a LaunchAgent of the GUI
session it reads it, and so do the agents the executor starts (they are its children). Consequences:

- The user must be logged in at the Mac's console and stay so (no logout; a reboot needs the login again,
  then the LaunchAgents start by themselves; automatic login for that user makes that unattended).
  `install` checks `gui/<uid>` (check `GUI session`) and, if missing, stops before writing anything.
  A screen lock or fast user switching does not end the session.
- `install` and `status` check `claude auth status` **as the worker will run it**: a one-shot LaunchAgent in
  `gui/<uid>`, so running them over SSH reports the truth (the same command typed in the SSH shell would not).
- codex and agy keep their login in files (`~/.codex/auth.json`, agy's own store) and need nothing special.
- No lingering check; there is none on macOS.

**The agents run with the release's Python.** macOS (Local Network privacy) lets a LaunchAgent's process
reach the LAN by its *interpreter*, and the permission cannot be granted to Homebrew's `python3`. So the
executor, the follower and `<root>/bin/agdevctl` all run with the current release's venv Python (a
uv-managed CPython), never with Apple's, Homebrew's or whatever `python3` is on PATH: the follower's
plist runs `<release>/.venv/bin/python <release>/system/install/agdevctl worker-host follow`, and
`<root>/bin/agdevctl` is a small launcher onto the same pair (it is rewritten at every switch), so it
works from an SSH shell without caring about the system Python. Over SSH every Python reaches the LAN,
so only a check made *inside* the LaunchAgent context tells: `install` and `status` run a one-shot
LaunchAgent in `gui/<uid>` with that interpreter and fetch the coordinator's `api/version` (check
`LaunchAgent reaches the coordinator`; a first install, which has no release yet, uses uv's managed Python
and checks again after the build, and fails if the follower could not see the coordinator).

A host whose agents were written by an older `agdevctl` (follower on `/usr/bin/env python3`, so it logs
`the coordinator's release cannot be read (... No route to host)` and never follows) cannot catch up by
itself. Move it once, over SSH, with the host's own Python (that reaches the LAN there):
`python3 <root>/bin/agdevctl worker-host update --input <root>/worker.toml` (builds and switches to the
coordinator's release), then `python3 <root>/bin/agdevctl worker-host agents --input <root>/worker.toml`
(rewrites the launcher and both LaunchAgents from that release, reloads them, and runs the LaunchAgent-side
check). `worker-host agents` can be run again whenever the agents need to be rewritten. The release
must carry this change; an older release lacks the `agents` action.

Prerequisites on the Mac (Homebrew puts them in `/opt/homebrew/bin`, which an SSH shell's PATH lacks:
name the folders in `worker.toml`): `brew install node uv python@3.12 git`, `[tools] node = "/opt/homebrew/bin"`,
`uv = "/opt/homebrew/bin"`, `claude = "~/.local/bin/claude"`; the first `install` needs Python 3.11+ for `agdevctl` itself
(`/opt/homebrew/bin/python3 agdevctl worker-host install ...`, not Apple's 3.9); afterwards `<root>/bin/agdevctl` needs no choice of Python. `[shares]` mount points
are checked with `mount`; `[display]` is a Linux X11 setting and is not used.

The install is run over SSH like on Linux: `launchctl bootstrap gui/<uid>` works from SSH while the user's
GUI session exists. A first `install` sees the coordinator and Gitea as on Linux (`worker add` there).

## Managing a child installation over the agdev link

An installation can be the operational parent of another and update it without shell access to it
(contract and recovery: `core/docs/management.md`).

1. **Prerequisites (operator, once per host):** both installations installed and healthy, each reaching the
   other's web origin (`http://<public_host>:<web port>/wfe/api`); the child's `[source]` names the repository
   the parent publishes to, readable without the parent's credentials.
2. **Peers** (as the core account; `agdev core peer set` creates `peers.json` when there is none). On the child:
   `agdev core peer set <parent id> --label <name> --endpoint <parent's WFE API> --parentage parent --grant
   observe,update --accept <project>/<workflow>…`. On the parent: `agdev core peer set <child id> --label <name>
   --endpoint <child's WFE API> --parentage child --manage observe,update --request <project>/<workflow>…`.
3. **Credentials:** each receiver issues two to the other, a work credential and a management one
   (`agdev core peer credential issue <holder> --scope work|manage --out <file>`); the file is carried to the holder
   by an operational route and installed there (`agdev core peer credential install <issuer> --from <file>`), then
   removed. Four files in all; tokens are never printed.
   Then `agdev core peer hello` and `agdev core peer check` on both until `mutual` on both. Repeating changes nothing.
4. **Observe:** `agdev core manage status <child>` on the parent: *FRESH* (sample and receipt times), *STALE* or *unknown*.
5. **Update:** publish the exact commit to `main` of the child's source, then on the parent
   `agdev core manage update <child> <full hash> --reason TEXT --by WHO`; follow it with `agdev core manage show <op>` until
   `completed, verified` (or `failed …`, `refused …`). An operation without news is *unknown*, never failed;
   it is asked about again by itself.
6. **Recovery** of an unresponsive child is the operator's, on its host (`agdevctl status`, the update record in
   `data/lifecycle/updates/`, `agdevctl start`, `agdevctl activate <previous release>`).

The child's lifecycle builds only commits on `[management] branch` (default `main`); `[management]
peer_updates = false` refuses peer requests.

**A child's catalog.** A child is **standalone** by default (double_layer_network p5, [nodes.md](nodes.md#two-forms-of-a-second-installation-double_layer_network-p5)):
`agdev-child` and `agdevctl bootstrap-projects` give it its own catalog and plan and make it no member; what it
needs of the parent's catalog it imports (`agdev core catalog braindump import --from <parent catalog URL> <path>…`,
`agdev core summon style --from <URL> --whole --dry-run` then `agdev core summon example|workflow-example --whole …`).
`agdev-child`'s `import` phase does it from a list in the child's inputs (double_layer_network p6):

```toml
[child]
form = "standalone"          # or "member": nothing is imported (the routine makes no member; below)
login = "model-login-b"      # the core account's model login (credential inventory entry)
person = "iwaag"             # the child's one person ([owner] person); default: the parent's (expo p1 ex3)
# owner                      # the child's Gitea owner; default: the parent's [owner] (name, full name, e-mail) (update_from_parent p1)
home_token = "gitea-b-home"  # an inventory entry here: the owner's token on this Gitea, write scope; `link` puts it
                             # into the child's inventory so that its followed copies write to their home
alerts = true                # `link` gives the child this installation's [alerts] route (the bot token is copied),
                             # so a follow conflict on the child reaches the owner (update_from_parent p2)

[worker]
login = "model-login-bw"     # the check worker's: one login per account, never one copied to two

[import]
catalog = "http://<parent>:3000/<owner>/mycatalog.git"   # default: the parent's own catalog
commit = "<full hash>"       # one commit for everything below (default: its head)
templates = "all"            # or a list of template ids
workflows = ["freework", "make-workflow", "expo"]   # shared workflows; "fragment:<id>" for a fragment alone
braindumps = ["expo"]        # each with every braindump below it (below = false for the path alone)
follow = ["wedo-*", "study-*"]   # the child's repositories (by name) whose upstream is this Gitea become followed
                             # copies of it (agdev core summon follow; update_from_parent p1)

[[import.projects]]          # support projects: entries of the child's plan, applied (agdev core summon apply)
project = "warden"
source = "http://<parent>:3000/<owner>/pj-warden.git"
commit = "<full hash>"
roles = { recovery = "recover", coordination = "coordinate" }
follow = "merge"             # the project's root merges this installation's main by itself (agdev core summon follow
                             # --merge; update_from_parent p2)
```

The order is p5's: the child's seeded node templates into its catalog (`agdev core nodes import`), the templates (a
seeded one the source holds differently becomes the child's next revision), the shared workflows with what they
require, the braindumps, the plan's entries, `bootstrap-projects`, then following (`[import] follow`, then the projects with `follow = "merge"`). A second run changes nothing. Two things only
a person does stop the routine or are left to them: a model login for an account that has none (the routine
names the command per account and saves each login to its entry afterwards), and accepting a manifest on the
child.

The **member** form (cluster_building p1; kept, used by no installation now): the cluster has one catalog, the parent's. On the child,
as the core account: `agdev core catalog init --author <owner> --plan <child plan>` (its own small catalog,
for its plan), `agdev core catalog cluster use http://<parent>:3000/<owner>/mycatalog.git --page
http://<parent>/wfe/#/catalog`, then a plan whose entries ground on `cluster:` braindumps
(`core/docs/mycatalog.md`, *The cluster's catalog*) and `agdev core summon apply --yes`. The parent's
Gitea must be readable from the child (anonymously, or with a token in the child's
`config/credentials.json` for that origin).

## Developing against a candidate installation

A development host runs the development workflows and stays on its release while a change is tried. A
candidate is a separate installation, on its own host, with its own identity, services, credentials, stores
and projects, built from the development host's source (`[source]`), whose owner designated it as
disposable for trials. The development host's runs operate it with `agdev-remote` (help: `agdev-remote
--help`); the candidate's own runs are not theirs, and it is not one of the development host's execution
workers.

**Choosing a candidate is explicit.** An installation takes `deploy` only with `[remote] candidate = true` in
its own `instance.toml`; on the development host its `[targets.<name>]` has `role = "candidate"` (the
default). A node with durable work (projects, history, a parent that manages it) is not a candidate because it
is enrolled or reachable: its `[targets.<name>]` entry, if any, is `role = "recovery"` — `identity`, `status`,
`update`, `logs`, `repair` — and its releases come through its parent (`agdev core manage update`). Making one a
candidate again is the owner's decision, recorded in both files. A
change without a candidate is checked as `agent/guide.md` says before it is adopted.

Setting a candidate up, once:

```sh
# On the candidate, as root: who may operate it ([remote] candidate = true in its instance.toml for deploys).
# The key comes from the development host (next step); prints the candidate's host keys.
agdevctl --config <candidate's instance.toml> remote-access --key-file <development host's public key>
# On the development host: [targets.<name>] in instance.toml (host, instance = the candidate's id,
# host_key = one line printed above, optional user, web, role), then, as root:
agdevctl --config <its instance.toml> target <name>     # key of its core account, pinned host key, config/targets.json
agdevctl --config <its instance.toml> start executor    # or any restart: the executor's environment gains AGDEV_TARGETS
```

The key runs only `agdevctl remote` on the target (forced command; sudoers allows exactly that command).
Each request is one JSON document and names the instance id the caller expects; the target answers with
its own id and refuses an effect for any other (`identity-mismatch`, nothing changed). The remote entry
reads only the target's config, never the caller's `AGDEV_*` or `WFE_*` environment.

| Operation | Effect on the target |
| --- | --- |
| `identity`, `status`, `update <id>` | none |
| `logs <service>` | none; journal of the native units and the lifecycle service, container logs of the rest |
| `deploy <rev>` | candidates only (`not-a-candidate` otherwise, nothing changed; `agdev-remote` refuses a `recovery` target before publishing). Pushes `candidate/<12 hex>` to the source, then writes a lifecycle request for that exact commit. The id is made and journaled by the caller before sending; a repeated id returns the existing request and never makes a second update |
| `repair start/stop/restart <services>` | the native units, the web container or the lifecycle service; works while the target's WFE or executor cannot start |

The candidate's lifecycle performs a deploy as any request without an attempt: it does not wait for or look
up the caller's run, it drains its own open attempts, and it switches only itself. The caller's run may keep
working and read the outcome later with `agdev-remote update`. No answer (exit 3) means the outcome is
unknown: ask again by id. An unavailable target cannot drain, stop or change the caller.

Adoption: integration adds a checkpoint commit, so `main` differs from the tried candidate.
`agdev-remote same-runtime <candidate> <commit>` says whether the runtime trees (the package — `core`, `workflow_editor` before agdev_core_redesign p7 —,
`agautolab`, `agobserver`, `install`, `scripts`) are the same; if they are not, try that commit on the
candidate too. Then `agdev-update request <commit>` adopts it on the development host, and a later run checks
it on the new release.

## Instance identity

`config/instance-id` is generated once and kept across a move of the same installation.
`area/instance.json` carries it, and services get it as `AGDEV_INSTANCE_ID`. `agdev core` refuses
to act when the two differ (exit 3); `GET api/version`, `agdev core version` and `agdev core observe` report
it; the worker API refuses a client that names another instance; the lifecycle service
refuses another instance's request. It catches a wrong destination. It is not authentication.

## Display name and parent

`[display]` in `instance.toml` is the source of truth for what Home and the browser title show
(`core/docs/site.md`): `name`, and optionally `[display.parent]` and
`[display.boast_links.<project>]`, and `[[display.catalog_links]]` (`name`, `url`) for pages of your own
linked from the Catalog page (none by default). Host-specific values stay in that file, outside the source.

```toml
[display]
name = "agdev-example"
```

`area-init` generates `area/site.json` from it on a fresh installation. For an installed one, edit the
file and run `agdevctl display`: it validates, writes `site.json` and refuses a bad value without changing
anything. WFE reads the file on each request, so no restart is needed. An update, restart or `activate`
does not write it. An installation with no `[display]` shows "Unnamed agdev" and says why.

The Gitea link comes from the generated `gitea.json`. The display name and
the instance id are separate: renaming changes no identity check.

## What has been tried

On one VM with 4 vCPU, 8 GiB RAM and 4 GiB swap, the whole stack ran.

- A release build takes 30 to 45 minutes.
- A release build and a full agent check together peaked at load 24, with at least 3.2 GiB
  available and no swap used; the API stayed under 15 ms.
- A removal and recreation from `export-sources` bundles, with a new slug and root, took about
  40 minutes and kept the accounts and the model login.

A development host and a candidate: the VM above as the development
host, and a laptop (16 threads, 15 GiB RAM, 0.5 GiB swap, Ubuntu 24.04) as the candidate built from
the VM's repository.

- On the laptop a release build takes about 18 minutes, peaking at load 15 with at least 9.8 GiB
  available and no swap. A deploy from the host, request to `succeeded`, took 20 minutes; a commit
  whose release already exists switches in about a minute.
- The candidate came back by itself after a reboot, its old containerized core gone.
- A run on the host developed a change, deployed and observed it on the candidate, and was adopted
  afterwards; a wrong instance id, a lost answer and a candidate that cannot start were tried.

The first activation of a release by an older lifecycle tool is performed by that older tool: what the
new release changes in the generated units or the build's inputs takes effect only once the new tool
writes them (its next update, `agdevctl target`/`display`, or a by-hand `activate`). Seen twice: the
executor lacked `AGDEV_TARGETS` after the host adopted the remote tools, and the first release record
on the candidate lacked its source.

Those bundles carry only `main` of each repository. Run branches, the execution store and Observer's records do not travel; they are lost with the removed installation.

What is not covered: nothing notifies the owner while the clock gate holds the monitors, or
while the alert destination (Slack) is unreachable — alerts then stay queued. Both show in `agdevctl status`, so look there. Whole-VM or
parent loss has no independent check.

From GitHub alone, as a newcomer would: a new Proxmox VM (Ubuntu 24.04 cloud image, 4 vCPU,
8 GiB, 64 GB), [From GitHub, on a new Linux host](#from-github-on-a-new-linux-host) as written.

- From `apt-get` to a healthy core took about 5 minutes; the first release build about 1.5 minutes.
- The owner then did the rest in the browser: a note in the system context, one braindump to
  `summoner/propose`, `agree` to its proposal. Apply brought warden, ponderer and aghangout at the
  catalog's commits and filled the six roles; the observer took the recovery role at its next look.
  A facilitated conversation then made a new project and its first work, admitted by coordination.
- Not seen there: a failed run handed to recovery (none failed).

A Mac: macOS 26.2, Apple silicon, 32 cores, OrbStack for Docker.

- Two installations ran at once under one user's LaunchAgents, one with its own Gitea and Zulip and one
  attached to them with its projects on another volume. Release builds took about 18–25 minutes (two
  at once). Stopping or updating one left the other's processes as they were.
- Unspecified, launchd throttles an agent: the lifecycle agent's release checks failed their timing
  bounds until it ran as `ProcessType Standard`.
- Adopting a snapshot of a 108 GB, 2.4 M-file area with 22 workspaces took about 16 minutes on one
  APFS volume (clones); a 78 GB workspace copied to another volume at about 400 MB/s.

A Mac's production handed over: the predecessor was a hand-made installation with no
instance id (22 workspaces, 108 GB, 2.4 M files, 1411 attempts), on its own existing Gitea and (then) Zulip.

- Downtime was 16 minutes: quiescence, `:8093` released, ports switched (`activate --no-start` after editing
  them), adoption straight from the quiesced area (stores 0.4 s, files 32 s, relocation by APFS clone 848 s),
  start. Every workspace's Git state, every store's counts and Observer's records were equal afterwards.
- Continuity held through the ordinary entrances: a resting conductor answered from its old conversation, held and
  reviewed runs kept their state, intake cursors went on from where they were, run and job numbers continued,
  Observer opened incidents only for new interruptions, a hand-made chat front continued on the copied store, the run
  backup continued the predecessor's generations (the run backup was removed in fixes/longtask_board p3), and the
  remote worker reconnected to the same URL unchanged.
- The Linux check of the same candidate found two defects the Mac could not: a test that called the host's
  `launchctl`, and the services' lock folder under root's `state` that nothing made.
- Hand-made pieces remain hand-made: a chat front's LaunchAgent (the run backup's went with the run backup in
  fixes/longtask_board p3), and the authoring entry
  (`area/authoring`, written by `scripts/wfe-release.sh authoring`), which `agdevctl` does not write.

## Boundaries

- Agents run under the core account: no Docker group or socket, no sudo (`NoNewPrivileges`), and
  no access to `/home`, secrets or Observer's state. They share an account with WFE and the executor,
  so they can read the Gitea token and this installation's bot credential, and could signal those
  processes (systemd restarts them). Because the core account owns the area, it could also rename
  `service/` or `bin/` inside it: their ownership stops accidents, not a hostile agent. Isolation
  from other installations is the VM. A VM shared by several attempts still needs a boundary between them:
  execution identities (below).
- Execution identities (fixes/ch0010 p3, [workers.md](../core/docs/workers.md#execution-identities-fixesch0010-p3)):
  a pool of non-admin accounts, one leased per concurrent attempt, so an attempt cannot signal or write the
  services, the desktop or another attempt. Made once per host by its owner (root), on macOS and Linux alike:
  `sudo install/runtime/agdev-lease-provision --worker-user <account> --procs-root <area>/.local/procs --pool <n>`
  (`--plan` prints the changes without sudo; `--gpu` on Linux adds `render`; `--remove` undoes it when no lease is
  held). It creates the accounts and their lease roots, a root-owned launcher and one sudoers rule (the worker may run
  only that launcher, only as the pool); it never changes the worker account's home or credentials. The worker
  reports readiness in `facts.managed.isolation`.
- Whole-VM or parent loss: the watchdog runs on the same host and cannot report it.
  No independent availability check exists.
- Shared hosts: all names and ports are scoped by the inputs; only the VM above has been tried.
