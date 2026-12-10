// The browser contract for server/catalogRules.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.

export const PROJECT_FOLLOWS = ['never-publish', 'publish'] as const
export type ProjectFollows = typeof PROJECT_FOLLOWS[number]
export interface RuleSource { braindump: string; commit: string; sentence: string }

// What the page and the CLI read: one flat shape for every kind.
export interface RuleView { id: string; kind: 'tag' | 'project' | 'licence' | 'content'; follows: string; tag?: string; project?: string; licence?: string; content?: string; share?: string; source: RuleSource; adopted: { by: string; at: string }; sourceChanged: boolean; sourceNote?: string }

// What of rules.yaml the publication tool publishes (improve_publish p1 decision 4; the tool's public_rules is the
// authority): a rule whose source braindump the list selects, not never-publish on a project, not share: never.
export interface PublicRule { id: string; public: boolean; why: string }
export type DisclosureState = 'private' | 'to be published' | 'public' | 'public without a statement' | 'not stated'
export interface Statement { follows: ProjectFollows; braindump: string; sentence: string; commit?: string; rule?: string; proposal?: { suggestion: string; n: number; by: string } }

export interface DisclosureLine {
  project: string; state: DisclosureState
  // cluster_building p2: the project lives on another installation of the cluster (not published from here).
  elsewhere?: { instance: string; installation: string | null; catalog: string | null }
  // The statement that decides (an adopted rule, or a proposal not yet answered), and any other.
  decides?: Statement; also: Statement[]
  public: { destination: string; commit: string; at: string }[] // from the journal of its workspace
  workspace?: string; note?: string
}

// improve_publish p2: what the owner's words say about a kind of content, in force (an adopted rule, a proposed
// never-publish) or waiting for OK (a proposed suggest-publish).
export interface ContentLine { content: string; project?: string; follows: string; braindump: string; sentence: string; rule?: string; proposal?: { suggestion: string; n: number; by: string }; inForce: boolean }

export interface Disclosure {
  head: string; projects: DisclosureLine[]; contents: ContentLine[]
  licence: { rule?: RuleView; proposal?: { licence: string; braindump: string; sentence: string; suggestion: string; by: string } } | null
  // Where a first publication goes: the owner of the catalog's own destination (github.com/<owner>/mycatalog).
  publicOwner: string | null
}

export interface PublicationCheck {
  contract: boolean; rules: number; problem?: string
  // A candidate that holds any of these is refused.
  refusals: { rule: string; tag: string; braindump: string; path: string; public: string; source: RuleSource; kind?: 'file' | 'because' }[]
  // Other selected files that name a braindump a never-publish rule covers: reported, for the owner to read.
  mentions: { rule: string; braindump: string; path: string; public: string; by: 'path' | 'title' }[]
  suggestions: { rule: string; tag: string; braindump: string }[]
  // Per braindump a rule says something about.
  braindumps: Record<string, { never?: string; suggest?: string; selected: boolean }>
  // p8, improve_publish p1: selected files that name a project kept private. The publication tool refuses each
  // unless the contract's [[allow]] (found = "private:<id>") records why the name is needed: allowed holds that why.
  projectMentions: { project: string; path: string; public: string; why: string; allowed?: string }[]
  // improve_publish p1: what of rules.yaml is public (when it is selected), per rule.
  publicRules: PublicRule[]
  // p8: braindumps no tag rule covers (neither published nor kept private by a rule).
  undecided: string[]
  // p8: rules.yaml in the public list: selected, suggested (a braindump tagged mybraindump is), or neither.
  rulesFile: 'selected' | 'suggested' | 'internal' | 'absent'
  // attach_to_braindump p1: attachments a selected braindump's text links to that the list does not select: reported, for the owner to decide.
  omittedAttachments: { braindump: string; name: string; path: string }[]
}
