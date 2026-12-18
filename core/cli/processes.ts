// `agdev core exec processes` (fixes/stall p4): every worker's last Godot inventory,
// as its heartbeat carried it (`facts.godot`, agautolab/godotps.py). Read-only: an
// entry is evidence about a process, never a reason or a handle to stop it.
// A host that sent no inventory, or no heartbeat for a while, is "unavailable" —
// never an empty list.

import { projectWorker, STALE_SECONDS, type RepairRow } from '../server/managed.ts'

interface GodotProcess { pid: number; started: string | null; class: 'attempt' | 'service' | 'possible' | 'external'; evidence: string; attempt?: string; run?: string; service?: string; [k: string]: unknown }
interface GodotReport { at?: string; host?: string; status?: string; detail?: string; processes?: GodotProcess[] }
type ManagedReport = import('../server/managed.ts').ManagedFactsLike
interface WorkerRow { id: string; label?: string | null; ageSeconds?: number | null; facts?: { godot?: GodotReport; managed?: ManagedReport } | null }

// fixes/stall p5/p6: each worker's managed processes as its last inspection saw them — the same projection as the
// observation's `managedProcesses` (server/managed.ts): evidence (`ok`, `stale`, `unavailable`, `unsupported`,
// `incomplete`; never an empty list for a worker that cannot say), the inspection's own time and generation,
// and per instance its launch, revision, lifetime, stop obligation, ownership, work, cleanup and repair receipt.
function managedView(w: WorkerRow, repairs?: RepairRow[]) {
  const v = projectWorker(w as never, { repairs })
  return { status: v.evidence === 'ok' ? 'ok' : v.evidence, ...(v.why ? { note: v.why } : {}), ...v }
}

export function processesView(workers: WorkerRow[], only?: string, repairs?: RepairRow[]): unknown {
  const rows = workers.filter(w => !only || w.id === only).map(w => {
    const g = w.facts?.godot
    const age = typeof w.ageSeconds === 'number' ? Math.round(w.ageSeconds) : null
    const base = { worker: w.id, label: w.label ?? null, heartbeatAgeSeconds: age, managed: managedView(w, repairs) }
    if (!g) return { ...base, status: 'unavailable', note: 'this worker reports no Godot inventory (its release predates fixes/stall p4, or it has not reported yet)' }
    if (age === null || age > STALE_SECONDS) return { ...base, status: 'unavailable', note: `no heartbeat for ${age ?? '?'} s: the last inventory (${g.at}) is shown but may be out of date`, observedAt: g.at ?? null, host: g.host ?? null, processes: g.processes ?? [] }
    if (g.status !== 'ok') return { ...base, status: 'unavailable', note: g.detail ?? 'the worker could not read its process table', observedAt: g.at ?? null, host: g.host ?? null }
    const procs = g.processes ?? []
    const count = (c: string) => procs.filter(p => p.class === c).length
    return { ...base, status: 'ok', observedAt: g.at ?? null, host: g.host ?? null, summary: procs.length ? `${procs.length} Godot: ${count('attempt')} attempt, ${count('service')} service, ${count('possible')} possible, ${count('external')} external` : 'no Godot process', processes: procs }
  })
  return {
    workers: rows,
    classes: {
      attempt: 'descends from the harness of an attempt the worker holds now (verified)',
      service: 'descends from a project service process (verified)',
      possible: 'works in a run copy or service checkout without a live attempt/service ancestor: an association, not proof',
      external: "no such evidence: the person's own window, another tool, or unknown",
    },
    note: 'Read-only. None of this authorizes stopping a process: stop only what you started, by the handle you hold (agdev core process stop <mp-id> for a managed one). Your own child now: ps -p <pid>. The whole host: this command (up to 30 s behind), or on the host: python -m agautolab.godotps. A managed instance\'s cleanup obligation and the one repair it allows: agdev core process inspect <worker> <mp-id>.',
  }
}
