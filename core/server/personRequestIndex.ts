// The durable side of the person's requests (ensure_notification p1, docs/person-requests.md *Index and changes*).
//
// The owners' records stay authoritative; this is WFE's private, rebuildable index of what they showed, kept in
// <area>/.local/person-requests.sqlite so that work created while no page is open is collected, and a consumer can
// follow it by cursor:
// - `requests`: one row per request ID, open or closed, with its first sight (the stable opening), the last row seen
//   and how it closed (evidence: what the owner's source said, never a delivery or a view);
// - `changes`: ordered opened / updated / closed entries; a consumer reads after its cursor;
// - `manual`: requests registered by hand for real work no source records (`agdev core person request`). Their record
//   here owns their lifecycle; a manual entry never stands for another source's approval.
// A source that failed on a refresh closes nothing: its open rows stay open (and their last rows are served).
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { Assignment } from '../shared/assignment.ts'
import { validAssignment } from '../shared/assignment.ts'
import type { PersonRequest, RequestsView } from './personRequests.ts'

// The reader scope that owns a row's open/closed state (ensure_notification p2): a row closes only when the reader of
// its own scope answered. Exhaustive: a new source must name its scope here (or on the row, `scope`).
export type SourceKey = string
export function sourceKeyOf(it: Pick<PersonRequest, 'source' | 'scope'>): SourceKey {
  if (it.scope) return it.scope
  const s = it.source
  switch (s) {
    case 'wfe-review': case 'wfe-question': case 'wfe-handoff': return 'runs'
    case 'conversation': return 'conversations'
    case 'signaller': return 'signaller'
    case 'manual': return 'manual'
    case 'catalog': return 'catalog'
    case 'manifest': return 'manifests'
    case 'service': throw new Error('a service provider\'s row names its scope (service.<project>.<service>)')
    case 'peer': throw new Error('an imported row is never in the local index (origin.<instance> in the combined view)')
    default: { const never: never = s; throw new Error(`no reader scope for source ${String(never)}`) }
  }
}

// A native item the producer bound as a required decision of the person (ensure_notification p2,
// docs/person-requests.md *Required decisions*): `agdev core person request require <ref>`. The native record keeps its
// lifecycle; this binding only says that the person is needed for it, why, and what waits.
export interface RequiredBinding {
  ref: string; id: string; scope: string
  subject: { title: string; revision: string | null }
  assignment: Assignment; by: string; at: string; receipt: string
  state: 'open' | 'withdrawn' | 'settled'
  closed: { at: string; by: string; how: string; evidence: string; receipt: string | null } | null
}

export interface Change { seq: number; id: string; change: 'opened' | 'updated' | 'closed'; at: string; row: PersonRequest | null; closed?: Closure | null }
export interface Closure { at: string; how: string; evidence: string }
export interface ManualRequest {
  id: string; text: string; needs: string | null; project: string | null; url: string | null; blocks: string[]
  // p3: where the obligation was found (a report, an episode, a record: a safe reference) and what shows it done
  origin?: string | null; doneWhen?: string | null
  assignment: Assignment; by: string; at: string; receipt: string
  state: 'open' | 'done' | 'withdrawn'; closed: { at: string; by: string; outcome: 'done' | 'withdrawn'; evidence: string; receipt: string | null } | null
}

const digest = (r: PersonRequest) => createHash('sha256').update(JSON.stringify([r.text, r.state, r.addressee, r.action, r.assignment ?? null, r.work?.waits ?? null, r.via ?? null])).digest('hex').slice(0, 16)
const MANUAL_ID = /^manual:[a-z0-9][a-z0-9._-]{0,63}$/

export class PersonRequestIndex {
  readonly file: string
  private db: DatabaseSync
  collectedAt: string | null = null
  lastError: string | null = null

  constructor(area: string) {
    this.file = join(area, '.local', 'person-requests.sqlite')
    mkdirSync(dirname(this.file), { recursive: true })
    this.db = new DatabaseSync(this.file)
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, opened_at TEXT NOT NULL, opened_seq INTEGER NOT NULL,
        state TEXT NOT NULL, digest TEXT NOT NULL, row TEXT NOT NULL, last_seen TEXT NOT NULL, closed TEXT);
      CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, change TEXT NOT NULL, at TEXT NOT NULL, row TEXT, closed TEXT);
      CREATE TABLE IF NOT EXISTS manual (id TEXT PRIMARY KEY, receipt TEXT NOT NULL UNIQUE, body TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS required (id TEXT PRIMARY KEY, receipt TEXT NOT NULL UNIQUE, body TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`)
    // ensure_notification p4: the index's generation. A rebuilt index starts its sequence again; a follower that kept
    // a cursor of another generation must start from the open set, never from a reused number.
    this.db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (\'generation\', ?)').run(`g-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(6).toString('hex')}`)
    this.generation = (this.db.prepare('SELECT value FROM meta WHERE key = \'generation\'').get() as { value: string }).value
  }
  readonly generation: string

  private change(id: string, change: Change['change'], at: string, row: PersonRequest | null, closed: Closure | null = null): number {
    const r = this.db.prepare('INSERT INTO changes (id, change, at, row, closed) VALUES (?, ?, ?, ?, ?)').run(id, change, at, row ? JSON.stringify(row) : null, closed ? JSON.stringify(closed) : null)
    return Number(r.lastInsertRowid)
  }

  // Merge one refresh of the view: new IDs open, changed rows update, and an open ID that a source answering this
  // refresh no longer lists closes with that as its evidence. Returns the view with each item's stable opening.
  reconcile(view: RequestsView): RequestsView {
    const at = view.at
    const ok = new Set(Object.entries(view.sources).filter(([, s]) => s.state === 'ok').map(([k]) => k))
    const seen = new Set<string>()
    const excluded = new Map(view.excluded.map(e => [e.id, e.reason]))
    this.db.exec('BEGIN')
    try {
      for (const it of view.items) {
        seen.add(it.id)
        const cur = this.db.prepare('SELECT state, digest, opened_at, opened_seq FROM requests WHERE id = ?').get(it.id) as { state: string; digest: string; opened_at: string; opened_seq: number } | undefined
        const d = digest(it)
        if (!cur || cur.state !== 'open') {
          const seq = this.change(it.id, 'opened', at, it)
          const opened = cur && cur.state !== 'open' ? { at, seq } : { at: it.since ?? at, seq }
          this.db.prepare('INSERT INTO requests (id, source, kind, opened_at, opened_seq, state, digest, row, last_seen, closed) VALUES (?, ?, ?, ?, ?, \'open\', ?, ?, ?, NULL) ON CONFLICT(id) DO UPDATE SET state=\'open\', opened_at=excluded.opened_at, opened_seq=excluded.opened_seq, digest=excluded.digest, row=excluded.row, last_seen=excluded.last_seen, closed=NULL')
            .run(it.id, sourceKeyOf(it), it.kind, opened.at, opened.seq, d, JSON.stringify(it), at)
          it.opened = opened
        } else {
          it.opened = { at: cur.opened_at, seq: cur.opened_seq }
          if (cur.digest !== d) {
            this.change(it.id, 'updated', at, it)
            this.db.prepare('UPDATE requests SET digest = ?, row = ?, last_seen = ? WHERE id = ?').run(d, JSON.stringify(it), at, it.id)
          } else this.db.prepare('UPDATE requests SET last_seen = ? WHERE id = ?').run(at, it.id)
          it.opened = { at: cur.opened_at, seq: cur.opened_seq }
        }
      }
      for (const r of this.db.prepare('SELECT id, source FROM requests WHERE state = \'open\'').all() as { id: string; source: SourceKey }[]) {
        if (seen.has(r.id) || !ok.has(r.source)) continue // listed, or its source did not answer: nothing closes
        const m = r.source === 'manual' ? this.manualOf(r.id) : null
        const q = this.requiredOf(r.id)
        const closed: Closure = m?.closed ? { at: m.closed.at, how: `${m.closed.outcome} (manual, by ${m.closed.by})`, evidence: m.closed.evidence }
          : q?.closed ? { at: q.closed.at, how: `${q.closed.how} (by ${q.closed.by})`, evidence: q.closed.evidence }
          : { at, how: excluded.has(r.id) ? 'no longer waits' : 'gone from its source', evidence: excluded.get(r.id) ?? `${r.source} answered at ${view.sources[r.source]?.at ?? at} without it (answered, decided, withdrawn or ended there)` }
        this.change(r.id, 'closed', at, null, closed)
        this.db.prepare('UPDATE requests SET state = \'closed\', closed = ? WHERE id = ?').run(JSON.stringify(closed), r.id)
      }
      this.db.exec('COMMIT')
      this.collectedAt = at
      this.lastError = null
    } catch (e) { this.db.exec('ROLLBACK'); this.lastError = (e as Error).message; throw e }
    return view
  }

  cursor(): number { return Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM changes').get() as { n: number }).n) }

  changes(after: number, limit = 200): { cursor: number; changes: Change[]; reset: boolean; open: PersonRequest[] | null } {
    const cursor = this.cursor()
    // a cursor from a rebuilt or another index: start again from the open set
    if (after > cursor || after < 0) return { cursor, changes: [], reset: true, open: this.open() }
    const rows = this.db.prepare('SELECT seq, id, change, at, row, closed FROM changes WHERE seq > ? ORDER BY seq LIMIT ?').all(after, Math.min(Math.max(limit, 1), 1000)) as { seq: number; id: string; change: Change['change']; at: string; row: string | null; closed: string | null }[]
    return { cursor: rows.length ? rows.at(-1)!.seq : after, changes: rows.map(r => ({ seq: r.seq, id: r.id, change: r.change, at: r.at, row: r.row ? JSON.parse(r.row) : null, closed: r.closed ? JSON.parse(r.closed) : null })), reset: false, open: null }
  }

  // ensure_notification p4: the open set and the cursor it is consistent with, read in one transaction (a follower's
  // starting point and its periodic reconciliation).
  snapshot(): { generation: string; cursor: number; open: PersonRequest[] } {
    this.db.exec('BEGIN')
    try {
      const open = this.open(), cursor = this.cursor()
      this.db.exec('COMMIT')
      return { generation: this.generation, cursor, open }
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
  }

  // The last rows of a scope's open requests (served while that scope's reader fails, also after a restart).
  openOf(scope: string): PersonRequest[] { return (this.db.prepare('SELECT row FROM requests WHERE state = \'open\' AND source = ? ORDER BY opened_at').all(scope) as { row: string }[]).map(r => JSON.parse(r.row)) }
  // ensure_notification p3: the scopes with open rows under a prefix (a provider expected to answer again)
  openScopes(prefix: string): string[] { return (this.db.prepare('SELECT DISTINCT source FROM requests WHERE state = \'open\' AND substr(source, 1, ?) = ?').all(prefix.length, prefix) as { source: string }[]).map(r => r.source) }
  // A maintainer retires a provider scope whose service is gone for good, after its requests were settled elsewhere:
  // its open rows close with that evidence. Refused for a scope a declared provider still owns (the caller checks).
  retireScope(scope: string, o: { by: string; evidence: string }): { closed: string[] } {
    if (!/^service\.[a-z0-9-]+\.[a-z0-9-]+$/.test(scope)) throw Object.assign(new Error('only a service provider\'s scope (service.<project>.<service>) can be retired'), { status: 400 })
    if (!o.by?.trim() || !o.evidence?.trim()) throw Object.assign(new Error('by and evidence are required: where its requests were settled'), { status: 400 })
    const at = new Date().toISOString()
    const ids = (this.db.prepare('SELECT id FROM requests WHERE state = \'open\' AND source = ?').all(scope) as { id: string }[]).map(r => r.id)
    this.db.exec('BEGIN')
    try {
      for (const id of ids) {
        const closed: Closure = { at, how: `provider retired (by ${o.by.trim()})`, evidence: o.evidence.trim().slice(0, 2000) }
        this.change(id, 'closed', at, null, closed)
        this.db.prepare('UPDATE requests SET state = \'closed\', closed = ? WHERE id = ?').run(JSON.stringify(closed), id)
      }
      this.db.exec('COMMIT')
    } catch (e) { this.db.exec('ROLLBACK'); throw e }
    return { closed: ids }
  }
  open(): PersonRequest[] { return (this.db.prepare('SELECT row, opened_at, opened_seq FROM requests WHERE state = \'open\' ORDER BY opened_at').all() as { row: string; opened_at: string; opened_seq: number }[]).map(r => ({ ...JSON.parse(r.row), opened: { at: r.opened_at, seq: r.opened_seq } })) }
  counts(): { open: number; closed: number } {
    const rows = this.db.prepare('SELECT state, COUNT(*) AS n FROM requests GROUP BY state').all() as { state: string; n: number }[]
    return { open: Number(rows.find(r => r.state === 'open')?.n ?? 0), closed: Number(rows.find(r => r.state === 'closed')?.n ?? 0) }
  }
  record(id: string): { state: string; opened: { at: string; seq: number }; closed: Closure | null; row: PersonRequest } | null {
    const r = this.db.prepare('SELECT state, opened_at, opened_seq, closed, row FROM requests WHERE id = ?').get(id) as { state: string; opened_at: string; opened_seq: number; closed: string | null; row: string } | undefined
    return r ? { state: r.state, opened: { at: r.opened_at, seq: r.opened_seq }, closed: r.closed ? JSON.parse(r.closed) : null, row: JSON.parse(r.row) } : null
  }

  // ---- manual requests ------------------------------------------------------------------------

  // Idempotent by receipt: the same receipt returns the first record.
  addManual(o: { id?: string; text: string; needs?: string; project?: string; url?: string; blocks?: string[]; why: string; basis?: string; evidence?: string[]; by: string; receipt: string; origin?: string; doneWhen?: string }, person: string | null): { request: ManualRequest; duplicate: boolean } {
    if (!o.receipt?.trim()) throw new Error('a receipt is required (a retransmission with it is recorded once)')
    const dup = this.db.prepare('SELECT body FROM manual WHERE receipt = ?').get(o.receipt) as { body: string } | undefined
    if (dup) {
      // p3: a receipt names one obligation at one opening: the same receipt for other work is refused, never merged
      const first = JSON.parse(dup.body) as ManualRequest
      if (first.text !== (o.text ?? '').trim() || (o.id && o.id !== first.id)) throw Object.assign(new Error(`receipt ${o.receipt} was used for ${first.id} ("${first.text.slice(0, 80)}"): another obligation needs its own receipt`), { status: 409, code: 'receipt-conflict' })
      return { request: first, duplicate: true }
    }
    const text = (o.text ?? '').trim()
    if (!text) throw new Error('text is required: what the person must do or decide')
    if (text.length > 4000) throw new Error('text is at most 4000 characters')
    if (!o.by?.trim()) throw new Error('by is required: who registers it')
    const id = o.id ? o.id : `manual:${createHash('sha256').update(o.receipt).digest('hex').slice(0, 12)}`
    if (!MANUAL_ID.test(id)) throw new Error('id is manual:<a-z0-9._-, up to 64>')
    if (this.db.prepare('SELECT 1 FROM manual WHERE id = ?').get(id)) throw new Error(`${id} exists already (another receipt)`)
    if (o.url && !/^https?:\/\//.test(o.url)) throw new Error('url is an http(s) link to where the person acts')
    const assignment = validAssignment({ party: 'person', basis: (o.basis as never) ?? 'person-only', reason: o.why, evidence: o.evidence ?? [], decider: person, ...(o.blocks?.length ? { blocks: o.blocks } : {}), scope: text.slice(0, 300) })
    const m: ManualRequest = { id, text, needs: o.needs?.trim() || null, project: o.project?.trim() || null, url: o.url ?? null, blocks: o.blocks ?? [], origin: o.origin?.trim().slice(0, 500) || null, doneWhen: o.doneWhen?.trim().slice(0, 500) || null, assignment, by: o.by.trim(), at: new Date().toISOString(), receipt: o.receipt, state: 'open', closed: null }
    this.db.prepare('INSERT INTO manual (id, receipt, body, state) VALUES (?, ?, ?, \'open\')').run(id, o.receipt, JSON.stringify(m))
    return { request: m, duplicate: false }
  }

  // Close a manual request: checked against its current state; the same receipt again returns the first outcome.
  closeManual(id: string, o: { outcome: 'done' | 'withdrawn'; by: string; evidence: string; receipt?: string }): { request: ManualRequest; duplicate: boolean } {
    const r = this.db.prepare('SELECT body FROM manual WHERE id = ?').get(id) as { body: string } | undefined
    if (!r) throw Object.assign(new Error(`no manual request ${id}`), { status: 404 })
    const m = JSON.parse(r.body) as ManualRequest
    if (m.state !== 'open') {
      if (o.receipt && m.closed?.receipt === o.receipt) return { request: m, duplicate: true }
      throw Object.assign(new Error(`${id} is ${m.state} already (by ${m.closed?.by} at ${m.closed?.at})`), { status: 409, code: 'request-closed' })
    }
    if (o.outcome !== 'done' && o.outcome !== 'withdrawn') throw new Error('outcome is done or withdrawn')
    if (!o.by?.trim()) throw new Error('by is required')
    if (!o.evidence?.trim()) throw new Error('evidence is required: what shows it is done, or why it is withdrawn')
    m.state = o.outcome
    m.closed = { at: new Date().toISOString(), by: o.by.trim(), outcome: o.outcome, evidence: o.evidence.trim().slice(0, 2000), receipt: o.receipt ?? null }
    this.db.prepare('UPDATE manual SET body = ?, state = ? WHERE id = ?').run(JSON.stringify(m), m.state, id)
    return { request: m, duplicate: false }
  }

  // ---- required decisions on native items (ensure_notification p2) ------------------------------

  // Bind a native item as the person's required decision. `subject` is the item as the producer's caller read it now
  // (null: not found). One open binding per item: a retry with the same receipt, or another producer binding the same
  // item, gets the existing one back (never a second request).
  require(o: { ref: string; id: string; scope: string; subject: { title: string; revision: string | null; stale: string | null; fact?: boolean } | null; why: string; basis?: string; evidence?: string[]; scope_?: string; blocks?: string[]; by: string; receipt: string }, person: string | null): { binding: RequiredBinding; duplicate: boolean } {
    if (!o.receipt?.trim()) throw new Error('a receipt is required (a retransmission with it is recorded once)')
    const dup = this.db.prepare('SELECT body FROM required WHERE receipt = ?').get(o.receipt) as { body: string } | undefined
    if (dup) return { binding: JSON.parse(dup.body), duplicate: true }
    const cur = this.requiredOf(o.id)
    if (cur?.state === 'open') return { binding: cur, duplicate: true }
    if (!o.by?.trim()) throw new Error('by is required: the producer that establishes the need')
    if (!o.subject) throw Object.assign(new Error(`${o.ref} is not an open item now (decided, replaced or gone): nothing to require`), { status: 404, code: 'subject-gone' })
    if (o.subject.fact) throw Object.assign(new Error(`${o.ref} is information, not a decision`), { status: 409, code: 'subject-fact' })
    if (o.subject.stale) throw Object.assign(new Error(`${o.ref} cannot be decided as shown (${o.subject.stale}): return it to its producer for a new reading`), { status: 409, code: 'subject-stale' })
    if (!o.evidence?.length) throw new Error('evidence is required: the instruction, consultation or authority that needs the person (a clause, message or record reference)')
    const basis = o.basis ?? 'reserved'
    if (!['reserved', 'person-only', 'policy', 'delegation', 'workflow'].includes(basis)) throw new Error('basis is reserved, person-only, policy, delegation or workflow (a required decision needs one)')
    const assignment = validAssignment({ party: 'person', basis, reason: o.why, evidence: o.evidence, decider: person, scope: o.scope_ ?? o.subject.title.slice(0, 300), ...(o.blocks?.length ? { blocks: o.blocks } : {}), requester: o.by })
    const b: RequiredBinding = { ref: o.ref, id: o.id, scope: o.scope, subject: { title: o.subject.title, revision: o.subject.revision }, assignment, by: o.by.trim(), at: new Date().toISOString(), receipt: o.receipt, state: 'open', closed: null }
    this.db.prepare('INSERT INTO required (id, receipt, body, state) VALUES (?, ?, ?, \'open\') ON CONFLICT(id) DO UPDATE SET receipt = excluded.receipt, body = excluded.body, state = \'open\'').run(o.id, o.receipt, JSON.stringify(b))
    return { binding: b, duplicate: false }
  }

  // The producer withdraws its binding (the need ended); the native item stays as it is.
  withdrawRequired(id: string, o: { by: string; evidence: string; receipt?: string }): { binding: RequiredBinding; duplicate: boolean } {
    const b = this.requiredOf(id)
    if (!b) throw Object.assign(new Error(`no required decision ${id}`), { status: 404 })
    if (b.state !== 'open') {
      if (o.receipt && b.closed?.receipt === o.receipt) return { binding: b, duplicate: true }
      throw Object.assign(new Error(`${id} is ${b.state} already (${b.closed?.how} at ${b.closed?.at})`), { status: 409, code: 'request-closed' })
    }
    if (!o.by?.trim() || !o.evidence?.trim()) throw new Error('by and evidence are required')
    return { binding: this.closeRequired(b, { by: o.by.trim(), how: 'withdrawn by its producer', evidence: o.evidence.trim().slice(0, 2000), receipt: o.receipt ?? null }, 'withdrawn'), duplicate: false }
  }

  // The native item is no longer open while its reader answered: decided, replaced or withdrawn at its source.
  settleRequired(id: string, evidence: string): RequiredBinding | null {
    const b = this.requiredOf(id)
    return b && b.state === 'open' ? this.closeRequired(b, { by: 'its source', how: 'settled at its source', evidence, receipt: null }, 'settled') : b
  }

  private closeRequired(b: RequiredBinding, c: { by: string; how: string; evidence: string; receipt: string | null }, state: RequiredBinding['state']): RequiredBinding {
    b.state = state
    b.closed = { at: new Date().toISOString(), ...c }
    this.db.prepare('UPDATE required SET body = ?, state = ? WHERE id = ?').run(JSON.stringify(b), state, b.id)
    return b
  }
  requiredOf(id: string): RequiredBinding | null { const r = this.db.prepare('SELECT body FROM required WHERE id = ?').get(id) as { body: string } | undefined; return r ? JSON.parse(r.body) : null }
  requiredOpen(): RequiredBinding[] { return (this.db.prepare('SELECT body FROM required WHERE state = \'open\'').all() as { body: string }[]).map(r => JSON.parse(r.body)) }

  manualByReceipt(receipt: string): ManualRequest | null { const r = this.db.prepare('SELECT body FROM manual WHERE receipt = ?').get(receipt) as { body: string } | undefined; return r ? JSON.parse(r.body) : null }
  manualOf(id: string): ManualRequest | null { const r = this.db.prepare('SELECT body FROM manual WHERE id = ?').get(id) as { body: string } | undefined; return r ? JSON.parse(r.body) : null }
  manualOpen(): ManualRequest[] { return (this.db.prepare('SELECT body FROM manual WHERE state = \'open\'').all() as { body: string }[]).map(r => JSON.parse(r.body)) }
  manualAll(): ManualRequest[] { return (this.db.prepare('SELECT body FROM manual').all() as { body: string }[]).map(r => JSON.parse(r.body)) }
}

// A manual request as a row of the view.
export function manualRow(m: ManualRequest): PersonRequest {
  return {
    id: m.id, kind: 'manual', source: 'manual', text: m.text, addressee: m.assignment.decider ?? '', from: m.by, since: m.at, project: m.project,
    run: null, task: null, state: 'open', work: { node: null, name: null, waits: m.blocks.length ? `${m.blocks.join(', ')} wait${m.blocks.length === 1 ? 's' : ''} on it` : (m.needs ?? 'registered by hand') },
    // p3: always actionable: the checked close (done with evidence, or withdrawn with a reason) through WFE
    action: { kind: 'manual-close', url: m.url, api: `api/person/requests/manual/${encodeURIComponent(m.id)}`, ...(m.doneWhen ? { label: m.doneWhen } : {}) },
    assignment: m.assignment, via: null, ...(m.origin ? { origin: m.origin } : {}),
  }
}

let shared: PersonRequestIndex | null = null
export function personRequestIndex(area: string): PersonRequestIndex { return shared ??= new PersonRequestIndex(area) }
