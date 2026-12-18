// wfe on a remote worker (project_migration p7, docs/workers.md). The worker
// keeps runs' working copies on its own disk; the coordinator keeps the
// records. This module is what `wfe` is on such a host (WFE_WORKER_AREA set,
// no registry):
//
// - `agdev core exec …` is the executor's protocol over HTTP, plus what only the
//   worker can do: materializing a run's copy from its published branches
//   before an attempt, publishing the copy after it, shipping the attempt's
//   log, and judging its own processes after a restart.
// - `agdev core share …` reads this host's shared areas (<worker area>/shares.json).
// - `agdev core challenge …` and `agdev core conversation attachments|fetch` talk to the
//   coordinator's routes directly (files are read and written on this node).
// - every other command is forwarded: the run folder and the files the
//   command names are uploaded into the coordinator's record copy, the
//   coordinator's agdev core runs it there, and the run folder comes back.
//
// <worker area>/worker.json: { "coordinator": "<service URL>", "worker": "<id>",
//   "label": "…", "tokenFile": "worker.token", "facts": { "os": "…", … } }
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { atomicWrite } from '../server/files.ts'
import { withLock } from '../server/lock.ts'
import type { StorageTask } from '../server/exec.ts'
import { git } from '../server/git.ts'
import { Gitea, loadGiteaSetting } from '../server/gitea.ts'
import { publishRun, type RepoStep } from '../server/publish.ts'
import type { Workspace } from '../server/workspace.ts'
import { WORKER_LAYOUT, workerTree } from '../server/workers.ts'
import { isFrozenRunFile, runFolder } from '../shared/run.ts'
import { safeWorkerUpdate, type WorkerUpdate } from '../shared/workerUpdate.ts'
import { codeVersion } from '../server/version.ts'
import type { InputManifestFile } from '../server/shares.ts'

export const WORKER_FILE = 'worker.json'
const LAUNCH_STALE_MS = 120_000
const LOG_CHUNK = 4 * 1024 * 1024

// `address` (bette_gui p1): this host's own name, reported so views can link to what runs here; the coordinator's workers.json may name another.
interface WorkerConfig { area: string; coordinator: string; worker: string; label: string; address: string; token: string; facts: Record<string, string> }
interface Dispatched { path: string; kind: string; initialized: boolean; branch: string | null; target: string | null; base: string | null; head: string | null; url: string | null }
interface Held { workspace: string; workflow: string; run: string; project: string; tree: string; log: string; shipped: number; pid: number | null; began: string; copy: Dispatched[] }
interface State { attempts: Record<string, Held>; claim?: { receipt: string; at: string }; offer?: unknown }

class Failure extends Error {}

export function workerArea(): string | null { return process.env.WFE_WORKER_AREA ? resolve(process.env.WFE_WORKER_AREA) : null }

function loadConfig(area: string): WorkerConfig {
  const file = join(area, WORKER_FILE)
  let raw: Record<string, unknown>
  try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { throw new Failure(`${file}: ${(e as Error).message}`) }
  const tokenFile = resolve(area, String(raw.tokenFile ?? 'worker.token'))
  const token = existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : ''
  if (typeof raw.coordinator !== 'string' || typeof raw.worker !== 'string') throw new Failure(`${file} needs "coordinator" (the WFE service URL) and "worker" (this node's id)`)
  return { area, coordinator: raw.coordinator.replace(/\/?$/, '/'), worker: raw.worker, label: typeof raw.label === 'string' ? raw.label : hostname(), address: hostname(), token, facts: (raw.facts ?? {}) as Record<string, string> }
}
const copiesRoot = (c: WorkerConfig) => join(c.area, 'copies')
const logsDir = (c: WorkerConfig) => join(c.area, '.local', 'exec', 'logs')
const stateFile = (c: WorkerConfig) => join(c.area, '.local', 'worker', 'state.json')
// The follower's state (double_layer_network p3, `agdevctl worker-host follow`): reported with every
// heartbeat; while it says `drain` a new release is built and waits for the live attempts, so nothing new is claimed.
// p10: only the allowlisted fields leave the host (an older follower wrote the error's text, which could hold a token).
function updateState(c: WorkerConfig): WorkerUpdate | null {
  try { return safeWorkerUpdate(JSON.parse(readFileSync(join(c.area, '.local', 'worker', 'update.json'), 'utf8'))) } catch { return null }
}
async function readState(c: WorkerConfig): Promise<State> {
  try { return JSON.parse(await readFile(stateFile(c), 'utf8')) as State } catch { return { attempts: {} } }
}
async function saveState(c: WorkerConfig, s: State) { await mkdir(dirname(stateFile(c)), { recursive: true }); await atomicWrite(stateFile(c), `${JSON.stringify(s, null, 2)}\n`) }
// Several `agdev core exec` processes of one worker run at once since improve_wfrun
// p4 (the executor's keeper, its claims, the ends of several attempts): the
// bookkeeping is read, changed and written under one lock, and never from a
// copy read before it. `fn` returns what to answer; the state it changed is saved.
async function mutateState<T>(c: WorkerConfig, fn: (s: State) => Promise<T> | T): Promise<T> {
  await mkdir(dirname(stateFile(c)), { recursive: true })
  return withLock(stateFile(c), async () => { const s = await readState(c); const r = await fn(s); await saveState(c, s); return r }, { what: `worker ${c.worker} state` })
}

// ---- HTTP ------------------------------------------------------------------------------

async function call(c: WorkerConfig, method: string, action: string, o: { body?: unknown; raw?: Buffer; rawFile?: string; query?: Record<string, string | string[]> } = {}): Promise<{ status: number; json?: unknown; bytes?: Buffer }> {
  const url = new URL(`api/workers/${encodeURIComponent(c.worker)}/${action}`, c.coordinator)
  for (const [k, v] of Object.entries(o.query ?? {})) for (const x of [v].flat()) url.searchParams.append(k, x)
  const headers: Record<string, string> = { authorization: `Bearer ${c.token}`, ...(process.env.AGDEV_INSTANCE_ID ? { 'x-agdev-instance': process.env.AGDEV_INSTANCE_ID } : {}) }
  let body: BodyInit | undefined
  let duplex: { duplex?: 'half' } = {}
  if (o.rawFile) { headers['content-type'] = 'application/octet-stream'; body = Readable.toWeb(createReadStream(o.rawFile)) as unknown as BodyInit; duplex = { duplex: 'half' } }
  else if (o.raw) { headers['content-type'] = 'application/octet-stream'; body = new Uint8Array(o.raw) }
  else if (o.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(o.body) }
  let res: Response
  try { res = await fetch(url, { method, headers, body, ...duplex, signal: AbortSignal.timeout(35 * 60_000) }) } catch (e) { throw new Failure(`the coordinator (${c.coordinator}) cannot be reached: ${(e as Error).message}`) }
  const type = res.headers.get('content-type') ?? ''
  if (type.startsWith('application/json')) {
    const j = await res.json() as { error?: string }
    if (res.status >= 400) throw new Failure(`coordinator ${method} ${action}: ${res.status} ${j.error ?? JSON.stringify(j)}`)
    return { status: res.status, json: j }
  }
  const bytes = Buffer.from(await res.arrayBuffer())
  if (res.status >= 400) throw new Failure(`coordinator ${method} ${action}: ${res.status} ${bytes.toString('utf8').slice(0, 300)}`)
  return { status: res.status, bytes }
}

// ---- files -------------------------------------------------------------------------------

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256')
  for await (const ch of createReadStream(file)) h.update(ch as Buffer)
  return h.digest('hex')
}
async function localManifest(tree: string, paths: string[], skip: (rel: string) => boolean): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (rel: string) => {
    const st = await stat(join(tree, rel)).catch(() => null)
    if (!st) return
    if (st.isDirectory()) { for (const e of await readdir(join(tree, rel))) if (e !== '.git') await walk(rel === '.' ? e : join(rel, e)); return }
    if (st.isFile() && !skip(rel)) out[rel.split(sep).join('/')] = await sha256File(join(tree, rel))
  }
  for (const p of paths) await walk(normalize(p))
  return out
}
function run(cmd: string, args: string[], cwd: string, input?: Buffer): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, COPYFILE_DISABLE: '1' } }) // no AppleDouble entries from a macOS tar
    const out: Buffer[] = []; let err = ''
    p.stdout.on('data', d => out.push(d)); p.stderr.on('data', d => { err += d })
    p.on('error', rej)
    p.on('close', code => res({ code: code ?? 1, stdout: Buffer.concat(out), stderr: err }))
    // A child that exits without reading closes the pipe; its exit code is the report.
    p.stdin.on('error', () => {})
    p.stdin.end(input ?? Buffer.alloc(0))
  })
}
const runKeyOf = (h: Pick<Held, 'workspace' | 'workflow' | 'run'>) => ({ workspace: h.workspace, workflow: h.workflow, run: h.run })

// Uploads the files under `paths` that differ from the record copy's (the
// run's run.json never: it is the coordinator's).
// A changed frozen file (the run's definition bundle or catalog snapshot) is
// never sent: the coordinator refuses it, since it would make the record
// unreadable. An agent's forwarded command fails with the reason; the end of
// an attempt (`frozen: 'leave'`) sends the rest and leaves the record's copy
// as it is, so the attempt still ends (double_layer_network p2).
async function upload(c: WorkerConfig, h: Pick<Held, 'workspace' | 'workflow' | 'run' | 'tree'>, paths: string[], frozen: 'refuse' | 'leave' = 'refuse') {
  const record = `${runFolder(h)}/run.json`
  const mine = await localManifest(h.tree, paths, rel => rel.split(sep).join('/') === record)
  if (!Object.keys(mine).length) return 0
  const theirs = ((await call(c, 'POST', 'manifest', { body: { ...runKeyOf(h), paths } })).json as { files: Record<string, string> }).files
  const changed = Object.keys(mine).filter(f => mine[f] !== theirs[f])
  const frozenChanged = changed.filter(f => isFrozenRunFile(h, f))
  if (frozenChanged.length && frozen === 'refuse') throw new Failure(`refused: your copy changes the run's frozen definition (${frozenChanged.join(', ')}). These files are fixed when the run is created and checked by hash; restore them (git checkout -- <file>) and change the workflow with agdev core run adjust instead`)
  if (frozenChanged.length) process.stderr.write(`agdev core: not sent, the run's frozen files changed in this copy: ${frozenChanged.join(', ')}; the record keeps its own\n`)
  const send = changed.filter(f => !frozenChanged.includes(f))
  if (!send.length) return 0
  const t = await run('tar', ['-cf', '-', ...send], h.tree)
  if (t.code !== 0) throw new Failure(`tar failed: ${t.stderr.trim()}`)
  await call(c, 'PUT', 'files', { raw: t.stdout, query: runKeyOf(h) })
  return send.length
}
// Brings the record copy's files under `paths` into this copy.
async function download(c: WorkerConfig, h: Pick<Held, 'workspace' | 'workflow' | 'run' | 'tree'>, paths: string[]) {
  const r = await call(c, 'GET', 'files', { query: { ...runKeyOf(h), path: paths } })
  if (r.status === 204 || !r.bytes?.length) return
  const t = await run('tar', ['-xf', '-'], h.tree, r.bytes)
  if (t.code !== 0) throw new Failure(`tar failed: ${t.stderr.trim()}`)
}

async function shipLog(c: WorkerConfig, id: string, h: Held): Promise<number> {
  const size = (await stat(h.log).catch(() => null))?.size ?? 0
  let at = h.shipped
  while (at < size) {
    const fh = await import('node:fs/promises').then(m => m.open(h.log, 'r'))
    const buf = Buffer.alloc(Math.min(LOG_CHUNK, size - at))
    try { await fh.read(buf, 0, buf.length, at) } finally { await fh.close() }
    try {
      const r = (await call(c, 'POST', 'log', { raw: buf, query: { attempt: id, offset: String(at) } })).json as { size: number }
      at = r.size
    } catch (e) {
      const m = /has (\d+) bytes/.exec((e as Error).message)
      if (m) { at = Number(m[1]); continue }
      throw e
    }
  }
  h.shipped = at
  return at
}

// ---- git -------------------------------------------------------------------------------------

async function gitEnv(c: WorkerConfig): Promise<Record<string, string>> {
  const file = join(c.area, 'gitea.json')
  const env = existsSync(file) ? await new Gitea(await loadGiteaSetting(file)).gitEnv() : { GIT_TERMINAL_PROMPT: '0' }
  return { ...env, ...await identityEnv(c) }
}
// A host whose user has no Git identity commits checkpoints as the worker
// (a fresh worker host could not publish at all: "Author identity unknown",
// double_layer_network p2). A configured identity is used as it is.
let identity: Record<string, string> | null = null
async function identityEnv(c: WorkerConfig): Promise<Record<string, string>> {
  if (identity) return identity
  const has = async (k: string) => (await git(c.area, ['config', '--get', k])).stdout.trim() !== ''
  const name = await has('user.name'), email = await has('user.email')
  identity = {
    ...(name ? {} : { GIT_AUTHOR_NAME: `agdev worker ${c.worker}`, GIT_COMMITTER_NAME: `agdev worker ${c.worker}` }),
    ...(email ? {} : { GIT_AUTHOR_EMAIL: `${c.worker}@agdev-worker.invalid`, GIT_COMMITTER_EMAIL: `${c.worker}@agdev-worker.invalid` }),
  }
  return identity
}
const depth = (p: string) => (p === '.' ? 0 : p.split('/').length)
async function must(dir: string, args: string[], env: Record<string, string>, what: string, timeoutMs = 600_000) {
  const r = await git(dir, args, { env, timeoutMs })
  if (r.code !== 0) throw new Failure(`${what}: ${r.stderr.trim() || r.stdout.trim()}`)
  return r.stdout.trim()
}

// Makes or advances the run's copy on this host from the branches the
// dispatch published. Only forward: a branch that went another way than its
// published commit is a preparation problem, never a reset.
async function materialize(c: WorkerConfig, tree: string, copy: Dispatched[]) {
  const env = await gitEnv(c)
  const repos = copy.filter(r => r.initialized && r.branch).sort((a, b) => depth(a.path) - depth(b.path))
  const root = repos.find(r => r.path === '.')
  if (!root?.url || !root.head) throw new Failure('the dispatch names no published root branch')
  if (!existsSync(join(tree, '.git'))) {
    const partial = `${tree}.partial`
    await rm(partial, { recursive: true, force: true })
    await mkdir(dirname(tree), { recursive: true })
    await must(dirname(tree), ['clone', '-q', '--no-checkout', root.url, partial], env, 'git clone')
    await must(partial, ['checkout', '-q', '-B', root.branch!, `origin/${root.branch}`], env, `checkout ${root.branch}`)
    await rename(partial, tree)
  }
  for (const r of repos) {
    const dir = join(tree, r.path)
    if (r.path !== '.' && !existsSync(join(dir, '.git'))) {
      const parent = repos.filter(p => p.path === '.' || r.path.startsWith(`${p.path}/`)).sort((a, b) => depth(b.path) - depth(a.path))[0]
      const rel = parent.path === '.' ? r.path : r.path.slice(parent.path.length + 1)
      await must(join(tree, parent.path), ['submodule', 'update', '--init', '--', rel], env, `submodule ${r.path}`)
    }
    await must(dir, ['fetch', '-q', 'origin', `+refs/heads/${r.branch}:refs/remotes/origin/${r.branch}`, ...(r.target ? [`+refs/heads/${r.target}:refs/remotes/origin/${r.target}`] : [])], env, `fetch ${r.path}`)
    if (!r.head) throw new Failure(`${r.path}: the dispatch published no commit of ${r.branch}`)
    if ((await git(dir, ['cat-file', '-e', `${r.head}^{commit}`])).code !== 0) throw new Failure(`${r.path}: commit ${r.head.slice(0, 12)} of ${r.branch} is not reachable from its remote`)
    const current = (await git(dir, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim()
    const local = (await git(dir, ['rev-parse', '--verify', '-q', `refs/heads/${r.branch}`])).stdout.trim()
    if (!local) { await must(dir, ['checkout', '-q', '-B', r.branch!, r.head], env, `checkout ${r.branch}`); continue }
    if (current !== r.branch) await must(dir, ['checkout', '-q', r.branch!], env, `checkout ${r.branch}`)
    if (local === r.head) continue
    if ((await git(dir, ['merge-base', '--is-ancestor', local, r.head])).code === 0) await must(dir, ['merge', '-q', '--ff-only', r.head], env, `fast-forward ${r.path}`)
    else if ((await git(dir, ['merge-base', '--is-ancestor', r.head, local])).code !== 0) throw new Failure(`${r.path}: this copy's ${r.branch} (${local.slice(0, 12)}) and the published ${r.head.slice(0, 12)} went different ways`)
  }
  const exclude = join(tree, '.git', 'info', 'exclude')
  const text = await readFile(exclude, 'utf8').catch(() => '')
  if (!text.split('\n').includes('.local/')) { await mkdir(dirname(exclude), { recursive: true }); await writeFile(exclude, `${text}${text && !text.endsWith('\n') ? '\n' : ''}.local/\n`) }
}

// Input sets staged as copies are staged here too, from this host's share,
// and checked against the recorded hashes (docs/shares.md).
async function stageInputs(c: WorkerConfig, h: Pick<Held, 'workflow' | 'run' | 'tree'>): Promise<string[]> {
  const notes: string[] = []
  const rec = JSON.parse(await readFile(join(h.tree, runFolder(h), 'run.json'), 'utf8').catch(() => '{}')) as { inputs?: Record<string, { id: string; staging: string; manifest?: { file: string } }> }
  for (const i of Object.values(rec.inputs ?? {})) {
    if (i.staging !== 'copy' || !i.manifest?.file) continue
    const m = JSON.parse(await readFile(join(h.tree, i.manifest.file), 'utf8')) as InputManifestFile
    const dest = join(h.tree, m.staged ?? `.local/inputs/${i.id}`)
    if (existsSync(join(dest, '.wfe-staged'))) continue
    const shares = await import('../server/shares.ts')
    shares.setShareArea(c.area)
    const at = await shares.resolveRef(m.ref)
    if (at.state !== 'ok' || !at.abs) throw new Failure(`input ${i.id}: ${m.ref} is ${at.state} on this host${at.detail ? ` (${at.detail})` : ''}`)
    const tmp = `${dest}.staging`
    await rm(tmp, { recursive: true, force: true })
    for (const f of m.files) {
      const from = (await stat(at.abs)).isDirectory() ? join(at.abs, ...f.path.split('/')) : at.abs
      const to = join(tmp, ...f.path.split('/'))
      await mkdir(dirname(to), { recursive: true })
      await copyFile(from, to)
      if (await sha256File(to) !== f.sha256) throw new Failure(`input ${i.id}: ${f.path} on this host's share differs from the recorded set`)
    }
    await writeFile(join(tmp, '.wfe-staged'), `${m.digest}\n`)
    await rm(dest, { recursive: true, force: true })
    await mkdir(dirname(dest), { recursive: true })
    await rename(tmp, dest)
    notes.push(`input ${i.id}: ${m.files.length} files staged and verified`)
  }
  return notes
}

// The host's own overlay of a project's local files (<area>/overlays/<project>/):
// copied into the run envelope beside the checkout, where a coordinator's run
// gets the project's declared run files (better_git_strategy p1); a copy in the
// older tree/ layout keeps them in its .local/.
async function overlay(c: WorkerConfig, project: string, tree: string) {
  const dir = join(c.area, 'overlays', project)
  if (!existsSync(dir)) return
  const into = basename(tree) === 'source' ? dirname(tree) : join(tree, '.local')
  await mkdir(into, { recursive: true })
  for (const e of await readdir(dir)) if ((await stat(join(dir, e))).isFile()) await copyFile(join(dir, e), join(into, e))
}

// ---- the executor's protocol -------------------------------------------------------------------

interface Parsed { positional: string[]; opts: Map<string, string[]>; flags: Set<string> }
const FLAGS = new Set(['json', 'lost', 'missing', 'delivered', 'undelivered'])
function parse(argv: string[]): Parsed {
  const p: Parsed = { positional: [], opts: new Map(), flags: new Set() }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s, 2)
      if (FLAGS.has(k)) { p.flags.add(k); continue }
      p.opts.set(k, [...(p.opts.get(k) ?? []), inline ?? argv[++i]])
    } else p.positional.push(a)
  }
  return p
}
const opt = (p: Parsed, k: string) => p.opts.get(k)?.at(-1)
const pidAlive = (pid: number | null) => { if (!pid) return false; try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }
const exitOf = async (log: string): Promise<{ code: number | null; signal: string | null } | null> => {
  const t = await readFile(`${log}.exit`, 'utf8').catch(() => null)
  if (t === null) return null
  const [kind, v] = t.trim().split(/\s+/)
  return kind === 'signal' ? { code: null, signal: v } : { code: Number(v), signal: null }
}

async function execCommand(c: WorkerConfig, p: Parsed): Promise<unknown> {
  const [sub, arg] = p.positional
  const s = await readState(c)
  switch (sub) {
    case 'claim': {
      // The coordination lane (improve_wfrun p4) is the coordinator's host's;
      // a remote worker serves its ordinary work in its default loop, as
      // many attempts at once as the coordinator admits (state.json is
      // changed under a lock, so several wfe processes may run at once).
      const lane = opt(p, 'lane')
      if (lane && lane !== 'default') throw new Failure(`${c.worker} is a remote worker; extra lanes ("${lane}") are served on the coordinator's host only (docs/workers.md, "Lanes")`)
      const update = updateState(c)
      if (update?.drain) return { idle: `switching to release ${update.target.slice(0, 12)} once ${update.attempts?.length ? update.attempts.join(', ') : 'the live attempts'} end; claiming nothing new` }
      const profiles = opt(p, 'profiles-json'), sessions = opt(p, 'sessions-json'), contract = opt(p, 'contract')
      const m = contract ? /^([^=]+)=([0-9a-f]{64})$/.exec(contract) : null
      const offer = { ...(profiles ? { profiles: JSON.parse(profiles) } : {}), ...(sessions ? { sessions: JSON.parse(sessions) } : {}), ...(m ? { contract: { name: m[1], sha256: m[2] } } : {}) }
      const receipt = await mutateState(c, st => { st.offer = offer; st.claim ??= { receipt: randomUUID(), at: new Date().toISOString() }; return st.claim.receipt })
      const answer = (await call(c, 'POST', 'claim', { body: { backend: opt(p, 'backend') ?? null, offer, receipt, facts: { label: c.label, root: copiesRoot(c), address: c.address, servicesRoot: join(c.area, 'services'), layout: WORKER_LAYOUT, host: c.facts } } })).json as Record<string, unknown>
      await mutateState(c, st => { delete st.claim })
      if ('idle' in answer) return answer
      const attempt = answer.attempt as { id: string; log: string | null }
      const ref = answer.ref as { workflow: string; run: string }
      const ws = (answer.workspace as { id: string; project: string })
      const h: Held = { workspace: ws.id, workflow: ref.workflow, run: ref.run, project: ws.project, tree: workerTree(copiesRoot(c), ws.id, ref), log: join(logsDir(c), `${attempt.id}.jsonl`), shipped: 0, pid: null, began: new Date().toISOString(), copy: (answer.copy ?? []) as Dispatched[] }
      try {
        await materialize(c, h.tree, h.copy)
        await download(c, h, [runFolder(ref)])
        await stageInputs(c, h)
        await overlay(c, ws.project, h.tree)
      } catch (e) {
        // Nothing ran: the attempt ends interrupted (the run is held with the
        // reason) and its checkpoint has nothing of this host to publish.
        const why = `preparation on ${c.worker} failed: ${(e as Error).message}`
        const r = await call(c, 'POST', 'finished', { body: { attempt: attempt.id, code: 127, interrupted: why } }).then(x => x.json as { checkpoint?: { id: number; mode: string } | null }).catch(() => null)
        if (r?.checkpoint?.mode === 'worker') await call(c, 'POST', 'checkpoint', { body: { id: r.checkpoint.id, state: 'nothing', steps: [] } }).catch(() => null)
        return { idle: why }
      }
      await mutateState(c, st => { st.attempts[attempt.id] = h })
      await mkdir(dirname(h.log), { recursive: true })
      return { ...answer, cwd: h.tree, attempt: { ...attempt, log: h.log } }
    }
    case 'started': {
      await call(c, 'POST', 'started', { body: { attempt: arg, pid: Number(opt(p, 'pid')) } })
      await mutateState(c, st => { if (st.attempts[arg]) st.attempts[arg].pid = Number(opt(p, 'pid')) })
      return { ok: true }
    }
    case 'finished': {
      const code = opt(p, 'exit-code') !== undefined ? Number(opt(p, 'exit-code')) : null
      return finish(c, s, arg, { code, signal: opt(p, 'signal') ?? null, lost: p.flags.has('lost'), interrupted: opt(p, 'interrupted'), attached: opt(p, 'attached'), kind: opt(p, 'kind') })
    }
    case 'session': return (await call(c, 'POST', 'session', { body: { attempt: arg, ...(opt(p, 'attached') ? { attached: opt(p, 'attached') } : { missing: opt(p, 'detail') ?? '' }) } })).json
    case 'context': return (await call(c, 'POST', 'context', { body: { attempt: arg, delivered: p.flags.has('delivered'), detail: opt(p, 'detail') } })).json
    case 'stops': return (await call(c, 'GET', 'stops')).json
    // fixes/stall p5: durable managed processes and their results, to the coordinator; it answers acks and stops.
    case 'process-sync': return (await call(c, 'POST', 'processes', { body: JSON.parse(opt(p, 'report-json') ?? '{}') })).json
    case 'storage-tick': return storageTick(c, s)
    case 'heartbeat': {
      // --facts-json (improve_wfrun p4): the executor's measured load joins this host's facts.
      let extra: Record<string, unknown> = {}
      try { extra = JSON.parse(opt(p, 'facts-json') ?? '{}') as Record<string, unknown> } catch { extra = {} }
      const beat = await call(c, 'POST', 'heartbeat', { body: { pid: Number(opt(p, 'pid')) || process.pid, detail: opt(p, 'detail') ?? '', offer: s.offer, facts: { label: c.label, root: copiesRoot(c), address: c.address, servicesRoot: join(c.area, 'services'), layout: WORKER_LAYOUT, host: c.facts, release: codeVersion().release?.agdevworld ?? null, update: updateState(c), transfer: 'v1', ...extra } } }) // transfer (ch-0012 p3): this release publishes and takes up transfers
      // Logs are shipped outside the lock (it can take a while); each offset
      // is then recorded against the state as it is now.
      for (const [id, h] of Object.entries(s.attempts)) {
        const at = await shipLog(c, id, h).catch(() => null)
        if (at !== null) await mutateState(c, st => { if (st.attempts[id]) st.attempts[id].shipped = Math.max(st.attempts[id].shipped, at) })
      }
      if ((beat.json as { storageTasks?: number }).storageTasks) startStorageTick(c)
      // fixes/stall p6: guarded cleanup repairs the coordinator asks this worker to carry out (none from an older one).
      return { ok: true, cleanups: (beat.json as { cleanups?: unknown[] }).cleanups ?? [], presentations: (beat.json as { presentations?: unknown }).presentations ?? { starts: [], stops: [] } }
    }
    // fixes/stall p7: a native opening's frozen bundle, extracted into --dest (the keeper verifies every file after).
    case 'present-bundle': {
      const dest = opt(p, 'dest'), receipt = opt(p, 'receipt')
      if (!dest || !receipt) throw new Failure('present-bundle --receipt <opening> --dest <dir>')
      const got = await call(c, 'GET', 'present-bundle', { query: { receipt } })
      const x = await run('tar', ['-xf', '-', '-C', dest], dest, got.bytes ?? Buffer.alloc(0))
      if (x.code !== 0) throw new Failure(`tar failed: ${x.stderr.trim()}`)
      return { ok: true }
    }
    // Project services (fixes/project-services, docs/services.md): this
    // node asks what it should run, brings its services there and says what it left.
    case 'services': {
      const { reconcileServices } = await import('../server/serviceHost.ts')
      // `env`: the cluster's service environment (save_load p2); a coordinator of an older release sends none.
      // `trials` (service_needs p2): the tried services this node holds; each is marked and run beside the live ones.
      const { services: live, trials, env: clusterEnv, secrets } = (await call(c, 'GET', 'services')).json as { services: import('../shared/services.ts').DesiredService[]; trials?: import('../shared/services.ts').DesiredService[]; env?: Record<string, string>; secrets?: Record<string, Record<string, string>> }
      const wanted = [...live.filter(d => !d.trial), ...(trials ?? []).filter(d => d.trial)]
      const file = join(c.area, 'gitea.json')
      const own = existsSync(file) ? new Gitea(await loadGiteaSetting(file)) : null
      const lines: string[] = []
      const services = await reconcileServices(wanted, { root: join(c.area, 'services'), gitEnv: () => gitEnv(c), urlOf: d => own ? own.cloneUrl(d.repository.owner, d.repository.name) : d.repository.url, env: clusterEnv ?? {}, secrets: secrets ?? {}, log: m => lines.push(m) })
      await call(c, 'POST', 'services', { body: { services } })
      return { ok: true, services, log: lines }
    }
    case 'reconcile': return { ok: true, notes: await reconcile(c, s, p.opts.get('holding') ?? []) }
    case 'adopt': {
      const due = (await call(c, 'GET', 'due')).json as { attempts: { id: string; pid: number | null; state: string; lane?: string | null }[] }
      return due.attempts.filter(a => a.state === 'running' && pidAlive(a.pid) && s.attempts[a.id]).map(a => ({ id: a.id, pid: a.pid, log: s.attempts[a.id].log, lane: a.lane ?? 'default' }))
    }
    case 'status': case 'workers': return (await fetch(new URL('api/workers', c.coordinator)).then(r => r.json()))
    case 'processes': {
      const { processesView } = await import('./processes.ts')
      const w = (await fetch(new URL('api/workers', c.coordinator)).then(r => r.json())) as { workers?: unknown[] }
      return processesView((w.workers ?? []) as never, p.positional[1])
    }
  }
  throw new Failure('agdev core exec claim|started|session|context|finished|stops|heartbeat|reconcile|adopt|services|status|processes (on a worker)')
}

// ---- this worker's copies of deleted runs (fixes/longtask_board p3, docs/storage.md) ------------

// Work the heartbeat must not wait for: one process at a time (its lock), started
// when the coordinator says tasks are due.
function startStorageTick(c: WorkerConfig) {
  const lock = join(c.area, '.local', 'worker', 'storage-tick.pid')
  try { const pid = Number(readFileSync(lock, 'utf8')); if (pid && pidAlive(pid)) return } catch { /* none running */ }
  const p = spawn(process.execPath, [process.argv[1], 'exec', 'storage-tick'], { detached: true, stdio: 'ignore', env: process.env })
  p.on('error', () => null)
  if (p.pid) { mkdirSync(dirname(lock), { recursive: true }); writeFileSync(lock, String(p.pid)) }
  p.unref()
}

// One pass over the tasks: each removes this worker's copy of a deleted run. A
// copy with an open attempt here is refused (the task stays and is tried again);
// a task of another action (an older release's) is reported and touches nothing.
async function storageTick(c: WorkerConfig, s: State): Promise<unknown> {
  const { tasks } = (await call(c, 'GET', 'storage-tasks')).json as { tasks: StorageTask[] }
  const done: string[] = []
  for (const t of tasks) {
    const body = { workspace: t.workspace, workflow: t.workflow, run: t.run }
    const tree = workerTree(copiesRoot(c), t.workspace, t)
    try {
      const jobs = t.action === 'remove' ? await openJobsOf(c, t) : []
      if (Object.values(s.attempts).some(h => h.workspace === t.workspace && h.workflow === t.workflow && h.run === t.run)) {
        await call(c, 'POST', 'storage-report', { body: { ...body, state: 'refused', detail: 'an attempt of this run is open here' } })
      } else if (jobs.length) {
        // fixes/stall p5: a deleted run's durable jobs are asked to stop first; the copy goes at a later tick.
        await call(c, 'POST', 'storage-report', { body: { ...body, state: 'refused', detail: `managed process(es) ${jobs.join(', ')} of this run are not ended here; asked to stop` } })
      } else if (t.action !== 'remove') {
        await call(c, 'POST', 'storage-report', { body: { ...body, state: 'ignored', detail: `unknown action ${t.action}` } })
      } else {
        await rm(dirname(tree), { recursive: true, force: true })
        await call(c, 'POST', 'storage-report', { body: { ...body, state: 'removed' } })
      }
      done.push(`${t.action} ${t.workflow}/${t.run}`)
    } catch (e) { done.push(`${t.action} ${t.workflow}/${t.run} failed: ${(e as Error).message}`) }
  }
  return { ok: true, done }
}

// fixes/stall p5: the durable managed processes of a run that are not ended on this worker; each is asked to stop
// (its supervisor carries it out; agautolab/procsup.py). Their outputs live outside the copy, in the job's folder.
async function openJobsOf(c: WorkerConfig, t: { workspace: string; workflow: string; run: string }): Promise<string[]> {
  const root = join(c.area, '.local', 'procs')
  const out: string[] = []
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith('mp-')) continue
    const rec = await readFile(join(root, name, 'record.json'), 'utf8').then(x => JSON.parse(x) as { state?: string; scope?: string; owner?: { workspace?: string; workflow?: string; run?: string } }).catch(() => null)
    if (!rec || rec.state === 'ended' || rec.scope !== 'durable' || rec.owner?.workspace !== t.workspace || rec.owner?.workflow !== t.workflow || rec.owner?.run !== t.run) continue
    const stop = join(root, name, 'control', 'stop.json')
    if (!existsSync(stop)) await atomicWrite(stop, JSON.stringify({ reason: 'run-deleted', at: new Date().toISOString() }))
    out.push(name)
  }
  return out
}

// What this worker holds of an attempt it has no bookkeeping for (its state
// was lost, or the claim's answer never arrived): the copy on disk, if any,
// with every repository on the run's branch.
async function heldFrom(c: WorkerConfig, a: { id: string; workspace: string; workflow: string; run: string; pid: number | null; began: string }): Promise<Held | null> {
  const tree = workerTree(copiesRoot(c), a.workspace, a)
  if (!existsSync(join(tree, '.git'))) return null
  const branch = (await git(tree, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim()
  if (!branch) return null
  const subs = (await git(tree, ['submodule', 'status', '--recursive'])).stdout.split('\n').map(l => l.trim().split(/\s+/)[1]).filter(Boolean)
  const copy: Dispatched[] = []
  for (const path of ['.', ...subs]) {
    if ((await git(join(tree, path), ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim() === branch) copy.push({ path, kind: path === '.' ? 'root' : 'submodule', initialized: true, branch, target: null, base: null, head: null, url: null })
  }
  return { workspace: a.workspace, workflow: a.workflow, run: a.run, project: '', tree, log: join(logsDir(c), `${a.id}.jsonl`), shipped: 0, pid: a.pid, began: a.began, copy }
}

// The end of an attempt: the rest of its log, its run folder, the end
// report, then the checkpoint the worker publishes from its copy. Without a
// copy here there is nothing of this host to publish, and the checkpoint
// says so.
async function finish(c: WorkerConfig, s: State, id: string, exit: { code: number | null; signal: string | null; lost?: boolean; interrupted?: string; attached?: string; kind?: string }) {
  const h = s.attempts[id]
  if (h) {
    const at = await shipLog(c, id, h).catch(() => null)
    if (at !== null) await mutateState(c, st => { if (st.attempts[id]) st.attempts[id].shipped = Math.max(st.attempts[id].shipped, at) })
    await upload(c, h, [runFolder(h)], 'leave')
  }
  const r = (await call(c, 'POST', 'finished', { body: { attempt: id, ...exit } })).json as { outcome: string; checkpoint: { id: number; mode: string; state: string } | null; resumeJob: unknown }
  let checkpoint = r.checkpoint
  if (checkpoint?.mode === 'worker' && !['published', 'nothing'].includes(checkpoint.state)) {
    checkpoint = h ? await publish(c, h, checkpoint as never) : (await call(c, 'POST', 'checkpoint', { body: { id: checkpoint.id, state: 'nothing', steps: [], error: `${c.worker} holds no copy of this attempt` } })).json as typeof checkpoint
  }
  if (h && (!checkpoint || ['published', 'nothing'].includes(checkpoint.state))) await mutateState(c, st => { delete st.attempts[id] })
  return { ok: true, ...r, checkpoint }
}

// Publishes this copy's run branches with the record as the coordinator has
// it now, and reports the steps.
async function publish(c: WorkerConfig, h: Held, cp: { id: number; kind: string; steps: string | RepoStep[] }) {
  await download(c, h, [runFolder(h)])
  const targets = Object.fromEntries(h.copy.filter(r => r.initialized && r.branch).map(r => [r.path, r.branch!]))
  const previous = (typeof cp.steps === 'string' ? JSON.parse(cp.steps) : cp.steps) as RepoStep[]
  const result = await publishRun({ root: h.tree } as Workspace, `${h.workflow}/${h.run}: ${cp.kind}`, previous, await gitEnv(c), targets, f => f())
    .catch(e => ({ state: 'failed' as const, steps: previous, error: (e as Error).message }))
  return (await call(c, 'POST', 'checkpoint', { body: { id: cp.id, ...result } })).json as { id: number; mode: string; state: string }
}

// After a restart, and every minute: this worker's open attempts whose
// process is gone are ended with what the process left (its exit file), or
// as lost; a launch that never registered is lost after two minutes.
// Checkpoints still owed are published again.
async function reconcile(c: WorkerConfig, s: State, holding: string[]): Promise<string[]> {
  const notes: string[] = []
  const due = (await call(c, 'GET', 'due')).json as { attempts: { id: string; workspace: string; workflow: string; run: string; pid: number | null; state: string; began: string }[]; checkpoints: { id: number; attempt: string; workspace: string; workflow: string; run: string; kind: string; steps: string; state: string }[] }
  for (const a of due.attempts) {
    if (holding.includes(a.id)) continue
    // A claim whose answer never arrived holds no state here: an attempt of
    // this worker that was never registered (launching) is gone after the
    // launch window; its copy, if one was made, is found on disk.
    if (!s.attempts[a.id] && a.state !== 'launching') { const found = await heldFrom(c, a); if (found) { s.attempts[a.id] = found; await mutateState(c, st => { st.attempts[a.id] ??= found }) } }
    const h = s.attempts[a.id]
    const pid = a.pid ?? h?.pid ?? null
    if (a.state === 'launching' ? Date.now() - Date.parse(a.began) < LAUNCH_STALE_MS : pidAlive(pid)) continue
    const exit = h ? await exitOf(h.log) : null
    const r = await finish(c, s, a.id, exit ?? { code: null, signal: null, lost: true }).catch(e => ({ outcome: `not recorded: ${(e as Error).message}` }))
    notes.push(`attempt ${a.id}: process gone; recorded ${(r as { outcome: string }).outcome}`)
  }
  // Ends recorded above may have added checkpoints: read them again.
  for (const cp of ((await call(c, 'GET', 'due')).json as typeof due).checkpoints) {
    const h = s.attempts[cp.attempt] ?? await heldFrom(c, { id: cp.attempt, workspace: cp.workspace, workflow: cp.workflow, run: cp.run, pid: null, began: '' })
    const r = h ? await publish(c, h, cp).catch(e => ({ state: `failed: ${(e as Error).message}` }))
      : (await call(c, 'POST', 'checkpoint', { body: { id: cp.id, state: 'nothing', steps: [], error: `${c.worker} holds no copy of this attempt` } })).json as { state: string }
    if (['published', 'nothing'].includes(r.state)) { delete s.attempts[cp.attempt]; await mutateState(c, st => { delete st.attempts[cp.attempt] }) }
    notes.push(`checkpoint ${cp.id}: ${r.state}`)
  }
  return notes
}

// ---- forwarding ---------------------------------------------------------------------------

// The run a command concerns: the copy the current directory is in, or the
// attempt the process belongs to.
async function runContext(c: WorkerConfig): Promise<(Pick<Held, 'workspace' | 'workflow' | 'run' | 'tree'> & { rel: string }) | null> {
  const root = copiesRoot(c)
  const here = resolve(process.cwd())
  const rel = relative(root, here)
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    const [workspace, workflow, run, t, ...rest] = rel.split(sep)
    if (workspace && workflow && run && (t === 'source' || t === 'tree')) return { workspace, workflow, run, tree: join(root, workspace, workflow, run, t), rel: rest.join('/') || '.' }
  }
  const attempt = process.env.WFE_ATTEMPT
  const h = attempt ? (await readState(c)).attempts[attempt] : undefined
  return h ? { ...runKeyOf(h), tree: h.tree, rel: '.' } : null
}

const PATH_OPTIONS = new Set(['file', 'from', 'original', 'document', 'subject', 'request', 'draft', 'manifest', 'out', 'dir', 'source', 'review']) // source, review: agdev core present register (fix5)
const looksLikePath = (v: string) => v.includes('/') || v.startsWith('.') || /\.[A-Za-z0-9]{1,8}$/.test(v)

export async function forward(c: WorkerConfig, argv: string[]): Promise<number> {
  const r = await forwardCaptured(c, argv, null)
  process.stdout.write(r.stdout)
  process.stderr.write(r.stderr)
  return r.code
}
// agdev_core_redesign p9: a project command's coordinator step from this worker (agdev core command …), its answer kept.
export async function coordinatorCommand(argv: string[], stdin: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return forwardCaptured(loadConfig(workerArea()!), argv, stdin)
}
async function forwardCaptured(c: WorkerConfig, argv: string[], given: string | null): Promise<{ code: number; stdout: string; stderr: string }> {
  const ctx = await runContext(c)
  const paths: string[] = []
  let stdin: string | null = given
  const out: (string | { tree: string })[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const prev = i > 0 && argv[i - 1].startsWith('--') ? argv[i - 1].slice(2).split('=')[0] : null
    if (a === '-' ) { stdin ??= readFileSync(0, 'utf8'); out.push(a); continue }
    if (prev === 'run-profile') { out.push(a); continue } // agdev_core_redesign p12: a profile name, never a path (even "x.y" beside such a file)
    if (!ctx || a.startsWith('-') || !(looksLikePath(a) || (prev && PATH_OPTIONS.has(prev)))) { out.push(a); continue }
    const abs = resolve(a)
    if (!existsSync(abs)) { out.push(a); continue }
    const rel = relative(ctx.tree, abs)
    if (!rel.startsWith('..') && !isAbsolute(rel)) { paths.push(rel || '.'); out.push(isAbsolute(a) ? { tree: rel || '.' } : a); continue }
    // Outside the copy: carried into the record copy's .local/wfe-forward/.
    const into = join('.local', 'wfe-forward', randomUUID(), abs.split(sep).pop()!)
    const st = await stat(abs)
    await mkdir(dirname(join(ctx.tree, into)), { recursive: true })
    if (st.isDirectory()) { const t = await run('cp', ['-R', abs, join(ctx.tree, into)], ctx.tree); if (t.code !== 0) throw new Failure(`cannot carry ${a}: ${t.stderr}`) }
    else await copyFile(abs, join(ctx.tree, into))
    paths.push(into)
    out.push({ tree: into })
  }
  if (ctx) await upload(c, ctx, [runFolder(ctx), ...paths])
  const r = (await call(c, 'POST', 'cli', { body: { argv: out, ...(ctx ? { workspace: ctx.workspace, workflow: ctx.workflow, run: ctx.run, rel: ctx.rel } : {}), attempt: process.env.WFE_ATTEMPT ?? null, stdin } })).json as { code: number; stdout: string; stderr: string; root: string | null }
  const fix = (t: string) => (r.root && ctx ? t.split(r.root).join(ctx.tree) : t)
  let stderr = fix(r.stderr)
  if (ctx) {
    await download(c, ctx, [runFolder(ctx)]).catch(e => { stderr += `agdev core (worker ${c.worker}): the record could not be brought back into this copy: ${(e as Error).message}\n` })
    await stageInputs(c, ctx).catch(e => { stderr += `agdev core (worker ${c.worker}): ${(e as Error).message}\n` })
  }
  return { code: r.code, stdout: fix(r.stdout), stderr }
}

// ---- the person's requests while the coordinator cannot be reached (ensure_notification p4) ---------
//
// `agdev core person request add|close --receipt …` from this worker is forwarded as every command is. When the
// coordinator cannot be reached, the operation is kept here (<worker area>/.local/person-requests-outbox/), with the
// worker, coordinator, run, attempt, original actor and order, across restarts. It is delivered through the worker's
// own route (`POST api/workers/<id>/person-requests`), in order and by receipt: the coordinator checks the worker, the
// attempt (an operation queued after its attempt ended is refused) and the receipt (a lost answer returns the first
// record; another obligation under the same receipt is refused), applies them in order, and only then does its view
// show the result. Only these two operations are kept; nothing else is queued, approved or granted here.
// pending → registered | settled (the coordinator had it already) | refused (to maintenance, with the original entry).
const OUTBOX = (c: WorkerConfig) => join(c.area, '.local', 'person-requests-outbox')
let queued = 0
interface OutboxEntry { op: 'add' | 'close'; receipt: string; body: Record<string, unknown>; worker: string; coordinator: string; run: { workspace: string; workflow: string; run: string } | null; attempt: string | null; actor: string | null; queuedAt: string; seq: number }
function personOp(argv: string[]): { op: 'add' | 'close'; p: Parsed } | null {
  const words = argv.filter(a => !a.startsWith('-'))
  if (words[0] !== 'person' || words[1] !== 'request' || (words[2] !== 'add' && words[2] !== 'close')) return null
  return { op: words[2], p: parse(argv.slice(argv.indexOf('person') + 1)) }
}
function outboxNames(c: WorkerConfig): string[] { try { return readdirSync(OUTBOX(c)).filter(n => n.endsWith('.json')).sort() } catch { return [] } }
async function queuePersonOp(c: WorkerConfig, op: 'add' | 'close', p: Parsed): Promise<OutboxEntry> {
  const receipt = opt(p, 'receipt')
  if (!receipt) throw new Failure('the coordinator cannot be reached; give --receipt to keep this registration until it answers')
  const many = (k: string) => p.opts.get(k) ?? []
  const body: Record<string, unknown> = op === 'add'
    ? { ...(opt(p, 'id') ? { id: opt(p, 'id') } : {}), text: opt(p, 'text'), why: opt(p, 'why'), needs: opt(p, 'needs'), project: opt(p, 'project'), url: opt(p, 'url'), blocks: many('block'), evidence: many('evidence'), basis: opt(p, 'basis'), origin: opt(p, 'origin'), doneWhen: opt(p, 'done-when') }
    : { id: p.positional[2], outcome: opt(p, 'outcome'), evidence: opt(p, 'evidence') }
  const ctx = await runContext(c).catch(() => null)
  const e: OutboxEntry = { op, receipt, body, worker: c.worker, coordinator: c.coordinator, run: ctx ? { workspace: ctx.workspace, workflow: ctx.workflow, run: ctx.run } : null, attempt: process.env.WFE_ATTEMPT ?? null, actor: opt(p, 'by') ?? process.env.WFE_ATTEMPT_AGENT ?? null, queuedAt: new Date().toISOString(), seq: ++queued }
  await mkdir(OUTBOX(c), { recursive: true })
  const name = `${e.queuedAt.replace(/[:.]/g, '-')}-${String(process.pid).padStart(7, '0')}-${String(e.seq).padStart(4, '0')}-${op}-${createHash('sha256').update(receipt).digest('hex').slice(0, 8)}.json`
  await atomicWrite(join(OUTBOX(c), name), `${JSON.stringify(e, null, 1)}\n`)
  return e
}
// Deliver what is kept, oldest first. A failed delivery keeps everything (retried by the next command on this worker).
export async function drainPersonOutbox(c: WorkerConfig): Promise<{ delivered: number; refused: number; pending: number; error: string | null }> {
  const names = outboxNames(c)
  if (!names.length) return { delivered: 0, refused: 0, pending: 0, error: null }
  const entries = names.map(n => { try { return { n, e: JSON.parse(readFileSync(join(OUTBOX(c), n), 'utf8')) as OutboxEntry } } catch { return { n, e: null } } })
  const move = async (n: string, to: 'done' | 'refused', why: string) => {
    await mkdir(join(OUTBOX(c), to), { recursive: true })
    await rename(join(OUTBOX(c), n), join(OUTBOX(c), to, n))
    await writeFile(join(OUTBOX(c), to, `${n}.outcome`), `${new Date().toISOString()} ${why}\n`)
  }
  for (const x of entries) if (!x.e) await move(x.n, 'refused', 'unreadable entry')
  const good = entries.filter((x): x is { n: string; e: OutboxEntry } => !!x.e)
  let res: Response
  try {
    res = await fetch(new URL(`api/workers/${encodeURIComponent(c.worker)}/person-requests`, c.coordinator), { method: 'POST', headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json', ...(process.env.AGDEV_INSTANCE_ID ? { 'x-agdev-instance': process.env.AGDEV_INSTANCE_ID } : {}) }, body: JSON.stringify({ entries: good.map(x => x.e) }), signal: AbortSignal.timeout(15_000) })
  } catch (e) { return { delivered: 0, refused: 0, pending: good.length, error: `the coordinator cannot be reached: ${(e as Error).message}` } }
  const j = await res.json().catch(() => ({})) as { results?: { receipt: string; outcome: 'registered' | 'settled' | 'refused'; id?: string; reason?: string }[]; error?: string }
  if (!res.ok || !Array.isArray(j.results)) return { delivered: 0, refused: 0, pending: good.length, error: `${res.status} ${j.error ?? 'no results'}${res.status === 404 ? ' (the coordinator does not take queued requests yet)' : ''}` }
  let delivered = 0, refused = 0
  for (const [i, r] of j.results.entries()) {
    const x = good[i]
    if (!x || r.receipt !== x.e.receipt) break // answered out of order: keep the rest for the next delivery
    if (r.outcome === 'refused') { await move(x.n, 'refused', `${r.reason ?? 'refused'}`); refused++ }
    else { await move(x.n, 'done', `${r.outcome} ${r.id ?? ''}`); delivered++ }
  }
  return { delivered, refused, pending: outboxNames(c).length, error: null }
}
export function personOutboxState(c: WorkerConfig): { pending: string[]; refused: string[]; done: number } {
  const list = (d: string) => { try { return readdirSync(join(OUTBOX(c), d)).filter(n => n.endsWith('.json')) } catch { return [] } }
  return { pending: outboxNames(c), refused: list('refused'), done: list('done').length }
}

// ---- entry ----------------------------------------------------------------------------------

export async function remoteMain(argv: string[], local: (argv: string[]) => Promise<number>): Promise<number> {
  const area = workerArea()!
  let c: WorkerConfig
  try { c = loadConfig(area) } catch (e) { console.error(`agdev core (worker): ${(e as Error).message}`); return 2 }
  process.env.WFE_AREA = area
  const cmd = argv.find(a => !a.startsWith('-'))
  // ensure_notification p4: kept registrations go first (in order), whenever any command runs here
  if (outboxNames(c).length) {
    const d = await drainPersonOutbox(c).catch(e => ({ delivered: 0, refused: 0, pending: -1, error: (e as Error).message }))
    if (d.delivered || d.refused) console.error(`agdev core (worker ${c.worker}): kept person requests delivered: ${d.delivered} registered or settled, ${d.refused} refused (to maintenance)${d.pending ? `, ${d.pending} still kept` : ''}`)
  }
  try {
    const pop = personOp(argv)
    if (pop) {
      // an earlier kept operation is still owed: this one queues behind it (order), then everything is delivered
      if (outboxNames(c).length) {
        const e = await queuePersonOp(c, pop.op, pop.p)
        const d = await drainPersonOutbox(c)
        console.log(d.error ? `Kept on worker ${c.worker} behind earlier operations (${d.error}): Person: pending ${e.receipt}` : `Delivered with the earlier kept operations: ${d.delivered} registered or settled, ${d.refused} refused${d.pending ? `, ${d.pending} still kept` : ''}`)
        return 0
      }
      try { return await forward(c, argv) }
      catch (err) {
        if (!(err instanceof Failure) || !/cannot be reached/.test(err.message)) throw err
        const e = await queuePersonOp(c, pop.op, pop.p)
        console.log(`The coordinator cannot be reached: kept on worker ${c.worker} (${OUTBOX(c)}); delivered in order, once by its receipt, when it answers. Declare it as: Person: pending ${e.receipt}`)
        return 0
      }
    }
    if (cmd === 'share') return await local(argv)
    // fixes/stall p5: managed processes run on this worker; their run records are the coordinator's (cmd-process.ts asks it).
    if (cmd === 'process') return await local(argv)
    // Challenges (challenge p3) go to the coordinator's HTTP routes from
    // here: the files a write names are read on this node and `--out`
    // writes on this node, never in the coordinator's copy.
    if (cmd === 'challenge') { process.env.WFE_SERVICE ??= c.coordinator; return await local(argv) }
    // A message's files (p19) likewise: read from this node's share when it
    // mounts it, else downloaded; written on this node.
    const sub = argv.filter(a => !a.startsWith('-'))[1]
    if ((cmd === 'conversation' || cmd === 'discussion') && (sub === 'attachments' || sub === 'fetch')) { process.env.WFE_SERVICE ??= c.coordinator; return await local(argv) }
    if (cmd === 'exec') {
      const p = parse(argv.slice(argv.indexOf('exec') + 1))
      console.log(JSON.stringify(await execCommand(c, p), null, 2))
      return 0
    }
    if (cmd === 'worker') {
      const s = await readState(c)
      console.log(JSON.stringify({ worker: c.worker, coordinator: c.coordinator, area, copies: copiesRoot(c), attempts: s.attempts, personRequests: personOutboxState(c) }, null, 2))
      return 0
    }
    if (cmd === 'services' && sub === 'secret') throw new Failure('agdev core services secret is for the owner on the coordinator\'s host: a secret is not set or listed from a worker')
    return await forward(c, argv)
  } catch (e) {
    if (e instanceof Failure) {
      if (argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: e.message }))
      console.error(`agdev core (worker ${c.worker}): ${e.message}`)
      return 1
    }
    throw e
  }
}
