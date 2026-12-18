"""Refuse broad process termination in an agent's command before any of it runs (fixes/ch0010 p2).

One side-effect-free policy (`evaluate`, `evaluate_argv`) and the adapters that put it in front of a harness's
command tool:

``hook claude_code``  Claude Code PreToolUse (``--settings``), tool ``Bash``.
agcode               ``agautolab.agcode_run`` wraps agcode's ``run`` tool with ``guard_tool_run``.
(Codex 0.163 runs a configured PreToolUse hook only after the person trusts it in their own Codex config; the
same ``hook`` entry answers in Codex's format, but the executor does not enable it: codex is unsupported.)

The whole request is refused when any executable position in it is a refused form, so no earlier segment runs.
Nothing is evaluated, expanded in a live shell or rewritten into another command. What is refused:

- ``broad-name``      pkill, killall, skill, killall5: a match by name or command line reaches other runs and services
- ``group``           kill of a process group, of -1 (everything) or of 0 (the caller's own group)
- ``pidfile``         kill of a PID read from a file: a PID file proves no ownership
- ``derived-targets`` kill of targets computed in the command (``$(…)``, a variable, ``xargs kill``), or from a
                      search (pgrep, pidof, ps, lsof, grep)
- ``port``            ``fuser -k`` (whatever holds a file or port)
- ``host-service``    stopping host services or the container runtime (launchctl bootout/kill/stop/remove/disable,
                      orb/orbctl stop|restart|shutdown|kill, brew services stop|restart, shutdown, reboot, halt)
- ``unparsed``        the text cannot be parsed and names one of the above: refused rather than guessed

Allowed: those words as data (quoted text, ``echo``, ``grep``, documentation, heredocs fed to a non-shell), ``kill``
of a literal positive PID, of ``$!`` (the command's own background job) or of a ``%job``, ``agdev core process stop``
and every other command. Scripts and interpreter code (``python -c``, ``node -e``, a script file) are not inspected:
the policy covers what the agent types, not what programs do (P3 covers the rest).

Each decision is recorded without command text: policy revision, worker, harness, attempt, code, outcome
(``AGDEV_GUARD_LOG``). ``AGDEV_GUARD_MODE``: ``enforce`` (refuse), ``observe`` (record what would be refused, allow),
``off``.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
from dataclasses import dataclass, field

POLICY = "cg-1"
KEYWORDS = re.compile(r"(?<![\w.-])(pkill|killall5?|skill|kill|fuser|launchctl|orbctl|orb|shutdown|reboot|halt)(?![\w.-])")
SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "fish"}
BROAD = {"pkill", "killall", "killall5", "skill"}
SEARCH = re.compile(r"(?<![\w.-])(pgrep|pidof|ps|lsof|grep|awk|fuser|ss|netstat|pkill)(?![\w.-])")
WRAPPER_OPTS = {  # wrappers before the real executable: options that take a value
    "sudo": {"-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U"}, "doas": {"-u", "-C"},
    "env": {"-u", "-C", "-S", "--unset", "--chdir"}, "nice": {"-n", "--adjustment"}, "timeout": {"-s", "-k", "--signal", "--kill-after"},
    "stdbuf": {"-i", "-o", "-e"}, "nohup": set(), "time": set(), "command": set(), "exec": set(), "builtin": set(),
    "setsid": set(), "caffeinate": {"-t", "-w"}, "watch": {"-n", "-d"}, "chronic": set(), "unbuffer": set(),
}
FEEDS_SHELL = re.compile(r"(^|[;&|(`\s])(\S*/)?(ba|z|da|k)?sh(\s+-[A-Za-z]+)*\s*$")
RESERVED = {"if", "then", "else", "elif", "do", "while", "until", "!", "fi", "done", "esac", "in"}
TIMEOUT_DURATION = re.compile(r"^\d+(\.\d+)?[smhd]?$")


class ParseError(Exception):
    pass


@dataclass
class Word:
    text: str
    dynamic: bool = False  # contains an expansion whose value is not in the text
    subs: list[str] = field(default_factory=list)  # command substitutions inside it
    vars: list[str] = field(default_factory=list)


@dataclass
class Verdict:
    decision: str  # allow | refuse
    code: str | None = None
    reason: str = ""

    def as_dict(self) -> dict:
        return {"decision": self.decision, "code": self.code, "reason": self.reason, "policy": POLICY}


ALLOW = Verdict("allow")
OPS = (";;", "&&", "||", "|&", ";", "&", "|", "\n", "(", ")", "{", "}")


# ---- lexing ------------------------------------------------------------------------------------------

def _match_paren(s: str, i: int) -> int:
    """Index just past the `)` closing the `$(` whose `(` is at s[i-1]; quotes and nesting respected."""
    depth, q = 1, None
    while i < len(s):
        c = s[i]
        if q == "'":
            if c == "'":
                q = None
        elif q == '"':
            if c == "\\":
                i += 1
            elif c == '"':
                q = None
            elif c == "$" and s[i + 1:i + 2] == "(":
                i = _match_paren(s, i + 2) - 1
        else:
            if c == "\\":
                i += 1
            elif c in "'\"":
                q = c
            elif c == "(":
                depth += 1
            elif c == ")":
                depth -= 1
                if depth == 0:
                    return i + 1
        i += 1
    raise ParseError("unbalanced $( )")


def _backtick(s: str, i: int) -> int:
    j = i
    while j < len(s):
        if s[j] == "\\":
            j += 2
            continue
        if s[j] == "`":
            return j + 1
        j += 1
    raise ParseError("unbalanced backtick")


def _var(s: str, i: int, w: Word) -> int:
    """$NAME, ${…}, $! etc. at s[i] == '$' (not `$(`). Returns the index after it."""
    if s[i + 1:i + 2] == "{":
        j = s.find("}", i + 2)
        if j < 0:
            raise ParseError("unbalanced ${")
        w.vars.append(s[i + 2:j])
        w.text += s[i:j + 1]
        w.dynamic = True
        return j + 1
    m = re.match(r"\$([A-Za-z_]\w*|[0-9!#?*@$-])", s[i:])
    if not m:
        w.text += "$"
        return i + 1
    w.vars.append(m.group(1))
    w.text += m.group(0)
    w.dynamic = True
    return i + len(m.group(0))


def lex(s: str) -> list[Word | str]:
    """Words and operators of one shell text (bash/zsh/sh dialect, no evaluation)."""
    out: list[Word | str] = []
    i, n = 0, len(s)
    w: Word | None = None

    def end():
        nonlocal w
        if w is not None:
            out.append(w)
            w = None

    while i < n:
        c = s[i]
        if c in " \t":
            end()
            i += 1
            continue
        if c == "\\" and s[i + 1:i + 2] == "\n":
            i += 2
            continue
        if c == "#" and w is None:
            while i < n and s[i] != "\n":
                i += 1
            continue
        op = next((o for o in OPS if s.startswith(o, i)), None)
        if op and not (op == "(" and w is not None and w.text.endswith("$")):
            if op in ("{", "}") and w is not None:
                w.text += c
                i += 1
                continue
            end()
            out.append(op)
            i += len(op)
            continue
        if c in "<>" or (c.isdigit() and w is None and re.match(r"\d+[<>]", s[i:])):
            # A redirection: its operator and target are not arguments. <( ) is a process substitution.
            m = re.match(r"\d*(<<<|<<-?|>>|<>|>&|<&|&>>|&>|>\||<|>)", s[i:])
            if s.startswith("<(", i) or s.startswith(">(", i):
                j = _match_paren(s, i + 2)
                end()
                out.append(Word("<proc-subst>", True, [s[i + 2:j - 1]]))
                i = j
                continue
            if m:
                end()
                i += len(m.group(0))
                if m.group(1) in (">&", "<&") and re.match(r"\s*(\d+|-)", s[i:]):
                    i += len(re.match(r"\s*(\d+|-)", s[i:]).group(0))
                    continue
                while i < n and s[i] in " \t":
                    i += 1
                target = Word("")
                i = _word(s, i, target)
                out.append(Word("<redirect>", target.dynamic, target.subs))
                continue
        if w is None:
            w = Word("")
        i = _word_piece(s, i, w)
    end()
    return out


def _word(s: str, i: int, w: Word) -> int:
    while i < len(s) and s[i] not in " \t\n;&|()<>":
        i = _word_piece(s, i, w)
    return i


def _word_piece(s: str, i: int, w: Word) -> int:
    c = s[i]
    if c == "'":
        j = s.find("'", i + 1)
        if j < 0:
            raise ParseError("unbalanced '")
        w.text += s[i + 1:j]
        return j + 1
    if c == '"':
        j = i + 1
        while True:
            if j >= len(s):
                raise ParseError('unbalanced "')
            ch = s[j]
            if ch == "\\":
                w.text += s[j + 1:j + 2]
                j += 2
            elif ch == '"':
                return j + 1
            elif ch == "$" and s[j + 1:j + 2] == "(":
                k = _match_paren(s, j + 2)
                w.subs.append(s[j + 2:k - 1])
                w.text += s[j:k]
                w.dynamic = True
                j = k
            elif ch == "`":
                k = _backtick(s, j + 1)
                w.subs.append(s[j + 1:k - 1])
                w.dynamic = True
                j = k
            elif ch == "$":
                j = _var(s, j, w)
            else:
                w.text += ch
                j += 1
    if c == "\\":
        w.text += s[i + 1:i + 2]
        return i + 2
    if c == "$" and s[i + 1:i + 2] == "(":
        k = _match_paren(s, i + 2)
        if s[i + 2:i + 3] == "(":  # $(( arithmetic ))
            w.text += s[i:k]
            w.dynamic = True
            return k
        w.subs.append(s[i + 2:k - 1])
        w.text += s[i:k]
        w.dynamic = True
        return k
    if c == "$":
        return _var(s, i, w)
    if c == "`":
        k = _backtick(s, i + 1)
        w.subs.append(s[i + 1:k - 1])
        w.dynamic = True
        return k
    w.text += c
    return i + 1


# ---- heredocs ----------------------------------------------------------------------------------------

HEREDOC = re.compile(r"<<(-?)\s*(['\"]?)([A-Za-z_][\w.-]*)\2")


def split_heredocs(text: str) -> tuple[str, list[tuple[str, str]]]:
    """The shell text without heredoc bodies, and the bodies with the command line that feeds them."""
    lines = text.split("\n")
    shell, bodies = [], []
    i = 0
    while i < len(lines):
        line = lines[i]
        shell.append(line)
        i += 1
        view = _unquoted_view(line)
        for m in (m for m in HEREDOC.finditer(line) if view[m.start():m.start() + 2] == "<<"):
            delim, strip = m.group(3), m.group(1) == "-"
            body = []
            while i < len(lines) and (lines[i].lstrip("\t") if strip else lines[i]) != delim:
                body.append(lines[i])
                i += 1
            if i >= len(lines):
                raise ParseError(f"heredoc {delim} is not closed")
            i += 1
            bodies.append((line[:m.start()], "\n".join(body)))
    return "\n".join(shell), bodies


def _unquoted_view(line: str) -> str:
    """The line with quoted spans blanked (same length), so `<<` inside a string is not a heredoc."""
    out, q = [], None
    for ch in line:
        if q:
            out.append(" " if ch != q else ch)
            if ch == q:
                q = None
        elif ch in "'\"":
            q = ch
            out.append(ch)
        else:
            out.append(ch)
    return "".join(out)


# ---- policy ------------------------------------------------------------------------------------------

def evaluate(command: str, depth: int = 0) -> Verdict:
    """The decision for one shell text (what a Bash tool or `sh -c` would run)."""
    if depth > 6:
        return Verdict("refuse", "unparsed", "nested too deeply to check")
    try:
        shell, bodies = split_heredocs(command)
        words = lex(shell)
    except ParseError as error:
        if KEYWORDS.search(command):
            return Verdict("refuse", "unparsed", f"the command could not be parsed ({error}) and names a process-control command; write it plainly")
        return ALLOW
    for feeder, body in bodies:
        # A body fed to a shell is code; to anything else it is data. The feeder is the text before `<<` on its
        # line, which may be a fragment (`x=$(cat <<EOF`): its last command word decides.
        if FEEDS_SHELL.search(feeder):
            v = evaluate(body, depth + 1)
            if v.decision == "refuse":
                return v
    # NAME=$! in this same text: the variable holds the command's own background job.
    own = {m.group(1) for w in words if isinstance(w, Word) for m in [re.match(r"^([A-Za-z_]\w*)=\$!$", w.text)] if m}
    for cmd in _simple_commands(words):
        v = _check(cmd, depth, own=own)
        if v.decision == "refuse":
            return v
    return ALLOW


def evaluate_argv(argv: list[str]) -> Verdict:
    """The decision for a structured argv (no shell between it and exec)."""
    return _check([Word(a) for a in argv], 0, structured=True)


def _simple_commands(tokens: list[Word | str]) -> list[list[Word]]:
    out, cur = [], []
    for t in tokens:
        if isinstance(t, str):
            if cur:
                out.append(cur)
            cur = []
            # a pipe into `xargs kill` keeps its own segment; the segment knows it is fed by a pipe
            if t in ("|", "|&"):
                cur = [Word("<piped>")]
        else:
            cur.append(t)
    if cur:
        out.append(cur)
    return out


def _executable(words: list[Word]) -> list[Word]:
    """Strip redirections, assignments and wrappers; what remains starts with the real executable."""
    ws = [w for w in words if w.text not in ("<redirect>", "<piped>", "<proc-subst>")]
    while ws and ((re.match(r"^[A-Za-z_]\w*=", ws[0].text) and not ws[0].text.startswith("=")) or (ws[0].text in RESERVED and not ws[0].dynamic)):
        ws = ws[1:]
    while ws:
        name = os.path.basename(ws[0].text)
        if name not in WRAPPER_OPTS or ws[0].dynamic:
            break
        takes = WRAPPER_OPTS[name]
        ws = ws[1:]
        while ws and ws[0].text.startswith("-") and ws[0].text != "-":
            opt = ws[0].text
            ws = ws[1:]
            if opt in takes and ws:
                ws = ws[1:]
            if opt == "--":
                break
        while name == "env" and ws and re.match(r"^[A-Za-z_]\w*=", ws[0].text):
            ws = ws[1:]
        if name == "timeout" and ws and TIMEOUT_DURATION.match(ws[0].text):
            ws = ws[1:]
        if name == "watch" and ws:
            # watch runs its arguments through sh -c
            return [Word("sh"), Word("-c"), Word(" ".join(w.text for w in ws))]
    return ws


def _check(words: list[Word], depth: int, structured: bool = False, own: set[str] | None = None) -> Verdict:
    piped = bool(words) and words[0].text == "<piped>"
    for w in words:  # every substitution is a command of its own
        for sub in w.subs:
            v = evaluate(sub, depth + 1)
            if v.decision == "refuse":
                return v
    ws = _executable(words)
    if not ws:
        return ALLOW
    head = ws[0]
    if head.dynamic and not structured:
        if KEYWORDS.search(head.text):
            return Verdict("refuse", "unparsed", "the executable is computed and names a process-control command")
        return ALLOW
    name = os.path.basename(head.text)
    args = ws[1:]
    if name in SHELLS:
        for k, a in enumerate(args):
            if a.text == "-c" or (a.text.startswith("-") and not a.text.startswith("--") and "c" in a.text[1:]):
                if k + 1 < len(args):
                    inner = args[k + 1]
                    if inner.dynamic and KEYWORDS.search(inner.text):
                        return Verdict("refuse", "unparsed", "a nested shell command is computed and names a process-control command")
                    return evaluate(inner.text, depth + 1)
        return ALLOW
    if name == "eval":
        return evaluate(" ".join(a.text for a in args), depth + 1)
    if name in ("ssh",):
        rest = _ssh_command(args)
        return evaluate(rest, depth + 1) if rest else ALLOW
    if name == "xargs":
        sub = _executable(_xargs_command(args))
        if sub and os.path.basename(sub[0].text) in ("kill", *BROAD):
            return Verdict("refuse", "derived-targets", "xargs kill stops whatever a search printed; stop your own managed process by its handle (agdev core process stop <mp-…>)")
        return _check(sub, depth) if sub else ALLOW
    if name in BROAD:
        return Verdict("refuse", "broad-name", f"{name} matches processes by name or command line, which reaches other runs and services (the shared bench, Gitea, OrbStack); stop only your own managed process by its handle: agdev core process stop <mp-…>")
    if name == "kill":
        return _check_kill(args, own or set())
    if name == "fuser" and any(a.text.startswith("-") and "k" in a.text[1:] for a in args):
        return Verdict("refuse", "port", "fuser -k stops whatever holds a file or port, which proves no ownership; stop your own managed process by its handle")
    if name == "launchctl" and args and args[0].text in ("bootout", "kill", "stop", "remove", "unload", "disable"):
        return Verdict("refuse", "host-service", f"launchctl {args[0].text} changes host services; that is the owner's maintenance, not an attempt's")
    if name in ("orb", "orbctl") and args and args[0].text in ("stop", "restart", "shutdown", "kill", "reset"):
        return Verdict("refuse", "host-service", f"{name} {args[0].text} stops the container runtime (Gitea and other services live there); that is the owner's maintenance")
    if name == "brew" and len(args) >= 2 and args[0].text == "services" and args[1].text in ("stop", "restart", "kill"):
        return Verdict("refuse", "host-service", "brew services stop/restart changes host services; that is the owner's maintenance")
    if name in ("shutdown", "reboot", "halt"):
        return Verdict("refuse", "host-service", f"{name} ends the host; that is the owner's maintenance")
    return ALLOW


def _check_kill(args: list[Word], own: set[str]) -> Verdict:
    targets: list[Word] = []
    k = 0
    while k < len(args):
        a = args[k]
        t = a.text
        if t == "--":
            targets += args[k + 1:]
            break
        if t in ("-l", "-L") or t.startswith("--list"):
            return ALLOW
        if t in ("-s", "-n", "--signal"):
            k += 2
            continue
        if re.match(r"^-([A-Za-z]+[0-9]*|[0-9]+)$", t) and not a.dynamic and not re.match(r"^-[0-9]+$", t):
            k += 1  # -TERM, -KILL, -9 handled below
            continue
        if re.match(r"^-[0-9]+$", t) and not targets and k == 0:
            k += 1  # a signal number written first (kill -9 …)
            continue
        targets.append(a)
        k += 1
    for a in targets:
        t = a.text
        if not a.dynamic:
            if t.startswith("%"):
                continue
            if re.match(r"^-?\d+$", t):
                if int(t) <= 0:
                    return Verdict("refuse", "group", "kill of 0, -1 or a negative id signals a whole process group (or everything you own); stop your own managed process by its handle")
                continue
            continue  # a name: kill refuses it itself
        if not a.subs and a.vars and all(v == "!" or v in own for v in a.vars) and re.fullmatch(r"\$\{?[A-Za-z_!]\w*\}?", t):
            continue  # $! or a variable set from $! in this command: the background job it just started
        joined = " ".join(a.subs) + " " + t
        if re.search(r"\bcat\b|\.pid\b|<\s*\S+", joined) and not SEARCH.search(" ".join(a.subs)):
            return Verdict("refuse", "pidfile", "a PID read from a file proves no ownership (the process may be gone and its PID reused, or belong to another run); start the server with agdev core process start and stop it by its handle")
        if SEARCH.search(joined):
            return Verdict("refuse", "derived-targets", "kill of PIDs found by a search or port lookup reaches processes you do not own; stop your own managed process by its handle (agdev core process stop <mp-…>)")
        return Verdict("refuse", "derived-targets", "kill of a computed target (a variable or substitution) is not verifiable here; stop your own managed process by its handle, or kill a literal PID of a child you started in this same command ($!)")
    return ALLOW


def _ssh_command(args: list[Word]) -> str:
    takes = set("BbcDEeFIiJLlmOoPpQRSWw")
    k, host = 0, None
    while k < len(args):
        t = args[k].text
        if t.startswith("-") and len(t) > 1:
            if t[-1] in takes and len(t) == 2:
                k += 2
            else:
                k += 1
            continue
        host = t
        k += 1
        break
    return " ".join(a.text for a in args[k:]) if host else ""


def _xargs_command(args: list[Word]) -> list[Word]:
    takes = {"-I", "-i", "-L", "-l", "-n", "-P", "-s", "-E", "-d", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--replace"}
    k = 0
    while k < len(args) and args[k].text.startswith("-"):
        k += 2 if args[k].text in takes else 1
    return args[k:]


# ---- adapters ----------------------------------------------------------------------------------------

def mode() -> str:
    m = (os.environ.get("AGDEV_GUARD_MODE") or "enforce").strip()
    return m if m in ("enforce", "observe", "off") else "enforce"


def record(code: str | None, outcome: str, harness: str) -> None:
    """One line per refusal (or observed would-be refusal): no command text."""
    path = os.environ.get("AGDEV_GUARD_LOG")
    if not path:
        return
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "a") as f:
            f.write(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "policy": POLICY, "worker": os.environ.get("AGDEV_GUARD_WORKER"),
                                "harness": os.environ.get("AGDEV_GUARD_HARNESS") or harness, "attempt": os.environ.get("WFE_ATTEMPT"), "code": code, "outcome": outcome}) + "\n")
    except OSError:
        pass


def decide(command, harness: str) -> Verdict:
    """The decision as the current mode applies it; a failure of the policy itself refuses what names a
    process-control command and allows the rest (never silently 'safe')."""
    m = mode()
    if m == "off":
        return ALLOW
    try:
        v = evaluate_argv([str(x) for x in command]) if isinstance(command, list) else evaluate(str(command))
    except Exception as error:  # noqa: BLE001 - the policy is unavailable
        text = " ".join(map(str, command)) if isinstance(command, list) else str(command)
        v = Verdict("refuse", "policy-error", f"the command check failed ({type(error).__name__}); a process-control command is not run unchecked") if KEYWORDS.search(text) else ALLOW
    if v.decision == "refuse":
        record(v.code, "refused" if m == "enforce" else "observed", harness)
        if m == "observe":
            return ALLOW
    return v


def refusal_text(v: Verdict) -> str:
    return (f"Refused before anything ran (agdev command guard {POLICY}, {v.code}): {v.reason}. "
            "No part of this command was executed. Rewrite it without that step; to inspect, use agdev core process status / inspect.")


def guard_tool_run(original):
    """agcode's `run` tool behind the policy: a refused command returns the refusal as the tool result."""
    def run(base, command: str, *args, **kwargs):
        v = decide(command, "agcode")
        if v.decision == "refuse":
            return json.dumps({"exit_code": 126, "stdout": "", "stderr": refusal_text(v)})
        return original(base, command, *args, **kwargs)
    return run


def _command_of(tool_input) -> str | list | None:
    if not isinstance(tool_input, dict):
        return None
    c = tool_input.get("command", tool_input.get("cmd"))
    return c if isinstance(c, (str, list)) else None


def hook(harness: str) -> int:
    """PreToolUse (Claude Code's format, which Codex shares): read the event on stdin, answer deny or nothing."""
    try:
        event = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        return 0
    command = _command_of(event.get("tool_input"))
    if command is None:
        return 0
    v = decide(command, harness)
    if v.decision != "refuse":
        return 0
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": refusal_text(v)}}))
    return 0


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["hook"] and len(argv) >= 2:
        return hook(argv[1])
    if argv[:1] == ["check"]:
        # Non-executing classification of texts given as JSON strings on stdin (one per line) or as arguments.
        items = argv[1:] or [json.loads(x) for x in sys.stdin.read().splitlines() if x.strip()]
        for item in items:
            print(json.dumps(evaluate_argv(item).as_dict() if isinstance(item, list) else evaluate(item).as_dict()))
        return 0
    print("usage: python -m agautolab.cmdguard hook <harness> | check [<command>…]", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
