// The browser contract for server/catalogCluster.ts: the response types a page reads, moved out of the
// server module (purify_agdev p1). The server module re-exports them.

// ---- the cluster's projects, on the installation whose catalog it is (cluster_building p2) ----
//
// A collecting installation (cluster.json directory.collect) knows what its
// members advertise (server/cluster.ts, `projects`). A member's project whose
// `because` names `cluster:<path>` and whose advertised `cluster` URL is this
// installation's catalog is a project made from that braindump elsewhere in
// the cluster. The parent copies nothing: these are the member's words, with
// the directory's freshness.
export interface ClusterProject {
  instance: string; installation: string | null; project: string; name: string | null; intent: string; state: string
  because: string[]; head: string | null; repository: string | null; workflows: string[]
  fresh: boolean; fetched: string | null
  links: { project: string | null; conversations: string | null; catalog: string | null }
}
