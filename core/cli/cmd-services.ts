// `agdev core services …`: project services — what each node runs from the projects' main (docs/services.md).
// (agdev_core_redesign p7: split out of cli/core.ts; shared pieces in cli/common.ts.)
import { readFile } from 'node:fs/promises'
import { forgetExec,UsageError,Refused,opt,areaDir,out,openExec } from './common.ts'
import type { CommandDef,Parsed } from './common.ts'


// Runs' own working copies (p9, docs/storage.md): the host-local index.
// The workflow observation (observer p3, server/observe.ts): read-only.
// Project services (fixes/project-services, docs/services.md): what each
// project declares, on which node, and what that node reports.
async function cmdServices(p: Parsed): Promise<number> {
  const m = await import('../server/services.ts')
  const { serviceLine, trialLine } = await import('../shared/services.ts')
  // A service's secrets (service_needs p1): the owner's hand, on the coordinator's host. Never prints a value.
  if (p.positional[0] === 'secret') {
    if (process.env.WFE_ATTEMPT) throw new Refused('agdev core services secret is for the owner (a person, or the Omni Agent) on the coordinator\'s host, not for a run\'s attempt. A run that needs a secret declares its name (project.yaml, services.<id>.secrets) and says so in its report; the service then reads "failed: secret … is not set" until the owner sets it.', { code: 'secret-refused' })
    const [, sub, target, name, dash] = p.positional
    const area = areaDir(p)
    if (sub === 'list' && !target) {
      const project = opt(p, 'project')
      const all = await m.secretStates(area)
      const rows = Object.entries(all).filter(([k]) => !project || k.split('/')[0] === project).flatMap(([k, v]) => v.map(s => ({ service: k, ...s })))
      out(rows.length ? rows.map(r => `${r.service} ${r.name}: ${r.set ? `set ${r.since}, sha256 ${r.digest}…` : 'MISSING (the service does not start)'}${r.declared ? '' : ' — not declared by the service: given to nothing'}`).join('\n') : `No service${project ? ` of ${project}` : ''} declares a secret and none is set (project.yaml, services.<id>.secrets; docs/services.md).`, { secrets: rows })
      return 0
    }
    if (sub === 'set' && target && name) {
      const file = opt(p, 'file')
      if (!!file === (dash === '-') || (dash !== undefined && dash !== '-')) throw new UsageError('agdev core services secret set <project>/<service> <NAME> (--file <path> | -): the value comes from a file or from standard input, never from the command line')
      let value: string
      if (file) value = await readFile(file, 'utf8')
      else { const chunks: Buffer[] = []; for await (const ch of process.stdin) chunks.push(ch as Buffer); value = Buffer.concat(chunks).toString('utf8') }
      let r
      try { r = await m.setSecret(area, target, name, value) } catch (e) { throw new Refused((e as Error).message) }
      out(`${r.key} ${name}: ${r.replaced ? 'replaced' : 'set'} (sha256 ${r.digest}…). ${r.declared ? 'Its node restarts the service with it at its next pass (about a minute).' : 'No service declares this name yet: it is given to nothing until project.yaml on the default branch lists it under services.<id>.secrets.'}`, { ok: true, service: r.key, name, replaced: r.replaced, declared: r.declared, digest: r.digest })
      return 0
    }
    if (sub === 'unset' && target && name && dash === undefined) {
      let r
      try { r = await m.unsetSecret(area, target, name) } catch (e) { throw new Refused((e as Error).message) }
      out(r.was ? `${r.key} ${name}: unset.${r.declared ? ' The service declares it: its node stops it at its next pass and reports it failed until the secret is set again.' : ''}` : `${r.key} ${name} was not set.`, { ok: true, service: r.key, name, was: r.was, declared: r.declared })
      return 0
    }
    throw new UsageError('agdev core services secret set <project>/<service> <NAME> (--file <path> | -) | unset <project>/<service> <NAME> | list [--project <id>]')
  }
  const x = await openExec(p)
  try {
    const desired = p.flags.has('refresh') ? (await m.refreshDesired(x.accessContext(), x.workers(), { force: true })).file : await m.readDesired(areaDir(p))
    const project = opt(p, 'project')
    const v = m.servicesView(areaDir(p), desired, x.workersState(), { project, secrets: await m.secretStates(areaDir(p), desired).catch(() => ({})), trials: await m.readTrials(areaDir(p)) })
    const rows = v.services, problems = v.problems, trials = v.trials ?? []
    const under = (project: string, service: string) => trials.filter(t => t.project === project && t.service === service).map(trialLine)
    const lines = [
      ...(rows.length ? rows.flatMap(r => [serviceLine(r), ...under(r.project, r.service)]) : [`No project service is declared${project ? ` by ${project}` : ''} (project.yaml, services; docs/services.md).`]),
      // A tried service that is not live (declared only at the run's commit).
      ...trials.filter(t => !rows.some(r => r.project === t.project && r.service === t.service)).flatMap(t => [`${t.project}/${t.service}: not live`, trialLine(t)]),
      ...problems.map(x => `problem: ${x.project}${x.service ? `/${x.service}` : ''}: ${x.detail}`),
      v.at ? `Declarations read ${v.at}${p.flags.has('refresh') ? ' (now)' : ''}; nodes report at their own pass (about a minute).` : 'Declarations were never read here: the executor\'s reconcile reads them (or: agdev core services --refresh).',
    ]
    out(lines.join('\n'), { ...v, services: rows, problems })
    return 0
  } finally { x.close(); forgetExec() }
}

// The commands of this module, with their help (cli/core.ts builds the index and the dispatch from these).
export const COMMANDS: CommandDef[] = [
  { name: "services", run: cmdServices, help: `agdev core services [--project <id>] [--refresh] [--json]
agdev core services secret set <project>/<service>[@trial] <NAME> (--file <path> | -)
agdev core services secret unset <project>/<service>[@trial] <NAME>
agdev core services secret list [--project <id>] [--json]

Project services (docs/services.md): programs a project declares in its
committed project.yaml (services) and an execution node runs from a checkout
of the project's default branch, restarting them when that branch moves.
Lists each declared service, its node and what the node reports: running,
behind (the node has not moved to main's commit yet), starting, unhealthy,
failed, stopped, not-reported, node-silent; and declarations that cannot be
used. --refresh reads every project's project.yaml now instead of waiting
for the executor's pass. Reads only: nothing is started from here.
A run does not start such a program itself: it changes the declaration or
the code, and the node follows once that reaches the default branch. To see
a changed service running before that, a run asks for a trial (agdev core run help
service): its node runs the run's commit beside the live one; each trial is
listed under its service here, with the run, its address and when it ends.

secret: a service declares the names of the secrets it needs
(services.<id>.secrets); the owner sets each value for that project and
service here, on the coordinator's host. The value comes from --file or
standard input (-), never from the command line, and is never printed: list
shows names, set or missing, since when and a short digest. The node gives
the service its declared secrets as environment variables and restarts it
when one changes; a declared secret without a value keeps the service from
starting ("failed: secret … is not set"). Refused inside a run's attempt.
<project>/<service>@trial is the value a trial of that service gets: a trial
runs a run's unreviewed commit and never gets the live value.` },
]
