// The browser contract for server/summon.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import type { NodeProvider } from './nodeCatalog.ts'
import type { ExampleView } from './nodeExamples.ts'
import type { WorkflowExampleView } from './workflowExamples.ts'

export interface RoleHolder { project: string; workspace: string; workflow?: string }
export type Applied = 'applied' | 'adopted' | 'created' | 'ahead' | 'differs' | 'absent' | 'unwired'

export interface EntryStatus {
  project: string; state: string; commit: string; present: string | null; repository: string | null
  upstream: { url: string; commit: string; at?: string } | null
  workspace: string | null; roles: { planned: string[]; inEffect: string[] }
  applied: Applied; detail: string
}

// The views a page reads (the browser contract; shared/views/summon.ts).
export interface SummonStatus {
  plan: string | null; catalog: string | null
  rolesFile: { plan: string; catalog: string; applied: string } | null
  roles: { [k: string]: RoleHolder | null }
  entries: EntryStatus[]; journal: Record<string, unknown> | null; note: string
  // purify_agdev p2: what each deployed role serves now (its pointer in the area) and how its last deployment ended.
  deployments?: DeploymentStatus[]
}
export interface DeploymentStatus {
  role: string; holder: string | null; dir: string; pointer: string; serving: string | null
  last: { project: string; status: 'done' | 'failed'; at: string; serving: string | null; detail: string } | null
}

export interface StyleRequestView {
  ok: boolean; user: string; catalog: string; source: string; commit: string; reading: 'published' | 'whole'
  projects: { project: string; description: string; roles: string[] }[]
  examples: (ExampleView | { path: string; problem: string })[]
  nodes: { provider: NodeProvider; problem?: string }
  workflows: { examples: WorkflowExampleView[]; problem?: string }
  workspace: string | null; workflow: 'propose'; text: string; summonerProblem?: string
}
