# What waits for the person (situation_aware_workflow p2)

`GET /api/person/requests[?maxAge=<s>]` (`server/personRequests.ts`): every pending request addressed to the
installation's person, across projects, read from the records that own them. It is a **view**: it records, queues
and posts nothing, and acting on a row uses the owner's own operation. Readable from any origin (as `api/person`).

Why: requests were visible only per run or through an open conversation, and the conversation that launched a long
task is closed within the hour, so a cycle's review or question never reached the person (P1 problems.md §2).

## Sources and selection

| Kind | Source | Counted when | ID |
| --- | --- | --- | --- |
| `review` | run.json `reviews.<rv>` | undecided (`awaiting`, `starting`, `reviewing`, `start-failed`), its node waits on it, the run has not ended, the reviewer is the person | `review:<run uid>/<rv>` |
| `question` | run.json `questions.<q>` | open (no answer, not taken up, not withdrawn), `to` is the person, the run has not ended | `question:<run uid>/<q>` |
| `question` (room only) | an open conversation's `status.awaiting` entry with `you: true` that no run question row backs | — | `message:<conv>#<message>` |
| `decision` | signaller's recurring task `next {kind: decision}` | addressed to the person, the task has not ended (a paused task counts) | `decision:<task>#c<cycle>@<seq>` (seq: signaller's history entry that opened it, `next.opened`) |

- **The person** is WFE's rule ([conversations.md](conversations.md#the-person-expo-p1-ex3)): the configured person
  or another spelling of them; a name `isAgentName` matches (an executor, a project, "Omni Agent for …") is an
  agent's, so such a round is agent-owned and not counted.
- **Live runs** come from the shared observation snapshot ([observation.md](observation.md)): every non-terminal
  run, with or without a room. A run's record is read again only when its `seq` changed. A round or question on an
  ended run, or a round whose node no longer waits on it, is listed under `excluded` with the reason (legacy
  records), never as a request.
- A run question mirrored in a conversation (`question:<run>:<q>` message) carries `action.room` (conversation,
  message, open); an open room is the reply route, otherwise the run's answer route.
- Context: `run` (workspace, project, workflow, run, uid, seq, url), `task` (from `input.cycle`, else signaller's
  open cycle run or one of its children), `work` (node, its name, what waits; `reserved` — the reservation naming the
  question; `disposition` — the policy behind a review; `cycle`).
- Signaller pauses, task owners, `time`/`free`/`cycle` next steps and history entries are no requests. A WFE wait
  signaller shows for a cycle is the WFE row itself.

## Answer

```json
{ "person": "iwaag", "at": "…", "complete": true,
  "items": [ { "id": "…", "kind": "review|question|decision", "source": "wfe-review|wfe-question|conversation|signaller",
               "text": "…", "addressee": "iwaag", "from": "…", "since": "…", "project": "…", "run": {…}, "task": {…},
               "work": {…}, "state": "…", "action": { "kind": "review-page|answer|task-page", "url": "…", "api": "…",
               "question": "q1", "choices": [], "room": {…}, "actions": [] } } ],
  "sources": { "runs": {"state": "ok|failed|unavailable", "at", "ageSeconds", "error", "items"}, "conversations": {…}, "signaller": {…} },
  "excluded": [ { "id": "…", "reason": "…" } ] }
```

`complete` is true only when every source answered on this refresh; a failed source keeps its last rows and says
so. One snapshot is shared by every reader for `maxAge` seconds (default 10); concurrent readers join one refresh.

## Acting

| Kind | Operation (the owner's) |
| --- | --- |
| review | WFE's review page for the round (`action.url`); start / retry `POST <action.api>/start` with a receipt; approval or requested changes there. Listing starts nothing |
| question | an open room: the room's reply naming `action.room.message` (the submit token as idempotency); else `POST <action.api>` `{op: question.answer, question, text, from: <person>, by: <person>, ifOpen: true, receipt}` — `ifOpen` refuses (`question-answered`) when an answer was recorded meanwhile; the same receipt is a retransmission. A hand-back question offers `action.choices` (`there` / `here`). The answer queues the run's continuation as any answer does |
| decision | signaller's task page (`action.url`, `/recurring/<task>`): Start next cycle, End, or (paused) Resume; signaller validates each |
