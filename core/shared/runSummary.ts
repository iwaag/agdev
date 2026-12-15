// What a run leaves in the repository (controllable_run p1, docs/storage.md
// *What a run commits*). A workflow declares `record.repository`; the run
// freezes it at creation (definition.record). Under `documents` the run's
// prose is committed with a small `summary.json`; under `none` nothing is,
// and the run's tombstone carries the same summary once its envelope goes.
// Pure functions: the staging (server/runrecord.ts), the discard
// (server/discard.ts) and the deleted-run view read the same shape.
import type { RecordMode } from './model.ts'
import type { DefinitionSource, RunInput, RunState } from './run.ts'

export const SUMMARY_FILE = 'summary.json'
export const SUMMARY_SCHEMA = 'ag.wfe-run-summary.v1'

export interface RunRecordSummary {
  schema: typeof SUMMARY_SCHEMA
  project: string; workflow: string; run: string
  record: RecordMode // the run's declaration
  created: string; started: string | null; ended: string | null; updated: string; seq: number
  state: string // execution state
  cancelled: { reason: string; at: string; by: string } | null
  input: Pick<RunInput, 'kind' | 'from' | 'author' | 'requester' | 'onBehalfOf' | 'source' | 'sha256'> & { file: string }
  executor: { name: string; host?: string; node?: string }
  // What was executed: by reference (the bytes are where the source names them).
  definition: { root: string; source: DefinitionSource | null; sha256: Record<string, string>; method: string | null; revisions: number }
  catalog: { state: string; sha256?: string; repository?: string; commit?: string } | null
  nodes: Record<string, { state: string; ended: string | null; outcome: string | null; failure: string | null }>
  decisions: { decision: string; by: string; at: string; note: string }[]
  recoveries: number
  integrated: boolean
  // p4: what the run published to a shared area; it outlives the envelope.
  outputs?: { id: string; ref: string; title: string; candidate: string; digest: string; count: number; bytes: number }[]
}

export const recordModeOfRun = (r: Pick<RunState, 'definition'>): RecordMode => r.definition.record ?? 'all'

export function summarizeRun(r: RunState): RunRecordSummary {
  const i = r.input
  const c = r.context?.catalog as { state: string; sha256?: string; repository?: string; commit?: string } | undefined
  return {
    schema: SUMMARY_SCHEMA,
    project: r.project, workflow: r.workflow, run: r.run, record: recordModeOfRun(r),
    created: r.created, started: r.started, ended: r.ended, updated: r.updated, seq: r.seq,
    state: r.execution.state,
    cancelled: r.cancelled ? { reason: r.cancelled.reason, at: r.cancelled.at, by: r.cancelled.by } : null,
    input: { kind: i.kind, file: i.file, ...(i.from ? { from: i.from } : {}), ...(i.author ? { author: i.author } : {}), ...(i.requester ? { requester: i.requester } : {}), ...(i.onBehalfOf ? { onBehalfOf: i.onBehalfOf } : {}), ...(i.source ? { source: i.source } : {}), ...(i.sha256 ? { sha256: i.sha256 } : {}) },
    executor: { name: r.executor.name, ...(r.executor.host ? { host: r.executor.host } : {}), ...(r.executor.node ? { node: r.executor.node } : {}) },
    definition: {
      root: r.definition.root,
      source: r.definition.source ?? null,
      sha256: Object.fromEntries(Object.entries(r.definition.workflows ?? {}).map(([k, e]) => [k, (e as { sha256?: string }).sha256 ?? ''])),
      method: r.definition.method?.id ?? null,
      revisions: r.definition.revisions?.length ?? 0,
    },
    catalog: c ? { state: c.state, ...(c.sha256 ? { sha256: c.sha256 } : {}), ...(c.repository ? { repository: c.repository } : {}), ...(c.commit ? { commit: c.commit } : {}) } : null,
    nodes: Object.fromEntries(Object.entries(r.nodes).map(([id, n]) => [id, { state: n.state, ended: n.ended, outcome: n.outcome?.text ?? null, failure: n.failure?.reason ?? null }])),
    decisions: r.decisions.map(d => ({ decision: d.decision, by: d.by, at: d.at, note: d.note })),
    recoveries: r.recoveries?.length ?? 0,
    integrated: !!r.integrations?.length,
    ...(r.outputs && Object.keys(r.outputs).length ? { outputs: Object.values(r.outputs).map(o => ({ id: o.id, ref: o.ref, title: o.title, candidate: o.candidate, digest: o.digest, count: o.count, bytes: o.bytes })) } : {}),
  }
}

// Whether a run-relative file is committed under the run's declaration.
// `documents`: prose (Markdown and plain text) outside definition/ and
// context/; definition/ too when its bytes are held by no commit (a trial,
// or a definition adjusted in the run); p4: a presentation's manifest.json
// (its files' names, sizes and digests) and the manifests of the run's shared
// inputs and outputs (inputs/i<n>.json, outputs/o<n>.json), which name what
// lives in a shared area. Every other output (a presentation's
// content/, files/, media, data) lives as long as the envelope: what must last
// longer is published to a shared area by the run (a delivery recorded as a run output).
export function committedUnder(mode: RecordMode, path: string, r: Pick<RunState, 'definition'> | null): boolean {
  if (mode === 'all') return true
  if (mode === 'none') return false
  if (path === 'run.json' || path === SUMMARY_FILE) return false
  if (path.startsWith('context/')) return false
  if (path.startsWith('definition/')) return !!r && (r.definition.source?.kind === 'trial' || r.definition.source?.kind === 'workspace' || !!r.definition.revisions?.length)
  if (/^presentations\/[^/]+\/manifest\.json$/.test(path) || /^(inputs\/i|outputs\/o)\d+\.json$/.test(path)) return true
  return /\.(md|txt)$/i.test(path)
}
