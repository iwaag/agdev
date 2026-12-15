// The person's requests a managed service owns (ensure_notification p3, docs/person-requests.md *Service providers*).
//
// A project service may declare `requests: <path>` in project.yaml. WFE's collector reads that path on the service's
// port: the service lists, from its own durable records, every open request it owns that needs the person — never an
// optional offer, a notice or news, and never anything it read from WFE's aggregate. Each provider is its own reader
// scope (`service.<project>.<service>`): only its own complete answer can close its rows.
//
// Pure: the contract and its check, shared by the collector, the CLI and tests. The provider names the request, its
// opening and revision and why the person is needed; WFE derives the namespace, the decider and the scope. An invalid
// or partial answer is not an answer: the scope fails and its last good rows stay.
import { validAssignment, type Assignment } from './assignment.ts'

export const PROVIDER_SCHEMA = 'agdev.person-requests.v1'
export const PROVIDER_MAX_ROWS = 100
export const PROVIDER_MAX_BYTES = 256 * 1024
export const PROVIDER_KINDS = ['decision', 'question', 'review', 'action'] as const
export type ProviderKind = typeof PROVIDER_KINDS[number]
// a required request needs a basis that says why the person; routine and manual are never a service's to claim
export const PROVIDER_BASES = ['reserved', 'person-only', 'policy', 'delegation', 'workflow'] as const

const NATIVE = /^[A-Za-z0-9][A-Za-z0-9:._/#@+-]{0,159}$/
const OPENING = /^[A-Za-z0-9][A-Za-z0-9:._+-]{0,63}$/
// a WFE run question or review the item relays (Guild's intake question keeps its run question's ID)
const ALIAS = /^(question|review|handoff):[^\s]{1,300}$/

export interface ProviderItem {
  id: string            // the provider's own ID of the subject (a Guild request, an expo, a batch)
  opening: string       // this opening of it: a new opening (re-asked, replaced) is a new request
  revision: string | null // the subject's revision shown; the provider's action refuses another
  kind: ProviderKind
  text: string          // a safe summary: what the person must do (no private content, no full message)
  since: string         // when this opening began (ISO)
  assignment: Assignment
  waits: string | null  // what waits on it, in words
  affects: string[]     // the work that waits (requests, runs, expos)
  action: { url: string; label: string | null }
  alias: string | null  // a WFE request ID this item is a specialized action of: one row, never two
}
export interface ProviderAnswer { at: string; items: ProviderItem[] }

const s = (v: unknown, what: string, max: number): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${what} is required`)
  const t = v.trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
const iso = (v: unknown, what: string): string => {
  const t = s(v, what, 40)
  if (Number.isNaN(Date.parse(t))) throw new Error(`${what} is not a time`)
  return t
}

// Check one provider's answer. Throws on anything partial or invalid (the caller marks the scope failed).
export function parseProviderAnswer(body: unknown, person: string | null, provider: { project: string; service: string }): ProviderAnswer {
  const o = (body ?? {}) as Record<string, unknown>
  if (o.schema !== PROVIDER_SCHEMA) throw new Error(`schema is not ${PROVIDER_SCHEMA}`)
  if (o.complete !== true) throw new Error(`the provider says its list is incomplete${typeof o.error === 'string' ? `: ${o.error.slice(0, 200)}` : ''}`)
  const at = iso(o.at, 'at')
  if (!Array.isArray(o.requests)) throw new Error('requests is a list')
  if (o.requests.length > PROVIDER_MAX_ROWS) throw new Error(`more than ${PROVIDER_MAX_ROWS} requests: the provider lists only what needs the person`)
  const seen = new Set<string>()
  const items = o.requests.map((r: unknown, i: number): ProviderItem => {
    const x = (r ?? {}) as Record<string, unknown>
    const where = `requests[${i}]`
    try {
      const id = s(x.id, 'id', 200)
      if (!NATIVE.test(id)) throw new Error(`id "${id}" is not a native ID (${NATIVE.source})`)
      const opening = s(x.opening, 'opening', 80)
      if (!OPENING.test(opening)) throw new Error(`opening "${opening}" is not an opening (${OPENING.source})`)
      if (seen.has(`${id}@${opening}`)) throw new Error(`${id}@${opening} is listed twice`)
      seen.add(`${id}@${opening}`)
      const kind = String(x.kind) as ProviderKind
      if (!(PROVIDER_KINDS as readonly string[]).includes(kind)) throw new Error(`kind is ${PROVIDER_KINDS.join(', ')}`)
      const a = (x.assignment ?? {}) as Record<string, unknown>
      if (a.party !== undefined && a.party !== 'person') throw new Error('a provider lists only the person\'s requests (assignment.party person)')
      if (!(PROVIDER_BASES as readonly string[]).includes(String(a.basis))) throw new Error(`assignment.basis is ${PROVIDER_BASES.join(', ')}: why only the person`)
      if (!Array.isArray(a.evidence) || !a.evidence.length) throw new Error('assignment.evidence names the instruction, consultation or authority that needs the person')
      // the decider is the installation's person, whatever the provider says; the provider is the requester
      const assignment = validAssignment({ party: 'person', basis: a.basis, reason: a.reason, evidence: a.evidence, scope: a.scope, blocks: a.blocks, decider: person, requester: `${provider.project}/${provider.service}` })
      const act = (x.action ?? {}) as Record<string, unknown>
      const url = s(act.url, 'action.url', 1000)
      if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error('action.url is an absolute http(s) link to where the person acts')
      const alias = x.alias === undefined || x.alias === null || x.alias === '' ? null : s(x.alias, 'alias', 400)
      if (alias && !ALIAS.test(alias)) throw new Error(`alias "${alias}" is not a WFE request ID (question:…, review:…, handoff:…)`)
      const affects = x.affects === undefined || x.affects === null ? [] : x.affects
      if (!Array.isArray(affects) || affects.some(y => typeof y !== 'string')) throw new Error('affects is a list of names')
      return {
        id, opening, revision: x.revision === undefined || x.revision === null || x.revision === '' ? null : s(String(x.revision), 'revision', 80),
        kind, text: s(x.text, 'text', 600), since: iso(x.since, 'since'), assignment,
        waits: x.waits === undefined || x.waits === null || x.waits === '' ? null : s(x.waits, 'waits', 300),
        affects: (affects as string[]).slice(0, 20).map(y => y.slice(0, 200)),
        action: { url, label: act.label === undefined || act.label === null || act.label === '' ? null : s(act.label, 'action.label', 80) },
        alias,
      }
    } catch (e) { throw new Error(`${where}: ${(e as Error).message}`) }
  })
  return { at, items }
}

// The scope and request ID WFE gives a provider's item: the namespace is the registered source, never the provider's.
export const providerScope = (project: string, service: string) => `service.${project}.${service}`
export const providerRequestId = (project: string, service: string, it: Pick<ProviderItem, 'id' | 'opening'>) => `service:${project}/${service}/${it.id}@${it.opening}`
