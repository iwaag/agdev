# The browser contract

What a browser client of WFE (the workflow editor page, the embeddable graph, a project's own page)
may rely on besides the HTTP API, and how a client in another repository takes it
(purify_agdev p1).

## What it is

`shared/client.ts` is the entry point. It names the modules a browser client uses, each as a
namespace (`model`, `compile`, `validate`, `canonical`, `layout`, `sharedWorkflow`, `run`, …, and
`view_<module>` for the response types of `server/<module>.ts`). Everything it reaches is in
`shared/`, imports no server module and no Node module, and needs no package but `yaml`:

- **Response types of the HTTP API.** `shared/api.ts`, the domain modules, and `shared/views/`:
  the types a page reads that were declared in a server module are declared in
  `shared/views/<module>.ts`, and the server module re-exports them. A server function a page
  reads has an explicit return type, so the service's own type check holds it to the contract.
- **The workflow model and the pure functions for a local preview.** The editor compiles,
  validates, canonicalizes, expands shared workflows and arranges in the browser so a change can be
  seen before it is saved. These are previews: the service validates every write again and is the
  only authority on what a workflow means. A client never reimplements them; it uses the copy of the
  core it was built against.

Display (labels, layout of a card, wording of a page) is the client's own and stays out of
`shared/`.

## Taking it into another repository

`node scripts/client-surface.ts list` prints the modules and fails when one is not browser-safe.
`node scripts/client-surface.ts export <dir>` writes them to `<dir>/shared/…` (the same relative
paths, so a client's `../shared/model.ts` imports are unchanged) and `<dir>/CONTRACT.json`:

```json
{ "schema": "ag.wfe-client-contract.v1",
  "source": { "repository": "…/agdev.git", "commit": "<core commit>", "dirty": false, "path": "workflow_editor/shared", "entry": "client.ts" },
  "packages": [], "files": { "model.ts": "<sha256>", … } }
```

Export from a committed core revision (`dirty: false`); a client records that revision and
regenerates from a newer one when it needs a newer contract. `node scripts/client-surface.ts
compare <dir>` exits 1 when a vendored copy differs from the checkout's surface. A semantic change
(a new field, a new rule) is made here first, by the core; the client takes it with its next
regeneration.

The editor (`pj-agdevgui`, project `agdevgui`) vendors the surface this way: its `editor/shared/`
is generated, never edited.
