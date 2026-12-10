// The browser contract for server/citations.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.

export type CitationPlace =
  | { kind: 'conversation'; conversation: string; message: number }
  | { kind: 'run'; workspace: string; project?: string; workflow: string; run: string }
export interface Citation { braindump: string; commit: string; at: string; by: string; where: CitationPlace }
