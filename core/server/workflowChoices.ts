// A reading of choices (workflow_oriented p3, docs/runs.md *A reading of choices*): `agdev core workflows
// choices`, `GET api/workflows/choices`. Beside general_workflow p5's usage (server/sharedUsage.ts),
// from the same kind of scan: every run of every registered project (or one), over all or since a date.
// Per workflow of each project, every row carrying the request's first line and the run:
// - requests, and how each ended (completed, handed back to …, kept here, cancelled, open);
// - hand-backs: to where, answered there or here, and how far the run had got;
// - requests redirected at once: cancelled within REDIRECT_MIN of their creation and requested in
//   another workflow of the same project with the same words;
// - runs whose choice or consultation named another workflow of the project and stayed;
// - requests that named no workflow (input.workflowChosen false), by what they became;
// - runs whose graph was adjusted beyond recognition (most of the given nodes dropped or replaced);
// - work done before its node started: recorded afterwards (run.record-done), or a node started and
//   completed within QUICK_S seconds (its guide was not read at its moment).
// Two derived lists: `serves` texts to correct (handed back to or away from at least twice, with the
// agents' sentences) and requests with no workflow (freework runs kept there, by their first lines,
// beside the usage reading's candidates). It shows; it changes nothing.
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Workflow } from '../shared/model.ts'
import { WORKFLOW_TALK } from '../shared/workflowTalk.ts'
import { givenMoments, type RunRecord } from '../shared/run.ts'
import { guideOwner as guideOwnerOf } from './nodeBrief.ts'
import { loadRegistry } from './registry.ts'
import { Workspace } from './workspace.ts'
import { type ChoiceRunRow, type ChoicesView, type WorkflowChoiceView } from '../shared/views/workflowChoices.ts'
export { type ChoiceRunRow, type ChoicesView, type WorkflowChoiceView } from '../shared/views/workflowChoices.ts'

export const REDIRECT_MIN = 30
export const QUICK_S = 30
// p3 ex1: the completion check's minute (the CLI reads the same variable).
const MIN_S = Number(process.env.WFE_NODE_MIN_SECONDS ?? 60) || 60

const hrefOf = (workspace: string, workflow: string, run: string) => `#/ws/${encodeURIComponent(workspace)}/run/${encodeURIComponent(workflow)}/${encodeURIComponent(run)}`
const firstLine = (t: string) => (t.split('\n').map(l => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '').slice(0, 160)
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Another workflow named in a text: <project>/<id>, `id`, "id", 'id', "the id workflow", "workflow id";
// a bare id only in a text that speaks of workflows (jevlab/freework/run-004: "No other workflow
// serves this (experiment is heavier …)"). A heuristic: its rows are shown with the run, to be read.
function named(text: string, project: string, ids: string[]): string[] {
  const speaks = /workflow/i.test(text)
  return ids.filter(id => new RegExp(`(${esc(project)}/${esc(id)}\\b|[\`"']${esc(id)}[\`"']|\\b${esc(id)} workflow\\b|\\bworkflow ${esc(id)}\\b|\\b${esc(id)} \\(r\\d)`, 'i').test(text) || (speaks && new RegExp(`(^|[^a-z0-9_/.-])${esc(id)}([^a-z0-9_/-]|$)`, 'i').test(text)))
}

function endedOf(rec: RunRecord): string {
  if (rec.handedBack) return `handed back to ${rec.handedBack.to.project}/${rec.handedBack.to.workflow}/${rec.handedBack.to.run}`
  if (rec.cancelled) return 'cancelled'
  const kept = rec.choice?.kept ? ` (kept here by ${rec.choice.kept.by})` : ''
  if (rec.execution?.state === 'completed') return `completed${kept}`
  if (rec.execution?.state === 'idle') return 'resting'
  return `${rec.execution?.state ?? 'unknown'}${kept}`
}

let cached: { key: string; at: number; view: ChoicesView } | null = null

export async function workflowChoices(ctx: { registryFile: string; area: string }, o: { since?: string; project?: string; workflow?: string; fresh?: boolean } = {}): Promise<ChoicesView> {
  const key = `${o.since ?? ''}|${o.project ?? ''}`
  let view: ChoicesView
  if (!o.fresh && cached && cached.key === key && Date.now() - cached.at < 5 * 60_000) view = cached.view
  else { view = await read(ctx, o); cached = { key, at: Date.now(), view } }
  if (!o.workflow) return view
  return { ...view, workflows: view.workflows.filter(w => w.workflow === o.workflow), servesToCorrect: view.servesToCorrect.filter(s => s.workflow === o.workflow), noWorkflow: o.workflow === 'freework' ? view.noWorkflow : [] }
}

async function read(ctx: { registryFile: string; area: string }, o: { since?: string; project?: string }): Promise<ChoicesView> {
  const { runRefs, readRun, readRunFile } = await import('./runs.ts')
  const reg = await loadRegistry(ctx.registryFile)
  const since = o.since ? new Date(o.since).toISOString() : null
  const problems: string[] = []
  const views = new Map<string, WorkflowChoiceView>()
  const viewOf = (project: string, workflow: string) => {
    const k = `${project}/${workflow}`
    let v = views.get(k)
    if (!v) { v = { project, workflow, requests: 0, recent: [], handedBack: [], redirected: [], namedOther: [], preanswered: [], unnamed: [], adjusted: [], afterwards: [], guided: { nodes: 0, before: 0, checked: 0 }, checked: [] }; views.set(k, v) }
    return v
  }
  const noWorkflow: ChoiceRunRow[] = []
  let runs = 0, projectsRead = 0
  const seenProjects = new Set<string>()
  for (const w of reg.workspaces) {
    if (!w.project || seenProjects.has(w.project) || (o.project && w.project !== o.project && w.id !== o.project)) continue
    seenProjects.add(w.project)
    const ws = new Workspace(w)
    let refs: Awaited<ReturnType<typeof runRefs>>
    try { refs = await runRefs(ws) } catch { continue }
    projectsRead++
    const ids = new Set<string>(refs.map(r => r.workflow))
    for (const f of await readdir(join(ws.root, 'devdocs/workflows')).catch(() => [] as string[])) { const m = /^([a-z0-9][a-z0-9_.-]*)\.ya?ml$/.exec(f); if (m) ids.add(m[1]) }
    const read: { row: ChoiceRunRow; rec: RunRecord; bundle: Awaited<ReturnType<typeof readRun>>['bundle'] }[] = []
    for (const ref of refs) {
      let r: Awaited<ReturnType<typeof readRun>>
      try { r = await readRun(ws, ref) } catch { continue }
      const rec = r.record
      if (!rec || rec.standing) continue // a conversation's conductor is no request
      if (since && (rec.created ?? '') < since) continue
      runs++
      let request = ''
      try { request = firstLine((await readRunFile(ws, ref, rec.input.file)).text) } catch { request = '(request not readable)' }
      const from = (rec.input.from ?? (rec.input.kind === 'braindump' ? 'person' : 'agent')) as 'person' | 'agent'
      read.push({ row: { project: w.project, workspace: w.id, workflow: ref.workflow, run: ref.run, at: rec.created, href: hrefOf(w.id, ref.workflow, ref.run), request, from, ended: endedOf(rec) }, rec, bundle: r.bundle })
    }
    for (const { row, rec, bundle } of read) {
      const v = viewOf(row.project, row.workflow)
      v.requests++
      v.recent.push(row)
      const others = [...ids].filter(id => id !== row.workflow)
      // Hand-backs (p3): recorded choices that named another workflow.
      for (const h of rec.history.filter(x => x.op === 'run.choice' && (x as unknown as { mode?: string }).mode === 'other')) {
        const e = h as unknown as { target: { project: string; workflow: string }; because: string; seq: number }
        const q = Object.values(rec.questions).find(x => x.handBack && x.asked === h.at)
        const answer = rec.handedBack && rec.handedBack.question === q?.id ? 'there' : q?.takenUp ? 'here' : 'open'
        const done = Object.entries(rec.nodes).filter(([, n]) => n.state === 'completed' && n.ended && n.ended <= h.at).map(([id]) => id)
        v.handedBack.push({ ...row, to: `${e.target.project}/${e.target.workflow}`, answer, because: e.because, reached: `${q?.node ?? '—'}${done.length ? ` after ${done.join(', ')}` : ''}` })
      }
      // Named another workflow and stayed: the consultation's words, or a --here choice's reasons.
      if (!rec.handedBack && !rec.history.some(x => x.op === 'run.choice' && (x as unknown as { mode?: string }).mode === 'other')) {
        const graph = rec.definition.revisions?.at(-1)?.effective ?? rec.definition.effective
        const talks = Object.keys(rec.nodes).filter(id => graph?.nodes[id]?.type === WORKFLOW_TALK)
        const texts = [
          ...talks.flatMap(id => [rec.nodes[id].outcome?.text ?? '', ...rec.nodes[id].notes.map(n => n.text)]),
          ...Object.values(rec.questions).filter(q => !q.node || talks.includes(q.node)).map(q => q.text),
          rec.choice?.mode === 'here' ? rec.choice.because : '',
        ].join('\n')
        const n = named(texts, row.project, others)
        const asked = Object.values(rec.questions).some(q => q.handBack)
        const hereNamed = rec.choice?.mode === 'here' ? named(rec.choice.because, row.project, others) : []
        if (hereNamed.length && row.from === 'agent' && !asked) v.preanswered.push({ ...row, named: hereNamed })
        else if (n.length && talks.length) v.namedOther.push({ ...row, named: n, where: rec.choice?.mode === 'here' ? 'its --here choice' : 'its consultation' })
      }
      if (rec.input.workflowChosen === false) {
        const became = rec.handedBack ? `handed back to ${rec.handedBack.to.project}/${rec.handedBack.to.workflow}` : rec.choice?.mode === 'here' ? 'kept in freework (its choice)' : rec.choice?.kept ? `kept in freework by ${rec.choice.kept.by}` : rec.choice ? 'asked, not answered yet' : 'no choice recorded yet'
        v.unnamed.push({ ...row, became })
        if (!rec.handedBack && (rec.choice?.mode === 'here' || rec.choice?.kept)) noWorkflow.push(row)
      } else if (row.workflow === 'freework' && row.from === 'person' && !rec.handedBack && !rec.cancelled) noWorkflow.push(row)
      // Adjusted beyond recognition (not freework, whose placeholder is meant to be replaced).
      const given: Workflow | undefined = bundle.entries[rec.definition.root]?.workflow
      const final: Workflow | undefined = bundle.revisions?.at(-1)?.workflow
      if (given && final && row.workflow !== 'freework') {
        const work = Object.keys(given.nodes).filter(id => given.nodes[id].type !== WORKFLOW_TALK && given.nodes[id].type !== 'report' && !given.nodes[id].example)
        const kept = work.filter(id => final.nodes[id] && rec.nodes[id]?.state !== 'cancelled')
        if (work.length >= 3 && kept.length * 2 < work.length) v.adjusted.push({ ...row, kept: kept.length, of: work.length })
      }
      // A node's text before its work (p3 ex1): per completed node with a guide or expectations, whether
      // its brief was given before (ready, start) and not completed too soon; or through the completion
      // check; or late (recorded afterwards, or completed within the minute without a note or check).
      const late: string[] = []
      const authored: Workflow | undefined = bundle.revisions?.at(-1)?.workflow ?? bundle.entries[rec.definition.root]?.workflow
      const guidedNode = (id: string) => { const n = authored?.nodes[id]; if (!n) return false; if (n.expectations?.length) return true; return !!guideOwnerOf(authored!, id) }
      for (const h of rec.history) {
        const e = h as unknown as { node?: string; at: string; seq: number; asGuided?: { seconds: number } }
        if (h.op === 'run.record-done' && e.node) { late.push(`${e.node} (recorded afterwards)`); if (guidedNode(e.node)) v.guided.nodes++ ; continue }
        if (h.op !== 'node.complete' || !e.node || !guidedNode(e.node) || graph(rec)?.nodes[e.node]?.step) continue
        v.guided.nodes++
        const start = [...rec.history].reverse().find(x => x.seq < h.seq && x.op === 'node.start' && (x as unknown as { node: string }).node === e.node)
        const secs = start ? (Date.parse(h.at) - Date.parse(start.at)) / 1000 : 0
        const noted = start ? rec.history.some(x => x.seq > start.seq && x.seq < h.seq && x.op === 'node.progress' && (x as unknown as { node: string }).node === e.node) : false
        const moments = givenMoments(rec, e.node).filter(m => m.seq < h.seq)
        const checkedAt = start ? moments.find(m => m.moment === 'complete-check' && m.seq > start.seq) : undefined
        if (e.asGuided && checkedAt) { v.guided.checked++; v.checked.push({ ...row, node: e.node, did: `completed as guided, ${e.asGuided.seconds} s after its start` }); continue }
        if (checkedAt) { v.guided.checked++; v.guided.before++; v.checked.push({ ...row, node: e.node, did: `went back to the work; completed ${Math.round(secs)} s after its start${noted ? ', with a progress note' : ''}` }); continue }
        // --as-guided passed before any check (core 43ae64c accepted it): counted by its moments, marked.
        if (e.asGuided && moments.some(m => m.moment === 'ready' || m.moment === 'start')) { v.guided.before++; v.checked.push({ ...row, node: e.node, did: `--as-guided passed before any check, ${e.asGuided.seconds} s after its start (its brief given at ready and start)` }); continue }
        if (start && secs < MIN_S && !noted) { late.push(`${e.node} (started and completed within ${Math.round(secs)} s)`); continue }
        if (moments.some(m => m.moment === 'ready' || m.moment === 'start')) v.guided.before++
        else late.push(`${e.node} (its text not given before)`)
      }
      if (late.length) v.afterwards.push({ ...row, nodes: [...new Set(late)] })
    }
    // Redirected at once: cancelled soon after creation, the same words requested in another workflow after it.
    for (const { row, rec } of read) {
      if (!rec.cancelled || rec.handedBack || !rec.input.sha256) continue
      const minutes = (Date.parse(rec.cancelled.at) - Date.parse(rec.created)) / 60_000
      if (minutes > REDIRECT_MIN) continue
      const again = read.find(x => x.rec !== rec && x.row.workflow !== row.workflow && x.rec.input.sha256 === rec.input.sha256 && x.rec.created >= rec.created)
      if (again) viewOf(row.project, row.workflow).redirected.push({ ...row, to: `${again.row.project}/${again.row.workflow}/${again.row.run}`, minutes: Math.round(minutes) })
    }
  }
  const workflows = [...views.values()].sort((a, b) => a.project.localeCompare(b.project) || b.requests - a.requests || a.workflow.localeCompare(b.workflow))
  for (const v of workflows) v.recent = v.recent.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 8)
  // serves texts to correct: handed back away from, or to, at least twice (with the agents' sentences).
  const away = new Map<string, string[]>(), to = new Map<string, string[]>()
  for (const v of workflows) for (const h of v.handedBack) {
    away.set(`${v.project}/${v.workflow}`, [...(away.get(`${v.project}/${v.workflow}`) ?? []), h.because])
    to.set(h.to, [...(to.get(h.to) ?? []), h.because])
  }
  for (const v of workflows) for (const n of v.namedOther) for (const id of n.named) to.set(`${v.project}/${id}`, [...(to.get(`${v.project}/${id}`) ?? []), `(named by ${n.workflow}/${n.run} in ${n.where}, stayed) ${n.request}`])
  const servesToCorrect = [...new Set([...away.keys(), ...to.keys()])].map(k => { const [project, workflow] = k.split('/'); return { project, workflow, away: away.get(k)?.length ?? 0, to: to.get(k)?.length ?? 0, sentences: [...(away.get(k) ?? []), ...(to.get(k) ?? [])].slice(0, 6) } })
    .filter(x => x.away + x.to >= 2).sort((a, b) => (b.away + b.to) - (a.away + a.to))
  let candidates: ChoicesView['candidates'] = []
  try { candidates = (await (await import('./sharedUsage.ts')).sharedUsage(ctx, { since: o.since, project: o.project })).candidates.slice(0, 8).map(c => ({ sequence: c.sequence, runs: c.runs, projects: c.projects })) } catch (e) { problems.push(`usage candidates: ${(e as Error).message}`) }
  return { since, project: o.project ?? null, at: new Date().toISOString(), runs, projectsRead, workflows, servesToCorrect, noWorkflow: noWorkflow.sort((a, b) => b.at.localeCompare(a.at)), candidates, problems }
}
const graph = (rec: RunRecord) => rec.definition.revisions?.at(-1)?.effective ?? rec.definition.effective

export function choicesText(v: ChoicesView): string {
  const out: string[] = [`Choices of workflow ${v.project ? `in ${v.project}` : 'across projects'}${v.since ? ` since ${v.since.slice(0, 10)}` : ''}: ${v.runs} runs of ${v.projectsRead} projects (read ${v.at}).`]
  const row = (r: ChoiceRunRow) => `${r.workflow}/${r.run} (${r.from}, ${r.at.slice(0, 10)}) "${r.request}"`
  for (const w of v.workflows) {
    const parts = [w.handedBack.length && 'handed back', w.redirected.length && 'redirected', w.namedOther.length && 'named another', w.preanswered.length && 'kept on the request\'s word', w.unnamed.length && 'unnamed', w.adjusted.length && 'adjusted', w.afterwards.length && 'done before its node', w.guided.nodes && 'guided nodes'].filter(Boolean)
    if (!parts.length && !v.project) continue
    out.push('', `${w.project}/${w.workflow}: ${w.requests} request${w.requests === 1 ? '' : 's'}`)
    for (const h of w.handedBack) out.push(`  handed back → ${h.to} (${h.answer}; reached ${h.reached}): ${row(h)} — because: ${h.because.slice(0, 200)}`)
    for (const h of w.redirected) out.push(`  redirected at once → ${h.to} (cancelled after ${h.minutes} min): ${row(h)}`)
    for (const h of w.namedOther) out.push(`  named ${h.named.join(', ')} in ${h.where} and stayed: ${row(h)} — ${h.ended}`)
    for (const h of w.preanswered) out.push(`  kept here on the requester's word in the request (named ${h.named.join(', ')}, no question asked): ${row(h)} — ${h.ended}`)
    for (const h of w.unnamed) out.push(`  no workflow named → ${h.became}: ${row(h)}`)
    for (const h of w.adjusted) out.push(`  adjusted beyond recognition (${h.kept} of ${h.of} given nodes kept): ${row(h)}`)
    if (w.guided.nodes) out.push(`  nodes with a guide or expectations, completed: ${w.guided.nodes}; their text given before the work: ${w.guided.before}; through the completion check: ${w.guided.checked}`)
    for (const k of w.checked.slice(0, 6)) out.push(`    checked: ${k.workflow}/${k.run} ${k.node} — ${k.did}`)
    if (w.afterwards.length) out.push(`  work before its node (recorded afterwards, completed within ${MIN_S} s of its start with no note and no check, or its text never given): ${w.afterwards.length} of ${w.requests} runs, e.g. ${w.afterwards.slice(0, 3).map(h => `${h.workflow}/${h.run} ${h.nodes.slice(0, 3).join(', ')}`).join('; ')}`)
    if (v.project && !parts.length) for (const r of w.recent.slice(0, 3)) out.push(`  ${row(r)} — ${r.ended}`)
  }
  out.push('', `serves texts to correct (handed back to or away from, or named and stayed, at least twice): ${v.servesToCorrect.length ? '' : 'none'}`)
  for (const s of v.servesToCorrect) out.push(`  ${s.project}/${s.workflow}: away ${s.away}, to ${s.to}`, ...s.sentences.map(x => `    - ${x.replace(/\s+/g, ' ').slice(0, 220)}`))
  out.push('', `requests with no workflow (kept in freework): ${v.noWorkflow.length ? '' : 'none'}`)
  for (const r of v.noWorkflow.slice(0, 20)) out.push(`  ${r.project} ${row(r)} — ${r.ended}`)
  if (v.candidates.length) out.push('', 'beside the usage reading\'s candidates (agdev core workflow shared usage):', ...v.candidates.map(c => `  ${c.sequence.join(' → ')} (${c.runs} runs; ${c.projects.join(', ')})`))
  out.push('', 'This reading changes nothing: a serves text is corrected by its owner; a kind of request that keeps landing in freework is a case for make-workflow.')
  if (v.problems.length) out.push('', ...v.problems.map(p => `problem: ${p}`))
  return out.join('\n')
}
