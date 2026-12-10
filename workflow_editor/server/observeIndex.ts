// The settled-run index of the observation (fixes/longtask_board p1, design
// D1–D5): runs a full observation found settled, each with the key of the
// evidence it was judged on. An unchanged settled run is not read again; a
// changed key, a changed executor row or a changed project.yaml reads it in
// full, and it settles again or comes back to the list.
//
// It is a cache, never an authority: a missing, unreadable or other-schema
// file only makes the next observation full, and deleting it is always safe.
import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { RunRef } from '../shared/run.ts'
import type { ExecStore } from './exec.ts'
import { atomicWrite } from './files.ts'
import { COPY_MANIFEST, COPY_TREE_GIT, copyDir } from './runspace.ts'
import type { Workspace } from './workspace.ts'

export const INDEX_SCHEMA = 'ag.wfe-observe-settled.v1'
export interface IndexEntry { dir: string; key: string }
export interface SettledIndex {
  schema: typeof INDEX_SCHEMA
  written: string
  // The start of the refresh that wrote it: executor rows updated since
  // (less an overlap) are read again.
  watermark: string
  workspaces: Record<string, { key: string; runs: Record<string, IndexEntry> }>
}

export const indexFile = (area: string) => join(area, '.local', 'observe', 'settled.json')
const OVERLAP_MS = 60_000

export async function readIndex(area: string): Promise<SettledIndex | null> {
  try {
    const x = JSON.parse(await readFile(indexFile(area), 'utf8')) as SettledIndex
    return x && x.schema === INDEX_SCHEMA && typeof x.watermark === 'string' && x.workspaces && typeof x.workspaces === 'object' ? x : null
  } catch { return null }
}

export async function writeIndex(area: string, x: SettledIndex): Promise<void> {
  await mkdir(dirname(indexFile(area)), { recursive: true })
  await atomicWrite(indexFile(area), JSON.stringify(x))
}

const sig = async (path: string) => { const s = await stat(path).catch(() => null); return s ? `${s.size}:${s.mtimeMs}:${s.ino}` : '-' }

// The copy's part of a run's key: its manifest and its tree's repository.
export async function copyKey(ws: Workspace, ref: RunRef): Promise<string> {
  const dir = copyDir(ws.shared, ref)
  return `${await sig(join(dir, COPY_MANIFEST))}|${await sig(COPY_TREE_GIT(dir))}`
}
// A run's whole key: the copy's part (taken before the record was read) and run.json's stat.
export const runKeyOf = (copy: string, runSig: string | null) => `${copy}|${runSig ?? '-'}`
export async function currentKey(ws: Workspace, ref: RunRef, dir: string): Promise<string> {
  return runKeyOf(await copyKey(ws, ref), await sig(join(dir, 'run.json')))
}

// A workspace's key: its project.yaml (a record is read only for its project's id).
export async function workspaceKey(ws: Workspace): Promise<string> {
  return sig(join(ws.shared.root, 'project.yaml'))
}

// Runs with a checkpoint or integration row updated since the watermark
// (less the overlap): `settled()` reads those two tables and no other (D2).
export function execChanged(exec: ExecStore | null, watermark: string): Set<string> {
  const out = new Set<string>()
  if (!exec) return out
  const since = new Date(Date.parse(watermark) - OVERLAP_MS).toISOString()
  const rows = exec.db.prepare(`SELECT DISTINCT workspace, workflow, run FROM checkpoints WHERE updated >= ?
    UNION SELECT DISTINCT workspace, workflow, run FROM integrations WHERE updated >= ?`).all(since, since) as { workspace: string; workflow: string; run: string }[]
  for (const r of rows) out.add(`${r.workspace}\0${r.workflow}/${r.run}`)
  return out
}
