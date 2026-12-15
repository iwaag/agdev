// Version-2 project commands, the client (agdev_core_redesign p9, docs/services.md *Commands, version 2*): typed
// arguments bound from argv, a preflight of the running provider against the declaration discovery gave, then one
// of four request forms, each sent from this machine to the discovered origin only:
//
//   get       a fixed GET (as version 1)
//   json      POST of the arguments as one JSON object; {ok, result} | {ok: false, code, error, retryable}
//   upload    the explicit local file or folder: prepare (file list), checksummed chunks, finalize → a receipt
//   download  an exact version: its manifest, then ranges by ordinal, verified, into a fresh folder
//
// A write carries a grant from the coordinator (cli/cmd-commands.ts). No worker token, cookie or local path ever goes
// to a provider; redirects are refused; requests, answers, files and chunks are bounded.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalJson } from '../shared/canonical.ts'
import type { CommandArg, CommandView } from '../shared/commands.ts'

export const PROTOCOL = 'ag.agdev-transfer.v1'
export const PROVIDER_PATH = '/.well-known/agdev/commands'
export const LIMITS = { files: 20_000, chunk: 8 * 1024 * 1024, control: 8 * 1024 * 1024, argText: 4096, argsJson: 64 * 1024, idleMs: 60_000, putRetries: 5, grantRenewals: 8 }
const CORE_CLI = join(dirname(fileURLToPath(import.meta.url)), 'core.ts')

export class CommandFailure extends Error {
  code: string; extra: Record<string, unknown>; exit: number
  constructor(code: string, message: string, extra: Record<string, unknown> = {}, exit = 1) { super(message); this.code = code; this.extra = extra; this.exit = exit }
}
const failure = (code: string, message: string, extra: Record<string, unknown> = {}, exit = 1): never => { throw new CommandFailure(code, message, extra, exit) }

// ---- arguments ----------------------------------------------------------------------------------

export interface Bound { body: Record<string, unknown>; source?: string; destination?: string }
// argv after the verb (without --json/--help) → the JSON arguments, or a usage failure (exit 2) before anything is asked.
export function bindArgs(c: Pick<CommandView, 'args' | 'usage'>, rest: string[]): Bound {
  const specs = c.args ?? []
  const named = new Map(specs.filter(a => a.position === undefined).map(a => [a.name, a]))
  const positional = specs.filter(a => a.position !== undefined)
  const values = new Map<string, unknown>()
  const pos: string[] = []
  let literal = false
  const bad = (m: string) => failure('usage', `${m} (usage: ${c.usage})`, {}, 2)
  const put = (a: CommandArg, raw: string | true) => {
    let v: unknown = raw
    if (a.type === 'flag') v = true
    else if (typeof raw !== 'string') bad(`--${a.name} needs a value`)
    else if (raw.length > LIMITS.argText) bad(`--${a.name} is longer than ${LIMITS.argText} characters`)
    else if (a.type === 'integer') { if (!/^-?[0-9]{1,15}$/.test(raw)) bad(`${a.position !== undefined ? `<${a.name}>` : `--${a.name}`} takes an integer, not "${raw}"`); v = Number(raw) }
    if (a.repeat) values.set(a.name, [...((values.get(a.name) as unknown[]) ?? []), v])
    else if (values.has(a.name)) bad(`${a.position !== undefined ? `<${a.name}>` : `--${a.name}`} is given once`)
    else values.set(a.name, v)
  }
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]
    if (literal || !t.startsWith('--') || t === '-') { pos.push(t); continue }
    if (t === '--') { literal = true; continue }
    const eq = t.indexOf('=')
    const name = t.slice(2, eq < 0 ? undefined : eq)
    const a = named.get(name)
    if (!a) bad(`unknown option "--${name}"`)
    if (a!.type === 'flag') { if (eq >= 0) bad(`--${name} is a flag and takes no value`); put(a!, true); continue }
    if (eq >= 0) put(a!, t.slice(eq + 1))
    else { if (i + 1 >= rest.length) bad(`--${name} needs a value`); put(a!, rest[++i]) }
  }
  for (let i = 0; i < pos.length; i++) {
    const a = positional[Math.min(i, positional.length - 1)]
    if (!a || (i >= positional.length && !a.repeat)) bad(`unexpected argument "${pos[i]}"`)
    put(a, pos[i])
  }
  for (const a of specs) if (a.required && !values.has(a.name)) bad(`${a.position !== undefined ? `<${a.name}>` : `--${a.name}`} is required`)
  const out: Bound = { body: {} }
  for (const [k, v] of values) {
    const a = specs.find(x => x.name === k)!
    if (a.type === 'local-source') out.source = resolve(String(v))
    else if (a.type === 'local-destination') out.destination = resolve(String(v))
    else out.body[k] = v
  }
  if (JSON.stringify(out.body).length > LIMITS.argsJson) bad(`the arguments are larger than ${LIMITS.argsJson} bytes`)
  return out
}

// ---- HTTP -------------------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const clean = (t: unknown, n = 500) => String(t ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, n)
const SAFE_EXTRA = ['retryable', 'artifactId', 'key', 'next', 'session', 'job', 'ordinal']
interface Answer { status: number; json?: Record<string, unknown>; bytes?: Buffer; headers: Headers }
async function request(origin: string, path: string, o: { method?: 'GET' | 'POST'; json?: unknown; bytes?: Buffer; headers?: Record<string, string>; maxBytes?: number }): Promise<Answer> {
  const url = new URL(path, origin)
  if (url.origin !== origin || url.pathname !== path) failure('invalid-target', `${path} does not stay on ${origin}`)
  const where = `${url.origin}${url.pathname}`
  const headers: Record<string, string> = { accept: 'application/json, application/octet-stream', ...o.headers }
  let body: Uint8Array | string | undefined
  if (o.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(o.json); if (body.length > LIMITS.control) failure('invalid-source', `the control request is larger than ${LIMITS.control} bytes`) }
  else if (o.bytes) { headers['content-type'] = 'application/octet-stream'; body = new Uint8Array(o.bytes) }
  const signal = AbortSignal.timeout(LIMITS.idleMs)
  let res: Response
  try { res = await fetch(url, { method: o.method ?? 'POST', headers, body: body as unknown as BodyInit | undefined, redirect: 'manual', credentials: 'omit', signal }) } catch (e) {
    if (signal.aborted) failure('provider-timeout', `${where} did not answer within ${LIMITS.idleMs / 1000} s`, { retryable: true })
    failure('provider-unreachable', `${where} cannot be reached${(e as { cause?: { code?: string } }).cause?.code ? ` (${(e as { cause: { code: string } }).cause.code})` : ''}`, { retryable: true })
  }
  if (res!.status >= 300 && res!.status < 400) { await res!.body?.cancel().catch(() => {}); failure('provider-redirect', `${where} answered a redirect (${res!.status}); redirects are not followed`) }
  const max = o.maxBytes ?? LIMITS.control
  const declared = Number(res!.headers.get('content-length') ?? NaN)
  if (Number.isFinite(declared) && declared > max) { await res!.body?.cancel().catch(() => {}); failure('provider-too-large', `${where} would send ${declared} bytes (limit ${max})`) }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    const reader = res!.body?.getReader()
    if (reader) for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > max) { await reader.cancel().catch(() => {}); failure('provider-too-large', `${where} sent more than ${max} bytes`) } chunks.push(value) }
  } catch (e) { if (e instanceof CommandFailure) throw e; failure(signal.aborted ? 'provider-timeout' : 'provider-unreachable', `${where} broke off its answer`, { retryable: true }) }
  const buf = Buffer.concat(chunks)
  const type = res!.headers.get('content-type') ?? ''
  if (type.startsWith('application/json')) {
    let j: Record<string, unknown>
    try { j = JSON.parse(buf.toString('utf8')) } catch { return failure('provider-invalid-json', `${where} answered something that is not JSON (${size} bytes)`) }
    if (res!.status >= 400 || j?.ok === false) {
      const code = typeof j?.code === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(j.code) ? j.code : 'provider-status'
      failure(code, `${where}: ${clean(j?.error) || `HTTP ${res!.status}`}`, { status: res!.status, ...Object.fromEntries(SAFE_EXTRA.filter(k => j?.[k] !== undefined && (typeof j[k] !== 'string' || (j[k] as string).length < 200)).map(k => [k, j[k]])) })
    }
    return { status: res!.status, json: j!, headers: res!.headers }
  }
  if (res!.status >= 400) failure('provider-status', `${where} answered HTTP ${res!.status}`, { status: res!.status })
  return { status: res!.status, bytes: buf, headers: res!.headers }
}
// better_curator p3: a check that ran and failed answers {ok: true, result, failed: true}: the result is printed as
// usual and the command exits 1 (docs/services.md *Commands, version 2*).
const failedChecks = new WeakSet<object>()
export const failedCheck = (r: unknown) => !!r && typeof r === 'object' && failedChecks.has(r)
const resultOf = (a: Answer): Record<string, unknown> => {
  const r = a.json?.ok === true && 'result' in a.json ? a.json.result : a.json
  if (!r || typeof r !== 'object') return failure('provider-invalid-json', 'the provider answered no result object')
  if (a.json?.ok === true && a.json.failed === true) failedChecks.add(r)
  return r as Record<string, unknown>
}

// ---- preflight --------------------------------------------------------------------------------

// The running process must be this project's service, serve this verb under this declaration digest (given to it
// at start: an older process keeps its old digests) and speak the transfer protocol when the input needs it.
export async function preflight(c: CommandView): Promise<void> {
  const a = await request(c.service_origin!, PROVIDER_PATH, { method: 'GET', maxBytes: 256 * 1024 })
  const p = a.json ?? {}
  if (p.schema !== 'ag.agdev-provider.v1') failure('contract-mismatch', `${c.project}/${c.service} at ${c.service_origin} does not describe itself (GET ${PROVIDER_PATH}); its release predates version-2 commands`)
  if (p.project !== c.project || p.service !== c.service) failure('contract-mismatch', `${c.service_origin} is ${clean(p.project, 64)}/${clean(p.service, 64)}, not ${c.project}/${c.service}; discover again`)
  const theirs = (p.commands as Record<string, unknown> | undefined)?.[c.verb]
  if (theirs !== c.digest) failure('contract-mismatch', theirs ? `the running ${c.project}/${c.service} was started with another declaration of "${c.verb}" (${clean(theirs, 80)}, discovery says ${c.digest}); it restarts at its node's next pass — try again in about a minute` : `the running ${c.project}/${c.service} does not serve "${c.verb}" yet (it was started before the declaration); try again in about a minute`, { retryable: true })
  if ((c.input === 'upload' || c.input === 'download') && !(Array.isArray(p.protocols) && p.protocols.includes(PROTOCOL))) failure('contract-mismatch', `${c.project}/${c.service} does not speak ${PROTOCOL}`)
}

// ---- the coordinator's step (grants, run outputs) ------------------------------------------------

async function coordinator(sub: 'grant' | 'reserve-output' | 'link-output' | 'recover-output' | 'output-evidence', req: Record<string, unknown>): Promise<Record<string, unknown>> {
  const argv = ['command', sub, '--json']
  const input = JSON.stringify(req)
  let r: { code: number; stdout: string; stderr: string }
  if (process.env.WFE_WORKER_AREA && !process.env.WFE_REGISTRY) r = await (await import('./remote.ts')).coordinatorCommand(argv, input)
  else {
    if (!process.env.WFE_REGISTRY) failure('grant-refused', 'no installation is named (no WFE_REGISTRY or WFE_WORKER_AREA); a write needs the coordinator')
    r = await new Promise((res, rej) => {
      const env = { ...process.env }; delete env.AGDEV_FORWARDED_BY
      const p = spawn(process.execPath, [CORE_CLI, ...argv], { env })
      let out = '', err = ''
      p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
      p.on('error', rej); p.on('close', code => res({ code: code ?? 1, stdout: out, stderr: err }))
      p.stdin.end(input)
    })
  }
  let j: Record<string, unknown> | null = null
  try { j = JSON.parse(r.stdout.slice(Math.max(0, r.stdout.indexOf('{')))) } catch { /* below */ }
  if (!j) return failure('coordinator-failed', `the coordinator's step (${sub}) failed: ${clean(r.stderr || r.stdout)}`)
  if (j.ok !== true) { const d = (j.detail ?? {}) as Record<string, unknown>; return failure(typeof d.code === 'string' ? d.code : 'coordinator-refused', clean(j.error), d.retryable ? { retryable: true } : {}) }
  return j
}

// ---- local files -------------------------------------------------------------------------------

interface LocalFile { path: string; abs: string; bytes: number; sha256: string; mtimeMs: number }
// eslint-disable-next-line no-control-regex
const BAD_NAME = /[\u0000-\u001f\u007f\\]/
const SKIP = new Set(['.git', '.DS_Store'])
async function hashFile(abs: string): Promise<string> {
  const h = createHash('sha256'), fh = await open(abs, 'r')
  try { for await (const chunk of fh.createReadStream({ highWaterMark: 1 << 20 })) h.update(chunk as Buffer) } finally { await fh.close().catch(() => {}) }
  return h.digest('hex')
}
async function enumerate(source: string): Promise<LocalFile[]> {
  const st = await lstat(source).catch(() => null)
  if (!st) failure('invalid-source', `${source} does not exist`)
  const found: { path: string; abs: string }[] = []
  if (st!.isSymbolicLink()) failure('invalid-source', `${source} is a symbolic link; name the file or folder itself`)
  if (st!.isFile()) found.push({ path: basename(source).normalize('NFC'), abs: source })
  else if (st!.isDirectory()) {
    const walk = async (dir: string, rel: string) => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        if (SKIP.has(e.name)) continue
        const abs = join(dir, e.name), r = rel ? `${rel}/${e.name.normalize('NFC')}` : e.name.normalize('NFC')
        if (BAD_NAME.test(e.name)) failure('invalid-source', `${r}: a control character or backslash in a name`)
        if (e.isSymbolicLink()) failure('invalid-source', `${r} is a symbolic link; links are not delivered`)
        if (e.isDirectory()) await walk(abs, r)
        else if (e.isFile()) { found.push({ path: r, abs }); if (found.length > LIMITS.files) failure('invalid-source', `more than ${LIMITS.files} files`) }
        else failure('invalid-source', `${r} is not a regular file`)
      }
    }
    await walk(source, '')
  } else failure('invalid-source', `${source} is not a regular file or folder`)
  if (!found.length) failure('invalid-source', `${source} holds no files`)
  const seen = new Map<string, string>()
  for (const f of found) { const k = f.path.toLowerCase(); if (seen.has(k)) failure('invalid-source', `${f.path} and ${seen.get(k)} differ only in case`); seen.set(k, f.path) }
  const out: LocalFile[] = []
  for (const f of found) { const s = await stat(f.abs); out.push({ ...f, bytes: s.size, mtimeMs: s.mtimeMs, sha256: await hashFile(f.abs) }) }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
const listOf = (fs: { path: string; bytes: number; sha256: string }[]) => fs.map(f => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 }))
const filesDigest = (fs: { path: string; bytes: number; sha256: string }[]) => `sha256:${createHash('sha256').update(canonicalJson({ kind: 'ag.agdev-files.v1', files: listOf(fs) })).digest('hex')}`
function checkRemotePath(p: unknown): string {
  if (typeof p !== 'string' || !p || p.length > 1024 || BAD_NAME.test(p) || p.startsWith('/') || p.split('/').some(s => !s || s === '.' || s === '..')) return failure('integrity-failed', `the provider named an unsafe path ${JSON.stringify(clean(p, 120))}`)
  return p
}

// ---- invocation ---------------------------------------------------------------------------------

const headersOf = (c: CommandView, grant?: string) => ({ 'x-agdev-declaration': c.digest!, 'x-agdev-verb': c.verb, ...(grant ? { 'x-agdev-grant': grant } : {}) })
const base = (c: CommandView) => ({ project: c.project, service: c.service, verb: c.verb, digest: c.digest })

export async function invoke(c: CommandView, rest: string[]): Promise<unknown> {
  const bound = bindArgs(c, rest)
  if (c.method === 'GET') {
    await preflight(c)
    return resultOf(await request(c.service_origin!, c.path, { method: 'GET', headers: headersOf(c) }))
  }
  await preflight(c)
  if (c.input === 'json') {
    // better_curator p3 (run-output-lookup-v1): a run selector is joined to the coordinator's run evidence. A write
    // gets it inside its grant (the coordinator fills it); a read asks for it and degrades to `unavailable` with the
    // reason when the coordinator cannot answer (an older release, no route), never to "not an output".
    delete bound.body.runEvidence
    if (c.evidence === 'run-output-lookup-v1' && bound.body.run !== undefined && c.effect !== 'write') {
      bound.body.runEvidence = await coordinator('output-evidence', { ...base(c), args: bound.body })
        .then(j => j.evidence, e => ({ schema: 'ag.agdev-run-output-evidence.v1', state: 'unavailable', reason: e instanceof CommandFailure ? `${e.code}: ${e.message}` : String(e), outputs: {}, reservations: {}, availability: {} }))
    }
    const g = c.effect === 'write' ? await coordinator('grant', { ...base(c), args: bound.body, files: null }) : null
    return resultOf(await request(c.service_origin!, c.path, { json: g ? g.args : bound.body, headers: headersOf(c, g?.grant as string | undefined) }))
  }
  if (c.input === 'download') return download(c, bound)
  return upload(c, bound)
}

// p10: a grant that expired during a long transfer is asked for again (the same request: the same attempt and
// arguments), a bounded number of times; the provider keeps the durable offsets, so nothing is sent twice.
const expired = (e: unknown) => e instanceof CommandFailure && e.code === 'grant-refused' && !!e.extra.retryable
// p10: a finalize whose answer was lost may or may not have stored the delivery: said apart from a refusal.
const uncertain = (e: unknown) => e instanceof CommandFailure && (e.code === 'provider-unreachable' || e.code === 'provider-timeout')

async function upload(c: CommandView, bound: Bound): Promise<unknown> {
  // p10: after sealing, a later attempt links the stored delivery by its key without the source.
  if (c.evidence && !(await lstat(bound.source!).then(() => true, () => false))) return recover(c, bound)
  const local = await enumerate(bound.source!)
  const files = listOf(local), fd = filesDigest(local)
  const g = await coordinator('grant', { ...base(c), args: bound.body, files: fd })
  const args = g.args as Record<string, unknown>
  let grant = g.grant as string, renewals = 0
  const renew = async (e: unknown) => {
    if (!expired(e) || ++renewals > LIMITS.grantRenewals) return false
    grant = (await coordinator('grant', { ...base(c), args: bound.body, files: fd })).grant as string
    return true
  }
  const runScoped = !!c.evidence && !!(g.scope as Record<string, unknown> | null)?.run
  const prep = resultOf(await request(c.service_origin!, c.path, { json: { protocol: PROTOCOL, phase: 'prepare', args, files }, headers: headersOf(c, grant) }))
  let receipt = prep.done as Record<string, unknown> | undefined
  let reserved = null as Record<string, unknown> | null
  const ref = String((receipt?.ref ?? prep.ref) || '')
  if (!receipt) {
    const session = String(prep.session ?? '')
    const chunk = Math.min(Number((prep.limits as { chunk?: number } | undefined)?.chunk) || LIMITS.chunk, LIMITS.chunk)
    const have = (prep.have ?? {}) as Record<string, number>
    for (let i = 0; i < local.length; i++) {
      let off = Number(have[i] ?? 0)
      const fh = await open(local[i].abs, 'r')
      try {
        let tries = 0
        while (off < local[i].bytes) {
          const n = Math.min(chunk, local[i].bytes - off), buf = Buffer.alloc(n)
          const { bytesRead } = await fh.read(buf, 0, n, off)
          if (bytesRead !== n) failure('source-changed', `${local[i].path} became shorter while it was sent`)
          try {
            const r = resultOf(await request(c.service_origin!, c.path, { bytes: buf, headers: { ...headersOf(c, grant), 'x-agdev-phase': 'put', 'x-agdev-session': session, 'x-agdev-ordinal': String(i), 'x-agdev-offset': String(off), 'x-agdev-sha256': createHash('sha256').update(buf).digest('hex') } }))
            off = Number(r.next); tries = 0
          } catch (e) {
            if (await renew(e)) continue
            if (!(e instanceof CommandFailure) || !e.extra.retryable || ++tries > LIMITS.putRetries) throw e instanceof CommandFailure ? Object.assign(e, { extra: { ...e.extra, session } }) : e
            if (typeof e.extra.next === 'number') off = e.extra.next
          }
        }
      } finally { await fh.close().catch(() => {}) }
    }
    for (const f of local) { const s = await stat(f.abs).catch(() => null); if (!s || s.size !== f.bytes || s.mtimeMs !== f.mtimeMs) failure('source-changed', `${f.path} changed while it was sent; submit again once it is final (same key)`, { session }) }
    let seal: Record<string, unknown> = {}
    const reserve = async () => {
      reserved = await coordinator('reserve-output', { ...base(c), args, files: fd, fileList: files, ref })
      seal = { seal: reserved.manifest }
    }
    if (runScoped) await reserve()
    for (;;) {
      try {
        receipt = resultOf(await request(c.service_origin!, c.path, { json: { protocol: PROTOCOL, phase: 'finalize', session, ...seal }, headers: headersOf(c, (reserved?.grant as string | undefined) ?? grant) }))
        break
      } catch (e) {
        if (expired(e) && ++renewals <= LIMITS.grantRenewals) { if (runScoped) await reserve(); else await renew(e); continue }
        if (uncertain(e)) failure('finalize-uncertain', `the provider did not answer the finalization of key ${String(args.key)}: it may or may not have stored it. Run the same command again (same key): a stored delivery is found by its key, an unfinished one resumes`, { retryable: true, session, key: args.key, ...(reserved ? { output: reserved.output } : {}) })
        throw e
      }
    }
  } else if (runScoped) reserved = await coordinator('reserve-output', { ...base(c), args, files: fd, fileList: files, ref })
  if (!runScoped) return { ...receipt, run: null }
  try {
    const linked = await coordinator('link-output', { ...base(c), args, output: reserved!.output, key: args.key, receipt: receipt.artifactId })
    return { ...receipt, run: { project: args.project, run: args.run, node: args.node, state: 'linked', output: linked.output, candidate: linked.candidate, digest: linked.digest, manifest: linked.file } }
  } catch (e) {
    if (e instanceof CommandFailure) failure('stored-unlinked', `stored as ${String(receipt.artifactId)}, but the run's output ${String(reserved!.output)} is not recorded yet: ${e.message}; run the same command again (same key) to link it`, { retryable: true, artifactId: receipt.artifactId, key: args.key, output: reserved!.output })
    throw e
  }
}

// p10: a sealed delivery of this node and key, linked to the run by the open attempt; the coordinator reads the
// evidence on the share. Without a reservation for the key nothing is known here and the source is needed.
async function recover(c: CommandView, bound: Bound): Promise<unknown> {
  const node = String(bound.body.node ?? ''), key = String(bound.body.key ?? '')
  if (!node || !key) failure('invalid-source', `${bound.source} does not exist; without the source a stored delivery is linked by --node and --key`, {}, 2)
  try {
    const linked = await coordinator('recover-output', { ...base(c), args: bound.body })
    return { recovered: true, source: null, run: { node, state: 'linked', output: linked.output, candidate: linked.candidate, digest: linked.digest, manifest: linked.file, ...(Array.isArray(linked.later) && linked.later.length ? { later: linked.later } : {}) } }
  } catch (e) {
    if (e instanceof CommandFailure && e.code === 'not-found') failure('invalid-source', `${bound.source} does not exist and no output of node ${node} was reserved under key ${key}: submit it from its source`, {}, 2)
    throw e
  }
}

async function download(c: CommandView, bound: Bound): Promise<unknown> {
  const dest = bound.destination!
  if (await lstat(dest).then(() => true, () => false)) failure('invalid-source', `${dest} exists; fetch into a new folder`, {}, 2)
  const parent = dirname(dest)
  if (!(await stat(parent).then(s => s.isDirectory(), () => false))) failure('invalid-source', `${parent} is not a folder`, {}, 2)
  const m = resultOf(await request(c.service_origin!, c.path, { json: { protocol: PROTOCOL, phase: 'manifest', args: bound.body }, headers: headersOf(c) }))
  const list = Array.isArray(m.files) ? m.files as { path: unknown; bytes: unknown; sha256: unknown }[] : failure('provider-invalid-json', 'the manifest has no file list')
  if (list.length > LIMITS.files) failure('integrity-failed', `the manifest lists more than ${LIMITS.files} files`)
  const seen = new Set<string>()
  const files = list.map(f => {
    const path = checkRemotePath(f.path), k = path.normalize('NFC').toLowerCase()
    if (seen.has(k)) failure('integrity-failed', `the manifest lists ${path} twice (or in two spellings)`)
    seen.add(k)
    if (!Number.isSafeInteger(f.bytes) || (f.bytes as number) < 0 || typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) failure('integrity-failed', `the manifest entry of ${path} is malformed`)
    return { path, bytes: f.bytes as number, sha256: f.sha256 as string }
  })
  const chunk = Math.min(Number(m.chunk) || LIMITS.chunk, LIMITS.chunk)
  const tmp = join(parent, `.${basename(dest)}.partial-${randomBytes(4).toString('hex')}`)
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i], out = join(tmp, ...f.path.split('/'))
      await mkdir(dirname(out), { recursive: true })
      const fh = await open(out, 'wx'), h = createHash('sha256')
      try {
        for (let off = 0; off < f.bytes;) {
          const length = Math.min(chunk, f.bytes - off)
          const a = await request(c.service_origin!, c.path, { json: { protocol: PROTOCOL, phase: 'read', args: bound.body, ordinal: i, offset: off, length }, headers: headersOf(c), maxBytes: length + 1024 })
          const bytes = a.bytes ?? failure('provider-invalid-json', `no bytes for ${f.path} at ${off}`)
          if (bytes.length !== length) failure('integrity-failed', `${f.path}: ${bytes.length} bytes at ${off}, ${length} expected`)
          const said = a.headers.get('x-agdev-sha256')
          if (said && said !== createHash('sha256').update(bytes).digest('hex')) failure('integrity-failed', `${f.path}: a chunk at ${off} does not match its checksum`, { retryable: true })
          h.update(bytes); await fh.write(bytes); off += length
        }
      } finally { await fh.close() }
      if (h.digest('hex') !== f.sha256) failure('integrity-failed', `${f.path} does not match the manifest's hash`)
    }
    if (await lstat(dest).then(() => true, () => false)) failure('invalid-source', `${dest} appeared meanwhile; nothing was placed`)
    await rename(tmp, dest)
  } finally { await rm(tmp, { recursive: true, force: true }).catch(() => {}) }
  const { files: _f, ...rest } = m
  return { ...rest, destination: dest, files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0), verified: true }
}
