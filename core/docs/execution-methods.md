# Execution methods (doer p1, p2, p3)

An **execution method** is how attempts carry a run through its nodes. Every run follows one, chosen per
workflow and frozen with the run's definition. agdev has one built in, `builtin`; a managed project that
fills the role `execution-methods` may declare others. The core implements every behaviour: a method is
data that chooses among them, never code.

## The two parts

| Fixed: the core's, the same under every method | A method's |
| --- | --- |
| the record and its reducer; order; attempt fencing (`attempt-stale`) | how many nodes one attempt carries (`attempt.scope`), and under scope node whether the attempts share one session (`attempt.session`) |
| how an attempt's end is read (`left-running`, `left-ready`, `nothing-recorded` → hold), holds, recovery | what an attempt is given at its beginning |
| the queue, admission, the launch gate, process ownership | a guide of its own for the agent |
| run copies, checkpoints, publication | |

A method may arrange. It cannot remove a rule of the left column: a declaration has no field for one, and
an unknown field makes it invalid.

## `builtin` — *Self-reported ledger*

One agent session is launched per attempt and walks the graph itself: it starts each node, notes progress,
completes it and goes on to the next (`agdev core run start/progress/complete`). WFE keeps the record and checks each
report against it; nothing starts a node for the agent. "Where the run is" is what the agent reported.

The soft checks made for this way stay its own: a node's brief given when it becomes ready, a completion
that comes too soon asked once (`--as-guided`, [runs.md](runs.md) *A node's brief before its work*), the
reminders at operation boundaries (`--yes`).

`builtin` has the same structure as any declaration, as a constant of the core (`shared/method.ts`). It is
not a file and cannot be edited.

## The declaration: `ag.execution-method.v1`

`methods/<id>/method.yaml` on the default branch of the project that fills `execution-methods`:

```yaml
schema: ag.execution-method.v1
id: node-by-node                 # the folder's name; [a-z0-9][a-z0-9_.-]{0,63}, not "builtin"
title: One node per attempt      # shown wherever the method is named
about: >-                        # what it is for, in a few sentences (shown, not given to agents)
  The system launches an attempt for one node, in a session of its own.
attempt:
  scope: node                    # run: one attempt carries the run as far as it goes | node: one node
  session: fresh                 # scope node only (doer p3): fresh (the default) | continue
guide: methods/node-by-node/guide.md   # optional: a file of the same project, given after the common guide
```

Every field but `guide` and `attempt.session` is required; nothing else is accepted. `attempt.session` is
valid with `scope: node` only. A broken declaration is refused with its
reasons (`agdev core methods check <file>`), never followed in part.

| `attempt.scope` | Reads as | Executable |
| --- | --- | --- |
| `run` | One attempt carries the run through as many nodes as it reaches; the agent walks the graph itself. | yes |
| `node` | The system launches an attempt for one node, in a session of its own; the next ready node is the next attempt's. | yes, since doer p2 (*Scope node* below) |

## Scope node (doer p2)

Under `attempt.scope: node` the core begins every attempt for **one node** and records which:
`attempt.begin {node}`. The system knows which node an attempt works on because it began the attempt for
that node; nothing depends on what the agent says it works on. The declaration has no other field: `scope:
node` means everything in this section.

**Which node** (decided at claim, by the core, in this order):

1. the node the job's input names: the node an answered question or a child's fact waits on, the node of a
   human review whose changes were requested, the node a `node` job names;
2. a node recorded as running (left by an earlier attempt, after a resume or a recovery);
3. the first ready node in graph order (Kahn's order of the graph in force, ties by node order);
4. none: an input with nothing ready (an instruction while the run waits, a correction). That attempt may
   acknowledge, answer and adjust, and starts no node (`attempt.begin {node: null}`).

**What a scoped attempt may record.** Start, progress, wait, ask, fail, complete, presentations, artifacts,
delegations and reviews of its node, and of `_report.<its node>`. Anything about another node is refused
with `method-scope`, which names the attempt's node and says the other one is the next attempt's.
`_plan` and `_final-report` are nodes of their own attempts. `_report.<node>` lies on the path
(`implement → _report.implement → verify`), so a report its node's attempt left undone is the next
attempt's node by rule 3; the brief asks for it in the node's own attempt.

**Cancelling.** A scoped attempt cancels only its own node, and never a node a person answers (a talk, a
human review): it asks or fails instead (`method-scope`). Every executor entry carries its attempt id
under every method, `node.cancel` included (fenced like the others; one written in the run's agent's name
while an attempt is open and without the id is refused, `attempt-required`). Known gap, left open:
`agdev core run adjust` can still remove a node.

**The end of a scoped attempt.**

| The attempt exits with its node | Read as |
| --- | --- |
| completed, failed or cancelled; or waiting | `exited`. Ready nodes are not `left-ready`: they are the next attempts'. |
| running | `interrupted`, `left-running`, as under `builtin` |
| never started | `interrupted`, cause `node-untouched` (`nodes`: the node); the host resumes it once per node (receipt `resume:node-untouched:<run>/<node>`), as it does `nothing-recorded` |

Every other check of the end (a child's fact, a correction, requested changes, an owed answer) applies as
under `builtin`.

**The next job.** `owedInputs` lists `kind: node` for the node of rules 2 and 3, receipt
`node:<ws>/<run>/<node>@<seq>`, where `<seq>` is the last entry that changed that node or one of its
predecessors, or resumed or recovered the run. `continue()` queues it at an attempt's end as any owed
input: one job per node becoming ready, never a second for the same receipt. Two ready branches are
executed one after another. Nothing is listed while nothing is ready. A run that reads completed (its optional
documentation counts as done) still owes `_final-report` one attempt when it is ready and never had one
(run-009 completed with it pending).

**The hand-over.** A new session knows only what it is given:

- `agdev core run complete` in a scoped attempt requires `--handover <text | @file>` (`node.complete.handover`):
  what the next agent must know that the outcome and the diff do not say (what was left, what to distrust,
  where to look). Without it: `handover-missing`. Not required of documentation steps (`_report.*`,
  `_final-report`, `_plan`) or a talk.
- Each attempt's end is a checkpoint (as under every method), so each node is a commit on the run branch.
  `attempt.begin` records the run branches' heads (`heads`); `attempt.end` records what changed since
  them, before the checkpoint commits it (`changes {from, paths, run, outside, sample}`: paths changed in
  all, inside the run folder, outside it, and a few of those outside). The attempt's commit range is its
  `heads` to the next attempt's (or the branch's head). An attempt served by a remote worker records no
  `changes` (its tree is on the worker). The run folder's records live beside the copy's Git tree, so `run` counts only
  what Git sees there (usually nothing); `outside` is the number that tells work done in an attempt.
- The brief of a scoped attempt holds: the request; its node's brief in full; for every node before it
  (completed, in graph order) the outcome, the hand-over, the artifacts, its `_report` document in full
  (the path alone over 8 KB) and its attempt's commit range with the command that shows it; which earlier
  attempts changed paths outside the run folder (*the copy already holds changes made during `_plan`*);
  the pending input.

**Work before its node is not made impossible; it is made visible.** An agent in `_plan`'s attempt can still
edit the game. The record then says which attempt changed which paths, *Attempts over nodes* shows it on
that row, and the next node's brief says so.

**Sessions.** Under scope node the session policy is the method's (`attempt.session`, *Session continue*
below). `fresh` (the default, `doer/node-by-node`): one session per node; a workflow that names the method with
`execution.session: run` is refused at run creation (`method-session`).

**The soft checks of `builtin`** (a completion too soon asked once, reminders) apply unchanged.

## Session continue (doer p3)

`attempt.session: continue` keeps everything of *Scope node* (the node chosen by the core, `method-scope`,
the cancel rule, the end's table, the `node` jobs, heads and changes; one attempt is one process and one
prompt) and gives all the run's attempts **one session**: the agent is told the workflow once and each later
prompt names the node to do. `doer/steered` (*One session, steered node by node*) declares it.

- **The policy.** At the claim, `continue` resolves as `run` and `fresh` as `fresh` ([sessions.md](sessions.md)):
  the same session when the configuration is the same, a new one with the reason otherwise. A workflow whose
  own `execution.session` says otherwise is refused at run creation (`method-session`, both ways: `run` under
  a `fresh` method, `fresh` under a `continue` method). A profile whose harness keeps no session is refused at
  the claim, as for `run` (the job waits for a worker that offers one).
- **The first prompt** (a new session): the common guide, the context, the method's guide, then the workflow
  whole — the graph in one screen and every node's brief in full — and the agreement in three lines (each
  prompt names one node; do that node and its report; end the turn). What earlier nodes recorded follows as
  under *Scope node* (nothing on a run's first attempt). Then the node.
- **Each later prompt** (a resume): short on purpose. The attempt identity (the executor's), *Now: `<node>`*,
  what was recorded since by others (the continuation's delta), the pending input, and a node's brief only when
  it changed since the session's bootstrap or the node was added later. Nothing else of the continuation.
- **After a compaction** (`session.reconstruct`): the first prompt again, in the same conversation.
- **A replaced session** (configuration changed, the conversation lost): a new session, the first prompt.
- **The hand-over is not required** (`--handover` optional; `handover-missing` never raised): the session
  remembers. The outcome is required as always. A completion of the attempt's node answers that it is done
  and that the turn ends here.

## Adherence (doer p3)

What an attempt did against what it was told, read from a run's record, the exec store and the attempt
logs. Only as much as reading one run needs: per attempt and summed, no aggregation over runs or methods.

| Read | From | Means |
| --- | --- | --- |
| `refused` by code | the exec store's `refusals`: each operation of an open attempt the record refused (attempt, time, op, node, code); no text | it tried to record what it may not |
| `untouched`, `left-running` | the end's cause | it did not do, or did not finish, the node it was told |
| `outside` | the attempt's changes outside the run folder, when its node is a documentation step, a talk, a delegation or none | it worked where its node has no work |
| `after` | the attempt's log: tool calls after the last completion of its node or its report (counted, never quoted) | it went on after its node |
| `burst` | completions under 2 s after their start | it reported without the node's time |
| `unasked` | a talk completed with no question of its own | it decided for the person |

Beside it the cost: attempts, turns, tokens (input, cache read, cache written, output; [usage.md](usage.md)),
seconds inside attempts and from the first beginning to the last end.

A refusal is recorded wherever the record refuses an executor operation carrying an open attempt's id: the
CLI (local, and a remote worker's forwarded commands, which the coordinator runs as CLI commands) and the
service's `ops` route. A usage error of the CLI (a missing option) never reaches the record and is not one.
Under `builtin` and `scope: run` the same table fills (`attempt-stale` and the like), and `after` is not read
(the attempt has no node of its own).

`agdev core run adherence <run> [--json]`; the run's execution view (`GET …/runs/<wf>/<run>/exec`) carries it as
`adherence`, and *Attempts over nodes* shows its summary line over the table.

## Choosing a method

- **Per workflow**: `execution.method` in the workflow ([contract.md](contract.md) *Execution, intake and
  result confirmation*): `builtin`, or `<project>/<id>` where `<project>` is the project that fills
  `execution-methods` (e.g. `doer/node-by-node`).
- **Absent**: the installation's default, `<area>/execution.json` `{"default": "<method>"}`; without the file,
  `builtin`. Setting a default checks that it can be read now (`agdev core methods default <method>`, `PUT
  api/execution`); one that cannot is refused and the file is left as it was.
- **Never at a request or a resume.** A run follows the method it was created with.

## Freezing and the record

At creation the method is resolved and kept in the run's definition snapshot beside the workflow:

```json
"definition": {
  "method": {
    "id": "doer/node-by-node", "title": "One node per attempt", "scope": "node",
    "chosen": "workflow",                          // or "default": the installation's, when the workflow names none
    "sha256": "…",                                 // of the declaration's bytes (builtin: of its canonical JSON)
    "file": "definition/method.yaml",              // the declaration as read (absent for builtin)
    "source": { "project": "doer", "path": "methods/node-by-node/method.yaml", "commit": "…" }
  }
}
```

The file is checked by hash whenever the run is read, like the bundle; later changes in the declaring project
do not reach the run. Every `attempt.begin` records `settings.method {id, sha256}`. A record without
`definition.method` was created before this phase and was carried by `builtin`; nothing is rewritten.

What the method gives the agent: its `guide`, read at claim from the declaring project's committed default
branch, recorded by hash as a source of the context bundle (`system/method`, after the common contract), and
one line of the brief naming the method. `builtin` adds neither.

**Soft rules passed are recorded.** A completion with `--as-guided` records `asGuided {seconds, given}`. An
operation that continued past reminders with `--yes` records the codes it passed on its history entry
(`passed: [<code>…]`); before this phase a pass left no trace.

## Refusals

The run is not created, with the reason, when its method cannot be followed; nothing falls back silently.

| Code | When |
| --- | --- |
| `method-shape` | `execution.method` is neither `builtin` nor `<project>/<id>` (also a validation error of the workflow) |
| `method-role` | the method names a project, and `execution-methods` is not filled here, or filled by another project |
| `method-unknown` | the declaring project has no `methods/<id>/method.yaml` on its default branch |
| `method-invalid` | the declaration is not a valid `ag.execution-method.v1` (its reasons are listed) |
| `method-not-executable` | the declaration's `attempt.scope` is not executed by this core (none since doer p2; kept for a later scope) |
| `method-session` | the method's scope is `node` and the workflow's `execution.session` differs from the method's (`run` under `attempt.session: fresh`, `fresh` under `continue`) |
| `method-reserved` | the workflow fills `recovery` or `coordination` and names another method than `builtin` |

**Recovery and coordination always run `builtin`.** What repairs execution must not depend on what it
repairs: a workflow that fills one of these roles is refused another method, at validation of its project
(`agdev core methods`, the *Execution* page) and at creation. The installation's default does not apply to them.

## The role `execution-methods`

A project role ([summon.md](summon.md)): the project whose `methods/` the core reads. Not filled: only
`builtin` exists, a workflow that names another method is refused (`method-role`), and the pages say so.
In this installation it is filled by `doer`.

## Where it is seen

- `agdev core methods` lists the methods (the fixed part, each declaration in words, problems, which workflows use
  it, the default); `agdev core methods show <method>`; `agdev core methods check <file>`; `agdev core methods default [<method>]`.
  `GET api/methods`, `GET|PUT api/execution`.
- The *Execution* page (`#/execution`): the same, with the default as a select.
- The run view's *Run details*: the method, linked to that page; *Attempts over nodes*: one row per attempt
  (why it began, how it ended) with the nodes it started and completed, the seconds between, and each
  `--as-guided` and passed reminder the record holds.
- The workflow page's settings: the method as a select beside the profile.
