import type { Vfs } from '../vfs/types'
import { langService } from '../lang/service'
import type { TsRustDiagnostic } from '../lang/types'
import { vfsPath } from '../vfs/types'

const TS_EXTS = new Set(['ts', 'tsx', 'mts', 'cts'])

export function isTypeScript(path: string): boolean {
  return TS_EXTS.has(vfsPath.ext(path))
}

export interface TransformResult {
  ok: boolean
  /** entry after transform (a .js path) */
  entry: string
  /** emitted js files keyed by VFS path */
  emitted: Record<string, string>
  /** original ts paths to hide from the sandbox */
  hidden: string[]
  /** formatted diagnostics if the transform produced nothing usable */
  errorText?: string
}

function formatDiagnostics(diags: TsRustDiagnostic[]): string {
  const lines: string[] = []
  let errors = 0
  for (const d of diags) {
    if (d.category !== 1) continue
    errors++
    const pos = d.startPosition ? `(${d.startPosition.line + 1},${d.startPosition.character + 1})` : ''
    const file = d.fileName ? d.fileName.replace(/^\/project/, '') : ''
    lines.push(`${file}${pos}: error TS${d.code}: ${d.text}`)
  }
  if (errors === 0 && diags.length > 0) {
    return `tsc: ${diags.length} diagnostic(s), none blocking emit`
  }
  return errors > 0 ? `${lines.join('\n')}\n\n${errors} error${errors === 1 ? '' : 's'} while transforming` : ''
}

/** Content-addressed / revision-keyed transpile caches: avoids invoking
 * ts-rust WASM on every repeat `node app.ts` or `/api/*` preview call. */
const tsTransformCache = new WeakMap<Vfs, Map<string, { rev: number; result: TransformResult }>>()
const esmTranspileCache = new Map<string, { source: string; result: TransformResult }>()
const MAX_ESM_CACHE = 128

/**
 * TS → CommonJS via ts-rust (the Rust tsc, in WASM). Node-style transpile:
 * diagnostics never block execution — if emit produced output we run it,
 * exactly like ts-node's transpile-only mode.
 */
export async function transformEntry(vfs: Vfs, entry: string): Promise<TransformResult> {
  const rev = vfs.revision !== undefined ? vfs.revision() : -1
  if (rev !== -1) {
    const hit = tsTransformCache.get(vfs)?.get(entry)
    if (hit !== undefined && hit.rev === rev) return hit.result
  }
  const service = langService()
  if (!service) {
    return { ok: false, entry, emitted: {}, hidden: [], errorText: 'node: language service not started' }
  }
  // nodenext: with no "type": "module" in package.json every .ts is CJS
  // mode — extensionless relative imports allowed, emit is require() calls.
  // rootDir is pinned so the emitted tree mirrors the project 1:1.
  const result = await service.tscRun([
    `/project${entry}`,
    '--outDir',
    '/__emit',
    '--rootDir',
    '/project',
    '--module',
    'nodenext',
    '--target',
    'ES2020',
    '--esModuleInterop',
    '--skipLibCheck',
  ])

  const emitted: Record<string, string> = {}
  for (const [path, content] of result.files) {
    if (!path.startsWith('/__emit/')) continue
    const rel = path.slice('/__emit/'.length)
    const jsPath = `/${rel.replace(/\.(ts|tsx|mts|cts)$/, '.js')}`
    emitted[jsPath] = content
  }

  const jsEntry = entry.replace(/\.(ts|tsx|mts|cts)$/, '.js')
  if (emitted[jsEntry] === undefined) {
    return {
      ok: false,
      entry: jsEntry,
      emitted,
      hidden: [],
      errorText: formatDiagnostics(result.diagnostics) || `node: could not transform '${entry}' (tsc exit ${result.exitCode})`,
    }
  }

  const hidden = vfs.listAllFiles().filter((p) => TS_EXTS.has(vfsPath.ext(p)))
  const out: TransformResult = { ok: true, entry: jsEntry, emitted, hidden }
  if (rev !== -1) {
    let map = tsTransformCache.get(vfs)
    if (map === undefined) {
      map = new Map()
      tsTransformCache.set(vfs, map)
    }
    if (map.size > 64) map.clear()
    map.set(entry, { rev, result: out })
  }
  return out
}

/**
 * ESM .js → CommonJS for the sandbox (Vercel-style api/*.js functions are
 * ESM: `import … from`; the runtime's module system is CommonJS). Reuses the
 * same ts-rust pipeline with --allowJs --module commonjs, cached by file+source.
 */
export async function transpileEsmJs(vfs: Vfs, file: string): Promise<TransformResult> {
  const source = vfs.read(file)
  if (source !== null) {
    const hit = esmTranspileCache.get(file)
    if (hit !== undefined && hit.source === source) return hit.result
  }
  const service = langService()
  if (!service) {
    return { ok: false, entry: file, emitted: {}, hidden: [], errorText: 'language service not started' }
  }
  // emit into <project>/.cell-build/api so require() walks up to the
  // project's own node_modules — the runtime's resolver climbs parents
  const projectDir = vfsPath.dirname(vfsPath.dirname(file)) // .../api/x.js -> ...
  const outDir = `${projectDir}/.cell-build/api`
  const result = await service.tscRun([
    `/project${file}`,
    '--outDir',
    '/__emit',
    '--rootDir',
    `/project${vfsPath.dirname(file)}`,
    '--allowJs',
    '--module',
    'commonjs',
    '--target',
    'ES2020',
    '--esModuleInterop',
    '--skipLibCheck',
  ])
  const emitted: Record<string, string> = {}
  for (const [path, content] of result.files) {
    if (!path.startsWith('/__emit/')) continue
    emitted[`${outDir}${path.slice('/__emit'.length)}`] = content
  }
  const base = vfsPath.basename(file)
  const jsPath = `${outDir}/${base}`
  if (emitted[jsPath] === undefined) {
    return {
      ok: false,
      entry: jsPath,
      emitted,
      hidden: [],
      errorText: formatDiagnostics(result.diagnostics) || `preview: could not transform '${file}'`,
    }
  }
  const out: TransformResult = { ok: true, entry: jsPath, emitted, hidden: [] }
  if (source !== null) {
    if (esmTranspileCache.size >= MAX_ESM_CACHE) esmTranspileCache.clear()
    esmTranspileCache.set(file, { source, result: out })
  }
  return out
}
