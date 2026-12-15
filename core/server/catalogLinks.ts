// Links between braindumps and projects, suggested by the summoner and agreed
// by the owner (user_catalog p7, docs/mycatalog.md *Links*).
//
// A link is one item of a `because`: braindump → project. The summoner's
// workflow `ground` reads the whole catalog at one commit and suggests links,
// each with the sentences of the braindump that say so; drops of links that
// exist, with why; what no project serves; which projects are left without a
// ground. The suggestion waits here, outside Git, until the owner answers each
// link: an agreed set is one commit in the owner's name writing `because` in
// this installation's plan and, where the project is listed there, in
// projects.yaml. A newer suggestion replaces the one before.
//
//   <area>/.local/catalog-links.json   ag.catalog-links.v1
//
// It holds quotations of braindumps that are in the catalog; nothing of a draft.
import { randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { braindumpPath, isBraindumpId, PROJECTS_PATH, summonplanPath } from '../shared/catalog.ts'
import { catalogSnapshot, internals, type CatalogContext, type CatalogSnapshot } from './catalog.ts'
import { noteFollowUp } from './catalogFollowUp.ts'
import { holds, loose, readRules, RULES_PATH, type AnyRule, type RulesFile } from './catalogRules.ts'
import { atomicWrite, readTextOrNull } from './files.ts'
import { git, gitOk } from './git.ts'
import { withLock } from './lock.ts'
import { loadRegistry } from './registry.ts'
import { RequestError } from './workspace.ts'
import { changeBecause } from './yamlDoc.ts'
import { LINKS_SCHEMA, type LinkSuggestion, type LinksView, type ProposedDisclosure, type ProposedLicence, type SuggestedLink } from '../shared/views/catalogLinks.ts'
export { LINKS_SCHEMA, type LinkSuggestion, type LinksView, type ProposedDisclosure, type ProposedLicence, type SuggestedLink } from '../shared/views/catalogLinks.ts'

export const GROUND = { project: 'summoner', workflow: 'ground' } as const

const { commitChanges, checkoutDir, settingFile, needSetting } = internals
const file = (area: string) => join(area, '.local', 'catalog-links.json')
const exists = (p: string) => stat(p).then(() => true, () => false)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown) => typeof v === 'string' ? v.trim() : ''
const inCheckout = <T>(ctx: CatalogContext, f: (dir: string) => Promise<T>) => withLock(settingFile(ctx.area), () => f(checkoutDir(ctx.area)), { what: 'the catalog' })

async function read(area: string): Promise<LinkSuggestion | null> {
  const t = await readTextOrNull(file(area)).catch(() => null)
  if (!t) return null
  try { const s = JSON.parse(t) as LinkSuggestion; return s?.schema === LINKS_SCHEMA ? s : null } catch { return null }
}
const write = (area: string, s: LinkSuggestion) => atomicWrite(file(area), `${JSON.stringify(s, null, 1)}\n`)

// fixes/suggest: what the owner answered is not asked again. A statement is adopted already when rules.yaml has
// the rule it would become (same project or content, same follows; the same default licence) and that rule's
// sentence is still in its braindump at the commit read: the owner said OK to it. A rule whose sentence is gone
// may be proposed again from a new one.
type Subject = { project: string; content?: string; follows: string }
const ruleOf = (rd: RulesFile, x: Subject): AnyRule | undefined => x.content
  ? rd.contents.find(r => r.content === x.content && (r.project ?? '') === x.project && r.follows === x.follows)
  : rd.projects.find(r => r.project === x.project && r.follows === x.follows)
const stands = async (r: AnyRule | null | undefined, textOf: (id: string) => Promise<string | null>) => {
  if (!r) return false
  const t = await textOf(r.source.braindump)
  return t !== null && holds(t, r.source.sentence)
}
const adoptedAs = (r: AnyRule) => ({ by: r.adopted.by, at: r.adopted.at, reason: `adopted already as rule ${r.id}` })
const textsAt = (dir: string, commit: string) => {
  const texts = new Map<string, Promise<string | null>>()
  return (id: string) => { if (!texts.has(id)) texts.set(id, isBraindumpId(id) ? internals.showAt(dir, commit, braindumpPath(id)) : Promise.resolve(null)); return texts.get(id)! }
}
// The suggestion as it waits now: open statements that became rules meanwhile (adopted from another suggestion,
// from an answer or with agdev core catalog rules adopt) are closed in the file, which the publication tool reads too.
async function settled(ctx: CatalogContext): Promise<LinkSuggestion | null> {
  const s0 = await read(ctx.area)
  if (!s0 || (!(s0.disclosure ?? []).some(x => x.state === 'suggested') && s0.licence?.state !== 'suggested')) return s0
  const hit = await inCheckout(ctx, async dir => {
    const rd = readRules(await readTextOrNull(join(dir, RULES_PATH)).catch(() => null))
    const textOf = textsAt(dir, s0.head)
    const by = new Map<number | 'licence', AnyRule>()
    for (const x of s0.disclosure ?? []) { const r = x.state === 'suggested' ? ruleOf(rd, x) : undefined; if (r && await stands(r, textOf)) by.set(x.n, r) }
    if (s0.licence?.state === 'suggested' && rd.licence?.licence === s0.licence.licence && await stands(rd.licence, textOf)) by.set('licence', rd.licence)
    return by
  }).catch(() => new Map<number | 'licence', AnyRule>())
  if (!hit.size) return s0
  return withLock(file(ctx.area), async () => {
    const s = await read(ctx.area)
    if (!s || s.id !== s0.id) return s
    for (const x of s.disclosure ?? []) { const r = hit.get(x.n); if (r && x.state === 'suggested') { x.state = 'agreed'; x.decided = adoptedAs(r) } }
    const lr = hit.get('licence')
    if (lr && s.licence?.state === 'suggested') { s.licence.state = 'agreed'; s.licence.decided = adoptedAs(lr) }
    await write(ctx.area, s)
    return s
  }, { what: 'the link suggestion' })
}
export const readLinkSuggestion = settled
// Where each project is listed, and which braindump paths its because holds there.
// cluster: projects of the cluster made from this catalog elsewhere (cluster_building p2): a
// statement on their disclosure may be proposed; a link (a because here) may not.
function listed(snap: CatalogSnapshot, cluster: Set<string> = new Set()) {
  const plan = new Map((snap.plans.find(p => p.name === snap.setting.plan)?.plan?.entries ?? []).map(e => [e.project, e.because]))
  const shared = new Map((snap.projects.doc?.projects ?? []).map(p => [p.project, p.because]))
  const has = (project: string, path: string) => !!(plan.get(project)?.includes(path) || shared.get(project)?.includes(path))
  const everywhere = (project: string, path: string) => (plan.has(project) || shared.has(project)) && (!plan.has(project) || plan.get(project)!.includes(path)) && (!shared.has(project) || shared.get(project)!.includes(path))
  const known = (project: string) => plan.has(project) || shared.has(project)
  return { plan, shared, has, everywhere, known, disclosable: (project: string) => known(project) || cluster.has(project) }
}

// The run's only write: its suggestion for the whole catalog at the commit it read.
export async function suggestLinks(ctx: CatalogContext, o: { suggestion: unknown; head: string; by: string; run?: string }) {
  if (!o.by.trim()) throw new RequestError(400, 'a suggestion needs its author (--author)')
  if (!/^[0-9a-f]{7,40}$/.test(o.head ?? '')) throw new RequestError(400, '--head <commit> is required: the catalog commit the suggestion was made on')
  const raw = isObj(o.suggestion) ? o.suggestion : null
  if (!raw) throw new RequestError(400, 'the suggestion is a JSON object: {"links": [{"braindump", "project", "quote"}], "drop": [...], "uncovered": [...], "ungrounded": [...]}')
  const snap = await catalogSnapshot(ctx, { maxAgeMs: 0 })
  const l = listed(snap, await clusterSet(ctx, snap))
  const problems: string[] = []
  const list = (k: string) => Array.isArray(raw[k]) ? raw[k] as unknown[] : []
  const out: SuggestedLink[] = []
  let existing = 0, adopted = 0
  const disclosure: ProposedDisclosure[] = []
  let licence: ProposedLicence | null = null
  const prev = await read(ctx.area)
  const head = await inCheckout(ctx, async dir => {
    const r = await git(dir, ['rev-parse', '--verify', '--quiet', `${o.head}^{commit}`])
    if (r.code !== 0) throw new RequestError(404, `the catalog has no commit ${o.head}`)
    const head = r.stdout.trim()
    const textOf = textsAt(dir, head)
    const rd = readRules(await readTextOrNull(join(dir, RULES_PATH)).catch(() => null))
    const seen = new Set<string>()
    // Adopted already (the rule stands): counted once per rule, not kept.
    const isAdopted = async (x: Subject) => { const r = ruleOf(rd, x); if (!r || !await stands(r, textOf)) return false; if (!seen.has(r.id)) { seen.add(r.id); adopted++ } return true }
    for (const [i, x] of list('links').entries()) {
      const at = `links[${i + 1}]`
      if (!isObj(x)) { problems.push(`${at}: not an object`); continue }
      const b = str(x.braindump).replace(/^\/+|\/+$/g, ''), p = str(x.project), quote = str(x.quote)
      const text = await textOf(b)
      if (text === null) { problems.push(`${at}: no braindump "${b}" in the catalog at ${head.slice(0, 7)}`); continue }
      if (!l.known(p)) { problems.push(`${at}: project "${p}" is neither in the plan ${snap.setting.plan || '(none)'} nor in ${PROJECTS_PATH}`); continue }
      if (!quote) { problems.push(`${at} (${b} → ${p}): a link needs the sentences of the braindump that say so (quote)`); continue }
      if (!holds(text, quote)) { problems.push(`${at} (${b} → ${p}): the quote is not in the braindump's text at ${head.slice(0, 7)}; copy the sentences as they are written`); continue }
      if (out.some(y => y.kind === 'add' && y.braindump === b && y.project === p)) continue
      if (l.everywhere(p, braindumpPath(b))) { existing++; continue }
      out.push({ n: 0, kind: 'add', braindump: b, project: p, quote: loose(quote).slice(0, 2000), ...(str(x.why) ? { why: str(x.why).slice(0, 1000) } : {}), state: 'suggested' })
    }
    for (const [i, x] of list('drop').entries()) {
      const at = `drop[${i + 1}]`
      if (!isObj(x)) { problems.push(`${at}: not an object`); continue }
      const b = str(x.braindump).replace(/^\/+|\/+$/g, ''), p = str(x.project)
      if (!l.has(p, braindumpPath(b))) { problems.push(`${at}: there is no link ${b} → ${p} to drop`); continue }
      if (!str(x.why)) { problems.push(`${at} (${b} → ${p}): say why the link would be dropped (why)`); continue }
      out.push({ n: 0, kind: 'drop', braindump: b, project: p, why: str(x.why).slice(0, 1000), state: 'suggested' })
    }
    // p8: statements about disclosure, each with its sentence; and the default licence.
    for (const [i, x] of list('disclosure').entries()) {
      const at = `disclosure[${i + 1}]`
      if (!isObj(x)) { problems.push(`${at}: not an object`); continue }
      const b = str(x.braindump).replace(/^\/+|\/+$/g, ''), p = str(x.project), quote = str(x.quote), follows = str(x.follows)
      if (str(x.content)) {
        const content = str(x.content)
        if (!['runs', 'workflows', 'episodes'].includes(content)) { problems.push(`${at}: content is runs, workflows or episodes; "${content}" is none`); continue }
        if (follows !== 'never-publish' && follows !== 'suggest-publish') { problems.push(`${at} (${content}): follows is suggest-publish (the sentence is the criterion for publishing) or never-publish`); continue }
        const text = await textOf(b)
        if (text === null) { problems.push(`${at}: no braindump "${b}" in the catalog at ${head.slice(0, 7)}`); continue }
        if (p && !l.disclosable(p)) { problems.push(`${at}: project "${p}" is neither in the plan ${snap.setting.plan || '(none)'} nor in ${PROJECTS_PATH} nor a project of the cluster made from this catalog`); continue }
        if (!quote || !holds(text, quote)) { problems.push(`${at} (${b}: ${content}${p ? ` of ${p}` : ''} ${follows}): the quote is not in the braindump's text at ${head.slice(0, 7)}; a statement needs the sentence, copied as it is written`); continue }
        if (disclosure.some(y => y.content === content && y.project === p && y.follows === follows)) continue
        if (await isAdopted({ project: p, content, follows })) continue
        disclosure.push({ n: disclosure.length + 1, project: p, content, follows: follows as ProposedDisclosure['follows'], braindump: b, quote: loose(quote).slice(0, 2000), ...(str(x.why) ? { why: str(x.why).slice(0, 1000) } : {}), state: 'suggested' })
        continue
      }
      if (follows !== 'never-publish' && follows !== 'publish') { problems.push(`${at} (${p}): follows is never-publish (stated private) or publish (stated public)`); continue }
      const text = await textOf(b)
      if (text === null) { problems.push(`${at}: no braindump "${b}" in the catalog at ${head.slice(0, 7)}`); continue }
      if (!l.disclosable(p)) { problems.push(`${at}: project "${p}" is neither in the plan ${snap.setting.plan || '(none)'} nor in ${PROJECTS_PATH} nor a project of the cluster made from this catalog`); continue }
      if (!quote || !holds(text, quote)) { problems.push(`${at} (${b}: ${p} ${follows}): the quote is not in the braindump's text at ${head.slice(0, 7)}; a statement needs the sentence, copied as it is written`); continue }
      if (disclosure.some(y => !y.content && y.project === p && y.follows === follows)) continue
      if (await isAdopted({ project: p, follows })) continue
      disclosure.push({ n: disclosure.length + 1, project: p, follows, braindump: b, quote: loose(quote).slice(0, 2000), ...(str(x.why) ? { why: str(x.why).slice(0, 1000) } : {}), state: 'suggested' })
    }
    if (isObj(raw.licence)) {
      const x = raw.licence, b = str(x.braindump).replace(/^\/+|\/+$/g, ''), quote = str(x.quote), lic = str(x.licence)
      const text = await textOf(b)
      if (!/^[A-Za-z0-9][A-Za-z0-9.+-]{1,63}$/.test(lic)) problems.push(`licence: "${lic}" is not an SPDX id`)
      else if (text === null) problems.push(`licence: no braindump "${b}" in the catalog at ${head.slice(0, 7)}`)
      else if (!quote || !holds(text, quote)) problems.push(`licence (${b}): the quote is not in the braindump's text at ${head.slice(0, 7)}`)
      else if (rd.licence?.licence === lic && await stands(rd.licence, textOf)) adopted++
      else licence = { licence: lic, braindump: b, quote: loose(quote).slice(0, 2000), ...(str(x.why) ? { why: str(x.why).slice(0, 1000) } : {}), state: 'suggested' }
    }
    // What the owner declined in the suggestion this one replaces stays declined while the braindump it was read
    // from has the same text: the same words are not asked twice.
    if (prev) {
      const before = textsAt(dir, prev.head)
      const same = async (b: string) => { const t = await textOf(b); return t !== null && t === await before(b) }
      for (const x of out) {
        const y = prev.links.find(y => y.state === 'declined' && y.kind === x.kind && y.braindump === x.braindump && y.project === x.project)
        if (y && await same(x.braindump)) { x.state = 'declined'; x.decided = y.decided }
      }
      for (const x of disclosure) {
        const y = (prev.disclosure ?? []).find(y => y.state === 'declined' && (y.content ?? '') === (x.content ?? '') && y.project === x.project && y.follows === x.follows && y.braindump === x.braindump)
        if (y && await same(x.braindump)) { x.state = 'declined'; x.decided = y.decided }
      }
      const pl = prev.licence
      if (licence && pl?.state === 'declined' && pl.licence === licence.licence && pl.braindump === licence.braindump && await same(licence.braindump)) { licence.state = 'declined'; licence.decided = pl.decided }
    }
    return head
  })
  const uncovered: LinkSuggestion['uncovered'] = []
  for (const [i, x] of list('uncovered').entries()) {
    if (!isObj(x) || !snap.braindumps.some(b => b.id === str(x.braindump))) { problems.push(`uncovered[${i + 1}]: no braindump "${isObj(x) ? str(x.braindump) : ''}"`); continue }
    uncovered.push({ braindump: str(x.braindump), why: str(x.why).slice(0, 1000) })
  }
  const ungrounded = list('ungrounded').map(x => str(x)).filter(Boolean)
  for (const p of ungrounded) if (!l.known(p)) problems.push(`ungrounded: project "${p}" is neither in the plan nor in ${PROJECTS_PATH}`)
  if (problems.length) throw new RequestError(400, `the suggestion was not taken; nothing was kept:\n${problems.map(p => `  ${p}`).join('\n')}`)
  out.forEach((x, i) => { x.n = i + 1 })
  const s: LinkSuggestion = { schema: LINKS_SCHEMA, id: `ls-${head.slice(0, 12)}-${randomBytes(3).toString('hex')}`, head, at: new Date().toISOString(), by: o.by.trim(), ...(o.run ? { run: o.run } : {}),
    links: out, uncovered, ungrounded, ...(str(raw.note) ? { note: str(raw.note).slice(0, 2000) } : {}), existing, ...(adopted ? { adopted } : {}), disclosure, licence }
  await withLock(file(ctx.area), () => write(ctx.area, s), { what: 'the link suggestion' })
  const adds = out.filter(x => x.kind === 'add').length
  const priv = disclosure.filter(x => !x.content && x.follows === 'never-publish').length
  const onContent = disclosure.filter(x => x.content).length
  const lic = licence as ProposedLicence | null
  return { ok: true, message: `Kept the suggestion for catalog ${head.slice(0, 7)}: ${adds} link${adds === 1 ? '' : 's'} to add, ${out.length - adds} to drop, ${uncovered.length} braindump${uncovered.length === 1 ? '' : 's'} no project serves, ${ungrounded.length} project${ungrounded.length === 1 ? '' : 's'} without a ground${existing ? `; ${existing} named link${existing === 1 ? ' exists' : 's exist'} already` : ''}; ${disclosure.length - onContent} statement${disclosure.length - onContent === 1 ? '' : 's'} on disclosure (${priv} private, ${disclosure.length - onContent - priv} public)${onContent ? `, ${onContent} on run records, workflows or episodes` : ''}${lic ? `, the default licence ${lic.licence}` : ''}${adopted ? `; ${adopted} statement${adopted === 1 ? ' is' : 's are'} adopted already and not asked again` : ''}. Nothing is written to any because or rule until the owner agrees on the Catalog page${priv ? '; a project proposed private is refused by the publication tool from now on, until the owner answers No' : ''}.`, suggestion: s }
}

export async function linksView(ctx: CatalogContext, snap: CatalogSnapshot): Promise<LinksView> {
  const s = await settled(ctx)
  const l = listed(snap, await clusterSet(ctx, snap))
  const ids = new Set(snap.braindumps.map(b => b.id))
  if (!s) return { suggestion: null, pending: snap.braindumps.filter(b => ![...l.plan.values(), ...l.shared.values()].some(bc => bc.includes(b.path))).map(b => b.id) }
  const pending = await inCheckout(ctx, async dir => {
    const out: string[] = []
    for (const b of snap.braindumps) if (!b.updated || (b.updated.commit !== s.head && !await internals.isAfter(dir, s.head, b.updated.commit))) out.push(b.id)
    return out
  })
  // What is gone by now is shown as such, never written.
  const links = s.links.map(x => x.state === 'suggested' && (!ids.has(x.braindump) || !l.known(x.project)) ? { ...x, state: 'gone' as const } : x)
  const disclosure = (s.disclosure ?? []).map(x => x.state === 'suggested' && (!ids.has(x.braindump) || ((!x.content || x.project) && !l.disclosable(x.project))) ? { ...x, state: 'gone' as const } : x)
  return { suggestion: { ...s, links, disclosure, uncovered: s.uncovered.filter(u => ids.has(u.braindump)), open: links.filter(x => x.state === 'suggested').length, openDisclosure: disclosure.filter(x => x.state === 'suggested').length + (s.licence?.state === 'suggested' ? 1 : 0), behind: s.head !== snap.head }, pending }
}
async function clusterSet(ctx: CatalogContext, snap: CatalogSnapshot): Promise<Set<string>> {
  return new Set((await (await import('./catalogCluster.ts')).clusterProjects(ctx, snap.setting).catch(() => [])).map(p => p.project))
}
export async function links(ctx: CatalogContext, o: { maxAgeMs?: number } = {}) { return linksView(ctx, await catalogSnapshot(ctx, o)) }

// ensure_notification p2: what the person reviewed, exactly. A mutation names the suggestion it was shown (`suggestion`)
// and every item it acts on with its category (`selection`: n and add/drop). It is checked under the suggestion's lock
// before any write: another suggestion (a replacement), an item number it does not have, a changed category or an item
// answered differently is refused with a reload path. The same answer again returns the first outcome.
export interface LinkSelection { suggestion: string; selection: { n: number; kind: 'add' | 'drop' }[] }
export function needSelection(v: { suggestion?: unknown; selection?: unknown; numbers?: unknown }): LinkSelection {
  const sid = typeof v.suggestion === 'string' ? v.suggestion.trim() : ''
  if (!sid) throw new RequestError(400, 'name the suggestion you were shown (suggestion: its id); reload the Catalog page', { code: 'selection-unbound' })
  if (!Array.isArray(v.selection) || !v.selection.length) throw new RequestError(400, 'name every link you answer with its number and category (selection: [{n, kind}])', { code: 'selection-unbound' })
  const sel = v.selection.map(x => ({ n: Number((x as { n?: unknown })?.n), kind: (x as { kind?: unknown })?.kind as 'add' | 'drop' }))
  if (sel.some(x => !Number.isInteger(x.n) || (x.kind !== 'add' && x.kind !== 'drop'))) throw new RequestError(400, 'each selected link is {n: <number>, kind: add|drop}')
  if (new Set(sel.map(x => x.n)).size !== sel.length) throw new RequestError(400, 'a link is named twice')
  return { suggestion: sid, selection: sel }
}
type Pick = { chosen: SuggestedLink[]; repeat: SuggestedLink[] }
const pick = (s: LinkSuggestion, o: LinkSelection, answer: 'agreed' | 'declined', author: string): Pick => {
  if (s.id !== o.suggestion) throw new RequestError(409, `the links shown (${o.suggestion}) were replaced by suggestion ${s.id}: reload and answer the new one`, { code: 'suggestion-replaced', current: s.id })
  const missing = o.selection.filter(x => !s.links.some(y => y.n === x.n)).map(x => x.n)
  if (missing.length) throw new RequestError(404, `suggestion ${s.id} has no link ${missing.join(', ')} (it has 1 to ${s.links.length})`)
  const chosen: SuggestedLink[] = [], repeat: SuggestedLink[] = []
  const wrong: string[] = []
  for (const x of o.selection) {
    const l = s.links.find(y => y.n === x.n)!
    if (l.kind !== x.kind) { wrong.push(`${x.n} is ${l.kind === 'add' ? 'an addition' : 'a removal'}, not ${x.kind === 'add' ? 'an addition' : 'a removal'}`); continue }
    if (l.state === 'suggested') chosen.push(l)
    else if (l.state === answer && l.decided?.by === author) repeat.push(l) // the same answer again: its first outcome
    else wrong.push(`${x.n} (${l.state}${l.decided ? ` by ${l.decided.by}` : ''})`)
  }
  if (wrong.length) throw new RequestError(409, `not as shown: ${wrong.join(', ')}; reload the Catalog page`, { code: 'selection-stale' })
  return { chosen, repeat }
}

// One click is one commit in the owner's name. `all` is every suggested addition; a drop is agreed by its number.
export async function agreeLinks(ctx: CatalogContext, o: LinkSelection & { author: string }) {
  if (!o.author.trim()) throw new RequestError(400, 'agreeing a link needs your name: it is written in your name')
  const setting = await needSetting(ctx)
  return withLock(file(ctx.area), async () => {
    const s = await read(ctx.area)
    if (!s) throw new RequestError(404, 'no links are suggested (agdev core catalog links request)')
    const { chosen, repeat } = pick(s, o, 'agreed', o.author.trim())
    if (!chosen.length) return { ok: true, duplicate: true, message: `Already agreed: ${repeat.map(x => x.n).join(', ')}${repeat[0]?.decided?.commit ? ` (${repeat[0].decided.commit.slice(0, 7)})` : ''}.`, commit: repeat[0]?.decided?.commit ?? null, changed: false, written: repeat.map(x => x.n), gone: [] as number[] }
    const planFile = setting.plan ? summonplanPath(setting.plan) : null
    const written: SuggestedLink[] = [], gone = new Map<number, string>()
    const r = await commitChanges(ctx, setting, async dir => {
      written.length = 0; gone.clear()
      const head = (await gitOk(dir, ['rev-parse', 'HEAD'])).trim()
      const add = new Map<string, string[]>(), drop = new Map<string, string[]>()
      for (const x of chosen) {
        if (!await exists(join(dir, braindumpPath(x.braindump)))) { gone.set(x.n, `braindump ${x.braindump} is no longer in the catalog`); continue }
        const m = x.kind === 'add' ? add : drop
        m.set(x.project, [...(m.get(x.project) ?? []), braindumpPath(x.braindump)])
      }
      const changes: { path: string; text: string }[] = []
      const touched = new Set<string>()
      for (const [path, key] of [[planFile, 'entries'], [PROJECTS_PATH, 'projects']] as const) {
        if (!path) continue
        const t = await readTextOrNull(join(dir, path))
        if (t === null) continue
        const c = changeBecause(t, key, add, drop, key === 'entries' ? head : undefined)
        if (!c) throw new RequestError(409, `${path} cannot be read as YAML: nothing was written`)
        if (c.changed.length) changes.push({ path, text: c.text })
        for (const e of c.changed) touched.add(e.entry)
        // A project listed in this file counts as found even when its because already said so.
        for (const p of [...add.keys(), ...drop.keys()]) if (new RegExp(`^\\s*-?\\s*project:\\s*["']?${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']?\\s*$`, 'm').test(t)) touched.add(p)
      }
      for (const x of chosen) {
        if (gone.has(x.n)) continue
        if (!touched.has(x.project)) gone.set(x.n, `project ${x.project} is no longer in the plan or in ${PROJECTS_PATH}`)
        else written.push(x)
      }
      return changes
    }, o.author, () => [`${written.every(x => x.kind === 'add') ? 'Agree' : 'Change'} ${written.length} link${written.length === 1 ? '' : 's'}: ${written.slice(0, 4).map(x => `${x.braindump} ${x.kind === 'add' ? '→' : '✕'} ${x.project}`).join(', ')}${written.length > 4 ? ', …' : ''}`, '',
      ...written.map(x => `${x.kind === 'add' ? 'because +' : 'because -'} ${x.project}: ${braindumpPath(x.braindump)}`), '',
      `Suggested by ${s.by}${s.run ? ` (${s.run})` : ''} on catalog ${s.head.slice(0, 12)}; agreed by ${o.author.trim()}.`].join('\n'))
    const at = new Date().toISOString()
    for (const x of s.links) {
      if (gone.has(x.n)) { x.state = 'gone'; x.decided = { by: o.author.trim(), at, reason: gone.get(x.n) } }
      else if (written.includes(x)) { x.state = 'agreed'; x.decided = { by: o.author.trim(), at, commit: r.commit } }
    }
    await write(ctx.area, s)
    // A review reads the projects its braindump grounds: the follow-up asks for it again, then for the index.
    if (r.changed) for (const b of new Set(written.map(x => x.braindump))) await noteFollowUp(ctx.area, { review: b, by: o.author.trim() })
    return { ok: true, message: `${written.length ? `${r.changed ? 'Wrote' : 'Already written:'} ${written.length} link${written.length === 1 ? '' : 's'} (${r.commit.slice(0, 7)}): ${written.map(x => `${x.braindump} ${x.kind === 'add' ? '→' : '✕'} ${x.project}`).join(', ')}.` : 'Nothing was written.'}${gone.size ? ` Dropped, not written: ${[...gone.values()].join('; ')}.` : ''}${r.changed ? ' The summoner reviews the braindumps whose links changed within a few minutes.' : ''}`,
      commit: r.changed ? r.commit : null, changed: r.changed, written: written.map(x => x.n), gone: [...gone.keys()] }
  }, { what: 'the link suggestion' })
}

export async function declineLinks(ctx: CatalogContext, o: LinkSelection & { author: string }) {
  if (!o.author.trim()) throw new RequestError(400, 'declining a link needs your name')
  return withLock(file(ctx.area), async () => {
    const s = await read(ctx.area)
    if (!s) throw new RequestError(404, 'no links are suggested')
    const { chosen, repeat } = pick(s, o, 'declined', o.author.trim())
    if (!chosen.length) return { ok: true, duplicate: true, message: `Already declined: ${repeat.map(x => x.n).join(', ')}.`, declined: repeat.map(x => x.n) }
    for (const x of chosen) { x.state = 'declined'; x.decided = { by: o.author.trim(), at: new Date().toISOString() } }
    await write(ctx.area, s)
    return { ok: true, message: `Declined ${chosen.length} suggested link${chosen.length === 1 ? '' : 's'}; nothing was written.`, declined: chosen.map(x => x.n) }
  }, { what: 'the link suggestion' })
}

// What a request for the summoner's workflow `ground` says; the caller queues it (one open request per head).
export async function linksRequest(ctx: CatalogContext, o: { by?: string } = {}) {
  const snap = await catalogSnapshot(ctx, { maxAgeMs: 0 })
  if (!snap.braindumps.length) throw new RequestError(409, 'the catalog has no braindump: there is nothing to link')
  const reg = await loadRegistry(ctx.registryFile)
  const ws = reg.workspaces.find(w => w.id === GROUND.project || w.project === GROUND.project)
  if (!ws) throw new RequestError(409, `no ${GROUND.project} here to suggest links: run agdevctl bootstrap-projects first`)
  const repo = `${snap.setting.repository.owner}/${snap.setting.repository.name}`
  const text = `# Suggest which braindump grounds which project\n\nFor the catalog ${repo} at head ${snap.head}: for every project of the plan ${snap.setting.plan || '(none named)'} and of ${PROJECTS_PATH}, the braindumps that ground it, each with the sentences that say so; links that exist and that you would drop; braindumps no project serves; projects left without a ground. Put it with \`agdev core catalog links suggest\` (agent/ground.md). The owner agrees per link on the Catalog page; write no plan and do not read braindumps/archive/.\n\n(Requested from the Catalog page${o.by ? ` by ${o.by}` : ''}: ${snap.braindumps.length} braindump${snap.braindumps.length === 1 ? '' : 's'}.)\n`
  return { ok: true, head: snap.head, workspace: ws.id, workflow: GROUND.workflow, text, receipt: `catalog-ground-${snap.head.slice(0, 12)}` }
}

// p8: the owner's answer to a statement on disclosure (by its number) or to the default licence ('licence').
// OK adopts the rule (one commit of rules.yaml in the owner's name); No keeps nothing, and lifts the refusal of a proposed never-publish.
export async function answerDisclosure(ctx: CatalogContext, o: { suggestion: string; n: number | 'licence'; agree: boolean; author: string }) {
  if (!o.author.trim()) throw new RequestError(400, 'answering needs your name')
  if (!o.suggestion?.trim()) throw new RequestError(400, 'name the suggestion you were shown (suggestion: its id); reload the Catalog page', { code: 'selection-unbound' })
  const { adoptRule } = await import('./catalogRules.ts')
  return withLock(file(ctx.area), async () => {
    const s = await read(ctx.area)
    if (!s) throw new RequestError(404, 'nothing is suggested')
    if (s.id !== o.suggestion) throw new RequestError(409, `the statements shown (${o.suggestion}) were replaced by suggestion ${s.id}: reload and answer the new one`, { code: 'suggestion-replaced', current: s.id })
    const x = o.n === 'licence' ? s.licence : (s.disclosure ?? []).find(y => y.n === o.n)
    if (!x) throw new RequestError(404, o.n === 'licence' ? 'no default licence is proposed' : `the suggestion has no statement ${o.n}`)
    if (x.state !== 'suggested') {
      if (x.state === (o.agree ? 'agreed' : 'declined') && x.decided?.by === o.author.trim()) return { ok: true, duplicate: true, message: `Already ${x.state}${x.decided.commit ? ` (${x.decided.commit.slice(0, 7)})` : ''}.` }
      throw new RequestError(409, `already answered (${x.state}${x.decided ? ` by ${x.decided.by}` : ''}); reload the Catalog page`, { code: 'selection-stale' })
    }
    const at = new Date().toISOString()
    let message: string
    if (o.agree) {
      const r = await adoptRule(ctx, 'content' in x && x.content ? { content: x.content, ...(x.project ? { project: x.project } : {}), follows: x.follows, source: { braindump: x.braindump, commit: s.head, sentence: x.quote }, author: o.author, proposedBy: s.by }
        : 'project' in x ? { project: x.project, follows: x.follows, source: { braindump: x.braindump, commit: s.head, sentence: x.quote }, author: o.author, proposedBy: s.by }
        : { follows: 'default-licence', licence: x.licence, source: { braindump: x.braindump, commit: s.head, sentence: x.quote }, author: o.author, proposedBy: s.by })
      x.state = 'agreed'; x.decided = { by: o.author.trim(), at, commit: r.commit }
      message = r.message
    } else {
      x.state = 'declined'; x.decided = { by: o.author.trim(), at }
      message = 'content' in x && x.content ? `Declined: nothing follows for ${x.content}${x.project ? ` of ${x.project}` : ''} from this sentence${x.follows === 'never-publish' ? '; the publication tool no longer refuses them on this proposal' : ''}.`
        : 'project' in x ? `Declined: nothing follows for ${x.project} from this sentence${x.follows === 'never-publish' ? '; the publication tool no longer refuses it on this proposal' : ''}.` : 'Declined: no default licence is adopted.'
    }
    await write(ctx.area, s)
    return { ok: true, message }
  }, { what: 'the link suggestion' })
}
