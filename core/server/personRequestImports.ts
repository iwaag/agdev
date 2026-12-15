// The person's requests across installations (ensure_notification p4, docs/person-requests.md *Across installations*).
//
// Source side: `exportAnswer` serves this installation's own open requests (its index, never imported rows) to a peer
// configured with `personRequests.share` for the same person: the ordered changes after the peer's cursor, or — first
// participation, another generation, an unknown cursor, a periodic reconciliation — the open set with the cursor it is
// consistent with.
//
// Receiver side: `PersonRequestImports` keeps what each followed origin exported, in its own store
// (<area>/.local/person-requests-imports.sqlite), apart from the local index and its ordered stream. Per origin: the
// generation, the cursor and the last successful read. A page and its progress commit together; a repeated page, an
// old change after a closure, a restart in the middle of an import change nothing twice. A closure applies to the
// opening it closed; disappearance is inferred only from a complete open set. A failing origin keeps its last rows,
// marked; a revoked one is suppressed (not shown, not closed: its work stays the source's) and reported.
// `importPass` runs from the service's background loop; one slow peer never holds local collection.
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PeerConfig, PeerEntry } from '../shared/peers.ts'
import { EXPORT_MAX_BYTES, EXPORT_MAX_ROWS, EXPORT_SCHEMA, defaultInbox, exportRowOf, originRequestId, parseExportAnswer, remoteActionUrl, type ExportAnswer, type ExportChange, type ExportRow } from '../shared/personRequestShare.ts'
import type { PersonRequestIndex } from './personRequestIndex.ts'
import { sourceKeyOf } from './personRequestIndex.ts'
import type { Fault, PersonRequest, RequestsView } from './personRequests.ts'

export const IMPORT_EVERY_MS = 30_000
export const RECONCILE_MS = 10 * 60_000
export const STALE_AFTER_MS = 5 * 60_000
export const PEER_READ_MS = 8_000

// ---- source side ------------------------------------------------------------------------------

const rev = (r: PersonRequest) => createHash('sha256').update(JSON.stringify([r.text, r.state, r.action, r.assignment ?? null, r.work?.waits ?? null])).digest('hex').slice(0, 16)
const exportOf = (r: PersonRequest): ExportRow => exportRowOf(r, { scope: sourceKeyOf(r), revision: rev(r), peerRequest: r.peerRequest ?? null })

// Who may read: the credential's holder is a configured peer with `personRequests.share` for this installation's person.
// Returns the peer, or the reason it may not (403).
export function exportAllowed(cfg: PeerConfig, holder: string, person: string | null): { peer: PeerEntry } | { refused: string } {
  const peer = cfg.peers.find(p => p.instance === holder)
  if (!peer) return { refused: `${holder} holds a credential of this installation but is not a configured peer` }
  const sh = peer.personRequests.share
  if (!sh) return { refused: `this installation does not share the person's requests with ${peer.label} (peers.json personRequests.share)` }
  if (!person) return { refused: 'no person is configured on this installation' }
  if (sh.person !== person) return { refused: `sharing with ${peer.label} names ${sh.person}, but this installation's person is ${person}` }
  return { peer }
}

export function exportAnswer(idx: PersonRequestIndex, view: RequestsView | null, o: { instance: string; to: string; person: string; generation: string | null; after: number | null; snapshot: boolean; limit: number }): ExportAnswer {
  const health = { complete: !!view?.complete, failed: view ? Object.entries(view.sources).filter(([, s]) => s.state === 'failed' || s.state === 'unavailable').map(([k]) => k) : ['view'], at: view?.at ?? null }
  const base = { schema: EXPORT_SCHEMA, instance: o.instance, to: o.to, person: o.person, generation: idx.generation, health } as const
  const limit = Math.min(Math.max(o.limit, 1), EXPORT_MAX_ROWS)
  const reset = o.generation !== idx.generation || o.after === null || o.after < 0 || o.after > idx.cursor()
  if (reset || o.snapshot) {
    const s = idx.snapshot()
    const open = s.open.filter(r => r.source !== 'peer').map(exportOf)
    if (open.length > EXPORT_MAX_ROWS) throw new Error(`more than ${EXPORT_MAX_ROWS} open requests: the export is refused rather than partial`)
    return { ...base, cursor: s.cursor, reset: reset && !o.snapshot, snapshot: o.snapshot, changes: [], open, more: false }
  }
  const c = idx.changes(o.after!, limit)
  const changes: ExportChange[] = c.changes.map(x => ({ seq: x.seq, id: x.id, change: x.change, at: x.at, row: x.row ? exportOf({ ...x.row, opened: x.row.opened ?? { at: x.at, seq: x.seq } }) : null, closed: x.closed ? { at: x.closed.at, how: x.closed.how } : null }))
  return { ...base, cursor: c.cursor, reset: false, snapshot: false, changes, open: null, more: c.cursor < idx.cursor() }
}

// ---- receiver side ----------------------------------------------------------------------------

export type OriginState = 'ok' | 'never' | 'unreachable' | 'incompatible' | 'invalid' | 'refused' | 'revoked'
export interface OriginStatus {
  instance: string; label: string; state: OriginState; stale: boolean
  generation: string | null; cursor: number | null; lastOk: string | null; lastTry: string | null; error: string | null
  health: { complete: boolean; failed: string[]; at: string | null } | null
  open: number; suppressed: number; reconciledAt: string | null
}
interface ImportedRow { origin: string; id: string; opening: number; state: 'open' | 'closed' | 'suppressed'; row: ExportRow; closed: { at: string; how: string; seq: number | null } | null }

export class PersonRequestImports {
  readonly file: string
  private db: DatabaseSync
  constructor(area: string) {
    this.file = join(area, '.local', 'person-requests-imports.sqlite')
    mkdirSync(dirname(this.file), { recursive: true })
    this.db = new DatabaseSync(this.file)
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS origins (instance TEXT PRIMARY KEY, label TEXT NOT NULL, state TEXT NOT NULL, generation TEXT, cursor INTEGER,
        last_ok TEXT, last_try TEXT, error TEXT, health TEXT, reconciled_at TEXT);
      CREATE TABLE IF NOT EXISTS imported (origin TEXT NOT NULL, id TEXT NOT NULL, opening INTEGER NOT NULL, state TEXT NOT NULL, row TEXT NOT NULL,
        updated TEXT NOT NULL, closed TEXT, PRIMARY KEY (origin, id, opening));
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, origin TEXT NOT NULL, at TEXT NOT NULL, what TEXT NOT NULL);`)
  }
  close() { this.db.close() }
  private tx<T>(f: () => T): T { this.db.exec('BEGIN'); try { const r = f(); this.db.exec('COMMIT'); return r } catch (e) { this.db.exec('ROLLBACK'); throw e } }
  private note(origin: string, what: string) { this.db.prepare('INSERT INTO events (origin, at, what) VALUES (?, ?, ?)').run(origin, new Date().toISOString(), what.slice(0, 1000)) }

  origin(instance: string): { state: OriginState; generation: string | null; cursor: number | null; lastOk: string | null; reconciledAt: string | null } | null {
    const r = this.db.prepare('SELECT state, generation, cursor, last_ok, reconciled_at FROM origins WHERE instance = ?').get(instance) as { state: OriginState; generation: string | null; cursor: number | null; last_ok: string | null; reconciled_at: string | null } | undefined
    return r ? { state: r.state, generation: r.generation, cursor: r.cursor, lastOk: r.last_ok, reconciledAt: r.reconciled_at } : null
  }
  private ensureOrigin(instance: string, label: string) { this.db.prepare('INSERT INTO origins (instance, label, state) VALUES (?, ?, \'never\') ON CONFLICT(instance) DO UPDATE SET label = excluded.label').run(instance, label) }

  // A read failed: the origin keeps its rows (nothing closes), with the reason. `refused` (the source no longer shares)
  // suppresses them like a revocation.
  failed(instance: string, label: string, state: Exclude<OriginState, 'ok' | 'never' | 'revoked'>, error: string) {
    this.tx(() => {
      this.ensureOrigin(instance, label)
      const before = this.origin(instance)?.state
      this.db.prepare('UPDATE origins SET state = ?, error = ?, last_try = ? WHERE instance = ?').run(state, error.slice(0, 500), new Date().toISOString(), instance)
      if (state === 'refused') this.suppress(instance, `the source refused: ${error}`)
      if (before !== state) this.note(instance, `${state}: ${error}`)
    })
  }

  // No longer followed here (follow removed): the rows are suppressed, not closed — their ownership stays the source's.
  revoke(instance: string, why: string) {
    this.tx(() => {
      const before = this.origin(instance)
      if (!before || before.state === 'revoked') return
      this.db.prepare('UPDATE origins SET state = \'revoked\', error = ?, last_try = ? WHERE instance = ?').run(why.slice(0, 500), new Date().toISOString(), instance)
      this.suppress(instance, why)
      this.note(instance, `revoked: ${why}`)
    })
  }
  private suppress(instance: string, why: string) {
    this.db.prepare('UPDATE imported SET state = \'suppressed\', closed = ? WHERE origin = ? AND state = \'open\'').run(JSON.stringify({ at: new Date().toISOString(), how: `suppressed: ${why}`.slice(0, 500), seq: null }), instance)
  }

  // Apply one answer, atomically with the progress it represents.
  apply(instance: string, label: string, a: ExportAnswer): { opened: number; closed: number; updated: number; skipped: number } {
    const out = { opened: 0, closed: 0, updated: 0, skipped: 0 }
    const at = new Date().toISOString()
    this.tx(() => {
      this.ensureOrigin(instance, label)
      const cur = this.origin(instance)!
      if (a.open) {
        // the authoritative open set at a.cursor: rows absent from it close (a complete answer only reaches here),
        // suppressed rows the source still lists come back
        const listed = new Map(a.open.map(r => [`${r.id}\n${r.opening}`, r]))
        for (const r of this.db.prepare('SELECT id, opening, state FROM imported WHERE origin = ? AND state IN (\'open\', \'suppressed\')').all(instance) as { id: string; opening: number; state: string }[]) {
          if (listed.has(`${r.id}\n${r.opening}`)) continue
          this.db.prepare('UPDATE imported SET state = \'closed\', closed = ?, updated = ? WHERE origin = ? AND id = ? AND opening = ?').run(JSON.stringify({ at, how: `absent from ${instance}'s open set (generation ${a.generation}, cursor ${a.cursor})`, seq: a.cursor }), at, instance, r.id, r.opening)
          out.closed++
        }
        for (const r of a.open) {
          const ex = this.db.prepare('SELECT state, row FROM imported WHERE origin = ? AND id = ? AND opening = ?').get(instance, r.id, r.opening) as { state: string; row: string } | undefined
          if (ex?.state === 'closed') { out.skipped++; continue } // a closure seen here stays: a source never reopens an opening
          if (!ex) out.opened++
          else if ((JSON.parse(ex.row) as ExportRow).revision !== r.revision || ex.state !== 'open') out.updated++
          this.db.prepare('INSERT INTO imported (origin, id, opening, state, row, updated, closed) VALUES (?, ?, ?, \'open\', ?, ?, NULL) ON CONFLICT(origin, id, opening) DO UPDATE SET state = \'open\', row = excluded.row, updated = excluded.updated, closed = NULL').run(instance, r.id, r.opening, JSON.stringify(r), at)
        }
        this.db.prepare('UPDATE origins SET reconciled_at = ? WHERE instance = ?').run(at, instance)
        if (cur.generation && cur.generation !== a.generation) this.note(instance, `generation ${cur.generation} → ${a.generation}: started again from its open set`)
      } else {
        if (cur.generation !== a.generation) throw new Error(`changes of generation ${a.generation} against ${cur.generation}: a reset is needed`)
        for (const c of a.changes) {
          if (cur.cursor !== null && c.seq <= cur.cursor) { out.skipped++; continue } // a repeated page
          if (c.change === 'closed') {
            const r = this.db.prepare('UPDATE imported SET state = \'closed\', closed = ?, updated = ? WHERE origin = ? AND id = ? AND state IN (\'open\', \'suppressed\') AND opening < ?').run(JSON.stringify({ at: c.closed?.at ?? c.at, how: c.closed?.how ?? 'closed at its source', seq: c.seq }), at, instance, c.id, c.seq)
            out.closed += Number(r.changes)
            continue
          }
          const row = c.row!
          // a replacement opening of the same ID closes the previous one (never two openings of one ID)
          const prev = this.db.prepare('UPDATE imported SET state = \'closed\', closed = ?, updated = ? WHERE origin = ? AND id = ? AND state = \'open\' AND opening <> ?').run(JSON.stringify({ at: c.at, how: `replaced by opening ${row.opening}`, seq: c.seq }), at, instance, row.id, row.opening)
          out.closed += Number(prev.changes)
          const ex = this.db.prepare('SELECT state FROM imported WHERE origin = ? AND id = ? AND opening = ?').get(instance, row.id, row.opening) as { state: string } | undefined
          if (ex?.state === 'closed') { out.skipped++; continue } // an old change after its closure
          this.db.prepare('INSERT INTO imported (origin, id, opening, state, row, updated, closed) VALUES (?, ?, ?, \'open\', ?, ?, NULL) ON CONFLICT(origin, id, opening) DO UPDATE SET state = \'open\', row = excluded.row, updated = excluded.updated').run(instance, row.id, row.opening, JSON.stringify(row), at)
          if (ex) out.updated++; else out.opened++
        }
      }
      this.db.prepare('UPDATE origins SET state = \'ok\', generation = ?, cursor = ?, last_ok = ?, last_try = ?, error = NULL, health = ? WHERE instance = ?').run(a.generation, a.cursor, at, at, JSON.stringify(a.health), instance)
      if (cur.state !== 'ok') this.note(instance, `ok at cursor ${a.cursor}${cur.state !== 'never' ? ` (was ${cur.state})` : ''}`)
    })
    return out
  }

  rows(instance?: string): ImportedRow[] {
    const q = instance ? this.db.prepare('SELECT origin, id, opening, state, row, closed FROM imported WHERE origin = ? ORDER BY origin, id, opening').all(instance) : this.db.prepare('SELECT origin, id, opening, state, row, closed FROM imported ORDER BY origin, id, opening').all()
    return (q as { origin: string; id: string; opening: number; state: ImportedRow['state']; row: string; closed: string | null }[]).map(r => ({ origin: r.origin, id: r.id, opening: r.opening, state: r.state, row: JSON.parse(r.row), closed: r.closed ? JSON.parse(r.closed) : null }))
  }
  status(instance: string, label: string): OriginStatus {
    const r = this.db.prepare('SELECT * FROM origins WHERE instance = ?').get(instance) as Record<string, string | number | null> | undefined
    const n = (st: string) => Number((this.db.prepare('SELECT COUNT(*) AS n FROM imported WHERE origin = ? AND state = ?').get(instance, st) as { n: number }).n)
    const lastOk = (r?.last_ok as string | null) ?? null
    return {
      instance, label, state: (r?.state as OriginState) ?? 'never', stale: !lastOk || Date.now() - Date.parse(lastOk) > STALE_AFTER_MS,
      generation: (r?.generation as string | null) ?? null, cursor: (r?.cursor as number | null) ?? null, lastOk, lastTry: (r?.last_try as string | null) ?? null,
      error: (r?.error as string | null) ?? null, health: r?.health ? JSON.parse(r.health as string) : null, open: n('open'), suppressed: n('suppressed'), reconciledAt: (r?.reconciled_at as string | null) ?? null,
    }
  }
  known(): string[] { return (this.db.prepare('SELECT instance FROM origins').all() as { instance: string }[]).map(r => r.instance) }
  events(instance: string, limit = 20): { at: string; what: string }[] { return (this.db.prepare('SELECT at, what FROM events WHERE origin = ? ORDER BY seq DESC LIMIT ?').all(instance, limit) as { at: string; what: string }[]) }
}

// One read of one origin: changes after the cursor (page by page), or its open set when it must start again or is due
// for reconciliation. `fetchJson` is the transport (bearer credential, timeout), injected for scratch replays.
export async function importOrigin(store: PersonRequestImports, peer: PeerEntry, o: { self: string; person: string; fetchJson: (url: string) => Promise<{ status: number; body: unknown }>; now?: number; maxPages?: number }): Promise<string> {
  const now = o.now ?? Date.now()
  const cur = store.origin(peer.instance)
  const due = !cur?.reconciledAt || now - Date.parse(cur.reconciledAt) > RECONCILE_MS
  const notes: string[] = []
  for (let page = 0; page < (o.maxPages ?? 20); page++) {
    const st = store.origin(peer.instance)
    const snapshot = page === 0 && due && st?.state === 'ok'
    const u = new URL('peers/person-requests', peer.endpoint.replace(/\/?$/, '/'))
    if (st?.generation) u.searchParams.set('generation', st.generation)
    if (st?.cursor !== null && st?.cursor !== undefined && st.state !== 'revoked' && st.state !== 'refused') u.searchParams.set('after', String(st.cursor))
    if (snapshot) u.searchParams.set('snapshot', '1')
    let r: { status: number; body: unknown }
    try { r = await o.fetchJson(u.toString()) }
    catch (e) { store.failed(peer.instance, peer.label, 'unreachable', (e as Error).name === 'TimeoutError' ? `no answer within ${PEER_READ_MS / 1000} s` : (e as Error).message); return `${peer.instance}: unreachable` }
    if (r.status === 401 || r.status === 403) { store.failed(peer.instance, peer.label, 'refused', `${r.status}: ${String((r.body as { error?: string })?.error ?? 'refused').slice(0, 300)}`); return `${peer.instance}: refused (${r.status})` }
    if (r.status === 404) { store.failed(peer.instance, peer.label, 'incompatible', 'the peer has no person-requests export (an older release)'); return `${peer.instance}: incompatible` }
    if (r.status < 200 || r.status >= 300) { store.failed(peer.instance, peer.label, 'unreachable', `${r.status}`); return `${peer.instance}: ${r.status}` }
    let a: ExportAnswer
    try { a = parseExportAnswer(r.body, { instance: peer.instance, to: o.self, person: o.person }) }
    catch (e) { const x = e as Error & { code?: string }; store.failed(peer.instance, peer.label, x.code === 'incompatible' ? 'incompatible' : 'invalid', x.message); return `${peer.instance}: ${x.code ?? 'invalid'}: ${x.message}` }
    // a gap: the first change is not the next one after the cursor (or another generation answered with changes)
    if (!a.open && st && (st.generation !== a.generation || (a.changes.length && st.cursor !== null && a.changes[0].seq > st.cursor + 1 && !a.changes.some(c => c.seq === st.cursor! + 1)))) {
      notes.push('gap: starting again from the open set')
      store.failed(peer.instance, peer.label, 'invalid', `a gap after cursor ${st.cursor}: reconciling from the open set`)
      const rr = await o.fetchJson(new URL('peers/person-requests?snapshot=1', peer.endpoint.replace(/\/?$/, '/')).toString()).catch(() => null)
      if (!rr || rr.status !== 200) return `${peer.instance}: gap, open set not read`
      try { a = parseExportAnswer(rr.body, { instance: peer.instance, to: o.self, person: o.person }) } catch (e) { return `${peer.instance}: gap, ${(e as Error).message}` }
    }
    const res = store.apply(peer.instance, peer.label, a)
    if (res.opened || res.closed || res.updated) notes.push(`${a.open ? (a.reset ? 'reset' : 'reconciled') : 'changes'} → +${res.opened} ~${res.updated} -${res.closed}`)
    if (!a.more) break
  }
  return `${peer.instance}: ok${notes.length ? ` (${notes.join('; ')})` : ''}`
}

// The receiving side's pass over every followed peer, and the revocation of origins no longer followed.
export async function importPass(store: PersonRequestImports, cfg: PeerConfig | null, o: { person: string | null; token: (peer: PeerEntry) => string | null; fetchImpl?: typeof fetch }): Promise<string[]> {
  const notes: string[] = []
  const followed = (cfg?.peers ?? []).filter(p => p.personRequests.follow)
  for (const inst of store.known()) if (!followed.some(p => p.instance === inst)) store.revoke(inst, 'this installation no longer follows its requests (peers.json personRequests.follow removed)')
  await Promise.all(followed.map(async peer => {
    const f = peer.personRequests.follow!
    if (!o.person || f.person !== o.person) { store.failed(peer.instance, peer.label, 'invalid', `follow names ${f.person}, but this installation's person is ${o.person ?? 'not configured'}`); notes.push(`${peer.instance}: person mismatch`); return }
    const token = o.token(peer)
    if (!token) { store.failed(peer.instance, peer.label, 'refused', 'no credential from this peer is installed (agdev core peer credential install)'); notes.push(`${peer.instance}: no credential`); return }
    const fetchJson = async (url: string) => {
      const r = await (o.fetchImpl ?? fetch)(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, signal: AbortSignal.timeout(PEER_READ_MS) })
      const raw = await r.text()
      if (raw.length > EXPORT_MAX_BYTES) throw new Error(`the answer is over ${EXPORT_MAX_BYTES / 1024} KiB`)
      let body: unknown = null
      try { body = JSON.parse(raw) } catch { body = { error: raw.slice(0, 200) } }
      return { status: r.status, body }
    }
    notes.push(await importOrigin(store, peer, { self: cfg!.self, person: o.person, fetchJson }))
  }))
  return notes
}

// ---- the combined view ------------------------------------------------------------------------

export interface CombinedView extends RequestsView {
  combined: true
  origins: Record<string, OriginStatus & { inbox: string | null }>
  local: { complete: boolean; count: number }
}

// The local view and every followed origin's open rows, keyed by origin. A row the local view already represents is
// not added twice: an imported row asked for by one of this installation's own delegations (peerRequest) is shown as
// that delegation's view (`remote.relays`). `complete` only when the local view and every followed origin are ok and
// fresh. Revoked or refused origins show no rows, only a fault for internal reconciliation.
export function combinedView(local: RequestsView, store: PersonRequestImports | null, cfg: PeerConfig | null, delegations: (request: string) => { delegation: string; parent: string } | null): CombinedView {
  const followed = (cfg?.peers ?? []).filter(p => p.personRequests.follow)
  const origins: CombinedView['origins'] = {}
  const items: PersonRequest[] = [...local.items]
  const faults: Fault[] = [...local.faults]
  const have = new Set(items.map(i => i.id))
  for (const peer of followed) {
    const inbox = peer.personRequests.follow!.inbox ?? defaultInbox(peer.endpoint)
    const st = store ? store.status(peer.instance, peer.label) : { instance: peer.instance, label: peer.label, state: 'never' as const, stale: true, generation: null, cursor: null, lastOk: null, lastTry: null, error: 'no import store', health: null, open: 0, suppressed: 0, reconciledAt: null }
    origins[peer.instance] = { ...st, inbox }
    if (!store) continue
    for (const r of store.rows(peer.instance)) {
      if (r.state !== 'open') continue
      const x = r.row
      const id = originRequestId(peer.instance, x.id)
      if (have.has(id)) continue
      have.add(id)
      const relays = x.peerRequest ? delegations(x.peerRequest) : null
      items.push({
        id, kind: x.kind as PersonRequest['kind'], source: 'peer', scope: `origin.${peer.instance}`, text: x.text, addressee: local.person ?? '', from: peer.label, since: x.since,
        project: x.project, run: null, task: null, state: st.state === 'ok' && !st.stale ? 'open' : `open (last read ${st.lastOk ?? 'never'})`,
        work: { node: null, name: null, waits: x.waits ?? `${peer.label} waits on it` },
        // the source's own page, or its inbox focused on this request: never a route of this installation
        action: { kind: 'link', url: remoteActionUrl(x, inbox), ...(x.action.label ? { label: x.action.label } : {}), native: { ref: x.id, revision: x.revision, opening: String(x.opening) } },
        assignment: x.assignment ? { party: 'person', basis: x.assignment.basis, reason: x.assignment.reason, evidence: x.assignment.evidence, ...(x.assignment.blocks ? { blocks: x.assignment.blocks } : {}), decider: local.person } : null,
        via: null,
        remote: { instance: peer.instance, label: peer.label, native: x.id, opening: x.opening, revision: x.revision, scope: x.scope, state: st.state, ...(relays ? { relays } : {}) },
      })
    }
    if (st.suppressed && (st.state === 'revoked' || st.state === 'refused')) faults.push({ id: `origin.${peer.instance}`, kind: 'provider', reason: `${st.suppressed} imported request(s) of ${peer.label} are suppressed (${st.state}: ${st.error ?? ''}); they stay open at ${peer.instance}`, run: null, correction: `restore the sharing on both sides, or settle them at ${peer.label}` })
  }
  // origins no longer followed: their suppressed rows are reported, never shown
  if (store) for (const inst of store.known()) if (!followed.some(p => p.instance === inst)) {
    const st = store.status(inst, inst)
    if (st.suppressed) faults.push({ id: `origin.${inst}`, kind: 'provider', reason: `${st.suppressed} request(s) imported from ${inst} are suppressed: this installation no longer follows it (${st.error ?? 'revoked'}); they stay open at ${inst}`, run: null, correction: `settle them at ${inst}, or follow it again (peers.json personRequests.follow)` })
  }
  items.sort((a, b) => (a.since ?? '').localeCompare(b.since ?? ''))
  const originsOk = Object.values(origins).every(o => o.state === 'ok' && !o.stale && !!o.health?.complete)
  return { ...local, items, faults, combined: true, origins, local: { complete: local.complete, count: local.items.length }, complete: local.complete && originsOk }
}
