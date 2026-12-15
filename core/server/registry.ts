// The registry: an ignored, machine-specific JSON file on the service side.
// It holds identities only (p4):
//
// - projects: a project id and the Gitea repository that is its root;
// - repositories: Gitea repositories by their Gitea id (owner/name as
//   registered, category, description), including shared ones no project
//   uses yet;
// - workspaces: where a project is checked out on this host.
//
// Project files stay the authority for definitions, .gitmodules for
// submodule membership and gitlinks for pinned revisions; none of that, and
// no run state, is copied here. Registration says where a workspace is
// expected, observation says what is actually there right now. Every write
// holds the registry's cross-process lock. Nothing here talks to other hosts.
import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { Diagnostic } from '../shared/api.ts'
import { ID_PATTERN } from '../shared/model.ts'
import { assertNotProtected, assertNotRetired, loadBoundary, retiredById, retiredByName, retiredByUrl } from './boundary.ts'
import { atomicWrite, readTextOrNull } from './files.ts'
import { git, headFromFiles } from './git.ts'
import { withLock } from './lock.ts'
import { parseProject } from './yamlDoc.ts'
import { layoutOf, sourceRootOf, SOURCE_DIR } from './layout.ts'
import { Workspace } from './workspace.ts'

// formerly (rename/warden): the names this workspace and its project had. It resolves what
// existing records stored; routing, publication and new requests never consult it.
export interface Registration { id: string; label: string; host: string; path: string; project?: string; formerly?: string[] }
// catalog (user_catalog p1, docs/mycatalog.md): the user's catalog; recorded by `agdev core catalog init`.
// A registry written before that names the category "mind"; it is read as "catalog".
export type RepoCategory = 'root' | 'devdocs' | 'study' | 'wedo' | 'catalog' | 'other'
export const REPO_CATEGORIES: RepoCategory[] = ['root', 'devdocs', 'study', 'wedo', 'catalog', 'other']
// A Gitea repository, identified by its Gitea id; owner/name are as registered.
// upstream (summoner p2, docs/summon.md): where an acquired repository came from and at which commit.
// follow (update_from_parent p1): the repository is a followed copy of its home (url): its main moves to the home's
// `branch` (default main) by itself, and an integration into main goes to the home first (docs/summon.md *Follow*).
// merge (update_from_parent p2): a followed copy with its own history (a system project's run records): the home's
// head is merged into the local main when the merge is clean, instead of fast-forward only.
export interface Upstream { url: string; commit: string; at?: string; follow?: boolean; branch?: string; merge?: boolean }
// origin (shared_remote p1, server/remotes.ts): the repository lives on another Gitea on the LAN (its
// scheme://host:port), used in place as a shared remote. Absent: this installation's own Gitea. Its key then
// carries the host, since Gitea ids and owner/name pairs of two servers can coincide.
export interface RepoEntry { key: string; gitea: { id: number; owner: string; name: string; origin?: string }; category: RepoCategory; description: string; registered: string; upstream?: Upstream }
export interface ProjectEntry { id: string; root: string; registered: string } // root: a RepoEntry key
export interface Registry { approver: string; workspaces: Registration[]; projects: ProjectEntry[]; repositories: RepoEntry[]; exists: boolean }
export const repoKey = (giteaId: number, origin?: string) => origin ? `gitea:${giteaId}@${origin.replace(/^[a-z+]+:\/\//, '').replace(/\/+$/, '')}` : `gitea:${giteaId}`
// The key of a raw registry item.
const rawKey = (x: Record<string, unknown>) => { const g = x.gitea as { id: number; origin?: unknown }; return repoKey(g.id, typeof g.origin === 'string' && g.origin ? g.origin : undefined) }
// The registered repository of owner/name on a server (undefined origin: this Gitea).
export const findRepo = (repositories: RepoEntry[], owner: string, name: string, origin?: string) => repositories.find(r => r.gitea.owner === owner && r.gitea.name === name && (r.gitea.origin ?? '') === (origin ?? ''))
// The workspace an existing record means: by its current id, else by a name it had.
export const recordedWorkspace = (workspaces: Registration[], id: string) => workspaces.find(w => w.id === id) ?? workspaces.find(w => w.formerly?.includes(id))
export const holdsProject = (w: Registration, project: string) => w.project === project || !!w.formerly?.includes(project)

export interface Observation {
  available: boolean
  reason?: string // why it is not available
  gitRoot: boolean
  projectId?: string
  projectName?: string
  branch?: string | null
  head?: string
}

// A registry that exists but cannot be used. It is reported, never treated as
// empty, and never overwritten.
export class RegistryError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

async function readRaw(file: string): Promise<Record<string, unknown> | null> {
  let text: string | null
  try { text = await readTextOrNull(file) } catch (e) { throw new RegistryError(`registry ${file} cannot be read: ${(e as Error).message}`) }
  if (text === null) return null
  let raw: unknown
  try { raw = JSON.parse(text) } catch (e) { throw new RegistryError(`registry ${file} is not valid JSON (${(e as Error).message}). Fix or remove the file; nothing was changed.`) }
  if (!isObj(raw) || (raw.workspaces !== undefined && !Array.isArray(raw.workspaces))) {
    throw new RegistryError(`registry ${file} must be an object {"approver": "...", "workspaces": [...]}. Fix the file; nothing was changed.`)
  }
  return raw
}

// A missing file is an empty registry (exists: false).
export async function loadRegistry(file: string): Promise<Registry> {
  const raw = await readRaw(file)
  if (!raw) return { approver: '', workspaces: [], projects: [], repositories: [], exists: false }
  const workspaces = ((raw.workspaces ?? []) as unknown[]).map((w, i) => {
    if (!isObj(w) || typeof w.id !== 'string' || typeof w.path !== 'string') throw new RegistryError(`registry ${file}: workspaces[${i}] needs text "id" and "path". Fix the file; nothing was changed.`)
    return { id: w.id, label: typeof w.label === 'string' && w.label ? w.label : w.id, host: typeof w.host === 'string' && w.host ? w.host : 'this machine', path: w.path, ...(typeof w.project === 'string' ? { project: w.project } : {}), ...(Array.isArray(w.formerly) ? { formerly: w.formerly.filter((x): x is string => typeof x === 'string') } : {}) }
  })
  for (const k of ['projects', 'repositories']) if (raw[k] !== undefined && !Array.isArray(raw[k])) throw new RegistryError(`registry ${file}: "${k}" must be a list. Fix the file; nothing was changed.`)
  const repositories = ((raw.repositories ?? []) as unknown[]).map((r, i): RepoEntry => {
    const g = isObj(r) && isObj(r.gitea) ? r.gitea : null
    if (isObj(r) && r.category === 'mind') r.category = 'catalog'
    if (!isObj(r) || !g || typeof g.id !== 'number' || typeof g.owner !== 'string' || typeof g.name !== 'string' || !REPO_CATEGORIES.includes(r.category as RepoCategory)) {
      throw new RegistryError(`registry ${file}: repositories[${i}] needs gitea {id, owner, name} and a category (${REPO_CATEGORIES.join(', ')}). Fix the file; nothing was changed.`)
    }
    const up = isObj(r.upstream) && typeof r.upstream.url === 'string' && typeof r.upstream.commit === 'string' ? { url: r.upstream.url, commit: r.upstream.commit, ...(typeof r.upstream.at === 'string' ? { at: r.upstream.at } : {}), ...(r.upstream.follow === true ? { follow: true } : {}), ...(r.upstream.merge === true ? { merge: true } : {}), ...(typeof r.upstream.branch === 'string' && r.upstream.branch ? { branch: r.upstream.branch } : {}) } : undefined
    const origin = typeof g.origin === 'string' && g.origin ? g.origin : undefined
    return { key: repoKey(g.id, origin), gitea: { id: g.id, owner: g.owner, name: g.name, ...(origin ? { origin } : {}) }, category: r.category as RepoCategory, description: typeof r.description === 'string' ? r.description : '', registered: typeof r.registered === 'string' ? r.registered : '', ...(up ? { upstream: up } : {}) }
  })
  const projects = ((raw.projects ?? []) as unknown[]).map((p, i): ProjectEntry => {
    if (!isObj(p) || typeof p.id !== 'string' || !ID_PATTERN.test(p.id) || typeof p.root !== 'string') throw new RegistryError(`registry ${file}: projects[${i}] needs an "id" and its "root" repository key. Fix the file; nothing was changed.`)
    if (!repositories.some(r => r.key === p.root)) throw new RegistryError(`registry ${file}: project "${p.id}" names root ${p.root}, which is not a registered repository. Fix the file; nothing was changed.`)
    return { id: p.id, root: p.root, registered: typeof p.registered === 'string' ? p.registered : '' }
  })
  const ids = new Set<string>()
  for (const w of workspaces) {
    if (ids.has(w.id)) throw new RegistryError(`registry ${file}: duplicate workspace id "${w.id}"`)
    ids.add(w.id)
  }
  return { approver: typeof raw.approver === 'string' ? raw.approver : '', workspaces, projects, repositories, exists: true }
}

// Changes the registry under its lock: `change` gets the parsed file and the
// checked registry and edits the raw object; other fields are kept.
export async function updateRegistry<T>(file: string, change: (raw: Record<string, unknown>, current: Registry) => Promise<T> | T): Promise<T> {
  return withLock(file, async () => {
    const raw = await readRaw(file) ?? { approver: '', workspaces: [] }
    const before = JSON.stringify(raw)
    const current = await loadRegistry(file)
    const result = await change(raw, current)
    if (JSON.stringify(raw) !== before) {
      await mkdir(dirname(file), { recursive: true })
      await atomicWrite(file, `${JSON.stringify(raw, null, 2)}\n`)
    }
    return result
  }, { what: `registry ${file}` })
}

// Records a Gitea repository by its id. Registering the same id again keeps
// the entry (and reports it); a different category is refused, not changed.
export async function registerRepository(file: string, repo: { id: number; owner: string; name: string; description?: string }, category: RepoCategory, now = new Date(), origin?: string): Promise<{ status: 'registered' | 'already-registered'; entry: RepoEntry }> {
  const boundary = await loadBoundary(file)
  // The retired list names this Gitea's repositories.
  if (!origin) assertNotRetired(retiredById(boundary, repo.id) ?? retiredByName(boundary, repo.owner, repo.name), `Registering ${repo.owner}/${repo.name}`)
  return updateRegistry(file, (raw, current) => {
    const key = repoKey(repo.id, origin)
    const found = current.repositories.find(r => r.key === key)
    if (found) {
      if (found.category !== category) throw new RegistryError(`${repo.owner}/${repo.name} is already registered as ${found.category}, not ${category}`)
      return { status: 'already-registered' as const, entry: found }
    }
    const entry: RepoEntry = { key, gitea: { id: repo.id, owner: repo.owner, name: repo.name, ...(origin ? { origin } : {}) }, category, description: repo.description ?? '', registered: now.toISOString() }
    const { key: _k, ...stored } = entry
    raw.repositories = [...((raw.repositories as unknown[] | undefined) ?? []), stored]
    return { status: 'registered' as const, entry }
  })
}

// Records where an acquired repository came from (summoner p2). Unchanged when equal.
export async function recordUpstream(file: string, key: string, upstream: Upstream): Promise<boolean> {
  return updateRegistry(file, raw => {
    const r = ((raw.repositories as Record<string, unknown>[] | undefined) ?? []).find(x => rawKey(x) === key)
    if (!r) throw new RegistryError(`${key} is not a registered repository`)
    const cur = r.upstream as Upstream | undefined
    if (cur && cur.url === upstream.url && cur.commit === upstream.commit) return false
    // Following is kept across a new commit from the same home (update_from_parent p1).
    const keep = cur && cur.url === upstream.url ? { ...(cur.follow ? { follow: true } : {}), ...(cur.branch ? { branch: cur.branch } : {}), ...(cur.merge ? { merge: true } : {}) } : {}
    r.upstream = { url: upstream.url, commit: upstream.commit, at: upstream.at ?? new Date().toISOString(), ...keep }
    return true
  })
}

// Turns following on or off for a registered repository (update_from_parent p1). On: `url` (and `commit`, the
// local head) name the home when the repository has no upstream yet, or another one.
export async function setFollow(file: string, key: string, o: { follow: boolean; url?: string; commit?: string; branch?: string; merge?: boolean }): Promise<Upstream> {
  return updateRegistry(file, raw => {
    const r = ((raw.repositories as Record<string, unknown>[] | undefined) ?? []).find(x => rawKey(x) === key)
    if (!r) throw new RegistryError(`${key} is not a registered repository`)
    const cur = (isObj(r.upstream) ? r.upstream : null) as Upstream | null
    const url = o.url ?? cur?.url
    if (!url) throw new RegistryError(`${key} has no upstream: name its home (--from <git url>)`)
    const next: Upstream = { url, commit: (o.url && o.url !== cur?.url ? o.commit : cur?.commit) ?? o.commit ?? '', at: cur?.at ?? new Date().toISOString() }
    if (o.follow) { next.follow = true; const b = o.branch ?? cur?.branch; if (b && b !== 'main') next.branch = b; if (o.merge ?? cur?.merge) next.merge = true }
    r.upstream = next
    return next
  })
}

export async function registerProject(file: string, id: string, root: string, now = new Date()): Promise<{ status: 'registered' | 'already-registered'; entry: ProjectEntry }> {
  const boundary = await loadBoundary(file)
  const rootId = /^gitea:(\d+)$/.exec(root)
  if (rootId) assertNotRetired(retiredById(boundary, Number(rootId[1])), `Registering project "${id}"`)
  return updateRegistry(file, (raw, current) => {
    const found = current.projects.find(p => p.id === id)
    if (found) {
      if (found.root !== root) throw new RegistryError(`project "${id}" is already registered with another root repository (${found.root}); nothing was changed`)
      return { status: 'already-registered' as const, entry: found }
    }
    if (!current.repositories.some(r => r.key === root)) throw new RegistryError(`${root} is not a registered repository`)
    const entry: ProjectEntry = { id, root, registered: now.toISOString() }
    raw.projects = [...((raw.projects as unknown[] | undefined) ?? []), entry]
    return { status: 'registered' as const, entry }
  })
}

// Moves a registered project to another registered root repository (shared_remote p1: a project converted to
// a shared remote). The former root stays registered (its history stays readable); workspaces are unchanged.
export async function rebindProject(file: string, id: string, root: string): Promise<{ status: 'rebound' | 'unchanged'; from: string }> {
  return updateRegistry(file, (raw, current) => {
    const found = current.projects.find(p => p.id === id)
    if (!found) throw new RegistryError(`project "${id}" is not registered`)
    if (found.root === root) return { status: 'unchanged' as const, from: root }
    if (!current.repositories.some(r => r.key === root)) throw new RegistryError(`${root} is not a registered repository`)
    for (const p of (raw.projects as Record<string, unknown>[])) if (p.id === id) p.root = root
    return { status: 'rebound' as const, from: found.root }
  })
}

// Removes a project from the catalog: the project, every workspace
// registered for it, and its root repository entry when no other project
// uses it as root. Only the registry changes: workspace folders, Gitea
// repositories and their history stay as they are. Shared repositories are
// independent of any one project and stay registered.
export async function unregisterProject(file: string, id: string): Promise<{ project: ProjectEntry; workspaces: Registration[]; repositories: RepoEntry[] }> {
  return updateRegistry(file, (raw, current) => {
    const project = current.projects.find(p => p.id === id)
    if (!project) throw new RegistryError(`project "${id}" is not registered`)
    const workspaces = current.workspaces.filter(w => w.project === id)
    const keepRoot = current.projects.some(p => p.id !== id && p.root === project.root)
    const repositories = keepRoot ? [] : current.repositories.filter(r => r.key === project.root)
    raw.projects = ((raw.projects as Record<string, unknown>[] | undefined) ?? []).filter(p => p.id !== id)
    raw.workspaces = ((raw.workspaces as Record<string, unknown>[] | undefined) ?? []).filter(w => w.project !== id)
    if (!keepRoot) raw.repositories = ((raw.repositories as Record<string, unknown>[] | undefined) ?? []).filter(r => rawKey(r) !== project.root)
    return { project, workspaces, repositories }
  })
}

// Whether a registered workspace is available here, as observe() decides it
// (an envelope whose source/ is a Git work tree), without reading its head,
// branch or project: what the per-pass discovery loops ask (lighter_services p4).
export async function available(reg: Registration): Promise<boolean> {
  const l = await layoutOf(reg.path)
  if (l.kind !== 'envelope' || l.problem) return false
  return !!(await headFromFiles(sourceRootOf(reg.path))) || (await git(sourceRootOf(reg.path), ['rev-parse', '--show-toplevel'])).code === 0
}

// project.yaml's id and name by its text: parsing it again for every observation was a tenth of a second per dashboard.
const projectNames = new Map<string, { projectId?: string; projectName?: string; reason?: string }>()
function projectNameOf(text: string): { projectId?: string; projectName?: string; reason?: string } {
  let hit = projectNames.get(text)
  if (!hit) {
    const parsed = parseProject(text)
    hit = parsed.ok ? { projectId: parsed.model.id, projectName: parsed.model.name } : { reason: `project.yaml: ${parsed.problem.message}` }
    if (projectNames.size > 500) projectNames.clear()
    projectNames.set(text, hit)
  }
  return hit
}

export async function observe(reg: Registration): Promise<Observation> {
  const l = await layoutOf(reg.path)
  if (l.kind !== 'envelope' || l.problem) return { available: false, gitRoot: false, reason: l.problem ?? `not a workspace (${l.kind})` }
  const src = sourceRootOf(reg.path)
  // The checkout's own files answer when they can (smoother_wfe p2); Git is asked for anything else.
  const fast = await headFromFiles(src)
  let obs: Observation
  if (fast) obs = { available: true, gitRoot: true, head: fast.head, branch: fast.branch }
  else {
    const top = await git(src, ['rev-parse', '--show-toplevel'])
    if (top.code !== 0) return { available: false, gitRoot: false, reason: `${SOURCE_DIR}/ is not a Git repository` }
    const head = await git(src, ['rev-parse', 'HEAD'])
    const branch = await git(src, ['symbolic-ref', '-q', '--short', 'HEAD'])
    obs = {
      available: true, gitRoot: true,
      head: head.code === 0 ? head.stdout.trim() : undefined,
      branch: branch.code === 0 ? branch.stdout.trim() : null,
    }
  }
  try {
    Object.assign(obs, projectNameOf(await readFile(join(src, 'project.yaml'), 'utf8')))
  } catch {
    obs.reason = 'no project.yaml'
  }
  return obs
}

// The workspace envelope a folder belongs to: the folder itself when it is
// one, or the envelope around the checkout it is in (a person registering
// from inside source/). An old-layout checkout is named, never adopted.
export async function envelopeOf(dir: string): Promise<{ envelope: string } | { problem: string }> {
  const abs = await realpath(resolve(dir)).catch(() => resolve(dir))
  const own = await layoutOf(abs)
  if (own.kind === 'envelope') return own.problem ? { problem: own.problem } : { envelope: abs }
  if (own.kind === 'provisioning' || own.kind === 'legacy') return { problem: own.problem! }
  const top = await git(abs, ['rev-parse', '--show-toplevel'])
  if (top.code === 0) {
    const root = await realpath(top.stdout.trim())
    if (basename(root) === SOURCE_DIR && (await layoutOf(dirname(root))).kind === 'envelope') return { envelope: dirname(root) }
    if ((await layoutOf(root)).kind === 'legacy') return { problem: `${root} is a checkout in the old layout (the Git root is the workspace). Convert it with agdev core workspace migrate, or make an envelope: <folder>/${SOURCE_DIR}/ holding the checkout` }
  }
  return { problem: `${abs} is not a workspace: a workspace is a folder whose ${SOURCE_DIR}/ is the project's Git checkout` }
}

export interface RegisterResult {
  ok: boolean
  status: 'registered' | 'already-registered' | 'refused'
  message: string
  registration?: Registration
  diagnostics: Diagnostic[]
}

async function same(a: string, b: string) {
  const [ra, rb] = await Promise.all([realpath(a).catch(() => resolve(a)), realpath(b).catch(() => resolve(b))])
  return ra === rb
}

// Records the Git root that contains `dir`. Repeating it for the same root
// changes nothing; other entries and fields of the registry are kept.
// Records the workspace envelope that `dir` names or is inside. Repeating it
// for the same envelope changes nothing; other entries are kept. Only a usable
// workspace is registered: its source/ is a Git checkout and provisioning finished.
export async function registerWorkspace(file: string, dir: string, opts: { id?: string; label?: string; area?: string } = {}): Promise<RegisterResult> {
  const abs = resolve(dir)
  if (!(await stat(abs).then(s => s.isDirectory(), () => false))) {
    return { ok: false, status: 'refused', message: `${abs} is not a directory`, diagnostics: [] }
  }
  const env = await envelopeOf(abs)
  if ('problem' in env) return { ok: false, status: 'refused', message: env.problem, diagnostics: [] }
  const root = env.envelope
  const src = sourceRootOf(root)
  // The operating boundary (server/boundary.ts): never system code, releases
  // or control data, and never a clone of a retired repository.
  const boundary = await loadBoundary(file, opts.area)
  await assertNotProtected(boundary, root, `Registering ${root} as a workspace`)
  const origin = await git(src, ['remote', 'get-url', 'origin'])
  if (origin.code === 0) assertNotRetired(retiredByUrl(boundary, origin.stdout.trim()), `Registering ${root} as a workspace`)
  const structure = await new Workspace({ id: '', label: '', host: '', path: root }).structure()
  return updateRegistry(file, async (raw, current): Promise<RegisterResult> => {
    for (const w of current.workspaces) {
      if (await same(w.path, root)) {
        return { ok: true, status: 'already-registered', message: `${root} is already registered as workspace "${w.id}"`, registration: w, diagnostics: structure.diagnostics }
      }
    }
    const id = opts.id ?? structure.projectId ?? basename(root).replace(/^pj-/, '').toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+/, '')
    if (!ID_PATTERN.test(id)) return { ok: false, status: 'refused', message: `"${id}" cannot be a workspace id (${ID_PATTERN.source}); choose one with --id`, diagnostics: structure.diagnostics }
    const taken = current.workspaces.find(w => w.id === id)
    if (taken) return { ok: false, status: 'refused', message: `workspace id "${id}" is already registered for ${taken.path}; choose another with --id`, diagnostics: structure.diagnostics }
    const registration: Registration = { id, label: opts.label || structure.projectName || id, host: 'this machine', path: root, ...(structure.projectId ? { project: structure.projectId } : {}) }
    raw.workspaces = [...((raw.workspaces as unknown[] | undefined) ?? []), registration]
    if (typeof raw.approver !== 'string') raw.approver = ''
    return { ok: true, status: 'registered', message: `Registered ${root} as workspace "${id}"`, registration, diagnostics: structure.diagnostics }
  })
}

// The registered workspace whose root contains `dir`, if any.
export async function workspaceAt(reg: Registry, dir: string): Promise<Registration | undefined> {
  const real = await realpath(dir).catch(() => resolve(dir))
  let best: Registration | undefined, bestLen = -1
  for (const w of reg.workspaces) {
    const root = await realpath(w.path).catch(() => resolve(w.path))
    if ((real === root || real.startsWith(root + '/')) && root.length > bestLen) { best = w; bestLen = root.length }
  }
  return best
}
