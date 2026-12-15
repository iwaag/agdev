// The lines of a report that declare work for the person (ensure_notification p3–p4, docs/person-requests.md *In
// reports*): `Person: <request ID>` per obligation, `Person: pending <receipt>` while it is queued. Pure: shared by
// `agdev core person request check` and the service's audit (server/personRequestAudit.ts). It reads declarations;
// nothing is registered, approved or closed from a report's words.

export interface Declaration { line: number; text: string; ids: string[]; pending: string | null }

const DECL = /^\s*(?:[-*]\s*)?(?:\*\*)?(person|人の作業)(?:\*\*)?\s*[:：]/i
// native IDs, and another installation's (origin:<instance>/<native id>)
export const REQUEST_ID = /\b(?:origin:[a-z][a-z0-9-]{0,40}-[0-9a-f]{12}\/)?(?:manual|review|question|decision|handoff|login|service|catalog|message|acceptance):[^\s`|,)]+/g

export function declarationsOf(text: string): Declaration[] {
  return text.split('\n').map((l, i) => ({ line: i + 1, text: l })).filter(l => DECL.test(l.text)).map(d => ({
    ...d, ids: [...d.text.matchAll(REQUEST_ID)].map(m => m[0]), pending: /pending\s+`?([^\s`]+)`?/i.exec(d.text)?.[1] ?? null,
  }))
}

// A heading or phrase that usually introduces work for the owner written as prose (P1 problems §5). A hint for
// investigation only: it never registers, approves or closes anything.
const PROSE = /^#{1,6}\s*(for the owner|owner follow-?ups?|人間の作業|オーナーへの依頼|あなたの作業)\b/im
export const proseHint = (text: string): number | null => { const m = PROSE.exec(text); return m ? text.slice(0, m.index).split('\n').length : null }
