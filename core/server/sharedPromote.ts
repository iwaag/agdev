// general_workflow p2 (docs/shared-workflows.md *Promotion and its reverse*): the routes
// between a project's own workflow and a shared one.
//
// - promote: a project's published workflow → the text of a shared workflow, with what
//   was taken out (the project's settings) and node templates / fragments proposed where
//   nodes equal them. Nothing is written: the person or agent edits the text, then
//   `agdev core workflow shared put` writes it (the one writer, with its origin).
// - compare: every project's own workflow of an id against the materialization of the
//   shared one (or a draft of it) for that project, as a diff per project.
// - copyShared: a project's own copy of a shared workflow under another id.
import { stringify } from 'yaml'
import { acceptsRequests, type SharedReference, type Workflow, type WorkflowNode } from '../shared/model.ts'
import { lineDiff } from '../shared/nodeCatalog.ts'
import { expandGraph, SHARED_WORKFLOW_SCHEMA, sharedFromData, type Library, type SharedDef } from '../shared/sharedWorkflow.ts'
import { WORKFLOW_TALK } from '../shared/workflowTalk.ts'
import { materializeDef, readShared, type SharedReading } from './sharedWorkflows.ts'
import { RequestError, type Workspace } from './workspace.ts'

type OkReading = Extract<SharedReading, { state: 'ok' }>
async function okReading(): Promise<OkReading> {
  const r = await readShared({ maxAgeMs: 0 })
  if (r.state !== 'ok') throw new RequestError(409, r.problem, { code: 'shared-unavailable' })
  return r
}

async function ownFileOf(ws: Workspace, id: string): Promise<{ file: string; text: string; workflow: Workflow } | null> {
  for (const f of await ws.ownWorkflowFiles()) {
    const r = await ws.readOwnWorkflowFileRaw(f)
    if (r.workflow?.id === id && r.text !== null) return { file: f, text: r.text, workflow: r.workflow }
  }
  return null
}

// ---- promote ---------------------------------------------------------------------------

export interface Promotion { text: string; taken: string[]; proposed: string[]; project: string; file: string }

const sameText = (a?: string, b?: string) => (a ?? '').trim().replace(/\s+/g, ' ') === (b ?? '').trim().replace(/\s+/g, ' ')
// A node equals an expanded node (a template's, or a fragment's) when it does the same:
// type, description and, where both say, confirms/activity.
const sameNode = (n: WorkflowNode, t: WorkflowNode) => n.type === t.type && sameText(n.description, t.description) && (n.confirms ?? '') === (t.confirms ?? '') && (n.activity ?? '') === (t.activity ?? '')

export async function promote(ws: Workspace, id: string, o: { scope?: string } = {}): Promise<Promotion> {
  await (await import('./sharedWorkflows.ts')).refuseClusterWrite('promote a workflow into the shared ones')
  const own = await ownFileOf(ws, id)
  if (!own) throw new RequestError(404, `the project of ${ws.reg.id} has no own workflow "${id}"`)
  const reading = await okReading()
  const w = own.workflow
  const project = (await ws.readProject().catch(() => ({ project: undefined }))).project
  const pid = project?.id ?? ws.reg.project ?? ws.reg.id
  const taken: string[] = []
  const proposed: string[] = []
  if (Object.keys(w.repositories).length) taken.push(`repositories: ${Object.entries(w.repositories).map(([k, b]) => `${k} ${b.path} ${b.access}`).join('; ')} (the project's; a node naming none binds all of them)`)
  const ex = w.execution
  const placement = (['agent', 'profile', 'node'] as const).filter(k => ex[k]).map(k => `${k} ${ex[k]}`)
  if (placement.length) taken.push(`execution ${placement.join(', ')} (the project's: resolved, or its reference)`)
  const otherGuides = ex.guides.filter(g => { const m = /^([a-z0-9][a-z0-9_.-]*):/.exec(g); return m && m[1] !== pid })
  const ownGuides = ex.guides.filter(g => !otherGuides.includes(g))
  if (ownGuides.length) taken.push(`guides ${ownGuides.join(', ')} (the project's own: its reference names them, execution.guides)`)
  if (Object.keys(w.layout.nodes).length) taken.push('layout')
  if (Object.keys(w.approvals).length) taken.push(`approvals (${Object.keys(w.approvals).join(', ')}): a shared workflow is grounded instead`)
  // Nodes: templates first, then runs of nodes that equal a fragment.
  const nodes: Record<string, Record<string, unknown>> = {}
  for (const [k, n] of Object.entries(w.nodes)) {
    if (n.type === WORKFLOW_TALK) { nodes[k] = { system: WORKFLOW_TALK }; continue }
    if (n.fragment?.position) { nodes[k] = { fragment: n.fragment.id, ...structuredClone(n.fragment.spec ?? {}) }; continue }
    const t = [...reading.lib.templates.values()].find(t => sameNode(n, { type: t.type, name: t.name, description: t.description, repositories: [] }))
      ?? (n.template && reading.lib.templates.get(n.template.id) && sameText(n.description, reading.lib.templates.get(n.template.id)!.description) ? reading.lib.templates.get(n.template.id) : undefined)
    if (t) {
      nodes[k] = { template: t.id, ...(n.name && n.name !== t.name ? { name: n.name } : {}) }
      proposed.push(`node ${k}: {template: ${t.id}} (r${t.revision}; same type and description)`)
      continue
    }
    const { repositories: _r, template: _t, fragment: _f, ...rest } = n
    const written: Record<string, unknown> = {}
    for (const [f, v] of Object.entries(rest)) if (v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)) written[f] = v
    nodes[k] = written
    if (n.repositories.length) taken.push(`node ${k} repositories [${n.repositories.join(', ')}]`)
  }
  let edges = w.edges.map(e => ({ ...e }))
  for (const f of reading.fragments) {
    const g = expandGraph(f, reading.lib, [])
    if (!g.entry || !g.exit) continue
    // The fragment's chain, entry to exit (fragments are chains here; a branching one is not proposed).
    const chain: string[] = [g.entry]
    while (chain.length <= Object.keys(g.nodes).length) { const next = g.edges.filter(e => e.from === chain.at(-1)); if (next.length !== 1) break; chain.push(next[0].to) }
    if (chain.at(-1) !== g.exit || chain.length !== Object.keys(g.nodes).length) continue
    for (const start of Object.keys(w.nodes)) {
      const run: string[] = [start]
      let ok = sameNode(w.nodes[start], g.nodes[chain[0]])
      for (let i = 1; ok && i < chain.length; i++) {
        const next = edges.filter(e => e.from === run.at(-1))
        ok = next.length === 1 && next[0].to in w.nodes && sameNode(w.nodes[next[0].to], g.nodes[chain[i]]) && edges.filter(e => e.to === next[0].to).length === 1
        if (ok) run.push(next[0].to)
      }
      if (!ok || !run.every(r => r in nodes)) continue
      const pos = f.id in nodes ? `${f.id}-1` : f.id
      for (const r of run) delete nodes[r]
      nodes[pos] = { fragment: f.id }
      edges = edges.filter(e => !(run.includes(e.from) && run.includes(e.to))).map(e => ({ from: run.at(-1) === e.from ? pos : e.from, to: run[0] === e.to ? pos : e.to }))
      proposed.push(`nodes ${run.join(' → ')}: {fragment: ${f.id}} (r${f.revision}; the same nodes)`)
      break
    }
  }
  const stored = reading.workflows.find(d => d.id === id)
  const doc: Record<string, unknown> = {
    schema: SHARED_WORKFLOW_SCHEMA, id: w.id, name: w.name, revision: stored ? stored.revision + 1 : 1,
    scope: o.scope ?? stored?.scope ?? 'on-reference',
    origin: [{ kind: 'wish', by: '<whose words: the person who asked for it>', said: '<conversation>#<message> | <project>/<workflow>/<run> | their words>' }],
    intent: w.intent,
    serves: w.serves?.when ? w.serves : { when: '<which requests this is for, in their words>' },
    ...(Object.keys(w.documentation).length ? { documentation: w.documentation } : {}),
    intake: { requests: acceptsRequests(w) },
    ...(otherGuides.length ? { guides: otherGuides } : {}),
    ...(ex.lane || ex.session ? { execution: { ...(ex.lane ? { lane: ex.lane } : {}), ...(ex.session ? { session: ex.session } : {}) } } : {}),
    nodes, edges,
  }
  const head = [
    `# Shared workflow (${SHARED_WORKFLOW_SCHEMA}) promoted from ${pid}/${own.file} (agdev core workflow shared promote).`,
    `# Edit it — origin (a person's wish, a braindump passage that says how this work should go), parameters ({{name}} in the intent and node texts; {{project}} and`,
    `# {{project.name}} are built in) — then write it with agdev core workflow shared put --file <this> --by <who>.`,
    ...(taken.length ? ['# Taken out (the project\'s):', ...taken.map(t => `#   ${t}`)] : []),
    ...(proposed.length ? ['# Proposed:', ...proposed.map(t => `#   ${t}`)] : []),
  ]
  return { text: `${head.join('\n')}\n${stringify(doc, { lineWidth: 0 })}`, taken, proposed, project: pid, file: own.file }
}

// ---- compare ---------------------------------------------------------------------------

// What a definition does, for comparing a copy with a materialization: no layout,
// approvals or provenance; nodes and edges in a stable order; intake as requests.
// Texts compared by their words: line wrapping is not a difference.
const flat = (t: string) => (t ?? '').trim().replace(/\s+/g, ' ')
export function comparable(w: Workflow): string {
  const nodes = Object.fromEntries(Object.keys(w.nodes).sort().map(k => {
    const { template: _t, fragment: _f, specializes: _s, ...n } = w.nodes[k]
    return [k, { ...n, name: flat(n.name), description: flat(n.description), repositories: [...n.repositories].sort().map(r => `${r}=${w.repositories[r]?.path ?? '?'}`) }]
  }))
  return stringify({
    id: w.id, name: w.name, intent: flat(w.intent), ...(w.serves ? { serves: { when: flat(w.serves.when), not: flat(w.serves.not ?? ''), needs: flat(w.serves.needs ?? '') } } : {}), documentation: w.documentation,
    execution: { agent: w.execution.agent || '', profile: w.execution.profile || '', session: w.execution.session || '', node: w.execution.node || '', lane: w.execution.lane || '', guides: [...new Set(w.execution.guides)] },
    intake: { requests: acceptsRequests(w) },
    repositories: Object.fromEntries(Object.entries(w.repositories).map(([k, b]) => [k, `${b.path} ${b.access}`]).sort(([a], [b]) => a.localeCompare(b))),
    nodes, edges: [...w.edges].sort((a, b) => `${a.from}>${a.to}`.localeCompare(`${b.from}>${b.to}`)),
    ...(w.groups && Object.keys(w.groups).length ? { groups: w.groups } : {}),
  }, { lineWidth: 0 })
}

export interface Comparison { workspace: string; project: string; file?: string; same?: boolean; diff?: string; problems?: string[]; notes?: string[]; problem?: string }

// `draft`: a shared file not yet put (compared instead of the stored one). `refs`:
// per project, the reference it would have (with, execution, repositories); without
// one, its present reference or none.
export async function compare(workspaces: Workspace[], id: string, o: { draft?: string; refs?: Record<string, Omit<SharedReference, 'id'>> } = {}): Promise<Comparison[]> {
  const reading = await okReading()
  let def: SharedDef | undefined = reading.workflows.find(d => d.id === id)
  let lib: Library = reading.lib
  if (o.draft !== undefined) {
    const { parse } = await import('yaml')
    const r = sharedFromData(parse(o.draft), 'workflow', `${'workflows'}/${id}.yaml`)
    if (r.issues.length) throw new RequestError(422, r.issues.map(i => `${i.path}: ${i.message}`).join('; '))
    def = r.def
    lib = reading.lib
  }
  if (!def) throw new RequestError(404, `no shared workflow "${id}" in the store (give a draft with --file)`)
  const out: Comparison[] = []
  for (const ws of workspaces) {
    const project = (await ws.readProject().catch(() => ({ project: undefined }))).project?.id ?? ws.reg.project ?? ws.reg.id
    try {
      const own = await ownFileOf(ws, id)
      const present = (await ws.readProject().catch(() => ({ project: undefined }))).project?.workflows?.shared?.find(r => r.id === id)
      const given = o.refs?.[project]
      const ref: SharedReference | undefined = given ? { id, ...given } : present
      if (!own && !present) continue
      const m = await materializeDef(ws, def, reading, ref, { excludeIds: [id], lib })
      if (!own) { out.push({ workspace: ws.reg.id, project, same: true, notes: [`no own file; refers (${m.notes.join('; ')})`], problems: m.problems }); continue }
      const expanded = (await ws.readOwnWorkflowFile(own.file)).workflow ?? own.workflow
      const a = comparable(expanded), b = comparable(m.workflow)
      const d = lineDiff(a, b)
      const diff = d.some(x => x.op !== ' ') ? d.filter((x, i) => x.op !== ' ' || d.slice(Math.max(0, i - 2), i + 3).some(y => y.op !== ' ')).map(x => `${x.op} ${x.line}`).join('\n') : ''
      out.push({ workspace: ws.reg.id, project, file: own.file, same: !diff, diff, problems: m.problems, notes: m.notes })
    } catch (e) {
      out.push({ workspace: ws.reg.id, project, problem: (e as Error).message })
    }
  }
  return out
}

// general_workflow p3: a fragment draft against the copies. Each project's own workflow
// as it is (expanded) against the text it would have (`own`: per project, its new file,
// with {fragment: <draft id>} positions), expanded with the catalog's fragments and the draft.
export async function compareFragment(workspaces: Workspace[], draft: string, own: Record<string, string>): Promise<Comparison[]> {
  const reading = await okReading()
  const { parse } = await import('yaml')
  const raw = parse(draft) as { id?: string }
  const r = sharedFromData(raw, 'fragment', `workflows/fragments/${raw?.id ?? 'draft'}.yaml`)
  if (r.issues.length) throw new RequestError(422, r.issues.map(i => `${i.path}: ${i.message}`).join('; '))
  const lib: Library = { templates: reading.lib.templates, fragments: new Map([...reading.lib.fragments, [r.def.id, r.def]]) }
  const { parseWorkflow } = await import('./yamlDoc.ts')
  const { expandPositions } = await import('../shared/sharedWorkflow.ts')
  const { identityOf } = await import('./sharedWorkflows.ts')
  const out: Comparison[] = []
  for (const ws of workspaces) {
    const project = (await ws.readProject().catch(() => ({ project: undefined }))).project?.id ?? ws.reg.project ?? ws.reg.id
    const text = own[project]
    if (text === undefined) continue
    try {
      const p = parseWorkflow(text)
      if (!p.ok) { out.push({ workspace: ws.reg.id, project, problem: `the new text: ${p.problem.message}` }); continue }
      const id = p.model.id
      const cur = await ownFileOf(ws, id)
      if (!cur) { out.push({ workspace: ws.reg.id, project, problem: `no own workflow "${id}" to compare with` }); continue }
      const before = (await ws.readOwnWorkflowFile(cur.file)).workflow ?? cur.workflow
      const e = expandPositions(p.model, lib, await identityOf(ws))
      const d = lineDiff(comparable(before), comparable(e.workflow))
      const diff = d.some(x => x.op !== ' ') ? d.filter((x, i) => x.op !== ' ' || d.slice(Math.max(0, i - 2), i + 3).some(y => y.op !== ' ')).map(x => `${x.op} ${x.line}`).join('\n') : ''
      out.push({ workspace: ws.reg.id, project, file: cur.file, same: !diff, diff, problems: e.problems, notes: e.fragments.map(f => `${f.id} r${f.revision} at ${f.at}${f.with ? `; with ${f.with.join(', ')}` : ''}${f.replace ? `; replace ${f.replace.join(', ')}` : ''}${f.omit ? `; omit ${f.omit.join(', ')}` : ''}`) })
    } catch (e) {
      out.push({ workspace: ws.reg.id, project, problem: (e as Error).message })
    }
  }
  return out
}

// ---- copy ------------------------------------------------------------------------------

// A project's own copy of a shared workflow (any scope) under another id: the
// materialization for that project, without the shared provenance, as a new file of
// devdocs/workflows in the checkout (not committed). Generalizes the creation template
// *Free work*.
export async function copyShared(ws: Workspace, id: string, as: string, o: { name?: string } = {}): Promise<{ file: string; text: string }> {
  const reading = await okReading()
  const def = reading.workflows.find(d => d.id === id)
  if (!def) throw new RequestError(404, `no shared workflow "${id}" in the store`)
  if (await ownFileOf(ws, as)) throw new RequestError(409, `the project already has a workflow "${as}"`)
  const ref = (await ws.readProject().catch(() => ({ project: undefined }))).project?.workflows?.shared?.find(r => r.id === id)
  const m = await materializeDef(ws, def, reading, ref)
  if (m.problems.length) throw new RequestError(422, `shared workflow ${id} does not materialize for this project: ${m.problems.join('; ')}`)
  const w = structuredClone(m.workflow)
  w.id = as
  if (o.name) w.name = o.name
  delete w.shared
  const { newWorkflowText } = await import('./yamlDoc.ts')
  const text = newWorkflowText(w).replace(/^#[^\n]*\n/, `# A copy of the shared workflow ${id} r${def.revision} (agdev core workflow shared copy), now this project's own.\n`)
  const dir = await ws.workflowsDir()
  if (!dir.exists) throw new RequestError(409, `cannot create a workflow: ${dir.reason}`)
  const { createExclusive, inside } = await import('./files.ts')
  const file = `${as}.yaml`
  try { await createExclusive(await inside(ws.root, `devdocs/workflows/${file}`), text) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new RequestError(409, `${file} already exists`)
    throw e
  }
  return { file: `devdocs/workflows/${file}`, text }
}
