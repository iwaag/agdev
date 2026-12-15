// A worker's follower state (double_layer_network p3, `agdevctl worker-host follow`), as the
// heartbeat carries it and the views show it (Home, GET /api/workers, `agdev core exec workers`).
//
// agdev_core_redesign p10: a failure is reported by an allowlisted stage, an error class and an exit
// status, never by the text of the error. A git invocation's text can hold its authentication
// header, and an older follower sent exactly that. The worker's CLI sends only these fields, and the
// coordinator rebuilds the record from them when it receives a heartbeat and again when it shows an
// earlier one, so a reason an old worker still sends is never stored or shown.

export type WorkerUpdateState = 'building' | 'waiting' | 'failed' | 'pinned'
export type WorkerUpdateStage = 'coordinator' | 'fetch' | 'resolve' | 'build' | 'switch'
export interface WorkerUpdate {
  state: WorkerUpdateState; target: string; since: string; checked?: string; drain?: boolean; attempts?: string[]
  // A failure: where it happened, the class of the error and the exit status of the command, if any.
  stage?: WorkerUpdateStage; error?: string; exit?: number | null
  // Composed from the fields above (or from a commit for `pinned`), never copied from the worker.
  reason?: string
}

const STATES = new Set<WorkerUpdateState>(['building', 'waiting', 'failed', 'pinned'])
const STAGES = new Set<WorkerUpdateStage>(['coordinator', 'fetch', 'resolve', 'build', 'switch'])
const COMMIT = /^[0-9a-f]{7,64}$/
const TIME = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z?$/
const ERROR_CLASS = /^[A-Z][A-Za-z0-9]{0,47}$/
const ATTEMPT = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

const NEXT: Record<WorkerUpdateStage, string> = {
  coordinator: 'the coordinator\'s release could not be read; check the network',
  fetch: 'the worker cannot fetch the coordinator\'s source; on its host: agdevctl worker-host check (source address and Gitea token)',
  resolve: 'the release resolved to another commit; on its host: agdevctl worker-host update',
  build: 'the release did not build; its build log is under .local/worker/ on the worker host',
  switch: 'the switch to the built release failed; on its host: agdevctl worker-host status',
}

export function failureReason(stage: WorkerUpdateStage | undefined, error: string | undefined, exit: number | null | undefined): string {
  const what = [error, typeof exit === 'number' ? `exit ${exit}` : ''].filter(Boolean).join(', ')
  return stage ? `${stage} failed${what ? ` (${what})` : ''}: ${NEXT[stage]}` : `failed${what ? ` (${what})` : ''}; details are kept on the worker host`
}

// What an older follower's text still tells safely: the error class at its start and git's exit status.
function legacy(reason: string): { stage?: WorkerUpdateStage; error?: string; exit?: number } {
  const error = /^([A-Z][A-Za-z0-9]{0,47}):/.exec(reason)?.[1]
  const exit = /exit(?:ed| status)? (\d{1,3})\b/.exec(reason)?.[1]
  const stage = /\bfetch\b|\bclone\b|ls-remote/.test(reason) ? 'fetch' : /^switch:/.test(reason) ? 'switch' : /resolved to/.test(reason) ? 'resolve' : undefined
  return { ...(stage ? { stage } : {}), ...(error ? { error } : {}), ...(exit ? { exit: Number(exit) } : {}) }
}

export function safeWorkerUpdate(raw: unknown): WorkerUpdate | null {
  if (!raw || typeof raw !== 'object') return null
  const u = raw as Record<string, unknown>
  const state = STATES.has(u.state as WorkerUpdateState) ? u.state as WorkerUpdateState : null
  if (!state) return null
  const target = typeof u.target === 'string' && COMMIT.test(u.target) ? u.target : ''
  const out: WorkerUpdate = { state, target, since: typeof u.since === 'string' && TIME.test(u.since) ? u.since : '' }
  if (typeof u.checked === 'string' && TIME.test(u.checked)) out.checked = u.checked
  if (typeof u.drain === 'boolean') out.drain = u.drain
  if (Array.isArray(u.attempts)) out.attempts = u.attempts.filter((a): a is string => typeof a === 'string' && ATTEMPT.test(a)).slice(0, 32)
  if (state === 'failed') {
    const old = typeof u.reason === 'string' && u.stage === undefined ? legacy(u.reason) : {}
    const stage = STAGES.has(u.stage as WorkerUpdateStage) ? u.stage as WorkerUpdateStage : old.stage
    const error = typeof u.error === 'string' && ERROR_CLASS.test(u.error) ? u.error : old.error
    const exit = typeof u.exit === 'number' && Number.isInteger(u.exit) && u.exit >= -255 && u.exit <= 255 ? u.exit : old.exit ?? null
    if (stage) out.stage = stage
    if (error) out.error = error
    out.exit = exit
    out.reason = failureReason(stage, error, exit)
  } else if (state === 'pinned') {
    const pinned = typeof u.pinned === 'string' && COMMIT.test(u.pinned) ? u.pinned : typeof u.reason === 'string' ? /switched to ([0-9a-f]{7,40})\b/.exec(u.reason)?.[1] : undefined
    out.reason = `the operator switched to ${pinned ? pinned.slice(0, 12) : 'another release'} (worker-host switch); worker-host update follows the coordinator again`
  }
  return out
}
