// `agdev core process …` (fixes/stall p5, docs/workers.md *Managed processes*): start, watch and stop processes
// that a worker's supervisor owns, instead of detaching a shell (`nohup`, `setsid`, `( … &)`).
//
// The worker-local half is agautolab/procsup.py, run on the host where this command runs (the attempt's
// worker): it reserves the instance, spawns a supervisor outside the harness's process group, registers the
// workload's identity and only then releases it. The run's half (a durable job's reservation, its node's wait,
// the collection of its result) is recorded on the coordinator: directly on its host, forwarded from a worker.
import { spawn } from 'node:child_process'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setJson, UsageError, Refused, opt, areaDir, out, openExec } from './common.ts'
import type { CommandDef, Parsed } from './common.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const WAIT_MAX = 100

interface Summary { id: string; receipt?: string; scope: string; name?: string | null; state: string; revision?: number; deadline?: string; started?: string | null; ended?: string | null
  outcome?: { work?: string; exit?: number | null; detail?: string } | null; cleanup?: { state?: string; detail?: string } | null; delivery?: { state?: string } | null; containment?: { kind?: string } | null
  owner?: Record<string, string | null>; progress?: string; outputs?: { count: number; missing: string[] }; existing?: boolean; waited?: string; ok?: false; code?: string; error?: string }

// The python that runs agautolab.procsup: the executor's (AGDEV_PROCSUP, set for every attempt), else this release's.
function procsupArgv(): string[] {
  if (process.env.AGDEV_PROCSUP) { try { const a = JSON.parse(process.env.AGDEV_PROCSUP) as string[]; if (Array.isArray(a) && a.length) return a } catch { /* the fallback below */ } }
  for (const py of [join(HERE, '..', 'system', 'agautolab', '.venv', 'bin', 'python'), join(HERE, '..', '..', 'agautolab', '.venv', 'bin', 'python')]) if (existsSync(py)) return [py, '-m', 'agautolab.procsup']
  throw new Refused('agautolab.procsup is not reachable from this command (no AGDEV_PROCSUP and no agautolab next to this release)')
}
// This host's process root: the executor's (AGDEV_PROCS_ROOT), else the worker root's or the area's .local/procs.
function rootOf(p: Parsed): string {
  if (process.env.AGDEV_PROCS_ROOT) return process.env.AGDEV_PROCS_ROOT
  if (process.env.WFE_WORKER_AREA) return join(resolve(process.env.WFE_WORKER_AREA), '.local', 'procs')
  return join(areaDir(p), '.local', 'procs')
}
async function procsup(p: Parsed, args: string[]): Promise<Summary & Record<string, unknown>> {
  const [cmd, ...pre] = procsupArgv()
  const r = await run(cmd, [...pre, '--root', rootOf(p), ...args])
  let j: Summary & Record<string, unknown>
  try { j = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '') } catch { throw new Refused(`agautolab.procsup ${args[0]} failed (${r.code}): ${(r.stderr || r.stdout).trim().slice(-600)}`) }
  if (j.ok === false) throw new Refused(`${j.code}: ${j.error}`, { code: j.code })
  return j
}
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res, rej) => {
    const ch = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    ch.stdout.on('data', d => { stdout += d })
    ch.stderr.on('data', d => { stderr += d })
    ch.on('error', rej)
    ch.on('close', code => res({ code: code ?? 1, stdout, stderr }))
  })
}
// A command of the run's record, on the coordinator: forwarded from a remote worker, run here on its host.
async function coord(argv: string[]): Promise<unknown> {
  let r: { code: number; stdout: string; stderr: string }
  if (process.env.WFE_WORKER_AREA && !process.env.WFE_REGISTRY) r = await (await import('./remote.ts')).coordinatorCommand([...argv, '--json'], '')
  else {
    const entry = process.argv[1]
    r = await run(process.execPath, [...process.execArgv, entry, ...(basename(entry) === 'agdev.ts' ? ['core'] : []), ...argv, '--json'])
  }
  let j: { ok?: boolean; error?: string } | null = null
  try { j = JSON.parse(r.stdout) } catch { j = null }
  if (r.code !== 0) throw new Refused(`agdev core ${argv.slice(0, 2).join(' ')}: ${j?.error ?? (r.stderr || r.stdout).trim().slice(-600)}`)
  return j
}
// fixes/ch0010 p2: the live attempt whose process tree this command runs in on this host (procsup whoami: a launch
// gate or a managed supervisor in its ancestry), or null. Never inferred from WFE_ATTEMPT.
export async function callerInside(area: string): Promise<string | null> {
  const root = process.env.AGDEV_PROCS_ROOT ?? (process.env.WFE_WORKER_AREA ? join(resolve(process.env.WFE_WORKER_AREA), '.local', 'procs') : join(area, '.local', 'procs'))
  const [cmd, ...pre] = procsupArgv()
  const r = await run(cmd, [...pre, '--root', root, 'whoami'])
  let j: { inside?: string | null; ok?: boolean; error?: string }
  try { j = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '') } catch { throw new Refused(`the caller could not be checked (procsup whoami ${r.code}); nothing was done`, { code: 'unavailable' }) }
  if (j.ok === false) throw new Refused(`the caller could not be checked: ${j.error}; nothing was done`, { code: 'unavailable' })
  return j.inside ?? null
}

// The run and worker of this attempt: the local exec store, or a remote worker's bookkeeping.
async function attemptOwner(p: Parsed, attempt: string): Promise<{ workspace: string; workflow: string; run: string; worker: string }> {
  if (process.env.WFE_WORKER_AREA && !process.env.WFE_REGISTRY) {
    const area = resolve(process.env.WFE_WORKER_AREA)
    const worker = String((JSON.parse(readFileSync(join(area, 'worker.json'), 'utf8')) as { worker: string }).worker)
    const held = (JSON.parse(await readFile(join(area, '.local', 'worker', 'state.json'), 'utf8').catch(() => '{}')) as { attempts?: Record<string, { workspace: string; workflow: string; run: string }> }).attempts?.[attempt]
    if (!held) throw new Refused(`attempt ${attempt} is not held on worker ${worker}`, { code: 'attempt-stale' })
    return { workspace: held.workspace, workflow: held.workflow, run: held.run, worker }
  }
  const x = await openExec(p)
  const a = x.attemptRow(attempt)
  if (!a) throw new Refused(`attempt ${attempt} is not known here`, { code: 'attempt-stale' })
  if (a.state === 'ended') throw new Refused(`attempt ${attempt} has ended; a managed process belongs to a live attempt`, { code: 'attempt-stale' })
  return { workspace: a.workspace, workflow: a.workflow, run: a.run, worker: a.worker ?? x.localWorker }
}
const seconds = (v: string | undefined, fallback: number | null): number | null => {
  if (v === undefined) return fallback
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/.exec(v.trim())
  if (!m) throw new UsageError(`--deadline is seconds or a duration (90s, 20m, 2h, 1d), not "${v}"`)
  return Number(m[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? 's') as 's'])
}
const canonical = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v)

function line(s: Summary): string {
  const o = s.outcome?.work ? ` — ${s.outcome.work}${s.outcome.detail ? ` (${s.outcome.detail})` : ''}; cleanup ${s.cleanup?.state ?? '?'}` : ''
  return `${s.id} [${s.scope}${s.name ? ` ${s.name}` : ''}] ${s.state}${o}${s.progress ? `; progress: ${s.progress}` : ''}${s.state !== 'ended' && s.deadline ? `; deadline ${s.deadline}` : ''}`
}

// ---- fixes/stall p6: inspection and the guarded cleanup repair (docs/workers.md *Managed processes*) ------------

const onWorker = () => !!process.env.WFE_WORKER_AREA && !process.env.WFE_REGISTRY

function inspectLines(v: { worker: import('../server/managed.ts').ProjectedWorker; instance: import('../server/managed.ts').ProjectedInstance | null; proposal: import('../server/managed.ts').Proposal | null }[]): string[] {
  const out: string[] = []
  for (const { worker: w, instance: x, proposal } of v) {
    if (!x) { out.push(`${w.worker}: evidence ${w.evidence}${w.why ? ` (${w.why})` : ''}; inspection ${w.inspection?.at ?? 'none'} (generation ${w.inspection?.generation ?? '?'}, ${w.inspection?.ageSeconds ?? '?'} s old); ${w.instances.length} instance(s) reported`); continue }
    out.push(`${w.worker}/${x.handle} launch ${x.launch ?? '?'} revision ${x.revision ?? '?'} [${x.scope}${x.name ? ` ${x.name}` : ''}] ${x.state}`,
      `  owner ${x.owner.workspace ?? '?'} ${x.owner.workflow ?? '?'}/${x.owner.run ?? '?'} node ${x.owner.node ?? '-'} attempt ${x.owner.attempt ?? '-'}; run ${x.runUid ?? 'not observed here'}`,
      `  lifetime: created ${x.lifetime.created ?? '?'}, started ${x.lifetime.started ?? '-'}, ended ${x.lifetime.ended ?? '-'}, deadline ${x.lifetime.deadline ?? '-'}; containment ${x.containment ?? '?'}`,
      `  stop due: ${x.stop ? `${x.stop.kind} (${x.stop.reason}) since ${x.stop.at}` : 'none'}; ownership now: ${x.ownership ? Object.entries(x.ownership).map(([k, val]) => `${k} ${val ?? 'unknown'}`).join(', ') : 'not inspected'}`,
      `  work ${x.work.state ?? '-'}; cleanup ${x.cleanup?.state ?? '-'}${x.cleanup?.detail ? ` (${x.cleanup.detail})` : ''}; now ${x.cleanupNow?.state ?? '-'}; delivery ${x.delivery ?? '-'}`,
      ...(x.repair ? [`  repair ${x.repair.receipt}: ${x.repair.state}${x.repair.action ? ` ${x.repair.action} → ${x.repair.result}` : ''} (revisions ${x.repair.before} → ${x.repair.after ?? '?'}, ${x.repair.at ?? x.repair.claimed})${x.repair.acked ? '' : ' not yet acknowledged'}`] : []),
      ...(x.request ? [`  request ${x.request.receipt}: ${x.request.state}${x.request.code ? ` (${x.request.code})` : ''}, requested ${x.request.requested}, valid until ${x.request.validUntil}`] : []),
      `  evidence ${w.evidence}${w.why ? ` (${w.why})` : ''}; inspection ${w.inspection?.at ?? '?'} generation ${w.inspection?.generation ?? '?'} (${w.inspection?.ageSeconds ?? '?'} s old)`)
    if (proposal) out.push(`  repair allowed: ${proposal.blockers.length ? 'none now' : proposal.operation} — ${proposal.why}`, ...proposal.blockers.map(b => `    blocked: ${b}`),
      ...(proposal.operation !== 'none' && !proposal.blockers.length ? [`  request it once: agdev core process repair ${w.worker} ${x.handle} --launch ${x.launch} --expect-revision ${x.revision} --incident <your incident> --reason "<what you checked>"`] : []))
  }
  return out
}

async function inspectView(p: Parsed, worker?: string, handle?: string) {
  const { projectWorker, proposeRepair } = await import('../server/managed.ts')
  const x = await openExec(p)
  const repairs = x.cleanupRepairs()
  const ws = x.workersState().filter(w => !worker || w.id === worker)
  if (worker && !ws.length) throw new Refused(`no worker ${worker} in this area`, { code: 'worker-unknown' })
  const now = Date.now()
  const rows = []
  for (const w of ws) {
    const pw = projectWorker(w as never, { repairs, now })
    if (!handle) { rows.push({ worker: pw, instance: null, proposal: null }); for (const i of pw.instances.filter(i => i.state !== 'ended' || i.cleanupNow?.state !== 'verified' || i.repair)) rows.push({ worker: pw, instance: i, proposal: proposeRepair(pw, i, now) }); continue }
    const i = pw.instances.find(i => i.handle === handle)
    if (!i) throw new Refused(`${handle} is not in ${pw.worker}'s last report (evidence ${pw.evidence}); absence is not proof that it is gone`, { code: 'unknown' })
    rows.push({ worker: pw, instance: i, proposal: proposeRepair(pw, i, now) })
  }
  return rows
}

// The recovery role's actor (as for agdev core delegate repair, fixes/stall p2): the open attempt of a run of the
// installed recovery workflow whose submission names this target run and this incident. A name grants nothing.
async function recoveryActor(p: Parsed, incident: string, subject: string): Promise<{ by: string; attempt: string; run: string }> {
  const attemptId = opt(p, 'attempt') ?? process.env.WFE_ATTEMPT
  if (!attemptId) throw new Refused('a repair is requested by the recovery run\'s open attempt (WFE_ATTEMPT, or --attempt); a name alone grants nothing', { code: 'repair-actor' })
  const x = await openExec(p)
  const a = x.attemptRow(attemptId)
  if (!a || a.state === 'ended') throw new Refused(`attempt ${attemptId} is not an open attempt on this host`, { code: 'repair-actor' })
  const { loadRoles } = await import('../server/summon.ts')
  const role = (await loadRoles(areaDir(p)))?.roles.recovery
  if (!role?.workflow) throw new Refused('the recovery role is not filled here (roles.json); nobody repairs a managed process', { code: 'repair-actor' })
  if (a.workspace !== (role.workspace ?? role.project) || a.workflow !== role.workflow) throw new Refused(`attempt ${a.id} belongs to ${a.workspace} ${a.workflow}/${a.run}, not to the recovery role's workflow ${role.project}/${role.workflow}`, { code: 'repair-actor' })
  const { readRun } = await import('../server/runs.ts')
  const { runSpace } = await import('../server/runspace.ts')
  const ref = { workflow: a.workflow, run: a.run }
  const own = (await readRun(await runSpace(await x.workspace(a.workspace), ref), ref)).record
  if (!own) throw new Refused(`the recovery run ${a.workflow}/${a.run} cannot be read`, { code: 'repair-actor' })
  if (own.cancelled) throw new Refused(`the recovery run ${a.workflow}/${a.run} was cancelled`, { code: 'repair-actor' })
  const src = own.input.source as { kind?: string; subject?: string; about?: string } | undefined
  if (src?.kind !== 'submission' || src.subject !== subject || !String(src.about ?? '').includes(incident)) throw new Refused(`the recovery run ${a.workflow}/${a.run} was assigned ${src?.kind === 'submission' ? `${src.subject ?? 'no target'} (${src.about ?? 'no incident'})` : 'nothing by Observer'}, not incident ${incident} on ${subject}`, { code: 'repair-actor' })
  return { by: own.executor.name, attempt: a.id, run: `${a.workspace}:${a.workflow}/${a.run}` }
}

async function cmdProcess(p: Parsed): Promise<number> {
  const [sub, ...rest] = p.positional
  const jsonOut = p.flags.has('json')
  setJson(jsonOut)
  switch (sub) {
    case 'start': {
      const argv = rest
      if (!argv.length) throw new UsageError('start [--durable --node <n> --deadline <d>] [--name <n>] -- <command> [args…]')
      const attempt = process.env.WFE_ATTEMPT
      if (!attempt) throw new Refused('a managed process is started by an executing attempt (WFE_ATTEMPT); none is set here', { code: 'no-attempt' })
      const durable = p.flags.has('durable')
      const owner = await attemptOwner(p, attempt)
      const name = opt(p, 'name') ?? basename(argv[0])
      const deadline = seconds(opt(p, 'deadline'), durable ? null : 30 * 60)
      if (deadline === null) throw new UsageError('a durable job needs --deadline (e.g. 6h): when it is stopped whatever happens')
      const node = opt(p, 'node')
      if (durable && !node) throw new UsageError('a durable job needs --node <id>: the running node that waits on it')
      const cwd = opt(p, 'cwd') ? resolve(opt(p, 'cwd')!) : durable ? null : process.cwd()
      const inputs = (p.opts.get('input') ?? []).map(x => resolve(x))
      for (const i of inputs) if (!existsSync(i)) throw new UsageError(`--input ${i}: no such file or folder`)
      const expect = p.opts.get('expect') ?? []
      const resources = opt(p, 'resources-json') ? JSON.parse(opt(p, 'resources-json')!) as Record<string, unknown> : {
        ...(p.flags.has('gpu') ? { gpu: true } : {}), ...(p.flags.has('display') ? { display: true } : {}) }
      const params = { argv, cwd, scope: durable ? 'durable' : 'attempt', deadlineSeconds: deadline, inputs, expect, resources, node: node ?? null }
      const receipt = opt(p, 'receipt') ?? (durable ? `${owner.workspace}/${owner.workflow}/${owner.run}/${node}/${name}` : `${attempt}/${randomBytes(6).toString('hex')}`)
      const id = `mp-${createHash('sha256').update(receipt).digest('hex').slice(0, 16)}`
      const common = ['--id', id, '--receipt', receipt, '--deadline', String(deadline), '--name', name, '--owner-json', JSON.stringify({ ...owner, node: node ?? null, attempt }),
        '--resources-json', JSON.stringify(resources), ...(process.env.AGDEV_PROCSUP_RELEASE ? ['--release', process.env.AGDEV_PROCSUP_RELEASE] : []),
        ...(cwd ? ['--cwd', cwd] : []), ...inputs.flatMap(i => ['--input', i]), ...expect.flatMap(e => ['--expect', e])]
      if (durable) {
        // Refused here before anything is recorded: a host whose supervisor self-test has not passed, a draining worker.
        const caps = await procsup(p, ['capabilities', ...(process.env.AGDEV_PROCSUP_RELEASE ? ['--release', process.env.AGDEV_PROCSUP_RELEASE] : [])]) as { durable?: boolean }
        if (!caps.durable) throw new Refused(`durable jobs are not enabled on ${owner.worker}: its supervisor self-test has not passed on this boot and release (agdev core process capabilities). Split the work into foreground steps, or delegate it`, { code: 'unsupported' })
        const digest = `sha256:${createHash('sha256').update(canonical(params)).digest('hex')}`
        await coord(['run', 'process-register', `${owner.workflow}/${owner.run}`, node!, '--process', id, '--worker', owner.worker, '--digest', digest, '--name', name,
          '--deadline', new Date(Date.now() + deadline * 1000).toISOString(), '--resources-json', JSON.stringify(resources), '--receipt', receipt])
      }
      let got: Summary
      try {
        // fixes/ch0010 p2: procsup checks the caller against the executor's launch binding of this attempt (its gate's
        // identity in the caller's process tree) and takes owner, run creation UID and leader from there.
        got = await procsup(p, ['start', '--scope', durable ? 'durable' : 'attempt', ...common, '--attempt', attempt, '--', ...argv])
      } catch (e) {
        // A durable reservation without a job: recorded here as ended start-failed, so its result reaches the run.
        if (durable) await procsup(p, ['fail-start', '--id', id, '--receipt', receipt, '--owner-json', JSON.stringify({ ...owner, node, attempt }), '--name', name, '--detail', (e as Error).message]).catch(() => null)
        throw e
      }
      const launch = (got as { launch?: string }).launch
      const hint = got.state === 'ended' ? `It already ended: ${got.outcome?.work}.` : durable
        ? `Node ${node} waits on it. End your turn when you have nothing else to do: its result continues the run, and a later attempt collects it (agdev core process take-up ${id}).`
        : `It ends when this attempt ends, at its deadline, or by: agdev core process stop ${id}${launch ? ` --launch ${launch}` : ''}.`
      out([`${got.existing ? 'Already started (same receipt):' : 'Started:'} ${line(got)}`, `Wait (at most ${WAIT_MAX} s per call; repeat with the same handle): agdev core process wait ${id} --timeout 90`, `Output: agdev core process logs ${id} --tail 4000`, hint].join('\n'), got)
      return got.state === 'ended' && got.outcome?.work !== 'succeeded' ? 1 : 0
    }
    case 'status': {
      if (!rest[0]) {
        const all = await procsup(p, ['list']) as unknown as { instances: Summary[] }
        out(all.instances.length ? all.instances.map(line).join('\n') : 'No managed process on this host.', all)
        return 0
      }
      const s = await procsup(p, ['status', rest[0]])
      out(line(s), s); return 0
    }
    case 'wait': {
      if (!rest[0]) throw new UsageError('wait <id> [--timeout <seconds, at most 100>]')
      const t = Math.min(Number(opt(p, 'timeout') ?? 90), WAIT_MAX)
      const s = await procsup(p, ['wait', rest[0], '--timeout', String(t)])
      out(`${line(s)}${s.waited === 'timeout' ? `\nStill ${s.state} after ${t} s; wait again with the same handle: agdev core process wait ${s.id}` : ''}`, s)
      return 0
    }
    case 'logs': {
      if (!rest[0]) throw new UsageError('logs <id> [--offset <n>] [--tail <bytes>] [--limit <bytes>]')
      const off = opt(p, 'tail') ? -Number(opt(p, 'tail')) : Number(opt(p, 'offset') ?? 0)
      const r = await procsup(p, ['logs', rest[0], `--offset=${off}`, '--limit', opt(p, 'limit') ?? '65536']) as unknown as { text: string; next: number; size: number }
      if (jsonOut) out('', r)
      else { process.stdout.write(r.text); if (r.next < r.size) console.error(`[more: agdev core process logs ${rest[0]} --offset ${r.next}]`); else console.error(`[next offset ${r.next}]`) }
      return 0
    }
    case 'stop': {
      // fixes/ch0010 p2 (docs/workers.md *Who may stop what*): the caller is proven, the target is the launch.
      if (!rest[0]) throw new UsageError('stop <id> [--launch <ln-…>] [--reason <text>] [--expect-revision <n>] [--owner]')
      const id = rest[0], launch = opt(p, 'launch'), reason = opt(p, 'reason') ?? 'requested'
      const local = existsSync(join(rootOf(p), id, 'record.json'))
      const pass = [...(launch ? ['--launch', launch] : []), ...(opt(p, 'expect-revision') ? ['--expect-revision', opt(p, 'expect-revision')!] : [])]
      const report = (s: Summary & Record<string, unknown>) => {
        const r = String(s.result ?? (s.state === 'ended' ? 'stopped' : 'pending'))
        out(`${r === 'already-ended' ? 'Already ended (nothing was signalled): ' : r === 'pending' ? 'Requested; not ended yet (wait with agdev core process wait): ' : ''}${line(s)}`, { ...s, result: r })
        return s.state === 'ended' || r === 'pending' || r === 'already-requested' ? 0 : 1
      }
      if (p.flags.has('owner')) {
        // The owner's route: a person's terminal (or the host's maintenance), never an attempt. Absence of WFE_ATTEMPT
        // grants nothing; procsup also refuses a caller inside any live attempt's process tree on this host.
        if (process.env.WFE_ATTEMPT || process.env.AGDEV_FORWARDED_BY) throw new Refused('--owner is the person\'s or the host\'s route; inside an attempt stop your own handle without it', { code: 'owner-route' })
        if (!process.stdin.isTTY) throw new Refused('--owner needs a terminal: it is a person\'s act (give --reason)', { code: 'owner-route' })
        if (!opt(p, 'reason')) throw new UsageError('--owner needs --reason <what you checked>')
        if (!local) throw new Refused(`${id} is not on this host; the owner stops it on its worker, or through its run (agdev core run process-stop)`, { code: 'unknown' })
        return report(await procsup(p, ['stop', id, '--owner', '--reason', reason, ...pass]))
      }
      const attempt = process.env.WFE_ATTEMPT
      if (!attempt) throw new Refused('a managed process is stopped by its own attempt (WFE_ATTEMPT), its lifecycle, or the owner from a terminal (--owner --reason); nothing was done', { code: 'no-attempt' })
      const st = local ? await procsup(p, ['status', id]) : null
      if (st && st.scope !== 'durable') return report(await procsup(p, ['stop', id, '--attempt', attempt, '--reason', reason, ...pass]))
      // A durable job: recorded in its run first (fenced to that run's current attempt), then carried out by its
      // registered worker; when that is this host, at once through the same checked operation.
      const own = await attemptOwner(p, attempt)
      const runArg = opt(p, 'run') ?? `${st?.owner?.workflow ?? own.workflow}/${st?.owner?.run ?? own.run}`
      if (st && st.state === 'ended') return report({ ...st, result: 'already-ended' })
      let rec: { seq?: number } | null
      try {
        rec = await coord(['run', 'process-stop', runArg, id, '--reason', reason, ...(launch ? ['--launch', launch] : [])]) as typeof rec
      } catch (e) {
        throw new Refused(`the stop of ${id} could not be recorded in ${runArg}: ${(e as Error).message}. Nothing was stopped`, { code: (e as { code?: string }).code ?? 'unavailable' })
      }
      if (!st) { out(`Recorded: stop of ${id} in ${runArg}; its worker carries it out at its next sync (pending until it reports).`, { ok: true, result: 'pending', seq: rec?.seq ?? null }); return 0 }
      // Recorded in the run: carried out here at once, still checked against this caller's binding (same run UID).
      return report(await procsup(p, ['stop', id, '--attempt', attempt, '--reason', reason, '--run-uid', String(st.owner?.uid ?? ''), '--receipt', `process-stop:${id}:${rec?.seq ?? '?'}`, ...pass]))
    }
    case 'take-up': {
      if (!rest[0]) throw new UsageError('take-up <id> [--note <text>]')
      const attempt = process.env.WFE_ATTEMPT
      if (!attempt) throw new Refused('a result is taken up by an executing attempt (WFE_ATTEMPT)', { code: 'no-attempt' })
      const owner = await attemptOwner(p, attempt)
      const r = await coord(['run', 'process-take-up', `${owner.workflow}/${owner.run}`, rest[0], ...(opt(p, 'note') ? ['--note', opt(p, 'note')!] : []), '--receipt', `process-take-up:${rest[0]}`])
      const s = existsSync(join(rootOf(p), rest[0], 'record.json')) ? await procsup(p, ['status', rest[0]]) : null
      out([`Took up ${rest[0]}${s ? `: ${line(s)}` : ''}.`, s?.outputs ? `Outputs: ${s.outputs.count} file(s)${s.outputs.missing.length ? `, missing: ${s.outputs.missing.join(', ')}` : ''}; copy them into your checkout: agdev core process collect ${rest[0]} --into <dir>` : '', 'Its node runs again: complete or fail it from what the result shows.'].filter(Boolean).join('\n'), { taken: r, process: s })
      return 0
    }
    case 'collect': {
      if (!rest[0] || !opt(p, 'into')) throw new UsageError('collect <id> --into <dir>')
      const dir = join(rootOf(p), rest[0])
      const rec = JSON.parse(await readFile(join(dir, 'record.json'), 'utf8').catch(() => { throw new Refused(`${rest[0]} is not on this host: a durable job's outputs stay on the worker that ran it`, { code: 'unknown' }) })) as { state: string; outputs?: { files: { path: string; sha256: string; bytes: number }[]; missing: string[] } }
      if (rec.state !== 'ended') throw new Refused(`${rest[0]} is ${rec.state}; its outputs are collected after it ended`, { code: 'process-running' })
      if (!rec.outputs) throw new Refused(`${rest[0]} has no outputs folder: only a durable job writes to $AGDEV_PROCESS_OUT (an attempt process writes where you told it to)`, { code: 'no-outputs' })
      const into = resolve(opt(p, 'into')!)
      const copied: string[] = []
      for (const f of rec.outputs.files) {
        const src = join(dir, 'work', 'out', f.path)
        const h = createHash('sha256').update(await readFile(src)).digest('hex')
        if (h !== f.sha256) throw new Refused(`${f.path} changed since the job ended (sha256 ${h.slice(0, 12)} ≠ ${f.sha256.slice(0, 12)}); nothing more was copied`, { code: 'output-changed' })
        const dst = join(into, f.path)
        if (isAbsolute(f.path) || !dst.startsWith(into)) throw new Refused(`${f.path} leaves ${into}`)
        await mkdir(dirname(dst), { recursive: true })
        await copyFile(src, dst)
        copied.push(f.path)
      }
      out(`Copied ${copied.length} verified output file(s) into ${into}${rec.outputs.missing.length ? `; declared but missing: ${rec.outputs.missing.join(', ')}` : ''}.`, { into, copied, missing: rec.outputs.missing })
      return 0
    }
    case 'inspect': {
      // Read-only, on the coordinator (forwarded from a worker): the same projection as the observation.
      if (onWorker()) { const r = await coord(['process', 'inspect', ...rest]) as { rows: Parameters<typeof inspectLines>[0] }; out(inspectLines(r.rows).join('\n'), r); return 0 }
      const rows = await inspectView(p, rest[0], rest[1])
      out(inspectLines(rows).join('\n') || 'No worker reports managed processes.', { ok: true, rows }); return 0
    }
    case 'repair': {
      // The recovery role's one guarded cleanup of one instance (fixes/stall p6). Never a PID, a signal, a shell or
      // a host: the worker, the handle, its launch and the revision you inspected. Recorded on the coordinator by
      // receipt; carried out by that worker only, at its next heartbeat; verified by Observer from a later inspection.
      const [worker, handle] = rest
      if (!worker || !handle) throw new UsageError('repair <worker> <mp-id> --launch <ln-…> --expect-revision <n> --incident <id> --reason <text>')
      const need = (k: string) => { const v = opt(p, k); if (!v) throw new UsageError(`--${k} is required (agdev core process inspect ${worker} ${handle} prints it)`); return v }
      const launch = need('launch'), incident = need('incident'), reason = need('reason')
      const rev = Number(need('expect-revision'))
      if (!Number.isInteger(rev)) throw new UsageError('--expect-revision is the revision inspect printed')
      if (onWorker()) {
        const r = await coord(['process', 'repair', worker, handle, '--launch', launch, '--expect-revision', String(rev), '--incident', incident, '--reason', reason]) as { lines?: string[] }
        out((r.lines ?? []).join('\n'), r); return 0
      }
      const [view] = await inspectView(p, worker, handle)
      const x = view.instance!
      if (!x.owner.workspace || !x.owner.workflow || !x.owner.run) throw new Refused(`${handle} names no owner run; nothing authorizes a repair of it`, { code: 'repair-actor' })
      const actor = await recoveryActor(p, incident, `${x.owner.workspace}:${x.owner.workflow}/${x.owner.run}`)
      if (x.launch !== launch) throw new Refused(`${worker}/${handle} is launch ${x.launch} now, not ${launch}: the handle names another instance; inspect again`, { code: 'launch' })
      if (x.revision !== rev && x.request?.receipt === undefined) throw new Refused(`${worker}/${handle} is at revision ${x.revision}, not ${rev}: inspect again`, { code: 'revision' })
      const pr = view.proposal!
      if (pr.operation === 'none') throw new Refused(`no repair fits: ${pr.why}`, { code: 'no-repair' })
      const blockers = pr.blockers.filter(b => !(x.request && b.startsWith('a repair is already requested')))
      if (blockers.length) throw new Refused(`not now: ${blockers.join('; ')}`, { code: 'blocked', blockers })
      const xs = await openExec(p)
      const { row, duplicate } = xs.requestCleanup({ incident, worker, handle, launch, expectRevision: rev, reason, actor })
      // Wait a little for the worker's claim and outcome (its next heartbeat); the receipt is the answer either way.
      let cur = row
      for (let i = 0; i < 40 && cur.state === 'requested'; i++) { await new Promise(r => setTimeout(r, 1500)); cur = xs.cleanupRepairs(worker).find(r => r.receipt === row.receipt) ?? cur }
      const lines = [`${duplicate ? 'Already requested' : 'Requested'}: ${cur.receipt} (${pr.operation} on ${worker}/${handle} at revision ${rev}).`,
        cur.state === 'done' ? `The worker reports: ${cur.detail}.` : cur.state === 'refused' ? `The worker or the dispatch refused it: ${cur.code} — ${cur.detail}. Inspect again before anything else.` : `Not carried out yet (${cur.state}); the worker takes it at its next heartbeat, until ${cur.valid_until}.`,
        'Stop here: report the receipt. Observer credits it only from a later inspection of the same launch.']
      out(lines.join('\n'), { ok: cur.state !== 'refused', receipt: cur.receipt, state: cur.state, code: cur.code, detail: cur.detail, outcome: cur.outcome ? JSON.parse(cur.outcome) : null, duplicate, lines })
      return cur.state === 'refused' ? 1 : 0
    }
    case 'capabilities': {
      const c = await procsup(p, ['capabilities', ...(p.flags.has('self-test') ? ['--self-test'] : []), ...(process.env.AGDEV_PROCSUP_RELEASE ? ['--release', process.env.AGDEV_PROCSUP_RELEASE] : [])])
      out(JSON.stringify(c, null, 2), c); return 0
    }
    default: throw new UsageError('process start|status|wait|logs|stop|take-up|collect|capabilities|inspect|repair')
  }
}

export const COMMANDS: CommandDef[] = [
  { name: 'process', run: async p => { try { return await cmdProcess(p) } catch (e) { if (e instanceof UsageError || e instanceof Refused) throw e; throw new Refused((e as Error).message) } }, help: `agdev core process <subcommand> …   (fixes/stall p5; docs/workers.md "Managed processes")

Processes a worker's supervisor owns. Use these instead of nohup, setsid, "( … &)" or a background shell job:
a detached process has no owner, and nothing ends or reports it.

start [--name <n>] [--deadline <30m>] [--cwd <dir>] -- <command> [args…]
      An attempt process (the default): it runs while this attempt does and is stopped when the attempt
      ends, at its deadline (default 30m, at most 6h), or by stop. Returns a handle (mp-…) at once.
start --durable --node <node> --deadline <6h> [--name <n>] [--input <path>]… [--expect <out path>]…
      [--gpu] [--display] [--resources-json <obj>] [--receipt <r>] -- <command> [args…]
      A job that outlives this attempt (at most 7 days). The node waits on it; its result continues the run
      once, and a later attempt collects it. The job runs in its own folder: --input files are copied there
      first (pinned), and it writes its outputs to $AGDEV_PROCESS_OUT; --expect names outputs that must
      exist for success. The same --name (or --receipt) in the same node is the same job: a retry never
      starts a second one; a deliberate rerun takes another name. Refused where the worker's supervisor
      self-test has not passed (capabilities).
status [<id>]                 one instance, or every instance on this host
wait <id> [--timeout <s>]     until it ends or the timeout (at most 100 s; below a shell's 120 s limit).
                              On timeout it prints the same handle: wait again
logs <id> [--tail <bytes> | --offset <n>] [--limit <bytes>]
                              its output (stdout and stderr), by offset
stop <id> [--launch <ln-…>] [--reason <text>] [--expect-revision <n>]
                              stop it: SIGTERM, a grace, SIGKILL, then a check that it is gone. Idempotent.
                              Only your own: an attempt process of this attempt, or a durable job of this
                              run (recorded in the run first, then carried out by its worker). --launch pins
                              the launch start printed (another launch under the same handle is refused).
                              Refused without a signal: another run's or attempt's (foreign), a caller outside
                              this attempt's process tree (not-owner), a review window (scope). An ended one
                              answers already-ended. Never stop a process by name, port or PID file instead
stop <id> --owner --reason <text>
                              the person's route, from a terminal outside any attempt
take-up <id> [--note <text>]  a later attempt collects a durable job's result: its node runs again
collect <id> --into <dir>     copy its verified outputs into <dir> (on the worker that ran it)
capabilities [--self-test]    what this host's supervisor can guarantee

inspect [<worker> [<mp-id>]]  (fixes/stall p6; read-only, every worker) the coordinator's view of managed
                              processes: evidence and inspection age per worker; per instance its launch,
                              revision, owner, lifetime, stop due, ownership now, work, cleanup, repair receipt,
                              and the one repair it allows now or what blocks it
repair <worker> <mp-id> --launch <ln-…> --expect-revision <n> --incident <id> --reason <text>
                              the recovery role only: the open attempt of the recovery run Observer assigned
                              this incident on the instance's owner run. Requests the one guarded cleanup the
                              owning worker carries out (a stop that is due, or an ended instance's proven
                              survivors). One receipt per incident and launch; the same request again returns
                              it. No PID, signal, shell or host is accepted. Report the receipt and stop

Inside a managed process: $AGDEV_PROCESS_ID, $AGDEV_PROCESS_DIR, $AGDEV_PROCESS_PROGRESS (write one line of
progress there), and for a durable job $AGDEV_PROCESS_OUT and $AGDEV_PROCESS_INPUTS. A launcher that starts
an engine in a session of its own registers it: it creates the empty file $AGDEV_PROCESS_DIR/control/children.d/<pid>
(the supervisor answers with <pid>.ack); otherwise a stop cannot reach it.` },
]
