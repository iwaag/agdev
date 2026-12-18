"""Delivery incidents: a transfer between two runs that stopped (fixes/stall p2, `docs/workflow.md` *Delivery incidents*).

A pass beside the run classification (`wfclassify`), like the review-policy pass (`wfpolicy`): it reads WFE's transfer
evidence (`delegations[].evidence`, core `docs/observation.md` *Transfer evidence*) and keys its findings by the
transfer, never by the run, so one parent can have several incidents and a busy sibling cannot hide a blocked edge.

Per unresolved item of an open, local, direct delegation whose two records were read and bound:

| Facts | Finding |
| --- | --- |
| a refusal the journal classifies as permanent still being retried; an applied item the child does not hold; a settled refusal while the child's question still waits on the parent | `inconsistent` (confirmed on a second look) |
| the head item with no outcome, from its first blockage (or its recording when never tried) past `relay_grace`; exhausted at once | `stalled-head`, `exhausted` |
| a settled outcome still owed to the parent past `relay_grace` from when it became owed | `relay-owed` |
| an applied item the child neither took up nor has work queued, attempt open or hold for, past `relay_grace` | `wake-missing` |
| the same refusal (code) told twice for the same unresolved question | `repeated-refusal` (told to the owners, never repaired) |

A refused scope decision (fixes/stall p3) carries `next` (`SCOPE_NEXT`): a correction the parent owes, a refresh of the
binding, the owner to link, the publisher's proposal to repair, or nothing (answered elsewhere). None is repaired.

Respected (no finding): a linked person question, a person's hold or hand-off on either run, a cancelled run. Covered
(no finding of its own, the link recorded): the parent's or the child's own run finding already owns the continuation
(an attempt, queue, executor or continuation finding). Missing evidence (an unreadable child or journal, a binding to
another run) is recorded, never concluded from, and keeps the suspicions it had.

An episode is anchored to the delegation, the bound child and the receipt of the item that first stalled. A correction
of the same question joins the episode of its question event while that episode is open; its receipt is kept as the
successor to verify. Blocked items behind a head are listed in the head's finding.

Assignments and verification (Step 4) are `DeliveryWatch.step`; `[delivery] assign` (or `delivery.toml` beside the
settings) switches the assignments, never the detection.
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Callable

from . import wfclassify as wc

FAMILY = "delivery"
CONFIRM_GRACE = 60.0

# fixes/stall p3 (core docs/external-publication.md *One bound choice*): a refused scope decision says who acts next.
# None of these is a transport failure: no repair resends the same choice.
SCOPE_NEXT: dict[str, tuple[str, str]] = {
    "scope-answer-required": ("parent", "correction: submit a structured choice on the binding (relay the person's with --scope-from)"),
    "scope-answer-invalid": ("parent", "correction: a complete partition of the bound keys, an explicit mode"),
    "stale-proposal": ("parent", "refresh: read the child's current binding (delegate show) and relay a choice on it"),
    "scope-question-retired": ("parent", "refresh: the publisher asked again on a revised proposal; relay the new question"),
    "scope-authority-insufficient": ("person", "link the owner: run ask --relays, then relay their choice"),
    "scope-binding-legacy": ("child", "the publisher withdraws the pre-p3 question and asks again bound"),
    "scope-proposal-invalid": ("child", "the publisher builds again with the installed tool and asks bound"),
    "scope-evidence-unavailable": ("child", "the publisher's proposal evidence is missing: withheld until it is readable (temporary lookup failures retry on their own)"),
    "scope-answered": ("none", "answered elsewhere: settled independently, nothing owed"),
}


def scope_next(code: str | None) -> dict[str, str] | None:
    n = SCOPE_NEXT.get(code or "")
    return {"code": code or "", "actor": n[0], "action": n[1]} if n else None
#: Run findings that already own a run's continuation (a delivery incident links to them instead of competing).
COVERING = ("attempt", "queue", "executor", "continuation")

DDL = """
CREATE TABLE IF NOT EXISTS delivery_episodes (anchor TEXT PRIMARY KEY, incident TEXT NOT NULL, parent TEXT NOT NULL, delegation TEXT NOT NULL,
  child TEXT NOT NULL, question_event INTEGER, receipts TEXT NOT NULL, first_seen REAL NOT NULL);
CREATE TABLE IF NOT EXISTS delivery_findings (key TEXT PRIMARY KEY, parent TEXT NOT NULL, delegation TEXT NOT NULL, child TEXT, item TEXT NOT NULL,
  verdict TEXT NOT NULL, condition TEXT, why TEXT NOT NULL, link TEXT, first_seen REAL NOT NULL, last_seen REAL NOT NULL);
"""


def _since(*values: str | None) -> float | None:
    for v in values:
        t = wc.ts(v)
        if t is not None:
            return t
    return None


def _item_facts(it: dict) -> dict:
    """The item's facts a finding keeps (no words)."""
    j = it.get("journal") or {}
    return {"item": it.get("item"), "receipt": it.get("receipt"), "question": it.get("question"), "questionEvent": it.get("questionEvent"),
            "parentSeq": (it.get("recorded") or {}).get("parentSeq"), "journal": {k: j.get(k) for k in ("state", "attempts", "firstBlocked", "lastAttempt", "nextRetry", "code", "permanent", "exhausted", "relay", "relayAttempts", "alerted", "owedSince")},
            "application": it.get("application"), "outcome": it.get("outcome"), "takeUp": it.get("takeUp"), "settlement": it.get("settlement"), "queue": it.get("queue")}


def judge(run: dict, d: dict, now: float, timing: dict[str, float], by_uid: dict[str, Any]) -> list[dict]:
    """Every candidate of one delegation: {verdict, condition, item, why, since, grace, recover, link}. Pure."""
    ev = d.get("evidence") or {}
    out: list[dict] = []
    if ev.get("scope") != "direct":
        return out
    ident = run.get("identity") or {}
    parent_uid = ident.get("uid")
    binding = ev.get("binding") or {}
    items = [i for i in ev.get("items") or [] if not i.get("resolved")]
    if not items:
        return out
    base = {"delegation": d.get("uid"), "child": binding.get("childUid")}
    if binding.get("state") != "bound" or ev.get("store") != "ok":
        why = binding.get("problem") or ev.get("storeProblem") or f"binding {binding.get('state')}, journal {ev.get('store')}"
        return [{**base, "verdict": "evidence-missing", "condition": None, "item": i.get("item"), "why": why} for i in items]
    if (ev.get("parent") or {}).get("cancelled") or (ev.get("child") or {}).get("cancelled"):
        return [{**base, "verdict": "respected", "condition": None, "item": i.get("item"), "why": "a run is cancelled"} for i in items]
    for side in ("parent", "child"):
        hold = (ev.get(side) or {}).get("hold") or {}
        if hold.get("human"):
            return [{**base, "verdict": "respected", "condition": None, "item": i.get("item"), "why": f"the {side} is held by a person ({hold.get('kind')})"} for i in items]
    waits = {w.get("childQuestion"): w for w in ev.get("personWaits") or []}
    grace = float(timing.get("relay_grace", 300.0))
    pf = by_uid.get(parent_uid)
    cf = by_uid.get(binding.get("childUid"))
    blocked = [i.get("item") for i in items if (i.get("queue") or {}).get("behind")]
    for it in items:
        name = it.get("item")
        j = it.get("journal") or {}
        app = it.get("application") or {}
        oc = it.get("outcome") or {}
        tu = it.get("takeUp") or {}
        q = it.get("question")
        c = {**base, "item": name, "facts": _item_facts(it)}
        if q and q in waits:
            out.append({**c, "verdict": "respected", "condition": None, "why": f"{q} is asked of {waits[q].get('to')} in {waits[q].get('question')}"})
            continue
        # Inconsistent facts: confirmed on a second look.
        if j.get("state") == "failed" and j.get("permanent") and not j.get("exhausted"):
            out.append({**c, "verdict": "incident", "condition": "inconsistent", "kind": "permanent-retried", "why": f"{name} is retried although the child's refusal ({j.get('code')}) is permanent: {j.get('attempts')} attempts since {j.get('firstBlocked')}",
                        "since": None, "grace": CONFIRM_GRACE, "recover": True})
            continue
        if oc.get("type") == "applied" and app.get("state") == "absent":
            out.append({**c, "verdict": "incident", "condition": "inconsistent", "kind": "applied-not-held", "why": f"the parent was told {name} applied at child seq {(oc or {}).get('event')}, but the child holds no {it.get('receipt')}",
                        "since": None, "grace": CONFIRM_GRACE, "recover": False})
            continue
        if oc.get("type") == "answer-refused" and oc.get("correction") is False and tu.get("state") == "pending" and (it.get("settlement") or {}).get("state") == "open":
            out.append({**c, "verdict": "incident", "condition": "inconsistent", "kind": "no-actor", "why": f"{name} was refused as settled ({oc.get('code')}), but the child's {q} still waits for an answer: nobody's move",
                        "since": None, "grace": CONFIRM_GRACE, "recover": False})
            continue
        # A refusal the parent can correct: its normal path, unless the same refusal came back.
        if oc.get("type") == "answer-refused" and oc.get("correction"):
            same = [x for x in ev.get("items") or [] if x.get("question") == q and (x.get("outcome") or {}).get("type") == "answer-refused" and (x.get("outcome") or {}).get("code") == oc.get("code")]
            if len(same) >= 2 and name != same[-1].get("item"):
                continue  # one finding per question: the latest refusal's
            nx = scope_next(oc.get("code"))
            if len(same) >= 2:
                out.append({**c, "verdict": "incident", "condition": "repeated-refusal", "kind": "repeated-refusal", "why": f"{len(same)} answers to {q} were refused for the same cause ({oc.get('code')}); the question is still open" + (f"; next: {nx['actor']} — {nx['action']}" if nx else ""),
                            "since": None, "grace": 0.0, "recover": False, **({"next": nx} if nx else {})})
            else:
                out.append({**c, "verdict": "allowed", "condition": None, "why": f"{name} was refused ({oc.get('code')}); " + (f"next: {nx['actor']} — {nx['action']}" if nx else "the parent corrects it"), **({"next": nx} if nx else {})})
            continue
        # An outcome settled and still owed to the parent.
        if j.get("relay") == "pending":
            out.append({**c, "verdict": "incident", "condition": "relay-owed", "kind": "relay-owed", "why": f"{name} is {j.get('state')} (child seq {app.get('childSeq')}); the parent has not been told since {j.get('owedSince')} ({j.get('relayAttempts') or 0} failed relays)",
                        "since": _since(j.get("owedSince")), "grace": grace, "recover": True})
            continue
        # No outcome yet: only the head is judged; the items behind it are its blocked successors.
        if app.get("state") != "applied" and j.get("state") in ("absent", "failed") and not oc.get("type"):
            qu = it.get("queue") or {}
            if not qu.get("head"):
                continue
            if j.get("exhausted"):
                out.append({**c, "verdict": "incident", "condition": "exhausted", "kind": "exhausted", "why": f"{name} could not be delivered after {j.get('attempts')} attempts ({j.get('code') or 'no code'}; first blocked {j.get('firstBlocked')})",
                            "since": None, "grace": 0.0, "recover": True, "blocked": blocked})
                continue
            since = _since(j.get("firstBlocked"), (it.get("recorded") or {}).get("at"))
            out.append({**c, "verdict": "incident", "condition": "stalled-head", "kind": "never-tried" if j.get("state") == "absent" else "retrying",
                        "why": _stalled_text(name, j, it, blocked),
                        "since": since, "grace": grace, "recover": True, "blocked": blocked})
            continue
        # Applied: the child's take-up. A run finding that owns the continuation covers it.
        if app.get("state") == "applied" and tu.get("state") == "pending":
            if cf is not None and getattr(cf, "family", None) in COVERING and cf.key:
                out.append({**c, "verdict": "covered", "condition": None, "why": f"the child's own finding owns its continuation ({cf.condition})", "link": cf.key})
                continue
            ch = ev.get("child") or {}
            jobs = ev.get("jobs") or {}
            if jobs.get("child") or ch.get("attempt") or ch.get("hold") or ch.get("execution") in ("completed",):
                continue  # work is queued, running or held: the child's own state, not a lost wake
            since = _since(oc.get("at"), j.get("lastAttempt"))
            out.append({**c, "verdict": "incident", "condition": "wake-missing", "kind": "wake-missing", "why": f"{name} was applied at child seq {app.get('childSeq')}; the child has not taken it up and nothing is queued or running for it",
                        "since": since, "grace": grace, "recover": True})
    # The parent's own finding that owns its continuation covers a relay or a wake on the parent's side.
    if pf is not None and getattr(pf, "family", None) in COVERING and pf.key:
        for x in out:
            if x["verdict"] == "incident" and x.get("condition") == "relay-owed":
                x.update(verdict="covered", why=f"the parent's own finding owns its continuation ({pf.condition}); {x['why']}", link=pf.key)
    return out


def _stalled_text(name: str, j: dict, it: dict, blocked: list) -> str:
    if j.get("state") == "absent":
        head = f"{name} has no delivery outcome and was never tried since {(it.get('recorded') or {}).get('at')}"
    else:
        head = f"{name} has no delivery outcome after {j.get('attempts')} attempts ({j.get('code') or 'no code'}) since {j.get('firstBlocked')}"
    return head + (f"; {len(blocked)} item(s) wait behind it: {', '.join(blocked)}" if blocked else "")


class DeliveryWatch:
    def __init__(self, cfg: dict[str, Any], settings_path: Path | None = None, log: Callable[[str], None] = print):
        self.cfg = {"enabled": True, "assign": False, **(cfg or {})}
        self.settings_path = settings_path
        self.log = log
        self.last: dict[str, Any] = {}
        self.findings: dict[str, wc.Finding] = {}
        self.kept: set[str] = set()
        self.inspected: dict[str, list[dict]] = {}  # the last full inspection of an open incident's delegation (this process)

    # ---- configuration ----

    def switch(self) -> dict[str, Any]:
        """`[delivery]` with `delivery.toml` beside the settings over it (not rendered by the installer, so a pause
        survives an activation): `assign = false` pauses the assignments; detection and evidence stay."""
        out = dict(self.cfg)
        if self.settings_path is not None:
            p = self.settings_path.parent / "delivery.toml"
            if p.exists():
                try:
                    import tomllib
                    out.update(tomllib.loads(p.read_text()))
                except (OSError, ValueError) as e:
                    self.log(f"delivery: {p} not read ({e}); assignments paused")
                    out["assign"] = False
        return out

    # ---- detection ----

    def detect(self, m, doc: dict, by_uid: dict[str, Any], now: float) -> list[wc.Finding]:
        """The look's delivery findings as Findings for the monitor's suspect/incident path, and the other verdicts kept."""
        db = m.store.db
        db.executescript(DDL)
        found: list[wc.Finding] = []
        counts: dict[str, int] = {}
        keep: set[str] = set()
        for run in doc.get("runs") or []:
            ident = run.get("identity") or {}
            if not ident.get("uid"):
                continue
            for d in run.get("delegations") or []:
                for c in judge(run, d, now, m.timing, by_uid):
                    counts[c["verdict"]] = counts.get(c["verdict"], 0) + 1
                    fkey = f"{d.get('uid')}|{c.get('child')}|{c['item']}"
                    self.keep_finding(m, ident["uid"], fkey, c, now)
                    if c["verdict"] == "evidence-missing":
                        # Nothing is concluded; the suspicions this delegation had keep their first sight.
                        keep.update(r[0] for r in db.execute("SELECT key FROM suspects WHERE uid = ? AND family = ?", (ident["uid"], FAMILY)).fetchall())
                        continue
                    if c["verdict"] != "incident":
                        continue
                    episode = self.episode(m, ident["uid"], d, c, now)
                    found.append(wc.Finding(uid=ident["uid"], workspace=ident.get("workspace") or "", ref=f"{ident.get('workflow')}/{ident.get('run')}",
                                            condition=c["condition"], family=FAMILY, episode=episode, kind=c.get("kind") or c["condition"],
                                            fact=f"delegation {d.get('id')} to {d.get('target')}: {c['why']}", since=c.get("since"), grace=float(c.get("grace") or 0),
                                            recover=bool(c.get("recover")),
                                            evidence={"delegation": d.get("uid"), "id": d.get("id"), "target": d.get("target"), "parent": ident["uid"], "child": c.get("child"),
                                                      "item": c["item"], "kind": c.get("kind"), "blocked": c.get("blocked") or [], "seqs": (d.get("evidence") or {}).get("seqs"),
                                                      "facts": c.get("facts"), "workspace": ident.get("workspace"), "ref": f"{ident.get('workflow')}/{ident.get('run')}"},
                                            affected=[x for x in (ident["uid"], c.get("child")) if x]))
        self.last = {"verdicts": counts, "incidents": len(found)}
        self.findings = {f.key: f for f in found if f.key}
        self.kept = keep
        return found

    def keep_finding(self, m, parent: str, key: str, c: dict, now: float) -> None:
        db = m.store.db
        row = db.execute("SELECT verdict FROM delivery_findings WHERE key = ?", (key,)).fetchone()
        if row is None:
            db.execute("INSERT INTO delivery_findings (key, parent, delegation, child, item, verdict, condition, why, link, first_seen, last_seen) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                       (key, parent, c.get("delegation") or "", c.get("child"), c["item"], c["verdict"], c.get("condition"), c["why"][:500], c.get("link"), now, now))
            m.store.event(None, "delivery-finding", {"key": key, "verdict": c["verdict"], "condition": c.get("condition"), "why": c["why"][:300], "link": c.get("link")})
        else:
            if row["verdict"] != c["verdict"]:
                m.store.event(None, "delivery-reclassified", {"key": key, "from": row["verdict"], "to": c["verdict"], "why": c["why"][:300]})
            db.execute("UPDATE delivery_findings SET verdict = ?, condition = ?, why = ?, link = ?, last_seen = ? WHERE key = ?", (c["verdict"], c.get("condition"), c["why"][:500], c.get("link"), now, key))

    def episode(self, m, parent: str, d: dict, c: dict, now: float) -> str:
        """`<delegation>|<child>|<anchor receipt>`: a correction of the same question joins its open episode."""
        db = m.store.db
        receipt = (c.get("facts") or {}).get("receipt") or c["item"]
        qev = (c.get("facts") or {}).get("questionEvent")
        row = db.execute("SELECT * FROM delivery_episodes WHERE anchor = ?", (receipt,)).fetchone()
        if row is None:
            for r in db.execute("SELECT * FROM delivery_episodes WHERE delegation = ? AND child = ? AND question_event IS NOT NULL AND question_event = ?",
                                (d.get("uid"), c.get("child") or "", qev)).fetchall() if qev is not None else []:
                inc = m.store.incident(r["incident"])
                if inc is None or inc["state"] != "closed":  # open, or still a suspicion (its incident not opened yet)
                    receipts = json.loads(r["receipts"])
                    if receipt not in receipts:
                        receipts.append(receipt)
                        db.execute("UPDATE delivery_episodes SET receipts = ? WHERE anchor = ?", (json.dumps(receipts), r["anchor"]))
                        m.store.event(r["incident"], "delivery-successor", {"receipt": receipt, "anchor": r["anchor"]})
                    return f"{r['delegation']}|{r['child']}|{r['anchor']}"
            episode = f"{d.get('uid')}|{c.get('child') or ''}|{receipt}"
            iid = wc.incident_id(parent, FAMILY, episode)
            db.execute("INSERT OR IGNORE INTO delivery_episodes (anchor, incident, parent, delegation, child, question_event, receipts, first_seen) VALUES (?,?,?,?,?,?,?,?)",
                       (receipt, iid, parent, d.get("uid"), c.get("child") or "", qev, json.dumps([receipt]), now))
            return episode
        return f"{row['delegation']}|{row['child']}|{row['anchor']}"

    def successors(self, m, inc) -> list[str]:
        row = m.store.db.execute("SELECT receipts FROM delivery_episodes WHERE incident = ?", (inc["id"],)).fetchone()
        return json.loads(row["receipts"]) if row else []

    # ---- assignments, verification and escalation (Step 4) ----

    def area(self, m) -> Path | None:
        return Path(m.s.roles).parent if m.s.roles else None

    def alerts_owned(self, m) -> bool:
        """Whether the owner alerts for blocked transfers are Observer's: `<area>/delivery.json` `{"alerts": "observer"}`,
        the one switch WFE reads too (core server/delegate.ts alertOnce)."""
        a = self.area(m)
        if a is None:
            return False
        try:
            return json.loads((a / "delivery.json").read_text()).get("alerts") == "observer"
        except (OSError, ValueError):
            return False

    def step(self, m, doc: dict, by_uid: dict[str, Any], executor: Any, now: float) -> None:
        sw = self.switch()
        if self.alerts_owned(m):
            self.alert_blocked(m, doc, now)
        for inc in m.store.open_incidents():
            if inc["family"] != FAMILY:
                continue
            try:
                self.follow(m, inc, doc, executor, now, sw)
            except Exception as error:  # noqa: BLE001 - one incident never stops the others
                self.log(f"delivery incident {inc['id']}: {error!r}")

    def follow(self, m, inc, doc: dict, executor: Any, now: float, sw: dict) -> None:
        outcome = self.verify(m, inc, doc, now)
        if outcome:
            m.close(inc, *outcome, now=now)
            return
        inc = m.store.incident(inc["id"])
        f = self.findings.get(inc["id"])
        if inc["state"] == "escalated":
            return
        if not inc["recover"]:
            self.escalate(m, inc, f, now, "a repair cannot change this: the parent, a person or the owners decide")
            return
        if m.recoverer is None:
            self.escalate(m, inc, f, now, "the recovery role is not filled here (no [recovery] workflow)")
            return
        rows = m.store.assignments(inc["id"])
        a = rows[-1] if rows else None
        # A repair recorded for this incident is the action (no run.recover for a transfer).
        rep = self.repair_of(m, inc, doc)
        if a is not None and rep is None and a["state"] != "performed" and a["closed"] is None and a["submitted"] is not None:
            # A repaired item may have left the unresolved list: read the delegation whole once.
            full = self.inspect(m, inc)
            if full:
                self.inspected[inc["id"]] = full.get("items") or []
                rep = self.repair_of(m, inc, doc)
        if a is not None and rep is not None and a["performed_seq"] is None and a["state"] != "performed":
            m.store.db.execute("UPDATE assignments SET state = 'performed', actor = ? WHERE id = ?", (json.dumps({"repair": rep.get("receipt"), "by": rep.get("by"), "operation": rep.get("operation"), "outcome": rep.get("outcome")}), a["id"]))
            m.store.event(inc["id"], "performed", {"n": a["n"], "repair": rep.get("receipt"), "operation": rep.get("operation"), "outcome": rep.get("outcome"), "by": rep.get("by")})
            m.store.update(inc["id"], state="verifying")
            m.note(inc["id"], f"Repair `{rep.get('receipt')}` by {rep.get('by')}: {rep.get('operation')} → {rep.get('outcome')}. Verified from a later observation.", f"repaired-{a['n']}")
            return
        if a is not None and (a["state"] == "performed" or rep is not None):
            at = wc.ts((rep or {}).get("at")) or float(a["acknowledged"] or a["journaled"])
            if now - at > float(m.recoverer.cfg["verify_timeout"]):
                self.escalate(m, inc, f, now, f"repaired ({(rep or {}).get('operation')} → {(rep or {}).get('outcome')}), but the transfer was not verified within {m.recoverer.cfg['verify_timeout']:.0f} s")
            return
        if not sw.get("assign"):
            return  # paused (or not yet enabled): detection and evidence go on
        if executor is not None or f is None:
            return  # a recovery run needs the executor; a condition not seen now is verification's
        if a is None:
            m.recoverer.assign(m, inc, f, 1, now)
            return
        if a["closed"] is not None:
            return
        m.recoverer.step_submitted(m, doc, inc, f, a, now)

    # ---- the evidence of the episode now ----

    @staticmethod
    def item_of(receipt: str) -> str:
        return ":".join(receipt.split(":")[-2:])

    def delegation_now(self, inc, doc: dict) -> tuple[dict | None, dict | None]:
        ev = json.loads(inc["evidence"] or "{}")
        run = next((r for r in doc.get("runs") or [] if (r.get("identity") or {}).get("uid") == inc["uid"]), None)
        if run is None:
            return None, None
        d = next((x for x in run.get("delegations") or [] if x.get("uid") == ev.get("delegation")), None)
        return run, d

    def inspect(self, m, inc) -> dict | None:
        """The delegation's evidence with every item (resolved ones included), through `agdev core delegate inspect`."""
        ev = json.loads(inc["evidence"] or "{}")
        argv = [*m.s.wfe, "delegate", "inspect", inc["ref"], str(ev.get("id")), "--workspace", inc["workspace"], "--json"]
        try:
            import subprocess
            proc = subprocess.run(argv, capture_output=True, text=True, timeout=120)
            out = json.loads(proc.stdout) if proc.stdout.strip().startswith("{") else None
            return out if proc.returncode == 0 and out else None
        except Exception:  # noqa: BLE001 - unavailable: nothing is concluded
            return None

    def repair_of(self, m, inc, doc: dict) -> dict | None:
        """The latest repair recorded for this incident on the episode's items, from the observation."""
        _, d = self.delegation_now(inc, doc)
        receipts = set(self.successors(m, inc))
        items = [*(((d or {}).get("evidence") or {}).get("items") or []), *self.inspected.get(inc["id"], [])]
        reps = [r for it in items if it.get("receipt") in receipts for r in it.get("repairs") or [] if r.get("incident") == inc["id"]]
        return max(reps, key=lambda r: str(r.get("at"))) if reps else None

    def verify(self, m, inc, doc: dict, now: float):
        """The outcome from a later observation of the episode's item, or None while it is not verified. Absence, an
        empty transfer list, a queued job or a recovery report are no verification."""
        run, d = self.delegation_now(inc, doc)
        if run is None:
            return None
        ev = (d or {}).get("evidence") or {}
        if d is None or not ev:
            return None
        if ev.get("scope") == "closed":
            return ("cancelled" if (ev.get("parent") or {}).get("cancelled") else "delegation-settled"), {"why": f"delegation {d.get('id')} was {d.get('state')} before the transfer was verified; nothing is credited", "state": d.get("state")}
        if ev.get("scope") != "direct" or (ev.get("binding") or {}).get("state") != "bound" or ev.get("store") != "ok":
            self.mark(m, inc, "verification-pending", f"evidence unusable: scope {ev.get('scope')}, binding {(ev.get('binding') or {}).get('state')}, journal {ev.get('store')}")
            return None
        for side in ("parent", "child"):
            hold = (ev.get(side) or {}).get("hold") or {}
            if hold.get("human"):
                return "handed-off", {"why": f"the {side} is held by a person ({hold.get('kind')}): the transfer waits for them", "hold": hold}
        receipts = self.successors(m, inc)
        current = receipts[-1] if receipts else None
        if current is None:
            return None
        it = next((x for x in ev.get("items") or [] if x.get("receipt") == current), None)
        if it is not None and not it.get("resolved"):
            self.follow_successor(m, inc, ev.get("items") or [], it)
            oc = it.get("outcome") or {}
            if oc.get("type") == "answer-refused" and oc.get("correction"):
                self.mark(m, inc, "refusal-relayed", f"{it.get('item')} was refused ({oc.get('code')}) and the parent was told; the parent owes the corrected answer")
            return None
        full = self.inspect(m, inc)
        if not full:
            self.mark(m, inc, "verification-pending", "the item is no longer unresolved, and its evidence could not be read (agdev core delegate inspect)")
            return None
        items = full.get("items") or []
        self.inspected[inc["id"]] = items
        it = next((x for x in items if x.get("receipt") == current), None)
        if it is None:
            return None
        st = (it.get("settlement") or {}).get("state")
        if st not in ("answered-elsewhere", "withdrawn", "ended", "child-ended") and self.follow_successor(m, inc, items, it):
            return None
        tu = (it.get("takeUp") or {}).get("state")
        oc = it.get("outcome") or {}
        j = it.get("journal") or {}
        repaired = [r for x in items if x.get("receipt") in receipts for r in x.get("repairs") or [] if r.get("incident") == inc["id"]]
        base = {"item": it.get("item"), "receipt": current, "anchor": receipts[0], "settlement": st, "takeUp": it.get("takeUp"), "repairs": repaired, "seqs": full.get("seqs")}
        if st == "answered-elsewhere":
            return "settled-independently", {**base, "why": f"{it.get('question')} was answered without {it.get('item')} (another answer, such as the Catalog's): the question is settled; the item is not credited"}
        if st == "withdrawn":
            return "withdrawn", {**base, "why": f"the child withdrew {it.get('question')}"}
        if st in ("ended", "child-ended"):
            return "child-ended", {**base, "why": "the child ended before taking the item up"}
        if j.get("state") == "retired":
            return "delegation-settled", {**base, "why": "the delegation was settled before the item was delivered"}
        if oc.get("type") == "answer-refused" and not oc.get("correction"):
            return "refused-settled", {**base, "why": f"the child refused {it.get('item')} for good ({oc.get('code')}), and the parent was told"}
        if tu in ("taken-up", "acknowledged", "addressed"):
            what = {"taken-up": "took up", "acknowledged": "acknowledged", "addressed": "addressed"}[tu]
            return ("restored" if repaired else "resumed"), {**base, "why": f"the child {what} {it.get('item')} at {(it.get('takeUp') or {}).get('at')}" + (f" after repair {repaired[-1].get('receipt')}" if repaired else " (no repair of ours)")}
        return None

    def follow_successor(self, m, inc, items: list[dict], it: dict) -> bool:
        """A later item of the same delegation for the same question (a correction) becomes the episode's item to verify."""
        if it.get("questionEvent") is None:
            return False
        later = [x for x in items if x.get("questionEvent") == it.get("questionEvent") and x.get("question") == it.get("question") and int(x.get("number") or 0) > int(it.get("number") or 0)]
        if not later:
            return False
        nxt = min(later, key=lambda x: int(x.get("number") or 0))
        row = m.store.db.execute("SELECT anchor, receipts FROM delivery_episodes WHERE incident = ?", (inc["id"],)).fetchone()
        if row is None:
            return False
        receipts = json.loads(row["receipts"])
        if nxt.get("receipt") in receipts:
            return False
        receipts.append(nxt.get("receipt"))
        m.store.db.execute("UPDATE delivery_episodes SET receipts = ? WHERE anchor = ?", (json.dumps(receipts), row["anchor"]))
        m.store.event(inc["id"], "delivery-successor", {"receipt": nxt.get("receipt"), "anchor": row["anchor"], "via": "verification"})
        return True

    def mark(self, m, inc, kind: str, what: str) -> None:
        if not m.store.db.execute("SELECT 1 FROM events WHERE incident = ? AND kind = ? AND detail = ?", (inc["id"], f"delivery-{kind}", json.dumps({"what": what}, ensure_ascii=False))).fetchone():
            m.store.event(inc["id"], f"delivery-{kind}", {"what": what})

    # ---- the owners ----

    def escalate(self, m, inc, f, now: float, why: str) -> None:
        """Once per incident: both runs, the blocker, what was already tried, and the decision left."""
        ev = json.loads(inc["evidence"] or "{}")
        facts = ev.get("facts") or {}
        rows = m.store.assignments(inc["id"])
        tried = [f"assignment {a['n']} ({a['state']}{', ' + a['outcome'] if a['outcome'] else ''}{', repair ' + json.loads(a['actor']).get('repair', '') if a['actor'] else ''})" for a in rows] or ["no recovery assignment"]
        lines = [f"**Observer: a transfer between two runs stopped — {inc['workspace']} {inc['ref']}** (incident `{inc['id']}`, {inc['condition']})", "",
                 inc["fact"], "",
                 f"Parent `{ev.get('parent')}`, delegation `{ev.get('delegation')}`; child `{ev.get('child')}`.",
                 f"Blocking: `{facts.get('receipt') or ev.get('item')}` (journal {(facts.get('journal') or {}).get('state')}, code {(facts.get('journal') or {}).get('code')}).",
                 f"Already tried: {'; '.join(tried)}.", f"Not repaired further: {why}.",
                 f"Decide: `agdev core delegate inspect {inc['ref']} {ev.get('id')} --item {ev.get('item')} --workspace {inc['workspace']}` shows the evidence and what remains."]
        if not m.told(f"obs {inc['id']} escalated"):
            project, workflow = str(ev.get("parent") or inc["workspace"]).split("/")[0], inc["ref"].split("/")[0]
            lines.append(m.filer.file(signature=f"delivery:{inc['kind']}:{project}/{workflow}", case=f"incident {inc['id']}", workspace=inc["workspace"], ref=inc["ref"], project=project, node=None,
                                      cause=inc["fact"][:400], told="\n".join(lines), incident=inc["id"], title=f"A delegated {str(ev.get('item') or 'item').split(':')[0]} from {project}/{workflow} stopped ({inc['kind']})"))
        m.tell_owners(inc["id"], "\n".join(x for x in lines if x), "escalated")
        m.store.update(inc["id"], escalated=now, state="escalated")
        m.store.event(inc["id"], "escalated", {"condition": inc["condition"], "why": why})
        self.log(f"delivery incident {inc['id']} escalated to the owners: {why}")

    def alert_blocked(self, m, doc: dict, now: float) -> None:
        """WFE's P1 owner alert, now Observer's: one per blocking receipt (an exhausted item, or `:relay` for an outcome
        not told after the retry limit), with the same key; never when WFE's own alert for it was sent; a failed or
        routeless one stays eligible."""
        for run in doc.get("runs") or []:
            ident = run.get("identity") or {}
            for d in run.get("delegations") or []:
                ev = d.get("evidence") or {}
                if ev.get("scope") != "direct":
                    continue
                for it in ev.get("items") or []:
                    j = it.get("journal") or {}
                    if j.get("alerted") == "sent":
                        continue
                    relay = (j.get("relayAttempts") or 0) >= 12 and j.get("relay") == "pending"
                    if not (j.get("exhausted") or relay):
                        continue
                    key = f"{it.get('receipt')}{':relay' if relay and not j.get('exhausted') else ''}"
                    what = (f"{it.get('item')} could not be delivered after {j.get('attempts')} attempts ({j.get('code') or 'no code'}; first blocked {j.get('firstBlocked')})" if j.get("exhausted")
                            else f"the outcome of {it.get('item')} could not be recorded on the parent after {j.get('relayAttempts')} attempts")
                    text = (f"Delegation {d.get('uid')}: {what}. Parent {ident.get('project')}/{ident.get('workflow')}/{ident.get('run')}, child {(ev.get('binding') or {}).get('childUid')}. "
                            f"Check: agdev core delegate inspect {ident.get('workflow')}/{ident.get('run')} {d.get('id')} --item {it.get('item')} --workspace {ident.get('workspace')}. Observer follows it as a delivery incident.")
                    m.store.enqueue(kind="dm", text=text, marker=f"delegation-delivery {key}", incident=None, now=now)
