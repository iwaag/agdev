// The person's node catalog (p7/ex1, docs/node-catalog.md). Every reader and
// writer — the service, the CLI, run creation, delegation — goes through these
// operations, so the validation, the stale-edit check and the one-time
// initialization live once. An unreadable catalog is reported, never treated as
// empty and never replaced by defaults.
//
// bd-to-wfnode p1: two providers, chosen by the installation and never both.
// - area: <area>/node-catalog.json (an installation that has not opted in).
// - catalog: node-catalog.json at the root of the owner's catalog repository on
//   Gitea, when catalog.json says "nodes": "catalog". Every write is one commit
//   authored by whoever made it, computed on Gitea's fresh head; the area file is
//   then neither read nor written, and an absent or unreadable file in the catalog
//   is `unavailable`, never seeded. `agdev core nodes import` moves an area's file there.
// bd-to-wfnode p2, a third, for a child installation:
// - cluster: catalog.json says "nodes": "cluster". The parent's node-catalog.json,
//   read from the cluster catalog's read-only clone at one resolved commit and
//   validated before it is exposed; only the portable template content goes on
//   (no grounds, origin, import record or retirement grounds). Nothing here writes
//   templates: edits and adoption happen on the parent. A failed fetch may serve
//   the last validated commit of the same URL and branch, marked stale; otherwise
//   `unavailable`, never the area file.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  CATALOG_FILE, CatalogError, contentOf, portablePolicy, portableTag, contentProblems, EXAMPLES, newCatalog, parseCatalog, sameContent, snapshotOf,
  type Catalog, type CatalogSnapshot, type CatalogTag, type NodeSource, type NodeTemplate, type PolicyGround, type TemplateContent,
} from '../shared/nodeCatalog.ts'
import { tagContentOf, tagProblems, type TagContent } from '../shared/expectations.ts'
import { canonicalJson } from '../shared/canonical.ts'
import { ID_PATTERN } from '../shared/model.ts'
import { atomicWrite, createExclusive, readTextOrNull } from './files.ts'
import { withLock } from './lock.ts'
import { parseWorkflow, renderWorkflow } from './yamlDoc.ts'
import { RequestError, WORKFLOWS_DIR, type Workspace } from './workspace.ts'
import { instantiate, type InstantiateOptions } from '../shared/nodeCatalog.ts'
import type { CatalogContext as McContext } from './catalog.ts'
import { type NodeProvider } from '../shared/views/nodeCatalog.ts'
export { type NodeProvider } from '../shared/views/nodeCatalog.ts'

export type CatalogReading =
  | { state: 'ok'; file: string; catalog: Catalog; initializedNow?: boolean; source: NodeSource; refresh?: ClusterRefresh }
  | { state: 'unavailable'; file: string; problem: string; source?: NodeSource; refresh?: ClusterRefresh }
// The cluster provider's operator view: the commit used (source.commit) is not
// necessarily the head of the latest refresh attempt.
export interface ClusterRefresh { stale: boolean; validatedAt?: string; attempt: { at: string; ok: boolean; head?: string; problem?: string }; edit: string | null }

export const catalogFile = (area: string) => join(area, CATALOG_FILE)
const now = () => new Date().toISOString()
const sha256 = (t: string) => createHash('sha256').update(t).digest('hex')
const textOf = (c: Catalog) => `${JSON.stringify(c, null, 2)}\n`

// ---- which provider ------------------------------------------------------------------

type Store = { kind: 'area' } | { kind: 'catalog'; ctx: McContext } | { kind: 'cluster'; ctx: McContext } | { kind: 'broken'; problem: string }
// The catalog context of an area, for the catalog provider: Gitea from gitea.json beside it.
export async function catalogContextOf(area: string): Promise<McContext> {
  const file = join(area, 'gitea.json')
  const base = { area, registryFile: join(area, 'registry.json') }
  if (!existsSync(file)) return { ...base, giteaProblem: `no Gitea setting at ${file}` }
  try { const g = await import('./gitea.ts'); return { ...base, gitea: new g.Gitea(await g.loadGiteaSetting(file)) } } catch (e) { return { ...base, giteaProblem: (e as Error).message } }
}
async function storeOf(area: string): Promise<Store> {
  let raw: unknown = null
  try { const t = await readTextOrNull(join(area, 'catalog.json')); raw = t === null ? null : JSON.parse(t) } catch (e) {
    return { kind: 'broken', problem: `catalog.json cannot be read (${(e as Error).message}), so it is not known where the node templates are; fix it` }
  }
  const nodes = (raw as { nodes?: unknown } | null)?.nodes
  if (nodes === 'cluster') {
    const cl = (raw as { cluster?: { url?: unknown } }).cluster
    if (!cl || typeof cl.url !== 'string' || !cl.url) return { kind: 'broken', problem: 'catalog.json says "nodes": "cluster" but names no cluster catalog (cluster.url, cluster.branch); set it with agdev core catalog cluster use <url>, or remove "nodes"' }
    return { kind: 'cluster', ctx: await catalogContextOf(area) }
  }
  if (nodes !== undefined && nodes !== 'catalog') return { kind: 'broken', problem: `catalog.json says "nodes": ${JSON.stringify(nodes)}; this release knows "catalog" and "cluster" (or none: the area file)` }
  if (!raw || nodes !== 'catalog') return { kind: 'area' }
  return { kind: 'catalog', ctx: await catalogContextOf(area) }
}
// Where this installation's templates live.
export async function nodeProvider(area: string): Promise<NodeProvider> { const s = await storeOf(area); return s.kind === 'catalog' || s.kind === 'cluster' ? s.kind : 'area' }

async function readOnce(file: string, label = CATALOG_FILE): Promise<CatalogReading | null> {
  let text: string | null
  try { text = await readTextOrNull(file) } catch (e) { return { state: 'unavailable', file, problem: `${label} cannot be read: ${(e as Error).message}` } }
  if (text === null) return null
  return parseText(text, file, label, { kind: 'area' })
}
export function parseText(text: string, file: string, label: string, source: NodeSource): CatalogReading {
  let raw: unknown
  try { raw = JSON.parse(text) } catch (e) { return { state: 'unavailable', file, source, problem: `${label} is not valid JSON: ${(e as Error).message}` } }
  try { return { state: 'ok', file, source, catalog: parseCatalog(raw) } } catch (e) { return { state: 'unavailable', file, source, problem: `${label}: ${(e as Error).message}` } }
}

// The catalog repository's file (fresh within maxAgeMs). Absent is unavailable:
// after the cutover nothing seeds it.
async function readFromCatalog(ctx: McContext, maxAgeMs: number): Promise<CatalogReading> {
  const m = await import('./catalog.ts')
  try {
    const r = await m.catalogFileRead(ctx, CATALOG_FILE, maxAgeMs)
    const file = `${r.repository}:${CATALOG_FILE}`
    const source: NodeSource = { kind: 'catalog', repository: r.repository, commit: r.head }
    if (r.text === null) return { state: 'unavailable', file, source, problem: `${CATALOG_FILE} is not in the catalog ${r.repository} at ${r.head.slice(0, 12)} (catalog.json says the node templates live there); restore it or import them (agdev core nodes import)` }
    return parseText(r.text, file, `${r.repository}:${CATALOG_FILE}`, source)
  } catch (e) { return { state: 'unavailable', file: `catalog:${CATALOG_FILE}`, problem: `the catalog cannot be read: ${(e as Error).message}` } }
}

// The parent's templates as a child is given them (bd-to-wfnode p2): the portable
// records only. Grounds quote private braindumps; origin, the import record and a
// retirement's grounds and proposal are the parent's own adoption history.
export function portableCatalog(c: Catalog): Catalog {
  return {
    schema: c.schema, generation: c.generation, initialized: c.initialized,
    templates: c.templates.map(t => ({ id: t.id, revision: t.revision, ...contentOf(t), updated: t.updated, by: t.by })),
    deleted: c.deleted.map(d => ({ id: d.id, revision: d.revision, at: d.at, by: d.by })),
    ...(c.policy ? { policy: portablePolicy(c.policy) } : {}),
    // use_braindump_more p4: the adopted tag wording, without its grounds.
    ...(c.tags?.length ? { tags: c.tags.map(portableTag) } : {}),
  }
}
// Where the parent's templates are edited: its User nodes page, from the cluster's page.
const editPage = (page: string | null) => page ? page.replace(/#.*$/, '') + '#/nodes' : null

async function readFromCluster(area: string, ctx: McContext, maxAgeMs: number): Promise<CatalogReading> {
  const m = await import('./catalog.ts')
  const cc = await import('./catalogCluster.ts')
  const s = await m.loadCatalogSetting(area).catch(() => null)
  if (!s?.cluster) return { state: 'unavailable', file: `cluster:${CATALOG_FILE}`, problem: 'catalog.json says "nodes": "cluster" but names no cluster catalog' }
  const validate = (text: string) => { const r = parseText(text, CATALOG_FILE, CATALOG_FILE, { kind: 'area' }); return r.state === 'ok' ? null : r.problem }
  let r: Awaited<ReturnType<typeof cc.clusterFileRead>>
  try { r = await cc.clusterFileRead(ctx, s, CATALOG_FILE, validate, { maxAgeMs }) } catch (e) {
    return { state: 'unavailable', file: `cluster:${CATALOG_FILE}`, problem: `the cluster's catalog cannot be read: ${(e as Error).message}` }
  }
  const file = `${r.web}:${CATALOG_FILE}`
  const refresh: ClusterRefresh = { stale: r.state === 'ok' && r.stale, ...(r.state === 'ok' ? { validatedAt: r.validatedAt } : {}), attempt: r.attempt, edit: editPage(r.page) }
  if (r.state !== 'ok') return { state: 'unavailable', file, problem: `the parent's node templates are unavailable: ${r.problem}`, refresh, ...(r.commit ? { source: { kind: 'cluster', repository: r.url, branch: r.branch, commit: r.commit } } : {}) }
  const source: NodeSource = { kind: 'cluster', repository: r.url, branch: r.branch, commit: r.commit }
  const p = parseText(r.text, file, file, source)
  if (p.state !== 'ok') return { ...p, refresh }
  return { ...p, catalog: portableCatalog(p.catalog), refresh }
}

// Why this installation does not write templates (the cluster provider), or nothing.
async function refuseWrite(area: string, what: string): Promise<void> {
  const st = await storeOf(area)
  if (st.kind !== 'cluster') return
  const m = await import('./catalog.ts')
  const s = await m.loadCatalogSetting(area).catch(() => null)
  const edit = editPage(s?.cluster?.page ?? null)
  throw new RequestError(409, `this installation reads the parent's node templates from the cluster's catalog${s?.cluster ? ` ${s.cluster.url}` : ''} and does not ${what} here: edit or adopt templates on the parent${edit ? ` (${edit})` : ''}. Using a template in this installation's workflows stays a local edit (agdev core nodes instantiate).`, { code: 'cluster-nodes' })
}

// Reads the installation's catalog. Area provider: the first read that finds no
// file initializes it (exclusively: a file that appeared meanwhile is read, not
// replaced), with the p7 presets as the person's templates. The file's existence
// is the record that this happened, so a later release never seeds again.
export async function readCatalog(area: string, o: { maxAgeMs?: number } = {}): Promise<CatalogReading> {
  const st = await storeOf(area)
  if (st.kind === 'broken') return { state: 'unavailable', file: catalogFile(area), problem: st.problem }
  if (st.kind === 'catalog') return readFromCatalog(st.ctx, o.maxAgeMs ?? 10_000)
  if (st.kind === 'cluster') return readFromCluster(area, st.ctx, o.maxAgeMs ?? (await import('./catalogCluster.ts')).CLUSTER_MAX_AGE_MS)
  return readArea(area)
}
async function readArea(area: string): Promise<CatalogReading> {
  const file = catalogFile(area)
  const first = await readOnce(file)
  if (first) return first
  try {
    await createExclusive(file, textOf(newCatalog(now())))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return { state: 'unavailable', file, problem: `${CATALOG_FILE} could not be created: ${(e as Error).message}` }
  }
  const r = await readOnce(file)
  if (!r) return { state: 'unavailable', file, problem: `${CATALOG_FILE} disappeared while it was being created` }
  return r.state === 'ok' ? { ...r, initializedNow: true } : r
}

const usable = (r: CatalogReading): Catalog => {
  if (r.state !== 'ok') throw new RequestError(409, `the node catalog is unavailable, so it is not changed: ${r.problem}. Fix or move the file by hand; it is never replaced with defaults.`, { code: 'catalog-unavailable' })
  return r.catalog
}

// One change: read, check, apply, validate, write. Area: under the file's lock,
// replaced atomically. Catalog: one commit by `by`, computed on Gitea's fresh
// head (a lost push computes again). The generation counts writes.
export async function changeCatalog<T>(area: string, f: (c: Catalog) => T, by: string, message: string): Promise<{ catalog: Catalog; result: T; commit?: string }> {
  const st = await storeOf(area)
  if (st.kind === 'broken') throw new RequestError(409, st.problem, { code: 'catalog-unavailable' })
  if (st.kind === 'cluster') { await refuseWrite(area, 'change node templates'); throw new Error('unreachable') }
  if (st.kind === 'catalog') {
    const m = await import('./catalog.ts')
    const r = await m.catalogFileCommit(st.ctx, CATALOG_FILE, (text, head) => {
      if (text === null) throw new RequestError(409, `the node catalog is unavailable, so it is not changed: ${CATALOG_FILE} is not in the catalog at ${head.slice(0, 12)}`, { code: 'catalog-unavailable' })
      const c = structuredClone(usable(parseText(text, CATALOG_FILE, CATALOG_FILE, { kind: 'catalog', repository: '', commit: head })))
      const result = f(c)
      c.generation += 1
      parseCatalog(JSON.parse(JSON.stringify(c)))
      return { text: textOf(c), result: { catalog: c, result } }
    }, by, message)
    return { ...r.result, commit: r.commit }
  }
  const file = catalogFile(area)
  await readArea(area) // initialize first if there is no file
  return withLock(file, async () => {
    const c = structuredClone(usable(await readArea(area)))
    const result = f(c)
    c.generation += 1
    parseCatalog(JSON.parse(JSON.stringify(c))) // what is written must read back
    await atomicWrite(file, textOf(c))
    return { catalog: c, result }
  }, { what: 'the node catalog' })
}
const change = changeCatalog

export const wrapCatalog = async <T>(f: () => Promise<T>): Promise<T> => {
  try { return await f() } catch (e) {
    if (e instanceof CatalogError) throw new RequestError(e.code === 'template-stale' || e.code === 'template-exists' || e.code === 'template-retired' ? 409 : e.code === 'template-unknown' ? 404 : 422, e.message, { code: e.code })
    throw e
  }
}
const wrap = wrapCatalog
const cfail = (code: string, message: string): never => { throw new CatalogError(code, message) }
const declared = (by: string | undefined) => { const b = by?.trim(); if (!b) return cfail('template-by', 'who makes the change is required (by)'); return b! }

export function templateIn(c: Catalog, id: string): NodeTemplate {
  return c.templates.find(t => t.id === id) ?? cfail('template-unknown', `the node catalog has no template "${id}"${c.deleted.some(d => d.id === id) ? ' (it was deleted)' : ''}`)
}

export async function createTemplate(area: string, id: string, content: TemplateContent, by: string): Promise<{ catalog: Catalog; template: NodeTemplate }> {
  await refuseWrite(area, 'create node templates')
  return wrap(async () => {
    const who = declared(by)
    if (!ID_PATTERN.test(id)) cfail('template-id', `template id "${id}" must match ${ID_PATTERN.source}`)
    const problems = contentProblems(content)
    if (problems.length) cfail('template-invalid', problems.join('; '))
    const r = await change(area, c => {
      if (c.templates.some(t => t.id === id)) cfail('template-exists', `template "${id}" exists; edit it instead`)
      if (c.deleted.some(d => d.id === id)) cfail('template-retired', `template id "${id}" was used by a deleted template; ids are not reused, so nodes made from it keep meaning one thing`)
      const t: NodeTemplate = { id, revision: 1, ...contentOf(content), updated: now(), by: who }
      c.templates.push(t)
      return t
    }, who, `Create node template ${id}`)
    return { catalog: r.catalog, template: r.result }
  })
}

// An edit based on revision `expectRevision`. Content that is the same as
// stored changes nothing (not even the revision).
export async function updateTemplate(area: string, id: string, content: TemplateContent, expectRevision: number, by: string): Promise<{ catalog: Catalog; template: NodeTemplate; changed: boolean }> {
  await refuseWrite(area, 'edit node templates')
  return wrap(async () => {
    const who = declared(by)
    const problems = contentProblems(content)
    if (problems.length) cfail('template-invalid', problems.join('; '))
    const read = usable(await readCatalog(area, { maxAgeMs: 0 }))
    const cur = templateIn(read, id)
    if (cur.revision === expectRevision && sameContent(cur, content)) return { catalog: read, template: cur, changed: false }
    const r = await change(area, c => {
      const t = templateIn(c, id)
      if (t.revision !== expectRevision) cfail('template-stale', `template "${id}" is at revision ${t.revision}, not ${expectRevision}: it changed since it was read. Read it again and redo the edit.`)
      Object.assign(t, contentOf(content), { revision: t.revision + 1, updated: now(), by: who })
      if (!content.appearance || !(content.appearance.icon || content.appearance.color)) delete t.appearance
      if (!contentOf(content).target) delete t.target
      if (!contentOf(content).expectations) delete t.expectations
      if (!contentOf(content).example) delete t.example
      if (!contentOf(content).knowledge) delete t.knowledge
      if (!contentOf(content).guide) delete t.guide
      return t
    }, who, `Edit node template ${id} (revision ${expectRevision + 1}, by hand)`)
    return { catalog: r.catalog, template: r.result, changed: true }
  })
}

export async function deleteTemplate(area: string, id: string, expectRevision: number, by: string): Promise<{ catalog: Catalog }> {
  await refuseWrite(area, 'delete node templates')
  return wrap(async () => {
    const who = declared(by)
    const r = await change(area, c => {
      const t = templateIn(c, id)
      if (t.revision !== expectRevision) cfail('template-stale', `template "${id}" is at revision ${t.revision}, not ${expectRevision}; read it again before deleting it`)
      c.templates = c.templates.filter(x => x.id !== id)
      c.deleted.push({ id, revision: t.revision, at: now(), by: who, ...(t.grounds?.length ? { grounds: t.grounds } : {}) })
    }, who, `Delete node template ${id} (revision ${expectRevision})`)
    return { catalog: r.catalog }
  })
}

export async function addExample(area: string, example: string, by: string, id?: string): Promise<{ catalog: Catalog; template: NodeTemplate }> {
  await refuseWrite(area, 'add examples as node templates')
  const content = EXAMPLES[example]
  if (!content) throw new RequestError(404, `no example "${example}" (examples: ${Object.keys(EXAMPLES).join(', ')})`)
  return createTemplate(area, id ?? example, content, by)
}

// ---- the owner's policy for the templates (use_braindump_more p3) ----------------------

// A new policy text based on revision `expectRevision` (0: there is none yet). The
// same text changes nothing. A ground names a braindump of the catalog, the commit it
// was read at (its present revision) and the passage, which must be in it there.
export async function setPolicy(area: string, o: { text: string; expectRevision: number; by: string; ground?: { braindump: string; commit: string; passage: string; note?: string } }): Promise<{ catalog: Catalog; changed: boolean }> {
  await refuseWrite(area, 'change the node policy')
  return wrap(async () => {
    const who = declared(o.by)
    const text = o.text.trim()
    if (!text) cfail('policy-invalid', 'the policy text is empty')
    let ground: PolicyGround | undefined
    if (o.ground) {
      const m = await import('./catalog.ts')
      const snap = await m.catalogSnapshot(await catalogContextOf(area), { maxAgeMs: 0, withText: true })
      const b = snap.braindumps.find(x => x.id === o.ground!.braindump)
      if (!b) cfail('policy-ground', `no braindump "${o.ground.braindump}" in the catalog`)
      const rev = b!.updated?.commit ?? ''
      if (!o.ground.commit || o.ground.commit.length < 7 || !rev.startsWith(o.ground.commit)) cfail('policy-ground', `braindump "${o.ground.braindump}" is at ${rev.slice(0, 7)}, not ${o.ground.commit}: read it again`)
      const squash = (x: string) => x.replace(/\s+/g, ' ').trim()
      if (!o.ground.passage.trim() || !squash(b!.text ?? '').includes(squash(o.ground.passage))) cfail('policy-ground', `the passage is not in braindump "${o.ground.braindump}" at ${rev.slice(0, 7)}: copy it exactly`)
      ground = { braindump: b!.id, commit: rev, passage: o.ground.passage.trim(), revision: 0, by: who, at: now(), ...(o.ground.note ? { note: o.ground.note } : {}) }
    }
    const read = usable(await readCatalog(area, { maxAgeMs: 0 }))
    if ((read.policy?.revision ?? 0) === o.expectRevision && read.policy?.text === text && !ground) return { catalog: read, changed: false }
    const r = await change(area, c => {
      const had = c.policy?.revision ?? 0
      if (had !== o.expectRevision) cfail('template-stale', `the node policy is at revision ${had}, not ${o.expectRevision}: it changed since it was read. Read it again (agdev core nodes policy).`)
      const revision = c.policy && c.policy.text === text ? c.policy.revision : had + 1
      const grounds = [...(c.policy?.grounds ?? []), ...(ground ? [{ ...ground, revision }] : [])]
      c.policy = { revision, text, updated: revision === had ? c.policy!.updated : now(), by: revision === had ? c.policy!.by : who, ...(grounds.length ? { grounds } : {}) }
    }, who, `Node policy revision ${o.expectRevision + 1}${ground ? ` from braindump ${ground.braindump} at ${ground.commit.slice(0, 7)}` : ''}`)
    return { catalog: r.catalog, changed: true }
  })
}

// ---- the owner's tag definitions (use_braindump_more p4) ------------------------------

// A tag's wording by hand, based on revision `expectRevision` (0: the key has WFE's
// default wording, or is new). The same content changes nothing. Adoption from a
// braindump goes through server/nodeProposals.ts and records its ground.
export async function setTag(area: string, o: { key: string; content: TagContent; expectRevision: number; by: string }): Promise<{ catalog: Catalog; changed: boolean; tag: CatalogTag }> {
  await refuseWrite(area, 'change tag definitions')
  return wrap(async () => {
    const who = declared(o.by)
    const p = tagProblems(o.key, o.content)
    if (p.length) cfail('tag-invalid', p.join('; '))
    const content = tagContentOf(o.key, o.content)
    const read = usable(await readCatalog(area, { maxAgeMs: 0 }))
    const cur = read.tags?.find(t => t.key === o.key)
    if ((cur?.revision ?? 0) === o.expectRevision && cur && cur.label === content.label && cur.about === content.about && cur.meaning === content.meaning) return { catalog: read, changed: false, tag: cur }
    const r = await change(area, c => applyTag(c, o.key, content, o.expectRevision, who, now()), who, `Tag ${o.key} revision ${o.expectRevision + 1} (by hand)`)
    return { catalog: r.catalog, changed: true, tag: r.result }
  })
}
// The change itself, in a catalog being written: the stale check and the next revision.
export function applyTag(c: Catalog, key: string, content: TagContent, expectRevision: number, by: string, at: string, ground?: PolicyGround): CatalogTag {
  const tags = c.tags ?? (c.tags = [])
  const t = tags.find(x => x.key === key)
  const had = t?.revision ?? 0
  if (had !== expectRevision) cfail('template-stale', `tag "${key}" is at revision ${had}, not ${expectRevision}: it changed since it was read. Read it again (agdev core nodes tags).`)
  const next = had + 1
  if (ground) for (const g of t?.grounds ?? []) if (g.braindump === ground.braindump && !g.replaced) g.replaced = { at, by, revision: next }
  const grounds = [...(t?.grounds ?? []), ...(ground ? [{ ...ground, revision: next }] : [])]
  const rec: CatalogTag = { key, revision: next, ...content, updated: at, by, ...(grounds.length ? { grounds } : {}) }
  if (t) Object.assign(t, rec); else tags.push(rec)
  return t ?? rec
}

// ---- run snapshots ---------------------------------------------------------------

// What a new run is given: the catalog as it is now, as the file to write
// into the run folder and the facts run.json records (docs/node-catalog.md).
// The catalog provider's snapshot names the catalog commit it was read at.
export async function snapshotForRun(area: string): Promise<{ state: 'supplied'; text: string; sha256: string; snapshot: CatalogSnapshot; stale?: boolean } | { state: 'unavailable'; problem: string }> {
  const r = await readCatalog(area, { maxAgeMs: 0 })
  if (r.state !== 'ok') return { state: 'unavailable', problem: r.problem }
  const snapshot = snapshotOf(r.catalog, now(), r.source.kind === 'area' ? undefined : r.source)
  // general_workflow p1: the fragments, expanded with these same templates.
  const sw = await import('./sharedWorkflows.ts')
  const sh = await sw.readShared({ area, maxAgeMs: 0 }).catch(() => null)
  if (sh?.state === 'ok' && sh.fragments.length) {
    const { expandGraph } = await import('../shared/sharedWorkflow.ts')
    const lib = { templates: new Map(r.catalog.templates.map(t => [t.id, t])), fragments: new Map(sh.fragments.map(f => [f.id, f])) }
    snapshot.fragments = sh.fragments.flatMap(f => { const problems: string[] = []; const g = expandGraph(f, lib, problems); return problems.length ? [] : [{ id: f.id, revision: f.revision, name: f.name, intent: f.intent, entry: g.entry!, exit: g.exit!, nodes: g.nodes, edges: g.edges }] })
  }
  const text = `${JSON.stringify(snapshot, null, 2)}\n`
  return { state: 'supplied', text, sha256: sha256(text), snapshot, ...(r.refresh?.stale ? { stale: true } : {}) }
}


// ---- instantiation into files ----------------------------------------------------------

type Source = Pick<NodeTemplate, 'id' | 'revision'> & TemplateContent

// A template into a workflow text (a saved workflow or a draft of a run
// revision): the same model operation as the browser's, written back with
// the editor's YAML round trip so the rest of the file stays as it was.
export function instantiateText(text: string, t: Source, o: InstantiateOptions): { text: string; node: string } {
  const parsed = parseWorkflow(text)
  if (!parsed.ok) throw new RequestError(409, `the definition cannot be read: ${parsed.problem.message}`)
  try {
    const r = instantiate(parsed.model, t, o)
    return { text: renderWorkflow(parsed.doc, r.workflow), node: r.node }
  } catch (e) {
    if (e instanceof CatalogError) throw new RequestError(422, e.message, { code: e.code })
    throw e
  }
}

// A template of the area's catalog into a workflow of a workspace
// (devdocs/workflows/<file>).
export async function instantiateIntoWorkflow(area: string, ws: Workspace, file: string, templateId: string, o: InstantiateOptions): Promise<{ file: string; node: string; template: NodeTemplate; rev: string }> {
  const t = await wrap(async () => templateIn(usable(await readCatalog(area)), templateId))
  const read = await ws.workflowResponse(file)
  if (read.text === null || !read.workflow) throw new RequestError(409, `${WORKFLOWS_DIR}/${file} cannot be read: ${read.problem?.message ?? 'missing'}`)
  const r = instantiateText(read.text, t, o)
  const parsed = parseWorkflow(r.text)
  const saved = await ws.saveWorkflow(file, (parsed as { model: Parameters<Workspace['saveWorkflow']>[1] }).model)
  return { file, node: r.node, template: t, rev: saved.rev }
}


// ---- import of an area's file into the catalog repository (bd-to-wfnode p1) ---------------

// What an import compares: every record as the area holds it (content, revision,
// author, time) and the retired ids. Grounds and origin are the catalog's own.
const comparable = (c: Catalog) => canonicalJson({
  templates: c.templates.map(t => ({ id: t.id, revision: t.revision, ...contentOf(t), updated: t.updated, by: t.by })).sort((a, b) => a.id.localeCompare(b.id)),
  deleted: c.deleted.map(d => ({ id: d.id, revision: d.revision, at: d.at, by: d.by })).sort((a, b) => a.id.localeCompare(b.id)),
})
export interface ImportResult { ok: true; message: string; commit: string; changed: boolean; switched: boolean; generation: number; templates: number; sha256: string; backup?: string }

// Moves <area>/node-catalog.json into the catalog repository, against a known
// source generation and destination head, then switches the reader. Under the
// area file's lock for the whole operation, so no area write lands meanwhile.
// - absent in the catalog: written as one commit (generation and records as they are,
//   each template's origin `area-import`), when the head is the one expected;
// - present and holding the same records: nothing is written (a repeated or resumed
//   import converges);
// - present and different: refused; neither side is overwritten.
// The reader switches (catalog.json "nodes": "catalog") only after the readback from
// Gitea equals the area's records.
export async function importAreaCatalog(area: string, o: { expectGeneration: number; expectHead?: string; by: string; switchReader?: boolean }): Promise<ImportResult> {
  const who = declared(o.by)
  await refuseWrite(area, 'import node templates')
  const file = catalogFile(area)
  const ctx = await catalogContextOf(area)
  const m = await import('./catalog.ts')
  if (!await m.loadCatalogSetting(area)) throw new RequestError(404, 'this installation has no catalog (catalog.json); there is nowhere to import to')
  return withLock(file, async () => {
    const text = await readTextOrNull(file)
    if (text === null) throw new RequestError(404, `there is no ${file} to import`)
    const area0 = parseText(text, file, CATALOG_FILE, { kind: 'area' })
    if (area0.state !== 'ok') throw new RequestError(409, `the area's catalog cannot be read, so nothing is imported: ${area0.problem}`)
    const src = area0.catalog
    if (src.generation !== o.expectGeneration) throw new RequestError(409, `the area's catalog is at generation ${src.generation}, not ${o.expectGeneration}: it changed since you inventoried it. Inventory it again.`, { code: 'stale' })
    const hash = sha256(text)
    const at = now()
    const r = await m.catalogFileCommit(ctx, CATALOG_FILE, (cur, head) => {
      if (cur !== null) {
        const dest = parseText(cur, CATALOG_FILE, CATALOG_FILE, { kind: 'catalog', repository: '', commit: head })
        if (dest.state !== 'ok') throw new RequestError(409, `the catalog already has a ${CATALOG_FILE} that cannot be read (${dest.problem}); nothing is overwritten`)
        if (comparable(dest.catalog) !== comparable(src)) throw new RequestError(409, `the catalog's ${CATALOG_FILE} (generation ${dest.catalog.generation}) differs from the area's (generation ${src.generation}): one side was edited after an import. Nothing is overwritten; compare them by hand.`, { code: 'diverged' })
        return { text: cur, result: dest.catalog }
      }
      if (o.expectHead && !head.startsWith(o.expectHead)) throw new RequestError(409, `the catalog is at ${head.slice(0, 12)}, not ${o.expectHead}: it moved since you looked. Look again and import against the new head.`, { code: 'stale' })
      const c: Catalog = { ...structuredClone(src), imported: { from: `operating area ${CATALOG_FILE}`, generation: src.generation, sha256: hash, at, by: who } }
      for (const t of c.templates) t.origin = { kind: 'area-import', generation: src.generation, at, by: who }
      parseCatalog(JSON.parse(JSON.stringify(c)))
      return { text: textOf(c), result: c }
    }, who, `Import the node templates from the operating area (generation ${src.generation}, ${src.templates.length} templates, ${src.deleted.length} retired)`)
    // The readback: Gitea's file, fetched again, against the area's records.
    const back = await readFromCatalog(ctx, 0)
    if (back.state !== 'ok') throw new RequestError(502, `the import was pushed (${r.commit.slice(0, 12)}) but cannot be read back: ${back.problem}; the reader is not switched`)
    if (comparable(back.catalog) !== comparable(src)) throw new RequestError(409, `the readback at ${r.commit.slice(0, 12)} differs from the area's records; the reader is not switched`)
    let switched = false
    if (o.switchReader !== false) {
      const sf = join(area, 'catalog.json')
      const setting = JSON.parse(await readFile(sf, 'utf8')) as Record<string, unknown>
      if (setting.nodes !== 'catalog') { setting.nodes = 'catalog'; await atomicWrite(sf, `${JSON.stringify(setting, null, 2)}\n`); switched = true }
    }
    return { ok: true as const, message: `${r.changed ? `Imported ${src.templates.length} templates (generation ${src.generation}) as ${r.commit.slice(0, 12)}` : `The catalog already holds the area's ${src.templates.length} templates (generation ${src.generation}) at ${r.commit.slice(0, 12)}; nothing was written`}. Readback equal.${switched ? ' The node templates are now read and written in the catalog; the area file is kept as it was and no longer used.' : ''}`,
      commit: r.commit, changed: r.changed, switched, generation: src.generation, templates: src.templates.length, sha256: hash }
  }, { what: 'the node catalog' })
}


// ---- choosing the provider of a child (bd-to-wfnode p2) ---------------------------------

export interface ProviderChange { ok: true; provider: NodeProvider; switched: boolean; message: string; preview?: { source: NodeSource; generation: number; templates: { id: string; revision: number }[]; stale: boolean; compared: { id: string; here: number | null; there: number | null; same: boolean }[] }; areaSha256?: string }

// Shows (preview) or sets which provider this installation reads. To the cluster:
// the parent's file is read and validated first, against the area file's digest the
// operator saw; the area file stays as it was, for a rollback. To the area: "nodes" is
// removed. The catalog provider is set by agdev core nodes import, not here.
export async function setNodeProvider(area: string, to: 'cluster' | 'area', o: { preview?: boolean; expectAreaSha256?: string; by: string }): Promise<ProviderChange> {
  declared(o.by)
  const m = await import('./catalog.ts')
  const sf = join(area, 'catalog.json')
  const setting = await m.loadCatalogSetting(area)
  if (!setting) throw new RequestError(404, 'this installation has no catalog (catalog.json)')
  const cur = await nodeProvider(area)
  if (cur === 'catalog') throw new RequestError(409, 'this installation keeps its own node templates in its catalog repository ("nodes": "catalog"); it is a writer, not a child reader')
  const areaText = await readTextOrNull(catalogFile(area))
  const areaSha = areaText === null ? undefined : sha256(areaText)
  if (to === 'area') {
    if (o.preview || cur === 'area') return { ok: true, provider: cur, switched: false, message: cur === 'area' ? `This installation reads ${catalogFile(area)} already.` : `Would read ${catalogFile(area)} again (sha256 ${areaSha?.slice(0, 12) ?? 'absent'}).`, ...(areaSha ? { areaSha256: areaSha } : {}) }
    const raw = JSON.parse(await readFile(sf, 'utf8')) as Record<string, unknown>
    delete raw.nodes
    await atomicWrite(sf, `${JSON.stringify(raw, null, 2)}\n`)
    return { ok: true, provider: 'area', switched: true, message: `This installation reads ${catalogFile(area)} again.`, ...(areaSha ? { areaSha256: areaSha } : {}) }
  }
  if (!setting.cluster) throw new RequestError(409, 'this installation reads no cluster catalog: set it first (agdev core catalog cluster use <url>)')
  const there = await readFromCluster(area, await catalogContextOf(area), 0)
  if (there.state !== 'ok') throw new RequestError(409, `the parent's node templates cannot be used, so nothing is switched: ${there.problem}`, { code: 'catalog-unavailable' })
  if (there.refresh?.stale) throw new RequestError(409, `the parent could not be reached (${there.refresh.attempt.problem}); a switch is made only against a fresh read`, { code: 'stale' })
  const here = areaText === null ? null : parseText(areaText, catalogFile(area), CATALOG_FILE, { kind: 'area' })
  const hereT = here?.state === 'ok' ? here.catalog.templates : []
  const ids = [...new Set([...hereT.map(t => t.id), ...there.catalog.templates.map(t => t.id)])].sort()
  const compared = ids.map(id => { const a = hereT.find(t => t.id === id), b = there.catalog.templates.find(t => t.id === id); return { id, here: a?.revision ?? null, there: b?.revision ?? null, same: !!a && !!b && a.revision === b.revision && sameContent(a, b) } })
  const preview = { source: there.source, generation: there.catalog.generation, templates: there.catalog.templates.map(t => ({ id: t.id, revision: t.revision })), stale: false, compared }
  const head = `The parent's templates at ${sourceLineOf(there.source)}: generation ${there.catalog.generation}, ${there.catalog.templates.length} templates.`
  if (o.preview || cur === 'cluster') return { ok: true, provider: cur, switched: false, message: cur === 'cluster' ? `${head} This installation reads them already.` : `${head} Not switched (preview). The area file's sha256 is ${areaSha ?? 'absent'}.`, preview, ...(areaSha ? { areaSha256: areaSha } : {}) }
  if (!o.expectAreaSha256) throw new RequestError(400, `--expect-area-sha256 is required: the digest of ${catalogFile(area)} you saved (now ${areaSha ?? 'absent'})`)
  if (o.expectAreaSha256 !== areaSha) throw new RequestError(409, `${catalogFile(area)} is now ${areaSha ?? 'absent'}, not ${o.expectAreaSha256}: it changed since you saved it. Inventory it again.`, { code: 'stale' })
  const raw = JSON.parse(await readFile(sf, 'utf8')) as Record<string, unknown>
  raw.nodes = 'cluster'
  await atomicWrite(sf, `${JSON.stringify(raw, null, 2)}\n`)
  return { ok: true, provider: 'cluster', switched: true, message: `${head} This installation now reads them; its area file is kept as it was (sha256 ${areaSha?.slice(0, 12) ?? 'absent'}) and no longer read. To go back: agdev core nodes provider area.`, preview, ...(areaSha ? { areaSha256: areaSha } : {}) }
}
const sourceLineOf = (s: NodeSource) => s.kind === 'cluster' ? `${s.repository} (${s.branch}) ${s.commit.slice(0, 12)}` : s.kind === 'catalog' ? `${s.repository} ${s.commit.slice(0, 12)}` : 'the area file'
