"""Execution identity leases (fixes/ch0010 p3): one non-admin OS identity per concurrent attempt.

The worker (this account) is trusted; an attempt's workload runs as a leased identity from a provisioned pool and
cannot signal the worker, the person's desktop, services or another lease (kill(2) refuses a sender whose real or
effective uid matches neither the target's real nor saved uid), nor write the worker's control files.

Configuration, beside the procs root (``<procs root>/../isolation.json``, worker-owned)::

    {"mode": "off" | "observe" | "enforce",
     "pool": ["agrun01", "agrun02"],
     "launcher": "/usr/local/libexec/agdev/agdev-lease",
     "base": "/var/agdev/leases"}

Absent: ``off``, no pool. ``observe`` reports readiness only; ``enforce`` makes isolation a required capability of
new launches (P3 step 6). The pool, the launcher and the sudoers rule are made by
``install/runtime/agdev-lease-provision`` (root, the owner's action).

The lease store ``<procs root>/../leases/<identity>.json`` (0700 directory) is written only here, under one lock::

    {"schema": "ag.lease.v1", "identity", "uid", "state": free|reserved|running|releasing|quarantined,
     "generation", "worker", "boot", "runUid", "attempt", "scope", "gate": {pid, start} | null, "at", "why"}

Transitions: free → reserved (before anything of the attempt runs) → running (the gate is bound, before it opens)
→ releasing (attempt ended) → free only after the domain is empty (``sweep`` then no process of the uid) and the
lease root is cleaned; anything uncertain → quarantined (never reused until a person or P6 repair clears it).
A record from another boot is reconciled: reserved/running/releasing → releasing → the same settlement.
"""
from __future__ import annotations

import contextlib
import fcntl
import grp
import json
import os
import pwd
import subprocess
import sys
import time
import uuid
from pathlib import Path

SCHEMA = "ag.lease.v1"
FACTS_SCHEMA = "ag.isolation.v1"
STATES = ("free", "reserved", "running", "releasing", "quarantined")
# Groups a leased identity must never hold: they reach the desktop, administration or container runtimes.
FORBIDDEN_GROUPS = {"admin", "wheel", "staff", "sudo", "adm", "docker", "lxd", "libvirt", "_developer", "everyone-admin"}
DEFAULT_LAUNCHER = "/usr/local/libexec/agdev/agdev-lease"
DEFAULT_BASE = "/var/agdev/leases"


class LeaseError(Exception):
    def __init__(self, code: str, detail: str) -> None:
        super().__init__(detail)
        self.code = code


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def config_of(procs_root: Path) -> dict:
    f = Path(procs_root).parent / "isolation.json"
    try:
        raw = json.loads(f.read_text())
    except FileNotFoundError:
        raw = {}
    except (OSError, ValueError) as error:
        return {"mode": "off", "pool": [], "launcher": DEFAULT_LAUNCHER, "base": DEFAULT_BASE, "error": f"{f}: {error}"}
    mode = raw.get("mode") if raw.get("mode") in ("off", "observe", "enforce") else "off"
    pool = [str(x) for x in raw.get("pool") or [] if isinstance(x, str) and x]
    return {"mode": mode, "pool": pool, "launcher": str(raw.get("launcher") or DEFAULT_LAUNCHER), "base": str(raw.get("base") or DEFAULT_BASE)}


def store_of(procs_root: Path) -> Path:
    d = Path(procs_root).parent / "leases"
    d.mkdir(mode=0o700, parents=True, exist_ok=True)
    return d


@contextlib.contextmanager
def locked(procs_root: Path):
    d = store_of(procs_root)
    with open(d / ".lock", "a+") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield d
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def _read(d: Path, identity: str) -> dict:
    try:
        return json.loads((d / f"{identity}.json").read_text())
    except FileNotFoundError:
        return {"schema": SCHEMA, "identity": identity, "state": "free", "generation": None}
    except (OSError, ValueError) as error:
        return {"schema": SCHEMA, "identity": identity, "state": "quarantined", "why": f"unreadable lease record: {error}"}


def _write(d: Path, rec: dict) -> dict:
    rec = {**rec, "schema": SCHEMA, "at": now_iso()}
    tmp = d / f".{rec['identity']}.json.tmp"
    tmp.write_text(json.dumps(rec, indent=1) + "\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, d / f"{rec['identity']}.json")
    return rec


def boot_id() -> str | None:
    from agautolab import procsup
    return procsup.boot_id()


def identity_check(name: str) -> list[str]:
    """Why ``name`` is not a usable leased identity on this host ([] = usable)."""
    try:
        pw = pwd.getpwnam(name)
    except KeyError:
        return [f"{name}: no such account"]
    problems = []
    if pw.pw_uid == 0 or pw.pw_uid == os.getuid():
        problems.append(f"{name}: uid {pw.pw_uid} is root or the worker's own")
    groups = {g.gr_name for g in grp.getgrall() if name in g.gr_mem}
    with contextlib.suppress(KeyError):
        groups.add(grp.getgrgid(pw.pw_gid).gr_name)
    bad = sorted(groups & FORBIDDEN_GROUPS)
    if bad:
        problems.append(f"{name}: member of {', '.join(bad)}")
    return problems


def launcher_check(path: str) -> list[str]:
    p = Path(path)
    try:
        st = p.stat()
    except OSError:
        return [f"launcher {path}: missing"]
    problems = []
    if st.st_uid != 0:
        problems.append(f"launcher {path}: not owned by root")
    if st.st_mode & 0o022:
        problems.append(f"launcher {path}: writable by group or others")
    for parent in p.parents:
        with contextlib.suppress(OSError):
            ps = parent.stat()
            if ps.st_uid != 0 or ps.st_mode & 0o022:
                problems.append(f"launcher folder {parent}: not root-only writable")
                break
    return problems


def run_launcher(cfg: dict, identity: str, *args: str, stdin: bytes | None = None, timeout: float = 30) -> subprocess.CompletedProcess:
    """The one privileged path: sudo may run only the launcher, only as a pool identity (the sudoers rule)."""
    return subprocess.run(["sudo", "-n", "-u", identity, "--", cfg["launcher"], *args], input=stdin, capture_output=True, timeout=timeout)


def protected_paths(procs_root: Path) -> list[str]:
    """What a leased workload must be unable to write (and, for secrets, read)."""
    area = Path(procs_root).parent.parent  # <area>/.local/procs → <area>
    out = [str(Path(procs_root)), str(Path(procs_root).parent / "leases"), str(Path(procs_root).parent / "command-guard.json"), str(area)]
    for name in ("worker.token", "gitea.json", "exec"):
        if (area / name).exists() or (Path(procs_root).parent / name).exists():
            out.append(str((area / name) if (area / name).exists() else Path(procs_root).parent / name))
    out.append(str(Path.home()))
    return out


def probe(procs_root: Path, cfg: dict | None = None) -> dict:
    """Readiness of this host's pool, for the heartbeat (no secrets, no private paths beyond the pool's names)."""
    cfg = cfg or config_of(procs_root)
    out: dict = {"schema": FACTS_SCHEMA, "at": now_iso(), "mode": cfg["mode"], "pool": {"size": len(cfg["pool"])},
                 "platform": sys.platform, "ready": False, "blockers": []}
    if cfg.get("error"):
        out["blockers"].append(cfg["error"])
    if not cfg["pool"]:
        out["blockers"].append("no execution identities provisioned (install/runtime/agdev-lease-provision, the owner's action)")
        return out
    out["blockers"] += launcher_check(cfg["launcher"])
    for name in cfg["pool"]:
        out["blockers"] += identity_check(name)
    if not out["blockers"]:
        paths = protected_paths(procs_root)
        for name in cfg["pool"]:
            try:
                r = run_launcher(cfg, name, "probe", *paths, timeout=20)
            except (OSError, subprocess.TimeoutExpired) as error:
                out["blockers"].append(f"{name}: launcher not runnable: {error}")
                continue
            if r.returncode != 0:
                out["blockers"].append(f"{name}: launcher refused ({r.returncode}): {r.stderr.decode(errors='replace').strip()[:200]}")
                continue
            try:
                seen = json.loads(r.stdout)
            except ValueError:
                out["blockers"].append(f"{name}: launcher probe unreadable")
                continue
            exposed = [p for p, a in (seen.get("paths") or {}).items() if a.get("write") or a.get("read")]
            if exposed:
                out["blockers"].append(f"{name}: can read or write {len(exposed)} protected path(s) of the worker")
            if seen.get("uid") in (0, os.getuid()):
                out["blockers"].append(f"{name}: launcher ran as uid {seen.get('uid')}")
    with locked(procs_root) as d:
        counts = {s: 0 for s in STATES}
        for name in cfg["pool"]:
            counts[_read(d, name).get("state", "quarantined")] += 1
    out["pool"].update(counts)
    out["ready"] = not out["blockers"]
    return out


def reserve(procs_root: Path, *, worker: str, run_uid: str | None, attempt: str, scope: str = "attempt") -> dict:
    """A free identity for a launch, reserved before anything of the attempt runs. A full pool is a capacity wait
    (``busy``), not a failure; an unprovisioned host is ``unavailable``."""
    cfg = config_of(procs_root)
    if not cfg["pool"]:
        raise LeaseError("unavailable", "no execution identities on this worker")
    with locked(procs_root) as d:
        for name in cfg["pool"]:
            rec = _read(d, name)
            if rec.get("attempt") == attempt and rec.get("state") in ("reserved", "running"):
                return rec  # the same launch asked again
        for name in cfg["pool"]:
            rec = _read(d, name)
            if rec.get("state") != "free" or identity_check(name):
                continue
            return _write(d, {"identity": name, "uid": pwd.getpwnam(name).pw_uid, "state": "reserved", "generation": uuid.uuid4().hex,
                              "worker": worker, "boot": boot_id(), "runUid": run_uid, "attempt": attempt, "scope": scope, "gate": None, "why": None})
    raise LeaseError("busy", "every execution identity of this worker is held")


def bind(procs_root: Path, identity: str, generation: str, gate: dict) -> dict:
    with locked(procs_root) as d:
        rec = _read(d, identity)
        if rec.get("generation") != generation or rec.get("state") != "reserved":
            raise LeaseError("stale", f"{identity}: lease {generation} is not reserved (now {rec.get('state')} {rec.get('generation')})")
        return _write(d, {**rec, "state": "running", "gate": gate})


def domain_pids(uid: int) -> list[int] | None:
    """Every process of ``uid`` (None: the table could not be read — never treated as empty)."""
    try:
        r = subprocess.run(["ps", "-axo", "pid=,uid="], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if r.returncode != 0:
        return None
    pids = []
    for line in r.stdout.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1].isdigit() and int(parts[1]) == uid:
            pids.append(int(parts[0]))
    return pids


def release(procs_root: Path, identity: str, generation: str | None, why: str = "attempt ended") -> dict:
    """Settle a lease: sweep the domain (``kill -1`` as the identity), confirm no process of its uid remains, clean
    its lease root, then free it. Anything not confirmed leaves it quarantined (P6 inspection shows it)."""
    cfg = config_of(procs_root)
    with locked(procs_root) as d:
        rec = _read(d, identity)
        if generation is not None and rec.get("generation") != generation:
            raise LeaseError("stale", f"{identity}: lease {generation} is not current")
        if rec.get("state") == "free":
            return rec
        rec = _write(d, {**rec, "state": "releasing", "why": why})
    uid = rec.get("uid") if isinstance(rec.get("uid"), int) else pwd.getpwnam(identity).pw_uid
    problem = None
    for sig, wait in (("TERM", 5.0), ("KILL", 5.0)):
        left = domain_pids(uid)
        if left == []:
            break
        try:
            run_launcher(cfg, identity, "sweep", sig, timeout=15)
        except (OSError, subprocess.TimeoutExpired) as error:
            problem = f"sweep {sig}: {error}"
        end = time.monotonic() + wait
        while time.monotonic() < end and domain_pids(uid):
            time.sleep(0.1)
    left = domain_pids(uid)
    if left is None:
        problem = "process table unreadable"
    elif left:
        problem = f"{len(left)} process(es) of the identity remain"
    if problem is None:
        try:
            r = run_launcher(cfg, identity, "clean", timeout=120)
            if r.returncode != 0:
                problem = f"clean refused: {r.stderr.decode(errors='replace').strip()[:200]}"
        except (OSError, subprocess.TimeoutExpired) as error:
            problem = f"clean: {error}"
    with locked(procs_root) as d:
        cur = _read(d, identity)
        if cur.get("generation") != rec.get("generation"):
            return cur
        if problem:
            return _write(d, {**cur, "state": "quarantined", "why": problem})
        return _write(d, {"identity": identity, "uid": uid, "state": "free", "generation": None, "worker": cur.get("worker"),
                          "boot": None, "runUid": None, "attempt": None, "scope": None, "gate": None, "why": f"released: {why}"})


def reconcile(procs_root: Path, live_attempts: set[str]) -> list[dict]:
    """After a restart or on each pass: a lease of another boot, or of an attempt this worker no longer holds, is
    released (verified) or quarantined. A lease reserved for a held attempt whose gate never bound stays reserved."""
    cfg = config_of(procs_root)
    boot = boot_id()
    out = []
    for name in cfg["pool"]:
        with locked(procs_root) as d:
            rec = _read(d, name)
        state = rec.get("state")
        if state in ("free", "quarantined"):
            continue
        if state == "releasing" or rec.get("boot") != boot or rec.get("attempt") not in live_attempts:
            out.append(release(procs_root, name, rec.get("generation"), why=f"reconciled ({state}, boot {'same' if rec.get('boot') == boot else 'changed'})"))
    return out


def status(procs_root: Path) -> dict:
    cfg = config_of(procs_root)
    with locked(procs_root) as d:
        rows = [{k: v for k, v in _read(d, n).items() if k != "schema"} for n in cfg["pool"]]
    return {"mode": cfg["mode"], "launcher": cfg["launcher"], "leases": rows}


def main(argv: list[str] | None = None) -> int:
    import argparse
    p = argparse.ArgumentParser(prog="python -m agautolab.leases")
    p.add_argument("command", choices=["status", "probe", "release"])
    p.add_argument("--root", required=True, help="the worker's procs root")
    p.add_argument("--identity")
    p.add_argument("--generation")
    a = p.parse_args(argv)
    root = Path(a.root)
    if a.command == "status":
        out = status(root)
    elif a.command == "probe":
        out = probe(root)
    else:
        if not a.identity:
            p.error("release needs --identity")
        out = release(root, a.identity, a.generation, why="released by the owner")
    print(json.dumps(out, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
