// Peer and cluster operations: peer, teamwork, cluster, manage, submit.
// (agdev_core_redesign p7: split out of cli/core.ts; shared pieces in cli/common.ts.)
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { existsSync,readFileSync,writeFileSync } from 'node:fs'
import { RequestError } from '../server/workspace.ts'
import { setJson,forgetExec,UsageError,Refused,opt,registryFile,areaDir,port,out,openExec,openTeamwork } from './common.ts'
import type { CommandDef,Parsed } from './common.ts'

async function cmdTeamwork(p: Parsed): Promise<number> {
  const [sub, arg] = p.positional
  // Packages (Step 4): built from published archives and this host's share; no link store.
  if (sub === 'package' || sub === 'restore') {
    const pk = await import('../server/teamworkPackage.ts')
    if (!arg) throw new UsageError(`agdev core teamwork ${sub} <request> …`)
    if (sub === 'package') {
      const outDir = opt(p, 'out'); if (!outDir) throw new UsageError('--out <new folder> is required')
      const sources = (p.opts.get('archive') ?? []).map(a => { const m = /^(.+)=([a-z0-9-]+)$/.exec(a); if (!m) throw new UsageError(`--archive <repository>=<instance>, not ${a}`); return { repository: m[1], instance: m[2], request: arg } })
      const pkg = await pk.buildPackage(sources, resolve(outDir), opt(p, 'by') ?? 'agdev core teamwork package')
      const lines = [`package of ${arg} in ${resolve(outDir)}: ${pkg.outputs.length} output(s), ${pkg.outputs.reduce((n, o) => n + o.files.length, 0)} file(s), ${pk.packageSize(resolve(outDir))} bytes; records from ${pkg.sources.map(s => `${s.instance}@${s.commit.slice(0, 12)}`).join(', ')}`]
      let backup: unknown = null
      if (p.flags.has('push')) { const b = await pk.backupPackage(areaDir(p), resolve(outDir)); backup = b; lines.push(`backed up to ${b.destination}: ${b.files} files hash-verified there`) }
      out(lines.join('\n'), { package: pkg, backup }); return 0
    }
    const into = opt(p, 'into'); if (!into) throw new UsageError('--into <new folder> is required')
    const r = await pk.restorePackage(areaDir(p), arg, resolve(into))
    out(`restored ${arg} into ${resolve(into)}: ${r.files} files verified against SHA256SUMS and every output against its manifest; records from ${r.package.sources.map(s => `${s.instance}@${s.commit.slice(0, 12)}`).join(', ')}`, r); return 0
  }
  const x = await openExec(p)
  const t = await openTeamwork(p, x)
  if (!t) throw new Refused('no usable peers.json here: this installation has no teamwork to archive (docs/peers.md)')
  try {
    switch (sub ?? 'status') {
      case 'status': {
        const o = await t.ta.origin()
        const rows = (await t.ta.status()).filter(r => !arg || r.request === arg)
        out([`Teamwork archive of ${t.ta.self}: ${'disabled' in o ? `disabled — ${o.disabled}` : `${o.web ?? o.url}, ${`instances/${t.ta.self}/teamwork/`}`}`,
          ...rows.map(r => `  ${r.request} ${r.role.padEnd(9)} ${r.peer.padEnd(20)} ${r.state.padEnd(10)} ${r.published?.commit ? `${r.published.commit.slice(0, 12)} ${r.published.records} records` : '—'}${r.live ? ` (live ${r.live.records}: ${Object.entries(r.live.runs).map(([u, q]) => `${u.split('#')[0]}@${q}`).join(', ')}; journal ${r.live.journal})` : ''}${r.error ? ` — ${r.error}` : ''}${r.url ? `\n      ${r.url}` : ''}`)].join('\n'), rows)
        return rows.some(r => r.state === 'failed') ? 1 : 0
      }
      case 'archive': {
        const r = await t.ta.publish(arg ? [arg] : p.flags.has('all') ? t.ta.requests().map(q => q.request) : undefined, { interruptAfterPush: p.flags.has('interrupt-after-push') })
        out([...r.published.map(m => `archived ${m.request}: ${m.records} new records (${m.commit.slice(0, 12)})`), ...r.unchanged.map(u => `${u}: nothing new (the published transcript already holds every record)`), ...r.failed.map(f => `${f.request}: FAILED — ${f.error}`), ...(!r.published.length && !r.unchanged.length && !r.failed.length ? ['nothing due'] : [])].join('\n'), r)
        return r.failed.length ? 1 : 0
      }
      case 'collect': {
        if (!arg) throw new UsageError('agdev core teamwork collect <request>: the records an export would publish (nothing is written)')
        const q = t.ta.requests().find(r => r.request === arg)
        if (!q) throw new Refused(`${arg} is neither sent nor received here`)
        const c = await t.ta.collect(q)
        setJson(true); out('', { request: q, horizon: c.horizon, records: c.records }); return 0
      }
    }
  } finally { t.close(); x.close(); forgetExec() }
  throw new UsageError('agdev core teamwork status [<request>] | archive [<request>|--all] [--interrupt-after-push] | collect <request> | package <request> --archive <repo>=<instance> --out <dir> [--push] | restore <request> --into <dir>')
}


// The agdev link (improve_multinodes p1, docs/peers.md): HTTP delivery to
// other installations, its configuration and what people read.
async function cmdPeer(p: Parsed): Promise<number> {
  const [sub, arg] = p.positional
  const { PeerStore, loadPeerConfig } = await import('../server/peerlink.ts')
  const x = await openExec(p)
  const s = new PeerStore({ area: areaDir(p), registryFile: registryFile(p), exec: x })
  try {
    switch (sub) {
      case 'process': { const notes = await s.process({ quietWhenBusy: true }); out(notes.join('\n') || 'Nothing to settle.', { ok: true, notes }); return 0 }
      case 'hello': { const notes = s.hello(); out(notes.join('\n') || 'No peers configured.', { ok: true, notes }); return 0 }
      // p3 (docs/management.md): the relationship, edited locally and checked.
      case 'set': {
        if (!arg) throw new UsageError('set <instance> [--label L] [--parentage parent|child|none] [--accept a,b] [--request a,b] [--grant observe,update] [--manage observe,update] [--replace-parent <instance>] [--endpoint <WFE API URL>] [--credential <file>|default] [--manage-credential <file>|default] [--accept-created yes|no] [--request-offered yes|no]')
        const { setPeer } = await import('../server/peersetup.ts')
        const list = (k: string) => { const v = opt(p, k); return v === undefined ? undefined : v.split(',').map(x => x.trim()).filter(Boolean) }
        const endpoint = opt(p, 'endpoint'), credential = opt(p, 'credential'), mcred = opt(p, 'manage-credential')
        const yesNo = (k: string) => { const v = opt(p, k); if (v === undefined) return undefined; if (v !== 'yes' && v !== 'no') throw new UsageError(`--${k} is yes or no`); return v === 'yes' }
        const r = setPeer(areaDir(p), { instance: arg, label: opt(p, 'label'), parentage: opt(p, 'parentage') as never, accept: list('accept'), request: list('request'), grant: list('grant') as never, manage: list('manage') as never, replaceParent: opt(p, 'replace-parent'),
          endpoint: endpoint === undefined ? undefined : endpoint.replace(/\/+$/, ''), credential: credential === undefined ? undefined : credential === 'default' ? null : credential,
          manageCredential: mcred === undefined ? undefined : mcred === 'default' ? null : mcred, acceptCreated: yesNo('accept-created'), requestOffered: yesNo('request-offered') })
        if (r.changed) s.hello()
        out([...(r.notes.length ? r.notes : ['nothing to change']), r.changed ? 'peers.json written; the relation is told to every peer on the next pass' : 'peers.json unchanged'].join('\n'), { ok: true, ...r })
        return 0
      }
      case 'unlink': {
        if (!arg) throw new UsageError('unlink <instance> [--remove [--force]]')
        const { unlinkPeer } = await import('../server/peersetup.ts')
        const r = unlinkPeer(areaDir(p), s, arg, { remove: p.flags.has('remove'), force: p.flags.has('force') })
        if (r.changed) s.hello()
        out([...r.notes, r.changed ? 'peers.json written' : 'peers.json unchanged'].join('\n'), { ok: true, ...r })
        return 0
      }
      case 'check': {
        const { check } = await import('../server/peersetup.ts')
        const r = check(areaDir(p), s)
        out([`Check: ${r.summary}`, ...(r.display ? [`Display: ${r.display}`] : []), ...r.peers.filter(x => !arg || x.instance === arg || x.label === arg).map(x => `  ${x.label} (${x.instance}): ${x.enrollment.state} — ${x.enrollment.detail}; heard ${x.heard ?? 'never'}${x.speaks.length ? `; speaks ${x.speaks.join(', ')}` : ''}`)].join('\n'), r)
        return r.ok ? 0 : 1
      }
      // cluster_teamwork p2: the bearer credentials of HTTP delivery. Tokens
      // are never printed: issue writes the file to hand over, install reads it.
      case 'credential': {
        const [, what, who] = p.positional
        const cfgOf = () => { const c = loadPeerConfig(areaDir(p)); if (!('config' in c)) throw new Refused('disabled' in c ? c.disabled : c.problems.join('; ')); return c.config }
        if (what === 'issue') {
          if (!who) throw new UsageError('credential issue <holder instance> --out <file> [--scope work|manage] [--by WHO]')
          const file = opt(p, 'out'); if (!file) throw new UsageError('--out <file> (written with mode 600; hand it to the holder\'s operator; the token is not printed)')
          const scope = opt(p, 'scope') ?? 'work'
          if (scope !== 'work' && scope !== 'manage') throw new UsageError('--scope is work (requests and their messages) or manage (only the management its relationship allows)')
          const target = resolve(file)
          if (existsSync(target)) throw new Refused(`${target} exists; nothing was issued (choose another file)`)
          const r = s.issueCredential(cfgOf(), who, opt(p, 'by') ?? process.env.USER ?? 'operator', scope)
          writeFileSync(target, `${r.token}\n`, { mode: 0o600, flag: 'wx' })
          out(`Issued ${r.scope} credential ${r.id} to ${who} (fingerprint ${r.fingerprint}); token written to ${target} (mode 600). Install it on ${who}: agdev core peer credential install ${cfgOf().self} --from <that file>; then remove the file.`, { ok: true, id: r.id, holder: who, fingerprint: r.fingerprint, scope: r.scope, file: target })
          return 0
        }
        if (what === 'install') {
          if (!who) throw new UsageError('credential install <issuer instance> --from <file|->')
          const from = opt(p, 'from'); if (!from) throw new UsageError('--from <file|-> (the token file the issuer wrote)')
          const token = readFileSync(from === '-' ? 0 : resolve(from), 'utf8')
          const r = PeerStore.installCredential(areaDir(p), cfgOf(), who, token)
          out(`Installed the ${r.scope} credential ${who} issued to this installation (fingerprint ${r.fingerprint}) at ${r.file} (mode 600).`, { ok: true, issuer: who, ...r })
          return 0
        }
        if (what === 'revoke') {
          if (!who) throw new UsageError('credential revoke <holder instance | credential id> [--by WHO]')
          const n = s.revokeCredential(who, opt(p, 'by') ?? process.env.USER ?? 'operator')
          out(n ? `Revoked ${n} credential(s) of ${who}: new deliveries with it are refused (401). Work it already delivered stands; cancel it explicitly if it must stop.` : `No unrevoked credential matches ${who}.`, { ok: true, revoked: n })
          return 0
        }
        if (what === 'list' || what === undefined) {
          const { credentialFile, readCredential } = await import('../server/peerlink.ts')
          const c = cfgOf()
          const { tokenFingerprint } = await import('../shared/peers.ts')
          const held = c.peers.flatMap(x => (['work', 'manage'] as const).map(scope => { const t = readCredential(areaDir(p), x, scope); return { peer: x.instance, label: x.label, scope, file: credentialFile(areaDir(p), x, scope), fingerprint: t ? tokenFingerprint(t) : null } })).filter(x => x.scope === 'work' || x.fingerprint)
          const issued = s.credentials()
          out(['Issued by this installation (it accepts these):', ...(issued.length ? issued.map(x => `  ${x.id} → ${x.peer} (${x.scope}): issued ${x.issued} by ${x.by}${x.revoked ? `, REVOKED ${x.revoked}` : ''}${x.used ? `, last used ${x.used}` : ', never used'}`) : ['  none']),
            'Installed here (this installation presents them):', ...held.map(x => `  ${x.label} (${x.peer}) ${x.scope}: ${x.fingerprint ? `fingerprint ${x.fingerprint}` : 'none'} — ${x.file}`)].join('\n'), { issued, held })
          return 0
        }
        throw new UsageError('agdev core peer credential issue|install|revoke|list')
      }
      case 'resend': {
        if (!arg) throw new UsageError('resend <request id>')
        const k = s.resend(arg); out(`${k} message(s) of ${arg} will be posted again.`, { ok: true, count: k }); return 0
      }
      case 'messages': {
        const m = s.messages(opt(p, 'request'))
        out([
          ...(m.inbox.length ? ['Posts of the retired Zulip link (history):', ...m.inbox.map(r => `  ${String(r.message).padStart(7)} ${r.state.padEnd(8)} ${r.type ?? '—'} ${r.request ?? ''} from ${r.sender_name} (${r.sender})${r.note ? `\n          ${r.note}` : ''}`)] : []),
          ...(m.http.length ? ['Received:', ...m.http.map(r => `  ${r.state.padEnd(8)} ${r.type} ${r.id} from ${r.peer} (${r.deliveries} deliver${r.deliveries === 1 ? 'y' : 'ies'}, first ${r.received})${r.note ? `\n          ${r.note}` : ''}`)] : []),
          'Sent or queued:', ...m.outbox.map(r => `  ${r.state.padEnd(6)} ${r.type.padEnd(8)} ${r.id}${r.route === 'http' ? '' : ' [retired Zulip link]'}${r.message ? ` → message ${r.message}` : ''}${r.error ? ` — ${r.error}` : ''}`),
        ].join('\n'), m)
        return 0
      }
      case 'status': {
        const cfg = loadPeerConfig(areaDir(p))
        const st = s.status()
        const c = 'config' in cfg ? cfg.config : null
        const { readCredential } = await import('../server/peerlink.ts')
        const mgmt = (x: NonNullable<typeof c>['peers'][number]) => x.grant.length || x.manage.length ? `; management credential ${readCredential(areaDir(p), x, 'manage') ? 'installed' : 'MISSING'}` : ''
        const counts = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${v} ${k}`).join(', ')
        out([
          `Configuration: ${c ? `this installation ${c.self}` : 'disabled' in cfg ? `off — ${cfg.disabled}` : 'problems' in cfg ? `INVALID — ${cfg.problems.join('; ')}` : ''}`,
          ...(c ? ['Peers:', ...c.peers.map(x => { const sp = st.peers.find(y => y.instance === x.instance); return `  ${x.instance} ${x.label}: parentage ${x.parentage === 'parent' ? 'it is this installation\'s parent' : x.parentage === 'child' ? 'it is this installation\'s child' : 'none'}; over HTTP (${x.endpoint}; credential ${readCredential(areaDir(p), x) ? 'installed' : 'MISSING'})${mgmt(x)}; runs for it: ${x.explicit.accept.join(', ') || 'nothing listed'}${x.acceptCreated ? ` + every project made here (acceptCreated: ${x.accept.filter(t => !x.explicit.accept.includes(t)).join(', ') || 'none advertised yet'})` : ''}; may ask it: ${x.explicit.request.join(', ') || 'nothing listed'}${x.requestOffered ? ` + what it offers of the projects it made (requestOffered: ${x.request.filter(t => !x.explicit.request.includes(t)).join(', ') || 'none in the directory yet'})` : ''}; speaks: ${sp ? `${sp.capabilities.join(', ') || 'peer/1 only'} (heard ${sp.seen})` : 'not heard yet (peer/1, or no message since)'}${x.grant.length || x.manage.length || x.parentage !== 'none' ? `; administration: grants ${x.grant.join(', ') || 'nothing'}, manages ${x.manage.join(', ') || 'nothing'}, enrollment ${s.manage.enrollment(c, x).state} (agdev core manage status)` : ''}` })] : []),
          `HTTP: received ${counts(st.http.received) || 'none'}; sent ${counts(st.http.sent) || 'none'}${st.http.lease ? `; settle pass held by ${st.http.lease.holder} until ${st.http.lease.until}` : ''}`,
          ...st.http.peers.map(r => `  → ${r.peer}: ${r.ok ? 'ok' : 'FAILED'} at ${r.at}${r.error ? ` — ${r.error}` : ''}; ${r.sent} delivered`),
          ...(st.http.refused.length ? ['  refused by the receiver (not retried):', ...st.http.refused.map(r => `    ${r.id} → ${r.peer}: ${r.error}`)] : []),
          'Requests sent:', ...(st.outbound.length ? st.outbound.map(r => `  ${r.request} → ${r.peer} ${r.target} for ${r.parent_ws} ${r.parent_workflow}/${r.parent_run} ${r.d}: ${r.state === 'requested' ? 'acceptance unknown' : r.state}${r.remote_run ? ` — ${r.remote_run}` : ''}${r.problem ? ` — ${r.problem}` : ''}`) : ['  none']),
          'Requests received:', ...(st.inbound.length ? st.inbound.map(r => `  ${r.request} ← ${r.peer} ${r.project}/${r.workflow}: ${r.state}${r.run ? ` — ${r.workspace} ${r.run_workflow}/${r.run}, relayed through seq ${r.relayed}` : ''}${r.problem ? ` — ${r.problem}` : ''}`) : ['  none']),
          ...(st.awaiting.length ? ['Awaiting an answer (retried by themselves):', ...st.awaiting.map(r => `  ${r.id} ${r.state === 'sent' ? `delivered ${r.attempts}×, next retry ${r.next_retry ?? '—'}` : r.state}${r.error ? ` — ${r.error}` : ''}`)] : []),
          ...(st.oversize.length ? ['Facts too large for the link (kept, the requester told):', ...st.oversize.map(r => `  ${r.id}`)] : []),
          ...(st.problems.length ? ['Deliveries not applied:', ...st.problems.map(r => `  ${r.message} ${r.state} ${r.type ?? ''} ${r.request ?? ''}: ${r.note}`)] : []),
          ...(Object.keys(st.history.posts).length || Object.keys(st.history.outbox).length ? [`Retired Zulip link (history, never sent or settled): posts ${counts(st.history.posts) || 'none'}; messages ${counts(st.history.outbox) || 'none'}`] : []),
        ].join('\n'), { config: cfg, ...st })
        return 0
      }
    }
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    if (e instanceof UsageError || e instanceof Refused) throw e
    throw new Refused((e as Error).message)
  } finally { s.close(); x.close(); forgetExec() }
  throw new UsageError('agdev core peer status|messages|hello|resend|set|unlink|check|credential|process')
}


// The cluster directory (cluster_teamwork p2, docs/cluster.md): what this
// installation advertises, what the directory lists, and where to ask.
async function cmdCluster(p: Parsed): Promise<number> {
  const [sub, arg] = p.positional
  const { Cluster } = await import('../server/cluster.ts')
  const x = await openExec(p)
  const cl = new Cluster({ area: areaDir(p), registryFile: registryFile(p), exec: x })
  const age = (t: string | null) => t ? `${Math.max(0, Math.round((Date.now() - Date.parse(t)) / 60_000))} min ago` : 'never'
  const offerLine = (o: ReturnType<typeof Cluster.offersOf>[number]) => `  ${o.instance}/${o.offer.project}/${o.offer.workflow}${o.offer.name ? ` "${o.offer.name}"` : ''} — ${o.state}${o.via ? ` (via ${o.via})` : ''}, fetched ${age(o.fetched)}${o.offer.problem ? ` — PROBLEM: ${o.offer.problem}` : ''}\n      ${o.offer.purpose || '(no purpose given)'}${o.offer.input ? `\n      input: ${o.offer.input}` : ''}${o.offer.delivery ? `\n      delivery: ${o.offer.delivery}` : ''}${o.offer.consult ? `\n      consult: ${o.offer.consult}` : ''}${o.offer.source ? `\n      source: ${o.offer.source.repository}@${o.offer.source.commit.slice(0, 12)}` : ''}${o.offer.shared ? `\n      shared: ${o.offer.shared.id} r${o.offer.shared.revision}, catalog ${o.offer.shared.catalog.slice(0, 12)}` : ''}`
  const projectLine = (x: import('../server/cluster.ts').AdProject) => `    ${x.id.padEnd(16)} ${x.state.padEnd(8)} ${x.name ? `"${x.name}" ` : ''}${x.head ? `main ${x.head.slice(0, 10)}` : ''}${x.because.length ? `; because ${x.because.join(', ')}` : ''}${x.workflows.length ? `; takes requests: ${x.workflows.map(w => `${w.id}${w.shared ? ` (shared r${w.shared.revision})` : ''}`).join(', ')}` : ''}${x.problem ? ` — PROBLEM: ${x.problem}` : ''}`
  try {
    switch (sub) {
      case 'advertisement': {
        const ad = await cl.advertisement({ force: p.flags.has('rebuild') })
        out([`${ad.instance}${ad.name ? ` (${ad.name})` : ''} at ${ad.endpoint ?? 'no endpoint (set cluster.json endpoint or peers.json viewBase)'}; built ${ad.built}, revision ${ad.revision.slice(0, 19)}…`, `speaks ${ad.capabilities.peer.join(', ')}; transports ${ad.capabilities.transports.join(', ')}${ad.capabilities.directory ? '; collects a directory' : ''}`, `activity: ${ad.activity ? `${ad.activity.queued} queued, ${ad.activity.running} running` : 'unknown'}`, `offers (${ad.offers.length}):`, ...ad.offers.map(o => offerLine({ instance: ad.instance, state: 'fresh', via: null, endpoint: ad.endpoint, fetched: ad.built, offer: o })), `projects (${ad.projects?.length ?? 0}):`, ...(ad.projects ?? []).map(projectLine)].join('\n'), ad)
        return 0
      }
      case 'directory': {
        if (p.flags.has('refresh')) { const r = await cl.collect({ force: true }); for (const n of r.notes) console.error(n) }
        const d = await cl.consult({ refresh: p.flags.has('refresh') })
        out([`Directory: ${d.source ?? 'none configured (peers.json directory, or cluster.json directory.collect)'}${d.fetched ? `, fetched ${d.fetched}` : ''}${d.stale ? ` — STALE: ${d.stale}` : ''}`,
          ...(d.directory?.entries ?? []).map(e => `  ${e.instance}${e.advertisement?.name ? ` (${e.advertisement.name})` : ''}: ${e.state}${e.via ? ` via ${e.via}` : ''}; advertised ${e.advertised ? `${e.advertised.built} (${e.advertised.revision.slice(0, 19)}…)` : '—'}; fetched by the directory ${age(e.fetched)}${e.error ? `; last refresh failed: ${e.error}` : ''}; ${e.advertisement ? `${e.advertisement.offers.length} offer(s)${e.advertisement.activity ? `, ${e.advertisement.activity.queued} queued / ${e.advertisement.activity.running} running` : ''}; ${e.advertisement.projects ? `${e.advertisement.projects.length} project(s)${e.state !== 'fresh' ? ` (as of ${e.fetched ?? 'never'})` : ''}` : 'projects not advertised (an older release)'}` : 'nothing known'}${e.advertisement?.about ? `\n    about: ${e.advertisement.about.replace(/\n/g, '\n           ')}` : ''}${e.advertisement?.projects?.length ? `\n${e.advertisement.projects.map(projectLine).join('\n')}` : ''}`)].join('\n'), d)
        return 0
      }
      case 'offers': {
        const d = await cl.consult({ refresh: p.flags.has('refresh') })
        const list = Cluster.offersOf(d.directory, arg)
        out([`From ${d.source ?? 'no directory'}${d.fetched ? ` (fetched ${d.fetched})` : ''}${d.stale ? ` — STALE: ${d.stale}` : ''}. A listing is not an acceptance: \`agdev core cluster resolve\` asks the installation.`, ...(list.length ? list.map(offerLine) : ['  no offer matches'])].join('\n'), { ...d, offers: list })
        return 0
      }
      case 'show': {
        const [inst, project, workflow] = (arg ?? '').split('/')
        if (!inst || (project && !workflow)) throw new UsageError('show <instance> | <instance>/<project>/<workflow>')
        const d = await cl.consult({ refresh: p.flags.has('refresh') })
        if (!project) {
          const e = d.directory?.entries.find(x => x.instance === inst || x.advertisement?.name === inst)
          if (!e) throw new Refused(`the directory lists no installation ${inst}${d.stale ? ` (${d.stale})` : ''}`)
          const ad = e.advertisement
          out([`${e.instance}${ad?.name ? ` (${ad.name})` : ''}: ${e.state}${e.via ? ` via ${e.via}` : ''}; fetched ${age(e.fetched)}${e.error ? `; last refresh failed: ${e.error}` : ''}`, `  pages: ${ad?.view ?? 'unknown'}${ad?.view ? ` (conversations: ${new URL('../hangout/', ad.view).href})` : ''}`,
            `  about: ${ad?.about ? ad.about.replace(/\n/g, '\n         ') : ad && !('about' in ad) ? '(not advertised: an older release)' : '(none stated)'}`,
            `  offers (${ad?.offers.length ?? 0}):`, ...(ad?.offers ?? []).map(o => offerLine({ instance: e.instance, state: e.state, via: e.via, endpoint: e.endpoint, fetched: e.fetched, offer: o })),
            `  projects (${ad?.projects?.length ?? 0})${ad && !ad.projects ? ': not advertised (an older release)' : ''}:`, ...(ad?.projects ?? []).map(projectLine)].join('\n'), e)
          return 0
        }
        const o = Cluster.offersOf(d.directory).find(x => x.instance === inst && x.offer.project === project && x.offer.workflow === workflow)
        if (!o) throw new Refused(`the directory lists no ${arg}${d.stale ? ` (${d.stale})` : ''}`)
        out([offerLine(o), ...(d.stale ? [`STALE: ${d.stale}`] : [])].join('\n'), o)
        return 0
      }
      case 'about': {
        const { setAbout, loadClusterSetting } = await import('../server/cluster.ts')
        const file = opt(p, 'file'), set = opt(p, 'set')
        if (file !== undefined || set !== undefined || p.flags.has('clear')) {
          const r = setAbout(areaDir(p), p.flags.has('clear') ? null : file !== undefined ? readFileSync(file, 'utf8') : set!)
          out(`${r.changed ? 'cluster.json about written' : 'unchanged'}: ${r.about ?? '(none)'}`, { ok: true, ...r })
          return 0
        }
        const s = loadClusterSetting(areaDir(p))
        if ('problems' in s) throw new Refused(s.problems.join('; '))
        out(s.setting.about ?? '(no about: agdev core cluster about --set <text>)', { about: s.setting.about })
        return 0
      }
      case 'resolve': {
        if (!arg) throw new UsageError('resolve <project>/<workflow> [--instance <id>] [--refresh] [--wait <seconds>]')
        const wait = opt(p, 'wait') !== undefined ? Number(opt(p, 'wait')) : 0
        if (!Number.isFinite(wait) || wait < 0 || wait > 1800) throw new UsageError('--wait <seconds> (0–1800)')
        const until = Date.now() + wait * 1000
        let r = await cl.resolve(arg, { instance: opt(p, 'instance'), refresh: p.flags.has('refresh') || wait > 0 })
        while (wait > 0 && r.state !== 'ready' && Date.now() + 15_000 < until) {
          console.error(`${new Date().toISOString()} ${arg}: ${r.state}${r.detail ? ` — ${r.detail}` : ''}; trying again in 15 s`)
          await new Promise(res => setTimeout(res, 15_000))
          await cl.collect({ force: true }).catch(() => null)
          r = await cl.resolve(arg, { instance: opt(p, 'instance'), refresh: true })
        }
        const yes = (b: boolean | undefined) => b ? 'yes' : 'NO'
        out([
          `${arg}: ${r.state.toUpperCase()}${r.instance ? ` — ${r.instance}${r.endpoint ? ` at ${r.endpoint}` : ''}` : ''}${r.detail ? ` — ${r.detail}` : ''}`,
          `  directory: ${r.directory.source ?? 'none'}${r.directory.fetched ? `, fetched ${r.directory.fetched}` : ''}${r.directory.stale ? ` — STALE: ${r.directory.stale}` : ''}${r.listed ? `; listed ${r.listed.state}${r.listed.via ? ` via ${r.listed.via}` : ''}` : ''}`,
          ...(r.local ? [`  here: registered ${yes(r.local.registered)}${r.local.endpoint ? ` (endpoint ${r.local.endpoint}${r.local.endpointMatches ? '' : ', not the advertised one'})` : ''}; new work over ${r.local.route ?? '—'}; may request it ${yes(r.local.allowed)}; credential installed ${yes(r.local.credential)}`] : []),
          ...(r.confirmed !== undefined ? [`  the installation itself: ${r.confirmed ? `${r.confirmed.ok ? 'confirmed' : 'NOT confirmed'} — ${r.confirmed.detail}` : 'not asked (no endpoint)'}`] : []),
          ...(r.permitted !== undefined ? [`  its permission for this installation: ${r.permitted ? `${r.permitted.ok ? 'permitted' : 'NOT permitted'} — ${r.permitted.detail}` : 'not asked (no credential installed here)'}`] : []),
          ...(r.connect?.length ? ['  to connect (configuration decisions, not done by discovery):', ...r.connect.map(c => `    ${c}`)] : []),
          ...(r.state === 'ready' ? ['  Acceptance is still that installation\'s decision: its answer comes back on the delegation.'] : []),
        ].join('\n'), r)
        return r.state === 'ready' ? 0 : 1
      }
      case 'use': {
        if (!arg) throw new UsageError('use <directory URL (…/wfe/api/cluster/directory)> | none')
        const { setDirectory } = await import('../server/peersetup.ts')
        const r = setDirectory(areaDir(p), arg === 'none' ? null : arg)
        out([...(r.notes.length ? r.notes : ['nothing to change']), r.changed ? 'peers.json written' : 'peers.json unchanged'].join('\n'), { ok: true, ...r })
        return 0
      }
    }
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    if (e instanceof UsageError || e instanceof Refused) throw e
    throw new Refused((e as Error).message)
  } finally { x.close(); forgetExec() }
  throw new UsageError('agdev core cluster advertisement|directory|offers|show|resolve|about|use')
}


// Managing a child installation (improve_multinodes p3, docs/management.md).
// cluster_teamwork p4 (server/submissions.ts): a machine requester's
// submission, through this installation's running service (it needs no
// write access here: Observer's account calls it).
async function cmdSubmit(p: Parsed): Promise<number> {
  const base = opt(p, 'api') ?? `http://127.0.0.1:${port(p)}`
  const call = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    let r: Response
    try { r = await fetch(`${base.replace(/\/+$/, '')}/api/${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(120_000) }) } catch (e) { throw new Refused(`the WFE service at ${base} cannot be reached: ${(e as Error).message}`, { code: 'submission-unavailable' }) }
    const t = await r.text()
    let d: Record<string, unknown> = {}
    try { d = JSON.parse(t) as Record<string, unknown> } catch { /* not JSON */ }
    if (!r.ok) throw new Refused(`${r.status} ${typeof d.error === 'string' ? d.error : t.slice(0, 300)}`, d.detail ?? { status: r.status })
    return d.submission as Record<string, unknown>
  }
  const show = opt(p, 'show')
  const v = show ? await call('GET', `submissions/${encodeURIComponent(show)}`) : await (async () => {
    const need = (k: string) => { const x = opt(p, k); if (!x) throw new UsageError(`agdev core submit --requester <name> --workflow <project>/<workflow> --key <key> --text-file <file|-> [--about <text>] [--subject <workspace>:<workflow>/<run>] [--workspace <id>] | --show <receipt>  (--${k} is missing)`); return x }
    const file = need('text-file')
    return call('POST', 'submissions', { requester: need('requester'), workflow: need('workflow'), key: need('key'), text: readFileSync(file === '-' ? 0 : resolve(file), 'utf8'), about: opt(p, 'about'), subject: opt(p, 'subject'), workspace: opt(p, 'workspace') })
  })()
  out(`${v.duplicate ? 'Known' : 'Submitted'}: ${String(v.receipt)} → ${String(v.workspace)} ${String(v.workflow)}/${String(v.run)} (${String(v.uid ?? 'uid unknown')}; job ${String(v.job)})`, { ok: true, ...v })
  return 0
}


async function cmdManage(p: Parsed): Promise<number> {
  const [sub, arg, third] = p.positional
  const { PeerStore, needPeerConfig } = await import('../server/peerlink.ts')
  const x = await openExec(p)
  const s = new PeerStore({ area: areaDir(p), registryFile: registryFile(p), exec: x })
  type View = ReturnType<typeof s.manage.opView>
  const opLines = (v: View, indent = '  ') => [
    `${indent}${v.id}  ${v.dir === 'out' ? `→ ${v.peer}` : `← ${v.peer}`}  commit ${v.commit.slice(0, 12)}  (${v.created}${v.route === 'http' ? '' : '; over the retired Zulip link'})`,
    `${indent}  ${v.outcome}`,
    ...(v.lifecycle ? [`${indent}  lifecycle update ${v.lifecycle}; acknowledged: ${v.acknowledged}${v.code ? ` (${v.code})` : ''}`] : []),
    ...(v.history.length ? [`${indent}  phases: ${v.history.map(h => `${h.state} ${h.at}`).join(' → ')}`] : []),
    ...(v.dir === 'out' && v.phase ? [`${indent}  selected ${v.selected?.slice(0, 12) ?? '—'}; serving ${v.serving?.slice(0, 12) ?? '—'}; healthy ${v.healthy === null ? 'unknown' : String(v.healthy)}; verified ${v.verified ? 'yes' : 'no'}${v.partial ? `; partially active (not started: ${Object.keys(v.notStarted ?? {}).join(', ')})` : ''}`] : []),
  ]
  try {
    const cfg = needPeerConfig(areaDir(p))
    switch (sub) {
      case undefined: case 'status': {
        const st = s.manage.status(cfg)
        const lines = [`This installation ${st.self}; ancestry ${st.ancestry.join(' → ') || 'none (no parent)'}`]
        for (const q of st.peers.filter(y => !arg || y.instance === arg || y.label === arg)) {
          lines.push(`${q.label} (${q.instance}): ${q.parentage === 'child' ? 'child' : q.parentage === 'parent' ? 'parent' : 'no parentage'}; this side grants ${q.grant.join(', ') || 'nothing'}, manages ${q.manage.join(', ') || 'nothing'}`)
          lines.push(`  enrollment: ${q.enrollment.state} — ${q.enrollment.detail}${q.heard ? ` (told ${q.heardAt}: sees this installation as its ${q.heard.you}; grants ${q.heard.grants.join(', ') || 'nothing'}, manages ${q.heard.manages.join(', ') || 'nothing'})` : ''}`)
          if (q.grant.length || q.manage.length) lines.push(`  management credential: ${q.manageCredential ? 'installed' : 'MISSING (agdev core peer credential install … from its manage credential)'}`)
          lines.push(`  identity: ${q.identity ? `${q.identity.name ?? '(no name)'} on ${q.identity.host ?? '(unknown host)'}; dashboard ${q.identity.dashboard ?? 'none'} (told ${q.identity.received})` : 'not told (a release without display identity, or no hello since)'}`)
          if (q.observation) {
            const o = q.observation, smp = o.body?.sample
            lines.push(`  observation: ${o.state.toUpperCase()} — ${o.detail}`)
            if (o.state !== 'fresh') lines.push('    not current: queries continue by themselves; if it persists, check the child\'s transport (`agdev core peer status` there) or recover on its host (docs/management.md, Recovery outside the product)')
            if (smp) lines.push(`    release ${smp.release.active?.slice(0, 12) ?? 'none'}; serving ${smp.serving ? `${smp.serving.release?.slice(0, 12) ?? '—'} (${smp.serving.instance ?? '?'})` : 'not answering'}; services ${Object.entries(smp.services).map(([k, v]) => `${k} ${v}`).join(', ')}${smp.draining ? '; DRAINING' : ''}; update ${smp.update ? `${smp.update.id} ${smp.update.state} since ${smp.update.since}` : 'none running'}${o.state !== 'fresh' ? '  (as last reported, not current)' : ''}`)
          }
          if (q.operations.length) { lines.push('  operations:'); for (const v of q.operations) lines.push(...opLines(v, '    ')) }
        }
        out(lines.join('\n'), st)
        return 0
      }
      case 'observe': {
        if (!arg) throw new UsageError('observe <peer>')
        const notes = s.manage.observeNow(cfg, arg)
        out(notes.join('\n') || 'Asked already; the answer is shown by `agdev core manage status`.', { ok: true, notes })
        return 0
      }
      case 'update': {
        if (!arg || !third) throw new UsageError('update <peer> <commit> --reason TEXT [--by WHO]')
        const reason = opt(p, 'reason'); if (!reason) throw new UsageError('--reason <text> is required')
        let commit = third
        if (!/^[0-9a-f]{40}$/.test(commit)) {
          const r = spawnSync('git', ['rev-parse', '--verify', `${commit}^{commit}`], { encoding: 'utf8' })
          if (r.status !== 0) throw new Refused(`${commit} is not a commit in this working copy; give the full hash`)
          commit = r.stdout.trim()
        }
        const by = opt(p, 'by') ?? process.env.WFE_AGENT ?? process.env.USER ?? 'unknown'
        const r = s.manage.requestUpdate(cfg, arg, { commit, reason, by, run: process.env.WFE_RUN || null, attempt: process.env.WFE_ATTEMPT || null })
        out([r.duplicate ? `${r.op}: already asked (the same commit); nothing new recorded` : `${r.op}: recorded and queued for ${arg} (commit ${commit})`, ...opLines(s.manage.opView(r.row)), 'Follow it with `agdev core manage show <op>` or `agdev core manage status`.'].join('\n'), { ok: true, ...r, view: s.manage.opView(r.row) })
        return 0
      }
      case 'show': {
        if (!arg) throw new UsageError('show <operation id>')
        const views = s.manage.show(arg)
        out(views.flatMap(v => opLines(v, '')).join('\n'), { ok: true, views })
        return 0
      }
    }
  } catch (e) {
    if (e instanceof RequestError) throw new Refused(e.message, e.detail)
    if (e instanceof UsageError || e instanceof Refused) throw e
    throw new Refused((e as Error).message)
  } finally { s.close(); x.close(); forgetExec() }
  throw new UsageError('agdev core manage status [<peer>] | observe <peer> | update <peer> <commit> --reason TEXT [--by WHO] | show <op>')
}

// The commands of this module, with their help (cli/core.ts builds the index and the dispatch from these).
export const COMMANDS: CommandDef[] = [
  { name: "peer", run: cmdPeer, help: `agdev core peer <subcommand> …   (the agdev link to other installations, over HTTP; docs/peers.md)

status                            configuration, peers and what each speaks, the
                                  last HTTP result per peer, requests sent and
                                  received, messages awaiting an answer, problems
messages [--request <id>]         deliveries received and messages queued or sent
hello                             tell every peer again what this installation applies
set <instance> [--label L] [--parentage parent|child|none] [--accept …] [--request …]
    [--grant observe,update] [--manage observe,update] [--replace-parent <i>]
    [--endpoint <WFE API URL>] [--credential <file>|default] [--manage-credential <file>|default]
    [--accept-created yes|no] [--request-offered yes|no]
                                  change one peer in peers.json (atomic, others kept;
                                  created for this installation when absent;
                                  docs/management.md; HTTP fields: docs/peers.md).
                                  --accept-created: that peer may ask every workflow
                                  that takes requests of a project made here (plan state
                                  created); --request-offered: this installation may ask
                                  what that peer offers of the projects it made. Neither
                                  covers a summoned or adopted project
credential issue <holder> --out <file> [--scope work|manage] | install <issuer> --from <file|-> |
           revoke <holder|id> | list
                                  bearer credentials of HTTP delivery (tokens are written
                                  to files, never printed); a manage credential carries
                                  only the management its relationship allows
unlink <instance> [--remove [--force]]
                                  end the administrative relationship (work kept)
check [<instance>]                each peer's HTTP readiness and enrollment (pending /
                                  partial / mutual / contradictory / cycle)
process                           settle received deliveries now; queue requests,
                                  operations, facts, retries and state queries (the
                                  service's HTTP loop does this by itself)
resend <request id>               a diagnostic: send every message this side sent for
                                  the request again (recovery does not need it: retries,
                                  state queries and replays are automatic)
State is <area>/.local/peerlink/peerlink.sqlite; configuration <area>/peers.json.` },
  { name: "teamwork", run: cmdTeamwork, help: `agdev core teamwork <subcommand> …   (the teamwork archive; docs/teamwork-archive.md)

status [<request>]                each request sent or received over the agdev link: its
                                  archive state (current, behind, failed, never,
                                  unverified, disabled), published commit, records and
                                  live horizon
archive [<request>|--all]         publish what the archive lacks (the coordinator's
                                  reconcile does this every minute); --interrupt-after-push
                                  is a diagnostic: push, then stop before the bookkeeping
collect <request>                 the records an export would publish, as JSON
package <request> --archive <repository>=<instance> … --out <new folder> [--push]
                                  a self-contained package of the shared outputs the
                                  archived records name: bytes verified on this host's
                                  share, the archived records, SHA256SUMS; --push copies it
                                  to attachments.json "backup" (…/agdev-teamwork/<request>/)
                                  and verifies every hash there; never replaces a copy
restore <request> --into <new folder>
                                  the package back from the backup, every hash verified` },
  { name: "cluster", run: cmdCluster, help: `agdev core cluster <subcommand> …   (the cluster directory; docs/cluster.md)

advertisement [--rebuild]         what this installation advertises (cluster.json offers,
                                  enriched from published definitions; the projects of its
                                  plan and registry; cached, rebuilt when the plan changes)
directory [--refresh]             the directory: collected here (cluster.json
                                  directory.collect) or the cached copy of peers.json
                                  directory, with freshness (fresh / stale / unavailable)
                                  and each installation's projects (kept when stale)
offers [<words>] [--refresh]      offers listed, filtered by words
show <instance>                   one installation: its pages, offers and projects
show <instance>/<project>/<workflow>
resolve <project>/<workflow> [--instance <id>] [--refresh] [--wait <seconds>]
                                  where to ask: the directory's entry, then the
                                  installation itself (confirmed), whether this side may
                                  request it and has its credential, and whether that
                                  installation runs it for this one (permitted). Exit 0
                                  only when ready. Discovery grants nothing. --wait: until
                                  ready or the time is up, collect (or refresh) the
                                  directory now and resolve again every 15 s — for a
                                  project just made on another installation, which
                                  advertises it within a minute
about [--set <text> | --file <f> | --clear]
                                  what this installation is for, in the owner's words
                                  (cluster.json about, at most 800 characters; advertised,
                                  shown in the Cluster view, where it is also edited)
use <directory URL> | none        the directory this installation consults (peers.json)` },
  { name: "manage", run: cmdManage, help: `agdev core manage <subcommand> …   (a child installation over the agdev link; docs/management.md)

status [<peer>]                   enrollment, the latest observation with its freshness,
                                  and the update operations with their phases
observe <peer>                    ask for an observation now
update <peer> <commit> --reason TEXT [--by WHO]
                                  ask the child to adopt this exact commit through its
                                  own lifecycle (one update at a time)
show <operation id>               receipt, lifecycle id, phases, selected and serving
                                  release, verified completion` },
  { name: "submit", run: cmdSubmit, help: `agdev core submit --requester <name> --workflow <project>/<workflow> --key <key> --text-file <file|-> [--about <text>] [--subject <workspace>:<workflow>/<run>] [--workspace <id>]
agdev core submit --show <receipt>

A machine requester's submission (Observer's recovery request), through this
installation's running WFE service (--api <base>, default http://127.0.0.1:<WFE_PORT>).
The receipt submission:<requester>:<key> is the identity: submitting it again is
the same run. Who may submit what: <area>/submitters.json (nothing without it;
docs/submissions.md). --show prints the run a receipt is bound to (cluster_teamwork p4).
--subject names the run the submission is about (Observer: the run it asks to
recover); while that submission's run is open, the subject's status reads
"Recovering · <run> is on it" (fixes/run-status-gaps).` },
]
