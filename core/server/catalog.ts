// The catalog of this installation's user (user_catalog p1, docs/mycatalog.md).
//
// `<area>/catalog.json` names it: the Gitea repository (by id, owner/name as
// recorded), its branch and the summonplan that describes this installation.
// The service keeps a service-owned clone at `<area>/.local/catalog/` that it
// reads, and writes through: every change is one commit, authored by the
// person or agent that made it, pushed to Gitea before it counts. The clone is
// a cache: it is reset to Gitea before every write and never holds work of its
// own. Gitea credentials are the service's own (gitea.json), as for any other
// repository it pushes to.
//
// user_catalog p2: the owner's challenges live in the same repository
// (challenges/<id>/…, written by server/challenges.ts through its own journal
// and clone), challenges.md at the root is the index of what is not yet real
// (written by an agent, stored and shown here, never parsed), and
// publication/github.toml says which braindumps and challenges are in the
// published part.
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { Issue } from '../shared/model.ts'
import type { BraindumpAttachmentRef } from '../shared/intake.ts'
import { citationCounts, citations } from './citations.ts'
import { lineDiff } from '../shared/nodeCatalog.ts'
import {
  ARCHIVE_DIR, attachmentKind, attachmentNameProblem, attachmentPath, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, normalizeAttachmentName, sameAttachment, braindumpExcerpt, braindumpPath, braindumpTitle, BRAINDUMP_DIR, BRAINDUMP_FILE, CATALOG_FILE, CATALOG_REPOSITORY, CHALLENGES_DIR, EPISODES_DIR, INDEX_PATH, isBraindumpId,
  isPreferenceName, MAX_BRAINDUMP_DEPTH, METADATA_FILE, metadataPath, nameFromText, normalizeTag, normalizeTags, sameTag, tagsAfterText, MYCATALOG_SCHEMA, OLD_LAYOUT, OLD_LAYOUT_PROBLEM, PLAN_NAME_PATTERN, preferencePath, PREFERENCES_DIR, PROJECTS_PATH, PROJECTS_SCHEMA, PUBLICATION_CONTRACT, publishedPaths, readPublicationContract, REVIEW_FILE, reviewPath,
  SEGMENT_PATTERN, boundFor, summonplanPath, SUMMONPLAN_DIR, validateMycatalog, CLUSTER_PREFIX, MAX_BOUND_NOTE, validateProjects, validateSummonplan,
  type CatalogDoc, type ProjectsDoc, type Summonplan,
} from '../shared/catalog.ts'
import { atomicWrite, readTextOrNull } from './files.ts'
import { git, gitBytes, gitOk } from './git.ts'
import { Gitea, GiteaError } from './gitea.ts'
import { loadChallengeConfig, type ChallengeStore } from './challenges.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { withLock as lockOf } from './lock.ts'
import { loadRegistry, registerRepository } from './registry.ts'
import { RequestError } from './workspace.ts'
import { noteFollowUp } from './catalogFollowUp.ts'
import { bindInPlan, unbindInPlan, PLAN_WIDE, dropBecause, renameBecause, parseMycatalog, parseProjects, parseSummonplan, readBraindumpMetadata, writeBraindumpMetadata } from './yamlDoc.ts'
import { type ArchiveBecause, type ArchiveBound, type ArchiveInfo, type ArchiveMove, type ArchiveResult, type AttachmentInfo, type Bindings, type BoundAll, type BraindumpInfo, type BraindumpView, type CatalogView, type CatalogViewTimed, type ChallengesBrief, type Change, type CitedBy, type IndexInfo, type PreferenceInfo, type ProjectGround, type ReadTiming, type ReviewInfo, type TagChange, type TagProposal, type TagProposalView, type WaitingItem, type WaitingView, type WhyView } from '../shared/views/catalog.ts'
export { type ArchiveBecause, type ArchiveBound, type ArchiveInfo, type ArchiveMove, type ArchiveResult, type AttachmentInfo, type Bindings, type BoundAll, type BoundTo, type BraindumpInfo, type BraindumpView, type CatalogRevision, type CatalogView, type CatalogViewTimed, type ChallengeBrief, type ChallengesBrief, type Change, type CitedBy, type ClusterView, type IndexInfo, type PreferenceInfo, type ProjectGround, type ReadTiming, type ReviewInfo, type TagChange, type TagProposal, type TagProposalView, type WaitingItem, type WaitingView, type WhyView } from '../shared/views/catalog.ts'

export const CATALOG_SETTING = 'catalog.json'
// publicationWorkspace: where the owner publishes the catalog from (the folder
// agdev-external-publish works in); only its journal is read, for the last public commit.
// drafts (user_catalog p6 ex1): where drafts are kept, outside Git: shared://<share>/<folder>/ or an absolute folder; absent: <area>/.local/catalog-drafts/.
// cluster (cluster_building p1): the cluster's catalog this installation reads, on the parent's Gitea
// (server/catalogCluster.ts); page: where a person writes a braindump for it (the parent's Catalog page).
export interface ClusterSetting { url: string; branch: string; page?: string }
// nodes (bd-to-wfnode p1): "catalog" when this installation's node templates live in the catalog repository (node-catalog.json at its root, server/nodeCatalog.ts).
export interface CatalogSetting { repository: { id: number; owner: string; name: string }; branch: string; plan: string; publicationWorkspace?: string; drafts?: string; followUp?: boolean; cluster?: ClusterSetting; nodes?: 'catalog' }
// challenges: the service's own challenge store; without it one is opened for the read.
export interface CatalogContext { area: string; registryFile: string; gitea?: Gitea; giteaProblem?: string; challenges?: ChallengeStore }

const settingFile = (area: string) => join(area, CATALOG_SETTING)
const checkoutDir = (area: string) => join(area, '.local', 'catalog')
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const exists = (p: string) => stat(p).then(() => true, () => false)

// An area written before user_catalog p1 has mind.json and .local/mind/. They
// are renamed once, when only the old names exist: peers are updated by
// release activation and nobody edits their area by hand. (The registry's
// category "mind" is read as "catalog": server/registry.ts.)
export async function adoptOldArea(area: string, log: (line: string) => void = line => console.error(line)): Promise<void> {
  for (const [from, to] of [[join(area, 'mind.json'), settingFile(area)], [join(area, '.local', 'mind'), checkoutDir(area)]]) {
    if (await exists(to) || !await exists(from)) continue
    await rename(from, to).then(() => log(`catalog: renamed ${from} to ${to}`), e => log(`catalog: ${from} could not be renamed to ${to}: ${(e as Error).message}`))
  }
}

export async function loadCatalogSetting(area: string): Promise<CatalogSetting | null> {
  await adoptOldArea(area)
  const text = await readTextOrNull(settingFile(area))
  if (text === null) return null
  let raw: unknown
  try { raw = JSON.parse(text) } catch (e) { throw new RequestError(500, `${settingFile(area)} is not valid JSON (${(e as Error).message}); fix it`) }
  const r = isObj(raw) && isObj(raw.repository) ? raw.repository : null
  if (!isObj(raw) || !r || typeof r.id !== 'number' || typeof r.owner !== 'string' || typeof r.name !== 'string') throw new RequestError(500, `${settingFile(area)} needs {"repository": {"id", "owner", "name"}, "branch", "plan"}`)
  return { repository: { id: r.id, owner: r.owner, name: r.name }, branch: typeof raw.branch === 'string' && raw.branch ? raw.branch : 'main', plan: typeof raw.plan === 'string' ? raw.plan : '',
    ...(typeof raw.publicationWorkspace === 'string' && raw.publicationWorkspace ? { publicationWorkspace: raw.publicationWorkspace } : {}),
    ...(typeof raw.drafts === 'string' && raw.drafts ? { drafts: raw.drafts } : {}),
    ...(typeof raw.followUp === 'boolean' ? { followUp: raw.followUp } : {}),
    ...(raw.nodes === 'catalog' ? { nodes: 'catalog' as const } : {}),
    ...(isObj(raw.cluster) && typeof raw.cluster.url === 'string' && raw.cluster.url ? { cluster: { url: raw.cluster.url, branch: typeof raw.cluster.branch === 'string' && raw.cluster.branch ? raw.cluster.branch : 'main', ...(typeof raw.cluster.page === 'string' && raw.cluster.page ? { page: raw.cluster.page } : {}) } } : {}) }
}

// The refs a plan is checked against: this catalog's braindumps, and the cluster's when
// this installation reads one (null: it reads none). A cluster that cannot be read now
// leaves its grounds unchecked here (strict: refuses).
async function planRefs(ctx: CatalogContext, s: CatalogSetting, dir: string, o: { strict?: boolean; maxAgeMs?: number } = {}): Promise<import('../shared/catalog.ts').CatalogRefs> {
  const braindumps = await knownBraindumps(dir)
  if (!s.cluster) return { braindumps, cluster: null, clusterUrl: '' }
  const { clusterPaths } = await import('./catalogCluster.ts')
  try { return { braindumps, cluster: await clusterPaths(ctx, s, o.maxAgeMs), clusterUrl: s.cluster.url } } catch (e) {
    if (o.strict) throw e
    return { braindumps, clusterUrl: s.cluster.url }
  }
}
export async function refsOf(ctx: CatalogContext, o: { strict?: boolean; maxAgeMs?: number } = {}) {
  const s = await needSetting(ctx)
  return planRefs(ctx, s, checkoutDir(ctx.area), o)
}

const needGitea = (ctx: CatalogContext): Gitea => {
  if (!ctx.gitea) throw new RequestError(503, `Gitea is not available: ${ctx.giteaProblem ?? 'no Gitea setting'}`)
  return ctx.gitea
}
const wrap = async <T>(f: () => Promise<T>): Promise<T> => {
  try { return await f() } catch (e) {
    if (e instanceof GiteaError) throw new RequestError(502, e.message)
    throw e
  }
}
async function needSetting(ctx: CatalogContext): Promise<CatalogSetting> {
  const s = await loadCatalogSetting(ctx.area)
  if (!s) throw new RequestError(404, `this installation has no catalog yet (no ${settingFile(ctx.area)}); create or attach it with: agdev core catalog init`)
  return s
}

// ---- the service-owned clone -------------------------------------------------------

const fetchedAt = new Map<string, number>()
const readTiming = new AsyncLocalStorage<{ lockMs: number; syncMs: number }>()
const withLock: typeof lockOf = (target, fn, opts) => {
  const asked = Date.now()
  return lockOf(target, () => { const t = readTiming.getStore(); if (t) t.lockMs += Date.now() - asked; return fn() }, opts)
}
const SLOW_READ_MS = 2000
export async function catalogViewTimed(ctx: CatalogContext, o: { maxAgeMs?: number } = {}): Promise<CatalogViewTimed> {
  const parts = { lockMs: 0, syncMs: 0 }
  const started = Date.now()
  const v = await readTiming.run(parts, () => catalogView(ctx, o))
  const timing: ReadTiming = { totalMs: Date.now() - started, ...parts }
  if (timing.totalMs >= SLOW_READ_MS) console.log(`slow catalog read at ${new Date().toISOString()}: ${timing.totalMs} ms (waiting for the catalog lock ${timing.lockMs} ms, Git/Gitea synchronization ${timing.syncMs} ms, the rest ${Math.max(0, timing.totalMs - timing.lockMs - timing.syncMs)} ms)`)
  return { ...v, timing }
}
async function sync(ctx: CatalogContext, s: CatalogSetting, maxAgeMs: number): Promise<string> {
  const started = Date.now()
  try { return await syncNow(ctx, s, maxAgeMs) } finally { const t = readTiming.getStore(); if (t) t.syncMs += Date.now() - started }
}
async function syncNow(ctx: CatalogContext, s: CatalogSetting, maxAgeMs: number): Promise<string> {
  const g = needGitea(ctx)
  const dir = checkoutDir(ctx.area)
  const env = await wrap(() => g.gitEnv())
  const url = g.cloneUrl(s.repository.owner, s.repository.name)
  if (!await exists(join(dir, '.git'))) {
    await mkdir(dirname(dir), { recursive: true })
    await rm(dir, { recursive: true, force: true })
    const c = await git(dirname(dir), ['clone', '-q', '--branch', s.branch, '--', url, basename(dir)], { env, timeoutMs: 120_000 })
    if (c.code !== 0) throw new RequestError(502, `cloning the catalog ${s.repository.owner}/${s.repository.name} failed: ${c.stderr.trim()}`)
    fetchedAt.set(dir, Date.now())
  } else if (Date.now() - (fetchedAt.get(dir) ?? 0) >= maxAgeMs) {
    const f = await git(dir, ['fetch', '-q', '--', url, `+refs/heads/${s.branch}:refs/remotes/origin/${s.branch}`], { env, timeoutMs: 120_000 })
    if (f.code !== 0) throw new RequestError(502, `fetching the catalog failed: ${f.stderr.trim()}`)
    fetchedAt.set(dir, Date.now())
  }
  await gitOk(dir, ['reset', '-q', '--hard', `origin/${s.branch}`])
  await gitOk(dir, ['clean', '-qfd'])
  return (await gitOk(dir, ['rev-parse', 'HEAD'])).trim()
}

const authorLine = (author: string) => `${author} <${author.toLowerCase().replace(/[^a-z0-9._-]+/g, '-') || 'someone'}@agdev.invalid>`

export interface CatalogChange { path: string; text: string | Buffer | null } // null: remove; a Buffer is written byte for byte
// Applies changes as one commit authored by `author` and pushes it. A push
// that loses a race is tried once more on Gitea's new head; `check` runs on
// the fresh clone before each try and may refuse. Changes may be computed from
// the fresh clone.
async function commitChanges(ctx: CatalogContext, s: CatalogSetting, changes: CatalogChange[] | ((dir: string) => Promise<CatalogChange[]>), author: string, message: string | (() => string), check?: (dir: string) => Promise<void>, after?: (dir: string) => Promise<void>): Promise<{ commit: string; changed: boolean }> {
  if (!author.trim()) throw new RequestError(400, 'a change to the catalog needs its author: the person or agent whose words it holds (--author)')
  const g = needGitea(ctx)
  const dir = checkoutDir(ctx.area)
  return withLock(settingFile(ctx.area), async () => {
    for (let attempt = 0; ; attempt++) {
      await sync(ctx, s, 0)
      if (check) await check(dir)
      for (const c of typeof changes === 'function' ? await changes(dir) : changes) {
        const file = join(dir, c.path)
        if (c.text === null) await rm(file, { force: true })
        else { await mkdir(dirname(file), { recursive: true }); await writeFile(file, c.text) }
      }
      await gitOk(dir, ['add', '-A'])
      // after: a check of the changed tree; a refusal leaves the clone as it was.
      if (after) try { await after(dir) } catch (e) { await git(dir, ['reset', '-q', '--hard', 'HEAD']); await git(dir, ['clean', '-qfd']); throw e }
      if ((await git(dir, ['diff', '--cached', '--quiet'])).code === 0) return { commit: (await gitOk(dir, ['rev-parse', 'HEAD'])).trim(), changed: false }
      await gitOk(dir, ['commit', '-q', '--author', authorLine(author.trim()), '-m', typeof message === 'function' ? message() : message], { config: { 'user.name': 'agdev', 'user.email': 'agdev@agdev.invalid' } })
      const p = await git(dir, ['push', '-q', '--', g.cloneUrl(s.repository.owner, s.repository.name), `HEAD:refs/heads/${s.branch}`], { env: await wrap(() => g.gitEnv()), timeoutMs: 120_000 })
      if (p.code === 0) {
        await gitOk(dir, ['update-ref', `refs/remotes/origin/${s.branch}`, 'HEAD'])
        void pushMirrors(ctx, s, (await gitOk(dir, ['rev-parse', 'HEAD'])).trim())
        return { commit: (await gitOk(dir, ['rev-parse', 'HEAD'])).trim(), changed: true }
      }
      if (attempt >= 1) throw new RequestError(409, `pushing to the catalog failed: ${p.stderr.trim()}`)
    }
  }, { what: 'the catalog' })
}

// Whether <area>/challenges.json names this catalog as the challenge repository.
const sameRepository = (a: string, b: string) => a.replace(/\/\/[^@/]+@/, '//').replace(/\/+$/, '').replace(/\.git$/, '') === b.replace(/\/+$/, '').replace(/\.git$/, '')
function challengesHere(ctx: CatalogContext, s: CatalogSetting) {
  const c = loadChallengeConfig(ctx.area)
  if ('disabled' in c) return { config: null, inCatalog: false, reason: c.disabled }
  const inCatalog = !!ctx.gitea && sameRepository(c.destination, ctx.gitea.cloneUrl(s.repository.owner, s.repository.name))
  return { config: c, inCatalog, reason: inCatalog ? '' : `challenges.json names ${c.destination}, not this catalog` }
}

// The catalog's backup: when the challenges are in the catalog, the mirrors
// challenges.json names hold the whole repository, so a catalog commit goes
// there too. Best effort, as for a challenge publication; never read.
async function pushMirrors(ctx: CatalogContext, s: CatalogSetting, commit: string): Promise<void> {
  try {
    const { config, inCatalog } = challengesHere(ctx, s)
    if (!config || !inCatalog) return
    for (const m of config.mirrors) {
      const r = await git(checkoutDir(ctx.area), ['push', '-q', '--', m, `${commit}:refs/heads/${s.branch}`], { env: { GIT_TERMINAL_PROMPT: '0', ...(config.sshCommand ? { GIT_SSH_COMMAND: config.sshCommand } : {}) }, timeoutMs: 60_000 })
      if (r.code !== 0) console.error(`catalog: mirror ${m} was not updated: ${r.stderr.trim()}`)
    }
  } catch (e) { console.error(`catalog: mirrors: ${(e as Error).message}`) }
}

// ---- one file of the catalog, for another module (bd-to-wfnode p1: node-catalog.json) ----

// The file at Gitea's head (fetched at most every maxAgeMs), or null when it is absent.
export async function catalogFileRead(ctx: CatalogContext, path: string, maxAgeMs = 10_000): Promise<{ text: string | null; head: string; setting: CatalogSetting; repository: string }> {
  const s = await needSetting(ctx)
  return withLock(settingFile(ctx.area), async () => {
    const head = await sync(ctx, s, maxAgeMs)
    return { text: await readTextOrNull(join(checkoutDir(ctx.area), path)), head, setting: s, repository: `${s.repository.owner}/${s.repository.name}` }
  }, { what: 'the catalog' })
}
// general_workflow p1: every file under a directory of the catalog at Gitea's head
// (fetched at most every maxAgeMs), by catalog-relative path; none when it is absent.
// `last`: the last commit that changed any of `lastOf` (the paths whose content the caller derives from).
export async function catalogTreeRead(ctx: CatalogContext, dir: string, maxAgeMs = 10_000, lastOf: string[] = [dir]): Promise<{ files: Record<string, string>; head: string; last: string; setting: CatalogSetting; repository: string; web: string }> {
  const s = await needSetting(ctx)
  return withLock(settingFile(ctx.area), async () => {
    const head = await sync(ctx, s, maxAgeMs)
    const files: Record<string, string> = {}
    const walk = async (rel: string) => {
      const entries = await readdir(join(checkoutDir(ctx.area), rel), { withFileTypes: true }).catch(() => [])
      for (const e of entries) {
        const p = `${rel}/${e.name}`
        if (e.isDirectory()) await walk(p)
        else if (e.isFile()) { const t = await readTextOrNull(join(checkoutDir(ctx.area), p)); if (t !== null) files[p] = t }
      }
    }
    await walk(dir)
    const last = (await git(checkoutDir(ctx.area), ['log', '-1', '--format=%H', head, '--', ...lastOf])).stdout.trim() || head
    const web = ctx.gitea ? ctx.gitea.webUrl(s.repository.owner, s.repository.name) : ''
    return { files, head, last, setting: s, repository: `${s.repository.owner}/${s.repository.name}`, web }
  }, { what: 'the catalog' })
}
// One commit that replaces (or creates) the file, computed from its text at Gitea's
// fresh head; compute may refuse. A push that loses a race computes again on the new head.
export async function catalogFileCommit<T>(ctx: CatalogContext, path: string, compute: (text: string | null, head: string) => Promise<{ text: string; result: T }> | { text: string; result: T }, author: string, message: string | (() => string)): Promise<{ commit: string; changed: boolean; result: T }> {
  const s = await needSetting(ctx)
  let result: T | undefined
  const r = await commitChanges(ctx, s, async dir => {
    const head = (await gitOk(dir, ['rev-parse', 'HEAD'])).trim()
    const x = await compute(await readTextOrNull(join(dir, path)), head)
    result = x.result
    return [{ path, text: x.text }]
  }, author, message)
  return { ...r, result: result as T }
}
// general_workflow p5: several files of the catalog in one commit; a null text removes the file.
export async function catalogFilesCommit<T>(ctx: CatalogContext, compute: (dir: string, head: string) => Promise<{ changes: { path: string; text: string | null }[]; result: T }>, author: string, message: string | (() => string)): Promise<{ commit: string; changed: boolean; result: T }> {
  const s = await needSetting(ctx)
  let result: T | undefined
  const r = await commitChanges(ctx, s, async dir => {
    const head = (await gitOk(dir, ['rev-parse', 'HEAD'])).trim()
    const x = await compute(dir, head)
    result = x.result
    return x.changes
  }, author, message)
  return { ...r, result: result as T }
}
// A braindump's text and last change at the catalog's head (fresh), or null when it is not there.
export async function braindumpAt(ctx: CatalogContext, id: string, maxAgeMs = 0): Promise<{ text: string; commit: string | null; tags: string[]; head: string } | null> {
  const snap = await catalogSnapshot(ctx, { maxAgeMs, withText: true })
  const b = snap.braindumps.find(x => x.id === id)
  return b ? { text: b.text ?? '', commit: b.updated?.commit ?? null, tags: b.tags, head: snap.head } : null
}

// ---- reading ---------------------------------------------------------------------

export interface PlanInfo { name: string; path: string; plan: Summonplan | null; problem?: string; issues: Issue[] }
export interface CatalogSnapshot {
  setting: CatalogSetting
  web: string
  head: string
  catalog: { doc: CatalogDoc | null; problem?: string; issues: Issue[] }
  braindumps: BraindumpInfo[]
  preferences: PreferenceInfo[]
  plans: PlanInfo[]
  projects: { doc: ProjectsDoc | null; problem?: string; issues: Issue[] }
  index: IndexInfo
  archived: ArchiveInfo[]
  published: Map<string, string> // source path → public path
}

// What a head commit's history answers does not change, so it is asked once per
// head (smoother_wfe p1: one Catalog view asked the same 41 paths ~11 times, ~450
// `git log --follow`, 14 s). Keyed by clone and its head; another head's answers
// are dropped. A failed command (a timeout under load) is not kept.
const historyMemo = new Map<string, { head: string; answers: Map<string, Promise<unknown>> }>()
// The clone's head without a process: .git/HEAD and its loose ref; Git is asked when the ref is packed.
async function headOf(dir: string): Promise<string> {
  const h = (await readTextOrNull(join(dir, '.git', 'HEAD')))?.trim() ?? ''
  if (/^[0-9a-f]{40,64}$/.test(h)) return h
  const ref = h.startsWith('ref: ') ? (await readTextOrNull(join(dir, '.git', h.slice(5).trim())))?.trim() : undefined
  return ref && /^[0-9a-f]{40,64}$/.test(ref) ? ref : (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim()
}
async function atHead<T>(dir: string, key: string, ask: () => Promise<{ ok: boolean; value: T }>): Promise<T> {
  const head = await headOf(dir)
  if (!head) return (await ask()).value
  let m = historyMemo.get(dir)
  if (m?.head !== head) historyMemo.set(dir, m = { head, answers: new Map() })
  const held = m.answers.get(key) as Promise<T> | undefined
  if (held) return held
  const answers = m.answers
  const p = ask().then(r => { if (!r.ok) answers.delete(key); return r.value })
  answers.set(key, p)
  p.catch(() => answers.delete(key))
  return p
}
const changeOf = (r: { code: number; stdout: string }): { ok: boolean; value: Change | null } => {
  const [commit, at, author] = r.stdout.trim().split('\n')[0].split('\t')
  return { ok: r.code === 0, value: commit ? { commit, at, author } : null }
}

// The last change of a file's content. A commit that only moved it (a
// migration, a renamed folder's history) is not a change of what it says.
async function lastChange(dir: string, path: string): Promise<Change | null> {
  const c = await atHead(dir, `last\0${path}`, async () => changeOf(await git(dir, ['log', '-1', '--follow', '-M100%', '--diff-filter=AM', '--format=%H%x09%aI%x09%an', '--', path])))
  return c && { ...c }
}

// The newest commit that changed what a directory says (not one that only moved files).
// Tags (metadata.yaml) are left out: they do not change what is or is not real (user_catalog p6 ex1).
async function lastChangeUnder(dir: string, under: string): Promise<Change | null> {
  const c = await atHead(dir, `under\0${under}`, async () => changeOf(await git(dir, ['log', '-1', '-M100%', '--diff-filter=AMD', '--format=%H%x09%aI%x09%an', '--', under, `:(exclude,glob)${under}/**/${METADATA_FILE}`])))
  return c && { ...c }
}
// The blob a revision holds at a path ('' when it has none): `HEAD` per head, a commit's own for good.
const blobs = new Map<string, string>()
async function blobAt(dir: string, rev: string, path: string): Promise<string> {
  const ask = async () => { const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${rev}:${path}`]); return { ok: r.code === 0, value: r.code === 0 ? r.stdout.trim() : '' } }
  if (rev === 'HEAD') return atHead(dir, `blob\0${path}`, async () => ({ ...await ask(), ok: true }))
  const key = `${dir}\0${rev}\0${path}`
  const held = blobs.get(key)
  if (held !== undefined) return held
  const r = await ask()
  if (r.ok) { if (blobs.size > 20_000) blobs.clear(); blobs.set(key, r.value) }
  return r.value
}
// Whether `later` descends from `earlier`: a fact of the two commits, whatever the head.
const ancestry = new Map<string, boolean>()
const isAfter = async (dir: string, later: string, earlier: string) => {
  if (later === earlier) return false
  const key = `${earlier} ${later}`
  const held = ancestry.get(key)
  if (held !== undefined) return held
  const code = (await git(dir, ['merge-base', '--is-ancestor', earlier, later])).code
  if (code === 0 || code === 1) { if (ancestry.size > 20_000) ancestry.clear(); ancestry.set(key, code === 0) }
  return code === 0
}

async function readIndex(dir: string): Promise<IndexInfo> {
  const text = await readTextOrNull(join(dir, INDEX_PATH))
  if (text === null) return { path: INDEX_PATH, text: null, updated: null, stale: [], note: `No index yet (${INDEX_PATH}).` }
  const updated = await lastChange(dir, INDEX_PATH)
  const stale: IndexInfo['stale'] = []
  // Braindumps are those below braindumps/episodes/: one that left it (removed
  // or archived) counts, a change below braindumps/archive/ does not.
  if (updated) for (const under of [EPISODES_DIR, CHALLENGES_DIR]) {
    const c = await lastChangeUnder(dir, under)
    if (c && await isAfter(dir, c.commit, updated.commit)) stale.push({ ...c, under })
  }
  return { path: INDEX_PATH, text, updated, stale, note: stale.length ? `Changed since the index was written: ${stale.map(c => `${c.under}/ (${c.author}, ${c.at.slice(0, 10)}, ${c.commit.slice(0, 7)})`).join('; ')}.` : '' }
}

async function readArchives(dir: string, web: string, branch: string): Promise<ArchiveInfo[]> {
  const count = new Map<string, number>()
  for (const f of (await gitOk(dir, ['-c', 'core.quotePath=false', 'ls-files', '-z', '--', ARCHIVE_DIR])).split('\0').filter(Boolean)) {
    const name = f.slice(ARCHIVE_DIR.length + 1).split('/')[0]
    count.set(name, (count.get(name) ?? 0) + (f.endsWith(`/${BRAINDUMP_FILE}`) ? 1 : 0))
  }
  return [...count].sort(([a], [b]) => a.localeCompare(b)).map(([name, braindumps]) => ({ name, path: `${ARCHIVE_DIR}/${name}`, braindumps, web: `${web}/src/branch/${branch}/${ARCHIVE_DIR}/${name}` }))
}

// What publication/github.toml selects of the repository's files (source path → public path).
async function readPublished(dir: string): Promise<{ contract: boolean; destination: string; paths: Map<string, string> }> {
  const text = await readTextOrNull(join(dir, PUBLICATION_CONTRACT))
  if (text === null) return { contract: false, destination: '', paths: new Map() }
  const sel = readPublicationContract(text)
  const files = (await gitOk(dir, ['-c', 'core.quotePath=false', 'ls-files', '-z'])).split('\0').filter(Boolean)
  return { contract: true, destination: sel.destination, paths: publishedPaths(sel, files) }
}

// The one rule: every braindump.md under braindumps/episodes/, at any depth.
// Returns identities (folder paths below braindumps/episodes/), sorted.
async function braindumpIds(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (rel: string[]) => {
    const entries = await readdir(join(dir, EPISODES_DIR, ...rel), { withFileTypes: true }).catch(() => [])
    if (rel.length && entries.some(e => e.isFile() && e.name === BRAINDUMP_FILE)) out.push(rel.join('/'))
    if (rel.length >= MAX_BRAINDUMP_DEPTH) return
    for (const e of entries) if (e.isDirectory() && SEGMENT_PATTERN.test(e.name)) await walk([...rel, e.name])
  }
  await walk([])
  return out.sort()
}
const knownBraindumps = async (dir: string) => (await braindumpIds(dir)).map(braindumpPath)

async function readBraindump(dir: string, id: string, withText: boolean, published: Map<string, string>): Promise<BraindumpInfo> {
  const path = braindumpPath(id)
  const text = (await readTextOrNull(join(dir, path))) ?? ''
  const updated = await lastChange(dir, path)
  const rt = await readTextOrNull(join(dir, reviewPath(id)))
  const review: ReviewInfo | null = rt === null ? null : { path: reviewPath(id), ...(withText ? { text: rt } : {}), updated: await lastChange(dir, reviewPath(id)), published: published.has(reviewPath(id)) }
  const changedAfterReview = !!(updated && review?.updated && await isAfter(dir, updated.commit, review.updated.commit))
  const mt = await readTextOrNull(join(dir, metadataPath(id)))
  const md = readBraindumpMetadata(mt)
  const metadata = mt === null ? null : { path: metadataPath(id), updated: await lastChange(dir, metadataPath(id)), ...(md.problem ? { problem: md.problem } : {}) }
  return { id, path, title: braindumpTitle(id, text), excerpt: braindumpExcerpt(text), ...(withText ? { text } : {}), updated, published: published.has(path), review, changedAfterReview, tags: md.tags, metadata, attachments: await attachmentInfos(dir, id, md.attachments) }
}
async function attachmentInfos(dir: string, id: string, names: string[]): Promise<AttachmentInfo[]> {
  const out: AttachmentInfo[] = []
  for (const name of names) {
    const path = attachmentPath(id, name)
    const st = await lstat(join(dir, path)).catch(() => null)
    const base = { name, path, kind: attachmentKind(name) }
    if (!st) out.push({ ...base, present: false, problem: 'listed in metadata.yaml, but the file is not in the folder' })
    else if (st.isSymbolicLink()) out.push({ ...base, present: false, problem: 'a symbolic link, not a file: not read' })
    else if (!st.isFile()) out.push({ ...base, present: false, problem: 'not a regular file' })
    else out.push({ ...base, present: true, size: st.size })
  }
  return out
}

// Every preferences/<name>.md, sorted by name. They are few and short, and
// every run is given them whole, so the text is always read.
async function readPreferences(dir: string, published: Map<string, string>): Promise<PreferenceInfo[]> {
  const out: PreferenceInfo[] = []
  for (const e of (await readdir(join(dir, PREFERENCES_DIR), { withFileTypes: true }).catch(() => [])).filter(e => e.isFile() && e.name.endsWith('.md') && isPreferenceName(e.name.slice(0, -3))).sort((a, b) => a.name.localeCompare(b.name))) {
    const name = e.name.slice(0, -3), path = preferencePath(name)
    const text = (await readTextOrNull(join(dir, path))) ?? ''
    out.push({ name, path, title: braindumpTitle(name, text), text, updated: await lastChange(dir, path), published: published.has(path) })
  }
  return out
}

async function readSnapshot(ctx: CatalogContext, s: CatalogSetting, head: string, withText: boolean): Promise<CatalogSnapshot> {
  const dir = checkoutDir(ctx.area)
  const g = needGitea(ctx)
  const mt = await readTextOrNull(join(dir, CATALOG_FILE))
  const mp = mt === null ? null : parseMycatalog(mt)
  const old = mt === null && await exists(join(dir, OLD_LAYOUT.marker))
  const catalog = mt === null ? { doc: null, problem: old ? OLD_LAYOUT_PROBLEM : `${CATALOG_FILE} is missing`, issues: [] } : mp!.ok ? { doc: mp!.model, issues: validateMycatalog(mp!.model) } : { doc: null, problem: mp!.problem.message, issues: [] }
  const published = (await readPublished(dir)).paths
  const braindumps: BraindumpInfo[] = []
  for (const id of await braindumpIds(dir)) braindumps.push(await readBraindump(dir, id, withText, published))
  const known = braindumps.map(b => b.path)
  const refs = { ...(await planRefs(ctx, s, dir)), braindumps: known }
  const plans: PlanInfo[] = []
  for (const f of (await readdir(join(dir, SUMMONPLAN_DIR)).catch(() => [] as string[])).filter(f => f.endsWith('.yaml')).sort()) {
    const name = f.slice(0, -5)
    const path = summonplanPath(name)
    const r = parseSummonplan((await readTextOrNull(join(dir, path))) ?? '')
    plans.push(r.ok ? { name, path, plan: r.model, issues: validateSummonplan(r.model, refs, name) } : { name, path, plan: null, problem: r.problem.message, issues: [] })
  }
  const ct = await readTextOrNull(join(dir, PROJECTS_PATH))
  const cp = ct === null ? null : parseProjects(ct)
  const projects = ct === null ? { doc: null, problem: `${PROJECTS_PATH} is missing`, issues: [] } : cp!.ok ? { doc: cp!.model, issues: validateProjects(cp!.model, { braindumps: known }) } : { doc: null, problem: cp!.problem.message, issues: [] }
  const web = g.webUrl(s.repository.owner, s.repository.name)
  return { setting: s, web, head, catalog, braindumps, preferences: await readPreferences(dir, published), plans, projects, index: await readIndex(dir), archived: await readArchives(dir, web, s.branch), published }
}

// What the catalog holds now (read from Gitea at most every maxAgeMs).
export async function catalogSnapshot(ctx: CatalogContext, o: { maxAgeMs?: number; withText?: boolean } = {}): Promise<CatalogSnapshot> {
  const s = await needSetting(ctx)
  const maxAgeMs = o.maxAgeMs ?? 10_000, withText = !!o.withText
  const dir = checkoutDir(ctx.area), key = `${dir}\0${withText ? 1 : 0}`, setting = JSON.stringify(s)
  return withLock(settingFile(ctx.area), async () => {
    // smoother_wfe p1: one view asks for the snapshot ~11 times. A snapshot read within the caller's own
    // freshness window is the answer while the clone's head and the setting are what they were; a caller
    // that asks for Gitea's state now (maxAgeMs 0) always reads. Each caller gets its own copy.
    const held = snapshotMemo.get(key)
    if (held && held.setting === setting && Date.now() - held.at < maxAgeMs && held.snap.head === await headOf(dir)) return structuredClone(held.snap)
    const snap = await readSnapshot(ctx, s, await sync(ctx, s, maxAgeMs), withText)
    snapshotMemo.set(key, { at: Date.now(), setting, snap: structuredClone(snap) })
    return snap
  }, { what: 'the catalog' })
}
const snapshotMemo = new Map<string, { at: number; setting: string; snap: CatalogSnapshot }>()

// ---- relations: braindumps ↔ projects --------------------------------------------

// p2: a plan-wide binding is reported with entry `*` (yamlDoc PLAN_WIDE); in words:
export const whomBound = (entry: string) => entry === PLAN_WIDE ? 'every project of the plan' : entry


async function challengesBrief(ctx: CatalogContext, s: CatalogSetting, published: Map<string, string>): Promise<ChallengesBrief> {
  const here = challengesHere(ctx, s)
  const none = { open: 0, resolved: 0, withdrawn: 0, custom: 0, unspecified: 0 }
  if (!here.config) return { available: false, inCatalog: false, reason: here.reason, counts: none, items: [] }
  let store = ctx.challenges, own = false
  try {
    if (!store) { const { ChallengeStore } = await import('./challenges.ts'); store = new ChallengeStore({ area: ctx.area, env: async () => ctx.gitea ? ctx.gitea.gitEnv() : {} }); own = true }
    await store.sync()
    const l = store.list({ limit: 500 })
    const isPublished = (id: string) => [...published.keys()].some(p => p.startsWith(`${CHALLENGES_DIR}/${id}/`))
    return { available: true, inCatalog: here.inCatalog, reason: here.reason, counts: l.counts,
      items: l.challenges.map(c => ({ id: c.id, title: c.title, state: c.state, stateKind: c.stateKind, projects: c.projects, tags: c.tags ?? [], trials: c.trials.length, ...((o: string[]) => ({ occurrences: o.length, lastOccurrence: o.at(-1)?.slice('occurrences/'.length, 'occurrences/'.length + 10) ?? null }))(c.files.filter(f => f.name.startsWith('occurrences/')).map(f => f.name).sort()), updated: { at: c.updated.at, by: c.updated.by }, published: here.inCatalog && isPublished(c.id) })) }
  } catch (e) { return { available: false, inCatalog: here.inCatalog, reason: (e as Error).message, counts: none, items: [] } } finally { if (own) store?.close() }
}

async function personOf(area: string): Promise<string | null> {
  try { const c = JSON.parse((await readTextOrNull(join(area, 'conversations.json'))) ?? '{}') as { person?: unknown }; return typeof c.person === 'string' ? c.person : null } catch { return null }
}

// bind_braindump_to_projects p2: where one local braindump is bound in this installation's plan,
// for the readers that must know (the review request, guidance). given: the projects a binding
// already gives it to (every project of the plan with a plan-wide binding, else the bound ones).
export interface BindingsOf { plan: string; all: BoundAll | null; own: { project: string; note: string }[]; given: string[] }
export function bindingsIn(snap: CatalogSnapshot, id: string): BindingsOf {
  const plan = snap.plans.find(p => p.name === snap.setting.plan)?.plan ?? null
  const path = braindumpPath(id)
  const all = (x => x ? { note: x.note } : null)(plan?.bound?.find(x => x.braindump === path))
  const own = (plan?.entries ?? []).flatMap(e => (e.bound ?? []).filter(x => x.braindump === path).slice(0, 1).map(x => ({ project: e.project, note: x.note })))
  return { plan: snap.setting.plan, all, own, given: all ? (plan?.entries ?? []).map(e => e.project) : own.map(x => x.project) }
}
const quoted = (note: string) => note.trim() ? `“${note.trim().replace(/\s+/g, ' ')}”` : '(no note)'
export const bindingLines = (b: BindingsOf): string[] => [
  ...(b.all ? [`every project of plan ${b.plan}: ${quoted(b.all.note)}`] : []),
  ...b.own.map(x => `${x.project}${b.all ? ' (its own binding, given instead of the plan-wide one)' : ''}: ${quoted(x.note)}`)]

type Known = { projects: { id: string }[]; workspaces: { id: string; project?: string }[] }
// cluster: the cluster's braindumps (cluster_building p1); a cluster: ground is looked up there.
export function relate(snap: CatalogSnapshot, reg: Known, cluster: BraindumpInfo[] = []): { braindumps: (BraindumpInfo & { projects: string[] } & Bindings)[]; projects: ProjectGround[]; cluster: (BraindumpInfo & { projects: string[] } & Bindings)[]; planBound: CatalogView['planBound'] } {
  const registered = reg.projects.map(p => p.id)
  const plan = snap.plans.find(p => p.name === snap.setting.plan)?.plan ?? null
  const byPath = new Map<string, BraindumpInfo>([...snap.braindumps.map(b => [b.path, b] as const), ...cluster.map(b => [`${CLUSTER_PREFIX}${b.path}`, { ...b, id: `${CLUSTER_PREFIX}${b.id}` }] as const)])
  const boundTo = (path: string): Bindings => ({
    boundTo: (plan?.entries ?? []).flatMap(e => (e.bound ?? []).filter(x => x.braindump === path).slice(0, 1).map(x => ({ project: e.project, note: x.note, from: 'entry' as const }))),
    boundAll: (x => x ? { note: x.note } : null)(plan?.bound?.find(x => x.braindump === path)),
  })
  const named = (x: { braindump: string; note: string }) => { const b = byPath.get(x.braindump); return b ? { id: b.id, title: b.title, note: x.note } : { id: x.braindump, title: x.braindump, note: x.note, missing: true } }
  const braindumps = snap.braindumps.map(b => ({ ...b, projects: (plan?.entries ?? []).filter(e => e.because.includes(b.path)).map(e => e.project), ...boundTo(b.path) }))
  const ids = [...new Set([...registered, ...(plan?.entries ?? []).map(e => e.project)])].sort()
  const projects = ids.map((id): ProjectGround => {
    const entry = plan?.entries.find(e => e.project === id) ?? null
    return {
      project: id, registered: registered.includes(id), entry,
      ...(reg.workspaces.find(w => w.project === id || w.id === id) ? { workspace: (reg.workspaces.find(w => w.project === id) ?? reg.workspaces.find(w => w.id === id))!.id } : {}),
      braindumps: (entry?.because ?? []).map(p => { const b = byPath.get(p); return b ? { id: b.id, title: b.title, excerpt: b.excerpt } : { id: p, title: p, excerpt: '', missing: true } }),
      bound: boundFor(plan, id).map(x => ({ ...named(x), from: x.from })),
    }
  })
  return { braindumps, projects, cluster: cluster.map(b => ({ ...b, projects: (plan?.entries ?? []).filter(e => e.because.includes(`${CLUSTER_PREFIX}${b.path}`)).map(e => e.project), ...boundTo(`${CLUSTER_PREFIX}${b.path}`) })), planBound: (plan?.bound ?? []).map(named) }
}

// The cluster's braindumps as this installation sees them, or why they cannot be read.
async function clusterRead(ctx: CatalogContext, s: CatalogSetting, o: { maxAgeMs?: number; withText?: boolean } = {}) {
  if (!s.cluster) return null
  const { clusterSnapshot } = await import('./catalogCluster.ts')
  try { return { snap: await clusterSnapshot(ctx, s, o) } } catch (e) { return { problem: (e as Error).message } }
}

// The last publication of the catalog (its journal) and whether a selected file changed since.
export async function publicationBrief(ctx: CatalogContext, snap: CatalogSnapshot): Promise<CatalogView['publication']> {
  const ws = snap.setting.publicationWorkspace ?? null
  const dir = checkoutDir(ctx.area)
  const p = await withLock(settingFile(ctx.area), () => readPublished(dir), { what: 'the catalog' })
  if (!p.contract) return null
  let last: NonNullable<CatalogView['publication']>['last'] = null
  if (ws) try {
    const j = JSON.parse((await readTextOrNull(join(ws, '.agdev', 'publication', 'github.json'))) ?? 'null') as { repositories?: Record<string, { publications?: { status?: string; public_commit?: string; source_rev?: string; published_at?: string }[] }> } | null
    const l = Object.values(j?.repositories ?? {}).flatMap(r => r.publications ?? []).filter(x => x.status === 'published' && x.public_commit).sort((a, b) => (a.published_at ?? '').localeCompare(b.published_at ?? '')).at(-1)
    if (l) last = { publicCommit: l.public_commit!, sourceRev: l.source_rev ?? '', at: l.published_at ?? '' }
  } catch { /* no journal */ }
  let changedSince = !last
  if (last?.sourceRev) changedSince = await withLock(settingFile(ctx.area), async () => {
    const d = await git(dir, ['diff', '--name-only', last!.sourceRev, 'HEAD'])
    if (d.code !== 0) return true
    return d.stdout.split('\n').filter(Boolean).some(f => p.paths.has(f) || f.startsWith('publication/'))
  }, { what: 'the catalog' })
  return { workspace: ws, last, changedSince, destination: p.destination }
}

async function waitingView(ctx: CatalogContext, o: { asked: import('./catalogDrafts.ts').AskedLine[] | null; links: import('./catalogLinks.ts').LinksView; disclosure: import('./catalogRules.ts').Disclosure | null; pub: CatalogView['publication']; nodes?: Record<string, import('./nodeProposals.ts').NodeBrief>; titles?: Map<string, string> }): Promise<WaitingView> {
  const v = await rawWaiting(ctx, o)
  // ensure_notification p2: which items each group holds, and which of them the person is needed for.
  const { catalogItems } = await import('./catalogItems.ts')
  const ci = await catalogItems(ctx).catch(() => null)
  const required = new Set(await requiredCatalogIds(ctx.area, ci))
  const refsOf = (w: WaitingItem): string[] => (ci?.items ?? []).filter(x =>
    w.kind === 'nodes' ? x.kind === 'node' && x.braindump === w.braindump
      : w.kind === 'links' ? x.kind === 'link'
      : w.kind === 'disclosure' ? x.kind === 'disclosure' && x.ref.endsWith(`#${w.n}`)
      : w.kind === 'licence' ? x.kind === 'licence'
      : w.kind === 'answer' ? x.kind === 'ask' && !!w.ask && (x.ref === `ask/${w.ask.id}` || x.ref.startsWith(`ask/${w.ask.id}#`))
      : w.kind === 'publisher' ? x.kind === 'publisher' && !!w.question && x.question?.id === w.question.question.id && x.question?.run === w.question.run
      : w.kind === 'publication' ? x.kind === 'publication' : false).map(x => x.ref)
  for (const w of v.items) {
    const refs = refsOf(w)
    w.refs = refs
    const req = refs.map(r => r.startsWith('question:') ? r : `catalog:${r}`).filter(id => required.has(id))
    if (req.length) w.required = req
    if (w.kind === 'publication') w.fact = true
  }
  const ids = [...required]
  const optional = (ci?.items ?? []).filter(x => !x.fact && !required.has(x.ref.startsWith('question:') ? x.ref : `catalog:${x.ref}`)).length
  return { count: ids.length, items: v.items, required: ids, optional, complete: !!ci && Object.values(ci.readers).every(r => r.state !== 'failed'), ...(ci ? { readers: ci.readers } : {}) }
}

// The Catalog subset of the person's requests: required bindings whose item is open, and publisher questions (run
// questions to the person). The same IDs as GET api/person/requests.
export async function requiredCatalogIds(area: string, ci: import('../shared/catalogItems.ts').CatalogItemsView | null): Promise<string[]> {
  const { personRequestIndex } = await import('./personRequestIndex.ts')
  let bound: string[] = []
  try { bound = personRequestIndex(area).requiredOpen().filter(b => b.id.startsWith('catalog:')).map(b => b.ref) } catch { /* no index: none bound */ }
  const open = new Map((ci?.items ?? []).map(x => [x.ref, x]))
  return [...bound.filter(r => open.has(r) && !open.get(r)!.stale).map(r => `catalog:${r}`), ...(ci?.items ?? []).filter(x => x.kind === 'publisher').map(x => x.ref)]
}

async function rawWaiting(ctx: CatalogContext, o: { asked: import('./catalogDrafts.ts').AskedLine[] | null; links: import('./catalogLinks.ts').LinksView; disclosure: import('./catalogRules.ts').Disclosure | null; pub: CatalogView['publication']; nodes?: Record<string, import('./nodeProposals.ts').NodeBrief>; titles?: Map<string, string> }): Promise<WaitingView> {
  const items: WaitingItem[] = []
  // bd-to-wfnode p1: workflow node proposals that wait for Adopt or Decline.
  for (const [id, n] of Object.entries(o.nodes ?? {})) if (n.open) items.push({ kind: 'nodes', braindump: id, title: `${n.open} workflow node proposal${n.open === 1 ? '' : 's'} from ${o.titles?.get(id) ?? id}`, detail: 'Adopt or Decline on its card' })
  for (const a of o.asked ?? []) {
    const open = a.actions.filter(x => x.state === 'proposed').length
    if (a.state === 'written' && (open || !a.actions.length)) items.push({ kind: 'answer', title: a.title, detail: open ? `${open} action${open === 1 ? '' : 's'} wait for Do it / No` : 'the summoner answered', ask: { draft: a.draft, id: a.id }, ...(a.run ? { href: a.run.href } : {}) })
  }
  const s = o.links.suggestion
  if (s?.open) {
    const adds = s.links.filter(x => x.state === 'suggested' && x.kind === 'add').length, drops = s.open - adds
    items.push({ kind: 'links', title: `${s.open} suggested link${s.open === 1 ? '' : 's'}`, detail: [adds ? `${adds} to add` : '', drops ? `${drops} to remove` : ''].filter(Boolean).join(', ') + ': answer each with OK or No' })
  }
  const cn: Record<string, string> = { runs: 'Run records', workflows: 'Workflows', episodes: 'Episodes' }
  for (const x of s?.disclosure ?? []) if (x.state === 'suggested' && x.content) items.push({ kind: 'disclosure', n: x.n, title: `${cn[x.content] ?? x.content} of ${x.project || 'every project'}: ${x.follows === 'never-publish' ? 'never published' : 'a criterion for publishing'}`, detail: `from ${x.braindump}: “${x.quote}”${x.follows === 'never-publish' ? ' — refused by the publication tool from now on unless you answer No' : ' — the publisher reads it once you answer OK; it selects nothing by itself'}` })
  for (const x of s?.disclosure ?? []) if (x.state === 'suggested' && !x.content) items.push({ kind: 'disclosure', n: x.n, title: x.follows === 'never-publish' ? `${x.project}: stated private` : `${x.project}: stated public`, detail: `from ${x.braindump}: “${x.quote}”${x.follows === 'never-publish' ? ' — kept private from now on unless you answer No' : ' — nothing follows until you answer OK'}` })
  if (s?.licence?.state === 'suggested') items.push({ kind: 'licence', n: 'licence', title: `Default licence ${s.licence.licence}`, detail: `from ${s.licence.braindump}: “${s.licence.quote}”` })
  if (o.pub?.changedSince) items.push({ kind: 'publication', title: 'The public list changed since the last publication', detail: o.pub.last ? `last published from ${o.pub.last.sourceRev.slice(0, 7)} at ${o.pub.last.at.slice(0, 10)}` : 'not published yet' })
  // A publisher run that waits on a question: answered here in one batch when it attached its scope proposal
  // (improve_publish p3), else on its run.
  try {
    for (const q of await (await import('./publicationFacts.ts')).publisherQuestions(ctx)) items.push({ kind: 'publisher', title: `The publisher asks (${q.workflow}/${q.run} ${q.question.id})`, detail: q.title ?? '', href: q.href, question: q })
  } catch { /* the publisher's runs cannot be read: not listed */ }
  return { count: items.length, items }
}

// The navigation's count (user_catalog p8 decision 17; ensure_notification p2): the distinct required request IDs of the
// Catalog (the same IDs as its subset of GET api/person/requests), the number of optional items beside them, and
// whether every reader answered. Read from the item readers, never from the whole Catalog view. No catalog: 0.
export async function waitingCount(ctx: CatalogContext): Promise<{ count: number; required: string[]; optional: number; complete: boolean; readers?: Record<string, { state: string; error: string | null; items: number }> }> {
  if (!await loadCatalogSetting(ctx.area)) return { count: 0, required: [], optional: 0, complete: true }
  const ci = await (await import('./catalogItems.ts')).catalogItems(ctx)
  const required = await requiredCatalogIds(ctx.area, ci)
  const req = new Set(required)
  const optional = ci.items.filter(x => !x.fact && !req.has(x.ref.startsWith('question:') ? x.ref : `catalog:${x.ref}`)).length
  return { count: required.length, required, optional, complete: Object.values(ci.readers).every(r => r.state !== 'failed'), readers: ci.readers }
}

export async function catalogView(ctx: CatalogContext, o: { maxAgeMs?: number } = {}): Promise<CatalogView | { configured: false; reason: string }> {
  if (!await loadCatalogSetting(ctx.area)) return { configured: false, reason: `no catalog is attached (no ${CATALOG_SETTING}); run agdev core catalog init` }
  // Excerpts only: a braindump's text and review are read when it is opened (braindump()).
  const snap = await catalogSnapshot(ctx, o)
  const reg = await loadRegistry(ctx.registryFile)
  const problems: string[] = []
  const cr = await clusterRead(ctx, snap.setting, { maxAgeMs: o.maxAgeMs })
  if (cr && 'problem' in cr) problems.push(`the cluster's catalog: ${cr.problem}`)
  const clusterList = cr && 'snap' in cr ? cr.snap!.braindumps : []
  if (snap.catalog.problem) problems.push(`${CATALOG_FILE}: ${snap.catalog.problem}`)
  if (snap.projects.problem && snap.catalog.problem !== OLD_LAYOUT_PROBLEM) problems.push(`${PROJECTS_PATH}: ${snap.projects.problem}`)
  if (snap.setting.plan && !snap.plans.some(p => p.name === snap.setting.plan)) problems.push(`this installation's plan ${summonplanPath(snap.setting.plan)} does not exist yet`)
  for (const p of snap.plans) if (p.problem) problems.push(`${p.path}: ${p.problem}`)
  const issues = [
    ...snap.catalog.issues.map(issue => ({ where: CATALOG_FILE, issue })),
    ...snap.projects.issues.map(issue => ({ where: PROJECTS_PATH, issue })),
    ...snap.plans.flatMap(p => p.issues.map(issue => ({ where: p.path, issue }))),
  ]
  const cited = citationCounts(ctx.area)
  const open = new Map<string, { id: string; by: string; changes: { op: 'add' | 'remove'; tag: string }[] }[]>()
  for (const p of await tagProposals(ctx, { snap })) if (!p.stale) open.set(p.braindump, [...(open.get(p.braindump) ?? []), { id: p.id, by: p.by, changes: p.changes.map(c => ({ op: c.op, tag: c.tag })) }])
  const linksView = await (await import('./catalogLinks.ts')).linksView(ctx, snap)
  const rm = await import('./catalogRules.ts')
  const ruleList = await rm.rules(ctx).catch(e => { problems.push(`rules.yaml: ${(e as Error).message}`); return { rules: [] as import('./catalogRules.ts').RuleView[], problem: undefined as string | undefined } })
  if (ruleList.problem) problems.push(`rules.yaml cannot be read (${ruleList.problem}): no rule is in force until it is corrected`)
  const check = ruleList.rules.length ? await rm.publicationCheck(ctx).catch(() => null) : null
  const asked = await (await import('./catalogDrafts.ts')).listAsked(ctx).catch(() => null)
  const uncovered = new Map((linksView.suggestion?.uncovered ?? []).map(u => [u.braindump, u.why || 'no project serves this']))
  const disclosure = await rm.disclosure(ctx).catch(e => { problems.push(`disclosure: ${(e as Error).message}`); return null })
  const pub = snap.published.size ? await publicationBrief(ctx, snap).catch(() => null) : null
  const nodeBriefs = await (async () => { const g = await (await import('./nodeProposals.ts')).nodeBriefs(ctx.area, new Map(snap.braindumps.map(b => [b.id, b.updated?.commit ?? null]))); if (g.problem) problems.push(g.problem); return g.briefs })()
  const waiting = await waitingView(ctx, { asked, links: linksView, disclosure, pub, nodes: nodeBriefs, titles: new Map(snap.braindumps.map(b => [b.id, b.title])) })
  const cm = await import('./catalogCluster.ts')
  const clusterProjects = await cm.clusterProjects(ctx, snap.setting).catch(e => { problems.push(`the cluster's projects: ${(e as Error).message}`); return [] as import('./catalogCluster.ts').ClusterProject[] })
  return {
    configured: true,
    repository: `${snap.setting.repository.owner}/${snap.setting.repository.name}`, web: snap.web, branch: snap.setting.branch, head: snap.head, plan: snap.setting.plan,
    title: snap.catalog.doc?.title ?? '', person: await personOf(ctx.area),
    ...(r => ({ projects: r.projects, planBound: r.planBound,
      cluster: !snap.setting.cluster ? null : { url: snap.setting.cluster.url, branch: snap.setting.cluster.branch, page: snap.setting.cluster.page ?? null, web: cr && 'snap' in cr ? cr.snap!.web : '', head: cr && 'snap' in cr ? cr.snap!.head : null, ...(cr && 'problem' in cr ? { problem: cr.problem } : {}),
        braindumps: r.cluster.map(b => ({ ...b, ground: `${CLUSTER_PREFIX}${b.path}`, webFile: cr && 'snap' in cr ? `${cr.snap!.web}/src/branch/${snap.setting.cluster!.branch}/${b.path}` : '' })) },
      braindumps: r.braindumps.map(b => ({ ...b, elsewhere: cm.groundedOn(clusterProjects, b.path), cited: cited.get(b.id) ?? 0, proposals: open.get(b.id)?.length ?? 0, openProposals: open.get(b.id) ?? [], ...(uncovered.has(b.id) && !b.projects.length ? { uncovered: uncovered.get(b.id)! } : {}), ...(check?.braindumps[b.id] ? { rule: check.braindumps[b.id] } : {}) })) }))(relate(snap, reg, clusterList)),
    clusterProjects, asked, links: linksView, rules: ruleList.rules, publicationCheck: check, disclosure, waiting, publication: pub,
    followUp: await (await import('./catalogFollowUp.ts')).followUpView(ctx.area),
    // use_braindump_more p2: which decisions each braindump is operating guidance for (server/guidance.ts).
    guidance: await (async () => { const g = await (await import('./guidance.ts')).guidanceBriefs(ctx.area, new Map(snap.braindumps.map(b => [b.id, b.updated?.commit ?? null]))); if (g.problem) problems.push(g.problem); return g.briefs })(),
    // bd-to-wfnode p1: what each braindump grounds or proposes among the workflow node templates (server/nodeProposals.ts).
    nodes: nodeBriefs,
    // general_workflow p5: what each braindump grounds or proposes among the shared workflows (server/workflowProposals.ts).
    sharedWorkflows: await (async () => { const g = await (await import('./workflowProposals.ts')).workflowBriefs(ctx.area, new Map(snap.braindumps.map(b => [b.id, b.updated?.commit ?? null]))).catch(e => ({ briefs: {}, problem: (e as Error).message })); return g.briefs })(),
    preferences: snap.preferences,
    manifests: await (async () => { const r = await (await import('./manifests.ts')).catalogManifests(ctx, (await import('./conversations.ts')).viewBaseOf(ctx.area), o.maxAgeMs ?? 10_000); if (r.problem) problems.push(`manifests: ${r.problem}`); return r.manifests })().catch(e => { problems.push(`manifests: ${(e as Error).message}`); return [] }),
    plans: snap.plans.map(p => ({ name: p.name, intent: p.plan?.intent ?? '', entries: p.plan?.entries.length ?? 0, ...(p.problem ? { problem: p.problem } : {}), errors: p.issues.filter(i => i.severity === 'error').length, warnings: p.issues.filter(i => i.severity === 'warning').length })),
    index: snap.index, archived: snap.archived, challenges: await challengesBrief(ctx, snap.setting, snap.published),
    issues, problems,
  }
}

// ---- the views a page reads (the browser contract; shared/views/catalog.ts) ------------


// Why a project is here: its entry in this installation's plan, the braindumps
// behind it, and every other plan of this catalog that lists it.
export async function why(ctx: CatalogContext, project: string): Promise<WhyView> {
  const snap = await catalogSnapshot(ctx)
  const reg = await loadRegistry(ctx.registryFile)
  const cr = await clusterRead(ctx, snap.setting)
  const r = relate(snap, reg, cr && 'snap' in cr ? cr.snap!.braindumps : [])
  const ground = r.projects.find(p => p.project === project) ?? { project, registered: false, entry: null, braindumps: [], bound: [] }
  const elsewhere = snap.plans.filter(p => p.name !== snap.setting.plan && p.plan?.entries.some(e => e.project === project)).map(p => ({ plan: p.name, entry: p.plan!.entries.find(e => e.project === project)! }))
  // cluster_building p2: the same project on other installations of the cluster, grounded on this catalog.
  const all = await (await import('./catalogCluster.ts')).clusterProjects(ctx, snap.setting).catch(() => [])
  const inCluster = all.filter(p => p.project === project).map(p => ({ ...p, braindumps: p.because.filter(b => b.startsWith(CLUSTER_PREFIX)).map(b => { const x = snap.braindumps.find(y => `${CLUSTER_PREFIX}${y.path}` === b); return x ? { id: x.id, title: x.title } : { id: b, title: b, missing: true } }) }))
  return { plan: snap.setting.plan, head: snap.head, web: snap.web, ...ground, elsewhere, cluster: inCluster }
}

const historyOf = async (dir: string, path: string) => (await atHead(dir, `history\0${path}`, async () => { const r = await git(dir, ['log', '-20', '--follow', '--format=%H%x09%aI%x09%an%x09%s', '--', path]); return { ok: r.code === 0, value: r.stdout } })).trim().split('\n').filter(Boolean).map(l => { const [commit, at, author, subject] = l.split('\t'); return { commit, at, author, subject } })

// general_workflow p4: the commits of one catalog file (a shared workflow's revisions), newest first.
export async function catalogFileHistory(ctx: CatalogContext, path: string, maxAgeMs = 10_000): Promise<{ commit: string; at: string; author: string; subject: string }[]> {
  await catalogFileRead(ctx, path, maxAgeMs)
  return historyOf(checkoutDir(ctx.area), path)
}
export async function braindump(ctx: CatalogContext, id: string): Promise<BraindumpView> {
  const snap = await catalogSnapshot(ctx, { withText: true })
  const b = snap.braindumps.find(x => x.id === id)
  if (!b) throw new RequestError(404, `no braindump "${id}" in the catalog (${EPISODES_DIR}/${id}/${BRAINDUMP_FILE})`)
  const reg = await loadRegistry(ctx.registryFile)
  const related = relate(snap, reg).braindumps.find(x => x.id === id)
  const projects = related?.projects ?? [], boundTo = related?.boundTo ?? [], boundAll = related?.boundAll ?? null
  const plans = snap.plans.filter(p => p.plan?.entries.some(e => e.because.includes(b.path))).map(p => p.name)
  const cm = await import('./catalogCluster.ts')
  const elsewhere = cm.groundedOn(await cm.clusterProjects(ctx, snap.setting).catch(() => []), b.path)
  return { ...b, elsewhere, head: snap.head, web: `${snap.web}/src/branch/${snap.setting.branch}/${b.path}`, history: await historyOf(checkoutDir(ctx.area), b.path), projects, boundTo, boundAll, plans, citedBy: await citedBy(ctx, id),
    proposals: await tagProposals(ctx, { id, snap }),
    // use_braindump_more p2: its operating guidance record (local), for the card.
    guidance: (await (await import('./guidance.ts')).loadGuidance(ctx.area)).setting?.records.find(r => r.braindump === id && r.state !== 'withdrawn') ?? null,
    // bd-to-wfnode p1: the review's node reading and the grounds that name it, for the card's Workflow nodes.
    nodes: await (await import('./nodeProposals.ts')).nodeReadingOf(ctx, id).catch(e => ({ problem: (e as Error).message })),
    // general_workflow p5: the review's reading against the shared workflows, for the card's Shared workflows.
    sharedWorkflows: await (await import('./workflowProposals.ts')).workflowReadingOf(ctx, id).catch(e => ({ problem: (e as Error).message })) }
}

// ---- citing a braindump (user_catalog p4) ------------------------------------------

export async function citedBy(ctx: CatalogContext, id: string): Promise<CitedBy[]> {
  const list = citations(ctx.area, id)
  if (!list.length) return []
  const dir = checkoutDir(ctx.area)
  const now = (await git(dir, ['rev-parse', `HEAD:${braindumpPath(id)}`])).stdout.trim()
  const blobs = new Map<string, string>()
  const out: CitedBy[] = []
  for (const c of list) {
    if (!blobs.has(c.commit)) blobs.set(c.commit, (await git(dir, ['rev-parse', `${c.commit}:${braindumpPath(id)}`])).stdout.trim())
    const w = c.where
    out.push({ ...c, changed: blobs.get(c.commit) !== now,
      href: w.kind === 'conversation' ? null : `#/ws/${encodeURIComponent(w.workspace)}/run/${encodeURIComponent(w.workflow)}/${encodeURIComponent(w.run)}`,
      label: w.kind === 'conversation' ? `conversation ${w.conversation} #${w.message}` : `${w.workspace}/${w.workflow}/${w.run}` })
  }
  return out
}

const sha256 = (t: string) => createHash('sha256').update(t).digest('hex')
const showAt = async (dir: string, commit: string, path: string): Promise<string | null> => { const r = await git(dir, ['show', `${commit}:${path}`]); return r.code === 0 ? r.stdout : null }

// ---- attachments (attach_to_braindump p1) -------------------------------------------
//
// A braindump's attachments are the files its metadata.yaml lists (shared/catalog.ts). They are
// written by the same writers as its text (a draft's registration, an edit), as their bytes.
export interface AttachmentRef { name: string; sha256: string; size: number }
const sha256Bytes = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
// A regular file's bytes at a revision (null: absent, a link, a folder).
async function blobBytesAt(dir: string, rev: string, path: string): Promise<Buffer | null> {
  const t = await git(dir, ['ls-tree', '-z', rev, '--', path])
  const mode = t.stdout.split(' ')[0]
  if (t.code !== 0 || (mode !== '100644' && mode !== '100755')) return null
  const r = await gitBytes(dir, ['cat-file', 'blob', `${rev}:${path}`])
  return r.code === 0 ? r.stdout : null
}
// The list of a braindump at a revision of the clone, each name with its file's hash ('' when the
// listed file is not a regular file there: missing, a link).
async function attachmentsAt(dir: string, rev: string, id: string): Promise<{ list: string[]; files: AttachmentRef[] }> {
  const list = readBraindumpMetadata(await showAt(dir, rev, metadataPath(id))).attachments
  const files: AttachmentRef[] = []
  for (const name of list) { const b = await blobBytesAt(dir, rev, attachmentPath(id, name)); files.push(b ? { name, sha256: sha256Bytes(b), size: b.length } : { name, sha256: '', size: 0 }) }
  return { list, files }
}
// The same in the clone's working tree (under the lock, after a sync): what a write is checked against.
async function attachmentsHere(dir: string, id: string): Promise<{ list: string[]; files: AttachmentRef[] }> {
  const list = readBraindumpMetadata(await readTextOrNull(join(dir, metadataPath(id)))).attachments
  const files: AttachmentRef[] = []
  for (const name of list) {
    const f = join(dir, attachmentPath(id, name))
    if (!(await lstat(f).catch(() => null))?.isFile()) { files.push({ name, sha256: '', size: 0 }); continue }
    const b = await readFile(f)
    files.push({ name, sha256: sha256Bytes(b), size: b.length })
  }
  return { list, files }
}
export const sameFiles = (a: readonly { name: string; sha256: string }[], b: readonly { name: string; sha256: string }[]) =>
  a.length === b.length && a.every(x => b.some(y => y.name === x.name && y.sha256 === x.sha256))
// One name a writer is given: normalized and checked.
export function needAttachmentName(raw: string): string {
  const name = normalizeAttachmentName(raw)
  const p = attachmentNameProblem(name)
  if (p) throw new RequestError(400, `attachment: ${p}`, { code: 'attachment-name' })
  return name
}
export function needAttachmentSize(size: number, name: string) {
  if (size > MAX_ATTACHMENT_BYTES) throw new RequestError(413, `${name} is ${size} bytes; an attachment is at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB`, { code: 'attachment-limit' })
}
// A braindump's attachments at the catalog's head (fresh), with their hashes: what an edit starts from.
export async function braindumpAttachments(ctx: CatalogContext, id: string): Promise<{ head: string; list: string[]; files: AttachmentRef[] }> {
  const s = await needSetting(ctx)
  needId(id)
  return withLock(settingFile(ctx.area), async () => {
    const head = await sync(ctx, s, 0)
    return { head, ...await attachmentsAt(checkoutDir(ctx.area), 'HEAD', id) }
  }, { what: 'the catalog' })
}
// One attachment's bytes, at the commit named (the revision a page shows) or at the head.
export async function attachmentFile(ctx: CatalogContext, id: string, raw: string, at?: string): Promise<{ name: string; bytes: Buffer; commit: string }> {
  const s = await needSetting(ctx)
  needId(id)
  const name = needAttachmentName(raw)
  if (at !== undefined && !/^[0-9a-f]{7,64}$/.test(at)) throw new RequestError(400, `"${at}" is not a commit id`)
  return withLock(settingFile(ctx.area), async () => {
    const dir = checkoutDir(ctx.area)
    if (!at || (await git(dir, ['cat-file', '-e', `${at}^{commit}`])).code !== 0) await sync(ctx, s, at ? 0 : 10_000)
    const commit = (await git(dir, ['rev-parse', '--verify', '--quiet', `${at ?? 'HEAD'}^{commit}`])).stdout.trim()
    if (!commit) throw new RequestError(404, `the catalog has no commit ${at}`)
    const list = readBraindumpMetadata(await showAt(dir, commit, metadataPath(id))).attachments
    if (!list.includes(name)) throw new RequestError(404, `braindump ${id} has no attachment "${name}" at ${commit.slice(0, 7)}`)
    const bytes = await blobBytesAt(dir, commit, attachmentPath(id, name))
    if (!bytes) throw new RequestError(404, `the attachment "${name}" of ${id} is not a file at ${commit.slice(0, 7)} (removed outside agdev?)`)
    return { name, bytes, commit }
  }, { what: 'the catalog' })
}
// What a writer does to a braindump's attachments: the list after, the bytes of each file
// written (new, or replacing a listed one), and the list with hashes it was made against
// (an edit; null for a new braindump). Files of the list after that are not written are kept.
export interface AttachmentWrite { list: string[]; add: { name: string; bytes: Buffer }[]; expected: { name: string; sha256: string }[] | null }
function needAttachmentWrite(w: AttachmentWrite): AttachmentWrite {
  const list = w.list.map(needAttachmentName)
  if (list.length > MAX_ATTACHMENTS) throw new RequestError(400, `at most ${MAX_ATTACHMENTS} attachments`, { code: 'attachment-limit' })
  if (list.some((x, i) => list.findIndex(y => sameAttachment(x, y)) !== i)) throw new RequestError(400, 'two attachments have the same name')
  for (const a of w.add) { if (!list.includes(a.name)) throw new RequestError(400, `${a.name} is written but not listed`); needAttachmentSize(a.bytes.length, a.name) }
  return { ...w, list }
}
// Checks the folder at commit time: the attachments are what the writer read (an edit), and every
// file written that was not listed before lands on a free name (no file or folder there).
async function checkAttachmentWrite(dir: string, id: string, w: AttachmentWrite): Promise<void> {
  const before = await attachmentsHere(dir, id)
  if (w.expected) {
    if (!sameFiles(before.files, w.expected))
      throw new RequestError(409, `the attachments of "${id}" changed since they were read (now: ${before.list.join(', ') || 'none'})`, { code: 'changed' })
  }
  const listed = w.expected ? w.expected.map(e => e.name) : []
  const entries = await readdir(join(dir, EPISODES_DIR, id), { withFileTypes: true }).catch(() => [])
  for (const a of w.add) {
    if (listed.includes(a.name)) continue
    const hit = entries.find(e => e.name.normalize('NFC').toLowerCase() === a.name.toLowerCase())
    if (hit) throw new RequestError(409, `the folder of "${id}" already holds ${hit.isDirectory() ? 'a folder' : 'a file'} "${hit.name}": rename the attachment`, { code: 'attachment-taken' })
  }
}
// The changes of an attachment write: listed files no longer listed are removed, written files written.
function attachmentChanges(id: string, w: AttachmentWrite): CatalogChange[] {
  const gone = (w.expected ?? []).filter(e => !w.list.includes(e.name)).map(e => ({ path: attachmentPath(id, e.name), text: null }))
  return [...gone, ...w.add.map(a => ({ path: attachmentPath(id, a.name), text: a.bytes }))]
}
const attachmentWords = (w: AttachmentWrite) => {
  const before = (w.expected ?? []).map(e => e.name)
  const added = w.add.filter(a => !before.includes(a.name)).map(a => a.name), replaced = w.add.filter(a => before.includes(a.name)).map(a => a.name), removed = before.filter(n => !w.list.includes(n))
  return [added.length ? `added ${added.join(', ')}` : '', replaced.length ? `replaced ${replaced.join(', ')}` : '', removed.length ? `removed ${removed.join(', ')}` : ''].filter(Boolean).join('; ')
}

// A braindump at the catalog's head now, or at the commit named: what a
// citation records. Refused when the path or the commit does not resolve: a
// message never carries a citation that cannot be read.
// cluster_building p1: a cited id cluster:<path> is a braindump of the cluster's catalog,
// read from its clone; any other id is this catalog's.
async function citeSource(ctx: CatalogContext, s: CatalogSetting, id: string) {
  if (id.startsWith(CLUSTER_PREFIX)) {
    const bid = id.slice(CLUSTER_PREFIX.length)
    needId(bid)
    return { bid, ...(await import('./catalogCluster.ts')).clusterCiteSource(ctx, s), cluster: true }
  }
  needId(id)
  return { bid: id, dir: checkoutDir(ctx.area), lock: settingFile(ctx.area), sync: (maxAgeMs: number) => sync(ctx, s, maxAgeMs), repo: `the catalog ${s.repository.owner}/${s.repository.name}`, show: 'agdev core catalog braindump show', cluster: false }
}

export async function pinBraindump(ctx: CatalogContext, id: string, at?: string): Promise<BraindumpAttachmentRef> {
  const s = await needSetting(ctx)
  const src = await citeSource(ctx, s, id)
  return withLock(src.lock, async () => {
    const head = await src.sync(0)
    const dir = src.dir
    let commit = head
    if (at) {
      if (!/^[0-9a-f]{7,64}$/.test(at)) throw new RequestError(400, `"${at}" is not a commit id`)
      const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${at}^{commit}`])
      if (r.code !== 0) throw new RequestError(404, `${src.repo} has no commit ${at}`, { code: 'missing' })
      commit = r.stdout.trim()
    }
    const text = await showAt(dir, commit, braindumpPath(src.bid))
    if (text === null) throw new RequestError(404, `no braindump "${src.bid}" in ${src.repo}${at ? ` at ${commit.slice(0, 12)}` : ''} (${braindumpPath(src.bid)}); ${src.cluster ? 'agdev core catalog cluster braindumps' : 'agdev core catalog braindump list'}`, { code: 'missing' })
    return { kind: 'braindump', id, commit, title: braindumpTitle(src.bid, text), sha256: sha256(text) }
  }, { what: 'the catalog' })
}
export async function pinBraindumps(ctx: CatalogContext, refs: { id: string; at?: string }[]): Promise<BraindumpAttachmentRef[]> {
  if (refs.length > 20) throw new RequestError(400, 'a message cites at most 20 braindumps')
  const out: BraindumpAttachmentRef[] = []
  for (const r of refs) {
    const id = r.id.replace(/^\/+|\/+$/g, '')
    if (!out.some(x => x.id === id)) out.push(await pinBraindump(ctx, id, r.at))
  }
  return out
}

// The file a run is given for a cited braindump: what it is, the text at the
// cited commit, the review as it was then with its author and date, and the
// names of the projects this installation's plan grounded on it then (the
// names only: their records are theirs to be asked for).
export async function citedText(ctx: CatalogContext, ref: BraindumpAttachmentRef): Promise<string> {
  const s = await needSetting(ctx)
  const src = await citeSource(ctx, s, ref.id)
  // A cluster ground is named in this installation's plan as it is now (the plan is in another repository).
  const localPlan = src.cluster && s.plan ? await withLock(settingFile(ctx.area), async () => { await sync(ctx, s, 10_000); return showAt(checkoutDir(ctx.area), 'HEAD', summonplanPath(s.plan)) }, { what: 'the catalog' }) : null
  return withLock(src.lock, async () => {
    const dir = src.dir
    if (!await exists(join(dir, '.git')) || (await git(dir, ['cat-file', '-e', `${ref.commit}^{commit}`])).code !== 0) await src.sync(0)
    const path = braindumpPath(src.bid)
    const text = await showAt(dir, ref.commit, path)
    if (text === null) throw new RequestError(404, `the cited braindump ${ref.id} cannot be read at ${ref.commit.slice(0, 12)}`)
    if (sha256(text) !== ref.sha256) throw new RequestError(409, `the cited braindump ${ref.id}@${ref.commit.slice(0, 12)}: its text is not the one cited (hash differs)`)
    const log = async (p: string) => { const [commit, at, author] = (await git(dir, ['log', '-1', '--format=%H%x09%aI%x09%an', ref.commit, '--', p])).stdout.trim().split('\t'); return commit ? { commit, at, author } : null }
    const written = await log(path)
    const review = await showAt(dir, ref.commit, reviewPath(src.bid))
    const reviewed = review === null ? null : await log(reviewPath(src.bid))
    const tags = readBraindumpMetadata(await showAt(dir, ref.commit, metadataPath(src.bid))).tags
    const pt = src.cluster ? localPlan : s.plan ? await showAt(dir, ref.commit, summonplanPath(s.plan)) : null
    const pp = pt === null ? null : parseSummonplan(pt)
    const ground = src.cluster ? `${CLUSTER_PREFIX}${path}` : path
    const projects = pp?.ok ? pp.model.entries.filter(e => e.because.includes(ground)).map(e => e.project) : []
    return [
      `# Cited braindump: ${ref.title}`, '',
      `This is the braindump \`${src.bid}\` of ${src.repo}, as it was at commit ${ref.commit.slice(0, 12)} when it was cited with the words you were given.${src.cluster ? ' The cluster\'s catalog is the one catalog of the cluster, on the parent installation; this installation reads it and does not write it. As a plan ground it is written `' + ground + '`.' : ''}`,
      'It is the ground of this request: what the person stands on when asking. It is not an instruction to carry out in full, and it is not a preference (how work is done). Do what the request asks; read this to understand why it is asked and what it is part of.',
      `A later edit never changes this file. The present text: \`${src.show} ${src.bid}\`.`, '',
      `- Path: \`${path}\`${written ? `; last changed by ${written.author}, ${written.at.slice(0, 10)} (${written.commit.slice(0, 12)})` : ''}`,
      `- Projects this installation's plan${s.plan ? ` (${s.plan})` : ''} grounded on it ${src.cluster ? 'now' : 'then'}: ${projects.length ? projects.join(', ') : 'none'}`,
      ...(tags.length ? [`- Tags then (the owner's optional labels, ${METADATA_FILE}; they ask for nothing by themselves): ${tags.join(', ')}`] : []),
      `- Review: ${reviewed ? `by ${reviewed.author}, ${reviewed.at.slice(0, 10)} (${reviewed.commit.slice(0, 12)}); below` : review !== null ? 'below' : 'none existed at this commit'}`, '',
      '---', '', '## The braindump', '', text.trimEnd(), '',
      ...(review !== null ? ['---', '', `## Its review${reviewed ? ` (${reviewed.author}, ${reviewed.at.slice(0, 10)})` : ''}`, '', 'A review is free text about the braindump: what of it became real, where, what did not.', '', review.trimEnd(), ''] : []),
    ].join('\n')
  }, { what: 'the catalog' })
}

// Whether each cited braindump's text changed since its cited commit: the
// last change of the present text when it differs, `removed` when it is gone.
export async function citedNow(ctx: CatalogContext, refs: { id: string; commit: string }[]): Promise<Map<string, { changed: Change | null; removed: boolean }>> {
  const out = new Map<string, { changed: Change | null; removed: boolean }>()
  if (!refs.length) return out
  const s = await loadCatalogSetting(ctx.area)
  if (!s) return out
  for (const cluster of [false, true]) {
  const mine = refs.filter(r => r.id.startsWith(CLUSTER_PREFIX) === cluster)
  if (!mine.length || (cluster && !s.cluster)) continue
  const src = await citeSource(ctx, s, mine[0].id)
  await withLock(src.lock, async () => {
    await src.sync(10_000)
    const dir = src.dir
    for (const r of mine) {
      const key = `${r.id}@${r.commit}`
      if (out.has(key)) continue
      const path = braindumpPath(cluster ? r.id.slice(CLUSTER_PREFIX.length) : r.id)
      const now = await blobAt(dir, 'HEAD', path)
      if (!now) { out.set(key, { changed: null, removed: true }); continue }
      out.set(key, { changed: await blobAt(dir, r.commit, path) === now ? null : await lastChange(dir, path), removed: false })
    }
  }, { what: 'the catalog' })
  }
  return out
}

export async function plan(ctx: CatalogContext, name: string) {
  const snap = await catalogSnapshot(ctx, {})
  const p = snap.plans.find(x => x.name === name)
  if (!p) throw new RequestError(404, `no summonplan "${name}" in the catalog (${snap.plans.map(x => x.name).join(', ') || 'none yet'})`)
  const text = (await readTextOrNull(join(checkoutDir(ctx.area), p.path))) ?? ''
  return { ...p, text, head: snap.head, current: name === snap.setting.plan }
}

// ---- changes -------------------------------------------------------------------

const needId = (id: string) => {
  if (!isBraindumpId(id)) throw new RequestError(400, `"${id}" is not a braindump path: folder names below ${EPISODES_DIR}/, each of lower-case letters, digits, "-", "_" and "." (${SEGMENT_PATTERN.source}), at most ${MAX_BRAINDUMP_DEPTH} deep`)
}
// base: the commit the change was made against (the file's last change or any later head).
async function refuseIfChangedSince(dir: string, path: string, base: string | undefined, what: string) {
  if (!base) return
  const last = await lastChange(dir, path)
  if (last && last.commit !== base && (await git(dir, ['merge-base', '--is-ancestor', last.commit, base])).code !== 0) {
    throw new RequestError(409, `${what} was changed since ${base.slice(0, 7)} (by ${last.author} at ${last.at}, ${last.commit.slice(0, 7)}); read it again and redo the change`)
  }
}

export type BraindumpOp = 'add' | 'edit' | 'remove'
// user_catalog p6 ex2: tags written in the text are the braindump's tags
// (shared/catalog.ts textTags): on every commit of a body, what the new text
// writes is added and what the old text wrote and the new one does not is
// removed, in the same commit; tags set otherwise stay. The text is kept as typed.
export async function changeBraindump(ctx: CatalogContext, o: { op: BraindumpOp; id: string; text?: string; author: string; base?: string; message?: string; force?: boolean; tags?: string[]; trailer?: string; attachments?: AttachmentWrite }) {
  const s = await needSetting(ctx)
  needId(o.id)
  if (o.op === 'add') (await import('./catalogCluster.ts')).refuseLocalBraindump(s)
  const path = braindumpPath(o.id)
  if (o.op !== 'remove' && (typeof o.text !== 'string' || !o.text.trim())) throw new RequestError(400, 'a braindump needs its text')
  const text = o.op === 'remove' ? null : o.text!.endsWith('\n') ? o.text! : `${o.text}\n`
  const given = o.op === 'add' && o.tags?.length ? needTags(o.tags) : []
  let tagNote = ''
  // attach_to_braindump p1: an edit may change the attachments in the same commit.
  if (o.attachments && o.op !== 'edit') throw new RequestError(400, 'attachments are changed by an edit')
  const att = o.attachments ? needAttachmentWrite(o.attachments) : null
  const attNote = att ? attachmentWords(att) : ''
  // Removing a braindump removes its review, its metadata and its attachments with it; other files of the folder are the owner's and stay.
  const changes = async (dir: string): Promise<CatalogChange[]> => {
    if (o.op === 'remove') return [{ path, text }, { path: reviewPath(o.id), text: null }, { path: metadataPath(o.id), text: null },
      ...(await attachmentsHere(dir, o.id)).list.map(n => ({ path: attachmentPath(o.id, n), text: null }))]
    const meta = o.op === 'add' ? null : await readTextOrNull(join(dir, metadataPath(o.id)))
    const present = o.op === 'add' ? given : readBraindumpMetadata(meta).tags
    const next = needTags(tagsAfterText(present, o.op === 'add' ? null : await readTextOrNull(join(dir, path)), text!))
    const before = o.op === 'add' ? [] : present
    const add = next.filter(t => !before.some(b => sameTag(b, t))), rm = before.filter(t => !next.some(n => sameTag(n, t)))
    tagNote = add.length || rm.length ? tagWords(add, rm) : ''
    const set: { tags?: string[]; attachments?: string[] } = {}
    if (add.length || rm.length) set.tags = next
    if (att && JSON.stringify(readBraindumpMetadata(meta).attachments) !== JSON.stringify(att.list)) set.attachments = att.list
    return [{ path, text }, ...(Object.keys(set).length ? [{ path: metadataPath(o.id), text: writeBraindumpMetadata(meta, set) }] : []), ...(att ? attachmentChanges(o.id, att) : [])]
  }
  const r = await commitChanges(ctx, s, changes, o.author, () => [o.message?.trim() || `${o.op === 'add' ? 'Add' : o.op === 'edit' ? 'Edit' : 'Remove'} braindump ${o.id}`,
    ...(tagNote ? ['', `Tags from the text: ${tagNote}`] : []), ...(attNote ? ['', `Attachments: ${attNote}`] : []), ...(o.trailer ? ['', o.trailer] : [])].join('\n'), async dir => {
    const present = await exists(join(dir, path))
    if (o.op === 'add' && present) throw new RequestError(409, `braindump "${o.id}" already exists; edit it instead`, { code: 'taken' })
    if (o.op !== 'add' && !present) throw new RequestError(404, `no braindump "${o.id}"`)
    if (o.op !== 'add') await refuseIfChangedSince(dir, path, o.base, `braindump "${o.id}"`)
    if (att) await checkAttachmentWrite(dir, o.id, att)
    if (o.op === 'remove' && !o.force) {
      const users: string[] = [], binders: string[] = []
      for (const f of (await readdir(join(dir, SUMMONPLAN_DIR)).catch(() => [] as string[])).filter(f => f.endsWith('.yaml'))) {
        const p = parseSummonplan((await readTextOrNull(join(dir, SUMMONPLAN_DIR, f))) ?? '')
        if (p.ok && p.model.entries.some(e => e.because.includes(path))) users.push(f.slice(0, -5))
        // bind_braindump_to_projects p1: a binding holds the braindump as a ground does.
        if (p.ok && p.model.bound?.some(x => x.braindump === path)) binders.push(`every project of plan ${f.slice(0, -5)}`)
        if (p.ok) for (const e of p.model.entries) if (e.bound?.some(x => x.braindump === path)) binders.push(`${e.project} (${f.slice(0, -5)})`)
      }
      if (users.length || binders.length) throw new RequestError(409, `braindump "${o.id}" ${[users.length ? `grounds entries of ${users.join(', ')}` : '', binders.length ? `is bound to ${binders.join(', ')}` : ''].filter(Boolean).join(' and ')}; remove it from their because lists${binders.length ? ' and unbind it (agdev core catalog unbind <project> ' + o.id + ', or unbind --all ' + o.id + ')' : ''} first, or remove it anyway (--force; the plans then name a braindump that only their grounds commit holds)`)
    }
  })
  if (r.changed) await noteFollowUp(ctx.area, o.op === 'remove' ? { drop: o.id, index: true, by: o.author.trim() } : { review: o.id, by: o.author.trim() })
  // use_braindump_more p2: a removed braindump is no one's guidance any more; an edit is read again by the review.
  if (r.changed && o.op === 'remove') await (await import('./guidance.ts')).guidanceWithdrawn(ctx.area, o.id, o.author.trim(), 'removal')
  if (r.changed && o.op === 'remove') await (await import('./nodeProposals.ts')).nodesWithdrawn(ctx.area, o.id, o.author.trim(), 'removal')
  if (r.changed && o.op === 'remove') await (await import('./workflowProposals.ts')).workflowsWithdrawn(ctx.area, o.id, o.author.trim(), 'removal')
  return { ok: true, message: r.changed ? `${o.op === 'add' ? 'Added' : o.op === 'edit' ? 'Changed' : 'Removed'} braindump ${o.id} (${r.commit.slice(0, 7)})${tagNote ? `; tags from the text: ${tagNote}` : ''}${attNote ? `; attachments: ${attNote}` : ''}.` : `Braindump ${o.id} is unchanged.`, commit: r.commit, changed: r.changed, path }
}

// ---- importing braindumps from another catalog (double_layer_network p5) -------------
//
// `agdev core catalog braindump import --from <git url> <path>… [--at <commit>]`: a braindump of a catalog
// this installation may read (the owner's own on another installation) copied into this catalog at
// the same path, read once at one commit. The files directly in its folder come along byte for byte
// (body, metadata with its tags, attachments, other files the owner keeps there) except review.md,
// which is the source installation's account of what became real there. metadata.yaml gains
// `imported`: the repository, the commit read, the path, who wrote it and when, who imported it and
// when. From then on it is this catalog's braindump; nothing follows the source by itself. Importing
// a path that is here already shows what differs and changes nothing unless `replace` is given.
// A braindump tagged private at the source comes only when its path is named, never from `below`.
export interface ImportedFrom { repository: string; commit: string; path: string; author: string; written: string; changed: { commit: string; author: string; at: string }; by: string; at: string }
export interface BraindumpImportItem {
  path: string; state: 'new' | 'same' | 'differs' | 'left-out'
  files: string[]; tags: string[]; reason?: string; from?: Omit<ImportedFrom, 'by' | 'at'>
  differs?: { file: string; diff?: { op: ' ' | '-' | '+'; line: string }[] }[]
}
export async function importBraindumps(ctx: CatalogContext, o: { source: string; paths: string[]; at?: string; below?: boolean; author: string; replace?: boolean; dryRun?: boolean }) {
  const s = await needSetting(ctx)
  ;(await import('./catalogCluster.ts')).refuseLocalBraindump(s)
  if (!o.author.trim()) throw new RequestError(400, 'an import needs its author: who imports (--author)')
  if (!/^(https?|ssh|file):\/\/|^\//.test(o.source.trim())) throw new RequestError(400, `"${o.source}" is not a Git URL`)
  if (!o.paths.length) throw new RequestError(400, 'name the braindump path(s) to import')
  for (const p of o.paths) needId(p)
  const ex = await import('./nodeExamples.ts')
  const src = await ex.obtainStyleSource(ctx.area, o.source.trim(), o.at)
  const m = src.mirror, c = src.commit
  const isDump = async (id: string) => (await git(m, ['cat-file', '-e', `${c}:${braindumpPath(id)}`])).code === 0
  // Which braindumps: the named ones, and with `below` every braindump under them.
  const wanted: { id: string; named: boolean }[] = []
  for (const p of o.paths) {
    if (!await isDump(p) && !o.below) throw new RequestError(404, `${o.source} has no braindump ${p} at ${c.slice(0, 12)}`)
    if (await isDump(p)) wanted.push({ id: p, named: true })
    if (o.below) {
      const ls = await git(m, ['ls-tree', '-r', '-z', '--name-only', c, '--', `${EPISODES_DIR}/${p}/`])
      for (const f of ls.stdout.split('\0').filter(f => f.endsWith(`/${BRAINDUMP_FILE}`)).sort()) {
        const id = f.slice(EPISODES_DIR.length + 1, -(BRAINDUMP_FILE.length + 1))
        if (id !== p && isBraindumpId(id) && !wanted.some(w => w.id === id)) wanted.push({ id, named: o.paths.includes(id) })
      }
    }
  }
  if (!wanted.length) throw new RequestError(404, `${o.source} has no braindump at or below ${o.paths.join(', ')} at ${c.slice(0, 12)}`)
  const logOf = async (path: string, first: boolean) => {
    const r = await git(m, ['log', ...(first ? ['--reverse'] : ['-1']), '--format=%H%x00%an%x00%aI', c, '--', path])
    const [commit, author, at] = (r.stdout.split('\n').filter(Boolean)[0] ?? '').split('\0')
    return { commit: commit ?? '', author: author ?? '', at: at ?? '' }
  }
  const at = new Date().toISOString()
  const plan: (BraindumpImportItem & { bytes: Map<string, Buffer> })[] = []
  for (const w of wanted) {
    const ls = await git(m, ['ls-tree', '-z', c, '--', `${EPISODES_DIR}/${w.id}/`])
    const names = ls.stdout.split('\0').filter(Boolean).map(l => ({ type: l.split(' ')[1], name: l.split('\t')[1].split('/').pop()! })).filter(e => e.type === 'blob' && e.name !== REVIEW_FILE).map(e => e.name).sort()
    const bytes = new Map<string, Buffer>()
    for (const n of names) bytes.set(n, (await gitBytes(m, ['cat-file', 'blob', `${c}:${EPISODES_DIR}/${w.id}/${n}`])).stdout)
    const meta = bytes.has(METADATA_FILE) ? bytes.get(METADATA_FILE)!.toString('utf8') : null
    const tags = readBraindumpMetadata(meta).tags
    if (tags.some(t => sameTag(t, 'private')) && !w.named) { plan.push({ path: w.id, state: 'left-out', files: names, tags, reason: 'tagged private at the source: name its path to import it', bytes }); continue }
    const first = await logOf(braindumpPath(w.id), true), last = await logOf(braindumpPath(w.id), false)
    const from = { repository: o.source.trim(), commit: c, path: w.id, author: first.author, written: first.at, changed: last }
    plan.push({ path: w.id, state: 'new', files: names, tags, from, bytes })
  }
  // Against this catalog: the same files (the record of the import aside) are nothing to do.
  const strip = (t: string | null) => (t ?? '').replace(/^imported:\n(?: {2}.*\n)*/m, '')
  const dir = checkoutDir(ctx.area)
  await withLock(settingFile(ctx.area), () => sync(ctx, s, 0), { what: 'the catalog' })
  for (const it of plan.filter(x => x.state === 'new')) {
    const here = join(dir, EPISODES_DIR, it.path)
    if (!await exists(join(here, BRAINDUMP_FILE))) continue
    const local = new Map<string, Buffer>()
    for (const e of await readdir(here, { withFileTypes: true }).catch(() => [])) if (e.isFile() && e.name !== REVIEW_FILE) local.set(e.name, await readFile(join(here, e.name)))
    const differs: NonNullable<BraindumpImportItem['differs']> = []
    for (const f of [...new Set([...local.keys(), ...it.bytes.keys()])].sort()) {
      const a = local.get(f), b = it.bytes.get(f)
      const same = f === METADATA_FILE ? strip(a?.toString('utf8') ?? null) === strip(b?.toString('utf8') ?? null) : !!a && !!b && a.equals(b)
      if (same) continue
      const text = /\.(md|ya?ml|txt|json)$/.test(f)
      differs.push({ file: f, ...(text ? { diff: lineDiff(a?.toString('utf8') ?? '', b?.toString('utf8') ?? '').filter(d => d.op !== ' ') } : {}) })
    }
    it.state = differs.length ? 'differs' : 'same'
    if (differs.length) it.differs = differs
  }
  const items = plan.map(({ bytes: _b, ...rest }) => rest)
  const todo = plan.filter(x => x.state === 'new' || (x.state === 'differs' && o.replace))
  const blocked = plan.filter(x => x.state === 'differs' && !o.replace)
  const head = `${o.source.trim().replace(/\.git$/, '')} at ${c.slice(0, 12)}`
  if (o.dryRun || blocked.length || !todo.length) {
    const words = blocked.length && !o.dryRun ? `Nothing was imported: ${blocked.map(b => b.path).join(', ')} ${blocked.length === 1 ? 'is' : 'are'} here already and differ${blocked.length === 1 ? 's' : ''} from ${head} (shown). Import again with replace (--replace) to take theirs, or leave yours.`
      : !todo.length ? `Nothing to import from ${head}: ${items.map(i => `${i.path} ${i.state}`).join(', ')}.` : `Would import from ${head}: ${todo.map(t => t.path).join(', ')} (dry run; nothing written).`
    return { ok: !blocked.length || !!o.dryRun, imported: [] as string[], commit: null as string | null, source: o.source.trim(), at: c, items, message: words }
  }
  const changes: CatalogChange[] = []
  for (const it of todo) {
    const base = join(EPISODES_DIR, it.path)
    if (it.state === 'differs') for (const e of await readdir(join(dir, base), { withFileTypes: true }).catch(() => [])) if (e.isFile() && e.name !== REVIEW_FILE && !it.bytes.has(e.name)) changes.push({ path: `${base}/${e.name}`, text: null })
    for (const [n, b] of it.bytes) if (n !== METADATA_FILE) changes.push({ path: `${base}/${n}`, text: b })
    const meta = it.bytes.has(METADATA_FILE) ? it.bytes.get(METADATA_FILE)!.toString('utf8') : null
    const { parseDocument, Document } = await import('yaml')
    const doc = meta?.trim() ? parseDocument(meta) : new Document({ schema: 'ag.braindump-metadata.v1' })
    if (!doc.has('schema')) doc.set('schema', 'ag.braindump-metadata.v1')
    doc.set('imported', { ...it.from!, by: o.author.trim(), at })
    changes.push({ path: `${base}/${METADATA_FILE}`, text: doc.toString({ lineWidth: 0 }) })
  }
  const r = await commitChanges(ctx, s, changes, o.author, [`Import braindump${todo.length === 1 ? '' : 's'} ${todo.map(t => t.path).join(', ')} from ${head}`, '',
    ...todo.map(t => `${t.path}: ${t.state === 'differs' ? 'replaced' : 'new'}; written by ${t.from!.author} ${t.from!.written.slice(0, 10)}, last changed ${t.from!.changed.commit.slice(0, 7)}`),
    '', `Imported-From: ${o.source.trim()}@${c}`].join('\n'))
  if (r.changed) for (const t of todo) await noteFollowUp(ctx.area, { review: t.path, by: o.author.trim() })
  return { ok: true, imported: todo.map(t => t.path), commit: r.commit, source: o.source.trim(), at: c, items, message: `Imported ${todo.map(t => `${t.path}${t.state === 'differs' ? ' (replaced)' : ''}`).join(', ')} from ${head} (${r.commit.slice(0, 7)}). ${items.filter(i => i.state === 'same' || i.state === 'left-out').map(i => `${i.path}: ${i.state === 'same' ? 'here already, the same' : i.reason}`).join('; ')}`.trim() }
}

// user_catalog p6 ex2: the path the service gives a new braindump (decision 3
// of the plan): the name from its first line, never one that is taken or that
// any braindumps/archive/*/ held; then -2, -3, …
export async function freePath(ctx: CatalogContext, text: string): Promise<string> {
  const base = nameFromText(text)
  const snap = await catalogSnapshot(ctx, { maxAgeMs: 0 })
  const taken = (p: string) => snap.braindumps.some(b => b.id === p || b.id.startsWith(`${p}/`))
  for (let n = 1; n < 1000; n++) {
    const p = n === 1 ? base : `${base}-${n}`
    if (!taken(p) && !(await archivedAt(ctx, p)).length) return p
  }
  throw new RequestError(409, `no free path near ${base}`)
}

// user_catalog p6 ex2: renaming a braindump. The files directly in its folder
// move (folders below it are other braindumps or the owner's, and stay); every
// because naming it names the new path; one commit. What cited the old path
// shows it removed, as after an archive.
export async function moveBraindump(ctx: CatalogContext, o: { from: string; to: string; author: string; reuseArchived?: boolean }) {
  const s = await needSetting(ctx)
  needId(o.from); needId(o.to)
  if (o.from === o.to) throw new RequestError(400, 'the new path is the present one')
  if (o.to.startsWith(`${o.from}/`)) throw new RequestError(400, `${o.to} is inside ${o.from}: choose a path outside it`)
  if (!o.reuseArchived) {
    const archived = await archivedAt(ctx, o.to)
    if (archived.length) throw new RequestError(409, `${archived.join(', ')} held a braindump at ${o.to}: a braindump there takes that old identity. Choose another path (or --reuse-archived if it is the same braindump)`, { code: 'archived-path', archived })
  }
  const fromPath = braindumpPath(o.from), toPath = braindumpPath(o.to)
  let moved: string[] = [], stayed: string[] = [], because: { file: string; entry: string }[] = [], bound: { file: string; entry: string }[] = []
  const r = await commitChanges(ctx, s, async dir => {
    const src = join(dir, EPISODES_DIR, o.from)
    const entries = await readdir(src, { withFileTypes: true })
    moved = entries.filter(e => e.isFile()).map(e => e.name).sort()
    stayed = entries.filter(e => e.isDirectory()).map(e => e.name).sort()
    const out: CatalogChange[] = []
    // attach_to_braindump p1: byte for byte (a photo read as text would be corrupted).
    for (const f of moved) out.push({ path: `${EPISODES_DIR}/${o.from}/${f}`, text: null }, { path: `${EPISODES_DIR}/${o.to}/${f}`, text: await readFile(join(src, f)) })
    because = []; bound = []
    const rewrite = async (file: string, key: 'entries' | 'projects') => {
      const t = await readTextOrNull(join(dir, file))
      if (t === null) return
      const x = renameBecause(t, key, fromPath, toPath)
      if (!x) { if (t.includes(fromPath)) throw new RequestError(409, `${file} cannot be read as YAML and names ${fromPath}: nothing was moved`); return }
      if (x.changed.length || x.bound.length) { out.push({ path: file, text: x.text }); for (const c of x.changed) because.push({ file, entry: c.entry }); for (const c of x.bound) bound.push({ file, entry: c.entry }) }
    }
    for (const f of (await readdir(join(dir, SUMMONPLAN_DIR)).catch(() => [] as string[])).filter(f => f.endsWith('.yaml')).sort()) await rewrite(`${SUMMONPLAN_DIR}/${f}`, 'entries')
    await rewrite(PROJECTS_PATH, 'projects')
    return out
  }, o.author, () => [`Rename braindump ${o.from} to ${o.to}`, '', `Moved ${moved.join(', ')}${because.length ? `; because rewritten in ${because.map(b => `${b.file} (${b.entry})`).join(', ')}` : ''}${bound.length ? `; bindings rewritten in ${bound.map(b => `${b.file} (${whomBound(b.entry)})`).join(', ')}` : ''}.`].join('\n'), async dir => {
    if (!await exists(join(dir, fromPath))) throw new RequestError(404, `no braindump "${o.from}"`)
    const there = (await readdir(join(dir, EPISODES_DIR, o.to), { withFileTypes: true }).catch(() => [])).filter(e => e.isFile())
    if (there.length) throw new RequestError(409, `the path "${o.to}" holds ${there.map(e => e.name).join(', ')}: choose another path`, { code: 'taken' })
  })
  await noteFollowUp(ctx.area, { rename: { from: o.from, to: o.to }, index: true, by: o.author.trim() })
  await (await import('./guidance.ts')).guidanceRenamed(ctx.area, o.from, o.to, o.author.trim())
  await (await import('./nodeProposals.ts')).nodesRenamed(ctx, o.from, o.to, o.author.trim())
  await (await import('./workflowProposals.ts')).workflowsRenamed(ctx.area, o.from, o.to)
  return { ok: true, message: `Renamed braindump ${o.from} to ${o.to} (${r.commit.slice(0, 7)}): moved ${moved.join(', ')}${because.length ? `; because rewritten for ${because.map(b => b.entry).join(', ')}` : ''}${bound.length ? `; bindings rewritten for ${bound.map(b => whomBound(b.entry)).join(', ')}` : ''}${stayed.length ? `; folders below it stayed: ${stayed.join(', ')}` : ''}. What cited ${o.from} shows it removed.`, commit: r.commit, from: o.from, to: o.to, moved, because, bound, stayed }
}

// ---- tags (user_catalog p6 ex1) ------------------------------------------------------
//
// A braindump's optional tags are metadata.yaml beside it. Setting them is one
// commit of that file only: the body is not touched and its last change stays
// what it was. Tags are never required and never refused for what they mean.
const needTags = (raw: string[]) => {
  const n = normalizeTags(raw)
  if (n.problems.length) throw new RequestError(400, `tags: ${n.problems.join('; ')}`)
  return n.tags
}
// base for metadata: the metadata's last commit read, or "none" when it had no metadata.
async function refuseIfMetadataChanged(dir: string, id: string, base: string | undefined) {
  if (!base) return
  const last = await lastChange(dir, metadataPath(id))
  if (base === 'none') { if (last && await exists(join(dir, metadataPath(id)))) throw new RequestError(409, `the tags of "${id}" were set since you read them (by ${last.author} at ${last.at}, ${last.commit.slice(0, 7)}); read them again`, { code: 'stale' }); return }
  await refuseIfChangedSince(dir, metadataPath(id), base, `the tags of "${id}"`)
}
const tagWords = (add: string[], remove: string[]) => [...add.map(t => `+${t}`), ...remove.map(t => `-${t}`)].join(' ')

export async function setTags(ctx: CatalogContext, o: { id: string; tags?: string[]; add?: string[]; remove?: string[]; author: string; base?: string; message?: string; trailer?: string }) {
  const s = await needSetting(ctx)
  needId(o.id)
  if (!o.tags && !o.add?.length && !o.remove?.length) throw new RequestError(400, 'give the tags (tags), or tags to add or remove')
  const path = metadataPath(o.id)
  let before: string[] = [], after: string[] = []
  const r = await commitChanges(ctx, s, async dir => {
    const cur = await readTextOrNull(join(dir, path))
    before = readBraindumpMetadata(cur).tags
    let next = o.tags ? needTags(o.tags) : [...before]
    for (const t of o.add?.length ? needTags(o.add) : []) if (!next.some(x => sameTag(x, t))) next.push(t)
    for (const t of o.remove ?? []) next = next.filter(x => !sameTag(x, t.replace(/^#+/, '').trim()))
    after = needTags(next)
    return [{ path, text: writeBraindumpMetadata(cur, { tags: after }) }]
  }, o.author, () => {
    const add = after.filter(t => !before.some(b => sameTag(b, t))), rm = before.filter(t => !after.some(a => sameTag(a, t)))
    return [o.message?.trim() || `Tags of braindump ${o.id}: ${tagWords(add, rm) || 'reordered'}`, ...(o.trailer ? ['', o.trailer] : [])].join('\n')
  }, async dir => {
    if (!await exists(join(dir, braindumpPath(o.id)))) throw new RequestError(404, `no braindump "${o.id}"`)
    await refuseIfMetadataChanged(dir, o.id, o.base)
  })
  return { ok: true, message: r.changed ? `Tags of ${o.id}: ${after.join(', ') || 'none'} (${r.commit.slice(0, 7)}).` : `The tags of ${o.id} are unchanged.`, commit: r.commit, changed: r.changed, path, tags: after, before }
}

const proposalDir = (area: string) => join(area, '.local', 'catalog-proposals')
const PROPOSAL_ID = /^tp-[0-9]{8}-[0-9a-f]{8}$/
const newId = (prefix: string) => `${prefix}-${localDate().replace(/-/g, '')}-${randomBytes(4).toString('hex')}`

async function readProposal(area: string, id: string): Promise<TagProposal> {
  if (!PROPOSAL_ID.test(id)) throw new RequestError(400, `"${id}" is not a tag proposal id`)
  const t = await readTextOrNull(join(proposalDir(area), `${id}.json`))
  if (t === null) throw new RequestError(404, `no tag proposal ${id}`)
  return JSON.parse(t) as TagProposal
}
async function listProposals(area: string): Promise<TagProposal[]> {
  const out: TagProposal[] = []
  for (const f of (await readdir(proposalDir(area)).catch(() => [] as string[])).filter(f => f.endsWith('.json')).sort()) {
    try { out.push(JSON.parse((await readTextOrNull(join(proposalDir(area), f))) ?? 'null') as TagProposal) } catch { /* a broken file is not a proposal */ }
  }
  return out.filter(p => p && p.schema === 'ag.catalog-tag-proposal.v1')
}
const staleness = (p: TagProposal, b: BraindumpInfo | undefined): { stale: boolean; staleReason?: string } => {
  if (!b) return { stale: true, staleReason: 'the braindump is no longer in the catalog' }
  if ((b.updated?.commit ?? null) !== p.base.body) return { stale: true, staleReason: `the braindump's text changed after the proposal (${b.updated?.commit.slice(0, 7) ?? 'none'})` }
  const m = b.metadata?.updated?.commit ?? null
  if (m !== p.base.metadata && !(m === null && !b.metadata)) return { stale: true, staleReason: `its tags changed after the proposal (${m?.slice(0, 7) ?? 'none'})` }
  if (p.base.metadata !== null && !b.metadata) return { stale: true, staleReason: 'its tags were removed after the proposal' }
  return { stale: false }
}

export async function proposeTags(ctx: CatalogContext, o: { id: string; changes: { op?: string; tag?: string; reason?: string }[]; by: string; run?: string; note?: string; base?: string }) {
  needId(o.id)
  if (!o.by.trim()) throw new RequestError(400, 'a proposal needs its proposer (--author)')
  if (!Array.isArray(o.changes) || !o.changes.length) throw new RequestError(400, 'a proposal needs at least one change: {"op": "add"|"remove", "tag", "reason"}')
  if (o.changes.length > 32) throw new RequestError(400, 'at most 32 changes in one proposal')
  const changes: TagChange[] = o.changes.map((c, i) => {
    if (c.op !== 'add' && c.op !== 'remove') throw new RequestError(400, `change ${i + 1}: op is "add" or "remove"`)
    const n = normalizeTag(String(c.tag ?? ''))
    if ('problem' in n) throw new RequestError(400, `change ${i + 1}: ${n.problem}`)
    const reason = String(c.reason ?? '').trim()
    if (!reason) throw new RequestError(400, `change ${i + 1} (${n.tag}): give the reason, from the braindump's text`)
    return { op: c.op, tag: n.tag, reason: reason.slice(0, 2000) }
  })
  const snap = await catalogSnapshot(ctx, { maxAgeMs: 0 })
  const b = snap.braindumps.find(x => x.id === o.id)
  if (!b) throw new RequestError(404, `no braindump "${o.id}"`)
  if (o.base && b.updated && !b.updated.commit.startsWith(o.base) && o.base !== snap.head) throw new RequestError(409, `braindump "${o.id}" changed since ${o.base.slice(0, 7)} (now ${b.updated.commit.slice(0, 7)}); read it again before proposing`, { code: 'stale' })
  const p: TagProposal = { schema: 'ag.catalog-tag-proposal.v1', id: newId('tp'), braindump: o.id, changes, by: o.by.trim(), at: new Date().toISOString(),
    ...(o.run ? { run: o.run } : {}), ...(o.note?.trim() ? { note: o.note.trim().slice(0, 2000) } : {}),
    base: { body: b.updated?.commit ?? null, metadata: b.metadata?.updated?.commit ?? null, head: snap.head }, state: 'open' }
  await mkdir(proposalDir(ctx.area), { recursive: true })
  await atomicWrite(join(proposalDir(ctx.area), `${p.id}.json`), `${JSON.stringify(p, null, 1)}\n`)
  return { ok: true, message: `Proposed for ${o.id}: ${tagWords(changes.filter(c => c.op === 'add').map(c => c.tag), changes.filter(c => c.op === 'remove').map(c => c.tag))} (proposal ${p.id}). Nothing is changed until the owner accepts.`, proposal: p }
}

export async function tagProposals(ctx: CatalogContext, o: { id?: string; all?: boolean; snap?: CatalogSnapshot } = {}): Promise<TagProposalView[]> {
  const list = (await listProposals(ctx.area)).filter(p => (!o.id || p.braindump === o.id) && (o.all || p.state === 'open'))
  if (!list.length) return []
  const snap = o.snap ?? await catalogSnapshot(ctx)
  return list.map(p => ({ ...p, ...(p.state === 'open' ? staleness(p, snap.braindumps.find(b => b.id === p.braindump)) : { stale: false }) }))
}

// accept: the changes accepted, as "add:<tag>" / "remove:<tag>" (or the tag alone); the rest are declined.
export async function decideTagProposal(ctx: CatalogContext, o: { proposal: string; accept?: string[]; dismiss?: boolean; author: string }) {
  if (!o.author.trim()) throw new RequestError(400, 'deciding a proposal needs your name (--author)')
  return withLock(join(proposalDir(ctx.area), o.proposal), async () => {
    const p = await readProposal(ctx.area, o.proposal)
    if (p.state !== 'open') throw new RequestError(409, `proposal ${p.id} was already ${p.state} (by ${p.decided?.by ?? '?'})`)
    const write = (next: TagProposal) => atomicWrite(join(proposalDir(ctx.area), `${next.id}.json`), `${JSON.stringify(next, null, 1)}\n`)
    if (o.dismiss) {
      const next: TagProposal = { ...p, state: 'dismissed', decided: { by: o.author.trim(), at: new Date().toISOString(), accepted: [] } }
      await write(next)
      return { ok: true, message: `Dismissed proposal ${p.id}; the tags of ${p.braindump} are unchanged.`, proposal: next, commit: null as string | null }
    }
    const keys = new Set((o.accept ?? []).map(k => k.includes(':') ? k : `add:${k}`).map(k => k.toLowerCase()))
    const accepted = p.changes.filter(c => keys.has(`${c.op}:${c.tag}`.toLowerCase()))
    if (!accepted.length) throw new RequestError(400, `choose the changes to accept (${p.changes.map(c => `${c.op}:${c.tag}`).join(', ')}), or dismiss the proposal`)
    const s = await needSetting(ctx)
    const path = metadataPath(p.braindump)
    let after: string[] = []
    const r = await commitChanges(ctx, s, async dir => {
      const cur = await readTextOrNull(join(dir, path))
      let next = readBraindumpMetadata(cur).tags
      for (const c of accepted) next = c.op === 'add' ? next.some(t => sameTag(t, c.tag)) ? next : [...next, c.tag] : next.filter(t => !sameTag(t, c.tag))
      after = needTags(next)
      return [{ path, text: writeBraindumpMetadata(cur, { tags: after }) }]
    }, o.author, () => [`Tags of braindump ${p.braindump}: ${tagWords(accepted.filter(c => c.op === 'add').map(c => c.tag), accepted.filter(c => c.op === 'remove').map(c => c.tag))}`, '',
      `Proposed by ${p.by}${p.run ? ` (${p.run})` : ''}, proposal ${p.id}; accepted by ${o.author.trim()}${accepted.length < p.changes.length ? ` (${accepted.length} of ${p.changes.length} changes)` : ''}.`].join('\n'), async dir => {
      if (!await exists(join(dir, braindumpPath(p.braindump)))) throw new RequestError(409, `braindump "${p.braindump}" is no longer in the catalog: the proposal cannot be applied`, { code: 'stale' })
      const body = await lastChange(dir, braindumpPath(p.braindump))
      if ((body?.commit ?? null) !== p.base.body) throw new RequestError(409, `braindump "${p.braindump}" changed after this proposal (${body?.commit.slice(0, 7)}): it is not applied; read the braindump again, set the tags yourself or ask for a new proposal`, { code: 'stale' })
      await refuseIfMetadataChanged(dir, p.braindump, p.base.metadata ?? 'none').catch(e => { throw new RequestError(409, `the tags of "${p.braindump}" changed after this proposal: it is not applied (${(e as Error).message})`, { code: 'stale' }) })
    })
    const next: TagProposal = { ...p, state: 'applied', decided: { by: o.author.trim(), at: new Date().toISOString(), accepted, commit: r.commit } }
    await write(next)
    return { ok: true, message: `Accepted ${accepted.length} of ${p.changes.length} proposed change${p.changes.length === 1 ? '' : 's'} for ${p.braindump}: tags ${after.join(', ') || 'none'} (${r.commit.slice(0, 7)}).`, proposal: next, commit: r.commit as string | null }
  }, { what: `tag proposal ${o.proposal}` })
}

// ---- registering a draft (user_catalog p6 ex1, server/catalogDrafts.ts) ----------------
//
// A draft becomes a braindump through the same writer: braindump.md and its
// metadata.yaml in one commit, marked with the registration's operation id so
// that a retry after an unknown result finds what was committed.
export const REGISTRATION_TRAILER = 'Draft-Registration'
// attach_to_braindump p1: with the draft's files, written beside it as its attachments in the same commit.
export async function registerBraindump(ctx: CatalogContext, o: { id: string; text: string; tags: string[]; author: string; operation: string; draft: string; revision: number; files?: { name: string; bytes: Buffer }[] }) {
  const s = await needSetting(ctx)
  needId(o.id)
  ;(await import('./catalogCluster.ts')).refuseLocalBraindump(s)
  if (!o.text.trim()) throw new RequestError(400, 'a braindump needs its text')
  const text = o.text.endsWith('\n') ? o.text : `${o.text}\n`
  const tags = needTags(tagsAfterText(needTags(o.tags), null, text))
  const att = o.files?.length ? needAttachmentWrite({ list: o.files.map(f => f.name), add: o.files, expected: null }) : null
  const meta = tags.length || att ? writeBraindumpMetadata(null, { tags, ...(att ? { attachments: att.list } : {}) }) : null
  const r = await commitChanges(ctx, s, [{ path: braindumpPath(o.id), text }, ...(meta !== null ? [{ path: metadataPath(o.id), text: meta }] : []), ...(att ? attachmentChanges(o.id, att) : [])], o.author,
    [`Add braindump ${o.id}`, '', `Registered from a draft (revision ${o.revision}).${att ? ` Attachments: ${att.list.join(', ')}.` : ''}`, '', `${REGISTRATION_TRAILER}: ${o.operation}`].join('\n'), async dir => {
      if (await exists(join(dir, braindumpPath(o.id)))) throw new RequestError(409, `the path "${o.id}" is taken: braindump ${braindumpPath(o.id)} exists. Choose another path; the draft is kept`, { code: 'taken' })
      if (att) await checkAttachmentWrite(dir, o.id, att)
    })
  if (r.changed) await noteFollowUp(ctx.area, { review: o.id, by: o.author.trim() })
  return { commit: r.commit, changed: r.changed, path: braindumpPath(o.id), tags }
}
// The commit on the catalog's branch that carries this registration, with what it holds now.
// id: the braindump the registration wrote (an edit that changed only attachments leaves braindump.md out of the commit's files).
export async function findRegistration(ctx: CatalogContext, operation: string, known?: string): Promise<{ commit: string; id: string | null; text: string | null; tags: string[]; attachments: string[]; files: AttachmentRef[] } | null> {
  const s = await needSetting(ctx)
  return withLock(settingFile(ctx.area), async () => {
    await sync(ctx, s, 0)
    const dir = checkoutDir(ctx.area)
    const commit = (await git(dir, ['log', '-1', '--format=%H', '--fixed-strings', `--grep=${REGISTRATION_TRAILER}: ${operation}`, 'HEAD'])).stdout.trim()
    if (!commit) return null
    const files = (await git(dir, ['diff-tree', '--no-commit-id', '--name-only', '-r', commit])).stdout.split('\n').filter(Boolean)
    const path = files.find(f => f.startsWith(`${EPISODES_DIR}/`) && f.endsWith(`/${BRAINDUMP_FILE}`))
    const id = known ?? (path ? braindumpIdOf(path) : null)
    const text = id ? await showAt(dir, commit, braindumpPath(id)) : null
    const mt = id ? await showAt(dir, commit, metadataPath(id)) : null
    // attach_to_braindump p1: the attachments the commit holds, with their hashes, for the receipt's check.
    const at = id ? await attachmentsAt(dir, commit, id) : { list: [], files: [] }
    return { commit, id, text, tags: readBraindumpMetadata(mt).tags, attachments: at.list, files: at.files }
  }, { what: 'the catalog' })
}
// Archive folders that hold a braindump at this path: a new braindump there would take an old identity.
export async function archivedAt(ctx: CatalogContext, id: string): Promise<string[]> {
  needId(id)
  const snap = await catalogSnapshot(ctx)
  const dir = checkoutDir(ctx.area)
  const out: string[] = []
  for (const a of snap.archived) if (await exists(join(dir, a.path, id, BRAINDUMP_FILE))) out.push(`${a.path}/${id}`)
  return out
}

interface ArchivePlan { date: string; folder: string; tag: string; parent: string; moves: ArchiveMove[]; because: ArchiveBecause[]; bound: ArchiveBound[]; warnings: string[]; changes: CatalogChange[] }

const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const ARCHIVE_README = (date: string) => `# Braindumps archived on ${date}

These texts were braindumps of this catalog. They were archived: moved here, each with its review,
from \`${EPISODES_DIR}/<path>/\`. agdev reads braindumps only below \`${EPISODES_DIR}/\`, so nothing
here grounds a project, is reviewed, is listed in the index or is offered for citing. They are kept
to be read.

- A message or a run that cited one of them keeps the text it cited, at the commit it cited. Where
  the citation is shown it says that the braindump was removed.
- Do not write a new braindump at one of these paths unless it is meant to be the same braindump:
  what cited the old one is then listed as having cited the new one.
- Each list below says which projects named the braindump in \`because\` when it was archived. It
  was taken out of those \`because\` lists in the same commit, and no other ground was written in
  its place.
- A braindump that was bound to a project (\`bound\` of a plan entry) or to every project of a
  plan (\`bound\` of the plan) was unbound in the same commit; the list says to which and with
  which note. Their agents are no longer given it.
`

async function planArchive(ctx: CatalogContext, s: CatalogSetting, dir: string, o: { id?: string; all?: boolean; author: string; note?: string }): Promise<ArchivePlan> {
  const g = needGitea(ctx)
  const all = await braindumpIds(dir)
  if (o.id && !all.includes(o.id)) throw new RequestError(404, `no braindump "${o.id}" (${braindumpPath(o.id)}); agdev core catalog braindump list`)
  const ids = o.id ? [o.id] : all
  if (!ids.length) throw new RequestError(409, `the catalog has no braindump below ${EPISODES_DIR}/: nothing to archive`)
  const date = localDate(), folder = `${ARCHIVE_DIR}/${date}`
  const parent = (await gitOk(dir, ['rev-parse', 'HEAD'])).trim()
  // The tag marks the commit before this archive; a later archive of the same day gets a numbered one.
  const lr = await git(dir, ['ls-remote', '--tags', '--', g.cloneUrl(s.repository.owner, s.repository.name), `refs/tags/archive/${date}*`], { env: await wrap(() => g.gitEnv()), timeoutMs: 60_000 })
  if (lr.code !== 0) throw new RequestError(502, `reading the catalog's tags failed: ${lr.stderr.trim()}`)
  const tags = new Set(lr.stdout.split('\n').map(l => l.split('\t')[1]?.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, '')).filter(Boolean))
  let tag = `archive/${date}`
  for (let n = 2; tags.has(tag); n++) tag = `archive/${date}.${n}`

  const gone = new Set(ids.map(braindumpPath))
  const changes: CatalogChange[] = [], because: ArchiveBecause[] = [], bound: ArchiveBound[] = [], warnings: string[] = []
  const named = new Map<string, { where: string; projects: string[] }[]>()
  const boundBy = new Map<string, { where: string; project: string; note: string }[]>()
  const rewrite = async (file: string, key: 'entries' | 'projects', where: string) => {
    const text = await readTextOrNull(join(dir, file))
    if (text === null) return
    const r = dropBecause(text, key, gone)
    if (!r) { if ([...gone].some(p => text.includes(p))) warnings.push(`${file} cannot be read as YAML and names an archived braindump: its because lists were not changed`); return }
    if (!r.changed.length && !r.bound.length) return
    changes.push({ path: file, text: r.text })
    for (const c of r.bound) {
      bound.push({ file, entry: c.entry, braindump: c.braindump, note: c.note })
      boundBy.set(c.braindump, [...(boundBy.get(c.braindump) ?? []), { where, project: c.entry, note: c.note }])
    }
    for (const c of r.changed) {
      because.push({ file, ...c })
      for (const p of c.before.filter(b => gone.has(b))) {
        const list = named.get(p) ?? []
        const at = list.find(x => x.where === where) ?? (list.push({ where, projects: [] }), list.at(-1)!)
        at.projects.push(c.entry)
        named.set(p, list)
      }
    }
  }
  for (const f of (await readdir(join(dir, SUMMONPLAN_DIR)).catch(() => [] as string[])).filter(f => f.endsWith('.yaml')).sort()) await rewrite(`${SUMMONPLAN_DIR}/${f}`, 'entries', `plan \`${f.slice(0, -5)}\``)
  await rewrite(PROJECTS_PATH, 'projects', `\`${PROJECTS_PATH}\``)

  // A path already in the day's folder gets a numbered folder, never an overwrite.
  const taken = new Set<string>()
  const moves: ArchiveMove[] = []
  const lines: string[] = []
  for (const id of ids) {
    let to = id
    // attach_to_braindump p1: its registered attachments go with it; a destination holding any of its files is not used.
    const here = await attachmentsHere(dir, id)
    const files = here.files.filter(f => f.sha256).map(f => f.name)
    const occupied = async (t: string) => { for (const f of [BRAINDUMP_FILE, REVIEW_FILE, METADATA_FILE, ...files]) if (await lstat(join(dir, folder, t, f)).catch(() => null)) return true; return false }
    for (let n = 2; taken.has(to) || await occupied(to); n++) to = `${id}.${n}`
    taken.add(to)
    const text = (await readTextOrNull(join(dir, braindumpPath(id)))) ?? ''
    const review = await readTextOrNull(join(dir, reviewPath(id)))
    const updated = await lastChange(dir, braindumpPath(id))
    const reviewed = review === null ? null : await lastChange(dir, reviewPath(id))
    changes.push({ path: braindumpPath(id), text: null }, { path: `${folder}/${to}/${BRAINDUMP_FILE}`, text })
    if (review !== null) changes.push({ path: reviewPath(id), text: null }, { path: `${folder}/${to}/${REVIEW_FILE}`, text: review })
    // Its tags go with it (user_catalog p6 ex1): metadata.yaml is agdev's, not an unrelated file of the folder.
    const meta = await readTextOrNull(join(dir, metadataPath(id)))
    if (meta !== null) changes.push({ path: metadataPath(id), text: null }, { path: `${folder}/${to}/${METADATA_FILE}`, text: meta })
    for (const f of files) changes.push({ path: attachmentPath(id, f), text: null }, { path: `${folder}/${to}/${f}`, text: await readFile(join(dir, attachmentPath(id, f))) })
    for (const f of here.files.filter(x => !x.sha256)) warnings.push(`${id}: the attachment ${f.name} is listed but not there; the list moves without it`)
    const tags = readBraindumpMetadata(meta).tags
    const m: ArchiveMove = { id, title: braindumpTitle(id, text), from: `${EPISODES_DIR}/${id}`, to: `${folder}/${to}`, review: review !== null, metadata: meta !== null, attachments: files, updated, named: named.get(braindumpPath(id)) ?? [], bound: boundBy.get(braindumpPath(id)) ?? [] }
    moves.push(m)
    const say = (c: Change | null) => c ? `\`${c.commit.slice(0, 12)}\` (${c.author}, ${c.at.slice(0, 10)})` : 'not committed'
    lines.push(`- [\`${id}\`](${to}/${BRAINDUMP_FILE})${m.title === id ? '' : `: ${m.title}`}`,
      `  - last change: ${say(updated)}`,
      `  - review: ${review === null ? 'none' : `[${REVIEW_FILE}](${to}/${REVIEW_FILE}), ${say(reviewed)}`}`,
      ...(tags.length ? [`  - tags: ${tags.join(', ')}`] : []),
      ...(files.length ? [`  - attachments: ${files.map(f => `[${f.replace(/[\\[\]]/g, c => `\\${c}`)}](${to}/${encodeURIComponent(f).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)})`).join(', ')}`] : []),
      ...(m.named.length ? m.named.map(n => `  - ${n.where}: ${n.projects.join(', ')}`) : ['  - named by no project']),
      ...m.bound.map(n => `  - was bound in ${n.where} to ${whomBound(n.project)}${n.note.trim() ? `, with the note: ${n.note.trim().replace(/\s+/g, ' ')}` : ', without a note'}`))
  }
  const pub = await readTextOrNull(join(dir, PUBLICATION_CONTRACT))
  if (pub !== null) for (const id of ids) if (new RegExp(`${EPISODES_DIR}/${id.replace(/[.]/g, '\\.')}(["'/]|$)`, 'm').test(pub)) warnings.push(`${PUBLICATION_CONTRACT} still names ${EPISODES_DIR}/${id}: take it out of the file list before the next publication`)

  const readme = `${folder}/README.md`
  const before = await readTextOrNull(join(dir, readme))
  const section = [`## ${new Date().toISOString().slice(0, 16)}Z, by ${o.author.trim() || '(dry run)'}`, '',
    `${moves.length} braindump${moves.length === 1 ? '' : 's'}. The catalog before this commit: tag \`${tag}\` (\`${parent.slice(0, 12)}\`).`, '',
    ...(o.note?.trim() ? [o.note.trim(), ''] : []), ...lines, ''].join('\n')
  changes.push({ path: readme, text: `${(before ?? ARCHIVE_README(date)).trimEnd()}\n\n${section}` })
  return { date, folder, tag, parent, moves, because, bound, warnings, changes }
}

export async function archiveBraindumps(ctx: CatalogContext, o: { id?: string; all?: boolean; author: string; note?: string; dryRun?: boolean }): Promise<ArchiveResult> {
  const s = await needSetting(ctx)
  if (!!o.id === !!o.all) throw new RequestError(400, 'name one braindump to archive (<path>), or all of them (--all)')
  if (o.id) needId(o.id)
  const g = needGitea(ctx)
  const dir = checkoutDir(ctx.area)
  let plan: ArchivePlan | undefined
  const result = (p: ArchivePlan, done: { commit: string } | null, problems: string[] = []) => {
    const lines = [
      ...p.moves.map(m => `move    ${m.from}/ → ${m.to}/  (${[BRAINDUMP_FILE, ...(m.review ? [REVIEW_FILE] : []), ...(m.metadata ? [METADATA_FILE] : []), ...(m.attachments ?? [])].join(', ')})`),
      ...p.because.map(b => `because ${b.file}: ${b.entry}: [${b.before.map(x => braindumpIdOf(x)).join(', ')}] → [${b.after.map(x => braindumpIdOf(x)).join(', ')}]`),
      ...p.bound.map(b => `unbind  ${b.file}: ${whomBound(b.entry)}: ${braindumpIdOf(b.braindump)}${b.note.trim() ? ` (“${b.note.trim().replace(/\s+/g, ' ')}”)` : ''}`),
      `write   ${p.folder}/README.md`,
      `tag     ${p.tag} → ${p.parent.slice(0, 12)} (the catalog before)`,
      ...[...p.warnings, ...problems].map(w => `warning ${w}`),
    ]
    const counts = `${p.moves.length} braindump${p.moves.length === 1 ? '' : 's'}, ${p.moves.filter(m => m.review).length} review${p.moves.filter(m => m.review).length === 1 ? '' : 's'}, ${p.because.length} because list${p.because.length === 1 ? '' : 's'}${p.bound.length ? `, ${p.bound.length} binding${p.bound.length === 1 ? '' : 's'}` : ''}`
    return { ok: true, dryRun: !done, message: done ? `Archived ${counts} to ${p.folder}/ (${done.commit.slice(0, 7)}); tag ${p.tag} is the catalog before.` : `Would archive ${counts} to ${p.folder}/ in one commit:`,
      date: p.date, folder: p.folder, tag: p.tag, parent: p.parent, commit: done?.commit ?? null, moves: p.moves, because: p.because, bound: p.bound, warnings: [...p.warnings, ...problems], lines }
  }
  if (o.dryRun) {
    const p = await withLock(settingFile(ctx.area), async () => { await sync(ctx, s, 0); return planArchive(ctx, s, dir, o) }, { what: 'the catalog' })
    return result(p, null)
  }
  const r = await commitChanges(ctx, s, async d => { plan = await planArchive(ctx, s, d, o); return plan.changes }, o.author,
    () => [`Archive ${o.all ? `every braindump (${plan!.moves.length})` : `braindump ${o.id}`} to ${plan!.folder}/`, '',
      `Moved with ${o.all ? 'their reviews' : 'its review'}; taken out of ${plan!.because.length} because list${plan!.because.length === 1 ? '' : 's'}${plan!.bound.length ? `; unbound from ${plan!.bound.map(b => whomBound(b.entry)).join(', ')}` : ''}. The catalog before: tag ${plan!.tag}.`,
      ...(o.note?.trim() ? ['', o.note.trim()] : [])].join('\n'))
  const p = plan!
  for (const mv of p.moves) await noteFollowUp(ctx.area, { drop: mv.id, index: true, by: o.author.trim() })
  for (const mv of p.moves) await (await import('./guidance.ts')).guidanceWithdrawn(ctx.area, mv.id, o.author.trim(), `archive to ${p.folder}/`)
  for (const mv of p.moves) await (await import('./nodeProposals.ts')).nodesWithdrawn(ctx.area, mv.id, o.author.trim(), `archive to ${p.folder}/`)
  for (const mv of p.moves) await (await import('./workflowProposals.ts')).workflowsWithdrawn(ctx.area, mv.id, o.author.trim(), `archive to ${p.folder}/`)
  // The tag on the commit before: on Gitea, and on the mirrors (the commit itself went there with the push).
  const problems: string[] = []
  await withLock(settingFile(ctx.area), async () => {
    const url = g.cloneUrl(s.repository.owner, s.repository.name)
    const t = await git(dir, ['push', '-q', '--', url, `${p.parent}:refs/tags/${p.tag}`], { env: await wrap(() => g.gitEnv()), timeoutMs: 60_000 })
    if (t.code !== 0) problems.push(`the tag ${p.tag} was not set on Gitea: ${t.stderr.trim()} (the commit before is ${p.parent})`)
    try {
      const { config, inCatalog } = challengesHere(ctx, s)
      if (config && inCatalog) for (const m of config.mirrors) {
        const x = await git(dir, ['push', '-q', '--', m, `${p.parent}:refs/tags/${p.tag}`], { env: { GIT_TERMINAL_PROMPT: '0', ...(config.sshCommand ? { GIT_SSH_COMMAND: config.sshCommand } : {}) }, timeoutMs: 60_000 })
        if (x.code !== 0) problems.push(`the tag ${p.tag} was not set on the mirror ${m}: ${x.stderr.trim()}`)
      }
    } catch (e) { problems.push(`mirrors: ${(e as Error).message}`) }
  }, { what: 'the catalog' })
  return result(p, { commit: r.commit }, problems)
}
const braindumpIdOf = (path: string) => path.startsWith(`${EPISODES_DIR}/`) && path.endsWith(`/${BRAINDUMP_FILE}`) ? path.slice(EPISODES_DIR.length + 1, -BRAINDUMP_FILE.length - 1) : path

// A preference (user_catalog p3): how the owner wants work done, in
// preferences/<name>.md. Free Markdown, one file per subject; the Git author
// is the writer. Who may write is said in the guides, as for braindumps: an
// agent writes only what the owner said or confirmed.
const needPreferenceName = (name: string) => {
  if (!isPreferenceName(name)) throw new RequestError(400, `"${name}" is not a preference name: lower-case letters, digits, "-", "_" and "." (${SEGMENT_PATTERN.source}), without .md`)
}
export async function preferences(ctx: CatalogContext, o: { maxAgeMs?: number } = {}) {
  const snap = await catalogSnapshot(ctx, o)
  return { head: snap.head, repository: `${snap.setting.repository.owner}/${snap.setting.repository.name}`, preferences: snap.preferences }
}
export async function preference(ctx: CatalogContext, name: string) {
  needPreferenceName(name)
  const snap = await catalogSnapshot(ctx)
  const p = snap.preferences.find(x => x.name === name)
  if (!p) throw new RequestError(404, `no preference "${name}" in the catalog (${preferencePath(name)})`)
  return { ...p, head: snap.head, web: `${snap.web}/src/branch/${snap.setting.branch}/${p.path}`, history: await historyOf(checkoutDir(ctx.area), p.path) }
}
export async function changePreference(ctx: CatalogContext, o: { op: 'put' | 'remove'; name: string; text?: string; author: string; base?: string; message?: string }) {
  const s = await needSetting(ctx)
  needPreferenceName(o.name)
  const path = preferencePath(o.name)
  if (o.op === 'put' && (typeof o.text !== 'string' || !o.text.trim())) throw new RequestError(400, 'a preference needs its text')
  const text = o.op === 'remove' ? null : o.text!.endsWith('\n') ? o.text! : `${o.text}\n`
  const r = await commitChanges(ctx, s, [{ path, text }], o.author, o.message?.trim() || `${o.op === 'put' ? 'Write' : 'Remove'} preference ${o.name}`, async dir => {
    if (o.op === 'remove' && !await exists(join(dir, path))) throw new RequestError(404, `no preference "${o.name}"`)
    await refuseIfChangedSince(dir, path, o.base, `preference "${o.name}"`)
  })
  return { ok: true, message: r.changed ? `${o.op === 'put' ? 'Wrote' : 'Removed'} preference ${o.name} (${r.commit.slice(0, 7)}).` : `Preference ${o.name} is unchanged.`, commit: r.commit, changed: r.changed, path }
}

// A review: free text about a braindump (how far it became real, where, what
// did not), in review.md beside it. No score, no state, no required structure.
// The Git author is the writer; an agent signs by being the author.
export async function review(ctx: CatalogContext, id: string) {
  const b = await braindump(ctx, id)
  return { id: b.id, title: b.title, braindump: { path: b.path, updated: b.updated }, review: b.review, changedAfterReview: b.changedAfterReview, head: b.head,
    history: b.review ? await historyOf(checkoutDir(ctx.area), b.review.path) : [] }
}
export async function putReview(ctx: CatalogContext, o: { id: string; text: string; author: string; base?: string; message?: string }) {
  const s = await needSetting(ctx)
  needId(o.id)
  if (typeof o.text !== 'string' || !o.text.trim()) throw new RequestError(400, 'a review needs its text')
  const path = reviewPath(o.id)
  const r = await commitChanges(ctx, s, [{ path, text: o.text.endsWith('\n') ? o.text : `${o.text}\n` }], o.author, o.message?.trim() || `Review braindump ${o.id}`, async dir => {
    if (!await exists(join(dir, braindumpPath(o.id)))) throw new RequestError(404, `no braindump "${o.id}" to review`)
    await refuseIfChangedSince(dir, path, o.base, `the review of "${o.id}"`)
  })
  return { ok: true, message: r.changed ? `Wrote the review of ${o.id} (${r.commit.slice(0, 7)}).` : `The review of ${o.id} is unchanged.`, commit: r.commit, changed: r.changed, path }
}

// ---- binding a braindump to a project (bind_braindump_to_projects p1) -----------------
//
// The owner sets a braindump on a project of this installation, with a note in the owner's
// words: a `bound` item of the project's entry in the installation's plan (docs/mycatalog.md).
// The braindump and the note are then given to every run and authoring session of the project
// (server/context.ts boundSources). One commit in the author's name; binding again replaces the
// note. The braindump is named by its path below braindumps/episodes/, or cluster:<path> for
// one of the cluster's catalog. base: the catalog head the change was made against (refused
// when the plan changed after it).
const boundRef = (arg: string) => {
  const cluster = arg.startsWith(CLUSTER_PREFIX)
  const id = braindumpIdOf((cluster ? arg.slice(CLUSTER_PREFIX.length) : arg).replace(/^\/+|\/+$/g, ''))
  needId(id)
  return { cluster, id, label: `${cluster ? CLUSTER_PREFIX : ''}${id}`, path: `${cluster ? CLUSTER_PREFIX : ''}${braindumpPath(id)}` }
}
// p2: project null is the plan-wide binding (agdev core catalog bind --all): `bound` of the plan itself,
// given to every project of the plan that has no binding of its own for the braindump. A bind or
// unbind that changed something asks for the braindump's review (the follow-up), which reads
// where it is bound.
async function changeBinding(ctx: CatalogContext, o: { op: 'bind' | 'unbind'; project: string | null; braindump: string; note?: string; author: string; base?: string }) {
  const all = o.project === null
  const whom = all ? 'every project of the plan' : o.project!
  const s = await needSetting(ctx)
  const ref = boundRef(o.braindump)
  const note = (o.note ?? '').trim()
  if (note.length > MAX_BOUND_NOTE) throw new RequestError(400, `the note is ${note.length} characters; at most ${MAX_BOUND_NOTE}. What is longer belongs in a braindump`)
  if (!s.plan) throw new RequestError(409, `${CATALOG_SETTING} names no plan for this installation (agdev core catalog plan use <name>): a binding is written in the installation's plan`)
  const file = summonplanPath(s.plan)
  let was: string | null = null
  const r = await commitChanges(ctx, s, async dir => {
    const t = await readTextOrNull(join(dir, file))
    if (t === null) throw new RequestError(404, `this installation's plan ${file} does not exist yet`)
    const x = o.op === 'bind' ? bindInPlan(t, o.project, ref.path, note) : unbindInPlan(t, o.project, ref.path)
    if (!x) {
      const p = parseSummonplan(t)
      throw p.ok && !all ? new RequestError(404, `plan ${s.plan} has no entry for project "${o.project}" (it lists ${p.model.entries.map(e => e.project).join(', ') || 'none'}): a braindump is bound to a project of the plan`)
        : new RequestError(409, `${file} cannot be read${p.ok ? '' : `: ${p.problem.message}`}`)
    }
    was = x.was
    if (o.op === 'unbind' && was === null) throw new RequestError(404, `braindump ${ref.label} is not bound to ${whom} in plan ${s.plan}${all ? ' (a project\'s own binding: agdev core catalog unbind <project> ' + ref.label + ')' : ''}`)
    return x.changed ? [{ path: file, text: x.text }] : []
  }, o.author, () => [o.op === 'unbind' ? `Unbind braindump ${ref.label} from ${whom}` : was === null ? `Bind braindump ${ref.label} to ${whom}` : `Change the note of braindump ${ref.label} bound to ${whom}`,
    ...(o.op === 'bind' && note ? ['', `The note: ${note}`] : []), ...(o.op === 'unbind' && was ? ['', `Its note was: ${was}`] : [])].join('\n'), async dir => {
    if (o.op === 'bind') {
      if (ref.cluster) {
        const paths = (await planRefs(ctx, s, dir, { strict: true, maxAgeMs: 0 })).cluster
        if (paths === null) throw new RequestError(409, `${ref.label} names the cluster's catalog, and this installation reads none (agdev core catalog cluster use <url>)`)
        if (paths && !paths.includes(braindumpPath(ref.id))) throw new RequestError(404, `no braindump "${ref.id}" in the cluster's catalog (agdev core catalog cluster braindumps)`)
      } else if (!await exists(join(dir, braindumpPath(ref.id)))) throw new RequestError(404, `no braindump "${ref.id}" in the catalog (${braindumpPath(ref.id)}); agdev core catalog braindump list`)
    }
    await refuseIfChangedSince(dir, file, o.base, `plan ${s.plan}`)
  })
  // The next attempt of the project has the binding: no reader keeps the snapshot from before.
  snapshotMemo.clear()
  // p2: the summoner reads the braindump again, knowing where it is bound (local braindumps only).
  if (r.changed && !ref.cluster) await noteFollowUp(ctx.area, { review: ref.id, by: o.author.trim() })
  const own = all && r.changed ? await (async () => { try { const p = parseSummonplan((await readTextOrNull(join(checkoutDir(ctx.area), file))) ?? ''); return p.ok ? p.model.entries.filter(e => e.bound?.some(x => x.braindump === ref.path)).map(e => e.project) : [] } catch { return [] } })() : []
  const keep = own.length ? ` ${own.join(', ')} ${own.length === 1 ? 'keeps its' : 'keep their'} own binding.` : ''
  const message = o.op === 'unbind' ? `Unbound ${ref.label} from ${whom} (${r.commit.slice(0, 7)}): ${all ? `the projects without a binding of their own are no longer given it.${keep}` : 'its agents are no longer given it by this binding.'}`
    : !r.changed ? `${ref.label} is already bound to ${whom} with this note.`
      : `${was === null ? `Bound ${ref.label} to ${whom}` : `Changed the note of ${ref.label} on ${whom}`} (${r.commit.slice(0, 7)})${note ? `: “${note}”` : ', without a note'}. Every run and authoring session of ${all ? 'each project of the plan' : o.project} is given the braindump whole${note ? ' with the note' : ''} from its next attempt (other installations within five minutes).${keep}`
  return { ok: true, message, commit: r.commit, changed: r.changed, plan: s.plan, project: o.project, all, braindump: ref.path, id: ref.label, note: o.op === 'bind' ? note : null, was }
}
export const bindBraindump = (ctx: CatalogContext, o: { project: string | null; braindump: string; note?: string; author: string; base?: string }) => changeBinding(ctx, { ...o, op: 'bind' })
export const unbindBraindump = (ctx: CatalogContext, o: { project: string | null; braindump: string; author: string; base?: string }) => changeBinding(ctx, { ...o, op: 'unbind' })

// Writes a summonplan whole, after checking it against the repository it is
// written to. Errors refuse; warnings are reported.
export async function putPlan(ctx: CatalogContext, o: { text: string; author: string; message?: string }) {
  const s = await needSetting(ctx)
  const parsed = parseSummonplan(o.text)
  if (!parsed.ok) throw new RequestError(400, `the summonplan cannot be read: ${parsed.problem.message}`)
  const name = parsed.model.name
  if (!PLAN_NAME_PATTERN.test(name)) throw new RequestError(400, `summonplan name "${name}" must match ${PLAN_NAME_PATTERN.source}`)
  let issues: Issue[] = []
  const r = await commitChanges(ctx, s, [{ path: summonplanPath(name), text: o.text.endsWith('\n') ? o.text : `${o.text}\n` }], o.author, o.message?.trim() || `Write summonplan ${name}`, async dir => {
    issues = validateSummonplan(parsed.model, await planRefs(ctx, s, dir, { strict: true, maxAgeMs: 0 }), name)
    const errors = issues.filter(i => i.severity === 'error')
    if (errors.length) throw new RequestError(400, `summonplan ${name} has errors; nothing was written:\n${errors.map(i => `  ${i.code}: ${i.message}`).join('\n')}`)
  })
  return { ok: true, message: r.changed ? `Wrote summonplan ${name} (${r.commit.slice(0, 7)}).` : `Summonplan ${name} is unchanged.`, commit: r.commit, changed: r.changed, issues }
}

// The index (challenges.md): what is not yet real, braindumps and challenges
// alike, with a line or two each. An agent writes it whole (the summoner's
// workflow `index`); nothing here reads meaning from it.
export async function index(ctx: CatalogContext, o: { maxAgeMs?: number } = {}) {
  const snap = await catalogSnapshot(ctx, o)
  return { ...snap.index, head: snap.head, history: snap.index.text === null ? [] : await historyOf(checkoutDir(ctx.area), INDEX_PATH) }
}
export async function putIndex(ctx: CatalogContext, o: { text: string; author: string; base?: string; message?: string }) {
  const s = await needSetting(ctx)
  if (typeof o.text !== 'string' || !o.text.trim()) throw new RequestError(400, 'the index needs its text')
  const r = await commitChanges(ctx, s, [{ path: INDEX_PATH, text: o.text.endsWith('\n') ? o.text : `${o.text}\n` }], o.author, o.message?.trim() || 'Write the index of what is not yet real', dir => refuseIfChangedSince(dir, INDEX_PATH, o.base, 'the index'))
  return { ok: true, message: r.changed ? `Wrote the index ${INDEX_PATH} (${r.commit.slice(0, 7)}).` : 'The index is unchanged.', commit: r.commit, changed: r.changed, path: INDEX_PATH }
}

// Catalog upkeep is the summoner's (the one project every installation has):
// its workflows `review` and `index` write through agdev core catalog as their own
// author. What a request for one of them says; the caller queues it.
export const UPKEEP = { project: 'summoner', review: 'review', index: 'index' } as const
export async function upkeepRequest(ctx: CatalogContext, o: { kind: 'review' | 'index'; id?: string; followUp?: string }) {
  const snap = await catalogSnapshot(ctx, { maxAgeMs: 0 })
  if (o.kind === 'review' && o.id) { needId(o.id); if (!snap.braindumps.some(b => b.id === o.id)) throw new RequestError(404, `no braindump "${o.id}" to review`) }
  const reg = await loadRegistry(ctx.registryFile)
  const ws = reg.workspaces.find(w => w.id === UPKEEP.project || w.project === UPKEEP.project)
  if (!ws) throw new RequestError(409, `no ${UPKEEP.project} here to ${o.kind === 'review' ? 'write reviews' : 'write the index'}: run agdevctl bootstrap-projects first (it brings the summoner by the core's reference)`)
  const repo = `${snap.setting.repository.owner}/${snap.setting.repository.name}`
  const due = snap.braindumps.filter(b => !b.review || b.changedAfterReview).map(b => b.id)
  const gm = await import('./guidance.ts')
  const guidanceDue: string[] = []
  if (o.kind === 'review' && !o.id) for (const b of snap.braindumps) if (!due.includes(b.id) && !await gm.guidanceRead(ctx.area, b.id, b.updated?.commit ?? null)) guidanceDue.push(b.id)
  const by = o.followUp ? `(Asked by the catalog's follow-up after ${o.followUp} put in or changed a braindump.)` : ''
  const text = (o.kind === 'index'
    ? `# Rewrite the catalog's index\n\nRewrite ${INDEX_PATH} of the catalog ${repo} (head ${snap.head}): everything that is not yet real, braindumps and challenges, each with its kind, a link and one or two lines on what is missing.\n\n(Requested with agdev core catalog index request.)\n`
    : o.id
      ? `# Review braindump ${o.id}\n\nWrite or refresh the review of the braindump \`${o.id}\` (${braindumpPath(o.id)}) of the catalog ${repo} (head ${snap.head}), and read whether it is operating guidance (agdev core catalog guidance show ${o.id}) and what it says about the owner's workflow node templates (agdev core catalog nodes show ${o.id}).\n\n${(b => b.given.length ? `The owner bound this braindump (agdev core catalog braindump show ${o.id}):\n\n${bindingLines(b).map(l => `- ${l}`).join('\n')}\n\nThe agents of ${b.all ? `every project of the plan (${b.given.length})` : b.given.join(', ')} are already given it whole by ${b.given.length === 1 && !b.all ? 'this binding' : 'these bindings'}, to follow: do not name them as recipients of operating guidance and do not ask the owner about them. In the review, say where it is bound and, from those projects' recent runs where there are any, whether work followed it.\n\n` : '')(bindingsIn(snap, o.id))}(Requested with agdev core catalog review request ${o.id}.)\n`
      : `# Review the braindumps that need it\n\nWrite or refresh the review of every braindump of the catalog ${repo} (head ${snap.head}) that has no review or changed after its review, and read whether each is operating guidance and what it says about the workflow node templates.${due.length ? ` At this head: ${due.join(', ')}.` : ' At this head there is none.'}${guidanceDue.length ? ` Guidance to read again (not read at the present revision, or the owner answered a question): ${guidanceDue.join(', ')}.` : ''}\n\n(Requested with agdev core catalog review request.)\n`).replace(/\(Requested with [^)]*\)/, m => by || m)
  return { ok: true, kind: o.kind, ...(o.id ? { id: o.id } : {}), head: snap.head, workspace: ws.id, workflow: UPKEEP[o.kind], text, receipt: `catalog-${o.kind}-${(o.id ?? 'all').replace(/[^A-Za-z0-9._-]+/g, '.')}-${snap.head.slice(0, 12)}` }
}

// The published part: the public paths publication/github.toml selects,
// grouped, and the last public commit the publication journal records. A
// path not selected is internal.
export async function publicationStatus(ctx: CatalogContext, o: { maxAgeMs?: number } = {}) {
  const snap = await catalogSnapshot(ctx, o)
  const dir = checkoutDir(ctx.area)
  const p = await withLock(settingFile(ctx.area), () => readPublished(dir), { what: 'the catalog' })
  const entries = [...p.paths.entries()].map(([from, to]) => ({ from, public: to })).sort((a, b) => a.from.localeCompare(b.from))
  const braindumps = snap.braindumps.filter(b => b.published).map(b => ({ id: b.id, public: p.paths.get(b.path)! }))
  const reviews = snap.braindumps.filter(b => b.review?.published).map(b => ({ id: b.id, public: p.paths.get(b.review!.path)! }))
  const byChallenge = new Map<string, number>()
  for (const e of entries) { const m = new RegExp(`^${CHALLENGES_DIR}/([^/]+)/`).exec(e.from); if (m) byChallenge.set(m[1], (byChallenge.get(m[1]) ?? 0) + 1) }
  const grouped = new Set([...snap.braindumps.flatMap(b => [b.path, b.review?.path ?? '']), ...entries.filter(e => e.from.startsWith(`${CHALLENGES_DIR}/`)).map(e => e.from)])
  const ws = snap.setting.publicationWorkspace ?? null
  let last: { publicCommit: string; sourceRev: string; at: string } | null = null, journalNote = ws ? '' : `no publication workspace is recorded (agdev core catalog publication use <folder>): the last public commit is not known here`
  if (ws) try {
    const j = JSON.parse((await readTextOrNull(join(ws, '.agdev', 'publication', 'github.json'))) ?? 'null') as { repositories?: Record<string, { publications?: { status?: string; public_commit?: string; source_rev?: string; published_at?: string }[] }> } | null
    const pubs = Object.values(j?.repositories ?? {}).flatMap(r => r.publications ?? []).filter(x => x.status === 'published' && x.public_commit)
    const l = pubs.sort((a, b) => (a.published_at ?? '').localeCompare(b.published_at ?? '')).at(-1)
    if (l) last = { publicCommit: l.public_commit!, sourceRev: l.source_rev ?? '', at: l.published_at ?? '' }
    else journalNote = `the journal in ${ws} records no publication`
  } catch (e) { journalNote = `the journal in ${ws} cannot be read: ${(e as Error).message}` }
  // user_catalog p7: what the adopted rules say about this selection.
  const check = await (await import('./catalogRules.ts')).publicationCheck(ctx)
  return { contract: p.contract, destination: p.destination, head: snap.head, braindumps, reviews, check,
    challenges: [...byChallenge.entries()].map(([id, files]) => ({ id, files })), rest: entries.filter(e => !grouped.has(e.from)),
    internal: { braindumps: snap.braindumps.filter(b => !b.published).map(b => b.id) },
    workspace: ws, last, note: journalNote }
}
// Records where drafts are kept (server/catalogDrafts.ts useDraftRoot checks the place first).
export async function setDraftsSetting(ctx: CatalogContext, drafts: string | null) {
  const s = await needSetting(ctx)
  const { drafts: _old, ...rest } = s
  const next: CatalogSetting = drafts ? { ...rest, drafts } : rest
  await atomicWrite(settingFile(ctx.area), `${JSON.stringify(next, null, 2)}\n`)
  return next
}
export async function setPublicationWorkspace(ctx: CatalogContext, folder: string) {
  const s = await needSetting(ctx)
  const ws = resolve(folder)
  if (!await exists(join(ws, '.agdev', 'publication'))) throw new RequestError(400, `${ws} has no .agdev/publication/: it is not a folder agdev-external-publish has worked in`)
  const next = { ...s, publicationWorkspace: ws }
  await atomicWrite(settingFile(ctx.area), `${JSON.stringify(next, null, 2)}\n`)
  return { ok: true, message: `The catalog is published from ${ws}.`, setting: next }
}

// ---- creation and attachment ---------------------------------------------------

// What a new user sees first: what a catalog is, the recommended layout, and
// that the layout is advice (agdev_philosophy p3, user_catalog p1).
const README = (owner: string) => `# ${CATALOG_REPOSITORY}

${owner}'s catalog for agdev.

A catalog is the record of what drives one's development: the motives, wishes, thoughts, problems
and ideas (braindumps), and where the results of that development are found. It also holds what
lowers the cost for others to use those results or learn from them, and an assessment of how far
each braindump has become real (reviews).

## Recommended layout

- \`braindumps/episodes/<path>/braindump.md\`: free text: what is wanted and why. Written by the person, or by an agent the person asked, who signs as the Git author.
- \`braindumps/episodes/<path>/review.md\` (optional): free text about that braindump: what became real, where, what did not.
- \`braindumps/archive/<date>/<path>/\`: braindumps you archived (\`agdev core catalog braindump archive\`), with their reviews. Kept to be read; agdev does not read them as braindumps.
- \`challenges/<id>/\`: a problem found during work, with its trials and evidence. Written through agdev (\`agdev core challenge\`), by people and agents.
- \`challenges.md\`: the index of what is not yet real: braindumps that were not carried out and challenges that are not resolved, one or two lines each. An agent writes it (\`agdev core catalog index request\`).
- \`preferences/<name>.md\`: free text: how ${owner} wants work done (the language of documents, how results are handed over, …), one file per subject. agdev gives every file here to every run. Not what is wanted (a braindump) and not facts about machines.
- \`workflows/<id>.yaml\`, \`workflows/fragments/<id>.yaml\` (ag.shared-workflow.v1): workflows that belong to no project (every project's, or those that name them) and parts of a graph put into runs; their nodes are the node templates of \`node-catalog.json\`. agdev's \`core/docs/shared-workflows.md\`.
- \`summonplans/<name>.yaml\` (ag.summonplan.v1): which projects make braindumps concrete in one installation, from where, at which commit, filling which roles, and because of which braindumps. An entry's \`bound\` lists the braindumps ${owner} set on that project for its agents to follow, each with a note (\`agdev core catalog bind\`); the plan's own \`bound\` lists those set on every project (\`agdev core catalog bind --all\`), which an entry's own binding of the same braindump replaces.
- \`projects.yaml\` (ag.projects.v1): the projects ${owner} shares with others.
- \`mycatalog.yaml\` (ag.mycatalog.v1): whose catalog this is.

\`<path>\` is any folder path you like: one folder per thought, or groups with phases below them.
agdev reads one rule only: a \`braindump.md\` anywhere under \`braindumps/episodes/\` is a braindump,
its folder path is its name, and a \`review.md\` beside it is its review. Other files there are yours.

What is not yet real comes from two sides and stays two kinds: a braindump is a wish from above, a
challenge is a problem met from below. Neither is turned into the other; the index lists both.

## What this copy holds, and what is published

This repository, on the cluster's Git service, is the catalog of everything this cluster is meant
to make real: every braindump, review, challenge and plan. A copy published elsewhere (GitHub,
\`<user>/mycatalog\`) is the published part of the same catalog: the problems and ideas ${owner}
judges should be worked on in the open, and the results that may serve others and deserve to be
kept under version control for long. What is published is chosen per braindump and per challenge
in \`publication/github.toml\`; everything else is internal.

This layout is advice, not a rule. Free text stays free. The YAML files are checked, because
agdev acts on them. A catalog written this way, in a repository named \`mycatalog\`, is easy for
agdev and for other people to take in (\`agdev core summon style <user>\`).
`

// Creates the catalog on Gitea (or attaches an existing repository that is a
// catalog) and records it in <area>/catalog.json. A same-named repository
// that is not a catalog is a collision: refused, nothing changed.
export async function initCatalog(ctx: CatalogContext, o: { title?: string; plan?: string; author: string }) {
  const g = needGitea(ctx)
  const current = await loadCatalogSetting(ctx.area)
  if (current) return { ok: true, message: `This installation's catalog is ${current.repository.owner}/${current.repository.name} (${CATALOG_SETTING}); nothing was changed.`, setting: current, steps: [] }
  if (!o.author.trim()) throw new RequestError(400, 'creating the catalog needs its author (--author)')
  const plan = o.plan ?? ''
  if (plan && !PLAN_NAME_PATTERN.test(plan)) throw new RequestError(400, `plan name "${plan}" must match ${PLAN_NAME_PATTERN.source}`)
  const steps: { name: string; status: string; detail: string }[] = []
  const owner = g.owner
  let repo = await wrap(() => g.repo(owner, CATALOG_REPOSITORY))
  if (repo && await wrap(() => g.hasContent(repo!.owner, repo!.name))) {
    const read = await wrap(() => g.readFiles(repo!.owner, repo!.name, repo!.defaultBranch, [CATALOG_FILE, OLD_LAYOUT.marker], join(ctx.area, '.local', 'gitea-cache')))
    const m = read.files[CATALOG_FILE] === null ? null : parseMycatalog(read.files[CATALOG_FILE]!)
    const old = !m && read.files[OLD_LAYOUT.marker] !== null
    if (!old && (!m?.ok || m.model.schema !== MYCATALOG_SCHEMA)) throw new RequestError(409, `${repo.fullName} already exists and is not a catalog (no ${CATALOG_FILE} with ${MYCATALOG_SCHEMA}); nothing was changed. Ask the owner what it is before using the name.`)
    steps.push({ name: 'gitea', status: 'kept', detail: old ? `${repo.fullName} is a catalog in ${OLD_LAYOUT_PROBLEM}; attaching it` : `${repo.fullName} is a catalog (owner ${m!.ok ? m!.model.owner : '?'}); attaching it` })
  } else {
    repo ??= await wrap(() => g.createRepo(CATALOG_REPOSITORY, `${owner}'s catalog: braindumps, reviews, summonplans and shared projects (agdev)`))
    steps.push({ name: 'gitea', status: 'done', detail: `created ${repo.fullName}` })
    const work = join(ctx.area, '.local', `new-catalog-${process.pid}`)
    const env = await wrap(() => g.gitEnv())
    const run = (args: string[]) => gitOk(work, args, { env, config: { 'init.defaultBranch': 'main', 'user.name': 'agdev', 'user.email': 'agdev@agdev.invalid' }, timeoutMs: 120_000 })
    try {
      await rm(work, { recursive: true, force: true })
      await mkdir(join(work, EPISODES_DIR), { recursive: true })
      await mkdir(join(work, SUMMONPLAN_DIR), { recursive: true })
      await run(['init', '-q', '--initial-branch=main'])
      await writeFile(join(work, CATALOG_FILE), `schema: ${MYCATALOG_SCHEMA}\nowner: ${owner}\ntitle: ${JSON.stringify(o.title || `${owner}'s catalog`)}\n`)
      await writeFile(join(work, PROJECTS_PATH), `schema: ${PROJECTS_SCHEMA}\nowner: ${owner}\nprojects: []\n`)
      await writeFile(join(work, EPISODES_DIR, '.gitkeep'), '')
      await writeFile(join(work, SUMMONPLAN_DIR, '.gitkeep'), '')
      await writeFile(join(work, 'README.md'), README(owner))
      await run(['add', '-A'])
      await run(['commit', '-q', '--author', authorLine(o.author.trim()), '-m', 'Initialize the catalog'])
      await run(['push', '-q', g.cloneUrl(repo.owner, repo.name), 'HEAD:refs/heads/main'])
      steps.push({ name: 'initial commit', status: 'done', detail: `${CATALOG_FILE}, ${PROJECTS_PATH}, ${EPISODES_DIR}/, ${SUMMONPLAN_DIR}/ pushed` })
    } finally { await rm(work, { recursive: true, force: true }) }
  }
  const r = await registerRepository(ctx.registryFile, repo, 'catalog')
  steps.push({ name: 'registration', status: r.status === 'registered' ? 'done' : 'kept', detail: `${repo.fullName} as catalog` })
  const setting: CatalogSetting = { repository: { id: repo.id, owner: repo.owner, name: repo.name }, branch: repo.defaultBranch || 'main', plan }
  await atomicWrite(settingFile(ctx.area), `${JSON.stringify(setting, null, 2)}\n`)
  steps.push({ name: CATALOG_SETTING, status: 'done', detail: `${resolve(settingFile(ctx.area))}${plan ? ` (this installation's plan: ${plan})` : ''}` })
  // The owner's challenges live in the catalog (user_catalog p2): an area with
  // no challenge repository gets the catalog as one. A setting that exists is the owner's.
  const cj = join(ctx.area, 'challenges.json')
  if (await exists(cj)) steps.push({ name: 'challenges.json', status: 'kept', detail: `${resolve(cj)} exists; challenges stay where it says` })
  else {
    await atomicWrite(cj, `${JSON.stringify({ repository: g.cloneUrl(repo.owner, repo.name), branch: setting.branch }, null, 1)}\n`)
    steps.push({ name: 'challenges.json', status: 'done', detail: `challenges are kept in the catalog (${CHALLENGES_DIR}/<id>/); the running service reads this at its next start` })
  }
  return { ok: true, message: `This installation's catalog is ${repo.fullName}.`, setting, steps }
}

// Changes which summonplan describes this installation.
export async function setInstallationPlan(ctx: CatalogContext, plan: string) {
  const s = await needSetting(ctx)
  if (!PLAN_NAME_PATTERN.test(plan)) throw new RequestError(400, `plan name "${plan}" must match ${PLAN_NAME_PATTERN.source}`)
  const next = { ...s, plan }
  await atomicWrite(settingFile(ctx.area), `${JSON.stringify(next, null, 2)}\n`)
  return { ok: true, message: `This installation's plan is now ${plan}.`, setting: next }
}

// ---- migration from the layout before user_catalog p1 -----------------------------

// One commit: braindumps/<slug>.md → braindumps/episodes/<slug>/braindump.md,
// mind.yaml → mycatalog.yaml, catalog.yaml → projects.yaml, their schema
// lines, every `because` in summonplans and projects.yaml, and the file
// entries of publication/github.toml. README.md is the owner's text and is
// not rewritten. Refused on a repository already in the new layout.
const OLD_BRAINDUMP = /braindumps\/([a-z0-9][a-z0-9-]{0,63})\.md/g
async function migration(dir: string): Promise<{ changes: CatalogChange[]; lines: string[] }> {
  if (await exists(join(dir, CATALOG_FILE))) throw new RequestError(409, `the catalog already has ${CATALOG_FILE}: it is in the new layout; nothing to migrate`)
  const marker = await readTextOrNull(join(dir, OLD_LAYOUT.marker))
  if (marker === null) throw new RequestError(409, `the repository has neither ${CATALOG_FILE} nor ${OLD_LAYOUT.marker}: it is not a catalog in the old layout`)
  const changes: CatalogChange[] = [], lines: string[] = []
  const move = (from: string, to: string, text: string, note = '') => { changes.push({ path: from, text: null }, { path: to, text }); lines.push(`move    ${from} → ${to}${note}`) }
  const because = (t: string) => t.replace(OLD_BRAINDUMP, (_, slug: string) => braindumpPath(slug))
  move(OLD_LAYOUT.marker, CATALOG_FILE, marker.replace(OLD_LAYOUT.schema, MYCATALOG_SCHEMA), ` (schema ${MYCATALOG_SCHEMA})`)
  const projects = await readTextOrNull(join(dir, OLD_LAYOUT.projects))
  if (projects !== null) move(OLD_LAYOUT.projects, PROJECTS_PATH, because(projects.replace(OLD_LAYOUT.projectsSchema, PROJECTS_SCHEMA)), ` (schema ${PROJECTS_SCHEMA}, because paths)`)
  else { changes.push({ path: PROJECTS_PATH, text: `schema: ${PROJECTS_SCHEMA}\nowner: ${/^owner:\s*(\S+)/m.exec(marker)?.[1] ?? ''}\nprojects: []\n` }); lines.push(`write   ${PROJECTS_PATH} (empty)`) }
  for (const f of (await readdir(join(dir, BRAINDUMP_DIR)).catch(() => [] as string[])).filter(f => f.endsWith('.md')).sort()) {
    const slug = f.slice(0, -3)
    if (!SEGMENT_PATTERN.test(slug)) { lines.push(`keep    ${BRAINDUMP_DIR}/${f} (not a braindump name)`); continue }
    move(`${BRAINDUMP_DIR}/${f}`, braindumpPath(slug), (await readTextOrNull(join(dir, BRAINDUMP_DIR, f))) ?? '')
  }
  if (await exists(join(dir, BRAINDUMP_DIR, '.gitkeep'))) changes.push({ path: `${BRAINDUMP_DIR}/.gitkeep`, text: null }, { path: `${EPISODES_DIR}/.gitkeep`, text: '' })
  for (const f of (await readdir(join(dir, SUMMONPLAN_DIR)).catch(() => [] as string[])).filter(f => f.endsWith('.yaml')).sort()) {
    const t = (await readTextOrNull(join(dir, SUMMONPLAN_DIR, f))) ?? ''
    if (because(t) !== t) { changes.push({ path: `${SUMMONPLAN_DIR}/${f}`, text: because(t) }); lines.push(`rewrite ${SUMMONPLAN_DIR}/${f} (because paths)`) }
  }
  const pub = 'publication/github.toml'
  const pt = await readTextOrNull(join(dir, pub))
  if (pt !== null) {
    const next = because(pt).replace(/\bcatalog\.yaml\b/g, PROJECTS_PATH).replace(/\bmind\.yaml\b/g, CATALOG_FILE)
    if (next !== pt) { changes.push({ path: pub, text: next }); lines.push(`rewrite ${pub} (file entries)`) }
  }
  return { changes, lines }
}

export async function migrate(ctx: CatalogContext, o: { author: string; dryRun?: boolean }) {
  const s = await needSetting(ctx)
  if (o.dryRun) {
    const lines = await withLock(settingFile(ctx.area), async () => { await sync(ctx, s, 0); return (await migration(checkoutDir(ctx.area))).lines }, { what: 'the catalog' })
    return { ok: true, dryRun: true, message: `Would migrate ${s.repository.owner}/${s.repository.name} in one commit:`, lines, commit: null as string | null }
  }
  let lines: string[] = []
  const r = await commitChanges(ctx, s, async dir => { const m = await migration(dir); lines = m.lines; return m.changes }, o.author,
    `Migrate to the catalog layout: ${CATALOG_FILE}, ${PROJECTS_PATH}, ${EPISODES_DIR}/<path>/${BRAINDUMP_FILE} (user_catalog p1)`)
  return { ok: true, dryRun: false, message: `Migrated ${s.repository.owner}/${s.repository.name} (${r.commit.slice(0, 7)}). README.md is yours and was not rewritten.`, lines, commit: r.commit as string | null }
}

// What the catalog's other modules (links, rules, asking: user_catalog p7) write and read through.
export const internals = { commitChanges, sync, checkoutDir, settingFile, needSetting, needId, lastChange, showAt, braindumpIds, readBraindump, readPublished, localDate, isAfter, blobAt }

// cluster_building p1: which cluster catalog this installation reads (null: none). The URL is read once, now.
export async function setCluster(ctx: CatalogContext, o: { url: string | null; branch?: string; page?: string }) {
  const s = await needSetting(ctx)
  const { cluster: _old, ...rest } = s
  if (!o.url) { await atomicWrite(settingFile(ctx.area), `${JSON.stringify(rest, null, 2)}\n`); return { ok: true, message: 'This installation reads no cluster catalog now.', setting: rest } }
  if (!/^(https?|ssh|git|file):\/\/\S+$/.test(o.url) && !o.url.startsWith('/')) throw new RequestError(400, `"${o.url}" is not a Git URL`)
  const cluster: ClusterSetting = { url: o.url, branch: o.branch || 'main', ...(o.page ? { page: o.page } : {}) }
  const next: CatalogSetting = { ...rest, cluster }
  const { clusterSnapshot } = await import('./catalogCluster.ts')
  const snap = await clusterSnapshot(ctx, next, { maxAgeMs: 0 })
  await atomicWrite(settingFile(ctx.area), `${JSON.stringify(next, null, 2)}\n`)
  return { ok: true, message: `This installation reads the cluster's catalog ${cluster.url} (${cluster.branch} @ ${snap.head.slice(0, 7)}, ${snap.braindumps.length} braindumps).`, setting: next, head: snap.head }
}

// ---- manifests (big_long_task p4, docs/manifests.md) -------------------------------------
//
// A manifest's accepted versions are commits of the catalog (manifests/<id>/manifest.md).
// These are the catalog's side of server/manifests.ts: a file's bytes at a commit, and the
// commit whose message carries a trailer line, read under the catalog's lock.

// The file's bytes at `commit` (fetched first when the commit is not in the clone), or null.
export async function catalogBytesAt(ctx: CatalogContext, commit: string, path: string): Promise<Buffer | null> {
  const s = await needSetting(ctx)
  return withLock(settingFile(ctx.area), async () => {
    const dir = checkoutDir(ctx.area)
    const known = async () => (await git(dir, ['cat-file', '-e', `${commit}^{commit}`])).code === 0
    if (!await exists(join(dir, '.git')) || !await known()) await sync(ctx, s, 0)
    const r = await gitBytes(dir, ['cat-file', 'blob', `${commit}:${path}`])
    return r.code === 0 ? r.stdout : null
  }, { what: 'the catalog' })
}
// The newest commit on the catalog's branch with a message line exactly `line` (fresh).
export async function catalogCommitWith(ctx: CatalogContext, line: string, maxAgeMs = 0): Promise<{ commit: string; at: string; author: string } | null> {
  const s = await needSetting(ctx)
  return withLock(settingFile(ctx.area), async () => {
    await sync(ctx, s, maxAgeMs)
    const re = `^${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`
    const out = (await git(checkoutDir(ctx.area), ['log', '-1', '-E', `--grep=${re}`, '--format=%H%x00%aI%x00%an', 'HEAD'])).stdout.trim()
    if (!out) return null
    const [commit, at, author] = out.split('\0')
    return { commit: commit!, at: at!, author: author! }
  }, { what: 'the catalog' })
}
// The catalog's web address of a file at a commit, when Gitea is known.
export async function catalogWebAt(ctx: CatalogContext, commit: string, path: string): Promise<string | null> {
  const s = await loadCatalogSetting(ctx.area)
  if (!s || !ctx.gitea) return null
  return `${ctx.gitea.webUrl(s.repository.owner, s.repository.name)}/src/commit/${commit}/${path}`
}
// Whether this installation writes its own catalog (a child of a cluster reads the parent's and writes none).
export async function catalogWritable(ctx: CatalogContext): Promise<{ ok: boolean; reason: string }> {
  const s = await loadCatalogSetting(ctx.area)
  if (!s) return { ok: false, reason: `this installation has no catalog (no ${settingFile(ctx.area)})` }
  if (s.cluster) return { ok: false, reason: `this installation reads the cluster's catalog (${s.cluster.url}); manifests are accepted on the parent${s.cluster.page ? ` (${s.cluster.page})` : ''}` }
  return { ok: true, reason: '' }
}
