// `agdev core command …` (agdev_core_redesign p9): the coordinator's side of a project command's write. Internal: the
// installed `agdev pj-<id> <verb>` calls it (cli/transfer.ts), on the coordinator's host directly and from a worker
// through the forwarded core channel. Request JSON on standard input, one JSON answer on standard output.
//
//   command grant           a grant for one write request: the local operator (on this host, outside any attempt),
//                           or an attempt of a run (this host's, or a worker's own, fenced by the coordinator)
//   command reserve-output  run-output-v1: reserve the run's next output and grant the provider its sealing
//   command link-output     run-output-v1: check the sealed folder through its share and record the output
//   command recover-output  run-output-v1 (p10): link the sealed delivery of (node, key) without its source
//   command reservations    (p10) the area's output reservations, each with its next permitted action; --reconcile
//   command output-evidence (better_curator p3) run-output-lookup-v1: the run's recorded outputs, reservations and
//                           availability for a selector (read-only; any caller that may run the command)
//
// Who asks is decided here, never by the request: AGDEV_FORWARDED_BY (set by the coordinator for a worker's forwarded
// call) makes the caller that worker's attempt; such a call is never the local operator.
import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { canonicalJson } from '../shared/canonical.ts'
import { Refused, areaDir, openExec } from './common.ts'
import type { CommandDef, Parsed } from './common.ts'
import type { CommandDecl } from '../shared/commands.ts'
import type { GrantCaller } from '../server/commandGrants.ts'

const REQUEST_KIND = 'ag.agdev-command-request.v1'
const sha = async (v: unknown) => `sha256:${(await import('node:crypto')).createHash('sha256').update(canonicalJson(v)).digest('hex')}`
// What a request digest covers (docs/services.md *Commands, version 2*): verb, the JSON arguments as sent, and for an
// upload the digest of its file list. The provider recomputes it from the request it receives.
export const requestDigest = (verb: string, args: Record<string, unknown>, files: string | null) => sha({ kind: REQUEST_KIND, verb, args, files })
// p10: the delivery across attempts (shares.ts *submission*): the capability, not the verb, and every argument but
// the attempt (which the grant's request digest keeps). The run's identity (runUid) names the producing instance.
export const submissionDigest = (capability: string, args: Record<string, unknown>, files: string | null) => {
  const { attempt: _attempt, ...rest } = args
  return sha({ kind: 'ag.agdev-submission.v1', capability, args: rest, files })
}

interface Req { project: string; service: string; verb: string; digest: string; args: Record<string, unknown>; files?: string | null; fileList?: { path: string; bytes: number; sha256: string }[]; ref?: string; output?: string; key?: string; receipt?: string }
const fail = (message: string, code: string, extra: Record<string, unknown> = {}): never => { throw new Refused(message, { code, ...extra }) }
// A coordinator refusal (RequestError) as this command's answer: its code and whether a retry may succeed.
const rethrow = (e: unknown): never => {
  const d = (e as { detail?: Record<string, unknown> }).detail
  if (d && typeof d.code === 'string') fail((e as Error).message, d.code, d.retryable ? { retryable: true } : {})
  throw e
}

async function current(area: string, r: Req, lookup = false): Promise<CommandDecl> {
  const { readDesired } = await import('../server/services.ts')
  const entry = (await readDesired(area)).commands?.[r.project]
  const c = entry?.commands.find(x => x.service === r.service && x.verb === r.verb)
  if (!c || entry?.stale) fail(`${r.project}/${r.service} has no current command "${r.verb}"`, 'command-unavailable')
  if (c!.version < 2 || (c!.effect !== 'write' && !(lookup && c!.evidence === 'run-output-lookup-v1'))) fail(`${r.project} ${r.verb} is not a version-2 write`, 'command-unsupported')
  if (c!.digest !== r.digest) fail(`the declaration of ${r.project} ${r.verb} changed (${c!.digest} now); discover it again`, 'contract-mismatch')
  return c!
}

async function callerOf(p: Parsed): Promise<{ caller: GrantCaller; run: { ws: import('../server/workspace.ts').Workspace; ref: { workflow: string; run: string }; project: string; record: import('../shared/run.ts').RunRecord } | null }> {
  const worker = process.env.AGDEV_FORWARDED_BY || null
  const attempt = process.env.WFE_ATTEMPT || null
  if (!attempt) {
    if (worker) fail(`a worker obtains a grant only for a running attempt of a run it performs`, 'grant-refused')
    if (!process.env.WFE_REGISTRY) fail('the local operator acts on the coordinator\'s host', 'grant-refused')
    return { caller: { kind: 'operator', host: hostname().split('.')[0] }, run: null }
  }
  const x = await openExec(p)
  const row = x.attemptRow(attempt)
  if (!row || row.state === 'ended') fail(`attempt ${attempt} is not running`, 'grant-refused')
  if (worker && row!.worker !== worker) fail(`attempt ${attempt} is not one of worker ${worker}`, 'grant-refused')
  const ws = await x.workspace(row!.workspace)
  const ref = { workflow: row!.workflow, run: row!.run }
  const { readRun } = await import('../server/runs.ts')
  const { runSpace } = await import('../server/runspace.ts')
  const record = (await readRun(await runSpace(ws, ref), ref)).record
  if (!record) fail(`the run of attempt ${attempt} cannot be read`, 'grant-refused')
  return { caller: { kind: 'attempt', attempt, node: '', worker: row!.worker ?? 'local', run: `${row!.workflow}/${row!.run}`, workspace: row!.workspace }, run: { ws, ref, project: record!.project, record: record! } }
}

async function cmdCommand(p: Parsed): Promise<number> {
  const sub = p.positional[0]
  const area = areaDir(p)
  const { areaInstance } = await import('../server/version.ts')
  const instance = areaInstance(area)
  if (!instance) fail('this area has no instance identity; grants name the instance', 'grant-refused')
  if (sub === 'reservations') return reservations(p, area)
  let r: Req
  try { r = JSON.parse(readFileSync(0, 'utf8')) as Req } catch { return fail('the request is one JSON object on standard input', 'usage') }
  const g = await import('../server/commandGrants.ts')
  const say = (x: Record<string, unknown>) => { console.log(JSON.stringify({ ok: true, ...x })); return 0 }
  if (sub === 'output-evidence') {
    const c = await current(area, r, true)
    if (c.evidence !== 'run-output-lookup-v1') fail(`${r.project} ${r.verb} does not look up run outputs`, 'command-unsupported')
    return say({ evidence: await lookupEvidence(area, instance!, p, r.args ?? {}, { caller: null, run: null, observe: false }) })
  }
  const c = await current(area, r)
  const { caller, run } = await callerOf(p)
  if (sub === 'grant') {
    const args = { ...r.args }
    let scope: Record<string, unknown> | null = null
    if (c.evidence === 'run-output-lookup-v1') {
      // better_curator p3: the evidence the provider joins is the coordinator's, inside what the grant covers; a write
      // (verify) also records the observation through verifyOutput where this caller may record in the run.
      delete args.runEvidence
      if (args.run !== undefined) args.runEvidence = await lookupEvidence(area, instance!, p, args, { caller, run, observe: true })
    } else if (c.evidence === 'run-output-v1' && run) {
      // Provenance is the coordinator's: the run's project, run and node; selected input sets as digests.
      if (args.project !== undefined && args.project !== run.project) fail(`an attempt of ${run.project} submits for ${run.project}, not ${String(args.project)}`, 'grant-refused')
      const node = String(args.node ?? '')
      if (!node) fail('--node names the running node this output belongs to', 'invalid-source')
      if (run.record.nodes[node]?.state !== 'running') fail(`node "${node}" is ${run.record.nodes[node]?.state ?? 'not in the run'}; an output is recorded from a running node`, 'state')
      if (args.run !== undefined && args.run !== `${run.ref.workflow}/${run.ref.run}`) fail(`this attempt's run is ${run.ref.workflow}/${run.ref.run}`, 'grant-refused')
      const digestsOf = (ids: string[]) => ids.map(i => { const x = run.record.inputs?.[i]; if (!x) fail(`input set "${i}" does not exist in the run`, 'invalid-source'); return x!.digest }).sort()
      const explicit = Array.isArray(args.input) ? digestsOf(args.input.map(String)) : null
      delete args.input
      if (typeof args.key !== 'string' || !args.key) fail('--key names the delivery (the same key on a retry)', 'invalid-source')
      const attempt = (caller as { attempt: string }).attempt
      Object.assign(args, { project: run.project, run: `${run.ref.workflow}/${run.ref.run}`, runUid: `${instance}:${run.ws.reg.id}/${run.ref.workflow}/${run.ref.run}`, node, candidate: String(args.candidate ?? 'main'), attempt })
      // p10: the first attempt's choice of inputs holds for its retries; changed material under the key is refused.
      const m = await import('../server/shares.ts')
      m.setShareArea(area)
      const noted = await m.noteSubmission(run.ws, run.ref, { node, key: String(args.key), attempt, explicitInputs: explicit, allInputs: digestsOf(Object.keys(run.record.inputs ?? {})),
        identity: inputs => submissionDigest(c.capability ?? `${r.project}/${r.service}/${r.verb}`, { ...args, inputs }, r.files ?? null) }).catch(e => rethrow(e))
      args.inputs = noted.inputs
      ;(caller as { node: string }).node = node
      scope = { run: `${run.ref.workflow}/${run.ref.run}`, node, output: 'reserved at finalization', submission: noted.submission, attempts: noted.attempts }
    } else if (c.evidence === 'run-output-v1') {
      // Outside a run: project provenance only, for a registered project.
      if (typeof args.project !== 'string' || !args.project) fail('outside a run, --project names the project the delivery belongs to', 'invalid-source')
      for (const k of ['run', 'node', 'input']) if (args[k] !== undefined) fail(`--${k} needs an attempt of that run; the local operator submits for a project only`, 'grant-refused')
      const { loadRegistry } = await import('../server/registry.ts')
      if (!(await loadRegistry(process.env.WFE_REGISTRY!)).projects.some(x => x.id === args.project)) fail(`"${String(args.project)}" is not a registered project`, 'invalid-source')
    }
    const request = await requestDigest(r.verb, args, r.files ?? null)
    const t = await g.issueGrant(area, instance!, { project: r.project, service: r.service, verb: r.verb, digest: r.digest, request }, caller)
    return say({ ...t, args, request, scope, caller: caller.kind })
  }
  if (sub === 'reserve-output' || sub === 'link-output' || sub === 'recover-output') {
    if (!run || c.evidence !== 'run-output-v1') return fail('run-output-v1 records an output for an attempt of a run', 'grant-refused')
    const m = await import('../server/shares.ts')
    m.setShareArea(area)
    const node = String(r.args.node ?? '')
    if (sub === 'reserve-output') {
      const request = await requestDigest(r.verb, r.args, r.files ?? null)
      if (!r.fileList?.length || typeof r.ref !== 'string' || !r.ref.startsWith('shared://')) fail('reserve-output takes the provider\'s ref and the file list', 'usage')
      const { sortFiles } = await import('../shared/shares.ts')
      if (await sha({ kind: 'ag.agdev-files.v1', files: sortFiles(r.fileList!) }) !== r.files) fail('the file list is not the one the request names', 'invalid-source')
      const known = new Set(Object.values(run.record.inputs ?? {}).map(x => x.digest))
      const inputs = Array.isArray(r.args.inputs) ? r.args.inputs.map(String) : []
      if (inputs.some(d => !known.has(d))) fail('an input digest is not one of the run\'s input sets', 'invalid-source')
      const submission = await submissionDigest(c.capability ?? `${r.project}/${r.service}/${r.verb}`, r.args, r.files ?? null)
      const { slot, recorded } = await m.reserveOutput(run.ws, run.ref, { node, key: String(r.args.key), request, submission, candidate: String(r.args.candidate ?? 'main'), title: String(r.args.title), refOf: r.ref!, files: r.fileList!, inputDigests: inputs, attempt: (caller as { attempt: string }).attempt }).catch(e => rethrow(e))
      const seal = await sha(slot.manifest)
      const t = recorded ? null : await g.issueGrant(area, instance!, { project: r.project, service: r.service, verb: r.verb, digest: r.digest, request, seal }, { ...(caller as Extract<GrantCaller, { kind: 'attempt' }>), node })
      return say({ output: slot.output, state: recorded ? 'linked' : slot.state, manifest: slot.manifest, seal, ...(t ? t : {}), expiresReservation: slot.expires })
    }
    let output = String(r.output ?? ''), key = String(r.key ?? r.args?.key ?? '')
    if (sub === 'recover-output') {
      // p10: by (node, key) alone; the sealed folder on the share is the evidence, the worker's source is not needed.
      if (!node || !key) fail('recover-output takes the node and the key of the submission', 'usage')
      const slot = await m.slotOf(run.ws, run.ref, node, key).catch(e => rethrow(e))
      if (!slot) fail(`no output of node ${node} was reserved under key ${key}; the source is needed to submit it`, 'not-found')
      output = slot!.output
    }
    const res = await m.linkOutput(run.ws, run.ref, { output, key, receipt: typeof r.receipt === 'string' ? r.receipt : null }, { by: run.record.executor.name, via: 'cli', attempt: (caller as { attempt: string }).attempt }).catch(e => rethrow(e))
    const o = res.record.outputs![res.output]
    return say({ output: res.output, duplicate: !!res.duplicate, run: `${run.ref.workflow}/${run.ref.run}`, ref: o.ref, digest: o.digest, file: o.file, candidate: o.candidate, later: res.later ?? [], journal: res.journal ?? 'written' })
  }
  return fail('agdev core command grant | reserve-output | link-output | recover-output | output-evidence (internal; used by agdev pj-<id> <verb>) | reservations [--reconcile]', 'usage')
}

// better_curator p3 (run-output-lookup-v1): the coordinator's evidence for a run selector. `instance` other than this
// coordinator's: unavailable (that installation's coordinator holds it). observe: a verify records output.observe of
// the selected output through verifyOutput — for the local operator, or the open attempt of that same run; anyone
// else gets the evidence without an observation.
async function lookupEvidence(area: string, instance: string, p: Parsed, args: Record<string, unknown>, o: { caller: GrantCaller | null; run: Awaited<ReturnType<typeof callerOf>>['run']; observe: boolean }): Promise<Record<string, unknown>> {
  const project = String(args.project ?? o.run?.project ?? ''), runText = String(args.run ?? ''), output = args.output === undefined ? null : String(args.output)
  const base = { schema: 'ag.agdev-run-output-evidence.v1', instance, project, run: runText, state: 'unavailable', outputs: {}, reservations: {}, availability: {}, observed: new Date().toISOString() }
  if (args.instance !== undefined && String(args.instance) !== instance) return { ...base, instance: String(args.instance), reason: `run evidence of installation ${String(args.instance)} is kept by its own coordinator; this is ${instance}` }
  const m = /^([a-z0-9][a-z0-9_.-]{0,63})\/(run-[a-z0-9][a-z0-9_.-]{0,59})$/.exec(runText)
  if (!project || !m) return { ...base, reason: 'the selector needs --project and --run <workflow>/<run>' }
  if (output !== null && !/^o[1-9][0-9]{0,5}$/.test(output)) return { ...base, reason: `"${output}" is not an output number (o1, o2, …)` }
  const ref = { workflow: m[1], run: m[2] }
  const x = await openExec(p)
  let ws: import('../server/workspace.ts').Workspace
  try { ws = await x.workspace(project) } catch (e) { return { ...base, reason: `project ${project} is not readable here: ${(e as Error).message}` } }
  const sh = await import('../server/shares.ts')
  sh.setShareArea(area)
  const { outputEvidence } = await import('../server/outputEvidence.ts')
  const ev = await outputEvidence(ws, ref, { instance, project, output }) as unknown as Record<string, unknown>
  if (!o.observe || !output) return ev
  const quick = args.quick === true
  const mine = !o.caller ? null : o.caller.kind === 'operator' ? { by: process.env.USER || 'operator' } : (o.run && o.run.ws.reg.id === ws.reg.id && `${o.run.ref.workflow}/${o.run.ref.run}` === runText) ? { by: o.run.record.executor.name, attempt: (o.caller as { attempt: string }).attempt } : null
  const outputs = ev.outputs as Record<string, unknown>
  if (!outputs[output]) return { ...ev, observation: { output, mode: quick ? 'quick' : 'full', status: 'not-recorded', detail: `the run records no ${output}`, recorded: false } }
  if (!mine) {
    let found: { status: string; detail: string }
    try {
      const space = await (await import('../server/runspace.ts')).runSpace(ws, ref)
      const rec = (await (await import('../server/runs.ts')).readRun(ws, ref)).record
      found = rec ? await sh.checkOutput(space, rec, output, { quick }) : { status: 'unavailable', detail: 'the run record is not readable here (published only); its output is checked by the coordinator\'s operator' }
    } catch (e) { found = { status: 'unavailable', detail: (e as Error).message } }
    return { ...ev, observation: { output, mode: quick ? 'quick' : 'full', ...found, recorded: false, reason: 'this caller does not record in that run (the local operator or the run\'s open attempt does)' } }
  }
  try {
    const ctx = { via: 'curator-verify', quick, ...mine }
    const r = await sh.verifyOutput(ws, ref, output, ctx)
    return { ...ev, observation: { output, mode: quick ? 'quick' : 'full', status: r.status, detail: r.detail, recorded: true, by: mine.by } }
  } catch (e) {
    return { ...ev, observation: { output, mode: quick ? 'quick' : 'full', status: (e as Error).name === 'ShareUnavailable' ? 'unavailable' : 'not-observed', detail: (e as Error).message, recorded: false } }
  }
}

// p10: the coordinator's output reservations, for the operator: one line each with its next permitted action.
async function reservations(p: Parsed, area: string): Promise<number> {
  if (process.env.AGDEV_FORWARDED_BY || process.env.WFE_ATTEMPT) fail('the reservations are the coordinator operator\'s view', 'grant-refused')
  const m = await import('../server/shares.ts')
  m.setShareArea(area)
  const x = await openExec(p)
  const { readRun } = await import('../server/runs.ts')
  const { runSpace } = await import('../server/runspace.ts')
  const opened = async (wsId: string, ref: { workflow: string; run: string }) => {
    const ws = await x.workspace(wsId)
    return { ws, record: (await readRun(await runSpace(ws, ref), ref).catch(() => null))?.record ?? null }
  }
  const out = await m.reservations(opened, { reconcile: p.flags.has('reconcile') })
  if (p.flags.has('json')) { console.log(JSON.stringify({ ok: true, ...out }, null, 1)); return 0 }
  for (const r of out.rows) console.log(`${r.workspace} ${r.run} ${r.node} ${r.output} ${r.state}${r.uncertain ? ' (uncertain)' : ''} key=${r.key} age=${Math.round(r.ageSeconds / 60)}m artifact=${r.artifact ?? '-'} attempts=${r.attempts.join(',') || '-'}\n    next: ${r.next}`)
  for (const pr of out.problems) console.log(`problem: ${pr}`)
  if (!out.rows.length) console.log('no output reservations')
  return 0
}

// ensure_notification p1 (docs/person-requests.md): what waits for the person, and a request registered by hand for
// real work no record carries (a key to keep, a decision only the owner can take that a report would otherwise name).
async function cmdPerson(p: Parsed): Promise<number> {
  const [what, sub, id] = p.positional
  const { port, opt, out, Refused, UsageError } = await import('./common.ts')
  const base = `http://127.0.0.1:${port(p)}/`
  const call = async (path: string, init?: RequestInit) => {
    const r = await fetch(new URL(path, base), { ...init, headers: { 'content-type': 'application/json' } }).catch(e => { throw new Refused(`the service at ${base} does not answer (${(e as Error).message})`) })
    const body = await r.json().catch(() => ({})) as Record<string, unknown>
    if (!r.ok) throw new Refused(String(body.error ?? `${r.status} ${r.statusText}`), body)
    return body
  }
  if (what !== 'request' && what !== 'requests') throw new UsageError('agdev core person requests | person request add --text … --why … --receipt … --by … [--needs …] [--project …] [--url …] [--block <what waits>]… [--evidence <ref>]… [--origin <report or record>] [--done-when <what shows it done>] | person request close <manual:id> --outcome done|withdrawn --evidence … --by …')
  if (what === 'requests' || !sub || sub === 'list') {
    // p4: --combined adds every followed installation's requests, keyed by origin (docs/person-requests.md *Across installations*)
    const combined = p.flags.has('combined')
    const v = await call(combined ? 'api/person/requests/combined?maxAge=0&refresh=1' : 'api/person/requests?maxAge=0') as { person: string; complete: boolean; items: { id: string; kind: string; text: string; since: string | null; action: { url: string | null } }[]; faults?: { id: string; reason: string; correction: string }[]; index?: { cursor: number } | null; origins?: Record<string, { label: string; state: string; stale: boolean; lastOk: string | null; error: string | null; open: number; suppressed: number; health: { complete: boolean; failed: string[] } | null }>; local?: { complete: boolean; count: number } }
    out([`${v.items.length} request(s) for ${v.person}${v.complete ? '' : ' (INCOMPLETE: a source did not answer)'}${v.index ? `, index cursor ${v.index.cursor}` : ''}`,
      ...(combined ? [`  local: ${v.local?.count ?? '?'} (${v.local?.complete ? 'complete' : 'INCOMPLETE'})`, ...Object.entries(v.origins ?? {}).map(([k, o]) => `  origin ${k} (${o.label}): ${o.state}${o.stale ? ', STALE' : ''}${o.health && !o.health.complete ? `, its own view incomplete (${o.health.failed.join(', ')})` : ''}; ${o.open} open${o.suppressed ? `, ${o.suppressed} suppressed` : ''}; last read ${o.lastOk ?? 'never'}${o.error ? ` — ${o.error}` : ''}`), ...(Object.keys(v.origins ?? {}).length ? [] : ['  no followed installation (peers.json personRequests.follow)'])] : []),
      ...v.items.map(i => `- ${i.id} [${i.kind}] since ${i.since ?? '?'}: ${i.text.split('\n')[0].slice(0, 160)}${i.action.url ? ` — ${i.action.url}` : ''}`),
      ...(v.faults ?? []).map(f => `! fault ${f.id}: ${f.reason}. Correct: ${f.correction}`)].join('\n'), v)
    return 0
  }
  const by = opt(p, 'by') ?? process.env.WFE_ATTEMPT_AGENT
  // ensure_notification p3: while the service does not answer, an add or close is queued in this area's journal
  // (server/personRequestJournal.ts) and applied, in order and once by its receipt, when WFE answers again.
  const queued = async (op: 'add' | 'close', receipt: string | undefined, body: Record<string, unknown>, e: unknown): Promise<number | null> => {
    if (!(e instanceof Refused) || !/does not answer/.test(e.message)) return null
    if (!receipt) throw new Refused(`${e.message}; give --receipt to queue it until WFE answers`)
    const { queueEntry } = await import('../server/personRequestJournal.ts')
    const { areaDir } = await import('./common.ts')
    const file = queueEntry(areaDir(p), { op, receipt, body })
    out(`WFE does not answer: queued (${file}); it is registered once, in order, when WFE answers again.`, { queued: file, op, receipt })
    return 0
  }
  if (sub === 'add') {
    const many = (k: string) => p.opts.get(k) ?? []
    const body = { ...(opt(p, 'id') ? { id: opt(p, 'id') } : {}), text: opt(p, 'text'), why: opt(p, 'why'), needs: opt(p, 'needs'), project: opt(p, 'project'), url: opt(p, 'url'), blocks: many('block'), evidence: many('evidence'), basis: opt(p, 'basis'), origin: opt(p, 'origin'), doneWhen: opt(p, 'done-when'), by, receipt: opt(p, 'receipt') }
    let r: { request: { id: string; text: string }; duplicate: boolean }
    try { r = await call('api/person/requests/manual', { method: 'POST', body: JSON.stringify(body) }) as typeof r }
    catch (e) { const q = await queued('add', opt(p, 'receipt'), body, e); if (q !== null) return q; throw e }
    out(`${r.duplicate ? 'Already registered (same receipt)' : 'Registered'}: ${r.request.id} — ${r.request.text.slice(0, 160)}. It is in the person's requests until it is closed (agdev core person request close ${r.request.id} --outcome done|withdrawn --evidence …).`, r)
    return 0
  }
  if (sub === 'close' && id) {
    const body = { id, outcome: opt(p, 'outcome'), evidence: opt(p, 'evidence'), by, receipt: opt(p, 'receipt') }
    let r: { request: { id: string; state: string }; duplicate: boolean }
    try { r = await call(`api/person/requests/manual/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ op: 'close', ...body }) }) as typeof r }
    catch (e) { const q = await queued('close', opt(p, 'receipt'), body, e); if (q !== null) return q; throw e }
    out(`${r.duplicate ? 'Already closed (same receipt)' : 'Closed'}: ${r.request.id} is ${r.request.state}.`, r)
    return 0
  }
  // ensure_notification p2: bind an existing Catalog item as a decision the person is needed for (the producer's
  // operation), or withdraw that need. The item keeps its own lifecycle; its request is catalog:<ref>.
  if (sub === 'require' && id) {
    const many = (k: string) => p.opts.get(k) ?? []
    const r = await call('api/person/requests/required', { method: 'POST', body: JSON.stringify({ ref: id, why: opt(p, 'why'), basis: opt(p, 'basis'), evidence: many('evidence'), scope: opt(p, 'scope'), blocks: many('block'), by, receipt: opt(p, 'receipt') }) }) as { binding: { id: string; state: string; subject: { title: string } }; duplicate: boolean }
    out(`${r.duplicate ? 'Already required (one request per item)' : 'Required'}: ${r.binding.id} (${r.binding.state}) — ${r.binding.subject.title}`, r)
    return 0
  }
  if (sub === 'withdraw' && id) {
    const r = await call(`api/person/requests/required/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ op: 'withdraw', evidence: opt(p, 'evidence'), by, receipt: opt(p, 'receipt') }) }) as { binding: { id: string; state: string }; duplicate: boolean }
    out(`${r.duplicate ? 'Already withdrawn (same receipt)' : 'Withdrawn'}: ${r.binding.id} is ${r.binding.state}.`, r)
    return 0
  }
  // ensure_notification p3: the lines of a report that declare work for the person (`Person: <request ID>` or
  // `Person: pending <receipt>`), checked against the index. It flags; it never registers or closes anything.
  if (sub === 'check' && id) {
    const { readFileSync } = await import('node:fs')
    const text = readFileSync(id, 'utf8')
    // p4: the parser is shared with the service's audit (shared/personDeclarations.ts)
    const rows = (await import('../shared/personDeclarations.ts')).declarationsOf(text)
    const ids = [...new Set(rows.flatMap(r => r.ids))], receipts = [...new Set(rows.flatMap(r => r.pending ? [r.pending] : []))]
    const v = (ids.length || receipts.length) ? await call(`api/person/requests/lookup?ids=${encodeURIComponent(ids.join(','))}&receipts=${encodeURIComponent(receipts.join(','))}`) as { ids: Record<string, { state: string } | null>; receipts: Record<string, { id: string; state: string } | null> } : { ids: {}, receipts: {} }
    const lines = rows.map(r => {
      if (!r.ids.length && !r.pending) return `! line ${r.line}: declares work for the person without a request ID: reference the native request, or register it (agdev core person request add --receipt …) and name it`
      const parts = [...r.ids.map(x => `${x}: ${v.ids[x]?.state ?? 'UNKNOWN to the index'}`), ...(r.pending ? [`pending ${r.pending}: ${v.receipts[r.pending] ? `${v.receipts[r.pending]!.id} ${v.receipts[r.pending]!.state}` : 'NOT registered yet (queued or missing)'}`] : [])]
      return `${parts.some(x => /UNKNOWN|NOT registered/.test(x)) ? '!' : '-'} line ${r.line}: ${parts.join('; ')}`
    })
    out([`${rows.length} declaration(s) of work for the person in ${id}`, ...lines].join('\n'), { declarations: rows, lookup: v })
    return 0
  }
  // ensure_notification p4: the service's audit of declarations, for maintenance (it registers and closes nothing)
  if (sub === 'audit') {
    const v = await call(`api/person/requests/audit${p.flags.has('now') ? '?run=1' : ''}`) as { at: string | null; coverage: Record<string, unknown>; findings: { kind: string; where: string; line: number | null; detail: string; state: string; first: string }[]; resolved: { id: string; at: string; how: string }[] }
    const open = v.findings.filter(f => f.state === 'open')
    out([`audit at ${v.at ?? 'never'}: ${open.length} finding(s)${v.findings.length > open.length ? `, ${v.findings.length - open.length} re-checked before they count` : ''}`,
      ...Object.entries(v.coverage).map(([k, x]) => `  coverage ${k}: ${String(x)}`),
      ...v.findings.map(f => `${f.state === 'open' ? '!' : '?'} ${f.kind} ${f.where}${f.line ? `:${f.line}` : ''} — ${f.detail} (since ${f.first})`),
      ...v.resolved.slice(0, 5).map(r => `- resolved ${r.id} at ${r.at}: ${r.how}`)].join('\n'), v)
    return 0
  }
  if (sub === 'retire' && id) {
    const r = await call(`api/person/requests/providers/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ op: 'retire', evidence: opt(p, 'evidence'), by }) }) as { closed: string[] }
    out(`Retired ${id}: ${r.closed.length} open request(s) closed${r.closed.length ? ` (${r.closed.join(', ')})` : ''}.`, r)
    return 0
  }
  throw new UsageError('agdev core person request add|close|list | person request retire <service.<project>.<service>> --evidence … --by … | person request require <catalog ref> --why … --evidence <ref>… --receipt … [--basis reserved|person-only|policy|delegation|workflow] [--block …] | person request withdraw <catalog ref> --evidence … (agdev core person request without arguments for usage)')
}

export const COMMANDS: CommandDef[] = [
  { name: 'command', run: cmdCommand },
  { name: 'person', run: cmdPerson },
]
