// Shared workflows and fragments from braindumps (general_workflow p5; docs/shared-workflows.md
// *Proposals from braindumps*), beside the node templates' (server/nodeProposals.ts) and with
// its rules.
//
// The summoner's review reads a braindump against the shared workflows and fragments and says,
// per one it concerns, what the owner's words make of it:
//   revise        the passage changes the order of work, how a kind of run starts or ends, or
//                 what every project should have: the whole new file (revision + 1)
//   create        the passage names a flow or a part of one the store does not have: a new file
//   link          the passage grounds the present revision as it is
//   retire        the passage says the flow is no longer wanted
//   insufficient  it was read against the text, and the text does not say enough
// or `none` (the braindump concerns no common flow). An expectation about one step stays a node
// proposal. Each item names the revision it read and quotes a passage that must be in the
// braindump at `--base`. A reading is local to the installation
// (<area>/.local/workflow-proposals.json), never in Git: it quotes the braindump.
//
// Nothing changes in the store until the owner adopts an item on the braindump's card. Adoption
// is one putShared (one catalog commit) holding the definition and its ground together; `link`
// adds the ground and keeps the revision; `retire` is server/sharedService.ts retireShared. A
// moved braindump or a changed revision makes an item stale. Refused on a child.
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { parse as parseYaml, parseDocument } from 'yaml'
import { lineDiff } from '../shared/nodeCatalog.ts'
import { braindumpsOf, FRAGMENTS_DIR, SHARED_DIR, sharedFromData, type SharedDef } from '../shared/sharedWorkflow.ts'
import { ID_PATTERN } from '../shared/model.ts'
import { atomicWrite, readTextOrNull } from './files.ts'
import { withLock } from './lock.ts'
import { RequestError } from './workspace.ts'
import type { CatalogContext } from './catalog.ts'
import { type Kind, WORKFLOW_ACTIONS, type WorkflowAction, type WorkflowBrief, type WorkflowItem, type WorkflowReading, type WorkflowReadingView } from '../shared/views/workflowProposals.ts'
export { type ItemState, WORKFLOW_ACTIONS, type WorkflowAction, type WorkflowBrief, type WorkflowGroundView, type WorkflowItem, type WorkflowItemView, type WorkflowReading, type WorkflowReadingView } from '../shared/views/workflowProposals.ts'

export const WORKFLOW_PROPOSALS_SCHEMA = 'ag.wfe-workflow-proposals.v1'
interface Store { schema: typeof WORKFLOW_PROPOSALS_SCHEMA; readings: WorkflowReading[] }
const KEEP = 4

const file = (area: string) => join(area, '.local', 'workflow-proposals.json')
const now = () => new Date().toISOString()
const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
const sameCommit = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.length >= 7 && b.startsWith(a)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const relOf = (kind: Kind, id: string) => `${kind === 'fragment' ? FRAGMENTS_DIR : SHARED_DIR}/${id}.yaml`
export const itemKey = (r: Pick<WorkflowReading, 'id'>, n: number) => `${r.id}.${n}`

async function load(area: string): Promise<Store> {
  const t = await readTextOrNull(file(area))
  if (t === null) return { schema: WORKFLOW_PROPOSALS_SCHEMA, readings: [] }
  const s = JSON.parse(t) as Store
  if (s?.schema !== WORKFLOW_PROPOSALS_SCHEMA || !Array.isArray(s.readings)) throw new RequestError(500, `${file(area)} is not ${WORKFLOW_PROPOSALS_SCHEMA}; correct or move it`)
  return s
}
async function changeStore<T>(area: string, f: (s: Store) => Promise<T> | T): Promise<T> {
  return withLock(file(area), async () => {
    const s = await load(area)
    const r = await f(s)
    await atomicWrite(file(area), `${JSON.stringify(s, null, 1)}\n`)
    return r
  }, { what: 'the workflow proposals' })
}
const latest = (s: Store, braindump: string) => s.readings.filter(r => r.braindump === braindump).sort((a, b) => b.version - a.version)[0] ?? null

async function store(area: string) {
  const { readShared } = await import('./sharedWorkflows.ts')
  const r = await readShared({ area, maxAgeMs: 0 })
  if (r.state !== 'ok') throw new RequestError(409, `the shared workflows are unavailable: ${r.problem}`, { code: 'shared-unavailable' })
  return r
}
async function braindump(ctx: CatalogContext, id: string) {
  const b = await (await import('./catalog.ts')).braindumpAt(ctx, id, 0)
  if (!b) throw new RequestError(404, `no braindump "${id}" in the catalog`)
  return b
}
const findIn = (r: Awaited<ReturnType<typeof store>>, kind: Kind, id: string) => (kind === 'fragment' ? r.fragments : r.workflows).find(d => d.id === id && d.path !== '(built-in freework)')
const textOf = (d: SharedDef) => d.text ?? ''

// ---- views ---------------------------------------------------------------------------

function staleness(it: WorkflowItem, r: WorkflowReading, current: string | null, st: Awaited<ReturnType<typeof store>>): string | null {
  if (it.state !== 'open') return null
  if (!current) return 'the braindump is no longer in the catalog'
  if (current !== r.revision) return `the braindump changed since it was read (${r.revision.slice(0, 7)} → ${current.slice(0, 7)})`
  const d = findIn(st, it.kind, it.id)
  if (it.action === 'create') return d ? `a ${it.kind} "${it.id}" exists now` : (st.retired ?? []).some(x => x.kind === it.kind && x.id === it.id) ? `the id "${it.id}" was retired` : null
  if (!d) return `${it.kind} "${it.id}" is not in the store any more`
  if (d.revision !== it.targetRevision) return `${it.kind} "${it.id}" is at revision ${d.revision}, not ${it.targetRevision} as read`
  return null
}
const itemDiff = (it: WorkflowItem) => it.text ? (it.before ? lineDiff(it.before, it.text) : it.text.split('\n').map(line => ({ op: '+' as const, line }))) : []
export async function workflowReadingOf(ctx: CatalogContext, id: string): Promise<WorkflowReadingView> {
  const b = await (await import('./catalog.ts')).braindumpAt(ctx, id, 0)
  const st = await store(ctx.area)
  const s = await load(ctx.area)
  const r = latest(s, id)
  const current = b?.commit ?? null
  const defs = [...st.workflows, ...st.fragments].filter(d => d.path !== '(built-in freework)')
  return {
    braindump: id, revision: current, version: r?.version ?? 0, writable: st.source.kind !== 'cluster',
    reading: r ? { ...r, items: r.items.map(it => ({ ...it, stale: staleness(it, r, current, st), diff: itemDiff(it) })) } : null,
    grounds: defs.flatMap(d => braindumpsOf(d).filter(g => g.braindump === id).map(g => ({ kind: d.kind, id: d.id, revision: d.revision, passage: g.passage, ...(g.note ? { note: g.note } : {}) }))),
    store: defs.map(d => ({ kind: d.kind, id: d.id, revision: d.revision, name: d.name, scope: d.scope, intent: d.intent, grounded: braindumpsOf(d).map(g => g.braindump) })),
  }
}

export async function workflowBriefs(area: string, current: Map<string, string | null>): Promise<{ briefs: Record<string, WorkflowBrief>; problem?: string }> {
  const briefs: Record<string, WorkflowBrief> = {}
  let st: Awaited<ReturnType<typeof store>> | null = null
  try { st = await store(area) } catch (e) { return { briefs, problem: (e as Error).message } }
  let s: Store
  try { s = await load(area) } catch (e) { return { briefs, problem: (e as Error).message } }
  const defs = [...st.workflows, ...st.fragments]
  const ids = new Set([...s.readings.map(r => r.braindump), ...defs.flatMap(d => braindumpsOf(d).map(g => g.braindump))])
  for (const id of ids) {
    if (!current.has(id)) continue
    const r = latest(s, id), cur = current.get(id) ?? null
    const items = r?.items.filter(i => i.state === 'open') ?? []
    const stale = r ? items.filter(i => staleness(i, r, cur, st!)).length : 0
    briefs[id] = { open: items.length - stale, stale, grounds: defs.filter(d => braindumpsOf(d).some(g => g.braindump === id)).length, ...(r ? { reading: { by: r.by, at: r.at, ...(r.none ? { none: r.none } : {}) } } : {}) }
  }
  return { briefs }
}

// ensure_notification p2: the open items one by one (server/catalogItems.ts). Throws when a store cannot be read.
export async function openWorkflowItems(area: string, current: Map<string, string | null>): Promise<{ braindump: string; reading: string; version: number; revision: string; n: number; action: string; target: string; by: string; at: string; stale: string | null }[]> {
  const st = await store(area)
  const s = await load(area)
  const out: Awaited<ReturnType<typeof openWorkflowItems>> = []
  for (const id of new Set(s.readings.map(r => r.braindump))) {
    if (!current.has(id)) continue
    const r = latest(s, id)!
    for (const it of r.items) if (it.state === 'open') out.push({ braindump: id, reading: r.id, version: r.version, revision: r.revision, n: it.n, action: it.action, target: `${it.kind} ${it.id}`, by: r.by, at: r.at, stale: staleness(it, r, current.get(id) ?? null, st) })
  }
  return out
}

// ---- the review's reading ----------------------------------------------------------------

export interface ProposalInput { items?: unknown; none?: unknown }
export async function proposeWorkflows(ctx: CatalogContext, o: { id: string; base?: string; version?: number; input: ProposalInput; by: string; run?: string }) {
  if (!o.by.trim()) throw new RequestError(400, 'a reading needs its reader (--author)')
  if (!o.base) throw new RequestError(400, 'give --base <the braindump commit you read>')
  if (o.version === undefined || !Number.isInteger(o.version) || o.version < 0) throw new RequestError(400, 'give --version <the workflow reading version you read> (agdev core catalog workflows show <path>; 0 when it had none)')
  const { refuseClusterWrite } = await import('./sharedWorkflows.ts')
  await refuseClusterWrite('read braindumps against the shared workflows (proposals are made where the store is)', ctx.area)
  const b = await braindump(ctx, o.id)
  if (!sameCommit(o.base, b.commit)) throw new RequestError(409, `braindump "${o.id}" changed since ${o.base.slice(0, 7)} (now ${b.commit?.slice(0, 7)}); this reading is not recorded. Read it again.`, { code: 'stale' })
  const st = await store(ctx.area)
  const raw = Array.isArray(o.input.items) ? o.input.items : []
  const none = typeof o.input.none === 'string' ? o.input.none.trim().slice(0, 2000) : ''
  if (!raw.length && !none) throw new RequestError(400, 'give items, or "none" with the reason the braindump concerns no common flow')
  const text = squash(b.text)
  const seen = new Set<string>()
  const items: WorkflowItem[] = raw.map((x, k): WorkflowItem => {
    const where = `item ${k + 1}`
    if (!isObj(x)) throw new RequestError(400, `${where} is not an object`)
    const action = x.action as WorkflowAction
    if (!(WORKFLOW_ACTIONS as readonly string[]).includes(action)) throw new RequestError(400, `${where}: action is ${WORKFLOW_ACTIONS.join(', ')}`)
    const kind: Kind = x.kind === 'fragment' ? 'fragment' : x.kind === 'workflow' || x.kind === undefined ? 'workflow' : (() => { throw new RequestError(400, `${where}: kind is workflow or fragment`) })()
    const id = String(x.id ?? '')
    if (!ID_PATTERN.test(id)) throw new RequestError(400, `${where}: "${id}" is not an id`)
    if (seen.has(`${kind}:${id}`)) throw new RequestError(400, `${where}: ${kind} ${id} is named twice; one item per workflow or fragment`)
    seen.add(`${kind}:${id}`)
    const reason = typeof x.reason === 'string' ? x.reason.trim().slice(0, 2000) : ''
    if (!reason) throw new RequestError(400, `${where}: give the reason, in one or two lines`)
    const passage = typeof x.passage === 'string' ? x.passage.trim() : ''
    if (action !== 'insufficient' && !passage) throw new RequestError(400, `${where}: ${action} needs the passage: the owner's words that support it, copied from the braindump`)
    if (passage && !text.includes(squash(passage))) throw new RequestError(400, `${where}: the passage is not in braindump "${o.id}" at ${b.commit?.slice(0, 7)}: copy it exactly`)
    const d = findIn(st, kind, id)
    const read = typeof x.revision === 'number' ? x.revision : undefined
    const parse = (t: string, revision: number) => {
      let y: unknown
      try { y = parseYaml(t) } catch (e) { throw new RequestError(400, `${where}: the file is not YAML: ${(e as Error).message}`) }
      const r = sharedFromData(y, kind, relOf(kind, id))
      if (r.issues.length) throw new RequestError(400, `${where}: ${r.issues.map(i => `${i.path}: ${i.message}`).join('; ')}`)
      if (r.def.revision !== revision) throw new RequestError(400, `${where}: the file says revision ${r.def.revision}; ${action === 'create' ? 'a new one is revision 1' : `a revision of r${revision - 1} is revision ${revision}`}`)
      return r.def
    }
    if (action === 'create') {
      if (d) throw new RequestError(400, `${where}: ${kind} "${id}" exists; propose a revision of it`)
      if ((st.retired ?? []).some(r => r.kind === kind && r.id === id)) throw new RequestError(400, `${where}: the id "${id}" was retired and is not reused; choose another`)
      if (typeof x.text !== 'string' || !x.text.trim()) throw new RequestError(400, `${where}: create needs text: the whole new file (ag.shared-workflow.v1, revision 1)`)
      parse(x.text, 1)
      return { n: k + 1, action, kind, id, targetRevision: null, text: x.text.endsWith('\n') ? x.text : `${x.text}\n`, passage, reason, state: 'open' }
    }
    if (!d) throw new RequestError(400, `${where}: there is no ${kind} "${id}" (${(kind === 'fragment' ? st.fragments : st.workflows).filter(z => z.path !== '(built-in freework)').map(z => z.id).join(', ')})`)
    if (read === undefined) throw new RequestError(400, `${where}: give "revision": the revision of ${id} you read (r${d.revision})`)
    if (read !== d.revision) throw new RequestError(409, `${where}: ${kind} "${id}" is at revision ${d.revision}, not ${read}; read it again`, { code: 'stale' })
    if (action === 'revise') {
      if (typeof x.text !== 'string' || !x.text.trim()) throw new RequestError(400, `${where}: revise needs text: the whole new file at revision ${d.revision + 1}`)
      const next = parse(x.text, d.revision + 1)
      const strip = (z: SharedDef) => JSON.stringify({ ...z, origin: [], text: undefined, revision: 0 })
      if (strip(next) === strip(d)) throw new RequestError(400, `${where}: the file says what revision ${d.revision} says; to ground it as it is, use link`)
      return { n: k + 1, action, kind, id, targetRevision: d.revision, before: textOf(d), text: x.text.endsWith('\n') ? x.text : `${x.text}\n`, passage, reason, state: 'open' }
    }
    return { n: k + 1, action, kind, id, targetRevision: d.revision, before: textOf(d), passage: passage || undefined, reason, state: action === 'insufficient' ? 'recorded' : 'open' }
  })
  return changeStore(ctx.area, s => {
    const prev = latest(s, o.id)
    if ((prev?.version ?? 0) !== o.version) throw new RequestError(409, `the workflow reading of "${o.id}" changed since version ${o.version} (now ${prev?.version}, by ${prev?.by}); this reading is not recorded. Read it again (agdev core catalog workflows show ${o.id}).`, { code: 'stale' })
    if (prev) for (const it of prev.items) if (it.state === 'open') { it.state = 'superseded'; it.decided = { by: o.by, at: now(), note: 'a later reading replaced it' } }
    const r: WorkflowReading = { id: `wr-${now().slice(0, 10).replace(/-/g, '')}-${randomBytes(4).toString('hex')}`, braindump: o.id, version: (prev?.version ?? 0) + 1, revision: b.commit ?? b.head, by: o.by.trim(), ...(o.run ? { run: o.run } : {}), at: now(), ...(none ? { none } : {}), items }
    s.readings.push(r)
    const mine = s.readings.filter(x => x.braindump === o.id).sort((a, z) => z.version - a.version)
    const drop = new Set(mine.slice(KEEP))
    s.readings = s.readings.filter(x => !drop.has(x))
    const count = (a: WorkflowAction) => items.filter(i => i.action === a).length
    return { ok: true, message: `Workflow reading ${r.id} of ${o.id} (v${r.version}): ${items.length ? WORKFLOW_ACTIONS.filter(count).map(a => `${count(a)} ${a}`).join(', ') : `none (${none})`}. Nothing changes until the owner adopts an item on the braindump's card.`, reading: { id: r.id, version: r.version, items: items.map(i => ({ n: i.n, action: i.action, kind: i.kind, id: i.id, state: i.state })) } }
  })
}

// ---- the owner's decisions ----------------------------------------------------------------

// The file with this braindump's passage as a braindump origin (once), as YAML kept in its form.
function withGround(text: string, g: { braindump: string; passage: string; note: string }): string {
  const doc = parseDocument(text)
  const origin = (doc.get('origin') as { toJSON?: () => unknown } | undefined)?.toJSON?.() as { kind?: string; braindump?: string; passage?: string; note?: string }[] | undefined
  if (origin?.some(x => x.kind === 'braindump' && x.braindump === g.braindump && squash(x.passage ?? '') === squash(g.passage) && (x.note ?? '').includes(g.note.split(' (')[0]))) return doc.toString({ lineWidth: 0 })
  const entry = { kind: 'braindump', ...g }
  const node = doc.createNode(entry)
  if (doc.has('origin')) (doc.get('origin', true) as { items: unknown[] }).items.push(node)
  else {
    // after revision (or scope): where the store's files keep it
    const map = doc.contents as unknown as { items: { key: { value?: unknown } }[] }
    const at = Math.max(map.items.findIndex(p => p.key?.value === 'scope'), map.items.findIndex(p => p.key?.value === 'revision'))
    const pair = doc.createPair('origin', [entry])
    map.items.splice(at + 1, 0, pair as never)
  }
  return doc.toString({ lineWidth: 0 })
}

export async function decideWorkflow(ctx: CatalogContext, o: { id: string; n: number; op: 'adopt' | 'decline' | 'record'; by: string; reading?: string; commit?: string; revision?: number }) {
  const by = o.by.trim()
  if (!by) throw new RequestError(400, 'a decision needs your name (author)')
  const sw = await import('./sharedWorkflows.ts')
  if (o.op !== 'decline') await sw.refuseClusterWrite('adopt a proposal into the shared workflows', ctx.area)
  return changeStore(ctx.area, async s => {
    const r = o.reading ? s.readings.find(x => x.id === o.reading && x.braindump === o.id) : latest(s, o.id)
    if (!r) throw new RequestError(404, `braindump "${o.id}" has no workflow reading${o.reading ? ` ${o.reading}` : ''}`)
    const it = r.items.find(x => x.n === o.n)
    if (!it) throw new RequestError(404, `reading ${r.id} has no item ${o.n}`)
    const key = itemKey(r, it.n)
    const what = `${it.action} ${it.kind} ${it.id}`
    if (it.state === 'adopted') return { ok: true, already: true, message: `Item ${o.n} (${what}) was already adopted by ${it.decided?.by}${it.decided?.commit ? ` (${it.decided.commit.slice(0, 7)})` : ''}; nothing changed.`, item: it }
    if (it.state !== 'open') throw new RequestError(409, `item ${o.n} is ${it.state}${it.decided ? ` (${it.decided.by}${it.decided.note ? `: ${it.decided.note}` : ''})` : ''}; only an open item can be ${o.op === 'decline' ? 'declined' : 'adopted'}`)
    if (o.op === 'decline') { it.state = 'declined'; it.decided = { by, at: now() }; return { ok: true, message: `Declined item ${o.n} (${what}); the store is as it was.`, item: it } }
    // The editor saved an adaptation of it (Adapt…): recorded as adopted with that commit.
    if (o.op === 'record') { it.state = 'adopted'; it.decided = { by, at: now(), ...(o.commit ? { commit: o.commit } : {}), ...(o.revision ? { revision: o.revision } : {}), note: 'adapted in the shared editor' }; return { ok: true, message: `Recorded item ${o.n} (${what}) as adopted, adapted in the editor.`, item: it } }
    const b = await braindump(ctx, o.id).catch(() => null)
    const st = await store(ctx.area)
    const note = `${it.reason} (proposal ${key}, proposed by ${r.by}, adopted by ${by})`
    // An adoption that was committed but not recorded here (interrupted): it is the one that happened.
    const done = [...st.workflows, ...st.fragments].find(d => d.kind === it.kind && d.id === it.id && braindumpsOf(d).some(g => (g.note ?? '').includes(`proposal ${key}`)))
    if (done) { it.state = 'adopted'; it.decided = { by, at: now(), revision: done.revision, note: 'found already in the store' }; return { ok: true, already: true, message: `Item ${o.n} was already in the store (${it.kind} ${it.id} r${done.revision}); recorded as adopted.`, item: it } }
    const why = staleness(it, r, b?.commit ?? null, st)
    if (why) throw new RequestError(409, `item ${o.n} is stale: ${why}. Nothing is adopted; the next review reads it again.`, { code: 'stale' })
    const ground = { braindump: o.id, passage: it.passage ?? '', note }
    const message = `Adopt from braindump ${o.id}: ${it.action} ${it.kind === 'fragment' ? 'fragment' : 'shared workflow'} ${it.id} (${key}, proposed by ${r.by})`
    let res: { revision: number; commit?: string }
    if (it.action === 'retire') {
      const sv = await import('./sharedService.ts')
      const x = await sv.retireShared({ registryFile: ctx.registryFile, area: ctx.area, ...(ctx.gitea ? { gitea: ctx.gitea } : {}) }, it.kind, it.id, { by, why: `braindump ${o.id}: ${it.passage} (${key})` }) as { revision?: number; commit?: string }
      res = { revision: x.revision ?? it.targetRevision ?? 0, ...(x.commit ? { commit: x.commit } : {}) }
    } else {
      const cur = findIn(st, it.kind, it.id)
      const base = it.action === 'link' ? textOf(cur!) : it.text!
      const p = await sw.putShared({ area: ctx.area, kind: it.kind, text: withGround(base, ground), by, message, ...(it.action === 'link' ? { originOnly: true } : {}) })
      res = { revision: p.revision, ...(p.commit ? { commit: p.commit } : {}) }
    }
    it.state = 'adopted'; it.decided = { by, at: now(), revision: res.revision, ...(res.commit ? { commit: res.commit } : {}) }
    const words = it.action === 'create' ? `created ${it.kind} ${it.id} (revision 1)` : it.action === 'revise' ? `${it.kind} ${it.id} is now revision ${res.revision}` : it.action === 'link' ? `revision ${res.revision} of ${it.id} is grounded on this braindump` : `${it.kind} ${it.id} is retired`
    return { ok: true, message: `Adopted item ${o.n}: ${words}${res.commit ? ` (${res.commit.slice(0, 7)})` : ''}.`, item: it, commit: res.commit }
  })
}

// The draft for the shared editor (Adapt…): the proposal's file with its ground filled in.
export async function draftOf(ctx: CatalogContext, o: { id: string; n: number; reading?: string }) {
  const s = await load(ctx.area)
  const r = o.reading ? s.readings.find(x => x.id === o.reading && x.braindump === o.id) : latest(s, o.id)
  const it = r?.items.find(x => x.n === o.n)
  if (!r || !it || !it.text) throw new RequestError(404, `no revise or create item ${o.n} of braindump "${o.id}"`)
  return { kind: it.kind, id: it.id, base: it.targetRevision ?? 0, text: withGround(it.text, { braindump: o.id, passage: it.passage ?? '', note: `${it.reason} (proposal ${itemKey(r, it.n)}, proposed by ${r.by})` }), reading: r.id, n: it.n }
}

// ---- the catalog's change paths (server/catalog.ts) ------------------------------------------
export async function workflowsWithdrawn(area: string, id: string, by: string, why: string): Promise<void> {
  try {
    if (!(await load(area)).readings.some(r => r.braindump === id && r.items.some(i => i.state === 'open'))) return
    await changeStore(area, s => { for (const r of s.readings) if (r.braindump === id) for (const it of r.items) if (it.state === 'open') { it.state = 'withdrawn'; it.decided = { by, at: now(), note: why } } })
  } catch (e) { console.error(`workflow proposals: the ${why} of ${id} was not followed: ${(e as Error).message}`) }
}
export async function workflowsRenamed(area: string, from: string, to: string): Promise<void> {
  try {
    if ((await load(area)).readings.some(r => r.braindump === from)) await changeStore(area, s => { for (const r of s.readings) if (r.braindump === from) r.braindump = to })
  } catch (e) { console.error(`workflow proposals: the rename of ${from} was not followed: ${(e as Error).message}`) }
}
