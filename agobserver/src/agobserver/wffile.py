"""Failure records filed by Observer (failure_farming p3, docs/workflow.md *Failure records*).

When Observer tells the owners something recovery could not close (a hand-off, an unowned stop, a cause
repeated after recoveries), it files the case as a failure record in the catalog (`agdev core challenge`). The
record is found by a **signature** that the record lists (`signatures:`):

- a match adds `occurrences/<YYYY-MM-DD>-<run>.md`, and a resolved record is reopened ("occurred again");
- no match creates a record tagged `failure`, marked as filed by Observer and not analysed.

Every write names a request identity made from the case, so a retry writes nothing twice. At most
`NEW_PER_DAY` new records a day; occurrences are not capped. The owners' message names the record.
"""
from __future__ import annotations

import json
import re
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any, Callable

NEW_PER_DAY = 5
BY = "observer"


def signature_for(kind: str, *, project: str = "", workflow: str = "", end: str = "", cause: str = "") -> str:
    """The signature of what the owners are told of (the table in docs/workflow.md)."""
    if kind == "end":
        return f"end:{end}"
    if kind == "handoff":
        return f"handoff:{project}/{workflow}"
    if kind == "unowned-stop":
        return f"unowned-stop:{project}/{workflow}"
    if kind == "repeated":
        return f"repeated:{cause}:{project}/{workflow}"
    if kind == "delivery":
        return f"delivery:{cause}:{project}/{workflow}"  # fixes/stall p2: a transfer that stopped for the same cause
    raise ValueError(kind)


def _request(*parts: str) -> str:
    text = "obs:file:" + ":".join(re.sub(r"[^A-Za-z0-9._/#-]", "-", p) for p in parts)
    return text[:200]


class Filer:
    def __init__(self, wfe: list[str], store, log: Callable[[str], None] = print, clock: Callable[[], float] = time.time):
        self.wfe, self.store, self.log, self.clock = wfe, store, log, clock

    def _wfe(self, *args: str, timeout: float = 180) -> dict[str, Any]:
        proc = subprocess.run([*self.wfe, "challenge", *args, "--json"], capture_output=True, text=True, timeout=timeout)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout).strip()[-400:] or f"exit {proc.returncode}")
        return json.loads(proc.stdout or "{}")

    def new_today(self) -> int:
        day = time.strftime("%Y-%m-%d", time.localtime(self.clock()))
        start = time.mktime(time.strptime(day, "%Y-%m-%d"))
        row = self.store.db.execute("SELECT count(*) FROM events WHERE kind = 'failure-filed-new' AND at >= ?", (start,)).fetchone()
        return int(row[0])

    def file(self, *, signature: str, case: str, workspace: str, ref: str, project: str, node: str | None,
             cause: str, told: str, incident: str | None, title: str) -> str:
        """Files one occurrence; returns the line the owners' message carries ('' when nothing could be said)."""
        done = self.store.db.execute("SELECT detail FROM events WHERE kind IN ('failure-filed', 'failure-filed-new') AND incident IS ? AND detail LIKE ?",
                                     (incident, f'%"case": {json.dumps(case)}%')).fetchone()
        if done:
            return json.loads(done[0]).get("line", "")
        now = self.clock()
        day = time.strftime("%Y-%m-%d", time.localtime(now))
        run_name = f"{workspace}-{ref.replace('/', '-')}"
        occurrence = "\n".join([
            f"# {day} — {workspace} {ref}", "",
            f"- run: {workspace} {ref}" + (f" (node {node})" if node else ""),
            f"- seen by Observer: {time.strftime('%Y-%m-%dT%H:%M:%S%z', time.localtime(now))}",
            f"- cause: {cause}",
            f"- incident: {incident or '(none: told without an incident)'}",
            f"- signature: {signature}", "",
            "What the owners were told:", "", *[f"> {line}" if line else ">" for line in told.splitlines()], ""])
        try:
            with tempfile.TemporaryDirectory() as tmp:
                occ = Path(tmp) / "occurrence.md"
                occ.write_text(occurrence)
                name = f"occurrences/{day}-{run_name}.md"
                found = (self._wfe("list", "--signature", signature, "--state", "all").get("challenges") or [])
                if found:
                    rec = found[0]
                    resolved = rec.get("stateKind") == "resolved"
                    args = ["edit", rec["id"], "--base", rec["commit"], "--add", f"{occ}={name}", "--by", BY,
                            "--request", _request(case, "occ"), "--note", f"occurred again: {workspace} {ref}" if resolved else f"occurrence: {workspace} {ref}"]
                    if resolved:
                        args += ["--state", "open"]
                    self._wfe(*args)
                    line = f"Failure record {rec['id']}: occurrence added{' — it was resolved and is reopened' if resolved else ''} ({signature})."
                    self.store.event(incident, "failure-filed", {"case": case, "challenge": rec["id"], "signature": signature, "line": line})
                    return line
                if self.new_today() >= NEW_PER_DAY:
                    line = f"No failure record was filed for this ({signature}): {NEW_PER_DAY} new records were filed today already."
                    self.store.event(incident, "failure-not-filed", {"case": case, "signature": signature})
                    return line
                body = Path(tmp) / "summary.md"
                body.write_text("\n".join([
                    "Filed by Observer from what it told the owners; **not analysed**. Add what you learn here: the cause, a",
                    "trial, or why it is not a failure (then withdraw it). Later cases with the same signature are added",
                    "under `occurrences/`.", "",
                    f"- signature: `{signature}`",
                    f"- first case: {workspace} {ref}" + (f" on {node}" if node else ""),
                    f"- cause as seen: {cause}", ""]))
                got = self._wfe("create", "--title", title[:200], "--file", str(body), "--project", project, "--tag", "failure",
                                "--signature", signature, "--add", f"{occ}={name}", "--by", BY, "--request", _request(case, "new"))
                cid = ((got.get("record") or {}).get("id") or (got.get("operation") or {}).get("challenge") or "?")
                line = f"Failure record {cid}: new, filed by Observer and not analysed ({signature})."
                self.store.event(incident, "failure-filed-new", {"case": case, "challenge": cid, "signature": signature, "line": line})
                return line
        except Exception as error:  # noqa: BLE001 - filing never stops telling the owners
            self.log(f"filing {signature} for {workspace} {ref} failed: {error}")
            return f"The failure record ({signature}) could not be filed: {str(error)[:200]}"
