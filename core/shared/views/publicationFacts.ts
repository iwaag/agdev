// The browser contract for server/publicationFacts.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import type { RuleView } from './catalogRules.ts'

export interface ToolHold { request: string; repository: string; path: string; by?: string; at: string; note?: string; state: 'held' | 'integrated' | 'released' | 'withdrawn'; integrated?: { rev: string; at: string; note?: string }; released?: { rev: string; at: string } }
export interface PublicAt { public_commit: string; source_rev: string; published_at?: string; head: boolean }

export interface Selection {
  kind: 'tree' | 'file' | 'submodule' | 'run' | 'node' | 'workflow' | 'fragment'; key: string; group: string
  status: 'public' | 'public; source changed since' | 'selected, not published yet' | 'widening'
  because?: string; answer?: string | null; paths: string[]; count: number; edits: number; adds?: string[]
  public?: string; from?: string; exclude?: string[]; id?: string; files?: string[]; path?: string
  // bd-to-wfnode p3: a [[node]]'s derived public file and its change from the last publication
  revision?: number
  // general_workflow p5: a [[workflow]]'s or [[fragment]]'s too, with what it requires
  example?: { path: string; id?: string; revision?: number; text?: string; sha256?: string; cited?: string[]; left_out?: string[]; wording?: string[]; problem?: string; previous: string | null; change: 'new' | 'changed' | 'unchanged'; kind?: 'workflow' | 'fragment'; name?: string; requires?: { templates?: { id: string; revision: number }[]; fragments?: { id: string; revision: number }[] } }
}

export interface RepoFacts {
  id: string; name: string; path: string | null; source_rev: string; destination: string; visibility?: string; license?: string; because?: string; checkout: string
  public: { public_commit: string; source_rev: string; published_at?: string; scope_recorded: boolean } | null
  publications: number; answered_by: string; selections: Selection[]
  local: { path: string; because?: string; public: PublicAt | null }[]
  dropped: { key: string; kind: string; answer?: string; public_commit: string }[]
  staged: { operation?: string; public_commit: string; source_rev: string; staged_at?: string } | null
  conflict: { files: string[]; at: string } | null
  not_grounded: string[]; grounds_stale: string[]; holds: ToolHold[]
  rules?: { id: string; share: string; public: boolean; why: string }[]
}
export interface RunsFacts { project: string; source_rev: string; criterion: { rule?: string; proposal?: string; follows: string; braindump: string; sentence: string } | null; judged: string; selected: { id: string; files: string[]; because?: string }[]; local: string[]; unchanged_since_judged: number; runs: { id: string; kinds: Record<string, number>; development: string[]; texts: string[]; 'request.md': { bytes: number; private: string[]; forbidden: string[] } | null; 'report.md': { bytes: number; private: string[]; forbidden: string[] } | null }[]; problem?: string }
export interface ToolFacts { root: string; source_rev: string; project: string | null; problems: string[]; repositories: RepoFacts[]; holds: ToolHold[]; operation: { id: string; status: string; owner?: string; scope_answer?: string | null; completed_at?: string } | null; runs?: RunsFacts }

export interface Ground {
  value: string
  kind: 'rule' | 'answer' | 'project' | 'owner' | 'legacy' | 'missing' | 'unknown'
  words: string // one line for people
  rule?: { id: string; sentence: string; braindump: string; commit: string; adoptedBy: string; adoptedAt: string; share?: string; changed?: string }
  run?: { workspace: string; workflow: string; run: string; href: string }
  owner?: string
}

export type RequestState = 'blocked; contract update pending' | 'exclusion integrated' | 'removal from public head pending' | 'removal published' | 'kept local' | 'failed; protection retained' | 'withdrawn'
  | 'asked' | 'waiting for your answer' | 'answered' | 'done' | 'failed'

export interface PublicationRequest {
  id: string; kind: 'keep-local' | 'propose'; project: string; repository?: string; path?: string; items?: string[]
  by: string; at: string; note?: string; revision?: string
  run?: { workspace: string; workflow: string; run: string; href: string }
  queueProblem?: string
  // computed when read
  state?: RequestState; detail?: string; runState?: string
}

export interface PublicationFacts {
  project: string; workspace: { id?: string; path: string }
  readAt: string; revisionRead: string; sourceRev?: string; fetched?: boolean; fetchProblem?: string
  unavailable?: string; problems: string[]
  repositories: (Omit<RepoFacts, 'selections' | 'local'> & { ground: Ground; selections: (Selection & { ground: Ground; scopeGround?: Ground })[]; local: (RepoFacts['local'][number] & { ground: Ground })[] })[]
  operation: ToolFacts['operation']; holds: ToolHold[]
  runs?: RunsFacts & { criterionGround?: Ground }
  requests: PublicationRequest[]
  rules?: (NonNullable<RepoFacts['rules']>[number] & { rule?: RuleView })[]
}
export interface ScopeProposal { schema: string; version: string; repositories: { id: string; candidate_tree: string; source_rev: string }[]; items: { key: string; repository: string; selection: string; group: string; adds: string[]; because?: string }[] }

export interface PublisherQuestion {
  workspace: string; workflow: string; run: string; href: string; title?: string; target?: string
  uid?: string // ensure_notification p2: the run's identity; the person's request is question:<uid>/<question.id>
  question: { id: string; text: string; node: string | null; asked: string; to: string }
  proposal?: ScopeProposal; proposalProblem?: string
  binding?: import('../scopeChoice.ts').ScopeBinding // fixes/stall p3: the question's binding (the choice names its version, digest and event)
}
