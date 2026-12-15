// Adherence (doer p3, docs/execution-methods.md *Adherence*): what each attempt of one run did against
// what it was told, read from the run's record, the exec store's refusals and the attempts' logs. Only as
// much as reading one run needs: per attempt and summed; nothing over runs or methods. Nothing of a log
// is quoted: tool calls are counted.
import { readFile } from 'node:fs/promises'
import { replay, type RunRecord, type RunGraph, type AttemptChanges } from '../shared/run.ts'
import { readClaude } from './usage.ts'

export interface AttemptAdherence {
  attempt: string; node: string | null; nodeType: string | null; reason: string | null
  began: string; ended: string | null; seconds: number | null; outcome: string | null
  refused: Record<string, number>
  untouched: boolean; leftRunning: boolean
  outside: number | null // changes outside the run folder, counted only when its node has no such work
  after: number | null // tool calls after its node's (or its report's) last completion; null: not read
  burst: string[] // nodes completed under 2 s after their start
  unasked: string[] // talks completed with no question of their own
  turns: number | null
  tokens: { input: number; cacheRead: number; cacheWrite: number; output: number } | null
  session: { mode: string; id: string | null; reconstruct?: string } | null
}
export interface RunAdherence {
  run: string; method: string; session: string | null
  attempts: AttemptAdherence[]
  total: { attempts: number; refused: Record<string, number>; untouched: number; leftRunning: number; outside: number; after: number; burst: number; unasked: number; turns: number; tokens: { input: number; cacheRead: number; cacheWrite: number; output: number }; secondsInside: number; secondsAll: number | null; uncounted: number }
}

const BURST_MS = 2000
const NO_WORK = new Set(['talk', 'delegate', 'delegation'])
const secs = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 1000)

// The node types that have no work outside the run folder: documentation steps, talks, delegations, none.
const noOwnWork = (node: string | null, type: string | null) => !node || node.startsWith('_') || NO_WORK.has(type ?? '')

// Tool calls after the last `agdev core run complete <run> <node>` of the node or its report; null without a log.
export function toolCallsAfter(text: string, run: string, nodes: string[]): number | null {
  const uses: string[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue
    let ev: { type?: string; message?: { content?: unknown } }
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.type !== 'assistant' || !Array.isArray(ev.message?.content)) continue
    for (const c of ev.message!.content as { type?: string; input?: { command?: unknown } }[]) if (c?.type === 'tool_use') uses.push(typeof c.input?.command === 'string' ? c.input.command : '')
  }
  if (!uses.length) return null
  const done = new RegExp(`run\\s+complete\\s+\\S*${run.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\S*\\s+(${nodes.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(\\s|$)`)
  let last = -1
  uses.forEach((cmd, i) => { if (done.test(cmd)) last = i })
  return last < 0 ? null : uses.length - 1 - last
}

export async function adherenceOf(r: RunRecord, graph0: RunGraph | null, rows: { id: string; log: string | null; began: string; ended: string | null }[], refusals: { attempt: string; code: string }[]): Promise<RunAdherence> {
  const graph = r.definition ? (await import('../shared/run.ts')).graphOfState(r as never) : null
  const typeOf = (id: string | null) => (id ? graph?.nodes[id]?.type ?? null : null)
  const run = r.run
  const hist = r.history as unknown as { op: string; seq: number; at: string; attempt?: string; node?: string | null; reason?: string; outcome?: string; changes?: AttemptChanges; settings?: { session?: { mode: string; id: string | null; reconstruct?: string } } }[]
  const out: AttemptAdherence[] = []
  for (const b of hist.filter(h => h.op === 'attempt.begin' && h.attempt)) {
    const id = b.attempt!
    const end = hist.find(h => h.op === 'attempt.end' && h.attempt === id)
    const mine = hist.filter(h => h.attempt === id)
    const node = b.node === undefined ? null : b.node
    const type = typeOf(node)
    // The end's cause is the hold it left (not in the entry): the record replayed up to that end.
    let cause: string | undefined
    if (end && end.outcome !== 'exited' && graph0) { try { cause = (replay(r.history.slice(0, r.history.findIndex(h => h.seq === end.seq) + 1), graph0).state.control.hold as { cause?: { code: string } } | null)?.cause?.code } catch { cause = undefined } }
    const refused: Record<string, number> = {}
    for (const x of refusals) if (x.attempt === id) refused[x.code] = (refused[x.code] ?? 0) + 1
    // burst and unasked from the attempt's own node records
    const burst: string[] = [], unasked: string[] = []
    for (const c of mine.filter(h => h.op === 'node.complete' && h.node)) {
      const start = [...hist].reverse().find(h => h.op === 'node.start' && h.node === c.node && h.seq < c.seq)
      if (start && Date.parse(c.at) - Date.parse(start.at) < BURST_MS && !String(c.node).startsWith('_report.')) burst.push(c.node!)
      if (typeOf(c.node!) === 'talk' && !hist.some(h => h.op === 'question.ask' && h.node === c.node && h.seq < c.seq)) unasked.push(c.node!)
    }
    const row = rows.find(x => x.id === id)
    let text: string | null = null
    if (row?.log) text = await readFile(row.log, 'utf8').catch(() => null)
    const reading = text ? readClaude(text.slice(-256 * 1024)) : null
    let turns: number | null = null
    if (text) { const res = [...text.trim().split('\n')].reverse().find(l => l.includes('"type":"result"')); try { turns = res ? (JSON.parse(res).num_turns ?? null) : null } catch { turns = null } }
    const t = reading?.tokens
    out.push({
      attempt: id, node, nodeType: type, reason: b.reason ?? null, began: b.at, ended: end?.at ?? null, seconds: end ? secs(b.at, end.at) : null, outcome: end?.outcome ?? null,
      refused, untouched: cause === 'node-untouched', leftRunning: cause === 'left-running',
      outside: end?.changes && b.node !== undefined && noOwnWork(node, type) ? end.changes.outside : null,
      after: text && node ? toolCallsAfter(text, run, [node, `_report.${node}`]) : null,
      burst, unasked, turns,
      tokens: t ? { input: t.input, cacheRead: t.cached_input, cacheWrite: t.cache_write, output: t.output } : null,
      session: b.settings?.session ? { mode: b.settings.session.mode, id: b.settings.session.id, ...(b.settings.session.reconstruct ? { reconstruct: b.settings.session.reconstruct } : {}) } : null,
    })
  }
  const sum = (f: (a: AttemptAdherence) => number) => out.reduce((n, a) => n + f(a), 0)
  const refusedAll: Record<string, number> = {}
  for (const a of out) for (const [k, v] of Object.entries(a.refused)) refusedAll[k] = (refusedAll[k] ?? 0) + v
  const first = out[0]?.began, lastEnd = out.map(a => a.ended).filter((x): x is string => !!x).sort().at(-1)
  const m = r.definition.method
  return {
    run: `${r.workflow}/${r.run}`, method: m?.id ?? 'builtin', session: m?.scope === 'node' ? (m.session ?? 'fresh') : null,
    attempts: out,
    total: {
      attempts: out.length, refused: refusedAll, untouched: out.filter(a => a.untouched).length, leftRunning: out.filter(a => a.leftRunning).length,
      outside: sum(a => a.outside ?? 0), after: sum(a => a.after ?? 0), burst: sum(a => a.burst.length), unasked: sum(a => a.unasked.length),
      turns: sum(a => a.turns ?? 0),
      tokens: { input: sum(a => a.tokens?.input ?? 0), cacheRead: sum(a => a.tokens?.cacheRead ?? 0), cacheWrite: sum(a => a.tokens?.cacheWrite ?? 0), output: sum(a => a.tokens?.output ?? 0) },
      secondsInside: sum(a => a.seconds ?? 0), secondsAll: first && lastEnd ? secs(first, lastEnd) : null,
      uncounted: out.filter(a => a.tokens === null).length,
    },
  }
}

// One line over *Attempts over nodes* and `agdev core run adherence`.
export function adherenceLine(a: RunAdherence): string {
  const t = a.total
  const refused = Object.entries(t.refused).map(([k, v]) => `${k} ${v}`).join(', ')
  return `${t.attempts} attempt${t.attempts === 1 ? '' : 's'} (${a.method}${a.session ? `, session ${a.session}` : ''}): refused ${refused || '0'}; untouched ${t.untouched}; left running ${t.leftRunning}; outside ${t.outside}; after ${t.after}; burst ${t.burst}; unasked ${t.unasked} — ${t.turns} turns, tokens in ${t.tokens.input} / cache read ${t.tokens.cacheRead} / cache written ${t.tokens.cacheWrite} / out ${t.tokens.output}${t.uncounted ? ` (${t.uncounted} attempt${t.uncounted === 1 ? '' : 's'} uncounted)` : ''}; ${t.secondsInside} s inside attempts, ${t.secondsAll ?? '?'} s in all`
}
