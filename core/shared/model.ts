// Definition models shared by the service and the browser. The YAML files are
// the authority; these are the editable projections of their supported fields.
// See docs/contract.md for the file contract.
import type { KnowledgeAttachment, KnowledgeRef } from './knowledge.ts'

export const WORKFLOW_SCHEMA = 'ag.workflow.v2'
export const PROJECT_SCHEMA = 'ag.project.v2'
// `review` (workflow_editor p17, docs/reviews.md): a person's review of
// completed work, prepared by the run's agent and then managed by WFE —
// starting the presentations, the person's decision, cleanup. No agent
// process waits on it.
export const NODE_TYPES = ['study', 'do', 'delegate', 'talk', 'workflow__talk', 'review'] as const
export type NodeType = typeof NODE_TYPES[number]
// workflow_improve p1: workflow__talk specializes consultation to the run's graph.
export const isTalkType = (type: string): boolean => type === 'talk' || type === 'workflow__talk'
// What a node is in a discussion (argue p4, docs/discussions.md *Activities*):
// metadata on an ordinary node type, bound to the discussion's records by
// `agdev core discussion announce|ask|ponder|talk --node`. `talk` is a talk node;
// the others are do nodes. Part of the definition digest and the compiled
// graph, like a delegate's target.
export const ACTIVITIES = ['announce', 'ask', 'ponder', 'talk'] as const
export type Activity = typeof ACTIVITIES[number]
export const activityType = (a: string): NodeType => (a === 'talk' ? 'talk' : 'do')
export const ACCESS_LEVELS = ['readonly', 'editable'] as const
export type Access = typeof ACCESS_LEVELS[number]
export const APPROVAL_KINDS = ['intent', 'definition'] as const
// Where devdocs lives (p4): a directory of the project root repository
// (the default for new projects) or a repository of its own, as a submodule.
export const DEVDOCS_MODES = ['directory', 'submodule'] as const
export type DevdocsMode = typeof DEVDOCS_MODES[number]
// Who decides when plans and reports are written (p5): `default` makes the
// run itself plan, report each node and report the whole (shared/compile.ts);
// `manual` leaves documents to explicit instructions.
export const DOC_POLICIES = ['default', 'manual', 'custom'] as const
export type DocPolicy = typeof DOC_POLICIES[number]
// The three generated documentation steps a policy decides (p8/ex2): the
// plan talk, a report after every authored node, the final report. `default`
// is all three, `manual` none, `custom` declares each (contract.md).
export const DOC_STEPS = ['plan', 'reports', 'final'] as const
export type DocStep = typeof DOC_STEPS[number]
export type DocSteps = Record<DocStep, boolean>
export interface Documentation { policy: string; plan?: boolean; reports?: boolean; final?: boolean }
// The normalized setting of a declaration, or null when it is not a valid
// one (an unknown policy, `custom` without all three, or `default`/`manual`
// with any of them). Validation says which; nothing is reconciled.
export function docSteps(d: Documentation): DocSteps | null {
  const declared = DOC_STEPS.filter(k => d[k] !== undefined)
  if (d.policy === 'default') return declared.length ? null : { plan: true, reports: true, final: true }
  if (d.policy === 'manual') return declared.length ? null : { plan: false, reports: false, final: false }
  if (d.policy === 'custom') return declared.length === DOC_STEPS.length ? { plan: d.plan!, reports: d.reports!, final: d.final! } : null
  return null
}
// How runs of a workflow are executed and requested (p6). `execution` names
// the agent identity, the host's execution profile and project-relative
// guides added to the common workflow contract; credentials stay in host
// configuration. Empty execution values: the host's defaults. `intake`
// says whether the workflow takes requests: `intake.requests` (new files
// declare it), else the older `intake.zulip` key, named after the retired
// Zulip intake (p6) and kept as data: on unless the file opts out with
// `zulip: ""` (fix2); an absent intake, an empty mapping or an absent zulip
// read as requests. Nothing Zulip-specific follows from either.
export const INTAKE_MODES = ['requests'] as const
// cluster_teamwork p4: whether a workflow takes requests (a delegation, a
// submission), independent of their route. `intake.requests` when declared;
// otherwise the historical meaning of `intake.zulip` — requests unless the
// file opted out with `zulip: ""` (that opt-out is never silently opened).
export const acceptsRequests = (w: { intake: { zulip: string; requests?: boolean } }) => w.intake.requests ?? w.intake.zulip === 'requests'
// A talk node may be the run's designated result confirmation (p6): the
// person's confirmation there maps to the result decision (docs/runs.md).
export const CONFIRMS = ['result'] as const
// Who may accept the result of a delegated child run (p10): the parent's
// person (default), or the parent run's agent when the author grants it.
export const DELEGATE_ACCEPTS = ['person', 'parent'] as const
// An installation's stable identity (agdevctl init: <slug>-<12 hex>),
// improve_multinodes p1.
export const INSTANCE_ID = /^[a-z][a-z0-9-]{0,40}-[0-9a-f]{12}$/
export const PROFILE_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/
// An execution node (worker) id (project_migration p7): a logical name, not a host name.
export const NODE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
// A worker lane (project_migration p8, docs/workers.md): a named set of
// extra slots of a worker; `default` is the one slot every worker has.
export const LANE_PATTERN = NODE_PATTERN
export const DEFAULT_LANE = 'default'
// How a run's attempts use harness conversations (agent_session p1):
// `fresh` starts a new session for every attempt from the run's records and
// files; `run` resumes the run's own retained session in each later attempt.
// '' (not declared) is `fresh`. Records stay authoritative either way.
export const SESSION_POLICIES = ['fresh', 'run'] as const
export type SessionPolicy = typeof SESSION_POLICIES[number]
// fixes/longtask_board p3: how long a finished run's folder is kept (docs/storage.md *Lifetime*):
// '<n>h' or '<n>d', from 1 h to 30 d; the age in ms, or null when it is not a valid keep.
export const KEEP_PATTERN = /^([1-9][0-9]*)(h|d)$/
export const KEEP_DEFAULT_MS = 24 * 3_600_000
export const KEEP_MAX_MS = 30 * 86_400_000
export const keepMs = (v: string | undefined | null): number | null => {
  const m = KEEP_PATTERN.exec((v ?? '').trim())
  const ms = m ? Number(m[1]) * (m[2] === 'd' ? 86_400_000 : 3_600_000) : null
  return ms !== null && ms <= KEEP_MAX_MS ? ms : null
}
// controllable_run p1: what a workflow's runs leave in the repository (docs/storage.md *What a run
// commits*): `all` the whole run folder (absent = all), `documents` the prose and a summary.json,
// `none` nothing. Frozen into the run at creation (definition.record).
export const RECORD_MODES = ['all', 'documents', 'none'] as const
export type RecordMode = typeof RECORD_MODES[number]
export const declaredRecordMode = (x: { record?: { repository?: string } } | undefined | null): RecordMode | null => ((RECORD_MODES as readonly string[]).includes(x?.record?.repository ?? '') ? x!.record!.repository as RecordMode : null)
export const recordModeOf = (w: { record?: { repository?: string } } | undefined | null): RecordMode => declaredRecordMode(w) ?? 'all'
// controllable_run p4: a run's mode resolves from its workflow, then its project (project.yaml
// `record.repository`), then the installation (<area>/record.json); absent everywhere = all.
export type RecordFrom = 'workflow' | 'project' | 'installation' | 'builtin'
export function resolveRecordMode(o: { workflow: Workflow; project?: Project | null; installation?: RecordMode | null }): { mode: RecordMode; from: RecordFrom } {
  const w = declaredRecordMode(o.workflow)
  if (w) return { mode: w, from: 'workflow' }
  const p = declaredRecordMode(o.project)
  if (p) return { mode: p, from: 'project' }
  if (o.installation) return { mode: o.installation, from: 'installation' }
  return { mode: 'all', from: 'builtin' }
}
// controllable_run p2: whether a workflow's runs get no working copy (execution.copy: none).
export const copylessOf = (w: { execution?: { copy?: string } } | undefined | null): boolean => w?.execution?.copy === 'none'
export const sessionPolicyOf = (ex: { session?: string } | undefined): SessionPolicy => (ex?.session === 'run' ? 'run' : 'fresh')
// How a node looks (p7), independent of what it does: an icon and a color
// token of the editor's palette. Display only — never part of a digest, the
// compiled graph or an execution rule (docs/contract.md, "Appearance").
export const APPEARANCE_ICONS = ['study', 'do', 'delegate', 'talk', 'present', 'cleanup', 'test', 'doc', 'build', 'review', 'flag'] as const
export const APPEARANCE_COLORS = ['blue', 'amber', 'violet', 'teal', 'green', 'rose', 'slate', 'orange'] as const
export interface Appearance { icon: string; color: string } // '' = the type's default
// Node presets moved into the person's node catalog in p7/ex1
// (shared/nodeCatalog.ts SEEDS, docs/node-catalog.md).
export type ApprovalKind = typeof APPROVAL_KINDS[number]

// Stable identifiers: workflow IDs, node IDs and repository binding keys.
export const ID_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/

// `type` and `access` stay plain strings so that a hand-edited file with an
// unknown value is still representable; validation reports it.
// `integrate` (project_migration p4, docs/integration.md *Guarded bindings*):
// 'if-unchanged' stops integration when the binding's target changed since
// the run built on it; absent or 'merge' is the ordinary integration.
export interface RepositoryBinding { path: string; access: string; integrate?: string }
export const INTEGRATE_MODES = ['merge', 'if-unchanged'] as const
export interface WorkflowNode {
  type: string
  name: string
  description: string
  repositories: string[]
  workflow?: string
  // Delegate targets (p10, docs/delegation.md): `project` is the target
  // project id (absent = this project), `accepts` who may accept the
  // child's result: 'person' (default) or 'parent' (the parent run's agent).
  project?: string
  // improve_multinodes p1 (docs/peers.md): the stable instance id of
  // another agdev installation the target runs on; absent = this one.
  instance?: string
  accepts?: string
  confirms?: string // 'result' on the result-confirmation talk (p6)
  activity?: string // a discussion activity (argue p4): announce | ask | ponder | talk
  appearance?: Appearance // display only (p7)
  template?: TemplateRef // provenance (p7/ex1): the catalog template it was made from; outside digests and the compiled graph
  // improve_wfnode p1 (docs/contract.md *Examples*, *Expectations*): a model for
  // concrete work, not work itself; what the author expects of its result; and,
  // on concrete work, the examples it was specialized from.
  example?: boolean
  expectations?: NodeExpectation[]
  specializes?: Specializes
  // improve_workflow p3 (docs/knowledge.md *On a node*): the knowledge the author points at.
  knowledge?: KnowledgeAttachment[]
  // workflow_oriented p2 (docs/contract.md *A node's guide*): what an agent must know at this node,
  // given in full when the node starts (agdev core run start answers with it). A file in the notation of
  // execution.guides (a project-relative path, or <project>:<path>), or a text of its own (any value
  // that is not one path ending in .md or .txt). Outside digests and the compiled graph.
  guide?: string
  // general_workflow p2 (docs/shared-workflows.md *Fragments in a project's workflow*):
  // the node came from a fragment of the catalog put at position `at` (or, with
  // `position: true`, it is that position itself, not yet expanded). Provenance:
  // outside digests and the compiled graph.
  fragment?: FragmentRef
}
export interface FragmentRef {
  id: string; revision: number; at: string; position?: boolean; entry?: boolean; exit?: boolean
  // general_workflow p3 (docs/shared-workflows.md *A fragment specialized at its position*):
  // on a position, what is the workflow's own inside the fragment (as written); on an
  // expanded node, whether it is the workflow's own (`with`: texts changed, `replace`:
  // a node of the workflow's own) and what its position specialized (inner node ids).
  spec?: PositionSpec
  own?: 'with' | 'replace'
  specialized?: { with?: string[]; replace?: string[]; omit?: string[] }
}
// `with`: per inner node, texts changed as a template node's overrides; `replace`: per
// inner node, a whole node of the workflow's own at that place (edges kept); `omit`:
// inner nodes left out, their neighbours joined. The entry and the exit are not omitted.
export interface PositionSpec { with?: Record<string, Record<string, unknown>>; replace?: Record<string, Record<string, unknown>>; omit?: string[] }
export const POSITION_KEYS = ['with', 'replace', 'omit'] as const
export const POSITION_OVERRIDES = ['name', 'description', 'repositories', 'confirms', 'expectations', 'guide'] as const
// The shape of a position's specialization (the fragment's node ids are checked at expansion).
export function positionSpecOf(value: Record<string, unknown>, bad: (message: string) => void): PositionSpec | undefined {
  const spec: PositionSpec = {}
  const rec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
  for (const k of Object.keys(value)) if (k !== 'fragment' && !(POSITION_KEYS as readonly string[]).includes(k)) bad(`a fragment position has fragment: <id> and optionally ${POSITION_KEYS.join(', ')}; "${k}" is not one of them`)
  if (value.with !== undefined && value.with !== null) {
    if (!rec(value.with)) bad('with: expected a mapping {<inner node>: {name?, description?, repositories?, confirms?, expectations?}}')
    else for (const [n, o] of Object.entries(value.with)) {
      if (!rec(o)) { bad(`with.${n}: expected a mapping of ${POSITION_OVERRIDES.join(', ')}`); continue }
      const extra = Object.keys(o).filter(k => !(POSITION_OVERRIDES as readonly string[]).includes(k))
      if (extra.length) bad(`with.${n}: ${extra.join(', ')} cannot be changed at a position (only ${POSITION_OVERRIDES.join(', ')}; a different node is replace: {${n}: …})`)
      ;(spec.with ??= {})[n] = o
    }
  }
  if (value.replace !== undefined && value.replace !== null) {
    if (!rec(value.replace)) bad('replace: expected a mapping {<inner node>: <a whole node>}')
    else for (const [n, o] of Object.entries(value.replace)) {
      if (!rec(o)) { bad(`replace.${n}: expected a node (a mapping with type, name, description …)`); continue }
      if ('fragment' in o) bad(`replace.${n}: a fragment does not replace a node of a fragment`)
      ;(spec.replace ??= {})[n] = o
    }
  }
  if (value.omit !== undefined && value.omit !== null) {
    if (!Array.isArray(value.omit) || value.omit.some(x => typeof x !== 'string' || !x)) bad('omit: expected a list of inner node ids')
    else if (value.omit.length) spec.omit = [...value.omit as string[]]
  }
  for (const n of Object.keys(spec.with ?? {})) if (spec.replace?.[n] || spec.omit?.includes(n)) bad(`${n} is changed by with and also ${spec.replace?.[n] ? 'replaced' : 'omitted'}; one of them`)
  for (const n of Object.keys(spec.replace ?? {})) if (spec.omit?.includes(n)) bad(`${n} is replaced and also omitted; one of them`)
  return spec.with || spec.replace || spec.omit ? spec : undefined
}
export const FRAGMENT_NODE_TYPE = 'fragment' // the type of an unexpanded position
// What the author expects of a node's result. `strength` is plain text so a
// wrong value is representable and reported; absent reads as `preferred`.
// condition (situation_aware_workflow p1, docs/contract.md *Machine conditions*): on `conditional`, a condition WFE
// evaluates itself (routine-review); the note keeps explaining it.
export interface NodeExpectation { key: string; strength?: string; note?: string; condition?: string }
// Provenance of a replacement: the example nodes and the definition revision
// they were read from. A record, like the revision's reason.
export interface Specializes { examples: string[]; revision: string }
// A first-class group of nodes (docs/contract.md *Groups*). `members` is the
// sole authority for membership and its order; it creates no edges. P1 has
// flat, non-overlapping `list` groups of `variable` cardinality.
export const GROUP_KINDS = ['list'] as const
export const GROUP_CARDINALITIES = ['variable'] as const
export interface WorkflowGroup { name: string; kind: string; cardinality: string; description: string; members: string[]; appearance?: { color: string } }
// Where a node came from (p7/ex1, docs/node-catalog.md): the template's id and
// revision, and its expectation at that revision.
export interface TemplateRef { id: string; revision: number; expectation: string }
export interface Edge { from: string; to: string }
export interface ApprovalRecord { digest: string; approver: string; at: string }
export interface Point { x: number; y: number }

// workflow_oriented p1: `when` — the desires a workflow is for; `not` — what looks like
// them and belongs elsewhere (naming where); `needs` — what a request brings for a run to start well.
export interface Serves { when: string; not?: string; needs?: string }
export const SERVES_WHEN_MAX = 300
// workflow_oriented p2: a node's guide is a file when it is one path ending in .md or .txt.
export const isGuideFile = (g: string) => /^[^\s]+\.(md|txt)$/.test(g.trim())
export interface Workflow {
  schema: string
  id: string
  name: string
  intent: string
  // workflow_oriented p1 (docs/contract.md *Serves*): which desires this workflow is for,
  // in the words of a request; read by whoever chooses a workflow. Outside the digests.
  serves?: Serves
  repositories: Record<string, RepositoryBinding>
  nodes: Record<string, WorkflowNode>
  edges: Edge[]
  groups?: Record<string, WorkflowGroup> // improve_wfnode p1: absent = ordinary ungrouped nodes
  // The policy is plain text so that an unsupported or missing value is
  // representable and reported by validation ('' = the file declares none);
  // the three steps (p8/ex2) are booleans when the file has them.
  documentation: Documentation
  execution: { agent: string; profile: string; guides: string[]; session?: string; node?: string; lane?: string; method?: string; keep?: string; copy?: string } // copy (controllable_run p2, docs/storage.md *Runs without a copy*): 'none' = no working copy (absent = a copy); keep (fixes/longtask_board p3, docs/storage.md *Lifetime*): '<n>h|<n>d' (1 h … 30 d), absent = 24 h; method (doer p1, docs/execution-methods.md): builtin | <project>/<id>, '' or absent = the installation's default; session: '' or absent = fresh (SESSION_POLICIES); node (project_migration p7): the execution node its runs are performed on, '' or absent = the project's or the area's default; lane (project_migration p8): the worker lane its attempts are claimed in, '' or absent = the project's or `default`
  // cluster_teamwork p4: `requests` — whether the workflow takes requests at
  // all (delegations, submissions), whatever their route. Absent: what
  // `zulip` said (requests unless `zulip: ""`); see acceptsRequests.
  intake: { zulip: string; requests?: boolean }
  // controllable_run p1: what its runs leave in the repository (RECORD_MODES); absent = all.
  record?: { repository?: string }
  approvals: Partial<Record<ApprovalKind, ApprovalRecord>>
  layout: { nodes: Record<string, Point> }
  // general_workflow p1 (docs/shared-workflows.md): the shared workflow of the owner's
  // catalog this definition was materialized from. Provenance only: outside digests and
  // the compiled graph, never written by the editor.
  shared?: SharedProvenance
}
// general_workflow p3: on a child, `source` names the parent's catalog it was read from.
export interface SharedProvenance { id: string; revision: number; catalog: string; source?: { kind: 'cluster'; repository: string; branch: string; commit: string } }
// A project's reference to a shared workflow (project.yaml workflows.shared): the id, and
// the bindings and execution the project gives its runs of it (absent: resolved as for
// any basic workflow, server/basics.ts resolveSettings).
export interface SharedReference { id: string; repositories?: Record<string, RepositoryBinding>; execution?: Partial<Workflow['execution']>; with?: Record<string, string> }

export interface Project {
  schema: string
  id: string
  name: string
  // devdocs storage mode as declared; plain text so that a wrong value is
  // representable and reported by validation.
  devdocs: string
  intent: string
  goals: string[]
  // Local areas (project_migration p1): folders of the root repository that
  // the project keeps as knowledge areas of its own (a study or wedo kept
  // locally instead of as a shared repository). A workflow may bind them like
  // a submodule. Read from the file only; the editor never rewrites them.
  areas?: LocalArea[]
  // Project guides (workflow_editor p13, docs/context.md): guide files every
  // workflow of the project inherits once, in the execution.guides notation
  // (a project-relative path, or <project>:<path>). A workflow's own
  // execution.guides add to them.
  guides?: string[]
  // project_migration p7: the execution node this project's runs are
  // performed on unless the workflow or the request names one; p8: the
  // worker lane they are claimed in unless the workflow names one.
  execution?: { node?: string; lane?: string }
  // controllable_run p4: the project's default record mode for its runs (docs/storage.md
  // *What a run commits*); a workflow's own declaration overrides it. Read from the file only.
  record?: { repository?: string }
  // better_git_strategy p1: the project's local layout around its checkout
  // (docs/storage.md). Workspace-relative paths, outside the reserved
  // source/, .agdev/ and published/. Read from the file only.
  workspace?: WorkspaceLayout
  // Project services (fixes/project-services, docs/services.md): programs
  // that keep running for the project. An execution node runs each from a
  // checkout of the project's committed default branch and restarts it when
  // that branch moves. Read from the file only.
  services?: ProjectService[]
  // general_workflow p1: the shared workflows of the owner's catalog this project refers
  // to (scope on-reference), or gives settings of its own (any scope). Read from the file only.
  workflows?: { shared: SharedReference[] }
  // agdev_core_redesign p8: the top-level `cli` block as written (the project's own CLI help), unread here;
  // shared/commands.ts reads it beside the services' operations, so a mistake in it is a diagnostic, never a shape issue.
  cli?: unknown
}
export interface ProjectService {
  id: string
  description: string
  node: string // '' = the project's execution.node, else the area's default node
  start: string // a shell command line, run in `cwd` of the checkout
  cwd: string // project-relative; '.' = the root
  port: number | null // up = this port accepts a connection on the node
  health: string // '' or an HTTP path on `port` that must answer below 500
  watch: string[] // project-relative paths; empty = any change of the branch restarts it
  // service_needs p1: names of the secrets it needs. The owner sets each value for this project and service
  // (agdev core services secret set); the node gives them to the process as environment variables of these names.
  secrets: string[]
  // ensure_notification p3: '' or an HTTP path on `port` where the service lists the person's open requests it owns
  // (docs/person-requests.md *Service providers*); WFE's collector reads it as its own scope.
  requests?: string
  // agdev_core_redesign p2: the `cli` block as written, unread here; shared/commands.ts reads it so that
  // a mistake in it is a diagnostic of the commands, never a shape issue of the project or the service.
  cli?: unknown
}
export const SERVICE_SECRET_NAME = /^[A-Z][A-Z0-9_]*$/
export const SERVICE_ID = /^[a-z][a-z0-9-]{0,31}$/
export interface WorkspaceLayout {
  directories: string[] // created when the workspace is provisioned
  files: { from: string; to: string }[] // from: source-relative template; to: workspace-relative, written only when absent
  runFiles: string[] // workspace-relative files each run receives at the same place in its envelope
}
export const WORKSPACE_RESERVED = ['source', '.agdev', 'published']
// Names a run envelope holds for agdev (runspace.ts, runrecord.ts, integrate.ts).
export const RUN_ENVELOPE_RESERVED = ['copy.json', 'source', 'record', 'record.staging', 'record.old', 'inputs', 'integration', 'tree', 'tree.removing']
// A workspace-relative path, or why it cannot be one.
export function workspaceRelPath(raw: string): string | { problem: string } {
  const p = typeof raw === 'string' ? raw.trim().replace(/\\/g, '/').replace(/\/+$/, '').replace(/^\.\//, '') : ''
  if (!p) return { problem: 'an empty path' }
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return { problem: `"${raw}" is absolute` }
  const parts = p.split('/').filter(x => x !== '' && x !== '.')
  if (!parts.length || parts.includes('..')) return { problem: `"${raw}" leaves the workspace` }
  if (WORKSPACE_RESERVED.includes(parts[0])) return { problem: `"${raw}" uses the reserved name ${parts[0]}/` }
  if (parts[0] === '.local') return { problem: `"${raw}": a workspace has no .local/ (the whole workspace is local); name the folder directly` }
  return parts.join('/')
}
export interface LocalArea { path: string; description: string }

export interface Issue {
  severity: 'error' | 'warning'
  code: string
  message: string
  node?: string
  edge?: number
  binding?: string
  field?: string
}

// A structural problem found while reading raw data into a model. Any shape
// issue makes the file read-only in the editor: saving the model back would
// rewrite a construct the model cannot represent.
export interface ShapeIssue { path: string; message: string }

export function emptyWorkflow(id: string, name: string): Workflow {
  return {
    schema: WORKFLOW_SCHEMA, id, name, intent: '',
    repositories: {}, nodes: {}, edges: [], documentation: { policy: 'default' },
    execution: { agent: '', profile: '', guides: [] }, intake: { zulip: 'requests' }, approvals: {}, layout: { nodes: {} },
  }
}

export function cloneWorkflow(w: Workflow): Workflow {
  return structuredClone(w)
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function text(raw: Record<string, unknown>, key: string, path: string, issues: ShapeIssue[]): string {
  const v = raw[key]
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') {
    issues.push({ path: `${path}.${key}`, message: `expected text, found ${typeof v}` })
    return String(v)
  }
  issues.push({ path: `${path}.${key}`, message: 'expected text' })
  return ''
}

function map(raw: Record<string, unknown>, key: string, path: string, issues: ShapeIssue[]): Record<string, unknown> {
  const v = raw[key]
  if (v === undefined || v === null) return {}
  if (isRecord(v)) return v
  issues.push({ path: `${path}.${key}`, message: 'expected a mapping' })
  return {}
}

function list(raw: Record<string, unknown>, key: string, path: string, issues: ShapeIssue[]): unknown[] {
  const v = raw[key]
  if (v === undefined || v === null) return []
  if (Array.isArray(v)) return v
  issues.push({ path: `${path}.${key}`, message: 'expected a sequence' })
  return []
}

function stringList(raw: Record<string, unknown>, key: string, path: string, issues: ShapeIssue[]): string[] {
  return list(raw, key, path, issues).flatMap((v, i) => {
    if (typeof v === 'string') return [v]
    issues.push({ path: `${path}.${key}[${i}]`, message: 'expected text' })
    return []
  })
}

// Reads plain data (parsed YAML) into a workflow. Missing fields default to
// empty so incomplete drafts load; wrongly shaped fields are shape issues.
export function workflowFromData(raw: unknown): { workflow: Workflow; issues: ShapeIssue[] } {
  const issues: ShapeIssue[] = []
  const w = emptyWorkflow('', '')
  w.documentation.policy = '' // absent from the file: validation says so
  if (!isRecord(raw)) {
    issues.push({ path: '$', message: raw === null || raw === undefined ? 'empty document' : 'top level must be a mapping' })
    return { workflow: w, issues }
  }
  w.schema = text(raw, 'schema', '$', issues)
  w.id = text(raw, 'id', '$', issues)
  w.name = text(raw, 'name', '$', issues)
  w.intent = text(raw, 'intent', '$', issues)
  if (raw.serves !== undefined && raw.serves !== null) {
    const sv = map(raw, 'serves', '$', issues)
    const sw: Serves = { when: text(sv, 'when', '$.serves', issues) }
    const not = text(sv, 'not', '$.serves', issues), needs = text(sv, 'needs', '$.serves', issues)
    if (not) sw.not = not
    if (needs) sw.needs = needs
    w.serves = sw
  }
  for (const [key, value] of Object.entries(map(raw, 'repositories', '$', issues))) {
    const path = `$.repositories.${key}`
    if (!isRecord(value)) { issues.push({ path, message: 'expected a mapping' }); continue }
    const integrate = text(value, 'integrate', path, issues)
    w.repositories[key] = { path: text(value, 'path', path, issues), access: text(value, 'access', path, issues), ...(integrate ? { integrate } : {}) }
  }
  for (const [key, value] of Object.entries(map(raw, 'nodes', '$', issues))) {
    const path = `$.nodes.${key}`
    if (!isRecord(value)) { issues.push({ path, message: 'expected a mapping' }); continue }
    if (typeof value.fragment === 'string') {
      // A position: `{fragment: <id>}` in a project's workflow, expanded when the file is read.
      // general_workflow p3: with what is this workflow's own inside it (with, replace, omit).
      const spec = positionSpecOf(value, message => issues.push({ path, message }))
      w.nodes[key] = { type: FRAGMENT_NODE_TYPE, name: `Fragment ${value.fragment}`, description: `The fragment ${value.fragment} of the catalog, put here.`, repositories: [], fragment: { id: value.fragment, revision: 0, at: key, position: true, ...(spec ? { spec } : {}) } }
      continue
    }
    const node: WorkflowNode = {
      type: text(value, 'type', path, issues),
      name: text(value, 'name', path, issues),
      description: text(value, 'description', path, issues),
      repositories: stringList(value, 'repositories', path, issues),
    }
    if (value.workflow !== undefined && value.workflow !== null) node.workflow = text(value, 'workflow', path, issues)
    if (value.project !== undefined && value.project !== null) node.project = text(value, 'project', path, issues)
    if (value.instance !== undefined && value.instance !== null) node.instance = text(value, 'instance', path, issues)
    if (value.accepts !== undefined && value.accepts !== null) node.accepts = text(value, 'accepts', path, issues)
    if (value.confirms !== undefined && value.confirms !== null) node.confirms = text(value, 'confirms', path, issues)
    if (value.activity !== undefined && value.activity !== null) node.activity = text(value, 'activity', path, issues)
    if (value.guide !== undefined && value.guide !== null) { const g = text(value, 'guide', path, issues); if (g.trim()) node.guide = g }
    if (value.appearance !== undefined && value.appearance !== null) {
      const a = map(value, 'appearance', path, issues)
      node.appearance = { icon: text(a, 'icon', `${path}.appearance`, issues), color: text(a, 'color', `${path}.appearance`, issues) }
    }
    if (value.template !== undefined && value.template !== null) {
      const t = map(value, 'template', path, issues)
      const rev = t.revision
      if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 1) issues.push({ path: `${path}.template.revision`, message: 'expected a positive integer' })
      node.template = { id: text(t, 'id', `${path}.template`, issues), revision: typeof rev === 'number' ? rev : 0, expectation: text(t, 'expectation', `${path}.template`, issues) }
    }
    if (value.example !== undefined && value.example !== null) {
      if (typeof value.example === 'boolean') { if (value.example) node.example = true }
      else issues.push({ path: `${path}.example`, message: 'expected true or false' })
    }
    if (value.expectations !== undefined && value.expectations !== null) {
      node.expectations = list(value, 'expectations', path, issues).flatMap((x, i) => {
        const p = `${path}.expectations[${i}]`
        if (!isRecord(x)) { issues.push({ path: p, message: 'expected a mapping with key, and optionally strength and note' }); return [] }
        const e: NodeExpectation = { key: text(x, 'key', p, issues) }
        if (x.strength !== undefined && x.strength !== null) e.strength = text(x, 'strength', p, issues)
        if (x.note !== undefined && x.note !== null) e.note = text(x, 'note', p, issues)
        if (x.condition !== undefined && x.condition !== null) e.condition = text(x, 'condition', p, issues)
        return [e]
      })
    }
    if (value.specializes !== undefined && value.specializes !== null) {
      const s = map(value, 'specializes', path, issues)
      node.specializes = { examples: stringList(s, 'examples', `${path}.specializes`, issues), revision: text(s, 'revision', `${path}.specializes`, issues) }
    }
    if (value.knowledge !== undefined && value.knowledge !== null) {
      // Kept as written, so that validation can say what is wrong with it: a
      // malformed reference must not silently lose the author's intent.
      const str = (x: Record<string, unknown>, k: string) => (x[k] === undefined || x[k] === null ? undefined : String(x[k]))
      node.knowledge = list(value, 'knowledge', path, issues).flatMap((x, i) => {
        const p = `${path}.knowledge[${i}]`
        if (!isRecord(x)) { issues.push({ path: p, message: 'expected a mapping with category, note and findings' }); return [] }
        const a: KnowledgeAttachment = {}
        if (str(x, 'category')) a.category = str(x, 'category')
        if (str(x, 'note')) a.note = str(x, 'note')
        if (x.findings !== undefined && x.findings !== null) {
          const refs = list(x, 'findings', p, issues).flatMap((f, j) => {
            if (!isRecord(f)) { issues.push({ path: `${p}.findings[${j}]`, message: 'expected a mapping with id, repository, commit, path and sha256 (agdev core knowledge ref)' }); return [] }
            const r: KnowledgeRef = { id: str(f, 'id') ?? '', repository: str(f, 'repository') ?? '', commit: str(f, 'commit') ?? '', path: str(f, 'path') ?? '', sha256: str(f, 'sha256') ?? '' }
            for (const k of ['title', 'summary', 'status'] as const) if (str(f, k)) r[k] = str(f, k)
            return [r]
          })
          if (refs.length) a.findings = refs
        }
        return [a]
      })
    }
    if (isRecord(value.fragment)) {
      const f = value.fragment
      node.fragment = { id: String(f.id ?? ''), revision: typeof f.revision === 'number' ? f.revision : 0, at: String(f.at ?? '') }
      if (f.entry === true) node.fragment.entry = true
      if (f.exit === true) node.fragment.exit = true
      if (f.own === 'with' || f.own === 'replace') node.fragment.own = f.own
      if (isRecord(f.specialized)) {
        const sp: NonNullable<FragmentRef['specialized']> = {}
        for (const k of POSITION_KEYS) { const v = (f.specialized as Record<string, unknown>)[k]; if (Array.isArray(v) && v.length) sp[k] = v.map(String) }
        if (Object.keys(sp).length) node.fragment.specialized = sp
      }
    }
    w.nodes[key] = node
  }
  list(raw, 'edges', '$', issues).forEach((value, i) => {
    const path = `$.edges[${i}]`
    if (!isRecord(value)) { issues.push({ path, message: 'expected a mapping with from and to' }); return }
    w.edges.push({ from: text(value, 'from', path, issues), to: text(value, 'to', path, issues) })
  })
  if (raw.groups !== undefined && raw.groups !== null) {
    w.groups = {}
    for (const [key, value] of Object.entries(map(raw, 'groups', '$', issues))) {
      const path = `$.groups.${key}`
      if (!isRecord(value)) { issues.push({ path, message: 'expected a mapping with name, kind, cardinality, description and members' }); continue }
      const g: WorkflowGroup = { name: text(value, 'name', path, issues), kind: text(value, 'kind', path, issues), cardinality: text(value, 'cardinality', path, issues), description: text(value, 'description', path, issues), members: stringList(value, 'members', path, issues) }
      if (value.appearance !== undefined && value.appearance !== null) g.appearance = { color: text(map(value, 'appearance', path, issues), 'color', `${path}.appearance`, issues) }
      w.groups[key] = g
    }
  }
  const documentation = map(raw, 'documentation', '$', issues)
  w.documentation.policy = text(documentation, 'policy', '$.documentation', issues)
  for (const k of DOC_STEPS) {
    const v = documentation[k]
    if (v === undefined || v === null) continue
    if (typeof v === 'boolean') w.documentation[k] = v
    else issues.push({ path: `$.documentation.${k}`, message: 'expected true or false' })
  }
  const execution = map(raw, 'execution', '$', issues)
  w.execution = { agent: text(execution, 'agent', '$.execution', issues), profile: text(execution, 'profile', '$.execution', issues), guides: stringList(execution, 'guides', '$.execution', issues) }
  if (execution.session !== undefined && execution.session !== null) w.execution.session = text(execution, 'session', '$.execution', issues)
  if (execution.node !== undefined && execution.node !== null) w.execution.node = text(execution, 'node', '$.execution', issues)
  if (execution.lane !== undefined && execution.lane !== null) w.execution.lane = text(execution, 'lane', '$.execution', issues)
  if (execution.method !== undefined && execution.method !== null) w.execution.method = text(execution, 'method', '$.execution', issues)
  if (execution.keep !== undefined && execution.keep !== null) w.execution.keep = text(execution, 'keep', '$.execution', issues)
  if (execution.copy !== undefined && execution.copy !== null) w.execution.copy = text(execution, 'copy', '$.execution', issues)
  if (raw.record !== undefined && raw.record !== null) {
    const rec = map(raw, 'record', '$', issues)
    w.record = {}
    if (rec.repository !== undefined && rec.repository !== null) w.record.repository = text(rec, 'repository', '$.record', issues)
  }
  const intake = map(raw, 'intake', '$', issues)
  w.intake = { zulip: intake.zulip === undefined || intake.zulip === null ? 'requests' : text(intake, 'zulip', '$.intake', issues) }
  if (intake.requests !== undefined && intake.requests !== null) {
    if (typeof intake.requests === 'boolean') w.intake.requests = intake.requests
    else issues.push({ path: '$.intake.requests', message: 'expected true or false (whether the workflow takes requests, by any route)' })
  }
  const approvals = map(raw, 'approvals', '$', issues)
  for (const [key, value] of Object.entries(approvals)) {
    const path = `$.approvals.${key}`
    if (!(APPROVAL_KINDS as readonly string[]).includes(key)) continue // unknown kinds are preserved, not modelled
    if (!isRecord(value)) { issues.push({ path, message: 'expected a mapping' }); continue }
    w.approvals[key as ApprovalKind] = {
      digest: text(value, 'digest', path, issues),
      approver: text(value, 'approver', path, issues),
      at: text(value, 'at', path, issues),
    }
  }
  if (raw.shared !== undefined && raw.shared !== null) {
    const sh = map(raw, 'shared', '$', issues)
    const rev = sh.revision
    if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 1) issues.push({ path: '$.shared.revision', message: 'expected a positive integer' })
    w.shared = { id: text(sh, 'id', '$.shared', issues), revision: typeof rev === 'number' ? rev : 0, catalog: text(sh, 'catalog', '$.shared', issues) }
    if (isRecord(sh.source) && sh.source.kind === 'cluster') w.shared.source = { kind: 'cluster', repository: String(sh.source.repository ?? ''), branch: String(sh.source.branch ?? ''), commit: String(sh.source.commit ?? '') }
  }
  const layout = map(raw, 'layout', '$', issues)
  for (const [key, value] of Object.entries(map(layout, 'nodes', '$.layout', issues))) {
    const path = `$.layout.nodes.${key}`
    if (!isRecord(value) || typeof value.x !== 'number' || typeof value.y !== 'number' ||
      !Number.isFinite(value.x) || !Number.isFinite(value.y)) {
      issues.push({ path, message: 'expected {x: number, y: number}' })
      continue
    }
    w.layout.nodes[key] = { x: value.x, y: value.y }
  }
  return { workflow: w, issues }
}

export function projectFromData(raw: unknown): { project: Project; issues: ShapeIssue[] } {
  const issues: ShapeIssue[] = []
  const p: Project = { schema: '', id: '', name: '', devdocs: '', intent: '', goals: [] }
  if (!isRecord(raw)) {
    issues.push({ path: '$', message: raw === null || raw === undefined ? 'empty document' : 'top level must be a mapping' })
    return { project: p, issues }
  }
  p.schema = text(raw, 'schema', '$', issues)
  p.id = text(raw, 'id', '$', issues)
  p.name = text(raw, 'name', '$', issues)
  p.devdocs = text(raw, 'devdocs', '$', issues)
  p.intent = text(raw, 'intent', '$', issues)
  p.goals = stringList(raw, 'goals', '$', issues)
  if (raw.guides !== undefined && raw.guides !== null) p.guides = stringList(raw, 'guides', '$', issues)
  if (raw.execution !== undefined && raw.execution !== null) {
    const ex = map(raw, 'execution', '$', issues)
    p.execution = {}
    if (ex.node !== undefined && ex.node !== null) p.execution.node = text(ex, 'node', '$.execution', issues)
    if (ex.lane !== undefined && ex.lane !== null) p.execution.lane = text(ex, 'lane', '$.execution', issues)
  }
  if (raw.record !== undefined && raw.record !== null) {
    const rec = map(raw, 'record', '$', issues)
    p.record = {}
    if (rec.repository !== undefined && rec.repository !== null) p.record.repository = text(rec, 'repository', '$.record', issues)
  }
  if (raw.workspace !== undefined && raw.workspace !== null) {
    const w = map(raw, 'workspace', '$', issues)
    const files = Array.isArray(w.files) ? w.files : w.files === undefined || w.files === null ? [] : (issues.push({ path: '$.workspace.files', message: 'expected a list of {from, to}' }), [])
    p.workspace = {
      directories: w.directories === undefined || w.directories === null ? [] : stringList(w, 'directories', '$.workspace', issues),
      files: files.flatMap((f: unknown, i: number) => isRecord(f) && typeof f.from === 'string' && typeof f.to === 'string' ? [{ from: f.from, to: f.to }] : (issues.push({ path: `$.workspace.files[${i}]`, message: 'expected {from: <source path>, to: <workspace path>}' }), [])),
      runFiles: w['run-files'] === undefined || w['run-files'] === null ? [] : stringList(w, 'run-files', '$.workspace', issues),
    }
  }
  if (raw.services !== undefined && raw.services !== null) {
    p.services = Object.entries(map(raw, 'services', '$', issues)).flatMap(([id, v]) => {
      const path = `$.services.${id}`
      if (!isRecord(v)) { issues.push({ path, message: 'expected a mapping with start (and description, node, cwd, port, health, watch, secrets)' }); return [] }
      let port: number | null = null
      if (v.port !== undefined && v.port !== null) {
        if (typeof v.port === 'number' && Number.isInteger(v.port)) port = v.port
        else issues.push({ path: `${path}.port`, message: 'expected a whole number' })
      }
      return [{
        id, description: text(v, 'description', path, issues), node: text(v, 'node', path, issues), start: text(v, 'start', path, issues),
        cwd: v.cwd === undefined || v.cwd === null ? '.' : text(v, 'cwd', path, issues), port, health: text(v, 'health', path, issues),
        watch: v.watch === undefined || v.watch === null ? [] : stringList(v, 'watch', path, issues),
        secrets: v.secrets === undefined || v.secrets === null ? [] : stringList(v, 'secrets', path, issues),
        ...(v.requests !== undefined && v.requests !== null ? { requests: text(v, 'requests', path, issues) } : {}),
        ...(v.cli !== undefined && v.cli !== null ? { cli: v.cli } : {}),
      }]
    })
  }
  if (raw.cli !== undefined && raw.cli !== null) p.cli = raw.cli
  if (raw.workflows !== undefined && raw.workflows !== null) {
    const wf = map(raw, 'workflows', '$', issues)
    const items = wf.shared === undefined || wf.shared === null ? [] : Array.isArray(wf.shared) ? wf.shared : (issues.push({ path: '$.workflows.shared', message: 'expected a list of shared workflow ids or {id, repositories, execution}' }), [])
    p.workflows = { shared: items.flatMap((x: unknown, i: number): SharedReference[] => {
      const path = `$.workflows.shared[${i}]`
      if (typeof x === 'string' && x) return [{ id: x }]
      if (!isRecord(x) || typeof x.id !== 'string' || !x.id) { issues.push({ path, message: 'expected a shared workflow id, or {id, repositories?, execution?}' }); return [] }
      const ref: SharedReference = { id: x.id }
      if (x.repositories !== undefined && x.repositories !== null) {
        ref.repositories = {}
        for (const [k, v] of Object.entries(map(x, 'repositories', path, issues))) {
          if (!isRecord(v)) { issues.push({ path: `${path}.repositories.${k}`, message: 'expected {path, access}' }); continue }
          ref.repositories[k] = { path: text(v, 'path', `${path}.repositories.${k}`, issues), access: text(v, 'access', `${path}.repositories.${k}`, issues) }
        }
      }
      if (x.execution !== undefined && x.execution !== null) {
        const ex = map(x, 'execution', path, issues)
        ref.execution = {}
        for (const k of ['agent', 'profile', 'session', 'node', 'lane'] as const) if (ex[k] !== undefined && ex[k] !== null) ref.execution[k] = text(ex, k, `${path}.execution`, issues)
        if (ex.guides !== undefined && ex.guides !== null) ref.execution.guides = stringList(ex, 'guides', `${path}.execution`, issues)
      }
      // general_workflow p2: the values of the shared workflow's parameters for this project.
      if (x.with !== undefined && x.with !== null) {
        ref.with = {}
        for (const [k, v] of Object.entries(map(x, 'with', path, issues))) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') ref.with[k] = String(v)
          else issues.push({ path: `${path}.with.${k}`, message: 'expected text' })
        }
      }
      return [ref]
    }) }
  }
  p.areas = Object.entries(map(raw, 'areas', '$', issues)).flatMap(([path, v]) => {
    if (v === null || v === undefined) return [{ path, description: '' }]
    if (typeof v === 'string') return [{ path, description: v }]
    if (isRecord(v)) return [{ path, description: text(v, 'description', `$.areas.${path}`, issues) }]
    issues.push({ path: `$.areas.${path}`, message: 'expected a mapping with description, or text' })
    return []
  })
  return { project: p, issues }
}

// Repository paths are project-relative POSIX paths. "." is the project root.
// An execution guide (p6) is a file of the run's own project, or, written
// `<project>:<path>` (project_migration p4), a file of another managed
// project, read from that project's committed default branch.
export function guideRef(g: string): { project?: string; path: string | null } {
  const m = /^([a-z0-9][a-z0-9_.-]{0,63}):(.+)$/.exec(g.trim())
  if (m) return { project: m[1], path: normalizeRepoPath(m[2]) }
  return { path: normalizeRepoPath(g) }
}
export const guideKey = (g: string) => { const r = guideRef(g); return r.path === null ? g : r.project ? `${r.project}:${r.path}` : r.path }

export function normalizeRepoPath(path: string): string | null {
  const trimmed = path.trim()
  if (trimmed === '' ) return null
  if (trimmed === '.' || trimmed === './') return '.'
  if (trimmed.startsWith('/') || trimmed.includes('\\') || /^[A-Za-z]:/.test(trimmed)) return null
  const parts = trimmed.split('/').filter(p => p !== '' && p !== '.')
  if (parts.some(p => p === '..')) return null
  return parts.length ? parts.join('/') : '.'
}
