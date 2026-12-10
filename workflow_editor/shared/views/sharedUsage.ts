// The browser contract for server/sharedUsage.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.

export interface Use { project: string; workspace: string; workflow: string; run: string; at: string; href: string; revision?: number; spec?: string }
export interface AtPlaceholder { kind: 'fragment' | 'hand' | 'left' | 'none'; label: string; runs: Use[] }
export interface CandidateNode { key: string; template?: string; type: string; name: string; description: string }
export interface Candidate { sequence: string[]; runs: number; projects: string[]; examples: Use[]; like?: string; nodes: CandidateNode[] }
export interface SameSpec { fragment: string; spec: string; uses: number; of: number }

export interface UsageView {
  since: string | null; project: string | null; at: string; runs: number; projectsRead: number
  workflows: { id: string; revision: number; scope: string; runs: Use[]; byProject: Record<string, number> }[]
  fragments: { id: string; revision: number; runs: Use[]; byProject: Record<string, number>; specs: Record<string, number> }[]
  placeholder: AtPlaceholder[] // freework runs: what took the placeholder's position
  candidates: Candidate[]
  sameSpec: SameSpec[]
  unused: { kind: 'workflow' | 'fragment'; id: string; revision: number }[]
  refusals: { workflow: string; project: string; count: number; runs: string[] }[]
  refusalsRead: { logs: number; since: string }
  problems: string[]
}
