// The browser contract for server/nodeProposals.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import type { TagContent } from '../expectations.ts'
import { type TemplateContent, type TemplateGround, contentDiff } from '../nodeCatalog.ts'

export const NODE_ACTIONS = ['revise', 'create', 'link', 'retire', 'insufficient', 'policy', 'tag'] as const
export type NodeAction = typeof NODE_ACTIONS[number]
export type ItemState = 'open' | 'adopted' | 'declined' | 'recorded' | 'superseded' | 'withdrawn'

export interface NodeItem {
  n: number; action: NodeAction
  template: string // the template it concerns; '' for a policy or tag item
  key?: string // tag: the tag key
  // the template's, the policy's or the tag's revision read (0: no policy yet, or a tag at
  // WFE's default wording); null for create
  targetRevision: number | null
  policy?: { before: string; text: string } // policy: the whole present text and the whole new one
  tag?: { before: TagContent | null; content: TagContent } // tag: the wording read (null: a new key) and the new one
  before?: TemplateContent // the template's content when it was read (revise, link, retire)
  content?: TemplateContent // revise: the whole new content; create: the new template
  passage?: string; reason: string
  state: ItemState
  decided?: { by: string; at: string; commit?: string; revision?: number; note?: string }
}
export interface NodeReading { id: string; braindump: string; version: number; revision: string; by: string; run?: string; at: string; none?: string; items: NodeItem[] }
export type NodeItemView = NodeItem & { stale: string | null; diff: ReturnType<typeof contentDiff> }

// `target` (use_braindump_more p4): what the ground grounds; `template` then reads "policy" or
// "tag:<key>", and `templateRevision` is the policy's or the tag's present revision.
export type GroundView = TemplateGround & { template: string; templateRevision: number; current: boolean; review: string | null; retired?: boolean; target?: 'template' | 'policy' | 'tag' }

export interface NodeReadingView {
  braindump: string; revision: string | null; version: number; provider: 'area' | 'catalog' | 'cluster'
  reading: (Omit<NodeReading, 'items'> & { items: NodeItemView[] }) | null
  grounds: GroundView[]
  templates: { id: string; revision: number; name: string; type: string; expectation: string; description: string; grounded: string[] }[]
  // use_braindump_more p4: the policy and the tags, as a reading proposes against them.
  policy: { revision: number; text: string } | null
  tags: { key: string; revision: number; label: string; about: string; meaning: string; adopted: boolean }[]
}

// The card's brief per braindump (GET api/catalog `nodes`).
export interface NodeBrief { open: number; stale: number; grounds: number; review: number; reading?: { by: string; at: string; none?: string } }
