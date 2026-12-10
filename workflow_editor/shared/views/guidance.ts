// The browser contract for server/guidance.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import type { ContextPurpose } from '../context.ts'

export type GuidanceState = 'bound' | 'none' | 'asked' | 'withdrawn'
export interface GuidanceRecipient { project: string; workflow?: string; purpose?: ContextPurpose[]; occasion: string }
export interface GuidanceEvent { version: number; at: string; by: string; state: GuidanceState; revision: string | null; run?: string; recipients?: string[]; note?: string }

export interface GuidanceRecord {
  id: string; braindump: string; version: number; state: GuidanceState
  revision: string | null // the braindump's last change when this state was decided; null: not recorded (v1)
  passage?: string; recipients: GuidanceRecipient[]; reason?: string
  // An open question of the reader's to the owner, with the recipients it is unsure of
  // (`proposed`, not delivered). A bound record may carry one about further recipients.
  question?: string; proposed?: GuidanceRecipient[]; answer?: { text: string; by: string; at: string; version: number }
  by: string; run?: string; at: string; note?: string
  history: GuidanceEvent[]
}

// The card's brief (GET api/catalog `guidance`, per braindump).
export interface GuidanceBrief { id: string; state: GuidanceState; version: number; recipients: string[]; by: string; at: string; stale: boolean; question?: string; proposed?: string[]; answered?: boolean }
