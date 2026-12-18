// The built-in CLI's shared pieces (agdev_core_redesign p7): argument parsing, the area, registry and workspace a
// command acts on, output, errors and the execution store a command opens. Domain modules import these; none
// imports the dispatcher (cli/core.ts).
import { dirname,join,resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Diagnostic,RepositoryStatus,WorkflowSummary } from '../shared/api.ts'
import { type Issue } from '../shared/model.ts'
import { type AgdevContext } from '../server/agdev.ts'
import { Gitea,GiteaError,loadGiteaSetting } from '../server/gitea.ts'
import { existsSync,readFileSync } from 'node:fs'
import { ExecStore } from '../server/exec.ts'
import { loadRegistry,observe,workspaceAt,type Registration } from '../server/registry.ts'
import { RequestError,Workspace } from '../server/workspace.ts'
import { useSlugArea } from '../server/version.ts'
import { assertWorkspaceAllowed,loadBoundary } from '../server/boundary.ts'
import { discussionTurn,quietly } from './evidence.ts'
import { validAssignment, validRunProfileName } from '../shared/run.ts'


export const here = dirname(fileURLToPath(import.meta.url))

// The editor package (agdev/core, or an installed release of it).
export const PACKAGE = resolve(here, '..')

export const CONTRACT = join(PACKAGE, 'docs', 'contract.md')

export const RUN_CONTRACT = join(PACKAGE, 'docs', 'runs.md')

export class UsageError extends Error {}

export class Refused extends Error { detail?: unknown; constructor(m: string, detail?: unknown) { super(m); this.detail = detail } }


// ---- arguments ---------------------------------------------------------------

export interface Parsed { positional: string[]; opts: Map<string, string[]>; flags: Set<string> }

export const FLAGS = new Set(['here', 'reconcile', 'as-guided', 'unconfirmed', 'yaml', 'no-expect', 'example', 'no-example', 'preview', 'json', 'help', 'resume', 'h', 'new', 'history', 'no-gitea', 'reuse', 'lost', 'uncertain', 'found', 'complete', 'not-posted', 'refreeze', 'ok', 'about-plan', 'all', 'dry-run', 'commit', 'push', 'status', 'rebuild', 'allow-live-executor', 'terminal', 'missing', 'retire', 'upstream', 'published', 'regex', 'ignore-case', 'refresh', 'quick', 'verify-all', 'rendered', 'delivered', 'undelivered', 'partial', 'person', 'integration', 'conclude', 'close', 'no-title', 'if-untitled', 'queue', 'yes', 'no-default', 'none', 'no-change', 'synthetic', 'apply', 'replace', 'current', 'reopen', 'check-bytes', 'editing', 'another', 'remove', 'force', 'replace-link', 'interrupt-after-push', 'register', 'no-switch', 'skip', 'entry-only', 'reuse-archived', 'no-knowledge', 'take', 'runs', 'refer', 'checkout', 'detail', 'fresh', 'no-text', 'no-tags', 'no-signatures', 'whole', 'below', 'local', 'now', 'off', 'merge', 'ff-only', 'give', 'ignore-load', 'open', 'shared', 'combined', 'durable', 'gpu', 'display', 'self-test', 'native', 'amend'])  // durable … self-test: agdev core process (fixes/stall p5); native: present register (p7); amend: run assign (ch-0012 p1)
 // p7: present stop --all, run adjust --dry-run
export function parse(argv: string[]): Parsed {
  const p: Parsed = { positional: [], opts: new Map(), flags: new Set() }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') { p.positional.push(...argv.slice(i + 1)); break }
    if (a.startsWith('--') || a === '-h' || a === '-w') {
      const [k, inline] = a === '-h' ? ['help'] : a === '-w' ? ['workspace'] : a.slice(2).split(/=(.*)/s, 2)
      // general_workflow p3: --<flag>=<value> is a value (run adjust --replace=<yaml> beside conversation's --replace flag).
      if (FLAGS.has(k) && inline === undefined) { p.flags.add(k); continue }
      const v = inline ?? argv[++i]
      if (v === undefined) throw new UsageError(`--${k} needs a value`)
      p.opts.set(k, [...(p.opts.get(k) ?? []), v])
    } else p.positional.push(a)
  }
  return p
}

export const opt = (p: Parsed, k: string) => p.opts.get(k)?.at(-1)


// ---- context -----------------------------------------------------------------

export const devdocsMode = (p: Parsed) => {
  const m = opt(p, 'devdocs') ?? 'directory'
  if (m !== 'directory' && m !== 'submodule') throw new UsageError('--devdocs is directory or submodule')
  return m
}

// The registry is always chosen explicitly (an area's launcher sets
// WFE_REGISTRY): a default relative to the code would open a different, empty
// catalog whenever the code moves.
export const registryFile = (p: Parsed) => {
  const file = opt(p, 'registry') ?? process.env.WFE_REGISTRY
  if (!file) throw new UsageError('no registry chosen: pass --registry <file> or set WFE_REGISTRY (an area\'s wfe launcher sets it)')
  useSlugArea(resolve(opt(p, 'area') ?? process.env.WFE_AREA ?? dirname(resolve(file))))
  return resolve(file)
}

export const areaDir = (p: Parsed) => resolve(opt(p, 'area') ?? process.env.WFE_AREA ?? dirname(registryFile(p)))

export const giteaFile = (p: Parsed) => resolve(opt(p, 'gitea') ?? process.env.WFE_GITEA ?? join(dirname(registryFile(p)), 'gitea.json'))

// The Gitea of this registry: its setting beside the registry (or --gitea /
// WFE_GITEA). Absent means local-only operation.
export async function giteaOf(p: Parsed): Promise<Gitea | undefined> {
  const file = giteaFile(p)
  if (!existsSync(file)) return undefined
  let g: Gitea
  try { g = new Gitea(await loadGiteaSetting(file)) } catch (e) { throw new Refused((e as Error).message) }
  g.remoteTokens = (await import('../server/remotes.ts')).remoteTokens(areaDir(p), registryFile(p)) // shared_remote p1
  return g
}

export async function agdevCtx(p: Parsed): Promise<AgdevContext> {
  const gitea = await giteaOf(p)
  // The execution host's state from this area's store, as the service reads
  // it, so `agdev core dashboard` and the browser say the same; no store, no executor.
  const store = join(areaDir(p), '.local', 'exec', 'exec.sqlite')
  const executor = existsSync(store) ? async () => { const x = new ExecStore({ registryFile: registryFile(p), area: areaDir(p) }); try { return x.executorState() } finally { x.close() } } : undefined
  return { registryFile: registryFile(p), area: areaDir(p), gitea, giteaProblem: gitea ? undefined : `no Gitea setting at ${giteaFile(p)}`, executor }
}

export const ownerName = (text: string | undefined, what: string) => {
  const m = /^([^/\s]+)\/([^/\s]+)$/.exec(text ?? '')
  if (!m) throw new UsageError(`${what} must be <owner>/<name>`)
  return { owner: m[1], name: m[2].replace(/\.git$/, '') }
}

export const port = (p: Parsed) => Number(opt(p, 'port') ?? process.env.WFE_PORT ?? 8095)


export async function workspace(p: Parsed): Promise<Workspace> { return workspaceNamed(p, opt(p, 'workspace')) }

export async function workspaceNamed(p: Parsed, id: string | undefined): Promise<Workspace> {
  const reg = await loadRegistry(registryFile(p))
  let w: Registration | undefined
  if (id) {
    w = reg.workspaces.find(x => x.id === id)
    if (!w) throw new Refused(`workspace "${id}" is not registered in ${registryFile(p)} (see: agdev core list)`)
  } else {
    w = await workspaceAt(reg, process.cwd())
    if (!w) throw new Refused(`the current directory is not inside a registered workspace; pass --workspace <id> (see: agdev core list), or register it (agdev core register)`)
  }
  await assertWorkspaceAllowed(await loadBoundary(registryFile(p), areaDir(p)), w, 'Opening')
  const o = await observe(w)
  if (!o.available) throw new Refused(`workspace "${w.id}" is registered but not available: ${o.reason}`)
  const ws = new Workspace(w)
  // Delegate targets in the other registered projects (p10).
  ws.peers = async () => { const g = await giteaOf(p); return (await import('../server/peers.ts')).registryPeers(registryFile(p), areaDir(p), w!.project, g ? { registryFile: registryFile(p), area: areaDir(p), gitea: g } : undefined) }
  return ws
}


export async function workflowFile(ws: Workspace, name: string): Promise<string> {
  const { list } = await ws.workflowSummaries()
  const hit = list.find(s => s.file === name) ?? list.find(s => s.file === `${name}.yaml` || s.file === `${name}.yml`) ?? list.find(s => s.id === name)
  if (!hit) throw new Refused(`no workflow "${name}" in ${ws.root}/devdocs/workflows (by file name or id); see: agdev core status`)
  return hit.file
}


export async function serviceState(p: Parsed): Promise<{ url: string; running: boolean; sameRegistry?: boolean; registry?: string }> {
  const url = `http://127.0.0.1:${port(p)}`
  try {
    const r = await fetch(`${url}/api/workspaces`, { signal: AbortSignal.timeout(800) })
    const body = await r.json() as { registry?: { path?: string } }
    return { url, running: true, sameRegistry: body.registry?.path === registryFile(p), registry: body.registry?.path }
  } catch { return { url, running: false } }
}


// ---- output ------------------------------------------------------------------

export let json = false

export const out = (human: string, data: unknown) => { console.log(json ? JSON.stringify(data, null, 2) : human) }

export const short = (h?: string | null) => (h ? h.slice(0, 7) : '—')

export const diag = (d: Diagnostic) => `  ${d.severity === 'error' ? 'error  ' : 'warning'} ${d.message}${d.fix ? `\n           fix: ${d.fix}` : ''}`

export const issueLine = (i: Issue) => `  ${i.severity === 'error' ? 'error  ' : 'warning'} ${i.code.padEnd(26)} ${i.message}`

export function repoLine(r: RepositoryStatus) {
  const parts = [r.path.padEnd(22), r.category.padEnd(8)]
  if (r.kind === 'directory') return `  ${[...parts, r.path === 'devdocs' ? 'folder of the project root' : 'local area (folder of the project root)', ...(r.path !== 'devdocs' && !r.initialized && !r.error ? ['folder missing'] : []), ...(r.dirty ? [`${r.dirty} uncommitted`] : []), ...(r.error ? [`error: ${r.error}`] : [])].join('  ')}`
  if (!r.initialized) parts.push('not initialized')
  else parts.push(`${r.branch ?? 'detached'} @ ${short(r.head)}`)
  if (r.kind === 'submodule' && r.recorded) parts.push(`recorded ${short(r.recorded)}${r.staged ? `, staged ${short(r.staged)}` : ''}${r.matchesRecorded === false ? ' (HEAD differs)' : ''}`)
  if (r.dirty) parts.push(`${r.dirty} uncommitted`)
  if (r.publication?.ahead) parts.push(`${r.publication.ahead} unpublished`)
  if (r.error) parts.push(`error: ${r.error}`)
  return `  ${parts.join('  ')}`
}

export function workflowLine(w: WorkflowSummary) {
  if (w.problem) return `  ${w.file.padEnd(24)} cannot be read: ${w.problem.kind}: ${w.problem.message}`
  const ap = w.approvals ? `intent ${w.approvals.intent}, definition ${w.approvals.definition}` : ''
  return `  ${w.file.padEnd(24)} id ${w.id}  "${w.name}"  ${w.errors} error${w.errors === 1 ? '' : 's'}, ${w.warnings} warning${w.warnings === 1 ? '' : 's'}  ${ap}`
}


// Reading and writing a definition as the editor does (project_migration p8):
// the file's text and revision, and a save checked against the revision the
// writer read, so an agent's edit never replaces an edit it did not see.
export async function definitionCommand(p: Parsed, kind: 'workflow' | 'project', sub: 'show' | 'save', name?: string): Promise<number> {
  const ws = await workspace(p)
  const { parseProject, parseWorkflow } = await import('../server/yamlDoc.ts')
  const { textHash } = await import('../server/files.ts')
  let file = 'project.yaml', text: string | null
  if (kind === 'workflow') {
    if (!name) throw new UsageError(`workflow ${sub} needs <workflow>`)
    file = await workflowFile(ws, name)
    text = (await ws.readWorkflowFile(file)).text
  } else text = (await ws.readProject()).text
  if (sub === 'show') {
    if (text === null) throw new Refused(`${file} does not exist in ${ws.reg.id}`)
    const rev = textHash(text)
    out(`# ${ws.reg.id} ${kind === 'workflow' ? `devdocs/workflows/${file}` : file} — revision ${rev}\n${text}`, { ok: true, workspace: ws.reg.id, file, rev, text })
    return 0
  }
  const source = opt(p, 'file'), base = opt(p, 'base')
  if (!source) throw new UsageError(`${kind} save needs --file <yaml|->: the whole new definition`)
  if (!base) throw new UsageError(`${kind} save needs --base <rev>: the revision you read (agdev core ${kind} show)`)
  const next = readFileSync(source === '-' ? 0 : resolve(source), 'utf8')
  try {
    if (kind === 'workflow') {
      const parsed = parseWorkflow(next)
      if (!parsed.ok) throw new Refused(`the new definition does not parse: ${parsed.problem.message}`, parsed.problem)
      // A save from a discussion turn is recorded there (argue p4 ex3):
      // journaled with the bytes it replaces, recorded once it succeeded.
      const ev = process.env.WFE_ATTEMPT ? await discussionTurn(await openExec(p), areaDir(p)) : null
      const journal = ev ? await quietly(() => ev.wfs.beginDefinitionWrite(ev.turn, ws, file, { operation: 'workflow.save', model: parsed.model })) : null
      let saved: Awaited<ReturnType<typeof ws.saveWorkflow>>
      try { saved = await ws.saveWorkflow(file, parsed.model, base) } catch (e) { ev?.wfs.abort(journal); ev?.close(); throw e }
      const recorded = ev ? await quietly(() => ev.wfs.finishDefinitionWrite(journal, ws, file)) : null
      ev?.close()
      if (recorded) process.stderr.write(`Recorded in discussion ${ev!.turn.conv}: workflow record ${recorded.id} (${recorded.relation}).\n`)
      const issues = validateWorkflowIssues(await ws.workflowResponse(file))
      out([`${saved.rev === base ? 'Unchanged' : 'Saved'}: devdocs/workflows/${file} (revision ${saved.rev}); not committed.`, ...issues.map(issueLine)].join('\n'), { ok: true, workspace: ws.reg.id, file, rev: saved.rev, changed: saved.rev !== base, issues })
    } else {
      const parsed = parseProject(next)
      if (!parsed.ok) throw new Refused(`the new project.yaml does not parse: ${parsed.problem.message}`, parsed.problem)
      const saved = await ws.saveProject(parsed.model, base)
      out(`${saved.rev === base ? 'Unchanged' : 'Saved'}: project.yaml (revision ${saved.rev}); not committed.`, { ok: true, workspace: ws.reg.id, file, rev: saved.rev, changed: saved.rev !== base })
    }
    return 0
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    throw e
  }
}

export const validateWorkflowIssues = (r: { issues?: Issue[] }): Issue[] => r.issues ?? []


// Every registered workspace that is available here, for --all (the others reported).
export async function allWorkspaces(p: Parsed, what: string): Promise<Workspace[]> {
  const reg = await loadRegistry(registryFile(p))
  const boundary = await loadBoundary(registryFile(p), areaDir(p))
  const list: Workspace[] = []
  for (const w of reg.workspaces) {
    const why = await assertWorkspaceAllowed(boundary, w, what).then(() => observe(w)).then(x => (x.available ? null : `not available: ${x.reason}`), (e: Error) => e.message)
    if (why) console.error(`${w.id}: skipped (${why})`)
    else list.push(new Workspace(w))
  }
  return list
}


// workflow_oriented p1: a write to the shared store from an executing attempt is accepted only
// from a run of make-workflow whose human review is approved (server/sharedGuard.ts).
export async function runGrant(p: Parsed, what: string, text?: string): Promise<import('../server/sharedGuard.ts').RunGrant | null> {
  const attempt = process.env.WFE_ATTEMPT
  if (!attempt) return null
  const { runWriteGrant } = await import('../server/sharedGuard.ts')
  try { return await runWriteGrant(await openExec(p), attempt, what, text) } catch (e) { if (e instanceof RequestError) throw new Refused(e.message, e.detail); throw e }
}


export let execStore: ExecStore | undefined

export async function openExec(p: Parsed): Promise<ExecStore> {
  execStore ??= new ExecStore({ registryFile: registryFile(p), area: areaDir(p), gitea: await giteaOf(p) })
  return execStore
}


// The teamwork archive (cluster_teamwork p3, docs/teamwork-archive.md):
// published history of work with other installations.
export async function openTeamwork(p: Parsed, x: import('../server/exec.ts').ExecStore) {
  const { PeerStore, loadPeerConfig } = await import('../server/peerlink.ts')
  const c = loadPeerConfig(areaDir(p))
  if (!('config' in c)) return null
  const { TeamworkArchive } = await import('../server/teamworkArchive.ts')
  const s = new PeerStore({ area: areaDir(p), registryFile: registryFile(p), exec: x })
  return { ta: new TeamworkArchive({ area: areaDir(p), exec: x, peers: s, self: c.config.self }), close: () => s.close() }
}


// The run of an executing attempt: its project and the agent it records as.
export async function readRunRecord(x: ExecStore, row: { workspace: string; workflow: string; run: string }): Promise<{ project: string; agent: string } | null> {
  try {
    const ws = await x.workspace(row.workspace)
    const rec = (await (await import('../server/runs.ts')).readRun(ws, { workflow: row.workflow, run: row.run })).record
    return rec ? { project: rec.project, agent: rec.executor.name } : null
  } catch { return null }
}

export function entrustRef(text: string): import('../shared/run.ts').EntrustRef {
  if (text.startsWith('file:')) return { kind: 'file', path: text.slice(5) }
  if (text.startsWith('note:')) return { kind: 'note', text: text.slice(5) }
  const m = /^(?:([a-z0-9][a-z0-9_.-]*)\/)?([a-z0-9][a-z0-9_.-]*)\/(run-[a-z0-9][a-z0-9_.-]*)$/.exec(text)
  if (m) return { kind: 'run', workflow: m[2], run: m[3], ...(m[1] ? { project: m[1] } : {}) }
  throw new UsageError(`--entrusted-by "${text}" must be [<project>/]<workflow>/<run>, file:<path> or note:<text>`)
}


export async function agdevRun(f: () => Promise<{ ok: boolean; message: string } & Record<string, unknown>>): Promise<number> {
  try {
    const r = await f()
    const steps = (r.steps as { name: string; status: string; detail: string }[] | undefined) ?? []
    out([r.message, ...steps.map(s => `  ${s.status.padEnd(6)} ${s.name}: ${s.detail}`)].join('\n'), r)
    return r.ok ? 0 : 1
  } catch (e) {
    if (e instanceof RequestError || e instanceof GiteaError) throw new Refused(e.message)
    throw e
  }
}


// A push that could overwrite others' work (p9: preparation pushes).
export function forcePush(args: string[]): string | undefined {
  const i = args.indexOf('push')
  if (i < 0) return undefined
  return args.slice(i + 1).find(a => a === '--force' || a === '-f' || a === '--mirror' || /^-[a-zA-Z]*f/.test(a) && !a.startsWith('--') || a.startsWith('+'))
}


// ultracheap_task p1 (docs/assignments.md): --task <id> with --profile <p> (the task's default) and/or
// --profile-for <project>=<p> (repeatable). Neither profile option without --task, and --task without one, is refused.
export function assignmentOpts(p: Parsed, by: string): import('../shared/run.ts').RunAssignment | undefined {
  const task = opt(p, 'task'), def = opt(p, 'profile'), per = p.opts.get('profile-for') ?? []
  if (!task && !def && !per.length) return undefined
  if (!task) throw new UsageError('--profile and --profile-for belong to a task: name it with --task <id>')
  const projects: Record<string, string> = {}
  for (const x of per) { const m = /^([^=]+)=(.+)$/.exec(x); if (!m) throw new UsageError(`--profile-for ${x}: expected <project>=<profile>`); projects[m[1]!.trim()] = m[2]!.trim() }
  try { return validAssignment({ task, profiles: { ...(def ? { default: def } : {}), ...(Object.keys(projects).length ? { projects } : {}) }, by, at: new Date().toISOString() }) } catch (e) { throw new UsageError((e as Error).message) }
}


// agdev_core_redesign p12: --run-profile <name>, this one run's own execution profile. Given more than once, or
// empty, or not a profile name, it is refused; absent, the defaults apply.
export function runProfileOf(values: string[] | undefined): string | undefined {
  if (!values?.length) return undefined
  if (values.length > 1) throw new UsageError('--run-profile is given once: the profile of the run being created')
  try { return validRunProfileName(values[0]) } catch (e) { throw new UsageError(`--run-profile: ${(e as Error).message}`) }
}

export function describeAssignment(a: import('../shared/run.ts').RunAssignment): string {
  return [...(a.profiles.default ? [`default ${a.profiles.default}`] : []), ...Object.entries(a.profiles.projects ?? {}).map(([k, v]) => `${k} ${v}`)].join(', ')
}

export function setJson(v: boolean): void { json = v }
// The execution store a command opened (openExec): closed and forgotten when the command ends.
export function closeExec(): void { execStore?.close(); execStore = undefined }
export function forgetExec(): void { execStore = undefined }
export interface CommandDef { name: string; run: (p: Parsed) => Promise<number>; help?: string }
