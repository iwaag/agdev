// Shared areas on this host (project_migration p6, docs/shares.md): where a
// logical share is mounted here, resolving `shared://` references against
// it, and the file layer of input sets and external outputs — reading,
// hashing, staging, publishing and verifying bytes that never enter Git.
// The record rules are in shared/run.ts; tracked records hold references and
// manifests only, never this host's paths.
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { hostname } from 'node:os'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { canonicalJson } from '../shared/canonical.ts'
import { ID_PATTERN } from '../shared/model.ts'
import { runFolder, runKey, type RunRecord, type RunRef } from '../shared/run.ts'
import {
  formatRef, inputBody, OUTPUT_MANIFEST, SHARE_SCHEME, outputBody, parseRef, totalBytes,
  type SetFile, type SetObservation, type ShareRef, type Staging,
} from '../shared/shares.ts'
import { atomicWrite, inside } from './files.ts'
import { probeShare } from './shareProbe.ts'
import { withLock } from './lock.ts'
import { loadPresentConfig } from './present.ts'
import { projectId, runOpLocked, usableRun, type OpContext } from './runs.ts'
import { runSpace } from './runspace.ts'
import { RequestError, type Workspace } from './workspace.ts'

// User dotfiles are content; these names belong to the transport or OS.
const transportMetadata = (name: string) => name === '.wfe-share.json' || name === OUTPUT_MANIFEST || name === '.DS_Store' || name === '.git' || name.startsWith('.partial-') || name.startsWith('.staging-')

// ---- configuration: <area>/shares.json ----------------------------------------------------

// The operating area whose shares.json applies (the CLI's and the service's
// --area). Set once per process by the entrance; WFE_AREA otherwise.
let configuredArea: string | undefined
export const setShareArea = (area: string | undefined) => { configuredArea = area }
const areaOf = () => configuredArea ?? process.env.WFE_AREA

// The file at a share's root that says the share is mounted here, naming it.
export const DEFAULT_MARKER = '.wfe-share.json'
export const SHARES_FILE = 'shares.json'
// storage: the identity of the storage behind the root (docs/storage.md); when set, the marker must name it.
export interface ShareSetting { root: string; marker: string | null; publicBase: string | null; storage?: string | null }
export interface ShareConfig { file: string | null; shares: Record<string, ShareSetting> }

export function loadShareConfig(area = areaOf()): ShareConfig {
  if (!area) return { file: null, shares: {} }
  const file = join(area, SHARES_FILE)
  let raw: unknown
  try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { file: null, shares: {} }
    throw new RequestError(409, `${file} cannot be read: ${(e as Error).message}`)
  }
  const shares = (raw as { shares?: unknown })?.shares
  if (!shares || typeof shares !== 'object' || Array.isArray(shares)) throw new RequestError(409, `${file}: "shares" must be an object of share id → {root, marker?, publicBase?}`)
  const out: Record<string, ShareSetting> = {}
  for (const [id, v] of Object.entries(shares as Record<string, unknown>)) {
    const s = v as Record<string, unknown>
    if (!ID_PATTERN.test(id)) throw new RequestError(409, `${file}: share id "${id}" must match ${ID_PATTERN.source}`)
    if (!s || typeof s.root !== 'string' || !isAbsolute(s.root) || s.root === '/' ) throw new RequestError(409, `${file}: shares.${id}.root must be an absolute folder (not /)`)
    const marker = s.marker === undefined ? DEFAULT_MARKER : s.marker
    if (marker !== null && (typeof marker !== 'string' || marker.includes('/') || !marker)) throw new RequestError(409, `${file}: shares.${id}.marker is a file name at the root, or null`)
    const publicBase = s.publicBase ?? null
    if (publicBase !== null && (typeof publicBase !== 'string' || !/^https?:\/\//.test(publicBase))) throw new RequestError(409, `${file}: shares.${id}.publicBase must be an http(s) URL or null`)
    const storage = s.storage ?? null
    if (storage !== null && (typeof storage !== 'string' || !storage)) throw new RequestError(409, `${file}: shares.${id}.storage is the storage identity its marker names, or null`)
    out[id] = { root: s.root.replace(/\/+$/, ''), marker: marker as string | null, publicBase: publicBase as string | null, storage: storage as string | null }
  }
  return { file, shares: out }
}
// Where a share's files are downloaded from on the LAN: its publicBase, or
// this service's own route under present.json's answerBase.
export function downloadBase(share: string, cfg = loadShareConfig()): string | null {
  const s = cfg.shares[share]
  if (!s) return null
  if (s.publicBase) return s.publicBase.endsWith('/') ? s.publicBase : `${s.publicBase}/`
  const area = areaOf()
  const answer = area ? loadPresentConfig(area).answerBase : null
  return answer ? `${answer.replace(/\/?$/, '/')}api/shares/${encodeURIComponent(share)}/` : null
}
export const downloadUrl = (r: ShareRef, cfg = loadShareConfig()) => {
  const base = downloadBase(r.share, cfg)
  return base ? `${base}${r.path.split('/').filter(Boolean).map(encodeURIComponent).join('/')}${r.folder && r.path ? '/' : ''}` : null
}

// ---- resolution -------------------------------------------------------------------------------

export type ResolveState = 'ok' | 'unknown-share' | 'unmounted' | 'unavailable' | 'absent' | 'outside' | 'not-a-folder' | 'not-a-file'
// The share cannot be read here now (not mounted, or its mount does not
// answer): nothing about the referenced files follows from it.
export const notReachable = (state: ResolveState) => state === 'unmounted' || state === 'unavailable' || state === 'unknown-share'
// Thrown where an observation would otherwise be recorded: an unreachable
// share yields no verified/changed/missing fact (HTTP 503, code share-unavailable).
export class ShareUnavailable extends RequestError {
  constructor(detail: string) { super(503, `${detail} — not checked: the share is unavailable here, which says nothing about the files`, { code: 'share-unavailable' }) }
}
export interface Resolved { state: ResolveState; ref: string; share: string; path: string; abs?: string; detail: string }

// A share's root here, if it is mounted: the marker file names the share. An
// empty mount point (an automount that did not happen, a server that is
// down) has no marker and is reported unmounted, not "an empty folder".
export async function shareRoot(share: string, cfg = loadShareConfig()): Promise<{ root?: string; state: ResolveState; detail: string }> {
  const s = cfg.shares[share]
  if (!s) return { state: 'unknown-share', detail: `share "${share}" is not configured on this host${cfg.file ? ` (${cfg.file})` : ' (no shares.json in the operating area)'}` }
  // cluster_teamwork p3: the first touch of the root is a bounded child probe,
  // so a hung mount answers `unavailable` instead of blocking this process.
  const probe = await probeShare(share, s.root, s.marker)
  if (probe.state === 'unavailable') return { state: 'unavailable', detail: `share "${share}" is unavailable on this host: ${probe.detail}` }
  const root = await realpath(s.root).catch(() => null)
  if (!root) return { state: 'unmounted', detail: `share "${share}" is not reachable on this host: its root does not exist` }
  if (s.marker) {
    const text = await readFile(join(root, s.marker), 'utf8').catch(() => null)
    if (text === null) return { state: 'unmounted', detail: `share "${share}" is not mounted on this host: ${s.marker} is missing at its root` }
    let named: unknown, storage: unknown
    try { ({ share: named, storage } = JSON.parse(text) as { share?: unknown; storage?: unknown }) } catch { named = undefined }
    if (named !== share) return { state: 'unmounted', detail: `the folder configured for "${share}" holds another share's marker (${String(named)})` }
    // A folder that happens to hold an agshare marker is not the expected storage (an unmounted point, another export).
    if (s.storage && storage !== s.storage) return { state: 'unmounted', detail: `the folder configured for "${share}" is not storage ${s.storage} (its marker names ${String(storage ?? 'none')})` }
  }
  const area = areaOf()
  if (area) {
    const a = await realpath(area).catch(() => area)
    if (a === root || a.startsWith(root + sep) || root.startsWith(a + sep)) return { state: 'outside', detail: `share "${share}" overlaps the operating area; a share is not control data` }
  }
  return { root, state: 'ok', detail: '' }
}

export async function resolveRef(text: string, cfg = loadShareConfig()): Promise<Resolved> {
  const r = parseRef(text)
  if (!r) throw new RequestError(400, `"${text}" is not a shared://<share>/<path> reference`)
  const base = { ref: r.ref, share: r.share, path: r.path }
  const root = await shareRoot(r.share, cfg)
  if (root.state !== 'ok') return { ...base, state: root.state, detail: root.detail }
  const target = r.path ? join(root.root!, ...r.path.split('/')) : root.root!
  const real = await realpath(target).catch(() => null)
  if (!real) return { ...base, state: 'absent', detail: `${r.ref} does not exist` }
  if (real !== root.root && !real.startsWith(root.root! + sep)) return { ...base, state: 'outside', detail: `${r.ref} resolves outside its share` }
  const st = await stat(real)
  if (r.folder && !st.isDirectory()) return { ...base, state: 'not-a-folder', detail: `${r.ref} is not a folder` }
  if (!r.folder && !st.isFile() && !st.isDirectory()) return { ...base, state: 'not-a-file', detail: `${r.ref} is neither a file nor a folder` }
  return { ...base, state: 'ok', abs: real, detail: '' }
}

// ---- locating what a person described (workflow_editor fix1) -------------------------------

// People name shared materials as they think of them — `/agshare/x`,
// `agshare/x`, `x`, this host's mount path — not as references. `locate`
// reads such a text against this host's configured shares, never outside
// their roots, and says which reference it names: one (ok), several
// (ambiguous), none in reachable shares (absent), or none while a share
// it might be in is not reachable (unavailable: absence is not confirmed).
// An exact path is a stat per reading, never a walk; `findInShares` is the
// bounded search for a bare name.
export type LocateState = 'ok' | 'ambiguous' | 'absent' | 'unavailable' | 'unknown-share' | 'outside'
export interface Located { ref: string; share: string; path: string; folder: boolean; abs: string; as: string }
export interface Reading { share: string; path: string; as: string; state: ResolveState; detail: string }
export interface Location { text: string; state: LocateState; matches: Located[]; tried: Reading[]; nearest: string | null; detail: string }

const located = async (share: string, path: string, abs: string, as: string): Promise<Located> => {
  const folder = (await stat(abs)).isDirectory()
  return { ref: formatRef(share, path, folder), share, path, folder, abs, as }
}

export async function locate(text: string, cfg = loadShareConfig()): Promise<Location> {
  const t = text.trim().replace(/[.,;:!?。、]+$/, '').replace(/^["'`<「『]+|["'`>」』]+$/g, '').replace(/[.,;:!?。、]+$/, '')
  const ids = Object.keys(cfg.shares)
  const readings: { share: string; path: string; as: string }[] = []
  const add = (share: string, segs: string[], as: string) => {
    if (!readings.some(r => r.share === share && r.path === segs.join('/'))) readings.push({ share, path: segs.join('/'), as })
  }
  const base = { text, matches: [] as Located[], tried: [] as Reading[], nearest: null }
  if (t.startsWith(SHARE_SCHEME)) {
    const r = parseRef(t)
    if (!r) return { ...base, state: 'outside', detail: `"${t}" is not a valid shared://<share>/<path> reference` }
    if (!cfg.shares[r.share]) return { ...base, state: 'unknown-share', detail: `share "${r.share}" is not configured on this host; configured: ${ids.join(', ') || 'none'}` }
    add(r.share, r.path ? r.path.split('/') : [], 'reference')
  } else {
    if (!ids.length) return { ...base, state: 'unavailable', detail: `no shares are configured on this host${cfg.file ? ` (${cfg.file})` : ''}` }
    const colon = /^([a-z0-9][a-z0-9_-]*):\/?(.*)$/.exec(t)
    const plain = colon && cfg.shares[colon[1]] ? null : t
    if (colon && cfg.shares[colon[1]]) add(colon[1], colon[2].split('/').filter(Boolean), `${colon[1]}: prefix`)
    if (plain !== null) {
      const segs = plain.split('/').filter(s => s !== '' && s !== '.')
      if (segs.includes('..') || plain.includes('\\')) return { ...base, state: 'outside', detail: `"${t}" leaves the folder it names; only paths inside a share are read` }
      // This host's own folder for a share, as configured or as it resolves.
      for (const id of ids) {
        for (const root of new Set([cfg.shares[id].root, await realpath(cfg.shares[id].root).catch(() => cfg.shares[id].root)])) {
          if (plain === root || plain.startsWith(root + '/')) add(id, plain.slice(root.length).split('/').filter(Boolean), `this host's folder for ${id}`)
        }
      }
      // A share named in the path: `/agshare/x`, `agshare/x`, `/mnt/agshare/x`.
      const at = segs.findIndex(s => cfg.shares[s])
      if (at >= 0) add(segs[at], segs.slice(at + 1), at === 0 ? `share named first` : `share named in the path`)
      // The whole path inside each share.
      if (segs.length) for (const id of ids) add(id, segs, `inside ${id}`)
    }
  }
  const matches: Located[] = []
  const tried: Reading[] = []
  for (const r of readings) {
    const res = await resolveRef(formatRef(r.share, r.path, !r.path), cfg)
    tried.push({ share: r.share, path: r.path, as: r.as, state: res.state, detail: res.detail })
    if (res.state === 'ok' && !matches.some(m => m.abs === res.abs)) matches.push(await located(r.share, r.path, res.abs!, r.as))
  }
  if (matches.length === 1) return { text, state: 'ok', matches, tried, nearest: null, detail: '' }
  if (matches.length > 1) return { text, state: 'ambiguous', matches, tried, nearest: null, detail: `${matches.length} items match: ${matches.map(m => m.ref).join(', ')}` }
  // Nothing: the deepest existing folder of the first reading helps the next look.
  let nearest: string | null = null
  const first = readings[0]
  if (first && tried[0]?.state === 'absent') {
    const segs = first.path.split('/')
    for (let n = segs.length - 1; n >= 0 && !nearest; n--) {
      const up = await resolveRef(formatRef(first.share, segs.slice(0, n).join('/'), true), cfg)
      if (up.state === 'ok') nearest = formatRef(first.share, segs.slice(0, n).join('/'), true)
    }
  }
  const down = tried.filter(r => notReachable(r.state))
  if (down.length) return { text, state: 'unavailable', matches, tried, nearest, detail: `not found in the reachable shares, and ${[...new Set(down.map(r => r.share))].join(', ')} cannot be read on this host (${down[0].detail}): absence is not confirmed` }
  if (tried.some(r => r.state === 'outside')) return { text, state: 'outside', matches, tried, nearest, detail: tried.find(r => r.state === 'outside')!.detail }
  return { text, state: 'absent', matches, tried, nearest, detail: `nothing at ${readings.map(r => formatRef(r.share, r.path)).join(' or ')}` }
}

// Searching shares for a name (a file or folder name, or the last segments
// of a path), breadth first so the shallowest come first. Bounded by the
// entries read, the depth and the results; a search that met a bound, an
// unreadable folder or an unreachable share is incomplete, and finding
// nothing then is not absence. Symbolic links are not followed; transport
// metadata is not content. `*` in a segment matches any characters; names
// compare without case.
export interface FindOptions { shares?: string[]; under?: string; maxEntries?: number; maxDepth?: number; limit?: number }
export interface Searched { share: string; under: string; state: ResolveState; entries: number; stopped: 'entries' | 'depth' | 'limit' | null; unreadable: number; detail: string }
export interface Found { name: string; matches: Located[]; complete: boolean; searched: Searched[] }
export const FIND_DEFAULTS = { maxEntries: 50000, maxDepth: 12, limit: 50 }

export async function findInShares(name: string, opts: FindOptions = {}, cfg = loadShareConfig()): Promise<Found> {
  const want = name.trim().split('/').filter(Boolean).map(s => new RegExp(`^${s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i'))
  if (!want.length) throw new RequestError(400, 'find needs a name')
  const maxEntries = opts.maxEntries ?? FIND_DEFAULTS.maxEntries, maxDepth = opts.maxDepth ?? FIND_DEFAULTS.maxDepth, limit = opts.limit ?? FIND_DEFAULTS.limit
  const ids = opts.shares?.length ? opts.shares : Object.keys(cfg.shares)
  const matches: Located[] = []
  const searched: Searched[] = []
  const ends = (segs: string[]) => segs.length >= want.length && want.every((re, i) => re.test(segs[segs.length - want.length + i]))
  for (const id of ids) {
    const under = opts.under ?? ''
    const start = await resolveRef(formatRef(id, under, true), cfg)
    const s: Searched = { share: id, under: formatRef(id, under, true), state: start.state, entries: 0, stopped: null, unreadable: 0, detail: start.detail }
    searched.push(s)
    if (start.state !== 'ok') continue
    const root = (await shareRoot(id, cfg)).root!
    let level: string[] = [under]
    for (let depth = 1; level.length && !s.stopped; depth++) {
      if (depth > maxDepth) { s.stopped = 'depth'; break }
      const next: string[] = []
      for (const rel of level) {
        let entries
        try { entries = await readdir(join(root, ...rel.split('/').filter(Boolean)), { withFileTypes: true }) } catch { s.unreadable++; continue }
        for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
          if (transportMetadata(e.name) || e.isSymbolicLink()) continue
          if (s.entries >= maxEntries) { s.stopped = 'entries'; break }
          s.entries++
          const path = rel ? `${rel}/${e.name}` : e.name
          if (ends(path.split('/'))) {
            if (matches.length >= limit) { s.stopped = 'limit'; break }
            matches.push({ ref: formatRef(id, path, e.isDirectory()), share: id, path, folder: e.isDirectory(), abs: join(root, ...path.split('/')), as: 'found by name' })
          }
          if (e.isDirectory()) next.push(path)
        }
        if (s.stopped) break
      }
      level = next
    }
    if (s.stopped) s.detail = s.stopped === 'entries' ? `stopped after ${maxEntries} entries (--max-entries)` : s.stopped === 'depth' ? `folders below depth ${maxDepth} were not read (--depth)` : `stopped at ${limit} matches (--limit)`
    else if (s.unreadable) s.detail = `${s.unreadable} folder${s.unreadable === 1 ? '' : 's'} could not be read`
    if (s.stopped === 'limit') break
  }
  return { name, matches, complete: searched.every(s => s.state === 'ok' && !s.stopped && !s.unreadable), searched }
}

// ---- files -----------------------------------------------------------------------------------

const MAX_FILES = 20000
// The files a folder holds, relative to it: regular files, including user
// dotfiles. Named transport metadata and OS metadata are not content;
// a symbolic link is refused rather than followed out of the share.
export async function listFiles(abs: string, opts: { max?: number } = {}): Promise<{ path: string; bytes: number }[]> {
  const out: { path: string; bytes: number }[] = []
  const max = opts.max ?? MAX_FILES
  const st = await stat(abs)
  if (st.isFile()) return [{ path: basename(abs), bytes: st.size }]
  const walk = async (rel: string) => {
    for (const e of (await readdir(join(abs, rel), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (transportMetadata(e.name)) continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) throw new RequestError(422, `${r} is a symbolic link; a set holds regular files only`, { code: 'set-source' })
      if (e.isDirectory()) { await walk(r); continue }
      if (!e.isFile()) continue
      out.push({ path: r, bytes: (await stat(join(abs, r))).size })
      if (out.length > max) throw new RequestError(422, `more than ${max} files; name a smaller folder`, { code: 'set-source' })
    }
  }
  await walk('')
  return out
}
const fileAt = async (abs: string, rel: string) => ((await stat(abs)).isFile() ? abs : join(abs, ...rel.split('/')))

// sha256 of a file, streamed (inputs and outputs are large).
export async function hashFile(path: string): Promise<string> {
  const h = createHash('sha256')
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer)
  return h.digest('hex')
}

// Copies a file and returns the hash of the bytes read; the copy is hashed
// again from disk afterwards and must match (what landed is what was read).
async function copyVerified(src: string, dst: string): Promise<string> {
  await mkdir(dirname(dst), { recursive: true })
  const h = createHash('sha256')
  await pipeline(createReadStream(src), new Transform({ transform(chunk, _enc, cb) { h.update(chunk as Buffer); cb(null, chunk) } }), createWriteStream(dst, { flags: 'wx' }))
  const read = h.digest('hex')
  const landed = await hashFile(dst)
  if (landed !== read) throw new RequestError(422, `${dst}: the copy does not match what was read (${landed.slice(0, 12)} ≠ ${read.slice(0, 12)})`, { code: 'copy-mismatch' })
  return read
}

async function hashAll(abs: string, files: { path: string; bytes: number }[]): Promise<SetFile[]> {
  const out: SetFile[] = []
  for (const f of files) out.push({ path: f.path, bytes: f.bytes, sha256: await hashFile(await fileAt(abs, f.path)) })
  return out
}
const digestOf = (body: unknown) => `sha256:${createHash('sha256').update(canonicalJson(body)).digest('hex')}`

// What a set's files are on disk now, compared with a manifest: verified,
// changed (a file differs or is extra) or missing (a file or the folder is
// gone). `quick` compares sizes only (bounded), never reading content.
export async function compareSet(abs: string | null, manifest: SetFile[], opts: { quick?: boolean; extras?: boolean } = {}): Promise<{ status: SetObservation; detail: string }> {
  if (!abs) return { status: 'missing', detail: 'the folder is not reachable' }
  let now: { path: string; bytes: number }[]
  try { now = await listFiles(abs) } catch (e) { return { status: 'missing', detail: (e as Error).message } }
  const have = new Map(now.map(f => [f.path, f.bytes]))
  const missing = manifest.filter(f => !have.has(f.path)).map(f => f.path)
  if (missing.length) return { status: 'missing', detail: `${missing.length} file${missing.length === 1 ? '' : 's'} missing: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}` }
  const sized = manifest.filter(f => have.get(f.path) !== f.bytes).map(f => f.path)
  const extra = opts.extras === false ? [] : now.filter(f => !manifest.some(m => m.path === f.path)).map(f => f.path)
  if (sized.length || extra.length) return { status: 'changed', detail: [sized.length && `size changed: ${sized.slice(0, 5).join(', ')}`, extra.length && `not in the manifest: ${extra.slice(0, 5).join(', ')}`].filter(Boolean).join('; ') }
  if (opts.quick) return { status: 'verified', detail: `${manifest.length} files, sizes match (content not re-read)` }
  for (const f of manifest) {
    if (await hashFile(await fileAt(abs, f.path)) !== f.sha256) return { status: 'changed', detail: `content changed: ${f.path}` }
  }
  return { status: 'verified', detail: `${manifest.length} files, ${totalBytes(manifest)} bytes, every hash matches` }
}

// Unfinished copies (a publication's .partial-*, an input's .staging-*) are
// named after the host and process that write them. One left by a process
// that died (killed mid-copy: nothing ran its cleanup) is removed by the next
// copy on that host; another host's, or a live process's, is never touched.
const unfinished = (kind: 'partial' | 'staging') => `.${kind}-${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`
const UNFINISHED = /^\.(partial|staging)-(.+)-(\d+)-[0-9a-f]{8}$/
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }
export async function sweepUnfinished(dir: string): Promise<string[]> {
  const removed: string[] = []
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const m = UNFINISHED.exec(name)
    if (!m || m[2] !== hostname() || alive(Number(m[3]))) continue
    await rm(join(dir, name), { recursive: true, force: true })
    removed.push(name)
  }
  return removed
}

// ---- input sets ------------------------------------------------------------------------------

export interface InputManifestFile { kind: string; id: string; ref: string; staging: Staging; staged: string | null; digest: string; files: SetFile[] }
export interface OutputManifestFile { kind: string; id: string; ref: string; candidate: string; inputs: string[]; digest: string; files: SetFile[]; run: string; project: string }

// Staged copies live in the run envelope beside the checkout (better_git_strategy
// p1): recorded relative to the checkout, `../inputs/<id>`. Records made before
// name `.local/inputs/<id>` inside the checkout and are read where they are.
const stagedPath = (id: string, ws?: Workspace) => ws && !ws.copyOf ? `../.agdev/inputs/${id}` : `../inputs/${id}`
const stagingDir = (ws: Workspace) => ws.copyOf ? join(ws.envelope, 'inputs') : join(ws.stateRoot, 'inputs')
const stagedAbs = async (ws: Workspace, rel: string) => rel.startsWith('../') ? join(ws.root, rel) : inside(ws.root, rel)
const lockFile = async (ws: Workspace, ref: RunRef) => join(await inside(ws.root, runFolder(ref)), 'run.json')

// Selects an input set for a running node: reads the reference's files,
// hashes them and stages a verified copy in the run envelope's inputs/ (or
// keeps them in place) — outside the run's lock, since inputs are large —
// then, under the lock, takes the next id, moves the staged copy into place,
// writes inputs/<id>.json and records input.select. A retransmission (same
// receipt) changes nothing.
export async function selectInput(ws: Workspace, ref: RunRef, o: { node: string; ref: string; staging?: Staging }, ctx: OpContext & { attempt?: string; receipt?: string }): Promise<{ record: RunRecord; input: string; duplicate?: boolean }> {
  ws = await runSpace(ws, ref)
  const dupOf = (record: RunRecord) => {
    const dup = ctx.receipt ? record.history.find(h => h.receipt === ctx.receipt) : undefined
    return dup && dup.op === 'input.select' ? (dup as unknown as { input: string }).input : null
  }
  const before = (await usableRun(ws, ref)).record
  const known = dupOf(before)
  if (known) return { record: before, input: known, duplicate: true }
  if (before.nodes[o.node]?.state !== 'running') throw new RequestError(409, `node "${o.node}" is ${before.nodes[o.node]?.state ?? 'not in the run'}; input is selected from a running node`, { code: 'state' })
  const staging: Staging = o.staging ?? 'copy'
  const resolved = await resolveRef(o.ref)
  if (resolved.state !== 'ok') throw new RequestError(422, `${resolved.ref}: ${resolved.detail}`, { code: `share-${resolved.state}` })
  const listed = await listFiles(resolved.abs!)
  if (!listed.length) throw new RequestError(422, `${resolved.ref} holds no files`, { code: 'set-source' })
  if (staging === 'copy') { await mkdir(stagingDir(ws), { recursive: true }); await sweepUnfinished(stagingDir(ws)) }
  const tmp = staging === 'copy' ? join(stagingDir(ws), unfinished('staging')) : null
  try {
    let files: SetFile[]
    if (tmp) {
      // One read of the share: each file is hashed as it is copied, and the
      // copy is hashed again from disk.
      files = []
      for (const f of listed) files.push({ path: f.path, bytes: f.bytes, sha256: await copyVerified(await fileAt(resolved.abs!, f.path), join(tmp, ...f.path.split('/'))) })
    } else files = await hashAll(resolved.abs!, listed)
    // The folder must not have changed while it was read.
    const after = await compareSet(resolved.abs!, files, { quick: true, extras: parseRef(resolved.ref)!.folder })
    if (after.status !== 'verified') throw new RequestError(409, `${resolved.ref} changed while it was being read (${after.detail}); select again once the folder is complete`, { code: 'input-changed' })
    const body = inputBody(resolved.ref, files)
    const digest = digestOf(body)
    return await withLock(await lockFile(ws, ref), async () => {
      const { record } = await usableRun(ws, ref)
      const again = dupOf(record)
      if (again) return { record, input: again, duplicate: true }
      const id = `i${Object.keys(record.inputs ?? {}).length + 1}`
      const staged = tmp ? join(stagingDir(ws), id) : null
      const rel = `${runFolder(ref)}/inputs/${id}.json`
      try {
        if (staged) { await rm(staged, { recursive: true, force: true }); await rename(tmp!, staged) }
        const manifest: InputManifestFile = { kind: body.kind, id, ref: resolved.ref, staging, staged: staged ? stagedPath(id, ws) : null, digest, files: body.files }
        await mkdir(dirname(await inside(ws.root, rel)), { recursive: true })
        await atomicWrite(await inside(ws.root, rel), `${JSON.stringify(manifest, null, 2)}\n`)
        const input = { op: 'input.select' as const, input: id, node: o.node, ref: resolved.ref, staging, manifest: { file: rel, digest, count: files.length, bytes: totalBytes(files) }, ...(ctx.attempt ? { attempt: ctx.attempt } : {}), ...(ctx.receipt ? { receipt: ctx.receipt } : {}) }
        const r = await runOpLocked(ws, ref, input, ctx)
        return { record: r.record, input: id }
      } catch (e) {
        await rm(await inside(ws.root, rel), { force: true })
        if (staged) await rm(staged, { recursive: true, force: true })
        throw e
      }
    }, { what: `run ${runKey(ref)}` })
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true })
  }
}

async function readManifest<T>(ws: Workspace, rel: string): Promise<T> {
  const text = await readFile(await inside(ws.root, rel), 'utf8').catch(() => null)
  if (text === null) throw new RequestError(409, `${rel} is missing from the run folder`, { code: 'manifest-missing' })
  return JSON.parse(text) as T
}

// Checks an input set's bytes now (the staged copy, or the share for an
// in-place set) and records what was found (input.observe). A changed or
// missing set is recorded as such, never silently re-selected.
export async function verifyInput(ws: Workspace, ref: RunRef, id: string, ctx: OpContext & { quick?: boolean }): Promise<{ record: RunRecord; status: SetObservation; detail: string }> {
  ws = await runSpace(ws, ref)
  const { record } = await usableRun(ws, ref)
  const set = record.inputs?.[id]
  if (!set) throw new RequestError(404, `input set "${id}" does not exist in ${runKey(ref)}`)
  const m = await readManifest<InputManifestFile>(ws, set.file)
  let abs: string | null
  if (m.staging === 'copy') abs = await stagedAbs(ws, m.staged ?? `.local/inputs/${id}`).then(p => stat(p).then(() => p, () => null))
  else {
    const r = await resolveRef(m.ref)
    if (notReachable(r.state)) throw new ShareUnavailable(`${m.ref}: ${r.detail}`)
    abs = r.state === 'ok' ? r.abs! : null
  }
  const found = await compareSet(abs, m.files, { quick: ctx.quick, extras: m.staging === 'copy' || parseRef(m.ref)!.folder })
  const detail = abs ? found.detail : `${m.staging === 'copy' ? 'the staged copy' : m.ref} is not reachable on this host`
  const r = await withLock(await lockFile(ws, ref), () => runOpLocked(ws, ref, { op: 'input.observe', input: id, status: found.status, detail }, ctx), { what: `run ${runKey(ref)}` })
  return { record: r.record, status: found.status, detail }
}

// Where an input set's bytes are for the agent on this host.
export async function inputLocation(ws: Workspace, ref: RunRef, id: string): Promise<string | null> {
  ws = await runSpace(ws, ref)
  const { record } = await usableRun(ws, ref)
  const set = record.inputs?.[id]
  if (!set) return null
  if (set.staging === 'copy') { const now = join(stagingDir(ws), id); return (await stat(now).catch(() => null)) ? now : inside(ws.root, `.local/inputs/${id}`) }
  const r = await resolveRef(set.ref)
  return r.state === 'ok' ? r.abs! : null
}

// ---- external outputs ------------------------------------------------------------------------

// An output's bytes on the share now, against its manifest. `quick`: sizes
// only (what a decision checks; the manifest itself is a hashed subject).
export async function checkOutput(ws: Workspace, record: RunRecord, id: string, opts: { quick?: boolean } = {}): Promise<{ status: SetObservation; detail: string }> {
  const out = record.outputs?.[id]
  if (!out) throw new RequestError(404, `output "${id}" does not exist in this run`)
  const m = await readManifest<OutputManifestFile>(ws, out.file)
  if (m.digest !== out.digest) return { status: 'changed', detail: `${out.file} is not the manifest recorded (${m.digest.slice(0, 19)}… ≠ ${out.digest.slice(0, 19)}…)` }
  const r = await resolveRef(m.ref)
  if (notReachable(r.state)) throw new ShareUnavailable(`${m.ref}: ${r.detail}`)
  if (r.state !== 'ok') return { status: 'missing', detail: `${m.ref}: ${r.detail}` }
  return compareSet(r.abs!, m.files, { quick: opts.quick, extras: true })
}

export async function verifyOutput(ws: Workspace, ref: RunRef, id: string, ctx: OpContext & { quick?: boolean }): Promise<{ record: RunRecord; status: SetObservation; detail: string }> {
  ws = await runSpace(ws, ref)
  const { record } = await usableRun(ws, ref)
  const found = await checkOutput(ws, record, id, { quick: ctx.quick })
  const r = await withLock(await lockFile(ws, ref), () => runOpLocked(ws, ref, { op: 'output.observe', output: id, status: found.status, detail: found.detail }, ctx), { what: `run ${runKey(ref)}` })
  return { record: r.record, ...found }
}

// A manifest file (an output's or an input set's, from any run record or
// copied elsewhere) checked against this host's share, without a run: what
// another PC uses to verify a delivery it received only by reference.
export async function verifyManifest(text: string, opts: { quick?: boolean } = {}): Promise<{ ref: string; digest: string; recomputed: string; status: SetObservation; detail: string }> {
  const m = JSON.parse(text) as Partial<OutputManifestFile & InputManifestFile>
  if (typeof m.ref !== 'string' || !Array.isArray(m.files) || typeof m.digest !== 'string') throw new RequestError(400, 'not an input-set or output manifest (ref, files, digest)')
  const recomputed = digestOf(m.kind === inputBody('', []).kind ? inputBody(m.ref, m.files) : outputBody(m.ref, String(m.candidate), m.inputs ?? [], m.files))
  if (recomputed !== m.digest) return { ref: m.ref, digest: m.digest, recomputed, status: 'changed', detail: 'the manifest does not match its own digest' }
  const r = await resolveRef(m.ref)
  if (notReachable(r.state)) throw new ShareUnavailable(`${m.ref}: ${r.detail}`)
  if (r.state !== 'ok') return { ref: m.ref, digest: m.digest, recomputed, status: 'missing', detail: `${m.ref}: ${r.detail}` }
  const found = await compareSet(r.abs!, m.files, { quick: opts.quick, extras: m.kind !== inputBody('', []).kind })
  return { ref: m.ref, digest: m.digest, recomputed, ...found }
}

// cluster_teamwork p2: an output another installation's result names
// (manifest.remote.outputs), checked against THIS host's share: the folder's
// own manifest must carry the digest the result names (and match its body),
// then its files. `quick` (routine views): sizes only, no hashing; explicit
// verification hashes every file. An unmounted or unknown share is
// `unavailable` — never evidence that the output is absent.
export type RemoteOutputStatus = 'verified' | 'altered' | 'missing' | 'unavailable'
export async function checkRemoteOutput(o: { ref: string; manifest: string; count: number; bytes: number }, opts: { quick?: boolean } = {}): Promise<{ status: RemoteOutputStatus; detail: string; hashed: boolean }> {
  const r = await resolveRef(o.ref).catch(e => ({ state: 'unknown-share' as const, detail: (e as Error).message, abs: undefined }))
  if (notReachable(r.state)) return { status: 'unavailable', detail: `${o.ref}: ${r.detail} (the share is not reachable here; that says nothing about the output)`, hashed: false }
  if (r.state === 'absent') return { status: 'missing', detail: `${o.ref}: ${r.detail}`, hashed: false }
  if (r.state !== 'ok' || !r.abs) return { status: 'altered', detail: `${o.ref}: ${r.detail}`, hashed: false }
  let text: string
  try { text = await readFile(join(r.abs, OUTPUT_MANIFEST), 'utf8') } catch { return { status: 'missing', detail: `${o.ref} has no ${OUTPUT_MANIFEST}: not the publication the result names`, hashed: false } }
  let v: Awaited<ReturnType<typeof verifyManifest>>
  try { v = await verifyManifest(text, { quick: opts.quick }) } catch (e) { if (e instanceof ShareUnavailable) return { status: 'unavailable', detail: `${o.ref}: ${e.message}`, hashed: false }; return { status: 'altered', detail: `${o.ref}${OUTPUT_MANIFEST}: ${(e as Error).message}`, hashed: false } }
  if (v.digest !== o.manifest) return { status: 'altered', detail: `the folder's manifest is ${v.digest.slice(0, 19)}…, the result names ${o.manifest.slice(0, 19)}…`, hashed: false }
  if (v.recomputed !== v.digest) return { status: 'altered', detail: 'the folder\'s manifest does not match its own digest', hashed: false }
  const m = JSON.parse(text) as OutputManifestFile
  if (m.files.length !== o.count || totalBytes(m.files) !== o.bytes) return { status: 'altered', detail: `the manifest lists ${m.files.length} files, ${totalBytes(m.files)} bytes; the result says ${o.count}, ${o.bytes}`, hashed: false }
  if (v.status === 'verified') return { status: 'verified', detail: `manifest ${o.manifest.slice(0, 19)}… matches; ${v.detail}`, hashed: !opts.quick }
  return { status: v.status === 'missing' ? 'missing' : 'altered', detail: v.detail, hashed: !opts.quick }
}

// ---- reading for views ----------------------------------------------------------------------

// Bounded availability for the run view, the CLI and the brief: a stat of
// each reference, no hashing, no listing of large folders.
export interface Availability { ref: string; state: ResolveState; url: string | null }
export async function availability(record: RunRecord): Promise<{ references: Availability[]; inputs: Record<string, Availability>; outputs: Record<string, Availability> }> {
  const cfg = loadShareConfig()
  const one = async (text: string): Promise<Availability> => {
    const r = await resolveRef(text, cfg).catch(() => null)
    const parsed = parseRef(text)
    return { ref: text, state: r?.state ?? 'unknown-share', url: parsed && r?.state === 'ok' ? downloadUrl(parsed, cfg) : null }
  }
  const references = await Promise.all((record.input.references ?? []).map(x => one(x.ref)))
  const inputs = Object.fromEntries(await Promise.all(Object.values(record.inputs ?? {}).map(async i => [i.id, await one(i.ref)] as const)))
  const outputs = Object.fromEntries(await Promise.all(Object.values(record.outputs ?? {}).map(async o => [o.id, await one(o.ref)] as const)))
  return { references, inputs, outputs }
}

// ---- downloads: GET api/shares/<share>/<path> ------------------------------------------------

// Serves one file of a share, streamed with byte ranges, or a folder's
// listing as JSON (bounded). Named transport metadata is hidden; user
// dotfiles are served. Nothing is loaded into memory whole.
export async function serveShare(req: IncomingMessage, res: ServerResponse, share: string, path: string, folder: boolean, inline = false): Promise<void> {
  const ref = formatRef(share, path, folder)
  if (path.split('/').some(transportMetadata)) throw new RequestError(404, 'not found')
  const r = await resolveRef(ref)
  if (r.state !== 'ok') throw new RequestError(r.state === 'unknown-share' ? 404 : r.state === 'absent' ? 404 : 503, r.detail)
  const st = await stat(r.abs!)
  if (st.isDirectory()) {
    const entries = (await readdir(r.abs!, { withFileTypes: true })).filter(e => !transportMetadata(e.name)).sort((a, b) => (a.name < b.name ? -1 : 1)).slice(0, 2000)
    const list = await Promise.all(entries.map(async e => ({ name: e.name, folder: e.isDirectory(), bytes: e.isFile() ? (await stat(join(r.abs!, e.name))).size : null })))
    if (inline) {
      // A page a person can browse (p12): files open in place, with a download beside each.
      const esc = (t: string) => t.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
      const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MiB` : `${(n / 1073741824).toFixed(2)} GiB`)
      const rows = list.map(e => { const u = encodeURIComponent(e.name); return e.folder
        ? `<tr><td><a href="${u}/?inline=1">${esc(e.name)}/</a></td><td></td><td></td></tr>`
        : `<tr><td><a href="${u}?inline=1">${esc(e.name)}</a></td><td>${size(e.bytes ?? 0)}</td><td><a href="${u}">download</a></td></tr>` }).join('')
      const { shareInlineHeaders } = await import('./boast.ts')
      res.writeHead(200, { ...shareInlineHeaders('index.html'), 'cache-control': 'no-store' })
      res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(r.ref)}</title><style>body{font:14px system-ui,sans-serif;margin:20px;color:#1f2329}td{padding:4px 14px 4px 0}a{color:#2456c8}code{background:#eef0f3;padding:2px 5px;border-radius:4px}</style><h1 style="font-size:17px"><code>${esc(r.ref)}</code></h1>${path ? '<p><a href="../?inline=1">↑ up</a></p>' : ''}<table>${rows || '<tr><td>(empty)</td></tr>'}</table>`)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ ref: r.ref, entries: list }))
    return
  }
  // Display (p12, `?inline=1`): the file's own media type, sandboxed like a
  // Boast page, revalidated on each use. Otherwise a download.
  const { sendStatic } = await import('./staticServe.ts')
  const headers = inline
    ? (await import('./boast.ts')).shareInlineHeaders(r.abs!)
    : { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${basename(r.abs!).replace(/"/g, '')}"`, 'cache-control': 'no-store' }
  await sendStatic(req, res, { file: r.abs!, size: st.size }, headers, `W/"${st.size}-${Math.floor(st.mtimeMs)}"`)
}

export const sharePaths = { staged: stagedPath }

// ---- run outputs recorded from a project command (agdev_core_redesign p9, run-output-v1) -------------
//
// A provider stores the bytes; the coordinator gives the run its output. Under the run's lock a number is reserved
// (and never reassigned: a high-water mark survives retirement) with the manifest the provider is to seal inside
// its finished folder; after the provider sealed it, the coordinator reads the folder through its share, checks
// every file against the manifest, and records outputs/<o>.json and output.publish once. The reservation lives
// on the coordinator (<area>/.local/output-reservations/), outside the run tree and the share.
//
// p10: a delivery is one *submission* across attempts: its identity covers the producing instance and run, the
// node, the provider capability, the key, the chosen inputs, the candidate, the other arguments and the file list,
// but not the attempt (the grant stays bound to the attempt that asks). The journal remembers each (node, key)
// submission with the inputs chosen first and every attempt that carried it, so a later attempt of the same node
// resumes the same upload, joins the same reservation or links the same sealed receipt; changed material under the
// same key is refused. The open attempt of the run is checked at grant, reservation and link: an earlier attempt is
// fenced here and by the run's own attempt check. Uncertain evidence (a share away, an unreadable journal or
// manifest) never retires a number, never resets the counter and is shown as such.
export interface OutputSlot {
  output: string; key: string; request: string; node: string; attempt: string | null; candidate: string; title: string
  ref: string; manifest: OutputManifestFile; created: string; expires: string
  // `expired`: past its time, the sealing not seen, within the grace in which a grant issued before expiry could
  // still finish; it no longer holds other submissions back and retires after the grace if the folder stays absent.
  state: 'reserved' | 'expired' | 'stored-unlinked' | 'linked' | 'retired'
  receipt?: string; linked?: string
  submission?: string; attempts?: string[]; uncertain?: string | null; retired?: string
}
interface Submission { node: string; key: string; submission: string; inputs: string[]; attempts: { attempt: string; at: string }[]; first: string }
// Format 1 (p9) is read as it is; p10 adds `submissions` and the slot fields above, nothing else changes.
interface SlotsFile { schema: 'ag.agdev-output-reservations.v1'; highWater: number; slots: Record<string, OutputSlot>; submissions?: Record<string, Submission> }
export const RESERVATION_TTL_MS = 15 * 60_000
// A sealing grant lives as long as its reservation (GRANT_TTL_S); a finalize that began under it gets this much more.
export const RETIRE_GRACE_MS = 30 * 60_000
const reservationsRoot = () => {
  const area = areaOf()
  if (!area) throw new RequestError(409, 'no area is known: output reservations are kept on the coordinator')
  return join(area, '.local', 'output-reservations')
}
const slotsFile = (ws: Workspace, ref: RunRef) => join(reservationsRoot(), ws.reg.id, ref.workflow, `${ref.run}.json`)
const journalUnreadable = (file: string, e: unknown) => new RequestError(503, `the output reservations of this run (${file}) cannot be read (${(e as Error).message}); nothing is numbered until it is readable`, { code: 'reservation-journal-unreadable', retryable: true })
async function readSlotsAt(file: string): Promise<SlotsFile> {
  let text: string
  try { text = await readFile(file, 'utf8') } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { schema: 'ag.agdev-output-reservations.v1', highWater: 0, slots: {} }; throw journalUnreadable(file, e) }
  try {
    const f = JSON.parse(text) as SlotsFile
    if (f?.schema !== 'ag.agdev-output-reservations.v1' || typeof f.highWater !== 'number' || typeof f.slots !== 'object') throw new Error('not a reservations journal')
    return f
  } catch (e) { throw journalUnreadable(file, e) }
}
const readSlots = (ws: Workspace, ref: RunRef) => readSlotsAt(slotsFile(ws, ref))
async function writeSlots(ws: Workspace, ref: RunRef, f: SlotsFile) {
  await mkdir(dirname(slotsFile(ws, ref)), { recursive: true })
  await atomicWrite(slotsFile(ws, ref), `${JSON.stringify(f, null, 1)}\n`)
}
const subKey = (node: string, key: string) => `${node}/${key}`
const artifactOf = (ref: string) => /\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/.exec(ref)?.[1] ?? null

// What the share says of a slot's folder now: sealed with this slot's manifest, absent (the share answers and the
// folder is not there), or unknown (share away, unreadable or another manifest): only `absent` lets a number retire.
async function sealedState(s: OutputSlot): Promise<{ state: 'sealed' | 'absent' | 'unknown'; detail: string }> {
  const r = await resolveRef(s.ref).catch(e => ({ state: 'unknown-share' as const, detail: (e as Error).message, abs: undefined }))
  if (r.state === 'absent') return { state: 'absent', detail: `${s.ref} is not on the share` }
  if (r.state !== 'ok' || !r.abs) return { state: 'unknown', detail: `${s.ref}: ${r.detail}` }
  let text: string
  try { text = await readFile(join(r.abs, OUTPUT_MANIFEST), 'utf8') } catch (e) { return { state: 'unknown', detail: `${s.ref} exists without a readable ${OUTPUT_MANIFEST} (${(e as NodeJS.ErrnoException).code ?? 'error'})` } }
  try {
    const m = JSON.parse(text) as OutputManifestFile
    return m.digest === s.manifest.digest && canonicalJson(m) === canonicalJson(s.manifest) ? { state: 'sealed', detail: 'sealed with the reserved manifest' } : { state: 'unknown', detail: `${s.ref} holds another manifest (${String(m.digest).slice(0, 19)}…)` }
  } catch { return { state: 'unknown', detail: `${s.ref}${OUTPUT_MANIFEST} is malformed` } }
}

// Expired reservations: sealed → stored-unlinked (its number kept for a later link); absent → expired, retired after
// the grace; unknown → kept as they are, with the uncertainty noted. No number is used again.
async function settleExpired(f: SlotsFile, now = Date.now()): Promise<boolean> {
  let changed = false
  for (const s of Object.values(f.slots)) {
    if ((s.state !== 'reserved' && s.state !== 'expired') || Date.parse(s.expires) > now) continue
    const seen = await sealedState(s)
    const before = JSON.stringify(s)
    if (seen.state === 'sealed') { s.state = 'stored-unlinked'; s.uncertain = null }
    else if (seen.state === 'absent') {
      if (now >= Date.parse(s.expires) + RETIRE_GRACE_MS) { s.state = 'retired'; s.retired = new Date(now).toISOString(); s.uncertain = null }
      else { s.state = 'expired'; s.uncertain = null }
    } else s.uncertain = seen.detail
    if (JSON.stringify(s) !== before) changed = true
  }
  return changed
}
// A pending reservation of this run (another key's), which a competing finalization waits for: a live one, or an
// expired one whose sealing cannot be checked now.
const holding = (s: OutputSlot) => s.state === 'reserved'
export async function pendingReservation(ws: Workspace, ref: RunRef, exceptKey?: string): Promise<OutputSlot | null> {
  const f = await readSlots(ws, ref)
  if (await settleExpired(f)) await writeSlots(ws, ref, f)
  return Object.values(f.slots).find(s => holding(s) && s.key !== exceptKey) ?? null
}
export async function outputHighWater(ws: Workspace, ref: RunRef): Promise<number> {
  return (await readSlots(ws, ref)).highWater
}

// The open attempt of the run must be the caller, and an attempt begun for one node acts for that node only.
export function checkOpenAttempt(record: RunRecord, attempt: string | null | undefined, node: string): void {
  const open = record.control.attempt
  if (!attempt || !open || open.id !== attempt) throw new RequestError(409, `attempt ${attempt ?? '(none)'} is not the open attempt of this run (${open ? `${open.id} is` : 'none is open'}); an earlier attempt writes nothing`, { code: 'attempt-stale' })
  if (open.node && open.node !== node) throw new RequestError(409, `attempt ${attempt} was begun for node "${open.node}", not "${node}"`, { code: 'grant-refused' })
}

// At grant time: the submission of (node, key) across attempts. Returns the inputs it keeps (the first choice, unless
// the caller names them) and refuses another submission under the same key.
export async function noteSubmission(ws: Workspace, ref: RunRef, o: { node: string; key: string; attempt: string; explicitInputs: string[] | null; allInputs: string[]; identity: (inputs: string[]) => Promise<string> }): Promise<{ inputs: string[]; submission: string; attempts: string[] }> {
  ws = await runSpace(ws, ref)
  return withLock(await lockFile(ws, ref), async () => {
    const { record } = await usableRun(ws, ref)
    checkOpenAttempt(record, o.attempt, o.node)
    const f = await readSlots(ws, ref)
    const k = subKey(o.node, o.key)
    const entry = f.submissions?.[k]
    const legacy = Object.values(f.slots).find(s => s.key === o.key && s.node === o.node && s.state !== 'retired')
    const inputs = [...(o.explicitInputs ?? entry?.inputs ?? legacy?.manifest.inputs ?? o.allInputs)].sort()
    const submission = await o.identity(inputs)
    if (entry && entry.submission !== submission) throw new RequestError(409, `key "${o.key}" of node ${o.node} was submitted with other files or arguments (first by ${entry.attempts[0]?.attempt ?? '?'}); give a new key for a changed delivery`, { code: 'key-conflict' })
    const at = new Date().toISOString()
    const next: Submission = entry ?? { node: o.node, key: o.key, submission, inputs, attempts: [], first: at }
    if (!next.attempts.some(a => a.attempt === o.attempt)) next.attempts.push({ attempt: o.attempt, at })
    f.submissions = { ...(f.submissions ?? {}), [k]: next }
    await writeSlots(ws, ref, f)
    return { inputs, submission, attempts: next.attempts.map(a => a.attempt) }
  }, { what: `run ${runKey(ref)}` })
}

export async function reserveOutput(ws: Workspace, ref: RunRef, o: { node: string; key: string; request: string; submission: string; candidate: string; title: string; refOf: string; files: SetFile[]; inputDigests: string[]; attempt: string }): Promise<{ slot: OutputSlot; recorded?: boolean }> {
  ws = await runSpace(ws, ref)
  const project = await projectId(ws)
  if (!project) throw new RequestError(409, 'project.yaml cannot be read; the output cannot be named')
  const inputs = [...o.inputDigests].sort()
  return withLock(await lockFile(ws, ref), async () => {
    const { record } = await usableRun(ws, ref)
    const f = await readSlots(ws, ref)
    await settleExpired(f)
    const noted = f.submissions?.[subKey(o.node, o.key)]
    if (noted && noted.submission !== o.submission) throw new RequestError(409, `key "${o.key}" of node ${o.node} names another submission; give a new key`, { code: 'key-conflict' })
    const same = Object.values(f.slots).find(s => s.key === o.key && s.node === o.node && s.state !== 'retired')
    if (same) {
      // The whole manifest and the folder it names must be the reserved ones (a p9 slot has no submission identity).
      const body = outputBody(o.refOf, o.candidate, inputs, o.files)
      if (same.ref !== o.refOf || same.manifest.digest !== digestOf(body) || (same.submission && same.submission !== o.submission)) throw new RequestError(409, `key "${o.key}" was reserved for a different submission (output ${same.output}); give a new key`, { code: 'key-conflict' })
      same.submission ??= o.submission
      if (same.state === 'linked' || record.outputs?.[same.output]) return { slot: same, recorded: true }
      checkOpenAttempt(record, o.attempt, o.node)
      if (record.nodes[o.node]?.state !== 'running') throw new RequestError(409, `node "${o.node}" is ${record.nodes[o.node]?.state ?? 'not in the run'}; the stored delivery stays unlinked (output ${same.output} is kept)`, { code: 'state' })
      same.attempts = [...new Set([...(same.attempts ?? (same.attempt ? [same.attempt] : [])), o.attempt])]
      same.attempt = o.attempt
      if (same.state === 'reserved' || same.state === 'expired') { same.state = 'reserved'; same.expires = new Date(Date.now() + RESERVATION_TTL_MS).toISOString() }
      await writeSlots(ws, ref, f)
      return { slot: same }
    }
    checkOpenAttempt(record, o.attempt, o.node)
    if (record.nodes[o.node]?.state !== 'running') throw new RequestError(409, `node "${o.node}" is ${record.nodes[o.node]?.state ?? 'not in the run'}; an output is recorded from a running node`, { code: 'state' })
    const busy = Object.values(f.slots).find(holding)
    if (busy) throw new RequestError(409, `output ${busy.output} of this run is being finalized (key ${busy.key}, until ${busy.expires}${busy.uncertain ? `; ${busy.uncertain}` : ''}); try again shortly`, { code: 'finalization-busy', retryable: true })
    const used = Object.keys(record.outputs ?? {}).map(k => Number(k.slice(1))).filter(Number.isFinite)
    const n = Math.max(f.highWater, ...used, 0) + 1
    const id = `o${n}`
    const body = outputBody(o.refOf, o.candidate, inputs, o.files)
    const manifest: OutputManifestFile = { kind: body.kind, id, ref: o.refOf, candidate: o.candidate, inputs, digest: digestOf(body), files: body.files, run: runKey(ref), project }
    const now = new Date()
    const slot: OutputSlot = { output: id, key: o.key, request: o.request, submission: o.submission, node: o.node, attempt: o.attempt, attempts: [o.attempt], candidate: o.candidate, title: o.title, ref: o.refOf, manifest, created: now.toISOString(), expires: new Date(now.getTime() + RESERVATION_TTL_MS).toISOString(), state: 'reserved' }
    f.highWater = n
    f.slots[id] = slot
    await writeSlots(ws, ref, f)
    return { slot }
  }, { what: `run ${runKey(ref)}` })
}

// The run's output for a submission (node, key) already reserved: what a later attempt links without its source.
export async function slotOf(ws: Workspace, ref: RunRef, node: string, key: string): Promise<OutputSlot | null> {
  ws = await runSpace(ws, ref)
  const f = await readSlots(ws, ref)
  return Object.values(f.slots).filter(s => s.key === key && s.node === node && s.state !== 'retired').sort((a, b) => outputNumber(b.output) - outputNumber(a.output))[0] ?? null
}
const outputNumber = (id: string) => Number(id.slice(1)) || 0

// better_curator p3: every reservation of a run, read-only (server/outputEvidence.ts): state, key, node, artifact.
export async function outputSlots(ws: Workspace, ref: RunRef): Promise<{ output: string; state: OutputSlot['state']; key: string; node: string; artifact: string | null; uncertain: string | null }[]> {
  ws = await runSpace(ws, ref)
  const f = await readSlots(ws, ref)
  return Object.values(f.slots).sort((a, b) => outputNumber(a.output) - outputNumber(b.output))
    .map(s => ({ output: s.output, state: s.state, key: s.key, node: s.node, artifact: artifactOf(s.ref), uncertain: s.uncertain ?? null }))
}

// The manifest file of a recorded output, written again only from a slot whose manifest is the recorded one.
async function repairManifest(ws: Workspace, record: RunRecord, slot: OutputSlot): Promise<boolean> {
  const out = record.outputs?.[slot.output]
  if (!out || out.digest !== slot.manifest.digest || out.ref !== slot.manifest.ref) return false
  const abs = await inside(ws.root, out.file)
  if (await stat(abs).then(() => true, () => false)) return false
  await mkdir(dirname(abs), { recursive: true })
  await atomicWrite(abs, `${JSON.stringify(slot.manifest, null, 2)}\n`)
  return true
}

// After the provider sealed: read the finished folder through its share, compare it whole with the manifest, record.
// Outside the lock the share is read and hashed; under it the slot, the run and the attempt are compared again.
export async function linkOutput(ws: Workspace, ref: RunRef, o: { output: string; key: string; receipt?: string | null }, ctx: OpContext & { attempt?: string }): Promise<{ record: RunRecord; output: string; duplicate?: boolean; later?: string[]; journal?: string }> {
  ws = await runSpace(ws, ref)
  const pre = (await readSlots(ws, ref)).slots[o.output]
  if (!pre || pre.key !== o.key) throw new RequestError(404, `no reservation ${o.output} for key ${o.key} in ${runKey(ref)}`, { code: 'not-found' })
  const r = await resolveRef(pre.ref)
  if (r.state !== 'ok') throw new RequestError(409, `${pre.ref}: ${r.detail}; the delivery and output ${o.output} are kept, link again when the share answers`, { code: notReachable(r.state) ? 'share-unavailable' : 'not-sealed', retryable: true })
  const sealed = await readFile(join(r.abs!, OUTPUT_MANIFEST), 'utf8').then(t => JSON.parse(t) as OutputManifestFile, () => null)
  if (!sealed || canonicalJson(sealed) !== canonicalJson(pre.manifest)) throw new RequestError(409, `${pre.ref} does not hold the manifest reserved for ${o.output}`, { code: 'not-sealed', retryable: true })
  const check = await compareSet(r.abs!, pre.manifest.files, { extras: true })
  if (check.status !== 'verified') throw new RequestError(409, `${pre.ref}: its files are ${check.status}: ${check.detail}`, { code: 'output-altered' })
  return withLock(await lockFile(ws, ref), async () => {
    const { record } = await usableRun(ws, ref)
    const f = await readSlots(ws, ref)
    const slot = f.slots[o.output]
    if (!slot || slot.key !== o.key || slot.manifest.digest !== pre.manifest.digest) throw new RequestError(409, `reservation ${o.output} changed meanwhile; run the command again`, { code: 'reservation-changed', retryable: true })
    const receipt = `cmd:${slot.request}`
    const later = (rec: RunRecord) => Object.values(rec.outputs ?? {}).filter(x => x.candidate === slot.candidate && outputNumber(x.id) > outputNumber(o.output)).map(x => x.id)
    const done = record.history.find(h => h.op === 'output.publish' && (h as unknown as { output?: string }).output === o.output)
    if (done || record.outputs?.[o.output]) {
      if (record.outputs?.[o.output]?.digest !== slot.manifest.digest) throw new RequestError(409, `output ${o.output} of the run is recorded with another manifest`, { code: 'output-altered' })
      await repairManifest(ws, record, slot)
      if (slot.state !== 'linked') { slot.state = 'linked'; slot.linked ??= new Date().toISOString(); slot.receipt ??= o.receipt ?? artifactOf(slot.ref) ?? undefined; await writeSlots(ws, ref, f).catch(() => {}) }
      return { record, output: o.output, duplicate: true, later: later(record) }
    }
    if (slot.state === 'retired') throw new RequestError(409, `reservation ${o.output} was retired; the delivery stays in the provider unlinked; submit again with a new key`, { code: 'reservation-retired' })
    checkOpenAttempt(record, ctx.attempt, slot.node)
    const rel = `${runFolder(ref)}/outputs/${o.output}.json`
    await mkdir(dirname(await inside(ws.root, rel)), { recursive: true })
    await atomicWrite(await inside(ws.root, rel), `${JSON.stringify(slot.manifest, null, 2)}\n`)
    const m = slot.manifest
    const input = { op: 'output.publish' as const, output: o.output, node: slot.node, title: slot.title, candidate: slot.candidate, ref: m.ref, manifest: { file: rel, digest: m.digest, count: m.files.length, bytes: totalBytes(m.files), inputs: m.inputs }, receipt, ...(ctx.attempt ? { attempt: ctx.attempt } : {}) }
    let res: { record: RunRecord }
    try {
      res = await runOpLocked(ws, ref, input, ctx)
    } catch (e) {
      // Not recorded (checked on the run itself): the run folder keeps no manifest; the sealed folder stays, unlinked.
      const now = await usableRun(ws, ref).then(x => x.record, () => null)
      if (now && !now.outputs?.[o.output]) await rm(await inside(ws.root, rel), { force: true })
      if (slot.state === 'reserved' && Date.parse(slot.expires) <= Date.now()) { slot.state = 'stored-unlinked'; await writeSlots(ws, ref, f).catch(() => {}) }
      throw e
    }
    // The run event is the commit point; a journal that cannot be written now is reconciled from it later.
    slot.state = 'linked'; slot.linked = new Date().toISOString(); slot.receipt = o.receipt ?? artifactOf(slot.ref) ?? undefined
    slot.attempts = [...new Set([...(slot.attempts ?? []), ...(ctx.attempt ? [ctx.attempt] : [])])]
    const journal = await writeSlots(ws, ref, f).then(() => 'written', e => `pending (${(e as Error).message}); agdev core command reservations --reconcile repairs it`)
    return { record: res.record, output: o.output, later: later(res.record), journal }
  }, { what: `run ${runKey(ref)}` })
}

// ---- inspection and reconciliation (p10) ------------------------------------------------------------

export interface ReservationRow { workspace: string; run: string; node: string; output: string; key: string; state: OutputSlot['state']; ageSeconds: number; artifact: string | null; attempts: string[]; uncertain: string | null; next: string }
function nextAction(s: OutputSlot, record: RunRecord | null): string {
  const open = !!record && !record.cancelled && record.nodes[s.node]?.state === 'running'
  switch (s.state) {
    case 'reserved': return s.uncertain ? `uncertain (${s.uncertain}); reconcile again once the share answers` : `being finalized until ${s.expires}`
    case 'expired': return `not sealed; retires after ${new Date(Date.parse(s.expires) + RETIRE_GRACE_MS).toISOString()} unless the provider seals it`
    case 'stored-unlinked': return open ? `link: run the same command again from the open attempt of node ${s.node} (same key ${s.key}; the source is not needed)` : `stays in the provider unlinked (artifact ${artifactOf(s.ref) ?? s.ref}); the node no longer runs, so no run event is made`
    case 'linked': return 'none'
    case 'retired': return 'none (the number is not used again)'
  }
}
// Every journal of the area; `reconcile` settles expiry (with the grace and the uncertainty rules) and aligns each slot
// with its run record (a recorded output links its slot and gets its manifest back from matching evidence); it
// never records a run event.
export async function reservations(open: (workspace: string, ref: RunRef) => Promise<{ ws: Workspace; record: RunRecord | null } | null>, o: { reconcile?: boolean } = {}): Promise<{ rows: ReservationRow[]; problems: string[] }> {
  const root = reservationsRoot()
  const rows: ReservationRow[] = [], problems: string[] = []
  const now = Date.now()
  for (const wsId of await readdir(root).catch(() => [] as string[])) {
    for (const wf of await readdir(join(root, wsId)).catch(() => [] as string[])) {
      for (const file of (await readdir(join(root, wsId, wf)).catch(() => [] as string[])).filter(x => x.endsWith('.json'))) {
        const ref = { workflow: wf, run: file.slice(0, -5) }
        const found = await open(wsId, ref).catch(e => { problems.push(`${wsId}/${wf}/${ref.run}: ${(e as Error).message}`); return null })
        let f: SlotsFile
        try { f = await readSlotsAt(join(root, wsId, wf, file)) } catch (e) { problems.push(`${wsId}/${wf}/${ref.run}: ${(e as Error).message}`); continue }
        let record = found?.record ?? null
        if (o.reconcile && found) {
          const ws = await runSpace(found.ws, ref)
          await withLock(await lockFile(ws, ref), async () => {
            record = (await usableRun(ws, ref).catch(() => null))?.record ?? null
            f = await readSlots(ws, ref)
            let changed = await settleExpired(f, now)
            for (const s of Object.values(f.slots)) {
              const out = record?.outputs?.[s.output]
              if (out && out.digest === s.manifest.digest && s.state !== 'linked') { s.state = 'linked'; s.linked ??= out.published?.at ?? new Date(now).toISOString(); changed = true }
              if (out && record) await repairManifest(ws, record, s).then(x => { if (x) problems.push(`${wsId}/${wf}/${ref.run}: ${s.output} manifest written again from the matching reservation`) })
              if (out && out.digest !== s.manifest.digest) problems.push(`${wsId}/${wf}/${ref.run}: ${s.output} is recorded with another manifest than its reservation; left as it is`)
            }
            if (changed) await writeSlots(ws, ref, f)
          }, { what: `run ${runKey(ref)}` }).catch(e => problems.push(`${wsId}/${wf}/${ref.run}: ${(e as Error).message}`))
        }
        for (const s of Object.values(f.slots)) rows.push({ workspace: wsId, run: runKey(ref), node: s.node, output: s.output, key: s.key, state: s.state, ageSeconds: Math.round((now - Date.parse(s.created)) / 1000), artifact: artifactOf(s.ref), attempts: s.attempts ?? (s.attempt ? [s.attempt] : []), uncertain: s.uncertain ?? null, next: nextAction(s, record) })
      }
    }
  }
  return { rows, problems }
}
