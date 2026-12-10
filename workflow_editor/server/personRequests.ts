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

export const REFRESH_MS = 10_000
const SIGNALLER_MS = 8_000

export type RequestKind = 'review' | 'question' | 'decision'
export interface RunPlace { workspace: string; project: string; workflow: string; run: string; uid: string; seq: number; url: string | null }
export interface TaskPlace { id: string; cycle: number | null; url: string | null; state?: string; via?: 'input.cycle' | 'signaller' }
export interface RequestAction {
  kind: 'review-page' | 'answer' | 'task-page'
  url: string | null
  // review: the round's route (start / decide) under the WFE base; answer: the run's ops route
  api?: string
  question?: string
  choices?: { value: string; label: string }[]
  // a room that mirrors the question and can still deliver a reply naming it
  room?: { conversation: string; message: number; open: boolean }
  actions?: string[]
}
export interface PersonRequest {
  id: string
  kind: RequestKind
  source: 'wfe-review' | 'wfe-question' | 'conversation' | 'signaller'
  text: string
  addressee: string
  addresseeGiven?: string
  from: string | null
  since: string | null
  project: string | null
  run: RunPlace | null
  task: TaskPlace | null
  work: { node: string | null; name: string | null; waits: string; reserved?: unknown; disposition?: unknown; cycle?: unknown }
  state?: string
  action: RequestAction
}
export interface SourceStatus { state: 'ok' | 'failed' | 'unavailable'; at: string | null; ageSeconds: number | null; error: string | null; items: number }
export interface Excluded { id: string; reason: string }
export interface RequestsView {
  person: string | null
  at: string
  complete: boolean
  items: PersonRequest[]
  sources: Record<'runs' | 'conversations' | 'signaller', SourceStatus>
  excluded: Excluded[]
}

export interface PersonRequestsContext {
  exec: ExecStore | null
  registryFile: string
  conversations: () => ConversationService | null
  signaller: () => Promise<string | null>
  answerBase: () => string | null
}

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

interface RunRows { seq: number; items: PersonRequest[]; excluded: Excluded[] }

// From one run record, the person's open rounds and questions (pure: test/personRequests.test.ts).
export function rowsOfRun(rec: RunRecord, o: { workspace: string; uid: string; person: string | null; base: string | null; mirrors: (run: string, q: string) => { conversation: string; message: number; open: boolean }[]; task: (names: string[]) => TaskPlace | null }): { items: PersonRequest[]; excluded: Excluded[] } {
  const items: PersonRequest[] = [], excluded: Excluded[] = []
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

  for (const r of Object.values(rec.reviews ?? {})) {
    if (!isAwaitingPerson(r)) continue
    const id = `review:${o.uid}/${r.id}`
    const node = rec.nodes[r.node]
    const waits = !!node && node.state === 'waiting' && !!node.wait && 'review' in node.wait.on && node.wait.on.review === r.id
    if (!waits || ended) { excluded.push({ id, reason: `legacy: the round says ${r.state}, but ${ended ? `the run has ${situation(rec)}` : `its node ${r.node} is ${node?.state ?? 'missing'}`} — nothing waits on it` }); continue }
    const who = personOf(r.reviewer, o.person)
    if (!who.is) { excluded.push({ id, reason: `reviewer "${r.reviewer}" is an agent (an agent-owned round), not the person` }); continue }
    items.push({
      id, kind: 'review', source: 'wfe-review', text: firstLine(r.summary), addressee: o.person!, ...(who.given ? { addresseeGiven: who.given } : {}),
      from: r.prepared.by, since: r.prepared.at, project: rec.project, run: place, task, state: r.state,
      work: { node: r.node, name: nameOf(r.node), waits: `${r.node} waits on review ${r.id}`, ...(rec.nodes[r.node]?.disposition ? { disposition: rec.nodes[r.node]!.disposition } : {}), ...(cyc ? { cycle: cyc } : {}) },
      action: { kind: 'review-page', url: base ? `${base}#/ws/${enc(o.workspace)}/review/${enc(ref.workflow)}/${enc(ref.run)}/${enc(r.id)}` : null, api: `${runApi}/reviews/${enc(r.id)}` },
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
        kind: 'answer', url: runUrl, api: `${runApi}/ops`, question: q.id,
        ...(q.handBack ? { choices: [{ value: 'there', label: `${q.handBack.project}/${q.handBack.workflow} で改めて依頼する (there)` }, { value: 'here', label: 'このまま続ける (here)' }] } : {}),
        ...(room ? { room } : rooms[0] ? { room: rooms[0] } : {}),
      },
    })
  }
  return { items, excluded }
}

interface SignallerTask { id: string; state: string; person?: string; url?: string; next?: { kind?: string; cycle?: number; who?: string; text?: string; opened?: { seq: number; at: string; kind: string } } | null; open_run?: string | null; open_cycle?: number | null; work?: { child?: string | null }[] }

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
      action: { kind: 'task-page', url, actions: t.state === 'paused' ? ['resume', 'start', 'end'] : ['start', 'end'] },
    })
  }
  return { items, excluded }
}

export class PersonRequests {
  private readonly ctx: PersonRequestsContext
  private runCache = new Map<string, RunRows>()
  private current: { view: RequestsView; at: number } | null = null
  private inflight: Promise<RequestsView> | null = null
  private status: RequestsView['sources'] = { runs: blank(), conversations: blank(), signaller: blank() }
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
    const items = [...this.kept.runs, ...convRows.filter(r => !backed.has(r.id.replace(/^message:/, ''))), ...this.kept.signaller]
    items.sort((a, b) => (a.since ?? '').localeCompare(b.since ?? ''))
    const excluded = [...[...this.runCache.values()].flatMap(c => c.excluded), ...rowsOfTasks(this.kept.tasks, person, this.kept.signallerUrl ?? 'http://signaller/').excluded]
    const view: RequestsView = { person, at: new Date().toISOString(), complete: Object.values(this.status).every(s => s.state === 'ok'), items, sources: structuredClone(this.status), excluded }
    for (const s of Object.values(view.sources)) s.ageSeconds = s.at ? seconds(Date.parse(s.at)) : null
    this.current = { view, at: Date.now() }
    return view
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
        const wants = (r.inputs?.questions ?? []).some(q => q.state === 'open') || (r.execution?.waiting ?? []).some(w => !!w.on && typeof w.on === 'object' && 'review' in (w.on as object))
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
        project: null, run: null, task: null, state: 'open', work: { node: null, name: null, waits: `the room ${r.title ?? r.conversation} awaits a reply${r.run ? ` (${r.run} ${r.question})` : ''}` },
        action: { kind: 'answer', url: null, room: { conversation: r.conversation, message: r.message, open: true } },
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

// One per server process.
let shared: PersonRequests | null = null
export function personRequests(ctx: PersonRequestsContext): PersonRequests { return shared ??= new PersonRequests(ctx) }
