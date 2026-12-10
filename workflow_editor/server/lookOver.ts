// expo p2 (docs/reviews.md *Looked over together*): the person looked over
// several finished runs together, on an occasion. One call names many runs;
// each is written under its own lock (`runOp`), the same receipt records
// nothing twice, and one run that cannot be recorded does not fail the others.
// And the listing an agent reads instead of every run: finished since a date,
// with the level each run has.
import type { Registration } from './registry.ts'
import { RequestError, type Workspace } from './workspace.ts'
import { readRun, runOp, summaryOf, runRefs } from './runs.ts'
import { asThePerson, thePerson } from './person.ts'
import { runLevel, type Because, type RunLevel, type RunRecord } from '../shared/run.ts'

export interface LookOverInput {
  runs: string[] // "<project>/<workflow>/<run>"
  occasion: { label: string; ref?: string }
  via?: string // the page or service that records it (e.g. curator/expo)
  receipt?: string
  by?: string // a person's name as given (recorded as the installation's person)
  attempt?: string // set when an executing agent records it: then `because` relays the person's words
  because?: { kind: 'answer'; question: string; answer?: number } | { kind: 'instruction'; instruction: string }
}
export type LookOverStatus = 'recorded' | 'already' | 'skipped'
export interface LookOverResult { run: string; status: LookOverStatus; reason?: string; level?: RunLevel }

export interface LookOverCtx {
  workspaces: () => Promise<Registration[]>
  open: (id: string) => Promise<Workspace>
  attemptRun?: (attempt: string) => string | null // "<workspace>/<workflow>/<run>"
  via: string // http, cli
}

const RUN_TEXT = /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*)\/(run-[a-z0-9][a-z0-9_.-]{0,59})(?:#[0-9a-f]+)?$/

async function workspaceOf(ctx: LookOverCtx, project: string): Promise<Workspace> {
  const all = await ctx.workspaces()
  const reg = all.find(w => w.id === project) ?? all.find(w => w.project === project)
  if (!reg) throw new RequestError(404, `no registered workspace for project ${project}`, { code: 'unknown' })
  return ctx.open(reg.id)
}

// Who records it: the installation's person, or the person whose words an
// executing agent relays (checked against the agent's own run).
async function speaker(ctx: LookOverCtx, i: LookOverInput): Promise<{ by: string; relayed?: { by: string; run: string; because: Because } }> {
  if (!i.attempt) {
    if (i.because) throw new RequestError(400, '--because names the person\'s words an executing agent relays; outside an attempt the person records it themselves')
    const who = asThePerson(i.by ?? thePerson())
    if (!who.name) throw new RequestError(400, 'no person is configured on this installation (conversations.json person): a look-over is the person\'s')
    return { by: who.name }
  }
  if (!i.because) throw new RequestError(403, 'a look-over is the person\'s, never an agent\'s own judgment: from an attempt it relays the person\'s own words (--because instruction:<i> or answer:<q> of your run)', { code: 'look-over-agent' })
  const own = ctx.attemptRun?.(i.attempt)
  if (!own) throw new RequestError(409, `attempt ${i.attempt} is not an executing attempt this installation knows`, { code: 'attempt-unknown' })
  const [wsId, workflow, run] = own.split('/')
  const ws = await ctx.open(wsId)
  const rec = (await readRun(ws, { workflow, run })).record
  if (!rec) throw new RequestError(409, `the relaying run ${own} cannot be read`)
  let because: Because
  if (i.because.kind === 'answer') {
    const q = rec.questions[i.because.question]
    if (!q?.answers.length) throw new RequestError(422, `question ${i.because.question} of ${own} has no answer to relay`, { code: 'because' })
    const n = i.because.answer ?? q.answers.length - 1
    if (!q.answers[n]) throw new RequestError(422, `question ${q.id} of ${own} has no answer ${n}`, { code: 'because' })
    because = { kind: 'answer', question: q.id, answer: n, from: q.answers[n].from }
  } else {
    const ins = rec.instructions?.[i.because.instruction]
    if (!ins) throw new RequestError(422, `instruction ${i.because.instruction} does not exist in ${own}`, { code: 'because' })
    because = { kind: 'instruction', instruction: ins.id, from: ins.from }
  }
  if (because.from === rec.executor.name) throw new RequestError(422, `the words named are ${rec.executor.name}'s own; because names a person's answer or instruction`, { code: 'because' })
  const person = asThePerson(because.from, [rec.executor.name])
  return { by: person.name ?? because.from, relayed: { by: rec.executor.name, run: own, because } }
}

export async function lookOver(ctx: LookOverCtx, i: LookOverInput): Promise<{ ok: boolean; by: string; occasion: { label: string; ref?: string }; results: LookOverResult[] }> {
  if (!Array.isArray(i.runs) || !i.runs.length || i.runs.some(r => typeof r !== 'string')) throw new RequestError(400, 'runs lists "<project>/<workflow>/<run>"')
  if (i.runs.length > 500) throw new RequestError(400, 'at most 500 runs per call')
  const label = typeof i.occasion?.label === 'string' ? i.occasion.label.trim() : ''
  if (!label) throw new RequestError(400, 'occasion.label is required: on what occasion the person looked them over (free text)')
  const occasion = { label, ...(typeof i.occasion.ref === 'string' && i.occasion.ref.trim() ? { ref: i.occasion.ref.trim() } : {}) }
  if (i.receipt !== undefined && (typeof i.receipt !== 'string' || !/^[A-Za-z0-9:._/#-]{1,180}$/.test(i.receipt))) throw new RequestError(400, 'a receipt is 1–180 characters of A-Z a-z 0-9 : . _ / # -')
  const who = await speaker(ctx, i)
  const results: LookOverResult[] = []
  for (const text of [...new Set(i.runs.map(r => r.trim()))]) {
    const m = RUN_TEXT.exec(text)
    if (!m) { results.push({ run: text, status: 'skipped', reason: 'unknown: not "<project>/<workflow>/<run>"' }); continue }
    const ref = { workflow: m[2], run: m[3] }
    const run = `${m[1]}/${m[2]}/${m[3]}`
    try {
      const ws = await workspaceOf(ctx, m[1])
      const op = { op: 'run.look-over', occasion, ...(i.via ? { service: i.via } : {}), ...(who.relayed ? { relayed: who.relayed } : {}), ...(i.receipt ? { receipt: i.receipt } : {}) }
      const r = await runOp(ws, ref, op as never, { by: who.by, via: ctx.via })
      results.push({ run, status: r.duplicate ? 'already' : 'recorded', level: runLevel(r.record).level })
    } catch (e) {
      if (!(e instanceof RequestError)) throw e
      const code = (e.detail as { code?: string } | undefined)?.code
      const reason = code === 'run-not-completed' || code === 'run-cancelled' ? e.message
        : e.status === 404 || code === 'unknown' ? `unknown: ${e.message}` : e.message
      results.push({ run, status: 'skipped', reason })
    }
  }
  return { ok: true, by: who.by, occasion, results }
}

// The listing: finished (completed) runs since a date across the registered
// projects, with their level. Coordination's own runs are left out unless asked.
export interface FinishedRun { project: string; workspace: string; workflow: string; run: string; ref: string; title?: string; ended: string; level: RunLevel; levelOf?: Omit<ReturnType<typeof runLevel>, 'level'> }
export const PLUMBING = ['coordinate']

export async function finishedRuns(ctx: Pick<LookOverCtx, 'workspaces' | 'open'>, o: { since: string; level?: RunLevel; project?: string; plumbing?: boolean }): Promise<{ since: string; runs: FinishedRun[]; unreadable: { workspace: string; problem: string }[] }> {
  if (Number.isNaN(Date.parse(o.since))) throw new RequestError(400, 'since is a date (YYYY-MM-DD or a timestamp)')
  const since = new Date(o.since).toISOString()
  const all = (await ctx.workspaces()).filter(w => !o.project || w.project === o.project || w.id === o.project)
  if (o.project && !all.length) throw new RequestError(404, `no registered workspace for project ${o.project}`)
  const runs: FinishedRun[] = [], unreadable: { workspace: string; problem: string }[] = []
  for (const reg of all) {
    let ws: Workspace
    try { ws = await ctx.open(reg.id) } catch (e) { unreadable.push({ workspace: reg.id, problem: (e as Error).message }); continue }
    let refs
    try { refs = await runRefs(ws) } catch (e) { unreadable.push({ workspace: reg.id, problem: (e as Error).message }); continue }
    for (const ref of refs) {
      if (!o.plumbing && PLUMBING.includes(ref.workflow)) continue
      let rec: RunRecord | null = null, reading
      try { reading = await readRun(ws, ref, true); rec = reading.record ?? null } catch { continue }
      if (!rec || rec.execution.state !== 'completed' || !rec.ended || rec.ended < since) continue
      const { level, ...of } = runLevel(rec)
      if (o.level && level !== o.level) continue
      const s = summaryOf(ref, reading!)
      runs.push({ project: rec.project ?? reg.project ?? reg.id, workspace: reg.id, workflow: ref.workflow, run: ref.run, ref: `${rec.project ?? reg.project ?? reg.id}/${ref.workflow}/${ref.run}`, ...(s.title ? { title: s.title } : {}), ended: rec.ended, level, ...(Object.keys(of).length ? { levelOf: of } : {}) })
    }
  }
  runs.sort((a, b) => a.ended.localeCompare(b.ended))
  return { since, runs, unreadable }
}
