// Who has to act on a wait, and why (ensure_notification p1, docs/person-requests.md *Assignment*).
//
// A wait for a person is created only after the producer established that the person is needed: they reserved the
// matter (a consultation they asked for, a milestone), the operation needs them (an authority or an action only they
// have), or a binding instruction says so (a review node frozen in a workflow they approved, an accepted policy).
// Everything else is the worker's or its supervisor's. The assignment says which, keeps the actor, the requester,
// the person represented and the actual decision maker apart, and travels with the wait (a review round, a manual
// request). WFE checks its shape; the producer interprets the mandate.
//
// Pure: shared by the service, the CLI and the pages.

export const PARTIES = ['person', 'worker', 'supervisor'] as const
export type Party = typeof PARTIES[number]
export const BASES = ['reserved', 'workflow', 'policy', 'delegation', 'person-only', 'routine', 'manual'] as const
export type AssignmentBasis = typeof BASES[number]

export interface Assignment {
  party: Party
  basis: AssignmentBasis      // reserved: the person asked to be consulted; workflow: a review node frozen in the run's workflow;
                              // policy: an accepted cycle policy; delegation: the parent reserved it for the person;
                              // person-only: an authority or an operation only the person has; routine: a routine check (worker/supervisor);
                              // manual: registered by hand for work no source records
  reason: string              // in words: why this party
  evidence: string[]          // references: clause, record, entry, question (no private content)
  scope?: string              // what the decision covers
  blocks?: string[]           // what waits on it (nodes, runs)
  decider: string | null      // who decides: the configured person, or an agent's name; null = a fault (no person configured)
  represented?: string        // the name the requester acted for, as given (e.g. "Omni Agent for iwaag"): provenance, never authority
  requester?: string          // the agent or person that asked for the work
  supervisor?: string         // the run or agent that would decide for the worker
  fault?: string              // a visible routing fault (no configured person, …)
}

const str = (v: unknown, what: string, max = 2000): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`assignment: ${what} is required`)
  if (v.length > max) throw new Error(`assignment: ${what} is at most ${max} characters`)
  return v.trim()
}
const opt = (v: unknown, what: string): string | undefined => v === undefined || v === null || v === '' ? undefined : str(v, what, 500)

export function validAssignment(v: unknown): Assignment {
  const o = (v ?? {}) as Record<string, unknown>
  if (!(PARTIES as readonly string[]).includes(String(o.party))) throw new Error(`assignment: party is ${PARTIES.join(', ')}`)
  if (!(BASES as readonly string[]).includes(String(o.basis))) throw new Error(`assignment: basis is ${BASES.join(', ')}`)
  const ev = o.evidence === undefined ? [] : o.evidence
  if (!Array.isArray(ev) || ev.some(x => typeof x !== 'string')) throw new Error('assignment: evidence is a list of references')
  const blocks = o.blocks === undefined ? undefined : o.blocks
  if (blocks !== undefined && (!Array.isArray(blocks) || blocks.some(x => typeof x !== 'string'))) throw new Error('assignment: blocks is a list')
  if (o.decider !== null && o.decider !== undefined && typeof o.decider !== 'string') throw new Error('assignment: decider is a name or null')
  const a: Assignment = {
    party: o.party as Party, basis: o.basis as AssignmentBasis, reason: str(o.reason, 'reason'),
    evidence: (ev as string[]).map(x => x.slice(0, 600)).slice(0, 20), decider: typeof o.decider === 'string' && o.decider.trim() ? o.decider.trim() : null,
  }
  for (const k of ['scope', 'represented', 'requester', 'supervisor', 'fault'] as const) { const x = opt(o[k], k); if (x) a[k] = x }
  if (blocks) a.blocks = (blocks as string[]).slice(0, 20)
  if (a.party === 'person' && a.basis === 'routine') throw new Error('assignment: a routine check is not the person\'s (basis routine goes with worker or supervisor)')
  if (a.party === 'person' && !a.decider && !a.fault) a.fault = 'no person is configured on this installation (conversations.json person)'
  return a
}

type ReviewGraphNode = { type?: string; expectations?: { key: string; condition?: string }[] }
type ReviewRunView = {
  input: { cycle?: { policy?: { ordinaryCycle?: string; clause?: string } }; author?: string; onBehalfOf?: string; requester?: string; source?: { kind?: string; delegation?: string } }
  reserved?: Record<string, { id: string; clause: string; needs: string; seq: number }>
  nodes: Record<string, { disposition?: { outcome?: string; reason?: string } } | undefined>
  definition?: { effective?: { nodes: Record<string, ReviewGraphNode> } }
}

// The assignment of a human review round prepared on `node` (pure). The round exists because a review node is
// ready and was not skipped: by a reserved point, an accepted policy, or a review node the workflow itself requires.
// `person`: the configured person; `given`: a reviewer named by the preparing agent (kept as `represented` when it
// is not the person: an agent's name never becomes the decider of a human review).
export function reviewAssignment(rec: ReviewRunView, node: string, graphNode: ReviewGraphNode | undefined, person: string | null, given: string | null, isPerson: (n: string) => boolean): Assignment {
  const inp = rec.input
  const reserved = Object.values(rec.reserved ?? {})
  const disp = rec.nodes[node]?.disposition
  const routine = (graphNode?.expectations ?? []).some(x => x.key === 'conditional' && x.condition === 'routine-review')
  const frozen = !!rec.definition?.effective?.nodes?.[node]
  const evidence: string[] = []
  let basis: AssignmentBasis, reason: string
  if (reserved.length) {
    basis = 'reserved'; reason = `the person reserved it: ${reserved.map(x => `"${x.clause}" — ${x.needs}`).join('; ')}`
    evidence.push(...reserved.map(x => `reserved ${x.id} (seq ${x.seq})`))
  } else if (routine && disp?.outcome === 'required' && inp.cycle) {
    basis = 'policy'; reason = disp.reason ?? 'the cycle\'s accepted policy requires the person\'s review'
    evidence.push(`disposition of ${node}: required`)
  } else if (routine && disp?.outcome === 'required') {
    basis = 'workflow'; reason = `the routine review was recorded required before ensure_notification p1 (${disp.reason ?? 'one-off work'})`
    evidence.push(`disposition of ${node}: required (legacy)`)
  } else {
    basis = 'workflow'; reason = `${node} is a review node ${frozen ? 'frozen in the run\'s workflow' : 'in the run\'s current graph'} without the routine-review condition: a review the workflow requires of the person`
    evidence.push(`node ${node}${frozen ? ' (r1)' : ''}`)
  }
  if (inp.source?.kind === 'delegation' && inp.source.delegation) evidence.push(`delegated by ${inp.source.delegation}`)
  const named = [given, inp.author, inp.onBehalfOf].find((x): x is string => !!x && !!x.trim())
  const represented = named && !(person && (named === person || isPerson(named))) ? named : undefined
  return {
    party: 'person', basis, reason, evidence, scope: `the result presented in review of ${node}`, blocks: [node],
    decider: person, ...(represented ? { represented } : {}), ...(inp.requester ? { requester: inp.requester } : {}),
    ...(person ? {} : { fault: 'no person is configured on this installation (conversations.json person): the round has no one to reach' }),
  }
}
