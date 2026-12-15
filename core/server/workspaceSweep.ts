// The service's periodic workspace synchronization and its cheap path for
// unchanged workspaces (idle_cost_watch p1; docs/storage.md *The service runs
// it by itself*).
//
// Every pass still looks at every registered project workspace, so an
// external push and a checkout moved by hand are found within one pass. What a
// pass spends on a workspace depends on whether anything that decides its
// relation can have changed since the last full comparison found it settled
// (at the published revision everywhere it is checked out):
//
// - the published side: the root repository's default branch and its tip,
//   read with one `git ls-remote --symref` per distinct root and pass. Nothing
//   is fetched into the access cache: an unchanged tip pins the same submodule
//   commits, so nothing else of Gitea is read;
// - the local side: for the root and every submodule path the published
//   revision pins, the checkout's git directory, symbolic HEAD and commit
//   (one `git rev-parse` each, no network). A submodule initialized, removed
//   or moved since, or a root moved behind while the tip stayed, changes it.
//
// When both are as they were, the workspace is skipped. Anything else — the
// first look after a start, a changed input, a refusal or partial update the
// last time, a cheap read that failed — runs the full synchronization
// (workspaceSync.ts). Only a full comparison that found the workspace settled
// is remembered, and only in this process: a restart begins with full
// comparisons. A blocked or partly updated workspace is compared in full on
// every pass, so committing or cleaning it lets the next pass continue.
//
// One synchronization per workspace at a time, across processes (a file
// lock): the timer skips a workspace another synchronization holds (the next
// pass looks again), a targeted one (a followed repository that moved) waits.
import { stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AccessContext } from './access.ts'
import { git } from './git.ts'
import { LockTimeout, withLock } from './lock.ts'
import { loadRegistry, type Registration } from './registry.ts'
import { Workspace } from './workspace.ts'
import { syncWorkspace, type SyncResult } from './workspaceSync.ts'

interface Tip { branch: string; commit: string }
interface Settled { fingerprint: string; submodules: string[] }

const settled = new Map<string, Settled>() // workspace id → its last settled full comparison
export interface SweepPass { at: string; workspaces: number; skipped: number; full: number; busy: number; tipReads: number; tipFailures: number; ms: number }

// The published default branch and tip of a root repository, without fetching.
async function publishedTip(ctx: AccessContext, owner: string, name: string, origin?: string): Promise<Tip | null> {
  if (!ctx.gitea) return null
  const { hostAt } = await import('./access.ts')
  const r = await git(tmpdir(), ['ls-remote', '--symref', '--', hostAt(ctx, origin, owner).cloneUrl(owner, name), 'HEAD'], { env: await ctx.gitea.gitEnv(), timeoutMs: 30_000 })
  if (r.code !== 0) return null
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(r.stdout)?.[1]
  const commit = /^([0-9a-f]{40,64})\tHEAD$/m.exec(r.stdout)?.[1]
  return branch && commit ? { branch, commit } : null
}

// A checkout's identity: its git directory, commit and symbolic HEAD (`HEAD`
// when detached). A submodule never checked out answers with its
// parent's, which differs once it is initialized.
async function checkoutOf(dir: string): Promise<string[]> {
  const r = await git(dir, ['rev-parse', '--absolute-git-dir', 'HEAD', '--symbolic-full-name', 'HEAD']).catch(() => ({ code: 1, stdout: '' }))
  return r.code === 0 ? r.stdout.trim().split('\n') : ['absent']
}

async function fingerprintOf(ws: Workspace, tip: Tip, submodules: string[]): Promise<{ fingerprint: string; root: string[]; subs: string[][] }> {
  const root = await checkoutOf(ws.root)
  const subs: string[][] = []
  for (const p of submodules) subs.push(await checkoutOf(join(ws.root, p)))
  return { fingerprint: JSON.stringify([tip.branch, tip.commit, root, submodules.map((p, i) => [p, ...subs[i]])]), root, subs }
}

// After a full synchronization: remembered only when it found the workspace
// settled and the checkouts read now are the ones it compared.
async function remember(ws: Workspace, r: SyncResult): Promise<void> {
  const id = ws.reg.id
  settled.delete(id)
  const rel = r.relation
  if (!r.ok || rel.next !== 'none' || rel.root.relation !== 'same') return
  const submodules = rel.submodules.map(s => s.path)
  const fp = await fingerprintOf(ws, { branch: r.source.branch, commit: r.source.commit }, submodules)
  const sameHead = (c: string[], head: string | null, branch: string | null) => c.length === 3 && c[1] === head && (branch === null ? c[2] === 'HEAD' : c[2] === `refs/heads/${branch}`)
  if (!sameHead(fp.root, rel.root.head, rel.root.branch)) return
  if (rel.submodules.some((s, i) => s.initialized && !sameHead(fp.subs[i], s.head, s.branch))) return
  settled.set(id, { fingerprint: fp.fingerprint, submodules })
}

const lockOf = (ctx: AccessContext, id: string) => join(ctx.area, '.local', 'summon', `workspace-sync-${id.replace(/[^A-Za-z0-9_-]/g, '_')}`)

// One full synchronization of a workspace under its lock; null when `wait` is
// false and another synchronization holds it.
export async function syncWorkspaceOnce(ctx: AccessContext, ws: Workspace, o: { wait: boolean }): Promise<SyncResult | null> {
  try {
    return await withLock(lockOf(ctx, ws.reg.id), async () => {
      settled.delete(ws.reg.id)
      const r = await syncWorkspace(ctx, ws)
      await remember(ws, r).catch(() => settled.delete(ws.reg.id))
      return r
    }, { what: `synchronizing workspace ${ws.reg.id}`, timeoutMs: o.wait ? 600_000 : 0 })
  } catch (e) {
    if (e instanceof LockTimeout && !o.wait) return null
    throw e
  }
}

// The timer's pass over every registered project workspace present here.
// `onResult` sees each full synchronization (the caller says what it says).
export async function sweepWorkspaces(ctx: AccessContext, onResult: (w: Registration, r: SyncResult | { ok: false; message: string; steps: [] }) => void): Promise<SweepPass> {
  const t0 = Date.now()
  const reg = await loadRegistry(ctx.registryFile)
  const pass: SweepPass = { at: new Date(t0).toISOString(), workspaces: 0, skipped: 0, full: 0, busy: 0, tipReads: 0, tipFailures: 0, ms: 0 }
  const tips = new Map<string, Promise<Tip | null>>()
  const present = new Set<string>()
  for (const w of reg.workspaces.filter(x => x.project)) {
    if (!await stat(w.path).then(() => true, () => false)) continue
    const ws = new Workspace(w)
    present.add(w.id)
    pass.workspaces++
    const memo = settled.get(w.id)
    if (memo) {
      const project = reg.projects.find(p => p.id === w.project)
      const entry = project && reg.repositories.find(r => r.key === project.root)
      if (entry) {
        if (!tips.has(entry.key)) { pass.tipReads++; tips.set(entry.key, publishedTip(ctx, entry.gitea.owner, entry.gitea.name, entry.gitea.origin).catch(() => null)) }
        const tip = await tips.get(entry.key)!
        if (!tip) pass.tipFailures++
        else if ((await fingerprintOf(ws, tip, memo.submodules)).fingerprint === memo.fingerprint) { pass.skipped++; continue }
      }
    }
    const r = await syncWorkspaceOnce(ctx, ws, { wait: false }).catch(e => ({ ok: false as const, message: (e as Error).message, steps: [] as [] }))
    if (r === null) { pass.busy++; continue }
    pass.full++
    onResult(w, r)
  }
  for (const id of settled.keys()) if (!present.has(id)) settled.delete(id)
  pass.ms = Date.now() - t0
  return pass
}
