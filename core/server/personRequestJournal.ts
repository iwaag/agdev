// A durable queue for requests registered by hand while WFE does not answer (ensure_notification p3,
// docs/person-requests.md *Requests registered by hand*).
//
// `agdev core person request add|close` on the coordinator's host writes the operation here when the service is not
// reachable; WFE applies the queue, oldest first, on every refresh of the person's requests (also right after it
// starts). Each entry carries its receipt, so a replay is idempotent: an add or a close the index already holds returns
// its first outcome. A refusal that will not change (a bad entry, a conflicting receipt, a close of a request already
// closed otherwise) is set aside with its reason; anything else stays queued. An add and its close queued during the
// same outage are applied in order, so a request resolved meanwhile never shows as open.
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { PersonRequestIndex } from './personRequestIndex.ts'

export interface JournalEntry {
  op: 'add' | 'close'
  at: string
  receipt: string
  body: Record<string, unknown>   // add: the manual request's fields; close: {id, outcome, evidence, by}
}

let seq = 0
export const journalDir = (area: string) => join(area, '.local', 'person-requests-journal')

export function queueEntry(area: string, e: Omit<JournalEntry, 'at'>): string {
  if (!e.receipt?.trim()) throw new Error('a queued registration needs a receipt (it is replayed once)')
  const dir = journalDir(area)
  mkdirSync(dir, { recursive: true })
  const at = new Date().toISOString()
  // ordered by time, then by the order of this process's calls; never two files with one name
  const name = `${at.replace(/[:.]/g, '-')}-${String(++seq).padStart(6, '0')}-${e.op}-${createHash('sha256').update(e.receipt).digest('hex').slice(0, 8)}-${randomBytes(3).toString('hex')}.json`
  writeFileSync(join(dir, `${name}.tmp`), JSON.stringify({ ...e, at }, null, 1))
  renameSync(join(dir, `${name}.tmp`), join(dir, name))
  return join(dir, name)
}

// Apply what is queued. Returns what happened to each entry (for the log and the check).
export function drainJournal(area: string, idx: PersonRequestIndex, person: string | null): { file: string; outcome: string }[] {
  const dir = journalDir(area)
  let names: string[]
  try { names = readdirSync(dir).filter(n => n.endsWith('.json')).sort() } catch { return [] }
  const out: { file: string; outcome: string }[] = []
  const move = (n: string, to: 'done' | 'refused', why: string) => {
    mkdirSync(join(dir, to), { recursive: true })
    renameSync(join(dir, n), join(dir, to, n))
    writeFileSync(join(dir, to, `${n}.outcome`), `${new Date().toISOString()} ${why}\n`)
  }
  for (const n of names) {
    let e: JournalEntry
    try { e = JSON.parse(readFileSync(join(dir, n), 'utf8')) } catch (x) { move(n, 'refused', `unreadable: ${(x as Error).message}`); out.push({ file: n, outcome: 'refused: unreadable' }); continue }
    try {
      const b = e.body ?? {}
      const strs = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined
      if (e.op === 'add') {
        const r = idx.addManual({ ...(typeof b.id === 'string' ? { id: b.id } : {}), text: String(b.text ?? ''), why: String(b.why ?? ''), ...(typeof b.needs === 'string' ? { needs: b.needs } : {}), ...(typeof b.project === 'string' ? { project: b.project } : {}), ...(typeof b.url === 'string' ? { url: b.url } : {}), ...(strs(b.blocks) ? { blocks: strs(b.blocks) } : {}), ...(typeof b.basis === 'string' ? { basis: b.basis } : {}), ...(strs(b.evidence) ? { evidence: strs(b.evidence) } : {}), ...(typeof b.origin === 'string' ? { origin: b.origin } : {}), ...(typeof b.doneWhen === 'string' ? { doneWhen: b.doneWhen } : {}), by: String(b.by ?? ''), receipt: e.receipt }, person)
        move(n, 'done', `${r.duplicate ? 'already registered' : 'registered'} ${r.request.id}`); out.push({ file: n, outcome: `${r.duplicate ? 'duplicate' : 'added'} ${r.request.id}` })
      } else if (e.op === 'close') {
        const r = idx.closeManual(String(b.id ?? ''), { outcome: b.outcome as 'done', by: String(b.by ?? ''), evidence: String(b.evidence ?? ''), receipt: e.receipt })
        move(n, 'done', `${r.duplicate ? 'already closed' : 'closed'} ${r.request.id} (${r.request.state})`); out.push({ file: n, outcome: `${r.duplicate ? 'duplicate' : 'closed'} ${r.request.id}` })
      } else { move(n, 'refused', `unknown op ${String(e.op)}`); out.push({ file: n, outcome: 'refused: op' }) }
    } catch (x) {
      // every refusal of addManual / closeManual is about the entry itself (validation, a conflicting receipt, a
      // request closed otherwise, an unknown ID): it will not change by waiting
      const err = x as Error & { status?: number }
      move(n, 'refused', err.message); out.push({ file: n, outcome: `refused: ${err.message}` })
    }
  }
  return out
}
