// Published shared workflows and fragments, imported into this installation's own store
// (general_workflow p5; docs/shared-workflows.md *Importing someone's workflows*).
//
// A public catalog may hold workflow-examples/<id>.yaml and workflow-examples/fragments/<id>.yaml
// (ag.workflow-example.v1; agdev docs/external-publication.md): the publisher's shared workflow
// or fragment without grounds, with what it requires (node templates and fragments, each also
// published). The style import reads them at the same commit as node-examples/ and shows each
// against the importer's store. Reading adopts nothing.
//
// An adoption is one putShared (server/sharedWorkflows.ts): the importer's own revision 1 (or the
// next one, for an upstream change or a revision of a workflow of the same id) with
// `origin: [{kind: external, repository, commit, id, revision}]` and no origin of the publisher (its texts stay its own).
// What it requires is adopted with it in the same decision, first: the templates through the node
// example adoption (server/nodeExamples.ts decideExample), the fragments by this module. A required
// template the importer adopted under another id is followed (the references are rewritten); one
// the importer skipped, or one that collides with a template of its own, leaves the example
// unadoptable and says which. From then on the workflow is the importer's: an upstream change is a
// difference in the next preview, never applied by itself.
//
// double_layer_network p5: a catalog its reader may read in full (the owner's own catalog of another
// installation, on the LAN) is also read as it is kept, `whole`: workflows/<id>.yaml and
// workflows/fragments/<id>.yaml as stored (grounds and origin left home, the braindump passages of the
// origin given as `cited`), with `requires` worked out as the publisher would (every template and
// fragment it names, at the revision that catalog has at that commit). Everything after the reading is
// the same: states, plan, adoption, origin {repository, commit}.
import { join } from 'node:path'
import { parse as parseYaml, stringify } from 'yaml'
import { externalOf, FRAGMENTS_DIR, SHARED_DIR, SHARED_WORKFLOW_SCHEMA, sharedFromData, type SharedDef } from '../shared/sharedWorkflow.ts'
import { lineDiff, sameContent, type Catalog } from '../shared/nodeCatalog.ts'
import { COMMIT_PATTERN } from '../shared/catalog.ts'
import { ID_PATTERN } from '../shared/model.ts'
import { atomicWrite, readTextOrNull } from './files.ts'
import { withLock } from './lock.ts'
import { RequestError } from './workspace.ts'
import type { CatalogContext } from './catalog.ts'
import { type Kind, type Requirement, type WithIt, type WorkflowExample, type WorkflowExampleView } from '../shared/views/workflowExamples.ts'
export { type Requirement, type WithIt, type WorkflowExample, type WorkflowExampleState, type WorkflowExampleView } from '../shared/views/workflowExamples.ts'

export const WORKFLOW_EXAMPLE_SCHEMA = 'ag.workflow-example.v1'
export const WORKFLOW_EXAMPLES_DIR = 'workflow-examples'
// How a catalog is read: its published examples, or (double_layer_network p5) as its owner keeps it.
export type ExampleReading = 'published' | 'whole'
const pathOf = (kind: Kind, id: string) => `${WORKFLOW_EXAMPLES_DIR}/${kind === 'fragment' ? 'fragments/' : ''}${id}.yaml`
const storePath = (kind: Kind, id: string) => `${kind === 'fragment' ? FRAGMENTS_DIR : SHARED_DIR}/${id}.yaml`
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const now = () => new Date().toISOString()


// ---- reading -------------------------------------------------------------------------------

export function parseWorkflowExample(path: string, text: string): WorkflowExample {
  let raw: unknown
  try { raw = parseYaml(text) } catch (e) { throw new Error(`not YAML (${(e as Error).message})`) }
  if (!isObj(raw) || raw.schema !== WORKFLOW_EXAMPLE_SCHEMA) throw new Error(`not ${WORKFLOW_EXAMPLE_SCHEMA}`)
  const kind = raw.kind === 'fragment' ? 'fragment' : raw.kind === 'workflow' ? 'workflow' : null
  if (!kind) throw new Error('kind is workflow or fragment')
  const id = String(raw.id ?? '')
  if (!ID_PATTERN.test(id)) throw new Error(`"${id}" is not an id`)
  if (path !== pathOf(kind, id)) throw new Error(`the file of ${kind} "${id}" is ${pathOf(kind, id)}, not ${path}`)
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 1) throw new Error('revision must be a positive integer')
  if (!isObj(raw.definition)) throw new Error('definition is missing')
  const definition = { ...raw.definition }
  delete definition.grounds; delete definition.origin
  if (definition.id !== id || definition.revision !== raw.revision) throw new Error('the definition names another id or revision')
  const { def, issues } = sharedFromData(definition, kind, storePath(kind, id))
  if (issues.length) throw new Error(issues.map(i => `${i.path}: ${i.message}`).join('; '))
  const req = isObj(raw.requires) ? raw.requires : {}
  const list = (v: unknown): Requirement[] => Array.isArray(v) ? v.filter(isObj).map(x => ({ id: String(x.id ?? ''), revision: Number(x.revision) })).filter(x => ID_PATTERN.test(x.id) && Number.isInteger(x.revision)) : []
  const cited = Array.isArray(raw.cited) ? raw.cited.filter(isObj).map(c => ({ braindump: String(c.braindump ?? ''), passage: String(c.passage ?? '') })) : undefined
  return { path, kind, id, revision: raw.revision, requires: { templates: list(req.templates), fragments: list(req.fragments) }, ...(cited?.length ? { cited } : {}), definition, def }
}

export async function workflowExamplesAt(mirror: string, commit: string, reading: ExampleReading = 'published'): Promise<(WorkflowExample | { path: string; problem: string })[]> {
  const { git } = await import('./git.ts')
  const { fileAt } = await import('./nodeExamples.ts')
  if (reading === 'whole') return wholeAt(mirror, commit)
  const ls = await git(mirror, ['ls-tree', '-r', '-z', '--name-only', commit, '--', WORKFLOW_EXAMPLES_DIR])
  if (ls.code !== 0) return []
  const names = ls.stdout.split('\0').filter(n => /\.ya?ml$/.test(n)).sort()
  return Promise.all(names.map(async path => {
    try { return parseWorkflowExample(path, await fileAt(mirror, commit, path) ?? '') } catch (e) { return { path, problem: (e as Error).message } }
  }))
}

// double_layer_network p5: the shared workflows and fragments of a catalog as its owner keeps them.
async function wholeAt(mirror: string, commit: string): Promise<(WorkflowExample | { path: string; problem: string })[]> {
  const { git } = await import('./git.ts')
  const { fileAt } = await import('./nodeExamples.ts')
  const ls = await git(mirror, ['ls-tree', '-r', '-z', '--name-only', commit, '--', SHARED_DIR])
  if (ls.code !== 0) return []
  const names = ls.stdout.split('\0').filter(n => /\.ya?ml$/.test(n)).sort()
  const texts = new Map(await Promise.all(names.map(async n => [n, (await fileAt(mirror, commit, n)) ?? ''] as const)))
  const templates = new Map<string, number>()
  try { for (const t of (JSON.parse((await fileAt(mirror, commit, 'node-catalog.json')) ?? '{}') as { templates?: { id?: unknown; revision?: unknown }[] }).templates ?? []) if (typeof t.id === 'string' && typeof t.revision === 'number') templates.set(t.id, t.revision) } catch { /* no templates: each requirement is a problem */ }
  const fragments = new Map<string, number>()
  for (const [n, t] of texts) if (n.startsWith(`${FRAGMENTS_DIR}/`)) try { const r = parseYaml(t) as Record<string, unknown>; if (typeof r?.id === 'string' && typeof r.revision === 'number') fragments.set(r.id, r.revision) } catch { /* reported with its file */ }
  return names.map(path => { try { return parseKept(path, texts.get(path)!, templates, fragments) } catch (e) { return { path, problem: (e as Error).message } } })
}
function parseKept(path: string, text: string, templates: Map<string, number>, fragments: Map<string, number>): WorkflowExample {
  const depth = path.split('/').length
  const kind: Kind | null = path.startsWith(`${FRAGMENTS_DIR}/`) && depth === 3 ? 'fragment' : depth === 2 ? 'workflow' : null
  if (!kind) throw new Error(`not a shared workflow (${SHARED_DIR}/<id>.yaml) or fragment (${FRAGMENTS_DIR}/<id>.yaml)`)
  let raw: unknown
  try { raw = parseYaml(text) } catch (e) { throw new Error(`not YAML (${(e as Error).message})`) }
  if (!isObj(raw) || raw.schema !== SHARED_WORKFLOW_SCHEMA) throw new Error(`not ${SHARED_WORKFLOW_SCHEMA}`)
  const id = String(raw.id ?? '')
  if (!ID_PATTERN.test(id)) throw new Error(`"${id}" is not an id`)
  if (path !== storePath(kind, id)) throw new Error(`the file of ${kind} "${id}" is ${storePath(kind, id)}, not ${path}`)
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 1) throw new Error('revision must be a positive integer')
  const origin = Array.isArray(raw.origin) ? raw.origin.filter(isObj) : []
  const cited = origin.filter(o => o.kind === 'braindump' && typeof o.braindump === 'string').map(o => ({ braindump: String(o.braindump), passage: String(o.passage ?? '') }))
  const definition = { ...raw }
  delete definition.grounds; delete definition.origin
  const { def, issues } = sharedFromData(definition, kind, path)
  if (issues.length) throw new Error(issues.map(i => `${i.path}: ${i.message}`).join('; '))
  // What it names, as the publisher works it out (install/agdev-external-publish named_by).
  const t = new Set<string>(), f = new Set<string>()
  const walk = (n: unknown) => {
    if (!isObj(n)) return
    if (typeof n.template === 'string') t.add(n.template)
    if (typeof n.fragment === 'string') f.add(n.fragment)
    if (isObj(n.replace)) for (const r of Object.values(n.replace)) walk(r)
  }
  for (const n of Object.values(isObj(definition.nodes) ? definition.nodes : {})) walk(n)
  const need = (m: Map<string, number>, what: string) => (id: string): Requirement => {
    const revision = m.get(id)
    if (revision === undefined) throw new Error(`it names ${what} ${id}, which this catalog does not have at this commit`)
    return { id, revision }
  }
  return { path, kind, id, revision: raw.revision, requires: { templates: [...t].sort().map(need(templates, 'node template')), fragments: [...f].sort().map(need(fragments, 'fragment')) }, ...(cited.length ? { cited } : {}), definition, def }
}

// ---- skipping (local, not a commit) --------------------------------------------------------------

interface Skip { repository: string; commit: string; kind: Kind; id: string; revision: number; by: string; at: string }
const skipFile = (area: string) => join(area, '.local', 'workflow-example-skips.json')
async function skipsOf(area: string): Promise<Skip[]> {
  try { return (JSON.parse((await readTextOrNull(skipFile(area))) ?? '{}') as { skips?: Skip[] }).skips ?? [] } catch { return [] }
}

// ---- against the importer's store --------------------------------------------------------------

interface Store { workflows: SharedDef[]; fragments: SharedDef[]; writable: boolean; problem?: string }
interface Ctx { url: string; examples: Map<string, WorkflowExample>; nodeExamples: Map<string, import('./nodeExamples.ts').PublicExample>; catalog: Catalog | null; nodeSkips: { repository: string; template: string; revision: number }[]; skips: Skip[]; store: Store }
const key = (kind: Kind, id: string) => `${kind}:${id}`
// The same definition, whatever its revision, grounds, origin and comments.
const canon = (d: SharedDef) => JSON.stringify(['name', 'scope', 'intent', 'serves', 'documentation', 'intake', 'parameters', 'guides', 'execution', 'nodes', 'edges', 'entry', 'exit'].map(k => (d as unknown as Record<string, unknown>)[k] ?? null))
const sameDef = (a: SharedDef, b: SharedDef) => canon(a) === canon(b)
const fromHere = (d: SharedDef, url: string, id: string) => externalOf(d)?.repository === url && externalOf(d)?.id === id

// How one required template is had here: followed (adopted earlier, maybe under another id), the
// same template of the same id, adopted with it now, or a reason it cannot be.
async function templatePlan(c: Ctx, r: Requirement): Promise<WithIt | string> {
  const nx = c.nodeExamples.get(r.id)
  if (!c.catalog) return `your node templates cannot be read now`
  const { adoptedOf } = await import('./nodeExamples.ts')
  const mine = adoptedOf(c.catalog, c.url, r.id)
  if (mine) return { kind: 'template', id: r.id, revision: r.revision, as: mine.t.id, how: 'follow' }
  const t = c.catalog.templates.find(x => x.id === r.id)
  if (t && nx && sameContent(t, nx.content)) return { kind: 'template', id: r.id, revision: r.revision, as: t.id, how: 'same' }
  if (!nx) return t ? { kind: 'template', id: r.id, revision: r.revision, as: t.id, how: 'same' } : `it requires node template ${r.id}, which the publisher does not publish and you do not have`
  if (c.nodeSkips.some(s => s.repository === c.url && s.template === r.id && s.revision === nx.revision)) return `you skipped node template ${r.id} r${nx.revision}: adopt it (Node examples), or this cannot be adopted`
  if (c.catalog.deleted.some(d => d.id === r.id)) return `node template ${r.id}: the id was retired here; adopt that example under another id first (Node examples)`
  if (t) return `you have a node template ${r.id} of your own that differs from theirs: decide that node example first (revise yours with it, or adopt it under another id)`
  return { kind: 'template', id: r.id, revision: r.revision, as: r.id, how: 'adopt' }
}
// How one required fragment is had here (and, for a new one, its own requirements first).
async function fragmentPlan(c: Ctx, r: Requirement, stack: string[]): Promise<WithIt[] | string> {
  const x = c.examples.get(key('fragment', r.id))
  const mine = c.store.fragments.find(d => fromHere(d, c.url, r.id))
  if (mine) return [{ kind: 'fragment', id: r.id, revision: r.revision, as: mine.id, how: 'follow' }]
  if (!x) return c.store.fragments.some(d => d.id === r.id) ? [{ kind: 'fragment', id: r.id, revision: r.revision, as: r.id, how: 'same' }] : `it requires fragment ${r.id}, which the publisher does not publish and you do not have`
  if (c.skips.some(s => s.repository === c.url && s.kind === 'fragment' && s.id === r.id && s.revision === x.revision)) return `you skipped fragment ${r.id} r${x.revision}: adopt it first, or this cannot be adopted`
  const own = c.store.fragments.find(d => d.id === r.id)
  if (own && sameDef(own, x.def)) return [{ kind: 'fragment', id: r.id, revision: r.revision, as: own.id, how: 'same' }]
  if (own) return `you have a fragment ${r.id} of your own: decide the example ${r.id} first (adopt it as a revision of yours, or under another id)`
  if (stack.includes(r.id)) return `fragment ${[...stack, r.id].join(' → ')} contains itself`
  const sub = await plan(c, x, [...stack, r.id])
  if (typeof sub === 'string') return `fragment ${r.id}: ${sub}`
  return [...sub, { kind: 'fragment', id: r.id, revision: x.revision, as: r.id, how: 'adopt' }]
}
async function plan(c: Ctx, x: WorkflowExample, stack: string[] = []): Promise<WithIt[] | string> {
  const out: WithIt[] = []
  for (const r of x.requires.templates) { const p = await templatePlan(c, r); if (typeof p === 'string') return p; if (!out.some(o => o.kind === 'template' && o.id === p.id)) out.push(p) }
  for (const r of x.requires.fragments) { const p = await fragmentPlan(c, r, stack); if (typeof p === 'string') return p; for (const q of p) if (!out.some(o => o.kind === q.kind && o.id === q.id)) out.push(q) }
  return out
}

// The file an adoption writes: the published definition with the importer's revision, the origin,
// and the references to templates and fragments rewritten to the local ids.
export function adoptedText(x: WorkflowExample, o: { id: string; revision: number; commit: string; url: string; withIt: WithIt[]; by?: string; adapted?: boolean }): string {
  const d = structuredClone(x.definition)
  const tmap = new Map(o.withIt.filter(w => w.kind === 'template').map(w => [w.id, w.as]))
  const fmap = new Map(o.withIt.filter(w => w.kind === 'fragment').map(w => [w.id, w.as]))
  const fix = (n: unknown) => {
    if (!isObj(n)) return
    if (typeof n.template === 'string' && tmap.has(n.template)) n.template = tmap.get(n.template)
    if (typeof n.fragment === 'string' && fmap.has(n.fragment)) n.fragment = fmap.get(n.fragment)
    if (isObj(n.replace)) for (const r of Object.values(n.replace)) fix(r)
  }
  for (const n of Object.values(isObj(d.nodes) ? d.nodes : {})) fix(n)
  const { schema: _s, id: _i, revision: _r, ...rest } = d
  const body = { schema: SHARED_WORKFLOW_SCHEMA, id: o.id, ...(typeof rest.name === 'string' ? { name: rest.name } : {}), revision: o.revision, origin: [{ kind: 'external', repository: o.url, commit: o.commit, id: x.id, revision: x.revision, ...(o.adapted ? { adapted: true } : {}), ...(o.by ? { by: o.by, at: now() } : {}) }], ...Object.fromEntries(Object.entries(rest).filter(([k]) => k !== 'name')) }
  const head = `# ${x.kind === 'fragment' ? 'A fragment' : 'A shared workflow'} adopted from ${o.url.replace(/\.git$/, '')} (${x.path} r${x.revision} at ${o.commit.slice(0, 7)}).\n# It is this installation's own: an upstream change is shown on the Catalog page and changes nothing by itself.\n`
  return head + stringify(body, { lineWidth: 0 })
}
const comparable = (t: string) => t.split('\n').filter(l => !l.startsWith('#')).join('\n').replace(/\n+$/, '')
const stripVolatile = (t: string) => comparable(t).replace(/^ {2,4}(by|at|commit): .*\n/gm, '')

async function context(area: string, url: string, mirror: string, commit: string, how: ExampleReading = 'published'): Promise<Ctx & { found: (WorkflowExample | { path: string; problem: string })[] }> {
  const ex = await import('./nodeExamples.ts')
  const found = await workflowExamplesAt(mirror, commit, how)
  const examples = new Map(found.filter((x): x is WorkflowExample => !('problem' in x)).map(x => [key(x.kind, x.id), x]))
  const nodeExamples = new Map((await ex.examplesAt(mirror, commit, how)).filter((x): x is import('./nodeExamples.ts').PublicExample => !('problem' in x)).map(x => [x.template, x]))
  const nc = await import('./nodeCatalog.ts')
  const read = await nc.readCatalog(area, { maxAgeMs: 0 }).catch(e => ({ state: 'unavailable' as const, problem: (e as Error).message }))
  const sw = await import('./sharedWorkflows.ts')
  const reading = await sw.readShared({ area, maxAgeMs: 0 })
  const store: Store = reading.state === 'ok' ? { workflows: reading.workflows, fragments: reading.fragments, writable: reading.source.kind !== 'cluster' } : { workflows: [], fragments: [], writable: false, problem: reading.problem }
  if (reading.state === 'ok' && reading.source.kind === 'cluster') store.problem = 'this installation reads its parent\'s shared workflows: adopt examples on the parent installation, where they live'
  const nodeSkips = await ex.skipsOf(area)
  return { url, examples, nodeExamples, catalog: read.state === 'ok' ? read.catalog : null, nodeSkips, skips: await skipsOf(area), store, found }
}

export async function workflowExampleViews(area: string, url: string, mirror: string, commit: string, how: ExampleReading = 'published'): Promise<{ examples: WorkflowExampleView[]; problem?: string }> {
  const c = await context(area, url, mirror, commit, how)
  const out: WorkflowExampleView[] = []
  for (const f of c.found) {
    if ('problem' in f) { out.push({ path: f.path, kind: f.path.includes('/fragments/') ? 'fragment' : 'workflow', id: f.path.replace(/^.*\/|\.ya?ml$/g, ''), revision: 0, name: '', intent: '', problem: f.problem }); continue }
    out.push(await viewOf(c, f, commit))
  }
  return { examples: out, ...(c.store.problem ? { problem: c.store.problem } : {}) }
}

async function viewOf(c: Ctx, x: WorkflowExample, commit: string): Promise<WorkflowExampleView> {
  const base: WorkflowExampleView = { path: x.path, kind: x.kind, id: x.id, revision: x.revision, name: x.def.name || x.id, intent: x.def.intent, requires: x.requires, ...(x.cited ? { cited: x.cited } : {}) }
  const list = x.kind === 'fragment' ? c.store.fragments : c.store.workflows
  const mine = list.find(d => fromHere(d, c.url, x.id))
  const p = await plan(c, x)
  const withIt = typeof p === 'string' ? [] : p
  const localText = (d: SharedDef) => d.text ?? stringify({ ...d, kind: undefined, path: undefined, text: undefined, grounds: undefined }, { lineWidth: 0 })
  if (mine) {
    const text = adoptedText(x, { id: mine.id, revision: mine.revision + 1, commit, url: c.url, withIt })
    const same = externalOf(mine)!.revision === x.revision
    return { ...base, proposedId: mine.id, local: { id: mine.id, revision: mine.revision, origin: mine.origin }, withIt, text, diff: lineDiff(stripVolatile(localText(mine)), stripVolatile(text)),
      state: same ? 'adopted' : typeof p === 'string' ? 'unadoptable' : 'upstream-changed', ...(typeof p === 'string' && !same ? { reason: p } : {}),
      words: same ? `Adopted as ${mine.id} (now r${mine.revision}) from revision ${x.revision} (${externalOf(mine)!.commit.slice(0, 7)})${externalOf(mine)!.adapted ? ', adapted' : ''}. Nothing new upstream.`
        : `Upstream is at revision ${x.revision}; you adopted revision ${externalOf(mine)!.revision} as ${mine.id}, now r${mine.revision}. Yours stays in force; adopting this makes ${mine.id} r${mine.revision + 1}.` }
  }
  if (c.skips.some(s => s.repository === c.url && s.kind === x.kind && s.id === x.id && s.revision === x.revision)) {
    const s = c.skips.find(s => s.repository === c.url && s.kind === x.kind && s.id === x.id && s.revision === x.revision)!
    return { ...base, proposedId: x.id, withIt, state: 'skipped', words: `Skipped by ${s.by} (${s.at.slice(0, 10)}); not adopted.`, text: adoptedText(x, { id: x.id, revision: 1, commit, url: c.url, withIt }) }
  }
  if (typeof p === 'string') return { ...base, proposedId: x.id, state: 'unadoptable', reason: p, words: `Cannot be adopted: ${p}.` }
  const same = list.find(d => d.id === x.id)
  if (same && same.path !== '(built-in freework)' && sameDef(same, x.def)) return { ...base, proposedId: x.id, local: { id: same.id, revision: same.revision }, withIt, state: 'same', words: `Your ${x.kind === 'fragment' ? 'fragment' : 'shared workflow'} ${same.id} r${same.revision} already says the same.` }
  if (same) {
    const builtin = same.path === '(built-in freework)'
    const rev = builtin ? 1 : same.revision + 1
    const text = adoptedText(x, { id: x.id, revision: rev, commit, url: c.url, withIt })
    return { ...base, proposedId: x.id, local: { id: same.id, revision: same.revision, ...(builtin ? { builtin } : {}) }, withIt, text, diff: lineDiff(comparable(localText(same)), comparable(text)), state: 'exists',
      words: builtin ? `You have the core's built-in ${x.id}: adopting this writes your own ${x.id} r1, which every project${x.def.scope === 'every-project' ? '' : ' that refers to it'} then runs; or adopt it under another id.`
        : `You have a ${x.kind === 'fragment' ? 'fragment' : 'shared workflow'} "${x.id}" (r${same.revision}) of your own: adopt this as its revision ${same.revision + 1} (see who is affected first), or under another id. It never replaces yours silently.` }
  }
  const text = adoptedText(x, { id: x.id, revision: 1, commit, url: c.url, withIt })
  return { ...base, proposedId: x.id, withIt, text, diff: comparable(text).split('\n').map(line => ({ op: '+' as const, line })), state: 'new', words: `Not in your store.${withIt.some(w => w.how === 'adopt') ? ` Adopting it adopts with it: ${withIt.filter(w => w.how === 'adopt').map(w => `${w.kind} ${w.id}`).join(', ')}.` : ''}` }
}

// ---- the importer's decision ------------------------------------------------------------------------

export interface WorkflowExampleDecision {
  source: string; commit: string; kind: Kind; id: string
  op: 'adopt' | 'skip' | 'prepare' // prepare: adopt what it requires and return the text for the editor (Adapt…)
  as?: string // the local id (default: the example's, or the one adopted earlier)
  revise?: number // adopt onto the local one of that id at this revision (exists, upstream-changed)
  text?: string // an adaptation: the file to write instead of the one shown (the editor's)
  whole?: boolean // double_layer_network p5: the source read as its owner keeps it (workflows/, node-catalog.json)
  by: string
}
export async function decideWorkflowExample(ctx: CatalogContext, o: WorkflowExampleDecision): Promise<{ ok: true; message: string; id?: string; revision?: number; commit?: string; text?: string; withIt?: WithIt[]; base?: number; already?: boolean }> {
  const by = o.by.trim()
  if (!by) throw new RequestError(400, 'a decision needs your name (author)')
  if (!COMMIT_PATTERN.test(o.commit)) throw new RequestError(400, 'give the commit the preview read (commit)')
  const ex = await import('./nodeExamples.ts')
  const src = await ex.obtainStyleSource(ctx.area, o.source, o.commit)
  const c = await context(ctx.area, o.source, src.mirror, src.commit, o.whole ? 'whole' : 'published')
  const x = c.examples.get(key(o.kind, o.id))
  if (!x) throw new RequestError(404, `${o.source} has no ${o.whole ? storePath(o.kind, o.id) : pathOf(o.kind, o.id)} at ${src.commit.slice(0, 12)}${c.found.find(f => 'problem' in f && f.path === (o.whole ? storePath(o.kind, o.id) : pathOf(o.kind, o.id))) ? ` that can be read: ${(c.found.find(f => 'problem' in f && f.path === (o.whole ? storePath(o.kind, o.id) : pathOf(o.kind, o.id))) as { problem: string }).problem}` : ''}`)
  if (o.op === 'skip') {
    return withLock(skipFile(ctx.area), async () => {
      const all = await skipsOf(ctx.area)
      if (!all.some(s => s.repository === o.source && s.kind === x.kind && s.id === x.id && s.revision === x.revision)) all.push({ repository: o.source, commit: src.commit, kind: x.kind, id: x.id, revision: x.revision, by, at: now() })
      await atomicWrite(skipFile(ctx.area), `${JSON.stringify({ schema: 'ag.wfe-workflow-example-skips.v1', skips: all.slice(-200) }, null, 1)}\n`)
      return { ok: true as const, message: `Skipped ${x.kind} ${x.id} r${x.revision} of ${o.source}; your store is as it was (no commit).` }
    }, { what: 'the skipped workflow examples' })
  }
  if (c.store.problem) throw new RequestError(409, c.store.problem)
  const p = await plan(c, x)
  if (typeof p === 'string') throw new RequestError(409, `${x.kind} ${x.id} r${x.revision} cannot be adopted: ${p}`, { code: 'unadoptable' })
  // What it requires, first: templates through the node example adoption, then fragments (in order).
  const done: string[] = []
  for (const w of p) {
    if (w.how !== 'adopt') continue
    if (w.kind === 'template') {
      const r = await ex.decideExample(ctx, { source: o.source, commit: src.commit, template: w.id, op: 'adopt', whole: o.whole, by }) as { revision?: number; commit?: string }
      done.push(`template ${w.id} r${r.revision}${r.commit ? ` (${r.commit.slice(0, 7)})` : ''}`)
    } else {
      const r = await decideWorkflowExample(ctx, { source: o.source, commit: src.commit, kind: 'fragment', id: w.id, op: 'adopt', whole: o.whole, by })
      done.push(`fragment ${w.id} r${r.revision}${r.commit ? ` (${r.commit.slice(0, 7)})` : ''}`)
    }
  }
  const sw = await import('./sharedWorkflows.ts')
  const reading = await sw.readShared({ area: ctx.area, maxAgeMs: 0 })
  if (reading.state !== 'ok') throw new RequestError(409, reading.problem)
  const list = x.kind === 'fragment' ? reading.fragments : reading.workflows
  const mine = list.find(d => fromHere(d, o.source, x.id))
  const id = (o.as ?? mine?.id ?? x.id).trim()
  if (!ID_PATTERN.test(id)) throw new RequestError(400, `"${id}" is not an id: give the local id (as)`)
  const cur = list.find(d => d.id === id)
  const builtin = cur?.path === '(built-in freework)'
  if (cur && !builtin && !fromHere(cur, o.source, x.id) && o.revise === undefined) throw new RequestError(409, `you have a ${x.kind === 'fragment' ? 'fragment' : 'shared workflow'} "${id}" (r${cur.revision}) of your own: adopt this as its next revision (revise ${cur.revision}, after reading who is affected), or under another id (as)`, { code: 'shared-exists' })
  if (cur && !builtin && o.revise !== undefined && o.revise !== cur.revision) throw new RequestError(409, `"${id}" is at revision ${cur.revision}, not ${o.revise} as shown: read the preview again`, { code: 'shared-stale' })
  if (mine && cur === mine && externalOf(mine)!.revision === x.revision && !o.text) return { ok: true, already: true, message: `${id} r${mine.revision} already is ${x.id} r${x.revision} of ${o.source}; nothing changed (no commit).`, id, revision: mine.revision }
  const revision = !cur || builtin ? 1 : cur.revision + 1
  const shown = adoptedText(x, { id, revision, commit: src.commit, url: o.source, withIt: p, by })
  if (o.op === 'prepare') return { ok: true, message: `${done.length ? `Adopted with it: ${done.join(', ')}. ` : ''}Nothing of ${x.id} is written until you save it in the editor.`, id, revision, text: adoptedText(x, { id, revision, commit: src.commit, url: o.source, withIt: p, by, adapted: true }), withIt: p, base: !cur || builtin ? 0 : cur.revision }
  let text = shown
  if (o.text) {
    let raw: unknown
    try { raw = parseYaml(o.text) } catch (e) { throw new RequestError(422, `not valid YAML: ${(e as Error).message}`) }
    if (!isObj(raw) || raw.id !== id || raw.revision !== revision) throw new RequestError(422, `an adaptation keeps id ${id} and revision ${revision}`)
    const ox = Array.isArray(raw.origin) ? raw.origin.findIndex(e => isObj(e) && e.kind === 'external') : -1
    const ext = ox >= 0 ? (raw.origin as Record<string, unknown>[])[ox] : null
    if (!ext || ext.repository !== o.source || ext.id !== x.id) throw new RequestError(422, 'an adaptation keeps its origin (the external entry: repository, id)')
    // An adaptation says so in its origin (and who adopted it, when).
    const { parseDocument } = await import('yaml')
    const doc = parseDocument(o.text)
    if (doc.getIn(['origin', ox, 'adapted']) !== true) doc.setIn(['origin', ox, 'adapted'], true)
    if (!doc.getIn(['origin', ox, 'by'])) { doc.setIn(['origin', ox, 'by'], by); doc.setIn(['origin', ox, 'at'], now()) }
    text = doc.toString({ lineWidth: 0 })
  }
  const r = await sw.putShared({ area: ctx.area, kind: x.kind, text, by, message: `Adopt ${x.kind === 'fragment' ? 'fragment' : 'shared workflow'} example ${x.id} r${x.revision} from ${o.source} at ${src.commit.slice(0, 7)} as ${id} r${revision}${o.text ? ' (adapted)' : ''}` })
  return { ok: true, message: `${done.length ? `Adopted with it: ${done.join(', ')}. ` : ''}Adopted ${x.kind} ${x.id} r${x.revision} of ${o.source} as ${id} r${revision}${o.text ? ', adapted' : ''}${r.commit ? ` (${r.commit.slice(0, 7)})` : ''}. It is yours now: an upstream change is shown as a difference and changes nothing here.`, id, revision, ...(r.commit ? { commit: r.commit } : {}), withIt: p }
}
