// Bypass detection for the person's requests (ensure_notification p4, docs/person-requests.md *Audit*).
//
// Work for the person must reach them as a request; a report's prose never does. This pass reads what agents and Omni
// write — run outcomes as they are recorded, and Omni's episode reports in the installation's source checkout (also
// uncommitted ones: the active release cannot see those) — and checks every `Person:` declaration against the index,
// the followed origins and the journals: a declaration without an ID, an unknown ID, a pending receipt that was never
// registered, refused or left queued. It also lists refused journal entries (host and workers) and followed
// installations that cannot be read. Each file is checked again only when its content changed (file identity and
// hash), and an open finding is re-checked on every pass: a later valid registration clears it, never a second
// request. Findings go to maintenance (`GET api/person/requests/audit`, `agdev core person request audit`); the pass
// registers, approves and closes nothing, and never puts anything in the person's list.
//
// Limit: it sees declarations and the hints of prose headings. Work for the person that an agent neither declared nor
// registered, nor any source records, cannot be detected; the faults of the view (a reached reservation without a
// request, a review addressed to an agent) remain the other half.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { join, relative } from 'node:path'
import { atomicWrite } from './files.ts'
import { declarationsOf, proseHint } from '../shared/personDeclarations.ts'
import { parseOriginId } from '../shared/personRequestShare.ts'
import type { PersonRequestIndex } from './personRequestIndex.ts'
import type { PersonRequestImports } from './personRequestImports.ts'
import { journalDir } from './personRequestJournal.ts'

export const AUDIT_EVERY_MS = 10 * 60_000
const RECHECK_MS = 10 * 60_000 // a fresh declaration may be ahead of collection: re-checked before it is a finding

export type FindingKind = 'no-id' | 'unknown-id' | 'unregistered-receipt' | 'refused-receipt' | 'queued-receipt' | 'refused-entry' | 'prose' | 'origin'
export interface Finding { id: string; kind: FindingKind; where: string; line: number | null; detail: string; first: string; last: string; state: 'open' | 'recheck' }
export interface AuditView {
  at: string | null
  coverage: { episodes: string; runs: string; files: number; runs_read: number; workers: string }
  findings: Finding[]
  resolved: { id: string; at: string; how: string }[]
}
interface AuditState { files: Record<string, { hash: string; at: string }>; runs: Record<string, number>; view: AuditView }

const stateFile = (area: string) => join(area, '.local', 'person-requests-audit.json')
const hashOf = (t: string) => createHash('sha256').update(t).digest('hex').slice(0, 16)

function load(area: string): AuditState {
  try { return JSON.parse(readFileSync(stateFile(area), 'utf8')) as AuditState } catch { return { files: {}, runs: {}, view: { at: null, coverage: { episodes: 'not read yet', runs: 'not read yet', files: 0, runs_read: 0, workers: '' }, findings: [], resolved: [] } } }
}
export function auditView(area: string): AuditView { return load(area).view }

// Omni's episode reports: <installation root>/source/devdocs/episodes/<episode>/p<N>/report*.md
function episodeReports(root: string | null): { files: string[]; coverage: string } {
  if (!root) return { files: [], coverage: 'no installation root (instance.json root): episode reports not read' }
  const base = join(root, 'source', 'devdocs', 'episodes')
  if (!existsSync(base)) return { files: [], coverage: `no source checkout at ${join(root, 'source')}: Omni's episode reports are not read on this installation` }
  const files: string[] = []
  for (const ep of readdirSync(base, { withFileTypes: true })) {
    if (!ep.isDirectory()) continue
    for (const ph of readdirSync(join(base, ep.name), { withFileTypes: true })) {
      if (!ph.isDirectory() || !/^p\d+$/.test(ph.name)) continue
      for (const f of readdirSync(join(base, ep.name, ph.name))) if (/^report\d*\.md$/.test(f)) files.push(join(base, ep.name, ph.name, f))
    }
  }
  return { files, coverage: `${files.length} report(s) under ${base}` }
}

export interface AuditInput {
  area: string
  root: string | null                     // the installation root (its source checkout holds Omni's episodes)
  idx: PersonRequestIndex
  imports: PersonRequestImports | null
  origins: Record<string, { state: string; stale: boolean; error: string | null; label: string }>
  // the outcomes recorded on live runs since a sequence: [{uid, seq, where, text}] (the caller reads the records)
  runOutcomes: (seen: Record<string, number>) => Promise<{ uid: string; seq: number; where: string; texts: string[] }[] | null>
  workersWithoutOutbox: string[]          // workers on a release without the p4 outbox
  now?: number
}

export async function auditPass(o: AuditInput): Promise<AuditView> {
  const st = load(o.area)
  const now = o.now ?? Date.now()
  const at = new Date(now).toISOString()
  const prev = new Map(st.view.findings.map(f => [f.id, f]))
  // the first pass is the baseline: historical prose (reconciled by hand in ensure_notification p3–p4) is not re-raised;
  // declarations are checked from the start
  const baseline = st.view.at === null
  const next = new Map<string, Finding>()
  const add = (f: Omit<Finding, 'first' | 'last' | 'state'>, fresh = false) => {
    const p = prev.get(f.id)
    next.set(f.id, { ...f, first: p?.first ?? at, last: at, state: fresh && !p ? 'recheck' : fresh && p?.state === 'recheck' && now - Date.parse(p.first) < RECHECK_MS ? 'recheck' : 'open' })
  }
  // what the index, the followed origins and the journals know
  const known = (id: string): string | null => {
    const og = parseOriginId(id)
    if (og) { const r = o.imports?.rows(og.instance).filter(x => x.id === og.native) ?? []; return r.length ? (r.some(x => x.state === 'open') ? 'open' : r.some(x => x.state === 'suppressed') ? 'suppressed' : 'closed') : null }
    return o.idx.record(id)?.state ?? null
  }
  const jdir = journalDir(o.area)
  const journal = (sub: string) => { try { return readdirSync(join(jdir, sub)).filter(n => n.endsWith('.json')).map(n => ({ n, t: readFileSync(join(jdir, sub, n), 'utf8') })) } catch { return [] } }
  const pendingJ = journal(''), refusedJ = journal('refused')
  const receiptState = (rc: string): { state: 'registered' | 'queued' | 'refused' | 'missing'; detail: string } => {
    const m = o.idx.manualByReceipt(rc)
    if (m) return { state: 'registered', detail: `${m.id} ${m.state}` }
    const inJ = (xs: { n: string; t: string }[]) => xs.find(x => { try { const e = JSON.parse(x.t) as { receipt?: string; entry?: { receipt?: string } }; return e.receipt === rc || e.entry?.receipt === rc } catch { return false } })
    const r = inJ(refusedJ)
    if (r) return { state: 'refused', detail: `refused in the journal (${r.n})` }
    if (inJ(pendingJ)) return { state: 'queued', detail: 'queued in the host journal: registered when WFE applies it' }
    return { state: 'missing', detail: 'no registration with this receipt, and nothing queued on this host (a worker may still hold it)' }
  }
  const check = (where: string, text: string, fresh: boolean) => {
    for (const d of declarationsOf(text)) {
      if (!d.ids.length && !d.pending) add({ id: `${where}#${d.line}:no-id`, kind: 'no-id', where, line: d.line, detail: `declares work for the person without a request ID: "${d.text.trim().slice(0, 160)}"` })
      for (const id of d.ids) if (!known(id)) add({ id: `${where}#${d.line}:${id}`, kind: 'unknown-id', where, line: d.line, detail: `${id} is unknown to the index${parseOriginId(id) ? ' and the followed origins' : ''}` }, fresh)
      if (d.pending) {
        const r = receiptState(d.pending)
        if (r.state === 'refused') add({ id: `${where}#${d.line}:pending:${d.pending}`, kind: 'refused-receipt', where, line: d.line, detail: `pending ${d.pending}: ${r.detail}` })
        else if (r.state === 'missing') add({ id: `${where}#${d.line}:pending:${d.pending}`, kind: 'unregistered-receipt', where, line: d.line, detail: `pending ${d.pending}: ${r.detail}` }, fresh)
        else if (r.state === 'queued') add({ id: `${where}#${d.line}:pending:${d.pending}`, kind: 'queued-receipt', where, line: d.line, detail: `pending ${d.pending}: ${r.detail}` }, true)
      }
    }
    const h = proseHint(text)
    if (h !== null && !baseline && !declarationsOf(text).length) add({ id: `${where}#${h}:prose`, kind: 'prose', where, line: h, detail: 'a heading for the owner without any Person: declaration: check whether real work for the person is described only in prose' })
  }

  // 1. Omni's episode reports (changed files are read; unchanged ones keep their findings, re-checked by ID)
  const eps = episodeReports(o.root)
  for (const f of eps.files) {
    const key = relative(o.root!, f)
    let text: string
    try { text = readFileSync(f, 'utf8') } catch { continue }
    const hash = hashOf(text)
    const fresh = now - statSync(f).mtimeMs < RECHECK_MS
    const same = st.files[key]?.hash === hash
    if (same && ![...prev.values()].some(x => x.where === key)) continue // unchanged and nothing open in it
    check(key, text, fresh)
    st.files[key] = { hash, at }
  }
  // 2. run outcomes recorded since the last pass
  let runsRead = 0, runsCoverage = 'run outcomes not read (no execution here)'
  try {
    const outs = await o.runOutcomes(st.runs)
    if (outs) {
      for (const r of outs) { runsRead++; st.runs[r.uid] = r.seq; for (const t of r.texts) check(r.where, t, true) }
      runsCoverage = `outcomes of live runs, re-read when their record changed (${Object.keys(st.runs).length} known)`
    }
  } catch (e) { runsCoverage = `run outcomes not read: ${(e as Error).message}` }
  // findings of runs and files not read again this pass stay (re-checked by ID below)
  for (const [id, f] of prev) if (!next.has(id) && !eps.files.some(x => relative(o.root ?? '', x) === f.where) && !f.where.startsWith('journal') && f.kind !== 'origin') {
    // re-check without re-reading: an unknown ID or a missing receipt may have been registered meanwhile
    const idm = f.kind === 'unknown-id' ? /:(\S+)$/.exec(id)?.[1] : null
    const rc = f.kind === 'unregistered-receipt' || f.kind === 'refused-receipt' ? /:pending:(.+)$/.exec(id)?.[1] : null
    if (idm && known(idm)) continue
    if (rc && receiptState(rc).state === 'registered') continue
    next.set(id, { ...f, last: at, state: f.state === 'recheck' && now - Date.parse(f.first) >= RECHECK_MS ? 'open' : f.state })
  }
  // 3. refused journal entries (the host's, and workers' deliveries refused here)
  for (const x of refusedJ) add({ id: `journal/refused/${x.n}`, kind: 'refused-entry', where: 'journal', line: null, detail: (() => { try { const e = JSON.parse(x.t) as { receipt?: string; refused?: string; worker?: string; entry?: { receipt?: string; op?: string } }; return e.worker ? `worker ${e.worker}: ${e.entry?.op ?? '?'} ${e.entry?.receipt ?? '?'} refused: ${e.refused ?? '?'}` : `host journal ${e.receipt ?? '?'} refused` } catch { return 'unreadable refused entry' } })() })
  // 4. receiving views that cannot be read
  for (const [inst, og] of Object.entries(o.origins)) if (og.state !== 'ok' || og.stale) add({ id: `origin:${inst}`, kind: 'origin', where: `origin ${inst}`, line: null, detail: `${og.label}: ${og.state}${og.stale ? ', stale' : ''}${og.error ? ` — ${og.error}` : ''}` })
  const resolved = [...prev.values()].filter(f => !next.has(f.id)).map(f => ({ id: f.id, at, how: f.kind === 'unknown-id' || f.kind === 'unregistered-receipt' ? 'registered or declared correctly since' : 'no longer found' }))
  st.view = {
    at, coverage: { episodes: eps.coverage, runs: runsCoverage, files: eps.files.length, runs_read: runsRead, workers: o.workersWithoutOutbox.length ? `workers without the p4 outbox (a failed forward there is lost): ${o.workersWithoutOutbox.join(', ')}` : 'every available worker keeps what it cannot forward' },
    findings: [...next.values()].sort((a, b) => a.where.localeCompare(b.where) || (a.line ?? 0) - (b.line ?? 0)),
    resolved: [...resolved, ...st.view.resolved].slice(0, 50),
  }
  mkdirSync(dirname(stateFile(o.area)), { recursive: true })
  await atomicWrite(stateFile(o.area), `${JSON.stringify(st, null, 1)}\n`)
  return st.view
}
