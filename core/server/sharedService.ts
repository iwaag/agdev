// general_workflow p4 (docs/shared-workflows.md *Over HTTP*): the store of shared workflows
// and fragments as the browser reads and writes it. Every read and write goes through
// server/sharedWorkflows.ts (the one reader and writer) and server/sharedPromote.ts; this
// module adds what a page needs around them: who refers to what, where a fragment is used,
// what a draft would change for each of them, and the runs that keep an older revision.
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { parse as parseYaml, stringify } from 'yaml'
import { lineDiff } from '../shared/nodeCatalog.ts'
import type { SharedReference, Workflow } from '../shared/model.ts'
import { checkLibrary, expandGraph, expandPositions, markOf, materialize, parameterValues, sharedFromData, FRAGMENTS_DIR, SHARED_DIR, type Library, type SharedDef } from '../shared/sharedWorkflow.ts'
import { loadRegistry, observe } from './registry.ts'
import { assertWorkspaceAllowed, loadBoundary } from './boundary.ts'
import { RequestError, Workspace } from './workspace.ts'
import type { Gitea } from './gitea.ts'
import { identityOf, materializeDef, materializeFor, readShared, refuseClusterWrite, sourceLine, type SharedReading, type SharedSource } from './sharedWorkflows.ts'
import { comparable } from './sharedPromote.ts'
import { type Affected, type FragmentUse, type Kind, type MaterializedView, type NamedBy, type PositionEffect, type ProjectSharedView, type PromotionView, type ReferenceFacts, type ReferenceResult, type Referrer, type RunUse, type SharedCompareView, type SharedListingView, type SharedOneView, type SharedRunsView } from '../shared/views/sharedService.ts'
export { type Affected, type FragmentUse, type MaterializedView, type NamedBy, type PositionEffect, type ProjectSharedView, type PromotionView, type ReferenceFacts, type ReferenceResult, type Referrer, type RunUse, type SharedChild, type SharedCompareView, type SharedListingView, type SharedOneView, type SharedRevision, type SharedRunsView } from '../shared/views/sharedService.ts'

export interface SharedCtx { registryFile: string; area: string; gitea?: Gitea; giteaProblem?: string }
type OkReading = Extract<SharedReading, { state: 'ok' }>

// ---- the views a page reads (the browser contract; shared/views/sharedService.ts) -----


// ---- the projects, as the store sees them ---------------------------------------------

export interface PositionUse { at: string; id: string; with?: string[]; replace?: string[]; omit?: string[] }
interface ProjectFacts {
  ws: Workspace; workspace: string; project: string; name: string
  refs: SharedReference[]
  own: { file: string; id: string; name: string; positions: PositionUse[]; delegates: { node: string; project: string; workflow: string }[] }[]
}
const keysOf = (spec?: { with?: object; replace?: object; omit?: string[] }) => ({
  ...(spec?.with && Object.keys(spec.with).length ? { with: Object.keys(spec.with) } : {}),
  ...(spec?.replace && Object.keys(spec.replace).length ? { replace: Object.keys(spec.replace) } : {}),
  ...(spec?.omit?.length ? { omit: [...spec.omit] } : {}),
})

let factsCache: { at: number; key: string; list: ProjectFacts[] } | null = null
const FACTS_MAX_AGE_MS = 10_000
// One workspace per project (the first registered, as the CLI's compare), when it is available.
export async function projectFacts(ctx: SharedCtx, o: { fresh?: boolean } = {}): Promise<ProjectFacts[]> {
  const key = `${ctx.registryFile}\0${ctx.area}`
  if (!o.fresh && factsCache && factsCache.key === key && Date.now() - factsCache.at <= FACTS_MAX_AGE_MS) return factsCache.list
  const reg = await loadRegistry(ctx.registryFile)
  const boundary = await loadBoundary(ctx.registryFile, ctx.area)
  const seen = new Set<string>()
  const list: ProjectFacts[] = []
  await Promise.all(reg.workspaces.map(async w => {
    try {
      await assertWorkspaceAllowed(boundary, w, 'Reading')
      if (!(await observe(w)).available) return
    } catch { return }
    const ws = new Workspace(w)
    const read = await ws.readProject().catch(() => ({ project: undefined }))
    const project = read.project?.id || w.project || w.id
    const own: ProjectFacts['own'] = []
    for (const f of await ws.ownWorkflowFiles().catch(() => [] as string[])) {
      const r = await ws.readOwnWorkflowFileRaw(f).catch(() => null)
      if (!r?.workflow) continue
      const nodes = Object.entries(r.workflow.nodes)
      own.push({
        file: f, id: r.workflow.id, name: r.workflow.name,
        positions: nodes.filter(([, n]) => n.fragment?.position).map(([at, n]) => ({ at, id: n.fragment!.id, ...keysOf(n.fragment!.spec) })),
        delegates: nodes.filter(([, n]) => n.type === 'delegate' && n.workflow).map(([node, n]) => ({ node, project: n.project || project, workflow: n.workflow! })),
      })
    }
    list.push({ ws, workspace: w.id, project, name: read.project?.name || project, refs: read.project?.workflows?.shared ?? [], own })
  }))
  // The first registered workspace of a project speaks for it.
  const order = new Map(reg.workspaces.map((w, i) => [w.id, i]))
  list.sort((a, b) => (order.get(a.workspace) ?? 0) - (order.get(b.workspace) ?? 0))
  const out = list.filter(p => { if (seen.has(p.project)) return false; seen.add(p.project); return true }).sort((a, b) => a.project.localeCompare(b.project))
  factsCache = { at: Date.now(), key, list: out }
  return out
}

async function okReading(maxAgeMs = 10_000): Promise<OkReading> {
  const r = await readShared({ maxAgeMs })
  if (r.state !== 'ok') throw new RequestError(409, r.problem, { code: 'shared-unavailable' })
  return r
}

// ---- the reading -----------------------------------------------------------------------


const portable = (d: SharedDef) => ({ ...d })
function referrersOf(def: SharedDef, facts: ProjectFacts[]): Referrer[] {
  return facts.filter(p => def.scope === 'every-project' || p.refs.some(r => r.id === def.id)).map(p => {
    const reference = p.refs.find(r => r.id === def.id)
    const pv = parameterValues(def, { id: p.project, name: p.name }, reference?.with)
    const lacking = Object.entries(def.parameters ?? {}).filter(([k, x]) => x.required && !(reference?.with && k in reference.with) && x.default === undefined).map(([k]) => k)
    const ownCopy = p.own.find(o => o.id === def.id)?.file
    return { project: p.project, workspace: p.workspace, name: p.name, ...(reference ? { reference } : {}), lacking, problems: pv.problems, ...(ownCopy ? { ownCopy } : {}) }
  })
}
function fragmentUses(id: string, reading: OkReading, facts: ProjectFacts[]): FragmentUse[] {
  const out: FragmentUse[] = []
  for (const d of [...reading.workflows, ...reading.fragments]) for (const [at, n] of Object.entries(d.nodes)) {
    if (n.fragment !== id) continue
    out.push({ kind: 'shared', owner: d.id, ownerKind: d.kind, at, ...keysOf(n as never) })
  }
  for (const p of facts) for (const o of p.own) for (const pos of o.positions) if (pos.id === id) out.push({ kind: 'project', project: p.project, workspace: p.workspace, file: o.file, workflow: o.id, at: pos.at, ...keysOf({ with: Object.fromEntries((pos.with ?? []).map(k => [k, {}])), replace: Object.fromEntries((pos.replace ?? []).map(k => [k, {}])), omit: pos.omit }) })
  return out
}
// The fragments a definition holds, directly and through nested fragments.
function fragmentsIn(def: SharedDef, lib: Library, seen = new Set<string>()): string[] {
  for (const n of Object.values(def.nodes)) {
    const f = typeof n.fragment === 'string' ? n.fragment : null
    if (!f || seen.has(f)) continue
    seen.add(f)
    const inner = lib.fragments.get(f)
    if (inner) fragmentsIn(inner, lib, seen)
  }
  return [...seen]
}
const childOf = async (area: string, source: SharedSource) => {
  if (source.kind !== 'cluster') return null
  const s = await (await import('./catalog.ts')).loadCatalogSetting(area).catch(() => null)
  const web = source.web
  const page = s?.cluster?.page ? `${s.cluster.page.replace(/#.*$/, '').replace(/\/+$/, '')}/#/shared` : null
  return { web, page, commit: source.commit, stale: source.stale, validatedAt: source.validatedAt }
}

export async function sharedListing(ctx: SharedCtx, o: { fresh?: boolean } = {}): Promise<SharedListingView> {
  const reading = await readShared({ maxAgeMs: o.fresh ? 0 : 10_000 })
  if (reading.state !== 'ok') {
    const { nodeProvider } = await import('./nodeCatalog.ts')
    return { state: 'unavailable' as const, problem: reading.problem, child: await nodeProvider(ctx.area) === 'cluster' }
  }
  const facts = await projectFacts(ctx, o)
  const lib = reading.lib
  return {
    state: 'ok' as const, source: reading.source, sourceLine: sourceLine(reading.source), child: await childOf(ctx.area, reading.source),
    writable: reading.source.kind !== 'cluster', problems: reading.problems,
    workflows: reading.workflows.map(d => ({ def: portable(d), referring: referrersOf(d, facts), fragments: fragmentsIn(d, lib) })),
    fragments: reading.fragments.map(d => ({ def: portable(d), usedBy: fragmentUses(d.id, reading, facts), fragments: fragmentsIn(d, lib) })),
    projects: facts.map(p => ({ project: p.project, workspace: p.workspace, name: p.name, references: p.refs.map(r => r.id) })),
  }
}

function findDef(reading: OkReading, kind: Kind, id: string): SharedDef {
  const d = (kind === 'fragment' ? reading.fragments : reading.workflows).find(x => x.id === id)
  if (!d) throw new RequestError(404, `no ${kind === 'fragment' ? 'fragment' : 'shared workflow'} "${id}" in ${sourceLine(reading.source)}`)
  return d
}
const pathOf = (kind: Kind, id: string) => `${kind === 'fragment' ? FRAGMENTS_DIR : SHARED_DIR}/${id}.yaml`
// The text of a definition as a file (when the reading has no stored text: a child's, its origin's texts withheld).
export function textOf(d: SharedDef): string {
  if (d.text) return d.text
  const { kind: _k, path: _p, text: _t, ...rest } = d
  return stringify(rest, { lineWidth: 0 })
}

export async function sharedOne(ctx: SharedCtx, kind: Kind, id: string): Promise<SharedOneView> {
  const reading = await okReading()
  const def = findDef(reading, kind, id)
  const facts = await projectFacts(ctx)
  let revisions: { commit: string; at: string; author: string; subject: string }[] = []
  if (reading.source.kind === 'catalog') {
    const { catalogContextOf } = await import('./nodeCatalog.ts')
    revisions = await (await import('./catalog.ts')).catalogFileHistory(await catalogContextOf(ctx.area), pathOf(kind, id)).catch(() => [])
  }
  const web = reading.source.kind === 'catalog' ? reading.source.web : reading.source.kind === 'cluster' ? reading.source.web : ''
  const branch = reading.source.kind === 'catalog' || reading.source.kind === 'cluster' ? reading.source.branch : ''
  return {
    def: portable(def), text: textOf(def), path: pathOf(kind, id), source: reading.source, sourceLine: sourceLine(reading.source), child: await childOf(ctx.area, reading.source),
    writable: reading.source.kind !== 'cluster', revisions, web: web ? `${web}/src/branch/${branch}/${pathOf(kind, id)}` : '', commitWeb: web ? `${web}/commit/` : '',
    referring: kind === 'workflow' ? referrersOf(def, facts) : [] as Referrer[], usedBy: kind === 'fragment' ? fragmentUses(id, reading, facts) : [] as FragmentUse[],
    fragments: fragmentsIn(def, reading.lib),
  }
}

// ---- writing ---------------------------------------------------------------------------

export async function sharedPut(kind: Kind, id: string, input: { text: string; by: string; message?: string; expectRevision?: number }) {
  await refuseClusterWrite('write a shared workflow or fragment')
  let raw: unknown
  try { raw = parseYaml(input.text) } catch (e) { throw new RequestError(422, `not valid YAML: ${(e as Error).message}`) }
  const rid = (raw as { id?: unknown } | null)?.id
  if (rid !== id) throw new RequestError(422, `the file names id ${JSON.stringify(rid)}, not ${id}`)
  const rev = (raw as { revision?: unknown }).revision
  if (typeof input.expectRevision === 'number' && rev !== input.expectRevision + 1) throw new RequestError(409, `a change of revision ${input.expectRevision} is revision ${input.expectRevision + 1}, not ${String(rev)}`, { code: 'shared-stale' })
  const { putShared } = await import('./sharedWorkflows.ts')
  // workflow_oriented p3 ex2: a person's save of one that is marked (from runs, an agent's proposal) takes it.
  const parsed = sharedFromData(raw, kind, pathOf(kind, id)).def
  const take = markOf(parsed) && input.by?.trim() ? { kind: 'wish' as const, by: input.by.trim(), said: `#/shared r${String(rev)}`, at: new Date().toISOString() } : undefined
  try {
    return await putShared({ kind, text: input.text, by: input.by, message: input.message, ...(take ? { take } : {}) })
  } catch (e) {
    // A lost race says what the store holds now, so the page can show the other change.
    if (e instanceof RequestError && (e.detail as { code?: string } | undefined)?.code === 'shared-stale') {
      const now = await readShared({ maxAgeMs: 0 })
      const cur = now.state === 'ok' ? (kind === 'fragment' ? now.fragments : now.workflows).find(d => d.id === id) : undefined
      throw new RequestError(409, e.message, { code: 'shared-stale', current: cur ? { revision: cur.revision, text: textOf(cur) } : null })
    }
    throw e
  }
}

// workflow_oriented p3 ex2: a person takes a marked one (from runs, an agent's proposal) as theirs, as it is:
// a wish is added to its origin and nothing else changes (the revision stays, as a braindump linked as it is).
export async function takeShared(kind: Kind, id: string, input: { by: string; words?: string }) {
  await refuseClusterWrite('take a shared workflow or fragment')
  const by = input.by?.trim()
  if (!by) throw new RequestError(400, 'your name is required (by)')
  const reading = await okReading(0)
  const def = findDef(reading, kind, id)
  if (!markOf(def)) throw new RequestError(409, `${kind === 'fragment' ? 'fragment' : 'shared workflow'} ${id} is not marked: its origin already has a person's words, a braindump or an import`, { code: 'shared-not-marked' })
  const words = input.words?.trim()
  const { putShared } = await import('./sharedWorkflows.ts')
  return putShared({ kind, text: textOf(def), by, originOnly: true, message: `${kind === 'fragment' ? 'Fragment' : 'Shared workflow'} ${id} r${def.revision} taken by ${by} as theirs (workflow_oriented p3 ex2; nothing else changes)`,
    take: { kind: 'wish', by, said: words || `#/shared r${def.revision}`, at: new Date().toISOString() } })
}

// general_workflow p5: retiring a shared workflow or fragment. Refused while a project refers to it
// (or every project has it), or a position holds it, naming them; runs in progress keep their frozen
// definitions and are named. dryRun: what it would do, nothing written.
export async function retireShared(ctx: SharedCtx, kind: Kind, id: string, input: { by: string; why?: string; dryRun?: boolean }) {
  await refuseClusterWrite('retire a shared workflow or fragment')
  const reading = await okReading(0)
  const def = findDef(reading, kind, id)
  if (def.path === '(built-in freework)') throw new RequestError(409, 'the core\'s built-in freework is not a file of the store: there is nothing to retire', { code: 'shared-builtin' })
  const facts = await projectFacts(ctx, { fresh: true })
  const holders: string[] = []
  if (kind === 'workflow') {
    if (def.scope === 'every-project') holders.push(`it is every-project: all ${facts.length} projects have it (make it on-reference first, then retire it once nobody refers to it)`)
    else for (const r of referrersOf(def, facts)) holders.push(`project ${r.project} refers to it (project.yaml workflows.shared)`)
  } else for (const u of fragmentUses(id, reading, facts)) holders.push(u.kind === 'shared' ? `${u.ownerKind === 'fragment' ? 'fragment' : 'shared workflow'} ${u.owner} puts it at ${u.at}` : `${u.project} · ${u.workflow} puts it at ${u.at}`)
  const runs = await sharedRuns(ctx, kind, id).catch(() => ({ revision: def.revision, runs: [] as RunUse[] }))
  if (holders.length) throw new RequestError(409, `${kind === 'fragment' ? 'fragment' : 'shared workflow'} ${id} is still used, so it is not retired: ${holders.join('; ')}`, { code: 'shared-in-use', holders })
  const notes = runs.runs.map(r => `${r.project} · ${r.workflow}/${r.run} keeps r${r.revision} (its definition is frozen)`)
  if (input.dryRun) return { ok: true, dryRun: true, message: `Would retire ${pathOf(kind, id)} at revision ${def.revision}; nobody refers to it.${notes.length ? ` Runs in progress: ${notes.join('; ')}.` : ''}`, runs: runs.runs }
  const { removeShared } = await import('./sharedWorkflows.ts')
  const r = await removeShared({ kind, id, by: input.by, why: input.why })
  return { ...r, runs: runs.runs, ...(notes.length ? { message: `${r.message} Runs in progress: ${notes.join('; ')}.` } : {}) }
}

// ---- who is affected ---------------------------------------------------------------------

const diffOf = (a: string, b: string) => {
  const d = lineDiff(a, b)
  return d.some(x => x.op !== ' ') ? d.filter((x, i) => x.op !== ' ' || d.slice(Math.max(0, i - 2), i + 3).some(y => y.op !== ' ')).map(x => `${x.op} ${x.line}`).join('\n') : ''
}
function parseDraft(kind: Kind, id: string, text: string): SharedDef {
  let raw: unknown
  try { raw = parseYaml(text) } catch (e) { throw new RequestError(422, `not valid YAML: ${(e as Error).message}`) }
  const r = sharedFromData(raw, kind, pathOf(kind, id))
  if (r.issues.length) throw new RequestError(422, r.issues.map(i => `${i.path}: ${i.message}`).join('; '), { code: 'shared-invalid', issues: r.issues })
  return r.def
}

// A draft (or the stored file when there is none) against what every referring project
// has now (a shared workflow), or every position that holds it (a fragment).
export async function sharedCompare(ctx: SharedCtx, kind: Kind, id: string, text: string): Promise<SharedCompareView> {
  const reading = await okReading()
  const facts = await projectFacts(ctx)
  const draft = parseDraft(kind, id, text)
  const stored = (kind === 'fragment' ? reading.fragments : reading.workflows).find(d => d.id === id)
  const runs = await sharedRuns(ctx, kind, id).catch(() => ({ revision: stored?.revision ?? 0, runs: [] as RunUse[] }))
  if (kind === 'workflow') {
    const before = stored ? referrersOf(stored, facts) : []
    const after = referrersOf(draft, facts)
    const projects = [...new Set([...before, ...after].map(r => r.project))].sort()
    const out: Affected[] = []
    for (const project of projects) {
      const p = facts.find(x => x.project === project)!
      const a = after.find(r => r.project === project)
      const base = { project, workspace: p.workspace, ...(a?.ownCopy ? { ownCopy: a.ownCopy } : {}) }
      try {
        if (!a) { out.push({ ...base, state: 'gone', problems: [`with this change ${project} no longer has ${id} (scope ${draft.scope})`] }); continue }
        const now = stored && before.some(r => r.project === project) ? await materializeFor(p.ws, id) : null
        const next = await materializeDef(p.ws, draft, reading, a.reference)
        const fresh = next.problems.filter(x => !(now?.problems ?? []).includes(x))
        const diff = now ? diffOf(comparable(now.workflow), comparable(next.workflow)) : ''
        out.push({ ...base, state: fresh.length ? 'problem' : !now ? 'new' : diff ? 'changed' : 'unchanged', ...(diff ? { diff } : {}), ...(next.problems.length ? { problems: next.problems } : {}), ...(a.lacking.length ? { lacking: a.lacking } : {}) })
      } catch (e) { out.push({ ...base, state: 'problem', problem: (e as Error).message }) }
    }
    return { kind, id, revision: draft.revision, stored: stored?.revision ?? 0, projects: out, runs: runs.runs, check: checkWith(reading, draft) }
  }
  // A fragment: every position that holds it, expanded with the stored and the draft fragment.
  const libNext: Library = { templates: reading.lib.templates, fragments: new Map([...reading.lib.fragments, [draft.id, draft]]) }
  const positions: PositionEffect[] = []
  for (const use of fragmentUses(id, reading, facts)) {
    try {
      if (use.kind === 'shared') {
        const owner = (use.ownerKind === 'fragment' ? reading.fragments : reading.workflows).find(d => d.id === use.owner)!
        const pa: string[] = [], pb: string[] = []
        const graph = (lib: Library, problems: string[]) => owner.kind === 'fragment'
          ? flatGraph(expandGraph(owner, lib, problems, [owner.id]))
          : materialize(owner, lib, { repositories: {}, execution: { agent: '', profile: '', guides: [] } }, { id: owner.id, revision: owner.revision, catalog: '' }).workflow
        const a = graph(reading.lib, pa), b = graph(libNext, pb)
        const fresh = pb.filter(x => !pa.includes(x))
        const diff = diffOf(comparable(a), comparable(b))
        positions.push({ use, state: fresh.length ? 'problem' : diff ? 'changed' : 'unchanged', ...(diff ? { diff } : {}), ...(fresh.length ? { problems: fresh } : {}) })
      } else {
        const p = facts.find(x => x.project === use.project)!
        const raw = (await p.ws.readOwnWorkflowFileRaw(use.file)).workflow
        if (!raw) throw new Error(`${use.file} does not read`)
        const who = await identityOf(p.ws)
        const a = expandPositions(raw, reading.lib, who), b = expandPositions(raw, libNext, who)
        const fresh = b.problems.filter(x => !a.problems.includes(x))
        const diff = diffOf(comparable(a.workflow), comparable(b.workflow))
        positions.push({ use, state: fresh.length ? 'problem' : diff ? 'changed' : 'unchanged', ...(diff ? { diff } : {}), ...(fresh.length ? { problems: fresh } : {}) })
      }
    } catch (e) { positions.push({ use, state: 'problem', problems: [(e as Error).message] }) }
  }
  return { kind, id, revision: draft.revision, stored: stored?.revision ?? 0, positions, runs: runs.runs, check: checkWith(reading, draft) }
}
function flatGraph(g: ReturnType<typeof expandGraph>): Workflow {
  return { schema: '', id: '', name: '', intent: '', documentation: { policy: 'default' }, execution: { agent: '', profile: '', guides: [] }, intake: { requests: true }, repositories: {}, nodes: g.nodes, edges: g.edges, approvals: {}, layout: { nodes: {} } } as unknown as Workflow
}
// The store's check with the draft in it (what putShared would refuse).
function checkWith(reading: OkReading, def: SharedDef): string[] {
  const others = [...reading.workflows, ...reading.fragments].filter(d => !(d.kind === def.kind && d.id === def.id) && d.path !== '(built-in freework)')
  const lib: Library = { templates: reading.lib.templates, fragments: new Map([...reading.fragments.filter(f => f.id !== def.id || def.kind !== 'fragment'), ...(def.kind === 'fragment' ? [def] : [])].map(f => [f.id, f])) }
  return checkLibrary([...others, def], lib)
}

// ---- runs that keep a revision --------------------------------------------------------------

const DONE = new Set(['completed', 'cancelled'])
// Runs in progress that were made from this shared workflow (or hold this fragment),
// with the revision their run.json names. They keep it: a definition is frozen at creation.
export async function sharedRuns(ctx: SharedCtx, kind: Kind, id: string): Promise<SharedRunsView> {
  const reading = await okReading()
  const def = (kind === 'fragment' ? reading.fragments : reading.workflows).find(d => d.id === id)
  const revision = def?.revision ?? 0
  const facts = await projectFacts(ctx)
  const { runRefs } = await import('./runs.ts')
  const { runSpace } = await import('./runspace.ts')
  // Which workflows' runs may hold it.
  const holders = new Map<string, Set<string>>() // project → workflow ids
  const add = (project: string, wf: string) => { if (!holders.has(project)) holders.set(project, new Set()); holders.get(project)!.add(wf) }
  if (kind === 'workflow') for (const r of referrersOf(def ?? ({ id, scope: 'on-reference', parameters: {} } as unknown as SharedDef), facts)) add(r.project, id)
  else {
    const shared = [...reading.workflows].filter(d => fragmentsIn(d, reading.lib).includes(id))
    for (const d of shared) for (const r of referrersOf(d, facts)) add(r.project, d.id)
    for (const p of facts) for (const o of p.own) if (o.positions.length) add(p.project, o.id)
  }
  const out: RunUse[] = []
  await Promise.all([...holders].map(async ([project, wfs]) => {
    const p = facts.find(x => x.project === project)
    if (!p) return
    for (const wf of wfs) {
      for (const ref of await runRefs(p.ws, wf).catch(() => [])) {
        try {
          const space = await runSpace(p.ws, ref)
          const rec = JSON.parse(await readFile(join(space.root, 'devdocs', 'runs', ref.workflow, ref.run, 'run.json'), 'utf8')) as { execution?: { state?: string }; cancelled?: unknown; definition?: { workflows?: Record<string, { shared?: { id: string; revision: number }; fragments?: { id: string; revision: number }[] }> } }
          const state = rec.execution?.state ?? 'not-started'
          if (DONE.has(state) || rec.cancelled) continue
          const entries = Object.values(rec.definition?.workflows ?? {})
          const rev = kind === 'workflow' ? entries.find(e => e.shared?.id === id)?.shared?.revision : entries.flatMap(e => e.fragments ?? []).find(f => f.id === id)?.revision
          if (rev === undefined) continue
          out.push({ project, workspace: p.workspace, workflow: ref.workflow, run: ref.run, state, revision: rev, older: rev < revision, href: `#/ws/${encodeURIComponent(p.workspace)}/run/${encodeURIComponent(ref.workflow)}/${encodeURIComponent(ref.run)}` })
        } catch { /* a run that cannot be read is not counted */ }
      }
    }
  }))
  out.sort((a, b) => `${a.project}/${a.workflow}/${a.run}`.localeCompare(`${b.project}/${b.workflow}/${b.run}`))
  return { revision, runs: out }
}

// ---- one project ----------------------------------------------------------------------------

export async function sharedMaterialize(ctx: SharedCtx, id: string, workspace: string): Promise<MaterializedView> {
  const facts = await projectFacts(ctx)
  const p = facts.find(x => x.workspace === workspace) ?? facts.find(x => x.project === workspace)
  if (!p) throw new RequestError(404, `no available workspace "${workspace}"`)
  const m = await materializeFor(p.ws, id, { maxAgeMs: 0 })
  if (!m) throw new RequestError(404, `project ${p.project} has no shared workflow "${id}" (every-project ones, and the on-reference ones its project.yaml names)`)
  const reference = p.refs.find(r => r.id === id)
  return { project: p.project, workspace: p.workspace, text: m.text, workflow: m.workflow, problems: m.problems, notes: m.notes, ...(reference ? { reference } : {}) }
}

// A project's view of the store: what it has, and the on-reference ones it could add.
export async function projectShared(ctx: SharedCtx, ws: Workspace): Promise<ProjectSharedView> {
  const reading = await okReading()
  const read = await ws.readProject().catch(() => ({ project: undefined }))
  const project = read.project?.id || ws.reg.project || ws.reg.id
  const refs = read.project?.workflows?.shared ?? []
  const facts = await projectFacts(ctx)
  const own = facts.find(p => p.workspace === ws.reg.id)?.own ?? []
  const pv = (d: SharedDef, ref?: SharedReference) => parameterValues(d, { id: project, name: read.project?.name || project }, ref?.with)
  const lacking = (d: SharedDef, ref?: SharedReference) => Object.entries(d.parameters ?? {}).filter(([k, x]) => x.required && !(ref?.with && k in ref.with) && x.default === undefined).map(([k]) => k)
  const has = reading.workflows.filter(d => d.scope === 'every-project' || refs.some(r => r.id === d.id)).map(d => {
    const ref = refs.find(r => r.id === d.id)
    return { id: d.id, name: d.name, revision: d.revision, scope: d.scope, parameters: d.parameters ?? {}, ...(ref ? { reference: ref } : {}), lacking: lacking(d, ref), problems: pv(d, ref).problems, ownCopy: own.find(o => o.id === d.id)?.file ?? null }
  })
  const could = reading.workflows.filter(d => d.scope === 'on-reference' && !refs.some(r => r.id === d.id)).map(d => ({ id: d.id, name: d.name, revision: d.revision, parameters: d.parameters ?? {}, intent: d.intent, ownCopy: own.find(o => o.id === d.id)?.file ?? null }))
  const dangling = refs.filter(r => !reading.workflows.some(d => d.id === r.id)).map(r => r.id)
  return { project, writable: true, has, could, dangling, source: sourceLine(reading.source) }
}

// What names a project's workflow: delegate nodes of every project, and its runs in progress.
async function namedBy(ctx: SharedCtx, project: string, workspace: string, id: string): Promise<NamedBy> {
  const facts = await projectFacts(ctx, { fresh: true })
  const delegations = facts.flatMap(p => p.own.flatMap(o => o.delegates.filter(d => d.project === project && d.workflow === id).map(d => ({ project: p.project, workflow: o.id, node: d.node }))))
  const runs = (await sharedRuns(ctx, 'workflow', id).catch(() => ({ runs: [] as RunUse[] }))).runs.filter(r => r.workspace === workspace)
  return { delegations, runs }
}

// The project.yaml reference to an on-reference shared workflow: added or changed (PUT)
// or removed (DELETE), in a path-limited commit on the published head, as `adopt --refer`.
// workflow_oriented p3 ex2: `note` — what the commit says of where the change comes from (agdev core workflow shared
// refer from a make-workflow run: the run and the review); otherwise the browser's.
export async function putReference(ctx: SharedCtx, ws: Workspace, id: string, input: { reference?: Omit<SharedReference, 'id'>; remove?: boolean; by: string; dryRun?: boolean; note?: string }): Promise<ReferenceResult> {
  const by = input.by?.trim()
  if (!by) throw new RequestError(400, 'who makes the change is required (by)')
  const reading = await okReading(0)
  const def = reading.workflows.find(d => d.id === id)
  if (!input.remove && !def) throw new RequestError(404, `no shared workflow "${id}" in ${sourceLine(reading.source)}`)
  const { fastForward, commitPaths } = await import('./basics.ts')
  const env = ctx.gitea ? await ctx.gitea.gitEnv() : {}
  const read0 = await ws.readProject().catch(() => ({ project: undefined, text: null }))
  const project = read0.project?.id || ws.reg.project || ws.reg.id
  const named = input.remove ? await namedBy(ctx, project, ws.reg.id, id) : null
  if (input.dryRun) return { ok: true, dryRun: true, namedBy: named, message: input.remove ? `would remove the reference to ${id}` : `would set the reference to ${id}` }
  const ff = await fastForward(ws, env)
  if (ff) throw new RequestError(409, ff)
  const read = await ws.readProject()
  if (read.text === null) throw new RequestError(409, 'the project has no project.yaml')
  const { parseSubset, STRINGIFY } = await import('./yamlDoc.ts')
  const p = parseSubset(read.text)
  if (!p.ok) throw new RequestError(422, `project.yaml cannot be read: ${p.problem.message}`)
  const cur = (p.doc.getIn(['workflows', 'shared']) as { toJSON?: () => unknown } | undefined)?.toJSON?.() as unknown[] | undefined ?? []
  const idOf = (x: unknown) => (typeof x === 'string' ? x : (x as { id?: string }).id)
  let entry: unknown = null
  if (!input.remove) {
    const r = input.reference ?? {}
    const clean: Record<string, unknown> = { id }
    if (r.with && Object.keys(r.with).length) clean.with = Object.fromEntries(Object.entries(r.with).filter(([, v]) => typeof v === 'string'))
    if (r.with) for (const k of Object.keys(r.with)) if (!def!.parameters?.[k]) throw new RequestError(422, `${id} has no parameter "${k}"`)
    const ex = Object.fromEntries(Object.entries(r.execution ?? {}).filter(([k, v]) => k === 'guides' ? Array.isArray(v) && v.length : typeof v === 'string' && v))
    if (Object.keys(ex).length) clean.execution = ex
    if (r.repositories && Object.keys(r.repositories).length) clean.repositories = r.repositories
    entry = Object.keys(clean).length === 1 ? id : clean
  }
  const existed = cur.some(x => idOf(x) === id)
  if (input.remove && !existed) throw new RequestError(404, `project.yaml does not refer to ${id}`)
  const next = input.remove ? cur.filter(x => idOf(x) !== id) : existed ? cur.map(x => (idOf(x) === id ? entry : x)) : [...cur, entry]
  if (next.length) p.doc.setIn(['workflows', 'shared'], p.doc.createNode(next))
  else if (p.doc.hasIn(['workflows', 'shared'])) { p.doc.deleteIn(['workflows', 'shared']); const w = p.doc.get('workflows') as { items?: unknown[] } | undefined; if (w && Array.isArray(w.items) && !w.items.length) p.doc.delete('workflows') }
  const text = p.doc.toString(STRINGIFY)
  // The project must still read after the change.
  const { projectFromData } = await import('../shared/model.ts')
  const check = projectFromData(parseYaml(text))
  if (check.issues.length) throw new RequestError(422, `project.yaml would not read: ${check.issues.map(i => `${i.path}: ${i.message}`).join('; ')}`)
  const { atomicWrite } = await import('./files.ts')
  await atomicWrite(join(ws.root, 'project.yaml'), text)
  const how = input.note ?? `general_workflow p4, by ${by} in the browser`
  const message = input.remove ? `Stop referring to the shared ${id} (${how})` : `${existed ? 'Change' : 'Refer to'} the shared ${id} of the owner's catalog in project.yaml (${how})`
  const c = await commitPaths(ws, ['project.yaml'], message, true, env)
  factsCache = null
  return { ok: !c.publishError, ...c, namedBy: named, message: `${input.remove ? 'Removed' : existed ? 'Changed' : 'Added'} the reference to ${id}${c.commit ? `; committed ${c.commit}` : ''}${c.pushed ? ', pushed' : ''}${c.publishError ? `; NOT PUBLISHED: ${c.publishError}` : ''}.` }
}
export async function referenceFacts(ctx: SharedCtx, ws: Workspace, id: string): Promise<ReferenceFacts> {
  const read = await ws.readProject().catch(() => ({ project: undefined }))
  const project = read.project?.id || ws.reg.project || ws.reg.id
  return { reference: read.project?.workflows?.shared?.find(r => r.id === id) ?? null, namedBy: await namedBy(ctx, project, ws.reg.id, id) }
}

// A project's own copy of a shared workflow, committed and published (copyShared, then a
// path-limited commit) so that the project's list shows it.
export async function copyToProject(ctx: SharedCtx, ws: Workspace, id: string, input: { as: string; name?: string; by: string }) {
  const by = input.by?.trim()
  if (!by) throw new RequestError(400, 'who makes the change is required (by)')
  const { fastForward, commitPaths } = await import('./basics.ts')
  const env = ctx.gitea ? await ctx.gitea.gitEnv() : {}
  const ff = await fastForward(ws, env)
  if (ff) throw new RequestError(409, ff)
  const { copyShared } = await import('./sharedPromote.ts')
  const r = await copyShared(ws, id, input.as, { name: input.name })
  const c = await commitPaths(ws, [r.file], `A copy of the shared ${id} as this project's own ${input.as} (general_workflow p4, by ${by} in the browser)`, true, env)
  factsCache = null
  return { ok: !c.publishError, file: r.file, ...c, message: `Wrote ${r.file}${c.commit ? `; committed ${c.commit}` : ''}${c.pushed ? ', pushed' : ''}${c.publishError ? `; NOT PUBLISHED: ${c.publishError}` : ''}.` }
}

export async function promoteFrom(ctx: SharedCtx, workspace: string, id: string, scope?: string): Promise<PromotionView> {
  const facts = await projectFacts(ctx)
  const p = facts.find(x => x.workspace === workspace) ?? facts.find(x => x.project === workspace)
  if (!p) throw new RequestError(404, `no available workspace "${workspace}"`)
  const { promote } = await import('./sharedPromote.ts')
  return { workspace: p.workspace, ...(await promote(p.ws, id, { scope })) }
}
