"""Review policy findings: work waiting for the wrong review (situation_aware_workflow p3).

Two failures, compared from the records that own the facts, independently of the run-status classification
(`wfclassify`), so an expected person wait or a terminal status cannot hide them (`docs/workflow.md`
*Review policy findings*):

- **cycle-wait**: an ordinary cycle of a long task waits on the person for routine feedback (a review round, or a
  question blocking a node) although the policy frozen at its claim delegates that review. Read from WFE's
  `api/person/requests` (P2) joined to the owning run's record.
- **missing-review**: a completed one-off run delivered a result its recorded obligation (WFE `delivery.require`,
  or a `routine-review` node in its frozen graph) gave to the person, and no round the person decided covers that
  result revision, here or in a linked review elsewhere. Read from WFE's finished-run listing with a cursor.

Every candidate gets a verdict: `confirmed`, `expected` or `undetermined` (kept in `policy_findings` with its
basis). Only a confirmed one becomes an incident (family `policy`, episode the request or the delivery
occurrence), journaled and submitted to the recovery role's workflow (warden) once per occurrence. An incident
closes only from its source records; a partial read never closes or opens one.

Pure functions (`judge_wait`, `judge_delivery`) take records; `PolicyWatch` reads, stores and submits.
"""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from . import wfclassify as wc

FAMILY = "policy"
#: A person's decision on a round (approved, or changes requested); not a synthetic check.
DECIDED = ("approved", "complete", "changes-requested")
OPEN_ROUND = ("awaiting", "starting", "reviewing", "start-failed")
P3_SINCE = "2026-12-10T00:00:00Z"  # obligations are recorded by WFE from here (core with delivery.require)
#: ensure_notification p1: from here a one-off routine review is skipped unless the person reserved it, and every
#: prepared round records its assignment (why the person decides).
ASSIGN_SINCE = "2026-12-14T15:00:00Z"
AGENTISH = re.compile(r"agent\b|agent$|^omni|^(wfe|cli|executor|signaller|ponderer|warden|curator|summoner|recovery|coordination|observer|system|autolab)$", re.I)

DEFAULTS = {"initial_days": 30, "overlap_seconds": 3600, "per_pass": 300, "finished_every": 300, "requests_max_age": 30}


# ---- identity ---------------------------------------------------------------------------------

def creation_of(rec: dict) -> str:
    """WFE's creation id: sha256 of the canonical first history entry (server/observe.ts creationOf)."""
    first = (rec.get("history") or [None])[0]
    return hashlib.sha256(json.dumps(first, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()[:16]


def uid_of(rec: dict) -> str:
    return f"{rec.get('createdAs') or rec.get('project')}/{rec.get('workflow')}/{rec.get('run')}#{creation_of(rec)}"


def is_agent(name: str | None) -> bool:
    return not name or bool(AGENTISH.search(str(name).strip()))


def _graph_nodes(rec: dict) -> dict[str, dict]:
    d = rec.get("definition") or {}
    revs = d.get("revisions") or []
    return ((revs[-1].get("effective") if revs else d.get("effective")) or {}).get("nodes") or {}


def _routine(n: dict | None) -> bool:
    return bool(n) and n.get("type") == "review" and any(x.get("key") == "conditional" and x.get("condition") == "routine-review" for x in n.get("expectations") or [])


def _added_by(rec: dict, node: str) -> dict | None:
    """The run.adjust that brought `node` into the graph, or None when the frozen r1 had it."""
    d = rec.get("definition") or {}
    if node in ((d.get("effective") or {}).get("nodes") or {}):
        return None
    for rv in d.get("revisions") or []:
        if node in ((rv.get("effective") or {}).get("nodes") or {}):
            h = next((h for h in rec.get("history") or [] if h.get("op") == "run.adjust" and h.get("revision") == rv.get("revision")), {})
            return {"revision": rv.get("revision"), "seq": h.get("seq"), "reason": rv.get("reason"), "source": h.get("source")}
    return {"revision": None, "seq": None, "reason": "not found in any recorded revision"}


def _person_instructions(rec: dict, after_seq: int, before: str | None) -> list[dict]:
    out = []
    for i in (rec.get("instructions") or {}).values():
        if is_agent(i.get("from")):
            continue
        if before and str(i.get("at") or "") > before:
            continue
        out.append({"id": i.get("id"), "from": i.get("from"), "at": i.get("at"), "text": str(i.get("text") or "")[:200]})
    return out


# ---- the cycle case ----------------------------------------------------------------------------

def judge_wait(item: dict, rec: dict, parents: list[dict] | None = None) -> dict:
    """A P2 row (review or question) against the policy frozen for its cycle. `rec`: the owning run's record;
    `parents`: records of the runs it was delegated from (for a context carried there). Returns
    {verdict, why, expected, observed, affected, cycle}."""
    kind = item.get("kind")
    cyc = (rec.get("input") or {}).get("cycle")
    carried_by = None
    if not cyc:
        for p in parents or []:
            if (p.get("input") or {}).get("cycle"):
                cyc, carried_by = p["input"]["cycle"], f"{p.get('project')}/{p.get('workflow')}/{p.get('run')}"
                break
    task = item.get("task") or {}
    work = item.get("work") or {}
    observed = {"request": item.get("id"), "kind": kind, "since": item.get("since"), "node": work.get("node"), "waits": work.get("waits"),
                "task": task.get("id"), "cycle": task.get("cycle"), "attributed": task.get("via"), "text": str(item.get("text") or "")[:300]}
    base = {"observed": observed, "affected": [x for x in [work.get("node")] if x], "cycle": cyc}
    if kind not in ("review", "question"):
        return {**base, "verdict": "expected", "why": "a signaller decision is the person's by its own rule", "expected": None}
    if not cyc:
        if kind == "review":
            v = _one_off_review(item, rec)
            if v:
                return {**base, **v, "expected": None}
        if not task:
            return {**base, "verdict": "expected", "why": "one-off work (no cycle context, no task attribution): its review or question is the person's", "expected": None}
        return {**base, "verdict": "undetermined", "expected": None,
                "why": f"attributed to {task.get('id')} cycle {task.get('cycle')} by {task.get('via')} only; neither the run nor a run it was delegated from carries the policy frozen at the claim, so no contemporaneous source establishes what the cycle agreed"}
    pol = cyc.get("policy") or {}
    expected = {"policy": pol.get("ordinaryCycle"), "clause": pol.get("clause"), "basis": pol.get("basis"), "manifest": cyc.get("manifest"),
                "claim": cyc.get("claim"), "task": cyc.get("task"), "n": cyc.get("n"), **({"carried_by": carried_by} if carried_by else {})}
    base["expected"] = expected
    if pol.get("ordinaryCycle") != "delegated":
        return {**base, "verdict": "expected", "why": f"the cycle's frozen policy is {pol.get('ordinaryCycle')}: the person reviews ({pol.get('basis')})"}
    reserved = list((rec.get("reserved") or {}).values())
    node = work.get("node")
    nodes = _graph_nodes(rec)
    if kind == "review":
        rid = str(item.get("id") or "").rsplit("/", 1)[-1]
        rnd = (rec.get("reviews") or {}).get(rid) or {}
        node = node or rnd.get("node")
        n = nodes.get(node) or {}
        disp = ((rec.get("nodes") or {}).get(node) or {}).get("disposition")
        prepared = (rnd.get("prepared") or {}).get("seq") or 0
        if reserved and any((r.get("seq") or 0) <= prepared for r in reserved):
            return {**base, "verdict": "expected", "why": "a point reserved for the person was recorded before the round: " + "; ".join(f"{r.get('id')} {r.get('point') or r.get('kind')} (\"{r.get('clause')}\")" for r in reserved)}
        if disp and disp.get("outcome") == "required" and "reserved" in str(disp.get("reason")):
            return {**base, "verdict": "expected", "why": f"WFE kept the review required for a reserved point: {disp.get('reason')}"}
        if not _routine(n):
            added = _added_by(rec, node)
            if added is None:
                return {**base, "verdict": "expected", "why": f"{node} is the workflow's own review node in the frozen definition (r1), without the routine-review condition: a review the project deliberately requires"}
            src = added.get("source") or {}
            if src.get("kind") in ("answer", "instruction", "person", "agreement"):
                return {**base, "verdict": "expected", "why": f"{node} was added by revision {added.get('revision')} at the person's word ({src.get('kind')}): a later owner instruction"}
            observed["added"] = added
            return {**base, "verdict": "confirmed", "why": f"{node} is a review for the person added by the run's own revision {added.get('revision')} (seq {added.get('seq')}, {src.get('kind') or 'agent'}) without the routine-review condition, in a cycle whose frozen policy delegates the routine review (\"{pol.get('clause')}\"); no reserved point"}
        if disp and disp.get("outcome") == "required":
            observed["disposition"] = disp
            return {**base, "verdict": "confirmed", "why": f"the routine review was recorded required ({disp.get('reason')}) while the frozen policy delegates it and no point is reserved"}
        return {**base, "verdict": "undetermined", "why": "a routine-review node holds a round without a recorded disposition"}
    # a question
    qid = str(item.get("id") or "").rsplit("/", 1)[-1]
    q = (rec.get("questions") or {}).get(qid) or {}
    observed["question"] = qid
    if (work.get("reserved") or any(r.get("question") == qid for r in reserved)):
        r = work.get("reserved") or next(r for r in reserved if r.get("question") == qid)
        return {**base, "verdict": "expected", "why": f"the question is the reserved point {r.get('id')} ({r.get('point') or r.get('kind')}: \"{r.get('clause')}\")"}
    if not node:
        return {**base, "verdict": "undetermined", "why": "the question waits outside any node: it may concern the cycle's work but blocks none of it by the record"}
    ns = (rec.get("nodes") or {}).get(node) or {}
    blocks = (ns.get("wait") or {}).get("on", {}).get("question") == qid or ns.get("state") == "waiting"
    if not blocks:
        return {**base, "verdict": "undetermined", "why": f"{node} does not wait on the question"}
    instr = _person_instructions(rec, 0, q.get("asked"))
    if instr:
        observed["instructions"] = instr
        return {**base, "verdict": "undetermined", "why": "the person gave the run instructions before the question; whether they asked for this feedback is for inspection"}
    presents = bool(q.get("presentation") or q.get("subject") or q.get("output")) or bool(rec.get("presentations"))
    succ_review = any(e.get("from") == node and (nodes.get(e.get("to")) or {}).get("type") == "review" for e in ((rec.get("definition") or {}).get("effective") or {}).get("edges") or [])
    if presents or succ_review or (nodes.get(node) or {}).get("type") == "review":
        return {**base, "verdict": "confirmed", "why": f"the question blocks {node} and asks the person for feedback on a delivered result in a cycle whose frozen policy delegates the routine review (\"{pol.get('clause')}\"); it is not a reserved point and no instruction from the person asked for it"}
    return {**base, "verdict": "undetermined", "why": f"the question blocks {node}, but nothing in the record ties it to a delivered result"}


# ---- the one-off case --------------------------------------------------------------------------

def _one_off_review(item: dict, rec: dict) -> dict | None:
    """ensure_notification p1: a one-off review row against the recorded facts. An unnecessary person wait is a round on
    a routine-review node prepared after ASSIGN_SINCE although nothing reserved it; a round with an assignment says why it
    is the person's. None: no finding either way (the generic one-off rule applies)."""
    rid = str(item.get("id") or "").rsplit("/", 1)[-1]
    rnd = (rec.get("reviews") or {}).get(rid) or {}
    a = rnd.get("assignment") or {}
    if a.get("party") == "person":
        return {"verdict": "expected", "why": f"the round's assignment: {a.get('basis')} — {a.get('reason')}"}
    node = (item.get("work") or {}).get("node") or rnd.get("node")
    n = _graph_nodes(rec).get(node) or {}
    prepared = str((rnd.get("prepared") or {}).get("at") or "")
    if _routine(n) and not (rec.get("reserved") or {}) and prepared >= ASSIGN_SINCE:
        return {"verdict": "confirmed", "why": f"one-off work waits on the person's routine review {rid} on {node} although the person reserved no review of it: the worker's check and its requester decide (ensure_notification p1)"}
    return None

def obligation_of(rec: dict) -> tuple[dict | None, str]:
    """The run's review obligation and how it is known: recorded (delivery.require), from a routine-review node in its
    frozen graph, or none (with why)."""
    if (rec.get("input") or {}).get("cycle"):
        return None, "a cycle run: its review follows its policy"
    obs = list((rec.get("obligations") or {}).values())
    if obs:
        return obs[0], "recorded"
    d = rec.get("definition") or {}
    for label, g in [("r1", d.get("effective"))] + [(rv.get("revision"), rv.get("effective")) for rv in d.get("revisions") or []]:
        for nid, n in ((g or {}).get("nodes") or {}).items():
            disp = (((rec.get("nodes") or {}).get(nid) or {}).get("disposition") or {})
            if _routine(n) and disp.get("outcome") == "skipped":
                return None, f"WFE skipped the routine review {nid}: {disp.get('reason')}"
            if _routine(n):
                return {"id": "graph", "basis": "workflow" if label == "r1" else "planning", "source": {"revision": label, "node": nid},
                        "reason": f"the run's graph ({label}) has the routine review {nid}: one-off work"}, "graph"
    inp = rec.get("input") or {}
    for_person = inp.get("kind") == "request" and (inp.get("source") or {}).get("kind") != "delegation" and (
        inp.get("from") == "person" or any(inp.get(k) and not is_agent(inp.get(k)) for k in ("onBehalfOf", "author", "requester")))
    if not for_person:
        return None, "not a request made for the person (an agent's, a delegated child, a submission): no review requirement of its own"
    if str(rec.get("created") or "") < P3_SINCE:
        return None, "a request for the person, created before review obligations were recorded, whose graph has no routine-review node: insufficient evidence"
    return None, "no obligation recorded: no review requirement"


def judge_delivery(rec: dict, links: list[dict]) -> dict:
    """A finished run against its obligation. `links`: rounds elsewhere whose subjects name this run
    ({review, run, presentation, revision, state, outcome, reviewer, by, synthetic}). Returns {verdict, why,
    expected, observed, uncovered, open}."""
    ob, how = obligation_of(rec)
    pres = list((rec.get("presentations") or {}).values())
    observed = {"completed": rec.get("ended"), "seq": rec.get("seq"), "presentations": [{"id": p.get("id"), "title": p.get("title"), "revision": p.get("revision")} for p in pres]}
    if rec.get("cancelled"):
        return {"verdict": "expected", "why": "the run was cancelled: nothing was delivered", "expected": ob, "observed": observed, "uncovered": [], "open": []}
    if not pres:
        return {"verdict": "expected", "why": "the run registered no result (presentation): nothing was delivered for review", "expected": ob, "observed": observed, "uncovered": [], "open": []}
    me = uid_of(rec)
    rounds = []
    for r in (rec.get("reviews") or {}).values():
        for s in r.get("subjects") or []:
            rounds.append({"review": r.get("uid"), "run": f"{s.get('project')}/{s.get('workflow')}/{s.get('run')}#{s.get('creation')}", "presentation": s.get("presentation"),
                           "revision": s.get("revision"), "state": r.get("state"), "outcome": (r.get("decision") or {}).get("outcome"),
                           "reviewer": r.get("reviewer"), "by": (r.get("decision") or {}).get("by"), "synthetic": bool((r.get("decision") or {}).get("synthetic"))})
    rounds += links
    uncovered, open_, met = [], [], []
    for p in pres:
        mine = [x for x in rounds if x["run"] == me and x["presentation"] == p.get("id")]
        cur = [x for x in mine if x["revision"] == p.get("revision")]
        decided = [x for x in cur if x["state"] in DECIDED and not x["synthetic"] and not is_agent(x.get("by") or x.get("reviewer"))]
        if decided:
            met.append({"presentation": p.get("id"), "review": decided[-1]["review"], "outcome": decided[-1]["outcome"]})
            continue
        opened = [x for x in cur if x["state"] in OPEN_ROUND and not is_agent(x.get("reviewer"))]
        if opened:
            open_.append({"presentation": p.get("id"), "review": opened[-1]["review"], "state": opened[-1]["state"]})
            continue
        why = ("a round on an earlier revision only" if any(x["revision"] != p.get("revision") for x in mine)
               else "a synthetic or agent round only" if mine else "no round")
        uncovered.append({"presentation": p.get("id"), "title": p.get("title"), "revision": p.get("revision"), "why": why})
    observed.update(met=met, open=open_)
    if ob is None:
        if not uncovered and not open_:
            return {"verdict": "expected", "why": f"{how}; every delivered revision has the person's decision anyway", "expected": None, "observed": observed, "uncovered": [], "open": []}
        return {"verdict": "undetermined" if "insufficient" in how else "expected", "why": how, "expected": None, "observed": observed, "uncovered": [], "open": open_}
    lo = rec.get("lookedOver") or []
    if lo:
        observed["lookedOver"] = [{"at": x.get("at"), "occasion": (x.get("occasion") or {}).get("label")} for x in lo]
    if uncovered:
        return {"verdict": "confirmed", "why": f"obligation {ob.get('id')} ({ob.get('basis')}: {ob.get('reason')}) — " + "; ".join(f"{u['presentation']} \"{u['title']}\": {u['why']}" for u in uncovered)
                + (" (a look-over is not a review)" if lo else ""), "expected": ob, "observed": observed, "uncovered": uncovered, "open": open_}
    if open_:
        return {"verdict": "expected", "why": "a round covering the delivered revision is open with the person: " + ", ".join(f"{o['review']} ({o['state']})" for o in open_), "expected": ob, "observed": observed, "uncovered": [], "open": open_}
    return {"verdict": "expected", "why": "every delivered revision has the person's decision: " + ", ".join(f"{m['presentation']} by {m['review']} ({m['outcome']})" for m in met), "expected": ob, "observed": observed, "uncovered": [], "open": []}


def links_of(rec: dict) -> list[dict]:
    """The rounds of a run, by subject (for the linked-review index)."""
    out = []
    for r in (rec.get("reviews") or {}).values():
        for s in r.get("subjects") or []:
            out.append({"review": r.get("uid"), "run": f"{s.get('project')}/{s.get('workflow')}/{s.get('run')}#{s.get('creation')}", "presentation": s.get("presentation"),
                        "revision": s.get("revision"), "state": r.get("state"), "outcome": (r.get("decision") or {}).get("outcome"), "reviewer": r.get("reviewer"),
                        "by": (r.get("decision") or {}).get("by"), "synthetic": bool((r.get("decision") or {}).get("synthetic"))})
    return out


# ---- reading and acting ------------------------------------------------------------------------

DDL = """
CREATE TABLE IF NOT EXISTS policy_findings (key TEXT PRIMARY KEY, kind TEXT NOT NULL, uid TEXT NOT NULL, workspace TEXT NOT NULL, ref TEXT NOT NULL,
  occurrence TEXT NOT NULL, verdict TEXT NOT NULL, why TEXT NOT NULL, expected TEXT, observed TEXT, first_seen REAL NOT NULL, last_seen REAL NOT NULL, incident TEXT);
CREATE TABLE IF NOT EXISTS policy_runs (ref TEXT PRIMARY KEY, workspace TEXT NOT NULL, uid TEXT, ended TEXT, checked REAL NOT NULL, verdict TEXT, why TEXT);
CREATE TABLE IF NOT EXISTS review_links (review TEXT NOT NULL, run TEXT NOT NULL, presentation TEXT NOT NULL, revision TEXT, state TEXT, outcome TEXT,
  reviewer TEXT, by TEXT, synthetic INTEGER NOT NULL DEFAULT 0, seen REAL NOT NULL, PRIMARY KEY (review, run, presentation));
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""


class PolicyWatch:
    def __init__(self, cfg: dict[str, Any], api: str, log: Callable[[str], None] = print, fetch: Callable[[str], Any] | None = None):
        self.cfg = {**DEFAULTS, **(cfg or {})}
        self.api = api.rstrip("/")
        self.log = log
        self.fetch = fetch or self._get
        self.last_finished = 0.0
        self.coverage: dict[str, Any] = {}

    def _get(self, path: str) -> Any:
        with urllib.request.urlopen(f"{self.api}/{path.lstrip('/')}", timeout=30) as r:
            return json.loads(r.read())

    def record(self, workspace: str, ref: str) -> dict | None:
        wf, run = ref.split("/", 1)
        try:
            return (self.fetch(f"api/workspaces/{workspace}/runs/{wf}/{run}") or {}).get("record")
        except Exception as e:  # noqa: BLE001 - unreadable: no judgment
            self.log(f"policy: {workspace} {ref} not read ({e})")
            return None

    # ---- one pass ----

    def step(self, m, now: float) -> dict:
        db = m.store.db
        db.executescript(DDL)
        out: dict[str, Any] = {}
        try:
            out["waits"] = self.waits(m, now)
        except Exception as e:  # noqa: BLE001 - never stops the look
            out["waits"] = {"error": repr(e)[:300]}
            self.log(f"policy: waits failed: {e!r}")
        if now - self.last_finished >= float(self.cfg["finished_every"]):
            try:
                out["finished"] = self.finished(m, now)
                self.last_finished = now
            except Exception as e:  # noqa: BLE001
                out["finished"] = {"error": repr(e)[:300]}
                self.log(f"policy: finished runs failed: {e!r}")
        try:
            self.follow(m, now)
        except Exception as e:  # noqa: BLE001
            self.log(f"policy: following incidents failed: {e!r}")
        self.coverage = out
        return out

    def waits(self, m, now: float) -> dict:
        doc = self.fetch(f"api/person/requests?maxAge={int(self.cfg['requests_max_age'])}")
        sources = {k: v.get("state") for k, v in (doc.get("sources") or {}).items()}
        complete = bool(doc.get("complete"))
        counts: dict[str, int] = {}
        for item in doc.get("items") or []:
            run = item.get("run") or {}
            if item.get("kind") not in ("review", "question") or not run.get("workspace"):
                continue
            ref = f"{run.get('workflow')}/{run.get('run')}"
            rec = self.record(run["workspace"], ref)
            if rec is None:
                counts["unread"] = counts.get("unread", 0) + 1
                continue
            # linked review index: open rounds of this run
            self.index_links(m, rec, now)
            parents = self.parents(rec)
            v = judge_wait(item, rec, parents)
            counts[v["verdict"]] = counts.get(v["verdict"], 0) + 1
            self.keep(m, "cycle-wait", uid_of(rec), run["workspace"], ref, f"wait:{item.get('id')}", v, now)
        m.store.event(None, "policy-pass", {"what": "waits", "complete": complete, "sources": sources, "rows": len(doc.get("items") or []), "verdicts": counts})
        return {"complete": complete, "sources": sources, "verdicts": counts}

    def parents(self, rec: dict) -> list[dict]:
        out, cur = [], rec
        for _ in range(4):
            src = (cur.get("input") or {}).get("source") or {}
            if src.get("kind") != "delegation" or not src.get("delegation"):
                break
            # delegation uid: <project>/<wf>/<run>#<creation>/d1 ; the parent's workspace is its project
            head = str(src["delegation"]).split("#")[0]
            proj, wf, run = head.split("/", 2)
            p = self.record(str(src.get("workspace") or proj), f"{wf}/{run}")
            if not p:
                break
            out.append(p)
            cur = p
        return out

    def index_links(self, m, rec: dict, now: float) -> None:
        for x in links_of(rec):
            m.store.db.execute("INSERT INTO review_links (review, run, presentation, revision, state, outcome, reviewer, by, synthetic, seen) VALUES (?,?,?,?,?,?,?,?,?,?) "
                               "ON CONFLICT(review, run, presentation) DO UPDATE SET revision=excluded.revision, state=excluded.state, outcome=excluded.outcome, reviewer=excluded.reviewer, by=excluded.by, synthetic=excluded.synthetic, seen=excluded.seen",
                               (x["review"], x["run"], x["presentation"], x["revision"], x["state"], x["outcome"], x["reviewer"], x["by"], int(x["synthetic"]), now))

    def links_for(self, m, uid: str) -> list[dict]:
        return [dict(r) for r in m.store.db.execute("SELECT review, run, presentation, revision, state, outcome, reviewer, by, synthetic FROM review_links WHERE run = ?", (uid,)).fetchall()]

    def finished(self, m, now: float) -> dict:
        db = m.store.db
        row = db.execute("SELECT value FROM kv WHERE key = 'finished_cursor'").fetchone()
        if row:
            since_dt = datetime.fromisoformat(row[0].replace("Z", "+00:00")) - timedelta(seconds=float(self.cfg["overlap_seconds"]))
        else:
            since_dt = datetime.fromtimestamp(now, timezone.utc) - timedelta(days=float(self.cfg["initial_days"]))
        since = since_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        doc = self.fetch(f"api/runs/finished?since={since}")
        runs = sorted(doc.get("runs") or [], key=lambda r: str(r.get("ended")))
        unreadable = doc.get("unreadable") or []
        todo = [r for r in runs if not db.execute("SELECT 1 FROM policy_runs WHERE ref = ? AND workspace = ? AND ended = ?", (r["ref"], r["workspace"], r["ended"])).fetchone()]
        done, verdicts, errors, last_ok = 0, {}, [], None
        for r in todo[: int(self.cfg["per_pass"])]:
            wf_run = r["ref"].split("/", 1)[1]
            rec = self.record(r["workspace"], wf_run)
            if rec is None:
                errors.append(r["ref"])
                break  # the cursor stays before an unread run: it is retried next pass
            self.index_links(m, rec, now)
            v = judge_delivery(rec, self.links_for(m, uid_of(rec)))
            verdicts[v["verdict"]] = verdicts.get(v["verdict"], 0) + 1
            if v["verdict"] != "expected" or v.get("open"):
                ob = v.get("expected") or {}
                self.keep(m, "missing-review", uid_of(rec), r["workspace"], wf_run, f"delivery:{ob.get('id', 'none')}@{rec.get('seq')}", v, now)
            db.execute("INSERT INTO policy_runs (ref, workspace, uid, ended, checked, verdict, why) VALUES (?,?,?,?,?,?,?) ON CONFLICT(ref) DO UPDATE SET workspace=excluded.workspace, uid=excluded.uid, ended=excluded.ended, checked=excluded.checked, verdict=excluded.verdict, why=excluded.why",
                       (r["ref"], r["workspace"], uid_of(rec), r["ended"], now, v["verdict"], v["why"][:500]))
            done += 1
            last_ok = r["ended"]
        rest = len(todo) - done
        if rest == 0 and not errors and not unreadable:
            cursor = runs[-1]["ended"] if runs else since
        else:
            cursor = last_ok
        if cursor:
            db.execute("INSERT INTO kv (key, value) VALUES ('finished_cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", (cursor,))
        cov = {"since": since, "listed": len(runs), "checked": done, "left": rest, "unreadable": unreadable, "errors": errors, "verdicts": verdicts, "cursor": cursor}
        m.store.event(None, "policy-pass", {"what": "finished", **cov})
        return cov

    # ---- findings and incidents ----

    def keep(self, m, kind: str, uid: str, ws: str, ref: str, occurrence: str, v: dict, now: float) -> None:
        db = m.store.db
        key = wc.incident_id(uid, FAMILY, occurrence)
        row = db.execute("SELECT * FROM policy_findings WHERE key = ?", (key,)).fetchone()
        exp, obs = json.dumps(v.get("expected"), ensure_ascii=False, default=str), json.dumps(v.get("observed"), ensure_ascii=False, default=str)
        if row is None:
            db.execute("INSERT INTO policy_findings (key, kind, uid, workspace, ref, occurrence, verdict, why, expected, observed, first_seen, last_seen) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                       (key, kind, uid, ws, ref, occurrence, v["verdict"], v["why"], exp, obs, now, now))
            m.store.event(None, "policy-finding", {"key": key, "kind": kind, "ref": f"{ws} {ref}", "occurrence": occurrence, "verdict": v["verdict"], "why": v["why"][:400]})
        else:
            if row["verdict"] != v["verdict"]:
                m.store.event(row["incident"], "policy-reclassified", {"key": key, "from": row["verdict"], "to": v["verdict"], "why": v["why"][:400]})
            db.execute("UPDATE policy_findings SET verdict = ?, why = ?, expected = ?, observed = ?, last_seen = ? WHERE key = ?", (v["verdict"], v["why"], exp, obs, now, key))
        if v["verdict"] == "confirmed":
            self.open_incident(m, kind, uid, ws, ref, occurrence, v, now)

    def open_incident(self, m, kind: str, uid: str, ws: str, ref: str, occurrence: str, v: dict, now: float) -> None:
        iid = wc.incident_id(uid, FAMILY, occurrence)
        db = m.store.db
        if m.store.incident(iid) is not None:
            return  # one incident per occurrence, however often it is observed
        evidence = {"expected": v.get("expected"), "observed": v.get("observed"), "uncovered": v.get("uncovered"), "why": v["why"]}
        with m.store.tx():
            if m.store.incident(iid):
                return
            db.execute("INSERT INTO incidents (id, uid, workspace, ref, family, episode, kind, condition, state, first_suspected, detected, updated, fact, evidence, affected, recover) "
                       "VALUES (?, ?, ?, ?, ?, ?, ?, 'policy-mismatch', 'open', ?, ?, ?, ?, ?, ?, 0)",
                       (iid, uid, ws, ref, FAMILY, occurrence, kind, now, now, now, v["why"][:1000], json.dumps(evidence, ensure_ascii=False, default=str), json.dumps(v.get("affected") or [])))
            db.execute("UPDATE policy_findings SET incident = ? WHERE key = ?", (iid, iid))
            m.store.event(iid, "opened", {"condition": "policy-mismatch", "kind": kind, "fact": v["why"][:400], "occurrence": occurrence})
        self.log(f"policy incident {iid} opened: {ws} {ref} {kind} — {v['why'][:200]}")
        m.note(iid, f"**policy-mismatch ({kind})** — {ws} {ref} (`{uid}`)\n\n{v['why']}", "opened")

    def submit(self, m, inc, n: int, now: float) -> None:
        """Journal, then submit to the recovery role's workflow through WFE (`agdev core submit`, receipt per incident and n)."""
        rec_cfg = m.s.recovery or {}
        workflow = rec_cfg.get("workflow")
        if not workflow:
            if not inc["escalated"]:
                m.tell_owners(inc["id"], f"**Observer: policy-mismatch — {inc['workspace']} {inc['ref']}** (incident `{inc['id']}`)\n\n{inc['fact']}\n\nNo recovery role is filled here to investigate it.", "escalated")
                m.store.update(inc["id"], escalated=now, state="escalated")
            return
        requester = str(rec_cfg.get("requester") or "Observer")
        key = f"{inc['id']}:{n}"
        receipt = f"submission:{requester}:{key}"
        db = m.store.db
        with m.store.tx():
            if not db.execute("SELECT 1 FROM assignments WHERE incident = ? AND n = ?", (inc["id"], n)).fetchone():
                db.execute("INSERT INTO assignments (incident, n, recipient, journaled, outbox, state, route, receipt) VALUES (?, ?, ?, ?, NULL, 'requested', 'wfe', ?)", (inc["id"], n, workflow, now, receipt))
                m.store.event(inc["id"], "assigned", {"n": n, "recipient": workflow, "route": "wfe", "receipt": receipt})
                m.store.update(inc["id"], state="assigned")
        a = db.execute("SELECT * FROM assignments WHERE incident = ? AND n = ?", (inc["id"], n)).fetchone()
        if a["submitted"] is not None:
            return
        argv = [*m.s.wfe, "submit", "--json", "--requester", requester, "--workflow", str(workflow), "--key", key, "--text-file", "-",
                "--about", f"incident {inc['id']} assignment {n} (review policy)", "--subject", f"{inc['workspace']}:{inc['ref']}",
                *(["--workspace", str(rec_cfg["workspace"])] if rec_cfg.get("workspace") else [])]
        try:
            proc = subprocess.run(argv, input=request_text(inc), capture_output=True, text=True, timeout=180)
            res = json.loads(proc.stdout or "{}") if proc.stdout.strip().startswith("{") else {}
            error = None if proc.returncode == 0 and res.get("ok") else (res.get("error") or proc.stderr.strip() or proc.stdout.strip() or f"exit {proc.returncode}")[:400]
        except Exception as e:  # noqa: BLE001 - retried next look
            res, error = {}, f"agdev core submit could not run: {e}"[:400]
        if error is None:
            db.execute("UPDATE assignments SET submitted = ?, run = ?, submit_error = NULL, acknowledged = coalesce(acknowledged, ?), acknowledged_by = coalesce(acknowledged_by, ?), state = 'acknowledged' WHERE id = ?",
                       (now, res.get("uid"), now, res.get("uid"), a["id"]))
            m.store.event(inc["id"], "submitted", {"n": n, "receipt": receipt, "run": res.get("uid"), "duplicate": bool(res.get("duplicate"))})
            m.store.update(inc["id"], state="recovering")
            m.note(inc["id"], f"WFE bound the investigation to `{res.get('workflow')}/{res.get('run')}` (receipt `{receipt}`).", f"ack-{n}")
            self.log(f"policy incident {inc['id']}: submitted ({receipt} -> {res.get('uid')}{', known' if res.get('duplicate') else ''})")
        elif error != a["submit_error"]:
            db.execute("UPDATE assignments SET submit_error = ? WHERE id = ?", (error, a["id"]))
            m.store.event(inc["id"], "submit-failed", {"n": n, "receipt": receipt, "error": error})
            self.log(f"policy incident {inc['id']}: not submitted yet ({error}); retried next look")

    def follow(self, m, now: float) -> None:
        """Every open policy incident: submit what is owed, then verify from its source records."""
        for inc in m.store.open_incidents():
            if inc["family"] != FAMILY:
                continue
            rows = m.store.assignments(inc["id"])
            if not rows:
                self.submit(m, inc, 1, now)
            elif rows[-1]["submitted"] is None and rows[-1]["closed"] is None:
                self.submit(m, inc, int(rows[-1]["n"]), now)
            self.verify(m, m.store.incident(inc["id"]), now)

    def verify(self, m, inc, now: float) -> None:
        rec = self.record(inc["workspace"], inc["ref"])
        if rec is None:
            return  # unreadable: nothing is concluded
        if uid_of(rec) != inc["uid"]:
            return  # another run under the same name: nothing concluded about ours
        ev = json.loads(inc["evidence"] or "{}")
        if inc["kind"] == "cycle-wait":
            self.verify_wait(m, inc, rec, ev, now)
        else:
            self.verify_delivery(m, inc, rec, now)

    def verify_wait(self, m, inc, rec: dict, ev: dict, now: float) -> None:
        obs = ev.get("observed") or {}
        req = str(obs.get("request") or "")
        node = obs.get("node")
        nstate = ((rec.get("nodes") or {}).get(node) or {}).get("state") if node else None
        if rec.get("cancelled"):
            return self.close(m, inc, "cancelled", {"why": "the run was cancelled", "seq": rec.get("seq")}, now)
        if req.startswith("question:"):
            q = (rec.get("questions") or {}).get(req.rsplit("/", 1)[-1]) or {}
            if q.get("withdrawn"):
                if nstate in ("running", "completed") or (rec.get("execution") or {}).get("state") == "completed":
                    return self.close(m, inc, "corrected", {"why": f"the question was withdrawn ({(q.get('withdrawn') or {}).get('by')}: {str((q.get('withdrawn') or {}).get('reason'))[:200]}) and {node} went on ({nstate})", "seq": rec.get("seq"), "question": q.get("withdrawn")}, now)
                self.mark(m, inc, "withdrawn-not-progressed", f"the question was withdrawn; {node} is {nstate}", now)
                return
            if q.get("answers"):
                if any(not is_agent(a.get("from")) for a in q.get("answers") or []):
                    return self.close(m, inc, "person-answered", {"why": "the person answered the question themselves", "seq": rec.get("seq")}, now)
        elif req.startswith("review:"):
            r = (rec.get("reviews") or {}).get(req.rsplit("/", 1)[-1]) or {}
            if r.get("state") in DECIDED or r.get("state") == "cancelled":
                return self.close(m, inc, "person-decided" if r.get("state") != "cancelled" else "cancelled", {"why": f"the round is {r.get('state')}", "seq": rec.get("seq")}, now)
            if nstate == "completed":
                return self.close(m, inc, "corrected", {"why": f"{node} completed without the person's decision", "seq": rec.get("seq")}, now)

    def verify_delivery(self, m, inc, rec: dict, now: float) -> None:
        # Fresh links: the runs whose rounds name this run (open ones may have been decided since), and any run a
        # follow-up was recorded under (`policy-followup` events).
        seen: set[tuple[str, str]] = set()
        for x in self.links_for(m, inc["uid"]):
            head = str(x["review"]).split("#")[0]
            if head.count("/") == 2 and x["state"] not in DECIDED:
                proj, wf, run = head.split("/", 2)
                seen.add((proj, f"{wf}/{run}"))
        seen.update(self._mentioned_runs(m, inc["id"]))
        for ws, wf_run in sorted(seen):
            other = self.record(ws, wf_run)
            if other:
                self.index_links(m, other, now)
        v = judge_delivery(rec, self.links_for(m, inc["uid"]))
        if v["verdict"] == "confirmed":
            return
        if v.get("open"):
            self.mark(m, inc, "review-offered", "review now offered: " + ", ".join(f"{o['review']} ({o['state']})" for o in v["open"]), now)
            return
        self.close(m, inc, "reviewed", {"why": v["why"], "seq": rec.get("seq")}, now)

    def _mentioned_runs(self, m, iid: str) -> list[tuple[str, str]]:
        """Runs a follow-up names in the incident's events (`policy-followup`), recorded by `wfe`/warden via Observer's
        reading of the investigation run, or by hand."""
        out = []
        for (d,) in m.store.db.execute("SELECT detail FROM events WHERE incident = ? AND kind = 'policy-followup'", (iid,)).fetchall():
            try:
                x = json.loads(d)
                out.append((x["workspace"], x["ref"]))
            except (ValueError, KeyError):
                pass
        return out

    def mark(self, m, inc, kind: str, what: str, now: float) -> None:
        if not m.store.db.execute("SELECT 1 FROM events WHERE incident = ? AND kind = ? AND detail LIKE ?", (inc["id"], f"policy-{kind}", f"%{what[:60]}%")).fetchone():
            m.store.event(inc["id"], f"policy-{kind}", {"what": what})
            m.note(inc["id"], f"{kind}: {what}", f"{kind}-{int(now)}")
            if inc["state"] != "verifying":
                m.store.update(inc["id"], state="verifying")

    def close(self, m, inc, outcome: str, evidence: dict, now: float) -> None:
        m.close(inc, outcome, evidence, now)


def request_text(inc) -> str:
    ev = json.loads(inc["evidence"] or "{}")
    exp, obs = ev.get("expected") or {}, ev.get("observed") or {}
    ws, ref = inc["workspace"], inc["ref"]
    lines = [f"Review policy finding for incident `{inc['id']}` ({inc['kind']}).", "",
             f"**Run:** `{ref}` in workspace `{ws}` (uid `{inc['uid']}`).", f"**Finding:** {ev.get('why') or inc['fact']}", "",
             "Expected (from the records at the time):", f"```json\n{json.dumps(exp, ensure_ascii=False, indent=1, default=str)[:2500]}\n```",
             "Observed:", f"```json\n{json.dumps(obs, ensure_ascii=False, indent=1, default=str)[:2500]}\n```"]
    if inc["kind"] == "cycle-wait":
        lines += ["", "This is a **cycle-wait**: read `agent/incidents.md` *Review policy: an ordinary cycle waits on the person* before acting.",
                  f"Reread now, immediately before any action: `agdev core run show {ref} --workspace {ws} --history`, the cycle's own run (`input.cycle.via` or the task's open cycle run), "
                  "the person's requests (`curl -s http://127.0.0.1:8098/api/person/requests?maxAge=0`) and signaller's task. A later answer, a correction or an owner's pause changes what is right.",
                  "Resolved when the affected work actually progresses (the node goes on) without the person's routine feedback, or the person decided anyway; "
                  "a legitimate round, a person-only operation and a paused task stay as they are."]
    else:
        lines += ["", "This is a **missing-review**: read `agent/incidents.md` *Review policy: a one-off result without its review* before acting.",
                  f"Reread now: `agdev core run show {ref} --workspace {ws} --history` (obligations, presentations, reviews) and the person's requests. "
                  "Unreviewed result revisions: " + ", ".join(f"{u.get('presentation')} \"{u.get('title')}\" revision {str(u.get('revision'))[:19]}" for u in ev.get("uncovered") or []) + ".",
                  "Resolved in two stages: **review offered** (a round naming that exact revision is open for the person and listed in aghangout's あなたの対応待ち), then **person decided** (approved or changes requested). "
                  "Never prepare a second round for the same revision, and never decide it for the person."]
    lines += ["", "You never answer for the person, approve, or ask the person again about something already waiting for them."]
    return "\n".join(lines)
