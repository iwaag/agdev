// The browser contract for server/servesPage.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import type { Serves } from '../model.ts'

export interface ServesItem {
  key: string // shared/<id>, fragment/<id>, <project>/<workflow>
  kind: 'workflow' | 'fragment'
  scope: 'shared' | 'project'
  id: string; name: string
  project?: string; workspace?: string; file?: string; revision?: number; sharedScope?: string
  serves: Serves | null
  sha256: string | null
  author: { name: string; at: string; commit: string; subject: string } | null
  confirmed: { by: string; at: string } | null
  toCorrect: string[]
  // workflow_oriented p3 ex2: a shared one's origin — the kinds it stands on, and whether it is marked.
  origin?: { kinds: string[]; lines: string[]; marked?: string }
}
export interface ServesPage { at: string; items: ServesItem[]; counts: { total: number; confirmed: number; unconfirmed: number; none: number; toCorrect: number }; problems: string[] }
