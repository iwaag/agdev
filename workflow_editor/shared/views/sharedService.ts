// The browser contract for server/sharedService.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import type { SharedReference, Workflow } from '../model.ts'
import type { SharedDef, SharedParameter } from '../sharedWorkflow.ts'
import type { SharedSource } from './sharedWorkflows.ts'

export type Kind = SharedDef['kind']
export interface SharedChild { web: string; page: string | null; commit: string; stale: boolean; validatedAt: string }
export interface SharedRevision { commit: string; at: string; author: string; subject: string }

export type SharedListingView =
  | { state: 'unavailable'; problem: string; child: boolean; source?: undefined; sourceLine?: undefined; writable?: undefined; problems?: undefined; workflows?: undefined; fragments?: undefined; projects?: undefined }
  | {
    state: 'ok'; source: SharedSource; sourceLine: string; child: SharedChild | null; writable: boolean; problems: string[]; problem?: undefined
    workflows: { def: SharedDef; referring: Referrer[]; fragments: string[] }[]
    fragments: { def: SharedDef; usedBy: FragmentUse[]; fragments: string[] }[]
    projects: { project: string; workspace: string; name: string; references: string[] }[]
  }

export interface SharedOneView {
  def: SharedDef; text: string; path: string; source: SharedSource; sourceLine: string; child: SharedChild | null; writable: boolean
  revisions: SharedRevision[]; web: string; commitWeb: string; referring: Referrer[]; usedBy: FragmentUse[]; fragments: string[]
}

export type SharedCompareView =
  | { kind: 'workflow'; id: string; revision: number; stored: number; projects: Affected[]; runs: RunUse[]; check: string[]; positions?: undefined }
  | { kind: 'fragment'; id: string; revision: number; stored: number; positions: PositionEffect[]; runs: RunUse[]; check: string[]; projects?: undefined }
export interface SharedRunsView { revision: number; runs: RunUse[] }
export interface MaterializedView { project: string; workspace: string; text: string; workflow: Workflow; problems: string[]; notes: string[]; reference?: SharedReference }

export interface ProjectSharedView {
  project: string; writable: boolean
  has: { id: string; name: string; revision: number; scope: 'every-project' | 'on-reference'; parameters: Record<string, SharedParameter>; reference?: SharedReference; lacking: string[]; problems: string[]; ownCopy: string | null }[]
  could: { id: string; name: string; revision: number; parameters: Record<string, SharedParameter>; intent: string; ownCopy: string | null }[]
  dangling: string[]; source: string
}
export interface NamedBy { delegations: { project: string; workflow: string; node: string }[]; runs: RunUse[] }
export interface ReferenceResult { ok: boolean; dryRun?: boolean; namedBy: NamedBy | null; message: string; commit?: string; pushed?: boolean; publishError?: string }
export interface ReferenceFacts { reference: SharedReference | null; namedBy: NamedBy }
export interface PromotionView { workspace: string; text: string; taken: string[]; proposed: string[]; project: string; file: string }
export interface Referrer { project: string; workspace: string; name: string; reference?: SharedReference; lacking: string[]; problems: string[]; ownCopy?: string }

export type FragmentUse =
  | { kind: 'shared'; owner: string; ownerKind: Kind; at: string; with?: string[]; replace?: string[]; omit?: string[] }
  | { kind: 'project'; project: string; workspace: string; file: string; workflow: string; at: string; with?: string[]; replace?: string[]; omit?: string[] }
export interface Affected { project: string; workspace: string; state: 'unchanged' | 'changed' | 'problem' | 'new' | 'gone'; diff?: string; problems?: string[]; lacking?: string[]; ownCopy?: string; problem?: string }
export interface PositionEffect { use: FragmentUse; state: 'unchanged' | 'changed' | 'problem'; diff?: string; problems?: string[] }
export interface RunUse { project: string; workspace: string; workflow: string; run: string; state: string; revision: number; older: boolean; href: string }
