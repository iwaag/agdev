// The generic read of a project command (agdev_core_redesign p3, docs/services.md
// *Commands*): one GET of a fixed path on the provider's origin, from the
// caller's machine. No credentials of any kind are sent (no worker token,
// cookie or authorization), redirects are refused, the whole exchange is
// bounded in time and size, and the answer must be JSON. Nothing here knows
// a provider: the value is handed back as it came.
import { commandPathProblem } from '../shared/commands.ts'

export const READ_TIMEOUT_MS = 15_000
export const READ_MAX_BYTES = 8 * 1024 * 1024

export type ReadFailureCode = 'invalid-target' | 'provider-unreachable' | 'provider-timeout' | 'provider-redirect' | 'provider-status' | 'provider-too-large' | 'provider-invalid-json'
export type ReadResult = { ok: true; result: unknown; status: number; bytes: number } | { ok: false; code: ReadFailureCode; error: string; status?: number }

export async function readCommand(origin: string, path: string, o: { timeoutMs?: number; maxBytes?: number } = {}): Promise<ReadResult> {
  const bad = commandPathProblem(path)
  if (bad) return { ok: false, code: 'invalid-target', error: `the path ${bad}` }
  let url: URL
  try { url = new URL(path, origin) } catch { return { ok: false, code: 'invalid-target', error: `${origin} is not an origin` } }
  if (url.origin !== origin || url.pathname !== path || url.search || url.hash) return { ok: false, code: 'invalid-target', error: `${path} does not stay on ${origin}` }
  const timeoutMs = o.timeoutMs ?? READ_TIMEOUT_MS, maxBytes = o.maxBytes ?? READ_MAX_BYTES
  const signal = AbortSignal.timeout(timeoutMs) // covers the body as well as the headers
  const where = `${url.origin}${url.pathname}`
  let res: Response
  try {
    res = await fetch(url, { method: 'GET', redirect: 'manual', signal, credentials: 'omit', headers: { accept: 'application/json' } })
  } catch (e) {
    if (signal.aborted) return { ok: false, code: 'provider-timeout', error: `${where} did not answer within ${timeoutMs / 1000} s` }
    const cause = (e as { cause?: { code?: string } }).cause?.code
    return { ok: false, code: 'provider-unreachable', error: `${where} cannot be reached${cause ? ` (${cause})` : ''}` }
  }
  if (res.status >= 300 && res.status < 400) { await res.body?.cancel().catch(() => {}); return { ok: false, code: 'provider-redirect', error: `${where} answered a redirect (${res.status}); redirects are not followed`, status: res.status } }
  if (res.status < 200 || res.status >= 300) { await res.body?.cancel().catch(() => {}); return { ok: false, code: 'provider-status', error: `${where} answered HTTP ${res.status}`, status: res.status } }
  const declared = Number(res.headers.get('content-length') ?? NaN)
  if (Number.isFinite(declared) && declared > maxBytes) { await res.body?.cancel().catch(() => {}); return { ok: false, code: 'provider-too-large', error: `${where} would send ${declared} bytes (limit ${maxBytes})`, status: res.status } }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    const reader = res.body?.getReader()
    if (reader) for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) { await reader.cancel().catch(() => {}); return { ok: false, code: 'provider-too-large', error: `${where} sent more than ${maxBytes} bytes`, status: res.status } }
      chunks.push(value)
    }
  } catch {
    if (signal.aborted) return { ok: false, code: 'provider-timeout', error: `${where} did not finish its answer within ${timeoutMs / 1000} s`, status: res.status }
    return { ok: false, code: 'provider-unreachable', error: `${where} broke off its answer`, status: res.status }
  }
  const text = Buffer.concat(chunks).toString('utf8')
  try { return { ok: true, result: JSON.parse(text), status: res.status, bytes: size } } catch { return { ok: false, code: 'provider-invalid-json', error: `${where} answered something that is not JSON (${size} bytes)`, status: res.status } }
}

// A readable rendering for people: lists one item per line, mappings as indented JSON. Values are the provider's.
export function renderValue(v: unknown): string {
  if (Array.isArray(v)) {
    if (!v.length) return '(empty list)'
    return [`${v.length} item${v.length === 1 ? '' : 's'}`, ...v.map(x => `  ${typeof x === 'string' ? x : JSON.stringify(x)}`)].join('\n')
  }
  if (v !== null && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>)
    if (!entries.length) return '(empty object)'
    return entries.map(([k, x]) => Array.isArray(x) ? `${k}: ${renderValue(x).split('\n').join('\n  ')}` : `${k}: ${typeof x === 'string' ? x : JSON.stringify(x)}`).join('\n')
  }
  return typeof v === 'string' ? v : JSON.stringify(v)
}
