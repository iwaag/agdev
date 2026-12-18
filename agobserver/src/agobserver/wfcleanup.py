"""Process cleanup incidents: a managed process whose cleanup was missed (fixes/stall p6, `docs/workflow.md`
*Cleanup incidents*).

A pass beside the run classification, like the delivery pass (`wfdelivery`). It reads the worker-level projection of
managed processes (`managedProcesses.workers[]`, core `docs/observation.md` *Managed process cleanup*) and keys its
episodes by worker, handle and immutable launch identity: a new revision of the same launch is the same episode, a
handle reused after pruning is another one. The worker owns normal cleanup; Observer only notices what it missed.

| Evidence | Verdict |
| --- | --- |
| a live attempt process, a durable job (between attempts or held), a reservation, no stop due | `respected` (its lifetime) |
| a stop due (requested, stopping, deadline) within the worker's own window (grace, two scans, a report) | `allowed` |
| still due after that window, confirmed by a later distinct successful scan | `stop-overdue` |
| ended with cleanup failed or uncertain, the owned processes listed in a fresh scan | `cleanup-failed` (at once) |
| identity unproven, a stale or unavailable host, an unreadable record, a worker that cannot report | `evidence-missing`: withheld; the owners are told once if it persists |
| ended with cleanup verified, whatever the work's outcome | `settled` (no assignment; result delivery is its own owner's) |

Assignments (`[cleanup] assign`, or `cleanup.toml` beside the settings; off by default) go through the recovery
path with one guarded operation (`agdev core process repair`). Verification needs a later successful inspection of
the same launch: the worker's matching repair receipt with verified cleanup is `restored`; a verified cleanup
without our receipt (its own reconciliation, a reboot, an independent exit) is `settled-independently`; a submitted
request, an absent row, a repeated cached report or a finished recovery run closes nothing.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable

from . import wfclassify as wc

FAMILY = "cleanup"
EVIDENCE_GRACE = 900.0  # an obligation whose evidence stays unusable this long is told to the owners (once)

DDL = """
CREATE TABLE IF NOT EXISTS cleanup_episodes (key TEXT PRIMARY KEY, incident TEXT NOT NULL, worker TEXT NOT NULL, handle TEXT NOT NULL, launch TEXT NOT NULL,
  first_due REAL, first_gen INTEGER, confirm_gen INTEGER, verdict TEXT NOT NULL, condition TEXT, revision INTEGER, first_seen REAL NOT NULL, last_seen REAL NOT NULL);
"""


def stop_window(pw: dict, x: dict) -> float:
    """The worker's own time to carry out a due stop: the instance's grace, two scans and a report."""
    i = pw.get("inspection") or {}
    return float((x.get("lifetime") or {}).get("graceSeconds") or 10.0) + 2 * float(i.get("everyMs") or 10000) / 1000 + float(i.get("reportMs") or 15000) / 1000


def judge(pw: dict, x: dict, now: float) -> dict:
    """One instance: {verdict, condition, why, since, recover, due}. Pure; never from CPU, a parent pid or absence."""
    ev = pw.get("evidence")
    state = x.get("state")
    cl = (x.get("cleanupNow") or {}).get("state")
    obligation = (state == "ended" and cl != "verified") or (state not in ("ended", "unreadable") and x.get("stop")) or state == "unreadable"
    if not obligation:
        if state == "ended":
            return {"verdict": "settled", "why": f"ended ({(x.get('work') or {}).get('state')}); cleanup verified"}
        return {"verdict": "respected", "why": f"{state} ({x.get('scope')}): no stop is due; its lifetime is respected"}
    if ev != "ok":
        return {"verdict": "evidence-missing", "condition": "evidence-missing", "why": f"evidence {ev}: {pw.get('why')}", "since": None, "grace": EVIDENCE_GRACE, "recover": False}
    if state == "unreadable":
        return {"verdict": "evidence-missing", "condition": "evidence-missing", "why": f"the record cannot be read on {x.get('worker')} ({x.get('problem')})", "since": None, "grace": EVIDENCE_GRACE, "recover": False}
    owned = bool((x.get("owner") or {}).get("workspace") and (x.get("owner") or {}).get("run"))
    if state == "ended":
        s = (x.get("ownership") or {}).get("survivors")
        if s is None:
            return {"verdict": "evidence-missing", "condition": "evidence-missing", "why": f"ended with cleanup {cl}; the owned processes could not be listed: ownership unproven", "since": wc.ts(x["lifetime"].get("ended")), "grace": EVIDENCE_GRACE, "recover": False}
        rp = x.get("repair") or {}
        return {"verdict": "incident", "condition": "cleanup-failed", "why": f"{x.get('handle')} ended ({(x.get('work') or {}).get('state')}) with cleanup {cl}: {(x.get('cleanupNow') or {}).get('detail')}; {s} owned process(es) left"
                + (f"; repair {rp.get('receipt')} {rp.get('state')} ({rp.get('action')} → {rp.get('result')})" if rp else ""),
                "since": wc.ts((x.get("lifetime") or {}).get("ended")), "grace": 0.0, "recover": owned, "survivors": s}
    stop = x.get("stop") or {}
    at = wc.ts(stop.get("at"))
    window = stop_window(pw, x)
    if at is None:
        return {"verdict": "evidence-missing", "condition": "evidence-missing", "why": "a stop is due without a time", "since": None, "grace": EVIDENCE_GRACE, "recover": False}
    due = at + window
    scan = wc.ts((pw.get("inspection") or {}).get("at")) or 0.0
    if now < due or scan <= due:
        return {"verdict": "allowed", "why": f"a stop is due since {stop.get('at')} ({stop.get('kind')}: {stop.get('reason')}); the worker has until {window:.0f} s after it", "due": due}
    return {"verdict": "incident", "condition": "stop-overdue", "why": f"{x.get('handle')} is still {state} ({x.get('scope')}) although a stop is due since {stop.get('at')} ({stop.get('kind')}: {stop.get('reason')}); supervisor {(x.get('ownership') or {}).get('supervisor')}, workload {(x.get('ownership') or {}).get('workload')}",
            "since": at, "grace": 0.0, "recover": owned, "due": due, "needs_confirm": True}


class CleanupWatch:
    def __init__(self, cfg: dict[str, Any], settings_path: Path | None = None, log: Callable[[str], None] = print):
        self.cfg = {"enabled": True, "assign": False, **(cfg or {})}
        self.settings_path = settings_path
        self.log = log
        self.last: dict[str, Any] = {}
        self.findings: dict[str, wc.Finding] = {}
        self.kept: set[str] = set()

    def switch(self) -> dict[str, Any]:
        """`[cleanup]` with `cleanup.toml` beside the settings over it (kept across activations): `assign = false`
        pauses the assignments; `workers = [...]` limits them to validated workers; detection, receipts and
        verification go on."""
        out = dict(self.cfg)
        if self.settings_path is not None:
            p = self.settings_path.parent / "cleanup.toml"
            if p.exists():
                try:
                    import tomllib
                    out.update(tomllib.loads(p.read_text()))
                except (OSError, ValueError) as e:
                    self.log(f"cleanup: {p} not read ({e}); assignments paused")
                    out["assign"] = False
        return out

    # ---- detection ----

    @staticmethod
    def workers(doc: dict) -> list[dict]:
        return list(((doc.get("managedProcesses") or {}).get("workers")) or [])

    def detect(self, m, doc: dict, now: float) -> list[wc.Finding]:
        db = m.store.db
        db.executescript(DDL)
        found: list[wc.Finding] = []
        counts: dict[str, int] = {}
        keep: set[str] = set()
        seen: set[str] = set()
        if "managedProcesses" not in doc:
            # An observation without the projection (an older WFE): nothing is concluded, every suspicion stays.
            self.kept = {r[0] for r in db.execute("SELECT key FROM suspects WHERE family = ?", (FAMILY,)).fetchall()}
            self.last = {"verdicts": {}, "incidents": 0, "note": "the observation has no managedProcesses"}
            return []
        for pw in self.workers(doc):
            for x in pw.get("instances") or []:
                c = judge(pw, x, now)
                counts[c["verdict"]] = counts.get(c["verdict"], 0) + 1
                key = f"{pw.get('worker')}|{x.get('handle')}|{x.get('launch') or '?'}"
                seen.add(key)
                row = db.execute("SELECT * FROM cleanup_episodes WHERE key = ?", (key,)).fetchone()
                uid, ws, ref = self.identity(x)
                episode = key
                iid = wc.incident_id(uid, FAMILY, episode)
                if c["verdict"] in ("settled", "respected", "allowed"):
                    if row is not None:
                        db.execute("UPDATE cleanup_episodes SET verdict = ?, last_seen = ?, revision = ?, first_gen = CASE WHEN ? = 'allowed' THEN first_gen ELSE NULL END WHERE key = ?",
                                   (c["verdict"], now, x.get("revision"), c["verdict"], key))
                    continue
                gen = (pw.get("inspection") or {}).get("generation")
                if row is None:
                    db.execute("INSERT INTO cleanup_episodes (key, incident, worker, handle, launch, first_due, first_gen, confirm_gen, verdict, condition, revision, first_seen, last_seen) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                               (key, iid, pw.get("worker"), x.get("handle"), x.get("launch") or "?", c.get("since"), gen if c["verdict"] == "incident" else None, None, c["verdict"], c.get("condition"), x.get("revision"), now, now))
                    m.store.event(None, "cleanup-finding", {"key": key, "verdict": c["verdict"], "condition": c.get("condition"), "why": c["why"][:300]})
                    row = db.execute("SELECT * FROM cleanup_episodes WHERE key = ?", (key,)).fetchone()
                else:
                    if row["verdict"] != c["verdict"]:
                        m.store.event(None, "cleanup-reclassified", {"key": key, "from": row["verdict"], "to": c["verdict"], "why": c["why"][:300]})
                    first_gen = row["first_gen"] if row["first_gen"] is not None else (gen if c["verdict"] == "incident" else None)
                    confirm = row["confirm_gen"] or (gen if c["verdict"] == "incident" and first_gen is not None and gen is not None and gen > first_gen else None)
                    first_due = row["first_due"] if row["first_due"] is not None else c.get("since")
                    db.execute("UPDATE cleanup_episodes SET verdict = ?, condition = ?, revision = ?, last_seen = ?, first_gen = ?, confirm_gen = ?, first_due = ? WHERE key = ?",
                               (c["verdict"], c.get("condition"), x.get("revision"), now, first_gen, confirm, first_due, key))
                    row = db.execute("SELECT * FROM cleanup_episodes WHERE key = ?", (key,)).fetchone()
                if c["verdict"] == "evidence-missing":
                    open_inc = m.store.incident(iid)
                    if open_inc is not None and open_inc["state"] != "closed":
                        keep.add(iid)  # an open incident keeps its condition: missing evidence only holds its verification
                        continue
                if c["verdict"] == "incident" and c.get("needs_confirm") and not row["confirm_gen"]:
                    keep.add(iid)  # one scan, however often it is read, confirms nothing: wait for a later one
                    counts["unconfirmed"] = counts.get("unconfirmed", 0) + 1
                    continue
                since = row["first_due"] if row["first_due"] is not None else c.get("since")
                f = wc.Finding(uid=uid, workspace=ws, ref=ref, condition=c["condition"], family=FAMILY, episode=episode, kind=c["condition"],
                               fact=f"managed process {pw.get('worker')}/{x.get('handle')}: {c['why']}", since=since, grace=float(c.get("grace") or 0),
                               recover=bool(c.get("recover")),
                               evidence={"worker": pw.get("worker"), "handle": x.get("handle"), "launch": x.get("launch"), "revision": x.get("revision"), "scope": x.get("scope"),
                                         "state": x.get("state"), "owner": x.get("owner"), "runUid": x.get("runUid"), "stop": x.get("stop"), "ownership": x.get("ownership"),
                                         "work": x.get("work"), "cleanup": x.get("cleanup"), "cleanupNow": x.get("cleanupNow"), "repair": x.get("repair"),
                                         "inspection": pw.get("inspection"), "evidence": pw.get("evidence"), "workspace": ws, "ref": ref})
                found.append(f)
        # Episodes not seen in this look (a host gone quiet, an instance missing from a report): nothing is concluded.
        for r in db.execute("SELECT incident, key FROM cleanup_episodes WHERE verdict IN ('incident', 'evidence-missing')").fetchall():
            if r["key"] not in seen:
                keep.add(r["incident"])
        self.last = {"verdicts": counts, "incidents": len(found)}
        self.findings = {f.key: f for f in found if f.key}
        self.kept = keep
        return found

    @staticmethod
    def identity(x: dict) -> tuple[str, str, str]:
        ow = x.get("owner") or {}
        ref = f"{ow.get('workflow')}/{ow.get('run')}" if ow.get("workflow") and ow.get("run") else ""
        uid = x.get("runUid") or (f"{ow.get('workspace')}/{ref}" if ref else f"managed:{x.get('worker')}/{x.get('handle')}")
        return uid, str(ow.get("workspace") or ""), ref

    # ---- the episode now ----

    def now_of(self, inc, doc: dict) -> tuple[dict | None, dict | None]:
        ev = json.loads(inc["evidence"] or "{}")
        for pw in self.workers(doc):
            if pw.get("worker") != ev.get("worker"):
                continue
            x = next((i for i in pw.get("instances") or [] if i.get("handle") == ev.get("handle")), None)
            return pw, x
        return None, None

    # ---- assignment, verification, escalation ----

    def step(self, m, doc: dict, executor: Any, now: float) -> None:
        sw = self.switch()
        if "managedProcesses" not in doc:
            return
        for inc in m.store.open_incidents():
            if inc["family"] != FAMILY:
                continue
            try:
                self.follow(m, inc, doc, executor, now, sw)
            except Exception as error:  # noqa: BLE001 - one incident never stops the others
                self.log(f"cleanup incident {inc['id']}: {error!r}")

    def follow(self, m, inc, doc: dict, executor: Any, now: float, sw: dict) -> None:
        outcome = self.verify(m, inc, doc, now)
        if outcome:
            m.close(inc, *outcome, now=now)
            return
        inc = m.store.incident(inc["id"])
        f = self.findings.get(inc["id"])
        if inc["state"] == "escalated":
            return
        pw, x = self.now_of(inc, doc)
        rows = m.store.assignments(inc["id"])
        a = rows[-1] if rows else None
        req = (x or {}).get("request") or {}
        mine = req if req.get("incident") == inc["id"] else None
        rp = (x or {}).get("repair") or {}
        if inc["condition"] == "evidence-missing" or not inc["recover"]:
            self.escalate(m, inc, now, "the evidence does not support an action (identity, authority, host or record): withheld")
            return
        if mine and mine.get("state") == "refused":
            if mine.get("code") in ("revision", "expired") and a is not None and a["closed"] is None:
                self.mark(m, inc, "request-stale", f"{mine.get('receipt')} was refused as stale ({mine.get('code')}); a fresh inspection may request it again")
            else:
                self.escalate(m, inc, now, f"the repair {mine.get('receipt')} was refused ({mine.get('code')})")
                return
        if rp.get("incident") == inc["id"] and rp.get("state") == "done" and rp.get("result") != "verified":
            self.escalate(m, inc, now, f"the repair {rp.get('receipt')} ran ({rp.get('action')} → {rp.get('result')}): {((rp.get('cleanup') or {}).get('detail'))}; it is not repeated automatically")
            return
        if a is not None and mine and a["state"] != "performed" and a["closed"] is None:
            m.store.db.execute("UPDATE assignments SET state = 'performed', actor = ? WHERE id = ?", (json.dumps({"repair": mine.get("receipt"), "state": mine.get("state")}), a["id"]))
            m.store.event(inc["id"], "performed", {"n": a["n"], "repair": mine.get("receipt"), "state": mine.get("state")})
            m.store.update(inc["id"], state="verifying")
            m.note(inc["id"], f"Cleanup repair `{mine.get('receipt')}` requested ({mine.get('state')}). Verified from a later inspection of the same launch.", f"requested-{a['n']}")
            return
        if a is not None and a["state"] == "performed":
            if m.recoverer is not None and now - float(a["acknowledged"] or a["journaled"]) > float(m.recoverer.cfg["verify_timeout"]):
                self.escalate(m, inc, now, f"requested ({json.loads(a['actor'] or '{}').get('repair')}), but no later inspection verified the cleanup within {m.recoverer.cfg['verify_timeout']:.0f} s")
            return
        if m.recoverer is None:
            self.escalate(m, inc, now, "the recovery role is not filled here (no [recovery] workflow)")
            return
        if not sw.get("assign"):
            return  # observation only (or paused): detection, receipts and verification go on
        if sw.get("workers") is not None and (pw or {}).get("worker") not in list(sw.get("workers") or []):
            return  # assignments are enabled per worker (`workers = [...]`): this one is not validated yet
        if executor is not None or f is None or pw is None or pw.get("evidence") != "ok":
            return  # a recovery run needs the executor; an action needs fresh, usable evidence
        if a is None:
            m.recoverer.assign(m, inc, f, 1, now)
            return
        if a["closed"] is not None:
            return
        m.recoverer.step_submitted(m, doc, inc, f, a, now)

    def verify(self, m, inc, doc: dict, now: float):
        """The outcome from a later successful inspection of the same launch, or None while it is not verified."""
        ev = json.loads(inc["evidence"] or "{}")
        pw, x = self.now_of(inc, doc)
        if pw is None or x is None:
            self.mark(m, inc, "verification-pending", "the instance is not in its worker's report now: absence verifies nothing")
            return None
        if pw.get("evidence") != "ok":
            self.mark(m, inc, "verification-pending", f"evidence {pw.get('evidence')}: {pw.get('why')}")
            return None
        if ev.get("launch") and x.get("launch") != ev.get("launch"):
            self.mark(m, inc, "verification-pending", f"{x.get('handle')} is another launch now ({x.get('launch')}); the incident's launch is not reported")
            return None
        gen = (pw.get("inspection") or {}).get("generation") or 0
        opened_gen = ((ev.get("inspection") or {}).get("generation")) or 0
        if gen <= opened_gen:
            return None  # the same scan the incident was opened on: it settles nothing
        rp = x.get("repair") or {}
        cl = (x.get("cleanupNow") or {}).get("state")
        base = {"worker": pw.get("worker"), "handle": x.get("handle"), "launch": x.get("launch"), "revision": x.get("revision"), "inspection": pw.get("inspection"),
                "work": x.get("work"), "cleanup": x.get("cleanup"), "cleanupNow": x.get("cleanupNow"), "repair": rp or None}
        if rp.get("incident") == inc["id"] and rp.get("state") == "done":
            if rp.get("result") == "verified" and cl == "verified" and gen > int(rp.get("generation") or 0):
                return "restored", {**base, "why": f"the worker recorded repair {rp.get('receipt')} ({rp.get('action')}) and verified the cleanup; inspection {gen} confirms it"}
            return None  # a failed or uncertain repair is escalated by follow, never closed
        ended_ok = x.get("state") == "ended" and cl == "verified"
        if ended_ok:
            det = (x.get("cleanupNow") or {}).get("detail") or ""
            return "settled-independently", {**base, "why": f"the cleanup was verified without a repair of ours ({det or 'the worker reconciled it'}); nothing is credited"}
        if inc["condition"] == "stop-overdue" and x.get("state") != "ended" and not x.get("stop"):
            return "settled-independently", {**base, "why": "no stop is due any more (the obligation was withdrawn); nothing is credited"}
        return None

    def mark(self, m, inc, kind: str, what: str) -> None:
        if not m.store.db.execute("SELECT 1 FROM events WHERE incident = ? AND kind = ? AND detail = ?", (inc["id"], f"cleanup-{kind}", json.dumps({"what": what}, ensure_ascii=False))).fetchone():
            m.store.event(inc["id"], f"cleanup-{kind}", {"what": what})

    def escalate(self, m, inc, now: float, why: str) -> None:
        """Once per incident: the owner run, the instance, the evidence time, the blocker, what was tried and the
        inspection command."""
        if inc["escalated"]:
            return
        ev = json.loads(inc["evidence"] or "{}")
        rows = m.store.assignments(inc["id"])
        tried = [f"assignment {a['n']} ({a['state']}{', ' + a['outcome'] if a['outcome'] else ''}{', repair ' + str(json.loads(a['actor']).get('repair', '')) if a['actor'] else ''})" for a in rows] or ["no recovery assignment"]
        owner = ev.get("owner") or {}
        lines = [f"**Observer: a managed process was not cleaned up — {ev.get('worker')}/{ev.get('handle')}** (incident `{inc['id']}`, {inc['condition']})", "",
                 inc["fact"], "",
                 f"Owner: {owner.get('workspace')} {owner.get('workflow')}/{owner.get('run')} node {owner.get('node')} (attempt {owner.get('attempt')}); launch `{ev.get('launch')}`, revision {ev.get('revision')}.",
                 f"Evidence: {ev.get('evidence')} at inspection {(ev.get('inspection') or {}).get('at')} (generation {(ev.get('inspection') or {}).get('generation')}).",
                 f"Already tried: {'; '.join(tried)}.", f"Not repaired further: {why}.",
                 f"Inspect: `agdev core process inspect {ev.get('worker')} {ev.get('handle')}`; on the worker: `agdev core process status {ev.get('handle')}`."]
        if not m.told(f"obs {inc['id']} escalated"):
            project = str(owner.get("workspace") or "?")
            lines.append(m.filer.file(signature=f"cleanup:{inc['condition']}:{ev.get('worker')}", case=f"incident {inc['id']}", workspace=inc["workspace"], ref=inc["ref"], project=project, node=ev.get("worker"),
                                      cause=inc["fact"][:400], told="\n".join(lines), incident=inc["id"], title=f"A managed process on {ev.get('worker')} was not cleaned up ({inc['condition']})"))
        m.tell_owners(inc["id"], "\n".join(x for x in lines if x), "escalated")
        m.store.update(inc["id"], escalated=now, state="escalated")
        m.store.event(inc["id"], "escalated", {"condition": inc["condition"], "why": why})
        self.log(f"cleanup incident {inc['id']} escalated to the owners: {why}")
