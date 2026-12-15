// The browser contract for server/manifests.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import type { ReviewPolicy } from '../cycle.ts'

export interface ManifestEdit { revision: number; at: string; by: string; sha256: string; note?: string; proposal?: string; clause?: string }
export interface ManifestProposal { id: string; base: number; text: string; by: string; note: string; at: string; run?: string; state: 'pending' | 'applied' | 'dismissed'; resolved?: { at: string; by: string; revision?: number } }

export interface ManifestVersion {
  version: number; sha256: string; bytes: number; at: string; by: string; revision: number
  catalog: { commit: string; path: string }
  // From before p4: the conversation record's version this one is (migration).
  legacy?: string
  // situation_aware_workflow p1 (docs/manifests.md *Review policy*): the review the person agreed to for the
  // ordinary cycle, accepted with this version or bound to it afterwards by its clause.
  reviewPolicy?: ReviewPolicy
}

// Where the wish was said: a message of a conversation, or a braindump of the catalog.
export interface ManifestWish { conversation?: string; message?: number | null; text?: string | null; braindump?: string; commit?: string }
export interface ManifestRoom { conversation: string; at: string; by: string }

export interface ManifestRecord {
  kind: 'ag.manifest-draft.v2'
  id: string
  title: string
  wish: ManifestWish | null
  rooms: ManifestRoom[]
  state: 'drafting' | 'accepted'
  opened: { at: string; by: string; run?: string }
  draft: { revision: number; text: string; at: string; by: string }
  edits: ManifestEdit[]
  texts: Record<string, string>
  proposals: ManifestProposal[]
  versions: ManifestVersion[]
  closed?: { at: string; by: string; version: number }
  // The acceptance being committed (a receipt): cleared once its commit is read back.
  pending?: { op: string; version: number; revision: number; sha256: string; at: string; by: string; reviewPolicy?: ReviewPolicy }
  // situation_aware_workflow p1: the review policy proposed with the draft, shown to the person beside the text and
  // accepted with it (its digest is part of the acceptance). Null/absent: the version gets no policy.
  policy?: DraftPolicy
  titles?: { at: string; by: string; title: string }[]
  // ensure_notification p2 (docs/manifests.md *Asking for acceptance*): an explicit request that the person accept this
  // exact draft (revision, text hash, policy digest or its absence). Editing a draft asks nothing; a later edit or
  // policy change supersedes the request; an acceptance of exactly that text settles it.
  acceptance?: AcceptanceRequest[]
  // Copied from an earlier record (big_long_task p4 migration).
  imported?: { from: string; at: string; by: string; note: string }
}
export interface AcceptanceRequest {
  id: string; revision: number; sha256: string; policySha256: string | null
  why: string; evidence: string[]; blocks?: string[]; by: string; at: string; receipt: string
  state: 'open' | 'accepted' | 'superseded' | 'withdrawn'
  closed?: { at: string; by: string; how: string; version?: number }
}
export interface DraftPolicy { policy: Pick<ReviewPolicy, 'ordinaryCycle' | 'clause' | 'points'> & { note?: string }; sha256: string; by: string; at: string; revision: number }

// The browser contract (shared/views/manifests.ts).
export interface ManifestSummary {
  id: string; title: string; state: ManifestRecord['state']; rooms: string[]; wish: ManifestWish | null
  draft: { revision: number; at: string; by: string; sha256: string; accepted: boolean }
  pendingProposals: number
  accepted: { version: number; ref: string; sha256: string; at: string; by: string; commit: string; page: string | null } | null
  page: string | null
}

export interface CatalogManifest {
  id: string; title: string; wish: ManifestWish | null; rooms: string[]
  // From the catalog: the accepted versions (absent: never accepted, a draft only).
  current: number | null
  versions: { version: number; sha256: string; bytes: number; accepted: { by: string; at: string }; draftRevision: number; commit?: string; formerly?: string }[]
  // From the draft record on this installation (absent: accepted elsewhere, or the record is gone).
  draft: { state: 'drafting' | 'accepted'; revision: number; at: string; by: string; pendingProposals: number } | null
  page: string | null; problem?: string
}
