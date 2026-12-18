// The Catalog's items one by one, each reader with its own status (ensure_notification p2; contract in
// shared/catalogItems.ts, docs/person-requests.md *Catalog*).
//
// Shared by the person's requests (server/personRequests.ts) and `GET api/catalog/waiting`. It reads the native
// records directly — never the whole Catalog view — and a reader that fails says so instead of reading as empty.
// It decides nothing: an item is optional until a producer binds it as required.
import { catalogSnapshot, loadCatalogSetting, publicationBrief, tagProposals, type CatalogContext } from './catalog.ts'
import { CATALOG_READERS, type CatalogItem, type CatalogItemsView, type CatalogReader, type CatalogReaderStatus } from '../shared/catalogItems.ts'

const CACHE_MS = 15_000
let cached: { at: number; view: CatalogItemsView } | null = null
let inflight: Promise<CatalogItemsView> | null = null

export async function catalogItems(ctx: CatalogContext, o: { maxAgeMs?: number } = {}): Promise<CatalogItemsView> {
  const maxAge = o.maxAgeMs ?? CACHE_MS
  if (cached && Date.now() - cached.at <= maxAge) return cached.view
  inflight ??= read(ctx).then(v => { cached = { at: Date.now(), view: v }; return v }).finally(() => { inflight = null })
  return inflight
}

async function read(ctx: CatalogContext): Promise<CatalogItemsView> {
  const at = new Date().toISOString()
  const readers = Object.fromEntries(CATALOG_READERS.map(r => [r, { state: 'unconfigured', error: 'not read', items: 0 } as CatalogReaderStatus])) as Record<CatalogReader, CatalogReaderStatus>
  if (!await loadCatalogSetting(ctx.area)) {
    for (const r of CATALOG_READERS) readers[r].error = 'no catalog is attached'
    return { at, head: null, items: [], readers }
  }
  let snap: Awaited<ReturnType<typeof catalogSnapshot>>
  try { snap = await catalogSnapshot(ctx) } catch (e) {
    for (const r of CATALOG_READERS) readers[r] = { state: 'failed', error: `the catalog cannot be read: ${(e as Error).message}`, items: 0 }
    return { at, head: null, items: [], readers }
  }
  const current = new Map(snap.braindumps.map(b => [b.id, b.updated?.commit ?? null]))
  const items: CatalogItem[] = []
  const run = async (r: CatalogReader, f: () => Promise<CatalogItem[]>) => {
    try { const xs = await f(); items.push(...xs); readers[r] = { state: 'ok', error: null, items: xs.length } } catch (e) { readers[r] = { state: 'failed', error: (e as Error).message, items: 0 } }
  }
  await Promise.all([
    run('nodes', async () => (await (await import('./nodeProposals.ts')).openNodeItems(ctx.area, current)).map(x => ({
      ref: `nodes/${x.reading}#${x.n}`, reader: 'nodes', kind: 'node', title: `Workflow node proposal ${x.n} (${x.action} ${x.target}) from ${x.braindump}`, braindump: x.braindump, revision: x.revision, stale: x.stale, by: x.by, at: x.at,
    }))),
    run('workflows', async () => (await (await import('./workflowProposals.ts')).openWorkflowItems(ctx.area, current)).map(x => ({
      ref: `workflows/${x.reading}#${x.n}`, reader: 'workflows', kind: 'workflow', title: `Shared workflow proposal ${x.n} (${x.action} ${x.target}) from ${x.braindump}`, braindump: x.braindump, revision: x.revision, stale: x.stale, by: x.by, at: x.at,
    }))),
    run('tags', async () => (await tagProposals(ctx, { snap })).filter(p => p.state === 'open').map(p => ({
      ref: `tags/${p.id}`, reader: 'tags', kind: 'tag', title: `Tag changes for ${p.braindump}: ${p.changes.map(c => `${c.op === 'add' ? '+' : '−'}${c.tag}`).join(' ')}`, braindump: p.braindump, revision: p.base.head, stale: p.stale ? (p.staleReason ?? 'the braindump changed') : null, by: p.by, at: p.at,
    }))),
    run('guidance', async () => {
      const g = await (await import('./guidance.ts')).loadGuidance(ctx.area)
      if (g.problem) throw new Error(g.problem)
      return (g.setting?.records ?? []).filter(x => x.state === 'asked').map(x => {
        const cur = current.get(x.braindump)
        return { ref: `guidance/${x.id}@v${x.version}`, reader: 'guidance' as const, kind: 'guidance' as const, title: `Who should follow ${x.braindump} as guidance`, braindump: x.braindump, revision: x.revision ?? null,
          stale: cur === undefined ? 'the braindump is no longer in the catalog' : x.revision && cur && cur !== x.revision ? 'the braindump changed since it was assessed' : null, by: x.by, at: x.at }
      })
    }),
    run('links', async () => {
      const v = await (await import('./catalogLinks.ts')).linksView(ctx, snap)
      const s = v.suggestion
      if (!s) return []
      const out: CatalogItem[] = []
      for (const x of s.links) if (x.state === 'suggested') out.push({ ref: `links/${s.id}#${x.n}`, reader: 'links', kind: 'link', title: `Link ${x.n}: ${x.braindump} ${x.kind === 'add' ? '→' : '✕'} ${x.project}`, braindump: x.braindump, revision: s.head, stale: null, by: s.by, at: s.at })
      for (const x of s.disclosure ?? []) if (x.state === 'suggested') out.push({ ref: `disclosure/${s.id}#${x.n}`, reader: 'links', kind: 'disclosure', title: `Disclosure ${x.n}: ${x.content ? `${x.content} of ${x.project || 'every project'}` : x.project} — ${x.follows}`, braindump: x.braindump, revision: s.head, stale: null, by: s.by, at: s.at })
      if (s.licence?.state === 'suggested') out.push({ ref: `licence/${s.id}`, reader: 'links', kind: 'licence', title: `Default licence ${s.licence.licence}`, braindump: s.licence.braindump, revision: s.head, stale: null, by: s.by, at: s.at })
      return out
    }),
    run('asks', async () => {
      const out: CatalogItem[] = []
      for (const a of await (await import('./catalogDrafts.ts')).listAsked(ctx)) {
        if (a.state !== 'written') continue
        a.actions.forEach((x, i) => { if (x.state === 'proposed') out.push({ ref: `ask/${a.id}#${i + 1}`, reader: 'asks', kind: 'ask', title: `${a.title}: proposed action ${i + 1} (${x.do})`, revision: `${a.draft}@${a.revision}`, stale: a.older ? 'the text changed since it was asked' : null, by: a.requested.by, at: a.requested.at }) })
        if (!a.actions.length) out.push({ ref: `ask/${a.id}`, reader: 'asks', kind: 'ask', title: `${a.title}: the summoner answered`, revision: `${a.draft}@${a.revision}`, stale: null, by: a.requested.by, at: a.requested.at, fact: true })
      }
      return out
    }),
    run('publication', async () => {
      if (!snap.published.size) return []
      const p = await publicationBrief(ctx, snap)
      if (!p?.changedSince) return []
      return [{ ref: `publication/${p.last?.sourceRev.slice(0, 12) ?? 'never'}..${snap.head.slice(0, 12)}`, reader: 'publication', kind: 'publication', title: 'The public list changed since the last publication', revision: snap.head, stale: null, by: null, at: p.last?.at ?? null, fact: true }]
    }),
    run('publisher', async () => (await (await import('./publicationFacts.ts')).publisherQuestions(ctx)).filter(q => q.uid).map(q => ({
      ref: `question:${q.uid}/${q.question.id}`, reader: 'publisher', kind: 'publisher', title: `The publisher asks (${q.workflow}/${q.run} ${q.question.id})`, revision: q.binding ? `${q.binding.digest}@${q.binding.event}` : null,
      stale: q.proposalProblem ?? null, by: q.question.to ? 'publisher' : null, at: q.question.asked,
      question: { id: q.question.id, uid: q.uid!, workspace: q.workspace, workflow: q.workflow, run: q.run, version: q.binding && q.proposal ? q.binding.version : null, ...(q.binding ? { digest: q.binding.digest, event: q.binding.event } : {}) },
    }))),
  ])
  items.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))
  return { at, head: snap.head, items, readers }
}

export function forgetCatalogItems() { cached = null }
