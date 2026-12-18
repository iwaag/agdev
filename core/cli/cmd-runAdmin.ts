// Run administration: run, delegate, review, request, share, present, observe, runs, rename-project,
// coordinate, challenge, conversation (discussion), manifest, dialogue, context.
// (agdev_core_redesign p7: split out of cli/core.ts; shared pieces in cli/common.ts.)
import { dirname,isAbsolute,join,relative,resolve,sep } from 'node:path'
import { readFileSync } from 'node:fs'
import { ExecStore } from '../server/exec.ts'
import { loadRegistry } from '../server/registry.ts'
import { RequestError } from '../server/workspace.ts'
import { readRun } from '../server/runs.ts'
import { runCommand } from './run.ts'
import { CONTEXT_HELP,contextCommand } from './context.ts'
import { CHALLENGE_HELP,challengeCommand } from './challenge.ts'
import { CONVERSATION_HELP,MANIFEST_HELP,conversationCommand } from './conversation.ts'
import { DIALOGUE_HELP,dialogueCommand } from './dialogue.ts'
import { COORDINATE_HELP,coordinateCommand } from './coordinate.ts'
import { discussionTurn,quietly } from './evidence.ts'
import { closeExec,forgetExec,UsageError,Refused,opt,registryFile,areaDir,giteaFile,giteaOf,port,workspace,workspaceNamed,serviceState,out,execStore,openExec,readRunRecord,entrustRef,assignmentOpts,describeAssignment,runProfileOf } from './common.ts'
import type { CommandDef,Parsed } from './common.ts'


async function cmdRun(p: Parsed): Promise<number> {
  await openExec(p)
  return runCommand({
    positional: p.positional,
    opt: k => opt(p, k),
    opts: k => p.opts.get(k) ?? [],
    flag: k => p.flags.has(k),
    workspace: () => workspace(p),
    out,
    usage: m => new UsageError(m),
    refused: (m, detail) => new Refused(m, detail),
    serviceUrl: async () => { const s = await serviceState(p); return s.running && s.sameRegistry ? s.url : null },
    exec: () => execStore!,
    area: () => areaDir(p),
    access: async () => { const g = await giteaOf(p); return { registryFile: registryFile(p), area: areaDir(p), gitea: g, giteaProblem: g ? undefined : `no Gitea setting at ${giteaFile(p)}` } },
  }).finally(() => { closeExec() })
}


// Delegation (p10): a run's agent entrusting a delegate node's work.
async function cmdDelegate(p: Parsed): Promise<number> {
  const { delegateCommand } = await import('./delegate.ts')
  await openExec(p)
  return delegateCommand({
    positional: p.positional, opt: k => opt(p, k), opts: k => p.opts.get(k) ?? [], flag: k => p.flags.has(k),
    workspace: () => workspace(p), out, usage: m => new UsageError(m), refused: (m, detail) => new Refused(m, detail),
    serviceUrl: async () => { const s = await serviceState(p); return s.running && s.sameRegistry ? s.url : null },
    exec: () => execStore!, area: () => areaDir(p),
  }).finally(() => { closeExec() })
}


// `agdev core review …` (p17, docs/reviews.md): a person's review of completed work.
async function cmdReview(p: Parsed): Promise<number> {
  const { reviewCommand } = await import('./review.ts')
  if (p.positional[0] !== 'help' && p.positional.length && !p.flags.has('help')) await openExec(p)
  return reviewCommand({
    positional: p.positional, opt: k => opt(p, k), opts: k => p.opts.get(k) ?? [], flag: k => p.flags.has(k),
    workspace: () => workspace(p), out, usage: m => new UsageError(m), refused: (m, detail) => new Refused(m, detail),
    serviceUrl: async () => { const s = await serviceState(p); return s.running && s.sameRegistry ? s.url : null },
    exec: () => execStore!, area: () => areaDir(p),
  }).finally(() => { closeExec() })
}


// Presentations of a run's result (p7): frozen bundles in the run folder,
// served on this host by instances that outlive the attempt.
async function cmdShare(p: Parsed): Promise<number> {
  const [sub, arg] = p.positional
  const m = await import('../server/shares.ts')
  const { formatRef, humanBytes, parseRef } = await import('../shared/shares.ts')
  m.setShareArea(areaDir(p))
  switch (sub) {
    case 'list': {
      const cfg = m.loadShareConfig()
      const rows = await Promise.all(Object.entries(cfg.shares).map(async ([id, s]) => ({ share: id, root: s.root, ...(await m.shareRoot(id, cfg)), download: m.downloadBase(id, cfg) })))
      out(rows.length ? rows.map(r => `${r.share.padEnd(16)} ${r.state.padEnd(12)} ${r.root}${r.detail ? `  (${r.detail})` : ''}${r.download ? `\n${' '.repeat(17)}download: ${r.download}` : ''}`).join('\n') : `No shares configured on this host (${join(areaDir(p), m.SHARES_FILE)}).`, { ok: true, file: cfg.file, shares: rows })
      return 0
    }
    case 'resolve':
    case 'ls': {
      if (!arg) throw new UsageError(`${sub} <reference, path or description of a shared item>`)
      const l = await m.locate(p.positional.slice(1).join(' '))
      const one = l.state === 'ok' ? l.matches[0] : null
      if (sub === 'resolve') {
        const url = one ? m.downloadUrl(parseRef(one.ref)!) : null
        const lines = one
          ? [`${one.ref}: ok (${one.folder ? 'folder' : 'file'}${one.as === 'reference' ? '' : `; "${l.text}" read as ${one.as}`})`, `  here: ${one.abs}`, ...(url ? [`  download: ${url}`] : [])]
          : [`"${l.text}": ${l.state} — ${l.detail}`,
            ...l.matches.map(x => `  ${x.ref}  (${x.folder ? 'folder' : 'file'}; read as ${x.as})`),
            ...(l.state !== 'ambiguous' ? l.tried.map(x => `  tried ${formatRef(x.share, x.path)} (${x.as}): ${x.state}`) : []),
            ...(l.nearest ? [`  nearest existing folder: ${l.nearest} (agdev core share ls; agdev core share find <name> searches by name)`] : [])]
        out(lines.join('\n'), { ok: !!one, ...l, ref: one?.ref ?? null, abs: one?.abs ?? null, url })
        return one ? 0 : 1
      }
      if (!one) throw new Refused(`"${l.text}": ${l.state} — ${l.detail}`)
      const max = Number(opt(p, 'max') ?? 500)
      const files = await m.listFiles(one.abs, { max: 100000 })
      out([...files.slice(0, max).map(f => `${String(f.bytes).padStart(12)}  ${f.path}`), `${one.ref}: ${files.length} files, ${humanBytes(files.reduce((n, f) => n + f.bytes, 0))}${files.length > max ? ` (first ${max} shown)` : ''}`].join('\n'), { ok: true, ref: one.ref, files })
      return 0
    }
    case 'find': {
      if (!arg) throw new UsageError('find <name> [--share <s>] [--under <ref or path>] [--max-entries <n>] [--depth <n>] [--limit <n>]')
      const num = (k: string) => { const v = opt(p, k); if (v === undefined) return undefined; const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new UsageError(`--${k} takes a positive whole number`); return n }
      let shares = p.opts.get('share')
      let under: string | undefined
      const u = opt(p, 'under')
      if (u) {
        const l = await m.locate(u)
        if (l.state !== 'ok' || !l.matches[0].folder) throw new Refused(`--under "${u}": ${l.state === 'ok' ? 'not a folder' : `${l.state} — ${l.detail}`}`)
        shares = [l.matches[0].share]; under = l.matches[0].path
      }
      const f = await m.findInShares(p.positional.slice(1).join(' '), { shares, under, maxEntries: num('max-entries'), maxDepth: num('depth'), limit: num('limit') })
      const lines = [
        ...f.matches.map(x => `${x.ref}  (${x.folder ? 'folder' : 'file'})`),
        ...f.searched.map(x => `searched ${x.under}: ${x.state === 'ok' ? `${x.entries} entries${x.detail ? `, ${x.detail}` : ', complete'}` : `${x.state} — ${x.detail}`}`),
        f.matches.length ? `${f.matches.length} match${f.matches.length === 1 ? '' : 'es'}${f.complete ? '' : ' (search incomplete: there may be more)'}`
          : f.complete ? `"${f.name}" is not in ${f.searched.map(x => x.under).join(', ')} (every entry was read)` : `"${f.name}" was not found in the part searched; the search was incomplete, so this is not absence`,
      ]
      out(lines.join('\n'), { ok: f.matches.length > 0, ...f })
      return f.matches.length ? 0 : 1
    }
    case 'verify': {
      if (!arg) throw new UsageError('verify <manifest.json>')
      const { readFileSync } = await import('node:fs')
      const r = await m.verifyManifest(readFileSync(resolve(arg), 'utf8'), { quick: p.flags.has('quick') })
      out(`${r.ref} (${r.digest.slice(0, 19)}…): ${r.status} — ${r.detail}`, { ok: r.status === 'verified', ...r })
      return r.status === 'verified' ? 0 : 1
    }
    default: throw new UsageError('share list | resolve <ref or path> | ls <ref or path> | find <name> | verify <manifest.json>')
  }
}


async function cmdPresent(p: Parsed): Promise<number> {
  const [sub, runArg, third] = p.positional
  const { Presenter } = await import('../server/present.ts')
  const { registerPresentation, resolveRef } = await import('../server/runs.ts')
  const pr = new Presenter({ registryFile: registryFile(p), area: areaDir(p), by: opt(p, 'by') })
  const need = (k: string) => { const v = opt(p, k); if (!v?.trim()) throw new UsageError(`--${k} is required`); return v }
  try {
    if (sub === 'reconcile') { const notes = await pr.reconcile(); out(notes.join('\n') || 'Every recorded instance is serving or stopped as recorded.', { ok: true, notes }); return 0 }
    // fixes/stall p7: the display PCs native presentations may open on, and what each can do now; every open opening.
    if (sub === 'hosts') {
      const cfg = pr.config().native
      const { workerFacts } = await import('../server/present.ts')
      const { openExec } = await import('./common.ts')
      const x = await openExec(p)
      const names = Object.keys(x.workers().workers)
      const hosts = names.map(w => { const d = pr.displayOf(w); const f = workerFacts(areaDir(p), w)?.facts as { display?: { session?: string | null; platform?: string } } | undefined; return { worker: w, allowed: cfg.hosts.includes(w), ok: d.ok, why: d.why || null, platform: d.platform, session: f?.display?.session ?? null } })
      const open = pr.nativeRows({ open: true }).map(row => ({ run: `${row.workspace} ${row.workflow}/${row.run}`, presentation: row.presentation, ...pr.nativeView(row) }))
      out([`Native openings: ${cfg.paused ? 'PAUSED' : 'on'}; hosts ${cfg.hosts.join(', ') || 'none'}; default ${cfg.defaultHost ?? 'none'}, ${cfg.defaultHours} h (max ${cfg.maxHours} h), readiness ${cfg.readySeconds} s`,
        ...hosts.map(h => `  ${h.worker.padEnd(10)} ${h.allowed ? 'allowed ' : 'not allowed'} ${h.ok ? `display ok (${h.platform}, ${h.session})` : `no display: ${h.why}`}`),
        ...(open.length ? ['Open:', ...open.map(o => `  ${o.run} ${o.presentation} ${o.instance} on ${o.worker}: ${o.state}${o.stop ? `, stop ${o.stop.dispatched ? 'delivered' : 'AWAITING DELIVERY'} (${o.stop.reason})` : ''}; until ${o.expires}; evidence ${o.evidence.state ?? 'none'}${o.evidence.why ? ` (${o.evidence.why})` : ''}`)] : [])].join('\n'), { ok: true, native: cfg, hosts, open })
      return 0
    }
    const ws = await workspace(p)
    const ref = async () => { if (!runArg) throw new UsageError(`${sub} <run> …`); return resolveRef(ws, runArg) }
    switch (sub) {
      case 'register': {
        const r = await ref()
        if (!third) throw new UsageError('register <run> <node> --source <dir> --entry <file> --review <file.md> --title <text> [--native --platform darwin|linux|windows (--launch <file or .app> [--arg <a>]… | --manual <how>) [--requires <what>]…]')
        const attempt = opt(p, 'attempt') ?? process.env.WFE_ATTEMPT ?? undefined
        const { runSpace } = await import('../server/runspace.ts')
        const root = (await runSpace(ws, r)).root // the run's own copy (p9)
        const rel = (x: string) => { const a = resolve(x); const r2 = relative(root, a); return !r2.startsWith('..') && !isAbsolute(r2) && (isAbsolute(x) || relative(root, process.cwd()) !== '') ? (r2.split(sep).join('/') || '.') : x }
        // fixes/stall p7: a native program (docs/presentations.md *Native presentations*).
        const native = p.flags.has('native') ? { platform: need('platform') as 'darwin' | 'linux' | 'windows', launch: opt(p, 'launch') ?? null, args: p.opts.get('arg') ?? [], requires: p.opts.get('requires') ?? [], manual: opt(p, 'manual') } : undefined
        const res = await registerPresentation(ws, r, { node: third, source: rel(need('source')), entry: need('entry'), review: rel(need('review')), title: need('title'), ...(native ? { native } : {}) }, { by: opt(p, 'by'), via: 'cli', attempt, receipt: opt(p, 'receipt'), advice: p.flags.has('yes') ? { yes: true } : {} })
        const pz = res.presentation
        out(`${res.duplicate ? 'Already registered (same receipt): ' : 'Registered '}presentation ${pz.id} of ${r.workflow}/${r.run}${pz.native ? ` (native, ${pz.native.platform}${pz.native.launch ? `: ${pz.native.launch}` : ': manual launch only'})` : ''}: ${pz.files.length} files frozen in ${pz.folder}/ (revision ${pz.revision.slice(7, 19)}…).\nNext: ${pz.native ? `the person opens it in a human review (agdev core review prepare … --subject ${pz.id}); nothing is launched by registering it` : `agdev core present start ${r.workflow}/${r.run} ${pz.id}`}`, { ok: true, presentation: pz, duplicate: !!res.duplicate })
        return 0
      }
      case 'start': {
        const r = await ref()
        if (!third) throw new UsageError('start <run> <presentation>')
        const res = await pr.start(ws, r, third, { by: opt(p, 'by') })
        out(res.state === 'starting' ? `Presentation ${third} is being started by another request (instance ${res.instance.id}); ask again in a few seconds.`
          : `${res.reused ? 'Already served' : 'Serving'} presentation ${third}: ${res.url}${res.local ? ' (opens on this host only)' : ''}\nInstance ${res.instance.id}, pid ${res.instance.pid}; it keeps serving after this attempt ends. Stop: agdev core present stop ${r.workflow}/${r.run} ${third}`, { ok: true, ...res })
        return 0
      }
      case 'stop': {
        const r = await ref()
        const which = p.flags.has('all') ? 'all' : third
        if (!which) throw new UsageError('stop <run> <presentation> | stop <run> --all')
        const res = await pr.stop(ws, r, which, { by: opt(p, 'by') })
        const bad = res.filter(x => !x.ok)
        // Already stopped (p17 ex1: a human review's cleanup may have stopped
        // it first): an idempotent success that says by whom.
        const last = !res.length && which !== 'all' ? (await readRun(ws, r)).record?.presentations?.[which]?.last : undefined
        out(res.length ? res.map(x => `${x.presentation}: ${x.ok ? 'stopped' : 'NOT VERIFIED'} — ${x.detail}`).join('\n') : last?.status === 'stopped' ? `${which} is already stopped (recorded by ${last.by} at ${last.at}: ${last.detail}); nothing to stop.` : 'Nothing of this run is served or open.', { ok: !bad.length, results: res })
        return bad.length ? 1 : 0
      }
      // fixes/stall p7: open a native presentation on a display PC, for the person. From an attempt only on the person's
      // current words (--because answer:<q>[:<i>] naming the PC and lifetime); never by registration or completion.
      case 'open': {
        const r = await ref()
        if (!third) throw new UsageError('open <run> <presentation> --on <worker> --hours <n> [--closer <who>] [--because answer:<q>[:<i>]] [--wait <s>]')
        const rec = (await readRun(ws, r)).record
        if (!rec) throw new UsageError(`run ${r.workflow}/${r.run} cannot be read`)
        const attempt = opt(p, 'attempt') ?? process.env.WFE_ATTEMPT
        const b = opt(p, 'because')
        let because: string | null = null
        if (attempt) {
          const m = b ? /^answer:([a-z0-9]+)(?::(\d+))?$/.exec(b) : null
          const q = m ? rec.questions[m[1]] : undefined
          const a = q ? (m![2] ? q.answers[Number(m![2]) - 1] : q.answers.at(-1)) : undefined
          if (!a) throw new UsageError('an agent opens a window only on the person\'s current instruction: --because answer:<q>[:<i>] naming an answered question of this run that asked for it (which PC, how long)')
          if (a.from === rec.executor?.name || a.by === rec.executor?.name) throw new UsageError(`answer ${b} is the agent's own; it must be the person's`)
          because = `${b} from ${a.from} at ${a.at}: ${a.text.slice(0, 200)}`
        } else if (b) because = b
        const hours = opt(p, 'hours') !== undefined ? Number(opt(p, 'hours')) : null
        const by = opt(p, 'by') ?? (attempt ? rec.executor?.name ?? 'agent' : (await import('../server/person.ts')).thePerson() ?? 'person')
        const res = await pr.openNative(ws, r, third, { by, worker: opt(p, 'on') ?? null, hours, closer: opt(p, 'closer') ?? null, because, receipt: opt(p, 'receipt') ?? null })
        const row = await pr.waitNative(res.instance.id, Number(opt(p, 'wait') ?? '150') * 1000)
        const v = pr.nativeView(row)
        out(`${res.reused ? 'Already open' : row.state === 'serving' ? 'Open' : row.state === 'starting' ? 'Opening' : 'Not opened'}: ${third} on ${v.worker} (${row.state}), until ${v.expires}; closes: ${v.closer}.${row.state === 'starting' ? ` ${v.startDispatched ? `Dispatched ${v.startDispatched}; waiting for the app's readiness.` : 'Not taken by the worker yet (its next heartbeat).'} Check: agdev core present status ${r.workflow}/${r.run}` : row.state === 'serving' ? `\nStop: agdev core present stop ${r.workflow}/${r.run} ${third}` : `\n${row.detail ?? ''}`}`, { ok: row.state === 'serving' || row.state === 'starting', instance: row.id, native: v })
        return row.state === 'serving' || row.state === 'starting' ? 0 : 1
      }
      case 'manual': {
        const r = await ref()
        if (!third) throw new UsageError('manual <run> <presentation>')
        const rec = (await readRun(ws, r)).record
        const pz = rec?.presentations?.[third]
        if (!rec || !pz?.native) throw new UsageError(`${third} is not a native presentation of ${r.workflow}/${r.run}`)
        const { manualText } = await import('../server/present.ts')
        const { runSpace } = await import('../server/runspace.ts')
        const root = (await runSpace(ws, r)).root
        out(`${manualText(rec, pz)}\nOn this host: ${root}/${pz.folder}/content/`, { ok: true, folder: `${root}/${pz.folder}/content`, native: pz.native })
        return 0
      }
      case 'keep': {
        const r = await ref()
        if (!third) throw new UsageError('keep <run> <presentation> --note <text> --owner <who>')
        const b = opt(p, 'because')
        const m = b ? /^answer:([a-z0-9]+)(?::(\d+))?$/.exec(b) : null
        if (b && !m) throw new UsageError('--because is answer:<question>[:<answer index>]')
        const { runOp } = await import('../server/runs.ts')
        const res = await runOp(ws, r, { op: 'presentation.retain', presentation: third, note: need('note'), owner: need('owner'), ...(m ? { because: { kind: 'answer', question: m[1], ...(m[2] ? { answer: Number(m[2]) } : {}) } } : {}) } as never, { by: opt(p, 'by'), via: 'cli' })
        out(`${res.duplicate ? 'Already recorded' : 'Recorded'}: ${third} stays available on request; ${need('owner')} stops it later (agdev core present stop ${r.workflow}/${r.run} ${third}).`, { ok: true, presentation: res.record.presentations?.[third] })
        return 0
      }
      case 'status': {
        const refs = runArg ? [await ref()] : (await import('../server/runs.ts').then(m => m.listRuns(ws))).map(x => ({ workflow: x.workflow, run: x.run }))
        const views = []
        for (const r of refs) {
          const rec = (await import('../server/runs.ts').then(m => m.readRun(ws, r))).record
          if (!rec?.presentations) continue
          views.push({ ref: `${r.workflow}/${r.run}`, presentations: await pr.view(ws, rec) })
        }
        const nat = (x: import('../server/present.ts').PresentationView) => { const o = x.native!.opening; return o ? (o.closure && o.state === 'stopping' ? `ended on ${o.worker} (${o.closure.reason}: ${o.closure.detail}); cleanup NOT VERIFIED yet` : o.closure ? `closed on ${o.worker}: ${o.closure.reason} (${o.closure.detail})` : `${x.live ? 'OPEN' : o.state} on ${o.worker} until ${o.expires}, closes: ${o.closer}${o.stop ? `; stop ${o.stop.dispatched ? `delivered ${o.stop.dispatched}` : 'AWAITING DELIVERY'} (${o.stop.reason})` : ''}${o.evidence.why ? `; ${o.evidence.why}` : ''}`) : `never opened (native ${x.native!.platform}${x.native!.launch ? '' : ', manual launch only'}; agdev core present manual)` }
        out(views.length ? views.flatMap(v => [v.ref, ...v.presentations.map(x => `  ${x.id} ${x.state.padEnd(11)} ${x.title} — ${x.kind === 'native' ? nat(x) : x.live ? `LIVE ${x.url}${x.local ? ' (this host)' : ''}` : x.observed ? `not live: ${x.observed.detail}${['available', 'stop-failed'].includes(x.state) ? ' (recover: agdev core present start or stop)' : ''}` : 'never served'}  revision ${x.revision.slice(7, 19)}…${x.reviews.length ? `\n      for human review ${x.reviews.map(u => `${u.review} (${u.mode} ${u.instance})`).join(', ')}` : ''}`)]).join('\n') : 'No presentations.', { ok: true, runs: views })
        return 0
      }
    }
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    throw e
  } finally { pr.close() }
  throw new UsageError('agdev core present register|start|stop|keep|status|reconcile')
}


// A request: the text becomes the run's request.md and the executor is
// queued. From a person (--author) or from an agent (p8; user_catalog p3).
async function cmdRequest(p: Parsed): Promise<number> {
  let [workflow] = p.positional
  // workflow_oriented p3: a person may leave the choice to the run (a freework run marked
  // workflowChosen: false); an agent names one, since it can read the correspondence.
  let notChosen = false
  if (!workflow) {
    if (opt(p, 'author') && !opt(p, 'requester') && !process.env.WFE_ATTEMPT) { workflow = 'freework'; notChosen = true }
    else {
      const ws = await workspace(p).catch(() => null)
      const g = await giteaOf(p)
      const text = g && ws?.reg.project ? await (async () => { const m = await import('../server/workflowChoice.ts'); return m.correspondenceText(await m.correspondence({ registryFile: registryFile(p), area: areaDir(p), gitea: g }, ws.reg.project!)) })().catch(() => '') : ''
      throw new UsageError(`request needs a workflow: an agent names the one that serves the request.${text ? `\n\n${text}` : ' (agdev core workflows <project> says which serves what)'}`)
    }
  }
  if (opt(p, 'braindump') !== undefined) throw new UsageError('--braindump is no longer an option: a run has a request. Use --request <file|-> --author <person> for a person\'s words')
  const source = opt(p, 'request')
  if (!source) throw new UsageError('--request <file|-> is required: the request text')
  const author = opt(p, 'author')
  if (author && opt(p, 'requester')) throw new UsageError('give --author <person> (a person\'s request) or --requester <agent> (an agent\'s request), not both')
  const file = author ? source : undefined, requestFile = author ? undefined : source
  const runProfile = runProfileOf(p.opts.get('run-profile')) // agdev_core_redesign p12: checked before anything is allocated
  const ws = await workspace(p)
  const x = await openExec(p)
  try {
    const text = readFileSync((file ?? requestFile) === '-' ? 0 : resolve((file ?? requestFile)!), 'utf8')
    // An executing attempt requesting work (project_migration p8): its run's
    // agent is the requester and its run what entrusted the request, and the
    // same command retried by that attempt is the same request.
    const attempt = process.env.WFE_ATTEMPT
    const row = attempt ? x.attemptRow(attempt) : undefined
    const own = row && row.state !== 'ended' ? (await readRunRecord(x, row)) : null
    const { createHash } = await import('node:crypto')
    const receipt = opt(p, 'receipt') ?? (own ? `attempt:${attempt}:${createHash('sha256').update(`${ws.reg.id}\n${workflow}\n${text}`).digest('hex').slice(0, 24)}` : `cli-${Date.now()}-${process.pid}`)
    let input: Parameters<ExecStore['request']>[0]['input']
    if (requestFile) {
      const requester = opt(p, 'requester') ?? own?.agent
      if (!requester) throw new UsageError('say whose request this is: --author <person> for a person\'s words, or --requester <agent> with --entrusted-by <ref> for an agent\'s request')
      const by = opt(p, 'entrusted-by')
      const entrustedBy = by ? entrustRef(by) : own ? { kind: 'run' as const, project: own.project, workflow: row!.workflow, run: row!.run } : undefined
      if (!entrustedBy) throw new UsageError('--entrusted-by is required outside an executing attempt: <project>/<workflow>/<run>, note:<text> or file:<path>')
      const original = opt(p, 'original')
      input = { from: 'agent', text, requester, entrustedBy, ...(opt(p, 'on-behalf-of') ? { onBehalfOf: opt(p, 'on-behalf-of') } : {}), ...(original ? { original: readFileSync(original === '-' ? 0 : resolve(original), 'utf8') } : {}) }
    }
    const pred = opt(p, 'predecessor')
    const predecessor = pred ? await (await import('../server/runs.ts')).resolveRef(ws, pred) : undefined
    // Work requested from a discussion turn is recorded there as executed
    // (argue p4 ex3), journaled by the request's receipt.
    const ev = own ? await discussionTurn(x, areaDir(p)) : null
    const journal = ev ? await quietly(async () => ev.wfs.beginRequest(ev.turn, { workspace: ws.reg.id, workflow, receipt })) : null
    let r: Awaited<ReturnType<typeof x.request>>
    // Challenges named with the request (challenge p1), pinned now: the run
    // is given each as it is at this revision.
    // Braindumps of the catalog cited with it (user_catalog p4): the ground
    // the request stands on, each as it is at the catalog's head now.
    const wanted = p.opts.get('challenge') ?? [], cites = p.opts.get('cite') ?? []
    let attachments: import('../server/runs.ts').PinnedAttachment[] = []
    if (wanted.length || cites.length) {
      const { attachRequests, citeRequests, ConversationStore } = await import('../server/conversations.ts')
      const cs = new ConversationStore({ area: areaDir(p), exec: x })
      try { attachments = await cs.pinnedFor(attachRequests(wanted), citeRequests(cites)) } finally { cs.close() }
    }
    const trial = p.flags.has('editing') ? { file: workflow } : undefined
    const assignment = assignmentOpts(p, opt(p, 'by') ?? own?.agent ?? author ?? input?.requester ?? 'cli')
    const mspec = opt(p, 'manifest')
    const manifest = mspec ? await (await import('../server/manifests.ts')).resolveManifest(await (await import('../server/nodeCatalog.ts')).catalogContextOf(areaDir(p)), mspec) : undefined
    // situation_aware_workflow p1 (docs/cycles.md): --cycle '<json {task, n, claim, policy?}>' of a claimed cycle (signaller), with --manifest.
    const cspec = opt(p, 'cycle')
    const cycle = cspec ? await (async () => {
      if (!manifest) throw new UsageError('--cycle is given with the cycle\'s pinned manifest: --manifest <id>@v<N>')
      let c: Record<string, unknown>
      try { c = JSON.parse(cspec.startsWith('@') ? readFileSync(resolve(cspec.slice(1)), 'utf8') : cspec) } catch (e) { throw new UsageError(`--cycle: ${(e as Error).message} (a JSON object {task, n, claim, policy?}, or @<file>)`) }
      return (await import('../server/manifests.ts')).cycleFor(areaDir(p), { task: c.task, n: c.n, claim: c.claim, policy: c.policy, by: opt(p, 'by') ?? own?.agent ?? author ?? input?.requester ?? 'cli' }, manifest.ref)
    })() : undefined
    try { r = await x.request({ workspace: ws.reg.id, workflow, ...(notChosen ? { notChosen: true } : {}), text, author: author ?? input?.requester ?? '', receipt, by: opt(p, 'by') ?? own?.agent, via: 'cli', predecessor, node: opt(p, 'node'), ...(input ? { input } : {}), ...(attachments.length ? { attachments } : {}), ...(manifest ? { manifest } : {}), ...(assignment ? { assignment } : {}), ...(runProfile ? { runProfile } : {}), ...(cycle ? { cycle } : {}), ...(trial ? { trial } : {}) }) } catch (e) { if (journal !== null) ev?.wfs.abort(journal); ev?.close(); throw e }
    if (ev && journal !== null) { const rec = await quietly(() => ev.wfs.finishRequest(journal, `${ws.reg.id}/${r.ref.workflow}/${r.ref.run}`)); if (rec) process.stderr.write(`Recorded in discussion ${ev.turn.conv}: workflow record ${rec.id} (executed).\n`) }
    ev?.close()
    const src = (await (await import('../server/runs.ts')).readRun(await (await import('../server/runspace.ts')).runSpace(ws, r.ref), r.ref)).record?.definition.source
    const from = src?.kind === 'published' ? ` Definition and code: ${src.repository}@${src.commit.slice(0, 10)} (${src.branch}).` : src?.kind === 'trial' ? ` Trial: ${src.file} (sha256 ${src.sha256.slice(0, 12)}) on ${src.baseline.repository}@${src.baseline.commit.slice(0, 10)}.` : src?.kind === 'workspace' ? ` Definition: workspace ${src.workspace} (${src.reason}).` : ''
    // workflow_oriented p1: what the chosen workflow serves, and the project's others.
    const g = await giteaOf(p)
    const note = g && ws.reg.project && !r.duplicate ? await (await import('../server/workflowChoice.ts')).choiceNote({ registryFile: registryFile(p), area: areaDir(p), gitea: g }, ws.reg.project, r.ref.workflow) : []
    out([`${r.duplicate ? 'Already requested (same receipt)' : 'Requested'}: run ${r.ref.workflow}/${r.ref.run} in ${ws.reg.id}; job ${r.job.id} is ${r.job.state}${r.job.worker ? ` for execution node ${r.job.worker}` : ''}.${from}`, ...(manifest ? [`Manifest: ${manifest.ref.manifest}@v${manifest.ref.version} (sha256 ${manifest.ref.sha256.slice(0, 12)}…, catalog ${manifest.ref.catalog?.commit.slice(0, 12) ?? '?'}) as manifest.md in the run folder.`] : []), ...(assignment ? [`Assignment of task ${assignment.task}: ${describeAssignment(assignment)} (this run and every delegation from it).`] : []), ...(runProfile ? [`Run profile: ${runProfile} (this run only; its delegations choose their own).`] : []), ...(cycle ? [`Cycle context: ${(await import('../shared/cycle.ts')).cycleLine(cycle)}`] : []), ...note].join('\n'), { ...r, ...(note.length ? { choice: note } : {}) })
    return 0
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    throw e
  } finally { x.close(); forgetExec() }
}


async function cmdObserve(p: Parsed): Promise<number> {
  const { Observer } = await import('../server/observe.ts')
  const workspaceOpt = opt(p, 'workspace'), runs = p.opts.get('run') ?? [], terminal = p.flags.has('terminal'), view = opt(p, 'view'), maxAge = opt(p, 'max-age')
  if (view && view !== 'work') throw new UsageError('--view is work')
  if (maxAge !== undefined && !(Number(maxAge) >= 0)) throw new UsageError('--max-age is a number of seconds, 0 or more')
  type Served = import('../server/observeSnapshot.ts').Served
  let o: Served | null = null
  let via = ''
  if (!p.flags.has('local')) {
    // fixes/longtask_board p1 (D9): one computation, many readers — the service's snapshot.
    const q = new URLSearchParams()
    if (workspaceOpt) q.set('workspace', workspaceOpt)
    for (const r of runs) q.append('run', r)
    if (terminal) q.set('terminal', '1')
    if (view) q.set('view', view)
    if (maxAge !== undefined) q.set('maxAge', maxAge)
    try {
      const r = await fetch(`http://127.0.0.1:${port(p)}/api/observe?${q}`, { signal: AbortSignal.timeout(20_000) })
      const body = await r.json() as Served & { error?: string }
      const { areaInstance } = await import('../server/version.ts')
      const mine = areaInstance(dirname(registryFile(p)))
      if (r.ok && body.schema && (!mine || !body.instance || body.instance === mine)) o = body
      else via = r.ok ? 'the service on this port serves another installation' : `the service answered ${r.status}: ${body.error ?? ''}`
    } catch (e) { via = `no service answered (${(e as Error).message})` }
  }
  if (!o) {
    const x = await openExec(p)
    try {
      const local = await new Observer(x, registryFile(p)).observe({ workspace: workspaceOpt, runs, terminal, index: 'read' })
      const { project } = await import('../server/observeSnapshot.ts')
      o = project({ ...local, snapshot: { computedAt: local.observedAt, ageSeconds: 0, durationMs: null, refreshing: false, lastError: null, full: false } }, { view })
      if (via) o.problems = [...o.problems, { code: 'local', message: `computed in this process: ${via}` }]
    } finally { x.close(); forgetExec() }
  }
  const s = o.snapshot
  const lines = [`Observed ${o.observedAt} on ${o.host}: executor ${o.executor.state}${o.executor.ageSeconds !== null ? ` (heartbeat ${o.executor.ageSeconds} s ago)` : ''}${o.executor.slot ? `, executing ${o.executor.slot.workspace} ${o.executor.slot.run}` : ''}${o.executor.queued ? `, ${o.executor.queued} queued` : ''}`,
    ...(s && s.ageSeconds ? [`  (snapshot ${s.ageSeconds} s old${s.refreshing ? ', refreshing' : ''})`] : []),
    ...o.runs.map(r => `  ${`${r.identity.workspace} ${r.identity.workflow}/${r.identity.run}`.padEnd(36)} ${(r.situation ?? r.source.state).padEnd(16)} ${r.waiting ? `${r.waiting.responsible}: ${r.waiting.reason}` : ''}${r.problems.length ? `\n    ${r.problems.map(x => x.message).join('\n    ')}` : ''}`),
    ...o.problems.map(x => `  problem: ${x.message}`)]
  out(lines.join('\n'), o)
  return 0
}


async function cmdRuns(p: Parsed): Promise<number> {
  const [sub] = p.positional
  if (sub === 'migrate') return cmdMigrate(p)
  if (sub === 'relocate') return cmdRelocate(p)
  if (sub === 'storage' || sub === 'discard') return cmdRunsStorage(p, sub)
  // expo p2: finished runs since a date across the registered projects, with the level the person gave them.
  if (sub === 'finished') {
    const since = opt(p, 'since'); if (!since) throw new UsageError('agdev core runs finished --since <date> [--level none|looked-over|reviewed] [--project <id>] [--plumbing]')
    const level = opt(p, 'level')
    if (level && !['none', 'looked-over', 'reviewed'].includes(level)) throw new UsageError('--level is none, looked-over or reviewed')
    const { finishedRuns } = await import('../server/lookOver.ts')
    const x = await openExec(p)
    try {
      const r = await finishedRuns({ workspaces: async () => (await loadRegistry(registryFile(p))).workspaces, open: id => x.workspace(id) }, { since, ...(level ? { level: level as 'none' } : {}), ...(opt(p, 'project') ? { project: opt(p, 'project')! } : {}), plumbing: p.flags.has('plumbing') })
      const word = (l: string) => l === 'looked-over' ? 'looked over' : l === 'none' ? 'not seen' : l
      out([`${r.runs.length} run(s) finished since ${r.since}${level ? `, level ${level}` : ''}:`, ...r.runs.map(x => `  ${x.ref.padEnd(40)} ${x.ended.slice(0, 16)}Z  ${word(x.level)}${x.levelOf?.lookedOver ? ` (${x.levelOf.lookedOver.occasion.label}, ${x.levelOf.lookedOver.at.slice(0, 10)})` : ''}${x.levelOf?.synthetic && x.level === 'none' ? ' (synthetic check only)' : ''}  ${x.title ?? ''}`), ...r.unreadable.map(u => `  unreadable workspace ${u.workspace}: ${u.problem}`)].join('\n'), r)
      return 0
    } finally { x.close(); forgetExec() }
  }
  // project_migration p7: record the execution node of every unfinished run.
  if (sub === 'assign-nodes') {
    const by = opt(p, 'by'); if (!by) throw new UsageError('--by <name> is required')
    const x = await openExec(p)
    try {
      const notes = await x.migrateNodes({ dryRun: p.flags.has('dry-run'), by })
      out(notes.join('\n') || 'Every unfinished run has its execution node recorded.', { ok: true, notes })
      return 0
    } finally { x.close(); forgetExec() }
  }
  if (sub !== 'index') throw new UsageError('usage: agdev core runs index [--rebuild] [--workspace <id>] | agdev core runs migrate [--dry-run] [--workspace <id>] --by <name> | agdev core runs relocate [--dry-run] [--workspace <id>] --by <name> | agdev core runs assign-nodes [--dry-run] --by <name>')
  const { inspectIndex } = await import('../server/runspace.ts')
  const ws = await workspace(p)
  const entries = await inspectIndex(ws, { rebuild: p.flags.has('rebuild') })
  const lines = entries.length ? entries.map(e => `  ${e.ref.padEnd(28)} ${e.state.padEnd(9)} ${e.branch ?? ''}${e.problem ? `\n    ${e.problem}` : ''}`) : ['  (no run has a working copy in this workspace)']
  out([`Run copies of workspace ${ws.reg.id}:`, ...lines].join('\n'), { workspace: ws.reg.id, entries })
  return entries.some(e => e.state === 'damaged') ? 1 : 0
}


// The run folders' lifetime (fixes/longtask_board p3, docs/storage.md *Lifetime*).
async function cmdRunsStorage(p: Parsed, sub: string): Promise<number> {
  const x = await openExec(p)
  try {
    if (sub === 'storage') {
      const ws = await workspace(p)
      const { judge, keepsOf, isDue } = await import('../server/discard.ts')
      const { folders, readState } = await import('../server/discardPass.ts')
      const keeps = await keepsOf(ws)
      const refused = (await readState(x.ctx.area)).refused[ws.reg.id] ?? {}
      const runs = []
      for (const ref of await folders(ws)) {
        const j = await judge(x, ws, ref, { keeps })
        runs.push({ ...j, dueNow: isDue(j) && !j.reasons.length, ...(refused[j.ref] ? { refused: refused[j.ref] } : {}) })
      }
      const keepText = keeps.size ? ` Keeps: ${[...keeps].map(([w, ms]) => `${w} ${ms % 86_400_000 === 0 ? `${ms / 86_400_000}d` : `${ms / 3_600_000}h`}`).join(', ')}; the others 24h.` : ' Every workflow keeps 24h.'
      const lines = [`Run folders of workspace ${ws.reg.id}: ${runs.length}, ${runs.filter(r => r.dueNow).length} due for deletion now.${keepText}`,
        ...runs.map(r => `  ${r.ref.padEnd(32)} ${r.copy.padEnd(9)} ${r.kind ? `${r.kind}, due ${r.due}${r.dueNow ? ' (due now)' : ''}` : ''}${r.reasons.length ? `${r.kind ? '; ' : ''}kept: ${r.reasons[0]}` : ''}${'refused' in r && r.refused ? `  [refused since ${r.refused.since}]` : ''}`)]
      out(lines.join('\n'), { workspace: ws.reg.id, keeps: Object.fromEntries(keeps), runs })
      return 0
    }
    // One pass of the deletion by hand (the service runs it hourly).
    const { discardPass } = await import('../server/discardPass.ts')
    const limit = opt(p, 'limit'), pause = opt(p, 'pause')
    const wsId = opt(p, 'workspace')
    const r = await discardPass({ exec: x, area: x.ctx.area, registryFile: x.ctx.registryFile, dryRun: p.flags.has('dry-run'), workspace: wsId, ignoreLoad: p.flags.has('ignore-load'), limit: limit ? Number(limit) : undefined, pauseMs: pause ? Number(pause) : undefined, log: line => process.stderr.write(`${line}\n`), slowRefresh: () => false })
    const per = Object.entries(r.perWorkspace).filter(([, v]) => v.due || v.deleted || v.refused).map(([w, v]) => `  ${w.padEnd(20)} ${r.dryRun ? 'would delete' : 'deleted'} ${v.deleted}, refused ${v.refused}, due ${v.due}, kept ${v.kept}`)
    out([`Deletion${r.dryRun ? ' (dry run)' : ''}: ${r.deleted.length} ${r.dryRun ? 'would be deleted' : 'deleted'}, ${r.refused.length} refused, ${r.due} due${r.skipped ? `; stopped: ${r.skipped}` : ''}`, ...per, ...r.refused.map(f => `  refused ${f.workspace}/${f.ref}: ${f.reasons[0] ?? ''}`)].join('\n'), r)
    return r.refused.some(f => f.outcome === 'failed') ? 1 : 0
  } finally { x.close(); forgetExec() }
}


// Moving runs' folders into durable storage (improve_wfrun p2, docs/storage.md).
async function cmdRelocate(p: Parsed): Promise<number> {
  const { relocate, relocationPlan } = await import('../server/relocate.ts')
  const x = await openExec(p)
  try {
    const only = opt(p, 'workspace')
    if (p.flags.has('dry-run')) {
      const plan = await relocationPlan(x, only)
      const n = (a: string) => plan.runs.filter(r => r.action === a).length
      out([`Relocation plan (nothing was changed). Executor: ${plan.executor}.`, `  relocate ${n('relocate')}, relocated already ${n('relocated')}, blocked ${n('blocked')}`, ...plan.runs.filter(r => r.action === 'blocked').map(r => `  blocked ${r.workspace}/${r.ref}: ${r.why}`)].join('\n'), plan)
      return 0
    }
    const by = opt(p, 'by'); if (!by) throw new UsageError('--by <name> is required')
    const r = await relocate(x, { workspace: only, allowLive: p.flags.has('allow-live-executor'), by })
    out([`Moved ${r.moved.length}, already durable ${r.already}. Recovery copies: ${r.backup}`, ...r.blocked.map(b => `  blocked ${b}`), ...r.problems.map(b => `  problem ${b}`)].join('\n'), r)
    return r.problems.length ? 1 : 0
  } finally { x.close(); forgetExec() }
}


// The p9 migration (docs/storage.md *Migration*): an inventory first
// (--dry-run changes nothing), then the move of non-terminal runs into
// working copies of their own; resumable from its journal.
async function cmdRenameProject(p: Parsed): Promise<number> {
  const [from, to] = p.positional
  const repository = opt(p, 'repository'), by = opt(p, 'by')
  if (!from || !to || !repository) throw new UsageError('usage: agdev core rename-project <from> <to> --repository <name> [--preview] --by <name>')
  const { renamePreview, renameProject } = await import('../server/renameProject.ts')
  const x = await openExec(p)
  try {
    const o = { from, to, repository, by: by ?? 'preview', allowLive: p.flags.has('allow-live-executor'), sessions: opt(p, 'sessions') }
    if (p.flags.has('preview')) {
      const v = await renamePreview(x, o)
      out([`Rename ${from} → ${to} (nothing was changed). Executor: ${v.executor}.`,
        `  workspace ${v.workspace.from} → ${v.workspace.to}${v.workspace.moved ? ' (moved already)' : ''}`,
        `  runs ${v.runs.total}: to rename ${v.runs.toRename}, renamed ${v.runs.renamed}`,
        `  session folders ${v.sessions}; context folder ${v.contexts ? 'present' : 'absent'}`,
        ...v.stores.filter(s => s.rows).map(s => `  ${s.store}.${s.change}: ${s.rows}`),
        ...v.problems.map(t => `  problem: ${t}`)].join('\n'), v)
      return v.problems.length ? 1 : 0
    }
    if (!by) throw new UsageError('--by <name> is required')
    const r = await renameProject(x, o)
    out([`Renamed ${from} → ${to}. Journal: ${r.journal}`, ...Object.entries(r.steps).map(([k, v]) => `  ${k}: ${JSON.stringify(v.detail ?? null).slice(0, 400)}`), ...r.problems.map(t => `  problem: ${t}`)].join('\n'), r)
    return r.problems.length ? 1 : 0
  } finally { x.close(); forgetExec() }
}


async function cmdMigrate(p: Parsed): Promise<number> {
  const { inventory, migrate } = await import('../server/migrate.ts')
  const x = await openExec(p)
  try {
    const only = opt(p, 'workspace')
    if (p.flags.has('dry-run')) {
      const inv = await inventory(x, only)
      const lines = ['Inventory (nothing was changed):', `Executor: ${inv.executor}`, ...inv.runs.map(r => `  ${`${r.workspace}/${r.ref}`.padEnd(36)} ${r.action.padEnd(13)} ${r.why}${r.jobs ? `; ${r.jobs} queued job(s)` : ''}${r.checkpoints.length ? `; checkpoints ${r.checkpoints.map(c => `${c.id} ${c.state}`).join(', ')} keep their mode` : ''}${r.presentations.length ? `; open presentations ${r.presentations.join(', ')}` : ''}`),
        'Repositories:', ...inv.repositories.map(r => `  ${r.workspace} ${r.path.padEnd(20)} ${r.branch ?? '(detached)'} ${r.head?.slice(0, 10) ?? '?'}${r.dirty.length ? ` — ${r.dirty.length} uncommitted` : ''}`),
        ...inv.unattributed.map(u => `Uncommitted in ${u.workspace}, outside run folders (not moved): ${u.paths.join(', ')}`)]
      out(lines.join('\n'), inv)
      return 0
    }
    const by = opt(p, 'by')
    if (!by?.trim()) throw new UsageError('--by <name> is required: who migrates')
    const env = (await giteaOf(p)) ? await (await giteaOf(p))!.gitEnv() : {}
    const r = await migrate(x, { workspace: only, by: by.trim(), env, allowLive: p.flags.has('allow-live-executor') })
    out([`Recovery copies: ${r.backup}`, `Migrated: ${r.migrated.join(', ') || '—'}`, `Already migrated: ${r.already.join(', ') || '—'}`, `Kept where they are:`, ...r.kept.map(k => `  ${k}`), ...(r.blocked.length ? ['Blocked:', ...r.blocked.map(b => `  ${b}`)] : []), ...(r.problems.length ? ['Problems:', ...r.problems.map(b => `  ${b}`)] : [])].join('\n'), { ...r, inventory: undefined })
    return r.problems.some(x => !/uncommitted files outside run folders/.test(x)) || r.blocked.length ? 1 : 0
  } catch (e) {
    if (e instanceof Error && !(e instanceof UsageError) && !(e instanceof RequestError)) throw new Refused(e.message)
    throw e
  } finally { x.close(); forgetExec() }
}


// Execution coordination (improve_wfrun p4, docs/coordination.md).
async function cmdCoordinate(p: Parsed): Promise<number> {
  return coordinateCommand({
    positional: p.positional, opt: k => opt(p, k), opts: k => p.opts.get(k) ?? [], flag: k => p.flags.has(k), out,
    usage: m => new UsageError(m), refused: (m, d) => new Refused(m, d),
    exec: () => openExec(p), workspace: id => workspaceNamed(p, id),
    resolveRun: async (ws, text) => (await import('../server/runs.ts')).resolveRef(ws, text),
  })
}


// Challenges (challenge p1, docs/challenges.md).
async function cmdChallenge(p: Parsed): Promise<number> {
  return challengeCommand({
    positional: p.positional, opt: k => opt(p, k), opts: k => p.opts.get(k) ?? [], flag: k => p.flags.has(k), out,
    usage: m => new UsageError(m), refused: (m, d) => new Refused(m, d), isUsage: e => e instanceof UsageError || e instanceof Refused,
    area: () => areaDir(p), env: async () => { const g = await giteaOf(p); return g ? g.gitEnv() : {} },
  })
}


// Conversations (project_migration p8 … challenge p2, docs/conversations.md);
// `agdev core discussion` is the same command under its former name.
async function cmdConversation(p: Parsed): Promise<number> {
  return conversationCommand({
    positional: p.positional, opt: k => opt(p, k), opts: k => p.opts.get(k) ?? [], flag: k => p.flags.has(k), out,
    usage: m => new UsageError(m), refused: (m, d) => new Refused(m, d),
    exec: () => openExec(p), area: () => areaDir(p),
  })
}


// Manifests (big_long_task p4, docs/manifests.md): `agdev core manifest …` is the conversation command's manifest part.
async function cmdManifest(p: Parsed): Promise<number> {
  return cmdConversation({ ...p, positional: ['manifest', ...p.positional] })
}


// Character dialogue (argue p5, docs/dialogue.md).
async function cmdDialogue(p: Parsed): Promise<number> {
  return dialogueCommand({
    positional: p.positional, opt: k => opt(p, k), flag: k => p.flags.has(k), out,
    usage: m => new UsageError(m), exec: () => openExec(p), area: () => areaDir(p),
  })
}


// Scoped context (workflow_editor p13, docs/context.md).
async function cmdContext(p: Parsed): Promise<number> {
  return contextCommand({
    positional: p.positional, opt: k => opt(p, k), opts: k => p.opts.get(k) ?? [], flag: k => p.flags.has(k), out,
    usage: m => new UsageError(m), refused: (m, d) => new Refused(m, d),
    area: () => areaDir(p),
    access: async () => { const g = await giteaOf(p); return { registryFile: registryFile(p), area: areaDir(p), gitea: g, giteaProblem: g ? undefined : `no Gitea setting at ${giteaFile(p)}` } },
    workspace: () => workspace(p), exec: () => openExec(p),
    resolveRun: async (ws, text) => (await import('../server/runs.ts')).resolveRef(ws, text),
  })
}

// The commands of this module, with their help (cli/core.ts builds the index and the dispatch from these).
export const COMMANDS: CommandDef[] = [
  { name: "runs", run: cmdRuns, help: `agdev core runs index [--rebuild] [--workspace <id>]
agdev core runs finished --since <date> [--level none|looked-over|reviewed] [--project <id>] [--plumbing]
agdev core runs migrate [--dry-run] [--workspace <id>] --by <name> [--allow-live-executor]
agdev core runs relocate [--dry-run] [--workspace <id>] --by <name> [--allow-live-executor]
agdev core runs storage [--workspace <id>]
agdev core runs discard [--dry-run] [--limit <n>] [--workspace <id>] [--pause <ms>] [--ignore-load]

finished (expo p2): every completed run that ended since <date>, across the
registered projects (or one), with its level: reviewed (a review round a person
approved), looked-over (the person looked it over together with others,
agdev core run look-over) or none (a synthetic check counts as none and is said so).
Coordination's own runs are left out unless --plumbing. HTTP: GET
api/runs/finished?since=&level=&project=.

migrate (p9): moves runs recorded in a project workspace before p9 into
working copies of their own, without changing what they mean. --dry-run
prints the inventory and changes nothing: each run's state, hold, open
attempt, queued jobs, unpublished checkpoints and open presentations, the
action, each repository's head and the uncommitted files. Otherwise the
recovery copies are taken first (<area>/.local/backups/p9-migrate-…), then
each non-terminal run the execution host performs gets its copy under its own
id, its folder as it is now, and run.relocate. Nothing is queued, resumed or
announced; checkpoints keep their mode; completed, cancelled and IDE runs
stay where they are; uncommitted files outside run folders are reported, not
moved. Refused while the executor reports (stop it first). Running it again
continues an interrupted migration (journal <area>/.local/migrations/p9.json)
and changes nothing that is done.

relocate (improve_wfrun p2): moves existing runs' folders from their trees into
durable storage beside them, and links the documented path there. --dry-run
changes nothing. Stop the executor and the service first; recovery copies come
first, and running it again continues (journal <area>/.local/migrations/p2-records.json).

storage: each run folder of this workspace, the keep that applies, when it is due
for deletion and why it is kept. discard: one pass of the deletion the service runs
hourly (finished runs past their workflow's keep, 24h by default; stale and shell
copies after 14 days), paced, stopped when the observation's refresh gets slow;
--dry-run deletes nothing; --limit defaults to 20. agdev core run discard is one run.
docs/storage.md *Lifetime*.

index:

The runs of this workspace that have their own working copy (p9): each one's
state (ready, creating, damaged, rebuilt) and branch. Reads only, unless
--rebuild: a copy whose manifest (copy.json) is missing is given one
reconstructed from the copy itself — the run branch it has checked out and
the storage its run.json records. Nothing is cloned, checked out, restarted or
deleted; a copy whose repository is gone stays reported (its saved work is on
its branch). Exit 0 when every copy is usable; 1 when one is damaged.` },
  { name: "rename-project", run: cmdRenameProject, help: `agdev core rename-project <from> <to> --repository <name> [--preview] --by <name> [--allow-live-executor] [--sessions <dir>]

Renames a managed project on this host (rename/warden): workspace folder, registry,
run copies, run records, stores, settings, context folder, presentation configs and
session folders. --preview changes nothing. Rename the Gitea repository first, by its
id; stop the executor, the service, Observer and
its watchdog. Refused on any open attempt. Running it again continues from its journal
(<area>/.local/migrations/rename-<from>-<to>.json) and changes nothing that is done.
docs/storage.md *Renaming a project*.` },
  { name: "observe", run: cmdObserve, help: `agdev core observe [--json] [--workspace <id>] [--run [<workspace>:]<workflow>/<run>]... [--terminal] [--view work] [--max-age <s>] [--local]

Read through the running WFE service (fixes/longtask_board p1): the default
question is its shared snapshot, no older than --max-age seconds (default 30;
the answer's snapshot.ageSeconds says how old); --view work keeps the runs in
progress (a queue job, an open attempt, executing, stopping, due, not-started,
interrupted, unknown). --run and --terminal are computed fresh. --local, or no
service answering, computes in this process (with the settled index, read only).

A read-only snapshot of every run this host knows (observer p3,
docs/observation.md, schema ag.wfe-observation.v1): each run's identity
(uid = <project>/<workflow>/<run>#<creation>), where its live record is and
whether it read consistently, its situation, hold (human or not), attempts,
the attempt's process (alive, process group CPU, log: last write, turns,
session, an open tool call with its declared timeout, background tasks the
harness stopped), its queue position and the work ahead of it, open questions
and answers not taken up, what it waits for and whose move it is, the agent's
last report, recoveries, and publication or integration problems; and the
executor (heartbeat age, the slot, queued jobs).
  Reads   the registry, each run through its own copy, the executor store
          (one read transaction per run), attempt logs and one ps call.
  Changes nothing: no reconcile, no queueing, no copy, no record, no post.
  --run         only these runs (repeatable); listed even when settled
  --terminal    also completed or cancelled runs with nothing outstanding
                (by default they are left out; absence never means finished)
Exit 0 with the document; 1 when the registry cannot be read.` },
  { name: "run", run: cmdRun },
  { name: "delegate", run: cmdDelegate },
  { name: "review", run: cmdReview },
  { name: "present", run: cmdPresent, help: `agdev core present <subcommand> …   (presentations of a run's result; docs/presentations.md)

register <run> <node> --source <dir> --entry <file> --review <file.md> --title <text>
                                  freeze the files of <dir> (project-relative) as the
                                  run's next presentation (p1, p2 …): they are copied into
                                  devdocs/runs/<wf>/<run>/presentations/<p>/ with the
                                  review text and a manifest of hashes; the revision is
                                  the manifest's digest. From a running node, by the
                                  executing attempt (WFE_ATTEMPT). Later edits of <dir>
                                  never change a registered presentation. WFE may first
                                  answer with reminders (registered from a talk or work
                                  node, no cleanup planned); nothing is copied then, and
                                  the refusal says how to continue
start <run> <p>                   serve it on this host, in a session of its own (it
                                  outlives the attempt, a human wait, a stopped run and
                                  a service restart). Records it available only after
                                  its identity, review screen and entry answered. A
                                  second start returns the instance that serves it
stop <run> <p> | stop <run> --all stop the run's own instances and verify they are gone
                                  (process ended, port no longer answers); records
                                  stopped, or stop-failed (retry). Repeating is harmless
status [<run>]                    what each presentation's record says and what this host
                                  observes now; the review link only when it is live
reconcile                         after a restart: mark instances whose process is gone
register … --native --platform darwin|linux|windows (--launch <file|.app> [--arg a]… | --manual <how>) [--requires x]…
                                  a desktop program (fixes/stall p7): frozen with its
                                  executable modes and launch; nothing is launched by it.
                                  The viewer writes $AGDEV_PRESENT_LAUNCH to
                                  $AGDEV_PRESENT_READY once its window is drawn
open <run> <p> --on <worker> --hours <n> [--closer <who>] [--because answer:<q>]
                                  open a native presentation as a window on a display PC
                                  (present.json native.hosts), available once the app
                                  acknowledged its window; from an attempt only with the
                                  person's answer asking for it. Stop: present stop
manual <run> <p>                  how to launch a native presentation by hand (your own
                                  process: WFE neither tracks nor stops it)
hosts                             display PCs, whether each can open a window now, and
                                  every open native window (stops awaiting delivery)
keep <run> <p> --note <text> --owner <who> [--because answer:<q>[:<n>]]
                                  record that the person asked for it to stay
                                  available after the review (fix6): on whose words,
                                  and who stops it later. It starts, stops or keeps
                                  nothing; reminders then no longer call it a
                                  forgotten cleanup
Ask about a presentation: agdev core run ask <run> <node> --presentation <p> … (the
result-confirmation question; the answer binds that revision). Host settings:
<area>/present.json {bind, publicBase, ports, answerBase}.` },
  { name: "share", run: cmdShare, help: `agdev core share <subcommand> …   (shared areas on this host; docs/shares.md)

A share is where people put materials for agents and pick results up. They
name what they put there in their own words — "/agshare/folks/ponderer",
"agshare/folks/ponderer", "folks/ponderer", another PC's mount path — not
as a reference; resolve, ls and find read such words against the shares
this host has configured, never outside their roots, and print the
reference (shared://<share>/<path>, a trailing / for a folder) that records
and other hosts use.

list                       the shares this host has configured (<area>/shares.json) and
                           whether each is mounted here (its marker file answers)
resolve <ref or path>      what shared item the words name, and where it is on this host.
                           Accepts a reference, <share>/<path>, /<share>/<path>, a path
                           under this host's folder for a share, or a path inside a share.
                           Each reading is one stat (nothing is searched). Answers:
                             ok           one item: its reference, this host's path, its
                                          LAN download address
                             ambiguous    several items match (each is listed)
                             absent       no reading exists in the reachable shares
                                          (the nearest existing folder is named)
                             unavailable  a share it may be in is not reachable here
                                          (unmounted, or none configured): absence is
                                          not confirmed
                             unknown-share, outside
                           Paths printed here are this host's: never write them into a
                           tracked record, name the reference. Exit 1 unless ok
ls <ref or path> [--max <n>]
                           the files one item holds (path and size; nothing is hashed)
find <name> [--share <s>]... [--under <ref or path>] [--max-entries <n>] [--depth <n>]
     [--limit <n>]         search the shares for a file or folder by name, or by the last
                           segments of a path ("ponderer", "folks/ponderer", "*.png");
                           without case, breadth first, symbolic links not followed.
                           Bounded: entries read (default 50000), folder depth (12) and
                           matches (50). A search that met a bound, an unreadable folder
                           or an unreachable share says it was incomplete — then finding
                           nothing is not absence: narrow it with --under or raise a
                           bound. Exit 1 when nothing was found
verify <manifest.json> [--quick]
                           check an input-set or output manifest (devdocs/runs/…/inputs/
                           i<n>.json, outputs/o<n>.json, or a copy of one) against this
                           host's share: verified, changed or missing. Needs no run and
                           no workspace — how another PC checks a delivery it received
                           by reference. Exit 1 unless verified` },
  { name: "request", run: cmdRequest, help: `agdev core request <workflow> --request <file|-> --author <person> [--predecessor <run>] [--node <worker>] [--receipt <id>] [--editing] [--workspace <id>]
agdev core request --request <file|-> --author <person> [--workspace <project>]   (workflow_oriented p3: no workflow named —
  a freework run marked workflowChosen: false whose consultation chooses first; a person's request only)
agdev core request <workflow> --request <file|-> [--requester <agent>] [--entrusted-by <ref>] [--on-behalf-of <person>] [--original <file>] [--predecessor <run>] [--node <worker>] [--receipt <id>] [--workspace <id>]
Both take [--challenge <id>[@<commit>]]…: a challenge the work is about (agdev core challenge help), given to
the run as it is at that revision (its file in the run folder, input.attachments in run.json).
Both take [--cite <path>[@<commit>]]…: a braindump of the catalog the request stands on (agdev core catalog
braindump list), given to the run as it is at the catalog's head now (or at <commit>):
attachments/braindump-<path>@<commit>.md with its text, its review then and the projects grounded
on it. A cited braindump is the ground of the request, not an instruction to carry out in full and
not a preference; citing is never required. The braindump records the run under "cited by"
(agdev core catalog braindump show <path>).
Both take [--manifest <id>@v<N>] (big_long_task p3, p4; docs/manifests.md): an accepted manifest
(<id> alone: its latest accepted version; agdev core manifest list), given to the run as manifest.md
in its run folder with its version, hash and catalog commit (input.manifest). Every delegation of the run, and of its
children, carries the same version on.
Both take [--task <id> [--profile <p>] [--profile-for <project>=<p>]…] (ultracheap_task p1; docs/assignments.md):
the task this run serves and the execution profiles it assigns: --profile for the task's runs in general,
--profile-for for the runs in one project. Frozen in run.json (input.assignment) and carried by every
delegation; the run's attempts use the task's profile before the workflow's (a person's resume --profile
still comes first). Project, workflow and installation defaults are not changed.
Both take [--run-profile <name>] (agdev_core_redesign p12; docs/runs.md *Choosing a run's profile*): the execution
profile of this one new run (agdev core coordinate view --json lists what workers offer). Frozen in run.json
(input.runProfile, attributed to the requester), kept by its retries and corrections, never carried to its
delegations or hand-backs; it comes after a person's resume --profile and before a task's assignment. Omit it to
keep the defaults. The same receipt with another choice (or none) is refused as a conflict. Can be given with --task.
Both take [--cycle '<json {task, n, claim, policy?}>' | --cycle @<file>] with --manifest (situation_aware_workflow p1;
docs/cycles.md): the cycle of a long task this run serves, as signaller claimed it. WFE takes the review policy of the
pinned manifest version (refusing a claim that froze another); the run's routine reviews follow it, and every local
delegation and hand-back carries the context on. Without it a run is one-off work.

The text becomes the run's request.md. With --author it is a person's request
(their words); otherwise an agent's: what the agent wrote, not a person's
words (run.json input.from says which). From an executing attempt the requester is that run's
agent, it is entrusted by that run, and the receipt is derived from the
attempt and the text, so the same command retried finds the same run instead
of creating a second. --on-behalf-of names the person served; --original
keeps the words the request was derived from (the run's original-input.md),
so a rewritten request never replaces what was actually said. Use a
delegate node instead (agdev core run adjust, docs/delegation.md) when your own work
waits for the result and judges it.

A person's request to the executor (autolab): creates the run, in its own
working copy, with their words as request.md and queues its start. The same
receipt twice queues once. Other runs of the project — held, waiting or
working — never refuse it (p9). --predecessor names an earlier run this one
follows (reusing its plan, repairing or reversing it): the record keeps the
link and the agent is told where that run's records and saved branch are.
--node chooses the execution node (worker) that performs the run, over the
workflow's execution.node, the project's and the area's default
(<area>/workers.json; docs/workers.md). The run keeps it for every attempt.

Which definition runs (improve_wfrun p1): the workflow as published on the
project's default branch on Gitea, fetched now, and the run's code at the same
commit — never this workspace's files, whether it is behind, edited or on
another branch. run.json definition.source names the commit.
--editing runs a trial of this checkout's file of <workflow> instead (a
person's unapplied changes are tried with agdev core draft try): its
exact bytes (definition.source kind trial, with their sha256) on the published
code; the workspace's uncommitted project code is not part of it.` },
  { name: "context", run: cmdContext, help: CONTEXT_HELP },
  { name: "challenge", run: cmdChallenge, help: CHALLENGE_HELP },
  { name: "conversation", run: cmdConversation, help: CONVERSATION_HELP },
  { name: "discussion", run: cmdConversation, help: CONVERSATION_HELP },
  { name: "manifest", run: cmdManifest, help: MANIFEST_HELP },
  { name: "dialogue", run: cmdDialogue, help: DIALOGUE_HELP },
  { name: "coordinate", run: cmdCoordinate, help: COORDINATE_HELP },
]
