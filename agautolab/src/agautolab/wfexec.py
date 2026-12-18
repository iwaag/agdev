"""autolab as the executor of workflow runs (workflow_editor p4).

A person requests a run through agdev (the workflow editor service);
the request becomes a run record in the project's devdocs and a job in the
execution host's queue. This loop is autolab's side of it: it launches one
agent process per attempt the coordinator hands it, several at once since
improve_wfrun p4.

- It takes the next job (``agdev core exec claim``), offering the execution
  profiles it can launch and the hash of the common workflow contract. The
  editor records the attempt's beginning in the run record with the settings
  the run's workflow asks for (the agent identity, the profile, the
  context bundle by snapshot id and hashes) and hands them back. The agent is launched in the
  run's own working copy (``cwd`` of the claim; workflow_editor p9: each run
  has its own copy of the project, on its own branches) in a process group of its own, with the workflow's
  profile, ``WFE_ATTEMPT`` set so its ``agdev core run`` reports carry the attempt
  id, and a prompt composed of the request and delivery route, the common contract, the run's scoped context
  (workflow_editor p13: the snapshot the claim prepared) and the run's brief
  (workflow_editor p6). The executing agent is whoever the
  workflow names; autolab is the host that launches and publishes it.
- When the process ends it reports how (``agdev core exec finished``); the run
  record decides what that means (a talk question ends the process; an
  exit with work left running is an interruption) and the checkpoint is
  published.
- A stop or cancellation requested by a person is carried out here: the
  process group gets SIGTERM, then SIGKILL; the record calls it stopped only
  after the process is gone.
- On start, and every minute, ``agdev core exec reconcile`` turns processes that
  vanished into ``unknown`` and re-queues requests and answers whose queue
  entry was lost. Nothing is rerun or completed by itself.

Sessions (agent_session p1). A run's workflow chooses its session policy:
``fresh`` (a new harness conversation every attempt) or ``run`` (later
attempts resume the run's retained conversation). The editor decides at
claim which session an attempt uses — new under an id it mints, or the
run's current one by id — and records it in ``attempt.begin`` before
anything is launched. This loop offers which profiles can keep such
conversations (``agag.harness.SESSION_HARNESSES``), passes the id to the
harness (``--session-id`` / ``--resume``), checks before a resume that the
conversation is still in this host's store (a missing one is replaced
through ``agdev core exec session --missing`` before launch), gives a resumed
session the editor's compact continuation instead of the whole bootstrap
(the whole bootstrap again when the editor found it compacted, agent_session
p1 ex2), and records
the id the harness reports in its init event (``agdev core exec session
--attached``; a failed record is retried and carried by the end report). An
id other than the intended one stops the attempt, which ends interrupted
(``--interrupted "session mismatch: …"``); WFE then refuses to continue that
conversation until it is retired (agent_session p1 ex1). A process still
lives only as long as its attempt: a wait for a person ends it, and the
conversation waits in the store.

Launch ownership (agent_session p1 ex1). The agent is spawned behind a launch
gate: a tiny wrapper that waits on a pipe this loop holds and execs the
harness only when it reads ``go``, written after ``agdev core exec started``
registered its process. An executor that dies before that closes the pipe,
and the wrapper exits without doing any agent work, so an unregistered
process is never a writer. From the spawn on, the loop owns the process: a
launch that fails after it (registration, the gate, the prompt) terminates
and reaps the group before the attempt is finalized; if that cannot be
confirmed, the loop keeps the process and the slot (``reconcile
--holding``) and says so, rather than letting another writer start.

Execution nodes (project_migration p7). This loop is one worker of the
coordinator (``worker`` in the settings: its id in the coordinator's
workers.json; empty: the coordinator's local worker). It claims only runs
assigned to it, into its own slot, and names itself in every report. On a
remote worker its ``wfe`` is the coordinator's client (WFE
``cli/remote.ts``): the claim materializes the run's copy on this host, the
end publishes it. The launch gate records how the agent's process ended in
``<log>.exit``, and a restarted loop takes back a process it left running
(``agdev core exec adopt``) instead of waiting for it to be declared lost.

Worker lanes (project_migration p8) and several attempts at once
(improve_wfrun p4). A worker may declare extra lanes in the coordinator's
workers.json (``"lanes": ["coordination"]``); ``lanes = ["coordination"]`` in
the settings makes this process serve them: one ``Executor`` per lane, each
with its own tick loop (the extra lanes' in threads), claiming with ``--lane
<name>`` and carrying out its own attempts' stops and ends. Since p4 an
executor holds as many attempts as the coordinator hands it: each tick tends
every running attempt (stop, timeout, session, end) and then claims once
more; what may start is the coordinator's rule (warden's coordination
decisions, WFE ``docs/coordination.md``), never a count kept here. Heartbeat
(with what this host measures of its load, ``--facts-json``), reconcile
(``--holding`` with the attempts of every lane) stay
with the default lane's executor, on a keeper thread of their own in
``serve`` so a slow launch or publication never delays them, and ``adopt``
hands each live attempt back to the executor of its lane. The end of an
attempt (its report and checkpoint) runs where it is found; stopping or
losing one attempt touches no other.

Idle cost (lighter_services p3). A lane skips its claim while the local exec
store (``exec_store``, the installer's setting) holds no queued job, read-only and fail-open, and still claims in
full at least every ``FULL_CLAIM_SECONDS``; the heartbeat goes every
``HEARTBEAT_SECONDS`` and at the next keeper pass after its detail changed.
A remote worker (idle_cost_watch p3, ``RemoteQueue``) asks the coordinator
instead (``GET /api/workers/<id>/queued``, one small HTTP read with the
worker's token) and skips the claim's CLI start only on a proven empty queue,
with no claim receipt pending in its client state; anything else claims.

Every state rule lives in the workflow editor (``shared/run.ts``,
``server/exec.ts``); this module only launches, watches and reports.

Run: ``uv run python -m agautolab.wfexec [--once]``. Settings:
``.local/wfexec.toml`` (``wfe`` = the launcher argv; optional
``agent_command`` = an argv that replaces the harness, for trials;
``worker`` = this executor's node id; ``lanes`` = the extra worker lanes
it claims in). Coordination with people and other installations is WFE's
(conversations, run views, direct delegation, HTTP peers): this process
talks to WFE only (cluster_teamwork p5 removed its Zulip transports).
"""
from __future__ import annotations

import argparse
import calendar
import contextlib
import hashlib
import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import time
import threading
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

from agag.agent import resolve_spec_role
from agag.harness import SESSION_HARNESSES, Session, _agy_stdin, build_argv, session_stored, stream_session_id

from agautolab.instance import AGAUTOLAB_ROOT, SPEC

ROLE = "wfrun"
# The short common contract follows the request; scoped context and the brief follow it.
GUIDE = AGAUTOLAB_ROOT / "agent" / "guides" / "wfrun" / "guide.md"

def execution_contract() -> str:
    """Keep references readable from any run cwd and fingerprint their contents.

    The manifest makes a reference edit invalidate an old session contract too.
    Only paths and hashes, not the reference bodies, enter the initial prompt.
    """
    directory = GUIDE.parent.resolve()
    notes = sorted((directory / "reference").glob("*.md"))
    manifest = "\n".join(f"- {p.relative_to(directory)}: {hashlib.sha256(p.read_bytes()).hexdigest()}" for p in notes)
    return GUIDE.read_text().rstrip() + f"\n\nGuide directory: {directory}\nRead relative guide links from this directory using the shell.\nReference revision hashes (for session identity):\n{manifest}\n"


def request_intro(claim: dict) -> str:
    """Read the fixed input from the claimed copy; never guess a room route."""
    if not claim.get("cwd") or not claim.get("ref"):
        return ""
    ref = claim["ref"]
    folder = Path(claim["cwd"]) / "devdocs" / "runs" / ref["workflow"] / ref["run"]
    record = json.loads((folder / "run.json").read_text())
    given = record["input"]
    source = given.get("source") or {}
    path = (folder / given["file"]).resolve()
    if not path.is_relative_to(folder.resolve()):
        raise ValueError("run input leaves its run folder")
    text = path.read_text()
    # user_catalog p3: every input is a request; `from` says whose. Records
    # written before that have no `from`: kind braindump is a person's.
    origin = given.get("from") or ("person" if given.get("kind") == "braindump" else "agent")
    if origin == "agent":
        destination = "The requesting agent receives your run's recorded outcome and artifacts and relays them to the person. The brief below identifies that requester."
    elif source.get("kind") == "conversation":
        destination = f"Conversation {source['conversation']}, message #{source['message']}. Read it with agdev core conversation show; reply using agdev core conversation reply --re {source['message']} (see reference/delivery.md)."
    else:
        destination = "The run view exposes outcomes and attached files; any request-topic coordination is delivered by WFE. Put the answer in the outcome or attach its body with --artifact when completing the node."
    return f"# This request\n\n{text}\n\n# Delivery\n\n{destination}\nYour final session text is only an execution log, not the delivered answer.\n"


CONTRACT_NAME = "wfrun/guide.md"
SETTINGS = AGAUTOLAB_ROOT / ".local" / "wfexec.toml"
TERM_GRACE_SECONDS = 20
# How long a harness may stay alive after writing its session's final result
# before the processes it left in the background are stopped
# (project_migration p8 ex1: front converse/run-029 ended its turn with a
# backgrounded `find /` still running, and the attempt held its slot).
SESSION_END_GRACE_SECONDS = 30
# Tools of an interactive Claude Code session that promise a later wake-up.
# An attempt is one `-p` session: nothing wakes it after its turn, so an agent
# that armed a Monitor and ended its turn "until it reports" just ended
# (fixes/checkpoint-removed-paths: voxelarts/freework/run-002, twice). Long
# work runs in the foreground; waits beyond the attempt are WFE's.
# fixes/ch0010 p2: harnesses whose command tool the pre-execution check (agautolab.cmdguard) is verified to intercept.
GUARD_HARNESSES = ("claude_code", "agcode")
CLAUDE_CODE_DENIED_TOOLS = ("Monitor", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "PushNotification", "RemoteTrigger")
RECONCILE_SECONDS = 60
CLAIM_PREPARE_SECONDS = 30 * 60
POLL_SECONDS = 2.0
# Idle cost (lighter_services p3). A lane whose local queue holds no queued job
# skips its claim, which would only read; a full claim still runs at least this
# often per lane, whatever the queue looks like.
FULL_CLAIM_SECONDS = 60.0
# A remote worker's queue check (idle_cost_watch p3): its time limit, and how
# long a coordinator without the route (an older release) is not asked again.
QUEUE_CHECK_TIMEOUT_SECONDS = 5.0
QUEUE_UNSUPPORTED_SECONDS = 600.0
# The heartbeat is sent at most this long after the last successful one, and at
# the next keeper pass when what it says (the lanes' detail) changed. The
# coordinator calls a worker unavailable after 45 s of silence.
HEARTBEAT_SECONDS = 15.0
# fixes/stall p4: how often the heartbeat's Godot inventory is taken again.
GODOT_INVENTORY_SECONDS = 30.0
# fixes/stall p5: managed processes (agautolab.procsup). How often the keeper reconciles them, and how often it
# reports durable ones to the coordinator (results, and the stops it asks for) while any is outstanding.
MANAGED_RECONCILE_SECONDS = 10.0
MANAGED_SYNC_SECONDS = 15.0
# failure_farming p3 (docs/workers.md *Agent login*): how often the executor checks the agent's login on its host;
# also at start and at once after an attempt it ran ended with a non-zero exit. The result travels with the heartbeat.
LOGIN_CHECK_SECONDS = 600
# While the last check failed it is repeated this often instead (agguild p3): a person who logs in, the first
# time on a new installation or again after a lapse, has their node take work within this, not within ten minutes.
LOGIN_RECHECK_SECONDS = 30
LOGIN_DUE = threading.Event()
LOGIN_DUE.set()
# Project services (fixes/project-services): the node's pass. A first clone
# of a project may take long; the pass has its own time limit.
SERVICES_FIRST_SECONDS = 10.0
SERVICES_SECONDS = 60.0
SERVICES_IDLE_SECONDS = 300.0
SERVICES_TIMEOUT_SECONDS = 1500.0
# A pass that failed (the coordinator away, double_layer_network p3) is tried again
# after a wait that doubles up to this, and the same failure is logged at most
# once per FAILURE_LOG_SECONDS (with how often it repeated meanwhile).
FAILURE_BACKOFF_SECONDS = 15.0
FAILURE_LOG_SECONDS = 60.0
# The lane every worker has (project_migration p8): its one slot of before.
DEFAULT_LANE = "default"
# How long a failed launch waits for its process group after SIGTERM and
# again after SIGKILL before it reports the group as not confirmed gone.
ABANDON_WAIT_SECONDS = 5.0
# The launch gate: argv[1] is the read end of the executor's pipe, argv[2]
# the exit file. Anything but `go` (EOF: the executor is gone) exits before
# the harness is started. After `go` the gate runs the harness as its child,
# waits for it and writes how it ended (`exit <code>` / `signal <name>`) to
# the exit file before ending the same way (project_migration p7): an
# executor restarted meanwhile reads there how its attempt ended instead of
# only finding the process gone. The gate ignores the group's SIGTERM so it
# outlives the harness; SIGKILL ends both, and then there is no exit file.
GATE = (
    "import os,sys,signal\n"
    "fd=int(sys.argv[1]);ex=sys.argv[2]\n"
    "go=os.read(fd,2)\n"
    "os.close(fd)\n"
    "go==b'go' or sys.exit(75)\n"
    "pid=os.fork()\n"
    "pid or (os.environ.__setitem__('AGDEV_ATTEMPT_LEADER',str(os.getppid())),os.execvp(sys.argv[3],sys.argv[3:]))\n"
    "[signal.signal(s,signal.SIG_IGN) for s in (signal.SIGTERM,signal.SIGINT,signal.SIGHUP)]\n"
    "st=os.waitpid(pid,0)[1]\n"
    "w='signal %s'%signal.Signals(os.WTERMSIG(st)).name if os.WIFSIGNALED(st) else 'exit %d'%os.WEXITSTATUS(st)\n"
    "open(ex+'.tmp','w').write(w+'\\n');os.replace(ex+'.tmp',ex)\n"
    "os.WIFSIGNALED(st) and (signal.signal(os.WTERMSIG(st),signal.SIG_DFL),os.kill(os.getpid(),os.WTERMSIG(st)))\n"
    "sys.exit(os.WEXITSTATUS(st))\n"
)


def _profile_names() -> list[str]:
    from agag.agent import load_config
    config, overlay = load_config(SPEC.agents_config, SPEC.agents_local_config)
    names = set((config.get("profiles") or {}).keys()) | set(((overlay or {}).get("profiles") or {}).keys())
    return sorted(names)


def current_launcher(wfe: list[str], path: Path) -> list[str]:
    """A release after agdev_core_redesign p6 has no <area>/bin/wfe. Settings written before p4 still name it, and
    `activate` does not rewrite them; `<area>/bin/wfe <cmd>` is `<area>/bin/agdev core <cmd>`. Use the latter,
    say so, and name the command that writes the setting."""
    if len(wfe) == 1 and Path(wfe[0]).name == "wfe" and not Path(wfe[0]).exists():
        agdev = Path(wfe[0]).with_name("agdev")
        if agdev.exists():
            print(f"{path}: `wfe` names {wfe[0]}, which this release no longer has; using [{str(agdev)!r}, 'core']. "
                  "Run `agdevctl services-config --restart` to write the setting.", file=sys.stderr, flush=True)
            return [str(agdev), "core"]
    return wfe


@dataclass
class Settings:
    wfe: list[str]
    # The execution node this executor is (project_migration p7): the id in
    # the coordinator's workers.json. Empty: the coordinator's local worker.
    worker: str = ""
    # The extra worker lanes (project_migration p8) this process claims in,
    # one executor each, beside the default lane. Empty: the default lane only.
    lanes: list[str] = field(default_factory=list)
    agent_command: list[str] | None = None
    profile: str | None = None
    timeout_seconds: float = 4 * 3600
    env: dict[str, str] = field(default_factory=dict)
    # Trials with `agent_command`: offer explicit sessions for every profile
    # and hand the session to the command as WFE_SESSION_MODE / WFE_SESSION_ID;
    # a conversation counts as stored when `<trial_session_store>/<id>` exists.
    trial_sessions: bool = False
    trial_session_store: Path | None = None
    # While this file exists no new attempt starts here; running ones go on. The
    # installation's lifecycle service holds it across an update (docs/install.md).
    drain_file: Path | None = None
    # ultracheap_task p1: agcode's own defaults (20 turns, 900 s) end a workflow attempt long before
    # its work does. An attempt on an agcode profile gets this many turns and the attempt's timeout.
    agcode_max_turns: int = 400
    # One model request's limit (agautolab.agcode_run): agcode's own 300 s is too short for a local model.
    agcode_request_timeout_s: float = 1800.0
    # ochestration_knowledge p3: an agcode attempt ends as `output_limit_repeated` after this many consecutive
    # responses cut off at max_tokens (0 = never); the retry or the caller's re-brief follows by the ordinary path.
    agcode_output_limit_repeats: int = 3
    # agdev_core_redesign p4: where the idle queue check looks, given by the installer instead of read out of a
    # launcher, so `wfe` may be any argv (["<area>/bin/agdev", "core"]). At most one: the coordinator's local
    # executor names its area's exec store; a remote worker names its worker root (worker.json, its claim state).
    exec_store: Path | None = None
    worker_area: Path | None = None

    @property
    def procs_root(self) -> Path:
        """Where managed processes keep their instances (fixes/stall p5): beside the exec store on the
        coordinator's host, in the worker root's .local on a remote worker."""
        if self.exec_store is not None:
            return self.exec_store.parent.parent / "procs"
        if self.worker_area is not None:
            return self.worker_area / ".local" / "procs"
        return AGAUTOLAB_ROOT / ".local" / "procs"

    @staticmethod
    def load(path: Path = SETTINGS) -> "Settings":
        data = tomllib.loads(path.read_text()) if path.exists() else {}
        wfe = data.get("wfe")
        if not wfe:
            raise SystemExit(f"{path} needs `wfe = [...]`: the argv of agdev's built-in commands (e.g. [\"<area>/bin/agdev\", \"core\"])")
        explicit: dict[str, Path] = {}
        for key in ("exec_store", "worker_area"):
            if data.get(key) is None:
                continue
            value = data[key]
            if not isinstance(value, str) or not value or not Path(value).is_absolute():
                raise SystemExit(f"{path}: {key} must be an absolute path (got {value!r}); nothing was started")
            explicit[key] = Path(value)
        if len(explicit) > 1:
            raise SystemExit(f"{path}: exec_store (a coordinator's local executor) and worker_area (a remote worker) exclude each other; nothing was started")
        return Settings(
            exec_store=explicit.get("exec_store"),
            worker_area=explicit.get("worker_area"),
            wfe=current_launcher(list(wfe) if isinstance(wfe, list) else [str(wfe)], path),
            worker=str(data.get("worker") or ""),
            lanes=[str(x) for x in (data.get("lanes") or []) if str(x) != DEFAULT_LANE],
            agent_command=list(data["agent_command"]) if data.get("agent_command") else None,
            profile=data.get("profile"),
            timeout_seconds=float(data.get("timeout_seconds", 4 * 3600)),
            env={str(k): str(v) for k, v in (data.get("env") or {}).items()},
            trial_sessions=bool(data.get("trial_sessions", False)),
            trial_session_store=Path(data["trial_session_store"]) if data.get("trial_session_store") else None,
            drain_file=Path(data["drain_file"]) if data.get("drain_file") else None,
            agcode_max_turns=int(data.get("agcode_max_turns", 400)),
            agcode_request_timeout_s=float(data.get("agcode_request_timeout_s", 1800)),
            agcode_output_limit_repeats=int(data.get("agcode_output_limit_repeats", 3)),
        )


def queued_job(store: Path) -> bool | None:
    """Whether the store holds any queued job (of any lane or worker), read-only
    and briefly; None when that cannot be told (missing file or table, a lock,
    an error): the caller then claims as before. Never creates or writes."""
    import sqlite3
    try:
        db = sqlite3.connect(f"{store.as_uri()}?mode=ro", uri=True, timeout=0.2)
    except Exception:  # noqa: BLE001 - unknown: claim
        return None
    try:
        return db.execute("SELECT 1 FROM jobs WHERE state = 'queued' LIMIT 1").fetchone() is not None
    except Exception:  # noqa: BLE001 - unknown: claim
        return None
    finally:
        db.close()


class RemoteQueue:
    """A remote worker's view of the coordinator's queue (idle_cost_watch p3):
    ``queued()`` is False only when the coordinator says no job is queued and
    this worker's client holds no claim receipt waiting for replay; True when
    a claim should run anyway (a job queued, of any worker; a pending or
    unreadable receipt); None when it cannot be told (no route, a timeout, an
    error): the caller claims as before."""

    def __init__(self, area: Path, env: dict[str, str]):
        self.area = area
        self.env = env
        config = json.loads((area / "worker.json").read_text())
        self.worker = str(config["worker"])
        self.url = str(config["coordinator"]).rstrip("/") + f"/api/workers/{self.worker}/queued"
        self.token_file = (area / str(config.get("tokenFile") or "worker.token"))
        self.unsupported_until = 0.0

    def receipt_pending(self) -> bool:
        """Whether the client's state holds a claim whose answer never arrived
        (cli/remote.ts ``State.claim``), or cannot be read: either way the next
        claim must run, so the coordinator can replay its answer."""
        state = self.area / ".local" / "worker" / "state.json"
        try:
            return bool(json.loads(state.read_text()).get("claim"))
        except FileNotFoundError:
            return False
        except Exception:  # noqa: BLE001 - unreadable: claim
            return True

    def draining(self) -> bool:
        """Whether the update follower holds this worker drained (``update.json``
        ``drain``): the claim's CLI would answer idle without asking anyone."""
        try:
            return bool(json.loads((self.area / ".local" / "worker" / "update.json").read_text()).get("drain"))
        except Exception:  # noqa: BLE001 - no file or unreadable: the claim decides
            return False

    def queued(self) -> bool | None:
        import urllib.error
        import urllib.request
        if self.receipt_pending():
            return True
        if time.monotonic() < self.unsupported_until:
            return None
        try:
            token = self.token_file.read_text().strip()
        except OSError:
            return None
        headers = {"authorization": f"Bearer {token}"}
        if self.env.get("AGDEV_INSTANCE_ID"):
            headers["x-agdev-instance"] = self.env["AGDEV_INSTANCE_ID"]
        try:
            with urllib.request.urlopen(urllib.request.Request(self.url, headers=headers), timeout=QUEUE_CHECK_TIMEOUT_SECONDS) as res:
                answer = json.loads(res.read())
        except urllib.error.HTTPError as error:
            if error.code == 404:
                self.unsupported_until = time.monotonic() + QUEUE_UNSUPPORTED_SECONDS
            return None
        except Exception:  # noqa: BLE001 - unknown: claim (and its failure backs off)
            return None
        if not isinstance(answer, dict) or not isinstance(answer.get("queued"), bool):
            self.unsupported_until = time.monotonic() + QUEUE_UNSUPPORTED_SECONDS
            return None
        # A receipt written while the check was under way (the keeper never claims; another
        # lane's claim might) still needs its replay.
        return True if answer["queued"] or self.receipt_pending() else False


def queue_check(s: "Settings", env: dict[str, str]) -> tuple[Path | None, "RemoteQueue | None", str]:
    """The idle queue check of the default lane: (local store, remote queue, note), from the installer's explicit
    setting (agdev_core_redesign p4; the launcher is no longer read, p6). Without one, or when it cannot be used,
    every pass claims: an uncertain check is never "empty", and nothing is created."""
    if s.exec_store is not None:
        return s.exec_store, None, f"local exec store {s.exec_store} (exec_store)"
    if s.worker_area is not None:
        try:
            q = RemoteQueue(s.worker_area, env)
        except Exception as error:  # noqa: BLE001 - no check: every pass claims
            return None, None, f"worker_area {s.worker_area}: {s.worker_area / 'worker.json'} cannot be used ({error})"
        return None, q, f"the coordinator's queue ({q.url}) (worker_area)"
    return None, None, ("no exec_store or worker_area is set, so every pass claims; the installer writes one: "
                        "`agdevctl services-config` (the coordinator) or `agdevctl worker-host agents --input <worker.toml>` (a worker)")


# agdev_core_redesign p6: runs created before the rename keep their frozen files, whose text may say `wfe …`.
SPELLING_NOTE = ("The command line is `agdev core <command>` (for example `agdev core run show <run>`); where the "
                 "run's frozen files or earlier messages say `wfe <command>`, run `agdev core <command>` instead.")


def harness_input(argv: list[str], prompt: str) -> str:
    """What the harness reads on stdin. agy takes one stream-json line per turn:
    a plain prompt ended every attempt in seconds with `failed to decode stream
    input` (forge provide/run-014, improve_workflow p3), the first time a
    workflow run used the `agy` profile."""
    streamed = "--input-format" in argv and argv[argv.index("--input-format") + 1:argv.index("--input-format") + 2] == ["stream-json"]
    return _agy_stdin(prompt) if streamed else prompt


@dataclass
class Running:
    attempt: str
    proc: subprocess.Popen
    started: float
    term_sent: float | None = None
    log: Path | None = None
    # The run's lane as the coordinator recorded it (views; p4).
    lane: str = DEFAULT_LANE
    # The session this attempt was launched in (agent_session p1), until the
    # harness's init event says which id it actually uses.
    session_id: str | None = None
    attached: bool = True
    # The id the harness's init event reported, once read; recorded when
    # `attached` turns True (a failed record is retried, and carried by the
    # end report: agent_session p1 ex1).
    reported: str | None = None
    # Why the execution host ends this attempt itself although its process
    # may exit 0: a launch that failed after the spawn, or a session
    # mismatch (agent_session p1 ex1). Its end is recorded, as interrupted
    # for this reason, only once the process group is confirmed gone.
    abandon: str | None = None
    # When the harness's final result event was first seen while its
    # process lived on (monotonic), whether that result was an error, and
    # whether leftovers were stopped because of it (p8 ex1).
    session_ended: float | None = None
    session_error: bool = False
    leftover: bool = False
    # failure_farming p3: stopped by this executor at timeout_seconds; reported as an end of kind timeout.
    timed_out: bool = False


def session_result(log: Path) -> dict | None:
    """The harness's final `result` event of its stream log, if written
    (claude_code stream-json): the session has ended."""
    try:
        with log.open("rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 262144))
            tail = f.read().decode("utf-8", "replace")
    except OSError:
        return None
    for line in reversed(tail.splitlines()):
        if '"type":"result"' not in line.replace(" ", ""):
            continue
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict) and event.get("type") == "result":
            return event
    return None


class Adopted:
    """A process this executor left running before a restart and takes back
    (``agdev core exec adopt``, project_migration p7). It is not this process's
    child: ``poll`` looks at the pid and, once it is gone, at the exit file
    the launch gate wrote. Gone without one, the end is not known (``lost``)."""

    def __init__(self, pid: int, exit_file: Path):
        self.pid = pid
        self.exit_file = exit_file
        self.returncode: int | None = None
        self.lost = False
        self.stdin = None

    def poll(self) -> int | None:
        if self.returncode is not None or self.lost:
            return self.returncode
        try:
            os.kill(self.pid, 0)
            return None
        except ProcessLookupError:
            pass
        except PermissionError:
            return None
        ended = exit_of(self.exit_file)
        if ended is None:
            self.lost = True
            return None
        self.returncode = ended
        return ended


def exit_of(file: Path) -> int | None:
    """The end the launch gate recorded: an exit code, or minus a signal number."""
    try:
        kind, value = file.read_text().split()
    except (OSError, ValueError):
        return None
    if kind == "signal":
        return -int(getattr(signal, value, signal.SIGKILL))
    return int(value)


class Failures:
    """One loop's failed passes: the wait before the next one, and a log that
    says a repeated failure once a minute instead of every pass."""

    def __init__(self, log, what: str):
        self.log, self.what = log, what
        self.count, self.said, self.said_at, self.repeats = 0, "", 0.0, 0

    def failed(self, error: Exception) -> float:
        self.count += 1
        text = str(error).strip().splitlines()[-1][:400] if str(error).strip() else repr(error)
        now = time.monotonic()
        if text != self.said or now - self.said_at >= FAILURE_LOG_SECONDS:
            again = f" (failed {self.repeats} more times since)" if self.repeats else ""
            self.log(f"{self.what}: {text}{again}")
            self.said, self.said_at, self.repeats = text, now, 0
        else:
            self.repeats += 1
        return min(FAILURE_BACKOFF_SECONDS, POLL_SECONDS * 2 ** min(self.count, 4))

    def ok(self) -> None:
        if self.count:
            self.log(f"{self.what}: works again after {self.count} failed passes")
        self.count, self.said, self.repeats = 0, "", 0


class Executor:
    def __init__(self, settings: Settings, *, name: str = "autolab", log=print, lane: str = DEFAULT_LANE,
                 store: tuple[Path | None, str] | None = None):
        self.s = settings
        self.name = name
        self.lane = lane
        self.log = log
        # Claim gating (lighter_services p3): the local store a claim reads, or
        # None (no gating: every pass claims). When this lane last claimed in full.
        # A remote worker asks the coordinator instead (idle_cost_watch p3); only the default lane holds that check.
        self.remote: RemoteQueue | None = None
        if store is not None:
            self.store, self.store_note = store
        else:
            self.store, remote, self.store_note = queue_check(settings, {**os.environ, **settings.env})
            if lane == DEFAULT_LANE:
                self.remote = remote
        self.last_claim: float | None = None
        # Heartbeat spacing (p3): when the last one succeeded and what it said.
        self.last_beat: float | None = None
        self.last_detail: str | None = None
        # The last login check (failure_farming p3): its result and when it was made (monotonic).
        self.login: dict | None = None
        self.login_checked = 0.0
        # Every attempt this executor holds, by id, oldest first (p4).
        self.running: dict[str, Running] = {}
        self.guard = threading.RLock()
        self.last_reconcile = 0.0
        # In `serve`, the keeper thread reports and reconciles; a tick then
        # does neither (tests and --once tick without a keeper).
        self.keeper: threading.Thread | None = None
        # While a claim is being prepared and launched its attempt is `launching`
        # and not yet held; a remote worker's claim materializes a copy, which can
        # outlast the two minutes after which a reconcile calls such a row lost.
        self.claiming: float | None = None
        self._gpu: tuple[float, list[dict]] = (0.0, [])
        # fixes/stall p4: the Godot inventory (read-only, agautolab.godotps) and
        # the project services' pids it attributes processes to.
        self._godot: tuple[float, dict | None] = (0.0, None)
        self.service_pids: dict[int, str] = {}
        # fixes/stall p5: managed processes. Whether the held attempts are known completely (after a successful
        # adopt), the last reconcile and sync, their summaries, and this host's capabilities (self-tested once).
        self.managed_authoritative = False
        self._managed: tuple[float, list[dict]] = (0.0, [])
        self.last_managed_sync = 0.0
        self.managed_caps: dict | None = None
        self.isolation: tuple[float, float, dict] | None = None  # fixes/ch0010 p3: (probed at, isolation.json mtime, facts)
        # fixes/stall p6: the last scan's own facts (when it ran, its generation, whether it read every record),
        # kept apart from the heartbeat's time: a failed scan keeps the last observations and says so.
        self.managed_scan: dict = {"at": None, "generation": None, "lastSuccess": None, "complete": None, "status": "never", "problem": None}
        # Guarded cleanup repairs the coordinator dispatched (receipts being worked on now; one at a time).
        self.repairs_running: set[str] = set()
        self.repair_lock = threading.Lock()
        self.present_running: set[str] = set()  # fixes/stall p7: openings and stops being carried out here
        # The default lane's executor holds one executor per extra lane
        # (project_migration p8); each owns its attempts, their stops and ends.
        self.lanes: dict[str, Executor] = {}
        if lane == DEFAULT_LANE:
            for extra in dict.fromkeys(settings.lanes):
                self.lanes[extra] = Executor(settings, name=name, lane=extra, log=lambda m, extra=extra: log(f"[{extra}] {m}"), store=(self.store, self.store_note))

    @property
    def current(self) -> Running | None:
        """The oldest attempt this executor holds (what "the slot" held before p4), or None."""
        with self.guard:
            return next(iter(self.running.values()), None)

    @current.setter
    def current(self, r: Running | None) -> None:
        with self.guard:
            if r is None:
                self.running.clear()
            else:
                self.running[r.attempt] = r

    def hold(self, r: Running) -> None:
        with self.guard:
            self.running[r.attempt] = r

    def release(self, r: Running) -> None:
        with self.guard:
            self.running.pop(r.attempt, None)

    def held(self) -> list[Running]:
        with self.guard:
            return list(self.running.values())

    def executors(self) -> list["Executor"]:
        """Every lane's executor of this process, the default lane's first."""
        return [self, *self.lanes.values()]

    # ---- wfe ---------------------------------------------------------------

    def wfe(self, *args: str, check: bool = True, timeout: float = 300) -> dict | list:
        # Every exec report names this executor's node (project_migration p7).
        if args and args[0] == "exec" and self.s.worker:
            args = (*args, "--worker", self.s.worker)
        proc = subprocess.run([*self.s.wfe, *args, "--json"], capture_output=True, text=True, timeout=timeout, env={**os.environ, **self.s.env})
        out = proc.stdout.strip()
        if proc.returncode != 0 and check:
            raise RuntimeError(f"wfe {' '.join(args)} failed ({proc.returncode}): {proc.stderr.strip() or out}")
        try:
            return json.loads(out) if out else {}
        except json.JSONDecodeError:
            raise RuntimeError(f"wfe {' '.join(args)} printed no JSON: {out[:300]} {proc.stderr[:300]}")

    # ---- the agent -----------------------------------------------------------

    def agent_argv(self, cwd: Path, profile: str | None = None, session: Session | None = None) -> tuple[list[str], str, dict[str, str]]:
        """The argv, the backend it names (Agent ≠ Model), and its environment.
        `profile` is the run's workflow's; without one, the host's default.
        `session`: the conversation to create or resume (agent_session p1)."""
        if self.s.agent_command:
            env = {"WFE_SESSION_MODE": session.mode, "WFE_SESSION_ID": session.id} if session else {}
            return list(self.s.agent_command), "trial command", env
        agent = resolve_spec_role(SPEC, ROLE, profile_override=profile or self.s.profile)
        guard_args, guard_env = self.command_guard(agent.harness)
        argv = build_argv(
            agent, allowed_tools=agent.allowed_tools, skip_permissions=agent.harness in ("claude_code", "agy"),
            stream=True, cwd=cwd, timeout=self.s.timeout_seconds, session=session,
            extra_args=["--disallowedTools", " ".join(CLAUDE_CODE_DENIED_TOOLS), *guard_args] if agent.harness == "claude_code"
            else ["--max-turns", str(self.s.agcode_max_turns), "--deadline-s", str(int(self.s.timeout_seconds))] if agent.harness == "agcode"
            else guard_args or None,
        )
        env = {**dict(agent.environment), **guard_env}
        if agent.harness == "agcode":
            # ultracheap_task p1: agcode with the executor's request timeout (agautolab/agcode_run.py).
            argv = [("agautolab.agcode_run" if a == "agag.agcode" else a) for a in argv]
            # A model may declare its own `request_timeout_s` (a slow, wide-context model, e.g. a 1M window with a
            # prefill of ~160-200 tokens/s); it replaces the executor-wide default for that model only.
            request_timeout = agent.model_options.get("request_timeout_s") or self.s.agcode_request_timeout_s
            env["AGCODE_REQUEST_TIMEOUT_S"] = str(int(float(request_timeout)))
            env["AGCODE_OUTPUT_LIMIT_REPEATS"] = str(self.s.agcode_output_limit_repeats)
            # ochestration_knowledge p3: the model's declared thinking effort, sent as output_config.effort.
            if agent.model_options.get("effort"):
                env["AGCODE_EFFORT"] = str(agent.model_options["effort"])
            # A model served elsewhere than the provider's default endpoint (e.g. localllm/mistral5-flash) declares its
            # own `base_url`; agcode reads it as AGCODE_BASE_URL. The instance overlay's provider base_url
            # (`--base-url`) still wins when set.
            if agent.model_options.get("base_url") and not agent.provider_base_url:
                env["AGCODE_BASE_URL"] = str(agent.model_options["base_url"])
        return argv, f"{agent.harness} / {agent.model}", env

    def command_guard(self, harness: str) -> tuple[list[str], dict[str, str]]:
        """fixes/ch0010 p2: the pre-execution command check (agautolab.cmdguard) for this harness, as launch flags
        and environment, applied to new and resumed sessions alike (the flags are built for every launch).

        Claude Code: a PreToolUse hook for Bash in ``--settings`` (session-only, merged with the person's own
        settings, which are never changed). agcode: its ``run`` tool is wrapped in ``agcode_run``
        (``AGDEV_GUARD_MODE``). Unsupported (reported in the facts; P3 covers what no hook does): codex 0.163 runs
        a configured hook only once it is trusted in the person's own Codex config (a reviewed ``trusted_hash``),
        which this executor does not write; gemini_cli and agy (no verified blocking interface); a trial command.

        Mode per worker: ``<procs root>/../command-guard.json`` ``{"mode": "enforce"|"observe"|"off",
        "harnesses": {"codex": "observe", …}}``; default ``enforce`` for the supported harnesses."""
        mode = self.guard_mode(harness)
        if harness not in GUARD_HARNESSES or mode == "off":
            return [], {}
        env = {"AGDEV_GUARD_MODE": mode, "AGDEV_GUARD_LOG": str(self.s.procs_root.parent / "guard" / "decisions.jsonl"),
               "AGDEV_GUARD_HARNESS": harness}
        hook = f"{shlex.quote(sys.executable)} -I -m agautolab.cmdguard hook claude_code"
        if harness == "claude_code":
            return ["--settings", json.dumps({"hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": hook, "timeout": 30}]}]}})], env
        return [], env  # agcode: agcode_run reads AGDEV_GUARD_MODE

    def guard_mode(self, harness: str) -> str:
        try:
            cfg = json.loads((self.s.procs_root.parent / "command-guard.json").read_text())
        except Exception:  # noqa: BLE001 - absent or unreadable: the default
            cfg = {}
        m = str(((cfg.get("harnesses") or {}).get(harness)) or cfg.get("mode") or "enforce")
        return m if m in ("enforce", "observe", "off") else "enforce"

    def guard_facts(self) -> dict:
        """What the heartbeat says of the command check: policy, and per harness its mode or `unsupported`."""
        from agautolab import cmdguard
        return {"policy": cmdguard.POLICY, "harnesses": {h: (self.guard_mode(h) if h in GUARD_HARNESSES else "unsupported")
                                                         for h in ("claude_code", "codex", "agcode", "gemini_cli", "agy")}}

    def session_stored(self, profile: str | None, session_id: str) -> bool | None:
        """Whether this host still holds the conversation to resume."""
        if self.s.agent_command:
            if self.s.trial_session_store is None:
                return None
            return (self.s.trial_session_store / session_id).exists()
        agent = resolve_spec_role(SPEC, ROLE, profile_override=profile or self.s.profile, check_available=False)
        return session_stored(agent, session_id)

    def prompt(self, claim: dict, contract: str | None = None) -> str:
        """A new session: the request, common contract, then the scoped context the
        claim prepared (its snapshot's text), then the brief. A resumed session
        already holds the contract and context (the editor resumes only under
        the same configuration, context fingerprint included), so it gets the editor's compact continuation
        instead (agent_session p1 ex2). A resumed session the editor could
        not show to still hold them (compacted, or a compaction that cannot
        be ruled out: ``session.reconstruct``) gets the whole bootstrap again,
        in the same conversation, and is told why."""
        session = (claim.get("execution") or {}).get("session") or {}
        if session.get("mode") == "resume" and claim.get("continuation"):
            return self.continuation(claim)
        attempt = claim["attempt"]["id"]
        parts: list[str] = []
        if session.get("mode") == "resume":
            parts += [
                f"# Attempt {attempt}: the run's instructions again", "",
                f"This is a new attempt of the same run, continuing your conversation, but {session.get('reconstruct') or 'it may no longer hold its beginning'}: "
                "what it said earlier may be summarized or missing. So the run's instructions follow in full, as a new "
                "session gets them. Where they or the record differ from what you remember, they decide. Every earlier "
                "attempt id in this conversation is ended, and processes you started in earlier attempts are gone, except durable "
                "managed jobs (agdev core process), which the run's state lists with their handles.", "",
            ]
        intro = request_intro(claim)
        if intro:
            parts += [intro, ""]
        parts += [(contract if contract is not None else execution_contract()).rstrip()]
        # The scoped context the editor resolved and saved for this attempt
        # (workflow_editor p13): system, project and workflow defaults and
        # overrides, as the exact text of its snapshot.
        context = ((claim.get("execution") or {}).get("context") or {}).get("text")
        if context:
            parts += ["", str(context).rstrip()]
        parts += [
            "", "# This attempt", "",
            f"Attempt: {attempt} (in your environment as WFE_ATTEMPT; every `agdev core run` report carries it).",
            SPELLING_NOTE,
            claim["brief"], "",
            # doer p2: the claim may say how this attempt begins (a scoped attempt: with its node).
            claim.get("begin") or "Begin by reading the run: `agdev core run show <run> --history`.",
        ]
        return "\n".join(parts)

    def continuation(self, claim: dict) -> str:
        """What a resumed session is told at the start of a new attempt: the
        new attempt identity, then the editor's continuation — why it runs,
        what was recorded since its previous attempt began, the compact
        state and the pending input in full (agent_session p1 ex2). The
        contract, context and stable run facts are already in the
        conversation, unchanged; nothing asks it to read the whole run."""
        attempt = claim["attempt"]["id"]
        return "\n".join([
            f"# This attempt: {attempt}", "", SPELLING_NOTE, "",
            f"This is a new attempt of the same run, continuing your conversation. Your attempt is now {attempt} "
            "(WFE_ATTEMPT in your environment); every earlier attempt id in this conversation is ended, and a "
            "report carrying one is refused. Processes you started in earlier attempts are gone, except durable managed jobs "
            "(agdev core process), which the state below lists with their handles.",
            "What you remember is context, not record: what was answered, accepted, held or completed is what "
            "the run's record says now.", "",
            claim["continuation"],
        ])
    def offer(self) -> tuple[dict[str, str], str, str, dict[str, str]]:
        """The profiles this host can launch (name → backend label), the
        common contract with its hash, and which profiles keep explicit
        sessions ('' = the host's default profile), as offered at claim."""
        contract = execution_contract()
        digest = hashlib.sha256(contract.encode()).hexdigest()
        if self.s.agent_command:
            names = _profile_names()
            sessions = {name: "explicit" for name in [*names, ""]} if self.s.trial_sessions else {}
            return {name: "trial command" for name in names}, contract, digest, sessions
        profiles: dict[str, str] = {}
        sessions: dict[str, str] = {}
        for name in _profile_names():
            try:
                agent = resolve_spec_role(SPEC, ROLE, profile_override=name, check_available=False)
            except Exception:  # noqa: BLE001 - a profile that does not resolve is not offered
                continue
            profiles[name] = f"{agent.harness} / {agent.model}"
            if agent.harness in SESSION_HARNESSES:
                sessions[name] = SESSION_HARNESSES[agent.harness]
        try:
            default = resolve_spec_role(SPEC, ROLE, profile_override=self.s.profile, check_available=False)
            if default.harness in SESSION_HARNESSES:
                sessions[""] = SESSION_HARNESSES[default.harness]
        except Exception:  # noqa: BLE001 - no default profile: none offered for ''
            pass
        return profiles, contract, digest, sessions

    def launch(self, claim: dict, argv: list[str], extra_env: dict[str, str], contract: str | None = None) -> None:
        """Spawns the agent behind the launch gate, takes ownership of it
        (``self.current``) at once, registers it, opens the gate and sends
        the prompt. Raises after the spawn only with ``self.current`` set:
        the caller then stops what was spawned before ending the attempt."""
        attempt = claim["attempt"]["id"]
        cwd = Path(claim["cwd"])
        log = Path(claim["attempt"]["log"])
        log.parent.mkdir(parents=True, exist_ok=True)
        # service_needs p1: the cluster's service environment (<area>/service-env.json on the coordinator's
        # host: facts many projects need, e.g. the address of a shared service) travels in the claim and
        # sits below the profile's and the run's own variables. Secrets of services never do.
        cluster_env = {k: v for k, v in (claim.get("serviceEnv") or {}).items() if isinstance(k, str) and isinstance(v, str)}
        env = {**os.environ, **cluster_env, **extra_env, **self.s.env, "WFE_ATTEMPT": attempt, "PWD": str(cwd), "NO_COLOR": "1"}
        # fixes/stall p5: `agdev core process` starts managed processes through this host's supervisor.
        env["AGDEV_PROCS_ROOT"] = str(self.s.procs_root)
        env["AGDEV_PROCSUP"] = json.dumps([sys.executable, "-m", "agautolab.procsup"])
        env["AGDEV_PROCSUP_RELEASE"] = str(AGAUTOLAB_ROOT)
        if env.get("AGDEV_GUARD_MODE"):
            env["AGDEV_GUARD_WORKER"] = str(claim.get("worker") or "")  # fixes/ch0010 p2: named in the check's records
        # better_git_strategy p1: the folder around the checkout (the run envelope:
        # declared run files, staged inputs, run-local outputs) and the project
        # workspace it came from; a remote worker's claim names its own envelope.
        envelope = claim.get("envelope") or (str(cwd.parent) if cwd.name == "source" else None)
        if envelope:
            env["AGDEV_WORKSPACE"] = envelope
        if claim.get("projectWorkspace"):
            env["AGDEV_PROJECT_WORKSPACE"] = claim["projectWorkspace"]
        wfe_dir = str(Path(self.s.wfe[0]).parent) if "/" in self.s.wfe[0] else ""
        if wfe_dir:
            env["PATH"] = f"{wfe_dir}:{env.get('PATH', '')}"
        prompt = harness_input(argv, self.prompt(claim, contract)).encode()
        if shutil.which(argv[0], path=env.get("PATH")) is None:
            raise FileNotFoundError(f"{argv[0]}: no such command")
        gate_r, gate_w = os.pipe()
        try:
            with log.open("ab") as out:
                proc = subprocess.Popen([sys.executable, "-I", "-c", GATE, str(gate_r), f"{log}.exit", *argv], cwd=cwd, env=env,
                                        stdin=subprocess.PIPE, stdout=out, stderr=subprocess.STDOUT,
                                        start_new_session=True, pass_fds=(gate_r,))
        except BaseException:
            os.close(gate_w)
            raise
        finally:
            os.close(gate_r)
        sid = ((claim.get("execution") or {}).get("session") or {}).get("id")
        self.hold(Running(attempt, proc, time.monotonic(), log=log, session_id=sid, attached=not sid, lane=str(claim.get("lane") or self.lane)))
        try:
            self.wfe("exec", "started", attempt, "--pid", str(proc.pid))
            self.bind_attempt(claim, proc.pid)
            self.open_gate(gate_w)
        finally:
            os.close(gate_w)  # before `go`: EOF, and the gate exits without starting the harness
        assert proc.stdin is not None
        delivered, why = True, ""
        try:
            proc.stdin.write(prompt)
            proc.stdin.close()
        except BrokenPipeError:
            delivered, why = False, "the harness closed its input before the prompt was written"  # its end is recorded as it ended
        self.report_context(claim, delivered, why)
        self.log(f"attempt {attempt}: launched pid {proc.pid} for {claim['ref']['workflow']}/{claim['ref']['run']} in {claim['workspace']['id']}")

    def report_context(self, claim: dict, delivered: bool, detail: str = "") -> None:
        """Records whether the prompt carrying the prepared context reached
        the launched process (workflow_editor p13). Delivery is not proof the
        agent read it. A failed record is logged; the attempt goes on."""
        if not ((claim.get("execution") or {}).get("context") or {}).get("snapshot"):
            return
        attempt = claim["attempt"]["id"]
        try:
            self.wfe("exec", "context", attempt, "--delivered" if delivered else "--undelivered", *(["--detail", detail] if detail else []))
        except Exception as error:  # noqa: BLE001 - a bookkeeping record; the attempt itself is unaffected
            self.log(f"attempt {attempt}: context delivery not recorded: {error}")

    @staticmethod
    def open_gate(fd: int) -> None:
        os.write(fd, b"go")

    @staticmethod
    def group_gone(r: Running) -> bool:
        """The attempt's process group has no member left (its leader reaped)."""
        r.proc.poll()
        try:
            os.killpg(r.proc.pid, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            return False
        return False

    def terminate(self, r: Running) -> bool:
        """SIGTERM, then SIGKILL, to the attempt's group, each followed by
        a bounded wait; True once the group is confirmed gone."""
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(r.proc.pid, sig)
            except ProcessLookupError:
                pass
            except PermissionError as error:
                self.log(f"attempt {r.attempt}: {sig.name} refused: {error}")
            end = time.monotonic() + ABANDON_WAIT_SECONDS
            while time.monotonic() < end:
                if self.group_gone(r):
                    return True
                time.sleep(0.05)
        return self.group_gone(r)

    def abandon(self, r: Running, why: str) -> str:
        """The execution host ends the attempt itself (a launch that failed
        after the spawn, a session mismatch): stop the process group, and
        end the attempt only once the group is confirmed gone. Otherwise the
        loop keeps it (the slot stays held) and the next ticks go on."""
        r.abandon = r.abandon or why
        if r.term_sent is None:
            r.term_sent = time.monotonic()
        if not self.terminate(r):
            self.log(f"attempt {r.attempt}: process group {r.proc.pid} is not confirmed gone ({r.abandon}); "
                     "the executor keeps it and the slot until it is")
            return "stop-unconfirmed"
        return self.finish(r)

    # ---- one tick ----------------------------------------------------------------

    def bind_attempt(self, claim: dict, gate_pid: int) -> None:
        """fixes/ch0010 p2: the attempt's launch binding (gate identity, run creation UID, worker, run, node), written
        before the gate opens. `agdev core process` verifies a caller against it; without it a managed start or stop
        from this attempt is refused (never widened), so a failure here is raised: the attempt is not released."""
        from agautolab import procsup
        ref = claim.get("ref") or {}
        procsup.bind_attempt(self.s.procs_root, claim["attempt"]["id"], gate_pid, {
            "worker": claim.get("worker"), "runUid": claim.get("runUid"), "workspace": (claim.get("workspace") or {}).get("id"),
            "workflow": ref.get("workflow"), "run": ref.get("run"), "node": (claim.get("attempt") or {}).get("node")})

    def end_managed(self, attempt: str) -> None:
        """fixes/stall p5: an attempt that ends takes its attempt-scope managed processes with it (a request
        their supervisors carry out; durable jobs are untouched)."""
        try:
            from agautolab import procsup
            for x in procsup.end_attempt(self.s.procs_root, attempt):
                self.log(f"attempt {attempt}: managed process {x.get('id')} asked to stop (attempt ended)")
        except Exception as error:  # noqa: BLE001 - the keeper's reconcile tries again
            self.log(f"attempt {attempt}: managed processes not stopped yet: {error}")

    def stop_group(self, r: Running, why: str) -> None:
        if r.term_sent is None:
            self.end_managed(r.attempt)
        now = time.monotonic()
        try:
            if r.term_sent is None:
                os.killpg(r.proc.pid, signal.SIGTERM)
                r.term_sent = now
                self.log(f"attempt {r.attempt}: SIGTERM ({why})")
            elif now - r.term_sent > TERM_GRACE_SECONDS:
                os.killpg(r.proc.pid, signal.SIGKILL)
                self.log(f"attempt {r.attempt}: SIGKILL ({why}; still alive after {TERM_GRACE_SECONDS} s)")
        except ProcessLookupError:
            pass
        except PermissionError as error:  # macOS: a group left with only an unreaped process
            self.log(f"attempt {r.attempt}: signal refused ({error}); waiting for the process to be gone")

    def attach(self, r: Running) -> None:
        """Record the session id the harness announced in its init event
        (agent_session p1). The intended id is already recorded; this
        confirms it, or records that the harness used another — and then the
        attempt is stopped: work does not go on in a conversation nobody
        chose (p1 ex1). A failed record stays pending and is retried."""
        if r.attached or r.log is None:
            return
        if r.reported is None:
            try:
                with r.log.open("r", errors="replace") as f:
                    for _ in range(200):
                        line = f.readline()
                        if not line:
                            return
                        sid = stream_session_id(line)
                        if sid:
                            break
                    else:
                        return
            except OSError:
                return
            r.reported = sid
            if r.session_id and sid != r.session_id:
                self.log(f"attempt {r.attempt}: the harness reports session {sid}, not the intended {r.session_id}; stopping the attempt")
                r.abandon = r.abandon or f"session mismatch: launched in session {r.session_id}, the harness reported {sid}"
        try:
            self.wfe("exec", "session", r.attempt, "--attached", r.reported)
            r.attached = True
        except RuntimeError as error:
            self.log(f"attempt {r.attempt}: session {r.reported} not recorded yet (retrying): {error}")

    def keep(self) -> None:
        """The worker's heartbeat (with its measured load) and, every minute,
        the reconcile: the default lane's, speaking for every lane of this
        process (project_migration p8); every lane's attempts are held, so
        none is judged gone meanwhile."""
        if self.lane != DEFAULT_LANE:
            return
        def doing(ex: Executor) -> str:
            ids = [r.attempt for r in ex.held()]
            return f"executing {', '.join(ids)}" if ids else "idle"
        detail = "; ".join([doing(self), *(f"{lane}: {doing(ex)}" for lane, ex in self.lanes.items())])
        # Every HEARTBEAT_SECONDS, or at once when the detail changed (p3); the load
        # sample changes every time and is not a reason. A failed send stays due.
        beat = time.monotonic()
        login_every = LOGIN_RECHECK_SECONDS if self.login is not None and not self.login["ok"] else LOGIN_CHECK_SECONDS
        if LOGIN_DUE.is_set() or time.monotonic() - self.login_checked >= login_every:
            LOGIN_DUE.clear()
            self.login_checked = time.monotonic()
            login = self.claude_login()
            if login is not None:
                self.last_beat = None  # the result goes out with this beat
            if login is not None and (self.login is None or login["ok"] != self.login["ok"]):
                self.log(f"agent login check: {'ok' if login['ok'] else 'FAILED'} ({login.get('detail')})")
            self.login = login
        if self.last_beat is None or beat - self.last_beat >= HEARTBEAT_SECONDS or detail != self.last_detail:
            if self.last_beat is None and self._managed[0] == 0.0:
                self.managed_pass()  # fixes/stall p7: a presentation just opened or stopped goes out with a fresh scan
            facts: dict = {"load": self.host_load()}
            if self.login is not None:
                facts["agentLogin"] = {"claude": self.login}
            godot = self.godot_inventory()
            if godot is not None:
                facts["godot"] = godot
            facts["managed"] = self.managed_facts()
            facts["display"] = self.display_facts()
            answer = self.wfe("exec", "heartbeat", "--pid", str(os.getpid()), "--detail", detail, "--facts-json", json.dumps(facts))
            self.last_beat, self.last_detail = beat, detail
            self.take_repairs(answer)
            self.take_presentations(answer)
        self.managed_pass()
        # The keeper runs beside the ticks (p4): no reconcile judges a launch in
        # progress. Bounded, so a stuck claim cannot stop reconciliation for good.
        now = time.monotonic()
        preparing = any(ex.claiming is not None and now - ex.claiming < CLAIM_PREPARE_SECONDS for ex in self.executors())
        if not preparing and now - self.last_reconcile > RECONCILE_SECONDS:
            holding = [arg for ex in self.executors() for held in ex.held() for arg in ("--holding", held.attempt)]
            notes = self.wfe("exec", "reconcile", *holding).get("notes", [])
            for n in notes:
                self.log(f"reconcile: {n}")
            self.last_reconcile = time.monotonic()

    def claude_login(self) -> dict | None:
        """Whether Claude Code is logged in on this host (`claude auth status`, as `agdevctl host_checks` does at
        install): ok when it says loggedIn and its `loginExpiresAt`, if any, has not passed. None when this host
        launches no Claude Code (a trial command, no claude_code profile, no binary): nothing is reported."""
        if self.s.agent_command:
            return None
        agent = None
        for name in [self.s.profile, *_profile_names()]:
            try:
                a = resolve_spec_role(SPEC, ROLE, profile_override=name, check_available=False)
            except Exception:  # noqa: BLE001 - a profile that does not resolve is not this check's
                continue
            if a.harness == "claude_code":
                agent = a
                break
        if agent is None:
            return None
        env = {**os.environ, **self.s.env, **dict(getattr(agent, "environment", {}) or {})}
        binary = shutil.which("claude", path=env.get("PATH")) or str(Path.home() / ".local/bin/claude")
        if not os.access(binary, os.X_OK):
            return None
        at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        try:
            done = subprocess.run([binary, "auth", "status"], capture_output=True, text=True, env=env, timeout=60)
        except (OSError, subprocess.TimeoutExpired) as error:
            return {"ok": False, "at": at, "detail": f"claude auth status did not answer ({error})"}
        try:
            status = json.loads(done.stdout or "{}")
        except ValueError:
            status = {}
        if done.returncode != 0 or status.get("loggedIn") is not True:
            return {"ok": False, "at": at, "detail": "not logged in" + (f" ({(done.stderr or '').strip()[-160:]})" if done.stderr.strip() else "")}
        expires = status.get("loginExpiresAt")
        if isinstance(expires, str) and expires < time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()):
            return {"ok": False, "at": at, "detail": f"the login expired at {expires}"}
        return {"ok": True, "at": at, "detail": f"logged in ({status.get('authMethod') or 'unknown method'})" + (f", expires {expires}" if expires else "")}

    def host_load(self) -> dict:
        """What this host measures of itself now (improve_wfrun p4): evidence
        for warden's judgment, kept with the heartbeat. Best effort; a
        measurement that fails is left out, never guessed."""
        out: dict = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        try:
            out["cpus"] = os.cpu_count()
            l1, l5, _ = os.getloadavg()
            out["load1"], out["load5"] = round(l1, 2), round(l5, 2)
        except (OSError, AttributeError):
            pass
        try:
            if sys.platform == "darwin":
                # launchd's PATH lacks /usr/sbin: name the tools by their place.
                total = int(subprocess.run(["/usr/sbin/sysctl", "-n", "hw.memsize"], capture_output=True, text=True, timeout=2).stdout.strip() or 0)
                vm = subprocess.run(["/usr/bin/vm_stat"], capture_output=True, text=True, timeout=2).stdout
                page = int((vm.split("page size of")[1].split()[0]) if "page size of" in vm else 4096)
                free = 0
                for line in vm.splitlines():
                    if line.startswith(("Pages free", "Pages inactive", "Pages speculative")):
                        free += int(line.split(":")[1].strip().rstrip(".")) * page
                out["memTotalMB"], out["memFreeMB"] = total // 1048576, free // 1048576
            else:
                info = {}
                for line in Path("/proc/meminfo").read_text().splitlines():
                    k, _, v = line.partition(":")
                    info[k] = int(v.split()[0]) if v.strip() else 0
                out["memTotalMB"], out["memFreeMB"] = info.get("MemTotal", 0) // 1024, info.get("MemAvailable", 0) // 1024
        except (OSError, ValueError, IndexError, subprocess.SubprocessError):
            pass
        if shutil.which("nvidia-smi"):
            at, gpus = self._gpu
            if time.monotonic() - at > 30:
                gpus = []
                try:
                    q = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.used,memory.total,utilization.gpu", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=3)
                    for line in q.stdout.splitlines():
                        name, used, total, util = [x.strip() for x in line.split(",")]
                        gpus.append({"name": name, "memUsedMB": int(float(used)), "memTotalMB": int(float(total)), "utilPercent": int(float(util))})
                except (OSError, ValueError, subprocess.SubprocessError):
                    gpus = []
                self._gpu = (time.monotonic(), gpus)
            if gpus:
                out["gpu"] = gpus
        return out

    def managed_pass(self) -> None:
        """fixes/stall p5 (docs/workers.md *Managed processes*): reconcile this host's managed processes against
        the attempts held now (an attempt-scope instance of an attempt that ended, or whose harness is gone, is
        stopped; a lost supervisor's durable job is adopted), then report durable results to the coordinator and
        carry out the stops it asks for. A failure is logged; the next pass retries."""
        from agautolab import procsup
        at, _ = self._managed
        if time.monotonic() - at < MANAGED_RECONCILE_SECONDS:
            return
        root = self.s.procs_root
        if not root.is_dir():
            self._managed = (time.monotonic(), [])
            return
        holding = [r.attempt for ex in self.executors() for r in ex.held()]
        stops: dict[str, str] = {}
        pending = procsup.deliveries(root)
        active = [x for x in self._managed[1] if x.get("scope") == "durable" and x.get("state") != "ended"]
        # fixes/stall p6: an instance whose cleanup is not verified, an unreadable record and a repair the
        # coordinator has not acknowledged keep the sync going after any result was delivered.
        unsettled = [x for x in self._managed[1] if x.get("state") == "unreadable" or (x.get("state") == "ended" and ((x.get("cleanupNow") or x.get("cleanup") or {}).get("state") != "verified"))]
        repaired = procsup.repairs_unacked(root)
        if (pending or active or unsettled or repaired) and time.monotonic() - self.last_managed_sync >= MANAGED_SYNC_SECONDS:
            try:
                report = {"instances": [x for x in self._managed[1] if x.get("scope") == "durable" or x in unsettled], "results": pending, "repairs": repaired}
                answer = self.wfe("exec", "process-sync", "--report-json", json.dumps(report))
                self.last_managed_sync = time.monotonic()
                for a in answer.get("acks", []) if isinstance(answer, dict) else []:
                    procsup.ack(root, a["id"], a["receipt"])
                    self.log(f"managed process {a['id']}: result recorded ({a['receipt']})")
                for a in answer.get("repairAcks", []) if isinstance(answer, dict) else []:
                    procsup.repair_ack(root, a["id"], a["receipt"])
                    self.log(f"managed process {a['id']}: repair {a['receipt']} recorded by the coordinator")
                # fixes/ch0010 p2: a coordinator of p2 answers structured obligations (handle, launch, run UID, cause,
                # receipt), checked against the record before they apply; `stops` (handle → reason) is its lifecycle
                # subset for workers before p2, read only when no obligation list came.
                obl = answer.get("obligations") if isinstance(answer, dict) else None
                if isinstance(obl, list):
                    stops = {str(o["id"]): o for o in obl if isinstance(o, dict) and isinstance(o.get("id"), str)}
                else:
                    stops = {str(k): str(v) for k, v in ((answer.get("stops") or {}) if isinstance(answer, dict) else {}).items()}
            except Exception as error:  # noqa: BLE001 - kept; retried at the next sync
                self.log(f"managed processes: report not delivered yet: {error}")
        started = time.time()
        try:
            summaries = procsup.reconcile(root, holding, self.managed_authoritative, stops=stops or None)
        except Exception as error:  # noqa: BLE001 - said; the next pass retries
            self.log(f"managed processes: reconcile failed: {error}")
            # The last observations stay, under their own (older) inspection time; the failure is reported.
            self.managed_scan.update(status="error", problem=type(error).__name__, failedAt=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
            self._managed = (time.monotonic(), self._managed[1])
            return
        complete = not any(x.get("state") == "unreadable" for x in summaries)
        at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started))
        self.managed_scan.update(at=at, generation=int(started * 1000), lastSuccess=at, complete=complete, status="ok" if complete else "incomplete",
                                 problem=None if complete else "a record could not be read", failedAt=None)
        self._managed = (time.monotonic(), summaries)
        if time.monotonic() - getattr(self, "_managed_pruned", 0.0) > 3600:
            self._managed_pruned = time.monotonic()
            try:
                for gone in procsup.prune(root):
                    self.log(f"managed process {gone}: record removed (ended over 7 days ago, result recorded, cleanup verified)")
                for gone in procsup.prune_bindings(root):
                    self.log(f"attempt {gone}: launch binding removed (its gate is gone)")
            except Exception as error:  # noqa: BLE001 - kept; the next hour retries
                self.log(f"managed processes: prune failed: {error}")
            self.prune_bundles()

    def managed_facts(self) -> dict:
        """What the heartbeat carries of managed processes: this host's capabilities and every instance not
        ended or ended in the last hour (summaries: no command lines, paths or control data)."""
        from agautolab import procsup
        if self.managed_caps is None:
            try:
                self.managed_caps = procsup.capabilities(self.s.procs_root, release=str(AGAUTOLAB_ROOT))
            except Exception as error:  # noqa: BLE001 - reported
                self.managed_caps = {"durable": False, "error": str(error)}
            if "selfTest" not in self.managed_caps:
                threading.Thread(target=self.managed_self_test, daemon=True, name="procsup-selftest").start()
        recent = time.time() - 3600
        keep = []
        for x in self._managed[1]:
            ended = x.get("ended")
            # fixes/stall p6: past the hour too while its cleanup is not verified, its record cannot be read, or a
            # repair's receipt is not acknowledged: an obligation never leaves the report by age alone.
            unsettled = x.get("state") == "unreadable" or ((x.get("cleanupNow") or x.get("cleanup") or {}).get("state") != "verified" and x.get("state") == "ended") \
                or ((x.get("repair") or {}).get("receipt") and not (x.get("repair") or {}).get("acked"))
            # A repair restarts the hour: Observer verifies it from a later inspection of the same launch, after the
            # coordinator acknowledged the receipt (fixes/stall p6 step 5: an old end made it vanish at once).
            last = max((v for v in (ended, (x.get("repair") or {}).get("at")) if v), default=None)
            if x.get("state") != "ended" or not last or unsettled or calendar.timegm(time.strptime(last, "%Y-%m-%dT%H:%M:%SZ")) > recent:
                keep.append(x)
        scan = dict(self.managed_scan)
        return {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "status": "ok" if scan.get("status") == "ok" else scan.get("status"),
                "capabilities": self.managed_caps, "inspection": {**scan, "everyMs": int(MANAGED_RECONCILE_SECONDS * 1000), "reportMs": int(HEARTBEAT_SECONDS * 1000)},
                "instances": keep, "stopAuth": procsup.STOP_AUTH, "commandGuard": self.guard_facts(), "isolation": self.isolation_facts()}

    def isolation_facts(self) -> dict:
        """fixes/ch0010 p3: whether this worker can run attempts under leased execution identities (pool, launcher,
        sudoers rule, protected paths), probed hourly and whenever isolation.json changes. Readiness only: no account
        path, no credential."""
        from agautolab import leases
        conf = self.s.procs_root.parent / "isolation.json"
        try:
            mtime = conf.stat().st_mtime
        except OSError:
            mtime = 0.0
        if self.isolation is None or self.isolation[1] != mtime or time.monotonic() - self.isolation[0] > 3600:
            try:
                facts = leases.probe(self.s.procs_root)
            except Exception as error:  # noqa: BLE001 - reported as a blocker
                facts = {"schema": leases.FACTS_SCHEMA, "ready": False, "blockers": [f"probe failed: {error}"]}
            self.isolation = (time.monotonic(), mtime, facts)
        return self.isolation[2]

    def take_repairs(self, answer: object) -> None:
        """fixes/stall p6: guarded cleanup repairs the coordinator dispatched with its heartbeat answer. Each runs
        once at a time in a thread of its own (it may wait for a supervisor); the same receipt again returns its
        recorded outcome. A request past its validity is refused by procsup. Its outcome goes to the next sync."""
        from agautolab import procsup
        for r in (answer.get("cleanups") or []) if isinstance(answer, dict) else []:
            receipt = str(r.get("receipt") or "")
            with self.repair_lock:
                if not receipt or receipt in self.repairs_running:
                    continue
                self.repairs_running.add(receipt)

            def work(r=r, receipt=receipt) -> None:
                try:
                    out = procsup.repair(self.s.procs_root, str(r["handle"]), receipt=receipt, launch=str(r["launch"]), expect_revision=int(r["expectRevision"]),
                                         incident=str(r.get("incident") or ""), reason=str(r.get("reason") or ""), valid_until=float(r["validUntil"]) if r.get("validUntil") else None,
                                         generation=self.managed_scan.get("generation"))
                    self.log(f"managed process {r['handle']}: repair {receipt}: {out.get('state')} {out.get('action') or ''} → {out.get('result') or ''}")
                    report = {"instances": [], "results": [], "repairs": procsup.repairs_unacked(self.s.procs_root)}
                except procsup.Refusal as error:
                    self.log(f"managed process {r.get('handle')}: repair {receipt} refused: {error.code}: {error}")
                    report = {"instances": [], "results": [], "repairs": [], "refusals": [{"id": r.get("handle"), "receipt": receipt, "code": error.code, "detail": str(error)[:300]}]}
                except Exception as error:  # noqa: BLE001 - the claim (if any) is settled by reconciliation; the coordinator asks again
                    self.log(f"managed process {r.get('handle')}: repair {receipt} failed here: {error}")
                    report = None
                if report is not None:
                    try:
                        answer2 = self.wfe("exec", "process-sync", "--report-json", json.dumps(report))
                        for a in answer2.get("repairAcks", []) if isinstance(answer2, dict) else []:
                            procsup.repair_ack(self.s.procs_root, a["id"], a["receipt"])
                    except Exception as error:  # noqa: BLE001 - the next sync carries it
                        self.log(f"managed processes: repair outcome not delivered yet: {error}")
                self._managed = (0.0, self._managed[1])  # the next keeper pass scans again at once
                with self.repair_lock:
                    self.repairs_running.discard(receipt)
            threading.Thread(target=work, daemon=True, name=f"procsup-repair-{receipt[-12:]}").start()

    def display_facts(self) -> dict:
        """fixes/stall p7: whether this keeper can open a window on a person's display: macOS's graphical (Aqua) session
        of the keeper's own launchd domain, or an X11/Wayland display on Linux. A passing process self-test or an
        available worker says nothing of this. `presentations.disabled` in the process root pauses new openings here."""
        out: dict = {"platform": sys.platform, "session": None, "launch": False}
        try:
            if sys.platform == "darwin":
                name = subprocess.run(["/bin/launchctl", "managername"], capture_output=True, text=True, timeout=3).stdout.strip()
                out["session"] = "aqua" if name == "Aqua" else (name.lower() or None)
            elif os.environ.get("WAYLAND_DISPLAY") or os.environ.get("DISPLAY"):
                out["session"] = "wayland" if os.environ.get("WAYLAND_DISPLAY") else "x11"
        except (OSError, subprocess.SubprocessError):
            pass
        paused = (self.s.procs_root / "presentations.disabled").exists()
        out["launch"] = out["session"] in ("aqua", "x11", "wayland") and not paused
        if paused:
            out["paused"] = True
        return out

    def take_presentations(self, answer: object) -> None:
        """fixes/stall p7: native review windows WFE asks this display worker to open or stop (its heartbeat answer).
        A start is the opening's receipt: the bundle is fetched and verified against the frozen hashes and modes,
        then procsup starts the viewer under a presentation lifetime and returns once it acknowledged readiness.
        The same receipt again returns the same instance; a stop is bound to the opening's launch. Outcomes reach WFE
        in the next heartbeat's managed facts (the next beat is sent at once)."""
        from agautolab import procsup
        cmds = (answer.get("presentations") or {}) if isinstance(answer, dict) else {}
        for kind in ("stops", "starts"):
            for c in cmds.get(kind) or []:
                key = f"{kind}:{c.get('handle')}:{c.get('launch')}"
                with self.repair_lock:
                    if not c.get("handle") or key in self.present_running:
                        continue
                    self.present_running.add(key)

                def work(c=c, kind=kind, key=key) -> None:
                    root = self.s.procs_root
                    owner = dict(c.get("owner") or {})
                    try:
                        if kind == "stops":
                            out = procsup.present_stop(root, str(c["handle"]), str(c["launch"]), str(c.get("receipt") or ""), owner, str(c.get("reason") or "stopped by WFE"))
                            self.log(f"presentation {c['handle']}: stop ({c.get('reason')}): {out.get('state')}")
                        else:
                            out = self.present_start(c)
                            self.log(f"presentation {c['handle']}: {out.get('state')} ready={bool(out.get('ready'))} {((out.get('outcome') or {}).get('detail') or '')[:200]}")
                    except procsup.Refusal as error:
                        self.log(f"presentation {c.get('handle')}: {kind[:-1]} refused: {error.code}: {error}")
                    except Exception as error:  # noqa: BLE001 - WFE dispatches it again while it stands
                        self.log(f"presentation {c.get('handle')}: {kind[:-1]} failed here: {error}")
                    self._managed = (0.0, self._managed[1])  # scan again at once
                    self.last_beat = None  # and report it with the next beat
                    with self.repair_lock:
                        self.present_running.discard(key)
                threading.Thread(target=work, daemon=True, name=f"present-{kind}-{str(c.get('handle'))[-8:]}").start()

    def present_start(self, c: dict) -> dict:
        from agautolab import procsup
        root = self.s.procs_root
        handle, launch, receipt = str(c["handle"]), str(c["launch"]), str(c["receipt"])
        owner = dict(c.get("owner") or {})
        d = root / handle
        if (d / "record.json").is_file():
            return procsup.summary(procsup.read(d), d)  # the same opening again: never a second launch
        disp = self.display_facts()
        if not disp.get("launch"):
            return procsup.present_refuse(root, handle, receipt, launch, owner, "display", f"no graphical session for this keeper (session {disp.get('session')}{', paused' if disp.get('paused') else ''})")
        if time.time() > float(c.get("validUntil") or 0):
            return procsup.present_refuse(root, handle, receipt, launch, owner, "expired", "the dispatch arrived after its validity")
        try:
            bundle = self.present_bundle(c)
        except Exception as error:  # noqa: BLE001 - visible to WFE as the opening's failure
            return procsup.present_refuse(root, handle, receipt, launch, owner, "bundle", str(error)[:300])
        exe = bundle / str(c["launch_path"])
        argv = [str(exe), *[str(a) for a in c.get("args") or []]]
        resv = {"receipt": receipt, "launch": launch, "validUntil": float(c["validUntil"]), "expires": float(c["expires"]), "readySeconds": float(c.get("readySeconds") or procsup.READY_SECONDS)}
        return procsup.start(root, ident=handle, receipt=receipt, scope="presentation", owner=owner, argv=argv, deadline=0, cwd=str(bundle),
                             env={k: v for k, v in os.environ.items() if k not in ("WFE_ATTEMPT",)}, name=f"{owner.get('workflow')}/{owner.get('run')} {owner.get('node')}",
                             resources={"display": 1}, reservation=resv, release=str(AGAUTOLAB_ROOT))

    def prune_bundles(self) -> None:
        """fixes/stall p7: a fetched presentation bundle is kept while any presentation instance runs from it or its
        cleanup is not verified; otherwise removed a day after its last use (fetched again if it is opened again)."""
        from agautolab import procsup
        base = self.s.procs_root.parent / "present-bundles"
        if not base.is_dir():
            return
        pinned: set[str] = set()
        for d in procsup.instances(self.s.procs_root):
            with contextlib.suppress(Exception):
                rec = procsup.read(d)
                if rec.get("scope") == "presentation" and (rec["state"] != "ended" or (procsup.cleanup_now(rec) or {}).get("state") != "verified"):
                    pinned.add(str(Path((rec.get("params") or {}).get("cwd") or "")).rstrip("/"))
        for b in base.iterdir():
            with contextlib.suppress(OSError):
                if str(b) not in pinned and time.time() - b.stat().st_mtime > 86400:
                    shutil.rmtree(b, ignore_errors=True)
                    self.log(f"presentation bundle {b.name}: removed (unused for a day)")

    def present_bundle(self, c: dict) -> Path:
        """The frozen bundle on this host, by revision: fetched from WFE once, verified file by file (hash, size and
        executable mode) before any launch; a copy that no longer matches is fetched again, never used."""
        files = c.get("files") or []
        rev = str(c.get("revision") or "")
        if not rev.startswith("sha256:") or not files:
            raise RuntimeError("the dispatch names no frozen revision or files")
        base = self.s.procs_root.parent / "present-bundles"
        dest = base / rev[7:31]

        def verify(where: Path) -> str | None:
            for f in files:
                p = where / f["path"]
                if p.is_symlink() or not p.is_file():
                    return f"{f['path']} is missing"
                if p.stat().st_size != int(f["bytes"]):
                    return f"{f['path']} has another size"
                h = hashlib.sha256()
                with p.open("rb") as fh:
                    for chunk in iter(lambda: fh.read(1 << 20), b""):
                        h.update(chunk)
                if h.hexdigest() != f["sha256"]:
                    return f"{f['path']} does not match its frozen hash"
                if f.get("executable") and not os.access(p, os.X_OK):
                    return f"{f['path']} lost its executable mode"
            return None
        if dest.is_dir() and verify(dest) is None:
            os.utime(dest)  # its last use (prune_bundles)
            return dest
        base.mkdir(parents=True, exist_ok=True)
        tmp = base / f".fetch-{rev[7:19]}-{os.getpid()}-{threading.get_ident()}"
        shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir()
        self.wfe("exec", "present-bundle", "--receipt", str(c["receipt"]), "--dest", str(tmp), timeout=1800)
        for f in files:
            if f.get("executable"):
                p = tmp / f["path"]
                if p.is_file():
                    p.chmod(p.stat().st_mode | 0o755)
        problem = verify(tmp)
        if problem:
            shutil.rmtree(tmp, ignore_errors=True)
            raise RuntimeError(f"the fetched bundle does not match revision {rev[7:19]}: {problem}")
        shutil.rmtree(dest, ignore_errors=True)
        os.replace(tmp, dest)
        return dest

    def managed_self_test(self) -> None:
        """Once per boot and release: the supervisor's disposable self-test (sleep only); durable jobs are enabled
        on this host only once it passed."""
        from agautolab import procsup
        try:
            caps = procsup.capabilities(self.s.procs_root, self_test=True, release=str(AGAUTOLAB_ROOT))
            self.log(f"managed processes: self-test {'passed' if caps.get('durable') else 'FAILED'}: {json.dumps(caps.get('selfTest'))[:600]}")
        except Exception as error:  # noqa: BLE001 - reported as not enabled
            caps = {"durable": False, "error": str(error)}
            self.log(f"managed processes: self-test could not run: {error}")
        self.managed_caps = caps
        self.last_beat = None  # the result goes out with the next beat

    def godot_inventory(self) -> dict | None:
        """This host's Godot processes (fixes/stall p4; agautolab.godotps), at
        most every GODOT_INVENTORY_SECONDS: read-only evidence with the
        heartbeat; nothing is ever stopped from it. A failure is reported as
        an unavailable inventory, never as an empty one."""
        at, last = self._godot
        if last is not None and time.monotonic() - at < GODOT_INVENTORY_SECONDS:
            return last
        from agautolab import godotps
        attempts = {r.proc.pid: r.attempt for ex in self.executors() for r in ex.held() if r.proc is not None}
        try:
            report = godotps.inventory(attempts=attempts, services=self.service_pids)
        except Exception as error:  # noqa: BLE001 - reported as unavailable
            report = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "status": "unavailable", "detail": str(error), "processes": []}
        self._godot = (time.monotonic(), report)
        return report

    def tend(self, r: Running, due: dict) -> str:
        """One attempt's tick: stop or time out, read its session id, and end
        it once its process is gone. Returns executing, finished or
        stop-unconfirmed; a failure here is this attempt's alone."""
        if r.abandon:
            # A failed launch not yet confirmed stopped: keep stopping it.
            return self.abandon(r, r.abandon)
        if r.attempt in due:
            self.stop_group(r, "stop or cancel requested")
        elif time.monotonic() - r.started > self.s.timeout_seconds:
            r.timed_out = True
            self.stop_group(r, "the attempt's time budget ran out")
        self.attach(r)
        if r.abandon:
            return self.abandon(r, r.abandon)
        # An adopted process gone without its exit file is lost (p4: seen on
        # gpu-worker when the gate was killed): ended as such here, not held
        # forever while the reconcile is told it is still owned.
        if r.proc.poll() is None and not getattr(r.proc, "lost", False):
            self.watch_session_end(r)
            return "executing"
        self.attach(r)
        if r.abandon:
            return self.abandon(r, r.abandon)
        return self.finish(r)

    def tick(self) -> str:
        """Report (unless the keeper does), tend every attempt, then claim
        once. Returns finished when an attempt ended this tick, launched when
        one started, stop-unconfirmed, executing while attempts run, idle."""
        if self.keeper is None:
            self.keep()
        held = self.held()
        outcome = "idle"
        if held:
            due = {a["id"]: a for a in self.wfe("exec", "stops")}
            for r in held:
                try:
                    state = self.tend(r, due)
                except Exception as error:  # noqa: BLE001 - one attempt's failure; the others go on
                    self.log(f"attempt {r.attempt}: tick failed: {error}")
                    state = "executing"
                if state in ("finished", "stop-unconfirmed"):
                    return state
            outcome = "executing"
        if self.s.drain_file is not None and self.s.drain_file.exists():
            return outcome
        if not self.claim_due():
            return outcome
        claimed = self.claim_once()
        return claimed if claimed != "idle" else outcome

    def claim_due(self) -> bool:
        """Whether this pass claims (lighter_services p3): always without a local
        store, at the first pass, FULL_CLAIM_SECONDS after this lane's last claim,
        and whenever the store holds a queued job or cannot tell. A claim of an
        empty queue only reads, so skipping it changes nothing."""
        if self.remote is not None and self.remote.draining():
            return False  # the claim's own answer while the follower drains: idle, nothing asked
        if (self.store is None and self.remote is None) or self.last_claim is None or time.monotonic() - self.last_claim >= FULL_CLAIM_SECONDS:
            return True
        if self.remote is not None:
            return self.remote.queued() is not False
        return queued_job(self.store) is not False

    def claim_once(self) -> str:
        """Asks the coordinator for one more job of this lane and launches it.
        What may start is the coordinator's rule (improve_wfrun p4); here an
        idle answer is simply nothing to do now."""
        self.claiming = time.monotonic()
        self.last_claim = self.claiming
        try:
            return self._claim_once()
        finally:
            self.claiming = None

    def _claim_once(self) -> str:
        profiles, contract, digest, sessions = self.offer()
        claim = self.wfe("exec", "claim", "--backend", self.backend_label(),
                         "--profiles-json", json.dumps(profiles), "--contract", f"{CONTRACT_NAME}={digest}",
                         "--sessions-json", json.dumps(sessions),
                         *(("--lane", self.lane) if self.lane != DEFAULT_LANE else ()))
        if "idle" in claim:
            return "idle"
        cwd = Path(claim["cwd"])
        execution = claim.get("execution") or {}
        attempt = claim["attempt"]["id"]
        try:
            session = self.session_of(claim)
            argv, _, extra_env = self.agent_argv(cwd, execution.get("profile"), session)
            self.launch(claim, argv, extra_env, contract)
        except Exception as error:  # the launch failed: the attempt ends as interrupted
            self.log(f"attempt {attempt}: launch failed: {error}")
            self.report_context(claim, False, f"launch failed: {error}")
            spawned = next((r for r in self.held() if r.attempt == attempt), None)
            if spawned is not None:
                return self.abandon(spawned, f"launch failed: {error}")  # something was spawned
            self.wfe("exec", "finished", attempt, "--exit-code", "127")
            return "launch-failed"
        return "launched"

    def watch_session_end(self, r: Running) -> None:
        """A harness that wrote its session's final result but lives on is
        kept alive by what it left in the background; nothing wakes an ended
        session, so after a grace those processes are stopped and the
        attempt ends as the session did (project_migration p8 ex1)."""
        if r.log is None:
            return
        if r.session_ended is None:
            result = session_result(r.log)
            if result is None:
                return
            r.session_ended = time.monotonic()
            r.session_error = bool(result.get("is_error"))
            return
        if time.monotonic() - r.session_ended > SESSION_END_GRACE_SECONDS:
            r.leftover = True
            self.stop_group(r, f"the session ended {SESSION_END_GRACE_SECONDS}+ s ago and only processes it left in the background keep it alive")

    def finish(self, r: Running) -> str:
        """The attempt's leader is gone: clear its group and record the end.
        A failure to record keeps the attempt current; the next tick retries."""
        code = r.proc.poll()
        self.end_managed(r.attempt)
        try:  # the leader is gone; the group may still hold children
            os.killpg(r.proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        with contextlib.suppress(Exception):
            from agautolab import procsup
            procsup.unbind_attempt(self.s.procs_root, r.attempt)
        args = ["exec", "finished", r.attempt]
        if getattr(r.proc, "lost", False):
            args += ["--lost"]  # an adopted process gone without an exit file
        elif r.leftover:
            # Stopped for leftovers after the session's own end: it ended as its result says.
            args += ["--exit-code", "1" if r.session_error else "0"]
        elif code is not None and code < 0:
            args += ["--signal", signal.Signals(-code).name]
        else:
            args += ["--exit-code", str(code)]
        if r.abandon:
            args += ["--interrupted", r.abandon]
        elif r.timed_out and not getattr(r.proc, "lost", False):
            args += ["--interrupted", f"stopped at the time limit ({int(self.s.timeout_seconds)} s)", "--kind", "timeout"]
        if r.reported and not r.attached:
            args += ["--attached", r.reported]  # recorded with the end, or named in its detail
        if getattr(r.proc, "lost", False) or code is None or code != 0:
            LOGIN_DUE.set()  # failure_farming p3: a failed attempt may be a lost login; checked at the next beat
        result = self.wfe(*args)
        how = "lost" if getattr(r.proc, "lost", False) else f"signal {signal.Signals(-code).name}" if code is not None and code < 0 else f"exit {code}"
        how = f"{r.abandon}; {how}" if r.abandon else how
        how = f"session ended, leftover background processes stopped; {how}" if r.leftover else how
        self.log(f"attempt {r.attempt}: ended ({how}) → {result.get('outcome')}; checkpoint {(result.get('checkpoint') or {}).get('state')}")
        self.release(r)
        return "finished"

    def session_of(self, claim: dict) -> Session | None:
        """The conversation this attempt is launched in. A resume first checks
        that the conversation is still in this host's store: a missing one
        is replaced before launch (nothing ran in it in this attempt), and
        the claim is updated to the new session so the prompt is the whole
        bootstrap."""
        execution = claim.get("execution") or {}
        ss = execution.get("session") or {}
        if not ss.get("id"):
            return None
        if ss.get("mode") == "resume":
            stored = self.session_stored(execution.get("profile"), ss["id"])
            if stored is False:
                attempt = claim["attempt"]["id"]
                got = self.wfe("exec", "session", attempt, "--missing", "--detail", "no transcript in the harness store")
                self.log(f"attempt {attempt}: session {ss['id']} is missing on this host; replaced by {got.get('id')}")
                ss = {**ss, "mode": "new", "id": got.get("id"), "replaces": {"id": ss["id"], "reason": "missing on this host"}}
                execution["session"] = ss
                if not ss["id"]:
                    return None
        return Session(ss["mode"], ss["id"])

    def backend_label(self) -> str:
        if self.s.agent_command:
            return "trial command"
        try:
            agent = resolve_spec_role(SPEC, ROLE, profile_override=self.s.profile, check_available=False)
            return f"{agent.harness} / {agent.model}"
        except Exception as error:  # noqa: BLE001 - recorded, not fatal
            return f"unresolved ({error})"

    def adopt(self) -> None:
        """Takes back the attempts this executor's node left running before a
        restart (project_migration p7), so their stops and ends are handled
        here again: each by the executor of its lane (p8; an answer without a
        lane is the default lane's). Not done: the next ticks' reconcile
        judges the process."""
        try:
            live = self.wfe("exec", "adopt")
        except Exception as error:  # noqa: BLE001 - the reconcile handles it later
            self.log(f"adopt: not checked: {error}")
            return
        self.managed_authoritative = isinstance(live, list)
        for a in live if isinstance(live, list) else []:
            lane = a.get("lane") or DEFAULT_LANE
            # An ordinary lane this process does not serve as a loop of its own
            # is the default lane's (p4: every ordinary lane's work is one loop).
            ex = self if lane == DEFAULT_LANE else self.lanes.get(lane, self if lane not in self.s.lanes else None)
            if ex is None:
                # Not served here any more: its process is judged by the
                # coordinator's reconcile when it is gone.
                self.log(f"attempt {a['id']}: left running in lane {lane}, which this executor does not serve; not adopted")
                continue
            if any(r.attempt == a["id"] for r in ex.held()):
                continue
            log = Path(a["log"]) if a.get("log") else None
            ex.hold(Running(a["id"], Adopted(int(a["pid"]), Path(f"{log}.exit") if log else Path("/nonexistent")), time.monotonic(), log=log, lane=lane))  # type: ignore[arg-type]
            ex.log(f"attempt {a['id']}: adopted pid {a['pid']} left running before the restart")

    def loop(self, halt: threading.Event, once: bool = False) -> None:
        """Ticks until halted (or, with ``once``, until nothing is left to do)."""
        failures = Failures(self.log, "tick failed")
        while not halt.is_set():
            wait = POLL_SECONDS
            try:
                state = self.tick()
                failures.ok()
            except Exception as error:  # noqa: BLE001 - keep serving; the next tick retries
                wait = failures.failed(error)
                state = "error"
            if once and state in ("idle", "error"):
                break
            halt.wait(wait)
        for r in self.held():
            # The agent keeps running in its own session; a restarted executor
            # finds it alive and adopts it (adopt, reconcile).
            self.log(f"leaving attempt {r.attempt} (pid {r.proc.pid}) running")

    def keep_forever(self, halt: threading.Event) -> None:
        """The keeper (p4): heartbeat and reconcile on a thread of their own,
        so a launch or a publication in a tick never delays them."""
        failures = Failures(self.log, "keeper")
        while not halt.is_set():
            wait = POLL_SECONDS
            try:
                self.keep()
                failures.ok()
            except Exception as error:  # noqa: BLE001 - said; the next beat retries
                wait = failures.failed(error)
            halt.wait(wait)

    def keep_services(self, halt: threading.Event) -> None:
        """Project services (fixes/project-services, docs/services.md): this
        node's pass, on a thread of its own so that a clone never delays a
        heartbeat or a claim. Every minute while the node holds services,
        every five while it holds none (a new declaration is then picked up
        within that time)."""
        failures = Failures(self.log, "project services")
        halt.wait(SERVICES_FIRST_SECONDS)
        while not halt.is_set():
            wait = SERVICES_SECONDS
            try:
                answer = self.wfe("exec", "services", timeout=SERVICES_TIMEOUT_SECONDS)
                for line in answer.get("log", []):
                    self.log(f"services: {line}")
                if not answer.get("services"):
                    wait = SERVICES_IDLE_SECONDS
                self.service_pids = {int(x["pid"]): f"{x.get('project')}/{x.get('service')}" for x in answer.get("services") or []
                                     if isinstance(x, dict) and isinstance(x.get("pid"), int)}
                failures.ok()
            except Exception as error:  # noqa: BLE001 - said; the next pass retries
                wait = max(SERVICES_SECONDS, failures.failed(error))
            halt.wait(wait)

    def serve(self, once: bool = False) -> None:
        lanes = f"lanes {', '.join(self.lanes)} beside the default lane" if self.lanes else "the default lane"
        self.log(f"{self.name} workflow-run executor{f' (worker {self.s.worker})' if self.s.worker else ''}: {lanes}, as many attempts as the coordinator admits, polling every {POLL_SECONDS} s")
        gate = (f"claims skipped while {self.store_note} holds no queued job, a full claim per lane at least every {FULL_CLAIM_SECONDS:.0f} s"
                if self.store is not None or self.remote is not None else f"every pass claims ({self.store_note})")
        self.log(f"idle cost: {gate}; heartbeat every {HEARTBEAT_SECONDS:.0f} s and on a change of state")
        self.adopt()
        halt = threading.Event()
        if not once:
            self.keeper = threading.Thread(target=self.keep_forever, args=(halt,), daemon=True, name="wfexec-keeper")
            self.keeper.start()
            threading.Thread(target=self.keep_services, args=(halt,), daemon=True, name="wfexec-services").start()

        def leave(signum, frame):  # noqa: ARG001
            halt.set()

        signal.signal(signal.SIGTERM, leave)
        signal.signal(signal.SIGINT, leave)
        quiet = threading.Event()
        # Each extra lane ticks in a thread of its own (p8), so a long launch
        # or end in one lane never delays another; they end with this loop.
        workers = [threading.Thread(target=ex.loop, args=(halt, once), name=f"wfexec-{lane}") for lane, ex in self.lanes.items()]
        for t in workers:
            t.start()
        self.loop(halt, once)
        if not once:
            halt.set()
        for t in workers:
            t.join()
        quiet.set()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--once", action="store_true", help="return when nothing is left to do (trials)")
    parser.add_argument("--settings", type=Path, default=SETTINGS)
    args = parser.parse_args(argv)
    Executor(Settings.load(args.settings), log=lambda m: print(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {m}", flush=True)).serve(once=args.once)
    return 0


if __name__ == "__main__":
    sys.exit(main())
