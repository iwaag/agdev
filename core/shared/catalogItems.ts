// The Catalog's items one by one (ensure_notification p2, docs/person-requests.md *Catalog*): the browser and
// service contract shared by server/catalogItems.ts, the person's requests and the Catalog page.
//
// Every item has a native identity (`ref`) that names exactly what a decision would bind to: the reading and item
// number, the suggestion and number, the proposal, the guidance record and version, the ask and action. An item is
// optional by default. It becomes a request to the person only when a producer bound it as required
// (`agdev core person request require`), and that request's ID is `catalog:<ref>`. A publisher question is a run
// question: its Catalog card is the same request as the run's (`question:<uid>/<q>`), never a second one.
//
// Pure.

export const CATALOG_READERS = ['nodes', 'workflows', 'tags', 'guidance', 'links', 'asks', 'publication', 'publisher'] as const
export type CatalogReader = typeof CATALOG_READERS[number]
export type CatalogItemKind = 'node' | 'workflow' | 'tag' | 'guidance' | 'link' | 'disclosure' | 'licence' | 'ask' | 'publication' | 'publisher'

export interface CatalogItem {
  ref: string                 // native identity, e.g. links/ls-…#3, nodes/nr-…#1, tags/tp-…, guidance/g4@v2, ask/a-…#1
  reader: CatalogReader
  kind: CatalogItemKind
  title: string               // safe summary: no braindump excerpt
  braindump?: string
  revision: string | null     // what a decision binds to (suggestion head, braindump commit, version)
  stale: string | null        // why it can no longer be decided as shown (goes back to its producer)
  by: string | null
  at: string | null
  fact?: boolean              // information only (a changed public list): never a request
  question?: { id: string; uid: string; workspace: string; workflow: string; run: string; version: string | null; digest?: string; event?: number } // publisher: the run question that owns it (fixes/stall p3: its binding's digest and event)
}
export interface CatalogReaderStatus { state: 'ok' | 'failed' | 'unconfigured'; error: string | null; items: number }
export interface CatalogItemsView { at: string; head: string | null; items: CatalogItem[]; readers: Record<CatalogReader, CatalogReaderStatus> }

const REF = /^(nodes|workflows)\/[A-Za-z0-9._-]+#\d+$|^(links|disclosure)\/[A-Za-z0-9._-]+#\d+$|^licence\/[A-Za-z0-9._-]+$|^tags\/[A-Za-z0-9._-]+$|^guidance\/[A-Za-z0-9._-]+@v\d+$|^ask\/[A-Za-z0-9._-]+#\d+$/
// A ref a producer may require: every item kind except a fact and a publisher question (those have their own owners).
export function requirableRef(ref: string): boolean { return REF.test(ref) }
export const readerOfRef = (ref: string): CatalogReader => {
  const head = ref.split('/')[0]
  return head === 'disclosure' || head === 'licence' ? 'links' : head === 'ask' ? 'asks' : head as CatalogReader
}
export const catalogRequestId = (ref: string) => `catalog:${ref}`
export const catalogItemHref = (ref: string) => `#/catalog?item=${encodeURIComponent(ref)}`
