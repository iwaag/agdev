// Published node examples, imported into this installation's own catalog
// (bd-to-wfnode p3; docs/node-catalog.md *Examples from another catalog*).
//
// A public catalog may hold node-examples/<id>.json (ag.node-example.v1), each the
// portable content of one template its owner chose to share (agdev
// docs/external-publication.md, *A catalog's node templates are published as derived
// examples*). The style import reads them at one commit, beside projects.yaml, and
// shows each against the local catalog. Reading adopts nothing. The recipient adopts
// an example as shown, adapts its wording or its id, or skips it; an adoption is one
// catalog commit by the adopter (server/nodeCatalog.ts changeCatalog) recording the
// public repository, the commit, the example's template and revision, and the local
// revision it made. From then on the local template is the recipient's: an upstream
// edit or retirement is only a fresh difference in the next preview, never applied.
//
// double_layer_network p5: a catalog its reader may read in full is also read as kept
// (`whole`): every template of its node-catalog.json at that commit, as an example at
// path node-catalog.json#<id> (grounds left home, their passages given as `cited`).
import { createHash } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CatalogError, contentDiff, contentOf, contentProblems, sameContent, type Catalog, type ExternalAdoption, type NodeTemplate, type TemplateContent } from '../shared/nodeCatalog.ts'
import { COMMIT_PATTERN } from '../shared/catalog.ts'
import { ID_PATTERN } from '../shared/model.ts'
import { atomicWrite, readTextOrNull } from './files.ts'
import { git } from './git.ts'
import { withLock } from './lock.ts'
import { RequestError } from './workspace.ts'
import type { CatalogContext } from './catalog.ts'
import { type ExampleView, type PublicExample } from '../shared/views/nodeExamples.ts'
export { type ExampleView, type PublicExample } from '../shared/views/nodeExamples.ts'

export const EXAMPLE_SCHEMA = 'ag.node-example.v1'
export const EXAMPLES_DIR = 'node-examples'
const WORDING = ['name', 'description', 'expectation', 'expectations'] as const


const exists = (p: string) => stat(p).then(() => true, () => false)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const now = () => new Date().toISOString()
const mirrorOf = (area: string, url: string) => join(area, '.local', 'summon', 'style', `${createHash('sha256').update(url).digest('hex').slice(0, 16)}.git`)

// ---- reading a public catalog at one commit ----------------------------------------------

// Fetches the catalog's main into a local mirror and resolves it once; every later
// read of this import is at that commit (git cat-file), never at a moving head.
export async function obtainStyleSource(area: string, url: string, commit?: string): Promise<{ url: string; commit: string; mirror: string }> {
  const mirror = mirrorOf(area, url)
  if (!await exists(join(mirror, 'HEAD'))) {
    await mkdir(mirror, { recursive: true })
    await git(tmpdir(), ['init', '--bare', '-q', mirror])
  }
  if (commit && (await git(mirror, ['cat-file', '-e', `${commit}^{commit}`])).code === 0) return { url, commit: (await git(mirror, ['rev-parse', `${commit}^{commit}`])).stdout.trim(), mirror }
  const f = await git(mirror, ['fetch', '-q', '--', url, '+refs/heads/main:refs/style/main'], { env: { GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 120_000 })
  if (f.code !== 0) throw new RequestError(404, `${url} cannot be read (branch main): ${f.stderr.trim().split('\n').pop() ?? ''}`)
  const head = (await git(mirror, ['rev-parse', 'refs/style/main'])).stdout.trim()
  if (!COMMIT_PATTERN.test(head)) throw new RequestError(404, `${url} has no main`)
  if (commit) {
    const r = await git(mirror, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`])
    if (r.code !== 0) throw new RequestError(404, `${url} has no commit ${commit.slice(0, 12)} (main is ${head.slice(0, 12)})`)
    return { url, commit: r.stdout.trim(), mirror }
  }
  return { url, commit: head, mirror }
}
export async function fileAt(mirror: string, commit: string, path: string): Promise<string | null> {
  const r = await git(mirror, ['cat-file', 'blob', `${commit}:${path}`])
  return r.code === 0 ? r.stdout : null
}

// One example file, validated: the path names the template, the content is a template
// by the shared validation. A problem is reported per file; it never hides the others.
export function parseExample(path: string, text: string): PublicExample {
  let raw: unknown
  try { raw = JSON.parse(text) } catch (e) { throw new Error(`not JSON (${(e as Error).message})`) }
  if (!isObj(raw) || raw.schema !== EXAMPLE_SCHEMA) throw new Error(`not ${EXAMPLE_SCHEMA}`)
  const id = String(raw.template ?? '')
  if (!ID_PATTERN.test(id)) throw new Error(`template "${id}" is not a template id`)
  if (path !== `${EXAMPLES_DIR}/${id}.json`) throw new Error(`the file of template "${id}" is ${EXAMPLES_DIR}/${id}.json, not ${path}`)
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 1) throw new Error('revision must be a positive integer')
  if (!isObj(raw.content)) throw new Error('content is missing')
  const p = contentProblems(raw.content as Partial<TemplateContent>)
  if (p.length) throw new Error(p.join('; '))
  const cited = Array.isArray(raw.cited) ? raw.cited.filter(isObj).map(c => ({ braindump: String(c.braindump ?? ''), passage: String(c.passage ?? '') })) : undefined
  return { path, template: id, revision: raw.revision, content: contentOf(raw.content as unknown as TemplateContent), ...(cited?.length ? { cited } : {}) }
}
export async function examplesAt(mirror: string, commit: string, reading: 'published' | 'whole' = 'published'): Promise<(PublicExample | { path: string; problem: string })[]> {
  if (reading === 'whole') return keptAt(mirror, commit)
  const ls = await git(mirror, ['ls-tree', '-z', '--name-only', `${commit}:${EXAMPLES_DIR}`])
  if (ls.code !== 0) return []
  const names = ls.stdout.split('\0').filter(n => n.endsWith('.json')).sort()
  return Promise.all(names.map(async n => {
    const path = `${EXAMPLES_DIR}/${n}`
    const text = await fileAt(mirror, commit, path)
    try { return parseExample(path, text ?? '') } catch (e) { return { path, problem: (e as Error).message } }
  }))
}

// double_layer_network p5: the templates of a catalog as its owner keeps them.
export const KEPT_FILE = 'node-catalog.json'
async function keptAt(mirror: string, commit: string): Promise<(PublicExample | { path: string; problem: string })[]> {
  const text = await fileAt(mirror, commit, KEPT_FILE)
  if (text === null) return []
  let raw: unknown
  try { raw = JSON.parse(text) } catch (e) { return [{ path: KEPT_FILE, problem: `not JSON (${(e as Error).message})` }] }
  const list = isObj(raw) && Array.isArray(raw.templates) ? raw.templates.filter(isObj) : []
  return list.map(t => {
    const id = String(t.id ?? '')
    const path = `${KEPT_FILE}#${id}`
    if (!ID_PATTERN.test(id)) return { path, problem: `template "${id}" is not a template id` }
    if (typeof t.revision !== 'number' || !Number.isInteger(t.revision) || t.revision < 1) return { path, problem: 'revision must be a positive integer' }
    const p = contentProblems(t as Partial<TemplateContent>)
    if (p.length) return { path, problem: p.join('; ') }
    const grounds = Array.isArray(t.grounds) ? t.grounds.filter(isObj) : []
    const cited = grounds.filter(g => typeof g.braindump === 'string').map(g => ({ braindump: String(g.braindump), passage: String(g.passage ?? '') }))
    return { path, template: id, revision: t.revision, content: contentOf(t as unknown as TemplateContent), ...(cited.length ? { cited } : {}) }
  })
}

// ---- against the local catalog ----------------------------------------------------------

// The local template an earlier adoption from this repository made of this example.
export const adoptedOf = (c: Catalog, repository: string, template: string) => {
  for (const t of c.templates) { const e = [...(t.external ?? [])].reverse().find(x => x.repository === repository && x.template === template); if (e) return { t, e } }
  return null
}
// What a target or a knowledge reference asks of the recipient.
function needsOf(x: TemplateContent, projects: Set<string> | null): string[] {
  const out: string[] = []
  if (x.target?.project) out.push(projects && !projects.has(x.target.project) ? `delegates to project "${x.target.project}", which is not here: choose a local target or leave it to the author` : `delegates to project "${x.target.project}"${x.target.workflow ? ` (${x.target.workflow})` : ''}: check that it is the project meant here`)
  for (const k of x.knowledge ?? []) out.push(`points at knowledge${k.category ? ` of category "${k.category}"` : ''}${k.findings?.length ? ` (${k.findings.length} finding(s) of the publisher's)` : ''}: choose what it means here`)
  return out
}
export function exampleView(c: Catalog | null, repository: string, x: PublicExample, skipped: Skip[], projects: Set<string> | null): ExampleView {
  const v: ExampleView = { ...x, needs: needsOf(x.content, projects) }
  if (!c) return { ...v, proposedId: x.template, diff: contentDiff(null, x.content) }
  const mine = adoptedOf(c, repository, x.template)
  if (mine) {
    const local = { id: mine.t.id, revision: mine.t.revision, content: contentOf(mine.t), adoptedFrom: mine.e }
    const changed = mine.e.upstreamRevision !== x.revision
    const same = sameContent(mine.t, x.content)
    return { ...v, proposedId: mine.t.id, local, diff: contentDiff(local.content, x.content),
      state: changed && !same ? 'upstream-changed' : 'adopted',
      words: changed && !same
        ? `Upstream is at revision ${x.revision}; you adopted revision ${mine.e.upstreamRevision} as ${mine.t.id} r${mine.e.revision}${mine.t.revision !== mine.e.revision ? ` and it is now r${mine.t.revision}` : ''}. Your revision stays in force; adopting this would make ${mine.t.id} r${mine.t.revision + 1}.`
        : `Adopted as ${mine.t.id} r${mine.e.revision} from revision ${mine.e.upstreamRevision} (${mine.e.commit.slice(0, 7)})${mine.e.adapted ? ', adapted' : ''}${mine.t.revision !== mine.e.revision ? `; ${mine.t.id} has changed here since (r${mine.t.revision})` : ''}. Nothing new upstream.` }
  }
  const t = c.templates.find(y => y.id === x.template)
  const skip = skipped.find(s => s.repository === repository && s.template === x.template && s.revision === x.revision)
  if (c.deleted.some(d => d.id === x.template)) return { ...v, proposedId: '', state: 'retired', words: `The id "${x.template}" was retired here and is not reused: adopt it under another id, or skip it.`, diff: contentDiff(null, x.content) }
  if (t && sameContent(t, x.content)) return { ...v, proposedId: t.id, local: { id: t.id, revision: t.revision, content: contentOf(t) }, diff: [], state: 'same', words: `Your template ${t.id} r${t.revision} already says the same.` }
  if (t) return { ...v, proposedId: t.id, local: { id: t.id, revision: t.revision, content: contentOf(t) }, diff: contentDiff(contentOf(t), x.content), state: skip ? 'skipped' : 'collision', words: `${skip ? `Skipped by ${skip.by} (${skip.at.slice(0, 10)}). ` : ''}You have a template "${t.id}" (r${t.revision}) of your own: revise it with this (r${t.revision + 1}), or adopt it under another id.` }
  return { ...v, proposedId: x.template, diff: contentDiff(null, x.content), state: skip ? 'skipped' : 'new', words: skip ? `Skipped by ${skip.by} (${skip.at.slice(0, 10)}); still not here.` : 'Not in your catalog.' }
}

// ---- skipping (local, not a catalog commit) -------------------------------------------------

interface Skip { repository: string; commit: string; template: string; revision: number; by: string; at: string }
const skipFile = (area: string) => join(area, '.local', 'node-example-skips.json')
export async function skipsOf(area: string): Promise<Skip[]> {
  try { return (JSON.parse((await readTextOrNull(skipFile(area))) ?? '{}') as { skips?: Skip[] }).skips ?? [] } catch { return [] }
}

// ---- the recipient's decision -------------------------------------------------------------------

export interface ExampleDecision {
  source: string; commit: string; template: string
  op: 'adopt' | 'skip'
  as?: string // the local id (default: the one the preview proposed)
  wording?: Partial<Pick<TemplateContent, typeof WORDING[number]>> // an adaptation: replaces these fields
  revise?: number // adopt onto an existing local template at this revision (its next revision)
  braindump?: string // a local braindump that motivated the import
  whole?: boolean // double_layer_network p5: the source read as its owner keeps it (node-catalog.json)
  by: string
}
export async function decideExample(ctx: CatalogContext, o: ExampleDecision) {
  const by = o.by.trim()
  if (!by) throw new RequestError(400, 'a decision needs your name (author)')
  if (!COMMIT_PATTERN.test(o.commit)) throw new RequestError(400, 'give the commit the preview read (commit)')
  const src = await obtainStyleSource(ctx.area, o.source, o.commit)
  let path = `${EXAMPLES_DIR}/${o.template}.json`
  let x: PublicExample
  if (o.whole) {
    path = `${KEPT_FILE}#${o.template}`
    const found = (await keptAt(src.mirror, src.commit)).find(e => e.path === path)
    if (!found) throw new RequestError(404, `${o.source} has no template ${o.template} in ${KEPT_FILE} at ${src.commit.slice(0, 12)}`)
    if ('problem' in found) throw new RequestError(422, `${path} at ${src.commit.slice(0, 12)} is not a template: ${found.problem}`)
    x = found
  } else {
    const text = await fileAt(src.mirror, src.commit, path)
    if (text === null) throw new RequestError(404, `${o.source} has no ${path} at ${src.commit.slice(0, 12)}`)
    try { x = parseExample(path, text) } catch (e) { throw new RequestError(422, `${path} at ${src.commit.slice(0, 12)} is not an example: ${(e as Error).message}`) }
  }
  if (o.op === 'skip') {
    return withLock(skipFile(ctx.area), async () => {
      const all = await skipsOf(ctx.area)
      if (!all.some(s => s.repository === o.source && s.template === x.template && s.revision === x.revision)) all.push({ repository: o.source, commit: src.commit, template: x.template, revision: x.revision, by, at: now() })
      await atomicWrite(skipFile(ctx.area), `${JSON.stringify({ schema: 'ag.wfe-node-example-skips.v1', skips: all.slice(-200) }, null, 1)}\n`)
      return { ok: true, message: `Skipped ${x.template} r${x.revision} of ${o.source}; your catalog is as it was (no commit).` }
    }, { what: 'the skipped examples' })
  }
  const adapted = !!o.wording && Object.keys(o.wording).length > 0
  for (const k of Object.keys(o.wording ?? {})) if (!(WORDING as readonly string[]).includes(k)) throw new RequestError(400, `wording replaces ${WORDING.join(', ')}, not ${k}`)
  const content = contentOf({ ...x.content, ...(o.wording ?? {}) } as TemplateContent)
  const p = contentProblems(content)
  if (p.length) throw new RequestError(400, `the adopted content is not a template: ${p.join('; ')}`)
  let braindump: ExternalAdoption['braindump']
  if (o.braindump) {
    const b = await (await import('./catalog.ts')).braindumpAt(ctx, o.braindump, 0)
    if (!b?.commit) throw new RequestError(404, `no braindump "${o.braindump}" in your catalog`)
    braindump = { id: o.braindump, commit: b.commit }
  }
  const nc = await import('./nodeCatalog.ts')
  const read = await nc.readCatalog(ctx.area, { maxAgeMs: 0 })
  if (read.state !== 'ok') throw new RequestError(409, `the node catalog is unavailable: ${read.problem}`, { code: 'catalog-unavailable' })
  const view = exampleView(read.catalog, o.source, x, [], null)
  const id = (o.as ?? view.proposedId ?? '').trim()
  if (!ID_PATTERN.test(id)) throw new RequestError(400, `"${id}" is not a template id: give the local id (as)`)
  // A repeat of an adoption that happened: the local template already holds this content from this example.
  const cur0 = read.catalog.templates.find(t => t.id === id)
  const last0 = cur0?.external?.[cur0.external.length - 1]
  if (cur0 && last0 && last0.repository === o.source && last0.template === x.template && last0.upstreamRevision === x.revision && sameContent(cur0, content))
    return { ok: true, already: true, message: `${id} r${cur0.revision} already is ${x.template} r${x.revision} of ${o.source}; nothing changed (no commit).`, template: id, revision: cur0.revision }
  const at = now()
  const record = (revision: number): ExternalAdoption => ({ repository: o.source, commit: src.commit, path, template: x.template, upstreamRevision: x.revision, revision, adapted, by, at, ...(braindump ? { braindump } : {}) })
  const fail = (code: string, m: string): never => { throw new CatalogError(code, m) }
  const res = await nc.wrapCatalog(() => nc.changeCatalog(ctx.area, c => {
    if (c.deleted.some(d => d.id === id)) fail('template-retired', `the id "${id}" was retired here and is not reused; adopt the example under another id`)
    const t = c.templates.find(y => y.id === id)
    if (!t) {
      if (o.revise !== undefined) fail('template-unknown', `there is no template "${id}" here to revise`)
      const n: NodeTemplate = { id, revision: 1, ...content, updated: at, by, origin: { kind: 'external', at, by, repository: o.source, commit: src.commit, template: x.template, upstreamRevision: x.revision }, external: [record(1)] }
      c.templates.push(n)
      return 1
    }
    if (o.revise === undefined) fail('template-exists', `you have a template "${id}" (r${t.revision}): revise it with this example (revise ${t.revision}), or adopt it under another id`)
    if (t.revision !== o.revise) fail('template-stale', `template "${id}" is at revision ${t.revision}, not ${o.revise} as shown: read the preview again`)
    if (sameContent(t, content)) { t.external = [...(t.external ?? []), record(t.revision)]; return t.revision }
    const next = t.revision + 1
    for (const k of ['appearance', 'target', 'expectations', 'example', 'knowledge'] as const) if (!(k in content)) delete t[k]
    Object.assign(t, content, { revision: next, updated: at, by })
    t.external = [...(t.external ?? []), record(next)]
    return next
  }, by, `Adopt node example ${x.template} r${x.revision} from ${o.source} at ${src.commit.slice(0, 7)} as ${id}${adapted ? ' (adapted)' : ''}${braindump ? ` for braindump ${braindump.id}` : ''}`))
  return { ok: true, message: `Adopted ${x.template} r${x.revision} of ${o.source} as ${id} r${res.result}${adapted ? ', adapted' : ''}${res.commit ? ` (${res.commit.slice(0, 7)})` : ''}. It is your template now: an upstream change is shown as a difference and changes nothing here.`, template: id, revision: res.result, commit: res.commit }
}
