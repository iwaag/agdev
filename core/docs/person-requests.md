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
| `handoff` | run.json `control.hold.handoff` (`run.handoff`) | the hold is handed to the person and the run has not ended | `handoff:<run uid>@<seq>` |
| `manual` | WFE's request index (`agdev core person request add`) | registered by hand, not closed | `manual:<id>` |
| `catalog` (ensure_notification p2) | a Catalog item (`shared/catalogItems.ts`) a producer bound as required (`agdev core person request require <ref>`) | the binding is open and the item is open and decidable as shown | `catalog:<ref>` |
| `acceptance` (p2) | a manifest's open `acceptance` request (`agdev core manifest request-acceptance`) | the draft revision, hash and policy are still the ones asked about | `acceptance:<manifest>@r<revision>#<request>` |

A publisher's scope question is a `question` row (its Catalog card is the same request). fixes/stall p3: a question
bound to a scope proposal — the publisher's own, or a parent's linked question relaying it (`run ask --relays`) —
has `action.kind: scope-answer` and `action.scope`, the binding (version, digest, event, target, exact keys, and for a
linked one its `origin`): it is answered with one structured choice on that binding, never words. A room-only question whose
room closed stays listed (`state: handed-over`, same ID) until answered — a reply naming it reopens the room — unless
the closer withdrew it with a reason (`close --withdraw-questions`). A reached reservation of a live run that no
question to the person or review round names is a `fault` (`kind: assignment`) for the run's agent.

- **The person** is WFE's rule ([conversations.md](conversations.md#the-person-expo-p1-ex3)): the configured person
  or another spelling of them; a name `isAgentName` matches (an executor, a project, "Omni Agent for …") is an
  agent's. Since ensure_notification p1 a review round is addressed to the configured person when it is prepared
  ([reviews.md](reviews.md)); an open human review still addressed to an agent's name is listed under `faults`
  (`kind: routing`, with the correction `agdev core review reassign`), never dropped silently.
- **Live runs** come from the shared observation snapshot ([observation.md](observation.md)): every non-terminal
  run, with or without a room. A run's record is read again only when its `seq` changed. A round or question on an
  ended run, or a round whose node no longer waits on it, is listed under `excluded` with the reason (legacy
  records), never as a request.
- A run question mirrored in a conversation (`question:<run>:<q>` message) carries `action.room` (conversation,
  message, open); an open room is the reply route, otherwise the run's answer route.
- Context: `run` (workspace, project, workflow, run, uid, seq, url), `task` (from `input.cycle`, else signaller's
  open cycle run or one of its children), `work` (node, its name, what waits; `reserved` — the reservation naming the
  question; `disposition` — the policy behind a review; `cycle`).
- `assignment` (ensure_notification p1, `shared/assignment.ts`): why the person decides (basis `reserved`, `workflow`,
  `policy`, `delegation`, `person-only`, `manual`), evidence, what it blocks, and the name the work was asked for
  (`represented`, provenance only). `via {delegation, parent}`: a delegated child's request seen by its parent is the
  same request (same ID); a parent relays it and never opens a second one. `opened {at, seq}`: the index's stable
  opening.
- Signaller pauses, task owners, `time`/`free`/`cycle` next steps and history entries are no requests. A WFE wait
  signaller shows for a cycle is the WFE row itself.

## Answer

```json
{ "person": "iwaag", "at": "…", "complete": true,
  "items": [ { "id": "…", "kind": "review|question|decision", "source": "wfe-review|wfe-question|conversation|signaller",
               "text": "…", "addressee": "iwaag", "from": "…", "since": "…", "project": "…", "run": {…}, "task": {…},
               "work": {…}, "state": "…", "action": { "kind": "review-page|answer|task-page", "url": "…", "api": "…",
               "question": "q1", "choices": [], "room": {…}, "actions": [] } } ],
  "sources": { "runs": {"state": "ok|failed|unavailable", "at", "ageSeconds", "error", "items"}, "conversations": {…}, "signaller": {…}, "manual": {…} },
  "excluded": [ { "id": "…", "reason": "…" } ], "faults": [ { "id": "…", "kind": "routing", "reason": "…", "run": {…}, "correction": "…" } ],
  "index": { "cursor": 12, "collectedAt": "…", "open": 3, "closed": 9, "error": null } }
```

`complete` is true only when every source answered on this refresh; a failed source keeps its last rows and says
so. One snapshot is shared by every reader for `maxAge` seconds (default 10); concurrent readers join one refresh.

## Reader scopes and closure (ensure_notification p2)

Every row belongs to one reader scope (`personRequestIndex.ts` `sourceKeyOf`, exhaustive): `runs`, `conversations`,
`signaller`, `manual`, `manifests`, one per service provider (`service.<project>.<service>`, p3), and one per Catalog reader (`catalog.nodes`, `catalog.workflows`, `catalog.tags`,
`catalog.guidance`, `catalog.links`, `catalog.asks`). A row closes only when **its own** scope answered without it.
`sources` lists every scope: `ok`, `failed` (configured, not read: its last rows stay, served from the index also
after a restart), `unavailable`, or `unconfigured` (not set up here: nothing can wait in it; `complete` stays true).
`faults` kinds: `routing` (p1), `target` (a required item that cannot be decided as shown — stale, superseded — back
to its producer), `assignment` (a wait without its evidence, a reached reservation without a request).

`action.native {ref, revision, opening}` names what the action is bound to: a Catalog item and its revision, a
publisher proposal's version (`action.kind: scope-answer`, with `action.scope` the full binding), a manifest draft's hash and policy digest
(`manifest-page`), a long task's cycle and the history seq that opened its decision (`task-page`). The owner refuses
an action whose identity, revision or opening no longer matches; a page shows the replacement instead of acting.

## Required decisions on Catalog items (ensure_notification p2)

A Catalog item is optional: it stays on the Catalog page and waits for no one. The producer that establishes a need —
the person asked to decide it, or work they asked for depends on it — binds it:

```
agdev core person request require <ref> --why "<why the person, now>" --evidence "<their message or clause>"… \
  --receipt <unique> [--basis reserved|person-only|policy|delegation|workflow] [--block <what waits>]…
agdev core person request withdraw <ref> --evidence "<why no longer needed>"
```

`POST api/person/requests/required {ref, why, basis, evidence[], blocks[], by, receipt}` and
`POST api/person/requests/required/<ref> {op: withdraw, by, evidence, receipt}`. WFE reads the item afresh: a gone,
stale or informational item, or one without evidence, is refused; a reader that cannot be read refuses (503). One
open binding per item (a retry or another producer gets the existing one). The item keeps its own lifecycle: adopting,
declining, replacing or withdrawing it at its source closes the request (`settled at its source`). Refs:
`nodes/<reading>#<n>`, `workflows/<reading>#<n>`, `tags/<proposal>`, `guidance/<id>@v<n>`, `links/<suggestion>#<n>`,
`disclosure/<suggestion>#<n>`, `licence/<suggestion>`, `ask/<id>#<n>`. A changed public list is a fact and cannot be
required; a run question or review already owns its request.

**For a future integration:** produce a row only for a wait whose assignment says why the person is needed, give it a
native identity the owner validates, name its reader scope in `sourceKeyOf`, and close it only from that scope's
successful read. Never derive a request from a count, a button or a notice.

## Service providers (ensure_notification p3)

A managed service that owns work only the person can do exposes it by declaring a read path on its service in
`project.yaml` (validated: `service-requests`, needs `port`):

```yaml
services:
  guild:
    port: 8796
    requests: /api/person-requests
```

WFE finds it through the service directory (`desired.json`; a trial never provides) and reads it on every refresh as
its own scope `service.<project>.<service>`, in parallel with the others, bounded by 5 s and 256 KiB. Nothing else is
scanned and nothing is inferred from notices. The service answers from **its own durable records**, never from WFE's
aggregate (Guild consumes WFE questions: calling the aggregate would loop):

```json
{ "schema": "agdev.person-requests.v1", "complete": true, "at": "…",
  "requests": [ { "id": "<its native ID>", "opening": "<this opening>", "revision": "<the subject's revision>",
    "kind": "decision|question|review|action", "text": "<a safe summary: what to do>", "since": "…",
    "assignment": { "basis": "reserved|person-only|policy|delegation|workflow", "reason": "…", "evidence": ["…"] },
    "waits": "<what waits>", "affects": ["…"], "action": { "url": "<where the person acts>", "label": "…" },
    "alias": "question:<run uid>/<q>" } ] }
```

- **Only what needs the person.** An optional offer, an unassigned suggestion, a closed item or news stays in the
  service's own views and is not listed. Every item names why the person is needed (`basis`, `reason`, `evidence`).
  `routine` and `manual` are refused; `party` is always the person and the `decider` is the installation's person,
  whatever the provider says. The provider is recorded as `requester`.
- **IDs.** The row is `service:<project>/<service>/<id>@<opening>`: the namespace is the registered service, never
  the provider's choice. The same opening on every read is one request (a retry or a duplicate read opens nothing);
  a re-asked or replaced subject is a new opening, and the old one closes from the provider's next complete answer.
  `action.native {ref: id, revision, opening}` is what the provider's page must check before acting: a stale tab is
  refused there, and an unavailable provider settles nothing.
- **Aliases.** An item that is a specialized action of a WFE request (`alias`: Guild's approval of an intake run's
  question) never opens a second row: the WFE row gets `action.specialized {url, by, label, native}` beside its
  ordinary action. When that WFE request is not open, the item is `excluded` (the run settled it).
- **Failure.** An invalid item, `complete: false`, a non-2xx answer, a timeout, or a declared service that is not
  `running`/`behind` fails the scope: its last rows stay (from the index, also after a restart) and `complete` is
  false. A provider never closes another scope's rows. A scope with open rows whose service is **no longer
  declared** fails with a `provider` fault until it answers again or a maintainer retires it after settling its
  requests at their source:

  ```
  agdev core person request retire service.<project>.<service> --evidence "<where they were settled>" --by <who>
  ```

  (`POST api/person/requests/providers/<scope> {op: retire, by, evidence}`; refused, 409 `provider-declared`, while
  the service still declares it). A service that never declared `requests`, or went away with nothing open, has no
  scope at all: a feature that is not installed is neither a failure nor an all-clear.

The contract and its check: `shared/serviceRequests.ts`; the reader: `server/personRequests.ts` `readProviders`.

Providers on A (p3): agguild `guild` (accept or pass under the owner's instruction, report acknowledgements, and the
intake run's questions as aliases), curator `expo` (an expo opened with an explicit `consult`). **Not providers:**
the ourway agent chat and the tools that host it (audioanlys annotator): a question, pin or proposal there belongs to
the conversation the person is driving; nothing else waits on it, and it stays in the tool. When a run needs the
person's answer or labels through such a tool, the run asks through WFE (`agdev core run ask --to <person>` or a
human review) with the tool's page as the link; a tool that later holds an obligation that survives the session
declares `requests` and lists only that.

## Across installations (ensure_notification p4)

`api/person/requests`, its changes, lookup and every native consumer (Observer, Guild, the Catalog badge, providers)
stay **local**. The person's other installations are added only to a separate read for the receiving project and the
CLI: `GET api/person/requests/combined[?maxAge=<s>][&refresh=1]` (same origin only), `agdev core person requests
--combined`. It is the local view plus, per followed origin, that installation's open requests keyed
`origin:<instance>/<native id>`, and `origins {<instance>: {state, stale, lastOk, error, generation, cursor, health,
open, suppressed, inbox}}`. `complete` only when the local view and every followed origin are `ok`, fresh (read within
5 min) and complete at their source.

**Participation is explicit and matching**, in both `peers.json`, for the same person:

```json
// on the source (B), its entry for the receiver A
"personRequests": { "share": { "version": 1, "person": "iwaag" } }
// on the receiver (A), its entry for the source B
"personRequests": { "follow": { "version": 1, "person": "iwaag", "inbox": "http://b:8093/hangout/?view=requests" } }
```

Parentage, `accept`/`request`, `grant`/`manage`, an advertised capability, a directory entry or a shared display name
enroll nothing; nothing is forwarded transitively (a source exports only its own index, never imported rows).

- **Export** (source): `GET api/peers/person-requests?generation=<g>&after=<cursor>[&limit=][&snapshot=1]`, with the
  work credential the source issued to the receiver (docs/peers.md *Credentials*). Refused (403 `not-shared`) unless
  the holder is a configured peer with `share` for this installation's person. Answer `agdev.person-requests.export.v1`
  `{instance, to, person, generation, cursor, health {complete, failed[]}, reset, snapshot, changes[] | open[], more}`.
  A row is a safe summary: native ID, opening (the index's `opened.seq`), revision, kind, text, waits, scope,
  assignment (basis, reason, evidence references), the action's own page (absolute URL or none) and, for a run another
  installation asked for, its peer request (`r-…`). No room, API route, report body or private evidence.
- **Generation.** The index has a generation (`meta.generation`, also in `…/changes`); a rebuilt index has a new one, so
  a cursor that reuses old sequence numbers starts again from the open set.
- **Import** (receiver, `server/personRequestImports.ts`): every 30 s on its own timer (`WFE_NO_PERSON_IMPORT=1` off),
  in `<area>/.local/person-requests-imports.sqlite`. Per origin the generation, cursor and last successful read; a page
  and its progress commit together. A repeated page or an old change after a closure changes nothing; a closure applies
  to the opening it closed; a re-opened ID is a new opening that closes the old one. First participation, another
  generation, an unknown cursor, a gap and every 10 min a reconciliation read the open set: only that complete set
  closes rows by absence.
- **Faults per origin**: `unreachable`, `incompatible` (no export or another schema), `invalid` (another instance,
  receiver or person, a malformed row), `refused`, `revoked`, and `stale`. A failing origin keeps its last rows. A
  revoked or refused origin's rows are **suppressed** — not shown, not closed: they stay the source's work — and a
  `provider` fault names how many, for internal reconciliation. Following again reads the open set and restores them.
- **Acting.** An imported row's action is `link` to the source's own page, or the source's inbox focused on that
  request (`inbox?…&focus=<native id>&opening=<n>`; default `<endpoint origin>/hangout/?view=requests`). It has no
  `api`: a receiving page never submits a remote ID to its own write routes; the source's checks (authority,
  assignment, revision, opening, receipt) decide. Its decision closes the row at the source, and the receiver follows.
- **One decision.** A run of B that A asked for (peer request) shows on A as the view of A's delegation
  (`remote.relays {delegation, parent}`), never as a second request; a provider alias is joined at the source
  (Service providers). The same native ID on two installations is two requests.

## Who is asked (ensure_notification p1)

A wait for the person exists only after its producer established that the person is needed: they reserved it (a
consultation in their words, `agdev core run reserve`), only they can do or authorize it, or a binding instruction
says so (a review node frozen in a workflow they approved, an accepted cycle policy). Routine checks are the
worker's and its requester's: a one-off routine review is skipped unless reserved ([cycles.md](cycles.md)). Optional
proposals and news stay where they are. Silence, delivery or a view of a row never decides anything.

## Index and changes (ensure_notification p1)

The view is merged into WFE's private, rebuildable index `<area>/.local/person-requests.sqlite`
(`server/personRequestIndex.ts`) on every refresh, and the service refreshes it every 30 s by itself
(`startCollectors`, off with `WFE_NO_PERSON_COLLECT=1`), so work created while no page is open is collected.

- A new ID is `opened` (with the opening kept: `opened {at, seq}`), a changed row `updated`, and an open ID that a
  source **answering on this refresh** no longer lists is `closed` with that as evidence (or the `excluded` reason).
  A source that failed closes nothing; its last rows stay. The record of the owner stays authoritative.
- `GET api/person/requests/changes?after=<cursor>[&limit=200]` → `{cursor, changes: [{seq, id, change, at, row,
  closed}], reset, open, collectedAt}`. A cursor the index does not know (rebuilt) answers `reset: true` with the
  current open set to start from. The view itself carries `index {cursor, collectedAt, open, closed, error}`.
- Consumers own delivery: how a person is reached (a page, a badge, mail …) is the managed project's. A fetch is not
  a read, and a read is not an answer.

## Recovery and operations (ensure_notification p3)

| Situation | Request | Closes |
| --- | --- | --- |
| A run handed to the person (`run.handoff`) | `handoff:<run uid>@<seq>` (scope `runs`); Observer's owner alert carries the marker `obs handoff <uid> <seq>`. A recovery incident closed `handed-off` does not settle it | the hold is lifted (`agdev core run recover` / `resume`) |
| An agent's login lost on a worker (an `auth` end or the worker's failing check) | **one** `login:<worker>/<agent>@<since>` per episode (scope `workers`, `kind: handoff`), the same identity as Observer's `obs login <node> <since>`. The runs WFE handed off for it are listed in `work.affects` with their hand-off IDs as evidence, and their own rows are `excluded` (part of the login). A run handed off by anyone else, or one WFE already continued once after a login came back, keeps its own row: it needs its own operation | the worker's login check passes (exec health ok): confirmed recovery. A later loss is a new episode, a new ID |
| An agreed recovery rule reaches its review, or is switched off | Observer registers `manual:rule-<agreement>-review|off-<threshold>` (receipt `observer:rule-<what>:<agreement>:<threshold>`) through its outbox and `agdev core person request add`; the alert to the owners stays separate | the person (or the discussion's agent) closes it with the outcome |
| Gitea backup: destructive work frozen; a new recovery bootstrap without recorded custody | provider `agdev/gitea-backup`: `service:agdev/gitea-backup/freeze@<at>`, `…/bootstrap-custody@<digest>` | `unfreeze --reason`; `bootstrap-custody <digest>` |

Technical alerts (Observer's owner notices, the watchdog, the backup monitor, executor-down) keep their own route,
independent of WFE: they are not requests and are never copied into the inbox. A retry, a diagnosis or a repair an agent
is authorized for stays with that agent; elapsed time, a reminder, an alert or a provider's receipt never authorizes a
resume, a release or a deletion.

## Requests registered by hand

For real work for the person that no source records (a key to keep, a retention decision, a manual repair only the
owner can do) — instead of only naming it in a report:

```
agdev core person request add --text "<what the person must do>" --why "<why only they can>" \
    --receipt <one obligation at one opening> --by <who registers> [--needs …] [--project p] [--url <where to act>] \
    [--block <what waits>]… [--evidence <ref>]… [--origin <the report or record it was found in>] [--done-when <what shows it done>]
agdev core person request close manual:<id> --outcome done|withdrawn --evidence "<what shows it>" --by <who>
agdev core person requests        # the list, with faults
```

HTTP: `POST api/person/requests/manual` `{text, why, receipt, by, …}` (the same receipt returns the first record,
201/200), `POST api/person/requests/manual/<id>` `{op: close, outcome, evidence, by, receipt}` (a closed request
refuses another close, 409 `request-closed`; the same receipt returns the first outcome). The record owns its
lifecycle; it never stands for another source's approval. A report names the request ID instead of a "for the
owner" section.

**In reports** (p3): a report references the native request first (a run question, a review, a provider's row) and
registers by hand only real work no record carries. Each obligation is one line `Person: <request ID>` (`Person:
pending <receipt>` while queued); a later report repeats the ID. `agdev core person request check <file>` looks each
declared ID and receipt up (`GET api/person/requests/lookup?ids=…&receipts=…`) and flags a declaration without one, an
unknown ID or an unregistered receipt, for internal reconciliation. Nothing is registered or closed from a report's
words.

**While WFE does not answer** (p3): on the coordinator's host, `add` and `close` with a `--receipt` are queued in
`<area>/.local/person-requests-journal/` and applied in order, once by their receipts, on WFE's next refresh (also right
after it starts): a request added and closed during the outage never shows as open. A receipt names one obligation at
one opening: the same receipt for other text is refused (409 `receipt-conflict`), in the journal kept under `refused/`
with the reason. Observer's registrations are owed in its own outbox until the command takes them.

## Registrations from a worker (ensure_notification p4)

On a remote worker, `agdev core person request add|close --receipt …` is forwarded like every command. When the
coordinator **cannot be reached**, the worker keeps the operation in `<worker area>/.local/person-requests-outbox/`
(worker, coordinator, run, attempt, original actor, time, order; it survives restarts) and prints `Person: pending
<receipt>`. Only these two operations are kept; nothing else is queued, approved or granted. The next command on that
worker (the executor's protocol runs often) delivers what is kept, oldest first, through the worker's own route `POST
api/workers/<id>/person-requests` (its token): the coordinator checks the worker, that the attempt is that worker's
and the entry was kept while it was open (an ended attempt registers and closes nothing for the person), and the
receipt (a lost answer returns the first record: `settled`; another obligation under the same receipt: refused). All
entries of one delivery are applied before the view is refreshed. Outcomes: `pending`, `registered`, `settled`,
`refused` — refusals stay in the worker's `refused/` and in the coordinator's journal `refused/` with the original
entry, for maintenance; a temporary failure keeps everything for the next delivery. `agdev core worker` on the worker
shows the outbox. A worker on a release before p4 has no outbox: a failed forward there is lost (a coverage gap).

## Audit (ensure_notification p4)

`server/personRequestAudit.ts`, every 10 min in the service (`WFE_NO_PERSON_AUDIT=1` off), and on demand `agdev core
person request audit [--now]` (`GET api/person/requests/audit[?run=1]`). It reads the run outcomes recorded since its
last pass and Omni's episode reports in the installation's source checkout (`<root>/source/devdocs/episodes/*/p*/
report*.md`, uncommitted ones included; coverage says when there is no checkout), each file again only when its hash
changed, and checks every `Person:` declaration (shared parser `shared/personDeclarations.ts`, also used by
`person request check`) against the index, the followed origins and the journals:

| Finding | Meaning |
| --- | --- |
| `no-id` | work for the person declared without a request ID |
| `unknown-id` | an ID neither the index nor a followed origin knows (re-checked for 10 min first: collection may catch up) |
| `unregistered-receipt` | `Person: pending <r>` with no registration and nothing queued here (re-checked first; a worker may still hold it) |
| `queued-receipt` | still queued in the host journal (a finding once it stays queued past the re-check window: stranded) |
| `refused-receipt`, `refused-entry` | refused in the host journal or from a worker's delivery (original entry kept) |
| `prose` | a heading for the owner without any declaration, in a report written after the first pass (a hint only) |
| `origin` | a followed installation that cannot be read or is stale |

A finding clears when the record appears (a later valid registration, never a second request). Findings are the
maintainers' and the responsible agents' — they never enter the person's list — and nothing is registered, approved or
closed from them. Limit: undeclared work that no source records cannot be seen; the view's own faults (a reached
reservation without a request, a review addressed to an agent) are the other half.

## Checklist for a producer (ensure_notification p4)

Before anything waits for the person:

1. Decide within your mandate, or ask the agent or supervisor that asked you. A retry, a repair, a check, a choice
   inside the request is yours. *Agents' case:* a flaky test or a missing tool the run may restore — fix it, report it,
   no request.
2. The person only when they reserved it, only they can do or authorize it, or a binding instruction says so; keep the
   evidence. *Justified consultation:* the owner wrote "show me both layouts before you pick" — ask at that point
   (`agdev core run ask --to <person>` or a review), even if you could decide.
3. Use the native record: a run question or review; a service declares `requests`; a Catalog item is `require`d;
   only real work no record carries is `person request add --receipt` (on a worker it is kept when the coordinator is
   unreachable).
4. One request per obligation and opening; a replacement is a new opening; close it at its source.
5. In the report: `Person: <request ID>` (or `Person: pending <receipt>`); another installation's request as
   `origin:<instance>/<id>`. The audit checks it.
6. Delivery is the receiving project's (here aghangout's 対応待ち); the core names no destination.

## Acting

| Kind | Operation (the owner's) |
| --- | --- |
| review | WFE's review page for the round (`action.url`); start / retry `POST <action.api>/start` with a receipt; approval or requested changes there. Listing starts nothing |
| question | an open room: the room's reply naming `action.room.message` (the submit token as idempotency); else `POST <action.api>` `{op: question.answer, question, text, from: <person>, by: <person>, ifOpen: true, receipt}` — `ifOpen` refuses (`question-answered`) when an answer was recorded meanwhile; the same receipt is a retransmission. A hand-back question offers `action.choices` (`there` / `here`). The answer queues the run's continuation as any answer does |
| decision | signaller's task page (`action.url`, `/recurring/<task>`): Start next cycle, End, or (paused) Resume; signaller validates each |
| handoff | the run page (`action.url`): what `text` asks, then the run is resumed by its owner (`agdev core run resume`) |
| manual | `action.kind: manual-close` (p3): the link (`action.url`) when there is one, and always the checked close `POST <action.api> {op: close, outcome: done|withdrawn, evidence, by, receipt}`; `action.label` is the completion condition. Done needs the evidence that shows it (no secret); withdrawn needs the reason. A manual request is for work the person can attest; a decision whose answer someone needs is a run question or review, answered there, never a manual Done |
| catalog | the Catalog page at that item (`action.url`, `#/catalog?item=<ref>`); the answer names the suggestion, reading or proposal shown |
| question with `action.kind: scope-answer` | one structured decision on `action.scope` (the Catalog page, `POST api/catalog/publication/answer`, the run page, or `agdev core run answer … --scope`): `approve-all`, `decline-all` or `select`, naming the binding's version, digest and event; words are refused (409 `scope-answer-required`), a stale binding `stale-proposal`, a second decision `scope-answered`. The decider is the person; a linked question's decision is relayed unchanged by its agent (`delegate answer --scope-from`) |
| acceptance | the manifest page (`action.url`): Accept sends the revision, hash and policy digest shown |
| action / decision / question / review from a service (`source: service`) | the service's page (`action.url`, `action.kind: service-page`); it checks `action.native` (the opening and revision shown) and refuses a replaced one |
| decision (p2) | as above; the task page sends `opening` (the seq shown) with Start / End, and a stale page is refused (409 `stale-decision`) |
