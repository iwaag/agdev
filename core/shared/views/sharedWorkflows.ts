// The browser contract for server/sharedWorkflows.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.

export type SharedSource =
  | { kind: 'catalog'; repository: string; head: string; last: string; web: string; branch: string }
  | { kind: 'cluster'; repository: string; branch: string; commit: string; web: string; page: string | null; validatedAt: string; stale: boolean }
  | { kind: 'area'; dir: string }
  | { kind: 'builtin' }
