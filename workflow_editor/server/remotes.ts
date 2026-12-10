// Shared remotes (shared_remote p1, docs/summon.md *Shared remote*): a project whose repositories live on
// another installation's Gitea on the LAN, used in place, never copied into this installation's Gitea.
//
// The registry names such a repository with its origin (`gitea.origin`), so its Gitea id and owner/name never
// mix with this Gitea's. Git reaches every origin with the credential the inventory holds for it
// (`<root>/config/credentials.json`, an active `gitea-token` / `token` entry stored as a file whose target has
// that origin): the installation's Gitea carries one header per origin in its Git environment
// (`Gitea.gitEnv`), so every operation that uses a workspace's or a copy's `origin` remote authenticates to
// whichever server it names. A value never enters a URL, a remote, a Git config file or a record.
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readTextOrNull } from './files.ts'
import { Gitea, originOf, tokenOf, type RemoteTokens } from './gitea.ts'
import { loadRegistry, type RepoEntry } from './registry.ts'

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export const installationRoot = (area: string) => process.env.AGDEV_ROOT || resolve(area, '..', '..')

// The inventory's credential for an origin: its id and value, or null. A named file that cannot be read is an error.
export async function inventoryToken(area: string, origin: string): Promise<{ id: string; token: string } | null> {
  const file = join(installationRoot(area), 'config', 'credentials.json')
  const text = await readTextOrNull(file).catch(() => null)
  if (!text) return null
  let inv: unknown
  try { inv = JSON.parse(text) } catch { return null }
  const creds = isObj(inv) && isObj(inv.credentials) ? inv.credentials : {}
  for (const [id, c] of Object.entries(creds)) {
    if (!isObj(c) || !['gitea-token', 'token'].includes(String(c.type)) || (c.status ?? 'active') !== 'active' || typeof c.target !== 'string' || originOf(c.target) !== origin) continue
    const s = isObj(c.storage) ? c.storage : {}
    const path = typeof s.path === 'string' ? s.path : typeof s.file === 'string' ? s.file : null
    if (s.kind !== 'file' || !path) continue
    const raw = await readFile(path, 'utf8').catch(() => null)
    if (raw === null) throw new Error(`the credential ${id} for ${origin} names ${path}, which cannot be read`)
    return { id, token: tokenOf(raw, path) }
  }
  return null
}

// The origins the registry names besides this Gitea's.
export async function registryOrigins(registryFile: string): Promise<Set<string>> {
  const reg = await loadRegistry(registryFile).catch(() => null)
  return new Set((reg?.repositories ?? []).map(r => r.gitea.origin).filter((o): o is string => !!o))
}

// The service's RemoteTokens: each origin the registry names (and `also`), with its inventory token; an origin
// without one is left out (read anonymously). Kept for ten seconds.
export function remoteTokens(area: string, registryFile: string): RemoteTokens {
  let held: { at: number; key: string; map: Map<string, string> } | null = null
  return async (also?: string) => {
    const extra0 = also ? originOf(also) : null
    if (held && Date.now() - held.at < 10_000 && (!extra0 || held.map.has(extra0))) return held.map
    const origins = await registryOrigins(registryFile)
    const extra = also ? originOf(also) : null
    if (extra) origins.add(extra)
    const key = [...origins].sort().join(' ')
    if (held && held.key === key && Date.now() - held.at < 10_000) return held.map
    const map = new Map<string, string>()
    for (const o of origins) { const t = await inventoryToken(area, o).catch(() => null); if (t) map.set(o, t.token) }
    held = { at: Date.now(), key, map }
    return map
  }
}

// The Gitea a registered repository lives on: this installation's, or its shared remote.
export function giteaOf(local: Gitea, entry: Pick<RepoEntry, 'gitea'> | { gitea: { origin?: string; owner: string } }): Gitea {
  return entry.gitea.origin ? local.remote(entry.gitea.origin, entry.gitea.owner) : local
}

// The clone URL of a registered repository (without credentials).
export const cloneUrlOf = (local: Gitea, entry: Pick<RepoEntry, 'gitea'>) => giteaOf(local, entry).cloneUrl(entry.gitea.owner, entry.gitea.name)
