// Discovery of project commands for `agdev` (agdev_core_redesign p2,
// docs/services.md *Commands*): the root help's project section,
// `agdev commands` and `agdev pj-<id> …`. One bounded request to the
// coordinator's `GET /api/commands` per invocation; it never asks a provider.
//
// - On the coordinator's host (WFE_REGISTRY, from the launcher): the service on
//   WFE_PORT; when it cannot be reached, the area's last desired.json, marked
//   `cached` with liveness unknown.
// - On a worker (WFE_WORKER_AREA): `api/commands` relative to worker.json's
//   coordinator, checked against the instance it joined (.local/install.json);
//   no cache.
// AGDEV_INSTANCE_ID, when set, must name the same installation.
//
// P3: a version-1 read is run from the caller's machine (cli/invoke.ts) when its view says it is callable.
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { ID_PATTERN } from '../shared/model.ts'
import { commandPathProblem, commandsView, isHelpDiagnostic, searchCommands, STALE_TEXT, type CommandDiagnostic, type CommandsDocument, type CommandView, type ProjectHelpView } from '../shared/commands.ts'

const TIMEOUT_MS = 4000

type Found = { ok: true; source: 'live' | 'cached'; doc: CommandsDocument; note?: string }
type Failed = { ok: false; code: 'discovery-unavailable' | 'wrong-instance'; error: string }
type Lookup = Found | Failed

async function fetchDoc(url: URL): Promise<CommandsDocument> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' })
  if (res.status !== 200) throw new Error(`${url.origin} answered ${res.status} for api/commands${res.status === 404 ? ' (a core release without project commands)' : ''}`)
  const doc = await res.json() as CommandsDocument
  if (doc?.schema !== 'ag.agdev-commands.v1' || !Array.isArray(doc.commands)) throw new Error(`${url.origin} answered api/commands in an unknown form`)
  return doc
}
const wrong = (mine: string, theirs: string | null, what: string): Failed =>
  ({ ok: false, code: 'wrong-instance', error: `wrong instance: this client belongs to ${mine}, but ${what} is ${theirs ?? 'an installation without an id'}; nothing is shown` })

export async function lookup(): Promise<Lookup> {
  const expected = process.env.AGDEV_INSTANCE_ID || null
  const workerArea = process.env.WFE_WORKER_AREA && !process.env.WFE_REGISTRY ? resolve(process.env.WFE_WORKER_AREA) : null
  if (workerArea) {
    let coordinator: string, joined: string | null = null
    try { coordinator = String((JSON.parse(readFileSync(join(workerArea, 'worker.json'), 'utf8')) as { coordinator?: unknown }).coordinator ?? '') } catch (e) { return { ok: false, code: 'discovery-unavailable', error: `this worker's worker.json cannot be read: ${(e as Error).message}` } }
    if (!/^https?:\/\//.test(coordinator)) return { ok: false, code: 'discovery-unavailable', error: 'worker.json names no coordinator URL' }
    try { joined = (JSON.parse(readFileSync(join(workerArea, '.local', 'install.json'), 'utf8')) as { instance?: string }).instance ?? null } catch { /* an older worker: no record of the instance it joined */ }
    if (expected && joined && expected !== joined) return wrong(expected, joined, 'the installation this worker joined')
    const want = expected ?? joined
    let doc: CommandsDocument
    try { doc = await fetchDoc(new URL('api/commands', coordinator.replace(/\/?$/, '/'))) } catch (e) { return { ok: false, code: 'discovery-unavailable', error: `the coordinator could not be asked (${(e as Error).message}); this worker keeps no copy` } }
    if (want && doc.instance !== want) return wrong(want, doc.instance, 'the coordinator')
    return { ok: true, source: 'live', doc }
  }
  const registry = process.env.WFE_REGISTRY
  if (!registry) return { ok: false, code: 'discovery-unavailable', error: 'no installation is named (no WFE_REGISTRY or WFE_WORKER_AREA); run the installed launcher' }
  const area = resolve(process.env.WFE_AREA || dirname(resolve(registry)))
  const { areaInstance } = await import('../server/version.ts')
  let instance: string | null = null
  try { instance = areaInstance(area) } catch { /* an area without an identity */ }
  if (expected && instance && expected !== instance) return wrong(expected, instance, area)
  const port = process.env.WFE_PORT || '8098'
  try {
    const doc = await fetchDoc(new URL(`http://127.0.0.1:${port}/api/commands`))
    // The explicit expectation is checked even when the area has no identity file.
    const want = expected ?? instance
    if (want && doc.instance !== want) return wrong(want, doc.instance, `the service on port ${port}`)
    return { ok: true, source: 'live', doc }
  } catch (e) {
    // The service is down or older: the area's last declarations, liveness unknown.
    try {
      const { readDesired } = await import('../server/services.ts'), { loadRegistry } = await import('../server/registry.ts')
      const desired = await readDesired(area)
      if (!desired.commands) return { ok: false, code: 'discovery-unavailable', error: `the service on port ${port} could not be asked (${(e as Error).message}) and this area has no recorded commands` }
      const registered = (await loadRegistry(resolve(registry))).projects.map(p => p.id)
      return { ok: true, source: 'cached', doc: commandsView(desired, null, { instance, registered }), note: `the service on port ${port} could not be asked (${(e as Error).message}); shown from ${area}/.local/services/desired.json` }
    } catch (e2) { return { ok: false, code: 'discovery-unavailable', error: `the service on port ${port} could not be asked (${(e as Error).message}); the recorded commands cannot be read either (${(e2 as Error).message})` } }
  }
}

// ---- output ------------------------------------------------------------------------------

const json = (x: unknown) => console.log(JSON.stringify(x, null, 2))
const errOut = (asJson: boolean, f: Failed): number => {
  if (asJson) json({ ok: false, code: f.code, error: f.error })
  else console.error(`agdev: ${f.error}`)
  return f.code === 'wrong-instance' ? 3 : 1
}
const usage = (msg: string, see = 'agdev --help'): number => { console.error(`agdev: ${msg}\n\nSee: ${see}`); return 2 }
const pad = (s: string, n: number) => s.length >= n ? `${s} ` : s + ' '.repeat(n - s.length)
const tag = (c: CommandView) => [c.service_status !== 'running' ? c.service_status : '', c.freshness === 'stale' ? 'stale' : ''].filter(Boolean)
const tags = (c: CommandView) => { const t = tag(c); return t.length ? `  [${t.join(', ')}]` : '' }
// p9: what this client can call: declaration versions, request inputs and evidence adapters.
export const INVOCATION = { versions: [1, 2], inputs: ['none', 'json', 'upload', 'download'], evidence: ['run-output-v1', 'run-output-lookup-v1'] }
const meta = (r: Found) => ({ source: r.source, instance: r.doc.instance, at: r.doc.at, desiredAt: r.doc.desiredAt, complete: r.doc.complete, pending: r.doc.pending, invocationSupported: true, invocation: INVOCATION })
// p8: a project's own words are data: shown indented, with any control character a coordinator let through replaced.
// eslint-disable-next-line no-control-regex
const shown = (t: string) => t.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '?')
const block = (t: string, indent: string) => shown(t).split('\n').map(l => l ? `${indent}${l}` : '')
const helpOf = (r: Found): Record<string, ProjectHelpView> => r.doc.projectHelp ?? {}
const projectHelpOf = (r: Found, id: string): ProjectHelpView | null => Object.hasOwn(helpOf(r), id) ? helpOf(r)[id] : null
const problemLines = (ds: CommandDiagnostic[], fmt: (d: CommandDiagnostic) => string) => {
  const ops = ds.filter(d => !isHelpDiagnostic(d)), help = ds.filter(isHelpDiagnostic)
  return [
    ...(ops.length ? ['', 'Declaration problems (left out)', ...ops.map(fmt)] : []),
    ...(help.length ? ['', 'Help problems (that help is ignored; the commands stay callable)', ...help.map(fmt)] : []),
  ]
}
const sourceLine = (r: Found) => [
  ...(r.source === 'cached' ? [`(cached: ${r.note}; whether services run is unknown)`] : []),
  ...(r.doc.complete ? [] : [`(discovery incomplete: ${r.doc.pending.length} project${r.doc.pending.length === 1 ? '' : 's'} not read yet: ${r.doc.pending.join(', ')})`]),
]

// The root help's project section: one compact line per declaring project.
export async function projectSection(): Promise<string> {
  const r = await lookup()
  if (!r.ok) return `Project commands (agdev pj-<project id> <verb>)\n  discovery unavailable: ${r.error}`
  const by = new Map<string, CommandView[]>()
  for (const c of r.doc.commands) by.set(c.project, [...(by.get(c.project) ?? []), c])
  const width = Math.min(24, Math.max(12, ...[...by.keys()].map(p => p.length + 5)))
  const lines = [...by].map(([p, cs]) => {
    const t = [...new Set(cs.flatMap(tag))]
    const own = projectHelpOf(r, p)?.summary
    // p8: the project's own summary, with its verbs; else P7's single-command summary or list of verbs.
    const what = own ? `${shown(own)}  (${cs.map(c => c.verb).join(', ')})` : cs.length === 1 ? `${pad(cs[0].verb, 10)}${cs[0].summary}` : `${cs.map(c => c.verb).join(', ')}`
    return `  ${pad(`pj-${p}`, width)}${what}${t.length ? `  [${t.join(', ')}]` : ''}`
  })
  return [
    'Project commands (agdev pj-<project id> <verb>)',
    ...(lines.length ? lines : ['  no project declares commands yet']),
    ...sourceLine(r).map(l => `  ${l}`),
    '',
    'Find an operation: agdev commands --search <words>',
    'See one project:   agdev pj-<project id> --help',
    'Run one: agdev pj-<project id> <verb> [--json]',
  ].join('\n')
}

// agdev commands [--search <words>] [--json]
export async function commandsMain(args: string[]): Promise<number> {
  let asJson = false, search: string | null = null, capability: string | null = null, project: string | null = null
  const words: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--json') asJson = true
    else if (a === '--capability' || a === '--project') { if (args[i + 1] === undefined) return usage(`${a} needs a value`, 'agdev commands --help'); if (a === '--capability') capability = args[++i]; else project = args[++i] }
    else if (a === '-h' || a === '--help' || a === 'help') { console.log(COMMANDS_HELP); return 0 }
    else if (a === '--search') { if (args[i + 1] === undefined) return usage('--search needs words', 'agdev commands --help'); search = args[++i] }
    else if (a.startsWith('--search=')) search = a.slice('--search='.length)
    else if (a.startsWith('-')) return usage(`unknown option "${a}"`, 'agdev commands --help')
    else words.push(a)
  }
  if (words.length) search = [search, ...words].filter(Boolean).join(' ')
  const r = await lookup()
  if (!r.ok) return errOut(asJson, r)
  let found = search ? searchCommands(r.doc.commands, search, helpOf(r)) : r.doc.commands
  // p9: machine lookup: exact project and capability; `match` is the one callable operation, or null with why.
  if (project !== null) found = found.filter(c => c.project === project)
  let match: { command: CommandView | null; why: string | null } | undefined
  if (capability !== null) {
    found = found.filter(c => c.capability === capability)
    const callable = found.filter(c => !notCallable(r, c))
    match = callable.length === 1 ? { command: callable[0], why: null } : { command: null, why: !found.length ? `no${project ? ` ${project}` : ''} operation declares capability ${capability}` : callable.length > 1 ? `${callable.length} callable operations declare ${capability}: name the project` : `${found.map(c => `${c.usage}: ${notCallable(r, c)!.error}`).join('; ')}` }
  }
  const ws = (search ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const diagnostics = r.doc.diagnostics.filter(d => !ws.length || found.some(c => c.project === d.project) || ws.every(w => `${d.project} ${d.service ?? ''} ${d.verb ?? ''}`.toLowerCase().includes(w)))
  const projectHelp = Object.fromEntries(Object.entries(helpOf(r)).filter(([p]) => found.some(c => c.project === p)))
  if (asJson) { json({ ok: true, ...meta(r), search, ...(capability !== null ? { capability, project, match } : {}), commands: found.map(c => ({ ...c, callable: !notCallable(r, c) })), diagnostics, projectHelp }); return capability !== null && !match?.command ? 1 : 0 }
  const width = Math.max(20, ...found.map(c => c.usage.length + 2))
  console.log([
    ...(found.length ? found.map(c => `${pad(c.usage, width)}${c.summary}  (${c.project}/${c.service})${tags(c)}`) : [search ? `No command matches "${search}".` : 'No project declares commands yet.']),
    ...sourceLine(r),
    ...problemLines(diagnostics, d => `  ${d.project}${d.service ? `/${d.service}` : ''}${d.verb ? ` ${d.verb}` : ''}: ${d.code}: ${d.message}`),
    '',
    'Details: agdev pj-<project id> <verb> --help. Run: agdev pj-<project id> <verb> [--json].',
  ].join('\n'))
  return 0
}

// agdev pj-<id> [--help|-h|help] [--json]          the project's commands
// agdev pj-<id> help <verb> | <verb> --help [--json]  one command
// agdev pj-<id> <verb> [--json]                      run it (p3: version-1 reads)
// The arguments are checked before anything is asked; help never calls a provider.
type Parsed = { kind: 'project' } | { kind: 'help'; verb: string } | { kind: 'call'; verb: string; rest: string[] }
// --json and --help are the client's anywhere before "--"; everything after the verb is the command's (bound by its declaration).
function parseProjectArgs(args: string[]): { asJson: boolean; parsed?: Parsed; error?: string } {
  let asJson = false, help = false, literal = false
  const pos: string[] = []
  for (const a of args) {
    if (literal) pos.push(a)
    else if (a === '--') { literal = true; pos.push(a) }
    else if (a === '--json') asJson = true
    else if (a === '-h' || a === '--help') help = true
    else pos.push(a)
  }
  if (pos[0] === 'help') {
    if (pos.length === 1) return { asJson, parsed: { kind: 'project' } }
    if (pos.length === 2) return { asJson, parsed: { kind: 'help', verb: pos[1] } }
    return { asJson, error: `unexpected argument "${pos[2]}"` }
  }
  if (!pos.length) return { asJson, parsed: { kind: 'project' } }
  if (pos[0].startsWith('-')) return { asJson, error: `unknown option "${pos[0]}" before the verb (a project takes --json and --help)` }
  return { asJson, parsed: help ? { kind: 'help', verb: pos[0] } : { kind: 'call', verb: pos[0], rest: pos.slice(1) } }
}
const fail = (asJson: boolean, code: string, error: string, exit: number, extra: Record<string, unknown> = {}): number => {
  if (asJson) json({ ok: false, code, error, ...extra })
  else console.error(`agdev: ${error}`)
  return exit
}

// Why a described command cannot be called now, or null when it can (Step 1 of p3).
export function notCallable(r: Found, c: CommandView): { code: string; error: string } | null {
  if (r.source !== 'live') return { code: 'command-unavailable', error: `${c.usage} is shown from a cached reading (${r.note ?? 'the coordinator could not be asked'}); it is run only from a live view` }
  if (c.freshness !== 'current') return { code: 'command-unavailable', error: `the declaration of ${c.usage} is stale (${c.stale ? STALE_TEXT[c.stale] : 'unknown'}); it is not run until it is read again` }
  const v1ok = c.version === 1 && c.method === 'GET' && c.input === 'none' && c.effect === 'read'
  const v2ok = c.version === 2 && !!c.digest && INVOCATION.inputs.includes(c.input) && (!c.evidence || INVOCATION.evidence.includes(c.evidence))
  if (!v1ok && !v2ok) return { code: 'command-unsupported', error: `${c.usage} is a version ${c.version} ${c.method} with input ${c.input} and effect ${c.effect}${c.evidence ? ` and evidence ${c.evidence}` : ''}; this client runs versions ${INVOCATION.versions.join(', ')} with inputs ${INVOCATION.inputs.join(', ')}` }
  const bad = commandPathProblem(c.path)
  if (bad) return { code: 'command-unsupported', error: `${c.usage}: its path ${bad}` }
  if (c.service_status === 'behind') return { code: 'command-unavailable', error: `${c.project}/${c.service} on ${c.node}: its node has not yet reconciled to the declared commit; try again in about a minute` }
  if (c.service_status !== 'running') return { code: 'command-unavailable', error: `${c.project}/${c.service}${c.node ? ` on ${c.node}` : ''} is ${c.service_status}${c.reason ? `: ${c.reason}` : ''}` }
  if (c.service_origin === undefined) return { code: 'command-unavailable', error: 'the coordinator is of an earlier release and gives no service address; it describes commands only' }
  if (!c.service_origin) return { code: 'command-unavailable', error: `no single current address is known for ${c.project}/${c.service}` }
  return null
}

export async function projectMain(namespace: string, args: string[]): Promise<number> {
  const id = namespace.slice(3)
  const { asJson, parsed, error } = parseProjectArgs(args)
  if (!ID_PATTERN.test(id)) return asJson ? fail(true, 'usage', `"${namespace}" is not pj-<project id>`, 2) : usage(`"${namespace}" is not pj-<project id> (a project id matches ${ID_PATTERN.source})`)
  if (!parsed) return asJson ? fail(true, 'usage', error!, 2) : usage(error!, `agdev ${namespace} --help`)
  const r = await lookup()
  if (!r.ok) return errOut(asJson, r)
  if (!r.doc.projects.includes(id)) return fail(asJson, 'unknown-project', `no registered project "${id}" on this installation (see: agdev commands)`, 2)
  const mine = r.doc.commands.filter(c => c.project === id)
  const diags = r.doc.diagnostics.filter(d => d.project === id)
  const ph = projectHelpOf(r, id)
  if (parsed.kind === 'project') {
    if (asJson) { json({ ok: true, ...meta(r), project: id, namespace, help: ph, commands: mine, diagnostics: diags }); return 0 }
    const width = Math.max(12, ...mine.map(c => c.verb.length + 2))
    const services = [...new Set(mine.map(c => c.service))]
    console.log([
      `agdev ${namespace} — commands of project ${id}${r.doc.pending.includes(id) ? ' (not read yet)' : ''}`,
      ...(ph?.summary ? ['', ...block(ph.summary, '  ')] : []),
      ...(ph?.description ? ['', ...block(ph.description, '  ')] : []),
      '',
      ...(mine.length ? [`Usage: agdev ${namespace} <verb> [--json]        agdev ${namespace} <verb> --help`, '', ...mine.map(c => `  ${pad(c.verb, width)}${c.summary}${tags(c)}`)] : [`${id} declares no commands.`]),
      ...(services.length ? ['', 'Services', ...services.map(s => { const c = mine.find(x => x.service === s)!; return `  ${id}/${s}: ${c.service_status}${c.node ? ` on ${c.node}` : ''}${c.reason ? ` — ${c.reason}` : ''}` })] : []),
      ...(mine.length || ph ? (() => { const s = mine[0] ?? ph!; return [`  declared in ${id}'s project.yaml at ${s.source.commit?.slice(0, 10) ?? '?'}${s.freshness === 'stale' ? ` (stale: ${STALE_TEXT[s.stale!]})` : ''}`] })() : []),
      ...problemLines(diags, d => { const at = [d.service, d.verb].filter(Boolean).join(' '); return `  ${at ? `${at}: ` : ''}${d.code}: ${d.message}` }),
      ...sourceLine(r),
    ].join('\n'))
    return 0
  }
  const hits = mine.filter(x => x.verb === parsed.verb)
  if (hits.length !== 1) {
    const conflict = diags.filter(d => d.verb === parsed.verb)
    if (conflict.length) return fail(asJson, 'command-conflict', `${id} declares "${parsed.verb}" in a way that was left out: ${conflict.map(d => `${d.service ?? ''} ${d.code}: ${d.message}`).join('; ')}`, 1, { diagnostics: conflict })
    return fail(asJson, 'unknown-command', `${id} has no command "${parsed.verb}"${mine.length ? ` (it has: ${mine.map(x => x.verb).join(', ')})` : ''}`, 2)
  }
  const c = hits[0]
  const why = notCallable(r, c)
  if (parsed.kind === 'help') {
    if (asJson) { json({ ok: true, ...meta(r), command: c, callable: !why, ...(why ? { why: why.error } : {}), projectHelp: ph }); return 0 }
    const h = c.help
    console.log([
      `${c.usage} [--json]`,
      '',
      `  ${c.summary}`,
      ...(c.args?.length ? ['', '  Arguments', ...c.args.map(a => `    ${pad(a.position !== undefined ? `<${a.name}>` : `--${a.name}`, 16)}${a.type}${a.required ? ', required' : ''}${a.repeat ? ', repeatable' : ''}${a.summary ? `  ${shown(a.summary)}` : ''}`)] : []),
      ...(h?.description ? ['', ...block(h.description, '  ')] : []),
      '',
      `  provider:   ${c.project}/${c.service}${c.node ? ` on ${c.node}` : ''}: ${c.service_status}${c.reason ? ` — ${c.reason}` : ''}`,
      `  request:    ${c.method} ${c.path}${c.service_origin ? ` on ${c.service_origin}` : ''} (contract version ${c.version}), sent from this machine`,
      `  input:      ${c.input}    effect: ${c.effect}${c.capability ? `    capability: ${c.capability}` : ''}${c.evidence ? `    evidence: ${c.evidence}` : ''}`,
      ...(c.effect === 'write' ? ['  authority:  a grant from this installation\'s coordinator (outside a run: the local operator on its host; in a run: the running attempt)'] : []),
      ...(c.input === 'upload' ? ['  transfer:   the named file or folder is read on this machine and sent in checksummed chunks; nothing else is read'] : c.input === 'download' ? ['  transfer:   the files are verified and placed into a new folder on this machine; an existing path is never touched'] : []),
      `  declared:   ${c.project}'s project.yaml at ${c.source.commit?.slice(0, 10) ?? '?'}${c.freshness === 'stale' ? ` (stale: ${STALE_TEXT[c.stale!]})` : ''}`,
      `  now:        ${why ? `not callable — ${why.error}` : 'callable'}`,
      ...(h?.examples?.length ? ['', '  Examples', ...h.examples.map(x => `    ${shown(x)}`)] : []),
      ...(h?.output ? ['', '  Result', ...block(h.output, '    ')] : []),
      ...(h?.notes ? ['', '  Notes', ...block(h.notes, '    ')] : []),
      '',
      `  Output: the provider's JSON; with --json one object {"ok": true, "result": …} or {"ok": false, "code", "error"}${c.version >= 2 ? ' (with "retryable" and a safe receipt or session where one exists)' : ''}.`,
      ...sourceLine(r),
    ].join('\n'))
    return 0
  }
  const who = { command: { project: c.project, service: c.service, verb: c.verb } }
  if (c.version >= 2) {
    // p9: arguments are bound before anything is asked; a usage problem is exit 2.
    const t = await import('./transfer.ts')
    try { t.bindArgs(c, parsed.rest) } catch (e) { if (e instanceof t.CommandFailure) return asJson ? fail(true, e.code, e.message, e.exit, who) : usage(e.message, `agdev ${namespace} ${c.verb} --help`); throw e }
    if (why) return fail(asJson, why.code, why.error, 1, who)
    try {
      const result = await t.invoke(c, parsed.rest)
      const failed = t.failedCheck(result)
      if (asJson) json({ ok: true, result, ...(failed ? { failed: true } : {}) })
      else console.log((await import('./invoke.ts')).renderValue(result))
      return failed ? 1 : 0
    } catch (e) {
      if (e instanceof t.CommandFailure) return fail(asJson, e.code, e.message, e.exit, { ...who, ...e.extra })
      throw e
    }
  }
  if (parsed.rest.length) return asJson ? fail(true, 'usage', `unexpected argument "${parsed.rest[0]}" (version-1 commands take no input)`, 2) : usage(`unexpected argument "${parsed.rest[0]}" (version-1 commands take no input)`, `agdev ${namespace} ${c.verb} --help`)
  if (why) return fail(asJson, why.code, why.error, 1, who)
  const { readCommand, renderValue } = await import('./invoke.ts')
  const got = await readCommand(c.service_origin!, c.path)
  if (!got.ok) return fail(asJson, got.code, got.error, 1, { command: { project: c.project, service: c.service, verb: c.verb }, ...(got.status ? { status: got.status } : {}) })
  if (asJson) json({ ok: true, result: got.result })
  else console.log(renderValue(got.result))
  return 0
}

export const COMMANDS_HELP = `agdev commands [--search <words>] [--project <id>] [--capability <name>] [--json]

Machine lookup (p9): --project and --capability compare exactly; with --capability
the JSON answer has match: {command, why} and the exit is 1 unless exactly one
callable operation matches. Version-2 commands take typed arguments (see their
--help) and may write (with a grant from the coordinator) or transfer files.

Lists the commands projects declare (docs/services.md *Commands*), sorted by
project and verb, from the coordinator's last read of their project.yaml.
--search keeps those whose project, service, verb, summary, description or
project summary and description contain every word (case-insensitive); no
match is an empty list, not an error. Listing never calls a provider.

Each command shows its usage, summary, provider (project/service) and, when
the provider is not running or the declaration is stale, a tag. Then:

  agdev pj-<project> <verb> --help    what it does, and whether it can be called now
  agdev pj-<project> <verb> [--json]  call it from this machine (version-1 reads)

--json writes one document: {"ok": true, "source": "live"|"cached",
"instance", "at", "desiredAt", "complete", "pending", "invocationSupported":
true, "search", "commands": [...], "diagnostics": [...], "projectHelp": {...}}:
a command's own help is its "help" ({description, examples, output, notes}),
a project's overview is projectHelp[<id>] ({summary, description, source,
freshness, stale}); both are plain text written by the project, never run.
Diagnostics with a code "help-…" ignore only that help. invocationSupported
says this client can call version-1 reads; whether one command can be called
now is its own (service_origin present; agdev pj-<p> <verb> --help says why
not). A failure is {"ok": false, "code": "discovery-unavailable" |
"wrong-instance", "error"} (exit 1, or 3 for another installation's data).
On the coordinator's host a service that cannot be asked gives the last
recorded declarations with "source": "cached" and service_status "unknown"
(described, never called); a worker keeps no copy.`
