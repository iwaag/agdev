// What finished runs did with the common flows (general_workflow p5; docs/shared-workflows.md
// *What runs did with them*): `agdev core workflow shared usage`, `GET api/shared/usage`.
//
// Read from the completed runs of every registered project (their run.json, the definition they
// were given and the definition in force at the end, i.e. after every adjustment), over all, or
// since a date, or for one project:
// - per shared workflow and fragment: its runs, by project; for freework, what took the
//   placeholder's position: a fragment (which, and how it was specialized), or nodes built by hand;
// - sequences built by hand several times: chains of nodes (by template id, else by type) without a
//   fragment's provenance that recur in at least three runs of at least two projects and are no
//   fragment: candidates for one (shown, never adopted by themselves);
// - fragments specialized the same way most of the time (the same with/replace/omit in most uses):
//   a sign the default is not the usual case;
// - fragments and on-reference workflows without a run;
// - how often the order check (general_workflow p3) refused, by workflow, from the attempt logs of
//   the period (a refusal is not a run record: the agent sees it and goes on).
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Workflow, WorkflowNode } from '../shared/model.ts'
import { expandGraph, type SharedDef } from '../shared/sharedWorkflow.ts'
import { loadRegistry } from './registry.ts'
import { Workspace } from './workspace.ts'
import type { SharedCtx } from './sharedService.ts'
import { type AtPlaceholder, type Candidate, type CandidateNode, type SameSpec, type UsageView, type Use } from '../shared/views/sharedUsage.ts'
export { type AtPlaceholder, type Candidate, type CandidateNode, type SameSpec, type UsageView, type Use } from '../shared/views/sharedUsage.ts'


const SYSTEM = new Set(['workflow__talk', 'report'])
const hrefOf = (workspace: string, workflow: string, run: string) => `#/ws/${encodeURIComponent(workspace)}/run/${encodeURIComponent(workflow)}/${encodeURIComponent(run)}`
// A node by its template, else by its id (normalized: agent_review, agent-review-2 → agent-review),
// with its type: the ids of written-out nodes are what workflows actually name their steps.
const normId = (id: string) => id.toLowerCase().replace(/_/g, '-').replace(/-\d+$/, '')
const labelOf = (id: string, n: WorkflowNode) => n.template?.id ?? `${normId(id)}`
const specWords = (f: { with?: string[]; replace?: string[]; omit?: string[] }) => [f.replace?.length ? `replace ${[...f.replace].sort().join(',')}` : '', f.with?.length ? `with ${[...f.with].sort().join(',')}` : '', f.omit?.length ? `omit ${[...f.omit].sort().join(',')}` : ''].filter(Boolean).join(' · ') || 'as it is'

// The chains of a graph's nodes that pass `keep`, along its edges: every path of 2..4 nodes.
function chains(w: Workflow, keep: (id: string, n: WorkflowNode) => boolean): string[][] {
  const out: string[][] = []
  const next = new Map<string, string[]>()
  for (const e of w.edges) if (keep(e.from, w.nodes[e.from]) && keep(e.to, w.nodes[e.to])) next.set(e.from, [...(next.get(e.from) ?? []), e.to])
  const walk = (path: string[]) => {
    if (path.length >= 2) out.push(path)
    if (path.length >= 4) return
    for (const t of next.get(path[path.length - 1]) ?? []) if (!path.includes(t)) walk([...path, t])
  }
  for (const id of Object.keys(w.nodes)) if (keep(id, w.nodes[id])) walk([id])
  return out
}

let cached: { key: string; at: number; view: UsageView } | null = null

export async function sharedUsage(ctx: SharedCtx, o: { since?: string; project?: string; fresh?: boolean } = {}): Promise<UsageView> {
  const key = `${o.since ?? ''}|${o.project ?? ''}`
  if (!o.fresh && cached && cached.key === key && Date.now() - cached.at < 10 * 60_000) return cached.view
  const { readShared } = await import('./sharedWorkflows.ts')
  const { runRefs, readRun } = await import('./runs.ts')
  const reading = await readShared({ maxAgeMs: 0 })
  const problems: string[] = []
  if (reading.state !== 'ok') problems.push(reading.problem)
  const store = reading.state === 'ok' ? reading : null
  const reg = await loadRegistry(ctx.registryFile)
  const since = o.since ? new Date(o.since).toISOString() : null
  const wfUses = new Map<string, Use[]>(), frUses = new Map<string, Use[]>(), frSpecs = new Map<string, Map<string, number>>()
  const placeholder = new Map<string, AtPlaceholder>()
  const seqs = new Map<string, { runs: Set<string>; projects: Set<string>; examples: Use[]; nodes: CandidateNode[] }>()
  let runs = 0, projectsRead = 0
  const add = <T>(m: Map<string, T[]>, k: string, v: T) => { m.set(k, [...(m.get(k) ?? []), v]) }
  for (const w of reg.workspaces) {
    if (!w.project || (o.project && w.project !== o.project && w.id !== o.project)) continue
    const ws = new Workspace(w)
    let refs: Awaited<ReturnType<typeof runRefs>>
    try { refs = await runRefs(ws) } catch { continue }
    projectsRead++
    for (const ref of refs) {
      let r: Awaited<ReturnType<typeof readRun>>
      try { r = await readRun(ws, ref) } catch { continue }
      const rec = r.record
      if (!rec || rec.execution?.state !== 'completed' || rec.cancelled) continue
      if (since && (rec.created ?? '') < since) continue
      runs++
      const use: Use = { project: w.project, workspace: w.id, workflow: ref.workflow, run: ref.run, at: rec.created ?? '', href: hrefOf(w.id, ref.workflow, ref.run) }
      const entries = Object.values(rec.definition?.workflows ?? {}) as { shared?: { id: string; revision: number }; fragments?: { id: string; revision: number; at: string; with?: string[]; replace?: string[]; omit?: string[] }[] }[]
      const sharedEntry = entries.find(e => e.shared)?.shared
      if (sharedEntry) add(wfUses, sharedEntry.id, { ...use, revision: sharedEntry.revision })
      // The graph in force at the end: the last revision's, else the one it was given.
      const final: Workflow | undefined = r.bundle.revisions?.at(-1)?.workflow ?? r.bundle.entries[rec.definition.root]?.workflow
      // Fragments: as the definition gave them, and those put in by an adjustment (node provenance).
      const seen = new Set<string>()
      for (const e of entries) for (const f of e.fragments ?? []) {
        const k = `${f.id}@${f.at}`; seen.add(k)
        const spec = specWords(f)
        add(frUses, f.id, { ...use, revision: f.revision, spec })
        const m = frSpecs.get(f.id) ?? new Map(); m.set(spec, (m.get(spec) ?? 0) + 1); frSpecs.set(f.id, m)
      }
      if (final) for (const n of Object.values(final.nodes)) {
        const f = n.fragment
        if (!f || f.position || !f.entry) continue
        const k = `${f.id}@${f.at}`
        if (seen.has(k)) continue
        seen.add(k)
        const spec = specWords({ with: f.specialized?.with, replace: f.specialized?.replace, omit: f.specialized?.omit })
        add(frUses, f.id, { ...use, revision: f.revision, spec })
        const m = frSpecs.get(f.id) ?? new Map(); m.set(spec, (m.get(spec) ?? 0) + 1); frSpecs.set(f.id, m)
      }
      if (!final) continue
      // freework: what took the placeholder's position (what follows workflow__talk, before the end).
      if (sharedEntry?.id === 'freework') {
        const after = final.edges.filter(e => final.nodes[e.from]?.type === 'workflow__talk').map(e => e.to).filter(id => final.nodes[id] && final.nodes[id].type !== 'report')
        let p: AtPlaceholder
        if (!after.length) p = { kind: 'none', label: 'nothing after workflow__talk (the talk was the whole run)', runs: [] }
        else if (after.some(id => final.nodes[id].template?.id === 'placeholder')) p = { kind: 'left', label: 'the placeholder was left in place', runs: [] }
        else {
          const frs = [...new Set(Object.values(final.nodes).filter(n => n.fragment && !n.fragment.position).map(n => `${n.fragment!.id}${n.fragment!.specialized ? ` (${specWords(n.fragment!.specialized)})` : ''}`))]
          if (frs.length) p = { kind: 'fragment', label: `fragment ${frs.join(' + ')}`, runs: [] }
          else {
            // the hand-built chain from the first node after the talk
            const order: string[] = []
            let cur: string | undefined = after[0]
            while (cur && !order.includes(cur) && final.nodes[cur] && final.nodes[cur].type !== 'report') { order.push(cur); cur = final.edges.find(e => e.from === cur && final.nodes[e.to]?.type !== 'report')?.to }
            p = { kind: 'hand', label: `by hand: ${order.map(id => labelOf(id, final.nodes[id])).join(' → ')}`, runs: [] }
          }
        }
        const x = placeholder.get(p.label) ?? p
        x.runs.push(use); placeholder.set(p.label, x)
      }
      // Hand-built chains: nodes without a fragment's provenance, not the system's.
      const keep = (id: string, n?: WorkflowNode) => !!n && !n.fragment && !SYSTEM.has(n.type) && !id.startsWith('_') && n.template?.id !== 'placeholder'
      const mine = new Set<string>()
      for (const c of chains(final, keep)) {
        const k = c.map(id => labelOf(id, final.nodes[id])).join(' → ')
        if (mine.has(k)) continue
        mine.add(k)
        const s = seqs.get(k) ?? { runs: new Set(), projects: new Set(), examples: [], nodes: c.map(id => { const n = final.nodes[id]; return { key: labelOf(id, n), ...(n.template?.id ? { template: n.template.id } : {}), type: n.type, name: n.name, description: n.description } }) }
        s.runs.add(`${w.project}/${ref.workflow}/${ref.run}`); s.projects.add(w.project)
        if (s.examples.length < 5) s.examples.push(use)
        seqs.set(k, s)
      }
    }
  }
  // Candidates: recurring, in two projects or more, not a fragment's own sequence.
  const lib = store?.lib
  const fragmentSeqs = new Map<string, string>()
  if (store && lib) for (const f of store.fragments) {
    const g = expandGraph(f, lib, [], [f.id])
    const order: string[] = []
    let cur = g.entry
    while (cur && !order.includes(cur)) { order.push(cur); cur = g.edges.find(e => e.from === cur)?.to }
    for (let i = 0; i < order.length; i++) for (let j = i + 2; j <= order.length; j++) {
      const k = order.slice(i, j).map(id => labelOf(id, g.nodes[id])).join(' → ')
      if (!fragmentSeqs.has(k) || j - i === order.length) fragmentSeqs.set(k, j - i === order.length ? `is fragment ${f.id}` : `a part of fragment ${f.id}`)
    }
  }
  let candidates: Candidate[] = [...seqs].filter(([, s]) => s.runs.size >= 3 && s.projects.size >= 2).map(([k, s]) => ({ sequence: k.split(' → '), runs: s.runs.size, projects: [...s.projects].sort(), examples: s.examples, nodes: s.nodes, ...(fragmentSeqs.has(k) ? { like: fragmentSeqs.get(k)! } : {}) }))
  candidates = candidates.filter(c => !c.like?.startsWith('is fragment'))
  // A shorter chain inside a longer one seen nearly as often (80%) says nothing more.
  candidates = candidates.filter(c => !candidates.some(d => d !== c && d.sequence.length > c.sequence.length && d.runs >= c.runs * 0.8 && ` ${d.sequence.join(' → ')} `.includes(` ${c.sequence.join(' → ')} `)))
  candidates.sort((a, b) => b.runs - a.runs || b.sequence.length - a.sequence.length)
  const byProject = (us: Use[]) => us.reduce<Record<string, number>>((m, u) => { m[u.project] = (m[u.project] ?? 0) + 1; return m }, {})
  const sameSpec: SameSpec[] = []
  for (const [id, m] of frSpecs) {
    const of = [...m.values()].reduce((a, b) => a + b, 0)
    const [spec, uses] = [...m].sort((a, b) => b[1] - a[1])[0]
    if (of >= 2 && spec !== 'as it is' && uses / of > 0.5) sameSpec.push({ fragment: id, spec, uses, of })
  }
  const defs: SharedDef[] = store ? [...store.workflows, ...store.fragments] : []
  const unused = defs.filter(d => d.path !== '(built-in freework)' && (d.kind === 'fragment' ? !(frUses.get(d.id)?.length) : d.scope === 'on-reference' && !(wfUses.get(d.id)?.length))).map(d => ({ kind: d.kind, id: d.id, revision: d.revision }))
  const refusals = await orderRefusals(ctx.area, since)
  const view: UsageView = {
    since, project: o.project ?? null, at: new Date().toISOString(), runs, projectsRead,
    workflows: (store?.workflows ?? []).map(d => ({ id: d.id, revision: d.revision, scope: d.scope, runs: wfUses.get(d.id) ?? [], byProject: byProject(wfUses.get(d.id) ?? []) })),
    fragments: (store?.fragments ?? []).map(d => ({ id: d.id, revision: d.revision, runs: frUses.get(d.id) ?? [], byProject: byProject(frUses.get(d.id) ?? []), specs: Object.fromEntries(frSpecs.get(d.id) ?? []) })),
    placeholder: [...placeholder.values()].sort((a, b) => b.runs.length - a.runs.length),
    candidates: candidates.slice(0, 20), sameSpec, unused, refusals: refusals.list, refusalsRead: refusals.read, problems,
  }
  cached = { key, at: Date.now(), view }
  return view
}

// The order check's refusals (general_workflow p3) in the attempt logs of the period: the CLI's
// "<node> cannot start: it follows …" seen by an agent, by the run's workflow.
async function orderRefusals(area: string, since: string | null): Promise<{ list: UsageView['refusals']; read: UsageView['refusalsRead'] }> {
  const dir = join(area, '.local', 'exec', 'logs')
  const from = since ?? new Date(Date.now() - 14 * 86_400_000).toISOString()
  const names = await readdir(dir).catch(() => [] as string[])
  const counts = new Map<string, { workflow: string; project: string; count: number; runs: Set<string> }>()
  let logs = 0
  const pat = /([A-Za-z0-9_.-]+) cannot (?:start|complete): it follows [^"\\]{0,200}?not completed yet\. Finish/g
  for (const n of names) {
    if (!n.endsWith('.jsonl')) continue
    const p = join(dir, n)
    const s = await stat(p).catch(() => null)
    if (!s || s.mtime.toISOString() < from) continue
    logs++
    const text = await readFile(p, 'utf8').catch(() => '')
    if (!text.includes('not completed yet. Finish')) continue
    const where = /projects\/pj-([^/"]+)\/\.agdev\/runs\/([^/"]+)\/(run-[a-z0-9][a-z0-9_.-]*?)(?=[/\"]|$)/.exec(text)
    if (!where) continue
    const hits = new Set([...text.matchAll(pat)].map(m => m[1]))
    if (!hits.size) continue
    const k = `${where[1]}/${where[2]}`
    const c = counts.get(k) ?? { workflow: where[2], project: where[1], count: 0, runs: new Set<string>() }
    c.count += hits.size; c.runs.add(where[3]); counts.set(k, c)
  }
  return { list: [...counts.values()].map(c => ({ ...c, runs: [...c.runs] })).sort((a, b) => b.count - a.count), read: { logs, since: from } }
}
