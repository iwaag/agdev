// The browser contract for server/workflowProposals.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import { lineDiff } from '../nodeCatalog.ts'
import type { SharedDef } from '../sharedWorkflow.ts'

export const WORKFLOW_ACTIONS = ['revise', 'create', 'link', 'retire', 'insufficient'] as const
export type WorkflowAction = typeof WORKFLOW_ACTIONS[number]
export type Kind = SharedDef['kind']
export type ItemState = 'open' | 'adopted' | 'declined' | 'recorded' | 'superseded' | 'withdrawn'

export interface WorkflowItem {
  n: number; action: WorkflowAction; kind: Kind; id: string
  targetRevision: number | null // the revision read; null for create
  before?: string // the stored file when it was read (revise, link, retire)
  text?: string // revise, create: the whole new file
  passage?: string; reason: string
  state: ItemState
  decided?: { by: string; at: string; commit?: string; revision?: number; note?: string }
}
export interface WorkflowReading { id: string; braindump: string; version: number; revision: string; by: string; run?: string; at: string; none?: string; items: WorkflowItem[] }
export type WorkflowItemView = WorkflowItem & { stale: string | null; diff: ReturnType<typeof lineDiff> }
export interface WorkflowGroundView { kind: Kind; id: string; revision: number; passage: string; note?: string }

export interface WorkflowReadingView {
  braindump: string; revision: string | null; version: number; writable: boolean
  reading: (Omit<WorkflowReading, 'items'> & { items: WorkflowItemView[] }) | null
  grounds: WorkflowGroundView[] // the shared workflows and fragments whose origin names this braindump
  store: { kind: Kind; id: string; revision: number; name: string; scope: string; intent: string; grounded: string[] }[]
}

// The card's brief per braindump (GET api/catalog `sharedWorkflows`).
export interface WorkflowBrief { open: number; stale: number; grounds: number; reading?: { by: string; at: string; none?: string } }
