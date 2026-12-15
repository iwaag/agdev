// The context resolver (workflow_editor p13, docs/context.md): one function
// for every consumer — a run's claim, the "next attempt" preview, the
// matrix in the browser, `agdev core context show` and an authoring session — so
// they all see the same sources.
//
// Where each scope's sources come from:
//
//   system    default   the common execution contract (the execution host's, by hash at claim)
//                       or, for authoring, the authoring area's entry documents (a reference)
//             local     the blocks of <area>/.local/contexts/system/
//   project   default   project.yaml intent and goals; why the project is here (the catalog's plan entry
//                       and the braindumps behind it, summoner p5); the braindumps the owner bound to
//                       the project in that entry, each with the owner's note
//                       (bind_braindump_to_projects p1); project.yaml guides; operating
//                       guidance guidance.json gives the project (use_braindump_more p1, server/guidance.ts)
//             local     the blocks of …/projects/<project>/project/
//   workflow  default   the workflow's intent; its execution.guides; operating guidance given the workflow
//             local     the blocks of …/projects/<project>/workflows/<workflow>/
//   run       input     the run's request and record (named; the brief carries pending input in full)
//
// A run's defaults are read from its own copy of the project and its frozen
// definition; a guide of another project from that project's committed main
// (the commit is recorded); overrides from this area's current settings. A
// guide named by the project and by the workflow is one source with both
// declarations. Each local block is a source of its own (key
// <scope>/block/<id>), instructions before information, by id; a scope
// without blocks contributes nothing; a block or a configured source that
// cannot be read is an error source, never silently left out.
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { CONTEXT_SCHEMA, blockSummary, fingerprintOf, renderBlock, type ContextBundle, type ContextPurpose, type ContextSource, type ScopeTarget } from '../shared/context.ts'
import { boundFor } from '../shared/catalog.ts'
import { guideKey, guideRef, normalizeRepoPath, type Project, type Workflow } from '../shared/model.ts'
import { runKey, type RunRecord } from '../shared/run.ts'
import { requestFrom } from '../shared/run.ts'
import { runFolder } from '../shared/run.ts'
import type { AccessContext } from './access.ts'
import { ContextStore } from './contextStore.ts'
import { guidanceSources } from './guidance.ts'
import { inside, withinRoot } from './files.ts'
import { git, gitBytes } from './git.ts'
import { parseProject } from './yamlDoc.ts'
import type { Workspace } from './workspace.ts'

const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest('hex')

export interface ResolveInput {
  purpose: ContextPurpose
  // Where the project's own defaults are read: the run's copy (execution)
  // or the project workspace (authoring).
  ws: Workspace
  // The workflow: a run's frozen definition in force, or the workflow file
  // being authored; null for authoring before a workflow has an identity.
  workflow: Workflow | null
  run?: RunRecord
  // Execution: the common contract the host offers (null: not known yet,
  // as in a preview between attempts — it is decided at claim).
  contract?: { name: string; sha256: string } | null
  host?: string
}

export async function resolveContext(ctx: AccessContext, i: ResolveInput): Promise<ContextBundle> {
  const store = new ContextStore(ctx.area)
  const sources: ContextSource[] = []
  const both: ContextSource['applies'] = ['execution', 'authoring']
  // fixes/run_selflock: a run is launched with its project's defaults as they
  // were at its base, never as its own working tree has them now.
  const base = i.purpose === 'execution' && i.run ? baseReader(i.ws, i.run) : null
  const atBase = base ? await base('project.yaml') : null
  const read: { project?: Project; problem?: { message: string } } = atBase
    ? (p => p.ok ? { project: structuredClone(p.model) } : { problem: { message: `at the run's base ${atBase.commit.slice(0, 10)}: ${p.problem.message}` } })(parseProject(atBase.bytes.toString('utf8')))
    : await i.ws.readProject().catch(e => ({ project: undefined, problem: { kind: 'unreadable', message: (e as Error).message } }))
  const projectFile = atBase ? { file: 'project.yaml', commit: atBase.commit } : { file: 'project.yaml' }
  const project: Project | undefined = read.project
  const projectId = project?.id || i.ws.reg.project || i.ws.reg.id
  const workflowId = i.run?.workflow ?? i.workflow?.id ?? null

  // ---- system ----
  if (i.purpose === 'execution') {
    sources.push({
      key: 'system/contract', scope: 'system', category: 'default', kind: 'contract', applies: ['execution'],
      title: `common execution contract${i.contract ? ` ${i.contract.name}` : ''}`, origin: { host: i.host ?? 'of this area' }, provenance: ['the execution host'],
      ...(i.contract ? { delivery: 'body' as const, sha256: i.contract.sha256, note: 'composed into the prompt by the execution host before this context' } : { delivery: 'reference' as const, reference: 'the execution host offers it at claim', note: 'decided at claim: the host composes its current contract' }),
    })
  } else {
    sources.push({
      key: 'system/authoring', scope: 'system', category: 'default', kind: 'contract', applies: ['authoring'],
      title: 'authoring entry and file contract', origin: { file: 'authoring/AGENTS.md' }, provenance: ['agdev core setup'], delivery: 'reference',
      reference: 'the authoring area\'s AGENTS.md (generated by agdev core setup) and docs/contract.md of the installed editor; the common execution contract is for run executors and is not given here',
    })
  }
  // doer p1: the run's execution method's guide, after the common contract (docs/execution-methods.md).
  const mg = i.purpose === 'execution' ? i.run?.definition.method?.guide : undefined
  if (mg) {
    const g = await guideSource(ctx, i.ws, mg, { scope: 'workflow', provenance: [`execution method ${i.run!.definition.method!.id}`], ref: mg })
    sources.push({ ...g, key: 'system/method', scope: 'system', applies: ['execution'], title: `guide of the execution method ${i.run!.definition.method!.id}` })
  }
  sources.push(...await preferenceSources(ctx, both))
  if (i.purpose === 'authoring') sources.push(...await nodePolicySource(ctx))
  sources.push(...await blockSources(store, { scope: 'system' }, both))

  // ---- project ----
  if (project) {
    const body = [project.intent.trim() && `Intent: ${project.intent.trim()}`, project.goals.length ? ['Goals:', ...project.goals.map(g => `- ${g}`)].join('\n') : ''].filter(Boolean).join('\n\n')
    sources.push(body
      ? { key: 'project/intent', scope: 'project', category: 'default', kind: 'intent', applies: both, title: `${project.name || project.id}: intent and goals`, origin: projectFile, provenance: ['project.yaml'], delivery: 'body', text: body, sha256: sha256(body) }
      : { key: 'project/intent', scope: 'project', category: 'default', kind: 'intent', applies: both, title: 'intent and goals', origin: projectFile, provenance: ['project.yaml'], delivery: 'absent', note: 'project.yaml declares no intent or goals' })
  } else {
    sources.push({ key: 'project/intent', scope: 'project', category: 'default', kind: 'intent', applies: both, title: 'intent and goals', origin: projectFile, provenance: ['project.yaml'], delivery: 'error', note: read.problem?.message ?? 'project.yaml cannot be read' })
  }
  sources.push(await groundsSource(ctx, projectId, both))
  const bound = await boundSources(ctx, projectId, both)
  sources.push(...bound.sources)
  // Guides: project.yaml first, then the workflow's own; one source per guide.
  const guides = new Map<string, { scope: 'project' | 'workflow'; provenance: string[]; ref: string }>()
  for (const g of project?.guides ?? []) { const k = guideKey(g); if (!guides.has(k)) guides.set(k, { scope: 'project', provenance: ['project.yaml guides'], ref: g }) }
  for (const g of i.workflow?.execution.guides ?? []) {
    const k = guideKey(g)
    const had = guides.get(k)
    if (had) { if (!had.provenance.includes('workflow execution.guides')) had.provenance.push('workflow execution.guides') }
    else guides.set(k, { scope: 'workflow', provenance: ['workflow execution.guides'], ref: g })
  }
  const guideSources: ContextSource[] = []
  // p18: a standing run (a conversation's conductor) lives as long as its
  // conversation; its copy is as old as the conversation, so its own guides
  // are read from its project's committed main, as another project's are.
  // controllable_run p2: a run without a working copy reads its guides from the published revision it was created from.
  const src = i.run?.definition.source
  const atRev = i.ws.copyOf?.copyless ? (src?.kind === 'published' ? src.commit : '') : null
  for (const [k, g] of guides) guideSources.push(await guideSource(ctx, i.ws, k, g, i.run?.standing || atRev !== null ? projectId : null, base, atRev || undefined))
  sources.push(...guideSources.filter(s => s.scope === 'project'))
  // use_braindump_more p1: catalog entries this installation's guidance.json gives this project or workflow.
  const guidance = await guidanceSources(ctx, { purpose: i.purpose, project: projectId, workflow: workflowId, bound: bound.ids })
  sources.push(...guidance.filter(s => s.scope === 'project'))
  sources.push(...await blockSources(store, { scope: 'project', project: projectId }, both))

  // ---- workflow ----
  if (workflowId) {
    const w = i.workflow
    const intent = w?.intent?.trim()
    sources.push(intent
      ? { key: 'workflow/intent', scope: 'workflow', category: 'default', kind: 'intent', applies: both, title: `${w!.name || w!.id}: intent`, origin: { file: i.run ? `definition (frozen with ${runKey(i.run)})` : `devdocs/workflows/${w!.id}.yaml` }, provenance: ['workflow intent'], delivery: 'body', text: intent, sha256: sha256(intent) }
      : { key: 'workflow/intent', scope: 'workflow', category: 'default', kind: 'intent', applies: both, title: 'intent', origin: {}, provenance: ['workflow intent'], delivery: 'absent', note: w ? 'the workflow declares no intent' : 'the workflow definition cannot be read' })
    // workflow_oriented p1: what the workflow serves, beside its intent, and where its details and the
    // project's other workflows are read: the run can see that a request is not what it serves.
    const sv = w?.serves
    // workflow_oriented p3: a person's request that named no workflow (a freework run).
    if (i.run?.input.workflowChosen === false) {
      const text = `The person did not choose a workflow: the choice is the first thing to settle. Read agdev core workflows ${projectId}; if one of its workflows serves this request, record agdev core run choice <run> --other <workflow> --because <why> (the person answers there or here with one click on the run's page) before any other work; if none does, agdev core run choice <run> --here --because <the workflows considered> and go on in freework.`
      sources.push({ key: 'workflow/not-chosen', scope: 'workflow', category: 'default', kind: 'intent', applies: both, title: 'no workflow chosen', origin: { file: 'the run\'s request (input.workflowChosen: false)' }, provenance: ['request without a workflow'], delivery: 'body', text, sha256: sha256(text) })
    }
    if (sv?.when?.trim()) {
      const text = [`Serves: ${sv.when.trim()}`, ...(sv.not ? [`Not: ${sv.not.trim()}`] : []), ...(sv.needs ? [`Needs: ${sv.needs.trim()}`] : []),
        `This is what the agent that chose this workflow read. If the request is not what it serves, hand it back: agdev core run choice <run> --other <workflow>|<project>/<workflow> --because <why> (the requester answers there or here; nothing starts meanwhile). This workflow's details and the project's other workflows: agdev core workflows show ${projectId}/${w!.id}, agdev core workflows ${projectId}.`].join('\n')
      sources.push({ key: 'workflow/serves', scope: 'workflow', category: 'default', kind: 'intent', applies: both, title: `${w!.name || w!.id}: what it serves`, origin: { file: i.run ? `definition (frozen with ${runKey(i.run)})` : `devdocs/workflows/${w!.id}.yaml` }, provenance: ['workflow serves'], delivery: 'body', text, sha256: sha256(text) })
    }
    sources.push(...guideSources.filter(s => s.scope === 'workflow'))
    sources.push(...guidance.filter(s => s.scope === 'workflow'))
    sources.push(...await blockSources(store, { scope: 'workflow', project: projectId, workflow: workflowId }, both))
  }

  // ---- run input (named; the brief and continuation carry pending input in full) ----
  if (i.run) {
    const r = i.run
    sources.push({ key: 'run/input', scope: 'run', category: 'input', kind: 'input', applies: ['execution'], title: requestFrom(r.input) === 'agent' ? `request by ${r.input.requester}` : `the person's request (${r.input.author})`, origin: { file: `${runFolder(r)}/${r.input.file}` }, provenance: ['run.create'], delivery: 'reference', reference: `${runFolder(r)}/${r.input.file}`, ...(r.input.sha256 ? { sha256: r.input.sha256 } : {}) })
    sources.push({ key: 'run/record', scope: 'run', category: 'input', kind: 'input', applies: ['execution'], title: 'answers, instructions and delegation facts', origin: { file: `${runFolder(r)}/run.json` }, provenance: ['run record'], delivery: 'reference', reference: `agdev core run state ${runKey(r)} (pending input is given in full in the attempt's brief)` })
  }
  const bundle: ContextBundle = { schema: CONTEXT_SCHEMA, purpose: i.purpose, project: projectId, workflow: workflowId, run: i.run?.run ?? null, resolved: new Date().toISOString(), sources, fingerprint: '' }
  bundle.fingerprint = fingerprintOf(bundle)
  return bundle
}

// The owner's standing preferences (user_catalog p3, docs/mycatalog.md): every
// preferences/<name>.md of the catalog, whole, for every project. The
// provenance is the catalog repository, path and commit. No catalog: no such
// sources. A catalog that cannot be read is said once and never stops an
// attempt.
async function preferenceSources(ctx: AccessContext, applies: ContextSource['applies']): Promise<ContextSource[]> {
  const base = { scope: 'system' as const, category: 'default' as const, kind: 'preference' as const, applies, provenance: ['the catalog'] }
  try {
    const m = await import('./catalog.ts')
    if (!await m.loadCatalogSetting(ctx.area)) return []
    const mctx = { area: ctx.area, registryFile: ctx.registryFile, gitea: ctx.gitea as unknown as import('./gitea.ts').Gitea, giteaProblem: ctx.giteaProblem }
    const snap = await m.catalogSnapshot(mctx, { maxAgeMs: 300_000, withText: true })
    const repo = `${snap.setting.repository.owner}/${snap.setting.repository.name}`
    return snap.preferences.map(p => {
      const text = [`The owner's standing preference, from their catalog${p.updated ? `; written by ${p.updated.author} on ${p.updated.at.slice(0, 10)}` : ''}. It says how the owner wants work done in every project; a run's request and its project's guides decide what is done.`, '', p.text.trim()].join('\n')
      return { ...base, key: `system/preference/${p.name}`, title: `the owner's preference: ${p.title}`, origin: { project: repo, file: p.path, commit: p.updated?.commit ?? snap.head }, delivery: 'body' as const, text, sha256: sha256(text) }
    })
  } catch (err) {
    return [{ ...base, key: 'system/preference', title: 'the owner\'s preferences', origin: {}, delivery: 'absent', note: `the catalog could not be read: ${(err as Error).message}` }]
  }
}

// The owner's instruction on using the node templates (use_braindump_more p3,
// docs/node-catalog.md *Policy*), for whoever designs a workflow. A run is given
// its own frozen copy with the templates in its brief, so this source is for
// authoring only. No policy: nothing; an unreadable catalog is said once.
async function nodePolicySource(ctx: AccessContext): Promise<ContextSource[]> {
  const base = { key: 'system/node-policy', scope: 'system' as const, category: 'default' as const, kind: 'node-policy' as const, applies: ['authoring'] as ContextSource['applies'], provenance: ['the node catalog'] }
  try {
    const { readCatalog } = await import('./nodeCatalog.ts')
    const r = await readCatalog(ctx.area)
    if (r.state !== 'ok') return [{ ...base, title: 'the owner\'s node policy', origin: {}, delivery: 'absent', note: `the node catalog is unavailable: ${r.problem}` }]
    const p = r.catalog.policy
    // use_braindump_more p4: the tag vocabulary goes with the policy, from the same
    // catalog revision, as a run's snapshot pins them together.
    const { catalogVocabulary, policyLines, tagLines } = await import('../shared/nodeCatalog.ts')
    if (!p && !r.catalog.tags?.length) return []
    const text = [...(p ? policyLines(p) : []), ...(p ? [''] : []), ...tagLines(catalogVocabulary(r.catalog)), '', 'The templates themselves: agdev core nodes list, agdev core nodes show <id>; the tags: agdev core nodes tags.'].join('\n')
    const origin = r.source.kind === 'area' ? { file: r.file } : { project: r.source.repository, file: 'node-catalog.json', commit: r.source.commit }
    const tagRevs = (r.catalog.tags ?? []).map(t => `${t.key} r${t.revision}`).join(', ')
    return [{ ...base, title: `the owner's node policy${p ? `, revision ${p.revision}` : ''}${tagRevs ? `, with tags ${tagRevs}` : ''}`, origin, delivery: 'body', text, sha256: sha256(text) }]
  } catch (e) {
    return [{ ...base, title: 'the owner\'s node policy', origin: {}, delivery: 'absent', note: `the node catalog could not be read: ${(e as Error).message}` }]
  }
}

// Why this project is here (summoner p5, docs/mycatalog.md): its entry in the
// plan the installation's catalog.json names, and the braindumps that entry
// gives as its grounds, in full, each followed by its review when it has one
// (user_catalog p1): what was already said to be real. An installation
// without a catalog, or a project outside the plan, has nothing here
// (absent). A catalog that cannot be read is said so but never stops an
// attempt: the grounds are information.
// workflow_oriented p2: given as a named reference with each braindump's first sentences; `full`
// (agdev core context detail context:grounds/<project>, agdev core catalog why) gives the whole text.
const opening = (t: string, n = 280) => { const x = t.replace(/^#+.*$/gm, '').replace(/\s+/g, ' ').trim(); if (x.length <= n) return x; const cut = x.slice(0, n); const end = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('. ')); return `${end > 80 ? cut.slice(0, end + 1) : cut}…` }
export async function groundsSource(ctx: AccessContext, project: string, applies: ContextSource['applies'], o: { full?: boolean } = {}): Promise<ContextSource> {
  const base = { key: 'project/grounds', scope: 'project' as const, category: 'default' as const, kind: 'grounds' as const, applies, provenance: ['the catalog'] }
  try {
    const m = await import('./catalog.ts')
    if (!await m.loadCatalogSetting(ctx.area)) return { ...base, title: 'why this project is here', origin: {}, delivery: 'absent', note: 'this installation has no catalog' }
    const mctx = { area: ctx.area, registryFile: ctx.registryFile, gitea: ctx.gitea as unknown as import('./gitea.ts').Gitea, giteaProblem: ctx.giteaProblem }
    const snap = await m.catalogSnapshot(mctx, { maxAgeMs: 300_000, withText: true })
    const plan = snap.plans.find(p => p.name === snap.setting.plan)?.plan ?? null
    const e = plan?.entries.find(x => x.project === project) ?? null
    const repo = `${snap.setting.repository.owner}/${snap.setting.repository.name}`
    const origin = { project: repo, file: `summonplans/${snap.setting.plan}.yaml`, commit: snap.head }
    if (!e) return { ...base, title: 'why this project is here', origin, delivery: 'absent', note: plan ? `plan ${snap.setting.plan} has no entry for ${project}` : `catalog.json names plan ${snap.setting.plan || '(none)'}, which cannot be read` }
    const roles = Object.entries(e.roles ?? {}).map(([r, v]) => (v === true ? r : `${r} (workflow ${v})`))
    const lines = [
      `This installation has ${project} because its plan \`${snap.setting.plan}\` in the catalog ${repo} names it${plan!.intent ? ` (plan intent: ${plan!.intent})` : ''}.`,
      '',
      `- State: ${e.state}${e.state === 'summoned' ? ` (obtained from ${e.source} at ${e.commit ?? '?'})` : e.state === 'created' ? ` (made here for its grounds; its repository ${e.source}, first commit ${e.commit})` : ` (present before the plan described it; source ${e.source})`}`,
      `- Core roles it fills here: ${roles.length ? roles.join(', ') : 'none'}`,
      ...(e.note ? [`- Note: ${e.note}`] : []),
      `- Grounds: ${e.because.length ? e.because.join(', ') : 'none recorded'}`,
    ]
    // cluster_building p1: a cluster: ground is read from the cluster's catalog (the parent's).
    const clusterGrounds = e.because.some(p => p.startsWith('cluster:'))
    let cluster: import('./catalogCluster.ts').ClusterSnapshot | null = null, clusterProblem = ''
    if (clusterGrounds) try { cluster = await (await import('./catalogCluster.ts')).clusterSnapshot(mctx, snap.setting, { withText: true }) } catch (err) { clusterProblem = (err as Error).message }
    if (clusterGrounds) lines.push(`- The grounds marked cluster: are braindumps of the cluster's catalog ${snap.setting.cluster?.url ?? '(none read here)'}${cluster ? ` at ${cluster.head.slice(0, 12)}` : ''}: the one catalog of the cluster, on the parent installation, read here and written there${snap.setting.cluster?.page ? ` (${snap.setting.cluster.page})` : ''}.${clusterProblem ? ` It could not be read now: ${clusterProblem}` : ''}`)
    for (const p of e.because) {
      const cp = p.startsWith('cluster:') ? p.slice('cluster:'.length) : null
      const b = cp !== null ? cluster?.braindumps.find(x => x.path === cp) : snap.braindumps.find(x => x.path === p)
      if (!o.full) { lines.push(`- ${p}${b?.updated ? ` (by ${b.updated.author}, ${b.updated.at.slice(0, 10)})` : ''}: ${b ? opening(b.text ?? '') : cp !== null ? "(missing from the cluster's catalog)" : '(missing from the catalog)'}${b?.review ? ' (reviewed)' : ''}`); continue }
      lines.push('', `### ${p}${b?.updated ? ` (by ${b.updated.author}, ${b.updated.at.slice(0, 10)})` : ''}`, '', b ? (b.text ?? '').trim() : cp !== null ? "(missing from the cluster's catalog)" : '(missing from the catalog)')
      if (b?.tags.length) lines.push('', `Tags (the owner's optional labels; by themselves they ask for nothing): ${b.tags.join(', ')}`)
      const r = b?.review
      if (r) lines.push('', `#### Review of ${p}${r.updated ? ` (by ${r.updated.author}, ${r.updated.at.slice(0, 10)})` : ''}${b!.changedAfterReview ? '; the braindump changed after this review' : ''}`, '', (r.text ?? '').trim())
    }
    if (!o.full && e.because.length) lines.push('', `Above, each braindump's first sentences only. In full, with their reviews: agdev core context detail context:grounds/${project} (or agdev core catalog why ${project}); read them when a decision turns on why the project is here.`)
    if (o.full && e.because.some(p => snap.braindumps.find(x => x.path === p)?.review || cluster?.braindumps.find(x => `cluster:${x.path}` === p)?.review)) lines.push('', 'A review is someone\'s reading of how far a braindump has become real, at its date; check it against the present state before relying on it.')
    lines.push('', `These are the person's reasons for having this project here; read them as purpose, not as a request to act on. \`agdev core catalog why ${project}\` shows ${o.full ? 'the same' : 'them in full'}.`)
    const text = lines.join('\n')
    return { ...base, title: `why ${project} is here`, origin, delivery: 'body', text, sha256: sha256(text) }
  } catch (err) {
    return { ...base, title: 'why this project is here', origin: {}, delivery: 'absent', note: `the catalog could not be read: ${(err as Error).message}` }
  }
}

// What the owner bound to this project (bind_braindump_to_projects p1, docs/mycatalog.md):
// each `bound` item of its entry in the installation's plan is one source, the braindump
// whole under the owner's note. Where grounds are purpose, a binding is to be followed. The
// review is left out: a binding is an instruction, a review a reading of what is real. A
// braindump that is also a ground of the project is not repeated: its text is in
// project/grounds. An installation without a catalog, or an entry without bindings, has no
// such source (p2: a plan-wide binding, `bound` of the plan itself, is given to every project
// of the plan that does not bind the same braindump itself, under the same key, saying so);
// a bound braindump that is missing, or a catalog that cannot be read, is said
// (absent) and never stops an attempt. `ids`: the local braindumps bound, for the one-delivery
// rule (server/guidance.ts).
async function boundSources(ctx: AccessContext, project: string, applies: ContextSource['applies']): Promise<{ sources: ContextSource[]; ids: Set<string> }> {
  const base = { scope: 'project' as const, category: 'default' as const, kind: 'bound' as const, applies, provenance: ['the catalog'] }
  const ids = new Set<string>()
  try {
    const m = await import('./catalog.ts')
    if (!await m.loadCatalogSetting(ctx.area)) return { sources: [], ids }
    const mctx = { area: ctx.area, registryFile: ctx.registryFile, gitea: ctx.gitea as unknown as import('./gitea.ts').Gitea, giteaProblem: ctx.giteaProblem }
    const snap = await m.catalogSnapshot(mctx, { maxAgeMs: 300_000, withText: true })
    const plan = snap.plans.find(p => p.name === snap.setting.plan)?.plan
    const e = plan?.entries.find(x => x.project === project)
    // p2: the entry's own bindings, then the plan-wide ones the entry does not bind itself.
    const given = boundFor(plan, project)
    if (!e || !given.length) return { sources: [], ids }
    const repo = `${snap.setting.repository.owner}/${snap.setting.repository.name}`
    // The text names no catalog head: its hash changes when the binding, the note or the braindump does.
    const planFile = `summonplans/${snap.setting.plan}.yaml`
    let cluster: import('./catalogCluster.ts').ClusterSnapshot | null = null, clusterProblem = ''
    if (given.some(x => x.braindump.startsWith('cluster:'))) try { cluster = await (await import('./catalogCluster.ts')).clusterSnapshot(mctx, snap.setting, { withText: true }) } catch (err) { clusterProblem = (err as Error).message }
    const records = (await (await import('./guidance.ts')).loadGuidance(ctx.area)).setting?.records ?? []
    const sources: ContextSource[] = []
    for (const x of given) {
      const all = x.from === 'plan'
      const whom = all ? 'every project of the plan' : project
      const cp = x.braindump.startsWith('cluster:') ? x.braindump.slice('cluster:'.length) : null
      const b = cp !== null ? cluster?.braindumps.find(y => y.path === cp) : snap.braindumps.find(y => y.path === x.braindump)
      const id = b?.id ?? (cp ?? x.braindump).replace(/^braindumps\/episodes\//, '').replace(/\/braindump\.md$/, '')
      if (cp === null) ids.add(id)
      const key = `project/bound/${cp !== null ? 'cluster/' : ''}${id}`
      const origin = { project: cp !== null ? snap.setting.cluster?.url ?? repo : repo, file: cp ?? x.braindump, commit: cp !== null ? cluster?.head : b?.updated?.commit ?? snap.head }
      if (!b) {
        sources.push({ ...base, key, title: `${id}, bound to ${whom} by the owner`, origin, delivery: 'absent', note: `plan ${snap.setting.plan} binds ${x.braindump} to ${whom}, and ${cp !== null ? clusterProblem ? `the cluster's catalog could not be read: ${clusterProblem}` : "it is missing from the cluster's catalog" : `it is missing from the catalog at ${snap.head.slice(0, 12)}`}; nothing is given in its place` })
        continue
      }
      const note = x.note.trim()
      const ground = e.because.includes(x.braindump)
      const record = cp === null ? records.find(r => r.braindump === id && r.state === 'bound' && r.recipients.some(q => q.project === project)) : undefined
      const show = cp !== null ? `agdev core catalog cluster show ${id}` : `agdev core catalog review show ${id}`
      const lines = [
        `${all ? `The owner bound this braindump to every project of plan \`${snap.setting.plan}\` of catalog ${repo}` : `The owner bound this braindump to ${project} (plan \`${snap.setting.plan}\` of catalog ${repo})`}${note ? ', saying:' : '.'}`,
        ...(note ? ['', ...note.split('\n').map(l => `> ${l}`.trimEnd())] : []),
        '',
        `Follow it in this project's work. An instruction of this run that says otherwise decides for this run; the braindump may itself say what to do when it cannot be followed. It is given whole: parts of it may describe cases other than this project's; ${note ? "the owner's note above says which applies here" : 'the owner left no note on which applies here'}.${b.tags.includes('private') ? ' The braindump is private: do not quote it, its title or its path into files, reports or messages that may be published; say what you did and why in your own words.' : ''}`,
        ...(all ? ['', 'This project has no binding of its own for it.'] : []),
        ...(record ? ['', `It was also assessed as operating guidance (record ${record.id}); the owner's binding is what is given, once.`] : []),
        '',
        `### ${x.braindump}${b.updated ? ` (by ${b.updated.author}, ${b.updated.at.slice(0, 10)})` : ''}`,
        '',
        ground ? `Its text is above, under "why ${project} is here": it is also a ground of this project. Read it there as what to follow, not only as purpose.` : (b.text ?? '').trim(),
        ...(b.review && !ground ? ['', `Its review (a reading of how far it has become real) is not included: \`${show}\`.`] : []),
      ]
      const text = lines.join('\n')
      sources.push({ ...base, key, title: `${b.title}, bound to ${whom} by the owner`, origin, provenance: ['the catalog', `bound in ${planFile}${all ? ' (the plan, every project)' : ''}`], delivery: 'body', text, sha256: sha256(text) })
    }
    return { sources, ids }
  } catch (err) {
    return { sources: [{ ...base, key: 'project/bound', title: 'what the owner bound to this project', origin: {}, delivery: 'absent', note: `the catalog could not be read: ${(err as Error).message}` }], ids }
  }
}

// The blocks of one scope, each a source: its rendered section is what it
// delivers, and that section's hash is its sha256.
async function blockSources(store: ContextStore, t: ScopeTarget, applies: ContextSource['applies']): Promise<ContextSource[]> {
  const out: ContextSource[] = []
  for (const s of await store.blocks(t)) {
    const base = { key: `${t.scope}/block/${s.id}`, scope: t.scope, category: 'override' as const, kind: 'block' as const, applies, origin: { file: s.file }, provenance: ['local context'] }
    if (s.problem) { out.push({ ...base, title: s.id, delivery: 'error', note: s.problem }); continue }
    if (!s.block) continue // removed: only its history remains
    const text = renderBlock(t, s.block)
    out.push({ ...base, title: s.block.title, delivery: 'body', text, sha256: s.sha256!, block: blockSummary(s.block, s.revision), ...(s.external ? { note: 'edited outside WFE since its last recorded revision' } : {}) })
  }
  return out
}

// Reads a project-relative file as the run's base commit has it
// (fixes/run_selflock): the repository of the copy that owns the path, at
// the commit the run was created from (run.storage). audioanlys
// freework/run-005 broke project.yaml in its own copy and could not be
// launched again. null: no copy with a tree, no recorded base, or the path
// is not a regular file there — the caller then reads the copy, as before.
export type BaseReader = (path: string) => Promise<{ bytes: Buffer; commit: string } | null>
export function baseReader(ws: Workspace, run: RunRecord): BaseReader | null {
  const repos = run.storage?.repositories ?? []
  if (!ws.copyOf || ws.copyOf.treeless || !repos.length) return null
  return async path => {
    const owner = repos.filter(r => r.path !== '.' && path.startsWith(`${r.path}/`)).sort((a, b) => b.path.length - a.path.length)[0] ?? repos.find(r => r.path === '.')
    if (!owner?.base) return null
    try {
      const dir = owner.path === '.' ? ws.root : await inside(ws.root, owner.path)
      const rel = owner.path === '.' ? path : path.slice(owner.path.length + 1)
      const m = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec((await git(dir, ['ls-tree', owner.base, '--', rel])).stdout)
      if (!m) return null
      const blob = await gitBytes(dir, ['cat-file', 'blob', m[1]])
      return blob.code === 0 ? { bytes: blob.stdout, commit: owner.base } : null
    } catch { return null }
  }
}

export async function guideSource(ctx: AccessContext, ws: Workspace, key: string, g: { scope: 'project' | 'workflow'; provenance: string[]; ref: string }, fromMain: string | null = null, atBase: BaseReader | null = null, rev?: string): Promise<ContextSource> {
  const ref = guideRef(g.ref)
  const base = { key: `guide/${key}`, scope: g.scope, category: 'default' as const, kind: 'guide' as const, applies: ['execution', 'authoring'] as ContextSource['applies'], title: `guide ${key}`, provenance: g.provenance }
  if (ref.project) {
    // A guide of another managed project (project_migration p4): its committed main.
    if (!ref.path || ref.path === '.') return { ...base, origin: {}, delivery: 'error', note: `"${g.ref}" is not <project>:<path>` }
    try {
      const { committedText } = await import('./access.ts')
      const r = await committedText({ ...ctx, refresh: true }, ref.project, ref.path)
      return { ...base, origin: { project: ref.project, file: ref.path, commit: r.commit }, delivery: 'body', text: r.text, sha256: r.sha256 }
    } catch (e) {
      return { ...base, origin: { project: ref.project, file: ref.path }, delivery: 'error', note: `cannot be read from project ${ref.project}: ${(e as Error).message}` }
    }
  }
  const path = normalizeRepoPath(g.ref)
  if (!path || path === '.') return { ...base, origin: {}, delivery: 'error', note: `"${g.ref}" is not a project-relative path` }
  let unread = ''
  if (fromMain) {
    try {
      const { committedText } = await import('./access.ts')
      const r = await committedText(rev ? ctx : { ...ctx, refresh: true }, fromMain, path, rev)
      return { ...base, origin: { project: fromMain, file: path, commit: r.commit }, delivery: 'body', text: r.text, sha256: r.sha256, note: rev ? 'a run without a working copy reads its guides at the published revision it was created from' : 'a standing run reads its own guides from its project\'s committed main' }
    } catch (e) { unread = `its project's committed main could not be read (${(e as Error).message}); read from this run's copy` }
  }
  // A published view (p20) has no file on this host to read: the guide as committed.
  const published = (ws as { source?: { project: string } }).source?.project
  if (published) {
    try {
      const { committedText } = await import('./access.ts')
      const r = await committedText(ctx, published, path)
      return { ...base, origin: { project: published, file: path, commit: r.commit }, delivery: 'body', text: r.text, sha256: r.sha256 }
    } catch (e) { return { ...base, origin: { file: path }, delivery: 'error', note: `${path} cannot be read at the published revision: ${(e as Error).message}` } }
  }
  // The run's base (fixes/run_selflock); a guide that is not there (one an
  // adjusted definition names, added by the run) is read from the copy.
  const frozen = atBase ? await atBase(path) : null
  if (frozen) return { ...base, origin: { file: path, commit: frozen.commit }, delivery: 'body', text: frozen.bytes.toString('utf8'), sha256: sha256(frozen.bytes), note: [unread, "as the run's base has it; what this run changes in it applies to runs created after its integration"].filter(Boolean).join('; ') }
  try {
    const abs = await inside(ws.root, path)
    const l = await lstat(abs)
    if (!l.isFile() || l.isSymbolicLink() || !withinRoot(await realpath(ws.root), await realpath(abs))) return { ...base, origin: { file: path }, delivery: 'error', note: `${path} is not a regular file of the project` }
    const bytes = await readFile(abs)
    return { ...base, origin: { file: path }, delivery: 'body', text: bytes.toString('utf8'), sha256: sha256(bytes), ...(unread ? { note: unread } : {}) }
  } catch (e) {
    return { ...base, origin: { file: path }, delivery: 'error', note: `${path} cannot be read: ${(e as NodeJS.ErrnoException).code === 'ENOENT' ? 'no such file' : (e as Error).message}` }
  }
}

// The errors that keep an attempt from being prepared: a configured source
// that cannot be read (the job is refused with the reason, as a missing
// guide always was).
export const contextErrors = (b: ContextBundle) => b.sources.filter(s => s.delivery === 'error').map(s => `${s.key}: ${s.note}`)
