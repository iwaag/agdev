// Where a shared workflow comes from (workflow_oriented p3 ex2, docs/shared-workflows.md *Where a
// workflow comes from*): the checks a put makes of its origin, and a person's taking of it.
//
// - A braindump entry's passage must be in that braindump at the catalog's head: a put whose passage
//   is not is refused, naming the nearest lines (the editor said so; the store did not check).
// - A wish's quote is checked against what it names where the service can read it: a conversation's
//   message (<conversation>#<message>) or a run's request (<project>/<workflow>/<run>). A text given at
//   the save is its own quote.
// - A person's approved review of a make-workflow draft, when the run's request was a person's, and a
//   person's save from #/shared of one that is marked, add a wish: the person has taken it as theirs.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseDocument } from 'yaml'
import { saidRef, type SharedDef, type WishOrigin } from '../shared/sharedWorkflow.ts'

const squash = (t: string) => t.replace(/\s+/g, '')

// The lines of `text` nearest to `passage` (character bigrams), for a refusal that helps.
export function nearestLines(text: string, passage: string, n = 2): { line: number; text: string }[] {
  const grams = (t: string) => { const s = squash(t); const g = new Map<string, number>(); for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); g.set(k, (g.get(k) ?? 0) + 1) } return g }
  const p = grams(passage)
  const size = [...p.values()].reduce((a, b) => a + b, 0) || 1
  return text.split('\n').map((t, i) => {
    const g = grams(t)
    let common = 0
    for (const [k, c] of g) common += Math.min(c, p.get(k) ?? 0)
    const total = [...g.values()].reduce((a, b) => a + b, 0)
    // Overlap relative to the shorter of the two: a heading the passage paraphrases counts.
    return { line: i + 1, text: t.trim(), common, score: total && common >= 3 ? common / Math.min(size, total) : 0 }
  }).filter(x => x.text && x.score > 0.3).sort((a, b) => b.score - a.score || b.common - a.common).slice(0, n).map(({ line, text }) => ({ line, text: text.length > 160 ? `${text.slice(0, 160)}…` : text }))
}

// The words a `said` names, when this installation can read them; null when it cannot (said so in notes).
async function saidText(area: string, said: string): Promise<{ text: string; where: string } | { missing: string } | null> {
  const ref = saidRef(said)
  if (!ref) return null
  if ('conv' in ref) {
    const file = join(area, '.local', 'conversations', 'conversations.sqlite')
    if (!existsSync(file)) return null
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const row = db.prepare('SELECT conv, role, author, text FROM messages WHERE id = ?').get(ref.message) as { conv: string; role: string; author: string; text: string } | undefined
      if (!row || row.conv !== ref.conv) return { missing: `message #${ref.message} is not in conversation ${ref.conv}` }
      return { text: row.text, where: `message #${ref.message} of ${ref.conv} (${row.role} ${row.author})` }
    } finally { db.close() }
  }
  const { loadRegistry } = await import('./registry.ts')
  const reg = await loadRegistry(join(area, 'registry.json')).catch(() => null)
  const w = reg?.workspaces.find(x => x.project === ref.project) ?? reg?.workspaces.find(x => x.id === ref.project)
  if (!w) return null
  const { Workspace } = await import('./workspace.ts')
  const { readRunFile } = await import('./runs.ts')
  try {
    const f = await readRunFile(new Workspace(w), { workflow: ref.workflow, run: ref.run }, 'request.md')
    return { text: f.text, where: `the request of ${said}` }
  } catch { return { missing: `${said} has no readable request here` } }
}

export interface OriginCheck { problems: string[]; notes: string[] }
// What a put checks of a definition's origin (problems refuse it; notes are said).
export async function checkOrigin(area: string, def: SharedDef): Promise<OriginCheck> {
  const problems: string[] = [], notes: string[] = []
  const at = (i: number) => `${def.path}: origin[${i}]`
  for (const [i, o] of def.origin.entries()) {
    if (o.kind === 'braindump') {
      const { nodeProvider, catalogContextOf } = await import('./nodeCatalog.ts')
      if (await nodeProvider(area) !== 'catalog') { notes.push(`${at(i)}: braindump ${o.braindump} is not checked here (no catalog)`); continue }
      const b = await (await import('./catalog.ts')).braindumpAt(await catalogContextOf(area), o.braindump!, 0).catch(() => null)
      if (!b) { problems.push(`${at(i)}: braindump ${o.braindump} is not in the catalog`); continue }
      if (!squash(b.text).includes(squash(o.passage ?? ''))) {
        const near = nearestLines(b.text, o.passage ?? '')
        problems.push(`${at(i)}: the passage is not in braindump ${o.braindump} at the catalog's ${b.head.slice(0, 7)} — copy it as the braindump has it${near.length ? `; nearest: ${near.map(x => `line ${x.line} "${x.text}"`).join('; ')}` : ''}. A braindump that does not say how this work should go is not its origin; a person's own words are (kind: wish).`)
      }
    } else if (o.kind === 'wish') {
      if (!o.said) continue
      const t = await saidText(area, o.said).catch(e => ({ missing: (e as Error).message }))
      if (t === null) { if (saidRef(o.said)) notes.push(`${at(i)}: ${o.said} cannot be read here; its quote is not checked`); continue }
      if ('missing' in t) { problems.push(`${at(i)}: ${t.missing}`); continue }
      if (o.quote && !squash(t.text).includes(squash(o.quote))) {
        const near = nearestLines(t.text, o.quote, 1)
        problems.push(`${at(i)}: the quote is not in ${t.where}${near.length ? `; nearest: "${near[0].text}"` : ''}`)
      }
      if (!o.quote) notes.push(`${at(i)}: a wish of ${o.by} from ${t.where}, not quoted`)
    }
  }
  return { problems, notes }
}

// The file with a person's taking added to its origin (as YAML kept in its form), unless a wish with
// the same `said` is there.
export function withWish(text: string, w: WishOrigin): string {
  const doc = parseDocument(text)
  const origin = (doc.get('origin') as { toJSON?: () => unknown } | undefined)?.toJSON?.() as { kind?: string; said?: string }[] | undefined
  if (origin?.some(x => x.kind === 'wish' && x.said === w.said)) return text
  const entry = { kind: 'wish', by: w.by, ...(w.said ? { said: w.said } : {}), ...(w.quote ? { quote: w.quote } : {}), ...(w.review ? { review: w.review } : {}), ...(w.at ? { at: w.at } : {}) }
  if (doc.has('origin') && Array.isArray(origin)) (doc.get('origin', true) as { items: unknown[] }).items.push(doc.createNode(entry))
  else {
    const map = doc.contents as unknown as { items: { key: { value?: unknown } }[] }
    if (doc.has('origin')) doc.delete('origin')
    const at = Math.max(map.items.findIndex(p => p.key?.value === 'scope'), map.items.findIndex(p => p.key?.value === 'revision'))
    map.items.splice(at + 1, 0, doc.createPair('origin', [entry]) as never)
  }
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false })
}
