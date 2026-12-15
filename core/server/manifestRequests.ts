// The manifests' requested acceptances as the person's requests (ensure_notification p2, docs/manifests.md *Asking
// for acceptance*). A drafting manifest asks nothing by itself; only an explicit request for an exact draft does.
// A request superseded by a later edit or policy change is no longer the person's: it goes back to its producer as a
// fault until it asks again or withdraws.
import { acceptanceNow, listManifests, manifestLinks } from './manifests.ts'
import type { Fault, PersonRequest } from './personRequests.ts'

export async function manifestRequests(area: string, person: string | null, viewBase: string | null): Promise<{ items: PersonRequest[]; faults: Fault[] }> {
  const items: PersonRequest[] = [], faults: Fault[] = []
  for (const r of await listManifests(area)) {
    for (const q of r.acceptance ?? []) {
      if (q.state !== 'open') continue
      const id = `acceptance:${r.id}@r${q.revision}#${q.id}`
      const now = acceptanceNow(r, q)
      if (now.state === 'accepted') continue
      if (now.state === 'superseded') { faults.push({ id, kind: 'target', reason: `acceptance of ${r.id} r${q.revision} was asked, but ${now.why}`, run: null, correction: `${q.by}: ask again for the current draft (agdev core manifest request-acceptance ${r.id}) or withdraw ${q.id}` }); continue }
      const page = manifestLinks(viewBase, r.id).page ?? null
      items.push({
        id, kind: 'acceptance', source: 'manifest', text: `Accept manifest “${r.title}” (draft revision ${q.revision})`, addressee: person ?? '', from: q.by, since: q.at, project: null, run: null, task: null, state: 'open',
        work: { node: null, name: null, waits: q.blocks?.length ? `${q.blocks.join(', ')} wait${q.blocks.length === 1 ? 's' : ''} on it` : 'no work starts until it is accepted' },
        action: { kind: 'manifest-page', url: page, api: `api/manifests/${encodeURIComponent(r.id)}/accept`, native: { ref: `manifest/${r.id}@r${q.revision}`, revision: q.sha256, opening: q.policySha256 } },
        assignment: { party: 'person', basis: 'reserved', reason: q.why, evidence: q.evidence, scope: `manifest ${r.id} draft revision ${q.revision} (sha256 ${q.sha256.slice(0, 12)}…, ${q.policySha256 ? `policy ${q.policySha256.slice(0, 12)}…` : 'no review policy'})`, decider: person, requester: q.by, ...(q.blocks?.length ? { blocks: q.blocks } : {}) },
        via: null,
      })
    }
  }
  return { items, faults }
}
