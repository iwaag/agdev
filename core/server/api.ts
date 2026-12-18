// HTTP routes of the local service. JSON in, JSON out; the UI is one client.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import type { RepositoryStatus, WorkspaceSummary, WorkspacesResponse } from '../shared/api.ts'
import { APPROVAL_KINDS, type ApprovalKind, type Documentation, type Project, type Workflow } from '../shared/model.ts'
import { addNewRepository, createProject } from './create.ts'
import { workspaceDir } from './placement.ts'
import { addSharedRepository, createSharedRepository, dashboard, obtainWorkspace, registerGiteaProject, registerSharedRepository, type AgdevContext } from './agdev.ts'
import type { Gitea } from './gitea.ts'
import type { ExecStore } from './exec.ts'
import { REPO_CATEGORIES, type RepoCategory } from './registry.ts'
import { BoundaryError } from './files.ts'
import { loadRegistry, observe, registerWorkspace, RegistryError, type Registration, type Registry } from './registry.ts'
import { listNewestRuns, listRuns, readRunFile, runOp, runResponse, resolveRef } from './runs.ts'
import { OPS, hostOf, validAssignment, validRunProfileName, type OpInput, type RunRecord, type RunRef } from '../shared/run.ts'
import type { Watcher } from './watch.ts'
import { areaInstance, codeVersion } from './version.ts'
import { loadPresentConfig } from './present.ts'
import { assertNotRetired, assertWorkspaceAllowed, loadBoundary, retiredByUrl } from './boundary.ts'
import { RequestError, Workspace } from './workspace.ts'
import { hostFacts } from './statusFacts.ts'
import { asThePerson, thePerson, usePersonSource } from './person.ts'
import { personRequestIndex } from './personRequestIndex.ts'
import { drainJournal } from './personRequestJournal.ts'
const COLLECT_MS = 30_000
const IMPORT_MS = 30_000
const AUDIT_MS = 10 * 60_000

export interface ServiceConfig {
  registryFile: string
  // The authoring area: browser-created projects go beneath it and new
  // devdocs sources into its sources/. Defaults to the registry's directory.
  area?: string
  // Browser writes are accepted from these origins and from the origin the
  // request itself names (same origin, under whatever LAN name it was opened).
  allowedOrigins: string[]
  // Host names the service answers to; absent: any (the service is meant to
  // be reached from the LAN under any of the host's names).
  allowedHosts?: string[]
  watcher?: Watcher
  gitea?: Gitea
  giteaProblem?: string
  exec?: ExecStore // this host's execution management (queue, attempts, publication)
  conversations?: import('./conversations.ts').ConversationStore // conversations with project agents (p8, p15)
  usage?: import('./usage.ts').UsageReader // what executions used (retire_old_ui p1)
  dialogue?: import('./dialogue.ts').DialogueStore // character dialogue, the service's own store and worker (argue p5)
  challenges?: import('./challenges.ts').ChallengeStore // challenges (challenge p1)
  peerLoop?: import('./peerhttp.ts').PeerHttpLoop // HTTP delivery between installations (cluster_teamwork p2)
}


// Requests forwarded by agdev's same-origin route carry this header
// (set by its nginx). Through that route the service offers the agdev and
// editor operations, but no operation that takes an arbitrary host path or
// repository location: those stay with local processes (the CLI).
export const ROUTE_HEADER = 'x-wfe-route'

const MAX_BODY = 2 * 1024 * 1024

function send(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

// `max`: a route that carries files (p19: a person's message) reads more.
async function body(req: IncomingMessage, max = MAX_BODY): Promise<unknown> {
  const type = req.headers['content-type'] ?? ''
  if (!type.startsWith('application/json')) throw new RequestError(415, 'writes require content-type: application/json')
  const tooLarge = (n: number) => new RequestError(413, `request body too large (${n} bytes; at most ${max})`, max > MAX_BODY ? { code: 'attachment-limit', limit: 'requestBytes', actual: n } : undefined)
  const declared = Number(req.headers['content-length'] ?? 0)
  if (declared > max) throw tooLarge(declared)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > max) throw tooLarge(size)
    chunks.push(chunk as Buffer)
  }
  let v: unknown
  try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new RequestError(400, 'invalid JSON body') }
  return asPersonBody(v)
}

// expo p1 ex3: one person per installation. A write's `author`, `by` or
// `reviewer` naming a person by another spelling (a browser's old name,
// another installation's) is taken as the installation's person; agents'
// names stay. The spelling given is kept beside it as `givenAs`.
function asPersonBody(v: unknown): unknown {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v
  const o = v as Record<string, unknown>
  for (const k of ['author', 'by', 'reviewer', 'onBehalfOf']) {
    if (typeof o[k] !== 'string' || !(o[k] as string).trim()) continue
    const who = asThePerson(o[k] as string)
    if (who.given && who.name) { o[k] = who.name; o.givenAs = { ...(o.givenAs && typeof o.givenAs === 'object' ? o.givenAs as object : {}), [k]: who.given } }
  }
  return o
}

// attach_to_braindump p1: a file's bytes as the whole body (any content type), at most `max`.
async function rawBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const tooLarge = (n: number) => new RequestError(413, `the file is too large (${n} bytes; at most ${max})`, { code: 'attachment-limit', limit: max, actual: n })
  const declared = Number(req.headers['content-length'] ?? 0)
  if (declared > max) throw tooLarge(declared)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > max) throw tooLarge(size)
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// Minimal structural check of a model sent by a client. Validation of content
// happens in shared/validate.ts; this only keeps wrong types out of the YAML.
function asWorkflow(v: unknown): Workflow {
  if (!isObj(v) || !isObj(v.repositories) || !isObj(v.nodes) || !Array.isArray(v.edges) || !isObj(v.approvals) || !isObj(v.layout) || !isObj((v.layout as Record<string, unknown>).nodes)) {
    throw new RequestError(400, 'body.workflow is not a workflow model')
  }
  for (const k of ['schema', 'id', 'name', 'intent']) if (typeof v[k] !== 'string') throw new RequestError(400, `workflow.${k} must be text`)
  for (const [id, n] of Object.entries(v.nodes)) {
    if (!isObj(n) || typeof n.type !== 'string' || typeof n.description !== 'string' || typeof n.name !== 'string' ||
      !Array.isArray(n.repositories) || !n.repositories.every(r => typeof r === 'string') ||
      (n.workflow !== undefined && typeof n.workflow !== 'string')) throw new RequestError(400, `workflow.nodes.${id} is malformed`)
  }
  for (const [k, b] of Object.entries(v.repositories)) {
    if (!isObj(b) || typeof b.path !== 'string' || typeof b.access !== 'string') throw new RequestError(400, `workflow.repositories.${k} is malformed`)
  }
  for (const e of v.edges) if (!isObj(e) || typeof e.from !== 'string' || typeof e.to !== 'string') throw new RequestError(400, 'workflow.edges is malformed')
  // A model without intake would remove the file's declaration, turning an
  // opt-out into the default (fix2).
  if (!isObj(v.intake) || typeof v.intake.zulip !== 'string' || (v.intake.requests !== undefined && typeof v.intake.requests !== 'boolean')) throw new RequestError(400, 'workflow.intake must be {zulip: text, requests?: boolean} (zulip "" or requests false: no requests)')
  for (const [k, p] of Object.entries((v.layout as Record<string, Record<string, unknown>>).nodes)) {
    if (!isObj(p) || typeof p.x !== 'number' || typeof p.y !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new RequestError(400, `workflow.layout.nodes.${k} is malformed`)
  }
  return v as unknown as Workflow
}

function asProject(v: unknown): Project {
  if (!isObj(v)) throw new RequestError(400, 'body.project is not a project model')
  for (const k of ['schema', 'id', 'name', 'intent']) if (typeof v[k] !== 'string') throw new RequestError(400, `project.${k} must be text`)
  if (!Array.isArray(v.goals) || !v.goals.every(g => typeof g === 'string')) throw new RequestError(400, 'project.goals must be a list of text')
  return v as unknown as Project
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon', '.png': 'image/png', '.mjs': 'text/javascript; charset=utf-8', '.map': 'application/json',
}
// What a project's or run's file is served as for a reader's browser (p8):
// media plays and text shows; anything else downloads.
const RAW_MIME: Record<string, string> = {
  ...MIME, '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.yaml': 'text/plain; charset=utf-8', '.pdf': 'application/pdf',
}
function sendRaw(res: ServerResponse, path: string, bytes: Buffer) {
  res.writeHead(200, { 'content-type': RAW_MIME[extname(path).toLowerCase()] ?? 'application/octet-stream', 'content-length': bytes.length, 'content-disposition': `inline; filename="${basename(path).replace(/"/g, '')}"` })
  res.end(bytes)
}

// This installation's web origin as present.json publishes it (the origin of answerBase, without its /wfe/ path); null when unset or unreadable.
const webOriginOf = (area: string): string | null => { try { const b = loadPresentConfig(area).answerBase; return b ? new URL(b).origin : null } catch { return null } }

export function createHandler(config: ServiceConfig) {
  let challenges = config.challenges
  async function challengeStore() {
    if (!challenges) {
      const { ChallengeStore } = await import('./challenges.ts')
      challenges = new ChallengeStore({ area: config.area ?? dirname(config.registryFile), env: async () => config.gitea ? config.gitea.gitEnv() : {} })
    }
    return challenges
  }
  async function registry(): Promise<Registry> { return loadRegistry(config.registryFile) }
  const area = config.area ?? dirname(config.registryFile)
  // ensure_notification p1: the person's requests and their durable index, shared by the API and the collector.
  let index: import('./personRequestIndex.ts').PersonRequestIndex | null | undefined
  const requestIndex = () => {
    if (index === undefined) { try { index = personRequestIndex(area) } catch (e) { console.log(`person-requests index unavailable: ${(e as Error).message}`); index = null } }
    return index
  }
  async function personRequestsOf() {
    const [{ personRequests }, { ConversationService }, svc] = await Promise.all([import('./personRequests.ts'), import('./conversationService.ts'), import('./services.ts')])
    return personRequests({
      exec: config.exec ?? null, registryFile: config.registryFile,
      conversations: () => config.conversations ? new ConversationService(config.conversations) : null,
      answerBase: () => { try { return config.exec?.reviews.presenter.config().answerBase ?? null } catch { return null } },
      signaller: async () => {
        if (!config.exec) return null
        const v = svc.servicesView(area, await svc.readDesired(area), config.exec.workersState(), { project: 'signaller' })
        return v.services.find(s => s.service === 'schedule' && s.url)?.url ?? null
      },
      index: requestIndex,
      // ensure_notification p2: the Catalog's items (each reader with its status) and the manifests' requested acceptances
      catalog: async () => {
        const { loadCatalogSetting } = await import('./catalog.ts')
        if (!await loadCatalogSetting(area)) return null
        return (await import('./catalogItems.ts')).catalogItems({ registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem })
      },
      manifests: async () => (await import('./manifestRequests.ts')).manifestRequests(area, thePerson(), (() => { try { return config.exec?.reviews.presenter.config().answerBase ?? null } catch { return null } })()),
      catalogBase: () => { try { return config.exec?.reviews.presenter.config().answerBase ?? null } catch { return null } },
      providers: () => serviceProviders(),
      drain: idx => { for (const x of drainJournal(area, idx, thePerson())) console.log(`person-requests journal: ${x.file}: ${x.outcome}`) },
      logins: () => config.exec ? config.exec.workersState().flatMap(w => (w.health ?? []).filter(h => !h.ok).map(h => ({ worker: w.id, label: w.label ?? null, agent: h.agent, reason: h.reason, since: h.since, by: h.by }))) : null,
    })
  }
  // ensure_notification p3: the live services that declare `requests` (docs/person-requests.md *Service providers*)
  async function serviceProviders(): Promise<import('./personRequests.ts').ProviderDecl[] | null> {
    if (!config.exec) return null
    const svc = await import('./services.ts')
    const v = svc.servicesView(area, await svc.readDesired(area), config.exec.workersState())
    return v.services.flatMap(s => s.desired?.requests && !s.desired.trial ? [{ project: s.project, service: s.service, path: s.desired.requests, url: s.url ?? null, status: s.status }] : [])
  }
  // ensure_notification p4 (docs/person-requests.md *Across installations*): followed origins in their own store
  let imports: import('./personRequestImports.ts').PersonRequestImports | null | undefined
  const importStore = async () => {
    if (imports === undefined) { try { imports = new (await import('./personRequestImports.ts')).PersonRequestImports(area) } catch (e) { console.log(`person-requests imports unavailable: ${(e as Error).message}`); imports = null } }
    return imports
  }
  const peerCfg = async () => { const c = (await import('./peerlink.ts')).loadPeerConfig(area); return 'config' in c ? c.config : null }
  async function importsPass(): Promise<string[]> {
    const st = await importStore()
    if (!st) return []
    const { importPass } = await import('./personRequestImports.ts')
    const { readCredential } = await import('./peerlink.ts')
    return importPass(st, await peerCfg(), { person: thePerson(), token: p => readCredential(area, p, 'work') })
  }
  // the delegation of this installation a peer request (r-…) belongs to, from the link store (read-only)
  const delegationOfRequest = (request: string): { delegation: string; parent: string } | null => {
    try {
      const db = new DatabaseSync(join(area, '.local', 'peerlink', 'peerlink.sqlite'), { readOnly: true })
      try {
        const r = db.prepare('SELECT delegation, parent_ws, parent_workflow, parent_run FROM outbound WHERE request = ?').get(request) as { delegation: string; parent_ws: string; parent_workflow: string; parent_run: string } | undefined
        return r ? { delegation: r.delegation, parent: `${r.parent_ws}/${r.parent_workflow}/${r.parent_run}` } : null
      } finally { db.close() }
    } catch { return null }
  }
  // ensure_notification p4 (docs/person-requests.md *Audit*): declarations in reports and outcomes checked against the
  // index, the origins and the journals; findings go to maintenance, never to the person's list
  async function auditPassNow() {
    const m = await import('./personRequestAudit.ts')
    const idx = requestIndex()
    if (!idx) throw new RequestError(503, 'no request index on this service')
    const st = await importStore()
    const cfg = await peerCfg()
    const origins = Object.fromEntries((cfg?.peers ?? []).filter(p => p.personRequests.follow).map(p => { const o = st ? st.status(p.instance, p.label) : null; return [p.instance, { state: o?.state ?? 'never', stale: o?.stale ?? true, error: o?.error ?? null, label: p.label }] }))
    let root: string | null = null
    try { root = (JSON.parse(readFileSync(join(area, 'instance.json'), 'utf8')) as { root?: string }).root ?? null } catch { /* none */ }
    const ws = config.exec?.workersState() ?? []
    return m.auditPass({
      area, root, idx, imports: st, origins,
      workersWithoutOutbox: ws.filter(w => w.state !== 'unavailable' && w.releaseDiffers).map(w => `${w.id} (${(w.release ?? '?').slice(0, 7)})`),
      runOutcomes: async seen => {
        const exec = config.exec
        if (!exec) return null
        const [{ observationSnapshot }, { readRun }, { runSpace }] = await Promise.all([import('./observeSnapshot.ts'), import('./runs.ts'), import('./runspace.ts')])
        const holder = observationSnapshot(exec, config.registryFile); holder.start()
        const snap = await holder.get(60)
        if (!snap) return null
        const out: { uid: string; seq: number; where: string; texts: string[] }[] = []
        for (const r of snap.runs) {
          if (r.seq === null || seen[r.identity.uid] === r.seq) continue
          try {
            const w = await exec.workspace(r.identity.workspace)
            const ref = { workflow: r.identity.workflow, run: r.identity.run }
            const rec = (await readRun(await runSpace(w, ref), ref)).record as { history?: { seq: number; outcome?: unknown }[] } | null
            const since = seen[r.identity.uid] ?? 0
            out.push({ uid: r.identity.uid, seq: r.seq, where: `run ${r.identity.workspace}/${r.identity.workflow}/${r.identity.run}`, texts: (rec?.history ?? []).filter(h => h.seq > since && typeof h.outcome === 'string').map(h => h.outcome as string) })
          } catch { /* read again next pass */ }
        }
        return out
      },
    })
  }
  // Shared areas resolve against this area's shares.json (project_migration p6).
  void import('./shares.ts').then(m => m.setShareArea(area))
  usePersonSource(area, config.registryFile) // expo p1 ex3: one person per installation
  const texts = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string')

  const agdev: AgdevContext = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem, executor: config.exec ? async () => config.exec!.executorState() : undefined, workers: config.exec ? async () => config.exec!.workersState().map(w => ({ id: w.id, label: w.label, local: w.local, state: w.state, at: w.at, detail: w.detail })) : undefined }
  const needExec = () => { if (!config.exec) throw new RequestError(503, 'execution is not configured on this service'); return config.exec }
  // big_long_task p4: manifests are accepted into the catalog, read through this context.
  const manifestCtx = async () => ({ registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem, challenges: await challengeStore() })
  // fix6: the delegated results a run reports are assessed with its completion (reads children through this host's delegation store).
  const assessAdvice = () => config.exec ? { assess: async (rec: import('../shared/run.ts').RunRecord) => (await import('./delegate.ts')).delegatedReminders(config.exec!.delegate, rec) } : {}
  // tidy p2: what a conductor's last completion leaves unsaid in its
  // discussion, as the CLI adds it (server/restChecks.ts).
  async function restAdvice(ws: Workspace, ref: RunRef, node: string): Promise<import('../shared/reminders.ts').Reminder[]> {
    const cs = config.conversations
    if (!cs) return []
    const { ConversationService } = await import('./conversationService.ts')
    const ds = new ConversationService(cs)
    if ('disabled' in ds.config()) return []
    const { readRun } = await import('./runs.ts')
    const record = (await readRun(ws, ref)).record
    if (!record) return []
    return (await import('./restChecks.ts')).restReminders(ds, record, `${ws.reg.id}/${ref.workflow}/${ref.run}`, node)
  }
  const str = (v: unknown, what: string) => { if (typeof v !== 'string' || !v.trim()) throw new RequestError(400, `${what} is required`); return v.trim() }
  const category = (v: unknown): RepoCategory => { if (!REPO_CATEGORIES.includes(v as RepoCategory)) throw new RequestError(400, `category must be one of ${REPO_CATEGORIES.join(', ')}`); return v as RepoCategory }

  async function workspace(id: string): Promise<Workspace> {
    const reg = (await registry()).workspaces.find(w => w.id === id)
    if (!reg) throw new RequestError(404, `workspace "${id}" is not registered`)
    await assertWorkspaceAllowed(await loadBoundary(config.registryFile, area), reg, 'Opening')
    const obs = await observe(reg)
    if (!obs.available) throw new RequestError(409, `workspace "${id}" is registered but not available: ${obs.reason}`)
    const ws = new Workspace(reg)
    // Delegate targets in the other registered projects (p10).
    ws.peers = async () => (await import('./peers.ts')).registryPeers(config.registryFile, area, reg.project, { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem })
    return ws
  }

  // Repository inspection costs several Git commands per submodule. While a
  // watcher observes a workspace, its result is reused until the Git
  // fingerprint or .gitmodules changes; `?refresh=1` always inspects anew.
  const repoCache = new Map<string, { key: string; repos: RepositoryStatus[] }>()
  async function withRepositories(ws: Workspace, refresh: boolean) {
    const gitKey = config.watcher?.gitKey(ws.reg.id)
    if (!gitKey) return
    const modules = await readFile(join(ws.root, '.gitmodules'), 'utf8').catch(() => '')
    const key = `${gitKey}\0${modules}`
    const hit = repoCache.get(ws.reg.id)
    if (hit && hit.key === key && !refresh) { ws.knownRepositories = hit.repos; return }
    const repos = await ws.repositories()
    repoCache.set(ws.reg.id, { key, repos })
    ws.knownRepositories = repos
  }

  const accessOf = (url: URL): import('./access.ts').AccessContext => ({ registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem, refresh: url.searchParams.get('refresh') === '1' })
  async function registered(id: string): Promise<Registration> {
    const reg = (await registry()).workspaces.find(w => w.id === id)
    if (!reg) throw new RequestError(404, `workspace "${id}" is not registered`)
    await assertWorkspaceAllowed(await loadBoundary(config.registryFile, area), reg, 'Opening')
    return reg
  }

  // Definitions by source (p20, docs/drafts.md): GET published-head, the check an
  // open view polls; GET published[/<file>], what ordinary execution runs, with the
  // checkout's relation beside the list when there is a checkout.
  async function handleDefinitions(req: IncomingMessage, res: ServerResponse, url: URL, method: string, wsId: string, b: string, file: string | undefined, action: string | undefined): Promise<boolean> {
    const reg = await registered(wsId)
    const ctx = accessOf(url)
    const pubs = await import('./published.ts')
    if (b === 'published-head' && method === 'GET') {
      if (!reg.project) throw new RequestError(409, `workspace ${reg.id} names no registered project`)
      send(res, 200, { source: await pubs.publishedHead(ctx, reg.project, { refresh: ctx.refresh }) })
      return true
    }
    if (b === 'published' && method === 'GET') {
      const pub = await pubs.publishedWorkspace(ctx, reg, { ttlMs: pubs.OPEN_VIEW_TTL_MS })
      if (file) {
        const r = await pub.workflowResponse(file)
        send(res, 200, { ...r, source: pub.source, descriptor: pubs.publishedDescriptor(pub.source, file, r.workflow?.id ?? null, r.text) })
        return true
      }
      const { list, dir } = await pub.workflowSummaries()
      const relation = await (async () => {
        if (!(await observe(reg)).available) return { problem: 'this project has no checkout available on this host' }
        return (await import('./workspaceSync.ts')).workspaceRelation(ctx, new Workspace(reg))
      })().catch(e => ({ problem: (e as Error).message }))
      send(res, 200, { source: pub.source, workflows: list, ...(dir.exists ? {} : { problem: dir.reason }), relation })
      return true
    }
    if (b !== 'drafts') return false
    if (!reg.project) throw new RequestError(409, `workspace ${reg.id} names no registered project, so it has no drafts`)
    const d = await import('./drafts.ts')
    const store = new d.DraftStore(area)
    const input = method === 'GET' ? {} : await body(req) as Record<string, unknown>
    const by = typeof input.by === 'string' ? input.by : ''
    const rev = () => { if (typeof input.revision !== 'number') throw new RequestError(400, 'revision is required: the draft revision you read'); return input.revision }
    if (!file && method === 'GET') { send(res, 200, { drafts: (await store.list({ project: reg.project, file: url.searchParams.get('file') || undefined })).map(d.draftMeta) }); return true }
    if (file === 'local-edits' && method === 'GET') {
      const { localEdits } = await import('./localEdits.ts')
      send(res, 200, await localEdits(ctx, store, reg))
      return true
    }
    if (!file && method === 'POST') {
      let created
      if (input.new && typeof input.new === 'object') {
        const n = input.new as Record<string, unknown>
        created = await d.newWorkflowDraft(ctx, store, reg, { id: str(n.id, 'id'), name: typeof n.name === 'string' ? n.name : '', documentation: n.documentation && typeof n.documentation === 'object' ? n.documentation as Documentation : typeof n.policy === 'string' ? n.policy : undefined, template: typeof n.template === 'string' ? n.template : 'empty', by })
      } else if (input.import && typeof input.import === 'object') {
        const i = input.import as Record<string, unknown>
        const { importEdit } = await import('./localEdits.ts')
        created = await importEdit(ctx, store, reg, { file: str(i.file, 'file'), sha256: str(i.sha256, 'sha256'), by })
      } else created = await d.startDraft(ctx, store, reg, { file: str(input.file, 'file'), by, another: input.another === true })
      send(res, 201, { draft: d.draftMeta(created) })
      return true
    }
    if (!file) return false
    if (!action && method === 'GET') { send(res, 200, await d.readDraft(ctx, store, reg, file)); return true }
    if (!action && method === 'PUT') {
      const saved = await d.saveDraft(store, file, { revision: rev(), by, ...(input.workflow ? { workflow: asWorkflow(input.workflow) } : {}), ...(typeof input.text === 'string' ? { text: input.text } : {}) })
      send(res, 200, await d.readDraft(ctx, store, reg, saved.id))
      return true
    }
    if (!action && method === 'DELETE') { send(res, 200, { draft: d.draftMeta(await d.discardDraft(store, file, { revision: rev(), by })) }); return true }
    if (action === 'compare' && method === 'POST') { send(res, 200, await d.compareDraft(ctx, store, reg, file)); return true }
    if (action === 'approve' && method === 'POST') {
      if (!(APPROVAL_KINDS as readonly string[]).includes(input.kind as string)) throw new RequestError(400, 'kind must be intent or definition')
      const saved = await d.approveDraft(ctx, store, reg, file, { revision: rev(), kind: input.kind as ApprovalKind, approver: typeof input.approver === 'string' ? input.approver : '' })
      send(res, 200, await d.readDraft(ctx, store, reg, saved.id))
      return true
    }
    if (action === 'resolve' && method === 'POST') {
      const saved = await d.resolveDraft(ctx, store, reg, file, { revision: rev(), by, latest: typeof input.latest === 'string' ? input.latest : null, ...(typeof input.text === 'string' ? { text: input.text } : {}), ...(input.recreate === true ? { recreate: true } : {}), ...(typeof input.retarget === 'string' ? { retarget: input.retarget } : {}) })
      send(res, 200, await d.readDraft(ctx, store, reg, saved.id))
      return true
    }
    if (action === 'apply' && method === 'POST') {
      const r = await d.applyDraft(ctx, store, reg, file, { revision: rev(), by, ...(typeof input.key === 'string' ? { key: input.key } : {}) })
      send(res, r.ok ? 200 : r.apply.outcome === 'conflict' ? 409 : r.apply.outcome === 'invalid' ? 422 : 502, r)
      return true
    }
    // A trial runs the exact saved revision, on the published code.
    if (action === 'try' && method === 'POST') {
      const draft = await store.read(file)
      if (draft.project !== reg.project) throw new RequestError(404, `draft ${file} is of project ${draft.project}`)
      if (draft.revision !== rev()) throw new RequestError(409, `draft ${file} is at revision ${draft.revision}, not ${String(input.revision)}: a trial runs a saved revision you have seen`, { code: 'draft-revision-conflict', revision: draft.revision })
      const r = await needExec().request({ workspace: reg.id, workflow: draft.file, text: str(input.text, 'the request text'), author: str(input.author, 'author'), receipt: str(input.receipt, 'receipt'), by: typeof input.by === 'string' ? input.by : undefined, via: 'browser', ...(typeof input.node === 'string' && input.node ? { node: input.node } : {}), trial: { file: draft.file, sha256: draft.sha256, draft: { id: draft.id, revision: draft.revision, author: draft.author, text: draft.text } } })
      send(res, 200, { ok: true, ref: r.ref, job: r.job, duplicate: r.duplicate })
      return true
    }
    return false
  }

  // ensure_notification p1: collect the person's requests whether or not a page is open (docs/person-requests.md).
  let collector: ReturnType<typeof setInterval> | null = null
  const startCollectors = (everyMs = COLLECT_MS) => {
    if (collector || process.env.WFE_NO_PERSON_COLLECT) return
    const pass = () => void personRequestsOf().then(pr => pr.get(Math.max(1, everyMs / 1000 - 1))).catch(e => console.log(`person-requests collection failed: ${(e as Error).message}`))
    setTimeout(pass, 5_000)
    collector = setInterval(pass, everyMs)
    collector.unref?.()
    // ensure_notification p4: followed origins are read on their own timer: a slow peer never holds local collection
    if (!process.env.WFE_NO_PERSON_IMPORT) {
      let importing = false
      const imp = () => {
        if (importing) return
        importing = true
        void importsPass().then(n => { for (const x of n) if (!/: ok$/.test(x)) console.log(`person-requests import: ${x}`) }).catch(e => console.log(`person-requests import failed: ${(e as Error).message}`)).finally(() => { importing = false })
      }
      setTimeout(imp, 8_000)
      const t = setInterval(imp, IMPORT_MS)
      t.unref?.()
    }
    if (!process.env.WFE_NO_PERSON_AUDIT) {
      const aud = () => void auditPassNow().then(v => { const open = v.findings.filter(f => f.state === 'open').length; if (open) console.log(`person-requests audit: ${open} finding(s) for maintenance (agdev core person request audit)`) }).catch(e => console.log(`person-requests audit failed: ${(e as Error).message}`))
      setTimeout(aud, 60_000)
      const t2 = setInterval(aud, AUDIT_MS)
      t2.unref?.()
    }
  }
  return Object.assign(async function handle(req: IncomingMessage, res: ServerResponse) {
    try {
      // Only answer to the listed host names, when a list is given.
      const host = (req.headers.host ?? '').replace(/:\d+$/, '')
      if (config.allowedHosts && !config.allowedHosts.includes(host)) throw new RequestError(403, `host "${host}" is not allowed`)
      const url = new URL(req.url ?? '/', 'http://local')
      const method = req.method ?? 'GET'
      // Browser writes only from the page's own origin or a configured one
      // (a page of another site cannot write). Clients that send no Origin
      // (curl, tests) are allowed.
      if (method !== 'GET' && method !== 'HEAD') {
        const origin = req.headers.origin
        const sameOrigin = origin !== undefined && req.headers.host !== undefined && origin.replace(/^https?:\/\//, '') === req.headers.host
        if (origin !== undefined && !sameOrigin && !config.allowedOrigins.includes(origin)) throw new RequestError(403, `origin "${origin}" may not write`)
      }
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
      if (parts[0] !== 'api') {
        // purify_agdev p2: the service is the API only. The page is the editor-page role's release, served by
        // the installation's web origin at /wfe/ (docs/summon.md); the CLI (wfe) needs no page.
        if (method === 'GET' && url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('This is the workflow editor service: its HTTP API is under /api/.\nThe editor page is served by the installation\'s web origin at /wfe/ when a project fills the editor-page role (agdev core summon status); the CLI is wfe.\n')
          return
        }
        throw new RequestError(404, 'not found')
      }
      const [, a, wsId, b, file, action] = parts

      // A shared area's file or folder listing (project_migration p6,
      // docs/shares.md): read-only, streamed with byte ranges.
      if (a === 'shares' && wsId && (method === 'GET' || method === 'HEAD')) {
        const { serveShare, setShareArea } = await import('./shares.ts')
        setShareArea(area)
        return await serveShare(req, res, wsId, parts.slice(3).join('/'), url.pathname.endsWith('/') || parts.length === 3, url.searchParams.get('inline') === '1')
      }
      // What a shared:// reference is on this host (p12, for Boast pages' helpers).
      if (a === 'share-ref' && !wsId && method === 'GET') {
        const { resolveShared } = await import('./boast.ts')
        const { setShareArea } = await import('./shares.ts')
        setShareArea(area)
        return send(res, 200, await resolveShared(str(url.searchParams.get('ref'), 'ref')))
      }

      // ---- Boast (p12, docs/boast.md): a project's showcase, read-only ----
      if (a === 'boast' && wsId && (method === 'GET' || method === 'HEAD')) {
        const x = await import('./boast.ts')
        const ctx: import('./access.ts').AccessContext = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem, refresh: url.searchParams.get('refresh') === '1' }
        const slash = url.pathname.endsWith('/')
        if (!b) {
          const source = url.searchParams.get('source') ?? 'committed'
          if (source !== 'committed' && source !== 'worktree') throw new RequestError(400, 'source is committed or worktree')
          return send(res, 200, await x.boastState(ctx, wsId, { source, workspace: url.searchParams.get('workspace') || undefined }))
        }
        // A deployment-specific destination for a page (docs/boast.md): relative from the page, `../../link/<key>`.
        if (b === 'link' && file && !action) {
          const link = (await import('./site.ts')).boastLink(area, wsId, file)
          if ('problem' in link) throw new RequestError(404, link.problem)
          res.writeHead(302, { location: link.url, 'cache-control': 'no-store' })
          res.end()
          return
        }
        if (b === 'c' && file) return await x.serveCommitted(req, res, ctx, wsId, file, parts.slice(5).join('/'), slash)
        if (b === 'w' && file) return await x.serveWorktree(req, res, ctx, wsId, file, parts.slice(5).join('/'), slash)
        throw new RequestError(404, 'not found')
      }

      // Conversations (project_migration p8 … challenge p2,
      // docs/conversations.md): one tree for every conversation — a person
      // with one project, several, or a room a conductor leads. The person's
      // words are the page's (the configured person) unless a client names an
      // automated trial author; agents speak through their runs with the CLI.
      // Writes start runs only through response requests.
      if (a === 'conversations') {
        const cs = config.conversations
        if (!cs) throw new RequestError(503, 'conversations are not configured on this service')
        const { ConversationService } = await import('./conversationService.ts')
        const { ConversationArchive } = await import('./conversationArchive.ts')
        const { viewBaseOf, attachRequests, citeRequests } = await import('./conversations.ts')
        const mf = await import('./messageFiles.ts')
        const ds = new ConversationService(cs)
        const cfg = ds.config()
        const person = 'disabled' in cfg ? null : cfg.person
        const need = () => { if ('disabled' in cfg) throw new RequestError(503, cfg.disabled); return cfg }
        // A person's message may carry files (p19): its routes read more.
        const carries = method === 'POST' && ((!wsId) || (b === 'messages' && !file))
        const input = method === 'POST' ? await body(req, carries ? mf.REQUEST_BYTES : MAX_BODY) as Record<string, unknown> : {}
        const files = () => mf.decodeFiles(input.files)
        // The words: required, unless files come with them.
        const said = (fs: unknown[]) => { const v = input.text ?? ''; if (typeof v !== 'string') throw new RequestError(400, 'text is a string'); if (!v.trim() && !fs.length) throw new RequestError(400, 'text is required'); return v }
        const opt = (k: string) => input[k] === undefined ? undefined : str(input[k], k)
        const words = (k: string) => { const v = input[k]; if (typeof v !== 'string' || !v.trim()) throw new RequestError(400, `${k} is required`); return v }
        const list = (k: string): string[] => { const v = input[k] ?? []; if (!Array.isArray(v) || !v.every(x => typeof x === 'string')) throw new RequestError(400, `${k} is a list of names`); return v as string[] }
        const nums = (k: string): number[] => { const v = input[k] ?? []; if (!Array.isArray(v) || !v.every(n => Number.isInteger(n))) throw new RequestError(400, `${k} is a list of message ids`); return v as number[] }
        const archive = new ConversationArchive(ds)
        const view = async (id: string, since = 0) => ({ person, ...await ds.view(id, { viewBase: viewBaseOf(area), since }), archive: await archive.status(id), attachmentFiles: await mf.filesAvailability(area) })
        const exists = (id: string) => ds.conversation(id) ?? (() => { throw new RequestError(404, `no conversation ${id}`) })()
        // The list as readers use it: ?category=conversation|check
        // &state=open|closed|all&with=<participant>&mode=direct|group|facilitated
        // &limit=&offset=, with every view's counts; overview, brief and status
        // for the page's rows only.
        if (!wsId && method === 'GET') {
          const q = (k: string) => url.searchParams.get(k) ?? undefined
          const n = (k: string) => { const v = q(k); if (v === undefined) return undefined; const x = Number(v); if (!Number.isInteger(x) || x < 0) throw new RequestError(400, `${k} is a whole number`); return x }
          const l = 'disabled' in cfg ? null : await ds.listing({ category: q('category'), state: q('state'), with: q('with'), mode: q('mode'), limit: n('limit'), offset: n('offset') })
          return send(res, 200, { person, disabled: 'disabled' in cfg ? cfg.disabled : null, participants: await ds.participants(), attachmentFiles: await mf.filesAvailability(area), counts: l?.counts ?? null, total: l?.total ?? 0, offset: l?.offset ?? 0, conversations: await Promise.all((l?.conversations ?? []).map(async d => {
            const st = await archive.status(d.id)
            return {
              id: d.id, title: d.title, displayTitle: d.displayTitle, category: d.category, created: d.created, updated: d.updated, state: d.state, count: d.count, newest: d.last?.id ?? 0, members: d.members, participants: d.participants, open: d.open,
              mode: d.mode, defaultTo: d.defaultTo, facilitation: d.facilitation, conductor: d.conductor ?? null, activity: d.activity, overview: d.overview, brief: d.brief, status: d.status,
              last: d.last ? { id: d.last.id, at: d.last.at, role: d.last.role, author: d.last.author, participant: d.last.participant, kind: d.last.kind, text: d.last.text.slice(0, 300) } : null,
              archive: { state: st.state, commit: st.published?.commit ?? null, through: st.published?.horizon.message ?? null, url: st.published?.url ?? null, path: st.path },
            }
          })) })
        }
        if (!wsId && method === 'POST') {
          const c = need()
          const id = str(input.id, 'id')
          const author = opt('author') ?? c.person
          const dt = input.defaultTo
          if (dt !== undefined && dt !== null && typeof dt !== 'string') throw new RequestError(400, 'defaultTo is a participant, or null')
          const r = ds.create(id, { title: str(input.title, 'title'), by: author, members: list('members'), category: opt('category'), facilitate: input.facilitate === true, ...(dt !== undefined ? { defaultTo: dt as string | null } : {}) })
          let posted = null
          const fs = files()
          if (input.text !== undefined || fs.length) posted = await ds.post(id, { text: said(fs), author, token: str(input.token, 'token'), to: list('to'), re: nums('re'), via: opt('via'), challenges: attachRequests(input.challenges), cites: citeRequests(input.cites), files: fs })
          return send(res, r.duplicate ? 200 : 201, { created: !r.duplicate, posted: posted && { message: posted.message.id, duplicate: posted.duplicate, requests: posted.invitations.map(i => ds.invitationView(i)) }, ...await view(id) })
        }
        if (wsId && !b && method === 'GET') {
          const since = Number(url.searchParams.get('since') ?? 0)
          return send(res, 200, await view(wsId, Number.isInteger(since) ? since : 0))
        }
        // The person's words. A new id is created by its first message, with
        // the project `with` names (a one-to-one room). A client other than
        // the page (Slack) says how the words came (`via`) and, for an
        // automated trial actor, who wrote them (`author`).
        if (wsId && b === 'messages' && !file && method === 'POST') {
          const c = need()
          const fs = files()
          const r = await ds.post(wsId, { text: said(fs), author: opt('author') ?? c.person, token: str(input.token, 'token'), to: list('to'), runs: list('runs'), re: nums('re'), via: opt('via'), with: opt('with'), title: opt('title'), challenges: attachRequests(input.challenges), cites: citeRequests(input.cites), files: fs })
          const attached = (await cs.attachmentViews(wsId, viewBaseOf(area))).get(r.message.id) ?? []
          return send(res, 200, { sent: true, duplicate: r.duplicate, reopened: r.reopened, created: r.created, message: { ...ds.message(r.message, viewBaseOf(area)), attachments: attached }, requests: r.invitations.map(i => ds.invitationView(i, viewBaseOf(area))) })
        }
        // A message's files (p19, docs/message-files.md): their records, and
        // the original bytes by the whole identity. Reading starts nothing.
        if (wsId && b === 'messages' && file && action === 'attachments' && (method === 'GET' || method === 'HEAD')) {
          exists(wsId)
          const n = Number(file)
          if (!Number.isInteger(n) || n <= 0) throw new RequestError(404, 'not found')
          const m = cs.message(n)
          if (!m || m.conv !== wsId) throw new RequestError(404, `conversation ${wsId} has no message #${n}`, { code: 'attachment-not-found' })
          const att = parts[6]
          if (!att) return send(res, 200, { conversation: wsId, message: n, attachments: (await cs.attachmentViews(wsId, viewBaseOf(area))).get(n) ?? [] })
          const row = cs.fileRow(wsId, n, att)
          if (!row || parts.length > 7) throw new RequestError(404, `message #${n} of ${wsId} has no attachment ${att}`, { code: 'attachment-not-found' })
          return await mf.serveFile(req, res, row, url.searchParams.get('download') === '1')
        }
        if (wsId && b === 'attachments' && file === 'verify' && method === 'GET') {
          exists(wsId)
          const only = url.searchParams.get('message')
          const rows = cs.fileRows({ conv: wsId }).filter(r => !only || r.message === Number(only))
          const out = []
          for (const r of rows) { const v = await mf.checkFile(mf.refOf(r)); out.push({ message: r.message, ordinal: r.ordinal, attachment: r.attachment, name: r.name, bytes: r.bytes, sha256: r.sha256, state: v.state, detail: v.detail }) }
          return send(res, 200, { conversation: wsId, verified: out.filter(x => x.state === 'verified').length, files: out })
        }
        // big_long_task p4 (docs/manifests.md): the manifests linked to this room, each its own
        // agreement (api/manifests/<id> for one). A name from before p4 (the conversation's
        // accepted version) still reads its bytes through aliases.json.
        if (wsId && (b === 'manifests' || b === 'manifest') && (method === 'GET' || method === 'HEAD')) {
          const mx = await import('./manifests.ts')
          const vb = viewBaseOf(area)
          if (b === 'manifests' && !file) {
            const list = await mx.listManifests(area, { conversation: wsId })
            return send(res, 200, { conversation: wsId, manifests: list.map(r => mx.manifestSummary(r, vb)), alias: (await mx.readAliases(area)).conversations[wsId] ?? null, list: mx.roomListLink(vb, wsId) })
          }
          if (b === 'manifest' && file === 'versions' && action) {
            const al = await mx.aliasOf(area, wsId, Number(action.replace(/^v/, '')))
            if (!al || !('manifest' in al) || al.version === undefined) throw new RequestError(404, `conversation ${wsId} has no manifest v${action}: a manifest has its own id since big_long_task p4 (api/conversations/${wsId}/manifests)`)
            return await (await import('./manifestApi.ts')).sendVersion(res, method, url, await manifestCtx(), al.manifest, al.version)
          }
          throw new RequestError(404, `a conversation's manifests: api/conversations/${wsId}/manifests; one manifest: api/manifests/<id>`)
        }
        // Facilitation: start (with a brief: the person's words to the
        // conductor) or end. Joining a member or changing presentation never
        // starts it.
        if (wsId && b === 'facilitation' && method === 'POST') {
          const c = need()
          const action = str(input.action, 'action')
          const by = opt('author') ?? c.person
          if (action === 'start') {
            const r = await ds.startFacilitation(wsId, { text: words('text'), author: by, token: str(input.token, 'token'), re: nums('re'), via: opt('via'), challenges: attachRequests(input.challenges), cites: citeRequests(input.cites) })
            return send(res, 200, { duplicate: r.duplicate, facilitation: r.facilitation, message: ds.message(r.posted.message, viewBaseOf(area)), requests: r.posted.invitations.map(i => ds.invitationView(i, viewBaseOf(area))) })
          }
          if (action === 'end') return send(res, 200, await ds.endFacilitation(wsId, { by, note: opt('note') }))
          throw new RequestError(400, 'action is start or end')
        }
        if (wsId && b === 'default' && method === 'POST') {
          const c = need()
          const p = input.participant
          if (p !== null && typeof p !== 'string') throw new RequestError(400, 'participant is a member, or null')
          const r = ds.setDefault(wsId, p as string | null, { by: opt('author') ?? c.person, note: opt('note') })
          return send(res, 200, { ok: true, defaultTo: r.default_to ?? null })
        }
        // Workflows in the conversation (argue p4 ex3, *Workflows in a
        // conversation*): reads only — no model, no run, no write.
        if (wsId && b === 'workflows' && method === 'GET') {
          const { ConversationWorkflows } = await import('./conversationWorkflows.ts')
          const wfs = new ConversationWorkflows(ds)
          exists(wsId)
          if (!file) return send(res, 200, { workflows: await wfs.list(wsId, viewBaseOf(area)), horizon: wfs.horizon(wsId) })
          const n = Number(file)
          if (!Number.isInteger(n)) throw new RequestError(404, 'not found')
          if (!action) return send(res, 200, await wfs.graph(wsId, n, viewBaseOf(area)))
          if (action === 'current') return send(res, 200, await wfs.current(wsId, n, viewBaseOf(area)))
          throw new RequestError(404, 'not found')
        }
        if (wsId && b === 'requests' && !file && method === 'POST') {
          const c = need()
          const r = await ds.invite(wsId, { participant: str(input.participant, 'participant'), question: words('question'), re: nums('re'), by: opt('author') ?? c.person, token: opt('token') })
          return send(res, 200, { duplicate: r.duplicate, request: ds.invitationView(r.invitation, viewBaseOf(area)) })
        }
        if (wsId && b === 'requests' && file && action === 'withdraw' && method === 'POST') {
          const c = need()
          return send(res, 200, { request: ds.invitationView(ds.withdrawInvitation(wsId, Number(file), { by: opt('author') ?? c.person, reason: str(input.reason, 'reason') })) })
        }
        if (wsId && b === 'requests' && file && action === 'retry' && method === 'POST') { need(); return send(res, 200, { request: ds.invitationView(await ds.retry(wsId, Number(file)), viewBaseOf(area)) }) }
        if (wsId && b === 'resume' && method === 'POST') {
          const c = need()
          const n = input.request === undefined ? undefined : Number(input.request)
          if (n !== undefined && !Number.isInteger(n)) throw new RequestError(400, 'request is a request id')
          return send(res, 200, { ok: true, ...await ds.resume(wsId, { by: opt('author') ?? c.person, request: n }) })
        }
        if (wsId && b === 'members' && method === 'POST') {
          const c = need()
          const act = str(input.action, 'action')
          const participant = str(input.participant, 'participant')
          const by = opt('author') ?? c.person
          if (act === 'join') return send(res, 200, ds.join(wsId, participant, { by, note: opt('note') }))
          if (act === 'leave') return send(res, 200, ds.leave(wsId, participant, { by, note: opt('note') }))
          throw new RequestError(400, 'action is join or leave')
        }
        // Metadata and the overview (argue p4 ex2): records about the
        // conversation; they send nothing, ask nobody and reopen nothing.
        if (wsId && b === 'meta' && method === 'POST') {
          const c = need()
          const t = input.displayTitle
          if (t !== undefined && t !== null && typeof t !== 'string') throw new RequestError(400, 'displayTitle is a string, or null to remove it')
          if (input.ifUntitled !== undefined && typeof input.ifUntitled !== 'boolean') throw new RequestError(400, 'ifUntitled is true or false')
          const r = ds.setMeta(wsId, { category: opt('category'), displayTitle: t as string | null | undefined, ifUntitled: input.ifUntitled === true, by: opt('author') ?? c.person, note: opt('note') })
          return send(res, 200, { ok: true, changed: r.changed, skipped: r.skipped, conversation: { id: wsId, category: r.conversation.category === 'check' ? 'check' : 'conversation', displayTitle: r.conversation.display_title ?? null } })
        }
        if (wsId && b === 'overview' && method === 'GET') { exists(wsId); return send(res, 200, { overview: ds.overview(wsId), revisions: ds.overviewRows(wsId).map(r => ds.overviewView(r)), brief: ds.brief(wsId) }) }
        if (wsId && b === 'overview' && method === 'POST') {
          const c = need()
          const u = input.unresolved ?? []
          if (!Array.isArray(u) || !u.every(x => typeof x === 'string')) throw new RequestError(400, 'unresolved is a list of texts')
          const through = input.through === undefined ? undefined : Number(input.through)
          if (through !== undefined && !Number.isInteger(through)) throw new RequestError(400, 'through is a message id')
          if (input.ifUntitled !== undefined && typeof input.ifUntitled !== 'boolean') throw new RequestError(400, 'ifUntitled is true or false')
          const r = ds.publishOverview(wsId, { purpose: words('purpose'), outcome: opt('outcome') ?? null, unresolved: u as string[], through, title: opt('displayTitle'), ifUntitled: input.ifUntitled === true, note: opt('note'), author: opt('author') ?? c.person, token: opt('token') })
          return send(res, 200, { ok: true, ...r })
        }
        // p18: the conductor — its run, standing and status; an explicit
        // replacement of a cancelled one (never done by itself).
        if (wsId && b === 'conductor' && method === 'GET') {
          exists(wsId)
          const cur = await ds.conductorRecord(wsId)
          const { runStatus } = await import('../shared/status.ts')
          return send(res, 200, { conductor: cur?.run ?? null, standing: cur?.record?.standing ?? null, status: cur?.record ? runStatus(cur.record) : null })
        }
        if (wsId && b === 'conductor' && method === 'POST') {
          const c = need()
          if (opt('action') !== 'replace') throw new RequestError(400, 'action is replace (a new conductor for a cancelled one)')
          return send(res, 200, { ok: true, ...await ds.replaceConductor(wsId, { by: opt('author') ?? c.person, reason: words('reason'), token: opt('token') }) })
        }
        // fix p2: the page's act is the configured person's (or a named trial
        // author's), with an optional reason; the answer carries the room's
        // state and status so a client shows success only from the record.
        if (wsId && b === 'close' && method === 'POST') { const c = need(); return send(res, 200, { ok: true, ...await ds.close(wsId, { by: opt('author') ?? c.person, reason: opt('reason') ?? null, withdrawQuestions: opt('withdrawQuestions') ?? null }) }) }
        if (wsId && b === 'reopen' && method === 'POST') { const c = need(); const was = ds.conversation(wsId)?.state; return send(res, 200, { ok: true, already: was === 'open', conversation: await ds.reopen(wsId, { by: opt('author') ?? c.person, reason: opt('reason') ?? null }), status: await ds.status(wsId) }) }
        // Character dialogue (argue p5, docs/dialogue.md): the presentation
        // path, apart from every read above. A read may queue lines for the
        // dialogue worker; it never calls a model and changes nothing else.
        if (wsId && b === 'dialogue') {
          const { DialogueStore } = await import('./dialogue.ts')
          const dl = config.dialogue ?? new DialogueStore(ds)
          const language = (method === 'POST' ? opt('language') : url.searchParams.get('lang') ?? undefined) ?? 'ja'
          if (!file && method === 'GET') {
            const since = Number(url.searchParams.get('since') ?? 0)
            return send(res, 200, await dl.read(wsId, language, { queue: url.searchParams.get('queue') !== '0', since: Number.isInteger(since) ? since : 0 }))
          }
          if (file === 'retry' && method === 'POST') {
            const c = need()
            const message = Number(input.message)
            if (!Number.isInteger(message)) throw new RequestError(400, 'message is a message id')
            return send(res, 200, { ok: true, ...await dl.retry(wsId, message, language, opt('author') ?? c.person) })
          }
          throw new RequestError(404, 'not found')
        }
        if (wsId && b === 'archive' && method === 'GET') return send(res, 200, await archive.status(wsId))
        if (wsId && b === 'archive' && method === 'POST') { exists(wsId); const r = await archive.publish([wsId]); return send(res, r.failed.length ? 502 : 200, { ...r, status: await archive.status(wsId) }) }
        throw new RequestError(404, 'not found')
      }

      // Challenges (challenge p1, docs/challenges.md): durable shared records
      // of problems, in one Git repository; writes go through the journal.
      if (a === 'challenges') {
        const { challengeRoute } = await import('./challengeApi.ts')
        return await challengeRoute(await challengeStore(), area, req, res, parts, url)
      }

      // Character dialogue's state (argue p5, docs/dialogue.md): read-only.
      if (a === 'dialogue' && !wsId && method === 'GET') {
        if (!config.conversations) throw new RequestError(503, 'conversations are not configured on this service')
        const { DialogueStore } = await import('./dialogue.ts')
        const { ConversationService } = await import('./conversationService.ts')
        return send(res, 200, await (config.dialogue ?? new DialogueStore(new ConversationService(config.conversations))).status())
      }

      // Execution nodes (project_migration p7, docs/workers.md): every worker's
      // state, and the remote workers' protocol.
      if (a === 'workers') {
        const { workerRoute } = await import('./workerApi.ts')
        return await workerRoute({ exec: needExec(), registryFile: config.registryFile, area }, req, res, parts.slice(2), url)
      }

      // expo p2 (docs/reviews.md *Looked over together*): the person looked over
      // finished runs together on an occasion; and the listing of finished runs
      // with their level. A page's or a service's write is the installation's person's.
      if (a === 'look-over' && !wsId && method === 'POST') {
        const input = await body(req) as Record<string, unknown>
        const { lookOver } = await import('./lookOver.ts')
        const occ = (input.occasion && typeof input.occasion === 'object' ? input.occasion : {}) as { label?: unknown; ref?: unknown }
        const because = typeof input.because === 'string' ? (() => {
          const m = /^(answer|instruction):([a-z0-9]+)(?::(\d+))?$/.exec(input.because as string)
          if (!m) throw new RequestError(400, 'because is answer:<question>[:<n>] or instruction:<id>')
          return m[1] === 'answer' ? { kind: 'answer' as const, question: m[2], ...(m[3] ? { answer: Number(m[3]) } : {}) } : { kind: 'instruction' as const, instruction: m[2] }
        })() : undefined
        const r = await lookOver({ workspaces: async () => (await registry()).workspaces, open: workspace, attemptRun: config.exec ? id => config.exec!.attemptRun(id) : undefined, via: 'http' }, {
          runs: Array.isArray(input.runs) ? input.runs as string[] : [], occasion: { label: typeof occ.label === 'string' ? occ.label : '', ...(typeof occ.ref === 'string' ? { ref: occ.ref } : {}) },
          ...(typeof input.via === 'string' && input.via.trim() ? { via: input.via.trim() } : {}), ...(typeof input.receipt === 'string' ? { receipt: input.receipt } : {}),
          ...(typeof input.by === 'string' ? { by: input.by } : {}), ...(typeof input.attempt === 'string' && input.attempt ? { attempt: input.attempt } : {}), ...(because ? { because } : {}),
        })
        return send(res, 200, r)
      }
      if (a === 'runs' && wsId === 'finished' && !b && method === 'GET') {
        const { finishedRuns } = await import('./lookOver.ts')
        const level = url.searchParams.get('level') || undefined
        if (level && !['none', 'looked-over', 'reviewed'].includes(level)) throw new RequestError(400, 'level is none, looked-over or reviewed')
        res.setHeader('access-control-allow-origin', '*')
        return send(res, 200, await finishedRuns({ workspaces: async () => (await registry()).workspaces, open: workspace }, { since: url.searchParams.get('since') ?? '', ...(level ? { level: level as 'none' } : {}), ...(url.searchParams.get('project') ? { project: url.searchParams.get('project')! } : {}), plumbing: url.searchParams.get('plumbing') === '1' }))
      }

      // The installation's person (expo p1 ex3, docs/conversations.md "The person"): one person per
      // installation; readable from any origin, like api/services, so a page or service anywhere records as them.
      if (a === 'person' && method === 'GET' && !wsId) {
        res.setHeader('access-control-allow-origin', '*')
        return send(res, 200, { person: thePerson() })
      }
      // What waits for the person across projects (situation_aware_workflow p2, docs/person-requests.md):
      // reviews, questions and signaller's decisions, read from their owners; read-only. ?maxAge=<s> (default 10).
      if (a === 'person' && wsId === 'requests' && !b && method === 'GET') {
        const pr = await personRequestsOf()
        const maxAge = url.searchParams.has('maxAge') ? Number(url.searchParams.get('maxAge')) : 10
        if (!Number.isFinite(maxAge) || maxAge < 0) throw new RequestError(400, 'maxAge is a number of seconds, 0 or more')
        res.setHeader('access-control-allow-origin', '*')
        return send(res, 200, await pr.get(maxAge))
      }
      // ensure_notification p4 (docs/person-requests.md *Across installations*): the local view with every followed
      // origin's requests, keyed by origin. Same origin only (no access-control header): peer data is not widened to
      // other origins. ?refresh=1 reads the followed origins first.
      if (a === 'person' && wsId === 'requests' && b === 'combined' && method === 'GET') {
        const pr = await personRequestsOf()
        const maxAge = url.searchParams.has('maxAge') ? Number(url.searchParams.get('maxAge')) : 10
        if (!Number.isFinite(maxAge) || maxAge < 0) throw new RequestError(400, 'maxAge is a number of seconds, 0 or more')
        if (url.searchParams.get('refresh') === '1') await importsPass().catch(() => [])
        const local = await pr.get(maxAge)
        const { combinedView } = await import('./personRequestImports.ts')
        return send(res, 200, combinedView(structuredClone(local), await importStore(), await peerCfg(), delegationOfRequest))
      }
      // ensure_notification p1 (docs/person-requests.md *Index and changes*): the ordered changes after a cursor, for a
      // consumer that follows the requests without a page open. `reset: true` hands back the open set to start from.
      if (a === 'person' && wsId === 'requests' && b === 'changes' && method === 'GET') {
        const idx = requestIndex()
        if (!idx) throw new RequestError(503, 'no request index on this service')
        const after = Number(url.searchParams.get('after') ?? '0'), limit = Number(url.searchParams.get('limit') ?? '200')
        if (!Number.isInteger(after) || !Number.isInteger(limit)) throw new RequestError(400, 'after and limit are integers')
        res.setHeader('access-control-allow-origin', '*')
        return send(res, 200, { at: new Date().toISOString(), generation: idx.generation, collectedAt: idx.collectedAt, ...idx.changes(after, limit) })
      }
      // ensure_notification p4: the audit of declarations (maintenance; never the person's list). ?run=1 runs a pass now.
      if (a === 'person' && wsId === 'requests' && b === 'audit' && method === 'GET') {
        if (url.searchParams.get('run') === '1') return send(res, 200, await auditPassNow())
        return send(res, 200, (await import('./personRequestAudit.ts')).auditView(area))
      }
      // ensure_notification p3: what the index knows of the IDs (and receipts) a report declares: open, closed or unknown.
      // Read-only; it registers and closes nothing (agdev core person request check).
      if (a === 'person' && wsId === 'requests' && b === 'lookup' && method === 'GET') {
        const idx = requestIndex()
        if (!idx) throw new RequestError(503, 'no request index on this service')
        const list = (k: string) => (url.searchParams.get(k) ?? '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 200)
        const st = await importStore()
        const { parseOriginId } = await import('../shared/personRequestShare.ts')
        const ids = Object.fromEntries(list('ids').map(id => {
          // p4: another installation's request, as this installation imported it
          const og = parseOriginId(id)
          if (og) { const rows = st?.rows(og.instance).filter(x => x.id === og.native) ?? []; const r = rows.find(x => x.state === 'open') ?? rows.at(-1); return [id, r ? { state: r.state, opened: r.row.openedAt, closed: r.closed } : null] }
          const r = idx.record(id); return [id, r ? { state: r.state, opened: r.opened.at, closed: r.closed } : null]
        }))
        const receipts = Object.fromEntries(list('receipts').map(rc => { const m = idx.manualByReceipt(rc); return [rc, m ? { id: m.id, state: m.state } : null] }))
        return send(res, 200, { ids, receipts })
      }
      // A request registered by hand for real work no source records (agdev core person request add): idempotent by receipt.
      if (a === 'person' && wsId === 'requests' && b === 'manual' && !file && method === 'POST') {
        const idx = requestIndex()
        if (!idx) throw new RequestError(503, 'no request index on this service')
        const o = await body(req) as Record<string, unknown>
        const strs = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined
        try {
          const r = idx.addManual({ ...(typeof o.id === 'string' ? { id: o.id } : {}), text: String(o.text ?? ''), why: String(o.why ?? ''), ...(typeof o.needs === 'string' ? { needs: o.needs } : {}), ...(typeof o.project === 'string' ? { project: o.project } : {}), ...(typeof o.url === 'string' ? { url: o.url } : {}), ...(strs(o.blocks) ? { blocks: strs(o.blocks) } : {}), ...(typeof o.basis === 'string' ? { basis: o.basis } : {}), ...(strs(o.evidence) ? { evidence: strs(o.evidence) } : {}), ...(typeof o.origin === 'string' ? { origin: o.origin } : {}), ...(typeof o.doneWhen === 'string' ? { doneWhen: o.doneWhen } : {}), by: String(o.by ?? ''), receipt: String(o.receipt ?? '') }, thePerson())
          void (await personRequestsOf()).get(0).catch(() => null)
          return send(res, r.duplicate ? 200 : 201, r)
        } catch (e) { const x = e as Error & { status?: number; code?: string }; throw new RequestError(x.status ?? 400, x.message, { code: x.code ?? 'manual-request' }) }
      }
      if (a === 'person' && wsId === 'requests' && b === 'manual' && file && method === 'POST') {
        const idx = requestIndex()
        if (!idx) throw new RequestError(503, 'no request index on this service')
        const o = await body(req) as Record<string, unknown>
        if (o.op !== 'close') throw new RequestError(400, 'op is close')
        try {
          const r = idx.closeManual(file, { outcome: o.outcome as 'done', by: String(o.by ?? ''), evidence: String(o.evidence ?? ''), ...(typeof o.receipt === 'string' ? { receipt: o.receipt } : {}) })
          void (await personRequestsOf()).get(0).catch(() => null)
          return send(res, 200, r)
        } catch (e) { const x = e as Error & { status?: number; code?: string }; throw new RequestError(x.status ?? 400, x.message, { code: x.code ?? 'manual-request' }) }
      }

      // ensure_notification p2 (docs/person-requests.md *Required decisions*): a producer binds an existing native item
      // (a Catalog item by its ref) as a decision the person is needed for, with why and the evidence. The item is
      // checked as it is now; one open binding per item; idempotent by receipt. `/<ref>` {op: withdraw} ends the need.
      if (a === 'person' && wsId === 'requests' && b === 'required' && !file && method === 'POST') {
        const idx = requestIndex()
        if (!idx) throw new RequestError(503, 'no request index on this service')
        const o = await body(req) as Record<string, unknown>
        const strs = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined
        const ref = String(o.ref ?? '')
        const ci = await import('../shared/catalogItems.ts')
        if (!ci.requirableRef(ref)) throw new RequestError(400, `${ref || '(no ref)'} is not a Catalog item that can be required (nodes/<reading>#<n>, workflows/<reading>#<n>, tags/<id>, guidance/<id>@v<n>, links/<suggestion>#<n>, disclosure/<suggestion>#<n>, licence/<suggestion>, ask/<id>#<n>); a run question or review already owns its request`, { code: 'required-ref' })
        const reader = ci.readerOfRef(ref)
        const v = await (await import('./catalogItems.ts')).catalogItems({ registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem }, { maxAgeMs: 0 })
        if (v.readers[reader].state !== 'ok') throw new RequestError(503, `the Catalog's ${reader} cannot be read now (${v.readers[reader].error}): nothing was recorded`, { code: 'reader-failed' })
        const x = v.items.find(i => i.ref === ref) ?? null
        try {
          const r = idx.require({ ref, id: ci.catalogRequestId(ref), scope: `catalog.${reader}`, subject: x ? { title: x.title, revision: x.revision, stale: x.stale, ...(x.fact ? { fact: true } : {}) } : null, why: String(o.why ?? ''), ...(typeof o.basis === 'string' ? { basis: o.basis } : {}), ...(strs(o.evidence) ? { evidence: strs(o.evidence) } : {}), ...(typeof o.scope === 'string' ? { scope_: o.scope } : {}), ...(strs(o.blocks) ? { blocks: strs(o.blocks) } : {}), by: String(o.by ?? ''), receipt: String(o.receipt ?? '') }, thePerson())
          void (await personRequestsOf()).get(0).catch(() => null)
          return send(res, r.duplicate ? 200 : 201, r)
        } catch (e) { const x2 = e as Error & { status?: number; code?: string }; throw new RequestError(x2.status ?? 400, x2.message, { code: x2.code ?? 'required-request' }) }
      }
      // ensure_notification p3: a maintainer retires a provider scope whose service is gone for good, after its requests
      // were settled at their source; refused while a declared service still provides it.
      if (a === 'person' && wsId === 'requests' && b === 'providers' && file && method === 'POST') {
        const idx = requestIndex()
        if (!idx) throw new RequestError(503, 'no request index on this service')
        const o = await body(req) as Record<string, unknown>
        if (o.op !== 'retire') throw new RequestError(400, 'op is retire')
        const live = await serviceProviders()
        if (live === null) throw new RequestError(503, 'the service directory cannot be read here: nothing was retired')
        if (live.some(d => `service.${d.project}.${d.service}` === file)) throw new RequestError(409, `${file} is still declared: its rows close when it answers without them`, { code: 'provider-declared' })
        try {
          const r = idx.retireScope(file, { by: String(o.by ?? ''), evidence: String(o.evidence ?? '') })
          void (await personRequestsOf()).get(0).catch(() => null)
          return send(res, 200, r)
        } catch (e) { const x = e as Error & { status?: number }; throw new RequestError(x.status ?? 400, x.message, { code: 'provider-retire' }) }
      }
      if (a === 'person' && wsId === 'requests' && b === 'required' && file && method === 'POST') {
        const idx = requestIndex()
        if (!idx) throw new RequestError(503, 'no request index on this service')
        const o = await body(req) as Record<string, unknown>
        if (o.op !== 'withdraw') throw new RequestError(400, 'op is withdraw')
        const ref = file
        try {
          const r = idx.withdrawRequired(ref.startsWith('catalog:') ? ref : `catalog:${ref}`, { by: String(o.by ?? ''), evidence: String(o.evidence ?? ''), ...(typeof o.receipt === 'string' ? { receipt: o.receipt } : {}) })
          void (await personRequestsOf()).get(0).catch(() => null)
          return send(res, 200, r)
        } catch (e) { const x = e as Error & { status?: number; code?: string }; throw new RequestError(x.status ?? 400, x.message, { code: x.code ?? 'required-request' }) }
      }

      // Project services (fixes/project-services, docs/services.md): each
      // declared service beside what its node reports. Read-only.
      if (a === 'services' && method === 'GET') {
        const m = await import('./services.ts')
        // ?project=<id> (bette_gui p1): that project's services, and where its runs are performed by default.
        const x = needExec(), desired = await m.readDesired(area), workers = x.workersState(), project = url.searchParams.get('project') || undefined
        // Readable from any origin (expo p1 ex2): a Boast page runs in an opaque origin and finds its
        // project's service here (docs/boast.md "Buttons that start something"). Read-only, as before.
        res.setHeader('access-control-allow-origin', '*')
        const recent = project ? m.recentOf(x.recentWorkers(), (await loadRegistry(config.registryFile)).workspaces.filter(w => w.project === project).map(w => w.id)) : []
        return send(res, 200, { person: thePerson(), ...m.servicesView(area, desired, workers, { project, secrets: await m.secretStates(area, desired).catch(() => ({})), trials: await m.readTrials(area) }), ...(project ? { execution: m.projectExecution(area, desired, x.workers(), workers, project, recent) } : {}) })
      }

      // Usage (retire_old_ui p1, docs/usage.md): read-only.
      if (a === 'usage' && method === 'GET') {
        if (!config.usage) throw new RequestError(503, 'usage is not configured on this service')
        if (wsId === 'budget' && !b) return send(res, 200, await config.usage.budget())
        if (wsId) throw new RequestError(404, 'not found')
        const { PERIODS } = await import('./usage.ts')
        const period = url.searchParams.get('period') ?? '7d'
        if (!(PERIODS as readonly string[]).includes(period)) throw new RequestError(400, `period is one of ${PERIODS.join(', ')}`)
        return send(res, 200, await config.usage.usage(period as import('./usage.ts').Period))
      }

      // Attempts in a time window (big_long_task p7, docs/workers.md "Attempts in a window"): read-only,
      // paged, placement and time only (no logs, no usage).
      if (a === 'attempts' && !wsId && method === 'GET') {
        const iso = (k: string) => { const v = url.searchParams.get(k); if (!v || Number.isNaN(Date.parse(v))) throw new RequestError(400, `${k} is an ISO time`); return new Date(v).toISOString() }
        const from = iso('from'), to = iso('to')
        if (from >= to) throw new RequestError(400, 'from is before to')
        const limit = Number(url.searchParams.get('limit') ?? 500)
        return send(res, 200, needExec().attemptsWindow({ from, to, after: url.searchParams.get('after'), limit: Number.isFinite(limit) ? limit : 500 }))
      }

      // Project commands (agdev_core_redesign p2, docs/services.md *Commands*): the declarations of the last
      // services pass beside the services view. Read-only; never asks a provider.
      if (a === 'commands' && !wsId && method === 'GET') {
        const m = await import('./services.ts'), c = await import('../shared/commands.ts')
        const desired = await m.readDesired(area), registered = (await loadRegistry(config.registryFile)).projects.map(p => p.id)
        const view = config.exec ? m.servicesView(area, desired, config.exec.workersState()) : null
        return send(res, 200, c.commandsView(desired, view, { instance: areaInstance(dirname(config.registryFile)), registered }))
      }

      // The code this service runs (an installed release names its agdev commit).
      if (a === 'version' && !wsId && method === 'GET') {
        const v = { ...codeVersion(), instance: areaInstance(dirname(config.registryFile)), registry: config.registryFile, webOrigin: webOriginOf(area) }
        // fixes/stall p1 step 6 (server/followHold.ts): a worker's follower kept on its release until a condition holds.
        const x = config.exec
        const held = x && v.release ? await (await import('./followHold.ts')).heldRelease(area, x.workersState(), Object.fromEntries(Object.values(x.workers().workers).map(w => [w.id, w.address ?? null])), req.socket.remoteAddress).catch(() => null) : null
        return send(res, 200, held && v.release ? { ...v, release: { ...v.release, agdevworld: held.release }, followHold: { ...held, coordinator: v.release.agdevworld } } : v)
      }

      // Machine submissions on this installation (cluster_teamwork p4,
      // server/submissions.ts): Observer's recovery requests, by receipt.
      if (a === 'submissions' && !b) {
        const sub = await import('./submissions.ts')
        if (!wsId && method === 'POST') {
          const input = await body(req, 256 * 1024) as Record<string, unknown>
          const s = (k: string) => typeof input[k] === 'string' ? input[k] as string : ''
          const r = await sub.submit(needExec(), { requester: s('requester'), workflow: s('workflow'), key: s('key'), text: s('text'), ...(s('about') ? { about: s('about') } : {}), ...(s('subject') ? { subject: s('subject') } : {}), ...(s('workspace') ? { workspace: s('workspace') } : {}) })
          return send(res, r.duplicate ? 200 : 201, { submission: r })
        }
        if (wsId && method === 'GET') return send(res, 200, { submission: await sub.viewOf(needExec(), decodeURIComponent(wsId)) })
        throw new RequestError(405, 'submissions: POST {requester, workflow, key, text, about?, workspace?}, or GET submissions/<receipt>')
      }

      // HTTP delivery from other installations (cluster_teamwork p2,
      // docs/peers.md "HTTP delivery"): one envelope per POST, authenticated by
      // the bearer credential this installation issued, stored durably (202)
      // and applied by the settle pass — never a CLI, never another store.
      // ensure_notification p4: this installation's own open requests of the person, for a peer both sides configured
      // (peers.json personRequests.share here, follow there), authenticated by the work credential this installation
      // issued to it. ?generation=&after=<cursor>[&limit=][&snapshot=1]. Read-only; never imported rows.
      if (a === 'peers' && wsId === 'person-requests' && !b && method === 'GET') {
        const { PeerStore, loadPeerConfig } = await import('./peerlink.ts')
        const s = new PeerStore({ area, registryFile: config.registryFile, exec: needExec() })
        let who: { peer: string; scope: string }
        try { who = s.verifyBearer(req.headers.authorization) } finally { s.close() }
        if (who.scope !== 'work') throw new RequestError(403, 'a management credential does not carry the person\'s requests', { code: 'peer-scope' })
        const c = loadPeerConfig(area)
        if (!('config' in c)) throw new RequestError(503, 'disabled' in c ? c.disabled : c.problems.join('; '), { code: 'peer-config' })
        const m = await import('./personRequestImports.ts')
        const person = thePerson()
        const ok = m.exportAllowed(c.config, who.peer, person)
        if ('refused' in ok) throw new RequestError(403, ok.refused, { code: 'not-shared' })
        const idx = requestIndex()
        if (!idx) throw new RequestError(503, 'no request index on this service')
        const view = await (await personRequestsOf()).get(30).catch(() => null)
        const after = url.searchParams.has('after') ? Number(url.searchParams.get('after')) : null
        if (after !== null && !Number.isInteger(after)) throw new RequestError(400, 'after is an integer')
        return send(res, 200, m.exportAnswer(idx, view, { instance: c.config.self, to: who.peer, person: person!, generation: url.searchParams.get('generation'), after, snapshot: url.searchParams.get('snapshot') === '1', limit: Number(url.searchParams.get('limit') ?? '200') || 200 }))
      }
      if (a === 'peers' && (wsId === 'messages' || wsId === 'self') && !file) {
        const { PeerStore, HTTP_BODY_MAX, loadPeerConfig } = await import('./peerlink.ts')
        const s = new PeerStore({ area, registryFile: config.registryFile, exec: needExec() })
        try {
          const who = s.verifyBearer(req.headers.authorization)
          if (wsId === 'messages' && !b && method === 'POST') {
            const raw = await body(req, HTTP_BODY_MAX)
            const r = s.receiveHttp(who.peer, raw, req.socket.remoteAddress ?? null, { credential: who.credential, scope: who.scope })
            config.peerLoop?.kick()
            return send(res, r.status, { receipt: r.receipt, duplicate: r.duplicate })
          }
          if (wsId === 'messages' && b && method === 'GET') {
            const r = s.receiptFor(who.peer, b)
            if (!r) throw new RequestError(404, `no delivery ${b} from ${who.peer} was received here`, { code: 'peer-unknown' })
            return send(res, 200, { receipt: r })
          }
          if (wsId === 'self' && !b && method === 'GET') {
            const c = loadPeerConfig(area)
            if (!('config' in c)) throw new RequestError(503, 'disabled' in c ? c.disabled : c.problems.join('; '), { code: 'peer-config' })
            const p = c.config.peers.find(x => x.instance === who.peer)
            if (!p) throw new RequestError(403, `${who.peer} holds a credential of this installation but is not a configured peer`, { code: 'peer-identity' })
            return send(res, 200, { instance: c.config.self, you: p.instance, label: p.label, credential: who.credential, scope: who.scope, accept: who.scope === 'work' ? p.accept : [], ...(who.scope === 'work' ? { acceptCreated: p.acceptCreated, listed: p.explicit.accept } : {}), ...(who.scope === 'manage' ? { grants: p.grant, manages: p.manage, parentage: p.parentage } : {}), at: new Date().toISOString() })
          }
          throw new RequestError(405, 'peers/messages: POST an envelope, or GET peers/messages/<id>; peers/self: GET')
        } finally { s.close() }
      }

      // The cluster directory (cluster_teamwork p2, docs/cluster.md): read-only,
      // unauthenticated, from caches (no repository is fetched per read).
      // cluster_building p2: every installation's projects as this installation's
      // directory (or its cached copy) has them, with the pages a person needs.
      if (a === 'cluster' && wsId === 'projects' && !b && method === 'GET') {
        const { Cluster } = await import('./cluster.ts')
        const cl = new Cluster({ area, registryFile: config.registryFile, exec: needExec() })
        const d = await cl.consult({}).catch(e => ({ source: null, fetched: null, stale: (e as Error).message, directory: null }))
        const page = (view: string | null, rel: string) => { try { return view ? new URL(rel, view).href : null } catch { return null } }
        return send(res, 200, {
          source: d.source, fetched: d.fetched, stale: d.stale, self: d.directory?.instance ?? null,
          installations: (d.directory?.entries ?? []).map(e => ({
            instance: e.instance, name: e.advertisement?.name ?? null, host: e.advertisement?.host ?? null, state: e.state, via: e.via, fetched: e.fetched, error: e.error,
            advertised: !!e.advertisement?.projects, about: e.advertisement?.about ?? null,
            pages: { dashboard: page(e.advertisement?.view ?? null, '#/'), conversations: page(e.advertisement?.view ?? null, '../hangout/'), catalog: page(e.advertisement?.view ?? null, '#/catalog') },
            offers: (e.advertisement?.offers ?? []).map(o => ({ project: o.project, workflow: o.workflow, problem: o.problem, derived: o.derived ?? null })),
            projects: (e.advertisement?.projects ?? []).map(x => ({ ...x, page: page(e.advertisement?.view ?? null, `#/ws/${encodeURIComponent(x.id)}`) })),
          })),
        })
      }
      // cluster_building p3: this installation's `about`, edited on the Cluster view.
      if (a === 'cluster' && wsId === 'about' && !b && method === 'POST') {
        const input = await body(req) as { about?: unknown }
        if (input.about !== null && typeof input.about !== 'string') return send(res, 400, { error: 'about is text (or null to clear)' })
        const { setAbout, Cluster } = await import('./cluster.ts')
        const r = setAbout(area, input.about as string | null)
        if (r.changed) await new Cluster({ area, registryFile: config.registryFile, exec: needExec() }).advertisement({ force: true }).catch(() => null)
        return send(res, 200, { ok: true, ...r })
      }
      if (a === 'cluster' && (wsId === 'advertisement' || wsId === 'directory') && !b && method === 'GET') {
        const { Cluster } = await import('./cluster.ts')
        const cl = new Cluster({ area, registryFile: config.registryFile, exec: needExec() })
        if (wsId === 'advertisement') {
          const ad = cl.cachedAdvertisement() ?? await cl.advertisement()
          const etag = `"${ad.revision}"`
          if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag, 'cache-control': 'no-store' }); res.end(); return }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', etag })
          res.end(JSON.stringify(ad))
          return
        }
        return send(res, 200, await cl.directory())
      }

      // Managed installations over the agdev link (improve_multinodes p3, docs/management.md): read-only.
      if (a === 'manage' && method === 'GET') {
        // p4 (the Cluster view): also this installation's own identity and
        // lifecycle status, with or without a link. Nothing here asks a peer.
        const { PeerStore, loadPeerConfig } = await import('./peerlink.ts')
        const { lifecycleSample, localIdentity } = await import('./peermanage.ts')
        const c = loadPeerConfig(area)
        const local = () => ({
          instance: areaInstance(dirname(config.registryFile)), ...localIdentity(area, 'config' in c ? c.config : null),
          release: (() => { const r = codeVersion().release; return r?.agdevworld ? { commit: r.agdevworld, built: r.built ?? null } : null })(),
          lifecycle: lifecycleSample(process.env.AGDEV_LIFECYCLE || null, Date.now()),
        })
        const at = new Date().toISOString()
        if (!('config' in c)) {
          if (wsId) throw new RequestError(409, 'disabled' in c ? c.disabled : c.problems.join('; '), { code: 'peer-config' })
          return send(res, 200, { configured: false, config: 'disabled' in c ? 'disabled' : 'invalid', reason: 'disabled' in c ? c.disabled : c.problems.join('; '), at, local: local(), self: null, ancestry: [], peers: [] })
        }
        const s = new PeerStore({ area, registryFile: config.registryFile, exec: needExec() })
        try {
          if (wsId) return send(res, 200, { configured: true, operations: s.manage.show(decodeURIComponent(wsId)) })
          return send(res, 200, { configured: true, config: 'ok', reason: null, at, local: local(), ...s.manage.status(c.config) })
        } finally { s.close() }
      }

      // Execution methods (doer p1, docs/execution-methods.md): read; the default is set with a check.
      if ((a === 'methods' || a === 'execution') && !wsId) {
        const m = await import('./methods.ts')
        const actx = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem }
        if (a === 'methods' && method === 'GET') return send(res, 200, await m.methodsView(actx, area, { fresh: url.searchParams.get('fresh') === '1' }))
        if (a === 'execution' && method === 'GET') return send(res, 200, await m.loadDefault(area))
        if (a === 'execution' && method === 'PUT') {
          const b = await body(req) as { default?: unknown }
          if (typeof b?.default !== 'string') throw new RequestError(400, 'expected {default: <method>}')
          const r = await m.setDefault(actx, area, b.default)
          m.forgetMethodsView()
          return send(res, 200, r)
        }
      }

      // What tells this installation from another (docs/site.md): display facts only.
      if (a === 'site' && !wsId && method === 'GET') {
        // The workbench's link (aggressive_modularization p1): the workbench-page role's project, its service `workbench`, while it runs.
        let workbench: { project: string; url: string } | null = null
        try {
          const holder = (await (await import('./summon.ts')).loadRoles(area))?.roles['workbench-page']
          if (holder && config.exec) {
            const m = await import('./services.ts')
            const s = m.servicesView(area, await m.readDesired(area), config.exec.workersState(), { project: holder.project }).services.find(x => x.service === 'workbench')
            if (s?.url && (s.status === 'running' || s.status === 'behind')) workbench = { project: holder.project, url: s.url }
          }
        } catch { /* no link */ }
        return send(res, 200, { ...(await import('./site.ts')).siteView(area), workbench })
      }

      // The workflow observation (observer p3, docs/observation.md): read-only.
      // fixes/longtask_board p1 (docs/observation.md, Cost and freshness): the default
      // question (optionally one workspace, optionally `view=work`) is served from the
      // shared snapshot within `maxAge`; named runs, `terminal=1` and `profile=1` are
      // computed now (a profile reads the settled index without rewriting it).
      if (a === 'observe' && !wsId && method === 'GET') {
        const { Observer } = await import('./observe.ts')
        const snap = await import('./observeSnapshot.ts')
        const q = url.searchParams
        const workspace = q.get('workspace') || undefined, runs = q.getAll('run'), terminal = q.get('terminal') === '1', profile = q.get('profile') === '1', view = q.get('view') || undefined
        if (view && view !== 'work') throw new RequestError(400, `view "${view}" is not known (view=work)`)
        if (runs.length || terminal || profile) {
          const o = await new Observer(config.exec ?? null, config.registryFile).observe({ workspace, runs, terminal, profile, ...(profile && !runs.length && !terminal ? { index: 'read' as const } : {}) })
          return send(res, 200, snap.project({ ...o, snapshot: { computedAt: o.observedAt, ageSeconds: 0, durationMs: null, refreshing: false, lastError: null, full: false } }, { view }))
        }
        const maxAge = q.has('maxAge') ? Number(q.get('maxAge')) : 30
        if (!Number.isFinite(maxAge) || maxAge < 0) throw new RequestError(400, 'maxAge is a number of seconds, 0 or more')
        const holder = snap.observationSnapshot(config.exec ?? null, config.registryFile)
        holder.start()
        const s = await holder.get(maxAge)
        if (!s) return send(res, 503, { error: `the observation's first snapshot is not ready yet (no refresh ended within ${snap.WAIT_MS / 1000} s); ask again shortly`, code: 'snapshot-not-ready', snapshot: holder.meta() })
        return send(res, 200, snap.project(s, { workspace, view }))
      }

      // ---- which workflow serves what (workflow_oriented p1): read-only ----
      if (a === 'workflows' && method === 'GET' && wsId === 'choices') {
        // workflow_oriented p3: a reading of choices (server/workflowChoices.ts).
        const q = (k: string) => url.searchParams.get(k) || undefined
        return send(res, 200, await (await import('./workflowChoices.ts')).workflowChoices({ registryFile: config.registryFile, area }, { since: q('since'), project: q('project'), workflow: q('workflow'), fresh: q('fresh') === '1' }))
      }
      // workflow_oriented p3 ex1: what each workflow serves, for the owner's pass (server/servesPage.ts).
      if (a === 'workflows' && wsId === 'serves') {
        const m = await import('./servesPage.ts')
        if (!config.gitea) throw new RequestError(409, `published workflows are read from Gitea, which is not configured here${config.giteaProblem ? `: ${config.giteaProblem}` : ''}`)
        const ctx: import('./access.ts').AccessContext = { registryFile: config.registryFile, area, gitea: config.gitea, refresh: url.searchParams.get('refresh') === '1' }
        if (!b && method === 'GET') return send(res, 200, await m.servesPage(ctx))
        const input = await body(req) as Record<string, unknown>
        const str = (v: unknown) => typeof v === 'string' ? v : ''
        if (b === 'confirm' && method === 'POST') return send(res, 200, { ok: true, confirmation: await m.confirmServes(area, { key: str(input.key), sha256: str(input.sha256), by: str(input.by) }) })
        if (b === 'edit' && method === 'POST') {
          const sv = (input.serves ?? {}) as Record<string, unknown>
          return send(res, 200, await m.editServes(ctx, { key: str(input.key), by: str(input.by), serves: { when: str(sv.when), ...(str(sv.not) ? { not: str(sv.not) } : {}), ...(str(sv.needs) ? { needs: str(sv.needs) } : {}) }, ...(input.base !== undefined ? { base: input.base === null ? null : str(input.base) } : {}) }))
        }
        throw new RequestError(404, 'api/workflows/serves: GET, POST confirm, POST edit')
      }
      if (a === 'workflows' && method === 'GET') {
        const m = await import('./workflowChoice.ts')
        if (!config.gitea) throw new RequestError(409, `published workflows are read from Gitea, which is not configured here${config.giteaProblem ? `: ${config.giteaProblem}` : ''}`)
        const ctx: import('./access.ts').AccessContext = { registryFile: config.registryFile, area, gitea: config.gitea, refresh: url.searchParams.get('refresh') === '1' }
        if (wsId && b) return send(res, 200, await m.workflowDetails(ctx, wsId, b))
        return send(res, 200, await m.correspondence(ctx, wsId || undefined))
      }

      // ---- project access (project_migration p4, docs/access.md): read-only ----
      if (a === 'projects' && method === 'GET') {
        const x = await import('./access.ts')
        const ctx: import('./access.ts').AccessContext = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem, refresh: url.searchParams.get('refresh') === '1' }
        const q = (k: string) => url.searchParams.get(k) || undefined
        const num = (k: string) => { const v = q(k); if (v === undefined) return undefined; const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new RequestError(400, `${k} must be a positive integer`); return n }
        const source = q('source')
        if (source !== undefined && source !== 'committed' && source !== 'worktree') throw new RequestError(400, 'source is committed or worktree')
        const ro = { rev: q('rev'), upstream: q('upstream') === '1', require: q('require'), source: source as 'committed' | 'worktree' | undefined, workspace: q('workspace') }
        if (!wsId) return send(res, 200, await x.list(ctx))
        if (!b) return send(res, 200, await x.show(ctx, wsId, ro))
        if (b === 'tree' && !file) return send(res, 200, await x.tree(ctx, wsId, q('path') ?? '.', { ...ro, depth: num('depth'), max: num('max') }))
        if (b === 'file' && !file) return send(res, 200, x.serializable(await x.read(ctx, wsId, str(q('path'), 'path'), { ...ro, maxBytes: num('maxBytes') })))
        // The file's bytes as the browser shows them (p8): a link a reader opens.
        if (b === 'raw' && !file) { const r = await x.read(ctx, wsId, str(q('path'), 'path'), ro); return sendRaw(res, q('path')!, r.bytes!) }
        if (b === 'search' && !file) return send(res, 200, await x.search(ctx, wsId, str(q('q'), 'q'), q('path') ?? '.', { ...ro, max: num('max'), regex: q('regex') === '1', ignoreCase: q('i') === '1' }))
        if (b === 'runs') {
          const published = q('published') === '1'
          if (!file) return send(res, 200, await x.runs(ctx, wsId, { ...ro, workflow: q('workflow'), published }))
          const [, , , , wf, run, sub] = parts
          if (!run) throw new RequestError(404, 'not found')
          if (!sub) return send(res, 200, await x.run(ctx, wsId, `${wf}/${run}`, { ...ro, published }))
          if (sub === 'file') return send(res, 200, x.serializable(await x.runFile(ctx, wsId, `${wf}/${run}`, str(q('path'), 'path'), { ...ro, published, maxBytes: num('maxBytes') })))
          if (sub === 'raw') { const r = await x.runFile(ctx, wsId, `${wf}/${run}`, str(q('path'), 'path'), { ...ro, published }); return sendRaw(res, q('path')!, r.bytes!) }
        }
        throw new RequestError(404, 'not found')
      }

      // ---- manifests (big_long_task p4, docs/manifests.md): each its own agreement, accepted into the catalog ----
      if (a === 'manifests') {
        const { viewBaseOf } = await import('./conversations.ts')
        const cs = config.conversations
        let person: string | null = null
        let has = (_: string) => true
        if (cs) {
          const { ConversationService } = await import('./conversationService.ts')
          const ds = new ConversationService(cs)
          const cfg = ds.config()
          person = 'disabled' in cfg ? null : cfg.person
          has = (id: string) => !!ds.conversation(id)
        }
        return await (await import('./manifestApi.ts')).handle(req, res, url, parts, { ctx: await manifestCtx(), viewBase: viewBaseOf(area), person, conversationExists: has, send, body: r => body(r) })
      }

      // ---- the catalog (user_catalog p1, docs/mycatalog.md): braindumps, reviews, grounds ----
      if (a === 'catalog') {
        const m = await import('./catalog.ts')
        const ctx = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem, challenges: await challengeStore() }
        const fresh = url.searchParams.get('refresh') === '1' ? 0 : undefined
        const text = (v: unknown) => typeof v === 'string' ? v : undefined
        // A braindump's identity is its folder path: the rest of the URL.
        const id = parts.slice(3).join('/')
        // user_catalog p2: asking the summoner for a review or for the index (its workflows review and index).
        const upkeep = async (kind: 'review' | 'index') => {
          const input = await body(req) as Record<string, unknown>
          const author = str(input.author, 'author')
          const r = await m.upkeepRequest(ctx, { kind, id: text(input.path) || undefined })
          // user_catalog p6 ex1: the same review or index at the same head, still open, is that run (duplicate).
          const q = await needExec().requestOnce({ workspace: r.workspace, workflow: r.workflow, text: r.text, author, receipt: r.receipt, via: 'browser' })
          return send(res, q.duplicate ? 200 : 201, { ...r, request: q, duplicate: q.duplicate, run: q.ref.run, href: `#/ws/${encodeURIComponent(r.workspace)}/run/${encodeURIComponent(q.ref.workflow)}/${encodeURIComponent(q.ref.run)}` })
        }
        if (wsId === 'index') {
          if (!id && method === 'GET') return send(res, 200, await m.index(ctx, { maxAgeMs: fresh }))
          if (!id && method === 'PUT') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 200, await m.putIndex(ctx, { text: str(input.text, 'text'), author: str(input.author, 'author'), base: text(input.base), message: text(input.message) }))
          }
          if (id === 'request' && method === 'POST') return await upkeep('index')
        }
        if (wsId === 'reviews' && id === 'request' && method === 'POST') return await upkeep('review')
        if (wsId === 'publication' && !id && method === 'GET') return send(res, 200, await m.publicationStatus(ctx, { maxAgeMs: fresh }))
        // cluster_building p1: the cluster's catalog this installation reads (read-only).
        if (wsId === 'cluster' && method === 'GET') {
          const st = await m.internals.needSetting(ctx)
          if (!id) { const v = await m.catalogView(ctx, { maxAgeMs: fresh }); return send(res, 200, v.configured ? { cluster: v.cluster } : { cluster: null }) }
          return send(res, 200, await (await import('./catalogCluster.ts')).clusterBraindump(ctx, st, id))
        }
        if (!wsId && method === 'GET') return send(res, 200, await m.catalogViewTimed(ctx, { maxAgeMs: fresh }))
        if (wsId === 'braindumps') {
          if (!id && method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 200, await m.changeBraindump(ctx, { op: 'add', id: str(input.id, 'id'), text: str(input.text, 'text'), author: str(input.author, 'author'), message: text(input.message) }))
          }
          // user_catalog p6: archiving one braindump or all of them (never a braindump's own path: POST has none).
          if (id === 'archive' && method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            const dryRun = input.dryRun === true
            return send(res, 200, await m.archiveBraindumps(ctx, { id: text(input.path) || undefined, all: input.all === true, author: dryRun ? text(input.author) ?? '' : str(input.author, 'author'), note: text(input.note), dryRun }))
          }
          // user_catalog p6 ex2: renaming a braindump: POST api/catalog/braindumps/move {from, to}.
          if (id === 'move' && method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 200, await m.moveBraindump(ctx, { from: str(input.from, 'from'), to: str(input.to, 'to'), author: str(input.author, 'author'), reuseArchived: input.reuseArchived === true }))
          }
          // user_catalog p6 ex1: a braindump's tags (metadata.yaml), set alone: PUT api/catalog/braindumps/<path>?tags=1.
          if (id && method === 'PUT' && url.searchParams.get('tags') === '1') {
            const input = await body(req) as Record<string, unknown>
            const list = (v: unknown) => Array.isArray(v) ? v.map(String) : undefined
            return send(res, 200, await m.setTags(ctx, { id, tags: list(input.tags), add: list(input.add), remove: list(input.remove), author: str(input.author, 'author'), base: text(input.base), message: text(input.message) }))
          }
          if (id && method === 'GET') return send(res, 200, await m.braindump(ctx, id))
          if (id && method === 'PUT') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 200, await m.changeBraindump(ctx, { op: 'edit', id, text: str(input.text, 'text'), author: str(input.author, 'author'), base: text(input.base), message: text(input.message) }))
          }
          if (id && method === 'DELETE') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 200, await m.changeBraindump(ctx, { op: 'remove', id, author: str(input.author, 'author'), force: input.force === true }))
          }
        }
        // attach_to_braindump p1: a braindump's attachment, GET api/catalog/attachments/<path>/<name>?at=<commit>
        // (the revision the page shows; the head without it); ?download=1 to save it.
        if (wsId === 'attachments' && (method === 'GET' || method === 'HEAD')) {
          const rest = parts.slice(3)
          if (rest.length < 2) throw new RequestError(404, 'api/catalog/attachments/<braindump path>/<file name>')
          const f = await m.attachmentFile(ctx, rest.slice(0, -1).join('/'), rest[rest.length - 1], url.searchParams.get('at') || undefined)
          return (await import('./challengeApi.ts')).sendFile(res, method, f.name, f.bytes, { 'x-catalog-commit': f.commit }, url.searchParams.get('download') === '1')
        }
        // user_catalog p6 ex1: drafts, outside Git (server/catalogDrafts.ts).
        if (wsId === 'drafts') {
          const d = await import('./catalogDrafts.ts')
          const [did, sub] = parts.slice(3)
          // attach_to_braindump p1: a draft's files. POST …/files?name=&base=&author= with the bytes as the body;
          // GET (HEAD) …/files/<name> for a preview (?download=1 to save it); DELETE …/files/<name> {base, author}.
          if (did && sub === 'files') {
            const name = parts.slice(5).join('/')
            if (!name && method === 'POST') {
              const { MAX_ATTACHMENT_BYTES } = await import('../shared/catalog.ts')
              const q = (k: string) => url.searchParams.get(k) ?? undefined
              const base = Number(q('base'))
              if (!Number.isInteger(base)) throw new RequestError(400, 'base must be the draft revision the file is added to')
              return send(res, 200, await d.addDraftFile(ctx, did, { name: str(q('name'), 'name'), bytes: await rawBody(req, MAX_ATTACHMENT_BYTES), base, by: str(q('author'), 'author') }))
            }
            if (name && (method === 'GET' || method === 'HEAD')) {
              const f = await d.draftAttachmentFile(ctx, did, name)
              return (await import('./challengeApi.ts')).sendFile(res, method, f.name, f.bytes, {}, url.searchParams.get('download') === '1')
            }
            if (name && method === 'DELETE') {
              const input = await body(req) as Record<string, unknown>
              if (typeof input.base !== 'number' || !Number.isInteger(input.base)) throw new RequestError(400, 'base must be a revision number')
              return send(res, 200, await d.removeDraftFile(ctx, did, name, { base: input.base, by: str(input.author, 'author') }))
            }
          }
          const input = method === 'GET' ? {} : await body(req) as Record<string, unknown>
          const num = (v: unknown, k: string) => { if (typeof v !== 'number' || !Number.isInteger(v)) throw new RequestError(400, `${k} must be a revision number`); return v }
          if (!did && method === 'GET') return send(res, 200, await d.listDrafts(ctx))
          if (!did && method === 'POST') return send(res, 201, await d.createDraft(ctx, { text: text(input.text), tags: input.tags, path: input.path, of: input.of, ofBase: input.ofBase, by: str(input.author, 'author') }))
          if (did && !sub && method === 'GET') { const r = url.searchParams.get('revision'); return send(res, 200, await d.readDraft(ctx, did, { revision: r ? Number(r) : undefined })) }
          if (did && !sub && method === 'PUT') return send(res, 200, await d.saveDraft(ctx, did, { text: input.text, tags: input.tags, path: input.path, ofBase: input.ofBase, base: num(input.base, 'base'), by: str(input.author, 'author') }))
          // user_catalog p6 ex2: the main button: save the text on the screen, then register it as one commit.
          if (did && sub === 'put' && method === 'POST') return send(res, 200, await d.putDraft(ctx, did, { text: input.text, base: num(input.base, 'base'), by: str(input.author, 'author'), path: input.path, ofBase: input.ofBase, reuseArchived: input.reuseArchived === true }))
          if (did && !sub && method === 'DELETE') return send(res, 200, await d.removeDraft(ctx, did, { by: str(input.author, 'author') }))
          if (did && sub === 'preview' && method === 'POST') return send(res, 200, await d.previewRegistration(ctx, did, { path: input.path }))
          if (did && sub === 'register' && method === 'POST') return send(res, 200, await d.registerDraft(ctx, did, { path: input.path, base: num(input.base, 'base'), by: str(input.author, 'author'), reuseArchived: input.reuseArchived === true }))
        }
        // user_catalog p7: asking the summoner from the field; its answer's actions (server/catalogAsk.ts).
        if (wsId === 'ask') {
          const k = await import('./catalogAsk.ts')
          const d = await import('./catalogDrafts.ts')
          const [did, aid, verb] = parts.slice(3)
          const input = method === 'GET' ? {} : await body(req) as Record<string, unknown>
          const request = (o: { workspace: string; workflow: string; text: string; author: string; receipt: string; node?: string }) => needExec().requestOnce({ ...o, via: 'browser' })
          if (!did && method === 'GET') return send(res, 200, { asked: await d.listAsked(ctx) })
          if (!did && method === 'POST') { const r = await k.ask(ctx, { draft: text(input.draft), base: typeof input.base === 'number' ? input.base : undefined, text: text(input.text), by: str(input.author, 'author'), request }); return send(res, r.duplicate ? 200 : 201, r) }
          if (did && aid && verb === 'do' && method === 'POST') return send(res, 200, await k.doAction(ctx, did, aid, Number(input.action), { by: str(input.author, 'author'), request }))
          if (did && aid && verb === 'decline' && method === 'POST') return send(res, 200, await k.declineAction(ctx, did, aid, Number(input.action), { by: str(input.author, 'author') }))
          if (did && aid && verb === 'dismiss' && method === 'POST') return send(res, 200, await d.dismissAsk(ctx, did, aid, { by: str(input.author, 'author') }))
        }
        // user_catalog p7: links suggested by the summoner, agreed by the owner (server/catalogLinks.ts).
        if (wsId === 'links') {
          const l = await import('./catalogLinks.ts')
          const input = method === 'GET' ? {} : await body(req) as Record<string, unknown>
          if (!id && method === 'GET') return send(res, 200, await l.links(ctx, { maxAgeMs: fresh }))
          if (!id && method === 'POST') return send(res, 201, await l.suggestLinks(ctx, { suggestion: input.suggestion, head: str(input.head, 'head'), by: str(input.author, 'author'), run: text(input.run) }))
          if (id === 'request' && method === 'POST') {
            const author = str(input.author, 'author')
            const r = await l.linksRequest(ctx, { by: author })
            const q = await needExec().requestOnce({ workspace: r.workspace, workflow: r.workflow, text: r.text, author, receipt: r.receipt, via: 'browser' })
            return send(res, q.duplicate ? 200 : 201, { ...r, kind: 'ground', request: q, duplicate: q.duplicate, run: q.ref.run, href: `#/ws/${encodeURIComponent(r.workspace)}/run/${encodeURIComponent(q.ref.workflow)}/${encodeURIComponent(q.ref.run)}` })
          }
          if (id === 'agree' && method === 'POST') return send(res, 200, await l.agreeLinks(ctx, { ...l.needSelection(input), author: str(input.author, 'author') }))
          // user_catalog p8: OK / No on a statement on disclosure (its number) or on the default licence (n: "licence").
          if (id === 'disclosure' && method === 'POST') return send(res, 200, await l.answerDisclosure(ctx, { suggestion: String(input.suggestion ?? ''), n: input.n === 'licence' ? 'licence' : Number(input.n), agree: input.agree === true, author: str(input.author, 'author') }))
          if (id === 'decline' && method === 'POST') return send(res, 200, await l.declineLinks(ctx, { ...l.needSelection(input), author: str(input.author, 'author') }))
        }
        // user_catalog p7: rules adopted from the owner's tag conventions, and what they say about the public list (server/catalogRules.ts).
        if (wsId === 'rules') {
          const r = await import('./catalogRules.ts')
          if (!id && method === 'GET') return send(res, 200, await r.rules(ctx, { maxAgeMs: fresh }))
          const input = await body(req) as Record<string, unknown>
          if (!id && method === 'POST') return send(res, 200, await r.adoptRule(ctx, { tag: input.tag, project: input.project, licence: input.licence, follows: input.follows, source: input.source, author: str(input.author, 'author') }))
          if (id === 'retire' && method === 'POST') return send(res, 200, await r.retireRule(ctx, { id: str(input.id, 'id'), author: str(input.author, 'author') }))
          // improve_publish p3: share never | default from the Catalog page (the same as agdev core catalog rules share).
          if (id === 'share' && method === 'POST') return send(res, 200, await r.shareRule(ctx, { id: str(input.id, 'id'), share: str(input.share, 'share'), author: str(input.author, 'author') }))
        }
        // user_catalog p8: what the owner's words make of each project; asking the publisher.
        if (wsId === 'waiting' && method === 'GET') return send(res, 200, await m.waitingCount(ctx))
        if (wsId === 'disclosure' && method === 'GET') return send(res, 200, await (await import('./catalogRules.ts')).disclosure(ctx, { maxAgeMs: fresh, project: id || undefined }))
        if (wsId === 'publication' && id === 'request' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          const author = str(input.author, 'author')
          const r = await (await import('./catalogRules.ts')).publicationRequest(ctx, { target: text(input.target), by: author })
          const q = await needExec().requestOnce({ workspace: r.workspace, workflow: r.workflow, text: r.text, author, receipt: r.receipt, via: 'browser' })
          return send(res, q.duplicate ? 200 : 201, { ...r, kind: 'publish', request: q, duplicate: q.duplicate, run: q.ref.run, href: `#/ws/${encodeURIComponent(r.workspace)}/run/${encodeURIComponent(q.ref.workflow)}/${encodeURIComponent(q.ref.run)}` })
        }
        // fixes/stall p3: the publication tool's read-only decision lookup (server/scopeDecision.ts).
        if (wsId === 'publication' && id === 'decision' && method === 'GET') return send(res, 200, await (await import('./scopeDecision.ts')).scopeDecisionLookup(ctx.registryFile, str(url.searchParams.get('ref'), 'ref'), { workspace: url.searchParams.get('workspace') ?? undefined }))
        if (wsId === 'publication' && id === 'check' && method === 'GET') return send(res, 200, await (await import('./catalogRules.ts')).publicationCheck(ctx, { maxAgeMs: fresh }))
        // improve_publish p3: per project what is public and why (server/publicationFacts.ts); the two requests; one batch answer.
        if (wsId === 'publication' && id.startsWith('facts/') && method === 'GET') return send(res, 200, await (await import('./publicationFacts.ts')).publicationFacts(ctx, id.slice(6), { refresh: fresh === 0, runs: url.searchParams.get('runs') === '1' }))
        if (wsId === 'publication' && (id === 'keep-local' || id === 'propose' || id === 'withdraw' || id === 'answer') && method === 'POST') {
          const pf = await import('./publicationFacts.ts')
          const input = await body(req) as Record<string, unknown>
          const author = str(input.author, 'author')
          const request = (o: { workspace: string; workflow: string; text: string; author: string; receipt: string }) => needExec().requestOnce({ ...o, via: 'browser' })
          if (id === 'keep-local') return send(res, 200, await pf.keepLocal(ctx, { project: str(input.project, 'project'), repository: text(input.repository), path: str(input.path, 'path'), revision: text(input.revision), note: text(input.note), author, request }))
          if (id === 'withdraw') return send(res, 200, await pf.withdrawKeepLocal(ctx, { project: str(input.project, 'project'), id: str(input.id, 'id'), reason: str(input.reason, 'reason'), author }))
          if (id === 'propose') return send(res, 200, await pf.proposePublication(ctx, { project: str(input.project, 'project'), items: Array.isArray(input.items) ? input.items.map(String) : [], note: text(input.note), revision: text(input.revision), author, request }))
          // fixes/stall p3: one structured decision on the question's binding (approve-all, decline-all or select, naming
          // the version, digest and event the page showed), in the installation's person's name; then the run resumes.
          // An unbound question takes words. One decision stands under the run's lock; a retry is that decision.
          const ws = await workspace(str(input.workspace, 'workspace'))
          const ref = { workflow: str(input.workflow, 'workflow'), run: str(input.run, 'run') }
          const question = str(input.question, 'question')
          const answer = await pf.catalogAnswerOp(ws, { ...ref, question, mode: text(input.mode), version: text(input.version), digest: text(input.digest), event: typeof input.event === 'number' ? input.event : undefined, approve: input.approve, decline: input.decline, text: text(input.text), author })
          let r: Awaited<ReturnType<typeof runOp>>
          try { r = await runOp(ws, ref, answer.op as unknown as OpInput, { by: author, via: 'browser' }) } catch (e) {
            const dt = e instanceof RequestError ? e.detail as { code?: string; same?: boolean } | undefined : undefined
            if (dt?.code === 'scope-answered' && dt.same) return send(res, 200, { ok: true, duplicate: true, message: `Already answered with the same decision: ${ref.workflow}/${ref.run} ${question}.` })
            throw e
          }
          const x = config.exec
          const job = x && hostOf(r.record.executor) === x.executor ? (await x.continue(ws, ref)).job : null
          const settled = r.record.questions[question]?.answers.at(-1)
          return send(res, 200, { ok: true, duplicate: r.duplicate ?? false, message: `Answered ${ref.workflow}/${ref.run} ${question}${job ? '; the publisher resumes' : ''}.`, text: settled?.text ?? '', decision: settled?.scope ?? null, job })
        }
        if (wsId === 'publication' && id === 'add' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          return send(res, 200, await (await import('./catalogRules.ts')).publicationAdd(ctx, { id: str(input.path, 'path'), author: str(input.author, 'author') }))
        }
        // use_braindump_more p2: operating guidance, read by the review and corrected by the owner (server/guidance.ts).
        if (wsId === 'guidance') {
          const g = await import('./guidance.ts')
          if (method === 'GET') return send(res, 200, id ? await g.guidanceOf(ctx, id) : await g.guidanceList(ctx))
          const input = await body(req) as Record<string, unknown>
          const version = typeof input.version === 'number' ? input.version : undefined
          if (id === 'assess' && method === 'POST') return send(res, 200, await g.assessGuidance(ctx, { id: str(input.path, 'path'), base: text(input.base), version, assessment: (input.assessment ?? {}) as import('./guidance.ts').Assessment, by: str(input.author, 'author'), run: text(input.run) }))
          if (id === 'owner' && method === 'POST') {
            const op = str(input.op, 'op')
            if (op !== 'apply' && op !== 'set' && op !== 'withdraw' && op !== 'answer') throw new RequestError(400, 'op is apply, set, withdraw or answer')
            return send(res, 200, await g.ownerGuidance(ctx, { id: str(input.path, 'path'), op, version, recipients: input.recipients, answer: text(input.answer), by: str(input.author, 'author') }))
          }
        }
        // bd-to-wfnode p1: workflow node templates from braindumps (server/nodeProposals.ts).
        if (wsId === 'nodes') {
          const np = await import('./nodeProposals.ts')
          if (method === 'GET') return send(res, 200, await np.nodeReadingOf(ctx, str(url.searchParams.get('path'), 'path')))
          const input = await body(req) as Record<string, unknown>
          if (id === 'propose' && method === 'POST') return send(res, 200, await np.proposeNodes(ctx, { id: str(input.path, 'path'), base: text(input.base), version: typeof input.version === 'number' ? input.version : undefined, input: (input.reading ?? {}) as import('./nodeProposals.ts').ProposalInput, by: str(input.author, 'author'), run: text(input.run) }))
          if (id === 'decide' && method === 'POST') {
            const op = str(input.op, 'op')
            if (op !== 'adopt' && op !== 'decline') throw new RequestError(400, 'op is adopt or decline')
            if (typeof input.n !== 'number') throw new RequestError(400, 'n is the item number')
            // ensure_notification p2: bound to the reading shown (a newer reading's item n is another proposal)
            if (!text(input.reading)) throw new RequestError(400, 'reading is required: the id of the reading you were shown (reload the Catalog page)', { code: 'selection-unbound' })
            return send(res, 200, await np.decideNode(ctx, { id: str(input.path, 'path'), n: input.n, op, by: str(input.author, 'author'), reading: text(input.reading) }))
          }
        }
        // general_workflow p5: shared workflows and fragments from braindumps (server/workflowProposals.ts).
        if (wsId === 'workflows') {
          const wp = await import('./workflowProposals.ts')
          if (method === 'GET' && id === 'draft') return send(res, 200, await wp.draftOf(ctx, { id: str(url.searchParams.get('path'), 'path'), n: Number(url.searchParams.get('n')), reading: url.searchParams.get('reading') || undefined }))
          if (method === 'GET') return send(res, 200, await wp.workflowReadingOf(ctx, str(url.searchParams.get('path'), 'path')))
          const input = await body(req) as Record<string, unknown>
          if (id === 'propose' && method === 'POST') return send(res, 200, await wp.proposeWorkflows(ctx, { id: str(input.path, 'path'), base: text(input.base), version: typeof input.version === 'number' ? input.version : undefined, input: (input.reading ?? {}) as import('./workflowProposals.ts').ProposalInput, by: str(input.author, 'author'), run: text(input.run) }))
          if (id === 'decide' && method === 'POST') {
            const op = str(input.op, 'op')
            if (op !== 'adopt' && op !== 'decline' && op !== 'record') throw new RequestError(400, 'op is adopt, decline or record')
            if (typeof input.n !== 'number') throw new RequestError(400, 'n is the item number')
            if (!text(input.reading)) throw new RequestError(400, 'reading is required: the id of the reading you were shown (reload the Catalog page)', { code: 'selection-unbound' })
            return send(res, 200, await wp.decideWorkflow(ctx, { id: str(input.path, 'path'), n: input.n, op, by: str(input.author, 'author'), reading: text(input.reading), commit: text(input.commit), ...(typeof input.revision === 'number' ? { revision: input.revision } : {}) }))
          }
        }
        // user_catalog p6 ex1: tag proposals (outside Git until accepted).
        if (wsId === 'tag-proposals') {
          if (!id && method === 'GET') return send(res, 200, { proposals: await m.tagProposals(ctx, { id: url.searchParams.get('braindump') || undefined, all: url.searchParams.get('all') === '1' }) })
          if (!id && method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 201, await m.proposeTags(ctx, { id: str(input.braindump, 'braindump'), changes: Array.isArray(input.changes) ? input.changes as { op?: string; tag?: string; reason?: string }[] : [], by: str(input.author, 'author'), run: text(input.run), note: text(input.note), base: text(input.base) }))
          }
          if (id && method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 200, await m.decideTagProposal(ctx, { proposal: id, accept: Array.isArray(input.accept) ? input.accept.map(String) : undefined, dismiss: input.dismiss === true, author: str(input.author, 'author') }))
          }
        }
        // user_catalog p3: the owner's standing preferences (preferences/<name>.md).
        if (wsId === 'preferences') {
          if (!id && method === 'GET') return send(res, 200, await m.preferences(ctx, { maxAgeMs: fresh }))
          if (id && method === 'GET') return send(res, 200, await m.preference(ctx, id))
          if (id && method === 'PUT') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 200, await m.changePreference(ctx, { op: 'put', name: id, text: str(input.text, 'text'), author: str(input.author, 'author'), base: text(input.base), message: text(input.message) }))
          }
          if (id && method === 'DELETE') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 200, await m.changePreference(ctx, { op: 'remove', name: id, author: str(input.author, 'author'), base: text(input.base) }))
          }
        }
        if (wsId === 'reviews' && id && method === 'GET') return send(res, 200, await m.review(ctx, id))
        if (wsId === 'reviews' && id && method === 'PUT') {
          const input = await body(req) as Record<string, unknown>
          return send(res, 200, await m.putReview(ctx, { id, text: str(input.text, 'text'), author: str(input.author, 'author'), base: text(input.base), message: text(input.message) }))
        }
        if (wsId === 'why' && b && !file && method === 'GET') return send(res, 200, await m.why(ctx, b))
        // bind_braindump_to_projects p1: PUT | DELETE api/catalog/bound/<project>/<braindump path> {note, author, base}.
        // p2: PUT | DELETE api/catalog/bound-all/<braindump path> {note, author, base}: every project of the plan.
        if (wsId === 'bound-all' && b && (method === 'PUT' || method === 'DELETE')) {
          const input = await body(req) as Record<string, unknown>
          const o = { project: null, braindump: parts.slice(3).join('/'), author: str(input.author, 'author'), base: text(input.base) }
          return send(res, 200, method === 'PUT' ? await m.bindBraindump(ctx, { ...o, note: text(input.note) }) : await m.unbindBraindump(ctx, o))
        }
        if (wsId === 'bound' && b && parts.length > 4 && (method === 'PUT' || method === 'DELETE')) {
          const input = await body(req) as Record<string, unknown>
          const o = { project: b, braindump: parts.slice(4).join('/'), author: str(input.author, 'author'), base: text(input.base) }
          return send(res, 200, method === 'PUT' ? await m.bindBraindump(ctx, { ...o, note: text(input.note) }) : await m.unbindBraindump(ctx, o))
        }
        if (wsId === 'plans' && b && !file && method === 'GET') return send(res, 200, await m.plan(ctx, b))
        if (wsId === 'plans' && !b && method === 'PUT') {
          const input = await body(req) as Record<string, unknown>
          return send(res, 200, await m.putPlan(ctx, { text: str(input.text, 'text'), author: str(input.author, 'author'), message: text(input.message) }))
        }
        throw new RequestError(404, `no route for ${method} ${url.pathname}`)
      }

      // ---- summoning (summoner p2, docs/summon.md): a plan's projects arrive here ----
      if (a === 'summon') {
        const s = await import('./summon.ts')
        const ctx = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem }
        if (!wsId && method === 'GET') return send(res, 200, await s.status(ctx, { plan: url.searchParams.get('plan') || undefined }))
        if (wsId === 'apply' && !b && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          return send(res, 200, await s.apply(ctx, { plan: typeof input.plan === 'string' ? input.plan : undefined, dryRun: input.dryRun === true }))
        }
        // Importing a user's development style (summoner p5 ex1): read
        // github.com/<user>/mycatalog and request summoner/propose with it.
        if (wsId === 'style' && !b && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          const r = await s.styleRequest(ctx, { user: typeof input.user === 'string' ? input.user : undefined, source: typeof input.source === 'string' ? input.source : undefined, whole: input.whole === true })
          if (input.dryRun === true) return send(res, 200, r)
          // bd-to-wfnode p3: a catalog of examples only asks the summoner nothing; its examples are adopted here.
          if (r.summonerProblem) throw new RequestError(409, r.summonerProblem)
          if (!r.projects.length || !r.workspace) return send(res, 200, { ...r, message: 'The catalog lists no projects: nothing is proposed. Adopt, adapt or skip its node examples here.' })
          const q = await needExec().request({ workspace: r.workspace, workflow: r.workflow, text: r.text, author: str(input.author, 'author'), receipt: `style-${r.user}-${r.commit.slice(0, 12)}-${Date.now()}`, via: 'browser' })
          return send(res, 201, { ...r, request: q, href: `#/ws/${encodeURIComponent(r.workspace)}/run/${encodeURIComponent(q.ref.workflow)}/${encodeURIComponent(q.ref.run)}` })
        }
        // general_workflow p5: one published shared workflow or fragment adopted (as shown, adapted in the editor, renamed) or skipped.
        if (wsId === 'style' && b === 'workflow-example' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          const { decideWorkflowExample } = await import('./workflowExamples.ts')
          const op = input.op === 'skip' || input.op === 'adopt' || input.op === 'prepare' ? input.op : null
          if (!op) throw new RequestError(400, 'op is adopt, prepare or skip')
          return send(res, 200, await decideWorkflowExample(ctx, { source: str(input.source, 'source'), commit: str(input.commit, 'commit'), kind: input.kind === 'fragment' ? 'fragment' : 'workflow', id: str(input.id, 'id'), op,
            ...(typeof input.as === 'string' && input.as ? { as: input.as } : {}), ...(typeof input.revise === 'number' ? { revise: input.revise } : {}),
            ...(typeof input.text === 'string' && input.text ? { text: input.text } : {}), ...(input.whole === true ? { whole: true } : {}), by: str(input.author, 'author') }))
        }
        // bd-to-wfnode p3: one published node example adopted (as shown, adapted, renamed) or skipped here.
        if (wsId === 'style' && b === 'example' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          const { decideExample } = await import('./nodeExamples.ts')
          const op = input.op === 'skip' ? 'skip' : input.op === 'adopt' ? 'adopt' : null
          if (!op) throw new RequestError(400, 'op is adopt or skip')
          return send(res, 200, await decideExample(ctx, { source: str(input.source, 'source'), commit: str(input.commit, 'commit'), template: str(input.template, 'template'), op,
            ...(typeof input.as === 'string' && input.as ? { as: input.as } : {}), ...(typeof input.revise === 'number' ? { revise: input.revise } : {}),
            ...(input.wording && typeof input.wording === 'object' ? { wording: input.wording as Record<string, string> } : {}),
            ...(typeof input.braindump === 'string' && input.braindump ? { braindump: input.braindump } : {}), ...(input.whole === true ? { whole: true } : {}), by: str(input.author, 'author') }))
        }
        throw new RequestError(404, `no route for ${method} ${url.pathname}`)
      }

      // ---- reusable findings (improve_workflow p2, docs/knowledge.md): read-only ----
      if (a === 'knowledge' && method === 'GET') {
        const k = await import('./knowledge.ts')
        const ctx: import('./access.ts').AccessContext = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem, refresh: url.searchParams.get('refresh') === '1' }
        const q = (n: string) => url.searchParams.get(n) || undefined
        const o = { rev: q('rev'), as: q('as'), upstream: q('upstream') === '1', current: q('current') }
        if (!wsId) return send(res, 200, await k.listFindings(ctx, { ...o, withBody: q('body') === '1', collection: q('collection'), project: q('project'), category: url.searchParams.getAll('category'), tag: url.searchParams.getAll('tag'), text: q('text') }))
        if (wsId === 'collections' && !b) return send(res, 200, await k.listFindings(ctx, { ...o, project: q('project') }))
        if (wsId === 'finding' && !b) return send(res, 200, await k.showFinding(ctx, str(q('id'), 'id'), o))
        if (wsId === 'check' && !b) return send(res, 200, await k.checkCollection(ctx, str(q('collection'), 'collection'), o))
        if (wsId === 'decisions' && !b) return send(res, 200, await k.runDecisions(ctx, str(q('project'), 'project'), str(q('run'), 'run')))
        throw new RequestError(404, 'not found')
      }

      // ---- scoped context (p13, p14; docs/context.md): the matrix, blocks, details ----
      if (a === 'context') {
        const { ContextStore, applyBlockOp, scopeTarget } = await import('./contextStore.ts')
        const store = new ContextStore(area)
        const q = (k: string) => url.searchParams.get(k) || undefined
        if (!wsId && method === 'GET') {
          const { contextMatrix } = await import('./contextView.ts')
          const access = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem }
          // What a run would be given reads the published source (p20), not a checkout.
          const reg = await registered(str(q('workspace'), 'workspace'))
          const ws = config.gitea && reg.project ? await (await import('./published.ts')).publishedWorkspace(access, reg, { discovery: true }) : await workspace(reg.id)
          return send(res, 200, await contextMatrix(access, ws, q('workflow') ?? null))
        }
        // workflow_oriented p2: what a run is given at its start, by source (?target=<project>[/<workflow>]).
        if (wsId === 'weigh' && !b && method === 'GET') {
          const access = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem }
          return send(res, 200, await (await import('./contextWeigh.ts')).weigh(access, q('target')))
        }
        // Blocks of one scope, or of every scope (?all=1).
        if (wsId === 'blocks' && !b && method === 'GET') {
          if (q('all')) return send(res, 200, { blocks: await store.all() })
          return send(res, 200, { blocks: await store.blocks(scopeTarget(str(q('scope'), 'scope'), q('project'), q('workflow'))) })
        }
        if (wsId === 'block' && !b) {
          if (method === 'GET') {
            const t = scopeTarget(str(q('scope'), 'scope'), q('project'), q('workflow'))
            const id = str(q('block'), 'block')
            return send(res, 200, { state: await store.read(t, id), revisions: await store.history(t, id) })
          }
          if (method === 'PUT') {
            const input = await body(req) as Record<string, unknown>
            if (typeof input.op !== 'string' || typeof input.scope !== 'string' || typeof input.block !== 'string') throw new RequestError(400, '{op, scope, project?, workflow?, block, base, by, …} (docs/context.md)')
            const r = await applyBlockOp(store, { ...(input as unknown as import('./contextStore.ts').BlockOpInput), via: typeof input.via === 'string' ? input.via : 'http' }, config.exec ? id => config.exec!.attemptRun(id) : undefined)
            return send(res, 200, { ok: true, ...r, revisions: await store.history(r.state.target, r.state.id) })
          }
        }
        // A block's detail by its logical reference; ?raw=1 as text.
        if (wsId === 'detail' && !b && method === 'GET') {
          const d = await store.detail(str(q('ref'), 'ref'))
          if (q('raw')) { res.writeHead(200, { 'content-type': `${d.name.endsWith('.json') ? 'application/json' : 'text/plain'}; charset=utf-8`, 'cache-control': 'no-store' }); res.end(d.text); return }
          return send(res, 200, d)
        }
        throw new RequestError(404, `no route for ${method} ${url.pathname}`)
      }

      // ---- the agdev dashboard and resources (p4) ----
      if (a === 'agdev') {
        if (!wsId && method === 'GET') {
          const d = await dashboard(agdev)
          // bette_gui p1: each project's default execution node and a summary of its services, so the list
          // can show and group by node from one response.
          if (config.exec) {
            const m = await import('./services.ts')
            const desired = await m.readDesired(area), workers = config.exec.workersState(), cfg = config.exec.workers()
            const view = m.servicesView(area, desired, workers), recent = config.exec.recentWorkers()
            for (const p of d.projects) {
              const e = m.projectExecution(area, desired, cfg, workers, p.id, m.recentOf(recent, p.workspaces.map(w => w.id)))
              p.execution = { node: e.node, from: e.from, known: e.known }
              p.services = view.services.filter(s => s.project === p.id).map(s => ({ service: s.service, node: s.node, status: s.status, url: s.url }))
            }
            for (const w of d.workers ?? []) w.default = cfg.default === w.id
          }
          return send(res, 200, d)
        }
        if (wsId === 'projects' && !b && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          const id = str(input.id, 'id')
          if (input.goals !== undefined && !texts(input.goals)) throw new RequestError(400, 'goals must be a list of text')
          if (input.devdocs !== undefined && input.devdocs !== 'directory' && input.devdocs !== 'submodule') throw new RequestError(400, 'devdocs is directory or submodule')
          if (!config.gitea) throw new RequestError(503, `Gitea is not available: ${config.giteaProblem ?? 'no Gitea setting'}`)
          const result = await createProject({
            dir: await workspaceDir(area, `pj-${id}`, `Creating project "${id}"`), id, name: str(input.name, 'name'), intent: typeof input.intent === 'string' ? input.intent : '',
            goals: (input.goals as string[] | undefined) ?? [], devdocs: (input.devdocs as 'directory' | 'submodule' | undefined) ?? 'directory',
            registryFile: config.registryFile, gitea: config.gitea, resume: input.resume === true, reuse: input.reuse === true,
          })
          return send(res, result.ok ? 201 : 422, result)
        }
        if (wsId === 'projects' && b === 'register' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          return send(res, 200, await registerGiteaProject(agdev, str(input.owner, 'owner'), str(input.name, 'name')))
        }
        if (wsId === 'projects' && b && file === 'workspaces' && method === 'POST') return send(res, 201, await obtainWorkspace(agdev, b))
        if (wsId === 'repositories' && !b && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          if (input.create === true) return send(res, 201, await createSharedRepository(agdev, str(input.name, 'name'), category(input.category), typeof input.description === 'string' ? input.description : ''))
          return send(res, 200, await registerSharedRepository(agdev, str(input.owner, 'owner'), str(input.name, 'name'), category(input.category)))
        }
        throw new RequestError(404, `no route for ${method} ${url.pathname}`)
      }

      // ---- shared workflows and fragments (general_workflow p4, docs/shared-workflows.md *Over HTTP*) ----
      if (a === 'shared') {
        const sv = await import('./sharedService.ts')
        const sctx = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem }
        if (!wsId && method === 'GET') return send(res, 200, await sv.sharedListing(sctx, { fresh: url.searchParams.get('fresh') === '1' }))
        // general_workflow p5: what finished runs did with the common flows (server/sharedUsage.ts).
        if (wsId === 'usage' && method === 'GET') return send(res, 200, await (await import('./sharedUsage.ts')).sharedUsage(sctx, { since: url.searchParams.get('since') || undefined, project: url.searchParams.get('project') || undefined, fresh: url.searchParams.get('fresh') === '1' }))
        if (wsId === 'promote' && !b && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          return send(res, 200, await sv.promoteFrom(sctx, str(input.workspace, 'workspace'), str(input.id, 'id'), typeof input.scope === 'string' ? input.scope : undefined))
        }
        if ((wsId === 'workflow' || wsId === 'fragment') && b) {
          const kind = wsId
          if (!file && method === 'GET') return send(res, 200, await sv.sharedOne(sctx, kind, b))
          if (!file && method === 'PUT') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 200, await sv.sharedPut(kind, b, { text: str(input.text, 'text'), by: str(input.by, 'by'), message: typeof input.message === 'string' ? input.message : undefined, expectRevision: typeof input.expectRevision === 'number' ? input.expectRevision : undefined }))
          }
          if (file === 'compare' && method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            const text = typeof input.text === 'string' ? input.text : (await sv.sharedOne(sctx, kind, b)).text
            return send(res, 200, await sv.sharedCompare(sctx, kind, b, text))
          }
          if (file === 'materialize' && kind === 'workflow' && method === 'GET') return send(res, 200, await sv.sharedMaterialize(sctx, b, str(url.searchParams.get('workspace'), 'workspace')))
          if (file === 'runs' && method === 'GET') return send(res, 200, await sv.sharedRuns(sctx, kind, b))
          // workflow_oriented p3 ex2: a person takes a marked one as theirs (a wish added; nothing else changes).
          if (file === 'take' && method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 200, await sv.takeShared(kind, b, { by: str(input.by, 'by'), ...(typeof input.words === 'string' ? { words: input.words } : {}) }))
          }
          // general_workflow p5: retire (the file removed, the id recorded as retired, one commit).
          if (file === 'retire' && method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            return send(res, 200, await sv.retireShared(sctx, kind, b, { by: str(input.by, 'by'), ...(typeof input.why === 'string' && input.why ? { why: input.why } : {}), dryRun: input.dryRun === true }))
          }
        }
        throw new RequestError(404, `no route for ${method} ${url.pathname}`)
      }

      // ---- the person's node catalog (p7/ex1, docs/node-catalog.md) ----
      if (a === 'nodes') {
        const { addExample, createTemplate, deleteTemplate, readCatalog, updateTemplate } = await import('./nodeCatalog.ts')
        const { EXAMPLES } = await import('../shared/nodeCatalog.ts')
        const content = (input: Record<string, unknown>) => ({
          name: typeof input.name === 'string' ? input.name : '', type: typeof input.type === 'string' ? input.type : '',
          description: typeof input.description === 'string' ? input.description : '', expectation: typeof input.expectation === 'string' ? input.expectation : '',
          ...(isObj(input.appearance) ? { appearance: { icon: String(input.appearance.icon ?? ''), color: String(input.appearance.color ?? '') } } : {}),
          ...(input.expectations !== undefined ? { expectations: input.expectations as never } : {}),
          ...(input.example === true ? { example: true } : {}),
          ...(input.knowledge !== undefined ? { knowledge: input.knowledge as never } : {}),
        })
        if (!wsId && method === 'GET') {
          const r = await readCatalog(area)
          return send(res, 200, { ...r, examples: Object.entries(EXAMPLES).map(([id, c]) => ({ id, ...c })) })
        }
        if (!wsId && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          return send(res, 201, { ok: true, ...(await createTemplate(area, str(input.id, 'id'), content(input), typeof input.by === 'string' ? input.by : '')) })
        }
        if (wsId === 'examples' && b && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          return send(res, 201, { ok: true, ...(await addExample(area, b, typeof input.by === 'string' ? input.by : '', typeof input.id === 'string' && input.id.trim() ? input.id.trim() : undefined)) })
        }
        if (wsId && !b && method === 'PUT') {
          const input = await body(req) as Record<string, unknown>
          if (typeof input.expectRevision !== 'number') throw new RequestError(400, 'expectRevision is required: the revision the edit was based on')
          return send(res, 200, { ok: true, ...(await updateTemplate(area, wsId, content(input), input.expectRevision, typeof input.by === 'string' ? input.by : '')) })
        }
        if (wsId && !b && method === 'DELETE') {
          const rev = Number(url.searchParams.get('revision'))
          if (!Number.isInteger(rev) || rev < 1) throw new RequestError(400, 'revision is required: the revision being deleted')
          return send(res, 200, { ok: true, ...(await deleteTemplate(area, wsId, rev, url.searchParams.get('by') ?? '')) })
        }
        throw new RequestError(404, `no route for ${method} ${url.pathname}`)
      }

      // The home page's stream: registry changes only.
      if (a === 'events' && method === 'GET') {
        if (!config.watcher) throw new RequestError(404, 'watching is disabled')
        return await config.watcher.stream(undefined, req, res)
      }

      if (a === 'workspaces' && !wsId && method === 'GET') {
        const reg = await registry()
        const list: WorkspaceSummary[] = await Promise.all(reg.workspaces.map(async w => {
          const o = await observe(w)
          return { id: w.id, label: w.label, host: w.host, observed: { available: o.available, reason: o.reason, projectId: o.projectId, projectName: o.projectName, branch: o.branch, head: o.head } }
        }))
        const out: WorkspacesResponse = { approver: reg.approver, workspaces: list, registry: { path: config.registryFile, exists: reg.exists }, area: { path: area, sources: join(area, 'sources') } }
        return send(res, 200, out)
      }
      // Registration writes only the registry. A relative path is taken from the authoring area.
      if (a === 'workspaces' && !wsId && method === 'POST') {
        const input = await body(req) as Record<string, unknown>
        if (typeof input.path !== 'string' || !input.path.trim()) throw new RequestError(400, 'path is required')
        const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : undefined
        const path = input.path.trim()
        const result = await registerWorkspace(config.registryFile, isAbsolute(path) ? path : join(area, path), { id, area })
        return send(res, result.ok ? 200 : 422, result)
      }
      // Creation writes only beneath the project root (server/placement.ts; the CLI takes any destination).
      if (a === 'projects' && !wsId && method === 'POST') {
        const input = await body(req) as Record<string, unknown>
        for (const k of ['id', 'name']) if (typeof input[k] !== 'string') throw new RequestError(400, `${k} is required`)
        if (input.goals !== undefined && !texts(input.goals)) throw new RequestError(400, 'goals must be a list of text')
        const rel = typeof input.dir === 'string' && input.dir.trim() ? input.dir.trim() : `pj-${input.id}`
        const dir = await workspaceDir(area, rel, `Creating project "${String(input.id)}"`)
        const result = await createProject({
          dir, id: String(input.id).trim(), name: String(input.name), intent: typeof input.intent === 'string' ? input.intent : '',
          goals: (input.goals as string[] | undefined) ?? [], sourcesDir: join(area, 'sources'),
          devdocsSource: typeof input.devdocsSource === 'string' && input.devdocsSource.trim() ? input.devdocsSource.trim() : undefined,
          registryFile: config.registryFile, resume: input.resume === true,
        })
        return send(res, result.ok ? 201 : 422, result)
      }
      if (a !== 'workspaces' || !wsId) throw new RequestError(404, 'not found')

      if (b === 'events' && method === 'GET') {
        if (!config.watcher) throw new RequestError(404, 'watching is disabled')
        const ws = await workspace(wsId)
        return await config.watcher.stream(ws, req, res)
      }

      // Published reads and drafts (p20) need the registration, not its checkout:
      // they are answered whatever the checkout's state, or without one.
      if (b === 'published-head' || b === 'published' || b === 'drafts') {
        const definitions = await handleDefinitions(req, res, url, method, wsId, b, file, action)
        if (definitions) return
      }

      const ws = await workspace(wsId)
      if (method === 'GET') await withRepositories(ws, url.searchParams.get('refresh') === '1')
      if (b === 'project' && !file) {
        if (method === 'GET') return send(res, 200, await ws.projectResponse())
        if (method === 'PUT') {
          const input = await body(req) as Record<string, unknown>
          const saved = await ws.saveProject(asProject(input.project), typeof input.base === 'string' ? input.base : undefined)
          config.watcher?.noteOwnWrite(ws, 'project.yaml', saved.rev)
          return send(res, 200, { ok: true, ...saved })
        }
      }
      // Runs (docs/runs.md): GET runs, GET runs/<wf>/<run>[?rev=], GET runs/<wf>/<run>/file?path=,
      // POST runs/<wf>/<run>/ops {op, …, by, expectSeq}.
      if (b === 'runs') {
        // The newest VIEW_RUNS by last change; `x-wfe-runs-omitted` says how many older ones are left out
        // (`?all=1` lists every run).
        if (!file && method === 'GET') {
          const facts = config.exec ? (ref: RunRef, rec: RunRecord) => hostFacts(config.exec!, ws.reg.id, ref, rec) : undefined
          const { runs, omitted } = url.searchParams.get('all') === '1' ? { runs: await listRuns(ws, undefined, facts), omitted: 0 } : await listNewestRuns(ws, undefined, facts)
          res.setHeader('x-wfe-runs-omitted', String(omitted))
          return send(res, 200, runs)
        }
        // A person's request: the run with their words, queued for the executor.
        if (!file && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          // agdev_core_redesign p12: runProfile: "<name>", this run's own execution profile (null or absent: the defaults).
          const runProfile = input.runProfile === undefined || input.runProfile === null ? undefined : (() => { try { return validRunProfileName(input.runProfile) } catch (e) { throw new RequestError(400, `runProfile: ${(e as Error).message}`, { code: 'run-profile-invalid' }) } })()
          const predecessor = typeof input.predecessor === 'string' && input.predecessor ? await resolveRef(ws, input.predecessor) : undefined
          // Challenges named with the request (challenge p1), pinned now.
          // Braindumps of the catalog cited with it (user_catalog p4), as well.
          const { attachRequests, citeRequests, ConversationStore } = await import('./conversations.ts')
          const wanted = attachRequests(input.challenges), cites = citeRequests(input.cites)
          const attachments = wanted.length || cites.length ? await (async () => { const cs = config.conversations ?? new ConversationStore({ area, exec: needExec() }); try { return await cs.pinnedFor(wanted, cites) } finally { if (!config.conversations) cs.close() } })() : []
          // big_long_task p3, p4: an accepted manifest (<id>@v<N>) given with the request.
          const manifest = typeof input.manifest === 'string' && input.manifest ? await (await import('./manifests.ts')).resolveManifest(await manifestCtx(), input.manifest) : undefined
          // ultracheap_task p1 (docs/assignments.md): {task, profiles: {default?, projects?}} the task assigns.
          const assignment = input.assignment ? (() => { try { return validAssignment({ ...(input.assignment as object), by: str(input.author, 'author'), at: new Date().toISOString() }) } catch (e) { throw new RequestError(400, (e as Error).message) } })() : undefined
          // situation_aware_workflow p1 (docs/cycles.md): {task, n, claim, policy?} of a claimed cycle, with its pinned manifest.
          const cycle = input.cycle ? await (async () => { if (!manifest) throw new RequestError(400, 'a cycle is requested with its pinned manifest (manifest: <id>@v<N>)'); const c = input.cycle as Record<string, unknown>; return (await import('./manifests.ts')).cycleFor(area, { task: c.task, n: c.n, claim: c.claim, policy: c.policy, by: str(input.author, 'author') }, manifest.ref) })() : undefined
          // workflow_oriented p3: a person's request that names no workflow is a freework run whose consultation chooses.
          const notChosen = input.workflow === undefined || input.workflow === null || input.workflow === ''
          const r = await needExec().request({ workspace: ws.reg.id, workflow: notChosen ? 'freework' : str(input.workflow, 'workflow'), ...(notChosen ? { notChosen: true } : {}), text: str(input.text, 'the request text'), author: str(input.author, 'author'), receipt: str(input.receipt, 'receipt'), by: typeof input.by === 'string' ? input.by : undefined, via: 'browser', predecessor, ...(typeof input.node === 'string' && input.node ? { node: input.node } : {}), ...(attachments.length ? { attachments } : {}), ...(manifest ? { manifest } : {}), ...(assignment ? { assignment } : {}), ...(runProfile ? { runProfile } : {}), ...(cycle ? { cycle } : {}) })
          return send(res, r.duplicate ? 200 : 201, { ok: true, ...r })
        }
        const ref: RunRef = { workflow: parts[4] ?? '', run: parts[5] ?? '' }
        const sub = parts[6]
        if (!ref.workflow || !ref.run || (parts.length > 7 && sub !== 'checkpoints' && sub !== 'presentations' && sub !== 'delegations' && sub !== 'reviews')) throw new RequestError(404, 'not found')
        if (!sub && method === 'GET') return send(res, 200, await runResponse(ws, ref, { rev: url.searchParams.get('rev') || undefined }))
        if (sub === 'exec' && method === 'GET') return send(res, 200, await needExec().runView(ws.reg.id, ref))
        // What each attempt was prepared with and the next attempt now (p13, docs/context.md).
        if (sub === 'context' && method === 'GET') return send(res, 200, await (await import('./contextView.ts')).runContextView(needExec(), ws, ref))
        // A full check of an input set's or output's bytes, on a person's
        // request (project_migration p6): the result is recorded as a host fact.
        if (sub === 'verify' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          const by = typeof input.by === 'string' ? input.by.trim() : ''
          if (!by) throw new RequestError(400, 'by is required: the name of who checks')
          const m = await import('./shares.ts')
          m.setShareArea(area)
          const id = str(input.id, 'the input set or output id')
          const r = /^i[0-9]+$/.test(id) ? await m.verifyInput(ws, ref, id, { by, via: 'browser' }) : await m.verifyOutput(ws, ref, id, { by, via: 'browser' })
          return send(res, 200, { ok: true, status: r.status, detail: r.detail, seq: r.record.seq })
        }
        // Delegations (p10, docs/delegation.md): the parent's, with each child's
        // current situation; and, for a child, who delegated it. Reads only.
        if (sub === 'delegations' && !parts[7] && method === 'GET') {
          const { delegationsView } = await import('./delegate.ts')
          return send(res, 200, await delegationsView(needExec().delegate, ws, ref))
        }
        // fix6: judging a delegated result and returning it for correction,
        // the same operations as agdev core delegate dispose|revise. `yes` continues
        // past the assessment's reminders for this one request; a client shows
        // the reminders and asks before sending it, never sets it by itself.
        if (sub === 'delegations' && parts[7] && (parts[8] === 'dispose' || parts[8] === 'revise') && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          const by = typeof input.by === 'string' ? input.by.trim() : ''
          if (!by) throw new RequestError(400, 'by is required: the name of who records this')
          const store = needExec().delegate
          const meta = { ...(typeof input.receipt === 'string' ? { receipt: input.receipt } : {}), ...(typeof input.attempt === 'string' ? { attempt: input.attempt } : {}) }
          const event = typeof input.event === 'number' ? input.event : undefined
          const manifest = typeof input.manifest === 'string' ? input.manifest : undefined
          const because = input.because && typeof input.because === 'object' ? input.because as never : undefined
          const r = parts[8] === 'dispose'
            ? await store.dispose(ws, ref, parts[7], { disposition: str(input.disposition, 'disposition'), note: str(input.note, 'note'), event, manifest, yes: input.yes === true }, { by, via: 'browser', ...meta })
            : await store.revise(ws, ref, parts[7], { instruction: str(input.instruction, 'instruction'), reason: str(input.reason, 'reason'), event, manifest, because, ...(typeof input.followUp === 'string' ? { followUp: input.followUp } : {}), ...(input.reopen === true ? { reopen: true } : {}), ...(typeof input.evidence === 'string' ? { evidence: input.evidence } : {}) }, { by, via: 'browser', ...meta })
          return send(res, 200, { ok: true, duplicate: r.duplicate ?? false, seq: r.record.seq, delegation: r.record.delegations?.[parts[7]] })
        }
        // tidy p3: this run's latest result as its requester receives it
        // (agdev core run result); `requester` names the reading run. And its
        // return by that requester (agdev core run return).
        if (sub === 'result' && method === 'GET') {
          const { assessRequested } = await import('./requestedResult.ts')
          const q = new URL(req.url ?? '', 'http://x').searchParams.get('requester')
          return send(res, 200, { result: await assessRequested(needExec().delegate, { workspace: ws.reg.id, ref }, q) })
        }
        if (sub === 'return' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          const { returnRequested } = await import('./requestedResult.ts')
          const r = await returnRequested(needExec().delegate, { workspace: ws.reg.id, ref }, { requester: str(input.requester, 'requester'), instruction: str(input.instruction, 'instruction'), reason: str(input.reason, 'reason'), ...(typeof input.evidence === 'string' ? { evidence: input.evidence } : {}), ...(typeof input.resultSeq === 'number' ? { resultSeq: input.resultSeq } : {}), ...(typeof input.attempt === 'string' ? { attempt: input.attempt } : {}), ...(typeof input.by === 'string' ? { by: input.by } : {}), ...(typeof input.receipt === 'string' ? { receipt: input.receipt } : {}), via: 'browser' })
          return send(res, 200, { ok: true, correction: r.correction, duplicate: r.duplicate, job: r.job })
        }
        // fixes/stall p2: the transfer evidence (agdev core delegate inspect) and the recovery role's guarded repair of
        // one item (agdev core delegate repair). The repair is accepted only from the open attempt of a recovery run
        // Observer assigned this incident on this run (`attempt`); a name alone grants nothing.
        if (sub === 'delegations' && parts[7] && parts[8] === 'inspect' && method === 'GET') {
          const item = new URL(req.url ?? '', 'http://x').searchParams.get('item')
          return send(res, 200, await needExec().delegate.inspect(ws, ref, parts[7], item ? { item } : {}))
        }
        if (sub === 'delegations' && parts[7] && parts[8] === 'repair' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          const store = needExec().delegate
          const incident = str(input.incident, 'incident')
          const num = (k: string) => { const v = input[k]; if (typeof v !== 'number' || !Number.isInteger(v)) throw new RequestError(400, `${k} is the sequence number of the evidence acted on`); return v }
          const actor = await store.recoveryActor(typeof input.attempt === 'string' ? input.attempt : undefined, incident, { workspace: ws.reg.id, ref })
          const r = await store.repair(ws, ref, parts[7], { item: str(input.item, 'item'), incident, reason: str(input.reason, 'reason'), childUid: str(input.child, 'child'), receipt: str(input.receipt, 'receipt'), parentSeq: num('parentSeq'), childSeq: num('childSeq'), actor })
          return send(res, r.state === 'refused' && !r.recorded ? 409 : 200, { ok: r.state !== 'refused', ...r })
        }
        // fix6: one delegation's result assessment (reads only).
        if (sub === 'delegations' && parts[7] && parts[8] === 'assessment' && method === 'GET') {
          const store = needExec().delegate
          const { record, d } = await store.parentDelegation(ws, ref, parts[7])
          const { assessDelegation } = await import('./delegate.ts')
          return send(res, 200, { assessment: await assessDelegation(store, record, d) })
        }
        // Detailed IO (p10): one entry of an attempt's log in full, redacted
        // (?attempt=&line=).
        if (sub === 'io' && method === 'GET') {
          const { ioEntries } = await import('./ioview.ts')
          return send(res, 200, await ioEntries(needExec(), ws, ref, url.searchParams.get('attempt') ?? undefined, url.searchParams.get('line') ? Number(url.searchParams.get('line')) : undefined))
        }
        if (sub === 'checkpoints' && parts[7] && parts[8] === 'publish' && method === 'POST') return send(res, 200, await needExec().publishCheckpoint(Number(parts[7])))
        // What undoing the run involves (p9): facts, never an operation.
        if (sub === 'reversal' && method === 'GET') {
          const { reversalFacts } = await import('./reversal.ts')
          return send(res, 200, await reversalFacts(ws, ref))
        }
        // Integration of the accepted result (p9): its journal, a dry run, or now.
        if (sub === 'integration') {
          const x = needExec()
          if (method === 'GET') return send(res, 200, { integrations: x.integrations(ws.reg.id, ref).map(i => ({ ...i, steps: JSON.parse(i.steps) })) })
          if (method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            const by = typeof input.by === 'string' ? input.by.trim() : ''
            if (!by) throw new RequestError(400, 'by is required: the name of who integrates the result')
            return send(res, 200, { ok: true, ...(await x.integrateRun(ws, ref, { by, via: 'browser', dryRun: input.dryRun === true })) })
          }
        }
        // Human review rounds (p17, docs/reviews.md): each with its subjects
        // as served now; the person's Start review, decision and cleanup.
        // A start or an approval answers once the request is recorded; the
        // host work goes on and the page follows the round's state.
        if (sub === 'reviews') {
          const host = needExec().reviews
          if (!parts[7] && method === 'GET') {
            const rec = (await runResponse(ws, ref)).record
            return send(res, 200, { reviews: rec ? await host.view(ws, rec) : [] })
          }
          if (parts[7] && !parts[8] && method === 'GET') {
            const rec = (await runResponse(ws, ref)).record
            const v = rec ? (await host.view(ws, rec)).find(x => x.id === parts[7]) : undefined
            if (!v) throw new RequestError(404, `run ${ref.workflow}/${ref.run} has no review round ${parts[7]}`, { code: 'review-unknown' })
            // fixes/stall p7: the display PCs and lifetime a Start review of native subjects may choose (shown beside the button).
            const nc = host.presenter.config().native
            return send(res, 200, { review: v, run: { project: rec!.project, workflow: rec!.workflow, run: rec!.run, seq: rec!.seq, title: rec!.input.file }, native: { hosts: nc.hosts, defaultHost: nc.defaultHost, defaultHours: nc.defaultHours, maxHours: nc.maxHours, paused: nc.paused } })
          }
          if (parts[7] && ['start', 'decide', 'cleanup'].includes(parts[8] ?? '') && method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            const by = typeof input.by === 'string' ? input.by.trim() : ''
            if (!by) throw new RequestError(400, 'by is required: the name of who acts')
            const receipt = typeof input.receipt === 'string' ? { receipt: input.receipt } : {}
            const id = parts[7]
            if (parts[8] === 'start') {
              // fixes/stall p7: the display PC and lifetime the page showed beside the button (native subjects).
              const r = await host.start(ws, ref, id, { by, via: 'browser', ...receipt }, { wait: input.wait === true, display: typeof input.display === 'string' && input.display ? input.display : null, hours: typeof input.hours === 'number' ? input.hours : null })
              return send(res, 200, { ok: true, review: r.round })
            }
            if (parts[8] === 'decide') {
              const outcome = input.outcome === 'approved' || input.outcome === 'changes' ? input.outcome : (() => { throw new RequestError(400, 'outcome is approved or changes') })()
              const r = await host.decide(ws, ref, id, { outcome, ...(typeof input.feedback === 'string' && input.feedback.trim() ? { feedback: input.feedback } : {}), ...(Array.isArray(input.revisions) ? { revisions: input.revisions.map(String) } : {}), ...(input.synthetic === true ? { synthetic: true } : {}) }, { by, via: 'browser', ...receipt }, { wait: input.wait === true })
              return send(res, 200, { ok: true, review: r.round })
            }
            const after = await host.cleanup(ws, ref, id, { by, via: 'browser' })
            return send(res, 200, { ok: true, review: after })
          }
          throw new RequestError(404, `no route for ${method} ${url.pathname}`)
        }
        // Presentations (p7): what each record says and what this host
        // observes now; the person's start (recovery) and stop.
        if (sub === 'presentations') {
          const { Presenter } = await import('./present.ts')
          if (!parts[7] && method === 'GET') {
            const rec = (await runResponse(ws, ref)).record
            if (!rec?.presentations) return send(res, 200, { presentations: [] })
            const pr = new Presenter({ registryFile: config.registryFile, area })
            try { return send(res, 200, { presentations: await pr.view(ws, rec) }) } finally { pr.close() }
          }
          // fixes/stall p7: the person opens a native presentation on a display PC (explicit host and lifetime).
          if (parts[7] && parts[8] === 'open' && method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            const by = typeof input.by === 'string' && input.by.trim() ? input.by.trim() : ''
            if (!by) throw new RequestError(400, 'by is required: the name of who asks for it')
            const pr = new Presenter({ registryFile: config.registryFile, area, by })
            try {
              const opened = await pr.openNative(ws, ref, parts[7], { by, worker: typeof input.display === 'string' ? input.display : null, hours: typeof input.hours === 'number' ? input.hours : null, closer: typeof input.closer === 'string' ? input.closer : null, receipt: typeof input.receipt === 'string' ? input.receipt : null })
              return send(res, 200, { ok: true, reused: opened.reused, native: pr.nativeView(opened.instance) })
            } finally { pr.close() }
          }
          if (parts[7] && (parts[8] === 'start' || parts[8] === 'stop') && method === 'POST') {
            const input = await body(req) as Record<string, unknown>
            const by = typeof input.by === 'string' && input.by.trim() ? input.by.trim() : ''
            if (!by) throw new RequestError(400, 'by is required: the name of who asks for it')
            const pr = new Presenter({ registryFile: config.registryFile, area, by })
            try {
              if (parts[8] === 'start') return send(res, 200, { ok: true, ...(await pr.start(ws, ref, parts[7], { by })) })
              const results = await pr.stop(ws, ref, parts[7] === 'all' ? 'all' : parts[7], { by })
              return send(res, results.every(x => x.ok) ? 200 : 409, { ok: results.every(x => x.ok), results })
            } finally { pr.close() }
          }
          throw new RequestError(404, `no route for ${method} ${url.pathname}`)
        }
        if (sub === 'file' && method === 'GET') return send(res, 200, await readRunFile(ws, ref, url.searchParams.get('path') ?? '', { rev: url.searchParams.get('rev') ?? undefined }))
        // An adjustment of the run's future work (p7): inspect (dryRun) or apply.
        if (sub === 'adjust' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          const by = typeof input.by === 'string' ? input.by.trim() : ''
          if (!by) throw new RequestError(400, 'by is required: the name of who adjusts the run')
          const { adjustRun } = await import('./runs.ts')
          const source = (input.source && typeof input.source === 'object' ? input.source : { kind: 'person', by }) as never
          // completing (p8/ex2) and yes (fix5): the same combined operation
          // and the same reminders as agdev core run adjust --completing [--yes].
          const c = input.completing as Record<string, unknown> | undefined
          const completing = c && typeof c === 'object' ? { node: str(c.node, 'completing.node'), outcome: str(c.outcome, 'completing.outcome'), artifacts: Array.isArray(c.artifacts) ? c.artifacts.map(String) : [] } : undefined
          const r = await adjustRun(ws, ref, { text: str(input.text, 'the adjusted definition'), reason: str(input.reason, 'the reason'), source, dryRun: input.dryRun === true, expectRevision: typeof input.expectRevision === 'string' ? input.expectRevision : undefined, completing }, { by, via: 'browser', expectSeq: typeof input.expectSeq === 'number' ? input.expectSeq : undefined, advice: { yes: input.yes === true, ...assessAdvice() }, ...(typeof input.receipt === 'string' ? { receipt: input.receipt } : {}), ...(typeof input.attempt === 'string' ? { attempt: input.attempt } : {}) })
          return send(res, r.ok ? 200 : 422, r)
        }
        // Work already done, recorded as a completed node (fix5): agdev core run record-done.
        if (sub === 'record-done' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          const by = typeof input.by === 'string' ? input.by.trim() : ''
          if (!by) throw new RequestError(400, 'by is required: the name of who records it')
          const { recordDone } = await import('./runs.ts')
          const list = (k: string) => (Array.isArray(input[k]) ? (input[k] as unknown[]).map(String) : [])
          const opt = (k: string) => (typeof input[k] === 'string' ? input[k] as string : undefined)
          const r = await recordDone(ws, ref, {
            node: opt('node'), template: opt('template'), type: opt('type'), name: opt('name'), description: opt('description'), after: list('after'), before: list('before'),
            outcome: str(input.outcome, 'the outcome'), reason: str(input.reason, 'why it is recorded afterwards'), artifacts: list('artifacts'),
            commits: Array.isArray(input.commits) ? (input.commits as { commit: string; repository?: string }[]) : [], entries: Array.isArray(input.entries) ? (input.entries as number[]) : [],
            questions: list('questions'), outputs: list('outputs'), presentation: opt('presentation'),
            reported: input.reported && typeof input.reported === 'object' ? input.reported as { started?: string; ended?: string } : undefined, expectRevision: opt('expectRevision'),
          }, { by, via: 'browser', expectSeq: typeof input.expectSeq === 'number' ? input.expectSeq : undefined, ...(opt('receipt') ? { receipt: opt('receipt') } : {}) })
          return send(res, 200, { ok: true, ...r })
        }
        if (sub === 'ops' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          // Attempts and presentation facts are the execution host's; adjustments have their own route.
          // Delegations, assignment and session retirement are made by their
          // domain operations (target resolution, worker and process checks:
          // agdev core delegate, agdev core run assign|session), never as a bare record
          // (project_migration p8).
          // ch-0012 p3: a transfer's publication is WFE's and its refusal coordination's; request, withdraw and resolve go
          // through execution management below.
          const offered = OPS.filter(o => o !== 'run.create' && !o.startsWith('attempt.') && !o.startsWith('presentation.') && !o.startsWith('input.') && !o.startsWith('output.') && !o.startsWith('delegation.') && !o.startsWith('review.') && !(['run.adjust', 'run.integrate', 'run.relocate', 'run.recover', 'run.assign', 'session.retire', 'run.look-over', 'transfer.publish', 'transfer.refuse',
            'process.register', 'process.observe', 'process.result', 'process.take-up'] as string[]).includes(o)) // fixes/ch0010 p2: the executor's and the worker's, not a page's
          if (!(offered as readonly string[]).includes(input.op as string)) throw new RequestError(400, `op must be one of ${offered.join(', ')} (attempts and presentation facts are the execution host's)`)
          const by = typeof input.by === 'string' ? input.by : ''
          if (!by.trim()) throw new RequestError(400, 'by is required: the name of who records this')
          const expectSeq = typeof input.expectSeq === 'number' ? input.expectSeq : undefined
          // yes (fix5): continue past this operation's reminders, as --yes does.
          const { by: _b, expectSeq: _e, yes, ...op } = input
          const advice = { yes: yes === true, ...assessAdvice(), ...(yes !== true && op.op === 'node.complete' && typeof op.node === 'string' ? { extra: await restAdvice(ws, ref, op.node) } : {}) }
          const x = config.exec
          const reason = typeof op.reason === 'string' ? op.reason : ''
          // The person's control operations go through execution management,
          // which also terminates, queues or publishes as they require.
          if (x && op.op === 'run.stop') { const rec = await x.stop(ws, ref, by, reason, 'browser'); return send(res, 200, { ok: true, seq: rec.seq, record: rec }) }
          if (x && op.op === 'run.cancel') { const { record: rec, cleanup } = await x.cancel(ws, ref, by, reason, 'browser'); return send(res, 200, { ok: true, seq: rec.seq, record: rec, cleanup }) }
          if (op.op === 'transfer.request' || op.op === 'transfer.withdraw' || op.op === 'transfer.resolve') {
            if (!x) throw new RequestError(409, 'transfers are execution management\'s; this service has no executor', { code: 'transfer-unsupported' })
            const s = (k: string) => typeof op[k] === 'string' ? op[k] as string : ''
            if (op.op === 'transfer.request') {
              const r = await x.requestTransfer(ws, ref, { node: s('node'), to: s('to'), reason, handoff: s('handoff'), inputs: Array.isArray(op.inputs) ? op.inputs as string[] : [], attempt: s('attempt'), by, via: 'browser', ...(s('receipt') ? { receipt: s('receipt') } : {}) })
              return send(res, 200, { ok: true, seq: r.record.seq, record: r.record, transfer: r.transfer, duplicate: r.duplicate, notes: r.notes })
            }
            if (op.op === 'transfer.withdraw') { const rec = await x.withdrawTransfer(ws, ref, { transfer: s('transfer'), reason, attempt: s('attempt'), by, via: 'browser' }); return send(res, 200, { ok: true, seq: rec.seq, record: rec }) }
            // The person's page: a person's resolution (the route's authority, never the caller's words).
            const action = s('action') as 'withdraw' | 'proceed' | 'retarget'
            const r = await x.resolveTransfer(ws, ref, { transfer: s('transfer'), action, ...(s('to') ? { to: s('to') } : {}), reason, by, via: 'browser', authority: s('attempt') ? null : 'person' })
            return send(res, 200, { ok: true, seq: r.record.seq, record: r.record, notes: r.notes })
          }
          if (x && op.op === 'run.resume') { const r = await x.resume(ws, ref, by, reason, 'browser', typeof op.receipt === 'string' ? op.receipt : undefined, typeof op.profile === 'string' && op.profile.trim() ? { profile: op.profile.trim() } : {}); return send(res, 200, { ok: true, seq: r.record.seq, record: r.record, job: r.job }) }
          // workflow_oriented p3 ex1: a choice's hand-back question is the service's on every route, as
          // `agdev core run choice` composes it; a question supplied here is refused.
          if (op.op === 'run.choice') {
            if (op.question !== undefined) throw new RequestError(400, 'a choice carries no question of its own: the service composes the hand-back question (what the other workflow serves, the reasons, the node reached, the guides given, what changed). Post {op: run.choice, mode, target: {project, workflow}, because} or use agdev core run choice', { code: 'choice-question' })
            const t = op.target as { project?: unknown; workflow?: unknown } | undefined
            const { choiceOp } = await import('./handBack.ts')
            const composed = await choiceOp({ registryFile: config.registryFile, area, gitea: config.gitea }, ws, ref, { mode: op.mode === 'other' ? 'other' : 'here', target: t ? `${String(t.project ?? '')}/${String(t.workflow ?? '')}` : undefined, because: typeof op.because === 'string' ? op.because : '' })
            for (const k of Object.keys(op)) if (!['op', 'attempt', 'receipt', 'operator'].includes(k)) delete (op as Record<string, unknown>)[k]
            Object.assign(op, composed)
          }
          const r = await runOp(ws, ref, op as unknown as OpInput, { by, via: 'browser', expectSeq, advice }).catch(e => { x?.refused(typeof op.attempt === 'string' ? op.attempt : undefined, op, e); throw e })
          const extra: Record<string, unknown> = { duplicate: r.duplicate ?? false }
          // The host that executes the run (executor.host); executor.name is
          // the agent identity since p6 and differs from it when a workflow
          // names its agent (project_migration p1: browser answers waited for
          // reconcile, browser decisions were never published).
          if (x && hostOf(r.record.executor) === x.executor) {
            if (op.op === 'question.answer' || op.op === 'instruction.receive') extra.job = (await x.continue(ws, ref)).job // persisted first, then queued
            if (op.op === 'run.decide' && !r.duplicate) extra.checkpoint = await x.afterDecision(ws, ref, String(op.decision)).catch(e => ({ state: 'failed', error: (e as Error).message }))
          }
          return send(res, 200, { ok: true, seq: r.record.seq, record: r.record, ...extra })
        }
        throw new RequestError(404, `no route for ${method} ${url.pathname}`)
      }
      if (b === 'shared' && !file && method === 'POST') {
        const input = await body(req) as Record<string, unknown>
        const result = await addSharedRepository(agdev, ws, str(input.repository, 'repository'), str(input.path, 'path'))
        return send(res, result.ok ? 200 : 422, result)
      }
      if (b === 'submodules' && !file && method === 'POST') {
        const input = await body(req) as Record<string, unknown>
        if (typeof input.path !== 'string') throw new RequestError(400, 'path is required')
        if (input.create === true) {
          const result = await addNewRepository(ws, input.path, join(area, 'sources'))
          return send(res, result.ok ? 200 : 422, result)
        }
        if (typeof input.url !== 'string') throw new RequestError(400, 'url is required (or create: true for a new local repository)')
        assertNotRetired(retiredByUrl(await loadBoundary(config.registryFile, area), input.url), `Adding ${input.url} as a submodule`)
        const result = await ws.addSubmodule(input.path, input.url)
        return send(res, result.ok ? 200 : 422, result)
      }
      // Bringing the workspace forward to the published revision, only by
      // fast-forward; refused (nothing changed) otherwise.
      if (b === 'sync' && !file && method === 'POST') {
        const input = await body(req) as Record<string, unknown>
        const ctx: import('./access.ts').AccessContext = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem }
        const r = await (await import('./workspaceSync.ts')).syncWorkspace(ctx, ws, { dryRun: input.dryRun === true })
        return send(res, r.ok ? 200 : 409, r)
      }
      // general_workflow p4: a project's shared workflows, its own copy of one, and its references.
      if (b === 'shared-workflows' || b === 'shared-references') {
        const sv = await import('./sharedService.ts')
        const sctx = { registryFile: config.registryFile, area, gitea: config.gitea, giteaProblem: config.giteaProblem }
        if (b === 'shared-workflows' && !file && method === 'GET') return send(res, 200, await sv.projectShared(sctx, ws))
        if (b === 'shared-workflows' && file && action === 'copy' && method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          return send(res, 200, await sv.copyToProject(sctx, ws, file, { as: str(input.as, 'as'), name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : undefined, by: str(input.by, 'by') }))
        }
        if (b === 'shared-references' && file && method === 'GET') return send(res, 200, await sv.referenceFacts(sctx, ws, file))
        if (b === 'shared-references' && file && (method === 'PUT' || method === 'DELETE')) {
          const input = await body(req) as Record<string, unknown>
          const r = await sv.putReference(sctx, ws, file, { ...(method === 'DELETE' ? { remove: true } : { reference: (isObj(input.reference) ? input.reference : {}) as never }), by: str(input.by, 'by'), dryRun: input.dryRun === true })
          return send(res, 200, r)
        }
        throw new RequestError(404, `no route for ${method} ${url.pathname}`)
      }
      if (b === 'workflows' && !file) {
        if (method === 'GET') return send(res, 200, (await ws.workflowSummaries()).list)
        if (method === 'POST') {
          const input = await body(req) as Record<string, unknown>
          if (typeof input.id !== 'string') throw new RequestError(400, 'id is required')
          const documentation = input.documentation && typeof input.documentation === 'object' ? input.documentation as Documentation : typeof input.policy === 'string' ? input.policy : undefined
          return send(res, 201, await ws.createWorkflow(input.id, typeof input.name === 'string' ? input.name : '', documentation, typeof input.template === 'string' ? input.template : 'empty'))
        }
      }
      if (b === 'workflow-templates' && !file && method === 'GET') {
        const { WORKFLOW_TEMPLATES } = await import('./templates.ts')
        return send(res, 200, WORKFLOW_TEMPLATES)
      }
      if (b === 'workflows' && file && !action) {
        if (method === 'GET') return send(res, 200, await ws.workflowResponse(file))
        if (method === 'PUT') {
          const input = await body(req) as Record<string, unknown>
          const saved = await ws.saveWorkflow(file, asWorkflow(input.workflow), typeof input.base === 'string' ? input.base : undefined)
          config.watcher?.noteOwnWrite(ws, `devdocs/workflows/${file}`, saved.rev)
          return send(res, 200, { ok: true, ...saved })
        }
      }
      // A node from a template of the person's catalog (p7/ex1), into the saved file.
      if (b === 'workflows' && file && action === 'instantiate' && method === 'POST') {
        const input = await body(req) as Record<string, unknown>
        const list = (v: unknown, what: string) => { if (v === undefined) return undefined; if (!texts(v)) throw new RequestError(400, `${what} must be a list of text`); return v as string[] }
        const { instantiateIntoWorkflow } = await import('./nodeCatalog.ts')
        const r = await instantiateIntoWorkflow(area, ws, file, str(input.template, 'template'), { id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : undefined, repositories: list(input.repositories, 'repositories'), after: list(input.after, 'after'), before: list(input.before, 'before') })
        config.watcher?.noteOwnWrite(ws, `devdocs/workflows/${file}`, r.rev)
        return send(res, 200, { ok: true, ...r })
      }
      if (b === 'workflows' && file && action === 'approve' && method === 'POST') {
        const input = await body(req) as Record<string, unknown>
        if (!(APPROVAL_KINDS as readonly string[]).includes(input.kind as string)) throw new RequestError(400, 'kind must be intent or definition')
        const result = await ws.approve(file, input.kind as ApprovalKind, typeof input.approver === 'string' ? input.approver : '')
        config.watcher?.noteOwnWrite(ws, `devdocs/workflows/${file}`, result.rev)
        return send(res, 200, { ok: true, ...result })
      }
      throw new RequestError(404, `no route for ${method} ${url.pathname}`)
    } catch (e) {
      if (res.headersSent) { res.end(); return }
      if (e instanceof RequestError) return send(res, e.status, { error: e.message, detail: e.detail })
      if (e instanceof BoundaryError) return send(res, 400, { error: e.message })
      if (e instanceof RegistryError) return send(res, 500, { error: e.message })
      const err = e as NodeJS.ErrnoException
      // File system failures (permissions, disk) are reported, not hidden.
      if (err.code) return send(res, 500, { error: `${err.code}: ${err.message}` })
      console.error(e)
      return send(res, 500, { error: String((e as Error).message ?? e) })
    }
  }, { startCollectors })
}
