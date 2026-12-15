import type { CommandDecl, CommandDiagnostic, ProjectHelp, StaleCode } from './commands.ts'
// Project services (fixes/project-services, docs/services.md): what the
// coordinator wants each execution node to run, and what a node reports.
export const SERVICES_SCHEMA = 'ag.wfe-services.v1'

// One declared service of one project, resolved for the node that runs it:
// the project's root repository at the commit of its default branch.
export interface DesiredService {
  project: string
  service: string
  description: string
  node: string
  repository: { owner: string; name: string; url: string } // url: as the coordinator clones it; a node prefers its own Gitea setting
  branch: string
  commit: string
  start: string
  cwd: string
  port: number | null
  health: string
  watch: string[]
  // service_needs p1: the names of the secrets it declares (never a value); absent in a file written before.
  secrets?: string[]
  // ensure_notification p3: the path its person's requests are read from (docs/person-requests.md *Service providers*)
  requests?: string
  // service_needs p2: the port of every service of the project that declares one, by variable name
  // (AGDEV_SERVICE_PORT_<NAME>), whatever node runs it. In a trial: the tried services' trial ports, the others' live ports.
  ports?: Record<string, number>
  // service_needs p2: present when this is a trial of a run's commit, beside the live service (docs/services.md, Trials).
  // `port` is then the trial's port, `commit` and `branch` the run's.
  trial?: TrialMark
  // agdev_core_redesign p9: the declaration digests of its version-2 operations (verb → digest), given to the process at
  // start as AGDEV_SERVICE_COMMANDS; `grants` when one of them writes: it is then given its grant key (AGDEV_SERVICE_GRANT_KEY).
  commandDigests?: Record<string, string>
  grants?: boolean
}
// `run`: <project>/<workflow>/<run>. `asked` names one asking: a node that finds another one starts the trial's data anew.
export interface TrialMark { id: string; run: string; asked: string; data: 'empty' | 'copy' }
export const TRIALS_SCHEMA = 'ag.wfe-service-trials.v1'
// One asked trial: the services of a project at a run's commit. <area>/.local/services/trials.json holds them.
export interface Trial {
  id: string
  project: string
  workspace: string
  workflow: string
  run: string
  commit: string
  branch: string
  data: 'empty' | 'copy'
  asked: string
  ends: string // 48 hours after it was asked; asking again starts the count anew
  by: string
  services: DesiredService[] // each marked `trial`, on its node, with its trial port
}
export interface TrialsFile { schema: typeof TRIALS_SCHEMA; trials: Trial[] }
export const trialRun = (t: Pick<Trial, 'project' | 'workflow' | 'run'>) => `${t.project}/${t.workflow}/${t.run}`
// The key a service's secrets are kept and given under: a trial has its own (never the live value).
export const secretKeyOf = (d: Pick<DesiredService, 'project' | 'service' | 'trial'>) => `${d.project}/${d.service}${d.trial ? '@trial' : ''}`
// annotator-api → AGDEV_SERVICE_PORT_ANNOTATOR_API. Two ids never give one name: an id holds no `_`.
export const portVar = (service: string) => `AGDEV_SERVICE_PORT_${service.toUpperCase().replace(/-/g, '_')}`
// One declared or set secret of a service, as the views show it: never the value.
export interface ServiceSecretState { name: string; declared: boolean; set: boolean; since: string | null; digest: string | null }
export const secretMissing = (project: string, service: string, names: string[]) =>
  `secret${names.length === 1 ? '' : 's'} ${names.map(n => `\`${n}\``).join(', ')} ${names.length === 1 ? 'is' : 'are'} not set for \`${project}/${service}\`; the owner sets ${names.length === 1 ? 'it' : 'each'} with \`agdev core services secret set ${project}/${service} ${names.length === 1 ? names[0] : '<NAME>'} -\` (the value on standard input) on the coordinator's host`

export interface ServiceProblem { project: string; service?: string; detail: string }

// <area>/.local/services/desired.json: written by the coordinator's pass.
// `projects` is the pass's memo (when each project was last read and what it
// declared), so projects without services are read rarely.
export interface DesiredFile {
  schema: typeof SERVICES_SCHEMA
  at: string
  services: DesiredService[]
  problems: ServiceProblem[]
  // `node` (bette_gui p1): the project's own `execution.node` at that commit, '' when it names none (the area's default applies); absent in a memo written before it was kept.
  projects: Record<string, { checked: string; commit: string | null; services: number; node?: string }>
  // agdev_core_redesign p2 (docs/services.md *Commands*): per project, the commands its services declare at the
  // commit last read, with their diagnostics. Absent in a file written before, and for a project never read since.
  commands?: Record<string, ProjectCommandsEntry>
}
// `read`: when the declarations were last read successfully (null: never). `stale`: the last pass could not read
// them, so these are of `commit` (the earlier read). Never part of what restarts a service.
// `help` (p8): the project's own help of the same read (the top-level `cli` of project.yaml), absent when it gives none
// or in a file written before. A successful read replaces the whole entry, so help and operations are always of one commit.
export interface ProjectCommandsEntry { commit: string | null; read: string | null; commands: CommandDecl[]; diagnostics: CommandDiagnostic[]; help?: ProjectHelp; stale?: StaleCode }

// What a node says about one service it holds. `commit` is its checkout's;
// `started` the commit the running process was started from (they differ
// when `watch` let a commit pass without a restart).
export type ServiceState = 'running' | 'starting' | 'unhealthy' | 'failed' | 'stopped'
export interface ServiceReport {
  project: string
  service: string
  state: ServiceState
  commit: string | null
  started: string | null
  pid: number | null
  since: string | null
  restarts: number
  detail: string
  at: string
  trial?: string // service_needs p2: the trial's id when this is a tried service, not the live one
}

// A view row: the declaration beside the report of its node.
export type ServiceStatus = 'running' | 'behind' | 'starting' | 'unhealthy' | 'failed' | 'stopped' | 'not-reported' | 'node-silent' | 'undeclared'
export interface ServiceView {
  project: string
  service: string
  description: string
  node: string
  desired: DesiredService | null // null: reported by a node, no longer declared (it stops it at its next pass)
  report: ServiceReport | null
  status: ServiceStatus
  detail: string
  // bette_gui p1: where a person finds it. `address` is the node's host name as the node reports it (null: a node
  // that has not said); `url` the service's port there; `paths` its checkout and log on the node's own disk.
  address: string | null
  url: string | null
  paths: { checkout: string; log: string } | null
  // service_needs p1: the secrets it declares and whether the owner set each (names and state, never a value).
  secrets?: { name: string; set: boolean; since: string | null }[]
}
// Where a project's runs are performed (bette_gui p1). `node`: the one its committed project.yaml names
// (`from: project`); else the node most of its attempts of the last 14 days ran on (`recent`: a run placed by
// default may be moved by coordination or named by its request); else the area's default node (`default`).
// `named`: project.yaml's own; `areaDefault`: the area's; `recent`: every node of those attempts, most first.
// `known`: the node is a worker of this area. A workflow may name another node for its own runs.
export interface RecentNode { node: string; attempts: number; last: string }
export interface ProjectExecutionView { project: string; node: string; from: 'project' | 'recent' | 'default'; named: string | null; areaDefault: string; recent: RecentNode[]; known: boolean; label: string; local: boolean; state: 'available' | 'unavailable' | 'unknown'; at: string | null; address: string | null }
// service_needs p2: one tried service of a run, beside the live one of the same name (which may not exist yet).
export interface TrialServiceView {
  id: string
  project: string
  service: string
  run: string // <project>/<workflow>/<run>
  workspace: string
  ref: string // <workflow>/<run>
  node: string
  commit: string
  data: 'empty' | 'copy'
  asked: string
  ends: string
  port: number | null
  report: ServiceReport | null
  status: ServiceStatus
  detail: string
  address: string | null
  url: string | null
  secrets?: { name: string; set: boolean; since: string | null }[]
}
// `execution`: present when the view was asked for one project. `trials`: absent from a service of an older release.
export interface ServicesView { at: string | null; services: ServiceView[]; problems: ServiceProblem[]; execution?: ProjectExecutionView; trials?: TrialServiceView[] }
export function trialLine(t: TrialServiceView): string {
  return `  trial of ${t.run} at ${t.commit.slice(0, 7)}: ${t.project}/${t.service} on ${t.node}${t.port ? ` port ${t.port}` : ''}: ${t.status}${t.report?.pid ? `, pid ${t.report.pid}` : ''}, since ${t.asked}, ends ${t.ends}${t.url ? `, ${t.url}` : ''}${t.secrets?.length ? `, secrets ${t.secrets.map(s => `${s.name} ${s.set ? 'set' : 'MISSING'}`).join(', ')}` : ''}${t.detail ? ` — ${t.detail}` : ''}`
}

export function serviceLine(v: ServiceView): string {
  const at = v.report?.commit ? ` at ${v.report.commit.slice(0, 7)}` : ''
  const want = v.desired && v.report?.commit !== v.desired.commit ? ` (main is ${v.desired.commit.slice(0, 7)})` : ''
  return `${v.project}/${v.service} on ${v.node}: ${v.status}${at}${want}${v.report?.pid ? `, pid ${v.report.pid}` : ''}${v.report?.since ? `, since ${v.report.since}` : ''}${v.secrets?.length ? `, secrets ${v.secrets.map(s => `${s.name} ${s.set ? 'set' : 'MISSING'}`).join(', ')}` : ''}${v.detail ? ` — ${v.detail}` : ''}`
}
