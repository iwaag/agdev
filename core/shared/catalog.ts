// The catalog (user_catalog p1, docs/mycatalog.md): a user's repository
// <owner>/mycatalog. Braindumps (free text: what is wanted and why) with their
// reviews, the summonplans that make them concrete in an installation, and the
// projects the user shares. Shared by the service, the CLI and the browser:
// the shapes, reading plain data (parsed YAML) into them, and the validation.
// Reading YAML text is server/yamlDoc.ts. Free text stays free; YAML is checked.
import { ID_PATTERN, type Issue, type ShapeIssue } from './model.ts'

export const MYCATALOG_SCHEMA = 'ag.mycatalog.v1'
export const SUMMONPLAN_SCHEMA = 'ag.summonplan.v1'
export const PROJECTS_SCHEMA = 'ag.projects.v1'
export const CATALOG_REPOSITORY = 'mycatalog' // the fixed repository name, under its user
// A user's published catalog is <STYLE_HOST>/<user>/mycatalog: naming a GitHub
// user is enough to import that user's development style (agdev core summon style).
export const STYLE_HOST = 'https://github.com'
export const GITHUB_USER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/
export const styleCatalogOf = (user: string) => `${STYLE_HOST}/${user}/${CATALOG_REPOSITORY}`
// The marker file is mycatalog.yaml, not catalog.yaml: a reader of the old
// layout that finds a catalog.yaml expects the project list and must fail clearly.
export const CATALOG_FILE = 'mycatalog.yaml'
export const PROJECTS_PATH = 'projects.yaml'
export const BRAINDUMP_DIR = 'braindumps'
export const EPISODES_DIR = 'braindumps/episodes'
export const BRAINDUMP_FILE = 'braindump.md'
export const REVIEW_FILE = 'review.md'
// user_catalog p6: archived braindumps, braindumps/archive/<date>/<path>/. Moved
// there with their reviews, they are no braindumps any more: nothing below this
// folder is validated or read as content; it is only counted and linked.
export const ARCHIVE_DIR = 'braindumps/archive'
export const SUMMONPLAN_DIR = 'summonplans'
// user_catalog p2: the owner's challenges live in the catalog (challenges/<id>/…,
// docs/challenges.md), and challenges.md at the root is the index of what is not
// yet real: braindumps not carried out and challenges not resolved. An agent
// writes the index; the core stores and shows it and reads nothing from it.
export const CHALLENGES_DIR = 'challenges'
export const INDEX_PATH = 'challenges.md'
export const PUBLICATION_CONTRACT = 'publication/github.toml'
// user_catalog p3: the owner's standing preferences, preferences/<name>.md: how
// the owner wants work done, free Markdown, one file per subject, the Git
// author is the writer. Every file is given to every run as a system-scope
// context source (server/context.ts). A braindump says what is wanted and
// why; facts about hosts are in neither.
export const PREFERENCES_DIR = 'preferences'
export const preferencePath = (name: string) => `${PREFERENCES_DIR}/${name}.md`
// The layout before user_catalog p1; never read, only recognized (agdev core catalog migrate).
export const OLD_LAYOUT = { marker: 'mind.yaml', schema: 'ag.mind.v1', projects: 'catalog.yaml', projectsSchema: 'ag.catalog.v1' } as const
export const OLD_LAYOUT_PROBLEM = 'an old layout (mind.yaml, catalog.yaml, braindumps/<slug>.md): run `agdev core catalog migrate`'

// The one rule for braindumps: any braindump.md under braindumps/episodes/, at
// any depth, is a braindump. Its folder path below braindumps/episodes/ is its
// identity; a review.md beside it is its review; a file its metadata.yaml lists
// under `attachments` is its attachment. Every other file there is the
// owner's and is not read. Moving a folder makes a different braindump.
export const SEGMENT_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/
export const MAX_BRAINDUMP_DEPTH = 8
export const PLAN_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/
export const COMMIT_PATTERN = /^[0-9a-f]{40}$/
export const isBraindumpId = (id: string): boolean => {
  const segs = id.split('/')
  return segs.length <= MAX_BRAINDUMP_DEPTH && segs.every(s => SEGMENT_PATTERN.test(s))
}
export const isPreferenceName = (name: string): boolean => SEGMENT_PATTERN.test(name) && !name.endsWith('.md')
export const braindumpPath = (id: string) => `${EPISODES_DIR}/${id}/${BRAINDUMP_FILE}`
export const reviewPath = (id: string) => `${EPISODES_DIR}/${id}/${REVIEW_FILE}`
export const summonplanPath = (name: string) => `${SUMMONPLAN_DIR}/${name}.yaml`

// user_catalog p6 ex1: optional tags of a braindump, in a small sidecar beside it
// (metadata.yaml, ag.braindump-metadata.v1). Absent means no tags. Tags are free
// text: none is required, none is refused for its meaning, and the examples are
// not a closed list. `mybraindump` is agdev's one recommended tag: the owner's own
// writing, tagging and handling conventions, read by agents as stated conventions
// (it grants no authority to change anything).
export const METADATA_FILE = 'metadata.yaml'
export const METADATA_SCHEMA = 'ag.braindump-metadata.v1'
export const metadataPath = (id: string) => `${EPISODES_DIR}/${id}/${METADATA_FILE}`
export const RECOMMENDED_TAG = 'mybraindump'
export const MAX_TAGS = 32
export const MAX_TAG_LENGTH = 64
// One tag as written: trimmed, a leading # dropped. null with a reason when it cannot be stored.
export function normalizeTag(raw: string): { tag: string } | { problem: string } {
  const tag = String(raw).trim().replace(/^#+/, '').trim()
  if (!tag) return { problem: 'an empty tag' }
  if (tag.length > MAX_TAG_LENGTH) return { problem: `"${tag.slice(0, 20)}…" is longer than ${MAX_TAG_LENGTH} characters` }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f,]/.test(tag)) return { problem: `"${tag}" holds a comma or a control character` }
  return { tag }
}
// A list of tags as stored: normalized, without duplicates (compared without case), in the order given.
export function normalizeTags(raw: readonly string[]): { tags: string[]; problems: string[] } {
  const tags: string[] = [], problems: string[] = []
  for (const r of raw) {
    const n = normalizeTag(r)
    if ('problem' in n) { problems.push(n.problem); continue }
    if (!tags.some(t => t.toLowerCase() === n.tag.toLowerCase())) tags.push(n.tag)
  }
  if (tags.length > MAX_TAGS) problems.push(`at most ${MAX_TAGS} tags (${tags.length} given)`)
  return { tags, problems }
}
export const sameTag = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

// attach_to_braindump p1: files a braindump holds beside its text. metadata.yaml
// `attachments` lists sibling filenames (`attachments: [sketch.png, notes.txt]`);
// a listed file is the braindump's and moves, archives and is removed with it.
// Every other file of the folder stays the owner's. Each nested braindump lists
// its own. The bytes are stored as they are, so Gitea and a checkout read them too.
export const RESERVED_FILES = [BRAINDUMP_FILE, REVIEW_FILE, METADATA_FILE, 'README.md', '.gitkeep'] as const
export const MAX_ATTACHMENTS = 64
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024
export const MAX_ATTACHMENT_NAME_BYTES = 200
export const attachmentPath = (id: string, name: string) => `${EPISODES_DIR}/${id}/${name}`
// One filename as written: NFC (a macOS name typed in Japanese compares equal), trimmed.
export const normalizeAttachmentName = (raw: string) => String(raw).normalize('NFC').trim()
// Why a filename cannot be an attachment, or null. A single filename: no path
// component, not hidden, no control character, not a file the catalog reads itself.
export function attachmentNameProblem(name: string): string | null {
  if (!name) return 'an empty filename'
  if (name !== name.normalize('NFC') || name !== name.trim()) return `"${name}" is not written as one trimmed NFC filename`
  if (/[/\\]/.test(name)) return `"${name}" holds a path separator: give one filename`
  if (name === '.' || name === '..' || name.startsWith('.')) return `"${name}" is a hidden or relative name`
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return `"${name}" holds a control character`
  if (new TextEncoder().encode(name).length > MAX_ATTACHMENT_NAME_BYTES) return `"${name.slice(0, 20)}…" is longer than ${MAX_ATTACHMENT_NAME_BYTES} bytes`
  if (RESERVED_FILES.some(r => r.toLowerCase() === name.toLowerCase())) return `"${name}" is a file the catalog keeps itself`
  return null
}
export const sameAttachment = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
export type AttachmentKind = 'image' | 'audio' | 'video' | 'text' | 'other'
const KIND_BY_EXT: Record<string, AttachmentKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', avif: 'image', svg: 'image',
  mp3: 'audio', wav: 'audio', ogg: 'audio', oga: 'audio', m4a: 'audio', flac: 'audio', aac: 'audio', opus: 'audio',
  mp4: 'video', webm: 'video', mov: 'video', m4v: 'video',
  txt: 'text', md: 'text', markdown: 'text', csv: 'text', log: 'text', json: 'text', yaml: 'text', yml: 'text', toml: 'text',
}
export const attachmentKind = (name: string): AttachmentKind => KIND_BY_EXT[/\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? ''] ?? 'other'
// A standard relative Markdown link to an attachment beside braindump.md. The
// label escapes \ [ ]; the target percent-encodes everything but unreserved
// characters, so spaces, parentheses and Japanese names survive any renderer.
export const attachmentHref = (name: string) => `./${encodeURIComponent(name).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`
export const attachmentLink = (name: string, label = name) => `[${label.replace(/[\\[\]]/g, c => `\\${c}`)}](${attachmentHref(name)})`
// The attachment names a text links to by a relative link to its own folder (./name or name).
export function linkedAttachments(text: string, names: readonly string[]): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    let t = m[1].replace(/[#?].*$/, '').replace(/^\.\//, '')
    if (!t || t.includes('/') || /^[a-z][a-z0-9+.-]*:/i.test(t)) continue
    try { t = decodeURIComponent(t) } catch { /* as written */ }
    const n = names.find(x => x === t.normalize('NFC'))
    if (n && !out.includes(n)) out.push(n)
  }
  return out
}

// user_catalog p6 ex2: tags written in the text. A token #name — at the start
// of a line or after white space, beginning with a letter of any script, then
// letters, digits, "_" or "-" — outside fenced code and inline code spans.
// "# Title", "#123", "http://host/#/x" and `#x` are not tags; "#公開" is.
const TEXT_TAG = /(^|\s)#(\p{L}[\p{L}\p{N}_-]*)/gu
export function textTags(text: string): string[] {
  const found: string[] = []
  let fence: string | null = null
  for (const line of text.split('\n')) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; continue }
    if (f) { fence = f[1]; continue }
    const plain = line.replace(/(`+)[^`]*?\1/g, m => ' '.repeat(m.length))
    for (const m of plain.matchAll(TEXT_TAG)) { const t = m[2].replace(/[-_]+$/, ''); if (t) found.push(t) }
  }
  return normalizeTags(found).tags.slice(0, MAX_TAGS)
}
// The tags after a body changes from `before` (null: a new braindump) to `after`:
// tags the old text wrote and the new one does not are removed, tags the new
// text writes are added, tags set otherwise stay.
export function tagsAfterText(present: readonly string[], before: string | null, after: string): string[] {
  const was = before === null ? [] : textTags(before), now = textTags(after)
  const gone = was.filter(t => !now.some(n => sameTag(n, t)))
  const next = present.filter(t => !gone.some(g => sameTag(g, t)))
  for (const t of now) if (!next.some(x => sameTag(x, t))) next.push(t)
  return next.slice(0, MAX_TAGS)
}
// The first line that says something: blank lines and lines that hold only
// tags ("#public #todo") are passed over, so that tags written above the
// title take neither the title nor the name.
const tagsOnly = (line: string) => line.trim() !== '' && line.replace(TEXT_TAG, ' ').trim() === ''
const firstTextIndex = (lines: string[]) => lines.findIndex(l => l.trim() !== '' && !tagsOnly(l))
const firstTextLine = (lines: string[]) => lines[firstTextIndex(lines)]
// user_catalog p6 ex2: the name the service gives a braindump, from its first
// heading or line (tags left out): a-z 0-9 "-", at least three characters, or
// note-<yyyymmdd>. Whether it is free is the caller's question.
export function nameFromText(text: string, date: Date = new Date()): string {
  const line = firstTextLine(text.split('\n'))?.trim() ?? ''
  const words = line.replace(TEXT_TAG, ' ').replace(/^#+\s*/, '')
  let slug = words.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (slug.length > 48) slug = slug.slice(0, 48).replace(/-[^-]*$/, '') || slug.slice(0, 48)
  if (slug.length >= 3) return slug
  return `note-${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`
}
// braindumps/episodes/<id>/braindump.md → <id>; anything else → null.
export const braindumpIdOfPath = (path: string): string | null => {
  const pre = `${EPISODES_DIR}/`, post = `/${BRAINDUMP_FILE}`
  if (!path.startsWith(pre) || !path.endsWith(post) || path.length <= pre.length + post.length) return null
  const id = path.slice(pre.length, -post.length)
  return isBraindumpId(id) ? id : null
}

// Roles the core needs someone to fill (docs/mycatalog.md, "Roles"). A workflow
// role names the workflow of the entry's project that fills it; a project
// role is filled by the project as a whole (`true`). Consumed from phase 2.
export const ROLES = {
  recovery: { kind: 'workflow', what: 'recovers runs the observer finds stuck or failed' },
  coordination: { kind: 'workflow', what: 'coordinates runs across workers and projects' },
  facilitation: { kind: 'workflow', what: 'conducts facilitated conversations' },
  'conversation-archive': { kind: 'project', what: 'holds archived conversations' },
  'conversation-page': { kind: 'project', what: 'serves the conversation page (/hangout/)' },
  'dialogue-renderer': { kind: 'project', what: 'renders character dialogue lines' },
  // purify_agdev p2: the browser UI of WFE (page and embed), deployed apart from the core and served at /wfe/.
  'editor-page': { kind: 'project', what: 'serves the workflow editor page and its embeddable graph (/wfe/)' },
  // aggressive_modularization p1: the project's service `workbench` is the page; the core only links to it (docs/summon.md).
  'workbench-page': { kind: 'project', what: 'serves the page where a person works in the tools of every project' },
  // doer p1: the project whose methods/ the core reads (docs/execution-methods.md).
  'execution-methods': { kind: 'project', what: 'declares execution methods: how attempts carry a run through its nodes' },
} as const satisfies Record<string, { kind: 'workflow' | 'project'; what: string }>
export type RoleName = keyof typeof ROLES
export const ROLE_NAMES = Object.keys(ROLES) as RoleName[]

// adopted: already present in the installation, described after the fact;
// summoned: to be obtained from `source` at `commit` (apply, phase 2);
// created (cluster_building p1): made here (agdev core summon create), never fetched;
// `source` is this installation's root repository, `commit` its first commit.
// shared (shared_remote p1): used in place on another installation's Gitea on the LAN (`source`), at least at
// `commit` of its default branch; registered with that origin, never copied here.
export const ENTRY_STATES = ['adopted', 'summoned', 'created', 'shared'] as const
export type EntryState = typeof ENTRY_STATES[number]

export interface CatalogDoc { schema: string; owner: string; title: string }

export interface SummonEntry {
  project: string
  source: string
  commit: string
  because: string[]
  roles: Record<string, string | true>
  state: string
  note?: string
  // bind_braindump_to_projects p1: braindumps the owner set on this project in this
  // installation, each with a note in the owner's words. `because` says why the
  // project is here; `bound` says what its agents are to follow. Each is given
  // whole to every run and authoring session of the project (server/context.ts).
  bound?: BoundItem[]
}
// braindump: the shape of a `because` item (cluster: prefix included). note: free text, may be empty.
export interface BoundItem { braindump: string; note: string }
export const MAX_BOUND_NOTE = 1000
export interface Summonplan {
  schema: string
  name: string
  intent: string
  // With a cluster catalog (cluster_building p1): the cluster catalog's URL; `grounds`
  // is then that catalog's commit the plan was written against.
  cluster?: string
  grounds: string
  // bind_braindump_to_projects p2: braindumps the owner bound to every project of the plan.
  // An entry's own binding of the same braindump replaces it for that project (boundFor).
  bound?: BoundItem[]
  entries: SummonEntry[]
}
// What one project of the plan is given by bindings: its entry's own, then each plan-wide
// binding whose braindump the entry does not bind itself. One item per braindump. A project
// outside the plan is given nothing.
export interface EffectiveBound extends BoundItem { from: 'entry' | 'plan' }
export function boundFor(plan: Pick<Summonplan, 'bound' | 'entries'> | null | undefined, project: string): EffectiveBound[] {
  const e = plan?.entries.find(x => x.project === project)
  if (!plan || !e) return []
  const out: EffectiveBound[] = []
  const seen = new Set<string>()
  for (const [list, from] of [[e.bound ?? [], 'entry'], [plan.bound ?? [], 'plan']] as const) for (const x of list) {
    if (seen.has(x.braindump)) continue
    seen.add(x.braindump)
    out.push({ ...x, from })
  }
  return out
}

// cluster_building p1: a ground in the cluster's catalog (the parent's, read by a
// child): cluster:braindumps/episodes/<path>/braindump.md.
export const CLUSTER_PREFIX = 'cluster:'
export const clusterPathOf = (because: string): string | null => because.startsWith(CLUSTER_PREFIX) ? because.slice(CLUSTER_PREFIX.length) : null

// `roles`: the core roles the project can fill, in a plan entry's shape (a summoner copies it into a plan).
export interface SharedProject { project: string; source: string; commit?: string; description: string; because: string[]; roles: Record<string, string | true> }
export interface ProjectsDoc { schema: string; owner: string; projects: SharedProject[] }

// A braindump as read: free Markdown. Its title is the first-level heading on
// its first line (lines of tags only and blank lines above it do not count),
// otherwise its identity.
export interface Braindump { id: string; path: string; title: string; text: string }
export function braindumpTitle(id: string, text: string): string {
  const m = /^#\s+(.+?)\s*#*\s*$/.exec(firstTextLine(text.split('\n')) ?? '')
  return m ? m[1] : id
}
// The first lines after the title, for listings. A first paragraph that is
// only a note in emphasis (`_…_` or `*…*`, as on a reconstructed braindump)
// is skipped when text follows it, so that a listing shows the braindump's
// own first words (user_catalog p5).
export function braindumpExcerpt(text: string, chars = 480): string {
  const lines = text.split('\n')
  const start = firstTextIndex(lines)
  let body = (start >= 0 ? lines.slice(/^#\s/.test(lines[start]) ? start + 1 : start) : lines).join('\n').trim()
  const para = /^[\s\S]*?(?=\n[ \t]*\n|$)/.exec(body)![0].trim()
  const inner = /^_(\S[\s\S]*\S|\S)_$/.exec(para)?.[1] ?? /^\*([^*\s][^*]*)\*$/.exec(para)?.[1]
  // One emphasis, not several: no closing mark inside it.
  if (inner !== undefined && !/\S_(?!\w)/.test(inner)) { const rest = body.slice(body.indexOf(para) + para.length).trim(); if (rest) body = rest }
  return body.length > chars ? `${body.slice(0, chars).trimEnd()}…` : body
}

// ---- reading plain data --------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
function text(raw: Record<string, unknown>, key: string, path: string, issues: ShapeIssue[]): string {
  const v = raw[key]
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  issues.push({ path: `${path}.${key}`, message: 'expected text' })
  return String(v)
}
function texts(raw: Record<string, unknown>, key: string, path: string, issues: ShapeIssue[]): string[] {
  const v = raw[key]
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) { issues.push({ path: `${path}.${key}`, message: 'expected a sequence' }); return [] }
  return v.flatMap((x, i) => typeof x === 'string' ? [x] : (issues.push({ path: `${path}.${key}[${i}]`, message: 'expected text' }), []))
}
const top = (raw: unknown, issues: ShapeIssue[]): Record<string, unknown> | null => {
  if (isRecord(raw)) return raw
  issues.push({ path: '$', message: raw === null || raw === undefined ? 'empty document' : 'top level must be a mapping' })
  return null
}

export function mycatalogFromData(raw: unknown): { catalog: CatalogDoc; issues: ShapeIssue[] } {
  const issues: ShapeIssue[] = []
  const r = top(raw, issues)
  if (!r) return { catalog: { schema: '', owner: '', title: '' }, issues }
  return { catalog: { schema: text(r, 'schema', '$', issues), owner: text(r, 'owner', '$', issues), title: text(r, 'title', '$', issues) }, issues }
}

export function summonplanFromData(raw: unknown): { plan: Summonplan; issues: ShapeIssue[] } {
  const issues: ShapeIssue[] = []
  const plan: Summonplan = { schema: '', name: '', intent: '', grounds: '', entries: [] }
  const r = top(raw, issues)
  if (!r) return { plan, issues }
  plan.schema = text(r, 'schema', '$', issues)
  plan.name = text(r, 'name', '$', issues)
  plan.intent = text(r, 'intent', '$', issues)
  plan.grounds = text(r, 'grounds', '$', issues)
  if (r.cluster !== undefined && r.cluster !== null) plan.cluster = text(r, 'cluster', '$', issues)
  const planBound = boundFrom(r, '$', issues)
  if (planBound) plan.bound = planBound
  const entries = r.entries === undefined || r.entries === null ? [] : Array.isArray(r.entries) ? r.entries : (issues.push({ path: '$.entries', message: 'expected a sequence' }), [])
  entries.forEach((e, i) => {
    const p = `$.entries[${i}]`
    if (!isRecord(e)) { issues.push({ path: p, message: 'expected a mapping' }); return }
    const roles = rolesFrom(e, p, issues)
    const bound = boundFrom(e, p, issues)
    plan.entries.push({
      project: text(e, 'project', p, issues), source: text(e, 'source', p, issues), commit: text(e, 'commit', p, issues),
      because: texts(e, 'because', p, issues), roles, state: text(e, 'state', p, issues),
      ...(e.note !== undefined && e.note !== null ? { note: text(e, 'note', p, issues) } : {}),
      ...(bound ? { bound } : {}),
    })
  })
  return { plan, issues }
}

function boundFrom(e: Record<string, unknown>, p: string, issues: ShapeIssue[]): BoundItem[] | null {
  if (e.bound === undefined || e.bound === null) return null
  if (!Array.isArray(e.bound)) { issues.push({ path: `${p}.bound`, message: 'expected a sequence of {braindump, note}' }); return null }
  const out: BoundItem[] = []
  e.bound.forEach((x, k) => {
    const at = `${p}.bound[${k}]`
    if (!isRecord(x)) { issues.push({ path: at, message: 'expected a mapping {braindump, note}' }); return }
    out.push({ braindump: text(x, 'braindump', at, issues), note: text(x, 'note', at, issues) })
  })
  return out
}

function rolesFrom(e: Record<string, unknown>, p: string, issues: ShapeIssue[]): Record<string, string | true> {
  const roles: Record<string, string | true> = {}
  if (e.roles !== undefined && e.roles !== null) {
    if (!isRecord(e.roles)) issues.push({ path: `${p}.roles`, message: 'expected a mapping {<role>: <workflow> | true}' })
    else for (const [k, v] of Object.entries(e.roles)) {
      if (typeof v === 'string' || v === true) roles[k] = v
      else issues.push({ path: `${p}.roles.${k}`, message: 'expected a workflow id or true' })
    }
  }
  return roles
}

export function projectsFromData(raw: unknown): { projects: ProjectsDoc; issues: ShapeIssue[] } {
  const issues: ShapeIssue[] = []
  const doc: ProjectsDoc = { schema: '', owner: '', projects: [] }
  const r = top(raw, issues)
  if (!r) return { projects: doc, issues }
  doc.schema = text(r, 'schema', '$', issues)
  doc.owner = text(r, 'owner', '$', issues)
  const ps = r.projects === undefined || r.projects === null ? [] : Array.isArray(r.projects) ? r.projects : (issues.push({ path: '$.projects', message: 'expected a sequence' }), [])
  ps.forEach((e, i) => {
    const p = `$.projects[${i}]`
    if (!isRecord(e)) { issues.push({ path: p, message: 'expected a mapping' }); return }
    const commit = text(e, 'commit', p, issues)
    doc.projects.push({ project: text(e, 'project', p, issues), source: text(e, 'source', p, issues), description: text(e, 'description', p, issues), because: texts(e, 'because', p, issues), roles: rolesFrom(e, p, issues), ...(commit ? { commit } : {}) })
  })
  return { projects: doc, issues }
}

// ---- validation ------------------------------------------------------------------

const err = (code: string, message: string, field?: string): Issue => ({ severity: 'error', code, message, ...(field ? { field } : {}) })
const warn = (code: string, message: string, field?: string): Issue => ({ severity: 'warning', code, message, ...(field ? { field } : {}) })

// What the repository offers to resolve references against.
// cluster: paths present in the cluster's catalog (cluster_building p1); null: this
// installation reads no cluster catalog, so a cluster: ground is refused; absent: not checked.
// clusterUrl: the cluster catalog this installation reads (a plan naming another is warned).
export interface CatalogRefs { braindumps?: string[] /* paths present, e.g. braindumps/episodes/x/braindump.md */; cluster?: string[] | null; clusterUrl?: string }

export function validateMycatalog(m: CatalogDoc): Issue[] {
  const issues: Issue[] = []
  if (m.schema !== MYCATALOG_SCHEMA) issues.push(err('schema', m.schema ? `Unsupported schema "${m.schema}"; expected ${MYCATALOG_SCHEMA}.` : `Missing schema; expected ${MYCATALOG_SCHEMA}.`, 'schema'))
  if (!m.owner.trim()) issues.push(err('owner-missing', 'owner (the user this catalog belongs to) is missing.', 'owner'))
  if (!m.title.trim()) issues.push(warn('title-missing', 'title is empty.', 'title'))
  return issues
}

export const sameGitUrl = (a: string, b: string) => { const n = (u: string) => u.trim().replace(/\/\/[^@/]+@/, '//').replace(/\/+$/, '').replace(/\.git$/, ''); return n(a) === n(b) }

// A source is any Git URL: http(s), ssh, git, scp-like or a local path.
const looksLikeGitUrl = (s: string) => /^(https?|ssh|git|file):\/\/\S+$/.test(s) || /^[\w.-]+@[\w.-]+:\S+$/.test(s) || /^\/\S+$/.test(s)

// key: the list checked, `because` or `bound` (the same item shape; the codes are <key>-path, …).
function becauseIssues(because: string[], at: string, ctx: CatalogRefs, key: 'because' | 'bound' = 'because'): Issue[] {
  const issues: Issue[] = []
  because.forEach(b => {
    const cp = clusterPathOf(b)
    if (cp !== null) {
      if (braindumpIdOfPath(cp) === null) issues.push(err(`${key}-path`, `${at}: ${key} "${b}" is not ${CLUSTER_PREFIX}${EPISODES_DIR}/<path>/${BRAINDUMP_FILE}.`, key))
      else if (ctx.cluster === null) issues.push(err(`${key}-cluster`, `${at}: ${key} "${b}" names the cluster's catalog, and this installation reads none (agdev core catalog cluster use <url>).`, key))
      else if (ctx.cluster && !ctx.cluster.includes(cp)) issues.push(err(`${key}-missing`, `${at}: ${key} "${b}" does not exist in the cluster's catalog.`, key))
      return
    }
    if (braindumpIdOfPath(b) === null) issues.push(err(`${key}-path`, `${at}: ${key} "${b}" is not ${EPISODES_DIR}/<path>/${BRAINDUMP_FILE}.`, key))
    else if (ctx.braindumps && !ctx.braindumps.includes(b)) issues.push(err(`${key}-missing`, `${at}: ${key} "${b}" does not exist in the catalog.`, key))
  })
  if (new Set(because).size !== because.length) issues.push(warn('because-duplicate', `${at}: because lists a braindump twice.`, key))
  return issues
}

export function validateSummonplan(p: Summonplan, ctx: CatalogRefs = {}, fileName?: string): Issue[] {
  const issues: Issue[] = []
  if (p.schema !== SUMMONPLAN_SCHEMA) issues.push(err('schema', p.schema ? `Unsupported schema "${p.schema}"; expected ${SUMMONPLAN_SCHEMA}.` : `Missing schema; expected ${SUMMONPLAN_SCHEMA}.`, 'schema'))
  if (!PLAN_NAME_PATTERN.test(p.name)) issues.push(err('name-invalid', `name "${p.name}" must match ${PLAN_NAME_PATTERN.source}.`, 'name'))
  else if (fileName && fileName !== p.name) issues.push(err('name-file', `name "${p.name}" differs from its file name "${fileName}".`, 'name'))
  if (!p.intent.trim()) issues.push(warn('intent-missing', 'intent is empty.', 'intent'))
  const clusterGrounds = (p.bound ?? []).some(x => clusterPathOf(x.braindump) !== null) || p.entries.some(e => [...e.because, ...(e.bound ?? []).map(x => x.braindump)].some(b => clusterPathOf(b) !== null))
  if (clusterGrounds && !p.cluster?.trim()) issues.push(err('cluster-missing', `a because or a bound names the cluster's catalog (${CLUSTER_PREFIX}…): the plan says which with cluster: <url>, and grounds is that catalog's commit.`, 'cluster'))
  else if (p.cluster && ctx.clusterUrl !== undefined && !sameGitUrl(p.cluster, ctx.clusterUrl)) issues.push(warn('cluster-other', `cluster "${p.cluster}" is not the cluster catalog this installation reads (${ctx.clusterUrl || 'none'}).`, 'cluster'))
  if (!p.grounds) issues.push(warn('grounds-missing', 'grounds (the catalog commit the plan was written against) is missing.', 'grounds'))
  else if (!COMMIT_PATTERN.test(p.grounds)) issues.push(err('grounds-shape', `grounds "${p.grounds}" is not a full commit id.`, 'grounds'))
  if (p.bound) {
    issues.push(...becauseIssues(p.bound.map(x => x.braindump), 'the plan', ctx, 'bound'))
    for (const x of p.bound) if (x.note.length > MAX_BOUND_NOTE) issues.push(err('bound-note', `the plan: the note of bound "${x.braindump}" is longer than ${MAX_BOUND_NOTE} characters.`, 'bound'))
  }
  const seen = new Set<string>()
  const filled = new Map<string, string>()
  p.entries.forEach((e, i) => {
    const at = e.project ? `entry "${e.project}"` : `entries[${i}]`
    if (!e.project) issues.push(err('project-missing', `${at}: project is missing.`, 'project'))
    else if (!ID_PATTERN.test(e.project)) issues.push(err('project-invalid', `${at}: project must match ${ID_PATTERN.source}.`, 'project'))
    else if (seen.has(e.project)) issues.push(err('project-duplicate', `${at}: the project is listed twice.`, 'project'))
    seen.add(e.project)
    if (!e.source) issues.push(err('source-missing', `${at}: source (a Git URL) is missing.`, 'source'))
    else if (!looksLikeGitUrl(e.source)) issues.push(err('source-shape', `${at}: source "${e.source}" is not a Git URL.`, 'source'))
    if (!(ENTRY_STATES as readonly string[]).includes(e.state)) issues.push(err('state', `${at}: state "${e.state}" is not one of ${ENTRY_STATES.join(', ')}.`, 'state'))
    if (!e.commit) issues.push((e.state === 'adopted' ? warn : err)('commit-missing', `${at}: commit is missing; ${e.state === 'adopted' ? 'an adopted entry still says which revision was described' : 'apply needs an exact revision'}.`, 'commit'))
    else if (!COMMIT_PATTERN.test(e.commit)) issues.push(err('commit-shape', `${at}: commit "${e.commit}" is not a full commit id.`, 'commit'))
    issues.push(...becauseIssues(e.because, at, ctx))
    if (e.bound) {
      issues.push(...becauseIssues(e.bound.map(x => x.braindump), at, ctx, 'bound'))
      for (const x of e.bound) if (x.note.length > MAX_BOUND_NOTE) issues.push(err('bound-note', `${at}: the note of bound "${x.braindump}" is longer than ${MAX_BOUND_NOTE} characters.`, 'bound'))
    }
    issues.push(...roleIssues(e.roles, at))
    for (const role of Object.keys(e.roles)) {
      if (!(role in ROLES)) continue
      const other = filled.get(role)
      if (other) issues.push(err('role-twice', `${at}: role "${role}" is already filled by "${other}".`, 'roles'))
      else filled.set(role, e.project)
    }
  })
  return issues
}

// The shape of each role value; filling a role twice is the plan's concern (projects.yaml may offer alternatives).
function roleIssues(roles: Record<string, string | true>, at: string): Issue[] {
  const issues: Issue[] = []
  for (const [role, v] of Object.entries(roles)) {
    const def = (ROLES as Record<string, { kind: string }>)[role]
    if (!def) { issues.push(err('role-unknown', `${at}: role "${role}" is not known (${ROLE_NAMES.join(', ')}).`, 'roles')); continue }
    if (def.kind === 'workflow' && (typeof v !== 'string' || !ID_PATTERN.test(v))) issues.push(err('role-value', `${at}: role "${role}" names the workflow that fills it.`, 'roles'))
    if (def.kind === 'project' && v !== true) issues.push(err('role-value', `${at}: role "${role}" is filled by the project as a whole: write true.`, 'roles'))
  }
  return issues
}

export function validateProjects(c: ProjectsDoc, ctx: CatalogRefs = {}): Issue[] {
  const issues: Issue[] = []
  if (c.schema !== PROJECTS_SCHEMA) issues.push(err('schema', c.schema ? `Unsupported schema "${c.schema}"; expected ${PROJECTS_SCHEMA}.` : `Missing schema; expected ${PROJECTS_SCHEMA}.`, 'schema'))
  if (!c.owner.trim()) issues.push(err('owner-missing', 'owner is missing.', 'owner'))
  const seen = new Set<string>()
  c.projects.forEach((e, i) => {
    const at = e.project ? `project "${e.project}"` : `projects[${i}]`
    if (!ID_PATTERN.test(e.project)) issues.push(err('project-invalid', `${at}: project must match ${ID_PATTERN.source}.`, 'project'))
    else if (seen.has(e.project)) issues.push(err('project-duplicate', `${at}: listed twice.`, 'project'))
    seen.add(e.project)
    if (!looksLikeGitUrl(e.source)) issues.push(err('source-shape', `${at}: source "${e.source}" is not a Git URL.`, 'source'))
    if (e.commit && !COMMIT_PATTERN.test(e.commit)) issues.push(err('commit-shape', `${at}: commit "${e.commit}" is not a full commit id.`, 'commit'))
    if (!e.description.trim()) issues.push(warn('description-missing', `${at}: description is empty.`, 'description'))
    issues.push(...becauseIssues(e.because, at, ctx))
    issues.push(...roleIssues(e.roles, at))
  })
  return issues
}

// ---- the published part (user_catalog p2) -------------------------------------------

// What publication/github.toml (agdev.publication.v1, docs/external-publication.md)
// selects from the source: [[file]] from = "source:<path>" and [[tree]] from =
// "source:<dir>" minus its exclude globs. Only those keys are read here; the
// publication tool is the authority on the contract.
export interface PublicationSelection { destination: string; files: { public: string; from: string }[]; trees: { public: string; from: string; exclude: string[] }[]; allows: { file: string; found: string; why: string }[] }

export function readPublicationContract(text: string): PublicationSelection {
  const out: PublicationSelection = { destination: '', files: [], trees: [], allows: [] }
  let cur: Record<string, unknown> | null = null
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    const table = /^\[\[?([A-Za-z0-9_.-]+)\]?\]/.exec(line)
    if (table) {
      cur = {}
      if (line.startsWith('[[file]]')) out.files.push(cur as never)
      else if (line.startsWith('[[tree]]')) out.trees.push(Object.assign(cur, { exclude: [] }) as never)
      else if (line.startsWith('[[allow]]')) out.allows.push(cur as never)
      continue
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line)
    if (!kv) continue
    let value = kv[2]
    // An array may span lines: read to its closing bracket.
    if (value.startsWith('[')) while (!/\]\s*(#.*)?$/.test(value) && i + 1 < lines.length) value += ` ${lines[++i].trim()}`
    const strings = [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map(m => m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2])
    const v: unknown = value.startsWith('[') ? strings : strings[0] ?? ''
    if (cur) cur[kv[1]] = v
    else if (kv[1] === 'destination' && typeof v === 'string') out.destination = v
  }
  const src = (from: unknown) => typeof from === 'string' && from.startsWith('source:') ? from.slice(7).replace(/^\/+|\/+$/g, '') : null
  return {
    destination: out.destination,
    files: out.files.flatMap(f => src(f.from) !== null && typeof f.public === 'string' ? [{ public: f.public, from: src(f.from)! }] : []),
    trees: out.trees.flatMap(t => src(t.from) !== null ? [{ public: typeof t.public === 'string' ? t.public.replace(/^\.?\/+|\/+$/g, '').replace(/^\.$/, '') : '', from: src(t.from)!, exclude: Array.isArray(t.exclude) ? t.exclude.filter((x): x is string => typeof x === 'string') : [] }] : []),
    allows: out.allows.flatMap(a => typeof a.file === 'string' && typeof a.found === 'string' ? [{ file: a.file, found: a.found, why: typeof a.why === 'string' ? a.why : '' }] : []),
  }
}

// A glob as the publication tool reads it: `*` crosses "/"; a glob that
// matches a directory excludes everything below it.
const globRe = (g: string) => new RegExp(`^${g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
// fnmatch as the publication tool matches an [[allow]]'s file glob.
export const globMatch = (path: string, glob: string) => globRe(glob).test(path)
const excluded = (rel: string, patterns: string[]) => patterns.some(p => globRe(p).test(rel) || globRe(`${p.replace(/\/+$/, '')}/*`).test(rel))

// The public path of each source path the contract selects (source path → public path).
export function publishedPaths(sel: PublicationSelection, sourcePaths: string[]): Map<string, string> {
  const out = new Map<string, string>()
  const present = new Set(sourcePaths)
  for (const f of sel.files) if (present.has(f.from)) out.set(f.from, f.public)
  for (const t of sel.trees) for (const p of sourcePaths) {
    if (t.from && !p.startsWith(`${t.from}/`)) continue
    if (p === '.gitmodules' || p.startsWith('publication/')) continue
    const rel = t.from ? p.slice(t.from.length + 1) : p
    if (!excluded(rel, t.exclude)) out.set(p, t.public ? `${t.public}/${rel}` : rel)
  }
  return out
}
