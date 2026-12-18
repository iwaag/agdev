# Presentations: results a person reviews (p7)

A **presentation** is one frozen revision of a run's result, served so that a
person can open it with one click, beside an explanation of what changed and
what to check, and answer in the run's existing conversation. It is a record
of the run ([runs.md](runs.md)) plus a local serving instance that this host
manages. A presentation is not a node type: the step that prepares one is an
ordinary `do` node whose appearance marks it as presentation
([contract.md](contract.md), *Appearance*), and the step that shuts it down is
another `do` node (cleanup).

Cloud storage, resource discovery, credential distribution and general
service orchestration are not part of p7: the serving kind is a local
HTTP server for a bundle of files. A desktop program is a native
presentation, opened as a window on a display PC (*Native presentations*,
fixes/stall p7).

A presentation is one frozen revision of one run's result and ends at review
or cleanup. A program that must stay available afterwards, at the project's
current state, is a project service ([services.md](services.md)).

## Where things live

| Fact | Authority |
| --- | --- |
| The presented files, frozen | `devdocs/runs/<wf>/<run>/presentations/<p>/` (`content/…`, `review.md`, `manifest.json`) — written once by the file layer, published with the run as its record mode allows (under `documents`: `review.md` and `manifest.json`) |
| The presentation's identity, revision, review document, originating node, lifecycle facts | `run.json` → `presentations.<p>` and the history entries that changed it |
| The question that asked about it and the decision bound to it | `run.json` → `questions.<q>.presentation`, `decisions[].confirmation.presentation` |
| Serving instances: process, port, bind address, owner token, start signature, log | `<area>/.local/present/present.sqlite` (this host; ignored) |
| Where a presentation is served and where people answer | `<area>/present.json` (this host; ignored), resolved at read time |

Tracked files never contain a host name, port, process id, token or absolute
path. A run records a **logical serving reference** — the instance id — and
every view or message resolves the URL from this host's state when it renders.

## Identity and revision

- Presentation ids are `p1`, `p2`, … per run, in registration order
  (`^p[0-9]{1,6}$`).
- The **revision** of a presentation is the digest of its manifest:
  `sha256:` + hex SHA-256 of the canonical JSON of `{entry, review, files:
  [{path, sha256, bytes}] sorted by path, kind: "ag.wfe-presentation.v1"}`.
  Paths are relative to the presentation folder.
- A presentation never changes. Showing a changed result is a new
  registration: a new id, a new revision, a new confirmation subject. Later
  edits of the workspace (`game/`, …) do not reach a registered bundle,
  because the bundle is a copy.
- `register` is made by the executing attempt (fenced by `WFE_ATTEMPT`, like
  `complete`) from a **running** node. The file layer, not the caller,
  copies the source directory and computes the manifest: regular files only
  (no symbolic links, no `.git`, no dot-files), bounded in count (2000) and
  total size (200 MiB), every path normalized and inside the source. The
  review document is required, Markdown, at most 64 KiB.

### Review content

`review.md` is what the person reads beside the result. Its contract is
prose, not parsed: it says what changed in this run, how to use the result
(for a game: how to start and the controls), and what the person should
check. The review screen renders it with a safe Markdown subset: headings,
paragraphs, lists, emphasis, inline code, code blocks and links whose scheme
is `http`, `https` or a relative path inside the presentation. Raw HTML is
shown as text.

## The review screen

The serving instance answers on one origin of its own (never the editor's
origin, so a presented program cannot call the editor's API with the
person's same-origin rights):

| Path | Content |
| --- | --- |
| `/` | the review screen: the result (`/content/<entry>`, in a frame) and the explanation panel (rendered `review.md`), the presentation's title, id and revision, and where to answer |
| `/content/<path>` | a manifest file, byte for byte; anything else is 404 |
| `/.wfe-present/identity` | `{instance, presentation, revision, run}` — no secret |
| `/.wfe-present/shutdown` | `POST`, with the owner token in `x-wfe-present-token`; anything else is refused |

Nothing outside the presentation folder is served: not the workspace, the
run's other files (not even `manifest.json` or the raw `review.md`), the
area's configuration or the store. The review screen is served with a
script-free policy (`default-src 'none'`, frames from itself only, not
framable); `content/` keeps the result's own scripts and may only be framed
by the review screen. At start the server checks every manifest hash and
refuses to start on a mismatch.

Files under `content/` are served with byte ranges (`Accept-Ranges: bytes`;
one range is answered `206` with `Content-Range`, an unsatisfiable one `416`,
several ranges with the whole file). Safari plays audio and video only from
ranges; without them a review video showed a struck-out play button there
while Chromium played it (project_migration p1).

The explanation panel names where the answer belongs: the run view in agdev
(`present.json` → `answerBase`). There is no other decision endpoint;
feedback and acceptance stay in the conversation the run already has.

## Lifecycle

`presentations.<p>.state`, changed only by history entries:

| State | Meaning | Entered by |
| --- | --- | --- |
| `registered` | the bundle is frozen; nothing serves it | `presentation.register` (executor) |
| `available` | an owned instance answered its identity and served `/` and the entry, observed at `observed` | `presentation.observe available` (this host, after the check) |
| `stopped` | verified not served: the owned instance is gone (stopped by request, or found gone) and its port no longer answers with its identity | `presentation.observe stopped` |
| `failed` | the last start did not become available (start-up refused, port, hash mismatch); retryable | `presentation.observe failed` |
| `stop-failed` | a stop was asked for and could not be verified; retryable; the instance may still serve | `presentation.observe stop-failed` |

A presentation is **open** while its state is `available` or `stop-failed`:
something may still be serving it. Observations are host facts with their
own operation (`presentation.observe`, `via: present`); they are not
execution reports and are not fenced by an attempt. After a run's
cancellation only `stopped` and `stop-failed` are recorded.

What a record says (`available`) and what this host observes now (the
process lives, with the recorded start signature, and answers with its
identity) are shown side by side. A record that says `available` while the
observation says gone is shown as **not live** with the recovery actions,
never as a working link.

## Serving instances on this host

`agdev core present start|status|stop|reconcile` (and the same operations over HTTP)
manage instances in `present.sqlite`:

- **Ownership.** An instance belongs to one run and one presentation of one
  workspace. Its identity is the instance id (`pi-…`), a random owner token
  (in a 0600 file under `.local/present/`), the process id **and** its start
  signature (`ps -o lstart= -p`, recorded when it answered first). A bare
  PID or port is never enough to stop anything.
- **Lifetime.** The instance is started in a session of its own
  (`setsid`), outside the process group of whatever asked for it. The
  executor ends an attempt by signalling the attempt's process group; that
  does not reach the instance. A human wait, the agent's normal exit, a
  stopped (held) run and a restart of the editor service or the executor
  leave it serving.
- **Start.** One start per presentation at a time: a second `start` returns
  the existing instance when it is observed serving, reports `starting` while
  another start is in progress (recoverable: ask again), and replaces only an
  instance that is observed gone. A port is chosen from `present.json` →
  `ports` (default 8300–8399) and bound on `bind` (default `0.0.0.0`).
  The presentation becomes `available` only after `/.wfe-present/identity`
  returned this instance and `/` and the entry returned 200.
- **Stop.** Targets the owned instance only: the shutdown request with its
  token; then, if the process is still there and both its start signature
  and its command line (which names the instance) match, `SIGTERM`, then
  `SIGKILL`. Stop is verified when the process is gone and the port no
  longer answers with the instance's identity; only then is `stopped`
  recorded. A stop of an instance already gone records `stopped` (found
  gone). Stopping twice is harmless. An unverifiable stop records
  `stop-failed` and stays retryable.
- **Restart of the host or the service.** Nothing is restarted by itself.
  `status` observes every instance; `reconcile` marks instances whose
  process is gone as such in the host store and lists open presentations
  that are not served. The person (or the executing agent) chooses: `start`
  again (a new instance of the same revision), or `stop` (which then records
  `stopped`, found gone).

## Pausing, cancelling, completing

| Situation | Presentation |
| --- | --- |
| A question waits for the person (no process runs) | stays served |
| `run.stop` — the run is held, resumable | stays served: a paused review keeps its presentation |
| `run.cancel` — final | the cancellation is recorded first; then every open presentation of the run is stopped through the cancellation's own cleanup path (`ExecStore.cancel` → `Presenter.stop(…, 'all')`), whatever successors the graph has. Failures are recorded as `stop-failed`, shown beside the cancellation, and retried with `agdev core present stop <run> --all`; the run stays `cancelled` |
| Result accepted, cleanup not done | the run view and messages say **accepted; cleanup pending** |
| Execution completion | not held by open presentations (p11; `presentation-open` no longer exists); they keep serving until stopped or the run is cancelled |
| Completed, then reviewed by a person (p17) | a completed run's presentation is started again only for a human review round ([reviews.md](reviews.md)): the same frozen bundle (hashes checked at start), a new instance recorded on this run as `available`, stopped by the review's cleanup and recorded `stopped` here. A cancelled run's presentations are never served again |

The cleanup node of a workflow stops the run's presentations and completes
with the verified outcome. A failed stop leaves the node running or failed
(the agent's choice) and the run incomplete; retrying the stop never asks
the person to accept the result again, because the decision is already
recorded and bound to the presented revision.

Reminders (workflow_editor fix5, runs.md *Reminders at operation
boundaries*) note the following:

- a registration from a talk or work node, or with no cleanup planned;
- a review answer about a presentation, with the reminder to decide between
  more work and cleanup;
- a page still serving when the review node or the run completes and no
  cleanup is planned;
- completed work that no presentation covers.

They are reminders, not gates. An answer may ask for changes or for the
page to stay available, and nothing is stopped automatically.

**Kept on request (fix6).** When the person asks for a page to stay
available after its review, `agdev core present keep <run> <p> --note <what they
asked> --owner <who stops it later> [--because answer:<q>]` records it
(`presentation.retain`: `retained {at, by, note, owner, because?}`). It
starts, stops or keeps no process; the page's cleanup ownership becomes
visible, and `presentation-serving` (the run's own, and a delegating run's
assessment of it, [delegation.md](delegation.md) *Assessing a result*) no
longer calls it a forgotten cleanup. A disposable review page is still
stopped by its cleanup node.

**Used by human reviews (p17).** `present.sqlite` (store version 2) keeps
`usages`: which review round uses which instance, `started` by it or
`reused` (already serving), and while it is `active`. A round's cleanup
keeps an instance another active round uses, or one kept on request; `wfe
present status` names the rounds. Bundles live in the run's envelope, which
the discard pass deletes after its keep; an available presentation keeps its
run from being discarded (storage.md *Lifetime*). A missing or altered bundle
is a visible start failure of the round, never replaced. Under the record mode
`documents` (controllable_run p4) only `review.md` and `manifest.json` of a
presentation are committed; `content/` goes with the envelope, and a result to
keep after review is published to a shared area by the run.

## Native presentations (fixes/stall p7)

A desktop program (a Godot export, any native viewer) is presented as a **native** presentation: the same frozen
record, revision and review document, launched as a window on a person's chosen **display PC** (a worker whose keeper
runs in that person's graphical session) instead of a page served here. `native` is the *ability* to launch there:
registering it, completing the run, an agent's own smoke check or an earlier preference never opens a window. A window
opens only on an explicit request — the person's Start review (with the PC and lifetime shown beside the button), the
person's `agdev core present open`, or an agent's `open` with the person's current answer naming the PC and how long.
Design and evidence: devdocs `fixes/stall/p7`.

### Registration

`agdev core present register <run> <node> --source <dir> --entry <file> --review <file.md> --title <text> --native
--platform darwin|linux|windows (--launch <file or .app> [--arg <a>]… | --manual <how>) [--requires <what>]…`

- Same copy rules as a page (regular files only, no symbolic links or dot-files), bounded at 5000 files and 2 GiB
  (a Godot 4.7 macOS universal export is 7 files and 163 MiB, one executable, no link). Executable modes are kept and
  listed (`executables`).
- A macOS `.app` launch resolves to its `Contents/MacOS/<CFBundleExecutable>`, run directly (`open(1)` would hand it to
  launchd, outside supervision).
- The revision covers the launch: `sha256` of the canonical `{kind: "ag.wfe-presentation.native.v1", entry, review,
  files, native: {platform, launch, args, requires, ready, manual?}, executables}`. Web revisions are computed exactly
  as before.
- **Manual fallback.** A package that cannot be frozen as files (links, size, an unsupported platform) is registered
  with `--manual "<how the person starts it>"` (no `--launch`): it is never launched by WFE.
  `agdev core present manual <run> <p>` prints the frozen folder, the command and the requirements for any native
  presentation. A window launched by hand is the person's own process: WFE neither tracks, protects nor stops it.
- **Readiness.** The viewer acknowledges its own window: once drawn, it writes its launch id (`$AGDEV_PRESENT_LAUNCH`)
  to the file `$AGDEV_PRESENT_READY`. A live process alone is never "available". In Godot (an autoload):

  ```gdscript
  extends Node
  var _n := 0
  func _process(_d: float) -> void:
      _n += 1
      if _n == 5 and OS.get_environment("AGDEV_PRESENT_READY") != "":
          var f := FileAccess.open(OS.get_environment("AGDEV_PRESENT_READY"), FileAccess.WRITE)
          if f: f.store_string(OS.get_environment("AGDEV_PRESENT_LAUNCH")); f.close()
          set_process(false)
  ```

### An opening

`agdev core present open <run> <p> --on <worker> --hours <n> [--closer <who>] [--because answer:<q>]`
(`POST …/presentations/<p>/open`; a review's Start review opens its native subjects the same way).

- **Intent first.** WFE records the opening in `present.sqlite` (store version 3: `kind native`, the display worker,
  a procsup handle and a **launch** `ln-…` it assigns, the opening's receipt, requester, closer, expiry, review round
  and the person's words) before anything is dispatched. Existing rows stay `web`.
- **Checks.** The run is not cancelled (a completed run's presentation opens only for a human review); the worker is in
  `present.json` `native.hosts` (never redirected to another PC); openings are not paused; its last heartbeat (≤ 120 s)
  reports a graphical session (`facts.display`: macOS `launchctl managername` = Aqua, or X11/Wayland) on the
  presentation's platform; every frozen file still matches its hash; the lifetime is within `native.maxHours`.
- **Deduplication.** The same receipt is the same opening (double clicks, retries, lost replies, a review's restarted
  start). An open opening of the same presentation on the same worker, same revision, with over 5 minutes left is
  reused (its expiry is never extended); another one is refused (`native-open`). A new Start review or `open` is a new
  launch; a window the person closed is never reopened by itself.
- **Delivery.** The worker's heartbeat answer carries `presentations.starts` (receipt, handle, launch, revision, file
  hashes and modes, launch path and arguments, expiry, a 10-minute dispatch validity, the readiness bound) and
  `presentations.stops`. Each is rechecked at dispatch (cancelled, expired, stopped) and on the worker. The keeper
  fetches the bundle (`agdev core exec present-bundle`, `GET /api/workers/<id>/present-bundle` for a remote worker) into
  `<worker>/.local/present-bundles/<revision>/`, verifies every hash, size and executable mode, then starts the viewer
  with procsup's `presentation` lifetime ([workers.md](workers.md) *Native review windows*). A bundle stays while an
  instance runs from it or its cleanup is unverified.
- **Available** only when the worker reports the viewer's acknowledgment for that launch: then
  `presentation.observe available` records `opening` `{receipt, worker, launch, requestedBy, closer, expires, review?,
  because?}`. Without it within `native.readySeconds` (default 60) the app is stopped and the opening fails visibly.

### How it ends

| Event | Effect |
| --- | --- |
| The person closes the app | the exit is recorded against that launch: `stopped` with `closure.reason closed`; every usage released; the review and its answers stay; closing is never approval; nothing reopens it |
| `agdev core present stop`, a review's cleanup | the stop obligation (reason, time) is persisted, delivered in the next heartbeat, carried out by the supervisor, and recorded `stopped` (`closure stopped`) once the worker reports the end with cleanup verified |
| Expiry | enforced by the worker's supervisor even offline (`expired`); WFE also records the stop obligation |
| Run cancellation | pending starts are not dispatched; open ones get the stop (`cancelled`); a cancelled run never reopens |
| Display session gone | stop (`session-lost`); a paused worker keeps what is open |
| Worker offline, restart | last verified state shown with its age; a stop awaiting delivery stays WFE's (shown so); nothing absent is recreated; a late readiness after a stop is ignored |
| Cleanup not verified | the presentation stays `stop-failed` (cleanup pending), the bundle is kept, Observer's P6 retry may act on the due stop |

`present.json` → `native`: `{hosts: [], paused: false, defaultHost: null, defaultHours: 2, maxHours: 12,
readySeconds: 60}`. With no `hosts` nothing native opens. `agdev core present hosts` lists every worker's display and
the open openings.

## Confirmation bound to a presentation

The result-confirmation question (`confirms: result`, [runs.md](runs.md))
may present a presentation instead of loose files: `agdev core run ask <run>
<node> --presentation <p> …`. The file layer checks the presentation's
files on disk against its manifest and records them as the question's
`subject` (their run-folder paths, hashes and sizes) together with
`presentation: {id, revision}`. Asking about a presentation requires its
state `available`.

The decision from that question (`agdev core run decide … --question <q>`) is
refused when:

- a later question was asked from the confirming node (existing rule);
- a later presentation was registered after the question
  (`presentation-superseded`): an answer about `p1` never accepts `p2`;
- a presented file changed since (`subject-changed`).

The decision records the presentation and revision it accepted. A stopped
presentation keeps its record, files and decisions; the link is gone, the
evidence is not.

## Events

`presented` (`presentation.observe available`) and `cleanup-failed` (`presentation.observe stop-failed`)
are critical events of the run's selection (`agdev core run events`); `decided` adds "cleanup pending" while a
presentation is open. (Until cluster_teamwork p5 the Zulip notifier announced them in the run's topics.)

## Configuration: `<area>/present.json`

```json
{ "bind": "0.0.0.0", "publicBase": "http://<host name>", "ports": [8300, 8399], "answerBase": "http://<host name>:8093/wfe/" }
```

- `bind`: the address instances listen on (default `0.0.0.0`, every
  interface, so the LAN reaches them). A loopback address keeps them on this
  host; then links are described as opening on this host, never as remote.
- `publicBase`: when instances are bound to a reachable address, the base
  URL people use (the port is appended). `null` uses
  `http://127.0.0.1:<port>/`.
- `answerBase`: the agdev editor route, for the run view link in the
  explanation panel; it is also how other machines reach this installation's
  editor (conversation, review and peer links: `server/site.ts` `editorBase`).

A missing file means `bind` `0.0.0.0`, `publicBase` and `answerBase` null.
