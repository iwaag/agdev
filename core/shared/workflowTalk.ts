// A system node type, not an entry in the person's editable node catalog.
import type { WorkflowNode } from './model.ts'

export const WORKFLOW_TALK = 'workflow__talk'
export const WORKFLOW_TALK_NAME = 'Discuss the workflow'
export const WORKFLOW_TALK_INSTRUCTIONS = [
  // workflow_oriented p1: another workflow may already say how this request should go.
  // workflow_oriented p3: the choice is a record the service asks for (agdev core run choice; this node does not complete without it).
  'First read agdev core workflows <this project>, then record the choice before any work: agdev core run choice <run> --here --because "<the workflows considered, and why this one>", or --other <workflow>|<project>/<workflow> --because "<why that one serves it>" when another serves it, even when this run could proceed or that one looks heavier. --other asks the requester (there or here); end your turn then. Nothing fits: --here, and build the graph below.',
  'Before substantive work, build the actual run graph: add suitable work nodes with agdev core run adjust (agdev core run help adjust; agdev core run nodes <run> shows the catalog and its fragments).',
  'When a fragment of the catalog fits the work by what it serves (e.g. standard-work: work, present, agent review, human review, cleanup), put it in with agdev core run adjust <run> --fragment <id> --at <node> (the placeholder, when there is one) and adapt its nodes to the request; when you build another graph instead, say which fragment you did not use and why.',
  'Present that recorded graph to the Developer, or to the agent that entrusted this run, as information on the work, its order, intended results and checks. Keep it visible; it is no question and opens no wait. A prose plan alone is not the graph.',
  // ensure_notification p1: who decides comes first. The worker decides within its mandate; a requesting agent answers what it delegated; the person only what needs them or what they asked to be consulted on.
  'Who decides (before any question or review): decide yourself what the request leaves to you; ask the requesting agent (agdev core run ask --to <it>) what it can decide for you; ask the person only for a choice or an operation only they can make, or where they asked to be consulted. When the person\'s words ask to see or decide something before it goes on, record it once: agdev core run reserve <run> --kind reserved --clause "<their words>" --needs "<what they decide>" — that keeps the routine review theirs. Without such a reservation a routine-review node is skipped after your own check; do not add review nodes or questions for every result.',
  'Use the run\'s delivery route and agdev core run ask only when an answer is needed; record answers and changes against this run. Do not claim agreement without an answer, and never take silence for approval.',
  'Agreement records direction, not permission to execute. An already authorized task need not wait for another approval. Start and perform the work on its own nodes, not inside talk or workflow__talk; revise the graph when the work changes.',
  'The service keeps the graph\'s order: a node starts and completes only after every node before it is completed. Complete this node when the graph is agreed, or leave it waiting on its agreement question (agdev core run ask) while an authorized task goes on: the work after it may start then. When the order must differ for this run, change the edges with agdev core run adjust and say why.',
].join('\n')

export function workflowTalkNode(): WorkflowNode {
  return { type: WORKFLOW_TALK, name: WORKFLOW_TALK_NAME, description: WORKFLOW_TALK_INSTRUCTIONS, repositories: [] }
}
