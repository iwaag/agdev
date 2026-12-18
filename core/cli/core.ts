#!/usr/bin/env node
// The built-in commands of agdev (`agdev core …`; agdev_core_redesign p6/p7): the internal entry. cli/agdev.ts
// imports main(argv); server/workerApi.ts runs this file with a worker's unprefixed argv. The commands live in
// cli/cmd-*.ts by responsibility, each with its help; the dispatch and the help index below are built from them.
// A thin client of the same modules the service uses (server/*, shared/*); no command needs the service running.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { type Issue } from '../shared/model.ts'
import { StoreError } from '../server/sqlite.ts'
import { RegistryError } from '../server/registry.ts'
import { RequestError } from '../server/workspace.ts'
import { runIndex } from './run.ts'
import { instanceMismatch } from '../server/version.ts'
import { setJson,CONTRACT,RUN_CONTRACT,UsageError,Refused,parse,registryFile,areaDir,json,issueLine } from './common.ts'
import type { CommandDef,Parsed } from './common.ts'
import { COMMANDS as EXEC_COMMANDS } from './cmd-exec.ts'
import { COMMANDS as SERVICES_COMMANDS } from './cmd-services.ts'
import { COMMANDS as AUTHORING_COMMANDS } from './cmd-authoring.ts'
import { COMMANDS as RUNADMIN_COMMANDS } from './cmd-runAdmin.ts'
import { COMMANDS as PEERS_COMMANDS } from './cmd-peers.ts'
import { COMMANDS as ADMIN_COMMANDS } from './cmd-admin.ts'
import { COMMANDS as COMMAND_COMMANDS } from './cmd-commands.ts'
import { COMMANDS as PROCESS_COMMANDS } from './cmd-process.ts'


// Help topics that are not a command of their own.
const EXTRA_HELP: Record<string, string> = {

}
// One table of command definitions: the dispatch and the help come from it (agdev_core_redesign p7).
const DEFS: CommandDef[] = [...EXEC_COMMANDS, ...SERVICES_COMMANDS, ...AUTHORING_COMMANDS, ...RUNADMIN_COMMANDS, ...PEERS_COMMANDS, ...ADMIN_COMMANDS, ...COMMAND_COMMANDS, ...PROCESS_COMMANDS]
const COMMANDS: Record<string, (p: Parsed) => Promise<number>> = Object.fromEntries(DEFS.map(d => [d.name, d.run]))
const HELP: Record<string, string> = { ...EXTRA_HELP, ...Object.fromEntries(DEFS.filter(d => d.help !== undefined).map(d => [d.name, d.help as string])) }

let remoteLocal = false


function index(p: Parsed): string {
  return `agdev core — the built-in commands of agdev: projects, workflows, runs, execution and the installation.
(agdev --help lists the other namespaces.)

Usage: agdev core <command> [options]        agdev core help <command>   (or <command> --help)

Choosing a workflow (workflow_oriented p1)
  workflows [<project>]     which workflow serves what: a project's own and shared workflows with
                            what each serves and whether it is ready, the fragments, and what to
                            do when nothing fits (freework) or a kind keeps coming (make-workflow)
  workflows show <p>/<wf>   one workflow as a run of it in that project would have it: nodes,
                            fragment positions, parameters, guides, how to start it

Projects and workspaces
  create <dir> --name …     create a project (on Gitea when configured) and register it
  register [<dir>]          register an existing workspace (<dir>/source is the checkout)
  list                      registered workspaces and what is observed
  status                    project, repositories (Git state), workflows, editor service
  add-repo <path> <loc>     add a Git submodule (git submodule add); --new creates a local repository
  project register|obtain   a project on Gitea: register it here, or clone a workspace of it
  repo register|create|add  shared repositories on Gitea, and adding one to this project
  gitea whoami|repo|git     Gitea as a chosen principal (--as): who, its access, git with its auth
  dashboard               every project and shared repository, with where each fact was read
  projects <subcommand>     read any managed project: list, show, tree, read, search, runs, run
  knowledge <subcommand>    findings projects keep from practice: collections, list, show, check, cite, ref, decisions
  catalog <subcommand>      the user's catalog: braindumps and their reviews, summonplans, why a project exists
                            and which braindumps the owner bound to it (bind, unbind)
  summon apply|status|acquire  a summonplan's projects arrive here: acquired, registered, obtained, wired to roles
                            (committed by default, at a revision, with provenance; docs/access.md)
  request <workflow> …      a person's request to the executor (autolab): a run of the published
                            workflow, queued (--editing: a trial of this checkout's file)
  draft <subcommand>        drafts of a workflow, as the editor makes them: list, show, start, save,
                            compare, try, apply, discard, edits, import (docs/drafts.md)
  workspace status|sync     this checkout against the published source; fast-forward it when safe
                            (for whoever works in it: nothing about workflows depends on it)
  peer <subcommand>         the agdev link to other installations: status, messages, resend … (docs/peers.md)
  teamwork <subcommand>     published history of work with other installations: status, archive (docs/teamwork-archive.md)
  manage <subcommand>       observe and update a child installation over the link (docs/management.md)
  exec <subcommand>         the executor's interface: claim, started, finished, stops, reconcile …
  coordinate <subcommand>   execution coordination (warden): view, events, start, defer, assign, note,
                            reconsider, wake, decisions (improve_wfrun p4; docs/coordination.md)
  runs index [--rebuild]    runs' own working copies on this host (p9)
  observe                   a read-only snapshot of every run for monitors (observer p3)
  services                  project services: what each node runs from the projects' main (docs/services.md)
  rename-project <a> <b>    rename a managed project on this host, with a preview and a journal (rename/warden)
  process <subcommand>      managed processes on this worker instead of detached shells: start (an attempt's,
                            or --durable beyond it), status, wait, logs, stop, take-up, collect (fixes/stall p5)
  present <subcommand>      presentations of a run's result: register, start, status, stop, reconcile
  share <subcommand>        shared areas on this host: list, resolve, ls, find, verify (docs/shares.md)
  boast [status] <project>  a project's Boast page (boast/index.html): published or previewed; reference
  conversation <subcommand> conversations of a person and project agents — one project, several, or
                            led by the conductor: participants, list, show, post, reply, start, end,
                            join, invite, ask, ponder, resume, close, archive (challenge p2;
                            docs/conversations.md; \`agdev core discussion\` is the same command)
  challenge <subcommand>    durable shared records of problems found in work: list, show, history,
                            evidence, create, edit, resolve, withdraw, reopen, ops, retry, status
                            (challenge p1; docs/challenges.md)
  dialogue <subcommand>     character dialogue, the short reading view of conversations: status, show,
                            history, retry, work (argue p5; docs/dialogue.md)
  context <subcommand>      scoped context: show (sources for authoring or a run, and where each comes
                            from), get|set|clear|history (the local overrides), run (used vs next)

Workflows (by file name or id)
  workflow new <id>         create devdocs/workflows/<id>.yaml in this checkout, from the template
  workflow shared …         shared workflows and fragments of the owner's catalog: list, show, put,
                            check, compare, usage, retire, promote, copy, refer|unrefer (a project's reference,
                            written on its head); making one: make-workflow, where the wish arrived
  workflow apply --file <f> a project's own workflow written on its published head (draft and apply)
  nodes <subcommand>        the person's node catalog: list, show, create, update, delete,
                            example, instantiate (a template into a workflow or a run draft)
  validate [<workflow>]     validation issues
  approve <wf> <kind>       record an intent or definition approval by a named approver
  arrange <workflow>        auto-arrange the layout

Runs (docs/runs.md; agdev core run help)
  run create <workflow> …   create a run: the input, a fixed copy of the definition, run.json
  run list | show | check   runs, one run in full, record checks
  run start | complete | …  record node starts, waits, questions, answers, outcomes
  delegate request | …      entrust a delegate node's work to another workflow (docs/delegation.md; agdev core delegate help)

Editor
  serve                     start the editor service (API) for this registry
  setup <area>              create or refresh an authoring area and its AGENTS.md
  version                   the code this command runs (an installed release names its agdev commit)

Options: --workspace <id> (default: the workspace containing the current directory),
         --json (structured output), --registry <file>, --area <dir>
Registry: ${registryFile(p)}
File contract (project.yaml, workflow YAML, validation, approvals): ${CONTRACT}
Run contract (run folders, run.json, states, questions): ${RUN_CONTRACT}
No command needs the editor service. Definition files may also be edited directly;
an open editor view follows the change. Exit codes: 0 ok, 1 refused or errors, 2 usage.`
}


export async function main(argv: string[]): Promise<number> {
  // On a remote worker (project_migration p7, docs/workers.md) wfe is the
  // coordinator's client; only its shared areas are read here.
  if (process.env.WFE_WORKER_AREA && !process.env.WFE_REGISTRY && !remoteLocal) {
    const { remoteMain } = await import('./remote.ts')
    return remoteMain(argv, a => { remoteLocal = true; return main(a) })
  }
  let p: Parsed
  try { p = parse(argv) } catch (e) { console.error(`agdev core: ${(e as Error).message}`); return 2 }
  setJson(p.flags.has('json'))
  const [cmd, ...rest] = p.positional
  if (!cmd || cmd === 'help' || (!cmd && p.flags.has('help'))) {
    const topic = cmd === 'help' ? rest[0] : undefined
    if (topic === 'run') console.log(runIndex())
    else if (topic === 'delegate') console.log((await import('./delegate.ts')).DELEGATE_INDEX)
    else if (topic === 'review') console.log((await import('./review.ts')).REVIEW_INDEX)
    else if (topic && HELP[topic]) console.log(HELP[topic])
    else if (topic) { console.error(`agdev core: no command "${topic}"\n`); console.log(index(p)); return 2 }
    else console.log(index(p))
    return 0
  }
  if (!COMMANDS[cmd]) { console.error(`agdev core: no command "${cmd}" (see: agdev core help)`); return 2 }
  if (p.flags.has('help') && cmd !== 'run' && cmd !== 'delegate' && cmd !== 'review') { console.log(HELP[cmd]); return 0 }
  p.positional = rest
  // Shared-area references resolve against this area's shares.json
  // (docs/shares.md); a command without a registry (setup) has no area yet.
  try {
    const area = areaDir(p)
    const wrong = instanceMismatch(area)
    if (wrong) { console.error(`agdev core: ${wrong}`); return 3 }
    ;(await import('../server/shares.ts')).setShareArea(area)
    ;(await import('../server/sharedWorkflows.ts')).useSharedArea(area) // general_workflow p1
    ;(await import('../server/person.ts')).usePersonSource(area, registryFile(p)) // expo p1 ex3: one person
  } catch (e) { if (!(e instanceof UsageError)) throw e }
  try {
    return await COMMANDS[cmd](p)
  } catch (e) {
    if (e instanceof UsageError) { console.error(`agdev core ${cmd}: ${e.message}\n\n${cmd === 'run' ? 'See: agdev core run help <subcommand>' : cmd === 'delegate' ? 'See: agdev core delegate help <subcommand>' : cmd === 'review' ? 'See: agdev core review help <subcommand>' : cmd === 'conversation' || cmd === 'discussion' ? 'Nothing was posted or recorded. See: agdev core conversation help' : cmd === 'challenge' ? 'Nothing was written. See: agdev core challenge help' : HELP[cmd]}`); return 2 }
    if (e instanceof RequestError && !(e instanceof Refused)) e = new Refused(e.message, e.detail)
    // A store that could not be opened or written: store, operation, SQLite code.
    if (e instanceof StoreError) e = new Refused(e.message)
    if (e instanceof Refused || e instanceof RegistryError) {
      const detail = (e as Refused).detail
      if (json) console.log(JSON.stringify({ ok: false, error: e.message, detail }, null, 2))
      else {
        console.error(`agdev core ${cmd}: ${e.message}`)
        if (Array.isArray(detail)) for (const i of detail as Issue[]) console.error(issueLine(i))
      }
      return 1
    }
    throw e
  }
}


const invoked = (() => { try { return realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url) } catch { return false } })()

if (invoked) process.exitCode = await main(process.argv.slice(2))
