// Workflow runs on disk (docs/runs.md): creation with the definition
// snapshot, reading and checking records, and operations that append one
// history entry in one atomic replacement of run.json. The rules are in
// shared/run.ts; this module only reads and writes files. The CLI and the
// service both call it.
import { currentProfile, timed } from './observeProfile.ts'
import { createHash } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { FileProblem, RelatedRun, RunFile, RunResponse, RunSummary, SourceComparison } from '../shared/api.ts'
import { approvalStates, canonicalJson, semanticDigest } from '../shared/canonical.ts'
import { authoredNode, COMPILER_VERSION, compile, isGenerated, type EffectiveGraph, type StepSpec } from '../shared/compile.ts'
import { committedUnder } from '../shared/runSummary.ts'
import { DEFAULT_LANE, docSteps, ID_PATTERN, normalizeRepoPath, copylessOf, resolveRecordMode, type Workflow } from '../shared/model.ts'
import { validateWorkflow } from '../shared/validate.ts'
import {
  activeRevision, checkRecord, documentPath, fileAttachmentOf, graphOfState, hostOf, operate, presentationFolder, runDisplayTitle, type AdjustSource, type AdjustDiff, graphDiff, RUN_ID, RunError, runFolder, RUNS_ROOT, runKey, validRunRef, type Presentation,
  type BundleEntry, type DefinitionRef, type DefinitionSource, type DocumentEvidence, type EntrustRef, type Executor, type OpInput, type RepoContext, type RunGraph,
  type EntryMeta, type EvidenceClaims, type RetroEvidence, type RunInput, type RunRecord, type RunRef, type RunState, type RunStorage,
} from '../shared/run.ts'
import { nextRunName, readiness, requestFrom, runLevel, validAssignment, validRunProfileName, runProfileConflict, placementConflict, placementOf, activeTransfer, lastClosedTransfer, transferProgress, transferNext, type RunAssignment } from '../shared/run.ts'
import { reviewObligationDue, routineReview, validCycle } from '../shared/cycle.ts'
import { installationSlug } from './version.ts'
import { runStatus, type StatusFacts } from '../shared/status.ts'
import { citedFile, type SourceRef } from '../shared/intake.ts'
import { isBraindumpId } from '../shared/catalog.ts'
import { atomicWrite, inside, readTextOrNull, withinRoot } from './files.ts'
import { SUMMARY_FILE, SUMMARY_SCHEMA, type RunRecordSummary } from '../shared/runSummary.ts'
import { MANIFEST_KIND, NATIVE_MANIFEST_KIND } from '../shared/review.ts'
import { refsIn } from '../shared/shares.ts'
import { parseSnapshot, snapshotVocabulary, type CatalogContext, type CatalogSnapshot, type RunCatalog } from '../shared/nodeCatalog.ts'
import { withLock } from './lock.ts'
import { blobSizeAt, listAt, resolveRev, RevError, showAt, type DevdocsInfo, type DevdocsRev } from './devdocs.ts'
import { RequestError, WORKFLOWS_DIR, type Workspace } from './workspace.ts'
import { asThePerson, isAgentName, thePerson } from './person.ts'
import { bindingOf, checkProposal, evidenceName, normalizeChoice, proposalDigest, renderScopeAnswer, sameChoice, ScopeChoiceError, type ScopeBinding, type ScopeChoiceInput, type ScopeDecisionRecord } from '../shared/scopeChoice.ts'
import { allocating, copyByReceipt, copyDir, copiesRootOf, listCopies, prepareCopy, readCopy, runSpace, storageOf, treeSpace, usedRuns } from './runspace.ts'
import { linkRecord } from './runrecord.ts'
import type { AccessContext } from './access.ts'
import { parseWorkflow, renderWorkflow } from './yamlDoc.ts'
import { git } from './git.ts'
import { CatalogError, instantiate } from '../shared/nodeCatalog.ts'
import { adviseOrRefuse, type Advice } from './reminders.ts'
import type { Boundary } from '../shared/reminders.ts'

export const RUN_FILE = 'run.json'
export const DEFINITION_DIR = 'definition'
// The person's node catalog as a run was given it (p7/ex1, docs/node-catalog.md).
export const CATALOG_SNAPSHOT = 'context/node-catalog.json'
// What a view of runs shows at most (the newest by last change; failure_farming p3).
export const VIEW_RUNS = 500
const MAX_FILES = 200
const MAX_READ = 1024 * 1024

// devdocs/runs/<workflow-id>/<run-id>/ (p4). The p3 layout
// (devdocs/<workflow-id>/runs/<run-id>/) is neither read nor converted.
export const RUNS_DIR = RUNS_ROOT
export const runDir = runFolder
const devdocsRel = (projectRel: string) => projectRel.slice('devdocs/'.length)
const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const sigOf = async (path: string) => { const s = await stat(path).catch(() => null); return s ? `${s.size}:${s.mtimeMs}:${s.ino}` : null }

export function graphOf(w: Workflow): RunGraph {
  return {
    nodes: Object.fromEntries(Object.entries(w.nodes).map(([id, n]) => [id, authoredNode(n)])),
    edges: w.edges.map(e => ({ from: e.from, to: e.to })),
    ...(w.groups && Object.keys(w.groups).length ? { groups: Object.fromEntries(Object.entries(w.groups).map(([k, g]) => [k, { name: g.name, kind: g.kind, cardinality: g.cardinality, description: g.description, members: [...g.members] }])) } : {}),
  }
}

// A record that cannot be used: shown, never rewritten.
export class RunProblem extends Error {
  problem: FileProblem & { code?: string }
  constructor(problem: FileProblem & { code?: string }) { super(problem.message); this.problem = problem }
}

// ---- reading ---------------------------------------------------------------------

// Reads files of one run from the working tree, or from a devdocs commit.
export interface Source {
  text(rel: string): Promise<string | null> // run-relative
  list(): Promise<RunFile[]>
}

function fsSource(dir: string): Source {
  return {
    text: rel => readTextOrNull(join(dir, rel)),
    async list() {
      const names = (await readdir(dir).catch(() => [] as string[])).filter(n => !n.startsWith('.')).sort().slice(0, MAX_FILES)
      const out: RunFile[] = []
      for (const name of names) {
        const s = await stat(join(dir, name)).catch(() => null)
        if (s?.isFile()) out.push({ name, size: s.size, modified: new Date(s.mtimeMs).toISOString() })
      }
      return out
    },
  }
}

// Files of one run as committed in the repository that owns devdocs.
function gitSource(info: DevdocsInfo, rev: DevdocsRev, runRel: string): Source {
  return {
    text: f => showAt(info, rev, `${runRel}/${f}`),
    async list() { return (await listAt(info, rev, runRel)).map(f => ({ ...f, modified: '' })) },
  }
}

export interface Bundle { entries: Record<string, { file: string; text?: string; workflow?: Workflow; problem?: string }>; graph?: RunGraph; problem?: string; revisions?: { revision: string; file: string; text: string; workflow: Workflow }[]; catalog?: CatalogSnapshot }

async function loadBundle(src: Source, def: unknown): Promise<Bundle> {
  const out: Bundle = { entries: {} }
  const d = def as DefinitionRef | undefined
  if (!d || typeof d !== 'object' || typeof d.root !== 'string' || typeof d.workflows !== 'object' || d.workflows === null) {
    out.problem = 'run.json has no definition reference'
    return out
  }
  for (const [id, entry] of Object.entries(d.workflows)) {
    const file = typeof entry?.file === 'string' ? entry.file : `${DEFINITION_DIR}/${id}.yaml`
    if (!file.startsWith(`${DEFINITION_DIR}/`) || file.includes('..')) { out.entries[id] = { file, problem: `bundle file "${file}" is outside ${DEFINITION_DIR}/` }; continue }
    const text = await src.text(file)
    if (text === null) { out.entries[id] = { file, problem: `${file} is missing` }; continue }
    if (sha256(text) !== entry.sha256) { out.entries[id] = { file, text, problem: `${file} differs from its recorded sha256 (the bundle was changed)` }; continue }
    const parsed = parseWorkflow(text)
    if (!parsed.ok) { out.entries[id] = { file, text, problem: `${file}: ${parsed.problem.message}` }; continue }
    if (parsed.model.id !== id) { out.entries[id] = { file, text, problem: `${file} holds workflow "${parsed.model.id}", not "${id}"` }; continue }
    out.entries[id] = { file, text, workflow: parsed.model }
  }
  const root = out.entries[d.root]
  if (!root) out.problem = `the root workflow "${d.root}" is not in the bundle`
  else if (root.problem) out.problem = root.problem
  else {
    out.graph = graphOf(root.workflow!)
    const broken = Object.entries(out.entries).find(([, e]) => e.problem)
    if (broken) out.problem = broken[1].problem
  }
  return out
}

export interface Reading { text: string | null; record?: RunRecord; problem?: FileProblem & { code?: string }; bundle: Bundle; files?: RunFile[] }

// Parses and checks one run. Cached on the stat of run.json and the bundle.
const cache = new Map<string, { key: string; reading: Reading }>()

// shared (smoother_wfe p2): the cached record itself, for a caller that only reads it
// (a listing summarizes ~1,000 runs; copying each record was most of its time).
export async function readFrom(src: Source, expect: RunRef & { project?: string; formerly?: string[] }, cacheKey?: string, shared = false): Promise<Reading> {
  if (cacheKey) {
    const hit = cache.get(cacheKey.split('\0')[0])
    currentProfile()?.count(hit && hit.key === cacheKey ? 'parse.cached' : 'parse.read')
    if (hit && hit.key === cacheKey) return { ...hit.reading, record: hit.reading.record && (shared ? hit.reading.record : structuredClone(hit.reading.record)) }
  }
  const text = await src.text(RUN_FILE)
  const reading = await (async (): Promise<Reading> => {
    if (text === null) return { text, problem: { kind: 'missing', message: `${RUN_FILE} does not exist`, code: 'missing' }, bundle: { entries: {} } }
    let raw: unknown
    try { raw = JSON.parse(text) } catch (e) { return { text, problem: { kind: 'malformed', message: `${RUN_FILE} is not valid JSON: ${(e as Error).message}`, code: 'malformed' }, bundle: { entries: {} } } }
    const r = raw as Record<string, unknown>
    const bundle = await loadBundle(src, r?.definition)
    if (bundle.problem || !bundle.graph) return { text, problem: { kind: 'shape', message: bundle.problem ?? 'no graph', code: 'bundle' }, bundle }
    // The person's node catalog as the run was given it (p7/ex1): checked
    // by hash like the bundle, never re-read from the live catalog. Read first
    // (use_braindump_more p4): its vocabulary is what the frozen graphs compile with.
    const catProblem = await loadCatalogSnapshot(src, (raw ?? {}) as RunRecord, bundle)
    if (catProblem) return { text, problem: { kind: 'shape', message: catProblem, code: 'bundle' }, bundle }
    // doer p1: the execution method's declaration as the run froze it, by hash.
    const mref = (r?.definition as DefinitionRef | undefined)?.method
    if (mref?.file) {
      const mt = await src.text(mref.file)
      if (mt === null || sha256(mt) !== mref.sha256) return { text, problem: { kind: 'shape', message: `${mref.file} (the execution method ${mref.id} this run follows) is ${mt === null ? 'missing' : 'not what was frozen (sha256 differs)'}`, code: 'bundle' }, bundle }
    }
    const frozen = followedGraph(r?.definition as DefinitionRef, bundle)
    if (typeof frozen === 'string') return { text, problem: { kind: 'shape', message: frozen, code: 'bundle' }, bundle }
    bundle.graph = frozen
    const checked = checkRecord(raw, bundle.graph)
    if (!checked.ok) return { text, problem: { kind: 'shape', message: checked.message, code: checked.code }, bundle }
    // Adjusted revisions (p7): each file as recorded, its graph what its
    // authored nodes say; operations follow the revision in force.
    const revProblem = await loadRevisions(src, checked.record, bundle)
    if (revProblem) return { text, problem: { kind: 'shape', message: revProblem, code: 'bundle' }, bundle }
    bundle.graph = graphOfState(checked.record) ?? bundle.graph
    // A copy made before a rename still holds the old project.yaml, and a committed
    // snapshot may still name the old project (rename/warden): the same project.
    if (expect.project !== undefined && checked.record.project !== expect.project && checked.record.createdAs !== expect.project && !expect.formerly?.includes(checked.record.project)) {
      return { text, problem: { kind: 'shape', message: `${RUN_FILE} belongs to project "${checked.record.project}", not "${expect.project}"`, code: 'location' }, bundle }
    }
    if (checked.record.workflow !== expect.workflow || checked.record.run !== expect.run) {
      return { text, problem: { kind: 'shape', message: `${RUN_FILE} names ${checked.record.workflow}/${checked.record.run}, but it is stored as ${runKey(expect)}`, code: 'location' }, bundle }
    }
    return { text, record: checked.record, bundle }
  })()
  if (cacheKey) {
    // fixes/longtask_board p1 (D14): 2,000 was below one installation's run count, so a
    // whole observation cleared the cache every time and every reading parsed again.
    // fixes/longtask_board p3: past the bound the oldest tenth goes, not the whole cache (no cliff).
    if (cache.size > 10_000) { let n = 1_000; for (const k of cache.keys()) { cache.delete(k); if (--n <= 0) break } }
    cache.set(cacheKey.split('\0')[0], { key: cacheKey, reading: { ...reading, record: reading.record && structuredClone(reading.record) } })
  }
  return reading
}

// The graph a run follows (p5): its frozen effective graph, checked against
// the bundled authored definition; a run without one (created before p5)
// follows the authored graph. Returns a problem text when they disagree.
function followedGraph(def: DefinitionRef, bundle: Bundle): RunGraph | string {
  const eff = def?.effective as EffectiveGraph | undefined
  if (eff === undefined) return bundle.graph!
  if (!eff || typeof eff !== 'object' || typeof eff.compiler !== 'string' || typeof eff.nodes !== 'object' || eff.nodes === null || !Array.isArray(eff.edges)) return 'run.json definition.effective is malformed'
  const root = bundle.entries[def.root].workflow!
  if (eff.policy !== root.documentation.policy) return `the frozen graph says policy "${String(eff.policy)}", the bundled definition "${root.documentation.policy}"`
  // The steps a v3 graph records (p8/ex2) are the bundled declaration's.
  if (eff.documentation !== undefined && canonicalJson(eff.documentation) !== canonicalJson(docSteps(root.documentation))) return `the frozen graph's documentation steps differ from the bundled definition's`
  const authored = (g: RunGraph) => canonicalJson(Object.fromEntries(Object.entries(g.nodes).filter(([id]) => !isGenerated(id))))
  if (authored(eff) !== authored(bundle.graph!)) return 'the frozen graph\'s authored nodes differ from the bundled definition'
  for (const e of eff.edges) if (!(e?.from in eff.nodes) || !(e?.to in eff.nodes)) return `the frozen graph has an edge to an unknown node (${String(e?.from)} → ${String(e?.to)})`
  for (const [id, n] of Object.entries(eff.nodes)) if (isGenerated(id) !== !!n?.step) return `the frozen graph's node "${id}" ${isGenerated(id) ? 'has no step' : 'is authored but carries a step'}`
  // Same compiler: it must still produce exactly this graph. Another
  // version's graph is followed as frozen.
  if (eff.compiler === COMPILER_VERSION) {
    const again = compile(root, snapshotVocabulary(bundle.catalog))
    if (!again.ok || canonicalJson(again.graph) !== canonicalJson(eff)) return `the frozen graph differs from what ${COMPILER_VERSION} produces for the bundled definition`
  }
  return { nodes: eff.nodes, edges: eff.edges, ...(eff.groups ? { groups: eff.groups } : {}) }
}

async function bundleSigs(dir: string): Promise<string> {
  const defDir = join(dir, DEFINITION_DIR)
  const names = (await readdir(defDir).catch(() => [] as string[])).sort()
  const sigs = await Promise.all(names.map(async n => {
    // Revision folders (p7): their files count too.
    const inner = /^r[0-9]+$/.test(n) ? (await readdir(join(defDir, n)).catch(() => [] as string[])).sort() : []
    return `${n}:${await sigOf(join(defDir, n))}${(await Promise.all(inner.map(async f => `/${f}:${await sigOf(join(defDir, n, f))}`))).join('')}`
  }))
  return sigs.join(',')
}

// Reads every adjusted revision of a run: the file must have its recorded
// bytes, hold the run's workflow, and its graph's authored nodes must be
// what the file says (and, by the current compiler, exactly what it
// compiles to). A problem makes the record unusable; nothing is recompiled.
async function loadRevisions(src: Source, rec: RunRecord, bundle: Bundle): Promise<string | null> {
  const out: NonNullable<Bundle['revisions']> = []
  for (const rev of rec.definition.revisions ?? []) {
    const text = await src.text(rev.file)
    if (text === null) return `${rev.file} (revision ${rev.revision}) is missing`
    if (sha256(text) !== rev.sha256) return `${rev.file} differs from its recorded sha256 (revision ${rev.revision} was changed)`
    const parsed = parseWorkflow(text)
    if (!parsed.ok) return `${rev.file}: ${parsed.problem.message}`
    if (parsed.model.id !== rec.definition.root) return `${rev.file} holds workflow "${parsed.model.id}", not "${rec.definition.root}"`
    const authored = (g: RunGraph) => canonicalJson(Object.fromEntries(Object.entries(g.nodes).filter(([id]) => !isGenerated(id))))
    if (authored(rev.effective) !== authored(graphOf(parsed.model))) return `revision ${rev.revision}'s frozen graph differs from ${rev.file}`
    if (rev.effective.compiler === COMPILER_VERSION) {
      const again = compile(parsed.model, snapshotVocabulary(bundle.catalog))
      if (!again.ok || canonicalJson(again.graph) !== canonicalJson(rev.effective)) return `revision ${rev.revision}'s frozen graph differs from what ${COMPILER_VERSION} produces for ${rev.file}`
    }
    out.push({ revision: rev.revision, file: rev.file, text, workflow: parsed.model })
  }
  if (out.length) bundle.revisions = out
  return null
}

async function loadCatalogSnapshot(src: Source, rec: RunRecord, bundle: Bundle): Promise<string | null> {
  const c = rec.context?.catalog
  if (!c || c.state !== 'supplied') return null
  if (c.file !== CATALOG_SNAPSHOT) return `run.json names the catalog snapshot ${String(c.file)}, not ${CATALOG_SNAPSHOT}`
  const text = await src.text(c.file)
  if (text === null) return `${c.file} (the node catalog this run was given) is missing`
  if (sha256(text) !== c.sha256) return `${c.file} differs from its recorded sha256 (the run's catalog snapshot was changed)`
  try { bundle.catalog = parseSnapshot(JSON.parse(text)) } catch (e) { return `${c.file}: ${(e as Error).message}` }
  return null
}

// What a run was given of the person's node catalog (p7/ex1).
export function catalogOf(record: RunRecord, bundle: { catalog?: CatalogSnapshot }): RunCatalog {
  const c = record.context?.catalog
  if (!c) return { state: 'none' }
  if (c.state === 'unavailable') return { state: 'unavailable', problem: c.problem }
  return { state: 'supplied', file: `${runDir(record)}/${c.file}`, sha256: c.sha256, snapshot: bundle.catalog! }
}
export async function runCatalog(ws: Workspace, ref: RunRef): Promise<RunCatalog> {
  const { record, bundle } = await usableRun(ws, ref)
  return catalogOf(record, bundle)
}

// Every entrance resolves the run's place first (p9, server/runspace.ts):
// its own working copy, or the project workspace for a run without one.
// `runSig` (fixes/longtask_board p1): the stat of run.json taken before it
// was read, so a caller that keys on it never keys a reading on a later file.
export async function readRun(ws: Workspace, ref: RunRef, shared = false): Promise<Reading & { dir: string; runSig: string | null }> {
  const { space, dir, project, key, runSig } = await located(ws, ref)
  return { ...(await readFrom(fsSource(dir), { ...ref, project, formerly: space.shared.reg.formerly }, key, shared)), dir, runSig }
}

// Where a run's record is read and what its reading depends on: the place
// (its copy or the project tree), the project it must belong to, and the
// stat of every file read (run.json, the bundle, the catalog snapshot).
async function located(ws: Workspace, ref: RunRef): Promise<{ space: Workspace; dir: string; project: string | undefined; key: string; runSig: string | null }> {
  const space = await timed('locate.runSpace', () => runSpace(ws, ref))
  const dir = await inside(space.copyOf?.recordRoot ?? space.root, runDir(ref))
  const project = await timed('locate.projectId', () => projectId(space))
  let runSig: string | null = null
  const key = await timed('locate.signatures', async () => `${dir}\0${project}\0${runSig = await sigOf(join(dir, RUN_FILE))}\0${await bundleSigs(dir)}\0${await sigOf(join(dir, CATALOG_SNAPSHOT))}`)
  return { space, dir, project, key, runSig }
}

// A reading's identity without reading it (lighter_services p4): equal
// signatures give the same reading, so a caller that kept what an earlier
// reading told it may skip this one. The project's former names count too.
export async function runSignature(ws: Workspace, ref: RunRef): Promise<string> {
  const l = await located(ws, ref)
  return `${l.key}\0${JSON.stringify(l.space.shared.reg.formerly ?? [])}`
}

// The project a run must belong to: project.yaml's id (undefined when unreadable).
export async function projectId(ws: Workspace): Promise<string | undefined> {
  return (await ws.readProject().catch(() => ({ project: undefined }))).project?.id || undefined
}

// Throws RequestError when the run cannot be operated on.
export async function usableRun(ws: Workspace, ref: RunRef): Promise<{ record: RunRecord; graph: RunGraph; dir: string; bundle: Bundle }> {
  const r = await readRun(ws, ref)
  if (r.problem?.code === 'missing') {
    const exists = await stat(r.dir).then(() => true, () => false)
    throw new RequestError(404, exists ? `run ${runKey(ref)} has no ${RUN_FILE}` : `run ${runKey(ref)} does not exist`)
  }
  if (!r.record || !r.bundle.graph) throw new RequestError(409, `run ${runKey(ref)} cannot be used: ${r.problem?.message}. Nothing was changed; fix or restore the files (agdev core run check).`, r.problem)
  return { record: r.record, graph: r.bundle.graph, dir: r.dir, bundle: r.bundle }
}

// ---- listing ---------------------------------------------------------------------

// The runs of a project: those recorded in the project tree and those with
// their own working copy (p9), each once. A run with a copy is read there;
// the project tree's folder of the same run, if any, is a snapshot.
// Every run, sorted by `<workflow>/<run>`. Lookups (a run by name, a receipt, the used run numbers) and observation
// need all of them: a cap here hid warden's `recover` runs behind its `coordinate` runs (failure_farming p2) and could
// make a bare run name unresolvable. Views cut their list themselves (newestRuns).
export async function runRefs(ws: Workspace, workflow?: string, limit = Number.POSITIVE_INFINITY): Promise<RunRef[]> {
  ws = ws.shared
  const runs = await inside(ws.root, RUNS_DIR)
  const workflows = workflow ? [workflow] : (await readdir(runs, { withFileTypes: true }).catch(() => [])).filter(d => d.isDirectory() && ID_PATTERN.test(d.name)).map(d => d.name)
  const keys = new Set<string>()
  const t = currentProfile() ? performance.now() : 0
  for (const wf of workflows) {
    for (const d of await readdir(join(runs, wf), { withFileTypes: true }).catch(() => [])) if (d.isDirectory() && RUN_ID.test(d.name)) keys.add(`${wf}/${d.name}`)
  }
  currentProfile()?.add('list.runDirs', performance.now() - t)
  for (const c of await timed('list.copies', () => listCopies(ws, workflow))) keys.add(runKey(c.ref))
  const out = [...keys].sort().map(k => { const [wf, run] = k.split('/'); return { workflow: wf, run } })
  return out.slice(0, limit)
}

// Every run of the workspace by directory names only (fixes/longtask_board p1, D5):
// the project tree's run folders and the copies' folders, no manifest read. The
// observer's listing; `runRefs` keeps its behaviour for every other caller.
export async function runNames(ws: Workspace): Promise<RunRef[]> {
  ws = ws.shared
  const keys = new Set<string>()
  const scan = async (root: string) => {
    for (const wf of (await readdir(root, { withFileTypes: true }).catch(() => [])).filter(d => d.isDirectory() && ID_PATTERN.test(d.name)).map(d => d.name)) {
      for (const d of await readdir(join(root, wf), { withFileTypes: true }).catch(() => [])) if (d.isDirectory() && RUN_ID.test(d.name)) keys.add(`${wf}/${d.name}`)
    }
  }
  await scan(await inside(ws.root, RUNS_DIR))
  // fixes/longtask_board p3: a deleted run (its tombstone, no folder) is read by name only.
  const { tombstones } = await import('./discard.ts')
  for (const wf of new Set([...keys].map(k => k.split('/')[0]))) {
    const dead = await tombstones(ws, wf)
    if (dead.size) for (const run of dead.keys()) keys.delete(`${wf}/${run}`)
  }
  await scan(copiesRootOf(ws))
  return [...keys].sort().map(k => { const [wf, run] = k.split('/'); return { workflow: wf, run } })
}

// Whether the workspace has this run (its folder or its copy), by two stats (D10).
export async function runExists(ws: Workspace, ref: RunRef): Promise<boolean> {
  ws = ws.shared
  if (!ID_PATTERN.test(ref.workflow) || !RUN_ID.test(ref.run)) return false
  const isDir = (p: string) => stat(p).then(s => s.isDirectory(), () => false)
  if ((await isDir(join(await inside(ws.root, RUNS_DIR), ref.workflow, ref.run))) || await isDir(copyDir(ws, ref))) return true
  return !!(await (await import('./discard.ts')).tombstoneOf(ws, ref))
}

// Node labels of the run's definition in force, for status words.
export function nodeNames(bundle: Reading['bundle'], r: RunRecord): Record<string, string> {
  const wf = bundle.revisions?.at(-1)?.workflow ?? bundle.entries[r.definition.root]?.workflow
  return Object.fromEntries(Object.entries(wf?.nodes ?? {}).filter(([, n]) => n.name).map(([id, n]) => [id, n.name!]))
}

// `jobs` (project_migration p8 ex1): the run's jobs on the execution host,
// when the caller has them; the status then tells queued from owed.
// `factsOf` (fixes/run-status-gaps, server/statusFacts.ts): what the
// execution host knows of the run, when the caller has it.
export function summaryOf(ref: RunRef, reading: Pick<Reading, 'record' | 'problem' | 'bundle'>, factsOf?: (rec: RunRecord) => Pick<StatusFacts, 'job' | 'recovery' | 'delivery' | 'deliveries'>): RunSummary {
  const base: RunSummary = { ref: runKey(ref), workflow: ref.workflow, run: ref.run, dir: runDir(ref) }
  const r = reading.record
  if (!r) return { ...base, problem: reading.problem }
  const workflowName = reading.bundle.revisions?.at(-1)?.workflow.name ?? reading.bundle.entries[r.definition.root]?.workflow?.name
  return {
    title: runDisplayTitle(r, workflowName), workflowName,
    ...base, created: r.created, updated: r.updated, seq: r.seq, execution: r.execution.state, counts: r.execution.counts,
    waiting: r.execution.waiting.map(w => ({ node: w.node, holder: holderText(r, w.node) })), ready: r.execution.ready, failed: r.execution.failed,
    input: requestFrom(r.input), executor: r.executor.name, executorHost: hostOf(r.executor), pendingInstructions: Object.values(r.instructions ?? {}).filter(i => !i.ack).length,
    decision: r.decisions.at(-1)?.decision,
    hold: r.control.hold ? { kind: r.control.hold.kind, by: r.control.hold.by } : undefined,
    status: runStatus(r, { names: nodeNames(reading.bundle, r), ...(factsOf ? factsOf(r) : {}) }),
    ended: r.ended, ...levelFields(r),
  }
}

// expo p2: the level and what it rests on, for every run list.
function levelFields(r: RunRecord): Pick<RunSummary, 'level' | 'levelOf'> {
  const { level, ...of } = runLevel(r)
  return { level, ...(Object.keys(of).length ? { levelOf: of } : {}) }
}

function holderText(r: RunRecord, node: string): string {
  const w = r.nodes[node]?.wait
  if (!w) return ''
  if ('question' in w.on) {
    const q = r.questions[w.on.question]
    if (q && q.answers.length && !q.takenUp && !q.withdrawn) return `${r.executor.name} (answer recorded, not yet taken up)`
  }
  return w.holder
}

// controllable_run p1: what is known of a run whose record has no run.json (a deleted run
// whose declaration was documents or none): its committed summary.json, else its tombstone's.
export async function recordSummary(ws: Workspace, ref: RunRef): Promise<{ from: 'summary.json' | 'tombstone'; summary: RunRecordSummary } | null> {
  const space = await runSpace(ws, ref).catch(() => null)
  if (!space) return null
  const dir = await inside(space.copyOf?.recordRoot ?? space.root, runDir(ref)).catch(() => null)
  const text = dir ? await readTextOrNull(join(dir, SUMMARY_FILE)).catch(() => null) : null
  try { const j = text ? JSON.parse(text) as RunRecordSummary : null; if (j?.schema === SUMMARY_SCHEMA) return { from: 'summary.json', summary: j } } catch { /* the tombstone's */ }
  const t = space.copyOf?.deleted ?? await (await import('./discard.ts')).tombstoneOf(ws.shared, ref)
  return t?.summary ? { from: 'tombstone', summary: t.summary } : null
}

export async function listRuns(ws: Workspace, workflow?: string, factsOf?: (ref: RunRef, rec: RunRecord) => Pick<StatusFacts, 'job' | 'recovery' | 'delivery' | 'deliveries'>, only?: RunRef[]): Promise<RunSummary[]> {
  const refs = only ?? await runRefs(ws, workflow)
  return Promise.all(refs.map(async ref => {
    try {
      const reading = await readRun(ws, ref, true)
      if (!reading.record && reading.problem?.code === 'missing') {
        const s = await recordSummary(ws, ref)
        // A summary-only run is listed by its summary; its problem says why there is no record to open.
        if (s) return { ...summaryOf(ref, reading), problem: { kind: 'missing', code: 'summary-only', message: `${/^run-[a-z0-9]+-\d+$/.test(ref.run) && !ref.run.startsWith(`run-${installationSlug()}-`) ? `made by installation ${ref.run.split('-')[1]} (shared repository); here ` : ''}only its summary is kept (record: ${s.summary.record}; from ${s.from})` }, created: s.summary.created, updated: s.summary.updated, seq: s.summary.seq, execution: s.summary.state as RunSummary['execution'], ended: s.summary.ended }
      }
      return structuredClone(summaryOf(ref, reading, factsOf && (rec => factsOf(ref, rec))))
    } catch (e) {
      // A run whose working copy cannot be used is listed with its problem.
      if (e instanceof RequestError) return summaryOf(ref, { problem: { kind: 'unreadable', message: e.message, code: 'run-copy' }, bundle: { entries: {} } })
      throw e
    }
  }))
}

// fixes/longtask_board p3 (p2 report1 §5): a view's list without parsing every
// record. Each run's record is stat'ed where it may be (its copy's durable record,
// its tree, the project checkout), the newest by modification time are read with
// a margin, and those are ordered by their recorded last change.
export async function listNewestRuns(ws: Workspace, limit = VIEW_RUNS, factsOf?: (ref: RunRef, rec: RunRecord) => Pick<StatusFacts, 'job' | 'recovery' | 'delivery' | 'deliveries'>): Promise<{ runs: RunSummary[]; omitted: number }> {
  const refs = await runRefs(ws)
  const root = ws.shared.root
  const mtimeOf = async (ref: RunRef) => {
    const dir = copyDir(ws.shared, ref), f = runDir(ref)
    const ms = await Promise.all([join(dir, 'record', f, RUN_FILE), join(dir, 'source', f, RUN_FILE), join(root, f, RUN_FILE)].map(p => stat(p).then(s => s.mtimeMs, () => 0)))
    return Math.max(...ms)
  }
  const stamped = await Promise.all(refs.map(async ref => ({ ref, ms: await mtimeOf(ref) })))
  const chosen = stamped.sort((a, b) => b.ms - a.ms).slice(0, limit + Math.max(50, Math.ceil(limit / 5))).map(x => x.ref)
  const { runs } = newestRuns(await listRuns(ws, undefined, factsOf, chosen), limit)
  return { runs, omitted: refs.length - runs.length }
}

// A view's list (`agdev core run list`, the browser's runs): the newest `limit` by last change, and how many are left out.
export function newestRuns(all: RunSummary[], limit = VIEW_RUNS): { runs: RunSummary[]; omitted: number } {
  const sorted = all.slice().sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.ref.localeCompare(b.ref))
  return { runs: sorted.slice(0, limit), omitted: Math.max(0, sorted.length - limit) }
}

// "<workflow>/<run>", or a run id that is unique in the project.
export async function resolveRef(ws: Workspace, text: string): Promise<RunRef> {
  const parts = text.replace(/^(devdocs\/)?runs\//, '').replace(/\/$/, '').split('/')
  if (parts.length === 2) return validRef({ workflow: parts[0], run: parts[1] })
  if (parts.length === 1) {
    const hits = (await runRefs(ws)).filter(r => r.run === parts[0])
    if (hits.length === 1) return hits[0]
    if (!hits.length) throw new RequestError(404, `no run "${text}" in this project (see: agdev core run list)`)
    throw new RequestError(409, `run "${text}" exists for several workflows (${hits.map(runKey).join(', ')}); use <workflow>/<run>`)
  }
  throw new RequestError(400, `"${text}" is not a run reference; use <workflow>/<run>`)
}

function validRef(r: RunRef): RunRef {
  if (!ID_PATTERN.test(r.workflow)) throw new RequestError(400, `workflow id "${r.workflow}" is invalid`)
  if (!RUN_ID.test(r.run)) throw new RequestError(400, `run id "${r.run}" must match ${RUN_ID.source}`)
  return r
}

// ---- the full view of one run ----------------------------------------------------

async function related(ws: Workspace, ref: RunRef): Promise<RelatedRun> {
  try {
    const r = await readRun(ws, ref)
    if (r.record) return { ref: runKey(ref), execution: r.record.execution.state, seq: r.record.seq }
    return { ref: runKey(ref), problem: r.problem?.code === 'missing' ? 'missing' : `${r.problem?.code ?? 'unreadable'}: ${r.problem?.message}` }
  } catch (e) {
    return { ref: runKey(ref), problem: (e as Error).message }
  }
}

// The current source of each bundled workflow, found by id: same bytes,
// changed, or gone; and whether it now lives in another file.
// Ids only (idle_cost_watch p1): validating every definition here read every peer project's published source,
// a fetch of each project's repository per run view once the discovery cache had expired.
async function compareSources(ws: Workspace, bundle: Bundle, def: DefinitionRef | undefined): Promise<SourceComparison[]> {
  const list = await ws.workflowIds()
  const out: SourceComparison[] = []
  for (const [id, e] of Object.entries(bundle.entries)) {
    const source = def?.workflows[id]?.source
    if (!e.text) { out.push({ workflow: id, status: 'unreadable', source, detail: e.problem }); continue }
    const hit = list.find(s => s.id === id)
    if (!hit) { out.push({ workflow: id, status: 'deleted', source, detail: `no workflow "${id}" in ${WORKFLOWS_DIR} now` }); continue }
    const current = await ws.readWorkflowFile(hit.file)
    // A shared workflow that cannot be made now is absent, as when the ids were found by materializing every one.
    if (hit.shared && !current.workflow) { out.push({ workflow: id, status: 'deleted', source, detail: `no workflow "${id}" in ${WORKFLOWS_DIR} now${current.problem ? ` (${current.problem.message})` : ''}` }); continue }
    const file = hit.shared ? hit.file : `${WORKFLOWS_DIR}/${hit.file}`
    out.push({ workflow: id, status: current.text === e.text ? 'same' : 'changed', source, file, renamed: !!source && source.startsWith(`${WORKFLOWS_DIR}/`) && source !== file })
  }
  return out
}

export async function runResponse(ws: Workspace, ref: RunRef, opts: { rev?: string } = {}): Promise<RunResponse> {
  const shared = ws.shared
  ws = await runSpace(ws, ref)
  const rel = runDir(ref)
  let reading: Reading
  let revInfo: RunResponse['revInfo']
  if (opts.rev) {
    const { info, rev } = await historyRev(ws, opts.rev)
    revInfo = rev
    const src = gitSource(info, rev, devdocsRel(rel))
    reading = { ...(await readFrom(src, { ...ref, project: await projectId(ws), formerly: ws.shared.reg.formerly })), files: await src.list() }
  } else {
    const r = await readRun(ws, ref)
    reading = { ...r, files: await fsSource(r.dir).list() }
  }
  const record = reading.record
  // controllable_run p1: a deleted run without run.json is shown by its summary.
  let summary: RunResponse['summary']
  if (!record && ws.copyOf?.deleted && !opts.rev) {
    const text = await readTextOrNull(join(await inside(ws.copyOf.recordRoot ?? ws.root, rel), SUMMARY_FILE)).catch(() => null)
    let committed: RunRecordSummary | null = null
    try { committed = text ? JSON.parse(text) as RunRecordSummary : null } catch { /* unreadable: the tombstone's */ }
    if (committed?.schema === SUMMARY_SCHEMA) summary = { from: 'summary.json', summary: committed }
    else if (ws.copyOf.deleted.summary) summary = { from: 'tombstone', summary: ws.copyOf.deleted.summary }
  }
  const artifacts: RunResponse['artifacts'] = []
  let predecessor: RelatedRun | undefined
  if (record && !opts.rev) {
    if (record.predecessor) predecessor = await related(ws, record.predecessor)
    const seen = new Set<string>()
    for (const a of record.artifacts) {
      if (seen.has(a.path)) continue
      seen.add(a.path)
      const abs = await inside(ws.root, a.path).catch(() => null)
      artifacts.push({ path: a.path, exists: !!abs && await stat(abs).then(() => true, () => false) })
    }
  }
  return {
    workspace: ws.reg.id, ref: runKey(ref), dir: rel, rev: revInfo?.commit, revInfo,
    record, problem: reading.problem,
    ...(record?.executor.host ? { placement: placementOf(record) } : {}),
    // ch-0012 p3: the open transfer and who holds its next move (the record carries every transfer).
    ...(record && activeTransfer(record) ? { transfer: { ...activeTransfer(record)!, next: transferNext(activeTransfer(record)!), progress: transferProgress(record, activeTransfer(record)!) } } : {}),
    ...(record && !activeTransfer(record) && lastClosedTransfer(record) ? { lastTransfer: transferProgress(record, lastClosedTransfer(record)!) } : {}),
    bundle: Object.fromEntries(Object.entries(reading.bundle.entries).map(([id, e]) => [id, { file: e.file, workflow: e.workflow, problem: e.problem, text: e.text }])),
    ...(reading.bundle.revisions ? { revisions: reading.bundle.revisions.map(r => ({ revision: r.revision, file: r.file, workflow: r.workflow, text: r.text })) } : {}),
    // The current definitions are the project workspace's (p9).
    sources: opts.rev ? [] : await compareSources(shared, reading.bundle, record?.definition),
    place: ws.copyOf ? { kind: 'run-copy', branch: record?.storage?.branch ?? null } : { kind: 'project' },
    ...(ws.copyOf?.deleted ? { deleted: { at: ws.copyOf.deleted.at, by: ws.copyOf.deleted.by, why: ws.copyOf.deleted.why, state: ws.copyOf.deleted.state, cancelled: ws.copyOf.deleted.cancelled } } : {}),
    ...(summary ? { summary } : {}),
    files: reading.files ?? [], predecessor, artifacts,
    ...(record ? { catalog: catalogOf(record, reading.bundle) } : {}),
    ...(record && !opts.rev && (record.input.references?.length || record.inputs || record.outputs) ? { shares: await (await import('./shareProbe.ts')).withinBudget((await import('./shares.ts')).availability(record).catch(() => undefined), () => undefined) } : {}),
  }
}

// A history reference (server/devdocs.ts resolveRev) in this workspace.
export async function historyRev(ws: Workspace, ref: string): Promise<{ info: DevdocsInfo; rev: DevdocsRev }> {
  const info = await ws.devdocs()
  try {
    return { info, rev: await resolveRev(ws.root, info, ref) }
  } catch (e) {
    if (e instanceof RevError) throw new RequestError(404, e.message)
    throw e
  }
}

// A top-level file of the run folder, or an artifact the run records. Text only.
export async function readRunFile(ws: Workspace, ref: RunRef, path: string, opts: { rev?: string } = {}): Promise<{ path: string; text: string }> {
  ws = await runSpace(ws, ref)
  const rel = runDir(ref)
  const r = opts.rev ? await runResponse(ws, ref, opts) : await readRun(ws, ref)
  const own = !path.includes('/') && path !== RUN_FILE && path !== '.' && path !== '..' ? `${rel}/${path}` : null
  const normalized = normalizeRepoPath(path)
  const recorded = r.record?.artifacts.some(a => a.path === normalized) ? normalized : null
  // controllable_run p4: a deleted run without run.json lists no artifacts; its committed
  // documents (nested ones too, e.g. presentations/p1/review.md) are read by their run-relative path.
  const kept = !own && !recorded && !r.record && ws.copyOf?.deleted && normalized && normalized !== '.' && committedUnder('documents', normalized, null) ? `${rel}/${normalized}` : null
  const target = own ?? recorded ?? kept
  if (!target) throw new RequestError(404, `"${path}" is neither a file of ${runKey(ref)} nor an artifact it records`)
  if (opts.rev) {
    // Only devdocs content belongs to this commit. Never fall back to a
    // working-tree artifact, including files in another repository.
    if (!target.startsWith('devdocs/')) throw new RequestError(404, `${target} is outside devdocs; a history view reads devdocs only. Open the current run to read it`)
    const { info, rev } = await historyRev(ws, opts.rev)
    const size = await blobSizeAt(info, rev, devdocsRel(target))
    if (size === null) throw new RequestError(404, `${target} does not exist as a file in this commit`)
    if (size > MAX_READ) throw new RequestError(413, `${target} is larger than ${MAX_READ} bytes; open it in Git`)
    const content = await showAt(info, rev, devdocsRel(target))
    if (content === null) throw new RequestError(404, `${target} could not be read from this commit`)
    return { path: target, text: content }
  }
  const abs = await inside(ws.root, target)
  const s = await stat(abs).catch(() => null)
  if (!s?.isFile()) throw new RequestError(404, `${target} does not exist`)
  if (s.size > MAX_READ) throw new RequestError(413, `${target} is larger than ${MAX_READ} bytes; open it in the editor`)
  return { path: target, text: await readFile(abs, 'utf8') }
}

// ---- creation --------------------------------------------------------------------

// big_long_task p3: an accepted manifest and its bytes (server/manifests.ts resolveManifest, carried).
export interface GivenManifest { ref: import('./manifests.ts').ManifestRef; text: string }
// agdev_core_redesign p12: the profile a creator chose for one run: its name, and the delegation UID that carried
// it. Who chose it and when are the creating operation's (run.create by/at), or the dispatch's when it carried them.
export interface RunProfileRequest { name: string; via?: string; by?: string; at?: string }
export interface CreateRunOptions {
  workflow: string // id or file name in devdocs/workflows
  name?: string // run id; default the next run-NNN
  input:
    // The run's request (user_catalog p3): a person's words, or what an agent wrote.
    | { from: 'person'; text: string; author: string; recordedBy?: string; source?: SourceRef; attachments?: PinnedAttachment[]; manifest?: GivenManifest; handedBackFrom?: string; workflowChosen?: false; assignment?: RunAssignment; runProfile?: RunProfileRequest; cycle?: import('../shared/cycle.ts').RunCycle }
    | { from: 'agent'; text: string; requester: string; entrustedBy: EntrustRef; onBehalfOf?: string; original?: string; source?: SourceRef; attachments?: PinnedAttachment[]; manifest?: GivenManifest; handedBackFrom?: string; assignment?: RunAssignment; runProfile?: RunProfileRequest; cycle?: import('../shared/cycle.ts').RunCycle }
  // The agent identity. With `host`, the run is performed as the
  // definition's execution.agent (or as the host itself when none is
  // declared) and the host is recorded beside it (p6).
  executor: Executor | { host: string; node?: string }
  plan?: string
  predecessor?: RunRef
  // The idempotency key of the input (a submission, a delegation item, a peer request), carried by
  // run.create; findRunByReceipt finds the run again after a crash.
  receipt?: string
  // The operating area whose node catalog the run is given (p7/ex1): every
  // entrance passes it; the snapshot is frozen into the run folder.
  area?: string
  // p9: the run's own working copy (server/runspace.ts) the run folder is
  // written into, and the storage it records. The definition is still read
  // from the project workspace `ws`, as the person sees and edits it.
  into?: Workspace
  storage?: RunStorage
  // p18: created as a conversation's standing conductor (docs/runs.md *Standing runs*).
  standing?: { conversation: string; replaces?: string }
  // improve_wfrun p1: with Gitea access, a run in its own copy follows the
  // project's published source — its default branch now, or the root commit
  // `rev` names (a delegation's dispatched revision) — for both its
  // definition and its code. Without access the workspace's files are used
  // and the record says so.
  access?: AccessContext
  rev?: string
  // A trial of editing content (improve_wfrun p1): the workspace file's exact
  // bytes (checked against `sha256` when given: what the person saw) as the
  // definition, on the published code. Uncommitted project code is never
  // part of it. `draft` (p20): a saved draft revision's bytes instead of the
  // workspace's; the checkout is not read at all.
  trial?: { file: string; sha256?: string; draft?: { id: string; revision: number; author: string; text: string } }
  // Set by createRunInCopy: the bundle already read and where it came from.
  bundle?: SourceBundle
  definitionSource?: DefinitionSource
  definitionWs?: Workspace
  // doer p1: the execution method, resolved before the copy is made (server/methods.ts).
  method?: { ref: import('../shared/method.ts').MethodRef; text?: string }
  by: string
  via: string
  now?: Date
}

export interface CreatedRun { ref: RunRef; dir: string; record: RunRecord; files: string[] }
// A challenge attached to the input, with the text of its file at the
// attached commit (challenge p1): written into the run folder as given.
// A challenge with its revision's text, or a message file by occurrence
// (p19: its bytes stay on the share).
// A cited braindump (user_catalog p4) with the file the run is given: what
// it is, its text at the cited commit, its review then, the projects
// grounded on it (server/catalog.ts citedText).
export type PinnedAttachment = (import('../shared/intake.ts').ChallengeAttachmentRef & { text: string }) | (import('../shared/intake.ts').BraindumpAttachmentRef & { text: string }) | import('../shared/intake.ts').FileAttachmentRef

// The next run-<slug>-NNN (update_from_parent p2): past every run of this installation recorded, held by a
// copy or named by a run branch (p9). Called under the workspace's allocation lock.
async function nextRunId(ws: Workspace, workflow: string): Promise<string> {
  const project = await projectId(ws.shared)
  const runs = project ? await usedRuns(ws.shared, project, workflow) : new Set((await runRefs(ws, workflow)).map(r => r.run))
  return nextRunName(runs, installationSlug())
}

function validEntrust(e: EntrustRef): EntrustRef {
  if (e.kind === 'run') { const r = validRunRef(e, 'entrustedBy'); return { kind: 'run', ...r, ...(e.node ? { node: e.node } : {}), ...(typeof e.project === 'string' && e.project ? { project: e.project } : {}) } }
  if (e.kind === 'file') {
    const p = normalizeRepoPath(e.path)
    if (!p || p === '.') throw new RequestError(400, `entrustedBy file "${e.path}" must be a project-relative path`)
    return { kind: 'file', path: p }
  }
  if (e.kind === 'note' && e.text.trim()) return { kind: 'note', text: e.text.trim() }
  // p10: a child created from a delegation's request (WFE's direct delivery or the agdev link builds it).
  if (e.kind === 'delegation' && e.delegation && e.parent && ['project', 'workflow', 'run', 'creation', 'node'].every(k => typeof (e.parent as Record<string, unknown>)[k] === 'string' && (e.parent as Record<string, string>)[k])) {
    return { kind: 'delegation', delegation: e.delegation, parent: { project: e.parent.project, workflow: e.parent.workflow, run: e.parent.run, creation: e.parent.creation, node: e.parent.node }, accepts: e.accepts === 'parent' ? 'parent' : 'person', ...(e.peer && typeof e.peer.instance === 'string' && typeof e.peer.request === 'string' ? { peer: { instance: e.peer.instance, request: e.peer.request } } : {}) }
  }
  throw new RequestError(400, 'entrustedBy must be a run, a project file, a note or a delegation')
}

// Validates the source workflow and returns its saved bytes.
type SourceBundle = { root: string; files: Record<string, { source: string; text: string; workflow: Workflow }>; warnings: string[] }
async function sourceBundle(ws: Workspace, workflow: string): Promise<SourceBundle> {
  // general_workflow p1: a shared workflow is resolved from the catalog as it is now.
  const sw = await import('./sharedWorkflows.ts')
  const shared = await sw.readShared({ maxAgeMs: 0 })
  const { list } = await ws.workflowSummaries()
  const find = (name: string) => list.find(s => s.id === name) ?? list.find(s => s.file === name || s.file === `${name}.yaml` || s.file === `${name}.yml`)
  const s = find(workflow)
  if (!s?.id) throw new RequestError(404, `no workflow "${workflow}" in ${WORKFLOWS_DIR} (by id or file name)${s?.problem ? `: ${s.problem.message}` : ''}${shared.state !== 'ok' ? `; the shared workflows are unavailable: ${shared.problem}` : ''}`)
  const r = await ws.workflowResponse(s.file)
  if (!r.workflow || r.text === null) throw new RequestError(409, `${s.file} cannot be read: ${r.problem?.message}`)
  const errors = r.issues.filter(i => i.severity === 'error')
  if (errors.length) throw new RequestError(409, `${s.file} has validation errors; a run needs a valid definition (agdev core validate ${s.id})`, errors)
  const warnings = r.issues.map(i => `${s.id}: ${i.code}: ${i.message}`)
  // general_workflow p2: an own file with fragment positions is frozen expanded (the
  // run follows the fragment's nodes at the revision it was made with).
  let text = r.text
  if (!s.shared && Object.values(r.workflow.nodes).some(n => n.fragment && !n.fragment.position)) {
    const { newWorkflowText } = await import('./yamlDoc.ts')
    const used = [...new Map(Object.values(r.workflow.nodes).filter(n => n.fragment).map(n => [n.fragment!.at, `${n.fragment!.id} r${n.fragment!.revision} at ${n.fragment!.at}${specializedLine(n.fragment!.specialized)}`])).values()]
    text = newWorkflowText(r.workflow).replace(/^#[^\n]*\n/, `# ${WORKFLOWS_DIR}/${s.file} with the catalog's fragments expanded (${used.join('; ')}).\n`)
  }
  return { root: s.id, files: { [s.id]: { source: s.shared ? s.file : `${WORKFLOWS_DIR}/${s.file}`, text, workflow: r.workflow } }, warnings }
}

// general_workflow p3: what a position specialized, in one line.
export const specializedLine = (s?: { with?: string[]; replace?: string[]; omit?: string[] }) => s ? ` (${[s.with?.length ? `own texts: ${s.with.join(', ')}` : '', s.replace?.length ? `own: ${s.replace.join(', ')}` : '', s.omit?.length ? `omitted: ${s.omit.join(', ')}` : ''].filter(Boolean).join('; ')})` : ''
const fragmentsOf = (w: Workflow) => [...new Map(Object.values(w.nodes).filter(n => n.fragment && !n.fragment.position).map(n => [n.fragment!.at, { id: n.fragment!.id, revision: n.fragment!.revision, at: n.fragment!.at, ...(n.fragment!.specialized ?? {}) }])).values()]

async function definitionRef(root: string, files: Record<string, { source: string; text: string; workflow: Workflow }>, warnings: string[]): Promise<DefinitionRef> {
  const workflows: Record<string, BundleEntry> = {}
  for (const [id, f] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const states = await approvalStates(f.workflow)
    workflows[id] = {
      file: `${DEFINITION_DIR}/${id}.yaml`, source: f.source, sha256: sha256(f.text),
      definitionDigest: await semanticDigest('definition', f.workflow),
      approvals: { intent: states.intent.status, definition: states.definition.status },
      ...(f.workflow.shared && f.source.startsWith('shared:') ? { shared: { ...f.workflow.shared } } : {}),
      ...(fragmentsOf(f.workflow).length ? { fragments: fragmentsOf(f.workflow) } : {}),
    }
  }
  return { root, workflows, warnings }
}

async function repoContext(ws: Workspace, files: Record<string, { workflow: Workflow }>): Promise<{ repositories: RepoContext[] }> {
  const bound = new Set(['.'])
  for (const f of Object.values(files)) for (const b of Object.values(f.workflow.repositories)) { const p = normalizeRepoPath(b.path); if (p) bound.add(p) }
  if (ws.copyOf?.copyless) return { repositories: [] } // controllable_run p2: no tree, no repository state
  const repos = await ws.repositories()
  return {
    repositories: repos.filter(r => bound.has(r.path)).map(r => ({ path: r.path, head: r.head ?? null, branch: r.branch ?? null, dirty: r.initialized ? r.dirty : null })),
  }
}

// Writes a new run folder. The folder is created exclusively: an existing run
// is refused and left as it is. run.json is written last.
async function writeRun(ws: Workspace, ref: RunRef, files: Record<string, string>, record: RunRecord): Promise<CreatedRun> {
  const rel = runDir(ref)
  const root = ws.copyOf?.recordRoot ?? ws.root // the durable record of a run in a copy (improve_wfrun p2)
  const runs = await inside(root, `${RUNS_DIR}/${ref.workflow}`)
  await mkdir(runs, { recursive: true })
  const dir = await inside(root, rel)
  try {
    await mkdir(dir)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new RequestError(409, `run ${runKey(ref)} already exists (${rel}); nothing was changed. Choose another --name or omit it for the next number.`)
    throw e
  }
  await mkdir(join(dir, DEFINITION_DIR))
  const written: string[] = []
  for (const [name, text] of Object.entries(files)) {
    if (name.includes('/')) await mkdir(join(dir, name.slice(0, name.lastIndexOf('/'))), { recursive: true })
    await writeFile(join(dir, name), text, { flag: 'wx' })
    written.push(`${rel}/${name}`)
  }
  await atomicWrite(join(dir, RUN_FILE), `${JSON.stringify(record, null, 2)}\n`)
  written.push(`${rel}/${RUN_FILE}`)
  return { ref, dir: rel, record, files: written }
}

function inputOf(o: CreateRunOptions['input']): { input: RunInput; files: Record<string, string> } {
  // p19: a message of files alone is the person's words as they were.
  if (!o.text.trim() && !o.attachments?.some(a => a.kind === 'file')) throw new RequestError(400, 'the request text is empty')
  if (o.from === 'person') {
    if (!o.author?.trim()) throw new RequestError(400, 'a person\'s request needs its author: the person whose words it holds (--author)')
    // expo p1 ex3: the person is the installation's; the spelling given is kept beside it.
    const who = asThePerson(o.author)
    const input: RunInput = { kind: 'request', from: 'person', file: 'request.md', author: who.name ?? o.author.trim(), ...(who.given ? { givenAs: { author: who.given } } : {}) }
    if (o.recordedBy?.trim() && o.recordedBy.trim() !== input.author && o.recordedBy.trim() !== who.given) input.recordedBy = o.recordedBy.trim()
    if (o.source) input.source = o.source
    input.sha256 = sha256(o.text) // what a request-sourced adjustment binds to (p7/ex1)
    withReferences(input, o.text)
    const files: Record<string, string> = { 'request.md': o.text }
    withAttachments(input, files, o.attachments)
    withManifest(input, files, o.manifest)
    withAssignment(input, o.assignment)
    withRunProfile(input, o.runProfile)
    withCycle(input, o.cycle)
    if (o.handedBackFrom) input.handedBackFrom = o.handedBackFrom
    if (o.workflowChosen === false) input.workflowChosen = false
    return { input, files }
  }
  if (!o.requester?.trim()) throw new RequestError(400, 'an agent\'s request needs its requester: the agent that wrote it (--requester)')
  const input: RunInput = { kind: 'request', from: 'agent', file: 'request.md', requester: o.requester.trim(), entrustedBy: validEntrust(o.entrustedBy), sha256: sha256(o.text) }
  if (o.onBehalfOf?.trim()) {
    const who = asThePerson(o.onBehalfOf, [input.requester])
    input.onBehalfOf = who.name ?? o.onBehalfOf.trim()
    if (who.given) input.givenAs = { onBehalfOf: who.given }
  }
  if (o.source) input.source = o.source // where the request was said (shared/intake.ts SourceRef)
  const files: Record<string, string> = { 'request.md': o.text }
  if (o.original !== undefined) { input.original = 'original-input.md'; files['original-input.md'] = o.original }
  withReferences(input, o.text)
  withAttachments(input, files, o.attachments)
  withManifest(input, files, o.manifest)
  withAssignment(input, o.assignment)
  withRunProfile(input, o.runProfile)
  withCycle(input, o.cycle)
  if (o.handedBackFrom) input.handedBackFrom = o.handedBackFrom
  return { input, files }
}

// ultracheap_task p1 (docs/assignments.md): the task's profile assignment, checked and frozen with the request.
function withAssignment(input: RunInput, a: RunAssignment | undefined) {
  if (!a) return
  try { input.assignment = validAssignment(a) } catch (e) { throw new RequestError(400, (e as Error).message) }
}

// agdev_core_redesign p12: the run's own profile choice, checked; createRecord names who and when.
function withRunProfile(input: RunInput, c: RunProfileRequest | undefined) {
  if (!c) return
  try { input.runProfile = { name: validRunProfileName(c.name), by: c.by ?? '', at: c.at ?? '', ...(c.via ? { via: c.via } : {}) } } catch (e) { throw new RequestError(400, (e as Error).message, { code: 'run-profile-invalid' }) }
}
// The name a creation asks for (checked), or null.
export function requestedRunProfile(input: CreateRunOptions['input']): string | null {
  if (!input.runProfile) return null
  try { return validRunProfileName(input.runProfile.name) } catch (e) { throw new RequestError(400, (e as Error).message, { code: 'run-profile-invalid' }) }
}
// A run found again by its receipt is that request's only when it carries the same choice.
export function sameRunProfile(rec: Pick<RunRecord, 'input' | 'workflow' | 'run'>, incoming: string | null, what: string): void {
  const why = runProfileConflict(rec.input.runProfile?.name, incoming, `${what} (run ${rec.workflow}/${rec.run})`)
  if (why) throw new RequestError(409, why, { code: 'run-profile-conflict' })
}

// ch-0012 p1: the worker a creation requires (the request's --node), or null when the defaults place it.
export function requestedNode(o: Pick<CreateRunOptions, 'executor'>): string | null {
  return 'host' in o.executor ? o.executor.node || null : null
}
// A run found again by its receipt is that request's only when it requires the same worker (absence included).
export function samePlacement(rec: Pick<RunRecord, 'input' | 'executor' | 'workflow' | 'run'>, incoming: string | null, what: string): void {
  const saved = rec.input.placement?.node ?? (rec.executor.placed === 'request' ? rec.executor.node ?? null : null)
  const why = placementConflict(saved, incoming, `${what} (run ${rec.workflow}/${rec.run})`)
  if (why) throw new RequestError(409, why, { code: 'placement-conflict' })
}

// situation_aware_workflow p1 (docs/cycles.md): the cycle context, checked and frozen with the request. It names the
// manifest version the run is given, so a run with a cycle context carries that manifest.
function withCycle(input: RunInput, c: import('../shared/cycle.ts').RunCycle | undefined) {
  if (!c) return
  let v: import('../shared/cycle.ts').RunCycle
  try { v = validCycle(c) } catch (e) { throw new RequestError(400, (e as Error).message) }
  const m = input.manifest
  if (!m || `${m.manifest ?? m.conversation}@v${m.version}` !== v.manifest) throw new RequestError(409, `the cycle context names ${v.manifest}, but the run is given ${m ? `${m.manifest ?? m.conversation}@v${m.version}` : 'no manifest'}; a cycle is requested with its pinned manifest (--manifest ${v.manifest})`, { code: 'cycle-manifest' })
  input.cycle = v
}

// The accepted manifest (big_long_task p3): its bytes in the run folder,
// checked against the version's hash, and the reference in the input.
function withManifest(input: RunInput, files: Record<string, string>, m: GivenManifest | undefined) {
  if (!m) return
  if (sha256(m.text) !== m.ref.sha256) throw new RequestError(409, `manifest ${m.ref.manifest ?? m.ref.conversation}@v${m.ref.version}: its text is not the accepted version (hash differs)`)
  files[m.ref.file] = m.text
  input.manifest = m.ref
}

// What the words carried (challenge p1, docs/challenges.md): each attached
// challenge's file as it was at its commit, in the run folder, and the
// pinned reference in the input. A later edit of the challenge never changes
// what this run was given; the current revision is a separate read.
function withAttachments(input: RunInput, files: Record<string, string>, attachments: PinnedAttachment[] | undefined) {
  if (!attachments?.length) return
  const seen = new Set<string>()
  input.attachments = []
  for (const a of attachments) {
    if (a.kind === 'file') {
      // Each occurrence once, by its identity; never by name or bytes.
      const f = fileAttachmentOf(a as unknown as Record<string, unknown>, `attachment ${a.id}`)
      if (seen.has(f.id)) continue
      seen.add(f.id)
      input.attachments.push(f)
      continue
    }
    if (a.kind === 'braindump') {
      if (!isBraindumpId(a.id.replace(/^cluster:/, '')) || !/^[0-9a-f]{40,64}$/.test(a.commit)) throw new RequestError(400, `attachment ${a.id}@${a.commit} is not a cited braindump`)
      const file = citedFile(a)
      if (seen.has(file)) continue
      seen.add(file)
      files[file] = a.text
      input.attachments.push({ kind: 'braindump', id: a.id, commit: a.commit, title: a.title, sha256: a.sha256, file })
      continue
    }
    if (a.kind !== 'challenge' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(a.id) || !/^[0-9a-f]{40,64}$/.test(a.commit)) throw new RequestError(400, `attachment ${a.id}@${a.commit} is not a pinned challenge`)
    if (sha256(a.text) !== a.sha256) throw new RequestError(409, `attachment ${a.id}@${a.commit.slice(0, 12)}: its text is not the revision named (hash differs)`)
    const file = `attachments/${a.id}@${a.commit.slice(0, 12)}.md`
    if (seen.has(file)) continue
    seen.add(file)
    files[file] = a.text
    input.attachments.push({ kind: 'challenge', id: a.id, commit: a.commit, title: a.title, sha256: a.sha256, file })
  }
}

// The shared-area references the person wrote (project_migration p6): taken
// from the words themselves, so every entrance — a request, the editor, a
// conversation, a delegation — records them without a form.
function withReferences(input: RunInput, text: string) {
  const refs = refsIn(text)
  if (refs.length) input.references = refs
}

// A run created in the project workspace without a name (an IDE agent's
// `agdev core run create`) takes its number under the same allocation lock as
// requests, so the two never take one number twice.
export async function createRun(ws: Workspace, o: CreateRunOptions): Promise<CreatedRun> {
  if (!o.into && !o.name) return allocating(ws, () => createRunUnlocked(ws, o))
  return createRunUnlocked(ws, o)
}

// A run the execution host performs (p9, docs/storage.md): everything that
// can refuse the request is checked first, then the run's own working copy
// is reserved and made, and the run folder is written into it. The same
// receipt finds the same run (and finishes a creation that was interrupted).
export async function createRunInCopy(ws: Workspace, o: CreateRunOptions & { receipt: string }, env: Record<string, string> = {}): Promise<CreatedRun & { existing?: boolean }> {
  ws = ws.shared
  const project = await projectId(ws)
  if (!project) throw new RequestError(409, 'project.yaml cannot be read, so the run cannot name its project; fix project.yaml first (agdev core status)')
  inputOf(o.input)
  const runProfile = requestedRunProfile(o.input)
  if (o.access?.gitea) return createPublished(ws, project, o, env)
  if (o.trial) throw new RequestError(409, 'a trial runs the editing definition on the published code, and this host has no published source (no Gitea)', { code: 'trial-unavailable' })
  const info = await ws.devdocs()
  if (info.problem) throw new RequestError(409, `${info.problem.message}; nothing was created. ${info.problem.fix ?? ''}`.trim())
  const src = await sourceBundle(ws, o.workflow)
  const compiled = compile(src.files[src.root].workflow)
  if (!compiled.ok) throw new RequestError(422, `${src.root} cannot be executed: ${compiled.message}. Nothing was written.`, { code: compiled.code })
  // An unknown execution node is refused before the copy is made (p7).
  if ('host' in o.executor && o.area) {
    const { chooseNode, loadWorkers } = await import('./workers.ts')
    chooseNode(loadWorkers(o.area), { request: o.executor.node, workflow: src.files[src.root].workflow, project: (await ws.readProject().catch(() => ({ project: undefined }))).project })
  }
  const method = await (await import('./methods.ts')).resolveMethod({ ctx: o.access ?? null, area: o.area ?? null, project, workflow: src.files[src.root].workflow })
  const copyless = copylessOf(src.files[src.root].workflow)
  if (copyless) await refuseRemote(o, src.files[src.root].workflow, ws)
  const { copy, workspace: into } = await prepareCopy(ws, { project, workflow: src.root, name: o.name, receipt: o.receipt, copyless, runProfile }, env)
  const have = await readRun(into, copy.ref)
  if (have.record) sameRunProfile(have.record, runProfile, `request ${o.receipt}`)
  if (have.record) samePlacement(have.record, requestedNode(o), `request ${o.receipt}`)
  if (have.record) return { ref: copy.ref, dir: runDir(copy.ref), record: have.record, files: [], existing: true }
  return createRunUnlocked(ws, { ...o, workflow: src.root, name: copy.ref.run, into, storage: copyless ? undefined : storageOf(copy.manifest!), bundle: src, method, definitionSource: await workspaceSource(ws, 'no published source is configured here (no Gitea)') })
}

// controllable_run p2: a run without a working copy is performed by a local worker of this
// coordinator; the worker protocol materializes a run from its branches, which it has none of.
async function refuseRemote(o: CreateRunOptions, workflow: Workflow, defWs: Workspace) {
  if (!('host' in o.executor) || !o.area) return
  const { chooseNode, isLocalNode, loadWorkers } = await import('./workers.ts')
  const cfg = loadWorkers(o.area)
  const pick = chooseNode(cfg, { request: o.executor.node, workflow, project: (await defWs.readProject().catch(() => ({ project: undefined }))).project })
  if (pick.node && cfg.workers[pick.node] && !isLocalNode(cfg, pick.node)) throw new RequestError(409, `${workflow.id} declares execution.copy: none, and its runs are placed on ${pick.node}, a remote worker: a run without a working copy is performed by a local worker of this coordinator only. Nothing was created.`, { code: 'copyless-remote' })
}

// A run of the published workflow (improve_wfrun p1): the source is resolved
// once, to a root commit, and both the definition and the copy are read at
// it. The same receipt keeps the revision its copy was reserved with, so a
// retried request never mixes a later definition with earlier code.
async function createPublished(ws: Workspace, project: string, o: CreateRunOptions & { receipt: string; access?: AccessContext }, env: Record<string, string>): Promise<CreatedRun & { existing?: boolean }> {
  const { publishedWorkspace } = await import('./published.ts')
  const prior = await copyByReceipt(ws, o.receipt)
  const frozen = prior?.manifest?.source?.commit
  if (prior?.manifest && !frozen) throw new RequestError(409, `the request ${o.receipt} already reserved ${runKey(prior.ref)} from the workspace; it is finished from there or not at all`, { code: 'source-changed' })
  const pub = await publishedWorkspace(o.access!, ws.reg, frozen ? { rev: frozen } : o.rev ? { rev: o.rev } : { fresh: true })
  const info = await pub.devdocs()
  if (info.problem) throw new RequestError(409, `${project}@${pub.source.commit.slice(0, 10)}: ${info.problem.message}; nothing was created.`)
  const draft = o.trial?.draft
  const src = await sourceBundle(draft ? pub.overlaid(o.trial!.file, draft.text) : o.trial ? ws : pub, o.trial?.file ?? o.workflow)
  const trialText = o.trial ? Object.values(src.files)[0].text : null
  if (o.trial?.sha256 && sha256(trialText!) !== o.trial.sha256) throw new RequestError(409, `${src.files[src.root].source} changed since it was shown (sha256 ${sha256(trialText!).slice(0, 12)}, not ${o.trial.sha256.slice(0, 12)}); look at it again and retry`, { code: 'definition-conflict' })
  const workflow = src.files[src.root].workflow
  const compiled = compile(workflow)
  if (!compiled.ok) throw new RequestError(422, `${src.root} cannot be executed: ${compiled.message}. Nothing was written.`, { code: compiled.code })
  if ('host' in o.executor && o.area) {
    const { chooseNode, loadWorkers } = await import('./workers.ts')
    chooseNode(loadWorkers(o.area), { request: o.executor.node, workflow, project: (await pub.readProject()).project })
  }
  const method = await (await import('./methods.ts')).resolveMethod({ ctx: o.access ?? null, area: o.area ?? null, project, workflow })
  // update_from_parent p1: the followed repositories the project records are brought to their home's head first (best effort).
  if (o.access?.gitea) await (await import('./summon.ts')).followForProject({ registryFile: o.access.registryFile, area: o.access.area, gitea: o.access.gitea as import('./gitea.ts').Gitea }, ws.root).catch(() => null)
  // controllable_run p2: a workflow declared without a working copy gets none (docs/storage.md *Runs without a copy*).
  const copyless = copylessOf(workflow) && !prior?.manifest?.repositories.length
  if (copyless) await refuseRemote(o, workflow, pub)
  const { copy, workspace: into } = await prepareCopy(ws, { project, workflow: src.root, name: o.name, receipt: o.receipt, published: { ctx: o.access!, source: pub.source }, copyless, runProfile: requestedRunProfile(o.input) }, env)
  const have = await readRun(into, copy.ref)
  if (have.record) sameRunProfile(have.record, requestedRunProfile(o.input), `request ${o.receipt}`)
  if (have.record) samePlacement(have.record, requestedNode(o), `request ${o.receipt}`)
  if (have.record) return { ref: copy.ref, dir: runDir(copy.ref), record: have.record, files: [], existing: true }
  // Every repository the definition binds is in the copy.
  for (const b of Object.values(workflow.repositories)) {
    const path = normalizeRepoPath(b.path)
    const r = copy.manifest!.repositories.find(x => x.path === path)
    if (path && path !== '.' && r && !r.initialized) throw new RequestError(409, `${src.root} binds ${path}, which the published revision ${pub.source.commit.slice(0, 10)} pins but cannot be read here: ${r.problem ?? 'not available'}`, { code: 'source-repository' })
  }
  const s = pub.source
  let definitionSource: DefinitionSource = { kind: 'published', project: s.project, selector: s.selector, repository: s.repository, branch: s.branch, commit: s.commit, definitions: s.definitions, fetch: { state: s.fetch.state, at: s.fetch.at } }
  if (o.trial) {
    const w = draft ? null : await workspaceSource(ws, 'trial')
    definitionSource = { kind: 'trial', workspace: ws.reg.id, file: src.files[src.root].source, sha256: sha256(trialText!), head: w?.kind === 'workspace' ? w.head ?? null : null, dirty: w?.kind === 'workspace' && !!w.dirty, baseline: { project: s.project, repository: s.repository, branch: s.branch, commit: s.commit }, ...(draft ? { draft: { id: draft.id, revision: draft.revision, author: draft.author } } : {}) }
  }
  return createRunUnlocked(ws, { ...o, workflow: src.root, name: copy.ref.run, into, storage: copy.manifest!.copy === 'none' ? undefined : storageOf(copy.manifest!), bundle: src, method, definitionWs: pub, definitionSource })
}

// A workspace's files as a definition source, said as such.
async function workspaceSource(ws: Workspace, reason: string): Promise<DefinitionSource> {
  const head = await git(ws.root, ['rev-parse', '-q', '--verify', 'HEAD'])
  const branch = await git(ws.root, ['symbolic-ref', '-q', '--short', 'HEAD'])
  const dirty = await git(ws.root, ['status', '--porcelain=v1', '--', WORKFLOWS_DIR])
  return { kind: 'workspace', workspace: ws.reg.id, reason, head: head.code === 0 ? head.stdout.trim() : null, branch: branch.code === 0 ? branch.stdout.trim() : null, dirty: dirty.stdout.trim() !== '' }
}

async function createRunUnlocked(ws: Workspace, o: CreateRunOptions): Promise<CreatedRun> {
  const host = 'host' in o.executor ? o.executor.host : undefined
  const node = o.executor.node
  if (!host && !(o.executor as Executor).name?.trim()) throw new RequestError(400, 'the executor is required (--executor <name>): who performs the run')
  const { input, files } = inputOf(o.input)
  const dest = o.into ?? ws
  // A named run that exists is refused first, whatever the definition's state.
  if (o.name && ID_PATTERN.test(o.workflow) && await stat(await inside(dest.root, runDir({ workflow: o.workflow, run: o.name }))).then(() => true, () => false)) {
    throw new RequestError(409, `run ${o.workflow}/${o.name} already exists (${runDir({ workflow: o.workflow, run: o.name })}); nothing was changed. Choose another --name or omit it for the next number.`)
  }
  const project = await projectId(ws)
  if (!project) throw new RequestError(409, 'project.yaml cannot be read, so the run cannot name its project; fix project.yaml first (agdev core status)')
  const defWs = o.definitionWs ?? ws
  const info = await defWs.devdocs()
  if (info.problem) throw new RequestError(409, `${info.problem.message}; nothing was created. ${info.problem.fix ?? ''}`.trim())
  const src = o.bundle ?? await sourceBundle(ws, o.workflow)
  const ref = validRef({ workflow: src.root, run: o.name ?? await nextRunId(ws, src.root) })
  if (o.predecessor) validRunRef(o.predecessor, 'predecessor')
  const definition = await definitionRef(src.root, src.files, src.warnings)
  definition.source = o.definitionSource ?? await workspaceSource(ws, 'created in the workspace (agdev core run create)')
  // doer p1: the execution method, frozen beside the workflow (docs/execution-methods.md).
  const method = o.method ?? await (await import('./methods.ts')).resolveMethod({ ctx: o.access ?? null, area: o.area ?? null, project, workflow: src.files[src.root].workflow })
  definition.method = method.ref
  // controllable_run p1: what the run leaves in the repository, frozen with the definition.
  // p4: workflow, then project.yaml (at the definition's source), then the installation's record.json.
  const installed = await (await import('./runrecord.ts')).loadRecordDefault(o.area)
  if (installed.problem) throw new RequestError(409, `the installation's default record mode cannot be read: ${installed.problem}. Nothing was created.`, { code: 'record-default' })
  const resolved = resolveRecordMode({ workflow: src.files[src.root].workflow, project: (await defWs.readProject().catch(() => ({ project: undefined }))).project, installation: installed.mode })
  definition.record = resolved.mode
  definition.recordFrom = resolved.from
  if (dest.copyOf?.copyless) definition.copy = 'none'
  if (method.text !== undefined) files[method.ref.file!] = method.text
  const context: { repositories: RepoContext[]; catalog?: CatalogContext } = await repoContext(dest, src.files)
  let pinned: CatalogSnapshot | null = null
  if (o.area) {
    const { snapshotForRun } = await import('./nodeCatalog.ts')
    const snap = await snapshotForRun(o.area)
    if (snap.state === 'supplied') {
      pinned = snap.snapshot
      files[CATALOG_SNAPSHOT] = snap.text
      context.catalog = { state: 'supplied', file: CATALOG_SNAPSHOT, sha256: snap.sha256, generation: snap.snapshot.generation, templates: snap.snapshot.templates.length, ...(snap.snapshot.source?.kind === 'catalog' ? { commit: snap.snapshot.source.commit, repository: snap.snapshot.source.repository } : {}), ...(snap.snapshot.source?.kind === 'cluster' ? { provider: 'cluster' as const, commit: snap.snapshot.source.commit, repository: snap.snapshot.source.repository, branch: snap.snapshot.source.branch, ...(snap.stale ? { stale: true } : {}) } : {}) }
    } else context.catalog = { state: 'unavailable', problem: snap.problem }
  }
  // use_braindump_more p4: compiled with the vocabulary pinned beside the policy in
  // the snapshot (WFE's default when the catalog was unavailable).
  const compiled = compile(src.files[src.root].workflow, snapshotVocabulary(pinned))
  if (!compiled.ok) throw new RequestError(422, `${src.root} cannot be executed: ${compiled.message}. Nothing was written.`, { code: compiled.code })
  definition.effective = compiled.graph
  const graph: RunGraph = { nodes: compiled.graph.nodes, edges: compiled.graph.edges }
  const agent = src.files[src.root].workflow.execution.agent
  // The execution node (project_migration p7): chosen once, at creation, for
  // a run an execution host performs in an area with workers.
  // The worker lane (p8) is frozen beside it; the default lane is not recorded.
  let chosen = node
  let lane: string | undefined
  let placed: Executor['placed']
  if (host && o.area) {
    const { chooseLane, chooseNode, loadWorkers } = await import('./workers.ts')
    const project = (await defWs.readProject().catch(() => ({ project: undefined }))).project
    const pick = chooseNode(loadWorkers(o.area), { request: node, workflow: src.files[src.root].workflow, project })
    chosen = pick.node; placed = pick.from
    const l = chooseLane({ workflow: src.files[src.root].workflow, project })
    if (l !== DEFAULT_LANE) lane = l
  }
  const executor: Executor = host ? { name: agent || host, backend: null, host, ...(chosen ? { node: chosen } : {}), ...(lane ? { lane } : {}), ...(placed ? { placed } : {}) } : o.executor as Executor
  const record = createRecord(project, ref, input, { ...o, executor }, definition, context, graph, o.receipt, o.storage)
  for (const [id, f] of Object.entries(src.files)) files[`${DEFINITION_DIR}/${id}.yaml`] = f.text
  if (o.plan !== undefined) files['plan.md'] = o.plan
  return writeRun(dest, ref, files, record)
}

function createRecord(project: string, ref: RunRef, input: RunInput, o: Pick<CreateRunOptions, 'predecessor' | 'by' | 'via' | 'now' | 'standing'> & { executor: Executor }, definition: DefinitionRef, context: RunState['context'], graph: RunGraph, receipt?: string, storage?: RunStorage): RunRecord {
  const executor: Executor = { name: o.executor.name.trim(), backend: o.executor.backend?.trim() || null, ...(o.executor.host ? { host: o.executor.host } : {}), ...(o.executor.node ? { node: o.executor.node } : {}), ...(o.executor.lane ? { lane: o.executor.lane } : {}), ...(o.executor.placed ? { placed: o.executor.placed } : {}) }
  const at = (o.now ?? new Date()).toISOString()
  // agdev_core_redesign p12: the run's own choice is attributed to the creating operation.
  if (input.runProfile) input = { ...input, runProfile: { name: input.runProfile.name, by: input.runProfile.by || o.by, at: input.runProfile.at || at, ...(input.runProfile.via ? { via: input.runProfile.via } : {}) } }
  // ch-0012 p1: the request's required worker, frozen with its provenance (a delegation's child: its UID).
  if (executor.placed === 'request' && executor.node) input = { ...input, placement: { node: executor.node, by: o.by || 'unknown', at, ...(input.entrustedBy?.kind === 'delegation' ? { via: input.entrustedBy.delegation } : {}) } }
  try {
    return operate(null, {
      op: 'run.create', project, workflow: ref.workflow, run: ref.run, input, executor, predecessor: o.predecessor ?? null,
      definition, context, nodes: Object.keys(graph.nodes).sort(), ...(receipt ? { receipt } : {}), ...(storage ? { storage } : {}), ...(o.standing ? { standing: o.standing } : {}),
    }, { at, by: o.by, via: o.via, graph })
  } catch (e) {
    if (e instanceof RunError) throw new RequestError(e.code === 'delegate-unsupported' ? 422 : 400, e.message, { code: e.code })
    throw e
  }
}

// The run a creation with this receipt made, if any (p6). A request applied
// twice — after a crash between creating the run and recording that it was
// created — finds its run instead of making a second one.
export async function findRunByReceipt(ws: Workspace, workflow: string, receipt: string): Promise<RunRef | null> {
  for (const ref of await runRefs(ws, workflow)) {
    const space = await runSpace(ws, ref).catch(() => null)
    if (!space) continue
    const text = await readTextOrNull(join(await inside(space.copyOf?.recordRoot ?? space.root, runDir(ref)), RUN_FILE))
    if (!text?.includes(receipt)) continue
    try {
      const first = (JSON.parse(text) as { history?: { op?: string; receipt?: string }[] }).history?.[0]
      if (first?.op === 'run.create' && first.receipt === receipt) return ref
    } catch { /* an unreadable record is not this one */ }
  }
  return null
}

// ---- operations ------------------------------------------------------------------

// advice (fix5): an agent's or a person's operation, evaluated for
// reminders before it is written (server/reminders.ts); absent for WFE's own.
export interface OpContext { by?: string; via: string; expectSeq?: number; now?: Date; advice?: Advice }

async function assertReady(space: Workspace, ref: RunRef) {
  const state = (await readCopy(space.shared, ref))?.manifest?.state
  if (state && state !== 'ready') throw new RequestError(409, `run ${runKey(ref)}: its working copy is ${state}`, { code: 'run-copy' })
}

async function writeRecord(dir: string, record: RunRecord) {
  await atomicWrite(join(dir, RUN_FILE), `${JSON.stringify(record, null, 2)}\n`)
}

function nextQuestionId(record: RunRecord): string {
  let n = Object.keys(record.questions).length + 1
  while (`q${n}` in record.questions) n++
  return `q${n}`
}

// Applies one operation to a run and writes it: read, version check,
// transition and atomic replacement under the run's cross-process lock
// (server/lock.ts), so the CLI, the service and the executor never lose
// each other's records. A retransmission (same receipt) changes nothing.
export async function runOp(ws: Workspace, ref: RunRef, input: OpInput & EntryMeta, ctx: OpContext): Promise<{ record: RunRecord; ref: RunRef; duplicate?: boolean }> {
  if (input.op === 'run.create') throw new RequestError(400, 'runs are created with create, not as an operation')
  ws = await runSpace(ws, ref)
  if (ws.copyOf?.deleted) throw (await import('./runspace.ts')).deletedError(ref, ws.copyOf.deleted)
  const file = join(await inside(ws.copyOf?.recordRoot ?? ws.root, runDir(ref)), RUN_FILE)
  try {
    return await withLock(file, async () => {
      // A write takes the run's lock on the durable folder, wherever it was
      // spelled; the tree's link is repaired here if something replaced it,
      // and an attempt begins only in a ready copy (a deletion holds this
      // same lock when it decides).
      if (ws.copyOf?.recordRoot && !ws.copyOf.treeless) await linkRecord(ws.root, ref, ws.copyOf.owner!)
      if (input.op === 'attempt.begin' && ws.copyOf) await treeSpace(ws.copyOf.shared, ref).then(s => assertReady(s, ref))
      return runOpLocked(ws, ref, input, ctx)
    }, { what: `run ${runKey(ref)}` })
  } catch (e) {
    if ((e as Error).name === 'LockTimeout' || (e as Error).constructor?.name === 'LockTimeout') throw new RequestError(409, (e as Error).message)
    throw e
  }
}

export async function runOpLocked(ws: Workspace, ref: RunRef, input: OpInput & EntryMeta, ctx: OpContext): Promise<{ record: RunRecord; ref: RunRef; duplicate?: boolean }> {
  const { record, graph, dir, bundle } = await usableRun(ws, ref)
  // doer p2: every executor entry carries its attempt's id, node.cancel included (new entries only:
  // run-008's cancels were written without one and replay as they were).
  // fixes/ch0010 p2: a managed process is stopped by its own run's attempt or a person, never by another run's attempt
  // (checked for new entries only: earlier stops replay as they were recorded).
  if (input.op === 'process.stop' && input.operator) throw new RequestError(403, `managed process ${(input as { process?: string }).process} belongs to run ${runKey(ref)}; an attempt of ${input.operator.run} cannot stop it. It ends with its run, its node or its deadline, or by a stop from this run's attempt or a person. Nothing was recorded`, { code: 'process-authority' })
  if (input.op === 'node.cancel' && !input.attempt && !input.operator && record.control.attempt && ctx.by === record.executor.name) throw new RequestError(409, `attempt ${record.control.attempt.id} is executing this run; its cancel carries its id (WFE_ATTEMPT)`, { code: 'attempt-required' })
  // fixes/stall p1: a delivered item retried under its receipt is resolved before today's checks (a scope proposal
  // replaced, a question closed since): the same payload is the recorded entry; another payload is refused.
  const seen = input.receipt ? record.history.find(h => h.receipt === input.receipt) : undefined
  if (seen && DELIVERED_OPS.has(input.op)) {
    // fixes/stall p3: a structured scope decision retried is the same choice on the same binding (WFE completed the
    // recorded one: who decided, the rendered words); another choice under the receipt is refused.
    const sq = seen.op === 'question.answer' && input.op === 'question.answer' && (seen as { scope?: ScopeDecisionRecord }).scope ? record.questions[(seen as { question: string }).question]?.scope : undefined
    if (sq) {
      const was = (seen as unknown as { scope: ScopeDecisionRecord }).scope
      let same = false
      try { const n = normalizeChoice(sq, (input as { scope?: ScopeChoiceInput }).scope ?? {}, 'the retry'); same = (input as { question: string }).question === (seen as { question: string }).question && sameChoice(was, { ...n, digest: sq.digest, event: sq.event }) } catch { same = false }
      if (!same) throw new RequestError(409, `receipt ${input.receipt} already recorded another scope decision at seq ${seen.seq} (approve ${was.approve.length}, decline ${was.decline.length}); nothing was recorded`, { code: 'receipt-conflict', seq: seen.seq })
      return { record, ref, duplicate: true }
    }
    if (seen.op !== input.op || stableItem(seen) !== stableItem(input)) throw new RequestError(409, `receipt ${input.receipt} already recorded ${seen.op} at seq ${seen.seq} with other content; nothing was recorded`, { code: 'receipt-conflict', seq: seen.seq })
    return { record, ref, duplicate: true }
  }
  const prepared = await prepareOp(ws, ref, record, graph, input)
  // fixes/stall p3: a scope-bound question is settled by one structured decision, completed here with who decided
  // and on what authority (from the route, never from the caller's words); a question asked before p3 whose binding
  // is only the proposal file's inference cannot be settled: the publisher asks again with a bound proposal.
  if (prepared.op.op === 'question.answer') await scopeAnswerRoute(ws, ref, record, prepared.op as never, ctx)
  // The bound proposal's immutable copy, written with the question that binds it (content-addressed: never replaced).
  if (prepared.evidence) await writeEvidence(dir, prepared.evidence)
  ctx = personBy(prepared.op, ctx, record)
  const next = applyOp(record, prepared, graph, ctx)
  if (next === record) return { record, ref, duplicate: true }
  // Reminders (fix5): a completion, a question; evaluated on what this
  // write would record, before it is written.
  const op = prepared.op
  const boundary: Boundary | null = op.op === 'node.complete' ? { kind: 'complete', node: op.node }
    : op.op === 'question.ask' ? { kind: 'ask', node: op.node ?? null, to: op.to, presents: op.presentation !== undefined || op.output !== undefined || !!op.subject?.length }
      : null
  if (boundary && ctx.advice) {
    const passed = await adviseOrRefuse(ws, ctx.advice, boundary, { record, after: next, graph, authored: activeDefinition(record, bundle).workflow, catalog: catalogOf(record, bundle) }).catch(e => { if (ctx.advice?.yes) return []; throw e })
    // doer p1: what --yes continued past stays in the record.
    if (passed.length) (next.history[next.history.length - 1] as { passed?: string[] }).passed = [...new Set(passed.map(r => r.code))]
  }
  await writeRecord(dir, next)
  if (CONDITION_AFTER.has(op.op)) return { record: await evaluateConditions(ws, ref, dir).catch(() => null) ?? next, ref }
  return { record: next, ref }
}

// fixes/stall p1: what makes a delivered item the same item, whoever retries it: the words, whose they are, the
// question and the delegation's identity; not when it was sent (`source.at`), who carried it or the recorded
// spelling of a person (`givenAs`).
const DELIVERED_OPS = new Set(['question.answer', 'instruction.receive', 'correction.receive', 'process.register', 'process.result', 'process.take-up', 'transfer.request', 'transfer.withdraw', 'transfer.publish', 'transfer.refuse', 'transfer.resolve']) // ch-0012 p3: a transfer's receipt is bound to its payload // fixes/stall p5: a launch's reservation, a worker's result, a collection
function stableItem(x: unknown): string {
  const o = { ...(x as Record<string, unknown>) }
  const given = (o.givenAs ?? {}) as Record<string, string>
  for (const k of ['seq', 'at', 'by', 'via', 'change', 'drops', 'givenAs', 'passed', 'attempt', 'operator', 'receipt']) delete o[k]
  for (const [k, v] of Object.entries(given)) if (k in o) o[k] = v // compare as the caller spelled it
  if (o.source && typeof o.source === 'object') { const { at: _at, ...rest } = o.source as Record<string, unknown>; o.source = rest }
  if (typeof o.from === 'string') o.from = o.from.trim()
  return canonicalJson(o)
}

// fixes/stall p3 (docs/external-publication.md *One bound choice*): the evidence file is written once; an existing
// one must be the same proposal.
async function writeEvidence(dir: string, ev: NonNullable<PreparedOp['evidence']>): Promise<void> {
  const file = join(dir, ev.name)
  const was = await readTextOrNull(file)
  if (was !== null) {
    let same = false
    try { same = proposalDigest(JSON.parse(was)) === ev.digest } catch { same = false }
    if (!same) throw new RequestError(409, `${ev.name} exists with other content; evidence is never replaced`, { code: 'scope-evidence-conflict' })
    return
  }
  await atomicWrite(file, ev.text)
}
// The bound proposal's evidence as recorded (the question's own run, or the child's for a relayed binding).
export async function scopeEvidence(ws: Workspace, ref: RunRef, b: ScopeBinding): Promise<{ proposal: import('../shared/scopeChoice.ts').ScopeProposalDoc } | { problem: string }> {
  let raw: unknown
  try { raw = JSON.parse((await readRunFile(ws, ref, b.evidence)).text) } catch (e) { return { problem: `${b.evidence} of ${runKey(ref)} cannot be read (${(e as Error).message.slice(0, 160)})` } }
  try {
    const p = checkProposal(raw, b.evidence)
    if (p.digest !== b.digest) return { problem: `${b.evidence} is ${p.digest}, the question is bound to ${b.digest}` }
    return { proposal: p }
  } catch (e) { return { problem: (e as Error).message } }
}
// The route's part of a structured decision: who decided and on what authority, from the route.
//   browser (Catalog, a run page): the installation's person          authority person
//   cli or service without an attempt (the owner, Omni Agent)        authority operator
//   a delegation's delivery (direct or over a peer link)               as the parent recorded and checked it
//   an agent's attempt                                                 refused: a person's decision is relayed
async function scopeAnswerRoute(ws: Workspace, ref: RunRef, record: RunRecord, op: Extract<OpInput, { op: 'question.answer' }> & EntryMeta, ctx: OpContext): Promise<void> {
  const q = record.questions[op.question]
  const by = ctx.by?.trim() || record.executor.name
  if (!q) return
  const where = `${op.question} of ${runKey(ref)}`
  if (!q.scope) {
    if (op.scope !== undefined) throw new RequestError(422, `${where} is not bound to a scope proposal; it takes an answer in words`, { code: 'shape' })
    if (!record.artifacts.some(a => a.path.endsWith('/scope-proposal.json'))) return
    const { boundProposal } = await import('./publicationFacts.ts')
    const b = await boundProposal(ws, ref, record, op.question)
    if (b.state !== 'none') throw new RequestError(409, `${where} asks about a scope proposal but was asked before fixes/stall p3: its binding cannot be proved. Nothing was recorded; the publisher withdraws it and asks again with --scope-proposal (agdev core run ask … --scope-proposal scope-proposal.json)`, { code: 'scope-binding-legacy' })
    return
  }
  const choice = (op.scope ?? null) as (ScopeChoiceInput & Partial<ScopeDecisionRecord>) | null
  if (!choice) throw new RequestError(409, `${where} asks for a choice on scope proposal ${q.scope.version}: words cannot approve or decline it. Nothing was recorded. Answer with a structured choice: agdev core run answer ${ref.workflow}/${ref.run} ${op.question} --scope approve-all|decline-all|select --version ${q.scope.version} --digest ${q.scope.digest} --event ${q.scope.event}, or on the Catalog page`, { code: 'scope-answer-required', version: q.scope.version, digest: q.scope.digest, event: q.scope.event, keys: q.scope.keys })
  if (q.withdrawn) throw new RequestError(409, `${where} was withdrawn (${q.withdrawn.reason}); its proposal is retired`, { code: 'scope-question-retired' })
  let n: ReturnType<typeof normalizeChoice>
  try { n = normalizeChoice(q.scope, choice, where) } catch (e) { if (e instanceof ScopeChoiceError) throw new RequestError(409, `${e.message}. Nothing was recorded.`, { code: e.code, version: q.scope.version, digest: q.scope.digest, event: q.scope.event, keys: q.scope.keys, ...e.detail }); throw e }
  const w = q.answers.at(-1)
  if (w) {
    const same = !!w.scope && sameChoice(w.scope, { ...n, digest: q.scope.digest, event: q.scope.event })
    throw new RequestError(409, `${where} already has its scope decision (by ${w.scope?.decider ?? w.from} at ${w.at})${same ? ', the same as this one' : w.scope ? `: approve ${w.scope.approve.length}, decline ${w.scope.decline.length}` : ''}; one decision stands, nothing was added`, { code: 'scope-answered', same, version: q.scope.version, winner: { decider: w.scope?.decider ?? w.from, at: w.at, via: w.via, mode: w.scope?.mode ?? null } })
  }
  if (!q.scope.origin) {
    const ev = await scopeEvidence(ws, ref, q.scope)
    if ('problem' in ev) throw new RequestError(409, `${where} is bound to scope proposal ${q.scope.version} whose evidence is missing: ${ev.problem}. Nothing was recorded; the publisher asks again with a readable proposal`, { code: 'scope-evidence-unavailable' })
  }
  let decider: string, authority: ScopeDecisionRecord['authority'], transmitter: string
  if (op.delegation) {
    if (!choice.decider || !choice.authority || typeof choice.authority.kind !== 'string') throw new RequestError(409, `${where}: a delegated scope decision carries its decider and authority`, { code: 'scope-authority-insufficient' })
    decider = choice.decider; authority = choice.authority; transmitter = choice.transmitter ?? by
  } else if (op.attempt || op.operator) {
    throw new RequestError(409, `${where}: an agent's attempt does not decide publication scope. Nothing was recorded; ${q.to} decides (the Catalog page, or agdev core run answer … --scope by the owner)`, { code: 'scope-authority-insufficient' })
  } else if (ctx.via === 'browser') {
    const who = asThePerson(by, [record.executor?.name, record.input?.requester])
    decider = who.name ?? by; authority = { kind: 'person', ref: decider }; transmitter = `browser:${by}`
  } else {
    // Omni Agent acts at the owner's terminal with the owner's authority; a project's agent does not.
    if (ctx.by && isAgentName(ctx.by, [record.executor?.name]) && !/^omni/i.test(ctx.by)) throw new RequestError(409, `${where}: ${ctx.by} is an agent; an agent does not decide publication scope`, { code: 'scope-authority-insufficient' })
    decider = (op.from ?? '').trim() || by; authority = { kind: 'operator', ref: by }; transmitter = `${ctx.via ?? 'cli'}:${by}`
  }
  const rec: ScopeDecisionRecord = { ...n, version: q.scope.version, digest: q.scope.digest, event: q.scope.event, decider, authority, transmitter }
  op.scope = rec
  op.text = renderScopeAnswer(rec)
  op.ifOpen = true
}

// situation_aware_workflow p1 (docs/cycles.md): after an entry that can make a review node reachable (a completion,
// a cancellation dropping a predecessor, an adjustment inserting a fragment), WFE evaluates the machine condition of
// every review node that is now ready and has none recorded, once, under the same lock. A skip completes the node
// with its reason and evidence so the successors are runnable; a required review is left to the ordinary round.
const CONDITION_AFTER = new Set(['node.complete', 'node.cancel', 'node.fail', 'run.adjust', 'run.record-done', 'review.cleanup', 'cycle.reserve', 'attempt.begin', 'run.resume', 'presentation.register'])
async function evaluateConditions(ws: Workspace, ref: RunRef, dir: string): Promise<RunRecord | null> {
  let { record, graph } = await usableRun(ws, ref)
  let changed = false
  for (let guard = 0; guard < 20; guard++) {
    const due = readiness(record.nodes, graph, record.drops).ready.filter(id => graph.nodes[id]?.type === 'review' && !record.nodes[id]?.disposition
      && (graph.nodes[id].expectations ?? []).some(x => x.key === 'conditional' && x.condition === 'routine-review')
      && !Object.values(record.reviews ?? {}).some(r => r.node === id))
    if (!due.length) break
    const id = due[0]
    const d = routineReview(record)
    const preds = graph.edges.filter(e => e.to === id).map(e => e.from)
    const checks = preds.map(p => record.nodes[p]?.outcome?.text ? `the agent's check (${p}): ${record.nodes[p]!.outcome!.text.slice(0, 600)}` : null).filter((x): x is string => !!x)
    const results = Object.values(record.presentations ?? {}).map(p => `result ${p.id} "${p.title}" (${p.state}): ${p.folder}`)
    const op = { op: 'review.condition', node: id, outcome: d.outcome, condition: d.condition, reason: d.reason, evidence: [...d.evidence, ...results, ...checks], basis: d.basis } as unknown as OpInput & EntryMeta
    record = applyOp(record, { op }, graph, { by: 'wfe', via: 'condition' })
    changed = true
  }
  // situation_aware_workflow p3 (docs/cycles.md *Review obligation*): the person's review of what a one-off run
  // delivers, recorded once when it is first established, so it outlives the review node.
  if (!record.cancelled && !record.ended) {
    const isPerson = (n: string | undefined) => !!n && !!thePerson() && !isAgentName(n, [record.executor?.name])
    const due = reviewObligationDue(record as never, graph as never, thePerson(), isPerson)
    if (due) {
      const op = { op: 'delivery.require', obligation: `o${Object.keys(record.obligations ?? {}).length + 1}`, ...due } as unknown as OpInput & EntryMeta
      record = applyOp(record, { op }, graph, { by: 'wfe', via: 'obligation' })
      changed = true
    }
  }
  if (!changed) return null
  await writeRecord(dir, record)
  return record
}

// agdev_philosophy p7: why an incorporate ack is refused while a review round
// of the run is undecided (null: it is not).
export function undecidedReviewProblem(record: RunRecord, ref: RunRef, op: { response: string; instructions?: string[]; notReview?: string }): string | null {
  if (op.response !== 'incorporate' || op.notReview?.trim()) return null
  const undecided = Object.values(record.reviews ?? {}).filter(r => !r.decision && r.state !== 'cancelled')
  for (const id of op.instructions ?? []) {
    const ins = record.instructions?.[id]
    const open = ins ? undecided.filter(r => r.prepared.at <= ins.at) : []
    if (open.length) return `instruction ${id} arrived while ${open.map(r => `${r.id} (on ${r.node}, ${r.state})`).join(', ')} awaits ${open[0].reviewer ?? 'the person'}'s review. It is likely their answer to the review. If they accept the work, record their approval first: agdev core review approve ${ref.workflow}/${ref.run} ${open[0].id} --because instruction:${id} (then acknowledge and do what else they asked after the review node). If they want it changed, record their requested changes first: agdev core review request-changes ${ref.workflow}/${ref.run} ${open[0].id} --feedback "<their words>" --because instruction:${id}; then acknowledge, do the work and prepare a new round (--previous ${open[0].id}). If it does not concern the review, acknowledge with --not-review "<why>".`
  }
  return null
}

// expo p1 ex3: the fields that name a person (a question's addressee, an
// answer's or instruction's giver, a hand-off's receiver, a reviewer) are the
// installation's person whatever the spelling given; the spelling is kept in
// the entry (`givenAs`). Agents' names (the run's executor and requester, a
// project) stay as given.
function personFields(op: OpInput & EntryMeta, record: RunRecord): void {
  const agents = [record.executor?.name, record.input?.requester]
  const field = (o: Record<string, unknown>, k: string) => {
    if (typeof o[k] !== 'string') return
    const who = asThePerson(o[k] as string, agents)
    if (!who.given || !who.name) return
    o[k] = who.name
    op.givenAs = { ...(op.givenAs ?? {}), [k]: who.given }
  }
  const o = op as unknown as Record<string, unknown>
  if (op.op === 'question.ask' || op.op === 'run.handoff') field(o, 'to')
  else if (op.op === 'question.answer' || op.op === 'instruction.receive') field(o, 'from')
  else if (op.op === 'review.prepare') field(o, 'reviewer')
}

// The person's own acts from a page (Start review, a decision) are recorded as
// the installation's person: a browser no longer names itself (expo p1 ex3).
function personBy(op: OpInput & EntryMeta, ctx: OpContext, record: RunRecord): OpContext {
  if (!(op.op === 'review.start' || op.op === 'review.decide') || op.attempt || op.operator) return ctx
  const who = asThePerson(ctx.by, [record.executor?.name, record.input?.requester])
  if (!who.name || who.name === ctx.by) return ctx
  if (who.given) op.givenAs = { ...(op.givenAs ?? {}), by: who.given }
  return { ...ctx, by: who.name }
}
// The file layer of one operation: what the reducer is given is checked on
// disk here (documents, presentations, deliverables) and recorded as
// evidence; the reducer checks the evidence, never the files.
interface PreparedOp { op: OpInput & EntryMeta; docProblem?: string; evidence?: { name: string; text: string; digest: string } }
async function prepareOp(ws: Workspace, ref: RunRef, record: RunRecord, graph: RunGraph, input: OpInput & EntryMeta): Promise<PreparedOp> {
  const op = structuredClone(input) as OpInput & EntryMeta
  personFields(op, record)
  // A review node is the person's (docs/reviews.md): no agent starts, waits on
  // or completes it. Refused for new entries only, so records written before
  // still replay. Check the work first on an agent review node before it.
  if ((op.op === 'node.start' || op.op === 'node.wait' || op.op === 'node.complete') && graph.nodes[op.node]?.type === 'review')
    throw new RequestError(422, `"${op.node}" is a human review node: no agent ${op.op.slice(5)}s it. Hand the work to the person with agdev core review prepare ${ref.workflow}/${ref.run} ${op.node} --summary "<what was done, what to check>" --subject <presentation>…; WFE then records the person's start, decision and cleanup and completes the node. Your own check of the work belongs on a node before it (e.g. agent-review).`, { code: 'review-node' })
  if (op.op === 'question.ask' && !op.question) op.question = nextQuestionId(record)
  // An instruction taken into the work while a review round is still
  // undecided (agdev_philosophy p7, docs/reviews.md "Feedback given as an
  // instruction"): the person spoke about the work instead of reviewing it.
  // The round is decided first with their words, or the ack says why it does
  // not concern it; otherwise the rework is presented to nobody. New entries
  // only, so records written before still replay.
  if (op.op === 'instruction.ack') { const p = undecidedReviewProblem(record, ref, op); if (p) throw new RequestError(409, p, { code: 'review-undecided' }) }
  if (op.op === 'expectation.assess' && op.claims) {
    op.evidence = (await checkedEvidence(ws, record, op.claims)).evidence
    delete op.claims
  }
  if (op.op === 'artifact.attach' || (op.op === 'node.complete' && op.artifacts)) {
    for (const p of op.op === 'artifact.attach' ? [op.path] : op.artifacts ?? []) {
      const n = normalizeRepoPath(p)
      if (n && n !== '.') await inside(ws.root, n) // bounds, before anything is written
    }
  }
  // A documentation step's document is checked here, on disk, and recorded
  // as evidence; the reducer checks the evidence, never the file.
  let docProblem: string | undefined
  const planAsked = op.op === 'question.ask' && op.plan ? Object.values(graph.nodes).find(n => n.step?.kind === 'plan')?.step : undefined
  const step = planAsked ?? ((op.op === 'node.complete' || op.op === 'question.ask') && op.node ? graph.nodes[op.node]?.step : undefined)
  if (op.op === 'node.complete' || op.op === 'question.ask') delete op.document // never taken from the caller
  if (op.op === 'question.ask' && op.adjustment) {
    // A proposed adjustment (p7): the proposal file, by hash.
    const checked = await checkRunFile(ws, ref, `${DEFINITION_DIR}/proposals/${op.adjustment}.yaml`)
    if ('problem' in checked) throw new RequestError(422, `asking about adjustment ${op.adjustment}: ${checked.problem}`, { code: 'document-missing' })
    ;(op as { document?: DocumentEvidence }).document = checked
  } else if (step && (op.op === 'node.complete' || step.kind === 'plan')) {
    const checked = await checkDocument(ws, ref, step)
    if ('problem' in checked) docProblem = checked.problem
    else (op as { document?: DocumentEvidence }).document = checked
  }
  // Deliverables a result-confirmation question presents, and their state
  // when a decision is recorded from it: checked here, on disk (p6).
  if (op.op === 'question.ask') {
    delete op.subject
    if ((op.presentation !== undefined || op.output !== undefined) && op.subjects?.length) throw new RequestError(400, 'a question presents a presentation and/or an output, or loose files (--subject), not both')
    if (op.presentation !== undefined) {
      // A presentation's files, as they are on disk now (p7); the reducer
      // compares them with the registered manifest.
      const p = record.presentations?.[op.presentation]
      if (p) op.subject = await Promise.all(p.files.map(f => checkSubject(ws, f.path)))
    } else if (op.subjects?.length) op.subject = await Promise.all(op.subjects.map(p => checkSubject(ws, p)))
    // An external output (project_migration p6): its bytes on the share are
    // verified against its manifest now, in full; the manifest file is the
    // subject that binds the answer to exactly those bytes.
    if (op.output !== undefined) {
      const o = record.outputs?.[op.output]
      if (o) {
        const { checkOutput } = await import('./shares.ts')
        const found = await checkOutput(ws, record, op.output)
        if (found.status !== 'verified') throw new RequestError(422, `output ${op.output} is ${found.status} on this host: ${found.detail}; it is presented only when its bytes match its manifest (publish again for a new revision)`, { code: found.status === 'missing' ? 'output-missing' : 'output-altered' })
        op.subject = [...(op.subject ?? []), await checkSubject(ws, o.file)]
      }
    }
    delete op.subjects
  }
  // fixes/stall p3: the scope proposal a question asks about, checked and bound here (never the caller's binding).
  let evidence: PreparedOp['evidence']
  if (op.op === 'question.ask') {
    delete op.scope
    if (op.scopeProposal !== undefined) {
      const name = String(op.scopeProposal)
      if (!/^[A-Za-z0-9_.-]+\.json$/.test(name)) throw new RequestError(400, `--scope-proposal names a JSON file in the run folder (e.g. scope-proposal.json), not ${name}`)
      let raw: unknown
      try { raw = JSON.parse((await readRunFile(ws, ref, name)).text) } catch (e) { throw new RequestError(422, `the scope proposal ${name} of ${runKey(ref)} cannot be read: ${(e as Error).message.slice(0, 200)}`, { code: 'scope-evidence-unavailable' }) }
      try {
        const p = checkProposal(raw, name)
        op.scope = bindingOf(p, 0)
        evidence = { name: evidenceName(p.digest!), text: JSON.stringify(p, null, 2) + '\n', digest: p.digest! }
      } catch (e) { if (e instanceof ScopeChoiceError) throw new RequestError(422, e.message, { code: e.code }); throw e }
      delete op.scopeProposal
    }
  }
  // fix6: a correction returns one particular completion; the run may have
  // completed again since (a stale request is refused, not applied to the
  // newer result).
  if (op.op === 'correction.receive') {
    const last = [...record.history].reverse().find(h => h.change?.execution?.[1] === 'completed')
    if (last && op.result && last.seq !== op.result.seq) throw new RequestError(409, `this run completed again at seq ${last.seq}, after the result (seq ${op.result.seq}) the correction returns; it is not applied to the newer result`, { code: 'result-superseded' })
  }
  if (op.op === 'run.decide') {
    if (op.decision === 'accepted' && ws.copyOf?.copyless) throw new RequestError(409, `run ${runKey(ref)} has no working copy by declaration (execution.copy: none); an acceptance binds to files it does not have`, { code: 'run-copy' })
    if (op.decision === 'accepted' && ws.copyOf?.treeless) throw new RequestError(409, `run ${runKey(ref)}: its working copy is missing, and an acceptance binds to its files`, { code: 'run-copy' })
    delete op.subject
    const q = op.question ? record.questions[op.question] : undefined
    if (q?.subject) op.subject = (await Promise.all(q.subject.map(d => checkSubject(ws, d.path).catch(() => null)))).filter((d): d is DocumentEvidence => !!d)
    // The output a confirmation asked about is still there as published
    // (sizes; its manifest is a hashed subject above). An accepted result is
    // never one whose bytes went missing or changed size.
    if (q?.output && op.decision === 'accepted') {
      const { checkOutput } = await import('./shares.ts')
      const found = await checkOutput(ws, record, q.output.id, { quick: true })
      if (found.status !== 'verified') throw new RequestError(422, `output ${q.output.id} that ${q.id} asked about is ${found.status} on this host: ${found.detail}; it cannot be accepted as the verified result`, { code: found.status === 'missing' ? 'output-missing' : 'output-altered' })
    }
    // What an acceptance binds to (p9): the run's copy as it is now, by tree.
    delete op.revision
    if (op.decision === 'accepted' && ws.copyOf && record.storage) {
      const { acceptedRevision, resultChanges } = await import('./integrate.ts')
      op.revision = await acceptedRevision(ws, record.storage)
      // One acceptance per result (project_migration p3/ex1): accepting what
      // the latest acceptance already binds — directly or from a confirmation
      // answer — records nothing and queues no integration. A changed result
      // (anything but the run's own records) is accepted again. A
      // retransmission of the recorded operation stays a duplicate.
      const di = record.decisions.length - 1
      const last = record.decisions[di]
      const retransmitted = !!op.receipt && record.history.some(h => h.receipt === op.receipt)
      const sameQuestion = !!op.question && record.decisions.some(d => d.confirmation?.question === op.question) // the reducer's decision-exists says it
      if (!retransmitted && !sameQuestion && last?.decision === 'accepted' && last.revision) {
        const changed = await resultChanges(ws, ref, record.storage, last.revision, op.revision)
        if (changed && !changed.length) throw new RequestError(409, `the result is already accepted (decision ${di}, by ${last.by} at ${last.at}${last.confirmation ? ` from ${last.confirmation.question}` : ''}) and has not changed since; nothing was recorded. Only a changed result is accepted again.`, { code: 'already-accepted' })
      }
    }
  }
  return { op, docProblem, evidence }
}

// The reducer's verdict on a prepared operation, as a request error.
function applyOp(record: RunRecord, { op, docProblem }: PreparedOp, graph: RunGraph, ctx: OpContext): RunRecord {
  try {
    return operate(record, op, { at: (ctx.now ?? new Date()).toISOString(), by: ctx.by?.trim() || record.executor.name, via: ctx.via, graph, expectSeq: ctx.expectSeq })
  } catch (e) {
    if (e instanceof RunError) {
      const message = e.code === 'document-missing' && docProblem ? `${op.op === 'question.ask' ? 'asking from' : 'completing'} ${(op as { node: string }).node}: ${docProblem}` : e.message
      throw new RequestError(e.code === 'outdated' ? 409 : 422, message, { code: e.code })
    }
    throw e
  }
}

// Reminders for an operation recorded elsewhere (fix5): a conversation post
// that reports a result or completes its node. Read under the run's lock;
// the post itself is the conversation's, made after this returns.
export async function adviseRun(ws: Workspace, ref: RunRef, bs: Boundary[], advice: Advice | undefined): Promise<void> {
  if (!advice || advice.yes) return
  ws = await runSpace(ws, ref)
  const file = join(await inside(ws.root, runDir(ref)), RUN_FILE)
  await withLock(file, async () => {
    const { record, graph, bundle } = await usableRun(ws, ref)
    let after = record
    const done = bs.find(b => b.kind === 'complete')
    if (done?.kind === 'complete' && record.nodes[done.node]?.state === 'running') {
      try { after = applyOp(record, { op: { op: 'node.complete', node: done.node, outcome: '(the post)' } }, graph, { by: record.executor.name, via: 'conversation' }) } catch { after = record }
    }
    if (!bs.length) return
    await adviseOrRefuse(ws, advice, bs, { record, after, graph, authored: activeDefinition(record, bundle).workflow, catalog: catalogOf(record, bundle) })
  }, { what: `run ${runKey(ref)}` })
}

// ---- adjustments (p7, docs/adjustments.md) -----------------------------------------

export interface AdjustOptions {
  text: string // the whole adjusted definition (the active revision, edited)
  reason: string
  // A request source may leave out input and hash: the file layer names the
  // run's input file and hashes it as it is on disk (p7/ex1).
  source: AdjustSource | { kind: 'request'; input?: string; sha256?: string }
  dryRun?: boolean // inspect only: the difference and every refusal, nothing written
  propose?: string // write it as definition/proposals/<name>.yaml to ask about (agreement)
  expectRevision?: string // refuse unless this revision is in force
  // At the completion of a running node (p8/ex2): the adjustment and the
  // node's completion are recorded together, in one locked write. Needed
  // when that completion would otherwise complete the run.
  completing?: { node: string; outcome: string; artifacts?: string[]; agreement?: string }
  // p18: the revision is derived under the run's lock from the record as it
  // is then (a wake decides there whether the run still rests); `skip` says
  // why nothing is adjusted. `text`, `reason` and `source` are then ignored.
  derive?: (record: RunRecord, active: { text: string; workflow: Workflow }) => { text: string; reason: string; source: AdjustSource } | { skip: string }
}
// `groups` (improve_wfnode p1), when any changed: `reordered` keeps the same
// members in another order; a `changed` group names its fields, members included.
export interface GroupsDiff { added: string[]; removed: string[]; changed: { id: string; fields: string[] }[]; reordered: string[] }
export interface AuthoredDiff { added: string[]; removed: string[]; changed: { id: string; fields: string[] }[]; restyled: string[]; groups?: GroupsDiff }
export interface AdjustResult {
  ok: boolean
  dryRun: boolean
  parent: string // the revision it was made from
  revision?: string // the revision it became (applied)
  skipped?: string // p18: a derived revision that did not apply now, and why
  proposal?: string // run-relative proposal file (propose)
  authored: AuthoredDiff // what the author changed
  graph: AdjustDiff // the effective graph's difference, generated steps included
  problems: { code: string; message: string }[]
  record?: RunRecord
  duplicate?: boolean // a retransmission (same receipt): already recorded, nothing written
  // What the change means that is easy to miss, refused or not (p8/ex2): an
  // added node nothing leads to, a node field the contract does not know.
  notes?: string[]
}

// Node fields of the contract (docs/contract.md); anything else is kept in
// the file and means nothing to a run.
const KNOWN_NODE_FIELDS = new Set(['type', 'name', 'description', 'repositories', 'workflow', 'project', 'accepts', 'confirms', 'activity', 'appearance', 'template', 'example', 'expectations', 'specializes', 'knowledge', 'fragment'])
function adjustNotes(raw: unknown, active: Workflow, next: Workflow): string[] {
  const notes: string[] = []
  const nodes = (raw && typeof raw === 'object' ? (raw as { nodes?: Record<string, unknown> }).nodes : undefined) ?? {}
  for (const [id, n] of Object.entries(nodes)) {
    if (!n || typeof n !== 'object') continue
    const unknown = Object.keys(n).filter(k => !KNOWN_NODE_FIELDS.has(k))
    if (unknown.length) notes.push(`node ${id}: ${unknown.join(', ')} ${unknown.length === 1 ? 'is not a node field' : 'are not node fields'}; it is kept in the file but means nothing to the run (dependencies are top-level edges: - {from: <node>, to: ${id}})`)
  }
  for (const id of Object.keys(next.nodes).filter(x => !(x in active.nodes))) {
    if (!next.edges.some(e => e.to === id)) notes.push(`${id} is added with no edge to it: it waits for nothing and is ready at once${Object.keys(active.nodes).length ? ` (to follow a node, add - {from: <node>, to: ${id}} under edges)` : ''}`)
  }
  return notes
}

const NODE_FIELDS = ['type', 'name', 'description', 'repositories', 'workflow', 'confirms', 'activity', 'example', 'expectations', 'specializes', 'knowledge'] as const
const GROUP_FIELDS = ['name', 'kind', 'cardinality', 'description', 'members'] as const
function groupsDiff(a: Workflow, b: Workflow): GroupsDiff | null {
  const ga = a.groups ?? {}, gb = b.groups ?? {}
  const shared = Object.keys(gb).filter(g => g in ga).sort()
  const fields = (g: string) => GROUP_FIELDS.filter(f => canonicalJson(ga[g][f]) !== canonicalJson(gb[g][f]))
  const same = (x: string[], y: string[]) => canonicalJson([...x].sort()) === canonicalJson([...y].sort())
  const d: GroupsDiff = {
    added: Object.keys(gb).filter(g => !(g in ga)).sort(),
    removed: Object.keys(ga).filter(g => !(g in gb)).sort(),
    changed: shared.filter(g => fields(g).some(f => f !== 'members' || !same(ga[g].members, gb[g].members))).map(id => ({ id, fields: fields(id) })),
    reordered: shared.filter(g => fields(g).includes('members') && same(ga[g].members, gb[g].members)),
  }
  return d.added.length || d.removed.length || d.changed.length || d.reordered.length ? d : null
}
function authoredDiff(a: Workflow, b: Workflow): AuthoredDiff {
  const fields = (x: Workflow['nodes'][string], y: Workflow['nodes'][string]) => NODE_FIELDS.filter(f => canonicalJson(x[f] ?? null) !== canonicalJson(y[f] ?? null))
  return {
    added: Object.keys(b.nodes).filter(n => !(n in a.nodes)).sort(),
    removed: Object.keys(a.nodes).filter(n => !(n in b.nodes)).sort(),
    changed: Object.keys(b.nodes).filter(n => n in a.nodes && fields(a.nodes[n], b.nodes[n]).length).sort().map(id => ({ id, fields: fields(a.nodes[id], b.nodes[id]) })),
    restyled: Object.keys(b.nodes).filter(n => n in a.nodes && canonicalJson(a.nodes[n].appearance ?? null) !== canonicalJson(b.nodes[n].appearance ?? null)).sort(),
    ...(groupsDiff(a, b) ? { groups: groupsDiff(a, b)! } : {}),
  }
}

// The active revision's authored definition and its text.
export function activeDefinition(record: RunRecord, bundle: Bundle): { text: string; workflow: Workflow } {
  const last = bundle.revisions?.at(-1)
  if (last) return { text: last.text, workflow: last.workflow }
  const root = bundle.entries[record.definition.root]
  return { text: root.text!, workflow: root.workflow! }
}

// Inspects, proposes or applies an adjustment of a run's future work, under
// the run's lock: the file-level rules here (access, authored fields of
// started work, validation), the record rules in the reducer (boundary,
// state, authorization). The revision file is written before run.json; a
// refusal removes it again.
export async function adjustRun(ws: Workspace, ref: RunRef, o: AdjustOptions, ctx: OpContext & { attempt?: string; receipt?: string }): Promise<AdjustResult> {
  ws = await runSpace(ws, ref)
  const file = join(await inside(ws.root, runDir(ref)), RUN_FILE)
  return withLock(file, async () => {
    const { record, graph, dir, bundle } = await usableRun(ws, ref)
    const parent = activeRevision(record.definition)
    const active = activeDefinition(record, bundle)
    if (o.derive && !(ctx.receipt && record.history.some(h => h.receipt === ctx.receipt))) {
      const d = o.derive(record, active)
      if ('skip' in d) return { ok: false, dryRun: !!o.dryRun, parent, authored: { added: [], removed: [], changed: [], restyled: [] }, graph: graphDiff(graph, graph), problems: [], skipped: d.skip, record }
      o = { ...o, text: d.text, reason: d.reason, source: d.source }
    }
    const problems: AdjustResult['problems'] = []
    const problem = (code: string, message: string) => problems.push({ code, message })
    const empty: AuthoredDiff = { added: [], removed: [], changed: [], restyled: [] }
    // A retransmission is answered before anything is written (no stray
    // revision file); a receipt used for another operation is refused.
    const seen = ctx.receipt ? record.history.find(h => h.receipt === ctx.receipt) : undefined
    if (seen && !o.dryRun && !o.propose) {
      if (seen.op !== 'run.adjust') throw new RequestError(409, `receipt ${ctx.receipt} already recorded ${seen.op} at seq ${seen.seq}`, { code: 'receipt-reused' })
      const rev = record.definition.revisions?.find(x => x.revision === (seen as { revision?: string }).revision)
      return { ok: true, dryRun: false, parent: rev?.parent ?? parent, revision: rev?.revision, authored: empty, graph: rev?.diff ?? graphDiff(graph, graph), problems: [], record, duplicate: true }
    }
    // The original request (p7/ex1): the run's input file, by its hash on
    // disk now; the reducer compares it with the hash recorded at creation.
    let source = o.source as AdjustSource
    if (o.source.kind === 'request') {
      const input = o.source.input ?? record.input.file
      const onDisk = await checkRunFile(ws, ref, input)
      if ('problem' in onDisk) problem('adjust-unauthorized', `the run's input ${input} cannot be read: ${onDisk.problem}`)
      else if (o.source.sha256 && o.source.sha256 !== onDisk.sha256) problem('adjust-unauthorized', `${input} on disk is not the content named (hash ${o.source.sha256.slice(0, 12)}…)`)
      source = { kind: 'request', input, sha256: 'problem' in onDisk ? '0'.repeat(64) : onDisk.sha256 }
    }
    const parsed = parseWorkflow(o.text)
    if (!parsed.ok) return { ok: false, dryRun: !!o.dryRun, parent, authored: empty, graph: graphDiff(graph, graph), problems: [{ code: 'adjust-graph', message: `the adjusted definition cannot be read: ${parsed.problem.message}` }] }
    const next = parsed.model
    if (next.id !== record.definition.root) problem('adjust-graph', `the adjusted definition is workflow "${next.id}", not "${record.definition.root}"`)
    if (o.expectRevision && o.expectRevision !== parent) problem('revision-outdated', `${parent} is in force, not ${o.expectRevision}; read the run again`)
    // One result confirmation among unfinished nodes: a correction adds a
    // new confirming talk after the completed one.
    const confirming = Object.entries(next.nodes).filter(([, n]) => n.confirms === 'result').map(([id]) => id)
    const unfinished = confirming.filter(id => record.nodes[id]?.state !== 'completed')
    // use_braindump_more p4: the run's own vocabulary, even after the parent adopted another.
    const vocabulary = snapshotVocabulary(bundle.catalog)
    for (const i of validateWorkflow(next, { vocabulary })) {
      if (i.severity !== 'error') continue
      if (i.code === 'confirms-duplicate' && unfinished.length <= 1) continue
      problem('adjust-graph', i.message)
    }
    const compiled = compile(next, vocabulary)
    if (!compiled.ok) problem('adjust-graph', compiled.message)
    const authored = authoredDiff(active.workflow, next)
    const notes = adjustNotes(parsed.doc.toJS(), active.workflow, next)
    const newGraph = compiled.ok ? { nodes: compiled.graph.nodes, edges: compiled.graph.edges, ...(compiled.graph.groups ? { groups: compiled.graph.groups } : {}) } : graph
    const gdiff = graphDiff(graph, newGraph)
    const base = { dryRun: !!o.dryRun, parent, authored, graph: gdiff, ...(notes.length ? { notes } : {}) }
    const revision = `r${(record.definition.revisions?.length ?? 0) + 2}`
    const revFile = `${DEFINITION_DIR}/${revision}/${record.definition.root}.yaml`
    const input = compiled.ok ? {
      op: 'run.adjust' as const, revision, parent, file: revFile, sha256: sha256(o.text), definitionDigest: await semanticDigest('definition', next), effective: compiled.graph,
      reason: o.reason, source, ...(o.completing ? { completing: o.completing.node } : {}), ...(ctx.attempt ? { attempt: ctx.attempt } : {}), ...(ctx.receipt ? { receipt: ctx.receipt } : {}),
    } : null
    // The completion that goes with it (p8/ex2), its own receipt derived.
    const completion = o.completing ? {
      op: 'node.complete' as const, node: o.completing.node, outcome: o.completing.outcome, artifacts: o.completing.artifacts ?? [], ...(o.completing.agreement ? { agreement: o.completing.agreement } : {}),
      ...(ctx.attempt ? { attempt: ctx.attempt } : {}), ...(ctx.receipt ? { receipt: `${ctx.receipt}/complete` } : {}),
    } : null
    // The record's own rules, tried on a copy, so an inspection lists them too.
    const both = async (): Promise<RunRecord> => {
      const adjusted = applyOp(record, { op: structuredClone(input!) }, graph, ctx)
      if (!completion) return adjusted
      const g2 = graphOfState(adjusted) ?? graph
      return applyOp(adjusted, await prepareOp(ws, ref, adjusted, g2, completion), g2, { ...ctx, expectSeq: undefined })
    }
    let tried: RunRecord | null = null
    if (input && !o.propose) {
      try { tried = await both() } catch (e) {
        if (!(e instanceof RequestError)) throw e
        const code = (e.detail as { code?: string } | undefined)?.code ?? 'refused'
        if (!problems.some(p => p.code === code)) problem(code, e.message)
      }
    }
    if (problems.length || o.dryRun) return { ok: !problems.length, ...base, problems }
    // Reminders at the completion that goes with it (fix5), on the revised
    // record, before the revision file or the record is written.
    if (o.completing && tried && ctx.advice) await adviseOrRefuse(ws, ctx.advice, { kind: 'complete', node: o.completing.node }, { record, after: tried, graph: graphOfState(tried) ?? newGraph, authored: next, catalog: catalogOf(record, bundle) })
    if (o.propose) {
      if (!ID_PATTERN.test(o.propose)) throw new RequestError(400, `proposal name "${o.propose}" must match ${ID_PATTERN.source}`)
      const rel = `${DEFINITION_DIR}/proposals/${o.propose}.yaml`
      const asked = Object.values(record.questions).find(q => q.document?.path === `${runDir(ref)}/${rel}`)
      if (asked && asked.document!.sha256 !== sha256(o.text)) throw new RequestError(409, `${rel} was asked about in ${asked.id}; a changed proposal gets a new name`, { code: 'proposal-asked' })
      await mkdir(join(dir, DEFINITION_DIR, 'proposals'), { recursive: true })
      await atomicWrite(join(dir, rel), o.text)
      return { ok: true, ...base, proposal: rel, problems }
    }
    const abs = join(dir, revFile)
    // An unreferenced file of this revision number is a leftover of an
    // interrupted adjustment: replaced.
    await mkdir(join(dir, DEFINITION_DIR, revision), { recursive: true })
    await atomicWrite(abs, o.text)
    try {
      // One write: the adjustment and, at a completion, the completion.
      const r = await both()
      await writeRecord(dir, r)
      return { ok: true, ...base, revision, problems, record: r }
    } catch (e) {
      await rm(join(dir, DEFINITION_DIR, revision), { recursive: true, force: true })
      throw e
    }
  }, { what: `run ${runKey(ref)}` })
}

// ---- work recorded as done afterwards (fix5, docs/adjustments.md) ------------------------

export interface RecordDoneOptions {
  node?: string // the new node's id (default: the template's id, made unique)
  template?: string // a template of the run's catalog snapshot
  type?: string; name?: string; description?: string // a node without a template
  after?: string[]; before?: string[] // where it goes; it follows completed nodes only
  outcome: string
  reason: string // why it is recorded afterwards
  artifacts?: string[] // project-relative files it produced; each must exist
  commits?: { commit: string; repository?: string }[] // commits it made; each must exist
  entries?: number[] // earlier entries of this run that show it (e.g. the talk's completion)
  questions?: string[]; outputs?: string[]
  presentation?: string // an existing presentation that shows it: linked, its registration unchanged
  reported?: { started?: string; ended?: string } // the work's own times, as the recorder states them
  expectRevision?: string
}

// What a caller names as evidence, checked to exist now: files of the run's
// copy by hash, commits as full ids; the reducer checks what lies in the record.
async function checkedEvidence(ws: Workspace, record: RunRecord, o: EvidenceClaims): Promise<{ evidence: RetroEvidence[]; artifacts: string[] }> {
  const evidence: RetroEvidence[] = []
  const artifacts: string[] = []
  for (const p of o.artifacts ?? []) {
    const n = normalizeRepoPath(p)
    if (!n || n === '.') throw new RequestError(400, `artifact "${p}" must be a project-relative file`)
    const abs = await inside(ws.root, n)
    const l = await lstat(abs).catch(() => null)
    if (!l?.isFile()) throw new RequestError(422, `${n} does not exist as a file in the run's copy; evidence names what exists`, { code: 'evidence-unknown' })
    const bytes = await readFile(abs)
    artifacts.push(n)
    evidence.push({ kind: 'artifact', path: n, sha256: sha256(bytes), bytes: bytes.length })
  }
  for (const c of o.commits ?? []) {
    const repo = normalizeRepoPath(c.repository ?? '.') ?? '.'
    const r = await git(await inside(ws.root, repo), ['rev-parse', '--verify', '--quiet', `${c.commit}^{commit}`])
    if (r.code !== 0) throw new RequestError(422, `commit ${c.commit} does not exist in ${repo === '.' ? 'the run\'s copy' : repo}`, { code: 'evidence-unknown' })
    evidence.push({ kind: 'commit', repository: repo, commit: r.stdout.trim() })
  }
  for (const seq of o.entries ?? []) {
    const e = record.history[seq - 1]
    if (!e) throw new RequestError(422, `entry ${seq} is not in this run's history`, { code: 'evidence-unknown' })
    evidence.push({ kind: 'entry', seq, op: e.op })
  }
  for (const id of o.questions ?? []) evidence.push({ kind: 'question', id } as RetroEvidence)
  for (const id of o.outputs ?? []) evidence.push({ kind: 'output', id, digest: '' } as RetroEvidence)
  for (const id of o.presentations ?? []) evidence.push({ kind: 'presentation', id, revision: '' } as RetroEvidence)
  return { evidence, artifacts }
}

// Adds a node and records it as already done, in one entry under the run's
// lock: the revision file first, then run.json; a refusal removes the file.
// Nothing is started, launched, dispatched or answered.
export async function recordDone(ws: Workspace, ref: RunRef, o: RecordDoneOptions, ctx: OpContext & { attempt?: string; receipt?: string }): Promise<{ record: RunRecord; revision: string; node: string; duplicate?: boolean }> {
  ws = await runSpace(ws, ref)
  const file = join(await inside(ws.root, runDir(ref)), RUN_FILE)
  return withLock(file, async () => {
    const { record, graph, dir, bundle } = await usableRun(ws, ref)
    const seen = ctx.receipt ? record.history.find(h => h.receipt === ctx.receipt) : undefined
    if (seen) {
      if (seen.op !== 'run.record-done') throw new RequestError(409, `receipt ${ctx.receipt} already recorded ${seen.op} at seq ${seen.seq}`, { code: 'receipt-reused' })
      const d = seen as unknown as { revision: string; node: string }
      return { record, revision: d.revision, node: d.node, duplicate: true }
    }
    const parent = activeRevision(record.definition)
    if (o.expectRevision && o.expectRevision !== parent) throw new RequestError(409, `${parent} is in force, not ${o.expectRevision}; read the run again`, { code: 'revision-outdated' })
    const active = activeDefinition(record, bundle)
    const parsed = parseWorkflow(active.text)
    if (!parsed.ok) throw new RequestError(409, `the definition in force cannot be read: ${parsed.problem.message}`)
    const after = [...new Set(o.after ?? [])], before = [...new Set(o.before ?? [])]
    let next: Workflow, node: string
    if (o.template) {
      const cat = catalogOf(record, bundle)
      const t = cat.state === 'supplied' ? cat.snapshot.templates.find(x => x.id === o.template) : undefined
      if (!t) throw new RequestError(422, `the run's catalog has no template "${o.template}" (${cat.state === 'supplied' ? cat.snapshot.templates.map(x => x.id).join(', ') || 'none' : `catalog ${cat.state}`})`, { code: 'template-unknown' })
      try { ({ workflow: next, node } = instantiate(parsed.model, t, { id: o.node, after, before })) } catch (e) {
        if (e instanceof CatalogError) throw new RequestError(422, e.message, { code: e.code })
        throw e
      }
    } else {
      if (!o.type || !o.name?.trim()) throw new RequestError(400, 'without a template, give the node\'s type and name')
      node = o.node ?? ''
      if (!ID_PATTERN.test(node)) throw new RequestError(400, `node id "${node}" must match ${ID_PATTERN.source}`)
      if (node in parsed.model.nodes) throw new RequestError(422, `the run already has a node "${node}"`, { code: 'node-exists' })
      for (const n of [...after, ...before]) if (!(n in parsed.model.nodes)) throw new RequestError(422, `node "${n}" is not in the run's definition`, { code: 'node-unknown' })
      next = structuredClone(parsed.model)
      next.nodes[node] = { type: o.type, name: o.name.trim(), description: o.description?.trim() || o.name.trim(), repositories: [] }
      for (const a of after) next.edges.push({ from: a, to: node })
      for (const b of before) next.edges.push({ from: node, to: b })
    }
    const text = renderWorkflow(parsed.doc, next)
    const vocabulary = snapshotVocabulary(bundle.catalog)
    const errors = validateWorkflow(next, { vocabulary }).filter(i => i.severity === 'error')
    if (errors.length) throw new RequestError(422, `the definition with ${node} does not validate: ${errors.map(i => i.message).join('; ')}`, { code: 'adjust-graph' })
    const compiled = compile(next, vocabulary)
    if (!compiled.ok) throw new RequestError(422, compiled.message, { code: 'adjust-graph' })
    // The evidence, checked to exist now.
    const { evidence, artifacts } = await checkedEvidence(ws, record, { artifacts: o.artifacts, commits: o.commits, entries: o.entries, questions: o.questions, outputs: o.outputs, presentations: o.presentation ? [o.presentation] : [] })
    const revision = `r${(record.definition.revisions?.length ?? 0) + 2}`
    const revFile = `${DEFINITION_DIR}/${revision}/${record.definition.root}.yaml`
    const input = {
      op: 'run.record-done' as const, revision, parent, file: revFile, sha256: sha256(text), definitionDigest: await semanticDigest('definition', next), effective: compiled.graph,
      node, outcome: o.outcome, reason: o.reason, artifacts, evidence,
      ...(o.reported && (o.reported.started || o.reported.ended) ? { reported: { started: o.reported.started ?? null, ended: o.reported.ended ?? null } } : {}),
      ...(o.presentation ? { presentation: o.presentation } : {}),
      ...(ctx.attempt ? { attempt: ctx.attempt } : {}), ...(ctx.receipt ? { receipt: ctx.receipt } : {}),
    }
    const r = applyOp(record, { op: structuredClone(input) }, graph, ctx) // every record rule, before anything is written
    await mkdir(join(dir, DEFINITION_DIR, revision), { recursive: true })
    await atomicWrite(join(dir, revFile), text)
    try {
      await writeRecord(dir, r)
      return { record: r, revision, node }
    } catch (e) {
      await rm(join(dir, DEFINITION_DIR, revision), { recursive: true, force: true })
      throw e
    }
  }, { what: `run ${runKey(ref)}` })
}

// A file of the run folder (not a link out of it), by hash.
async function checkRunFile(ws: Workspace, ref: RunRef, rel: string): Promise<DocumentEvidence | { problem: string }> {
  let folder: string
  try { folder = await realpath(await inside(ws.root, runDir(ref))) } catch (e) { return { problem: (e as Error).message } }
  const abs = join(folder, rel)
  const l = await lstat(abs).catch(() => null)
  if (!l?.isFile() || l.isSymbolicLink()) return { problem: `${runDir(ref)}/${rel} is not a file; write it first (agdev core run adjust … --propose)` }
  if (!(await realpath(abs)).startsWith(folder + sep)) return { problem: `${rel} resolves outside the run folder` }
  const bytes = await readFile(abs)
  if (!bytes.length) return { problem: `${rel} is empty` }
  return { path: `${runDir(ref)}/${rel}`, sha256: sha256(bytes), bytes: bytes.length }
}

// ---- presentations (p7, docs/presentations.md) -------------------------------------

export interface RegisterOptions {
  node: string
  source: string // project-relative directory whose files are presented
  entry: string // the file to open, relative to source
  review: string // project-relative Markdown: what changed, how to use it, what to check
  title: string
  // fixes/stall p7: a native program launched on a review PC (docs/presentations.md *Native presentations*).
  // `launch` (relative to source; a macOS .app resolves to its Contents/MacOS binary) null or absent with `manual`:
  // manual launch only.
  native?: { platform: 'darwin' | 'linux' | 'windows'; launch?: string | null; args?: string[]; requires?: string[]; manual?: string }
}
const MAX_PRESENT_FILES = 2000
const MAX_PRESENT_BYTES = 200 * 1024 * 1024
// fixes/stall p7 step 1: a Godot 4.7 macOS export (universal) is 7 files and 163 MiB with one executable, no
// symbolic link and no dot-file; a native bundle gets room for real games beside it.
const MAX_NATIVE_FILES = 5000
const MAX_NATIVE_BYTES = 2048 * 1024 * 1024
const MAX_REVIEW = 64 * 1024

// The files of a directory to present: regular files only, no symbolic
// links, no dot-entries (.git, .DS_Store …), bounded in count and size.
async function presentedFiles(dir: string, native = false): Promise<string[]> {
  const out: string[] = []
  let total = 0
  const MAX_PRESENT_FILES_ = native ? MAX_NATIVE_FILES : MAX_PRESENT_FILES, MAX_PRESENT_BYTES_ = native ? MAX_NATIVE_BYTES : MAX_PRESENT_BYTES
  const walk = async (rel: string) => {
    for (const e of (await readdir(join(dir, rel), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) throw new RequestError(422, `${r} is a symbolic link; a presentation holds copies of regular files only${native ? ' (a package that needs links: register it with --manual and launch instructions instead)' : ''}`, { code: 'presentation-source' })
      if (e.isDirectory()) { await walk(r); continue }
      if (!e.isFile()) continue
      total += (await stat(join(dir, r))).size
      out.push(r)
      if (out.length > MAX_PRESENT_FILES_ || total > MAX_PRESENT_BYTES_) throw new RequestError(422, `the source has more than ${MAX_PRESENT_FILES_} files or ${MAX_PRESENT_BYTES_} bytes; present a smaller bundle${native ? ' (or register it with --manual and launch instructions)' : ''}`, { code: 'presentation-source' })
    }
  }
  await walk('')
  return out
}

// Freezes a result as presentation p<n> of the run and records it, under
// the run's lock: the files are copied into the run folder, the manifest
// written, and the registration recorded — or, if the record refuses it,
// the copy removed again. A retransmission (same receipt) changes nothing.
export async function registerPresentation(ws: Workspace, ref: RunRef, o: RegisterOptions, ctx: OpContext & { attempt?: string; receipt?: string }): Promise<{ record: RunRecord; presentation: Presentation; duplicate?: boolean }> {
  ws = await runSpace(ws, ref)
  const file = join(await inside(ws.root, runDir(ref)), RUN_FILE)
  return withLock(file, async () => {
    const { record, graph, bundle } = await usableRun(ws, ref)
    const dup = ctx.receipt ? record.history.find(h => h.receipt === ctx.receipt) : undefined
    if (dup && dup.op === 'presentation.register') return { record, presentation: record.presentations![(dup as unknown as { presentation: string }).presentation], duplicate: true }
    // Reminders (fix5) before anything is copied: where it is registered
    // from, and whether anything is planned to stop it.
    if (ctx.advice && record.nodes[o.node]?.state === 'running') await adviseOrRefuse(ws, ctx.advice, { kind: 'present', node: o.node }, { record, after: record, graph, authored: activeDefinition(record, bundle).workflow, catalog: catalogOf(record, bundle) })
    const id = `p${Object.keys(record.presentations ?? {}).length + 1}`
    const source = normalizeRepoPath(o.source)
    if (!source) throw new RequestError(400, `source "${o.source}" must be a project-relative directory`)
    const srcAbs = await inside(ws.root, source)
    const sl = await lstat(srcAbs).catch(() => null)
    if (!sl?.isDirectory()) throw new RequestError(422, `${source} is not a directory of the workspace`, { code: 'presentation-source' })
    if ((await realpath(srcAbs)).startsWith((await realpath(await inside(ws.root, runDir(ref)))) + sep)) throw new RequestError(422, 'the source is inside the run folder; present the result where it was made', { code: 'presentation-source' })
    const names = await presentedFiles(srcAbs, !!o.native)
    const entry = normalizeRepoPath(o.entry)
    if (!entry || !names.includes(entry)) throw new RequestError(422, `the entry "${o.entry}" is not a file of ${source}`, { code: 'presentation-source' })
    // fixes/stall p7: what a native presentation launches, checked against the files it freezes.
    let native: NonNullable<Presentation['native']> | undefined
    if (o.native) {
      const nv = o.native
      if (!['darwin', 'linux', 'windows'].includes(nv.platform)) throw new RequestError(400, '--platform is darwin, linux or windows', { code: 'presentation-native' })
      let launch: string | null = null
      if (nv.launch) {
        let l = normalizeRepoPath(nv.launch)
        if (l && /\.app$/.test(l)) {
          // A macOS bundle: its own binary, run directly (open(1) would hand it to launchd, outside supervision).
          const plist = await readFile(join(srcAbs, l, 'Contents', 'Info.plist'), 'utf8').catch(() => '')
          const exe = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1]
          if (!exe) throw new RequestError(422, `${l} has no Contents/Info.plist naming CFBundleExecutable`, { code: 'presentation-native' })
          l = `${l}/Contents/MacOS/${exe}`
        }
        if (!l || !names.includes(l)) throw new RequestError(422, `the launch "${nv.launch}" is not a file of ${source}`, { code: 'presentation-native' })
        if (!((await stat(join(srcAbs, l))).mode & 0o111)) throw new RequestError(422, `${l} is not executable (chmod +x, or export it again)`, { code: 'presentation-native' })
        launch = `content/${l}`
      } else if (!nv.manual?.trim()) throw new RequestError(400, 'a native presentation names its --launch, or --manual with how the person starts it', { code: 'presentation-native' })
      native = { platform: nv.platform, launch, args: nv.args ?? [], requires: nv.requires ?? [], ready: 'viewer', ...(nv.manual?.trim() ? { manual: nv.manual.trim().slice(0, 2000) } : {}) }
    }
    const reviewRel = normalizeRepoPath(o.review)
    if (!reviewRel || reviewRel === '.') throw new RequestError(400, `review "${o.review}" must be a project-relative file`)
    const reviewAbs = await inside(ws.root, reviewRel)
    const rl = await lstat(reviewAbs).catch(() => null)
    if (!rl?.isFile() || rl.isSymbolicLink()) throw new RequestError(422, `${reviewRel} is not a regular file; write the review first`, { code: 'presentation-review' })
    if (rl.size === 0 || rl.size > MAX_REVIEW) throw new RequestError(422, `${reviewRel} is ${rl.size === 0 ? 'empty' : `larger than ${MAX_REVIEW} bytes`}`, { code: 'presentation-review' })
    const folderRel = presentationFolder(ref, id)
    const folder = await inside(ws.root, folderRel)
    // A folder left by a registration that crashed before its record: not
    // part of the run, replaced.
    await rm(folder, { recursive: true, force: true })
    await mkdir(join(folder, 'content'), { recursive: true })
    const files: { path: string; sha256: string; bytes: number }[] = []
    const executables: string[] = []
    try {
      for (const n of names) {
        await mkdir(join(folder, 'content', n, '..'), { recursive: true })
        await copyFile(join(srcAbs, n), join(folder, 'content', n))
        if (native) await chmod(join(folder, 'content', n), (await stat(join(srcAbs, n))).mode & 0o755)
        const bytes = await readFile(join(folder, 'content', n))
        files.push({ path: `content/${n}`, sha256: sha256(bytes), bytes: bytes.length })
        if (native && ((await stat(join(folder, 'content', n))).mode & 0o111)) executables.push(`content/${n}`)
      }
      const review = await readFile(reviewAbs)
      await writeFile(join(folder, 'review.md'), review)
      files.push({ path: 'review.md', sha256: sha256(review), bytes: review.length })
      files.sort((a, b) => (a.path < b.path ? -1 : 1))
      // A web revision is computed exactly as before; a native one covers its launch and executable modes too.
      executables.sort()
      const body = native
        ? { kind: NATIVE_MANIFEST_KIND, entry: `content/${entry}`, review: 'review.md', files, native, executables }
        : { kind: MANIFEST_KIND, entry: `content/${entry}`, review: 'review.md', files }
      const revision = `sha256:${sha256(canonicalJson(body))}`
      await writeFile(join(folder, 'manifest.json'), `${JSON.stringify({ ...body, presentation: id, revision, source }, null, 2)}\n`)
      const input = { op: 'presentation.register' as const, presentation: id, node: o.node, title: o.title, manifest: { revision, entry: body.entry, review: 'review.md', files: files.map(f => ({ ...f, path: `${folderRel}/${f.path}` })), ...(native ? { kind: 'native' as const, native, executables } : {}) }, ...(ctx.attempt ? { attempt: ctx.attempt } : {}), ...(ctx.receipt ? { receipt: ctx.receipt } : {}) }
      const r = await runOpLocked(ws, ref, input, ctx)
      return { record: r.record, presentation: r.record.presentations![id] }
    } catch (e) {
      await rm(folder, { recursive: true, force: true })
      throw e
    }
  }, { what: `run ${runKey(ref)}` })
}

// The document a step writes: a regular, nonempty file inside the run
// folder (no symbolic link out of it). Its hash and size are the evidence.
export async function checkDocument(ws: Workspace, ref: RunRef, step: StepSpec): Promise<DocumentEvidence | { problem: string }> {
  const path = documentPath(ref, step)
  if (step.output.includes('/') || step.output.startsWith('.')) return { problem: `${step.output} is not a file name of the run folder` }
  let folder: string
  try { folder = await realpath(await inside(ws.root, runDir(ref))) } catch (e) { return { problem: `the run folder cannot be resolved inside the workspace: ${(e as Error).message}` } }
  const abs = join(folder, step.output)
  const l = await lstat(abs).catch(() => null)
  if (!l) return { problem: `${path} does not exist; write it before recording the step` }
  if (l.isSymbolicLink()) return { problem: `${path} is a symbolic link; the document must be a file of the run folder` }
  if (!l.isFile()) return { problem: `${path} is not a file` }
  if (!(await realpath(abs)).startsWith(folder + sep)) return { problem: `${path} resolves outside the run folder` }
  if (l.size > MAX_READ) return { problem: `${path} is larger than ${MAX_READ} bytes` }
  const bytes = await readFile(abs)
  if (!bytes.toString('utf8').trim()) return { problem: `${path} is empty` }
  return { path, sha256: sha256(bytes), bytes: bytes.length }
}

// A deliverable: a regular, nonempty file inside the project (not a link
// out of it), by hash and size. Large files are fine (a PPTX); its content
// is not read as text.
const MAX_SUBJECT = 200 * 1024 * 1024
export async function checkSubject(ws: Workspace, path: string): Promise<DocumentEvidence> {
  const rel = normalizeRepoPath(path)
  if (!rel || rel === '.') throw new RequestError(400, `subject "${path}" must be a project-relative file path`)
  const abs = await inside(ws.root, rel)
  const l = await lstat(abs).catch(() => null)
  if (!l) throw new RequestError(422, `${rel} does not exist; write the deliverable before presenting it`, { code: 'subject-missing' })
  if (l.isSymbolicLink() || !l.isFile()) throw new RequestError(422, `${rel} is not a regular file`, { code: 'subject-missing' })
  if (!withinRoot(await realpath(ws.root), await realpath(abs))) throw new RequestError(422, `${rel} resolves outside the project`, { code: 'subject-missing' })
  if (l.size === 0) throw new RequestError(422, `${rel} is empty`, { code: 'document-empty' })
  if (l.size > MAX_SUBJECT) throw new RequestError(422, `${rel} is larger than ${MAX_SUBJECT} bytes`, { code: 'subject-missing' })
  const bytes = await readFile(abs)
  return { path: rel, sha256: sha256(bytes), bytes: bytes.length }
}

// ---- checking --------------------------------------------------------------------

export interface RunCheck { ref: string; ok: boolean; problem?: string; code?: string; warnings: string[] }

// The record, its bundle and its relations. Reads only.
export async function checkRun(ws: Workspace, ref: RunRef): Promise<RunCheck> {
  const r = await runResponse(ws, ref)
  const warnings: string[] = []
  if (r.record) {
    for (const a of r.artifacts) if (!a.exists) warnings.push(`artifact ${a.path} does not exist`)
    const input = r.files.some(f => f.name === r.record!.input.file)
    if (!input) warnings.push(`the input file ${r.record.input.file} is missing`)
  }
  return { ref: r.ref, ok: !!r.record, problem: r.problem?.message, code: r.problem?.code, warnings }
}
