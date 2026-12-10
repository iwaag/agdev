// WFE's browser contract as files (purify_agdev p1, docs/client-contract.md).
//
//   node scripts/client-surface.ts list               the modules shared/client.ts reaches, checked
//   node scripts/client-surface.ts export <dir>       write them to <dir>/ (as shared/…) with CONTRACT.json
//   node scripts/client-surface.ts compare <dir>      exit 1 when <dir> differs from this tree's surface
//
// The surface is every module shared/client.ts reaches through imports of any kind (runtime, type, and
// import('…') types). The check refuses a module outside shared/, a Node built-in, or a package other than
// the ones a browser client is expected to install (ALLOWED_PACKAGES). CONTRACT.json records the core
// revision the files were exported from (git HEAD of this checkout; "dirty" when a file of the surface has
// uncommitted changes) and each file's sha256, so a client can say which core it was built against and
// compare it again later.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = join(PKG, 'shared', 'client.ts')
const SHARED = join(PKG, 'shared')
export const CONTRACT_SCHEMA = 'ag.wfe-client-contract.v1'
const ALLOWED_PACKAGES = new Set(['yaml'])

// Every module a file names: import and export declarations, import() calls and import('…') types.
function specifiers(file: string, text: string): string[] {
  const out: string[] = []
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const visit = (n: ts.Node) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) out.push(n.moduleSpecifier.text)
    else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal)) out.push(n.argument.literal.text)
    else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) out.push(n.arguments[0].text)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

interface Surface { files: string[]; packages: string[]; problems: string[] }

export function surface(): Surface {
  const seen = new Set<string>(), packages = new Set<string>(), problems: string[] = []
  const walk = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    const text = readFileSync(file, 'utf8')
    for (const spec of specifiers(file, text)) {
      const from = relative(PKG, file)
      if (spec.startsWith('node:')) { problems.push(`${from} imports ${spec} (a Node module)`); continue }
      if (!spec.startsWith('.')) {
        const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
        if (ALLOWED_PACKAGES.has(name)) packages.add(name); else problems.push(`${from} imports package ${spec} (allowed: ${[...ALLOWED_PACKAGES].join(', ')})`)
        continue
      }
      const target = resolve(dirname(file), spec)
      if (!target.startsWith(SHARED + '/')) { problems.push(`${from} imports ${spec}, outside shared/`); continue }
      if (!existsSync(target)) { problems.push(`${from} imports ${spec}, which does not exist`); continue }
      walk(target)
    }
  }
  walk(ENTRY)
  return { files: [...seen].map(f => relative(SHARED, f)).sort(), packages: [...packages].sort(), problems }
}

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const git = (...args: string[]) => execFileSync('git', ['-C', PKG, ...args], { encoding: 'utf8' }).trim()

function revision(files: string[]): { commit: string; dirty: boolean; repository: string | null } {
  const commit = git('rev-parse', 'HEAD')
  const dirty = git('status', '--porcelain', '--', ...files.map(f => join('shared', f))) !== ''
  let repository: string | null = null
  try { repository = git('remote', 'get-url', 'origin') } catch { /* none */ }
  return { commit, dirty, repository }
}

function manifest(s: Surface) {
  const rev = revision(s.files)
  return {
    schema: CONTRACT_SCHEMA,
    source: { repository: rev.repository, commit: rev.commit, dirty: rev.dirty, path: 'workflow_editor/shared', entry: 'client.ts' },
    packages: s.packages,
    files: Object.fromEntries(s.files.map(f => [f, sha256(readFileSync(join(SHARED, f)))])),
  }
}

function listed(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => { for (const e of readdirSync(d)) { const p = join(d, e); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts')) out.push(relative(dir, p)) } }
  if (existsSync(dir)) walk(dir)
  return out.sort()
}

function main(argv: string[]) {
  const [cmd, dir] = argv
  const s = surface()
  if (s.problems.length) { console.error(`The client surface is not browser-safe:\n  ${s.problems.join('\n  ')}`); process.exit(1) }
  if (cmd === 'list') { for (const f of s.files) console.log(`shared/${f}`); console.log(`packages: ${s.packages.join(', ') || 'none'}`); return }
  if (!dir || (cmd !== 'export' && cmd !== 'compare')) { console.error('usage: client-surface.ts list | export <dir> | compare <dir>'); process.exit(2) }
  const out = resolve(dir)
  if (cmd === 'export') {
    rmSync(join(out, 'shared'), { recursive: true, force: true })
    for (const f of s.files) { mkdirSync(dirname(join(out, 'shared', f)), { recursive: true }); writeFileSync(join(out, 'shared', f), readFileSync(join(SHARED, f))) }
    const m = manifest(s)
    writeFileSync(join(out, 'CONTRACT.json'), JSON.stringify(m, null, 2) + '\n')
    console.log(`exported ${s.files.length} files of core ${m.source.commit.slice(0, 12)}${m.source.dirty ? ' (with uncommitted changes)' : ''} to ${out}`)
    return
  }
  // compare: the files, byte for byte, both ways.
  const have = listed(join(out, 'shared'))
  const differ: string[] = []
  for (const f of s.files) if (!have.includes(f)) differ.push(`missing  ${f}`); else if (sha256(readFileSync(join(out, 'shared', f))) !== sha256(readFileSync(join(SHARED, f)))) differ.push(`changed  ${f}`)
  for (const f of have) if (!s.files.includes(f)) differ.push(`extra    ${f}`)
  if (differ.length) { console.log(`${out} differs from this core's client surface:\n  ${differ.join('\n  ')}`); process.exit(1) }
  console.log(`${out} matches this core's client surface (${s.files.length} files)`)
}

// Run as a command (a temporary clone may be reached through a symlinked folder: compare real paths).
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) main(process.argv.slice(2))
