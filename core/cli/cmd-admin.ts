// Project and repository administration: project, repo, gitea, dashboard, projects, knowledge, catalog, summon, version.
// (agdev_core_redesign p7: split out of cli/core.ts; shared pieces in cli/common.ts.)
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createProject,subrepoSpec } from '../server/create.ts'
import { workspaceDir } from '../server/placement.ts'
import { addSharedRepository,createSharedRepository,dashboard,obtainWorkspace,registerGiteaProject,registerSharedRepository } from '../server/agdev.ts'
import { Gitea,GiteaError } from '../server/gitea.ts'
import { REPO_CATEGORIES,type RepoCategory } from '../server/registry.ts'
import { loadRegistry,unregisterProject } from '../server/registry.ts'
import { PROJECTS_HELP,projectsCommand } from './projects.ts'
import { KNOWLEDGE_HELP,knowledgeCommand } from './knowledge.ts'
import { CATALOG_HELP,catalogCommand } from './catalog.ts'
import { SUMMON_HELP,summonCommand } from './summon.ts'
import { codeVersion,areaInstance } from '../server/version.ts'
import { forgetExec,UsageError,Refused,opt,registryFile,areaDir,giteaFile,giteaOf,agdevCtx,ownerName,workspace,json,out,short,definitionCommand,openExec,agdevRun,forcePush } from './common.ts'
import type { CommandDef,Parsed } from './common.ts'


async function cmdProject(p: Parsed): Promise<number> {
  const [sub, arg] = p.positional
  const ctx = await agdevCtx(p)
  if (sub === 'register') return agdevRun(() => { const o = ownerName(arg, '<repository>'); return registerGiteaProject(ctx, o.owner, o.name) })
  if (sub === 'obtain') { if (!arg) throw new UsageError('obtain needs a project id'); return agdevRun(() => obtainWorkspace(ctx, arg)) }
  if (sub === 'unregister') {
    if (!arg) throw new UsageError('unregister needs a project id')
    const reg = await loadRegistry(registryFile(p))
    const ids = reg.workspaces.filter(w => w.project === arg).map(w => w.id)
    const x = await openExec(p)
    try {
      const pending = x.pendingFor(ids)
      if (pending.jobs.length || pending.attempts.length) throw new Refused(`project "${arg}" has unfinished execution here (${pending.attempts.map(a => `attempt ${a.id} ${a.state}`).concat(pending.jobs.map(j => `job ${j.id} ${j.state}`)).join(', ')}); stop or cancel it first (agdev core run stop/cancel), then unregister`, pending)
    } finally { x.close(); forgetExec() }
    const r = await unregisterProject(registryFile(p), arg)
    out([`Unregistered project ${r.project.id}.`, ...r.workspaces.map(w => `  workspace ${w.id} (${w.path}; the folder is kept)`), ...r.repositories.map(e => `  repository ${e.key} ${e.gitea.owner}/${e.gitea.name} (on Gitea it is kept)`)].join('\n'), { ok: true, ...r })
    return 0
  }
  if (sub === 'show' || sub === 'save') return definitionCommand(p, 'project', sub)
  throw new UsageError('agdev core project register <owner>/<name> | obtain <project id> | unregister <project id> | show | save --file <yaml> --base <rev>')
}


async function cmdRepo(p: Parsed): Promise<number> {
  const [sub, arg, path] = p.positional
  const ctx = await agdevCtx(p)
  const cat = () => { const c = opt(p, 'category'); if (!REPO_CATEGORIES.includes(c as RepoCategory)) throw new UsageError(`--category is one of ${REPO_CATEGORIES.filter(x => x !== 'root').join(', ')}`); return c as RepoCategory }
  if (sub === 'register') return agdevRun(() => { const o = ownerName(arg, '<repository>'); return registerSharedRepository(ctx, o.owner, o.name, cat()) })
  if (sub === 'create') { if (!arg) throw new UsageError('create needs a name'); return agdevRun(() => createSharedRepository(ctx, arg, cat(), opt(p, 'description') ?? '')) }
  if (sub === 'add') {
    if (!arg || !path) throw new UsageError('add needs <repository> <path>')
    const ws = await workspace(p)
    const reg = await loadRegistry(registryFile(p))
    const key = arg.startsWith('gitea:') ? arg : reg.repositories.find(r => `${r.gitea.owner}/${r.gitea.name}` === arg)?.key
    if (!key) throw new Refused(`${arg} is not a registered repository (see: agdev core dashboard)`)
    return agdevRun(async () => { const r = await addSharedRepository(ctx, ws, key, path); return { ...r, message: r.ok ? `${r.message} (URL ${r.url})` : r.message } })
  }
  throw new UsageError('agdev core repo register <owner>/<name> --category … | create <name> --category … [--description …] | add <repository> <path>')
}


async function cmdGitea(p: Parsed): Promise<number> {
  const [sub, ...rest] = p.positional
  const base = await giteaOf(p)
  if (!base) throw new Refused(`no Gitea setting at ${giteaFile(p)}`)
  const as = opt(p, 'as')
  let g: Gitea
  try { g = as ? base.as(as) : base } catch (e) { throw new Refused((e as Error).message) }
  const who = as ?? `${base.owner}'s setting (service)`
  const wrap = async <T>(f: () => Promise<T>) => { try { return await f() } catch (e) { if (e instanceof GiteaError) throw new Refused(e.message); throw e } }
  if (sub === 'whoami') { const login = await wrap(() => g.login()); out(`${login} (as ${who}, ${g.url})`, { login, principal: as ?? null, url: g.url }); return 0 }
  if (sub === 'repo') {
    const o = ownerName(rest[0], '<repository>')
    const a = await wrap(() => g.access(o.owner, o.name))
    if (!a) { out(`${o.owner}/${o.name}: not visible to ${who} (absent or private)`, { visible: false }); return 1 }
    const perm = Object.entries(a.permissions).filter(([, v]) => v).map(([k]) => k)
    out(`${a.repo.fullName} (id ${a.repo.id}, ${a.repo.empty ? 'empty' : `default ${a.repo.defaultBranch}`}${a.repo.archived ? ', archived' : ''}): ${who} may ${perm.length ? perm.join(', ') : 'nothing'}`, { visible: true, repository: a.repo, permissions: a.permissions, principal: as ?? null })
    return 0
  }
  if (sub === 'git') {
    if (!rest.length) throw new UsageError('agdev core gitea git [--as <principal>] -- <git arguments…>')
    const f = forcePush(rest)
    if (f) throw new Refused(`a force push (${f}) is refused: it could overwrite work others published; fetch and integrate, or use --force-with-lease`)
    const env = { ...process.env, ...(await wrap(() => g.gitEnv())) }
    return await new Promise<number>(res => {
      const c = spawn('git', rest, { stdio: 'inherit', env })
      c.on('error', e => { console.error(`agdev core gitea git: ${e.message}`); res(1) })
      c.on('exit', code => res(code ?? 1))
    })
  }
  throw new UsageError('agdev core gitea whoami | repo <owner>/<name> | git -- <git arguments…>  [--as <principal>]')
}


async function cmdDashboard(p: Parsed): Promise<number> {
  const d = await dashboard(await agdevCtx(p))
  const lines = [`Gitea: ${d.gitea.state}${d.gitea.url ? ` ${d.gitea.url} (owner ${d.gitea.owner})` : ''}${d.gitea.error ? ` — ${d.gitea.error}` : ''}`, `Execution host: ${d.executor.state}${d.executor.detail ? ` — ${d.executor.detail}` : ''}`, '', 'Projects:']
  if (!d.projects.length) lines.push('  (none registered)')
  for (const pr of d.projects) {
    lines.push(`  ${pr.id.padEnd(20)} ${pr.name ?? '?'}  root ${pr.root.fullName ?? pr.root.key}${pr.root.remote ? ` [shared remote ${pr.root.remote.url} ${pr.root.remote.branch}]` : ''}${pr.root.error ? ` (${pr.root.error})` : ''}  devdocs ${pr.devdocs ?? '?'}`)
    lines.push(`  ${' '.repeat(20)} definition ${pr.definition.error ? `NOT READ (${pr.definition.source}): ${pr.definition.error}` : `read from ${pr.definition.source}`}`)
    if (!pr.workspaces.length) lines.push(`  ${' '.repeat(20)} no workspace on this host (agdev core project obtain ${pr.id})`)
    for (const w of pr.workspaces) lines.push(`  ${' '.repeat(20)} workspace ${w.id}: ${w.available ? (w.runs ? `${w.runs.ongoing} ongoing, ${w.runs.waitingOnPerson} waiting` : `runs not read: ${w.runsError}`) : `unavailable: ${w.reason}`}`)
  }
  lines.push('', 'Repositories:')
  if (!d.repositories.length) lines.push('  (none registered)')
  for (const r of d.repositories) {
    lines.push(`  ${(r.gitea.fullName ?? `${r.registered.owner}/${r.registered.name}`).padEnd(36)} ${r.category.padEnd(8)} ${r.key}${r.gitea.state !== 'ok' ? `  [${r.gitea.state}${r.gitea.error ? `: ${r.gitea.error}` : ''}]` : ''}`)
    lines.push(`  ${' '.repeat(36)} used by: ${r.usedBy.length ? r.usedBy.map(u => `${u.project} (${u.path})`).join(', ') : 'none'}${r.usageUnknown.length ? `; unknown for ${r.usageUnknown.map(u => u.project).join(', ')}` : ''}`)
  }
  if (d.unlinkedWorkspaces.length) lines.push('', 'Workspaces without a registered project:', ...d.unlinkedWorkspaces.map(w => `  ${w.id}`))
  out(lines.join('\n'), d)
  return 0
}


// Project access (project_migration p4): reads of any managed project.
async function cmdProjects(p: Parsed): Promise<number> {
  return projectsCommand({
    positional: p.positional, opt: k => opt(p, k), flag: k => p.flags.has(k), out, json: () => json,
    usage: m => new UsageError(m),
    ctx: async () => { const g = await giteaOf(p); return { registryFile: registryFile(p), area: areaDir(p), gitea: g, giteaProblem: g ? undefined : `no Gitea setting at ${giteaFile(p)}`, refresh: p.flags.has('refresh') } },
  })
}


// Reusable findings (improve_workflow p2): over the same project access.
async function cmdKnowledge(p: Parsed): Promise<number> {
  return knowledgeCommand({
    positional: p.positional, opt: k => opt(p, k), opts: k => p.opts.get(k) ?? [], flag: k => p.flags.has(k), out,
    usage: m => new UsageError(m),
    currentProject: async () => (await workspace(p).catch(() => null))?.reg.project ?? undefined,
    ctx: async () => { const g = await giteaOf(p); return { registryFile: registryFile(p), area: areaDir(p), gitea: g, giteaProblem: g ? undefined : `no Gitea setting at ${giteaFile(p)}`, refresh: p.flags.has('refresh') } },
  })
}


// The user's catalog (user_catalog p1, docs/mycatalog.md).
async function cmdCatalog(p: Parsed): Promise<number> {
  return catalogCommand({
    positional: p.positional.slice(0), opt: k => opt(p, k), flag: k => p.flags.has(k), out,
    usage: m => new UsageError(m), refused: m => new Refused(m),
    ctx: async () => { const g = await giteaOf(p); return { registryFile: registryFile(p), area: areaDir(p), gitea: g, giteaProblem: g ? undefined : `no Gitea setting at ${giteaFile(p)}` } },
    request: async o => {
      const x = await openExec(p)
      try {
        const r = await x.requestOnce({ ...o, via: 'cli' })
        return { message: `${r.duplicate ? 'Already requested, still open' : 'Requested'}: run ${r.ref.workflow}/${r.ref.run} in ${o.workspace}; job ${r.job.id} is ${r.job.state}.`, data: r, ref: r.ref }
      } finally { x.close(); forgetExec() }
    },
  })
}


// Summoning a plan's projects (summoner p2, docs/summon.md).
async function cmdSummon(p: Parsed): Promise<number> {
  return summonCommand({
    positional: p.positional.slice(0), opt: k => opt(p, k), flag: k => p.flags.has(k), out,
    usage: m => new UsageError(m), refused: m => new Refused(m),
    ctx: async () => { const g = await giteaOf(p); return { registryFile: registryFile(p), area: areaDir(p), gitea: g, giteaProblem: g ? undefined : `no Gitea setting at ${giteaFile(p)}` } },
    confirm: async question => {
      if (!process.stdin.isTTY) return false
      const { createInterface } = await import('node:readline/promises')
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      try { return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim()) } finally { rl.close() }
    },
    request: async o => {
      const x = await openExec(p)
      try {
        const r = await x.request({ ...o, via: 'cli' })
        return { message: `${r.duplicate ? 'Already requested (same receipt)' : 'Requested'}: run ${r.ref.workflow}/${r.ref.run} in ${o.workspace}; job ${r.job.id} is ${r.job.state}.`, data: r }
      } finally { x.close(); forgetExec() }
    },
    opts: k => p.opts.get(k) ?? [],
    // agdev core create in the area's project root, as `agdev core create --id` does (cluster_building p1).
    createProject: async o => {
      const gitea = await giteaOf(p)
      if (!gitea) throw new Refused(`no Gitea setting at ${giteaFile(p)}: a project is made on this installation's Gitea`)
      const dir = await workspaceDir(areaDir(p), `pj-${o.id}`, 'agdev core summon create')
      let subrepos
      try { subrepos = o.subrepos.map(x => subrepoSpec(o.id, x)) } catch (e) { throw new UsageError((e as Error).message) }
      const r = await createProject({ dir, id: o.id, name: o.name, intent: o.intent, goals: o.goals, sourcesDir: join(areaDir(p), 'sources'), registryFile: registryFile(p), gitea, subrepos })
      const lines = r.steps.map(s => `  ${s.status.padEnd(6)} ${s.name}: ${s.detail}`)
      if (r.commits.length) lines.push(...r.commits.map(c => `  commit ${short(c.commit)} ${c.message} (${c.repository})`))
      return { ok: r.ok, message: r.message, lines, data: r }
    },
  })
}


async function cmdVersion(p: Parsed): Promise<number> {
  let instance: string | null = null
  try { instance = areaInstance(areaDir(p)) } catch (e) { if (!(e instanceof UsageError)) throw e }
  const v = { ...codeVersion(), instance }
  out(v.release ? `release of agdev ${v.release.agdevworld} (built ${v.release.built})\n${v.package}` : `source checkout (no RELEASE.json)\n${v.package}`, v)
  return 0
}

// The commands of this module, with their help (cli/core.ts builds the index and the dispatch from these).
export const COMMANDS: CommandDef[] = [
  { name: "projects", run: cmdProjects, help: PROJECTS_HELP },
  { name: "knowledge", run: cmdKnowledge, help: KNOWLEDGE_HELP },
  { name: "catalog", run: cmdCatalog, help: CATALOG_HELP },
  { name: "summon", run: cmdSummon, help: SUMMON_HELP },
  { name: "project", run: cmdProject, help: `agdev core project register <owner>/<name>
agdev core project obtain <project id>
agdev core project unregister <project id>
agdev core project show [--workspace <id>]
agdev core project save --file <yaml|-> --base <rev> [--workspace <id>]

show      prints project.yaml (intent, goals, guides, areas, execution) and its
          revision. save writes a changed project.yaml like the project
          editor's Save (the file only, no commit), refused with code
          definition-conflict when the file is no longer at --base.

register  records a project root that exists on Gitea (its project.yaml must be
          ag.project.v2), its devdocs repository in submodule mode, and the
          project, in the registry. Only the registry changes.
obtain    clones a registered project with its submodules from Gitea into the
          area (pj-<id>, or pj-<id>-2 … when taken) and registers that
          workspace. An existing folder is never reused or overwritten.
unregister removes the project, its workspaces and its root repository entry
          from the registry, and nothing else: folders and Gitea stay. Refused
          while a workspace of it has a queued job or an open attempt.
Needs the Gitea setting (gitea.json beside the registry, --gitea or WFE_GITEA).` },
  { name: "repo", run: cmdRepo, help: `agdev core repo register <owner>/<name> --category study|wedo|other|devdocs
agdev core repo create <name> --category study|wedo|other [--description <text>]
agdev core repo add <owner>/<name>|gitea:<id> <path> [--workspace <id>]

register  records a Gitea repository by its Gitea id; it needs no project.
create    creates a repository under the configured owner with a README and
          registers it. A same-named repository with content is refused.
add       adds a registered repository to this workspace's project as a
          submodule at <path>, with a URL relative to the project on Gitea.
          Staged, not committed. Other projects keep their pinned revisions.` },
  { name: "gitea", run: cmdGitea, help: `agdev core gitea whoami [--as <principal>]
agdev core gitea repo <owner>/<name> [--as <principal>]
agdev core gitea git [--as <principal>] -- <git arguments…>

Gitea as a chosen principal (project_migration p9). Without --as, the
service's own principal (gitea.json: url, owner, tokenFile); --as names
another one listed in gitea.json "principals". The token is never printed,
never written to a remote, a URL or a Git config file.

whoami    the login the principal authenticates as
repo      whether it sees the repository and may pull, push, administer
git       runs git in the current directory (or git's own -C <dir>) with
          the principal's authentication for this Gitea's URL only; the
          output is git's. Push to a remote of this Gitea (origin or a URL).
          A force push (--force, -f, +<refspec>, --mirror) is refused: it
          could overwrite others' work; --force-with-lease is allowed.
          Author your commits yourself (git -c user.name=… -c user.email=…
          commit …): the principal is who pushes, not who wrote.
Typical: a preparation checkout of an existing repository, published as
the principal before \`agdev core project register\`.` },
  { name: "dashboard", run: cmdDashboard, help: `agdev core dashboard

The agdev dashboard as text: every registered project (where its definition
was read, its workspaces here, ongoing runs and waits) and every shared
repository (Gitea state, the projects that use it). Facts that could not be
read are said so, never listed as empty. Reads only.` },
  { name: "version", run: cmdVersion, help: `agdev core version

The code this command runs: the package directory (symbolic links resolved)
and, for an installed release, RELEASE.json: the agdev commit it was
built from. The service reports the same at GET api/version. Reads only; no
registry is needed.` },
]
