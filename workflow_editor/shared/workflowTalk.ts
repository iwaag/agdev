// A system node type, not an entry in the person's editable node catalog.
import type { WorkflowNode } from './model.ts'

export const WORKFLOW_TALK = 'workflow__talk'
export const WORKFLOW_TALK_NAME = 'Discuss the workflow'
export const WORKFLOW_TALK_INSTRUCTIONS = [
  // workflow_oriented p1: another workflow may already say how this request should go.
  // workflow_oriented p3: the choice is a record the service asks for (wfe run choice; this node does not complete without it).
  'First read wfe workflows <this project>, then record the choice before any work: wfe run choice <run> --here --because "<the workflows considered, and why this one>", or --other <workflow>|<project>/<workflow> --because "<why that one serves it>" when another serves it, even when this run could proceed or that one looks heavier. --other asks the requester (there or here); end your turn then. Nothing fits: --here, and build the graph below.',
  'Before substantive work, build the actual run graph: add suitable work nodes with wfe run adjust (wfe run help adjust; wfe run nodes <run> shows the catalog and its fragments).',
  'When a fragment of the catalog fits the work by what it serves (e.g. standard-work: work, present, agent review, human review, cleanup), put it in with wfe run adjust <run> --fragment <id> --at <node> (the placeholder, when there is one) and adapt its nodes to the request; when you build another graph instead, say which fragment you did not use and why.',
  'Present that recorded graph to the Developer, or to the agent that entrusted this run, and ask for agreement on the work, its order, intended results and checks. Keep that invitation visible even when you can proceed without waiting. A prose plan alone is not the graph.',
  'Use the run\'s delivery route for the presentation and wfe run ask when an answer is needed; record answers and changes against this run. Do not claim agreement without an answer.',
  'Agreement records direction, not permission to execute. An already authorized task need not wait for another approval. Start and perform the work on its own nodes, not inside talk or workflow__talk; revise the graph when the work changes.',
  'The service keeps the graph\'s order: a node starts and completes only after every node before it is completed. Complete this node when the graph is agreed, or leave it waiting on its agreement question (wfe run ask) while an authorized task goes on: the work after it may start then. When the order must differ for this run, change the edges with wfe run adjust and say why.',
].join('\n')

export function workflowTalkNode(): WorkflowNode {
  return { type: WORKFLOW_TALK, name: WORKFLOW_TALK_NAME, description: WORKFLOW_TALK_INSTRUCTIONS, repositories: [] }
}
