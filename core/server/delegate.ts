// Delegation on this host (p10, docs/delegation.md): the file layer and the
// relay around the parent's `delegations` record (shared/run.ts).
//
// - dispatch: resolves the delegate node's portable target to a workspace
//   (explicitly, never by guess), refuses cycles, writes the request (and
//   the human original beside it) into the parent's run folder and records
//   the dispatch with `delivery: direct`. WFE delivers it itself (`deliverOne`):
//   it creates and binds the child and applies the parent's later answers,
//   instructions and corrections to it. (Records from before cluster_teamwork
//   p4 carry the notifier → Zulip → intake route they were delivered on; that
//   route is retired, so such a dispatch is delivered here only from its
//   recorded `delegation.reroute` on.) A delegation to another installation
//   goes over the agdev link (server/peerlink.ts).
// - relay: reads every bound child's record and records its relayed facts
//   on the parent, each under its own receipt, and queues the parent's
//   continuation for the facts that wake it. It runs in the executor's
//   reconcile; it is safe to repeat.
// - the parent agent's other operations (take-up, answer, instruct,
//   dispose) and reading the child's files go through the same checks.
//
// <area>/.local/delegate/delegate.sqlite is an index of delegations to
// relay, rebuilt from the parent records by `rebuild()`; the records stay
// the authority.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { canonicalJson, semanticDigest } from '../shared/canonical.ts'
import {
  childFacts, delegationFolder, pendingEvents, questionObligations, WAKING,
  type ChildRef, type Delegation, type ManifestFile, type ResultManifest, type TransportRef,
} from '../shared/delegation.ts'
import { acceptsRequests, normalizeRepoPath } from '../shared/model.ts'
import { placementConflict } from '../shared/run.ts'
import { graphOfState, questionState, relayLinks, replay, runKey, runUid, runProfileConflict, validRunProfileName, type BecauseRef, type DocumentEvidence, type RunRecord, type RunRef } from '../shared/run.ts'
import { requestFrom } from '../shared/run.ts'
import { assessResult, assessmentReminders, type Assessment, type ChildEvidence } from '../shared/assessment.ts'
import { latestResult, openRevision as openRevisionOf, questionEvent } from '../shared/delegation.ts'
import { normalizeChoice, sameChoice, ScopeChoiceError, type ScopeChoiceInput, type ScopeDecisionRecord } from '../shared/scopeChoice.ts'
import { assertWorkspaceAllowed, loadBoundary } from './boundary.ts'
import type { ExecStore, JobRow } from './exec.ts'
import { atomicWrite, inside, withinRoot } from './files.ts'
import { git } from './git.ts'
import { creationOf } from './observe.ts'
import { holdsProject, loadRegistry, available, recordedWorkspace, type Registration } from './registry.ts'
import { RUN_FILE, catalogOf, createRunInCopy, findRunByReceipt, listRuns, readRun, runDir, runOp, runOpLocked, type OpContext } from './runs.ts'
import { LockTimeout, withLock } from './lock.ts'
import { reminderText } from '../shared/reminders.ts'
import { changedPaths, pathsByNode } from './reminders.ts'
import { runSpace } from './runspace.ts'
import { ownerAlert } from './summon.ts'
import { named, openStore } from './sqlite.ts'
import { RequestError, Workspace } from './workspace.ts'

const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest('hex')
const now = () => new Date().toISOString()
export const uidOf = (r: RunRecord) => runUid(r, creationOf(r))
const MAX_FILE = 4 * 1024 * 1024

// <area>/workspaces.json (host-specific, outside Git): which workspace serves a
// project that has several on this host, for what a delegation creates here
// (local and from another installation). `{"projects": {"<project>":
// {"workspace": "<workspace id>"}}}`. Absent: no selection (a project with one
// workspace needs none). Unreadable or malformed: refused, never ignored.
export const WORKSPACES_FILE = 'workspaces.json'
export function selectedWorkspace(area: string, project: string): string | undefined {
  let text: string
  try { text = readFileSync(join(area, WORKSPACES_FILE), 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new RequestError(409, `${join(area, WORKSPACES_FILE)} cannot be read: ${(e as Error).message}`, { code: 'delegate-target' })
  }
  let raw: unknown
  try { raw = JSON.parse(text) } catch (e) { throw new RequestError(409, `${join(area, WORKSPACES_FILE)} is not JSON: ${(e as Error).message}`, { code: 'delegate-target' }) }
  const projects = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { projects?: unknown }).projects : undefined
  if (projects === undefined) return undefined
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) throw new RequestError(409, `${WORKSPACES_FILE}: projects is {"<project>": {"workspace": "<id>"}}`, { code: 'delegate-target' })
  if (!Object.hasOwn(projects, project)) return undefined
  const w = (projects as Record<string, { workspace?: unknown } | null>)[project]?.workspace
  if (typeof w !== 'string' || !w) throw new RequestError(409, `${WORKSPACES_FILE}: projects.${project}.workspace is a workspace id`, { code: 'delegate-target' })
  return w
}

export interface DelegateContext { registryFile: string; area: string; exec?: ExecStore }
interface IndexRow { uid: string; parent_ws: string; parent_workflow: string; parent_run: string; delegation: string; node: string; target_project: string; target_workflow: string; target_ws: string; child_workflow: string | null; child_run: string | null; child_uid: string | null; relayed: number; state: 'open' | 'closed'; problem: string | null; updated: string; facts?: number }

export class DelegateStore {
  readonly db: DatabaseSync
  readonly ctx: DelegateContext
  constructor(ctx: DelegateContext) {
    this.ctx = ctx
    const dir = join(ctx.area, '.local', 'delegate')
    mkdirSync(dir, { recursive: true })
    this.db = openStore('delegate store', join(dir, 'delegate.sqlite'), [{
      version: 1,
      up: db => db.exec(`
        CREATE TABLE delegations (uid TEXT PRIMARY KEY, parent_ws TEXT NOT NULL, parent_workflow TEXT NOT NULL, parent_run TEXT NOT NULL, delegation TEXT NOT NULL, node TEXT NOT NULL,
          target_project TEXT NOT NULL, target_workflow TEXT NOT NULL, target_ws TEXT NOT NULL, child_workflow TEXT, child_run TEXT, child_uid TEXT,
          relayed INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, problem TEXT, updated TEXT NOT NULL);
        CREATE INDEX delegations_state ON delegations (state);
      `),
    }, {
      // cluster_teamwork p4: what WFE delivered directly to a local child —
      // one row per item of a `delivery: direct` delegation (the request,
      // each answer, instruction and correction): its outcome on the child.
      // The records stay the authority (each application has its receipt).
      version: 2,
      up: db => db.exec(`
        CREATE TABLE ldeliveries (id TEXT PRIMARY KEY, uid TEXT NOT NULL, item TEXT NOT NULL, state TEXT NOT NULL, child TEXT, seq INTEGER, note TEXT,
          attempts INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, updated TEXT NOT NULL);
        CREATE INDEX ldeliveries_uid ON ldeliveries (uid);
      `),
    }, {
      // fixes/stall p1: when an item was first blocked and last tried, its next retry, the child's cause code,
      // whether it is exhausted and the owner told, and whether its outcome is still to be told to the parent
      // (relay pending/done). Additive: rows from before keep their state and read as told.
      version: 3,
      up: db => db.exec(`
        ALTER TABLE ldeliveries ADD COLUMN first_blocked TEXT;
        ALTER TABLE ldeliveries ADD COLUMN last_attempt TEXT;
        ALTER TABLE ldeliveries ADD COLUMN next_retry TEXT;
        ALTER TABLE ldeliveries ADD COLUMN code TEXT;
        ALTER TABLE ldeliveries ADD COLUMN relay TEXT;
        ALTER TABLE ldeliveries ADD COLUMN relay_attempts INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ldeliveries ADD COLUMN relay_note TEXT;
        ALTER TABLE ldeliveries ADD COLUMN exhausted INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE ldeliveries ADD COLUMN alerted TEXT;
        ALTER TABLE ldeliveries ADD COLUMN correction INTEGER;
        UPDATE ldeliveries SET first_blocked = created, last_attempt = updated WHERE state = 'failed';
        ALTER TABLE delegations ADD COLUMN facts INTEGER NOT NULL DEFAULT 0;
      `),
    }, {
      // fixes/stall p2: the recovery role's guarded repairs of one item, one row per repair receipt
      // (`repair:<incident>:<item receipt>`): who acted (their recovery run and attempt), why, the evidence they acted
      // on (sequence numbers and the receipt), the operation chosen and its outcome. `state`: `started` before the
      // first write, then `done` or `refused`. A partial repair is reconciled from this row and the records.
      version: 4,
      up: db => db.exec(`
        CREATE TABLE lrepairs (id TEXT PRIMARY KEY, uid TEXT NOT NULL, item TEXT NOT NULL, incident TEXT NOT NULL, by TEXT NOT NULL, actor TEXT NOT NULL,
          reason TEXT NOT NULL, evidence TEXT NOT NULL, operation TEXT NOT NULL, state TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT, created TEXT NOT NULL, updated TEXT NOT NULL);
        CREATE INDEX lrepairs_uid ON lrepairs (uid);
      `),
    }])
  }
  close() { this.db.close() }
  private all<T>(sql: string, ...a: (string | number | null)[]): T[] { return named('delegate store', 'a read', () => this.db.prepare(sql).all(...a) as T[]) }
  private run(sql: string, ...a: (string | number | null)[]) { return named('delegate store', 'a write', () => this.db.prepare(sql).run(...a)) }

  rows(): IndexRow[] { return this.all<IndexRow>('SELECT * FROM delegations ORDER BY uid') }
  private index(ws: string, rec: RunRecord, d: Delegation) {
    const closed = !!d.closed || (!!d.disposition && !!d.child && this.childSettled(d))
    this.run(`INSERT INTO delegations (uid, parent_ws, parent_workflow, parent_run, delegation, node, target_project, target_workflow, target_ws, child_workflow, child_run, child_uid, relayed, state, updated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?) ON CONFLICT (uid) DO UPDATE SET relayed = CASE WHEN child_uid IS NOT excluded.child_uid THEN 0 ELSE relayed END, child_workflow = excluded.child_workflow, child_run = excluded.child_run, child_uid = excluded.child_uid,
      state = excluded.state, updated = excluded.updated`,
    d.uid, ws, rec.workflow, rec.run, d.id, d.node, d.target.project, d.target.workflow, d.target.workspace, d.child?.workflow ?? null, d.child?.run ?? null, d.child?.uid ?? null, d.closed ? 'closed' : closed ? 'closed' : 'open', now())
  }
  // A judged delegation is still relayed until its child is over (its
  // decision and integration are recorded for the record).
  private childSettled(d: Delegation) { return d.events.some(e => e.type === 'cancelled' || e.type === 'integrated') }

  // ---- resolution ------------------------------------------------------------------------

  private async registered(): Promise<Registration[]> { return (await loadRegistry(this.ctx.registryFile)).workspaces }
  // Gitea access, when this host has it: targets are then published workflows.
  private access(): import('./access.ts').AccessContext | undefined { return this.ctx.exec?.ctx.gitea ? this.ctx.exec.accessContext() : undefined }

  async workspace(id: string): Promise<Workspace> {
    const reg = recordedWorkspace(await this.registered(), id)
    if (!reg) throw new RequestError(404, `workspace "${id}" is not registered`)
    await assertWorkspaceAllowed(await loadBoundary(this.ctx.registryFile, this.ctx.area), reg, 'Delegation')
    return new Workspace(reg)
  }

  // The target project's workspace on this host: its one registered
  // workspace, or the one <area>/workspaces.json selects
  // ({"projects": {"<project>": {"workspace": "<id>"}}}). Ambiguity is
  // refused with the candidates, never guessed (docs/delegation.md).
  async targetWorkspace(project: string): Promise<Workspace> {
    const regs = (await this.registered()).filter(w => w.project === project)
    const selected = selectedWorkspace(this.ctx.area, project)
    const reg = selected ? regs.find(w => w.id === selected) : regs.length === 1 ? regs[0] : undefined
    if (!reg) throw new RequestError(409, selected ? `project ${project}: ${WORKSPACES_FILE} selects workspace ${selected}, which is not registered for it` : regs.length ? `project ${project} has ${regs.length} workspaces here (${regs.map(w => w.id).join(', ')}); name one in ${WORKSPACES_FILE} projects.${project}.workspace — a delegation never guesses` : `project ${project} has no workspace registered on this host`, { code: 'delegate-target' })
    await assertWorkspaceAllowed(await loadBoundary(this.ctx.registryFile, this.ctx.area), reg, 'Delegation')
    if (!(await available(reg))) throw new RequestError(409, `workspace ${reg.id} of project ${project} is not available`, { code: 'delegate-target' })
    return new Workspace(reg)
  }

  // Every registered workflow's delegate targets, as `<project>/<workflow>` keys.
  private async definitionGraph(): Promise<Map<string, string[]>> {
    const graph = new Map<string, string[]>()
    for (const reg of await this.registered()) {
      if (!reg.project || !(await available(reg))) continue
      const ws = new Workspace(reg)
      for (const s of (await ws.workflowSummaries().catch(() => ({ list: [] }))).list) {
        if (!s.id) continue
        graph.set(`${reg.project}/${s.id}`, s.delegates.map(t => (t.includes('/') ? t : `${reg.project}/${t}`)))
      }
    }
    return graph
  }

  // The ancestors of a run through delegation: each parent's record, read
  // from its own workspace, as `<project>/<workflow>` with its uid.
  async ancestors(rec: RunRecord): Promise<{ key: string; uid: string }[]> {
    const out: { key: string; uid: string }[] = []
    let cur: RunRecord | undefined = rec
    for (let depth = 0; cur && depth < 32; depth++) {
      const e: RunRecord['input']['entrustedBy'] = cur.input.entrustedBy
      if (e?.kind !== 'delegation') break
      // A parent on another installation is not read here (improve_multinodes p1).
      if (e.peer) break
      const parent: { project: string; workflow: string; run: string; creation: string; node: string } = e.parent
      out.push({ key: `${parent.project}/${parent.workflow}`, uid: `${parent.project}/${parent.workflow}/${parent.run}#${parent.creation}` })
      const regs: Registration[] = (await this.registered()).filter(w => holdsProject(w, parent.project))
      cur = undefined
      for (const r of regs) {
        const found: RunRecord | undefined = (await readRun(new Workspace(r), { workflow: parent.workflow, run: parent.run }).catch(() => null))?.record
        if (found && creationOf(found) === parent.creation) { cur = found; break }
      }
    }
    return out
  }

  // ---- dispatch ---------------------------------------------------------------------------

  async dispatch(ws: Workspace, ref: RunRef, node: string, o: { request: string; original?: string; predecessor?: string; attempt?: string; by?: string; via: string; receipt?: string; runProfile?: string; worker?: string }): Promise<{ record: RunRecord; delegation: Delegation; duplicate: boolean; notes: string[] }> {
    // agdev_core_redesign p12: the child's own profile, checked before anything is written.
    let runProfile: string | undefined
    if (o.runProfile !== undefined) { try { runProfile = validRunProfileName(o.runProfile) } catch (e) { throw new RequestError(400, `--run-profile: ${(e as Error).message}`, { code: 'run-profile-invalid' }) } }
    // ch-0012 p1: the worker the child must run on, checked against this installation's workers before anything is written.
    const worker = o.worker?.trim() || undefined
    const space = await runSpace(ws, ref)
    const reading = await readRun(space, ref)
    const rec = reading.record
    if (!rec) throw new RequestError(409, `run ${runKey(ref)} cannot be read: ${reading.problem?.message ?? ''}`)
    const gn = (rec.definition.revisions?.at(-1)?.effective ?? rec.definition.effective)?.nodes[node]
    if (!gn) throw new RequestError(422, `node "${node}" is not in run ${runKey(ref)}'s graph`, { code: 'node-unknown' })
    if (gn.type !== 'delegate' || !gn.workflow) throw new RequestError(422, `node "${node}" is ${gn.type}; only a delegate node with a target dispatches`, { code: 'state' })
    if (!o.request.trim()) throw new RequestError(400, 'the request is empty: write what the child is asked for')
    const receipt = o.receipt ?? `dispatch:${node}:${sha256(o.request).slice(0, 16)}:${o.predecessor ?? ''}`
    const dup = rec.history.find(h => h.receipt === receipt)
    if (dup) {
      const d = Object.values(rec.delegations ?? {}).find(x => x.dispatched.seq === dup.seq)!
      sameDispatchedProfile(d, runProfile, receipt)
      sameDispatchedWorker(d, worker, receipt)
      return { record: rec, delegation: d, duplicate: true, notes: [] }
    }
    const project = gn.project ?? rec.project
    if (gn.instance && runProfile) throw new RequestError(422, `${node} delegates to instance ${gn.instance}: a delegation to another installation carries no run profile (the peer protocol cannot represent it); nothing was dispatched. Omit --run-profile.`, { code: 'run-profile-peer' })
    if (gn.instance && worker) throw new RequestError(422, `${node} delegates to instance ${gn.instance}: a worker of this installation cannot be required there, and the peer contract cannot carry a scoped choice yet; nothing was dispatched. Omit --node (the peer places its run).`, { code: 'placement-peer' })
    if (worker) {
      const { loadWorkers, unknownNode } = await import('./workers.ts')
      const cfg = loadWorkers(this.ctx.area)
      if (!cfg.workers[worker]) throw new RequestError(400, unknownNode(worker, 'the delegation (--node)', cfg) + '. Nothing was dispatched.', { code: 'node-unknown' })
    }
    if (gn.instance) return this.dispatchRemote(ws, space, ref, rec, node, gn.instance, project, gn.workflow, o, receipt)
    const target = await this.targetWorkspace(project)
    const notes: string[] = []
    // The target as it is published now (improve_wfrun p1: its default
    // branch, fetched): it exists, validates and accepts requests. The
    // revision is recorded, and the child is created from it.
    const access = this.access()
    const published = access ? await (await import('./published.ts')).publishedWorkspace(access, target.reg, { fresh: true }) : null
    const tws: Workspace = published ?? target
    const at = published ? ` at ${published.source.repository}@${published.source.commit.slice(0, 10)}` : ` (workspace ${target.reg.id})`
    const summaries = (await tws.workflowSummaries()).list
    const summary = summaries.find(s => s.id === gn.workflow)
    if (!summary) {
      const unreadable = summaries.find(s => !s.id && s.problem && /^(.*)\.ya?ml$/.exec(s.file)?.[1] === gn.workflow)
      throw new RequestError(409, unreadable ? `${project}/${unreadable.file}${at} cannot be read: ${unreadable.problem!.message}` : `project ${project}${at} has no workflow "${gn.workflow}"${published ? ' (a workflow is offered once it is on the default branch)' : ''}`, { code: 'delegate-target' })
    }
    const tw = await tws.workflowResponse(summary.file)
    if (!tw.workflow || tw.issues.some(i => i.severity === 'error')) throw new RequestError(409, `${project}/${gn.workflow} has validation errors; a child needs a valid definition (agdev core validate ${gn.workflow} --workspace ${target.reg.id})`, { code: 'delegate-target' })
    // cluster_teamwork p4: the transport-neutral capability (intake.requests,
    // else the historical intake.zulip meaning); delivery is WFE's own.
    if (!acceptsRequests(tw.workflow)) throw new RequestError(409, `${project}/${gn.workflow} takes no requests (${tw.workflow.intake.requests === false ? 'intake.requests: false' : 'intake: {zulip: ""}'}); a delegation to it is refused`, { code: 'delegate-target' })
    // ch-0012 p1: a structurally impossible placement is refused here, before the parent waits on it.
    if (worker) {
      const { isLocalNode, loadWorkers } = await import('./workers.ts')
      const { copylessOf } = await import('../shared/model.ts')
      if (copylessOf(tw.workflow) && !isLocalNode(loadWorkers(this.ctx.area), worker)) throw new RequestError(409, `${tkeyOf(project, gn.workflow)} declares execution.copy: none, so its runs are performed by a local worker of this coordinator only, not ${worker}; nothing was dispatched`, { code: 'copyless-remote' })
    }
    // Cycles: the target's definitions reaching back, and the active ancestors.
    const self = `${rec.project}/${rec.workflow}`
    const tkey = `${project}/${gn.workflow}`
    const graph = access ? (await (await import('./published.ts')).publishedGraph(access)).graph : await this.definitionGraph()
    const seen = new Set<string>(), path: string[] = []
    const reaches = (k: string): boolean => {
      if (k === self) { path.push(k); return true }
      if (seen.has(k)) return false
      seen.add(k)
      for (const t of graph.get(k) ?? []) if (reaches(t)) { path.unshift(k); return true }
      return false
    }
    if (tkey === self || reaches(tkey)) throw new RequestError(422, `delegating ${self} → ${tkey} is a cycle: ${[self, ...(tkey === self ? [] : path)].join(' → ')}`, { code: 'delegate-cycle' })
    const ancestors = await this.ancestors(rec)
    const loop = ancestors.find(a => a.key === tkey)
    if (loop) throw new RequestError(422, `delegating to ${tkey} would run it inside itself: this run descends from ${loop.uid} (${ancestors.map(a => a.key).join(' ← ')})`, { code: 'delegate-cycle' })
    // The request and the human original, written into the run folder.
    const id = `d${Object.keys(rec.delegations ?? {}).length + 1}`
    const folder = delegationFolder(runDir(ref), id)
    const dir = await inside(space.root, folder)
    await mkdir(dir, { recursive: true })
    await atomicWrite(join(dir, 'request.md'), o.request)
    const original = o.original ?? await this.humanOriginal(space, ref, rec)
    if (original !== null) await atomicWrite(join(dir, 'original-input.md'), original)
    const ev = (name: string, text: string): DocumentEvidence => ({ path: `${folder}/${name}`, sha256: sha256(text), bytes: Buffer.byteLength(text) })
    const onBehalfOf = rec.input.author ?? rec.input.onBehalfOf ?? null
    const r = await runOp(space, ref, {
      op: 'delegation.dispatch', delegation: id, uid: `${uidOf(rec)}/${id}`, node,
      target: { project, workflow: gn.workflow, workspace: target.reg.id, ...(published ? { source: { kind: 'published', repository: published.source.repository, branch: published.source.branch, commit: published.source.commit, definitions: published.source.definitions } } : {}) },
      request: ev('request.md', o.request), ...(original !== null ? { original: ev('original-input.md', original) } : {}),
      ...(onBehalfOf ? { onBehalfOf } : {}), ...(o.predecessor ? { predecessor: o.predecessor } : {}), targetDigest: await semanticDigest('definition', tw.workflow),
      receipt, ...(o.attempt ? { attempt: o.attempt } : {}), delivery: 'direct', ...(runProfile ? { runProfile } : {}), ...(worker ? { worker } : {}),
    } as never, { by: o.by, via: o.via })
    // A concurrent dispatch under the same receipt was recorded first (under the run's lock): it is this one only with the same choice.
    if (r.duplicate) {
      const seq = r.record.history.find(h => h.receipt === receipt)?.seq
      const d0 = Object.values(r.record.delegations ?? {}).find(x => x.dispatched.seq === seq)
      if (d0) { sameDispatchedProfile(d0, runProfile, receipt); sameDispatchedWorker(d0, worker, receipt); return { record: r.record, delegation: d0, duplicate: true, notes } }
    }
    const d = r.record.delegations![id]
    this.index(ws.shared.reg.id, r.record, d)
    // Delivered now when this process has the executor's stores; otherwise
    // (and after any failure) by the next reconcile.
    if (d.delivery === 'direct') notes.push(...await this.deliverOne(d.uid).catch(e => [`${d.uid}: not delivered yet (${(e as Error).message}); the reconcile delivers it`]))
    if (summary.warnings) notes.push(...tw.issues.filter(i => i.severity === 'warning' && i.code !== 'delegate-not-executable').map(i => `${tkey}: ${i.code}: ${i.message}`))
    return { record: r.record, delegation: d, duplicate: !!r.duplicate, notes }
  }

  // A delegate node naming another installation (improve_multinodes p1,
  // docs/peers.md): the target is checked against this host's peer
  // configuration — that installation checks the workflow itself — and the
  // request goes out over the agdev link. The record is
  // the ordinary dispatch with `target.instance`.
  private async dispatchRemote(ws: Workspace, space: Workspace, ref: RunRef, rec: RunRecord, node: string, instance: string, project: string, workflow: string, o: { request: string; original?: string; predecessor?: string; attempt?: string; by?: string; via: string }, receipt: string): Promise<{ record: RunRecord; delegation: Delegation; duplicate: boolean; notes: string[] }> {
    const { needPeerConfig, PeerStore, MAX_MESSAGE, readCredential, credentialFile } = await import('./peerlink.ts')
    const cfg = needPeerConfig(this.ctx.area)
    const peer = PeerStore.checkRemoteTarget(cfg, instance, project, workflow)
    // cluster_teamwork p2: work with this peer goes over HTTP; without the
    // credential it issued, nothing could be delivered — refused before recording.
    if (!readCredential(this.ctx.area, peer)) throw new RequestError(409, `${peer.label} (${instance}) is reached over HTTP, but no credential it issued is installed here (${credentialFile(this.ctx.area, peer)}); its operator issues one (agdev core peer credential issue ${cfg.self}) and this installation installs it (agdev core peer credential install ${instance}). Nothing was recorded`, { code: 'peer-credential' })
    if (!this.ctx.exec) throw new RequestError(409, 'a delegation to another installation is dispatched where the executor\'s stores are (the coordinator)', { code: 'delegate-target' })
    const id = `d${Object.keys(rec.delegations ?? {}).length + 1}`
    const original = o.original ?? await this.humanOriginal(space, ref, rec)
    // The message size is checked before anything is recorded.
    const probe = PeerStore.wire(PeerStore.requestEnvelope(cfg, rec, { id, uid: `${uidOf(rec)}/${id}`, node, target: { project, workflow, workspace: `peer:${instance}`, instance }, accepts: 'person', requester: rec.executor.name, onBehalfOf: rec.input.author ?? rec.input.onBehalfOf ?? null } as Delegation, o.request, original))
    if (probe.length > MAX_MESSAGE) throw new RequestError(413, `the request to ${peer.label} would be a ${probe.length}-character message; the agdev link carries at most ${MAX_MESSAGE} (shorten request.md or the original, or name files in a repository the other installation can read)`, { code: 'peer-message-size' })
    const folder = delegationFolder(runDir(ref), id)
    const dir = await inside(space.root, folder)
    await mkdir(dir, { recursive: true })
    await atomicWrite(join(dir, 'request.md'), o.request)
    if (original !== null) await atomicWrite(join(dir, 'original-input.md'), original)
    const ev = (name: string, text: string): DocumentEvidence => ({ path: `${folder}/${name}`, sha256: sha256(text), bytes: Buffer.byteLength(text) })
    const onBehalfOf = rec.input.author ?? rec.input.onBehalfOf ?? null
    const r = await runOp(space, ref, {
      op: 'delegation.dispatch', delegation: id, uid: `${uidOf(rec)}/${id}`, node,
      target: { project, workflow, workspace: `peer:${instance}`, instance },
      request: ev('request.md', o.request), ...(original !== null ? { original: ev('original-input.md', original) } : {}),
      ...(onBehalfOf ? { onBehalfOf } : {}), ...(o.predecessor ? { predecessor: o.predecessor } : {}),
      receipt, ...(o.attempt ? { attempt: o.attempt } : {}),
    } as never, { by: o.by, via: o.via })
    const d = r.record.delegations![id]
    this.index(ws.shared.reg.id, r.record, d)
    const link = new PeerStore({ area: this.ctx.area, registryFile: this.ctx.registryFile, exec: this.ctx.exec })
    try { await link.ensureRequest(ws.shared.reg.id, r.record, d) } finally { link.close() }
    return { record: r.record, delegation: d, duplicate: !!r.duplicate, notes: [`${project}/${workflow} on ${peer.label} (${instance}): the request goes over the agdev link; ${peer.label} checks the workflow and answers with its own run or a refusal (agdev core peer status). Answers, instructions, corrections and cancellation go the same way once ${peer.label} has said it applies them.`, ...(rec.input.cycle ? [`This run is cycle ${rec.input.cycle.n} of ${rec.input.cycle.task}: the cycle context and its manifest are not carried over the agdev link and cannot be verified there, so the child is one-off work whose routine review stays required (situation_aware_workflow p1, docs/cycles.md).`] : [])] }
  }

  // The person's words a run's request ultimately comes from: the parent's
  // own request, or the original its agent's request kept (docs/delegation.md).
  private async humanOriginal(space: Workspace, ref: RunRef, rec: RunRecord): Promise<string | null> {
    const file = requestFrom(rec.input) === 'person' ? rec.input.file : rec.input.original
    if (!file) return null
    return readFile(join(await inside(space.root, runDir(ref)), file), 'utf8').catch(() => null)
  }

  // ---- the delivering side ----------------------------------------------------------------

  // A delegation's parent and the request it dispatched, as delivery needs
  // them to create the child: checked against the recorded hash.
  async requestOf(parent: { workspace: string; workflow: string; run: string }, id: string): Promise<{ record: RunRecord; delegation: Delegation; request: string; original: string | null; space: Workspace }> {
    const ws = await this.workspace(parent.workspace)
    const ref = { workflow: parent.workflow, run: parent.run }
    const space = await runSpace(ws, ref)
    const rec = (await readRun(space, ref)).record
    if (!rec) throw new RequestError(409, `the parent run ${runKey(ref)} in ${parent.workspace} cannot be read`)
    const d = rec.delegations?.[id]
    if (!d) throw new RequestError(409, `the parent run ${runKey(ref)} has no delegation ${id}`)
    const read = async (e: DocumentEvidence | undefined) => {
      if (!e) return null
      const text = await readFile(await inside(space.root, e.path), 'utf8')
      if (sha256(text) !== e.sha256) throw new RequestError(409, `${e.path} changed since delegation ${id} was dispatched (its hash differs); the request is not delivered as something else`)
      return text
    }
    return { record: rec, delegation: d, request: (await read(d.request))!, original: await read(d.original), space }
  }

  async bind(parent: { workspace: string; workflow: string; run: string }, id: string, child: RunRecord, childWorkspace: string, transport: TransportRef): Promise<void> {
    const { record, delegation, space } = await this.requestOf(parent, id)
    const ref: ChildRef = { uid: uidOf(child), workspace: childWorkspace, project: child.project, workflow: child.workflow, run: child.run, created: child.created }
    const r = await runOp(space, { workflow: record.workflow, run: record.run }, { op: 'delegation.bind', delegation: id, child: ref, transport, receipt: `delegation-bind:${delegation.uid}` } as never, { by: 'wfe', via: 'delegation' })
    this.index(parent.workspace, r.record, r.record.delegations![id])
  }

  // ---- direct local delivery (cluster_teamwork p4; fixes/stall p1, docs/delegation.md) -------
  //
  // A local delegation dispatched with `delivery: direct` is delivered by WFE
  // from the parent's durable record, never through a notifier post: the
  // child is created (found again by its receipt) and bound; each recorded
  // answer, instruction and correction is applied to the child with the
  // ordinary run operation under its own receipt, with the parent's words and
  // whose they are. The execution queue starts or continues the child.
  //
  // fixes/stall p1 (ponderer/conduct/run-a-017 d7: a refused answer retried 63 times, the corrected one behind it
  // never tried, nobody told): one delivery of a delegation at a time across processes (its own lock, taken before
  // any run lock and never while holding one); items in the parent's order; each outcome by the child's domain code:
  //   permanent  the child refused it (a closed or decided question, an invalid choice, a completed or replaced
  //              child): settled `refused`, told to the parent (`answer-refused` with item, code and whether a
  //              correction is required), and the next item goes on;
  //   transient  anything else (a lock timeout, an unreadable record, an uncertain write): the child's receipt is
  //              looked up first; then retried with backoff, in order (the items after it wait), its first blockage
  //              kept; after MAX_ATTEMPTS it is exhausted: the owner is alerted once and only a manual sync retries it.
  // Application, the parent's relay of the outcome and the child's scheduling are separate: a failed relay is
  // retried until its receipt exists on the parent or the parent is closed; a failed continuation never undoes an
  // application. The journal is rebuilt from the records: a child receipt proves application, a parent receipt the
  // relay.

  static receiptOf(uid: string, item: string) { return `direct:${uid}:${item}` }
  deliveries(uid?: string): Delivery[] {
    return uid ? this.all('SELECT * FROM ldeliveries WHERE uid = ? ORDER BY created, id', uid) : this.all('SELECT * FROM ldeliveries ORDER BY updated DESC LIMIT 100')
  }
  repairs(uid?: string): RepairRow[] { return uid ? this.all('SELECT * FROM lrepairs WHERE uid = ? ORDER BY created', uid) : this.all('SELECT * FROM lrepairs ORDER BY updated DESC LIMIT 100') }
  private row(uid: string, item: string): Delivery | undefined { return this.all<Delivery>('SELECT * FROM ldeliveries WHERE id = ?', DelegateStore.receiptOf(uid, item))[0] }
  // One journal write per outcome: the state and whether its relay is still owed change together.
  private journal(uid: string, item: string, state: 'applied' | 'refused' | 'failed' | 'retired', o: { child?: string | null; seq?: number | null; note?: string | null; code?: string | null; relay?: 'pending' | 'done' | null; nextRetry?: string | null; exhausted?: boolean; attempted?: boolean; correction?: boolean } = {}) {
    const id = DelegateStore.receiptOf(uid, item), at = now(), tried = o.attempted === false ? 0 : 1
    this.run(`INSERT INTO ldeliveries (id, uid, item, state, child, seq, note, attempts, created, updated, first_blocked, last_attempt, next_retry, code, relay, exhausted, correction)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET state = excluded.state, child = coalesce(excluded.child, child), seq = coalesce(excluded.seq, seq), note = excluded.note,
        attempts = attempts + ?, updated = excluded.updated, first_blocked = coalesce(first_blocked, excluded.first_blocked), last_attempt = coalesce(excluded.last_attempt, last_attempt),
        next_retry = excluded.next_retry, code = excluded.code, relay = excluded.relay, exhausted = excluded.exhausted, correction = excluded.correction`,
    id, uid, item, state, o.child ?? null, o.seq ?? null, o.note ?? null, tried, at, at, state === 'applied' ? null : at, tried ? at : null, o.nextRetry ?? null, o.code ?? null, o.relay ?? null, o.exhausted ? 1 : 0, o.correction === undefined ? null : o.correction ? 1 : 0, tried)
  }
  private relayDone(uid: string, item: string, note?: string) { this.run('UPDATE ldeliveries SET relay = ?, relay_note = ?, updated = ? WHERE id = ?', 'done', note ?? null, now(), DelegateStore.receiptOf(uid, item)) }
  private relayFailed(uid: string, item: string, why: string) { this.run('UPDATE ldeliveries SET relay_attempts = relay_attempts + 1, relay_note = ?, updated = ? WHERE id = ?', why.slice(0, 500), now(), DelegateStore.receiptOf(uid, item)) }
  private settledItem(uid: string, item: string) { return this.row(uid, item)?.state }

  // The outcome of one item told to the parent under a stable receipt (fixes/stall p1): `applied` (quiet) or
  // `answer-refused` (wakes while a correction is required and nothing newer superseded it). A cancelled parent or a
  // closed delegation records nothing more: the relay is done (closure confirmed).
  private async relayOutcome(parent: { workspace: string; workflow: string; run: string }, d: Delegation, it: { item: string; kind: 'answer' | 'instruction' | 'revision'; index: number }, o: { state: 'applied' | 'refused'; childUid: string; childSeq: number; code?: string | null; correction?: boolean; reason?: string; question?: string }): Promise<string> {
    const ws = await this.workspace(parent.workspace)
    const ref = { workflow: parent.workflow, run: parent.run }
    const space = await runSpace(ws, ref)
    const rec = (await readRun(space, ref)).record
    if (!rec) throw new Error(`the parent ${runKey(ref)} cannot be read`)
    const cur = rec.delegations?.[d.id]
    if (rec.cancelled || !cur || cur.closed) { this.relayDone(d.uid, it.item, 'the parent is closed'); return `${d.uid}: ${it.item} ${o.state} (the parent is closed; nothing told)` }
    const kindWord = it.kind === 'revision' ? 'correction request' : it.kind
    const event = o.state === 'applied'
      ? { type: 'applied', child: { seq: o.childSeq, at: now(), by: 'wfe' }, text: `${kindWord} ${it.index} applied to the child at its seq ${o.childSeq}`, item: it.item, childUid: o.childUid }
      : { type: 'answer-refused', child: { seq: o.childSeq, at: now(), by: 'wfe' }, text: `${kindWord} ${it.index} was not applied to the child: ${o.reason ?? ''}`, item: it.item, code: o.code ?? 'refused', correction: !!o.correction, childUid: o.childUid, ...(o.question ? { question: o.question } : {}) }
    const receipt = o.state === 'applied' ? `delegation:${d.uid}:${it.item}:applied` : `delegation:${d.uid}:${it.kind}:${it.index}:refused`
    const r = await runOp(space, ref, { op: 'delegation.event', delegation: d.id, event, receipt } as never, { by: 'wfe', via: 'delegation' })
    this.relayDone(d.uid, it.item)
    // A refusal that wakes queues the parent's continuation (the one scheduler entry; its failure is the reconcile's).
    if (o.state === 'refused' && !r.duplicate) await this.continuation(space, ref).catch(() => null)
    return `${d.uid}: ${it.item} ${o.state === 'applied' ? 'applied' : 'refusal'} told to the parent${r.duplicate ? ' (already)' : ''}`
  }

  // Every open direct delegation's owed items (the reconcile's pass). `manual` (agdev core delegate sync --retry):
  // also items waiting for their next retry or exhausted.
  async deliver(o: { manual?: boolean; quiet?: boolean } = {}): Promise<string[]> {
    if (!this.ctx.exec) return []
    const notes: string[] = []
    for (const row of this.rows().filter(r => r.state === 'open' && !r.target_ws.startsWith('peer:'))) {
      try { notes.push(...await this.deliverOne(row.uid, o)) } catch (e) { notes.push(`delegation ${row.uid}: direct delivery not finished — ${(e as Error).message}`) }
    }
    return notes
  }

  // ch-0012 p1: a request the delivery refuses for its placement — journaled once, the delegation's problem set, and
  // told to the parent as an unbound refusal (it wakes the parent's agent: re-dispatch with a valid worker, or abandon).
  private async refuseRequest(parent: { workspace: string; workflow: string; run: string }, d: Delegation, code: string, why: string): Promise<string> {
    this.journal(d.uid, 'request', 'refused', { note: why.slice(0, 500), code })
    this.run('UPDATE delegations SET problem = ?, updated = ? WHERE uid = ?', `the request was refused for its placement (${code}): ${why.slice(0, 400)}`, now(), d.uid)
    try {
      const space = await runSpace(await this.workspace(parent.workspace), { workflow: parent.workflow, run: parent.run })
      await runOp(space, { workflow: parent.workflow, run: parent.run }, { op: 'delegation.event', delegation: d.id, event: { type: 'answer-refused', child: { seq: 0, at: now(), by: 'wfe' }, text: `the request of ${d.id} was not delivered: ${why.slice(0, 600)}. Dispatch it again (agdev core delegate request … --replaces ${d.id} after disposing it) with a worker this installation has, or without --node.`, code, correction: false }, receipt: `delegation:${d.uid}:request:refused` } as never, { by: 'wfe', via: 'delegation' })
    } catch (e) { return `${d.uid}: request refused (${code}): ${why} — the parent was not told yet: ${(e as Error).message}` }
    return `${d.uid}: request refused (${code}) and told to the parent: ${why}`
  }

  async deliverOne(uid: string, o: { manual?: boolean; quiet?: boolean } = {}): Promise<string[]> {
    if (!this.ctx.exec) return []
    const key = join(this.ctx.area, '.local', 'delegate', 'delivering', sha256(uid).slice(0, 24))
    try { return await withLock(key, () => this.deliverLocked(uid, o), { what: `the delivery of ${uid}`, timeoutMs: 20_000 }) } catch (e) {
      if (e instanceof LockTimeout) return [`${uid}: another process is delivering it now`]
      throw e
    }
  }

  private async deliverLocked(uid: string, o: { manual?: boolean; quiet?: boolean }): Promise<string[]> {
    const exec = this.ctx.exec!
    const row = this.rows().find(r => r.uid === uid)
    if (!row) return []
    const parent = { workspace: row.parent_ws, workflow: row.parent_workflow, run: row.parent_run }
    // Re-read under the lock: binding, route, closure and receipts as they are now.
    const { record, delegation: d, request, original } = await this.requestOf(parent, row.delegation)
    // Another installation's delegation travels the agdev link. One without
    // `delivery: direct` was dispatched on the retired notifier → intake
    // route and never rerouted: its items belong to that route, and nothing
    // is delivered for it here.
    if (d.delivery !== 'direct' || d.target.instance) return []
    const notes: string[] = []
    const tws = await this.workspace(d.target.workspace)
    let child = d.child
    if (!child) {
      if (this.settledItem(uid, 'request') === 'refused') return []
      const receipt = DelegateStore.receiptOf(uid, 'request')
      let ref = await findRunByReceipt(tws, d.target.workflow, receipt)
      // agdev_core_redesign p12: a child found by its receipt is this delegation's only with the dispatched choice.
      if (ref) {
        const found = (await readRun(await runSpace(tws, ref), ref)).record
        const why = found ? runProfileConflict(found.input.runProfile?.name, d.runProfile, `the child ${ref.workflow}/${ref.run} of ${uid}`) : null
        if (why) {
          this.journal(uid, 'request', 'refused', { note: why.slice(0, 500), code: 'run-profile-conflict' })
          this.run('UPDATE delegations SET problem = ?, updated = ? WHERE uid = ?', `the child found by its receipt does not carry the dispatched run profile: ${why.slice(0, 400)}`, now(), uid)
          return [`${uid}: not bound — ${why}`]
        }
        // ch-0012 p1: the same for the required worker, compared on the original choice (an authorized move since
        // the child's creation does not make it another child).
        const wwhy = found ? placementConflict(found.input.placement?.node ?? (found.executor.placed === 'request' ? found.executor.node : null), d.worker, `the child ${ref.workflow}/${ref.run} of ${uid}`) : null
        if (wwhy) return [await this.refuseRequest(parent, d, 'placement-conflict', `the child found by its receipt does not carry the dispatched worker: ${wwhy}`)]
      }
      if (!ref) {
        if (record.cancelled || d.closed || d.disposition) { this.journal(uid, 'request', 'refused', { note: `delegation ${uid} is ${record.cancelled ? 'of a cancelled run' : d.disposition ? d.disposition.kind : 'closed'}; no child is created for it`, code: 'delegation-closed' }); return [`${uid}: no child created (the delegation is no longer open)`] }
        const env = exec.ctx.gitea ? await exec.ctx.gitea.gitEnv() : {}
        // big_long_task p3: the parent's manifest goes on to the child, the same version, its bytes checked again.
        const manifest = record.input.manifest ? await (await import('./manifests.ts')).carried(await (await import('./nodeCatalog.ts')).catalogContextOf(this.ctx.area), record.input.manifest as import('./manifests.ts').ManifestRef, `${record.project}/${record.workflow}/${record.run}`) : undefined
        try {
          ref = (await createRunInCopy(tws, {
            workflow: d.target.workflow, receipt, executor: { host: exec.executor, ...(d.worker ? { node: d.worker } : {}) }, by: record.executor.name, via: 'delegation', area: this.ctx.area,
            ...(exec.ctx.gitea ? { access: exec.accessContext() } : {}),
            // The child follows the revision the parent dispatched to.
            ...(d.target.source?.commit ? { rev: d.target.source.commit } : {}),
            input: {
              from: 'agent', text: request, requester: record.executor.name, ...(d.onBehalfOf ? { onBehalfOf: d.onBehalfOf } : {}),
              entrustedBy: { kind: 'delegation', delegation: d.uid, parent: { project: record.project, workflow: record.workflow, run: record.run, creation: creationOf(record), node: d.node }, accepts: d.accepts },
              ...(original !== null ? { original } : {}), source: { kind: 'delegation', route: 'direct', delegation: d.uid, item: 'request', at: now() },
              ...(manifest ? { manifest } : {}),
              // ultracheap_task p1: the task's assignment goes on to the child unchanged, naming the run that handed it on.
              ...(record.input.assignment ? { assignment: { ...record.input.assignment, via: `${record.project}/${record.workflow}/${record.run}` } } : {}),
              // agdev_core_redesign p12: the dispatcher's choice is the child's own (who and when: the dispatch; via: its UID).
              // The parent's own run choice and a person's resume choice never go on.
              ...(d.runProfile ? { runProfile: { name: d.runProfile, by: d.dispatched.by, at: d.dispatched.at, via: d.uid } } : {}),
              // situation_aware_workflow p1 (docs/cycles.md): the cycle context goes on with the manifest it names, frozen as claimed.
              ...(record.input.cycle && manifest ? { cycle: { ...record.input.cycle, via: `${record.project}/${record.workflow}/${record.run}` } } : {}),
            },
          } as never, env)).ref
        } catch (e) {
          // The target's own refusal (its definition, its workspace) is final and told; anything else is retried.
          if (e instanceof RequestError && e.status >= 400 && e.status < 500 && !/already exists/.test(e.message)) {
            // ch-0012 p1: a placement the delivery cannot honour (the worker left the configuration, a copyless
            // target on a remote worker, a conflicting child) is told to the parent, which acts on it.
            const code = codeOf(e) ?? 'target-refused'
            if (d.worker && ['node-unknown', 'copyless-remote', 'placement-conflict'].includes(code)) return [await this.refuseRequest(parent, d, code, e.message)]
            this.journal(uid, 'request', 'refused', { note: e.message.slice(0, 500), code })
            this.run('UPDATE delegations SET problem = ?, updated = ? WHERE uid = ?', `the child could not be created: ${e.message.slice(0, 400)}`, now(), uid)
            return [`${uid}: the child was refused — ${e.message}`]
          }
          throw e
        }
      }
      const created = (await readRun(await runSpace(tws, ref), ref)).record
      if (!created) throw new Error(`the child ${ref.workflow}/${ref.run} cannot be read after its creation`)
      await this.bind(parent, d.id, created, tws.reg.id, { route: 'direct', delivery: receipt, at: now() })
      this.journal(uid, 'request', 'applied', { child: uidOf(created), seq: 1 })
      if (!created.cancelled && created.control.attempts === 0) exec.enqueue(tws.reg.id, ref, 'start', `request:${receipt}`, `start: delegation ${d.uid} from ${record.project}/${record.workflow}/${record.run} (delivered directly)`, exec.nodeOf(created), exec.stampOf(created))
      notes.push(`${uid}: child ${created.project} ${ref.workflow}/${ref.run} created and bound directly`)
      child = { uid: uidOf(created), workspace: tws.reg.id, project: created.project, workflow: created.workflow, run: created.run, created: created.created }
    }
    const cref = { workflow: child.workflow, run: child.run }
    const cws = await this.workspace(child.workspace)
    const items = itemsOf(d)
    const open = !record.cancelled && !d.closed && !d.disposition
    for (const it of items) {
      const r = await this.deliverItem({ uid, parent, record, d, child, cws, cref, items, open, exec }, it, o)
      notes.push(...r.notes)
      if (r.stop) break
    }
    return notes
  }
  // One item's delivery (fixes/stall p2: factored out of the pass so a repair touches only the item it names). The
  // caller holds the delegation's lock and has re-read both records. `stop`: the items after it wait (a retry is due
  // later, or a transient failure kept the order).
  private async deliverItem(c: { uid: string; parent: { workspace: string; workflow: string; run: string }; record: RunRecord; d: Delegation; child: ChildRef; cws: Workspace; cref: RunRef; items: DeliveryItem[]; open: boolean; exec: ExecStore }, it: DeliveryItem, o: { manual?: boolean; quiet?: boolean }): Promise<{ notes: string[]; stop: boolean }> {
    const { uid, parent, record, d, child, cws, cref, items, open, exec } = c
    const out: string[] = []
    const st = this.row(uid, it.item)
    // Recovered from the parent's own evidence: an outcome told is an outcome settled.
    const toldApplied = record.history.find(h => h.receipt === `delegation:${uid}:${it.item}:applied`)
    const toldRefused = record.history.find(h => h.receipt === `delegation:${uid}:${it.kind}:${it.index}:refused`)
    if (st && ['applied', 'refused', 'retired'].includes(st.state)) {
      if (st.relay === 'pending' && st.state !== 'retired') out.push(...await this.relaySafely(parent, d, it, st.state === 'applied' ? { state: 'applied', childUid: st.child ?? child.uid, childSeq: st.seq ?? 0 } : { state: 'refused', childUid: st.child ?? child.uid, childSeq: st.seq ?? 0, code: st.code, correction: st.correction === 1, reason: st.note ?? '', question: it.question }))
      return { notes: out, stop: false }
    }
    if (toldApplied || toldRefused) { this.journal(uid, it.item, toldApplied ? 'applied' : 'refused', { child: child.uid, note: 'recovered from the parent\'s record', relay: 'done', attempted: false }); return { notes: out, stop: false } }
    // The delegation was settled first (judged, closed, cancelled): nothing more is delivered; nothing is credited.
    if (!open) { this.journal(uid, it.item, 'retired', { child: child.uid, note: `not delivered: the delegation is ${record.cancelled ? 'of a cancelled run' : d.disposition ? `judged ${d.disposition.kind}` : 'closed'}`, code: 'delegation-settled', attempted: false }); out.push(`${uid}: ${it.item} retired (the delegation was settled first)`); return { notes: out, stop: false } }
    // Never delivered to another child than the one it was recorded for (a hand-back replaced it).
    if (it.child && it.child !== child.uid) {
      const reason = `it was recorded for ${it.child}; the delegation's child is now ${child.uid}`
      this.journal(uid, it.item, 'refused', { child: child.uid, note: reason, code: 'child-replaced', relay: 'pending', correction: false })
      out.push(...await this.relaySafely(parent, d, it, { state: 'refused', childUid: child.uid, childSeq: 0, code: 'child-replaced', correction: false, reason, question: it.question }))
      return { notes: out, stop: false }
    }
    // Wait for the next retry (in order: what follows waits too) unless a person asked for it now.
    // Said once per pass by the views (delegate show), not by every reconcile.
    if (st?.state === 'failed' && !o.manual && (st.exhausted || (st.next_retry && st.next_retry > now()))) {
      if (o.quiet === false) out.push(`${uid}: ${it.item} ${st.exhausted ? `exhausted after ${st.attempts} attempts` : `waits for its retry at ${st.next_retry}`} (blocked since ${st.first_blocked}; ${st.code ?? 'no code'}); ${items.length - items.indexOf(it) - 1} later item(s) wait behind it`)
      return { notes: out, stop: true }
    }
    const receipt = DelegateStore.receiptOf(uid, it.item)
    // An uncertain earlier write: the child's receipt first.
    const childNow = (await readRun(await runSpace(cws, cref), cref).catch(() => null))?.record
    const already = childNow?.history.find(h => h.receipt === receipt)
    if (already) {
      this.journal(uid, it.item, 'applied', { child: child.uid, seq: already.seq, note: 'found applied by its receipt', relay: 'pending' })
      out.push(`${uid}: ${it.item} was already applied (child seq ${already.seq})`, ...await this.relaySafely(parent, d, it, { state: 'applied', childUid: child.uid, childSeq: already.seq }))
      return { notes: out, stop: false }
    }
    const source = { kind: 'delegation' as const, route: 'direct' as const, delegation: d.uid, item: it.item, at: now() }
    let op: Record<string, unknown>, by: string
    if (it.kind === 'answer') {
      const a = d.answers.find(x => x.n === it.index)!
      by = a.by
      op = { op: 'question.answer', question: a.question, text: a.text, from: a.from, source, delegation: { uid: d.uid, answer: a.n }, receipt, ...(a.scope ? { scope: a.scope } : {}) }
    } else if (it.kind === 'instruction') {
      const i = d.instructions.find(x => x.n === it.index)!
      by = i.by
      op = { op: 'instruction.receive', text: i.text, from: i.from, source, receipt }
    } else {
      const r = d.revisions!.find(x => x.n === it.index)!
      by = r.by
      op = { op: 'correction.receive', delegation: { uid: d.uid, revision: r.n }, result: { seq: r.childSeq }, text: r.instruction, reason: r.reason, from: r.from, source, receipt }
    }
    let applied: { seq: number } | null = null
    try {
      const r = await runOp(cws, cref, op as never, { by, via: 'delegation' })
      applied = { seq: r.record.history.find(h => h.receipt === receipt)?.seq ?? r.record.seq }
    } catch (e) {
      const p = permanence(e, it.kind, childNow)
      if (p.permanent) {
        this.journal(uid, it.item, 'refused', { child: child.uid, seq: childNow?.seq ?? null, note: p.reason.slice(0, 500), code: p.code, relay: 'pending', correction: p.correction })
        out.push(`${uid}: ${it.item} refused by the child (${p.code}) — ${p.reason.split('\n')[0].slice(0, 200)}`, ...await this.relaySafely(parent, d, it, { state: 'refused', childUid: child.uid, childSeq: childNow?.seq ?? 0, code: p.code, correction: p.correction, reason: p.reason, question: it.question }))
        return { notes: out, stop: false }
      }
      // Transient: kept in order with backoff; exhausted after MAX_ATTEMPTS (the owner is told once).
      const tries = (st?.attempts ?? 0) + 1
      const exhausted = tries >= MAX_ATTEMPTS
      this.journal(uid, it.item, 'failed', { child: child.uid, note: (e as Error).message.slice(0, 500), code: p.code, nextRetry: exhausted ? null : new Date(Date.now() + backoff(tries)).toISOString(), exhausted, relay: null })
      out.push(`${uid}: ${it.item} not delivered (attempt ${tries}${exhausted ? ', exhausted' : ''}): ${(e as Error).message.split('\n')[0].slice(0, 200)}; ${items.length - items.indexOf(it) - 1} later item(s) wait behind it`)
      if (exhausted) out.push(this.alertOnce(uid, it.item, record, d, `${it.item} could not be delivered after ${tries} attempts (${p.code ?? 'no code'}; first blocked ${st?.first_blocked ?? now()})`))
      return { notes: out, stop: true }
    }
    // Applied: settled with its relay owed in one write; the relay and the child's scheduling follow, apart.
    this.journal(uid, it.item, 'applied', { child: child.uid, seq: applied.seq, relay: 'pending' })
    out.push(`${uid}: ${it.item} applied to ${cref.workflow}/${cref.run} at seq ${applied.seq} (directly)`, ...await this.relaySafely(parent, d, it, { state: 'applied', childUid: child.uid, childSeq: applied.seq }))
    try { await exec.continue(cws, cref) } catch (e) { out.push(`${uid}: ${it.item} applied; the child's continuation is the reconcile's (${(e as Error).message.slice(0, 160)})`) }
    return { notes: out, stop: false }
  }
  // ---- inspection and guarded repair (fixes/stall p2, docs/delegation.md *Repairing a stalled transfer*) ----------
  //
  // `inspect`: the evidence Observer sees for one delegation (every item, or one), with the repair each item would get.
  // `repair`: the recovery role's guarded repair of ONE item, under the delegation's lock, after both records and the
  // journal are read again. It needs the incident, the item's receipt, the bound child and both sequence numbers the
  // caller acted on; anything changed returns the fresh evidence and writes nothing. Each repair has a durable receipt
  // `repair:<incident>:<item receipt>` (lrepairs: who, why, the evidence, the operation, the outcome); a repeat returns
  // the recorded outcome, and one interrupted after `started` is completed from the records (every operation is
  // idempotent by the item's own receipts). It never authors an answer, lifts a hold or publishes anything.
  async inspect(ws: Workspace, ref: RunRef, id: string, o: { item?: string } = {}): Promise<DeliveryEvidence & { proposals: Record<string, RepairProposal> }> {
    const { record, d } = await this.parentDelegation(await runSpace(ws, ref), ref, id)
    const ev = this.deliveryEvidence(ws.reg.id, record, d, await this.childRead(d), { all: true, ...(o.item ? { item: o.item } : {}) })
    return { ...ev, proposals: Object.fromEntries(ev.items.map(it => [it.item, proposeRepair(it, ev)])) }
  }

  private async childRead(d: Delegation): Promise<{ record: RunRecord | null; why?: string; deleted?: boolean }> {
    if (!d.child) return { record: null, why: 'no child is bound' }
    if (d.child.instance) return { record: null, why: `the child runs on installation ${d.child.instance}` }
    try {
      const cws = await this.workspace(d.child.workspace)
      const cref = { workflow: d.child.workflow, run: d.child.run }
      const space = await runSpace(cws, cref)
      const record = (await readRun(space, cref)).record ?? null
      if (!record && space.copyOf?.deleted) return { record: null, deleted: true, why: `the child was deleted on ${space.copyOf.deleted.at}` }
      return record ? { record } : { record: null, why: `the child ${d.child.workflow}/${d.child.run} cannot be read here` }
    } catch (e) { return { record: null, why: (e as Error).message.slice(0, 200) } }
  }

  // Who may repair (fixes/stall p2): only the open attempt of a run of the installed recovery role's workflow
  // (`<area>/roles.json` recovery), whose request (a submission) names this target and this incident — the assignment
  // Observer made. A name alone grants nothing.
  async recoveryActor(attemptId: string | undefined, incident: string, target: { workspace: string; ref: RunRef }): Promise<{ by: string; attempt: string; run: string }> {
    const exec = this.ctx.exec
    if (!exec) throw new RequestError(409, 'a repair runs where the executor\'s stores are (the coordinator)', { code: 'delegate-target' })
    if (!attemptId) throw new RequestError(403, 'a repair is recorded by the recovery run\'s open attempt (WFE_ATTEMPT, or --attempt); a name alone grants nothing', { code: 'repair-actor' })
    const a = exec.attemptRow(attemptId)
    if (!a || a.state === 'ended') throw new RequestError(403, `attempt ${attemptId} is not an open attempt on this host`, { code: 'repair-actor' })
    const { loadRoles } = await import('./summon.ts')
    const role = (await loadRoles(this.ctx.area))?.roles.recovery
    if (!role?.workflow) throw new RequestError(403, 'the recovery role is not filled here (roles.json); nobody repairs a delegation', { code: 'repair-actor' })
    const roleWs = role.workspace ?? role.project
    if (a.workspace !== roleWs || a.workflow !== role.workflow) throw new RequestError(403, `attempt ${a.id} belongs to ${a.workspace} ${a.workflow}/${a.run}, not to the recovery role's workflow ${role.project}/${role.workflow}`, { code: 'repair-actor' })
    const own = (await readRun(await runSpace(await this.workspace(a.workspace), { workflow: a.workflow, run: a.run }), { workflow: a.workflow, run: a.run })).record
    if (!own) throw new RequestError(403, `the recovery run ${a.workflow}/${a.run} cannot be read`, { code: 'repair-actor' })
    const src = own.input.source as { kind?: string; subject?: string; about?: string } | undefined
    const subject = `${target.workspace}:${target.ref.workflow}/${target.ref.run}`
    if (src?.kind !== 'submission' || src.subject !== subject || !String(src.about ?? '').includes(incident)) throw new RequestError(403, `the recovery run ${a.workflow}/${a.run} was assigned ${src?.kind === 'submission' ? `${src.subject ?? 'no target'} (${src.about ?? 'no incident'})` : 'nothing by Observer'}, not incident ${incident} on ${subject}`, { code: 'repair-actor' })
    return { by: own.executor.name, attempt: a.id, run: uidOf(own) }
  }

  async repair(ws: Workspace, ref: RunRef, id: string, o: { item: string; incident: string; reason: string; childUid: string; receipt: string; parentSeq: number; childSeq: number; actor: { by: string; attempt: string; run: string } }): Promise<RepairResult> {
    if (!this.ctx.exec) throw new RequestError(409, 'a repair runs where the executor\'s stores are (the coordinator)', { code: 'delegate-target' })
    if (!o.incident.trim() || !o.reason.trim()) throw new RequestError(400, 'a repair names its incident and its reason', { code: 'repair-shape' })
    const { d: d0 } = await this.parentDelegation(await runSpace(ws, ref), ref, id)
    const key = join(this.ctx.area, '.local', 'delegate', 'delivering', sha256(d0.uid).slice(0, 24))
    try { return await withLock(key, () => this.repairLocked(ws, ref, id, o), { what: `the delivery of ${d0.uid}`, timeoutMs: 20_000 }) } catch (e) {
      if (e instanceof LockTimeout) throw new RequestError(409, `another process is delivering ${d0.uid} now; inspect again and repeat the repair with the fresh evidence`, { code: 'repair-busy' })
      throw e
    }
  }

  private async repairLocked(ws: Workspace, ref: RunRef, id: string, o: Parameters<DelegateStore['repair']>[3]): Promise<RepairResult> {
    const exec = this.ctx.exec!
    const space = await runSpace(ws, ref)
    const { record, d } = await this.parentDelegation(space, ref, id)
    const fresh = async () => { const r = await this.parentDelegation(space, ref, id); return this.deliveryEvidence(ws.reg.id, r.record, r.d, await this.childRead(r.d), { item: o.item }) }
    const ev = this.deliveryEvidence(ws.reg.id, record, d, await this.childRead(d), { item: o.item })
    const it = ev.items.find(x => x.item === o.item)
    const id0 = `repair:${o.incident}:${o.receipt}`
    const prior = this.all<RepairRow>('SELECT * FROM lrepairs WHERE id = ?', id0)[0]
    if (prior && prior.state !== 'started') return { receipt: id0, operation: prior.operation, outcome: prior.outcome, state: prior.state, written: false, recorded: true, detail: prior.detail ?? '', evidence: ev }
    const refuse = (code: string, why: string): RepairResult => ({ receipt: id0, operation: 'none', outcome: code, state: 'refused', written: false, recorded: false, detail: why, evidence: ev })
    // The target as the caller saw it, or nothing is written.
    if (ev.scope !== 'direct') return refuse('not-direct', `delegation ${d.uid} is ${ev.scope}: only an open local delegation WFE delivers is repaired here`)
    if (ev.binding.state !== 'bound' || ev.binding.childUid !== o.childUid) return refuse('binding-changed', `the delegation's child is ${ev.binding.childUid ?? 'none'} (${ev.binding.state}${ev.binding.problem ? `: ${ev.binding.problem}` : ''}), not ${o.childUid}`)
    if (!it) return refuse('unknown-item', `${d.uid} has no item ${o.item}`)
    if (it.receipt !== o.receipt) return refuse('receipt-mismatch', `${o.item}'s receipt is ${it.receipt}, not ${o.receipt}`)
    if (ev.store !== 'ok') return refuse('journal-unavailable', ev.storeProblem ?? 'the delivery journal cannot be read')
    if (!prior && (ev.seqs.parent !== o.parentSeq || ev.seqs.child !== o.childSeq)) return refuse('stale', `the records moved since the evidence you acted on: parent seq ${ev.seqs.parent} (you saw ${o.parentSeq}), child seq ${ev.seqs.child} (you saw ${o.childSeq}); inspect again`)
    const p = proposeRepair(it, ev)
    // No operation fits: nothing is written, the repair journal included (a later repair on fresh evidence may fit).
    if (p.operation === 'none' && !prior) return { ...refuse('no-repair', p.why), ...(p.remaining ? { remaining: p.remaining } : {}) }
    const at = now()
    const evidence = JSON.stringify({ parentSeq: ev.seqs.parent, childSeq: ev.seqs.child, receipt: it.receipt, journal: it.journal.state, application: it.application, outcome: it.outcome.type, takeUp: it.takeUp.state, settlement: it.settlement.state })
    if (!prior) this.run('INSERT INTO lrepairs (id, uid, item, incident, by, actor, reason, evidence, operation, state, outcome, detail, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id0, d.uid, it.item, o.incident, o.actor.by, JSON.stringify(o.actor), o.reason.slice(0, 1000), evidence, p.operation, 'started', 'started', p.why.slice(0, 500), at, at)
    const notes: string[] = []
    const child = d.child!
    const cws = await this.workspace(child.workspace)
    const cref = { workflow: child.workflow, run: child.run }
    const di = itemsOf(d).find(x => x.item === it.item)!
    const parent = { workspace: ws.reg.id, workflow: ref.workflow, run: ref.run }
    let state: 'done' | 'refused' = 'done'
    try {
      switch (p.operation) {
        case 'journal-from-child':
          this.journal(d.uid, it.item, 'applied', { child: child.uid, seq: it.application.childSeq, note: `restored from the child's receipt (repair ${o.incident})`, relay: it.outcome.type ? 'done' : 'pending', attempted: false })
          if (!it.outcome.type) notes.push(...await this.relaySafely(parent, d, di, { state: 'applied', childUid: child.uid, childSeq: it.application.childSeq ?? 0 }))
          break
        case 'relay': {
          const row = this.row(d.uid, it.item)!
          notes.push(...await this.relaySafely(parent, d, di, row.state === 'applied' ? { state: 'applied', childUid: row.child ?? child.uid, childSeq: row.seq ?? 0 } : { state: 'refused', childUid: row.child ?? child.uid, childSeq: row.seq ?? 0, code: row.code, correction: row.correction === 1, reason: row.note ?? '', question: di.question }))
          break
        }
        case 'retry': {
          const r = await this.deliverItem({ uid: d.uid, parent, record, d, child, cws, cref, items: itemsOf(d), open: true, exec }, di, { manual: true, quiet: false })
          notes.push(...r.notes)
          break
        }
        case 'continue-child': { const j = (await exec.continue(cws, cref)).job; notes.push(j ? `the scheduler queued job ${j.id} (${j.kind}, ${j.state}) for the child` : 'the scheduler queued nothing for the child (its own state decides)'); break }
        case 'continue-parent': { const j = (await exec.continue(space, ref)).job; notes.push(j ? `the scheduler queued job ${j.id} (${j.kind}, ${j.state}) for the parent` : 'the scheduler queued nothing for the parent (its own state decides)'); break }
        default: state = 'refused'; notes.push(p.why)
      }
    } catch (e) { notes.push(`the ${p.operation} failed: ${(e as Error).message.slice(0, 300)}`); state = 'refused' }
    const after = await fresh()
    const a = after.items.find(x => x.item === it.item)
    const outcome = p.operation === 'none' ? 'no-write' : !a ? 'resolved' : a.resolved ? 'resolved' : `${a.journal.state}${a.journal.relay === 'pending' ? ', relay owed' : ''}${a.outcome.type ? `, told ${a.outcome.type}` : ''}`
    this.run('UPDATE lrepairs SET state = ?, outcome = ?, detail = ?, updated = ? WHERE id = ?', state, outcome, [p.why, ...notes].join('\n').slice(0, 2000), now(), id0)
    return { receipt: id0, operation: p.operation, outcome, state, written: p.operation !== 'none', recorded: true, detail: [p.why, ...notes].join('\n'), evidence: after, ...(p.remaining ? { remaining: p.remaining } : {}) }
  }

  // A relay that fails stays owed (retried by the next pass); after MAX_ATTEMPTS the owner is told once.
  private async relaySafely(parent: { workspace: string; workflow: string; run: string }, d: Delegation, it: { item: string; kind: 'answer' | 'instruction' | 'revision'; index: number }, o: Parameters<DelegateStore['relayOutcome']>[3]): Promise<string[]> {
    try { return [await this.relayOutcome(parent, d, it, o)] } catch (e) {
      this.relayFailed(d.uid, it.item, (e as Error).message)
      const st = this.row(d.uid, it.item)
      const out = [`${d.uid}: ${it.item} ${o.state}; telling the parent failed (retried): ${(e as Error).message.slice(0, 200)}`]
      if ((st?.relay_attempts ?? 0) >= MAX_ATTEMPTS) out.push(this.alertOnce(d.uid, `${it.item}:relay`, null, d, `the ${o.state === 'applied' ? 'application' : 'refusal'} of ${it.item} could not be recorded on the parent after ${st?.relay_attempts} attempts`))
      return out
    }
  }
  // The owner's alert for a blocked transfer (until P2's Observer owns it): once per blocking receipt, with both runs
  // and the next safe check, never the item's words. Its own failure is recorded apart and changes no item.
  private alertOnce(uid: string, item: string, record: RunRecord | null, d: Delegation, what: string): string {
    const id = DelegateStore.receiptOf(uid, item.replace(/:relay$/, ''))
    // fixes/stall p2: once `<area>/delivery.json` says {"alerts": "observer"}, Observer sends this alert (same event and
    // key) from the transfer evidence, and nothing is written here: a failed or routeless alert stays its to send.
    if (deliveryAlertsOwner(this.ctx.area) === 'observer') return `${uid}: ${item} — the owner alert is Observer's (delivery.json)`
    const st = this.all<{ alerted: string | null }>('SELECT alerted FROM ldeliveries WHERE id = ?', id)[0]
    if (st?.alerted && !st.alerted.startsWith('failed')) return `${uid}: ${item} — the owner was already alerted (${st.alerted})`
    const parentRef = record ? `${record.project}/${record.workflow}/${record.run}` : uid.split('#')[0]
    const childRef = d.child ? `${d.child.project}/${d.child.workflow}/${d.child.run}` : '(no child)'
    const text = `Delegation ${uid}: ${what}. Parent ${parentRef}, child ${childRef}. Check: agdev core delegate show ${uid.split('#')[0].split('/').slice(1).join('/')} ${d.id} --workspace ${uid.split('/')[0]}; retry by hand with agdev core delegate sync --retry once the cause is gone.`
    let status: string
    try { status = ownerAlert({ area: this.ctx.area, event: 'delegation-delivery', key: `${id}${item.endsWith(':relay') ? ':relay' : ''}`, text }) } catch (e) { status = `failed: ${(e as Error).message.slice(0, 200)}` }
    this.run('UPDATE ldeliveries SET alerted = ?, updated = ? WHERE id = ?', `${status} ${now()}`, now(), id)
    return `${uid}: ${item} — owner alert ${status}`
  }

  // fixes/stall p1: what the journal says of each open direct delegation's items that are not settled and told,
  // keyed by delegation id and item, for the status (shared/status.ts StatusFacts.deliveries).
  deliveryFacts(rec: Pick<RunRecord, 'delegations'>): Record<string, Record<string, { outcome: string; code: string | null; attempts: number | null; firstBlocked: string | null; nextRetry: string | null; blocker: string | null }>> {
    const out: Record<string, Record<string, { outcome: string; code: string | null; attempts: number | null; firstBlocked: string | null; nextRetry: string | null; blocker: string | null }>> = {}
    for (const d of Object.values(rec.delegations ?? {})) {
      if (d.disposition || d.closed || d.delivery !== 'direct' || d.target.instance) continue
      for (const it of itemsOf(d)) {
        const o = this.outcomeOf(d, it.item)
        // Recorded before p1: only what the journal shows failing, or blocked behind a failing item, is open.
        if (!it.child && !(['retrying', 'exhausted'].includes(o.outcome) || (o.outcome === 'pending' && o.blocker) || (o.outcome === 'refused' && o.relay === 'pending'))) continue
        if (o.outcome === 'applied' && o.relay === 'told') continue
        ;(out[d.id] ??= {})[it.item] = { outcome: o.relay === 'pending' ? `${o.outcome}, not yet told` : o.outcome, code: o.code ?? null, attempts: o.attempts ?? null, firstBlocked: o.firstBlocked ?? null, nextRetry: o.nextRetry ?? null, blocker: o.blocker?.item ?? null }
      }
    }
    return out
  }

  // fixes/stall p2: the evidence of one local direct delegation's transfers, for Observer (the observation) and the
  // recovery role (agdev core delegate inspect). Facts only, from the parent's record (the authority), the child's
  // record, the journal and the executor's rows: identities and sequence numbers, each item's place in the queue, its
  // journal facts, its application, the outcome told to the parent, the child's take-up and an independent
  // settlement. Never an item's words or a raw error text. `all`: also the resolved items (inspection); otherwise only
  // the unresolved ones. `child`: the child's record as the caller read it (null: not readable here, with why).
  deliveryEvidence(parentWs: string, rec: RunRecord, d: Delegation, child: { record: RunRecord | null; why?: string; deleted?: boolean }, o: { all?: boolean; item?: string } = {}): DeliveryEvidence {
    const parentUid = uidOf(rec)
    const scope: DeliveryEvidence['scope'] = d.target.instance ? 'peer' : d.delivery !== 'direct' ? 'old-route' : (!isOpenDelegationLocal(d) || rec.cancelled) ? 'closed' : 'direct'
    const c = child.record
    const binding: DeliveryEvidence['binding'] = !d.child ? { state: 'unbound', childUid: null, problem: null }
      : child.deleted ? { state: 'deleted', childUid: d.child.uid, problem: child.why ?? null }
      : !c ? { state: 'unreadable', childUid: d.child.uid, problem: child.why ?? 'the child cannot be read here' }
      : uidOf(c) !== d.child.uid ? { state: 'mismatch', childUid: d.child.uid, problem: `the child's record is ${uidOf(c)} now` }
      : { state: 'bound', childUid: d.child.uid, problem: null }
    const readable = binding.state === 'bound' ? c : null
    let rows: Delivery[] | null = null, store: 'ok' | 'unavailable' = 'ok', storeProblem: string | null = null
    try { rows = this.deliveries(d.uid) } catch (e) { store = 'unavailable'; storeProblem = (e as Error).message.slice(0, 200) }
    const repairs = (() => { try { return this.repairs(d.uid) } catch { return [] } })()
    const jobOf = (ws: string | undefined, ref: { workflow: string; run: string } | null) => {
      if (!ws || !ref || !this.ctx.exec) return null
      try { const j = this.ctx.exec.runRows(ws, ref).jobs.find(x => x.state === 'queued' || x.state === 'claimed'); return j ? { id: j.id, kind: j.kind, state: j.state, created: j.created } : null } catch { return null }
    }
    const links = relayLinks(rec).filter(l => l.delegation === d.id)
    const obligations = questionObligations(d, relayLinks(rec), { undelivered: new Set((rows ?? []).filter(r => r.state !== 'applied').map(r => r.item)) })
    const its = itemsOf(d)
    const out: ItemEvidence[] = []
    let queue = 0, head: string | null = null
    for (const it of its) {
      const row = rows?.find(r => r.item === it.item)
      const told = [...d.events].reverse().find(e => (e.type === 'applied' || e.type === 'answer-refused') && e.item === it.item)
      const receipt = DelegateStore.receiptOf(d.uid, it.item)
      const applied = readable?.history.find(h => h.receipt === receipt)
      const rec0 = it.kind === 'answer' ? d.answers.find(x => x.n === it.index) : it.kind === 'instruction' ? d.instructions.find(x => x.n === it.index) : d.revisions?.find(x => x.n === it.index)
      // The child's take-up of what was applied, and an independent settlement of the question.
      let takeUp: ItemEvidence['takeUp'] = { state: readable ? 'pending' : 'unavailable', at: null }
      let settlement: ItemEvidence['settlement'] = { state: 'open', at: null }
      let question: string | null = null, questionEvent: number | null = null
      if (it.kind === 'answer') {
        const a = d.answers.find(x => x.n === it.index)!
        question = a.question; questionEvent = a.event
        const q = readable?.questions[a.question]
        if (q) {
          const i = q.answers.findIndex(x => x.delegation?.uid === d.uid && x.delegation.answer === it.index)
          // Another answer of this same delegation (a correction, a later item) supersedes; anyone else's settles it elsewhere.
          const ours = (x: { delegation?: { uid: string } } | undefined) => x?.delegation?.uid === d.uid
          if (q.takenUp && i >= 0 && q.takenUp.answer === i) takeUp = { state: 'taken-up', at: q.takenUp.at }
          else if (q.takenUp) { takeUp = { state: 'other-answer', at: q.takenUp.at }; settlement = { state: ours(q.answers[q.takenUp.answer]) ? 'superseded' : 'answered-elsewhere', at: q.takenUp.at } }
          else if (q.withdrawn) { takeUp = { state: 'withdrawn', at: q.withdrawn.at }; settlement = { state: 'withdrawn', at: q.withdrawn.at } }
          else if (i < 0 && q.answers.length) settlement = { state: q.answers.every(x => ours(x)) ? 'superseded' : 'answered-elsewhere', at: q.answers.at(-1)!.at }
        } else if (readable) takeUp = { state: 'unavailable', at: null }
        const ob = obligations.find(x => x.question === a.question)
        if (ob && ['answered-elsewhere', 'withdrawn', 'ended'].includes(ob.why) && settlement.state === 'open') settlement = { state: ob.why as 'answered-elsewhere' | 'withdrawn' | 'ended', at: ob.since }
      } else if (it.kind === 'instruction' && readable) {
        const x = Object.values(readable.instructions ?? {}).find(i => i.source?.kind === 'delegation' && i.source.delegation === d.uid && i.source.item === it.item)
        takeUp = x?.ack ? { state: 'acknowledged', at: x.ack.at } : { state: x ? 'pending' : 'absent', at: null }
      } else if (it.kind === 'revision' && readable) {
        const x = Object.values(readable.corrections ?? {}).find(k => k.delegation?.uid === d.uid && k.delegation.revision === it.index)
        takeUp = x?.addressed ? { state: 'addressed', at: x.addressed.at } : x?.takenUp ? { state: 'taken-up', at: x.takenUp.at } : { state: x ? 'pending' : 'absent', at: null }
      }
      if (readable && (readable.cancelled || readable.execution.state === 'completed') && settlement.state === 'open' && takeUp.state === 'pending') settlement = { state: 'child-ended', at: readable.updated }
      const ob = question ? obligations.find(x => x.question === question) : undefined
      const delivered = (row && ['applied', 'refused', 'retired'].includes(row.state)) || !!told || !!applied
      const correctionOwed = told?.type === 'answer-refused' && told.correction === true && ob?.why === 'correction-owed' && ob.answer === it.index
      const resolved = settlement.state !== 'open' || row?.state === 'retired'
        || (told?.type === 'answer-refused' && !correctionOwed)
        || ((told?.type === 'applied' || (row?.state === 'applied' && row.relay !== 'pending') || (!row && !it.child && !!applied)) && ['taken-up', 'acknowledged', 'addressed', 'other-answer', 'withdrawn'].includes(takeUp.state))
      // A settled delegation's items are history: listed only when asked for (inspection).
      if (scope !== 'direct' && !o.all && o.item !== it.item) continue
      if (!delivered) { queue++; head ??= it.item }
      if (resolved && !o.all && o.item !== it.item) continue
      if (o.item && o.item !== it.item) continue
      out.push({
        item: it.item, kind: it.kind, number: it.index, receipt, question, questionEvent,
        recorded: { at: rec0?.at ?? null, parentSeq: it.seq, forChild: it.child ?? null },
        queue: delivered ? null : { position: queue, head: head === it.item, behind: head !== it.item ? head : null },
        journal: store === 'unavailable' ? { state: 'unavailable', attempts: null, firstBlocked: null, lastAttempt: null, nextRetry: null, code: null, permanent: null, exhausted: false, relay: null, relayAttempts: null, alerted: null, owedSince: null }
          : !row ? { state: 'absent', attempts: null, firstBlocked: null, lastAttempt: null, nextRetry: null, code: null, permanent: null, exhausted: false, relay: null, relayAttempts: null, alerted: null, owedSince: null }
          : { state: row.state as ItemEvidence['journal']['state'], attempts: row.attempts, firstBlocked: row.first_blocked, lastAttempt: row.last_attempt, nextRetry: row.next_retry, code: row.code, permanent: row.code ? permanentCode(row.code) : null, exhausted: !!row.exhausted, relay: row.relay as 'pending' | 'done' | null, relayAttempts: row.relay_attempts, alerted: alertWord(row.alerted), owedSince: row.relay === 'pending' ? row.last_attempt ?? row.created : null },
        application: !readable ? { state: 'unavailable', childSeq: null } : applied ? { state: 'applied', childSeq: applied.seq } : { state: 'absent', childSeq: null },
        outcome: told ? { type: told.type as 'applied' | 'answer-refused', event: told.n, at: told.at, code: told.code ?? null, correction: told.type === 'answer-refused' ? !!told.correction : null, readByParent: !!told.takenUp } : { type: null, event: null, at: null, code: null, correction: null, readByParent: false },
        takeUp, settlement, obligation: ob ? { actor: ob.actor, why: ob.why, since: ob.since } : null,
        repairs: repairs.filter(x => x.item === it.item).map(x => ({ receipt: x.id, incident: x.incident, operation: x.operation, outcome: x.outcome, by: x.by, at: x.updated })),
        resolved,
      })
    }
    const parentRef = { workflow: rec.workflow, run: rec.run }
    const childRef = d.child ? { workflow: d.child.workflow, run: d.child.run } : null
    return {
      scope, parentUid, binding, store, storeProblem,
      seqs: { parent: rec.seq, child: readable?.seq ?? null },
      jobs: { parent: jobOf(parentWs, parentRef), child: d.child && !d.child.instance ? jobOf(d.child.workspace, childRef) : null },
      child: readable ? { hold: readable.control.hold ? { kind: readable.control.hold.kind, human: readable.control.hold.kind === 'stopped' || !!readable.control.hold.handoff } : null, attempt: readable.control.attempt?.id ?? null, execution: readable.execution.state, cancelled: !!readable.cancelled } : null,
      parent: { hold: rec.control.hold ? { kind: rec.control.hold.kind, human: rec.control.hold.kind === 'stopped' || !!rec.control.hold.handoff } : null, attempt: rec.control.attempt?.id ?? null, cancelled: !!rec.cancelled },
      personWaits: links.filter(l => l.state === 'open').map(l => ({ question: l.question, childQuestion: l.childQuestion, to: l.to, since: l.at })),
      queued: queue, head, items: out,
    }
  }

  // The requested item's outcome as the views and the commands report it (fixes/stall p1): from the parent's record
  // (the authority) and the journal (attempts, retries, the cause), never claiming more than either shows.
  outcomeOf(d: Delegation, item: string): ItemOutcome {
    const st = this.row(d.uid, item)
    const it = itemsOf(d).find(x => x.item === item)
    const told = [...d.events].reverse().find(e => (e.type === 'applied' || e.type === 'answer-refused') && e.item === item)
    const base = { item, receipt: DelegateStore.receiptOf(d.uid, item) }
    const blocker = (() => {
      if (!it) return null
      const before = itemsOf(d).filter(x => x.seq < it.seq).map(x => ({ x, s: this.row(d.uid, x.item) })).find(({ s }) => !s || s.state === 'failed')
      return before && before.s?.state === 'failed' ? { item: before.x.item, code: before.s.code, since: before.s.first_blocked } : null
    })()
    if (told?.type === 'applied') return { ...base, outcome: 'applied', childSeq: told.child.seq, next: 'the child\'s executor takes it up', relay: 'told' }
    if (told) return { ...base, outcome: 'refused', code: told.code ?? null, correction: !!told.correction, childSeq: told.child.seq || null, reason: told.text, next: told.correction ? 'the parent: send a corrected item' : 'nothing (settled on the child)', relay: 'told' }
    if (!st) return { ...base, outcome: 'pending', blocker, next: blocker ? `WFE: ${blocker.item} blocks it` : 'WFE: delivery not yet attempted', relay: null }
    if (st.state === 'applied') return { ...base, outcome: 'applied', childSeq: st.seq, next: 'the child\'s executor takes it up', relay: st.relay === 'pending' ? 'pending' : 'told' }
    if (st.state === 'refused') return { ...base, outcome: 'refused', code: st.code, ...(st.correction !== null ? { correction: st.correction === 1 } : {}), reason: st.note, next: st.relay === 'pending' ? 'WFE: tell the parent' : st.correction === 0 ? 'nothing (settled on the child)' : 'the parent: send a corrected item', relay: st.relay === 'pending' ? 'pending' : 'told' }
    if (st.state === 'retired') return { ...base, outcome: 'retired', code: st.code, reason: st.note, next: 'nothing', relay: null }
    return { ...base, outcome: st.exhausted ? 'exhausted' : 'retrying', code: st.code, reason: st.note, attempts: st.attempts, firstBlocked: st.first_blocked, nextRetry: st.next_retry, blocker, next: st.exhausted ? 'the owner: agdev core delegate sync --retry once the cause is gone' : `WFE: retried at ${st.next_retry}`, relay: null }
  }

  // ---- the relay --------------------------------------------------------------------------

  // Re-reads every parent record of every available workspace and indexes
  // its delegations: what a lost index row, or a dispatch recorded where the
  // index was not written, needs. Cheap enough for every reconcile.
  async rebuild(): Promise<string[]> {
    const notes: string[] = []
    const known = new Set(this.rows().map(r => r.uid))
    for (const reg of await this.registered()) {
      if (!(await available(reg))) continue
      const ws = new Workspace(reg)
      for (const s of await listRuns(ws).catch(() => [])) {
        if (s.problem) continue
        const rec = (await readRun(ws, { workflow: s.workflow, run: s.run }).catch(() => null))?.record
        for (const d of Object.values(rec?.delegations ?? {})) {
          this.index(reg.id, rec!, d)
          if (!known.has(d.uid)) notes.push(`delegation ${d.uid}: indexed from its record`)
        }
      }
    }
    return notes
  }

  // Relays what each bound child recorded since the last pass: one parent
  // entry per fact (by receipt), and a continuation for the facts that wake
  // the parent. A cancelled parent records nothing more; its index row
  // closes and the child stays readable.
  async relay(): Promise<string[]> {
    const notes: string[] = []
    for (const row of this.rows().filter(r => r.state === 'open' && !r.target_ws.startsWith('peer:'))) {
      try {
        notes.push(...await this.relayOne(row))
      } catch (e) {
        const msg = (e as Error).message
        if (row.problem !== msg) notes.push(`delegation ${row.uid}: ${msg}`)
        this.run('UPDATE delegations SET problem = ?, updated = ? WHERE uid = ?', msg.slice(0, 500), now(), row.uid)
      }
    }
    return notes
  }

  private async relayOne(row: IndexRow): Promise<string[]> {
    const ws = await this.workspace(row.parent_ws)
    const ref = { workflow: row.parent_workflow, run: row.parent_run }
    const space = await runSpace(ws, ref)
    let rec = (await readRun(space, ref)).record
    // fixes/longtask_board p3: a deleted parent was finished; nothing is relayed to it any more.
    if (space.copyOf?.deleted && (!rec || rec.cancelled || rec.execution.state === 'completed')) { this.run('UPDATE delegations SET state = \'closed\', problem = NULL, updated = ? WHERE uid = ?', now(), row.uid); return [`delegation ${row.uid}: closed, its parent was deleted`] }
    if (!rec) throw new Error(`the parent ${runKey(ref)} cannot be read`)
    let d = rec.delegations?.[row.delegation]
    if (!d) throw new Error(`the parent ${runKey(ref)} has no delegation ${row.delegation}`)
    if (rec.cancelled || d.closed) { this.run('UPDATE delegations SET state = \'closed\', problem = NULL, updated = ? WHERE uid = ?', now(), row.uid); return [`delegation ${row.uid}: closed with its parent`] }
    this.index(row.parent_ws, rec, d)
    if (!d.child) return []
    const cws = await this.workspace(d.child.workspace)
    const cref = { workflow: d.child.workflow, run: d.child.run }
    const cspace = await runSpace(cws, cref)
    const child = (await readRun(cspace, cref)).record
    if (!child && cspace.copyOf?.deleted) throw new Error(`the child ${d.child.project}/${runKey(cref)} was deleted on ${cspace.copyOf.deleted.at} (${cspace.copyOf.deleted.cancelled ? 'cancelled' : cspace.copyOf.deleted.state ?? 'finished'}) before its end was relayed, and its record is not on its project's default branch`)
    if (!child) throw new Error(`the child ${d.child.project}/${runKey(cref)} cannot be read`)
    if (uidOf(child) !== d.child.uid) throw new Error(`the child ${runKey(cref)} in ${d.child.workspace} is ${uidOf(child)}, not the bound ${d.child.uid}; nothing is relayed from another run`)
    const notes: string[] = []
    let woke = false
    // workflow_oriented p3: a child after a hand-back is told under its own receipts, from its start.
    const tag = d.previous?.length ? `${child.workflow}.${child.run}` : undefined
    // fixes/stall p1: once after the upgrade every child is read from its start, so a fact type added since (`answered`)
    // is not lost behind a cursor that had already passed it; receipts keep everything else recorded once.
    const since = row.child_uid === d.child.uid && (row.facts ?? 0) >= 1 ? row.relayed : 0
    for (const f of childFacts(d.uid, child, since, tag)) {
      if (rec!.history.some(h => h.receipt === f.receipt)) continue
      const event = f.event.type === 'completed' ? { ...f.event, manifest: await this.manifest(cspace, child) } : f.event
      const r = await runOp(space, ref, { op: 'delegation.event', delegation: d.id, event, receipt: f.receipt } as never, { by: 'wfe', via: 'delegation' })
      rec = r.record
      if (!r.duplicate) { notes.push(`delegation ${d.uid}: ${f.event.type} (child seq ${f.event.child.seq})`); if (WAKING.has(f.event.type)) woke = true }
    }
    d = rec!.delegations![d.id]
    this.run('UPDATE delegations SET relayed = max(relayed, ?), facts = 1, problem = NULL, updated = ? WHERE uid = ?', child.seq, now(), row.uid)
    this.index(row.parent_ws, rec!, d)
    if (woke || pendingEvents(d).length) {
      const job = await this.continuation(space, ref)
      if (job && woke) notes.push(`${runKey(ref)}: continuation queued (job ${job.id}, ${job.state})`)
    }
    return notes
  }

  // The parent's continuation for a relayed fact (docs/delegation.md): one
  // job per fact, by its receipt; nothing while the parent is held,
  // cancelled or executing (an attempt's end queues it then). The fact is one owed input among the others: the one scheduler entry
  // decides (fixes/chat_stall p1, ExecStore.continue).
  async continuation(ws: Workspace, ref: RunRef): Promise<JobRow | null> {
    return this.ctx.exec ? (await this.ctx.exec.continue(ws, ref)).job : null
  }

  // What a completed child hands back (docs/delegation.md): its outcome,
  // the final report and artifacts by hash (and the commit of the run
  // branch holding each, when that commit has it unchanged), its decision.
  async manifest(space: Workspace, child: RunRecord): Promise<ResultManifest> {
    const done = [...child.history].reverse().find(h => h.change.execution?.[1] === 'completed') as unknown as { outcome?: string } | undefined
    const graph = child.definition.revisions?.at(-1)?.effective ?? child.definition.effective
    const finalStep = Object.entries(graph?.nodes ?? {}).find(([, n]) => n.step?.kind === 'final-report')?.[0]
    const head = (await git(space.root, ['rev-parse', 'HEAD'])).stdout.trim() || null
    const fileOf = async (path: string): Promise<ManifestFile | null> => {
      try {
        const abs = await inside(space.root, path)
        const st = await lstat(abs)
        if (!st.isFile() || st.size > 512 * 1024 * 1024) return null
        const bytes = await readFile(abs)
        const h = sha256(bytes)
        // The commit holds it unchanged when HEAD's blob of it is the same bytes.
        const blob = head ? (await git(space.root, ['rev-parse', `HEAD:${path}`])).stdout.trim() : ''
        const same = blob ? (await git(space.root, ['hash-object', abs])).stdout.trim() === blob : false
        return { path, sha256: h, bytes: bytes.length, commit: same ? head : null }
      } catch { return null }
    }
    const report = finalStep && child.nodes[finalStep]?.document ? await fileOf(child.nodes[finalStep].document!.path) : null
    const artifacts: ManifestFile[] = []
    for (const p of [...new Set(child.artifacts.map(a => a.path))]) {
      if (report && p === report.path) continue
      const f = await fileOf(p)
      if (f) artifacts.push(f)
    }
    const last = child.decisions.at(-1)
    const body = { child: uidOf(child), execution: child.execution.state, outcome: done?.outcome ?? '', report, artifacts, decision: last ? { decision: last.decision, by: last.by, at: last.at } : null, branch: child.storage?.branch ?? null }
    return { digest: `sha256:${sha256(canonicalJson(body))}`, ...body }
  }

  // ---- the parent agent's operations --------------------------------------------------------

  // Answers a child's question. The child's own record decides whether the
  // question is still open: a closed one is refused here rather than sent.
  async answer(ws: Workspace, ref: RunRef, id: string, question: string, text: string, ctx: OpContext & { attempt?: string; because?: BecauseRef; receipt?: string; scope?: ScopeChoiceInput; scopeFrom?: string }): Promise<{ record: RunRecord; ref: RunRef; duplicate?: boolean; checked?: string }> {
    const { record: rec0, d } = await this.parentDelegation(ws, ref, id)
    // fixes/stall p3: the structured decision this answer carries: the person's choice on this run's linked question
    // (--scope-from, authority relay) or the operator's own (no attempt). The reducer checks both on this record.
    const scope = this.delegatedChoice(rec0, d, question, ctx)
    if (scope) text = ''
    // fixes/stall p1: a retry of a recorded answer is that answer (its current outcome), before anything else is checked.
    if (scope && ctx.receipt) {
      const seen = rec0.history.find(h => h.receipt === ctx.receipt)
      if (seen) {
        const was = d.answers.find(a => a.seq === seen.seq)?.scope
        if (seen.op === 'delegation.answer' && was && was.digest === scope.digest && JSON.stringify(was.approve) === JSON.stringify(scope.approve) && JSON.stringify(was.decline) === JSON.stringify(scope.decline)) return { record: rec0, ref, duplicate: true }
        throw new RequestError(409, `receipt ${ctx.receipt} already recorded another answer at seq ${seen.seq}; nothing was recorded`, { code: 'receipt-conflict', seq: seen.seq })
      }
    }
    const retry = scope ? null : parentRetry(rec0, ctx, { op: 'delegation.answer', delegation: id, question, text, because: ctx.because ?? null })
    if (retry) return { record: rec0, ref, duplicate: true }
    if (d.target.instance) {
      // improve_multinodes p2: over the link — checked (the peer applies
      // answers; the message fits) before anything is recorded, then queued
      // from the record. The remote run's own record decides whether the
      // question is still open; a closed one comes back as a refusal.
      await this.remotePreflight(d, 'answer', { run: d.child?.uid ?? '', question, answer: d.answers.length + 1, text, from: ctx.by ?? '', by: ctx.by ?? '', ...(scope ? { scope } : {}) })
      const r = await runOp(await runSpace(ws, ref), ref, { op: 'delegation.answer', delegation: id, question, text, ...(scope ? { scope } : {}), ...(ctx.because ? { because: ctx.because } : {}), ...(ctx.attempt ? { attempt: ctx.attempt } : {}), ...(ctx.receipt ? { receipt: ctx.receipt } : {}) } as never, ctx)
      await this.remoteQueue(r.record.delegations![id])
      return r
    }
    // fixes/stall p1: a new local answer is checked against the bound child first, with the child's own validation:
    // a deterministic refusal records nothing and says how to correct it. The child's lock rechecks it on delivery.
    let checked = 'not checked: no child is bound yet'
    if (d.child) {
      let child: { record: RunRecord; space: Workspace } | null = null, why = ''
      try { child = await this.child(d) } catch (e) { why = (e as Error).message }
      if (!child) checked = `not checked against the child: ${why || `${d.child.workflow}/${d.child.run} cannot be read here`}`
      else {
        const q = child.record.questions[question]
        const cref = { workflow: d.child.workflow, run: d.child.run }
        if (!q) throw new RequestError(409, `the child ${cref.workflow}/${cref.run} has no question ${question}; nothing was recorded`, { code: 'question-unknown' })
        if (['taken-up', 'withdrawn'].includes(questionState(q))) throw new RequestError(409, `the child's ${question} is ${questionState(q)}${q.withdrawn ? ` (${q.withdrawn.reason})` : q.takenUp ? ` (answered by ${q.answers[q.takenUp.answer]?.from ?? '?'} at ${q.answers[q.takenUp.answer]?.at ?? '?'})` : ''}; an answer is not sent to a closed question. Nothing was recorded`, { code: 'question-closed' })
        // fixes/stall p3: the child's bound question, with the binding this run was told; the child's lock checks again.
        const where = `the child's ${question} (${cref.workflow}/${cref.run})`
        if (q.scope) {
          const w = q.answers.at(-1)
          if (w) throw new RequestError(409, `${where} already has its scope decision (by ${w.scope?.decider ?? w.from} at ${w.at}, ${w.via ?? ''}); one decision stands. Nothing was recorded`, { code: 'scope-answered', same: !!(w.scope && scope && sameChoice(w.scope, scope)), winner: { decider: w.scope?.decider ?? w.from, at: w.at, via: w.via } })
          if (!scope) throw new RequestError(409, `${where} asks for a choice on scope proposal ${q.scope.version}: words cannot approve or decline it. Nothing was recorded. Relay the person's decision: agdev core run ask --relays ${id}:${question} …, then agdev core delegate answer … --scope-from <that question>`, { code: 'scope-answer-required', version: q.scope.version, digest: q.scope.digest, event: q.scope.event, keys: q.scope.keys })
          const told = questionEvent(d, question)?.scope
          if (!told || told.digest !== q.scope.digest || told.event !== q.scope.event) throw new RequestError(409, `${where} is bound to ${q.scope.version} (event ${q.scope.event}); this run was told ${told ? `${told.version} (event ${told.event})` : 'no binding'}. Nothing was recorded; read the child's question again (agdev core delegate show)`, { code: 'stale-proposal' })
          try { normalizeChoice(q.scope, scope, where) } catch (e) { if (e instanceof ScopeChoiceError) throw new RequestError(409, `${e.message}. Nothing was recorded.`, { code: e.code, ...e.detail }); throw e }
          checked = `checked against ${where} and scope proposal ${q.scope.version}`
        } else if (scope) throw new RequestError(409, `${where} is not bound to a scope proposal; it takes an answer in words`, { code: 'shape' })
        else {
          const pf = await import('./publicationFacts.ts')
          const b = await pf.boundProposal(child.space, cref, child.record, question)
          if (b.state !== 'none') throw new RequestError(409, `${where} asks about a scope proposal but was asked before fixes/stall p3: its binding cannot be proved. Nothing was recorded; ask the child to withdraw it and ask again with --scope-proposal (agdev core delegate instruct)`, { code: 'scope-binding-legacy' })
          checked = `checked against ${where} (open)`
        }
      }
    }
    const r = await runOp(await runSpace(ws, ref), ref, { op: 'delegation.answer', delegation: id, question, text, ...(scope ? { scope } : {}), ...(ctx.because ? { because: ctx.because } : {}), ...(ctx.attempt ? { attempt: ctx.attempt } : {}), ...(ctx.receipt ? { receipt: ctx.receipt } : {}), ...(d.child && !d.target.instance ? { child: d.child.uid } : {}) } as never, ctx)
    await this.deliverSoon(r.record.delegations?.[id])
    return { ...r, checked }
  }
  // fixes/stall p3: the decision a delegated answer carries, completed from this run's record.
  private delegatedChoice(rec: RunRecord, d: Delegation, question: string, ctx: OpContext & { attempt?: string; scope?: ScopeChoiceInput; scopeFrom?: string }): ScopeDecisionRecord | null {
    const qe = questionEvent(d, question)
    const by = ctx.by ?? rec.executor.name
    if (ctx.scopeFrom) {
      const lq = rec.questions[ctx.scopeFrom]
      if (!lq) throw new RequestError(404, `this run has no question ${ctx.scopeFrom}`)
      if (lq.relays?.delegation !== d.id || lq.relays.question !== question) throw new RequestError(409, `${ctx.scopeFrom} does not ask a person about ${d.id} ${question}; --scope-from names the linked question (run ask --relays ${d.id}:${question})`, { code: 'scope-authority-insufficient' })
      const w = lq.answers.at(-1)?.scope
      if (!w) throw new RequestError(409, `${ctx.scopeFrom} has no person's decision yet (${lq.answers.length ? 'answered in words, which decide nothing' : 'unanswered'}); relay once ${lq.to} has chosen`, { code: 'scope-authority-insufficient' })
      return { ...w, authority: { kind: 'relay', ref: ctx.scopeFrom }, transmitter: by }
    }
    if (!ctx.scope) return null
    if (!qe?.scope) throw new RequestError(409, `the child's ${question} is not bound to a scope proposal (as this run was told); it takes an answer in words`, { code: 'shape' })
    let n: ReturnType<typeof normalizeChoice>
    try { n = normalizeChoice(qe.scope, ctx.scope, `the child's ${question}`) } catch (e) { if (e instanceof ScopeChoiceError) throw new RequestError(409, `${e.message}. Nothing was recorded.`, { code: e.code, ...e.detail }); throw e }
    if (ctx.attempt) throw new RequestError(409, `an agent's own choice does not approve publication scope: ask the person (agdev core run ask --relays ${d.id}:${question} …), then relay their decision with --scope-from <question>. Nothing was recorded`, { code: 'scope-authority-insufficient' })
    return { ...n, version: qe.scope.version, digest: qe.scope.digest, event: qe.scope.event, decider: by, authority: { kind: 'operator', ref: by }, transmitter: by }
  }

  // cluster_teamwork p4: a recorded answer/instruction/correction of a
  // direct delegation is delivered at once when this process can; the
  // reconcile delivers whatever this misses.
  private async deliverSoon(d: Delegation | undefined): Promise<void> {
    if (!d || d.delivery !== 'direct' || d.target.instance) return
    await this.deliverOne(d.uid).catch(() => undefined)
  }

  // Judges the delegation (fix6): under the parent's lock, the result judged
  // is the latest one (or the one named, which must be it), its manifest the
  // one the caller assessed; `satisfied` is assessed first and refused with
  // the reminders unless `yes`. Correctness errors (a stale result, a result
  // returned for correction) are never passed with yes.
  async dispose(ws: Workspace, ref: RunRef, id: string, o: { disposition: string; note: string; event?: number; manifest?: string; yes?: boolean; advise?: boolean }, ctx: OpContext & { attempt?: string; receipt?: string }) {
    const space = await runSpace(ws, ref)
    const file = join(await inside(space.root, runDir(ref)), RUN_FILE)
    return withLock(file, async () => {
      const { record, d } = await this.parentDelegation(space, ref, id)
      const op = { op: 'delegation.dispose', delegation: id, disposition: o.disposition, note: o.note, ...(o.event !== undefined ? { event: o.event } : {}), ...(o.manifest ? { manifest: o.manifest } : {}), ...(ctx.attempt ? { attempt: ctx.attempt } : {}), ...(ctx.receipt ? { receipt: ctx.receipt } : {}) }
      const retransmitted = !!ctx.receipt && record.history.some(h => h.receipt === ctx.receipt)
      if (o.disposition === 'satisfied' && o.advise !== false && !o.yes && !retransmitted && !d.disposition) {
        const ev = o.event !== undefined ? d.events.find(e => e.n === o.event) : latestResult(d)
        const latest = latestResult(d)
        // Only a judgment the reducer would record is assessed; its own
        // refusal (stale, returned, closed) comes first.
        if (ev && ev.type === 'completed' && latest?.n === ev.n && (!o.manifest || o.manifest === ev.manifest?.digest) && !openRevisionOf(d)) {
          const a = await assessDelegation(this, record, d, ev)
          const rs = a ? assessmentReminders([a]) : []
          if (rs.length) throw new RequestError(409, reminderText(rs, `judging ${id} satisfied`), { code: 'reminder', boundaries: ['dispose'], reminders: rs, assessment: a })
        }
      }
      return runOpLocked(space, ref, op as never, ctx)
    }, { what: `run ${runKey(ref)}` })
  }

  // Returns the child's current completed result to the same child for
  // correction (fix6, `agdev core delegate revise`). The reducer checks the result's
  // identity and the delegation's state under the parent's lock; WFE
  // delivers it to the child (deliverOne), which records it and continues.
  async revise(ws: Workspace, ref: RunRef, id: string, o: { instruction: string; reason: string; event?: number; manifest?: string; because?: BecauseRef; followUp?: string; reopen?: boolean; evidence?: string }, ctx: OpContext & { attempt?: string; receipt?: string }) {
    const { record: rec0, d } = await this.parentDelegation(ws, ref, id)
    if (parentRetry(rec0, ctx, { op: 'delegation.revise', delegation: id, instruction: o.instruction, reason: o.reason, because: o.because ?? null })) return { record: rec0, ref, duplicate: true }
    if (d.target.instance) {
      const latest = latestResult(d)
      await this.remotePreflight(d, 'correction', { run: d.child?.uid ?? '', revision: (d.revisions?.length ?? 0) + 1, result: { seq: latest?.child.seq ?? 0, manifest: latest?.manifest?.digest ?? null }, instruction: o.instruction, reason: o.reason, from: ctx.by ?? '', by: ctx.by ?? '' })
    } else if (d.child) {
      const c = await this.child(d).catch(() => null)
      if (c?.record.cancelled) throw new RequestError(409, `the child ${d.child.workflow}/${d.child.run} is cancelled (${c.record.cancelled.reason}); a correction does not undo that`, { code: 'child-stopped' })
      if (c && c.record.control.attempt) throw new RequestError(409, `the child ${d.child.workflow}/${d.child.run} has attempt ${c.record.control.attempt.id} open; its result is not settled — wait for it to end`, { code: 'child-active' })
      if (c && c.record.execution.state !== 'completed' && !(c.record.corrections && Object.values(c.record.corrections).some(k => k.delegation?.uid === d.uid && !k.addressed))) throw new RequestError(409, `the child ${d.child.workflow}/${d.child.run} is ${c.record.execution.state} now, not completed; a correction returns a completed result`, { code: 'child-active' })
    }
    const r = await runOp(await runSpace(ws, ref), ref, { op: 'delegation.revise', delegation: id, instruction: o.instruction, reason: o.reason, ...(o.event !== undefined ? { event: o.event } : {}), ...(o.manifest ? { manifest: o.manifest } : {}), ...(o.because ? { because: o.because } : {}), ...(o.followUp ? { followUp: o.followUp } : {}), ...(o.reopen ? { reopen: true } : {}), ...(o.evidence ? { evidence: o.evidence } : {}), ...(ctx.attempt ? { attempt: ctx.attempt } : {}), ...(ctx.receipt ? { receipt: ctx.receipt } : {}), ...(d.child && !d.target.instance ? { child: d.child.uid } : {}) } as never, ctx)
    // A follow-up reopened a judged delegation (p17): its child's next
    // result is relayed again.
    const nd = r.record.delegations?.[id]
    if ((o.followUp || o.because || o.reopen) && nd) this.index(ws.reg.id, r.record, nd)
    if (nd?.target.instance) await this.remoteQueue(nd)
    else await this.deliverSoon(nd)
    return r
  }

  // What of a remote result can be verified here (improve_multinodes p2):
  // the commit it names is fetched from the repository it names into a
  // scratch repository, and each report/artifact the manifest records as in
  // that commit is read from it and hashed. A file the manifest records as
  // not committed, or committed elsewhere, cannot be verified by Git — its
  // hash is the child's claim. Nothing of the other installation is read
  // but its published Git content.
  // cluster_teamwork p2: and every shared output the result names, hashed
  // against this host's share.
  async verifyRemote(d: Delegation, ev = latestResult(d)): Promise<{ repository: string | null; commit: string | null; available: boolean; detail: string; files: { path: string; sha256: string; status: 'verified' | 'differs' | 'missing' | 'unverifiable'; detail: string }[]; outputs: { id: string; ref: string; manifest: string; status: 'verified' | 'altered' | 'missing' | 'unavailable'; detail: string }[] }> {
    const m = ev?.manifest
    if (!d.target.instance) throw new RequestError(409, `delegation ${d.id} is local; read its child's files with agdev core delegate file`)
    if (!m) throw new RequestError(409, `delegation ${d.id} has no result with a manifest yet`)
    const sh = await import('./shares.ts')
    sh.setShareArea(this.ctx.area)
    const outputs: { id: string; ref: string; manifest: string; status: 'verified' | 'altered' | 'missing' | 'unavailable'; detail: string }[] = []
    for (const o of m.remote?.outputs ?? []) { const r = await sh.checkRemoteOutput(o); outputs.push({ id: o.id, ref: o.ref, manifest: o.manifest, status: r.status, detail: r.detail }) }
    return { ...await this.verifyRemoteGit(m), outputs }
  }
  private async verifyRemoteGit(m: NonNullable<ReturnType<typeof latestResult>>['manifest'] & object): Promise<{ repository: string | null; commit: string | null; available: boolean; detail: string; files: { path: string; sha256: string; status: 'verified' | 'differs' | 'missing' | 'unverifiable'; detail: string }[] }> {
    const rm = m.remote
    const files = [...(m.report ? [m.report] : []), ...m.artifacts]
    if (!rm?.repository || !rm.commit) return { repository: rm?.repository ?? null, commit: rm?.commit ?? null, available: false, detail: 'the result names no repository and commit: nothing can be verified here', files: files.map(f => ({ path: f.path, sha256: f.sha256, status: 'unverifiable' as const, detail: 'no commit named' })) }
    const { mkdtemp, rm: remove } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { spawnSync } = await import('node:child_process')
    const dir = await mkdtemp(join(tmpdir(), 'wfe-verify-'))
    try {
      await git(dir, ['init', '--bare', '-q'])
      const f = await git(dir, ['fetch', '-q', '--depth=1', rm.repository, rm.commit], { timeoutMs: 120_000 })
      const has = (await git(dir, ['cat-file', '-e', `${rm.commit}^{commit}`])).code === 0
      if (!has) return { repository: rm.repository, commit: rm.commit, available: false, detail: `commit ${rm.commit} could not be fetched from ${rm.repository}: ${(f.stderr || f.stdout || `git exited ${f.code}`).trim().slice(0, 300)}`, files: files.map(x => ({ path: x.path, sha256: x.sha256, status: 'unverifiable' as const, detail: 'the commit is not available' })) }
      const out = files.map(x => {
        if (!x.commit) return { path: x.path, sha256: x.sha256, status: 'unverifiable' as const, detail: 'recorded as not committed: its hash is the child\'s claim' }
        const at = x.commit
        const r = spawnSync('git', ['cat-file', 'blob', `${at}:${x.path}`], { cwd: dir, maxBuffer: 600 * 1024 * 1024 })
        if (r.status !== 0) return { path: x.path, sha256: x.sha256, status: at === rm.commit ? 'missing' as const : 'unverifiable' as const, detail: at === rm.commit ? `not in ${at.slice(0, 10)}` : `recorded in ${at.slice(0, 10)}, which was not fetched` }
        const h = sha256(r.stdout)
        return { path: x.path, sha256: x.sha256, status: h === x.sha256 ? 'verified' as const : 'differs' as const, detail: h === x.sha256 ? `in ${at.slice(0, 10)}, bytes match` : `in ${at.slice(0, 10)} the bytes hash to ${h.slice(0, 12)}` }
      })
      return { repository: rm.repository, commit: rm.commit, available: true, detail: `fetched ${rm.commit.slice(0, 10)} from ${rm.repository}`, files: out }
    } finally { await remove(dir, { recursive: true, force: true }) }
  }

  // A further instruction to the child (agdev core delegate instruct): recorded on
  // the parent; delivered by WFE directly (deliverOne), or over the agdev
  // link to a remote child (improve_multinodes p2).
  async instruct(ws: Workspace, ref: RunRef, id: string, text: string, ctx: OpContext & { attempt?: string; because?: BecauseRef; receipt?: string }) {
    const { record: rec0, d } = await this.parentDelegation(ws, ref, id)
    if (parentRetry(rec0, ctx, { op: 'delegation.instruct', delegation: id, text, because: ctx.because ?? null })) return { record: rec0, ref, duplicate: true }
    if (d.target.instance) await this.remotePreflight(d, 'instruction', { run: d.child?.uid ?? '', instruction: d.instructions.length + 1, text, from: ctx.by ?? '', by: ctx.by ?? '' })
    const r = await runOp(await runSpace(ws, ref), ref, { op: 'delegation.instruct', delegation: id, text, ...(ctx.because ? { because: ctx.because } : {}), ...(ctx.attempt ? { attempt: ctx.attempt } : {}), ...(ctx.receipt ? { receipt: ctx.receipt } : {}), ...(d.child && !d.target.instance ? { child: d.child.uid } : {}) } as never, ctx)
    if (d.target.instance) await this.remoteQueue(r.record.delegations![id])
    else await this.deliverSoon(r.record.delegations![id])
    return r
  }

  // Cancels a remote child (improve_multinodes p2): asked over the link;
  // the other installation applies its ordinary cancellation and tells what
  // happened (applied, requested while an attempt stops, or refused — for a
  // run that completed first). A request not accepted yet is refused there.
  async cancelRemote(ws: Workspace, ref: RunRef, id: string, o: { reason: string; by: string }) {
    const { d } = await this.parentDelegation(ws, ref, id)
    if (!d.target.instance) throw new RequestError(409, `delegation ${id} is local; its child is cancelled on this host`)
    const { PeerStore, needPeerConfig } = await import('./peerlink.ts')
    if (!this.ctx.exec) throw new RequestError(409, 'a remote cancellation is sent where the executor\'s stores are (the coordinator)', { code: 'delegate-target' })
    const cfg = needPeerConfig(this.ctx.area)
    const link = new PeerStore({ area: this.ctx.area, registryFile: this.ctx.registryFile, exec: this.ctx.exec })
    try { return { delegation: d, ...link.cancelRemote(cfg, d, o) } } finally { link.close() }
  }

  // An operation to a remote child, before it is recorded: the peer applies
  // it, and its message fits the link. The remote record decides the rest.
  private async remotePreflight(d: Delegation, kind: 'answer' | 'instruction' | 'correction', body: Record<string, unknown>) {
    const { PeerStore, needPeerConfig } = await import('./peerlink.ts')
    const { peerOf } = await import('../shared/peers.ts')
    if (!this.ctx.exec) throw new RequestError(409, 'an operation to another installation is sent where the executor\'s stores are (the coordinator)', { code: 'delegate-target' })
    const cfg = needPeerConfig(this.ctx.area)
    const peer = peerOf(cfg, d.target.instance!)
    if (!peer) throw new RequestError(409, `instance ${d.target.instance} is not a configured peer of this installation`, { code: 'delegate-target' })
    const link = new PeerStore({ area: this.ctx.area, registryFile: this.ctx.registryFile, exec: this.ctx.exec })
    try {
      PeerStore.needCapability(link, peer, kind)
      // The size is checked with room for the names recorded beside the text.
      const pad = { ...body, from: `${String(body.from)}${'x'.repeat(80)}`, by: `${String(body.by)}${'x'.repeat(80)}` }
      PeerStore.checkSize(PeerStore.operationEnvelope(cfg, d, kind, Number(body[kind === 'correction' ? 'revision' : kind]), pad as never), `the ${kind === 'correction' ? 'correction' : kind}`)
    } finally { link.close() }
  }
  // Queues what the record now holds for a remote child (the pass repeats it).
  private async remoteQueue(d: Delegation): Promise<string[]> {
    if (!this.ctx.exec) return []
    const { PeerStore, loadPeerConfig } = await import('./peerlink.ts')
    const c = loadPeerConfig(this.ctx.area)
    if (!('config' in c)) return []
    const link = new PeerStore({ area: this.ctx.area, registryFile: this.ctx.registryFile, exec: this.ctx.exec })
    try { return link.ensureOperations(c.config, d) } catch { return [] } finally { link.close() }
  }

  async parentDelegation(ws: Workspace, ref: RunRef, id: string): Promise<{ record: RunRecord; d: Delegation }> {
    const record = (await readRun(await runSpace(ws, ref), ref)).record
    if (!record) throw new RequestError(409, `run ${runKey(ref)} cannot be read`)
    const d = record.delegations?.[id]
    if (!d) throw new RequestError(404, `run ${runKey(ref)} has no delegation ${id}${record.delegations ? ` (it has ${Object.keys(record.delegations).join(', ')})` : ''}`, { code: 'delegation-unknown' })
    return { record, d }
  }

  async child(d: Delegation): Promise<{ record: RunRecord; space: Workspace } | null> {
    if (!d.child) return null
    // A remote child's record is its installation's (improve_multinodes p1).
    if (d.child.instance) return null
    const cws = await this.workspace(d.child.workspace)
    const cref = { workflow: d.child.workflow, run: d.child.run }
    const space = await runSpace(cws, cref)
    const record = (await readRun(space, cref)).record
    if (!record) return null
    if (uidOf(record) !== d.child.uid) throw new RequestError(409, `the child ${runKey(cref)} in ${d.child.workspace} is another run now (${uidOf(record)}, bound ${d.child.uid})`)
    return { record, space }
  }

  // A file of the child's working copy, read for the parent's agent: inside
  // the child's copy, a regular file, and (when the delegation's events name
  // it) the bytes those events recorded.
  async childFile(d: Delegation, path: string): Promise<{ path: string; bytes: Buffer; sha256: string; expected: string | null }> {
    remoteFiles(d)
    const c = await this.child(d)
    if (!c) throw new RequestError(409, `delegation ${d.id} has no child yet`)
    const rel = normalizeRepoPath(path)
    if (!rel || rel === '.') throw new RequestError(400, `"${path}" is not a path inside the child's project`)
    const abs = await inside(c.space.root, rel)
    const st = await lstat(abs).catch(() => null)
    if (!st || !st.isFile() || st.isSymbolicLink() || !withinRoot(await realpath(c.space.root), await realpath(abs))) throw new RequestError(404, `${rel} is not a regular file of the child's working copy (${d.child!.workflow}/${d.child!.run})`)
    if (st.size > MAX_FILE) throw new RequestError(413, `${rel} is larger than ${MAX_FILE} bytes; use --out <file> to copy it`)
    return this.withKnown(d, rel, await readFile(abs))
  }

  private withKnown(d: Delegation, rel: string, bytes: Buffer) {
    const known = d.events.flatMap(e => [...(e.document ? [e.document] : []), ...(e.subject ?? []), ...(e.manifest ? [...(e.manifest.report ? [e.manifest.report] : []), ...e.manifest.artifacts] : [])]).filter(x => x.path === rel).at(-1)
    return { path: rel, bytes, sha256: sha256(bytes), expected: known?.sha256 ?? null }
  }

  // Copies a large file of the child to `out`, checked the same way.
  async copyChildFile(d: Delegation, path: string, out: string): Promise<{ path: string; sha256: string; bytes: number; expected: string | null }> {
    remoteFiles(d)
    const c = await this.child(d)
    if (!c) throw new RequestError(409, `delegation ${d.id} has no child yet`)
    const rel = normalizeRepoPath(path)
    if (!rel || rel === '.') throw new RequestError(400, `"${path}" is not a path inside the child's project`)
    const abs = await inside(c.space.root, rel)
    const st = await lstat(abs).catch(() => null)
    if (!st || !st.isFile() || st.isSymbolicLink()) throw new RequestError(404, `${rel} is not a regular file of the child's working copy`)
    const bytes = await readFile(abs)
    const { writeFile } = await import('node:fs/promises')
    await writeFile(out, bytes, { flag: 'wx' })
    const known = d.events.flatMap(e => [...(e.subject ?? []), ...(e.manifest ? [...(e.manifest.report ? [e.manifest.report] : []), ...e.manifest.artifacts] : [])]).filter(x => x.path === rel).at(-1)
    return { path: rel, sha256: sha256(bytes), bytes: bytes.length, expected: known?.sha256 ?? null }
  }
}

function remoteFiles(d: Delegation) {
  if (!d.target.instance) return
  const m = latestResult(d)?.manifest?.remote
  throw new RequestError(409, `delegation ${d.id}'s child runs on another installation (${d.target.instance}); its files are not read here. ${m?.repository && m.commit ? `Fetch its commit with Git: git fetch ${m.repository} ${m.commit}, then git show ${m.commit}:<path>${m.published === false ? ' (the run reported that commit as not published yet)' : ''}; agdev core delegate verify <run> ${d.id} checks the result's hashes against it` : 'Its result names the repository and commit once it completes'}`, { code: 'peer-files' })
}

// ---- assessing a result (fix6, shared/assessment.ts) ------------------------------

// Where the facts of a result are frozen: the first entry at or after the
// completing one after which no attempt of the child is open (the relay
// tells a completion once the attempt that completed it ended).
export function resultPosition(child: RunRecord, completingSeq: number): number {
  let open = false
  for (const h of child.history) {
    if (h.op === 'attempt.begin') open = true
    if (h.op === 'attempt.end') open = false
    if (h.seq >= completingSeq && !open) return h.seq
  }
  return child.seq
}

// The child's record as of a history position, replayed from its own history.
export function recordAt(child: RunRecord, seq: number): RunRecord | null {
  const g = child.definition.effective
  if (!g) return null
  if (seq >= child.seq) return child
  try {
    const history = child.history.slice(0, seq)
    return { ...replay(history, { nodes: g.nodes, edges: g.edges }).state, history }
  } catch { return null }
}

export async function assessDelegation(store: DelegateStore, parent: RunRecord, d: Delegation, ev = latestResult(d)): Promise<Assessment | null> {
  if (!ev) return null
  const unavailable: string[] = []
  let c: { record: RunRecord; space: Workspace } | null = null
  try { c = await store.child(d) } catch (e) { unavailable.push(`the child: ${(e as Error).message}`) }
  if (!c && !unavailable.length) unavailable.push(d.child?.instance ? `the child runs on installation ${d.child.instance}; its record and copy are not read here — judge from the returned commit${ev.manifest?.remote?.repository ? ` (${ev.manifest.remote.repository} ${ev.manifest.remote.commit ?? ''})` : ''}` : d.child ? `the child ${d.child.workflow}/${d.child.run} cannot be read on this host` : 'no child is bound')
  let frozen: RunRecord | null = null
  let authored: ChildEvidence['authored']
  let catalog: ChildEvidence['catalog'] = { state: 'none' }
  let changed: ChildEvidence['changed'] = null
  let removed: string[] = []
  let reportRefs: ChildEvidence['reportRefs'] = null
  if (c) {
    const reading = await readRun(c.space, { workflow: c.record.workflow, run: c.record.run })
    frozen = recordAt(c.record, resultPosition(c.record, ev.child.seq))
    if (!frozen) unavailable.push('the child\'s record as of the result does not replay')
    const active = frozen?.definition.active
    authored = (active ? reading.bundle.revisions?.find(r => r.revision === active)?.workflow : undefined) ?? reading.bundle.entries[c.record.definition.root]?.workflow
    catalog = catalogOf(c.record, reading.bundle)
    const paths = await changedPaths(c.space, c.record).catch(() => null)
    if (paths === null) unavailable.push('the child\'s working copy (its changed files) is not readable here')
    else {
      const by = pathsByNode(paths, frozen ?? c.record, (frozen ?? c.record).updated)
      changed = paths.map(p => ({ path: p.path, nodes: Object.entries(by).filter(([, ps]) => ps.includes(p.path)).map(([n]) => n) }))
      removed = paths.filter(p => p.mtime === null).map(p => p.path)
    }
    if (ev.manifest?.report) reportRefs = await namedPaths(c.space.root, c.record, ev.manifest.report.path).catch(() => null)
  }
  let remote: { corrections: boolean } | undefined
  if (d.target.instance && store.ctx.exec) {
    const { PeerStore } = await import('./peerlink.ts')
    const link = new PeerStore({ area: store.ctx.area, registryFile: store.ctx.registryFile, exec: store.ctx.exec })
    try { remote = { corrections: link.capabilitiesOf(d.target.instance).capabilities.includes('correction') } } catch { remote = { corrections: false } } finally { link.close() }
  }
  // cluster_teamwork p2: the outputs the remote result names, against this host's share (bounded).
  let remoteOutputs: { id: string; status: 'verified' | 'altered' | 'missing' | 'unavailable'; detail: string }[] | undefined
  if (ev.manifest?.remote?.outputs?.length) {
    const sh = await import('./shares.ts')
    sh.setShareArea(store.ctx.area)
    // cluster_teamwork p3: one budget for all of them, not a sum of waits.
    const { withinBudget } = await import('./shareProbe.ts')
    const list = ev.manifest.remote.outputs.slice(0, 20)
    const found: typeof remoteOutputs = list.map(o => ({ id: o.id, status: 'unavailable', detail: `${o.ref}: not checked within the view's budget (the share does not answer here; that says nothing about the output)` }))
    await withinBudget((async () => { for (const [k, o] of list.entries()) { const r = await sh.checkRemoteOutput(o, { quick: true }); found[k] = { id: o.id, status: r.status, detail: r.detail } } })(), () => undefined)
    remoteOutputs = found.map(x => ({ ...x }))
  }
  return assessResult(parent, d, ev, { frozen, graph: frozen ? graphOfState(frozen) ?? null : null, authored, now: c?.record ?? null, catalog, changed, removed, reportRefs, unavailable, ...(remote ? { remote } : {}), ...(remoteOutputs ? { remoteOutputs } : {}) })
}

// The paths a report names in backticks, and those that are not in the
// child's copy (tidy p2: "are the report and referenced artifacts present at
// the stated locations?"). Only names with a folder in them count: a bare
// filename, a URL, a share reference, a pattern or a placeholder is not a
// path to look up. A name may be relative to the copy's root or to the run
// folder. A missing one is something to look at, not a defect: it may have
// moved on purpose or belong to another project.
const NAMED = /`([^`\s]+)`/g
export async function namedPaths(root: string, child: RunRecord, report: string): Promise<{ named: number; missing: string[] }> {
  const text = await readFile(await inside(root, report), 'utf8')
  const names = new Set<string>()
  for (const m of text.matchAll(NAMED)) {
    const p = m[1].replace(/[.,:;)]+$/, '').replace(/:\d+(-\d+)?$/, '').replace(/\/$/, '')
    if (!p.includes('/') || p.includes('..') || /^[a-z][a-z0-9+.-]*:/i.test(p) || /^(\/|~|\.\.)/.test(p) || /[*?<>{}$|=]/.test(p) || p.includes('…')) continue
    names.add(p)
    if (names.size >= 200) break
  }
  const missing: string[] = []
  const folder = runDir({ workflow: child.workflow, run: child.run })
  for (const p of names) {
    const here = async (rel: string) => { try { return !!(await lstat(await inside(root, rel))) } catch { return false } }
    if (!(await here(p)) && !(await here(join(folder, p)))) missing.push(p)
  }
  return { named: names.size, missing }
}

// The reminders of every delegated result a run reports (fix6): each
// delegation's latest result, open or judged satisfied; a repaired omission
// (a corrected result) is assessed anew and its old warning is gone.
export async function delegatedReminders(store: DelegateStore, parent: RunRecord): Promise<ReturnType<typeof assessmentReminders>> {
  const out: Assessment[] = []
  for (const d of Object.values(parent.delegations ?? {})) {
    if (d.disposition && d.disposition.kind !== 'satisfied') continue
    if (d.closed && !d.disposition) continue
    const a = await assessDelegation(store, parent, d).catch(() => null)
    if (a) out.push(a)
  }
  return assessmentReminders(out)
}

// A run's delegations for the views (p10): each with its state and its
// child's situation now; for a child, the delegation it came from.
export async function delegationsView(store: DelegateStore, ws: Workspace, ref: RunRef) {
  const { delegationState, transferLines } = await import('../shared/delegation.ts')
  const { holderOf, relayLinks, situation, staleRelays } = await import('../shared/run.ts')
  const { runStatus } = await import('../shared/status.ts')
  const rec = (await readRun(await runSpace(ws, ref), ref)).record
  if (!rec) throw new RequestError(409, `run ${runKey(ref)} cannot be read`)
  {
    const delegations = []
    const links = relayLinks(rec)
    const deliveries = (() => { try { return store.deliveryFacts(rec) } catch { return {} } })()
    for (const d of Object.values(rec.delegations ?? {})) {
      const c = await store.child(d).catch(() => null)
      // fix6: the latest result's assessment, beside the delegation.
      const assessment = latestResult(d) ? await assessDelegation(store, rec, d).catch(() => null) : null
      // improve_multinodes p1: a remote delegation's delivery and acceptance as the link knows them.
      let link = null
      if (d.target.instance && store.ctx.exec) {
        const { PeerStore, selfInstance } = await import('./peerlink.ts')
        const self = selfInstance(store.ctx.area)
        if (self) { const s = new PeerStore({ area: store.ctx.area, registryFile: store.ctx.registryFile, exec: store.ctx.exec }); try { link = s.linkOf(d, self) } finally { s.close() } }
      }
      // general_workflow p3: the shared workflow a remote child was made from, beside this
      // installation's present revision of it.
      // Read from the recorded entry: the reducer's manifest shape keeps only the fields it
      // knew when the history was written (replays must stay equal), so the state lacks it.
      const childShared = [...rec.history].reverse().map(h => h as unknown as { op: string; delegation?: string; event?: { type?: string; manifest?: { remote?: { shared?: { id: string; revision: number; catalog: string; source?: { kind: 'cluster'; repository: string; branch: string; commit: string } } } } } })
        .find(h => h.op === 'delegation.event' && h.delegation === d.id && h.event?.type === 'completed')?.event?.manifest?.remote?.shared
      let sharedHere: { revision: number; catalog: string } | null = null
      if (childShared) {
        const { readShared } = await import('./sharedWorkflows.ts')
        const r = await readShared().catch(() => null)
        const def = r?.state === 'ok' ? r.workflows.find(x => x.id === childShared.id) : undefined
        if (def && r?.state === 'ok') sharedHere = { revision: def.revision, catalog: r.source.kind === 'catalog' ? r.source.last : r.source.kind === 'cluster' ? r.source.commit : r.source.kind }
      }
      delegations.push({
        ...d, state: delegationState(d, links, { undelivered: undeliveredOf(deliveries, d.id) }), pending: pendingEvents(d).map(e => e.n), assessment,
        // fixes/stall p1: who acts next on what is not simply the child's, and each item's delivery outcome.
        transfers: transferLines(d, links, rec.executor.name, { undelivered: undeliveredOf(deliveries, d.id) }).map(t => ({ ...t, delivery: t.item ? deliveries[d.id]?.[t.item] ?? null : null })),
        items: d.delivery === 'direct' && !d.target.instance ? itemsOf(d).map(it => store.outcomeOf(d, it.item)) : [], ...(link ? { link } : {}), ...(childShared ? { shared: { child: childShared, here: sharedHere } } : {}),
        childNow: c ? { situation: situation(c.record), execution: c.record.execution.state, seq: c.record.seq, waiting: c.record.execution.waiting.map(w => ({ node: w.node, holder: holderOf(c.record, w.node) })), decisions: c.record.decisions.length, hold: c.record.control.hold?.kind ?? null, status: runStatus(c.record) } : null,
      })
    }
    // The parent's own reading with its children as they are now (p8 ex1).
    const status = runStatus(rec, { deliveries, children: Object.fromEntries(delegations.filter(d => d.childNow).map(d => [d.id, { situation: d.childNow!.situation, hold: d.childNow!.hold, execution: d.childNow!.execution, run: d.child?.run ?? null }])) })
    const ent = rec.input.entrustedBy
    // A child names its parent; the parent's workspace here, for a link.
    const parentWs = ent?.kind === 'delegation' ? (await loadRegistry(store.ctx.registryFile)).workspaces.find(w => holdsProject(w, ent.parent.project))?.id ?? null : null
    return { ref: runKey(ref), delegations, status, staleRelays: staleRelays(rec), parent: ent?.kind === 'delegation' ? { ...ent, workspace: parentWs } : null }
  }
}

// fixes/stall p1: the parent's items in its order, each with the child it was recorded for. Before a p5 reroute,
// the old route's.
// fixes/stall p1: the items the journal shows as not applied, for the readers' derivation (never the reducer's).
export function undeliveredOf(facts: Record<string, Record<string, { outcome: string }>> | undefined, id: string): Set<string> {
  return new Set(Object.entries(facts?.[id] ?? {}).filter(([, f]) => !f.outcome.startsWith('applied')).map(([k]) => k))
}
export type DeliveryItem = { item: string; kind: 'answer' | 'instruction' | 'revision'; index: number; seq: number; child?: string; question?: string }
export function itemsOf(d: Delegation): DeliveryItem[] {
  return [
    ...d.answers.map(a => ({ item: `answer:${a.n}`, kind: 'answer' as const, index: a.n, seq: a.seq, child: a.child, question: a.question })),
    ...d.instructions.map(i => ({ item: `instruction:${i.n}`, kind: 'instruction' as const, index: i.n, seq: i.seq, child: i.child })),
    ...(d.revisions ?? []).map(r => ({ item: `revision:${r.n}`, kind: 'revision' as const, index: r.n, seq: r.seq, child: r.child })),
  ].filter(x => !d.rerouted || x.seq > d.rerouted.seq).sort((x, y) => x.seq - y.seq)
}
// fixes/stall p2: what a guarded repair would do with one item (proposeRepair), and what it did (repair).
export type RepairOperation = 'journal-from-child' | 'relay' | 'retry' | 'continue-child' | 'continue-parent' | 'none'
export interface RepairProposal { operation: RepairOperation; why: string; remaining?: string }
export interface RepairResult { receipt: string; operation: string; outcome: string; state: 'started' | 'done' | 'refused'; written: boolean; recorded: boolean; detail: string; evidence: DeliveryEvidence; remaining?: string }
// The one operation the evidence allows (the plan's table). Anything else returns the evidence and what remains.
export function proposeRepair(it: ItemEvidence, ev: DeliveryEvidence): RepairProposal {
  if (ev.scope !== 'direct') return { operation: 'none', why: `the delegation is ${ev.scope}`, remaining: 'nothing to repair here' }
  if (ev.binding.state !== 'bound') return { operation: 'none', why: `the child is ${ev.binding.state}${ev.binding.problem ? ` (${ev.binding.problem})` : ''}`, remaining: 'a person or Omni Agent finds out why the child cannot be read' }
  if (ev.store !== 'ok') return { operation: 'none', why: 'the delivery journal cannot be read', remaining: 'the installation\'s delegate store is repaired first' }
  if (it.settlement.state !== 'open') return { operation: 'none', why: `the question was settled without this item (${it.settlement.state}${it.settlement.at ? ` at ${it.settlement.at}` : ''})`, remaining: 'nothing: Observer records the independent settlement' }
  if (it.resolved) return { operation: 'none', why: 'the item is resolved', remaining: 'nothing' }
  const j = it.journal
  if (it.application.state === 'applied' && (j.state === 'absent' || j.state === 'failed')) return { operation: 'journal-from-child', why: `the child holds ${it.receipt} at its seq ${it.application.childSeq}; the journal says ${j.state}` }
  if ((j.state === 'applied' || j.state === 'refused') && (j.relay === 'pending' || !it.outcome.type)) return { operation: 'relay', why: `${it.item} is ${j.state}; the parent has not been told` }
  if (it.application.state === 'absent' && (j.state === 'absent' || j.state === 'failed') && !it.outcome.type) {
    if (!it.queue?.head) return { operation: 'none', why: `${it.item} waits behind ${it.queue?.behind ?? 'an earlier item'}`, remaining: `repair the head ${it.queue?.behind ?? ''} first` }
    if (j.state === 'failed' && j.relay === null && j.nextRetry && !j.exhausted && !j.permanent && Date.parse(j.nextRetry) > Date.now() && (j.attempts ?? 0) < 3) return { operation: 'none', why: `${it.item} is retried by WFE at ${j.nextRetry} (${j.attempts} attempt(s))`, remaining: 'nothing yet: its retry is due' }
    return { operation: 'retry', why: `${it.item} is the eligible head (${j.state === 'absent' ? 'never tried' : `${j.attempts} attempt(s), ${j.code ?? 'no code'}`}); the same payload under its receipt, with the child's own validation` }
  }
  if ((it.outcome.type === 'applied' || j.state === 'applied') && it.takeUp.state === 'pending') {
    if (ev.jobs.child || ev.child?.attempt) return { operation: 'none', why: 'the child has work queued or running', remaining: 'nothing: its executor takes it up' }
    if (ev.child?.hold) return { operation: 'none', why: `the child is held (${ev.child.hold.kind})`, remaining: 'the child\'s own incident or its person decides; a repair does not lift a hold' }
    return { operation: 'continue-child', why: `${it.item} is applied at child seq ${it.application.childSeq}; nothing continues the child` }
  }
  if (it.outcome.type === 'answer-refused' && it.outcome.correction) {
    if (!it.outcome.readByParent && !ev.jobs.parent && !ev.parent.attempt && !ev.parent.hold) return { operation: 'continue-parent', why: `the refusal of ${it.item} reached the parent and nothing wakes it` }
    return { operation: 'none', why: `the parent owes a corrected ${it.kind}`, remaining: 'the parent\'s agent decides; a repair never authors an answer' }
  }
  return { operation: 'none', why: 'no repair fits the evidence', remaining: 'report the evidence; a person or Omni Agent decides' }
}
export interface RepairRow { id: string; uid: string; item: string; incident: string; by: string; actor: string; reason: string; evidence: string; operation: string; state: 'started' | 'done' | 'refused'; outcome: string; detail: string | null; created: string; updated: string }
export interface Delivery { id: string; uid: string; item: string; state: string; child: string | null; seq: number | null; note: string | null; attempts: number; created: string; updated: string; first_blocked: string | null; last_attempt: string | null; next_retry: string | null; code: string | null; relay: string | null; relay_attempts: number; relay_note: string | null; exhausted: number; alerted: string | null; correction: number | null }
export interface ItemOutcome { item: string; receipt: string; outcome: 'applied' | 'refused' | 'pending' | 'retrying' | 'exhausted' | 'retired'; code?: string | null; correction?: boolean; childSeq?: number | null; reason?: string | null; attempts?: number; firstBlocked?: string | null; nextRetry?: string | null; blocker?: { item: string; code: string | null; since: string | null } | null; next: string; relay: 'told' | 'pending' | null }
// fixes/stall p2: one delegation's transfer evidence (DelegateStore.deliveryEvidence; docs/observation.md *Transfer
// evidence*). `scope`: `direct` (open, local, delivered by WFE; the only scope with items), `peer`, `old-route`,
// `closed`. `binding.state`: `bound` (the child's record is read and is the bound run), `unbound`, `unreadable`,
// `deleted`, `mismatch` (another run under the child's name). `store`: whether the journal could be read; an absent
// row in a readable journal is `journal.state = absent`, an unreadable journal `unavailable`.
export interface ItemEvidence {
  item: string; kind: 'answer' | 'instruction' | 'revision'; number: number; receipt: string
  question: string | null; questionEvent: number | null
  recorded: { at: string | null; parentSeq: number; forChild: string | null }
  queue: { position: number; head: boolean; behind: string | null } | null
  journal: { state: 'absent' | 'unavailable' | 'applied' | 'refused' | 'failed' | 'retired'; attempts: number | null; firstBlocked: string | null; lastAttempt: string | null; nextRetry: string | null; code: string | null; permanent: boolean | null; exhausted: boolean; relay: 'pending' | 'done' | null; relayAttempts: number | null; alerted: 'sent' | 'no route' | 'failed' | null; owedSince: string | null }
  application: { state: 'applied' | 'absent' | 'unavailable'; childSeq: number | null }
  outcome: { type: 'applied' | 'answer-refused' | null; event: number | null; at: string | null; code: string | null; correction: boolean | null; readByParent: boolean }
  takeUp: { state: 'pending' | 'taken-up' | 'acknowledged' | 'addressed' | 'other-answer' | 'withdrawn' | 'absent' | 'unavailable'; at: string | null }
  settlement: { state: 'open' | 'answered-elsewhere' | 'superseded' | 'withdrawn' | 'ended' | 'child-ended'; at: string | null }
  obligation: { actor: string; why: string; since: string } | null
  repairs: { receipt: string; incident: string; operation: string; outcome: string; by: string; at: string }[]
  resolved: boolean
}
export interface DeliveryEvidence {
  scope: 'direct' | 'peer' | 'old-route' | 'closed'; parentUid: string
  binding: { state: 'bound' | 'unbound' | 'unreadable' | 'deleted' | 'mismatch'; childUid: string | null; problem: string | null }
  store: 'ok' | 'unavailable'; storeProblem: string | null
  seqs: { parent: number; child: number | null }
  jobs: { parent: { id: number; kind: string; state: string; created: string } | null; child: { id: number; kind: string; state: string; created: string } | null }
  child: { hold: { kind: string; human: boolean } | null; attempt: string | null; execution: string; cancelled: boolean } | null
  parent: { hold: { kind: string; human: boolean } | null; attempt: string | null; cancelled: boolean }
  personWaits: { question: string; childQuestion: string; to: string; since: string }[]
  queued: number; head: string | null; items: ItemEvidence[]
}
// fixes/stall p2: who sends the owner alerts for blocked transfers — `wfe` (P1, default) or `observer`
// (`<area>/delivery.json` `{"alerts": "observer"}`; Observer reads the same file).
export function deliveryAlertsOwner(area: string): 'wfe' | 'observer' {
  try { return (JSON.parse(readFileSync(join(area, 'delivery.json'), 'utf8')) as { alerts?: string }).alerts === 'observer' ? 'observer' : 'wfe' } catch { return 'wfe' }
}
const isOpenDelegationLocal = (d: Pick<Delegation, 'disposition' | 'closed'>) => !d.disposition && !d.closed
export const permanentCode = (code: string) => SETTLED.has(code) || CORRECTABLE.has(code)
// The owner alert's status as recorded in the journal (`sent <at>`, `no route <at>`, `failed: … <at>`), as one word.
const alertWord = (s: string | null): 'sent' | 'no route' | 'failed' | null => !s ? null : s.startsWith('sent') ? 'sent' : s.startsWith('no route') ? 'no route' : 'failed'
export const MAX_ATTEMPTS = 12
// 30 s, 1, 2, 4 … minutes, at most 30 minutes between tries (12 tries span about three hours).
export const backoff = (tries: number) => Math.min(30_000 * 2 ** (tries - 1), 30 * 60_000)
const codeOf = (e: unknown): string | undefined => e instanceof RequestError && e.detail && typeof e.detail === 'object' ? (e.detail as { code?: string }).code : undefined
// The child's refusals that resending the same item can never change (by domain code, never by HTTP status), and
// whether the parent still has a decision to make for it.
const SETTLED = new Set(['question-closed', 'scope-answered', 'question-answered', 'run-completed', 'run-cancelled', 'delegate-relation', 'result-superseded', 'child-replaced', 'scope-question-retired'])
// fixes/stall p3: the bound-choice codes (shared/scopeChoice.ts, runs.ts scopeAnswerRoute) are content refusals too.
const CORRECTABLE = new Set(['scope-answer-required', 'scope-answer-invalid', 'stale-proposal', 'scope-evidence-unavailable', 'hand-back-answer', 'question-unknown', 'shape', 'missing', 'receipt-conflict', 'receipt-reused', 'scope-binding-legacy', 'scope-authority-insufficient', 'scope-proposal-invalid'])
export function permanence(e: unknown, kind: 'answer' | 'instruction' | 'revision', child?: RunRecord | null): { permanent: boolean; code: string | null; correction: boolean; reason: string } {
  const code = codeOf(e) ?? null
  const reason = (e as Error).message
  // A reducer's refusal (422 with its code) is deterministic for the same record; `outdated` and a lock are not.
  const reducer = e instanceof RequestError && e.status === 422 && !!code && code !== 'outdated'
  if (!code || (!SETTLED.has(code) && !CORRECTABLE.has(code) && !reducer)) return { permanent: false, code, correction: false, reason }
  if (SETTLED.has(code)) return { permanent: true, code, correction: kind !== 'answer' && code !== 'question-closed' && code !== 'scope-answered' && code !== 'child-replaced' && code !== 'scope-question-retired', reason }
  // A content refusal needs a correction while the question is still open on the child.
  const q = kind === 'answer' && child ? Object.values(child.questions).find(x => reason.includes(` ${x.id} `) || reason.startsWith(`${x.id} `)) : undefined
  const open = !q || (!q.takenUp && !q.withdrawn && !q.answers.length)
  return { permanent: true, code, correction: open, reason }
}

// fixes/stall p1: a parent's item retried under its receipt is the recorded item when actor, operation, delegation
// and words match (its current outcome is read from the record); the same receipt with other content is refused.
function parentRetry(rec: RunRecord, ctx: { receipt?: string; by?: string }, want: Record<string, unknown>): boolean {
  if (!ctx.receipt) return false
  const h = rec.history.find(x => x.receipt === ctx.receipt) as unknown as Record<string, unknown> | undefined
  if (!h) return false
  const mismatch = Object.entries(want).filter(([k, v]) => canonicalJson(h[k] ?? null) !== canonicalJson(v ?? null)).map(([k]) => k)
  if (ctx.by && h.by !== ctx.by) mismatch.push('by')
  if (mismatch.length) throw new RequestError(409, `receipt ${ctx.receipt} already recorded ${String(h.op)} at seq ${String(h.seq)} with another ${mismatch.join(', ')}; nothing was recorded`, { code: 'receipt-conflict', seq: h.seq })
  return true
}

// ch-0012 p1: likewise for the required worker (absence included).
function sameDispatchedWorker(d: Delegation, incoming: string | undefined, receipt: string): void {
  const why = placementConflict(d.worker, incoming, `delegation ${d.uid} (receipt ${receipt})`)
  if (why) throw new RequestError(409, why, { code: 'placement-conflict' })
}
const tkeyOf = (project: string, workflow: string) => `${project}/${workflow}`

// agdev_core_redesign p12: a repeated dispatch is the recorded one only with the same run profile (absence included).
function sameDispatchedProfile(d: Delegation, incoming: string | undefined, receipt: string): void {
  const why = runProfileConflict(d.runProfile, incoming, `delegation ${d.uid} (receipt ${receipt})`)
  if (why) throw new RequestError(409, why, { code: 'run-profile-conflict' })
}
