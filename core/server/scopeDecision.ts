// fixes/stall p3 (docs/external-publication.md *One bound choice*): the read-only lookup the publication tool uses
// before staging. `<project>/<workflow>/<run>#<question>` (the tool's --scope-answer) resolves to the question's
// binding, the immutable proposal it was asked about (digest checked), the one decision that settled it, who
// decided on what authority, and whether it still applies. Every refusal has a stable code; nothing is written.
//
// The answer carries the proposal itself (the tool compares it with the candidate); it is the publisher's own
// evidence and goes only to the caller of this lookup, never into the observation.
import { loadRegistry } from './registry.ts'
import { RequestError, Workspace } from './workspace.ts'
import type { ScopeBinding, ScopeDecisionRecord, ScopeProposalDoc } from '../shared/scopeChoice.ts'

export const LOOKUP_CODES = ['lookup-usage', 'lookup-unknown-workspace', 'lookup-ambiguous', 'lookup-unknown-run', 'lookup-unknown-question', 'scope-binding-legacy', 'scope-unbound', 'scope-question-retired', 'scope-undecided', 'scope-evidence-unavailable', 'scope-run-cancelled'] as const
export interface ScopeDecisionLookup {
  ok: true
  ref: string
  run: { workspace: string; project: string; workflow: string; run: string; uid: string }
  question: { id: string; to: string; asked: string; event: number; withdrawn: boolean; takenUp: boolean }
  binding: ScopeBinding
  proposal: ScopeProposalDoc
  decision: ScopeDecisionRecord & { seq: number; at: string; via: string; receipt: string | null; from: string }
  applicable: boolean
  why: string
}
const REF = /^([a-z0-9][a-z0-9_.-]*)\/([a-z0-9][a-z0-9_.-]*)\/(run-[a-z0-9](?:[a-z0-9_.-]*[a-z0-9])?)#([A-Za-z0-9_.-]+)$/
const refuse = (status: number, code: string, message: string, extra: Record<string, unknown> = {}): never => { throw new RequestError(status, message, { code, ...extra }) }

export async function scopeDecisionLookup(registryFile: string, ref: string, o: { workspace?: string } = {}): Promise<ScopeDecisionLookup> {
  const m = REF.exec(ref ?? '')
  if (!m) refuse(400, 'lookup-usage', `${ref}: the reference is <project>/<workflow>/<run>#<question> (e.g. publisher/publish/run-a-063#q1)`)
  const [, project, workflow, run, question] = m!
  const reg = await loadRegistry(registryFile)
  const found = o.workspace ? reg.workspaces.filter(w => w.id === o.workspace) : reg.workspaces.filter(w => (w.project ?? w.id) === project)
  if (!found.length) refuse(404, o.workspace ? 'lookup-unknown-workspace' : 'lookup-unknown-run', o.workspace ? `no workspace ${o.workspace}` : `no workspace holds project ${project}`)
  if (found.length > 1) refuse(409, 'lookup-ambiguous', `${found.length} workspaces hold project ${project} (${found.map(w => w.id).join(', ')}); name one`)
  if (o.workspace && (found[0].project ?? found[0].id) !== project) refuse(409, 'lookup-unknown-run', `workspace ${o.workspace} holds ${found[0].project ?? found[0].id}, not ${project}`)
  const { readRun, scopeEvidence } = await import('./runs.ts')
  const { runSpace } = await import('./runspace.ts')
  const { uidOf } = await import('./delegate.ts')
  const space = new Workspace(found[0] as never)
  const rref = { workflow, run }
  const r = await readRun(await runSpace(space, rref), rref).catch(() => null)
  const rec = r?.record
  if (!rec) refuse(404, 'lookup-unknown-run', `${project}/${workflow}/${run} cannot be read${r?.problem ? `: ${r.problem.message}` : ''}`)
  const q = rec!.questions[question]
  if (!q) refuse(404, 'lookup-unknown-question', `${project}/${workflow}/${run} has no question ${question}`)
  const ask = rec!.history.find(h => h.op === 'question.ask' && (h as { question?: string }).question === question)
  if (!q!.scope) {
    const { boundProposal } = await import('./publicationFacts.ts')
    const legacy = rec!.artifacts.some(a => a.path.endsWith('/scope-proposal.json')) && (await boundProposal(space, rref, rec!, question)).state !== 'none'
    refuse(409, legacy ? 'scope-binding-legacy' : 'scope-unbound', legacy ? `${ref} was asked before fixes/stall p3: its proposal binding cannot be proved; the publisher asks again with --scope-proposal` : `${ref} is not bound to a scope proposal`)
  }
  const b = q!.scope!
  if (b.origin) refuse(409, 'scope-unbound', `${ref} relays ${b.origin.run}#${b.origin.question}; look that question up`)
  const ev = await scopeEvidence(space, rref, b)
  if ('problem' in ev) refuse(409, 'scope-evidence-unavailable', `${ref}: ${ev.problem}`)
  const idx = q!.answers.findIndex(a => a.scope)
  if (q!.withdrawn && idx < 0) refuse(409, 'scope-question-retired', `${ref} was withdrawn by ${q!.withdrawn.by} (${q!.withdrawn.reason}) without a decision`)
  if (idx < 0) refuse(409, 'scope-undecided', `${ref} has no decision yet (asked of ${q!.to} at ${q!.asked})`)
  const a = q!.answers[idx]
  const entry = rec!.history.find(h => h.op === 'question.answer' && (h as { question?: string }).question === question && (h as { scope?: unknown }).scope && h.at === a.at)
  const applicable = !rec!.cancelled && !q!.withdrawn
  const why = rec!.cancelled ? `the run was cancelled (${rec!.cancelled.reason})` : q!.withdrawn ? `the question was withdrawn after its decision (${q!.withdrawn.reason})` : 'the decision stands'
  return {
    ok: true, ref,
    run: { workspace: found[0].id, project: rec!.project, workflow, run, uid: uidOf(rec!) },
    question: { id: q!.id, to: q!.to, asked: q!.asked, event: b.event ?? ask?.seq ?? 0, withdrawn: !!q!.withdrawn, takenUp: !!q!.takenUp },
    binding: b, proposal: (ev as { proposal: ScopeProposalDoc }).proposal,
    decision: { ...a.scope!, seq: entry?.seq ?? 0, at: a.at, via: a.via, receipt: entry?.receipt ?? null, from: a.from },
    applicable, why,
  }
}
