// fixes/stall p3 (docs/external-publication.md *One bound choice*): a publication scope question is bound to one
// immutable proposal when it is asked, and settled by one structured decision on exactly that proposal.
//
// The binding (`ScopeBinding`) is WFE's: computed at ask time from the run's proposal file, recorded on the question
// with the event that asked it, and carried unchanged to a parent's delegated question and to a person's linked
// question. The decision (`ScopeDecisionRecord`) is a complete partition of the bound keys in proposal order, with
// who decided, on what authority, and who transmitted it. Words never decide it; WFE renders the canonical
// `agdev-scope-answer` block from the stored decision for readers.
//
// Pure: the reducer, the server's routes and the views share it. Digests are computed by the callers (the reducer has
// no file to read; the server checks the evidence before it asks the reducer).
import { canonicalJson, sha256Plain } from './canonical.ts'

export const SCOPE_PROPOSAL_SCHEMA = 'agdev.publication.v1.scope-proposal'
export const SCOPE_MODES = ['approve-all', 'decline-all', 'select'] as const
export type ScopeMode = typeof SCOPE_MODES[number]

export interface ProposalItem { key: string; repository: string; selection: string; group: string; adds: string[]; because?: string | null; [k: string]: unknown }
export interface ProposalRepository { id: string; candidate_tree: string; source_rev: string; [k: string]: unknown }
// The publication tool's `scope_proposal` (install/agdev-external-publish). `version` (16 hex) is the legacy short
// identity over the repositories' {id, candidate_tree, source_rev} and the items; `digest` covers everything else
// as well (target, baseline, destinations, graph edges, locals, grounds): sha256 over canonical JSON of the proposal
// without `digest` (sorted keys, no whitespace, UTF-8, no ASCII escaping).
export interface ScopeProposalDoc { schema: string; version: string; digest?: string; target?: string; repositories: ProposalRepository[]; items: ProposalItem[]; [k: string]: unknown }

// What a question is bound to. `evidence` is the immutable copy in the asking run's folder (content-addressed);
// `origin` names the publisher's question when this binding was carried to another run (a linked person question).
export interface ScopeBinding {
  schema: 'agdev.scope-binding.v1'
  version: string
  digest: string
  target: string
  keys: string[]
  repositories: string[]
  evidence: string
  event: number // the seq of the question.ask that bound it (in the origin run)
  origin?: { workspace: string; uid: string; run: string; question: string; event: number }
}
export interface ScopeAuthority { kind: 'person' | 'operator' | 'relay'; ref: string }
export interface ScopeDecisionRecord {
  mode: ScopeMode
  version: string
  digest: string
  event: number
  approve: string[]
  decline: string[]
  decider: string
  authority: ScopeAuthority
  transmitter: string
}
// What a route submits: the choice, naming the binding it was shown.
export interface ScopeChoiceInput { mode?: unknown; version?: unknown; digest?: unknown; event?: unknown; approve?: unknown; decline?: unknown }

export class ScopeChoiceError extends Error {
  code: string; detail: Record<string, unknown>
  constructor(code: string, message: string, detail: Record<string, unknown> = {}) { super(message); this.code = code; this.detail = detail }
}
const bad = (code: string, message: string, detail: Record<string, unknown> = {}): never => { throw new ScopeChoiceError(code, message, detail) }

// ---- the proposal ---------------------------------------------------------------------------------------------------

// Python's json.dumps(x, sort_keys=True) with its default separators and ensure_ascii, which the tool's `version` uses.
function pyJson(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (v === true) return 'true'
  if (v === false) return 'false'
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : JSON.stringify(v)
  if (typeof v === 'string') {
    let s = '"'
    for (const ch of v) {
      for (let i = 0; i < ch.length; i++) {
        const c = ch.charCodeAt(i)
        if (c === 0x22) s += '\\"'
        else if (c === 0x5c) s += '\\\\'
        else if (c === 0x0a) s += '\\n'
        else if (c === 0x0d) s += '\\r'
        else if (c === 0x09) s += '\\t'
        else if (c === 0x08) s += '\\b'
        else if (c === 0x0c) s += '\\f'
        else if (c < 0x20 || c > 0x7e) s += c === 0x7f ? '\x7f' : `\\u${c.toString(16).padStart(4, '0')}`
        else s += ch[i]
      }
    }
    return s + '"'
  }
  if (Array.isArray(v)) return `[${v.map(pyJson).join(', ')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o).sort().map(k => `${pyJson(k)}: ${pyJson(o[k])}`).join(', ')}}`
}
const hex = (s: string) => sha256Plain(new TextEncoder().encode(s))
export function proposalVersion(p: Pick<ScopeProposalDoc, 'repositories' | 'items'>): string {
  const repos = p.repositories.map(r => ({ id: r.id, candidate_tree: r.candidate_tree, source_rev: r.source_rev }))
  const items = p.items.map(i => ({ key: i.key, repository: i.repository, selection: i.selection, group: i.group, adds: i.adds, because: i.because ?? null }))
  return hex(pyJson({ repositories: repos, items })).slice(0, 16)
}
export function proposalDigest(p: ScopeProposalDoc): string {
  const { digest: _d, ...rest } = p
  return `sha256:${hex(canonicalJson(rest))}`
}

// The checks a proposal passes before a question is bound to it: the tool's shape, unique identities, the version
// and digest it states recomputed, a target. A proposal from before p3 (no digest, no target) binds nothing new.
export function checkProposal(raw: unknown, where: string): ScopeProposalDoc {
  const o = raw as ScopeProposalDoc
  if (!o || typeof o !== 'object' || Array.isArray(o)) bad('scope-proposal-invalid', `${where} is not a JSON object`)
  if (o.schema !== SCOPE_PROPOSAL_SCHEMA) bad('scope-proposal-invalid', `${where} is ${String(o.schema)}, not ${SCOPE_PROPOSAL_SCHEMA}`)
  if (typeof o.version !== 'string' || !/^[0-9a-f]{16}$/.test(o.version)) bad('scope-proposal-invalid', `${where} has no 16-hex version`)
  if (typeof o.target !== 'string' || !o.target) bad('scope-proposal-invalid', `${where} names no target (a proposal written before fixes/stall p3: build again with the installed tool)`)
  if (typeof o.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(o.digest)) bad('scope-proposal-invalid', `${where} has no digest (a proposal written before fixes/stall p3: build again with the installed tool)`)
  if (!Array.isArray(o.repositories) || !o.repositories.length) bad('scope-proposal-invalid', `${where} names no repository`)
  if (!Array.isArray(o.items) || !o.items.length) bad('scope-proposal-invalid', `${where} proposes no item: an unchanged scope needs no question`)
  const repos = new Set<string>()
  for (const r of o.repositories) {
    if (!r || typeof r.id !== 'string' || typeof r.candidate_tree !== 'string' || typeof r.source_rev !== 'string') bad('scope-proposal-invalid', `${where}: a repository needs id, candidate_tree and source_rev`)
    if (repos.has(r.id)) bad('scope-proposal-invalid', `${where} names repository ${r.id} twice`)
    repos.add(r.id)
  }
  if (!repos.has(o.target!)) bad('scope-proposal-invalid', `${where}: the target ${o.target} is not among its repositories`)
  const keys = new Set<string>()
  for (const i of o.items) {
    if (!i || typeof i.key !== 'string' || typeof i.repository !== 'string' || typeof i.selection !== 'string' || typeof i.group !== 'string' || !Array.isArray(i.adds) || i.adds.some(a => typeof a !== 'string')) bad('scope-proposal-invalid', `${where}: an item needs key, repository, selection, group and adds`)
    if (keys.has(i.key)) bad('scope-proposal-invalid', `${where} names item ${i.key} twice`)
    if (i.key !== `${i.repository} ${i.selection}`) bad('scope-proposal-invalid', `${where}: item key ${i.key} is not "<repository> <selection>"`)
    if (!repos.has(i.repository)) bad('scope-proposal-invalid', `${where}: item ${i.key} names repository ${i.repository}, which the proposal does not list`)
    keys.add(i.key)
  }
  const v = proposalVersion(o)
  if (v !== o.version) bad('scope-proposal-invalid', `${where} states version ${o.version}, its content is ${v}`)
  const d = proposalDigest(o)
  if (d !== o.digest) bad('scope-proposal-invalid', `${where} states digest ${o.digest}, its content is ${d}`)
  return o
}
export const evidenceName = (digest: string) => `scope-proposal.${digest.slice(7, 23)}.json`
export function bindingOf(p: ScopeProposalDoc, event: number): ScopeBinding {
  return { schema: 'agdev.scope-binding.v1', version: p.version, digest: p.digest!, target: p.target!, keys: p.items.map(i => i.key), repositories: p.repositories.map(r => r.id), evidence: evidenceName(p.digest!), event }
}

// ---- the decision ---------------------------------------------------------------------------------------------------

// A submitted choice against a binding, normalized to a complete partition in proposal order. Throws
// scope-answer-invalid (shape), stale-proposal (another version, digest or event than the one bound).
export function normalizeChoice(b: Pick<ScopeBinding, 'version' | 'digest' | 'event' | 'keys'>, c: ScopeChoiceInput, where: string): { mode: ScopeMode; approve: string[]; decline: string[] } {
  if (!c || typeof c !== 'object') bad('scope-answer-invalid', `${where}: the choice is not an object`)
  if (typeof c.mode !== 'string' || !(SCOPE_MODES as readonly string[]).includes(c.mode)) bad('scope-answer-invalid', `${where}: say the mode explicitly (approve-all, decline-all or select)`)
  if (c.version !== b.version) bad('stale-proposal', `${where}: the choice names version ${String(c.version ?? 'none')}, the question is bound to ${b.version}`, { version: b.version })
  if (c.digest !== b.digest) bad('stale-proposal', `${where}: the choice names digest ${String(c.digest ?? 'none')}, the question is bound to ${b.digest}`, { digest: b.digest })
  if (c.event !== b.event) bad('stale-proposal', `${where}: the choice names question event ${String(c.event ?? 'none')}, the question was asked at ${b.event}`, { event: b.event })
  const mode = c.mode as ScopeMode
  const list = (k: 'approve' | 'decline'): string[] | null => {
    const v = c[k]
    if (v === undefined || v === null) return null
    if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) bad('scope-answer-invalid', `${where}: ${k} is a list of item keys`)
    return v as string[]
  }
  const approve = list('approve'), decline = list('decline')
  if (mode !== 'select') {
    const all = mode === 'approve-all' ? { mode, approve: [...b.keys], decline: [] as string[] } : { mode, approve: [] as string[], decline: [...b.keys] }
    // A stored decision carries its expansion; a submission that names lists beside approve-all/decline-all
    // contradicts itself unless they are exactly that expansion.
    if ((approve !== null || decline !== null) && (canonicalJson(approve ?? []) !== canonicalJson(all.approve) || canonicalJson(decline ?? []) !== canonicalJson(all.decline))) bad('scope-answer-invalid', `${where}: ${mode} takes no item lists of its own (the items are the bound proposal's); use select to name them`)
    return all
  }
  if (approve === null || decline === null) bad('scope-answer-invalid', `${where}: select names both lists (approve and decline), empty ones included`)
  for (const [k, xs] of [['approve', approve!], ['decline', decline!]] as const) {
    const dup = xs.filter((x, i, a) => a.indexOf(x) !== i)
    if (dup.length) bad('scope-answer-invalid', `${where}: ${k} names ${[...new Set(dup)].join(', ')} more than once`)
  }
  const unknown = [...approve!, ...decline!].filter(k => !b.keys.includes(k))
  if (unknown.length) {
    const near = unknown.map(u => { const m = b.keys.filter(k => k.endsWith(` ${u}`) || k.endsWith(`/${u}`)); return m.length ? `${u} (the key is "${m[0]}")` : u })
    bad('scope-answer-invalid', `${where}: not keys of proposal ${b.version}: ${near.join(', ')}; a path is not a key`, { unknown })
  }
  const overlap = approve!.filter(k => decline!.includes(k))
  if (overlap.length) bad('scope-answer-invalid', `${where}: both approved and declined: ${overlap.join(', ')}`)
  const missing = b.keys.filter(k => !approve!.includes(k) && !decline!.includes(k))
  if (missing.length) bad('scope-answer-invalid', `${where}: neither approved nor declined: ${missing.join(', ')}; omitted items are never approved`, { missing })
  return { mode, approve: b.keys.filter(k => approve!.includes(k)), decline: b.keys.filter(k => decline!.includes(k)) }
}
export const sameChoice = (a: Pick<ScopeDecisionRecord, 'digest' | 'event' | 'approve' | 'decline'>, b: Pick<ScopeDecisionRecord, 'digest' | 'event' | 'approve' | 'decline'>) =>
  a.digest === b.digest && a.event === b.event && canonicalJson(a.approve) === canonicalJson(b.approve) && canonicalJson(a.decline) === canonicalJson(b.decline)

// The canonical text of a decision (the answer's words): a line for people and the block readers parse.
export function renderScopeAnswer(d: Pick<ScopeDecisionRecord, 'mode' | 'version' | 'digest' | 'approve' | 'decline' | 'decider' | 'authority'>): string {
  const head = d.mode === 'approve-all' ? `Approved: every item of scope proposal ${d.version}.`
    : d.mode === 'decline-all' ? `Declined: every item of scope proposal ${d.version}; nothing widens (finish as No change, the declined items written as [[local]]).`
      : `Selected on scope proposal ${d.version}: approve ${d.approve.length}, decline ${d.decline.length}.${d.decline.length ? ' Declined items become [[local]] exclusions; rebuild before staging.' : ''}`
  return [head, `Decided by ${d.decider} (${d.authority.kind}: ${d.authority.ref}); proposal ${d.digest}.`, '',
    '```agdev-scope-answer', JSON.stringify({ version: d.version, digest: d.digest, mode: d.mode, approve: d.approve, decline: d.decline, by: d.decider }), '```'].join('\n')
}
// A choice form to quote in errors and briefs: approve everything of this binding.
export function choiceExample(b: Pick<ScopeBinding, 'version' | 'digest' | 'event'>): string {
  return `--scope approve-all --version ${b.version} --digest ${b.digest} --event ${b.event}  (or --scope select --approve <key>… --decline <key>…, or --scope decline-all)`
}

// The binding as readers show it: what to choose on, with the exact keys and the identity the choice must name.
export function bindingLines(b: ScopeBinding, indent = '  '): string[] {
  return [`${indent}scope proposal ${b.version} (${b.digest}), question event ${b.event}, target ${b.target}${b.origin ? `; relays ${b.origin.run}#${b.origin.question}` : ''}`,
    ...b.keys.map(k => `${indent}  item: ${k}`),
    `${indent}  choose: ${choiceExample(b)}`]
}
export function decisionLines(d: ScopeDecisionRecord, indent = '  '): string[] {
  return [`${indent}decision ${d.mode} on ${d.version} by ${d.decider} (${d.authority.kind}: ${d.authority.ref}; transmitted by ${d.transmitter})`,
    `${indent}  approve ${d.approve.length}: ${d.approve.join(', ') || '—'}`, `${indent}  decline ${d.decline.length}: ${d.decline.join(', ') || '—'}`]
}
