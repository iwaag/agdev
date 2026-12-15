// The browser contract for shared/peers.ts: the part of the installation-to-installation protocol a
// page reads (purify_agdev p1). shared/peers.ts uses Node and stays with the core; it re-exports this.

// The lifecycle-owned status record of an installation, as sampled.
export interface InstallationSample {
  instance: string; at: string; release: { active: string | null }; serving: { release: string | null; instance: string | null } | null
  services: Record<string, 'running' | 'stopped' | 'unknown'>; draining: boolean; update: { id: string; state: string; since: string } | null; tool: string | null
}
