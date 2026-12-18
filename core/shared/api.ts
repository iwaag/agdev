// The HTTP boundary between the local service and any client. Plain JSON;
// nothing here depends on the UI.
import type { ApprovalState } from './canonical.ts'
import type { ApprovalKind, Issue, Project, Workflow } from './model.ts'
import type { RepositoryInfo } from './validate.ts'
import type { ExecutionState, RunRecord } from './run.ts'
import type { RunCatalog } from './nodeCatalog.ts'

export interface FileProblem {
  kind: 'malformed' | 'unsupported' | 'shape' | 'missing' | 'unreadable'
  message: string
  line?: number
  col?: number
}

export interface WorkspaceSummary {
  id: string
  label: string
  host: string
  // Registration is a local record; observation is what this service sees now.
  observed: {
    available: boolean
    reason?: string
    projectId?: string
    projectName?: string
    branch?: string | null
    head?: string
  }
}

// The registry and the authoring area as the service sees them.
export interface WorkspacesResponse {
  approver: string
  workspaces: WorkspaceSummary[]
  registry: { path: string; exists: boolean }
  area: { path: string; sources: string } // where browser-created projects and new sources go
}

// Something a project root lacks, with the action that fixes it.
export interface Diagnostic { severity: 'error' | 'warning'; code: string; message: string; fix?: string }

export interface CreateStep { name: string; status: 'done' | 'kept' | 'failed'; detail: string }
export interface CreateProjectResult {
  ok: boolean
  message: string
  root: string
  workspace?: string
  steps: CreateStep[]
  commits: { repository: string; commit: string; message: string }[]
  resumable?: boolean // an unfinished creation can be continued with resume
  diagnostics?: Diagnostic[]
}

export interface RegisterResponse {
  ok: boolean
  status: 'registered' | 'already-registered' | 'refused'
  message: string
  registration?: { id: string; label: string; host: string; path: string }
  diagnostics: Diagnostic[]
}

export type RepoCategory = 'root' | 'devdocs' | 'study' | 'wedo' | 'catalog' | 'other'

export interface RepositoryStatus extends RepositoryInfo {
  name: string
  category: RepoCategory
  url?: string // as written in .gitmodules
  description?: string // a local area's description from project.yaml
  recorded?: string // gitlink in HEAD
  staged?: string // gitlink in the index, when it differs from HEAD
  head?: string // checked-out commit
  branch?: string | null // null = detached HEAD
  dirty: number // changed entries in `git status --porcelain`
  matchesRecorded?: boolean
  // Publication: the branch's upstream as last fetched (no network read).
  // ahead = local commits not published; null upstream = nothing to compare.
  publication?: { upstream: string | null; ahead: number; behind: number }
  error?: string
}

export interface WorkflowSummary {
  file: string
  id?: string
  name?: string
  problem?: FileProblem
  errors: number
  warnings: number
  approvals?: Record<ApprovalKind, ApprovalState['status']>
  delegates: string[]
  intake?: boolean // takes requests (acceptsRequests: delegations, submissions)
  node?: string // bette_gui p1: the execution node this workflow names for its own runs (absent: the project's)
  // general_workflow p1: a shared workflow of the owner's catalog (file shared:<id>, read-only),
  // or an own file that has the id of a shared one the project would otherwise have.
  shared?: { id: string; revision: number; catalog: string; readOnly: true }
  shadows?: { id: string; revision: number }
}

export interface ProjectResponse {
  workspace: string
  rev: string | null // content hash of project.yaml, for display and echo detection only
  project?: Project
  problem?: FileProblem
  issues: Issue[]
  repositories: RepositoryStatus[]
  workflows: WorkflowSummary[]
  workflowsDir: { exists: boolean; reason?: string }
  structure: Diagnostic[]
}

// Another registered project and its workflows (p10): delegate targets.
export interface PeerProject { project: string; workspace: string; label?: string; workflows: { id: string; name?: string; file: string; delegates: string[]; intake: boolean }[] }

export interface WorkflowResponse {
  workspace: string
  project?: string // this workspace's project id (p10)
  peers?: PeerProject[] // the other registered projects' workflows, when the registry is known (p10)
  file: string
  rev: string | null
  text: string | null
  workflow?: Workflow
  problem?: FileProblem
  issues: Issue[]
  approvals?: Record<ApprovalKind, ApprovalState>
  repositories: RepositoryStatus[]
  workflows: WorkflowSummary[]
}

export interface SaveResponse { ok: true; rev: string; text: string }

export interface AddSubmoduleResponse {
  ok: boolean
  message: string
  stderr?: string
  // After a failure: what Git left behind, so it can be inspected; nothing is reset.
  partial?: { gitmodulesEntry: boolean; pathExists: boolean; staged: boolean; gitDirExists: boolean }
}

export interface ApiError { error: string; detail?: unknown }

export interface ChangeEvent {
  byEditor?: boolean // the content matches the editor's own last save of that file
  type: 'changed'
  workspace: string
  // workflows: a file appeared or disappeared; git: HEAD, index, dirty or
  // submodule checkout state changed; registry: the workspace list changed.
  // run: a run's record or its folder's files changed; runs: a run appeared or disappeared.
  kind: 'project' | 'workflow' | 'workflows' | 'repositories' | 'git' | 'registry' | 'run' | 'runs'
  file?: string
  run?: string // `<workflow>/<run>` for kind run
  rev: string | null
}

// ---- runs (docs/runs.md) ------------------------------------------------------

// A run as listed: its record when it reads cleanly, or why it does not.
export interface RunSummary {
  ref: string // `<workflow>/<run>`
  workflow: string
  run: string
  dir: string // project-relative
  title?: string // the same result title as the opened run
  workflowName?: string // name from the run's definition in force
  problem?: FileProblem & { code?: string }
  created?: string
  updated?: string
  seq?: number
  execution?: ExecutionState
  counts?: Record<string, number>
  waiting?: { node: string; holder: string }[]
  ready?: string[]
  failed?: string[]
  input?: 'person' | 'agent' // who the run's request is from
  executor?: string // the agent identity
  executorHost?: string // the execution host that launches it (p6)
  pendingInstructions?: number // received and not acknowledged (p6)
  decision?: 'accepted' | 'rejected'
  hold?: { kind: string; by: string } // a hold in force (p8 ex1)
  status?: import('./status.ts').RunStatus // the shared reading (p8 ex1, shared/status.ts)
  ended?: string | null // when the execution ended (expo p2)
  // expo p2: what the person has seen of it, derived at read time (docs/reviews.md *Looked over together*)
  level?: import('./run.ts').RunLevel
  levelOf?: Omit<ReturnType<typeof import('./run.ts').runLevel>, 'level'>
}

export interface RunFile { name: string; size: number; modified: string }

// What a bundled workflow is compared with: the current source in devdocs/workflows.
export interface SourceComparison {
  workflow: string
  status: 'same' | 'changed' | 'deleted' | 'unreadable'
  source?: string // where the bundle was copied from
  file?: string // where the workflow id is now
  renamed?: boolean // the id now lives in another file of devdocs/workflows
  detail?: string
}

export interface RelatedRun {
  ref: string
  execution?: ExecutionState
  seq?: number
  problem?: string // missing, unreadable, inconsistent …
}

// A commit of the repository that owns devdocs (server/devdocs.ts):
// `root` in directory mode, `devdocs` in submodule mode. `root` names the
// project root commit whose gitlink was followed, when one was.
export interface HistoryRev { owner: 'root' | 'devdocs'; commit: string; subject: string; date: string; root?: string }

export interface RunResponse {
  workspace: string
  ref: string
  dir: string
  rev?: string // the owning repository's commit, when the run was read from history
  revInfo?: HistoryRev
  record?: RunRecord
  problem?: FileProblem & { code?: string }
  // fixes/longtask_board p3: the run's folder was deleted after its keep; what is shown is its record, read-only (or nothing but this).
  deleted?: { at: string; by: string; why: string; state: string | null; cancelled: boolean }
  // controllable_run p1: a deleted run whose declaration committed no run.json (record: documents | none):
  // its summary, from the committed summary.json or from its tombstone, and which of the two it is.
  summary?: { from: 'summary.json' | 'tombstone'; summary: import('./runSummary.ts').RunRecordSummary }
  bundle: Record<string, { file: string; workflow?: Workflow; problem?: string; text?: string }>
  // Adjusted revisions of the root workflow (p7), in order; the last is in force.
  revisions?: { revision: string; file: string; workflow?: Workflow; text?: string }[]
  sources: SourceComparison[]
  files: RunFile[]
  predecessor?: RelatedRun
  artifacts: { path: string; exists: boolean }[]
  catalog?: RunCatalog // what the run was given of the person's node catalog (p7/ex1)
  // ch-0012 p1 (docs/workers.md *Placement*): the required worker, what chose it otherwise, the current assignment,
  // the constraint in force and its revision, from the one calculation every path to execution uses.
  placement?: import('./run.ts').PlacementFacts
  // ch-0012 p3 (docs/runs.md *Transfers*): the run's open transfer, with who holds its next move and what it waits for.
  transfer?: import('./run.ts').Transfer & { next: { holder: string; text: string }; progress?: import('./run.ts').TransferProgress }
  // ch-0012 p4: once nothing is open, the last closed transfer's compact outcome (how it ended, where, when).
  lastTransfer?: import('./run.ts').TransferProgress
  // Where the run's files are (p9, docs/storage.md): its own working copy
  // (with its branch), or the project workspace.
  place?: { kind: 'run-copy'; branch: string | null } | { kind: 'project' }
  // Shared-area references, input sets and outputs as this host reaches them
  // now (project_migration p6, docs/shares.md): a bounded stat, never a hash;
  // `url` is where the LAN downloads them.
  shares?: { references: ShareAvailability[]; inputs: Record<string, ShareAvailability>; outputs: Record<string, ShareAvailability> }
}
export interface ShareAvailability { ref: string; state: 'ok' | 'unknown-share' | 'unmounted' | 'unavailable' | 'absent' | 'outside' | 'not-a-folder' | 'not-a-file'; url: string | null }

export interface RunOpResponse { ok: true; seq: number; record: RunRecord }

// ---- the agdev dashboard (p4) -----------------------------------------------------

// Where a listed fact was read and when. A fact that could not be read
// carries `error` instead of a value: unavailable is never shown as empty.
export interface Observation { source: string; at: string; error?: string }

export interface DashboardWorkspace {
  id: string
  label: string
  host: string
  available: boolean
  reason?: string
  runs?: { ongoing: number; waitingOnPerson: number; problems: number; list: { ref: string; execution?: string; waiting: { node: string; holder: string }[] }[] }
  runsError?: string
}

// shared_remote p1: a repository used in place on another installation's Gitea: its clone URL and default branch.
export interface SharedRemote { url: string; branch: string }
export interface DashboardProject {
  id: string
  root: { key: string; fullName?: string; htmlUrl?: string; error?: string; remote?: SharedRemote }
  name?: string
  intent?: string
  devdocs?: string
  definition: Observation // where name, intent and devdocs mode were read
  workspaces: DashboardWorkspace[]
  // bette_gui p1: where its runs are performed (its committed execution.node, else where its recent attempts
  // ran, else the area's default node: ProjectExecutionView) and its project services (docs/services.md), summarized.
  execution?: { node: string; from: 'project' | 'recent' | 'default'; known: boolean }
  services?: { service: string; node: string; status: string; url: string | null }[]
}

export interface RepositoryUse { project: string; path: string; source: string; at: string }

export interface DashboardRepository {
  key: string
  category: 'root' | 'devdocs' | 'study' | 'wedo' | 'catalog' | 'other'
  description: string
  registered: { owner: string; name: string }
  remote?: SharedRemote
  gitea: { state: 'ok' | 'renamed' | 'missing' | 'unknown'; fullName?: string; htmlUrl?: string; description?: string; empty?: boolean; error?: string; at: string }
  usedBy: RepositoryUse[]
  usageUnknown: { project: string; error: string }[] // projects whose usage could not be read
}

export interface DashboardResponse {
  at: string
  registry: { path: string; exists: boolean }
  gitea: { state: 'ok' | 'unconfigured' | 'unreachable'; url?: string; owner?: string; error?: string }
  executor: { state: 'available' | 'unavailable' | 'unknown' | 'not-configured'; detail?: string; at?: string }
  // project_migration p7: every execution node (worker) and its last contact.
  workers?: { id: string; label: string; local: boolean; default?: boolean; state: 'available' | 'unavailable' | 'unknown'; at: string | null; detail: string }[]
  projects: DashboardProject[]
  repositories: DashboardRepository[]
  // Workspaces registered without a project entry (local-only projects).
  unlinkedWorkspaces: DashboardWorkspace[]
}

export interface AgdevStep { name: string; status: 'done' | 'kept' | 'failed'; detail: string }
export interface AgdevResult { ok: boolean; message: string; steps?: AgdevStep[]; [k: string]: unknown }

// The published source a workspace's project offers (improve_wfrun p1,
// server/published.ts), and the workspace beside it (server/workspaceSync.ts).
export interface PublishedSourceView {
  schema: string; kind: 'published'; project: string; selector: 'default-branch' | 'commit'
  repository: string; branch: string; commit: string
  definitions: { path: string; repository: string; commit: string } | null
  fetch: { state: 'fresh' | 'recent' | 'stale'; at: string; error?: string }
}
// What a definition reading is, for published, draft and run reads alike
// (workflow_editor p20, docs/drafts.md). `definition` is where the bytes are:
// in submodule mode its repository is the submodule, at the commit `root` pins.
export interface DefinitionDescriptor {
  schema: string; kind: 'published' | 'draft' | 'run'; project: string; workflow: string | null; file: string
  definition: { repository: string; path: string; revision: string } | null
  root: { repository: string; branch: string; commit: string } | null
  digest: string | null
  fetch?: { state: 'fresh' | 'recent' | 'stale'; at: string; error?: string }
  draft?: { id: string; revision: number }
  run?: { ref: string; revision: string }
}
export interface RepoRelationView { path: string; head: string | null; branch: string | null; published: string | null; relation: 'same' | 'behind' | 'ahead' | 'diverged' | 'unknown'; behind: number | null; ahead: number | null; dirty: number; initialized: boolean; problem?: string }
export interface WorkspaceRelationView { workspace: string; project: string; source: PublishedSourceView; observed: string; root: RepoRelationView; submodules: RepoRelationView[]; summary: string; next: 'none' | 'sync' | 'resolve-by-hand' }
export interface PublishedResponse { source: PublishedSourceView; workflows: WorkflowSummary[]; problem?: string; relation: WorkspaceRelationView | { problem: string } }
export interface SyncResultView { ok: boolean; workspace: string; source: PublishedSourceView; steps: { path: string; before: string | null; after: string | null; state: string; detail: string }[]; relation: WorkspaceRelationView; message: string; recovery?: string }

// GET api/site (agedev_selfassembly p2, docs/site.md): what the pages show about this
// installation. A name, link or parent that is unusable is null, with why in problems.
export interface SiteView {
  schema: string
  name: string | null
  instance: string | null
  gitea: string | null
  parent: { name: string; url: string } | null
  // Links this installation adds to the Catalog page (site.json catalogLinks); none by default.
  // A url is http(s), or a path below this service's own route (the page resolves it against its base).
  catalogLinks: { name: string; url: string }[]
  // The release this service runs, from its RELEASE.json; null when it has none (a source checkout).
  release: { commit: string; built: string | null; commitUrl: string | null } | null
  // The workbench (aggressive_modularization p1, docs/summon.md): the address of the service `workbench` of the
  // project that fills the workbench-page role, while that service runs; null without the role or while it does not.
  workbench?: { project: string; url: string } | null
  problems: string[]
}

// The management read model (GET api/manage; improve_multinodes p4, docs/management.md):
// this installation, its directly configured peers and what it last heard
// from each. Only what this installation knows: no peer is asked on read.
export type ManageSample = import('./views/peers.ts').InstallationSample
export interface ManageIdentity { name: string | null; host: string | null; dashboard: string | null }
export interface ManageLocal extends ManageIdentity {
  instance: string | null
  release: { commit: string; built: string | null } | null
  lifecycle: { sample: ManageSample | null; age: number | null; problem: string | null }
}
export interface ManageOperation {
  id: string; dir: 'out' | 'in'; peer: string; commit: string; reason: string; created: string; acknowledged: string; code: string | null; lifecycle: string | null
  phase: string | null; terminal: boolean; history: { state: string; at: string }[]; selected: string | null; serving: string | null; healthy: boolean | null; verified: boolean; partial: boolean; heard: string | null; outcome: string
}
export interface ManagePeer {
  instance: string; label: string; parentage: 'parent' | 'child' | 'none'; grant: string[]; manage: string[]
  enrollment: { state: 'none' | 'pending' | 'partial' | 'mutual' | 'contradictory' | 'cycle'; detail: string }
  heard: { you: string; grants: string[]; manages: string[]; ancestry: string[] } | null; heardAt: string | null
  capabilities: string[]; capabilitiesSeen: string | null
  identity: (ManageIdentity & { received: string }) | null
  observation: { state: 'fresh' | 'stale' | 'unknown'; detail: string; body: { at: string; refused: string | null; sample: ManageSample | null; sampleAge: number | null; problem: string | null } | null; received: string | null; asked: string | null } | null
  operations: ManageOperation[]
}
export interface ManageResponse {
  configured: boolean; config: 'ok' | 'disabled' | 'invalid'; reason: string | null; at: string
  local: ManageLocal; self: string | null; ancestry: string[]; peers: ManagePeer[]
}

// cluster_building p2 (GET api/cluster/projects): every installation's projects as the
// directory has them, with the pages a person needs on each installation.
export interface ClusterProjectItem {
  id: string; name: string | null; intent: string; state: string; repository: string | null; head: string | null
  because: string[]; cluster: string | null; workflows: { id: string; name: string | null }[]; problem: string | null; page: string | null
}
export interface ClusterInstallation {
  instance: string; name: string | null; host: string | null; state: 'fresh' | 'stale' | 'unavailable'; via: string | null; fetched: string | null; error: string | null
  advertised: boolean
  about: string | null // cluster_building p3: what the installation is for, in the owner's words
  pages: { dashboard: string | null; conversations: string | null; catalog: string | null }
  offers: { project: string; workflow: string; problem: string | null; derived: string | null }[]
  projects: ClusterProjectItem[]
}
export interface ClusterProjectsResponse { source: string | null; fetched: string | null; stale: string | null; self: string | null; installations: ClusterInstallation[] }
