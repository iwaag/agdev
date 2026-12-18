"""The recovery path: an incident becomes a request to a recovery agent.

observer p3 step 4 (`docs/workflow.md`, *Recovery path*). For an open
incident of a recoverable family (`attempt`, `continuation`, `publication`,
`integration`) on a run that is not itself a recovery run:

1. **Journal, then send.** An assignment row (`n` ≤ `max_assignments`) and
   its outbox post are written together; the post goes out through
   `wfpost` (owed → sending → sent, looked for by its marker before any
   repeat). The post opens a `request-<incident>` topic in the recovery
   workflow's channel; WFE's intake turns it into a recovery run (input
   kind `request`, requester Observer) — the durable intake and wakeup path.
2. **Acknowledged** = a recovery run exists whose input is that post.
   **Performed** = the target run's history has `run.recover` naming the
   incident. **Restored** = a later observation shows the run's agent
   reporting work after the recovery (or the run completed). A sent post,
   a new PID or a promise is none of these.
3. **Bounds.** A second assignment only when the first was never taken up
   within `ack_timeout`, or its run ended without acting; after the last,
   the owners are told. A recovery run that ends without `run.recover` is a
   hand-off to a person (its report says why). While the executor is down
   nothing is assigned — a recovery run would need it.

Nothing here changes a run: the recovery agent decides and WFE validates.

cluster_teamwork p4: **submitted through WFE** (since p5 the only route).
Step 1 is: the assignment row is journaled with its receipt
`submission:<requester>:<incident>:<n>`, then submitted with `agdev core submit`
(WFE's own durable, idempotent request intake — no post). **Acknowledged** =
the run WFE bound to that receipt (submitting again returns the same run; a
deliberate later assignment has the next `n`, a receipt of its own, and names
the earlier one). A WFE that cannot be reached leaves the submission pending
(retried each look, never a new run); if it stays pending past `ack_timeout`
the owners are told. Incident notes and owner messages (`wfpost`) are
notices, never the trigger or the acknowledgement. An assignment journaled
by the retired Zulip route (`route` unset) that is still open is closed as
`retired-route` and the next assignment is submitted through WFE.
"""

from __future__ import annotations

import json
import re
import subprocess
import time
import tomllib
from pathlib import Path
from typing import Any, Callable

from . import wfclassify as wc

#: The run agent's reports that show work after a recovery (a recorded failure is a hand-off to the person).
WORK_OPS = ("node.progress", "node.complete", "question.ask", "node.wait", "artifact.attach", "node.fail", "presentation.register")

#: The recovery workflow is configuration only (`[recovery] workflow`, rendered from the recovery role, summoner p2).
#: Node types an agent performs (core shared/model.ts); talk, workflow__talk and review are a person's.
AGENT_NODE_TYPES = ("study", "do", "delegate")
#: How a rule's action ends badly (its agreement's review): continued and interrupted again, held, or left to a person.
BAD_RULE_OUTCOMES = ("interrupted-again", "held", "manual", "handed-off", "stuck", "no-action")

DEFAULTS = {"ack_timeout": 1800.0, "max_assignments": 2, "verify_timeout": 3600.0, "requester": "Observer"}


def request_text(inc, f: wc.Finding, n: int, seen: str | None = None) -> str:
    ev = f.evidence or {}
    attempts = ev.get("attempts") or {}
    last = attempts.get("last") or {}
    log = ev.get("log") or {}
    proc = ev.get("process") or {}
    ws, ref = inc["workspace"], inc["ref"]
    lines = [
        f"Recovery request for incident `{inc['id']}`{f' (assignment {n})' if n > 1 else ''}.",
        "",
        f"**Run:** `{ref}` in workspace `{ws}` (uid `{inc['uid']}`).",
        f"**Observed:** {f.condition} — {f.fact}",
        f"**First suspected:** {time.strftime('%Y-%m-%d %H:%M:%S %Z', time.localtime(float(inc['first_suspected'])))}.",
        "",
        "Evidence (from `agdev core observe`):",
        f"- hold: {json.dumps(ev.get('hold'), ensure_ascii=False)}",
        f"- the attempt that ended: `{last.get('id')}` — {last.get('outcome')}: {last.get('detail')}",
        f"- its process: alive={proc.get('alive')}, exit={proc.get('exit')}, signal={proc.get('signal')}",
        f"- its session log: last write {log.get('last')}, turns {log.get('turns')}, the harness ended the session: {json.dumps(log.get('ended'))}, background tasks stopped with it: {log.get('backgroundStopped')}",
        f"- the agent's last report: {json.dumps(ev.get('progress'), ensure_ascii=False)}",
        *session_lines(ev, ref, ws),
        f"- running nodes: {ev.get('active')}; ready: {ev.get('ready')}; earlier recoveries: {len(ev.get('recoveries') or [])}",
        *cause_lines(ev),
        *([seen] if seen else []),
        *delegation_lines(ev),
        f"- unpublished checkpoints / integration: {json.dumps(ev.get('publication'))} / {json.dumps(ev.get('integration'))}",
        "",
        "**To resolve:** can this run's work continue safely from where its record stands? Look before deciding:",
        f"the run's record and history (`agdev core run show {ref} --workspace {ws} --history`), its attempts, process and log "
        f"(`agdev core exec status {ref} --workspace {ws}`), its own working copy and what is uncommitted there (`agdev core runs index --workspace {ws}`), "
        "and any effect outside Git the attempt may have caused. Git history cannot prove that an external operation did not happen.",
        "",
        "Then do one of:",
        f"- continue it: `agdev core run recover {ref} --workspace {ws} --incident {inc['id']} --attempt {(f.episode if inc['family'] == 'attempt' else last.get('id')) or 'none'} --reason \"<what you checked>\"` (see `agdev core run help recover`);",
        "- repair what stops it (a failed publication: `agdev core exec publish <checkpoint>`; an executor problem: say so) and say what you did;",
        "- or leave it to a person: say in your report what they must decide (a scope change, an external effect that may have happened).",
        "",
        "You never resume a person's hold, accept a result, answer a question for the person, or change the run's plan.",
    ]
    return "\n".join(lines)


def delivery_request_text(inc, f: wc.Finding, n: int) -> str:
    """A delivery incident's request (fixes/stall p2): both runs, the blocking receipt, the item and the inspection
    command; the repair is the one `inspect` allows, then stop."""
    ev = f.evidence or {}
    facts = ev.get("facts") or {}
    j = facts.get("journal") or {}
    seqs = ev.get("seqs") or {}
    ws, ref, d, item = inc["workspace"], inc["ref"], ev.get("id"), ev.get("item")
    qtext = f" (question {facts.get('question')}, event {facts.get('questionEvent')})" if facts.get("question") else ""
    return "\n".join([
        f"Delivery incident `{inc['id']}`{f' (assignment {n})' if n > 1 else ''}: a transfer between two runs stopped.",
        "",
        f"**Parent:** `{ref}` in workspace `{ws}` (uid `{ev.get('parent')}`), delegation `{d}` (`{ev.get('delegation')}`) to {ev.get('target')}.",
        f"**Child:** `{ev.get('child')}`.",
        f"**Item:** `{item}`{qtext}; blocking receipt `{facts.get('receipt')}`.",
        f"**Observed:** {f.condition} ({f.kind}) — {f.fact}",
        f"**First suspected:** {time.strftime('%Y-%m-%d %H:%M:%S %Z', time.localtime(float(inc['first_suspected'])))}; records at parent seq {seqs.get('parent')}, child seq {seqs.get('child')}.",
        f"- journal: {j.get('state')}, attempts {j.get('attempts')}, code {j.get('code')}, first blocked {j.get('firstBlocked')}, relay {j.get('relay')}",
        f"- the child: {json.dumps(facts.get('application'))}, take-up {json.dumps(facts.get('takeUp'))}; the parent was told: {json.dumps(facts.get('outcome'))}",
        *([f"- waiting behind it: {', '.join(ev.get('blocked') or [])}"] if ev.get("blocked") else []),
        "",
        "Read `agent/incidents.md` *Delivery incidents* before acting. Then:",
        f"1. `agdev core delegate inspect {ref} {d} --item {item} --workspace {ws}` — the evidence now and the one repair it allows.",
        f"2. If it allows one: `agdev core delegate repair {ref} {d} --workspace {ws} --item {item} --incident {inc['id']} --reason \"<what you checked>\" "
        f"--child <child uid> --receipt <receipt> --parent-seq <n> --child-seq <n>` with the values `inspect` printed.",
        "3. Stop. Complete `investigate` with the repair receipt and its outcome (or why nothing fits). Observer verifies from a later observation.",
        "",
        "You never answer for the parent or a person, write a corrected answer, run `delegate sync --retry`, lift a hold or resume a run, or publish anything.",
    ])


def transfer_request_text(inc, f: wc.Finding, n: int) -> str:
    """A worker-transfer incident's request (agdev ch-0012 p4): the run, the transfer and its phase entry, the missing
    effect, the clock, the inspection command; the one guarded repair inspection allows, once, then stop."""
    ev = f.evidence or {}
    st = ev.get("store") or {}
    clk = ev.get("clock") or {}
    ws, ref = inc["workspace"], inc["ref"]
    cp = st.get("checkpoint") or {}
    jobs = ", ".join(f"{j.get('id')} {j.get('state')} {j.get('receipt')}" for j in st.get("jobs") or []) or "none"
    return "\n".join([
        f"Worker-transfer incident `{inc['id']}`{f' (assignment {n})' if n > 1 else ''}: a move of a run's work to another worker stopped.",
        "",
        f"**Run:** `{ref}` in workspace `{ws}` (uid `{ev.get('run')}`).",
        f"**Transfer:** `{ev.get('transfer')}` ({ev.get('id')}), phase {ev.get('phase')} since seq {(ev.get('entered') or {}).get('seq')} ({(ev.get('entered') or {}).get('at')}), generation {ev.get('generation')}, placement {ev.get('revision')}.",
        f"**Missing effect:** {f.condition} — {f.fact}",
        f"**Clock:** from {clk.get('start')} (grace {clk.get('grace')} s; phase age {clk.get('phaseAgeSeconds')} s). Expected proof: {ev.get('proof') or 'a later observation'}.",
        f"- source checkpoint: {cp.get('id')} {cp.get('state')} ({cp.get('mode')}){' — ' + str(cp.get('error')) if cp.get('error') else ''}; index: {json.dumps(st.get('index'))}",
        f"- decision: {json.dumps(st.get('decision'))}; jobs: {jobs}; destination attempt: {json.dumps(st.get('attempt'))}",
        "",
        "Read `agent/incidents.md` *Worker-transfer incidents* before acting. Then:",
        f"1. `agdev core run transfer-inspect {ref} --workspace {ws}` — the evidence now and the one repair it allows (or why none).",
        f"2. If it allows one: `agdev core run transfer-repair {ref} --workspace {ws} --incident {inc['id']} --effect <effect> --transfer <uid> --phase-seq <n> --generation <n> --revision <rev> --reason \"<what you checked>\"` "
        "with the values `transfer-inspect` printed. Request it once.",
        "3. Stop. Complete `investigate` with the repair receipt and its outcome (or why nothing fits). Observer verifies the effect from a later observation; the destination's take-up is followed apart.",
        "",
        "You never start the node yourself, assign or start the run by hand, approve or refuse for coordination, accept an unverified copy, retarget, "
        "lift a person's hold, write an instruction to the run or create a new run. A hold left by the transfer's destination (`transfer-untaken`) is an ordinary recovery (`agdev core run recover`), not this repair.",
    ])


def cleanup_request_text(inc, f: wc.Finding, n: int) -> str:
    """A cleanup incident's request (fixes/stall p6): the worker, the instance (handle, launch, revision), its owner,
    what is due, the inspection command; the one guarded repair inspection allows, requested once, then stop."""
    ev = f.evidence or {}
    ow = ev.get("owner") or {}
    insp = ev.get("inspection") or {}
    w, h = ev.get("worker"), ev.get("handle")
    return "\n".join([
        f"Cleanup incident `{inc['id']}`{f' (assignment {n})' if n > 1 else ''}: a managed process was not cleaned up.",
        "",
        f"**Instance:** `{w}/{h}`, launch `{ev.get('launch')}`, revision {ev.get('revision')} ({ev.get('scope')}, {ev.get('state')}).",
        f"**Owner run:** `{inc['ref']}` in workspace `{inc['workspace']}` (uid `{ev.get('runUid')}`), node {ow.get('node')}, attempt {ow.get('attempt')}.",
        f"**Observed:** {f.condition} — {f.fact}",
        f"- stop due: {json.dumps(ev.get('stop'))}; ownership in the scan: {json.dumps(ev.get('ownership'))}",
        f"- work: {json.dumps(ev.get('work'))}; cleanup: {json.dumps(ev.get('cleanupNow'))}; repair so far: {json.dumps(ev.get('repair'))}",
        f"- inspection {insp.get('at')} (generation {insp.get('generation')}), evidence {ev.get('evidence')}",
        "",
        "Read `agent/incidents.md` *Cleanup incidents* before acting. Then:",
        f"1. `agdev core process inspect {w} {h}` — the evidence now, and the one repair it allows or what blocks it.",
        f"2. If it allows one: `agdev core process repair {w} {h} --launch <launch> --expect-revision <revision> --incident {inc['id']} --reason \"<what you checked>\"` "
        "with the values `inspect` printed. Request it once.",
        "3. Stop. Complete `investigate` with the receipt and what the worker reported (or why nothing fits). Observer verifies from a later inspection of the same launch.",
        "",
        "You never kill a PID, send a signal, run a shell on the worker, stop another instance, lift a hold, restart a job, change a result or start the work again. "
        "A protected durable job, a held run, a live attempt process and a service are respected: `inspect` says so and you stop there.",
    ])


def cause_lines(ev: dict) -> list[str]:
    """The hold's structured cause and the run's recent ends (project_migration p8 ex1)."""
    hold = ev.get("hold") or {}
    out = []
    short = wc.cause_text(hold.get("cause"))
    if short:
        out.append(f"- why it is held, in short: {short} (cause `{json.dumps(hold.get('cause'), ensure_ascii=False)}`)")
    ends = (ev.get("attempts") or {}).get("ends") or []
    if len(ends) > 1:
        out.append("- recent attempt ends: " + "; ".join(f"`{e.get('attempt')}` {e.get('outcome')}{_cause_suffix(e)}{', recovered' if e.get('recovered') else ''}" for e in ends))
    return out


def seen_line(db, inc, f: wc.Finding) -> str | None:
    """How often this cause was seen before, for this workflow and anywhere, and how those incidents ended
    (controllable_run p3): one query on the incidents table, no counter of its own."""
    ev = f.evidence or {}
    code = ((ev.get("hold") or {}).get("cause") or {}).get("code")
    if not code:
        return None
    workflow = str(inc["ref"]).split("/")[0]
    rows = db.execute("SELECT workspace, ref, outcome FROM incidents WHERE id != ? AND state = 'closed' AND json_extract(evidence, '$.hold.cause.code') = ?",
                      (inc["id"], code)).fetchall()
    def ends(rs) -> str:
        c: dict[str, int] = {}
        for r in rs:
            c[r["outcome"] or "open"] = c.get(r["outcome"] or "open", 0) + 1
        return ", ".join(f"{k} {v}" for k, v in sorted(c.items(), key=lambda kv: -kv[1]))
    here = [r for r in rows if r["workspace"] == inc["workspace"] and str(r["ref"]).split("/")[0] == workflow]
    same = [r for r in here if r["ref"] == inc["ref"]]
    parts = [f"`{code}` seen before in {len(rows)} closed incident{'s' if len(rows) != 1 else ''} ({ends(rows) or 'none'})"]
    parts.append(f"{len(here)} of them in {inc['workspace']} {workflow} ({ends(here) or 'none'})")
    if same:
        parts.append(f"{len(same)} on this run ({ends(same)})")
    return "- seen before (Observer's incidents): " + "; ".join(parts) + ". agent/incidents.md says what has resolved it."


def delegation_lines(ev: dict) -> list[str]:
    """The parent's delegations by identity: each child, where it stands,
    the facts not taken up and those not relayed (project_migration p8 ex1)."""
    out = []
    for d in ev.get("delegations") or []:
        child = d.get("child") or {}
        pending = ", ".join(f"{p.get('type')} #{p.get('n')}" for p in d.get("pending") or []) or "none"
        unrelayed = ", ".join(f"{u.get('type')} (child seq {u.get('childSeq')})" for u in d.get("unrelayed") or []) or "none"
        who = f"child `{child.get('uid')}` ({child.get('workspace')} {child.get('ref')}): {child.get('situation')}{', held ' + str(child.get('hold')) if child.get('hold') else ''}" if child else f"no child yet ({d.get('problem') or 'request delivery: ' + str((d.get('delivery') or {}).get('state'))})"
        out.append(f"- delegation `{d.get('uid')}` (node {d.get('node')} → {d.get('target')}, {d.get('state')}): {who}; not taken up: {pending}; not yet relayed: {unrelayed}")
    if out:
        out.append("- a child is a run of its own: its interruptions are its incidents; never dispatch a replacement child or repeat its work from here")
    return out


def session_lines(ev: dict, ref: str, ws: str) -> list[str]:
    """The run's session facts for the recovery agent (agent_session p1).
    Under `run` a continued run resumes its retained conversation with your
    finding in its brief; when that conversation should not be carried on,
    it can be retired first."""
    ses = ev.get("session") or {}
    if not ses:
        return []
    cur = ses.get("current") or {}
    attempt_session = (ev.get("process") or {}).get("session") or {}
    out = [f"- session policy `{ses.get('policy')}`; the ended attempt ran in session `{attempt_session.get('id')}`"
           f" ({'resumed' if attempt_session.get('resumed') else 'new'}); the run's current session: `{cur.get('id')}` over {len(cur.get('attempts') or [])} attempt(s)"]
    if ses.get("policy") == "run" and cur.get("mismatch"):
        # agent_session p1 ex1: the harness reported another conversation than
        # the one the attempt was launched in; the host stopped the attempt.
        out.append(f"- that session is UNVERIFIED: the harness reported `{cur.get('attached')}` instead of `{cur.get('id')}`, so the execution host stopped the attempt. "
                   f"Continuing is refused until it is retired; look at the run and what that attempt did first, then "
                   f"`agdev core run session {ref} --workspace {ws} --retire --reason \"<what you found>\" --by <you>` — the next attempt starts a new session from the records")
    elif ses.get("policy") == "run":
        out.append(f"- continuing resumes that conversation (unless its configuration changed or it is missing on the host); "
                   f"if it should not be carried on (a resume keeps failing, or it holds a wrong belief), retire it first: "
                   f"`agdev core run session {ref} --workspace {ws} --retire --reason \"<why>\" --by <you>` — the next attempt then starts a new session from the records")
    return out



def rule_request(agreement: str, what: str, actions: int, bad: int, threshold: int) -> dict:
    """ensure_notification p3: the person's request for an agreed rule's review (its agreement asks for it after
    `review_after` actions) or for its renewal after it was switched off (`bad_limit`). Identity: the agreement and the
    occurrence (the threshold reached); the alert to the owners stays separate."""
    slug = re.sub(r"[^a-z0-9._-]+", "-", agreement.lower()).strip("-")[:40] or "rule"
    text = (f"Review the agreed recovery rule `{agreement}`: it acted {actions} times ({bad} ended badly), the review its agreement asks for. Rerun its evidence (warden discuss-automation) and keep, change or delete its entry in automation.toml."
            if what == "review" else
            f"Renew or delete the agreed recovery rule `{agreement}`: it ended badly {bad} times in {actions} actions and was switched off. Every incident goes to the recovery agent until then (warden discuss-automation).")
    return {"id": f"manual:rule-{slug}-{what}-{threshold}", "text": text,
            "why": "the automation agreement is the person's: its review and renewal were reserved to them when it was agreed",
            "basis": "reserved", "evidence": [f"automation.toml [{agreement}] ({'review_after' if what == 'review' else 'bad_limit'} {threshold})", f"Observer rule-{what} after {actions} actions"],
            "needs": "close it with the outcome of the review (agdev core person request close)", "blocks": [f"rule {agreement}"],
            "receipt": f"observer:rule-{what}:{agreement}:{threshold}"}

class Recoverer:
    def __init__(self, cfg: dict[str, Any], log: Callable[[str], None] = print):
        self.cfg = {**DEFAULTS, **(cfg or {})}
        self.log = log

    @property
    def workflow(self) -> str:
        return str(self.cfg["workflow"])

    # ---- WFE submission (cluster_teamwork p4) ----------------------------------------------

    def receipt_of(self, iid: str, n: int) -> tuple[str, str]:
        key = f"{iid}:{n}"
        return key, f"submission:{self.cfg['requester']}:{key}"

    def _submitted_run(self, doc: dict, a) -> dict | None:
        """The run WFE bound to the assignment's receipt (by uid, else by its input's source)."""
        if a["run"]:
            rr = self._recovery_run_by_uid(doc, a["run"])
            if rr is not None:
                return rr
        for r in doc.get("runs") or []:
            src = ((r.get("input") or {}).get("source") or {})
            if src.get("kind") == "submission" and src.get("receipt") == a["receipt"]:
                return r
        return None

    def submit(self, m, a, inc, f: wc.Finding, now: float) -> bool:
        """Submit (or submit again) one assignment; the same receipt is the same run."""
        iid, n = inc["id"], int(a["n"])
        key, receipt = self.receipt_of(iid, n)
        about = f"incident {iid} assignment {n}" + (f" (after {self.receipt_of(iid, n - 1)[1]})" if n > 1 else "")
        # fixes/run-status-gaps: the run it is about, so that run reads "Recovering" while this one is open.
        argv = [*m.s.wfe, "submit", "--json", "--requester", str(self.cfg["requester"]), "--workflow", self.workflow, "--key", key, "--text-file", "-", "--about", about,
                "--subject", f"{inc['workspace']}:{inc['ref']}",
                *(["--workspace", str(self.cfg["workspace"])] if self.cfg.get("workspace") else [])]
        try:
            text = (delivery_request_text(inc, f, n) if inc["family"] == "delivery" else cleanup_request_text(inc, f, n) if inc["family"] == "cleanup"
                    else transfer_request_text(inc, f, n) if inc["family"] == "transfer" else request_text(inc, f, n, _seen(m, inc, f)))
            proc = subprocess.run(argv, input=text, capture_output=True, text=True, timeout=180)
            out = json.loads(proc.stdout or "{}") if proc.stdout.strip().startswith("{") else {}
            error = None if proc.returncode == 0 and out.get("ok") else (out.get("error") or proc.stderr.strip() or proc.stdout.strip() or f"exit {proc.returncode}")[:400]
        except Exception as e:  # noqa: BLE001 - a WFE that cannot be reached leaves it pending
            out, error = {}, f"agdev core submit could not run: {e}"[:400]
        if error is None:
            m.store.db.execute("UPDATE assignments SET submitted = ?, run = ?, submit_error = NULL, acknowledged = coalesce(acknowledged, ?), acknowledged_by = coalesce(acknowledged_by, ?), state = CASE WHEN state = 'requested' THEN 'acknowledged' ELSE state END WHERE id = ?",
                               (now, out.get("uid"), now, out.get("uid"), a["id"]))
            m.store.event(iid, "submitted", {"n": n, "receipt": receipt, "run": out.get("uid"), "workflow": out.get("workflow"), "ref": out.get("run"), "duplicate": bool(out.get("duplicate"))})
            if a["acknowledged"] is None:
                m.store.event(iid, "acknowledged", {"n": n, "run": out.get("uid"), "receipt": receipt})
                m.store.update(iid, state="recovering")
                m.note(iid, f"WFE bound recovery assignment {n} to `{out.get('workflow')}/{out.get('run')}` (receipt `{receipt}`).", f"ack-{n}")
            self.log(f"incident {iid}: assignment {n} submitted ({receipt} -> {out.get('uid')}{', known' if out.get('duplicate') else ''})")
            return True
        if error != a["submit_error"]:
            m.store.db.execute("UPDATE assignments SET submit_error = ? WHERE id = ?", (error, a["id"]))
            m.store.event(iid, "submit-failed", {"n": n, "receipt": receipt, "error": error})
            self.log(f"incident {iid}: assignment {n} not submitted yet ({error}); retried next look")
        return False

    def assign(self, m, inc, f: wc.Finding, n: int, now: float) -> None:
        iid = inc["id"]
        key, receipt = self.receipt_of(iid, n)
        with m.store.tx():
            if m.store.db.execute("SELECT 1 FROM assignments WHERE incident = ? AND n = ?", (iid, n)).fetchone():
                return
            m.store.db.execute("INSERT INTO assignments (incident, n, recipient, journaled, outbox, state, route, receipt) VALUES (?, ?, ?, ?, NULL, 'requested', 'wfe', ?)",
                               (iid, n, self.workflow, now, receipt))
            m.store.event(iid, "assigned", {"n": n, "recipient": self.workflow, "route": "wfe", "receipt": receipt})
        m.store.update(iid, state="assigned")
        m.note(iid, f"Asked a recovery agent ({self.workflow}, assignment {n}) through WFE: receipt `{receipt}`.", f"assigned-{n}")
        self.log(f"incident {iid}: recovery assignment {n} journaled ({receipt})")
        row = m.store.db.execute("SELECT * FROM assignments WHERE incident = ? AND n = ?", (iid, n)).fetchone()
        self.submit(m, row, inc, f, now)

    def step(self, m, doc: dict, by_uid: dict[str, wc.Finding], executor: wc.Finding | None, now: float) -> None:
        for inc in m.store.open_incidents():
            if not inc["recover"] or inc["state"] == "escalated" or inc["family"] in ("delivery", "cleanup", "transfer"):
                continue  # fixes/stall p2/p6, ch-0012 p4: delivery, cleanup and transfer incidents are assigned by their own passes
            f = by_uid.get(inc["uid"])
            if f is None or f.key != inc["id"]:
                continue  # verification decides
            if executor is not None:
                continue  # a recovery run would need the executor; its incident is told to the owners
            if f.condition == "lost-attempt":
                continue  # the record still has the attempt open: the executor ends it first (then interrupted/unknown)
            rows = m.store.assignments(inc["id"])
            if not rows:
                if self.continue_by_rule(m, inc, f, now):
                    continue
                self.assign(m, inc, f, 1, now)
                continue
            a = rows[-1]
            if a["closed"] is not None:
                continue
            if a["route"] == "rule":
                continue  # continued by an agreed rule: verification decides, as for an agent's recovery
            if a["route"] != "wfe":
                # Journaled by the retired Zulip route: nothing reads that post any more.
                self.next_or_escalate(m, inc, f, a, now, "its request was a Zulip post, a route retired in cluster_teamwork p5", "retired-route")
                continue
            self.step_submitted(m, doc, inc, f, a, now)

    def step_submitted(self, m, doc: dict, inc, f: wc.Finding, a, now: float) -> None:
        """An assignment submitted through WFE: pending until WFE binds it; then as any taken-up assignment."""
        if a["submitted"] is None:
            if self.submit(m, a, inc, f, now):
                return
            if now - float(a["journaled"]) > float(self.cfg["ack_timeout"]) and not inc["escalated"]:
                # WFE did not take the submission for that long: no new run is made; the owners are told.
                m.escalate(inc, f, now, why=f"the recovery request could not be submitted to WFE for {self.cfg['ack_timeout']:.0f} s ({a['submit_error']})")
            return
        rr = self._submitted_run(doc, a)
        if rr is not None and _finished(rr):
            self.next_or_escalate(m, inc, f, a, now, f"the recovery run {rr['identity']['workflow']}/{rr['identity']['run']} ended ({rr.get('situation')}) without continuing the run", "no-action", handoff=rr)
        elif now - float(a["acknowledged"] or a["submitted"]) > float(self.cfg["verify_timeout"]):
            self.next_or_escalate(m, inc, f, a, now, f"the recovery run took it up {self.cfg['verify_timeout']:.0f} s ago and has not acted", "stuck")

    # ---- agreed automation (controllable_run p3 ex1) ------------------------------------------

    def automation(self) -> dict[str, Any]:
        """The agreed automations in force: `automation.toml` beside Observer's settings (not rendered by the
        installer, so an agreement's setting survives an activation). Read at every look: deleting an
        entry switches it off for the next incident."""
        path = self.cfg.get("automation_file")
        if not path or not Path(str(path)).exists():
            return {}
        try:
            return tomllib.loads(Path(str(path)).read_text())
        except (OSError, tomllib.TOMLDecodeError) as e:
            self.log(f"automation: {path} not read ({e}); no rule acts")
            return {}

    def continue_by_rule(self, m, inc, f: wc.Finding, now: float) -> bool:
        """`left_ready` (agreement auto-left-ready-continue, pj-warden devdocs/automation/): a first-time
        `left-ready` interruption whose ready nodes are all an agent's is continued by `run.recover` with a
        fixed reason, recorded as the rule's, instead of a recovery request. Anything outside the agreed
        condition returns False and goes to the recovery agent as before."""
        rule = self.automation().get("left_ready") or {}
        agreement = str(rule.get("agreement") or "")
        if not agreement or inc["family"] != "attempt":
            return False
        if self._rule_off(m, agreement, rule):
            return False
        ws, ref = inc["workspace"], inc["ref"]
        blocked, ready, done = self._left_ready_blocks(m, inc, f)
        if blocked:
            if ((f.evidence or {}).get("hold") or {}).get("cause", {}).get("code") == "left-ready":
                m.store.event(inc["id"], "rule-not-applied", {"agreement": agreement, "why": blocked})
                self.log(f"incident {inc['id']}: rule {agreement} not applied ({blocked}); a recovery agent is asked")
            return False
        last = ((f.evidence or {}).get("attempts") or {}).get("last") or {}
        reason = (f"Continued by rule {agreement} (agreed by a person, warden devdocs/automation/{agreement}.md): the previous attempt "
                  f"completed {done} and exited cleanly; start {', '.join(ready)}. Do not redo completed nodes or repost anything.")
        receipt = f"rule:{agreement}:{inc['id']}"
        with m.store.tx():
            if m.store.db.execute("SELECT 1 FROM assignments WHERE incident = ? AND n = 1", (inc["id"],)).fetchone():
                return True
            m.store.db.execute("INSERT INTO assignments (incident, n, recipient, journaled, outbox, state, route, receipt) VALUES (?, 1, ?, ?, NULL, 'requested', 'rule', ?)",
                               (inc["id"], f"rule:{agreement}", now, receipt))
            m.store.event(inc["id"], "assigned", {"n": 1, "recipient": f"rule:{agreement}", "route": "rule", "receipt": receipt})
        argv = [*m.s.wfe, "run", "recover", ref, "--workspace", ws, "--incident", inc["id"], "--attempt", str(f.episode or last.get("id")),
                "--reason", reason, "--by", "observer-rule", "--json"]
        try:
            proc = subprocess.run(argv, capture_output=True, text=True, timeout=180)
            out = json.loads(proc.stdout) if proc.stdout.strip().startswith("{") else {}
            error = None if proc.returncode == 0 else (out.get("error") or proc.stderr.strip() or proc.stdout.strip() or f"exit {proc.returncode}")[:400]
        except Exception as e:  # noqa: BLE001 - not continued: the agent is asked
            out, error = {}, f"agdev core run recover could not run: {e}"[:400]
        row = m.store.db.execute("SELECT * FROM assignments WHERE incident = ? AND n = 1", (inc["id"],)).fetchone()
        if error is not None:
            m.store.db.execute("UPDATE assignments SET closed = ?, outcome = 'rule-refused', note = ? WHERE id = ?", (now, error, row["id"]))
            m.store.event(inc["id"], "assignment-closed", {"n": 1, "outcome": "rule-refused", "why": error})
            self.log(f"incident {inc['id']}: rule {agreement} could not continue it ({error}); a recovery agent is asked")
            self.assign(m, inc, f, 2, now)
            return True
        seq = out.get("seq")  # the record's sequence after the operation; verification records run.recover's own
        actor = {"by": "rule", "agreement": agreement, "recorded_by": "observer-rule"}
        m.store.db.execute("UPDATE assignments SET submitted = ?, acknowledged = ?, acknowledged_by = ?, actor = ?, state = 'performed' WHERE id = ?",
                           (now, now, f"rule:{agreement}", json.dumps(actor), row["id"]))
        m.store.event(inc["id"], "performed", {"n": 1, "seq": seq, "by": "rule", "agreement": agreement})
        m.store.update(inc["id"], state="recovering")
        m.note(inc["id"], f"Continued by rule `{agreement}` (no recovery run): `run.recover` at seq {seq}, starting {', '.join(ready)}.", "rule-1")
        self.log(f"incident {inc['id']}: continued by rule {agreement} ({ws} {ref}, ready {', '.join(ready)})")
        return True

    def _left_ready_blocks(self, m, inc, f: wc.Finding) -> tuple[str | None, list[str], str]:
        """Why the agreed condition does not hold (None when it does), the ready nodes, and the node the attempt
        completed last."""
        ev = f.evidence or {}
        done = "its last node"
        hold = ev.get("hold") or {}
        cause = (hold.get("cause") or {}).get("code")
        if cause != "left-ready":
            return f"cause {cause or 'none'}, not left-ready", [], done
        if hold.get("kind") != "interrupted" or hold.get("human") or hold.get("handoff"):
            return "the hold is not an executor's interruption", [], done
        if ev.get("active"):
            return f"nodes are running: {ev.get('active')}", [], done
        att = ev.get("attempts") or {}
        if att.get("open") or ((att.get("last") or {}).get("id") and (att.get("last") or {}).get("id") != f.episode):
            return "the interrupted attempt is not the run's latest", [], done
        proc = ev.get("process") or {}
        if proc.get("exit") not in (0, None) or proc.get("signal"):
            return f"the attempt did not exit cleanly (exit {proc.get('exit')}, signal {proc.get('signal')})", [], done
        if ev.get("recoveries"):
            return "the run has an earlier recovery", [], done
        if any(e.get("recovered") for e in att.get("ends") or []):
            return "the run has an earlier recovery", [], done
        earlier = m.store.db.execute("SELECT count(*) FROM incidents WHERE workspace = ? AND ref = ? AND id != ? AND json_extract(evidence, '$.hold.cause.code') = 'left-ready'",
                                     (inc["workspace"], inc["ref"], inc["id"])).fetchone()[0]
        if earlier:
            return "not the first left-ready interruption of this run", [], done
        pub, integ = ev.get("publication") or {}, ev.get("integration") or {}
        if pub.get("failed") or pub.get("pending") or integ.get("failed") or integ.get("refused"):
            return "an unpublished checkpoint or a failed integration", [], done
        ready = [str(n) for n in ev.get("ready") or []]
        if not ready:
            return "no node is ready", [], done
        try:
            shown = subprocess.run([*m.s.wfe, "run", "show", inc["ref"], "--workspace", inc["workspace"], "--history", "--json"], capture_output=True, text=True, timeout=120)
            rec = (json.loads(shown.stdout) or {}).get("record") or {}
        except Exception as e:  # noqa: BLE001
            return f"the run's record could not be read ({e})", ready, done
        if any((q or {}).get("state") == "open" for q in (rec.get("questions") or {}).values()) if isinstance(rec.get("questions"), dict) else any((q or {}).get("state") == "open" for q in rec.get("questions") or []):
            return "a question of the run is open", ready, done
        agent_names = {"autolab", "WFE", str((rec.get("executor") or {}).get("name") or "")}
        upto = int(ev.get("seq") or 0) or None
        for h in rec.get("history") or []:
            if upto is not None and int(h.get("seq") or 0) > upto:
                break  # what came after the incident is not its condition (a live look has none yet)
            if h.get("op") == "node.complete" and h.get("node"):
                done = str(h["node"])
            if h.get("op") in ("run.resume", "run.recover") and str(h.get("by")) not in agent_names:
                return f"the run was resumed or recovered before ({h.get('op')} by {h.get('by')})", ready, done
            if h.get("op") == "run.assign" and h.get("via") != "coordination":
                return f"a person placed the run ({h.get('by')})", ready, done
        if (rec.get("executor") or {}).get("placed") == "request":
            return "the request named the run's execution node", ready, done
        for node in ready:
            try:
                text = subprocess.run([*m.s.wfe, "run", "node", inc["ref"], node, "--workspace", inc["workspace"]], capture_output=True, text=True, timeout=60).stdout
            except Exception as e:  # noqa: BLE001
                return f"the kind of node {node} could not be read ({e})", ready, done
            kind = re.search(r"^# Node \S+ \(([a-z_]+)\)", text, re.M)
            if not kind:
                return f"the kind of node {node} could not be read", ready, done
            if kind.group(1) not in AGENT_NODE_TYPES:
                return f"ready node {node} is a person's ({kind.group(1)})", ready, done
        return None, ready, done

    def _rule_off(self, m, agreement: str, rule: dict) -> bool:
        """The agreement's review: `bad_limit` automatic actions that ended badly switch the rule off and tell the
        owners once; `review_after` actions tell them a review is due (the rule goes on)."""
        rows = m.store.db.execute("SELECT a.outcome AS a_out, i.outcome AS i_out, i.escalated FROM assignments a JOIN incidents i ON i.id = a.incident WHERE a.recipient = ?",
                                  (f"rule:{agreement}",)).fetchall()
        bad = [r for r in rows if r["a_out"] in BAD_RULE_OUTCOMES or r["i_out"] in BAD_RULE_OUTCOMES or r["escalated"]]
        limit, review = int(rule.get("bad_limit") or 3), int(rule.get("review_after") or 30)
        if len(bad) >= limit:
            if not m.store.db.execute("SELECT 1 FROM events WHERE kind = 'rule-off' AND detail LIKE ?", (f'%"{agreement}"%',)).fetchone():
                m.store.event(None, "rule-off", {"agreement": agreement, "bad": len(bad), "actions": len(rows)})
                m.tell_owners(f"rule-{agreement}", f"Observer: the agreed rule `{agreement}` ended badly {len(bad)} times in {len(rows)} actions, its stated limit. It is switched off: every incident goes to the recovery agent again, and the agreement's discussion reopens (warden discuss-automation). Delete or renew its entry in automation.toml.", "rule-off")
                m.ask_person(f"rule-{agreement}", "rule-off", rule_request(agreement, "off", len(rows), len(bad), limit))
                self.log(f"automation: rule {agreement} switched off ({len(bad)} bad endings)")
            return True
        if len(rows) >= review and not m.store.db.execute("SELECT 1 FROM events WHERE kind = 'rule-review' AND detail LIKE ?", (f'%"{agreement}"%',)).fetchone():
            m.store.event(None, "rule-review", {"agreement": agreement, "actions": len(rows), "bad": len(bad)})
            m.tell_owners(f"rule-{agreement}", f"Observer: the agreed rule `{agreement}` has acted {len(rows)} times ({len(bad)} ended badly). Its agreement asks for a review now (rerun its evidence; warden discuss-automation).", "rule-review")
            m.ask_person(f"rule-{agreement}", "rule-review", rule_request(agreement, "review", len(rows), len(bad), review))
        return False

    def _recovery_run_by_uid(self, doc: dict, uid: str | None) -> dict | None:
        return next((r for r in doc.get("runs") or [] if r["identity"].get("uid") == uid), None) if uid else None

    def next_or_escalate(self, m, inc, f: wc.Finding, a, now: float, why: str, outcome: str, handoff: dict | None = None) -> None:
        m.store.db.execute("UPDATE assignments SET closed = ?, outcome = ?, note = ? WHERE id = ?", (now, outcome, why, a["id"]))
        m.store.event(inc["id"], "assignment-closed", {"n": a["n"], "outcome": outcome, "why": why})
        if handoff is not None:
            # The agent looked and decided not to continue: the person decides (its report says why).
            m.close(inc, "handed-off", {"why": f"{why}; see its report", "recovery_run": handoff["identity"]["uid"]}, now)
            m.tell_owners(inc["id"], f"Observer: incident `{inc['id']}` ({inc['workspace']} {inc['ref']}): {why}. The run stays held; its report says what a person must decide.", "handed-off")
            return
        if int(a["n"]) < int(self.cfg["max_assignments"]):
            self.assign(m, inc, f, int(a["n"]) + 1, now)
            return
        m.escalate(inc, f, now, why=f"{a['n']} recovery assignment(s): {why}")

    def verify(self, m, inc, f: wc.Finding, run: dict, now: float):
        """The outcome once the incident's condition is gone; False while still
        verifying a recovery; None when no recovery of ours is involved."""
        rows = m.store.assignments(inc["id"])
        ours = [r for r in run.get("recoveries") or [] if r.get("incident") == inc["id"]]
        if not ours:
            return None
        rc = ours[-1]
        # The recovery run may have come and gone between two looks: its
        # acknowledgement is recorded from the same observation.
        for a in rows:
            if a["acknowledged"] is None and a["route"] == "wfe":
                rr = self._submitted_run(m.last_doc, a)
                agent = rc.get("agent") or {}
                if rr is None and agent:
                    rr = next((r for r in (m.last_doc.get("runs") or []) if r["identity"]["workspace"] == agent.get("workspace") and r["identity"]["workflow"] == agent.get("workflow") and r["identity"]["run"] == agent.get("run")), None)
                if rr is not None:
                    m.store.db.execute("UPDATE assignments SET acknowledged = ?, acknowledged_by = ? WHERE id = ?", (now, rr["identity"]["uid"], a["id"]))
                    m.store.event(inc["id"], "acknowledged", {"n": a["n"], "run": rr["identity"]["uid"], "late": True})
        for a in rows:
            if a["performed_seq"] is None and a["closed"] is None and a["route"] == "rule":
                # an agreed rule's action: its actor (the rule and the agreement) stays as recorded
                m.store.db.execute("UPDATE assignments SET performed_seq = ? WHERE id = ?", (rc["seq"], a["id"]))
            elif a["performed_seq"] is None and a["closed"] is None:
                agent = rc.get("agent") or {}
                m.store.db.execute("UPDATE assignments SET performed_seq = ?, actor = ?, state = 'performed' WHERE id = ?",
                                   (rc["seq"], json.dumps({"by": rc.get("by"), **agent}), a["id"]))
                m.store.event(inc["id"], "performed", {"n": a["n"], "seq": rc["seq"], "by": rc.get("by"), "agent": agent})
        if inc["state"] != "verifying":
            m.store.update(inc["id"], state="verifying")
        progress = run.get("progress") or {}
        evidence = {"recovery_seq": rc["seq"], "recovered_by": rc.get("by"), "progress": progress, "seq": run.get("seq"), "situation": run.get("situation")}
        if run.get("cancelled"):
            return "cancelled", {**evidence, "why": "the run was cancelled after the recovery"}
        if f.condition == "respected-hold":
            return "held", {**evidence, "why": "a person holds the run"}
        # Useful work, not a start: a start alone is the agent beginning, which an attempt that dies at once also does.
        if progress.get("seq") and progress["seq"] > rc["seq"] and progress.get("attempt") and progress["attempt"] != inc["episode"] and progress.get("op") in WORK_OPS:
            self._close_assignments(m, inc, now, "restored")
            return "restored", {**evidence, "why": f"the run's agent reported {progress.get('op')} (seq {progress['seq']}) in attempt {progress['attempt']} after the recovery (seq {rc['seq']})"}
        if f.condition == "terminal" and f.kind == "completed":
            self._close_assignments(m, inc, now, "restored")
            return "restored", {**evidence, "why": "the run completed after the recovery"}
        if f.condition == "interrupted" and f.episode != inc["episode"]:
            self._close_assignments(m, inc, now, "interrupted-again")
            return "interrupted-again", {**evidence, "why": f"the continuation (attempt {f.episode}) was interrupted too; that is a new incident"}
        if now - float(rc_time(rc) or now) > float(self.cfg["verify_timeout"]) and not inc["escalated"]:
            m.escalate(inc, f, now, why=f"recovered at seq {rc['seq']}, but no work was reported in {self.cfg['verify_timeout']:.0f} s")
        return False

    def _close_assignments(self, m, inc, now: float, outcome: str) -> None:
        m.store.db.execute("UPDATE assignments SET closed = ?, outcome = ? WHERE incident = ? AND closed IS NULL", (now, outcome, inc["id"]))


def _seen(m, inc, f: wc.Finding) -> str | None:
    try:
        return seen_line(m.store.db, inc, f)
    except Exception:  # noqa: BLE001 - the request goes out without the line
        return None


def rc_time(rc: dict) -> float | None:
    return wc.ts(rc.get("at"))


def _finished(run: dict) -> bool:
    ex = run.get("execution") or {}
    return bool(run.get("cancelled")) or ex.get("state") in ("completed", "stopped") or (run.get("hold") or {}).get("kind") == "stopped"


def _cause_suffix(end: dict) -> str:
    short = wc.cause_text(end.get("cause"))
    return f" ({short})" if short else ""
