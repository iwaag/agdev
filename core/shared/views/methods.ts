// The browser contract for server/methods.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.

export interface MethodEntry {
  ref: string; title: string; about: string; scope: string; session?: string; scopeText: string; executable: boolean
  sentences: string[]; problems: string[]; builtin: boolean
  source?: { project: string; path: string; commit: string; sha256: string; url?: string } // url (doer p2): the method's folder on Gitea at that commit
  guide?: string
  users: { project: string; workflow: string; chosen: 'workflow' | 'default' }[]
}

export interface MethodsView {
  role: { name: string; holder: string | null }
  default: { value: string; problem?: string; file: boolean }
  fixed: string[]
  methods: MethodEntry[]
  problems: string[] // workflows that cannot be run as written (a method that cannot be read, a reserved workflow)
  observed: string
}
