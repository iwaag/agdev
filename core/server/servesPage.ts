// What each workflow serves, for the owner's one pass (workflow_oriented p3 ex1, docs/delegation.md
// *What each workflow serves, confirmed*).
//
// - One reading: every workflow of every project (its own), every shared workflow and fragment, each with
//   its `serves` (when, not, needs), who last wrote the text and when (the last commit whose diff touches
//   a serves line), whether phase 3's reading lists it *to correct*, and whether the owner confirmed it.
// - *Unconfirmed* is a fact of the service: `<area>/serves-confirmed.json` holds, per workflow, the hash of
//   the text the owner looked at, who and when. A text changed afterwards by another hand has another hash
//   and is unconfirmed again; nothing is refused for it.
// - An edit from the page: a shared workflow or fragment gets a new revision (putShared); a project's own
//   workflow a commit of that one file on its published head (a draft applied at once; `serves` is outside
//   the approval digests). The owner's edit is their confirmation of the new text.
import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseDocument } from 'yaml'
import type { Serves } from '../shared/model.ts'
import type { AccessContext } from './access.ts'
import { git } from './git.ts'
import { RequestError } from './workspace.ts'
import { type ServesItem, type ServesPage } from '../shared/views/servesPage.ts'
export { type ServesItem, type ServesPage } from '../shared/views/servesPage.ts'

export const CONFIRMED_FILE = 'serves-confirmed.json'
export interface Confirmation { key: string; sha256: string; by: string; at: string }

const norm = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim()
export const servesHash = (sv: Serves | null | undefined): string | null => sv?.when?.trim() ? createHash('sha256').update(JSON.stringify({ when: norm(sv.when), not: norm(sv.not), needs: norm(sv.needs) })).digest('hex') : null

export async function confirmations(area: string): Promise<Confirmation[]> {
  try { const v = JSON.parse(await readFile(join(area, CONFIRMED_FILE), 'utf8')) as { entries?: Confirmation[] }; return Array.isArray(v.entries) ? v.entries : [] } catch { return [] }
}
async function saveConfirmations(area: string, entries: Confirmation[]) {
  const file = join(area, CONFIRMED_FILE), tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify({ schema: 'ag.wfe-serves-confirmed.v1', entries }, null, 2)}\n`)
  await rename(tmp, file)
}
// Whether the text now is the one confirmed (by key and hash).
export function confirmedOf(list: Confirmation[], key: string, sha256: string | null): Confirmation | null {
  if (!sha256) return null
  return list.find(c => c.key === key && c.sha256 === sha256) ?? null
}
// The small word beside an unconfirmed text (agdev core workflows, the request form).
export const UNCONFIRMED = 'unconfirmed'

// The last commit whose diff touches a serves line of `path`, in a repository folder at `rev`.
async function authorOf(dir: string, rev: string, path: string): Promise<ServesItem['author']> {
  const r = await git(dir, ['log', '-1', '--format=%an%x09%aI%x09%H%x09%s', '-G', '^ *(serves|when|not|needs):', rev, '--', path]).catch(() => null)
  const [name, at, commit, subject] = (r?.code === 0 ? r.stdout.trim() : '').split('\t')
  return name && commit ? { name, at, commit, subject: subject ?? '' } : null
}

export async function servesPage(ctx: AccessContext): Promise<ServesPage> {
  const { correspondence } = await import('./workflowChoice.ts')
  const c = await correspondence(ctx, undefined, { validate: false })
  const list = await confirmations(ctx.area)
  const problems = [...c.problems]
  let toCorrect = new Map<string, string[]>()
  try {
    const v = await (await import('./workflowChoices.ts')).workflowChoices({ registryFile: ctx.registryFile, area: ctx.area })
    toCorrect = new Map(v.servesToCorrect.map(s => [`${s.project}/${s.workflow}`, s.sentences]))
  } catch (e) { problems.push(`the reading of choices: ${(e as Error).message}`) }
  const items: ServesItem[] = []
  const catalogDir = join(ctx.area, '.local', 'catalog')
  const catalogRev = (await git(catalogDir, ['rev-parse', 'HEAD']).catch(() => null))?.stdout.trim() || 'HEAD'
  const swm = await import('../shared/sharedWorkflow.ts')
  const store = await (await import('./sharedWorkflows.ts')).readShared().catch(() => null)
  const originOf = (kind: 'workflow' | 'fragment', id: string): ServesItem['origin'] | undefined => {
    const d = store?.state === 'ok' ? (kind === 'fragment' ? store.fragments : store.workflows).find(x => x.id === id) : undefined
    if (!d || d.path === '(built-in freework)') return undefined
    const m = swm.markOf(d)
    return { kinds: [...new Set(d.origin.map(o => o.kind))], lines: d.origin.map(swm.originLine), ...(m ? { marked: swm.MARK_WORDS[m] } : {}) }
  }
  for (const s of [...c.shared.map(x => ({ ...x, kind: 'workflow' as const })), ...c.fragments.map(x => ({ ...x, kind: 'fragment' as const }))]) {
    const key = `${s.kind === 'fragment' ? 'fragment' : 'shared'}/${s.id}`
    const sha256 = servesHash(s.serves)
    const cf = confirmedOf(list, key, sha256)
    const shareds = [...toCorrect.entries()].filter(([k]) => k.endsWith(`/${s.id}`)).flatMap(([, v]) => v)
    items.push({ key, kind: s.kind, scope: 'shared', id: s.id, name: s.name, revision: s.revision, ...(s.scope ? { sharedScope: s.scope } : {}), serves: s.serves, sha256,
      author: await authorOf(catalogDir, catalogRev, `${s.kind === 'fragment' ? 'workflows/fragments' : 'workflows'}/${s.id}.yaml`), confirmed: cf ? { by: cf.by, at: cf.at } : null, toCorrect: s.kind === 'workflow' ? shareds : [], ...(originOf(s.kind, s.id) ? { origin: originOf(s.kind, s.id) } : {}) })
  }
  const { loadRegistry } = await import('./registry.ts')
  const { publishedWorkspace } = await import('./published.ts')
  const regs = (await loadRegistry(ctx.registryFile)).workspaces
  for (const p of c.projects) {
    const reg = regs.find(w => w.id === p.workspace)
    const defs = reg ? await publishedWorkspace(ctx, reg, { discovery: true }).then(x => x.located.defs, () => null) : null
    if (p.problem) problems.push(`${p.project}: ${p.problem}`)
    for (const r of p.workflows) {
      if (!r.own || !r.requests || !r.id) continue
      const key = `${p.project}/${r.id}`
      const sha256 = servesHash(r.serves)
      const cf = confirmedOf(list, key, sha256)
      items.push({ key, kind: 'workflow', scope: 'project', id: r.id, name: r.name ?? r.id, project: p.project, workspace: p.workspace, file: r.file, serves: r.serves, sha256,
        author: defs ? await authorOf(defs.dir, defs.commit, `${defs.inner ? `${defs.inner}/` : ''}${r.file}`) : null,
        confirmed: cf ? { by: cf.by, at: cf.at } : null, toCorrect: toCorrect.get(key) ?? [] })
    }
  }
  const counts = { total: items.length, confirmed: items.filter(i => i.confirmed).length, unconfirmed: items.filter(i => i.sha256 && !i.confirmed).length, none: items.filter(i => !i.sha256).length, toCorrect: items.filter(i => i.toCorrect.length).length }
  return { at: new Date().toISOString(), items, counts, problems }
}

// The owner confirms a text as it is (its hash as they read it).
export async function confirmServes(area: string, o: { key: string; sha256: string; by: string }): Promise<Confirmation> {
  if (!o.by?.trim()) throw new RequestError(400, 'by is required: who confirms the text')
  if (!/^[0-9a-f]{64}$/.test(o.sha256 ?? '')) throw new RequestError(400, 'sha256 is the hash of the text as read')
  if (!/^(shared|fragment|[a-z0-9][a-z0-9_.-]*)\/[a-z0-9][a-z0-9_.-]*$/.test(o.key ?? '')) throw new RequestError(400, 'key is shared/<id>, fragment/<id> or <project>/<workflow>')
  const list = (await confirmations(area)).filter(c => c.key !== o.key)
  const entry = { key: o.key, sha256: o.sha256, by: o.by.trim(), at: new Date().toISOString() }
  await saveConfirmations(area, [...list, entry].sort((a, b) => a.key.localeCompare(b.key)))
  return entry
}

// The text with its serves replaced (other parts as written); `bump`: one more revision.
export function withServes(text: string, sv: Serves, bump = false): string {
  const doc = parseDocument(text)
  const m: Record<string, string> = { when: sv.when.trim() }
  if (sv.not?.trim()) m.not = sv.not.trim()
  if (sv.needs?.trim()) m.needs = sv.needs.trim()
  doc.set('serves', doc.createNode(m))
  if (bump) { const r = Number(doc.get('revision')); if (!Number.isInteger(r)) throw new RequestError(422, 'the definition has no revision to raise'); doc.set('revision', r + 1) }
  return doc.toString({ lineWidth: 0 })
}

// An edit from the page, confirmed by its author.
export async function editServes(ctx: AccessContext, o: { key: string; serves: Serves; by: string; base?: string | null }): Promise<{ ok: true; message: string; sha256: string; commit?: string; revision?: number }> {
  const by = o.by?.trim()
  if (!by) throw new RequestError(400, 'by is required: who writes the text')
  if (!o.serves?.when?.trim()) throw new RequestError(400, 'serves.when is required: what the workflow serves')
  const page = await servesPage(ctx)
  const item = page.items.find(i => i.key === o.key)
  if (!item) throw new RequestError(404, `no workflow ${o.key} on this installation`)
  if (o.base !== undefined && o.base !== item.sha256) throw new RequestError(409, `the text of ${o.key} changed since you read it; reload the page`, { code: 'serves-stale', current: item.serves })
  const sha256 = servesHash(o.serves)!
  let out: { commit?: string; revision?: number }
  if (item.scope === 'shared') {
    const { sharedOne, sharedPut } = await import('./sharedService.ts')
    const one = await sharedOne({ registryFile: ctx.registryFile, area: ctx.area } as never, item.kind, item.id)
    const text = withServes(one.text, o.serves, true)
    const r = await sharedPut(item.kind, item.id, { text, by, message: `${item.kind === 'fragment' ? 'Fragment' : 'Shared workflow'} ${item.id}: what it serves, by ${by} (the owner's pass, workflow_oriented p3 ex1)`, expectRevision: one.def.revision })
    out = { ...(r.commit ? { commit: r.commit } : {}), revision: r.revision }
  } else {
    const { loadRegistry } = await import('./registry.ts')
    const reg = (await loadRegistry(ctx.registryFile)).workspaces.find(w => w.id === item.workspace)
    if (!reg) throw new RequestError(404, `workspace ${item.workspace} is not registered`)
    const d = await import('./drafts.ts')
    const store = new d.DraftStore(ctx.area)
    const draft = await d.startDraft(ctx, store, reg, { file: item.file!, by, another: true })
    const saved = await d.saveDraft(store, draft.id, { revision: draft.revision, by, text: withServes(draft.text, o.serves) })
    const r = await d.applyDraft(ctx, store, reg, draft.id, { revision: saved.revision, by })
    if (!r.ok) throw new RequestError(409, `${o.key}: the commit was not made (${r.apply?.outcome}${r.apply?.error ? `: ${r.apply.error}` : ''}); draft ${draft.id} is kept`, { code: 'serves-apply', apply: r.apply })
    out = r.apply?.definition?.commit ? { commit: r.apply.definition.commit } : {}
  }
  await confirmServes(ctx.area, { key: o.key, sha256, by })
  return { ok: true, message: `${o.key}: what it serves is now the text you wrote${out.commit ? ` (${out.commit.slice(0, 10)})` : ''}, confirmed by you.`, sha256, ...out }
}
