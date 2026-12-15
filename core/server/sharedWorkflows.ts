// Shared workflows and fragments of the owner's catalog (general_workflow p1,
// docs/shared-workflows.md): the one reader and writer, and the materialization of
// a shared workflow for a project.
//
// Providers, by the rule of the node catalog (server/nodeCatalog.ts):
// - catalog: catalog.json says "nodes": "catalog". workflows/ of the catalog
//   repository at Gitea's head; every write is one commit by whoever made it. An
//   unreachable or unreadable catalog is `unavailable` and nothing else is consulted.
// - cluster: catalog.json says "nodes": "cluster" (a child, general_workflow p3). The
//   parent's workflows/ and workflows/fragments/ from the read-only clone of the
//   cluster's catalog, at the same resolved commit as its node-catalog.json (the
//   templates they are made of), validated as a whole before anything is exposed; the
//   last commit at which everything validated is served (stale) when the parent cannot
//   be reached. Portable only: the origin's texts (braindump passages, quotes) stay with the provider; the kinds are given. Read-only here.
// - area: otherwise.
//   <area>/workflows/; when it holds no shared workflow, the core's built-in freework
//   (server/basics.ts freeworkWorkflow) is the only one, every project's.
//
// The definition a project lists, and a run is given, is materialized: templates and
// fragments expanded at their present revisions, repositories and execution the
// project's (project.yaml workflows.shared for that id when it says, otherwise
// basics.ts resolveSettings as for any basic workflow), and `shared: {id, revision,
// catalog}` naming the catalog commit that last changed what it was made from.
import { createHash } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { Workflow } from '../shared/model.ts'
import {
  checkLibrary, expandPositions, FRAGMENTS_DIR, materialize, mergeExecution, parameterValues, portableOrigin, SHARED_DIR, SHARED_WORKFLOW_SCHEMA, sharedFileOf, sharedFromData,
  type Library, type ProjectIdentity, type SharedDef, type TemplateSource,
} from '../shared/sharedWorkflow.ts'
import type { FileProblem } from '../shared/api.ts'
import { atomicWrite, readTextOrNull } from './files.ts'
import { withLock } from './lock.ts'
import { newWorkflowText } from './yamlDoc.ts'
import { RequestError, type Workspace } from './workspace.ts'
import { type SharedSource } from '../shared/views/sharedWorkflows.ts'
export { type SharedSource } from '../shared/views/sharedWorkflows.ts'

// ---- the area this process reads ----------------------------------------------------

// Set once by the service (main.ts) and the CLI (cli/core.ts) from their operating area.
// Without one (a tool that never set it) only the built-in freework exists.
let configured: string | null = null
export function useSharedArea(area: string | null) { if (area !== configured) { configured = area; cache.clear(); made.clear() } }
export const sharedArea = () => configured

// general_workflow p5: ids retired from the store (workflows/retired.json), never reused.
export interface RetiredShared { kind: SharedDef['kind']; id: string; revision: number; by: string; at: string; why?: string; commit?: string }
export const RETIRED_FILE = `${SHARED_DIR}/retired.json`
function retiredOf(text: string | undefined | null): RetiredShared[] {
  if (!text) return []
  try { const d = JSON.parse(text) as { retired?: RetiredShared[] }; return Array.isArray(d.retired) ? d.retired.filter(r => r && typeof r.id === 'string') : [] } catch { return [] }
}
export type SharedReading =
  | { state: 'ok'; source: SharedSource; workflows: SharedDef[]; fragments: SharedDef[]; problems: string[]; lib: Library; at: number; retired?: RetiredShared[] }
  | { state: 'unavailable'; problem: string; at: number }

const cache = new Map<string, SharedReading>()
const LIST_MAX_AGE_MS = 30_000

// The built-in freework (area provider without shared workflows of its own).
function builtinFreework(): SharedDef {
  return {
    kind: 'workflow', schema: SHARED_WORKFLOW_SCHEMA, id: 'freework', name: 'Free work', revision: 1, scope: 'every-project', origin: [],
    intent: [
      'Serve the person\'s request starting from their words and one conversation.',
      'Present the actual run graph in workflow__talk, ask the requester for agreement,',
      'and do the work on its own nodes, added before execution,',
      'and talk with the person whenever that helps, until the request is served.',
    ].join('\n'),
    serves: { when: 'Anything no other workflow of the project serves: the request is talked through and its run graph agreed with the requester before the work.' },
    documentation: { policy: 'custom', plan: false, reports: false, final: true }, intake: { requests: true },
    nodes: {
      talk: { type: 'talk', name: 'Talk', description: 'Understand the request and hold the consultation it needs. The work itself is added as nodes of its own and done there, not in this talk.' },
      workflow__talk: { system: 'workflow__talk' },
    },
    edges: [{ from: 'talk', to: 'workflow__talk' }], path: '(built-in freework)',
  }
}

function parseFiles(files: Record<string, string>, prefix = ''): { workflows: SharedDef[]; fragments: SharedDef[]; problems: string[] } {
  const workflows: SharedDef[] = [], fragments: SharedDef[] = [], problems: string[] = []
  for (const [path, text] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    if (!/\.ya?ml$/.test(path)) continue
    const rel = path.slice(prefix.length)
    const kind = rel.startsWith(`${FRAGMENTS_DIR}/`) ? 'fragment' : rel.split('/').length === 2 ? 'workflow' : null
    if (!kind) { problems.push(`${path}: not a shared workflow (workflows/<id>.yaml) or fragment (workflows/fragments/<id>.yaml)`); continue }
    let raw: unknown
    try { raw = parseYaml(text) } catch (e) { problems.push(`${path}: not valid YAML: ${(e as Error).message}`); continue }
    const { def, issues } = sharedFromData(raw, kind, rel)
    if (issues.length) { problems.push(...issues.map(i => `${i.path}: ${i.message}`)); continue }
    def.text = text
    ;(kind === 'fragment' ? fragments : workflows).push(def)
  }
  return { workflows, fragments, problems }
}

async function templatesOf(area: string): Promise<{ templates: Map<string, TemplateSource>; problem?: string }> {
  const { readCatalog } = await import('./nodeCatalog.ts')
  const r = await readCatalog(area)
  if (r.state !== 'ok') return { templates: new Map(), problem: `the node templates are unavailable: ${r.problem}` }
  return { templates: new Map(r.catalog.templates.map(t => [t.id, t])) }
}

async function readFresh(area: string, maxAgeMs: number): Promise<SharedReading> {
  const at = Date.now()
  const { nodeProvider, catalogContextOf } = await import('./nodeCatalog.ts')
  if (await nodeProvider(area) === 'catalog') {
    const m = await import('./catalog.ts')
    let tree: Awaited<ReturnType<typeof m.catalogTreeRead>>
    try { tree = await m.catalogTreeRead(await catalogContextOf(area), SHARED_DIR, maxAgeMs, [SHARED_DIR, 'node-catalog.json']) } catch (e) {
      return { state: 'unavailable', problem: `the catalog cannot be read, so its shared workflows are unknown: ${(e as Error).message}`, at }
    }
    const parsed = parseFiles(tree.files)
    // general_workflow p5: every installation has freework; a catalog without its own has the core's.
    if (!parsed.workflows.some(w => w.id === 'freework')) parsed.workflows.push(builtinFreework())
    const t = await templatesOf(area)
    const lib: Library = { templates: t.templates, fragments: new Map(parsed.fragments.map(f => [f.id, f])) }
    const problems = [...parsed.problems, ...(t.problem ? [t.problem] : []), ...checkLibrary([...parsed.workflows, ...parsed.fragments], lib)]
    return { state: 'ok', source: { kind: 'catalog', repository: tree.repository, head: tree.head, last: tree.last, web: tree.web, branch: tree.setting.branch }, workflows: parsed.workflows, fragments: parsed.fragments, problems, lib, at, retired: retiredOf(tree.files[RETIRED_FILE]) }
  }
  if (await nodeProvider(area) === 'cluster') return readCluster(area, maxAgeMs, at)
  const dir = join(area, SHARED_DIR)
  const files: Record<string, string> = {}
  const walk = async (rel: string) => {
    for (const e of await readdir(join(area, rel), { withFileTypes: true }).catch(() => [])) {
      const p = `${rel}/${e.name}`
      if (e.isDirectory()) await walk(p)
      else if (e.isFile()) { const t = await readTextOrNull(join(area, p)); if (t !== null) files[p] = t }
    }
  }
  await walk(SHARED_DIR)
  const parsed = parseFiles(files)
  const t = await templatesOf(area)
  if (!parsed.workflows.some(w => w.id === 'freework')) parsed.workflows.push(builtinFreework())
  const lib: Library = { templates: t.templates, fragments: new Map(parsed.fragments.map(f => [f.id, f])) }
  const problems = [...parsed.problems, ...checkLibrary([...parsed.workflows.filter(w => w.path !== '(built-in freework)'), ...parsed.fragments], lib)]
  return { state: 'ok', source: Object.keys(files).length ? { kind: 'area', dir } : { kind: 'builtin' }, workflows: parsed.workflows, fragments: parsed.fragments, problems, lib, at, retired: retiredOf(files[RETIRED_FILE]) }
}

// general_workflow p3: a child reads the parent's shared workflows (see the head).
async function readCluster(area: string, maxAgeMs: number, at: number): Promise<SharedReading> {
  const m = await import('./catalog.ts')
  const cc = await import('./catalogCluster.ts')
  const nc = await import('./nodeCatalog.ts')
  const s = await m.loadCatalogSetting(area).catch(() => null)
  if (!s?.cluster) return { state: 'unavailable', problem: 'catalog.json says "nodes": "cluster" but names no cluster catalog (agdev core catalog cluster use <url>)', at }
  const CATALOG = 'node-catalog.json'
  let result: { workflows: SharedDef[]; fragments: SharedDef[]; lib: Library } | null = null
  // Everything at one commit: the templates of that commit's node-catalog.json, then
  // the workflows and fragments made of them; any problem refuses the commit.
  const validate = (files: Record<string, string>): string | null => {
    const text = files[CATALOG]
    if (text === undefined) return `${CATALOG} is not in the cluster's catalog`
    const t = nc.parseText(text, CATALOG, CATALOG, { kind: 'area' })
    if (t.state !== 'ok') return `the parent's node templates do not read: ${t.problem}`
    const rest = Object.fromEntries(Object.entries(files).filter(([k]) => k !== CATALOG))
    const parsed = parseFiles(rest)
    const lib: Library = { templates: new Map(t.catalog.templates.map(x => [x.id, x])), fragments: new Map(parsed.fragments.map(f => [f.id, f])) }
    const problems = [...parsed.problems, ...checkLibrary([...parsed.workflows, ...parsed.fragments], lib)]
    if (problems.length) return `the parent's shared workflows do not check: ${problems.join('; ')}`
    for (const d of [...parsed.workflows, ...parsed.fragments]) { d.origin = portableOrigin(d.origin); delete d.text } // portable only: the kinds, not the texts
    result = { workflows: parsed.workflows, fragments: parsed.fragments, lib }
    return null
  }
  let r: Awaited<ReturnType<typeof cc.clusterTreeRead>>
  try { r = await cc.clusterTreeRead(await nc.catalogContextOf(area), s, 'shared-workflows', [SHARED_DIR], [CATALOG], validate, { maxAgeMs: Math.max(maxAgeMs, cc.CLUSTER_MAX_AGE_MS) }) } catch (e) {
    return { state: 'unavailable', problem: `the cluster's catalog cannot be read, so the parent's shared workflows are unknown: ${(e as Error).message}`, at }
  }
  if (r.state !== 'ok' || !result) return { state: 'unavailable', problem: `the parent's shared workflows are unavailable: ${r.state !== 'ok' ? r.problem : 'not validated'}`, at }
  const ok = result as { workflows: SharedDef[]; fragments: SharedDef[]; lib: Library }
  if (!ok.workflows.length) ok.workflows.push(builtinFreework())
  return { state: 'ok', source: { kind: 'cluster', repository: r.url, branch: r.branch, commit: r.commit, web: r.web, page: r.page, validatedAt: r.validatedAt, stale: r.stale }, workflows: ok.workflows, fragments: ok.fragments, problems: [], lib: ok.lib, at }
}

// The store as it is (a cached reading up to maxAgeMs old; 0: fresh from Gitea).
export async function readShared(o: { area?: string | null; maxAgeMs?: number } = {}): Promise<SharedReading> {
  const area = o.area === undefined ? configured : o.area
  const maxAgeMs = o.maxAgeMs ?? LIST_MAX_AGE_MS
  if (!area) {
    const f = builtinFreework()
    return { state: 'ok', source: { kind: 'builtin' }, workflows: [f], fragments: [], problems: [], lib: { templates: new Map(), fragments: new Map() }, at: Date.now() }
  }
  const hit = cache.get(area)
  if (hit && Date.now() - hit.at <= maxAgeMs) return hit
  const r = await readFresh(area, maxAgeMs)
  cache.set(area, r)
  return r
}
export const sourceLine = (s: SharedSource) => s.kind === 'catalog' ? `${s.repository} ${s.last.slice(0, 12)}` : s.kind === 'cluster' ? `the parent's catalog ${s.web} (${s.branch}) ${s.commit.slice(0, 12)}${s.stale ? `, the last validated commit (the parent cannot be reached; validated ${s.validatedAt})` : ''}` : s.kind === 'area' ? s.dir : 'the core\'s built-in freework'
const sourceCommit = (s: SharedSource) => s.kind === 'catalog' ? s.last : s.kind === 'cluster' ? s.commit : s.kind === 'area' ? 'area' : 'builtin'
// general_workflow p3: what a child's materialization and run record say of the parent's catalog.
const provenanceSource = (s: SharedSource) => s.kind === 'cluster' ? { source: { kind: 'cluster' as const, repository: s.repository, branch: s.branch, commit: s.commit } } : {}
// A child does not write the parent's shared workflows (409 cluster-workflows).
export async function refuseClusterWrite(what: string, area: string | null = configured): Promise<void> {
  if (!area) return
  const { nodeProvider } = await import('./nodeCatalog.ts')
  if (await nodeProvider(area) !== 'cluster') return
  const m = await import('./catalog.ts')
  const s = await m.loadCatalogSetting(area).catch(() => null)
  const page = s?.cluster?.page ? s.cluster.page.replace(/#.*$/, '') : s?.cluster ? (await import('./catalogCluster.ts')).webOf(s.cluster.url) : ''
  throw new RequestError(409, `this installation reads the parent's shared workflows from the cluster's catalog${s?.cluster ? ` ${s.cluster.url}` : ''} and does not ${what} here: change them on the parent${page ? ` (${page}, workflows/)` : ''}. Listing, showing, materializing, comparing, copying and adopting work here: a project's references are this installation's.`, { code: 'cluster-workflows' })
}

// ---- a project's shared workflows ----------------------------------------------------

export interface ProjectShared { def: SharedDef; reference?: import('../shared/model.ts').SharedReference }
// The shared workflows of a project: every every-project one, and the on-reference
// ones its project.yaml names. A reference to an id the store does not have is a problem.
export async function sharedOf(ws: Workspace, o: { maxAgeMs?: number } = {}): Promise<{ list: ProjectShared[]; problems: string[]; reading: SharedReading }> {
  const reading = await readShared({ maxAgeMs: o.maxAgeMs })
  if (reading.state !== 'ok') return { list: [], problems: [reading.problem], reading }
  const refs = (await ws.readProject().catch(() => ({ project: undefined }))).project?.workflows?.shared ?? []
  const list: ProjectShared[] = []
  const problems: string[] = []
  for (const d of reading.workflows) {
    const ref = refs.find(r => r.id === d.id)
    if (d.scope === 'every-project' || ref) list.push({ def: d, ...(ref ? { reference: ref } : {}) })
  }
  for (const r of refs) if (!reading.workflows.some(d => d.id === r.id)) problems.push(`project.yaml refers to shared workflow "${r.id}", which ${sourceLine(reading.source)} does not have`)
  return { list, problems, reading }
}

// ---- materialization -------------------------------------------------------------------

export interface Materialized { text: string; workflow: Workflow; problems: string[]; def: SharedDef; source: SharedSource; notes: string[] }
const made = new Map<string, { at: number; m: Materialized }>()
const MADE_MAX_AGE_MS = 60_000
const sha = (t: string) => createHash('sha256').update(t).digest('hex')

// The definition of shared workflow `id` for this project, as text. Cached per
// project root, catalog commit, project.yaml and the project's own workflow files
// (its settings are learned from them) for a minute.
export async function materializeFor(ws: Workspace, id: string, o: { maxAgeMs?: number } = {}): Promise<Materialized | null> {
  const { list, reading } = await sharedOf(ws, o)
  if (reading.state !== 'ok') throw new RequestError(409, reading.problem, { code: 'shared-unavailable' })
  const hit = list.find(x => x.def.id === id)
  if (!hit) return null
  const own = await ws.ownWorkflowFiles()
  const ownTexts = await Promise.all(own.map(async f => `${f}:${(await ws.readOwnWorkflowFile(f)).text ?? ''}`))
  const projectText = (await ws.readProject().catch(() => ({ text: '' })) as { text?: string | null }).text ?? ''
  const key = sha([ws.root, id, hit.def.revision, sourceCommit(reading.source), projectText, ...ownTexts].join('\0'))
  const c = made.get(key)
  if (c && Date.now() - c.at <= MADE_MAX_AGE_MS && !o.maxAgeMs) return structuredClone(c.m)
  const m = await materializeDef(ws, hit.def, reading, hit.reference)
  made.set(key, { at: Date.now(), m: structuredClone(m) })
  if (made.size > 500) made.clear()
  return m
}

// general_workflow p2: a shared definition (the store's, or a draft) for a project,
// with a reference (the project's, or one that is being considered: compare, adopt).
// `excludeIds`: own workflows not learned from (they are the copies being replaced).
export async function materializeDef(ws: Workspace, def: SharedDef, reading: Extract<SharedReading, { state: 'ok' }>, ref?: import('../shared/model.ts').SharedReference, o: { excludeIds?: string[]; lib?: Library } = {}): Promise<Materialized> {
  const { resolveSettings } = await import('./basics.ts')
  // The project's settings are resolved, the workflow's traits and guides added,
  // and the reference's values win (each key it gives).
  const resolved = await resolveSettings(ws, { exclude: o.excludeIds })
  const ex = mergeExecution(resolved.execution, def, ref?.execution)
  const project = await identityOf(ws)
  const pv = parameterValues(def, project, ref?.with)
  const notes = [
    ...(ref?.repositories ? ['repositories: from project.yaml workflows.shared'] : resolved.notes.filter(n => !n.startsWith('execution'))),
    ...resolved.notes.filter(n => n.startsWith('execution')),
    ...(def.execution || def.guides ? [`the workflow's own: ${[...Object.entries(def.execution ?? {}).map(([k, v]) => `${k} ${v}`), ...(def.guides?.length ? [`guides ${def.guides.join(', ')}`] : [])].join(', ')}`] : []),
    ...(ref?.execution ? [`from project.yaml workflows.shared: ${Object.entries(ref.execution).map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(', ') : v}`).join('; ')}`] : []),
    ...(Object.keys(def.parameters ?? {}).length ? [`parameters: ${Object.keys(def.parameters!).map(k => `${k}${ref?.with && k in ref.with ? ' (given)' : def.parameters![k].default !== undefined ? ' (default)' : ''}`).join(', ')}`] : []),
  ]
  const settings = { repositories: ref?.repositories ? structuredClone(ref.repositories) : resolved.repositories, execution: ex, values: pv.values }
  const r = materialize(def, o.lib ?? reading.lib, settings, { id: def.id, revision: def.revision, catalog: sourceCommit(reading.source), ...provenanceSource(reading.source) })
  r.problems.push(...pv.problems)
  r.problems.push(...await lackingGuides(r.workflow.execution.guides ?? []))
  const head = ` Shared workflow ${def.id} r${def.revision} of ${sourceLine(reading.source)}, materialized for this project. Read-only here: it is edited in the ${reading.source.kind === 'cluster' ? 'parent\'s catalog' : 'catalog'} (${reading.source.kind === 'catalog' || reading.source.kind === 'cluster' ? `${SHARED_DIR}/${def.id}.yaml` : def.path}).`
  const text = newWorkflowText(r.workflow).replace(/^#[^\n]*\n/, `#${head}\n`)
  return { text, workflow: r.workflow, problems: r.problems, def, source: reading.source, notes }
}

// general_workflow p3: a guide of another project (<project>:<path>) that this
// installation does not have is a problem of the project's listing here (shown, a run
// refused with the reason), not of the store: a child need not hold every project.
async function lackingGuides(guides: string[]): Promise<string[]> {
  const others = [...new Set(guides.map(g => /^([a-z0-9][a-z0-9_.-]*):(.+)$/.exec(g)?.[1]).filter((x): x is string => !!x))]
  if (!others.length || !configured) return []
  try {
    const { loadRegistry } = await import('./registry.ts')
    const reg = await loadRegistry(join(configured, 'registry.json'))
    const have = new Set(reg.workspaces.flatMap(w => [w.project, w.id].filter(Boolean) as string[]))
    return others.filter(p => !have.has(p)).map(p => `guide ${guides.filter(g => g.startsWith(`${p}:`)).join(', ')}: project ${p} is not on this installation, so the guide cannot be given to a run here`)
  } catch { return [] }
}

export async function identityOf(ws: Workspace): Promise<ProjectIdentity> {
  const p = (await ws.readProject().catch(() => ({ project: undefined }))).project
  return { id: p?.id || ws.reg.project || ws.reg.id, name: p?.name || p?.id || ws.reg.project || ws.reg.id }
}

// general_workflow p2: a project's own workflow with fragment positions, expanded
// (server/workspace.ts readOwnWorkflowFile). An unreadable store leaves the positions,
// with the problem.
export async function expandOwnPositions(ws: Workspace, r: { text: string | null; workflow: Workflow }): Promise<{ text: string | null; workflow?: Workflow; problem?: FileProblem }> {
  const reading = await readShared()
  const e = expandPositions(r.workflow, reading.state === 'ok' ? reading.lib : null, await identityOf(ws), reading.state === 'ok' ? undefined : reading.problem)
  if (e.problems.length) return { text: r.text, workflow: r.workflow, problem: { kind: 'shape', message: e.problems.join('; ') } }
  return { text: r.text, workflow: e.workflow }
}

// The file names of a project's shared workflows that no own file shadows (a
// workflow file of the project with the same id wins: the project's own knowledge).
export async function sharedFilesOf(ws: Workspace, ownIds: Set<string>): Promise<string[]> {
  try {
    const { list } = await sharedOf(ws)
    return list.filter(x => !ownIds.has(x.def.id)).map(x => sharedFileOf(x.def.id))
  } catch (e) {
    console.error(`shared workflows: ${(e as Error).message}`)
    return []
  }
}

// ---- writing ---------------------------------------------------------------------------

export interface PutResult { ok: true; path: string; revision: number; changed: boolean; commit?: string; message: string; notes?: string[]; taken?: import('../shared/sharedWorkflow.ts').WishOrigin }
// A new revision of a shared workflow or fragment, whole: its revision must be one
// more than the stored one (1 for a new file), and the store with it must check.
// workflow_oriented p3 ex2: its origin is checked (server/sharedOrigin.ts); `take` — a person's taking of
// it (an approved review of a make-workflow run that a person asked for, a person's save of a marked one)
// is added to its origin as a wish.
export async function putShared(o: { area?: string; kind: SharedDef['kind']; text: string; by: string; message?: string; originOnly?: boolean; take?: import('../shared/sharedWorkflow.ts').WishOrigin }): Promise<PutResult> {
  const area = o.area ?? configured
  if (!area) throw new RequestError(409, 'no operating area: nowhere to write a shared workflow')
  await refuseClusterWrite('write a shared workflow or fragment', area)
  const by = o.by?.trim()
  if (!by) throw new RequestError(400, 'who makes the change is required (by)')
  let raw: unknown
  try { raw = parseYaml(o.text) } catch (e) { throw new RequestError(422, `not valid YAML: ${(e as Error).message}`) }
  const id = (raw as { id?: unknown } | null)?.id
  if (typeof id !== 'string' || !id) throw new RequestError(422, 'the file names no id')
  const rel = `${o.kind === 'fragment' ? FRAGMENTS_DIR : SHARED_DIR}/${id}.yaml`
  const so = await import('./sharedOrigin.ts')
  let input = o.text
  let taken: import('../shared/sharedWorkflow.ts').WishOrigin | undefined
  if (o.take) { const t = so.withWish(o.text, o.take); if (t !== o.text) { input = t; taken = o.take } }
  const { def, issues } = sharedFromData(taken ? parseYaml(input) : raw, o.kind, rel)
  if (issues.length) throw new RequestError(422, issues.map(i => `${i.path}: ${i.message}`).join('; '), { code: 'shared-invalid' })
  const oc = await so.checkOrigin(area, def)
  if (oc.problems.length) throw new RequestError(422, `its origin does not hold: ${oc.problems.join('; ')}`, { code: 'shared-origin', problems: oc.problems })
  const text = input.endsWith('\n') ? input : `${input}\n`
  // The revision against the stored text (inside the write), and the store with the
  // change (before it: reading the catalog takes the lock a commit holds).
  const revisionCheck = (current: string | null) => {
    let had = 0
    if (current !== null) { try { had = Number((parseYaml(current) as { revision?: unknown })?.revision) || 0 } catch { had = 0 } }
    if (current === text) return { same: true }
    // general_workflow p5: an origin linked to the present revision ("as it is") keeps the revision:
    // the file changes only in its origin, and so does nothing a run is given.
    if (current !== null && def.revision === had && o.originOnly) {
      const was = sharedFromData(parseYaml(current), def.kind, rel).def
      const strip = (d: SharedDef) => JSON.stringify({ ...d, origin: [], text: undefined })
      if (strip(was) !== strip(def)) throw new RequestError(409, `${rel}: an origin linked to revision ${had} changes only the origin; this text changes more`, { code: 'shared-stale' })
      return { same: false }
    }
    if (def.revision !== had + 1) throw new RequestError(409, `${rel} is at revision ${had}; a change is revision ${had + 1}, not ${def.revision}. Read it again and redo the change.`, { code: 'shared-stale' })
    return { same: false }
  }
  const libraryCheck = async () => {
    const reading = await readShared({ area, maxAgeMs: 0 })
    if (reading.state !== 'ok') throw new RequestError(409, reading.problem, { code: 'shared-unavailable' })
    // general_workflow p5: a retired id is never reused.
    const gone = (reading.retired ?? []).find(r => r.kind === def.kind && r.id === def.id)
    if (gone && !(def.kind === 'fragment' ? reading.fragments : reading.workflows).some(d => d.id === def.id)) throw new RequestError(409, `the ${def.kind === 'fragment' ? 'fragment' : 'shared workflow'} id "${def.id}" was retired (r${gone.revision}, by ${gone.by}, ${gone.at.slice(0, 10)}) and is not reused: choose another id`, { code: 'shared-retired' })
    const others = [...reading.workflows, ...reading.fragments].filter(d => !(d.kind === def.kind && d.id === def.id) && d.path !== '(built-in freework)')
    const lib: Library = { templates: reading.lib.templates, fragments: new Map([...reading.fragments.filter(f => f.id !== def.id || def.kind !== 'fragment'), ...(def.kind === 'fragment' ? [def] : [])].map(f => [f.id, f])) }
    const problems = checkLibrary([...others, def], lib)
    if (problems.length) throw new RequestError(422, `with this change the shared workflows would not check: ${problems.join('; ')}`, { code: 'shared-invalid' })
  }
  await libraryCheck()
  const { nodeProvider, catalogContextOf } = await import('./nodeCatalog.ts')
  let out: PutResult
  if (await nodeProvider(area) === 'catalog') {
    const m = await import('./catalog.ts')
    const r = await m.catalogFileCommit(await catalogContextOf(area), rel, current => { revisionCheck(current); return { text, result: null } }, by, o.message?.trim() || `${o.kind === 'fragment' ? 'Fragment' : 'Shared workflow'} ${id} revision ${def.revision}`)
    out = { ok: true, path: rel, revision: def.revision, changed: r.changed, commit: r.commit, message: r.changed ? `Wrote ${rel} revision ${def.revision} (${r.commit.slice(0, 12)}).` : `${rel} is unchanged.` }
  } else {
    const file = join(area, rel)
    out = await withLock(file, async () => {
      const current = await readTextOrNull(file)
      const { same } = revisionCheck(current)
      if (same) return { ok: true as const, path: rel, revision: def.revision, changed: false, message: `${rel} is unchanged.` }
      await mkdir(join(file, '..'), { recursive: true })
      await atomicWrite(file, text)
      return { ok: true as const, path: rel, revision: def.revision, changed: true, message: `Wrote ${file} revision ${def.revision}.` }
    }, { what: 'the shared workflows' })
  }
  cache.delete(area); made.clear()
  const said = [...(taken ? [`Taken by ${taken.by}: a wish added to its origin (${taken.said}${taken.review ? `, ${taken.review}` : ''}).`] : []), ...oc.notes]
  return { ...out, ...(said.length ? { message: `${out.message} ${said.join(' ')}`, notes: oc.notes } : {}), ...(taken ? { taken } : {}) }
}

// general_workflow p5: a shared workflow or fragment retired: its file removed and its id recorded in
// workflows/retired.json, in one commit (one write of the area). Who may still need it is the caller's
// check (server/sharedService.ts retireShared): refused while a project refers to it or a position holds it.
export async function removeShared(o: { area?: string; kind: SharedDef['kind']; id: string; by: string; why?: string }): Promise<{ ok: true; path: string; revision: number; commit?: string; message: string }> {
  const area = o.area ?? configured
  if (!area) throw new RequestError(409, 'no operating area: nowhere to retire a shared workflow')
  await refuseClusterWrite('retire a shared workflow or fragment', area)
  const by = o.by?.trim()
  if (!by) throw new RequestError(400, 'who retires it is required (by)')
  const rel = `${o.kind === 'fragment' ? FRAGMENTS_DIR : SHARED_DIR}/${o.id}.yaml`
  const entry = (current: string, retired: string | null): { text: string; revision: number } => {
    const revision = Number((parseYaml(current) as { revision?: unknown })?.revision) || 0
    const list = retiredOf(retired)
    list.push({ kind: o.kind, id: o.id, revision, by, at: new Date().toISOString(), ...(o.why ? { why: o.why } : {}) })
    return { text: `${JSON.stringify({ schema: 'ag.shared-retired.v1', retired: list }, null, 1)}\n`, revision }
  }
  const { nodeProvider, catalogContextOf } = await import('./nodeCatalog.ts')
  let out: { ok: true; path: string; revision: number; commit?: string; message: string }
  if (await nodeProvider(area) === 'catalog') {
    const m = await import('./catalog.ts')
    let rev = 0
    const r = await m.catalogFilesCommit(await catalogContextOf(area), async dir => {
      const current = await readTextOrNull(join(dir, rel))
      if (current === null) throw new RequestError(404, `${rel} is not in the catalog`)
      const e = entry(current, await readTextOrNull(join(dir, RETIRED_FILE)))
      rev = e.revision
      return { changes: [{ path: rel, text: null }, { path: RETIRED_FILE, text: e.text }], result: e.revision }
    }, by, () => `Retire ${o.kind === 'fragment' ? 'fragment' : 'shared workflow'} ${o.id} at revision ${rev}${o.why ? `: ${o.why}` : ''}`)
    out = { ok: true, path: rel, revision: r.result, commit: r.commit, message: `Retired ${rel} at revision ${r.result} (${r.commit.slice(0, 12)}); the id "${o.id}" is not reused.` }
  } else {
    const file = join(area, rel)
    out = await withLock(file, async () => {
      const current = await readTextOrNull(file)
      if (current === null) throw new RequestError(404, `${file} does not exist`)
      const e = entry(current, await readTextOrNull(join(area, RETIRED_FILE)))
      await atomicWrite(join(area, RETIRED_FILE), e.text)
      const { rm } = await import('node:fs/promises')
      await rm(file)
      return { ok: true as const, path: rel, revision: e.revision, message: `Retired ${file} at revision ${e.revision}; the id "${o.id}" is not reused.` }
    }, { what: 'the shared workflows' })
  }
  cache.delete(area); made.clear()
  return out
}
