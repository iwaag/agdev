// Project services, the coordinator's side (fixes/project-services,
// docs/services.md). A project declares programs that keep running for it in
// its committed project.yaml; an execution node runs each from a checkout of
// the project's default branch and restarts it when that branch moves.
//
// Here: the desired state. One pass (the local executor's reconcile, every
// minute) reads the committed project.yaml of the registered projects through
// the access caches and writes <area>/.local/services/desired.json. A project
// that declares services is read every pass; the others every ten minutes, so
// an idle area pays one Gitea question per project in that time. Nodes read
// the file (the local one) or ask for their part (remote ones); what they
// report comes back with their facts (server/exec.ts, WorkerFacts.services).
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { SERVICE_ID, SERVICE_SECRET_NAME } from '../shared/model.ts'
import { validateProject } from '../shared/validate.ts'
import { projectCommands, serviceDigests, type CommandDecl, type StaleCode } from '../shared/commands.ts'
import { SERVICES_SCHEMA, TRIALS_SCHEMA, portVar, secretKeyOf, type DesiredFile, type DesiredService, type Trial, type TrialServiceView, type TrialsFile, type ProjectExecutionView, type RecentNode, type ServiceReport, type ServiceSecretState, type ServicesView, type ServiceStatus, type ServiceView } from '../shared/services.ts'
import { AccessError, host, read, type AccessContext } from './access.ts'
import { atomicWrite } from './files.ts'
import { withLock } from './lock.ts'
import { loadRegistry } from './registry.ts'
import { unknownNode, type WorkersConfig } from './workers.ts'
import { parseProject } from './yamlDoc.ts'

const WITH_SERVICES_MS = 50_000
const WITHOUT_SERVICES_MS = 10 * 60_000

export const desiredFile = (area: string) => join(area, '.local', 'services', 'desired.json')
const empty = (): DesiredFile => ({ schema: SERVICES_SCHEMA, at: '', services: [], problems: [], projects: {}, commands: {} })

export async function readDesired(area: string): Promise<DesiredFile> {
  try {
    const d = JSON.parse(await readFile(desiredFile(area), 'utf8')) as DesiredFile
    return d.schema === SERVICES_SCHEMA ? d : empty()
  } catch { return empty() }
}

// Trials (service_needs p2, server/trials.ts): the asked ones. Read here, because secrets and views need them.
export const trialsFile = (area: string) => join(area, '.local', 'services', 'trials.json')
export async function readTrials(area: string): Promise<Trial[]> {
  try {
    const f = JSON.parse(await readFile(trialsFile(area), 'utf8')) as TrialsFile
    return f.schema === TRIALS_SCHEMA && Array.isArray(f.trials) ? f.trials : []
  } catch { return [] }
}
// What a node should run of the trials: its part, each service marked as a trial.
export async function trialsFor(area: string, worker: string): Promise<DesiredService[]> {
  return (await readTrials(area)).flatMap(t => t.services.filter(s => s.node === worker))
}
// Every declared secret name by the key it is kept under: live services, and tried ones under <project>/<service>@trial.
async function declaredSecrets(area: string, desired?: DesiredFile): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  for (const s of [...(desired ?? await readDesired(area)).services, ...(await readTrials(area)).flatMap(t => t.services)]) {
    const k = secretKeyOf(s)
    out.set(k, [...new Set([...(out.get(k) ?? []), ...(s.secrets ?? [])])])
  }
  return out
}

// The cluster's service environment (save_load p2, docs/services.md): entries every node gives to every
// project service it starts, on top of its own environment. One file of the area, written by hand:
// {"env": {"OURWAY_SAVE_URL": "http://…/v1"}}. An entry that is not a plain NAME: "text" pair, or that
// would replace one of the node's own AGDEV_SERVICE_* variables, is left out.
export const serviceEnvFile = (area: string) => join(area, 'service-env.json')
// Built in (double_layer_network p6): AGDEV_CORE_URL, this core's address as a browser opens it — present.json's
// answerBase, which the installer writes from instance.toml — so a project's service finds the core of whatever
// installation runs it. An entry of that name in service-env.json still wins.
export async function coreUrl(area: string): Promise<string | null> {
  try {
    const base = (JSON.parse(await readFile(join(area, 'present.json'), 'utf8')) as { answerBase?: unknown }).answerBase
    return typeof base === 'string' && /^https?:\/\//.test(base) ? base.replace(/\/+$/, '') : null
  } catch { return null }
}
export async function serviceEnv(area: string): Promise<Record<string, string>> {
  const core = await coreUrl(area)
  const builtIn: Record<string, string> = core ? { AGDEV_CORE_URL: core } : {}
  let raw: unknown
  try { raw = (JSON.parse(await readFile(serviceEnvFile(area), 'utf8')) as { env?: unknown }).env } catch { return builtIn }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return builtIn
  return Object.fromEntries(Object.entries({ ...builtIn, ...(raw as Record<string, unknown>) }).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !k.startsWith('AGDEV_SERVICE_') && typeof v === 'string').sort(([a], [b]) => (a < b ? -1 : 1))) as Record<string, string>
}

// A service's secrets (service_needs p1, docs/services.md). The project declares names (project.yaml, services.<id>.secrets);
// the owner sets each value for that project and service. One file of the area on the coordinator's host, mode 0600,
// written only through `agdev core services secret`. Everything on a node runs as one user, so this keeps a value out of what is
// recorded or shown (Git, desired.json, reports, logs, API answers, pages), not from a program that goes looking.
// A value leaves this module in two ways only: `secretsFor` (to the node that starts the service) and nowhere else.
const SECRETS_SCHEMA = 'ag.wfe-service-secrets.v1'
interface SecretsFile { schema: typeof SECRETS_SCHEMA; secrets: Record<string, Record<string, { value: string; set: string }>> }
export const serviceSecretsFile = (area: string) => join(area, 'service-secrets.json')
async function readSecrets(area: string): Promise<SecretsFile> {
  let text: string
  try { text = await readFile(serviceSecretsFile(area), 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { schema: SECRETS_SCHEMA, secrets: {} }
    throw new Error(`the service secrets file cannot be read: ${(e as NodeJS.ErrnoException).code ?? 'error'}`)
  }
  let f: SecretsFile
  try { f = JSON.parse(text) as SecretsFile } catch { throw new Error('the service secrets file is not JSON; nothing is given to any service until it is repaired') }
  if (f?.schema !== SECRETS_SCHEMA || !f.secrets || typeof f.secrets !== 'object') throw new Error('the service secrets file has an unknown shape')
  return f
}
async function writeSecrets(area: string, f: SecretsFile): Promise<void> {
  const file = serviceSecretsFile(area), tmp = join(area, `.service-secrets.${randomUUID().slice(0, 8)}.tmp`)
  const fh = await open(tmp, 'wx', 0o600)
  try { await fh.writeFile(`${JSON.stringify(f, null, 1)}\n`); await fh.sync() } finally { await fh.close() }
  try { await rename(tmp, file); await chmod(file, 0o600) } catch (e) { await rm(tmp, { force: true }); throw e }
}
// <project>/<service>, or <project>/<service>@trial: the value a trial of that service gets (service_needs p2). A trial runs a
// run's commit that nobody reviewed, so it never gets the live value.
const secretKey = (target: string) => {
  const trial = target.endsWith('@trial')
  const [project, service, more] = (trial ? target.slice(0, -'@trial'.length) : target).split('/')
  if (!project || !service || more !== undefined || !/^[a-z0-9][a-z0-9_-]*$/i.test(project) || !SERVICE_ID.test(service)) throw new Error(`"${target}" is not <project>/<service> or <project>/<service>@trial`)
  return `${project}/${service}${trial ? '@trial' : ''}`
}
const digestOf = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 8)

// Sets one value. Returns whether a service declares the name now (a value nobody declares goes nowhere).
export async function setSecret(area: string, target: string, name: string, value: string): Promise<{ key: string; declared: boolean; replaced: boolean; digest: string }> {
  const key = secretKey(target)
  if (!SERVICE_SECRET_NAME.test(name)) throw new Error(`"${name}" is not a secret's name (${SERVICE_SECRET_NAME.source})`)
  if (name.startsWith('AGDEV_')) throw new Error(`"${name}": names starting with AGDEV_ are the system's own`)
  if (name in await serviceEnv(area)) throw new Error(`"${name}" is an entry of the cluster's service environment (service-env.json), which every service reads; a secret needs a name of its own`)
  const v = value.replace(/\r?\n$/, '')
  if (!v) throw new Error('the value is empty')
  if (v.includes('\0')) throw new Error('the value holds a NUL byte: an environment variable cannot carry it')
  return withLock(serviceSecretsFile(area), async () => {
    const f = await readSecrets(area)
    const replaced = !!f.secrets[key]?.[name]
    f.secrets[key] = { ...f.secrets[key], [name]: { value: v, set: new Date().toISOString() } }
    await writeSecrets(area, f)
    const declared = ((await declaredSecrets(area)).get(key) ?? []).includes(name)
    return { key, declared, replaced, digest: digestOf(v) }
  }, { what: 'service secrets' })
}
export async function unsetSecret(area: string, target: string, name: string): Promise<{ key: string; was: boolean; declared: boolean }> {
  const key = secretKey(target)
  return withLock(serviceSecretsFile(area), async () => {
    const f = await readSecrets(area)
    const was = !!f.secrets[key]?.[name]
    if (was) { delete f.secrets[key][name]; if (!Object.keys(f.secrets[key]).length) delete f.secrets[key]; await writeSecrets(area, f) }
    const declared = ((await declaredSecrets(area)).get(key) ?? []).includes(name)
    return { key, was, declared }
  }, { what: 'service secrets' })
}
// Every declared name and every set value, by service: names, state, since when, a short digest. Never a value.
export async function secretStates(area: string, desired?: DesiredFile): Promise<Record<string, ServiceSecretState[]>> {
  const f = await readSecrets(area), d = desired ?? await readDesired(area)
  const out: Record<string, ServiceSecretState[]> = {}
  const declared = await declaredSecrets(area, d)
  for (const key of [...new Set([...declared.keys(), ...Object.keys(f.secrets)])].sort()) {
    const names = [...new Set([...(declared.get(key) ?? []), ...Object.keys(f.secrets[key] ?? {})])].sort()
    if (!names.length) continue
    out[key] = names.map(name => { const e = f.secrets[key]?.[name]; return { name, declared: (declared.get(key) ?? []).includes(name), set: !!e, since: e?.set ?? null, digest: e ? digestOf(e.value) : null } })
  }
  return out
}
// The values a node needs to start these services: per service, its declared names that are set. The only way a
// value leaves the file: to the local node's pass (cli/core.ts) and to a remote worker asking for its own services
// (server/workerApi.ts, behind that worker's token).
export async function secretsFor(area: string, services: DesiredService[]): Promise<Record<string, Record<string, string>>> {
  if (!services.some(s => s.secrets?.length || (s.grants && !s.trial))) return {}
  const f = await readSecrets(area)
  const out: Record<string, Record<string, string>> = {}
  for (const s of services) {
    const key = secretKeyOf(s)
    if (s.secrets?.length) out[key] = Object.fromEntries(s.secrets.flatMap(n => (f.secrets[key]?.[n] ? [[n, f.secrets[key][n].value]] : [])))
    // p9: a service with a version-2 write gets the key it checks its grants with; a trial never does.
    if (s.grants && !s.trial) {
      const { areaInstance } = await import('./version.ts'), g = await import('./commandGrants.ts')
      const instance = areaInstance(area)
      if (instance) out[key] = { ...out[key], [g.GRANT_ENV]: await g.serviceGrantKey(area, instance, s.project, s.service) }
    }
  }
  return out
}
// p9: what a service's desired entry carries of its version-2 operations.
function commandFields(commands: CommandDecl[], service: string): Pick<DesiredService, 'commandDigests' | 'grants'> {
  const digests = serviceDigests(commands, service)
  if (!Object.keys(digests).length) return {}
  return { commandDigests: digests, ...(commands.some(c => c.service === service && c.version >= 2 && c.effect === 'write') ? { grants: true } : {}) }
}

export async function desiredFor(area: string, worker: string): Promise<DesiredService[]> {
  return (await readDesired(area)).services.filter(s => s.node === worker)
}

// One pass. `force` reads every project now. Returns what changed, as notes
// for the reconcile log.
export async function refreshDesired(ctx: AccessContext, workers: WorkersConfig, o: { force?: boolean } = {}): Promise<{ file: DesiredFile; notes: string[] }> {
  if (!ctx.gitea) return { file: await readDesired(ctx.area), notes: [] }
  const file = desiredFile(ctx.area)
  await mkdir(dirname(file), { recursive: true })
  return withLock(file, async () => {
    const prev = await readDesired(ctx.area)
    const reg = await loadRegistry(ctx.registryFile)
    const next: DesiredFile = { ...empty(), at: new Date().toISOString() }
    const notes: string[] = []
    const g = host(ctx)
    const clusterEnv = await serviceEnv(ctx.area)
    for (const p of reg.projects) {
      const memo = prev.projects[p.id]
      const kept = prev.services.filter(s => s.project === p.id), keptProblems = prev.problems.filter(x => x.project === p.id)
      // agdev_core_redesign p2: the project's commands ride on the same read (docs/services.md *Commands*).
      const keptCommands = prev.commands?.[p.id]
      const keep = () => { next.services.push(...kept); next.problems.push(...keptProblems); if (memo) next.projects[p.id] = memo; if (keptCommands) next.commands![p.id] = keptCommands }
      // A project never read for its commands (a file of an earlier release) is read once now, not in ten minutes.
      const due = o.force || !memo || memo.node === undefined || !keptCommands || Date.now() - Date.parse(memo.checked) >= (memo.services ? WITH_SERVICES_MS : WITHOUT_SERVICES_MS)
      if (!due) { keep(); continue }
      // The commands of an uncertain read: the earlier description, marked stale; the failure is recorded even without one.
      const staleCommands = (code: StaleCode) => { next.commands![p.id] = keptCommands ? { ...keptCommands, stale: code } : { commit: null, read: null, commands: [], diagnostics: [], stale: code } }
      // What was running goes on at its commit while main cannot be read.
      const failed = (detail: string, code: StaleCode) => { next.services.push(...kept); if (kept.length) next.problems.push({ project: p.id, detail }); next.projects[p.id] = { checked: next.at, commit: memo?.commit ?? null, services: kept.length, ...(memo?.node !== undefined ? { node: memo.node } : {}) }; staleCommands(code) }
      let r
      try { r = await read({ ...ctx, fetchTtlMs: 30_000 }, p.id, 'project.yaml') } catch (e) {
        if (e instanceof AccessError && e.state === 'absent') {
          next.projects[p.id] = { checked: next.at, commit: null, services: 0, node: '' }
          // Absent with provenance: the file is confirmed gone at a commit, so its commands are withdrawn. Otherwise the
          // repository or the branch was not found, which may pass: the earlier commands stay, marked stale.
          const prov = (e.detail as { provenance?: { revision?: { commit?: string }; fetch?: { state?: string } } } | undefined)?.provenance
          if (prov && prov.fetch?.state !== 'stale') next.commands![p.id] = { commit: prov.revision?.commit ?? null, read: next.at, commands: [], diagnostics: [] }
          else staleCommands('uncertain-absent')
          continue
        }
        failed(`project.yaml of ${p.id} cannot be read: ${(e as Error).message}`, 'fetch-failed'); continue
      }
      if (r.provenance.fetch?.state === 'stale') { failed(`${p.id} could not be fetched from Gitea (${r.provenance.fetch.error}); its services stay at their commit`, 'fetch-failed'); continue }
      const parsed = r.text === undefined ? null : parseProject(r.text)
      if (!parsed?.ok) { failed(`project.yaml of ${p.id} at ${r.provenance.revision.commit.slice(0, 10)} cannot be read${parsed ? `: ${parsed.problem.message}` : ''}; its services stay at their commit`, 'unreadable'); continue }
      const project = parsed.model
      const commit = r.provenance.revision.commit
      next.commands![p.id] = { commit, read: next.at, ...projectCommands({ ...project, id: p.id }) }
      const accepted = next.commands![p.id].commands
      const [owner, name] = r.provenance.repository.fullName.split('/')
      const invalid = validateProject(project).filter(i => i.severity === 'error' && i.field === 'services')
      let count = 0
      for (const sv of project.services ?? []) {
        const mine = invalid.filter(i => i.message.startsWith(`services.${sv.id}:`))
        if (mine.length) { next.problems.push({ project: p.id, service: sv.id, detail: mine.map(i => i.message).join(' ') }); continue }
        const node = sv.node || project.execution?.node || workers.default
        if (!workers.workers[node]) { next.problems.push({ project: p.id, service: sv.id, detail: unknownNode(node, `${p.id}'s project.yaml (${sv.node ? `services.${sv.id}.node` : 'execution.node'}, at ${commit.slice(0, 10)})`, workers) }); continue }
        next.services.push({ project: p.id, service: sv.id, description: sv.description, node, repository: { owner, name, url: r.provenance.repository.url ?? g.cloneUrl(owner, name) }, branch: r.provenance.repository.defaultBranch, commit, start: sv.start, cwd: sv.cwd || '.', port: sv.port, health: sv.health, watch: sv.watch, ...(sv.secrets.length ? { secrets: sv.secrets } : {}), ...(sv.requests ? { requests: sv.requests } : {}), ...commandFields(accepted, sv.id) })
        count++
        // A secret named like an entry of the cluster's service environment: the secret is given last and wins; said so the name gets changed.
        const clash = sv.secrets.filter(n => n in clusterEnv)
        if (clash.length) next.problems.push({ project: p.id, service: sv.id, detail: `secret ${clash.join(', ')} has the name of an entry of the cluster's service environment (service-env.json); the service gets the secret under that name, the other services the entry. Rename one` })
        const was = kept.find(k => k.service === sv.id)
        if (!was) notes.push(`project service ${p.id}/${sv.id}: declared for ${node} at ${commit.slice(0, 10)}`)
        else if (was.commit !== commit) notes.push(`project service ${p.id}/${sv.id}: ${r.provenance.repository.defaultBranch} moved to ${commit.slice(0, 10)}`)
      }
      // service_needs p2: every service of the project is told the ports of all of them, by name.
      const mine = next.services.filter(s => s.project === p.id)
      const ports = Object.fromEntries(mine.filter(s => s.port !== null).map(s => [portVar(s.service), s.port as number]))
      if (Object.keys(ports).length) for (const s of mine) s.ports = ports
      for (const k of kept) if (!(project.services ?? []).some(sv => sv.id === k.service)) notes.push(`project service ${p.id}/${k.service}: no longer declared; ${k.node} stops it`)
      next.projects[p.id] = { checked: next.at, commit, services: count, node: project.execution?.node ?? '' }
    }
    await atomicWrite(file, `${JSON.stringify(next, null, 1)}\n`)
    return { file: next, notes }
  }, { what: 'project services (desired state)', timeoutMs: 300_000 })
}

// What the views need of a worker: its state and what it reported.
export interface ServiceWorker { id: string; label?: string; local?: boolean; address?: string | null; state: string; at?: string | null; facts: { address?: string; servicesRoot?: string; services?: ServiceReport[] } | null }

// Where a node can be reached and where it keeps its services (bette_gui p1). The coordinator's own node is this
// host; a remote worker says both with its heartbeat (cli/remote.ts), an older one says neither. workers.json
// `address` replaces the name a node reports (server/exec.ts workersState).
export function nodePlace(area: string, w: ServiceWorker | undefined): { address: string | null; root: string | null } {
  if (!w) return { address: null, root: null }
  return { address: w.address ?? null, root: w.local ? join(area, '.local', 'services', 'host') : w.facts?.servicesRoot || null }
}

// Where a project's runs are performed: the node its committed project.yaml names (the pass's memo), else the
// node most of its recent attempts ran on, else the area's default. `recent`: the project's workspaces' attempts
// (ExecStore.recentWorkers), merged.
export function projectExecution(area: string, desired: DesiredFile, cfg: WorkersConfig, workers: ServiceWorker[], project: string, recent: RecentNode[] = []): ProjectExecutionView {
  const own = desired.projects[project]?.node || null
  const node = own ?? recent[0]?.node ?? cfg.default
  const w = workers.find(x => x.id === node)
  return { project, node, from: own ? 'project' : recent.length ? 'recent' : 'default', named: own, areaDefault: cfg.default, recent, known: !!cfg.workers[node], label: cfg.workers[node]?.label ?? node, local: cfg.workers[node]?.local === true,
    state: w?.state === 'available' ? 'available' : w?.state === 'unavailable' ? 'unavailable' : 'unknown', at: w?.at ?? null, address: nodePlace(area, w).address }
}

// The declaration beside what its node reported. `project`: only that project's.
export function servicesView(area: string, desired: DesiredFile, workers: ServiceWorker[], o: { project?: string; secrets?: Record<string, ServiceSecretState[]>; trials?: Trial[] } = {}): ServicesView {
  const out: ServiceView[] = []
  const wanted = (project: string) => !o.project || o.project === project
  const place = (node: string, project: string, service: string, port: number | null) => {
    const at = nodePlace(area, workers.find(x => x.id === node))
    return { address: at.address, url: at.address && port ? `http://${at.address}:${port}/` : null, paths: at.root ? { checkout: join(at.root, project, 'source'), log: join(at.root, project, service, 'service.log') } : null }
  }
  for (const d of desired.services) {
    if (!wanted(d.project)) continue
    const w = workers.find(x => x.id === d.node)
    const report = w?.facts?.services?.find(r => !r.trial && r.project === d.project && r.service === d.service) ?? null
    let status: ServiceStatus, detail = report?.detail ?? ''
    if (!w || w.state !== 'available') { status = 'node-silent'; detail = `${d.node} does not report${report ? `; last said: ${report.state}` : ''}` }
    else if (!report) status = 'not-reported'
    else if (report.state === 'running' && report.commit !== d.commit) status = 'behind'
    else status = report.state
    out.push({ project: d.project, service: d.service, description: d.description, node: d.node, desired: d, report, status, detail, ...place(d.node, d.project, d.service, d.port), ...(d.secrets?.length ? { secrets: d.secrets.map(name => { const st = o.secrets?.[`${d.project}/${d.service}`]?.find(x => x.name === name); return { name, set: !!st?.set, since: st?.since ?? null } }) } : {}) })
  }
  for (const w of workers) for (const r of w.facts?.services ?? []) {
    if (!wanted(r.project) || r.trial) continue
    if (desired.services.some(d => d.node === w.id && d.project === r.project && d.service === r.service)) continue
    out.push({ project: r.project, service: r.service, description: '', node: w.id, desired: null, report: r, status: r.state === 'stopped' ? 'stopped' : 'undeclared', detail: r.state === 'stopped' ? r.detail : `not declared for ${w.id}; it stops it at its next pass`, ...place(w.id, r.project, r.service, null) })
  }
  out.sort((a, b) => (a.project + a.service + a.node < b.project + b.service + b.node ? -1 : 1))
  // Trials (service_needs p2): each tried service beside what its node reports of that trial.
  const trials: TrialServiceView[] = []
  for (const t of o.trials ?? []) for (const d of t.services) {
    if (!wanted(d.project)) continue
    const w = workers.find(x => x.id === d.node)
    const report = w?.facts?.services?.find(r => r.trial === t.id && r.project === d.project && r.service === d.service) ?? null
    let status: ServiceStatus, detail = report?.detail ?? ''
    if (!w || w.state !== 'available') { status = 'node-silent'; detail = `${d.node} does not report${report ? `; last said: ${report.state}` : ''}` }
    else if (!report) { status = 'not-reported'; detail = `${d.node} starts it at its next pass` }
    else if (report.state === 'running' && report.commit !== d.commit) status = 'behind'
    else status = report.state
    const at = nodePlace(area, w)
    trials.push({ id: t.id, project: d.project, service: d.service, run: `${t.project}/${t.workflow}/${t.run}`, workspace: t.workspace, ref: `${t.workflow}/${t.run}`, node: d.node, commit: t.commit, data: t.data, asked: t.asked, ends: t.ends, port: d.port, report, status, detail, address: at.address, url: at.address && d.port ? `http://${at.address}:${d.port}/` : null,
      ...(d.secrets?.length ? { secrets: d.secrets.map(name => { const st = o.secrets?.[secretKeyOf(d)]?.find(x => x.name === name); return { name, set: !!st?.set, since: st?.since ?? null } }) } : {}) })
  }
  return { at: desired.at || null, services: out, problems: desired.problems.filter(x => wanted(x.project)), trials }
}

// A project's recent nodes from its workspaces' (ExecStore.recentWorkers), most attempts first.
export function recentOf(byWorkspace: Map<string, RecentNode[]>, workspaces: string[]): RecentNode[] {
  const sum = new Map<string, RecentNode>()
  for (const ws of workspaces) for (const r of byWorkspace.get(ws) ?? []) {
    const had = sum.get(r.node)
    sum.set(r.node, had ? { node: r.node, attempts: had.attempts + r.attempts, last: had.last > r.last ? had.last : r.last } : { ...r })
  }
  return [...sum.values()].sort((a, b) => b.attempts - a.attempts || (a.last < b.last ? 1 : -1))
}
