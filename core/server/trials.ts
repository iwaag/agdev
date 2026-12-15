// Trials of project services (service_needs p2, docs/services.md "Trials"). A run asks the cluster to run its
// project's services from the run's own commit, beside the live ones, on ports the cluster gives. The coordinator
// keeps what was asked (<area>/.local/services/trials.json) and hands each node its part with its desired services;
// the node's pass (server/serviceHost.ts) starts, watches and removes them. The coordinator's pass ends a trial:
// when its run has ended, when it was asked to, when a newer trial of the run replaced it, or after 48 hours.
// Nothing depends on the agent remembering.
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { RunRef } from '../shared/run.ts'
import { TRIALS_SCHEMA, portVar, trialRun, type DesiredService, type Trial, type TrialsFile } from '../shared/services.ts'
import { validateProject } from '../shared/validate.ts'
import { AccessError, host, read, type AccessContext } from './access.ts'
import { atomicWrite } from './files.ts'
import { withLock } from './lock.ts'
import { loadRegistry } from './registry.ts'
import { runBranch } from './runspace.ts'
import { readDesired, readTrials, trialsFile } from './services.ts'
import type { WorkersConfig } from './workers.ts'
import { RequestError } from './workspace.ts'
import { parseProject } from './yamlDoc.ts'

export const TRIAL_HOURS = 48
export const TRIAL_PORTS: [number, number] = [18700, 18799]
// The run states after which a trial has nothing left to show (shared/run.ts EXECUTION_STATES). A run that waits
// for a person (in-progress, a node waiting) keeps its trial: that is what it is for.
const ENDED = new Set(['completed', 'cancelled', 'stopped'])

const refuse = (message: string, code: string): never => { throw new RequestError(409, message, { code }) }
const write = (area: string, trials: Trial[]) => atomicWrite(trialsFile(area), `${JSON.stringify({ schema: TRIALS_SCHEMA, trials } satisfies TrialsFile, null, 1)}\n`)
const locked = async <T>(area: string, f: () => Promise<T>): Promise<T> => {
  await mkdir(dirname(trialsFile(area)), { recursive: true })
  return withLock(trialsFile(area), f, { what: 'service trials', timeoutMs: 120_000 })
}
// One trial per run. The id names the trial's folder on the node (<root>/<project>/trial-<id>).
export const trialId = (project: string, workspace: string, ref: RunRef) => `${workspace === project ? '' : `${workspace}-`}${ref.workflow}-${ref.run}`.replace(/[^A-Za-z0-9_.-]/g, '-')

export interface TrialRequest { workspace: string; ref: RunRef; services: string[]; data: 'empty' | 'copy'; by: string; runState: string | null }

// Asks for a trial of the run's commit on Gitea (the head of the run's branch). Replaces the run's earlier trial,
// keeping its ports where possible. Refuses with the reason; nothing is kept then.
export async function requestTrial(ctx: AccessContext, workers: WorkersConfig, o: TrialRequest): Promise<{ trial: Trial; replaced: Trial | null }> {
  const reg = await loadRegistry(ctx.registryFile)
  const project = reg.workspaces.find(w => w.id === o.workspace)?.project
  if (!project || !reg.projects.some(p => p.id === project)) refuse(`${o.workspace} is not a workspace of a registered project: a trial runs a project's services`, 'trial-no-project')
  const run = `${project}/${o.ref.workflow}/${o.ref.run}`
  if (o.runState && ENDED.has(o.runState)) refuse(`run ${run} is ${o.runState}: a trial belongs to a run that is still going`, 'trial-run-ended')
  const branch = runBranch(project!, o.ref)
  const push = `commit the work in the run's copy and push it (git push origin HEAD:refs/heads/${branch}), then ask again`
  let r
  try { r = await read({ ...ctx, refresh: true }, project!, 'project.yaml', { rev: branch }) } catch (e) {
    if (e instanceof AccessError && e.state === 'absent') return refuse(/has no branch/.test(e.message) ? `the run's branch ${branch} is not on Gitea yet, and a node runs a trial from Gitea: ${push}` : `project.yaml cannot be read at the run's commit: ${e.message}`, 'trial-not-on-gitea')
    throw e
  }
  if (r.provenance.fetch?.state === 'stale') refuse(`Gitea could not be asked for ${branch} (${r.provenance.fetch.error}); try again`, 'trial-fetch')
  const commit = r.provenance.revision.commit
  const parsed = r.text === undefined ? null : parseProject(r.text)
  if (!parsed?.ok) return refuse(`project.yaml at ${commit.slice(0, 10)} of ${branch} cannot be read${parsed ? `: ${parsed.problem.message}` : ''}`, 'trial-declaration')
  const model = parsed.model
  const declared = model.services ?? []
  if (!declared.length) refuse(`project.yaml at ${commit.slice(0, 10)} of ${branch} declares no service (if the copy declares one: ${push})`, 'trial-no-service')
  const unknown = o.services.filter(id => !declared.some(sv => sv.id === id))
  if (unknown.length) refuse(`no service ${unknown.map(u => `"${u}"`).join(', ')} at ${commit.slice(0, 10)} of ${branch}; it declares ${declared.map(sv => sv.id).join(', ')} (if the copy declares more: ${push})`, 'trial-no-service')
  const tried = declared.filter(sv => !o.services.length || o.services.includes(sv.id))
  const invalid = validateProject(model).filter(i => i.severity === 'error' && i.field === 'services' && tried.some(sv => i.message.startsWith(`services.${sv.id}:`)))
  if (invalid.length) refuse(`the declaration at ${commit.slice(0, 10)} cannot be used: ${invalid.map(i => i.message).join(' ')}`, 'trial-declaration')
  const nodeOf = (sv: { node?: string }) => sv.node || model.execution?.node || workers.default
  for (const sv of tried) if (!workers.workers[nodeOf(sv)]) refuse(`services.${sv.id}: node "${nodeOf(sv)}" is not an execution node of this area (${Object.keys(workers.workers).sort().join(', ')})`, 'trial-declaration')

  const desired = await readDesired(ctx.area)
  const live = desired.services.filter(s => s.project === project)
  if (o.data === 'copy') {
    const notLive = tried.filter(sv => !live.some(s => s.service === sv.id && s.node === nodeOf(sv)))
    if (notLive.length) refuse(`--data copy copies the live service's data folder, and ${notLive.map(sv => sv.id).join(', ')} ${notLive.length === 1 ? 'is' : 'are'} not live on ${[...new Set(notLive.map(nodeOf))].join(', ')}; ask with --data empty`, 'trial-data')
  }
  const [owner, name] = r.provenance.repository.fullName.split('/')
  const url = host(ctx).cloneUrl(owner, name)
  const id = trialId(project!, o.workspace, o.ref)
  return locked(ctx.area, async () => {
    const all = await readTrials(ctx.area)
    const prev = all.find(t => t.id === id && t.project === project) ?? null
    const others = all.filter(t => t !== prev)
    // Ports: per node, from the range it keeps for trials, not one another trial holds or a live service declares.
    const taken = (node: string) => new Set([...others.flatMap(t => t.services), ...desired.services].filter(s => s.node === node && s.port !== null).map(s => s.port as number))
    const given = new Map<string, number>()
    for (const sv of tried) {
      if (sv.port === null) continue
      const node = nodeOf(sv), [first, last] = workers.workers[node].trialPorts ?? TRIAL_PORTS
      const used = taken(node)
      for (const [k, p] of given) if (nodeOf(tried.find(x => x.id === k)!) === node) used.add(p)
      const before = prev?.services.find(s => s.service === sv.id && s.node === node)?.port
      let port = before && before >= first && before <= last && !used.has(before) ? before : null
      for (let p = first; port === null && p <= last; p++) if (!used.has(p)) port = p
      if (port === null) {
        const holders = others.filter(t => t.services.some(s => s.node === node && s.port !== null)).map(t => `${trialRun(t)} (${t.services.filter(s => s.node === node && s.port !== null).map(s => s.port).join(', ')}; ends ${t.ends})`)
        return refuse(`${node} keeps ports ${first}–${last} for trials and all are held: ${holders.join('; ')}. End one (agdev core run service end --run <workspace>/<workflow>/<run>) or wait for its run to end`, 'trial-range-full')
      }
      given.set(sv.id, port)
    }
    // Ports by name: the tried services' trial ports, the others' live ports (else what this commit declares).
    const ports: Record<string, number> = {}
    for (const sv of declared) if (sv.port !== null) ports[portVar(sv.id)] = sv.port
    for (const s of live) if (s.port !== null) ports[portVar(s.service)] = s.port
    for (const [k, p] of given) ports[portVar(k)] = p
    const asked = new Date().toISOString()
    const mark = { id, run, asked, data: o.data }
    const services: DesiredService[] = tried.map(sv => ({ project: project!, service: sv.id, description: sv.description, node: nodeOf(sv), repository: { owner, name, url }, branch, commit, start: sv.start, cwd: sv.cwd || '.', port: given.get(sv.id) ?? null, health: sv.health, watch: sv.watch, ...(sv.secrets.length ? { secrets: sv.secrets } : {}), ...(Object.keys(ports).length ? { ports } : {}), trial: mark }))
    const trial: Trial = { id, project: project!, workspace: o.workspace, workflow: o.ref.workflow, run: o.ref.run, commit, branch, data: o.data, asked, ends: new Date(Date.now() + TRIAL_HOURS * 3600_000).toISOString(), by: o.by, services }
    await write(ctx.area, [...others, trial])
    return { trial, replaced: prev }
  })
}

export async function endTrial(area: string, project: string | null, workspace: string, ref: RunRef): Promise<Trial | null> {
  return locked(area, async () => {
    const all = await readTrials(area)
    const t = all.find(x => x.workspace === workspace && x.workflow === ref.workflow && x.run === ref.run && (!project || x.project === project)) ?? null
    if (t) await write(area, all.filter(x => x !== t))
    return t
  })
}

// The coordinator's pass: drops every trial whose time is over or whose run has ended (`stateOf`: the run's
// execution state; null: the run is gone; undefined: it could not be read now, the trial stays). Returns notes.
export async function passTrials(area: string, stateOf: (t: Trial) => Promise<string | null | undefined>): Promise<string[]> {
  if (!(await readFile(trialsFile(area), 'utf8').catch(() => ''))) return []
  const ended = new Map<string, string>()
  for (const t of await readTrials(area)) {
    if (Date.now() >= Date.parse(t.ends)) { ended.set(`${t.project}\n${t.id}\n${t.asked}`, `${TRIAL_HOURS} hours after it was asked`); continue }
    const st = await stateOf(t).catch(() => undefined)
    if (st === null) ended.set(`${t.project}\n${t.id}\n${t.asked}`, 'its run is gone')
    else if (st !== undefined && ENDED.has(st)) ended.set(`${t.project}\n${t.id}\n${t.asked}`, `its run is ${st}`)
  }
  if (!ended.size) return []
  return locked(area, async () => {
    const all = await readTrials(area)
    const key = (t: Trial) => `${t.project}\n${t.id}\n${t.asked}`
    await write(area, all.filter(t => !ended.has(key(t))))
    return all.filter(t => ended.has(key(t))).map(t => `trial of ${trialRun(t)} (${t.services.map(s => s.service).join(', ')}): ended, ${ended.get(key(t))}; ${[...new Set(t.services.map(s => s.node))].join(', ')} stops and removes it`)
  })
}
