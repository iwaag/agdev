// The browser contract for server/catalogDrafts.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.

export const DRAFT_SCHEMA = 'ag.catalog-draft.v1'

export interface Registration {
  operation: string; path: string; revision: number; sha256: string; tags: string[]; at: string; by: string
  state: 'pending' | 'registered' | 'failed'; commit?: string; confirmedAt?: string; problem?: string
  // attach_to_braindump p1: the attachments the commit is to hold, each with its hash ('' for a listed file
  // that is missing); a retry checks them against the recovered commit before marking the draft registered.
  files?: { name: string; sha256: string }[]
}

// attach_to_braindump p1: a file of the draft. `staged`: its bytes are kept beside the draft
// (files/<sha256>), outside Git; `catalog`: a file the braindump already has (an edit), read from the catalog.
export interface DraftAttachment { name: string; sha256: string; size: number; from: 'staged' | 'catalog' }

export interface Draft {
  schema: typeof DRAFT_SCHEMA; id: string; catalog: string
  created: { at: string; by: string }; saved: { at: string; by: string }
  revision: number; sha256: string; text: string; tags: string[]; path?: string
  // user_catalog p6 ex2: a change of a registered braindump, written in the same
  // field: the braindump (`of`) and the commit of its text that was read (`ofBase`).
  of?: string; ofBase?: string
  // attach_to_braindump p1: the files the braindump is to hold, recorded in each revision. An edit
  // starts with the braindump's own (ofAttachments: the list as read, what registering checks against).
  attachments?: DraftAttachment[]; ofAttachments?: { name: string; sha256: string }[]
  state: 'draft' | 'registered'; registration?: Registration
}
export interface TagSuggestion { op: 'add' | 'remove'; tag: string; reason: string }

// What the summoner proposes under its answer (server/catalogAsk.ts): nothing is done before the owner's click.
export type AskActionState = 'proposed' | 'done' | 'declined' | 'failed'

export interface AskAction {
  do: string; why?: string; braindump?: string; to?: string; changes?: TagSuggestion[]
  tag?: string; project?: string; licence?: string; follows?: string; source?: { braindump: string; commit: string; sentence: string }; rule?: string
  publishTarget?: string // publish (p8): the project, or mycatalog for the catalog
  target?: { workspace: string; workflow: string } // hand-over: who receives the text
  state: AskActionState
  result?: { at: string; by: string; message: string; commit?: string; href?: string }
}
export type AskKind = 'braindump' | 'instruction' | 'question'

export interface Advice {
  schema: string; id: string; draft: string
  kind?: AskKind // what the summoner says the text is; the service never decides it
  actions?: AskAction[]
  dismissed?: { at: string; by: string }
  revision: number; sha256: string // the snapshot it reads
  requested: { at: string; by: string }
  ask?: string // what the owner wants advice on, in their words; kept here, never in the request
  run?: { workspace: string; workflow: string; run: string; href: string }
  state: 'requested' | 'written' | 'failed'
  written?: { at: string; by: string; head?: string; read?: string }
  text?: string; tags?: TagSuggestion[]; rewrite?: string; problem?: string
}
export type DraftSummary = Pick<Draft, 'id' | 'revision' | 'saved' | 'created' | 'state' | 'tags' | 'path' | 'of'> & { title: string; excerpt: string; files: number; registration?: Registration; advice: { total: number; requested: number; written: number }; asked?: AskKind }

// The views a page reads (the browser contract; shared/views/catalogDrafts.ts).
export interface DraftListView { where: string; configured: boolean; drafts: DraftSummary[] }
export interface DraftReadView { draft: Draft; snapshot: boolean; current: number; advice: Advice[]; where: string }
export interface RegistrationPreview { draft: Draft; path: string | null; given: boolean; revision: number; sha256: string; tags: string[]; head: string; problems: string[]; warnings: string[]; archived: string[] }

// Every ask that is not dismissed, on any text, newest first; each with its text's title.
export type AskedLine = Pick<Advice, 'id' | 'draft' | 'revision' | 'state' | 'kind' | 'requested' | 'run' | 'problem'> & { title: string; registered: boolean; older: boolean; actions: Pick<AskAction, 'do' | 'state'>[] }
