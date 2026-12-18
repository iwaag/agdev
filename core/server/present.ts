// Serving instances of presentations on this host (p7, docs/presentations.md).
//
// What is durable evidence lives in run.json (shared/run.ts: registration
// and the lifecycle facts this host observed). What is a fact of this host
// lives here, in <area>/.local/present/present.sqlite: which instance serves
// which presentation, its process and the process's start signature, its
// port, bind address and owner token, and its log. Nothing here is copied
// into a tracked file; run.json names an instance by its id.
//
// An instance runs in a session of its own (detached), so the process group
// of the attempt that started it can be ended without ending it. Nothing
// restarts by itself: start, status, stop and reconcile are explicit.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { DatabaseSync as ReadDb } from 'node:sqlite'
import { canonicalJson } from '../shared/canonical.ts'
import { isNative, isOpen, runKey, runUid, type Observation, type Presentation, type PresentationClosure, type PresentationOpening, type RunRecord, type RunRef } from '../shared/run.ts'
import { loadRegistry, recordedWorkspace } from './registry.ts'
import { checkSubject } from './runs.ts'
import { inside } from './files.ts'
import { readRun, runOp } from './runs.ts'
import { runSpace } from './runspace.ts'
import type { ServeConfig } from './presentServer.ts'
import { named, openStore, transaction } from './sqlite.ts'
import { RequestError, Workspace } from './workspace.ts'

const here = dirname(fileURLToPath(import.meta.url))
// The release (or checkout) an instance runs from, by its real path, so a
// later switch of service/current does not change what a running instance is.
const SERVER_SCRIPT = join(realpathSync(here), 'presentServer.ts')
const now = () => new Date().toISOString()
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
export const PRESENTER = 'presenter'

// ---- configuration: <area>/present.json ------------------------------------------------------

// fixes/stall p7: native presentations open only on display workers proven here (`hosts`); `paused` stops new
// openings while status, local expiry, stops and verification go on.
export interface NativeConfig { hosts: string[]; paused: boolean; defaultHost: string | null; defaultHours: number; maxHours: number; readySeconds: number }
export interface PresentConfig { bind: string; publicBase: string | null; ports: [number, number]; answerBase: string | null; native: NativeConfig }
const NATIVE_DEFAULTS: NativeConfig = { hosts: [], paused: false, defaultHost: null, defaultHours: 2, maxHours: 12, readySeconds: 60 }
const DEFAULTS: PresentConfig = { bind: '0.0.0.0', publicBase: null, ports: [8300, 8399], answerBase: null, native: NATIVE_DEFAULTS }
export function loadPresentConfig(area: string): PresentConfig {
  let raw: Record<string, unknown>
  try { raw = JSON.parse(readFileSync(join(area, 'present.json'), 'utf8')) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULTS }
    throw new RequestError(409, `${join(area, 'present.json')} cannot be read: ${(e as Error).message}`)
  }
  const c = { ...DEFAULTS, ...raw, native: { ...NATIVE_DEFAULTS, ...(raw.native && typeof raw.native === 'object' ? raw.native as object : {}) } } as PresentConfig
  const n = c.native
  if (!Array.isArray(n.hosts) || n.hosts.some(h => typeof h !== 'string') || typeof n.paused !== 'boolean' || !(n.defaultHost === null || typeof n.defaultHost === 'string')
    || !(n.defaultHours > 0 && n.maxHours >= n.defaultHours && n.maxHours <= 24) || !(n.readySeconds >= 5 && n.readySeconds <= 600)) throw new RequestError(409, 'present.json: native is {hosts: [worker], paused, defaultHost, defaultHours, maxHours ≤ 24, readySeconds 5–600}')
  if (typeof c.bind !== 'string' || !/^[0-9a-fA-F:.]+$/.test(c.bind)) throw new RequestError(409, 'present.json: bind must be an IP address')
  if (!Array.isArray(c.ports) || c.ports.length !== 2 || !c.ports.every(p => Number.isInteger(p) && p > 1024 && p < 65536) || c.ports[0] > c.ports[1]) throw new RequestError(409, 'present.json: ports must be [first, last] above 1024')
  for (const k of ['publicBase', 'answerBase'] as const) if (c[k] !== null && (typeof c[k] !== 'string' || !/^https?:\/\//.test(c[k]!))) throw new RequestError(409, `present.json: ${k} must be an http(s) URL or null`)
  if (c.publicBase && /^https?:\/\/(localhost|127\.)/.test(c.publicBase)) throw new RequestError(409, 'present.json: publicBase is for a reachable address; leave it null for this host only')
  return c
}
const isLoopback = (bind: string) => bind === '127.0.0.1' || bind === '::1' || bind.startsWith('127.')

// ---- the store --------------------------------------------------------------------------------

export type InstanceState = 'starting' | 'serving' | 'stopping' | 'stopped' | 'failed'
export interface InstanceRow {
  id: string; workspace: string; workflow: string; run: string; presentation: string; revision: string
  host: string; pid: number | null; signature: string | null; port: number; bind: string
  state: InstanceState; created: string; updated: string; detail: string | null; log: string
  // fixes/stall p7 (store version 3): `web` instances serve here; `native` ones are openings on a display worker.
  kind: 'web' | 'native'
  worker: string | null; handle: string | null; launch: string | null; receipt: string | null; expires: string | null; closer: string | null
  requested_by: string | null; review: string | null; because: string | null; uid: string | null
  stop_reason: string | null; stop_at: string | null; start_dispatched: string | null; stop_dispatched: string | null; ready_at: string | null
  closure: string | null; observed: string | null; observed_at: string | null
}
// What WFE knows of one native opening now: recorded intent beside the display worker's latest evidence.
export interface NativeView {
  instance: string; worker: string; launch: string; receipt: string; state: InstanceState; requestedBy: string | null; closer: string | null; expires: string | null
  review: string | null; ready: string | null; stop: { reason: string; at: string; dispatched: string | null } | null; startDispatched: string | null
  closure: PresentationClosure | null; evidence: { state: string | null; ready: boolean; workerAgeSeconds: number | null; scanAt: string | null; fresh: boolean; why: string | null }
}
export interface Observed { alive: boolean; identity: boolean; detail: string }
export interface PresentationView {
  id: string; title: string; node: string; revision: string; state: Presentation['state']; instance: string | null
  url: string | null; local: boolean
  observed: (Observed & { instance: string; port: number; pid: number | null; state: InstanceState }) | null
  live: boolean // recorded open and observed serving now
  files: number
  reviews: { review: string; mode: string; instance: string }[] // p17: active human review rounds using it (its bundle is retained for them)
  // fixes/stall p7: a native presentation: what it launches, where it is open now (or how it closed), how to launch it by hand.
  kind: 'web' | 'native'
  native: { platform: string; launch: string | null; requires: string[]; opening: NativeView | null; manual: string } | null
}

export interface PresentContext { registryFile: string; area: string; by?: string }

export class Presenter {
  readonly db: DatabaseSync
  readonly ctx: PresentContext
  constructor(ctx: PresentContext) {
    this.ctx = ctx
    const dir = join(ctx.area, '.local', 'present')
    mkdirSync(join(dir, 'instances'), { recursive: true, mode: 0o700 })
    this.db = openStore('present store', join(dir, 'present.sqlite'), [{
      version: 1,
      up: db => db.exec(`
        CREATE TABLE IF NOT EXISTS instances (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, workflow TEXT NOT NULL, run TEXT NOT NULL, presentation TEXT NOT NULL, revision TEXT NOT NULL,
          host TEXT NOT NULL, pid INTEGER, signature TEXT, port INTEGER NOT NULL, bind TEXT NOT NULL, state TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, detail TEXT, log TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS instances_run ON instances (workspace, workflow, run, presentation);
      `),
    }, {
      // p17 (docs/reviews.md): which human review rounds use which instance,
      // started by the review or reused, and while the round needs it
      // (`active`) or no longer (`released`). Cleanup of one review never
      // stops an instance another active round uses. `review_work`: a host
      // operation on a round in progress in some process (a start or a
      // cleanup), so reconcile does not run it twice at once.
      version: 2,
      up: db => db.exec(`
        CREATE TABLE IF NOT EXISTS usages (instance TEXT NOT NULL, review TEXT NOT NULL, workspace TEXT NOT NULL, workflow TEXT NOT NULL, run TEXT NOT NULL, presentation TEXT NOT NULL, subject INTEGER NOT NULL,
          mode TEXT NOT NULL, state TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, PRIMARY KEY (instance, review));
        CREATE INDEX IF NOT EXISTS usages_review ON usages (review);
        CREATE TABLE IF NOT EXISTS review_work (review TEXT PRIMARY KEY, kind TEXT NOT NULL, pid INTEGER NOT NULL, host TEXT NOT NULL, started TEXT NOT NULL);
      `),
    }, {
      // fixes/stall p7: native openings beside the web instances (existing rows stay web): the display worker, the
      // procsup handle and the launch WFE assigned, the opening's receipt, expiry, closer and requester, the stop
      // obligation and its delivery, readiness, how it closed and the worker's last evidence.
      version: 3,
      up: db => db.exec(`
        ALTER TABLE instances ADD COLUMN kind TEXT NOT NULL DEFAULT 'web';
        ${['worker', 'handle', 'launch', 'receipt', 'expires', 'closer', 'requested_by', 'review', 'because', 'uid', 'stop_reason', 'stop_at', 'start_dispatched', 'stop_dispatched', 'ready_at', 'closure', 'observed', 'observed_at'].map(c => `ALTER TABLE instances ADD COLUMN ${c} TEXT;`).join('\n')}
        CREATE UNIQUE INDEX IF NOT EXISTS instances_receipt ON instances (receipt) WHERE receipt IS NOT NULL;
      `),
    }])
  }
  close() { this.db.close() }
  config(): PresentConfig { return loadPresentConfig(this.ctx.area) }
  private get dir() { return join(this.ctx.area, '.local', 'present', 'instances') }
  private tx<T>(f: () => T): T { return transaction(this.db, f, 'present store') }
  private all<T>(sql: string, ...a: (string | number | null)[]): T[] { return named('present store', 'a read', () => this.db.prepare(sql).all(...a) as T[]) }
  private one<T>(sql: string, ...a: (string | number | null)[]): T | undefined { return named('present store', 'a read', () => this.db.prepare(sql).get(...a) as T | undefined) }
  private set(id: string, fields: Partial<InstanceRow>) {
    const keys = Object.keys(fields) as (keyof InstanceRow)[]
    named('present store', 'a write', () => this.db.prepare(`UPDATE instances SET ${keys.map(k => `${k} = ?`).join(', ')}, updated = ? WHERE id = ?`).run(...keys.map(k => fields[k] as string | number | null), now(), id))
  }
  row(id: string) { return this.one<InstanceRow>('SELECT * FROM instances WHERE id = ?', id) }
  instancesOf(workspace: string, ref: RunRef, presentation?: string): InstanceRow[] {
    return presentation
      ? this.all<InstanceRow>('SELECT * FROM instances WHERE workspace = ? AND workflow = ? AND run = ? AND presentation = ? ORDER BY created', workspace, ref.workflow, ref.run, presentation)
      : this.all<InstanceRow>('SELECT * FROM instances WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY created', workspace, ref.workflow, ref.run)
  }

  // ---- addresses ----------------------------------------------------------------------------

  urlOf(row: Pick<InstanceRow, 'port' | 'bind'>): { url: string; local: boolean } {
    const c = this.config()
    if (!isLoopback(row.bind) && c.publicBase) return { url: `${c.publicBase.replace(/\/$/, '')}:${row.port}/`, local: false }
    return { url: `http://${row.bind.includes(':') ? `[${row.bind}]` : row.bind === '0.0.0.0' ? '127.0.0.1' : row.bind}:${row.port}/`, local: true }
  }
  private probeHost(row: Pick<InstanceRow, 'bind'>) { return row.bind === '0.0.0.0' ? '127.0.0.1' : row.bind.includes(':') ? `[${row.bind}]` : row.bind }

  // Where the person answers: agdev's run view on this host.
  answerOf(ws: Workspace, rec: RunRecord): ServeConfig['answer'] {
    const base = this.config().answerBase
    const view = base ? `${base.replace(/\/?$/, '/')}#/ws/${encodeURIComponent(ws.reg.id)}/run/${encodeURIComponent(rec.workflow)}/${encodeURIComponent(rec.run)}` : null
    return view ? { url: view, text: `in agdev's run view of ${rec.workflow}/${rec.run} (answer the open question there)` } : { url: null, text: `in agdev's run view of ${rec.workflow}/${rec.run} on the execution host` }
  }

  // ---- observation ----------------------------------------------------------------------------

  // The process with this pid is still the one that was started: its start
  // time (ps lstart) is the recorded signature. cluster_teamwork p2: read in a
  // fixed locale and zone, so a caller with another LANG/TZ (an SSH login)
  // reads the same text; a signature recorded before is compared by its time
  // (`sameStart`).
  static signature(pid: number): string | null {
    try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' } }).trim() || null } catch { return null }
  }
  // A signature recorded before p2 in another locale or zone ("日 11月  8
  // 16:04:17 2026" for "Sun Nov  8 16:04:17 2026" UTC): the same start when
  // the parsed times differ by a whole zone offset (15-minute steps, ≤ 14 h).
  // Pid and command are checked as well.
  static startOf(text: string): number | null {
    const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
    const t = /(\d{1,2}):(\d{2}):(\d{2})/.exec(text)
    const y = /\b(\d{4})\b/.exec(text.replace(/\d{1,2}:\d{2}:\d{2}/, ''))
    const named = months.findIndex(m => text.toLowerCase().includes(m))
    const num = /(\d{1,2})\s*月/.exec(text)
    const month = named >= 0 ? named : num ? Number(num[1]) - 1 : -1
    const rest = text.replace(/(\d{1,2})\s*月/, '').replace(/\d{1,2}:\d{2}:\d{2}/, '').replace(/\b\d{4}\b/, '')
    const day = /\b(\d{1,2})\b/.exec(rest) ?? /(\d{1,2})\s*日/.exec(rest)
    if (!t || !y || month < 0 || !day) return null
    return Date.UTC(Number(y[1]), month, Number(day[1]), Number(t[1]), Number(t[2]), Number(t[3]))
  }
  static sameStart(now: string, recorded: string): boolean {
    const a = Presenter.startOf(now), b = Presenter.startOf(recorded)
    if (a === null || b === null) return false
    const d = Math.abs(a - b)
    return d <= 14 * 3600_000 && d % (15 * 60_000) === 0
  }
  static command(pid: number): string {
    try { return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim() } catch { return '' }
  }
  private ours(row: InstanceRow): boolean {
    if (!row.pid || row.host !== hostname()) return false
    const sig = Presenter.signature(row.pid)
    return !!sig && (!row.signature || sig === row.signature || Presenter.sameStart(sig, row.signature)) && Presenter.command(row.pid).includes(row.id)
  }
  async identity(row: Pick<InstanceRow, 'id' | 'port' | 'bind'>): Promise<boolean> {
    try {
      const r = await fetch(`http://${this.probeHost(row as InstanceRow)}:${row.port}/.wfe-present/identity`, { signal: AbortSignal.timeout(1500) })
      return r.ok && ((await r.json()) as { instance?: string }).instance === row.id
    } catch { return false }
  }
  async observe(row: InstanceRow): Promise<Observed> {
    const alive = this.ours(row)
    const identity = await this.identity(row)
    return { alive, identity, detail: alive && identity ? 'serving' : alive ? 'the process lives but does not answer with its identity' : identity ? 'its port answers with its identity, but the process is not the recorded one' : 'gone' }
  }

  // ---- start ------------------------------------------------------------------------------------

  private async freePort(): Promise<number> {
    const [first, last] = this.config().ports
    const taken = new Set(this.all<InstanceRow>('SELECT * FROM instances WHERE kind = \'web\' AND state IN (\'starting\', \'serving\', \'stopping\')').map(r => r.port))
    for (let p = first; p <= last; p++) {
      if (taken.has(p)) continue
      const ok = await new Promise<boolean>(res => { const s = createServer(); s.once('error', () => res(false)); s.listen(p, this.config().bind, () => s.close(() => res(true))) })
      if (ok) return p
    }
    throw new RequestError(409, `no free port in ${first}–${last} (present.json ports)`)
  }

  private async record(ws: Workspace, ref: RunRef, presentation: string, status: Observation, instance: string | null, detail: string, by?: string) {
    return (await runOp(ws, ref, { op: 'presentation.observe', presentation, status, ...(instance ? { instance } : {}), detail }, { by: by ?? this.ctx.by ?? PRESENTER, via: 'present' })).record
  }

  // `review` (p17): a human review round starts the presentation of a run
  // whose work is completed: its frozen bundle is served again as it was.
  // A cancelled run's presentations are never served again.
  // `answer`: where the review screen says the answer goes (a review round's
  // page; default the run's own route).
  async start(ws: Workspace, ref: RunRef, presentation: string, o: { by?: string; review?: string; answer?: ServeConfig['answer'] } = {}): Promise<{ state: 'serving' | 'starting'; reused: boolean; instance: InstanceRow; url: string; local: boolean }> {
    const reading = await readRun(ws, ref)
    const rec = reading.record
    if (!rec) throw new RequestError(409, `run ${runKey(ref)} cannot be used: ${reading.problem?.message}`)
    const p = rec.presentations?.[presentation]
    if (!p) throw new RequestError(404, `presentation "${presentation}" does not exist in ${runKey(ref)}`)
    if (rec.cancelled) throw new RequestError(409, `run ${runKey(ref)} is cancelled; its presentations are not served again`)
    if (rec.execution.state === 'completed' && !o.review) throw new RequestError(409, `run ${runKey(ref)} is completed; its presentations are served again only for a human review (agdev core review start)`)
    if (isNative(p)) throw new RequestError(409, `presentation ${presentation} is a native program, not a page: open it on a display PC (agdev core present open ${runKey(ref)} ${presentation} --on <worker> --hours <n>) or launch it by hand (agdev core present manual ${runKey(ref)} ${presentation})`, { code: 'presentation-native' })
    // One start per presentation: an instance observed serving is returned;
    // a start in progress is reported; one observed gone is replaced.
    for (const row of this.instancesOf(ws.reg.id, ref, presentation).filter(r => ['starting', 'serving', 'stopping'].includes(r.state))) {
      const seen = await this.observe(row)
      if (row.state === 'serving' && seen.alive && seen.identity) {
        if (p.state !== 'available' || p.instance !== row.id) await this.record(ws, ref, presentation, 'available', row.id, 'observed serving (recorded again)', o.by)
        return { state: 'serving', reused: true, instance: row, ...this.urlOf(row) }
      }
      if (row.kind === 'native') continue
      if (row.state === 'starting' && Date.now() - Date.parse(row.created) < 30_000) return { state: 'starting', reused: true, instance: row, ...this.urlOf(row) }
      if (seen.alive || seen.identity) throw new RequestError(409, `instance ${row.id} of ${presentation} is in an unclear state (${seen.detail}); stop it first (agdev core present stop ${runKey(ref)} ${presentation})`)
      this.set(row.id, { state: 'stopped', detail: `found gone before a new start (${seen.detail})` })
    }
    const id = `pi-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    const cfg = this.config()
    const port = await this.freePort()
    const folder = await inside((await runSpace(ws, ref)).root, p.folder) // the run's own copy (p9)
    const instDir = join(this.dir, id)
    mkdirSync(instDir, { recursive: true, mode: 0o700 })
    const tokenFile = join(instDir, 'token')
    writeFileSync(tokenFile, randomBytes(24).toString('hex'), { mode: 0o600 })
    const serve: ServeConfig = { instance: id, folder, bind: cfg.bind, port, tokenFile, title: p.title, run: `${rec.project} / ${runKey(ref)}`, presentation, revision: p.revision, answer: o.answer ?? this.answerOf(ws, rec) }
    const configFile = join(instDir, 'config.json')
    writeFileSync(configFile, JSON.stringify(serve, null, 2), { mode: 0o600 })
    const log = join(instDir, 'serve.log')
    const inserted = this.tx(() => {
      if (this.one('SELECT 1 FROM instances WHERE kind = \'web\' AND workspace = ? AND workflow = ? AND run = ? AND presentation = ? AND state IN (\'starting\', \'serving\')', ws.reg.id, ref.workflow, ref.run, presentation)) return false
      named('present store', 'a write', () => this.db.prepare('INSERT INTO instances (id, workspace, workflow, run, presentation, revision, host, port, bind, state, created, updated, log) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, \'starting\', ?, ?, ?)')
        .run(id, ws.reg.id, ref.workflow, ref.run, presentation, p.revision, hostname(), port, cfg.bind, now(), now(), log))
      return true
    })
    if (!inserted) {
      const other = this.instancesOf(ws.reg.id, ref, presentation).find(r => r.state === 'starting' || r.state === 'serving')!
      return { state: 'starting', reused: true, instance: other, ...this.urlOf(other) }
    }
    // A session of its own: outside the caller's process group.
    const out = openSync(log, 'a')
    const child = spawn(process.execPath, [SERVER_SCRIPT, '--instance', id, '--config', configFile], { detached: true, stdio: ['ignore', out, out], cwd: instDir, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '' } })
    closeSync(out)
    let exited: number | null = null
    child.once('exit', code => { exited = code ?? -1 })
    child.unref()
    const pid = child.pid ?? null
    this.set(id, { pid })
    const row = () => this.row(id)!
    const failed = async (why: string) => {
      if (pid && exited === null && Presenter.command(pid).includes(id)) { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
      const tail = (() => { try { return readFileSync(log, 'utf8').trim().split('\n').slice(-3).join(' | ') } catch { return '' } })()
      this.set(id, { state: 'failed', detail: `${why}${tail ? ` — ${tail}` : ''}` })
      await this.record(ws, ref, presentation, 'failed', id, `${why}${tail ? ` (${tail})` : ''}`, o.by).catch(() => {})
      throw new RequestError(422, `presentation ${presentation} did not start: ${why}${tail ? ` — log: ${tail}` : ''}`, { code: 'presentation-start', instance: id, log })
    }
    // Available only after it answered with its identity and served the
    // review screen and the entry.
    const deadline = Date.now() + 10_000
    for (;;) {
      if (exited !== null) return failed(`the server exited with ${exited}`)
      if (await this.identity(row())) break
      if (Date.now() > deadline) return failed('the server did not answer within 10 s')
      await sleep(150)
    }
    const base = `http://${this.probeHost(row())}:${port}`
    for (const path of ['/', `/${p.entry}`]) {
      const r = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(3000) }).catch(e => ({ ok: false, status: String(e) }))
      if (!r.ok) return failed(`${path} answered ${r.status}`)
    }
    this.set(id, { state: 'serving', signature: pid ? Presenter.signature(pid) : null, detail: null })
    await this.record(ws, ref, presentation, 'available', id, `served on this host; identity, review screen and ${p.entry} answered`, o.by)
    return { state: 'serving', reused: false, instance: row(), ...this.urlOf(row()) }
  }

  // ---- stop -------------------------------------------------------------------------------------

  // Stops one instance this store owns, verified: the process is gone and
  // the port no longer answers with its identity.
  async stopInstance(row: InstanceRow, o: { reason?: string; waitMs?: number } = {}): Promise<{ ok: boolean; detail: string }> {
    if (row.kind === 'native') return this.stopNative(row, o.reason ?? 'stopped by WFE', o.waitMs)
    const gone = async () => !this.ours(row) && !(await this.identity(row))
    if (await gone()) { this.set(row.id, { state: 'stopped', detail: 'found gone' }); return { ok: true, detail: 'found gone' } }
    this.set(row.id, { state: 'stopping' })
    try {
      const token = readFileSync(join(this.dir, row.id, 'token'), 'utf8').trim()
      await fetch(`http://${this.probeHost(row)}:${row.port}/.wfe-present/shutdown`, { method: 'POST', headers: { 'x-wfe-present-token': token }, signal: AbortSignal.timeout(2000) }).catch(() => null)
    } catch { /* no token: signals below */ }
    for (let i = 0; i < 25; i++) { if (await gone()) break; await sleep(200) }
    // Only the recorded process: same pid, same start signature, a command
    // line that names the instance.
    for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
      if (await gone()) break
      if (row.pid && this.ours(row)) { try { process.kill(row.pid, sig) } catch { /* gone */ } }
      for (let i = 0; i < 15; i++) { if (await gone()) break; await sleep(200) }
    }
    if (await gone()) { this.set(row.id, { state: 'stopped', detail: 'stopped by its owner; verified gone' }); return { ok: true, detail: 'stopped; process gone and port no longer answers' } }
    const seen = await this.observe(row)
    this.set(row.id, { state: 'stopping', detail: `stop not verified: ${seen.detail}` })
    return { ok: false, detail: `stop not verified: ${seen.detail}` }
  }

  // Stops a presentation of a run (or every one: `all`) and records the
  // verified outcome. Records `stopped` for an open presentation whose
  // instance is found gone; repeating it is harmless.
  async stop(ws: Workspace, ref: RunRef, which: string | 'all', o: { by?: string; reason?: string; waitMs?: number } = {}): Promise<{ presentation: string; ok: boolean; detail: string }[]> {
    const rec = (await readRun(ws, ref)).record
    if (!rec) throw new RequestError(409, `run ${runKey(ref)} cannot be read`)
    const ids = which === 'all' ? Object.keys(rec.presentations ?? {}) : [which]
    if (which !== 'all' && !rec.presentations?.[which]) throw new RequestError(404, `presentation "${which}" does not exist in ${runKey(ref)}`)
    const out: { presentation: string; ok: boolean; detail: string }[] = []
    for (const id of ids) {
      const p = rec.presentations![id]
      const rows = this.instancesOf(ws.reg.id, ref, id).filter(r => ['starting', 'serving', 'stopping'].includes(r.state))
      if (!rows.length && !isOpen(p)) continue
      const reason = o.reason ?? (rec.cancelled ? `cancelled: the run was cancelled by ${rec.cancelled.by}` : `stopped by ${o.by ?? this.ctx.by ?? PRESENTER}`)
      const results = await Promise.all(rows.map(r => this.stopInstance(r, { reason, waitMs: o.waitMs })))
      // A native stop records its own verified outcome (with how it closed) when the worker reports it.
      if (rows.length && rows.every(r => r.kind === 'native')) { out.push({ presentation: id, ok: results.every(r => r.ok), detail: results.map((r, i) => `${rows[i].id}: ${r.detail}`).join('; ') }); continue }
      const ok = results.every(r => r.ok)
      const detail = results.length ? results.map((r, i) => `${rows[i].id}: ${r.detail}`).join('; ') : `no instance of ${id} is known on this host; nothing serves it`
      const fresh = (await readRun(ws, ref)).record?.presentations?.[id]
      if (ok ? fresh?.state !== 'stopped' : true) await this.record(ws, ref, id, ok ? 'stopped' : 'stop-failed', rows[0]?.id ?? fresh?.instance ?? null, detail, o.by)
      out.push({ presentation: id, ok, detail })
    }
    return out
  }

  // ---- usage by human reviews (p17) ---------------------------------------------------------

  use(row: { instance: string; review: string; workspace: string; workflow: string; run: string; presentation: string; subject: number }, reused: boolean): 'started' | 'reused' {
    const had = this.one<{ mode: string }>('SELECT mode FROM usages WHERE instance = ? AND review = ?', row.instance, row.review)
    const mode = (had?.mode as 'started' | 'reused' | undefined) ?? (reused ? 'reused' : 'started')
    named('present store', 'a write', () => this.db.prepare(`INSERT INTO usages (instance, review, workspace, workflow, run, presentation, subject, mode, state, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
      ON CONFLICT (instance, review) DO UPDATE SET state = 'active', updated = excluded.updated`).run(row.instance, row.review, row.workspace, row.workflow, row.run, row.presentation, row.subject, mode, now(), now()))
    return mode
  }
  release(review: string, instance?: string) {
    if (instance) named('present store', 'a write', () => this.db.prepare('UPDATE usages SET state = \'released\', updated = ? WHERE review = ? AND instance = ?').run(now(), review, instance))
    else named('present store', 'a write', () => this.db.prepare('UPDATE usages SET state = \'released\', updated = ? WHERE review = ?').run(now(), review))
  }
  // Other rounds that still use an instance.
  usersOf(instance: string, except?: string): { review: string; mode: string }[] {
    return this.all<{ review: string; mode: string }>('SELECT review, mode FROM usages WHERE instance = ? AND state = \'active\' AND review != ?', instance, except ?? '')
  }
  usagesOf(workspace: string, ref: RunRef, presentation?: string): { instance: string; review: string; mode: string; state: string }[] {
    return presentation
      ? this.all('SELECT instance, review, mode, state FROM usages WHERE workspace = ? AND workflow = ? AND run = ? AND presentation = ? ORDER BY created', workspace, ref.workflow, ref.run, presentation)
      : this.all('SELECT instance, review, mode, state FROM usages WHERE workspace = ? AND workflow = ? AND run = ? ORDER BY created', workspace, ref.workflow, ref.run)
  }
  // A host operation on a round, claimed by a living process of this host.
  claimWork(review: string, kind: string): boolean {
    return this.tx(() => {
      const w = this.one<{ pid: number; host: string; started: string }>('SELECT * FROM review_work WHERE review = ?', review)
      if (w && w.host === hostname() && w.pid !== process.pid && (() => { try { process.kill(w.pid, 0); return true } catch { return false } })() && Date.now() - Date.parse(w.started) < 120_000) return false
      named('present store', 'a write', () => this.db.prepare('INSERT INTO review_work (review, kind, pid, host, started) VALUES (?, ?, ?, ?, ?) ON CONFLICT (review) DO UPDATE SET kind = excluded.kind, pid = excluded.pid, host = excluded.host, started = excluded.started').run(review, kind, process.pid, hostname(), now()))
      return true
    })
  }
  doneWork(review: string) { named('present store', 'a write', () => this.db.prepare('DELETE FROM review_work WHERE review = ? AND pid = ?').run(review, process.pid)) }


  // ---- native presentations (fixes/stall p7, docs/presentations.md *Native presentations*) ---------------

  // One explicit opening of a native presentation on a display worker. Recorded here (the intent, persisted before
  // any dispatch) and carried to the worker in its heartbeat answer; it becomes available only when the worker
  // reports the viewer's readiness acknowledgment for this launch. The same receipt is the same opening; an active
  // opening of the same presentation on the same worker with a compatible lifetime is reused, never duplicated.
  async openNative(ws: Workspace, ref: RunRef, presentation: string, o: { by: string; worker?: string | null; hours?: number | null; closer?: string | null; review?: string | null; because?: string | null; receipt?: string | null }): Promise<{ state: InstanceState; reused: boolean; instance: InstanceRow }> {
    const rec = (await readRun(ws, ref)).record
    if (!rec) throw new RequestError(409, `run ${runKey(ref)} cannot be read`)
    const p = rec.presentations?.[presentation]
    if (!p) throw new RequestError(404, `presentation "${presentation}" does not exist in ${runKey(ref)}`)
    if (!isNative(p)) throw new RequestError(409, `presentation ${presentation} is a page; start it (agdev core present start)`, { code: 'presentation-web' })
    if (o.receipt) { const had = this.one<InstanceRow>('SELECT * FROM instances WHERE receipt = ?', o.receipt); if (had) return { state: had.state, reused: true, instance: had } }
    if (rec.cancelled) throw new RequestError(409, `run ${runKey(ref)} is cancelled; its presentations are never opened again`, { code: 'run-cancelled' })
    if (rec.execution.state === 'completed' && !o.review) throw new RequestError(409, `run ${runKey(ref)} is completed; its presentations are opened again only for a human review (agdev core review start)`)
    if (!p.native!.launch) throw new RequestError(409, `presentation ${presentation} is launched by hand only: ${p.native!.manual ?? ''} (agdev core present manual ${runKey(ref)} ${presentation})`, { code: 'native-manual' })
    const cfg = this.config().native
    if (cfg.paused) throw new RequestError(409, 'new native openings are paused (present.json native.paused); status, expiry and stops go on', { code: 'native-paused' })
    const worker = o.worker ?? cfg.defaultHost
    if (!worker) throw new RequestError(400, 'name the display PC (--on <worker>); present.json native.defaultHost names none', { code: 'native-host' })
    if (!cfg.hosts.includes(worker)) throw new RequestError(409, `${worker} is not a proven display host (present.json native.hosts: ${cfg.hosts.join(', ') || 'none'}); a launch is never redirected to another PC`, { code: 'native-host' })
    const hours = o.hours ?? cfg.defaultHours
    if (!(hours > 0 && hours <= cfg.maxHours)) throw new RequestError(400, `the lifetime is (0, ${cfg.maxHours}] hours (present.json native.maxHours)`, { code: 'native-lifetime' })
    const disp = this.displayOf(worker)
    if (!disp.ok) throw new RequestError(409, `${worker} cannot show a window now: ${disp.why}`, { code: 'display-unavailable' })
    if (disp.platform !== p.native!.platform) throw new RequestError(409, `presentation ${presentation} runs on ${p.native!.platform}; ${worker} is ${disp.platform}`, { code: 'display-platform' })
    // The frozen files are intact now: a changed executable is refused, never substituted.
    const space = await runSpace(ws, ref)
    for (const f of p.files) {
      const now = await checkSubject(space, f.path).catch(e => { throw new RequestError(409, `presentation ${presentation} is incomplete: ${f.path}: ${(e as Error).message}`, { code: 'presentation-changed' }) })
      if (now.sha256 !== f.sha256) throw new RequestError(409, `presentation ${presentation} changed on disk: ${f.path} no longer matches its revision; register the result again`, { code: 'presentation-changed' })
    }
    const expires = new Date(Date.now() + hours * 3600_000).toISOString()
    for (const row of this.instancesOf(ws.reg.id, ref, presentation).filter(r => r.kind === 'native' && ['starting', 'serving', 'stopping'].includes(r.state))) {
      if (row.worker === worker && row.state !== 'stopping' && !row.stop_at && row.revision === p.revision && Date.parse(row.expires ?? '') - Date.now() > 5 * 60_000) return { state: row.state, reused: true, instance: row }
      throw new RequestError(409, `presentation ${presentation} is already open on ${row.worker} (${row.state}${row.stop_at ? ', stopping' : ''}, until ${row.expires}); stop it first (agdev core present stop ${runKey(ref)} ${presentation}) — its expiry is never extended silently`, { code: 'native-open', instance: row.id })
    }
    const id = `pi-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    const handle = `mp-p${randomBytes(8).toString('hex')}`
    const launch = `ln-${randomBytes(8).toString('hex')}`
    const receipt = o.receipt ?? `open:${id}`
    const closer = o.closer ?? (o.review ? `the person (closing the app) or the review's cleanup` : o.by)
    const uid = runUid(rec, createHash('sha256').update(canonicalJson(rec.history[0] ?? null)).digest('hex').slice(0, 16))
    named('present store', 'a write', () => this.db.prepare(`INSERT INTO instances (id, workspace, workflow, run, presentation, revision, host, port, bind, state, created, updated, log, kind, worker, handle, launch, receipt, expires, closer, requested_by, review, because, uid)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, '', 'starting', ?, ?, '', 'native', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, ws.reg.id, ref.workflow, ref.run, presentation, p.revision, `worker:${worker}`, now(), now(), worker, handle, launch, receipt, expires, closer, o.by, o.review ?? null, o.because ?? null, uid))
    return { state: 'starting', reused: false, instance: this.row(id)! }
  }

  // Waits for an opening to settle (available, failed or ended), as reported by its worker.
  async waitNative(id: string, ms: number): Promise<InstanceRow> {
    const end = Date.now() + ms
    for (;;) {
      const r = this.row(id)!
      if (r.state !== 'starting' || Date.now() > end) return r
      await sleep(1000)
    }
  }

  // A display worker's capability from its last heartbeat (fresh within 120 s): a graphical session, not paused.
  displayOf(worker: string): { ok: boolean; why: string; platform: string | null } {
    const hb = workerFacts(this.ctx.area, worker)
    const d = (hb?.facts as { display?: { platform?: string; session?: string | null; launch?: boolean; paused?: boolean } } | undefined)?.display
    if (!hb) return { ok: false, why: `${worker} has never reported`, platform: null }
    if (hb.ageSeconds > 120) return { ok: false, why: `no heartbeat from ${worker} for ${Math.round(hb.ageSeconds)} s`, platform: d?.platform ?? null }
    if (!d) return { ok: false, why: `${worker} reports no display (its release predates fixes/stall p7)`, platform: null }
    if (!d.launch) return { ok: false, why: d.paused ? `openings are paused on ${worker} (presentations.disabled)` : `no graphical session for ${worker}'s keeper (${d.session ?? 'none'})`, platform: d.platform ?? null }
    return { ok: true, why: '', platform: d.platform ?? null }
  }

  // The display worker's heartbeat: what it reported of its openings is applied first, then the starts and stops
  // it is asked to carry out (rechecked here at dispatch: the run not cancelled, the opening not expired or stopped).
  async nativeDue(worker: string, facts: { managed?: { instances?: Record<string, unknown>[] }; display?: { launch?: boolean; session?: string | null } } | undefined): Promise<{ starts: Record<string, unknown>[]; stops: Record<string, unknown>[]; notes: string[] }> {
    const notes = await this.observeNative(worker, facts).catch(e => [`native presentations on ${worker}: ${(e as Error).message}`])
    const starts: Record<string, unknown>[] = [], stops: Record<string, unknown>[] = []
    const rows = this.all<InstanceRow>('SELECT * FROM instances WHERE kind = \'native\' AND worker = ? AND state IN (\'starting\', \'serving\', \'stopping\')', worker)
    const seen = new Map(((facts?.managed?.instances ?? []) as { id?: string; state?: string }[]).map(x => [x.id, x]))
    const cfg = this.config().native
    for (const r of rows) {
      const owner = { workspace: r.workspace, workflow: r.workflow, run: r.run, node: r.presentation, attempt: null, worker, uid: r.uid }
      // Expired or the display session gone while open: the stop obligation is WFE's to deliver.
      if (!r.stop_at && Date.parse(r.expires ?? '') < Date.now()) this.setStop(r, 'expired: the opening reached its expiry')
      // (A paused worker keeps what is open: pausing stops new openings only.)
      else if (!r.stop_at && r.state === 'serving' && facts?.display && !['aqua', 'x11', 'wayland'].includes(String(facts.display.session))) this.setStop(r, 'session-lost: the display session is no longer available')
      const fresh = this.row(r.id)!
      if (fresh.stop_at) {
        if (!fresh.start_dispatched && !seen.has(fresh.handle!)) {
          const cancelled = /^cancelled/.test(fresh.stop_reason ?? '')
          await this.closeNative(fresh, { reason: cancelled ? 'cancelled' : 'stopped', detail: `never launched: stopped before it was dispatched (${fresh.stop_reason})` }, cancelled ? 'stopped' : 'failed')
          continue
        }
        stops.push({ handle: fresh.handle, launch: fresh.launch, receipt: fresh.receipt, owner, reason: fresh.stop_reason })
        if (!fresh.stop_dispatched) this.set(fresh.id, { stop_dispatched: now() })
        continue
      }
      if (fresh.state !== 'starting' || seen.has(fresh.handle!)) continue
      try {
        const ws = await this.wsOf(fresh.workspace)
        const rec = (await readRun(ws, { workflow: fresh.workflow, run: fresh.run })).record
        if (!rec) throw new Error('the run cannot be read')
        if (rec.cancelled) { this.setStop(fresh, `cancelled: the run was cancelled by ${rec.cancelled.by}`); await this.closeNative(this.row(fresh.id)!, { reason: 'cancelled', detail: 'never launched: the run was cancelled before the opening was dispatched' }, 'stopped'); continue }
        const p = rec.presentations?.[fresh.presentation]
        if (!p || p.revision !== fresh.revision || !p.native?.launch) throw new Error('the presentation is not in its run as opened')
        const folder = `${p.folder}/`
        starts.push({
          receipt: fresh.receipt, handle: fresh.handle, launch: fresh.launch, owner, revision: p.revision,
          files: p.files.filter(f => f.path.startsWith(`${folder}content/`)).map(f => ({ path: f.path.slice(folder.length + 'content/'.length), sha256: f.sha256, bytes: f.bytes, executable: (p.executables ?? []).includes(f.path.slice(folder.length)) })),
          launch_path: p.native.launch.slice('content/'.length), args: p.native.args, expires: Date.parse(fresh.expires!) / 1000,
          validUntil: (Date.now() + 10 * 60_000) / 1000, readySeconds: cfg.readySeconds,
        })
        if (!fresh.start_dispatched) this.set(fresh.id, { start_dispatched: now() })
      } catch (e) {
        await this.closeNative(fresh, { reason: 'failed', detail: `not dispatched: ${(e as Error).message}` }, 'failed')
      }
    }
    return { starts, stops, notes }
  }

  private setStop(r: InstanceRow, reason: string) {
    if (r.stop_at) return
    named('present store', 'a write', () => this.db.prepare('UPDATE instances SET stop_reason = ?, stop_at = ?, state = CASE WHEN state = \'starting\' THEN state ELSE \'stopping\' END, updated = ? WHERE id = ? AND stop_at IS NULL').run(reason.slice(0, 300), now(), now(), r.id))
  }

  // The worker's latest report of its presentation instances, applied to the openings it names: readiness makes an
  // opening available (never after a stop); an end records how it closed once its cleanup is verified, releases
  // every usage of it and is never followed by a new launch. An absent instance changes nothing (no window is
  // recreated, and absence proves nothing).
  async observeNative(worker: string, facts: { managed?: { instances?: Record<string, unknown>[] } } | undefined): Promise<string[]> {
    const notes: string[] = []
    if (!facts?.managed) return notes
    type X = { id: string; launch?: string; scope?: string; state: string; ready?: { at?: string } | null; outcome?: { work?: string; detail?: string } | null; cleanupNow?: { state?: string } | null; cleanup?: { state?: string } | null; stop?: unknown }
    const xs = new Map(((facts.managed.instances ?? []) as unknown as X[]).filter(x => x.scope === 'presentation').map(x => [x.id, x]))
    for (const r of this.all<InstanceRow>('SELECT * FROM instances WHERE kind = \'native\' AND worker = ? AND state IN (\'starting\', \'serving\', \'stopping\')', worker)) {
      const x = r.handle ? xs.get(r.handle) : undefined
      if (!x || (x.launch && x.launch !== r.launch)) continue
      this.set(r.id, { observed: JSON.stringify({ state: x.state, ready: !!x.ready, work: x.outcome?.work ?? null, cleanup: (x.cleanupNow ?? x.cleanup)?.state ?? null }), observed_at: now() })
      if (x.state !== 'ended') {
        if (x.ready && r.state === 'starting' && !r.stop_at) {
          this.set(r.id, { state: 'serving', ready_at: x.ready.at ?? now(), detail: 'the viewer acknowledged its window' })
          const opening: PresentationOpening = { receipt: r.receipt!, worker, launch: r.launch!, requestedBy: r.requested_by ?? '?', closer: r.closer ?? '?', expires: r.expires!, ...(r.review ? { review: r.review } : {}), ...(r.because ? { because: r.because } : {}) }
          await this.recordNative(r, 'available', `open on ${worker} until ${r.expires}; the viewer acknowledged launch ${r.launch}`, { opening }).catch(e => notes.push(`${r.id}: available not recorded: ${(e as Error).message}`))
          notes.push(`${r.id}: available on ${worker}`)
        }
        continue
      }
      const work = x.outcome?.work ?? 'unknown'
      const detail = x.outcome?.detail ?? ''
      const reason: PresentationClosure['reason'] = work === 'start-failed' || /not-ready/.test(detail) ? 'failed'
        : work === 'timed-out' || /^stopped: expired/.test(detail) ? 'expired'
          : work === 'stopped' ? (/cancelled/.test(detail) ? 'cancelled' : /session-lost/.test(detail) ? 'session-lost' : 'stopped')
            : r.ready_at ? 'closed' : 'failed'
      const plain = (detail || work).replace(/^(stopped: )+/, '')
      const what = reason === 'closed' ? `the person closed it (${plain})` : plain
      const cleanup = (x.cleanupNow ?? x.cleanup)?.state
      if (cleanup !== 'verified') {
        // Not proven clean: the obligation stays (the artifact is kept, Observer may retry the cleanup).
        if (r.state !== 'stopping' || !r.closure) {
          this.set(r.id, { state: 'stopping', detail: `ended (${what}); cleanup ${cleanup ?? 'unknown'} on ${worker}`, closure: JSON.stringify({ at: now(), reason, detail: what.slice(0, 300), launch: r.launch }) })
          if (r.ready_at) await this.recordNative(r, 'stop-failed', `ended on ${worker} (${what}); cleanup ${cleanup ?? 'unknown'}: not verified yet`).catch(() => {})
        }
        continue
      }
      await this.closeNative(r, { reason, detail: what }, r.ready_at ? 'stopped' : 'failed')
      notes.push(`${r.id}: ${reason} on ${worker}`)
    }
    return notes
  }

  private async closeNative(r: InstanceRow, c: { reason: PresentationClosure['reason']; detail: string }, state: 'stopped' | 'failed') {
    const closure: PresentationClosure = { at: now(), reason: c.reason, detail: c.detail.slice(0, 300), launch: r.launch! }
    this.set(r.id, { state, closure: JSON.stringify(closure), detail: c.detail.slice(0, 300) })
    this.release('', r.id) // no-op for a review id ''; usages of this instance are released below
    named('present store', 'a write', () => this.db.prepare('UPDATE usages SET state = \'released\', updated = ? WHERE instance = ? AND state = \'active\'').run(now(), r.id))
    const rec = await this.recordNative(r, state === 'stopped' ? 'stopped' : 'failed', c.detail, { closure }).catch(() => null)
    return rec
  }

  private async recordNative(r: InstanceRow, status: Observation, detail: string, extra: { opening?: PresentationOpening; closure?: PresentationClosure } = {}) {
    const ws = await this.wsOf(r.workspace)
    const ref = { workflow: r.workflow, run: r.run }
    const p = (await readRun(ws, ref)).record?.presentations?.[r.presentation]
    // A failed start never replaces another opening that is available; a stale instance's end is recorded only for it.
    if (status === 'failed' && p?.state === 'available' && p.instance !== r.id) return null
    if ((status === 'stopped' || status === 'stop-failed') && p?.instance && p.instance !== r.id && p.state === 'available') return null
    return (await runOp(ws, ref, { op: 'presentation.observe', presentation: r.presentation, status, instance: r.id, detail: detail.slice(0, 400), ...extra } as never, { by: this.ctx.by ?? PRESENTER, via: 'present' })).record
  }

  private async wsOf(id: string): Promise<Workspace> {
    const reg = recordedWorkspace((await loadRegistry(this.ctx.registryFile)).workspaces, id)
    if (!reg) throw new Error(`workspace ${id} is not registered`)
    return new Workspace(reg)
  }

  // A stop of one opening: the obligation is persisted first (reason and time), then delivered to the display worker
  // in its heartbeat answer and verified from its report. Waits up to `waitMs` for the verified end; otherwise says
  // whether the stop is awaiting delivery (WFE's) or delivered and not verified yet (the worker's), and stays owed.
  async stopNative(r: InstanceRow, reason: string, waitMs = 45_000): Promise<{ ok: boolean; detail: string }> {
    if (r.state === 'stopped' || r.state === 'failed') {
      const c = r.closure ? JSON.parse(r.closure) as PresentationClosure : null
      return { ok: true, detail: c ? `already ended on ${r.worker}: ${c.reason} (${c.detail})` : `already ${r.state}` }
    }
    this.setStop(r, reason)
    const end = Date.now() + waitMs
    for (;;) {
      const f = this.row(r.id)!
      if (f.state === 'stopped' || f.state === 'failed') {
        const c = f.closure ? JSON.parse(f.closure) as PresentationClosure : null
        return { ok: true, detail: `ended on ${f.worker}, cleanup verified: ${c?.reason ?? f.state} (${c?.detail ?? f.detail ?? ''})` }
      }
      if (Date.now() > end) return { ok: false, detail: f.stop_dispatched ? `stop delivered to ${f.worker} at ${f.stop_dispatched}; its end is not verified yet (retried; Observer watches the obligation)` : `stop awaiting delivery to ${f.worker} (no heartbeat took it yet): WFE keeps it until the worker reports` }
      await sleep(1000)
    }
  }

  // The frozen bundle of an opening dispatched to this worker: its content folder and files (worker-relative paths).
  // Only for the opening's own worker while it may still launch; never for a stopped or ended one.
  async bundleFor(worker: string, receipt: string): Promise<{ dir: string; files: { path: string; sha256: string; executable: boolean }[] }> {
    const r = this.one<InstanceRow>('SELECT * FROM instances WHERE receipt = ?', receipt)
    if (!r || r.kind !== 'native') throw new RequestError(404, `no native opening ${receipt}`, { code: 'native-unknown' })
    if (r.worker !== worker) throw new RequestError(403, `opening ${receipt} is for ${r.worker}, not ${worker}`, { code: 'native-foreign' })
    if (r.state !== 'starting' || r.stop_at) throw new RequestError(409, `opening ${receipt} is ${r.state}${r.stop_at ? ' and stopped' : ''}; nothing is fetched for it`, { code: 'native-closed' })
    const ws = await this.wsOf(r.workspace)
    const ref = { workflow: r.workflow, run: r.run }
    const p = (await readRun(ws, ref)).record?.presentations?.[r.presentation]
    if (!p || p.revision !== r.revision) throw new RequestError(409, `presentation ${r.presentation} is not in its run as opened`, { code: 'presentation-changed' })
    const dir = await inside((await runSpace(ws, ref)).root, `${p.folder}/content`)
    const pre = `${p.folder}/content/`
    return { dir, files: p.files.filter(f => f.path.startsWith(pre)).map(f => ({ path: f.path.slice(pre.length), sha256: f.sha256, executable: (p.executables ?? []).includes(f.path.slice(p.folder.length + 1)) })) }
  }

  nativeView(r: InstanceRow): NativeView {
    const hb = r.worker ? workerFacts(this.ctx.area, r.worker) : null
    const ob = r.observed ? JSON.parse(r.observed) as { state: string; ready: boolean } : null
    const scanAt = ((hb?.facts as { managed?: { inspection?: { at?: string } } } | undefined)?.managed?.inspection?.at) ?? null
    const fresh = !!hb && hb.ageSeconds <= 120 && !!r.observed_at && Date.now() - Date.parse(r.observed_at) < 120_000
    return {
      instance: r.id, worker: r.worker!, launch: r.launch!, receipt: r.receipt!, state: r.state, requestedBy: r.requested_by, closer: r.closer, expires: r.expires, review: r.review, ready: r.ready_at,
      stop: r.stop_at ? { reason: r.stop_reason ?? '', at: r.stop_at, dispatched: r.stop_dispatched } : null, startDispatched: r.start_dispatched,
      closure: r.closure ? JSON.parse(r.closure) as PresentationClosure : null,
      evidence: { state: ob?.state ?? null, ready: !!ob?.ready, workerAgeSeconds: hb ? Math.round(hb.ageSeconds) : null, scanAt, fresh, why: !hb ? `${r.worker} never reported` : hb.ageSeconds > 120 ? `no heartbeat from ${r.worker} for ${Math.round(hb.ageSeconds)} s: the last verified state is shown` : !r.observed_at ? 'not reported by the worker yet' : null },
    }
  }
  nativeRows(o: { open?: boolean } = {}): InstanceRow[] {
    return o.open ? this.all<InstanceRow>('SELECT * FROM instances WHERE kind = \'native\' AND state IN (\'starting\', \'serving\', \'stopping\') ORDER BY created') : this.all<InstanceRow>('SELECT * FROM instances WHERE kind = \'native\' ORDER BY created')
  }

  // ---- views and recovery -------------------------------------------------------------------

  async view(ws: Workspace, rec: RunRecord): Promise<PresentationView[]> {
    const ref = { workflow: rec.workflow, run: rec.run }
    const out: PresentationView[] = []
    for (const p of Object.values(rec.presentations ?? {})) {
      const rows = this.instancesOf(ws.reg.id, ref, p.id)
      const row = rows.find(r => r.id === p.instance) ?? rows.at(-1)
      const observed = row && row.state !== 'stopped' && row.state !== 'failed' ? { ...(await this.observe(row)), instance: row.id, port: row.port, pid: row.pid, state: row.state } : row ? { alive: false, identity: false, detail: row.detail ?? row.state, instance: row.id, port: row.port, pid: row.pid, state: row.state } : null
      const addr = row ? this.urlOf(row) : null
      const live = isOpen(p) && !!observed?.alive && !!observed.identity
      const reviews = this.usagesOf(ws.reg.id, ref, p.id).filter(u => u.state === 'active').map(u => ({ review: u.review, mode: u.mode, instance: u.instance }))
      if (isNative(p)) {
        const nrow = rows.filter(r => r.kind === 'native').at(-1)
        const nv = nrow ? this.nativeView(nrow) : null
        const nlive = !!nv && nrow!.state === 'serving' && nv.evidence.fresh && nv.evidence.ready && nv.evidence.state !== 'ended'
        out.push({ id: p.id, title: p.title, node: p.node, revision: p.revision, state: p.state, instance: p.instance, url: null, local: false, observed: null, live: nlive, files: p.files.length, reviews,
          kind: 'native', native: { platform: p.native!.platform, launch: p.native!.launch, requires: p.native!.requires, opening: nv, manual: manualText(rec, p) } })
        continue
      }
      out.push({ id: p.id, title: p.title, node: p.node, revision: p.revision, state: p.state, instance: p.instance, url: addr?.url ?? null, local: addr?.local ?? true, observed, live, files: p.files.length, reviews, kind: 'web', native: null })
    }
    return out
  }

  // The address of an instance, for messages (resolved when rendered).
  async address(instance: string | null): Promise<{ url: string; local: boolean; live: boolean } | null> {
    const row = instance ? this.row(instance) : undefined
    if (!row || row.kind === 'native') return null // a desktop app has no link
    const seen = row.state === 'serving' ? await this.observe(row) : null
    return { ...this.urlOf(row), live: !!seen?.alive && !!seen.identity }
  }

  // After a restart: instances whose process is gone are marked so here.
  // Records change only through start or stop, which the person or the
  // executing agent chooses.
  async reconcile(): Promise<string[]> {
    const notes: string[] = []
    for (const row of this.all<InstanceRow>('SELECT * FROM instances WHERE state IN (\'starting\', \'serving\', \'stopping\')')) {
      if (row.kind === 'native' || row.host !== hostname()) continue // native openings are reconciled from their worker's reports
      const seen = await this.observe(row)
      if (seen.alive && seen.identity) continue
      if (row.state === 'starting' && Date.now() - Date.parse(row.created) < 30_000) continue
      if (!seen.alive && !seen.identity) {
        this.set(row.id, { state: 'stopped', detail: `found gone by reconcile (was ${row.state})` })
        notes.push(`${row.workspace} ${row.workflow}/${row.run} ${row.presentation}: instance ${row.id} is gone; the run still records it until \`agdev core present start\` or \`stop\``)
      } else notes.push(`${row.workspace} ${row.workflow}/${row.run} ${row.presentation}: instance ${row.id}: ${seen.detail}`)
    }
    return notes
  }
}

// fixes/stall p7: a worker's last heartbeat facts, read from the exec store of this area (read only).
export function workerFacts(area: string, worker: string): { facts: Record<string, unknown>; ageSeconds: number } | null {
  let db: ReadDb | null = null
  try {
    db = new ReadDb(join(area, '.local', 'exec', 'exec.sqlite'), { readOnly: true })
    const r = db.prepare('SELECT at, offer FROM heartbeat WHERE name = ?').get(worker) as { at: string; offer: string | null } | undefined
    if (!r) return null
    const facts = (r.offer ? (JSON.parse(r.offer) as { facts?: Record<string, unknown> }).facts : undefined) ?? {}
    return { facts, ageSeconds: (Date.now() - Date.parse(r.at)) / 1000 }
  } catch { return null } finally { try { db?.close() } catch { /* closed */ } }
}

// How the person launches a native presentation by hand: the frozen folder and command. A manual launch is the
// person's own process: WFE neither tracks nor stops it.
export function manualText(rec: RunRecord, p: Presentation): string {
  const n = p.native!
  const cmd = n.launch ? `"${p.folder}/${n.launch}"${n.args.length ? ` ${n.args.map(a => JSON.stringify(a)).join(' ')}` : ''}` : null
  return [`Frozen bundle (revision ${p.revision.slice(7, 19)}…, ${n.platform}): ${p.folder}/content/ in ${rec.project}'s run copy.`, cmd ? `Launch: ${cmd}` : null, n.manual ? `How: ${n.manual}` : null,
    n.requires.length ? `Needs: ${n.requires.join(', ')}` : null, 'A window launched by hand is your own: WFE does not track, protect or stop it.'].filter(Boolean).join('\n')
}

// For a reader without a store of its own (conversations): the address of
// an instance, or null when this area has no present store.
export function presenterOf(area: string, registryFile: string): Presenter | null {
  try { return new Presenter({ area, registryFile }) } catch { return null }
}
export const presentRoot = (area: string) => resolve(area, '.local', 'present')
