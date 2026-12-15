// The cluster's catalog (cluster_building p1, docs/mycatalog.md "The cluster's
// catalog"): on a child installation, the one catalog of the cluster lives on
// the parent's Gitea. catalog.json names it (`cluster: {url, branch, page?}`);
// the service keeps a second, read-only clone of it at
// <area>/.local/catalog-cluster/ and never writes there. A child's own catalog
// holds its plan only; a plan entry grounds on a braindump of the cluster's
// catalog with `cluster:braindumps/episodes/<path>/braindump.md`.
import { mkdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { braindumpPath, CLUSTER_PREFIX, EPISODES_DIR, BRAINDUMP_FILE, isBraindumpId } from '../shared/catalog.ts'
import { git, gitOk } from './git.ts'
import { withLock } from './lock.ts'
import { RequestError } from './workspace.ts'
import type { BraindumpInfo, CatalogContext, CatalogSetting, ClusterSetting } from './catalog.ts'
import { type ClusterProject } from '../shared/views/catalogCluster.ts'
export { type ClusterProject } from '../shared/views/catalogCluster.ts'

const clusterDir = (area: string) => join(area, '.local', 'catalog-cluster')
const exists = (p: string) => stat(p).then(() => true, () => false)
const fetchedAt = new Map<string, number>()
export const CLUSTER_MAX_AGE_MS = 60_000

// The web page of a Git URL on Gitea (…/owner/name.git → …/owner/name).
export const webOf = (url: string) => url.replace(/\/\/[^@/]+@/, '//').replace(/\/+$/, '').replace(/\.git$/, '')

async function clusterEnv(ctx: CatalogContext, url: string): Promise<Record<string, string>> {
  // The same credential rule as summoning: an inventory token for that origin, else none (anonymous read).
  try { const { sourceEnv } = await import('./summon.ts'); const { env } = await sourceEnv(ctx, url); return { GIT_TERMINAL_PROMPT: '0', ...env } } catch { return { GIT_TERMINAL_PROMPT: '0' } }
}

// Brings the read-only clone to the cluster catalog's branch (cloned when absent,
// fetched when older than maxAgeMs). Returns the head commit.
async function sync(ctx: CatalogContext, c: ClusterSetting, maxAgeMs: number): Promise<string> {
  const dir = clusterDir(ctx.area)
  const env = await clusterEnv(ctx, c.url)
  const origin = (await git(dir, ['config', '--get', 'remote.origin.url']).catch(() => ({ code: 1, stdout: '' }))).stdout.trim()
  if (!await exists(join(dir, '.git')) || (origin && origin !== c.url)) {
    await mkdir(dirname(dir), { recursive: true })
    await rm(dir, { recursive: true, force: true })
    const r = await git(dirname(dir), ['clone', '-q', '--branch', c.branch, '--', c.url, basename(dir)], { env, timeoutMs: 120_000 })
    if (r.code !== 0) throw new RequestError(502, `reading the cluster's catalog ${c.url} failed: ${r.stderr.trim()}`)
    fetchedAt.set(dir, Date.now())
  } else if (Date.now() - (fetchedAt.get(dir) ?? 0) >= maxAgeMs) {
    const f = await git(dir, ['fetch', '-q', '--', c.url, `+refs/heads/${c.branch}:refs/remotes/origin/${c.branch}`], { env, timeoutMs: 120_000 })
    if (f.code !== 0) throw new RequestError(502, `fetching the cluster's catalog ${c.url} failed: ${f.stderr.trim()}`)
    fetchedAt.set(dir, Date.now())
  }
  await gitOk(dir, ['reset', '-q', '--hard', `origin/${c.branch}`])
  await gitOk(dir, ['clean', '-qfd'])
  return (await gitOk(dir, ['rev-parse', 'HEAD'])).trim()
}

export interface ClusterSnapshot {
  setting: ClusterSetting
  head: string
  web: string // the repository's page on the parent's Gitea
  braindumps: BraindumpInfo[]
}

// What the cluster's catalog holds now (braindumps with their reviews), read at most every maxAgeMs.
export async function clusterSnapshot(ctx: CatalogContext, s: CatalogSetting, o: { maxAgeMs?: number; withText?: boolean } = {}): Promise<ClusterSnapshot> {
  const c = s.cluster
  if (!c) throw new RequestError(404, 'this installation reads no cluster catalog (catalog.json has no cluster; agdev core catalog cluster use <url>)')
  const { internals } = await import('./catalog.ts')
  const dir = clusterDir(ctx.area)
  return withLock(dir, async () => {
    const head = await sync(ctx, c, o.maxAgeMs ?? CLUSTER_MAX_AGE_MS)
    const braindumps: BraindumpInfo[] = []
    for (const id of await internals.braindumpIds(dir)) braindumps.push(await internals.readBraindump(dir, id, !!o.withText, new Map()))
    return { setting: c, head, web: webOf(c.url), braindumps }
  }, { what: "the cluster's catalog" })
}

// ---- the parent's node templates (bd-to-wfnode p2, docs/node-catalog.md *A child reads the parent's*) ----
//
// One file of the cluster's catalog, read at one resolved commit of the same
// clone, validated by the caller before anything is exposed. The last commit at
// which it validated is kept beside the clone; when a fetch fails, that commit
// (same URL and branch) is served again, marked stale. A file that is absent or
// invalid at a successfully fetched head is unavailable: the older revision is
// not served over a head that says otherwise.
export interface ClusterFileAttempt { at: string; ok: boolean; head?: string; problem?: string }
export type ClusterFileRead =
  | { state: 'ok'; url: string; branch: string; web: string; page: string | null; commit: string; text: string; validatedAt: string; stale: boolean; attempt: ClusterFileAttempt }
  | { state: 'unavailable'; url: string; branch: string; web: string; page: string | null; commit?: string; problem: string; attempt: ClusterFileAttempt }
interface ClusterFileState { url: string; branch: string; file: string; commit: string; at: string; attempt?: ClusterFileAttempt }
const fileStateOf = (area: string, file: string) => join(area, '.local', `catalog-cluster.${file.replace(/[^A-Za-z0-9._-]/g, '_')}.state.json`)

export async function clusterFileRead(ctx: CatalogContext, s: CatalogSetting, file: string, validate: (text: string) => string | null, o: { maxAgeMs?: number } = {}): Promise<ClusterFileRead> {
  const c = s.cluster
  if (!c) throw new RequestError(404, 'this installation reads no cluster catalog (catalog.json has no cluster; agdev core catalog cluster use <url>)')
  const { readFile } = await import('node:fs/promises')
  const { atomicWrite } = await import('./files.ts')
  const dir = clusterDir(ctx.area)
  const sf = fileStateOf(ctx.area, file)
  const base = { url: c.url, branch: c.branch, web: webOf(c.url), page: c.page ?? null }
  return withLock(dir, async () => {
    let last: ClusterFileState | null = null
    try { last = JSON.parse(await readFile(sf, 'utf8')) as ClusterFileState } catch { last = null }
    const mine = last && last.url === c.url && last.branch === c.branch && last.file === file ? last : null
    const before = fetchedAt.get(dir)
    const at = new Date().toISOString()
    let head: string
    try { head = await sync(ctx, c, o.maxAgeMs ?? CLUSTER_MAX_AGE_MS) } catch (e) {
      const attempt: ClusterFileAttempt = { at, ok: false, problem: (e as Error).message }
      if (mine) {
        const t = await git(dir, ['show', `${mine.commit}:${file}`]).catch(() => ({ code: 1, stdout: '', stderr: '' }))
        if (t.code === 0 && validate(t.stdout) === null) {
          await atomicWrite(sf, `${JSON.stringify({ ...mine, attempt }, null, 2)}\n`).catch(() => undefined)
          return { state: 'ok' as const, ...base, commit: mine.commit, text: t.stdout, validatedAt: mine.at, stale: true, attempt }
        }
      }
      return { state: 'unavailable' as const, ...base, problem: `${attempt.problem}; no previously validated revision of ${file} from ${c.url} (${c.branch}) is kept here`, attempt }
    }
    const fetched = fetchedAt.get(dir) !== before
    const attempt: ClusterFileAttempt = fetched || !mine?.attempt ? { at: new Date(fetchedAt.get(dir) ?? Date.now()).toISOString(), ok: true, head } : mine.attempt
    const t = await git(dir, ['show', `${head}:${file}`])
    if (t.code !== 0) return { state: 'unavailable' as const, ...base, commit: head, problem: `${file} is not in the cluster's catalog ${c.url} at ${head.slice(0, 12)}`, attempt }
    const problem = validate(t.stdout)
    if (problem !== null) return { state: 'unavailable' as const, ...base, commit: head, problem, attempt }
    const next: ClusterFileState = { url: c.url, branch: c.branch, file, commit: head, at: mine?.commit === head ? mine.at : at, attempt }
    if (!mine || mine.commit !== head || mine.attempt?.at !== attempt.at) await atomicWrite(sf, `${JSON.stringify(next, null, 2)}\n`)
    return { state: 'ok' as const, ...base, commit: head, text: t.stdout, validatedAt: next.at, stale: false, attempt }
  }, { what: "the cluster's catalog" })
}

// general_workflow p3 (docs/shared-workflows.md *A child reads the parent's*): several
// files of the cluster's catalog — every file under `dirs` and the named `files` — at one
// resolved commit of the same clone, validated as a whole by the caller before anything
// is exposed. The last commit at which they validated is kept beside the clone (state
// `key`); when a fetch fails that commit is served again, marked stale. Files invalid at a
// successfully fetched head are unavailable (an older commit is not served over it).
export type ClusterTreeRead =
  | { state: 'ok'; url: string; branch: string; web: string; page: string | null; commit: string; files: Record<string, string>; validatedAt: string; stale: boolean; attempt: ClusterFileAttempt }
  | { state: 'unavailable'; url: string; branch: string; web: string; page: string | null; commit?: string; problem: string; attempt: ClusterFileAttempt }
async function filesAt(dir: string, commit: string, dirs: string[], files: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const ls = await git(dir, ['ls-tree', '-r', '--name-only', commit, '--', ...dirs])
  const names = [...(ls.code === 0 ? ls.stdout.split('\n').filter(Boolean) : []), ...files]
  for (const f of [...new Set(names)]) {
    const t = await git(dir, ['show', `${commit}:${f}`]).catch(() => ({ code: 1, stdout: '' }))
    if (t.code === 0) out[f] = t.stdout
  }
  return out
}
export async function clusterTreeRead(ctx: CatalogContext, s: CatalogSetting, key: string, dirs: string[], files: string[], validate: (files: Record<string, string>) => string | null, o: { maxAgeMs?: number } = {}): Promise<ClusterTreeRead> {
  const c = s.cluster
  if (!c) throw new RequestError(404, 'this installation reads no cluster catalog (catalog.json has no cluster; agdev core catalog cluster use <url>)')
  const { readFile } = await import('node:fs/promises')
  const { atomicWrite } = await import('./files.ts')
  const dir = clusterDir(ctx.area)
  const sf = fileStateOf(ctx.area, key)
  const base = { url: c.url, branch: c.branch, web: webOf(c.url), page: c.page ?? null }
  return withLock(dir, async () => {
    let last: ClusterFileState | null = null
    try { last = JSON.parse(await readFile(sf, 'utf8')) as ClusterFileState } catch { last = null }
    const mine = last && last.url === c.url && last.branch === c.branch && last.file === key ? last : null
    const before = fetchedAt.get(dir)
    const at = new Date().toISOString()
    let head: string
    try { head = await sync(ctx, c, o.maxAgeMs ?? CLUSTER_MAX_AGE_MS) } catch (e) {
      const attempt: ClusterFileAttempt = { at, ok: false, problem: (e as Error).message }
      if (mine) {
        const got = await filesAt(dir, mine.commit, dirs, files)
        if (validate(got) === null) {
          await atomicWrite(sf, `${JSON.stringify({ ...mine, attempt }, null, 2)}\n`).catch(() => undefined)
          return { state: 'ok' as const, ...base, commit: mine.commit, files: got, validatedAt: mine.at, stale: true, attempt }
        }
      }
      return { state: 'unavailable' as const, ...base, problem: `${attempt.problem}; no previously validated revision of ${key} from ${c.url} (${c.branch}) is kept here`, attempt }
    }
    const fetched = fetchedAt.get(dir) !== before
    const attempt: ClusterFileAttempt = fetched || !mine?.attempt ? { at: new Date(fetchedAt.get(dir) ?? Date.now()).toISOString(), ok: true, head } : mine.attempt
    const got = await filesAt(dir, head, dirs, files)
    const problem = validate(got)
    if (problem !== null) return { state: 'unavailable' as const, ...base, commit: head, problem, attempt }
    const next: ClusterFileState = { url: c.url, branch: c.branch, file: key, commit: head, at: mine?.commit === head ? mine.at : at, attempt }
    if (!mine || mine.commit !== head || mine.attempt?.at !== attempt.at) await atomicWrite(sf, `${JSON.stringify(next, null, 2)}\n`)
    return { state: 'ok' as const, ...base, commit: head, files: got, validatedAt: next.at, stale: false, attempt }
  }, { what: "the cluster's catalog" })
}

// The paths present in the cluster's catalog, for checking cluster: grounds;
// null when this installation reads none.
export async function clusterPaths(ctx: CatalogContext, s: CatalogSetting, maxAgeMs = CLUSTER_MAX_AGE_MS): Promise<string[] | null> {
  if (!s.cluster) return null
  return (await clusterSnapshot(ctx, s, { maxAgeMs })).braindumps.map(b => b.path)
}

export async function clusterBraindump(ctx: CatalogContext, s: CatalogSetting, id: string) {
  const path = id.startsWith(CLUSTER_PREFIX) ? id.slice(CLUSTER_PREFIX.length) : id
  const bid = path.startsWith(`${EPISODES_DIR}/`) && path.endsWith(`/${BRAINDUMP_FILE}`) ? path.slice(EPISODES_DIR.length + 1, -BRAINDUMP_FILE.length - 1) : path
  if (!isBraindumpId(bid)) throw new RequestError(400, `"${id}" is not a braindump path`)
  const snap = await clusterSnapshot(ctx, s, { withText: true })
  const b = snap.braindumps.find(x => x.id === bid)
  if (!b) throw new RequestError(404, `no braindump "${bid}" in the cluster's catalog ${snap.setting.url} (${braindumpPath(bid)})`)
  return { ...b, ground: `${CLUSTER_PREFIX}${b.path}`, head: snap.head, catalog: snap.setting.url, web: `${snap.web}/src/branch/${snap.setting.branch}/${b.path}`, page: snap.setting.page ?? null }
}

// Why a braindump cannot be added here: the installation reads the cluster's catalog (decision 2).
export function refuseLocalBraindump(s: CatalogSetting): void {
  if (!s.cluster) return
  throw new RequestError(409, `this installation reads the cluster's catalog ${s.cluster.url}: a braindump is written there${s.cluster.page ? ` (${s.cluster.page})` : ', on the parent installation\'s Catalog page'}, not in this installation's own catalog, which holds its plan only`, { code: 'cluster-catalog' })
}

// Citing a braindump of the cluster's catalog (cluster_building p1): its cited id is
// cluster:<path>. The clone it is read from, its lock and its sync, for server/catalog.ts.
export function clusterCiteSource(ctx: CatalogContext, s: CatalogSetting) {
  const c = s.cluster
  if (!c) throw new RequestError(404, 'this installation reads no cluster catalog: a cluster: braindump cannot be cited here', { code: 'missing' })
  const dir = clusterDir(ctx.area)
  return { dir, lock: dir, sync: (maxAgeMs: number) => sync(ctx, c, maxAgeMs), repo: `the cluster's catalog ${c.url}`, show: 'agdev core catalog cluster show' }
}

const sameRepoCache = new Map<string, { at: number; same: boolean }>()
const SAME_REPO_TTL_MS = 10 * 60_000
// Whether a Git URL names this installation's catalog repository: by Gitea's
// identity (the repository's id and its clone_url, which Gitea derives from
// its ROOT_URL), not by the spelling of the URL.
export async function isOwnCatalog(ctx: CatalogContext, s: CatalogSetting, url: string, o: { fetch?: typeof fetch } = {}): Promise<boolean> {
  if (!ctx.gitea) return false
  const own = ctx.gitea.cloneUrl(s.repository.owner, s.repository.name)
  const norm = (u: string) => webOf(u).toLowerCase()
  if (norm(url) === norm(own)) return true
  const hit = sameRepoCache.get(url)
  if (hit && Date.now() - hit.at < SAME_REPO_TTL_MS) return hit.same
  let same = false
  try {
    const m = /^(https?:\/\/[^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(webOf(url))
    if (m) {
      const r = await (o.fetch ?? fetch)(`${m[1]}/api/v1/repos/${encodeURIComponent(m[2])}/${encodeURIComponent(m[3])}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5_000) })
      if (r.ok) {
        const there = await r.json() as { id?: number; clone_url?: string }
        const here = await ctx.gitea.repo(s.repository.owner, s.repository.name)
        same = !!here && there.id === here.id && !!there.clone_url && norm(there.clone_url) === norm(here.cloneUrl)
      }
    }
  } catch { same = false }
  sameRepoCache.set(url, { at: Date.now(), same })
  return same
}

export async function clusterProjects(ctx: CatalogContext, s: CatalogSetting): Promise<ClusterProject[]> {
  const { readFile } = await import('node:fs/promises')
  let collect = false
  try { collect = (JSON.parse(await readFile(join(ctx.area, 'cluster.json'), 'utf8')) as { directory?: { collect?: boolean } }).directory?.collect === true } catch { /* none */ }
  if (!collect) return []
  type Member = { ad: { instance: string; name: string | null; view: string | null; projects?: { id: string; name: string | null; intent: string; state: string; because: string[]; cluster: string | null; head: string | null; repository: string | null; workflows: { id: string }[] }[] } | null; fetched: string | null; error: string | null; via: string | null }
  let members: Record<string, Member> = {}
  try { members = JSON.parse(await readFile(join(ctx.area, '.local', 'cluster', 'members.json'), 'utf8')) as Record<string, Member> } catch { return [] }
  const { FRESH_MS } = await import('./cluster.ts')
  const out: ClusterProject[] = []
  for (const [instance, m] of Object.entries(members).sort(([a], [b]) => a.localeCompare(b))) {
    for (const p of m.ad?.projects ?? []) {
      if (!p.because.some(b => b.startsWith(CLUSTER_PREFIX)) || !p.cluster || !await isOwnCatalog(ctx, s, p.cluster)) continue
      const view = m.ad!.view
      const page = (rel: string) => { try { return view ? new URL(rel, view).href : null } catch { return null } }
      out.push({
        instance, installation: m.ad!.name, project: p.id, name: p.name, intent: p.intent, state: p.state, because: p.because, head: p.head, repository: p.repository, workflows: p.workflows.map(w => w.id),
        fresh: !!m.fetched && Date.now() - Date.parse(m.fetched) <= FRESH_MS && (!m.error || !!m.via), fetched: m.fetched,
        links: { project: page(`#/ws/${encodeURIComponent(p.id)}`), conversations: page('../hangout/'), catalog: page('#/catalog') },
      })
    }
  }
  return out
}
// The projects of the cluster grounded on one braindump of this catalog.
export const groundedOn = (all: ClusterProject[], path: string) => all.filter(p => p.because.includes(`${CLUSTER_PREFIX}${path}`))
