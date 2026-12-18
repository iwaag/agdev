// Project services, what a node does (fixes/project-services,
// docs/services.md). One pass brings the services this node holds to what
// the coordinator wants: each project's checkout at the commit of its default
// branch, each service running from it. It needs no registry: the same pass
// runs on the coordinator's host and on a remote worker.
//
// <root>/<project>/source            the checkout (the service's, not a workspace)
// <root>/<project>/<service>/state.json, service.log, data/
// <root>/<project>/discarded-<time>.patch   local changes a move had to drop
// <root>/<project>/trial-<id>/              a trial of a run's commit (service_needs p2): trial.json, source,
//                                           <service>/{state.json, service.log, data/}; removed with the trial
//
// A service is the process `/bin/sh -c <start>` becomes, in a session of its
// own, so it outlives this command and the executor. It is known again by its
// pid and the time that process started. Stopping signals its process group.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, writeSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { dirname, join } from 'node:path'
import { portVar, secretKeyOf, secretMissing, type DesiredService, type ServiceReport, type ServiceState, type TrialMark } from '../shared/services.ts'
import { atomicWrite } from './files.ts'
import { git } from './git.ts'
import { withLock } from './lock.ts'

export interface HostOptions {
  root: string
  gitEnv: () => Promise<Record<string, string>>
  // Where this node clones a project from (its own Gitea setting); default: the coordinator's URL.
  urlOf?: (d: DesiredService) => string
  // The cluster's service environment (save_load p2): given to every service this node starts. A change
  // of it restarts them, like a change of the declaration.
  env?: Record<string, string>
  // service_needs p1: per `<project>/<service>`, the values of the secrets it declares that the owner set.
  // Given to that service only, as environment variables, last. Never logged, never reported.
  secrets?: Record<string, Record<string, string>>
  log?: (m: string) => void
  startWaitMs?: number // how long a pass waits for a service it just started to come up (default 4 s)
}

interface Kept { pid: number | null; lstart: string | null; started: string | null; since: string | null; starts: number; sig: string; sec?: string; exit?: string }
const STARTING_MS = 45_000
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const now = () => new Date().toISOString()
// Without a cluster environment the signature is what it was before there could be one, so adopting this release restarts nothing.
// A trial's signature also holds the ports its project's services were given by name: other ports, another start.
const sigOf = (d: DesiredService, env: Record<string, string> = {}) => { const e = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)); return createHash('sha256').update(JSON.stringify([d.start, d.cwd, d.port, d.health, ...(e.length ? [e] : []), ...(d.trial ? [Object.entries(d.ports ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))] : []), ...(d.commandDigests ? [Object.entries(d.commandDigests).sort(([a], [b]) => (a < b ? -1 : 1))] : [])])).digest('hex').slice(0, 16) }
const TRIAL_COPY_MAX_KB = 5 * 1024 * 1024 // --data copy: refused over 5 GiB
const run = (cmd: string, args: string[], timeout: number): Promise<{ ok: boolean; out: string; err: string }> => new Promise(resolve => {
  execFile(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, out, stderr) => resolve({ ok: !err, out: String(out), err: String(stderr).trim().split('\n').at(-1) ?? '' }))
})

// service_needs p2: AGDEV_SERVICE_PORT_<NAME> for every service of the project that declares a port: what the coordinator
// said (all nodes' services), else what this node holds of the project. Not part of the signature: given at the next start.
const portsEnv = (d: DesiredService, mine: DesiredService[]): Record<string, string> =>
  Object.fromEntries(Object.entries(d.ports ?? Object.fromEntries(mine.filter(s => s.port !== null).map(s => [portVar(s.service), s.port as number]))).map(([k, v]) => [k, String(v)]))

// A digest of the declared secret names and their values ('' without secrets): a changed, set or unset value restarts
// the service, as a changed declaration does. The values themselves are kept nowhere on the node but in the process.
const secOf = (names: string[], given: Record<string, string>) => names.length ? createHash('sha256').update(JSON.stringify([...names].sort().map(n => [n, given[n] ?? null]))).digest('hex').slice(0, 16) : ''

const pidAlive = (pid: number | null) => { if (!pid) return false; try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }
// When the process with this pid started, as ps says it: a pid alone may be another process later.
const lstartOf = (pid: number): Promise<string | null> => new Promise(resolve => {
  execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 5000 }, (err, out) => resolve(err ? null : out.trim() || null))
})
async function running(k: Kept | null): Promise<boolean> {
  if (!k?.pid || !pidAlive(k.pid)) return false
  return (await lstartOf(k.pid)) === k.lstart
}
async function stop(k: Kept): Promise<void> {
  const pid = k.pid!
  const signal = (s: NodeJS.Signals) => { try { process.kill(-pid, s) } catch { try { process.kill(pid, s) } catch { /* gone */ } } }
  signal('SIGTERM')
  for (let i = 0; i < 25 && pidAlive(pid); i++) await sleep(200)
  if (pidAlive(pid)) { signal('SIGKILL'); for (let i = 0; i < 10 && pidAlive(pid); i++) await sleep(100) }
}

// fixes/stall p5: what a service started in a session of its own and recorded as a handle in its data folder
// (`*handle.json`: {pid, ticks, …}; particlelives' bridges keep their renderer this way, P4). While the service runs
// it owns them, and a restarted service adopts them on proof (P4). When this host ends the service for good (no longer
// declared, its trial ended, a secret taken away) or it cannot be started again, nobody would: each is stopped here,
// only if its identity still matches (Linux start ticks; without them the process is left alone and said so), and
// the handle is removed. Called only after the service's own process is gone, so it never races an adoption.
const startTicks = async (pid: number): Promise<number | null> => {
  try { const t = await readFile(`/proc/${pid}/stat`, 'utf8'); return Number(t.slice(t.lastIndexOf(')') + 2).split(' ')[19]) } catch { return null }
}
export async function endOrphans(dataDir: string, what: string, log: (m: string) => void): Promise<void> {
  if (!existsSync('/proc/self/stat')) return // no start identity on this host (macOS): handles and processes are left as they are
  for (const name of (await readdir(dataDir).catch(() => [] as string[])).filter(n => n.endsWith('handle.json'))) {
    const file = join(dataDir, name)
    let h: { pid?: unknown; ticks?: unknown }
    try { h = JSON.parse(await readFile(file, 'utf8')) } catch { continue }
    const pid = typeof h.pid === 'number' ? h.pid : null
    if (!pid) continue
    if (typeof h.ticks !== 'number') { log(`${what}: ${name} names pid ${pid} without a start identity; left alone (not provably the service's)`); continue }
    if ((await startTicks(pid)) !== h.ticks) { await rm(file, { force: true }); continue } // already gone (or the pid was reused): nothing of ours
    const sig = (s: NodeJS.Signals) => { try { process.kill(-pid, s) } catch { try { process.kill(pid, s) } catch { /* gone */ } } }
    sig('SIGTERM')
    for (let i = 0; i < 25 && (await startTicks(pid)) === h.ticks; i++) await sleep(200)
    if ((await startTicks(pid)) === h.ticks) { sig('SIGKILL'); for (let i = 0; i < 10 && (await startTicks(pid)) === h.ticks; i++) await sleep(100) }
    if ((await startTicks(pid)) === h.ticks) { log(`${what}: the process of ${name} (pid ${pid}) survived SIGKILL; its handle is kept`); continue }
    await rm(file, { force: true })
    log(`${what}: stopped pid ${pid} from ${name}, left by a service that is not running again here`)
  }
}

const accepts = (port: number): Promise<boolean> => new Promise(resolve => {
  const s = connect({ host: '127.0.0.1', port })
  const done = (v: boolean) => { s.destroy(); resolve(v) }
  s.setTimeout(1500, () => done(false)); s.once('connect', () => done(true)); s.once('error', () => done(false))
})
// null: up. Otherwise why it is not.
async function notUp(d: DesiredService): Promise<string | null> {
  if (d.port === null) return null
  if (!(await accepts(d.port))) return `port ${d.port} accepts no connection`
  if (!d.health) return null
  try {
    const r = await fetch(`http://127.0.0.1:${d.port}${d.health}`, { signal: AbortSignal.timeout(4000) })
    return r.status < 500 ? null : `${d.health} answered ${r.status}`
  } catch (e) { return `${d.health} did not answer: ${(e as Error).message}` }
}

// Who listens on a port, for a report (best effort: lsof may be missing or see nothing of another user).
const holderOf = (port: number): Promise<string> => new Promise(resolve => {
  execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], { timeout: 5000 }, (err, out) => {
    const pid = err ? null : /^p(\d+)$/m.exec(out)?.[1]
    if (!pid) return resolve('')
    execFile('ps', ['-o', 'command=', '-p', pid], { timeout: 5000 }, (e, cmd) => resolve(` (pid ${pid}${e || !cmd.trim() ? '' : `: ${cmd.trim().slice(0, 160)}`})`))
  })
})
// A service about to be started is not running, so whatever answers on its port is something else:
// its own start would fail on the port while the health check is answered by the other process
// (bind_braindump_to_projects p2 ex1). A port a stopped service just left gets a moment to close.
async function portTaken(port: number): Promise<boolean> {
  for (let i = 0; i < 8; i++) { if (!(await accepts(port))) return false; await sleep(250) }
  return true
}

async function tail(file: string, lines = 3, fix: (t: string) => string = t => t): Promise<string> {
  const t = fix(await readFile(file, 'utf8').catch(() => ''))
  return t.trimEnd().split('\n').filter(l => !l.startsWith('--- ')).slice(-lines).join(' | ').slice(0, 400)
}

// Brings the project's checkout to the commit. Returns the commit it was at
// (null: new) and notes for the reports. Throws when the commit cannot be
// reached: the checkout then stays where it was.
async function checkout(dir: string, url: string, d: DesiredService, env: Record<string, string>, borrow?: string): Promise<{ before: string | null; notes: string[] }> {
  const must = async (cwd: string, args: string[], what: string, timeoutMs = 600_000) => {
    const r = await git(cwd, args, { env, timeoutMs })
    if (r.code !== 0) throw new Error(`${what}: ${(r.stderr.trim() || r.stdout.trim()).split('\n').at(-1)}`)
    return r.stdout.trim()
  }
  const notes: string[] = []
  if (!existsSync(join(dir, '.git'))) {
    const partial = `${dir}.partial`
    await rm(partial, { recursive: true, force: true })
    await mkdir(dirname(dir), { recursive: true })
    // A trial's checkout borrows the objects the live one already has, and then stands by itself.
    await must(dirname(dir), ['clone', '-q', '--no-checkout', ...(borrow && existsSync(join(borrow, '.git')) ? ['--reference-if-able', borrow, '--dissociate'] : []), '--', url, partial], `git clone ${d.repository.owner}/${d.repository.name}`)
    await rename(partial, dir)
  }
  const head = await git(dir, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])
  const checkedOut = existsSync(join(dir, '.git', 'index'))
  const before = head.code === 0 && checkedOut ? head.stdout.trim() : null
  if (before === d.commit) return { before, notes }
  await must(dir, ['remote', 'set-url', 'origin', url], 'git remote set-url')
  if ((await git(dir, ['cat-file', '-e', `${d.commit}^{commit}`])).code !== 0) await must(dir, ['fetch', '-q', 'origin', `+refs/heads/${d.branch}:refs/remotes/origin/${d.branch}`], `git fetch ${d.branch}`)
  if ((await git(dir, ['cat-file', '-e', `${d.commit}^{commit}`])).code !== 0) throw new Error(`commit ${d.commit.slice(0, 12)} of ${d.branch} is not in ${url}`)
  const move = await git(dir, ['checkout', '-q', '--detach', d.commit], { env, timeoutMs: 600_000 })
  if (move.code !== 0) {
    // Local changes of tracked files are in the way: kept as a patch, then dropped.
    const diff = await git(dir, ['diff', 'HEAD'], { env, timeoutMs: 120_000 })
    const patch = join(dirname(dir), `discarded-${now().replace(/[:.]/g, '')}.patch`)
    if (diff.code === 0 && diff.stdout.trim()) { await writeFile(patch, diff.stdout); notes.push(`local changes that blocked the move to ${d.commit.slice(0, 7)} were saved to ${patch} and dropped`) }
    await must(dir, ['checkout', '-q', '-f', '--detach', d.commit], `git checkout ${d.commit.slice(0, 12)}`)
  }
  if (existsSync(join(dir, '.gitmodules'))) {
    const sm = await git(dir, ['submodule', 'update', '--init', '--recursive', '-q'], { env, timeoutMs: 900_000 })
    if (sm.code !== 0) notes.push(`submodules were not updated: ${(sm.stderr.trim() || sm.stdout.trim()).split('\n').at(-1)}`)
  }
  return { before, notes }
}

// Whether the paths a service watches changed between two commits (no watch: any commit is a change).
async function watched(dir: string, d: DesiredService, before: string): Promise<boolean> {
  if (!d.watch.length) return true
  const r = await git(dir, ['diff', '--name-only', before, d.commit, '--', ...d.watch], { timeoutMs: 120_000 })
  return r.code !== 0 || r.stdout.trim() !== ''
}

export async function reconcileServices(desired: DesiredService[], o: HostOptions): Promise<ServiceReport[]> {
  await mkdir(o.root, { recursive: true })
  return withLock(join(o.root, 'pass'), () => pass(desired, o), { what: 'project services (this node)', timeoutMs: 20 * 60_000 })
}

async function pass(desired: DesiredService[], o: HostOptions): Promise<ServiceReport[]> {
  const log = o.log ?? (() => {})
  const reports: ServiceReport[] = []
  const readKeptAt = async (folder: string): Promise<Kept | null> => { try { return JSON.parse(await readFile(join(folder, 'state.json'), 'utf8')) as Kept } catch { return null } }
  const report = (d: { project: string; service: string; trial?: { id: string } }, state: ServiceState, k: Kept | null, commit: string | null, detail: string) =>
    reports.push({ project: d.project, service: d.service, state, commit, started: k?.started ?? null, pid: state === 'failed' || state === 'stopped' ? null : k?.pid ?? null, since: k?.since ?? null, restarts: Math.max(0, (k?.starts ?? 0) - 1), detail, at: now(), ...(d.trial ? { trial: d.trial.id } : {}) })
  const live = desired.filter(d => !d.trial), tried = desired.filter(d => d.trial)
  const dirs = async (at: string) => { const out: string[] = []; for (const n of await readdir(at).catch(() => [] as string[])) if ((await stat(join(at, n)).catch(() => null))?.isDirectory()) out.push(n); return out }
  const markOf = async (folder: string): Promise<TrialMark | null> => { try { const m = JSON.parse(await readFile(join(folder, 'trial.json'), 'utf8')) as TrialMark; return typeof m?.id === 'string' ? m : null } catch { return null } }
  // Stops every service of a trial's folder; returns their names.
  const stopTrial = async (folder: string, what: string): Promise<string[]> => {
    const names: string[] = []
    for (const service of await dirs(folder)) {
      const k = await readKeptAt(join(folder, service))
      if (!k) continue
      names.push(service)
      if (await running(k)) { await stop(k); log(`${what}/${service}: stopped pid ${k.pid}`) }
      await endOrphans(join(folder, service, 'data'), `${what}/${service}`, log)
    }
    return names
  }

  // What is no longer wanted here is stopped first (it may hold a port the new one needs).
  for (const project of await dirs(o.root)) {
    for (const entry of await dirs(join(o.root, project))) {
      const folder = join(o.root, project, entry)
      const mark = entry.startsWith('trial-') ? await markOf(folder) : null
      if (mark) {
        // A trial (service_needs p2): no longer wanted, its processes are stopped and its folder, data included, is removed.
        // Wanted under another asking (the run asked again): its services stop and its data starts anew; the checkout stays.
        const wanted = tried.filter(d => d.project === project && `trial-${d.trial!.id}` === entry)
        if (wanted.length && wanted[0].trial!.asked === mark.asked) continue
        const names = await stopTrial(folder, `${project} trial ${mark.id}`)
        if (wanted.length) { for (const n of await dirs(folder)) if (n !== 'source') await rm(join(folder, n), { recursive: true, force: true }); continue }
        await rm(folder, { recursive: true, force: true })
        log(`${project} trial ${mark.id} (${mark.run}): no longer wanted; stopped and removed`)
        for (const service of names) report({ project, service, trial: { id: mark.id } }, 'stopped', null, null, 'the trial is ended; its folder is removed')
        continue
      }
      if (entry === 'source' || live.some(d => d.project === project && d.service === entry)) continue
      const k = await readKeptAt(folder)
      if (!k) continue
      if (await running(k)) { await stop(k); log(`${project}/${entry}: no longer declared for this node; stopped pid ${k.pid}`) }
      await endOrphans(join(folder, 'data'), `${project}/${entry}`, log)
      await rm(join(folder, 'state.json'), { force: true })
      report({ project, service: entry }, 'stopped', null, null, 'no longer declared for this node')
    }
  }

  const env = await o.gitEnv()
  // One group: the live services of a project, or the services of one trial. `base` holds its checkout and its services' folders.
  const group = async (mine: DesiredService[], base: string, trial: TrialMark | null) => {
    const project = mine[0].project, who = trial ? `${project} trial ${trial.id}` : project
    const dir = join(base, 'source')
    const url = o.urlOf?.(mine[0]) ?? mine[0].repository.url
    let moved: { before: string | null; notes: string[] } | null = null
    let problem = ''
    if (trial) { await mkdir(base, { recursive: true }); await atomicWrite(join(base, 'trial.json'), `${JSON.stringify(trial, null, 1)}\n`) }
    try { moved = await checkout(dir, url, mine[0], env, trial ? join(o.root, project, 'source') : undefined) } catch (e) { problem = (e as Error).message }
    const head = (await git(dir, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']).catch(() => null))?.stdout.trim() || null
    if (moved && moved.before !== mine[0].commit) log(`${who}: checkout ${moved.before ? `moved from ${moved.before.slice(0, 7)} ` : 'made '}at ${mine[0].commit.slice(0, 7)}`)
    for (const d of mine) {
      const folder = join(base, d.service), file = join(folder, 'state.json'), name = `${who}/${d.service}`
      const dataDir = join(folder, 'data')
      let k = await readKeptAt(folder)
      let alive = await running(k)
      if (!trial) await mkdir(dataDir, { recursive: true })
      else if (!existsSync(dataDir)) {
        // A trial's data: an empty folder, or the live service's as it is now. Never the live folder itself.
        await mkdir(folder, { recursive: true })
        if (trial.data === 'copy') {
          const from = join(o.root, project, d.service, 'data')
          if (!existsSync(from)) { report(d, 'failed', k, head, `--data copy: this node holds no data folder of the live ${project}/${d.service}; ask with --data empty`); continue }
          const du = await run('du', ['-sk', from], 300_000), kb = Number(/^(\d+)/.exec(du.out)?.[1] ?? NaN)
          if (!du.ok || !Number.isFinite(kb)) { report(d, 'failed', k, head, `--data copy: the size of the live data folder could not be read (${du.err})`); continue }
          if (kb > TRIAL_COPY_MAX_KB) { report(d, 'failed', k, head, `--data copy: the live data folder of ${project}/${d.service} is ${(kb / 1024 / 1024).toFixed(1)} GiB, over the 5 GiB a trial copies; the trial is not started. Ask with --data empty`); continue }
          await rm(`${dataDir}.partial`, { recursive: true, force: true })
          const cp = await run('cp', ['-Rp', from, `${dataDir}.partial`], 30 * 60_000)
          if (!cp.ok) { await rm(`${dataDir}.partial`, { recursive: true, force: true }); report(d, 'failed', k, head, `--data copy: the live data folder could not be copied (${cp.err})`); continue }
          await rename(`${dataDir}.partial`, dataDir)
          log(`${name}: data copied from the live service (${(kb / 1024).toFixed(1)} MiB)`)
        } else await mkdir(dataDir, { recursive: true })
      }
      const sig = sigOf(d, o.env)
      const notes = [...(moved?.notes ?? [])]
      if (problem) {
        // The checkout could not follow: what runs goes on; nothing new is started from an unknown tree.
        if (alive) report(d, 'running', k, head, `the checkout could not move to ${d.commit.slice(0, 7)}: ${problem}`)
        else report(d, 'failed', k, head, `the checkout could not be brought to ${d.commit.slice(0, 7)}: ${problem}`)
        continue
      }
      // A trial's secrets are the ones the owner set for trials (<project>/<service>@trial), never the live ones.
      const names = [...(d.secrets ?? []), ...(d.grants && !d.trial ? ['AGDEV_SERVICE_GRANT_KEY'] : [])], given = o.secrets?.[secretKeyOf(d)] ?? {}
      const sec = secOf(names, given), missing = names.filter(n => typeof given[n] !== 'string')
      if (missing.length) {
        // A declared secret without a value: not started (and stopped, when its value was taken away). Looked at again at every pass.
        if (alive) { await stop(k!); log(`${name}: stopped pid ${k!.pid} (${missing.join(', ')} not set)`) }
        await endOrphans(dataDir, name, log)
        report(d, 'failed', k, head, `${secretMissing(d.project, `${d.service}${trial ? '@trial' : ''}`, missing)}; the service is not started${trial ? ' (a trial never gets the live service\'s secret)' : ''}`)
        continue
      }
      let why = ''
      if (alive) {
        if ((k!.sec ?? '') !== sec) why = 'its secrets changed'
        else if (k!.sig !== sig) why = k!.sig === sigOf(d) ? 'the cluster\'s service environment changed' : 'its declaration or the cluster\'s service environment changed'
        else if (k!.started !== d.commit && (!k!.started || (await git(dir, ['cat-file', '-e', `${k!.started}^{commit}`])).code !== 0 || await watched(dir, d, k!.started))) why = `${d.branch} moved to ${d.commit.slice(0, 7)}`
        if (why) { await stop(k!); alive = false; log(`${name}: restarting (${why}); stopped pid ${k!.pid}`) }
      } else if (k?.pid) {
        why = `it was not running (pid ${k.pid} is gone)`
      }
      if (!alive) {
        const cwd = d.cwd === '.' ? dir : join(dir, d.cwd)
        if (!(await stat(cwd).catch(() => null))?.isDirectory()) { report(d, 'failed', k, head, `cwd ${d.cwd} is not a folder of the checkout at ${d.commit.slice(0, 7)}`); continue }
        if (d.port !== null && await portTaken(d.port)) { report(d, 'failed', k, head, `port ${d.port} is taken by another process${await holderOf(d.port)}; the service was not started`); continue }
        const logFile = join(folder, 'service.log')
        const fd = openSync(logFile, 'a')
        let pid: number | undefined
        try {
          writeSync(fd, `--- ${now()} start at ${d.commit} (${why || 'first start'}): ${d.start}\n`)
          const child = spawn('/bin/sh', ['-c', d.start], {
            cwd, detached: true, stdio: ['ignore', fd, fd],
            env: { ...process.env, ...o.env, AGDEV_SERVICE_PROJECT: d.project, AGDEV_SERVICE_NAME: d.service, AGDEV_SERVICE_COMMIT: d.commit, AGDEV_SERVICE_DATA: dataDir, ...(d.port !== null ? { AGDEV_SERVICE_PORT: String(d.port) } : {}), ...portsEnv(d, mine), ...(trial ? { AGDEV_SERVICE_TRIAL: trial.run } : {}), ...(d.commandDigests ? { AGDEV_SERVICE_COMMANDS: JSON.stringify(d.commandDigests) } : {}), ...Object.fromEntries(names.map(n => [n, given[n]])) },
          })
          child.on('error', () => { /* reported below: no pid */ })
          pid = child.pid
          child.unref()
        } finally { closeSync(fd) }
        if (!pid) { report(d, 'failed', k, head, `the start command could not be launched: ${d.start}`); continue }
        k = { pid, lstart: await lstartOf(pid), started: d.commit, since: now(), starts: (k?.starts ?? 0) + 1, sig, ...(sec ? { sec } : {}) }
        await atomicWrite(file, `${JSON.stringify(k, null, 1)}\n`)
        log(`${name}: started pid ${pid} at ${d.commit.slice(0, 7)}${d.port !== null && trial ? ` on port ${d.port}` : ''}${why ? ` (${why})` : ''}`)
        // A moment for it to come up, or to fail at once, so the first report says which.
        const wait = o.startWaitMs ?? 4000, began = Date.now()
        while (Date.now() - began < wait && pidAlive(pid)) {
          if (d.port === null ? Date.now() - began >= 1000 : (await notUp(d)) === null) break
          await sleep(300)
        }
        // The tail of its own log goes into the report: a secret the service printed there does not.
        const redact = (t: string) => names.reduce((s, n) => (given[n].length >= 4 ? s.split(given[n]).join(`<secret ${n}>`) : s), t)
        if (!pidAlive(pid)) { await endOrphans(dataDir, name, log); report(d, 'failed', k, head, `it ended right after its start (${why || 'first start'}); ${logFile}: ${await tail(logFile, 3, redact) || 'nothing written'}`); continue }
        if (why) notes.unshift(`restarted: ${why}`)
      } else if (k!.started !== d.commit) {
        notes.push(`running from ${k!.started?.slice(0, 7)}: the paths it watches did not change since`)
      }
      let down = await notUp(d)
      const young = k?.since ? Date.now() - Date.parse(k.since) < STARTING_MS : false
      // A tried service that listens on a port written into its code cannot be tried.
      if (trial && down && !young && d.port !== null && down.startsWith('port ')) down = `it does not listen on the port it was given (AGDEV_SERVICE_PORT=${d.port}): a service that writes its port into its code cannot be tried`
      report(d, down === null ? 'running' : young ? 'starting' : 'unhealthy', k, head, [down ?? '', ...notes].filter(Boolean).join('; '))
    }
  }
  for (const project of [...new Set(live.map(d => d.project))].sort()) await group(live.filter(d => d.project === project), join(o.root, project), null)
  // Trials: each in a folder of its own, never the live checkout, never the live data folder. A live service's
  // restart does not touch a trial, and a trial does not touch a live service's state.
  for (const key of [...new Set(tried.map(d => `${d.project}\n${d.trial!.id}`))].sort()) {
    const mine = tried.filter(d => `${d.project}\n${d.trial!.id}` === key)
    await group(mine, join(o.root, mine[0].project, `trial-${mine[0].trial!.id}`), mine[0].trial!)
  }
  return reports
}
