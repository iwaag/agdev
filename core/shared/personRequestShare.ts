// The person's requests across installations (ensure_notification p4, docs/person-requests.md *Across installations*).
//
// A source installation exports the open requests of its own index — never rows it imported — to a receiver that both
// sides configured for the same person (peers.json `personRequests.share` / `follow`). The receiver keeps them apart
// from its local view, keyed by origin: `origin:<instance>/<native id>`. A native ID is the source's; the same native
// ID on two installations is two requests. The receiver never acts through its own write routes on an imported row:
// the action opens the source's own page (or the source's inbox focused on that request).
//
// Pure: the wire shape and its checks, shared by the export route, the importer, the CLI and tests.
import type { Assignment } from './assignment.ts'

export const EXPORT_SCHEMA = 'agdev.person-requests.export.v1'
export const EXPORT_MAX_ROWS = 500
export const EXPORT_MAX_BYTES = 1024 * 1024
export const ORIGIN_PREFIX = 'origin:'

// One exported request: a safe summary, its stable opening and revision, why the person, and where to act.
export interface ExportRow {
  id: string                 // the source's native request ID
  opening: number            // the source index's opening (opened.seq): a replacement is a new opening
  openedAt: string
  revision: string           // the digest of what the source shows (a changed row has a new revision)
  kind: string
  text: string               // a safe summary (no private evidence, no report body)
  since: string | null
  project: string | null
  waits: string | null
  scope: string              // the source's reader scope that owns its closure
  assignment: Pick<Assignment, 'basis' | 'reason' | 'evidence' | 'blocks'> | null
  action: { kind: string; url: string | null; label: string | null; native: { ref: string; revision: string | null; opening: string | null } | null }
  // the peer request (r-…) of the run that holds it, when that run was asked by another installation: the requester
  // shows it as the view of its own delegation, never as a second request
  peerRequest: string | null
}
export interface ExportChange { seq: number; id: string; change: 'opened' | 'updated' | 'closed'; at: string; row: ExportRow | null; closed: { at: string; how: string } | null }
export interface ExportHealth { complete: boolean; failed: string[]; at: string | null }
export interface ExportAnswer {
  schema: typeof EXPORT_SCHEMA
  instance: string           // the exporting installation
  to: string                 // the receiver it answers (the credential's holder)
  person: string
  generation: string
  cursor: number
  health: ExportHealth
  // either the ordered changes after the receiver's cursor, or (reset / snapshot) the open set at `cursor`
  reset: boolean
  snapshot: boolean
  changes: ExportChange[]
  open: ExportRow[] | null
  more: boolean
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const cut = (v: unknown, n: number): string | null => typeof v === 'string' && v.trim() ? (v.trim().length > n ? `${v.trim().slice(0, n - 1)}…` : v.trim()) : null
const abs = (v: unknown): string | null => typeof v === 'string' && /^https?:\/\/[^\s]+$/.test(v) ? v : null

// A local row as the source exports it. `peerRequest`: the run's input.source.message request id, when asked by a peer.
export function exportRowOf(r: { id: string; kind: string; text: string; since: string | null; project: string | null; scope?: string; source: string; work?: { waits?: string } | null; assignment?: Assignment | null; action: { kind: string; url: string | null; label?: string; native?: { ref: string; revision: string | null; opening?: string | null } }; opened?: { at: string; seq: number } | null }, o: { scope: string; revision: string; peerRequest: string | null }): ExportRow {
  const a = r.assignment
  return {
    id: r.id, opening: r.opened?.seq ?? 0, openedAt: r.opened?.at ?? r.since ?? '', revision: o.revision, kind: r.kind,
    text: cut(r.text, 600) ?? '', since: r.since, project: r.project, waits: cut(r.work?.waits, 300), scope: o.scope,
    // references only: evidence names records (a clause, an entry, a question), never their private content
    assignment: a ? { basis: a.basis, reason: cut(a.reason, 300) ?? '', evidence: (a.evidence ?? []).slice(0, 5).map(x => x.slice(0, 200)), ...(a.blocks?.length ? { blocks: a.blocks.slice(0, 10) } : {}) } : null,
    action: { kind: r.action.kind, url: abs(r.action.url), label: cut(r.action.label, 120), native: r.action.native ? { ref: r.action.native.ref, revision: r.action.native.revision ?? null, opening: r.action.native.opening ?? null } : null },
    peerRequest: o.peerRequest,
  }
}

const NATIVE = /^[a-z][a-z-]*:[^\s]{1,400}$/
function checkRow(x: unknown, where: string): ExportRow {
  if (!isObj(x)) throw new Error(`${where} is not an object`)
  if (typeof x.id !== 'string' || !NATIVE.test(x.id)) throw new Error(`${where}.id is not a native request ID`)
  if (x.id.startsWith(ORIGIN_PREFIX)) throw new Error(`${where}.id ${x.id} is an imported row: a source exports only its own requests (no transitive forwarding)`)
  if (!Number.isInteger(x.opening) || (x.opening as number) < 0) throw new Error(`${where}.opening is the source's opening sequence`)
  if (typeof x.revision !== 'string' || !x.revision) throw new Error(`${where}.revision is required`)
  if (typeof x.kind !== 'string' || !x.kind) throw new Error(`${where}.kind is required`)
  if (typeof x.text !== 'string') throw new Error(`${where}.text is required`)
  if (typeof x.scope !== 'string' || !x.scope) throw new Error(`${where}.scope is required`)
  const act = isObj(x.action) ? x.action : null
  if (!act || typeof act.kind !== 'string') throw new Error(`${where}.action is required`)
  if (act.url !== null && act.url !== undefined && !abs(act.url)) throw new Error(`${where}.action.url is an absolute http(s) link or null`)
  const asg = isObj(x.assignment) ? x.assignment : null
  if (asg && (typeof asg.basis !== 'string' || !Array.isArray(asg.evidence))) throw new Error(`${where}.assignment has a basis and evidence`)
  return {
    id: x.id, opening: x.opening as number, openedAt: String(x.openedAt ?? ''), revision: x.revision, kind: x.kind, text: cut(x.text, 600) ?? '',
    since: typeof x.since === 'string' ? x.since : null, project: typeof x.project === 'string' ? x.project : null, waits: cut(x.waits, 300), scope: x.scope,
    assignment: asg ? { basis: asg.basis as Assignment['basis'], reason: cut(asg.reason, 300) ?? '', evidence: (asg.evidence as unknown[]).filter((y): y is string => typeof y === 'string').slice(0, 5), ...(Array.isArray(asg.blocks) ? { blocks: (asg.blocks as unknown[]).filter((y): y is string => typeof y === 'string').slice(0, 10) } : {}) } : null,
    action: { kind: act.kind, url: abs(act.url), label: cut(act.label, 120), native: isObj(act.native) && typeof act.native.ref === 'string' ? { ref: act.native.ref, revision: typeof act.native.revision === 'string' ? act.native.revision : null, opening: typeof act.native.opening === 'string' ? act.native.opening : null } : null },
    peerRequest: typeof x.peerRequest === 'string' && /^r-[0-9a-f]{24}$/.test(x.peerRequest) ? x.peerRequest : null,
  }
}

// Check an export answer against the exchange it answers. Throws `incompatible` (another schema) or `invalid`.
export function parseExportAnswer(body: unknown, expect: { instance: string; to: string; person: string }): ExportAnswer {
  const o = isObj(body) ? body : {}
  if (o.schema !== EXPORT_SCHEMA) throw Object.assign(new Error(`schema is ${String(o.schema)}, not ${EXPORT_SCHEMA}`), { code: 'incompatible' })
  const bad = (m: string) => Object.assign(new Error(m), { code: 'invalid' })
  if (o.instance !== expect.instance) throw bad(`the answer is from ${String(o.instance)}, not the configured peer ${expect.instance}`)
  if (o.to !== expect.to) throw bad(`the answer is addressed to ${String(o.to)}, not this installation ${expect.to}`)
  if (o.person !== expect.person) throw bad(`the answer is for ${String(o.person)}, not ${expect.person}`)
  if (typeof o.generation !== 'string' || !o.generation) throw bad('generation is required')
  if (!Number.isInteger(o.cursor) || (o.cursor as number) < 0) throw bad('cursor is a sequence number')
  const h = isObj(o.health) ? o.health : null
  if (!h || typeof h.complete !== 'boolean') throw bad('health.complete is required')
  const changes = Array.isArray(o.changes) ? o.changes : []
  const open = o.open === null || o.open === undefined ? null : o.open
  if (open !== null && !Array.isArray(open)) throw bad('open is a list or null')
  if ((o.reset || o.snapshot) && open === null) throw bad('a reset or snapshot carries the open set')
  if (changes.length > EXPORT_MAX_ROWS || (open?.length ?? 0) > EXPORT_MAX_ROWS) throw bad(`more than ${EXPORT_MAX_ROWS} rows in one answer`)
  let last = -1
  const ch = changes.map((c: unknown, i: number): ExportChange => {
    if (!isObj(c)) throw bad(`changes[${i}] is not an object`)
    if (!Number.isInteger(c.seq) || (c.seq as number) <= last) throw bad(`changes[${i}].seq is not in order`)
    last = c.seq as number
    if (!['opened', 'updated', 'closed'].includes(String(c.change))) throw bad(`changes[${i}].change is opened, updated or closed`)
    if (typeof c.id !== 'string' || !NATIVE.test(c.id) || c.id.startsWith(ORIGIN_PREFIX)) throw bad(`changes[${i}].id is not a native request ID`)
    const row = c.change === 'closed' ? null : (() => { try { return checkRow(c.row, `changes[${i}].row`) } catch (e) { throw bad((e as Error).message) } })()
    if (row && row.id !== c.id) throw bad(`changes[${i}] names ${c.id} but its row is ${row.id}`)
    return { seq: c.seq as number, id: c.id, change: c.change as ExportChange['change'], at: String(c.at ?? ''), row, closed: c.change === 'closed' ? { at: String((isObj(c.closed) ? c.closed.at : null) ?? c.at ?? ''), how: String((isObj(c.closed) ? c.closed.how : null) ?? 'closed at its source') } : null }
  })
  if (ch.length && (o.cursor as number) < last) throw bad('cursor is behind the last change')
  const rows = open ? (open as unknown[]).map((r, i) => { try { return checkRow(r, `open[${i}]`) } catch (e) { throw bad((e as Error).message) } }) : null
  return {
    schema: EXPORT_SCHEMA, instance: expect.instance, to: expect.to, person: expect.person, generation: o.generation, cursor: o.cursor as number,
    health: { complete: h.complete, failed: Array.isArray(h.failed) ? (h.failed as unknown[]).filter((y): y is string => typeof y === 'string').slice(0, 50) : [], at: typeof h.at === 'string' ? h.at : null },
    reset: o.reset === true, snapshot: o.snapshot === true, changes: ch, open: rows, more: o.more === true,
  }
}

export const originRequestId = (instance: string, nativeId: string) => `${ORIGIN_PREFIX}${instance}/${nativeId}`
export function parseOriginId(id: string): { instance: string; native: string } | null {
  const m = /^origin:([a-z][a-z0-9-]{0,40}-[0-9a-f]{12})\/(.+)$/.exec(id)
  return m ? { instance: m[1], native: m[2] } : null
}

// Where the person acts on an imported request: the source's own page when the row has one, else the source's inbox
// focused on that request and opening. Never a route of the receiving installation.
export function remoteActionUrl(row: Pick<ExportRow, 'id' | 'opening' | 'action'>, inbox: string | null): string | null {
  if (row.action.url) return row.action.url
  if (!inbox) return null
  const u = new URL(inbox)
  u.searchParams.set('focus', row.id)
  u.searchParams.set('opening', String(row.opening))
  return u.toString()
}
// The default inbox of a peer: its aghangout request view beside its WFE API (…/wfe/api → …/hangout/?view=requests).
export const defaultInbox = (endpoint: string) => { try { return new URL('/hangout/?view=requests', endpoint).toString() } catch { return null } }
