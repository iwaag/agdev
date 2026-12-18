// Git is always invoked with an argument array, never through a shell.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'

export interface GitResult { code: number; stdout: string; stderr: string }

export interface GitOptions {
  env?: Record<string, string>
  // Per-command configuration, e.g. protocol.file.allow=always for local
  // fixture transports. Never written to any Git config file.
  config?: Record<string, string>
  timeoutMs?: number
}

// fixes/ch0010 p3: the service's own Git never runs code a working copy carries. A run copy's `.git/hooks` and
// `core.fsmonitor` are written by the workload; publication and integration run in those copies with the worker's
// authority. Hooks and the monitor are switched off for every command here (a caller's `config` cannot re-enable
// them). Filters, textconv and includes in a copy's own config are checked where a leased copy is published.
export const TRUSTED_GIT: string[] = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
const trusted = (config: string[]) => [...config, ...TRUSTED_GIT]

export function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  const config = trusted(Object.entries(opts.config ?? {}).flatMap(([k, v]) => ['-c', `${k}=${v}`]))
  return new Promise(resolve => {
    execFile('git', [...config, ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env },
      timeout: opts.timeoutMs ?? 30_000,
      maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
      resolve({ code, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

export async function gitOk(cwd: string, args: string[], opts: GitOptions = {}): Promise<string> {
  const r = await git(cwd, args, opts)
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}`)
  return r.stdout
}

// Local file transport is disabled for submodules by default since Git 2.38.
// Fixture operations enable it per command only.
export const LOCAL_TRANSPORT: Record<string, string> = { 'protocol.file.allow': 'always' }

// Binary-safe variant (project access reads blobs as bytes).
export function gitBytes(cwd: string, args: string[], opts: GitOptions & { maxBuffer?: number } = {}): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  const config = trusted(Object.entries(opts.config ?? {}).flatMap(([k, v]) => ['-c', `${k}=${v}`]))
  return new Promise(resolve => {
    execFile('git', [...config, ...args], {
      cwd, encoding: 'buffer',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...opts.env },
      timeout: opts.timeoutMs ?? 30_000,
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
      resolve({ code, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr).toString('utf8') })
    })
  })
}

// A checkout's head commit and branch read from its files, without a process
// (smoother_wfe p2: starting a process blocks the service's thread, and a
// listing asked this of every workspace, three processes each). Handles a
// .git directory and a `gitdir:` file (worktree, submodule) with loose refs.
// null for anything else (no .git in this folder, an unborn branch,
// reftable): the caller then asks Git as before, so the answer never differs.
export async function headFromFiles(dir: string): Promise<{ head: string; branch: string | null } | null> {
  const text = (f: string) => readFile(f, 'utf8').then(t => t.trim(), () => null)
  const hex = /^[0-9a-f]{40}([0-9a-f]{24})?$/
  let gitDir = join(dir, '.git')
  let h = await text(join(gitDir, 'HEAD'))
  if (h === null) {
    const link = await text(gitDir)
    if (!link?.startsWith('gitdir: ')) return null
    const to = link.slice(8).trim()
    gitDir = isAbsolute(to) ? to : resolve(dir, to)
    h = await text(join(gitDir, 'HEAD'))
    if (h === null) return null
  }
  if (hex.test(h)) return { head: h, branch: null }
  if (!h.startsWith('ref: refs/heads/')) return null
  const ref = h.slice(5).trim()
  if (ref.split('/').some(x => x === '..' || x === '')) return null
  const common = await text(join(gitDir, 'commondir'))
  const refs = common ? (isAbsolute(common) ? common : resolve(gitDir, common)) : gitDir
  // A loose ref wins over a packed one, as in Git.
  const head = await text(join(refs, ref)) ?? (await text(join(refs, 'packed-refs')))?.split('\n').find(l => l.endsWith(` ${ref}`))?.split(' ')[0] ?? null
  return head && hex.test(head) ? { head, branch: ref.slice('refs/heads/'.length) } : null
}
