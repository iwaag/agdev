// Write grants for project commands (agdev_core_redesign p9, docs/services.md
// *Commands, version 2*). A provider accepts a write of a version-2 operation
// only with a short-lived grant from this installation's coordinator.
//
// Format: `<payload>.<mac>`: payload base64url of canonical JSON, mac the hex
// HMAC-SHA256 of the payload text under the service's grant key. The key is
// derived here per instance, project and service from a master key that never
// leaves the coordinator's host (<area>/.local/command-grants/master.key), and
// is given to that service's process only, the way a secret is
// (AGDEV_SERVICE_GRANT_KEY). A service can check its own grants and mint none
// for another service. (The plan asked for signatures; the first provider is
// stdlib Python, which verifies no public-key signature. Recorded in p9.)
//
// Who obtains one is decided by the callers of issueGrant: the local operator
// on the coordinator's host, an attempt of a run on this host, or a worker's
// attempt through the forwarded core channel (cli/grants.ts). Grants are never
// written to disk, logged or shown in help or JSON.
import { createHmac, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canonicalJson } from '../shared/canonical.ts'

export const GRANT_KIND = 'ag.agdev-command-grant.v1'
export const GRANT_ENV = 'AGDEV_SERVICE_GRANT_KEY'
export const GRANT_TTL_S = 15 * 60

export type GrantCaller =
  | { kind: 'operator'; host: string }
  | { kind: 'attempt'; attempt: string; node: string; worker: string; run: string; workspace: string }
export interface GrantRequest {
  project: string
  service: string
  verb: string
  digest: string // the declaration digest the client checked with the provider
  request: string // the client's request digest (docs/services.md: what it covers)
  seal?: string // run-output-v1: the digest of the manifest the provider is to seal
}
export interface GrantPayload extends GrantRequest { kind: typeof GRANT_KIND; instance: string; caller: GrantCaller; iat: number; exp: number; nonce: string }

const masterFile = (area: string) => join(area, '.local', 'command-grants', 'master.key')
async function master(area: string): Promise<Buffer> {
  const file = masterFile(area)
  try { return Buffer.from((await readFile(file, 'utf8')).trim(), 'hex') } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
  await mkdir(join(area, '.local', 'command-grants'), { recursive: true, mode: 0o700 })
  const k = randomBytes(32).toString('hex')
  try { await writeFile(file, `${k}\n`, { flag: 'wx', mode: 0o600 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  await chmod(file, 0o600).catch(() => {})
  return Buffer.from((await readFile(file, 'utf8')).trim(), 'hex')
}
// The key a service checks its grants with: given to that service only.
export async function serviceGrantKey(area: string, instance: string, project: string, service: string): Promise<string> {
  return createHmac('sha256', await master(area)).update(`ag.agdev-grant-key.v1\n${instance}\n${project}\n${service}`).digest('hex')
}

export async function issueGrant(area: string, instance: string, req: GrantRequest, caller: GrantCaller): Promise<{ grant: string; expires: string }> {
  const iat = Math.floor(Date.now() / 1000)
  const payload: GrantPayload = { kind: GRANT_KIND, instance, ...req, caller, iat, exp: iat + GRANT_TTL_S, nonce: randomBytes(8).toString('hex') }
  const text = Buffer.from(canonicalJson(payload), 'utf8').toString('base64url')
  const key = Buffer.from(await serviceGrantKey(area, instance, req.project, req.service), 'hex')
  return { grant: `${text}.${createHmac('sha256', key).update(text).digest('hex')}`, expires: new Date((iat + GRANT_TTL_S) * 1000).toISOString() }
}
