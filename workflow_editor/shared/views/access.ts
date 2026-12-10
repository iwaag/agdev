// The browser contract for server/access.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.

export type FailureState = 'absent' | 'inaccessible' | 'uninitialized' | 'fetch-failed'
export interface FetchInfo { state: 'fresh' | 'recent' | 'stale'; at: string; error?: string }
