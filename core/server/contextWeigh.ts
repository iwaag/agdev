// What a run is given at its start, weighed (workflow_oriented p2, docs/context.md *Weighing*).
//
// For a project's workflow, from its published head and without creating a run: the bytes of each
// source a new run's first prompt would hold, grouped as contract (the core's run guide), system,
// project, workflow and brief, and what is given later — per node, the node's guide at its start.
// Over every project: one row per workflow, heaviest first. `agdev core context weigh`, GET api/context/weigh
// and the browser's Context overview read from here. Nothing is written.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { renderContext, type ContextBundle } from '../shared/context.ts'
import type { Workflow } from '../shared/model.ts'
import { WORKFLOW_TALK, WORKFLOW_TALK_INSTRUCTIONS } from '../shared/workflowTalk.ts'
import type { AccessContext } from './access.ts'
import { resolveContext } from './context.ts'
import { loadRegistry, type Registration } from './registry.ts'

// The budget (step 5): a start whose project and workflow guides together exceed it is marked.
// Shown, never enforced; the owner's to change (WFE_GUIDE_BUDGET, bytes).
export const GUIDE_BUDGET = Number(process.env.WFE_GUIDE_BUDGET) > 0 ? Number(process.env.WFE_GUIDE_BUDGET) : 8 * 1024

export interface WeighItem { key: string; scope: string; bytes: number; guide?: boolean }
export interface WeighLater { node: string; guide: string; bytes: number; problem?: string }
export interface WeighRow {
  project: string
  workflow: string
  name: string
  source?: { repository: string; commit: string }
  bytes: { contract: number; system: number; project: number; workflow: number; headings: number; brief: number; total: number }
  guides: number // project and workflow guides together (the budget's measure)
  over: boolean
  items: WeighItem[]
  brief: { catalog: number; talk: number; graph: number; rest: number; catalog_full: boolean }
  later: WeighLater[]
  problem?: string
}
export interface Weighing { observed: string; budget: number; rows: WeighRow[]; problems: string[] }

const bytes = (t: string | undefined) => Buffer.byteLength(t ?? '')
const here = dirname(fileURLToPath(import.meta.url))

// The core's run guide as an execution host composes it (agautolab wfexec.execution_contract): the
// guide, then the situation notes named with hashes. Found beside this release, or in a checkout.
export function contractText(): string | null {
  const cands = [process.env.AGDEV_RUN_GUIDE, resolve(here, '../system/agautolab/agent/guides/wfrun/guide.md'), resolve(here, '../../agautolab/agent/guides/wfrun/guide.md'), resolve(here, '../../system/agautolab/agent/guides/wfrun/guide.md')].filter((x): x is string => !!x)
  for (const g of cands) {
    if (!existsSync(g)) continue
    const dir = dirname(g)
    const notes = existsSync(join(dir, 'reference')) ? readdirSync(join(dir, 'reference')).filter(f => f.endsWith('.md')).sort() : []
    const manifest = notes.map(f => `- reference/${f}: ${createHash('sha256').update(readFileSync(join(dir, 'reference', f))).digest('hex')}`).join('\n')
    return `${readFileSync(g, 'utf8').trimEnd()}\n\nGuide directory: ${dir}\nRead relative guide links from this directory using the shell.\nReference revision hashes (for session identity):\n${manifest}\n`
  }
  return null
}

// The brief's workflow-dependent parts: the node catalog (in full or one line, step 3), the
// consultation's instructions, the graph in one screen (step 2). The rest of a start's brief (paths,
// the request, the documentation policy) is about 2 KB whatever the workflow.
const BRIEF_REST = 2200
export async function briefParts(area: string, w: Workflow): Promise<WeighRow['brief']> {
  const { catalogAtStart, catalogNeeded, graphScreen, CATALOG_TALK_LINE } = await import('./nodeBrief.ts')
  // WFE_WEIGH_BASELINE: the brief as it was before workflow_oriented p2 (the catalog always in full, no graph).
  const baseline = !!process.env.WFE_WEIGH_BASELINE
  const talkNode = Object.keys(w.nodes).find(id => w.nodes[id].type === WORKFLOW_TALK)
  // p3 ex1: where a consultation node carries the catalog, the start names it in one line.
  if (!baseline && talkNode && catalogNeeded(w)) return { catalog: bytes(CATALOG_TALK_LINE(`${w.id}/run-000`, talkNode)), talk: 230, graph: bytes(graphScreen(w, null).join('\n')), rest: BRIEF_REST, catalog_full: false }
  const full = baseline || catalogAtStart(w)
  let catalog = 0
  if (full) {
    const { snapshotForRun } = await import('./nodeCatalog.ts')
    const { catalogBrief } = await import('../shared/nodeCatalog.ts')
    const s = await snapshotForRun(area).catch(() => null)
    if (s?.state === 'supplied') catalog = bytes(catalogBrief({ state: 'supplied', file: '', sha256: s.sha256, snapshot: s.snapshot }, `${w.id}/run-000`).join('\n'))
  } else catalog = bytes((await import('./nodeBrief.ts')).CATALOG_LINE(`${w.id}/run-000`))
  const talk = Object.values(w.nodes).some(n => n.type === WORKFLOW_TALK) ? bytes(WORKFLOW_TALK_INSTRUCTIONS) + 60 : 0
  const graph = baseline ? 0 : bytes(graphScreen(w, null).join('\n'))
  return { catalog, talk, graph, rest: BRIEF_REST, catalog_full: full }
}

export async function weighWorkflow(ctx: AccessContext, ws: import('./workspace.ts').Workspace, w: Workflow, o: { contract?: string | null } = {}): Promise<WeighRow> {
  const contract = o.contract === undefined ? contractText() : o.contract
  const bundle: ContextBundle = await resolveContext(ctx, { purpose: 'execution', ws, workflow: w, contract: null })
  const items: WeighItem[] = bundle.sources.filter(s => s.delivery === 'body' && s.kind !== 'contract' && s.scope !== 'run').map(s => ({ key: s.key, scope: s.scope, bytes: bytes(s.text), ...(s.kind === 'guide' ? { guide: true } : {}) }))
  const sum = (scope: string) => items.filter(i => i.scope === scope).reduce((a, i) => a + i.bytes, 0)
  const rendered = bytes(renderContext(bundle))
  const by = { system: sum('system'), project: sum('project'), workflow: sum('workflow') }
  const brief = await briefParts(ctx.area, w)
  const briefBytes = brief.catalog + brief.talk + brief.graph + brief.rest
  const contractBytes = bytes(contract ?? '')
  const guides = items.filter(i => i.guide).reduce((a, i) => a + i.bytes, 0)
  const { nodeGuideSources } = await import('./nodeBrief.ts')
  const later = (await nodeGuideSources(ctx, ws, w, null)).map(g => ({ node: g.node, guide: g.ref, bytes: g.delivery === 'body' ? bytes(g.text) : 0, ...(g.delivery !== 'body' ? { problem: g.note ?? g.delivery } : {}) }))
  // p3 ex1: the consultation's material, given with its node.
  const talkNode = !process.env.WFE_WEIGH_BASELINE ? Object.keys(w.nodes).find(id => w.nodes[id].type === WORKFLOW_TALK) : undefined
  if (talkNode) {
    let cat = 0
    const { snapshotForRun } = await import('./nodeCatalog.ts')
    const { catalogBrief } = await import('../shared/nodeCatalog.ts')
    const sn = await snapshotForRun(ctx.area).catch(() => null)
    if (sn?.state === 'supplied') cat = bytes(catalogBrief({ state: 'supplied', file: '', sha256: sn.sha256, snapshot: sn.snapshot }, `${w.id}/run-000`).join('\n'))
    later.push({ node: talkNode, guide: '(consultation: its instructions and the node catalog)', bytes: bytes(WORKFLOW_TALK_INSTRUCTIONS) + cat })
  }
  const errors = bundle.sources.filter(s => s.delivery === 'error').map(s => `${s.key}: ${s.note}`)
  const pub = (ws as { source?: { repository: string; commit: string } }).source
  return {
    project: bundle.project, workflow: w.id, name: w.name || w.id,
    ...(pub ? { source: { repository: pub.repository, commit: pub.commit } } : {}),
    bytes: { contract: contractBytes, ...by, headings: Math.max(0, rendered - by.system - by.project - by.workflow), brief: briefBytes, total: contractBytes + rendered + briefBytes },
    guides, over: guides > GUIDE_BUDGET, items, brief, later,
    ...(errors.length ? { problem: errors.join('; ') } : {}),
  }
}

async function registrations(ctx: AccessContext, project?: string): Promise<Registration[]> {
  const reg = await loadRegistry(ctx.registryFile)
  const seen = new Set<string>()
  return reg.workspaces.filter(w => w.project && (!project || w.project === project) && !seen.has(w.project) && (seen.add(w.project), true))
}

// `target`: <project>, <project>/<workflow>, or nothing (every project's every workflow).
export async function weigh(ctx: AccessContext, target?: string): Promise<Weighing> {
  const [project, workflow] = (target ?? '').split('/').filter(Boolean)
  const regs = await registrations(ctx, project)
  if (project && !regs.length) {
    const { RequestError } = await import('./workspace.ts')
    throw new RequestError(404, `project ${project} has no workspace on this installation (agdev core projects list)`)
  }
  const contract = contractText()
  const rows: WeighRow[] = []
  const problems: string[] = []
  const { publishedWorkspace } = await import('./published.ts')
  const queue = [...regs]
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      try {
        const pub = await publishedWorkspace(ctx, r, { discovery: true })
        const { list } = await pub.workflowSummaries()
        for (const s of list) {
          if (!s.id || (workflow && s.id !== workflow)) continue
          const wf = (await pub.readWorkflowFile(s.file)).workflow
          if (!wf) { problems.push(`${r.project}/${s.id}: cannot be read`); continue }
          try { rows.push(await weighWorkflow(ctx, pub, wf, { contract })) } catch (e) { problems.push(`${r.project}/${s.id}: ${(e as Error).message}`) }
        }
      } catch (e) { problems.push(`${r.project}: ${(e as Error).message}`) }
    }
  }))
  if (workflow && !rows.length && !problems.length) problems.push(`${project} has no workflow ${workflow} (agdev core workflows ${project})`)
  rows.sort((a, b) => b.bytes.total - a.bytes.total || a.project.localeCompare(b.project) || a.workflow.localeCompare(b.workflow))
  return { observed: new Date().toISOString(), budget: GUIDE_BUDGET, rows, problems }
}

const kb = (n: number) => (n / 1024).toFixed(1)
export function weighText(w: Weighing, o: { detail?: boolean } = {}): string {
  const out = [`What a run is given at its start, by source (KB; from published heads, ${w.observed}). Guides budget ${kb(w.budget)} KB (project and workflow guides together; shown, not enforced).`, '']
  out.push(`${'project/workflow'.padEnd(34)} ${'total'.padStart(6)} ${'contr'.padStart(6)} ${'system'.padStart(6)} ${'proj'.padStart(6)} ${'wf'.padStart(6)} ${'brief'.padStart(6)} ${'guides'.padStart(7)}  later (node guides)`)
  for (const r of w.rows) {
    const later = r.later.length ? `${r.later.length} nodes, ${kb(r.later.reduce((a, l) => a + l.bytes, 0))} KB` : ''
    out.push(`${`${r.project}/${r.workflow}`.padEnd(34)} ${kb(r.bytes.total).padStart(6)} ${kb(r.bytes.contract).padStart(6)} ${kb(r.bytes.system).padStart(6)} ${kb(r.bytes.project).padStart(6)} ${kb(r.bytes.workflow).padStart(6)} ${kb(r.bytes.brief).padStart(6)} ${kb(r.guides).padStart(6)}${r.over ? '!' : ' '}  ${later}${r.problem ? `  PROBLEM: ${r.problem}` : ''}`)
    if (o.detail) {
      for (const i of r.items) out.push(`    ${i.scope.padEnd(8)} ${kb(i.bytes).padStart(6)}  ${i.key}`)
      out.push(`    brief    ${kb(r.bytes.brief).padStart(6)}  node catalog ${kb(r.brief.catalog)}${r.brief.catalog_full ? '' : ' (one line)'}, consultation ${kb(r.brief.talk)}, graph ${kb(r.brief.graph)}, the rest ≈${kb(r.brief.rest)}`)
      out.push(`    headings ${kb(r.bytes.headings).padStart(6)}`)
      for (const l of r.later) out.push(`    later    ${kb(l.bytes).padStart(6)}  at the start of ${l.node}: ${l.guide}${l.problem ? ` — ${l.problem}` : ''}`)
    }
  }
  const over = w.rows.filter(r => r.over)
  out.push('', `${over.length} of ${w.rows.length} workflows over the guides budget (!)${over.length ? `: ${over.map(r => `${r.project}/${r.workflow}`).join(', ')}` : ''}.`)
  if (w.problems.length) out.push('', 'Not weighed:', ...w.problems.map(p => `  ${p}`))
  return out.join('\n')
}

// The guides a start of this workflow is given (project and workflow guides together), and the
// warning when they exceed the budget (agdev core validate, agdev core workflow shared check). Never refuses.
export async function guidesWarning(ctx: AccessContext, ws: import('./workspace.ts').Workspace, w: Workflow): Promise<string | null> {
  const b = await resolveContext(ctx, { purpose: 'execution', ws, workflow: w, contract: null })
  const g = b.sources.filter(s => s.kind === 'guide' && s.delivery === 'body')
  const total = g.reduce((a, s) => a + bytes(s.text), 0)
  if (total <= GUIDE_BUDGET) return null
  return `A run of ${w.id} is given ${kb(total)} KB of guides at its start (${g.map(s => `${s.key.slice(6)} ${kb(bytes(s.text))}`).join(', ')}), over the budget of ${kb(GUIDE_BUDGET)} KB. What an agent must know at one node goes into that node's guide (given when it starts); a workflow's guide is for what holds in all of its nodes (agdev core context weigh ${b.project}/${w.id} --detail).`
}
