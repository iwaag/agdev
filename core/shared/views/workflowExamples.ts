// The browser contract for server/workflowExamples.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import type { SharedDef } from '../sharedWorkflow.ts'

export type Kind = SharedDef['kind']
export interface Requirement { id: string; revision: number }

export interface WorkflowExample {
  path: string; kind: Kind; id: string; revision: number
  requires: { templates: Requirement[]; fragments: Requirement[] }
  cited?: { braindump: string; passage: string }[]
  definition: Record<string, unknown> // as published (no grounds)
  def: SharedDef // the definition as read (validated in shape)
}
export type WorkflowExampleState = 'new' | 'same' | 'exists' | 'adopted' | 'upstream-changed' | 'skipped' | 'unadoptable'
export interface WithIt { kind: 'template' | 'fragment'; id: string; revision: number; as: string; how: 'adopt' | 'follow' | 'same' }

export interface WorkflowExampleView {
  path: string; kind: Kind; id: string; revision: number; name: string; intent: string
  problem?: string // not an example
  state?: WorkflowExampleState; words?: string; reason?: string
  proposedId?: string; local?: { id: string; revision: number; origin?: SharedDef['origin']; builtin?: boolean }
  withIt?: WithIt[] // adopted with it in the same decision, or followed
  text?: string // the file an adoption as shown would write
  diff?: { op: ' ' | '-' | '+'; line: string }[] // from the local one (or nothing) to that file
  requires?: WorkflowExample['requires']; cited?: WorkflowExample['cited']
}
