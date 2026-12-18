"""Worker-transfer incidents: a move of a run's work to another worker that stopped (agdev ch-0012 p4,
`docs/workflow.md` *Worker-transfer incidents*).

A pass beside the run classification (`wfclassify`), like the delivery pass (`wfdelivery`): it reads the observation's
`runs[].transfers` (core `docs/observation.md` *Worker transfers*) — the record's obligation joined with the
executor's index, checkpoint, decisions, jobs, attempts and workers — and compares the obligation with those
independent observations. It never asks the scheduler whether something is needed (`store.awaitingDecision` is
evidence only). Early returns of the run classification (a queued job, an open attempt, a hold) cannot hide a
transfer: every open transfer is judged here.

| Phase | Expected | Missing effect (finding) | Owner, permitted operation |
| --- | --- | --- | --- |
| yielding, launched | the owning attempt ends / starts the node | — (ordinary process, tool and stall checks own the attempt) | the attempt |
| uncertain | an authorized resolution | `resolution-owed` when no hold carries it (a hold is ordinary recovery's) | owner / recovery, told to the owners |
| yielded | the source checkpoint published, then `transfer.publish` | `checkpoint-missing`, `publication-pending`, `publication-failed` (the run's publication incident owns it when open), `copy-unverified`, `publish-not-recorded` | WFE: `resubmit-checkpoint`, `record-publication`; the source worker; the owner (`--proceed`) |
| published, coordination | a decision, or a valid deferral until due | `need-missing` (the index cannot show it), `decision-overdue` | WFE: `restore-need`; coordination (told to the owners) |
| published, no coordination | WFE's automatic assignment | `assignment-missing`, `constraint-conflict` | WFE: `derive-assignment`; the owner |
| refused | an authorized resolution | `resolution-owed` | owner / recovery, told to the owners |
| assigned | one eligible continuation, admitted, claimed, begun | `continuation-missing`, `unclaimed`, `claim-without-begin` | WFE: `derive-continuation`; the executor / the worker (told) |
| taken-up, withdrawn, superseded, cancelled | — | the obligation is retired (verification closes its incident by how it ended) | — |

Quiet (no finding): a person's stop or hand-off, a stop pending, a deferral not due, an indefinite deferral, an
unavailable or non-transfer-capable worker (a legitimate outage: the clock restarts when it is eligible again), a job
awaiting admission or deferred (coordination's own findings own those), an open attempt, and everything a run finding of
a covering family already owns (linked, never a second incident). Unreadable or contradictory evidence keeps the
suspicions it had and concludes nothing.

Clocks count only eligible time: the phase entry (the record's own history entry), the due trigger of a deferral
(`until`, or the first event it named), and renewed eligibility of a worker, whichever is latest; total phase age is
kept beside it. Without a placeable phase entry the first observation here stands in (`first-observed`).

An episode is `<transfer uid>|<effect>|g<generation>`: stable across polls, notes, retries and restarts; a retarget is a
new transfer uid and so a new episode. Assignments (`[transfer] assign`, `transfer.toml` beside the settings) are
switched apart from detection and default to off.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable

from . import wfclassify as wc

FAMILY = "transfer"
#: Run findings that already own a run's continuation, publication or admission: a transfer finding links to them.
COVERING = ("attempt", "queue", "executor", "continuation", "publication", "coordination")
#: Effects the transfer repair may restore (core `agdev core run transfer-repair`); the others are told to the owners.
REPAIRABLE = {"checkpoint-missing": "resubmit-checkpoint", "publication-pending": "resubmit-checkpoint", "publication-failed": "resubmit-checkpoint",
              "publish-not-recorded": "record-publication", "need-missing": "restore-need", "assignment-missing": "derive-assignment",
              "continuation-missing": "derive-continuation"}
CLOSED = ("taken-up", "withdrawn", "superseded", "cancelled")

DDL = """
CREATE TABLE IF NOT EXISTS transfer_clocks (key TEXT PRIMARY KEY, first_seen REAL NOT NULL, blocked_since REAL, eligible_since REAL, updated REAL NOT NULL);
CREATE TABLE IF NOT EXISTS transfer_findings (key TEXT PRIMARY KEY, run TEXT NOT NULL, transfer TEXT NOT NULL, phase TEXT NOT NULL, verdict TEXT NOT NULL,
  effect TEXT, why TEXT NOT NULL, link TEXT, clock TEXT, first_seen REAL NOT NULL, last_seen REAL NOT NULL);
CREATE TABLE IF NOT EXISTS transfer_followups (incident TEXT PRIMARY KEY, transfer TEXT NOT NULL, run TEXT NOT NULL, since REAL NOT NULL, state TEXT NOT NULL, updated REAL NOT NULL);
"""


def _t(value: str | None) -> float | None:
    return wc.ts(value)


def worker_ok(w: dict | None) -> tuple[bool, str]:
    if not w:
        return False, "not reported"
    if w.get("state") != "available":
        return False, f"{w.get('id')} is {w.get('state')} (last heard {w.get('heartbeatAt')})"
    if not w.get("accepting", True):
        return False, f"{w.get('id')} is not accepting new runs"
    if not w.get("transfer", True):
        return False, f"{w.get('id')} runs a release without transfers (it updates itself)"
    return True, ""


def judge(run: dict, t: dict, now: float, timing: dict[str, float], run_finding: Any = None) -> dict:
    """One transfer's verdict: {verdict: quiet|covered|incident|evidence-missing|closed, effect, kind, why, owner, op,
    recover, link, clock: {start, at}, grace, blocked, proof}. Pure."""
    phase = str(t.get("phase"))
    st = t.get("store")
    entered = _t((t.get("entered") or {}).get("at"))
    out = {"phase": phase, "generation": t.get("generation") or 0, "transfer": t.get("uid") or t.get("id")}
    if phase in CLOSED:
        return {**out, "verdict": "closed", "why": f"closed ({phase})"}
    src = run.get("source") or {}
    if src.get("state") != "ok" or src.get("consistent") is False:
        return {**out, "verdict": "evidence-missing", "why": f"the run's record is {src.get('state')}{'' if src.get('consistent') is not False else ', read while it changed'}"}
    if st is None:
        return {**out, "verdict": "evidence-missing", "why": f"the executor's store cannot be read: {(t.get('unavailable') or {}).get('store')}"}
    odd = [c for c in t.get("contradictions") or [] if not c.startswith("index ") and "publication is not recorded" not in c]
    if odd:
        return {**out, "verdict": "evidence-missing", "why": "; ".join(odd)}
    hold = t.get("hold") or {}
    rf = run_finding
    covering = rf is not None and getattr(rf, "family", None) in COVERING and getattr(rf, "key", None)
    if hold.get("human"):
        return {**out, "verdict": "quiet", "owner": "person", "why": f"a person holds the run ({hold.get('kind')})"}
    if run.get("stop"):
        return {**out, "verdict": "quiet", "owner": "executor", "why": "a stop is pending"}
    base_clock = entered
    clock = {"start": "phase-entry" if entered is not None else "first-observed", "at": entered}

    def incident(effect: str, why: str, grace: float, recover: bool | None = None, since: float | None = None, start: str | None = None, owner: str = "wfe", proof: str = "") -> dict:
        op = REPAIRABLE.get(effect)
        c = {"start": start or clock["start"], "at": since if since is not None else clock["at"]}
        return {**out, "verdict": "incident", "effect": effect, "kind": effect, "why": why, "grace": grace, "op": op or "none", "owner": owner,
                "recover": (op is not None) if recover is None else recover, "clock": c, "proof": proof}

    if phase in ("yielding", "launched"):
        if covering and rf.family == "attempt":
            return {**out, "verdict": "covered", "link": rf.key, "why": f"the run's own finding owns the attempt ({rf.condition})"}
        return {**out, "verdict": "quiet", "owner": "agent", "why": f"{(t.get('next') or {}).get('holder')}: {(t.get('next') or {}).get('text')}"}
    if phase == "uncertain":
        if hold:
            if covering:
                return {**out, "verdict": "covered", "link": rf.key, "why": f"the hold ({hold.get('kind')}) is ordinary recovery's ({rf.condition})"}
            return {**out, "verdict": "quiet", "owner": "recovery", "why": f"held {hold.get('kind')}: recovery resolves it (transfer-resolve)"}
        return incident("resolution-owed", f"the source attempt ended {((t.get('yielded') or {}).get('outcome'))} and nothing holds the run: the owner or a recovery resolves it (proceed or withdraw)",
                        timing["transfer_resolution_grace"], recover=False, owner="owner")
    if phase == "yielded":
        cp = st.get("checkpoint")
        sa = st.get("sourceAttempt") or {}
        sw = st.get("source")
        if cp is None:
            if sa and sa.get("state") != "ended":
                return {**out, "verdict": "quiet", "owner": "executor", "why": f"the source attempt {sa.get('id')} is still {sa.get('state')} in the store; its end makes the checkpoint"}
            return incident("checkpoint-missing", f"the source attempt {sa.get('id') or (t.get('yielded') or {}).get('attempt')} ended and no checkpoint of it exists: nothing will publish the source copy",
                            timing["transfer_publication_grace"], proof="a checkpoint row of the source attempt, then transfer.publish")
        if cp.get("verified"):
            return incident("publish-not-recorded", f"checkpoint {cp.get('id')} is {cp.get('state')}, but the transfer's publication is not recorded", timing["transfer_publication_grace"],
                            since=max(base_clock or 0, _t(cp.get("updated")) or 0) or None, proof="transfer.publish in the record")
        if cp.get("state") == "nothing" and cp.get("error"):
            return incident("copy-unverified", f"checkpoint {cp.get('id')}: {cp.get('error')} — a missing copy is accepted only by the owner (transfer-resolve --proceed)",
                            timing["transfer_publication_grace"], recover=False, owner="owner")
        if cp.get("state") in ("failed", "attention"):
            if covering and rf.family == "publication":
                return {**out, "verdict": "covered", "link": rf.key, "why": f"the run's publication finding owns checkpoint {cp.get('id')}"}
            if cp.get("mode") == "worker":
                return incident("publication-failed", f"worker {(sw or {}).get('id')} reported checkpoint {cp.get('id')} {cp.get('state')}: {cp.get('error')}", timing["transfer_publication_grace"],
                                recover=False, owner="worker", since=_t(cp.get("updated")))
            return incident("publication-failed", f"checkpoint {cp.get('id')} is {cp.get('state')}: {cp.get('error')}", timing["transfer_publication_grace"], since=_t(cp.get("updated")),
                            proof="the checkpoint published, then transfer.publish")
        # pending
        if cp.get("mode") == "worker":
            ok, why = worker_ok(sw)
            if not ok:
                return {**out, "verdict": "quiet", "owner": "worker", "blocked": True, "why": f"the source worker publishes its copy when it can: {why}"}
            return incident("publication-pending", f"checkpoint {cp.get('id')} has waited for worker {(sw or {}).get('id')} since {cp.get('created')}; the worker publishes it from its own copy",
                            timing["transfer_publication_grace"], recover=False, owner="worker", since=max(base_clock or 0, _t(cp.get("created")) or 0) or None, start="eligible")
        return incident("publication-pending", f"checkpoint {cp.get('id')} is still pending since {cp.get('created')}", timing["transfer_publication_grace"],
                        since=max(base_clock or 0, _t(cp.get("created")) or 0) or None, proof="the checkpoint published, then transfer.publish")
    if phase == "published":
        if not st.get("coordination"):
            pl = (t.get("placement") or {}).get("constraint") or {}
            if pl and pl.get("node") != t.get("target"):
                return incident("constraint-conflict", f"the run must be performed on {pl.get('node')} ({pl.get('source')}); WFE cannot assign it to {t.get('target')} — the owner amends or retargets",
                                timing["transfer_assign_grace"], recover=False, owner="owner")
            return incident("assignment-missing", f"published since {(t.get('entered') or {}).get('at')} and not assigned: WFE's automatic assignment (no coordination here) did not happen",
                            timing["transfer_assign_grace"], proof="run.assign to the target")
        d = st.get("decision") or {}
        since, start = base_clock, clock["start"]
        if d.get("action") == "defer":
            rc = d.get("reconsider") or {}
            due = None
            if rc.get("until"):
                due = _t(rc["until"])
            if rc.get("on"):
                ev = st.get("dueEvent")
                e_at = _t((ev or {}).get("at"))
                due = min(x for x in (due, e_at) if x is not None) if (due is not None or e_at is not None) else None
            if due is None or due > now:
                what = f"until {rc.get('until')}" if rc.get("until") else f"until {', '.join(rc.get('on') or [])}" if rc.get("on") else "until a later decision"
                return {**out, "verdict": "quiet", "owner": "coordination", "why": f"deferred by coordination (decision {d.get('id')}) {what}"}
            since, start = due, "due-trigger"
        elif d.get("action") in ("assign", "start", "refuse") and d.get("worker") == t.get("target"):
            return {**out, "verdict": "quiet", "owner": "wfe", "why": f"decision {d.get('id')} ({d.get('action')} {d.get('worker')}) disposes of it; the record follows"}
        idx = st.get("index") or {}
        if not idx or idx.get("phase") != "published" or idx.get("uid") != t.get("uid"):
            seen = "has no row for it" if not idx else f"says {idx.get('phase')} ({idx.get('uid')})"
            return incident("need-missing", f"published since {(t.get('entered') or {}).get('at')}, but WFE's index {seen}: coordination cannot see the need",
                            timing["transfer_need_grace"], since=since, start=start, proof="an index row coordination reads, then its decision")
        due_text = f" (deferral due since {_iso(since)})" if start == "due-trigger" and since else ""
        listed = "list it" if st.get("awaitingDecision") else "do not list it"
        return incident("decision-overdue", f"published since {(t.get('entered') or {}).get('at')} with no disposition{due_text}; WFE's needs {listed}: coordination's decision is owed",
                        timing["coordination_grace"], recover=False, owner="coordination", since=since, start=start)
    if phase == "refused":
        return incident("resolution-owed", f"coordination refused the move to {t.get('target')}: the owner or a recovery resolves it (withdraw, proceed or retarget)",
                        timing["transfer_resolution_grace"], recover=False, owner="owner")
    if phase == "assigned":
        if hold:
            if covering:
                return {**out, "verdict": "covered", "link": rf.key, "why": f"held {hold.get('kind')} ({hold.get('cause')}): the run's own finding owns it ({rf.condition})"}
            return {**out, "verdict": "quiet", "owner": "recovery", "why": f"held {hold.get('kind')} ({hold.get('cause')}): ordinary recovery continues it"}
        tw = st.get("target")
        ok, why = worker_ok(tw)
        if not ok:
            return {**out, "verdict": "quiet", "owner": "worker", "blocked": True, "why": f"the destination is not eligible: {why}"}
        jobs = [j for j in st.get("jobs") or [] if j.get("state") in ("queued", "claimed")]
        if not jobs:
            return incident("continuation-missing", f"assigned to {t.get('target')} since {(t.get('entered') or {}).get('at')}; no job is open and no attempt began (owed {st.get('owed')})",
                            timing["transfer_continuation_grace"], proof="an open job of the run on the target, or a destination attempt")
        j = jobs[-1]
        if j.get("state") == "claimed":
            cl = st.get("claim") or {}
            return incident("claim-without-begin", f"job {j.get('id')} was claimed {j.get('claimed')} (attempt {j.get('attempt')}, {cl.get('state') or 'no row'}) and no destination attempt began",
                            timing["lost_grace"], recover=False, owner="executor", since=_t(j.get("claimed")), start="claim")
        if covering and rf.family in ("queue", "coordination"):
            return {**out, "verdict": "covered", "link": rf.key, "why": f"the run's own finding owns job {j.get('id')} ({rf.condition})"}
        if j.get("decision") == "defer" or (st.get("coordination") and j.get("decision") != "start"):
            return {**out, "verdict": "quiet", "owner": "coordination", "why": f"job {j.get('id')} {'deferred' if j.get('decision') == 'defer' else 'awaits admission'} (coordination's own findings follow it)"}
        note = f": {j.get('note')}" if j.get("note") else ""
        return incident("unclaimed", f"job {j.get('id')} ({j.get('receipt')}) is admitted on {t.get('target')} since {j.get('created')} and not claimed{note}",
                        timing["queue_stall"], recover=False, owner="executor", since=max(base_clock or 0, _t(j.get("created")) or 0) or None, start="eligible")
    return {**out, "verdict": "quiet", "why": f"phase {phase}"}


class TransferWatch:
    def __init__(self, cfg: dict[str, Any], settings_path: Path | None = None, log: Callable[[str], None] = print):
        self.cfg = {"enabled": True, "assign": False, **(cfg or {})}
        self.settings_path = settings_path
        self.log = log
        self.last: dict[str, Any] = {}
        self.findings: dict[str, wc.Finding] = {}
        self.kept: set[str] = set()

    def switch(self) -> dict[str, Any]:
        """`[transfer]` with `transfer.toml` beside the settings over it (not rendered by the installer, so a pause
        survives an activation): `assign = true` lets the pass assign recoveries; detection and evidence stay either way."""
        out = dict(self.cfg)
        if self.settings_path is not None:
            p = self.settings_path.parent / "transfer.toml"
            if p.exists():
                try:
                    import tomllib
                    out.update(tomllib.loads(p.read_text()))
                except (OSError, ValueError) as e:
                    self.log(f"transfer: {p} not read ({e}); assignments paused")
                    out["assign"] = False
        return out

    # ---- detection ----

    def clock(self, m, key: str, blocked: bool, now: float) -> float | None:
        """Renewed eligibility: the first look after a blocked one at which the obligation is eligible again (None
        while it never was blocked, or is blocked now). Also records the first sight (the first-observed fallback)."""
        db = m.store.db
        row = db.execute("SELECT * FROM transfer_clocks WHERE key = ?", (key,)).fetchone()
        if row is None:
            db.execute("INSERT INTO transfer_clocks (key, first_seen, blocked_since, eligible_since, updated) VALUES (?, ?, ?, NULL, ?)", (key, now, now if blocked else None, now))
            return None
        if blocked:
            if row["blocked_since"] is None or row["eligible_since"] is not None:
                db.execute("UPDATE transfer_clocks SET blocked_since = ?, eligible_since = NULL, updated = ? WHERE key = ?", (now, now, key))
            return None
        if row["blocked_since"] is not None and row["eligible_since"] is None:
            db.execute("UPDATE transfer_clocks SET eligible_since = ?, updated = ? WHERE key = ?", (now, now, key))
            return now
        return float(row["eligible_since"]) if row["eligible_since"] is not None else None

    def first_seen(self, m, key: str) -> float | None:
        row = m.store.db.execute("SELECT first_seen FROM transfer_clocks WHERE key = ?", (key,)).fetchone()
        return float(row["first_seen"]) if row else None

    def detect(self, m, doc: dict, by_uid: dict[str, Any], now: float) -> list[wc.Finding]:
        db = m.store.db
        db.executescript(DDL)
        timing = {**wc.TIMING, **(m.timing or {})}
        found: list[wc.Finding] = []
        counts: dict[str, int] = {}
        keep: set[str] = set()
        for run in doc.get("runs") or []:
            ident = run.get("identity") or {}
            uid = ident.get("uid")
            transfers = run.get("transfers") or []
            if not uid:
                # The record could not be read: the suspicions of its transfers keep their first sight.
                keep.update(r[0] for r in db.execute("SELECT key FROM suspects WHERE family = ? AND uid LIKE ?", (FAMILY, f"%{ident.get('workflow')}/{ident.get('run')}%")).fetchall())
                continue
            for t in transfers:
                c = judge(run, t, now, timing, by_uid.get(uid))
                counts[c["verdict"]] = counts.get(c["verdict"], 0) + 1
                ckey = f"{t.get('uid') or t.get('id')}|{t.get('phase')}|g{t.get('generation') or 0}"
                renewed = self.clock(m, ckey, bool(c.get("blocked")), now)
                self.keep_finding(m, uid, ckey, t, c, now)
                if c["verdict"] == "evidence-missing":
                    keep.update(r[0] for r in db.execute("SELECT key FROM suspects WHERE uid = ? AND family = ?", (uid, FAMILY)).fetchall())
                    continue
                if c["verdict"] != "incident":
                    continue
                clk = dict(c.get("clock") or {})
                if clk.get("at") is None:
                    clk.update(start="first-observed", at=self.first_seen(m, ckey) or now)
                if renewed is not None and renewed > float(clk["at"] or 0):
                    clk.update(start="renewed-eligibility", at=renewed)
                entered = wc.ts((t.get("entered") or {}).get("at"))
                episode = f"{t.get('uid') or t.get('id')}|{c['effect']}|g{t.get('generation') or 0}"
                found.append(wc.Finding(
                    uid=uid, workspace=ident.get("workspace") or "", ref=f"{ident.get('workflow')}/{ident.get('run')}", condition=c["effect"], family=FAMILY,
                    episode=episode, kind=c["kind"],
                    fact=f"transfer {t.get('id')} of {t.get('node')} from {(t.get('source') or {}).get('worker') or 'the default'} to {t.get('target')} ({t.get('phase')}): {c['why']}",
                    since=float(clk["at"]), grace=float(c.get("grace") or 0), recover=bool(c.get("recover")),
                    evidence={"transfer": t.get("uid"), "id": t.get("id"), "run": uid, "phase": t.get("phase"), "generation": t.get("generation"), "effect": c["effect"],
                              "op": c.get("op"), "owner": c.get("owner"), "proof": c.get("proof"), "entered": t.get("entered"), "revision": (t.get("placement") or {}).get("revision"),
                              "clock": {**clk, "grace": c.get("grace"), "phaseAgeSeconds": (now - entered) if entered else None}, "next": t.get("next"),
                              "store": {k: (t.get("store") or {}).get(k) for k in ("index", "checkpoint", "decision", "dueEvent", "owed", "jobs", "attempt", "claim", "source", "target", "awaitingDecision", "repairs")},
                              "absent": t.get("absent"), "workspace": ident.get("workspace"), "ref": f"{ident.get('workflow')}/{ident.get('run')}"},
                    affected=[uid]))
        self.last = {"verdicts": counts, "incidents": len(found)}
        self.findings = {f.key: f for f in found if f.key}
        self.kept = keep
        return found

    def keep_finding(self, m, run: str, key: str, t: dict, c: dict, now: float) -> None:
        db = m.store.db
        row = db.execute("SELECT verdict, effect FROM transfer_findings WHERE key = ?", (key,)).fetchone()
        clock = json.dumps(c.get("clock")) if c.get("clock") else None
        if row is None:
            db.execute("INSERT INTO transfer_findings (key, run, transfer, phase, verdict, effect, why, link, clock, first_seen, last_seen) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                       (key, run, str(t.get("uid") or t.get("id")), str(t.get("phase")), c["verdict"], c.get("effect"), str(c.get("why"))[:500], c.get("link"), clock, now, now))
            m.store.event(None, "transfer-finding", {"key": key, "verdict": c["verdict"], "effect": c.get("effect"), "why": str(c.get("why"))[:300], "link": c.get("link")})
        else:
            if (row["verdict"], row["effect"]) != (c["verdict"], c.get("effect")):
                m.store.event(None, "transfer-reclassified", {"key": key, "from": row["verdict"], "to": c["verdict"], "effect": c.get("effect"), "why": str(c.get("why"))[:300]})
            db.execute("UPDATE transfer_findings SET verdict = ?, effect = ?, why = ?, link = ?, clock = ?, last_seen = ? WHERE key = ?", (c["verdict"], c.get("effect"), str(c.get("why"))[:500], c.get("link"), clock, now, key))

    # ---- assignments, verification and escalation ----

    def step(self, m, doc: dict, by_uid: dict[str, Any], executor: Any, now: float) -> None:
        sw = self.switch()
        db = m.store.db
        db.executescript(DDL)
        self.follow_up(m, doc, now)
        for inc in m.store.open_incidents():
            if inc["family"] != FAMILY:
                continue
            try:
                self.follow(m, inc, doc, executor, now, sw)
            except Exception as error:  # noqa: BLE001 - one incident never stops the others
                self.log(f"transfer incident {inc['id']}: {error!r}")

    def follow(self, m, inc, doc: dict, executor: Any, now: float, sw: dict) -> None:
        outcome = self.verify(m, inc, doc, now)
        if outcome:
            m.close(inc, *outcome, now=now)
            return
        inc = m.store.incident(inc["id"])
        f = self.findings.get(inc["id"])
        if inc["state"] == "escalated":
            return
        ev = json.loads(inc["evidence"] or "{}")
        if not inc["recover"]:
            self.escalate(m, inc, f, now, {"coordination": "coordination owes the decision; WFE cannot decide for it",
                                           "owner": "only the owner (or a person) can decide this",
                                           "worker": "the source worker owns its copy; WFE cannot publish it for the worker",
                                           "executor": "the executor's claim did not proceed; nothing WFE may repair mechanically"}.get(str(ev.get("owner")), "a repair cannot change this"))
            return
        if m.recoverer is None:
            self.escalate(m, inc, f, now, "the recovery role is not filled here (no [recovery] workflow)")
            return
        rows = m.store.assignments(inc["id"])
        a = rows[-1] if rows else None
        rep = self.repair_of(inc, doc)
        if a is not None and rep is not None and a["state"] != "performed":
            m.store.db.execute("UPDATE assignments SET state = 'performed', actor = ? WHERE id = ?", (json.dumps({"repair": rep.get("receipt"), "by": rep.get("by"), "effect": rep.get("effect"), "outcome": rep.get("outcome")}), a["id"]))
            m.store.event(inc["id"], "performed", {"n": a["n"], "repair": rep.get("receipt"), "effect": rep.get("effect"), "outcome": rep.get("outcome"), "by": rep.get("by")})
            m.store.update(inc["id"], state="verifying")
            m.note(inc["id"], f"Repair `{rep.get('receipt')}` by {rep.get('by')}: {rep.get('effect')} → {rep.get('outcome')}. Verified from a later observation.", f"repaired-{a['n']}")
            return
        if a is not None and (a["state"] == "performed" or rep is not None):
            at = wc.ts((rep or {}).get("at")) or float(a["acknowledged"] or a["journaled"])
            if now - at > float(m.recoverer.cfg["verify_timeout"]):
                self.escalate(m, inc, f, now, f"repaired ({(rep or {}).get('effect')} → {(rep or {}).get('outcome')}), but the effect was not confirmed within {m.recoverer.cfg['verify_timeout']:.0f} s")
            return
        if not sw.get("assign"):
            return  # off (the default) or paused: detection, evidence and escalation go on
        if executor is not None or f is None:
            return  # a recovery run needs the executor; a condition not seen now is verification's
        if a is None:
            m.recoverer.assign(m, inc, f, 1, now)
            return
        if a["closed"] is not None:
            return
        m.recoverer.step_submitted(m, doc, inc, f, a, now)

    def transfer_now(self, inc, doc: dict) -> tuple[dict | None, dict | None]:
        ev = json.loads(inc["evidence"] or "{}")
        run = next((r for r in doc.get("runs") or [] if (r.get("identity") or {}).get("uid") == inc["uid"]), None)
        if run is None:
            return None, None
        return run, next((x for x in run.get("transfers") or [] if x.get("uid") == ev.get("transfer")), None)

    def repair_of(self, inc, doc: dict) -> dict | None:
        _, t = self.transfer_now(inc, doc)
        reps = [r for r in ((t or {}).get("store") or {}).get("repairs") or [] if r.get("incident") == inc["id"]]
        return max(reps, key=lambda r: str(r.get("at"))) if reps else None

    def verify(self, m, inc, doc: dict, now: float):
        """The outcome from a later observation, or None while the missing effect is not confirmed restored. Absence,
        a queued job alone (for a need), a repair report or a new pid are no verification."""
        run, t = self.transfer_now(inc, doc)
        if run is None:
            return None  # not observed: nothing is concluded from absence
        ev = json.loads(inc["evidence"] or "{}")
        if t is None:
            # The record no longer lists the transfer (a later closed one replaced it in the view): read the record's last state.
            if (run.get("source") or {}).get("state") != "ok":
                return None
            if run.get("cancelled"):
                return "cancelled", {"why": "the run was cancelled before the effect was confirmed"}
            return None
        if (run.get("source") or {}).get("state") != "ok" or (run.get("source") or {}).get("consistent") is False:
            return None
        phase = t.get("phase")
        rep = self.repair_of(inc, doc)
        base = {"transfer": t.get("uid"), "phase": phase, "generation": t.get("generation"), "entered": t.get("entered"), "repair": rep}
        if phase in CLOSED:
            why = {"taken-up": f"the destination took it up ({(t.get('takenUp') or {}).get('attempt')} at {(t.get('takenUp') or {}).get('at')})",
                   "withdrawn": "the transfer was withdrawn", "superseded": "the owner retargeted it (a new transfer follows under its own uid)",
                   "cancelled": "the run was cancelled"}[phase]
            return ({"taken-up": "transferred", "withdrawn": "withdrawn", "superseded": "superseded", "cancelled": "cancelled"}[phase]), {**base, "why": why}
        effect = ev.get("effect")
        restored = ("restored" if rep else "resumed")
        if effect in ("checkpoint-missing", "publication-pending", "publication-failed", "copy-unverified", "publish-not-recorded") and phase != "yielded":
            return restored, {**base, "why": f"the source publication is recorded ({(t.get('publication') or {}).get('state')} at {(t.get('publication') or {}).get('at')}); now {phase}"}
        if effect in ("need-missing", "decision-overdue", "assignment-missing", "constraint-conflict") and phase != "published":
            return restored, {**base, "why": f"the transfer was decided: now {phase}"}
        if effect == "need-missing":
            st = t.get("store") or {}
            idx = st.get("index") or {}
            if idx.get("phase") == "published" and idx.get("uid") == t.get("uid") and (st.get("awaitingDecision") or (st.get("decision") or {}).get("action") == "defer"):
                return restored, {**base, "why": "coordination can see the need now (index row and WFE's needs agree)" if st.get("awaitingDecision") else f"coordination decided (decision {(st.get('decision') or {}).get('id')})"}
        if effect == "resolution-owed" and phase not in ("refused", "uncertain"):
            return restored, {**base, "why": f"resolved: now {phase}"}
        if effect in ("continuation-missing", "unclaimed", "claim-without-begin"):
            st = t.get("store") or {}
            if phase == "launched" or int(t.get("generation") or 0) > int(ev.get("generation") or 0):
                return restored, {**base, "why": f"a destination attempt began ({(st.get('attempt') or {}).get('id')})"}
            if effect == "continuation-missing" and any(j.get("state") in ("queued", "claimed") for j in st.get("jobs") or []):
                j = [j for j in st.get("jobs") or [] if j.get("state") in ("queued", "claimed")][-1]
                return restored, {**base, "why": f"an eligible job is open: {j.get('id')} ({j.get('receipt')}, {j.get('state')}); the take-up is followed apart"}
        return None

    def follow_up(self, m, doc: dict, now: float) -> None:
        """Take-up is tracked apart from a restored effect: a closed restored incident's transfer is followed to its
        destination's node.start (event `transfer-taken-up`), or to how it ended otherwise."""
        db = m.store.db
        for inc in db.execute("SELECT * FROM incidents WHERE family = ? AND state = 'closed' AND outcome IN ('restored', 'resumed') AND id NOT IN (SELECT incident FROM transfer_followups)", (FAMILY,)).fetchall():
            ev = json.loads(inc["evidence"] or "{}")
            db.execute("INSERT OR IGNORE INTO transfer_followups (incident, transfer, run, since, state, updated) VALUES (?, ?, ?, ?, 'following', ?)", (inc["id"], ev.get("transfer") or "", inc["uid"], float(inc["outcome_at"] or now), now))
        for row in db.execute("SELECT * FROM transfer_followups WHERE state = 'following'").fetchall():
            run = next((r for r in doc.get("runs") or [] if (r.get("identity") or {}).get("uid") == row["run"]), None)
            t = next((x for x in (run or {}).get("transfers") or [] if x.get("uid") == row["transfer"]), None)
            if t is None or t.get("phase") not in CLOSED:
                continue
            m.store.event(row["incident"], f"transfer-{t.get('phase')}", {"transfer": row["transfer"], "takenUp": t.get("takenUp"), "closed": t.get("closed"), "seconds_after_restore": now - float(row["since"])})
            db.execute("UPDATE transfer_followups SET state = ?, updated = ? WHERE incident = ?", (str(t.get("phase")), now, row["incident"]))

    def escalate(self, m, inc, f, now: float, why: str) -> None:
        ev = json.loads(inc["evidence"] or "{}")
        rows = m.store.assignments(inc["id"])
        tried = [f"assignment {a['n']} ({a['state']}{', ' + a['outcome'] if a['outcome'] else ''})" for a in rows] or ["no recovery assignment"]
        clk = ev.get("clock") or {}
        lines = [f"**Observer: a worker transfer stopped — {inc['workspace']} {inc['ref']}** (incident `{inc['id']}`, {inc['condition']})", "",
                 inc["fact"], "",
                 f"Transfer `{ev.get('transfer')}` ({ev.get('phase')}, entered {(ev.get('entered') or {}).get('at')}, generation {ev.get('generation')}); next: {(ev.get('next') or {}).get('holder')}.",
                 f"Clock: from {clk.get('start')} ({_iso(clk.get('at'))}), grace {clk.get('grace')} s.",
                 f"Already tried: {'; '.join(tried)}.", f"Not repaired: {why}.",
                 f"Look: `agdev core run transfer-inspect {inc['ref']} --workspace {inc['workspace']}`; resolve: `agdev core run transfer-resolve {inc['ref']} {ev.get('id')} --withdraw | --proceed | --retarget <worker> --reason …` (owner), or `agdev core coordinate view` for a decision."]
        m.tell_owners(inc["id"], "\n".join(lines), "escalated")
        m.store.update(inc["id"], escalated=now, state="escalated")
        m.store.event(inc["id"], "escalated", {"condition": inc["condition"], "why": why})
        self.log(f"transfer incident {inc['id']} escalated to the owners: {why}")


def _iso(t: Any) -> str:
    try:
        return wc.time.strftime("%Y-%m-%dT%H:%M:%SZ", wc.time.gmtime(float(t)))
    except (TypeError, ValueError):
        return str(t)
