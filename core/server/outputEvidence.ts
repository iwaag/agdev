// better_curator p3: what the coordinator knows about a run's outputs, for a provider's run selector
// (docs/services.md *Run output lookup*). Read-only unless `observe` is asked by a caller allowed to record: then
// the selected output is checked through verifyOutput, which records `output.observe` in the run.
//
// Sources, in order: the run's record where this host reads it (its copy, or the project tree), else the run as
// published in Git (the project's default branch, then the run's own branch), at the commit named in the answer.
// The reservation journal adds what was reserved but never recorded (pending, stored-unlinked, retired).
// Nothing here guesses: an unreadable source is `unavailable` with its reason, never "no such output".
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { git } from './git.ts'
import { readRun } from './runs.ts'
import { runSpace } from './runspace.ts'
import { runKey, type RunRef, type RunRecord } from '../shared/run.ts'
import type { Workspace } from './workspace.ts'

export const EVIDENCE_SCHEMA = 'ag.agdev-run-output-evidence.v1'
const sha256 = (t: string) => `sha256:${createHash('sha256').update(t).digest('hex')}`

export interface EvidenceOutput {
  id: string; ref: string; digest: string; candidate: string; node: string; title: string; count: number; bytes: number
  file: string; last: unknown; manifest: Record<string, unknown> | null; manifestSha256: string | null; manifestProblem?: string
}
export interface OutputEvidence {
  schema: typeof EVIDENCE_SCHEMA; instance: string; project: string; workspace: string; run: string; runUid: string
  state: 'available' | 'unavailable'; reason?: string
  source?: { kind: 'run-record' | 'published'; commit?: string; branch?: string; summary?: boolean }
  runState?: 'open' | 'ended'; ended?: string | null
  outputs: Record<string, EvidenceOutput>
  reservations: Record<string, { state: string; key: string; node: string; artifact: string | null; uncertain: string | null }>
  availability: Record<string, { state: string; url: string | null }>
  observed: string
  observation?: { output: string; mode: 'full' | 'quick'; status: string; detail: string; recorded: boolean; by?: string; reason?: string }
}

type Read = { record: RunRecord; manifest: (file: string) => Promise<string | null>; source: OutputEvidence['source'] }

async function fromRecord(ws: Workspace, ref: RunRef): Promise<Read | null> {
  const r = await readRun(ws, ref).catch(() => null)
  if (!r?.record) return null
  const space = await runSpace(ws, ref)
  const root = space.copyOf?.recordRoot ?? space.root
  return { record: r.record, source: { kind: 'run-record' }, manifest: f => readFile(join(root, f), 'utf8').catch(() => null) }
}

// The run as published: run.json and the output manifests at one commit of the project's Git (the default branch,
// else the run's own branch on origin). devdocs may be a folder of the root repository or a submodule.
async function fromPublished(ws: Workspace, project: string, ref: RunRef): Promise<Read | null> {
  const root = ws.shared.root
  const places: { repo: string; prefix: string }[] = [{ repo: root, prefix: 'devdocs/' }, { repo: join(root, 'devdocs'), prefix: '' }]
  for (const p of places) {
    if ((await git(p.repo, ['rev-parse', '--git-dir'])).code !== 0) continue
    await git(p.repo, ['fetch', '--quiet', 'origin'], { timeoutMs: 20_000 })
    const head = (await git(p.repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim() || 'origin/main'
    for (const branch of [head, `origin/wfe/${project}/${ref.workflow}/${ref.run}`]) {
      const commit = (await git(p.repo, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`])).stdout.trim()
      if (!commit) continue
      const base = `${p.prefix}runs/${ref.workflow}/${ref.run}`
      const run = await git(p.repo, ['show', `${commit}:${base}/run.json`])
      let record: RunRecord
      if (run.code === 0) {
        try { record = JSON.parse(run.stdout) as RunRecord } catch { continue }
      } else {
        // a `documents` run commits no run.json: its summary.json lists the outputs, each manifest is outputs/<id>.json
        const sum = await git(p.repo, ['show', `${commit}:${base}/summary.json`])
        if (sum.code !== 0) continue
        let s: { ended?: string | null; outputs?: { id: string; ref: string; digest: string; candidate: string; title: string; count: number; bytes: number }[] }
        try { s = JSON.parse(sum.stdout) } catch { continue }
        const outputs = Object.fromEntries((s.outputs ?? []).map(o => [o.id, { ...o, node: '', file: `devdocs/runs/${ref.workflow}/${ref.run}/outputs/${o.id}.json` }]))
        record = { outputs, ended: s.ended ?? null } as unknown as RunRecord
      }
      const repo = p.repo
      const prefix = p.prefix
      return {
        record, source: { kind: 'published', commit, branch },
        // an output's `file` is project-relative (devdocs/runs/…); in a devdocs submodule it is read without devdocs/
        manifest: async f => { const g = await git(repo, ['show', `${commit}:${prefix ? f : f.replace(/^devdocs\//, '')}`]); return g.code === 0 ? g.stdout : null },
      }
    }
  }
  return null
}

export async function outputEvidence(ws: Workspace, ref: RunRef, o: { instance: string; project: string; output?: string | null }): Promise<OutputEvidence> {
  const base: OutputEvidence = {
    schema: EVIDENCE_SCHEMA, instance: o.instance, project: o.project, workspace: ws.reg.id, run: runKey(ref),
    runUid: `${o.instance}:${ws.reg.id}/${ref.workflow}/${ref.run}`, state: 'unavailable', outputs: {}, reservations: {}, availability: {},
    observed: new Date().toISOString(),
  }
  const read = (await fromRecord(ws, ref)) ?? (await fromPublished(ws, o.project, ref))
  const m = await import('./shares.ts')
  // the reservations are kept by this coordinator whatever the run's source
  try {
    const slots = await m.outputSlots(ws, ref)
    for (const s of slots) if (!o.output || s.output === o.output) base.reservations[s.output] = { state: s.state, key: s.key, node: s.node, artifact: s.artifact, uncertain: s.uncertain }
  } catch (e) { base.reservations = {}; base.reason = `reservations unreadable: ${(e as Error).message}` }
  if (!read) return { ...base, reason: `run ${runKey(ref)} of ${o.project} is neither readable here nor published in its Git` }
  const { record } = read
  for (const out of Object.values(record.outputs ?? {})) {
    if (o.output && out.id !== o.output) continue
    const text = await read.manifest(out.file)
    let manifest: Record<string, unknown> | null = null
    let problem: string | undefined
    if (text === null) problem = `${out.file} is not readable at this source`
    else { try { manifest = JSON.parse(text) as Record<string, unknown> } catch { problem = `${out.file} is not JSON` } }
    base.outputs[out.id] = { id: out.id, ref: out.ref, digest: out.digest, candidate: out.candidate, node: out.node, title: out.title, count: out.count, bytes: out.bytes, file: out.file, last: out.last ?? null, manifest, manifestSha256: text === null ? null : sha256(text), ...(problem ? { manifestProblem: problem } : {}) }
  }
  try {
    const av = await m.availability(record)
    for (const [k, v] of Object.entries(av.outputs)) if (!o.output || k === o.output) base.availability[k] = { state: v.state, url: v.url }
  } catch { /* availability is a convenience */ }
  return { ...base, state: 'available', source: read.source, runState: record.ended ? 'ended' : 'open', ended: record.ended ?? null }
}
