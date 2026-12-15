// Deleting a run's folder (fixes/longtask_board p3, docs/storage.md *Lifetime*).
// A run is disposable: once it is finished and its record has not changed for
// its workflow's keep (24 h unless `execution.keep` says otherwise), its whole
// folder goes — tree, record copy, envelope — with its copies on workers and its
// run branches. Nothing is archived and nothing restores it; a redo is a new run.
// What must last is the run's own duty (committed and integrated, or put in the
// shared area) before it ends.
//
// What stays of a deleted run, per workflow, beside the run folders:
//   .agdev/runs/<wf>/.deleted.jsonl   one tombstone a run: when, by whom, why, its last state
//   .agdev/runs/<wf>/.last            the highest run number given (allocation never reuses one)
// A deleted run is read by name from its record in the project's checkout, else
// from the default branch as last fetched, read-only (runspace.ts `runSpace`).
import { spawn } from 'node:child_process'
import { appendFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { OPEN_REVIEW_STATES } from '../shared/humanReview.ts'
import { KEEP_DEFAULT_MS, keepMs } from '../shared/model.ts'
import { RUN_ID, runFolder, runKey, type RunRecord, type RunRef } from '../shared/run.ts'
import { git } from './git.ts'
import { recordModeOfRun, summarizeRun, type RunRecordSummary } from '../shared/runSummary.ts'
import { withLock } from './lock.ts'
import { readRun, RUN_FILE } from './runs.ts'
import { copiesRootOf, copyDir, readCopy, type RunCopy } from './runspace.ts'
import type { ExecStore } from './exec.ts'
import type { Workspace } from './workspace.ts'

export const STALE_MS = 14 * 86_400_000 // an unfinished run only recovery could move; a copy without a record
export const SHELL_MS = 3_600_000 // a copy still `creating` with no job
const DELETING = '.deleting' // not an id: no listing reads it
const TOMBSTONES = '.deleted.jsonl'
const LAST = '.last'

// elsewhere (shared_remote p1): not deleted here; made by another installation sharing the repository, read from
// its committed summary.json (runspace.ts deletedSpace).
export type DiscardKind = 'finished' | 'stale' | 'shell' | 'elsewhere'
// summary (controllable_run p1): what the run was and how it ended, for a run whose declaration
// commits less than its whole folder (record: documents | none); absent for `all`.
export interface Tombstone { run: string; at: string; by: string; why: DiscardKind; state: string | null; cancelled: boolean; branch: string | null; workers?: string[]; branches?: string[]; summary?: RunRecordSummary }

// ---- tombstones and the high-water mark ----------------------------------------------

const tombstoneFile = (ws: Workspace, workflow: string) => join(copiesRootOf(ws.shared), workflow, TOMBSTONES)
const cache = new Map<string, { sig: string; runs: Map<string, Tombstone> }>()

export async function tombstones(ws: Workspace, workflow: string): Promise<Map<string, Tombstone>> {
  const file = tombstoneFile(ws, workflow)
  const s = await stat(file).catch(() => null)
  if (!s) return new Map()
  const sig = `${s.size}:${s.mtimeMs}`
  const hit = cache.get(file)
  if (hit?.sig === sig) return hit.runs
  const runs = new Map<string, Tombstone>()
  for (const line of (await readFile(file, 'utf8').catch(() => '')).split('\n')) {
    if (!line.trim()) continue
    try { const t = JSON.parse(line) as Tombstone; if (RUN_ID.test(t.run)) runs.set(t.run, t) } catch { /* a torn line */ }
  }
  cache.set(file, { sig, runs })
  return runs
}
export async function tombstoneOf(ws: Workspace, ref: RunRef): Promise<Tombstone | null> {
  return (await tombstones(ws, ref.workflow)).get(ref.run) ?? null
}
async function bury(ws: Workspace, workflow: string, t: Tombstone) {
  await mkdir(join(copiesRootOf(ws.shared), workflow), { recursive: true })
  await appendFile(tombstoneFile(ws, workflow), `${JSON.stringify(t)}\n`)
}

export const lastFile = (ws: Workspace, workflow: string) => join(copiesRootOf(ws.shared), workflow, LAST)
export async function readLast(ws: Workspace, workflow: string): Promise<string | null> {
  const t = (await readFile(lastFile(ws, workflow), 'utf8').catch(() => '')).trim()
  return RUN_ID.test(t) ? t : null
}

// ---- judging ---------------------------------------------------------------------------

// Why a finished run cannot be deleted now (empty: it can).
export function finishedReasons(r: RunRecord): string[] {
  const out: string[] = []
  // A conductor is finished when its room closed and it was finalized (completed, standing closed).
  if (r.standing && !r.cancelled && !(r.execution.state === 'completed' && r.standing.state === 'closed')) out.push(`a standing conductor run (${r.execution.state}, standing ${r.standing.state}) is not finished`)
  else if (!r.cancelled && r.execution.state !== 'completed') out.push(`the run is ${r.execution.state}, not completed or cancelled`)
  if (r.control.attempt) out.push(`attempt ${r.control.attempt.id} is open`)
  for (const p of Object.values(r.presentations ?? {})) if (p.state === 'available' || p.state === 'stop-failed') out.push(`presentation ${p.id} is ${p.state}; stop it first (agdev core present stop)`)
  for (const [id, v] of Object.entries(r.reviews ?? {})) if ((OPEN_REVIEW_STATES as readonly string[]).includes((v as { state: string }).state)) out.push(`review ${id} is ${(v as { state: string }).state}: it waits for a person`)
  return out
}

export interface Judgement {
  ref: string; workspace: string
  kind: DiscardKind | null // what it would be deleted as; null: it is not deletable at all (yet)
  due: string | null // when it is (or was) due
  keep: string // the keep that applies: '24h' or the workflow's
  reasons: string[] // why it cannot be deleted now (empty and due: it can)
  copy: string // the copy's state
}

const fmtKeep = (ms: number) => (ms % 86_400_000 === 0 ? `${ms / 86_400_000}d` : `${ms / 3_600_000}h`)

// The keep of each workflow of a workspace, from its current definition.
export async function keepsOf(ws: Workspace): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  for (const f of await ws.shared.workflowIds().catch(() => [])) {
    if (f.shared) continue
    const w = (await ws.shared.readWorkflowFile(f.file).catch(() => null))?.workflow
    const ms = keepMs(w?.execution.keep)
    if (ms !== null) out.set(f.id, ms)
  }
  return out
}

const mtime = async (p: string) => (await stat(p).catch(() => null))?.mtimeMs ?? null

// controllable_run p4: a delegated child that commits no run.json (record documents | none) is
// relayed from its live record only; its envelope stays until its parent has taken in its end.
async function unrelayed(x: ExecStore, r: RunRecord): Promise<string[]> {
  if (recordModeOfRun(r) === 'all' || !x.ctx?.area) return []
  const file = join(x.ctx.area, '.local', 'delegate', 'delegate.sqlite')
  if (!await stat(file).then(() => true, () => false)) return []
  const { uidOf } = await import('./delegate.ts')
  const { DatabaseSync } = await import('node:sqlite')
  let db: InstanceType<typeof DatabaseSync> | null = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    const rows = db.prepare('SELECT uid, relayed FROM delegations WHERE child_uid = ? AND state = \'open\'').all(uidOf(r)) as { uid: string; relayed: number }[]
    return rows.filter(w => w.relayed < r.seq).map(w => `its end is not yet relayed to its parent (delegation ${w.uid}, relayed seq ${w.relayed} of ${r.seq})`)
  } catch { return [] } finally { db?.close() }
}

export async function judge(x: ExecStore, ws: Workspace, ref: RunRef, o: { keeps?: Map<string, number>; now?: number; c?: RunCopy | null } = {}): Promise<Judgement> {
  ws = ws.shared
  const now = o.now ?? Date.now()
  const keep = (o.keeps ?? await keepsOf(ws)).get(ref.workflow) ?? KEEP_DEFAULT_MS
  const base = { ref: runKey(ref), workspace: ws.reg.id, keep: fmtKeep(keep) }
  const c = o.c !== undefined ? o.c : await readCopy(ws, ref).catch(() => null)
  if (!c) return { ...base, kind: null, due: null, reasons: ['it has no run folder here'], copy: 'none' }
  const copy = c.manifest?.state ?? 'damaged'
  const blockers = x.storageBlockers(ws.reg.id, ref)
  // A copy whose creation never finished.
  if (copy === 'creating') {
    const since = await mtime(join(c.dir, 'copy.json')) ?? now
    return { ...base, kind: 'shell', due: new Date(since + SHELL_MS).toISOString(), reasons: blockers, copy }
  }
  const reading = await readRun(ws, ref).catch(e => ({ record: null, problem: { message: (e as Error).message, code: 'error' }, dir: '' }))
  const r = reading.record
  if (!r) {
    // A copy with no readable record: a creation that never wrote one.
    const missing = reading.problem?.code === 'missing' || /does not exist/.test(reading.problem?.message ?? '')
    const since = await mtime(join(c.dir, 'copy.json')) ?? now
    return { ...base, kind: missing ? 'shell' : null, due: missing ? new Date(since + STALE_MS).toISOString() : null, reasons: missing ? blockers : [`its record cannot be read: ${reading.problem?.message ?? 'unknown'}`], copy }
  }
  const age = await mtime(join(reading.dir, RUN_FILE)) ?? now
  const finished = r.cancelled || (r.execution.state === 'completed' && (!r.standing || r.standing.state === 'closed'))
  if (finished) return { ...base, kind: 'finished', due: new Date(age + keep).toISOString(), reasons: [...finishedReasons(r), ...blockers, ...await unrelayed(x, r)], copy }
  // Unfinished: only a run that recovery alone could move, unchanged for STALE_MS.
  if (r.control.hold?.kind === 'interrupted' && !r.control.attempt && !r.standing) return { ...base, kind: 'stale', due: new Date(age + STALE_MS).toISOString(), reasons: blockers, copy }
  return { ...base, kind: null, due: null, reasons: [r.control.hold ? `the run is held (${r.control.hold.kind}) and waits for a person` : `the run is ${r.execution.state}`], copy }
}

export const isDue = (j: Judgement, now = Date.now()) => j.kind !== null && j.due !== null && Date.parse(j.due) <= now

// Processes whose working directory is inside the folder (one bounded read).
async function processesIn(dir: string): Promise<string[]> {
  const r = await new Promise<{ code: number; out: string }>(resolve => {
    const p = spawn('lsof', ['-w', '-d', 'cwd', '-Fpn'], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    const t = setTimeout(() => p.kill('SIGKILL'), 30_000)
    p.stdout.on('data', d => { out += d })
    p.on('error', () => { clearTimeout(t); resolve({ code: 127, out: '' }) })
    p.on('close', code => { clearTimeout(t); resolve({ code: code ?? 1, out }) })
  })
  if (r.code === 127) return []
  const found: string[] = []
  let pid = ''
  for (const l of r.out.split('\n')) {
    if (l[0] === 'p') pid = l.slice(1)
    else if (l[0] === 'n' && (l.slice(1) === dir || l.slice(1).startsWith(`${dir}/`))) found.push(`process ${pid} works in the run's folder`)
  }
  return found
}

// ---- deleting --------------------------------------------------------------------------

export interface DiscardResult { ref: string; workspace: string; outcome: 'deleted' | 'dry-run' | 'refused' | 'not-due' | 'absent' | 'failed'; kind: DiscardKind | null; due: string | null; reasons: string[]; branches?: { url: string; branch: string; result: string }[]; workers?: string[] }

// `now`: delete a finished run whatever its keep (agdev core run discard).
export async function discardRun(x: ExecStore, ws: Workspace, ref: RunRef, o: { by: string; dryRun?: boolean; now?: boolean; keeps?: Map<string, number> }): Promise<DiscardResult> {
  ws = ws.shared
  const key = runKey(ref)
  const dir = copyDir(ws, ref)
  const j = await judge(x, ws, ref, { keeps: o.keeps })
  const base = { ref: key, workspace: ws.reg.id, kind: j.kind, due: j.due }
  if (j.copy === 'none') return { ...base, outcome: 'absent', reasons: j.reasons }
  if (!j.kind || j.reasons.length) return { ...base, outcome: 'refused', reasons: j.kind ? j.reasons : j.reasons.length ? j.reasons : ['it is not deletable'] }
  if (!isDue(j) && !(o.now && j.kind === 'finished')) return { ...base, outcome: 'not-due', reasons: [`due ${j.due} (keep ${j.keep})`] }
  if (o.dryRun) return { ...base, outcome: 'dry-run', reasons: [] }
  const reading = await readRun(ws, ref).catch(() => null)
  const record = reading?.record ?? null
  const recordLock = reading?.dir ? join(reading.dir, RUN_FILE) : join(dir, 'record', runFolder(ref), RUN_FILE)
  try {
    type Done = { refused: string[] } | { aside: string; repos: { url: string; branch: string; root: boolean }[]; workers: string[] }
    const done: Done = await withLock(join(dir, 'lifecycle'), () => withLock(recordLock, async (): Promise<Done> => {
      const again = await judge(x, ws, ref, { keeps: o.keeps })
      if (!again.kind || again.reasons.length) return { refused: again.reasons.length ? again.reasons : ['it is no longer deletable'] }
      const busy = await processesIn(dir)
      if (busy.length) return { refused: busy }
      const c = await readCopy(ws, ref)
      const m = c?.manifest ?? null
      const workers = record ? x.remoteHostsOf(ws.reg.id, ref, record) : []
      const summary = record && recordModeOfRun(record) !== 'all' ? summarizeRun(record) : null
      await bury(ws, ref.workflow, { run: ref.run, at: new Date().toISOString(), by: o.by, why: again.kind, state: record?.execution.state ?? null, cancelled: !!record?.cancelled, branch: m?.branch ?? null, ...(workers.length ? { workers } : {}), ...(summary ? { summary } : {}) })
      // Out of every listing first, then gone.
      const aside = join(copiesRootOf(ws), DELETING, `${ref.workflow}--${ref.run}--${Date.now()}`)
      await mkdir(join(copiesRootOf(ws), DELETING), { recursive: true })
      await rename(dir, aside)
      for (const h of workers) await x.storageTask(h, { workspace: ws.reg.id, workflow: ref.workflow, run: ref.run, action: 'remove' })
      return { aside, repos: (m?.repositories ?? []).filter(r => r.branch && r.url).map(r => ({ url: r.url!, branch: r.branch!, root: r.path === '.' })), workers }
    }, { what: `run ${key}` }), { what: `the lifecycle of run ${key}`, timeoutMs: 2_000 })
    if ('refused' in done) return { ...base, outcome: 'refused', reasons: done.refused }
    await removeQuietly(done.aside)
    const branches = await deleteBranches(x, ws, done.repos)
    return { ...base, outcome: 'deleted', reasons: [], branches, workers: done.workers }
  } catch (e) {
    return { ...base, outcome: 'failed', reasons: [(e as Error).message] }
  }
}

// The run's branches on their remotes, and the workspace's refs of them. A
// failure is reported, not retried: the cleanup sweeps what is left.
async function deleteBranches(x: ExecStore, ws: Workspace, repos: { url: string; branch: string; root: boolean }[]) {
  const env = x.ctx.gitea ? await x.ctx.gitea.gitEnv().catch(() => ({})) : {}
  const out: { url: string; branch: string; result: string }[] = []
  for (const r of repos) {
    const p = await git(ws.shared.root, ['push', '--porcelain', '--', r.url, `:refs/heads/${r.branch}`], { env, timeoutMs: 120_000 })
    const text = `${p.stdout}\n${p.stderr}`
    out.push({ ...r, result: p.code === 0 ? 'deleted' : /remote ref does not exist|unable to delete .*: remote ref/i.test(text) ? 'absent' : `failed: ${(p.stderr.trim() || p.stdout.trim()).split('\n')[0]}` })
    if (r.root) {
      await git(ws.shared.root, ['update-ref', '-d', `refs/heads/${r.branch}`])
      await git(ws.shared.root, ['update-ref', '-d', `refs/remotes/origin/${r.branch}`])
    }
  }
  return out
}

// A large tree removed at full speed stalls every other reader of the disk
// (the observation's refresh went to 47 s while a 5 GB tree went). The removal
// runs at background I/O priority: macOS `taskpolicy -b`, Linux `ionice -c3`.
export async function removeQuietly(path: string): Promise<void> {
  const cmd = process.platform === 'darwin' ? ['taskpolicy', '-b', 'rm', '-rf', '--', path]
    : process.platform === 'linux' ? ['ionice', '-c3', 'nice', '-n', '19', 'rm', '-rf', '--', path] : null
  if (cmd) {
    const code = await new Promise<number>(resolve => {
      const p = spawn(cmd[0], cmd.slice(1), { stdio: 'ignore' })
      p.on('error', () => resolve(127))
      p.on('close', c => resolve(c ?? 1))
    })
    if (code === 0 && !(await stat(path).catch(() => null))) return
  }
  await rm(path, { recursive: true, force: true })
}

// Whatever a crash left aside is finished here.
export async function sweepDeleting(ws: Workspace): Promise<void> {
  const dir = join(copiesRootOf(ws.shared), DELETING)
  if (await stat(dir).catch(() => null)) await removeQuietly(dir)
}
