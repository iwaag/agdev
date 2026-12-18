// What waits for the installation's person, across projects (situation_aware_workflow p2,
// docs/person-requests.md): `GET api/person/requests`.
//
// A read-only view over the owners' records — it records, queues and posts nothing:
// - WFE review rounds: undecided rounds (awaiting, starting, reviewing, start-failed) whose node
//   waits on them and whose reviewer is the person (WFE's person rule: an agent's name, such as
//   "Omni Agent for iwaag", is not the person);
// - WFE run questions: open (no answer, not taken up, not withdrawn), addressed to the person, on a
//   run that has not ended; joined with a reservation naming it (`reserved.<r>.question`) and with the
//   conversation message that mirrors it (`question:<run>:<q>`), whose open room is a reply route;
// - conversation-only questions: an open room's question awaited from the person that no run question
//   backs;
// - signaller decisions: a recurring task's `next {kind: decision}` addressed to the person, whatever
//   the task's state.
// Live runs are found through the shared observation snapshot (non-terminal runs), so runs without a
// room are included; a run's record is read again only when its sequence changed. One snapshot of the
// list is shared by every reader for REFRESH_MS. Each source reports its freshness and its failure; the
// rows of the sources that answered stay.
import type { ConversationService } from './conversationService.ts'
import type { ExecStore } from './exec.ts'
import { observationSnapshot } from './observeSnapshot.ts'
import { asThePerson, isAgentName, thePerson } from './person.ts'
import { readRun } from './runs.ts'
import { runSpace } from './runspace.ts'
import { effectiveOf, questionState, situation, type RunRecord, type RunRef } from '../shared/run.ts'
import { isAwaitingPerson } from '../shared/humanReview.ts'
import { loginContinued } from './endKind.ts'

export const REFRESH_MS = 10_000
const SIGNALLER_MS = 8_000

export type RequestKind = 'review' | 'question' | 'decision' | 'handoff' | 'manual' | 'catalog' | 'acceptance' | 'action'
export interface RunPlace { workspace: string; project: string; workflow: string; run: string; uid: string; seq: number; url: string | null }
export interface TaskPlace { id: string; cycle: number | null; url: string | null; state?: string; via?: 'input.cycle' | 'signaller' }
export interface RequestAction {
  kind: 'review-page' | 'answer' | 'task-page' | 'run-page' | 'link' | 'catalog-item' | 'scope-answer' | 'manifest-page' | 'service-page' | 'manual-close' | 'none'
  url: string | null
  // review: the round's route (start / decide) under the WFE base; answer: the run's ops route
  api?: string
  question?: string
  choices?: { value: string; label: string }[]
  // a room that mirrors the question and can still deliver a reply naming it
  room?: { conversation: string; message: number; open: boolean }
  // fixes/stall p3: a scope-bound question (its own, or a child's it relays): the choice is structured on this binding
  scope?: import('../shared/scopeChoice.ts').ScopeBinding
  actions?: string[]
  // ensure_notification p2: the native identity, revision and opening an action must name; the owner refuses it
  // when they no longer match (a stale tab cannot act on a replacement).
  native?: { ref: string; revision: string | null; opening?: string | null }
  label?: string
  // ensure_notification p3: a managed service's own page for this same request (Guild's approval of an intake
  // question): one row, the run's ID, with the specialized action beside the ordinary one
  specialized?: { url: string; by: string; label: string | null; native: { ref: string; revision: string | null; opening: string } }
}
export interface PersonRequest {
  id: string
  kind: RequestKind
  source: 'wfe-review' | 'wfe-question' | 'wfe-handoff' | 'conversation' | 'signaller' | 'manual' | 'catalog' | 'manifest' | 'service' | 'peer'
  // the reader scope that owns its closure when it is not the source's own (personRequestIndex.ts sourceKeyOf)
  scope?: string
  text: string
  addressee: string
  addresseeGiven?: string
  from: string | null
  since: string | null
  project: string | null
  run: RunPlace | null
  task: TaskPlace | null
  work: { node: string | null; name: string | null; waits: string; reserved?: unknown; disposition?: unknown; cycle?: unknown; affects?: string[]; login?: string }
  state?: string
  action: RequestAction
  // ensure_notification p1: why the person is needed (shared/assignment.ts), and the request this one relays (a child's
  // review seen from the run that delegated it), so a parent never opens a second request for it.
  assignment?: import('../shared/assignment.ts').Assignment | null
  via?: { delegation: string; parent: string } | null
  // the index's first sight and stable opening (server/personRequestIndex.ts)
  opened?: { at: string; seq: number } | null
  // p3: a request registered by hand: where its obligation was found
  origin?: string
  // p4: the peer request (r-…) that asked for the run holding it: the requesting installation shows this row as the
  // view of its own delegation (docs/person-requests.md *Across installations*)
  peerRequest?: string
  // p4, combined view only: an imported row's origin (shared/personRequestShare.ts)
  remote?: { instance: string; label: string; native: string; opening: number; revision: string; scope: string; state: string; relays?: { delegation: string; parent: string } | null }
}
// unconfigured: the source is not set up here (nothing can wait in it); unavailable/failed: configured but not read.
export interface SourceStatus { state: 'ok' | 'failed' | 'unavailable' | 'unconfigured'; at: string | null; ageSeconds: number | null; error: string | null; items: number }
export interface Excluded { id: string; reason: string }
// ensure_notification p1: a wait that may be the person's but cannot be routed to them as recorded (an open human
// review addressed to an agent's name). Shown, never dropped silently; corrected at its source (agdev core review reassign).
// p2: `target`: a required decision whose item cannot be decided as shown (stale, unreadable); `assignment`: a wait
// without a valid assignment or evidence. Both go back to the producer, never to the person.
// p3: `provider`: a service expected to list requests (it has open rows) is not declared any more: its rows stay until it
// answers again or a maintainer retires its scope.
export interface Fault { id: string; kind: 'routing' | 'target' | 'assignment' | 'provider'; reason: string; run: RunPlace | null; correction: string }
export interface RequestsView {
  person: string | null
  at: string
  complete: boolean
  items: PersonRequest[]
  sources: Record<string, SourceStatus>
  excluded: Excluded[]
  faults: Fault[]
  // ensure_notification p1: the durable index this view was merged into (server/personRequestIndex.ts)
  index?: { cursor: number; collectedAt: string | null; open: number; closed: number; error: string | null } | null
}

export interface PersonRequestsContext {
  exec: ExecStore | null
  registryFile: string
  conversations: () => ConversationService | null
  signaller: () => Promise<string | null>
  answerBase: () => string | null
  index?: () => import('./personRequestIndex.ts').PersonRequestIndex | null
  // ensure_notification p2: the Catalog's items (server/catalogItems.ts) and the manifests' requested acceptances
  catalog?: () => Promise<import('../shared/catalogItems.ts').CatalogItemsView | null>
  manifests?: () => Promise<{ items: PersonRequest[]; faults: Fault[] } | null>
  catalogBase?: () => string | null
  // ensure_notification p3: the services that declare `requests` (shared/serviceRequests.ts), with their status and URL
  providers?: () => Promise<ProviderDecl[] | null>
  // ensure_notification p3: the agents' logins that are lost, per worker (exec health); null: no execution here
  drain?: (idx: import('./personRequestIndex.ts').PersonRequestIndex) => void
  logins?: () => { worker: string; label?: string | null; agent: string; reason: string; since: string; by: string }[] | null
}
export interface ProviderDecl { project: string; service: string; path: string; url: string | null; status: string }
const PROVIDER_MS = 5_000

const seconds = (from: number, now = Date.now()) => Math.round((now - from) / 100) / 10
const ENDED = new Set(['completed', 'cancelled', 'handed-back'])

// The person rule (person.ts): the configured person, or another spelling of them; never an agent's name.
export function personOf(name: string | null | undefined, person: string | null): { is: boolean; given?: string } {
  if (!person) return { is: false }
  const n = (name ?? '').trim()
  if (!n) return { is: true }
  if (n === person) return { is: true }
  if (isAgentName(n)) return { is: false }
  const r = asThePerson(n)
  return r.name === person ? { is: true, ...(r.given ? { given: r.given } : {}) } : { is: false }
}

const firstLine = (t: string, n = 2000) => { const s = t.trim(); return s.length > n ? `${s.slice(0, n)}…` : s }

interface RunRows { seq: number; items: PersonRequest[]; excluded: Excluded[]; faults: Fault[] }

// From one run record, the person's open rounds and questions (pure: test/personRequests.test.ts).
export function rowsOfRun(rec: RunRecord, o: { workspace: string; uid: string; person: string | null; base: string | null; mirrors: (run: string, q: string) => { conversation: string; message: number; open: boolean }[]; task: (names: string[]) => TaskPlace | null }): { items: PersonRequest[]; excluded: Excluded[]; faults: Fault[] } {
  const items: PersonRequest[] = [], excluded: Excluded[] = [], faults: Fault[] = []
  const ref: RunRef = { workflow: rec.workflow, run: rec.run }
  const runName = `${o.workspace}/${rec.workflow}/${rec.run}`
  const base = o.base ? o.base.replace(/\/?$/, '/') : null
  const enc = encodeURIComponent
  const runUrl = base ? `${base}#/ws/${enc(o.workspace)}/run/${enc(ref.workflow)}/${enc(ref.run)}` : null
  const place: RunPlace = { workspace: o.workspace, project: rec.project, workflow: rec.workflow, run: rec.run, uid: o.uid, seq: rec.seq, url: runUrl }
  const graph = effectiveOf(rec)
  const nameOf = (node: string | null) => (node && (graph?.nodes[node] as { name?: string } | undefined)?.name) || null
  const cyc = (rec.input as { cycle?: { task?: string; n?: number } }).cycle
  const task: TaskPlace | null = cyc?.task ? { id: cyc.task, cycle: typeof cyc.n === 'number' ? cyc.n : null, url: null, via: 'input.cycle' } : o.task([runName, `${rec.project}/${rec.workflow}/${rec.run}`])
  const ended = ENDED.has(situation(rec))
  const runApi = `api/workspaces/${enc(o.workspace)}/runs/${enc(ref.workflow)}/${enc(ref.run)}`
  const src = (rec.input as { source?: { kind?: string; delegation?: string } }).source
  const via = src?.kind === 'delegation' && src.delegation ? { delegation: src.delegation, parent: src.delegation.replace(/#.*$/, '') } : null
  // p4: a run another installation asked for (peer request): its requests carry that request's identity
  const pr = (rec.input as { entrustedBy?: { peer?: { request?: string } } }).entrustedBy?.peer?.request
  const peerRequest = typeof pr === 'string' && /^r-[0-9a-f]{24}$/.test(pr) ? { peerRequest: pr } : {}

  for (const r of Object.values(rec.reviews ?? {})) {
    if (!isAwaitingPerson(r)) continue
    const id = `review:${o.uid}/${r.id}`
    const node = rec.nodes[r.node]
    const waits = !!node && node.state === 'waiting' && !!node.wait && 'review' in node.wait.on && node.wait.on.review === r.id
    if (!waits || ended) { excluded.push({ id, reason: `legacy: the round says ${r.state}, but ${ended ? `the run has ${situation(rec)}` : `its node ${r.node} is ${node?.state ?? 'missing'}`} — nothing waits on it` }); continue }
    const who = personOf(r.reviewer, o.person)
    if (!who.is) {
      // a human review node waits on a round addressed to an agent's name: a routing fault, not an agent's round
      const reason = `the human review ${r.id} on ${r.node} waits for "${r.reviewer}", an agent's name; the round cannot reach the person as recorded`
      excluded.push({ id, reason })
      faults.push({ id, kind: 'routing', reason, run: place, correction: `agdev core review reassign ${ref.workflow}/${ref.run} ${r.id} --workspace ${o.workspace} --because "<the reservation or binding review node>" (after checking who the review is for)` })
      continue
    }
    items.push({
      id, kind: 'review', source: 'wfe-review', text: firstLine(r.summary), addressee: o.person!, ...(who.given ? { addresseeGiven: who.given } : {}),
      from: r.prepared.by, since: r.prepared.at, project: rec.project, run: place, task, state: r.state,
      work: { node: r.node, name: nameOf(r.node), waits: `${r.node} waits on review ${r.id}`, ...(rec.nodes[r.node]?.disposition ? { disposition: rec.nodes[r.node]!.disposition } : {}), ...(cyc ? { cycle: cyc } : {}) },
      action: { kind: 'review-page', url: base ? `${base}#/ws/${enc(o.workspace)}/review/${enc(ref.workflow)}/${enc(ref.run)}/${enc(r.id)}` : null, api: `${runApi}/reviews/${enc(r.id)}` },
      assignment: r.assignment ?? null, via, ...peerRequest,
    })
  }

  for (const q of Object.values(rec.questions ?? {})) {
    if (questionState(q) !== 'open') continue
    const id = `question:${o.uid}/${q.id}`
    const who = personOf(q.to, o.person)
    if (!who.is) continue // an agent's question: not the person's (no row, no note: they are many)
    if (ended) { excluded.push({ id, reason: `legacy: open question to ${q.to} on a run that has ${situation(rec)} — no one would take up an answer` }); continue }
    const reserved = Object.entries((rec as { reserved?: Record<string, { question?: string }> }).reserved ?? {}).find(([, v]) => v?.question === q.id)
    const rooms = o.mirrors(runName, q.id)
    const room = rooms.find(m => m.open) ?? null
    items.push({
      id, kind: 'question', source: 'wfe-question', text: q.text, addressee: o.person!, ...(who.given ? { addresseeGiven: who.given } : {}),
      from: q.askedBy, since: q.asked, project: rec.project, run: place, task, state: 'open',
      work: { node: q.node, name: nameOf(q.node), waits: q.node ? `${q.node} waits on ${q.id}` : `${q.id} (asked outside a node)`, ...(reserved ? { reserved: { id: reserved[0], ...reserved[1] } } : {}), ...(cyc ? { cycle: cyc } : {}) },
      action: {
        kind: q.scope ? 'scope-answer' : 'answer', url: runUrl, api: `${runApi}/ops`, question: q.id, ...(q.scope ? { scope: q.scope } : {}),
        ...(q.handBack ? { choices: [{ value: 'there', label: `${q.handBack.project}/${q.handBack.workflow} で改めて依頼する (there)` }, { value: 'here', label: 'このまま続ける (here)' }] } : {}),
        ...(room ? { room } : rooms[0] ? { room: rooms[0] } : {}),
      },
      via, ...peerRequest,
    })
  }

  // ensure_notification p2: a reached reservation is joined to the question or review that asks the person; one with
  // neither is a fault for the run's agent (never a second request, never a request made here).
  if (!ended) for (const rp of Object.values((rec as { reserved?: Record<string, { id: string; kind: string; clause: string; needs: string; node: string | null; question: string | null; seq: number }> }).reserved ?? {})) {
    const q = rp.question ? rec.questions?.[rp.question] : undefined
    const round = Object.values(rec.reviews ?? {}).find(r => (rp.node ? r.node === rp.node : true) && (r.prepared?.seq ?? 0) >= rp.seq)
    // a question to the person asked at or after the point (an unrecorded link) also counts: never ask twice
    const at = rec.history?.find(h => (h as { seq?: number }).seq === rp.seq)?.at
    const later = Object.values(rec.questions ?? {}).some(x => personOf(x.to, o.person).is && (!at || x.asked >= at))
    if ((q && personOf(q.to, o.person).is) || round || later) continue
    faults.push({ id: `reserved:${o.uid}/${rp.id}`, kind: 'assignment', reason: `${runName} reached ${rp.kind} ${rp.id} ("${firstLine(rp.clause, 160)}": ${firstLine(rp.needs, 160)}) at seq ${rp.seq}, but ${rp.question ? `its question ${rp.question} ${q ? `is addressed to ${q.to}` : 'does not exist'}` : 'no question to the person or review round names it'}`, run: place, correction: `the run's agent asks the person once (agdev core run ask … --to <the person>, then record it on the point) or prepares the review on ${rp.node ?? 'its node'}` })
  }

  // ensure_notification p1: a hold handed to the person (run.handoff): what they must do before the run can go on.
  const hold = (rec as { control?: { hold?: { kind: string; since: string; reason: string; cause?: { code?: string; kind?: string; worker?: string } | null; handoff?: { to: string; needs: string; then: string | null; by: string; at: string; seq: number; incident: string | null } } | null } }).control?.hold
  const ho = hold?.handoff
  if (ho && !ended) {
    const id = `handoff:${o.uid}@${ho.seq}`
    const who = personOf(ho.to, o.person)
    if (!who.is) excluded.push({ id, reason: `the hold is handed to ${ho.to}, not the person` })
    else items.push({
      id, kind: 'handoff', source: 'wfe-handoff', text: ho.needs, addressee: o.person!, ...(who.given ? { addresseeGiven: who.given } : {}),
      from: ho.by, since: ho.at, project: rec.project, run: place, task, state: hold!.kind,
      // p3: a hand-off WFE made itself for a lost login that WFE will continue on its own is part of that node's
      // login action (one row per episode, joined in the collector); a run WFE already continued once stays its own
      work: { node: null, name: null, waits: `the run is held (${hold!.kind}: ${firstLine(hold!.reason, 200)})${ho.then ? `; afterwards: ${ho.then}` : ''}`, ...(ho.by === 'wfe' && hold!.cause?.kind === 'auth' && hold!.cause.worker && !loginContinued(rec as never, hold!.cause.worker) ? { login: hold!.cause.worker } : {}) },
      action: { kind: 'run-page', url: runUrl, api: `${runApi}/ops` },
      assignment: { party: 'person', basis: 'person-only', reason: `handed to the person by ${ho.by}: ${firstLine(ho.needs, 300)}`, evidence: [`run.handoff seq ${ho.seq}`, ...(ho.incident ? [`incident ${ho.incident}`] : [])], decider: o.person, blocks: [runName] },
      via, ...peerRequest,
    })
  }
  return { items, excluded, faults }
}

interface SignallerTask { id: string; state: string; person?: string; url?: string; next?: { kind?: string; cycle?: number; who?: string; text?: string; opened?: { seq: number; at: string; kind: string }; assignment?: { basis?: string; reason?: string; evidence?: string[] } } | null; open_run?: string | null; open_cycle?: number | null; work?: { child?: string | null }[] }

// From signaller's task listing, the person's decisions (pure).
export function rowsOfTasks(tasks: SignallerTask[], person: string | null, signaller: string): { items: PersonRequest[]; excluded: Excluded[] } {
  const items: PersonRequest[] = [], excluded: Excluded[] = []
  for (const t of tasks) {
    const nx = t.next
    if (!nx || nx.kind !== 'decision' || t.state === 'ended') continue
    const id = `decision:${t.id}#c${nx.cycle ?? '?'}@${nx.opened?.seq ?? '?'}`
    const who = personOf(nx.who, person)
    if (!who.is) { excluded.push({ id, reason: `the decision is ${nx.who}'s, not the person's` }); continue }
    const url = t.url ?? new URL(`recurring/${encodeURIComponent(t.id)}`, signaller).toString()
    items.push({
      id, kind: 'decision', source: 'signaller', text: nx.text ?? '', addressee: person!, ...(who.given ? { addresseeGiven: who.given } : {}),
      from: 'signaller', since: nx.opened?.at ?? null, project: null, run: null,
      task: { id: t.id, cycle: nx.cycle ?? null, url, state: t.state, via: 'signaller' }, state: t.state,
      work: { node: null, name: null, waits: `${t.id} cycle ${nx.cycle ?? '?'} (${t.state})` },
      action: { kind: 'task-page', url, actions: t.state === 'paused' ? ['resume', 'start', 'end'] : ['start', 'end'], native: { ref: `task/${t.id}`, revision: `c${nx.cycle ?? '?'}`, opening: nx.opened ? String(nx.opened.seq) : null } },
      // ensure_notification p2: why the person decides, as signaller recorded it (the opening's reason and evidence)
      assignment: nx.assignment?.reason ? { party: 'person', basis: (['person-only', 'reserved', 'policy'].includes(nx.assignment.basis ?? '') ? nx.assignment.basis : 'person-only') as 'person-only', reason: nx.assignment.reason, evidence: nx.assignment.evidence ?? [], scope: `${t.id} cycle ${nx.cycle ?? '?'}: start it or end the task`, decider: person, blocks: [t.id] }
        : { party: 'person', basis: 'person-only', reason: nx.text ?? 'a long task waits for the person\'s decision', evidence: [`${t.id} next decision${nx.opened ? ` opened at seq ${nx.opened.seq}` : ''}`], decider: person, blocks: [t.id], fault: 'signaller recorded no reason for this decision' },
    })
  }
  return { items, excluded }
}

export class PersonRequests {
  private readonly ctx: PersonRequestsContext
  private runCache = new Map<string, RunRows>()
  private current: { view: RequestsView; at: number } | null = null
  private inflight: Promise<RequestsView> | null = null
  private status: RequestsView['sources'] = { runs: blank(), conversations: blank(), signaller: blank(), manual: blank() }
  private kept: { runs: PersonRequest[]; conversations: PersonRequest[]; signaller: PersonRequest[]; tasks: SignallerTask[]; signallerUrl: string | null } = { runs: [], conversations: [], signaller: [], tasks: [], signallerUrl: null }
  constructor(ctx: PersonRequestsContext) { this.ctx = ctx }

  // A snapshot no older than `maxAge` seconds; readers within it share one.
  async get(maxAge = REFRESH_MS / 1000): Promise<RequestsView> {
    if (this.current && Date.now() - this.current.at <= maxAge * 1000) return this.current.view
    this.inflight ??= this.refresh(maxAge).finally(() => { this.inflight = null })
    return await this.inflight
  }

  private async refresh(maxAge: number): Promise<RequestsView> {
    const person = thePerson()
    // signaller first (its cycles name the task of a run without input.cycle); the others in parallel with it
    const sig = this.readSignaller(person)
    const conv = this.readConversations(person)
    await sig
    const runs = this.readRuns(person, maxAge)
    const [, convRows] = await Promise.all([runs, conv])
    // a conversation-only question is kept; one a run question backs is that row's room route
    const backed = new Set(this.kept.runs.flatMap(r => r.action.room ? [`${r.action.room.conversation}#${r.action.room.message}`] : []))
    let idx: import('./personRequestIndex.ts').PersonRequestIndex | null = null
    let manual: PersonRequest[] = []
    try {
      idx = this.ctx.index?.() ?? null
      if (idx) {
        // p3: registrations queued while WFE did not answer are applied first, in order (personRequestJournal.ts)
        try { this.ctx.drain?.(idx) } catch (e) { console.log(`person-requests journal: ${(e as Error).message}`) }
        const { manualRow } = await import('./personRequestIndex.ts')
        manual = idx.manualOpen().map(manualRow)
        this.status.manual = { state: 'ok', at: new Date().toISOString(), ageSeconds: 0, error: null, items: manual.length }
      } else this.status.manual = { ...blank(), state: 'unavailable', error: 'no request index on this service' }
    } catch (e) { this.status.manual = { ...this.status.manual, state: 'failed', error: (e as Error).message } }
    const [cat, man, prov] = await Promise.all([this.readCatalog(person, idx), this.readManifests(), this.readProviders(person, idx)])
    const runRows = this.kept.runs.map(r => withPublisher(r, cat.publisher))
    let items = [...runRows, ...convRows.filter(r => !backed.has(r.id.replace(/^message:/, ''))), ...this.kept.signaller, ...manual, ...cat.items, ...man.items, ...prov.items]
    // a scope whose reader did not answer keeps its last rows (also after a restart: from the index)
    if (idx) {
      const have = new Set(items.map(i => i.id))
      const { sourceKeyOf } = await import('./personRequestIndex.ts')
      for (const [scope, st] of Object.entries(this.status)) if (st.state === 'failed' || st.state === 'unavailable') for (const r of idx.openOf(scope)) if (!have.has(r.id) && sourceKeyOf(r) === scope) { items.push({ ...r, state: r.state ?? 'open' }); have.add(r.id) }
    }
    // a provider's item that relays a WFE request is that request's specialized action: one row, never two
    const relayed = joinAliases(items, prov.aliases)
    // p3: one login action per worker and episode, carrying the runs WFE handed off for it
    const logins = this.readLogins(person)
    items = [...joinLogins(items, logins.items, logins.folded), ...logins.items]
    items.sort((a, b) => (a.since ?? '').localeCompare(b.since ?? ''))
    const excluded = [...[...this.runCache.values()].flatMap(c => c.excluded), ...rowsOfTasks(this.kept.tasks, person, this.kept.signallerUrl ?? 'http://signaller/').excluded, ...cat.excluded, ...relayed.excluded, ...logins.folded]
    const faults = [...[...this.runCache.values()].flatMap(c => c.faults), ...cat.faults, ...man.faults, ...prov.faults]
    if (!person) faults.push({ id: 'person', kind: 'routing', reason: 'no person is configured on this installation (conversations.json person): nothing can be addressed to them', run: null, correction: 'set "person" in the area\'s conversations.json' })
    const view: RequestsView = { person, at: new Date().toISOString(), complete: Object.values(this.status).every(s => s.state === 'ok' || s.state === 'unconfigured'), items, sources: structuredClone(this.status), excluded, faults }
    for (const s of Object.values(view.sources)) s.ageSeconds = s.at ? seconds(Date.parse(s.at)) : null
    if (idx) {
      try { idx.reconcile(view) } catch { /* recorded on the index */ }
      view.index = { cursor: idx.cursor(), collectedAt: idx.collectedAt, ...idx.counts(), error: idx.lastError }
      if (idx.lastError) view.complete = false
    }
    this.current = { view, at: Date.now() }
    return view
  }

  // ensure_notification p2: the Catalog's required decisions. Each Catalog reader is its own scope (catalog.<reader>):
  // a binding closes only when its own reader answered without the item. Optional items make no row.
  private async readCatalog(person: string | null, idx: import('./personRequestIndex.ts').PersonRequestIndex | null): Promise<{ items: PersonRequest[]; faults: Fault[]; excluded: Excluded[]; publisher: Map<string, import('../shared/catalogItems.ts').CatalogItem> }> {
    const out = { items: [] as PersonRequest[], faults: [] as Fault[], excluded: [] as Excluded[], publisher: new Map<string, import('../shared/catalogItems.ts').CatalogItem>() }
    const { CATALOG_READERS } = await import('../shared/catalogItems.ts')
    const scopes = CATALOG_READERS.filter(r => r !== 'publisher' && r !== 'publication')
    if (!this.ctx.catalog) { for (const r of scopes) this.status[`catalog.${r}`] = { ...blank(), state: 'unconfigured', error: 'no catalog reader on this service' }; return out }
    let v: import('../shared/catalogItems.ts').CatalogItemsView | null
    try { v = await this.ctx.catalog() } catch (e) { for (const r of scopes) this.status[`catalog.${r}`] = { ...(this.status[`catalog.${r}`] ?? blank()), state: 'failed', error: (e as Error).message }; return out }
    if (!v) { for (const r of scopes) this.status[`catalog.${r}`] = { ...blank(), state: 'unconfigured', error: 'no catalog is attached' }; return out }
    for (const x of v.items) if (x.kind === 'publisher') out.publisher.set(x.ref, x)
    const bindings = idx?.requiredOpen() ?? []
    const rows = rowsOfCatalog(v, bindings, person, this.ctx.catalogBase?.() ?? null)
    for (const s of rows.settled) idx?.settleRequired(s.id, s.evidence)
    out.items = rows.items; out.faults = rows.faults; out.excluded = rows.excluded
    for (const r of scopes) {
      const st = v.readers[r]
      const n = rows.items.filter(i => i.scope === `catalog.${r}`).length
      this.status[`catalog.${r}`] = st.state === 'ok' ? { state: 'ok', at: v.at, ageSeconds: 0, error: null, items: n }
        : st.state === 'unconfigured' ? { ...blank(), state: 'unconfigured', error: st.error } : { ...(this.status[`catalog.${r}`] ?? blank()), state: 'failed', error: st.error }
    }
    return out
  }

  // ensure_notification p3: each service that declares `requests` is its own scope. Read in parallel, each bounded by
  // PROVIDER_MS and PROVIDER_MAX_BYTES: one outage never holds the others. A failed read, an invalid or partial answer,
  // or a declared service that is not running fails the scope (its last rows stay); a scope with open rows whose
  // service is no longer declared fails too, with a fault, until the service answers again or its scope is retired.
  private async readProviders(person: string | null, idx: import('./personRequestIndex.ts').PersonRequestIndex | null): Promise<{ items: PersonRequest[]; aliases: PersonRequest[]; faults: Fault[] }> {
    const out = { items: [] as PersonRequest[], aliases: [] as PersonRequest[], faults: [] as Fault[] }
    const sr = await import('../shared/serviceRequests.ts')
    const expected = new Set(idx?.openScopes('service.') ?? [])
    const prior = Object.keys(this.status).filter(k => k.startsWith('service.'))
    let decl: ProviderDecl[] | null = null
    try { decl = this.ctx.providers ? await this.ctx.providers() : null }
    catch (e) {
      for (const k of new Set([...prior, ...expected])) this.status[k] = { ...(this.status[k] ?? blank()), state: 'failed', error: `the service directory could not be read: ${(e as Error).message}` }
      return out
    }
    const declared = new Set((decl ?? []).map(d => sr.providerScope(d.project, d.service)))
    await Promise.all((decl ?? []).map(async d => {
      const scope = sr.providerScope(d.project, d.service)
      const name = `${d.project}/${d.service}`
      if (!d.url || !['running', 'behind'].includes(d.status)) { this.status[scope] = { ...(this.status[scope] ?? blank()), state: 'failed', error: `${name} is ${d.status}${d.url ? '' : ' (no address)'}: its requests are not read` }; return }
      try {
        const r = await fetch(new URL(d.path, d.url), { signal: AbortSignal.timeout(PROVIDER_MS), headers: { accept: 'application/json' } })
        if (!r.ok) throw new Error(`${r.status} ${r.statusText}`)
        const raw = await r.text()
        if (raw.length > sr.PROVIDER_MAX_BYTES) throw new Error(`the answer is over ${sr.PROVIDER_MAX_BYTES / 1024} KiB`)
        const ans = sr.parseProviderAnswer(JSON.parse(raw), person, d)
        let n = 0
        for (const it of ans.items) {
          const row = providerRow(it, d, scope, person)
          if (it.alias) out.aliases.push({ ...row, work: { ...row.work, reserved: { alias: it.alias } } })
          else { out.items.push(row); n++ }
        }
        this.status[scope] = { state: 'ok', at: ans.at, ageSeconds: 0, error: null, items: n }
      } catch (e) {
        this.status[scope] = { ...(this.status[scope] ?? blank()), state: 'failed', error: (e as Error).name === 'TimeoutError' ? `no answer within ${PROVIDER_MS / 1000} s` : (e as Error).message.slice(0, 300) }
      }
    }))
    for (const scope of expected) {
      if (declared.has(scope)) continue
      const [, project, service] = scope.split('.')
      this.status[scope] = { ...(this.status[scope] ?? blank()), state: 'failed', error: `${project}/${service} is not declared any more, but its requests are open` }
      out.faults.push({ id: scope, kind: 'provider', reason: `${project}/${service} listed requests of the person and is no longer a declared provider (project.yaml services.${service}.requests); its last rows stay open`, run: null, correction: `restore the service's requests path, or, after settling its requests at their source, agdev core person request retire ${scope} --evidence "<where they were settled>"` })
    }
    // a provider that went away with nothing open was never owed anything: its scope is dropped, not failed
    for (const k of prior) if (!declared.has(k) && !expected.has(k)) delete this.status[k]
    return out
  }

  // ensure_notification p3: a lost agent login is one person's action per worker, agent and episode (`since`), whatever
  // number of runs it holds. It closes when the worker's own check passes (exec health ok): confirmed recovery.
  private readLogins(person: string | null): { items: PersonRequest[]; folded: Excluded[] } {
    if (!this.ctx.logins) { this.status.workers = { ...blank(), state: 'unconfigured', error: 'no execution here' }; return { items: [], folded: [] } }
    try {
      const lost = this.ctx.logins()
      if (lost === null) { this.status.workers = { ...blank(), state: 'unconfigured', error: 'no execution here' }; return { items: [], folded: [] } }
      const items = lost.map(h => loginRow(h, person))
      this.status.workers = { state: 'ok', at: new Date().toISOString(), ageSeconds: 0, error: null, items: items.length }
      return { items, folded: [] }
    } catch (e) { this.status.workers = { ...(this.status.workers ?? blank()), state: 'failed', error: (e as Error).message }; return { items: [], folded: [] } }
  }

  private async readManifests(): Promise<{ items: PersonRequest[]; faults: Fault[] }> {
    if (!this.ctx.manifests) { this.status.manifests = { ...blank(), state: 'unconfigured', error: 'no manifest reader on this service' }; return { items: [], faults: [] } }
    try {
      const r = await this.ctx.manifests()
      if (!r) { this.status.manifests = { ...blank(), state: 'unconfigured', error: 'no manifests here' }; return { items: [], faults: [] } }
      this.status.manifests = { state: 'ok', at: new Date().toISOString(), ageSeconds: 0, error: null, items: r.items.length }
      return r
    } catch (e) { this.status.manifests = { ...(this.status.manifests ?? blank()), state: 'failed', error: (e as Error).message }; return { items: [], faults: [] } }
  }

  private async readRuns(person: string | null, maxAge: number): Promise<void> {
    const exec = this.ctx.exec
    if (!exec) { this.status.runs = { ...blank(), state: 'unavailable', error: 'execution is not configured on this service' }; return }
    try {
      const holder = observationSnapshot(exec, this.ctx.registryFile)
      holder.start()
      // a reader asking for a fresh list (after acting) gets an observation as fresh; others share the snapshot
      const snap = await holder.get(Math.min(30, maxAge))
      if (!snap) throw new Error('the observation has no snapshot yet')
      const base = this.ctx.answerBase()
      const cs = this.ctx.conversations()
      const mirrors = (run: string, q: string) => cs?.questionMessages(run, q) ?? []
      const taskOf = (names: string[]) => taskOfRun(this.kept.tasks, names)
      const seen = new Set<string>()
      const failed: string[] = []
      for (const r of snap.runs) {
        const wants = (r.inputs?.questions ?? []).some(q => q.state === 'open') || (r.execution?.waiting ?? []).some(w => !!w.on && typeof w.on === 'object' && 'review' in (w.on as object)) || !!r.hold?.handoff
        if (!wants || r.seq === null) continue
        const uid = r.identity.uid
        seen.add(uid)
        const c = this.runCache.get(uid)
        if (c && c.seq === r.seq) continue // the record did not change (task and room context are refreshed below)
        try {
          const ws = await exec.workspace(r.identity.workspace)
          const ref = { workflow: r.identity.workflow, run: r.identity.run }
          const rec = (await readRun(await runSpace(ws, ref), ref)).record as RunRecord | null
          if (!rec) { failed.push(`${r.identity.workspace}/${ref.workflow}/${ref.run}: unreadable`); continue }
          const rows = rowsOfRun(rec, { workspace: r.identity.workspace, uid, person, base, mirrors, task: taskOf })
          this.runCache.set(uid, { seq: rec.seq, ...rows })
        } catch (e) { failed.push(`${r.identity.workspace}/${r.identity.workflow}/${r.identity.run}: ${(e as Error).message}`) }
      }
      for (const uid of [...this.runCache.keys()]) if (!seen.has(uid)) this.runCache.delete(uid)
      // task and room context are re-read every refresh (both are cheap) on the cached rows
      this.kept.runs = [...this.runCache.values()].flatMap(c => c.items).map(it => refreshContext(it, taskOf, mirrors))
      this.status.runs = { state: failed.length ? 'failed' : 'ok', at: snap.snapshot.computedAt, ageSeconds: snap.snapshot.ageSeconds, error: failed.length ? `${failed.length} run(s) not read: ${failed.slice(0, 3).join('; ')}` : (snap.snapshot.lastError ?? null), items: this.kept.runs.length }
    } catch (e) {
      this.status.runs = { ...this.status.runs, state: 'failed', error: (e as Error).message }
    }
  }

  private async readConversations(person: string | null): Promise<PersonRequest[]> {
    const cs = this.ctx.conversations()
    if (!cs) { this.status.conversations = { ...blank(), state: 'unavailable', error: 'conversations are not configured on this service' }; return [] }
    try {
      const rows = await cs.personQuestions()
      const items: PersonRequest[] = rows.map(r => ({
        id: `message:${r.conversation}#${r.message}`, kind: 'question', source: 'conversation', text: r.text, addressee: person ?? '', from: r.from, since: r.at,
        project: null, run: null, task: null, state: r.closed ? 'handed-over' : 'open', work: { node: null, name: null, waits: r.closed ? `handed over when the room ${r.title ?? r.conversation} closed: a reply naming it reopens the room` : `the room ${r.title ?? r.conversation} awaits a reply${r.run ? ` (${r.run} ${r.question})` : ''}` },
        action: { kind: 'answer', url: null, room: { conversation: r.conversation, message: r.message, open: !r.closed } },
      }))
      this.status.conversations = { state: 'ok', at: new Date().toISOString(), ageSeconds: 0, error: null, items: items.length }
      this.kept.conversations = items
      return items
    } catch (e) {
      this.status.conversations = { ...this.status.conversations, state: 'failed', error: (e as Error).message }
      return this.kept.conversations
    }
  }

  private async readSignaller(person: string | null): Promise<void> {
    try {
      const url = await this.ctx.signaller()
      if (!url) { this.status.signaller = { ...this.status.signaller, state: 'unavailable', error: 'no running signaller schedule service' }; return }
      const r = await fetch(new URL('api/recurring', url), { signal: AbortSignal.timeout(SIGNALLER_MS) })
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`)
      const tasks = ((await r.json()) as { tasks?: SignallerTask[] }).tasks ?? []
      this.kept.tasks = tasks
      this.kept.signallerUrl = url
      this.kept.signaller = rowsOfTasks(tasks, person, url).items
      this.status.signaller = { state: 'ok', at: new Date().toISOString(), ageSeconds: 0, error: null, items: this.kept.signaller.length }
    } catch (e) {
      this.status.signaller = { ...this.status.signaller, state: 'failed', error: (e as Error).name === 'TimeoutError' ? `no answer within ${SIGNALLER_MS / 1000} s` : (e as Error).message }
    }
  }
}

const blank = (): SourceStatus => ({ state: 'unavailable', at: null, ageSeconds: null, error: 'not read yet', items: 0 })

// The task and cycle a run serves, from signaller's tasks: the open cycle's run or one of its children.
export function taskOfRun(tasks: SignallerTask[], names: string[]): TaskPlace | null {
  for (const t of tasks) {
    if ((t.open_run && names.includes(t.open_run)) || (t.work ?? []).some(w => !!w.child && names.includes(w.child))) return { id: t.id, cycle: t.open_cycle ?? null, url: t.url ?? null, state: t.state, via: 'signaller' }
  }
  return null
}

// The Catalog's required decisions as rows (pure). A binding whose item is open makes one row; one whose reader answered
// without the item is settled at its source; a stale item goes back to its producer as a fault.
export function rowsOfCatalog(v: import('../shared/catalogItems.ts').CatalogItemsView, bindings: import('./personRequestIndex.ts').RequiredBinding[], person: string | null, catalogBase: string | null): { items: PersonRequest[]; faults: Fault[]; settled: { id: string; evidence: string }[]; excluded: Excluded[] } {
  const items: PersonRequest[] = [], faults: Fault[] = [], settled: { id: string; evidence: string }[] = [], excluded: Excluded[] = []
  const byRef = new Map(v.items.map(x => [x.ref, x]))
  for (const b of bindings) {
    if (!b.ref || !b.id.startsWith('catalog:')) continue
    const reader = b.scope.replace(/^catalog\./, '') as import('../shared/catalogItems.ts').CatalogReader
    const st = v.readers[reader]
    const x = byRef.get(b.ref)
    if (!x) { if (st?.state === 'ok') settled.push({ id: b.id, evidence: `the ${reader} reader answered at ${v.at} without ${b.ref}: decided, replaced or withdrawn in the Catalog` }); continue }
    if (x.stale) { excluded.push({ id: b.id, reason: `returned to ${b.by}: ${x.stale}` }); faults.push({ id: b.id, kind: 'target', reason: `${b.ref} cannot be decided as shown: ${x.stale}`, run: null, correction: `${b.by}: ask for a new reading, then require the new item (agdev core person request withdraw ${b.ref} … ; require <new ref>)` }); continue }
    if (!b.assignment?.evidence?.length) { faults.push({ id: b.id, kind: 'assignment', reason: `${b.ref} is required without evidence`, run: null, correction: `${b.by}: withdraw it, or require it again with the instruction that needs the person` }); continue }
    const href = catalogBase ? `${catalogBase.replace(/\/?$/, '/')}${(x.ref && `#/catalog?item=${encodeURIComponent(x.ref)}`)}` : null
    items.push({
      id: b.id, kind: 'catalog', source: 'catalog', scope: b.scope, text: x.title, addressee: person ?? '', from: b.by, since: b.at, project: null, run: null, task: null, state: 'open',
      work: { node: null, name: null, waits: b.assignment.blocks?.length ? `${b.assignment.blocks.join(', ')} wait${b.assignment.blocks.length === 1 ? 's' : ''} on it` : `required by ${b.by}` },
      action: { kind: 'catalog-item', url: href, native: { ref: x.ref, revision: x.revision, opening: b.at } },
      assignment: b.assignment, via: null,
    })
  }
  return { items, faults, settled, excluded }
}

// A publisher's question is one run question: its Catalog card names the same request. The row's action becomes the
// versioned scope answer (a free-text answer cannot settle it) when the run attached a proposal bound to it.
export function withPublisher(it: PersonRequest, publisher: Map<string, import('../shared/catalogItems.ts').CatalogItem>): PersonRequest {
  const x = publisher.get(it.id)
  if (!x || it.kind !== 'question') return it
  const q = x.question!
  if (!q.version) return { ...it, action: { ...it.action, native: { ref: x.ref, revision: null } } }
  const catalogUrl = it.run?.url ? `${it.run.url.replace(/#.*$/, '')}#/catalog?item=${encodeURIComponent(x.ref)}` : it.action.url
  return { ...it, action: { kind: 'scope-answer', url: catalogUrl, api: it.action.api, question: q.id, native: { ref: x.ref, revision: q.version }, ...(it.action.scope ? { scope: it.action.scope } : {}), ...(it.action.room ? { room: it.action.room } : {}) } }
}

function refreshContext(it: PersonRequest, taskOf: (names: string[]) => TaskPlace | null, mirrors: (run: string, q: string) => { conversation: string; message: number; open: boolean }[]): PersonRequest {
  if (!it.run) return it
  const name = `${it.run.workspace}/${it.run.workflow}/${it.run.run}`
  const task = it.task?.via === 'input.cycle' ? it.task : taskOf([name, `${it.run.project}/${it.run.workflow}/${it.run.run}`])
  let action = it.action
  if (it.kind === 'question' && it.action.question) {
    const rooms = mirrors(name, it.action.question)
    const room = rooms.find(m => m.open) ?? rooms[0]
    const { room: _old, ...rest } = it.action
    action = room ? { ...rest, room } : rest
  }
  return { ...it, task, action }
}

// A lost login as the person's action (pure). The ID is the episode: a new loss after a recovery is a new request.
export function loginRow(h: { worker: string; label?: string | null; agent: string; reason: string; since: string; by: string }, person: string | null): PersonRequest {
  const where = `${h.worker}${h.label ? ` (${h.label})` : ''}`
  return {
    id: `login:${h.worker}/${h.agent}@${h.since}`, kind: 'handoff', source: 'wfe-handoff', scope: 'workers',
    text: `Log in to ${h.agent === 'claude' ? 'Claude Code' : h.agent} on ${where} as the executor's user (claude /login there, or renew its credential). Its ${h.agent} work waits; WFE continues the runs it handed off for this when the node's login check passes.`,
    addressee: person ?? '', from: h.by === 'wfe' ? 'wfe' : h.worker, since: h.since, project: null, run: null, task: null, state: 'lost',
    work: { node: null, name: null, waits: `${h.agent} work on ${h.worker}`, affects: [] },
    action: { kind: 'none', url: null, native: { ref: `worker/${h.worker}/${h.agent}`, revision: null, opening: h.since } },
    assignment: { party: 'person', basis: 'person-only', reason: `only the person can log the executor's user in on ${h.worker}: ${firstLine(h.reason, 300)}`, evidence: [`health ${h.worker}/${h.agent} lost since ${h.since} (by ${h.by})`], decider: person, blocks: [h.worker] },
    via: null,
  }
}

// The runs WFE handed off for a lost login join that worker's login row (their IDs and hand-off entries as its
// evidence); each run's own row is excluded, not dropped: its evidence stays on the login row. A hand-off by anyone
// else, or a run WFE already continued once, keeps its own row.
export function joinLogins(items: PersonRequest[], logins: PersonRequest[], folded: Excluded[]): PersonRequest[] {
  const byWorker = new Map(logins.map(l => [l.id.replace(/^login:([^/]+)\/.*$/, '$1'), l]))
  return items.filter(it => {
    const w = it.kind === 'handoff' && it.source === 'wfe-handoff' ? it.work.login : undefined
    const l = w ? byWorker.get(w) : undefined
    if (!l) return true
    const run = it.run ? `${it.run.workspace}/${it.run.workflow}/${it.run.run}` : it.id
    l.work.affects = [...(l.work.affects ?? []), run]
    l.assignment = { ...l.assignment!, evidence: [...l.assignment!.evidence, `${it.id} (run.handoff by wfe)`].slice(0, 20), blocks: [...(l.assignment!.blocks ?? []), run].slice(0, 20) }
    l.work.waits = `${l.work.affects.length} run(s) on ${w}: ${l.work.affects.join(', ')}`
    folded.push({ id: it.id, reason: `part of ${l.id}: one login action for the node; WFE continues this run when the login check passes` })
    return false
  })
}

// A provider's item as a row: the namespace and the scope are WFE's (the registered service), the decider the person.
export function providerRow(it: import('../shared/serviceRequests.ts').ProviderItem, d: { project: string; service: string }, scope: string, person: string | null): PersonRequest {
  const name = `${d.project}/${d.service}`
  return {
    id: `service:${name}/${it.id}@${it.opening}`, kind: it.kind === 'action' ? 'action' : it.kind, source: 'service', scope, text: it.text, addressee: person ?? '',
    from: name, since: it.since, project: d.project, run: null, task: null, state: 'open',
    work: { node: null, name: null, waits: it.waits ?? `${name} waits on it`, ...(it.affects.length ? { affects: it.affects } : {}) },
    action: { kind: 'service-page', url: it.action.url, ...(it.action.label ? { label: it.action.label } : {}), native: { ref: it.id, revision: it.revision, opening: it.opening } },
    assignment: it.assignment, via: null,
  }
}

// A provider's item naming a WFE request (`alias`) adds its page to that row; it never opens a row of its own. When
// the WFE request is not open, the item is excluded with that reason (the run settled it; the provider follows).
export function joinAliases(items: PersonRequest[], aliases: PersonRequest[]): { excluded: Excluded[] } {
  const excluded: Excluded[] = []
  const byId = new Map(items.map((x, i) => [x.id, i]))
  for (const a of aliases) {
    const alias = (a.work.reserved as { alias: string }).alias
    const i = byId.get(alias)
    if (i === undefined) { excluded.push({ id: a.id, reason: `relays ${alias}, which is not open (answered, withdrawn or ended at its run): the provider follows` }); continue }
    items[i] = { ...items[i], action: { ...items[i].action, specialized: { url: a.action.url!, by: a.from ?? '', label: a.action.label ?? null, native: { ref: a.action.native!.ref, revision: a.action.native!.revision, opening: a.action.native!.opening ?? '' } } } }
  }
  return { excluded }
}

// One per server process.
let shared: PersonRequests | null = null
export function personRequests(ctx: PersonRequestsContext): PersonRequests { return shared ??= new PersonRequests(ctx) }
