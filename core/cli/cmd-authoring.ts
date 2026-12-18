// Workspace and workflow authoring: create, register, list, status, validate, approve, arrange, add-repo,
// workflow (and shared workflows), draft, workspace, placement, workflows, methods, nodes, boast, setup, serve.
// (agdev_core_redesign p7: split out of cli/core.ts; shared pieces in cli/common.ts.)
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname,join,relative,resolve,sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { autoArrange } from '../shared/layout.ts'
import { APPROVAL_KINDS,DOC_STEPS,type ApprovalKind,type Documentation } from '../shared/model.ts'
import { addNewRepository,createProject } from '../server/create.ts'
import { workspaceDir } from '../server/placement.ts'
import { readFileSync } from 'node:fs'
import { loadRegistry,observe,registerWorkspace } from '../server/registry.ts'
import { RequestError,Workspace } from '../server/workspace.ts'
import { listRuns } from '../server/runs.ts'
import { setupArea } from './setup.ts'
import { NODES_HELP,nodesCommand } from './nodes.ts'
import { assertNotRetired,loadBoundary,retiredByUrl } from '../server/boundary.ts'
import { discussionTurn,quietly } from './evidence.ts'
import { PACKAGE,UsageError,Refused,opt,devdocsMode,registryFile,areaDir,giteaFile,giteaOf,port,workspace,workflowFile,serviceState,json,out,short,diag,issueLine,repoLine,workflowLine,definitionCommand,allWorkspaces,runGrant,openExec } from './common.ts'
import type { CommandDef,Parsed } from './common.ts'


// ---- commands ----------------------------------------------------------------

async function cmdCreate(p: Parsed): Promise<number> {
  const gitea = p.flags.has('no-gitea') ? undefined : await giteaOf(p)
  const [dirArg] = p.positional
  const name = opt(p, 'name')
  if (!name) throw new UsageError('create needs --name')
  if (!dirArg && !opt(p, 'id')) throw new UsageError('create needs a destination directory, or --id to create pj-<id> in the project root')
  // Without a destination, the area's project root (server/placement.ts), as the editor does.
  const dir = dirArg ? resolve(dirArg) : await workspaceDir(areaDir(p), `pj-${opt(p, 'id')}`, 'agdev core create')
  const id = opt(p, 'id') ?? dir.split('/').pop()!.replace(/^pj-/, '')
  const r = await createProject({
    dir, id, name, intent: opt(p, 'intent') ?? '', goals: p.opts.get('goal') ?? [],
    sourcesDir: resolve(opt(p, 'sources') ?? join(areaDir(p), 'sources')),
    devdocs: devdocsMode(p), devdocsSource: opt(p, 'devdocs-source'), registryFile: registryFile(p), resume: p.flags.has('resume'),
    gitea, reuse: p.flags.has('reuse'),
  })
  const lines = [r.message, ...r.steps.map(s => `  ${s.status.padEnd(6)} ${s.name}: ${s.detail}`)]
  if (r.commits.length) lines.push('Commits:', ...r.commits.map(c => `  ${short(c.commit)} ${c.message} (${c.repository})`))
  if (r.diagnostics?.length) lines.push('Structure:', ...r.diagnostics.map(diag))
  if (r.ok) lines.push(`Next: cd ${r.root}; write workflows in devdocs/workflows/ (agdev core workflow new <id>); agdev core status`)
  out(lines.join('\n'), r)
  return r.ok ? 0 : 1
}


async function cmdRegister(p: Parsed): Promise<number> {
  const r = await registerWorkspace(registryFile(p), resolve(p.positional[0] ?? '.'), { id: opt(p, 'id'), label: opt(p, 'label'), area: areaDir(p) })
  out([r.message, ...(r.diagnostics.length ? ['Structure:', ...r.diagnostics.map(diag)] : [])].join('\n'), r)
  return r.ok ? 0 : 1
}


async function cmdList(p: Parsed): Promise<number> {
  const reg = await loadRegistry(registryFile(p))
  const rows = await Promise.all(reg.workspaces.map(async w => ({ ...w, observed: await observe(w) })))
  const human = !reg.exists ? `No registry yet at ${registryFile(p)}; create or register a project.`
    : rows.length === 0 ? 'No workspaces registered.'
      : rows.map(w => `${w.id.padEnd(16)} ${w.observed.available ? 'available' : 'unavailable'}  ${w.observed.available
        ? `project ${w.observed.projectId ?? '?'} "${w.observed.projectName ?? ''}"  ${w.observed.branch ?? 'detached'} @ ${short(w.observed.head)}${w.observed.reason ? `  (${w.observed.reason})` : ''}`
        : w.observed.reason}\n${' '.repeat(17)}${w.path}`).join('\n')
  out(human, { registry: registryFile(p), exists: reg.exists, workspaces: rows })
  return 0
}


async function cmdStatus(p: Parsed): Promise<number> {
  const ws = await workspace(p)
  const r = await ws.projectResponse()
  const svc = await serviceState(p)
  const runs = await listRuns(ws)
  const pr = r.project
  const lines = [
    `Workspace ${ws.reg.id}: ${ws.root}`,
    pr ? `Project ${pr.id} "${pr.name}"` : `project.yaml: ${r.problem?.message}`,
    ...(pr ? [`Intent: ${pr.intent.trim() || '(empty)'}`, 'Goals:', ...(pr.goals.length ? pr.goals.map(g => `  - ${g}`) : ['  (none)'])] : []),
    r.structure.length ? 'Structure:' : 'Structure: complete', ...r.structure.map(diag),
    'Repositories:', ...r.repositories.map(repoLine),
    `Workflows (devdocs/workflows):${r.workflowsDir.exists ? '' : ` ${r.workflowsDir.reason}`}`,
    ...(r.workflows.length ? r.workflows.map(w => workflowLine(w) + (svc.running && svc.sameRegistry ? `\n${' '.repeat(27)}${svc.url}/#/ws/${encodeURIComponent(ws.reg.id)}/wf/${encodeURIComponent(w.file)}` : '')) : ['  (none)']),
    `Runs (devdocs/runs/<workflow>/<run>/; agdev core run show <run>):`,
    ...(runs.length ? runs.map(s => `  ${s.ref.padEnd(30)} ${s.problem ? `cannot be used: ${s.problem.message}` : `${s.execution}${s.waiting?.length ? `; waiting: ${s.waiting.map(w => `${w.node} (next move: ${w.holder})`).join(', ')}` : ''}${s.ready?.length ? `; ready: ${s.ready.join(', ')}` : ''}`}${svc.running && svc.sameRegistry ? `\n${' '.repeat(33)}${svc.url}/#/ws/${encodeURIComponent(ws.reg.id)}/run/${s.workflow}/${s.run}` : ''}`) : ['  (none)']),
    svc.running ? `Editor: running at ${svc.url}/${svc.sameRegistry ? `#/ws/${encodeURIComponent(ws.reg.id)}` : ` — but it serves ${svc.registry ? `another registry (${svc.registry})` : 'another registry or an older version'}; start this one with: agdev core serve --port <free port>`}`
      : `Editor: not running at ${svc.url} (start it with: agdev core serve)`,
  ]
  out(lines.join("\n"), { ...r, workspace: ws.reg.id, root: ws.root, runs, editor: svc })
  return 0
}


async function cmdValidate(p: Parsed): Promise<number> {
  // Inside a run's copy, the copy's files are what is asked about, not the
  // registered workspace's (gimmickimg freework/run-019 could not validate its fix).
  const shared = await workspace(p)
  const { copyWorkspace, readCopy, COPIES_DIR } = await import('../server/runspace.ts')
  const here = relative(realpathSync(shared.envelope), realpathSync(process.cwd())).split(sep).join('/')
  const m = here.startsWith(`${COPIES_DIR}/`) ? /^([^/]+)\/([^/]+)\/source(\/|$)/.exec(here.slice(COPIES_DIR.length + 1)) : null
  const copy = m ? await readCopy(shared, { workflow: m[1], run: m[2] }) : null
  const ws = copy?.manifest && !copy.problem ? copyWorkspace(shared, copy) : shared
  ws.peers = shared.peers
  const files = p.positional[0] ? [await workflowFile(ws, p.positional[0])] : await ws.workflowFiles()
  const results = []
  for (const f of files) {
    const r = await ws.workflowResponse(f)
    // workflow_oriented p2: the guides a start is given, against the budget (a warning, never a refusal).
    if (r.workflow) try {
      const g = await giteaOf(p)
      const wn = await (await import('../server/contextWeigh.ts')).guidesWarning({ registryFile: registryFile(p), area: areaDir(p), ...(g ? { gitea: g } : {}) }, ws, r.workflow)
      if (wn) r.issues.push({ severity: 'warning', code: 'guides-over-budget', message: wn })
    } catch { /* the weight is advice; an unreadable guide is reported by the context, not here */ }
    results.push({ file: f, id: r.workflow?.id, problem: r.problem, issues: r.issues })
  }
  const bad = results.filter(r => r.problem || r.issues.some(i => i.severity === 'error')).length
  const human = results.length === 0 ? 'No workflows in devdocs/workflows.' : results.map(r =>
    `${r.file}${r.id ? ` (id ${r.id})` : ''}: ${r.problem ? `cannot be read — ${r.problem.kind}: ${r.problem.message}${r.problem.line ? ` (line ${r.problem.line})` : ''}`
      : r.issues.length ? `${r.issues.filter(i => i.severity === 'error').length} errors, ${r.issues.filter(i => i.severity === 'warning').length} warnings\n${r.issues.map(issueLine).join('\n')}` : 'valid'}`).join('\n')
  out(human, { workspace: ws.reg.id, ok: bad === 0, workflows: results })
  return bad ? 1 : 0
}


async function cmdApprove(p: Parsed): Promise<number> {
  const [name, kind] = p.positional
  if (!name || !kind) throw new UsageError('approve needs <workflow> and <intent|definition>')
  if (!(APPROVAL_KINDS as readonly string[]).includes(kind)) throw new UsageError('the kind is intent or definition')
  const approver = opt(p, 'approver')
  if (!approver?.trim()) throw new UsageError('approve needs --approver <name>: the person who approves')
  const ws = await workspace(p)
  const file = await workflowFile(ws, name)
  try {
    const r = await ws.approve(file, kind as ApprovalKind, approver)
    out(`Recorded ${kind} approval of ${file} by ${approver.trim()}: ${r.state.status} (${r.state.digest})`, { ok: true, file, kind, approver: approver.trim(), state: r.state })
    return 0
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(`approval refused: ${e.message}`, e.detail)
    throw e
  }
}


async function cmdArrange(p: Parsed): Promise<number> {
  const [name] = p.positional
  if (!name) throw new UsageError('arrange needs <workflow>')
  const ws = await workspace(p)
  const file = await workflowFile(ws, name)
  const read = await ws.readWorkflowFile(file)
  if (!read.workflow || read.text === null) throw new Refused(`${file} cannot be arranged: ${read.problem?.message ?? 'unreadable'}`)
  const next = structuredClone(read.workflow)
  autoArrange(next)
  try {
    const saved = await ws.saveWorkflow(file, next)
    const changed = saved.text !== read.text
    out(`${changed ? 'Arranged' : 'Already arranged'}: ${file} (${Object.keys(next.layout.nodes).length} positions)`, { ok: true, file, changed, layout: next.layout })
    return 0
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    throw e
  }
}


async function cmdAddRepo(p: Parsed): Promise<number> {
  const [path, location] = p.positional
  const fresh = p.flags.has('new')
  if (!path || (!location && !fresh) || (location && fresh)) throw new UsageError('add-repo needs <path> and either <location> or --new')
  const ws = await workspace(p)
  try {
    if (location) assertNotRetired(retiredByUrl(await loadBoundary(registryFile(p), areaDir(p)), location), `Adding ${location} as a submodule`)
    const r = fresh ? await addNewRepository(ws, path, join(areaDir(p), 'sources')) : await ws.addSubmodule(path, location)
    const lines = [r.message, ...(r.stderr ? [r.stderr] : [])]
    if (r.partial) lines.push(`Left behind — .gitmodules entry: ${r.partial.gitmodulesEntry}; path exists: ${r.partial.pathExists}; staged: ${r.partial.staged}; module git dir: ${r.partial.gitDirExists}`)
    out(lines.join('\n'), r)
    return r.ok ? 0 : 1
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message)
    throw e
  }
}


// general_workflow p1 (docs/shared-workflows.md): the shared workflows and fragments
// of the owner's catalog.
async function cmdShared(p: Parsed): Promise<number> {
  const [, action, id] = p.positional
  const sw = await import('../server/sharedWorkflows.ts')
  const swm = await import('../shared/sharedWorkflow.ts')
  // workflow_oriented p3 ex2: the kinds it stands on, or that it is marked (from below, not yet taken).
  const originTag = (d: import('../shared/sharedWorkflow.ts').SharedDef) => { if (d.path === '(built-in freework)') return ''; const m = swm.markOf(d); return m ? `  [MARKED: ${swm.MARK_WORDS[m]}]` : `  [${[...new Set(d.origin.map(o => o.kind))].join(', ')}]` }
  if (!action || action === 'list') {
    const r = await sw.readShared({ maxAgeMs: 0 })
    if (r.state !== 'ok') throw new Refused(r.problem)
    const lines = [`Shared workflows of ${sw.sourceLine(r.source)}:`,
      ...r.workflows.map(d => `  ${d.id.padEnd(16)} r${String(d.revision).padEnd(4)} ${d.scope.padEnd(14)} ${d.name}${originTag(d)}`),
      `Fragments:`, ...(r.fragments.length ? r.fragments.map(d => `  ${d.id.padEnd(16)} r${String(d.revision).padEnd(4)} ${d.entry} … ${d.exit} (${Object.keys(d.nodes).join(' → ')})${originTag(d)}`) : ['  none']),
      ...(r.problems.length ? ['Problems:', ...r.problems.map(x => `  ${x}`)] : [])]
    out(lines.join('\n'), { source: r.source, workflows: r.workflows, fragments: r.fragments, problems: r.problems })
    return r.problems.length ? 1 : 0
  }
  if (action === 'show') {
    if (!id) throw new UsageError('agdev core workflow shared show <id> [--kind fragment]')
    const r = await sw.readShared({ maxAgeMs: 0 })
    if (r.state !== 'ok') throw new Refused(r.problem)
    const d = (opt(p, 'kind') === 'fragment' ? r.fragments : r.workflows).find(x => x.id === id) ?? r.fragments.find(x => x.id === id)
    if (!d) throw new Refused(`no shared workflow or fragment "${id}" in ${sw.sourceLine(r.source)}`)
    const { stringify } = await import('yaml')
    // general_workflow p5: the file as stored (comments and style kept), so a proposed revision starts from it.
    const mk = swm.markOf(d)
    const originHead = d.path === '(built-in freework)' ? '' : `# Origin: ${d.origin.length ? d.origin.map(swm.originLine).join('; ') : 'not recorded'}${mk ? ` — MARKED: ${swm.MARK_WORDS[mk]}` : ''}\n`
    out(d.text ? `# ${d.kind} ${d.path} r${d.revision} (${sw.sourceLine(r.source)}), as stored:\n${originHead}${d.text}` : `# ${d.kind} ${d.path} r${d.revision} (${sw.sourceLine(r.source)})\n${originHead}${stringify({ ...d, path: undefined, kind: undefined, text: undefined }, { lineWidth: 0 })}`, d)
    return 0
  }
  if (action === 'materialize') {
    if (!id) throw new UsageError('agdev core workflow shared materialize <id> --workspace <w>')
    const ws = await workspace(p)
    const m = await sw.materializeFor(ws, id, { maxAgeMs: 0 })
    if (!m) throw new Refused(`project of workspace ${ws.reg.id} has no shared workflow "${id}" (every-project ones, and the on-reference ones project.yaml names)`)
    if (json) out('', { text: m.text, problems: m.problems, notes: m.notes, source: m.source })
    else { process.stdout.write(m.text); for (const n of [...m.notes, ...m.problems.map(x => `PROBLEM: ${x}`)]) console.error(`# ${n}`) }
    return m.problems.length ? 1 : 0
  }
  if (action === 'put') {
    const file = opt(p, 'file')
    const by = opt(p, 'by')
    if (!file || !by) throw new UsageError('agdev core workflow shared put --file <yaml|-> --by <who> [--message <m>]')
    const { readFileSync } = await import('node:fs')
    const text = file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8')
    // A fragment names its entry and exit; a shared workflow does not.
    // workflow_oriented p1: from a run, only make-workflow after the person approved the draft.
    const grant = await runGrant(p, 'Writing a shared workflow or fragment', text)
    const kind = /^entry:/m.test(text) ? 'fragment' : 'workflow'
    const id0 = /^id:\s*(\S+)/m.exec(text)?.[1] ?? '?'
    // workflow_oriented p3 ex2: the approval of a person's request takes it as theirs (a wish in its origin).
    try {
      const r = await sw.putShared({ kind, text, by, message: `${opt(p, 'message')?.trim() || `${kind === 'fragment' ? 'Fragment' : 'Shared workflow'} ${id0}`}${grant ? ` (${grant.note})` : ''}`, ...(grant?.take ? { take: grant.take } : {}) })
      out(r.message, { ...r, ...(grant ? { grant } : {}) })
      return 0
    } catch (e) { if (e instanceof RequestError) throw new Refused(e.message, e.detail); throw e }
  }
  // workflow_oriented p1: a draft checked from a file, written nowhere: the store's checks with it,
  // and who would be affected (every project that has it, a position that holds it).
  if (action === 'check') {
    const file = opt(p, 'file')
    if (!file) throw new UsageError('agdev core workflow shared check --file <draft.yaml>')
    const { readFileSync } = await import('node:fs')
    const text = readFileSync(file === '-' ? 0 : file, 'utf8')
    const kind = /^entry:/m.test(text) ? 'fragment' : 'workflow'
    const id0 = /^id:\s*(\S+)/m.exec(text)?.[1]
    if (!id0) throw new Refused('the draft names no id')
    const sv = await import('../server/sharedService.ts')
    const g = await giteaOf(p)
    try {
      const r = await sv.sharedCompare({ registryFile: registryFile(p), area: areaDir(p), ...(g ? { gitea: g } : {}) }, kind, id0, text) as unknown as Record<string, unknown>
      // workflow_oriented p3 ex2: its origin as a put checks it.
      const draft = swm.sharedFromData((await import('yaml')).parse(text), kind, `${kind === 'fragment' ? swm.FRAGMENTS_DIR : swm.SHARED_DIR}/${id0}.yaml`).def
      const oc = await (await import('../server/sharedOrigin.ts')).checkOrigin(areaDir(p), draft)
      const mk = swm.markOf(draft)
      r.origin = { entries: draft.origin, problems: oc.problems, notes: oc.notes, ...(mk ? { marked: mk } : {}) }
      const problems = [...((r.check as string[] | undefined) ?? []), ...oc.problems]
      const affected = (r.projects as { project: string; state: string; ownCopy?: string; problems?: string[] }[] | undefined) ?? []
      const positions = (r.positions as { use: { project?: string; workflow?: string; at?: string }; state: string }[] | undefined) ?? []
      out([
        `${kind} ${id0} r${r.revision} (draft ${file}): ${problems.length ? `${problems.length} problem(s)` : 'checks'} against the store; ${r.stored ? `the store has r${r.stored}` : 'new to the store'}.`,
        ...problems.map(x => `  PROBLEM: ${x}`),
        `Origin: ${draft.origin.length ? draft.origin.map(swm.originLine).join('; ') : 'not recorded'}${mk ? ` — MARKED: ${swm.MARK_WORDS[mk]}` : ''}`, ...oc.notes.map(x => `  note: ${x}`),
        ...(affected.length ? [`Who is affected (${affected.length} project(s) that would have it):`, ...affected.map(a => `  ${a.project.padEnd(16)} ${a.state}${a.ownCopy ? ` — its own ${a.ownCopy} has this id and wins over the shared one` : ''}${a.problems?.length ? `: ${a.problems.join('; ')}` : ''}`)] : kind === 'workflow' ? ['No project would have it yet (on-reference: a project refers to it in project.yaml workflows.shared; a new one is tried under its own id that way).'] : []),
        ...(kind === 'fragment' ? (positions.length ? ['Positions that hold it:', ...positions.map(x => `  ${JSON.stringify(x.use)} ${x.state}`)] : ['No position holds it yet.']) : []),
      ].join('\n'), r)
      return problems.length ? 1 : 0
    } catch (e) { if (e instanceof RequestError) throw new Refused(e.message, e.detail); throw e }
  }
  // workflow_oriented p3 ex2: a project's reference to a shared workflow, written by the service on that
  // project's published head (the path-limited commit the project view's Shared workflows card makes). From a
  // run: only a make-workflow run whose approved review round presented that workflow and named that project as
  // where it is tried (agdev core review prepare --draft … --trial <project>); the commit names the run and the review.
  if (action === 'refer' || action === 'unrefer') {
    const target = opt(p, 'workspace')
    if (!id || !target) throw new UsageError(`agdev core workflow shared ${action} <id> --workspace <project>${action === 'refer' ? ' [--with <name>=<value>]…' : ''} [--by <who>] [--dry-run]`)
    const reg = await loadRegistry(registryFile(p))
    const w = reg.workspaces.find(x => x.project === target) ?? reg.workspaces.find(x => x.id === target)
    if (!w) throw new Refused(`no workspace of project ${target} is registered here`)
    const project = w.project || w.id
    const what = `${action === 'refer' ? 'Writing' : 'Removing'} ${project}'s reference to the shared ${id}`
    const grant = p.flags.has('dry-run') ? null : await runGrant(p, what)
    if (grant) {
      const presented = grant.review.drafts.filter(d => d.id === id && d.kind !== 'fragment')
      if (!presented.length) throw new Refused(`${what} from ${grant.run}: the approved review ${grant.review.round} did not present the shared workflow ${id} (${grant.review.drafts.map(d => d.id ? `${d.path} (${d.id})` : d.path).join(', ') || 'no --draft'}). The reference follows the review that presented it.`, { code: 'shared-refer-refused' })
      if (grant.review.trial !== project) throw new Refused(`${what} from ${grant.run}: the approved review ${grant.review.round} names ${grant.review.trial ? `${grant.review.trial}` : 'no project'} as where ${id} is tried${grant.review.trial ? '' : ' (agdev core review prepare … --trial <project>)'}, not ${project}. A reference in another project is written only where the person agreed it is tried.`, { code: 'shared-refer-refused' })
    }
    const by = opt(p, 'by') ?? grant?.agent
    if (!by) throw new UsageError('--by <who> is required outside a run')
    const pairs = (p.opts.get('with') ?? []).map(x => { const i = x.indexOf('='); if (i < 1) throw new UsageError(`--with ${x}: expected <name>=<value>`); return [x.slice(0, i), x.slice(i + 1)] as const })
    const sv = await import('../server/sharedService.ts')
    const g = await giteaOf(p)
    try {
      const r = await sv.putReference({ registryFile: registryFile(p), area: areaDir(p), ...(g ? { gitea: g } : {}) }, new Workspace(w), id, {
        ...(action === 'unrefer' ? { remove: true } : { reference: pairs.length ? { with: Object.fromEntries(pairs) } : {} }),
        by, dryRun: p.flags.has('dry-run'), ...(grant ? { note: `workflow_oriented p3 ex2, by ${by} ${grant.note}` } : { note: `workflow_oriented p3 ex2, by ${by} at the CLI` }),
      })
      out(`${project}: ${r.message}`, { project, ...r, ...(grant ? { grant } : {}) })
      return (r as { ok?: boolean }).ok === false ? 1 : 0
    } catch (e) { if (e instanceof RequestError) throw new Refused(e.message, e.detail); throw e }
  }
  // general_workflow p5: what finished runs did with the common flows.
  if (action === 'usage') {
    const u = await import('../server/sharedUsage.ts')
    const g = await giteaOf(p)
    const v = await u.sharedUsage({ registryFile: registryFile(p), area: areaDir(p), ...(g ? { gitea: g } : {}) }, { since: opt(p, 'since'), project: opt(p, 'project'), fresh: true })
    const by = (m: Record<string, number>) => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')
    out([
      `Completed runs read: ${v.runs} in ${v.projectsRead} projects${v.since ? ` since ${v.since.slice(0, 10)}` : ''}${v.project ? ` (project ${v.project})` : ''}.`,
      '', 'Shared workflows (runs, by project):', ...v.workflows.map(w => `  ${w.id.padEnd(16)} r${w.revision} ${String(w.runs.length).padStart(4)}  ${by(w.byProject)}`),
      '', 'Fragments (runs, by project; how they were specialized):', ...v.fragments.map(f => `  ${f.id.padEnd(16)} r${f.revision} ${String(f.runs.length).padStart(4)}  ${by(f.byProject)}${Object.keys(f.specs).length ? `  [${by(f.specs)}]` : ''}`),
      '', 'freework: what took the placeholder\'s position:', ...(v.placeholder.length ? v.placeholder.map(x => `  ${String(x.runs.length).padStart(3)}  ${x.label}  (${x.runs.slice(0, 3).map(u => `${u.project}/${u.workflow}/${u.run}`).join(', ')}${x.runs.length > 3 ? ', …' : ''})`) : ['  no completed freework run from the shared freework']),
      '', 'Built by hand several times (≥3 runs, ≥2 projects, no fragment):', ...(v.candidates.length ? v.candidates.map(c => `  ${String(c.runs).padStart(3)} runs, ${c.projects.length} projects: ${c.sequence.join(' → ')}${c.like ? `  (${c.like})` : ''}  [${c.projects.join(', ')}]`) : ['  none']),
      '', 'Specialized the same way most of the time:', ...(v.sameSpec.length ? v.sameSpec.map(x => `  ${x.fragment}: ${x.spec} in ${x.uses} of ${x.of} uses`) : ['  none']),
      '', 'Never used (fragments and on-reference workflows without a completed run):', `  ${v.unused.map(x => `${x.kind} ${x.id}`).join(', ') || 'none'}`,
      '', `Order check refusals (attempt logs since ${v.refusalsRead.since.slice(0, 10)}, ${v.refusalsRead.logs} read):`, ...(v.refusals.length ? v.refusals.map(r => `  ${r.project}/${r.workflow}: ${r.count} (${r.runs.join(', ')})`) : ['  none']),
      ...(v.problems.length ? ['', 'Problems:', ...v.problems.map(x => `  ${x}`)] : []),
    ].join('\n'), v)
    return 0
  }
  // general_workflow p5: retiring one (the file removed, the id recorded and never reused).
  if (action === 'retire') {
    const by = opt(p, 'by')
    if (!id || !by) throw new UsageError('agdev core workflow shared retire <id> [--kind fragment] --by <who> [--why <text>] [--dry-run]')
    const sv = await import('../server/sharedService.ts')
    const g = await giteaOf(p)
    const grant = p.flags.has('dry-run') ? null : await runGrant(p, 'Retiring a shared workflow or fragment')
    const r = await sv.retireShared({ registryFile: registryFile(p), area: areaDir(p), ...(g ? { gitea: g } : {}) }, opt(p, 'kind') === 'fragment' ? 'fragment' : 'workflow', id, { by, why: `${opt(p, 'why') ?? ''}${grant ? ` (${grant.note})` : ''}`.trim() || undefined, dryRun: p.flags.has('dry-run') })
    out(r.message, r)
    return 0
  }
  // general_workflow p2: promotion, comparison and a project's own copy.
  const published = async (project: string) => {
    const reg = await loadRegistry(registryFile(p))
    const w = reg.workspaces.find(x => x.project === project) ?? reg.workspaces.find(x => x.id === project)
    if (!w) throw new Refused(`no workspace of project ${project} is registered here`)
    if (p.flags.has('checkout')) return new Workspace(w)
    const g = await giteaOf(p)
    if (!g) throw new Refused(`the published side is read from Gitea, which is not configured here (${giteaFile(p)}); --checkout reads the checkout instead`)
    const { publishedWorkspace } = await import('../server/published.ts')
    return publishedWorkspace({ registryFile: registryFile(p), area: areaDir(p), gitea: g, refresh: true } as never, w, { fresh: true })
  }
  if (action === 'promote') {
    const [project, wid] = (id ?? '').split('/')
    if (!project || !wid) throw new UsageError('agdev core workflow shared promote <project>/<id> [--scope on-reference|every-project] [--checkout] [--out <file>]')
    const { promote } = await import('../server/sharedPromote.ts')
    try {
      const r = await promote(await published(project), wid, { scope: opt(p, 'scope') })
      if (opt(p, 'out')) { const { writeFileSync } = await import('node:fs'); writeFileSync(opt(p, 'out')!, r.text); out(`Wrote ${opt(p, 'out')} (nothing put): ${r.taken.length} taken out, ${r.proposed.length} proposed.`, r) }
      else if (json) out('', r)
      else process.stdout.write(r.text)
      return 0
    } catch (e) { if (e instanceof RequestError) throw new Refused(e.message); throw e }
  }
  if (action === 'compare') {
    if (!id) throw new UsageError('agdev core workflow shared compare <id> [--file <draft>] [--refs <json>] [--checkout] [--workspace <w> | all registered]')
    const { compare } = await import('../server/sharedPromote.ts')
    const { readFileSync } = await import('node:fs')
    const reg = await loadRegistry(registryFile(p))
    const projects = [...new Set(reg.workspaces.filter(w => !opt(p, 'workspace') || w.id === opt(p, 'workspace')).map(w => w.project).filter((x): x is string => !!x))].sort()
    const wss = []
    for (const pr of projects) { try { wss.push(await published(pr)) } catch (e) { console.error(`${pr}: ${(e as Error).message}`) } }
    try {
      // general_workflow p3: a fragment draft (the file has entry:) against the copies, with
      // --own {project: <its new workflow file>}: what each project's workflow would become.
      const draftText = opt(p, 'file') ? readFileSync(opt(p, 'file')!, 'utf8') : undefined
      const r = draftText && /^entry:/m.test(draftText)
        ? await (await import('../server/sharedPromote.ts')).compareFragment(wss, draftText, Object.fromEntries(Object.entries(JSON.parse(readFileSync(opt(p, 'own') ?? (() => { throw new UsageError('a fragment draft is compared with --own <json>: {<project>: <path of its new workflow file>}') })(), 'utf8')) as Record<string, string>).map(([k, f]) => [k, readFileSync(f, 'utf8')])))
        : await compare(wss, id, { ...(draftText !== undefined ? { draft: draftText } : {}), ...(opt(p, 'refs') ? { refs: JSON.parse(readFileSync(opt(p, 'refs')!, 'utf8')) } : {}) })
      const lines = r.flatMap(c => [`== ${c.project}${c.file ? ` (${c.file})` : ''}: ${c.problem ? `cannot compare: ${c.problem}` : c.same ? 'the same' : 'differs'}`,
        ...(c.problems ?? []).map(x => `   PROBLEM: ${x}`), ...(c.diff ? c.diff.split('\n').map(l => `   ${l}`) : [])])
      out([...lines, ...r.flatMap(c => (c.notes ?? []).length && draftText && /^entry:/m.test(draftText) ? [`   ${c.project}: ${c.notes!.join('; ')}`] : [])].join('\n') || `no project has a workflow ${id}`, r)
      return r.some(c => c.problem || c.problems?.length) ? 1 : 0
    } catch (e) { if (e instanceof RequestError) throw new Refused(e.message); throw e }
  }
  if (action === 'copy') {
    const as = opt(p, 'as')
    if (!id || !as) throw new UsageError('agdev core workflow shared copy <id> --workspace <w> --as <new id> [--name <name>]')
    const { copyShared } = await import('../server/sharedPromote.ts')
    try {
      const r = await copyShared(await workspace(p), id, as, { name: opt(p, 'name') })
      out(`Wrote ${r.file}: the project's own copy of the shared ${id} (not committed).`, r)
      return 0
    } catch (e) { if (e instanceof RequestError) throw new Refused(e.message); throw e }
  }
  if (action === 'adopt') {
    const { adoptShared, placeBasicsEverywhere } = await import('../server/basics.ts')
    const o: import('../server/basics.ts').AdoptOptions & { dryRun: boolean; commit: boolean; push: boolean } = { dryRun: p.flags.has('dry-run'), commit: p.flags.has('commit'), push: p.flags.has('push'), refer: p.flags.has('refer') }
    if (opt(p, 'only')) o.only = opt(p, 'only')!.split(',').map(x => x.trim()).filter(Boolean)
    if (o.push && !o.commit) throw new UsageError('--push goes with --commit')
    if (o.refer && !o.only) throw new UsageError('--refer goes with --only <ids>: the on-reference workflows to refer to')
    if (opt(p, 'with')) { const { readFileSync } = await import('node:fs'); o.values = JSON.parse(readFileSync(opt(p, 'with')!, 'utf8')) }
    { const { readFileSync } = await import('node:fs'); try { o.defaultNode = (JSON.parse(readFileSync(join(areaDir(p), 'workers.json'), 'utf8')) as { default?: string }).default } catch { /* no workers: no default */ } }
    if (o.push || o.refer) { const g = await giteaOf(p); if (g) o.gitEnv = await g.gitEnv() }
    const results = p.flags.has('all') ? await placeBasicsEverywhere(await allWorkspaces(p, 'Adopting shared workflows in'), o, adoptShared) : await adoptShared(await workspace(p), o)
    const lines = results.map(r => `${r.workspace.padEnd(14)} ${r.workflow.padEnd(10)} ${r.status.padEnd(12)} ${r.file ?? ''}${r.file ? ' — ' : ''}${r.reason}${r.commit ? `; committed ${r.commit}${r.pushed ? ', pushed' : ''}` : ''}${r.publishError ? `; NOT PUBLISHED: ${r.publishError}` : ''}${(r.notes ?? []).map(n => `\n${' '.repeat(16)}${n}`).join('')}`)
    out([o.dryRun ? 'Dry run: nothing written.' : '', ...lines].filter(Boolean).join('\n'), results)
    return results.some(r => r.publishError) ? 1 : 0
  }
  throw new UsageError('agdev core workflow shared [list | show <id> [--kind fragment] | materialize <id> --workspace <w> | put --file <f> --by <who> | check --file <f> | refer|unrefer <id> --workspace <project> [--with k=v]… | promote <project>/<id> | compare <id> [--file <draft>] [--refs <json>] | copy <id> --workspace <w> --as <new id> | adopt [--refer --only <ids> [--with <json>]] [--dry-run] [--commit [--push]] [--only <ids>] [--workspace <id> | --all]]')
}


async function cmdWorkflow(p: Parsed): Promise<number> {
  const [sub, id] = p.positional
  if (sub === 'basics') {
    // general_workflow p1: freework is a shared workflow of the owner's catalog;
    // this only says where each project's freework comes from.
    const { placeBasics, placeBasicsEverywhere } = await import('../server/basics.ts')
    const results = p.flags.has('all') ? await placeBasicsEverywhere(await allWorkspaces(p, 'Reading the basic workflows of')) : await placeBasics(await workspace(p))
    out(results.map(r => `${r.workspace.padEnd(14)} ${r.workflow.padEnd(10)} ${r.status.padEnd(11)} ${r.file ?? ''}${r.file ? ' — ' : ''}${r.reason}`).join('\n'), results)
    return results.some(r => r.status === 'unavailable') ? 1 : 0
  }
  if (sub === 'shared') return cmdShared(p)
  // workflow_oriented p3 ex2: a project's own workflow file written on its published head through the
  // editor's draft-and-apply path (as the serves page's edit does), the file byte for byte the draft. From a
  // run: only a make-workflow run whose approved review presented exactly this text, in the run's own project.
  if (sub === 'apply') {
    const file = opt(p, 'file')
    if (!file) throw new UsageError('agdev core workflow apply --file <draft.yaml> [--workspace <project>] [--by <who>]')
    const text = readFileSync(file === '-' ? 0 : resolve(file), 'utf8')
    const grant = await runGrant(p, 'Writing a project\'s own workflow', text)
    const reg = await loadRegistry(registryFile(p))
    const target = grant?.project ?? opt(p, 'workspace')
    if (!target) throw new UsageError('--workspace <project> is required outside a run')
    if (grant && opt(p, 'workspace') && opt(p, 'workspace') !== grant.project) throw new Refused(`a make-workflow run writes a project's own workflow in its own project (${grant.project}), not in ${opt(p, 'workspace')}: a workflow of another project is made by that project's make-workflow`, { code: 'workflow-apply-refused' })
    const w = reg.workspaces.find(x => x.project === target) ?? reg.workspaces.find(x => x.id === target)
    if (!w) throw new Refused(`no workspace of project ${target} is registered here`)
    const by = opt(p, 'by') ?? grant?.agent
    if (!by) throw new UsageError('--by <who> is required outside a run')
    const parsed = (await import('../server/yamlDoc.ts')).parseWorkflow(text)
    if (!parsed.ok) throw new Refused(`the draft does not read as a workflow: ${parsed.problem.message}`)
    const wid = parsed.model.id
    const g = await giteaOf(p)
    if (!g) throw new Refused(`a project's workflow is published through Gitea, which is not configured here (${giteaFile(p)})`)
    const ctx = { registryFile: registryFile(p), area: areaDir(p), gitea: g }
    const d = await import('../server/drafts.ts')
    const store = new d.DraftStore(areaDir(p))
    const fileName = `${wid}.yaml`
    let draft: import('../shared/drafts.ts').DraftRecord
    try { draft = await d.startDraft(ctx, store, w, { file: fileName, by, another: true }) } catch (e) {
      if (!(e instanceof RequestError) || (e.detail as { code?: string } | undefined)?.code !== 'not-published') throw new Refused((e as Error).message)
      draft = await d.newWorkflowDraft(ctx, store, w, { id: wid, name: parsed.model.name || wid, by })
    }
    const saved = await d.saveDraft(store, draft.id, { revision: draft.revision, by, text })
    const note = grant ? `workflow_oriented p3 ex2, ${grant.note}` : `workflow_oriented p3 ex2, by ${by} at the CLI`
    const r = await d.applyDraft(ctx, store, w, draft.id, { revision: saved.revision, by, note })
    const src = r.apply.result
    out(r.ok ? `Applied ${draft.file} to ${w.project || w.id}${src?.definition ? `: ${src.definition.repository}@${src.definition.revision.slice(0, 10)}` : ''}${r.apply.root ? `, pin ${r.apply.root.repository}@${r.apply.root.commit.slice(0, 10)}` : ''} (draft ${draft.id}). New runs use it; a run's copy takes it by its next fetch.` : `Not applied (${r.apply.outcome}): ${r.apply.error}${r.issues?.length ? `\n${r.issues.map(i => `  ${i.message}`).join('\n')}` : ''}\nThe draft ${draft.id} is kept.`, { ...r, ...(grant ? { grant } : {}) })
    return r.ok ? 0 : 1
  }
  if (sub === 'show' || sub === 'save') return definitionCommand(p, 'workflow', sub, id)
  if (sub === 'templates') {
    const { WORKFLOW_TEMPLATES } = await import('../server/templates.ts')
    out(WORKFLOW_TEMPLATES.map(t => `${t.id.padEnd(12)} ${t.name} — ${t.description}`).join('\n'), WORKFLOW_TEMPLATES)
    return 0
  }
  if (sub !== 'new' || !id) throw new UsageError('usage: agdev core workflow new <id> [--name <name>] [--policy default|manual|custom [--steps plan,reports,final]] [--template <id>] | agdev core workflow templates | agdev core workflow basics | agdev core workflow shared …')
  const ws = await workspace(p)
  const policy = opt(p, 'policy'), stepsOpt = opt(p, 'steps')
  if (stepsOpt !== undefined && policy !== 'custom') throw new UsageError('--steps goes with --policy custom')
  let documentation: string | Documentation | undefined = policy
  if (policy === 'custom') {
    if (stepsOpt === undefined) throw new UsageError('--policy custom needs --steps (any of plan, reports, final, comma-separated; or none)')
    const chosen = stepsOpt === 'none' ? [] : stepsOpt.split(',').map(x => x.trim()).filter(Boolean)
    const bad = chosen.filter(x => !(DOC_STEPS as readonly string[]).includes(x))
    if (bad.length) throw new UsageError(`--steps takes plan, reports, final (not ${bad.join(', ')})`)
    documentation = { policy: 'custom', plan: chosen.includes('plan'), reports: chosen.includes('reports'), final: chosen.includes('final') }
  }
  try {
    const ev = process.env.WFE_ATTEMPT ? await discussionTurn(await openExec(p), areaDir(p)) : null
    const journal = ev ? await quietly(() => ev.wfs.beginDefinitionWrite(ev.turn, ws, `${id}.yaml`, { operation: 'workflow.new' })) : null
    let r: Awaited<ReturnType<typeof ws.createWorkflow>>
    try { r = await ws.createWorkflow(id, opt(p, 'name') ?? '', documentation, opt(p, 'template') ?? 'empty') } catch (e) { ev?.wfs.abort(journal); ev?.close(); throw e }
    const recorded = ev ? await quietly(() => ev.wfs.finishDefinitionWrite(journal, ws, r.file)) : null
    ev?.close()
    if (recorded) process.stderr.write(`Recorded in discussion ${ev!.turn.conv}: workflow record ${recorded.id} (created, a draft).\n`)
    const path = join(ws.root, 'devdocs', 'workflows', r.file)
    out(`Created ${path}. Fill in intent, repositories, nodes and edges (docs/contract.md).`, { ok: true, file: r.file, path })
    return 0
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message)
    throw e
  }
}


async function cmdSetup(p: Parsed): Promise<number> {
  const [dir] = p.positional
  if (!dir) throw new UsageError('setup needs the area directory')
  const installed = opt(p, 'installed-url')
  const r = await setupArea(resolve(dir), { port: port(p), ...(installed ? { installed: { url: installed } } : {}) })
  out(r.summary, r)
  return r.files.some(f => f.status === 'error') ? 1 : 0
}


async function cmdServe(p: Parsed): Promise<number> {
  const child = spawn(process.execPath, [join(PACKAGE, 'server', 'main.ts'), '--port', String(port(p)), '--registry', registryFile(p), '--area', areaDir(p)], { stdio: 'inherit' })
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => child.kill(s))
  return new Promise<number>(r => child.on('exit', c => r(c ?? 0)))
}


// Which workflow serves what (workflow_oriented p1).
async function cmdWorkflows(p: Parsed): Promise<number> {
  // workflow_oriented p3: a reading of choices (from the run records; Gitea not needed).
  if (p.positional[0] === 'choices') {
    const c = await import('../server/workflowChoices.ts')
    const v = await c.workflowChoices({ registryFile: registryFile(p), area: areaDir(p) }, { since: opt(p, 'since'), project: opt(p, 'project'), workflow: opt(p, 'workflow'), fresh: true })
    out(c.choicesText(v), v)
    return 0
  }
  const m = await import('../server/workflowChoice.ts')
  // workflow_oriented p3: another installation's correspondence, read where the directory says it is
  // (its advertised page), so that a delegation across installations is chosen from serves as a local one.
  const inst = opt(p, 'instance')
  if (inst) {
    const { Cluster } = await import('../server/cluster.ts')
    const cl = new Cluster({ area: areaDir(p), registryFile: registryFile(p), exec: await openExec(p) })
    const d = await cl.consult({ refresh: p.flags.has('refresh') })
    // The peer itself (peers.json) when the directory does not list it; `parent` names this one's parent.
    const { loadPeerConfig } = await import('../server/peerlink.ts')
    const pc = loadPeerConfig(areaDir(p))
    const peers = 'config' in pc ? pc.config.peers : []
    const known = inst === 'parent' ? peers.find(x => x.parentage === 'parent') : peers.find(x => x.instance === inst || x.label === inst)
    const id = known?.instance ?? inst
    const found = d.directory?.entries.find(x => x.instance === id || x.advertisement?.name === inst)
    const e = found ?? (known ? { instance: known.instance, state: 'peers.json' as const, endpoint: known.endpoint, advertisement: { name: known.label, view: null as string | null } } : undefined)
    const base = e?.advertisement?.view ?? e?.endpoint?.replace(/\/api\/?$/, '/')
    if (!e || !base) throw new Refused(`neither the directory (${d.source ?? 'none configured'}) nor peers.json names installation ${inst}${d.directory ? `; the directory lists ${d.directory.entries.map(x => x.instance).join(', ')}` : ''}${peers.length ? `; peers: ${peers.map(x => `${x.instance} (${x.label}, ${x.parentage})`).join(', ')}` : ''}`)
    const [project, wf] = (p.positional[0] === 'show' ? p.positional[1] ?? '' : p.positional[0] ?? '').split('/')
    const url = `${base.replace(/\/?$/, '/')}api/workflows${project ? `/${encodeURIComponent(project)}` : ''}${p.positional[0] === 'show' && wf ? `/${encodeURIComponent(wf)}` : ''}`
    const r = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch(err => { throw new Refused(`${inst} did not answer at ${url}: ${(err as Error).message}`) })
    const body = await r.json().catch(() => null) as Record<string, unknown> | null
    if (!r.ok || !body) throw new Refused(`${inst} answered ${r.status} at ${url}${body?.error ? `: ${String(body.error)}` : ''}`)
    const text = p.positional[0] === 'show' ? m.detailsText(body as never) : m.correspondenceText(body as never)
    out(`On installation ${e.advertisement?.name ?? inst} (${e.instance}, ${e.state === 'peers.json' ? 'from peers.json' : `directory entry ${e.state}`}; ${url}):\n${text}\nA delegation there names it: agdev core delegate request … with the delegate node's target instance ${e.instance} (agdev core cluster resolve <project>/<workflow> --instance ${e.instance} says whether this side may request it).`, { instance: e.instance, url, ...body })
    return 0
  }
  const g = await giteaOf(p)
  if (!g) throw new Refused(`published workflows are read from Gitea, which is not configured here (${giteaFile(p)})`)
  const ctx = { registryFile: registryFile(p), area: areaDir(p), gitea: g, refresh: p.flags.has('refresh') }
  try {
    if (p.positional[0] === 'show') {
      const [project, wf] = (p.positional[1] ?? '').split('/')
      if (!project || !wf) throw new UsageError('agdev core workflows show <project>/<workflow>')
      const d = await m.workflowDetails(ctx, project, wf)
      out(m.detailsText(d), d)
      return 0
    }
    // workflow_oriented p3 ex1: every serves text with its state (the page #/serves); --unconfirmed only those.
    if (p.positional[0] === 'serves') {
      const sp = await import('../server/servesPage.ts')
      const v = await sp.servesPage(ctx)
      const shown = p.flags.has('unconfirmed') ? v.items.filter(i => !i.confirmed) : v.items
      out([`What each workflow serves: ${v.counts.total} texts — ${v.counts.confirmed} confirmed, ${v.counts.unconfirmed} unconfirmed, ${v.counts.none} say nothing; ${v.counts.toCorrect} listed to correct. The owner's page: #/serves.`,
        ...shown.map(i => `  ${i.key.padEnd(34)} ${!i.sha256 ? 'says nothing' : i.confirmed ? `confirmed by ${i.confirmed.by} ${i.confirmed.at.slice(0, 10)}` : 'unconfirmed'}${i.toCorrect.length ? ' · to correct' : ''}${i.author ? ` · written by ${i.author.name} ${i.author.at.slice(0, 10)}` : ''}`),
        ...v.problems.map(x => `problem: ${x}`)].join('\n'), v)
      return 0
    }
    const c = await m.correspondence(ctx, p.positional[0])
    out(m.correspondenceText(c), c)
    return 0
  } catch (e) { if (e instanceof RequestError) throw new Refused(e.message, e.detail); throw e }
}


// Drafts (workflow_editor p20, docs/drafts.md): the service's code, on its storage.
async function cmdDraft(p: Parsed): Promise<number> {
  const [sub, arg] = p.positional
  const ws = await workspace(p)
  const g = await giteaOf(p)
  if (!g) throw new Refused(`drafts are published through Gitea, which is not configured here (${giteaFile(p)})`)
  const ctx = { registryFile: registryFile(p), area: areaDir(p), gitea: g }
  const d = await import('../server/drafts.ts')
  const store = new d.DraftStore(areaDir(p))
  const need = (k: string) => { const v = opt(p, k); if (!v) throw new UsageError(`--${k} is required`); return v }
  const revision = () => { const n = Number(need('revision')); if (!Number.isInteger(n)) throw new UsageError('--revision is a number'); return n }
  const id = () => { if (!arg) throw new UsageError(`draft ${sub} needs a draft id`); return arg }
  const line = (x: import('../shared/drafts.ts').DraftMeta) => `  ${x.id}  ${x.file.padEnd(24)} r${String(x.revision).padEnd(4)} ${x.state.padEnd(9)} by ${x.author}, saved ${x.updated}${x.apply ? `; last apply ${x.apply.outcome}` : ''}`
  const said = (x: import('../shared/drafts.ts').DraftRecord, what: string) => { out(`${what}\n${line(d.draftMeta(x))}`, d.draftMeta(x)); return 0 }
  try {
    if (sub === 'list') {
      const list = (await store.list({ project: ws.reg.project, file: arg })).map(d.draftMeta)
      out(list.length ? list.map(line).join('\n') : 'No open drafts.', { drafts: list })
      return 0
    }
    if (sub === 'show') {
      const r = await d.readDraft(ctx, store, ws.reg, id())
      const errors = r.issues.filter(i => i.severity === 'error')
      out([line(r.draft), `base: ${r.draft.base.source?.definition ? `${r.draft.base.source.definition.repository}@${r.draft.base.source.definition.revision.slice(0, 10)}` : r.draft.provenance.kind}`, `latest version: ${r.sourceProblem ?? (r.latest?.deleted ? 'deleted' : r.latest?.changed ? 'changed since this draft began' : 'unchanged')}`, `validation: ${r.problem ? r.problem.message : errors.length ? errors.map(i => i.message).join('; ') : 'no errors'}`, '', r.text ?? ''].join('\n'), r)
      return 0
    }
    if (sub === 'start') { if (!arg) throw new UsageError('draft start needs a workflow file'); return said(await d.startDraft(ctx, store, ws.reg, { file: arg, by: need('by'), another: p.flags.has('another') }), 'Started from the published definition.') }
    if (sub === 'save') return said(await d.saveDraft(store, id(), { revision: revision(), by: need('by'), text: readFileSync(need('file') === '-' ? 0 : resolve(need('file')), 'utf8') }), 'Saved. Runs use it once applied.')
    if (sub === 'discard') return said(await d.discardDraft(store, id(), { revision: revision(), by: need('by') }), 'Discarded.')
    if (sub === 'compare') {
      const r = await d.compareDraft(ctx, store, ws.reg, id())
      const c = r.comparison
      out(c.state === 'conflict' ? `conflict (${c.conflict.kind}): ${c.conflict.message}` : `${c.state}${r.check?.problem || r.check?.issues.length ? `; would be invalid: ${r.check.problem ?? r.check.issues.map(i => i.message).join('; ')}` : ''}`, r)
      return 0
    }
    if (sub === 'apply') {
      const r = await d.applyDraft(ctx, store, ws.reg, id(), { revision: revision(), by: need('by'), key: opt(p, 'key') })
      const src = r.apply.result
      out(r.ok ? `Applied${r.duplicate ? ' (found applied earlier)' : ''}: ${src?.definition ? `${src.definition.repository}@${src.definition.revision.slice(0, 10)}` : ''}${r.apply.root ? `, pin ${r.apply.root.repository}@${r.apply.root.commit.slice(0, 10)}` : ''}. New runs use it.` : `Not applied (${r.apply.outcome}): ${r.apply.error}${r.issues?.length ? `\n${r.issues.map(i => `  ${i.message}`).join('\n')}` : ''}\nThe draft is kept.`, r)
      return r.ok ? 0 : 1
    }
    if (sub === 'try') {
      const dr = await store.read(id())
      if (dr.project !== ws.reg.project) throw new Refused(`draft ${dr.id} is of project ${dr.project}`)
      if (dr.revision !== revision()) throw new Refused(`draft ${dr.id} is at revision ${dr.revision}, not ${opt(p, 'revision')}`)
      const x = await openExec(p)
      try {
        const r = await x.request({ workspace: ws.reg.id, workflow: dr.file, text: readFileSync(need('request') === '-' ? 0 : resolve(need('request')), 'utf8'), author: need('author'), receipt: opt(p, 'receipt') ?? `cli-${Date.now()}-${process.pid}`, via: 'cli', trial: { file: dr.file, sha256: dr.sha256, draft: { id: dr.id, revision: dr.revision, author: dr.author, text: dr.text } } })
        out(`${r.duplicate ? 'Already started' : 'Started'} ${r.ref.workflow}/${r.ref.run}, trying revision ${dr.revision} of ${dr.id} on the published code.`, r)
        return 0
      } finally { x.close() }
    }
    if (sub === 'edits' || sub === 'import') {
      const m = await import('../server/localEdits.ts')
      if (sub === 'import') { if (!arg) throw new UsageError('draft import needs a workflow file'); return said(await m.importEdit(ctx, store, ws.reg, { file: arg, sha256: need('sha256'), by: need('by') }), 'Imported; the checkout is unchanged and nothing is applied.') }
      const v = await m.localEdits(ctx, store, ws.reg)
      out(v.edits.length ? v.edits.map(e => `  ${e.file.padEnd(24)} ${e.edit.padEnd(14)} sha256 ${e.sha256}${e.draft ? `  (draft ${e.draft.id}, ${e.draft.state})` : ''}`).join('\n') : `No workflow edits only in this checkout.${v.available ? '' : ` (${v.reason})`}`, v)
      return 0
    }
    throw new UsageError('draft needs list, show, start, save, compare, try, apply, discard, edits or import')
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message)
    throw e
  }
}


// The workspace beside the published source (improve_wfrun p1).
async function cmdWorkspace(p: Parsed): Promise<number> {
  const [sub] = p.positional
  if (sub === 'relocate') return cmdWorkspaceRelocate(p)
  if (sub === 'migrate') return cmdWorkspaceMigrate(p)
  if (sub !== 'status' && sub !== 'sync') throw new UsageError('workspace needs status, sync, relocate or migrate')
  const ws = await workspace(p)
  const g = await giteaOf(p)
  if (!g) throw new Refused(`the published source is read from Gitea, which is not configured here (${giteaFile(p)})`)
  const ctx = { registryFile: registryFile(p), area: areaDir(p), gitea: g }
  const m = await import('../server/workspaceSync.ts')
  const line = (r: import('../server/workspaceSync.ts').RepoRelation) => `  ${r.path.padEnd(24)} ${r.initialized ? `${(r.branch ?? 'detached').padEnd(10)} ${r.head?.slice(0, 10) ?? '-'} → ${r.published?.slice(0, 10) ?? '-'}  ${r.relation}${r.behind ? `, ${r.behind} published commit${r.behind === 1 ? '' : 's'} missing` : ''}${r.ahead ? `, ${r.ahead} local commit${r.ahead === 1 ? '' : 's'}` : ''}${r.dirty ? `; ${r.dirty} uncommitted` : ''}` : 'not checked out'}${r.problem && r.initialized ? `  (${r.problem})` : ''}`
  try {
    if (sub === 'status') {
      const r = await m.workspaceRelation(ctx, ws, { fresh: p.flags.has('refresh') })
      out([`${ws.reg.id}: published ${r.source.repository}@${r.source.commit.slice(0, 10)} (${r.source.branch}, fetch ${r.source.fetch.state} ${r.source.fetch.at})`, line(r.root), ...r.submodules.map(line), r.summary, r.next === 'sync' ? 'Next: agdev core workspace sync' : r.next === 'resolve-by-hand' ? 'Next: reconcile it by hand (published runs are unaffected).' : ''].filter(Boolean).join('\n'), r)
      return 0
    }
    const r = await m.syncWorkspace(ctx, ws, { dryRun: p.flags.has('dry-run') })
    out([r.message, ...r.steps.map(x => `  ${x.path.padEnd(24)} ${x.state.padEnd(9)} ${x.before?.slice(0, 10) ?? '-'} → ${x.after?.slice(0, 10) ?? '-'}  ${x.detail}`), r.recovery ?? ''].filter(Boolean).join('\n'), r)
    return r.ok ? 0 : 1
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    throw e
  }
}


// Converting old-layout workspaces into envelopes (better_git_strategy p1, docs/storage.md).
async function cmdWorkspaceMigrate(p: Parsed): Promise<number> {
  const m = await import('../server/layoutMigrate.ts')
  const ctx = { registryFile: registryFile(p), area: areaDir(p), sessions: opt(p, 'sessions') }
  const ids = p.positional.slice(1)
  const all = p.flags.has('all')
  if (!ids.length && !all) throw new UsageError('migrate needs workspace ids, or --all')
  try {
    const pv = await m.migrationPreview(ctx, all ? undefined : ids)
    if (!p.flags.has('apply')) {
      const line = (x: import('../server/layoutMigrate.ts').MigrationPlan) => x.layout === 'envelope' ? `  ${x.id.padEnd(16)} already an envelope` : [
        `  ${x.id.padEnd(16)} ${x.path} (${x.layout}): ${x.runs.length} run checkouts, dialogue ${x.dialogue ? 'yes' : 'no'}, ${x.dirty} uncommitted entries kept, ${x.sessions} session folders, ${x.presentations} presentation configs`,
        x.localMoves.length ? `      to the workspace root: ${x.localMoves.join(', ')} (declare in project.yaml workspace.run-files what runs need)` : '',
        x.localKept.length ? `      stays in source/.local/: ${x.localKept.join(', ')}` : '',
        x.worktrees.length ? `      linked worktrees repaired: ${x.worktrees.join(', ')}` : '',
        x.problems.length ? `      refused: ${x.problems.join('; ')}` : ''].filter(Boolean).join('\n')
      out([`Preview (nothing was changed):`, ...pv.plans.map(line), pv.ok ? 'Repeat with --apply (services stopped) to convert.' : 'Some are refused.'].join('\n'), pv)
      return pv.ok ? 0 : 1
    }
    const done = []
    for (const x of pv.plans) {
      if (x.layout === 'envelope' && !x.problems.length) continue
      const j = await m.migrateWorkspace(ctx, x.id, { by: opt(p, 'by') })
      done.push(j)
      process.stderr.write(`${m.migrationSummary(j).join('\n')}\n`)
    }
    out(`Converted ${done.filter(j => j.finished).length} workspace${done.length === 1 ? '' : 's'}.`, { journals: done })
    return 0
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    throw e
  }
}


// Relocating workspaces and the project root (agedev_selfassembly p4, docs/placement.md).
async function cmdWorkspaceRelocate(p: Parsed): Promise<number> {
  const m = await import('../server/workspaceRelocate.ts')
  const ctx = { registryFile: registryFile(p), area: areaDir(p) }
  const ids = p.positional.slice(1)
  const all = p.flags.has('all')
  const verify = opt(p, 'verify') === 'content' ? 'content' as const : 'metadata' as const
  try {
    if (p.flags.has('resume')) {
      const j = await m.relocate(ctx, { resume: true, sessions: opt(p, 'sessions') })
      out(m.relocationSummary(j).join('\n'), j)
      return 0
    }
    if (!ids.length && !all) throw new UsageError('relocate needs workspace ids, or --all')
    const o = { workspaces: all ? undefined : ids, to: opt(p, 'to'), verify, by: opt(p, 'by'), sessions: opt(p, 'sessions') }
    if (!p.flags.has('apply')) {
      const pv = await m.relocationPreview(ctx, o)
      out([`Preview: ${pv.items.length} workspace${pv.items.length === 1 ? '' : 's'} to ${pv.to}${pv.ok ? '' : ' (refused)'}`,
        ...pv.items.map(i => `  ${i.id.padEnd(16)} ${i.from} → ${i.to}  ${i.sameDevice ? 'same volume' : 'another volume'}${i.worktrees.length ? `; worktrees stay with the source: ${i.worktrees.join(', ')}` : ''}${i.alternates.length ? `; alternates ${i.alternates.join(', ')}` : ''}${i.problems.length ? `\n      refused: ${i.problems.join('; ')}` : ''}`),
        pv.ok ? 'Nothing was changed. Repeat with --apply to copy, verify and switch; the sources stay.' : 'Nothing was changed.'].join('\n'), pv)
      return pv.ok ? 0 : 1
    }
    const j = await m.relocate(ctx, o)
    out(m.relocationSummary(j).join('\n'), j)
    return 0
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    throw e
  }
}


async function cmdPlacement(p: Parsed): Promise<number> {
  const m = await import('../server/placement.ts')
  const [sub, dir] = p.positional
  const area = areaDir(p)
  if (sub === 'set') {
    if (!dir) throw new UsageError('placement set <absolute folder>')
    try {
      const r = await m.setPlacement(area, resolve(dir), { instance: process.env.AGDEV_INSTANCE_ID })
      out(`project root: ${r.projectRoot} (${r.file}). New and obtained workspaces go there; existing ones stay until relocated (agdev core workspace relocate).`, r)
      return 0
    } catch (e) { if (e instanceof RequestError) throw new Refused(e.message); throw e }
  }
  if (sub && sub !== 'show') throw new UsageError('placement [show] | set <folder>')
  const pl = await m.loadPlacement(area)
  const problem = await m.rootProblem(pl)
  const reg = await (await import('../server/registry.ts')).loadRegistry(registryFile(p))
  const outside = reg.workspaces.filter(w => !resolve(w.path).startsWith(resolve(pl.projectRoot) + '/')).map(w => `${w.id} (${w.path})`)
  out([`project root: ${pl.projectRoot}${pl.configured ? '' : ' (not configured: the area itself)'}`, problem ? `NOT AVAILABLE: ${problem}` : 'available',
    outside.length ? `workspaces elsewhere: ${outside.join(', ')}` : 'every workspace is under it'].join('\n'), { ...pl, available: !problem, problem, outside })
  return problem ? 1 : 0
}


// Execution methods (doer p1, docs/execution-methods.md).
async function cmdMethods(p: Parsed): Promise<number> {
  const m = await import('../server/methods.ts')
  const [sub = 'list', a1] = p.positional
  const g = await giteaOf(p)
  const ctx = { registryFile: registryFile(p), area: areaDir(p), gitea: g, giteaProblem: g ? undefined : `no Gitea setting at ${giteaFile(p)}` }
  try {
    if (sub === 'check') {
      if (!a1) throw new UsageError('agdev core methods check <file> [--id <id>]')
      const r = m.checkText(await readFile(a1, 'utf8'), opt(p, 'id'))
      out(r.method ? `valid: ${r.method.id} (${r.method.title}), attempt.scope ${r.method.attempt.scope}` : `invalid:\n${r.problems!.map(x => `  - ${x}`).join('\n')}`, r)
      return r.method ? 0 : 1
    }
    if (sub === 'default') {
      if (!a1) { const d = await m.loadDefault(areaDir(p)); out(`default: ${d.default}${d.file ? '' : ' (no execution.json: the core\'s)'}${d.problem ? `\nproblem: ${d.problem}` : ''}`, d); return d.problem ? 1 : 0 }
      const r = await m.setDefault(ctx, areaDir(p), a1)
      out(`default: ${r.default} (was ${r.previous})`, r)
      return 0
    }
    const v = await m.methodsView(ctx, areaDir(p), { fresh: !!p.flags.has('fresh') || sub === 'show' })
    const entry = (e: import('../server/methods.ts').MethodEntry) => [
      `${e.ref} — ${e.title}${e.ref === v.default.value ? ' (default)' : ''}${e.executable ? '' : ' (not executable yet)'}`,
      ...(e.about ? [`  ${e.about}`] : []), ...e.sentences.map(x => `  ${x}`),
      ...(e.source ? [`  declared: ${e.source.project}:${e.source.path} @ ${e.source.commit.slice(0, 10)} (sha256 ${e.source.sha256.slice(0, 12)})`] : ['  declared: by the core (shared/method.ts); not a file']),
      ...e.problems.map(x => `  problem: ${x}`),
      `  used by: ${e.users.length ? e.users.map(u => `${u.project}/${u.workflow}${u.chosen === 'default' ? '' : ' (named)'}`).join(', ') : 'no workflow'}`,
    ]
    if (sub === 'show') {
      const e = v.methods.find(x => x.ref === a1)
      if (!e) throw new Refused(`no method ${a1} (${v.methods.map(x => x.ref).join(', ')})`)
      out(entry(e).join('\n'), e)
      return 0
    }
    if (sub !== 'list') throw new UsageError(COMMANDS.find(d => d.name === 'methods')?.help ?? 'agdev core methods [list|show <ref>]')
    out([
      `role ${v.role.name}: ${v.role.holder ?? 'not filled (only builtin exists)'}; default ${v.default.value}${v.default.problem ? ` — ${v.default.problem}` : ''}`,
      '', 'Fixed, the same under every method:', ...v.fixed.map(x => `  - ${x}`), '',
      ...v.methods.flatMap(e => [...entry(e), '']),
      ...(v.problems.length ? ['Problems:', ...v.problems.map(x => `  - ${x}`)] : ['No problems.']),
    ].join('\n'), v)
    return v.problems.length ? 1 : 0
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    throw e
  }
}


// The person's node catalog (p7/ex1): templates, examples, instantiation.
async function cmdNodes(p: Parsed): Promise<number> {
  const reg = await loadRegistry(registryFile(p)).catch(() => null)
  return nodesCommand({
    positional: p.positional, opt: k => opt(p, k), opts: k => p.opts.get(k) ?? [], flag: k => p.flags.has(k),
    area: () => areaDir(p), by: () => reg?.approver || undefined,
    workspace: () => workspace(p), workflowFile, out,
    usage: m => new UsageError(m), refused: (m, d) => new Refused(m, d),
  })
}


// Boast (p12, docs/boast.md): a project's showcase page, read-only.
async function cmdBoast(p: Parsed): Promise<number> {
  const [first, ...rest] = p.positional
  if (first === 'reference') { console.log(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'boast.md'), 'utf8')); return 0 }
  const project = first === 'status' ? rest[0] : first
  if (!project) throw new UsageError('boast needs a project id')
  const source = opt(p, 'source') ?? 'committed'
  if (source !== 'committed' && source !== 'worktree') throw new UsageError('--source is committed or worktree')
  const g = await giteaOf(p)
  const { boastState } = await import('../server/boast.ts')
  const { loadPresentConfig } = await import('../server/present.ts')
  const s = await boastState({ registryFile: registryFile(p), area: areaDir(p), gitea: g, giteaProblem: g ? undefined : `no Gitea setting at ${giteaFile(p)}`, refresh: p.flags.has('refresh') }, project, { source, workspace: opt(p, 'workspace') })
  const base = (() => { try { return loadPresentConfig(areaDir(p)).answerBase } catch { return null } })()
  const reg = await loadRegistry(registryFile(p)).catch(() => null)
  const ws = s.workspace?.id ?? reg?.workspaces.find(w => w.project === project)?.id
  const editor = base && ws ? `${base}#/ws/${encodeURIComponent(ws)}` : null
  const page = base && s.entry ? new URL(s.entry, base).href : null
  const fetch = s.provenance.fetch
  out([
    `${project}: ${s.state === 'present' ? 'boast/index.html is' : 'no boast/index.html'} ${s.source === 'committed' ? `on ${s.provenance.revision.ref ?? 'main'} at ${s.commit}` : `in workspace ${s.workspace?.id}'s working tree (HEAD ${short(s.commit)}${s.workspace?.dirty ? ', boast/ has uncommitted changes' : ''})`}`,
    ...(fetch?.state === 'stale' ? [`  fetched ${fetch.at}; Gitea could not be read now: ${fetch.error}`] : []),
    ...(page ? [`  page:           ${page}`] : []),
    ...(editor ? [`  Project Editor: ${editor}`] : base ? [] : ['  (present.json has no answerBase: no LAN address to name)']),
  ].join('\n'), { ...s, urls: { page, editor } })
  return 0
}

// The commands of this module, with their help (cli/core.ts builds the index and the dispatch from these).
export const COMMANDS: CommandDef[] = [
  { name: "workflows", run: cmdWorkflows, help: `agdev core workflows [<project>] [--json] [--refresh]
agdev core workflows show <project>/<workflow> [--json] [--refresh]
agdev core workflows [show] <project>[/<workflow>] --instance <id>|parent   (workflow_oriented p3) the same, of
  another installation, read at the page its directory entry advertises (else its peers.json endpoint)
agdev core workflows choices [--since <date>] [--project <id>] [--workflow <id>] [--json]
  (workflow_oriented p3) a reading of choices from the run records: per workflow its requests,
  hand-backs, requests redirected at once, freework runs that named another workflow and stayed,
  requests with no workflow, graphs adjusted beyond recognition, work done before its node; then the
  serves texts to correct and the requests that keep landing in freework. It changes nothing.

Which workflow serves what (workflow_oriented p1; docs/delegation.md
*Choosing a workflow*). Work for a project is asked of one of its workflows;
this says which is for what, from the projects' published heads and the
owner's shared workflows.

With a project: every workflow a request can reach, the project's own first,
then the shared ones it has, each with what it serves (serves.when, not,
needs) and whether a request to it would be delivered (ready); then the
fragments with what they serve (what can stand at freework's placeholder);
then what to do when nothing fits (freework) and when the same kind of request
keeps coming without a workflow (make-workflow). Without a project: the shared
workflows once, then per project only its own.

show: the details of one workflow as a run of it in that project would have
them: serves, intent, the nodes in graph order with their templates,
descriptions and expectations, fragment positions and what is specialized
there, parameters with this project's values, the guides its runs are given
(named), and the two ways to start it.

HTTP: GET api/workflows, api/workflows/<project>, api/workflows/<project>/<workflow>.` },
  { name: "methods", run: cmdMethods, help: `agdev core methods [list] [--fresh]
agdev core methods show <method>
agdev core methods check <file> [--id <id>]
agdev core methods default [<method>]

Execution methods (doer p1, docs/execution-methods.md): how attempts carry a run
through its nodes. builtin is the core's; others are declared by the project
that fills the role execution-methods (methods/<id>/method.yaml on its default
branch) and are written <project>/<id>. list shows the fixed part, every method
in words, which workflows use it and the installation's default; check validates
a declaration file (ag.execution-method.v1); default shows or sets
<area>/execution.json (a method that cannot be read is refused).` },
  { name: "create", run: cmdCreate, help: `agdev core create <dir> --name <name> [--id <id>] [--intent <text>] [--goal <text>]... [--devdocs directory|submodule] [--devdocs-source <path|url>] [--resume]

Creates a new project and registers it as a workspace. With a Gitea setting
(gitea.json beside the registry, --gitea or WFE_GITEA) the repositories are
created on Gitea, the initial commits are pushed (devdocs first), and the
project and its repositories are registered too; --no-gitea, or no setting,
makes a local project that is pushed nowhere.
  Writes  <dir>/ as a new workspace (docs/storage.md): <dir>/source/ is the
          new Git repository with project.yaml (ag.project.v2) and devdocs/:
          a directory of the root repository (--devdocs directory, the
          default) or a submodule (--devdocs submodule; fixed for the
          project); <dir>/.agdev/ is agdev's state. No .local/ is made: the
          whole workspace is local.
  Source  devdocs comes from a new local repository <area>/sources/<id>-devdocs.git
          (or --sources <dir>), or from --devdocs-source. A local source is
          recorded as a URL relative to <dir>/source, so the area can move as a whole.
  Commits two commits with your Git identity (user.name/user.email): the new
          devdocs source's initial commit (README.md, workflows/) and the
          project root's initial commit. Nothing is pushed. If the identity is
          missing, nothing is created.
  Refuses a <dir> that exists and is not empty; it never overwrites.
  --id    stable project id (default: <dir>'s name without "pj-")
  --resume continues a creation that stopped partway (it left
          <dir>/.agdev/create.json); finished steps are kept, nothing is deleted.
Result: the steps done or kept, the commits, the workspace id, and any
structure diagnostics. Exit 0 created; 1 refused or stopped (the message says
what exists and how to continue).` },
  { name: "placement", run: cmdPlacement, help: `agdev core placement [show]
agdev core placement set <absolute folder>

Where this area puts the workspaces it creates or obtains (the editor's New
project and Obtain, agdev core create --id, agdev core project obtain): the project root in
<area>/placement.json, else the area itself. set prepares a folder that exists
(a marker file .agdev-projects.json) and names it; an installation's agdevctl
does this from [projects] root. A configured root without its marker (an
unmounted volume) refuses creation instead of using another folder. Changing
the root does not move existing workspaces: agdev core workspace relocate does.
show exits 1 when the root is not available.` },
  { name: "register", run: cmdRegister, help: `agdev core register [<dir>] [--id <id>] [--label <text>]

Records the workspace <dir> names or is inside (default: the current
directory) in the registry, so the editor and the other commands can use it.
A workspace is a folder whose source/ is the project's Git checkout
(docs/storage.md); an old-layout checkout (the folder itself is the Git root)
is refused with the way to convert it (agdev core workspace migrate).
  Changes only the registry file; other entries are kept. Registering the same
          root again changes nothing and reports the existing id.
  --id    workspace id (default: the project id from project.yaml)
Result: registered / already-registered / refused, plus diagnostics for what
the project structure lacks (project.yaml, devdocs submodule …),
each with its fix. Exit 0 registered or already registered; 1 refused.` },
  { name: "list", run: cmdList, help: `agdev core list

Lists the registered workspaces and what is observed now: available or not
(and why), project id and name, branch and HEAD. Reads only.` },
  { name: "status", run: cmdStatus, help: `agdev core status [--workspace <id>]

Shows one workspace: project id, name, intent and goals; structure diagnostics;
every repository with Git state (branch or detached HEAD, recorded/staged
gitlink, uncommitted entries, not initialized); every workflow with its id,
validation counts and approval states; every run with its execution state and
what waits for whom; and whether the editor service is running. Reads only. The workspace is the one containing the current
directory unless --workspace is given.` },
  { name: "validate", run: cmdValidate, help: `agdev core validate [<workflow>] [--workspace <id>]

Validates one workflow (file name or id) or all of them with the same rules as
the editor (docs/contract.md, "Validation"). Reads only.
Result: each issue as severity, code and message. Exit 0 when there are no
errors (warnings allowed); 1 when a workflow has errors or cannot be read.
Validation checks structure and references; it is not an approval.` },
  { name: "approve", run: cmdApprove, help: `agdev core approve <workflow> <intent|definition> --approver <name>

Records an approval of the saved file, exactly as the editor's Approve buttons
do: the digest of the current intent (or definition), the declared approver
and the time are written into the workflow's approvals.
  Refuses a definition with validation errors, an empty intent, or a file that
          cannot be read.
  --approver is required: the name of the person who approves. The approver
          is declared, not authenticated; passing validation is not an approval.
Exit 0 recorded; 1 refused.` },
  { name: "arrange", run: cmdArrange, help: `agdev core arrange <workflow>

Auto-arrange: replaces layout.nodes with positions computed by rank, the same
algorithm as the editor's Auto-arrange button, and saves the file. Every
stored position is replaced, including cards someone placed by hand; to place
one new card only, write its layout.nodes entry (or leave it out: nodes
without a position are laid out automatically). Only layout changes;
approvals are unaffected. Refuses a file that cannot be read.` },
  { name: "add-repo", run: cmdAddRepo, help: `agdev core add-repo <path> <location> [--workspace <id>]
agdev core add-repo <path> --new [--workspace <id>]

Adds a Git submodule at <path> (for example study/evals or wedo/runtime), the
same operation as the project view's "Add submodule": git submodule add.
  <location>  an existing repository. A relative location resolves against the
          project's origin, or against the project root when it has no remote.
  --new   creates a new local repository first:
          <area>/sources/<project id>-<path with / as ->.git with a README and
          an initial commit (your Git identity), recorded as a URL relative to
          the project root.
Local file transport is enabled for this command only. The submodule is
staged in the project root, not committed.
Exit 0 added; 1 failed (what Git left behind is reported; nothing is reset).` },
  { name: "workflow", run: cmdWorkflow, help: `agdev core workflow new <id> [--name <name>] [--policy default|manual|custom [--steps plan,reports,final]] [--template <id>] [--workspace <id>]
agdev core workflow show <workflow> [--workspace <id>]
agdev core workflow save <workflow> --file <yaml|-> --base <rev> [--workspace <id>]
agdev core workflow apply --file <draft.yaml> [--workspace <project>] [--by <who>]

These operate on this workspace's checkout, for whoever deliberately works
there. Runs do not read it: the effect reaches them only when the file reaches
the project's default branch (a person's draft goes there by agdev core draft apply).

show prints the definition file as it is on disk and its revision (the
content hash the checkout view shows). save writes the checkout's file only,
never a commit, and is not a draft save — after checking that the
file is still at --base: a file someone changed since (on disk) is not overwritten; the refusal names its current revision (exit 1,
code definition-conflict), so read it again and reapply the change. The new
text must parse as a workflow (ag.workflow.v2); the file's own comments and
key order are kept where the model did not change. Validation issues are
reported, never a reason to refuse (agdev core validate); approvals are records
(agdev core approve).

agdev core workflow basics [--workspace <id> | --all]

Says where each project's freework comes from: the shared freework of the
owner's catalog (shared), or the project's own file of that id (present; it
wins over the shared one). Nothing is written (general_workflow p1).

agdev core workflow shared [list]
agdev core workflow shared show <id> [--kind fragment]
agdev core workflow shared materialize <id> --workspace <w>
agdev core workflow shared put --file <yaml|-> --by <who> [--message <m>]
agdev core workflow shared check --file <draft.yaml|->
agdev core workflow shared retire <id> [--kind fragment] --by <who> [--why <text>] [--dry-run]
agdev core workflow shared usage [--since <date>] [--project <id>]
agdev core workflow shared adopt [--dry-run] [--commit [--push]] [--only <ids>] [--workspace <id> | --all]
agdev core workflow shared adopt --refer --only <ids> [--with <json>] [--dry-run] [--commit [--push]] [--workspace <id> | --all]
agdev core workflow shared promote <project>/<id> [--scope on-reference|every-project] [--checkout] [--out <file>]
agdev core workflow shared compare <id> [--file <draft>] [--refs <json>] [--checkout] [--workspace <w>]
agdev core workflow shared compare - --file <fragment draft> --own <json> [--workspace <w>]
agdev core workflow shared copy <id> --workspace <w> --as <new id> [--name <name>]
agdev core workflow shared refer <id> --workspace <project> [--with <name>=<value>]… [--by <who>] [--dry-run]
agdev core workflow shared unrefer <id> --workspace <project> [--by <who>] [--dry-run]

Shared workflows (workflows/<id>.yaml of the owner's catalog) and fragments
(workflows/fragments/<id>.yaml), docs/shared-workflows.md. A project lists the
every-project ones and the on-reference ones its project.yaml names
(workflows.shared), as shared:<id>, read-only; a run of one is given the
definition materialize prints (templates and fragments expanded, the
project's repositories and execution). put writes a new revision (one more
than the stored one) as one catalog commit. adopt removes a project's own
file that has a shared workflow's id, moving an execution it set on purpose
to project.yaml workflows.shared; --commit commits only those paths.
With --refer (general_workflow p2) it also adds the project.yaml reference to
an on-reference workflow of --only (with: values from --with, a JSON file
{project: {id: {param: value}}}; execution and repositories the project would
not get otherwise) and removes the file in the same commit, on the published
head (the checkout fast-forwarded first; unpublished edits of the file refuse).
promote prints a project's published workflow as a shared file (the project's
settings taken out, node templates and fragments proposed); edit it, then put.
compare diffs every project's own workflow of an id against the shared one
(or --file, a draft) materialized for it (--refs: {project: {with, execution,
repositories}} to try references); with a fragment draft and --own
({project: <path of the workflow file it would have>}) it diffs each
project's workflow as it is against that file expanded with the draft
(general_workflow p3). copy writes a project's own copy of a
shared workflow under another id.

Origin (workflow_oriented p3 ex2): a shared workflow records what it stands on, origin: a list of
{kind: wish, by, said: <conversation>#<message> | <project>/<workflow>/<run> | their words, quote?},
{kind: braindump, braindump, passage, note?}, {kind: runs, sequence?, runs?, projects?},
{kind: agent, by, run?} and {kind: external, …}. A person's own words are a full origin. Only one with
no wish, braindump or external is marked (from runs / an agent's proposal, not yet taken by a person).
put refuses a braindump passage that is not in its braindump and a quote not in what it names; the
approval of a make-workflow run a person asked for adds their wish. refer/unrefer write a project's
reference on its published head; from a run, only make-workflow's after the approved review that
presented that workflow (--draft) and named that project (--trial). agdev core workflow apply writes a
project's own workflow file the same way (from a run: the approved draft, byte for byte).

Creates devdocs/workflows/<id>.yaml from a template (--template, default
"empty": schema, id, name, empty intent, no nodes; documentation policy
--policy, default the template's), in this checkout (the project view's "Create
workflow" starts a draft instead). --policy custom takes --steps: the generated documents to keep, any of
plan, reports, final, comma-separated ("none" for none).
\`agdev core workflow templates\` lists the templates. Under the default
policy a run plans, reports each node and reports the whole (docs/contract.md,
"Documentation policy"); manual leaves documents to explicit instructions.
Refuses an id already used by another workflow file. Writing the file by hand
is equally valid; see docs/contract.md.` },
  { name: "serve", run: cmdServe, help: `agdev core serve [--port <port>]

Starts the workflow editor service for this registry in the foreground: its HTTP
API on http://127.0.0.1:<port>/api/ (default 8095, or WFE_PORT). Stop it with
Ctrl-C. The service has no page of its own (purify_agdev p2): an installation's
web origin serves the editor page at /wfe/ from the project filling the
editor-page role (agdevgui), and that project's dev server (npm run dev in its
editor/, WFE_ORIGIN=http://127.0.0.1:<port>) shows it against this service.
Everything the page does, the CLI does too.` },
  { name: "setup", run: cmdSetup, help: `agdev core setup <area> [--port <port>]

Creates or refreshes an authoring area: <area>/AGENTS.md (from the tracked
template), START.md, <area>/wfe (a launcher that pins this area's registry and
port), an empty registry if none exists, and sources/. It never creates or
changes a project or a run, keeps an existing registry, the projects and
everything else in the area, and keeps a generated file whose first-line stamp
was removed. Prints the directory, the tool, the service command, the URL, a
first authoring prompt and the prompt for executing a workflow.

--installed-url <url> (workflow_editor p13): the operating area's authoring
entry instead, written by the release script: <area>/authoring/AGENTS.md and
CLAUDE.md, using <area>/bin/agdev core, the installed docs and the published editor
URL. It sits beside the workspaces, never above them, so executing agents'
harnesses do not load it.` },
  { name: "nodes", run: cmdNodes, help: NODES_HELP },
  { name: "workspace", run: cmdWorkspace, help: `agdev core workspace status [--workspace <id>] [--refresh]
agdev core workspace sync [--workspace <id>] [--dry-run]
agdev core workspace relocate <id>...|--all [--to <folder>] [--apply] [--verify content] [--by <name>]
agdev core workspace relocate --resume
agdev core workspace migrate <id>...|--all [--apply] [--by <name>] [--sessions <folder>]

How this workspace relates to the project's published source (its default
branch on Gitea), and bringing it forward (improve_wfrun p1). Runs never need
it: ordinary execution reads the published source whatever the workspace is.

status   the root and every submodule the published revision pins: head,
         branch, published commit, relation (same, behind, ahead, diverged,
         unknown) with counts, uncommitted changes counted apart, and what
         can be done next. --refresh fetches the published side now.
sync     fast-forwards the root (on the published branch, clean, only
         behind) and each submodule whose pin moved (clean, at its old pin;
         a branch is fast-forwarded, a detached checkout moved to the pin).
         Anything else is refused with the reason and nothing is changed;
         nothing is stashed, reset, merged or rebased. Each repository's step
         is reported; after a partial update, fix the named repository and
         run sync again. --dry-run says what would move.
relocate moves workspaces to another folder, by default the project root
         (agdev core placement): a verified copy, then the registry and the area's
         live references (presentation instances, model session folders)
         switch to the copy. Without --apply
         it only previews: destinations, same or another volume, collisions,
         open work, worktrees and alternates. The source is never changed or
         removed; it stays as the retained copy. One volume clones files where
         the filesystem can; another volume gets a real copy. --verify content
         also compares every file's bytes (default: type, mode, link, size,
         time), and Git must read refs, status and submodules the same in both.
         A missing destination folder (an unmounted volume) is refused, never
         created. Progress is journaled in <area>/.local/migrations/relocations/;
         an interrupted relocation continues with --resume. Runs live inside
         their workspace and move with it; run records are not rewritten.
migrate  converts old-layout workspaces (the folder itself was the Git
         checkout, agdev state in .local/wfe/) into envelopes: the checkout
         moves to source/, runs to .agdev/runs/<wf>/<run>/source/, the
         dialogue archive to .agdev/, top-level files of .local/ to
         the workspace root; project-owned folders stay in source/.local/.
         Everything is renamed in place: nothing is copied or deleted, and
         uncommitted work, refs and submodules stay. Linked worktrees,
         absolute submodule settings, model session folders (the old name
         links to the new) and presentation configs are repaired. Without
         --apply it only previews. Stop the services first; open attempts or
         queued jobs refuse. Journal: <area>/.local/migrations/layout/<id>.json;
         the same command continues an interrupted conversion.` },
  { name: "draft", run: cmdDraft, help: `agdev core draft list [<file>] [--workspace <id>]
agdev core draft show <id> [--workspace <id>]
agdev core draft start <file> --by <name> [--another] [--workspace <id>]
agdev core draft save <id> --file <yaml|-> --revision <n> --by <name> [--workspace <id>]
agdev core draft compare <id> [--workspace <id>]
agdev core draft try <id> --revision <n> --request <file|-> --author <person> [--receipt <id>] [--workspace <id>]
agdev core draft apply <id> --revision <n> --by <name> [--key <id>] [--workspace <id>]
agdev core draft discard <id> --revision <n> --by <name> [--workspace <id>]
agdev core draft edits [--workspace <id>]
agdev core draft import <file> --sha256 <hash> --by <name> [--workspace <id>]

Drafts of a project's workflow definitions, as the editor makes them
(docs/drafts.md). They live in the service's storage, not in a checkout, and
need no Git operation. Saving changes nothing a run reads.

start    a draft of the published definition, fetched now; refused when one
         exists unless --another
save     names the revision it was made from; another's newer save refuses it
compare  what applying would do now, publishing nothing
try      a trial of that exact saved revision, on the published code; project
         code that is not published is not part of it
apply    publishes the revision: merges with upstream changes, validates, commits
         only the definition (and a submodule's pin) and reads it back through
         the resolver ordinary runs use. Exit 0 applied; 1 conflict, invalid,
         failed or uncertain, with the draft intact. Applying again is safe.
edits    workflow edits only this checkout holds; a checkout merely behind has none
import   makes one of them a draft, with its real base; the checkout is unchanged` },
  { name: "boast", run: cmdBoast, help: `agdev core boast [status] <project> [--source worktree] [--workspace <id>] [--refresh]
agdev core boast reference

boast/index.html is the page displayed in the Project Editor's Boast area.
It can freely introduce the project's capabilities and outputs using HTML,
CSS and JavaScript. Related files can live in the same directory.

status     whether the page is published on the project's main (or, with
           --source worktree, in a workspace's working tree), the commit,
           and the addresses where the Project Editor and the page open
reference  the optional technical reference (docs/boast.md): paths,
           publication sources, media, browser capabilities, messages` },
]
