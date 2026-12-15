// situation_aware_workflow p1 (docs/cycles.md): whether a run is a cycle of a long task, and what review
// the person agreed to for that cycle. Shared by the service, the CLI and the browser; it touches no files.
//
// A run carries `input.cycle` only when signaller claimed a cycle of a recurring task and froze this context
// at the claim. Every other run (a person's request, an intake conversation, a task-assigned one-off) has a
// one-off origin: its routine review is required as the workflow says.

// The review policy of an accepted manifest version (docs/manifests.md *Review policy*): what the ordinary
// cycle does with its routine deliverable review, and the points reserved for the person, each by its clause.
export const ORDINARY_REVIEW = ['delegated', 'required'] as const
export type OrdinaryReview = typeof ORDINARY_REVIEW[number]
export interface PolicyPoint {
  id: string                         // short name, unique in the policy
  kind: 'milestone' | 'reserved'     // a named review milestone, or a decision/operation reserved for the person
  clause: string                     // the manifest's own words that establish it
  needs: string                      // what needs the person's judgment there
}
export interface ReviewPolicy {
  ordinaryCycle: OrdinaryReview
  clause: string                     // the manifest's words for the ordinary cycle's review
  points: PolicyPoint[]
  basis: 'accepted' | 'bound'        // accepted with the version, or bound afterwards to an accepted version by its clause
  by: string
  at: string
  note?: string
}
// What a cycle run is given: the policy frozen at the claim, or unspecified (an older or ambiguous agreement).
export interface CyclePolicy {
  ordinaryCycle: OrdinaryReview | 'unspecified'
  clause?: string
  points?: PolicyPoint[]
  basis: string                      // where the policy comes from, in words: "<id>@v<N> accepted policy", "bound …", or why unspecified
}
export interface RunCycle {
  task: string
  n: number
  claim: string                      // the receipt signaller claimed the cycle under (rtask:<task>:c<n>)
  manifest: string                   // <id>@v<N>: the accepted version pinned at the claim
  policy: CyclePolicy
  by: string
  at: string
  via?: string                       // the run that handed it on (absent on the cycle's own run)
}

const POINT_ID = /^[a-z0-9][a-z0-9-]{0,47}$/
const txt = (v: unknown, what: string, max = 2000): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${what} is required`)
  if (v.length > max) throw new Error(`${what} is at most ${max} characters`)
  return v.trim()
}

export function validPoints(v: unknown): PolicyPoint[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new Error('points is a list of {id, kind: milestone|reserved, clause, needs}')
  const seen = new Set<string>()
  return v.map((x, i) => {
    const o = (x ?? {}) as Record<string, unknown>
    if (typeof o.id !== 'string' || !POINT_ID.test(o.id)) throw new Error(`point ${i + 1}: id is [a-z0-9][a-z0-9-]{0,47}`)
    if (seen.has(o.id)) throw new Error(`point ${o.id} is named twice`)
    seen.add(o.id)
    if (o.kind !== 'milestone' && o.kind !== 'reserved') throw new Error(`point ${o.id}: kind is milestone or reserved`)
    return { id: o.id, kind: o.kind, clause: txt(o.clause, `point ${o.id}: clause`), needs: txt(o.needs, `point ${o.id}: needs`) }
  })
}

// A policy as given for a version (by an agent's proposal or a binding): checked shape, not yet its clauses.
export function validReviewPolicy(v: unknown, by: string, basis: ReviewPolicy['basis'], at = new Date().toISOString()): ReviewPolicy {
  const o = (v ?? {}) as Record<string, unknown>
  if (!(ORDINARY_REVIEW as readonly string[]).includes(String(o.ordinaryCycle))) throw new Error(`ordinaryCycle is ${ORDINARY_REVIEW.join(' or ')}`)
  return {
    ordinaryCycle: o.ordinaryCycle as OrdinaryReview, clause: txt(o.clause, 'clause (the manifest\'s words for the ordinary cycle\'s review)'),
    points: validPoints(o.points), basis, by, at, ...(typeof o.note === 'string' && o.note.trim() ? { note: o.note.trim() } : {}),
  }
}

// The clauses of a policy must be the manifest's own words: each is found in the accepted text, whitespace and
// list markers aside. Returns the clauses that are not.
const squash = (s: string) => s.replace(/^\s*[-*]\s+/gm, '').replace(/\s+/g, ' ').trim().toLowerCase()
export function missingClauses(p: Pick<ReviewPolicy, 'clause' | 'points'>, text: string): string[] {
  const t = squash(text)
  return [p.clause, ...p.points.map(x => x.clause)].filter(c => !t.includes(squash(c)))
}

// The part of a policy a run is given (no who/when: those stay with the version).
export function cyclePolicyOf(p: ReviewPolicy | null | undefined, ref: string): CyclePolicy {
  if (!p) return { ordinaryCycle: 'unspecified', basis: `${ref} has no review policy: the cycle keeps the workflow's own review behavior` }
  return { ordinaryCycle: p.ordinaryCycle, clause: p.clause, points: p.points.map(x => ({ ...x })), basis: `${ref} ${p.basis === 'bound' ? `review policy bound by ${p.by} at ${p.at}` : `review policy accepted by ${p.by} at ${p.at}`}` }
}
export const samePolicy = (a: CyclePolicy, b: CyclePolicy) => a.ordinaryCycle === b.ordinaryCycle && (a.clause ?? '') === (b.clause ?? '')
  && JSON.stringify(a.points ?? []) === JSON.stringify(b.points ?? [])

export function validCycle(v: unknown): RunCycle {
  const o = (v ?? {}) as Record<string, unknown>
  if (typeof o.task !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/.test(o.task)) throw new Error('a cycle names its task (1–128 of A-Z a-z 0-9 : . _ / -)')
  if (typeof o.n !== 'number' || !Number.isInteger(o.n) || o.n < 1) throw new Error('a cycle has its number n (a positive integer)')
  if (typeof o.claim !== 'string' || !/^[A-Za-z0-9:._/#-]{1,200}$/.test(o.claim)) throw new Error('a cycle names the receipt it was claimed under (claim)')
  if (typeof o.manifest !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}@v[1-9][0-9]*$/.test(o.manifest)) throw new Error('a cycle names its pinned manifest version (<id>@v<N>)')
  const p = (o.policy ?? {}) as Record<string, unknown>
  const oc = p.ordinaryCycle
  if (oc !== 'delegated' && oc !== 'required' && oc !== 'unspecified') throw new Error('a cycle\'s policy is {ordinaryCycle: delegated|required|unspecified, clause?, points?, basis}')
  const policy: CyclePolicy = { ordinaryCycle: oc, basis: txt(p.basis, 'the policy\'s basis') }
  if (oc !== 'unspecified') policy.clause = txt(p.clause, 'the policy\'s clause')
  const pts = validPoints(p.points)
  if (pts.length) policy.points = pts
  return { task: o.task, n: o.n, claim: o.claim, manifest: o.manifest, policy, by: typeof o.by === 'string' && o.by.trim() ? o.by.trim() : 'unknown', at: typeof o.at === 'string' ? o.at : new Date().toISOString(), ...(typeof o.via === 'string' && o.via ? { via: o.via } : {}) }
}

// ---- the routine-review condition (docs/contract.md *Machine conditions*) ----------------------------------

// The machine conditions WFE evaluates itself. `routine-review`: a routine deliverable review, performed unless the
// run's cycle context delegates it.
export const MACHINE_CONDITIONS: Record<string, string> = {
  'routine-review': 'A routine deliverable review: in one-off work, skipped after the agent\'s own check unless the person reserved it (agdev core run reserve); in an ordinary cycle of a long task whose accepted manifest delegates the cycle\'s review, WFE skips it once the work before it is complete, unless the run recorded a reserved point (a named milestone or a decision for the person).',
}
export const isMachineCondition = (c: string) => c in MACHINE_CONDITIONS

// A reserved point a run reached (agdev core run reserve): which clause applies and what needs the person's judgment.
export interface ReservedPoint { id: string; point: string | null; kind: 'milestone' | 'reserved'; clause: string; needs: string; node: string | null; question: string | null; at: string; by: string; seq: number }

export interface Disposition {
  outcome: 'required' | 'skipped'
  condition: string
  reason: string
  evidence: string[]
  basis: string
  at?: string
  seq?: number
}

// What the routine-review condition says for this run now. Pure: the record's cycle context and reserved points.
export function routineReview(r: { input: { cycle?: RunCycle }; reserved?: Record<string, ReservedPoint> }): Omit<Disposition, 'evidence' | 'at' | 'seq'> & { evidence: string[] } {
  const c = r.input.cycle
  const reserved = Object.values(r.reserved ?? {})
  if (!c) {
    // ensure_notification p1: a one-off request, its plan agreement or a presentation alone asks the person for nothing.
    // The routine check is the worker's (the agent review before this node) and its requester's; the person is asked
    // only when they reserved it (agdev core run reserve with their words).
    if (reserved.length) return { outcome: 'required', condition: 'routine-review', reason: `one-off work in which the person reserved this review: ${reserved.map(x => `${x.point ?? x.id} ("${x.clause}") — ${x.needs}`).join('; ')}`, evidence: ['the run has no cycle context', ...reserved.map(x => `reserved ${x.id} at seq ${x.seq} by ${x.by}`)], basis: 'reserved by the person' }
    return { outcome: 'skipped', condition: 'routine-review', reason: 'one-off work: the routine check belongs to the worker and its requester; the person reserved no review of it', evidence: ['the run has no cycle context (not claimed as a cycle of a long task)', 'no point reserved for the person (agdev core run reserve)'], basis: 'one-off origin, assignment default (ensure_notification p1)' }
  }
  const head = `task ${c.task} cycle ${c.n} (${c.manifest}, claim ${c.claim}${c.via ? `, via ${c.via}` : ''})`
  if (reserved.length) return { outcome: 'required', condition: 'routine-review', reason: `the run reached a point reserved for the person: ${reserved.map(x => `${x.point ?? x.id} (${x.kind}: "${x.clause}") — ${x.needs}`).join('; ')}`, evidence: [head, ...reserved.map(x => `reserved ${x.id} at seq ${x.seq} by ${x.by}`)], basis: c.policy.basis }
  if (c.policy.ordinaryCycle === 'delegated') return { outcome: 'skipped', condition: 'routine-review', reason: `an ordinary cycle whose accepted manifest delegates the cycle's review ("${c.policy.clause}")`, evidence: [head], basis: c.policy.basis }
  if (c.policy.ordinaryCycle === 'required') return { outcome: 'required', condition: 'routine-review', reason: `the accepted manifest asks for the person's review of each cycle ("${c.policy.clause}")`, evidence: [head], basis: c.policy.basis }
  return { outcome: 'required', condition: 'routine-review', reason: 'the cycle\'s review policy is unspecified: the workflow\'s own review behavior is kept', evidence: [head], basis: c.policy.basis }
}

// One line of the cycle context for a brief or a view.
export function cycleLine(c: RunCycle | undefined): string {
  if (!c) return 'One-off work (no cycle context): a routine-review node is skipped after your own check unless the person reserved the review (agdev core run reserve --clause "<their words>" --needs …); a review node without that condition stays the person\'s.'
  const p = c.policy
  const pol = p.ordinaryCycle === 'delegated' ? `ordinary cycle review delegated ("${p.clause}")` : p.ordinaryCycle === 'required' ? `each cycle reviewed by the person ("${p.clause}")` : 'cycle review policy unspecified (the workflow\'s own review behavior is kept)'
  const pts = p.points?.length ? `; reserved for the person: ${p.points.map(x => `${x.id} (${x.kind}: "${x.clause}" — ${x.needs})`).join('; ')}` : ''
  return `Cycle ${c.n} of long task ${c.task}, manifest ${c.manifest}, claim ${c.claim}${c.via ? `, handed on by ${c.via}` : ''}: ${pol}${pts}. Basis: ${p.basis}.`
}

// ---- the person's review of a one-off delivery (situation_aware_workflow p3, docs/cycles.md *Review obligation*) ----

// The obligation that the results a one-off run delivers are reviewed by the person, recorded by WFE when it is first
// established (`delivery.require`), so it stands even when the review node is later removed, cancelled or never added.
// It names its basis and source; whether a delivered revision met it is read from the reviews (Observer, P3).
export interface ReviewObligation {
  id: string                              // o1
  kind: 'person-review'
  subject: 'delivered-results'            // every presentation the run registers before it ends
  reviewer: string | null                 // the person the request is for (null: the run's person by WFE's rule)
  basis: 'workflow' | 'planning' | 'request'
  source: { op: string; seq: number | null; revision?: string; node?: string }
  reason: string
  at: string
  by: string
  seq: number
}

type ObligationGraph = { nodes: Record<string, { type?: string; expectations?: { key: string; condition?: string }[] }> }
const routineNodes = (g: ObligationGraph | null | undefined) => Object.entries(g?.nodes ?? {})
  .filter(([, n]) => n.type === 'review' && (n.expectations ?? []).some(x => x.key === 'conditional' && x.condition === 'routine-review')).map(([id]) => id)

// What obligation, if any, this run should now carry and does not. Pure. `person`: the installation's person;
// `isPerson(name)`: WFE's person rule. Only one-off runs: a cycle's review is its policy's (routineReview).
//  - workflow: the frozen definition (r1) has a routine-review node;
//  - planning: a recorded revision (run.adjust) brought one in;
//  - request: a request made for the person (`from: person`, or `onBehalfOf` / requester the person), not a delegated
//    child, whose graph was agreed (a workflow__talk node completed) or which registered a result.
export function reviewObligationDue(r: {
  input: { cycle?: RunCycle; kind?: string; from?: string; requester?: string; onBehalfOf?: string; author?: string; source?: { kind?: string } }
  definition?: { effective?: ObligationGraph; revisions?: { revision: string; effective: ObligationGraph }[] }
  obligations?: Record<string, ReviewObligation>
  reserved?: Record<string, ReservedPoint>
  nodes: Record<string, { state?: string }>
  presentations?: Record<string, { id: string }>
  history: { op: string; seq: number; node?: string; revision?: string }[]
}, graph: ObligationGraph & { nodes: Record<string, { type?: string }> }, person: string | null, isPerson: (name: string | undefined) => boolean): Omit<ReviewObligation, 'id' | 'at' | 'by' | 'seq'> | null {
  if (r.input.cycle || Object.keys(r.obligations ?? {}).length) return null
  // ensure_notification p1: one-off work owes the person a review only when they reserved it.
  if (!Object.keys(r.reserved ?? {}).length) return null
  const reviewer = person
  const first = routineNodes(r.definition?.effective)
  if (first.length) return { kind: 'person-review', subject: 'delivered-results', reviewer, basis: 'workflow', source: { op: 'run.create', seq: 1, revision: 'r1', node: first[0] }, reason: `the run's frozen workflow has the routine review ${first[0]} (routine-review): one-off work, so the person reviews what it delivers` }
  for (const rv of r.definition?.revisions ?? []) {
    const n = routineNodes(rv.effective)
    if (n.length) {
      const h = r.history.find(x => x.op === 'run.adjust' && x.revision === rv.revision)
      return { kind: 'person-review', subject: 'delivered-results', reviewer, basis: 'planning', source: { op: 'run.adjust', seq: h?.seq ?? null, revision: rv.revision, node: n[0] }, reason: `revision ${rv.revision} of the run's graph brought in the routine review ${n[0]} (routine-review): one-off work, so the person reviews what it delivers` }
    }
  }
  const inp = r.input
  const forPerson = inp.kind === 'request' && inp.source?.kind !== 'delegation' && (inp.from === 'person' || isPerson(inp.onBehalfOf) || isPerson(inp.requester) || isPerson(inp.author))
  if (!forPerson) return null
  const agreed = r.history.find(x => x.op === 'node.complete' && x.node && graph.nodes[x.node]?.type === 'workflow__talk')
  const delivered = r.history.find(x => x.op === 'presentation.register')
  const at = [agreed, delivered].filter((x): x is NonNullable<typeof x> => !!x).sort((a, b) => a.seq - b.seq)[0]
  if (!at) return null
  const who = inp.onBehalfOf ?? inp.author ?? inp.requester ?? person ?? 'the person'
  return { kind: 'person-review', subject: 'delivered-results', reviewer, basis: 'request', source: { op: at.op, seq: at.seq, ...(at.node ? { node: at.node } : {}) },
    reason: `one-off work requested for ${who} (no cycle context): the result it delivers is theirs to review, whatever nodes the graph has (${at === agreed ? 'its graph was agreed' : 'it registered a result'} at seq ${at.seq})` }
}
