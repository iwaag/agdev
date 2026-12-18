// The coordinator's routes for remote workers (project_migration p7,
// docs/workers.md): `/api/workers/<id>/<action>`. Every state transition is
// the ExecStore's own operation, the one the local worker reaches through the
// CLI; these routes only carry it. Writes need the worker's token
// (Authorization: Bearer, the content of its tokenFile in workers.json) and
// act for that worker only. `GET /api/workers` (every worker's state) is a read.
//
// Besides the executor's protocol a worker moves files of the runs assigned
// to it between its copy and the coordinator's record copy (tar streams,
// confined to the record copy's tree, never its run.json), ships its attempt
// logs, and forwards its agents' `wfe` commands (`cli`): the coordinator's
// own agdev core runs them in the record copy.
import { instanceMismatch } from './version.ts'
import { spawn } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, open, readFile, readdir, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ExecStore, HostOffer, WorkerFacts } from './exec.ts'
import type { RepoStep } from './publish.ts'
import { readRun, RUN_FILE, runDir } from './runs.ts'
import { treeSpace } from './runspace.ts'
import { loadRegistry, observe } from './registry.ts'
import { RequestError, Workspace } from './workspace.ts'
import { thePerson } from './person.ts'
import { isFrozenRunFile, type RunRef } from '../shared/run.ts'

// The internal built-in entry (agdev_core_redesign p6): the coordinator runs a worker's unprefixed argv with it.
const CORE_CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'core.ts')
const MAX_JSON = 8 * 1024 * 1024
const CLI_TIMEOUT_MS = 30 * 60_000

export interface WorkerRouteConfig { exec: ExecStore; registryFile: string; area: string }

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}
async function json(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) { size += (c as Buffer).length; if (size > MAX_JSON) throw new RequestError(413, 'request body too large'); chunks.push(c as Buffer) }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { throw new RequestError(400, 'invalid JSON body') }
}
const str = (v: unknown, what: string) => { if (typeof v !== 'string' || !v) throw new RequestError(400, `${what} is required`); return v }

// The worker's token, compared in constant time; a worker without a
// tokenFile cannot write over HTTP (the local one uses the CLI).
async function authorize(cfg: WorkerRouteConfig, req: IncomingMessage, worker: string) {
  const wrong = instanceMismatch(dirname(cfg.registryFile), String(req.headers['x-agdev-instance'] ?? '') || undefined)
  if (wrong) throw new RequestError(409, wrong, { code: 'wrong-instance' })
  const w = cfg.exec.workers().workers[worker]
  if (!w) throw new RequestError(404, `worker "${worker}" is not a worker of this area`, { code: 'worker-unknown' })
  if (!w.tokenFile) throw new RequestError(403, `worker "${worker}" has no token on the coordinator (workers.json tokenFile)`)
  const want = (await readFile(w.tokenFile, 'utf8')).trim()
  const got = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1]?.trim() ?? ''
  const a = Buffer.from(want), b = Buffer.from(got)
  if (!want || a.length !== b.length || !timingSafeEqual(a, b)) throw new RequestError(401, `not authorized as worker "${worker}"`)
}

// The record copy of a run assigned to this worker; refused for any other run.
async function runOfWorker(cfg: WorkerRouteConfig, worker: string, workspace: string, ref: RunRef): Promise<{ ws: Workspace; tree: string; record: string | null }> {
  const reg = (await loadRegistry(cfg.registryFile)).workspaces.find(w => w.id === workspace)
  if (!reg) throw new RequestError(404, `workspace "${workspace}" is not registered`)
  if (!(await observe(reg)).available) throw new RequestError(409, `workspace "${workspace}" is not available`)
  const ws = new Workspace(reg)
  const space = await treeSpace(ws, ref) // a run without its tree takes no files: a delayed upload cannot resurrect it
  if (!space.copyOf) throw new RequestError(409, `run ${ref.workflow}/${ref.run} has no record copy`)
  const rec = (await readRun(space, ref)).record
  if (!rec) throw new RequestError(409, `run ${ref.workflow}/${ref.run} cannot be read`)
  const node = cfg.exec.nodeOf(rec)
  if (node !== worker) throw new RequestError(403, `run ${ref.workflow}/${ref.run} is performed by ${node}, not by ${worker}`, { code: 'run-foreign' })
  return { ws, tree: space.root, record: space.copyOf.recordRoot ?? null }
}
const refOf = (q: URLSearchParams | Record<string, unknown>) => {
  const get = (k: string) => (q instanceof URLSearchParams ? q.get(k) : q[k]) as string | null | undefined
  return { workspace: str(get('workspace'), 'workspace'), ref: { workflow: str(get('workflow'), 'workflow'), run: str(get('run'), 'run') } }
}
// A path relative to a record copy's tree: no absolute path, no `..`, not
// into Git's own data.
function confined(tree: string, rel: string): string {
  const n = normalize(rel)
  if (!rel || n.startsWith('..') || n.startsWith(sep) || n.split(sep).includes('.git') || n.split(sep).includes('..')) throw new RequestError(400, `path "${rel}" is outside the run's copy`)
  return join(tree, n)
}

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256')
  for await (const c of createReadStream(file)) h.update(c as Buffer)
  return h.digest('hex')
}
// Every regular file below these paths of the tree, with its digest.
export async function manifestOf(tree: string, paths: string[], skip: (rel: string) => boolean = () => false): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (rel: string) => {
    const abs = join(tree, rel)
    const st = await stat(abs).catch(() => null)
    if (!st) return
    if (st.isDirectory()) { for (const e of await readdir(abs)) if (e !== '.git') await walk(rel === '.' ? e : join(rel, e)); return }
    if (st.isFile() && !skip(rel)) out[rel.split(sep).join('/')] = await sha256File(abs)
  }
  for (const p of paths) await walk(normalize(p))
  return out
}

function tar(args: string[], cwd: string, input?: Buffer): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    // macOS tar would add AppleDouble `._*` entries for extended attributes;
    // a Linux worker extracts them as ordinary files and commits them
    // (project_migration p7).
    const p = spawn('tar', args, { cwd, env: { ...process.env, COPYFILE_DISABLE: '1' } })
    const out: Buffer[] = []; let err = ''
    p.stdout.on('data', d => out.push(d)); p.stderr.on('data', d => { err += d })
    p.on('error', reject)
    p.on('close', code => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: err }))
    p.stdin.on('error', () => {}) // a child that exits without reading closes the pipe; its exit code is the report
    if (input) p.stdin.end(input); else p.stdin.end()
  })
}
async function rawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []; let size = 0
  for await (const c of req) { size += (c as Buffer).length; if (size > limit) throw new RequestError(413, 'body too large'); chunks.push(c as Buffer) }
  return Buffer.concat(chunks)
}

export async function workerRoute(cfg: WorkerRouteConfig, req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<void> {
  const method = req.method ?? 'GET'
  const [worker, action] = parts
  const x = cfg.exec
  if (!worker) {
    if (method === 'GET') return send(res, 200, { workers: x.workersState() })
    throw new RequestError(404, 'no route')
  }
  // worker_gate p1 (docs/workers.md *Accepting new runs*): a person opens or closes a remote worker to new
  // runs from the pages. No token, like the person's other writes from a browser; `by` defaults to the person.
  if (action === 'gate' && method === 'POST') {
    const b = await json(req)
    if (typeof b.accepting !== 'boolean') throw new RequestError(400, 'accepting (true or false) is required')
    const by = typeof b.by === 'string' && b.by.trim() ? b.by.trim() : thePerson() ?? 'person'
    return send(res, 200, { worker: x.setGate(worker, b.accepting, by, typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim() : null) })
  }
  await authorize(cfg, req, worker)
  const q = url.searchParams
  switch (`${method} ${action}`) {
    case 'POST heartbeat': {
      const b = await json(req)
      x.heartbeat(worker, Number(b.pid) || 0, typeof b.detail === 'string' ? b.detail : '', { offer: b.offer as HostOffer | undefined, facts: b.facts as WorkerFacts | undefined })
      // fixes/stall p6: the guarded cleanup repairs this worker is asked to carry out (checked again at dispatch).
      // fixes/stall p7: and the native review windows it is asked to open or stop.
      const { nativeDue } = await import('../cli/cmd-exec.ts')
      return send(res, 200, { ok: true, storageTasks: (await x.storageTasks(worker)).length, cleanups: x.cleanupsDue(worker), presentations: await nativeDue(cfg.area, { ctx: { registryFile: cfg.registryFile } }, worker, b.facts) })
    }
    // fixes/stall p7: the frozen bundle of a native opening dispatched to this worker (a tar of its content files).
    case 'GET present-bundle': {
      const { Presenter } = await import('./present.ts')
      const pr = new Presenter({ registryFile: cfg.registryFile, area: cfg.area })
      try {
        const b = await pr.bundleFor(worker, str(q.get('receipt'), 'receipt'))
        const t = await tar(['-cf', '-', '-C', b.dir, ...b.files.map(f => f.path)], b.dir)
        if (t.code !== 0) throw new RequestError(500, `tar failed: ${t.stderr.trim()}`)
        res.writeHead(200, { 'content-type': 'application/x-tar', 'cache-control': 'no-store' })
        res.end(t.stdout)
        return
      } finally { pr.close() }
    }
    // A worker's copies of deleted runs (fixes/longtask_board p3, docs/storage.md *Lifetime*):
    // its tasks, and its report, which closes the task unless the removal was refused.
    case 'GET storage-tasks': return send(res, 200, { tasks: await x.storageTasks(worker) })
    case 'POST storage-report': {
      const b = await json(req)
      const { workspace, ref } = refOf(b)
      const t = (await x.storageTasks(worker)).find(k => k.workspace === workspace && k.workflow === ref.workflow && k.run === ref.run)
      if (t && b.state !== 'refused') await x.storageTaskDone(worker, t)
      return send(res, 200, { accepted: true })
    }
    case 'POST claim': {
      const b = await json(req)
      return send(res, 200, await x.claim(typeof b.backend === 'string' ? b.backend : null, (b.offer ?? {}) as HostOffer, { worker, receipt: typeof b.receipt === 'string' ? b.receipt : undefined, facts: (b.facts ?? {}) as WorkerFacts, lane: typeof b.lane === 'string' ? b.lane : undefined }))
    }
    case 'POST started': { const b = await json(req); x.started(str(b.attempt, 'attempt'), Number(b.pid), worker); return send(res, 200, { ok: true }) }
    case 'POST finished': {
      const b = await json(req)
      const r = await x.finished(str(b.attempt, 'attempt'), { code: typeof b.code === 'number' ? b.code : null, signal: typeof b.signal === 'string' ? b.signal : null, lost: b.lost === true, interrupted: typeof b.interrupted === 'string' ? b.interrupted : undefined, attached: typeof b.attached === 'string' ? b.attached : undefined, kind: typeof b.kind === 'string' ? b.kind : undefined }, worker)
      return send(res, 200, { ok: true, ...r })
    }
    case 'POST session': {
      const b = await json(req)
      return send(res, 200, { ok: true, ...await x.session(str(b.attempt, 'attempt'), typeof b.attached === 'string' ? { attached: b.attached } : { missing: typeof b.missing === 'string' ? b.missing : '' }, worker) })
    }
    case 'POST context': {
      const b = await json(req)
      return send(res, 200, { ok: true, ...await x.contextDelivery(str(b.attempt, 'attempt'), { delivered: b.delivered === true, detail: typeof b.detail === 'string' ? b.detail : undefined }, worker) })
    }
    // Project services (fixes/project-services, docs/services.md): what this
    // node should run, and what its pass left.
    // `secrets` (service_needs p1): the values of this worker's own services' declared secrets, and of no other node's.
    // `trials` (service_needs p2): the tried services this worker holds, apart from `services`: a worker of an older release
    // ignores them (taken for live services, it would move the live one to a run's commit).
    case 'GET services': { const m = await import('./services.ts'); const services = await m.desiredFor(cfg.area, worker), trials = await m.trialsFor(cfg.area, worker); return send(res, 200, { services, trials, env: await m.serviceEnv(cfg.area), secrets: await m.secretsFor(cfg.area, [...services, ...trials]) }) }
    case 'POST services': {
      const b = await json(req)
      x.reportServices(worker, Array.isArray(b.services) ? b.services as import('../shared/services.ts').ServiceReport[] : [])
      return send(res, 200, { ok: true })
    }
    // fixes/stall p5 (docs/workers.md *Managed processes*): the worker's durable managed processes and their results.
    case 'POST processes': { const b = await json(req); return send(res, 200, await x.processSync(worker, { instances: Array.isArray(b.instances) ? b.instances as never : [], results: Array.isArray(b.results) ? b.results as never : [], repairs: Array.isArray(b.repairs) ? b.repairs as never : [], refusals: Array.isArray(b.refusals) ? b.refusals as never : [] })) }
    case 'GET stops': return send(res, 200, x.stopsDue(worker).map(a => ({ id: a.id, pid: a.pid, run: `${a.workflow}/${a.run}`, workspace: a.workspace, requested: a.stop_requested })))
    case 'GET due': return send(res, 200, x.workerDue(worker))
    // idle_cost_watch p3: the executor's cheap check before a claim. `queued: false` lets it skip one ordinary claim;
    // the claim itself stays authoritative (placement, admission, holds, drain, receipts).
    case 'GET queued': return send(res, 200, { queued: x.anyQueued() })
    case 'POST checkpoint': {
      const b = await json(req)
      return send(res, 200, await x.workerCheckpoint(Number(b.id), worker, { state: b.state as never, steps: (b.steps ?? []) as RepoStep[], error: typeof b.error === 'string' ? b.error : undefined }))
    }
    // An attempt's log: appended at the offset the worker shipped to.
    case 'GET log': case 'POST log': {
      const a = x.fence(str(q.get('attempt'), 'attempt'), worker)
      if (!a.log) throw new RequestError(409, `attempt ${a.id} has no log here`)
      await mkdir(dirname(a.log), { recursive: true })
      const size = (await stat(a.log).catch(() => null))?.size ?? 0
      if (method === 'GET') return send(res, 200, { size })
      const offset = Number(q.get('offset'))
      const data = await rawBody(req, 16 * 1024 * 1024)
      if (!Number.isInteger(offset) || offset < 0) throw new RequestError(400, 'offset is required')
      if (offset > size) return send(res, 409, { error: `the log here has ${size} bytes; ship from there`, size })
      const skip = size - offset
      if (skip < data.length) { const f = await open(a.log, 'a'); try { await f.write(data.subarray(skip)) } finally { await f.close() } }
      return send(res, 200, { size: Math.max(size, offset + data.length) })
    }
    case 'POST manifest': {
      const b = await json(req)
      const { workspace, ref } = refOf(b)
      const { tree } = await runOfWorker(cfg, worker, workspace, ref)
      const paths = (Array.isArray(b.paths) ? b.paths : []).map(p => { confined(tree, String(p)); return String(p) })
      return send(res, 200, { files: await manifestOf(tree, paths) })
    }
    // Files from the worker's copy into the record copy (a tar stream).
    // The run's run.json is the coordinator's: an entry for it is refused.
    case 'PUT files': {
      const { workspace, ref } = refOf(q)
      const { tree } = await runOfWorker(cfg, worker, workspace, ref)
      const data = await rawBody(req, 8 * 1024 * 1024 * 1024)
      const list = await tar(['-tf', '-'], tree, data)
      if (list.code !== 0) throw new RequestError(400, `not a tar stream: ${list.stderr.trim()}`)
      const record = `${runDir(ref)}/${RUN_FILE}`
      const names = list.stdout.toString('utf8').split('\n').filter(Boolean)
      for (const n of names) { confined(tree, n.replace(/\/$/, '') || '.'); if (normalize(n) === normalize(record)) throw new RequestError(400, `${record} is the coordinator's record; it is never uploaded`) }
      // The run's frozen files are checked by hash on every read: an upload
      // that changes one would make the record unreadable, so it is refused
      // whole, with the files named (double_layer_network p2).
      const changed: string[] = []
      for (const n of names.filter(n => !n.endsWith('/') && isFrozenRunFile(ref, n))) {
        const mine = await tar(['-xOf', '-', n], tree, data)
        const here = await readFile(join(tree, n)).catch(() => null)
        if (mine.code !== 0 || !here || !here.equals(mine.stdout)) changed.push(n)
      }
      if (changed.length) throw new RequestError(409, `refused: the upload changes the run's frozen definition (${changed.join(', ')}). These files are fixed when the run is created and checked by hash; restore them in your copy (git checkout or the record's copy) and change the workflow with agdev core run adjust instead`, { frozen: changed })
      // -P: the run folder is a link to the durable record (improve_wfrun p2),
      // which a macOS tar otherwise refuses to extract through; every name was
      // confined above.
      const x2 = await tar(['-xPf', '-'], tree, data)
      if (x2.code !== 0) throw new RequestError(500, `tar failed: ${x2.stderr.trim()}`)
      return send(res, 200, { ok: true, files: names.filter(n => !n.endsWith('/')).length })
    }
    // Files of the record copy for the worker (a tar stream of the paths).
    case 'GET files': {
      const { workspace, ref } = refOf(q)
      const { tree, record } = await runOfWorker(cfg, worker, workspace, ref)
      const paths = q.getAll('path').filter(p => { confined(tree, p); return existsSync(join(tree, p)) })
      if (!paths.length) { res.writeHead(204); res.end(); return }
      // The run's folder is read from the durable record, not through its link.
      const own = record ? paths.filter(p => normalize(p) === runDir(ref) || normalize(p).startsWith(`${runDir(ref)}/`)) : []
      const rest = paths.filter(p => !own.includes(p))
      const t = await tar(['-cf', '-', '--exclude', '.git', ...(own.length ? ['-C', record!, ...own] : []), ...(rest.length ? ['-C', tree, ...rest] : [])], tree)
      if (t.code !== 0) throw new RequestError(500, `tar failed: ${t.stderr.trim()}`)
      res.writeHead(200, { 'content-type': 'application/x-tar', 'cache-control': 'no-store' })
      res.end(t.stdout)
      return
    }
    // ensure_notification p4 (docs/person-requests.md *Registrations from a worker*): registrations this worker kept
    // while the coordinator could not be reached, applied here in order and by receipt. The worker is the token's;
    // the attempt must be this worker's and the entry kept while it was open (an ended attempt decides nothing for
    // the person); the receipt resolves a lost answer. Every entry is applied before the view is refreshed, so an add
    // and its close kept together never show as open. A refusal is final and goes back to the worker's maintenance.
    case 'POST person-requests': {
      const b = await json(req)
      if (!Array.isArray(b.entries) || b.entries.length > 200) throw new RequestError(400, 'entries is a list (at most 200)')
      const { personRequestIndex } = await import('./personRequestIndex.ts')
      let idx: import('./personRequestIndex.ts').PersonRequestIndex
      try { idx = personRequestIndex(cfg.area) } catch (e) { throw new RequestError(503, `no request index: ${(e as Error).message}`) }
      const results = applyKept(idx, cfg.exec, worker, b.entries as Record<string, unknown>[], thePerson())
      // refusals go to maintenance here too, with the original entry (beside the host journal's refusals)
      const refused = results.map((r, i) => ({ r, e: (b.entries as unknown[])[i] })).filter(x => x.r.outcome === 'refused')
      if (refused.length) {
        const { journalDir } = await import('./personRequestJournal.ts')
        const dir = join(journalDir(cfg.area), 'refused')
        await mkdir(dir, { recursive: true })
        const { writeFile } = await import('node:fs/promises')
        for (const x of refused) await writeFile(join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-worker-${worker}-${createHash('sha256').update(x.r.receipt).digest('hex').slice(0, 8)}.json`), `${JSON.stringify({ worker, refused: x.r.reason, entry: x.e }, null, 1)}\n`)
      }
      return send(res, 200, { results })
    }
    // An agent's wfe command, run by the coordinator's own wfe in the record
    // copy (or in the area when it names no run).
    case 'POST cli': {
      const b = await json(req)
      const argv = (Array.isArray(b.argv) ? b.argv : []).map(v => {
        if (typeof v === 'string') return v
        if (v && typeof v === 'object' && typeof (v as { tree?: unknown }).tree === 'string') return { tree: String((v as { tree: string }).tree) }
        throw new RequestError(400, 'argv entries are text or {tree: <relative path>}')
      })
      // Service secrets are set on the coordinator's host by the owner, never through a worker (service_needs p1).
      const words = argv.filter((v): v is string => typeof v === 'string' && !v.startsWith('-'))
      if (words[0] === 'services' && words[1] === 'secret') throw new RequestError(403, 'agdev core services secret is for the owner on the coordinator\'s host; a worker does not set or list secrets', { code: 'secret-refused' })
      let cwd = cfg.area, root: string | null = null
      if (typeof b.workspace === 'string' && b.workspace) {
        const { workspace, ref } = refOf(b)
        const { tree } = await runOfWorker(cfg, worker, workspace, ref)
        root = tree
        cwd = typeof b.rel === 'string' && b.rel && b.rel !== '.' ? confined(tree, b.rel) : tree
        if (!existsSync(cwd)) cwd = tree
      }
      const attempt = typeof b.attempt === 'string' && b.attempt ? x.fence(b.attempt, worker).id : null
      const args = argv.map(v => (typeof v === 'string' ? v : root ? confined(root, v.tree) : (() => { throw new RequestError(400, 'a tree path needs a run') })()))
      const r = await runCli(cfg, args, cwd, attempt, typeof b.stdin === 'string' ? b.stdin : null, worker)
      return send(res, 200, { ...r, root })
    }
  }
  throw new RequestError(404, `no route for ${method} /api/workers/${worker}/${action ?? ''}`)
}

// ensure_notification p4: a worker's kept registrations, in order (the route above; exported for the scratch replay).
export type KeptOutcome = { receipt: string; outcome: 'registered' | 'settled' | 'refused'; id?: string; reason?: string }
export function applyKept(idx: import('./personRequestIndex.ts').PersonRequestIndex, exec: Pick<ExecStore, 'fence'>, worker: string, entries: Record<string, unknown>[], person: string | null): KeptOutcome[] {
  const results: KeptOutcome[] = []
  for (const raw of entries) {
    const receipt = typeof raw?.receipt === 'string' ? raw.receipt : ''
    const refuse = (reason: string) => results.push({ receipt, outcome: 'refused', reason })
    try {
      if (!receipt) { refuse('no receipt'); continue }
      if (raw.op !== 'add' && raw.op !== 'close') { refuse(`op ${String(raw.op)} is not kept (add, close only)`); continue }
      if (raw.worker !== worker) { refuse(`kept by ${String(raw.worker)}, delivered by ${worker}`); continue }
      const actor = typeof raw.actor === 'string' && raw.actor.trim() ? raw.actor.trim() : null
      if (!actor) { refuse('no original actor (--by or the attempt\'s agent)'); continue }
      const queuedAt = typeof raw.queuedAt === 'string' ? raw.queuedAt : ''
      if (Number.isNaN(Date.parse(queuedAt))) { refuse('no time it was kept'); continue }
      const attempt = typeof raw.attempt === 'string' && raw.attempt ? raw.attempt : null
      if (attempt) {
        let a: import('./exec.ts').AttemptRow
        try { a = exec.fence(attempt, worker) } catch (e) { refuse(`attempt: ${(e as Error).message}`); continue }
        if (a.ended && Date.parse(queuedAt) > Date.parse(a.ended) + 60_000) { refuse(`attempt-expired: kept at ${queuedAt}, after attempt ${attempt} ended at ${a.ended}: an ended attempt cannot register or close for the person`); continue }
        const run = raw.run as { workspace?: string; workflow?: string; run?: string } | null
        if (run && (run.workspace !== a.workspace || run.workflow !== a.workflow || run.run !== a.run)) { refuse(`the entry names ${run.workspace}/${run.workflow}/${run.run}, but attempt ${attempt} is of ${a.workspace}/${a.workflow}/${a.run}`); continue }
      }
      const bd = (raw.body ?? {}) as Record<string, unknown>
      const strs = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined
      const kept = `kept on worker ${worker} at ${queuedAt}${attempt ? ` (attempt ${attempt})` : ''}`
      if (raw.op === 'add') {
        const r = idx.addManual({ ...(typeof bd.id === 'string' ? { id: bd.id } : {}), text: String(bd.text ?? ''), why: String(bd.why ?? ''), ...(typeof bd.needs === 'string' ? { needs: bd.needs } : {}), ...(typeof bd.project === 'string' ? { project: bd.project } : {}), ...(typeof bd.url === 'string' ? { url: bd.url } : {}), ...(strs(bd.blocks)?.length ? { blocks: strs(bd.blocks) } : {}), ...(typeof bd.basis === 'string' ? { basis: bd.basis } : {}), evidence: [...(strs(bd.evidence) ?? []), kept], origin: typeof bd.origin === 'string' ? bd.origin : kept, ...(typeof bd.doneWhen === 'string' ? { doneWhen: bd.doneWhen } : {}), by: actor, receipt }, person)
        results.push({ receipt, outcome: r.duplicate ? 'settled' : 'registered', id: r.request.id })
      } else {
        const r = idx.closeManual(String(bd.id ?? ''), { outcome: bd.outcome as 'done', by: actor, evidence: `${String(bd.evidence ?? '')} (${kept})`, receipt })
        results.push({ receipt, outcome: r.duplicate ? 'settled' : 'registered', id: r.request.id })
      }
    } catch (e) { refuse((e as Error).message.slice(0, 500)) }
  }
  return results
}

function runCli(cfg: WorkerRouteConfig, args: string[], cwd: string, attempt: string | null, stdin: string | null, worker: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string> = { ...process.env as Record<string, string>, WFE_REGISTRY: cfg.registryFile, WFE_AREA: cfg.area, NO_COLOR: '1' }
    delete env.WFE_ATTEMPT; delete env.WFE_COORDINATOR
    if (attempt) env.WFE_ATTEMPT = attempt
    // p9: a forwarded call is the worker's, never the local operator's (cli/cmd-commands.ts).
    env.AGDEV_FORWARDED_BY = worker
    const p = spawn(process.execPath, [CORE_CLI, ...args], { cwd, env })
    let out = '', err = ''
    const timer = setTimeout(() => p.kill('SIGTERM'), CLI_TIMEOUT_MS)
    p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
    p.on('error', reject)
    p.on('close', code => { clearTimeout(timer); resolve({ code: code ?? 1, stdout: out, stderr: err }) })
    p.stdin.on('error', () => {}) // a child that exits without reading closes the pipe; its exit code is the report
    p.stdin.end(stdin ?? '')
  })
}
