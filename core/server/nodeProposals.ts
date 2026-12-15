// Workflow node templates from braindumps (bd-to-wfnode p1, docs/node-catalog.md
// *Proposals from braindumps*, docs/mycatalog.md *Workflow node templates*).
//
// The summoner's review reads a braindump against the node templates and says,
// per template it concerns, what the owner's words make of it:
//   revise        the passage changes what the template expects or does: the new content
//   create        the passage names an activity no template has: a new template
//   link          the passage grounds the template's present revision as it is
//   retire        the passage says the activity is no longer a step of its own
//   insufficient  the template was read against the text, and the text does not say enough
// use_braindump_more p4, two more targets:
//   policy        the passage changes the common node policy: the whole new text (or edits of
//                 the present one), shown as a diff against the whole present policy
//   tag           the passage defines a tag or changes its meaning (a documented key's wording,
//                 or a descriptive key of the owner's); attaching an existing tag to a template
//                 is a `revise` of that template with `attach`
// (`agdev core catalog nodes propose`). A reading is local to the installation
// (<area>/.local/node-proposals.json), never in Git: it quotes the braindump.
// Nothing changes in the catalog until the owner adopts an item on the
// braindump's card (`agdev core catalog nodes adopt`). That is one catalog commit,
// authored by the adopter, holding the definition and its grounds together
// (server/nodeCatalog.ts changeCatalog).
//
// Adoption compares the braindump's revision and the template's revision the
// item was proposed against, and refuses a stale item. A repeated adoption is
// applied once: under this file's lock, and a ground already carrying the item's
// key is taken as the adoption that happened.
//
//   { "schema": "ag.wfe-node-proposals.v1",
//     "readings": [ { "id": "nr-20261119-1a2b3c4d", "braindump": "<path>", "version": 2,
//                     "revision": "<braindump commit read>", "by": "summoner-agent", "run": "…", "at": "…",
//                     "none": "<why the braindump concerns no workflow step>",
//                     "items": [ { "n": 1, "action": "revise", "template": "present", "targetRevision": 3,
//                                  "before": {…}, "content": {…}, "passage": "…", "reason": "…",
//                                  "state": "open", "decided": {…} } ] } ] }
//
// `version` counts the readings of one braindump. A reading names the version it
// replaces and is refused when another one came first; its open items become
// `superseded`. The last few readings of each braindump are kept.
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { CatalogError, catalogVocabulary, contentDiff, contentOf, contentProblems, currentGrounds, lineDiff, type Catalog, type NodeTemplate, type PolicyGround, type TemplateContent, type TemplateGround } from '../shared/nodeCatalog.ts'
import { builtinWording, isBuiltinKey, tagContentOf, tagProblems, type TagContent } from '../shared/expectations.ts'
import { ID_PATTERN } from '../shared/model.ts'
import { atomicWrite, readTextOrNull } from './files.ts'
import { withLock } from './lock.ts'
import { RequestError } from './workspace.ts'
import type { CatalogContext } from './catalog.ts'
import { type GroundView, NODE_ACTIONS, type NodeAction, type NodeBrief, type NodeItem, type NodeReading, type NodeReadingView } from '../shared/views/nodeProposals.ts'
export { type GroundView, type ItemState, NODE_ACTIONS, type NodeAction, type NodeBrief, type NodeItem, type NodeItemView, type NodeReading, type NodeReadingView } from '../shared/views/nodeProposals.ts'

export const NODE_PROPOSALS_SCHEMA = 'ag.wfe-node-proposals.v1'
interface Store { schema: typeof NODE_PROPOSALS_SCHEMA; readings: NodeReading[] }
const KEEP = 4

const file = (area: string) => join(area, '.local', 'node-proposals.json')
const now = () => new Date().toISOString()
const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
const sameCommit = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.length >= 7 && b.startsWith(a)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export const itemKey = (r: Pick<NodeReading, 'id'>, n: number) => `${r.id}.${n}`

async function load(area: string): Promise<Store> {
  const t = await readTextOrNull(file(area))
  if (t === null) return { schema: NODE_PROPOSALS_SCHEMA, readings: [] }
  const s = JSON.parse(t) as Store
  if (s?.schema !== NODE_PROPOSALS_SCHEMA || !Array.isArray(s.readings)) throw new RequestError(500, `${file(area)} is not ${NODE_PROPOSALS_SCHEMA}; correct or move it`)
  return s
}
async function changeStore<T>(area: string, f: (s: Store) => Promise<T> | T): Promise<T> {
  return withLock(file(area), async () => {
    const s = await load(area)
    const r = await f(s)
    await atomicWrite(file(area), `${JSON.stringify(s, null, 1)}\n`)
    return r
  }, { what: 'the node proposals' })
}
const latest = (s: Store, braindump: string) => s.readings.filter(r => r.braindump === braindump).sort((a, b) => b.version - a.version)[0] ?? null

async function liveCatalog(area: string): Promise<Catalog> {
  const { readCatalog } = await import('./nodeCatalog.ts')
  const r = await readCatalog(area, { maxAgeMs: 0 })
  if (r.state !== 'ok') throw new RequestError(409, `the node catalog is unavailable: ${r.problem}`, { code: 'catalog-unavailable' })
  return r.catalog
}
async function braindump(ctx: CatalogContext, id: string) {
  const b = await (await import('./catalog.ts')).braindumpAt(ctx, id, 0)
  if (!b) throw new RequestError(404, `no braindump "${id}" in the catalog`)
  return b
}

// ---- views ---------------------------------------------------------------------------

// Why an open item can no longer be adopted, or null.
function staleness(it: NodeItem, r: NodeReading, current: string | null, c: Catalog): string | null {
  if (it.state !== 'open') return null
  if (!current) return 'the braindump is no longer in the catalog'
  if (current !== r.revision) return `the braindump changed since it was read (${r.revision.slice(0, 7)} → ${current.slice(0, 7)})`
  if (it.action === 'policy') { const had = c.policy?.revision ?? 0; return had !== it.targetRevision ? `the node policy is at revision ${had}, not ${it.targetRevision} as read` : null }
  if (it.action === 'tag') { const had = c.tags?.find(x => x.key === it.key)?.revision ?? 0; return had !== it.targetRevision ? `tag "${it.key}" is at revision ${had}, not ${it.targetRevision} as read` : null }
  const t = c.templates.find(x => x.id === it.template)
  if (it.action === 'create') return t ? `a template "${it.template}" exists now` : c.deleted.some(d => d.id === it.template) ? `the id "${it.template}" was retired` : null
  if (!t) return `template "${it.template}" is not in the catalog any more`
  if (t.revision !== it.targetRevision) return `template "${it.template}" is at revision ${t.revision}, not ${it.targetRevision} as read`
  return null
}
// What an item changes, field by field, against what was read: a template's content; the
// whole policy text; a tag's label, kind and meaning.
function itemDiff(it: NodeItem): ReturnType<typeof contentDiff> {
  if (it.policy) return [{ field: 'policy', before: it.policy.before, after: it.policy.text, lines: lineDiff(it.policy.before, it.policy.text) }]
  if (it.tag) return (['label', 'about', 'meaning'] as const).flatMap(f => {
    const a = it.tag!.before?.[f] ?? '', b = it.tag!.content[f]
    return a === b ? [] : [{ field: f, before: a, after: b, lines: a ? lineDiff(a, b) : b.split('\n').map(line => ({ op: '+' as const, line })) }]
  })
  return it.content ? contentDiff(it.before ?? null, it.content) : []
}
// The grounds that name a braindump, each with whether it grounds its template's
// present revision and why it is to be reviewed (the source changed or left).
function groundsOf(c: Catalog, id: string, current: string | null): GroundView[] {
  const out: GroundView[] = []
  const add = (t: Pick<NodeTemplate, 'id' | 'revision' | 'grounds'>, retired: boolean) => {
    for (const g of t.grounds ?? []) if (g.braindump === id) {
      const cur = !retired && currentGrounds(t as NodeTemplate).includes(g)
      const review = g.replaced ? null : !current ? 'its braindump was archived, removed or renamed' : current !== g.commit ? `the braindump changed after the adoption (${g.commit.slice(0, 7)} → ${current.slice(0, 7)})` : null
      out.push({ ...g, template: t.id, templateRevision: t.revision, current: cur, review, ...(retired ? { retired } : {}) })
    }
  }
  for (const t of c.templates) add(t, false)
  for (const d of c.deleted) add({ id: d.id, revision: d.revision, grounds: d.grounds }, true)
  // The policy's and the tags' grounds (use_braindump_more p4), read the same way.
  const addDef = (label: string, target: 'policy' | 'tag', revision: number, grounds: PolicyGround[] | undefined) => {
    for (const g of grounds ?? []) if (g.braindump === id) {
      const review = g.replaced ? null : !current ? 'its braindump was archived, removed or renamed' : current !== g.commit ? `the braindump changed after the adoption (${g.commit.slice(0, 7)} → ${current.slice(0, 7)})` : null
      out.push({ braindump: g.braindump, commit: g.commit, passage: g.passage, revision: g.revision, kind: 'revised', proposal: g.proposal ?? '', proposer: g.proposer ?? g.by, adopter: g.adopter ?? g.by, at: g.at, ...(g.run ? { run: g.run } : {}), ...(g.replaced ? { replaced: g.replaced } : {}), ...(g.note ? { note: g.note } : {}),
        template: label, templateRevision: revision, current: g.revision === revision && !g.replaced, review, target })
    }
  }
  if (c.policy) addDef('policy', 'policy', c.policy.revision, c.policy.grounds)
  for (const t of c.tags ?? []) addDef(`tag:${t.key}`, 'tag', t.revision, t.grounds)
  return out
}
const definitionGrounds = (c: Catalog) => [...(c.policy?.grounds ?? []), ...(c.tags ?? []).flatMap(t => t.grounds ?? [])]

export async function nodeReadingOf(ctx: CatalogContext, id: string): Promise<NodeReadingView> {
  const { nodeProvider } = await import('./nodeCatalog.ts')
  const b = await (await import('./catalog.ts')).braindumpAt(ctx, id, 0)
  const c = await liveCatalog(ctx.area)
  const s = await load(ctx.area)
  const r = latest(s, id)
  const current = b?.commit ?? null
  return {
    braindump: id, revision: current, version: r?.version ?? 0, provider: await nodeProvider(ctx.area),
    reading: r ? { ...r, items: r.items.map(it => ({ ...it, stale: staleness(it, r, current, c), diff: itemDiff(it) })) } : null,
    grounds: groundsOf(c, id, current),
    templates: c.templates.map(t => ({ id: t.id, revision: t.revision, name: t.name, type: t.type, expectation: t.expectation, description: t.description, grounded: currentGrounds(t).map(g => g.braindump) })),
    policy: c.policy ? { revision: c.policy.revision, text: c.policy.text } : null,
    tags: Object.entries(catalogVocabulary(c)).map(([key, x]) => { const t = c.tags?.find(y => y.key === key); return { key, revision: x.revision ?? 0, label: x.label, about: x.about, meaning: t?.meaning ?? builtinWording(key) ?? x.meaning, adopted: !!t } }),
  }
}

export async function nodeBriefs(area: string, current: Map<string, string | null>): Promise<{ briefs: Record<string, NodeBrief>; problem?: string }> {
  const briefs: Record<string, NodeBrief> = {}
  let c: Catalog | null = null, problem: string | undefined
  try { const { readCatalog } = await import('./nodeCatalog.ts'); const r = await readCatalog(area); if (r.state === 'ok') c = r.catalog; else problem = `node catalog: ${r.problem}` } catch (e) { problem = `node catalog: ${(e as Error).message}` }
  let s: Store
  try { s = await load(area) } catch (e) { return { briefs, problem: (e as Error).message } }
  const ids = new Set([...s.readings.map(r => r.braindump), ...(c ? [...[...c.templates, ...c.deleted].flatMap(t => t.grounds ?? []), ...definitionGrounds(c)].map(g => g.braindump) : [])])
  for (const id of ids) {
    if (!current.has(id)) continue
    const r = latest(s, id), cur = current.get(id) ?? null
    const items = r?.items.filter(i => i.state === 'open') ?? []
    const stale = c && r ? items.filter(i => staleness(i, r, cur, c!)).length : 0
    const gs = c ? groundsOf(c, id, cur).filter(g => !g.replaced) : []
    briefs[id] = { open: items.length - stale, stale, grounds: gs.filter(g => g.current).length, review: gs.filter(g => g.review).length, ...(r ? { reading: { by: r.by, at: r.at, ...(r.none ? { none: r.none } : {}) } } : {}) }
  }
  return { briefs, ...(problem ? { problem } : {}) }
}

// ensure_notification p2: the open items one by one (server/catalogItems.ts), each by reading ID and number, with
// why it can no longer be adopted (stale: back to its reader, never to the person). Throws when a store cannot be read.
export async function openNodeItems(area: string, current: Map<string, string | null>): Promise<{ braindump: string; reading: string; version: number; revision: string; n: number; action: string; target: string; by: string; at: string; stale: string | null }[]> {
  const { readCatalog } = await import('./nodeCatalog.ts')
  const r0 = await readCatalog(area)
  if (r0.state !== 'ok') throw new Error(`node catalog: ${r0.problem}`)
  const s = await load(area)
  const out: Awaited<ReturnType<typeof openNodeItems>> = []
  for (const id of new Set(s.readings.map(r => r.braindump))) {
    if (!current.has(id)) continue
    const r = latest(s, id)!
    for (const it of r.items) if (it.state === 'open') out.push({ braindump: id, reading: r.id, version: r.version, revision: r.revision, n: it.n, action: it.action, target: it.template || it.key || it.action, by: r.by, at: r.at, stale: staleness(it, r, current.get(id) ?? null, r0.catalog) })
  }
  return out
}

// ---- the review's reading ----------------------------------------------------------------

export interface ProposalInput { items?: unknown; none?: unknown }
// The review's reading of one braindump against the templates.
// base: the braindump commit read; version: the reading version read (0: none).
export async function proposeNodes(ctx: CatalogContext, o: { id: string; base?: string; version?: number; input: ProposalInput; by: string; run?: string }) {
  if (!o.by.trim()) throw new RequestError(400, 'a reading needs its reader (--author)')
  if (!o.base) throw new RequestError(400, 'give --base <the braindump commit you read>')
  if (o.version === undefined || !Number.isInteger(o.version) || o.version < 0) throw new RequestError(400, 'give --version <the node reading version you read> (agdev core catalog nodes show <path>; 0 when it had none)')
  const b = await braindump(ctx, o.id)
  if (!sameCommit(o.base, b.commit)) throw new RequestError(409, `braindump "${o.id}" changed since ${o.base.slice(0, 7)} (now ${b.commit?.slice(0, 7)}); this reading is not recorded. Read it again.`, { code: 'stale' })
  const c = await liveCatalog(ctx.area)
  const raw = Array.isArray(o.input.items) ? o.input.items : []
  const none = typeof o.input.none === 'string' ? o.input.none.trim().slice(0, 2000) : ''
  if (!raw.length && !none) throw new RequestError(400, 'give items, or "none" with the reason the braindump concerns no workflow step')
  const text = squash(b.text)
  const seen = new Set<string>()
  const vocab = catalogVocabulary(c)
  const items: NodeItem[] = raw.map((x, k): NodeItem => {
    const where = `item ${k + 1}`
    if (!isObj(x)) throw new RequestError(400, `${where} is not an object`)
    const action = x.action as NodeAction, template = action === 'policy' || action === 'tag' ? '' : String(x.template ?? '')
    if (!(NODE_ACTIONS as readonly string[]).includes(action)) throw new RequestError(400, `${where}: action is ${NODE_ACTIONS.join(', ')}`)
    const reason = typeof x.reason === 'string' ? x.reason.trim().slice(0, 2000) : ''
    if (!reason) throw new RequestError(400, `${where}: give the reason, in one or two lines`)
    const passage = typeof x.passage === 'string' ? x.passage.trim() : ''
    if (action !== 'insufficient' && !passage) throw new RequestError(400, `${where}: ${action} needs the passage: the owner's words that support it, copied from the braindump`)
    if (passage && !text.includes(squash(passage))) throw new RequestError(400, `${where}: the passage is not in braindump "${o.id}" at ${b.commit?.slice(0, 7)}: copy it exactly`)
    const read = typeof x.revision === 'number' ? x.revision : undefined
    // use_braindump_more p4: the common node policy. The new text is whole, or edits of the
    // present one ({from, to}, each `from` found exactly once), so that clauses the passage
    // does not touch survive; the card shows the diff against the whole present policy.
    if (action === 'policy') {
      if (seen.has('(policy)')) throw new RequestError(400, `${where}: the policy is named twice; one policy item per reading`)
      seen.add('(policy)')
      const had = c.policy?.revision ?? 0, before = c.policy?.text ?? ''
      if (read === undefined) throw new RequestError(400, `${where}: give "revision": the policy revision you read (0 when there is none)`)
      if (read !== had) throw new RequestError(409, `${where}: the node policy is at revision ${had}, not ${read}; read it again`, { code: 'stale' })
      let next: string
      if (Array.isArray(x.edits)) {
        next = before
        for (const [i, e] of (x.edits as unknown[]).entries()) {
          if (!isObj(e) || typeof e.from !== 'string' || typeof e.to !== 'string' || !e.from) throw new RequestError(400, `${where}: edit ${i + 1} must be {from, to} with a non-empty from`)
          const at = next.indexOf(e.from)
          if (at < 0 || next.indexOf(e.from, at + 1) >= 0) throw new RequestError(400, `${where}: edit ${i + 1}: "from" must occur exactly once in the policy (${at < 0 ? 'not found' : 'found more than once'}); copy it from revision ${had}`)
          next = next.slice(0, at) + e.to + next.slice(at + e.from.length)
        }
      } else if (typeof x.text === 'string') next = x.text
      else throw new RequestError(400, `${where}: policy needs "edits" [{from, to}] of the present text, or "text": the whole new policy`)
      next = next.trim()
      if (!next) throw new RequestError(400, `${where}: the new policy is empty`)
      if (next === before.trim()) throw new RequestError(400, `${where}: the policy text is the same as revision ${had}; nothing to propose`)
      return { n: k + 1, action, template: '', targetRevision: had, policy: { before, text: next }, passage, reason, state: 'open' }
    }
    // A tag's meaning: a documented key's wording, or a key of the owner's (descriptive).
    if (action === 'tag') {
      const key = String(x.key ?? '')
      if (seen.has(`tag:${key}`)) throw new RequestError(400, `${where}: tag "${key}" is named twice; one item per tag`)
      seen.add(`tag:${key}`)
      const cur = c.tags?.find(t => t.key === key)
      const had = cur?.revision ?? 0
      if (read === undefined) throw new RequestError(400, `${where}: give "revision": the tag's revision you read (0 for WFE's default wording or a new key)`)
      if (read !== had) throw new RequestError(409, `${where}: tag "${key}" is at revision ${had}, not ${read}; read it again`, { code: 'stale' })
      const before: TagContent | null = cur ? { label: cur.label, about: cur.about, meaning: cur.meaning } : isBuiltinKey(key) ? { label: vocab[key].label, about: vocab[key].about, meaning: builtinWording(key)! } : null
      if (!isObj(x.content)) throw new RequestError(400, `${where}: tag needs content: {meaning, label?, about?}`)
      const given = x.content as Partial<TagContent>
      const content = { label: given.label ?? before?.label ?? key, about: given.about ?? before?.about ?? 'descriptive', meaning: given.meaning ?? before?.meaning ?? '' }
      const p = tagProblems(key, content)
      if (p.length) throw new RequestError(400, `${where}: ${p.join('; ')}`)
      const norm = tagContentOf(key, content)
      if (before && norm.label === before.label && norm.about === before.about && norm.meaning === before.meaning.trim()) throw new RequestError(400, `${where}: tag "${key}" already means this (revision ${had}); nothing to propose`)
      return { n: k + 1, action, template: '', key, targetRevision: had, tag: { before, content: norm }, passage, reason, state: 'open' }
    }
    if (!ID_PATTERN.test(template)) throw new RequestError(400, `${where}: template "${template}" is not a template id`)
    if (seen.has(template)) throw new RequestError(400, `${where}: template "${template}" is named twice; one item per template`)
    seen.add(template)
    const t = c.templates.find(y => y.id === template)
    if (action === 'create') {
      if (t) throw new RequestError(400, `${where}: template "${template}" exists; propose a revision of it`)
      if (c.deleted.some(d => d.id === template)) throw new RequestError(400, `${where}: the id "${template}" was retired and is not reused; choose another`)
      const content = contentOf(x.content as TemplateContent)
      const p = isObj(x.content) ? contentProblems(content) : ['content is required']
      if (p.length) throw new RequestError(400, `${where}: ${p.join('; ')}`)
      return { n: k + 1, action, template, targetRevision: null, content, passage, reason, state: 'open' }
    }
    if (!t) throw new RequestError(400, `${where}: there is no template "${template}" (${c.templates.map(y => y.id).join(', ')})`)
    if (read !== undefined && read !== t.revision) throw new RequestError(409, `${where}: template "${template}" is at revision ${t.revision}, not ${read}; read it again`, { code: 'stale' })
    const before = contentOf(t)
    if (action === 'revise') {
      // use_braindump_more p4: `attach` adds existing tags to the template's expectations
      // (an entry of the same key is replaced); other expectations stay.
      const attach = Array.isArray(x.attach) ? x.attach as unknown[] : []
      if (!isObj(x.content) && !attach.length) throw new RequestError(400, `${where}: revise needs content: the fields that change (or attach: the tags to add)`)
      for (const a of attach) {
        if (!isObj(a) || typeof a.key !== 'string') throw new RequestError(400, `${where}: attach entries are {key, strength?, note?}`)
        if (!(a.key in vocab)) throw new RequestError(400, `${where}: there is no tag "${a.key}" (${Object.keys(vocab).join(', ')}); define it first with a tag item`)
      }
      const fields = isObj(x.content) ? x.content as Partial<TemplateContent> : {}
      const base = fields.expectations ?? before.expectations ?? []
      const added = attach.map(a => { const e = a as Record<string, unknown>; return { key: e.key as string, ...(typeof e.strength === 'string' ? { strength: e.strength } : {}), ...(typeof e.note === 'string' && e.note ? { note: e.note } : {}) } })
      const expectations = attach.length ? [...base.filter(e => !added.some(y => y.key === e.key)), ...added] : fields.expectations
      const merged = contentOf({ ...before, ...fields, ...(expectations ? { expectations } : {}) } as TemplateContent)
      const p = contentProblems(merged)
      if (p.length) throw new RequestError(400, `${where}: ${p.join('; ')}`)
      if (!contentDiff(before, merged).length) throw new RequestError(400, `${where}: the content is the same as revision ${t.revision}; to ground it as it is, use link`)
      return { n: k + 1, action, template, targetRevision: t.revision, before, content: merged, passage, reason, state: 'open' }
    }
    return { n: k + 1, action, template, targetRevision: t.revision, before, passage: passage || undefined, reason, state: action === 'insufficient' ? 'recorded' : 'open' }
  })
  return changeStore(ctx.area, s => {
    const prev = latest(s, o.id)
    if ((prev?.version ?? 0) !== o.version) throw new RequestError(409, `the node reading of "${o.id}" changed since version ${o.version} (now ${prev?.version}, by ${prev?.by}); this reading is not recorded. Read it again (agdev core catalog nodes show ${o.id}).`, { code: 'stale' })
    if (prev) for (const it of prev.items) if (it.state === 'open') { it.state = 'superseded'; it.decided = { by: o.by, at: now(), note: 'a later reading replaced it' } }
    const r: NodeReading = { id: `nr-${now().slice(0, 10).replace(/-/g, '')}-${randomBytes(4).toString('hex')}`, braindump: o.id, version: (prev?.version ?? 0) + 1, revision: b.commit ?? b.head, by: o.by.trim(), ...(o.run ? { run: o.run } : {}), at: now(), ...(none ? { none } : {}), items }
    s.readings.push(r)
    const mine = s.readings.filter(x => x.braindump === o.id).sort((a, z) => z.version - a.version)
    const drop = new Set(mine.slice(KEEP))
    s.readings = s.readings.filter(x => !drop.has(x))
    const count = (a: NodeAction) => items.filter(i => i.action === a).length
    return { ok: true, message: `Node reading ${r.id} of ${o.id} (v${r.version}): ${items.length ? NODE_ACTIONS.filter(count).map(a => `${count(a)} ${a}`).join(', ') : `none (${none})`}. Nothing changes until the owner adopts an item on the braindump's card.`, reading: { id: r.id, version: r.version, items: items.map(i => ({ n: i.n, action: i.action, template: i.template, ...(i.key ? { key: i.key } : {}), state: i.state })) } }
  })
}

// ---- the owner's decisions ----------------------------------------------------------------

export async function decideNode(ctx: CatalogContext, o: { id: string; n: number; op: 'adopt' | 'decline'; by: string; reading?: string }) {
  const by = o.by.trim()
  if (!by) throw new RequestError(400, 'a decision needs your name (author)')
  const nc = await import('./nodeCatalog.ts')
  return changeStore(ctx.area, async s => {
    const r = o.reading ? s.readings.find(x => x.id === o.reading && x.braindump === o.id) : latest(s, o.id)
    if (!r) throw new RequestError(404, `braindump "${o.id}" has no node reading${o.reading ? ` ${o.reading}` : ''}`)
    const it = r.items.find(x => x.n === o.n)
    if (!it) throw new RequestError(404, `reading ${r.id} has no item ${o.n}`)
    const key = itemKey(r, it.n)
    const what = it.action === 'policy' ? 'the node policy' : it.action === 'tag' ? `tag ${it.key}` : `${it.action} ${it.template}`
    if (it.state === 'adopted') return { ok: true, already: true, message: `Item ${o.n} (${what}) was already adopted by ${it.decided?.by}${it.decided?.commit ? ` (${it.decided.commit.slice(0, 7)})` : ''}; nothing changed.`, item: it }
    if (it.state !== 'open') throw new RequestError(409, `item ${o.n} is ${it.state}${it.decided ? ` (${it.decided.by}${it.decided.note ? `: ${it.decided.note}` : ''})` : ''}; only an open item can be ${o.op === 'adopt' ? 'adopted' : 'declined'}`)
    if (o.op === 'decline') { it.state = 'declined'; it.decided = { by, at: now() }; return { ok: true, message: `Declined item ${o.n} (${what}); the catalog is as it was.`, item: it } }
    const b = await braindump(ctx, o.id).catch(() => null)
    const c0 = await liveCatalog(ctx.area)
    // An adoption that was committed but not recorded here (interrupted): it is the one that happened.
    const doneDef = c0.policy?.grounds?.some(g => g.proposal === key) ? { what: 'the node policy', revision: c0.policy.revision } : (() => { const t = c0.tags?.find(x => (x.grounds ?? []).some(g => g.proposal === key)); return t ? { what: `tag ${t.key}`, revision: t.revision } : null })()
    if (doneDef) { it.state = 'adopted'; it.decided = { by, at: now(), revision: doneDef.revision, note: 'found already in the catalog' }; return { ok: true, already: true, message: `Item ${o.n} was already in the catalog (${doneDef.what} r${doneDef.revision}); recorded as adopted.`, item: it } }
    const done = [...c0.templates, ...c0.deleted].find(t => (t.grounds ?? []).some(g => g.proposal === key))
    if (done) { it.state = 'adopted'; it.decided = { by, at: now(), revision: done.revision, note: 'found already in the catalog' }; return { ok: true, already: true, message: `Item ${o.n} was already in the catalog (template ${done.id} r${done.revision}); recorded as adopted.`, item: it } }
    const why = staleness(it, r, b?.commit ?? null, c0)
    if (why) throw new RequestError(409, `item ${o.n} is stale: ${why}. Nothing is adopted; the next review reads it again.`, { code: 'stale' })
    const at = now()
    const ground = (revision: number, kind: TemplateGround['kind'], note?: string): TemplateGround => ({ braindump: o.id, commit: r.revision, passage: it.passage ?? '', revision, kind, proposal: key, proposer: r.by, adopter: by, at, ...(r.run ? { run: r.run } : {}), ...(note ? { note } : {}) })
    const replace = (t: { grounds?: TemplateGround[] }, revision: number) => { for (const g of t.grounds ?? []) if (g.braindump === o.id && !g.replaced) g.replaced = { at, by, revision } }
    // use_braindump_more p4: the policy's and the tags' grounds name the proposal, its proposer and its adopter.
    const defGround = (): PolicyGround => ({ braindump: o.id, commit: r.revision, passage: it.passage ?? '', revision: 0, by, at, proposal: key, proposer: r.by, adopter: by, ...(r.run ? { run: r.run } : {}) })
    const res = await nc.wrapCatalog(() => nc.changeCatalog(ctx.area, c => {
      if (it.action === 'policy') {
        const had = c.policy?.revision ?? 0
        if (had !== it.targetRevision) throw new CatalogError('template-stale', `the node policy is at revision ${had}, not ${it.targetRevision} as proposed`)
        const next = had + 1
        for (const g of c.policy?.grounds ?? []) if (g.braindump === o.id && !g.replaced) g.replaced = { at, by, revision: next }
        c.policy = { revision: next, text: it.policy!.text, updated: at, by, grounds: [...(c.policy?.grounds ?? []), { ...defGround(), revision: next }] }
        return next
      }
      if (it.action === 'tag') return nc.applyTag(c, it.key!, it.tag!.content, it.targetRevision ?? 0, by, at, defGround()).revision
      const t = c.templates.find(x => x.id === it.template)
      if (it.action === 'create') {
        if (t || c.deleted.some(d => d.id === it.template)) throw new CatalogError('template-exists', `template id "${it.template}" is taken now`)
        c.templates.push({ id: it.template, revision: 1, ...contentOf(it.content!), updated: at, by, origin: { kind: 'adoption', at, by }, grounds: [ground(1, 'created')] })
        return 1
      }
      if (!t) throw new CatalogError('template-unknown', `template "${it.template}" is not in the catalog`)
      if (t.revision !== it.targetRevision) throw new CatalogError('template-stale', `template "${it.template}" is at revision ${t.revision}, not ${it.targetRevision} as proposed`)
      if (it.action === 'link') { replace(t, t.revision); t.grounds = [...(t.grounds ?? []), ground(t.revision, 'linked')]; return t.revision }
      if (it.action === 'retire') {
        c.templates = c.templates.filter(x => x.id !== t.id)
        c.deleted.push({ id: t.id, revision: t.revision, at, by, grounds: [...(t.grounds ?? []), ground(t.revision, 'linked', 'retired by this passage')], retiredBy: key })
        return t.revision
      }
      const next = t.revision + 1
      replace(t, next)
      const content = contentOf(it.content!)
      for (const k of ['appearance', 'target', 'expectations', 'example', 'knowledge'] as const) if (!(k in content)) delete t[k]
      Object.assign(t, content, { revision: next, updated: at, by })
      t.grounds = [...(t.grounds ?? []), ground(next, 'revised')]
      return next
    }, by, `Adopt from braindump ${o.id}: ${it.action === 'policy' ? 'node policy revision' : it.action === 'tag' ? `tag ${it.key}` : `${it.action} node template ${it.template}`} (${key}, proposed by ${r.by})`))
    it.state = 'adopted'; it.decided = { by, at, revision: res.result, ...(res.commit ? { commit: res.commit } : {}) }
    const words = it.action === 'policy' ? `the node policy is now revision ${res.result}` : it.action === 'tag' ? `tag ${it.key} is now revision ${res.result}` : it.action === 'create' ? `created template ${it.template} (revision 1)` : it.action === 'revise' ? `template ${it.template} is now revision ${res.result}` : it.action === 'link' ? `revision ${res.result} of ${it.template} is grounded on this braindump` : `template ${it.template} is retired`
    return { ok: true, message: `Adopted item ${o.n}: ${words}${res.commit ? ` (${res.commit.slice(0, 7)})` : ''}.`, item: it, commit: res.commit }
  })
}

// ---- the catalog's change paths (server/catalog.ts) ------------------------------------------

// A rename moves the readings and the grounds to the new path (one catalog commit when
// grounds name it); an archive or a removal withdraws the open items. Grounds then show
// the braindump as gone, for review.
export async function nodesRenamed(ctx: CatalogContext, from: string, to: string, by: string): Promise<void> {
  try {
    if ((await load(ctx.area)).readings.some(r => r.braindump === from)) await changeStore(ctx.area, s => { for (const r of s.readings) if (r.braindump === from) r.braindump = to })
    const nc = await import('./nodeCatalog.ts')
    const r = await nc.readCatalog(ctx.area, { maxAgeMs: 0 })
    if (r.state !== 'ok' || ![...[...r.catalog.templates, ...r.catalog.deleted].flatMap(t => t.grounds ?? []), ...definitionGrounds(r.catalog)].some(g => g.braindump === from)) return
    await nc.changeCatalog(ctx.area, c => {
      for (const g of [...[...c.templates, ...c.deleted].flatMap(t => t.grounds ?? []), ...definitionGrounds(c)]) if (g.braindump === from) { g.braindump = to; g.note = `${g.note ? `${g.note}; ` : ''}renamed from ${from}` }
    }, by, `Follow the rename of braindump ${from} to ${to} in the node templates' grounds`)
  } catch (e) { console.error(`node proposals: the rename of ${from} was not followed: ${(e as Error).message}`) }
}
export async function nodesWithdrawn(area: string, id: string, by: string, why: string): Promise<void> {
  try {
    if (!(await load(area)).readings.some(r => r.braindump === id && r.items.some(i => i.state === 'open'))) return
    await changeStore(area, s => { for (const r of s.readings) if (r.braindump === id) for (const it of r.items) if (it.state === 'open') { it.state = 'withdrawn'; it.decided = { by, at: now(), note: why } } })
  } catch (e) { console.error(`node proposals: the ${why} of ${id} was not followed: ${(e as Error).message}`) }
}
