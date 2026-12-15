// Operating guidance (use_braindump_more p1–p2, docs/context.md#operating-guidance):
// a braindump of the owner's catalog that says how a particular decision is
// to be made, delivered to the agents that make it. The owner writes the
// braindump once. The summoner's review reads it and says whether it is such
// guidance and for whom (`agdev core catalog guidance assess`); the owner sees that on
// the braindump's card and corrects it there. The mapping is local to the
// installation, <area>/guidance.json, never in Git: it names private paths and
// quotes. Nothing else of the catalog becomes an instruction this way: grounds
// stay `because`, standing preferences stay preferences/, and facts about
// machines stay in the environment information.
//
//   { "schema": "ag.wfe-guidance.v2",
//     "records": [ { "id": "g1", "braindump": "<path>", "version": 3, "state": "bound",
//                    "revision": "<the braindump's commit it was decided at>",
//                    "passage": "<the owner's words that say it>",
//                    "recipients": [ { "project": "warden", "workflow": "coordinate",
//                                      "purpose": ["execution"], "occasion": "…" } ],
//                    "by": "summoner-agent", "run": "summoner/review/run-031", "at": "…",
//                    "history": [ … ] } ] }
//
// One record per braindump. state: bound (delivered to its recipients), none
// (read: not operating guidance), asked (guidance whose recipients the reader
// could not name; nothing is delivered until the owner answers), withdrawn (the braindump
// was archived or removed, or the owner said it is not guidance). `version`
// counts every change of the record: an assessment names the version and the
// braindump commit it read, and is refused when either moved, so a late
// result never restores a withdrawn assignment or overwrites the owner's
// correction. A v1 file (bindings[], written by hand in p1) is read as
// records in state bound.
//
// The source key is `<scope>/guidance/<record id>`: run records keep keys and
// hashes (attempt.begin settings.context, sessions), so the key names the
// record, never the entry. The entry's path, title and text are only in the
// local snapshot. The text names the braindump's revision and the record's
// version, so its hash tells deliveries apart.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { ContextPurpose, ContextSource } from '../shared/context.ts'
import type { AccessContext } from './access.ts'
import { atomicWrite } from './files.ts'
import { withLock } from './lock.ts'
import { RequestError } from './workspace.ts'
import { type GuidanceBrief, type GuidanceRecipient, type GuidanceRecord, type GuidanceState } from '../shared/views/guidance.ts'
export { type GuidanceBrief, type GuidanceEvent, type GuidanceRecipient, type GuidanceRecord, type GuidanceState } from '../shared/views/guidance.ts'

export const GUIDANCE_SCHEMA = 'ag.wfe-guidance.v2'
const GUIDANCE_V1 = 'ag.wfe-guidance.v1'
export const GUIDANCE_FILE = 'guidance.json'
const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export interface GuidanceSetting { schema: typeof GUIDANCE_SCHEMA; records: GuidanceRecord[] }

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const now = () => new Date().toISOString()
const file = (area: string) => join(area, GUIDANCE_FILE)
export const recipientName = (r: GuidanceRecipient) => `${r.project}${r.workflow ? `/${r.workflow}` : ''}${r.purpose && r.purpose.length === 1 ? ` (${r.purpose[0]})` : ''}`
const HISTORY = 30

function checkRecipients(list: unknown, where: string): GuidanceRecipient[] {
  if (!Array.isArray(list)) throw new Error(`${where}: recipients is a list`)
  return list.map((r, k) => {
    const x = r as Partial<GuidanceRecipient>
    if (!x || typeof x.project !== 'string' || !NAME.test(x.project) || (x.workflow !== undefined && (typeof x.workflow !== 'string' || !NAME.test(x.workflow))) || typeof x.occasion !== 'string' || !x.occasion.trim()
      || (x.purpose !== undefined && (!Array.isArray(x.purpose) || !x.purpose.length || x.purpose.some(p => p !== 'execution' && p !== 'authoring'))))
      throw new Error(`${where}: recipient ${k + 1} needs a project, optionally a workflow, an occasion, and a purpose of execution and/or authoring`)
    return { project: x.project, ...(x.workflow ? { workflow: x.workflow } : {}), ...(x.purpose ? { purpose: [...new Set(x.purpose)] as ContextPurpose[] } : {}), occasion: x.occasion.trim().slice(0, 1000) }
  })
}

// The mapping, or null when this area has none. A file that is not a valid
// mapping is a problem the caller reports (each bundle then says so).
export async function loadGuidance(area: string): Promise<{ setting: GuidanceSetting | null; problem?: string }> {
  let text: string
  try { text = await readFile(file(area), 'utf8') } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { setting: null } : { setting: null, problem: `${GUIDANCE_FILE} cannot be read: ${(e as Error).message}` } }
  let doc: Record<string, unknown>
  try { doc = JSON.parse(text) } catch (e) { return { setting: null, problem: `${GUIDANCE_FILE} is not JSON: ${(e as Error).message}` } }
  try {
    let records: GuidanceRecord[]
    if (doc?.schema === GUIDANCE_V1 && Array.isArray(doc.bindings)) {
      records = (doc.bindings as Record<string, unknown>[]).map(b => {
        if (typeof b?.id !== 'string' || typeof b.braindump !== 'string') throw new Error('a v1 binding needs id and braindump')
        const at = typeof b.at === 'string' ? b.at : '2026-11-19T00:00:00.000Z'
        return { id: b.id, braindump: b.braindump, version: 1, state: 'bound' as const, revision: null, recipients: checkRecipients(b.recipients, `binding ${b.id}`), by: 'written by hand (v1)', at, ...(typeof b.note === 'string' ? { note: b.note } : {}), history: [{ version: 1, at, by: 'written by hand (v1)', state: 'bound' as const, revision: null }] }
      })
    } else if (doc?.schema === GUIDANCE_SCHEMA && Array.isArray(doc.records)) {
      records = (doc.records as GuidanceRecord[]).map(r => {
        if (typeof r?.id !== 'string' || typeof r.braindump !== 'string' || typeof r.version !== 'number' || !['bound', 'none', 'asked', 'withdrawn'].includes(r.state)) throw new Error(`record ${JSON.stringify(r?.id)} needs id, braindump, version and a state`)
        return { ...r, recipients: checkRecipients(r.recipients ?? [], `record ${r.id}`), ...(r.proposed ? { proposed: checkRecipients(r.proposed, `record ${r.id} proposed`) } : {}), history: Array.isArray(r.history) ? r.history : [] }
      })
    } else return { setting: null, problem: `${GUIDANCE_FILE} is not ${GUIDANCE_SCHEMA} (schema and records[])` }
    const ids = new Set<string>(), paths = new Set<string>()
    for (const r of records) {
      if (!ID.test(r.id) || ids.has(r.id)) throw new Error(`record id ${JSON.stringify(r.id)} is repeated or not ${ID}`)
      if (paths.has(r.braindump)) throw new Error(`two records name the braindump ${r.braindump}`)
      ids.add(r.id); paths.add(r.braindump)
      if (r.state === 'bound' && !r.recipients.length) throw new Error(`record ${r.id} is bound and has no recipients`)
    }
    return { setting: { schema: GUIDANCE_SCHEMA, records } }
  } catch (e) { return { setting: null, problem: `${GUIDANCE_FILE}: ${(e as Error).message}` } }
}

// Every change of the mapping: under its lock, from what is on disk, written whole.
async function changeGuidance<T>(area: string, f: (s: GuidanceSetting) => T | Promise<T>): Promise<T> {
  return withLock(file(area), async () => {
    const { setting, problem } = await loadGuidance(area)
    if (problem) throw new RequestError(409, `${problem}: correct it before changing the guidance`)
    const s = setting ?? { schema: GUIDANCE_SCHEMA, records: [] }
    const r = await f(s)
    await atomicWrite(file(area), `${JSON.stringify(s, null, 2)}\n`)
    return r
  }, { what: 'the guidance mapping' })
}
const nextId = (s: GuidanceSetting) => { for (let n = 1; ; n++) if (!s.records.some(r => r.id === `g${n}`)) return `g${n}` }
function step(r: GuidanceRecord, o: { state: GuidanceState; by: string; revision: string | null; run?: string; note?: string }) {
  r.version += 1; r.state = o.state; r.by = o.by; r.at = now(); r.revision = o.revision
  if (o.run) r.run = o.run; else delete r.run
  r.history = [...r.history, { version: r.version, at: r.at, by: o.by, state: o.state, revision: o.revision, ...(o.run ? { run: o.run } : {}), ...(r.recipients.length && (o.state === 'bound' || o.state === 'asked') ? { recipients: r.recipients.map(recipientName) } : {}), ...(o.note ? { note: o.note.slice(0, 500) } : {}) }].slice(-HISTORY)
}

// ---- delivery -------------------------------------------------------------------------

// The recipient of a record that this bundle is for: the workflow's own
// recipient before a project-wide one; none when the purpose does not apply.
function recipientFor(r: GuidanceRecord, project: string, workflow: string | null, purpose: ContextPurpose): GuidanceRecipient | null {
  const fits = (x: GuidanceRecipient) => x.project === project && (x.purpose ?? ['execution', 'authoring']).includes(purpose)
  return r.recipients.find(x => fits(x) && !!x.workflow && x.workflow === workflow) ?? r.recipients.find(x => fits(x) && !x.workflow) ?? null
}

// The guidance sources of one bundle, project scope first, then workflow.
// bound (bind_braindump_to_projects p1): the braindumps the plan binds to this project. The
// owner's binding is the one delivery of such a braindump here, so a record of it gives this
// project and its workflows nothing (its bound source names the record).
export async function guidanceSources(ctx: AccessContext, i: { purpose: ContextPurpose; project: string; workflow: string | null; bound?: ReadonlySet<string> }): Promise<ContextSource[]> {
  const { setting, problem } = await loadGuidance(ctx.area)
  if (problem) return [{ key: 'project/guidance', scope: 'project', category: 'default', kind: 'guidance', applies: [i.purpose], title: 'operating guidance', origin: { file: GUIDANCE_FILE }, provenance: ['guidance mapping'], delivery: 'absent', note: problem }]
  if (!setting) return []
  const mine = setting.records.filter(r => r.state === 'bound' && !i.bound?.has(r.braindump)).map(r => ({ b: r, r: recipientFor(r, i.project, i.workflow, i.purpose) })).filter((x): x is { b: GuidanceRecord; r: GuidanceRecipient } => !!x.r)
  if (!mine.length) return []
  let snap: import('./catalog.ts').CatalogSnapshot | null = null, unread = ''
  const cctx = { area: ctx.area, registryFile: ctx.registryFile, gitea: ctx.gitea as unknown as import('./gitea.ts').Gitea, giteaProblem: ctx.giteaProblem }
  try {
    const m = await import('./catalog.ts')
    if (!await m.loadCatalogSetting(ctx.area)) unread = 'this installation has no catalog'
    else snap = await m.catalogSnapshot(cctx, { maxAgeMs: 300_000, withText: true })
  } catch (e) { unread = `the catalog could not be read: ${(e as Error).message}` }
  const out: ContextSource[] = []
  for (const { b, r } of mine) {
    const scope = r.workflow ? 'workflow' as const : 'project' as const
    const base = { key: `${scope}/guidance/${b.id}`, scope, category: 'default' as const, kind: 'guidance' as const, applies: (r.purpose ?? ['execution', 'authoring']) as ContextPurpose[], title: `${b.id}, from the owner's catalog`, provenance: ['the catalog', `guidance ${b.id} v${b.version} (${b.by})`] }
    if (!snap) { out.push({ ...base, origin: {}, delivery: 'absent', note: `${unread}; guidance ${b.id} is not given` }); continue }
    const repo = `${snap.setting.repository.owner}/${snap.setting.repository.name}`
    const path = `braindumps/episodes/${b.braindump}/braindump.md`
    const e = snap.braindumps.find(x => x.id === b.braindump)
    if (!e) {
      // Archive, removal and rename change the record in the same operation; this is a catalog changed by other means.
      let where = 'it is not in the catalog (removed or renamed)'
      try { const a = await (await import('./catalog.ts')).archivedAt(cctx, b.braindump); if (a.length) where = `it was archived (${a.join(', ')})` } catch { /* the plain reason stands */ }
      out.push({ ...base, origin: { project: repo, file: path, commit: snap.head }, delivery: 'absent', note: `guidance ${b.id}: ${where} at catalog ${snap.head.slice(0, 12)}; nothing is given in its place` })
      continue
    }
    const rev = e.updated?.commit ?? snap.head
    const assigned = b.revision
      ? b.revision === rev ? `assigned by ${b.by} on ${b.at.slice(0, 10)} from this revision (guidance ${b.id}, version ${b.version})`
        : `assigned by ${b.by} on ${b.at.slice(0, 10)} from an earlier revision (${b.revision.slice(0, 12)}); the entry changed since and the catalog's review is to read it again (guidance ${b.id}, version ${b.version})`
      : `assigned by hand before revisions were recorded (guidance ${b.id}, version ${b.version})`
    const text = [
      `The owner's operating guidance, from their catalog (${e.path} at ${rev.slice(0, 12)}${e.updated ? `, written by ${e.updated.author} on ${e.updated.at.slice(0, 10)}` : ''}). This installation gives it to ${r.workflow ? `${r.project}/${r.workflow}` : `every workflow of ${r.project}`} for one occasion: ${r.occasion.trim()}${/[.!?。]$/.test(r.occasion.trim()) ? '' : '.'} The recipients were ${assigned}.`,
      '',
      `It says how the owner wants that decision made; follow it when you make it. The request and the project's guides decide what is done. Which machines are available now, and what they have, is environment information (the system blocks, \`agdev core coordinate view\`), not this text.${e.tags.includes('private') ? ' The entry is private: do not quote it, its title or its path into files, reports or messages that may be published; say what you decided and why in your own words.' : ''}`,
      '',
      (e.text ?? '').trim(),
    ].join('\n')
    out.push({ ...base, origin: { project: repo, file: e.path, commit: rev }, delivery: 'body', text, sha256: sha256(text) })
  }
  return out.sort((a, c) => (a.scope === c.scope ? 0 : a.scope === 'project' ? -1 : 1))
}

// ---- the catalog's side: reading, assessing, correcting ----------------------------------

type CatalogContext = import('./catalog.ts').CatalogContext
async function fresh(ctx: CatalogContext, id: string) {
  const m = await import('./catalog.ts')
  const snap = await m.catalogSnapshot(ctx, { maxAgeMs: 0, withText: true })
  const b = snap.braindumps.find(x => x.id === id)
  if (!b) throw new RequestError(404, `no braindump "${id}" in the catalog`)
  return { snap, b }
}
const sameCommit = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.length >= 7 && b.startsWith(a)
const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

// The cards' brief: one per braindump with a record (withdrawn ones are history only).
export async function guidanceBriefs(area: string, current: Map<string, string | null>): Promise<{ briefs: Record<string, GuidanceBrief>; problem?: string }> {
  const { setting, problem } = await loadGuidance(area)
  const briefs: Record<string, GuidanceBrief> = {}
  for (const r of setting?.records ?? []) {
    if (r.state === 'withdrawn' || !current.has(r.braindump)) continue
    briefs[r.braindump] = { id: r.id, state: r.state, version: r.version, recipients: r.recipients.map(recipientName), by: r.by, at: r.at, stale: !!r.revision && r.revision !== current.get(r.braindump),
      ...(r.question ? { question: r.question, proposed: (r.proposed ?? []).map(recipientName), answered: !!r.answer && r.answer.version === r.version } : {}) }
  }
  return { briefs, ...(problem ? { problem } : {}) }
}

// One braindump's record, with the braindump's present revision; every record.
export type GuidanceRecordView = GuidanceRecord & { current: string | null; inCatalog: boolean; stale: boolean }
async function views(ctx: CatalogContext, maxAgeMs?: number) {
  const { setting, problem } = await loadGuidance(ctx.area)
  const snap = await (await import('./catalog.ts')).catalogSnapshot(ctx, { maxAgeMs })
  const present = (p: string) => snap.braindumps.find(x => x.id === p)
  const view = (r: GuidanceRecord): GuidanceRecordView => { const b = present(r.braindump); return { ...r, current: b ? b.updated?.commit ?? null : null, inCatalog: !!b, stale: !!b && !!r.revision && r.revision !== (b.updated?.commit ?? null) } }
  return { records: (setting?.records ?? []).map(view), present, snap, ...(problem ? { problem } : {}) }
}
export async function guidanceOf(ctx: CatalogContext, id: string) {
  const v = await views(ctx, 0)
  const b = v.present(id)
  if (!b) throw new RequestError(404, `no braindump "${id}" in the catalog`)
  const r = v.records.find(x => x.braindump === id) ?? null
  // bind_braindump_to_projects p2: where the owner bound it; those projects are given it already.
  const bindings = (await import('./catalog.ts')).bindingsIn(v.snap, id)
  return { braindump: id, revision: b.updated?.commit ?? null, version: r?.version ?? 0, record: r, bindings, ...(v.problem ? { problem: v.problem } : {}) }
}
export async function guidanceList(ctx: CatalogContext) {
  const v = await views(ctx)
  return { records: v.records, ...(v.problem ? { problem: v.problem } : {}) }
}

async function checkRecipientsHere(ctx: CatalogContext, list: GuidanceRecipient[]): Promise<void> {
  const { loadRegistry } = await import('./registry.ts')
  const { Workspace } = await import('./workspace.ts')
  const reg = await loadRegistry(ctx.registryFile)
  const bad: string[] = []
  for (const r of list) {
    const w = reg.workspaces.find(x => x.project === r.project || x.id === r.project)
    if (!w) { bad.push(`${r.project} is not a project of this installation`); continue }
    if (r.workflow) {
      const files = await new Workspace(w).workflowFiles().catch(() => [] as string[])
      if (!files.includes(`${r.workflow}.yaml`)) bad.push(`${r.project} has no workflow ${r.workflow}`)
    }
  }
  if (bad.length) throw new RequestError(400, `recipients: ${bad.join('; ')}`)
}

// recipients: the clear ones, delivered at once; question + proposed: what the reader is unsure of, asked of the owner.
export interface Assessment { kind?: unknown; passage?: unknown; recipients?: unknown; question?: unknown; proposed?: unknown; reason?: unknown }

// The review's reading of one braindump (the summoner, `agdev core catalog guidance assess`).
// base: the braindump's commit the reader read; version: the record's version it read (0: none).
export async function assessGuidance(ctx: CatalogContext, o: { id: string; base?: string; version?: number; assessment: Assessment; by: string; run?: string }) {
  if (!o.by.trim()) throw new RequestError(400, 'an assessment needs its reader (--author)')
  if (!o.base) throw new RequestError(400, 'give --base <the braindump commit you read>')
  if (o.version === undefined || !Number.isInteger(o.version) || o.version < 0) throw new RequestError(400, 'give --version <the guidance version you read> (agdev core catalog guidance show <path>; 0 when it had no record)')
  const a = o.assessment
  if (a.kind !== 'guidance' && a.kind !== 'none') throw new RequestError(400, 'kind is "guidance" or "none"')
  const { b, snap } = await fresh(ctx, o.id)
  const rev = b.updated?.commit ?? null
  if (!sameCommit(o.base, rev)) throw new RequestError(409, `braindump "${o.id}" changed since ${o.base.slice(0, 7)} (now ${rev?.slice(0, 7)}); this reading is not applied. Read it again.`, { code: 'stale' })
  let reason = typeof a.reason === 'string' ? a.reason.trim().slice(0, 2000) : ''
  let passage = '', recipients: GuidanceRecipient[] = [], proposed: GuidanceRecipient[] = [], question = ''
  // bind_braindump_to_projects p2: a project the owner's binding already gives this braindump to
  // is no recipient and is not asked about (one delivery; the binding is the owner's own
  // assignment). What is dropped is named in the result.
  const dropped: string[] = []
  let byBinding = false
  if (a.kind === 'guidance') {
    passage = typeof a.passage === 'string' ? a.passage.trim() : ''
    if (!passage) throw new RequestError(400, 'guidance needs the passage: the owner\'s words that say how the decision is made, copied from the braindump')
    if (!squash(b.text ?? '').includes(squash(passage))) throw new RequestError(400, `the passage is not in braindump "${o.id}" at ${rev?.slice(0, 7)}: copy it exactly`)
    try { recipients = checkRecipients(a.recipients ?? [], 'the assessment'); proposed = checkRecipients(a.proposed ?? [], 'the proposed recipients') } catch (e) { throw new RequestError(400, (e as Error).message) }
    question = typeof a.question === 'string' ? a.question.trim().slice(0, 2000) : ''
    if (!recipients.length && !question) throw new RequestError(400, 'guidance needs its recipients, or a question for the owner about them')
    if (proposed.length && !question) throw new RequestError(400, 'proposed recipients come with the question that asks about them; clear ones are recipients')
    await checkRecipientsHere(ctx, [...recipients, ...proposed])
    const given = new Set((await import('./catalog.ts')).bindingsIn(snap, o.id).given)
    const keep = (l: GuidanceRecipient[]) => l.filter(x => { if (!given.has(x.project)) return true; dropped.push(recipientName(x)); return false })
    const hadProposed = proposed.length > 0
    recipients = keep(recipients); proposed = keep(proposed)
    if (hadProposed && !proposed.length) question = ''
    if (dropped.length && !recipients.length && !question) { byBinding = true; reason = "given by the owner's binding" }
  }
  const droppedWords = dropped.length ? ` Not taken: ${[...new Set(dropped)].join(', ')} — the owner's binding already gives ${dropped.length === 1 ? 'that project' : 'those projects'} this braindump (agdev core catalog braindump show ${o.id}).` : ''
  return changeGuidance(ctx.area, s => {
    let r = s.records.find(x => x.braindump === o.id)
    const had = r?.version ?? 0
    if (had !== o.version) throw new RequestError(409, `the guidance of "${o.id}" changed since version ${o.version} (now ${had}, ${r?.state} by ${r?.by}); this reading is not applied. Read it again (agdev core catalog guidance show ${o.id}).`, { code: 'stale' })
    // A reading of "none" is recorded too, so that the follow-up knows it was done.
    if (!r) { r = { id: nextId(s), braindump: o.id, version: 0, state: 'none', revision: rev, recipients: [], by: o.by, at: now(), history: [] }; s.records.push(r) }
    delete r.answer; delete r.question; delete r.proposed
    if (a.kind === 'none' || byBinding) { r.recipients = []; delete r.passage; if (reason) r.reason = reason; else delete r.reason; step(r, { state: 'none', by: o.by, revision: rev, run: o.run, note: reason }) }
    else {
      r.passage = passage; r.recipients = recipients; if (reason) r.reason = reason; else delete r.reason
      if (question) { r.question = question; if (proposed.length) r.proposed = proposed }
      step(r, { state: recipients.length ? 'bound' : 'asked', by: o.by, revision: rev, run: o.run, note: question ? `asked: ${question}` : reason })
    }
    const words = r.state === 'bound' ? `operating guidance for ${r.recipients.map(recipientName).join(', ')}${r.question ? `; asked the owner: ${r.question}` : ''}` : r.state === 'asked' ? `operating guidance whose recipients are asked of the owner (nothing is delivered until answered): ${r.question}` : 'not operating guidance; nothing is delivered'
    return { ok: true, message: `Guidance of ${o.id} (${r.id}) v${r.version}: ${byBinding ? "nothing is delivered as operating guidance: every recipient named is given it by the owner's binding" : words}.${droppedWords}`, record: r, dropped: [...new Set(dropped)] }
  })
}

// The owner's operations on the card: apply the proposed recipients, set them
// by hand, say that it is not guidance, or answer the reader's question.
export async function ownerGuidance(ctx: CatalogContext, o: { id: string; op: 'apply' | 'set' | 'withdraw' | 'answer'; version?: number; recipients?: unknown; answer?: string; note?: string; by: string }) {
  if (!o.by.trim()) throw new RequestError(400, 'a change of the guidance needs your name (author)')
  const { b } = await fresh(ctx, o.id)
  const rev = b.updated?.commit ?? null
  let recipients: GuidanceRecipient[] = []
  if (o.op === 'set') {
    try { recipients = checkRecipients(o.recipients ?? [], 'the recipients') } catch (e) { throw new RequestError(400, (e as Error).message) }
    if (!recipients.length) throw new RequestError(400, 'give at least one recipient, or say that it is not guidance')
    await checkRecipientsHere(ctx, recipients)
  }
  if (o.op === 'answer' && !o.answer?.trim()) throw new RequestError(400, 'write the answer')
  const r = await changeGuidance(ctx.area, s => {
    let r = s.records.find(x => x.braindump === o.id)
    if (o.version !== undefined && (r?.version ?? 0) !== o.version) throw new RequestError(409, `the guidance of "${o.id}" changed since you read it (version ${o.version}, now ${r?.version ?? 0} by ${r?.by}); read it again`, { code: 'stale' })
    if (!r && o.op !== 'set') throw new RequestError(404, `braindump "${o.id}" has no guidance record`)
    if (!r) { r = { id: nextId(s), braindump: o.id, version: 0, state: 'none', revision: rev, recipients: [], by: o.by, at: now(), history: [] }; s.records.push(r) }
    if (o.op === 'answer') {
      if (!r.question) throw new RequestError(409, `the guidance of "${o.id}" asks nothing`)
      r.answer = { text: o.answer!.trim().slice(0, 4000), by: o.by, at: now(), version: r.version }
      r.history = [...r.history, { version: r.version, at: r.answer.at, by: o.by, state: r.state, revision: r.revision, note: 'answered the question' }].slice(-HISTORY)
      return r
    }
    if (o.op === 'apply') {
      if (!r.question || !r.proposed?.length) throw new RequestError(409, `nothing proposed to apply for "${o.id}"`)
      const add = r.proposed.filter(p => !r!.recipients.some(x => recipientName(x) === recipientName(p)))
      r.recipients = [...r.recipients, ...add]
      delete r.question; delete r.answer; delete r.proposed
      step(r, { state: 'bound', by: o.by, revision: rev, note: `applied the proposed recipients: ${add.map(recipientName).join(', ') || 'none new'}` })
      return r
    }
    if (o.op === 'set') { r.recipients = recipients; delete r.question; delete r.answer; delete r.proposed; step(r, { state: 'bound', by: o.by, revision: rev, note: 'set the recipients' }); return r }
    r.recipients = []; delete r.question; delete r.answer; delete r.proposed
    step(r, { state: 'none', by: o.by, revision: rev, note: o.note?.trim() ? `the owner: not operating guidance here; ${o.note.trim()}` : 'the owner: not operating guidance' })
    return r
  })
  if (o.op === 'answer') {
    // The answer is read by the review: the follow-up asks for it as after a change.
    await (await import('./catalogFollowUp.ts')).noteFollowUp(ctx.area, { review: o.id, by: o.by })
    return { ok: true, message: `Answer kept for ${o.id}; the summoner reads it at its next review (asked by the follow-up).`, record: r }
  }
  return { ok: true, message: `Guidance of ${o.id} (${r.id}) v${r.version}: ${r.state === 'bound' ? `given to ${r.recipients.map(recipientName).join(', ')}` : 'not operating guidance; nothing is delivered'}.`, record: r }
}

// The catalog's change paths (server/catalog.ts): a rename keeps the record
// under the new path; an archive or a removal withdraws it.
export async function guidanceRenamed(area: string, from: string, to: string, by: string): Promise<void> {
  try {
    if (!(await loadGuidance(area)).setting?.records.some(r => r.braindump === from)) return
    await changeGuidance(area, s => {
      const r = s.records.find(x => x.braindump === from)
      if (!r) return
      s.records = s.records.filter(x => x.braindump !== to || x === r)
      r.braindump = to
      r.history = [...r.history, { version: r.version, at: now(), by, state: r.state, revision: r.revision, note: `renamed from ${from}` }].slice(-HISTORY)
    })
  } catch (e) { console.error(`guidance: the rename of ${from} was not followed: ${(e as Error).message}`) }
}
export async function guidanceWithdrawn(area: string, id: string, by: string, why: string): Promise<void> {
  try {
    if (!(await loadGuidance(area)).setting?.records.some(r => r.braindump === id && r.state !== 'withdrawn')) return
    await changeGuidance(area, s => {
      const r = s.records.find(x => x.braindump === id)
      if (!r || r.state === 'withdrawn') return
      delete r.question; delete r.answer; delete r.proposed
      step(r, { state: 'withdrawn', by, revision: r.revision, note: why })
    })
  } catch (e) { console.error(`guidance: the ${why} of ${id} was not followed: ${(e as Error).message}`) }
}

// Whether the guidance was read at the braindump's present revision (the follow-up's "done").
export async function guidanceRead(area: string, id: string, revision: string | null): Promise<boolean> {
  const r = (await loadGuidance(area)).setting?.records.find(x => x.braindump === id)
  if (!r || !revision || r.revision !== revision) return false
  return !(r.question && r.answer && r.answer.version === r.version)
}
