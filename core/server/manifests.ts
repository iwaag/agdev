// Manifests (big_long_task p3, p4; docs/manifests.md): a long task's short
// English agreement, written by a person and ponderer together and accepted by
// the person. Each manifest has its own identity (an id chosen at creation, and
// a title that is display only); a conversation may hold any number of them,
// and one may be linked to several conversations.
//
// - The draft, its edits and an agent's proposals are WFE's working record:
//   <area>/.local/manifests/<id>.json (ag.manifest-draft.v2), written under the
//   file's lock by the service and the CLI on the coordinator.
// - An accepted version is one commit of the catalog: manifests/<id>/manifest.md
//   (the exact bytes on screen) and manifests/<id>/manifest.yaml (ag.manifest.v1:
//   title, wish, rooms, every version's hash, who accepted it and when), with the
//   trailers `Manifest-Version: <id>@v<N>` and `Manifest-Operation: <op>`. The draft
//   record keeps a receipt before the commit and the commit after it is read
//   back, so a lost answer is reconciled with the catalog before a retry.
// - A run is given `<id>@v<N>` (`input.manifest`): the bytes of that commit,
//   checked against the version's hash, in its run folder; every delegation and
//   hand-back re-reads the same commit.
// - Names from before p4 (`<conversation>@v<N>`, `?manifest=<conversation>`) resolve
//   through aliases.json, written by the migration.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stringify as yamlStringify } from 'yaml'
import type { CatalogContext } from './catalog.ts'
import { atomicWrite } from './files.ts'
import { withLock } from './lock.ts'
import { RequestError } from './workspace.ts'

export const MANIFEST_FILE = 'manifest.md'
export const MANIFEST_PURPOSE = 'The agreement for this long task: the outcome wanted, what the worker or ponderer may decide on the spot, and what is reserved for the person. Read it before deciding; delegations carry it on.'
export const CATALOG_DIR = 'manifests'
export const VERSION_TRAILER = 'Manifest-Version'
export const OPERATION_TRAILER = 'Manifest-Operation'
const MAX_TEXT = 64 * 1024
const MAX_TITLE = 120
const KEEP_TEXTS = 40
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/

import { cyclePolicyOf, missingClauses, samePolicy, validCycle, validReviewPolicy, type CyclePolicy, type ReviewPolicy, type RunCycle } from '../shared/cycle.ts'
import { type AcceptanceRequest, type CatalogManifest, type ManifestEdit, type ManifestProposal, type ManifestRecord, type ManifestSummary, type ManifestVersion, type ManifestWish } from '../shared/views/manifests.ts'
export { type AcceptanceRequest, type CatalogManifest, type DraftPolicy, type ManifestEdit, type ManifestProposal, type ManifestRecord, type ManifestRoom, type ManifestSummary, type ManifestVersion, type ManifestWish } from '../shared/views/manifests.ts'
const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex')
const now = () => new Date().toISOString()
export const catalogPath = (id: string) => `${CATALOG_DIR}/${id}/${MANIFEST_FILE}`
export const catalogMetaPath = (id: string) => `${CATALOG_DIR}/${id}/manifest.yaml`


// What a run is given: one accepted version, by identity and hash.
export interface ManifestRef {
  manifest: string; version: number; sha256: string; bytes: number
  accepted: { at: string; by: string }
  catalog?: { commit: string; path: string }
  file: string // in the run folder
  purpose: string
  via?: string
  // A reference written before p4 named the conversation instead.
  conversation?: string
}
export const policyDigest = (p: Pick<ReviewPolicy, 'ordinaryCycle' | 'clause' | 'points'>) => sha(JSON.stringify({ ordinaryCycle: p.ordinaryCycle, clause: p.clause, points: p.points }))
export const refName = (r: { manifest?: string; conversation?: string; version: number }) => `${r.manifest ?? r.conversation}@v${r.version}`

const dirOf = (area: string) => join(area, '.local', 'manifests')
const fileOf = (area: string, id: string) => join(dirOf(area), `${id}.json`)
const aliasFile = (area: string) => join(dirOf(area), 'aliases.json')

export function checkId(id: string, what = 'a manifest id') { if (!ID.test(id)) throw new RequestError(400, `${id} is not ${what} (lower-case letters, digits and -, at most 48)`) }
function checkText(text: unknown): string {
  if (typeof text !== 'string') throw new RequestError(400, 'text is a string')
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT) throw new RequestError(413, `a manifest is at most ${MAX_TEXT} bytes`)
  return text.replace(/\r\n/g, '\n')
}
function checkTitle(title: unknown): string {
  const t = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : ''
  if (!t) throw new RequestError(400, 'a manifest needs a title: what the long task is, in a few words')
  if (t.length > MAX_TITLE) throw new RequestError(400, `a title is at most ${MAX_TITLE} characters`)
  return t
}

// ---- the aliases of names from before p4 -------------------------------------------------

// conversations[<conversation>]: the manifests made in that room (a room-only link opens the
// list), and versions[<n>] = '<id>@v<m>' for an accepted link or a run input issued then.
export interface Aliases { kind: 'ag.manifest-aliases.v1'; conversations: Record<string, { manifests: string[]; versions: Record<string, string>; record?: string }> }
export async function readAliases(area: string): Promise<Aliases> {
  const t = await readFile(aliasFile(area), 'utf8').catch(() => null)
  return t ? JSON.parse(t) as Aliases : { kind: 'ag.manifest-aliases.v1', conversations: {} }
}
export async function writeAliases(area: string, change: (a: Aliases) => void): Promise<Aliases> {
  await mkdir(dirOf(area), { recursive: true })
  return withLock(aliasFile(area), async () => {
    const a = await readAliases(area)
    change(a)
    await atomicWrite(aliasFile(area), `${JSON.stringify(a, null, 2)}\n`)
    return a
  }, { what: 'the manifest aliases' })
}

// ---- the record --------------------------------------------------------------------

export async function readManifest(area: string, id: string): Promise<ManifestRecord | null> {
  checkId(id)
  const t = await readFile(fileOf(area, id), 'utf8').catch(() => null)
  if (t === null) return null
  const r = JSON.parse(t) as ManifestRecord
  return r.kind === 'ag.manifest-draft.v2' ? r : null
}

async function change<T>(area: string, id: string, fn: (r: ManifestRecord | null) => Promise<{ record: ManifestRecord | null; out: T }>): Promise<T> {
  checkId(id)
  await mkdir(dirOf(area), { recursive: true })
  return withLock(fileOf(area, id), async () => {
    const cur = await readManifest(area, id)
    const { record, out } = await fn(cur)
    if (record) await writeRecord(area, record)
    return out
  }, { what: `manifest ${id}` })
}
export const writeRecord = (area: string, r: ManifestRecord) => atomicWrite(fileOf(area, r.id), `${JSON.stringify(r, null, 2)}\n`)

function need(r: ManifestRecord | null, id: string): ManifestRecord {
  if (!r) throw new RequestError(404, `there is no manifest ${id}`, { code: 'no-manifest' })
  return r
}

function bump(r: ManifestRecord, text: string, by: string, extra: Partial<ManifestEdit> = {}): number {
  const revision = r.draft.revision + 1
  r.draft = { revision, text, at: now(), by }
  r.edits.push({ revision, at: r.draft.at, by, sha256: sha(text), ...extra })
  r.texts[String(revision)] = text
  const old = Object.keys(r.texts).filter(k => /^\d+$/.test(k)).map(Number).sort((a, b) => b - a).slice(KEEP_TEXTS)
  for (const k of old) delete r.texts[String(k)]
  // A change after acceptance is a new draft until it is accepted; back to the accepted text, accepted again.
  const last = r.versions.at(-1)
  r.state = last && last.sha256 === sha(text) ? 'accepted' : 'drafting'
  return revision
}

export async function listManifests(area: string, o: { conversation?: string } = {}): Promise<ManifestRecord[]> {
  const names = await readdir(dirOf(area)).catch(() => [] as string[])
  const out: ManifestRecord[] = []
  for (const n of names) {
    const m = /^(.+)\.json$/.exec(n)
    if (!m || !ID.test(m[1]!)) continue
    const r = await readManifest(area, m[1]!).catch(() => null)
    if (!r) continue
    if (o.conversation && !r.rooms.some(x => x.conversation === o.conversation)) continue
    out.push(r)
  }
  return out.sort((a, b) => a.opened.at.localeCompare(b.opened.at))
}

// An id from the title (ASCII words), else a dated one; never an existing one.
async function freeId(area: string, title: string): Promise<string> {
  const base = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')
  const stem = base.length >= 3 ? base : `m-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`
  for (let i = 0; i < 50; i++) {
    const id = i === 0 && base.length >= 3 ? stem : `${stem}-${randomBytes(2).toString('hex')}`
    if (ID.test(id) && !existsSync(fileOf(area, id))) return id
  }
  throw new RequestError(500, 'no free manifest id')
}

// A new manifest: its own record, linked to the room it was made in (when one).
// `text` is the first draft (empty: the person writes it). The same `id` again
// answers with the existing record (an opener's retry), unchanged.
export async function createManifest(area: string, o: { id?: string; title: unknown; by: string; text?: unknown; conversation?: string; wish?: ManifestWish; run?: string }): Promise<{ record: ManifestRecord; created: boolean }> {
  const title = checkTitle(o.title)
  const text = o.text === undefined ? '' : checkText(o.text)
  if (o.conversation) checkId(o.conversation, 'a conversation id')
  const id = o.id ? (checkId(o.id), o.id) : await freeId(area, title)
  return change<{ record: ManifestRecord; created: boolean }>(area, id, async cur => {
    if (cur) {
      if (!o.id) throw new RequestError(409, `manifest ${id} exists`)
      return { record: null, out: { record: cur, created: false } }
    }
    const at = now()
    const r: ManifestRecord = {
      kind: 'ag.manifest-draft.v2', id, title,
      wish: o.wish ?? (o.conversation ? { conversation: o.conversation, message: null } : null),
      rooms: o.conversation ? [{ conversation: o.conversation, at, by: o.by }] : [],
      state: 'drafting', opened: { at, by: o.by, ...(o.run ? { run: o.run } : {}) },
      draft: { revision: 1, text, at, by: o.by },
      edits: [{ revision: 1, at, by: o.by, sha256: sha(text), note: 'first draft' }],
      texts: { '1': text }, proposals: [], versions: [],
    }
    return { record: r, out: { record: r, created: true } }
  })
}

// Opening an existing manifest in another room: a link, nothing else changes.
export async function linkManifest(area: string, id: string, conversation: string, by: string): Promise<ManifestRecord> {
  checkId(conversation, 'a conversation id')
  return change(area, id, async cur => {
    const r = need(cur, id)
    if (r.rooms.some(x => x.conversation === conversation)) return { record: null, out: r }
    r.rooms.push({ conversation, at: now(), by })
    return { record: r, out: r }
  })
}

export async function renameManifest(area: string, id: string, title: unknown, by: string): Promise<ManifestRecord> {
  const t = checkTitle(title)
  return change(area, id, async cur => {
    const r = need(cur, id)
    if (r.title === t) return { record: null, out: r }
    ;(r.titles ??= []).push({ at: now(), by, title: r.title })
    r.title = t
    return { record: r, out: r }
  })
}

// The person's edit (the page): written only over the revision it was made on.
export async function saveDraft(area: string, id: string, o: { text: unknown; base: unknown; by: string; note?: string; clause?: string; resolves?: string }): Promise<ManifestRecord> {
  const text = checkText(o.text)
  if (!Number.isInteger(o.base)) throw new RequestError(400, 'base is the draft revision the edit was made on')
  return change(area, id, async cur => {
    const r = need(cur, id)
    if (o.base !== r.draft.revision) throw new RequestError(409, `the draft of ${id} is at revision ${r.draft.revision}, not ${o.base}`, { code: 'draft-moved', manifest: id, revision: r.draft.revision, text: r.draft.text, by: r.draft.by, base: r.texts[String(o.base)] ?? null })
    const p = o.resolves ? r.proposals.find(x => x.id === o.resolves && x.state === 'pending') : undefined
    if (text === r.draft.text && !p) return { record: null, out: r }
    const revision = text === r.draft.text ? r.draft.revision : bump(r, text, o.by, { ...(o.note ? { note: o.note } : {}), ...(o.clause ? { clause: o.clause } : {}), ...(p ? { proposal: p.id } : {}) })
    if (p) { p.state = 'applied'; p.resolved = { at: now(), by: o.by, revision } }
    return { record: r, out: r }
  })
}

// An agent's revision (ponderer, from the chat): applied when it was made on the
// current draft of that manifest; otherwise kept as a proposal shown against the
// current text, so the person's newer edit survives.
export async function proposeDraft(area: string, id: string, o: { text: unknown; base: unknown; by: string; note: string; run?: string }): Promise<{ record: ManifestRecord; applied: boolean; proposal?: ManifestProposal }> {
  const text = checkText(o.text)
  if (!text.trim()) throw new RequestError(400, 'the revision is empty: give the full text of the manifest as you want it (--file <the whole draft>)', { code: 'empty-text' })
  if (!Number.isInteger(o.base)) throw new RequestError(400, `base is the draft revision the revision was made on (agdev core manifest show ${id})`)
  return change<{ record: ManifestRecord; applied: boolean; proposal?: ManifestProposal }>(area, id, async cur => {
    const r = need(cur, id)
    if (o.base === r.draft.revision) {
      if (text !== r.draft.text) bump(r, text, o.by, { note: o.note })
      return { record: r, out: { record: r, applied: true } }
    }
    if (!r.texts[String(o.base)]) throw new RequestError(409, `revision ${o.base} of ${id} is no longer kept; read the current draft and revise that`, { code: 'base-unknown', revision: r.draft.revision })
    const p: ManifestProposal = { id: `p-${randomBytes(4).toString('hex')}`, base: o.base as number, text, by: o.by, note: o.note, at: now(), ...(o.run ? { run: o.run } : {}), state: 'pending' }
    r.proposals.push(p)
    return { record: r, out: { record: r, applied: false, proposal: p } }
  })
}

export async function dismissProposal(area: string, id: string, pid: string, by: string, o: { own?: boolean } = {}): Promise<ManifestRecord> {
  return change(area, id, async cur => {
    const r = need(cur, id)
    const p = r.proposals.find(x => x.id === pid)
    if (!p) throw new RequestError(404, `manifest ${id} has no proposal ${pid}`)
    if (o.own && p.by !== by) throw new RequestError(403, `proposal ${pid} is ${p.by}'s, not ${by}'s`)
    if (p.state !== 'pending') return { record: null, out: r }
    p.state = 'dismissed'; p.resolved = { at: now(), by }
    return { record: r, out: r }
  })
}

// ---- acceptance: a catalog commit --------------------------------------------------

// manifest.yaml beside the text: who agreed, when, from what; never the text itself.
function metaText(r: ManifestRecord, versions: ManifestVersion[], current: ManifestVersion | Omit<ManifestVersion, 'catalog'>): string {
  const doc = {
    kind: 'ag.manifest.v1', id: r.id, title: r.title,
    ...(r.wish ? { wish: r.wish } : {}),
    rooms: r.rooms.map(x => x.conversation),
    file: MANIFEST_FILE,
    current: current.version,
    versions: [...versions.filter(v => v.version !== current.version), current].sort((a, b) => a.version - b.version).map(v => ({
      version: v.version, sha256: v.sha256, bytes: v.bytes, accepted: { by: v.by, at: v.at }, draftRevision: v.revision,
      ...((v as Partial<ManifestVersion>).catalog ? { commit: (v as ManifestVersion).catalog.commit } : {}), ...(v.legacy ? { formerly: v.legacy } : {}),
      ...(v.reviewPolicy ? { reviewPolicy: { ordinaryCycle: v.reviewPolicy.ordinaryCycle, clause: v.reviewPolicy.clause, points: v.reviewPolicy.points, basis: v.reviewPolicy.basis } } : {}),
    })),
  }
  return `# A manifest's acceptance record (big_long_task p4): who agreed to ${MANIFEST_FILE}, when, and from what.\n# ${MANIFEST_FILE} is the agreed text, byte for byte; this file never changes it.\n${yamlStringify(doc, { lineWidth: 0 })}`
}

async function catalog() { return import('./catalog.ts') }

// Commits one version; answers with its commit. The receipt (`r.pending`) is the record's.
async function commitVersion(ctx: CatalogContext, r: ManifestRecord, text: string, v: Omit<ManifestVersion, 'catalog'>, op: string, author: string, note?: string): Promise<string> {
  const c = await catalog()
  const w = await c.catalogWritable(ctx)
  if (!w.ok) throw new RequestError(409, w.reason, { code: 'cluster-catalog' })
  const res = await c.catalogFilesCommit(ctx, async () => ({
    changes: [{ path: catalogPath(r.id), text }, { path: catalogMetaPath(r.id), text: metaText(r, r.versions, v) }],
    result: null,
  }), author, [
    `Accept manifest ${r.id} v${v.version}: ${r.title}`, '',
    `Accepted by ${v.by} at ${v.at} from draft revision ${v.revision} (sha256 ${v.sha256}, ${v.bytes} bytes).`,
    ...(note ? ['', note] : []),
    '', `${VERSION_TRAILER}: ${r.id}@v${v.version}`, `${OPERATION_TRAILER}: ${op}`,
  ].join('\n'))
  if (!res.changed) {
    // Nothing to commit: the same bytes are there already; the version is the commit that wrote them.
    const found = await c.catalogCommitWith(ctx, `${VERSION_TRAILER}: ${r.id}@v${v.version}`)
    if (!found) throw new RequestError(409, `manifest ${r.id}: the catalog already holds this text but no commit names v${v.version}`, { code: 'catalog-mismatch' })
    return found.commit
  }
  return res.commit
}

// What the catalog holds of a receipt: the commit, its bytes checked.
async function findCommitted(ctx: CatalogContext, id: string, op: string, digest: string): Promise<string | null> {
  const c = await catalog()
  const found = await c.catalogCommitWith(ctx, `${OPERATION_TRAILER}: ${op}`)
  if (!found) return null
  const bytes = await c.catalogBytesAt(ctx, found.commit, catalogPath(id))
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== digest) throw new RequestError(409, `manifest ${id}: the catalog commit ${found.commit.slice(0, 12)} of operation ${op} holds other bytes`, { code: 'manifest-integrity' })
  return found.commit
}

// A receipt left by an acceptance whose answer was lost: finished from the catalog, or dropped.
export async function reconcile(ctx: CatalogContext, id: string): Promise<ManifestRecord> {
  return change(ctx.area, id, async cur => {
    const r = need(cur, id)
    if (!r.pending) return { record: null, out: r }
    finish(r, await findCommitted(ctx, id, r.pending.op, r.pending.sha256))
    return { record: r, out: r }
  })
}
function finish(r: ManifestRecord, commit: string | null) {
  const p = r.pending!
  delete r.pending
  if (!commit) return // never committed: the draft is as it was
  const v: ManifestVersion = { version: p.version, sha256: p.sha256, bytes: Buffer.byteLength(r.texts[String(p.revision)] ?? r.draft.text, 'utf8'), at: p.at, by: p.by, revision: p.revision, catalog: { commit, path: catalogPath(r.id) }, ...(p.reviewPolicy ? { reviewPolicy: p.reviewPolicy } : {}) }
  if (!r.versions.some(x => x.version === v.version)) r.versions.push(v)
  r.texts[`v${v.version}`] = r.texts[String(p.revision)] ?? r.draft.text
  if (r.draft.revision === p.revision) { r.state = 'accepted'; r.closed = { at: v.at, by: v.by, version: v.version } }
}

// Accepting the version on screen: exactly that revision and those bytes, as one
// catalog commit. It ends the drafting session; it starts nothing.
export async function acceptManifest(ctx: CatalogContext, id: string, o: { base: unknown; sha256?: unknown; policySha256?: unknown; by: string }): Promise<{ record: ManifestRecord; version: ManifestVersion; duplicate: boolean }> {
  if (!Number.isInteger(o.base)) throw new RequestError(400, 'base is the draft revision on screen')
  return change<{ record: ManifestRecord; version: ManifestVersion; duplicate: boolean }>(ctx.area, id, async cur => {
    const r = need(cur, id)
    // An earlier acceptance whose answer was lost: settled first, from the catalog.
    if (r.pending) { finish(r, await findCommitted(ctx, id, r.pending.op, r.pending.sha256)); await writeRecord(ctx.area, r) }
    if (o.base !== r.draft.revision) throw new RequestError(409, `the draft of ${id} is at revision ${r.draft.revision}, not ${o.base}: read it before accepting`, { code: 'draft-moved', manifest: id, revision: r.draft.revision, text: r.draft.text })
    const text = r.draft.text
    const digest = sha(text)
    if (o.sha256 !== undefined && o.sha256 !== digest) throw new RequestError(409, 'the text on screen is not the draft\'s (hash differs)', { code: 'draft-differs' })
    if (!text.trim()) throw new RequestError(400, 'the draft is empty')
    // situation_aware_workflow p1: the review policy on screen is accepted with the text, exactly as shown.
    if (!r.policy && typeof o.policySha256 === 'string' && o.policySha256) throw new RequestError(409, `the draft of ${id} has no review policy now, but the page showed one: reload before accepting`, { code: 'policy-unseen', policy: null })
    if (r.policy) {
      if (o.policySha256 !== r.policy.sha256) throw new RequestError(409, `the draft of ${id} carries a review policy for ordinary cycles (${r.policy.policy.ordinaryCycle}); accept it as shown (policySha256 ${r.policy.sha256.slice(0, 12)}…) or reload the page`, { code: 'policy-unseen', policy: r.policy })
      const missing = missingClauses(r.policy.policy, text)
      if (missing.length) throw new RequestError(409, `the review policy cites words the draft does not contain: ${missing.map(x => `"${x}"`).join(', ')}`, { code: 'policy-clause', missing })
    }
    const last = r.versions.at(-1)
    if (last && last.sha256 === digest) {
      if (r.state !== 'accepted') { r.state = 'accepted'; return { record: r, out: { record: r, version: last, duplicate: true } } }
      return { record: null, out: { record: r, version: last, duplicate: true } }
    }
    const v = { version: (last?.version ?? 0) + 1, sha256: digest, bytes: Buffer.byteLength(text, 'utf8'), at: now(), by: o.by, revision: r.draft.revision }
    const reviewPolicy = r.policy ? validReviewPolicy(r.policy.policy, o.by, 'accepted', v.at) : undefined
    r.pending = { op: `${id}-v${v.version}-${randomBytes(4).toString('hex')}`, version: v.version, revision: v.revision, sha256: digest, at: v.at, by: o.by, ...(reviewPolicy ? { reviewPolicy } : {}) }
    await writeRecord(ctx.area, r) // the receipt, before the commit
    let commit: string
    try { commit = await commitVersion(ctx, r, text, { ...v, ...(reviewPolicy ? { reviewPolicy } : {}) }, r.pending.op, o.by) } catch (e) {
      // Unknown whether it reached Gitea: look before giving up; the draft stays as it was.
      const found = await findCommitted(ctx, id, r.pending.op, digest).catch(() => null)
      if (!found) { delete r.pending; await writeRecord(ctx.area, r); throw e }
      commit = found
    }
    finish(r, commit)
    for (const q of r.acceptance ?? []) if (q.state === 'open' && q.sha256 === digest) { q.state = 'accepted'; q.closed = { at: v.at, by: o.by, how: `accepted as v${v.version}`, version: v.version } }
    return { record: r, out: { record: r, version: r.versions.find(x => x.version === v.version)!, duplicate: false } }
  })
}

// ensure_notification p2: a producer (ponderer, the owner's agent) asks the person to accept this exact draft. It names
// the revision, the text hash and the policy digest on screen (null: no policy); all must still be the draft's.
// Idempotent by receipt; one open request per manifest (a newer one supersedes the older).
export async function requestAcceptance(area: string, id: string, o: { revision: unknown; sha256: unknown; policySha256: unknown; why: string; evidence: string[]; blocks?: string[]; by: string; receipt: string }): Promise<{ record: ManifestRecord; request: AcceptanceRequest; duplicate: boolean }> {
  if (!Number.isInteger(o.revision)) throw new RequestError(400, 'revision is the draft revision to be accepted')
  if (typeof o.sha256 !== 'string') throw new RequestError(400, 'sha256 is the hash of that draft text')
  if (o.policySha256 !== null && typeof o.policySha256 !== 'string') throw new RequestError(400, 'policySha256 is the digest of the draft\'s review policy, or null when it has none')
  if (!o.why?.trim()) throw new RequestError(400, 'why is required: why the person must accept now')
  if (!o.evidence?.length) throw new RequestError(400, 'evidence is required: the person\'s request or instruction to be asked (a message or clause reference)')
  if (!o.receipt?.trim()) throw new RequestError(400, 'receipt is required')
  return change<{ record: ManifestRecord; request: AcceptanceRequest; duplicate: boolean }>(area, id, async cur => {
    const r = need(cur, id)
    const list = r.acceptance ?? []
    const dup = list.find(x => x.receipt === o.receipt)
    if (dup) return { record: null, out: { record: r, request: dup, duplicate: true } }
    if (o.revision !== r.draft.revision) throw new RequestError(409, `the draft of ${id} is at revision ${r.draft.revision}, not ${o.revision}`, { code: 'draft-moved', revision: r.draft.revision })
    if (o.sha256 !== sha(r.draft.text)) throw new RequestError(409, 'the hash is not the draft\'s', { code: 'draft-differs' })
    if ((r.policy?.sha256 ?? null) !== o.policySha256) throw new RequestError(409, r.policy ? `the draft carries review policy ${r.policy.sha256.slice(0, 12)}…, not the one named` : 'the draft has no review policy now', { code: 'policy-differs', policy: r.policy ?? null })
    if (r.state === 'accepted' && r.versions.at(-1)?.sha256 === o.sha256) throw new RequestError(409, `${id} is accepted as this text already (v${r.versions.at(-1)!.version})`, { code: 'accepted-already' })
    const same = list.find(x => x.state === 'open' && x.revision === o.revision && x.sha256 === o.sha256 && x.policySha256 === o.policySha256)
    if (same) return { record: null, out: { record: r, request: same, duplicate: true } }
    const at = now()
    for (const x of list) if (x.state === 'open') { x.state = 'superseded'; x.closed = { at, by: o.by, how: `superseded by a request for revision ${o.revision}` } }
    const q: AcceptanceRequest = { id: `acc-${randomBytes(4).toString('hex')}`, revision: o.revision as number, sha256: o.sha256 as string, policySha256: o.policySha256 as string | null, why: o.why.trim().slice(0, 2000), evidence: o.evidence.slice(0, 10).map(x => String(x).slice(0, 500)), ...(o.blocks?.length ? { blocks: o.blocks.slice(0, 10) } : {}), by: o.by, at, receipt: o.receipt, state: 'open' }
    r.acceptance = [...list, q].slice(-20)
    return { record: r, out: { record: r, request: q, duplicate: false } }
  })
}
export async function withdrawAcceptance(area: string, id: string, rid: string, by: string, why: string): Promise<ManifestRecord> {
  return change(area, id, async cur => {
    const r = need(cur, id)
    const q = (r.acceptance ?? []).find(x => x.id === rid)
    if (!q) throw new RequestError(404, `manifest ${id} has no acceptance request ${rid}`)
    if (q.state !== 'open') return { record: null, out: r }
    q.state = 'withdrawn'; q.closed = { at: now(), by, how: `withdrawn: ${why}` }
    return { record: r, out: r }
  })
}
// The state an open acceptance request has against the record now (pure): still open, accepted, or superseded.
export function acceptanceNow(r: ManifestRecord, q: AcceptanceRequest): { state: 'open' } | { state: 'accepted'; version: number } | { state: 'superseded'; why: string } {
  const v = r.versions.find(x => x.sha256 === q.sha256 && Date.parse(x.at) >= Date.parse(q.at))
  if (v) return { state: 'accepted', version: v.version }
  if (r.draft.revision !== q.revision) return { state: 'superseded', why: `the draft moved to revision ${r.draft.revision} after acceptance of revision ${q.revision} was asked` }
  if ((r.policy?.sha256 ?? null) !== q.policySha256) return { state: 'superseded', why: q.policySha256 ? 'the draft\'s review policy changed after acceptance was asked' : 'a review policy was added after acceptance was asked' }
  return { state: 'open' }
}

// The migration's acceptance (big_long_task p4): an earlier acceptance committed
// with its own person, time and draft revision; the same version again is a no-op.
export async function importVersion(ctx: CatalogContext, id: string, o: { text: string; version: number; by: string; at: string; revision: number; legacy?: string; note: string }): Promise<ManifestVersion> {
  return change<ManifestVersion>(ctx.area, id, async cur => {
    const r = need(cur, id)
    const digest = sha(o.text)
    const have = r.versions.find(x => x.version === o.version)
    if (have) { if (have.sha256 !== digest) throw new RequestError(409, `manifest ${id} v${o.version} exists with other bytes`); return { record: null, out: have } }
    const v = { version: o.version, sha256: digest, bytes: Buffer.byteLength(o.text, 'utf8'), at: o.at, by: o.by, revision: o.revision, ...(o.legacy ? { legacy: o.legacy } : {}) }
    const op = `${id}-v${o.version}-import`
    const commit = await findCommitted(ctx, id, op, digest) ?? await commitVersion(ctx, r, o.text, v, op, o.by, o.note)
    const full: ManifestVersion = { ...v, catalog: { commit, path: catalogPath(id) } }
    r.versions.push(full)
    r.versions.sort((a, b) => a.version - b.version)
    r.texts[`v${o.version}`] = o.text
    return { record: r, out: full }
  })
}

// ---- review policy (situation_aware_workflow p1, docs/manifests.md *Review policy*) -------------------------

// The policy proposed with the draft (an agent's or the person's): shown on the page beside the text and accepted
// with it. Its clauses must be the draft's own words. `null` takes it off.
export async function setDraftPolicy(area: string, id: string, o: { policy: unknown; by: string }): Promise<ManifestRecord> {
  return change(area, id, async cur => {
    const r = need(cur, id)
    if (o.policy === null) { if (!r.policy) return { record: null, out: r }; delete r.policy; return { record: r, out: r } }
    let p: ReviewPolicy
    try { p = validReviewPolicy(o.policy, o.by, 'accepted') } catch (e) { throw new RequestError(400, (e as Error).message) }
    const missing = missingClauses(p, r.draft.text)
    if (missing.length) throw new RequestError(409, `the policy cites words the draft (revision ${r.draft.revision}) does not contain: ${missing.map(x => `"${x}"`).join(', ')}; quote the manifest's own clause`, { code: 'policy-clause', missing })
    const policy = { ordinaryCycle: p.ordinaryCycle, clause: p.clause, points: p.points, ...(p.note ? { note: p.note } : {}) }
    r.policy = { policy, sha256: policyDigest(policy), by: o.by, at: now(), revision: r.draft.revision }
    return { record: r, out: r }
  })
}

// The policy of an already accepted version, bound by its clause (for agreements accepted before policies existed).
// The clause must be found in the accepted bytes; a version that has one keeps it (a change is a new version).
export async function bindPolicy(ctx: CatalogContext, id: string, n: number, o: { policy: unknown; by: string }): Promise<{ record: ManifestRecord; version: ManifestVersion; duplicate: boolean }> {
  const { text } = await acceptedText(ctx, id, n)
  let p: ReviewPolicy
  try { p = validReviewPolicy(o.policy, o.by, 'bound') } catch (e) { throw new RequestError(400, (e as Error).message) }
  const missing = missingClauses(p, text)
  if (missing.length) throw new RequestError(409, `${id}@v${n} does not contain ${missing.map(x => `"${x}"`).join(', ')}: a policy is bound only by the accepted words; a changed or unclear agreement is a new version (the manifest's revision and the person's acceptance)`, { code: 'policy-clause', missing })
  return change<{ record: ManifestRecord; version: ManifestVersion; duplicate: boolean }>(ctx.area, id, async cur => {
    const r = need(cur, id)
    const v = r.versions.find(x => x.version === n)!
    if (v.reviewPolicy) {
      if (samePolicy(cyclePolicyOf(v.reviewPolicy, ''), cyclePolicyOf(p, ''))) return { record: null, out: { record: r, version: v, duplicate: true } }
      throw new RequestError(409, `${id}@v${n} already has a review policy (${v.reviewPolicy.ordinaryCycle}, ${v.reviewPolicy.basis} by ${v.reviewPolicy.by}); a different one is a new version`, { code: 'policy-bound', reviewPolicy: v.reviewPolicy })
    }
    v.reviewPolicy = p
    return { record: r, out: { record: r, version: v, duplicate: false } }
  })
}

// The cycle context a run is given (signaller's claim): the policy of the pinned version, compared with what the
// claim froze. A claim that froze another policy than the version's is refused: nothing is guessed.
export async function cycleFor(area: string, given: { task: unknown; n: unknown; claim: unknown; policy?: unknown; by: string }, ref: ManifestRef): Promise<RunCycle> {
  const name = refName(ref)
  const r = await readManifest(area, ref.manifest)
  const v = r?.versions.find(x => x.version === ref.version)
  if (!v) throw new RequestError(409, `the cycle's manifest ${name} is not an accepted version here`, { code: 'cycle-manifest' })
  const policy = cyclePolicyOf(v.reviewPolicy, name)
  if (given.policy !== undefined && given.policy !== null) {
    let frozen: CyclePolicy
    try { frozen = validCycle({ task: given.task, n: given.n, claim: given.claim, manifest: name, policy: given.policy }).policy } catch (e) { throw new RequestError(400, (e as Error).message) }
    if (!samePolicy(frozen, policy)) throw new RequestError(409, `the claim froze review policy ${frozen.ordinaryCycle} for ${name}, but the version's is ${policy.ordinaryCycle}; the claim is made again on the version's policy`, { code: 'cycle-policy', version: policy, frozen })
  }
  try { return validCycle({ task: given.task, n: given.n, claim: given.claim, manifest: name, policy, by: given.by, at: new Date().toISOString() }) } catch (e) { throw new RequestError(400, (e as Error).message) }
}

// ---- reading an accepted version ---------------------------------------------------

// An accepted version's bytes: the catalog commit's file, checked against the recorded hash.
export async function acceptedText(ctx: CatalogContext, id: string, version: number): Promise<{ version: ManifestVersion; text: string; record: ManifestRecord }> {
  const r = need(await readManifest(ctx.area, id), id)
  const v = r.versions.find(x => x.version === version)
  if (!v) throw new RequestError(404, `manifest ${id} has no accepted v${version}`, { code: 'no-version' })
  const bytes = await (await catalog()).catalogBytesAt(ctx, v.catalog.commit, v.catalog.path)
  if (!bytes) throw new RequestError(410, `${id}@v${version}: catalog commit ${v.catalog.commit.slice(0, 12)} has no ${v.catalog.path}`, { code: 'manifest-missing' })
  if (createHash('sha256').update(bytes).digest('hex') !== v.sha256) throw new RequestError(409, `${id}@v${version}: the catalog's bytes are not the accepted ones (hash differs)`, { code: 'manifest-integrity' })
  return { version: v, text: bytes.toString('utf8'), record: r }
}

// A name from before p4: `<conversation>@v<N>` → the manifest version it became.
export async function aliasOf(area: string, conversation: string, version?: number): Promise<{ manifest: string; version?: number } | { conversation: string; manifests: string[] } | null> {
  const a = (await readAliases(area)).conversations[conversation]
  if (!a) return null
  if (version !== undefined) {
    const to = a.versions[String(version)]
    if (!to) return null
    const m = /^(.+)@v(\d+)$/.exec(to)!
    return { manifest: m[1]!, version: Number(m[2]) }
  }
  return a.manifests.length === 1 ? { manifest: a.manifests[0]! } : { conversation, manifests: a.manifests }
}

// `<id>@v<N>` or `<id>` (its latest accepted version). A name from before p4 resolves through its alias.
export async function resolveManifest(ctx: CatalogContext, spec: string): Promise<{ ref: ManifestRef; text: string }> {
  const m = /^([a-z0-9][a-z0-9-]{0,47})(?:@v?(\d+))?$/.exec(spec.trim())
  if (!m) throw new RequestError(400, `${spec}: name a manifest as <id>@v<N> (or <id> for its latest accepted version; agdev core manifest list)`)
  let id = m[1]!
  let n = m[2] ? Number(m[2]) : undefined
  if (!await readManifest(ctx.area, id)) {
    const al = await aliasOf(ctx.area, id, n)
    if (!al) throw new RequestError(404, `there is no manifest ${id}`, { code: 'no-manifest' })
    if (!('manifest' in al)) throw new RequestError(409, `${id} is a conversation with ${al.manifests.length} manifests (${al.manifests.join(', ')}): name one`, { code: 'ambiguous', manifests: al.manifests })
    id = al.manifest; n = al.version ?? n
  }
  if (n === undefined) {
    const r = need(await readManifest(ctx.area, id), id)
    if (!r.versions.length) throw new RequestError(409, `manifest ${id} has not been accepted yet`, { code: 'not-accepted' })
    n = r.versions.at(-1)!.version
  }
  const { version, text } = await acceptedText(ctx, id, n)
  return { ref: refOf(id, version), text }
}

export const refOf = (id: string, v: ManifestVersion, via?: string): ManifestRef => ({ manifest: id, version: v.version, sha256: v.sha256, bytes: v.bytes, accepted: { at: v.at, by: v.by }, catalog: v.catalog, file: MANIFEST_FILE, purpose: MANIFEST_PURPOSE, ...(via ? { via } : {}) })

// The same reference carried by a delegation or hand-back: the same version's
// bytes read again and checked against the parent's hash. A reference from
// before p4 (it names the conversation) is carried as the version it became.
export async function carried(ctx: CatalogContext, ref: ManifestRef, via: string): Promise<{ ref: ManifestRef; text: string }> {
  let id = ref.manifest, n = ref.version
  if (!id && ref.conversation) {
    const al = await aliasOf(ctx.area, ref.conversation, ref.version)
    if (!al || !('manifest' in al) || al.version === undefined) throw new RequestError(409, `the manifest ${ref.conversation}@v${ref.version} the parent was given has no successor (aliases.json)`)
    id = al.manifest; n = al.version
  }
  const { version, text } = await acceptedText(ctx, id!, n)
  if (version.sha256 !== ref.sha256) throw new RequestError(409, `the manifest ${refName(ref)} the parent was given is not the accepted one (hash differs)`)
  return { ref: { ...refOf(id!, version), via }, text }
}

// ---- views ---------------------------------------------------------------------------

export function manifestLinks(viewBase: string | null, id: string) {
  const at = (p: string) => viewBase ? new URL(p, viewBase).href : null
  return {
    page: at(`../hangout/?manifest=${encodeURIComponent(id)}`),
    version: (n: number) => at(`../hangout/?manifest=${encodeURIComponent(id)}&v=${n}`),
    api: `api/manifests/${id}`,
  }
}
export const roomListLink = (viewBase: string | null, conversation: string) => viewBase ? new URL(`../hangout/?manifests=${encodeURIComponent(conversation)}`, viewBase).href : null


// One line of a list: what the room header, the catalog and `agdev core manifest list` show.
export function manifestSummary(r: ManifestRecord, viewBase: string | null): ManifestSummary {
  const links = manifestLinks(viewBase, r.id)
  const latest = r.versions.at(-1) ?? null
  return {
    id: r.id, title: r.title, state: r.state, rooms: r.rooms.map(x => x.conversation), wish: r.wish,
    draft: { revision: r.draft.revision, at: r.draft.at, by: r.draft.by, sha256: sha(r.draft.text), accepted: latest ? latest.sha256 === sha(r.draft.text) : false },
    pendingProposals: r.proposals.filter(p => p.state === 'pending').length,
    accepted: latest ? { version: latest.version, ref: `${r.id}@v${latest.version}`, sha256: latest.sha256, at: latest.at, by: latest.by, commit: latest.catalog.commit, page: links.version(latest.version) } : null,
    page: links.page,
  }
}

// What the page and the CLI read.
export function manifestView(r: ManifestRecord, viewBase: string | null, web?: (commit: string, path: string) => string | null) {
  const links = manifestLinks(viewBase, r.id)
  return {
    ...manifestSummary(r, viewBase),
    opened: r.opened, titles: r.titles ?? [], imported: r.imported ?? null,
    draft: { ...r.draft, sha256: sha(r.draft.text), accepted: r.versions.length ? r.versions.at(-1)!.sha256 === sha(r.draft.text) : false },
    edits: r.edits.slice(-30),
    proposals: r.proposals.map(p => ({ ...p, baseText: r.texts[String(p.base)] ?? null })),
    versions: r.versions.map(v => ({ ...v, api: `${links.api}/versions/${v.version}`, raw: viewBase ? new URL(`${links.api}/versions/${v.version}`, viewBase).href : null, page: links.version(v.version), ref: `${r.id}@v${v.version}`, web: web ? web(v.catalog.commit, v.catalog.path) : null })),
    pending: r.pending ?? null,
    closed: r.closed ?? null,
    policy: r.policy ?? null,
    // ensure_notification p2: the person was asked to accept this exact draft (open requests only, with their state now)
    acceptance: (r.acceptance ?? []).filter(q => q.state === 'open').map(q => ({ id: q.id, revision: q.revision, sha256: q.sha256, policySha256: q.policySha256, why: q.why, by: q.by, at: q.at, now: acceptanceNow(r, q).state })),
  }
}

// The lines a conversation's run is given about the manifests of its room (exec brief).
export async function sessionLines(area: string, conv: string): Promise<string[]> {
  const all = await listManifests(area, { conversation: conv }).catch(() => [])
  if (!all.length) return []
  const line = (r: ManifestRecord) => {
    const latest = r.versions.at(-1)
    const acc = latest ? `accepted ${r.id}@v${latest.version} (sha256 ${latest.sha256.slice(0, 12)}…, by ${latest.by} at ${latest.at})` : 'not accepted yet'
    return `- ${r.id} "${r.title}": ${r.state === 'accepted' ? 'accepted, drafting closed' : `drafting at revision ${r.draft.revision} (last ${r.draft.by} at ${r.draft.at})${r.proposals.some(p => p.state === 'pending') ? ', a proposal waits for the person' : ''}`}; ${acc}.`
  }
  return [
    `Manifests of this conversation (${all.length}); each is its own agreement, addressed by its id — never by "the room's manifest" or by the latest acceptance. Read one: agdev core manifest show <id>. Revise one: agdev core manifest propose <id> --base <revision you read> --file <the whole text> --note <what changed>. A new task's manifest: agdev core manifest new --title <t> --conversation ${conv} --wish <message> --file <draft>. When the person's words could be about more than one of them, ask which. The person edits and accepts on the page; acceptance starts nothing. A long task names its version: agdev core request long-task --workspace ponderer --manifest <id>@v<N>.`,
    ...all.map(line),
  ]
}

// ---- the catalog's list (the Catalog page, api/catalog) ---------------------------------

// Every manifest the catalog holds at its head (manifests/<id>/manifest.yaml), and the drafts
// of this installation not yet accepted. Braindump discovery is untouched: manifests/ is not
// below braindumps/episodes/.
export async function catalogManifests(ctx: CatalogContext, viewBase: string | null, maxAgeMs = 10_000): Promise<{ manifests: CatalogManifest[]; head: string | null; problem?: string }> {
  const { parse } = await import('yaml')
  const out = new Map<string, CatalogManifest>()
  let head: string | null = null
  let problem: string | undefined
  try {
    const t = await (await catalog()).catalogTreeRead(ctx, CATALOG_DIR, maxAgeMs)
    head = t.head
    for (const [path, text] of Object.entries(t.files)) {
      const m = new RegExp(`^${CATALOG_DIR}/([a-z0-9][a-z0-9-]{0,47})/manifest\\.yaml$`).exec(path)
      if (!m) continue
      try {
        const d = parse(text) as { title?: string; wish?: ManifestWish; rooms?: string[]; current?: number; versions?: CatalogManifest['versions'] }
        out.set(m[1]!, { id: m[1]!, title: d.title ?? m[1]!, wish: d.wish ?? null, rooms: d.rooms ?? [], current: d.current ?? null, versions: d.versions ?? [], draft: null, page: manifestLinks(viewBase, m[1]!).page })
      } catch (e) { out.set(m[1]!, { id: m[1]!, title: m[1]!, wish: null, rooms: [], current: null, versions: [], draft: null, page: null, problem: `manifest.yaml: ${(e as Error).message}` }) }
    }
  } catch (e) { problem = (e as Error).message }
  for (const r of await listManifests(ctx.area)) {
    const d = { state: r.state, revision: r.draft.revision, at: r.draft.at, by: r.draft.by, pendingProposals: r.proposals.filter(p => p.state === 'pending').length }
    const have = out.get(r.id)
    // The record names the title now (a rename after the last acceptance is the record's).
    if (have) { have.draft = d; have.title = r.title; have.rooms = r.rooms.map(x => x.conversation) }
    else out.set(r.id, { id: r.id, title: r.title, wish: r.wish, rooms: r.rooms.map(x => x.conversation), current: null, versions: [], draft: d, page: manifestLinks(viewBase, r.id).page })
  }
  return { manifests: [...out.values()].sort((a, b) => a.id.localeCompare(b.id)), head, ...(problem ? { problem } : {}) }
}
