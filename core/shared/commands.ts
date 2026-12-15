// Project commands (agdev_core_redesign p2, docs/services.md *Commands*): a
// service of a project may describe operations that `agdev pj-<project> <verb>`
// names. The declaration sits under the service in the committed project.yaml:
//
//   services:
//     expo:
//       port: 8797
//       cli:
//         version: 1
//         commands:
//           expos:
//             summary: List exhibitions and their review state
//             get: /api/expos
//
// Browser-safe: no Node modules. The reader never throws; what it cannot
// accept becomes a diagnostic and only that entry is left out. Nothing here
// makes the service itself invalid: a typo in `cli` never stops a process.
import { SERVICE_ID, type Project } from './model.ts'
import { canonicalJson, sha256Plain } from './canonical.ts'
import type { DesiredFile, ServiceView } from './services.ts'

export const CLI_VERSIONS = [1, 2] as const
export const COMMANDS_SCHEMA = 'ag.agdev-commands.v1'
export const RESERVED_VERBS = ['help']
// p9: names a v2 argument may not take: the client's own options.
export const RESERVED_ARGS = ['help', 'json', 'h']
const SUMMARY_MAX = 160
const OP_FIELDS = ['summary', 'get']
const OP_FIELDS_V2 = ['summary', 'get', 'post', 'input', 'effect', 'args', 'capability', 'evidence']
const ARG_FIELDS = ['type', 'position', 'required', 'repeat', 'summary']
const BLOCK_FIELDS = ['version', 'commands']
export const ARG_TYPES = ['text', 'integer', 'flag', 'local-source', 'local-destination'] as const
export const INPUTS = ['none', 'json', 'upload', 'download'] as const
export const EFFECTS = ['read', 'write'] as const
// better_curator p3: run-output-lookup-v1 — a json operation's run selector (--project, --run[, --output]) is joined
// to the coordinator's run evidence (server/outputEvidence.ts), given to the provider as `runEvidence`.
export const EVIDENCE = ['run-output-v1', 'run-output-lookup-v1'] as const
export const ARGS_MAX = 32
const ARG_NAME = /^[a-z][a-z0-9-]{0,39}$/
// A stable machine name of what an operation does, independent of its verb: `artifact.submit.v1`.
export const CAPABILITY = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*\.v[1-9][0-9]*$/
export type ArgType = typeof ARG_TYPES[number]
export type CommandInput = typeof INPUTS[number]
export type CommandEffect = typeof EFFECTS[number]
// p9: one typed argument of a version-2 operation. Positionals by `position` (0, 1, …), the others as --<name>.
export interface CommandArg { name: string; type: ArgType; position?: number; required: boolean; repeat: boolean; summary?: string }

// One accepted command: everything a client needs to name, describe and call it.
export interface CommandDecl {
  project: string
  service: string
  verb: string
  summary: string
  version: number
  method: 'GET' | 'POST'
  path: string // a fixed same-origin path on the service's port
  input: CommandInput
  effect: CommandEffect
  // p9, version 2 only: typed arguments (positionals in order, then named by name), a machine capability, the
  // opt-in evidence adapter, and the digest of the executable declaration the provider must confirm.
  args?: CommandArg[]
  capability?: string
  evidence?: typeof EVIDENCE[number]
  digest?: string
}
// Stable reason codes; `message` is written here, never copied from elsewhere.
// `cli-*`: the operation is left out. `help-*` (p8): only that help is ignored; the command stays callable.
export type CommandDiagnosticCode = 'cli-shape' | 'cli-version' | 'cli-field' | 'cli-port' | 'cli-verb' | 'cli-operation' | 'cli-summary' | 'cli-path' | 'cli-conflict'
  | 'cli-args' | 'cli-capability'
  | 'help-shape' | 'help-field' | 'help-text' | 'help-verb' | 'help-size'
export interface CommandDiagnostic { project: string; service?: string; verb?: string; field: string; code: CommandDiagnosticCode; message: string }

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const SEGMENT = /^[A-Za-z0-9._~-]+$/

// Why `path` is not a fixed same-origin path of literal segments, or null.
export function commandPathProblem(path: unknown): string | null {
  if (typeof path !== 'string' || !path) return 'expected a path such as /api/items'
  if (CONTROL.test(path)) return 'holds a control character'
  if (!path.startsWith('/') || path.startsWith('//')) return 'must start with a single "/" (a path on the service, not another origin)'
  if (/[?#]/.test(path)) return 'holds a query or fragment; only a fixed path is accepted'
  if (path === '/') return null
  const segs = path.slice(1).replace(/\/$/, '').split('/')
  for (const s of segs) {
    if (!s) return 'has an empty segment ("//")'
    if (s === '.' || s === '..') return 'holds "." or ".." segments'
    if (!SEGMENT.test(s)) return `segment "${s}" is not literal (letters, digits, ".", "_", "~", "-" only; no substitutions or escapes)`
  }
  return null
}

// The commands one project declares, and what was left out and why. `raw` is each service's `cli` value as written.
export function readProjectCommands(projectId: string, services: { id: string; port: number | null; cli?: unknown }[]): { commands: CommandDecl[]; diagnostics: CommandDiagnostic[] } {
  const diagnostics: CommandDiagnostic[] = []
  const found: CommandDecl[] = []
  for (const sv of services) {
    if (sv.cli === undefined || sv.cli === null) continue
    const at = `services.${sv.id}.cli`
    const diag = (code: CommandDiagnosticCode, field: string, message: string, verb?: string) =>
      diagnostics.push({ project: projectId, service: sv.id, ...(verb ? { verb } : {}), field, code, message })
    const cli = sv.cli
    if (!isRecord(cli)) { diag('cli-shape', at, 'expected a mapping with version and commands'); continue }
    if (!CLI_VERSIONS.includes(cli.version as 1)) { diag('cli-version', `${at}.version`, `version ${JSON.stringify(cli.version ?? null)} is not supported (supported: ${CLI_VERSIONS.join(', ')}); the block is ignored`); continue }
    for (const k of Object.keys(cli)) if (!BLOCK_FIELDS.includes(k)) diag('cli-field', `${at}.${k}`, `"${k}" is not a field of cli (version, commands); it is ignored`)
    if (sv.port === null) { diag('cli-port', at, 'the service declares no port, so its commands have nowhere to be answered; they are ignored'); continue }
    if (!isRecord(cli.commands)) { diag('cli-shape', `${at}.commands`, 'expected a mapping of verb to operation'); continue }
    for (const [verb, op] of Object.entries(cli.commands)) {
      const p = `${at}.commands.${verb}`
      if (!SERVICE_ID.test(verb)) { diag('cli-verb', p, `verb "${verb}" must match ${SERVICE_ID.source}`, verb); continue }
      if (RESERVED_VERBS.includes(verb)) { diag('cli-verb', p, `verb "${verb}" is reserved`, verb); continue }
      if (!isRecord(op)) { diag('cli-operation', p, 'expected a mapping with summary and get', verb); continue }
      const v2 = cli.version === 2
      const fields = v2 ? OP_FIELDS_V2 : OP_FIELDS
      const extra = Object.keys(op).filter(k => !fields.includes(k))
      if (extra.length) { diag('cli-field', `${p}.${extra[0]}`, `${extra.map(k => `"${k}"`).join(', ')} ${extra.length === 1 ? 'is not a field' : 'are not fields'} of a version-${cli.version} operation (${fields.join(', ')}); the operation is ignored`, verb); continue }
      const summary = op.summary
      if (typeof summary !== 'string' || !summary.trim()) { diag('cli-summary', `${p}.summary`, 'a one-line summary is required', verb); continue }
      if (CONTROL.test(summary) || summary.length > SUMMARY_MAX) { diag('cli-summary', `${p}.summary`, `the summary must be one line of printable text, at most ${SUMMARY_MAX} characters`, verb); continue }
      if (!v2) {
        if (op.get === undefined) { diag('cli-operation', p, 'the operation names no request (get: /path)', verb); continue }
        const bad = commandPathProblem(op.get)
        if (bad) { diag('cli-path', `${p}.get`, `get ${bad}`, verb); continue }
        found.push({ project: projectId, service: sv.id, verb, summary: summary.trim(), version: 1, method: 'GET', path: op.get as string, input: 'none', effect: 'read' })
        continue
      }
      const r = readV2Operation(op, p)
      if ('code' in r) { diag(r.code, r.field, r.message, verb); continue }
      const decl: CommandDecl = { project: projectId, service: sv.id, verb, summary: summary.trim(), version: 2, ...r }
      decl.digest = declarationDigest(decl)
      found.push(decl)
    }
  }
  // One verb, one service: two services of the project claiming it make it ambiguous; both are reported, neither kept.
  const by = new Map<string, CommandDecl[]>()
  for (const c of found) by.set(c.verb, [...(by.get(c.verb) ?? []), c])
  const commands: CommandDecl[] = []
  for (const [verb, list] of by) {
    if (list.length === 1) { commands.push(list[0]); continue }
    const names = list.map(c => c.service).join(', ')
    for (const c of list) diagnostics.push({ project: projectId, service: c.service, verb, field: `services.${c.service}.cli.commands.${verb}`, code: 'cli-conflict', message: `verb "${verb}" is declared by several services (${names}); it is left out until one of them withdraws it` })
  }
  // p9: one capability, one operation per project: a machine lookup needs exactly one match.
  const byCap = new Map<string, CommandDecl[]>()
  for (const c of commands) if (c.capability) byCap.set(c.capability, [...(byCap.get(c.capability) ?? []), c])
  for (const [cap, list] of byCap) {
    if (list.length < 2) continue
    for (const c of list) {
      commands.splice(commands.indexOf(c), 1)
      diagnostics.push({ project: projectId, service: c.service, verb: c.verb, field: `services.${c.service}.cli.commands.${c.verb}.capability`, code: 'cli-capability', message: `capability "${cap}" is declared by several operations (${list.map(x => x.verb).join(', ')}); they are left out until one capability names one operation` })
    }
  }
  commands.sort((a, b) => (a.verb < b.verb ? -1 : a.verb > b.verb ? 1 : 0))
  return { commands, diagnostics }
}

type V2Fields = Pick<CommandDecl, 'method' | 'path' | 'input' | 'effect' | 'args' | 'capability' | 'evidence'>
type V2Problem = { code: CommandDiagnosticCode; field: string; message: string }
// One version-2 operation (p9): `get: /path` (no input, a read, no arguments) or `post: /path` with input, effect and
// typed arguments. Every check names the field; the operation is accepted whole or not at all.
function readV2Operation(op: Record<string, unknown>, p: string): V2Fields | V2Problem {
  const no = (code: CommandDiagnosticCode, field: string, message: string): V2Problem => ({ code, field, message })
  if ((op.get === undefined) === (op.post === undefined)) return no('cli-operation', p, 'a version-2 operation names exactly one request: get: /path or post: /path')
  const method = op.get !== undefined ? 'GET' : 'POST'
  const path = (op.get ?? op.post) as unknown
  const bad = commandPathProblem(path)
  if (bad) return no('cli-path', `${p}.${method.toLowerCase()}`, `${method.toLowerCase()} ${bad}`)
  let capability: string | undefined
  if (op.capability !== undefined && op.capability !== null) {
    if (typeof op.capability !== 'string' || !CAPABILITY.test(op.capability)) return no('cli-capability', `${p}.capability`, 'a capability is a dotted lower-case name ending in a revision, such as artifact.submit.v1')
    capability = op.capability
  }
  if (method === 'GET') {
    for (const k of ['input', 'effect', 'args', 'evidence'] as const) if (op[k] !== undefined && op[k] !== null && !(k === 'input' && op[k] === 'none') && !(k === 'effect' && op[k] === 'read'))
      return no('cli-operation', `${p}.${k}`, `a get operation is a read without input or arguments; ${k} does not belong to it (use post)`)
    return { method, path: path as string, input: 'none', effect: 'read', ...(capability ? { capability } : {}) }
  }
  const input = op.input, effect = op.effect
  if (!(INPUTS as readonly unknown[]).includes(input) || input === 'none') return no('cli-operation', `${p}.input`, 'a post operation names its input: json, upload or download')
  if (!(EFFECTS as readonly unknown[]).includes(effect)) return no('cli-operation', `${p}.effect`, 'a post operation names its effect: read or write (anything that changes the provider\'s state, a job or a record included, is a write)')
  if (input === 'upload' && effect !== 'write') return no('cli-operation', `${p}.effect`, 'an upload is a write')
  if (input === 'download' && effect !== 'read') return no('cli-operation', `${p}.effect`, 'a download is a read')
  let evidence: CommandDecl['evidence']
  if (op.evidence !== undefined && op.evidence !== null) {
    if (!(EVIDENCE as readonly unknown[]).includes(op.evidence)) return no('cli-operation', `${p}.evidence`, `evidence ${JSON.stringify(op.evidence)} is not supported (supported: ${EVIDENCE.join(', ')})`)
    if (op.evidence === 'run-output-v1' && input !== 'upload') return no('cli-operation', `${p}.evidence`, 'run-output-v1 records an upload as a run output; it needs input: upload')
    if (op.evidence === 'run-output-lookup-v1') {
      if (input !== 'json') return no('cli-operation', `${p}.evidence`, 'run-output-lookup-v1 joins a run selector to run evidence; it needs input: json')
      const names = new Set(Array.isArray(op.args) ? [] : Object.keys((op.args ?? {}) as Record<string, unknown>))
      if (!names.has('project') || !names.has('run')) return no('cli-operation', `${p}.evidence`, 'run-output-lookup-v1 needs the arguments project and run (and output to select one)')
    }
    evidence = op.evidence as CommandDecl['evidence']
  }
  const args = readArgs(op.args, `${p}.args`, input as CommandInput)
  if ('code' in args) return args
  return { method, path: path as string, input: input as CommandInput, effect: effect as CommandEffect, args, ...(capability ? { capability } : {}), ...(evidence ? { evidence } : {}) }
}

function readArgs(raw: unknown, at: string, input: CommandInput): CommandArg[] | V2Problem {
  const no = (field: string, message: string): V2Problem => ({ code: 'cli-args', field, message })
  if (raw === undefined || raw === null) raw = {}
  if (!isRecord(raw)) return no(at, 'expected a mapping of argument name to {type, position, required, repeat, summary}')
  const entries = Object.entries(raw)
  if (entries.length > ARGS_MAX) return no(at, `at most ${ARGS_MAX} arguments`)
  const out: CommandArg[] = []
  for (const [name, a] of entries) {
    const f = `${at}.${name}`
    if (!ARG_NAME.test(name)) return no(f, `argument "${name}" must match ${ARG_NAME.source}`)
    if (RESERVED_ARGS.includes(name)) return no(f, `argument "${name}" is reserved (--help, --json)`)
    if (!isRecord(a)) return no(f, 'expected a mapping with at least type')
    const extra = Object.keys(a).filter(k => !ARG_FIELDS.includes(k))
    if (extra.length) return no(`${f}.${extra[0]}`, `"${extra[0]}" is not a field of an argument (${ARG_FIELDS.join(', ')})`)
    if (!(ARG_TYPES as readonly unknown[]).includes(a.type)) return no(`${f}.type`, `type must be one of ${ARG_TYPES.join(', ')}`)
    const type = a.type as ArgType
    for (const k of ['required', 'repeat'] as const) if (a[k] !== undefined && typeof a[k] !== 'boolean') return no(`${f}.${k}`, `${k} is true or false`)
    if (a.position !== undefined && (!Number.isInteger(a.position) || (a.position as number) < 0 || (a.position as number) >= ARGS_MAX)) return no(`${f}.position`, 'position is 0, 1, 2 …')
    let summary: string | undefined
    if (a.summary !== undefined && a.summary !== null) { if (typeof a.summary !== 'string' || CONTROL.test(a.summary) || a.summary.length > SUMMARY_MAX) return no(`${f}.summary`, `one line, at most ${SUMMARY_MAX} characters`); summary = a.summary.trim() }
    const arg: CommandArg = { name, type, required: a.required === true, repeat: a.repeat === true, ...(a.position !== undefined ? { position: a.position as number } : {}), ...(summary ? { summary } : {}) }
    if (type === 'flag' && (arg.position !== undefined || arg.required || arg.repeat)) return no(f, 'a flag is named, optional and given once')
    if ((type === 'local-source' || type === 'local-destination') && arg.repeat) return no(f, `a ${type} is given once`)
    if (type === 'local-source' && input !== 'upload') return no(f, 'a local-source is read only by an upload operation')
    if (type === 'local-destination' && input !== 'download') return no(f, 'a local-destination is written only by a download operation')
    if ((type === 'local-source' || type === 'local-destination') && !arg.required) return no(f, `a ${type} is required`)
    out.push(arg)
  }
  const pos = out.filter(x => x.position !== undefined).sort((x, y) => x.position! - y.position!)
  for (let i = 0; i < pos.length; i++) {
    if (pos[i].position !== i) return no(`${at}.${pos[i].name}.position`, `positions are 0, 1, 2 … without gaps or repeats (found ${pos.map(x => x.position).join(', ')})`)
    if (pos[i].required && i > 0 && !pos[i - 1].required) return no(`${at}.${pos[i].name}.required`, 'a required positional cannot follow an optional one')
    if (pos[i].repeat && i !== pos.length - 1) return no(`${at}.${pos[i].name}.repeat`, 'only the last positional may repeat')
  }
  if (input === 'upload' && out.filter(x => x.type === 'local-source').length !== 1) return no(at, 'an upload takes exactly one local-source argument')
  if (input === 'download' && out.filter(x => x.type === 'local-destination').length !== 1) return no(at, 'a download takes exactly one local-destination argument')
  if (out.filter(x => x.type === 'local-source' || x.type === 'local-destination').length > 1) return no(at, 'one local path argument per operation')
  const named = out.filter(x => x.position === undefined).sort((x, y) => (x.name < y.name ? -1 : 1))
  return [...pos, ...named]
}

// p9: the digest of what a client executes: request, input, effect, capability, evidence and the arguments' names,
// types, positions and cardinality. Words (summaries, help) are not part of it. The provider is given the same
// digests at its start and confirms them; a declaration that changed under a running process is refused.
export const DECLARATION_KIND = 'ag.agdev-command-declaration.v2'
export function declarationDigest(c: Pick<CommandDecl, 'project' | 'service' | 'verb' | 'method' | 'path' | 'input' | 'effect' | 'args' | 'capability' | 'evidence'>): string {
  const body = {
    kind: DECLARATION_KIND, project: c.project, service: c.service, verb: c.verb, method: c.method, path: c.path, input: c.input, effect: c.effect,
    capability: c.capability ?? null, evidence: c.evidence ?? null,
    args: (c.args ?? []).map(a => ({ name: a.name, type: a.type, position: a.position ?? null, required: a.required, repeat: a.repeat })),
  }
  return `sha256:${sha256Plain(new TextEncoder().encode(canonicalJson(body)))}`
}
// p9: the digests a service's process is given at start (AGDEV_SERVICE_COMMANDS): verb → digest, its v2 operations only.
export function serviceDigests(commands: CommandDecl[], service: string): Record<string, string> {
  return Object.fromEntries(commands.filter(c => c.service === service && c.digest).map(c => [c.verb, c.digest!]))
}
// p9: usage derived from the accepted arguments: `agdev pj-curator search <text> [--project <text>] [--limit <integer>]`.
export function argsUsage(c: Pick<CommandDecl, 'project' | 'verb' | 'args'>): string {
  const parts = [commandUsage(c)]
  for (const a of c.args ?? []) {
    const v = a.type === 'flag' ? '' : `<${a.type === 'local-source' ? 'path' : a.type === 'local-destination' ? 'new-dir' : a.type === 'integer' ? 'n' : a.name}>`
    const one = a.position !== undefined ? v || `<${a.name}>` : `--${a.name}${v ? ` ${v}` : ''}`
    const rep = a.repeat ? `${one}...` : one
    parts.push(a.required ? rep : `[${rep}]`)
  }
  return parts.join(' ')
}
// ---- the project's own help (agdev_core_redesign p8) ----------------------------------------
//
// An optional top-level `cli` block of project.yaml: the project's overview and, per accepted verb, what the
// operation is for, examples, its result and caveats. Plain text, shown as data: never run, never a request.
// Usage, service, method, input, effect, provenance and availability stay the core's. Help alone never adds a
// command: help for a verb no service of this project accepts is reported and left out.
//
//   cli:
//     summary: Inspect the project's task queue.          one line, at most HELP_LIMITS.summary
//     description: |                                       plain text, may span lines
//       Use these commands to see which tasks are waiting.
//     help:
//       todos:
//         description: List tasks in the queue, oldest first.
//         examples: [agdev pj-signaller todos --json]      one line each
//         output: The result is an object with a todos array.
//         notes: This command lists tasks across statuses.
export const HELP_LIMITS = { summary: SUMMARY_MAX, text: 2000, lines: 40, examples: 8, example: 200, total: 16000 } as const
export interface CommandHelp { description?: string; examples?: string[]; output?: string; notes?: string }
export interface ProjectHelp { summary?: string; description?: string; commands: Record<string, CommandHelp> }
const PROJECT_HELP_FIELDS = ['summary', 'description', 'help']
const COMMAND_HELP_FIELDS = ['description', 'examples', 'output', 'notes']
// Terminal and layout controls a help text may not hold (a line break is allowed in multiline text, nothing else).
// eslint-disable-next-line no-control-regex
const HELP_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/
// Why `v` is not acceptable help text, or null. Multiline text: lines joined by "\n", trailing space trimmed.
function helpTextProblem(v: unknown, multiline: boolean, max: number): string | null {
  if (typeof v !== 'string' || !v.trim()) return 'expected text'
  if (!multiline && /\n/.test(v.trim())) return 'must be one line'
  if (HELP_CONTROL.test(v)) return 'holds a control character (only plain text and line breaks are accepted)'
  if (v.length > max) return `is longer than ${max} characters`
  if (multiline && v.trim().split('\n').length > HELP_LIMITS.lines) return `has more than ${HELP_LIMITS.lines} lines`
  return null
}
const cleanText = (v: string) => v.split('\n').map(l => l.replace(/\s+$/, '')).join('\n').replace(/^\n+|\n+$/g, '')
const helpSize = (h: ProjectHelp) => JSON.stringify(h).length

// The project's help for its accepted verbs, and what was ignored and why. Never removes or changes a command.
export function readProjectHelp(projectId: string, raw: unknown, accepted: string[], rejected: string[] = []): { help: ProjectHelp | null; diagnostics: CommandDiagnostic[] } {
  const diagnostics: CommandDiagnostic[] = []
  if (raw === undefined || raw === null) return { help: null, diagnostics }
  const diag = (code: CommandDiagnosticCode, field: string, message: string, verb?: string) =>
    diagnostics.push({ project: projectId, ...(verb ? { verb } : {}), field, code, message: `${message}; ${code === 'help-field' ? 'it is' : 'the help is'} ignored, the commands stay callable` })
  if (!isRecord(raw)) { diag('help-shape', 'cli', 'expected a mapping with summary, description and help'); return { help: null, diagnostics } }
  for (const k of Object.keys(raw)) if (!PROJECT_HELP_FIELDS.includes(k)) diag('help-field', `cli.${k}`, `"${k}" is not a field of the project's cli (summary, description, help)`)
  const help: ProjectHelp = { commands: {} }
  if (raw.summary !== undefined && raw.summary !== null) {
    const bad = helpTextProblem(raw.summary, false, HELP_LIMITS.summary)
    if (bad) diag('help-text', 'cli.summary', `the summary ${bad} (one line, at most ${HELP_LIMITS.summary} characters)`)
    else help.summary = (raw.summary as string).trim()
  }
  if (raw.description !== undefined && raw.description !== null) {
    const bad = helpTextProblem(raw.description, true, HELP_LIMITS.text)
    if (bad) diag('help-text', 'cli.description', `the description ${bad}`)
    else help.description = cleanText(raw.description as string)
  }
  if (raw.help !== undefined && raw.help !== null) {
    if (!isRecord(raw.help)) diag('help-shape', 'cli.help', 'expected a mapping of verb to its help')
    else for (const [verb, h] of Object.entries(raw.help)) {
      const at = `cli.help.${verb}`
      if (!accepted.includes(verb)) {
        diag('help-verb', at, rejected.includes(verb) ? `"${verb}" is declared, but its operation was left out (see its diagnostic)` : `no service of ${projectId} declares a command "${verb}" (renamed or removed?); help never adds a command`, verb)
        continue
      }
      if (!isRecord(h)) { diag('help-shape', at, 'expected a mapping with description, examples, output and notes', verb); continue }
      const c: CommandHelp = {}
      for (const k of Object.keys(h)) if (!COMMAND_HELP_FIELDS.includes(k)) diag('help-field', `${at}.${k}`, `"${k}" is not a field of a command's help (description, examples, output, notes)`, verb)
      for (const k of ['description', 'output', 'notes'] as const) {
        if (h[k] === undefined || h[k] === null) continue
        const bad = helpTextProblem(h[k], true, HELP_LIMITS.text)
        if (bad) diag('help-text', `${at}.${k}`, `${k} ${bad}`, verb)
        else c[k] = cleanText(h[k] as string)
      }
      if (h.examples !== undefined && h.examples !== null) {
        const ex = h.examples
        if (!Array.isArray(ex) || ex.length > HELP_LIMITS.examples) diag('help-text', `${at}.examples`, `expected a list of at most ${HELP_LIMITS.examples} one-line examples`, verb)
        else {
          const bad = ex.map((x, i) => [i, helpTextProblem(x, false, HELP_LIMITS.example)] as const).find(([, p]) => p)
          if (bad) diag('help-text', `${at}.examples[${bad[0]}]`, `the example ${bad[1]} (one line, at most ${HELP_LIMITS.example} characters)`, verb)
          else if (ex.length) c.examples = ex.map(x => (x as string).trim())
        }
      }
      if (Object.keys(c).length) help.commands[verb] = c
    }
  }
  if (helpSize(help) > HELP_LIMITS.total) { diag('help-size', 'cli', `the project's help is larger than ${HELP_LIMITS.total} characters in all`); return { help: null, diagnostics } }
  return { help: help.summary || help.description || Object.keys(help.commands).length ? help : null, diagnostics }
}

// The project's commands with its help (p8), as the coordinator records them per project.
export function projectCommands(p: Project): { commands: CommandDecl[]; diagnostics: CommandDiagnostic[]; help?: ProjectHelp } {
  const r = readProjectCommands(p.id, p.services ?? [])
  const rejected = [...new Set(r.diagnostics.flatMap(d => d.verb ? [d.verb] : []))]
  const h = readProjectHelp(p.id, p.cli, r.commands.map(c => c.verb), rejected)
  return { commands: r.commands, diagnostics: [...r.diagnostics, ...h.diagnostics], ...(h.help ? { help: h.help } : {}) }
}
export const isHelpDiagnostic = (d: Pick<CommandDiagnostic, 'code'>) => d.code.startsWith('help-')

// ---- the public view (GET /api/commands, agdev commands) ------------------------------------

// Freshness of the declaration (independent of whether the service runs): `current` — read at the
// commit of the last successful pass; `stale` — the last pass could not read it, so this is the
// description of an earlier commit.
export type CommandFreshness = 'current' | 'stale'
export type StaleCode = 'fetch-failed' | 'unreadable' | 'uncertain-absent'
export interface CommandView extends CommandDecl {
  namespace: string // pj-<project>
  usage: string
  source: { commit: string | null; read: string | null }
  freshness: CommandFreshness
  stale: StaleCode | null
  // The provider as its node reports it (the services view): running, behind, starting, unhealthy, failed,
  // stopped, not-reported, node-silent, or not-declared (no current service of that name), unknown (cached view).
  service_status: string
  node: string | null
  reason: string // why it may not answer now; '' when its service runs
  // agdev_core_redesign p3: where a client sends the request (scheme://host:port, no path), present only when the
  // command can be called now: one current running service of that project and name, on its desired node, at the
  // commit the declaration was read from. null otherwise (and absent from a coordinator of an earlier release).
  service_origin?: string | null
  // p8: the project's own words about this command (its project.yaml's `cli.help.<verb>`), of the same read as the
  // declaration (`source`, `freshness`). Absent when it gives none, and from a coordinator of an earlier release.
  help?: CommandHelp
}
// p8: a project's overview, once per project, of the same read as its commands.
export interface ProjectHelpView { summary?: string; description?: string; source: { commit: string | null; read: string | null }; freshness: CommandFreshness; stale: StaleCode | null }
export interface CommandsDocument {
  schema: typeof COMMANDS_SCHEMA
  instance: string | null
  at: string // when this view was made
  desiredAt: string | null // when the declarations were last refreshed
  projects: string[] // the registered projects this view covers
  complete: boolean // every registered project's declarations were read at least once
  pending: string[] // projects never read since the core learned to read commands
  commands: CommandView[]
  diagnostics: CommandDiagnostic[]
  // p8: by registered project id, for projects that give a summary or description. Absent from an earlier release.
  projectHelp?: Record<string, ProjectHelpView>
  // p9: the declaration versions and evidence adapters this coordinator reads. Absent from an earlier release.
  cliVersions?: number[]
  evidence?: string[]
}
export const STALE_TEXT: Record<StaleCode, string> = {
  'fetch-failed': 'the project could not be fetched at the last refresh',
  unreadable: 'project.yaml could not be read at the last refresh',
  'uncertain-absent': 'the repository or its branch could not be found at the last refresh',
}

export const commandUsage = (c: Pick<CommandDecl, 'project' | 'verb'>) => `agdev pj-${c.project} ${c.verb}`

// Words match when each appears (case-insensitively) in the project, service, verb or summary, and (p8) the
// command's description or its project's summary and description.
export function searchCommands<T extends CommandDecl & { help?: CommandHelp }>(list: T[], words: string, projectHelp: Record<string, Pick<ProjectHelpView, 'summary' | 'description'>> = {}): T[] {
  const ws = words.toLowerCase().split(/\s+/).filter(Boolean)
  if (!ws.length) return list
  return list.filter(c => {
    const ph = Object.hasOwn(projectHelp, c.project) ? projectHelp[c.project] : undefined
    const hay = `${c.project} ${c.service} ${c.verb} ${c.summary} ${c.capability ?? ''} ${c.help?.description ?? ''} ${ph?.summary ?? ''} ${ph?.description ?? ''}`.toLowerCase()
    return ws.every(w => hay.includes(w))
  })
}

// The public view: each project's accepted commands beside the services view, for the node that should run each
// service now. Only the fields named in CommandView and CommandDiagnostic leave here (no start lines, paths,
// environment, secrets or raw errors). `liveness: 'unknown'` (a cached reading without the service): no status.
const STATUS_REASON: Record<string, string> = {
  running: '',
  behind: 'its node has not yet checked out the latest commit of main; the running process may still answer',
  starting: 'the service is starting',
  unhealthy: 'the service does not pass its health check',
  failed: 'the service failed to start or keeps failing',
  stopped: 'the service is stopped',
  'not-reported': 'its node has not reported this service yet',
  'node-silent': 'its node does not report',
  'not-declared': 'no service of that name runs for the project now (invalid, or its node is unknown)',
  unknown: 'liveness unknown: the coordinator could not be asked',
}
// A plain http(s) origin of a services view URL, or null: no credentials, query, fragment or path beyond "/".
export function plainOrigin(url: string | null | undefined): string | null {
  if (!url) return null
  let u: URL
  try { u = new URL(url) } catch { return null }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null
  return u.origin
}
export function commandsView(desired: DesiredFile, view: { services: Pick<ServiceView, 'project' | 'service' | 'status' | 'node' | 'url' | 'desired'>[] } | null, o: { instance: string | null; at?: string; registered?: string[] } = { instance: null }): CommandsDocument {
  const entries = desired.commands ?? {}
  const projects = o.registered ?? Object.keys(desired.projects ?? {})
  const pending = projects.filter(p => !entries[p]).sort()
  const commands: CommandView[] = []
  const diagnostics: CommandDiagnostic[] = []
  const projectHelp: Record<string, ProjectHelpView> = {}
  for (const project of Object.keys(entries).sort()) {
    if (o.registered && !o.registered.includes(project)) continue
    const e = entries[project]
    diagnostics.push(...e.diagnostics)
    const source = { commit: e.commit, read: e.read }, freshness: CommandFreshness = e.stale ? 'stale' : 'current', stale = e.stale ?? null
    // Only the validated fields leave here.
    if (e.help?.summary || e.help?.description) projectHelp[project] = { ...(e.help.summary ? { summary: e.help.summary } : {}), ...(e.help.description ? { description: e.help.description } : {}), source, freshness, stale }
    for (const c of e.commands) {
      const matches = view?.services.filter(s => s.project === project && s.service === c.service && s.desired !== null && !s.desired.trial) ?? []
      const sv = matches[0] ?? null
      const status = view === null ? 'unknown' : sv?.status ?? 'not-declared'
      // Callable now: exactly one current service, running, on its node, at the commit the declaration came from.
      const origin = matches.length === 1 && sv && !e.stale && sv.status === 'running' && sv.node === sv.desired?.node && sv.desired?.commit === e.commit ? plainOrigin(sv.url) : null
      commands.push({
        project: c.project, service: c.service, verb: c.verb, summary: c.summary, version: c.version, method: c.method, path: c.path, input: c.input, effect: c.effect,
        ...(c.version >= 2 ? { args: (c.args ?? []).map(a => ({ ...a })), ...(c.capability ? { capability: c.capability } : {}), ...(c.evidence ? { evidence: c.evidence } : {}), ...(c.digest ? { digest: c.digest } : {}) } : {}),
        namespace: `pj-${project}`, usage: c.version >= 2 ? argsUsage(c) : commandUsage(c), source: { commit: e.commit, read: e.read }, freshness: e.stale ? 'stale' : 'current', stale: e.stale ?? null,
        service_status: status, node: sv?.node ?? null, reason: STATUS_REASON[status] ?? `the service is ${status}`, service_origin: origin,
        ...(commandHelpOf(e.help, c.verb) ? { help: commandHelpOf(e.help, c.verb) } : {}),
      })
    }
  }
  commands.sort((a, b) => (a.project + ' ' + a.verb < b.project + ' ' + b.verb ? -1 : 1))
  return { schema: COMMANDS_SCHEMA, instance: o.instance, at: o.at ?? new Date().toISOString(), desiredAt: desired.at || null, projects: [...projects].sort(), complete: pending.length === 0, pending, commands, diagnostics, projectHelp, cliVersions: [...CLI_VERSIONS], evidence: [...EVIDENCE] }
}
// The validated fields of one command's help, or undefined.
function commandHelpOf(h: ProjectHelp | undefined, verb: string): CommandHelp | undefined {
  const c = h && Object.hasOwn(h.commands, verb) ? h.commands[verb] : undefined
  if (!c) return undefined
  const out: CommandHelp = {}
  if (c.description) out.description = c.description
  if (c.examples?.length) out.examples = [...c.examples]
  if (c.output) out.output = c.output
  if (c.notes) out.notes = c.notes
  return Object.keys(out).length ? out : undefined
}
