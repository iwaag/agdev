// The browser contract for server/catalog.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import type { AttachmentKind, SummonEntry } from '../catalog.ts'
import type { Issue } from '../model.ts'
import type { ClusterProject } from './catalogCluster.ts'
import type { AskedLine } from './catalogDrafts.ts'
import type { FollowUpView } from './catalogFollowUp.ts'
import type { LinksView } from './catalogLinks.ts'
import type { Disclosure, PublicationCheck, RuleView } from './catalogRules.ts'
import type { Citation } from './citations.ts'
import type { GuidanceBrief, GuidanceRecord } from './guidance.ts'
import type { CatalogManifest } from './manifests.ts'
import type { NodeBrief, NodeReadingView } from './nodeProposals.ts'
import type { PublisherQuestion } from './publicationFacts.ts'
import type { WorkflowBrief, WorkflowReadingView } from './workflowProposals.ts'

// Brings the clone to Gitea's branch: cloned when absent, fetched when older
// than maxAgeMs (0: always), reset and cleaned. Returns the head commit.
// smoother_wfe p3: where a read of the catalog for the page spends its time. Waiting for the
// catalog's lock (another process or request holds it), synchronizing the clone with Gitea, and the
// rest (assembling the view) are summed per read; parts that run side by side are each counted, so
// the parts can exceed the whole. catalogViewTimed says them in the answer and, for a slow read, in the log.
export interface ReadTiming { totalMs: number; lockMs: number; syncMs: number }
export interface Change { commit: string; at: string; author: string }
export interface ReviewInfo { path: string; text?: string; updated: Change | null; published: boolean }

export interface BraindumpInfo {
  id: string; path: string; title: string; excerpt: string; text?: string
  updated: Change | null
  published: boolean // in the published part (publication/github.toml selects it)
  review: ReviewInfo | null
  // Derived from Git: the braindump's newest change is newer than its review's.
  changedAfterReview: boolean
  // user_catalog p6 ex1: optional tags (metadata.yaml beside it). The body's
  // last change is `updated`; the metadata's is its own fact. A tag change does
  // not make the review stale: tags do not change what became real.
  tags: string[]
  metadata: { path: string; updated: Change | null; problem?: string } | null
  // attach_to_braindump p1: the files metadata.yaml lists, in its order. A listed file that is
  // not there (removed by a Git edit) is shown by its name; a symbolic link is not read.
  attachments: AttachmentInfo[]
}
export interface AttachmentInfo { name: string; path: string; kind: AttachmentKind; present: boolean; size?: number; problem?: string }

// A preference (user_catalog p3): preferences/<name>.md, how the owner wants work done.
export interface PreferenceInfo { name: string; path: string; title: string; text: string; updated: Change | null; published: boolean }

// user_catalog p6: a folder of archived braindumps (braindumps/archive/<name>/).
// Only counted and linked: nothing below it is read as content.
export interface ArchiveInfo { name: string; path: string; braindumps: number; web: string }

// challenges.md: the index of what is not yet real. `stale` lists what
// changed under braindumps/ or challenges/ after the index's last change
// (derived from Git; a commit that only moves files does not count).
export interface IndexInfo { path: string; text: string | null; updated: Change | null; stale: (Change & { under: string })[]; note: string }

export interface ProjectGround {
  project: string
  registered: boolean
  workspace?: string // a registered workspace of the project on this host
  entry: SummonEntry | null // in this installation's plan
  braindumps: { id: string; title: string; excerpt: string; missing?: boolean }[]
  // bind_braindump_to_projects p1: what the owner bound to it in the plan, each with the note.
  // p2 from: 'entry' its own binding, 'plan' the plan-wide one (it binds the braindump no other way).
  bound: { id: string; title: string; note: string; from: 'entry' | 'plan'; missing?: boolean }[]
}

// The projects a braindump is bound to in this installation's plan.
// p2: these are the projects with a binding of their own (from: 'entry'); a plan-wide binding
// is the braindump's boundAll, given to every other project of the plan.
export interface BoundTo { project: string; note: string; from: 'entry' | 'plan' }
export interface BoundAll { note: string }
export type Bindings = { boundTo: BoundTo[]; boundAll: BoundAll | null }

export interface CatalogView {
  configured: true
  repository: string; web: string; branch: string; head: string; plan: string
  title: string
  person: string | null
  // cited (user_catalog p4): how many times it was cited by a message or a request here.
  // openProposals (user_catalog p6 ex2): the open proposals that can be applied, one line each on the card.
  // uncovered, rule (user_catalog p7): what the last link suggestion says no project serves; what an adopted rule says about it.
  // elsewhere (cluster_building p2): the projects made from it on other installations of the cluster.
  braindumps: (BraindumpInfo & { projects: string[] } & Bindings & { elsewhere: ClusterProject[]; cited: number; proposals: number; openProposals: { id: string; by: string; changes: { op: 'add' | 'remove'; tag: string }[] }[]; uncovered?: string; rule?: { never?: string; suggest?: string; selected: boolean } })[]
  // bind_braindump_to_projects p2: what the plan binds to every project.
  planBound: { id: string; title: string; note: string; missing?: boolean }[]
  // cluster_building p2: every project of the cluster grounded on this catalog, as the directory has them.
  clusterProjects: ClusterProject[]
  // user_catalog p7: asked texts (null when the drafts folder is not there), the link suggestion, the adopted rules.
  asked: AskedLine[] | null
  links: LinksView
  rules: RuleView[]
  publicationCheck: PublicationCheck | null
  // cluster_building p1: the cluster's catalog this installation reads (null: none).
  cluster: ClusterView | null
  // user_catalog p8: what the owner's words make of each project, and the default licence; what waits for the owner (one list, its count).
  disclosure: Disclosure | null
  waiting: WaitingView
  // user_catalog p8: the published part in one line each: last publication, and whether the public list changed since.
  publication: { workspace: string | null; last: { publicCommit: string; sourceRev: string; at: string } | null; changedSince: boolean; destination: string } | null
  // user_catalog p6 ex2: what the follow-up is doing (server/catalogFollowUp.ts).
  followUp: FollowUpView
  guidance: Record<string, GuidanceBrief>
  nodes: Record<string, NodeBrief>
  sharedWorkflows: Record<string, WorkflowBrief> // general_workflow p5
  preferences: PreferenceInfo[]
  // big_long_task p4: the manifests (manifests/<id>/), each with its accepted versions and this installation's draft.
  manifests?: CatalogManifest[]
  projects: ProjectGround[]
  plans: { name: string; intent: string; entries: number; problem?: string; errors: number; warnings: number }[]
  index: IndexInfo
  archived: ArchiveInfo[]
  challenges: ChallengesBrief
  issues: { where: string; issue: Issue }[]
  problems: string[]
}

// user_catalog p8 decision 17: everything that waits for the owner, at the top of the page; the count is on the navigation.
// ensure_notification p2: each group names its items (`refs`, shared/catalogItems.ts) and which of them the person is
// needed for (`required`: request IDs of the person's requests). A group without `required` is optional material:
// it stays available here but is not counted as waiting. `fact`: information only (a changed public list).
export interface WaitingItem { kind: 'answer' | 'links' | 'disclosure' | 'licence' | 'publisher' | 'publication' | 'nodes'; braindump?: string; title: string; detail?: string; href?: string; ask?: { draft: string; id: string }; n?: number | 'licence'; question?: PublisherQuestion; refs?: string[]; required?: string[]; fact?: boolean }
// count: distinct required request IDs (the Catalog subset of GET api/person/requests); optional: optional items;
// complete: false when a reader failed (its last items are kept, never read as none).
export interface WaitingView { count: number; items: WaitingItem[]; required?: string[]; optional?: number; complete?: boolean; readers?: Record<string, { state: string; error: string | null; items: number }> }

// The owner's challenges as the Catalog page lists them; the challenge pages
// and api/challenges are where a challenge is read and written.
export interface ChallengeBrief { id: string; title: string; state: string | null; stateKind: string; projects: string[]; tags: string[]; trials: number; updated: { at: string; by: string }; published: boolean; occurrences?: number; lastOccurrence?: string | null }
export interface ChallengesBrief { available: boolean; inCatalog: boolean; reason: string; counts: Record<string, number>; items: ChallengeBrief[] }
export interface ClusterView { url: string; branch: string; page: string | null; web: string; head: string | null; problem?: string; braindumps: (BraindumpInfo & { projects: string[] } & Bindings & { ground: string; webFile: string })[] }
export interface CatalogRevision { commit: string; at: string; author: string; subject: string }
export type CatalogViewTimed = (CatalogView & { timing: ReadTiming }) | { configured: false; reason: string; timing: ReadTiming }

export interface WhyView extends ProjectGround {
  plan: string; head: string; web: string
  elsewhere: { plan: string; entry: SummonEntry }[]
  cluster: (ClusterProject & { braindumps: { id: string; title: string; missing?: boolean }[] })[]
}

export interface BraindumpView extends BraindumpInfo {
  elsewhere: ClusterProject[]; head: string; web: string; history: CatalogRevision[]
  projects: string[]; boundTo: BoundTo[]; boundAll: BoundAll | null; plans: string[]; citedBy: CitedBy[]; proposals: TagProposalView[]
  guidance: GuidanceRecord | null
  nodes: NodeReadingView | { problem: string }
  sharedWorkflows: WorkflowReadingView | { problem: string }
}

export interface ArchiveResult {
  ok: boolean; dryRun: boolean; message: string; date: string; folder: string; tag: string; parent: string; commit: string | null
  moves: ArchiveMove[]; because: ArchiveBecause[]; bound: ArchiveBound[]; warnings: string[]; lines: string[]
}

// The conversations and runs that cited a braindump, newest first, each with
// where it opens in the editor and whether the braindump's text changed since
// the cited commit.
// href: the run's view in the editor; a conversation opens in the conversation client.
export type CitedBy = Citation & { href: string | null; label: string; changed: boolean }

// ---- tag proposals ------------------------------------------------------------------
//
// An agent (or a person) proposes tags to add or remove, each with its reason,
// against the versions it read: the body's and the metadata's last commits. A
// proposal is not metadata: it is kept outside Git, in the service's area
// (<area>/.local/catalog-proposals/<id>.json), and changes nothing until the
// owner accepts chosen changes of it, which is one catalog commit in the
// owner's name naming the proposal and its proposer. When the braindump or its
// tags changed after the proposal, it is stale: shown, never applied.
export interface TagChange { op: 'add' | 'remove'; tag: string; reason: string }

export interface TagProposal {
  schema: 'ag.catalog-tag-proposal.v1'
  id: string; braindump: string; changes: TagChange[]; by: string; at: string; run?: string; note?: string
  base: { body: string | null; metadata: string | null; head: string }
  state: 'open' | 'applied' | 'dismissed'
  decided?: { by: string; at: string; accepted: TagChange[]; commit?: string }
}
export type TagProposalView = TagProposal & { stale: boolean; staleReason?: string }

// ---- archiving (user_catalog p6) ----------------------------------------------------
//
// Archiving moves a braindump with its review from braindumps/episodes/<path>/
// to braindumps/archive/<date>/<path>/. The one rule reads braindumps only
// below braindumps/episodes/, so an archived one is no braindump any more: it
// grounds nothing, is not reviewed, not indexed and not offered for citing; it
// stays readable in the tree. The same commit removes it from every `because`
// (summonplans/*.yaml and projects.yaml; a list left empty is "no ground", and
// no ground is written in its place) and records in the folder's README.md
// which projects named it. A tag archive/<date> marks the commit before: the
// last state with the braindumps in place. Citation records are not touched:
// what was cited keeps its text at its commit.
// bound (bind_braindump_to_projects p1): the bindings removed with it, each with the owner's note.
export interface ArchiveMove { id: string; title: string; from: string; to: string; review: boolean; metadata?: boolean; attachments?: string[]; updated: Change | null; named: { where: string; projects: string[] }[]; bound: { where: string; project: string; note: string }[] }
export interface ArchiveBecause { file: string; entry: string; before: string[]; after: string[] }
export interface ArchiveBound { file: string; entry: string; braindump: string; note: string }
