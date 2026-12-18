// Summoning (summoner p2, docs/summon.md): a summonplan's projects arrive in
// this installation. Acquisition copies a project (and its submodules) from
// any Git URL into the local Gitea at the plan's commit, fast-forward only,
// with its history; registration and a workspace follow; the roles the plan
// assigns are recorded in <area>/roles.json and the keys they own in the area
// configuration are derived from it. Every step looks at what is there, so a
// repeated or interrupted apply continues.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readlink, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join, posix, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { CATALOG_REPOSITORY, COMMIT_PATTERN, GITHUB_USER_PATTERN, OLD_LAYOUT_PROBLEM, PROJECTS_PATH, ROLES, styleCatalogOf, validateProjects, validateSummonplan, type RoleName, type Summonplan } from '../shared/catalog.ts'
import { gitmodules, obtainWorkspace } from './agdev.ts'
import { atomicWrite, readTextOrNull } from './files.ts'
import { git } from './git.ts'
import { Gitea, GiteaError, tokenOf, type GiteaRepo } from './gitea.ts'
import { withLock } from './lock.ts'
import { loadCatalogSetting, catalogSnapshot, type CatalogContext } from './catalog.ts'
import { loadRegistry, rebindProject, recordUpstream, registerProject, registerRepository, repoKey, RegistryError, setFollow, type Registry, type RepoCategory, type RepoEntry } from './registry.ts'
import { sourceRootOf } from './layout.ts'
import { categoryOf, RequestError } from './workspace.ts'
import { parseProject, parseProjects } from './yamlDoc.ts'
import { registerGiteaProject } from './agdev.ts'
import { type Applied, type DeploymentStatus, type EntryStatus, type RoleHolder, type StyleRequestView, type SummonStatus } from '../shared/views/summon.ts'
export { type Applied, type DeploymentStatus, type EntryStatus, type RoleHolder, type StyleRequestView, type SummonStatus } from '../shared/views/summon.ts'

export type SummonContext = CatalogContext
export interface SummonStep { name: string; status: 'done' | 'kept' | 'would' | 'refused' | 'failed'; detail: string }

const exists = (p: string) => stat(p).then(() => true, () => false)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const short = (c?: string | null) => (c ? c.slice(0, 10) : '—')
const needGitea = (ctx: SummonContext): Gitea => {
  if (!ctx.gitea) throw new RequestError(503, `Gitea is not available: ${ctx.giteaProblem ?? 'no Gitea setting'}`)
  return ctx.gitea
}
const summonDir = (area: string) => join(area, '.local', 'summon')
export const ROLES_FILE = 'roles.json'
export const ROLES_SCHEMA = 'ag.roles.v1'
// The dialogue-renderer contract (docs/summon.md): where the deployment leaves the renderer, relative to the area.
export const DEPLOY_DIR = 'hangout'
export const RENDERER_PATH = `${DEPLOY_DIR}/renderer-current/renderer/render.ts`
// purify_agdev p2: the editor page's own destination, which the web origin serves at /wfe/.
export const EDITOR_DEPLOY_DIR = 'editor-page'
// The roles a project fills by deploying (docs/summon.md, "What a project provides for a role"): the
// folder of the area its scripts/deploy.sh receives as AGDEV_DEPLOY_DIR, and the pointer in it that is served.
export const DEPLOY_ROLES = {
  'conversation-page': { dir: DEPLOY_DIR, pointer: 'current' },
  'dialogue-renderer': { dir: DEPLOY_DIR, pointer: 'renderer-current' },
  'editor-page': { dir: EDITOR_DEPLOY_DIR, pointer: 'current' },
} as const satisfies Partial<Record<RoleName, { dir: string; pointer: string }>>
type DeployRole = keyof typeof DEPLOY_ROLES
const DEPLOY_ROLE_NAMES = Object.keys(DEPLOY_ROLES) as DeployRole[]

// A refusal of one entry: apply goes on with the others.
export class Refusal extends Error {}

// ---- credentials and Git environments ------------------------------------------------

const originOf = (url: string): string | null => { try { const u = new URL(url); return `${u.protocol}//${u.host}` } catch { return null } }

// GIT_CONFIG_* entries of several environments, renumbered into one.
function mergeEnv(...envs: Record<string, string>[]): Record<string, string> {
  const out: Record<string, string> = {}
  let n = 0
  for (const e of envs) {
    const count = Number(e.GIT_CONFIG_COUNT ?? 0)
    for (let i = 0; i < count; i++) { out[`GIT_CONFIG_KEY_${n}`] = e[`GIT_CONFIG_KEY_${i}`]; out[`GIT_CONFIG_VALUE_${n}`] = e[`GIT_CONFIG_VALUE_${i}`]; n++ }
    for (const [k, v] of Object.entries(e)) if (!k.startsWith('GIT_CONFIG_')) out[k] = v
  }
  out.GIT_CONFIG_COUNT = String(n)
  out.GIT_TERMINAL_PROMPT = '0'
  return out
}

const installationRoot = (area: string) => process.env.AGDEV_ROOT || resolve(area, '..', '..')

// The credential that reads `url`: this Gitea's own token for its own URLs,
// else an active inventory entry (gitea-token / token, stored as a file)
// whose target has the same origin; none for anything else.
export async function sourceEnv(ctx: SummonContext, url: string): Promise<{ env: Record<string, string>; credential: string }> {
  const g = needGitea(ctx)
  const origin = originOf(url)
  if (!origin) return { env: {}, credential: 'none' }
  if (origin === originOf(g.url)) return { env: await g.gitEnv(), credential: 'this Gitea\'s own' }
  const file = join(installationRoot(ctx.area), 'config', 'credentials.json')
  const text = await readTextOrNull(file).catch(() => null)
  if (text) {
    let inv: unknown
    try { inv = JSON.parse(text) } catch { inv = null }
    const creds = isObj(inv) && isObj(inv.credentials) ? inv.credentials : {}
    for (const [id, c] of Object.entries(creds)) {
      if (!isObj(c) || !['gitea-token', 'token'].includes(String(c.type)) || (c.status ?? 'active') !== 'active' || typeof c.target !== 'string' || originOf(c.target) !== origin) continue
      const s = isObj(c.storage) ? c.storage : {}
      const path = typeof s.path === 'string' ? s.path : typeof s.file === 'string' ? s.file : null
      if (s.kind !== 'file' || !path) continue
      const raw = await readFile(path, 'utf8').catch(() => null)
      if (raw === null) throw new Refusal(`the credential ${id} for ${origin} names ${path}, which cannot be read`)
      const token = tokenOf(raw, path)
      return { env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${origin}/.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: token ${token}` }, credential: id }
    }
  }
  return { env: {}, credential: 'none' }
}

// ---- mirrors -----------------------------------------------------------------------

export function mirrorPath(area: string, url: string): string {
  let host = 'local', path = url
  const m = /^[a-z+]+:\/\/([^/]+)(\/.*)$/.exec(url)
  if (m) { host = m[1].replace(/^[^@]*@/, ''); path = m[2] }
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '_')
  const parts = path.split('/').filter(Boolean).map(safe)
  const last = (parts.pop() ?? 'repo').replace(/\.git$/, '')
  return join(summonDir(area), 'mirrors', safe(host), ...parts, `${last}.git`)
}
export const repositoryName = (url: string): string => {
  const last = url.replace(/\/+$/, '').split(/[/:]/).pop() ?? ''
  return last.replace(/\.git$/, '')
}

// Fetches every branch of `url` into its mirror, at most once per apply.
async function fetchMirror(ctx: SummonContext, url: string, fetched: Set<string>): Promise<string> {
  const dir = mirrorPath(ctx.area, url)
  if (fetched.has(dir)) return dir
  await mkdir(dirname(dir), { recursive: true })
  if (!await exists(join(dir, 'HEAD'))) {
    const r = await git(tmpdir(), ['init', '--bare', '-q', dir])
    if (r.code !== 0) throw new Error(`cannot create the mirror ${dir}: ${r.stderr.trim()}`)
  }
  const { env } = await sourceEnv(ctx, url)
  const f = await git(dir, ['fetch', '--prune', '-q', '--', url, '+refs/heads/*:refs/heads/*'], { env: mergeEnv(env), timeoutMs: 900_000 })
  if (f.code !== 0) throw new Refusal(`fetching ${url} failed: ${f.stderr.trim().split('\n').slice(-2).join(' ')}`)
  fetched.add(dir)
  return dir
}

// ---- acquisition --------------------------------------------------------------------

export interface AcquireOptions { dry: boolean; name?: string; fetched: Set<string>; seen: Map<string, AcquiredRepo> }
export interface AcquiredRepo {
  url: string; commit: string; name: string; path: string; category: RepoCategory
  repo: GiteaRepo | null // null: a dry run of an absent repository
  action: 'create' | 'move' | 'kept' | 'ahead'
  submodules: AcquiredRepo[]
}

async function localHead(ctx: SummonContext, owner: string, name: string): Promise<string | null> {
  const g = needGitea(ctx)
  const r = await git(tmpdir(), ['ls-remote', '--', g.cloneUrl(owner, name), 'refs/heads/main'], { env: await g.gitEnv(), timeoutMs: 60_000 })
  if (r.code !== 0) throw new Error(`reading ${owner}/${name} on ${g.url} failed: ${r.stderr.trim()}`)
  return r.stdout.trim().split(/\s/)[0] || null
}

const isAncestor = async (dir: string, a: string, b: string) => (await git(dir, ['merge-base', '--is-ancestor', a, b])).code === 0

// Where `head` stands relative to `commit` in the mirror (local objects fetched when needed).
async function relation(ctx: SummonContext, mirror: string, owner: string, name: string, head: string, commit: string): Promise<'equal' | 'behind' | 'ahead' | { diverged: string } | 'unrelated'> {
  if (head === commit) return 'equal'
  if ((await git(mirror, ['cat-file', '-e', `${head}^{commit}`])).code !== 0) {
    const g = needGitea(ctx)
    const f = await git(mirror, ['fetch', '-q', '--', g.cloneUrl(owner, name), `+refs/heads/main:refs/summon-local/${owner}/${name}`], { env: await g.gitEnv(), timeoutMs: 600_000 })
    if (f.code !== 0) throw new Error(`fetching the local ${owner}/${name} failed: ${f.stderr.trim()}`)
  }
  if (await isAncestor(mirror, head, commit)) return 'behind'
  if (await isAncestor(mirror, commit, head)) return 'ahead'
  const base = await git(mirror, ['merge-base', head, commit])
  return base.code === 0 && base.stdout.trim() ? { diverged: base.stdout.trim() } : 'unrelated'
}

// A submodule URL relative to its superproject's source, as Git resolves it.
// Only ../<name>.git (same owner) is accepted: under the local owner it must resolve again.
function submoduleSource(source: string, url: string, path: string): string {
  if (!/^\.\.\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(url)) throw new Refusal(`submodule ${path} has URL "${url}", which would not resolve after acquisition (only ../<name>.git, beside its superproject, is acquired)`)
  if (/^[a-z+]+:\/\//.test(source)) return new URL(url, source.replace(/\/*$/, '/')).toString()
  if (source.startsWith('/')) return posix.join(source, url)
  throw new Refusal(`cannot resolve submodule ${path} (${url}) against ${source}`)
}

// Acquires `url` at `commit` into <owner>/<name> on this Gitea, then its
// submodules at the commits it pins. Fast-forward only.
export async function acquire(ctx: SummonContext, src: { url: string; commit: string; path?: string; project?: string }, o: AcquireOptions, steps: SummonStep[]): Promise<AcquiredRepo> {
  const g = needGitea(ctx)
  // A 7-39 hex abbreviation is resolved after the fetch, and only when it names one commit there; a plan's
  // commit stays a full id (the catalog checks that), so what a plan pins is never ambiguous.
  const abbreviated = !COMMIT_PATTERN.test(src.commit) && /^[0-9a-f]{7,39}$/.test(src.commit)
  if (!abbreviated && !COMMIT_PATTERN.test(src.commit)) throw new Refusal(`"${src.commit}" is not a commit id: give 40 hex, or an abbreviation of 7 or more hex digits (it is expanded against ${src.url} after fetching)`)
  const name = o.name ?? repositoryName(src.url)
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(name)) throw new Refusal(`"${name}" (from ${src.url}) is not a repository name`)
  const path = src.path ?? '.'
  const mirror = await fetchMirror(ctx, src.url, o.fetched)
  if (abbreviated) {
    const r = await git(mirror, ['rev-parse', '--verify', '-q', `${src.commit}^{commit}`])
    const full = r.stdout.trim()
    if (r.code !== 0 || !COMMIT_PATTERN.test(full)) throw new Refusal(`${src.url} has no single commit starting ${src.commit} (unknown or ambiguous); give more digits or the full 40-hex id (git rev-parse in a clone expands it)`)
    steps.push({ name: `expand ${src.commit}`, status: 'done', detail: `${src.commit} is ${full} in ${src.url}` })
    src = { ...src, commit: full }
  }
  const key = `${name}@${src.commit}`
  const known = o.seen.get(key)
  if (known) return known
  if ((await git(mirror, ['cat-file', '-e', `${src.commit}^{commit}`])).code !== 0) throw new Refusal(`${src.url} has no commit ${src.commit} (on any branch)`)
  if (src.project) {
    const pt = await git(mirror, ['show', `${src.commit}:project.yaml`])
    const parsed = pt.code === 0 ? parseProject(pt.stdout) : null
    if (!parsed?.ok) throw new Refusal(`${src.url} at ${short(src.commit)} has no readable project.yaml; it is not a project root`)
    if (parsed.model.id !== src.project) throw new Refusal(`${src.url} at ${short(src.commit)} is project "${parsed.model.id}", not "${src.project}"`)
  }
  const label = `${g.owner}/${name}`
  let repo = await g.repo(g.owner, name)
  const head = repo ? await localHead(ctx, g.owner, name) : null
  let action: AcquiredRepo['action']
  if (!head) {
    action = 'create'
    if (o.dry) steps.push({ name: `acquire ${label}`, status: 'would', detail: `${repo ? 'push to the empty' : 'create'} ${label} at ${short(src.commit)} from ${src.url}` })
    else {
      repo ??= await g.createRepo(name, `acquired from ${src.url}`)
      const p = await git(mirror, ['push', '-q', '--', g.cloneUrl(g.owner, name), `${src.commit}:refs/heads/main`], { env: await g.gitEnv(), timeoutMs: 900_000 })
      if (p.code !== 0) throw new Error(`pushing ${short(src.commit)} to ${label} failed: ${p.stderr.trim()}`)
      steps.push({ name: `acquire ${label}`, status: 'done', detail: `main at ${short(src.commit)} with its history, from ${src.url}` })
    }
  } else {
    const rel = await relation(ctx, mirror, g.owner, name, head, src.commit)
    if (rel === 'equal') { action = 'kept'; steps.push({ name: `acquire ${label}`, status: 'kept', detail: `main is ${short(src.commit)}` }) }
    else if (rel === 'ahead') { action = 'ahead'; steps.push({ name: `acquire ${label}`, status: 'kept', detail: `main ${short(head)} already contains ${short(src.commit)} (local work after it)` }) }
    else if (rel === 'behind') {
      action = 'move'
      if (o.dry) steps.push({ name: `move ${label}`, status: 'would', detail: `fast-forward main ${short(head)} → ${short(src.commit)}` })
      else {
        const p = await git(mirror, ['push', '-q', '--', g.cloneUrl(g.owner, name), `${src.commit}:refs/heads/main`], { env: await g.gitEnv(), timeoutMs: 900_000 })
        if (p.code !== 0) throw new Error(`fast-forwarding ${label} to ${short(src.commit)} failed: ${p.stderr.trim()}`)
        steps.push({ name: `move ${label}`, status: 'done', detail: `main ${short(head)} → ${short(src.commit)} (fast-forward)` })
      }
    } else if (rel === 'unrelated') throw new Refusal(`${label} exists here with history unrelated to ${src.url}; nothing was changed. Another name, or removing it, is a person's decision`)
    else throw new Refusal(`${label} main ${short(head)} and the plan's ${short(src.commit)} diverged from ${short(rel.diverged)}; apply only fast-forwards. Merge them (a person's or an agent's work), then name the merged commit in the plan`)
  }
  const out: AcquiredRepo = { url: src.url, commit: src.commit, name, path, category: path === '.' ? 'root' : categoryOf(path), repo, action, submodules: [] }
  o.seen.set(key, out)
  // Submodules, at the commits this one pins.
  const gm = await git(mirror, ['show', `${src.commit}:.gitmodules`])
  if (gm.code === 0) {
    for (const m of gitmodules(gm.stdout)) {
      const t = await git(mirror, ['ls-tree', src.commit, '--', m.path])
      const pin = /^160000 commit ([0-9a-f]{40})\t/.exec(t.stdout)
      if (!pin) { steps.push({ name: `submodule ${m.path}`, status: 'kept', detail: 'no gitlink at this commit; not acquired' }); continue }
      out.submodules.push(await acquire(ctx, { url: submoduleSource(src.url, m.url, m.path), commit: pin[1], path: m.path }, { ...o, name: undefined }, steps))
    }
  }
  return out
}

// Registers what acquire() put on Gitea and records each repository's upstream.
async function registerAcquired(ctx: SummonContext, a: AcquiredRepo, steps: SummonStep[], project?: string): Promise<void> {
  const g = needGitea(ctx)
  for (const s of a.submodules) await registerAcquired(ctx, s, steps)
  const repo = a.repo ?? await g.repo(g.owner, a.name)
  if (!repo) throw new Error(`${g.owner}/${a.name} is not on Gitea after acquisition`)
  if (a.category === 'root') {
    if (!project) throw new Error('a root repository is registered with its project')
    const reg = await loadRegistry(ctx.registryFile)
    const has = reg.projects.find(p => p.id === project)
    if (has && has.root !== repoKey(repo.id)) throw new Refusal(`project "${project}" is already registered with another root repository (${has.root}); nothing was registered`)
    if (!has) {
      const r = await registerGiteaProject(ctx, repo.owner, repo.name)
      steps.push({ name: `register ${project}`, status: 'done', detail: r.message })
    } else steps.push({ name: `register ${project}`, status: 'kept', detail: 'registered' })
  } else {
    try {
      const r = await registerRepository(ctx.registryFile, repo, a.category)
      if (r.status === 'registered') steps.push({ name: `register ${repo.fullName}`, status: 'done', detail: a.category })
    } catch (e) {
      if (!(e instanceof RegistryError)) throw e
      steps.push({ name: `register ${repo.fullName}`, status: 'kept', detail: e.message })
    }
  }
  if (await recordUpstream(ctx.registryFile, repoKey(repo.id), { url: a.url, commit: a.commit })) steps.push({ name: `upstream ${repo.fullName}`, status: 'done', detail: `${a.url} @ ${short(a.commit)}` })
}

// ---- a shared remote (shared_remote p1) -------------------------------------------------

// A project used in place on another installation's Gitea on the LAN (`state: shared`, `agdev core summon acquire
// --shared`): nothing is copied into this Gitea. The source is fetched into the mirror to check the entry (the
// commit exists, it is on the remote's default branch, the root's project.yaml names the project, every
// submodule resolves beside it on the same server and has the commit its parent pins); then the root and its
// submodules are registered with their origin, and the project is bound to that root. A project already
// registered with another root (its former copy here) is rebound, and the former root stops following; it stays
// registered with its history. The workspace is obtained from the remote, or an existing one is retargeted: its
// origin (and its submodules') set to the remote, fetched, fast-forwarded only when clean and on main; local work
// is never discarded. Repeating it changes nothing.
export interface SharedRepo { url: string; owner: string; name: string; path: string; category: RepoCategory; commit: string; repo: GiteaRepo | null; submodules: SharedRepo[] }

function ownerNameOf(url: string): { owner: string; name: string } | null {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean)
    if (parts.length < 2) return null
    return { owner: parts[parts.length - 2], name: parts[parts.length - 1].replace(/\.git$/, '') }
  } catch { return null }
}

async function checkShared(ctx: SummonContext, src: { url: string; commit: string; path?: string; project?: string }, fetched: Set<string>, steps: SummonStep[], depth = 0): Promise<SharedRepo> {
  const local = needGitea(ctx)
  if (!COMMIT_PATTERN.test(src.commit)) throw new Refusal(`"${src.commit}" is not a full commit id (40 hex)`)
  const origin = originOf(src.url)
  const at = ownerNameOf(src.url)
  if (!origin || !at) throw new Refusal(`${src.url} is not a repository URL of a Gitea (<scheme>://<host>/<owner>/<name>.git)`)
  const path = src.path ?? '.'
  const mirror = await fetchMirror(ctx, src.url, fetched)
  if ((await git(mirror, ['cat-file', '-e', `${src.commit}^{commit}`])).code !== 0) throw new Refusal(`${src.url} has no commit ${src.commit} (on any branch)`)
  if (src.project) {
    const pt = await git(mirror, ['show', `${src.commit}:project.yaml`])
    const parsed = pt.code === 0 ? parseProject(pt.stdout) : null
    if (!parsed?.ok) throw new Refusal(`${src.url} at ${short(src.commit)} has no readable project.yaml; it is not a project root`)
    if (parsed.model.id !== src.project) throw new Refusal(`${src.url} at ${short(src.commit)} is project "${parsed.model.id}", not "${src.project}"`)
  }
  const g = local.remote(origin, at.owner)
  const repo = await g.repo(at.owner, at.name).catch(e => { throw new Refusal(`${src.url}: ${(e as Error).message}`) })
  if (!repo) throw new Refusal(`${at.owner}/${at.name} does not exist on ${origin}`)
  const branch = repo.defaultBranch
  const tip = (await git(mirror, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`])).stdout.trim()
  if (!tip) throw new Refusal(`${src.url} has no branch ${branch} (its default)`)
  if (path === '.' && !(await isAncestor(mirror, src.commit, tip))) throw new Refusal(`${short(src.commit)} is not on ${src.url} ${branch} (${short(tip)}); a shared registration names a commit of the default branch`)
  steps.push({ name: `check ${repo.fullName}`, status: 'done', detail: `${origin}: ${branch} at ${short(tip)}${path === '.' ? ` contains ${short(src.commit)}` : `; ${path} pinned at ${short(src.commit)} is there`}` })
  const out: SharedRepo = { url: src.url, owner: repo.owner, name: repo.name, path, category: path === '.' ? 'root' : categoryOf(path), commit: src.commit, repo, submodules: [] }
  const gm = await git(mirror, ['show', `${src.commit}:.gitmodules`])
  if (gm.code === 0 && depth < 8) {
    for (const m of gitmodules(gm.stdout)) {
      const t = await git(mirror, ['ls-tree', src.commit, '--', m.path])
      const pin = /^160000 commit ([0-9a-f]{40})\t/.exec(t.stdout)
      if (!pin) { steps.push({ name: `submodule ${m.path}`, status: 'kept', detail: 'no gitlink at this commit' }); continue }
      const url = submoduleSource(src.url, m.url, m.path)
      if (originOf(url) !== origin) throw new Refusal(`submodule ${m.path} (${m.url}) is not on ${origin}`)
      const sub = await checkShared(ctx, { url, commit: pin[1], path: path === '.' ? m.path : `${path}/${m.path}` }, fetched, steps, depth + 1)
      out.submodules.push(sub)
    }
  }
  return out
}

// Points an existing workspace at the shared remote: origin and its submodules' URLs, fetched; main fast-forwarded
// when clean and only behind. Local commits and changes are kept and said.
async function retargetWorkspace(ctx: SummonContext, path: string, url: string, label: string, dry: boolean, steps: SummonStep[]): Promise<boolean> {
  const src = sourceRootOf(path)
  const cur = (await git(src, ['remote', 'get-url', 'origin'])).stdout.trim()
  const env = await needGitea(ctx).gitEnv()
  if (cur !== url) {
    if (dry) { steps.push({ name: `workspace ${label}`, status: 'would', detail: `origin ${cur || '(none)'} → ${url}; fetch; fast-forward main when clean` }); return true }
    await git(src, ['remote', 'set-url', 'origin', url])
    await git(src, ['submodule', 'sync', '--recursive'])
    steps.push({ name: `workspace ${label}`, status: 'done', detail: `origin ${cur || '(none)'} → ${url}` })
  }
  if (dry) return false
  const f = await git(src, ['fetch', '-q', 'origin'], { env, timeoutMs: 600_000 })
  if (f.code !== 0) { steps.push({ name: `workspace ${label}`, status: 'failed', detail: `fetching ${url} failed: ${f.stderr.trim().split('\n').pop()}` }); return cur !== url }
  const branch = (await git(src, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim()
  const dirty = (await git(src, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim()
  const head = (await git(src, ['rev-parse', 'HEAD'])).stdout.trim()
  const remote = (await git(src, ['rev-parse', '--verify', '-q', 'refs/remotes/origin/main'])).stdout.trim()
  await git(src, ['branch', '-q', '--set-upstream-to=origin/main', 'main'])
  if (!remote || head === remote) return cur !== url
  if (branch !== 'main' || dirty || !(await isAncestor(src, head, remote))) {
    steps.push({ name: `workspace ${label}`, status: 'kept', detail: `not moved to ${short(remote)}: ${branch !== 'main' ? `on ${branch || 'a detached HEAD'}` : dirty ? 'local changes (kept)' : `main ${short(head)} has commits the shared remote lacks (kept)`}` })
    return cur !== url
  }
  const m = await git(src, ['merge', '-q', '--ff-only', remote], { env })
  if (m.code !== 0) { steps.push({ name: `workspace ${label}`, status: 'failed', detail: `fast-forward failed: ${m.stderr.trim().slice(0, 300)}` }); return true }
  await git(src, ['submodule', 'update', '--init', '--recursive'], { env, timeoutMs: 600_000 })
  steps.push({ name: `workspace ${label}`, status: 'done', detail: `main ${short(head)} → ${short(remote)} (fast-forward)` })
  return true
}

// Registers a checked shared project: its repositories with their origin, the project bound to the root, a
// workspace obtained or retargeted. Returns the actions taken (or, dry, that would be).
export async function registerShared(ctx: SummonContext, a: SharedRepo, project: string, dry: boolean, steps: SummonStep[]): Promise<string[]> {
  const actions: string[] = []
  const origin = originOf(a.url)!
  const all = (x: SharedRepo): SharedRepo[] => [x, ...x.submodules.flatMap(all)]
  let reg = await loadRegistry(ctx.registryFile)
  for (const x of all(a)) {
    const key = repoKey(x.repo!.id, origin)
    if (reg.repositories.some(r => r.key === key)) continue
    actions.push('register')
    if (dry) { steps.push({ name: `register ${x.owner}/${x.name}`, status: 'would', detail: `${x.category} on ${origin} (${key})` }); continue }
    await registerRepository(ctx.registryFile, x.repo!, x.category, new Date(), origin)
    steps.push({ name: `register ${x.owner}/${x.name}`, status: 'done', detail: `${x.category} on ${origin} (${key})` })
  }
  const rootKey = repoKey(a.repo!.id, origin)
  const has = reg.projects.find(p => p.id === project)
  if (!has) {
    actions.push('register')
    if (dry) steps.push({ name: `register ${project}`, status: 'would', detail: `project ${project}, root ${rootKey}` })
    else { await registerProject(ctx.registryFile, project, rootKey); steps.push({ name: `register ${project}`, status: 'done', detail: `project ${project}, root ${rootKey} (shared remote)` }) }
  } else if (has.root !== rootKey) {
    actions.push('convert')
    const former = reg.repositories.find(r => r.key === has.root)
    const formerLabel = former ? `${former.gitea.origin ? `${former.gitea.origin}/` : ''}${former.gitea.owner}/${former.gitea.name} (${former.key})` : has.root
    if (dry) steps.push({ name: `convert ${project}`, status: 'would', detail: `root ${formerLabel} → ${rootKey} (shared remote); the former root stays registered${former?.upstream?.follow ? ' and stops following' : ''}` })
    else {
      await rebindProject(ctx.registryFile, project, rootKey)
      if (former?.upstream?.follow) await setFollow(ctx.registryFile, former.key, { follow: false })
      steps.push({ name: `convert ${project}`, status: 'done', detail: `root ${formerLabel} → ${rootKey} (shared remote); the former root stays registered${former?.upstream?.follow ? ', no longer followed' : ''}` })
    }
  } else steps.push({ name: `register ${project}`, status: 'kept', detail: `root ${rootKey} (shared remote)` })
  reg = await loadRegistry(ctx.registryFile)
  const ws = workspaceOf(reg, project)
  if (!ws) {
    actions.push('obtain')
    if (dry) steps.push({ name: `obtain ${project}`, status: 'would', detail: `a workspace cloned from ${a.url}` })
    else { const ob = await obtainWorkspace(ctx, project); steps.push({ name: `obtain ${project}`, status: 'done', detail: ob.message }) }
  } else if (await retargetWorkspace(ctx, ws.path, needGitea(ctx).remote(origin, a.owner).cloneUrl(a.owner, a.name), ws.id, dry, steps)) actions.push('retarget')
  return actions
}

export async function acquireShared(ctx: SummonContext, o: { url: string; commit: string; project: string; dry?: boolean }, fetched = new Set<string>()) {
  const steps: SummonStep[] = []
  const origin = originOf(o.url)
  if (origin && origin === originOf(needGitea(ctx).url)) throw new Refusal(`${o.url} is on this installation's own Gitea: register it (agdev core projects register) instead of as a shared remote`)
  const a = await checkShared(ctx, { url: o.url, commit: o.commit, project: o.project }, fetched, steps)
  const actions = await registerShared(ctx, a, o.project, !!o.dry, steps)
  return { checked: a, actions, steps }
}

// One repository acquired on its own (`agdev core summon acquire`): no plan, no roles.
export async function acquireOne(ctx: SummonContext, o: { url: string; commit: string; name?: string; register?: boolean; project?: string; dry?: boolean; shared?: boolean }) {
  const steps: SummonStep[] = []
  try {
    if (o.shared) {
      if (!o.project) throw new Refusal('a shared remote is registered as a project: name it with --project <id>')
      const r = await acquireShared(ctx, { url: o.url, commit: o.commit, project: o.project, dry: o.dry })
      return { ok: true, message: `${o.project}: shared remote ${o.url}${r.actions.length ? ` (${o.dry ? 'would ' : ''}${[...new Set(r.actions)].join(', ')})` : ' (nothing to change)'}`, steps: r.steps }
    }
    const a = await acquire(ctx, { url: o.url, commit: o.commit, project: o.project }, { dry: !!o.dry, name: o.name, fetched: new Set(), seen: new Map() }, steps)
    if (o.register && !o.dry) await registerAcquired(ctx, a, steps, o.project)
    return { ok: true, message: `${needGitea(ctx).owner}/${a.name}: ${a.action}`, steps, acquired: a }
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, message: `refused: ${e.message}`, steps }
    throw e
  }
}

// ---- following a home (update_from_parent p1, docs/summon.md *Follow*) --------------------

// A followed copy: a repository whose truth is its home (upstream.url, on another installation's Gitea).
// Following is acquire aimed at the home's branch head: fetched into the mirror, the local main
// fast-forwarded, upstream.commit recorded. A local main that is not an ancestor of the home's head is
// reported (listing, owner alert), never repaired here. What each check saw is kept beside the mirrors.
export const FOLLOW_INTERVAL_MS = 5 * 60_000
const followFile = (area: string) => join(summonDir(area), 'follow.json')
export interface FollowSeen { checked: string; home?: string; local?: string; moved?: string; unreachableSince?: string; problem?: string; diverged?: { local: string; home: string }; conflicts?: string[]; workspace?: string; brought?: { at: string; notes: string[] } }
type FollowState = Record<string, FollowSeen>
async function readFollow(area: string): Promise<FollowState> {
  const t = await readTextOrNull(followFile(area)).catch(() => null)
  if (!t) return {}
  try { const o = JSON.parse(t); return isObj(o) ? o as FollowState : {} } catch { return {} }
}
async function writeSeen(area: string, key: string, seen: FollowSeen) {
  await mkdir(summonDir(area), { recursive: true })
  await withLock(followFile(area), async () => {
    const s = await readFollow(area)
    s[key] = seen
    await atomicWrite(followFile(area), `${JSON.stringify(s, null, 1)}\n`)
  }, { what: 'the follow state', timeoutMs: 10_000 })
}

// The owner's alert (install/runtime/agdev_alert.py, when the service was given its route): once per occurrence.
// A CLI process (`agdev core summon follow --now`) has no unit environment: it uses the installation's own tool and route
// when both are there (<root>/config/install/runtime, <root>/data/state/alerts; update_from_parent p2).
export function ownerAlert(o: { event: string; key: string; text: string; state?: 'occurrence' | 'recovery'; severity?: 'warning' | 'info'; area?: string }): string {
  let tool = process.env.AGDEV_ALERT_TOOL, cfg = process.env.AGDEV_ALERTS
  if ((!tool || !cfg) && o.area) {
    const root = installationRoot(o.area)
    const t = join(root, 'config', 'install', 'runtime', 'agdev_alert.py'), c = join(root, 'data', 'state', 'alerts', 'alerts.json')
    if (existsSync(t) && existsSync(c)) { tool = t; cfg = c }
  }
  if (!tool || !cfg) { console.error(`owner alert (no route): ${o.text}`); return 'no route' }
  const p = spawn('python3', [tool, '--config', cfg, 'send', '--severity', o.severity ?? 'warning', '--event', o.event, '--state', o.state ?? 'occurrence', '--key', o.key, '--text', o.text], { stdio: 'ignore', detached: true })
  p.on('error', () => null)
  p.unref()
  return 'sent'
}

export interface FollowResult { repository: string; key: string; home: string; branch: string; status: 'equal' | 'moved' | 'merged' | 'ahead' | 'diverged' | 'conflict' | 'unreachable' | 'failed'; local: string | null; homeHead: string | null; detail: string; conflicts?: string[]; workspace?: string; brought?: string[] }

// Combines `local` and `home` in a bare repository holding both, without a checkout (update_from_parent p2):
// the merge commit, or the paths that conflict. Nothing is written to any branch.
const FOLLOW_IDENTITY = { 'user.name': 'agdev follow', 'user.email': 'agdev-follow@agdev.invalid' }
async function combine(dir: string, local: string, home: string, message: string): Promise<{ commit: string } | { conflicts: string[] } | { error: string }> {
  const m = await git(dir, ['merge-tree', '--write-tree', '--name-only', '--no-messages', local, home], { timeoutMs: 300_000 })
  const lines = m.stdout.split('\n').map(l => l.trim()).filter(Boolean)
  if (m.code === 1) return { conflicts: lines.slice(1) }
  if (m.code !== 0 || !/^[0-9a-f]{40,64}$/.test(lines[0] ?? '')) return { error: `git merge-tree failed: ${m.stderr.trim() || `exit ${m.code}`}` }
  const c = await git(dir, ['commit-tree', lines[0], '-p', local, '-p', home, '-m', message], { config: FOLLOW_IDENTITY })
  if (c.code !== 0) return { error: `git commit-tree failed: ${c.stderr.trim()}` }
  return { commit: c.stdout.trim() }
}
const conflictText = (paths: string[]) => `${paths.slice(0, 8).join(', ')}${paths.length > 8 ? ` and ${paths.length - 8} more` : ''}`

// The project workspaces whose root is this repository, brought forward by the conservative sync (clean and
// only behind; anything else is left and said). Best effort: the repository's main has moved either way.
async function syncProjectWorkspaces(ctx: SummonContext, key: string): Promise<string | undefined> {
  const reg = await loadRegistry(ctx.registryFile)
  const projects = reg.projects.filter(p => p.root === key).map(p => p.id)
  if (!projects.length) return undefined
  const { syncWorkspaceOnce } = await import('./workspaceSweep.ts')
  const { Workspace } = await import('./workspace.ts')
  const out: string[] = []
  for (const w of reg.workspaces.filter(w => w.project && projects.includes(w.project))) {
    if (!await exists(w.path)) continue
    const r = await syncWorkspaceOnce(ctx, new Workspace(w), { wait: true }).then(x => x!, e => ({ ok: false, message: (e as Error).message }))
    out.push(`workspace ${w.id}: ${r.ok ? r.message : `not moved — ${r.message}`}`)
  }
  return out.join('; ') || undefined
}

// The repositories a followed project root pins (update_from_parent p3): every submodule of `commit` whose URL
// resolves beside the home's is made present here — acquired from the home at the pinned commit and registered
// (acquire), and followed when it is a study/ or wedo/ submodule. One already registered is left as it is (cheap:
// one registry read per check). A notice per repository brought; a refusal is said, never thrown.
async function bringPinned(ctx: SummonContext, mirror: string, home: string, commit: string): Promise<string[]> {
  const gm = await git(mirror, ['show', `${commit}:.gitmodules`])
  if (gm.code !== 0) return []
  const g = needGitea(ctx)
  const notes: string[] = []
  for (const m of gitmodules(gm.stdout)) {
    let source: string
    try { source = submoduleSource(home, m.url, m.path) } catch { continue }
    const name = repositoryName(source)
    const reg = await loadRegistry(ctx.registryFile)
    if (reg.repositories.some(r => r.gitea.owner === g.owner && r.gitea.name === name)) continue
    const t = await git(mirror, ['ls-tree', commit, '--', m.path])
    const pin = /^160000 commit ([0-9a-f]{40})\t/.exec(t.stdout)
    if (!pin) continue
    const label = `${g.owner}/${name}`
    try {
      const steps: SummonStep[] = []
      const a = await acquire(ctx, { url: source, commit: pin[1], path: m.path }, { dry: false, fetched: new Set(), seen: new Map() }, steps)
      await registerAcquired(ctx, a, steps)
      const entry = (await loadRegistry(ctx.registryFile)).repositories.find(r => r.gitea.owner === g.owner && r.gitea.name === name)
      if (entry && (a.category === 'study' || a.category === 'wedo')) {
        await setFollow(ctx.registryFile, entry.key, { follow: true, url: source, commit: pin[1] })
        const f = await followOne(ctx, entry.key).catch(e => ({ status: 'failed', detail: (e as Error).message }))
        notes.push(`acquired ${label} (${m.path}, ${a.action} at ${short(pin[1])}), now followed: ${f.status} — ${f.detail}`)
      } else notes.push(`acquired ${label} (${m.path}, ${a.action} at ${short(pin[1])}), registered as ${a.category}`)
    } catch (e) {
      notes.push(`${label} (${m.path}) pinned at ${short(pin[1])} is absent here and was not acquired: ${(e as Error).message}`)
    }
  }
  return notes
}

// A repository on a shared remote is never followed (shared_remote p1): it is the truth itself.
const followedOf = (reg: Registry) => reg.repositories.filter(r => r.upstream?.follow && !r.gitea.origin)
export function findRepository(reg: Registry, name: string): RepoEntry | undefined {
  const n = name.replace(/^repo:/, '')
  const byKey = reg.repositories.find(r => r.key === n)
  if (byKey) return byKey
  // shared_remote p1: a converted project has its former copy here and the shared repository under one owner/name.
  const hits = reg.repositories.filter(r => `${r.gitea.owner}/${r.gitea.name}` === n || (!n.includes('/') && r.gitea.name === n))
  if (hits.length > 1) throw new RequestError(409, `${n} names ${hits.length} registered repositories (${hits.map(r => `${r.key}${r.gitea.origin ? ` on ${r.gitea.origin}` : ''}`).join(', ')}); name one by its key`)
  return hits[0]
}

// One check of one followed repository, under its own lock (the timer, a run copy, an integration and
// `agdev core summon follow --now` may ask at once).
export async function followOne(ctx: SummonContext, key: string): Promise<FollowResult> {
  const g = needGitea(ctx)
  return withLock(join(summonDir(ctx.area), `follow-${key.replace(/[^A-Za-z0-9_-]/g, '_')}`), async () => {
    const entry = (await loadRegistry(ctx.registryFile)).repositories.find(r => r.key === key)
    if (!entry?.upstream?.follow || entry.gitea.origin) throw new RequestError(404, `${key} is not a followed repository`)
    const up = entry.upstream, branch = up.branch ?? 'main', label = `${entry.gitea.owner}/${entry.gitea.name}`
    const prev = (await readFollow(ctx.area))[key]
    const at = new Date().toISOString()
    const out = (r: Omit<FollowResult, 'repository' | 'key' | 'home' | 'branch'>): FollowResult => ({ repository: label, key, home: up.url, branch, ...r })
    // The home's branch head, into the mirror.
    const mirror = mirrorPath(ctx.area, up.url)
    await mkdir(dirname(mirror), { recursive: true })
    if (!await exists(join(mirror, 'HEAD'))) await git(tmpdir(), ['init', '--bare', '-q', mirror])
    const { env } = await sourceEnv(ctx, up.url).catch(() => ({ env: {} as Record<string, string> }))
    const f = await git(mirror, ['fetch', '-q', '--', up.url, `+refs/heads/${branch}:refs/heads/${branch}`], { env: mergeEnv(env), timeoutMs: 60_000 })
    if (f.code !== 0) {
      const why = f.stderr.trim().split('\n').slice(-1)[0] || `exit ${f.code}`
      await writeSeen(ctx.area, key, { ...prev, checked: at, unreachableSince: prev?.unreachableSince ?? at, problem: `the home ${up.url} does not answer: ${why}` })
      return out({ status: 'unreachable', local: prev?.local ?? null, homeHead: prev?.home ?? null, detail: `the home does not answer since ${prev?.unreachableSince ?? at}: ${why}` })
    }
    const homeHead = (await git(mirror, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`])).stdout.trim()
    if (!homeHead) {
      await writeSeen(ctx.area, key, { checked: at, problem: `the home has no branch ${branch}` })
      return out({ status: 'failed', local: null, homeHead: null, detail: `${up.url} has no branch ${branch}` })
    }
    const local = await localHead(ctx, entry.gitea.owner, entry.gitea.name)
    let status: FollowResult['status'], detail: string, moved: string | undefined = prev?.moved
    let problem: string | undefined, diverged: FollowSeen['diverged'], conflicts: string[] | undefined, merged: string | undefined
    const rel = !local ? 'empty' as const : await relation(ctx, mirror, entry.gitea.owner, entry.gitea.name, local, homeHead)
    if (rel === 'equal') { status = 'equal'; detail = `main is the home's ${short(homeHead)}` }
    else if (rel === 'behind' || rel === 'empty') {
      const p = await git(mirror, ['push', '-q', '--', g.cloneUrl(entry.gitea.owner, entry.gitea.name), `${homeHead}:refs/heads/main`], { env: await g.gitEnv(), timeoutMs: 600_000 })
      if (p.code !== 0) { status = 'failed'; problem = detail = `fast-forwarding ${label} to ${short(homeHead)} failed: ${p.stderr.trim().split('\n').pop()}` }
      else { status = 'moved'; moved = at; detail = `main ${short(local)} → ${short(homeHead)} (the home's ${branch})` }
    } else if (up.merge && rel === 'ahead') {
      status = 'ahead'; detail = `main ${short(local)} has the home's ${short(homeHead)} and commits of its own`
    } else if (up.merge && typeof rel === 'object') {
      // A followed copy with its own history (update_from_parent p2): the home's head is merged when clean.
      const c = await combine(mirror, local!, homeHead, `Merge ${up.url} ${branch} ${short(homeHead)} (follow)`)
      if ('commit' in c) {
        const p = await git(mirror, ['push', '-q', '--', g.cloneUrl(entry.gitea.owner, entry.gitea.name), `${c.commit}:refs/heads/main`], { env: await g.gitEnv(), timeoutMs: 600_000 })
        if (p.code !== 0) { status = 'failed'; problem = detail = `pushing the merge of ${short(homeHead)} into ${label} failed (the local main may have moved; the next check merges again): ${p.stderr.trim().split('\n').pop()}` }
        else { status = 'merged'; moved = at; merged = c.commit; detail = `main ${short(local)} + the home's ${short(homeHead)} → ${short(c.commit)} (merged)` }
      } else if ('conflicts' in c) {
        status = 'conflict'; conflicts = c.conflicts
        diverged = { local: local!, home: homeHead }
        problem = detail = `merging the home's ${short(homeHead)} into main ${short(local)} conflicts on ${conflictText(c.conflicts)}; nothing was changed. Resolve it on this installation's main (merge ${up.url} ${branch} by hand), then the follow continues`
        if (prev?.diverged?.local !== local || prev?.diverged?.home !== homeHead)
          ownerAlert({ area: ctx.area, event: 'follow-conflict', key: `${key}:${local}:${homeHead}`, text: `${label} on this installation cannot merge its home ${up.url}: ${c.conflicts.length} conflicting path(s): ${conflictText(c.conflicts)}. Nothing was changed; resolve it by hand on this installation's main (update_from_parent p2).` })
      } else { status = 'failed'; problem = detail = c.error }
    } else {
      status = 'diverged'
      diverged = { local: local!, home: homeHead }
      problem = detail = `main ${short(local)} is not an ancestor of the home's ${short(homeHead)}${rel === 'ahead' ? ' (it has commits the home lacks)' : rel === 'unrelated' ? ' (unrelated histories)' : ` (diverged from ${short(rel.diverged)})`}; nothing was changed. Bring those commits to the home (a merge there), then follow again`
      if (prev?.diverged?.local !== local || prev?.diverged?.home !== homeHead)
        ownerAlert({ area: ctx.area, event: 'follow-diverged', key: `${key}:${local}:${homeHead}`, text: `${label} on this installation does not follow its home ${up.url}: local main ${local} is not an ancestor of the home's ${branch} ${homeHead}. Nothing was changed; the commits only here must reach the home (update_from_parent p1).` })
    }
    if (status === 'equal' || status === 'moved' || status === 'merged' || status === 'ahead') await recordUpstream(ctx.registryFile, key, { url: up.url, commit: homeHead })
    const nowLocal = status === 'moved' ? homeHead : merged ?? local
    if (prev?.diverged && !diverged) ownerAlert({ area: ctx.area, event: up.merge ? 'follow-conflict' : 'follow-diverged', key: `${key}:${prev.diverged.local}:${prev.diverged.home}`, state: 'recovery', severity: 'info', text: `${label} follows its home again (main ${short(nowLocal)}).` })
    // The project's workspace, when the main it is published from moved (step 3.2).
    const workspace = status === 'moved' || status === 'merged' ? await syncProjectWorkspaces(ctx, key).catch(e => `workspace sync failed: ${(e as Error).message}`) : prev?.workspace
    // A project root: the repositories its main pins are brought here (update_from_parent p3).
    let brought: string[] | undefined
    const pinsAt = status === 'equal' || status === 'moved' || status === 'merged' || status === 'ahead' ? nowLocal : null
    if (pinsAt && (await loadRegistry(ctx.registryFile)).projects.some(p => p.root === key)) {
      const at2 = (await git(mirror, ['cat-file', '-e', `${pinsAt}^{commit}`])).code === 0 ? pinsAt : homeHead
      brought = await bringPinned(ctx, mirror, up.url, at2).catch(e => [`bringing the pinned repositories failed: ${(e as Error).message}`])
      if (!brought.length) brought = undefined
    }
    const broughtSeen = brought ? { at, notes: brought } : prev?.brought
    await writeSeen(ctx.area, key, { checked: at, home: homeHead, local: nowLocal ?? undefined, ...(moved ? { moved } : {}), ...(problem ? { problem } : {}), ...(diverged ? { diverged } : {}), ...(conflicts ? { conflicts } : {}), ...(workspace ? { workspace } : {}), ...(broughtSeen ? { brought: broughtSeen } : {}) })
    return out({ status, local: nowLocal, homeHead, detail: brought ? `${detail}; ${brought.join('; ')}` : detail, ...(conflicts ? { conflicts } : {}), ...(workspace ? { workspace } : {}), ...(brought ? { brought } : {}) })
  }, { what: `following ${key}`, timeoutMs: 120_000 })
}

// Every followed repository (or those `only` names); one failure does not stop the others.
export async function followAll(ctx: SummonContext, o: { only?: string[]; maxAgeMs?: number } = {}): Promise<FollowResult[]> {
  const reg = await loadRegistry(ctx.registryFile)
  const state = o.maxAgeMs ? await readFollow(ctx.area) : {}
  const out: FollowResult[] = []
  for (const r of followedOf(reg)) {
    if (o.only && !o.only.includes(r.key)) continue
    const seen = state[r.key]
    if (o.maxAgeMs && seen && !seen.unreachableSince && Date.now() - Date.parse(seen.checked) < o.maxAgeMs) continue
    out.push(await followOne(ctx, r.key).catch(e => ({ repository: `${r.gitea.owner}/${r.gitea.name}`, key: r.key, home: r.upstream!.url, branch: r.upstream!.branch ?? 'main', status: 'failed' as const, local: null, homeHead: null, detail: (e as Error).message })))
  }
  return out
}

// Before a run copy of a project is made: the followed repositories its root records as submodules
// (best effort, at most once a minute each; a home that does not answer delays nothing for long).
export async function followForProject(ctx: SummonContext, root: string): Promise<void> {
  const gm = await readTextOrNull(join(root, '.gitmodules')).catch(() => null)
  if (!gm) return
  const names = new Set(gitmodules(gm).map(m => repositoryName(m.url)))
  const reg = await loadRegistry(ctx.registryFile)
  const only = followedOf(reg).filter(r => names.has(r.gitea.name)).map(r => r.key)
  if (only.length) await followAll(ctx, { only, maxAgeMs: 60_000 })
}

// Where an integration into `target` of the repository at `originUrl` goes (step 4): the home of a followed
// copy when the target is its main, else null (the local Gitea, as before).
export interface HomeRoute { repository: string; key: string; url: string; branch: string; env: Record<string, string>; credential: string; follow: () => Promise<FollowResult> }
export async function homeRoute(ctx: SummonContext, originUrl: string, target: string): Promise<HomeRoute | null> {
  if (target !== 'main' || !ctx.gitea) return null
  const base = ctx.gitea.url.replace(/\/+$/, '')
  if (!originUrl.startsWith(`${base}/`)) return null
  const [owner, name] = originUrl.slice(base.length + 1).replace(/\.git$/, '').split('/')
  const entry = (await loadRegistry(ctx.registryFile)).repositories.find(r => r.gitea.owner === owner && r.gitea.name === name)
  // A followed copy with its own history (merge) keeps its own main; it reaches the home only by --give.
  if (!entry?.upstream?.follow || entry.upstream.merge) return null
  const { env, credential } = await sourceEnv(ctx, entry.upstream.url)
  return { repository: `${owner}/${name}`, key: entry.key, url: entry.upstream.url, branch: entry.upstream.branch ?? 'main', env: mergeEnv(env), credential, follow: () => followOne(ctx, entry.key) }
}

// `agdev core summon follow <repository> --give` (update_from_parent p2): this installation's main goes to the home
// once: combined with the home's head (a merge when both have commits, refused with the paths when it
// conflicts), pushed to the home's branch, then followed. p1's home route, run by an act instead of by every
// integration. The home moving in between is combined again, at most three tries.
export interface GiveResult { ok: boolean; repository: string; home: string; branch: string; status: 'given' | 'nothing' | 'conflict' | 'failed'; pushed: string | null; detail: string; conflicts?: string[]; follow: FollowResult | null }
export async function giveOne(ctx: SummonContext, name: string): Promise<GiveResult> {
  const entry = findRepository(await loadRegistry(ctx.registryFile), name)
  if (!entry) throw new RequestError(404, `${name} is not a registered repository here`)
  if (!entry.upstream?.follow || entry.gitea.origin) throw new RequestError(409, `${entry.gitea.owner}/${entry.gitea.name} does not follow a home (agdev core summon follow <repository> first)${entry.gitea.origin ? `; it is used in place on ${entry.gitea.origin}` : ''}`)
  const up = entry.upstream, branch = up.branch ?? 'main', label = `${entry.gitea.owner}/${entry.gitea.name}`
  const res = (r: Omit<GiveResult, 'repository' | 'home' | 'branch' | 'ok'>): GiveResult => ({ ok: r.status === 'given' || r.status === 'nothing', repository: label, home: up.url, branch, ...r })
  const { env, credential } = await sourceEnv(ctx, up.url)
  const mirror = mirrorPath(ctx.area, up.url)
  return withLock(join(summonDir(ctx.area), `give-${entry.key.replace(/[^A-Za-z0-9_-]/g, '_')}`), async () => {
    let last = ''
    for (let attempt = 1; attempt <= 3; attempt++) {
      // Follow first: in merge mode the local main then already holds the home's head.
      const f = await followOne(ctx, entry.key)
      if (f.status === 'unreachable') return res({ status: 'failed', pushed: null, detail: `the home does not answer: ${f.detail}`, follow: f })
      if (f.status === 'conflict') return res({ status: 'conflict', pushed: null, detail: `nothing was given: ${f.detail}`, conflicts: f.conflicts, follow: f })
      const local = await localHead(ctx, entry.gitea.owner, entry.gitea.name)
      const homeHead = (await git(mirror, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`])).stdout.trim()
      if (!local || !homeHead) return res({ status: 'failed', pushed: null, detail: `no ${!local ? 'local main' : `home ${branch}`} to combine`, follow: f })
      const rel = await relation(ctx, mirror, entry.gitea.owner, entry.gitea.name, local, homeHead)
      if (rel === 'equal' || rel === 'behind') return res({ status: 'nothing', pushed: null, detail: `the home already has main ${short(local)}${rel === 'behind' ? ` (the home is ahead at ${short(homeHead)})` : ''}`, follow: f })
      if (rel === 'unrelated') return res({ status: 'failed', pushed: null, detail: `main ${short(local)} and the home's ${short(homeHead)} have unrelated histories; nothing was given`, follow: f })
      let give = local
      if (typeof rel === 'object') {
        const c = await combine(mirror, local, homeHead, `Merge ${label} main ${short(local)} into ${up.url} ${branch} (give)`)
        if ('conflicts' in c) return res({ status: 'conflict', pushed: null, detail: `nothing was given: combining main ${short(local)} with the home's ${short(homeHead)} conflicts on ${conflictText(c.conflicts)}`, conflicts: c.conflicts, follow: f })
        if ('error' in c) return res({ status: 'failed', pushed: null, detail: c.error, follow: f })
        give = c.commit
      }
      const p = await git(mirror, ['push', '-q', '--', up.url, `${give}:refs/heads/${branch}`], { env: mergeEnv(env), timeoutMs: 600_000 })
      if (p.code !== 0) {
        last = p.stderr.trim().split('\n').pop() ?? `exit ${p.code}`
        if (/rejected|non-fast-forward|fetch first|stale/i.test(p.stderr)) continue
        return res({ status: 'failed', pushed: null, detail: `pushing ${short(give)} to ${up.url} ${branch} failed (credential ${credential}): ${last}`, follow: f })
      }
      const after = await followOne(ctx, entry.key)
      return res({ status: 'given', pushed: give, detail: `the home's ${branch} ${short(homeHead)} → ${short(give)}${give !== local ? ` (main ${short(local)} merged with it)` : ''}; here: ${after.status} — ${after.detail}`, follow: after })
    }
    return res({ status: 'failed', pushed: null, detail: `the home kept moving; three tries were rejected: ${last}`, follow: null })
  }, { what: `giving ${entry.key}`, timeoutMs: 600_000 })
}

export interface FollowedView { repository: string; key: string; category: string; home: string; branch: string; mode: 'fast-forward' | 'merge'; recorded: string; local: string | null; homeHead: string | null; checked: string | null; moved: string | null; unreachableSince: string | null; problem: string | null; conflicts: string[]; workspace: string | null; brought: { at: string; notes: string[] } | null }

// `agdev core summon follow` without a repository: the followed ones, as last seen (no network unless `now`).
export async function followList(ctx: SummonContext, o: { now?: boolean } = {}): Promise<FollowedView[]> {
  if (o.now) await followAll(ctx)
  const reg = await loadRegistry(ctx.registryFile)
  const state = await readFollow(ctx.area)
  return Promise.all(followedOf(reg).map(async r => {
    const s = state[r.key]
    const local = await localHead(ctx, r.gitea.owner, r.gitea.name).catch(() => s?.local ?? null)
    return { repository: `${r.gitea.owner}/${r.gitea.name}`, key: r.key, category: r.category, home: r.upstream!.url, branch: r.upstream!.branch ?? 'main', mode: r.upstream!.merge ? 'merge' as const : 'fast-forward' as const, recorded: r.upstream!.commit, local, homeHead: s?.home ?? null, checked: s?.checked ?? null, moved: s?.moved ?? null, unreachableSince: s?.unreachableSince ?? null, problem: s?.problem ?? null, conflicts: s?.conflicts ?? [], workspace: s?.workspace ?? null, brought: s?.brought ?? null }
  }))
}

// `agdev core summon follow <repository> [--from <url>] [--branch <b>] [--off]`.
export async function setFollowing(ctx: SummonContext, o: { repository: string; on: boolean; from?: string; branch?: string; merge?: boolean }) {
  const reg = await loadRegistry(ctx.registryFile)
  const entry = findRepository(reg, o.repository)
  if (!entry) throw new RequestError(404, `${o.repository} is not a registered repository here (agdev core repo register <owner>/<name> --category …)`)
  if (o.on && entry.gitea.origin) throw new RequestError(409, `${entry.gitea.owner}/${entry.gitea.name} is used in place on the shared remote ${entry.gitea.origin}; there is no copy to follow`)
  if (o.from && !/^(https?|ssh|file):\/\/|^\//.test(o.from)) throw new RequestError(400, `"${o.from}" is not a Git URL`)
  const label = `${entry.gitea.owner}/${entry.gitea.name}`
  const local = o.on ? await localHead(ctx, entry.gitea.owner, entry.gitea.name) : null
  const up = await setFollow(ctx.registryFile, entry.key, { follow: o.on, url: o.from, commit: local ?? undefined, branch: o.branch, merge: o.merge })
  if (!o.on) return { ok: true, message: `${label} no longer follows ${up.url}: its main moves only by acquire or integration here`, repository: label, upstream: up, result: null }
  const result = await followOne(ctx, entry.key)
  return { ok: result.status !== 'failed', message: `${label} follows ${up.url} (${up.branch ?? 'main'}${up.merge ? ', merging' : ''}): ${result.status} — ${result.detail}`, repository: label, upstream: up, result }
}

// The service's timer: every followed repository, then every project workspace (update_from_parent p3), every
// FOLLOW_INTERVAL_MS (WFE_NO_FOLLOW=1 turns it off).
export class FollowLoop {
  private timer: ReturnType<typeof setInterval> | null = null
  private busy = false
  private ctx: SummonContext
  constructor(ctx: SummonContext) { this.ctx = ctx }
  start() {
    if (this.timer || !this.ctx.gitea) return
    setTimeout(() => void this.tick(), 30_000)
    this.timer = setInterval(() => void this.tick(), FOLLOW_INTERVAL_MS)
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null }
  async tick() {
    if (this.busy) return
    this.busy = true
    try {
      for (const r of await followAll(this.ctx)) if (r.status !== 'equal') console.log(`follow ${r.repository}: ${r.status} — ${r.detail}`)
    } catch (e) { console.error(`follow: ${(e as Error).message}`) }
    try { await syncAllWorkspaces(this.ctx) } catch (e) { console.error(`workspace sync: ${(e as Error).message}`) } finally { this.busy = false }
  }
}

// Every registered project's workspace, on every installation (update_from_parent p3): the conservative sync
// (clean, on the default branch, only behind → fast-forward; anything else is left, and shown where it always is:
// the project page, `agdev core projects`). A workspace unchanged since it was last found settled costs one published-tip
// read per root and local reads only (idle_cost_watch p1, workspaceSweep.ts). A refusal is said once per workspace
// and head, not every cycle.
const syncSaid = new Map<string, string>()
export async function syncAllWorkspaces(ctx: SummonContext): Promise<void> {
  const { sweepWorkspaces } = await import('./workspaceSweep.ts')
  await sweepWorkspaces(ctx, (w, r) => {
    if (r.ok && r.steps.some(x => x.state === 'moved')) { console.log(`workspace ${w.id}: ${r.message}`); syncSaid.delete(w.id) }
    else if (!r.ok && syncSaid.get(w.id) !== r.message) { console.log(`workspace ${w.id}: not moved — ${r.message}`); syncSaid.set(w.id, r.message) }
  })
}

// ---- the plan ------------------------------------------------------------------------

async function loadPlan(ctx: SummonContext, name?: string): Promise<{ plan: Summonplan; head: string; owner: string }> {
  const snap = await catalogSnapshot(ctx, { maxAgeMs: 0 })
  if (snap.catalog.problem === OLD_LAYOUT_PROBLEM) throw new RequestError(409, `the catalog is in ${OLD_LAYOUT_PROBLEM}`)
  const want = name || snap.setting.plan
  if (!want) throw new RequestError(400, 'no plan named, and catalog.json names none (agdev core catalog plan use <name>)')
  const p = snap.plans.find(x => x.name === want)
  if (!p) throw new RequestError(404, `no summonplan "${want}" in the catalog (${snap.plans.map(x => x.name).join(', ') || 'none yet'})`)
  if (!p.plan) throw new RequestError(400, `summonplan ${want} cannot be read: ${p.problem}`)
  const { refsOf } = await import('./catalog.ts')
  const errors = validateSummonplan(p.plan, { ...(await refsOf(ctx)), braindumps: snap.braindumps.map(b => b.path) }, want).filter(i => i.severity === 'error')
  if (errors.length) throw new RequestError(400, `summonplan ${want} has errors; nothing was applied:\n${errors.map(i => `  ${i.code}: ${i.message}`).join('\n')}`)
  return { plan: p.plan, head: snap.head, owner: snap.catalog.doc?.owner || needGitea(ctx).owner }
}

const workspaceOf = (reg: Registry, project: string) => reg.workspaces.find(w => w.project === project && w.id === project) ?? reg.workspaces.find(w => w.project === project)

// ---- roles ---------------------------------------------------------------------------

export interface RolesDoc { schema: string; plan: string; catalog: string; applied: string; roles: Partial<Record<RoleName, RoleHolder>> }

export async function loadRoles(area: string): Promise<RolesDoc | null> {
  const t = await readTextOrNull(join(area, ROLES_FILE))
  if (t === null) return null
  try { const o = JSON.parse(t) as RolesDoc; return isObj(o) && isObj(o.roles) ? o : null } catch { return null }
}

// Who fills what, from the plan and the workspaces (present, or about to be obtained).
function resolveRoles(plan: Summonplan, reg: Registry, willObtain: Set<string>): { roles: RolesDoc['roles']; problems: string[] } {
  const roles: RolesDoc['roles'] = {}
  const problems: string[] = []
  for (const e of plan.entries) {
    for (const [role, v] of Object.entries(e.roles) as [RoleName, string | true][]) {
      const ws = workspaceOf(reg, e.project)?.id ?? (willObtain.has(e.project) ? e.project : null)
      if (!ws) { problems.push(`role ${role}: ${e.project} has no workspace here; the role stays unfilled`); continue }
      roles[role] = { project: e.project, workspace: ws, ...(ROLES[role].kind === 'workflow' ? { workflow: v as string } : {}) }
    }
  }
  return { roles, problems }
}

interface FileChange { file: string; before: unknown; after: unknown; changed: boolean; keys: string[] }
async function readJson(file: string): Promise<Record<string, unknown> | null> {
  const t = await readTextOrNull(file)
  if (t === null) return null
  try { const o = JSON.parse(t); return isObj(o) ? o : null } catch (e) { throw new RequestError(500, `${file} is not valid JSON (${(e as Error).message}); fix it first`) }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function setKey(o: Record<string, unknown>, k: string, v: unknown, keys: string[]) {
  if (v === undefined) { if (k in o) { delete o[k]; keys.push(`-${k}`) } return }
  if (!same(o[k], v)) { o[k] = v; keys.push(k) }
}

// The keys the roles own in the area's configuration, derived from `roles`;
// every other key is kept. `participants`: summoned projects to add to
// conversations.json projects.
async function deriveFiles(area: string, roles: RolesDoc['roles'], person: string, participants: { workspace: string; converse: string | null; discuss: string | null }[]): Promise<FileChange[]> {
  const out: FileChange[] = []
  // workers.json coordination
  {
    const file = join(area, 'workers.json')
    const before = await readJson(file)
    if (before) {
      const after = structuredClone(before)
      const keys: string[] = []
      const c = roles.coordination
      const cur = isObj(before.coordination) ? before.coordination : {}
      // The role owns workspace and workflow; worker, lane and every other key of the installation (e.g. admit) are kept.
      setKey(after, 'coordination', c ? { ...cur, worker: typeof cur.worker === 'string' ? cur.worker : before.default, lane: typeof cur.lane === 'string' ? cur.lane : 'coordination', workspace: c.workspace, workflow: c.workflow } : undefined, keys)
      out.push({ file, before, after, changed: keys.length > 0, keys })
    } else if (roles.coordination) out.push({ file, before: null, after: null, changed: false, keys: ['(workers.json is missing: coordination is not wired)'] })
  }
  // conversations.json facilitator, archive, dialogue.renderer, projects (additions)
  {
    const file = join(area, 'conversations.json')
    const before = await readJson(file)
    const needed = roles.facilitation || roles['conversation-archive'] || roles['dialogue-renderer'] || participants.length
    if (before || needed) {
      const after: Record<string, unknown> = before ? structuredClone(before) : { person, projects: [] }
      const keys: string[] = before ? [] : ['(created)']
      const f = roles.facilitation, a = roles['conversation-archive'], d = roles['dialogue-renderer']
      setKey(after, 'facilitator', f ? { workspace: f.workspace, workflow: f.workflow } : undefined, keys)
      setKey(after, 'archive', a ? { workspace: a.workspace } : undefined, keys)
      const dialogue = isObj(after.dialogue) ? { ...after.dialogue } : {}
      if (d) dialogue.renderer = RENDERER_PATH
      else delete dialogue.renderer
      setKey(after, 'dialogue', Object.keys(dialogue).length ? dialogue : undefined, keys)
      const projects = Array.isArray(after.projects) ? [...after.projects as Record<string, unknown>[]] : []
      for (const p of participants) {
        if (projects.some(x => x?.workspace === p.workspace)) continue
        projects.push({ workspace: p.workspace, ...(p.converse ? { converse: p.converse } : {}), ...(p.discuss ? { discuss: p.discuss } : {}) })
        keys.push(`projects+${p.workspace}`)
      }
      after.projects = projects
      out.push({ file, before, after, changed: keys.length > 0, keys })
    }
  }
  // submitters.json: the Observer's recovery workflow
  {
    const file = join(area, 'submitters.json')
    const before = await readJson(file)
    const r = roles.recovery
    if (before || r) {
      const after: Record<string, unknown> = before ? structuredClone(before) : { version: 1, submitters: [] }
      const keys: string[] = []
      const list = (Array.isArray(after.submitters) ? after.submitters : []) as Record<string, unknown>[]
      const i = list.findIndex(s => s?.name === 'Observer')
      const want = r ? { name: 'Observer', workflows: [`${r.project}/${r.workflow}`] } : null
      if (want && i < 0) { list.push(want); keys.push('Observer') }
      else if (want && !same(list[i].workflows, want.workflows)) { list[i] = { ...list[i], workflows: want.workflows }; keys.push('Observer') }
      else if (!want && i >= 0) { list.splice(i, 1); keys.push('-Observer') }
      after.submitters = list
      out.push({ file, before, after, changed: keys.length > 0, keys })
    }
  }
  return out
}

// ---- role deployments (conversation-page, dialogue-renderer) -------------------------

function runDeploy(cwd: string, env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise(res => {
    const child = spawn('sh', ['scripts/deploy.sh'], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    const timer = setTimeout(() => child.kill('SIGTERM'), 1_200_000)
    child.on('close', code => { clearTimeout(timer); res({ code: code ?? 1, out }) })
  })
}

// What a deployment folder serves: its `current` pointer's target, else null.
async function servedRelease(deployDir: string): Promise<string | null> {
  return readlink(join(deployDir, 'current')).catch(() => null)
}
// The last deployment per destination folder (who, which roles, how it ended, what was served after it).
interface DeployRecord { project: string; roles: string[]; status: 'done' | 'failed'; at: string; serving: string | null; detail: string; commit?: string }
const deploymentsFile = (area: string) => join(summonDir(area), 'deployments.json')

// ---- apply ---------------------------------------------------------------------------

export interface EntryReport { project: string; state: string; commit: string; status: 'done' | 'nothing' | 'pending' | 'refused' | 'failed'; actions: string[]; steps: SummonStep[]; problem?: string }
export interface ApplyReport {
  ok: boolean; dryRun: boolean; plan: string; catalog: string; continued?: string
  entries: EntryReport[]
  roles: { roles: RolesDoc['roles']; changed: boolean; problems: string[] }
  files: { file: string; changed: boolean; keys: string[] }[]
  deployments: SummonStep[]
  observer: string | null // what the observer does about a changed recovery role (it follows roles.json itself)
  message: string
}

const journalFile = (area: string) => join(summonDir(area), 'journal.json')
interface Journal { schema: 'ag.summon-journal.v1'; plan: string; catalog: string; started: string; finished?: string; entries: Record<string, { status: EntryReport['status']; at: string; steps: SummonStep[]; problem?: string }> }

async function fastForwardWorkspace(ctx: SummonContext, path: string, steps: SummonStep[], label: string) {
  const g = needGitea(ctx)
  const src = sourceRootOf(path)
  const branch = (await git(src, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim()
  const dirty = (await git(src, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim()
  if (branch !== 'main' || dirty) { steps.push({ name: `workspace ${label}`, status: 'kept', detail: `not moved: ${branch !== 'main' ? `on ${branch || 'a detached HEAD'}` : 'local changes'}; update it by hand` }); return }
  const env = await g.gitEnv()
  const f = await git(src, ['pull', '-q', '--ff-only', 'origin', 'main'], { env, timeoutMs: 600_000 })
  if (f.code !== 0) { steps.push({ name: `workspace ${label}`, status: 'failed', detail: `fast-forward failed: ${f.stderr.trim().slice(0, 300)}` }); return }
  await git(src, ['submodule', 'update', '--init', '--recursive'], { env, timeoutMs: 600_000 })
  steps.push({ name: `workspace ${label}`, status: 'done', detail: `fast-forwarded to ${short((await git(src, ['rev-parse', 'HEAD'])).stdout.trim())}` })
}

const hasWorkflow = (root: string, id: string) => exists(join(root, 'devdocs', 'workflows', `${id}.yaml`))

export async function apply(ctx: SummonContext, o: { plan?: string; dryRun?: boolean } = {}): Promise<ApplyReport> {
  const dry = !!o.dryRun
  const { plan, head, owner } = await loadPlan(ctx, o.plan)
  return withLock(journalFile(ctx.area), async () => {
    await mkdir(summonDir(ctx.area), { recursive: true })
    let journal: Journal | null = null
    let continued: string | undefined
    if (!dry) {
      const prev = await readJson(journalFile(ctx.area)) as Journal | null
      if (prev && !prev.finished && prev.plan === plan.name) { journal = prev; continued = prev.started; journal.catalog = head }
      else journal = { schema: 'ag.summon-journal.v1', plan: plan.name, catalog: head, started: new Date().toISOString(), entries: {} }
      await atomicWrite(journalFile(ctx.area), `${JSON.stringify(journal, null, 1)}\n`)
    }
    const fetched = new Set<string>(), seen = new Map<string, AcquiredRepo>()
    const entries: EntryReport[] = []
    const touched = new Set<string>() // projects obtained or moved in this apply
    const participants: { workspace: string; converse: string | null; discuss: string | null }[] = []
    const willObtain = new Set<string>()
    for (const e of plan.entries) {
      const steps: SummonStep[] = []
      const r: EntryReport = { project: e.project, state: e.state, commit: e.commit, status: 'nothing', actions: [], steps }
      try {
        let reg = await loadRegistry(ctx.registryFile)
        if (e.state === 'summoned') {
          // shared_remote p1: a project converted to a shared remote is never copied here again.
          const sharedRoot = reg.repositories.find(r => r.key === reg.projects.find(p => p.id === e.project)?.root)?.gitea.origin
          if (sharedRoot) throw new Refusal(`${e.project} is used in place on the shared remote ${sharedRoot}; nothing is acquired into this Gitea. Its plan entry is state: shared`)
          const a = await acquire(ctx, { url: e.source, commit: e.commit, project: e.project }, { dry, fetched, seen }, steps)
          const all = (x: AcquiredRepo): AcquiredRepo[] => [x, ...x.submodules.flatMap(all)]
          if (all(a).some(x => x.action === 'create')) r.actions.push('acquire')
          if (all(a).some(x => x.action === 'move')) r.actions.push('move')
          const registered = reg.projects.some(p => p.id === e.project)
          if (!registered) r.actions.push('register')
          if (!dry) await registerAcquired(ctx, a, steps, e.project)
          else if (!registered) steps.push({ name: `register ${e.project}`, status: 'would', detail: `project ${e.project} and its repositories, with upstream ${short(e.commit)}` })
          reg = await loadRegistry(ctx.registryFile)
          const ws = workspaceOf(reg, e.project)
          if (!ws) {
            r.actions.push('obtain')
            willObtain.add(e.project)
            if (dry) steps.push({ name: `obtain ${e.project}`, status: 'would', detail: 'a workspace cloned from this Gitea' })
            else {
              const ob = await obtainWorkspace(ctx, e.project)
              steps.push({ name: `obtain ${e.project}`, status: 'done', detail: ob.message })
              touched.add(e.project)
            }
          } else if (a.action === 'move') {
            if (dry) { steps.push({ name: `workspace ${ws.id}`, status: 'would', detail: 'fast-forward its checkout if it is clean and on main' }); willObtain.add(e.project) }
            else { await fastForwardWorkspace(ctx, ws.path, steps, ws.id); touched.add(e.project) }
          }
          // Conversation participation follows the workflows a summoned project has.
          const now = workspaceOf(await loadRegistry(ctx.registryFile), e.project)
          if (now || dry) {
            const root = now ? sourceRootOf(now.path) : ''
            const converse = now ? (await hasWorkflow(root, 'converse') ? 'converse' : null) : null
            const discuss = now ? (await hasWorkflow(root, 'discuss') ? 'discuss' : null) : null
            if (converse || discuss) participants.push({ workspace: now!.id, converse, discuss })
          }
        } else if (e.state === 'shared') {
          // shared_remote p1: used in place on another Gitea of the LAN; nothing is copied here.
          const sh = await acquireShared(ctx, { url: e.source, commit: e.commit, project: e.project, dry }, fetched)
          steps.push(...sh.steps)
          r.actions.push(...new Set(sh.actions))
          if (sh.actions.includes('obtain')) willObtain.add(e.project)
          if (!dry && sh.actions.length) touched.add(e.project)
          const now = workspaceOf(await loadRegistry(ctx.registryFile), e.project)
          if (now) {
            const root = sourceRootOf(now.path)
            const converse = await hasWorkflow(root, 'converse') ? 'converse' : null
            const discuss = await hasWorkflow(root, 'discuss') ? 'discuss' : null
            if (converse || discuss) participants.push({ workspace: now.id, converse, discuss })
          }
        } else {
          // adopted or created: never fetched; its registered project and workspace serve the roles.
          if (!reg.projects.some(p => p.id === e.project)) steps.push({ name: e.project, status: 'kept', detail: `${e.state}, but not registered here` })
          else if (!workspaceOf(reg, e.project) && Object.keys(e.roles).length) steps.push({ name: e.project, status: 'kept', detail: `${e.state}, but no workspace here: its roles stay unfilled` })
        }
        r.status = r.actions.length ? (dry ? 'pending' : 'done') : 'nothing'
      } catch (err) {
        if (err instanceof Refusal || err instanceof RequestError || err instanceof GiteaError) { r.status = 'refused'; r.problem = err.message; steps.push({ name: e.project, status: 'refused', detail: err.message }) }
        else { r.status = 'failed'; r.problem = (err as Error).message; steps.push({ name: e.project, status: 'failed', detail: (err as Error).message }) }
      }
      entries.push(r)
      if (journal) {
        // A continued apply keeps what the interrupted one did: an entry it finished stays done when nothing was left.
        const before = journal.entries[e.project]
        journal.entries[e.project] = before?.status === 'done' && r.status === 'nothing' ? { ...before, checked: new Date().toISOString() } as never : { status: r.status, at: new Date().toISOString(), steps, ...(r.problem ? { problem: r.problem } : {}) }
        await atomicWrite(journalFile(ctx.area), `${JSON.stringify(journal, null, 1)}\n`)
      }
    }
    // Roles, from the plan and the workspaces now present.
    const reg = await loadRegistry(ctx.registryFile)
    const { roles, problems } = resolveRoles(plan, reg, dry ? willObtain : new Set())
    const prevRoles = await loadRoles(ctx.area)
    const rolesChanged = !same(prevRoles?.roles ?? null, roles) || prevRoles?.plan !== plan.name
    const files = await deriveFiles(ctx.area, roles, owner, participants)
    for (const e of entries) {
      const mine = Object.entries(roles).filter(([, h]) => h?.project === e.project).map(([k]) => k)
      const before = Object.entries(prevRoles?.roles ?? {}).filter(([, h]) => h?.project === e.project).map(([k]) => k)
      if (!same(mine.sort(), before.sort()) || (mine.length && rolesChanged && !prevRoles)) e.actions.push('role')
    }
    // Role deployments (purify_agdev p2): once per destination folder and project. A deployment is
    // needed when the project was obtained or moved, when the folder's served pointer is missing, when
    // the holder changed, or when the last deployment there failed (a retry). A removed role's pointer
    // is cleared; its releases stay for recovery.
    const deployments: SummonStep[] = []
    const deployState = (await readJson(deploymentsFile(ctx.area)) ?? {}) as Record<string, DeployRecord>
    const byDir = new Map<string, { project: string; roles: DeployRole[] }[]>()
    for (const role of DEPLOY_ROLE_NAMES) {
      const h = roles[role]
      if (!h) continue
      const { dir } = DEPLOY_ROLES[role]
      const list = byDir.get(dir) ?? []
      const x = list.find(y => y.project === h.project)
      if (x) x.roles.push(role); else list.push({ project: h.project, roles: [role] })
      byDir.set(dir, list)
    }
    for (const [dir, holders] of byDir) {
      const deployDir = join(ctx.area, dir)
      for (const { project, roles: mine } of holders) {
        const ws = workspaceOf(reg, project) ?? (dry && willObtain.has(project) ? { id: project, path: '' } : undefined)
        if (!ws) continue
        const missing: string[] = []
        for (const role of mine) if (!await exists(join(deployDir, DEPLOY_ROLES[role].pointer))) missing.push(DEPLOY_ROLES[role].pointer)
        const changedHolder = mine.some(role => prevRoles?.roles?.[role] && prevRoles.roles[role]!.project !== project)
        const last = deployState[dir]
        const failedBefore = last?.project === project && last.status === 'failed'
        // The checkout's HEAD against the commit of this folder's last successful deployment by this project:
        // a workspace advanced by `summon acquire` (or by hand) since then is served from the old build.
        // A record without a commit (written before this was kept) counts as unknown: deployed once more.
        const headNow = ws.path && !willObtain.has(project) ? (await git(sourceRootOf(ws.path), ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim() : ''
        const stale = !!headNow && last?.project === project && last.status === 'done' && last.commit !== headNow
        const why = touched.has(project) || willObtain.has(project) ? 'obtained or moved'
          : missing.length ? `${missing.join(', ')} missing`
            : changedHolder ? 'the holder changed'
              : failedBefore ? `the last deployment failed (${last.at})`
                : stale ? (last.commit ? `the workspace is at ${short(headNow)}, deployed ${short(last.commit)}` : `the workspace is at ${short(headNow)}; the last deployment recorded no commit`) : null
        if (!why) continue
        const serving = await servedRelease(deployDir)
        entries.find(e => e.project === project)?.actions.push('deploy')
        if (dry) { deployments.push({ name: `deploy ${project}`, status: 'would', detail: `${mine.join(', ')} (${why}): scripts/deploy.sh with AGDEV_DEPLOY_DIR=${deployDir}` }); continue }
        const src = sourceRootOf(ws.path)
        const record = async (status: 'done' | 'failed', detail: string) => {
          const now = await servedRelease(deployDir)
          const commit = (await git(src, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim() || undefined
          deployState[dir] = { project, roles: mine, status, at: new Date().toISOString(), serving: now, detail, ...(status === 'done' && commit ? { commit } : {}) }
          await mkdir(summonDir(ctx.area), { recursive: true })
          await atomicWrite(deploymentsFile(ctx.area), `${JSON.stringify(deployState, null, 1)}\n`)
          deployments.push({ name: `deploy ${project}`, status, detail: status === 'done' ? `${mine.join(', ')}: ${detail}` : `${mine.join(', ')}: ${detail}; still serving: ${now ?? 'nothing'}` })
        }
        if (!await exists(join(src, 'scripts', 'deploy.sh'))) { await record('failed', `${project} has no scripts/deploy.sh (docs/summon.md, role contract)`); continue }
        await mkdir(deployDir, { recursive: true })
        const d = await runDeploy(src, { AGDEV_DEPLOY_DIR: deployDir })
        const tail = d.out.trim().split('\n').slice(-2).join(' | ').slice(0, 300)
        await record(d.code === 0 ? 'done' : 'failed', d.code === 0 ? tail : `exit ${d.code}: ${tail} (serving before: ${serving ?? 'nothing'})`)
      }
    }
    // Removed roles: the pointer stops being served; the releases stay.
    for (const role of DEPLOY_ROLE_NAMES) {
      if (roles[role] || !prevRoles?.roles?.[role]) continue
      const { dir, pointer } = DEPLOY_ROLES[role]
      if (DEPLOY_ROLE_NAMES.some(r => r !== role && roles[r] && DEPLOY_ROLES[r].dir === dir && DEPLOY_ROLES[r].pointer === pointer)) continue
      const link = join(ctx.area, dir, pointer)
      const was = await readlink(link).catch(() => null)
      if (!was) continue
      if (dry) { deployments.push({ name: `clear ${role}`, status: 'would', detail: `${dir}/${pointer} (now ${was}) is removed; ${dir}/releases stay` }); continue }
      await unlink(link)
      delete deployState[dir]
      await atomicWrite(deploymentsFile(ctx.area), `${JSON.stringify(deployState, null, 1)}\n`)
      deployments.push({ name: `clear ${role}`, status: 'done', detail: `${dir}/${pointer} removed (was ${was}); ${dir}/releases kept` })
    }
    if (!dry) {
      if (rolesChanged || !prevRoles) {
        const doc: RolesDoc = { schema: ROLES_SCHEMA, plan: plan.name, catalog: head, applied: new Date().toISOString(), roles }
        await atomicWrite(join(ctx.area, ROLES_FILE), `${JSON.stringify(doc, null, 1)}\n`)
      }
      for (const f of files) if (f.changed && f.after) await atomicWrite(f.file, `${JSON.stringify(f.after, null, 1)}\n`)
    }
    for (const e of entries) if (e.status === 'nothing' && e.actions.length) e.status = dry ? 'pending' : 'done'
    const recoveryChanged = !same(prevRoles?.roles?.recovery ?? null, roles.recovery ?? null) || !same(prevRoles?.roles?.coordination ?? null, roles.coordination ?? null) || !prevRoles
    const observer = recoveryChanged ? `the observer takes the recovery role from ${ROLES_FILE} at its next look (no restart)` : null
    const bad = entries.filter(e => e.status === 'refused' || e.status === 'failed').length + deployments.filter(d => d.status === 'failed').length
    if (journal && !dry) {
      journal.finished = new Date().toISOString()
      await atomicWrite(journalFile(ctx.area), `${JSON.stringify(journal, null, 1)}\n`)
      await rename(journalFile(ctx.area), join(summonDir(ctx.area), 'last.json'))
    }
    const changing = entries.filter(e => e.actions.length).length
    return {
      ok: bad === 0, dryRun: dry, plan: plan.name, catalog: head, ...(continued ? { continued } : {}),
      entries, roles: { roles, changed: rolesChanged, problems }, files: files.map(f => ({ file: f.file, changed: f.changed, keys: f.keys })), deployments, observer,
      message: `${dry ? 'Would apply' : 'Applied'} summonplan ${plan.name} (catalog ${short(head)}): ${changing} of ${entries.length} entries ${dry ? 'would change' : 'changed'}${bad ? `, ${bad} refused or failed` : ''}; roles ${rolesChanged ? (dry ? 'would change' : 'written') : 'unchanged'}; ${files.filter(f => f.changed).length} configuration file(s) ${dry ? 'would change' : 'changed'}.`,
    }
  }, { what: 'a summon apply', timeoutMs: 2_000 })
}

// ---- status --------------------------------------------------------------------------



// What each deployed role serves (purify_agdev p2): its pointer, and the last deployment of its folder.
async function deploymentStatus(area: string, roles: RolesDoc | null): Promise<DeploymentStatus[]> {
  const state = (await readJson(deploymentsFile(area)) ?? {}) as Record<string, DeployRecord>
  return Promise.all(DEPLOY_ROLE_NAMES.map(async role => {
    const { dir, pointer } = DEPLOY_ROLES[role]
    const last = state[dir]
    return { role, holder: roles?.roles?.[role]?.project ?? null, dir, pointer, serving: await readlink(join(area, dir, pointer)).catch(() => null), last: last ? { project: last.project, status: last.status, at: last.at, serving: last.serving, detail: last.detail } : null }
  }))
}

export async function status(ctx: SummonContext, o: { plan?: string } = {}): Promise<SummonStatus> {
  const g = needGitea(ctx)
  const roles = await loadRoles(ctx.area)
  const filled = Object.fromEntries((Object.keys(ROLES) as RoleName[]).map(r => [r, roles?.roles?.[r] ?? null]))
  const rolesFile = roles ? { plan: roles.plan, catalog: roles.catalog ?? (roles as unknown as { mind?: string }).mind ?? '', applied: roles.applied } : null // "mind": a roles.json written before user_catalog p1
  // An installation with no catalog or no plan yet: nothing is summoned, and no role is filled unless roles.json says so.
  if (!o.plan && !(await loadCatalogSetting(ctx.area))?.plan) return { plan: null, catalog: null, rolesFile, roles: filled, entries: [] as EntryStatus[], journal: null, deployments: await deploymentStatus(ctx.area, roles), note: 'no summonplan is applied here yet (agdevctl bootstrap-projects --plan <file>, or agdev core catalog init and agdev core summon apply)' }
  const { plan, head } = await loadPlan(ctx, o.plan)
  const reg = await loadRegistry(ctx.registryFile)
  const entries: EntryStatus[] = await Promise.all(plan.entries.map(async (e): Promise<EntryStatus> => {
    const project = reg.projects.find(p => p.id === e.project)
    const root = project ? reg.repositories.find(r => r.key === project.root) : undefined
    const owner = root?.gitea.owner ?? g.owner, name = root?.gitea.name ?? repositoryName(e.source)
    // shared_remote p1: a shared entry's main is the remote's.
    const sharedAt = e.state === 'shared' && root?.gitea.origin ? g.remote(root.gitea.origin, owner) : null
    const present = sharedAt
      ? await git(tmpdir(), ['ls-remote', '--', sharedAt.cloneUrl(owner, name), 'refs/heads/main'], { env: await g.gitEnv(), timeoutMs: 60_000 }).then(r => r.code === 0 ? r.stdout.trim().split(/\s/)[0] || null : null)
      : await localHead(ctx, owner, name).catch(() => null)
    const ws = workspaceOf(reg, e.project)
    const planned = Object.keys(e.roles).sort()
    const inEffect = Object.entries(roles?.roles ?? {}).filter(([, h]) => h?.project === e.project).map(([k]) => k).sort()
    let applied: Applied, detail: string
    if (e.state === 'shared' && !root?.gitea.origin) { applied = 'differs'; detail = project ? `registered with ${root ? `${root.gitea.owner}/${root.gitea.name} on this Gitea` : project.root}, not the shared remote ${e.source}: apply converts it` : 'not registered: apply registers the shared remote' }
    else if (!project || !present) { applied = 'absent'; detail = !present ? `${owner}/${name} is not on ${sharedAt ? sharedAt.url : 'this Gitea'}` : 'not registered' }
    else if (!ws) { applied = 'absent'; detail = 'no workspace here' }
    else if (!same(planned, inEffect)) { applied = 'unwired'; detail = `roles planned ${planned.join(', ') || 'none'}, in effect ${inEffect.join(', ') || 'none'}` }
    else if (e.state === 'adopted') { applied = 'adopted'; detail = present === e.commit ? 'at the described commit' : `main ${short(present)} (described at ${short(e.commit)})` }
    else if (e.state === 'created') { applied = 'created'; detail = present === e.commit ? 'made here; main is its first commit' : `made here; main ${short(present)} (created at ${short(e.commit)})` }
    else if (present === e.commit) { applied = 'applied'; detail = `main is ${short(e.commit)}` }
    else if (sharedAt) {
      const mirror = mirrorPath(ctx.area, e.source)
      const both = await exists(mirror) && (await git(mirror, ['cat-file', '-e', `${present}^{commit}`])).code === 0 && (await git(mirror, ['cat-file', '-e', `${e.commit}^{commit}`])).code === 0
      applied = both && await isAncestor(mirror, e.commit, present) ? 'ahead' : 'differs'
      detail = applied === 'ahead' ? `the shared main ${short(present)} (${sharedAt.url}) contains ${short(e.commit)}` : `the shared main ${short(present)} (${sharedAt.url}), plan ${short(e.commit)}${both ? ': not contained' : ' (not compared: not mirrored here since it moved)'}`
    }
    else {
      // The local main is fetched into the mirror (never the source) to compare it with the plan's commit.
      const mirror = mirrorPath(ctx.area, e.source)
      const rel = await exists(mirror) && (await git(mirror, ['cat-file', '-e', `${e.commit}^{commit}`])).code === 0 ? await relation(ctx, mirror, owner, name, present, e.commit).catch(() => null) : null
      applied = rel === 'ahead' ? 'ahead' : 'differs'
      detail = rel === 'ahead' ? `main ${short(present)} contains ${short(e.commit)} (local work after it)`
        : rel === 'behind' ? `main ${short(present)} is behind the plan's ${short(e.commit)}: apply moves it`
          : rel === 'unrelated' ? `main ${short(present)} is unrelated to the plan's ${short(e.commit)}`
            : rel && typeof rel === 'object' ? `main ${short(present)} and the plan's ${short(e.commit)} diverged from ${short(rel.diverged)}: apply refuses`
              : `main ${short(present)}, plan ${short(e.commit)} (not compared: the source is not mirrored here)`
    }
    return { project: e.project, state: e.state, commit: e.commit, present, repository: `${owner}/${name}`, upstream: root?.upstream ?? null, workspace: ws?.id ?? null, roles: { planned, inEffect }, applied, detail }
  }))
  return { plan: plan.name as string | null, catalog: head as string | null, rolesFile, roles: filled, entries, journal: await readJson(journalFile(ctx.area)).catch(() => null), note: '', deployments: await deploymentStatus(ctx.area, roles) }
}

// ---- a project made here (cluster_building p1) ----------------------------------

// The entry of a project this installation made (state: created): source = its root
// repository on this Gitea, commit = that repository's first commit, because = the
// grounds given (this catalog's braindumps, or cluster: paths; none is `because: []`, "no ground"). Appended to this
// installation's plan and put through the catalog (errors refuse). The project must be
// registered here and not yet in the plan.
export async function addCreatedEntry(ctx: SummonContext, o: { project: string; because: string[]; author: string; note?: string; roles?: Record<string, string | true> }) {
  const g = needGitea(ctx)
  const m = await import('./catalog.ts')
  const s = await loadCatalogSetting(ctx.area)
  if (!s) throw new RequestError(409, 'this installation has no catalog (agdev core catalog init): a created project is recorded in its plan')
  if (!s.plan) throw new RequestError(409, 'catalog.json names no plan (agdev core catalog plan use <name>)')
  const reg = await loadRegistry(ctx.registryFile)
  const project = reg.projects.find(p => p.id === o.project)
  if (!project) throw new RequestError(404, `project "${o.project}" is not registered here`)
  const root = reg.repositories.find(r => r.key === project.root)
  if (!root) throw new RequestError(409, `project "${o.project}" has no root repository on this Gitea in the registry`)
  const url = g.cloneUrl(root.gitea.owner, root.gitea.name)
  const mirror = join(summonDir(ctx.area), 'first', `${root.gitea.owner}_${root.gitea.name}.git`)
  await mkdir(dirname(mirror), { recursive: true })
  if (!await exists(join(mirror, 'HEAD'))) await git(tmpdir(), ['init', '--bare', '-q', mirror])
  const f = await git(mirror, ['fetch', '-q', '--', url, '+refs/heads/main:refs/heads/main'], { env: await g.gitEnv(), timeoutMs: 300_000 })
  if (f.code !== 0) throw new RequestError(502, `reading ${url} failed: ${f.stderr.trim()}`)
  const first = (await git(mirror, ['rev-list', '--max-parents=0', 'refs/heads/main'])).stdout.trim().split('\n').pop() ?? ''
  if (!COMMIT_PATTERN.test(first)) throw new RequestError(409, `${url} has no first commit on main`)
  const cur = await m.plan(ctx, s.plan).catch(() => null)
  if (cur?.plan?.entries.some(e => e.project === o.project)) throw new RequestError(409, `plan ${s.plan} already has an entry for ${o.project}`, { code: 'present' })
  const { appendEntry } = await import('./yamlDoc.ts')
  const entry = { project: o.project, source: url, commit: first, because: o.because, ...(o.roles && Object.keys(o.roles).length ? { roles: o.roles } : {}), state: 'created', ...(o.note ? { note: o.note } : {}) }
  const clusterGround = o.because.some(b => b.startsWith('cluster:'))
  let clusterHead: string | null = null
  if (clusterGround && s.cluster) clusterHead = (await (await import('./catalogCluster.ts')).clusterSnapshot(ctx, s, { maxAgeMs: 0 })).head
  const text = appendEntry(cur?.text ?? '', entry, { name: s.plan, ...(clusterGround && s.cluster ? { cluster: s.cluster.url, grounds: clusterHead! } : {}) })
  const r = await m.putPlan(ctx, { text, author: o.author, message: `Plan ${s.plan}: ${o.project} created here (agdev core summon create)` })
  return { ...r, entry, plan: s.plan }
}

// ---- importing a development style (summoner p5 ex1) ------------------------------

// The project and workflow that turn a wish into a proposal: the summoner the
// core's bootstrap reference brings (install/bootstrap/summonplan.yaml).
export const SUMMONER = { project: 'summoner', workflow: 'propose' } as const

// What `agdev core summon style <github user>` hands the summoner: the user's public
// catalog <STYLE_HOST>/<user>/mycatalog (or any catalog's Git URL, `source`), read
// at its main now and pinned to that commit, and a wish to reproduce that user's
// development style. Only a proposal follows; nothing is acquired before a person
// agrees in the run. bd-to-wfnode p3: the same reading lists the catalog's
// published node examples (node-examples/<id>.json) against this installation's
// own templates; they are adopted here, one by one (server/nodeExamples.ts), and a
// catalog of examples only is a style too.
// double_layer_network p5: `whole` reads a catalog its reader may read in full (the owner's own,
// another installation's on the LAN) as it is kept — workflows/ and node-catalog.json, not the published
// examples — for its shared workflows, fragments and templates only: no projects are requested.
export async function styleRequest(ctx: SummonContext, o: { user?: string; source?: string; whole?: boolean }): Promise<StyleRequestView> {
  if (o.whole && !o.source?.trim()) throw new RequestError(400, 'reading a catalog as it is kept (whole) needs its Git URL (source)')
  let user = (o.user ?? '').trim().replace(/^@/, '')
  let url: string
  if (o.source?.trim()) {
    url = o.source.trim()
    if (!/^(https?|ssh|file):\/\/|^\//.test(url)) throw new RequestError(400, `"${url}" is not a Git URL`)
    if (!user) user = url.replace(/\.git$/, '').split('/').slice(-2, -1)[0] || 'catalog'
  } else {
    if (!GITHUB_USER_PATTERN.test(user)) throw new RequestError(400, `"${o.user}" is not a GitHub user name`)
    url = `${styleCatalogOf(user)}.git`
  }
  const repo = url.replace(/\.git$/, '')
  const ex = await import('./nodeExamples.ts')
  let src: Awaited<ReturnType<typeof ex.obtainStyleSource>>
  try { src = await ex.obtainStyleSource(ctx.area, url) } catch (e) {
    throw new RequestError(404, o.source ? (e as Error).message : `${user} has no public ${CATALOG_REPOSITORY} on GitHub (${repo}, branch main): there is no style to import`)
  }
  const commit = src.commit
  const reading = o.whole ? 'whole' as const : 'published' as const
  const ptext = o.whole ? null : await ex.fileAt(src.mirror, commit, PROJECTS_PATH)
  let projects: { project: string; description: string; roles: string[] }[] = []
  if (ptext !== null) {
    const parsed = parseProjects(ptext)
    if (!parsed.ok) throw new RequestError(422, `${repo} ${PROJECTS_PATH} cannot be read: ${parsed.problem.message}`)
    const errors = validateProjects(parsed.model).filter(i => i.severity === 'error')
    if (errors.length) throw new RequestError(422, `${repo} ${PROJECTS_PATH} has errors:\n${errors.map(i => `  ${i.code}: ${i.message}`).join('\n')}`)
    projects = parsed.model.projects.map(p => ({ project: p.project, description: p.description, roles: Object.keys(p.roles ?? {}) }))
  } else if (!o.whole && await ex.fileAt(src.mirror, commit, 'catalog.yaml') !== null) {
    throw new RequestError(404, `${repo} has no ${PROJECTS_PATH} at ${commit.slice(0, 10)}; a catalog in the old layout publishes catalog.yaml: its owner runs agdev core catalog migrate and publishes again`)
  }
  // The examples, each against this installation's catalog as it is now.
  const found = await ex.examplesAt(src.mirror, commit, reading)
  const nc = await import('./nodeCatalog.ts')
  const provider = await nc.nodeProvider(ctx.area)
  const read = await nc.readCatalog(ctx.area, { maxAgeMs: 0 }).catch(e => ({ state: 'unavailable' as const, problem: (e as Error).message }))
  const reg = await loadRegistry(ctx.registryFile).catch(() => null)
  const here = reg ? new Set(reg.projects.map(p => p.id)) : null
  const skips = await ex.skipsOf(ctx.area)
  const examples = found.map(x => 'problem' in x ? x : ex.exampleView(read.state === 'ok' ? read.catalog : null, url, x, skips, here))
  const nodes = { provider, ...(read.state !== 'ok' ? { problem: `your node catalog cannot be read now (${read.problem}): the examples are shown without comparison and cannot be adopted` } : {}),
    ...(provider === 'cluster' ? { problem: 'this installation follows its parent\'s node templates: adopt examples on the parent installation (its Catalog page), where your templates live' } : {}) }
  // general_workflow p5: its published shared workflows and fragments, against this installation's store.
  const wx = await import('./workflowExamples.ts')
  const workflows = await wx.workflowExampleViews(ctx.area, url, src.mirror, commit, reading).catch(e => ({ examples: [] as Awaited<ReturnType<typeof wx.workflowExampleViews>>['examples'], problem: `the workflow examples cannot be compared: ${(e as Error).message}` }))
  if (!projects.length && !found.length && !workflows.examples.length) throw new RequestError(422, `${repo} at ${commit.slice(0, 10)}${o.whole ? ' holds no shared workflows and no node templates: there is nothing to import' : ' lists no projects and publishes no node or workflow examples: there is no style to import'}`)
  const ws = reg?.workspaces.find(w => w.id === SUMMONER.project || w.project === SUMMONER.project)
  const summonerProblem = projects.length && !ws ? `no ${SUMMONER.project} here to propose a plan: run agdevctl bootstrap-projects first (it brings the summoner by the core's reference)` : undefined
  const text = projects.length ? `# Import ${user}'s development style

Reproduce ${user}'s development style here and start developing: summon the projects of ${user}'s catalog ${repo} (${PROJECTS_PATH} at ${commit}) that are not present here yet.

The catalog lists: ${projects.map(p => p.project).join(', ')}.
${found.length ? `\nIt also publishes ${found.length} node example(s) (${EXAMPLES_LIST(found)}). They are not part of this request: the person adopts, adapts or skips each on the Catalog page.\n` : ''}${workflows.examples.length ? `\nIt publishes ${workflows.examples.length} shared workflow(s) and fragment(s) (${workflows.examples.map(x => x.id).join(', ')}); the person adopts, adapts or skips them on the Catalog page too.\n` : ''}
(Requested with agdev core summon style ${o.source ? `--from ${url}` : user}.)
` : ''
  return { ok: true, user, catalog: repo, source: url, commit, reading, projects, examples, nodes, workflows, workspace: ws?.id ?? null, workflow: SUMMONER.workflow, text, ...(summonerProblem ? { summonerProblem } : {}) }
}
const EXAMPLES_LIST = (xs: { path: string }[]) => xs.map(x => x.path.replace(/^node-examples\/|\.json$|^node-catalog\.json#/g, '')).join(', ')
