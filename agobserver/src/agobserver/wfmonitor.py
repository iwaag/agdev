"""Observer over workflow runs: discover, classify, open incidents, verify.

observer p3 (`docs/workflow.md`). Every look:

1. **Observe.** `agdev core observe --json` (WFE's read-only observation), plus the
   runs of open incidents by name, so a run that settled is still verified.
   A failed or unreadable observation concludes nothing about any run.
2. **Classify** (`wfclassify`): mechanical facts in code. Respected holds,
   questions to a person, external waits, live work and legitimate queue
   waits need nobody.
3. **Suspect, then open.** A suspicion keeps its first sight across looks
   and restarts; after its grace it is an incident, one per
   `(run uid, family, episode)`. A re-description updates it; it never opens
   a second one or replenishes a budget.
4. **Judge** only an alive, silent attempt the facts cannot decide — on a
   worker thread, with the evidence digest it read; a verdict on evidence
   that has since moved is discarded.
5. **Recover or escalate.** Recoverable families go to the recovery path
   (`wfrecover`, step 4) when configured; executor outages, stalled queues,
   overdue waits, unreadable sources and judged stalls go to the realm's
   owners by direct message.
6. **Verify.** An incident closes only on a later observation: the run
   completed, cancelled, held by a person, handed to a person, moving again
   — and `restored` only when the run's agent reported work after the
   recovery. Absence from the observation is never a rescue.
7. **Health.** `workflow-health.json` at every look, read by the watchdog in
   another process.
"""

from __future__ import annotations

import hashlib
import json
import os
import queue
import subprocess

from agobserver.wffile import signature_for
import sys
import threading
import time
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from . import wfclassify as wc
from .wfpost import Poster, outbox_summary
from .wfstore import OPEN_STATES, Store

HEALTH_FILE = "workflow-health.json"
HEALTH_SCHEMA = "agobserver.workflow-health.v1"
JUDGMENT_TIMEOUT = 150.0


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
    channel: str = "observer"  # the name incident notes are kept under (in the store)
    interval: float = 60.0
    enabled: bool = True
    timing: dict[str, float] = field(default_factory=dict)
    recovery: dict[str, Any] = field(default_factory=dict)
    judge: bool = True
    roles: str | None = None  # <area>/roles.json: when present, the recovery role there is [recovery] (summoner p5)
    policy: dict[str, Any] = field(default_factory=dict)  # situation_aware_workflow p3: [policy] (wfpolicy.DEFAULTS, api, enabled)
    delivery: dict[str, Any] = field(default_factory=dict)  # fixes/stall p2: [delivery] (enabled, assign); delivery.toml beside it overrides
    cleanup: dict[str, Any] = field(default_factory=dict)  # fixes/stall p6: [cleanup] (enabled, assign); cleanup.toml beside it overrides
    transfer: dict[str, Any] = field(default_factory=dict)  # agdev ch-0012 p4: [transfer] (enabled, assign = false); transfer.toml beside it overrides
    path: Path | None = None

    @staticmethod
    def load(path: Path) -> "Settings":
        data = tomllib.loads(path.read_text()) if path.exists() else {}
        wfe = data.get("wfe")
        if not wfe:
            raise SystemExit(f"{path} needs `wfe = [...]`: the argv of agdev's built-in commands (e.g. [\"<area>/bin/agdev\", \"core\"])")
        # agdev_core_redesign p4: [policy] api names this installation's service; a malformed one stops here
        # rather than reading another port.
        api = (data.get("policy") or {}).get("api")
        if api is not None and policy_api_problem(api):
            raise SystemExit(f"{path}: [policy] api {api!r} {policy_api_problem(api)}; nothing was started")
        return Settings(wfe=current_launcher(list(wfe) if isinstance(wfe, list) else [str(wfe)], path), channel=str(data.get("channel") or "observer"),
                        interval=float(data.get("interval_seconds") or 60), enabled=bool(data.get("enabled", True)),
                        timing={k: float(v) for k, v in (data.get("timing") or {}).items()}, recovery=dict(data.get("recovery") or {}),
                        judge=bool(data.get("judge", True)), roles=str(data["roles"]) if data.get("roles") else None,
                        policy=dict(data.get("policy") or {}), delivery=dict(data.get("delivery") or {}), cleanup=dict(data.get("cleanup") or {}),
                        transfer=dict(data.get("transfer") or {}), path=path)

    @property
    def recovery_workflows(self) -> tuple[str, ...]:
        """The workflows never sent to recovery: the recovery workflow itself and
        `[recovery] exempt` (improve_wfrun p4: the coordination workflow, whose
        failure is told to the owners and retried by WFE's own path)."""
        wf = self.recovery.get("workflow")
        exempt = [str(x) for x in (self.recovery.get("exempt") or [])]
        return ((str(wf),) if wf else ()) + tuple(exempt)


def policy_api_problem(api: Any) -> str | None:
    """Why `[policy] api` is not a service base URL (http(s)://host[:port], no credentials, query or fragment), or None."""
    from urllib.parse import urlsplit
    if not isinstance(api, str) or not api:
        return "must be a URL such as http://127.0.0.1:8098"
    try:
        u = urlsplit(api)
        u.port  # noqa: B018 - raises on a bad port
    except ValueError:
        return "is not a URL"
    if u.scheme not in ("http", "https") or not u.hostname:
        return "must be an http(s) URL with a host"
    if u.username or u.password or u.query or u.fragment:
        return "must not hold credentials, a query or a fragment"
    return None


def recovery_from_roles(doc: dict, base: dict[str, Any]) -> dict[str, Any]:
    """[recovery] from an `ag.roles.v1` document (core docs/summon.md): the recovery role's
    workflow and workspace, the coordination role's workflow exempt; off when the role is not filled.
    Other keys of `base` (timeouts, requester) are kept."""
    keep = {k: v for k, v in (base or {}).items() if k not in ("enabled", "workflow", "workspace", "exempt")}
    roles = doc.get("roles") or {}
    r, c = roles.get("recovery"), roles.get("coordination")
    if not r or not r.get("workflow"):
        return {**keep, "enabled": False}
    return {**keep, "enabled": True, "workflow": f'{r["project"]}/{r["workflow"]}', "workspace": r.get("workspace") or r["project"],
            "exempt": [f'{c["project"]}/{c["workflow"]}'] if c and c.get("workflow") else []}


def make_recoverer(cfg: dict[str, Any], log: Callable[[str], None]) -> Any:
    if cfg.get("enabled") and cfg.get("workflow"):
        from .wfrecover import Recoverer

        log(f"recovery: incidents go to {cfg['workflow']} (the recovery role)")
        return Recoverer(cfg, log=log)
    log("recovery: the recovery role is not filled here; recoverable incidents are told to the owners")
    return None


# fixes/longtask_board p1 (D13): the whole observation is WFE's shared snapshot, read
# through its service. A snapshot older than this is no observation: the look fails, and
# the watchdog's `unable_to_observe` follows from that failure as before.
MAX_AGE_SECONDS = 60
STALE_SECONDS = 120


def wfe_observe(cmd: list[str], runs: list[str] | None = None, timeout: float = 90.0, workspace: str | None = None) -> tuple[dict | None, str | None]:
    """The observation, or why there is none. Never raises. With `workspace`,
    every run of that workspace, settled ones included (`--terminal`). The whole
    observation comes from WFE's snapshot, at most MAX_AGE_SECONDS old when a
    refresh gives one; one older than STALE_SECONDS counts as a failure."""
    whole = not runs and not workspace
    argv = [*cmd, "observe", "--json", *[a for r in runs or [] for a in ("--run", r)], *(["--workspace", workspace, "--terminal"] if workspace else []),
            *(["--max-age", str(MAX_AGE_SECONDS)] if whole else [])]
    try:
        proc = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except Exception as error:  # noqa: BLE001
        return None, f"agdev core observe could not run: {error}"
    if proc.returncode != 0:
        return None, f"agdev core observe exited {proc.returncode}: {(proc.stderr or proc.stdout).strip()[:400]}"
    try:
        doc = json.loads(proc.stdout)
    except json.JSONDecodeError as error:
        return None, f"agdev core observe printed no JSON: {error}"
    if doc.get("schema") != wc.SCHEMA:
        return None, f"agdev core observe answered schema {doc.get('schema')!r}, not {wc.SCHEMA}"
    snap = doc.get("snapshot") or {}
    age = snap.get("ageSeconds")
    if whole and isinstance(age, (int, float)) and age > STALE_SECONDS:
        return None, f"WFE's observation snapshot is {round(age)} s old (computed {snap.get('computedAt')}; last refresh error: {snap.get('lastError') or 'none'})"
    return doc, None


def digest(evidence: dict[str, Any]) -> str:
    """What a judgment read: it stands only while these facts stand."""
    log = evidence.get("log") or {}
    proc = evidence.get("process") or {}
    cpu = ((proc.get("group") or {}).get("cpuSeconds"))
    keep = {"attempt": proc.get("attempt"), "alive": proc.get("alive"), "log_last": log.get("last"), "tool": log.get("openTool"),
            "ended": log.get("ended"), "cpu": round(cpu) if isinstance(cpu, (int, float)) else None,
            "progress": (evidence.get("progress") or {}).get("seq"), "hold": evidence.get("hold"), "seq": evidence.get("seq")}
    return hashlib.sha256(json.dumps(keep, sort_keys=True, default=str).encode()).hexdigest()[:16]


class Judge:
    """A worker thread for local-model judgments: one at a time, results by queue."""

    def __init__(self, judge_fn: Callable[[str, str, dict, dict], dict], log: Callable[[str], None] = print):
        self.judge_fn = judge_fn
        self.log = log
        self.todo: queue.Queue = queue.Queue()
        self.done: queue.Queue = queue.Queue()
        self.running: dict[str, Any] | None = None
        self.thread = threading.Thread(target=self._run, daemon=True, name="wftriage")
        self.thread.start()

    def submit(self, job_id: int, incident: str, fact: str, evidence: dict, seconds: dict) -> None:
        self.todo.put((job_id, incident, fact, evidence, seconds))

    def _run(self) -> None:
        while True:
            job_id, incident, fact, evidence, seconds = self.todo.get()
            self.running = {"id": job_id, "incident": incident, "since": time.time()}
            try:
                result = self.judge_fn(incident, fact, evidence, seconds)
            except Exception as error:  # noqa: BLE001 - a failed judgment is an answer
                result = {"verdict": "unclear", "evidence": f"the judgment failed: {error}"}
            self.running = None
            self.done.put((job_id, result))

    def results(self) -> list[tuple[int, dict]]:
        out = []
        while True:
            try:
                out.append(self.done.get_nowait())
            except queue.Empty:
                return out


class WorkflowMonitor:
    def __init__(self, settings: Settings, store: Store, poster: Poster | None, *,
                 observe: Callable[[list[str] | None], tuple[dict | None, str | None]] | None = None,
                 judge: Judge | None = None, recoverer: Any = None, health_path: Path | None = None,
                 clock: Callable[[], float] = time.time, log: Callable[[str], None] = print):
        self.s = settings
        self.store = store
        self.poster = poster
        self.observe = observe or (lambda runs=None, workspace=None: wfe_observe(settings.wfe, runs, workspace=workspace))
        self.judge = judge
        self.recoverer = recoverer
        self.health_path = health_path
        self.clock = clock
        self.log = log
        self.timing = {**wc.TIMING, **settings.timing}
        self.cycle = {"count": 0, "started_at": None, "completed_at": None, "in_progress": False, "duration_seconds": None}
        self.source = {"state": "unknown", "last_ok_at": None, "failed_since": None, "reason": None, "release": None}
        self.latest_failure: dict[str, Any] | None = None
        self.last_findings: dict[str, wc.Finding] = {}
        self.last_doc: dict = {}
        self.spent = {"judgments": 0, "posts": 0}
        self.roles_seen: tuple | None = None
        # situation_aware_workflow p3 (docs/workflow.md *Review policy findings*): off with `[policy] enabled = false`.
        self.policy = None
        if settings.policy.get("enabled", True) and observe is None:
            from .wfpolicy import PolicyWatch
            api = settings.policy.get("api")
            if api:
                log(f"policy: reads {api} ([policy] api)")
                self.policy = PolicyWatch(settings.policy, str(api), log=log)
            else:
                # agdev_core_redesign p6: no port is guessed; the installer writes [policy] api.
                log("policy: off — workflow.toml has no [policy] api; `agdevctl services-config` writes it (or set [policy] enabled = false)")
        # fixes/stall p2 (docs/workflow.md *Delivery incidents*): transfers between runs, keyed by the transfer.
        self.delivery = None
        if settings.delivery.get("enabled", True):
            from .wfdelivery import DeliveryWatch
            self.delivery = DeliveryWatch(settings.delivery, settings.path, log=log)
        # fixes/stall p6 (docs/workflow.md *Cleanup incidents*): missed cleanup of managed processes, keyed by launch.
        self.cleanup = None
        if settings.cleanup.get("enabled", True):
            from .wfcleanup import CleanupWatch
            self.cleanup = CleanupWatch(settings.cleanup, settings.path, log=log)
        # agdev ch-0012 p4 (docs/workflow.md *Worker-transfer incidents*): a worker transfer's missing effect, keyed by the transfer.
        self.transfer = None
        if settings.transfer.get("enabled", True):
            from .wftransfer import TransferWatch
            self.transfer = TransferWatch(settings.transfer, settings.path, log=log)
        # failure_farming p3: failure records filed for what the owners are told (wffile.py).
        from agobserver.wffile import Filer
        self.filer = Filer(settings.wfe, store, log, clock)

    def told(self, marker: str) -> bool:
        """Whether a post with this marker is already owed or sent (so a case is filed once, when first told)."""
        return self.store.db.execute("SELECT 1 FROM outbox WHERE marker = ?", (marker,)).fetchone() is not None

    # ---- posting --------------------------------------------------------------------

    def note(self, iid: str, text: str, tag: str) -> None:
        """A line in the incident's own topic in Observer's channel."""
        self.store.enqueue(kind="channel", channel=self.s.channel, topic=f"incident-{iid}", text=text, marker=f"obs {iid} {tag}", incident=iid, now=self.clock())

    def tell_owners(self, iid: str, text: str, tag: str) -> None:
        self.store.enqueue(kind="dm", text=text, marker=f"obs {iid} {tag}", incident=iid, now=self.clock())

    def ask_person(self, iid: str, tag: str, body: dict) -> None:
        """ensure_notification p3: register an action only the person can take as their request in WFE (once per marker,
        through the outbox: kept while WFE does not answer, replayed by its receipt)."""
        self.store.enqueue(kind="person-request", text=json.dumps({**body, "by": body.get("by") or "observer"}), marker=f"obs {iid} {tag} request", incident=iid, now=self.clock())

    # ---- one look -------------------------------------------------------------------

    def look(self) -> dict[str, Any]:
        now = self.clock()
        self.cycle.update(started_at=now, in_progress=True)
        self.write_health(now)
        summary: dict[str, Any] = {}
        try:
            summary = self._look(now)
        except Exception as error:  # noqa: BLE001 - the loop outlives a look; the health record says so
            self.latest_failure = {"at": now, "error": repr(error)[:500]}
            self.log(f"look failed: {error!r}")
            summary = {"error": repr(error)}
        finally:
            done = self.clock()
            self.cycle.update(count=self.cycle["count"] + 1, completed_at=done, in_progress=False, duration_seconds=round(done - now, 3))
            self.write_health(done)
        return summary

    def follow_roles(self) -> None:
        """The recovery role as `roles.json` has it now: a summon apply that changes the holder takes
        effect at the next look, without a restart (summoner p5). Without the file, [recovery] stands."""
        if not self.s.roles:
            return
        path = Path(self.s.roles)
        try:
            st = path.stat()
            key = (st.st_mtime_ns, st.st_size)
        except OSError:
            return
        if key == self.roles_seen:
            return
        try:
            doc = json.loads(path.read_text())
        except (OSError, json.JSONDecodeError) as error:
            self.log(f"roles not read ({path}): {error}")
            return
        self.roles_seen = key
        cfg = recovery_from_roles(doc, self.s.recovery)
        if cfg == self.s.recovery and (self.recoverer is not None) == bool(cfg.get("enabled") and cfg.get("workflow")):
            return
        self.log(f"roles.json (plan {doc.get('plan')}): the recovery role is {cfg.get('workflow') or 'not filled'}")
        self.s.recovery = cfg
        self.recoverer = make_recoverer(cfg, self.log)

    def _look(self, now: float) -> dict[str, Any]:
        self.follow_roles()
        doc, error = self.observe(None)
        if doc is None:
            if self.source["state"] != "failed":
                self.source["failed_since"] = now
            self.source.update(state="failed", reason=error)
            self.log(f"observation failed: {error}")
            self.flush(now)
            return {"observation": "failed", "reason": error}
        # The runs of open incidents are verified even when settled.
        seen = {(r["identity"]["workspace"], f"{r['identity']['workflow']}/{r['identity']['run']}") for r in doc.get("runs") or []}
        wanted = sorted({f"{i['workspace']}:{i['ref']}" for i in self.store.open_incidents() if i["workspace"] and (i["workspace"], i["ref"]) not in seen})
        if wanted:
            extra, err = self.observe(wanted)
            if extra:
                doc["runs"] = (doc.get("runs") or []) + [r for r in extra.get("runs") or []
                                                         if (r["identity"]["workspace"], f"{r['identity']['workflow']}/{r['identity']['run']}") not in seen]
            elif err:
                self.log(f"observing tracked runs failed: {err}")
        # Recovery runs end quickly and are then settled: while assignments are
        # open, the recovery workspace is observed whole so their runs are seen.
        rws = (self.s.recovery or {}).get("workspace")
        # failure_farming p2: the bound recovery runs by name (listed even when settled), so one that
        # finished without continuing is seen as finished; the whole workspace only for an unbound one.
        if (closed := self.store.close_orphaned_assignments(now)):
            self.log(f"closed {closed} assignment(s) of incidents that are no longer open")
        open_rows = self.store.open_assignments() if self.recoverer is not None and rws else []
        bound = sorted({f"{rws}:{r['run'].split('#')[0].split('/', 1)[1]}" for r in open_rows if r["run"] and r["run"].count("/") == 2})
        if bound:
            extra, err = self.observe(bound)
            if extra:
                have = {(r["identity"]["workspace"], f"{r['identity']['workflow']}/{r['identity']['run']}") for r in doc.get("runs") or []}
                doc["runs"] = (doc.get("runs") or []) + [r for r in extra.get("runs") or [] if (r["identity"]["workspace"], f"{r['identity']['workflow']}/{r['identity']['run']}") not in have]
            elif err:
                self.log(f"observing the recovery runs failed: {err}")
        if any(not r["run"] for r in open_rows):
            extra, err = self.observe(None, workspace=str(rws))
            if extra:
                have = {(r["identity"]["workspace"], f"{r['identity']['workflow']}/{r['identity']['run']}") for r in doc.get("runs") or []}
                doc["runs"] = (doc.get("runs") or []) + [r for r in extra.get("runs") or [] if (r["identity"]["workspace"], f"{r['identity']['workflow']}/{r['identity']['run']}") not in have]
            elif err:
                self.log(f"observing the recovery workspace failed: {err}")
        self.source.update(state="live", last_ok_at=now, failed_since=None, reason=None, release=doc.get("release"))
        self.last_doc = doc
        findings, executor = wc.classify(doc, now, self.timing, self.store.cpu_samples(), self.s.recovery_workflows)
        # improve_wfrun p4: the coordination path's own finding, beside the executor's.
        coordination = wc.coordination_finding(doc, findings, now, self.timing)
        for r in doc.get("runs") or []:
            p = r.get("process") or {}
            if p.get("attempt") and (p.get("group") or {}).get("cpuSeconds") is not None:
                self.store.sample(p["attempt"], float(p["group"]["cpuSeconds"]), now)
        if executor is not None:
            findings = [self._defer(f) for f in findings]
        by_uid = {f.uid: f for f in findings}
        self.last_findings = by_uid
        delivered: list[wc.Finding] = []
        if self.delivery is not None:
            try:
                delivered = self.delivery.detect(self, doc, by_uid, now)
            except Exception as error:  # noqa: BLE001 - never stops the look; its suspicions are kept
                self.log(f"delivery pass failed: {error!r}")
                self.delivery.kept = {r[0] for r in self.store.db.execute("SELECT key FROM suspects WHERE family = 'delivery'").fetchall()}
        cleaned: list[wc.Finding] = []
        if self.cleanup is not None:
            try:
                cleaned = self.cleanup.detect(self, doc, now)
            except Exception as error:  # noqa: BLE001 - never stops the look; its suspicions are kept
                self.log(f"cleanup pass failed: {error!r}")
                self.cleanup.kept = {r[0] for r in self.store.db.execute("SELECT key FROM suspects WHERE family = 'cleanup'").fetchall()}
        moved: list[wc.Finding] = []
        if self.transfer is not None:
            try:
                moved = self.transfer.detect(self, doc, by_uid, now)
            except Exception as error:  # noqa: BLE001 - never stops the look; its suspicions are kept
                self.log(f"transfer pass failed: {error!r}")
                self.transfer.kept = {r[0] for r in self.store.db.execute("SELECT key FROM suspects WHERE family = 'transfer'").fetchall()}
        suspicious = [f for f in findings + ([executor] if executor else []) + ([coordination] if coordination else []) + delivered + cleaned + moved if f.key]
        for f in suspicious:
            self.suspect(f, now)
        self.store.forget_suspects({f.key for f in suspicious if f.key} | (getattr(self.delivery, "kept", set()) if self.delivery is not None else set())
                                   | (getattr(self.cleanup, "kept", set()) if self.cleanup is not None else set())
                                   | (getattr(self.transfer, "kept", set()) if self.transfer is not None else set()))
        self.relay_handoffs(findings, doc, now)
        self.repeat_standing(findings, now)
        for inc in self.store.open_incidents():
            self.verify(inc, by_uid, executor, doc, now)
        self.collect_judgments(now)
        if self.recoverer is not None:
            self.recoverer.step(self, doc, by_uid, executor, now)
        if self.policy is not None:
            # situation_aware_workflow p3: review policy findings, independent of the status classification above.
            self.policy.step(self, now)
        if self.delivery is not None:
            try:
                self.delivery.step(self, doc, by_uid, executor, now)
            except Exception as error:  # noqa: BLE001
                self.log(f"delivery follow-up failed: {error!r}")
        if self.cleanup is not None:
            try:
                self.cleanup.step(self, doc, executor, now)
            except Exception as error:  # noqa: BLE001
                self.log(f"cleanup follow-up failed: {error!r}")
        if self.transfer is not None:
            try:
                self.transfer.step(self, doc, by_uid, executor, now)
            except Exception as error:  # noqa: BLE001
                self.log(f"transfer follow-up failed: {error!r}")
        self.flush(now)
        conditions: dict[str, int] = {}
        for f in findings:
            conditions[f.condition] = conditions.get(f.condition, 0) + 1
        return {"runs": len(findings), "conditions": conditions, "executor": executor.condition if executor else "available"}

    def relay_handoffs(self, findings: list[wc.Finding], doc: dict, now: float) -> None:
        """failure_farming p2: a hold handed to a person reaches the owners once, in the words it was
        handed over with (marker per run and hand-off entry), whether or not an incident is open.
        failure_farming p3: WFE's own hand-offs for a lost login are told once per node and episode,
        naming every run held there (one message, not one per run)."""
        logins: dict[str, list[tuple[wc.Finding, dict, dict]]] = {}
        for f in findings:
            if f.kind != "handed-off":
                continue
            run = next((r for r in doc.get("runs") or [] if r["identity"].get("uid") == f.uid), None) or {}
            ho = (run.get("hold") or {}).get("handoff") or {}
            if not ho:
                continue
            cause = (run.get("hold") or {}).get("cause") or {}
            if ho.get("by") == "wfe" and cause.get("kind") == "auth" and cause.get("worker"):
                logins.setdefault(str(cause["worker"]), []).append((f, run, ho))
                continue
            parent = ((run.get("input") or {}).get("source") or {})
            lines = [f"**Observer: a person must act — {f.workspace} {f.ref}**", "",
                     f"{ho.get('to')}: {ho.get('needs')}"]
            if ho.get("then"):
                lines.append(f"Afterwards run: `{ho.get('then')}`")
            lines.append(f"Handed over by {ho.get('by')} at {ho.get('at')}" + (f" (incident `{ho.get('incident')}`)" if ho.get("incident") else "") + f"; the run stays held ({(run.get('hold') or {}).get('reason') or (run.get('hold') or {}).get('kind')}).")
            if parent.get("kind") == "delegation":
                lines.append(f"Its delegating parent {str(parent.get('delegation')).rsplit('/', 1)[0]} is woken with this (needs-person).")
            marker = f"obs handoff {f.uid} {ho.get('seq')}"
            if not self.told(marker):
                ident = run.get("identity") or {}
                project, workflow = str(ident.get("project") or f.workspace), f.ref.split("/")[0]
                sig = signature_for("handoff", project=project, workflow=workflow)
                lines.append(self.filer.file(signature=sig, case=marker, workspace=f.workspace, ref=f.ref, project=project, node=(run.get("executor") or {}).get("node"),
                                             cause=f"handed to {ho.get('to')} by {ho.get('by')}: {ho.get('needs')}", told="\n".join(lines), incident=ho.get("incident"),
                                             title=f"A person had to act on {project}/{workflow}: {str(ho.get('needs'))[:120]}"))
            self.store.enqueue(kind="dm", text="\n".join(lines), marker=marker, incident=ho.get("incident"), now=now)
            self.again(marker, wc.ts(ho.get("at")), now, f"{f.workspace} {f.ref} is still handed to {ho.get('to')}: {ho.get('needs')}" + (f" Afterwards run: `{ho.get('then')}`" if ho.get("then") else ""))
        for node, held in sorted(logins.items()):
            self.tell_login(node, held, doc, now)
        self.tell_worker_logins(doc, set(logins), now)

    def tell_login(self, node: str, held: list, doc: dict, now: float) -> None:
        """One message per node and episode of a lost login: what the person must do there, and every run
        WFE handed to them for it. The episode is the node's health entry (`since`) when the observation
        has one, else the first hand-off's time."""
        episode = self.login_episode(doc, node) or min(str(ho.get("at")) for _, _, ho in held)
        f0, run0, ho0 = min(held, key=lambda x: str(x[2].get("at")))
        lines = [f"**Observer: the agent's login is lost on {node}** — {len(held)} run(s) wait for it", "",
                 f"{ho0.get('to')}: {ho0.get('needs')}", "", "Held for it (handed over by WFE):"]
        for f, run, ho in sorted(held, key=lambda x: (x[0].workspace, x[0].ref)):
            parent = ((run.get("input") or {}).get("source") or {})
            once = "WFE does not continue it a second time" in str(ho.get("needs"))
            lines.append(f"- {f.workspace} {f.ref}" + (" — WFE continued it once after the login check passed and its session lost the login again: it stays with you" if once else "") + (f" (its parent {str(parent.get('delegation')).rsplit('/', 1)[0]} is woken: needs-person)" if parent.get("kind") == "delegation" else ""))
        lines.append("")
        lines.append("Nothing else is needed: WFE continues these runs once the node's login check passes. "
                     f"Without waiting for the check, run the recover command each run shows (`agdev core run show <run>`), e.g. `{ho0.get('then')}`." if ho0.get("then") else "WFE continues these runs once the node's login check passes.")
        record = ""
        for f, run, ho in held:
            ident = run.get("identity") or {}
            project = str(ident.get("project") or f.workspace)
            record = self.filer.file(signature=signature_for("end", end="auth"), case=f"login {f.uid} {ho.get('seq')}", workspace=f.workspace, ref=f.ref, project=project,
                                     node=node, cause=f"the agent's login was lost on {node}", told="\n".join(lines), incident=None,
                                     title=f"An agent's login is lost on an execution node ({node}); its runs stop until a person logs in") or record
        if record:
            lines.append(record)
        self.store.enqueue(kind="dm", text="\n".join(lines), marker=f"obs login {node} {episode}", incident=None, now=now)
        self.again(f"obs login {node} {episode}", wc.ts(episode), now, f"the agent's login is still lost on {node}; {len(held)} run(s) wait for it: "
                   + ", ".join(f"{f.workspace} {f.ref}" for f, _, _ in held) + f". {ho0.get('to')}: {ho0.get('needs')}")

    def again(self, marker: str, since: float | None, now: float, what: str) -> None:
        """failure_farming p3 step 6: a need that still stands is told again once a day, with how long it has stood."""
        if since is None or not self.told(marker):
            return
        days = int((now - since) // 86400)
        if days >= 1:
            self.store.enqueue(kind="dm", text=f"**Observer: still standing after {days} day(s)** — {what}", marker=f"{marker} again {days}", incident=None, now=now)

    def repeat_standing(self, findings: list[wc.Finding], now: float) -> None:
        """An `unowned-stop` the owners were told of and that still stands is told again once a day."""
        standing = {f.key for f in findings if f.condition == "unowned-stop"}
        for inc in self.store.open_incidents():
            if inc["condition"] != "unowned-stop" or inc["state"] != "escalated" or inc["escalated"] is None or inc["id"] not in standing:
                continue
            days = int((now - float(inc["escalated"])) // 86400)
            if days >= 1:
                self.tell_owners(inc["id"], f"**Observer: still standing after {days} day(s)** — unowned-stop, {inc['workspace']} {inc['ref']}: {inc['fact']}", f"again-{days}")

    @staticmethod
    def login_episode(doc: dict, node: str) -> str | None:
        """When the node's claude login was marked lost (its health entry's `since`), if it is lost now."""
        worker = next((w for w in doc.get("workers") or [] if w.get("id") == node), None) or {}
        lost = next((h for h in worker.get("health") or [] if h.get("agent") == "claude" and not h.get("ok")), None)
        return str(lost.get("since")) if lost else None

    def tell_worker_logins(self, doc: dict, told: set[str], now: float) -> None:
        """failure_farming p3 (family executor, `worker-login`): a node whose login is lost before any run was
        handed off for it (its own check failed) is told once per episode, with the same marker as the hand-off
        message, so the owners get one message for one loss; and once when it is back."""
        for w in doc.get("workers") or []:
            node = str(w.get("id"))
            for h in w.get("health") or []:
                if h.get("agent") != "claude":
                    continue
                if not h.get("ok") and node not in told:
                    queued = [q for q in w.get("waiting") or [] if "login is lost" in str(q.get("note"))]
                    lines = [f"**Observer: the agent's login is lost on {node}** ({w.get('label') or node})", "",
                             f"{h.get('reason')} (since {h.get('since')}, by {h.get('by')}).",
                             f"Log in to Claude Code on {node}: run `claude /login` there as the executor's user (or renew its expired credential).",
                             f"Its queued Claude work waits ({len(queued)} job(s) now); nothing else is needed: the node takes work again within one check (10 min) after the login."]
                    if not self.told(f"obs login {node} {h.get('since')}"):
                        # The same failure as a lost login at an attempt's end, found first by the node's own check.
                        lines.append(self.filer.file(signature=signature_for("end", end="auth"), case=f"login-check {node} {h.get('since')}", workspace=node, ref="login-check",
                                                     project="agdev", node=node, cause=f"the agent's login is lost on {node} ({h.get('reason')})", told="\n".join(lines), incident=None,
                                                     title=f"An agent's login is lost on an execution node ({node}); its work waits until a person logs in"))
                    self.store.enqueue(kind="dm", text="\n".join(lines), marker=f"obs login {node} {h.get('since')}", incident=None, now=now)
                    self.again(f"obs login {node} {h.get('since')}", wc.ts(h.get("since")), now, f"the agent's login is still lost on {node} ({h.get('reason')}).")
                elif h.get("ok") and str(h.get("reason", "")).startswith("the login check passed"):
                    self.store.enqueue(kind="dm", text=f"**Observer: the agent's login is back on {node}** — {h.get('reason')}. Its Claude work starts again; the runs WFE handed off for the lost login are continued.",
                                       marker=f"obs login-back {node} {h.get('since')}", incident=None, now=now)

    def _defer(self, f: wc.Finding) -> wc.Finding:
        """While the executor is down, what follows from it is one incident, not many."""
        if f.condition in ("lost-attempt", "unowned"):
            return wc.Finding(uid=f.uid, workspace=f.workspace, ref=f.ref, condition="executor-blocked", kind=f.kind, fact=f.fact, evidence=f.evidence)
        return f

    def flush(self, now: float) -> None:
        if self.poster is None:
            return
        try:
            done = self.poster.flush(max(now, self.clock()))  # what this look enqueued goes out in this look
            self.spent["posts"] += done.get("sent", 0)
        except Exception as error:  # noqa: BLE001 - delivery failure never stops observation
            self.log(f"posting failed: {error!r}")

    # ---- suspicions and incidents -----------------------------------------------------

    def suspect(self, f: wc.Finding, now: float) -> None:
        iid = f.key
        inc = self.store.incident(iid)
        if inc is not None:
            if inc["state"] == "closed":
                if inc["outcome"] in ("resumed", "false-alarm") and f.family in ("attempt", "wait", "observation"):
                    # The same episode stopped again after it proved alive: a new suspicion of it.
                    self.store.update(iid, state="open", outcome=None, outcome_at=None, outcome_evidence=None, first_suspected=now, detected=now,
                                      escalated=None, postponed=0, kind=f.kind, condition=f.condition, fact=f.fact, evidence=f.evidence, next_review=None)
                    self.store.event(iid, "reopened", {"condition": f.condition, "fact": f.fact})
                return
            if (inc["kind"], inc["condition"], inc["fact"]) != (f.kind, f.condition, f.fact):
                self.store.update(iid, kind=f.kind, condition=f.condition, fact=f.fact, evidence=f.evidence, affected=f.affected)
                self.store.event(iid, "redescribed", {"condition": f.condition, "kind": f.kind, "fact": f.fact})
            if f.recover and not inc["recover"]:
                # The same episode became recoverable (an uncertain attempt is now
                # a confirmed loss): the recovery path takes it, even after the owners were told.
                self.store.update(iid, recover=1, state="open" if inc["state"] == "escalated" else inc["state"])
                self.store.event(iid, "recoverable", {"condition": f.condition})
            self.progress(self.store.incident(iid), f, now)
            return
        first = self.store.suspect(iid, f.uid, f.family, f.episode, f.condition, now)
        began = min(first, f.since) if f.since else first
        if now - began < f.grace:
            return
        with self.store.tx():
            if self.store.incident(iid):
                return
            self.store.db.execute(
                "INSERT INTO incidents (id, uid, workspace, ref, family, episode, kind, condition, state, first_suspected, detected, updated, fact, evidence, affected, recover) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)",
                (iid, f.uid, f.workspace, f.ref, f.family, f.episode, f.kind, f.condition, began, now, now, f.fact,
                 json.dumps(f.evidence, ensure_ascii=False, default=str), json.dumps(f.affected), int(f.recover)))
            self.store.event(iid, "opened", {"condition": f.condition, "kind": f.kind, "fact": f.fact, "first_suspected": began})
        self.log(f"incident {iid} opened: {f.ref or f.uid} {f.condition} — {f.fact}")
        where = f"{f.workspace} {f.ref}" if f.ref else "the executor"
        self.note(iid, f"**{f.condition}** — {where} (`{f.uid}`)\n\n{f.fact}\n\nFirst suspected {_clock(began)}; opened {_clock(now)}."
                  + (f"\n\nAffected runs: {', '.join(f.affected)}" if f.affected else ""), "opened")
        self.progress(self.store.incident(iid), f, now)

    def progress(self, inc, f: wc.Finding, now: float) -> None:
        """What an open incident needs now: a judgment, the owners, or the recovery path."""
        iid = inc["id"]
        if inc["state"] not in ("open", "escalated"):
            return
        if f.family in ("delivery", "cleanup", "transfer"):
            return  # fixes/stall p2/p6, ch-0012 p4: the delivery, cleanup and transfer passes assign, escalate and verify their own
        age = now - float(inc["first_suspected"])
        if f.family == "attempt" and f.condition == "uncertain":
            if inc["escalated"]:
                return
            if age >= self.timing["judge_after"] and self.judge is not None and self.s.judge:
                self.request_judgment(inc, f, now)
            j = self.store.db.execute("SELECT * FROM judgments WHERE incident = ? AND finished IS NOT NULL AND invalidated = 0 ORDER BY id DESC LIMIT 1", (iid,)).fetchone()
            pending = self.store.db.execute("SELECT * FROM judgments WHERE incident = ? AND finished IS NULL AND invalidated = 0 ORDER BY id DESC LIMIT 1", (iid,)).fetchone()
            waiting_ok = j is not None and j["verdict"] == "waiting" and j["digest"] == digest(f.evidence)
            if waiting_ok and age < self.timing["postpone_max"]:
                return
            if pending is not None and now - float(pending["requested"]) < JUDGMENT_TIMEOUT * 2:
                return  # its verdict is due; a stall is not told before the judgment it waits for
            if age >= self.timing["escalate_uncertain"]:
                self.escalate(inc, f, now, judged=j)
            return
        if f.family in ("executor", "queue", "wait", "observation", "coordination"):
            grace = {"queue": self.timing["queue_stall"], "observation": 0.0, "coordination": self.timing.get("coordination_grace", 600.0) if f.condition == "uncertain" else 0.0}.get(f.family, 0.0)
            if age >= grace and not inc["escalated"]:
                self.escalate(inc, f, now)
            return
        if f.recover and self.recoverer is not None:
            return  # the recovery path takes it (wfrecover)
        if not inc["escalated"]:
            self.escalate(inc, f, now, why="the recovery role is not filled here (no [recovery] workflow)" if f.recover else
                          "the same interruption came back after recoveries; another would repeat it" if f.kind == "repeated" else
                          "nothing holds the run, so a recovery has nothing to lift; a person decides what is left" if f.condition == "unowned-stop" else
                          "a recovery run is not itself recovered")

    def escalate(self, inc, f: wc.Finding, now: float, judged=None, why: str | None = None) -> None:
        iid = inc["id"]
        where = f"{f.workspace} {f.ref}" if f.ref else "the executor"
        lines = [f"**Observer: {f.condition} — {where}** (incident `{iid}`)", "", f.fact,
                 f"First suspected {_clock(float(inc['first_suspected']))}."]
        if judged is not None:
            lines.append(f"Local judgment: {judged['verdict']} — {judged['evidence']}")
        if why:
            lines.append(f"Not sent to recovery: {why}.")
        if f.affected:
            lines.append(f"Affected runs: {', '.join(f.affected)}")
        lines.append(ACTIONS.get(f.condition, ACTIONS.get(f.family or "", "Look at the run: `agdev core run show <run> --workspace <ws>` and `agdev core exec status <run>`.")))
        if f.ref and (f.condition == "unowned-stop" or f.kind == "repeated") and not self.told(f"obs {iid} escalated"):
            run = next((r for r in self.last_doc.get("runs") or [] if r["identity"].get("uid") == f.uid), None) or {}
            project, workflow = str((run.get("identity") or {}).get("project") or f.workspace), f.ref.split("/")[0]
            sig = signature_for("unowned-stop", project=project, workflow=workflow) if f.condition == "unowned-stop" \
                else signature_for("repeated", cause=str(f.evidence.get("repeat_signature") or "?"), project=project, workflow=workflow)
            lines.append(self.filer.file(signature=sig, case=f"incident {iid}", workspace=f.workspace, ref=f.ref, project=project, node=(run.get("executor") or {}).get("node"),
                                         cause=f.fact[:400], told="\n".join(lines), incident=iid,
                                         title=(f"{project}/{workflow} stopped with nobody named to continue it" if f.condition == "unowned-stop"
                                                else f"{project}/{workflow} is held again for the same cause after recoveries ({f.evidence.get('repeat_signature')})")))
        self.tell_owners(iid, "\n".join(lines), "escalated")
        self.note(iid, f"Told the realm's owners ({f.condition}).", "escalated-note")
        self.store.update(iid, escalated=now, state="escalated")
        self.store.event(iid, "escalated", {"condition": f.condition, "judged": dict(judged) if judged is not None else None, "why": why})
        self.log(f"incident {iid} escalated to the owners: {f.condition}")

    # ---- judgments ----------------------------------------------------------------------

    def request_judgment(self, inc, f: wc.Finding, now: float) -> None:
        iid = inc["id"]
        d = digest(f.evidence)
        last = self.store.latest_judgment(iid)
        if last is not None and last["digest"] == d and not last["invalidated"]:
            if last["finished"] is None:
                return  # pending on the same evidence
            if last["verdict"] == "waiting":
                nxt = inc["next_review"]
                if nxt is None or now < float(nxt):
                    return
            elif last["verdict"] in ("stalled", "unclear"):
                return  # already said; escalation follows its bound
        if last is not None and last["finished"] is None and last["digest"] != d:
            self.store.db.execute("UPDATE judgments SET invalidated = 1 WHERE id = ?", (last["id"],))
            self.store.event(iid, "judgment-invalidated", {"judgment": last["id"], "why": "the evidence moved before a verdict"})
        cur = self.store.db.execute("INSERT INTO judgments (incident, digest, requested) VALUES (?, ?, ?)", (iid, d, now))
        seconds = {"since_first_suspicion": now - float(inc["first_suspected"])}
        self.judge.submit(int(cur.lastrowid), iid, f.fact, f.evidence, seconds)
        self.spent["judgments"] += 1
        self.store.event(iid, "judgment-requested", {"judgment": cur.lastrowid, "digest": d})

    def collect_judgments(self, now: float) -> None:
        if self.judge is None:
            return
        for job_id, result in self.judge.results():
            row = self.store.db.execute("SELECT * FROM judgments WHERE id = ?", (job_id,)).fetchone()
            if row is None:
                continue
            inc = self.store.incident(row["incident"])
            f = self.last_findings.get(inc["uid"]) if inc else None
            stale = f is None or f.key != row["incident"] or digest(f.evidence) != row["digest"]
            self.store.db.execute("UPDATE judgments SET finished = ?, verdict = ?, evidence = ?, workspace = ?, invalidated = ? WHERE id = ?",
                                  (now, result.get("verdict"), result.get("evidence"), result.get("workspace"), int(stale), job_id))
            self.store.event(row["incident"], "judged", {"judgment": job_id, "verdict": result.get("verdict"), "evidence": result.get("evidence"), "invalidated": stale})
            if inc is None or stale:
                continue
            if result.get("verdict") == "waiting":
                n = int(inc["postponed"]) + 1
                wait = min(self.timing["review_wait"] * (2 ** (n - 1)), self.timing["review_wait_max"])
                self.store.update(inc["id"], postponed=n, next_review=now + wait)
            self.note(inc["id"], f"Judged **{result.get('verdict')}** on the evidence of {_clock(now)}: {result.get('evidence')}", f"judged-{job_id}")

    # ---- verification ---------------------------------------------------------------------

    def verify(self, inc, by_uid: dict[str, wc.Finding], executor: wc.Finding | None, doc: dict, now: float) -> None:
        iid = inc["id"]
        if inc["family"] in ("policy", "delivery", "cleanup", "transfer"):
            return  # verified from its own records by wfpolicy / wfdelivery / wfcleanup / wftransfer, never by run status
        if inc["family"] == "executor":
            if executor is None and doc.get("executor", {}).get("state") == "available":
                self.close(inc, "resumed", {"executor": doc.get("executor")}, now)
            return
        if inc["uid"] == "coordination":
            # improve_wfrun p4: the path's own incident closes once a turn decided again or nothing awaits.
            c = doc.get("coordination") or {}
            last = c.get("lastTurn") or {}
            if not c.get("stalled") and (not c.get("awaiting") or (last.get("decisions") or 0) > 0 or c.get("turn")):
                self.close(inc, "resumed", {"coordination": c, "why": "a coordination turn decided again or nothing awaits a decision"}, now)
            return
        f = by_uid.get(inc["uid"])
        if f is None and ":" in inc["uid"]:
            # Opened while the record was unreadable (no uid yet): the same run by its place.
            f = next((x for x in by_uid.values() if x.workspace == inc["workspace"] and x.ref == inc["ref"]), None)
        if f is None:
            # fixes/longtask_board p3: a run WFE names deleted was finished; its incident ends.
            gone = next((r for r in doc.get("runs") or [] if (r.get("source") or {}).get("state") == "deleted"
                         and r["identity"]["workspace"] == inc["workspace"] and f"{r['identity']['workflow']}/{r['identity']['run']}" == inc["ref"]), None)
            if gone is not None:
                self.close(inc, "deleted", {"why": (gone.get("source") or {}).get("problem"), "situation": gone.get("situation")}, now)
            return  # not observed: nothing is concluded from absence
        if f.key == iid:
            return  # still the same episode
        run = next((r for r in doc.get("runs") or [] if r["identity"].get("uid") == f.uid), None)
        if f.condition in ("unobservable", "executor-blocked") or run is None:
            return
        if f.kind == "handed-off" and inc["family"] == "attempt":
            # failure_farming p2: the owners were told in the hand-off's words (relay_handoffs); no
            # further recovery is assigned for this episode.
            if self.recoverer is not None:
                self.recoverer._close_assignments(self, inc, now, "handed-off")
            self.close(inc, "handed-off", {"seq": run.get("seq"), "situation": run.get("situation"), "condition": f.condition, "why": f.fact}, now=now, quiet=True)
            return
        if self.recoverer is not None:
            outcome = self.recoverer.verify(self, inc, f, run, now)
            if outcome:
                self.close(inc, *outcome, now=now)
                return
            if outcome is False:
                return  # the recovery path is still verifying
        self.close(inc, *settled_outcome(inc, f, run), now=now)

    def close(self, inc, outcome: str, evidence: dict, now: float, quiet: bool = False) -> None:
        iid = inc["id"]
        self.store.update(iid, state="closed", outcome=outcome, outcome_at=now, outcome_evidence=evidence)
        # fixes/longtask_board p2: an assignment is open only while its incident is.
        self.store.db.execute("UPDATE assignments SET closed = ?, outcome = ? WHERE incident = ? AND closed IS NULL", (now, outcome, iid))
        self.store.event(iid, "closed", {"outcome": outcome, "evidence": evidence})
        self.note(iid, f"Closed: **{outcome}** ({_clock(now)}). {evidence.get('why', '')}".strip(), f"closed-{int(now)}")
        if inc["escalated"] and not quiet:
            self.tell_owners(iid, f"Observer: incident `{iid}` ({inc['condition']}, {inc['workspace']} {inc['ref']}) closed — {outcome}. {evidence.get('why', '')}".strip(), f"closed-{int(now)}")
        self.log(f"incident {iid} closed: {outcome}")

    # ---- health ---------------------------------------------------------------------------

    def health(self, now: float) -> dict[str, Any]:
        open_ = self.store.open_incidents()
        by_state: dict[str, int] = {}
        for i in open_:
            by_state[i["state"]] = by_state.get(i["state"], 0) + 1
        pending = self.store.pending_judgments()
        oldest_pending = min((float(p["requested"]) for p in pending), default=None)
        running = self.judge.running if self.judge is not None else None
        # a request for an incident that is no longer open can never be taken up: it is not backlog
        marks = ",".join("?" * len(OPEN_STATES))
        owed = self.store.db.execute(
            f"SELECT count(*), min(a.journaled) FROM assignments a JOIN incidents i ON i.id = a.incident "
            f"WHERE a.closed IS NULL AND a.acknowledged IS NULL AND i.state IN ({marks})", OPEN_STATES).fetchone()
        conditions: dict[str, int] = {}
        for f in self.last_findings.values():
            conditions[f.condition] = conditions.get(f.condition, 0) + 1
        return {
            "schema": HEALTH_SCHEMA, "written_at": now, "pid": os.getpid(), "enabled": self.s.enabled, "interval_seconds": self.s.interval,
            "cycle": dict(self.cycle), "source": dict(self.source), "latest_failure": self.latest_failure,
            "runs": {"observed": len(self.last_findings), "conditions": conditions},
            "incidents": {"open": len(open_), "by_state": by_state, "oldest_open_seconds": (now - min(float(i["detected"]) for i in open_)) if open_ else None},
            "judgment": {"pending": len(pending), "oldest_pending_seconds": (now - oldest_pending) if oldest_pending else None,
                         "running": running, "timeout_seconds": JUDGMENT_TIMEOUT},
            "recovery": {"enabled": self.recoverer is not None, "unacknowledged": owed[0], "oldest_unacknowledged_seconds": (now - float(owed[1])) if owed[1] else None},
            "outbox": outbox_summary(self.store), "spent": dict(self.spent), "timing": self.timing,
            "policy": {"enabled": self.policy is not None, "last": self.policy.coverage if self.policy is not None else None},
            "delivery": {"enabled": self.delivery is not None, "assign": bool(self.delivery.switch().get("assign")) if self.delivery is not None else False, "last": self.delivery.last if self.delivery is not None else None},
            "cleanup": {"enabled": self.cleanup is not None, "assign": bool(self.cleanup.switch().get("assign")) if self.cleanup is not None else False, "last": self.cleanup.last if self.cleanup is not None else None},
            "transfer": {"enabled": self.transfer is not None, "assign": bool(self.transfer.switch().get("assign")) if self.transfer is not None else False, "last": self.transfer.last if self.transfer is not None else None},
        }

    def write_status(self, now: float) -> None:
        """`agag.status.v1` for nodeutils (agent liveness in nctl): the last look
        whose observation came back stands for a poll that returned."""
        path = os.environ.get("AGAG_STATUS_PATH")
        if not path or self.source.get("state") != "live" or not self.source.get("last_ok_at"):
            return
        import datetime

        doc = {"schema": "agag.status.v1", "queue_id": None, "last_error": self.source.get("reason"),
               "last_poll_ok": datetime.datetime.fromtimestamp(float(self.source["last_ok_at"]), datetime.timezone.utc).isoformat()}
        try:
            tmp = Path(path).with_suffix(".tmp")
            tmp.write_text(json.dumps(doc, sort_keys=True))
            os.replace(tmp, path)
        except OSError as error:
            self.log(f"status not written: {error!r}")

    def write_health(self, now: float) -> None:
        if not self.cycle["in_progress"]:
            self.write_status(now)
        if self.health_path is None:
            return
        try:
            tmp = self.health_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.health(now), indent=1, sort_keys=True, default=str))
            os.replace(tmp, self.health_path)
        except Exception as error:  # noqa: BLE001 - the watchdog will say the record is stale
            self.log(f"health record not written: {error!r}")

    def serve(self, stop: threading.Event | None = None) -> None:
        stop = stop or threading.Event()
        self.log(f"workflow monitor: a look every {self.s.interval:.0f} s")
        while not stop.is_set():
            if self.s.enabled:
                self.look()
            else:
                self.write_health(self.clock())
            stop.wait(self.s.interval)


ACTIONS = {
    "executor": "The executor runs as launchd `com.agdev.agautolab-wfexec`; its log is `agautolab/.local/out/wfexec.log`. Restarting it ends lost attempts as `unknown` (they are then recovered as interruptions).",
    "queue": "The executor reports but cannot start this job: `agdev core exec status <run> --workspace <ws>` shows the job and its note (why). A blocked job is tried again every minute and starts by itself once the cause is repaired; a context source that cannot be read is repaired where it lives (the project's `main` for project.yaml and guides, `agdev core context` for local blocks).",
    "wait": "The run waits on an external result past the deadline it declared: look at the awaited result, then answer, resume or cancel the run.",
    "observation": "The run's record cannot be read: `agdev core runs index --workspace <ws>` and `agdev core run check <run>`.",
    "attempt": "`agdev core exec status <run> --workspace <ws>` shows the attempt, its process and its log; a stop request is `agdev core run stop <run> --by <name>`.",
    "unowned-stop": "The run's record and history: `agdev core run show <run> --workspace <ws> --history`. Nothing will move it until someone adjusts, resumes or cancels it.",
    "coordination": "Execution coordination is the coordination role's (`agdev core coordinate view`, `agdev core coordinate decisions`); `agdev core coordinate wake` opens a turn now, `agdev core coordinate start <run> --by <name> --reason …` admits a job by hand, and the coordination runs' records are in the project that fills the role (the area's roles.json).",
}


def settled_outcome(inc, f: wc.Finding, run: dict) -> tuple[str, dict]:
    """How an incident ended when nobody of ours acted on it."""
    ev = {"seq": run.get("seq"), "situation": run.get("situation"), "condition": f.condition}
    if inc["family"] == "observation":
        return "resumed", {**ev, "why": f"the run's record is readable again ({f.condition})"}
    if f.condition == "terminal" and f.kind == "deleted":
        return "deleted", {**ev, "why": f.fact}
    if f.condition == "terminal":
        return ("cancelled" if run.get("cancelled") else "completed"), {**ev, "why": f"the run is {f.kind}"}
    if f.condition == "respected-hold":
        return "held", {**ev, "why": f"a person holds it: {f.fact}"}
    if inc["family"] == "attempt" and run.get("recoveries"):
        return "manual", {**ev, "why": "the run was continued by a recovery outside this incident"}
    if inc["family"] == "attempt" and inc["condition"] in ("interrupted", "lost-attempt"):
        return "manual", {**ev, "why": f"the hold was lifted by someone else; the run is {f.condition}"}
    if f.condition in ("working", "queued", "awaiting-person", "awaiting-external"):
        return ("resumed" if inc["escalated"] else "false-alarm"), {**ev, "why": f"the run is {f.condition}: {f.fact}"}
    return "resumed", {**ev, "why": f"the run is {f.condition}"}


def _clock(t: float) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t))


# ---- the process ----------------------------------------------------------------------------

def main(argv: list[str] | None = None) -> int:
    import argparse

    from .spec import SPEC

    parser = argparse.ArgumentParser(description="Observer over workflow runs (observer p3)")
    parser.add_argument("--settings", type=Path, default=SPEC.local / "workflow.toml")
    parser.add_argument("--once", action="store_true", help="one look, then exit")
    parser.add_argument("--state", type=Path, default=SPEC.local, help="where the store and the health record are (trials: a scratch directory)")
    args = parser.parse_args(argv)
    settings = Settings.load(args.settings)
    # controllable_run p3 ex1: agreed automations live beside the settings, in a file the installer does not render.
    settings.recovery.setdefault("automation_file", str(args.settings.parent / "automation.toml"))

    def log(message: str) -> None:
        print(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {message}", flush=True)

    store = Store(args.state / "workflow" / "observer.sqlite")
    from .alerting import tool

    poster = Poster(store, alerts=tool, log=log, local_channel=settings.channel, wfe=settings.wfe)
    log(f"owner notices: {'the alert sender' if tool() is not None else 'NO ROUTE (no alert sender configured)'}; incident notes: kept in the store")
    judge = None
    if settings.judge:
        from .wftriage import judge as triage

        judge = Judge(lambda incident, fact, evidence, seconds: triage(SPEC, incident, fact, evidence, seconds), log=log)
    recoverer = make_recoverer(settings.recovery, log)
    monitor = WorkflowMonitor(settings, store, poster, judge=judge, recoverer=recoverer, health_path=args.state / HEALTH_FILE, log=log)
    if args.once:
        print(json.dumps(monitor.look(), indent=1, default=str))
        return 0
    stop = threading.Event()
    import signal

    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    monitor.serve(stop)
    return 0


if __name__ == "__main__":
    sys.exit(main())
