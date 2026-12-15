// Starts the local editor service.
//
//   node server/main.ts [--registry <file>] [--area <dir>] [--port 8095]
//     [--poll-ms 1000] [--git-poll-ms 3000]
//     [--gitea <setting.json>] [--origins <url,url>] [--bind 0.0.0.0]
//
// The registry is required (--registry or WFE_REGISTRY): a default relative to
// the code would serve a different, empty catalog whenever the code moves.
// `agdev core serve` starts it for an authoring area's registry.
// The area (default: the registry's directory) is where browser-created
// projects go.
//
// It binds to every interface (--bind / WFE_BIND, default 0.0.0.0) and
// answers to any host name, so the LAN reaches it. Browser writes are
// accepted from the page's own origin, the Vite dev origin and the origins
// given with --origins / WFE_ORIGINS.
// The Gitea setting defaults to gitea.json beside the registry, when present.
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { createHandler } from './api.ts'
import { Gitea, loadGiteaSetting } from './gitea.ts'
import { ConversationStore } from './conversations.ts'
import { ExecStore } from './exec.ts'
import { UsageReader } from './usage.ts'
import { Watcher } from './watch.ts'
import { DialogueStore, DialogueWorker } from './dialogue.ts'
import { ConversationService } from './conversationService.ts'
import { PeerHttpLoop } from './peerhttp.ts'
import { useSlugArea } from './version.ts'

const args = process.argv.slice(2)
const option = (name: string, fallback: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : process.env[`WFE_${name.slice(2).toUpperCase()}`] ?? fallback }

export const DEFAULT_PORT = 8095
export const DEV_PORT = 5175
const port = Number(option('--port', String(DEFAULT_PORT)))
const bind = option('--bind', '0.0.0.0')
const registryOption = option('--registry', '')
if (!registryOption) { console.error('No registry chosen: pass --registry <file> (or WFE_REGISTRY). The fixture: npm run service.'); process.exit(2) }
const registryFile = resolve(registryOption)
const area = resolve(option('--area', dirname(registryFile)))
useSlugArea(area)
// The CLI processes this service starts (a remote worker's calls) reuse
// compiled code like the installed launcher's (lighter_services p3): Node keys entries by uid
// and file content, and an unusable directory only means normal compilation.
process.env.NODE_COMPILE_CACHE ||= join(area, '.local', 'node-compile-cache')
const pollMs = Number(option('--poll-ms', '1000'))
const gitPollMs = Number(option('--git-poll-ms', '3000'))

const extraOrigins = option('--origins', '').split(',').map(o => o.trim()).filter(Boolean)
const origins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://127.0.0.1:${DEV_PORT}`, `http://localhost:${DEV_PORT}`, ...extraOrigins]
// The agentroom relay on this host: subscription windows and pre-WFE records for Usage.
const relayUrl = option('--relay', 'http://127.0.0.1:8094')
const giteaFile = option('--gitea', join(dirname(registryFile), 'gitea.json'))
let gitea: Gitea | undefined, giteaProblem: string | undefined
if (existsSync(giteaFile)) {
  try { gitea = new Gitea(await loadGiteaSetting(giteaFile)); gitea.remoteTokens = (await import('./remotes.ts')).remoteTokens(area, registryFile) } catch (e) { giteaProblem = (e as Error).message }
} else giteaProblem = `no Gitea setting at ${giteaFile}`
;(await import('./sharedWorkflows.ts')).useSharedArea(area) // general_workflow p1: the shared workflows of this area's catalog
const exec = new ExecStore({ registryFile, area, gitea })
const conversations = new ConversationStore({ area, exec })
// Character dialogue (argue p5): its store and the worker that renders lines,
// in this process, beside (never inside) the executor's slots.
const dialogue = new DialogueStore(new ConversationService(conversations))
// HTTP delivery to and from other installations (cluster_teamwork p2): this
// service owns HTTP dispatch and settles what arrives (WFE_NO_PEER_HTTP=1 turns it off).
const peerLoop = process.env.WFE_NO_PEER_HTTP ? undefined : new PeerHttpLoop({ area, registryFile, exec })
const handler = createHandler({
  registryFile,
  area,
  allowedOrigins: origins,
  watcher: new Watcher(pollMs, { gitIntervalMs: gitPollMs, registryFile }),
  gitea, giteaProblem,
  exec, conversations,
  usage: new UsageReader(exec, relayUrl),
  dialogue,
  peerLoop,
})

// An area written before user_catalog p1 (mind.json, .local/mind/) is renamed once.
await (await import('./catalog.ts')).adoptOldArea(area, line => console.log(line))

// Old-layout workspaces are converted before anything is served (docs/storage.md).
await (await import('./layoutMigrate.ts')).convertAtStart({ registryFile, area }, line => console.log(line))

// smoother_wfe p3: a request that took long is a line in the log (when, what, how long), so that a
// wait a person saw can be found afterwards. The watch stream is open for as long as its page.
const SLOW_REQUEST_MS = 3000
const server = createServer((req, res) => {
  const started = Date.now()
  res.on('finish', () => {
    const ms = Date.now() - started
    if (ms >= SLOW_REQUEST_MS && !String(res.getHeader('content-type') ?? '').includes('event-stream')) console.log(`slow request at ${new Date().toISOString()}: ${req.method} ${req.url} took ${ms} ms`)
  })
  void handler(req, res)
})
server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${port} is already in use on ${bind} — another editor service is probably running. Stop it, or pass --port.`)
  else console.error(e)
  process.exit(1)
})
server.listen(port, bind, () => {
  console.log(`workflow editor service (API) on http://${bind}:${port}`)
  console.log(`registry: ${registryFile}`)
  console.log(`authoring area: ${area}`)
  console.log(gitea ? `gitea: ${gitea.url} (owner ${gitea.owner})` : `gitea: none — ${giteaProblem}`)
  if (extraOrigins.length) console.log(`extra origins: ${extraOrigins.join(', ')}`)
  if (!process.env.WFE_NO_DIALOGUE) new DialogueWorker(dialogue).start()
  peerLoop?.start()
  // fixes/longtask_board p1: the shared observation is refreshed from the start, not on its first reader.
  if (!process.env.WFE_NO_OBSERVE_SNAPSHOT) void import('./observeSnapshot.ts').then(m => m.observationSnapshot(exec, registryFile).start())
  // fixes/longtask_board p3: finished runs are deleted after their keep (docs/storage.md *Lifetime*).
  // The switch (<area>/.local/discard-pass.json, WFE_NO_DISCARD_PASS) is read before every pass.
  void Promise.all([import('./discardPass.ts'), import('./observeSnapshot.ts')]).then(([r, snap]) => new r.DiscardLoop({
    exec, area, registryFile, log: line => console.log(line),
    slowRefresh: () => (snap.observationSnapshot(exec, registryFile).meta().durationMs ?? 0) > r.SLOW_REFRESH_MS,
  }).start())
  // user_catalog p6 ex2: the catalog's follow-up asks the summoner for reviews and the index by itself.
  // update_from_parent p1: followed copies move to their home's head by themselves (docs/summon.md *Follow*).
  if (!process.env.WFE_NO_FOLLOW) void import('./summon.ts').then(s => new s.FollowLoop({ registryFile, area, gitea, giteaProblem }).start())
  // ensure_notification p1: the person's requests are collected into the durable index even when no page is open.
  handler.startCollectors()
  if (!process.env.WFE_NO_CATALOG_FOLLOWUP) void import('./catalogFollowUp.ts').then(f => new f.FollowUpLoop({ registryFile, area, gitea, giteaProblem }, exec).start())
})
