#!/usr/bin/env node
// `agdev`: the installed CLI of agdev (agdev_core_redesign p1). It chooses a
// namespace from the first argument and nothing else:
//
//   agdev core …      the built-in commands; the rest of argv goes unchanged
//                     to cli/core.ts main() (the internal built-in entry; agdev_core_redesign p6), so local stores, locks, sequence
//                     checks, worker forwarding (cli/remote.ts, which sends the
//                     unprefixed argv) and WFE_ATTEMPT behave as with `wfe`.
//   agdev commands    discovery of project commands (p2, cli/discovery.ts)
//   agdev pj-<id> …   a registered project's commands: described, and called (p3: version-1 reads, cli/invoke.ts)
//
// Built-ins never wait for discovery or for any provider; only the root help,
// `commands` and `pj-` ask the coordinator (one bounded request).
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const ROOT_HELP = `agdev — develop with workflows: projects, their workflows and recorded runs,
executed by agents on this installation and its workers.

Usage: agdev <namespace> <command> [options]

Built-in commands (agdev core)
  agdev core --help                 every built-in command, grouped
  agdev core help <command>         one command's usage (or: agdev core <command> --help)
  agdev core run --help             recording a workflow run: create, show, start, report, ask …
  agdev core workflows [<project>]  which workflow serves what
  agdev core request <workflow> …   ask the executor for a run of a published workflow
  agdev core services               project services and where they run
  agdev core version --json         the release this CLI runs

Project commands (each project describes its own in its project.yaml)
  agdev commands [--search <words>] [--json]   find an operation by words
  agdev pj-<project id> --help [--json]        one project's overview and commands
  agdev pj-<project id> <verb> --help          one command: usage, examples, result, availability
  agdev pj-<project id> <verb> [--json]        call one from this machine`

const usage = (msg: string): number => { console.error(`agdev: ${msg}\n\nSee: agdev --help`); return 2 }

export async function main(argv: string[]): Promise<number> {
  const [first, ...rest] = argv
  if (first === undefined || first === '-h' || first === '--help' || first === 'help') {
    if (first === 'help' && rest.length) return usage(`no help topic "${rest.join(' ')}" at the root; built-ins: agdev core help ${rest.join(' ')}`)
    console.log(`${ROOT_HELP}\n\n${await (await import('./discovery.ts')).projectSection()}\n\nagdev help, agdev -h and agdev --help print this page.`)
    return 0
  }
  if (first === 'core') return (await import('./core.ts')).main(rest)
  if (first === 'commands') return (await import('./discovery.ts')).commandsMain(rest)
  if (first.startsWith('pj-')) return (await import('./discovery.ts')).projectMain(first, rest)
  if (first === 'wfe') return usage('the built-in commands are agdev core … (there is no agdev wfe)')
  if (first.startsWith('-')) return usage(`unknown option "${first}" before a namespace; options follow the command (agdev core <command> ${first} …)`)
  return usage(`no namespace "${first}": use agdev core ${first} … for a built-in command, or agdev pj-<project id> … for a project's`)
}

const invoked = (() => { try { return realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url) } catch { return false } })()
if (invoked) process.exitCode = await main(process.argv.slice(2))
