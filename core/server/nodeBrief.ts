// A node's text arrives with the node (workflow_oriented p2, docs/runs.md *A node's brief*).
//
// - A node may carry a `guide`: a file in the notation of execution.guides, or a text of its own.
//   A file is read as the run's other guides are (at the run's base; another project's from its
//   committed main), so what a run is given is fixed when it is created.
// - `agdev core run start <run> <node>` answers with the node's brief: its name and description, its
//   expectations, its guide in full, where it came from (template, fragment) and what follows it.
//   `agdev core run node <run> <node>` prints the same without recording. A new session with a node
//   already running gets it in the attempt's brief.
// - At a run's start the workflow is given as its graph in one screen (graphScreen); the node
//   catalog in full only where the graph is open (a consultation or a placeholder), else one line.
import { createHash } from 'node:crypto'
import { isGuideFile, type Workflow, type WorkflowNode } from '../shared/model.ts'
import { runKey, type NodeGiven, type RunRecord, type RunRef } from '../shared/run.ts'
import type { RunCatalog } from '../shared/nodeCatalog.ts'
import { WORKFLOW_TALK, WORKFLOW_TALK_INSTRUCTIONS } from '../shared/workflowTalk.ts'
import type { AccessContext } from './access.ts'
import { baseReader, guideSource } from './context.ts'
import type { Workspace } from './workspace.ts'

const sha256 = (t: string) => createHash('sha256').update(t).digest('hex')
const bytes = (t: string | undefined) => Buffer.byteLength(t ?? '')
const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`
const firstLine = (t: string, n = 110) => { const s = (t ?? '').trim().split('\n')[0].replace(/\s+/g, ' '); const cut = s.split(/(?<=[.:;])\s/)[0]; const x = cut.length < s.length && cut.length > 20 ? cut : s; return x.length > n ? `${x.slice(0, n - 1)}…` : x }

export interface NodeGuide { node: string; ref: string; kind: 'file' | 'text'; delivery: 'body' | 'error'; text?: string; sha256?: string; origin?: { project?: string; file?: string; commit?: string }; note?: string }

// Graph order: Kahn's order, ties by the file's order.
export function graphOrder(w: Pick<Workflow, 'nodes' | 'edges'>): string[] {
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

// One node's guide as the run reads it. `ws` is the run's copy (or a published view, a project
// workspace); `run` gives its base. null: the node has none.
// A node a run added by adjusting its graph (a second round draft-2, a specialized
// source-change-docs) has the guide of the node whose id it extends, when it has none of its own:
// the longest other node id that is a prefix of it followed by '-'.
export function guideOwner(w: Pick<Workflow, 'nodes'>, id: string): string | null {
  if (w.nodes[id]?.guide?.trim()) return id
  const hits = Object.keys(w.nodes).filter(k => k !== id && id.startsWith(`${k}-`) && w.nodes[k].guide?.trim()).sort((a, b) => b.length - a.length)
  return hits[0] ?? null
}
export async function nodeGuide(ctx: AccessContext, ws: Workspace, id: string, n: WorkflowNode, run: RunRecord | null, w?: Pick<Workflow, 'nodes'>): Promise<NodeGuide | null> {
  const owner = w ? guideOwner(w, id) : n.guide?.trim() ? id : null
  if (!owner) return null
  if (owner !== id) { const x = await nodeGuide(ctx, ws, owner, w!.nodes[owner], run); return x ? { ...x, node: id, note: [x.note, `the guide of ${owner}, whose id this node extends`].filter(Boolean).join('; ') } : null }
  const g = n.guide!.trim()
  if (!isGuideFile(g)) return { node: id, ref: '(its own text)', kind: 'text', delivery: 'body', text: n.guide!, sha256: sha256(n.guide!) }
  const base = run ? baseReader(ws, run) : null
  const s = await guideSource(ctx, ws, g, { scope: 'workflow', provenance: [`node ${id} guide`], ref: g }, run?.standing ? (run.project ?? null) : null, base)
  return { node: id, ref: g, kind: 'file', delivery: s.delivery === 'body' ? 'body' : 'error', ...(s.text !== undefined ? { text: s.text } : {}), ...(s.sha256 ? { sha256: s.sha256 } : {}), origin: s.origin, ...(s.note ? { note: s.note } : {}) }
}

export async function nodeGuideSources(ctx: AccessContext, ws: Workspace, w: Workflow, run: RunRecord | null): Promise<NodeGuide[]> {
  const out: NodeGuide[] = []
  for (const id of graphOrder(w)) { const g = await nodeGuide(ctx, ws, id, w.nodes[id], run, w); if (g) out.push(g) }
  return out
}

// Whether a run's brief gives the node catalog in full: only where the graph is open — the
// built-in consultation, or a placeholder the run replaces.
export const catalogNeeded = (w: Pick<Workflow, 'nodes'> | undefined) => !!w && Object.values(w.nodes).some(n => n.type === WORKFLOW_TALK || n.template?.id === 'placeholder')
export const CATALOG_LINE = (run: string) => `The person's node catalog (templates and fragments a node of this run can be made from) is not repeated here: this run's graph is set. When the work needs a node it does not have: agdev core run nodes ${run}.`
// workflow_oriented p3 ex1: the consultation's material (its instructions, the node catalog and the
// fragments) belongs to the consultation node, by phase 2's own rule: it is given when that node becomes
// ready and when it starts, not at the run's start while the talk before it is still open.
const talkIds = (w: Pick<Workflow, 'nodes'> | undefined) => Object.entries(w?.nodes ?? {}).filter(([, n]) => n.type === WORKFLOW_TALK).map(([id]) => id)
// The catalog at the start: only where the graph is open and no consultation node carries it.
export const catalogAtStart = (w: Pick<Workflow, 'nodes'> | undefined) => !!w && catalogNeeded(w) && !talkIds(w).length
export const CATALOG_TALK_LINE = (run: string, talk: string) => `The person's node catalog and its fragments (what each serves) come with the brief of ${talk}, the workflow consultation, when it becomes ready and when you start it (agdev core run node ${run} ${talk} reads it now; agdev core run nodes ${run} the catalog alone).`
export function catalogLine(w: Pick<Workflow, 'nodes'> | undefined, r: Pick<RunRecord, 'nodes'>, run: string): string {
  const open = talkIds(w).filter(id => r.nodes[id]?.state !== 'completed' && r.nodes[id]?.state !== 'cancelled')
  return open.length ? CATALOG_TALK_LINE(run, open[0]) : CATALOG_LINE(run)
}
// One line at the start for an open consultation (its instructions are in its brief).
export function talkLine(r: RunRecord, w: Pick<Workflow, 'nodes'> | undefined): string[] {
  const open = talkIds(w).filter(id => ['pending', 'running', 'waiting'].includes(r.nodes[id]?.state))
  return open.length ? ['', `Workflow consultation: ${open.map(id => `${id} (${r.nodes[id].state})`).join(', ')} — where this run's graph is chosen; its instructions, the node catalog and the fragments with what they serve are its brief.`] : []
}

// The workflow in one screen: per node its id, type, name and one line, and its guide's size.
// `sizes`: node → guide bytes (when known).
export function graphScreen(w: Pick<Workflow, 'nodes' | 'edges' | 'id'>, r: RunRecord | null, sizes: Record<string, number> = {}): string[] {
  const order = graphOrder(w)
  const state = (id: string) => r?.nodes[id]?.state
  const lines = order.map(id => {
    const n = w.nodes[id]
    const next = w.edges.filter(e => e.from === id).map(e => e.to)
    const guide = sizes[id] !== undefined || n.guide?.trim() ? ` — guide given at start${sizes[id] !== undefined ? ` (${kb(sizes[id])})` : ''}` : ''
    return `- ${id} (${n.type}${state(id) && state(id) !== 'pending' ? `, ${state(id)}` : ''}): ${n.name || id}${n.description?.trim() ? ` — ${firstLine(n.description)}` : ''}${guide}${next.length ? ` → ${next.join(', ')}` : ''}`
  })
  const run = r ? runKey(r) : `${w.id}/<run>`
  return ['', `The workflow, in graph order (each node's brief — description, expectations, guide — is given when it becomes ready, here or in the answer of the completion before it, and again by agdev core run start ${run} <node>; agdev core run node ${run} <node> reads one without starting it; the definition file is in the run folder):`, ...lines]
}

// workflow_oriented p3 ex1: the briefs of nodes that are ready, before their work. One: in full;
// several: named with their sizes. `given` collects what was given in full, to be recorded
// (node.given, moment `ready`). Human review nodes and documentation steps are left out (their own
// sections say what they are).
export async function readyBriefs(ctx: AccessContext, space: Workspace, r: RunRecord, w: Workflow, ids: string[], given: NodeGiven[], o: { catalog?: RunCatalog; heading?: string } = {}): Promise<string[]> {
  const run = runKey(r)
  const nodes = ids.filter(id => w.nodes[id] && w.nodes[id].type !== 'review')
  if (!nodes.length) return []
  if (nodes.length === 1) {
    const id = nodes[0]
    const b = await nodeBriefOf(ctx, space, r, w, id, { catalog: o.catalog }).catch(e => ({ text: `The brief of ${id} cannot be composed (${(e as Error).message}): agdev core run node ${run} ${id}.`, guide: undefined }))
    given.push({ node: id, moment: 'ready', ...(b.guide ? { guide: b.guide } : {}) })
    return ['', `${o.heading ?? 'Ready now'}: ${id}. Its brief, before its work (agdev core run start ${run} ${id} gives it again and records the start; start it before doing its work):`, '', b.text]
  }
  const sizes = await guideSizes(ctx, space, r, w).catch(() => ({} as Record<string, number>))
  return ['', `${o.heading ?? 'Ready now'} (${nodes.length}); each one's brief comes with its start (agdev core run start ${run} <node>) or is read with agdev core run node ${run} <node>:`,
    ...nodes.map(id => `- ${id} (${w.nodes[id].type}): ${w.nodes[id].name || id}${sizes[id] !== undefined ? ` — guide ${kb(sizes[id])}` : ''}${w.nodes[id].expectations?.length ? ` — ${w.nodes[id].expectations!.length} expectation${w.nodes[id].expectations!.length === 1 ? '' : 's'}` : ''}`)]
}

export interface NodeBrief { text: string; guide?: { ref: string; sha256: string; bytes: number } }

// A node's brief from the run's definition in force. `space` is the run's copy.
// `catalog`: the run's catalog, given in full in a consultation node's brief (p3 ex1).
export async function nodeBriefOf(ctx: AccessContext, space: Workspace, r: RunRecord, w: Workflow, id: string, o: { catalog?: RunCatalog } = {}): Promise<NodeBrief> {
  const run = runKey(r)
  const n = w.nodes[id]
  if (!n) {
    // A generated documentation step: what it is for is in the run's brief and in agdev core run show.
    return { text: `Node ${id} is a documentation step of this run (its purpose and document: agdev core run show ${run}).` }
  }
  const lines = [`# Node ${id} (${n.type}): ${n.name || id}`]
  const from: string[] = []
  if (n.template) from.push(`made from template ${n.template.id} r${n.template.revision}`)
  if (n.fragment) from.push(`from fragment ${n.fragment.id} r${n.fragment.revision} at ${n.fragment.at}${n.fragment.own ? ` (${n.fragment.own === 'with' ? 'texts changed' : 'a node of this workflow\'s own'} there)` : ''}`)
  if (n.type === 'delegate') from.push(`delegates to ${n.project ?? r.project}/${n.workflow ?? '?'}`)
  if (from.length) lines.push(`(${from.join('; ')})`)
  if (n.description?.trim()) lines.push('', n.description.trim())
  if (n.template?.expectation?.trim()) lines.push('', `How the person expects this activity to appear: ${n.template.expectation.trim()}`)
  if (n.expectations?.length) lines.push('', 'Expected of its result:', ...n.expectations.map(e => `- ${e.key} (${e.strength ?? 'preferred'})${e.note ? `: ${e.note}` : ''}`))
  // From the run guide (workflow_oriented p2): said where a node points at knowledge.
  if (n.knowledge?.length) lines.push('', `It points at knowledge: ${n.knowledge.map(k => `${k.category ?? 'no category'}${k.findings?.length ? ` (${k.findings.map(f => `${f.id}@${f.commit.slice(0, 10)}`).join(', ')})` : ''}`).join('; ')}. That is a reference, and your run's graph can change it with a reason. Your report's decision block says what you did, and \`agdev core knowledge cite --node ${id}\` names the node it is about (agdev core run help knowledge).`)
  // From reference/work.md: said where a node has expectations.
  if (n.expectations?.length) lines.push('', 'agdev core run expectation records what actually holds of each, with evidence (agdev core run help expectation). An expectation you could not meet stays visible as you state it; a preferred one you met differently is explained there.')
  let guide: NodeBrief['guide']
  const g = await nodeGuide(ctx, space, id, n, r, w)
  if (g?.delivery === 'body') {
    lines.push('', `## Guide of ${id}${g.note?.includes('whose id this node extends') ? ` (${g.note.split('; ').at(-1)})` : ''}${g.kind === 'file' ? ` (${g.origin?.project ? `${g.origin.project}:` : ''}${g.origin?.file ?? g.ref}${g.origin?.commit ? ` at ${g.origin.commit.slice(0, 12)}` : ''})` : ''}`, '', g.text!.trimEnd())
    guide = { ref: g.ref, sha256: g.sha256!, bytes: bytes(g.text) }
  } else if (g) lines.push('', `Its guide ${g.ref} cannot be read: ${g.note ?? 'unreadable'}. Say so in your report (agdev core run progress) and go on from the description.`)
  // The built-in contract, whatever the node's own description says (it was the start's, before p3 ex1).
  if (n.type === WORKFLOW_TALK && !n.description?.includes(WORKFLOW_TALK_INSTRUCTIONS.slice(0, 60))) lines.push('', 'The consultation\'s instructions:', WORKFLOW_TALK_INSTRUCTIONS)
  if (n.type === WORKFLOW_TALK && o.catalog) {
    const { catalogBrief } = await import('../shared/nodeCatalog.ts')
    lines.push(...catalogBrief(o.catalog, run))
  }
  const next = w.edges.filter(e => e.from === id).map(e => e.to)
  lines.push('', next.length ? `After it: ${next.map(x => `${x} (${w.nodes[x]?.type ?? 'step'}: ${w.nodes[x]?.name ?? x})`).join(', ')}.` : 'Nothing follows it in the graph.')
  return { text: lines.join('\n'), ...(guide ? { guide } : {}) }
}

// The brief of one node of a run, from the project workspace `ws`.
export async function nodeBrief(ctx: AccessContext, ws: Workspace, ref: RunRef, id: string): Promise<NodeBrief & { record: RunRecord; workflow: Workflow }> {
  const { readRun } = await import('./runs.ts')
  const { runSpace } = await import('./runspace.ts')
  const { activeWorkflow } = await import('./exec.ts')
  const space = await runSpace(ws, ref)
  const reading = await readRun(ws, ref)
  const r = reading.record
  if (!r) throw new Error(`run ${runKey(ref)} cannot be read: ${reading.problem?.message ?? 'unreadable'}`)
  const w = activeWorkflow(r, reading.bundle)
  if (!w) throw new Error(`run ${runKey(ref)} has no readable definition`)
  const { catalogOf } = await import('./runs.ts')
  return { ...(await nodeBriefOf(ctx, space, r, w, id, { catalog: catalogOf(r, reading.bundle) })), record: r, workflow: w }
}

// Guide sizes of a run's definition, for the graph screen.
export async function guideSizes(ctx: AccessContext, space: Workspace, r: RunRecord, w: Workflow): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const g of await nodeGuideSources(ctx, space, w, r)) if (g.delivery === 'body') out[g.node] = bytes(g.text)
  return out
}
