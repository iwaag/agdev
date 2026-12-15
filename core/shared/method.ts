// Execution methods (doer p1, docs/execution-methods.md): how attempts carry a
// run through its nodes. The core implements every behaviour; a method is a
// declaration that chooses among them. `builtin` is the same structure as a
// constant; other methods are files of the project that fills the role
// `execution-methods` (methods/<id>/method.yaml). Shared by the service, the
// CLI and the browser: no Node imports here.

export const METHOD_SCHEMA = 'ag.execution-method.v1'
export const BUILTIN_ID = 'builtin'
export const METHOD_ROLE = 'execution-methods'
export const METHODS_DIR = 'methods'
export const METHOD_FILE = 'method.yaml'
export const METHOD_SNAPSHOT = 'definition/method.yaml'
export const METHOD_SCOPES = ['run', 'node'] as const
export type MethodScope = typeof METHOD_SCOPES[number]
// doer p3: under scope node, whether the attempts share one session (continue) or each has its own (fresh).
export const METHOD_SESSIONS = ['fresh', 'continue'] as const
export type MethodSession = typeof METHOD_SESSIONS[number]
// What this core executes: both scopes since doer p2.
export const EXECUTABLE_SCOPES: readonly MethodScope[] = ['run', 'node']
const ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/
const FIELDS = ['schema', 'id', 'title', 'about', 'attempt', 'guide']

export interface MethodDecl { schema: string; id: string; title: string; about: string; attempt: { scope: MethodScope; session?: MethodSession }; guide?: string }

export const BUILTIN: MethodDecl = {
  schema: METHOD_SCHEMA, id: BUILTIN_ID, title: 'Self-reported ledger',
  about: 'One agent session walks the graph itself and records its own node reports (start, progress, complete); WFE keeps the record and checks each report against it. Nothing starts a node for the agent.',
  attempt: { scope: 'run' },
}

// What a run froze (definition.method) and what each attempt records (settings.method).
export interface MethodRef {
  id: string // builtin | <project>/<id>
  title: string
  scope: MethodScope
  session?: MethodSession // doer p3: scope node only; absent is fresh
  chosen: 'workflow' | 'default'
  sha256: string
  file?: string // METHOD_SNAPSHOT
  guide?: string // <project>:<path>, given after the common guide
  source?: { project: string; path: string; commit: string }
}

// builtin | <project>/<id>; anything else is null.
export function parseMethodRef(s: string): { builtin: true } | { builtin: false; project: string; id: string } | null {
  if (s === BUILTIN_ID) return { builtin: true }
  const m = /^([^/]+)\/([^/]+)$/.exec(s)
  if (!m || !ID.test(m[1]) || !ID.test(m[2]) || m[2] === BUILTIN_ID) return null
  return { builtin: false, project: m[1], id: m[2] }
}
export const methodRefProblem = (s: string) => parseMethodRef(s) ? null : `execution.method "${s}" is neither ${BUILTIN_ID} nor <project>/<id> (e.g. doer/node-by-node)`

// A declaration read from YAML or JSON: every problem at once, never a part of it.
export function validateMethod(raw: unknown, expectId?: string): { ok: true; method: MethodDecl } | { ok: false; problems: string[] } {
  const p: string[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, problems: ['the declaration is not a mapping'] }
  const o = raw as Record<string, unknown>
  for (const k of Object.keys(o)) if (!FIELDS.includes(k)) p.push(`unknown field "${k}" (a method declares ${FIELDS.join(', ')}; nothing else)`)
  if (o.schema !== METHOD_SCHEMA) p.push(`schema must be ${METHOD_SCHEMA}${o.schema === undefined ? '' : `, not "${String(o.schema)}"`}`)
  const str = (k: string) => typeof o[k] === 'string' && (o[k] as string).trim() ? (o[k] as string).trim() : (p.push(`${k} is required (text)`), '')
  const id = str('id'), title = str('title'), about = str('about')
  if (id && (!ID.test(id) || id === BUILTIN_ID)) p.push(`id "${id}" must match ${ID.source} and is not "${BUILTIN_ID}"`)
  if (id && expectId && id !== expectId) p.push(`id "${id}" differs from its folder methods/${expectId}/`)
  const a = o.attempt as Record<string, unknown> | undefined
  let scope: MethodScope = 'run'
  let session: MethodSession | undefined
  if (!a || typeof a !== 'object' || Array.isArray(a)) p.push('attempt is required: {scope: run | node}')
  else {
    for (const k of Object.keys(a)) if (k !== 'scope' && k !== 'session') p.push(`unknown field "attempt.${k}"`)
    if (!(METHOD_SCOPES as readonly unknown[]).includes(a.scope)) p.push(`attempt.scope must be ${METHOD_SCOPES.join(' or ')}${a.scope === undefined ? '' : `, not "${String(a.scope)}"`}`)
    else scope = a.scope as MethodScope
    if (a.session !== undefined) {
      if (!(METHOD_SESSIONS as readonly unknown[]).includes(a.session)) p.push(`attempt.session must be ${METHOD_SESSIONS.join(' or ')}, not "${String(a.session)}"`)
      else if (a.scope !== 'node') p.push('attempt.session is valid with scope: node only (a run-scope attempt is one session already)')
      else session = a.session as MethodSession
    }
  }
  let guide: string | undefined
  if (o.guide !== undefined) {
    const g = typeof o.guide === 'string' ? o.guide.trim().replace(/^\.\//, '') : ''
    if (!g || g.startsWith('/') || g.split('/').includes('..') || g.includes(':')) p.push('guide must be a path of the declaring project (e.g. methods/<id>/guide.md)')
    else guide = g
  }
  if (p.length) return { ok: false, problems: p }
  return { ok: true, method: { schema: METHOD_SCHEMA, id, title, about, attempt: { scope, ...(session ? { session } : {}) }, ...(guide ? { guide } : {}) } }
}

export const SCOPE_TEXT: Record<MethodScope, string> = {
  run: 'One attempt carries the run through as many nodes as it reaches; the agent walks the graph itself and reports each node.',
  node: 'The system launches an attempt for one node, in a session of its own; the next ready node is the next attempt\'s.',
}

export const SESSION_TEXT: Record<MethodSession, string> = {
  fresh: 'Each attempt starts a session of its own; the next node\'s agent knows only what the record and the hand-over say.',
  continue: 'All attempts of a run continue one session: the workflow is given once at its beginning, and each later prompt names the node to do.',
}
// The session policy a scoped method gives its runs (doer p3): continue → run, fresh → fresh; null for run scope.
export const methodSessionPolicy = (m: { scope: MethodScope; session?: MethodSession }): 'fresh' | 'run' | null => m.scope !== 'node' ? null : m.session === 'continue' ? 'run' : 'fresh'
export const steeredMethod = (m: { scope?: MethodScope; session?: MethodSession } | undefined | null) => m?.scope === 'node' && m.session === 'continue'

// What a declaration chooses, in words (the Execution page, agdev core methods).
export function methodSentences(m: Pick<MethodDecl, 'attempt' | 'guide'>, holder?: string): string[] {
  const steered = m.attempt.scope === 'node' && m.attempt.session === 'continue'
  return [
    `Nodes per attempt: ${steered ? 'The system launches an attempt for one node; the next ready node is the next attempt\'s.' : SCOPE_TEXT[m.attempt.scope]}`,
    ...(m.attempt.scope === 'node' ? [`Sessions: ${SESSION_TEXT[m.attempt.session ?? 'fresh']}`] : []),
    `At its beginning an attempt is given ${steered ? 'in a new session the whole workflow (the graph and every node\'s brief) and its node; in the continued session only its node, what others recorded since and pending input' : m.attempt.scope === 'node' ? 'its node\'s brief and what the nodes before it recorded' : 'the run\'s record and the brief of every ready node'}.`,
    m.guide ? `Guide: ${holder ? `${holder}:` : ''}${m.guide}, given after the common guide.` : 'Guide: none of its own; the common guide only.',
    ...(m.attempt.scope === 'node' ? [steered ? 'An attempt records only about its own node and its report; the hand-over is optional (the session remembers); one session for the run (a workflow asking for session: fresh is refused).' : 'Each node\'s completion carries a hand-over (agdev core run complete --handover); an attempt records only about its own node and its report; one session per node (a workflow asking for session: run is refused).'] : []),
    ...(EXECUTABLE_SCOPES.includes(m.attempt.scope) ? [] : [`Not executable: attempt.scope ${m.attempt.scope} is not executed by this core; a workflow that names it is refused.`]),
  ]
}

// The fixed part, the same under every method (the Execution page's head).
export const FIXED_PART = [
  'The record and its reducer are the core\'s: every report is checked against the run\'s graph and order, and an attempt can only report while it is the run\'s open attempt.',
  'How an attempt\'s end is read is the core\'s: a node left running or ready work left unclaimed holds the run, and recovery follows the same rules.',
  'The queue, admission (coordination), the launch gate and the agent processes are the core\'s.',
  'Run copies, checkpoints and publication are the core\'s.',
  'A method chooses how many nodes one attempt carries, what an attempt is given at its beginning and a guide of its own. It cannot remove a rule of the fixed part.',
]

// Canonical JSON of a declaration (the hash of builtin, which has no file).
export const canonicalMethod = (m: MethodDecl) => JSON.stringify({ schema: m.schema, id: m.id, title: m.title, about: m.about, attempt: { scope: m.attempt.scope, ...(m.attempt.session ? { session: m.attempt.session } : {}) }, ...(m.guide ? { guide: m.guide } : {}) })
