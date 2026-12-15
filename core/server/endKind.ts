// What an attempt's end is known to be from its session log (failure_farming p3, docs/observation.md
// *End kinds*). Every node ships its attempt's log to the coordinator before it reports the end
// (cli/remote.ts finish), so WFE decides here, in one place, for every node.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

const TAIL = 256 * 1024

// The last `bytes` of a file ('' when it cannot be read).
export function logTail(path: string | null | undefined, bytes = TAIL): string {
  if (!path) return ''
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    const n = Math.min(size, bytes)
    const buf = Buffer.alloc(n)
    readSync(fd, buf, 0, n, size - n)
    return buf.toString('utf8')
  } catch { return '' } finally { if (fd !== null) try { closeSync(fd) } catch { /* closed */ } }
}

// `auth`: an event carries `"error":"authentication_failed"` and the session's result after it is an error
// or absent (Claude Code writes "Not logged in · Please run /login" or "Failed to authenticate: OAuth session
// expired …"). The event may be followed by other events (amx75uy3q-144a78 ended with task events), so the
// whole tail is read. Returns the result's text ('' without one), or null when the log does not say so.
export function authLostIn(tail: string): string | null {
  let lost = false
  let text = ''
  for (const line of tail.split('\n')) {
    if (!line.includes('"type"')) continue
    const isAuth = line.includes('authentication_failed')
    const isResult = /"type"\s*:\s*"result"/.test(line)
    if (!isAuth && !isResult) continue
    let e: Record<string, unknown>
    try { e = JSON.parse(line) } catch { continue }
    if (!e || typeof e !== 'object') continue
    if (e.error === 'authentication_failed') { lost = true; text = ''; continue }
    if (e.type === 'result') {
      if (!e.is_error) { lost = false; text = '' } // a later turn worked: the login was not lost for good
      else if (lost) text = typeof e.result === 'string' ? e.result : ''
    }
  }
  return lost ? text : null
}

// The incident a login hand-off names for its `agdev core run recover` (WFE's own, not an Observer incident).
export const loginIncident = (node: string, attempt: string) => `login:${node}:${attempt}`

// Whether WFE already continued this run once after a login came back on that node.
export function loginContinued(rec: { history: readonly { op: string; by: string }[] }, node: string): boolean {
  return rec.history.some(h => h.op === 'run.recover' && h.by === 'wfe' && String((h as { incident?: unknown }).incident ?? '').startsWith(`login:${node}:`))
}
