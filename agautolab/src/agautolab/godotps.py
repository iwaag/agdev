"""A read-only inventory of the Godot processes on this host (fixes/stall p4).

The worker sends it with its heartbeat (``facts.godot``); ``agdev core exec
processes`` shows every worker's last one. Run as a module it prints this
host's inventory now::

    python -m agautolab.godotps [--json]

Each process is classified by the evidence that is actually there:

``attempt``   it descends, through its live parent chain, from the harness
              process of an attempt this worker holds now (verified);
``service``   it descends from a project service's process (verified);
``possible``  no live chain, but its ``--path`` or working directory lies in
              a run copy or a service checkout (an association, not proof:
              a person may run a copy's build by hand);
``external``  none of these: the person's own window, another tool, or work
              whose origin is unknown.

Nothing here grants the authority to stop a process. A process group, PPID 1,
a file name or idle CPU proves nothing about who owns it, and this module never
signals anything. Command lines are read to find ``--path`` and are never
reported; only the derived run or service reference is.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

RUN_COPY = re.compile(r"/pj-([^/]+)/\.agdev/runs/([^/]+)/([^/]+)(?:/|$)")
WORKER_COPY = re.compile(r"/copies/([^/]+)/([^/]+)/([^/]+)(?:/|$)")
SERVICE_TREE = re.compile(r"/services/(?:host/)?([^/]+)/([^/]+)(?:/|$)")


def _elapsed(text: str) -> int | None:
    """``ps`` etime ([[dd-]hh:]mm:ss) in seconds."""
    m = re.fullmatch(r"(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)", text.strip())
    if not m:
        return None
    d, h, mi, s = (int(x) if x else 0 for x in m.groups())
    return ((d * 24 + h) * 60 + mi) * 60 + s


def _is_godot(exe: str) -> bool:
    return os.path.basename(exe).lower().startswith("godot")


def _where(pid: int, args: str) -> str | None:
    """The directory the process works on: its ``--path`` or, on Linux, its cwd."""
    m = re.search(r"--path(?:=|\s+)(\S+)", args)
    if m:
        return m.group(1)
    try:
        return os.readlink(f"/proc/{pid}/cwd")
    except OSError:
        pass
    try:  # macOS: no /proc
        out = subprocess.run(["/usr/sbin/lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"], capture_output=True, text=True, timeout=3).stdout
        return next((line[1:] for line in out.splitlines() if line.startswith("n")), None)
    except (OSError, subprocess.SubprocessError):
        return None


def _place(path: str | None) -> tuple[str, str] | None:
    """(kind, reference) of a run copy or service checkout the path lies in."""
    if not path:
        return None
    path = path.rstrip("/") + "/"
    m = RUN_COPY.search(path) or WORKER_COPY.search(path)
    if m:
        return "run", f"{m.group(1)}/{m.group(2)}/{m.group(3)}"
    m = SERVICE_TREE.search(path)
    if m:
        return "service", f"{m.group(1)}/{m.group(2)}"
    return None


def _table() -> dict[int, dict]:
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,pgid=,etime=,pcpu=,comm="], capture_output=True, text=True, timeout=5)
    if out.returncode != 0:
        raise OSError(out.stderr.strip() or f"ps exited {out.returncode}")
    rows: dict[int, dict] = {}
    for line in out.stdout.splitlines():
        parts = line.split(None, 5)
        if len(parts) < 6 or not parts[0].isdigit():
            continue
        rows[int(parts[0])] = {"ppid": int(parts[1]), "pgid": int(parts[2]), "elapsed": _elapsed(parts[3]),
                               "cpu": float(parts[4]) if re.fullmatch(r"[\d.]+", parts[4]) else None, "exe": parts[5]}
    return rows


def _args(pids: list[int]) -> dict[int, str]:
    if not pids:
        return {}
    out = subprocess.run(["ps", "-o", "pid=,command=", "-p", ",".join(map(str, pids))], capture_output=True, text=True, timeout=5)
    got: dict[int, str] = {}
    for line in out.stdout.splitlines():
        pid, _, cmd = line.strip().partition(" ")
        if pid.isdigit():
            got[int(pid)] = cmd
    return got


def inventory(attempts: dict[int, str] | None = None, services: dict[int, str] | None = None, host: str | None = None) -> dict:
    """This host's Godot processes now. ``attempts``: harness pid → attempt id
    of the attempts held here; ``services``: pid → ``project/service``."""
    attempts, services = attempts or {}, services or {}
    now = time.time()
    report: dict = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)), "host": host or os.uname().nodename}
    try:
        rows = _table()
    except (OSError, subprocess.SubprocessError) as error:
        report.update(status="unavailable", detail=f"process table not readable: {error}", processes=[])
        return report
    godot = [pid for pid, r in rows.items() if _is_godot(r["exe"])]
    args = _args(godot)
    procs = []
    for pid in sorted(godot):
        r = rows[pid]
        item: dict = {"pid": pid, "started": None, "ppid": r["ppid"], "pgid": r["pgid"], "cpu": r["cpu"], "exe": os.path.basename(r["exe"])}
        if r["elapsed"] is not None:
            item["started"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - r["elapsed"]))
            item["elapsedSeconds"] = r["elapsed"]
        chain, at, seen = [], r["ppid"], set()
        while at > 1 and at in rows and at not in seen:
            seen.add(at)
            chain.append(at)
            if at in attempts or at in services:
                break
            at = rows[at]["ppid"]
        owner = next((a for a in chain if a in attempts), None)
        service = next((a for a in chain if a in services), None)
        place = _place(_where(pid, args.get(pid, "")))
        if owner is not None:
            item.update({"class": "attempt", "attempt": attempts[owner], "evidence": f"descends from the attempt's harness (pid {owner})"})
            if place and place[0] == "run":
                item["run"] = place[1]
        elif service is not None:
            item.update({"class": "service", "service": services[service], "evidence": f"descends from the service's process (pid {service})"})
        elif place:
            orphan = "its parent is gone (PPID 1)" if r["ppid"] == 1 else f"its parent (pid {r['ppid']}) is neither an attempt nor a service"
            item.update({"class": "possible", place[0]: place[1], "evidence": f"works in a {'run copy' if place[0] == 'run' else 'service checkout'}; {orphan}"})
        else:
            item.update({"class": "external", "evidence": "no attempt or service ancestor; not in a run copy (the person's, another tool's, or unknown)"})
        procs.append(item)
    report.update(status="ok", processes=procs)
    return report


def text(report: dict) -> str:
    lines = [f"{report.get('host')} at {report.get('at')}: " + (f"{len(report['processes'])} Godot process(es)" if report.get("status") == "ok" else f"unavailable ({report.get('detail')})")]
    for p in report.get("processes", []):
        ref = p.get("attempt") or p.get("run") or p.get("service") or "-"
        lines.append(f"  {p['class']:<8} pid {p['pid']} started {p.get('started')} ppid {p['ppid']} pgid {p['pgid']} cpu {p.get('cpu')}%  {ref}  ({p['evidence']})")
    lines.append("  (read-only: none of this is a reason to stop a process; stop only what you started, by its handle)")
    return "\n".join(lines)


if __name__ == "__main__":
    rep = inventory()
    print(json.dumps(rep, indent=1) if "--json" in sys.argv[1:] else text(rep))
