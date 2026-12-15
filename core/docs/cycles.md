# Cycles of a long task and their review (situation_aware_workflow p1)

The same `freework` serves one-off work and a cycle of a long task. A one-off result goes to the
person's review; an ordinary cycle delivers its result and goes on; a point the person reserved
stops the work that depends on it. Which of these applies is not left to how an agent reads
prose: the run carries its situation, and WFE evaluates the review's condition itself.

Why: `surreal-cycles` cycle 3 passed without a review and cycle 4 stopped at
`surreal/freework/run-a-007` rv1 for a day, under the same accepted manifest ("No questions to the
person along the way"). Delivering a viewable result and waiting for its review are separate events.

Code: `shared/cycle.ts` (the context, the policy, the `routine-review` condition),
`server/manifests.ts` (the policy of a version; `cycleFor`), `server/runs.ts` (`input.cycle`,
`evaluateConditions`), `shared/run.ts` (`review.condition`, `cycle.reserve`), `server/exec.ts`
(`cycleBrief`), `cli/run.ts` (`agdev core run reserve`). signaller freezes the context at the claim.

## The agreement: a version's review policy

An accepted manifest version may carry `reviewPolicy` ([manifests.md](manifests.md) *Review policy*):

| Field | |
| --- | --- |
| `ordinaryCycle` | `delegated` (deliver the result, check it, go on) or `required` (the person reviews each cycle) |
| `clause` | the manifest's own words for it |
| `points[]` | `{id, kind: milestone\|reserved, clause, needs}`: named review milestones and decisions or operations reserved for the person, each by its clause |
| `basis` | `accepted` with the version, or `bound` to an already accepted version by its clause |

A version without one is **unspecified**: cycles keep the workflow's review behavior.

## The run's situation: `input.cycle`

Frozen when the run is created, like `input.assignment`:

```json
{ "task": "surreal-cycles", "n": 5, "claim": "rtask:surreal-cycles:c5", "manifest": "surreal-experiments@v1",
  "policy": { "ordinaryCycle": "delegated", "clause": "No questions to the person along the way; decide on the spot.",
              "points": [ … ], "basis": "surreal-experiments@v1 review policy bound by Omni Agent at …" },
  "by": "signaller", "at": "…", "via": "ponderer/long-task/run-a-0xx" }
```

- **Only a claimed cycle has it.** signaller freezes task, cycle, claim receipt, pinned version and
  policy at the claim and sends them with every retry of the request (`agdev core request … --manifest
  <id>@v<N> --cycle '{task, n, claim, policy}'`; HTTP `cycle` beside `manifest`). WFE takes the
  version's policy and refuses a claim that froze another one (409 `cycle-policy`). A task
  assignment (`--task`) or an intake conversation does not make a run a cycle.
- **Carried** by every local delegation (with the manifest it names; `via` is the parent) and
  hand-back; a retry or resume reads the frozen copy. A peer delegation does not carry it: the child
  there is one-off work and its routine review stays required (the dispatch says so). signaller
  already keeps manifest-bound work on the coordinator installation.
- **Shown** in the executor brief beside the manifest (`Situation: …`, with what to do) and in the
  run view (*Situation*: the context, each review node's disposition, reserved points).

## The condition: `routine-review`

A review node marked

```yaml
expectations:
  - key: conditional
    condition: routine-review
    note: The person's review of the delivered result in one-off work. …
```

is evaluated by WFE (not the agent) when the node becomes ready: after the completion of the node
before it, a cancellation that drops a predecessor, or an adjustment that inserts it into a running
graph (`agdev core run adjust --fragment …`). Once per node, under the run's lock, recorded as
`review.condition`:

| Situation | Disposition |
| --- | --- |
| no `input.cycle` (one-off), no reserved point | `skipped` (ensure_notification p1): the routine check is the worker's (the agent review before it) and its requester's. A request, its plan agreement or a registered result alone asks the person for nothing |
| no `input.cycle` (one-off), a reserved point (`agdev core run reserve --kind … --clause "<the person's words>"`) | `required`: the ordinary round (`agdev core review prepare`, decide, cleanup) |
| cycle, policy `delegated`, no reserved point | `skipped`: the node completes with "Skipped: …", the condition, basis and evidence (the task, cycle and claim, the run's presentations, the agent's check from the node before); its successors are runnable. No human decision is made and no authority is granted |
| cycle, a reserved point recorded (`agdev core run reserve`) | `required`, giving the point and what needs the person's judgment |
| cycle, policy `required` or `unspecified` | `required` |

`review.prepare` on a skipped node is refused (`review-skipped`); a second evaluation is refused
(`disposition-recorded`). The node's state, its outcome, the run's readiness and completion all
read the same record. The condition belongs on review nodes only (`expectation-machine-condition`).
In the catalog it is on the shared fragment `handover`'s `human-review`; an intentionally mandatory
review is a review node without it.

## A point reserved for the person: `agdev core run reserve`

```
agdev core run reserve <run> (--point <id> | --kind milestone|reserved --clause "<the manifest's words>") \
    --needs "<what needs the person's judgment>" [--node <n> --ask "<question>" --to <person>]
```

Recorded once per point (`cycle.reserve`, `reserved.r<N>` with clause, needs, node, question); a
retry finds the same record and question. Recorded before the node before a routine review
completes, it keeps that review required. With `--ask`, the question waits from `--node` (running);
work that does not depend on the answer goes on, and an independent task stays eligible. In one-off
work (ensure_notification p1) a reserve takes `--kind` and `--clause` with the person's own words that
ask to be consulted (no `--point`); it keeps the routine review the person's and records the review
obligation below.

### Reached, and asked once (ensure_notification p2)

A recorded point must reach the person through exactly one question (its `question`, or one to the person asked at or
after it) or a review round on its node prepared after it. A live run with a point and neither shows a fault
(`kind: assignment`) in the person's requests for the run's agent to repair — WFE asks nothing itself, and never twice.

### A long task's decision (signaller)

A decision (`next {kind: decision}`) carries `assignment {basis, reason, evidence}`: `person-only` when a cycle was
cancelled without a hand-over, `reserved` when a hand-over proposed to await the person. Its opening is the history seq
that opened it; Start and End from the task page name that opening, checked inside signaller's transaction, so a stale
page cannot start or end a later cycle. Resume leaves the decision open. A pause, a time or free trigger or an agent's
hand-over asks the person nothing.

## Review obligation of a one-off delivery (situation_aware_workflow p3)

Whether a one-off result needed the person's review must be answerable after the fact, even when the review node
was never added or was removed. Before P3 that fact lived in prose (freework: "for ordinary work, the fragment
standard-work at the placeholder") and in the graph the agent chose. WFE now records it once, when it is first
established, as `obligations.o<N>` (history `delivery.require`, by `agdev core`, via `obligation`), in the same pass that
evaluates `routine-review` (`server/runs.ts` `evaluateConditions`, rule `shared/cycle.ts` `reviewObligationDue`):

| Basis | When it is recorded | Source |
| --- | --- | --- |
| `workflow` | the frozen definition (r1) has a `routine-review` review node | `run.create`, r1, the node |
| `planning` | a recorded revision (`run.adjust`, e.g. `standard-work` at the placeholder) brings one in | that `run.adjust`, the revision, the node |
| `request` | a request made for the person (`from: person`, or `onBehalfOf` / requester / author the person), not a delegated child, once its graph is agreed (`workflow__talk` completed) or it registers a result | that entry |

Since ensure_notification p1 an obligation is recorded only in a run where the person reserved a review (`reserved`):
a one-off request, its agreement or a result alone no longer creates one.

```json
"obligations": { "o1": { "id": "o1", "kind": "person-review", "subject": "delivered-results", "reviewer": "iwaag",
  "basis": "planning", "source": { "op": "run.adjust", "seq": 11, "revision": "r2", "node": "human-review" },
  "reason": "revision r2 of the run's graph brought in the routine review human-review …", "at": "…", "by": "wfe", "seq": 12 } }
```

- **Only one-off runs.** A cycle run (`input.cycle`) has no obligation: its review is its frozen policy's
  (`review.condition`). A delegated child has none of its own: the delegating run reviews its result (a review
  subject with `delegation`).
- **The subject** is every result (presentation) the run registers before it ends. A run that delivers no result
  owes nothing to review. The obligation is met for a result revision by a round the person decided (approved or
  requested changes; not `synthetic`, not an agent reviewer) whose subjects include that presentation revision — in
  this run or in a linked review elsewhere. A look-over, an agent's acceptance or a round on an earlier revision does
  not meet it.
- Recorded once (`o1`); never removed. An older run has none: a reader must treat its absence on a run created
  before P3 as *insufficient evidence*, not as "no review was needed".
- Observer compares this obligation, and a cycle's frozen policy, with what actually happened
  (`agobserver/docs/workflow.md` *Review policy findings*).
