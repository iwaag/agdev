// The browser contract for server/nodeExamples.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.
import { type ExternalAdoption, type TemplateContent, contentDiff } from '../nodeCatalog.ts'

export interface PublicExample { path: string; template: string; revision: number; content: TemplateContent; cited?: { braindump: string; passage: string }[] }

export interface ExampleView extends Partial<PublicExample> {
  path: string
  problem?: string // the file is not a valid example: nothing can be adopted from it
  state?: 'new' | 'same' | 'collision' | 'retired' | 'adopted' | 'upstream-changed' | 'skipped'
  words?: string // the state for people
  proposedId?: string
  local?: { id: string; revision: number; content: TemplateContent; adoptedFrom?: ExternalAdoption }
  diff?: ReturnType<typeof contentDiff> // from the local template (or nothing) to the example
  needs?: string[] // references that need a local choice
}
