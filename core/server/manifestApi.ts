// HTTP for manifests (big_long_task p4, docs/manifests.md): api/manifests[/<id>[/…]].
// Nothing here starts a run: looking up, creating, editing, accepting and
// importing a manifest only write its record and the catalog.
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CatalogContext } from './catalog.ts'
import { RequestError } from './workspace.ts'
import * as mx from './manifests.ts'

export async function sendVersion(res: ServerResponse, method: string, url: URL, ctx: CatalogContext, id: string, n: number) {
  if (!Number.isInteger(n) || n <= 0) throw new RequestError(404, 'not found')
  const { version, text } = await mx.acceptedText(ctx, id, n)
  if (url.searchParams.get('format') === 'json') {
    const body = JSON.stringify({ manifest: id, ...version, ref: `${id}@v${version.version}`, text })
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(body)
    return
  }
  const buf = Buffer.from(text, 'utf8')
  res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'content-length': buf.length, 'x-manifest-sha256': version.sha256, 'x-manifest-version': String(version.version), 'x-manifest-commit': version.catalog.commit, 'x-content-type-options': 'nosniff', 'content-disposition': `inline; filename="manifest-${id}-v${version.version}.md"`, 'cache-control': 'public, max-age=31536000, immutable' })
  res.end(method === 'HEAD' ? undefined : buf)
}

export interface ManifestApiContext {
  ctx: CatalogContext
  viewBase: string | null
  person: string | null
  conversationExists: (id: string) => boolean
  send: (res: ServerResponse, status: number, body: unknown) => void
  body: (req: IncomingMessage) => Promise<unknown>
}

export async function handle(req: IncomingMessage, res: ServerResponse, url: URL, parts: string[], c: ManifestApiContext): Promise<void> {
  const method = req.method ?? 'GET'
  const [, , id, sub, n] = parts // api, manifests, <id>, <sub>, <n>
  const area = c.ctx.area
  const web = async () => { const cat = await import('./catalog.ts'); const s = await cat.loadCatalogSetting(area); return s && c.ctx.gitea ? (commit: string, path: string) => `${c.ctx.gitea!.webUrl(s.repository.owner, s.repository.name)}/src/commit/${commit}/${path}` : undefined }
  const view = async (r: mx.ManifestRecord) => mx.manifestView(r, c.viewBase, await web())
  if (method === 'GET' || method === 'HEAD') {
    if (!id) {
      const conv = url.searchParams.get('conversation') || undefined
      const list = await mx.listManifests(area, conv ? { conversation: conv } : {})
      return c.send(res, 200, { manifests: list.map(r => mx.manifestSummary(r, c.viewBase)), ...(conv ? { conversation: conv, alias: (await mx.readAliases(area)).conversations[conv] ?? null } : {}) })
    }
    // ?resolve: what an address names — a manifest, a version, or a room's list (names from before p4).
    if (id === 'resolve') {
      const name = url.searchParams.get('name') ?? ''
      const v = url.searchParams.get('v')
      mx.checkId(name, 'a manifest or conversation id')
      if (await mx.readManifest(area, name)) return c.send(res, 200, { manifest: name, ...(v ? { version: Number(v) } : {}) })
      const al = await mx.aliasOf(area, name, v ? Number(v) : undefined)
      if (al) return c.send(res, 200, al)
      const linked = await mx.listManifests(area, { conversation: name })
      if (linked.length) return c.send(res, 200, linked.length === 1 && !v ? { manifest: linked[0]!.id } : { conversation: name, manifests: linked.map(r => r.id) })
      throw new RequestError(404, `there is no manifest ${name}`, { code: 'no-manifest' })
    }
    if (sub === 'versions' && n && !parts[5]) return sendVersion(res, method, url, c.ctx, id, Number(n.replace(/^v/, '')))
    if (!sub) {
      let r = await mx.readManifest(area, id)
      if (!r) throw new RequestError(404, `there is no manifest ${id}`, { code: 'no-manifest' })
      if (r.pending) r = await mx.reconcile(c.ctx, id).catch(() => r!)
      return c.send(res, 200, { manifest: await view(r!) })
    }
    throw new RequestError(404, 'not found')
  }
  if (method !== 'POST') throw new RequestError(405, 'GET or POST')
  const input = await c.body(req) as Record<string, unknown>
  const s = (k: string) => typeof input[k] === 'string' && (input[k] as string).trim() ? (input[k] as string).trim() : undefined
  const by = s('author') ?? c.person
  if (!by) throw new RequestError(400, 'author is required: the person or agent making this change')
  const room = (conv: string | undefined) => { if (conv && !c.conversationExists(conv)) throw new RequestError(404, `there is no conversation ${conv}`); return conv }
  if (!id) {
    const conv = room(s('conversation'))
    const wish: mx.ManifestWish | undefined = Number.isInteger(input.wish) ? { conversation: conv, message: input.wish as number } : s('braindump') ? { braindump: s('braindump'), ...(s('commit') ? { commit: s('commit') } : {}) } : undefined
    const r = await mx.createManifest(area, { ...(s('id') ? { id: s('id') } : {}), title: input.title, by, ...(input.text !== undefined ? { text: input.text } : {}), ...(conv ? { conversation: conv } : {}), ...(wish ? { wish } : {}) })
    return c.send(res, r.created ? 201 : 200, { created: r.created, manifest: await view(r.record) })
  }
  if (sub === 'link') return c.send(res, 200, { manifest: await view(await mx.linkManifest(area, id, room(s('conversation')) ?? '', by)) })
  if (sub === 'title') return c.send(res, 200, { manifest: await view(await mx.renameManifest(area, id, input.title, by)) })
  if (sub === 'draft') return c.send(res, 200, { manifest: await view(await mx.saveDraft(area, id, { text: input.text, base: input.base, by, ...(s('note') ? { note: s('note') } : {}), ...(s('clause') ? { clause: s('clause') } : {}), ...(s('resolves') ? { resolves: s('resolves') } : {}) })) })
  if (sub === 'propose') {
    const note = s('note')
    if (!note) throw new RequestError(400, 'note is required: what the revision changes')
    const r = await mx.proposeDraft(area, id, { text: input.text, base: input.base, by, note })
    return c.send(res, 200, { applied: r.applied, proposal: r.proposal ?? null, manifest: await view(r.record) })
  }
  if (sub === 'dismiss') return c.send(res, 200, { manifest: await view(await mx.dismissProposal(area, id, s('proposal') ?? '', by)) })
  // situation_aware_workflow p1: the draft's review policy, and binding one to an accepted version by its clause.
  if (sub === 'policy') return c.send(res, 200, { manifest: await view(await mx.setDraftPolicy(area, id, { policy: input.policy, by })) })
  if (sub === 'versions' && n && parts[5] === 'policy') {
    const r = await mx.bindPolicy(c.ctx, id, Number(n.replace(/^v/, '')), { policy: input.policy, by })
    return c.send(res, r.duplicate ? 200 : 201, { duplicate: r.duplicate, version: { ...r.version, ref: `${id}@v${r.version.version}` }, manifest: await view(r.record) })
  }
  // ensure_notification p2: asking the person to accept this exact draft (docs/manifests.md *Asking for acceptance*).
  if (sub === 'acceptance') {
    if (input.op === 'withdraw') return c.send(res, 200, { manifest: await view(await mx.withdrawAcceptance(area, id, s('request') ?? '', by, s('why') ?? 'no longer needed')) })
    const ev = Array.isArray(input.evidence) ? input.evidence.filter((x): x is string => typeof x === 'string') : []
    const bl = Array.isArray(input.blocks) ? input.blocks.filter((x): x is string => typeof x === 'string') : undefined
    const r = await mx.requestAcceptance(area, id, { revision: input.revision, sha256: input.sha256, policySha256: input.policySha256 ?? null, why: s('why') ?? '', evidence: ev, ...(bl ? { blocks: bl } : {}), by, receipt: s('receipt') ?? '' })
    return c.send(res, r.duplicate ? 200 : 201, { duplicate: r.duplicate, request: r.request, manifest: await view(r.record) })
  }
  if (sub === 'accept') {
    const r = await mx.acceptManifest(c.ctx, id, { base: input.base, sha256: input.sha256, policySha256: input.policySha256, by })
    return c.send(res, r.duplicate ? 200 : 201, { duplicate: r.duplicate, version: { ...r.version, ref: `${id}@v${r.version.version}` }, manifest: await view(r.record) })
  }
  throw new RequestError(404, 'not found')
}
