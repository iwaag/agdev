// What a workflow's author expects of a node's result (improve_wfnode p1,
// docs/contract.md *Expectations*), and how a result is said to meet it.
// Shared by the service, the CLI and the browser; it touches no files. A key
// states an intent: it provisions nothing, proves nothing and permits nothing.
// Hosts, credentials and storage endpoints remain environment facts.
export const EXPECTATION_STRENGTHS = ['preferred', 'required'] as const
export type ExpectationStrength = typeof EXPECTATION_STRENGTHS[number]
export const STRENGTH_MEANING: Record<ExpectationStrength, string> = {
  preferred: 'Prioritize this; when you choose differently, say so and report what you actually delivered.',
  required: 'A condition of a satisfactory result: when it is not met it stays visible as unmet, even after the available work is finished.',
}
// `about` separates how the result is used, who receives it and how it travels;
// entries are cumulative, so browser and native can both be asked for. `control`
// (use_braindump_more p3) says how the node itself is performed, not what its result
// is: only WFE's own keys are control keys. `descriptive` (use_braindump_more p4): a
// key the owner defined by adoption; it carries its meaning and note and nothing
// executes it.
export const KEY_ABOUT = ['use', 'audience', 'delivery', 'control', 'descriptive'] as const
export type KeyAbout = typeof KEY_ABOUT[number]
export interface ExpectationKey { label: string; about: KeyAbout | string; meaning: string; revision?: number }
export type Vocabulary = Record<string, ExpectationKey>

// The documented keys as WFE defines them. A catalog may adopt other wording for
// them (use_braindump_more p4, docs/node-catalog.md *Tags*): `wording` is what that
// replaces. A control key's `contract` is WFE's execution contract and is never
// replaced: the effective meaning is the wording, then the contract.
interface BuiltinKey { label: string; about: KeyAbout; wording: string; contract?: string }
const BUILTIN: Record<string, BuiltinKey> = {
  webbrowser: { label: 'Browser', about: 'use', wording: 'The person can open and check the result in a web browser.' },
  native: { label: 'Native', about: 'use', wording: 'The person can launch and try the result natively on their review PC, which is not implied to be the machine executing this run.' },
  project: { label: 'Project', about: 'audience', wording: 'The result is shared with another project, in a form that project can use.' },
  human: { label: 'Human', about: 'audience', wording: 'The result is shared with a person, in a form they can receive and read.' },
  nfs: { label: 'NFS', about: 'delivery', wording: 'The result is delivered through an NFS share.' },
  s3: { label: 'S3', about: 'delivery', wording: 'The result is delivered through S3-compatible storage such as MinIO.' },
  conditional: {
    label: 'Conditional', about: 'control',
    wording: 'Whether this node\'s work is done depends on the condition named in this expectation\'s note (decided in the plan or just before the node runs).',
    contract: 'Check the condition first. When it holds, do the work as the node says. When it does not, do not do the work: complete the node with an outcome that begins "Skipped:" and gives the condition checked, the evidence read and why it does not hold, so that the nodes after it proceed. Never cancel or fail the node for that. Say which case it was with agdev core run expectation (met, with the case and its evidence as the note).',
  },
}
export const BUILTIN_KEYS = Object.keys(BUILTIN)
export const isBuiltinKey = (k: string) => k in BUILTIN
export const builtinAbout = (k: string): KeyAbout | undefined => BUILTIN[k]?.about
export const builtinWording = (k: string): string | undefined => BUILTIN[k]?.wording
export const controlContract = (k: string): string | undefined => BUILTIN[k]?.contract

// A tag definition the owner adopted (docs/node-catalog.md *Tags*): its wording and
// revision, portable (a child, a run snapshot); the catalog adds its grounds.
export interface TagDefinition { key: string; revision: number; label: string; about: string; meaning: string; updated: string; by: string }
export type TagContent = Pick<TagDefinition, 'label' | 'about' | 'meaning'>

// The effective vocabulary: WFE's keys at their default wording (revision 0),
// overlaid by the adopted definitions. A documented key keeps its `about`, and a
// control key keeps its contract after the adopted wording.
export function vocabularyOf(tags: readonly Pick<TagDefinition, 'key' | 'revision' | 'label' | 'about' | 'meaning'>[] = []): Vocabulary {
  const out: Vocabulary = {}
  for (const [k, b] of Object.entries(BUILTIN)) out[k] = { label: b.label, about: b.about, meaning: b.contract ? `${b.wording} ${b.contract}` : b.wording, revision: 0 }
  for (const t of tags) {
    const b = BUILTIN[t.key]
    out[t.key] = { label: t.label, about: b ? b.about : t.about, meaning: b?.contract ? `${t.meaning.trim()} ${b.contract}` : t.meaning.trim(), revision: t.revision }
  }
  return out
}
// The default vocabulary: what a run without adopted definitions is given.
export const EXPECTATION_KEYS: Vocabulary = vocabularyOf()

// Problems with a tag definition's content; empty when it is valid. A new key is
// descriptive or one of the result kinds, never control: only WFE's keys act.
export function tagProblems(key: string, t: Partial<TagContent>): string[] {
  const out: string[] = []
  if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(key)) out.push(`tag key "${key}" must be lowercase: a-z 0-9 - _ . (at most 64)`)
  if (typeof t.label !== 'string' || !t.label.trim()) out.push('label is required: the short name the editor shows')
  if (typeof t.meaning !== 'string' || !t.meaning.trim()) out.push('meaning is required: what a node carrying this tag means')
  const b = BUILTIN[key]
  if (b && t.about !== undefined && t.about !== b.about) out.push(`"${key}" is WFE's ${b.about} key; its kind stays ${b.about}`)
  if (!b) {
    if (t.about === 'control') out.push('a tag defined in the catalog cannot be a control key: only WFE\'s own keys (conditional) change how a node is performed')
    else if (!(KEY_ABOUT as readonly string[]).includes(String(t.about))) out.push(`about must be one of ${KEY_ABOUT.filter(a => a !== 'control').join(', ')}`)
  }
  return out
}
export const tagContentOf = (key: string, t: TagContent): TagContent => ({ label: t.label.trim(), about: BUILTIN[key]?.about ?? t.about, meaning: t.meaning.trim() })

export const strengthOf = (x: { strength?: string }): string => x.strength ?? 'preferred'
