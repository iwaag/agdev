// The person's node catalog (p7/ex1, docs/node-catalog.md): reusable node
// templates over the existing node types, each with a description for the
// agent performing the activity and an expectation for whoever designs the
// workflow. Shared by the service, the CLI and the browser: the shapes, the
// validation, the seeds and the example, and instantiation — a template
// copied into an ordinary workflow node with its provenance.
import { canonicalJson } from './canonical.ts'
import { APPEARANCE_COLORS, APPEARANCE_ICONS, ID_PATTERN, type Appearance, type NodeExpectation, type Workflow, type WorkflowNode } from './model.ts'
import { EXPECTATION_KEYS, EXPECTATION_STRENGTHS, tagProblems, vocabularyOf, type TagDefinition, type Vocabulary } from './expectations.ts'
import { MACHINE_CONDITIONS, isMachineCondition } from './cycle.ts'
import { knowledgeProblems, type KnowledgeAttachment } from './knowledge.ts'

export const CATALOG_SCHEMA = 'ag.node-catalog.v1'
export const SNAPSHOT_SCHEMA = 'ag.node-catalog-snapshot.v1'
export const CATALOG_FILE = 'node-catalog.json'
// The types a template may have: the execution types a run performs.
// p10: a delegate template describes a delegation task — optionally with its
// target and acceptance scope; it is a description, not an executor.
// p17: a review template is a person's review of completed work, prepared by
// the agent and managed by WFE (docs/reviews.md).
export const TEMPLATE_TYPES = ['study', 'do', 'talk', 'workflow__talk', 'delegate', 'review'] as const
export type TemplateType = typeof TEMPLATE_TYPES[number]

// What a template says. Everything here is its content: a change of any of
// it is a new revision.
export interface TemplateContent {
  name: string
  type: string
  description: string // for the agent performing the activity
  expectation: string // for the designer of the workflow: how the person expects it to appear
  appearance?: Appearance
  // p10, delegate templates only: the target and who accepts the child's
  // result, copied into the node it becomes (each may be left to the author).
  target?: { project?: string; workflow?: string; accepts?: string }
  // improve_wfnode p1, copied into the node it becomes: what its author expects
  // of the result, and whether it starts as an example. A template owns no group.
  expectations?: NodeExpectation[]
  example?: boolean
  knowledge?: KnowledgeAttachment[] // improve_workflow p3: copied into the node, like expectations
  guide?: string // workflow_oriented p2: the node's guide, a text of its own (or a file the project has), copied into the node
}
export interface NodeTemplate extends TemplateContent {
  id: string
  revision: number
  updated: string
  by: string
  // bd-to-wfnode p1 (docs/node-catalog.md *Grounds*): where the template came from and
  // which braindump passages ground which of its revisions. Not content: outside the
  // revision, the snapshot and the node made from it. Kept only in the catalog.
  origin?: TemplateOrigin
  grounds?: TemplateGround[]
  // bd-to-wfnode p3: each local adoption of a published example (another catalog's
  // node-examples/<id>.json at a commit). Not content, and not a ground: a foreign
  // passage is not the local owner's statement. Kept only in the catalog.
  external?: ExternalAdoption[]
}
export interface ExternalAdoption {
  repository: string; commit: string; path: string; template: string; upstreamRevision: number
  revision: number // the local revision it made
  adapted: boolean // the recipient changed the wording before adopting
  by: string; at: string
  braindump?: { id: string; commit: string } // a local braindump that motivated the import
}
// How the template entered this catalog: imported from an operating area's file
// (its revisions and authors kept), or created by adopting a proposal.
export type TemplateOrigin = { kind: 'area-import'; generation: number; at: string; by: string } | { kind: 'adoption'; at: string; by: string }
  | { kind: 'external'; at: string; by: string; repository: string; commit: string; template: string; upstreamRevision: number }
// A braindump passage that grounds one revision of a template. `revision` is the
// template revision it was adopted for: a later manual edit is not covered by it.
// kind: revised (the adoption changed the content), linked (the passage grounds the
// revision as it was), created (the adoption made the template).
export interface TemplateGround {
  braindump: string; commit: string; passage: string; revision: number
  kind: 'revised' | 'linked' | 'created'
  proposal: string // <reading id>.<n> (server/nodeProposals.ts)
  proposer: string; adopter: string; at: string; run?: string
  replaced?: { at: string; by: string; revision: number } // a later adoption from the same braindump superseded it
  note?: string
}
export interface DeletedTemplate { id: string; revision: number; at: string; by: string; grounds?: TemplateGround[]; retiredBy?: string }
export interface Catalog {
  schema: string
  generation: number
  initialized: { by: string; at: string; seeded: string[] } | null
  templates: NodeTemplate[]
  deleted: DeletedTemplate[]
  // bd-to-wfnode p1: the import from an operating area's file into the catalog repository.
  imported?: { from: string; generation: number; sha256: string; at: string; by: string }
  // use_braindump_more p3: the owner's instruction on how these templates are used,
  // for whoever designs or performs a workflow (docs/node-catalog.md *Policy*).
  policy?: CatalogPolicy
  // use_braindump_more p4: the owner's adopted wording for tags (docs/node-catalog.md
  // *Tags*), each key with its own revision. A key absent here has WFE's default
  // wording (revision 0); a documented key keeps its kind and, for a control key,
  // WFE's execution contract.
  tags?: CatalogTag[]
}
export type CatalogTag = TagDefinition & { grounds?: PolicyGround[] }
// The owner's instruction for using the templates: when a matching template becomes
// a node, how missed work is recorded afterwards, when a placeholder is resolved. One
// text with its own revision (+1 when the text changes). `grounds`: the braindump
// passages it was written from, at their commits; kept only in the catalog, like a
// template's grounds (a child and a snapshot get revision, text, updated and by).
export interface CatalogPolicy { revision: number; text: string; updated: string; by: string; grounds?: PolicyGround[] }
// use_braindump_more p4: a ground made by adopting a proposal also names it, its
// proposer and its adopter, and is replaced by a later adoption from the same braindump.
export interface PolicyGround {
  braindump: string; commit: string; passage: string; revision: number; by: string; at: string; note?: string
  proposal?: string; proposer?: string; adopter?: string; run?: string; replaced?: { at: string; by: string; revision: number }
}
export type PortablePolicy = Omit<CatalogPolicy, 'grounds'>
// What a run is given (docs/node-catalog.md, "A run's catalog snapshot").
export interface CatalogSnapshot {
  schema: string
  generation: number
  taken: string
  // bd-to-wfnode p1: the catalog commit it was read at, when the templates live in the catalog repository.
  source?: NodeSource
  templates: (TemplateContent & { id: string; revision: number })[]
  policy?: PortablePolicy // use_braindump_more p3; absent in earlier snapshots, which keep CATALOG_MEANING
  // use_braindump_more p4: the vocabulary the run was given, pinned with the policy:
  // every key with its effective meaning and revision (0: WFE's default wording).
  // Absent in earlier snapshots, which read as WFE's default vocabulary.
  vocabulary?: Vocabulary
  // general_workflow p1: the fragments of the owner's catalog at the run's creation,
  // expanded (templates as nodes), for agdev core run adjust --fragment. Absent before p1.
  fragments?: SnapshotFragment[]
}
export interface SnapshotFragment { id: string; revision: number; name: string; intent: string; entry: string; exit: string; nodes: Record<string, import('./model.ts').WorkflowNode>; edges: import('./model.ts').Edge[] }
// The vocabulary a run follows: its snapshot's, or WFE's default.
export const snapshotVocabulary = (s: Pick<CatalogSnapshot, 'vocabulary'> | undefined | null): Vocabulary => s?.vocabulary ?? EXPECTATION_KEYS
export const catalogVocabulary = (c: Pick<Catalog, 'tags'>): Vocabulary => vocabularyOf(c.tags ?? [])
export const portableTag = (t: CatalogTag): TagDefinition => ({ key: t.key, revision: t.revision, label: t.label, about: t.about, meaning: t.meaning, updated: t.updated, by: t.by })
// Where the templates were read: the operating area's file, or the catalog repository at a commit.
// bd-to-wfnode p2: or the parent's, read by a child from the cluster's catalog (its Git URL and branch).
export type NodeSource = { kind: 'area' } | { kind: 'catalog'; repository: string; commit: string } | { kind: 'cluster'; repository: string; branch: string; commit: string }
// One line for where a snapshot or a reading came from.
export const sourceLine = (s: NodeSource | undefined, short = 12) => !s || s.kind === 'area' ? '' : s.kind === 'catalog' ? `catalog ${s.repository} at ${s.commit.slice(0, short)}` : `the parent's catalog ${s.repository} (${s.branch}) at ${s.commit.slice(0, short)}`
// What run.json says about it: the snapshot by file and hash, or why there is none.
export type CatalogContext =
  | { state: 'supplied'; file: string; sha256: string; generation: number; templates: number; commit?: string; repository?: string; provider?: 'cluster'; branch?: string; stale?: boolean }
  | { state: 'unavailable'; problem: string }

// What a run was given, as views and the brief read it: the frozen
// snapshot, why there is none, or that the run predates catalogs.
export type RunCatalog = { state: 'supplied'; file: string; sha256: string; snapshot: CatalogSnapshot } | { state: 'unavailable'; problem: string } | { state: 'none' }
// What an attempt records it was given (attempt.begin settings).
export type AttemptCatalog = { state: 'supplied'; sha256: string; templates: number } | { state: 'unavailable' }

// The run's catalog in an attempt's brief (docs/node-catalog.md, "Delivered").
// The meaning is stated once; each template's id, name, type and
// expectation follow; tool usage stays in the tools' help.
export const CATALOG_MEANING = 'The person recognizes these activities as distinct steps. When one is relevant to this request, perform it as a node of its own as far as possible (a node the workflow has, or one you add first), not inside another node such as a talk. It is not an absolute rule: where that work fits no node of its own, do it the way that serves the request. Where the nodes go is your design, from the request and the current workflow.'
// With the owner's policy (use_braindump_more p3), the policy is the meaning: it is
// the owner's own instruction, and the general sentence above is not given beside it.
export const policyLines = (p: PortablePolicy) => [
  `The person's own instruction for these templates (their catalog's node policy, revision ${p.revision}, by ${p.by} on ${p.updated.slice(0, 10)}). Follow it when you design the run's graph and while you perform it:`,
  ...p.text.trim().split('\n').map(l => `  ${l}`),
]
export const catalogMeaning = (s: Pick<CatalogSnapshot, 'policy'>): string[] => s.policy ? policyLines(s.policy) : [CATALOG_MEANING]
export function catalogBrief(c: RunCatalog, run: string): string[] {
  if (c.state === 'none') return []
  if (c.state === 'unavailable') return ['', `The person's node catalog could not be read when this run was created (${c.problem}), so which activities they expect as distinct workflow nodes is not known for this run.`]
  const t = c.snapshot.templates
  if (!t.length) return ['', 'The person\'s node catalog was empty when this run was created: they have named no activity they expect as a workflow node of its own.']
  const from = c.snapshot.source?.kind === 'cluster' ? ` These are the templates the person adopted on the parent installation, read here at ${c.snapshot.source.commit.slice(0, 12)}.` : ''
  return ['', `The person's node catalog, as it was when this run was created (agdev core run nodes ${run} shows each template in full):${from}`, ...catalogMeaning(c.snapshot),
    ...t.map(x => `- ${x.id} "${x.name}" (${x.type}, revision ${x.revision}${x.example ? ', an example' : ''}${x.knowledge?.length ? `, pointing at knowledge: ${x.knowledge.map(a => a.category ?? 'no category').join(', ')}` : ''}${x.expectations?.length ? `, expecting ${x.expectations.map(e => `${e.key} ${e.strength ?? 'preferred'}`).join(', ')}` : ''}): ${x.expectation.trim().split('\n').join(' ')}`),
    `A node from one of them goes into a draft of this run's definition with agdev core nodes instantiate <template> --run ${run} --file <draft> (agdev core nodes help); the draft becomes future work with agdev core run adjust, with --source request when the request already asks for that work (agdev core run help adjust).`,
    ...tagLines(snapshotVocabulary(c.snapshot))]
}
// The tags a node can carry, as a run or an authoring session is given them. A key
// whose wording the owner adopted says so with its revision and meaning.
export function tagLines(v: Vocabulary): string[] {
  const adopted = Object.entries(v).filter(([, x]) => (x.revision ?? 0) > 0)
  return [`Tags a node can carry (expectations; add them with --expect <key>[:<strength>[:<note>]] on agdev core nodes instantiate): ${Object.entries(v).map(([k, x]) => `${k} (${x.about}${x.revision ? `, r${x.revision}` : ''})`).join(', ')}. A node whose work depends on a condition keeps its own template and type and carries conditional, with the condition as the note (--expect conditional::<condition>).`,
    ...(adopted.length ? ['The person\'s own meaning of these tags (adopted in their catalog):', ...adopted.map(([k, x]) => `- ${k} r${x.revision} "${x.label}" (${x.about}): ${x.meaning.split('\n').join(' ')}`)] : [])]
}

// A node's provenance (docs/contract.md, "Template provenance"): outside
// every digest and the compiled graph.
export interface TemplateRef { id: string; revision: number; expectation: string }

export class CatalogError extends Error {
  code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}
const fail = (code: string, message: string): never => { throw new CatalogError(code, message) }
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// Problems with one template's content, as messages; empty when it is valid.
export function contentProblems(t: Partial<TemplateContent>): string[] {
  const out: string[] = []
  const txt = (v: unknown) => typeof v === 'string' && v.trim() !== ''
  if (!txt(t.name)) out.push('name is required')
  if (!(TEMPLATE_TYPES as readonly string[]).includes(t.type as string)) out.push(`type must be one of ${TEMPLATE_TYPES.join(', ')}`)
  if (t.target !== undefined) {
    const g = t.target as Record<string, unknown>
    if (t.type !== 'delegate') out.push('target belongs to delegate templates only')
    else if (!isObj(g)) out.push('target must be {project?, workflow?, accepts?}')
    else {
      for (const k of ['project', 'workflow'] as const) if (g[k] !== undefined && (typeof g[k] !== 'string' || !ID_PATTERN.test(g[k] as string))) out.push(`target.${k} must be a valid id`)
      if (g.accepts !== undefined && !['person', 'parent'].includes(g.accepts as string)) out.push('target.accepts is person or parent')
    }
  }
  if (!txt(t.description)) out.push('description is required: what the agent performing this activity does and records')
  if (!txt(t.expectation)) out.push('expectation is required: how you expect this activity to appear in a workflow')
  if (t.expectations !== undefined) {
    if (!Array.isArray(t.expectations)) out.push('expectations must be a list of {key, strength?, note?}')
    else {
      const keys = new Set<string>()
      for (const x of t.expectations as unknown[]) {
        const e = (isObj(x) ? x : {}) as Record<string, unknown>
        if (typeof e.key !== 'string' || !ID_PATTERN.test(e.key)) out.push(`expectation key "${String(e.key)}" must match ${ID_PATTERN.source}`)
        else if (keys.has(e.key)) out.push(`expectation "${e.key}" is listed twice`)
        else keys.add(e.key)
        if (e.strength !== undefined && !(EXPECTATION_STRENGTHS as readonly unknown[]).includes(e.strength)) out.push(`expectation "${String(e.key)}" has strength "${String(e.strength)}"; expected ${EXPECTATION_STRENGTHS.join(' or ')}`)
        if (e.note !== undefined && typeof e.note !== 'string') out.push(`expectation "${String(e.key)}" note must be text`)
        if (e.condition !== undefined && (typeof e.condition !== 'string' || !isMachineCondition(e.condition) || e.key !== 'conditional')) out.push(`expectation "${String(e.key)}" condition must be one WFE evaluates (${Object.keys(MACHINE_CONDITIONS).join(', ')}) on conditional`)
      }
    }
  }
  if (t.example !== undefined && typeof t.example !== 'boolean') out.push('example must be true or false')
  if (t.guide !== undefined && typeof t.guide !== 'string') out.push('guide must be text (or one file path ending in .md)')
  if (t.knowledge !== undefined) {
    if (!Array.isArray(t.knowledge) || t.knowledge.some(a => !isObj(a))) out.push('knowledge must be a list of {category?, note?, findings?}')
    else for (const p of knowledgeProblems(t.knowledge as KnowledgeAttachment[])) if (p.severity === 'error') out.push(p.message)
  }
  if (t.appearance !== undefined) {
    if (!isObj(t.appearance) || typeof t.appearance.icon !== 'string' || typeof t.appearance.color !== 'string') out.push('appearance must be {icon, color}')
    else {
      if (t.appearance.icon && !(APPEARANCE_ICONS as readonly string[]).includes(t.appearance.icon)) out.push(`icon "${t.appearance.icon}" is not one of ${APPEARANCE_ICONS.join(', ')}`)
      if (t.appearance.color && !(APPEARANCE_COLORS as readonly string[]).includes(t.appearance.color)) out.push(`color "${t.appearance.color}" is not one of ${APPEARANCE_COLORS.join(', ')}`)
    }
  }
  return out
}

// The content of a template as stored: trimmed name, no empty appearance.
export function normalizeContent(t: TemplateContent): TemplateContent {
  const a = t.appearance && (t.appearance.icon || t.appearance.color) ? { appearance: { icon: t.appearance.icon ?? '', color: t.appearance.color ?? '' } } : {}
  const g = t.type === 'delegate' && t.target ? Object.fromEntries((['project', 'workflow', 'accepts'] as const).filter(k => t.target![k]).map(k => [k, t.target![k]])) : {}
  return { name: t.name.trim(), type: t.type, description: t.description, expectation: t.expectation, ...a, ...(Object.keys(g).length ? { target: g } : {}), ...(t.expectations?.length ? { expectations: t.expectations.map(x => ({ key: x.key, ...(x.strength ? { strength: x.strength } : {}), ...(x.note ? { note: x.note } : {}), ...(x.condition ? { condition: x.condition } : {}) })) } : {}), ...(t.example ? { example: true } : {}), ...(t.knowledge?.length ? { knowledge: structuredClone(t.knowledge) } : {}), ...(t.guide?.trim() ? { guide: t.guide } : {}) }
}
export const contentOf = (t: TemplateContent): TemplateContent => normalizeContent({ name: t.name, type: t.type, description: t.description, expectation: t.expectation, ...(t.appearance ? { appearance: t.appearance } : {}), ...(t.target ? { target: t.target } : {}), ...(t.expectations ? { expectations: t.expectations } : {}), ...(t.example ? { example: t.example } : {}) , ...(t.knowledge ? { knowledge: t.knowledge } : {}), ...(t.guide ? { guide: t.guide } : {}) })
export const sameContent = (a: TemplateContent, b: TemplateContent) => canonicalJson(contentOf(a)) === canonicalJson(contentOf(b))

// Reads parsed JSON as a catalog; throws CatalogError('catalog-invalid')
// naming the first problem. A catalog that does not read is never treated
// as empty.
export function parseCatalog(raw: unknown): Catalog {
  if (!isObj(raw)) return fail('catalog-invalid', 'the catalog is not a JSON object')
  if (raw.schema !== CATALOG_SCHEMA) return fail('catalog-invalid', `schema is "${String(raw.schema)}"; this release reads ${CATALOG_SCHEMA}`)
  if (typeof raw.generation !== 'number' || !Number.isInteger(raw.generation) || raw.generation < 0) fail('catalog-invalid', 'generation must be a non-negative integer')
  if (!Array.isArray(raw.templates)) fail('catalog-invalid', 'templates must be a list')
  const deleted = raw.deleted === undefined ? [] : raw.deleted
  if (!Array.isArray(deleted)) fail('catalog-invalid', 'deleted must be a list')
  const seen = new Set<string>()
  const templates = (raw.templates as unknown[]).map((t, i) => {
    if (!isObj(t)) return fail('catalog-invalid', `template ${i + 1} is not an object`)
    const id = String(t.id ?? '')
    if (!ID_PATTERN.test(id)) fail('catalog-invalid', `template ${i + 1}: id "${id}" must match ${ID_PATTERN.source}`)
    if (seen.has(id)) fail('catalog-invalid', `template id "${id}" appears twice`)
    seen.add(id)
    if (typeof t.revision !== 'number' || !Number.isInteger(t.revision) || t.revision < 1) fail('catalog-invalid', `template ${id}: revision must be a positive integer`)
    for (const k of ['name', 'type', 'description', 'expectation', 'updated', 'by']) if (typeof t[k] !== 'string') fail('catalog-invalid', `template ${id}: ${k} must be text`)
    const content = { name: t.name, type: t.type, description: t.description, expectation: t.expectation, ...(t.appearance !== undefined ? { appearance: t.appearance } : {}), ...(t.target !== undefined ? { target: t.target } : {}), ...(t.expectations !== undefined ? { expectations: t.expectations } : {}), ...(t.example !== undefined ? { example: t.example } : {}), ...(t.knowledge !== undefined ? { knowledge: t.knowledge } : {}), ...(t.guide !== undefined ? { guide: t.guide } : {}) } as TemplateContent
    const problems = contentProblems(content)
    if (problems.length) fail('catalog-invalid', `template ${id}: ${problems.join('; ')}`)
    const origin = parseOrigin(t.origin, id)
    const grounds = parseGrounds(t.grounds, id)
    const external = parseExternal(t.external, id)
    return { id, revision: t.revision as number, ...contentOf(content), updated: t.updated as string, by: t.by as string, ...(origin ? { origin } : {}), ...(grounds.length ? { grounds } : {}), ...(external.length ? { external } : {}) }
  })
  const gone = (deleted as unknown[]).map((d, i) => {
    if (!isObj(d) || typeof d.id !== 'string' || typeof d.revision !== 'number' || typeof d.at !== 'string' || typeof d.by !== 'string') return fail('catalog-invalid', `deleted entry ${i + 1} must be {id, revision, at, by}`)
    if (seen.has(d.id)) fail('catalog-invalid', `template id "${d.id}" is both present and deleted`)
    const grounds = parseGrounds(d.grounds, d.id)
    return { id: d.id, revision: d.revision, at: d.at, by: d.by, ...(grounds.length ? { grounds } : {}), ...(typeof d.retiredBy === 'string' ? { retiredBy: d.retiredBy } : {}) }
  })
  let initialized: Catalog['initialized'] = null
  if (raw.initialized !== undefined && raw.initialized !== null) {
    const x = raw.initialized
    if (!isObj(x) || typeof x.by !== 'string' || typeof x.at !== 'string' || !Array.isArray(x.seeded) || !x.seeded.every(s => typeof s === 'string')) fail('catalog-invalid', 'initialized must be {by, at, seeded: [ids]}')
    initialized = { by: (x as Record<string, string>).by, at: (x as Record<string, string>).at, seeded: [...(x as { seeded: string[] }).seeded] }
  }
  let imported: Catalog['imported']
  if (raw.imported !== undefined) {
    const x = raw.imported
    if (!isObj(x) || typeof x.from !== 'string' || typeof x.generation !== 'number' || typeof x.sha256 !== 'string' || typeof x.at !== 'string' || typeof x.by !== 'string') fail('catalog-invalid', 'imported must be {from, generation, sha256, at, by}')
    imported = { from: (x as Record<string, string>).from, generation: (x as Record<string, number>).generation, sha256: (x as Record<string, string>).sha256, at: (x as Record<string, string>).at, by: (x as Record<string, string>).by }
  }
  const policy = parsePolicy(raw.policy)
  const tags = parseTags(raw.tags)
  return { schema: CATALOG_SCHEMA, generation: raw.generation as number, initialized, templates, deleted: gone, ...(imported ? { imported } : {}), ...(policy ? { policy } : {}), ...(tags.length ? { tags } : {}) }
}

function parseDefinitionGrounds(v: unknown, what: string): PolicyGround[] {
  const grounds = v === undefined ? [] : Array.isArray(v) ? v : fail('catalog-invalid', `${what} grounds must be a list`)
  return (grounds as unknown[]).map((g, i) => {
    if (!isObj(g) || !['braindump', 'commit', 'passage', 'by', 'at'].every(k => typeof g[k] === 'string') || typeof g.revision !== 'number') return fail('catalog-invalid', `${what} ground ${i + 1} needs braindump, commit, passage, revision, by and at`)
    const r = g.replaced as Record<string, unknown> | undefined
    return { braindump: g.braindump as string, commit: g.commit as string, passage: g.passage as string, revision: g.revision as number, by: g.by as string, at: g.at as string, ...(typeof g.note === 'string' ? { note: g.note } : {}),
      ...Object.fromEntries((['proposal', 'proposer', 'adopter', 'run'] as const).filter(k => typeof g[k] === 'string').map(k => [k, g[k] as string])),
      ...(isObj(r) && typeof r.at === 'string' && typeof r.by === 'string' && typeof r.revision === 'number' ? { replaced: { at: r.at, by: r.by, revision: r.revision } } : {}) }
  })
}
function parseTags(v: unknown): CatalogTag[] {
  if (v === undefined) return []
  if (!Array.isArray(v)) return fail('catalog-invalid', 'tags must be a list')
  const seen = new Set<string>()
  return v.map((t, i) => {
    if (!isObj(t) || typeof t.key !== 'string' || typeof t.revision !== 'number' || !Number.isInteger(t.revision) || t.revision < 1 || ['label', 'about', 'meaning', 'updated', 'by'].some(k => typeof t[k] !== 'string'))
      return fail('catalog-invalid', `tag ${i + 1} must be {key, revision, label, about, meaning, updated, by, grounds?}`)
    if (seen.has(t.key)) fail('catalog-invalid', `tag "${t.key}" appears twice`)
    seen.add(t.key)
    const p = tagProblems(t.key, t as never)
    if (p.length) fail('catalog-invalid', `tag ${t.key}: ${p.join('; ')}`)
    const grounds = parseDefinitionGrounds(t.grounds, `tag ${t.key}`)
    return { key: t.key, revision: t.revision, label: t.label as string, about: t.about as string, meaning: t.meaning as string, updated: t.updated as string, by: t.by as string, ...(grounds.length ? { grounds } : {}) }
  })
}

function parsePolicy(v: unknown): CatalogPolicy | undefined {
  if (v === undefined) return undefined
  if (!isObj(v) || typeof v.revision !== 'number' || !Number.isInteger(v.revision) || v.revision < 1 || typeof v.text !== 'string' || !v.text.trim() || typeof v.updated !== 'string' || typeof v.by !== 'string')
    return fail('catalog-invalid', 'policy must be {revision, text, updated, by, grounds?}')
  const gs = parseDefinitionGrounds(v.grounds, 'policy')
  return { revision: v.revision, text: v.text, updated: v.updated, by: v.by, ...(gs.length ? { grounds: gs } : {}) }
}
export const portablePolicy = (p: CatalogPolicy): PortablePolicy => ({ revision: p.revision, text: p.text, updated: p.updated, by: p.by })

function parseOrigin(v: unknown, id: string): TemplateOrigin | undefined {
  if (v === undefined) return undefined
  if (isObj(v) && v.kind === 'area-import' && typeof v.generation === 'number' && typeof v.at === 'string' && typeof v.by === 'string') return { kind: 'area-import', generation: v.generation, at: v.at, by: v.by }
  if (isObj(v) && v.kind === 'adoption' && typeof v.at === 'string' && typeof v.by === 'string') return { kind: 'adoption', at: v.at, by: v.by }
  if (isObj(v) && v.kind === 'external' && ['at', 'by', 'repository', 'commit', 'template'].every(k => typeof v[k] === 'string') && typeof v.upstreamRevision === 'number')
    return { kind: 'external', at: v.at as string, by: v.by as string, repository: v.repository as string, commit: v.commit as string, template: v.template as string, upstreamRevision: v.upstreamRevision }
  return fail('catalog-invalid', `template ${id}: origin must be {kind: area-import, generation, at, by}, {kind: adoption, at, by} or {kind: external, at, by, repository, commit, template, upstreamRevision}`)
}
function parseExternal(v: unknown, id: string): ExternalAdoption[] {
  if (v === undefined) return []
  if (!Array.isArray(v)) return fail('catalog-invalid', `template ${id}: external must be a list`)
  return v.map((x, i) => {
    const ok = isObj(x) && ['repository', 'commit', 'path', 'template', 'by', 'at'].every(k => typeof x[k] === 'string') && typeof x.upstreamRevision === 'number' && typeof x.revision === 'number' && typeof x.adapted === 'boolean'
    if (!ok) return fail('catalog-invalid', `template ${id}: external ${i + 1} needs repository, commit, path, template, upstreamRevision, revision, adapted, by and at`)
    const e = x as Record<string, unknown>
    const b = e.braindump as Record<string, unknown> | undefined
    return { repository: e.repository as string, commit: e.commit as string, path: e.path as string, template: e.template as string, upstreamRevision: e.upstreamRevision as number, revision: e.revision as number, adapted: e.adapted as boolean, by: e.by as string, at: e.at as string,
      ...(isObj(b) && typeof b.id === 'string' && typeof b.commit === 'string' ? { braindump: { id: b.id, commit: b.commit } } : {}) }
  })
}
function parseGrounds(v: unknown, id: string): TemplateGround[] {
  if (v === undefined) return []
  if (!Array.isArray(v)) return fail('catalog-invalid', `template ${id}: grounds must be a list`)
  return v.map((g, i) => {
    const ok = isObj(g) && ['braindump', 'commit', 'passage', 'proposal', 'proposer', 'adopter', 'at'].every(k => typeof g[k] === 'string') && typeof g.revision === 'number' && ['revised', 'linked', 'created'].includes(g.kind as string)
    if (!ok) return fail('catalog-invalid', `template ${id}: ground ${i + 1} needs braindump, commit, passage, revision, kind, proposal, proposer, adopter and at`)
    const x = g as Record<string, unknown>
    const r = x.replaced as Record<string, unknown> | undefined
    return { braindump: x.braindump as string, commit: x.commit as string, passage: x.passage as string, revision: x.revision as number, kind: x.kind as TemplateGround['kind'], proposal: x.proposal as string, proposer: x.proposer as string, adopter: x.adopter as string, at: x.at as string,
      ...(typeof x.run === 'string' ? { run: x.run } : {}), ...(isObj(r) && typeof r.at === 'string' && typeof r.by === 'string' && typeof r.revision === 'number' ? { replaced: { at: r.at, by: r.by, revision: r.revision } } : {}), ...(typeof x.note === 'string' ? { note: x.note } : {}) }
  })
}

// ---- grounds and diffs (bd-to-wfnode p1) ------------------------------------------

// What grounds the template's present revision: the grounds adopted for it that a
// later adoption did not replace. A manual edit after an adoption has none.
export const currentGrounds = (t: Pick<NodeTemplate, 'revision' | 'grounds'>) => (t.grounds ?? []).filter(g => g.revision === t.revision && !g.replaced)
// The template's provenance in one line, for the User nodes screen and the CLI.
export function provenanceLine(t: NodeTemplate): string {
  const cur = currentGrounds(t)
  const last = (t.grounds ?? []).filter(g => !g.replaced).sort((a, b) => b.revision - a.revision)[0]
  if (cur.length) return `revision ${t.revision} adopted by ${cur[0].adopter} from ${cur.map(g => g.braindump).join(', ')} (proposed by ${cur[0].proposer})`
  const ext = t.external?.filter(e => e.revision === t.revision).pop()
  if (ext) return `revision ${t.revision} adopted by ${ext.by} from the published example ${ext.template} r${ext.upstreamRevision} of ${ext.repository} at ${ext.commit.slice(0, 7)}${ext.adapted ? ', adapted' : ''}${ext.braindump ? ` (for braindump ${ext.braindump.id})` : ''}`
  if (last) return `revision ${t.revision} is a manual edit by ${t.by}, after revision ${last.revision} was adopted from ${last.braindump}: no braindump passage was approved for it`
  if (t.external?.length) return `revision ${t.revision} is a local edit by ${t.by}, after revision ${t.external[t.external.length - 1].revision} was adopted from ${t.external[t.external.length - 1].repository}`
  if (t.origin?.kind === 'area-import') return `imported from the operating area's catalog (generation ${t.origin.generation}); revision ${t.revision} by ${t.by}, not yet grounded on a braindump`
  return `revision ${t.revision} by ${t.by}, not grounded on a braindump`
}

const FIELDS: (keyof TemplateContent)[] = ['name', 'type', 'expectation', 'description', 'appearance', 'target', 'expectations', 'example', 'knowledge', 'guide']
const asText = (v: unknown) => v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v)
// Line diff (LCS) of two texts: lines kept (' '), removed ('-'), added ('+').
export function lineDiff(a: string, b: string): { op: ' ' | '-' | '+'; line: string }[] {
  const x = a.split('\n'), y = b.split('\n')
  const m = x.length, n = y.length
  const L: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  const out: { op: ' ' | '-' | '+'; line: string }[] = []
  let i = 0, j = 0
  while (i < m && j < n) {
    if (x[i] === y[j]) { out.push({ op: ' ', line: x[i] }); i++; j++ } else if (L[i + 1][j] >= L[i][j + 1]) out.push({ op: '-', line: x[i++] }); else out.push({ op: '+', line: y[j++] })
  }
  while (i < m) out.push({ op: '-', line: x[i++] })
  while (j < n) out.push({ op: '+', line: y[j++] })
  return out
}
// The fields that differ between two contents; `before` null: a new template.
export function contentDiff(before: TemplateContent | null, after: TemplateContent): { field: string; before: string; after: string; lines: { op: ' ' | '-' | '+'; line: string }[] }[] {
  const a = before ? contentOf(before) : null, b = contentOf(after)
  const out = []
  for (const f of FIELDS) {
    const x = a ? asText(a[f]) : '', y = asText(b[f])
    if (x === y) continue
    out.push({ field: f, before: x, after: y, lines: x === '' ? y.split('\n').map(line => ({ op: '+' as const, line })) : y === '' ? x.split('\n').map(line => ({ op: '-' as const, line })) : lineDiff(x, y) })
  }
  return out
}
export const diffText = (d: ReturnType<typeof contentDiff>) => d.map(f => [`${f.field}:`, ...f.lines.filter(l => l.op !== ' ' || f.lines.length <= 12).map(l => `  ${l.op} ${l.line}`)].join('\n')).join('\n')

export function parseSnapshot(raw: unknown): CatalogSnapshot {
  if (!isObj(raw) || raw.schema !== SNAPSHOT_SCHEMA) return fail('snapshot-invalid', `the run's catalog snapshot is not ${SNAPSHOT_SCHEMA}`)
  if (!Array.isArray(raw.templates)) return fail('snapshot-invalid', 'the snapshot lists no templates')
  return raw as unknown as CatalogSnapshot
}

export function snapshotOf(c: Catalog, taken: string, source?: NodeSource): CatalogSnapshot {
  return { schema: SNAPSHOT_SCHEMA, generation: c.generation, taken, ...(source ? { source } : {}), templates: c.templates.map(t => ({ id: t.id, revision: t.revision, ...contentOf(t) })), ...(c.policy ? { policy: portablePolicy(c.policy) } : {}), vocabulary: catalogVocabulary(c) }
}

// ---- seeds and examples --------------------------------------------------------

// The p7 palette presets become the person's own templates at the catalog's
// one-time initialization (docs/node-catalog.md, "Reading and writing"). Their
// descriptions are p7's; the expectations say what the presets meant.
export const SEED_BY = 'workflow_editor p7/ex1'
export const SEEDS: Record<string, TemplateContent> = {
  present: {
    type: 'do', name: 'Present', appearance: { icon: 'present', color: 'teal' },
    description: 'Prepare the result for the person: freeze it as a presentation with an explanation of what changed, how to use it and what to check; make it available as this node\'s expectations say, and confirm that it can actually be reached that way.',
    expectation: 'When a run delivers something I can look at or try, I expect a node that presents it to me for review, before the step where I confirm the result.',
    expectations: [{ key: 'webbrowser', strength: 'preferred', note: 'The presentation service serves HTTP review links. Change this expectation on the node when the result should be tried another way.' }],
  },
  cleanup: {
    type: 'do', name: 'Clean up', appearance: { icon: 'cleanup', color: 'slate' },
    description: 'Stop what this run started for the review (presentation servers) and verify that it stopped; record the outcome.',
    expectation: 'When a run starts something for my review (a presentation server), I expect a node at the end that stops it and verifies that it stopped.',
  },
}
// Offered, never added by itself: the person chooses and edits it.
export const EXAMPLES: Record<string, TemplateContent> = {
  // p17 (docs/reviews.md): the deferred human review fix6 trial A lacked.
  // A check by the agent itself, recommended right before a human review: the
  // agent looks at what the person will see before it is handed over.
  'agent-review': {
    type: 'do', name: 'Agent review', appearance: { icon: 'review', color: 'amber' },
    description: [
      'Check the finished work yourself before the person sees it: open each presentation the human review will name, the way the person will (the same links, the same machine or screen), and compare what you see with the request, the node expectations and the report.',
      'Fix what is wrong and present again; record in the outcome what you checked, what you fixed, and what you could not judge (taste, feel) for the person to look at. This is your review, never the person\'s: the human review after it is still prepared for them.',
    ].join('\n'),
    expectation: 'When a run hands something to my human review, I expect an agent review node right before it, where the agent checks the presentations as I would see them and fixes what it can, so my review starts from work that already works.',
  },
  'human-review': {
    type: 'review', name: 'Human review', appearance: { icon: 'review', color: 'green' },
    description: 'After your own review (an agent review node before this one), hand the finished work to the person: agdev core review prepare with a short summary of what was done and what to check, and the presentations to look at. Nothing waits in a process; the person starts the review with one button, then approves or requests changes.',
    expectation: 'When a run delivers something I can look at, I expect a human review node at the end that hands it to me with its presentations, so I can start it with one button whenever I come back. You may review it yourself and stop the pages first; my review stays possible later.',
  },
  'preliminary-research': {
    type: 'study', name: 'Preliminary research', appearance: { icon: 'study', color: 'violet' },
    description: [
      'Research how this kind of change is usually done before the work it informs starts.',
      'Record in this node\'s report: the sources consulted (links or references), what each says that matters here, the approach chosen and why, the alternatives set aside, and what remains uncertain.',
    ].join('\n'),
    expectation: 'When I ask for research or investigation before implementing, I expect a study node before the work it informs, with its sources and findings in its own report.',
  },
}

export function newCatalog(at: string, seeded: Record<string, TemplateContent> = SEEDS): Catalog {
  return {
    schema: CATALOG_SCHEMA, generation: 1, initialized: { by: SEED_BY, at, seeded: Object.keys(seeded) },
    templates: Object.entries(seeded).map(([id, c]) => ({ id, revision: 1, ...contentOf(c), updated: at, by: SEED_BY })),
    deleted: [],
  }
}

// ---- instantiation ------------------------------------------------------------

export interface InstantiateOptions {
  id?: string // the new node's id; default the template id, made unique
  repositories?: string[] // binding keys of the target workflow
  after?: string[] // nodes the new node waits for
  before?: string[] // nodes that wait for the new node
  // use_braindump_more p3: expectations (tags) added to the node, after the template's own;
  // a key the template has is replaced. E.g. conditional with the condition as its note.
  expect?: NodeExpectation[]
}

export function uniqueNodeId(w: Pick<Workflow, 'nodes'>, base: string): string {
  if (!(base in w.nodes)) return base
  for (let n = 2; ; n++) { const id = `${base}-${n}`.slice(0, 64); if (!(id in w.nodes)) return id }
}

// A template copied into an ordinary node of `w` (a new workflow model; `w`
// is not changed). Never declares a binding or a result confirmation: the
// target workflow decides those. A delegate template's own target (p10) is
// copied as the template states it.
export function instantiate(w: Workflow, t: Pick<NodeTemplate, 'id' | 'revision'> & TemplateContent, o: InstantiateOptions = {}): { workflow: Workflow; node: string } {
  const problems = contentProblems(t)
  if (problems.length) fail('template-invalid', `template ${t.id}: ${problems.join('; ')}`)
  const id = o.id ?? uniqueNodeId(w, t.id)
  if (!ID_PATTERN.test(id)) fail('node-id-invalid', `node id "${id}" must match ${ID_PATTERN.source}`)
  if (id in w.nodes) fail('node-id-taken', `the workflow already has a node "${id}"`)
  const repositories = [...new Set(o.repositories ?? [])]
  const unknown = repositories.filter(k => !(k in w.repositories))
  if (unknown.length) fail('template-binding', `binding${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not declared by workflow ${w.id || '(this workflow)'} (declared: ${Object.keys(w.repositories).join(', ') || 'none'}); instantiation never adds access`)
  for (const n of [...(o.after ?? []), ...(o.before ?? [])]) if (!(n in w.nodes)) fail('node-unknown', `node "${n}" is not in the workflow`)
  const node: WorkflowNode = {
    type: t.type, name: t.name, description: t.description, repositories,
    ...(t.appearance && (t.appearance.icon || t.appearance.color) ? { appearance: { ...t.appearance } } : {}),
    // A delegate template's target (p10), as the template states it.
    ...(t.type === 'delegate' && t.target?.workflow ? { workflow: t.target.workflow } : {}),
    ...(t.type === 'delegate' && t.target?.project ? { project: t.target.project } : {}),
    ...(t.type === 'delegate' && t.target?.accepts ? { accepts: t.target.accepts } : {}),
    template: { id: t.id, revision: t.revision, expectation: t.expectation },
    ...(() => { const own = (t.expectations ?? []).filter(x => !(o.expect ?? []).some(y => y.key === x.key)); const all = [...own, ...(o.expect ?? [])]; return all.length ? { expectations: all.map(x => ({ ...x })) } : {} })(),
    ...(t.example ? { example: true } : {}),
    ...(t.knowledge?.length ? { knowledge: structuredClone(t.knowledge) } : {}),
    ...(t.guide?.trim() ? { guide: t.guide } : {}),
  }
  const next = structuredClone(w)
  next.nodes[id] = node
  for (const a of o.after ?? []) next.edges.push({ from: a, to: id })
  for (const b of o.before ?? []) next.edges.push({ from: id, to: b })
  // Inserted between two nodes that were directly connected: the direct
  // edge would bypass the new node, so it goes.
  for (const a of o.after ?? []) for (const b of o.before ?? []) next.edges = next.edges.filter(e => !(e.from === a && e.to === b))
  return { workflow: next, node: id }
}
