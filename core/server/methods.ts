// Execution methods on the service (doer p1, docs/execution-methods.md): the
// role's project and its declarations, the installation's default, the
// resolution a run is created with, and what the Execution page and
// `agdev core methods` show.
import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { BUILTIN, BUILTIN_ID, EXECUTABLE_SCOPES, FIXED_PART, METHOD_FILE, METHOD_ROLE, METHODS_DIR, METHOD_SNAPSHOT, SCOPE_TEXT, canonicalMethod, methodSentences, parseMethodRef, validateMethod, type MethodDecl, type MethodRef } from '../shared/method.ts'
import { sessionPolicyOf, type Workflow } from '../shared/model.ts'
import type { AccessContext } from './access.ts'
import { RequestError } from './workspace.ts'
import { loadRoles } from './summon.ts'
import { type MethodEntry, type MethodsView } from '../shared/views/methods.ts'
export { type MethodEntry, type MethodsView } from '../shared/views/methods.ts'

const sha256 = (b: string) => createHash('sha256').update(b).digest('hex')
export const BUILTIN_SHA = sha256(canonicalMethod(BUILTIN))
export const EXECUTION_FILE = 'execution.json'

const refused = (code: string, message: string, extra: Record<string, unknown> = {}) => new RequestError(422, message, { code, ...extra })

// The project whose methods/ the core reads (null: the role is not filled).
export async function methodsHolder(area: string): Promise<string | null> {
  return (await loadRoles(area).catch(() => null))?.roles['execution-methods']?.project ?? null
}

// <area>/execution.json {default}; absent or unreadable: builtin, said as such.
export async function loadDefault(area: string): Promise<{ default: string; problem?: string; file: boolean }> {
  let t: string
  try { t = await readFile(join(area, EXECUTION_FILE), 'utf8') } catch { return { default: BUILTIN_ID, file: false } }
  try {
    const o = JSON.parse(t) as { default?: unknown }
    if (typeof o?.default === 'string' && parseMethodRef(o.default)) return { default: o.default, file: true }
    return { default: BUILTIN_ID, file: true, problem: `${EXECUTION_FILE} names no valid default (${JSON.stringify(o?.default)}); runs are refused until it does` }
  } catch (e) { return { default: BUILTIN_ID, file: true, problem: `${EXECUTION_FILE} is not valid JSON (${(e as Error).message}); runs are refused until it is` } }
}

// A declaration of the holder at its committed default branch.
export async function readDecl(ctx: AccessContext, holder: string, id: string): Promise<{ text: string; sha256: string; commit: string; path: string; repository?: string; method?: MethodDecl; problems?: string[] }> {
  const path = `${METHODS_DIR}/${id}/${METHOD_FILE}`
  const { committedText } = await import('./access.ts')
  let r: Awaited<ReturnType<typeof committedText>>
  try { r = await committedText({ ...ctx, refresh: true } as AccessContext, holder, path) } catch (e) {
    throw refused('method-unknown', `${holder}/${id}: ${holder} has no ${path} on its default branch (${(e as Error).message})`)
  }
  return { text: r.text, sha256: r.sha256, commit: r.commit, path, repository: r.repository, ...checkText(r.text, id) }
}

export function checkText(text: string, expectId?: string): { method?: MethodDecl; problems?: string[] } {
  let raw: unknown
  try { raw = parseYaml(text) } catch (e) { return { problems: [`not YAML: ${(e as Error).message}`] } }
  const v = validateMethod(raw, expectId)
  return v.ok ? { method: v.method } : { problems: v.problems }
}

// Why a workflow may follow only builtin (null: it may follow any).
export async function reservedProblem(area: string, project: string, workflow: string): Promise<string | null> {
  const roles = (await loadRoles(area).catch(() => null))?.roles ?? {}
  for (const role of ['recovery', 'coordination'] as const) {
    const h = roles[role]
    if (h && h.project === project && h.workflow === workflow) return `${project}/${workflow} fills the ${role} role: what repairs execution follows ${BUILTIN_ID} only`
  }
  return null
}

// doer p3: under scope node the session policy is the method's; a workflow whose own differs is refused.
export function sessionProblem(m: { attempt: { scope: string; session?: string } }, w: { id?: string; execution?: { session?: string } }): string | null {
  if (m.attempt.scope !== 'node') return null
  const own = w.execution?.session
  if (m.attempt.session === 'continue') return own && own !== 'run' ? `continues one session for the run; ${w.id} asks for execution.session: ${own}. Remove the session policy (the method's applies) or name another method` : null
  return sessionPolicyOf(w.execution) === 'run' ? `begins one session per node; ${w.id} asks for execution.session: run. Remove the session policy (fresh is the default) or name another method` : null
}

// The method a run of `workflow` is created with: resolved, checked and ready to freeze.
// Refused with the reason when it cannot be followed; nothing falls back.
export async function resolveMethod(o: { ctx: AccessContext | null; area: string | null; project: string; workflow: Workflow }): Promise<{ ref: MethodRef; text?: string }> {
  const named = o.workflow.execution.method?.trim() || ''
  const reserved = o.area ? await reservedProblem(o.area, o.project, o.workflow.id) : null
  let chosen: MethodRef['chosen'] = 'workflow'
  let want = named
  if (!want) {
    chosen = 'default'
    if (reserved || !o.area) want = BUILTIN_ID
    else {
      const d = await loadDefault(o.area)
      if (d.problem) throw refused('method-default', `the installation's default execution method cannot be read: ${d.problem}`)
      want = d.default
    }
  }
  const p = parseMethodRef(want)
  if (!p) throw refused('method-shape', `execution.method "${want}" is neither ${BUILTIN_ID} nor <project>/<id>`)
  if (p.builtin) return { ref: { id: BUILTIN_ID, title: BUILTIN.title, scope: BUILTIN.attempt.scope, chosen, sha256: BUILTIN_SHA } }
  if (reserved) throw refused('method-reserved', `${reserved}, not ${want}`)
  const holder = o.area ? await methodsHolder(o.area) : null
  if (!holder) throw refused('method-role', `${want}: the role ${METHOD_ROLE} is not filled here, so only ${BUILTIN_ID} exists`)
  if (holder !== p.project) throw refused('method-role', `${want}: methods are read from ${holder}, the project that fills ${METHOD_ROLE}, not from ${p.project}`)
  if (!o.ctx?.gitea) throw refused('method-role', `${want}: ${holder}'s declarations are read from Gitea, which this host has none of`)
  const d = await readDecl(o.ctx, holder, p.id)
  if (!d.method) throw refused('method-invalid', `${want} is not a valid declaration (${holder}:${d.path}@${d.commit.slice(0, 10)}): ${d.problems!.join('; ')}`, { problems: d.problems })
  if (!EXECUTABLE_SCOPES.includes(d.method.attempt.scope)) throw refused('method-not-executable', `${want} (${d.method.title}) declares attempt.scope ${d.method.attempt.scope}, which this core does not execute; runs of ${o.workflow.id} are refused until the workflow names another method`)
  const problem = sessionProblem(d.method, o.workflow)
  if (problem) throw refused('method-session', `${want} (${d.method.title}) ${problem}`)
  return {
    ref: { id: want, title: d.method.title, scope: d.method.attempt.scope, ...(d.method.attempt.session ? { session: d.method.attempt.session } : {}), chosen, sha256: d.sha256, file: METHOD_SNAPSHOT, ...(d.method.guide ? { guide: `${holder}:${d.method.guide}` } : {}), source: { project: holder, path: d.path, commit: d.commit } },
    text: d.text,
  }
}

// Sets the installation's default after checking it can be read now.
export async function setDefault(ctx: AccessContext, area: string, value: string): Promise<{ default: string; previous: string }> {
  const p = parseMethodRef(value)
  if (!p) throw refused('method-shape', `"${value}" is neither ${BUILTIN_ID} nor <project>/<id>`)
  if (!p.builtin) {
    const holder = await methodsHolder(area)
    if (!holder) throw refused('method-role', `the role ${METHOD_ROLE} is not filled here, so only ${BUILTIN_ID} exists`)
    if (holder !== p.project) throw refused('method-role', `methods are read from ${holder}, not ${p.project}`)
    const d = await readDecl(ctx, holder, p.id)
    if (!d.method) throw refused('method-invalid', `${value} is not a valid declaration: ${d.problems!.join('; ')}`)
    if (!EXECUTABLE_SCOPES.includes(d.method.attempt.scope)) throw refused('method-not-executable', `${value} declares attempt.scope ${d.method.attempt.scope}, which this core does not execute; it cannot be the default`)
  }
  const previous = (await loadDefault(area)).default
  const file = join(area, EXECUTION_FILE)
  await writeFile(`${file}.tmp`, `${JSON.stringify({ default: value }, null, 1)}\n`)
  await rename(`${file}.tmp`, file)
  return { default: value, previous }
}


let cached: { at: number; area: string; view: MethodsView } | null = null

// Everything the Execution page shows; the workflows' choices are read from their published heads.
export async function methodsView(ctx: AccessContext, area: string, o: { fresh?: boolean } = {}): Promise<MethodsView> {
  if (!o.fresh && cached && cached.area === area && Date.now() - cached.at < 30_000) return cached.view
  const holder = await methodsHolder(area)
  const def = await loadDefault(area)
  const methods: MethodEntry[] = [{
    ref: BUILTIN_ID, title: BUILTIN.title, about: BUILTIN.about, scope: 'run', scopeText: SCOPE_TEXT.run, executable: true, builtin: true,
    sentences: [...methodSentences(BUILTIN), 'Soft checks of its own: a node\'s brief given when it becomes ready, a completion that comes too soon asked once (--as-guided), reminders at operation boundaries (--yes).'],
    problems: [], users: [],
  }]
  const problems: string[] = []
  if (holder && ctx.gitea) {
    try {
      const { tree } = await import('./access.ts')
      const t = await tree({ ...ctx, refresh: true } as AccessContext, holder, METHODS_DIR, { depth: 2 })
      const ids = t.entries.filter(e => e.type === 'file' && e.path.endsWith(`/${METHOD_FILE}`)).map(e => e.path.split('/').slice(-2)[0]).sort()
      for (const id of ids) {
        try {
          const d = await readDecl(ctx, holder, id)
          const m = d.method
          methods.push({
            ref: `${holder}/${id}`, title: m?.title ?? id, about: m?.about ?? '', scope: m?.attempt.scope ?? '—', ...(m?.attempt.session ? { session: m.attempt.session } : {}), scopeText: m ? SCOPE_TEXT[m.attempt.scope] : '', builtin: false,
            executable: !!m && EXECUTABLE_SCOPES.includes(m.attempt.scope), sentences: m ? methodSentences(m, holder) : [], problems: d.problems ?? [],
            source: { project: holder, path: d.path, commit: d.commit, sha256: d.sha256, ...(d.repository && ctx.gitea ? { url: `${(ctx.gitea as unknown as { url: string }).url}/${d.repository}/src/commit/${d.commit}/${METHODS_DIR}/${id}` } : {}) }, ...(m?.guide ? { guide: `${holder}:${m.guide}` } : {}), users: [],
          })
        } catch (e) { methods.push({ ref: `${holder}/${id}`, title: id, about: '', scope: '—', scopeText: '', executable: false, builtin: false, sentences: [], problems: [(e as Error).message], users: [] }) }
      }
    } catch (e) { problems.push(`${holder}'s ${METHODS_DIR}/ cannot be read: ${(e as Error).message}`) }
  }
  // Which workflows use each method, from every registered project's published head.
  try {
    const { list, show } = await import('./access.ts')
    const projects = (await list(ctx)).projects
    const views = await Promise.all(projects.map(p => show(ctx, p.id).then(v => ({ id: p.id, v }), () => null)))
    for (const x of views) {
      if (!x) continue
      for (const w of x.v.workflows) {
        if (!w.id || w.shared) continue
        const named = w.execution?.method?.trim() || ''
        const reserved = await reservedProblem(area, x.id, w.id)
        const used = named || (reserved ? BUILTIN_ID : def.default)
        const entry = methods.find(m => m.ref === used)
        if (named && reserved && named !== BUILTIN_ID) problems.push(`${x.id}/${w.id} names ${named}, but ${reserved}: its runs are refused (method-reserved)`)
        else if (!entry) problems.push(`${x.id}/${w.id} names ${used}, which ${parseMethodRef(used) ? 'is not declared here' : 'is not a method reference'}: its runs are refused`)
        else {
          entry.users.push({ project: x.id, workflow: w.id, chosen: named ? 'workflow' : 'default' })
          if (!entry.executable) problems.push(`${x.id}/${w.id} names ${used}, which is not executable yet: its runs are refused (method-not-executable)`)
          else if (entry.scope === 'node' && sessionProblem({ attempt: { scope: entry.scope, session: entry.session } }, w)) problems.push(`${x.id}/${w.id} names ${used} with execution.session: ${w.execution?.session}: its runs are refused (method-session)`)
        }
      }
    }
  } catch (e) { problems.push(`the workflows' choices cannot be read: ${(e as Error).message}`) }
  const view: MethodsView = { role: { name: METHOD_ROLE, holder }, default: { value: def.default, file: def.file, ...(def.problem ? { problem: def.problem } : {}) }, fixed: FIXED_PART, methods, problems, observed: new Date().toISOString() }
  cached = { at: Date.now(), area, view }
  return view
}
export const forgetMethodsView = () => { cached = null }
