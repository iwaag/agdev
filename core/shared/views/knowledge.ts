// The browser contract for server/knowledge.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import type { FailureState, FetchInfo } from './access.ts'

export const KNOWLEDGE_SCHEMA = 'ag.wfe-knowledge.v1'

export interface CollectionRef {
  id: string // <project>:<area>, or repo:<owner>/<name>: never a checkout path
  kind: 'study' | 'wedo'
  form: 'root-local' | 'shared'
  follows?: string // update_from_parent p1: a followed copy's home (docs/summon.md *Follow*)
  project?: string
  area?: string
  description?: string
  repository?: string // shared: owner/name
  registered?: boolean
  usedBy: { project: string; path: string }[]
}
export interface FindingReference { role: string; ref: string; by?: string; note?: string }

export interface Finding {
  qid: string
  id: string
  title: string
  summary: string
  categories: string[]
  tags: string[]
  status?: string
  references: FindingReference[]
  metadata: Record<string, unknown>
  collection: string
  kind: CollectionRef['kind']
  repository: string
  commit: string
  path: string // in the repository at that commit
  sha256: string
  body: string
  unpublished: boolean // read from a working tree with uncommitted changes
}
export interface DocumentProblem { path: string; code: 'invalid-header' | 'duplicate-id' | 'too-large'; message: string }

export interface CollectionRead extends CollectionRef {
  state: 'read' | FailureState
  problem?: string
  declaration?: { kind?: string; maintenance?: string; maintainer?: string; supplementer?: string }
  revision?: { repository: string; commit: string; selector: string; resolvedBy: string; pinnedBy?: { repository: string; commit: string }; fetch?: FetchInfo; unpublished?: boolean }
  findings: Finding[]
  unstructured: string[] // documents under findings/ without a metadata header
  problems: DocumentProblem[]
}

export interface KnowledgeList {
  schema: typeof KNOWLEDGE_SCHEMA
  findings: (Omit<Finding, 'body' | 'metadata'> & { body?: string })[] // bodies on request (a picker shows limits beside the choice)
  collections: Omit<CollectionRead, 'findings'>[]
  counts: Record<string, number>
  gitea?: string // base URL, for links to a document at its commit
}
export type ReferenceState = 'resolved' | 'missing' | 'unchecked'
export interface ResolvedReference extends FindingReference { state: ReferenceState; reason?: string; target?: string; path?: string; rev?: string; view?: string }
export interface FindingDetail { schema: typeof KNOWLEDGE_SCHEMA; finding: Omit<Finding, 'references'> & { references: ResolvedReference[] }; revision: NonNullable<CollectionRead['revision']>; declaration?: CollectionRead['declaration']; document?: string }

export interface DecisionView {
  finding: string
  // The node the entry says it is about (improve_workflow p3). Absent: a run-level
  // record. `unknown` names no node of any revision of this run, and stays visible.
  node?: string
  nodeState?: 'known' | 'unknown' | 'unchecked'
  decision: string
  reason?: string
  state: 'resolved' | 'different' | 'missing' | 'unpublished' | 'unchecked' | 'none' | 'invalid'
  detail?: string
  recorded?: { repository?: string; commit?: string; path?: string; sha256?: string; title?: string }
  atRevision?: { title: string; path: string; sha256: string; summary: string }
  current?: { commit: string; path: string; sha256: string; title: string; changed: boolean } | { problem: string }
  work: { ref: string; state: 'found' | 'missing' | 'unchecked' }[]
  verification: { ref: string; state: 'found' | 'missing' | 'unchecked' }[]
  entry: Record<string, unknown>
}
export interface DecisionsResult { schema: typeof KNOWLEDGE_SCHEMA; run: string; files: string[]; decisions: DecisionView[]; problems: string[] }
