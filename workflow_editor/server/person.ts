// One person per installation (expo p1 ex3; docs/conversations.md "The person").
//
// agdev is one person's cluster: conversations.json `person` names them, once.
// Everything that addresses "the person" means that one. A person named
// differently — by an agent (`--on-behalf-of`, `--to`, `--from`, `--reviewer`),
// another installation, or a browser's old name — is taken as the
// installation's person and recorded so, with the spelling given kept beside
// it. A different spelling is never a reason to refuse, hide or misaddress
// work, and never a second person. An agent's own identity (a project, an
// executor, `omni-agent`, `signaller` …) stays what it is: this is about
// people only.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

let source: { area: string; registryFile?: string } | null = null
let cache: { at: number; person: string | null; agents: Set<string> } | null = null

// The service and the CLI say where the installation's configuration is.
export function usePersonSource(area: string, registryFile?: string): void {
  source = { area, ...(registryFile ? { registryFile } : {}) }
  cache = null
}

// conversations.json "person", read alone.
export function configuredPerson(area: string): string | null {
  try { const p = (JSON.parse(readFileSync(join(area, 'conversations.json'), 'utf8')) as { person?: unknown }).person; return typeof p === 'string' && p.trim() ? p.trim() : null } catch { return null }
}

function read(): { person: string | null; agents: Set<string> } {
  if (!source) return { person: null, agents: new Set() }
  if (cache && Date.now() - cache.at < 5000) return cache
  const agents = new Set<string>()
  if (source.registryFile) {
    try {
      const raw = JSON.parse(readFileSync(source.registryFile, 'utf8')) as { workspaces?: { id?: unknown; project?: unknown; formerly?: unknown }[] }
      for (const w of raw.workspaces ?? []) {
        for (const v of [w.id, w.project, ...(Array.isArray(w.formerly) ? w.formerly : [])]) if (typeof v === 'string' && v) agents.add(v.toLowerCase())
      }
    } catch { /* no registry: names alone decide */ }
  }
  cache = { at: Date.now(), person: configuredPerson(source.area), agents }
  return cache
}

// The installation's person, or null where none is configured (a fixture).
export function thePerson(): string | null { return read().person }

// Names that are agents', never a person's: a registered project or
// workspace, an executor (`<project>-agent`), Omni Agent, the services and
// WFE's own actors.
const AGENTISH = /agent\b|agent$|^omni|^(wfe|cli|executor|signaller|ponderer|warden|curator|summoner|recovery|coordination|observer|system|autolab)$/i
export function isAgentName(name: string, also: readonly (string | null | undefined)[] = []): boolean {
  const n = name.trim()
  if (!n) return false
  if (AGENTISH.test(n)) return true
  if (also.some(a => a && a.trim().toLowerCase() === n.toLowerCase())) return true
  return read().agents.has(n.toLowerCase())
}

// A name given for a person, as it is recorded: the installation's person,
// and the spelling given when it differs. Agents' names, and every name where
// no person is configured, are returned as given.
export function asThePerson(given: string | null | undefined, also: readonly (string | null | undefined)[] = []): { name: string | null; given?: string } {
  const g = typeof given === 'string' ? given.trim() : ''
  const person = thePerson()
  if (!person) return { name: g || null }
  if (!g) return { name: person }
  if (g === person || isAgentName(g, also)) return { name: g }
  return { name: person, given: g }
}
