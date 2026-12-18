"""Managed processes on a worker (fixes/stall p5): a supervisor per instance.

An agent starts long or detached work through ``agdev core process start``,
never by detaching a shell. This module is the worker-local half: it keeps
one directory per instance under ``<root>`` (the worker's ``.local/procs``),
spawns a supervisor that is independent of the harness's process group, and
lets that supervisor alone own the workload.

Lifetimes (devdocs fixes/stall p5 report1):

``attempt``  the default. Stopped when the attempt that started it ends
             (the executor says so, or its harness is gone), on its deadline,
             or by an explicit stop. Never survives the attempt.
``durable``  explicit. Survives the agent, the attempt, an executor restart
             and a hold. Ended by its own exit, an explicit stop, the run's
             or node's cancellation, a terminal run or its deadline. Its
             result is reported to the coordinator once per receipt.

The instance directory::

    record.json   ag.managed-process.v1, rewritten atomically, revision+1
    control/      0700: stop.json (a stop request), children.d/<pid> (engine
                  processes a launcher registered), never leaves the host
    out.log       stdout and stderr of the workload
    exit          ``exit <n>`` / ``signal <NAME>``, written by the supervisor
    progress      one line the workload may write (AGDEV_PROCESS_PROGRESS)
    work/         durable only: inputs/ (pinned copies) and out/ (outputs)

Ownership is proven, never inferred. The supervisor is the workload's parent
and does not reap it until its group is clean (the pid and group id cannot be
reused meanwhile); every other signal goes to a process whose (pid, start
time) was recorded at registration, on the same boot. Start times are clock
ticks since boot (Linux) or microseconds (macOS ``kern.proc``). On Linux the
workload dies with its supervisor (PR_SET_PDEATHSIG) and, where the user's
cgroup is delegated, lives in a cgroup of its own; on macOS a lost supervisor
leaves the workload, which reconciliation then stops by its identity (attempt
scope) or adopts (durable). A missing exit is reported as ``unknown``: never
success, never a relaunch.

fixes/stall p6: every instance has an immutable ``launch`` identity beside its
handle (a handle derives from a receipt and may come back after pruning).
``repair`` is the one guarded cleanup a warden retry reaches through the
coordinator: bound to the handle, launch and expected revision, claimed in
the record before it acts, it stops a live instance whose stop is due (the
ordinary stop path) or cleans an ended instance's proven survivors. It never
changes the work outcome, outputs, delivery or end time; its result is the
record's ``repair`` (kept until the coordinator acknowledges it).

fixes/stall p7: a third lifetime, ``presentation``: a native review window on a display worker. It is created only
from a WFE opening the keeper received (``reservation``: receipt, the launch identity WFE assigned, validity and the
readiness bound), never by ``agdev core process start``; it is outside attempt cleanup and result delivery; its
deadline is the opening's expiry, enforced here even offline. Its workload is the viewer itself (a macOS bundle's
binary, run directly), and it is available only once the viewer wrote its launch id to ``$AGDEV_PRESENT_READY``
after drawing its window (``ready``); without that acknowledgment within the bound it is stopped (``not-ready``).
An exit without a stop is the person closing it: never restarted here.

Run as a module (the CLI ``agdev core process`` calls it with the worker's
root): ``python -m agautolab.procsup <start|status|wait|logs|stop|list|
reconcile|end-attempt|ack|register-child|capabilities|supervise|repair|
repair-ack> …``.
Every command prints one JSON object.
"""
from __future__ import annotations

import argparse
import calendar
import contextlib
import ctypes
import ctypes.util
import fcntl
import hashlib
import json
import os
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

SCHEMA = "ag.managed-process.v1"
CAPS_SCHEMA = "ag.managed-process-capabilities.v1"
ATTEMPT_DEADLINE = 30 * 60
ATTEMPT_DEADLINE_MAX = 6 * 3600
DURABLE_DEADLINE_MAX = 7 * 24 * 3600
PRESENTATION_DEADLINE_MAX = 24 * 3600
READY_SECONDS = 60.0
GRACE_SECONDS = 10.0
POLL = 0.25
START_TIMEOUT = 30.0
RESERVED_STALE = 120.0
REPAIR_WAIT = 30.0
WAIT_MAX = 100.0
LOG_CHUNK = 64 * 1024
LINUX = sys.platform.startswith("linux")
DARWIN = sys.platform == "darwin"

# The workload's launch gate: argv[1] is the read end of the supervisor's pipe.
# Anything but `go` (EOF: the supervisor is gone) exits before the command runs.
# It execs the command, so the registered identity is the command's own.
GATE = (
    "import os,sys\n"
    "fd=int(sys.argv[1])\n"
    "go=os.read(fd,2)\n"
    "os.close(fd)\n"
    "go==b'go' or os._exit(75)\n"
    "os.execvp(sys.argv[2],sys.argv[2:])\n"
)


class Refusal(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ---- identity -------------------------------------------------------------------------------------

_libc = None


def _c():
    global _libc
    if _libc is None:
        _libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
    return _libc


def boot_id() -> str | None:
    """This host's boot identity: Linux's boot_id, macOS's kern.boottime."""
    if LINUX:
        try:
            return Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        except OSError:
            return None
    if DARWIN:
        buf = ctypes.create_string_buffer(16)
        size = ctypes.c_size_t(16)
        if _c().sysctlbyname(b"kern.boottime", buf, ctypes.byref(size), None, 0) != 0:
            return None
        sec, usec = struct.unpack_from("qi", buf, 0)
        return f"boottime:{sec}.{usec:06d}"
    return None


def start_of(pid: int) -> str | None:
    """A live process's start identity on this boot, or None when it is gone
    (a zombie still has its start)."""
    if pid <= 0:
        return None
    if LINUX:
        try:
            raw = Path(f"/proc/{pid}/stat").read_text()
        except OSError:
            return None
        rest = raw[raw.rindex(")") + 2:].split()
        return f"ticks:{rest[19]}"
    if DARWIN:
        mib = (ctypes.c_int * 4)(1, 14, 1, pid)  # CTL_KERN, KERN_PROC, KERN_PROC_PID
        buf = ctypes.create_string_buffer(1024)
        size = ctypes.c_size_t(len(buf))
        if _c().sysctl(mib, 4, buf, ctypes.byref(size), None, 0) != 0 or size.value == 0:
            return None
        sec, usec = struct.unpack_from("qi", buf, 0)  # kp_proc.p_starttime
        return f"usec:{sec}.{usec:06d}"
    return None


def same(ident: dict | None) -> bool:
    """Whether the recorded {pid, start, boot} is this very process, alive now."""
    if not ident or not ident.get("pid") or not ident.get("start"):
        return False
    if ident.get("boot") and ident["boot"] != boot_id():
        return False
    return start_of(int(ident["pid"])) == ident["start"]


def ident_of(pid: int) -> dict | None:
    s = start_of(pid)
    return {"pid": pid, "start": s, "boot": boot_id()} if s else None


def group_members(pgid: int) -> list[int]:
    """Live (non-zombie) members of a process group."""
    return group_members_checked(pgid) or []


def group_members_checked(pgid: int) -> list[int] | None:
    """Live (non-zombie) members of a process group; None when the process table could not be read
    (fixes/stall p6: an unreadable membership is never zero survivors)."""
    try:
        done = subprocess.run(["ps", "-A", "-o", "pid=,pgid=,stat="], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0 or not done.stdout.strip():
        return None
    out = done.stdout
    members = []
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[1] == str(pgid) and not parts[2].startswith("Z"):
            members.append(int(parts[0]))
    return members


def process_table() -> dict[int, tuple[int, int]] | None:
    """pid → (ppid, pgid) of every process now; None when the table could not be read."""
    try:
        done = subprocess.run(["ps", "-A", "-o", "pid=,ppid=,pgid="], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0:
        return None
    table: dict[int, tuple[int, int]] = {}
    for line in done.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 3 and all(x.lstrip("-").isdigit() for x in parts[:3]):
            table[int(parts[0])] = (int(parts[1]), int(parts[2]))
    return table or None


def ancestors(pid: int, table: dict[int, tuple[int, int]]) -> list[int]:
    """pid's ancestry, nearest first (pid itself excluded), up to launchd/init."""
    out: list[int] = []
    cur = table.get(pid, (0, 0))[0]
    while cur > 1 and cur not in out and len(out) < 256:
        out.append(cur)
        cur = table.get(cur, (0, 0))[0]
    return out


def group_is_ours(w: dict) -> bool:
    """Whether signalling the recorded group can reach only our processes. The
    leader verified alive: yes. Otherwise no process may lead a group of that
    id: a group cannot be created with an id that is not its creator's pid,
    and our group keeps its id while any member lives."""
    if same(w):
        return True
    pgid = int(w.get("pgid") or 0)
    if not pgid:
        return False
    if start_of(pgid) is None:
        return True
    try:
        return os.getpgid(pgid) != pgid
    except OSError:
        return True


# ---- linux containment ------------------------------------------------------------------------------

def own_cgroup() -> Path | None:
    if not LINUX:
        return None
    try:
        line = next(x for x in Path("/proc/self/cgroup").read_text().splitlines() if x.startswith("0::"))
    except (OSError, StopIteration):
        return None
    p = Path("/sys/fs/cgroup") / line[3:].lstrip("/")
    return p if p.is_dir() else None


def cgroup_members(cg: Path) -> list[int]:
    try:
        return [int(x) for x in (cg / "cgroup.procs").read_text().split()]
    except (OSError, ValueError):
        return []


def make_cgroup(name: str) -> Path | None:
    """A child cgroup of this process's own, where the user's cgroup is delegated."""
    base = own_cgroup()
    if base is None or not os.access(base, os.W_OK):
        return None
    cg = base / name
    try:
        cg.mkdir(exist_ok=True)
        return cg if (cg / "cgroup.procs").exists() else None
    except OSError:
        return None


def cgroup_kill(cg: Path) -> None:
    try:
        (cg / "cgroup.kill").write_text("1")
        return
    except OSError:
        pass
    for pid in cgroup_members(cg):
        with contextlib.suppress(OSError):
            os.kill(pid, signal.SIGKILL)


def _pdeathsig() -> None:
    with contextlib.suppress(Exception):
        ctypes.CDLL(ctypes.util.find_library("c") or "libc.so.6", use_errno=True).prctl(1, signal.SIGKILL)


# ---- records --------------------------------------------------------------------------------------

def root_of(given: str | None) -> Path:
    r = given or os.environ.get("AGDEV_PROCS_ROOT")
    if not r:
        raise Refusal("no-root", "the worker's process root is unknown (AGDEV_PROCS_ROOT; agdev core process sets it)")
    p = Path(r)
    p.mkdir(parents=True, exist_ok=True)
    return p


@contextlib.contextmanager
def locked(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


@contextlib.contextmanager
def oplock(d: Path, blocking: bool = True):
    """fixes/stall p6: one operation at a time per instance (a guarded repair, a reconciliation, a prune).
    Separate from the record lock, which every single write takes, so a supervisor can still write while a
    repair waits for it. Non-blocking: yields False when another operation holds it."""
    with open(d / "op.lock", "a+") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        except BlockingIOError:
            yield False
            return
        try:
            yield True
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def launch_of(rec: dict) -> str:
    """The instance's immutable launch identity (fixes/stall p6). Recorded at creation; for a record written
    before p6, derived from what never changes in it."""
    if rec.get("launch"):
        return str(rec["launch"])
    basis = f"{rec.get('id')}|{rec.get('receipt')}|{rec.get('created')}|{rec.get('boot')}"
    return "ln-" + hashlib.sha256(basis.encode()).hexdigest()[:16]


def cleanup_now(rec: dict) -> dict | None:
    """The cleanup state now: a finished repair's, else the instance's own (which a repair never rewrites)."""
    r = rec.get("repair") or {}
    if r.get("state") == "done" and r.get("cleanup"):
        return r["cleanup"]
    return rec.get("cleanup")


def stop_obligation(rec: dict, d: Path | None = None) -> dict | None:
    """Why this instance must stop now, and since when: a stop request, a stop in progress, or its deadline."""
    if rec.get("state") == "ended":
        return None
    st = rec.get("stopping") or {}
    if st.get("at"):
        return {"reason": st.get("reason"), "at": st.get("at"), "kind": "stopping"}
    if d is not None:
        with contextlib.suppress(Exception):
            req = json.loads((d / "control" / "stop.json").read_text())
            return {"reason": str(req.get("reason") or "requested")[:200], "at": req.get("at"), "kind": "requested"}
    dl = rec.get("deadlineEpoch")
    if dl and time.time() >= float(dl):
        return {"reason": "deadline", "at": rec.get("deadline"), "kind": "deadline"}
    return None


def read(d: Path) -> dict:
    return json.loads((d / "record.json").read_text())


def write(d: Path, rec: dict) -> dict:
    rec["revision"] = int(rec.get("revision", 0)) + 1
    rec["updated"] = now_iso()
    tmp = d / f".record.{os.getpid()}.tmp"
    tmp.write_text(json.dumps(rec, indent=1, sort_keys=True) + "\n")
    os.replace(tmp, d / "record.json")
    return rec


def change(d: Path, fn) -> dict:
    """Read, change and write one record under its lock; fn returns False to keep it unchanged."""
    with locked(d / "lock"):
        rec = read(d)
        if fn(rec) is False:
            return rec
        return write(d, rec)


def instances(root: Path) -> list[Path]:
    return sorted(p for p in root.glob("mp-*") if (p / "record.json").is_file())


def find(root: Path, ident: str) -> Path:
    d = root / ident
    if not (d / "record.json").is_file():
        raise Refusal("unknown", f"no managed process {ident} on this worker")
    return d


def summary(rec: dict, d: Path | None = None) -> dict:
    """What leaves the host: no argv, environment, paths or control data."""
    out = {k: rec.get(k) for k in ("id", "receipt", "scope", "name", "state", "revision", "deadline", "created", "started", "ended",
                                   "resources", "outcome", "cleanup", "delivery", "containment", "grace")}
    if rec.get("scope") == "presentation":
        # fixes/stall p7: the viewer's readiness acknowledgment and the opening it belongs to.
        out["ready"] = rec.get("ready")
        out["present"] = {k: (rec.get("reservation") or {}).get(k) for k in ("receipt", "validUntil", "readySeconds")}
    out["owner"] = {k: (rec.get("owner") or {}).get(k) for k in ("workspace", "workflow", "run", "node", "attempt", "worker", "uid")}
    if rec.get("obligationRefused"):
        out["obligationRefused"] = rec["obligationRefused"]
    # fixes/stall p6: the immutable launch identity, the stop obligation, the cleanup now and a repair's receipt.
    out["launch"] = launch_of(rec)
    out["stop"] = stop_obligation(rec, d)
    out["cleanupNow"] = cleanup_now(rec)
    if rec.get("repair"):
        out["repair"] = {k: rec["repair"].get(k) for k in ("receipt", "incident", "state", "result", "action", "before", "after", "at", "claimed", "cleanup", "generation", "acked")}
    if rec.get("outputs"):
        out["outputs"] = {"count": len(rec["outputs"].get("files", [])), "missing": rec["outputs"].get("missing", [])}
    if d is not None:
        with contextlib.suppress(OSError):
            p = (d / "progress").read_text(errors="replace").strip().splitlines()
            if p:
                out["progress"] = p[-1][:200]
    return out


def digest_of(params: dict) -> str:
    return "sha256:" + hashlib.sha256(json.dumps(params, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def manifest(base: Path, limit: int = 5000) -> list[dict]:
    files = []
    if not base.exists():
        return files
    for p in sorted(base.rglob("*")):
        if p.is_file() and not p.is_symlink():
            files.append({"path": str(p.relative_to(base)), "sha256": sha256_file(p), "bytes": p.stat().st_size})
            if len(files) >= limit:
                break
    return files


def draining(root: Path) -> str | None:
    """The worker claims nothing new while its follower switches releases (update.json drain) or the
    coordinator's local executor drains (exec/drain): no new managed launch either."""
    with contextlib.suppress(Exception):
        if json.loads((root.parent / "worker" / "update.json").read_text()).get("drain"):
            return "this worker is switching releases (update.json drain)"
    if (root.parent / "exec" / "drain").exists():
        return "this host's executor is draining for an update"
    return None


# ---- who is asking (fixes/ch0010 p2) ----------------------------------------------------------------
#
# The executor writes one binding per attempt it launches, before the launch gate opens:
# <root>/attempts/<attempt>.json  {attempt, worker, runUid, workspace, workflow, run, node, gate: {pid, start, boot}}.
# A caller is that attempt only when it descends from the recorded gate (pid AND start identity on this boot), or from
# the supervisor of a live attempt-scope instance of that attempt. WFE_ATTEMPT, --by, a handle or a PID selects; it
# never proves. The binding is written by the executor; on a shared OS account it is still writable by the workload
# (recorded for P3), but a process cannot make itself the descendant of another attempt's gate.

STOP_AUTH = "ag.process-stop-auth.v1"
OBLIGATION = "ag.process-stop.v1"


def bindings_dir(root: Path) -> Path:
    return root / "attempts"


def bind_attempt(root: Path, attempt: str, gate_pid: int, facts: dict) -> dict:
    """The executor's: binds an attempt to its launch gate's identity (before the gate opens)."""
    ident = ident_of(gate_pid)
    if not ident:
        raise Refusal("attempt-unverified", f"the launch gate {gate_pid} of {attempt} is not alive; nothing is bound")
    b = {"schema": "ag.attempt-binding.v1", "attempt": attempt, "gate": ident, "bound": now_iso(),
         **{k: facts.get(k) for k in ("worker", "runUid", "workspace", "workflow", "run", "node")}}
    d = bindings_dir(root)
    d.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = d / f".{attempt}.{os.getpid()}.tmp"
    tmp.write_text(json.dumps(b, sort_keys=True) + "\n")
    os.replace(tmp, d / f"{attempt}.json")
    return b


def unbind_attempt(root: Path, attempt: str) -> None:
    with contextlib.suppress(OSError):
        (bindings_dir(root) / f"{attempt}.json").unlink()


def binding_of(root: Path, attempt: str) -> dict | None:
    if not attempt or "/" in attempt or attempt.startswith("."):
        return None
    with contextlib.suppress(Exception):
        return json.loads((bindings_dir(root) / f"{attempt}.json").read_text())
    return None


def live_bindings(root: Path) -> list[dict]:
    out = []
    d = bindings_dir(root)
    for f in sorted(d.glob("*.json")) if d.is_dir() else []:
        with contextlib.suppress(Exception):
            b = json.loads(f.read_text())
            if same(b.get("gate")):
                out.append(b)
    return out


def prune_bindings(root: Path) -> list[str]:
    """Bindings whose gate is gone (an attempt that ended while its executor was away)."""
    gone = []
    d = bindings_dir(root)
    for f in sorted(d.glob("*.json")) if d.is_dir() else []:
        with contextlib.suppress(Exception):
            if not same(json.loads(f.read_text()).get("gate")):
                f.unlink()
                gone.append(f.stem)
    return gone


def caller_inside(root: Path, pid: int | None = None) -> dict | None:
    """The live attempt whose process tree the caller (default: this process's parent chain) is in, with how:
    {attempt, binding, via: gate|managed}. None when it is inside no live attempt of this worker; raises
    `unavailable` when the process table cannot be read (never treated as outside)."""
    table = process_table()
    if table is None:
        raise Refusal("unavailable", "the process table could not be read; the caller cannot be verified, nothing was done")
    chain = ancestors(pid or os.getpid(), table)
    binds = live_bindings(root)
    by_gate = {int(b["gate"]["pid"]): b for b in binds}
    sups: dict[int, dict] = {}
    for d in instances(root):
        with contextlib.suppress(Exception):
            rec = read(d)
            if rec.get("state") != "ended" and rec.get("scope") == "attempt" and same(rec.get("supervisor")):
                sups[int(rec["supervisor"]["pid"])] = rec
    for p in chain:
        b = by_gate.get(p)
        if b and same(b.get("gate")):
            return {"attempt": b["attempt"], "binding": b, "via": "gate"}
        rec = sups.get(p)
        if rec:
            b = binding_of(root, str((rec.get("owner") or {}).get("attempt") or ""))
            if b and same(b.get("gate")):
                return {"attempt": b["attempt"], "binding": b, "via": "managed"}
    return None


def verify_attempt(root: Path, attempt: str | None) -> dict:
    """The executor-held evidence that the caller is `attempt`: its binding, live gate and the caller's ancestry."""
    if not attempt:
        raise Refusal("no-attempt", "no attempt named (WFE_ATTEMPT); a managed process belongs to an executing attempt")
    b = binding_of(root, attempt)
    if not b:
        raise Refusal("attempt-unverified", f"attempt {attempt} has no launch binding on this worker; it was not launched here, or by a release before ch-0010 p2. Nothing was done")
    if not same(b.get("gate")):
        raise Refusal("attempt-stale", f"attempt {attempt}'s launch gate is gone: the attempt has ended")
    inside = caller_inside(root)
    if not inside:
        raise Refusal("not-owner", f"this command does not run inside attempt {attempt}'s process tree (its launch gate or one of its managed processes); WFE_ATTEMPT names an attempt, it does not prove one. Nothing was done")
    if inside["attempt"] != attempt:
        raise Refusal("foreign", f"this command runs inside attempt {inside['attempt']}, not {attempt}")
    return inside


def verify_owner_route(root: Path) -> None:
    """The owner's route (a person's terminal, host maintenance): refused from inside any live attempt here."""
    inside = caller_inside(root)
    if inside:
        raise Refusal("owner-route", f"--owner is a person's or the host's route; this command runs inside attempt {inside['attempt']}. Stop your own handle without --owner")


def stop_auth(root: Path, d: Path, rec: dict, *, attempt: str | None, owner: bool, launch: str | None, run_uid: str | None = None) -> dict:
    """Who may write this stop request, decided before any control write (workers.md *Who may stop what*)."""
    if launch and launch_of(rec) != launch:
        raise Refusal("launch", f"{rec['id']} is launch {launch_of(rec)} now, not {launch}: the handle names another instance; nothing was stopped")
    if owner:
        verify_owner_route(root)
        if rec.get("scope") == "presentation":
            raise Refusal("scope", f"{rec['id']} is a review window: it is stopped with agdev core present stop, not process stop")
        return {"kind": "owner"}
    inside = verify_attempt(root, attempt)
    b = inside["binding"]
    o = rec.get("owner") or {}
    if rec.get("scope") == "presentation":
        raise Refusal("scope", f"{rec['id']} is a review window (presentation): its own lifecycle stops it (agdev core present stop); an agent's process stop is refused")
    if not o.get("uid") or not o.get("bound"):
        raise Refusal("unverifiable", f"{rec['id']} was started without a verified launch binding (before ch-0010 p2): its owner cannot be proven, so an agent cannot stop it. Its attempt's end, its deadline or the owner's route stops it")
    if o.get("uid") != b.get("runUid"):
        raise Refusal("foreign", f"{rec['id']} belongs to another run ({o.get('workflow')}/{o.get('run')}); nothing was stopped")
    if rec.get("scope") == "attempt" and o.get("attempt") != b["attempt"]:
        raise Refusal("foreign", f"{rec['id']} belongs to attempt {o.get('attempt')}, not {b['attempt']}: an attempt process is stopped by its own attempt (or ends with it)")
    if rec.get("scope") == "durable" and run_uid != o.get("uid"):
        raise Refusal("durable-route", f"{rec['id']} is a durable job: its stop is recorded in its run first (agdev core process stop does that), then carried out here")
    return {"kind": "attempt", "attempt": b["attempt"], "uid": b.get("runUid"), "via": inside["via"]}


# ---- capabilities ---------------------------------------------------------------------------------

def capabilities(root: Path, self_test: bool = False, release: str | None = None) -> dict:
    """What this host can guarantee. Durable launches need a passed self-test on
    this boot and release; it is cached in <root>/capabilities.json."""
    root.mkdir(parents=True, exist_ok=True)
    cache = root / "capabilities.json"
    boot = boot_id()
    with contextlib.suppress(Exception):
        c = json.loads(cache.read_text())
        if c.get("boot") == boot and c.get("release") == release and (c.get("selfTest") or not self_test):
            return c
    cg = own_cgroup()
    caps = {
        "schema": CAPS_SCHEMA, "at": now_iso(), "platform": sys.platform, "boot": boot, "release": release,
        "identity": ("proc-ticks" if LINUX else "kern.proc-usec" if DARWIN else None) if start_of(os.getpid()) else None,
        "pdeathsig": LINUX,
        "cgroup": {"path": bool(cg), "delegated": bool(cg and os.access(cg, os.W_OK))} if LINUX else None,
    }
    if self_test:
        caps["selfTest"] = run_self_test(root)
    caps["durable"] = bool(caps.get("selfTest", {}).get("ok"))
    with contextlib.suppress(OSError):
        cache.write_text(json.dumps(caps, indent=1) + "\n")
    return caps


def run_self_test(root: Path) -> dict:
    """Disposable checks with `sleep` only (no display, no GPU): a supervised workload
    and an unrelated process; the supervisor is SIGKILLed; what survives is recorded,
    then reconciliation must end the workload by its identity and leave the other."""
    sleep = shutil.which("sleep") or "/bin/sleep"
    t = Path(tempfile.mkdtemp(prefix="selftest-", dir=root))
    other = subprocess.Popen([sleep, "60"], start_new_session=True)
    result: dict = {"at": now_iso()}
    try:
        rec = start(t, ident="mp-selftest", receipt="selftest", scope="attempt", owner={"worker": "self-test"}, argv=[sleep, "60"],
                    deadline=60, cwd=str(t), env=dict(os.environ))
        d = t / "mp-selftest"
        result["registered"] = rec.get("state") == "running" and bool((rec.get("workload") or {}).get("start"))
        w, sup = rec.get("workload") or {}, rec.get("supervisor") or {}
        result["containment"] = rec.get("containment")
        os.kill(int(sup["pid"]), signal.SIGKILL)
        time.sleep(1.5)
        result["workloadAfterSupervisorKill"] = "alive" if same(w) else "gone"
        reconcile(t, holding=[], authoritative=True)
        rec = read(d)
        result["afterReconcile"] = {"state": rec.get("state"), "work": (rec.get("outcome") or {}).get("work"), "cleanup": (rec.get("cleanup") or {}).get("state")}
        result["workloadGone"] = not same(w)
        result["unrelatedSurvived"] = other.poll() is None
        # A stop by handle of a second instance, revalidated, with the unrelated one still alive.
        rec2 = start(t, ident="mp-selftest2", receipt="selftest2", scope="attempt", owner={"worker": "self-test"}, argv=[sleep, "60"],
                     deadline=60, cwd=str(t), env=dict(os.environ))
        stopped = stop(t, "mp-selftest2", reason="self-test", wait=15)
        result["stopByHandle"] = {"state": stopped.get("state"), "cleanup": (stopped.get("cleanup") or {}).get("state")}
        result["unrelatedSurvivedStop"] = other.poll() is None
        result["ok"] = bool(result["registered"] and result["workloadGone"] and result["unrelatedSurvived"] and result["unrelatedSurvivedStop"]
                            and result["afterReconcile"]["cleanup"] == "verified" and stopped.get("state") == "ended"
                            and (stopped.get("cleanup") or {}).get("state") == "verified" and rec2.get("state") == "running")
    except Exception as error:  # noqa: BLE001 - recorded as a failed self-test
        result["ok"] = False
        result["error"] = f"{type(error).__name__}: {error}"
    finally:
        other.kill()
        other.wait()
        shutil.rmtree(t, ignore_errors=True)
    return result


# ---- start ----------------------------------------------------------------------------------------

def start(root: Path, *, ident: str, receipt: str, scope: str, owner: dict, argv: list[str], deadline: float, cwd: str | None,
          env: dict[str, str], name: str | None = None, inputs: list[str] | None = None, expect: list[str] | None = None,
          resources: dict | None = None, grace: float = GRACE_SECONDS, leader: dict | None = None, require_durable: bool = False,
          release: str | None = None, reservation: dict | None = None) -> dict:
    """Reserve an instance, spawn its supervisor and return once the workload is
    registered and released (state running) or could not start. The same receipt
    with the same parameters returns the existing instance; other parameters are refused."""
    if scope not in ("attempt", "durable", "presentation"):
        raise Refusal("shape", "scope is attempt or durable")
    if (scope == "presentation") != bool(reservation):
        # fixes/stall p7: a presentation lifetime exists only for a WFE opening the keeper received.
        raise Refusal("shape", "a presentation lifetime is created only from a WFE opening (agdev core present open or a review's Start review), never by process start")
    if reservation and time.time() > float(reservation.get("validUntil") or 0):
        raise Refusal("expired", "the opening's dispatch is no longer valid; WFE dispatches it again if it still stands")
    if reservation:
        deadline = float(reservation.get("expires") or 0) - time.time()
    if not argv:
        raise Refusal("shape", "no command given")
    if not ident.startswith("mp-") or "/" in ident:
        raise Refusal("shape", "an instance id is mp-<id>")
    limit = DURABLE_DEADLINE_MAX if scope == "durable" else PRESENTATION_DEADLINE_MAX if scope == "presentation" else ATTEMPT_DEADLINE_MAX
    if not 0 < deadline <= limit:
        raise Refusal("deadline", f"the deadline must be within (0, {limit}] seconds for {scope} scope")
    params = {"argv": argv, "cwd": cwd, "scope": scope, "deadlineSeconds": deadline, "inputs": inputs or [], "expect": expect or [],
              "resources": resources or {}, "owner": {k: owner.get(k) for k in ("workspace", "workflow", "run", "node")}}
    if reservation:
        # The same opening dispatched again has the same parameters: its expiry is absolute, not a remaining time.
        params["launch"] = reservation.get("launch")
        params["deadlineSeconds"] = None
        params["expires"] = reservation.get("expires")
    dg = digest_of(params)
    with locked(root / ".lock"):
        for d in instances(root):
            try:
                rec = read(d)
            except Exception:  # noqa: BLE001 - an unreadable record names no receipt
                continue
            if rec.get("receipt") == receipt:
                if rec.get("digest") != dg:
                    raise Refusal("receipt-conflict", f"receipt {receipt} already started {rec['id']} with other parameters; a deliberate rerun needs a new receipt")
                return summary(rec, d) | {"existing": True}
        why = draining(root)
        if why:
            raise Refusal("draining", f"{why}; start it again after the switch")
        if (root / "launches.disabled").exists():
            # The rollback control (fixes/stall p5): new launches off; inspection, stops, results and cleanup go on.
            raise Refusal("disabled", "new managed launches are disabled on this host (launches.disabled); run the work in the foreground or delegate it")
        if scope == "durable" and require_durable:
            caps = capabilities(root, release=release)
            if not caps.get("durable"):
                raise Refusal("unsupported", "durable jobs are not enabled on this worker: its supervisor self-test has not passed on this boot and release")
        d = root / ident
        if d.exists():
            raise Refusal("exists", f"{ident} exists with another receipt")
        d.mkdir()
        (d / "control").mkdir(mode=0o700)
        (d / "control" / "children.d").mkdir(mode=0o700)
        rec = {"schema": SCHEMA, "id": ident, "receipt": receipt, "digest": dg, "scope": scope, "name": name, "owner": owner,
               "params": params, "state": "reserved", "revision": 0, "boot": boot_id(), "created": now_iso(), "started": None, "ended": None,
               "launch": str(reservation["launch"]) if reservation else "ln-" + os.urandom(8).hex(),
               "reservation": reservation, "ready": None,
               "deadline": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + deadline)), "deadlineEpoch": time.time() + deadline,
               "grace": grace, "resources": resources or {}, "leader": leader, "supervisor": None, "workload": None, "children": [],
               "containment": None, "outcome": None, "cleanup": None,
               "delivery": {"state": "pending" if scope == "durable" else "none"}, "release": release}
        write(d, rec)
    try:
        if scope == "durable":
            work = d / "work"
            (work / "out").mkdir(parents=True)
            pinned = []
            for given in inputs or []:
                src = Path(given)
                dst = work / "inputs" / src.name
                dst.parent.mkdir(parents=True, exist_ok=True)
                if src.is_dir():
                    shutil.copytree(src, dst, symlinks=True)
                else:
                    shutil.copy2(src, dst)
                pinned.append({"name": src.name, "files": manifest(dst) if dst.is_dir() else [{"path": src.name, "sha256": sha256_file(dst), "bytes": dst.stat().st_size}]})
            change(d, lambda r: r.__setitem__("inputs", pinned))
        child_env = {k: v for k, v in env.items()}
        child_env.update({"AGDEV_PROCESS_ID": ident, "AGDEV_PROCESS_DIR": str(d), "AGDEV_PROCESS_PROGRESS": str(d / "progress")})
        if scope in ("durable", "presentation"):
            child_env.pop("WFE_ATTEMPT", None)  # a durable job records nothing in the run itself
            child_env["AGDEV_PROCESS_OUT"] = str(d / "work" / "out")
            child_env["AGDEV_PROCESS_INPUTS"] = str(d / "work" / "inputs")
        if scope == "presentation":
            child_env["AGDEV_PRESENT_READY"] = str(d / "ready.ack")
            child_env["AGDEV_PRESENT_LAUNCH"] = str(reservation["launch"])
        sup = subprocess.Popen([sys.executable, "-m", "agautolab.procsup", "supervise", str(d)], env=child_env, cwd=cwd or str(d),
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=open(d / "supervisor.log", "ab"),
                               start_new_session=True, close_fds=True)
        # Reaped while this process lives, so a dead supervisor is never mistaken for a live (zombie) one.
        threading.Thread(target=sup.wait, daemon=True).start()
    except Exception as error:  # noqa: BLE001 - recorded as start-failed
        change(d, lambda r: r.update(state="ended", ended=now_iso(), outcome={"work": "start-failed", "detail": str(error)[:400]},
                                     cleanup={"state": "verified", "detail": "nothing was spawned", "at": now_iso()}))
        return summary(read(d), d)
    end = time.monotonic() + START_TIMEOUT + (float(reservation.get("readySeconds") or READY_SECONDS) if reservation else 0.0)
    while time.monotonic() < end:
        rec = read(d)
        # A presentation answers once its viewer acknowledged readiness (or it ended): a live wrapper alone is not available.
        if rec["state"] in ("running", "stopping", "ended") and (scope != "presentation" or rec.get("ready") or rec["state"] != "running"):
            return summary(rec, d) | {"workload": rec.get("workload"), "supervisor": rec.get("supervisor")}
        if sup.poll() is not None and rec["state"] in ("reserved", "starting"):
            break
        time.sleep(0.05)
    # The supervisor never registered the workload: it is ended here, by the same reconciliation as a crash.
    reconcile_one(d, holding=None, authoritative=False, force_start_check=True)
    rec = read(d)
    return summary(rec, d) | {"workload": rec.get("workload"), "supervisor": rec.get("supervisor")}


# ---- the supervisor -------------------------------------------------------------------------------

def supervise(d: Path) -> int:
    """The supervisor's own loop (spawned by start, in a session of its own)."""
    rec = read(d)
    if rec["state"] != "reserved":
        return 0
    me = ident_of(os.getpid())
    rec = change(d, lambda r: r.update(state="starting", supervisor=me))
    argv = rec["params"]["argv"]
    cwd = rec["params"].get("cwd") or str(d / "work" if rec["scope"] == "durable" else d)
    gate_r, gate_w = os.pipe()
    cg = make_cgroup(f"agdev-{rec['id']}") if LINUX else None
    try:
        with open(d / "out.log", "ab") as out:
            child = subprocess.Popen([sys.executable, "-I", "-c", GATE, str(gate_r), *argv], cwd=cwd, stdin=subprocess.DEVNULL,
                                     stdout=out, stderr=subprocess.STDOUT, start_new_session=True, pass_fds=(gate_r,),
                                     preexec_fn=_pdeathsig if LINUX else None)
    except Exception as error:  # noqa: BLE001 - the command could not be spawned
        os.close(gate_r)
        os.close(gate_w)
        change(d, lambda r: r.update(state="ended", ended=now_iso(), outcome={"work": "start-failed", "detail": str(error)[:400]},
                                     cleanup={"state": "verified", "detail": "nothing was spawned", "at": now_iso()}))
        with contextlib.suppress(OSError):
            if cg:
                cg.rmdir()
        return 1
    os.close(gate_r)
    w = ident_of(child.pid) or {"pid": child.pid, "start": None, "boot": boot_id()}
    w["pgid"] = child.pid
    containment = "group"
    if cg is not None:
        try:
            (cg / "cgroup.procs").write_text(str(child.pid))
            containment = "cgroup"
        except OSError:
            with contextlib.suppress(OSError):
                cg.rmdir()
            cg = None
    if LINUX:
        containment += "+pdeathsig"
    registered = bool(w.get("start"))
    rec = change(d, lambda r: r.update(workload=w, containment={"kind": containment, "cgroup": str(cg) if cg else None}))
    if not registered:
        os.close(gate_w)  # EOF: the gate exits without running the command
        status = child.wait()
        change(d, lambda r: r.update(state="ended", ended=now_iso(), outcome={"work": "start-failed", "detail": "the workload's identity could not be recorded; it was not released", "exit": status},
                                     cleanup={"state": "verified", "detail": "released nothing", "at": now_iso()}))
        return 1
    pause = float(os.environ.get("AGDEV_PROCSUP_TEST_PAUSE_BEFORE_GO") or 0)
    if pause:  # disposable checks only: a supervisor lost between registration and release
        time.sleep(pause)
    resv = rec.get("reservation") or {}
    if rec["scope"] == "presentation" and (time.time() > float(resv.get("validUntil") or 0) or stop_request(d) or time.time() >= float(rec["deadlineEpoch"])):
        # fixes/stall p7: rechecked before release: a stop, an expiry or a stale dispatch never opens a window.
        os.close(gate_w)
        status = child.wait()
        why = "stopped before release" if stop_request(d) else "the opening expired before release"
        change(d, lambda r: r.update(state="ended", ended=now_iso(), outcome={"work": "start-failed", "detail": f"not-released: {why}", "exit": status},
                                     cleanup={"state": "verified", "detail": "released nothing", "at": now_iso()}))
        return 1
    change(d, lambda r: r.update(state="running", started=now_iso()))
    os.write(gate_w, b"go")
    os.close(gate_w)
    child_started = time.time()
    stop_reason: str | None = None
    status: int | None = None
    while True:
        try:
            res = os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG)
        except ChildProcessError:
            res = None
        if res is not None and res.si_pid == child.pid:
            status = res.si_status if res.si_code == os.CLD_EXITED else -res.si_status
            break
        register_children(d)
        if rec["scope"] == "presentation" and stop_reason is None:
            ready_check(d, child_started)
        req = stop_request(d)
        if req and stop_reason is None:
            stop_reason = req
            change(d, lambda r: r.update(state="stopping", stopping={"reason": req, "at": now_iso()}))
            terminate(d, read(d), cg, child)
        elif stop_reason is None and time.time() >= float(read(d)["deadlineEpoch"]):
            stop_reason = "deadline"
            change(d, lambda r: r.update(state="stopping", stopping={"reason": "deadline", "at": now_iso()}))
            terminate(d, read(d), cg, child)
        time.sleep(POLL)
    # The leader exited and is not reaped yet: its group id cannot be reused. Clean the rest.
    register_children(d)
    cleanup = clean_up(d, read(d), cg)
    child.wait()  # reap now
    write_exit(d, status)
    finalize(d, status, stop_reason, cleanup)
    if cg is not None:
        with contextlib.suppress(OSError):
            cg.rmdir()
    return 0


def ready_check(d: Path, since: float) -> None:
    """fixes/stall p7: the viewer's launch-specific acknowledgment (its launch id in ready.ack), recorded once; past the
    readiness bound without it, the opening is stopped (`not-ready`): a partially opened app is cleaned up."""
    rec = read(d)
    if rec.get("ready"):
        return
    with contextlib.suppress(OSError):
        if (d / "ready.ack").read_text().strip() == launch_of(rec):
            change(d, lambda r: r.update(ready={"at": now_iso(), "how": "viewer", "seconds": round(time.time() - since, 1)}))
            return
    if time.time() - since > float((rec.get("reservation") or {}).get("readySeconds") or READY_SECONDS):
        request_stop(d, "not-ready: the viewer did not acknowledge its window within the readiness bound")


def stop_request(d: Path) -> str | None:
    """The stop asked of this instance, rechecked before it is carried out: a request bound to another launch
    (fixes/ch0010 p2) is stale and set aside, never applied."""
    try:
        req = json.loads((d / "control" / "stop.json").read_text())
    except Exception:  # noqa: BLE001 - no request (or a partial one, rewritten atomically)
        return None
    if req.get("launch"):
        with contextlib.suppress(Exception):
            if req["launch"] != launch_of(read(d)):
                with contextlib.suppress(OSError):
                    os.replace(d / "control" / "stop.json", d / "control" / "stop.stale.json")
                return None
    return str(req.get("reason") or "requested")


def membership_proof(rec: dict, pid: int, table: dict[int, tuple[int, int]] | None) -> str | None:
    """fixes/ch0010 p2: why `pid` belongs to this workload, proven now: it descends from the workload leader (same
    start identity), from a member of the workload's own group (while that group is provably ours), or from an already
    proven child. A pid that merely exists, or matches later, proves nothing."""
    if table is None or pid not in table:
        return None
    w = rec.get("workload") or {}
    leader = int(w.get("pid") or 0)
    pgid = int(w.get("pgid") or 0)
    ours = bool(pgid) and group_is_ours(w)
    proven = {int(c["pid"]) for c in rec.get("children", []) if c.get("proof") and same(c)}
    for a in [pid, *ancestors(pid, table)][1:]:
        if a == leader and same(w):
            return "descendant of the workload"
        if ours and table.get(a, (0, 0))[1] == pgid:
            return "descendant of the workload's group"
        if a in proven:
            return "descendant of a registered child"
    return None


def register_children(d: Path) -> None:
    """Engine processes a launcher registered (control/children.d/<pid>): recorded with their start identity and
    the proof of membership when first seen (fixes/ch0010 p2), acknowledged with <pid>.ack only after the record is
    written: `ok`, `unproven` (not a descendant of the workload: never signalled) or `gone`."""
    cd = d / "control" / "children.d"
    names = [p for p in cd.glob("*") if p.name.isdigit()] if cd.is_dir() else []
    if not names:
        return
    rec = read(d)
    have = {int(c["pid"]) for c in rec.get("children", [])}
    table = process_table()
    new, unproven, answers = [], [], {}
    for p in names:
        pid = int(p.name)
        if pid in have:
            answers[pid] = "ok"
            continue
        i = ident_of(pid)
        if not i:
            answers[pid] = "gone"
            continue
        proof = membership_proof(rec, pid, table)
        if proof:
            new.append(i | {"registered": now_iso(), "proof": proof})
            answers[pid] = "ok"
        else:
            unproven.append({"pid": pid, "at": now_iso()})
            answers[pid] = "unproven"
    if new or unproven:
        change(d, lambda r: r.update(children=[*r.get("children", []), *new], unproven=[*r.get("unproven", []), *unproven][-50:]))
    for pid, a in answers.items():
        (cd / f"{pid}.ack").write_text(a + "\n")
        (cd / str(pid)).unlink(missing_ok=True)


def proven_children(rec: dict) -> list[dict]:
    """Registered children that carry a proof of membership; a child recorded without one (a record before
    ch-0010 p2) is never a signal target and is reported instead."""
    return [c for c in rec.get("children", []) if c.get("proof")]


def owned_alive(rec: dict, cg: Path | None) -> list[int]:
    w = rec.get("workload") or {}
    alive: set[int] = set()
    if w.get("pgid") and group_is_ours(w):
        alive.update(p for p in group_members(int(w["pgid"])))
    alive.update(int(c["pid"]) for c in proven_children(rec) if same(c))
    if cg is not None:
        alive.update(cgroup_members(cg))
    return sorted(alive)


def signal_owned(rec: dict, cg: Path | None, sig: int) -> None:
    """Signal the owned workload: its group (only while provably ours), its cgroup,
    and each registered child whose identity still matches."""
    w = rec.get("workload") or {}
    if w.get("pgid") and group_is_ours(w):
        with contextlib.suppress(OSError):
            os.killpg(int(w["pgid"]), sig)
    for c in proven_children(rec):
        if same(c):
            with contextlib.suppress(OSError):
                os.kill(int(c["pid"]), sig)
    if cg is not None:
        if sig == signal.SIGKILL:
            cgroup_kill(cg)
        else:
            for pid in cgroup_members(cg):
                with contextlib.suppress(OSError):
                    os.kill(pid, sig)


def terminate(d: Path, rec: dict, cg: Path | None, child=None) -> None:
    """Graceful stop, then escalation, both revalidated; the leader is reaped by the caller."""
    signal_owned(rec, cg, signal.SIGTERM)
    end = time.monotonic() + float(rec.get("grace") or GRACE_SECONDS)
    while time.monotonic() < end:
        if child is not None:
            try:
                r = os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG)
                if r is not None and r.si_pid == child.pid and not [p for p in owned_alive(read(d), cg) if p != child.pid]:
                    return
            except ChildProcessError:
                return
        elif not owned_alive(read(d), cg):
            return
        time.sleep(POLL)
    signal_owned(read(d), cg, signal.SIGKILL)


def clean_up(d: Path, rec: dict, cg: Path | None, leader_pid: int | None = None) -> dict:
    """After the leader's exit: end what the workload left (its group, cgroup,
    registered children) and verify it is gone."""
    left = [p for p in owned_alive(rec, cg) if p != leader_pid and p != (rec.get("workload") or {}).get("pid")]
    if left:
        signal_owned(rec, cg, signal.SIGTERM)
        end = time.monotonic() + min(5.0, float(rec.get("grace") or GRACE_SECONDS))
        while time.monotonic() < end and [p for p in owned_alive(read(d), cg) if p != (rec.get("workload") or {}).get("pid")]:
            time.sleep(POLL)
        signal_owned(read(d), cg, signal.SIGKILL)
        time.sleep(0.3)
    survivors = [p for p in owned_alive(read(d), cg) if p != (rec.get("workload") or {}).get("pid")]
    if survivors:
        return {"state": "failed", "detail": f"{len(survivors)} owned process(es) survived SIGKILL", "at": now_iso(), "left": len(left)}
    # fixes/ch0010 p2: registrations without proof were never signalled; they are reported, not counted as cleaned.
    unproven = len(rec.get("unproven", [])) + len([c for c in rec.get("children", []) if not c.get("proof")])
    note = f"; {unproven} registration(s) without proof of membership were not signalled" if unproven else ""
    legacy = [c for c in rec.get("children", []) if not c.get("proof") and same(c)]
    if legacy:
        return {"state": "uncertain", "detail": f"the workload is gone; {len(legacy)} registered process(es) recorded without proof of membership are alive and were not signalled", "at": now_iso(), "unproven": unproven}
    return {"state": "verified", "detail": (f"the workload and {len(left)} leftover process(es) are gone" if left else "the workload is gone") + note, "at": now_iso(),
            **({"unproven": unproven} if unproven else {})}


def write_exit(d: Path, status: int | None) -> None:
    if status is None:
        return
    text = f"signal {signal.Signals(-status).name}" if status < 0 else f"exit {status}"
    tmp = d / ".exit.tmp"
    tmp.write_text(text + "\n")
    os.replace(tmp, d / "exit")


def exit_file(d: Path) -> int | None:
    try:
        kind, value = (d / "exit").read_text().split()
    except (OSError, ValueError):
        return None
    return -int(getattr(signal, value, signal.SIGKILL)) if kind == "signal" else int(value)


def finalize(d: Path, status: int | None, stop_reason: str | None, cleanup: dict, adopted: bool = False) -> dict:
    rec = read(d)
    cgp = (rec.get("containment") or {}).get("cgroup")
    if cgp and cleanup.get("state") == "verified":
        with contextlib.suppress(OSError):
            Path(cgp).rmdir()  # an emptied cgroup a lost supervisor left behind
    outputs = None
    missing: list[str] = []
    if rec["scope"] == "durable":
        files = manifest(d / "work" / "out")
        have = {f["path"] for f in files}
        missing = [p for p in rec["params"].get("expect", []) if p not in have and not any(h.startswith(p.rstrip("/") + "/") for h in have)]
        outputs = {"files": files, "missing": missing}
    if stop_reason == "deadline":
        work = "timed-out"
    elif stop_reason:
        work = "stopped"
    elif status is None:
        work = "unknown"
    elif status == 0 and not missing:
        work = "succeeded"
    else:
        work = "failed"
    outcome = {"work": work, "exit": status, "detail": (f"stopped: {stop_reason}" if stop_reason and stop_reason != "deadline" else
                                                         "the deadline passed" if stop_reason == "deadline" else
                                                         f"declared outputs missing: {', '.join(missing)}" if missing and status == 0 else
                                                         "exited while adopted; its exit status cannot be observed" if adopted and status is None else
                                                         f"exit {status}" if status is not None and status >= 0 else
                                                         f"signal {signal.Signals(-status).name}" if status is not None else "no exit evidence")}
    return change(d, lambda r: r.update(state="ended", ended=now_iso(), outcome=outcome, cleanup=cleanup, **({"outputs": outputs} if outputs is not None else {})))


# ---- adoption (a durable workload whose supervisor was lost) -----------------------------------------------

def adopt(d: Path) -> int:
    """Watch a durable workload whose supervisor died: by identity only (it is not our
    child; its exit status cannot be observed), enforcing the deadline and stops."""
    rec = read(d)
    me = ident_of(os.getpid())
    rec = change(d, lambda r: r.update(supervisor=me, adopted={"at": now_iso(), "previous": r.get("supervisor")}))
    w = rec.get("workload") or {}
    cg = Path(rec["containment"]["cgroup"]) if (rec.get("containment") or {}).get("cgroup") else None
    stop_reason = None
    while same(w):
        req = stop_request(d)
        if req and stop_reason is None:
            stop_reason = req
            change(d, lambda r: r.update(state="stopping", stopping={"reason": req, "at": now_iso()}))
            terminate(d, read(d), cg)
        elif stop_reason is None and time.time() >= float(read(d)["deadlineEpoch"]):
            stop_reason = "deadline"
            change(d, lambda r: r.update(state="stopping", stopping={"reason": "deadline", "at": now_iso()}))
            terminate(d, read(d), cg)
        register_children(d)
        time.sleep(1.0)
    cleanup = clean_up(d, read(d), cg)
    finalize(d, None, stop_reason, cleanup, adopted=True)
    return 0


# ---- operations of the CLI ------------------------------------------------------------------------------

def request_stop(d: Path, reason: str, expect_revision: int | None = None, by: dict | None = None, receipt: str | None = None) -> dict:
    rec = read(d)
    if rec["state"] == "ended":
        return rec
    # fixes/stall p6: an expected revision is compared even when a stop was asked before (a repeated plain stop stays harmless).
    if expect_revision is not None and int(rec["revision"]) != expect_revision:
        raise Refusal("revision", f"{rec['id']} is at revision {rec['revision']}, not {expect_revision}: read its status again")
    if not stop_request(d):
        # fixes/ch0010 p2: the request names the launch it is for and who asked (an identity-bound record).
        tmp = d / "control" / ".stop.tmp"
        tmp.write_text(json.dumps({"reason": reason, "at": now_iso(), "revision": rec["revision"], "launch": launch_of(rec),
                                   "by": by or {"kind": "lifecycle"}, **({"receipt": receipt} if receipt else {})}))
        os.replace(tmp, d / "control" / "stop.json")
    return rec


def stop(root: Path, ident: str, reason: str, expect_revision: int | None = None, wait: float = 30.0, *,
         auth: dict | None = None, launch: str | None = None, attempt: str | None = None, owner: bool = False,
         run_uid: str | None = None, receipt: str | None = None) -> dict:
    """One idempotent stop: a request the supervisor carries out, or, without a live
    supervisor, reconciliation at once. Waits up to `wait` for the end.

    fixes/ch0010 p2: `auth` None is the trusted in-process caller (the executor, reconciliation, the self-test);
    `auth` {} asks for the caller to be checked here (the CLI: an attempt's own handle, or the owner's route), under
    the instance's operation lock, before anything is written. A refusal writes nothing and signals nothing."""
    d = find(root, ident)
    result = "requested"
    if auth is not None:
        with oplock(d):
            rec = read(d)
            if launch and launch_of(rec) != launch:
                raise Refusal("launch", f"{ident} is launch {launch_of(rec)} now, not {launch}: the handle names another instance; nothing was stopped")
            if rec["state"] == "ended":
                return summary(rec, d) | {"result": "already-ended"}
            who = stop_auth(root, d, rec, attempt=attempt, owner=owner, launch=launch, run_uid=run_uid)
            if stop_request(d):
                if expect_revision is not None and int(rec["revision"]) != expect_revision:
                    raise Refusal("revision", f"{ident} is at revision {rec['revision']}, not {expect_revision}: read its status again")
                result = "already-requested"
            else:
                request_stop(d, reason, expect_revision, by=who, receipt=receipt)
    else:
        request_stop(d, reason, expect_revision)
    end = time.monotonic() + wait
    while time.monotonic() < end:
        rec = read(d)
        if rec["state"] == "ended":
            return summary(rec, d) | {"result": result if result != "requested" else "stopped"}
        if not same(rec.get("supervisor")) and rec["state"] != "reserved":
            reconcile_one(d, holding=None, authoritative=False)
        time.sleep(POLL)
    return summary(read(d), d) | {"result": result if result != "requested" else "pending"}


def wait_for(root: Path, ident: str, seconds: float) -> dict:
    d = find(root, ident)
    end = time.monotonic() + min(max(seconds, 0.0), WAIT_MAX)
    while True:
        rec = read(d)
        if rec["state"] == "ended" or time.monotonic() >= end:
            out = summary(rec, d)
            out["waited"] = "ended" if rec["state"] == "ended" else "timeout"
            return out
        time.sleep(POLL)


def logs(root: Path, ident: str, offset: int, limit: int) -> dict:
    d = find(root, ident)
    log = d / "out.log"
    size = log.stat().st_size if log.exists() else 0
    if offset < 0:
        offset = max(0, size + offset)
    with contextlib.suppress(OSError), log.open("rb") as f:
        f.seek(offset)
        data = f.read(min(limit, LOG_CHUNK))
        return {"id": ident, "offset": offset, "next": offset + len(data), "size": size, "text": data.decode("utf-8", "replace")}
    return {"id": ident, "offset": offset, "next": offset, "size": size, "text": ""}


def reconcile_one(d: Path, holding: set[str] | None, authoritative: bool, force_start_check: bool = False,
                  stops: dict[str, str] | None = None) -> dict:
    """One instance against the evidence: a lost supervisor, a gone harness, an ended
    attempt, a reboot, a stop the coordinator asks for. Skipped (the record as it is)
    while a guarded repair of it runs (fixes/stall p6: they never act at once)."""
    with oplock(d, blocking=False) as mine:
        if not mine:
            return read(d)
        rec = _reconcile_one(d, holding, authoritative, force_start_check, stops)
        if (rec.get("repair") or {}).get("state") == "claimed":
            rec = settle_claim(d)
        return rec


def _reconcile_one(d: Path, holding: set[str] | None, authoritative: bool, force_start_check: bool = False,
                   stops: dict[str, str] | None = None) -> dict:
    rec = read(d)
    if rec["state"] == "ended":
        return rec
    ident = rec["id"]
    if stops and ident in stops:
        why = obligation_mismatch(rec, stops[ident])
        if why:
            # fixes/ch0010 p2: a stop for another launch or another run's instance under the same handle is never applied.
            change(d, lambda r: r.__setitem__("obligationRefused", {"at": now_iso(), "why": why, "receipt": (stops[ident] or {}).get("receipt") if isinstance(stops[ident], dict) else None}))
            rec = read(d)
        else:
            ob = stops[ident]
            if isinstance(ob, dict):
                request_stop(d, str(ob.get("reason") or ob.get("cause") or "requested")[:300], by={"kind": "run", "cause": ob.get("cause"), "uid": ob.get("runUid")}, receipt=ob.get("receipt"))
            else:
                request_stop(d, str(ob))
    if rec.get("boot") and rec["boot"] != boot_id():
        cleanup = {"state": "verified", "detail": "the host rebooted: nothing of the instance survives a reboot", "at": now_iso()}
        return finalize(d, exit_file(d), None, cleanup) if exit_file(d) is not None else change(d, lambda r: r.update(
            state="ended", ended=now_iso(), outcome={"work": "unknown", "exit": None, "detail": "the host rebooted before an exit was recorded; start it again with a new receipt if it is still needed"},
            cleanup=cleanup))
    sup_alive = same(rec.get("supervisor"))
    w = rec.get("workload") or {}
    if rec["scope"] == "attempt" and sup_alive:
        gone_leader = rec.get("leader") and not same(rec["leader"])
        ended = authoritative and holding is not None and (rec.get("owner") or {}).get("attempt") not in holding
        if gone_leader or ended:
            request_stop(d, "attempt-ended" if ended else "harness-gone")
        return read(d)
    if sup_alive:
        return rec
    # The supervisor is gone.
    if rec["state"] == "reserved":
        created = calendar.timegm(time.strptime(rec["created"], "%Y-%m-%dT%H:%M:%SZ"))
        if force_start_check or time.time() - created > RESERVED_STALE:
            return change(d, lambda r: r.update(state="ended", ended=now_iso(), outcome={"work": "start-failed", "exit": None, "detail": "the supervisor never started"},
                                                 cleanup={"state": "verified", "detail": "nothing was released", "at": now_iso()}))
        return rec
    cg = Path(rec["containment"]["cgroup"]) if (rec.get("containment") or {}).get("cgroup") else None
    if same(w):
        if rec["scope"] in ("durable", "presentation") and not stop_request(d):
            # Adopt: a new supervisor watches it by identity.
            subprocess.Popen([sys.executable, "-m", "agautolab.procsup", "adopt", str(d)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=open(d / "supervisor.log", "ab"), start_new_session=True, close_fds=True)
            for _ in range(40):
                if same(read(d).get("supervisor")):
                    break
                time.sleep(0.05)
            return read(d)
        reason = stop_request(d) or ("supervisor-lost" if rec["scope"] == "attempt" else "stopped")
        change(d, lambda r: r.update(state="stopping", stopping={"reason": reason, "at": now_iso()}))
        terminate(d, read(d), cg)
        cleanup = clean_up(d, read(d), cg)
        if same(w):
            cleanup = {"state": "failed", "detail": "the workload survived SIGKILL", "at": now_iso()}
        return finalize(d, exit_file(d), reason, cleanup)
    # Supervisor and workload both gone: finish from the exit file, or as unknown.
    if rec["state"] == "starting":
        return change(d, lambda r: r.update(state="ended", ended=now_iso(), outcome={"work": "start-failed", "exit": None, "detail": "the supervisor was lost before the workload was released; the command never ran"},
                                             cleanup={"state": "verified", "detail": "the gate never opened", "at": now_iso()}))
    cleanup = clean_up(d, rec, cg)
    status = exit_file(d)
    return finalize(d, status, stop_request(d) if status is None and stop_request(d) else None, cleanup)


def obligation_mismatch(rec: dict, ob) -> str | None:
    """Why a coordinator's stop obligation does not apply to this record (fixes/ch0010 p2), or None. A plain string
    is a lifecycle stop from a coordinator before p2 (run cancelled or completed, node cancelled) and applies."""
    if not isinstance(ob, dict):
        return None
    if ob.get("schema") != OBLIGATION:
        return f"unknown obligation schema {ob.get('schema')!r}"
    if ob.get("launch") and ob["launch"] != launch_of(rec):
        return f"for launch {ob['launch']}, this instance is {launch_of(rec)}"
    uid = (rec.get("owner") or {}).get("uid")
    if ob.get("runUid") and uid and ob["runUid"] != uid:
        return "for another run under the same handle"
    if not ob.get("launch") and ob.get("reservation") and ob["reservation"] != rec.get("receipt"):
        return "for another reservation"
    return None


def inspect_one(rec: dict) -> dict:
    """What a scan sees of an instance's ownership now (fixes/stall p6): whether its supervisor and workload
    are the recorded processes, and for an ended instance whose cleanup is not verified the owned processes
    left (None: the process table could not be read). Never inferred from CPU, a parent pid or absence."""
    out: dict = {"boot": "same" if not rec.get("boot") or rec.get("boot") == boot_id() else "changed"}
    if rec.get("state") != "ended":
        out["supervisor"] = "alive" if same(rec.get("supervisor")) else "gone"
        out["workload"] = "alive" if same(rec.get("workload")) else "gone" if (rec.get("workload") or {}).get("start") else "unregistered"
        return out
    if (cleanup_now(rec) or {}).get("state") != "verified":
        if out["boot"] == "changed":
            out["survivors"] = 0
        else:
            left = survivors_of(rec)
            out["survivors"] = None if left is None else len(left)
    return out


def reconcile(root: Path, holding: list[str] | None, authoritative: bool, stops: dict[str, str] | None = None) -> list[dict]:
    held = set(holding) if holding is not None else None
    out = []
    for d in instances(root):
        try:
            rec = reconcile_one(d, held, authoritative, stops=stops)
            out.append(summary(rec, d) | {"inspected": inspect_one(rec)})
        except Exception as error:  # noqa: BLE001 - one instance's failure; the others go on
            # fixes/stall p6: kept visible (never dropped), without the exception's text, which stays on the host.
            out.append({"id": d.name, "state": "unreadable", "problem": type(error).__name__})
    return out


def end_attempt(root: Path, attempt: str, wait: float = 0.0) -> list[dict]:
    """The executor's hook at an attempt's end: every attempt-scope instance of it is stopped."""
    out = []
    for d in instances(root):
        with contextlib.suppress(Exception):
            rec = read(d)
            if rec["scope"] == "attempt" and rec["state"] != "ended" and (rec.get("owner") or {}).get("attempt") == attempt:
                out.append(stop(root, rec["id"], "attempt-ended", wait=wait) if wait else summary(request_stop(d, "attempt-ended"), d))
    return out


def fail_start(root: Path, ident: str, receipt: str, owner: dict, name: str | None, detail: str) -> dict:
    """A durable reservation the run recorded whose start was refused here before any record existed: an
    ended start-failed record, so its result reaches the run like any other (never a silent wait)."""
    d = root / ident
    with locked(root / ".lock"):
        if (d / "record.json").exists():
            return summary(read(d), d)
        d.mkdir(parents=True, exist_ok=True)
        (d / "control").mkdir(mode=0o700, exist_ok=True)
        rec = {"schema": SCHEMA, "id": ident, "receipt": receipt, "digest": None, "scope": "durable", "name": name, "owner": owner, "params": {"expect": []},
               "state": "ended", "revision": 0, "boot": boot_id(), "created": now_iso(), "started": None, "ended": now_iso(), "deadline": None, "resources": {},
               "children": [], "outcome": {"work": "start-failed", "exit": None, "detail": detail[:400]}, "launch": "ln-" + os.urandom(8).hex(),
               "cleanup": {"state": "verified", "detail": "nothing was spawned", "at": now_iso()}, "delivery": {"state": "pending"}}
        return summary(write(d, rec), d)


def ack(root: Path, ident: str, receipt: str) -> dict:
    d = find(root, ident)
    return summary(change(d, lambda r: r.__setitem__("delivery", {"state": "delivered", "receipt": receipt, "at": now_iso()})), d)


def deliveries(root: Path) -> list[dict]:
    """Ended durable instances whose result the coordinator has not acknowledged."""
    out = []
    for d in instances(root):
        with contextlib.suppress(Exception):
            rec = read(d)
            if rec["scope"] == "durable" and rec["state"] == "ended" and (rec.get("delivery") or {}).get("state") == "pending":
                out.append({**summary(rec, d), "result": {"receipt": f"process-result:{rec['id']}", "outcome": rec.get("outcome"), "cleanup": rec.get("cleanup"),
                                                        "outputs": rec.get("outputs")}})
    return out


# ---- the guarded repair (fixes/stall p6) ----------------------------------------------------------

def survivors_of(rec: dict) -> list[int] | None:
    """Owned processes of the instance alive now: its group (while provably ours), its cgroup, its registered
    children whose identity still matches, and the workload itself when its identity matches (the post-exit
    cleanup leaves the leader out; a repair does not). None when membership cannot be read."""
    if rec.get("boot") and rec["boot"] != boot_id():
        return []  # nothing of the instance survives a reboot
    w = rec.get("workload") or {}
    alive: set[int] = set()
    if w.get("pgid") and group_is_ours(w):
        m = group_members_checked(int(w["pgid"]))
        if m is None:
            return None
        alive.update(m)
    alive.update(int(c["pid"]) for c in proven_children(rec) if same(c))
    cgp = (rec.get("containment") or {}).get("cgroup")
    if cgp and Path(cgp).exists():
        try:
            alive.update(int(x) for x in (Path(cgp) / "cgroup.procs").read_text().split())
        except (OSError, ValueError):
            return None
    if same(w):
        alive.add(int(w["pid"]))
    return [pid for pid in sorted(alive) if not zombie(pid)]


def zombie(pid: int) -> bool:
    """An exited process not yet reaped by its parent: it holds nothing and no signal reaches it."""
    try:
        st = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True, timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return False
    return st.startswith("Z")


def _finish_repair(d: Path, receipt: str, result: str, action: str, cleanup: dict, generation: int | None) -> dict:
    def fn(r: dict):
        rp = r.get("repair") or {}
        if rp.get("receipt") != receipt or rp.get("state") == "done":
            return False
        rp.update(state="done", result=result, action=action, cleanup=cleanup, at=now_iso(), after=int(r["revision"]) + 1,
                  generation=generation)
        r["repair"] = rp
    return change(d, fn)


def settle_claim(d: Path, generation: int | None = None) -> dict:
    """A claimed repair whose operation was interrupted (or whose stop ended later): its outcome from the
    evidence read again now. Survivors of an ended instance are never signalled from here: that needs a
    new request."""
    rec = read(d)
    rp = rec.get("repair") or {}
    if rp.get("state") != "claimed":
        return rec
    if rec["state"] != "ended":
        if not stop_request(d) and rp.get("kind") == "stop":
            request_stop(d, f"cleanup repair {rp.get('receipt')}")
        return rec
    if rp.get("kind") == "stop":
        c = rec.get("cleanup") or {"state": "uncertain", "detail": "no cleanup was recorded"}
        return _finish_repair(d, rp["receipt"], c.get("state") or "uncertain", "stopped", c, generation)
    left = survivors_of(rec)
    if left is None:
        return _finish_repair(d, rp["receipt"], "uncertain", "none", {"state": "uncertain", "detail": "interrupted; the owned processes could not be listed", "at": now_iso()}, generation)
    if left:
        return _finish_repair(d, rp["receipt"], "failed", "none", {"state": "failed", "detail": f"interrupted; {len(left)} owned process(es) remain; a new request is needed", "at": now_iso()}, generation)
    return _finish_repair(d, rp["receipt"], "verified", "verified-gone", {"state": "verified", "detail": "no owned process remains (read again after an interrupted repair)", "at": now_iso()}, generation)


def repair(root: Path, ident: str, *, receipt: str, launch: str, expect_revision: int, incident: str, reason: str,
           valid_until: float | None = None, wait: float = REPAIR_WAIT, generation: int | None = None) -> dict:
    """The one guarded cleanup a recovery retry may ask for (fixes/stall p6). Bound to the handle, the launch
    identity and the expected revision, compared under the record's lock and claimed there before anything
    is done. A live instance whose stop is due is stopped by the ordinary stop path; an ended instance whose
    cleanup failed has its proven survivors ended (revalidated before every signal) or, when none is left,
    its disappearance recorded without a signal. The work outcome, outputs, delivery and end time are never
    changed; the result is the record's `repair`. The same receipt returns its outcome again."""
    d = find(root, ident)
    with oplock(d):
        with locked(d / "lock"):
            rec = read(d)
            rp = rec.get("repair") or {}
            mine = rp.get("receipt") == receipt
            if mine and rp.get("state") == "done":
                return {"id": ident, "receipt": receipt, "state": "done", "existing": True, **{k: rp.get(k) for k in ("result", "action", "cleanup", "before", "after", "at")}, "revision": rec["revision"]}
            if not mine:
                if rp.get("state") == "claimed":
                    raise Refusal("repair-busy", f"{ident} has another repair in progress ({rp.get('receipt')})")
                if valid_until is not None and time.time() > valid_until:
                    raise Refusal("expired", f"the request {receipt} expired at {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(valid_until))}; inspect again")
                if launch_of(rec) != launch:
                    raise Refusal("launch", f"{ident} is launch {launch_of(rec)}, not {launch}: the handle names another instance now")
                if int(rec["revision"]) != int(expect_revision):
                    raise Refusal("revision", f"{ident} is at revision {rec['revision']}, not {expect_revision}: inspect again")
                due = stop_obligation(rec, d)
                cl = (cleanup_now(rec) or {}).get("state")
                if rec["state"] == "ended":
                    if cl == "verified":
                        raise Refusal("settled", f"{ident} ended and its cleanup is verified: nothing to repair")
                    kind = "clean"
                elif rec["state"] == "reserved":
                    raise Refusal("not-due", f"{ident} has not started; reconciliation ends a reservation that never started")
                elif due is None:
                    raise Refusal("protected", f"{ident} is {rec['state']} ({rec['scope']}) and no stop is due: its lifetime is respected")
                else:
                    kind = "stop"
                rec["repair"] = {"receipt": receipt, "incident": incident, "reason": reason[:300], "kind": kind, "state": "claimed",
                                 "before": int(rec["revision"]), "claimed": now_iso(), "generation": generation}
                rec = write(d, rec)
        kind = rec["repair"]["kind"]
        if kind == "stop":
            request_stop(d, f"cleanup repair {receipt}")
            end = time.monotonic() + wait
            while time.monotonic() < end:
                cur = read(d)
                if cur["state"] == "ended":
                    break
                if not same(cur.get("supervisor")) and cur["state"] != "reserved":
                    _reconcile_one(d, None, False)
                time.sleep(POLL)
            rec = settle_claim(d, generation)
        else:
            if rec.get("boot") and rec["boot"] != boot_id():
                rec = _finish_repair(d, receipt, "verified", "reboot-observed", {"state": "verified", "detail": "the host rebooted: nothing of the instance survives a reboot", "at": now_iso()}, generation)
            else:
                left = survivors_of(rec)
                if left is None:
                    rec = _finish_repair(d, receipt, "uncertain", "none", {"state": "uncertain", "detail": "the owned processes could not be listed; nothing was signalled", "at": now_iso()}, generation)
                elif not left:
                    rec = _finish_repair(d, receipt, "verified", "verified-gone", {"state": "verified", "detail": "no owned process remains; nothing was signalled", "at": now_iso()}, generation)
                else:
                    cgp = (rec.get("containment") or {}).get("cgroup")
                    cg = Path(cgp) if cgp and Path(cgp).exists() else None
                    signal_owned(rec, cg, signal.SIGTERM)  # revalidated: group only while ours, children by identity
                    end = time.monotonic() + min(5.0, float(rec.get("grace") or GRACE_SECONDS))
                    while time.monotonic() < end and survivors_of(read(d)):
                        time.sleep(POLL)
                    if survivors_of(read(d)):
                        signal_owned(read(d), cg, signal.SIGKILL)  # boot and ownership revalidated again
                        time.sleep(0.5)
                    after = survivors_of(read(d))
                    if after is None:
                        c = {"state": "uncertain", "detail": f"{len(left)} owned process(es) were signalled; the result could not be listed", "at": now_iso()}
                    elif after:
                        c = {"state": "failed", "detail": f"{len(after)} of {len(left)} owned process(es) survived SIGKILL", "at": now_iso()}
                    else:
                        c = {"state": "verified", "detail": f"{len(left)} owned process(es) ended and verified gone", "at": now_iso()}
                        if cg is not None:
                            with contextlib.suppress(OSError):
                                cg.rmdir()
                    rec = _finish_repair(d, receipt, c["state"], "signalled", c, generation)
        rp = rec.get("repair") or {}
        return {"id": ident, "receipt": receipt, "state": rp.get("state"), **{k: rp.get(k) for k in ("result", "action", "cleanup", "before", "after", "at")}, "revision": rec["revision"],
                "instance": {"state": rec["state"], "work": (rec.get("outcome") or {}).get("work")}}


def repair_ack(root: Path, ident: str, receipt: str) -> dict:
    """The coordinator recorded the repair's outcome: its receipt may be pruned with the record."""
    d = find(root, ident)
    def fn(r: dict):
        rp = r.get("repair") or {}
        if rp.get("receipt") != receipt or rp.get("state") != "done" or rp.get("acked"):
            return False
        rp["acked"] = now_iso()
    return summary(change(d, fn), d)


def repairs_unacked(root: Path) -> list[dict]:
    """Finished repairs the coordinator has not acknowledged yet (sent with every sync until it does)."""
    out = []
    for d in instances(root):
        with contextlib.suppress(Exception):
            rec = read(d)
            rp = rec.get("repair") or {}
            if rp.get("state") == "done" and not rp.get("acked"):
                out.append({"id": rec["id"], "launch": launch_of(rec), "revision": rec["revision"], **{k: rp.get(k) for k in ("receipt", "incident", "result", "action", "cleanup", "before", "after", "at", "generation")}})
    return out


def present_refuse(root: Path, ident: str, receipt: str, launch: str, owner: dict, code: str, detail: str) -> dict:
    """fixes/stall p7: an opening this worker could not launch (no display session, the bundle could not be fetched or
    verified, the dispatch expired): an ended start-failed record under the opening's handle and launch, so WFE sees the
    outcome in the next report and a late start of the same receipt finds it (never launched later)."""
    d = root / ident
    with locked(root / ".lock"):
        if (d / "record.json").exists():
            return summary(read(d), d)
        d.mkdir(parents=True, exist_ok=True)
        (d / "control").mkdir(mode=0o700, exist_ok=True)
        rec = {"schema": SCHEMA, "id": ident, "receipt": receipt, "digest": None, "scope": "presentation", "name": owner.get("node"), "owner": owner,
               "params": {"expect": []}, "state": "ended", "revision": 0, "boot": boot_id(), "created": now_iso(), "started": None, "ended": now_iso(),
               "deadline": None, "resources": {}, "children": [], "launch": launch, "reservation": {"receipt": receipt, "launch": launch}, "ready": None,
               "outcome": {"work": "start-failed", "exit": None, "detail": f"{code}: {detail}"[:400]},
               "cleanup": {"state": "verified", "detail": "nothing was spawned", "at": now_iso()}, "delivery": {"state": "none"}}
        return summary(write(d, rec), d)


def present_stop(root: Path, ident: str, launch: str, receipt: str, owner: dict, reason: str) -> dict:
    """fixes/stall p7: WFE's stop of one opening, bound to its launch. A stop for another launch is stale and refused; a
    stop that arrives before the start records the opening as never launched (its late start is then refused)."""
    d = root / ident
    if not (d / "record.json").is_file():
        return present_refuse(root, ident, receipt, launch, owner, "stopped-before-start", f"stopped before it was launched: {reason}")
    rec = read(d)
    if launch_of(rec) != launch:
        raise Refusal("launch", f"{ident} is launch {launch_of(rec)}, not {launch}: a stale stop")
    if rec["state"] != "ended":
        request_stop(d, reason)
    return summary(read(d), d)


def prune(root: Path, keep_days: float = 7.0) -> list[str]:
    """Ended instances whose result needs nothing more, older than keep_days, are removed."""
    gone = []
    for d in instances(root):
        with contextlib.suppress(Exception):
            rec = read(d)
            if rec["state"] != "ended" or (rec.get("delivery") or {}).get("state") == "pending" or (cleanup_now(rec) or {}).get("state") != "verified":
                continue
            rp = rec.get("repair") or {}
            if rp and (rp.get("state") != "done" or not rp.get("acked")):
                continue  # fixes/stall p6: a repair's receipt stays until the coordinator acknowledged it
            ended = calendar.timegm(time.strptime(rec["ended"], "%Y-%m-%dT%H:%M:%SZ"))
            if time.time() - ended > keep_days * 86400:
                shutil.rmtree(d, ignore_errors=True)
                gone.append(rec["id"])
    return gone


# ---- entry -------------------------------------------------------------------------------------------

def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m agautolab.procsup", description=__doc__.split("\n")[0])
    p.add_argument("--root")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("start")
    s.add_argument("--id", required=True)
    s.add_argument("--receipt", required=True)
    s.add_argument("--scope", default="attempt")
    s.add_argument("--owner-json", default="{}")
    s.add_argument("--deadline", type=float, default=ATTEMPT_DEADLINE)
    s.add_argument("--grace", type=float, default=GRACE_SECONDS)
    s.add_argument("--name")
    s.add_argument("--cwd")
    s.add_argument("--input", action="append", default=[])
    s.add_argument("--expect", action="append", default=[])
    s.add_argument("--resources-json", default="{}")
    s.add_argument("--leader-json")
    s.add_argument("--leader-pid", type=int)
    s.add_argument("--release")
    s.add_argument("--attempt")
    s.add_argument("argv", nargs=argparse.REMAINDER)
    for name in ("status", "wait", "logs", "stop", "ack", "supervise", "adopt"):
        x = sub.add_parser(name)
        x.add_argument("id")
        if name == "wait":
            x.add_argument("--timeout", type=float, default=60.0)
        if name == "logs":
            x.add_argument("--offset", type=int, default=0)
            x.add_argument("--limit", type=int, default=LOG_CHUNK)
        if name == "stop":
            x.add_argument("--reason", default="requested")
            x.add_argument("--expect-revision", type=int)
            x.add_argument("--wait", type=float, default=30.0)
            x.add_argument("--attempt")
            x.add_argument("--launch")
            x.add_argument("--owner", action="store_true")
            x.add_argument("--run-uid")
            x.add_argument("--receipt")
        if name == "ack":
            x.add_argument("--receipt", required=True)
    sub.add_parser("list")
    r = sub.add_parser("reconcile")
    r.add_argument("--holding", action="append")
    r.add_argument("--authoritative", action="store_true")
    r.add_argument("--stops-json")
    e = sub.add_parser("end-attempt")
    e.add_argument("attempt")
    e.add_argument("--wait", type=float, default=0.0)
    sub.add_parser("deliveries")
    c = sub.add_parser("capabilities")
    c.add_argument("--self-test", action="store_true")
    c.add_argument("--release")
    fs = sub.add_parser("fail-start")
    fs.add_argument("--id", required=True)
    fs.add_argument("--receipt", required=True)
    fs.add_argument("--owner-json", default="{}")
    fs.add_argument("--name")
    fs.add_argument("--detail", default="")
    rp = sub.add_parser("repair")
    rp.add_argument("id")
    rp.add_argument("--receipt", required=True)
    rp.add_argument("--launch", required=True)
    rp.add_argument("--expect-revision", type=int, required=True)
    rp.add_argument("--incident", required=True)
    rp.add_argument("--reason", required=True)
    rp.add_argument("--valid-until", type=float)
    rp.add_argument("--wait", type=float, default=REPAIR_WAIT)
    ra = sub.add_parser("repair-ack")
    ra.add_argument("id")
    ra.add_argument("--receipt", required=True)
    sub.add_parser("whoami")
    rc = sub.add_parser("register-child")
    rc.add_argument("pid", type=int)
    a = p.parse_args(argv)
    try:
        if a.cmd == "supervise":
            return supervise(Path(a.id))
        if a.cmd == "adopt":
            return adopt(Path(a.id))
        if a.cmd == "register-child":
            d = Path(os.environ.get("AGDEV_PROCESS_DIR") or "")
            if not (d / "control" / "children.d").is_dir():
                raise Refusal("no-instance", "not inside a managed process (AGDEV_PROCESS_DIR)")
            (d / "control" / "children.d" / str(a.pid)).write_text("")
            for _ in range(40):
                ackf = d / "control" / "children.d" / f"{a.pid}.ack"
                if ackf.exists():
                    out = {"pid": a.pid, "registered": ackf.read_text().strip() == "ok"}
                    break
                time.sleep(0.1)
            else:
                out = {"pid": a.pid, "registered": False, "detail": "the supervisor did not acknowledge within 4 s"}
            print(json.dumps(out))
            return 0
        root = root_of(a.root)
        if a.cmd == "start":
            argv_ = a.argv[1:] if a.argv[:1] == ["--"] else a.argv
            # fixes/ch0010 p2: the CLI's start is an attempt's; its owner and leader come from the executor's binding,
            # verified against the caller's process tree, never from the arguments alone.
            inside = verify_attempt(root, a.attempt)
            b = inside["binding"]
            owner = json.loads(a.owner_json)
            for k in ("workspace", "workflow", "run"):
                if b.get(k) and owner.get(k) and owner[k] != b[k]:
                    raise Refusal("foreign", f"attempt {b['attempt']} executes {b.get('workflow')}/{b.get('run')}, not {owner.get('workflow')}/{owner.get('run')}")
            owner.update({k: b.get(k) for k in ("workspace", "workflow", "run", "worker") if b.get(k)}, attempt=b["attempt"], uid=b.get("runUid"),
                         bound={"via": inside["via"], "gate": b["gate"], "at": now_iso(), "auth": STOP_AUTH})
            out = start(root, ident=a.id, receipt=a.receipt, scope=a.scope, owner=owner, argv=argv_, deadline=a.deadline,
                        cwd=a.cwd, env=dict(os.environ), name=a.name, inputs=a.input, expect=a.expect, resources=json.loads(a.resources_json),
                        grace=a.grace, leader=b["gate"], require_durable=True, release=a.release)
        elif a.cmd == "status":
            d = find(root, a.id)
            rec = reconcile_one(d, None, False)
            out = summary(rec, d)
        elif a.cmd == "wait":
            out = wait_for(root, a.id, a.timeout)
        elif a.cmd == "logs":
            out = logs(root, a.id, a.offset, a.limit)
        elif a.cmd == "stop":
            if not a.attempt and not a.owner:
                raise Refusal("no-attempt", "a stop names its caller: the executing attempt (WFE_ATTEMPT) or the owner's route (--owner, from a terminal)")
            out = stop(root, a.id, a.reason, a.expect_revision, a.wait, auth={}, launch=a.launch, attempt=a.attempt, owner=a.owner,
                       run_uid=a.run_uid, receipt=a.receipt)
        elif a.cmd == "whoami":
            inside = caller_inside(root)
            out = {"inside": inside["attempt"] if inside else None, "via": inside["via"] if inside else None,
                   "runUid": inside["binding"].get("runUid") if inside else None, "worker": inside["binding"].get("worker") if inside else None}
        elif a.cmd == "ack":
            out = ack(root, a.id, a.receipt)
        elif a.cmd == "list":
            out = {"instances": [summary(read(d), d) for d in instances(root)]}
        elif a.cmd == "reconcile":
            out = {"instances": reconcile(root, a.holding or [], a.authoritative, json.loads(a.stops_json) if a.stops_json else None)}
        elif a.cmd == "end-attempt":
            out = {"stopped": end_attempt(root, a.attempt, a.wait)}
        elif a.cmd == "fail-start":
            out = fail_start(root, a.id, a.receipt, json.loads(a.owner_json), a.name, a.detail)
        elif a.cmd == "repair":
            out = repair(root, a.id, receipt=a.receipt, launch=a.launch, expect_revision=a.expect_revision, incident=a.incident, reason=a.reason,
                         valid_until=a.valid_until, wait=a.wait)
        elif a.cmd == "repair-ack":
            out = repair_ack(root, a.id, a.receipt)
        elif a.cmd == "deliveries":
            out = {"deliveries": deliveries(root)}
        elif a.cmd == "capabilities":
            out = capabilities(root, self_test=a.self_test, release=a.release)
        else:
            raise Refusal("usage", a.cmd)
    except Refusal as error:
        print(json.dumps({"ok": False, "code": error.code, "error": str(error)}))
        return 1
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
