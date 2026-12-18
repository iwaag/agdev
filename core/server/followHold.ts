// fixes/stall p1 step 6: a worker's follower kept on its own release until a named condition holds.
//
// A worker's follower (`agdevctl worker-host follow`, docs/install.md) reads the coordinator's release from
// `GET /api/version` and follows it. It runs the code of the worker's current release, so a condition cannot be added
// to it without the update it is meant to defer. The coordinator therefore answers that worker's follower with the
// worker's own release while a hold of <area>/follow-holds.json stands. The answer carries `followHold` saying so.
// A hold ends by itself: when the named request's local participant reaches the state named, or at `expires`.
// While its condition cannot be read, the hold stands (until it expires). Nothing else changes for the worker:
// it keeps claiming. Normal following resumes on the follower's next round after the hold ends.
//
// {"holds": [{"worker": "worker-1", "reason": "…", "by": "…", "at": "…", "expires": "<ISO>",
//             "until": {"url": "http://…/api/requests/<id>", "participant": "local", "state": "delivered"}}]}
import { readFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { join } from 'node:path'
import type { WorkerState } from './exec.ts'

export const FOLLOW_HOLDS = 'follow-holds.json'
export interface FollowHold { worker: string; reason: string; by: string; at: string; expires: string; until: { url: string; participant: 'local'; state: string } }
export interface HeldRelease { release: string; worker: string; reason: string; until: string; expires: string; condition: string }

const checked = new Map<string, { at: number; met: boolean; seen: string }>()
async function conditionMet(h: FollowHold): Promise<{ met: boolean; seen: string }> {
  const hit = checked.get(h.until.url)
  if (hit && Date.now() - hit.at < 60_000) return hit
  let r: { met: boolean; seen: string }
  try {
    const res = await fetch(h.until.url, { signal: AbortSignal.timeout(5_000) })
    const body = await res.json() as { participants?: { local?: number | boolean; state?: string }[] }
    const p = (body.participants ?? []).find(x => !!x.local)
    r = { met: p?.state === h.until.state, seen: p ? `local participant ${p.state}` : 'no local participant' }
  } catch (e) { r = { met: false, seen: `unreadable (${(e as Error).message.slice(0, 120)}); the hold stands` } }
  checked.set(h.until.url, { at: Date.now(), ...r })
  return r
}

export function readHolds(area: string): FollowHold[] {
  try { return (JSON.parse(readFileSync(join(area, FOLLOW_HOLDS), 'utf8')) as { holds?: FollowHold[] }).holds ?? [] } catch { return [] }
}

// The release to tell a caller from `remote` (the request's peer address), or null for the coordinator's own.
export async function heldRelease(area: string, workers: Pick<WorkerState, 'id' | 'release'>[], addresses: Record<string, string | null>, remote: string | null | undefined): Promise<HeldRelease | null> {
  if (!remote) return null
  const ip = remote.replace(/^::ffff:/, '')
  for (const h of readHolds(area)) {
    if (!h.expires || Date.parse(h.expires) <= Date.now()) continue
    const w = workers.find(x => x.id === h.worker)
    const address = addresses[h.worker]
    if (!w?.release || !address) continue
    const ips = await lookup(address, { all: true }).then(a => a.map(x => x.address), () => [] as string[])
    if (!ips.includes(ip)) continue
    const c = await conditionMet(h)
    if (c.met) continue
    return { release: w.release, worker: h.worker, reason: h.reason, until: `${h.until.url} ${h.until.participant} participant ${h.until.state}`, expires: h.expires, condition: c.seen }
  }
  return null
}
