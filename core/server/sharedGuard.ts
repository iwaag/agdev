// Who may write the owner's shared workflows from a run (workflow_oriented p1 step 4,
// docs/shared-workflows.md *Making a workflow*).
//
// The catalog is written through the service's own Gitea credentials, so any run's agent could
// `agdev core workflow shared put`. A shared workflow is what every project that has it runs, and
// make-workflow is in every project: so a put or retire made from an executing attempt is
// accepted only from a run of make-workflow whose latest human review round is approved — the
// person's review of the draft stands between an agent and every project's next runs. The
// commit then names the run and the review. Outside an attempt (the Omni Agent, a person at the
// CLI or the browser) nothing changes.
import { RequestError } from './workspace.ts'
import type { ExecStore } from './exec.ts'

export const MAKE_WORKFLOW = 'make-workflow'

// workflow_oriented p3 ex2: `take` — when the run's request was a person's, the approval takes the workflow as
// theirs: a wish is added to its origin, the run's request as said and the review that approved it. `trial` — the
// project the approved round named as where it is tried (agdev core review prepare --trial); `drafts` — what it presented.
export interface RunGrant { run: string; agent: string; project: string; review: { round: string; by: string; at: string; trial?: string; drafts: { path: string; sha256: string; id?: string; kind?: 'workflow' | 'fragment' }[] }; note: string; take?: import('../shared/sharedWorkflow.ts').WishOrigin }

// workflow_oriented p3: `text` — what is written; the approved round must have presented exactly it
// (agdev core review prepare --draft <file>, recorded by hash). Retiring writes no text.
export async function runWriteGrant(x: ExecStore, attempt: string, what: string, text?: string): Promise<RunGrant> {
  const row = x.attemptRow(attempt)
  if (!row || row.state === 'ended') throw new RequestError(403, `${what} from attempt ${attempt}: it is not an open attempt of this installation`, { code: 'shared-run-refused' })
  const ws = await x.workspace(row.workspace)
  const { readRun } = await import('./runs.ts')
  const { runSpace } = await import('./runspace.ts')
  const ref = { workflow: row.workflow, run: row.run }
  const rec = (await readRun(await runSpace(ws, ref), ref)).record
  if (!rec) throw new RequestError(403, `${what}: the record of ${row.workflow}/${row.run} cannot be read`, { code: 'shared-run-refused' })
  const key = `${rec.project}/${row.workflow}/${row.run}`
  if (row.workflow !== MAKE_WORKFLOW) throw new RequestError(403, `${what} from a run is accepted only from a run of ${MAKE_WORKFLOW} (every project has it: request <project>/${MAKE_WORKFLOW}); ${key} is a run of ${row.workflow}. The shared workflows are what every project that has them runs; the person's review of the draft in ${MAKE_WORKFLOW} is what stands between.`, { code: 'shared-run-refused' })
  const rounds = Object.values(rec.reviews ?? {}).filter(r => r.decision).sort((a, b) => (a.decision!.seq ?? 0) - (b.decision!.seq ?? 0))
  const last = rounds.at(-1)
  if (!last || last.decision!.outcome !== 'approved') throw new RequestError(403, `${what} from ${key}: the person's review of the draft is not answered with an approval yet (${last ? `the latest round ${last.id} asked for changes` : Object.keys(rec.reviews ?? {}).length ? 'a review round is open' : 'no review round was prepared'}). Prepare the human review of this draft (its graph, serves, and for a shared one who is affected), end the attempt, and put after the person approves.`, { code: 'shared-review-pending' })
  if (text !== undefined) {
    const { createHash } = await import('node:crypto')
    const h = createHash('sha256').update(text).digest('hex')
    const drafts = last.drafts ?? []
    if (!drafts.length) throw new RequestError(403, `${what} from ${key}: review ${last.id} was approved without the draft it presented (no --draft). Prepare a review that presents the draft file itself: agdev core review prepare ${row.workflow}/${row.run} <review node> --summary … --subject <presentation> --draft <the draft file>, and put after the person approves it.`, { code: 'shared-review-draft' })
    if (!drafts.some(d => d.sha256 === h)) throw new RequestError(403, `${what} from ${key}: this text is not the draft the person approved in review ${last.id} (${drafts.map(d => `${d.path} ${d.sha256.slice(0, 12)}`).join(', ')}; this text ${h.slice(0, 12)}). A draft changed after its approval is reviewed again: present it in a new review round with --draft, then put.`, { code: 'shared-draft-changed' })
  }
  const { requestFrom } = await import('../shared/run.ts')
  const person = rec.input ? requestFrom(rec.input) === 'person' : false
  const take = person ? { kind: 'wish' as const, by: last.decision!.by, said: key, review: `review ${last.id}`, at: last.decision!.at } : undefined
  return { run: key, agent: rec.executor.name, project: rec.project, review: { round: last.id, by: last.decision!.by, at: last.decision!.at, ...(last.trial ? { trial: last.trial } : {}), drafts: last.drafts ?? [] }, note: `from run ${key}, review ${last.id} approved by ${last.decision!.by} at ${last.decision!.at}`, ...(take ? { take } : {}) }
}
