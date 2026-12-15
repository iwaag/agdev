// Shared workflows and fragments (general_workflow p1, docs/shared-workflows.md).
//
// A shared workflow is a whole workflow that does not belong to a project: it
// lives in the owner's catalog (workflows/<id>.yaml) and a project refers to it;
// a run of it is given a definition materialized for the project at creation.
// A fragment (workflows/fragments/<id>.yaml) is a part of a graph with one entry
// and one exit, put into a workflow or a run at a position.
//
// Both are the body of an ag.workflow.v2 definition without repositories and
// execution (those are the project's), with a revision, a scope and an origin. A
// node is written out, names a node template of the catalog (`template: <id>`,
// with optional overrides), names the system node (`system: workflow__talk`), or
// stands for a fragment (`fragment: <id>`). This module parses, checks and
// materializes; reading and writing the catalog is server/sharedWorkflows.ts.
import { SERVES_WHEN_MAX, type Serves, FRAGMENT_NODE_TYPE, ID_PATTERN, positionSpecOf, type PositionSpec, normalizeRepoPath, workflowFromData, WORKFLOW_SCHEMA, type Edge, type RepositoryBinding, type SharedProvenance, type SharedReference, type Workflow, type WorkflowNode } from './model.ts'
import { validateWorkflow } from './validate.ts'
import { WORKFLOW_TALK, workflowTalkNode } from './workflowTalk.ts'
import type { TemplateContent } from './nodeCatalog.ts'

export const SHARED_WORKFLOW_SCHEMA = 'ag.shared-workflow.v1'
export const SHARED_DIR = 'workflows'
export const FRAGMENTS_DIR = 'workflows/fragments'
// A shared workflow's file name in a project's list: it cannot collide with a
// file of devdocs/workflows (WORKFLOW_FILE starts with a letter or digit and has no ':').
export const SHARED_FILE_PREFIX = 'shared:'
export const sharedFileOf = (id: string) => `${SHARED_FILE_PREFIX}${id}`
export const sharedIdOf = (file: string): string | null => file.startsWith(SHARED_FILE_PREFIX) ? file.slice(SHARED_FILE_PREFIX.length) : null
export const SCOPES = ['every-project', 'on-reference'] as const
export type Scope = typeof SCOPES[number]

// workflow_oriented p3 ex2: where a workflow comes from, a list of what it stands on. A person's
// own words (wish) are a full origin, of the same rank as a braindump; only what came from below
// (runs, an agent's proposal) and that no person has taken is marked (markOf).
export const ORIGIN_KINDS = ['wish', 'braindump', 'runs', 'agent', 'external'] as const
export type OriginKind = typeof ORIGIN_KINDS[number]
// `said`: <conversation>#<message>, <project>/<workflow>/<run> (its request), or the person's words
// given at the save (then they are their own quote). `review`: the approved round that took it.
// On a child's reading (portable only) the texts are withheld: the kinds stay.
export interface WishOrigin { kind: 'wish'; by: string; said?: string; quote?: string; review?: string; at?: string; withheld?: true }
export interface BraindumpOrigin { kind: 'braindump'; braindump?: string; passage?: string; note?: string; withheld?: true }
export interface RunsOrigin { kind: 'runs'; sequence?: string[]; runs?: number; projects?: string[]; note?: string; withheld?: true }
export interface AgentOrigin { kind: 'agent'; by: string; run?: string; note?: string; withheld?: true }
// general_workflow p5: a workflow or fragment adopted from another owner's published example
// (workflow-examples/ of their public catalog): where it came from. The importer's own revisions
// keep it; a later adoption of an upstream change names the new commit and revision.
export interface ExternalOrigin { kind: 'external'; repository: string; commit: string; id: string; revision: number; adapted?: boolean; by?: string; at?: string }
export type SharedOrigin = WishOrigin | BraindumpOrigin | RunsOrigin | AgentOrigin | ExternalOrigin
// A braindump entry as the store keeps it (the old `grounds` entry).
export interface SharedGround { braindump: string; passage: string; note?: string }
export const braindumpsOf = (d: { origin: SharedOrigin[] }): SharedGround[] => d.origin.filter((o): o is BraindumpOrigin => o.kind === 'braindump' && !!o.braindump).map(o => ({ braindump: o.braindump!, passage: o.passage ?? '', ...(o.note ? { note: o.note } : {}) }))
export const externalOf = (d: { origin: SharedOrigin[] }): ExternalOrigin | undefined => d.origin.find((o): o is ExternalOrigin => o.kind === 'external')
export const wishesOf = (d: { origin: SharedOrigin[] }): WishOrigin[] => d.origin.filter((o): o is WishOrigin => o.kind === 'wish')
// Marked: from below and not yet taken by a person — no wish, no braindump, no external.
export type Mark = 'runs' | 'agent' | 'unrecorded'
export function markOf(d: { origin: SharedOrigin[]; path?: string }): Mark | null {
  if (d.path === '(built-in freework)') return null
  if (d.origin.some(o => o.kind === 'wish' || o.kind === 'braindump' || o.kind === 'external')) return null
  return d.origin.some(o => o.kind === 'runs') ? 'runs' : d.origin.some(o => o.kind === 'agent') ? 'agent' : 'unrecorded'
}
export const MARK_WORDS: Record<Mark, string> = { runs: 'from runs, not yet taken by a person', agent: 'an agent\'s proposal, not yet taken by a person', unrecorded: 'its origin is not recorded' }
// A `said` that names something the service can read: a conversation's message or a run's request.
export function saidRef(said: string | undefined): { conv: string; message: number } | { project: string; workflow: string; run: string } | null {
  if (!said) return null
  const c = /^([A-Za-z0-9][A-Za-z0-9_.-]*)#(\d+)$/.exec(said.trim())
  if (c) return { conv: c[1], message: Number(c[2]) }
  const r = /^([a-z0-9][a-z0-9_.-]*)\/([a-z0-9][a-z0-9_.-]*)\/(run-[a-z0-9][a-z0-9_.-]*)$/.exec(said.trim())
  return r ? { project: r[1], workflow: r[2], run: r[3] } : null
}
// One line per entry, for the CLI and the pages (texts shortened).
export function originLine(o: SharedOrigin): string {
  const cut = (t: string | undefined, n = 90) => !t ? '' : t.length > n ? `${t.slice(0, n)}…` : t
  if ('withheld' in o && o.withheld) return `${o.kind}${o.kind === 'wish' || o.kind === 'agent' ? ` (${o.by})` : ''} — the texts stay with the provider`
  switch (o.kind) {
    case 'wish': return `wish of ${o.by}${o.said ? `: ${saidRef(o.said) ? o.said : o.said.startsWith('#/') ? `saved in ${o.said}` : `"${cut(o.said)}"`}` : ''}${o.quote ? ` — "${cut(o.quote)}"` : ''}${o.review ? ` (taken in ${o.review})` : ''}`
    case 'braindump': return `braindump ${o.braindump}: "${cut(o.passage)}"${o.note ? ` — ${cut(o.note, 60)}` : ''}`
    case 'runs': return `from runs${o.runs ? `: ${o.runs} runs` : ''}${o.projects?.length ? ` of ${o.projects.length} projects` : ''}${o.sequence?.length ? ` (${o.sequence.join(' → ')})` : ''}${o.note ? ` — ${cut(o.note, 60)}` : ''}`
    case 'agent': return `an agent's proposal (${o.by}${o.run ? `, ${o.run}` : ''})${o.note ? ` — ${cut(o.note, 60)}` : ''}`
    case 'external': return `imported from ${o.repository} (${o.id} r${o.revision} at ${o.commit.slice(0, 7)})${o.adapted ? ', adapted' : ''}`
  }
}
// What a child is given (portable only): kinds, and who, never the texts.
export function portableOrigin(list: SharedOrigin[]): SharedOrigin[] {
  return list.map(o => o.kind === 'external' ? o : o.kind === 'wish' ? { kind: 'wish', by: o.by, withheld: true } : o.kind === 'agent' ? { kind: 'agent', by: o.by, withheld: true } : o.kind === 'runs' ? { kind: 'runs', ...(o.runs ? { runs: o.runs } : {}), ...(o.projects ? { projects: o.projects } : {}), withheld: true } : { kind: 'braindump', withheld: true })
}
// general_workflow p2: what differs per project inside the texts. `{{name}}` in the
// intent, node names and descriptions is replaced at materialization; `{{project}}`
// (the project's id) and `{{project.name}}` are always there.
export interface SharedParameter { description: string; required?: boolean; default?: string }
export const BUILTIN_PARAMETERS = ['project', 'project.name'] as const
// What a shared workflow may say of its execution: traits true in every project.
export const SHARED_EXECUTION_KEYS = ['lane', 'session'] as const
export interface SharedDef {
  kind: 'workflow' | 'fragment'
  schema: string
  id: string
  name: string
  revision: number
  scope: Scope // fragments: on-reference (they are put in, never listed as workflows)
  origin: SharedOrigin[] // workflow_oriented p3 ex2: what it stands on (empty: not recorded)
  intent: string
  serves?: Serves // workflow_oriented p1: required (serves.when) of a shared workflow and of a fragment
  documentation?: Record<string, unknown>
  intake?: Record<string, unknown>
  nodes: Record<string, Record<string, unknown>>
  edges: Edge[]
  entry?: string // fragments
  exit?: string
  // general_workflow p2: parameters, the workflow's own guides (guides of other
  // projects, e.g. publisher:agent/source-change.md) and execution traits (lane, session).
  parameters?: Record<string, SharedParameter>
  guides?: string[]
  execution?: { lane?: string; session?: string }
  path: string // in the catalog (or the area)
  text?: string // general_workflow p4: the file as stored (not on a cluster reading: it holds the origin's texts)
}
export interface SharedIssue { path: string; message: string }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// The file as data (YAML already parsed) → a definition and its shape problems.
export function sharedFromData(raw: unknown, kind: SharedDef['kind'], path: string): { def: SharedDef; issues: SharedIssue[] } {
  const issues: SharedIssue[] = []
  const bad = (p: string, message: string) => issues.push({ path: `${path}: ${p}`, message })
  const r = isRecord(raw) ? raw : (bad('$', 'top level must be a mapping'), {} as Record<string, unknown>)
  const str = (k: string) => (typeof r[k] === 'string' ? r[k] as string : (r[k] !== undefined && r[k] !== null && bad(k, 'expected text'), ''))
  const def: SharedDef = {
    kind, schema: str('schema'), id: str('id'), name: str('name'), revision: typeof r.revision === 'number' ? r.revision : 0,
    scope: kind === 'fragment' ? 'on-reference' : (r.scope as Scope), origin: [], intent: str('intent'),
    nodes: {}, edges: [], path,
  }
  if (def.schema !== SHARED_WORKFLOW_SCHEMA) bad('schema', `expected ${SHARED_WORKFLOW_SCHEMA}`)
  if (!ID_PATTERN.test(def.id)) bad('id', `must match ${ID_PATTERN.source}`)
  const expected = path.split('/').pop()!.replace(/\.ya?ml$/, '')
  if (def.id && def.id !== expected) bad('id', `"${def.id}" is not the file name (${expected})`)
  if (!Number.isInteger(def.revision) || def.revision < 1) bad('revision', 'expected a positive integer (1 for a new one; one more for every change)')
  if (kind === 'workflow' && !(SCOPES as readonly string[]).includes(r.scope as string)) bad('scope', `expected ${SCOPES.join(' or ')}`)
  if ('repositories' in r) bad('repositories', 'are the project\'s: a project gives them in project.yaml workflows.shared, or they are resolved from its workflows')
  if (r.execution !== undefined && r.execution !== null) {
    if (!isRecord(r.execution)) bad('execution', `expected a mapping of ${SHARED_EXECUTION_KEYS.join(', ')}`)
    else {
      const ex: NonNullable<SharedDef['execution']> = {}
      for (const [k, v] of Object.entries(r.execution)) {
        if (!(SHARED_EXECUTION_KEYS as readonly string[]).includes(k)) { bad(`execution.${k}`, `a shared workflow states only ${SHARED_EXECUTION_KEYS.join(' and ')} (true in every project); agent, profile, node and guides are the project's (guides of the workflow itself: top-level guides)`); continue }
        if (typeof v !== 'string') { bad(`execution.${k}`, 'expected text'); continue }
        if (v) ex[k as 'lane' | 'session'] = v
      }
      if (Object.keys(ex).length) def.execution = ex
    }
  }
  if (r.guides !== undefined && r.guides !== null) {
    if (!Array.isArray(r.guides) || r.guides.some(g => typeof g !== 'string' || !g)) bad('guides', 'expected a list of guide paths (<project>:<path> for another project\'s)')
    else if (r.guides.length) def.guides = r.guides as string[]
  }
  if (r.parameters !== undefined && r.parameters !== null) {
    if (!isRecord(r.parameters)) bad('parameters', 'expected a mapping of {description, required?, default?}')
    else {
      def.parameters = {}
      for (const [k, v] of Object.entries(r.parameters)) {
        if (!PARAM_NAME.test(k) || (BUILTIN_PARAMETERS as readonly string[]).includes(k)) { bad(`parameters.${k}`, `a parameter name matches ${PARAM_NAME.source} and is not ${BUILTIN_PARAMETERS.join(' or ')}`); continue }
        if (!isRecord(v) || typeof v.description !== 'string' || !v.description) { bad(`parameters.${k}`, 'expected {description, required?, default?}'); continue }
        const prm: SharedParameter = { description: v.description }
        if (v.required === true) prm.required = true
        if (v.default !== undefined && v.default !== null) { if (typeof v.default !== 'string') bad(`parameters.${k}.default`, 'expected text'); else prm.default = v.default }
        def.parameters[k] = prm
      }
    }
  }
  if (r.grounds !== undefined && r.grounds !== null) bad('grounds', 'is now origin: a list of what it stands on ({kind: braindump, braindump, passage, note?}, {kind: wish, by, said, quote?}, {kind: runs, …}, {kind: agent, by, …}, {kind: external, …}; docs/shared-workflows.md *Where a workflow comes from*)')
  if (r.origin !== undefined && r.origin !== null) {
    const list = Array.isArray(r.origin) ? r.origin : (bad('origin', 'expected a list of {kind, …} (wish, braindump, runs, agent, external)'), [])
    list.forEach((o: unknown, i: number) => {
      const at = `origin[${i}]`
      if (!isRecord(o) || !(ORIGIN_KINDS as readonly string[]).includes(o.kind as string)) { bad(at, `expected {kind: ${ORIGIN_KINDS.join(' | ')}, …}`); return }
      const t = (k: string) => typeof o[k] === 'string' && (o[k] as string).trim() ? (o[k] as string) : undefined
      const opt = (k: string) => (t(k) ? { [k]: t(k) } : {})
      switch (o.kind) {
        case 'wish':
          if (!t('by')) { bad(at, 'a wish names whose words it is (by)'); return }
          if (!t('said') && !t('quote')) { bad(at, 'a wish says where it was said (said: <conversation>#<message> | <project>/<workflow>/<run> | the words given at the save), or quotes it'); return }
          def.origin.push({ kind: 'wish', by: t('by')!, ...opt('said'), ...opt('quote'), ...opt('review'), ...opt('at') }); return
        case 'braindump':
          if (!t('braindump') || !t('passage')) { bad(at, 'expected {kind: braindump, braindump, passage, note?}'); return }
          def.origin.push({ kind: 'braindump', braindump: t('braindump')!, passage: t('passage')!, ...opt('note') }); return
        case 'runs': {
          const seq = Array.isArray(o.sequence) && o.sequence.every(x => typeof x === 'string') ? o.sequence as string[] : undefined
          const projects = Array.isArray(o.projects) && o.projects.every(x => typeof x === 'string') ? o.projects as string[] : undefined
          def.origin.push({ kind: 'runs', ...(seq?.length ? { sequence: seq } : {}), ...(typeof o.runs === 'number' ? { runs: o.runs } : {}), ...(projects?.length ? { projects } : {}), ...opt('note') }); return
        }
        case 'agent':
          if (!t('by')) { bad(at, 'an agent\'s proposal names the agent (by)'); return }
          def.origin.push({ kind: 'agent', by: t('by')!, ...opt('run'), ...opt('note') }); return
        case 'external':
          if (typeof o.repository !== 'string' || typeof o.commit !== 'string' || typeof o.id !== 'string' || typeof o.revision !== 'number') { bad(at, 'expected {kind: external, repository, commit, id, revision} (an adopted published example)'); return }
          def.origin.push({ kind: 'external', repository: o.repository, commit: o.commit, id: o.id, revision: o.revision, ...(o.adapted === true ? { adapted: true } : {}), ...opt('by'), ...opt('at') })
      }
    })
  }
  if (isRecord(r.documentation)) def.documentation = r.documentation
  // workflow_oriented p1: which desires it is for, in the words of a request.
  if (r.serves !== undefined && r.serves !== null && !isRecord(r.serves)) bad('serves', 'expected {when, not?, needs?}')
  else {
    const sv = (r.serves ?? {}) as Record<string, unknown>
    for (const k of ['when', 'not', 'needs']) if (sv[k] !== undefined && sv[k] !== null && typeof sv[k] !== 'string') bad(`serves.${k}`, 'expected text')
    const t = (k: string) => (typeof sv[k] === 'string' ? (sv[k] as string).trim() : '')
    if (!t('when')) bad('serves.when', `a shared ${kind} says what it serves: serves.when, one or two sentences in the words of a request (which desires it is for)`)
    else if (t('when').length > SERVES_WHEN_MAX) bad('serves.when', `${t('when').length} characters; ${SERVES_WHEN_MAX} at most (one or two sentences)`)
    if (t('when')) def.serves = { when: t('when'), ...(t('not') ? { not: t('not') } : {}), ...(t('needs') ? { needs: t('needs') } : {}) }
  }
  if (isRecord(r.intake)) def.intake = r.intake
  if (!isRecord(r.nodes) || !Object.keys(r.nodes).length) bad('nodes', 'expected a mapping of nodes')
  else for (const [id, n] of Object.entries(r.nodes)) {
    if (!ID_PATTERN.test(id)) bad(`nodes.${id}`, `node id must match ${ID_PATTERN.source}`)
    if (!isRecord(n)) { bad(`nodes.${id}`, 'expected a mapping (a node, {template: <id>}, {system: workflow__talk} or {fragment: <id>})'); continue }
    const forms = ['template', 'system', 'fragment'].filter(k => k in n)
    if (forms.length > 1) bad(`nodes.${id}`, `names ${forms.join(' and ')}; one at most`)
    if ('fragment' in n) positionSpecOf(n, message => bad(`nodes.${id}`, message))
    if ('system' in n && n.system !== WORKFLOW_TALK) bad(`nodes.${id}.system`, `the only system node is ${WORKFLOW_TALK}`)
    if (!forms.length && typeof n.type !== 'string') bad(`nodes.${id}`, 'a node written out needs its type')
    def.nodes[id] = n
  }
  if (r.edges !== undefined && r.edges !== null) {
    if (!Array.isArray(r.edges)) bad('edges', 'expected a list of {from, to}')
    else r.edges.forEach((e, i) => {
      if (!isRecord(e) || typeof e.from !== 'string' || typeof e.to !== 'string') { bad(`edges[${i}]`, 'expected {from, to}'); return }
      if (!(e.from in def.nodes) || !(e.to in def.nodes)) bad(`edges[${i}]`, `${e.from} → ${e.to} names a node that is not in nodes`)
      def.edges.push({ from: e.from, to: e.to })
    })
  }
  if (kind === 'fragment') {
    def.entry = typeof r.entry === 'string' ? r.entry : ''
    def.exit = typeof r.exit === 'string' ? r.exit : ''
    if (!def.entry || !(def.entry in def.nodes)) bad('entry', 'a fragment names its entry node (one of its nodes)')
    if (!def.exit || !(def.exit in def.nodes)) bad('exit', 'a fragment names its exit node (one of its nodes)')
    if (def.entry && def.edges.some(e => e.to === def.entry)) bad('entry', `${def.entry} has an incoming edge inside the fragment`)
    if (def.exit && def.edges.some(e => e.from === def.exit)) bad('exit', `${def.exit} has an outgoing edge inside the fragment`)
  } else {
    if (!def.name) bad('name', 'a shared workflow has a name')
    if (!def.intent) bad('intent', 'a shared workflow has an intent')
    if (!def.documentation) bad('documentation', 'a shared workflow declares documentation (as an ag.workflow.v2 definition does)')
  }
  for (const name of placeholdersIn(def)) if (!(BUILTIN_PARAMETERS as readonly string[]).includes(name) && !def.parameters?.[name]) bad(`{{${name}}}`, kind === 'fragment' ? `a fragment knows only ${BUILTIN_PARAMETERS.map(x => `{{${x}}}`).join(' and ')}` : `names a parameter the file does not declare (parameters.${name})`)
  return { def, issues }
}

const PARAM_NAME = /^[a-z][a-z0-9_]{0,31}$/
const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_.]*)\s*\}\}/g
// The placeholders a definition's texts use.
export function placeholdersIn(def: Pick<SharedDef, 'intent' | 'nodes'> & { serves?: Serves }): string[] {
  const out = new Set<string>()
  const scan = (t: unknown) => { if (typeof t === 'string') for (const m of t.matchAll(PLACEHOLDER)) out.add(m[1]) }
  scan(def.intent)
  scan(def.serves?.when); scan(def.serves?.not); scan(def.serves?.needs)
  const node = (n: Record<string, unknown>) => { scan(n.name); scan(n.description); scan(n.note); scan(n.guide) }
  for (const n of Object.values(def.nodes)) {
    node(n)
    // general_workflow p3: the texts a position gives the fragment's nodes.
    for (const k of ['with', 'replace'] as const) if (isRecord(n[k])) for (const o of Object.values(n[k] as Record<string, unknown>)) if (isRecord(o)) node(o)
  }
  return [...out]
}
// `{{name}}` → its value; a name without a value stays as written (the caller
// reports it). Values may themselves use {{project}} and {{project.name}}.
export function substitute(text: string, values: Record<string, string>): string {
  return text.replace(PLACEHOLDER, (all, name: string) => (name in values ? values[name].replace(PLACEHOLDER, (a2, n2: string) => (n2 in values && (BUILTIN_PARAMETERS as readonly string[]).includes(n2) ? values[n2] : a2)) : all))
}
export function substituteServes(sv: Serves, values: Record<string, string>): Serves {
  return { when: substitute(sv.when, values), ...(sv.not ? { not: substitute(sv.not, values) } : {}), ...(sv.needs ? { needs: substitute(sv.needs, values) } : {}) }
}
export interface ProjectIdentity { id: string; name: string }
// The values a project gives a shared workflow's parameters: its reference's
// `with`, then the defaults; the built-ins from the project. Problems: a required
// parameter without a value, a value for a parameter the workflow does not have.
export function parameterValues(def: SharedDef, project: ProjectIdentity, given: Record<string, string> = {}): { values: Record<string, string>; problems: string[] } {
  const values: Record<string, string> = { project: project.id, 'project.name': project.name || project.id }
  const problems: string[] = []
  for (const [k, p] of Object.entries(def.parameters ?? {})) {
    if (k in given) values[k] = given[k]
    else if (p.default !== undefined) values[k] = p.default
    else if (p.required) problems.push(`parameter ${k} (${p.description}) is required and project.yaml workflows.shared gives it no value (with: {${k}: …})`)
    else values[k] = ''
  }
  for (const k of Object.keys(given)) if (!def.parameters?.[k]) problems.push(`project.yaml workflows.shared gives ${def.id} a value for "${k}", which it has no parameter of`)
  return { values, problems }
}

// What expansion needs from the catalog: templates by id and fragments by id.
export type TemplateSource = Pick<import('./nodeCatalog.ts').NodeTemplate, 'id' | 'revision'> & TemplateContent
export interface Library { templates: Map<string, TemplateSource>; fragments: Map<string, SharedDef> }

// A template into a node, as instantiate does (shared/nodeCatalog.ts), with the
// overrides a shared file may give it.
function templateNode(t: TemplateSource, spec: Record<string, unknown>): WorkflowNode {
  const node: WorkflowNode = {
    type: t.type, name: t.name, description: t.description, repositories: [],
    ...(t.appearance && (t.appearance.icon || t.appearance.color) ? { appearance: { ...t.appearance } } : {}),
    ...(t.type === 'delegate' && t.target?.workflow ? { workflow: t.target.workflow } : {}),
    ...(t.type === 'delegate' && t.target?.project ? { project: t.target.project } : {}),
    ...(t.type === 'delegate' && t.target?.accepts ? { accepts: t.target.accepts } : {}),
    template: { id: t.id, revision: t.revision, expectation: t.expectation },
    ...(t.expectations?.length ? { expectations: t.expectations.map(x => ({ ...x })) } : {}),
    ...(t.example ? { example: true } : {}),
    ...(t.knowledge?.length ? { knowledge: structuredClone(t.knowledge) } : {}),
    ...(t.guide?.trim() ? { guide: t.guide } : {}),
  }
  const over = writtenNode({ type: node.type, ...spec, template: undefined })
  if (typeof spec.name === 'string') node.name = over.name
  if (typeof spec.description === 'string') node.description = over.description
  if (Array.isArray(spec.repositories)) node.repositories = over.repositories
  if (typeof spec.confirms === 'string') node.confirms = over.confirms
  if (typeof spec.activity === 'string') node.activity = over.activity
  if (Array.isArray(spec.expectations)) node.expectations = over.expectations
  if (typeof spec.guide === 'string') { if (over.guide) node.guide = over.guide; else delete node.guide }
  return node
}
// A node written out, read as an ag.workflow.v2 node.
function writtenNode(n: Record<string, unknown>): WorkflowNode {
  const { template: _t, system: _s, fragment: _f, ...rest } = n
  return workflowFromData({ nodes: { x: { repositories: [], ...rest } } }).workflow.nodes.x
}

// general_workflow p3 (docs/shared-workflows.md *A fragment specialized at its position*).
type Expanded = { nodes: Record<string, WorkflowNode>; edges: Edge[]; entry: string; exit: string }
// A node as a shared file writes it: a template by id (with overrides), the system node, or written out.
export function nodeOfSpec(spec: Record<string, unknown>, lib: Library, problem: (m: string) => void): WorkflowNode | null {
  if (typeof spec.template === 'string') {
    const t = lib.templates.get(spec.template)
    if (!t) { problem(`names node template "${spec.template}", which the catalog does not have`); return null }
    return templateNode(t, spec)
  }
  if (spec.system === WORKFLOW_TALK) {
    const n = workflowTalkNode()
    if (typeof spec.note === 'string' && spec.note.trim()) n.description = `${n.description}\n${spec.note.trim()}`
    return n
  }
  if (typeof spec.type !== 'string') { problem('a node written out needs its type'); return null }
  return writtenNode(spec)
}
// The fragment's expanded nodes (by their ids in the fragment) changed as the position
// says: `with` changes texts, `replace` puts a node of the workflow's own at that place
// (keeping the edges), `omit` takes a node out and joins its neighbours. The entry and
// the exit may be replaced, not omitted.
export function specialize(inner: Expanded, spec: PositionSpec, lib: Library, problems: string[], where: string): Expanded {
  const known = (k: string, what: string) => { if (k in inner.nodes) return true; problems.push(`${where}: ${what} ${k}, which the fragment does not have (${Object.keys(inner.nodes).join(', ')})`); return false }
  for (const [k, o] of Object.entries(spec.with ?? {})) {
    if (!known(k, 'with names')) continue
    const n = inner.nodes[k]
    const over = writtenNode({ type: n.type, name: n.name, description: n.description, ...o })
    if (typeof o.name === 'string') n.name = over.name
    if (typeof o.description === 'string') n.description = over.description
    if (Array.isArray(o.repositories)) n.repositories = over.repositories
    if (typeof o.confirms === 'string') n.confirms = over.confirms || undefined
    if (Array.isArray(o.expectations)) n.expectations = over.expectations
    if (typeof o.guide === 'string') { if (over.guide) n.guide = over.guide; else delete n.guide }
  }
  for (const [k, o] of Object.entries(spec.replace ?? {})) {
    if (!known(k, 'replace names')) continue
    const n = nodeOfSpec(o, lib, m => problems.push(`${where}: replace.${k}: ${m}`))
    if (n) inner.nodes[k] = n
  }
  for (const k of spec.omit ?? []) {
    if (!known(k, 'omit names')) continue
    if (k === inner.entry || k === inner.exit) { problems.push(`${where}: omit names ${k}, the fragment's ${k === inner.entry ? 'entry' : 'exit'}; the entry and the exit can be replaced, not omitted`); continue }
    const into = inner.edges.filter(e => e.to === k).map(e => e.from), out = inner.edges.filter(e => e.from === k).map(e => e.to)
    delete inner.nodes[k]
    const seen = new Set<string>()
    inner.edges = [...inner.edges.filter(e => e.from !== k && e.to !== k), ...into.flatMap(a => out.map(b => ({ from: a, to: b })))].filter(e => { const x = `${e.from}\0${e.to}`; if (seen.has(x)) return false; seen.add(x); return true })
  }
  return inner
}
// The provenance a specialized position adds to each of its nodes.
function ownOf(n: WorkflowNode | undefined, spec: PositionSpec | undefined, k: string): Partial<NonNullable<WorkflowNode['fragment']>> {
  if (!spec) return n?.fragment?.own ? { own: n.fragment.own, ...(n.fragment.specialized ? { specialized: n.fragment.specialized } : {}) } : {}
  const specialized = Object.fromEntries((['with', 'replace', 'omit'] as const).flatMap(x => { const v = x === 'omit' ? spec.omit : Object.keys(spec[x] ?? {}); return v?.length ? [[x, [...v]]] : [] }))
  return { ...(spec.replace?.[k] ? { own: 'replace' as const } : spec.with?.[k] ? { own: 'with' as const } : {}), specialized }
}

// The nodes and edges of a definition with every template, system node and
// fragment expanded. Fragment nodes keep their own ids; one already taken gets a
// suffix. Edges to a fragment position go to its entry, edges from it leave its exit.
export function expandGraph(def: SharedDef, lib: Library, problems: string[], stack: string[] = []): { nodes: Record<string, WorkflowNode>; edges: Edge[]; entry?: string; exit?: string } {
  const nodes: Record<string, WorkflowNode> = {}
  const renamed = new Map<string, { entry: string; exit: string }>()
  let edges: Edge[] = []
  for (const [id, spec] of Object.entries(def.nodes)) {
    if (typeof spec.fragment === 'string') {
      const f = lib.fragments.get(spec.fragment)
      if (!f) { problems.push(`${def.path}: node ${id} names fragment "${spec.fragment}", which the catalog does not have`); continue }
      // general_workflow p2: a fragment may hold a fragment, without a cycle.
      if (stack.includes(f.id) || (def.kind === 'fragment' && f.id === def.id)) { problems.push(`${def.path}: fragment ${[...stack, f.id].join(' → ')} contains itself`); continue }
      const inner = expandGraph(f, lib, problems, [...stack, ...(def.kind === 'fragment' && !stack.length ? [def.id] : []), f.id])
      if (!inner.entry || !inner.exit) continue
      // general_workflow p3: what is this workflow's own inside the fragment.
      const pspec = positionSpecOf(spec, m => problems.push(`${def.path}: node ${id}: ${m}`))
      if (pspec) specialize(inner as Expanded, pspec, lib, problems, `${def.path}: node ${id} (fragment ${f.id})`)
      const map = new Map<string, string>()
      for (const k of Object.keys(inner.nodes)) { let n = k; for (let i = 2; n in nodes || n in def.nodes && n !== id; i++) n = `${k}-${i}`; map.set(k, n); nodes[n] = inner.nodes[k] }
      edges.push(...inner.edges.map(e => ({ from: map.get(e.from)!, to: map.get(e.to)! })))
      const entry = map.get(inner.entry)!, exit = map.get(inner.exit)!
      for (const [k, n] of map) nodes[n].fragment = { id: f.id, revision: f.revision, at: id, ...(n === entry ? { entry: true } : {}), ...(n === exit ? { exit: true } : {}), ...ownOf(inner.nodes[k], pspec, k) }
      renamed.set(id, { entry, exit })
      continue
    }
    if (typeof spec.template === 'string') {
      const t = lib.templates.get(spec.template)
      if (!t) { problems.push(`${def.path}: node ${id} names node template "${spec.template}", which the catalog does not have`); continue }
      nodes[id] = templateNode(t, spec)
      continue
    }
    if (spec.system === WORKFLOW_TALK) {
      const n = workflowTalkNode()
      if (typeof spec.note === 'string' && spec.note.trim()) n.description = `${n.description}\n${spec.note.trim()}`
      nodes[id] = n
      continue
    }
    nodes[id] = writtenNode(spec)
  }
  for (const e of def.edges) edges.push({ from: renamed.get(e.from)?.exit ?? e.from, to: renamed.get(e.to)?.entry ?? e.to })
  edges = edges.filter(e => e.from in nodes && e.to in nodes)
  const at = (x?: string) => (x ? renamed.get(x)?.entry ?? x : undefined)
  const entry = at(def.entry), exit = def.exit ? renamed.get(def.exit)?.exit ?? def.exit : undefined
  return { nodes, edges, entry: entry && entry in nodes ? entry : undefined, exit: exit && exit in nodes ? exit : undefined }
}

// general_workflow p2: a node of a shared workflow binds the project's repositories.
// One that names none binds all of them; `project` names the project root (the
// binding of path .) when the project has no binding of that key. Review, talk and
// delegate nodes do no work in repositories and keep what they name.
function bindNodes(nodes: Record<string, WorkflowNode>, repositories: Record<string, RepositoryBinding>) {
  const keys = Object.keys(repositories)
  const root = keys.find(k => normalizeRepoPath(repositories[k].path) === '.')
  for (const n of Object.values(nodes)) {
    if (!n.repositories.length) { if (n.type === 'do' || n.type === 'study') n.repositories = [...keys]; continue }
    n.repositories = [...new Set(n.repositories.map(r => (r in repositories ? r : r === 'project' && root ? root : r)))]
  }
}
function substituteNodes(nodes: Record<string, WorkflowNode>, values: Record<string, string>) {
  for (const n of Object.values(nodes)) { n.name = substitute(n.name, values); n.description = substitute(n.description, values); if (n.guide) n.guide = substitute(n.guide, values) }
}

export interface ProjectSettings { repositories: Record<string, RepositoryBinding>; execution: Workflow['execution']; values?: Record<string, string> }

// The execution of a project's run of a shared workflow: the project's (resolved),
// the workflow's traits and guides, then what the reference says (it wins); guides
// add up: the workflow's, then the reference's.
export function mergeExecution(resolved: Workflow['execution'], def: Pick<SharedDef, 'execution' | 'guides'>, ref?: SharedReference['execution']): Workflow['execution'] {
  const ex: Workflow['execution'] = { ...structuredClone(resolved), ...(def.execution ?? {}) }
  ex.guides = [...(def.guides ?? [])]
  if (ref) for (const [k, v] of Object.entries(ref)) { if (k === 'guides') continue; if (typeof v === 'string') (ex as Record<string, unknown>)[k] = v }
  ex.guides = [...new Set([...ex.guides, ...(ref?.guides ?? resolved.guides ?? [])])]
  return ex
}

// A shared workflow + a project's settings → an ordinary definition. Problems are
// what keeps it from being one (a missing template or fragment, an invalid graph).
export function materialize(def: SharedDef, lib: Library, settings: ProjectSettings, provenance: SharedProvenance): { workflow: Workflow; problems: string[] } {
  const problems: string[] = []
  const g = expandGraph(def, lib, problems)
  const values = settings.values ?? Object.fromEntries([...BUILTIN_PARAMETERS.map(k => [k, `{{${k}}}`]), ...Object.keys(def.parameters ?? {}).map(k => [k, def.parameters![k].default ?? `{{${k}}}`])])
  substituteNodes(g.nodes, values)
  const { workflow: w, issues } = workflowFromData({
    schema: WORKFLOW_SCHEMA, id: def.id, name: substitute(def.name, values), intent: substitute(def.intent, values),
    ...(def.serves ? { serves: substituteServes(def.serves, values) } : {}),
    documentation: def.documentation ?? { policy: 'default' }, intake: def.intake ?? { requests: true },
    repositories: {}, nodes: {}, edges: [],
  })
  for (const i of issues) problems.push(`${def.path}: ${i.path}: ${i.message}`)
  w.repositories = structuredClone(settings.repositories)
  w.execution = structuredClone(settings.execution)
  w.nodes = g.nodes
  w.edges = g.edges
  bindNodes(w.nodes, w.repositories)
  w.shared = { ...provenance }
  for (const i of validateWorkflow(w)) if (i.severity === 'error' && !/^repositor|binding/.test(i.code)) problems.push(`${def.path}: ${i.code}: ${i.message}`)
  return { workflow: w, problems }
}

// The check of a store's files together: shape, references, and that every
// shared workflow materializes into a valid ag.workflow.v2 graph (with empty settings).
export function checkLibrary(defs: SharedDef[], lib: Library): string[] {
  const out: string[] = []
  for (const d of defs) {
    if (d.kind === 'fragment') { const g = expandGraph(d, lib, out); if (!g.entry || !g.exit) out.push(`${d.path}: its entry or exit is not a node after expansion`); continue }
    out.push(...materialize(d, lib, { repositories: {}, execution: { agent: '', profile: '', guides: [] } }, { id: d.id, revision: d.revision, catalog: '' }).problems)
  }
  return [...new Set(out)]
}

// A fragment into a workflow at the position of one node (general_workflow p1:
// agdev core run adjust --fragment <id> --at <node>): that node goes, the fragment's
// nodes come, edges into the position go to the fragment's entry and edges out of
// it leave from its exit. Node ids already taken get a suffix.
export function insertFragment(w: Workflow, fragment: { nodes: Record<string, WorkflowNode>; edges: Edge[]; entry: string; exit: string }, at: string): { workflow: Workflow; added: string[] } {
  if (!(at in w.nodes)) throw new Error(`node "${at}" is not in the workflow`)
  const next = structuredClone(w)
  delete next.nodes[at]
  delete next.layout.nodes[at]
  const map = new Map<string, string>()
  for (const k of Object.keys(fragment.nodes)) { let n = k; for (let i = 2; n in next.nodes; i++) n = `${k}-${i}`; map.set(k, n); next.nodes[n] = structuredClone(fragment.nodes[k]) }
  const entry = map.get(fragment.entry)!, exit = map.get(fragment.exit)!
  next.edges = [
    ...next.edges.filter(e => e.from !== at && e.to !== at),
    ...next.edges.filter(e => e.to === at).map(e => ({ from: e.from, to: entry })),
    ...next.edges.filter(e => e.from === at).map(e => ({ from: exit, to: e.to })),
    ...fragment.edges.map(e => ({ from: map.get(e.from)!, to: map.get(e.to)! })),
  ]
  if (next.groups) for (const g of Object.values(next.groups)) g.members = g.members.filter(m => m !== at)
  return { workflow: next, added: [...map.values()] }
}

// ---- fragments in a project's own workflow (general_workflow p2) -------------------------

// The positions `{fragment: <id>}` of a project's workflow, expanded with the fragments
// of the catalog at their present revisions (and {{project}}, {{project.name}} in their
// texts). Every expanded node carries `fragment: {id, revision, at}`; collapseFragments
// is the reverse, so a save keeps the position. Problems: a fragment the catalog lacks.
export function expandPositions(w: Workflow, lib: Library | null, project: ProjectIdentity, unavailable?: string): { workflow: Workflow; problems: string[]; fragments: { id: string; revision: number; at: string; with?: string[]; replace?: string[]; omit?: string[] }[] } {
  const positions = Object.entries(w.nodes).filter(([, n]) => n.fragment?.position)
  if (!positions.length) return { workflow: w, problems: [], fragments: [] }
  const problems: string[] = []
  const fragments: { id: string; revision: number; at: string; with?: string[]; replace?: string[]; omit?: string[] }[] = []
  const next = structuredClone(w)
  const values = { project: project.id, 'project.name': project.name || project.id }
  for (const [at, pos] of positions) {
    const id = pos.fragment!.id
    const f = lib?.fragments.get(id)
    if (!f) { problems.push(lib ? `node ${at} names fragment "${id}", which the catalog does not have` : `node ${at} names fragment "${id}"; ${unavailable ?? 'the catalog\'s fragments are unavailable'}`); continue }
    const inner = expandGraph(f, lib!, problems, [f.id])
    if (!inner.entry || !inner.exit) { problems.push(`fragment ${id} has no entry or exit after expansion`); continue }
    const spec = pos.fragment!.spec
    if (spec) specialize(inner as Expanded, spec, lib!, problems, `node ${at} (fragment ${id})`)
    substituteNodes(inner.nodes, values)
    const p = next.layout.nodes[at]
    const { workflow: placed, added } = insertFragment(next, { nodes: inner.nodes, edges: inner.edges, entry: inner.entry, exit: inner.exit }, at)
    const order = Object.keys(inner.nodes)
    added.forEach((n, i) => {
      const orig = order[i]
      // general_workflow p4: the entry carries the position's specialization as written, so a
      // collapse (saving, the editor's one card) gives the position back whole.
      placed.nodes[n].fragment = { id: f.id, revision: f.revision, at, ...(orig === inner.entry ? { entry: true, ...(spec ? { spec: structuredClone(spec) } : {}) } : {}), ...(orig === inner.exit ? { exit: true } : {}), ...ownOf(inner.nodes[orig], spec, orig) }
      if (p) placed.layout.nodes[n] = { x: p.x + i * 220, y: p.y }
    })
    Object.assign(next, placed)
    fragments.push({ id: f.id, revision: f.revision, at, ...ownOf(undefined, spec, '').specialized })
  }
  bindNodes(Object.fromEntries(Object.entries(next.nodes).filter(([, n]) => n.fragment && !n.fragment.position)), next.repositories)
  return { workflow: next, problems, fragments }
}

// The reverse, for writing a project's file: the nodes expanded from a position named
// in `positions` go back to `{fragment: <id>}` at that position. Edges into its entry
// go to the position, edges out of its exit leave from it, edges inside it go.
export function collapseFragments(w: Workflow, positions: ReadonlySet<string>): Workflow {
  const inside = (id: string) => { const f = w.nodes[id]?.fragment; return f && !f.position && positions.has(f.at) ? f : undefined }
  if (!Object.keys(w.nodes).some(inside)) return w
  const next = structuredClone(w)
  const placed = new Map<string, { id: string; revision: number; spec?: PositionSpec }>()
  for (const id of Object.keys(w.nodes)) {
    const f = inside(id)
    if (!f) continue
    const had = placed.get(f.at)
    placed.set(f.at, { id: f.id, revision: f.revision, ...(f.entry && f.spec ? { spec: structuredClone(f.spec) } : had?.spec ? { spec: had.spec } : {}) })
    if (f.entry && w.layout.nodes[id] && !next.layout.nodes[f.at]) next.layout.nodes[f.at] = { ...w.layout.nodes[id] }
    delete next.nodes[id]
    if (id !== f.at) delete next.layout.nodes[id]
  }
  for (const [at, f] of placed) next.nodes[at] = { type: FRAGMENT_NODE_TYPE, name: `Fragment ${f.id}`, description: '', repositories: [], fragment: { id: f.id, revision: f.revision, at, position: true, ...(f.spec ? { spec: f.spec } : {}) } }
  const seen = new Set<string>()
  next.edges = w.edges.flatMap(e => {
    const a = inside(e.from), b = inside(e.to)
    if (a && b && a.at === b.at) return []
    if ((a && !a.exit) || (b && !b.entry)) return []
    const edge = { from: a ? a.at : e.from, to: b ? b.at : e.to }
    const k = `${edge.from}\0${edge.to}`
    if (seen.has(k)) return []
    seen.add(k)
    return [edge]
  })
  if (next.groups) for (const g of Object.values(next.groups)) g.members = g.members.filter(m => m in next.nodes)
  return next
}
