// Basic workflows (p8/ex2; general_workflow p1). `freework` — talk, then
// workflow__talk, then the work agreed there — is a shared workflow of the owner's
// catalog (docs/shared-workflows.md); this module keeps what goes with it:
//
// - resolveSettings: the repositories and execution a project's basic workflow
//   gets when its project.yaml reference does not say them: every path the
//   project's other valid workflows bind, editable (p11); the agent and profile
//   they all agree on; a project with no valid workflow binds its root, every
//   submodule and local area editable. No guides (project.yaml guides, p13).
// - freeworkWorkflow: the core's built-in freework, the seed of an area without a
//   catalog and the creation template "Free work" (a project's own copy under another id).
// - placeBasics: where a project's freework comes from (nothing is written any more);
//   adoptShared: removes a project's own copy of a shared workflow (agdev core workflow shared adopt).
import { join, relative } from 'node:path'
import { stat } from 'node:fs/promises'
import { ACCESS_LEVELS, emptyWorkflow, normalizeRepoPath, type RepositoryBinding, type Workflow } from '../shared/model.ts'
import { validateWorkflow } from '../shared/validate.ts'
import { git } from './git.ts'
import type { Workspace } from './workspace.ts'
import { WORKFLOW_TALK, workflowTalkNode } from '../shared/workflowTalk.ts'

export const FREEWORK = 'freework'

export interface BasicSettings {
  repositories: Record<string, RepositoryBinding>
  execution: Workflow['execution']
  // How each part was resolved, for the dry run and the report.
  notes: string[]
}

// The definition, with its settings. `id` and `name` differ when the
// template makes it under another id.
export function freeworkWorkflow(settings: Pick<BasicSettings, 'repositories' | 'execution'>, id = FREEWORK, name = 'Free work'): Workflow {
  const w = emptyWorkflow(id, name)
  w.intent = [
    'Serve the person\'s request starting from their words and one conversation.',
    'Present the actual run graph in workflow__talk, ask the requester for agreement,',
    'and do the work on its own nodes, added before execution,',
    'and talk with the person whenever that helps, until the request is served.',
  ].join('\n')
  w.serves = { when: 'Anything no other workflow of the project serves: the request is talked through and its run graph agreed with the requester before the work.' }
  w.documentation = { policy: 'custom', plan: false, reports: false, final: true }
  w.repositories = structuredClone(settings.repositories)
  w.execution = structuredClone(settings.execution)
  w.nodes.talk = {
    type: 'talk', name: 'Talk',
    description: 'Understand the request and hold the consultation it needs. The work itself is added as nodes of its own and done there, not in this talk.',
    repositories: [],
  }
  w.nodes[WORKFLOW_TALK] = workflowTalkNode()
  w.edges = [{ from: 'talk', to: WORKFLOW_TALK }]
  return w
}

// A project that has nothing to learn from yet: every repository it has is
// bound editable.
export function newProjectSettings(others: string[]): BasicSettings {
  const repositories: Record<string, RepositoryBinding> = { project: { path: '.', access: 'editable' } }
  for (const p of others.filter(p => p !== '.' && p !== 'devdocs')) repositories[keyFor(p, repositories)] = { path: p, access: 'editable' }
  return {
    repositories, execution: { agent: '', profile: '', guides: [] },
    notes: ['no valid workflow to learn from: the project root and every other repository editable', 'execution: the execution host\'s defaults'],
  }
}

const KEY = /^[a-z0-9][a-z0-9_.-]{0,63}$/
function keyFor(path: string, taken: Record<string, unknown>, wanted?: string): string {
  const base = (wanted && KEY.test(wanted) ? wanted : path === '.' ? 'project' : path.split('/').at(-1)!.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+/, '')) || 'repo'
  if (!(base in taken)) return base
  for (let n = 2; ; n++) if (!(`${base}-${n}` in taken)) return `${base}-${n}`
}

// Project guidance is project.yaml's (p13): named in the notes, never copied.
async function projectGuideNote(ws: Workspace): Promise<string> {
  const g = (await ws.readProject().catch(() => ({ project: undefined }))).project?.guides ?? []
  return g.length ? `project guides inherited from project.yaml: ${g.join(', ')}` : 'no project guides declared in project.yaml'
}

// Resolves the settings from the project's valid workflows (see the head).
// `exclude`: ids of own workflows not to learn from (general_workflow p2: the copies a
// shared workflow is about to replace).
export async function resolveSettings(ws: Workspace, o: { exclude?: string[] } = {}): Promise<BasicSettings> {
  const repos = await ws.repositories()
  const files = await ws.ownWorkflowFiles() // never the shared ones: they are made from these settings
  const valid: Workflow[] = []
  const skipped: string[] = []
  for (const f of files) {
    const r = await ws.readOwnWorkflowFile(f)
    if (!r.workflow) { skipped.push(`${f} (cannot be read)`); continue }
    if (r.workflow.id === FREEWORK || o.exclude?.includes(r.workflow.id)) continue
    if (validateWorkflow(r.workflow, { repositories: repos }).some(i => i.severity === 'error')) { skipped.push(`${f} (has validation errors)`); continue }
    valid.push(r.workflow)
  }
  if (!valid.length) {
    const s = newProjectSettings(repos.filter(r => r.kind === 'submodule' || (r.kind === 'directory' && r.path !== 'devdocs')).map(r => r.path))
    s.notes.push(await projectGuideNote(ws))
    if (skipped.length) s.notes.push(`not learned from: ${skipped.join(', ')}`)
    return s
  }
  const notes = [`learned from ${valid.map(w => w.id).join(', ')}${skipped.length ? `; not from ${skipped.join(', ')}` : ''}`]
  // Every path any workflow binds, editable (p11).
  const byPath = new Map<string, { access: string; key: string }>()
  for (const w of valid) {
    for (const [key, b] of Object.entries(w.repositories)) {
      const path = normalizeRepoPath(b.path)
      if (!path || !(ACCESS_LEVELS as readonly string[]).includes(b.access)) continue
      if (!byPath.has(path)) byPath.set(path, { access: 'editable', key })
    }
  }
  const repositories: Record<string, RepositoryBinding> = {}
  for (const [path, { access, key }] of [...byPath].sort(([a], [b]) => (a === '.' ? -1 : b === '.' ? 1 : a < b ? -1 : 1))) repositories[keyFor(path, repositories, key)] = { path, access }
  notes.push(`repositories: ${Object.entries(repositories).map(([k, b]) => `${k} ${b.path} ${b.access}`).join('; ')}`)
  // Execution: what every workflow agrees on.
  const same = (f: (w: Workflow) => string) => { const v = valid.map(f); return v.every(x => x === v[0]) ? v[0] : '' }
  const agent = same(w => w.execution.agent), profile = same(w => w.execution.profile)
  notes.push(`execution: ${agent ? `agent ${agent}` : 'the host\'s agent'}${profile ? `, profile ${profile}` : ''}`, await projectGuideNote(ws))
  return { repositories, execution: { agent, profile, guides: [] }, notes }
}

export type BasicStatus = 'shared' | 'present' | 'unavailable' | 'unplaceable' | 'covered'
  | 'removed' | 'would-remove' | 'kept' | 'absent'
export interface BasicResult {
  workspace: string
  project: string
  workflow: string
  status: BasicStatus
  file?: string // project-relative
  reason: string
  notes?: string[]
  commit?: string
  pushed?: boolean
  publishError?: string
}

// general_workflow p1: freework is a shared workflow of the owner's catalog
// (docs/shared-workflows.md); nothing is written into a project any more. This
// says, per workspace, where its freework comes from.
export async function placeBasics(ws: Workspace, _opts: { dryRun?: boolean; commit?: boolean; push?: boolean; gitEnv?: Record<string, string> } = {}): Promise<BasicResult[]> {
  const project = (await ws.readProject().catch(() => ({ project: undefined }))).project?.id ?? ws.reg.project ?? ws.reg.id
  const base = { workspace: ws.reg.id, project, workflow: FREEWORK }
  const { list } = await ws.workflowSummaries()
  const s = list.find(x => x.id === FREEWORK)
  if (!s) {
    const { readShared } = await import('./sharedWorkflows.ts')
    const r = await readShared()
    return [{ ...base, status: 'unavailable', reason: r.state === 'ok' ? 'no shared freework in the store, and none of the project\'s own' : r.problem }]
  }
  if (s.shared) return [{ ...base, status: 'shared', file: s.file, reason: `the shared freework r${s.shared.revision} (${s.shared.catalog.slice(0, 12)})` }]
  return [{ ...base, status: 'present', file: `devdocs/workflows/${s.file}`, reason: `the project's own ${s.file}${s.shadows ? ` wins over the shared freework r${s.shadows.revision} (agdev core workflow shared adopt removes it)` : ''}` }]
}

// A path-limited commit of the named project files (added, changed or removed) in
// the repository that owns each, and the root's gitlink in submodule mode; pushed
// when asked and the branch has an upstream. `env`: the host's Git credentials for
// pushing (the Gitea token's askpass, as run publication uses).
export async function commitPaths(ws: Workspace, files: string[], message: string, push: boolean, env: Record<string, string>): Promise<Pick<BasicResult, 'commit' | 'pushed' | 'publishError'>> {
  const info = await ws.devdocs()
  const run = async (cwd: string, args: string[]) => { const r = await git(cwd, args); if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout).trim()}`); return r.stdout.trim() }
  try {
    const inDevdocs = info.owner === 'devdocs' ? files.filter(f => f.startsWith('devdocs/')) : []
    const inRoot = files.filter(f => !inDevdocs.includes(f))
    const commits: string[] = []
    const pushes: string[] = []
    if (inDevdocs.length) {
      const rel = inDevdocs.map(f => relative(info.ownerDir, join(ws.root, f)))
      await run(info.ownerDir, ['add', '-A', '--', ...rel])
      await run(info.ownerDir, ['commit', '-m', message, '--only', '--', ...rel])
      commits.push(`${(await run(info.ownerDir, ['rev-parse', 'HEAD'])).slice(0, 12)} (devdocs)`)
      pushes.push(info.ownerDir)
      inRoot.push('devdocs') // the root records the new devdocs commit
    }
    if (inRoot.length) {
      await run(ws.root, ['add', '-A', '--', ...inRoot])
      await run(ws.root, ['commit', '-m', inDevdocs.length && inRoot.length === 1 ? `devdocs: ${message}` : message, '--only', '--', ...inRoot])
      commits.push(`${(await run(ws.root, ['rev-parse', 'HEAD'])).slice(0, 12)}${inDevdocs.length ? ' (root)' : ''}`)
      pushes.push(ws.root)
    }
    const commit = commits.join(', ')
    if (!push) return { commit, pushed: false }
    for (const repo of pushes) {
      const up = await git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
      if (up.code !== 0) return { commit, pushed: false, publishError: `${relative(ws.root, repo) || '.'} has no upstream branch; push it by hand` }
      const r = await git(repo, ['push'], { env, timeoutMs: 120_000 })
      await git(repo, ['fetch', '-q'], { env, timeoutMs: 60_000 }) // remote-tracking refs say it is published
      if (r.code !== 0) return { commit, pushed: false, publishError: `push of ${relative(ws.root, repo) || '.'} failed: ${(r.stderr || r.stdout).trim()}` }
    }
    return { commit, pushed: true }
  } catch (e) {
    return { publishError: (e as Error).message }
  }
}

// Every registered workspace, once per project (and once per devdocs
// repository, when projects share one): the first workspace that can answer
// answers; the others are covered by it.
export async function placeBasicsEverywhere(workspaces: Workspace[], opts: { dryRun?: boolean; commit?: boolean; push?: boolean; gitEnv?: Record<string, string> } = {}, each: (ws: Workspace, o: typeof opts) => Promise<BasicResult[]> = placeBasics): Promise<BasicResult[]> {
  const out: BasicResult[] = []
  const done = new Map<string, string>() // project id or devdocs identity → workspace that placed it
  for (const ws of workspaces) {
    const project = (await ws.readProject().catch(() => ({ project: undefined }))).project?.id ?? ws.reg.project ?? ws.reg.id
    const devdocs = await devdocsIdentity(ws)
    const by = done.get(`project:${project}`) ?? (devdocs ? done.get(devdocs) : undefined)
    if (by) { out.push({ workspace: ws.reg.id, project, workflow: FREEWORK, status: 'covered', reason: `the same ${done.get(`project:${project}`) ? 'project' : 'devdocs repository'} as workspace ${by}` }); continue }
    const rs = await each(ws, opts) // one result per workflow (general_workflow p2: adopt --only several ids)
    out.push(...rs)
    if (rs.every(r => r.status !== 'unplaceable')) { done.set(`project:${project}`, ws.reg.id); if (devdocs) done.set(devdocs, ws.reg.id) }
  }
  return out
}

// A devdocs repository shared by projects (submodule mode) is one place.
async function devdocsIdentity(ws: Workspace): Promise<string | null> {
  const info = await ws.devdocs().catch(() => null)
  if (!info || info.owner !== 'devdocs') return null
  const url = await git(info.ownerDir, ['remote', 'get-url', 'origin'])
  if (url.code === 0 && url.stdout.trim()) return `devdocs:${url.stdout.trim()}`
  const st = await stat(info.ownerDir).catch(() => null)
  return st ? `devdocs-dir:${st.ino}` : null
}

// general_workflow p1, `agdev core workflow shared adopt`: a project's own file that has
// the id of a shared workflow it would otherwise have is removed, so that the
// shared one is used. An execution the file set that the project would not
// get by itself (resolveSettings, which never learns from freework) moves to the
// project's reference in project.yaml (workflows.shared), so its runs keep it.
//
// general_workflow p2, `--refer`: also an own file whose id is an on-reference shared
// workflow the project does not name yet: the reference is added (with `with` values
// from `opts.values[project][id]`, and every execution value of the file the
// materialization would not give: agent, profile, node, lane, session, the project's own
// guides; the repositories when the file binds a path the project would not get), and
// the file removed, in the same path-limited commit. It works on the published head:
// the checkout is fast-forwarded first, and a checkout with unpublished edits of the
// file is refused, naming them.
export interface AdoptOptions { dryRun?: boolean; commit?: boolean; push?: boolean; gitEnv?: Record<string, string>; only?: string[]; refer?: boolean; values?: Record<string, Record<string, Record<string, string>>>; defaultNode?: string }
export async function adoptShared(ws: Workspace, opts: AdoptOptions = {}): Promise<BasicResult[]> {
  const project = (await ws.readProject().catch(() => ({ project: undefined }))).project?.id ?? ws.reg.project ?? ws.reg.id
  const base = { workspace: ws.reg.id, project }
  const sw = await import('./sharedWorkflows.ts')
  const reading = await sw.readShared({ maxAgeMs: 0 })
  if (reading.state !== 'ok') return [{ ...base, workflow: opts.only?.join(',') ?? FREEWORK, status: 'unavailable', reason: reading.problem }]
  // general_workflow p3: a plain adopt that commits works on the published head too (agdev-B's
  // summoner was 4 commits behind and its push was rejected).
  if ((opts.refer || opts.commit) && !opts.dryRun) {
    const ff = await fastForward(ws, opts.gitEnv ?? {})
    if (ff) return [{ ...base, workflow: opts.only?.join(',') ?? FREEWORK, status: 'unplaceable', reason: ff }]
  }
  const read = await ws.readProject()
  const refs = read.project?.workflows?.shared ?? []
  const files = await ws.ownWorkflowFiles()
  const candidates: { id: string; file: string; def: import('../shared/sharedWorkflow.ts').SharedDef; referred: boolean }[] = []
  for (const f of files) {
    const id = (await ws.readOwnWorkflowFileRaw(f)).workflow?.id
    if (!id || (opts.only && !opts.only.includes(id))) continue
    const def = reading.workflows.find(d => d.id === id)
    if (!def) continue
    const referred = def.scope === 'every-project' || refs.some(r => r.id === id)
    if (!referred && !opts.refer) continue
    candidates.push({ id, file: f, def, referred })
  }
  if (!candidates.length) return [{ ...base, workflow: opts.only?.join(',') ?? FREEWORK, status: 'absent', reason: `no own file has the id of a shared workflow${opts.refer ? '' : ' the project has (on-reference ones need --refer)'}` }]
  const out: BasicResult[] = []
  const paths: string[] = []
  const exclude = candidates.map(c => c.id)
  const settings = await resolveSettings(ws, { exclude })
  const projectGuides = read.project?.guides ?? []
  const addRefs: Record<string, unknown>[] = []
  const { mergeExecution } = await import('../shared/sharedWorkflow.ts')
  for (const c of candidates) {
    const file = `devdocs/workflows/${c.file}`
    const own = (await ws.readOwnWorkflowFileRaw(c.file)).workflow!
    const notes: string[] = []
    if (opts.refer && !opts.dryRun) {
      const dirty = await unpublishedEdits(ws, file)
      if (dirty) { out.push({ ...base, workflow: c.id, status: 'kept', file, reason: `the checkout has unpublished edits of it (${dirty}); publish or discard them first` }); continue }
    }
    const ref = refs.find(r => r.id === c.id)
    const would = mergeExecution(settings.execution, c.def, ref?.execution)
    const ex = own.execution
    const carry: Record<string, unknown> = {}
    for (const k of ['agent', 'profile', 'session', 'lane'] as const) if (ex[k] && ex[k] !== (would as Record<string, unknown>)[k]) carry[k] = ex[k]
    const node = would.node || read.project?.execution?.node || opts.defaultNode || ''
    if (ex.node && ex.node !== node) carry.node = ex.node
    // A guide of this project written <project>:<path> is the same file as <path>.
    const same = (g: string) => g.startsWith(`${project}:`) ? g.slice(project.length + 1) : g
    const known = new Set([...(c.def.guides ?? []), ...projectGuides, ...would.guides].map(same))
    const guides = ex.guides.filter(g => !known.has(same(g)))
    if (guides.length) carry.guides = guides
    const resolvedPaths = new Set(Object.values(settings.repositories).map(b => b.path.replace(/\/+$/, '') || '.'))
    const missing = Object.values(own.repositories).map(b => b.path.replace(/\/+$/, '') || '.').filter(p => !resolvedPaths.has(p))
    const values = opts.values?.[project]?.[c.id] ?? opts.values?.[ws.reg.id]?.[c.id]
    if (c.referred && !opts.refer) {
      if (Object.keys(carry).length) {
        if (ref?.execution) notes.push(`its execution (${JSON.stringify(carry)}) differs from the project's; project.yaml already gives ${c.id} an execution, kept`)
        else { addRefs.push({ id: c.id, execution: carry }); notes.push(`execution ${JSON.stringify(carry)} set on purpose: moved to project.yaml workflows.shared`) }
      }
    } else {
      const entry: Record<string, unknown> = { id: c.id }
      if (missing.length) { entry.repositories = Object.fromEntries(Object.entries(own.repositories).map(([k, b]) => [k, { path: b.path, access: b.access }])); notes.push(`repositories: the file binds ${missing.join(', ')}, which the project would not get; moved to the reference`) }
      if (Object.keys(carry).length) { entry.execution = carry; notes.push(`execution ${JSON.stringify(carry)}: not what the project would get; moved to the reference`) }
      if (values && Object.keys(values).length) { entry.with = values; notes.push(`with: ${Object.keys(values).join(', ')}`) }
      const required = Object.entries(c.def.parameters ?? {}).filter(([k, p]) => p.required && !(values && k in values)).map(([k]) => k)
      if (required.length) { out.push({ ...base, workflow: c.id, status: 'kept', file, reason: `required parameter${required.length > 1 ? 's' : ''} ${required.join(', ')} without a value (--with)`, notes }); continue }
      if (!c.referred || Object.keys(entry).length > 1) addRefs.push(ref ? { ...ref, ...entry, ...(ref.execution || entry.execution ? { execution: { ...(ref.execution ?? {}), ...(entry.execution as object ?? {}) } } : {}), ...(ref.with || entry.with ? { with: { ...(ref.with ?? {}), ...(entry.with as object ?? {}) } } : {}) } : entry)
      if (!c.referred) notes.unshift(`reference added to project.yaml workflows.shared`)
    }
    paths.push(file)
    out.push({ ...base, workflow: c.id, status: opts.dryRun ? 'would-remove' : 'removed', file, reason: `the shared ${c.id} r${c.def.revision} is used instead`, notes })
  }
  if (opts.dryRun || !paths.length) return out
  const { rm } = await import('node:fs/promises')
  for (const f of paths) await rm(join(ws.root, f), { force: true })
  if (addRefs.length && read.text !== null) {
    const { parseSubset, STRINGIFY } = await import('./yamlDoc.ts')
    const p = parseSubset(read.text)
    if (!p.ok) throw new Error(`project.yaml cannot be read: ${p.problem.message}`)
    const cur = (p.doc.getIn(['workflows', 'shared']) as { toJSON?: () => unknown } | undefined)?.toJSON?.() as unknown[] | undefined ?? []
    const idOf = (x: unknown) => (typeof x === 'string' ? x : (x as { id?: string }).id)
    const next = [...cur.filter(x => !addRefs.some(a => idOf(x) === a.id)), ...addRefs.map(a => (Object.keys(a).length === 1 ? a.id : a))]
    p.doc.setIn(['workflows', 'shared'], p.doc.createNode(next))
    const { atomicWrite } = await import('./files.ts')
    await atomicWrite(join(ws.root, 'project.yaml'), p.doc.toString(STRINGIFY))
    paths.push('project.yaml')
  }
  if (opts.commit) {
    const ids = out.filter(r => r.status === 'removed').map(r => r.workflow)
    const c = await commitPaths(ws, paths, `Use the shared ${ids.join(', ')} of the owner's catalog (general_workflow ${opts.refer ? 'p2' : 'p1'}): ${opts.refer ? 'refer to it in project.yaml and ' : ''}remove the project's copy`, opts.push ?? false, opts.gitEnv ?? {})
    for (const r of out) if (r.status === 'removed') Object.assign(r, c)
  }
  return out
}

// The checkout at its published head before a change (phase 1 found checkouts up to
// 710 commits behind). Null when it is there; otherwise why it cannot be.
export async function fastForward(ws: Workspace, env: Record<string, string>): Promise<string | null> {
  const up = await git(ws.root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
  if (up.code !== 0) return null // no upstream: the checkout is what there is
  await git(ws.root, ['fetch', '-q'], { env, timeoutMs: 60_000 })
  const behind = await git(ws.root, ['rev-list', '--count', 'HEAD..@{u}'])
  if (behind.code === 0 && behind.stdout.trim() === '0') return null
  const m = await git(ws.root, ['merge', '--ff-only', '-q', '@{u}'])
  return m.code === 0 ? null : `the checkout cannot be fast-forwarded to its published head (${(m.stderr || m.stdout).trim().split('\n')[0]}); bring it there first`
}

// Edits of one file the published head does not have (uncommitted, or committed and unpushed).
async function unpublishedEdits(ws: Workspace, file: string): Promise<string | null> {
  const st = await git(ws.root, ['status', '--porcelain', '--', file])
  if (st.stdout.trim()) return `uncommitted: ${st.stdout.trim()}`
  const up = await git(ws.root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
  if (up.code !== 0) return null
  const d = await git(ws.root, ['log', '--oneline', '@{u}..HEAD', '--', file])
  return d.stdout.trim() ? `committed, not pushed: ${d.stdout.trim().split('\n').join('; ')}` : null
}
