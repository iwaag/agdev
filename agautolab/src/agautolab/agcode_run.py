"""agcode as the executor launches it: `agag.agcode` unchanged, with these additions, all set by the executor through
the environment.

- `AGCODE_REQUEST_TIMEOUT_S` (ultracheap_task p1): one request to the model may take this many seconds (default 1800)
  instead of agcode's 300. A local model that writes a whole file in one answer (reasoning first) takes longer than
  300 s on the author's workstation. The attempt's own deadline still bounds it.
- `AGCODE_EFFORT` (ochestration_knowledge p3): the model's declared `effort`, sent on every request as
  `output_config.effort`. Ollama maps it to the model's thinking level; unset, the model's own default applies.
- `AGCODE_OUTPUT_LIMIT_REPEATS` (ochestration_knowledge p3, default 3, 0 = off): after this many consecutive
  responses cut off at `max_tokens`, the attempt ends with the failure `output_limit_repeated` instead of
  continuing. agcode keeps every cut-off response (all thinking) in the conversation, so each one adds about
  `max_tokens` to every later prompt; run-009 never recovered once its second series of hits began.
- Every event line on stdout carries `ts`, the UTC time it was written, so stall measures need no other log.
- The result's meta names what each request carried: `model`, `effort` (null = the model's default) and
  `max_tokens`, so the attempt's log shows the settings it ran with.
"""

import datetime as _dt
import os
import sys

from agag import agcode

TIMEOUT_S = float(os.environ.get("AGCODE_REQUEST_TIMEOUT_S") or 1800)
EFFORT = (os.environ.get("AGCODE_EFFORT") or "").strip()
LIMIT_REPEATS = int(os.environ.get("AGCODE_OUTPUT_LIMIT_REPEATS") or 3)

_state = {"cut_streak": 0, "tripped": False}


class OutputLimitRepeated(agcode.MessagesError):
    """Raised in place of a request after LIMIT_REPEATS consecutive cut-off responses. A MessagesError, so agcode's
    loop ends the run as failed and returns what it has; `_run` then names the failure."""

    def __init__(self, n: int):
        Exception.__init__(self, f"{n} consecutive responses cut off at max_tokens")


class _Client(agcode.MessagesClient):
    def __init__(self, *args, timeout_s: float = TIMEOUT_S, **kwargs):
        super().__init__(*args, timeout_s=max(timeout_s, TIMEOUT_S), **kwargs)

    def build_payload(self, system, messages, tools=None):
        payload = super().build_payload(system, messages, tools)
        if EFFORT:
            payload["output_config"] = {"effort": EFFORT}
        return payload

    def post(self, payload, *, timeout_s=None):
        if LIMIT_REPEATS > 0 and _state["cut_streak"] >= LIMIT_REPEATS:
            _state["tripped"] = True
            raise OutputLimitRepeated(_state["cut_streak"])
        resp = super().post(payload, timeout_s=timeout_s)
        if isinstance(resp, dict):
            _state["cut_streak"] = _state["cut_streak"] + 1 if resp.get("stop_reason") == "max_tokens" else 0
        return resp


def _now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


_original_run = agcode.run


def _run(*args, on_event=None, **kwargs):
    if on_event is not None:
        inner = on_event

        def on_event(event):
            inner({**event, "ts": _now()} if isinstance(event, dict) else event)

    result = _original_run(*args, on_event=on_event, **kwargs)
    if _state["tripped"]:
        detail = f"{_state['cut_streak']} consecutive responses cut off at max_tokens; the run stopped instead of continuing"
        result.meta.update(outcome="failed", failure_kind="output_limit_repeated", failure=f"output_limit_repeated: {detail}")
    result.meta.update(ts=_now(), model=kwargs.get("model"), effort=EFFORT or None, max_tokens=kwargs.get("max_tokens"))
    return result


agcode.MessagesClient = _Client
agcode.run = _run

# fixes/ch0010 p2: the `run` tool behind the pre-execution command check (agautolab.cmdguard): a refused command
# returns the refusal as its result and nothing of it runs. Every preset that offers `run` gets the wrapped one.
if (os.environ.get("AGDEV_GUARD_MODE") or "off") != "off":
    from agautolab.cmdguard import guard_tool_run

    _guarded = guard_tool_run(agcode.tool_run)
    agcode.tool_run = _guarded
    for _name, _tools in list(agcode.TOOL_PRESETS.items()):
        agcode.TOOL_PRESETS[_name] = tuple(agcode.Tool(t.spec, _guarded) if t.name == "run" else t for t in _tools)
    agcode.DEFAULT_TOOLS = agcode.TOOL_PRESETS["default"]

if __name__ == "__main__":
    sys.exit(agcode.main())
