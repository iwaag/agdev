// The browser contract for server/catalogLinks.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.

export const LINKS_SCHEMA = 'ag.catalog-links.v1'

export interface SuggestedLink {
  n: number; kind: 'add' | 'drop'; braindump: string; project: string; quote?: string; why?: string
  state: 'suggested' | 'agreed' | 'declined' | 'gone'
  decided?: { by: string; at: string; commit?: string; reason?: string }
}

// p8: what a braindump states about a project's disclosure, and the owner's default licence, proposed with the links.
// A proposed never-publish refuses a publication of the project until the owner answers No; a proposed publish does nothing until OK.
// improve_publish p2: with `content` (runs, workflows, episodes) it is a statement on a kind of content, for one project
// (`project`) or for all (`project` absent); follows suggest-publish or never-publish.
export interface ProposedDisclosure {
  n: number; project: string; content?: string; follows: 'never-publish' | 'publish' | 'suggest-publish'; braindump: string; quote: string; why?: string
  state: 'suggested' | 'agreed' | 'declined' | 'gone'
  decided?: { by: string; at: string; commit?: string; reason?: string }
}
export interface ProposedLicence { licence: string; braindump: string; quote: string; why?: string; state: ProposedDisclosure['state']; decided?: ProposedDisclosure['decided'] }

export interface LinkSuggestion {
  schema: typeof LINKS_SCHEMA; id: string; head: string; at: string; by: string; run?: string
  links: SuggestedLink[]; uncovered: { braindump: string; why: string }[]; ungrounded: string[]; note?: string
  existing: number // links it named that existed already
  adopted?: number // statements it named that are adopted rules already (fixes/suggest)
  disclosure?: ProposedDisclosure[]; licence?: ProposedLicence | null
}

export interface LinksView {
  suggestion: (LinkSuggestion & { open: number; openDisclosure: number; behind: boolean }) | null
  // Braindumps put in or changed since the last suggestion (without one: those that ground no project).
  pending: string[]
}
