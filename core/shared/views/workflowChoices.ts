// The browser contract for server/workflowChoices.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.

export interface ChoiceRunRow { project: string; workspace: string; workflow: string; run: string; at: string; href: string; request: string; from: 'person' | 'agent'; ended: string }

export interface WorkflowChoiceView {
  project: string; workflow: string
  requests: number
  recent: ChoiceRunRow[]
  handedBack: (ChoiceRunRow & { to: string; answer: 'there' | 'here' | 'open'; because: string; reached: string })[]
  redirected: (ChoiceRunRow & { to: string; minutes: number })[]
  namedOther: (ChoiceRunRow & { named: string[]; where: string })[]
  // p3 ex1: a --here choice naming another workflow, in an agent's request, no question asked: kept here
  // on the requester's word written into the request (misc/freework/run-033 → jevlab/freework/run-009).
  preanswered: (ChoiceRunRow & { named: string[] })[]
  unnamed: (ChoiceRunRow & { became: string })[]
  adjusted: (ChoiceRunRow & { kept: number; of: number })[]
  afterwards: (ChoiceRunRow & { nodes: string[] })[]
  // workflow_oriented p3 ex1: nodes with a guide or expectations, completed: how many had their text
  // given before their work (ready or start, not completed too soon), and those that went through the
  // completion check, with what the agent did then.
  guided: { nodes: number; before: number; checked: number }
  checked: (ChoiceRunRow & { node: string; did: string })[]
}

export interface ChoicesView {
  since: string | null; project: string | null; at: string; runs: number; projectsRead: number
  workflows: WorkflowChoiceView[]
  servesToCorrect: { project: string; workflow: string; away: number; to: number; sentences: string[] }[]
  noWorkflow: ChoiceRunRow[]
  candidates: { sequence: string[]; runs: number; projects: string[] }[]
  problems: string[]
}
