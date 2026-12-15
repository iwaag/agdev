// Which workflow serves what (workflow_oriented p1, docs/delegation.md *Choosing a workflow*).
//
// Two readings, from the projects' published heads and the shared store at one reading:
// - the correspondence: for a project, every workflow a request can reach (its own first,
//   then the shared ones it has) with what each serves and whether a request to it would be
//   delivered, then the fragments with what they serve (what can stand at freework's
//   placeholder), then the two closing lines; without a project, the shared workflows once
//   and per project only its own.
// - the details of one workflow as a run of it in that project would have them.
// `agdev core workflows`, GET api/workflows[/<project>[/<workflow>]], and the workflow rows of
// `agdev core delegate targets` and `agdev core projects show` all read from here.
import type { AccessContext } from './access.ts'
import { loadRegistry, type Registration } from './registry.ts'
import { acceptsRequests, type Serves, type Workflow } from '../shared/model.ts'
import { sharedIdOf, parameterValues, type SharedDef } from '../shared/sharedWorkflow.ts'
import type { PublishedWorkspace } from './published.ts'

export const NOTHING_FITS = 'Nothing fits: freework, which every project has (its talk agrees the run\'s graph with the requester).'
// workflow_oriented p3 ex2: where to ask — a workflow is made where the wish arrived.
export const KEEPS_COMING = 'The same kind of request keeps coming and no workflow says how it should go: make-workflow (every project has it) — for this one project, <project>/make-workflow; for several projects or none in particular, your own project\'s make-workflow (the run that received the wish makes it; the project it is tried in only receives a reference and a request).'

export interface ChoiceRow {
  id: string | null
  file: string
  name: string | null
  own: boolean // the project's own file (devdocs/workflows); false: a shared workflow it has
  shared?: { id: string; revision: number; scope?: string }
  shadows?: { id: string; revision: number } // an own file with a shared workflow's id: it wins
  serves: Serves | null
  unconfirmed?: boolean // p3 ex1: the owner has not confirmed this text (server/servesPage.ts)
  requests: boolean
  ready: boolean
  errors: { code: string; message: string }[]
  problem: string | null
}
export interface ProjectChoice {
  project: string
  workspace: string
  source?: { repository: string; branch: string; commit: string; fetch: { state: string; at: string } }
  workflows: ChoiceRow[]
  problem?: string
}
export interface SharedRow { kind: 'workflow' | 'fragment'; id: string; name: string; revision: number; scope?: string; serves: Serves | null; unconfirmed?: boolean; entry?: string; exit?: string }
export interface Correspondence {
  observed: string
  catalog: string
  project?: string
  shared: SharedRow[]
  fragments: SharedRow[]
  projects: ProjectChoice[]
  closing: string[]
  problems: string[]
}

async function storeRows(): Promise<{ catalog: string; workflows: SharedRow[]; fragments: SharedRow[]; problems: string[] }> {
  const { readShared, sourceLine } = await import('./sharedWorkflows.ts')
  const r = await readShared()
  if (r.state !== 'ok') return { catalog: 'unavailable', workflows: [], fragments: [], problems: [r.problem] }
  const row = (d: SharedDef): SharedRow => ({ kind: d.kind, id: d.id, name: d.name || d.id, revision: d.revision, ...(d.kind === 'workflow' ? { scope: d.scope } : { entry: d.entry, exit: d.exit }), serves: d.serves ?? null })
  return { catalog: sourceLine(r.source), workflows: r.workflows.map(row), fragments: r.fragments.map(row), problems: r.problems }
}

async function projectWorkspaces(ctx: AccessContext, project?: string): Promise<Registration[]> {
  const reg = await loadRegistry(ctx.registryFile)
  const seen = new Set<string>()
  const out: Registration[] = []
  for (const w of reg.workspaces) {
    if (!w.project || seen.has(w.project) || (project && w.project !== project)) continue
    seen.add(w.project)
    out.push(w)
  }
  return out.sort((a, b) => (a.project! < b.project! ? -1 : 1))
}

async function publishedOf(ctx: AccessContext, w: Registration): Promise<PublishedWorkspace> {
  const { publishedWorkspace } = await import('./published.ts')
  return publishedWorkspace(ctx, w, { discovery: true })
}

// One project's rows: own first, then shared (in id order each). `validate` reads each
// workflow's issues (readiness); without it only parsing is done.
export async function projectChoice(ctx: AccessContext, w: Registration, o: { validate?: boolean; ownOnly?: boolean } = {}): Promise<ProjectChoice> {
  const base: ProjectChoice = { project: w.project!, workspace: w.id, workflows: [] }
  let pub: PublishedWorkspace
  try { pub = await publishedOf(ctx, w) } catch (e) { return { ...base, problem: `published workflows cannot be read: ${(e as Error).message}` } }
  const src = pub.source
  base.source = { repository: src.repository, branch: src.branch, commit: src.commit, fetch: { state: src.fetch.state, at: src.fetch.at } }
  const { list } = await pub.workflowSummaries()
  const { sharedOf } = await import('./sharedWorkflows.ts')
  const scopes = new Map((await sharedOf(pub).then(x => x.list, () => [])).map(x => [x.def.id, x.def.scope]))
  for (const s of list) {
    const own = sharedIdOf(s.file) === null
    if (o.ownOnly && !own) continue
    let wf: Workflow | undefined
    let errors: { code: string; message: string }[] = []
    let problem = s.problem?.message ?? null
    if (s.id) {
      if (o.validate) {
        const r = await pub.workflowResponse(s.file)
        wf = r.workflow
        errors = r.issues.filter(i => i.severity === 'error').map(i => ({ code: i.code, message: i.message }))
        if (r.problem) problem = r.problem.message
      } else wf = (await pub.readWorkflowFile(s.file)).workflow
    }
    const requests = wf ? acceptsRequests(wf) : !!s.intake
    base.workflows.push({
      id: s.id ?? null, file: s.file, name: s.name ?? null, own,
      ...(s.shared ? { shared: { id: s.shared.id, revision: s.shared.revision, scope: scopes.get(s.shared.id) } } : {}),
      ...(s.shadows ? { shadows: s.shadows } : {}),
      serves: wf?.serves?.when ? wf.serves : null,
      requests, ready: !!s.id && !problem && !errors.length && requests && (o.validate ? true : s.errors === 0),
      errors, problem,
    })
  }
  base.workflows.sort((a, b) => (a.own === b.own ? (a.id ?? a.file).localeCompare(b.id ?? b.file) : a.own ? -1 : 1))
  return base
}

export async function correspondence(ctx: AccessContext, project?: string, o: { validate?: boolean } = {}): Promise<Correspondence> {
  const ws = await projectWorkspaces(ctx, project)
  if (project && !ws.length) {
    const { RequestError } = await import('./workspace.ts')
    throw new RequestError(404, `project ${project} has no workspace on this installation, so a request cannot create its run here (agdev core projects list)`)
  }
  const store = await storeRows()
  const projects: ProjectChoice[] = []
  // A few at a time: each reads one published head.
  const queue = [...ws]
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, async () => {
    for (let w = queue.shift(); w; w = queue.shift()) projects.push(await projectChoice(ctx, w, { validate: o.validate ?? !!project, ownOnly: !project }))
  }))
  projects.sort((a, b) => (a.project < b.project ? -1 : 1))
  // p3 ex1: a text the owner has not confirmed is marked, nothing more.
  const sp = await import('./servesPage.ts')
  const conf = await sp.confirmations(ctx.area)
  const mark = (key: string, sv: Serves | null) => !!sv?.when && !sp.confirmedOf(conf, key, sp.servesHash(sv))
  for (const x of store.workflows) x.unconfirmed = mark(`shared/${x.id}`, x.serves)
  for (const x of store.fragments) x.unconfirmed = mark(`fragment/${x.id}`, x.serves)
  for (const p of projects) for (const r of p.workflows) r.unconfirmed = mark(r.own ? `${p.project}/${r.id}` : `shared/${r.shared?.id ?? r.id}`, r.serves)
  return {
    observed: new Date().toISOString(), catalog: store.catalog, ...(project ? { project } : {}),
    shared: store.workflows, fragments: store.fragments, projects,
    closing: [NOTHING_FITS, KEEPS_COMING.replace('<project>', project ?? '<project>')],
    problems: store.problems,
  }
}

const clip = (t: string | undefined, n = 400) => { const s = (t ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s }
const servesLines = (sv: Serves | null | undefined, pad: string, unconfirmed = false) => sv ? [`${pad}${clip(sv.when)}${unconfirmed ? ' (unconfirmed)' : ''}`, ...(sv.not ? [`${pad}not: ${clip(sv.not)}`] : []), ...(sv.needs ? [`${pad}needs: ${clip(sv.needs)}`] : [])] : [`${pad}(does not say what it serves)`]

export function correspondenceText(c: Correspondence): string {
  const out: string[] = []
  const row = (r: ChoiceRow) => {
    const tag = r.own ? (r.shadows ? `own, wins over shared ${r.shadows.id} r${r.shadows.revision}` : 'own') : `shared r${r.shared?.revision ?? '?'}${r.shared?.scope ? `, ${r.shared.scope}` : ''}`
    const state = !r.requests ? 'takes no requests' : r.ready ? 'ready' : `NOT READY: ${r.problem ?? r.errors.slice(0, 2).map(e => e.message).join('; ') ?? 'invalid'}`
    return [`  ${(r.id ?? r.file).padEnd(22)} ${r.name ?? ''}  [${tag}; ${state}]`, ...(r.requests ? servesLines(r.serves, '      ', r.unconfirmed) : [])]
  }
  if (c.project) {
    const p = c.projects[0]
    out.push(`Workflows of ${p.project}${p.source ? ` (${p.source.repository}@${p.source.commit.slice(0, 10)}, ${p.source.fetch.state} ${p.source.fetch.at}; shared from ${c.catalog})` : ''}:`)
    if (p.problem) out.push(`  ${p.problem}`)
    const take = p.workflows.filter(r => r.requests), no = p.workflows.filter(r => !r.requests)
    out.push(...take.flatMap(row))
    if (no.length) out.push(`  (taking no requests: ${no.map(r => r.id ?? r.file).join(', ')})`)
  } else {
    out.push(`Shared workflows (${c.catalog}); every-project ones are in every project, on-reference ones in the projects whose project.yaml names them:`)
    for (const s of c.shared) out.push(`  ${s.id.padEnd(22)} ${s.name}  [r${s.revision}, ${s.scope}]`, ...servesLines(s.serves, '      ', s.unconfirmed))
    for (const p of c.projects) {
      const take = p.workflows.filter(r => r.requests)
      out.push('', `${p.project}: its own workflows${p.problem ? ` — ${p.problem}` : take.length ? '' : ' — none that take requests (only the shared ones)'}`)
      out.push(...take.flatMap(row))
    }
  }
  out.push('', 'Fragments (what can stand at freework\'s placeholder, or at a position of a workflow):')
  for (const f of c.fragments) out.push(`  ${f.id.padEnd(22)} r${f.revision} (${f.entry} … ${f.exit})`, ...servesLines(f.serves, '      ', f.unconfirmed))
  out.push('', ...c.closing)
  if ([...c.shared, ...c.fragments, ...c.projects.flatMap(p => p.workflows)].some(x => x.unconfirmed)) out.push('(unconfirmed): the owner has not looked at that text yet; it was written from the workflow\'s intent and may say too much or too little.')
  out.push(`Details of one: agdev core workflows show ${c.project ?? '<project>'}/<workflow>.`)
  if (c.problems.length) out.push('', 'Problems of the shared store:', ...c.problems.map(x => `  ${x}`))
  return out.join('\n')
}

// ---- the details of one workflow ------------------------------------------------------

export interface DetailNode {
  id: string; type: string; name: string; description: string
  template?: { id: string; revision: number; expectation: string }
  expectations?: { key: string; strength?: string; note?: string }[]
  fragment?: { id: string; revision: number; at: string; own?: string; specialized?: Record<string, string[]> }
  workflow?: string; project?: string
  guide?: { ref: string; bytes: number; problem?: string } // workflow_oriented p2: given when the node starts
}
export interface Details {
  project: string
  workflow: string
  file: string
  name: string
  own: boolean
  shared?: { id: string; revision: number; catalog: string; scope?: string }
  source?: ProjectChoice['source']
  serves: Serves | null
  intent: string
  ready: boolean
  errors: { code: string; message: string }[]
  nodes: DetailNode[]
  fragments: { id: string; revision: number; at: string; specialized?: Record<string, string[]> }[]
  parameters: { name: string; description: string; value: string; from: 'given' | 'default' | 'built-in' | 'none' }[]
  guides: { workflow: string[]; project: string[]; common: string }
  execution: Workflow['execution']
  start: string[]
}

// Graph order: Kahn's order, ties by the file's order.
function graphOrder(w: Workflow): string[] {
  const ids = Object.keys(w.nodes)
  const indeg = new Map(ids.map(i => [i, 0]))
  for (const e of w.edges) if (indeg.has(e.to)) indeg.set(e.to, indeg.get(e.to)! + 1)
  const out: string[] = []
  const ready = ids.filter(i => indeg.get(i) === 0)
  while (ready.length) {
    const n = ready.shift()!
    out.push(n)
    for (const e of w.edges.filter(x => x.from === n)) { indeg.set(e.to, indeg.get(e.to)! - 1); if (indeg.get(e.to) === 0) ready.push(e.to) }
  }
  return [...out, ...ids.filter(i => !out.includes(i))]
}

export async function workflowDetails(ctx: AccessContext, project: string, workflow: string): Promise<Details> {
  const { RequestError } = await import('./workspace.ts')
  const [w] = await projectWorkspaces(ctx, project)
  if (!w) throw new RequestError(404, `project ${project} has no workspace on this installation (agdev core projects list)`)
  const pub = await publishedOf(ctx, w)
  const { list } = await pub.workflowSummaries()
  const s = list.find(x => x.id === workflow || x.file === `${workflow}.yaml`)
  if (!s) throw new RequestError(404, `${project} has no workflow ${workflow} (agdev core workflows ${project})`)
  const r = await pub.workflowResponse(s.file)
  if (!r.workflow) throw new RequestError(409, `${project}/${workflow} cannot be read: ${r.problem?.message ?? 'unreadable'}`)
  const wf = r.workflow
  const errors = r.issues.filter(i => i.severity === 'error').map(i => ({ code: i.code, message: i.message }))
  const own = sharedIdOf(s.file) === null
  const params: Details['parameters'] = []
  let scope: string | undefined
  if (!own) {
    const { sharedOf, identityOf } = await import('./sharedWorkflows.ts')
    const hit = (await sharedOf(pub)).list.find(x => x.def.id === wf.shared?.id)
    if (hit) {
      scope = hit.def.scope
      const pv = parameterValues(hit.def, await identityOf(pub), hit.reference?.with)
      for (const [k, prm] of Object.entries(hit.def.parameters ?? {})) params.push({ name: k, description: prm.description, value: pv.values[k] ?? '', from: hit.reference?.with && k in hit.reference.with ? 'given' : prm.default !== undefined ? 'default' : 'none' })
    }
  }
  const projectGuides = (await pub.readProject().catch(() => ({ project: undefined }))).project?.guides ?? []
  const positions = new Map<string, Details['fragments'][number]>()
  const nodes: DetailNode[] = graphOrder(wf).map(id => {
    const n = wf.nodes[id]
    if (n.fragment && !positions.has(n.fragment.at)) positions.set(n.fragment.at, { id: n.fragment.id, revision: n.fragment.revision, at: n.fragment.at, ...(n.fragment.specialized ? { specialized: n.fragment.specialized } : {}) })
    return {
      id, type: n.type, name: n.name, description: n.description,
      ...(n.template ? { template: { ...n.template } } : {}),
      ...(n.expectations?.length ? { expectations: n.expectations.map(e => ({ ...e })) } : {}),
      ...(n.fragment ? { fragment: { id: n.fragment.id, revision: n.fragment.revision, at: n.fragment.at, ...(n.fragment.own ? { own: n.fragment.own } : {}), ...(n.fragment.specialized ? { specialized: n.fragment.specialized } : {}) } } : {}),
      ...(n.workflow ? { workflow: n.workflow } : {}), ...(n.project ? { project: n.project } : {}),
    }
  })
  const { nodeGuide } = await import('./nodeBrief.ts')
  for (const n of nodes) {
    const g = await nodeGuide(ctx, pub, n.id, wf.nodes[n.id], null).catch(() => null)
    if (g) n.guide = { ref: g.ref, bytes: Buffer.byteLength(g.text ?? ''), ...(g.delivery !== 'body' ? { problem: g.note ?? 'unreadable' } : {}) }
  }
  const requests = acceptsRequests(wf)
  return {
    project, workflow: wf.id, file: s.file, name: wf.name, own,
    ...(wf.shared && !own ? { shared: { id: wf.shared.id, revision: wf.shared.revision, catalog: wf.shared.catalog, ...(scope ? { scope } : {}) } } : {}),
    source: { repository: pub.source.repository, branch: pub.source.branch, commit: pub.source.commit, fetch: { state: pub.source.fetch.state, at: pub.source.fetch.at } },
    serves: wf.serves?.when ? wf.serves : null, intent: wf.intent,
    ready: !errors.length && !r.problem && requests, errors,
    nodes, fragments: [...positions.values()], parameters: params,
    guides: { workflow: [...wf.execution.guides], project: [...projectGuides], common: 'the core\'s run guide (agautolab agent/guides/wfrun/guide.md) and the situation notes it names' },
    execution: structuredClone(wf.execution),
    start: requests ? [
      `agdev core request ${wf.id} --workspace ${w.id} --request <file|-> (--author <person> for a person's words, or --requester <agent> --entrusted-by <ref> for an agent's request)`,
      `from a run: a delegate node {type: delegate, project: ${project}, workflow: ${wf.id}} (agdev core run adjust), then agdev core delegate request <run> <node> --request <file|->`,
    ] : ['it takes no requests (intake.requests: false): its runs are started by the project itself'],
  }
}

export function detailsText(d: Details): string {
  const out = [
    `${d.project}/${d.workflow} — ${d.name}  [${d.own ? `the project's own (${d.file})` : `shared r${d.shared?.revision}${d.shared?.scope ? `, ${d.shared.scope}` : ''}, materialized for ${d.project}`}; ${d.ready ? 'ready' : `NOT READY${d.errors.length ? `: ${d.errors.slice(0, 3).map(e => e.message).join('; ')}` : ''}`}]`,
    ...(d.source ? [`  read from ${d.source.repository}@${d.source.commit.slice(0, 10)} (${d.source.branch}, ${d.source.fetch.state} ${d.source.fetch.at})`] : []),
    '', 'Serves:', ...servesLines(d.serves, '  '),
    '', 'Intent:', ...d.intent.trim().split('\n').map(l => `  ${l}`),
    '', 'Nodes, in graph order:',
  ]
  for (const n of d.nodes) {
    out.push(`  ${n.id} (${n.type}${n.template ? `, template ${n.template.id} r${n.template.revision}` : ''}${n.fragment ? `, fragment ${n.fragment.id} r${n.fragment.revision} at ${n.fragment.at}${n.fragment.own ? `, ${n.fragment.own} here` : ''}` : ''}${n.project || n.workflow ? `, delegates to ${n.project ?? d.project}/${n.workflow}` : ''}): ${n.name}`)
    out.push(...n.description.trim().split('\n').map(l => `      ${l}`))
    if (n.template?.expectation) out.push(`      expectation: ${clip(n.template.expectation, 300)}`)
    if (n.guide) out.push(`      guide: ${n.guide.ref}, ${(n.guide.bytes / 1024).toFixed(1)} KB, given when the node starts${n.guide.problem ? ` — CANNOT BE READ: ${n.guide.problem}` : ''}`)
    for (const e of n.expectations ?? []) out.push(`      expects ${e.key}${e.strength ? ` (${e.strength})` : ''}${e.note ? `: ${clip(e.note, 200)}` : ''}`)
  }
  if (d.fragments.length) out.push('', 'Fragment positions:', ...d.fragments.map(f => `  ${f.at}: ${f.id} r${f.revision}${f.specialized ? ` — specialized: ${Object.entries(f.specialized).map(([k, v]) => `${k} ${v.join(', ')}`).join('; ')}` : ''}`))
  if (d.parameters.length) out.push('', `Parameters (this project's values):`, ...d.parameters.map(p => `  ${p.name} = ${JSON.stringify(p.value)} (${p.from}) — ${p.description}`))
  out.push('', 'Guides its runs are given at the start (named, not included; node guides are given when each node starts):',
    `  the workflow's: ${d.guides.workflow.join(', ') || 'none'}`,
    `  the project's: ${d.guides.project.join(', ') || 'none'}`,
    `  and ${d.guides.common}`)
  out.push('', 'To start it:', ...d.start.map(s => `  ${s}`))
  return out.join('\n')
}

// ---- the answer to a request (workflow_oriented p1 step 3) ------------------------------

// What `agdev core request` and `agdev core delegate request` answer with: the chosen workflow's serves and the
// ids of the project's other workflows that take requests. No meaning is matched: the requester
// reads it while the choice can still be changed. Empty when the reading fails (it never blocks).
export async function choiceNote(ctx: AccessContext, project: string, workflow: string, o: { delegated?: boolean } = {}): Promise<string[]> {
  try {
    const [w] = await projectWorkspaces(ctx, project)
    if (!w) return []
    const pc = await projectChoice(ctx, w)
    const me = pc.workflows.find(r => r.id === workflow)
    const others = pc.workflows.filter(r => r.requests && r.id && r.id !== workflow).map(r => r.id!)
    return [
      me?.serves ? `${project}/${workflow} serves: ${me.serves.when}${me.serves.not ? ` Not: ${me.serves.not}` : ''}` : `${project}/${workflow} does not say what it serves.`,
      `${project}'s other workflows that take requests: ${others.join(', ') || 'none'} (which is for what: agdev core workflows ${project}).${others.length ? ` If one of them serves this request, ${o.delegated ? `cancel this delegation (agdev core delegate cancel <run> <d> --reason …) and delegate there` : 'cancel this run (agdev core run cancel <run> --reason …) and request that one'} now, before the child's work begins.` : ''}`,
    ]
  } catch { return [] }
}
