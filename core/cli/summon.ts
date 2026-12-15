// `agdev core summon` (summoner p2, docs/summon.md): a summonplan's projects arrive in
// this installation. The same module the service's api/summon routes use.
import type { SummonContext, SummonStep } from '../server/summon.ts'

export const SUMMON_HELP = `agdev core summon apply [<plan>] [--dry-run] [--yes]
agdev core summon status [<plan>]
agdev core summon follow [--now [<repository>]] | <repository> [--from <git url>] [--branch <b>] [--merge | --ff-only] [--off] | <repository> --give
agdev core summon acquire <source> <commit> [--name <local name>] [--project <id> --register] [--dry-run]
agdev core summon acquire <source> <commit> --shared --project <id> [--dry-run]
agdev core summon style <github user> | --from <git url> [--whole] --author <who> [--dry-run]
agdev core summon example <github user> | --from <git url> [--whole] <template> --at <commit> [--as <id>] [--revise <r>]
                   [--wording <file.json>] [--braindump <path>] [--skip] --author <who>
agdev core summon workflow-example <github user> | --from <git url> [--whole] <id> --at <commit> [--kind fragment] [--as <id>]
                   [--revise <r>] [--text <file.yaml>] [--skip] --author <who>
agdev core summon create <id> --name <name> --intent <text> [--goal <text>]… [--because <ground>]… --author <who> [--note <text>] [--role <role>[=<workflow>]]…
                   [--subrepo <study|wedo|path>[=<description>]]…
agdev core summon create <id> --entry-only [--because <ground>]… --author <who> [--note <text>]

apply      make this installation match a summonplan of its catalog
           (default: the plan catalog.json names). Shows per entry what will
           change (acquire, move, register, obtain, role, deploy, nothing),
           then with --yes (or an answer at the prompt) performs it: summoned
           entries are acquired from their source into this Gitea at their
           commit with their history and submodules (fast-forward only),
           registered, and given a workspace; roles are recorded in
           <area>/roles.json and the keys they own in workers.json,
           conversations.json and submitters.json are derived from it;
           role deployments run. adopted entries are never fetched. An
           interrupted apply continues where it stopped.
status     per entry: the plan's commit against the present one, the
           upstream recorded, the roles in effect, and whether it is applied;
           then the followed copies
follow     (update_from_parent p1) a registered repository becomes a followed
           copy of its home (its upstream, or --from <git url>; branch main or
           --branch): its main moves to the home's head by itself (the
           service checks every 5 minutes, before a run copy of a project
           that records it, and after an integration), and an integration
           into its main goes to the home first. A local main that is not an
           ancestor of the home's head is reported and alerted, never
           repaired. --off stops following. Without a repository: the
           followed copies with their home, local head, home head, last
           check and since when the home does not answer; --now checks first
           (all, or the one named).
           --merge (update_from_parent p2): for a copy with its own history
           (a system project's runs): the home's head is merged into the
           local main when the merge is clean (conflicts: nothing changed,
           the paths listed and alerted); integrations stay local. --ff-only
           turns merging off again. After a move or a merge the project's
           workspace is brought forward when it is clean and only behind.
           --give: this installation's main goes to the home once (combined
           with the home's head; refused with the paths on a conflict)
acquire    one repository (and its submodules) into this Gitea, without a
           plan: <owner>/<name from the URL, or --name>; --register also
           registers it as project --project
style      import a user's development style: read github.com/<user>/mycatalog
           (projects.yaml on main, pinned to its commit) and request
           summoner/propose with the wish to reproduce that style. The
           summoner proposes; nothing arrives before a person agrees in its
           run. --dry-run shows the catalog and the request without making it.
           The same reading lists the catalog's published node examples
           (node-examples/<id>.json) against your own templates (bd-to-wfnode
           p3); a catalog with examples only is read too and requests nothing.
           --from <git url> reads another catalog's main the same way.
           --whole (with --from; double_layer_network p5) reads a catalog you
           may read in full, your own on another installation, as it is kept:
           workflows/, workflows/fragments/ and node-catalog.json instead of
           the published examples, each with what it requires; adopted the
           same way (give --whole to example and workflow-example too), each
           recording the repository and commit. Requests nothing.
example    adopt one published node example into your catalog (one commit by
           you, recording the repository, commit, its template and revision),
           at the commit the preview read: as shown, under another id (--as),
           with changed wording (--wording: JSON with name, description,
           expectation or expectations), or onto your template of the same id
           (--revise <its revision>). --skip records that you skipped it (no
           commit). The template is yours from then on: an upstream change is a
           new difference in the next preview, never applied.
workflow-example
           adopt one published shared workflow or fragment (workflow-examples/,
           general_workflow p5) into your store: one commit by you, your
           revision 1 (or the next) with origin {repository, commit, id,
           revision} and none of the publisher's grounds. What it requires is
           adopted with it first (templates as node examples, then fragments);
           a template you adopted under another id is followed. --as another
           id, --revise <r> onto your own of the same id (after reading who is
           affected in the preview), --text an adapted file, --skip (no commit).
create     a project that exists nowhere yet, made here (cluster_building p1):
           agdev core create into the project root on this Gitea (registered, with a
           workspace and freework), then an entry in this installation's plan
           with state: created (source: its root repository here, commit: its
           first commit) and because: the grounds given, each a braindump of
           this catalog (braindumps/episodes/<path>/braindump.md) or of the
           cluster's catalog (cluster:braindumps/episodes/<path>/braindump.md).
           No ground is allowed: the entry is because: [], "no ground", and a
           braindump can be linked later; --note says whose wish it was and
           where it was said. --entry-only records the entry of a project
           already created here (after a refused plan put). --subrepo makes a
           sub-repository with the project: its own Gitea repository with a
           README, a submodule at ../<name>.git, registered. "study" means
           study/study-<id> (category study), "wedo" wedo/wedo-<id> (wedo);
           any other path is category other, named by its last segment.`

export interface SummonCli {
  positional: string[]
  opt: (k: string) => string | undefined
  flag: (k: string) => boolean
  out: (human: string, data: unknown) => void
  usage: (m: string) => Error
  refused: (m: string) => Error
  ctx: () => Promise<SummonContext>
  confirm: (question: string) => Promise<boolean>
  request: (o: { workspace: string; workflow: string; text: string; author: string; receipt: string }) => Promise<{ message: string; data: unknown }>
  opts: (k: string) => string[]
  createProject: (o: { id: string; name: string; intent: string; goals: string[]; subrepos: string[] }) => Promise<{ ok: boolean; message: string; lines: string[]; data: unknown }>
}

const mark: Record<SummonStep['status'], string> = { done: 'done  ', kept: 'kept  ', would: 'would ', refused: 'REFUSE', failed: 'FAILED' }
export const stepLines = (steps: SummonStep[], indent = '  ') => steps.map(s => `${indent}${mark[s.status]} ${s.name}: ${s.detail}`)

const short = (x?: string | null) => (x ? x.slice(0, 10) : '—')
type Followed = Awaited<ReturnType<typeof import('../server/summon.ts').followList>>
function followLines(list: Followed): string[] {
  if (!list.length) return ['No followed copies here (agdev core summon follow <repository> turns one on).']
  return ['Followed copies (each follows its home; a fast-forward copy\'s integrations go to the home first, a merging copy keeps its own main)', ...list.flatMap(f => [
    `  ${f.repository.padEnd(30)} follows ${f.home} (${f.branch})`,
    `    ${f.mode === 'merge' ? 'merging  ' : ''}local ${short(f.local)}  home ${short(f.homeHead)}${f.local && f.local === f.homeHead ? ' (same)' : ''}  checked ${f.checked ?? 'never'}${f.moved ? `  last moved ${f.moved}` : ''}`,
    ...(f.unreachableSince ? [`    unreachable since ${f.unreachableSince}`] : []),
    ...(f.problem ? [`    problem: ${f.problem}`] : []),
    ...(f.conflicts.length > 8 ? [`    conflicting paths: ${f.conflicts.join(', ')}`] : []),
    ...(f.workspace ? [`    ${f.workspace}`] : []),
    ...(f.brought ? f.brought.notes.map(n => `    brought ${f.brought!.at}: ${n}`) : []),
  ])]
}
type Report = Awaited<ReturnType<typeof import('../server/summon.ts').apply>>
function applyText(r: Report): string {
  const lines = [r.message, ...(r.continued ? [`(continues the apply started ${r.continued})`] : []), '']
  for (const e of r.entries) {
    lines.push(`${e.project} [${e.state}] ${e.actions.length ? e.actions.join(', ') : 'nothing'}${e.status === 'refused' || e.status === 'failed' ? ` — ${e.status.toUpperCase()}` : ''}`)
    lines.push(...stepLines(e.steps.filter(s => s.status !== 'kept' || e.status !== 'nothing'), '    '))
  }
  lines.push('', `roles${r.roles.changed ? (r.dryRun ? ' (would change)' : ' (written)') : ' (unchanged)'}:`, ...Object.entries(r.roles.roles).map(([k, h]) => `  ${k}: ${h!.project}${h!.workflow ? `/${h!.workflow}` : ''} (workspace ${h!.workspace})`), ...r.roles.problems.map(p => `  problem: ${p}`))
  for (const f of r.files) lines.push(`${f.file}: ${f.changed ? `${r.dryRun ? 'would change' : 'changed'} ${f.keys.join(', ')}` : f.keys.length ? f.keys.join(', ') : 'unchanged'}`)
  if (r.deployments.length) lines.push('deployments:', ...stepLines(r.deployments))
  if (r.observer && !r.dryRun) lines.push(`observer: ${r.observer}`)
  return lines.join('\n')
}

export async function summonCommand(c: SummonCli): Promise<number> {
  const s = await import('../server/summon.ts')
  const { RequestError } = await import('../server/workspace.ts')
  const [sub, a1, a2] = c.positional
  const ctx = await c.ctx()
  try {
    if (sub === 'acquire') {
      if (!a1 || !a2) throw c.usage('agdev core summon acquire <source> <commit> [--name <n>] [--project <id> --register]')
      const r = await s.acquireOne(ctx, { url: a1, commit: a2, name: c.opt('name'), project: c.opt('project'), register: c.flag('register'), dry: c.flag('dry-run'), shared: c.flag('shared') })
      c.out([r.message, ...stepLines(r.steps)].join('\n'), r)
      return r.ok ? 0 : 1
    }
    if (sub === 'apply') {
      const plan = a1
      const preview = await s.apply(ctx, { plan, dryRun: true })
      c.out(applyText(preview), preview)
      if (c.flag('dry-run')) return preview.ok ? 0 : 1
      const nothing = preview.entries.every(e => !e.actions.length) && !preview.roles.changed && !preview.files.some(f => f.changed) && !preview.deployments.length
      if (nothing) { console.error('Nothing to change.'); return 0 }
      if (!c.flag('yes') && !await c.confirm('Apply these changes?')) { console.error('Not applied (give --yes to apply without asking).'); return 1 }
      const r = await s.apply(ctx, { plan })
      c.out(applyText(r), r)
      return r.ok ? 0 : 1
    }
    if (sub === 'style') {
      const from = c.opt('from')
      if (!a1 && !from) throw c.usage('agdev core summon style <github user> | --from <git url> [--whole] --author <who> [--dry-run]')
      const whole = c.flag('whole')
      if (whole && !from) throw c.usage('--whole reads a catalog as it is kept: give its Git URL with --from')
      const author = c.opt('author')
      if (!author && !c.flag('dry-run')) throw c.usage('--author <person> is required: who asks to import the style')
      const r = await s.styleRequest(ctx, { user: a1, source: from, whole })
      const W = whole ? ' --whole' : ''
      const head = [`${r.catalog} @ ${short(r.commit)}: ${r.projects.length} project(s)`, ...r.projects.map(p => `  ${p.project.padEnd(14)} ${p.description}${p.roles.length ? `  (roles: ${p.roles.join(', ')})` : ''}`),
        ...(r.examples.length ? ['', `${r.examples.length} node example(s), against your templates (${r.nodes.provider}):`, ...r.examples.flatMap(exampleLines), ...(r.nodes.problem ? [`  ${r.nodes.problem}`] : []),
          `  Adopt one: agdev core summon example ${from ? `--from ${r.source}` : r.user}${W} <template> --at ${r.commit} [--as <id>] [--revise <r>] [--wording <file>] [--skip] --author <who>`] : []),
        ...(r.workflows.examples.length ? ['', `${r.workflows.examples.length} workflow example(s), against your shared workflows:`, ...r.workflows.examples.flatMap(workflowExampleLines), ...(r.workflows.problem ? [`  ${r.workflows.problem}`] : []),
          `  Adopt one: agdev core summon workflow-example ${from ? `--from ${r.source}` : r.user}${W} <id> --at ${r.commit} [--kind fragment] [--as <id>] [--revise <r>] [--skip] --author <who>`] : [])]
      if (!r.projects.length) { c.out([...head, '', whole ? 'Read as it is kept (--whole): its shared workflows, fragments and templates only; nothing is requested of the summoner.' : 'No projects: nothing is requested of the summoner.'].join('\n'), r); return 0 }
      if (c.flag('dry-run')) { c.out([...head, '', r.summonerProblem ? `Could not request the projects: ${r.summonerProblem}` : `Would request ${r.workspace}/${r.workflow} with:`, '', r.text].join('\n'), r); return 0 }
      if (r.summonerProblem) throw c.refused(r.summonerProblem)
      const q = await c.request({ workspace: r.workspace!, workflow: r.workflow, text: r.text, author: author!, receipt: `style-${r.user}-${r.commit.slice(0, 12)}-${Date.now()}` })
      c.out([...head, '', q.message, 'The summoner writes a proposal and asks in its run before anything is applied.'].join('\n'), { ...r, request: q.data })
      return 0
    }
    if (sub === 'example') {
      const from = c.opt('from')
      const [user, template] = from ? [undefined, a1] : [a1, a2]
      if (!template || (!from && !user)) throw c.usage('agdev core summon example <github user> | --from <git url> [--whole] <template> --at <commit> [--as <id>] [--revise <r>] [--wording <file.json>] [--braindump <path>] [--skip] --author <who>')
      const author = c.opt('author'), commit = c.opt('at')
      if (!author?.trim()) throw c.usage('--author <who> is required: whose decision it is')
      if (!commit) throw c.usage('--at <commit> is required: the commit the preview read (agdev core summon style … --dry-run)')
      const { styleCatalogOf } = await import('../shared/catalog.ts')
      const source = from ?? `${styleCatalogOf(user!.replace(/^@/, ''))}.git`
      const wf = c.opt('wording')
      const wording = wf ? JSON.parse(await (await import('node:fs/promises')).readFile(wf, 'utf8')) as Record<string, string> : undefined
      const revise = c.opt('revise')
      const { decideExample } = await import('../server/nodeExamples.ts')
      const r = await decideExample(ctx, { source, commit, template, op: c.flag('skip') ? 'skip' : 'adopt', ...(c.opt('as') ? { as: c.opt('as')! } : {}), ...(revise ? { revise: Number(revise) } : {}), ...(wording ? { wording } : {}), ...(c.opt('braindump') ? { braindump: c.opt('braindump')! } : {}), ...(c.flag('whole') ? { whole: true } : {}), by: author })
      c.out(r.message, r)
      return 0
    }
    if (sub === 'workflow-example') {
      const from = c.opt('from')
      const [user, id] = from ? [undefined, a1] : [a1, a2]
      if (!id || (!from && !user)) throw c.usage('agdev core summon workflow-example <github user> | --from <git url> [--whole] <id> --at <commit> [--kind fragment] [--as <id>] [--revise <r>] [--text <file>] [--skip] --author <who>')
      const author = c.opt('author'), commit = c.opt('at')
      if (!author?.trim()) throw c.usage('--author <who> is required: whose decision it is')
      if (!commit) throw c.usage('--at <commit> is required: the commit the preview read (agdev core summon style … --dry-run)')
      const { styleCatalogOf } = await import('../shared/catalog.ts')
      const source = from ?? `${styleCatalogOf(user!.replace(/^@/, ''))}.git`
      const tf = c.opt('text'), revise = c.opt('revise')
      const text = tf ? await (await import('node:fs/promises')).readFile(tf, 'utf8') : undefined
      const { decideWorkflowExample } = await import('../server/workflowExamples.ts')
      const r = await decideWorkflowExample(ctx, { source, commit, kind: c.opt('kind') === 'fragment' ? 'fragment' : 'workflow', id, op: c.flag('skip') ? 'skip' : 'adopt', ...(c.opt('as') ? { as: c.opt('as')! } : {}), ...(revise ? { revise: Number(revise) } : {}), ...(text ? { text } : {}), ...(c.flag('whole') ? { whole: true } : {}), by: author })
      c.out(r.message, r)
      return 0
    }
    if (sub === 'create') {
      if (!a1) throw c.usage('agdev core summon create <id> --name <name> --intent <text> [--because <ground>]… [--subrepo <study|wedo|path>[=<description>]]… --author <who>')
      const author = c.opt('author')
      if (!author?.trim()) throw c.usage('--author <who> is required: the person (or agent) whose wish the project serves')
      const because = c.opts('because')
      // A project may be made before any braindump says why (agdev: a whim, a braindump written later):
      // without --because the entry is `because: []`, "no ground"; --note says whose wish and where.
      const lines: string[] = []
      let created: unknown = null
      if (!c.flag('entry-only')) {
        const name = c.opt('name'), intent = c.opt('intent')
        if (!name || !intent?.trim()) throw c.usage('--name and --intent are required')
        // The grounds are checked before anything is made.
        const { refsOf } = await import('../server/catalog.ts')
        const { validateSummonplan } = await import('../shared/catalog.ts')
        const issues = validateSummonplan({ schema: 'ag.summonplan.v1', name: 'check', intent: 'x', grounds: '', cluster: 'x', entries: [{ project: a1, source: 'http://x/x.git', commit: '0'.repeat(40), because, roles: {}, state: 'created' }] }, await refsOf(ctx, { strict: true, maxAgeMs: 0 })).filter(i => i.severity === 'error' && i.field === 'because')
        if (issues.length) throw c.refused(`nothing was created: ${issues.map(i => i.message).join('; ')}`)
        const r = await c.createProject({ id: a1, name, intent, goals: c.opts('goal'), subrepos: c.opts('subrepo') })
        lines.push(r.message, ...r.lines)
        created = r.data
        if (!r.ok) { c.out(lines.join('\n'), { created }); return 1 }
      }
      try {
        // doer p1: the core roles the project fills, written into its entry (a project role: --role <name>).
        const roles = Object.fromEntries(c.opts('role').map(r => { const [k, w] = r.split('='); return [k, w ? w : true] })) as Record<string, string | true>
        const e = await s.addCreatedEntry(ctx, { project: a1, because, author: author.trim(), note: c.opt('note'), roles })
        lines.push(e.message, `  entry ${a1}: state created, source ${e.entry.source} @ ${short(e.entry.commit)}, because ${because.join(', ') || '[] (no ground yet; link a braindump later on the Catalog page)'}`)
        c.out(lines.join('\n'), { created, entry: e })
        return 0
      } catch (err) {
        if (err instanceof RequestError && !c.flag('entry-only')) throw c.refused(`${[...lines, ''].join('\n')}the project was created, but its plan entry was not written: ${err.message}\nAfter fixing that: agdev core summon create ${a1} --entry-only [--because …] --author …`)
        throw err
      }
    }
    if (sub === 'follow') {
      if (a1 && c.flag('give')) {
        const r = await s.giveOne(ctx, a1)
        c.out(`${r.repository} → ${r.home} (${r.branch}): ${r.status} — ${r.detail}${r.conflicts?.length ? `\n  conflicting paths: ${r.conflicts.join(', ')}` : ''}`, r)
        return r.ok ? 0 : 1
      }
      if (a1 && !c.flag('now')) {
        const r = await s.setFollowing(ctx, { repository: a1, on: !c.flag('off'), from: c.opt('from'), branch: c.opt('branch'), merge: c.flag('merge') ? true : c.flag('ff-only') ? false : undefined })
        c.out(r.message, r)
        return r.ok ? 0 : 1
      }
      if (c.flag('now') && a1) {
        const reg = await (await import('../server/registry.ts')).loadRegistry(ctx.registryFile)
        const e = s.findRepository(reg, a1)
        if (!e) throw c.refused(`${a1} is not a registered repository here`)
        await s.followOne(ctx, e.key)
      }
      const list = await s.followList(ctx, { now: c.flag('now') && !a1 })
      c.out(followLines(list).join('\n'), list)
      return list.some(f => f.problem) ? 1 : 0
    }
    if (sub === 'status' || sub === undefined) {
      const r = await s.status(ctx, { plan: a1 })
      const lines = [
        r.plan ? `summonplan ${r.plan} (catalog ${short(r.catalog)}); roles.json: ${r.rolesFile ? `plan ${r.rolesFile.plan}, applied ${r.rolesFile.applied}` : 'none (no plan applied here)'}` : r.note,
        '', 'Roles',
        ...Object.entries(r.roles).map(([k, h]) => `  ${k.padEnd(22)} ${h ? `${h.project} (workspace ${h.workspace}${h.workflow ? `, workflow ${h.workflow}` : ''})` : 'not filled'}`),
        '', 'Deployments',
        ...(r.deployments ?? []).filter(d => d.holder || d.serving || d.last).map(d => `  ${d.role.padEnd(22)} ${d.dir}/${d.pointer} → ${d.serving ?? 'nothing served'}${d.holder ? '' : ' (role not filled)'}${d.last ? `; last deployment ${d.last.status} ${d.last.at} by ${d.last.project}${d.last.status === 'failed' ? `: ${d.last.detail}` : ''}` : ''}`),
        '', `Entries${r.entries.length ? '' : ': none'}`,
        ...r.entries.map(e => `  ${e.applied.padEnd(8)} ${e.project.padEnd(14)} ${e.state.padEnd(8)} plan ${short(e.commit)} present ${short(e.present)}  ${e.detail}${e.upstream ? `  upstream ${e.upstream.url} @ ${short(e.upstream.commit)}` : ''}${e.roles.inEffect.length ? `  roles: ${e.roles.inEffect.join(', ')}` : ''}`),
      ]
      if (r.journal && !(r.journal as { finished?: string }).finished) lines.push('', `An apply started ${(r.journal as { started?: string }).started} is unfinished: agdev core summon apply continues it.`)
      const followed = await s.followList(ctx).catch(() => [])
      if (followed.length) lines.push('', ...followLines(followed))
      c.out(lines.join('\n'), { ...r, followed })
      return 0
    }
    throw c.usage(SUMMON_HELP)
  } catch (e) {
    if (e instanceof RequestError) throw c.refused(e.message)
    throw e
  }
}

// One published example in a style preview (bd-to-wfnode p3).
type ExView = Awaited<ReturnType<typeof import('../server/summon.ts').styleRequest>>['examples'][number]
function exampleLines(x: ExView): string[] {
  if ('problem' in x && x.problem) return [`  ${x.path}: not an example (${x.problem})`]
  const v = x as import('../server/nodeExamples.ts').ExampleView
  const out = [`  ${v.template} r${v.revision} "${v.content?.name}" (${v.content?.type}) → ${v.state}${v.proposedId ? ` as ${v.proposedId}` : ''}: ${v.words}`]
  for (const d of v.diff ?? []) out.push(...[`    ${d.field}:`, ...d.lines.filter(l => l.op !== ' ').slice(0, 8).map(l => `      ${l.op} ${l.line}`)])
  for (const n of v.needs ?? []) out.push(`    needs a choice: ${n}`)
  return out
}

// One published shared workflow or fragment in a style preview (general_workflow p5).
type WxView = import('../server/workflowExamples.ts').WorkflowExampleView
function workflowExampleLines(v: WxView): string[] {
  if (v.problem) return [`  ${v.path}: not an example (${v.problem})`]
  const req = [...(v.requires?.fragments ?? []).map(r => `fragment ${r.id}`), ...(v.requires?.templates ?? []).map(r => r.id)]
  const out = [`  ${v.kind} ${v.id} r${v.revision} "${v.name}" → ${v.state}${v.proposedId ? ` as ${v.proposedId}` : ''}: ${v.words}`]
  if (req.length) out.push(`    requires ${req.join(', ')}${v.withIt?.length ? ` — here: ${v.withIt.map(w => `${w.kind} ${w.id}${w.as !== w.id ? ` → ${w.as}` : ''} (${w.how === 'adopt' ? 'adopted with it' : w.how === 'follow' ? 'adopted earlier' : 'the same here'})`).join(', ')}` : ''}`)
  if (v.state !== 'adopted' && v.diff) out.push(...v.diff.filter(l => l.op !== ' ').slice(0, 12).map(l => `      ${l.op} ${l.line}`))
  return out
}
