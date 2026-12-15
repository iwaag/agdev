// Round-trip YAML: parse into a Document, check the supported subset, and
// apply an edited model back onto the same Document so that comments, key
// order, styles and unrelated fields survive. There is no text patching.
import { collapseFragments } from '../shared/sharedWorkflow.ts'
import {
  Document, isMap, isPair, isScalar, isSeq, parseAllDocuments, visit,
  type Node as YamlNode, type ToStringOptions,
} from 'yaml'
import {
  acceptsRequests, POSITION_KEYS, projectFromData, workflowFromData, type Project, type ShapeIssue, type Workflow,
} from '../shared/model.ts'
import { attachmentNameProblem, METADATA_SCHEMA, normalizeAttachmentName, normalizeTags, sameAttachment,mycatalogFromData, projectsFromData, summonplanFromData, type CatalogDoc, type ProjectsDoc, type Summonplan } from '../shared/catalog.ts'

export const STRINGIFY: ToStringOptions = { lineWidth: 0, minContentWidth: 0, flowCollectionPadding: false }

export type ReadProblem =
  | { kind: 'malformed'; message: string; line?: number; col?: number }
  | { kind: 'unsupported'; message: string; line?: number; col?: number }
  | { kind: 'shape'; message: string; issues: ShapeIssue[] }

export type Parsed<T> = { ok: true; doc: Document; model: T } | { ok: false; problem: ReadProblem; doc?: Document }

function position(text: string, offset: number | undefined): { line?: number; col?: number } {
  if (offset === undefined) return {}
  const before = text.slice(0, offset).split('\n')
  return { line: before.length, col: before[before.length - 1].length + 1 }
}

// The supported subset: one YAML 1.2 document whose mappings have plain text
// keys; scalars, block or flow mappings and sequences, and comments. Anchors,
// aliases, explicit tags, merge keys and multiple documents are rejected.
export function parseSubset(text: string): { ok: true; doc: Document } | { ok: false; problem: ReadProblem } {
  const docs = parseAllDocuments(text, { prettyErrors: false, uniqueKeys: true })
  if (!Array.isArray(docs)) return { ok: false, problem: { kind: 'malformed', message: 'not a YAML document stream' } }
  if (docs.length === 0) return { ok: false, problem: { kind: 'malformed', message: 'the file is empty' } }
  const first = docs[0]
  for (const d of docs) {
    if (d.errors.length) {
      const e = d.errors[0]
      return { ok: false, problem: { kind: 'malformed', message: e.message.split('\n')[0], ...position(text, e.pos?.[0]) } }
    }
  }
  if (docs.length > 1) return { ok: false, problem: { kind: 'unsupported', message: 'multiple YAML documents in one file', ...position(text, docs[1].range?.[0]) } }
  let problem: ReadProblem | null = null
  const reject = (message: string, node?: { range?: [number, number, number] | null }) => {
    problem ??= { kind: 'unsupported', message, ...position(text, node?.range?.[0]) }
    return visit.BREAK
  }
  visit(first, {
    Alias(_, node) { return reject('aliases (*name) are not supported', node) },
    Node(_, node) {
      const n = node as YamlNode & { anchor?: string; tag?: string }
      if (n.anchor) return reject(`anchors (&${n.anchor}) are not supported`, n)
      if (n.tag) return reject(`explicit tags (${n.tag}) are not supported`, n)
      return undefined
    },
    Pair(_, pair) {
      const key = pair.key
      if (!isScalar(key) || typeof key.value !== 'string') return reject('mapping keys must be plain text', isScalar(key) ? key : undefined)
      if (key.value === '<<') return reject('merge keys (<<) are not supported', key)
      return undefined
    },
  })
  if (problem) return { ok: false, problem }
  return { ok: true, doc: first }
}

export function parseWorkflow(text: string): Parsed<Workflow> {
  const r = parseSubset(text)
  if (!r.ok) return r
  const { workflow, issues } = workflowFromData(r.doc.toJS())
  if (issues.length) return { ok: false, doc: r.doc, problem: { kind: 'shape', message: issues.map(i => `${i.path}: ${i.message}`).join('; '), issues } }
  return { ok: true, doc: r.doc, model: workflow }
}

export function parseProject(text: string): Parsed<Project> {
  const r = parseSubset(text)
  if (!r.ok) return r
  const { project, issues } = projectFromData(r.doc.toJS())
  if (issues.length) return { ok: false, doc: r.doc, problem: { kind: 'shape', message: issues.map(i => `${i.path}: ${i.message}`).join('; '), issues } }
  return { ok: true, doc: r.doc, model: project }
}

// The catalog's documents (user_catalog p1, docs/mycatalog.md): read only;
// they are written whole by people and agents, never round-tripped here.
function parseWith<T>(text: string, read: (raw: unknown) => { issues: ShapeIssue[] } & Record<string, unknown>, key: string): Parsed<T> {
  const r = parseSubset(text)
  if (!r.ok) return r
  const out = read(r.doc.toJS())
  if (out.issues.length) return { ok: false, doc: r.doc, problem: { kind: 'shape', message: out.issues.map(i => `${i.path}: ${i.message}`).join('; '), issues: out.issues } }
  return { ok: true, doc: r.doc, model: out[key] as T }
}
export const parseMycatalog = (text: string) => parseWith<CatalogDoc>(text, mycatalogFromData, 'catalog')
export const parseSummonplan = (text: string) => parseWith<Summonplan>(text, summonplanFromData, 'plan')
export const parseProjects = (text: string) => parseWith<ProjectsDoc>(text, projectsFromData, 'projects')

// Removes the named braindumps from every `because` of a summonplan
// (`entries`) or of projects.yaml (`projects`), on the document itself, so
// that comments, order and every other field stay as written (user_catalog
// p6: archiving). A list left without a ground is `because: []`. Returns the
// new text and what changed; null when the text cannot be read.
export interface BecauseChange { entry: string; before: string[]; after: string[] }
// bind_braindump_to_projects p1: a binding (`bound` item of a plan entry) removed with its
// braindump, or rewritten to its new path (`to`).
export interface BoundChange { entry: string; braindump: string; note: string; to?: string }
const scalarText = (x: unknown) => isScalar(x) ? String(x.value ?? '') : ''
// The `bound` items of one entry that name a braindump `hit` selects: removed (to: null) or renamed.
// p2: the plan's own `bound` (every project) is the document's top mapping, reported as entry `*`.
export const PLAN_WIDE = '*'
function changeBound(item: unknown, hit: (path: string) => string | null | undefined, out: BoundChange[], planWide = false): void {
  if (!isMap(item)) return
  const bound = item.get('bound', true)
  if (!isSeq(bound)) return
  const entry = planWide ? PLAN_WIDE : String(item.get('project') ?? '')
  bound.items = bound.items.filter(x => {
    if (!isMap(x)) return true
    const path = scalarText(x.get('braindump', true)), to = hit(path)
    if (to === undefined) return true
    out.push({ entry, braindump: path, note: scalarText(x.get('note', true)), ...(to === null ? {} : { to }) })
    if (to === null) return false
    x.set('braindump', to)
    return true
  })
  if (!bound.items.length) item.delete('bound')
}
export function dropBecause(text: string, listKey: 'entries' | 'projects', gone: ReadonlySet<string>): { text: string; changed: BecauseChange[]; bound: BoundChange[] } | null {
  const r = parseSubset(text)
  if (!r.ok) return null
  const seq = r.doc.get(listKey, true)
  const changed: BecauseChange[] = [], bound: BoundChange[] = []
  if (listKey === 'entries') changeBound(r.doc.contents, p => gone.has(p) ? null : undefined, bound, true)
  if (isSeq(seq)) for (const item of seq.items) {
    if (!isMap(item)) continue
    changeBound(item, p => gone.has(p) ? null : undefined, bound)
    const because = item.get('because', true)
    if (!isSeq(because)) continue
    const value = (x: unknown) => isScalar(x) ? String(x.value) : null
    const before = because.items.map(x => value(x) ?? '')
    if (!before.some(b => gone.has(b))) continue
    because.items = because.items.filter(x => { const v = value(x); return v === null || !gone.has(v) })
    because.flow = true
    changed.push({ entry: String(item.get('project') ?? ''), before, after: because.items.map(x => value(x) ?? '') })
  }
  return { text: changed.length || bound.length ? r.doc.toString(STRINGIFY) : text, changed, bound }
}

// user_catalog p6 ex2: a renamed braindump. Every `because` item naming `from`
// names `to` instead, in place; the rest of the document is kept as it is.
// A `bound` item naming it follows the same way, with its note.
export function renameBecause(text: string, listKey: 'entries' | 'projects', from: string, to: string): { text: string; changed: BecauseChange[]; bound: BoundChange[] } | null {
  const r = parseSubset(text)
  if (!r.ok) return null
  const seq = r.doc.get(listKey, true)
  const changed: BecauseChange[] = [], bound: BoundChange[] = []
  if (listKey === 'entries') changeBound(r.doc.contents, p => p === from ? to : undefined, bound, true)
  if (isSeq(seq)) for (const item of seq.items) {
    if (!isMap(item)) continue
    changeBound(item, p => p === from ? to : undefined, bound)
    const because = item.get('because', true)
    if (!isSeq(because)) continue
    const value = (x: unknown) => isScalar(x) ? String(x.value) : null
    const before = because.items.map(x => value(x) ?? '')
    if (!before.includes(from)) continue
    for (const x of because.items) if (isScalar(x) && String(x.value) === from) x.value = to
    changed.push({ entry: String(item.get('project') ?? ''), before, after: because.items.map(x => value(x) ?? '') })
  }
  return { text: changed.length || bound.length ? r.doc.toString(STRINGIFY) : text, changed, bound }
}

// bind_braindump_to_projects p1: the owner's binding of one braindump to one project of a
// plan, on the document itself. bind adds `{braindump, note}` to the entry's `bound` (placed
// after `because`), or replaces the note of the item that names the braindump; unbind takes
// the item out (a list left empty is removed). `was`: the note before (null: not bound).
// Returns null when the text cannot be read or the plan has no entry for the project.
// p2: project null is the plan-wide binding (every project of the plan): the same edit on the
// plan's top-level `bound`, placed before `entries`.
function boundHolder(doc: Document, project: string | null) {
  if (project === null) return isMap(doc.contents) ? doc.contents : null
  const seq = doc.get('entries', true)
  const item = isSeq(seq) ? seq.items.find(x => isMap(x) && String(x.get('project') ?? '') === project) : undefined
  return isMap(item) ? item : null
}
export function bindInPlan(text: string, project: string | null, braindump: string, note: string): { text: string; was: string | null; changed: boolean } | null {
  const r = parseSubset(text)
  if (!r.ok) return null
  const item = boundHolder(r.doc, project)
  if (!item) return null
  let bound = item.get('bound', true)
  if (!isSeq(bound)) {
    bound = r.doc.createNode([]) as never
    const key = (k: string) => item.items.findIndex(p => isScalar(p.key) && p.key.value === k)
    const at = project === null ? key('entries') : key('because') >= 0 ? key('because') + 1 : -1
    if (item.has('bound')) item.set('bound', bound)
    else item.items.splice(at >= 0 ? at : item.items.length, 0, r.doc.createPair('bound', bound) as never)
  }
  if (!isSeq(bound)) return null
  bound.flow = false
  const had = bound.items.find(x => isMap(x) && scalarText(x.get('braindump', true)) === braindump)
  if (isMap(had)) {
    const was = scalarText(had.get('note', true))
    if (was === note && had.has('note')) return { text, was, changed: false }
    had.set('note', noteNode(r.doc, note))
    return { text: r.doc.toString(STRINGIFY), was, changed: true }
  }
  const node = r.doc.createNode({ braindump }) as never as { set: (k: string, v: unknown) => void; flow?: boolean }
  node.set('note', noteNode(r.doc, note))
  node.flow = false
  bound.items.push(node as never)
  return { text: r.doc.toString(STRINGIFY), was: null, changed: true }
}
// A note is the owner's sentence: quoted on one line, a literal block when it has several.
function noteNode(doc: Document, note: string): YamlNode {
  const n = doc.createNode(note) as YamlNode
  if (isScalar(n)) n.type = note.includes('\n') ? 'BLOCK_LITERAL' : 'QUOTE_DOUBLE'
  return n
}
export function unbindInPlan(text: string, project: string | null, braindump: string): { text: string; was: string | null; changed: boolean } | null {
  const r = parseSubset(text)
  if (!r.ok) return null
  const item = boundHolder(r.doc, project)
  if (!item) return null
  const out: BoundChange[] = []
  changeBound(item, p => p === braindump ? null : undefined, out, project === null)
  return out.length ? { text: r.doc.toString(STRINGIFY), was: out[0].note, changed: true } : { text, was: null, changed: false }
}

// user_catalog p7: links agreed by the owner. For each project named, the
// braindump paths in `add` are appended to its `because` (once) and those in
// `drop` are taken out, on the document itself; a project that is not listed
// is left alone and not reported.
export function changeBecause(text: string, listKey: 'entries' | 'projects', add: ReadonlyMap<string, readonly string[]>, drop: ReadonlyMap<string, readonly string[]>, grounds?: string): { text: string; changed: BecauseChange[] } | null {
  const r = parseSubset(text)
  if (!r.ok) return null
  const seq = r.doc.get(listKey, true)
  const changed: BecauseChange[] = []
  if (isSeq(seq)) for (const item of seq.items) {
    if (!isMap(item)) continue
    const project = String(item.get('project') ?? '')
    const plus = add.get(project) ?? [], minus = new Set(drop.get(project) ?? [])
    if (!plus.length && !minus.size) continue
    let because = item.get('because', true)
    const value = (x: unknown) => isScalar(x) ? String(x.value) : null
    const before = isSeq(because) ? because.items.map(x => value(x) ?? '') : []
    const after = [...before.filter(b => !minus.has(b)), ...plus.filter(p => !before.includes(p))]
    if (JSON.stringify(after) === JSON.stringify(before)) continue
    if (!isSeq(because)) { because = r.doc.createNode([]) as never; item.set('because', because) }
    if (isSeq(because)) {
      because.items = because.items.filter(x => { const v = value(x); return v === null || !minus.has(v) })
      for (const p of plus) if (!before.includes(p)) because.items.push(r.doc.createNode(p) as never)
      because.flow = true
    }
    changed.push({ entry: project, before, after })
  }
  // The plan now follows the braindumps as they are at this commit.
  if (changed.length && grounds && r.doc.has('grounds')) r.doc.set('grounds', grounds)
  return { text: changed.length ? r.doc.toString(STRINGIFY) : text, changed }
}

// cluster_building p1: one entry appended to a summonplan's entries (a project made
// here); the rest of the document is kept. An empty text starts a new plan named
// `o.name`. `cluster` and `grounds`, when given, are set (a cluster: ground).
export function appendEntry(text: string, entry: Record<string, unknown>, o: { name: string; cluster?: string; grounds?: string }): string {
  const base = text.trim() ? text : `schema: ag.summonplan.v1\nname: ${o.name}\nintent: ""\ngrounds: ""\nentries: []\n`
  const r = parseSubset(base)
  if (!r.ok) throw new Error(`the plan cannot be read: ${r.problem.message}`)
  if (o.cluster) {
    if (r.doc.has('cluster')) r.doc.set('cluster', o.cluster)
    else { const m = r.doc.contents; if (isMap(m)) { const at = m.items.findIndex(p => isScalar(p.key) && p.key.value === 'grounds'); const pair = r.doc.createPair('cluster', o.cluster); if (at >= 0) m.items.splice(at, 0, pair as never); else m.items.push(pair as never) } }
  }
  if (o.grounds) r.doc.set('grounds', o.grounds)
  let seq = r.doc.get('entries', true)
  if (!isSeq(seq)) { seq = r.doc.createNode([]) as never; r.doc.set('entries', seq) }
  const node = r.doc.createNode(entry) as never as { get: (k: string, keep: true) => unknown }
  for (const k of ['because', 'roles']) { const v = node.get(k, true) as { flow?: boolean } | undefined; if (v && typeof v === 'object') v.flow = true }
  if (isSeq(seq)) { seq.flow = false; seq.items.push(node as never) }
  return r.doc.toString(STRINGIFY)
}

// ---- applying a model onto a document ------------------------------------

// A shape tells the sync which keys the model owns. "record" owns only the
// listed fields (others are preserved); "dict" owns every key (entries);
// "list" is a sequence compared item by item; "scalar" is a leaf.
type Shape =
  | { kind: 'scalar'; absent?: string; declare?: boolean }
  | { kind: 'list'; item: Shape; block?: boolean }
  | { kind: 'record'; fields: Record<string, Shape>; flow?: boolean }
  | { kind: 'dict'; value: Shape }

const scalar: Shape = { kind: 'scalar' }
const record = (fields: Record<string, Shape>, flow = false): Shape => ({ kind: 'record', fields, flow })
const dict = (value: Shape): Shape => ({ kind: 'dict', value })
const list = (item: Shape, block = false): Shape => ({ kind: 'list', item, block })

const approval = record({ digest: scalar, approver: scalar, at: scalar })
export const WORKFLOW_SHAPE = record({
  schema: scalar, id: scalar, name: scalar, intent: scalar,
  serves: record({ when: scalar, not: scalar, needs: scalar }),
  documentation: record({ policy: scalar, plan: scalar, reports: scalar, final: scalar }),
  execution: record({ agent: scalar, profile: scalar, guides: list(scalar), session: scalar, node: scalar, lane: scalar, method: scalar, keep: scalar, copy: scalar }),
  intake: record({ zulip: { kind: 'scalar', absent: 'requests' }, requests: scalar }),
  record: record({ repository: scalar }),
  repositories: dict(record({ path: scalar, access: scalar, integrate: scalar }, true)),
  nodes: dict(record({ type: scalar, name: scalar, confirms: scalar, activity: scalar, appearance: record({ icon: scalar, color: scalar }, true), description: scalar, guide: scalar, repositories: list(scalar), workflow: scalar, project: scalar, instance: scalar, accepts: scalar, template: record({ id: scalar, revision: scalar, expectation: scalar }), example: scalar, expectations: list(record({ key: scalar, strength: scalar, note: scalar })), specializes: record({ examples: list(scalar), revision: scalar }, true), fragment: scalar, knowledge: list(record({ category: scalar, note: scalar, findings: list(record({ id: scalar, repository: scalar, commit: scalar, path: scalar, sha256: scalar, title: scalar, summary: scalar, status: scalar })) })) })),
  edges: list(record({ from: scalar, to: scalar }, true)),
  groups: dict(record({ name: scalar, kind: scalar, cardinality: scalar, description: scalar, members: list(scalar, true), appearance: record({ color: scalar }, true) })),
  approvals: record({ intent: approval, definition: approval }),
  layout: record({ nodes: dict(record({ x: scalar, y: scalar }, true)) }),
  shared: record({ id: scalar, revision: scalar, catalog: scalar, source: record({ kind: scalar, repository: scalar, branch: scalar, commit: scalar }, true) }),
})
// A new file declares whether it takes requests (intake.requests), so the
// opt-out is in sight. (The older intake.zulip key is read, never written new.)
const NEW_WORKFLOW_SHAPE: Shape = { ...WORKFLOW_SHAPE, fields: { ...(WORKFLOW_SHAPE as Extract<Shape, { kind: 'record' }>).fields, intake: record({ zulip: { kind: 'scalar', absent: 'requests' }, requests: { kind: 'scalar', declare: true } }) } } as Shape
// Goals are sentences: a new goals list is written one item per line.
export const PROJECT_SHAPE = record({ schema: scalar, id: scalar, name: scalar, devdocs: scalar, intent: scalar, goals: list(scalar, true), guides: list(scalar, true), execution: record({ node: scalar, lane: scalar }, true) })

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

function nodeJs(node: unknown): unknown {
  if (node && typeof node === 'object' && 'toJSON' in node && typeof (node as { toJSON: unknown }).toJSON === 'function') {
    return (node as { toJSON: () => unknown }).toJSON()
  }
  return isScalar(node) ? node.value : node
}

function isAbsent(value: unknown) {
  return value === undefined
}

// The model reads an absent key as empty. So an empty value for a key the
// file does not have is not written: untouched entries keep their text.
// A scalar whose absent key reads as another value (intake.zulip reads as
// requests, fix2) is empty at that value, and its '' is a value of its own;
// a declared one is written even at that value (a new file shows it).
function isEmpty(value: unknown, shape?: Shape): boolean {
  if (shape?.kind === 'scalar' && shape.declare) return value === undefined
  if (shape?.kind === 'scalar' && shape.absent !== undefined) return value === undefined || value === shape.absent
  if (value === undefined || value === '') return true
  if (Array.isArray(value)) return value.length === 0
  if (value && typeof value === 'object') return Object.entries(value).every(([k, v]) => isEmpty(v, shape?.kind === 'record' ? shape.fields[k] : shape?.kind === 'dict' ? shape.value : undefined))
  return false
}

// Creates a node for a new value, styled the way the shape says: multiline
// text as a literal block, small records (bindings, edges, points) in flow.
function makeNode(doc: Document, value: unknown, shape: Shape, flow = false): YamlNode {
  const node = doc.createNode(value) as YamlNode
  styleNode(node, shape, flow)
  return node
}

function styleNode(node: unknown, shape: Shape, flow: boolean) {
  if (isScalar(node)) {
    if (typeof node.value === 'string' && node.value.includes('\n')) node.type = 'BLOCK_LITERAL'
    return
  }
  if (isSeq(node)) {
    if (flow || (shape.kind === 'list' && shape.item.kind === 'scalar' && !shape.block)) node.flow = true
    if (shape.kind === 'list') for (const item of node.items) styleNode(item, shape.item, false)
    return
  }
  if (isMap(node)) {
    if (flow || (shape.kind === 'record' && shape.flow)) node.flow = true
    for (const pair of node.items) {
      const k = isScalar(pair.key) ? String(pair.key.value) : ''
      const sub = shape.kind === 'dict' ? shape.value : shape.kind === 'record' ? shape.fields[k] : undefined
      if (sub) styleNode(pair.value, sub, false)
    }
  }
}

function setScalar(doc: Document, parent: YamlNode, key: string | number, value: unknown) {
  const existing = isMap(parent) ? parent.get(key, true) : isSeq(parent) ? parent.get(key as number, true) : undefined
  if (isScalar(existing) && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) {
    if (existing.value === value) return
    existing.value = value
    if (typeof value === 'string' && value.includes('\n') && existing.type !== 'BLOCK_LITERAL' && existing.type !== 'BLOCK_FOLDED') existing.type = 'BLOCK_LITERAL'
    if (typeof value === 'string' && !value.includes('\n') && (existing.type === 'BLOCK_LITERAL' || existing.type === 'BLOCK_FOLDED')) existing.type = undefined
    if (typeof value !== 'string' || (existing.type === 'PLAIN' && value === '')) existing.type = undefined
    return
  }
  const node = makeNode(doc, value, scalar)
  if (isMap(parent)) parent.set(key, node)
  else if (isSeq(parent)) parent.set(key as number, node)
}

function syncChild(doc: Document, parent: YamlNode, key: string | number, value: unknown, shape: Shape) {
  const get = () => (isMap(parent) ? parent.get(key, true) : isSeq(parent) ? parent.get(key as number, true) : undefined) as YamlNode | undefined
  if (isAbsent(value)) {
    if (isMap(parent) && parent.has(key)) parent.delete(key)
    return
  }
  const current = get()
  if (current === undefined && isEmpty(value, shape) && !(isMap(parent) && parent.has(key))) return
  if (shape.kind === 'scalar') { setScalar(doc, parent, key, value); return }
  if (shape.kind === 'list') {
    const items = value as unknown[]
    if (isSeq(current)) { syncList(doc, current, items, shape.item); return }
    const node = makeNode(doc, prune(items, shape), shape)
    if (isMap(parent)) parent.set(key, node); else if (isSeq(parent)) parent.set(key as number, node)
    return
  }
  if (isMap(current)) { syncMap(doc, current, value as Record<string, unknown>, shape); return }
  const node = makeNode(doc, prune(value, shape), shape)
  if (isMap(parent)) parent.set(key, node); else if (isSeq(parent)) parent.set(key as number, node)
}

// Drops undefined fields so that createNode does not emit nulls for them.
function prune(value: unknown, shape: Shape): unknown {
  if (shape.kind === 'scalar' || value === null || typeof value !== 'object') return value
  if (shape.kind === 'list') return (value as unknown[]).map(v => prune(v, shape.item))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue
    const sub = shape.kind === 'dict' ? shape.value : shape.fields[k]
    out[k] = sub ? prune(v, sub) : v
  }
  return out
}

function syncList(doc: Document, seq: YamlNode, items: unknown[], item: Shape) {
  if (!isSeq(seq)) return
  if (same(nodeJs(seq), items)) return
  const flowItems = seq.items.length > 0 && seq.items.every(i => (isMap(i) || isSeq(i)) && i.flow)
  items.forEach((value, i) => {
    const existing = seq.items[i]
    if (existing !== undefined && same(nodeJs(existing), value)) return
    if (existing !== undefined && item.kind === 'record' && isMap(existing)) { syncMap(doc, existing, value as Record<string, unknown>, item); return }
    if (existing !== undefined && item.kind === 'scalar') { setScalar(doc, seq, i, value); return }
    const node = makeNode(doc, prune(value, item), item, flowItems)
    if (i < seq.items.length) seq.items[i] = node; else seq.items.push(node)
  })
  seq.items.splice(items.length)
}

function syncMap(doc: Document, map: YamlNode, value: Record<string, unknown>, shape: Shape) {
  if (!isMap(map)) return
  if (shape.kind === 'dict') {
    for (const pair of [...map.items]) {
      const k = isPair(pair) && isScalar(pair.key) ? pair.key.value : undefined
      if (typeof k === 'string' && !(k in value)) map.delete(k)
    }
    for (const [k, v] of Object.entries(value)) syncChild(doc, map, k, v, shape.value)
    return
  }
  if (shape.kind !== 'record') return
  for (const [k, sub] of Object.entries(shape.fields)) syncChild(doc, map, k, value[k], sub)
}

// Brings `doc` in line with `model` for the fields the model owns. Fields
// outside the shape, and comments attached to untouched nodes, are kept.
export function applyModel(doc: Document, model: object, shape: Shape) {
  if (!isMap(doc.contents)) doc.contents = doc.createNode({}) as never
  syncMap(doc, doc.contents as YamlNode, model as Record<string, unknown>, shape)
}

// Model -> plain object in file order. Optional node fields that are empty
// are omitted; an absent approval kind is removed from the file.
export function workflowForWrite(w: Workflow): Record<string, unknown> {
  const nodes: Record<string, unknown> = {}
  for (const [id, n] of Object.entries(w.nodes)) {
    // general_workflow p2: a fragment position is written as it is in the file.
    // general_workflow p3: with its specialization (with, replace, omit) as written.
    if (n.fragment?.position) { nodes[id] = { fragment: n.fragment.id, ...structuredClone(n.fragment.spec ?? {}) }; continue }
    nodes[id] = {
      type: n.type, name: n.name || undefined, confirms: n.confirms || undefined, activity: n.activity || undefined,
      appearance: n.appearance && (n.appearance.icon || n.appearance.color) ? { icon: n.appearance.icon || undefined, color: n.appearance.color || undefined } : undefined,
      description: n.description, guide: n.guide || undefined,
      repositories: n.repositories, workflow: n.workflow || undefined, project: n.project || undefined, instance: n.instance || undefined, accepts: n.accepts || undefined,
      template: n.template ? { id: n.template.id, revision: n.template.revision, expectation: n.template.expectation } : undefined,
      example: n.example ? true : undefined,
      expectations: n.expectations?.length ? n.expectations.map(x => ({ key: x.key, strength: x.strength, note: x.note || undefined, condition: x.condition || undefined })) : undefined,
      specializes: n.specializes ? { examples: n.specializes.examples, revision: n.specializes.revision } : undefined,
      knowledge: n.knowledge?.length ? n.knowledge.map(a => ({ category: a.category || undefined, note: a.note || undefined, findings: a.findings?.length ? a.findings.map(f => ({ id: f.id, repository: f.repository, commit: f.commit, path: f.path, sha256: f.sha256, title: f.title || undefined, summary: f.summary || undefined, status: f.status || undefined })) : undefined })) : undefined,
      fragment: n.fragment ? { id: n.fragment.id, revision: n.fragment.revision, at: n.fragment.at, entry: n.fragment.entry || undefined, exit: n.fragment.exit || undefined, own: n.fragment.own || undefined, specialized: n.fragment.specialized || undefined } : undefined,
    }
  }
  const approvals: Record<string, unknown> = {}
  for (const [k, a] of Object.entries(w.approvals)) if (a) approvals[k] = a
  return {
    schema: w.schema, id: w.id, name: w.name, intent: w.intent,
    serves: w.serves && (w.serves.when || w.serves.not || w.serves.needs) ? { when: w.serves.when, not: w.serves.not || undefined, needs: w.serves.needs || undefined } : undefined,
    documentation: w.documentation, execution: { agent: w.execution.agent, profile: w.execution.profile, guides: w.execution.guides, session: w.execution.session || undefined, node: w.execution.node || undefined, lane: w.execution.lane || undefined, method: w.execution.method || undefined, keep: w.execution.keep || undefined, copy: w.execution.copy || undefined }, intake: w.intake, record: w.record?.repository ? { repository: w.record.repository } : undefined, repositories: Object.fromEntries(Object.entries(w.repositories).map(([k, b]) => [k, { path: b.path, access: b.access, integrate: b.integrate || undefined }])), nodes, edges: w.edges,
    groups: w.groups && Object.keys(w.groups).length ? Object.fromEntries(Object.entries(w.groups).map(([k, g]) => [k, { name: g.name, kind: g.kind, cardinality: g.cardinality, description: g.description, members: g.members, appearance: g.appearance?.color ? { color: g.appearance.color } : undefined }])) : undefined,
    approvals, layout: w.layout,
    shared: w.shared ? { id: w.shared.id, revision: w.shared.revision, catalog: w.shared.catalog, source: w.shared.source ? { ...w.shared.source } : undefined } : undefined,
  }
}

export function projectForWrite(p: Project): Record<string, unknown> {
  return { schema: p.schema, id: p.id, name: p.name, devdocs: p.devdocs, intent: p.intent, goals: p.goals, guides: p.guides?.length ? p.guides : undefined, execution: p.execution?.node || p.execution?.lane ? { node: p.execution.node || undefined, lane: p.execution.lane || undefined } : undefined }
}

// general_workflow p2: where the file holds fragment positions ({fragment: <id>}),
// the nodes expanded from them are written back as those positions.
export function filePositions(doc: Document): Set<string> {
  const nodes = doc.get('nodes', true)
  const out = new Set<string>()
  if (isMap(nodes)) for (const pair of nodes.items) {
    const v = pair.value
    if (isScalar(pair.key) && isMap(v) && isScalar(v.get('fragment', true))) out.add(String(pair.key.value))
  }
  return out
}
export function renderWorkflow(doc: Document, w: Workflow, shape: Shape = WORKFLOW_SHAPE): string {
  const positions = filePositions(doc)
  if (positions.size) w = collapseFragments(w, positions)
  applyModel(doc, workflowForWrite(w), shape)
  // general_workflow p4: a position's with/replace/omit, when the model states them (the
  // editor's specialization; {} removes them). Without a stated spec the file keeps its own.
  for (const [id, n] of Object.entries(w.nodes)) {
    const spec = n.fragment?.position ? n.fragment.spec : undefined
    if (!spec) continue
    for (const k of POSITION_KEYS) {
      const v = (spec as Record<string, unknown>)[k]
      const has = Array.isArray(v) ? v.length > 0 : !!v && typeof v === 'object' && Object.keys(v).length > 0
      const cur = doc.getIn(['nodes', id, k], true) as { toJSON?: () => unknown } | undefined
      if (has && JSON.stringify(cur?.toJSON?.() ?? null) !== JSON.stringify(v)) doc.setIn(['nodes', id, k], doc.createNode(v))
      else if (!has && doc.hasIn(['nodes', id, k])) doc.deleteIn(['nodes', id, k])
    }
  }
  return doc.toString(STRINGIFY)
}

export function renderProject(doc: Document, p: Project): string {
  applyModel(doc, projectForWrite(p), PROJECT_SHAPE)
  return doc.toString(STRINGIFY)
}

export function newWorkflowText(w: Workflow): string {
  const doc = new Document({})
  doc.commentBefore = ' Workflow definition (ag.workflow.v2). Edit here or in the workflow editor.'
  return renderWorkflow(doc, { ...w, intake: { requests: acceptsRequests(w) } as Workflow['intake'] }, NEW_WORKFLOW_SHAPE)
}

export function newProjectText(p: Project): string {
  const doc = new Document({})
  doc.commentBefore = ' Project definition (ag.project.v2). Repositories come from .gitmodules.'
  return renderProject(doc, p)
}

// ---- a braindump's metadata.yaml (user_catalog p6 ex1) --------------------------
//
// Read: the tags, and a problem when the file cannot be read (then no tags, and
// the braindump stays a braindump). Write: tags set on the same document so that
// any other key the owner keeps there survives; null when nothing is left to keep.
// attach_to_braindump p1: `attachments`, the sibling filenames the braindump holds, is
// read and written the same way; a write of tags keeps the list and a write of the list keeps
// the tags. A name that is not one acceptable filename is left out with a problem.
export function readBraindumpMetadata(text: string | null): { tags: string[]; attachments: string[]; problem?: string } {
  if (text === null || !text.trim()) return { tags: [], attachments: [] }
  const r = parseSubset(text)
  if (!r.ok) return { tags: [], attachments: [], problem: r.problem.message }
  const raw = r.doc.toJS() as unknown
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { tags: [], attachments: [], problem: 'not a mapping' }
  const problems: string[] = []
  const t = (raw as Record<string, unknown>).tags
  let tags: string[] = []
  if (t !== undefined && t !== null) {
    if (!Array.isArray(t)) problems.push('tags is not a list')
    else { const n = normalizeTags(t.filter(x => typeof x === 'string' || typeof x === 'number').map(String)); tags = n.tags; problems.push(...n.problems) }
  }
  const a = (raw as Record<string, unknown>).attachments
  const attachments: string[] = []
  if (a !== undefined && a !== null) {
    if (!Array.isArray(a)) problems.push('attachments is not a list')
    else for (const x of a) {
      const name = normalizeAttachmentName(String(x ?? ''))
      const p = typeof x === 'string' || typeof x === 'number' ? attachmentNameProblem(name) : 'an attachment is not a filename'
      if (p) problems.push(`attachments: ${p}`)
      else if (!attachments.some(y => sameAttachment(y, name))) attachments.push(name)
    }
  }
  return { tags, attachments, ...(problems.length ? { problem: problems.join('; ') } : {}) }
}
export function writeBraindumpMetadata(text: string | null, set: { tags?: readonly string[]; attachments?: readonly string[] }): string | null {
  const parsed = text !== null && text.trim() ? parseSubset(text) : null
  const doc = parsed?.ok ? parsed.doc : new Document({ schema: METADATA_SCHEMA })
  if (!doc.has('schema')) doc.set('schema', METADATA_SCHEMA)
  for (const key of ['tags', 'attachments'] as const) {
    const list = set[key]
    if (list === undefined) continue
    if (list.length) {
      const seq = doc.createNode([...list]) as import('yaml').YAMLSeq
      seq.flow = true
      doc.set(key, seq)
    } else doc.delete(key)
  }
  const raw = doc.toJS() as Record<string, unknown>
  if (Object.keys(raw).every(k => k === 'schema')) return null
  return doc.toString(STRINGIFY)
}
