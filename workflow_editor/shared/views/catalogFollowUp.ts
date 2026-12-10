// The browser contract for server/catalogFollowUp.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.

export interface FollowUpRun { workspace: string; workflow: string; run: string; href: string }

export interface FollowUpItem {
  by: string; first: string; last: string
  state: 'waiting' | 'reading' | 'not-done'
  run?: FollowUpRun; requestedAt?: string; tries: number; reason?: string; again?: boolean
}
export type FollowUpBrief = Pick<FollowUpItem, 'state' | 'reason' | 'first' | 'by'> & { href?: string; run?: string; dueAt?: string }
export interface FollowUpView { enabled: boolean; braindumps: Record<string, FollowUpBrief>; index: FollowUpBrief | null }
