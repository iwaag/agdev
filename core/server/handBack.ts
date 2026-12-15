// The choice of workflow and the hand-back (workflow_oriented p3, docs/runs.md *Choice and hand-back*).
//
// - choiceOp: what `agdev core run choice` records. `--here` is the agent's record; `--other` carries the
//   question the service composes for the requester — what the named workflow serves, the agent's
//   reasons, how far the run got, what it was given (node guides by hash) and what it changed —
//   answered `there` or `here`.
// - actOnHandBack: the service acting on that answer (from exec.continue, so every entrance that
//   records an answer and the reconcile reach it). `here`: the answer becomes the requester's
//   instruction and the run goes on. `there`: the request is made again in the named workflow with
//   the same words (its original input, citations and attachments; the predecessor and the
//   requester kept), a delegating run's delegate node is pointed at the new run, and this run ends
//   as `handed-back`.
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import type { AccessContext } from './access.ts'
import type { ExecStore } from './exec.ts'
import { git } from './git.ts'
import { loadRegistry, type Registration } from './registry.ts'
import { readRun, runDir, runOp, type PinnedAttachment } from './runs.ts'
import { runSpace } from './runspace.ts'
import { uidOf } from './delegate.ts'
import { inside } from './files.ts'
import { RequestError, type Workspace } from './workspace.ts'
import { ID_PATTERN, normalizeRepoPath } from '../shared/model.ts'
import { handBackAnswer, openHandBack, requestFrom, runKey, type ChoiceTarget, type OpInput, type RunRecord, type RunRef } from '../shared/run.ts'

export function parseTarget(v: string, record: Pick<RunRecord, 'project'>): ChoiceTarget {
  const m = /^(?:([a-z0-9][a-z0-9_.-]{0,63})\/)?([a-z0-9][a-z0-9_.-]{0,63})$/.exec(v.trim())
  if (!m || !ID_PATTERN.test(m[2])) throw new RequestError(400, `--other is <workflow> or <project>/<workflow>, not "${v}"`)
  return { project: m[1] ?? record.project, workflow: m[2] }
}

// Who answers: the requesting run's agent (its delegation relays the question), else the person.
export function requesterOf(r: Pick<RunRecord, 'input'>): string {
  const i = r.input
  if (i.entrustedBy?.kind === 'delegation') return i.requester ?? 'the requesting run'
  if (requestFrom(i) === 'person') return i.author ?? 'the person'
  return i.onBehalfOf ?? i.requester ?? 'the person'
}

async function changedSoFar(space: Workspace, record: RunRecord): Promise<string> {
  const out: string[] = []
  for (const r of record.storage?.repositories ?? []) {
    if (!r.base) continue
    const p = normalizeRepoPath(r.path) ?? '.'
    const dir = p === '.' ? space.root : await inside(space.root, p).catch(() => null)
    if (!dir) continue
    const log = await git(dir, ['log', '--format=%h %s', `${r.base}..HEAD`, '--', '.', `:(exclude)${runDir(record)}`, ':(exclude)devdocs/runs'])
    const lines = log.code === 0 ? log.stdout.trim().split('\n').filter(Boolean) : []
    if (lines.length) out.push(`${p === '.' ? '' : `${p}: `}${lines.length} commit${lines.length === 1 ? '' : 's'} (${lines.slice(0, 3).join('; ')}${lines.length > 3 ? '; …' : ''})`)
  }
  return out.join('; ') || 'none'
}

// The op `agdev core run choice` records (and POST …/choice).
export async function choiceOp(ctx: AccessContext, ws: Workspace, ref: RunRef, o: { mode: 'here' | 'other'; target?: string; because: string }): Promise<OpInput> {
  const because = o.because?.trim()
  if (!because) throw new RequestError(400, '--because is required: the workflows you considered (agdev core workflows <project>) and why this one serves the request, or that one')
  if (o.mode === 'here') return { op: 'run.choice', mode: 'here', because }
  const space = await runSpace(ws, ref)
  const record = (await readRun(space, ref)).record
  if (!record) throw new RequestError(404, `run ${runKey(ref)} cannot be read`)
  const target = parseTarget(o.target ?? '', record)
  if (target.project === record.project && target.workflow === record.workflow) throw new RequestError(422, `${record.workflow} is this run's own workflow: that is --here${record.workflow === 'freework' ? ' (nothing else serves it: freework is for that, with an adjustment of this run)' : ''}`)
  const { projectChoice } = await import('./workflowChoice.ts')
  const reg = await loadRegistry(ctx.registryFile)
  const w = reg.workspaces.find(x => x.project === target.project)
  if (!w) throw new RequestError(404, `no project "${target.project}" on this installation (agdev core workflows lists the projects)`)
  const pc = await projectChoice(ctx, w)
  const row = pc.workflows.find(r => r.id === target.workflow)
  if (!row) throw new RequestError(404, `${target.project} has no workflow "${target.workflow}" (${pc.workflows.filter(r => r.requests && r.id).map(r => r.id).join(', ') || 'none take requests'}; agdev core workflows ${target.project})`)
  if (!row.requests) throw new RequestError(422, `${target.project}/${target.workflow} does not take requests; it cannot serve this one`)
  // A request from another installation goes only where that installation may ask (peers.json accept).
  const peer = record.input.entrustedBy?.kind === 'delegation' ? record.input.entrustedBy.peer : undefined
  if (peer) {
    const { loadPeerConfig } = await import('./peerlink.ts')
    const { peerOf } = await import('../shared/peers.ts')
    const c = loadPeerConfig(ctx.area)
    const p = 'config' in c ? peerOf(c.config, peer.instance) : undefined
    if (!p?.accept.includes(`${target.project}/${target.workflow}`)) throw new RequestError(422, `this request came from installation ${peer.instance}, which may ask here only for ${p?.accept.join(', ') || 'nothing'} (peers.json accept); a hand-back to ${target.project}/${target.workflow} would go around that. Record --here, or say so to the requester in your outcome (the owner can widen what it may ask).`, { code: 'hand-back-not-permitted' })
  }
  const graph = record.definition.revisions?.at(-1)?.effective ?? record.definition.effective
  const reached = Object.entries(record.nodes).filter(([, n]) => n.state === 'running' || n.state === 'waiting').map(([id]) => id)
  const done = Object.entries(record.nodes).filter(([, n]) => n.state === 'completed').map(([id]) => id)
  const guides = record.history.filter(h => h.op === 'node.start' && (h as unknown as { guide?: unknown }).guide).map(h => { const g = (h as unknown as { node: string; guide: { ref: string; sha256: string } }); return `${g.node}: ${g.guide.ref}@${g.guide.sha256.replace(/^sha256:/, '').slice(0, 12)}` })
  const changed = await changedSoFar(space, record)
  const text = [
    `This request may be served by ${target.project}/${target.workflow} rather than ${record.project}/${record.workflow}.`,
    `${target.project}/${target.workflow} serves: ${row.serves?.when ?? '(it does not say what it serves)'}${row.serves?.not ? ` Not: ${row.serves.not}` : ''}`,
    `Because (${record.executor.name}): ${because}`,
    `Reached: ${reached.join(', ') || 'no node'}${done.length ? ` (completed: ${done.join(', ')})` : ''}; given: ${[...new Set(guides)].join(', ') || 'no node guides'}; changed so far: ${changed}.`,
    `Answer "there": this run ends as handed back and the request is made in ${target.project}/${target.workflow} with the same words. Answer "here": it goes on in ${record.project}/${record.workflow}. Anything after the word is kept with the answer.`,
  ].join('\n')
  void graph
  return { op: 'run.choice', mode: 'other', target, because, question: { text, to: requesterOf(record) } }
}

async function attachmentsOf(space: Workspace, record: RunRecord): Promise<PinnedAttachment[]> {
  const out: PinnedAttachment[] = []
  for (const a of record.input.attachments ?? []) {
    if (a.kind === 'file') { out.push(a); continue }
    const text = await readFile(join(await inside(space.root, runDir(record)), (a as { file: string }).file), 'utf8').catch(() => null)
    if (text === null) continue
    const { file: _f, ...rest } = a as unknown as Record<string, unknown>
    out.push({ ...rest, text } as unknown as PinnedAttachment)
  }
  return out
}

const workspaceOf = async (ctx: { registryFile: string }, project: string): Promise<Registration | undefined> => (await loadRegistry(ctx.registryFile)).workspaces.find(w => w.project === project)

// The service's move on an answered hand-back question; null when there is none to make now.
export async function actOnHandBack(exec: ExecStore, ws: Workspace, ref: RunRef): Promise<string | null> {
  const space = await runSpace(ws, ref)
  const record = (await readRun(space, ref)).record
  if (!record || record.cancelled) return null
  const q = openHandBack(record)
  if (!q || !q.answers.length || record.control.attempt) return null
  const k = q.answers.length - 1
  const said = handBackAnswer(q.answers[k].text)
  if (!said) return null
  const meta = { by: 'wfe', via: 'hand-back' }
  if (said === 'here') {
    await runOp(space, ref, { op: 'run.hand-back', question: q.id, answer: 'here', receipt: `hand-back:${q.id}:${k}` } as never, meta)
    return `${runKey(ref)}: kept here by ${q.answers[k].from} (${q.id})`
  }
  const t = q.handBack!
  const reg = await workspaceOf(exec.ctx, t.project)
  if (!reg) throw new RequestError(404, `${t.project} is not on this installation; the request cannot be made there`)
  const dir = await inside(space.root, runDir(record))
  const text = await readFile(join(dir, record.input.file), 'utf8')
  const original = record.input.original ? await readFile(join(dir, record.input.original), 'utf8').catch(() => undefined) : undefined
  const attachments = await attachmentsOf(space, record)
  const uid = uidOf(record)
  const from = `${record.project}/${record.workflow}/${record.run}`
  const receipt = `hand-back:${uid.replace(/[^A-Za-z0-9:._/#-]/g, '-')}`.slice(0, 200)
  const input = requestFrom(record.input) === 'agent'
    ? { from: 'agent' as const, text, requester: record.input.requester ?? record.executor.name, entrustedBy: record.input.entrustedBy ?? { kind: 'note' as const, text: `handed back from ${from}` }, ...(record.input.onBehalfOf ? { onBehalfOf: record.input.onBehalfOf } : {}), ...(original !== undefined ? { original } : {}), ...(record.input.source ? { source: record.input.source } : {}), ...(record.input.assignment ? { assignment: record.input.assignment } : {}), handedBackFrom: from }
    : undefined
  const made = await exec.request({
    workspace: reg.id, workflow: t.workflow, text, author: record.input.author ?? requesterOf(record), by: record.input.recordedBy, receipt, via: 'hand-back',
    ...(t.project === record.project && !record.input.entrustedBy ? { predecessor: { workflow: record.workflow, run: record.run } } : {}),
    ...(input ? { input: input as never } : { handedBackFrom: from, ...(record.input.source ? { source: record.input.source } : {}) }),
    ...(attachments.length ? { attachments } : {}),
    // situation_aware_workflow p1: the cycle context, handed on with the manifest it names.
    ...(record.input.cycle && record.input.manifest ? { cycle: { ...record.input.cycle, via: from } } : {}),
    // big_long_task p3: the same accepted manifest, handed on.
    ...(record.input.manifest ? { manifest: await (await import('./manifests.ts')).carried(await (await import('./nodeCatalog.ts')).catalogContextOf(exec.ctx.area), record.input.manifest as import('./manifests.ts').ManifestRef, from) } : {}),
  } as never)
  const tws = await exec.workspace(reg.id)
  const created = (await readRun(await runSpace(tws, made.ref), made.ref)).record
  if (!created) throw new Error(`the new run ${t.project} ${runKey(made.ref)} cannot be read after its creation`)
  // A delegation follows the request: the parent's delegate node points at the new child.
  const by = record.input.entrustedBy
  let told = ''
  if (by?.kind === 'delegation' && by.peer) {
    // Another installation's delegation: the request's run here is the new one, and that side is told over the link.
    const { PeerStore } = await import('./peerlink.ts')
    const ps = new PeerStore({ area: exec.ctx.area, registryFile: exec.ctx.registryFile, exec } as never)
    try { told = `; ${await ps.handedBack(by.peer.request, record, created, reg.id, `${q.answers[k].from} answered ${q.id} "there": ${from} was handed back and the request was made again in ${created.project}/${created.workflow}/${created.run}, which is this delegation's child from now on. Nothing to do but read it; wait for that run.`)}` } finally { ps.close() }
  } else if (by?.kind === 'delegation' && !by.peer) {
    const preg = await workspaceOf(exec.ctx, by.parent.project)
    if (preg) {
      const pws = await exec.workspace(preg.id)
      const pref = { workflow: by.parent.workflow, run: by.parent.run }
      const pspace = await runSpace(pws, pref)
      const parent = (await readRun(pspace, pref)).record
      const d = Object.values(parent?.delegations ?? {}).find(x => x.uid === by.delegation)
      if (parent && d && !parent.cancelled && !d.closed && d.child?.uid === uid) {
        const next = { uid: uidOf(created), workspace: reg.id, project: created.project, workflow: created.workflow, run: created.run, created: created.created }
        await runOp(pspace, pref, { op: 'delegation.event', delegation: d.id, event: { type: 'handed-back', child: { seq: record.seq, at: new Date().toISOString(), by: 'wfe' }, text: `${q.answers[k].from} answered ${q.id} "there": ${from} was handed back and the request was made again in ${created.project}/${created.workflow}/${created.run}, which is this delegation's child from now on. Nothing to do but read it; wait for that run.`, next }, receipt: `delegation:${d.uid}:handed-back:${created.workflow}.${created.run}` } as never, meta)
        await exec.continue(pspace, pref).catch(() => null)
        told = `; ${by.parent.project}/${by.parent.workflow}/${by.parent.run} ${d.id} follows it`
      } else if (d?.child && d.child.uid !== uid) told = `; ${d.id} of ${by.parent.workflow}/${by.parent.run} already follows ${d.child.workflow}/${d.child.run}`
    }
  }
  await runOp(space, ref, { op: 'run.hand-back', question: q.id, answer: 'there', to: { project: created.project, workflow: created.workflow, run: created.run, workspace: reg.id }, receipt: `hand-back:${q.id}:${k}` } as never, meta)
  return `${runKey(ref)}: handed back to ${created.project}/${created.workflow}/${created.run} (${q.answers[k].from} answered ${q.id})${told}`
}
