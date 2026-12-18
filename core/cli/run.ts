// `agdev core run …`: workflow runs from the command line (docs/runs.md). Thin over
// server/runs.ts, the same operations the service uses; no command needs the
// service running.
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { RunResponse } from '../shared/api.ts'
import { accessAt } from '../shared/access.ts'
import { normalizeRepoPath, sessionPolicyOf } from '../shared/model.ts'
import { docStepsOf, hasDocSteps, splitCounts } from '../shared/compile.ts'
import { bindingLines, decisionLines } from '../shared/scopeChoice.ts'
import { placementLine, placementOf, transferOpen, transferProgress } from '../shared/run.ts'
import { givenMoments, profileFacts, profileLines, type NodeGiven, requestFrom, assessmentWords, describeSteps, droppedNode, effectiveOf, ATTEMPT_OPS, expectationStates, holderOf, knowledgeHistory, hostOf, notableEvents, questionState, runKey, type BecauseRef, type Correction, type EntrustRef, type HistoryEntry, type Instruction, type OpInput, type RunRecord, type RunRef } from '../shared/run.ts'
import {
  adjustRun, checkRun, createRun, listRuns, newestRuns, readRun, recordDone, resolveRef, runDir, runOp, runResponse, usableRun, type AdjustResult, type CreateRunOptions,
} from '../server/runs.ts'
import { RequestError, type Workspace } from '../server/workspace.ts'
import { humanBytes } from '../shared/shares.ts'
import { runStatus, type StatusFacts } from '../shared/status.ts'
import { hostFacts } from '../server/statusFacts.ts'
import { sourceLabel } from '../shared/intake.ts'
import { runSpace } from '../server/runspace.ts'
import { integrationStatus } from '../shared/approval.ts'
import type { ExecStore } from '../server/exec.ts'
import { discussionTurn, quietly } from './evidence.ts'
import type { Advice } from '../server/reminders.ts'
import { answerReminder, type Reminder } from '../shared/reminders.ts'

export interface RunCli {
  positional: string[]
  opt: (k: string) => string | undefined
  opts: (k: string) => string[]
  flag: (k: string) => boolean
  workspace: () => Promise<Workspace>
  out: (human: string, data: unknown) => void
  usage: (m: string) => Error
  refused: (m: string, detail?: unknown) => Error
  serviceUrl: () => Promise<string | null> // the editor's base URL when it serves this registry
  exec: () => ExecStore // this host's execution management (queue, attempts, publication)
  area: () => string // the operating area (its node catalog is frozen into new runs, p7/ex1)
  access?: () => Promise<import('../server/access.ts').AccessContext> // workflow_oriented p2: a node's guide of another project
}

// Said once in each help of an operation WFE may answer with reminders
// (workflow_editor fix5, docs/runs.md "Reminders at operation boundaries").
const REMINDERS = `Before recording it, WFE may answer with reminders instead: work not
presented, a page still serving with no cleanup planned, work that may have
been done outside nodes; when it completes a run that delegated, what its
children's results left out (agdev core delegate show). They record nothing; the
refusal names the facts and the repair, ends with both in short, and says
how to continue as it is.`

const COMMON = `Common options: --by <name> (who records: your own name. An executing
  attempt (WFE_ATTEMPT) records as the run's agent and refuses another name;
  outside one, a run the execution host performs needs --by; otherwise the
  default is the run's executor),
  --expect-seq <n> (refuse if the run moved past sequence n), --json,
  --receipt <id> (a retransmission with the same receipt is not recorded twice),
  --attempt <id> (default WFE_ATTEMPT: the executor's launch; while an attempt
  is open, execution reports must carry its id),
  --workspace <id> (default: the workspace containing the current directory).
<run> is <workflow>/<run-id>, or a run id that is unique in the project.`

export const RUN_HELP: Record<string, string> = {
  create: `agdev core run create <workflow> --request <file|-> --author <person> --executor <name> [options]
agdev core run create <workflow> --request <file|-> --requester <agent> --entrusted-by <ref> --executor <name> [options]

Creates devdocs/runs/<workflow>/<run>/ with the input, the fixed definition
and run.json (docs/runs.md).
  Reads   devdocs/workflows/: the workflow (id or file name); it must validate
          without errors. A delegate node's work is entrusted to another
          workflow during the run (agdev core delegate help).
  Writes  request.md: a person's words (--author) or an agent's request
          (--requester, --entrusted-by; run.json says which), definition/<id>.yaml
          (a byte copy), plan.md (--plan <file>), and run.json last.
  --name <run-id>      run-<something>; default the next run-NNN. An existing
                       run is refused and left as it is.
  --executor <name>    who performs the run (identity); --backend <text> what
                       serves it (model/harness), if known.
  --entrusted-by <ref> <workflow>/<run>[:<node>], file:<project path>, or
                       note:<text> (for example a conversation reference).
  --on-behalf-of <person>, --original <file> (keeps the input a request was
                       derived from as original-input.md), --predecessor <run>.
  --recorded-by <name> who saved a person's request (default --by).
  --run-profile <name> the execution profile of this run alone (input.runProfile;
                       docs/runs.md *Choosing a run's profile*). Recorded only:
                       creation queues nothing and does not switch the
                       caller's model. Distinct from --backend (a fact).
  --cite <path>[@<commit>]  (repeatable) a braindump of the catalog the request
                       stands on, at the catalog's head now or at <commit>:
                       written as attachments/braindump-<path>@<commit>.md (its
                       text, its review then, the projects grounded on it) and
                       named in run.json input.attachments. The ground of the
                       request, not an instruction to carry out in full.
Nothing is committed. Result: the run reference, folder and files written.
Exit 0 created; 1 refused (an invalid definition, an existing run …).`,
  io: `agdev core run io <run> [--attempt <id> --line <n>]

One entry of an attempt's log in full (p10), as the run view's IO entry
page shows it: the agent's message, tool call or result at that line,
with credentials recognized by their shape masked. Reads only; never the
raw log.`,
  list: `agdev core run list [<workflow>] [--all]

Lists the runs of the project (or of one workflow): execution state, node
counts, ready nodes, what waits for whom, last update. Runs whose record cannot
be read are listed with the reason. The newest 500 by last change are listed
and the number left out is said; --all lists every run. Reads only.`,
  show: `agdev core run show <run> [--history] [--rev <commit> | --rev root:<commit>]

Shows one run: input and executor, the fixed definition and how its current
source compares (same, changed, renamed, deleted), every node's state with
ready/blocked nodes and waits (with who holds the next move), questions and
answers, artifacts, decisions, the run folder's files and the latest history
(--history: all of it).
  --rev <commit>  reads run.json and the definition as committed at that
                  commit of the repository that owns devdocs (the project root
                  in directory mode, the devdocs repository in submodule mode).
  --rev root:<commit>  a project root commit; in submodule mode its recorded
                  devdocs gitlink is followed, and the output names both.
"running" is what the executor reported, not a check that anything runs.
Reads only.`,
  brief: `agdev core run brief <run> [--resume]
The brief an attempt of this run would be given now (a start, or with --resume a
continuation), from the executor's own builder: the request, what it carried (an
accepted manifest among it, docs/manifests.md), the plan and the nodes. A preview:
nothing is recorded or queued.`,
  adherence: `agdev core run adherence <run> [--json]

What each attempt did against what it was told (doer p3, docs/execution-methods.md
*Adherence*): per attempt the node it was begun for, refusals by code, an untouched
or left-running end, changes outside the run folder where its node has none, tool
calls after its node's completion, completions under 2 s, talks completed unasked;
turns, tokens (input, cache read, cache written, output) and seconds; summed. Read
from the record, the exec store and the attempts' logs; nothing is written.`,
  state: `agdev core run state <run> [--since <seq>]

The run's current state in a few lines, for an agent continuing it
(agent_session p1 ex2): the record's seq, a hold or cancellation, which
nodes are ready, running, waiting (for whom) or failed, open presentations,
the definition revision in force and decisions; then, in full, every answer
recorded and not yet taken up, every instruction not acknowledged and every
delegation fact not taken up. --since <seq>: also one line per entry
recorded after that seq. Not the whole record: agdev core run show for that.
Reads only.`,
  discard: `agdev core run discard <run> --by <name> [--dry-run]

Deletes a finished run's folder now, whatever its keep: the tree, the record copy,
the envelope, its copies on workers and its run branches. Nothing is kept but its
tombstone; it is read by name from its record on the project's default branch.
Refused with the reasons while the run is not finished, its work is not published
or integrated, or something still needs its tree. Exit 3 when refused.
docs/storage.md *Lifetime*.`,
  check: `agdev core run check [<run>]

Checks one run, or every run: run.json parses, its history replays to exactly
the stored state, the definition copy matches its recorded digest, and the
record belongs to this project and location. Reads only; it never repairs. Exit 0 when all records are usable
(warnings allowed); 1 otherwise.`,
  start: `agdev core run start <run> <node> [--reason <text>]

Records starting or reopening a node. The service keeps the graph's order:
a node starts only after every node before it is completed; completed,
waiting and failed work can start again. An open attempt supplies its
attempt id; stale writers receive its actual state. Writes run.json.

The answer is the node's brief (workflow_oriented p2): its name and
description, what is expected of its result, its guide in full (the node's
own text or the file its definition names, as the run's base has it), where
it came from (template, fragment) and what follows it. Read what an agent
must know at this node there, when it matters, not at the run's start. The
guide given is recorded with the start, by hash. Starting it again gives it
again. The same brief was given when the node became ready (the attempt's
brief, or the answer of the completion before it); a consultation node's
brief also carries the node catalog and the fragments.`,
  node: `agdev core run node <run> <node>

Prints a node's brief, as agdev core run start answers with it, without recording
anything: to read a node before it is reached, or again.`,
  // fixes/stall p5: the run's side of a durable managed process (docs/workers.md *Managed processes*); an agent
  // uses agdev core process, which records these itself.
  'process-register': `agdev core run process-register <run> <node> --process <mp-id> --worker <id> --digest sha256:<hex> --name <text> --deadline <ISO> [--resources-json <obj>] [--receipt <r>]

The reservation of a durable managed process and its node's wait, in one entry (agdev core process start
--durable records it before the worker releases the job). The same receipt with the same content is the
same entry.`,
  'process-take-up': `agdev core run process-take-up <run> <process> [--note <text>]

Records that this attempt collected the managed process's result: its node runs again (agdev core
process take-up).`,
  'process-stop': `agdev core run process-stop <run> <process> --reason <text> [--launch <ln-…>] [--by <name>]

Asks the owning worker to stop a durable managed process (the worker carries it out at its next sync).`,
  progress: `agdev core run progress <run> <node> --note <text>

Adds a progress note to a running or waiting node; its state stays. Writes run.json.`,
  wait: `agdev core run wait <run> <node> --reason <text> --holder <who> --external <ref> [--deadline <time|90s|20m|2h>]
       agdev core run wait <run> <node> --delegation <d> --reason <text>

--delegation: a running delegate node waits on its open delegation again
(the child failed or was cancelled and you wait for its holder; a notice or
an answered question returns the node to waiting by itself); refused while
facts of it are not taken up.

Records that a running node waits for an external result: why, who or what
holds the next move, and a reference to what is awaited. For a question use
ask. --deadline says when the result is expected at the latest (an ISO time
or a duration from now); a monitor treats the wait as uncertain after it and
looks into it, while a wait inside it is left alone. Nothing changes state
because of a deadline. Writes run.json.`,
  complete: `agdev core run complete <run> <node> --outcome <text> [--handover <text>|@<file>] [--artifact <path>]... [--agreement <question>] [--as-guided]

Under an execution method of scope node (doer/node-by-node), an attempt completes
only its own node and its report, and --handover is required for a node that is
neither a documentation step nor a talk: what the next node's agent (a new
session) must know that the outcome and the diff do not say — what was left,
what to distrust, where to look (handover-missing otherwise). The next node is
the next attempt's: end your turn after this node and its report. Under
attempt.session continue (doer/steered) --handover is optional: the session
remembers, and the next node comes as the next prompt of the same conversation.

Records the outcome of a running node. Available documentation is recorded
by hash. Documents, plan agreement, review decisions, acknowledged input and
presentation shutdown are optional records and do not gate completion.
A combined adjustment is available with --definition and --completing. Writes run.json.

The answer gives the brief of each node this completion makes ready (in
full when there is one, named with sizes when several), before its work;
the giving is recorded by hash (workflow_oriented p3 ex1).

A completion that comes too soon is answered once with the node's brief:
a node with a guide or expectations, started less than a minute ago
(WFE_NODE_MIN_SECONDS) with no progress note since. Read it, then either
complete the node as it is with --as-guided (recorded with how soon and
when its brief was given), or go back to the work. No completion is refused
for being fast; a node without guide and expectations is never asked.
${REMINDERS}`,
  fail: `agdev core run fail <run> <node> --reason <text>

Records that a problem prevents the running or waiting node from continuing.
Dependent nodes stay blocked until it is resumed, adjusted or cancelled.
Writes run.json.`,
  cancel: `agdev core run cancel <run> [<node>] --reason <text> [--because answer:<q>[:<n>]|instruction:<i>]

Discontinues one node, or (without <node>) the whole run: every pending,
running or waiting node is cancelled in the same entry. Final. A cancelled
node is dropped: the steps after it go on without it (its report is not
written); a failed node, by contrast, blocks what follows it. It is not a way
to end an attempt early: a node that waits on a delegation, a question or an
external result is left waiting (agdev core run wait). The run's
working copy, records and saved branch stay as they are (nothing is
reverted). --because names the person's answer or instruction you acted on
(the record shows whose words they were). Writes run.json.`,
  handoff: `agdev core run handoff <run> --needs <what a person must do> [--to <person>] [--then <command>] [--incident <id>] [--by <name>]

Hands a run held interrupted or unknown to a person, when whoever looked at it
(a recovery agent, Omni, a person) concluded that a retry cannot help — a lost
login, a credential, a missing machine, a decision outside the run. The hold
stays; it now names the person (--to, default: the person the run acts for),
what they must do (--needs, in words they can act on) and the command to run
afterwards (--then, usually the agdev core run recover … the recovery would have run).
From then on the run reads "Needs a person · <needs>" and agdev core observe names
person:<to>; a delegating parent is woken with a needs-person fact; Observer
closes the incident (--incident) as handed-off and tells the owners once with
these words, and assigns no further recovery for it. A later agdev core run recover or
a person's agdev core run resume lifts the hold and the hand-off together. Refused
when an attempt is open, the run is not held, or the hold is a person's stop
(state). Writes run.json.`,
  choice: `agdev core run choice <run> --here --because <text>
agdev core run choice <run> --other <workflow>|<project>/<workflow> --because <text>

Records whether this workflow serves the run's request or another does (workflow_oriented p3,
docs/runs.md *Choice and hand-back*). --because names the workflows you considered (agdev core workflows
<project>) and why. The consultation (workflow__talk) does not complete without it.
--other is a hand-back: WFE asks the requester (a delegating run, else the person) with what that
workflow serves, your reasons, the node you reached, the node guides you were given and what you
changed. They answer "there" (this run ends as handed-back and WFE makes the request there with
the same words; a delegating run's delegate node follows it) or "here" (the run goes on; their
answer arrives as their instruction). Until then no node starts: end your turn.
Nothing serves it? That is not a hand-back: freework, and an adjustment of this run.
Record it from the node you are at (a node must be running). Writes run.json.`,
  ask: `agdev core run ask <run> [<node>] --question <text> --to <who> [--id q<n>] [--about-plan] [--about-adjustment <name>] [--subject <path>]... [--presentation <p>] [--output <o>] [--relays <d>:<q>] [--scope-proposal <file>]

Records a question (ids q1, q2, … unless --id). With <node>, the running node
then waits on it and <who> holds the next move. A question from _plan needs
plan.md written first and records which plan.md it asks about. --about-plan asks
about a revised plan.md later in the run (the same evidence: its hash), when
the person's input changed the agreed work. --about-adjustment <name> asks
about a proposed adjustment (agdev core run adjust … --propose <name>), recorded by
hash. From the result-confirmation node
(confirms: result) the question presents the deliverables with --subject
(project-relative files, written first; recorded by hash), or a served
presentation with --presentation <p> (agdev core present): its files by hash and its
revision; the answer then binds that revision only. --output <o> presents an
external output (a delivery the run recorded, docs/shares.md): its bytes are verified against
its manifest in full, and the manifest is recorded as a subject, alone or
with a presentation (a preview of it). Writes run.json.
--relays <d>:<q> (fixes/stall p1, docs/delegation.md *Who acts next on a
delegated question*): this question asks <who> on behalf of delegation <d>'s
child question <q>, which only that person can decide. While it is open the
person holds the move: the delegate node waits and the attempt may end without
answering <q>. Their answer wakes this run; relay it with agdev core delegate
answer <run> <d> <q> --answer "…" --because answer:<this question>. Withdrawn,
the answer is yours to give again. A progress word answers neither question.
When <q> is bound to a scope proposal, this question carries the same binding:
the person chooses on it (the Catalog page, or run answer --scope), and you
relay their exact choice with delegate answer … --scope-from <this question>.
--scope-proposal <file> (fixes/stall p3, docs/external-publication.md *One bound
choice*): the question asks about that scope proposal (the build's
scope_proposal, written to a JSON file in the run folder). WFE checks it (its
version and digest recomputed, unique keys, a target) and keeps an immutable
copy (scope-proposal.<digest>.json) with the question; the answer is then one
structured choice on exactly that proposal (run answer --scope), never words.
One bound question is open at a time: withdraw the displaced one first
(run withdraw <q> --reason "replaced by a revised proposal").
${REMINDERS}`,
  reserve: `agdev core run reserve <run> (--point <id> | --kind milestone|reserved --clause "<the manifest's words>") --needs "<what needs the person's judgment>" [--node <n>] [--ask "<question>" --to <person>]

situation_aware_workflow p1 (docs/cycles.md). In a cycle of a long task, records that this run reached a point the
accepted manifest reserves for the person: a named review milestone or a decision/operation only the person makes
(--point names one of the cycle's policy points; otherwise quote the clause). Do it before completing the node before
a routine review: WFE then keeps that review required (prepare it as usual) instead of skipping it. With --ask, the
question is asked from --node (running), and that node waits for the answer; work that does not depend on it goes on.
Once per point: a retry finds the same record and question. Writes run.json.`,
  answer: `agdev core run answer <run> <question> --answer <text> [--from <person>] [--source-message <conversation>:<id>]
agdev core run answer <run> <question> --scope approve-all|decline-all|select --version <v> --digest <sha256:…> --event <seq> [--approve <key>]... [--decline <key>]... [--from <person>]

Records an answer to that question. The waiting node stays waiting until the
answer is taken up (take-up). --from names who gave the answer when someone
else records it (default --by). Writes run.json.
A question bound to a scope proposal (fixes/stall p3) takes one structured
decision instead of words: --scope with the version, digest and question event
shown (run state, delegate show, the Catalog page). select names every item key
in --approve or --decline. The decider is the person on a page, or the operator
at this terminal; an agent's attempt is refused (scope-authority-insufficient).
One decision stands: a second is refused (scope-answered, naming the winner);
the same one retried is that decision. WFE renders the answer's words.
stale-proposal or scope-question-retired: the publisher asked again on a revised
proposal. Read the question again (run show, delegate show, the Catalog page) and
choose on the binding shown now; never resend the old choice.`,
  'take-up': `agdev core run take-up <run> <question> [--index <n>]

Records that the executor took up the latest answer (or answer --index, from
0); a node waiting on that question resumes running. An answer about a
presentation comes with a reminder: it may ask for more work, or the review
is finished and cleanup is due; nothing is stopped by it. Writes run.json.`,
  withdraw: `agdev core run withdraw <run> <question> --reason <text>

Closes a question without an answer; a node waiting on it resumes running.
Writes run.json.`,
  instructions: `agdev core run instructions <run>

The person's additional instructions to this run (p6): each one's text, who
gave it and where, the nodes running when it arrived, and whether it was
acknowledged and how. Received is not read: the executor can acknowledge
each (agdev core run ack) whenever it reads them. Reads only.`,
  instruct: `agdev core run instruct <run> --instruction <text> [--from <person>] [--source-message <conversation>:<id>]

Records a person's additional instruction to the run (the same record an
instruction in its conversation becomes): it changes no node and interrupts
nothing; the executor sees it in its next state read or attempt brief. --from names whose
words they are (default --by). Writes run.json.`,
  ack: `agdev core run ack <run> <instruction>... --response incorporate|clarify|new-run --note <text> [--not-review <why>]

Records that the executor took up these instructions and what it will do:
incorporate them into upcoming work, clarify them with a question to the
person, or explain why they need a new run. It tells the person their words
reached the executor; no transition waits for it. Writes run.json.

An instruction that arrived while one of this run's human review rounds is
still undecided is usually the person's answer to the review. Record it on
the round before incorporating it: their acceptance with
  agdev core review approve <run> <rv> --because instruction:<i>
or their feedback with
  agdev core review request-changes <run> <rv> --feedback <their words> --because instruction:<i>
and prepare a new round (--previous <rv>) once the work is redone. An
incorporate ack of such an instruction is refused (review-undecided) until the
round is decided, unless --not-review says why it does not concern it.`,
  correction: `agdev core run correction <run> [<c>] [--note <text>] [--no-change --note <why>]

A correction is the run that delegated this one returning its completed
result (workflow_editor fix6): what to add, why, and whose words. While it is
not addressed this run is not completed, and its agent owes the next move.
Without <c>: lists the corrections. With <c>: records that you read it
(--note says what you will do). Then add the missing work as new nodes —
agdev core run adjust (catalog templates with agdev core nodes instantiate, e.g. a
present node and its cleanup) — and perform it; that addresses it. Completed
work is kept and not repeated. The next completion is a new result for the
delegating run.
--no-change --note <why>: nothing needs to change; the run completes again
as it is and the delegating run is told why. Ending an attempt with a
correction that arrived before it still unaddressed holds the run as
interrupted, like work left ready. Writes run.json.`,
  result: `agdev core run result <workspace>/<workflow>/<run> [--requester <project>/<workflow>/<run>] [--file <path>]

The latest completed result of a run, as its receiver sees it (tidy p3): the
result's identity (its completing entry and manifest), the claim (outcome,
report) beside its records (files changed and removed, artifacts, outputs),
the corrections it received, and what WFE cannot judge, as questions. It is
the same assessment a delegated result gets, for a run you requested with
agdev core request and awaited (conversation ask --run). --requester: the run
reading it (inside an attempt, your run); the requesting relation is the
one the run recorded (its input names the run that requested it), never a
topic, a name or recency. Only the requester is given the return route;
an observer is told who requested it. --file <path>: one file of the
run's working copy (a path of its project), with its sha256. Reads only.`,
  return: `agdev core run return <workspace>/<workflow>/<run> --requester <project>/<workflow>/<run> --instruction <text> --reason <text> [--evidence <what you checked>] [--result-seq <n>]

Returns the latest result of a run you requested (agdev core request) to it for
correction (tidy p3), as agdev core delegate revise does for a delegated child:
the run reopens (correction cN), its agent adds the missing work as new
nodes and performs it, and its next completion is a new result. Await it
again (conversation ask --node <n> --run <run>) and check the correction
itself. Only the requesting run recorded in its input may return it;
inside an attempt the attempt must be that run's. --result-seq: the
completing entry you assessed (agdev core run result shows it); a newer result
is refused, not corrected blind. Returning what the request asked for
needs nobody's go-ahead; it is recorded as your finding (--evidence:
what you read or ran). Materially new work is the person's to decide.`,
  service: `agdev core run service try [<service>…] [--data empty|copy] [--run <workspace>/<workflow>/<run>]
agdev core run service show | end [--run <workspace>/<workflow>/<run>]

A trial (docs/services.md, Trials): the cluster runs the project's services
from this run's commit, beside the live ones, on ports it gives, so a
changed service is seen running before the run ends. try: every service the
project declares at the commit, or the named ones. The commit is the head of
the run's branch on Gitea: commit your work and push it first
(git push origin HEAD:refs/heads/<the run's branch>). The service's node
starts it at its next pass; you start nothing yourself. Asking again
replaces the trial (the new commit, the same ports where possible, its data
anew). --data empty (default): an empty data folder; copy: the live
service's data folder as it is now (at most 5 GiB). A tried service reads
AGDEV_SERVICE_PORT (its trial port), AGDEV_SERVICE_PORT_<NAME> (its
project's other services: tried ones on their trial ports, the others live)
and AGDEV_SERVICE_TRIAL (set only in a trial: it must not write where the
live one keeps the person's work). It gets no secret of the live service.
The trial ends with the run (completed, stopped, cancelled), with end, or 48
hours after it was asked; its processes and its folder are then removed. It
is not a place to keep anything. Inside an attempt it is this run's; a
person names the run with --run. try and end write the cluster's trials;
show reads.`,
  integrate: `agdev core run integrate <run> [--dry-run|--status] [--by <actor>]

Integrates the actual saved run copy into its recorded target branches.
No approval, agreement, acceptance or completed graph is required. An open
attempt finishes before integration; explicit stop/cancel intent remains.
--dry-run combines locally without pushing or recording an integration.
--status reads the journal. Actual conflicts name files: fetch the target,
merge and resolve in the run copy, commit the resolution, then retry.
Later reports and changes integrate without renewed acceptance. Writes commits and the integration journal; --status reads only.`,
  reversal: `agdev core run reversal <run>

What undoing the run involves (p9, docs/integration.md). Reads only; it
changes nothing. Cancelling keeps a run's work. Work that was never
integrated is on the run's own branch and in its copy: discarding it needs no
rollback on a shared branch. An integrated result is undone as new work — a
new run that names this one as its predecessor and reverts, with new
commits, exactly what each integration brought: per repository the target,
the commits before and after, the commits and files in between, and the
target's later commits (kept). A submodule is reverted in its own repository
(possibly shared with other projects), and the root then records that new
commit; moving the root's gitlink back alone does not undo the submodule.
Effects outside Git (deployments, data elsewhere, served presentations) are
named, never claimed undone.`,
  events: `agdev core run events <run> [--since <seq>]

The coordination events selected from committed history entries — started,
question, answered, reported (a node's report), node-completed (manual
policy), failed, held (stopped, interrupted, unknown), resumed, completed,
decided, cancelled — each with a stable id
(<project>/<workflow>/<run>#<seq>:<type>) and a pointer to the record. Reads only.`,
  stop: `agdev core run stop <run> --reason <text> [--because answer:<q>[:<n>]|instruction:<i>]

Holds the run: execution stops and nothing begins until agdev core run resume. Its
plan, records and unfinished work stay in its own working copy (saved to its
run branch at the stop's checkpoint); other requests in the project go on
meanwhile. While an attempt executes, the stop is a request until the
executor confirms the process is gone (the record shows "stopping"); then
the run is held as stopped. Without an attempt, it is held at once (for
example while it waits for a person: an answer then does not resume it).
An executing agent records it as itself; --because names the person's answer
or instruction it acted on. Writes run.json.`,
  recover: `agdev core run recover <run> --incident <id> --attempt <ended attempt> --reason <text> [--expect-seq <n>] [--by <name>]

A recovering agent continues a run held as interrupted or unknown, or whose
continuation nothing queued — ready work or a recorded answer, no hold, no
job (observer p3, docs/observation.md). --attempt is the run's last attempt
(none when it never had one). Not a person's resume: the record names the
incident, the attempt whose end held the run (--attempt, agdev core run show says
it: the hold follows control.last) and who recovered it. Run from a recovery
run's attempt (WFE_ATTEMPT), it records as that run's agent and names its run
and attempt; outside an attempt --by names the recorder.
Refused (exit 1) when: the hold is a person's (stopped), the run is cancelled,
or it is not held and nothing in it waits for the executor or a job is queued
(recover-human-hold, run-cancelled, state, recover-owned); the hold follows
another attempt (recover-stale); --expect-seq is outdated (outdated); a
process of the run still lives on this host (recover-process-alive). WFE
counts no budget: Observer assigns at most max_assignments recoveries per
incident (2 by default), then tells the owners. A recovery also lifts a
hand-off (agdev core run handoff) with the hold. The same incident and attempt are recorded once. On success the resumption is
queued; the next attempt's brief says it was continued by recovery and why.
It grants no replay of side effects, no acceptance, no plan change and no
answer. Writes run.json.`,
  session: `agdev core run session <run> [--retire --reason <text> [--because answer:<q>[:<n>]|instruction:<i>]]

The run's harness sessions (agent_session p1, docs/sessions.md): its frozen
session policy (fresh: a new conversation every attempt; run: later
attempts resume the run's retained conversation), each session's id, the
attempts it served, the configuration it was created under, and why each
earlier one was replaced or retired. Transcripts stay on the execution host;
the record keeps identities only.
--retire ends the current session between attempts: the next attempt starts
a new one from the run's records. For a session that is unusable (corrupt,
or a conversation that keeps failing on resume) or when its context should
not be carried on. Refused while an attempt is open or a process of the run
lives. It changes no hold: a held run still needs a resume or a recovery.
Writes run.json.`,
  resume: `agdev core run resume <run> --reason <instruction> [--because answer:<q>[:<n>]|instruction:<i>] [--profile <name>]

Resumes a run held as stopped, interrupted or unknown: the instruction, after
looking at the run's copy and records. It queues the executor; the next
attempt works in the same copy, from the run's own base (the project's newer
commits are not merged in; the brief names them). Refused after cancellation.
--because names the person's words it follows. --profile <name> moves the
run to another of the execution host's profiles (which model serves it) for
every later attempt; the agent, guides and access stay the definition's, and
a profile the host does not offer makes the next job wait. Writes run.json.`,
  assign: `agdev core run assign <run> --node <worker> --reason <why> --by <name> [--amend]

The run is performed by another execution node (worker) from its next attempt
on (docs/workers.md *Placement*). Refused while an attempt is open. Recorded with
who and why; nothing moves a run by itself. Its queued job waits for that
worker; a start admitted for the earlier placement no longer holds (the job
awaits a decision again, unless a standing decision for the new placement
admits it). A session (execution.session: run) is not carried to another node:
its next attempt starts a new one from the records. Writes run.json.

A run whose request required a worker (agdev core request --node, agdev core
delegate request --node) moves elsewhere only with --amend, and only from the
owner's own shell on the coordinator: inside an executing attempt or through a
worker the amendment is refused (placement-authority), whatever --by names.
Without --amend the conflict is refused (placement-required), naming who set
the requirement. An amendment is kept as the run's constraint from then on.
agdev core run show prints the placement (required, preferred, current,
constraint, revision); its JSON has "placement".`,
  transfer: `agdev core run transfer <run> <node> --to <worker> --reason <why> --handoff <text|@file> [--input <ref>]… [--receipt <key>]

From the attempt executing <node> (WFE_ATTEMPT; docs/runs.md *Transfers*): the
node's work must continue on another worker of this installation (a GPU, a
display, a tool only it has), discovered after the work began. This is not
"run handoff" (a person's part on a held run).

Accepted, <node> waits on the transfer and the run is fenced: nothing else of it
begins until the move is assigned. Then end your turn normally — that is the
clean yield; nothing else is recorded meanwhile except finishing touches
(progress, artifacts). WFE verifies your copy's publication, coordination (or
the automatic policy) assigns the run to <worker>, and one continuation starts
there, told your --reason, --handoff and --input references; it starts <node>
first. No instruction is needed for it.

Before: commit or record what the destination needs; worker-local files that
are not in the copy (ignored folders, /tmp, the run envelope) are not carried —
publish them (artifact, output) or name how to rebuild them in --handoff.
Refused, with nothing recorded: the same worker (no move needed: go on here), a
worker the run must not leave (a required or pinned worker — the owner amends
it), another node still running, a question of <node> open or answered and not
taken up, a delegation fact not taken up, a managed process or presentation of
<node> still holding the source worker, a worker without transfer support, a
copyless run to a remote worker, a missing copy. The same --receipt with the
same content answers the recorded transfer; other content is refused.`,
  'transfer-withdraw': `agdev core run transfer-withdraw <run> <transfer> --reason <why>

From the source attempt, before it ends: keep the work here; <node> is running
again and the held jobs come back.`,
  'transfer-resolve': `agdev core run transfer-resolve <run> <transfer> --withdraw|--proceed|--retarget <worker> --reason <why> [--by <name>]

An authorized resolution of a transfer that cannot go on by itself (the owner's
shell on the coordinator, or a recovering agent's attempt of another run; never
the run's own attempt):
  --withdraw   the work stays where the run is placed; <node> is running again
               and one continuation is queued there (a held run first needs
               run resume or recover)
  --proceed    an uncertain yield (the source ended interrupted or lost) is
               accepted as a yield — its copy is still verified; an unverified
               publication (a worker without the copy) is accepted as it is; a
               refusal goes back to coordination
  --retarget   another destination: a new transfer tied to this one, whose
               publication is verified again and which needs approval again
agdev core run show <run> prints the transfer, its phase and who acts next.`,
  'transfer-inspect': `agdev core run transfer-inspect <run> [--json]

The run's open transfer (or its last closed one) as Observer sees it (ch-0012 p4,
docs/observation.md *Worker transfers*): identity, phase and the entry that began
it, the source checkpoint, the index row, decisions, jobs, attempts, both workers,
what is absent or contradictory — and the one repair the evidence allows now
(resubmit-checkpoint, record-publication, restore-need, derive-assignment,
derive-continuation, or none with why), with its basis: --transfer, --phase-seq,
--generation and --revision for transfer-repair. Reads only.`,
  'transfer-repair': `agdev core run transfer-repair <run> --incident <id> --effect <effect> --transfer <uid>
      --phase-seq <n> --generation <n> --revision <rev> --reason <what you checked> [--json]

The recovery role's guarded request that WFE restore ONE missing effect of a
transfer (ch-0012 p4, docs/runs.md *Repairing a stalled transfer*). Only the open
attempt of a recovery run that Observer assigned this incident on this run may
ask (WFE_ATTEMPT, or --attempt); a name alone grants nothing. The evidence is
read again under the transfer's lock: a changed phase entry, generation or
placement, a hold, a stop, an open attempt, a cancellation or another allowed
effect returns the fresh inspection and writes nothing. Then WFE applies the one
effect through its normal routine for that phase only — resubmit the source
checkpoint to its owner (WFE, or the source worker's due path), record the
verified publication, rewrite the index and ask coordination to look, make the
automatic assignment (no coordination), or derive the owed continuation. Never a
synthetic instruction, a manual start, a forced assignment, a new child, a
fabricated publication or an approval. Recorded under transfer-repair:<incident>:
<transfer>:<effect>:<phase seq>:g<generation>; a repeat returns the recorded
outcome. Stop after it: Observer verifies the effect from a later observation.`,
  access: `agdev core run access <run> [--path <project-relative path>]

Shows binding descriptions and the explicit target path. Readonly and
if-unchanged declarations are historical descriptions, not write or merge
permissions. Project content is editable without a binding declaration. Reads only.`,
  input: `agdev core run input <run> <node> --ref shared://<share>/<path>[/] [--stage copy|in-place]

Selects an input set for a running node (docs/shares.md): the files the
reference holds on this host now, each by path, size and sha256, written to
inputs/i<n>.json in the run folder and recorded (input.select). --stage copy
(default) also copies them into the run envelope's inputs/i<n>/ (../inputs/ from the checkout) and
verifies the copy: work reads that copy, so a later change on the share does
not reach the run. --stage in-place reads them where they are; use agdev core run
inputs --verify before relying on them again. A reference that is not
mounted, missing or empty is refused (nothing recorded). Selecting the same
reference again makes a new set; nothing replaces one. Writes run.json.`,
  inputs: `agdev core run inputs <run> [--verify <i>|--verify-all] [--quick]

The run's references (written in its input) and input sets: digest, files,
bytes, staging, the last check and where they are on this host. --verify
re-reads a set (the staged copy, or the share for in-place) against its
manifest and records what it found: verified, changed or missing — a changed
input is recorded, never silently consumed. --quick compares sizes only.`,
  attach: `agdev core run attach <run> <path> [--node <node>] [--title <text>]

Records an artifact reference (a report, a result file). <path> is
project-relative, relative to the current directory, or a file name in the
run folder. A missing file is recorded and shown as missing. Writes run.json.`,
  adjust: `agdev core run adjust <run> --definition <file|-> --reason <text> [--source agent|request|answer:<q>|instruction:<i>|agreement:<q>|person] [--dry-run] [--expect-revision <r>]
agdev core run adjust <run> --fragment <id> --at <node> [--with <yaml>] [--replace=<yaml>] [--omit <node,…>] [--reason <text>] [--source …] [--dry-run]

--fragment puts a fragment of the run's catalog snapshot (agdev core run nodes <run>
lists them; e.g. standard-work: work, present, agent review, human review,
cleanup) at the position of a node that has not started (typically the
placeholder): that node goes, edges into it reach the fragment's entry and
edges out of it leave its exit. Then add, change or remove nodes as the
request needs with --definition, as for any adjustment.
What is this run's own inside the fragment, by the fragment's node ids:
--with '{human-review: {description: …}}' changes texts (name, description,
repositories, confirms, expectations); --replace='{human-review: {type: talk,
name: …, description: …}}' puts a whole node of its own there, keeping the
edges; --omit present,cleanup leaves nodes out and joins their neighbours
(not the entry or the exit).

Records a revision of the work graph, bindings, documentation or execution
choices, including running and completed work. Default source is agent;
no question, answer take-up or human agreement is a prerequisite.
--dry-run shows changes without writing. --propose <name> saves an optional
proposal. --completing <node> --outcome <text> records a revision and that
running node's completion atomically; the completion is checked for
reminders as in agdev core run complete, on the revised graph. Stale revisions and
writers receive concrete diagnostics so the agent can re-read and retry.
Work that already happened without a node is recorded with agdev core run
record-done instead. Examples are replaced here too (agdev core run help specialize).
Writes revision files and run.json.`,
  specialize: `Specializing examples: there is no separate command; it is one agdev core run adjust.

An example (example: true) is a model for concrete work and cannot be started.
Choose the concrete tasks and their count from the request and the group's
description. Edit the definition in force (agdev core run revisions <run> --show <r>),
and in one revision:
- add the concrete nodes, each with the type, target, expectations and knowledge it
  needs (agdev core run help knowledge; say in --reason why a selection differs from the example's),
  and specializes: {examples: [<example ids it replaces>], revision: <the revision
  they were read from>}. One example may become several nodes, several one, or none;
- remove the examples, or drop example: true from one that becomes the work in place;
- update groups.<id>.members to the actual nodes, in order (an empty list is valid);
- state every dependency under edges. Nothing is guessed from list order. A revision
  is refused when what led through a removed example no longer leads to what followed it;
- say in --reason what was chosen and why, including any omitted work.

agdev core run adjust <run> --definition <file> --reason <text> --dry-run shows the
result; a node with execution history cannot become an example. Earlier revisions
keep the original examples and membership.`,
  knowledge: `Knowledge on a node: there is no separate command; it is one agdev core run adjust.

A node's knowledge field lists categories and the findings selected under them
(docs/knowledge.md, On a node). It points at knowledge. It requires no reading, is
no proof of use or success, and gates nothing: preferred or required outcomes are
expectations. A category with nothing selected is valid, and a concrete node may
refine what an example only intended.

To change a selection, edit the definition in force (agdev core run revisions <run> --show <r>):

  knowledge:
    - category: motion                  # intent, with or without findings
      note: why this node points at it  # optional
      findings:                         # agdev core knowledge ref <id> --category motion prints this

and apply it with agdev core run adjust <run> --definition <file> --reason <text>, saying in
--reason why the selection changed. Removing or replacing a reference leaves it in
earlier revisions and the node's history; a newer revision of a finding is taken
only by selecting it again. Candidates: agdev core knowledge list --category <c>, or --text
<words> when another category's technique is what you need.

What you actually did with a finding is your report's knowledge-decisions block
(agdev core knowledge cite <id> --node <node>), read back by agdev core knowledge decisions. It is
separate from the selection: a reference may be selected and rejected, or used
without having been selected, and adopted is not inferred from either.`,
  expectation: `agdev core run expectation <run> <node> <key> met|unmet|unverified [--note <text>] [--artifact <path>]... [--commit-id <sha>[@<repository>]]... [--entry <seq>]... [--presentation <p>]... [--output <o>]... [--question <q>]...

States whether a result met one of its node's expectations. Met needs evidence or
an explanation; unmet needs an explanation of what was delivered instead and why.
Evidence is checked to exist, not judged: --artifact files of the run's copy (by
hash), --commit-id commits, --entry history entries, and this run's presentations,
outputs and questions. A later statement of the same key replaces it; history
keeps both. Recorded inside an attempt, it is labeled as the agent's report. It
permits and proves nothing, and a statement never made reads as unverified.
A required expectation that is unmet stays visible on the finished run. Writes run.json.`,
  nodes: `agdev core run nodes <run> [--show <template>]

The person's node catalog as this run was given it at creation (docs/node-catalog.md):
the activities they recognize as distinct workflow steps, each with how they
expect it to appear (expectation) and what the agent performing it does
(description). A catalog edit after the run was created does not change it.
The person recognizes these activities as distinct steps. When one is
relevant to the run's request, it is performed as a node of its own as far as
possible, not inside another node such as a talk; not an absolute rule, and
where the nodes go is the designer's choice, made from the request and the
current workflow (workflow_editor fix3). A node from one of them: agdev core nodes instantiate
<template> --run <run> --file <draft> (agdev core nodes help), then agdev core run adjust.
Also says when the catalog was unavailable at creation, or when the run
predates catalogs. Reads only.`,
  'record-done': `agdev core run record-done <run> (--template <t> | --type do|study|talk --name <text> --id <node>) [--id <node>] [--after <node>]... [--before <node>]...
    --outcome <text> --reason <text> [--artifact <path>]... [--commit-id <sha>[@<repository>]]... [--entry <seq>]...
    [--question <q>]... [--output <o>]... [--presentation <p>] [--started-at <time>] [--ended-at <time>] [--expect-revision r<n>]

Records work that already happened, without its own node, as a completed
node (workflow_editor fix5). One entry adds a revision with the node and
records it done: no start, no completion event, nothing scheduled in
between, and nothing is run, launched, dispatched or answered. The run's
history stays as it was (a talk's outcome keeps its words); the node appears
from the new revision on, marked "recorded afterwards" in the graph, its
details and the history.
  --template <t>   a template of the run's catalog (agdev core run nodes): the node is
                   made from it, with its provenance. Without one, --type,
                   --name and --id describe the node.
  --id <node>      its id (default: the template's id, made unique).
  --after/--before where it goes: after nodes completed or under way (the talk
                   it was done inside may still be running), never future work.
  --outcome        what the work produced or concluded.
  --reason         why it is recorded afterwards (where it was done, e.g.
                   inside the talk).
  Evidence, each checked to exist: --artifact (a file of the run's copy, by
  hash), --commit-id (a commit of the run's copy or of a repository in it),
  --entry (an earlier entry of this run, e.g. the talk's completion),
  --question, --output, --presentation (an existing presentation that shows
  this work: linked to the node; its registration stays as it was).
  --started-at/--ended-at: the work's own times as you know them, recorded
  as reported; leave them out when unknown.
Work that has not happened yet is not recorded here: add it as pending work
with agdev core run adjust and do it there. A presentation that was never made is
not repaired by declaring it done. Refused while another attempt executes
the run. Retransmission with the same --receipt records nothing new.
Writes the revision file and run.json.`,
  revisions: `agdev core run revisions <run> [--show r<n>] [--diff r<a> r<b>]

The run's definition revisions: the original (r1) and each adjustment —
parent, reason, source, who, when and what it changed. --show prints a
revision's definition; --diff compares two (authored nodes and edges).
Reads only.`,
  'look-over': `agdev core run look-over <file|-> --occasion <label> [--ref <url or run>] [--via <service>] [--receipt <id>] [--because instruction:<i>|answer:<q>]

Records that the person looked over these finished runs together, on an
occasion, without assessing each one (docs/reviews.md *Looked over together*,
expo p2). <file> (or - for standard input) lists one run per line as <project>/<workflow>/<run> (a JSON
array is read too). Each run is written under its own lock and gets one
lookedOver entry {by, at, occasion: {label, ref?}, via, service?}; the answer
says per run recorded, already (the same receipt) or skipped with why (not
completed, cancelled, unknown). One run that cannot be recorded does not fail
the others.

It is the person's: outside an attempt it is recorded as the installation's
person. From an executing attempt it relays the person's own words and needs
--because instruction:<i> or answer:<q> of the attempt's own run; the person is
recorded as by and the agent as relayed.by. It is not a review, not an
approval, not an acceptance of a delegated result and not permission to
integrate; it changes no node, wakes nothing and queues nothing.

The level each run has (reviewed > looked-over > none) is in agdev core run list,
--json and agdev core runs finished.`,
  decide: `agdev core run decide <run> --decision accepted|rejected --evidence <ref> --by <actor> [--note <text>]
agdev core run decide <run> --decision accepted|rejected --question <q> [--note <text>]

Records a decision with the actual actor and evidence. A question-based
decision identifies the answer and content it refers to; it never invents
an answer. Decisions are independent of execution and integration. Writes run.json.`,
}

export function runIndex(): string {
  return `agdev core run — workflow runs (docs/runs.md)

  create <workflow> …      create a run: input, fixed definition bundle, run.json
  list [<workflow>]        runs, their state and what waits for whom
  show <run>               one run in full (--history, --rev [root:]<commit>)
  state <run>              current state and pending input only (--since <seq>: entries after it)
  check [<run>]            check records and their definition copies
  discard <run>            delete a finished run's folder now (docs/storage.md *Lifetime*)
  start <run> <node>       record a start (ready nodes), resume, or restart a failed node; answers with the node's brief
  node <run> <node>        a node's brief (description, expectations, guide, what follows), recording nothing
  progress <run> <node>    add a progress note
  wait <run> <node>        wait for an external result
  complete <run> <node>    record completion with an outcome
  fail <run> <node>        record a failure
  cancel <run> [<node>]    drop a node (the steps after it go on) or end the run (final)
  stop / resume <run>      hold (work kept; others go on), resume a held run
  handoff <run>            hand an interrupted hold to a person: what they must do, what to run then
  assign <run>             perform the run on another execution node from its next attempt
  transfer <run> <node>    from a running attempt: continue the node's work on another worker (clean yield)
  transfer-withdraw / transfer-resolve   withdraw it (source attempt) or resolve it (owner, recovery)
  transfer-inspect / transfer-repair     what Observer sees of a transfer; the recovery role's guarded repair of one effect
  recover <run>            a recovering agent continues an interrupted/unknown hold (incident, attempt)
  session <run>            the run's harness sessions; --retire ends the current one
  service try|show|end     a trial: the project's services from this run's commit, beside the live ones
  events <run>             notification-worthy events (selection only)
  io <run>                 the run's detailed IO channel; one IO entry in full (--attempt, --line)
  choice <run> --here|--other <wf>   whether this workflow serves the request; --other hands it back (the requester answers)
  ask / answer / take-up / withdraw    questions
  instructions / instruct / ack       additional instructions: list, give, acknowledge
  correction <run> [<c>]   a delegating or requesting run returned this run's result: list, take up, --no-change
  result <ws>/<wf>/<run>   a run's latest result: the claim beside its records, what to judge, and who may return it
  return <ws>/<wf>/<run>   as the run that requested it, return its result for correction
  access <run> [<path>]... what the run's definition declares for a path
  brief <run> [--resume]   the brief an attempt would be given now (preview; records nothing)
  attach <run> <path>      record an artifact
  input / inputs <run>     select an input set from a shared:// reference; list and verify them
  decide <run>             record acceptance or rejection of the result
  integrate <run>          bring saved work into the shared branches (or --dry-run, --status)
  reversal <run>           what undoing the run involves (facts only)
  adjust <run>             change the run's future work (a recorded revision)
  expectation <run> <node> <key>  state whether a result met an expectation
  record-done <run>        record work already done without a node as a completed node
  revisions <run>          the original definition and each adjustment
  nodes <run>              the person's node catalog as this run was given it

agdev core run help <subcommand> for inputs, reads/writes and results.
${COMMON}`
}

// ---- helpers ---------------------------------------------------------------------

function readInput(c: RunCli, file: string): string {
  try { return readFileSync(file === '-' ? 0 : resolve(file), 'utf8') } catch (e) { throw c.refused(`cannot read ${file === '-' ? 'standard input' : file}: ${(e as Error).message}`) }
}

function need(c: RunCli, k: string, what: string): string {
  const v = c.opt(k)
  if (!v?.trim()) throw c.usage(`--${k} is required: ${what}`)
  return v
}

function entrust(c: RunCli, text: string): EntrustRef {
  if (text.startsWith('file:')) return { kind: 'file', path: text.slice(5) }
  if (text.startsWith('note:')) return { kind: 'note', text: text.slice(5) }
  const m = /^([a-z0-9][a-z0-9_.-]*)\/(run-[a-z0-9][a-z0-9_.-]*)(?::([a-z0-9][a-z0-9_.-]*))?$/.exec(text)
  if (m) return m[3] ? { kind: 'run', workflow: m[1], run: m[2], node: m[3] } : { kind: 'run', workflow: m[1], run: m[2] }
  throw c.usage(`--entrusted-by "${text}" must be <workflow>/<run>[:<node>], file:<path> or note:<text>`)
}

// An artifact path: relative to the current directory when it exists there,
// a file of the run folder, or project-relative as given.
// p9: relative to the root the run's files are in (`root`): its own working
// copy, or the project workspace for a run without one.
function artifactPath(root: string, ref: RunRef, p: string): string {
  const abs = resolve(p)
  const exists = (f: string) => { try { readFileSync(f); return true } catch { return false } }
  if (isAbsolute(p) || exists(abs)) {
    const rel = relative(root, abs)
    if (rel.startsWith('..') || isAbsolute(rel)) throw new RequestError(400, `${p} is outside the project${root.includes('/.agdev/runs/') ? ' (this run\'s files are in its own working copy)' : ''}`)
    return rel.split(sep).join('/')
  }
  if (!p.includes('/') && exists(resolve(root, runDir(ref), p))) return `${runDir(ref)}/${p}`
  return p
}

// A path given on the command line as project-relative: relative to the
// current directory when that is inside the project, otherwise as written.
function projectPath(root: string, p: string): string {
  const rel = relative(root, resolve(p))
  return !rel.startsWith('..') && !isAbsolute(rel) && (isAbsolute(p) || relative(root, process.cwd()) !== '') ? (rel.split(sep).join('/') || '.') : p
}

// One line of a longer text, marked when something was left out.
const first = (t: string, n: number) => { const l = t.split('\n')[0]; return l.length > n || t.includes('\n') ? `${l.slice(0, n)}…` : l }

const ago = (at: string | null | undefined) => {
  if (!at) return '—'
  const s = Math.round((Date.now() - Date.parse(at)) / 1000)
  const span = s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`
  return `${at} (${span} ago)`
}

const isObjLike = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
function entryLine(e: HistoryEntry): string {
  const d = e as unknown as Record<string, unknown>
  // workflow_oriented p3: run.choice names its mode and target; its question is the service's, by id.
  const choice = e.op === 'run.choice' ? `${String(d.mode)}${isObjLike(d.target) ? ` ${String(d.target.project)}/${String(d.target.workflow)}` : ''}${e.change.question?.[1] ? `, question ${e.change.question[1]}` : ''}` : ''
  const subject = [d.node && `node ${d.node}`, choice, !choice && typeof d.question === 'string' && `question ${d.question}`, e.op === 'run.hand-back' && `answer ${String(d.answer)}`, d.path && `${d.path}`,
    e.op === 'instruction.receive' && `instruction ${e.change.instruction?.[1] ?? ''}`, Array.isArray(d.instructions) && `instructions ${(d.instructions as string[]).join(', ')} (${String(d.response)})`].filter(Boolean).join(', ')
  const moves = Object.entries(e.change.nodes ?? {}).map(([n, [a, b]]) => a === null ? `${n} added as ${b} (recorded afterwards)` : `${n} ${a}→${b}`)
  if (e.change.execution) moves.push(`run ${e.change.execution[0] ?? '—'}→${e.change.execution[1]}`)
  // improve_wfnode p1: an assessment's evidence is a list, its words are the status and note.
  const detail = e.op === 'run.choice' ? String(d.because ?? '') : e.op === 'expectation.assess' ? `${String(d.key)} on ${String(d.node)}: ${String(d.status)}${d.note ? ` — ${String(d.note)}` : ''}` : (d.reason ?? d.outcome ?? d.text ?? d.evidence ?? d.external ?? d.note ?? '') as string
  return `  ${String(e.seq).padStart(3)} ${e.at}  ${e.op.padEnd(17)} ${e.by} (${e.via})${subject ? `  ${subject}` : ''}${moves.length ? `  [${moves.join(', ')}]` : ''}${detail ? `\n${' '.repeat(30)}${first(detail, 140)}` : ''}`
}

// A correction as the run's agent reads it (fix6).
export function correctionLines(k: Correction): string[] {
  return [`  ${k.id} ${k.addressed ? `addressed (${k.addressed.how}, seq ${k.addressed.seq})` : k.takenUp ? 'taken up, not addressed yet' : 'received, not addressed'} — from ${k.from}${k.by !== k.from ? ` (relayed by ${k.by})` : ''} at ${k.at}, returning the result completed at seq ${k.result.seq} (${k.delegation ? `delegation ${k.delegation.uid}, request ${k.delegation.revision}` : `returned by its requesting run ${k.request?.run}`})${k.evidence ? `\n     checked: ${k.evidence}` : ''}`,
    `     why: ${first(k.reason, 400)}`, `     add: ${first(k.text, 600)}`, ...(k.takenUp?.note ? [`     note: ${first(k.takenUp.note, 300)}`] : [])]
}

export function describeRun(r: RunResponse, opts: { history?: boolean; url?: string | null; facts?: Pick<StatusFacts, 'job' | 'recovery' | 'delivery'> } = {}): string {
  const rec = r.record
  const lines: string[] = []
  if (r.revInfo) lines.push(`As committed in the ${r.revInfo.owner === 'root' ? 'project root' : 'devdocs repository'} at ${r.revInfo.commit.slice(0, 10)} (${r.revInfo.date}): ${r.revInfo.subject}${r.revInfo.root ? ` — the devdocs gitlink of root commit ${r.revInfo.root.slice(0, 10)}` : ''}`)
  // controllable_run p4: a deleted run without run.json is described from its summary.
  if (!rec && r.summary) {
    const x = r.summary.summary
    lines.push(`Run ${r.ref} — ${x.cancelled ? 'cancelled' : x.state}, ${r.deleted?.why === 'elsewhere' ? `made by ${r.deleted.by} (shared repository; its full record is in that installation's WFE)` : `deleted${r.deleted ? ` ${r.deleted.at}` : ''}`} (record: ${x.record}; read from ${r.summary.from === 'tombstone' ? 'its tombstone' : 'summary.json on the default branch'})`)
    if (opts.url) lines.push(`Browser: ${opts.url}`)
    lines.push(`Project: ${x.project}`, `Request: ${x.input.file}${x.input.author ? `, the words of ${x.input.author}` : x.input.requester ? `, by ${x.input.requester}` : ''}`, `Executor: ${x.executor.name}`,
      `Definition: ${x.definition.root} (${x.definition.source?.kind ?? 'unknown'}${x.definition.source && 'commit' in x.definition.source && x.definition.source.commit ? ` ${String(x.definition.source.commit).slice(0, 10)}` : ''})${x.definition.method ? `; method ${x.definition.method}` : ''}${x.definition.revisions ? `; ${x.definition.revisions} revision(s)` : ''}`,
      `Created ${x.created}; started ${x.started ?? '—'}; ended ${x.ended ?? '—'}; seq ${x.seq}`)
    if (x.cancelled) lines.push(`Cancelled by ${x.cancelled.by}: ${x.cancelled.reason}`)
    lines.push('Nodes:', ...Object.entries(x.nodes).map(([id, n]) => `  ${id.padEnd(20)} ${n.state}${n.outcome ? ` — ${n.outcome}` : ''}${n.failure ? ` — failed: ${n.failure}` : ''}`))
    if (x.decisions.length) lines.push(`Decisions: ${x.decisions.map(d => `${d.decision} by ${d.by}`).join(', ')}`)
    if (x.outputs?.length) lines.push('Shared outputs:', ...x.outputs.map(o => `  ${o.id} ${o.title} (${o.candidate}) ${o.count} files, ${o.bytes} bytes — ${o.ref}`))
    if (r.files?.length) lines.push(`Committed files: ${r.files.map(f => f.name).join(', ')}`)
    if (x.recoveries) lines.push(`Recoveries: ${x.recoveries}`)
    return lines.join('\n')
  }
  if (!rec) {
    lines.push(`Run ${r.ref} (${r.dir}) cannot be used: ${r.problem?.code ?? r.problem?.kind}: ${r.problem?.message}`,
      'Nothing was changed. Restore or fix the files by hand; agdev core run check shows the difference.')
    return lines.join('\n')
  }
  const ex = rec.execution
  lines.push(`Run ${r.ref} — ${ex.state}   (${r.dir})`)
  if (!r.revInfo) lines.push(`Status: ${runStatus(rec, opts.facts ?? {}).text}`)
  if (opts.url) lines.push(`Browser: ${opts.url}`)
  const i = rec.input
  lines.push(requestFrom(i) === 'person'
    ? `Request: ${i.file}, the words of ${i.author}${i.recordedBy ? ` (recorded by ${i.recordedBy})` : ''}`
    : `Request: ${i.file}, by ${i.requester}${i.onBehalfOf ? ` on behalf of ${i.onBehalfOf}` : ''}; entrusted by ${i.entrustedBy?.kind === 'run' ? `run ${runKey(i.entrustedBy)}${i.entrustedBy.node ? ` node ${i.entrustedBy.node}` : ''}` : i.entrustedBy?.kind === 'file' ? `file ${i.entrustedBy.path}` : `note "${i.entrustedBy?.kind === 'note' ? i.entrustedBy.text : ''}"`}${i.original ? `; original input kept in ${i.original}` : ''}`)
  lines.push(`Executor: ${rec.executor.name} (backend: ${rec.executor.backend ?? 'unknown'})`)
  // agdev_core_redesign p12: the requested profile beside what the latest attempt actually ran on.
  if (rec.input.runProfile || rec.input.assignment || rec.control.profile || rec.control.attempts) lines.push(...profileLines(profileFacts(rec)))
  // ch-0012 p1: required, preferred, current worker and the constraint, from the one placement calculation.
  if (rec.executor.host) lines.push(placementLine(placementOf(rec)))
  // ch-0012 p3: transfers, the open one first, with who holds its next move.
  for (const t of Object.values(rec.transfers ?? {}).sort((a, b) => Number(transferOpen(b)) - Number(transferOpen(a)) || b.seq - a.seq).slice(0, 4)) {
    // ch-0012 p4: one presentation everywhere (transferProgress): source → target, phase and its age, the last
    // confirmed effect, the blocker, who moves next and what wakes it; a closed one in a line.
    const pr = transferProgress(rec, t)
    const age = pr.since ? ` for ${ageText(Date.now() - Date.parse(pr.since))} (since ${pr.since}, seq ${pr.sinceSeq})` : ''
    lines.push(`Transfer ${t.id}: ${t.node} ${pr.from} → ${pr.to} — ${t.phase.toUpperCase()}${age}${t.previous ? `; supersedes ${t.previous}` : ''}`)
    if (pr.open) lines.push(`  last confirmed: ${pr.confirmed}`, `  waits for: ${pr.blocker}`, `  next: ${pr.next}; wakes on ${pr.trigger}`, `  why: ${t.reason}`, `  hand-off: ${t.handoff.replace(/\s+/g, ' ').slice(0, 300)}`)
    else lines.push(`  ${pr.confirmed}${t.closed && t.phase !== 'taken-up' ? `; ${t.closed.reason}` : ''}`)
  }
  const defs = Object.entries(rec.definition.workflows)
  lines.push(`Project: ${rec.project}`)
  const fromText = { workflow: 'the workflow', project: 'project.yaml', installation: 'the installation\'s record.json', builtin: 'default' } as const
  lines.push(`Record: ${rec.definition.record ?? 'all'} (${fromText[rec.definition.recordFrom ?? 'builtin']}) — ${(rec.definition.record ?? 'all') === 'all' ? 'the whole run folder is committed' : rec.definition.record === 'documents' ? 'its documents, manifests and summary.json are committed; the rest lives with the envelope' : 'nothing is committed'}`)
  lines.push(`Definition (fixed): ${rec.definition.root} in ${r.dir}/definition/`)
  for (const [id, d] of defs) {
    const s = r.sources.find(x => x.workflow === id)
    const now = !s ? '' : s.status === 'same' ? `current ${s.file}: same${s.renamed ? ' (renamed)' : ''}` : s.status === 'changed' ? `current ${s.file}: changed since the snapshot${s.renamed ? ' (renamed)' : ''}` : s.status === 'deleted' ? 'not in this workspace (the run\'s source is in definition.source)' : `bundle: ${s.detail}`
    lines.push(`  ${id.padEnd(20)} approvals at creation: intent ${d.approvals.intent}, definition ${d.approvals.definition}${now ? `; ${now}` : ''}`)
  }
  if (rec.definition.revisions?.length) lines.push(`Adjusted: revision ${rec.definition.active} in force (${rec.definition.revisions.map(v => `${v.revision} from ${v.parent} by ${v.by}: ${first(v.reason, 80)}`).join('; ')}); the original stays in definition/ (agdev core run revisions)`)
  // The person's node catalog this run was given (p7/ex1).
  const cat = r.catalog
  if (cat) lines.push(cat.state === 'supplied' ? `Node catalog: ${cat.snapshot.templates.length ? `${cat.snapshot.templates.length} template${cat.snapshot.templates.length === 1 ? '' : 's'} (${cat.snapshot.templates.map(t => `${t.id} r${t.revision}`).join(', ')})` : 'empty'}, frozen at creation in ${cat.file} (sha256 ${cat.sha256.slice(0, 12)}…; agdev core run nodes)` : cat.state === 'unavailable' ? `Node catalog: unavailable when the run was created — ${cat.problem}` : 'Node catalog: none supplied (created before p7/ex1)')
  if (rec.predecessor) lines.push(`Predecessor: ${runKey(rec.predecessor)}${r.predecessor?.problem ? ` — ${r.predecessor.problem}` : r.predecessor?.execution ? ` (${r.predecessor.execution})` : ''}`)
  lines.push(`Created ${rec.created}; started ${rec.started ?? '—'}; ended ${rec.ended ?? '—'}; last update ${ago(rec.updated)}; seq ${rec.seq}`)
  if (rec.cancelled) lines.push(`Cancelled by ${rec.cancelled.by}: ${rec.cancelled.reason}`)
  const ho = rec.control.hold?.handoff // failure_farming p2
  if (ho) lines.push(`Needs a person: ${ho.to} — ${ho.needs}${ho.then ? `\n  Afterwards run: ${ho.then}` : ''}\n  (handed over by ${ho.by} at ${ho.at}${ho.incident ? ` for incident ${ho.incident}` : ''}; the run stays held ${rec.control.hold!.kind} until a recovery or a person's resume)`)
  const eff = effectiveOf(rec) // the revision in force (p7)
  const count = (c: Record<string, number>) => Object.entries(c).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'
  if (eff) {
    const split = splitCounts(eff, rec.nodes)
    lines.push(`Documentation policy: ${eff.policy}, ${describeSteps(docStepsOf(eff))} (frozen at creation, ${eff.compiler})${hasDocSteps(eff) ? ` — work: ${count(split.work)}; documentation steps: ${count(split.docs)}` : ''}`)
  } else lines.push('Documentation policy: none (created before p5; the authored graph)')
  lines.push(`Nodes (${count(ex.counts)}${ex.examples?.length ? `; ${ex.examples.length} example${ex.examples.length === 1 ? '' : 's'} not specialized` : ''}):`)
  const groupOf = (id: string) => Object.entries(eff?.groups ?? {}).find(([, g]) => g.members.includes(id))?.[0]
  for (const [id, n] of Object.entries(rec.nodes)) {
    let what = ''
    if (eff?.nodes[id]?.example) { lines.push(`  ${id.padEnd(20)} example   a model for concrete work, not a task${groupOf(id) ? `; in list ${groupOf(id)}` : ''}; replace it with agdev core run adjust (agdev core run help specialize)`); continue }
    if (n.state === 'pending') what = ex.ready.includes(id) ? 'READY to start' : ex.blocked.includes(id) ? `blocked: a predecessor failed${rec.drops ? '' : ' or was cancelled'}` : eff && droppedNode(rec.nodes, eff, id, rec.drops) ? `dropped with ${eff.nodes[id]?.step?.for} (cancelled): not written, not waited for` : 'waits for predecessors'
    else if (n.state === 'running') what = `reported started ${n.started}; last update ${ago(n.updated)}`
    else if (n.state === 'waiting' && n.wait) what = `waits: ${n.wait.reason}; next move: ${holderOf(rec, id)}${'external' in n.wait.on ? `; awaiting ${n.wait.on.external}` : ''}`
    else if (n.state === 'completed') what = `${n.retrospective ? `RECORDED AFTERWARDS by ${n.retrospective.by} at ${n.retrospective.at} (nothing ran it then: ${first(n.retrospective.reason, 80)}${n.retrospective.reported.started || n.retrospective.reported.ended ? `; reported work time ${n.retrospective.reported.started ?? '?'} – ${n.retrospective.reported.ended ?? '?'}` : ''}); ` : ''}outcome: ${first(n.outcome?.text ?? '', 120)}`
    else if (n.state === 'failed') what = `failure: ${n.failure?.reason}`
    else if (n.state === 'cancelled') what = `cancelled: ${n.cancellation?.reason}`
    const last = n.notes.at(-1)
    const step = eff?.nodes[id]?.step
    const doc = step ? `\n${' '.repeat(33)}${step.purpose}: ${r.dir}/${step.output}${n.document ? ` (checked: ${n.document.bytes} bytes, sha256 ${n.document.sha256.slice(0, 12)}…)` : r.files.some(f => f.name === step.output) ? ' (written, not yet recorded)' : ' (not written yet)'}${n.agreement ? `; agreed in ${n.agreement.question}` : ''}` : ''
    lines.push(`  ${id.padEnd(20)} ${n.state.padEnd(9)} ${what}${doc}${last && n.state !== 'completed' ? `\n${' '.repeat(33)}note: ${first(last.text, 120)}` : ''}`)
  }
  if (ex.ready.length) lines.push(`Ready: ${ex.ready.join(', ')}`)
  for (const [id, g] of Object.entries(eff?.groups ?? {})) lines.push(`Group ${id} "${g.name}" (${g.kind}, ${g.cardinality}): ${g.members.join(', ') || '(no items)'}${g.description.trim() ? `\n${' '.repeat(33)}${first(g.description.trim(), 300)}` : ''}`)
  for (const v of rec.definition.revisions ?? []) for (const x of v.examples ?? []) lines.push(`Example ${x.example} of ${v.parent}: ${x.replacedBy.length ? `replaced by ${x.replacedBy.join(', ')}` : 'omitted'} in ${v.revision} ("${first(v.reason, 120)}")`)
  const expected = expectationStates(rec)
  if (expected.length) {
    lines.push('Expectations:')
    for (const x of expected) lines.push(`  ${x.node}: ${x.label} · ${x.strength === 'required' ? 'Required' : 'Preferred'} · ${assessmentWords(x)}${x.assessment ? ` (reported by ${x.assessment.by}${x.assessment.reporter === 'agent' ? ', agent' : ''}${x.assessment.note ? `: ${first(x.assessment.note, 200)}` : ''}${x.assessment.evidence.length ? `; evidence: ${x.assessment.evidence.map(e => e.kind === 'artifact' ? e.path : e.kind === 'commit' ? e.commit.slice(0, 10) : e.kind === 'entry' ? `entry ${e.seq}` : `${e.kind} ${e.id}`).join(', ')}` : ''})` : ''}${x.note ? `\n${' '.repeat(33)}note: ${first(x.note, 200)}` : ''}`)
  }
  const pointed = Object.entries(eff?.nodes ?? {}).filter(([id, n]) => n.knowledge?.length || knowledgeHistory(rec, id).changes.length)
  if (pointed.length) {
    lines.push('Knowledge selected on nodes (a selection: not proof of reading, use or success; what the agent says it did: agdev core knowledge decisions):')
    for (const [id] of pointed) {
      const k = knowledgeHistory(rec, id)
      const words = (l: typeof k.current) => l.map(a => `${a.category ?? 'no category'}: ${a.findings?.length ? a.findings.map(f => `${f.id}@${f.commit.slice(0, 10)}`).join(', ') : 'nothing selected'}`).join('; ') || 'nothing'
      lines.push(`  ${id}: ${words(k.current)}`)
      for (const c of k.changes) lines.push(`    changed in ${c.revision} from ${words(c.before)}: ${c.reason}`)
    }
  }
  const qs = Object.values(rec.questions)
  if (qs.length) {
    lines.push('Questions:')
    for (const q of qs) {
      lines.push(`  ${q.id} ${questionState(q).padEnd(9)} to ${q.to}${q.node ? ` (node ${q.node})` : ''}, asked by ${q.askedBy}: ${first(q.text, 400)}`)
      if (q.scope) lines.push(...bindingLines(q.scope, '     '))
      q.answers.forEach((a, k) => { lines.push(`     answer ${k}${q.takenUp?.answer === k ? ' (taken up)' : ''} from ${a.from}${a.by !== a.from ? `, recorded by ${a.by}` : ''} via ${a.via}: ${first(a.text, 400)}`); if (a.scope) lines.push(...decisionLines(a.scope, '       ')) })
      if (q.withdrawn) lines.push(`     withdrawn by ${q.withdrawn.by}: ${q.withdrawn.reason}`)
    }
  }
  const ins = Object.values(rec.instructions ?? {})
  if (ins.length) {
    const pending = ins.filter(i => !i.ack)
    lines.push(`Instructions (${pending.length ? `${pending.length} NOT ACKNOWLEDGED — the next node start and the last completion wait for agdev core run ack` : 'all acknowledged'}):`)
    for (const i of ins) lines.push(...instructionLines(i))
  }
  if (r.artifacts.length) lines.push('Artifacts:', ...r.artifacts.map(a => `  ${a.path}${a.exists ? '' : ' (missing)'}`))
  // Shared areas (project_migration p6): what the input pointed at, the
  // input sets and the outputs, as this host reaches them now.
  const sh = r.shares
  if (rec.input.references?.length) lines.push('Shared references:', ...rec.input.references.map((x, k) => `  ${x.ref}  ${sh?.references[k]?.state ?? 'not checked'}`))
  if (rec.inputs) lines.push('Input sets:', ...Object.values(rec.inputs).map(x => `  ${x.id} ${x.ref}: ${x.count} files, ${humanBytes(x.bytes)}, ${x.digest.slice(0, 19)}…, ${x.staging}${x.last && x.last.status !== 'verified' ? ` — ${x.last.status}` : ''}`))
  if (rec.outputs) lines.push('Outputs:', ...Object.values(rec.outputs).map(x => `  ${x.id} ${x.candidate} "${x.title}": ${x.count} files, ${humanBytes(x.bytes)}, ${x.digest.slice(0, 19)}…${x.last && x.last.status !== 'verified' ? ` — ${x.last.status}` : ''}${sh?.outputs[x.id]?.url ? `  ${sh.outputs[x.id].url}` : ''}`))
  if (rec.decisions.length) lines.push('Decisions:', ...rec.decisions.map(d => `  ${d.decision} by ${d.by} at ${d.at}; evidence: ${d.evidence}${d.note ? `; ${d.note}` : ''}`))
  if (r.files.length) lines.push(`Files in ${r.dir}/: ${r.files.map(f => f.name).join(', ')}; the fixed definition in definition/`)
  const hist = opts.history ? rec.history : rec.history.slice(-5)
  lines.push(opts.history ? 'History:' : `History (last ${hist.length} of ${rec.history.length}; --history for all):`, ...hist.map(entryLine))
  return lines.join('\n')
}

function adjustText(r: AdjustResult, ref: string): string {
  const a = r.authored
  const done = r.record && r.revision ? Object.entries(r.record.nodes).filter(([, n]) => n.state === 'completed').length : 0
  const lines = [r.problems.length ? `Not ${r.dryRun ? 'applicable' : 'applied'} (from ${r.parent}):` : r.duplicate ? `Already recorded: ${ref} follows ${r.revision ?? r.parent} (same receipt; nothing written again).` : r.revision ? `Applied: ${ref} now follows ${r.revision} (from ${r.parent}).${r.record?.history.at(-1)?.op === 'node.complete' ? ` ${(r.record.history.at(-1) as { node: string }).node} completed with it; ${done} node${done === 1 ? '' : 's'} completed, ready: ${r.record.execution.ready.join(', ') || 'none'}.` : ''}` : r.proposal ? `Proposal written: ${r.proposal} (nothing applied). Ask about it: agdev core run ask ${ref} <node> --about-adjustment <name> …` : `Applicable to ${r.parent} (dry run; nothing written).`]
  for (const p of r.problems) lines.push(`  ${p.code}: ${p.message}`)
  for (const n of r.notes ?? []) lines.push(`  note: ${n}`)
  lines.push(`  work added: ${a.added.join(', ') || '—'}; removed: ${a.removed.join(', ') || '—'}; changed: ${a.changed.map(c => `${c.id} (${c.fields.join(', ')})`).join(', ') || '—'}${a.restyled.length ? `; restyled: ${a.restyled.join(', ')}` : ''}`)
  const g = a.groups
  if (g) lines.push(`  groups added: ${g.added.join(', ') || '—'}; removed: ${g.removed.join(', ') || '—'}; changed: ${g.changed.map(x => `${x.id} (${x.fields.join(', ')})`).join(', ') || '—'}; reordered: ${g.reordered.join(', ') || '—'}`)
  const resolved = r.revision ? r.record?.definition.revisions?.find(v => v.revision === r.revision)?.examples : undefined
  for (const x of resolved ?? []) lines.push(`  example ${x.example}${x.group ? ` (${x.group})` : ''}: ${x.replacedBy.length ? `replaced by ${x.replacedBy.join(', ')}` : 'omitted; the reason explains it'}`)
  lines.push(`  graph: +${r.graph.added.length} −${r.graph.removed.length} nodes, +${r.graph.edgesAdded.length} −${r.graph.edgesRemoved.length} edges${r.graph.edgesAdded.length ? ` (new: ${r.graph.edgesAdded.map(([f, t]) => `${f} → ${t}`).join('; ')})` : ''}`)
  return lines.join('\n')
}

function instructionLines(i: Instruction): string[] {
  return [
    `  ${i.id} ${i.ack ? `acknowledged (${i.ack.response})` : 'received'} from ${i.from}${i.by !== i.from ? `, recorded by ${i.by}` : ''} via ${i.via} at ${i.at}${i.source ? ` (${sourceLabel(i.source)}${i.source.kind === 'zulip' ? ` in "${i.source.topic}"` : ''})` : ''}${i.during.length ? `; arrived while ${i.during.join(', ')} ran` : ''}: ${first(i.text, 400)}`,
    ...(i.ack ? [`     ${i.ack.by}${i.ack.attempt ? ` (attempt ${i.ack.attempt})` : ''} at ${i.ack.at}: ${first(i.ack.note, 300)}`] : []),
  ]
}

// ---- the command -----------------------------------------------------------------

export async function runCommand(c: RunCli): Promise<number> {
  const [sub, ...args] = c.positional
  if (!sub || sub === 'help') {
    const topic = args[0]
    console.log(topic && RUN_HELP[topic] ? `${RUN_HELP[topic]}\n\n${COMMON}` : runIndex())
    return topic && !RUN_HELP[topic] ? 2 : 0
  }
  // agdev_core_redesign p11: retired; deliveries go through the project command that offers artifact.submit.v1.
  if (sub === 'publish' || sub === 'outputs') throw c.usage(`agdev core run ${sub} was retired (agdev_core_redesign p11). ${sub === 'publish' ? 'Hand a finished folder over with the command that offers artifact.submit.v1: agdev commands --capability artifact.submit.v1 --json, then its --help (on A: agdev pj-curator submit <folder> --node <node> --title … --key … --candidate …).' : 'Look up and verify a run output with agdev pj-curator list|show|verify --project <p> --run <wf>/<run> [--output oN] [--quick] --json; agdev core run show <run> still lists the recorded outputs.'}`)
  if (!RUN_HELP[sub]) throw c.usage(`no run subcommand "${sub}" (see: agdev core run help)`)
  if (c.flag('help')) { console.log(`${RUN_HELP[sub]}\n\n${COMMON}`); return 0 }
  const wrap = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f() } catch (e) {
      if (e instanceof RequestError) throw c.refused(e.message, e.detail)
      throw e
    }
  }
  // expo p2: the person looked over several finished runs together.
  if (sub === 'look-over') {
    // The file is positional: --runs is a flag of other commands (the parser takes it as one).
    const file = args[0] ?? c.opt('runs')
    if (!file) throw c.usage('<file|-> is required: the runs, one <project>/<workflow>/<run> per line')
    const raw = file === '-' ? await new Promise<string>(res => { let t = ''; process.stdin.on('data', d => { t += d }); process.stdin.on('end', () => res(t)) }) : await (await import('node:fs/promises')).readFile(file, 'utf8')
    const runs = raw.trim().startsWith('[') ? (JSON.parse(raw) as unknown[]).map(String) : raw.split('\n').map(x => x.trim()).filter(x => x && !x.startsWith('#'))
    const label = c.opt('occasion')
    if (!label?.trim()) throw c.usage('--occasion <label> is required: on what occasion the person looked them over (free text)')
    const b = c.opt('because')
    const m = b ? /^(answer|instruction):([a-z0-9]+)(?::(\d+))?$/.exec(b) : null
    if (b && !m) throw c.usage('--because is answer:<question>[:<answer index>] or instruction:<instruction id>')
    const because = m ? (m[1] === 'answer' ? { kind: 'answer' as const, question: m[2], ...(m[3] ? { answer: Number(m[3]) } : {}) } : { kind: 'instruction' as const, instruction: m[2] }) : undefined
    const attempt = c.opt('attempt') ?? process.env.WFE_ATTEMPT ?? undefined
    const { lookOver } = await import('../server/lookOver.ts')
    const { loadRegistry } = await import('../server/registry.ts')
    const acc = await c.access!()
    const x = c.exec()
    const r = await wrap(() => lookOver({ workspaces: async () => (await loadRegistry(acc.registryFile)).workspaces, open: id => x.workspace(id), attemptRun: id => x.attemptRun(id), via: 'cli' }, {
      runs, occasion: { label, ...(c.opt('ref') ? { ref: c.opt('ref')! } : {}) }, ...(c.opt('via') ? { via: c.opt('via')! } : {}), ...(c.opt('receipt') ? { receipt: c.opt('receipt')! } : {}),
      ...(c.opt('by') ? { by: c.opt('by')! } : {}), ...(attempt ? { attempt } : {}), ...(because ? { because } : {}),
    }))
    const n = (st: string) => r.results.filter(x => x.status === st).length
    c.out([`Looked over by ${r.by} (${r.occasion.label}${r.occasion.ref ? `, ${r.occasion.ref}` : ''}): ${n('recorded')} recorded, ${n('already')} already, ${n('skipped')} skipped.`, ...r.results.map(x => `  ${x.status.padEnd(9)} ${x.run}${x.reason ? ` — ${x.reason}` : ''}${x.level ? ` (level ${x.level})` : ''}`)].join('\n'), r)
    return r.results.some(x => x.status !== 'skipped') || !r.results.length ? 0 : 1
  }
  // tidy p3: a requested run's result, read and returned across projects.
  if (sub === 'result' || sub === 'return') {
    const { parseRunName } = await import('../server/conversations.ts')
    const { assessRequested, requestedLines, returnRequested } = await import('../server/requestedResult.ts')
    if (!args[0]) throw c.usage('<workspace>/<workflow>/<run> is required')
    const target = await wrap(async () => parseRunName(args[0]))
    const store = c.exec().delegate
    if (sub === 'result') {
      if (c.opt('file')) {
        const { requestedFile } = await import('../server/requestedResult.ts')
        const f = await wrap(() => requestedFile(store, target, c.opt('file')!))
        c.out(`${f.path} (${f.bytes.length} bytes, sha256 ${f.sha256})\n${f.bytes.toString('utf8')}`, { path: f.path, sha256: f.sha256, bytes: f.bytes.length, text: f.bytes.toString('utf8') })
        return 0
      }
      const a = await wrap(() => assessRequested(store, target, c.opt('requester') ?? null))
      c.out(requestedLines(a, '').join('\n'), a)
      return 0
    }
    const seq = c.opt('result-seq') !== undefined ? Number(c.opt('result-seq')) : undefined
    if (seq !== undefined && !Number.isInteger(seq)) throw c.usage('--result-seq is the completing entry\'s seq (agdev core run result shows it)')
    const r = await wrap(() => returnRequested(store, target, { requester: need(c, 'requester', 'your run, <project>/<workflow>/<run>'), instruction: need(c, 'instruction', 'what to add or change'), reason: need(c, 'reason', 'why it is returned'), evidence: c.opt('evidence'), resultSeq: seq, attempt: c.opt('attempt') ?? process.env.WFE_ATTEMPT ?? undefined, by: c.opt('by'), receipt: c.opt('receipt'), via: 'cli' }))
    c.out(r.duplicate ? 'Already recorded (same receipt); nothing changed.' : `Returned ${args[0]}'s result for correction (${r.correction})${r.job ? `; job ${r.job} continues it` : ''}. Its next completion is a new result: await it (conversation ask --node <n> --run ${args[0]}) and check the correction itself.`, { ok: true, correction: r.correction, job: r.job, duplicate: r.duplicate })
    return 0
  }
  // service_needs p2 (docs/services.md, Trials): a trial of the project's services from the run's commit.
  if (sub === 'service') {
    const [act, ...names] = args
    if (act !== 'try' && act !== 'show' && act !== 'end') throw c.usage('agdev core run service try [<service>…] [--data empty|copy] | show | end   [--run <workspace>/<workflow>/<run>]')
    if (act !== 'try' && names.length) throw c.usage(`agdev core run service ${act} takes no service name: it is the run's whole trial`)
    const { parseRunName } = await import('../server/conversations.ts')
    const sv = await import('../server/services.ts')
    const tr = await import('../server/trials.ts')
    const { trialLine, trialRun, portVar, secretMissing } = await import('../shared/services.ts')
    const x = c.exec()
    const attemptId = c.opt('attempt') ?? process.env.WFE_ATTEMPT ?? undefined
    const named = c.opt('run') ? await wrap(async () => parseRunName(c.opt('run')!)) : null
    let target: { workspace: string; ref: RunRef }
    if (attemptId) {
      let row: ReturnType<ExecStore['attemptRow']>
      try { row = x.attemptRow(attemptId) } catch { row = undefined as never }
      if (!row) throw c.refused(`no attempt ${attemptId}`)
      if (row.state === 'ended') throw c.refused(`attempt ${attemptId} has ended; an ended attempt asks for nothing`)
      if (named && (named.workspace !== row.workspace || named.ref.workflow !== row.workflow || named.ref.run !== row.run)) throw c.refused(`attempt ${attemptId} is of ${row.workspace}/${row.workflow}/${row.run}: a run tries its own project's services from its own commit, not another run's`)
      target = { workspace: row.workspace, ref: { workflow: row.workflow, run: row.run } }
    } else if (named) target = named
    else throw c.usage('--run <workspace>/<workflow>/<run> is required outside a run\'s attempt')
    const tws = await wrap(() => x.workspace(target.workspace))
    const rec = (await wrap(() => readRun(tws, target.ref))).record
    if (!rec) throw c.refused(`${target.workspace} has no run ${runKey(target.ref)}`)
    const view = async () => {
      const desired = await sv.readDesired(c.area())
      return (sv.servicesView(c.area(), desired, x.workersState(), { secrets: await sv.secretStates(c.area(), desired).catch(() => ({})), trials: await sv.readTrials(c.area()) }).trials ?? []).filter(t => t.workspace === target.workspace && t.ref === runKey(target.ref))
    }
    if (act === 'show') {
      const rows = await view()
      c.out(rows.length ? rows.map(trialLine).join('\n') : `Run ${target.workspace}/${runKey(target.ref)} has no trial (agdev core run service try).`, { ok: true, trials: rows })
      return 0
    }
    if (act === 'end') {
      const t = await wrap(() => tr.endTrial(c.area(), null, target.workspace, target.ref))
      c.out(t ? `The trial of ${trialRun(t)} is ended: ${[...new Set(t.services.map(s => s.node))].join(', ')} stops ${t.services.map(s => s.service).join(', ')} and removes the trial's folder at its next pass (about a minute).` : `Run ${target.workspace}/${runKey(target.ref)} has no trial.`, { ok: true, ended: t })
      return 0
    }
    const data = c.opt('data') ?? 'empty'
    if (data !== 'empty' && data !== 'copy') throw c.usage('--data is empty or copy')
    const { trial, replaced } = await wrap(() => tr.requestTrial(x.accessContext(), x.workers(), { workspace: target.workspace, ref: target.ref, services: names, data, by: attemptId ? `${rec.executor.name} (attempt ${attemptId})` : c.opt('by')?.trim() || 'a person', runState: rec.execution.state }))
    const rows = await view()
    const lines = [`Trial of ${trialRun(trial)} at ${trial.commit.slice(0, 7)} (the head of ${trial.branch} on Gitea)${replaced ? `; it replaces the trial at ${replaced.commit.slice(0, 7)}` : ''}:`,
      ...rows.map(t => `  ${t.service} on ${t.node}: ${t.url ?? (t.port ? `port ${t.port} on ${t.node}` : 'no port')}${t.port ? `  (${portVar(t.service)}=${t.port})` : ''}`)]
    // What the run's own copy holds beyond that commit is not tried (only where this host can read the copy).
    const node = rec.executor.node
    if (!node || !x.isRemote(node)) {
      const root = await runSpace(tws, target.ref).then(w => w.root, () => null)
      if (root && existsSync(join(root, '.git'))) {
        const { git } = await import('../server/git.ts')
        const head = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim(), dirty = (await git(root, ['status', '--porcelain', '-uno'])).stdout.trim()
        if (head && head !== trial.commit) lines.push(`Note: the run's copy is at ${head.slice(0, 7)}, which Gitea does not have as the branch's head: the trial runs ${trial.commit.slice(0, 7)}. Push (git push origin HEAD:refs/heads/${trial.branch}) and ask again.`)
        else if (dirty) lines.push('Note: the run\'s copy has uncommitted changes of tracked files: the trial does not run them. Commit, push and ask again.')
      }
    }
    for (const t of rows) { const missing = (t.secrets ?? []).filter(s => !s.set).map(s => s.name); if (missing.length) lines.push(`Note: ${secretMissing(t.project, `${t.service}@trial`, missing)}; until then that service of the trial is not started. Say so to the person.`) }
    lines.push(`Its node starts it at its next pass (about a minute; a node that held no service: up to five). Look: agdev core run service show. It ends with the run, with agdev core run service end, or at ${trial.ends}.`,
      // workflow_oriented p2: what a trial requires, said here instead of to every run (from the run guide).
      'A service must work from those variables (AGDEV_SERVICE_PORT, AGDEV_SERVICE_PORT_<NAME>), and under AGDEV_SERVICE_TRIAL it must not write where the live one keeps the person\'s work. You do not start the service yourself.',
      'Look at the trial yourself first. When the request asks to be shown, or the change is to something a person works with, your own look is not the showing: hand it to the person (a question or a human review) while the trial is up, say "the trial on this run\'s page", and complete the run only after they answered; completing the run ends the trial.',
      'A shared service the tool uses may have its own rule for a trial (where a tried tool saves): read that service\'s consuming document.',
      'The address is for your own use and for the run\'s page (Open): tracked files and reports never hold it; say "the trial on this run\'s page".',
      `Its data folder is ${trial.data === 'copy' ? 'a copy of the live service\'s, taken at its start' : 'empty'} and is deleted with the trial: a trial is not a place to keep anything.`)
    c.out(lines.join('\n'), { ok: true, trial, replaced: replaced ? { commit: replaced.commit, asked: replaced.asked } : null, services: rows })
    return 0
  }
  const ws = await c.workspace()
  const by = c.opt('by')
  const expectSeq = c.opt('expect-seq') !== undefined ? Number(c.opt('expect-seq')) : undefined
  if (expectSeq !== undefined && !Number.isInteger(expectSeq)) throw c.usage('--expect-seq must be an integer')
  const link = async (ref: string) => { const u = await c.serviceUrl(); return u ? `${u}/#/ws/${encodeURIComponent(ws.reg.id)}/run/${ref.split('/').map(encodeURIComponent).join('/')}` : null }
  const ref = async (i = 0): Promise<RunRef> => {
    if (!args[i]) throw c.usage('<run> is required')
    return wrap(() => resolveRef(ws, args[i]))
  }
  const report = async (r: RunRef, record: RunRecord, what: string) => {
    const url = await link(runKey(r))
    const ex = record.execution
    c.out([`${what}`, `Run ${runKey(r)} is ${ex.state} (seq ${record.seq})${ex.ready.length ? `; ready: ${ex.ready.join(', ')}` : ''}${ex.waiting.length ? `; waiting: ${ex.waiting.map(w => `${w.node} (next move: ${holderOf(record, w.node)})`).join(', ')}` : ''}`, ...(url ? [`Browser: ${url}`] : [])].join('\n'),
      { ok: true, ref: runKey(r), seq: record.seq, execution: ex, url })
    return 0
  }
  const attempt = c.opt('attempt') ?? process.env.WFE_ATTEMPT ?? undefined
  const receipt = c.opt('receipt')
  // Who records (p9). An executing attempt (WFE_ATTEMPT) records as the
  // run's agent, never in a person's name; the person's words it acted on
  // are named with --because (stop, resume, cancel) or --from (answer,
  // instruct). Outside an attempt, a run the execution host performs is
  // recorded only under a name given with --by: no default puts the agent's
  // name on someone else's act.
  // An executing attempt of *another* run (project_migration p8): an agent
  // operating this run from its own work — answering, instructing, stopping,
  // resuming, deciding — as a person does from the run view. It records as
  // its own run's agent, never as this run's, and its attempt is not this
  // run's fencing (the entry names it as `agent`).
  const foreignOf = async (r: RunRef): Promise<{ actor: string; run: string; attempt: string } | null> => {
    if (!attempt) return null
    let row: ReturnType<ExecStore['attemptRow']>
    try { row = c.exec().attemptRow(attempt) } catch { return null }
    if (!row || (row.workspace === ws.reg.id && row.workflow === r.workflow && row.run === r.run)) return null
    if (row.state === 'ended') throw c.refused(`attempt ${attempt} (of ${row.workspace} ${row.workflow}/${row.run}) has ended; an ended attempt records nothing`)
    const own = await wrap(async () => readRun(await c.exec().workspace(row.workspace), { workflow: row.workflow, run: row.run }))
    const actor = own.record?.executor.name
    if (!actor) throw c.refused(`the run of attempt ${attempt} (${row.workspace} ${row.workflow}/${row.run}) cannot be read`)
    return { actor, run: `${row.workspace}/${row.workflow}/${row.run}`, attempt }
  }
  // The attempt fencing and provenance a control act on `r` carries: this
  // run's own attempt, or the other run's attempt named as `agent`.
  const controlOf = async (r: RunRef) => {
    const f = await foreignOf(r)
    return f ? { operator: { run: f.run, attempt: f.attempt } } : { attempt }
  }
  const recorder = async (r: RunRef): Promise<string | undefined> => {
    const rec = (await wrap(() => readRun(ws, r))).record
    if (!rec) return by
    const foreign = await foreignOf(r)
    if (foreign) {
      if (by?.trim() && by.trim() !== foreign.actor) throw c.refused(`this process is attempt ${attempt} of ${foreign.actor} (${foreign.run}); it records as ${foreign.actor}, not as ${by.trim()}. Name whose words it acts on instead: --from <person> (answer, instruct), --because (stop, resume, cancel).`)
      return foreign.actor
    }
    if (attempt) {
      if (by?.trim() && by.trim() !== rec.executor.name) throw c.refused(`this process is attempt ${attempt} of ${rec.executor.name}; it records as ${rec.executor.name}, not as ${by.trim()}. Name the person's words instead: --because answer:<q>[:<n>] or instruction:<i> (stop, resume, cancel), --from <person> (answer, instruct).`)
      return rec.executor.name
    }
    if (!by?.trim() && rec.executor.host) throw c.refused(`who records this? Pass --by <your name>: run ${runKey(r)} is performed by ${rec.executor.name} on the execution host ${rec.executor.host}, and only its executing attempt records under that name.`)
    return by?.trim() || undefined
  }
  const because = (): BecauseRef | undefined => {
    const v = c.opt('because')
    if (!v) return undefined
    const m = /^(answer|instruction):([a-z0-9]+)(?::(\d+))?$/.exec(v)
    if (!m) throw c.usage('--because is answer:<question>[:<answer index>] or instruction:<instruction id>')
    return m[1] === 'answer' ? { kind: 'answer', question: m[2], ...(m[3] ? { answer: Number(m[3]) } : {}) } : { kind: 'instruction', instruction: m[2] }
  }
  // Where the person's words an answer or instruction carries were said
  // (project_migration p8): a conversation message, by reference.
  const sourceMessage = async (): Promise<{ source?: import('../shared/intake.ts').SourceRef }> => {
    const v = c.opt('source-message')
    if (!v) return {}
    const m = /^([a-z0-9][a-z0-9-]{0,47}):#?(\d+)$/.exec(v)
    if (!m) throw c.usage('--source-message is <conversation>:<message id>')
    const { ConversationStore } = await import('../server/conversations.ts')
    const store = new ConversationStore({ area: c.area() })
    try { return { source: await wrap(async () => store.source(m[1], Number(m[2]))) } } finally { store.close() }
  }
  const op = async (input: OpInput, what: (rec: RunRecord) => string, r?: RunRef, after?: (target: RunRef, rec: RunRecord) => Promise<string | null>, advised?: Advice) => {
    const target = r ?? await ref()
    const foreign = await foreignOf(target)
    const meta = { ...(attempt && !foreign && ATTEMPT_OPS.includes(input.op) ? { attempt } : {}), ...(receipt ? { receipt } : {}), ...(foreign ? { operator: { run: foreign.run, attempt: foreign.attempt } } : {}) }
    const who = await recorder(target)
    // doer p3: a refusal of the open attempt's operation is counted (docs/execution-methods.md *Adherence*).
    const res = await wrap(() => runOp(ws, target, { ...input, ...meta }, { by: who, via: 'cli', expectSeq, ...(advised ? { advice: advised } : {}) }).catch(e => { if (meta.attempt) { try { c.exec().refused(meta.attempt, input as { op?: unknown; node?: unknown }, e) } catch { /* no exec store here */ } } throw e }))
    const extra = after ? await wrap(() => after(target, res.record)) : null
    return report(target, res.record, `${res.duplicate ? 'Already recorded (same receipt); nothing changed.' : what(res.record)}${extra ? `\n${extra}` : ''}`)
  }
  const node = () => { if (!args[1]) throw c.usage('<node> is required'); return args[1] }
  // A node's brief (workflow_oriented p2, server/nodeBrief.ts); null when it cannot be composed
  // (the start is recorded all the same; `must`: refuse instead).
  const briefOf = async (r: RunRef, id: string, must = false) => {
    try {
      const { nodeBrief } = await import('../server/nodeBrief.ts')
      return await nodeBrief(c.access ? await c.access() : { registryFile: '', area: c.area() }, ws, r, id)
    } catch (e) { if (must) throw c.refused(`the brief of ${id} cannot be composed: ${(e as Error).message}`); return null }
  }
  // workflow_oriented p3 ex1 (docs/runs.md *A node's brief before its work*).
  const accessCtx = async () => c.access ? await c.access() : { registryFile: '', area: c.area() }
  const recordGiven = async (r: RunRef, given: NodeGiven[]) => { if (given.length) await runOp(ws, r, { op: 'node.given', given, ...(attempt ? { attempt } : {}) } as never, { by: await recorder(r), via: 'cli' }).catch(() => null) }
  const readyAfter = async (target: RunRef, ids: string[]): Promise<string | null> => {
    if (!ids.length) return null
    try {
      const nbm = await import('../server/nodeBrief.ts')
      const { activeWorkflow } = await import('../server/exec.ts')
      const { catalogOf } = await import('../server/runs.ts')
      const space = await runSpace(ws, target)
      const reading = await readRun(space, target)
      const rec = reading.record
      const w = rec ? activeWorkflow(rec, reading.bundle) : null
      if (!rec || !w) return null
      const given: NodeGiven[] = []
      const lines = await nbm.readyBriefs(await accessCtx(), space, rec, w, ids, given, { catalog: catalogOf(rec, reading.bundle), heading: 'Ready after this completion' })
      await recordGiven(target, given)
      return lines.join('\n').trim() || null
    } catch { return null }
  }
  const completionCheck = async (r: RunRef, id: string, rec: RunRecord): Promise<{ refuse?: string; asGuided?: { seconds: number; given: string[] } }> => {
    const min = Number(process.env.WFE_NODE_MIN_SECONDS ?? 60)
    if (rec.nodes[id]?.state !== 'running' || !(min > 0)) return {}
    const last = [...rec.history].reverse().find(h => h.op === 'node.start' && (h as unknown as { node: string }).node === id)
    if (!last) return {}
    const secs = (Date.now() - Date.parse(last.at)) / 1000
    if (secs >= min || rec.history.some(h => h.seq > last.seq && h.op === 'node.progress' && (h as unknown as { node: string }).node === id)) return {}
    const nb = await briefOf(r, id)
    const def = nb?.workflow.nodes[id]
    if (!nb || !def || !(nb.guide || def.expectations?.length)) return {}
    const all = givenMoments(rec, id)
    const moments = all.map(m => `${m.moment} ${m.at.slice(11, 19)}Z`)
    // --as-guided answers the check; given before the check has answered (since this start), it is not
    // an answer and the check is made (summoner/review/run-080 passed it on every completion after one).
    const answered = all.some(m => m.moment === 'complete-check' && m.seq > last.seq)
    if (c.flag('as-guided') && answered) return { asGuided: { seconds: Math.round(secs), given: moments } }
    await recordGiven(r, [{ node: id, moment: 'complete-check', ...(nb.guide ? { guide: nb.guide } : {}) }])
    const run = runKey(r)
    const has = [nb.guide && `a guide (${(nb.guide.bytes / 1024).toFixed(1)} KB)`, def.expectations?.length && `${def.expectations.length} expectation${def.expectations.length === 1 ? '' : 's'}`].filter(Boolean).join(' and ')
    return { refuse: [nb.text, '', ...(c.flag('as-guided') ? ['--as-guided answers this check once it has been asked; it was given before, so the check is made now.'] : []),
      `Not recorded yet: ${id} was started ${Math.round(secs)} s ago with no progress note since, and it has ${has}${moments.length ? `; its brief was given at ${moments.join(', ')}` : '; its brief had not been read before'}. The brief above is what its work was to follow.`,
      `Complete it as it is, after reading the brief: agdev core run complete ${run} ${id} --as-guided --outcome "…" (recorded with how soon). Or go back to the work: do what the brief asks, note it (agdev core run progress ${run} ${id} --note "…") and complete it then.`].join('\n') }
  }
  // tidy p2: the questions a result is assessed by, as it starts going back
  // (server/resultEvidence.ts says where); advice only, never a refusal.
  const reporting = (at: { started?: string; completed?: string }) => async (target: RunRef) => {
    const { producerAdvice } = await import('../server/resultEvidence.ts')
    return (await producerAdvice(ws, target, at).catch(() => null))?.join('\n') ?? null
  }
  const rootOf = async (r: RunRef) => (await wrap(() => runSpace(ws, r))).root
  // This area's discussions, when they are configured (null otherwise).
  const discussions = async <T>(fn: (ds: import('../server/conversationService.ts').ConversationService) => Promise<T>): Promise<T | null> => {
    const { ConversationStore } = await import('../server/conversations.ts')
    const { ConversationService } = await import('../server/conversationService.ts')
    const cs = new ConversationStore({ area: c.area(), exec: c.exec() })
    try {
      const ds = new ConversationService(cs)
      return 'disabled' in ds.config() ? null : await fn(ds)
    } finally { cs.close() }
  }
  // Reminders at operation boundaries (workflow_editor fix5,
  // shared/reminders.ts): WFE evaluates them in the operation itself, under
  // the run's lock, and refuses with all of them at once; --yes continues
  // past them for this one command. What only this host can read is added
  // here: what a conductor's last completion leaves unsaid in its discussion
  // (server/restChecks.ts: discussion-open, conversation-unanswered,
  // results-unreported).
  const advice = async (r: RunRef, what: string, o: { completing?: string } = {}): Promise<Advice> => {
    if (c.flag('yes')) return { yes: true }
    const extra: Reminder[] = []
    if (o.completing) {
      const { record } = await wrap(() => usableRun(ws, r))
      const { restReminders } = await import('../server/restChecks.ts')
      extra.push(...await quietly(() => discussions(async ds => restReminders(ds, record, `${ws.reg.id}/${runKey(r)}`, o.completing!))) ?? [])
    }
    // fix6: the delegated results this run reports, when its completion completes the run.
    const assess = async (rec: RunRecord) => { const { delegatedReminders } = await import('../server/delegate.ts'); return delegatedReminders(c.exec().delegate, rec) }
    return { extra, what, assess }
  }

  switch (sub) {
    case 'create': {
      const [workflow] = args
      if (!workflow) throw c.usage('<workflow> is required')
      if (c.opt('braindump') !== undefined) throw c.usage('--braindump is no longer an option: a run has a request. Use --request <file|-> --author <person> for a person\'s words')
      const request = c.opt('request')
      if (!request) throw c.usage('--request <file|-> is required: the run\'s request')
      const person = c.opt('author')
      if (!!person === !!c.opt('requester')) throw c.usage('give exactly one of --author <person> (a person\'s request) or --requester <agent> with --entrusted-by <ref> (an agent\'s request)')
      const executor = { name: need(c, 'executor', 'who performs the run'), backend: c.opt('backend') ?? null }
      // agdev_core_redesign p12: the run's own execution profile, checked like a request's; recorded, not started.
      const { runProfileOf } = await import('./common.ts')
      let runProfile: string | undefined
      try { runProfile = runProfileOf(c.opts('run-profile')) } catch (e) { throw c.usage((e as Error).message) }
      const input: CreateRunOptions['input'] = person
        ? { from: 'person', text: readInput(c, request), author: person, recordedBy: c.opt('recorded-by') ?? by ?? executor.name }
        : { from: 'agent', text: readInput(c, request), requester: need(c, 'requester', 'the agent that wrote the request'), entrustedBy: entrust(c, need(c, 'entrusted-by', 'what entrusted the request')), onBehalfOf: c.opt('on-behalf-of'), original: c.opt('original') !== undefined ? readInput(c, c.opt('original')!) : undefined }
      if (runProfile) input.runProfile = { name: runProfile }
      // --cite (user_catalog p4): braindumps of the catalog the request stands on.
      if (c.opts('cite').length) {
        const { citeRequests, ConversationStore } = await import('../server/conversations.ts')
        const cs = new ConversationStore({ area: c.area(), exec: c.exec() })
        try { input.attachments = await wrap(() => cs.pinnedFor([], citeRequests(c.opts('cite')))) } finally { cs.close() }
      }
      const predecessor = c.opt('predecessor') ? await wrap(() => resolveRef(ws, c.opt('predecessor')!)) : undefined
      const r = await wrap(() => createRun(ws, {
        workflow, name: c.opt('name'), input, executor, plan: c.opt('plan') !== undefined ? readInput(c, c.opt('plan')!) : undefined,
        predecessor, by: by ?? executor.name, via: 'cli', area: c.area(),
      }))
      if (input.attachments?.length) (await import('../server/citations.ts')).recordCitations(c.area(), input.attachments, person ?? c.opt('requester') ?? '', { kind: 'run', workspace: ws.reg.id, ...(ws.reg.project ? { project: ws.reg.project } : {}), workflow: r.ref.workflow, run: r.ref.run })
      const url = await link(runKey(r.ref))
      c.out([`Created run ${runKey(r.ref)} in ${r.dir}/`, ...r.files.map(f => `  ${f}`),
        ...(r.record.definition.warnings.length ? ['Definition warnings (kept as facts):', ...r.record.definition.warnings.map(w => `  ${w}`)] : []),
        `Ready: ${r.record.execution.ready.join(', ') || '(none)'}`, ...(url ? [`Browser: ${url}`] : []),
        ...(runProfile ? [`Run profile: ${runProfile} (recorded in input.runProfile; creating a run queues nothing — agdev core run start or a request starts it).`] : []),
        'Nothing was committed.'].join('\n'), { ok: true, ref: runKey(r.ref), dir: r.dir, files: r.files, record: r.record, url })
      return 0
    }
    case 'list': {
      const exec = (() => { try { return c.exec() } catch { return null } })()
      const every = await wrap(() => listRuns(ws, args[0], exec ? (ref, rec) => hostFacts(exec, ws.reg.id, ref, rec) : undefined))
      const { runs, omitted } = c.flag('all') ? { runs: every, omitted: 0 } : newestRuns(every)
      const human = runs.length === 0 ? `No runs${args[0] ? ` of ${args[0]}` : ''} in this project.` : (omitted ? `The newest ${runs.length} by last change; ${omitted} older run(s) not shown (--all lists every run).\n` : '') + runs.map(s => s.problem
        ? `${s.ref.padEnd(32)} CANNOT BE USED  ${s.problem.code ?? s.problem.kind}: ${s.problem.message}`
        : `${s.ref.padEnd(32)} ${String(s.execution).padEnd(12)} ${s.execution === 'completed' && s.level ? `[${s.level === 'reviewed' ? 'reviewed' : s.level === 'looked-over' ? 'looked over' : 'not seen'}${s.levelOf?.synthetic && s.level === 'none' ? ', synthetic check only' : ''}] ` : ''}${Object.entries(s.counts ?? {}).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ')}  updated ${s.updated}${s.status && (s.status.state !== 'done' || s.status.tone === 'warn') ? `\n${' '.repeat(33)}${s.status.text}` : ''}${s.ready?.length ? `\n${' '.repeat(33)}ready: ${s.ready.join(', ')}` : ''}${s.waiting?.length ? `\n${' '.repeat(33)}waiting: ${s.waiting.map(w => `${w.node} (next move: ${w.holder})`).join(', ')}` : ''}${s.failed?.length ? `\n${' '.repeat(33)}failed: ${s.failed.join(', ')}` : ''}${s.decision ? `\n${' '.repeat(33)}decision: ${s.decision}` : ''}`).join('\n')
      c.out(human, { workspace: ws.reg.id, runs, omitted })
      return 0
    }
    case 'show': {
      const r = await ref()
      const resp = await wrap(() => runResponse(ws, r, { rev: c.opt('rev') }))
      const facts = resp.record && !c.opt('rev') ? (() => { try { return hostFacts(c.exec(), ws.reg.id, r, resp.record!) } catch { return undefined } })() : undefined
      c.out(describeRun(resp, { history: c.flag('history'), url: c.opt('rev') ? null : await link(runKey(r)), facts }), resp.record ? { ...resp, profile: profileFacts(resp.record), placement: placementOf(resp.record) } : resp)
      return resp.record || resp.summary ? 0 : 1
    }
    // big_long_task p3: the brief an attempt of this run would be given now (a start, or --resume),
    // from the same builder the executor uses; nothing is recorded or queued.
    case 'brief': {
      const r = await ref()
      const { runSpace } = await import('../server/runspace.ts')
      const x = c.exec()
      const job = { id: 0, receipt: 'preview', kind: c.flag('resume') ? 'resume' : 'start', workspace: ws.reg.id, workflow: r.workflow, run: r.run, reason: 'preview (agdev core run brief): what an attempt would be given now', state: 'queued', created: new Date().toISOString(), claimed: null, attempt: null, note: null, worker: null, decision: null, decision_id: null, defer_until: null } as import('../server/exec.ts').JobRow
      const text = await wrap(async () => x.brief(await runSpace(ws, r), r, job))
      console.log(text)
      return 0
    }
    case 'adherence': {
      const r = await ref()
      const { adherenceLine } = await import('../server/adherence.ts')
      const a = await wrap(() => c.exec().adherence(ws, r))
      if (c.flag('json')) { console.log(JSON.stringify(a, null, 1)); return 0 }
      const lines = [`${a.run}: ${adherenceLine(a)}`, '']
      for (const [i, x] of a.attempts.entries()) {
        const flags = [Object.entries(x.refused).map(([k, v]) => `refused ${k} ${v}`).join(', '), x.untouched ? 'untouched' : '', x.leftRunning ? 'left running' : '', x.outside ? `outside ${x.outside}` : '', x.after ? `after ${x.after}` : '', x.burst.length ? `burst ${x.burst.join(' ')}` : '', x.unasked.length ? `unasked ${x.unasked.join(' ')}` : ''].filter(Boolean).join('; ')
        const tok = x.tokens ? `in ${x.tokens.input} / cr ${x.tokens.cacheRead} / cw ${x.tokens.cacheWrite} / out ${x.tokens.output}` : 'tokens ?'
        lines.push(`${String(i + 1).padStart(2)}. ${x.attempt} ${x.node ?? (x.node === null ? '(no node)' : '')} ${x.seconds ?? '?'} s, ${x.turns ?? '?'} turns, ${tok}${x.session ? `, session ${x.session.mode}${x.session.reconstruct ? ' (reconstructed)' : ''}` : ''}${flags ? ` — ${flags}` : ''}`)
      }
      console.log(lines.join('\n'))
      return 0
    }
    case 'state': {
      const r = await ref()
      const resp = await wrap(() => runResponse(ws, r))
      if (!resp.record) throw c.refused(`run ${runKey(r)} cannot be used: ${resp.problem?.message}`)
      const raw = c.opt('since')
      const since = raw === undefined ? undefined : Number(raw)
      if (since !== undefined && (!Number.isInteger(since) || since < 0)) throw c.usage('--since is a record seq (0 or more)')
      const { describeState, pendingAnswers } = await import('../server/continuation.ts')
      const rec = resp.record
      // doer p2: an attempt of scope node is told its node first.
      const mine = rec.control.attempt && rec.control.attempt.node !== undefined && rec.control.attempt.id === attempt ? rec.control.attempt.node : undefined
      c.out(`${mine !== undefined ? `Your node: ${mine ?? '(none: this attempt was begun for an input, with nothing ready)'} — attempt ${attempt} was begun for it (one node per attempt); anything else is the next attempt's.\n` : ''}${describeState(rec, since, { deliveries: (() => { try { return c.exec().delegate.deliveryFacts(rec) } catch { return undefined } })() })}`, { ref: runKey(r), seq: rec.seq, execution: rec.execution, hold: rec.control.hold, pendingAnswers: pendingAnswers(rec).map(({ q, index }) => ({ question: q.id, answer: index, ...q.answers[index] })), pendingInstructions: Object.values(rec.instructions ?? {}).filter(i => !i.ack), since: since ?? null, entries: since === undefined ? [] : rec.history.filter(e => e.seq > since) })
      return 0
    }
    // fixes/longtask_board p3: deleting a finished run now (docs/storage.md *Lifetime*).
    case 'discard': {
      const { discardRun } = await import('../server/discard.ts')
      const target = await ref()
      const by = c.opt('by')
      if (!by) throw c.usage('agdev core run discard <workflow>/<run> --by <name> [--dry-run]')
      const r = await discardRun(c.exec(), ws, target, { by, dryRun: c.flag('dry-run'), now: true })
      c.out([`${r.ref}: ${r.outcome}${r.kind ? ` (${r.kind})` : ''}`, ...r.reasons.map(x => `  ${x}`), ...(r.branches ?? []).map(b => `  branch ${b.branch}: ${b.result}`), ...(r.workers?.length ? [`  workers told to remove their copies: ${r.workers.join(', ')}`] : [])].join('\n'), r)
      return r.outcome === 'failed' ? 1 : r.outcome === 'refused' || r.outcome === 'not-due' ? 3 : 0
    }
    case 'check': {
      const refs = args[0] ? [await ref()] : (await listRuns(ws)).map(s => ({ workflow: s.workflow, run: s.run }))
      const results = await wrap(() => Promise.all(refs.map(r => checkRun(ws, r))))
      const human = results.length === 0 ? 'No runs in this project.' : results.map(x => `${x.ref}: ${x.ok ? 'usable' : `CANNOT BE USED — ${x.code}: ${x.problem}`}${x.warnings.map(w => `\n  warning: ${w}`).join('')}`).join('\n')
      c.out(human, { ok: results.every(x => x.ok), runs: results })
      return results.every(x => x.ok) ? 0 : 1
    }
    // workflow_oriented p2: the answer is the node's brief (description, expectations, guide in full,
    // origin, what follows); its guide is recorded with the start by hash.
    case 'start': {
      const r = await ref()
      const nb = await briefOf(r, node())
      return op({ op: 'node.start', node: node(), reason: c.opt('reason'), ...(nb?.guide ? { guide: nb.guide } : {}) }, rec => {
        const from = rec.history.at(-1)!.change.nodes?.[args[1]]?.[0]
        return from === 'pending' ? `Recorded: ${args[1]} started.` : from === 'waiting' ? `Recorded: ${args[1]} resumed (it was waiting).` : from === 'completed' ? `Recorded: ${args[1]} reopened.` : `Recorded: ${args[1]} restarted after its failure.`
      }, r, async target => [nb ? `\n${nb.text}` : null, await reporting({ started: node() })(target)].filter(Boolean).join('\n') || null)
    }
    case 'node': {
      const r = await ref()
      const nb = await briefOf(r, node(), true)
      c.out(nb!.text, { ref: runKey(r), node: node(), text: nb!.text, ...(nb!.guide ? { guide: nb!.guide } : {}), recorded: false })
      return 0
    }
    case 'progress': return op({ op: 'node.progress', node: node(), text: need(c, 'note', 'the progress note') }, () => `Recorded a note on ${args[1]}.`)
    case 'process-register': {
      // The rollback control (fixes/stall p5): <area>/managed-processes.json {"launches": false} refuses new durable jobs.
      try { if ((JSON.parse(await (await import('node:fs/promises')).readFile(`${c.area()}/managed-processes.json`, 'utf8')) as { launches?: boolean }).launches === false) throw c.refused('new durable jobs are disabled on this installation (managed-processes.json); run the work in the foreground or delegate it') } catch (e) { if ((e as { code?: string }).code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e }
      const res = c.opt('resources-json')
      return op({ op: 'process.register', node: node(), process: need(c, 'process', 'the managed process id'), worker: need(c, 'worker', 'the worker that runs it'), digest: need(c, 'digest', 'the launch parameters digest'),
        name: need(c, 'name', 'a short name'), deadline: need(c, 'deadline', 'its deadline'), ...(res ? { resources: JSON.parse(res) as Record<string, unknown> } : {}) } as OpInput, rec => `Recorded: ${args[1]} waits on managed process ${c.opt('process')} (deadline ${rec.processes?.[c.opt('process')!]?.deadline}).`)
    }
    case 'process-take-up': {
      if (!args[1]) throw c.usage('<process> is required')
      return op({ op: 'process.take-up', process: args[1], ...(c.opt('note') ? { note: c.opt('note') } : {}) } as OpInput, rec => { const p = rec.processes?.[args[1]]; return `Recorded: took up ${args[1]} (${p?.result?.work}); node ${p?.node} is ${rec.nodes[p?.node ?? '']?.state}.` })
    }
    case 'process-stop': {
      // fixes/ch0010 p2 (docs/workers.md *Who may stop what*): this run's current attempt, or a person at a terminal
      // outside any attempt; never another run's attempt (refused before recording), never a forwarded call without one.
      if (!args[1]) throw c.usage('<process> is required')
      const target = await ref()
      const launch = c.opt('launch')
      if (!attempt) {
        if (process.env.AGDEV_FORWARDED_BY) throw c.refused(`a forwarded stop from worker ${process.env.AGDEV_FORWARDED_BY} carries its attempt (WFE_ATTEMPT); nothing was recorded`)
        if (!process.stdin.isTTY) throw c.refused('a stop without an attempt is a person\'s act and needs a terminal (with --by and --reason); inside an attempt WFE_ATTEMPT names it. Nothing was recorded')
        const inside = await (await import('./cmd-process.ts')).callerInside(c.area())
        if (inside) throw c.refused(`this command runs inside attempt ${inside} on this host; it records as that attempt (WFE_ATTEMPT), not as a person. Nothing was recorded`)
      }
      const rc = await op({ op: 'process.stop', process: args[1], reason: need(c, 'reason', 'why it stops'), ...(launch ? { launch } : {}) } as OpInput, () => `Recorded: stop requested for ${args[1]}; its worker carries it out at its next sync.`, target)
      return rc
    }
    case 'wait': {
      // --deadline (observer p3): an ISO time, or a duration from now (90s, 20m, 2h).
      const d = c.opt('deadline')
      const rel = d ? /^(\d+)(s|m|h)$/.exec(d) : null
      const deadline = d ? (rel ? new Date(Date.now() + Number(rel[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[rel[2] as 's' | 'm' | 'h']).toISOString() : d) : undefined
      const dl = c.opt('delegation')
      if (dl) return op({ op: 'node.wait', node: node(), delegation: dl, reason: need(c, 'reason', 'why the node waits') }, () => `Recorded: ${args[1]} waits on delegation ${dl}; the child's next fact resumes it.`)
      return op({ op: 'node.wait', node: node(), reason: need(c, 'reason', 'why the node waits'), holder: need(c, 'holder', 'who or what holds the next move'), external: need(c, 'external', 'a reference to the awaited result'), ...(deadline ? { deadline } : {}) }, () => `Recorded: ${args[1]} waits${deadline ? ` (until ${deadline} at the latest)` : ''}.`)
    }
    // workflow_oriented p3 ex1: a completion that comes too soon after its start (a node with a guide or
    // expectations, under WFE_NODE_MIN_SECONDS, no progress note between) is answered once with the
    // node's brief; --as-guided completes it as it is and records how soon. The answer of a completion
    // gives the brief of each node it makes ready.
    case 'complete': {
      const r = await ref()
      const id = node()
      const root = await rootOf(r)
      const artifacts = c.opts('artifact').map(p => artifactPath(root, r, p))
      const agreement = c.opt('agreement')
      const outcome = need(c, 'outcome', 'what the node produced or concluded')
      const { record: before } = await wrap(() => usableRun(ws, r))
      const check = await completionCheck(r, id, before)
      if (check.refuse) throw c.refused(check.refuse)
      const readyBefore = new Set(before.execution.ready)
      // doer p2: the hand-over, as text or @<file>.
      const ho = c.opt('handover')
      const handover = ho?.startsWith('@') ? (() => { try { return readFileSync(resolve(ho.slice(1)), 'utf8') } catch (e) { throw c.usage(`--handover ${ho}: ${(e as Error).message}`) } })() : ho
      const scopedOwn = before.control.attempt?.node !== undefined && before.control.attempt?.id === attempt ? before.control.attempt.node ?? null : undefined
      return op({ op: 'node.complete', node: id, outcome, artifacts, ...(agreement ? { agreement } : {}), ...(check.asGuided ? { asGuided: check.asGuided } : {}), ...(handover?.trim() ? { handover } : {}) }, rec => {
        const d = rec.nodes[id]?.document
        return `Recorded: ${id} completed${check.asGuided ? ` (as guided, ${check.asGuided.seconds} s after its start)` : ''}.${d ? ` Document ${d.path} checked (${d.bytes} bytes, sha256 ${d.sha256.slice(0, 12)}…).` : ''}${rec.nodes[id]?.agreement ? ` Plan agreed in ${rec.nodes[id].agreement!.question}.` : ''}`
      }, r, async (target, rec) => {
        const fresh = rec.execution.ready.filter(x => !readyBefore.has(x) && !rec.execution.active.includes(x))
        // doer p2: in a scoped attempt the next node is the next attempt's; its brief comes with it.
        if (scopedOwn !== undefined) {
          const report = `_report.${scopedOwn}`
          const own = scopedOwn && report in rec.nodes && !['completed', 'cancelled'].includes(rec.nodes[report].state) && id !== report ? report : null
          // doer p3: under attempt.session continue the next node comes as the next prompt of this conversation.
          const steered = rec.definition.method?.scope === 'node' && rec.definition.method.session === 'continue'
          return [own ? `Your node's report ${own} is still yours: write and complete it now (agdev core run start / complete ${runKey(target)} ${own}).` : steered ? `This attempt's node is done. End your turn now: the next prompt in this conversation names the next node${fresh.length ? ` (the system begins it for ${fresh[0]})` : ''}; do nothing of it before.` : `This attempt's node is done${fresh.length ? `; ${fresh.join(', ')} ${fresh.length === 1 ? 'is' : 'are'} the next attempt's (a new session, begun for ${fresh.length === 1 ? 'it' : 'the first'} by the system)` : ''}. End your turn now.`, await reporting({ completed: id })(target)].filter(Boolean).join('\n') || null
        }
        return [await readyAfter(target, fresh), await reporting({ completed: id })(target)].filter(Boolean).join('\n') || null
      }, await advice(r, `completing ${id}`, { completing: id }))
    }
    case 'fail': return op({ op: 'node.fail', node: node(), reason: need(c, 'reason', 'what prevents continuation') }, () => `Recorded: ${args[1]} failed.`)
    case 'cancel':
      return args[1]
        ? op({ op: 'node.cancel', node: args[1], reason: need(c, 'reason', 'why it is discontinued') }, () => `Recorded: ${args[1]} cancelled.`)
        : (async () => {
          const r = await ref()
          const who = await recorder(r) ?? (await wrap(() => readRun(ws, r))).record?.executor.name ?? ''
          const ctl = await controlOf(r)
          const { record: rec, cleanup } = await wrap(() => c.exec().cancel(ws, r, who, need(c, 'reason', 'why the run is discontinued'), 'cli', { because: because(), ...ctl }))
          const bad = cleanup.filter(x => !x.ok)
          return report(r, rec, `Recorded: the run is cancelled. An executing attempt is terminated by the executor; nothing it reports afterwards is recorded.${cleanup.length ? `\nPresentations: ${cleanup.map(x => `${x.presentation} ${x.ok ? 'stopped' : `NOT STOPPED (${x.detail}); retry: agdev core present stop ${runKey(r)} --all`}`).join('; ')}` : ''}${bad.length ? '' : ''}`)
        })()
    case 'stop': {
      const r = await ref()
      const who = await recorder(r) ?? (await wrap(() => readRun(ws, r))).record?.executor.name ?? ''
      const ctl = await controlOf(r)
      const rec = await wrap(() => c.exec().stop(ws, r, who, need(c, 'reason', 'why it stops'), 'cli', { because: because(), ...ctl }))
      return report(r, rec, rec.control.stop ? `Stop requested; attempt ${rec.control.attempt?.id} ends when the executor confirms its process is gone. The run then waits for a resume.` : 'Recorded: the run is stopped. Nothing resumes it until a person does (agdev core run resume).')
    }
    case 'resume': {
      const r = await ref()
      const who = await recorder(r) ?? (await wrap(() => readRun(ws, r))).record?.executor.name ?? ''
      const profile = c.opt('profile')
      const { operator } = await controlOf(r) as { operator?: { run: string; attempt: string } }
      const res = await wrap(() => c.exec().resume(ws, r, who, need(c, 'reason', 'the resume instruction: what the executor should do now'), 'cli', receipt, { because: because(), ...(operator ? { operator } : {}), ...(profile ? { profile } : {}) }))
      return report(r, res.record, `Recorded: resumed${profile ? ` on profile ${profile}` : ''}.${res.job ? ` Queued job ${res.job.id} (${res.job.state}).` : ''}`)
    }
    case 'assign': {
      const r = await ref()
      const who = await recorder(r) ?? ''
      if (!who) throw c.refused('who assigns the run? Pass --by <your name>')
      const node = need(c, 'node', 'the execution node (worker) that performs the run from its next attempt')
      // ch-0012 p1: the owner's own shell establishes authority to amend a required worker; an executing attempt or a
      // command a worker forwarded does not, whatever --by says.
      const authority = !process.env.WFE_ATTEMPT && !process.env.AGDEV_FORWARDED_BY ? 'owner' as const : null
      const rec = await wrap(() => c.exec().assign(ws, r, node, who, need(c, 'reason', 'why the run moves'), 'cli', { amend: c.flag('amend'), authority }))
      return report(r, rec, [`Recorded: from its next attempt the run is performed by ${node}${c.flag('amend') ? ' (the requirement is amended)' : ''}. Its queued job, if any, waits for ${node}.`, ...(rec.placementNotes ?? []), placementLine(placementOf(rec))].join('\n'))
    }
    // ch-0012 p3 (docs/runs.md *Transfers*).
    case 'transfer': {
      const r = await ref()
      const id = node()
      if (!attempt) throw c.refused('a transfer is asked for by the attempt executing the node (WFE_ATTEMPT): it yields that attempt\'s slot. A person or an operator moves a run between attempts with agdev core run assign')
      const who = await recorder(r) ?? ''
      let handoff = need(c, 'handoff', 'what the destination continues with (the remaining work; @<file> reads a file)')
      if (handoff.startsWith('@')) { const { readFileSync } = await import('node:fs'); handoff = readFileSync(handoff.slice(1), 'utf8').trim() }
      const res = await wrap(() => c.exec().requestTransfer(ws, r, { node: id, to: need(c, 'to', 'the destination worker'), reason: need(c, 'reason', 'why the work must move'), handoff, inputs: c.opts('input'), attempt: attempt!, by: who, via: 'cli', ...(receipt ? { receipt } : {}) }))
      const t = res.transfer
      return report(r, res.record, [res.duplicate ? `Already recorded (same receipt): transfer ${t.id} is ${t.phase}.` : `Recorded: transfer ${t.id} — ${t.node} continues on ${t.to}. ${t.node} now waits on it; nothing else of this run begins until the move is assigned.`,
        ...res.notes, `End your turn now, normally (that is the clean yield). Do not start other work. To keep the work here instead: agdev core run transfer-withdraw ${runKey(r)} ${t.id} --reason "…".`].join('\n'))
    }
    case 'transfer-withdraw': {
      const r = await ref()
      if (!attempt) throw c.refused('only the source attempt withdraws its transfer while it is open; afterwards: agdev core run transfer-resolve --withdraw (owner or recovery)')
      const t = args[1]
      if (!t) throw c.usage('<transfer> is required (agdev core run show lists it)')
      const who = await recorder(r) ?? ''
      const rec = await wrap(() => c.exec().withdrawTransfer(ws, r, { transfer: t, reason: need(c, 'reason', 'why the work stays'), attempt: attempt!, by: who, via: 'cli' }))
      return report(r, rec, `Recorded: transfer ${t} withdrawn; ${rec.transfers?.[t]?.node ?? 'the node'} is running again here — go on with it.`)
    }
    case 'transfer-resolve': {
      const r = await ref()
      const t = args[1]
      if (!t) throw c.usage('<transfer> is required (agdev core run show lists it)')
      const actions = (['withdraw', 'proceed'] as const).filter(k => c.flag(k))
      const to = c.opt('retarget')
      if (actions.length + (to ? 1 : 0) !== 1) throw c.usage('one of --withdraw, --proceed or --retarget <worker>')
      // The owner's own shell, or a recovering agent's attempt of another run; never the run's own attempt, never a forwarded command.
      const foreign = await foreignOf(r)
      const authority = foreign ? 'recovery' as const : !attempt && !process.env.AGDEV_FORWARDED_BY ? 'owner' as const : null
      const who = await recorder(r) ?? ''
      if (!who) throw c.refused('who resolves it? Pass --by <your name>')
      const res = await wrap(() => c.exec().resolveTransfer(ws, r, { transfer: t, action: to ? 'retarget' : actions[0], ...(to ? { to } : {}), reason: need(c, 'reason', 'why'), by: who, via: 'cli', authority }))
      return report(r, res.record, [`Recorded: transfer ${t} ${to ? `retargeted to ${to}` : actions[0] === 'withdraw' ? 'withdrawn' : 'goes on'}.`, ...res.notes].join('\n'))
    }
    // ch-0012 p4: what Observer sees of a transfer, and the recovery role's guarded repair of one missing effect.
    case 'transfer-inspect': {
      const r = await ref()
      const ins = await wrap(() => c.exec().inspectTransfer(ws, r))
      c.out(transferInspectLines(ins).join('\n'), { ok: true, ...ins })
      return 0
    }
    case 'transfer-repair': {
      const r = await ref()
      const incident = need(c, 'incident', 'the Observer incident you were assigned')
      const num = (k: string) => { const v = Number(need(c, k, 'the value transfer-inspect printed')); if (!Number.isInteger(v)) throw c.usage(`--${k} is an integer`); return v }
      const actor = await wrap(() => c.exec().delegate.recoveryActor(attempt, incident, { workspace: ws.reg.id, ref: r }))
      const res = await wrap(() => c.exec().repairTransfer(ws, r, { transfer: need(c, 'transfer', 'the transfer uid transfer-inspect printed'), effect: need(c, 'effect', 'the effect transfer-inspect allows'), phaseSeq: num('phase-seq'), generation: num('generation'), revision: need(c, 'revision', 'the placement revision transfer-inspect printed'), incident, reason: need(c, 'reason', 'what you checked'), actor }))
      const head = res.recorded && !res.written ? `Repair ${res.receipt} was already recorded: ${res.effect} → ${res.outcome}.` : res.state === 'refused' && !res.recorded ? `Nothing was written (${res.outcome}): ${res.detail}` : `Repair ${res.receipt}: ${res.effect} → ${res.outcome}.`
      c.out([head, ...(res.recorded ? res.detail.split('\n').map(l => `  ${l}`) : []), 'Fresh evidence:', ...transferInspectLines(res.inspection).map(l => `  ${l}`), 'Stop here: Observer verifies the effect from a later observation.'].join('\n'), { ok: res.state !== 'refused', ...res })
      return res.state === 'refused' ? 1 : 0
    }
    case 'session': {
      const r = await ref()
      if (c.flag('retire')) {
        const who = await recorder(r) ?? ''
        if (!who) throw c.refused('who retires the session? Pass --by <your name>')
        const rec = await wrap(() => c.exec().retireSession(ws, r, who, need(c, 'reason', 'why the current session ends'), 'cli', { because: because() }))
        return report(r, rec, 'Recorded: the current session is retired; the next attempt starts a new one.')
      }
      const space = await wrap(() => runSpace(ws, r))
      const rec = (await wrap(() => readRun(space, r))).record
      if (!rec) throw c.refused(`run ${runKey(r)} cannot be read`)
      const reading = await wrap(() => readRun(space, r))
      const policy = sessionPolicyOf(reading.bundle.entries[rec.definition.root]?.workflow?.execution)
      const lines = [`Session policy: ${policy} (frozen with the run's definition)`]
      for (const x of rec.sessions ?? []) {
        lines.push(`- ${x.id ?? '(id not reported)'} [${x.state}] since ${x.began} (attempt ${x.attempt}); attempts ${x.attempts.join(', ') || '(none)'}; ${x.config.profile ?? 'host default profile'} / ${x.config.backend ?? 'unknown backend'}${x.attached ? `; harness reported ${x.attached}${x.mismatch ? ' (DIFFERS from the intended id)' : ''}` : ''}${x.ended ? `; ended ${x.ended.at} by ${x.ended.by}: ${x.ended.reason}` : ''}`)
      }
      if (!rec.sessions?.length) lines.push('No session recorded yet.')
      c.out(lines.join('\n'), { policy, sessions: rec.sessions ?? [] })
      return 0
    }
    case 'recover': {
      const r = await ref()
      const expect = c.opt('expect-seq')
      const res = await wrap(() => c.exec().recover(ws, r, {
        incident: need(c, 'incident', 'the incident this recovery answers'), attempt: need(c, 'attempt', 'the ended attempt whose hold is lifted'),
        reason: need(c, 'reason', 'why continuing is right (what was investigated)'), by: by ?? undefined, recoveryAttempt: c.opt('recovery-attempt') ?? process.env.WFE_ATTEMPT ?? undefined,
        expectSeq: expect !== undefined ? Number(expect) : undefined, via: 'cli',
      }))
      return report(r, res.record, res.duplicate ? 'Already recorded (same incident and attempt); nothing changed.' : `Recorded: continued by recovery (${res.record.recoveries?.at(-1)?.by}).${res.job ? ` Queued job ${res.job.id} (${res.job.state}).` : ''}`)
    }
    case 'handoff': {
      // failure_farming p2: an interrupted/unknown hold handed to a person, with what they must do.
      const r = await ref()
      const rec = (await wrap(() => readRun(ws, r))).record
      const to = c.opt('to') ?? rec?.input?.onBehalfOf ?? ''
      if (!to.trim()) throw c.usage('--to <person> is required (the run names no person it acts for)')
      return op({ op: 'run.handoff', to, needs: need(c, 'needs', 'what the person must do'), then: c.opt('then') ?? null, incident: c.opt('incident') ?? null } as OpInput,
        x => `Recorded: handed to ${x.control.hold?.handoff?.to}. The run stays held; it reads "Needs a person" and its next move is theirs. A delegating parent is woken (needs-person), and Observer tells the owners once with these words.${x.control.hold?.handoff?.then ? ` Afterwards: ${x.control.hold.handoff.then}` : ''}`, r)
    }
    case 'choice': {
      const r = await ref()
      const here = c.flag('here'), other = c.opt('other')
      if (here === !!other) throw c.usage('one of --here or --other <workflow>|<project>/<workflow> is required')
      const { choiceOp } = await import('../server/handBack.ts')
      const input = await wrap(async () => choiceOp(c.access ? await c.access() : { registryFile: '', area: c.area() }, ws, r, { mode: here ? 'here' : 'other', target: other, because: c.opt('because') ?? '' }))
      return op(input, rec => rec.choice?.mode === 'other'
        ? `Recorded: ${rec.choice.target!.project}/${rec.choice.target!.workflow} may serve this request. WFE asks ${rec.questions[rec.choice.question!].to} (question ${rec.choice.question}: there or here); nothing starts until they answer. End your turn now.`
        : 'Recorded: this workflow serves the request.', r)
    }
    case 'ask': {
      const r = await ref()
      const root = await rootOf(r)
      return op({ op: 'question.ask', ...(c.opt('scope-proposal') ? { scopeProposal: c.opt('scope-proposal') } : {}), question: c.opt('id') ?? '', node: args[1], text: need(c, 'question', 'the question'), to: need(c, 'to', 'to whom it is addressed'), ...(c.flag('about-plan') ? { plan: true } : {}), ...(c.opts('subject').length ? { subjects: c.opts('subject').map(p => projectPath(root, p)) } : {}), ...(c.opt('presentation') ? { presentation: c.opt('presentation') } : {}), ...(c.opt('output') ? { output: c.opt('output') } : {}), ...(c.opt('about-adjustment') ? { adjustment: c.opt('about-adjustment') } : {}), ...(c.opt('relays') ? { relays: relaysOpt(c.opt('relays')!) } : {}) },
        rec => { const q = Object.values(rec.questions).at(-1)!; return `Recorded question ${q.id} to ${q.to}${q.node ? `; ${q.node} waits on it` : ''}.` }, r,
        // A run that speaks for a discussion has its question posted there
        // (workflow_editor fix3); the reconcile posts what this could not.
        async target => {
          try {
            const notes = await discussions(ds => ds.postQuestions({ run: `${ws.reg.id}/${runKey(target)}` })) ?? []
            return notes.length ? notes.map(n => n.replace(/^discussion /, 'Posted in discussion ')).join('\n') : null
          } catch (e) { return `Not posted in its discussion yet (${(e as Error).message}); the executor's reconcile posts it.` }
        }, await advice(r, `asking ${c.opt('to') ?? ''}`.trim()))
    }
    case 'reserve': {
      // situation_aware_workflow p1 (docs/cycles.md): this cycle run reached a point reserved for the person. Recorded
      // once per point (a retry finds it); with --ask, the person's question waits from --node, once.
      const r = await ref()
      const { record } = await wrap(() => usableRun(ws, r))
      // ensure_notification p1: one-off work records the person's own words that reserve a consultation (--clause).
      const point = c.opt('point')
      const clause = c.opt('clause')
      if (!record.input.cycle && (point || !clause)) throw c.usage(`${runKey(r)} is one-off work: --kind milestone|reserved --clause "<the person's own words that ask to be consulted>" (no --point)`)
      if (!point && !clause) throw c.usage(`--point <id> (one of: ${(record.input.cycle?.policy.points ?? []).map(x => x.id).join(', ') || 'none in this policy'}) or --kind milestone|reserved --clause "<the manifest's words>"`)
      const needs = need(c, 'needs', 'what needs the person\'s judgment')
      const ask = c.opt('ask')
      if (ask && !c.opt('to')) throw c.usage('--ask goes with --to <the person>')
      const key = point ?? (await import('node:crypto')).createHash('sha256').update(clause!).digest('hex').slice(0, 16)
      let rp = Object.values(record.reserved ?? {}).find(x => point ? x.point === point : x.clause === clause!.trim())
      let rec = record
      const who = await recorder(r)
      if (!rp) {
        const qid = ask ? (() => { let n = Object.keys(record.questions).length + 1; while (`q${n}` in record.questions) n++; return `q${n}` })() : undefined
        const res = await wrap(() => runOp(ws, r, { op: 'cycle.reserve', reserve: `r${Object.keys(record.reserved ?? {}).length + 1}`, ...(point ? { point } : {}), ...(c.opt('kind') ? { kind: c.opt('kind') } : {}), ...(clause ? { clause } : {}), needs, ...(c.opt('node') ? { node: c.opt('node') } : {}), ...(qid ? { question: qid } : {}), receipt: `reserve:${key}`, ...(attempt ? { attempt } : {}) } as never, { by: who, via: 'cli' }))
        rec = res.record
        rp = Object.values(rec.reserved ?? {}).find(x => point ? x.point === point : x.clause === clause!.trim())!
      }
      let asked = ''
      if (ask && rp.question && !(rp.question in rec.questions)) {
        const res = await wrap(() => runOp(ws, r, { op: 'question.ask', question: rp!.question!, ...(rp!.node ? { node: rp!.node } : {}), text: `${ask}\n\n(Reserved for the person under "${rp!.clause}": ${rp!.needs}.${rec.input.cycle ? ` Cycle ${rec.input.cycle.n} of ${rec.input.cycle.task}, ${rec.input.cycle.manifest}.` : ''})`, to: c.opt('to')!, receipt: `reserve-ask:${key}`, ...(attempt ? { attempt } : {}) } as never, { by: who, via: 'cli' }))
        rec = res.record
        asked = ` Question ${rp.question} to ${rec.questions[rp.question]!.to}${rp.node ? `; ${rp.node} waits on it` : ''}.`
      } else if (rp.question && rp.question in rec.questions) asked = ` Question ${rp.question} (${rec.questions[rp.question]!.answers.length ? 'answered' : 'awaiting the person'}).`
      return report(r, rec, `Reserved point ${rp.id} (${rp.kind}${rp.point ? ` ${rp.point}` : ''}): "${rp.clause}" — ${rp.needs}. The routine review of this run stays required (the person's); work that depends on the person's answer waits.${asked}`)
    }
    case 'answer': {
      if (!args[1]) throw c.usage('<question> is required')
      // fixes/stall p3: a structured scope choice (the binding's version, digest and event as shown), or words.
      const scopeMode = c.opt('scope')
      const scope = scopeMode !== undefined ? { mode: scopeMode, version: c.opt('version'), digest: c.opt('digest'), event: c.opt('event') !== undefined ? Number(c.opt('event')) : undefined, ...(scopeMode === 'select' ? { approve: c.opts('approve'), decline: c.opts('decline') } : c.opts('approve').length || c.opts('decline').length ? { approve: c.opts('approve'), decline: c.opts('decline') } : {}) } : undefined
      return op({ op: 'question.answer', question: args[1], text: scope ? '' : need(c, 'answer', 'the answer text'), from: c.opt('from'), ...(scope ? { scope } : await sourceMessage()) } as OpInput, () => `Recorded an answer to ${args[1]}. A node waiting on it keeps waiting until the answer is taken up.`, undefined,
        async (t, rec) => { if (hostOf(rec.executor) !== c.exec().executor) return null; const k = await c.exec().continue(ws, t); return k.job ? `The executor continues the run (job ${k.job.id}, ${k.job.state}).` : `The run is not continued automatically now: ${k.why}.` })
    }
    case 'take-up': {
      if (!args[1]) throw c.usage('<question> is required')
      const index = c.opt('index') !== undefined ? Number(c.opt('index')) : undefined
      // An answer about a presentation (fix5): what it means for the page.
      return op({ op: 'question.take-up', question: args[1], answer: index }, rec => `Recorded: the answer to ${args[1]} is taken up.${(n => n ? `\nReminder: ${n}` : '')(answerReminder(rec, args[1]))}`)
    }
    case 'withdraw': {
      if (!args[1]) throw c.usage('<question> is required')
      return op({ op: 'question.withdraw', question: args[1], reason: need(c, 'reason', 'why the question is withdrawn') }, () => `Recorded: ${args[1]} withdrawn.`)
    }
    case 'instructions': {
      const r = await ref()
      const resp = await wrap(() => runResponse(ws, r))
      if (!resp.record) throw c.refused(`run ${runKey(r)} cannot be used: ${resp.problem?.message}`)
      const ins = Object.values(resp.record.instructions ?? {})
      c.out(ins.length ? ins.flatMap(instructionLines).join('\n') : 'No instructions were received.', { ref: runKey(r), instructions: ins, pending: ins.filter(i => !i.ack).map(i => i.id) })
      return 0
    }
    case 'instruct': {
      const from = c.opt('from') ?? by
      if (!from?.trim()) throw c.usage('--from <person> (or --by) is required: whose instruction it is')
      return op({ op: 'instruction.receive', text: need(c, 'instruction', 'the instruction'), from, ...await sourceMessage() }, rec => `Recorded instruction ${Object.keys(rec.instructions ?? {}).at(-1)}; ${rec.executor.name} reads it at the next node boundary.`, undefined,
        async (t, rec) => {
          const job = (await c.exec().continue(ws, t)).job
          if (job) return `Nobody was executing the run: queued job ${job.id} (${job.state}) so it reads the instruction now.`
          if (rec.execution.state === 'completed' && !rec.control.attempt) return 'The run is completed: nothing executes it for this instruction. New work for it is a new request naming it as --predecessor.'
          return rec.control.hold ? `The run is held (${rec.control.hold.kind}); it reads the instruction when resumed.` : null
        })
    }
    case 'ack': {
      const ids = args.slice(1)
      if (!ids.length) throw c.usage('<instruction>... is required (i1 i2 …)')
      return op({ op: 'instruction.ack', instructions: ids, response: need(c, 'response', 'incorporate, clarify or new-run'), note: need(c, 'note', 'what you will do about it'), ...(c.opt('not-review') ? { notReview: c.opt('not-review')! } : {}) }, () => `Recorded: ${ids.join(', ')} acknowledged.`)
    }
    case 'correction': {
      const id = args[1]
      if (!id) {
        const r = await ref()
        const { record } = await wrap(() => usableRun(ws, r))
        const all = Object.values(record.corrections ?? {})
        c.out(all.length ? all.flatMap(correctionLines).join('\n') : 'No corrections were received.', { ref: runKey(r), corrections: all })
        return 0
      }
      const noChange = c.flag('no-change')
      return op({ op: 'correction.take-up', correction: id, note: noChange ? need(c, 'note', 'why nothing needs to change') : c.opt('note') ?? '', ...(noChange ? { noChange: true } : {}) }, (rec) => noChange
        ? `Recorded: correction ${id} needs no change (${rec.execution.state === 'completed' ? 'the run is completed again; the delegating run is told' : `the run is ${rec.execution.state}`}).`
        : `Taken up: correction ${id}. Add the missing work as new nodes (agdev core run adjust; agdev core nodes instantiate <template> --run ${runKey(rec)} …) and perform it; that addresses it.`)
    }
    case 'io': {
      const r = await ref()
      const { ioEntries } = await import('../server/ioview.ts')
      const line = c.opt('line') !== undefined ? Number(c.opt('line')) : undefined
      const v = await wrap(() => ioEntries(c.exec(), ws, r, c.opt('attempt'), line))
      const entries = v.entries.flatMap(e => [`--- line ${e.line} ${e.kind}${e.head ? `: ${e.head}` : ''}`, ...(e.body !== undefined ? [e.body] : [])])
      c.out(v.attempt ? (entries.length ? entries.join('\n') : `Nothing at line ${v.line} of attempt ${v.attempt} is IO.`) : 'Name the entry: --attempt <id> --line <n> (the attempt log lines; agdev core exec status <run> lists the attempts).', v)
      return 0
    }
    case 'events': {
      const r = await ref()
      const resp = await wrap(() => runResponse(ws, r))
      if (!resp.record) throw c.refused(`run ${runKey(r)} cannot be used: ${resp.problem?.message}`)
      const since = Number(c.opt('since') ?? 0)
      const events = notableEvents(resp.record, since)
      c.out(events.length ? events.map(e => `${e.id}  ${e.type.padEnd(12)} ${e.at}  ${e.text.split('\n')[0].slice(0, 120)}`).join('\n') : `No notable events after seq ${since}.`, { ref: runKey(r), events })
      return 0
    }
    case 'access': {
      const r = await ref()
      const resp = await wrap(() => runResponse(ws, r))
      const def = resp.record ? resp.bundle[resp.record.definition.root]?.workflow : undefined
      if (!resp.record || !def) throw c.refused(`run ${runKey(r)} cannot be used: ${resp.problem?.message ?? 'its definition cannot be read'}`)
      const dir = runDir(r)
      const root = await rootOf(r)
      const answers = args.slice(1).map(p => accessAt(def.repositories, projectPath(root, p), dir))
      const scopes = Object.entries(def.repositories).map(([k, b]) => `  ${k.padEnd(16)} ${(normalizeRepoPath(b.path) ?? b.path).padEnd(28)} ${b.access}`)
      c.out(answers.length
        ? answers.map(a => `${a.path}: ${a.access} — ${a.reason}`).join('\n')
        : [`Scopes of ${runKey(r)} (most specific wins):`, ...scopes, `  ${'(records)'.padEnd(16)} ${dir.padEnd(28)} report — this run's own folder`].join('\n'),
      { ref: runKey(r), bindings: def.repositories, records: dir, answers })
      return 0
    }
    case 'input': {
      const r = await ref()
      const nodeId = node()
      const stage = c.opt('stage') ?? 'copy'
      if (stage !== 'copy' && stage !== 'in-place') throw c.usage('--stage is copy or in-place')
      const { selectInput, setShareArea } = await import('../server/shares.ts')
      setShareArea(c.area())
      const res = await wrap(async () => selectInput(ws, r, { node: nodeId, ref: need(c, 'ref', 'the shared:// reference'), staging: stage }, { by: await recorder(r), via: 'cli', expectSeq, attempt, receipt }))
      const set = res.record.inputs![res.input]
      return report(r, res.record, res.duplicate ? `Already recorded (same receipt): input set ${res.input}.` : `Selected input set ${set.id} from ${set.ref}: ${set.count} files, ${humanBytes(set.bytes)}, ${set.digest.slice(0, 19)}…, ${set.staging === 'copy' ? `staged in ../inputs/${set.id}/` : 'read in place'}. Manifest: ${set.file}`)
    }
    case 'inputs': {
      const r = await ref()
      const m = await import('../server/shares.ts')
      m.setShareArea(c.area())
      const verifyId = c.opt('verify')
      const ids = c.flag('verify-all') ? Object.keys((await wrap(() => readRun(ws, r))).record?.inputs ?? {}) : verifyId ? [verifyId] : []
      const checks: { id: string; status: string; detail: string }[] = []
      for (const id of ids) {
        const res = await wrap(async () => m.verifyInput(ws, r, id, { by: await recorder(r), via: 'cli', quick: c.flag('quick') }))
        checks.push({ id, status: res.status, detail: res.detail })
      }
      const rec = (await wrap(() => readRun(ws, r))).record
      if (!rec) throw c.refused(`run ${runKey(r)} cannot be read`)
      const avail = await m.availability(rec)
      const lines: string[] = []
      lines.push(`References in ${rec.input.file}: ${avail.references.length ? '' : 'none'}`)
      for (const a of avail.references) lines.push(`  ${a.ref}  ${a.state}${a.url ? `  ${a.url}` : ''}`)
      lines.push(`Input sets: ${Object.keys(rec.inputs ?? {}).length ? '' : 'none'}`)
      for (const i of Object.values(rec.inputs ?? {})) {
        const where = await m.inputLocation(ws, r, i.id).catch(() => null)
        lines.push(`  ${i.id} ${i.ref} (${i.node}): ${i.count} files, ${humanBytes(i.bytes)}, ${i.digest.slice(0, 19)}…, ${i.staging}; last check ${i.last ? `${i.last.status} at ${i.last.at}: ${i.last.detail}` : 'none'}${where ? `\n     here: ${where}` : `\n     here: not reachable (${avail.inputs[i.id]?.state})`}`)
      }
      for (const x of checks) lines.push(`Checked ${x.id}: ${x.status} — ${x.detail}`)
      c.out(lines.join('\n'), { ref: runKey(r), references: rec.input.references ?? [], inputs: rec.inputs ?? {}, availability: avail, checks })
      return checks.some(x => x.status !== 'verified') ? 1 : 0
    }
    case 'expectation': {
      const r = await ref()
      if (!args[1] || !args[2] || !args[3]) throw c.usage('<node>, <key> and met, unmet or unverified are required')
      const num = c.opts('entry').map(Number)
      const root = await rootOf(r)
      const claims = { artifacts: c.opts('artifact').map(p => artifactPath(root, r, p)), commits: c.opts('commit-id').map(v => { const [commit, repository] = v.split('@'); return { commit, ...(repository ? { repository } : {}) } }), entries: num, questions: c.opts('question'), outputs: c.opts('output'), presentations: c.opts('presentation') }
      return op({ op: 'expectation.assess', node: args[1], key: args[2], status: args[3], ...(c.opt('note') ? { note: c.opt('note') } : {}), claims }, rec => `Recorded: ${args[2]} on ${args[1]} is ${rec.nodes[args[1]].assessments?.[args[2]].status} (as ${rec.nodes[args[1]].assessments?.[args[2]].reporter === 'agent' ? 'the agent\'s report' : 'a person\'s statement'}).`, r)
    }
    case 'attach': {
      const r = await ref()
      if (!args[1]) throw c.usage('<path> is required')
      const path = artifactPath(await rootOf(r), r, args[1])
      return op({ op: 'artifact.attach', path, node: c.opt('node'), title: c.opt('title') }, () => `Recorded artifact ${path}.`, r)
    }
    case 'adjust': {
      const r = await ref()
      // general_workflow p1: a fragment of the run's catalog snapshot at the position of one node.
      const fragmentId = c.opt('fragment')
      let fragmentReason: string | undefined
      let text: string
      if (fragmentId) {
        if (c.opt('definition')) throw c.usage('--fragment and --definition are two ways to say the new definition; give one')
        const at = need(c, 'at', 'the node whose position the fragment takes')
        const resp = await wrap(() => runResponse(ws, r))
        const rec = resp.record
        if (!rec) throw c.refused(`run ${runKey(r)} cannot be used: ${resp.problem?.message}`)
        const cat = resp.catalog
        const frags = cat?.state === 'supplied' ? cat.snapshot.fragments ?? [] : []
        const frag = frags.find(f => f.id === fragmentId)
        if (!frag) throw c.refused(`the run's catalog snapshot has no fragment "${fragmentId}" (${frags.map(f => f.id).join(', ') || 'none'}; agdev core run nodes ${runKey(r)})`)
        const active = rec.definition.active ?? 'r1'
        const { readFile } = await import('node:fs/promises')
        const { join } = await import('node:path')
        const activeText = active === 'r1' ? await readFile(join(await rootOf(r), runDir(r), 'definition', `${rec.definition.root}.yaml`), 'utf8') : resp.revisions?.find(v => v.revision === active)?.text
        if (!activeText) throw c.refused(`the definition in force (${active}) cannot be read`)
        const { parseWorkflow, renderWorkflow } = await import('../server/yamlDoc.ts')
        const parsed = parseWorkflow(activeText)
        if (!parsed.ok) throw c.refused(`the definition in force (${active}) cannot be read: ${parsed.problem.message}`)
        const { insertFragment } = await import('../shared/sharedWorkflow.ts')
        if (!(at in parsed.model.nodes)) throw c.refused(`node "${at}" is not in ${runKey(r)}'s definition (${active})`)
        if (rec.nodes[at] && rec.nodes[at].state !== 'pending') throw c.refused(`node "${at}" is ${rec.nodes[at].state}; a fragment takes the position of a node that has not started`)
        // general_workflow p3: with what is this run's own inside it.
        const { positionSpecOf } = await import('../shared/model.ts')
        const { specialize } = await import('../shared/sharedWorkflow.ts')
        const { parse: parseYaml } = await import('yaml')
        const yamlOpt = (k: string) => { const v = c.opt(k); if (!v) return undefined; try { return parseYaml(v) } catch (e) { throw c.usage(`--${k}: not valid YAML: ${(e as Error).message}`) } }
        const specBad: string[] = []
        const spec = positionSpecOf({ fragment: frag.id, with: yamlOpt('with'), replace: yamlOpt('replace'), omit: c.opt('omit') ? c.opt('omit')!.split(',').map(x => x.trim()).filter(Boolean) : undefined }, m => specBad.push(m))
        let placed = { nodes: structuredClone(frag.nodes), edges: structuredClone(frag.edges), entry: frag.entry, exit: frag.exit }
        if (spec) {
          const lib = { templates: new Map((cat?.state === 'supplied' ? cat.snapshot.templates : []).map(t => [t.id, t])), fragments: new Map() }
          placed = specialize(placed, spec, lib, specBad, `fragment ${frag.id}`)
        }
        if (specBad.length) throw c.refused(specBad.join('; '))
        const ins = insertFragment(parsed.model, placed, at)
        const own = (k: string) => (spec?.replace?.[k] ? 'replace' as const : spec?.with?.[k] ? 'with' as const : undefined)
        const keys = Object.keys(placed.nodes)
        ins.added.forEach((n, i) => {
          const k = keys[i]
          ins.workflow.nodes[n].fragment = { id: frag.id, revision: frag.revision, at, ...(k === placed.entry ? { entry: true } : {}), ...(k === placed.exit ? { exit: true } : {}), ...(own(k) ? { own: own(k) } : {}), ...(spec ? { specialized: Object.fromEntries((['with', 'replace', 'omit'] as const).flatMap(x => { const v = x === 'omit' ? spec.omit : Object.keys(spec[x] ?? {}); return v?.length ? [[x, v]] : [] })) } : {}) }
        })
        text = renderWorkflow(parsed.doc, ins.workflow)
        fragmentReason = `Put fragment ${frag.id} r${frag.revision} (${ins.added.join(' → ')}) at the position of ${at}${spec ? `; ${[spec.with ? `own texts: ${Object.keys(spec.with).join(', ')}` : '', spec.replace ? `own nodes: ${Object.keys(spec.replace).join(', ')}` : '', spec.omit ? `omitted: ${spec.omit.join(', ')}` : ''].filter(Boolean).join('; ')}` : ''}`
      } else text = readInput(c, need(c, 'definition', 'the adjusted definition file (- for standard input)'))
      const src = c.opt('source') ?? 'agent'
      const m = /^(answer|instruction|agreement):([a-z0-9]+)(?::(\d+))?$/.exec(src)
      const source = src === 'agent' ? { kind: 'agent' as const } : src === 'request' ? { kind: 'request' as const } : src === 'person' ? { kind: 'person' as const, ...(by ? { by } : {}) } : m?.[1] === 'answer' ? { kind: 'answer' as const, question: m[2], ...(m[3] ? { answer: Number(m[3]) } : {}) } : m?.[1] === 'instruction' ? { kind: 'instruction' as const, instruction: m[2] } : m?.[1] === 'agreement' ? { kind: 'agreement' as const, question: m[2] } : null
      if (!source) throw c.usage(`--source "${src}" must be agent, request, answer:<q>[:<n>], instruction:<i>, agreement:<q> or person`)
      const completingNode = c.opt('completing')
      const root = await rootOf(r)
      const completing = completingNode ? { node: completingNode, outcome: need(c, 'outcome', `what ${completingNode} produced or concluded`), artifacts: c.opts('artifact').map(p => artifactPath(root, r, p)) } : undefined
      if (!completing && c.opt('outcome')) throw c.usage('--outcome goes with --completing <node>')
      // The completion that goes with it is evaluated on the revised graph.
      const advised = completing && !c.flag('dry-run') ? await advice(r, `adjusting and completing ${completing.node}`) : undefined
      const res = await wrap(() => adjustRun(ws, r, { text, reason: fragmentReason && !c.opt('reason') ? fragmentReason : `${need(c, 'reason', 'why the run changes')}${fragmentReason ? ` (${fragmentReason})` : ''}`, source, dryRun: c.flag('dry-run'), propose: c.opt('propose'), expectRevision: c.opt('expect-revision'), completing }, { by, via: 'cli', expectSeq, attempt, receipt, ...(advised ? { advice: advised } : {}) }))
      // A revision made from a discussion turn is recorded there (argue p4
      // ex3), from the run's own history, under the revision's id.
      if (res.ok && res.revision && !res.dryRun && attempt) {
        const ev = await discussionTurn(c.exec(), c.area())
        if (ev) { await quietly(() => ev.wfs.deriveRun(ev.turn.conv, `${ws.reg.id}/${r.workflow}/${r.run}`)); ev.close() }
      }
      c.out(adjustText(res, runKey(r)), res)
      return res.ok ? 0 : 1
    }
    case 'record-done': {
      const r = await ref()
      const root = await rootOf(r)
      const commits = c.opts('commit-id').map(v => { const [commit, repository] = v.split('@'); return { commit, ...(repository ? { repository } : {}) } })
      const entries = c.opts('entry').map(v => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw c.usage('--entry takes a history seq'); return n })
      const started = c.opt('started-at'), ended = c.opt('ended-at')
      const res = await wrap(async () => recordDone(ws, r, {
        node: c.opt('id'), template: c.opt('template'), type: c.opt('type'), name: c.opt('name'), description: c.opt('description'),
        after: c.opts('after'), before: c.opts('before'), outcome: need(c, 'outcome', 'what the work produced or concluded'), reason: need(c, 'reason', 'why it is recorded afterwards'),
        artifacts: c.opts('artifact').map(p => artifactPath(root, r, p)), commits, entries, questions: c.opts('question'), outputs: c.opts('output'), presentation: c.opt('presentation'),
        ...(started || ended ? { reported: { started, ended } } : {}), expectRevision: c.opt('expect-revision'),
      }, { by: await recorder(r), via: 'cli', expectSeq, attempt, receipt }))
      const n = res.record.nodes[res.node]
      return report(r, res.record, res.duplicate ? `Already recorded (same receipt): ${res.node} in ${res.revision}; nothing written again.` : `Recorded afterwards: ${res.node} is completed in ${res.revision} (nothing was run). Evidence: ${n.retrospective?.evidence.map(e => e.kind === 'artifact' ? e.path : e.kind === 'commit' ? `commit ${e.commit.slice(0, 10)}` : e.kind === 'entry' ? `entry ${e.seq} (${e.op})` : `${e.kind} ${e.id}`).join(', ') || 'none named'}.`)
    }
    case 'nodes': {
      const r = await ref()
      const resp = await wrap(() => runResponse(ws, r))
      if (!resp.record) throw c.refused(`run ${runKey(r)} cannot be used: ${resp.problem?.message}`)
      const cat = resp.catalog!
      const { full } = await import('./nodes.ts')
      if (cat.state !== 'supplied') { c.out(cat.state === 'unavailable' ? `The person's node catalog could not be read when ${runKey(r)} was created: ${cat.problem}` : `${runKey(r)} was created before node catalogs (p7/ex1); none was supplied.`, cat); return 0 }
      const show = c.opt('show')
      if (show) {
        const t = cat.snapshot.templates.find(x => x.id === show)
        if (!t) throw c.refused(`the run's catalog has no template "${show}" (${cat.snapshot.templates.map(x => x.id).join(', ') || 'none'})`)
        c.out(full(t), t)
        return 0
      }
      const { catalogMeaning, snapshotVocabulary, sourceLine, tagLines } = await import('../shared/nodeCatalog.ts')
      c.out(cat.snapshot.templates.length
        ? [`Node catalog of ${runKey(r)}, frozen at creation (${cat.snapshot.taken}; ${cat.file}${cat.snapshot.source && cat.snapshot.source.kind !== 'area' ? `; ${sourceLine(cat.snapshot.source)}` : ''}):`, ...catalogMeaning(cat.snapshot), '', ...cat.snapshot.templates.map(t => full(t)).join('\n\n').split('\n'),
          '', ...(cat.snapshot.vocabulary ? [] : ['(Created before tag vocabularies were pinned: WFE\'s default wording.)']), ...tagLines(snapshotVocabulary(cat.snapshot)),
          ...(cat.snapshot.fragments?.length ? ['', `Fragments (a part of a graph with one entry and one exit; put one in with agdev core run adjust ${runKey(r)} --fragment <id> --at <node>):`, ...cat.snapshot.fragments.flatMap(f => [`  ${f.id} r${f.revision} — ${f.name}: ${Object.keys(f.nodes).join(' → ')}`, ...(f.intent ? f.intent.split('\n').map(l => `      ${l}`) : [])])] : [])].join('\n')
        : `The person's node catalog was empty when ${runKey(r)} was created: no activity is named as one they expect as its own node.`, cat)
      return 0
    }
    case 'revisions': {
      const r = await ref()
      const resp = await wrap(() => runResponse(ws, r))
      const rec = resp.record
      if (!rec) throw c.refused(`run ${runKey(r)} cannot be used: ${resp.problem?.message}`)
      const texts: Record<string, string> = { r1: '' }
      const root = resp.bundle[rec.definition.root]
      // The original is the frozen copy in the run folder (p8/ex2: it was
      // read through readRunFile, which only serves top-level run files, so
      // --show r1 printed its name instead of its text).
      const { readFile } = await import('node:fs/promises')
      const { join } = await import('node:path')
      const original = await readFile(join(await rootOf(r), runDir(r), 'definition', `${rec.definition.root}.yaml`), 'utf8').catch(() => null) // in the run's own copy (p9)
      texts.r1 = original ?? `(${root?.file})`
      for (const v of resp.revisions ?? []) texts[v.revision] = v.text ?? ''
      const show = c.opt('show')
      if (show) { if (!(show in texts)) throw c.refused(`no revision ${show} (${Object.keys(texts).join(', ')})`); c.out(texts[show], { revision: show, text: texts[show] }); return 0 }
      const diff = c.opts('diff')
      if (diff.length || c.flag('diff')) {
        const [a, b] = diff.length === 2 ? diff : [c.opt('diff') ?? 'r1', args[1] ?? rec.definition.active ?? 'r1']
        const wf = (id: string) => id === 'r1' ? root?.workflow : resp.revisions?.find(v => v.revision === id)?.workflow
        const wa = wf(a), wb = wf(b)
        if (!wa || !wb) throw c.refused(`no revision ${!wa ? a : b}`)
        const add = Object.keys(wb.nodes).filter(n => !(n in wa.nodes)), rem = Object.keys(wa.nodes).filter(n => !(n in wb.nodes))
        const ek = (e: { from: string; to: string }) => `${e.from} → ${e.to}`
        const ea = new Set(wa.edges.map(ek)), eb = new Set(wb.edges.map(ek))
        c.out([`${a} → ${b}`, `  nodes added: ${add.join(', ') || '—'}`, `  nodes removed: ${rem.join(', ') || '—'}`, `  edges added: ${[...eb].filter(x => !ea.has(x)).join('; ') || '—'}`, `  edges removed: ${[...ea].filter(x => !eb.has(x)).join('; ') || '—'}`].join('\n'), { from: a, to: b, added: add, removed: rem })
        return 0
      }
      const lines = [`Run ${runKey(r)}: revision ${rec.definition.active ?? 'r1'} in force.`, `  r1  the original snapshot (definition/${rec.definition.root}.yaml, created ${rec.created})`]
      for (const v of rec.definition.revisions ?? []) lines.push(`  ${v.revision}  from ${v.parent} by ${v.by} at ${v.at} (${v.source.kind}${'question' in v.source ? ` ${v.source.question}` : 'instruction' in v.source ? ` ${v.source.instruction}` : 'input' in v.source ? ` ${v.source.input} ${v.source.sha256.slice(0, 12)}…` : ''}): ${first(v.reason, 120)}`, `      added ${v.diff.added.join(', ') || '—'}; removed ${v.diff.removed.join(', ') || '—'}; ${v.file}`)
      c.out(lines.join('\n'), { active: rec.definition.active ?? 'r1', revisions: rec.definition.revisions ?? [] })
      return 0
    }
    case 'reversal': {
      const r = await ref()
      const { reversalFacts } = await import('../server/reversal.ts')
      const f = await wrap(() => reversalFacts(ws, r))
      const lines = [f.summary]
      if (f.saved) lines.push(`Saved: branch ${f.saved.branch} (${f.saved.repositories.map(x => `${x.path === '.' ? 'root' : x.path} ${x.head?.slice(0, 10) ?? '?'}`).join(', ')})${f.copy ? `; copy ${f.copy}` : ''}`)
      for (const i of f.integrations) {
        lines.push(`Integration of decision ${i.decision} (${i.at}, ${i.by}):`)
        for (const x of i.repositories) lines.push(`  ${(x.path === '.' ? 'root' : x.path).padEnd(16)} ${x.target}: ${x.before.slice(0, 10)} → ${x.after.slice(0, 10)} (${x.method}; ${x.commits.length} commit${x.commits.length === 1 ? '' : 's'}; ${x.files.length} file${x.files.length === 1 ? '' : 's'}${x.later === null ? '' : `; ${x.later} later`})`)
      }
      lines.push('Steps:', ...f.steps.map(x => `  - ${x}`), 'Outside Git:', ...f.external.map(x => `  - ${x}`))
      c.out(lines.join('\n'), f)
      return 0
    }
    case 'integrate': {
      const r = await ref()
      const x = c.exec()
      const lines = (steps: { repo: string; target: string; state: string; method?: string; observed?: string; candidate?: string; result?: string; pushed?: boolean; files?: string[]; error?: string }[]) => steps.map(s => `  ${(s.repo === '.' ? 'root' : s.repo).padEnd(16)} → ${s.target.padEnd(10)} ${s.state}${s.method ? ` (${s.method})` : ''}${s.candidate ? ` candidate ${s.candidate.slice(0, 10)}` : ''}${s.observed ? ` onto ${s.observed.slice(0, 10)}` : ''}${s.result ? ` = ${s.result.slice(0, 10)}${s.pushed ? ' pushed' : s.state === 'planned' ? '' : ' not pushed'}` : ''}${s.error ? `\n      ${s.error}` : ''}`)
      if (c.flag('status')) {
        // The current standing first, from the latest decision and run.json
        // (project_migration p3/ex1: the oldest row was read as the status);
        // then the journal, newest first, each row said for its own decision.
        const rows = x.integrations(ws.reg.id, r).map(i => ({ ...i, steps: JSON.parse(i.steps) as Parameters<typeof lines>[0] }))
        const space = await wrap(() => runSpace(ws, r))
        const rec = (await wrap(() => readRun(space, r))).record
        const st = rec ? integrationStatus(rec, { integrations: rows }, space.copyOf ? { kind: 'run-copy', branch: rec.storage?.branch ?? null } : { kind: 'project' }) : null
        const latest = (rec?.decisions.length ?? 0) - 1
        const head = !rec ? `Run ${runKey(r)} cannot be read; the journal follows.` : st ? `Now: ${st.text}${latest >= 0 ? ` (decision ${latest}, ${rec.decisions[latest].decision} by ${rec.decisions[latest].by})` : ''}${st.detail ? ` — ${st.detail}` : ''}${st.changed?.length ? `\n  ${st.state === 'target-changed' ? 'changed on the target since this run built on it' : 'changed since the acceptance'}: ${st.changed.join(', ')}` : ''}` : `Run ${runKey(r)} has no working copy of its own: what it published is already on the project's branches.`
        const journal = rows.slice().reverse().flatMap(i => [`Integration ${i.id} requested at history seq ${i.decision}: ${i.state} (${i.updated}, requested by ${i.requested_by})${i.error ? ` — ${i.error}` : ''}`, ...lines(i.steps)])
        c.out([head, ...(journal.length ? ['', 'Journal (newest first):', ...journal] : [`Run ${runKey(r)} has no integration.`])].join('\n'), { ref: runKey(r), status: st, latestDecision: latest, integrations: rows })
        return 0
      }
      if (!c.flag('dry-run') && !by?.trim()) throw c.usage('--by is required: who integrates the result')
      const res = await wrap(() => x.integrateRun(ws, r, { by: by?.trim() || 'dry run', via: 'cli', dryRun: c.flag('dry-run') }))
      c.out([`${c.flag('dry-run') ? 'Plan' : 'Integration'} of ${runKey(r)}: ${res.state}${res.error ? ` — ${res.error}` : ''}`, ...lines(res.steps)].join('\n'), { ok: res.state === 'integrated' || res.state === 'planned', ref: runKey(r), ...res })
      return res.state === 'integrated' || res.state === 'planned' ? 0 : 1
    }
    case 'decide': {
      const decision = need(c, 'decision', 'accepted or rejected')
      if (decision !== 'accepted' && decision !== 'rejected') throw c.usage('--decision is accepted or rejected')
      const question = c.opt('question')
      if (question) {
        // Recorded by the executing attempt; its end publishes it.
        const index = c.opt('index') !== undefined ? Number(c.opt('index')) : undefined
        const target = await ref()
        const meta = { ...await controlOf(target), ...(receipt ? { receipt } : {}) }
        const res = await wrap(async () => runOp(ws, target, { op: 'run.decide', decision, question, answer: index, note: c.opt('note'), ...meta }, { by: await recorder(target), via: 'cli', expectSeq }))
        const d = res.record.decisions.at(-1)!
        return report(target, res.record, res.duplicate ? 'Already recorded (same receipt); nothing changed.' : `Recorded: result ${decision}, from ${d.confirmation?.from}'s answer to ${question} (${d.evidence}). Execution is ${res.record.execution.state}; the two are separate records.`)
      }
      if (!by?.trim() && !(await foreignOf(await ref()))) throw c.usage('--by is required: who decides (an agent operating this run from its own attempt records as itself)')
      return op({ op: 'run.decide', decision, evidence: need(c, 'evidence', 'what the decision rests on'), note: c.opt('note') }, () => `Recorded: ${decision} by ${by}.`, undefined,
        async (t, rec) => { if (hostOf(rec.executor) !== c.exec().executor) return null; const cp = await c.exec().afterDecision(ws, t, decision); return `Publication checkpoint ${cp.id}: ${cp.state}${cp.error ? ` — ${cp.error}` : ''}` })
    }
  }
  return 2
}

// fixes/stall p1: --relays <d>:<q>, the child's question a person is asked about.
function relaysOpt(v: string): { delegation: string; question: string } {
  const m = /^(d[0-9]{1,4}):(q[0-9]{1,4})$/.exec(v.trim())
  if (!m) throw new Error(`--relays is <delegation>:<question>, e.g. d7:q1 (got "${v}")`)
  return { delegation: m[1], question: m[2] }
}

// ch-0012 p4: a transfer inspection in words (transfer-inspect, and after a repair).
function transferInspectLines(ins: import('../server/exec.ts').TransferInspection): string[] {
  const f = ins.transfer
  if (!f) return [`${ins.ref}: no transfer. ${ins.proposal.why}`]
  const st = f.store
  const p = ins.proposal
  return [
    `${ins.ref} (${ins.run}) at seq ${ins.recordSeq}: transfer ${f.id} (${f.uid ?? '?'}) of ${f.node} from ${f.source.worker ?? 'the default'} (attempt ${f.source.attempt}) to ${f.target} — ${f.phase}${f.entered ? ` since seq ${f.entered.seq} ${f.entered.at} (${f.entered.op} by ${f.entered.by})` : ' (phase entry not in the history)'}; generation ${f.generation}`,
    `  next: ${f.next.holder} — ${f.next.text}; wakes on: ${f.trigger}`,
    `  record: hold ${ins.record.hold ?? 'none'}, stop ${ins.record.stop ? 'pending' : 'none'}, attempt ${ins.record.attempt ?? 'none'}${ins.record.cancelled ? ', CANCELLED' : ''}; placement ${f.placement.node ?? 'default'} ${f.placement.revision}${f.placement.constraint ? `, required ${f.placement.constraint.node} (${f.placement.constraint.source})` : ''}`,
    ...(st ? [
      `  source checkpoint: ${st.checkpoint ? `${st.checkpoint.id} ${st.checkpoint.state}${st.checkpoint.mode === 'worker' ? ' (the source worker publishes it)' : ''}${st.checkpoint.error ? ` — ${st.checkpoint.error}` : ''}${st.checkpoint.verified ? ', verified' : ''}` : 'none'}; source attempt ${st.sourceAttempt ? `${st.sourceAttempt.id} ${st.sourceAttempt.state}` : 'not in the store'}`,
      `  index: ${st.index ? `${st.index.phase} since ${st.index.since}${st.index.uid !== st.uid ? ` (row of ${st.index.uid})` : ''}` : 'no row'}; coordination ${st.coordination ? `yes (WFE's needs ${st.awaitingDecision ? 'list it' : 'do not list it'})` : 'no'}`,
      `  decision: ${st.decision ? `${st.decision.id} ${st.decision.action}${st.decision.worker ? ` ${st.decision.worker}` : ''} at ${st.decision.at}${st.decision.reconsider ? ` (reconsider ${JSON.stringify(st.decision.reconsider)})` : ''}` : 'none since the phase began'}${st.dueEvent ? `; due by ${st.dueEvent.kind} at ${st.dueEvent.at}${st.dueEvent.taken ? ' (taken)' : ''}` : ''}`,
      `  jobs: ${st.jobs.map(j => `${j.id} ${j.state}${j.decision ? `/${j.decision}` : ''} ${j.receipt}${j.owedReceipt ? ' (owed)' : ''}`).join('; ') || 'none'}${st.owed ? `; owed ${st.owed}` : ''}`,
      `  destination attempt: ${st.attempt ? `${st.attempt.id} ${st.attempt.state}` : 'none'}; workers: ${[st.source, st.target].map(w => w ? `${w.id} ${w.state}${w.accepting ? '' : ' not accepting'}${w.transfer ? '' : ' without transfers'}` : '?').join(' → ')}`,
      ...st.repairs.map(x => `  repair ${x.receipt} by ${x.by}: ${x.effect} → ${x.outcome} (${x.at})`),
    ] : [`  store: ${f.unavailable.store ?? 'unavailable'}`]),
    ...(f.absent.length ? [`  absent: ${f.absent.join(', ')}`] : []),
    ...(f.contradictions.length ? [`  contradictions: ${f.contradictions.join('; ')}`] : []),
    p.effect === 'none' ? `Repair allowed: none — ${p.why}` : `Repair allowed: ${p.effect} — ${p.why}`,
    ...(p.effect !== 'none' && p.basis ? [`  basis: --transfer ${p.basis.transfer} --phase-seq ${p.basis.phaseSeq} --generation ${p.basis.generation} --revision ${p.basis.revision} --effect ${p.effect}`, `  holds only while: ${p.prerequisites.join('; ')}`] : []),
  ]
}

// ch-0012 p4: a duration in a person's words (transfer ages).
function ageText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : `${Math.round(s / 86400)} d`
}
