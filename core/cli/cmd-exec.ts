// `agdev core exec …`: the executor's interface to the execution store (claim, started, finished, heartbeat, …).
// (agdev_core_redesign p7: split out of cli/core.ts; shared pieces in cli/common.ts.)
import { join } from 'node:path'
import { RequestError } from '../server/workspace.ts'
import { setJson,forgetExec,UsageError,Refused,opt,areaDir,giteaOf,workspace,out,openExec,openTeamwork } from './common.ts'
import type { CommandDef,Parsed } from './common.ts'


// fixes/stall p7: the native openings due for a display worker (its heartbeat answer); none when the area has no present store.
export async function nativeDue(area: string, x: { ctx: { registryFile: string } }, worker: string, facts: unknown): Promise<{ starts: unknown[]; stops: unknown[] }> {
  const { Presenter } = await import('../server/present.ts')
  let pr: InstanceType<typeof Presenter> | null = null
  try {
    pr = new Presenter({ registryFile: x.ctx.registryFile, area })
    const d = await pr.nativeDue(worker, facts as never)
    for (const n of d.notes) console.error(`native presentations: ${n}`)
    return { starts: d.starts, stops: d.stops }
  } catch (e) { console.error(`native presentations: ${(e as Error).message}`); return { starts: [], stops: [] } } finally { pr?.close() }
}

// The executor's interface to this host's execution management. Every
// subcommand prints JSON; the rules are in server/exec.ts and shared/run.ts.
async function cmdExec(p: Parsed): Promise<number> {
  const [sub, arg] = p.positional
  const x = await openExec(p)
  setJson(true)
  const num = (k: string) => { const v = opt(p, k); if (v === undefined || !/^-?\d+$/.test(v)) throw new UsageError(`--${k} <integer> is required`); return Number(v) }
  // The worker this executor is (project_migration p7); the local one when not given.
  const worker = () => opt(p, 'worker') ?? x.localWorker
  try {
    switch (sub) {
      case 'claim': {
        const profiles = opt(p, 'profiles-json')
        const sessions = opt(p, 'sessions-json')
        const contract = opt(p, 'contract')
        const m = contract ? /^([^=]+)=([0-9a-f]{64})$/.exec(contract) : null
        if (contract && !m) throw new UsageError('--contract <name>=<sha256 of the contract text>')
        out('', await x.claim(opt(p, 'backend') ?? null, { ...(profiles ? { profiles: JSON.parse(profiles) as Record<string, string> } : {}), ...(sessions ? { sessions: JSON.parse(sessions) as Record<string, 'explicit'> } : {}), ...(m ? { contract: { name: m[1], sha256: m[2] } } : {}) }, { worker: worker(), receipt: opt(p, 'receipt'), lane: opt(p, 'lane') })); return 0
      }
      case 'started': if (!arg) throw new UsageError('started <attempt> --pid <pid>'); x.started(arg, num('pid'), worker()); out('', { ok: true }); return 0
      case 'finished': {
        if (!arg) throw new UsageError('finished <attempt> --exit-code <n> [--signal <name>]')
        const code = opt(p, 'exit-code') !== undefined ? num('exit-code') : null
        const r = await x.finished(arg, { code, signal: opt(p, 'signal') ?? null, lost: p.flags.has('lost'), interrupted: opt(p, 'interrupted'), attached: opt(p, 'attached'), kind: opt(p, 'kind') }, worker())
        out('', { ok: true, ...r }); return 0
      }
      case 'session': {
        if (!arg || (!opt(p, 'attached') && !p.flags.has('missing'))) throw new UsageError('session <attempt> --attached <id> | --missing [--detail <text>]')
        out('', { ok: true, ...await x.session(arg, opt(p, 'attached') ? { attached: opt(p, 'attached') } : { missing: opt(p, 'detail') ?? '' }, worker()) }); return 0
      }
      case 'context': {
        if (!arg || (!p.flags.has('delivered') && !p.flags.has('undelivered'))) throw new UsageError('context <attempt> --delivered | --undelivered [--detail <text>]')
        out('', { ok: true, ...await x.contextDelivery(arg, { delivered: p.flags.has('delivered'), detail: opt(p, 'detail') }, worker()) }); return 0
      }
      // fixes/stall p5: the executor's report of its durable managed processes (the local worker's; a remote one posts it).
      case 'process-sync': {
        const r = opt(p, 'report-json')
        if (!r) throw new UsageError('process-sync --report-json <{instances, results}>')
        const b = JSON.parse(r) as { instances?: never[]; results?: never[]; repairs?: never[]; refusals?: never[] }
        out('', await x.processSync(worker(), { instances: b.instances ?? [], results: b.results ?? [], repairs: b.repairs ?? [], refusals: b.refusals ?? [] })); return 0
      }
      case 'stops': out('', x.stopsDue(worker()).map(a => ({ id: a.id, pid: a.pid, run: `${a.workflow}/${a.run}`, workspace: a.workspace, requested: a.stop_requested }))); return 0
      case 'heartbeat': {
        // --facts-json (improve_wfrun p4): the host's measured load, kept with the heartbeat.
        const facts = opt(p, 'facts-json')
        x.heartbeat(worker(), num('pid'), opt(p, 'detail') ?? '', facts ? { facts: JSON.parse(facts) as import('../server/exec.ts').WorkerFacts } : undefined)
        // fixes/stall p6: the answer carries the guarded cleanup repairs this worker is asked to carry out.
        // fixes/stall p7: and the native review windows it is asked to open or stop (after applying what it reported).
        out('', { ok: true, cleanups: x.cleanupsDue(worker()), presentations: await nativeDue(areaDir(p), x, worker(), facts ? JSON.parse(facts) : undefined) }); return 0
      }
      // fixes/stall p7: the frozen bundle of a native opening dispatched to this (local) worker, copied into --dest.
      case 'present-bundle': {
        const receipt = opt(p, 'receipt'), dest = opt(p, 'dest')
        if (!receipt || !dest) throw new UsageError('present-bundle --receipt <opening> --dest <dir>')
        const { Presenter } = await import('../server/present.ts')
        const { copyFile, mkdir, chmod } = await import('node:fs/promises')
        const { dirname } = await import('node:path')
        const pr = new Presenter({ registryFile: x.ctx.registryFile, area: areaDir(p) })
        try {
          const b = await pr.bundleFor(worker(), receipt)
          for (const f of b.files) {
            await mkdir(dirname(join(dest, f.path)), { recursive: true })
            await copyFile(join(b.dir, f.path), join(dest, f.path))
            if (f.executable) await chmod(join(dest, f.path), 0o755)
          }
          out('', { ok: true, files: b.files.length })
        } finally { pr.close() }
        return 0
      }
      case 'reconcile': {
        if (x.isRemote(worker())) throw new UsageError(`reconcile runs on the coordinator for its local worker; ${worker()} reconciles its own attempts through its wfe`)
        const notes = await x.reconcile(p.opts.get('holding') ?? [])
        // Conversations (challenge p2): requests to start (failed ones up to
        // their tries), runs that ended without an answer, conductors to tell,
        // questions to post; then workflow records and the archive of every
        // conversation whose records go beyond what is published.
        const { ConversationStore } = await import('../server/conversations.ts')
        const cs = new ConversationStore({ area: areaDir(p), exec: x })
        try {
          const { ConversationService } = await import('../server/conversationService.ts')
          const ds = new ConversationService(cs)
          if (!('disabled' in ds.config())) {
            notes.push(...await ds.reconcile())
            // Workflow records (argue p4 ex3): interrupted operations resolved,
            // revisions and delegated children of open conversations' runs.
            const { ConversationWorkflows } = await import('../server/conversationWorkflows.ts')
            notes.push(...(await new ConversationWorkflows(ds).repair().catch(e => [`conversation workflows: repair failed — ${(e as Error).message}`])))
            const { ConversationArchive } = await import('../server/conversationArchive.ts')
            const a = await new ConversationArchive(ds).publish().catch(e => ({ published: [], unchanged: [], failed: [{ conv: '*', error: (e as Error).message }] }))
            notes.push(...a.published.map(x => `conversation ${x.conv}: archived ${x.records} records (${x.commit.slice(0, 12)})`), ...a.failed.map(f => `conversation ${f.conv}: archive failed — ${f.error}`))
            // Message files (p19): accepted bundles copied outside the live share.
            const { loadFilesConfig } = await import('../server/messageFiles.ts')
            const fc = loadFilesConfig(areaDir(p))
            if (!('disabled' in fc) && fc.backup) {
              const { FileBackups } = await import('../server/fileBackups.ts')
              notes.push(...await new FileBackups(ds, fc).run().catch(e => [`message files: backup failed — ${(e as Error).message}`]))
            }
          }
        } finally { cs.close() }
        // Teamwork (cluster_teamwork p3): work with other installations,
        // archived beside the conversations; a failure is a note, nothing waits on it.
        try {
          const t = await openTeamwork(p, x)
          if (t) try {
            const a = await t.ta.publish().catch(e => ({ published: [], unchanged: [], failed: [{ request: '*', error: (e as Error).message }] }))
            notes.push(...a.published.map(m => `teamwork ${m.request}: archived ${m.records} records (${m.commit.slice(0, 12)})`), ...a.failed.map(f => `teamwork ${f.request}: archive failed — ${f.error}`))
          } finally { t.close() }
        } catch (e) { notes.push(`teamwork archive: ${(e as Error).message}`) }
        // Challenges (challenge p1): writes not yet seen in the repository are
        // published (each looked up in the remote history first), mirrors caught up.
        const { ChallengeStore } = await import('../server/challenges.ts')
        const g = await giteaOf(p)
        const ch = new ChallengeStore({ area: areaDir(p), env: async () => g ? g.gitEnv() : {} })
        try {
          if (!('disabled' in ch.config())) {
            const r = await ch.publish().catch(e => ({ published: [], failed: [{ id: 0, error: (e as Error).message }], conflicts: [], refused: [] }))
            notes.push(...r.published.map(n => `challenge operation ${n}: published`), ...r.failed.map(f => `challenge operation ${f.id || '*'}: unsynced — ${f.error}`), ...r.conflicts.map(n => `challenge operation ${n}: conflict (draft kept)`))
            notes.push(...await ch.mirror().catch(e => [`challenge mirrors: ${(e as Error).message}`]))
          }
        } finally { ch.close() }
        // Project services (fixes/project-services): what each node should run,
        // from every project's committed project.yaml.
        try { notes.push(...(await (await import('../server/services.ts')).refreshDesired(x.accessContext(), x.workers())).notes) } catch (e) { notes.push(`project services: ${(e as Error).message}`) }
        // Trials of services (service_needs p2): ended with their run, or after their time.
        try {
          const { readRun } = await import('../server/runs.ts')
          notes.push(...await (await import('../server/trials.ts')).passTrials(areaDir(p), async t => {
            let ws
            try { ws = await x.workspace(t.workspace) } catch (e) { return (e as { status?: number }).status === 404 ? null : undefined }
            const r = await readRun(ws, { workflow: t.workflow, run: t.run })
            return r.record ? r.record.execution.state : r.text === null ? null : undefined
          }))
        } catch (e) { notes.push(`service trials: ${(e as Error).message}`) }
        out('', { ok: true, notes }); return 0
      }
      // Project services (fixes/project-services, docs/services.md): this
      // host's pass, as the coordinator's local node. A remote worker runs its
      // own through its wfe (cli/remote.ts).
      case 'services': {
        if (x.isRemote(worker())) throw new UsageError(`${worker()} is a remote worker: it runs its own services pass through its wfe`)
        const { desiredFor, serviceEnv, secretsFor, trialsFor } = await import('../server/services.ts')
        const { reconcileServices } = await import('../server/serviceHost.ts')
        const g = await giteaOf(p)
        const lines: string[] = []
        // With the trials this node holds (service_needs p2): each marked, run beside the live ones.
        const wanted = [...await desiredFor(areaDir(p), worker()), ...await trialsFor(areaDir(p), worker())]
        const services = await reconcileServices(wanted, { root: join(areaDir(p), '.local', 'services', 'host'), gitEnv: async () => g ? g.gitEnv() : {}, env: await serviceEnv(areaDir(p)), secrets: await secretsFor(areaDir(p), wanted), log: m => lines.push(m) })
        x.reportServices(worker(), services)
        out('', { ok: true, services, log: lines }); return 0
      }
      // Execution nodes (p7): every worker's state, what it holds and what waits for it.
      case 'workers': out('', { workers: x.workersState() }); return 0
      // fixes/stall p4: every worker's last Godot inventory (read-only).
      case 'processes': { const { processesView } = await import('./processes.ts'); out('', processesView(x.workersState() as never, arg ?? opt(p, 'worker'), x.cleanupRepairs())); return 0 }
      case 'gate': {
        if (!arg || p.flags.has('close') === p.flags.has('open')) throw new UsageError('gate <worker> --close|--open [--reason <text>] [--by <name>]')
        const { thePerson } = await import('../server/person.ts')
        out('', { worker: x.setGate(arg, p.flags.has('open'), opt(p, 'by') ?? thePerson() ?? 'person', opt(p, 'reason') ?? null) }); return 0
      }
      // A restarted executor takes back the processes it left running (p7).
      case 'adopt': {
        const live = (pid: number | null) => { if (!pid) return false; try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }
        out('', x.workerDue(worker()).attempts.filter(a => a.state === 'running' && live(a.pid)).map(a => ({ id: a.id, pid: a.pid, log: a.log, lane: a.lane ?? 'default' }))); return 0
      }
      case 'publish': { if (!arg) throw new UsageError('publish <checkpoint id>'); out('', await x.publishCheckpoint(Number(arg))); return 0 }
      case 'status': {
        // The executor's state needs no workspace (summoner p2: an installation before any project).
        if (!arg) { out('', { executor: x.executorState(), workers: x.workersState() }); return 0 }
        const ws = await workspace(p)
        const ref = await import('../server/runs.ts').then(m => m.resolveRef(ws, arg))
        out('', await x.runView(ws.reg.id, ref)); return 0
      }
    }
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    throw e
  } finally { x.close(); forgetExec() }
  throw new UsageError('agdev core exec claim|started|session|context|finished|stops|heartbeat|reconcile|publish|status|workers|adopt')
}

// The commands of this module, with their help (cli/core.ts builds the index and the dispatch from these).
export const COMMANDS: CommandDef[] = [
  { name: "exec", run: cmdExec, help: `agdev core exec <subcommand> …   (the executor's interface; JSON output)

Every subcommand acts for one execution node: --worker <id>, or the local
worker of <area>/workers.json (docs/workers.md). A worker claims only jobs of
runs assigned to it, and only it reports, stops or publishes its attempts.
Since improve_wfrun p4 a worker holds as many attempts as warden decided
should run on it (docs/coordination.md): a claim takes the oldest queued job
of this worker that a decision admitted; a job without one waits with
"awaiting the coordination decision". The coordination lane (--lane
<name>, workers.json "coordination") takes coordination runs, one at a time,
without a decision. An area without coordination keeps one attempt per lane.

claim [--backend <text>] [--profiles-json <{name: backend}>] [--contract <name>=<sha256>]
      [--sessions-json <{profile: "explicit"}>] [--lane <name>]
                                  take the next queued job this worker may start:
                                  records attempt.begin with the settings it is
                                  launched with (agent, profile → backend, the
                                  contract and the project guides by hash, and
                                  the session: new or resumed, by id);
                                  prints the attempt, workspace, run, a brief
                                  and the guides for its prompt. A profile the
                                  host does not offer, a missing guide, or the
                                  "run" session policy on a profile not in
                                  --sessions-json ('' = the host default)
                                  leaves the job waiting with the reason in its
                                  note (it is the worker's to serve). --receipt:
                                  the worker's id for this claim; the same
                                  receipt again gets the same answer. --lane:
                                  claim in that lane of the worker (default:
                                  "default"; docs/workers.md, "Lanes")
started <attempt> --pid <pid>     the attempt's process is running
session <attempt> --attached <id> the harness reported this session id
session <attempt> --missing [--detail <text>]
                                  the session to resume is not on this host and
                                  nothing was launched in it: records the
                                  replacement and prints the new session id
finished <attempt> --exit-code <n> [--signal <name>] [--lost]
         [--interrupted <reason>] [--attached <id>] [--kind timeout]
                                  how it ended; records attempt.end, publishes
                                  the checkpoint, queues a resume if an answer
                                  already waits. --interrupted: the host ended
                                  it (a failed launch, a session mismatch),
                                  which holds the run; --attached: a session id
                                  the harness reported and not yet recorded;
                                  --kind timeout: stopped at its time limit.
                                  A lost login (kind auth) is read from the log
stops                             this worker's attempts to terminate (stop or cancel requested)
heartbeat --pid <pid> [--detail …] [--facts-json <{load: {…}}>]
                                  this worker reports; --facts-json carries what
                                  it measured of its host (improve_wfrun p4)
reconcile [--holding <attempt>]   after a restart: gone processes become
                                  "unknown"; requests and answers that were not
                                  queued are queued again under their receipts.
                                  --holding: an attempt whose process the caller
                                  still owns keeps the slot (a launch it could
                                  not register or confirm stopped)
publish <checkpoint id>           retry a publication; finished steps are kept
status [<run>]                    the executor and the workers, or one run's
                                  attempts, jobs and checkpoints
workers                           every worker: last contact, slot, queue, offer
processes [<worker>]              every worker's Godot processes as its last
                                  heartbeat saw them (fixes/stall p4): attempt
                                  (verified child of a held attempt), service,
                                  possible (in a run copy, no live owner),
                                  external; a host without a fresh inventory is
                                  "unavailable", not empty. Read-only: never a
                                  reason to stop a process
gate <worker> --close|--open [--reason <text>] [--by <name>]
                                  a remote worker accepts new runs or not
                                  (worker_gate p1, docs/workers.md "Accepting
                                  new runs"): closed, it starts no run it has
                                  not worked on yet; its waiting jobs stay
                                  queued. The coordinator's host has no gate
adopt                             this worker's running attempts whose process
                                  still lives (a restarted executor takes them back)
State is <area>/.local/exec/exec.sqlite (this host only).` },
]
