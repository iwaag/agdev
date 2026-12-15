# Manifests (big_long_task p3, p4)

A **manifest** is one short English file, `manifest.md`, that a person and ponderer
write together before a long task starts: the outcome wanted, the decisions a worker
or ponderer may make on the spot, and the decisions or operations reserved for the
person. Once the person accepts it, the accepted version is a commit of the cluster's
catalog that a run can be given, and every delegation of that run carries it on, so
the workers at the end of the chain read the same bytes. The sequence of work is not
in it: that stays in the long task's plan revisions (pj-ponderer `long-task`).

Since p4 every manifest has **its own identity**. A conversation may hold any number of
manifests, and one manifest may be opened in several conversations. Nothing is
addressed as "the room's manifest".

Code: `server/manifests.ts` (records, drafting, proposals, acceptance, resolution,
the catalog list), `server/manifestApi.ts` (HTTP), `cli/conversation.ts` (`wfe
manifest`), `server/runs.ts` (`input.manifest`), `server/delegate.ts` and
`server/handBack.ts` (carrying it on), `server/exec.ts` (`manifestBrief`, the room's
lines). The page is aghangout's (`?manifest=<id>`, `?manifests=<conversation>`).

## Where each part lives

| Record | Where | Identified by |
| --- | --- | --- |
| The wish | the person's message (`wish.conversation`, `wish.message`), or a catalog braindump (`wish.braindump`, `wish.commit`) | as recorded |
| The accepted text | the catalog: `manifests/<id>/manifest.md`, the exact bytes accepted | `<id>@v<N>` → the commit with trailer `Manifest-Version: <id>@v<N>`, checked against the version's sha256 |
| Who accepted it, when, from what | the catalog: `manifests/<id>/manifest.yaml` (`ag.manifest.v1`) in the same commit; the commit's Git author is the person | never mixed into the text |
| Draft, edits, proposals, rooms | WFE: `<area>/.local/manifests/<id>.json` (`ag.manifest-draft.v2`), written under the file's lock | id + draft revision |
| A recurring task and its cycles | outside the catalog (signaller, big_long_task p5) | the task's own id |
| Plans, work products, live events | ponderer's long-task runs, the producing projects' runs, signaller, WFE | their run, action and receipt ids |

**Id**: `^[a-z0-9][a-z0-9-]{0,47}$`, chosen at creation (given; or from the title's
ASCII words; or `m-<yyyymmdd>-<hex>`) and never changed. **Title**: display only; it may
be renamed (`titles` keeps the former ones) and nothing resolves through it.

## The draft record

| Field | |
| --- | --- |
| `id`, `title` | identity and display name |
| `wish` | where the wish was said |
| `rooms` | the conversations it is open in (`link` adds one) |
| `state` | `drafting`, or `accepted` (the draft's text is the latest accepted version) |
| `draft` | `revision`, `text`, who changed it last and when |
| `edits` | every revision: who, when, its SHA-256, the note, the clause inserted, the proposal applied |
| `proposals` | an agent's revision made on an older draft: `pending`, `applied` or `dismissed` |
| `versions` | accepted versions: `version`, `sha256`, `bytes`, who, when, the draft revision, `catalog: {commit, path}`; `legacy` names a pre-p4 version it continues |
| `pending` | the receipt of an acceptance being committed (below) |
| `imported` | copied from an earlier record (the p4 migration) |

## Drafting

- **New** (`agdev core manifest new --title <t> [--conversation <c>] [--wish <msg>] --file <draft>`,
  `POST api/manifests`, the page's 新しいマニフェスト): its own record, linked to the room.
- **Open in another room** (`agdev core manifest link <id> --conversation <c>`, the page's
  既存のマニフェストを開く): a link only.
- **The person's edit** (the page): saved on the revision it was made on; when the draft
  of that manifest moved meanwhile the answer is 409 `draft-moved` (with `manifest`,
  the current text and the base's text); the page merges or shows the conflict.
- **An agent's revision** (`agdev core manifest propose <id> --base <r> --file <f> --note <n>`):
  applied when `<r>` is still that manifest's current revision; otherwise kept as a
  proposal on that manifest.
- **Accepting** is the person's (the page): exactly the revision and bytes on screen.

## Acceptance

`POST api/manifests/<id>/accept {base, sha256}`, under the record's lock:

1. A receipt left by an earlier acceptance is settled first (below).
2. `base` must be the current revision (else 409 `draft-moved`), `sha256` the draft's.
   The latest version's text again answers with that version (`duplicate`).
3. The receipt `pending {op, version, revision, sha256, at, by}` is written.
4. One catalog commit (the catalog writer: fresh clone, catalog lock, push, one retry on a
   lost race) of `manifest.md` and `manifest.yaml`, authored by the person, with
   `Manifest-Version: <id>@v<N>` and `Manifest-Operation: <op>`.
5. The commit is recorded in `versions` and the receipt cleared.

If the commit fails, the catalog is searched for the operation before giving up; not
found, the receipt is dropped and the draft is as it was. A receipt left by a lost
answer (the service stopped between 4 and 5) is settled on the next read or acceptance:
the commit carrying the operation is found, its bytes are checked against the receipt's
hash, and the version is recorded; without one the receipt is dropped. A child of a
cluster (its `catalog.json` names `cluster`) accepts nothing: 409 `cluster-catalog`
names the parent.

## Asking for acceptance (ensure_notification p2)

Drafting asks the person nothing: an edited draft, a pending agent proposal or a pending commit receipt is no request.
When the person asked to be asked, or work they asked for cannot start without an accepted version, the producer
(ponderer, the person's agent) asks once for the exact draft:
`agdev core manifest request-acceptance <id> --revision <r> --why … --evidence … --receipt …`
(`POST api/manifests/<id>/acceptance {revision, sha256, policySha256 | null, why, evidence[], blocks[], receipt}`;
`{op: withdraw, request}` takes it back). It is refused unless revision, text hash and policy digest (or its absence)
are the draft's now. It appears in the person's requests (`acceptance:<id>@r<rev>#<request>`) and on the page. A later
edit or a policy change supersedes it (a `target` fault for the producer, who asks again or withdraws); accepting that
text settles it. Accepting starts nothing, and Accept refuses a policy the page showed that the draft no longer has.

## HTTP

| Route | |
| --- | --- |
| `GET api/manifests[?conversation=<c>]` | summaries: id, title, state, rooms, wish, draft, accepted ref, page |
| `GET api/manifests/resolve?name=<x>[&v=<n>]` | what an address names: `{manifest, version?}` or `{conversation, manifests}` (names from before p4 included) |
| `POST api/manifests` `{title, id?, conversation?, wish?, braindump?, text?}` | 201 a new manifest; the same `id` again: 200 the existing one |
| `GET api/manifests/<id>` | the full view (draft, edits, proposals, versions with commit and Gitea link) |
| `POST …/<id>/draft` `{text, base, note?, clause?, resolves?}` | the person's edit |
| `POST …/<id>/propose` `{text, base, note, author}` | an agent's revision: `{applied, proposal}` |
| `POST …/<id>/dismiss` `{proposal}` | a proposal not taken |
| `POST …/<id>/link` `{conversation}`, `…/title` `{title}` | open in another room; rename |
| `POST …/<id>/accept` `{base, sha256}` | `{version, duplicate}` |
| `GET`/`HEAD …/<id>/versions/<n>` | the accepted bytes from the catalog commit (`text/markdown`, `x-manifest-sha256`, `x-manifest-commit`); `?format=json` with its record |
| `GET api/conversations/<c>/manifests` | the manifests linked to the room |
| `GET api/conversations/<c>/manifest/versions/<n>` | a pre-p4 accepted link: the bytes of the version it became |

Pages: `<origin>/hangout/?manifest=<id>` (the editor beside a room; `&conv=<c>` picks
the room when it is in several), `…&v=<n>` (a version as accepted),
`?manifests=<conversation>` (the room's list).

## Giving it to a run

- `agdev core request <workflow> … --manifest <id>@v<N>` (`<id>` alone: the latest accepted
  version), `manifest` in `POST api/workspaces/<ws>/runs`, or the request form's
  *Manifest* choice. The run's `input.manifest` names `manifest`, `version`, `sha256`,
  `bytes`, who accepted it, `catalog {commit, path}`, `file` (`manifest.md` in the run
  folder: the run's snapshot) and `purpose`. The request is resolved once, at creation.
- **Delegation and hand-back** (direct delivery): the child is given the same version, its
  bytes read again from the same catalog commit and checked against the parent's hash;
  `via` names the parent run. A retried or resumed attempt reads the run's own input
  and snapshot.
- A reference written before p4 (`conversation` instead of `manifest`) is carried as the
  version it became (`aliases.json`), checked against the same hash.
- **Not carried**: a delegation to another installation (peer link). A worker there gets
  the request only. An execution node reads the run folder's copy.
- **The brief** (`manifestBrief`) names the file, `<id>@v<N>`, the catalog commit, hash,
  who accepted it, from whom it came, its purpose, and that the request's explicit
  words for the piece come first. A conversation's run is also told every manifest of
  its room by id and state, and to ask which one is meant when that is unclear.

## Review policy (situation_aware_workflow p1)

What review the person agreed to for an **ordinary cycle**, kept with the version
(`versions[].reviewPolicy`, also in the catalog's `manifest.yaml` for a version accepted with one):
`ordinaryCycle` (`delegated` | `required`), `clause` (the manifest's own words), `points[]`
(`{id, kind: milestone|reserved, clause, needs}`), `basis`, who and when. Every clause must be found
in the text (whitespace and list markers aside), else 409 `policy-clause`.

- **With the draft**: `POST …/<id>/policy {policy}` (`null` removes it) by an agent or the person;
  the page shows it beside the text. Acceptance then carries `policySha256` (the digest shown) and
  the version is accepted with that policy (`basis: accepted`); without the digest the answer is
  409 `policy-unseen`. A draft without a policy gives a version without one.
- **Bound to an accepted version** (an agreement accepted before policies existed): `POST
  …/<id>/versions/<n>/policy {policy}`, `agdev core manifest policy <id>@v<N> --file <json>`. Refused
  unless every clause is in the accepted bytes; a version that has a policy keeps it (409
  `policy-bound`: a changed or unclear agreement is a new version through drafting and acceptance).
- A version without one is **unspecified**. How a run is given it: [cycles.md](cycles.md).

## Names from before p4

Until p4 a manifest was one record per conversation (`ag.conversation-manifest.v1`,
`<conversation>@v<N>`). The migration (big_long_task p4 step 4) gave each agreement its
own id, committed each accepted version to the catalog with its original person, time
and draft revision, and wrote `<area>/.local/manifests/aliases.json`:
`conversations[<c>] = {manifests, versions: {<n>: <id>@v<m>}, record}`. Through it an
accepted link, a ref string or a run input from before keeps resolving to the same
bytes, and a room-only link with several manifests opens the room's list. The original
records are kept under `<area>/.local/manifests/legacy/`.

## Not here

Acceptance is not a launch: ponderer requests a long task when the person asks.
Nothing enforces the manifest's content; it is an agreement given to the agents that
decide. Recurring tasks and their cycles are big_long_task p5.
