import * as esbuild from 'esbuild-wasm'
import type { Vfs } from '../vfs/types'
import { vfsPath } from '../vfs/types'

/**
 * Bundles a browser app entry (src/main.tsx and friends) inside the page
 * with esbuild-wasm — the Go bundler compiled to WebAssembly — resolving
 * every module from the Cell VFS: app source, node_modules, json, images.
 * CSS side-effect imports are captured separately (the Tailwind runtime
 * compiles them in the preview iframe; plain css is inlined as-is).
 */

let esbuildReady: Promise<void> | null = null

function ensureEsbuild(): Promise<void> {
  esbuildReady ??= (async () => {
    if (typeof document !== 'undefined') {
      await esbuild.initialize({ wasmURL: '/wasm/esbuild.wasm' })
    }
    // the node build (tests) self-initializes from its own esbuild.wasm
  })().catch((err: unknown) => {
    esbuildReady = null
    throw err
  })
  return esbuildReady
}

const JS_EXTS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']
const DATAURL_EXTS = ['.svg', '.png', '.webp', '.jpg', '.jpeg', '.gif', '.avif']
const sharedDecoder = new TextDecoder('utf-8', { fatal: false })

interface Resolver {
  resolve(fromDir: string, id: string): string | null
  readText(path: string): string | null
  readBytes(path: string): Uint8Array | null
}

function makeResolver(vfs: Vfs): Resolver {
  const packageJsonCache = new Map<string, Record<string, unknown> | null>()
  const resolveCache = new Map<string, string | null>()

  const readTextFast = (path: string): string | null => {
    const text = vfs.read(path)
    if (text !== null) return text
    const bytes = vfs.readBytes(path)
    return bytes === null ? null : sharedDecoder.decode(bytes)
  }

  const readJson = (path: string): Record<string, unknown> | null => {
    if (packageJsonCache.has(path)) return packageJsonCache.get(path) ?? null
    const text = readTextFast(path)
    if (text === null) {
      packageJsonCache.set(path, null)
      return null
    }
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      packageJsonCache.set(path, parsed)
      return parsed
    } catch {
      packageJsonCache.set(path, null)
      return null
    }
  }

  /** pick a string target from an exports-map node, browser/import first */
  function exportsTarget(node: unknown): string | null {
    if (typeof node === 'string') return node
    if (node === null || typeof node !== 'object') return null
    const map = node as Record<string, unknown>
    for (const key of ['browser', 'import', 'module', 'require', 'default']) {
      const value = map[key]
      if (typeof value === 'string') return value
      if (value !== null && typeof value === 'object') {
        const nested = exportsTarget(value)
        if (nested !== null) return nested
      }
    }
    return null
  }

  /** resolve a subpath ('dom', 'react') through a package's exports map */
  function exportsSubpath(pkgDir: string, subpath: string): string | null {
    const manifest = readJson(`${pkgDir}/package.json`)
    if (manifest === null) return null
    const exportsField = manifest.exports as Record<string, unknown> | string | undefined
    if (exportsField === undefined) return null
    if (typeof exportsField === 'string') return null
    const wanted = subpath === '' ? '.' : `./${subpath}`
    // exact match first
    if (wanted in exportsField) {
      const target = exportsTarget(exportsField[wanted])
      if (target !== null) return tryFile(`${pkgDir}/${target.replace(/^\.\//, '')}`)
    }
    // wildcard patterns: './prefix*' or './*'
    for (const [pattern, node] of Object.entries(exportsField)) {
      const star = pattern.indexOf('*')
      if (star === -1) continue
      const prefix = pattern.slice(0, star)
      const suffix = pattern.slice(star + 1)
      if (wanted.startsWith(prefix) && wanted.endsWith(suffix) && wanted.length >= prefix.length + suffix.length) {
        const rest = wanted.slice(prefix.length, wanted.length - suffix.length)
        const target = exportsTarget(node)
        if (target !== null) {
          const resolved = target.includes('*') ? target.replace('*', rest) : target
          const found = tryFile(`${pkgDir}/${resolved.replace(/^\.\//, '')}`)
          if (found) return found
        }
      }
    }
    return null
  }

  function packageEntry(pkgDir: string): string | null {
    const manifest = readJson(`${pkgDir}/package.json`)
    if (manifest === null) return null
    const dot = exportsSubpath(pkgDir, '')
    if (dot !== null) return dot
    for (const field of ['browser', 'module', 'main'] as const) {
      const value = manifest[field]
      if (typeof value === 'string') {
        const found = tryFile(`${pkgDir}/${value.replace(/^\.\//, '')}`)
        if (found) return found
      }
    }
    return tryFile(`${pkgDir}/index.js`) ?? tryFile(`${pkgDir}/index.mjs`)
  }

  function tryFile(path: string): string | null {
    if (vfs.isFile(path)) return path
    for (const ext of JS_EXTS) {
      if (vfs.isFile(`${path}${ext}`)) return `${path}${ext}`
    }
    if (vfs.isFile(`${path}.json`)) return `${path}.json`
    return null
  }

  function tryCandidates(base: string): string | null {
    const found = tryFile(base)
    if (found) return found
    for (const ext of ['.css', '.scss']) {
      if (vfs.isFile(`${base}${ext}`)) return `${base}${ext}`
    }
    if (vfs.isDir(base)) return packageEntry(base)
    return null
  }

  const resolveUncached = (fromDir: string, id: string): string | null => {
    if (id.startsWith('./') || id.startsWith('../')) {
      return tryCandidates(vfsPath.normalize(`${fromDir}/${id}`))
    }
    if (id.startsWith('/')) return tryCandidates(vfsPath.normalize(id))
    // bare: node_modules walk-up. scoped names carry one slash of their
    // own ('@scope/pkg'); anything after that is an exports subpath
    const parts = id.split('/')
    const pkgName = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]
    const subpath = parts.slice(pkgName.split('/').length).join('/')
    let dir = fromDir
    for (;;) {
      const pkgDir = vfsPath.join(dir, `node_modules/${pkgName}`)
      if (vfs.isDir(pkgDir)) {
        if (subpath !== '') {
          const viaExports = exportsSubpath(pkgDir, subpath)
          if (viaExports !== null) return viaExports
          // no exports match: legacy subpath file
          const found = tryCandidates(vfsPath.join(pkgDir, subpath))
          if (found !== null) return found
        } else {
          const found = packageEntry(pkgDir)
          if (found !== null) return found
        }
      }
      if (dir === '/') break
      dir = vfsPath.dirname(dir)
    }
    return null
  }

  return {
    readText: readTextFast,
    readBytes(path) {
      return vfs.readBytes(path)
    },
    resolve(fromDir, id) {
      const key = `${fromDir}\0${id}`
      const hit = resolveCache.get(key)
      if (hit !== undefined) return hit
      const result = resolveUncached(fromDir, id)
      resolveCache.set(key, result)
      return result
    },
  }
}

export interface BundleResult {
  js: string
  css: string
  /** the css graph references tailwindcss — inject the runtime compiler */
  tailwind: boolean
}

const BARE_CSS_IMPORT = /@import\s+["']([^"'.][^"']*)["']\s*;/g

/** Expand bare `@import "pkg"` lines in css from node_modules (tw-animate-css
 * & friends) — EXCEPT tailwindcss itself: that directive must survive for the
 * @tailwindcss/browser runtime, which compiles the whole stylesheet. */
function expandBareCssImports(resolver: Resolver, css: string, fromDir: string): string {
  return css.replace(BARE_CSS_IMPORT, (full, spec: string) => {
    const sub = spec.split(' ')[0]
    if (sub === 'tailwindcss' || sub.startsWith('tailwindcss/')) return full
    const resolved = resolver.resolve(fromDir, sub)
    if (resolved === null) return full
    const text = resolver.readText(resolved)
    return text === null ? full : text
  })
}

interface TsPaths {
  [alias: string]: string[]
}

/** tsconfig.json `paths` aliases (the vite-style `@/*` convention) */
function loadTsPaths(vfs: Vfs, projectDir: string): TsPaths {
  const read = (path: string): Record<string, unknown> | null => {
    const raw = vfs.read(path)
    const bytes = raw === null ? vfs.readBytes(path) : null
    if (raw === null && bytes === null) return null
    try {
      // strip comments — tsconfigs are JSONC in the wild
      const text = (raw ?? sharedDecoder.decode(bytes!)).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      return JSON.parse(text) as Record<string, unknown>
    } catch {
      return null
    }
  }
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const parsed = read(`${projectDir}/${name}`)
    if (parsed === null) continue
    const compilerOptions = (parsed.compilerOptions ?? {}) as { paths?: TsPaths; baseUrl?: string }
    if (compilerOptions.paths !== undefined) {
      // resolve relative mappings against baseUrl (default: the tsconfig dir)
      const base = compilerOptions.baseUrl !== undefined ? `${projectDir}/${compilerOptions.baseUrl}`.replace(/\/{2,}/g, '/') : projectDir
      const mapped: TsPaths = {}
      for (const [alias, targets] of Object.entries(compilerOptions.paths)) {
        mapped[alias] = targets.map((target) => `${base}/${target}`.replace(/\/{2,}/g, '/'))
      }
      return mapped
    }
    // solution-style: follow the first referenced project
    const references = parsed.references as { path: string }[] | undefined
    if (references !== undefined && references.length > 0) {
      const refPath = `${projectDir}/${references[0].path}`.replace(/\/{2,}/g, '/')
      const refParsed = read(refPath)
      const refOptions = (refParsed?.compilerOptions ?? {}) as { paths?: TsPaths; baseUrl?: string }
      if (refOptions.paths !== undefined) return refOptions.paths
    }
  }
  return {}
}

/** resolve a mapped alias target through the resolver (file or dir entry) */
function tryCandidatesPath(resolver: Resolver, target: string): string | null {
  const dir = target.slice(0, target.lastIndexOf('/')) || '/'
  const base = target.slice(target.lastIndexOf('/') + 1)
  // reuse the resolver's bare-resolution against the target's own directory
  const direct = resolver.resolve(dir === '' ? '/' : dir, base)
  if (direct !== null) return direct
  return resolver.resolve(dir, `./${base}`)
}

/** Revision-keyed bundle cache + persistent esbuild.context() pool for fast
 * incremental hot-reload rebuilds (keeps esbuild's WASM AST & module graph warm). */
const bundleResultCache = new WeakMap<Vfs, Map<string, { rev: number; result: BundleResult }>>()

interface WarmBuildContext {
  ctx: esbuild.BuildContext
  /** mutable per-rebuild state read by the long-lived plugin */
  state: {
    resolver: Resolver
    tsPaths: TsPaths
    cssFiles: string[]
  }
}

const buildContextPool = new WeakMap<Vfs, Map<string, WarmBuildContext>>()
const MAX_WARM_CONTEXTS = 4

export async function bundleEntry(
  vfs: Vfs,
  projectDir: string,
  entry: string,
): Promise<BundleResult | { error: string }> {
  const rev = vfs.revision !== undefined ? vfs.revision() : -1
  const cacheKey = `${projectDir}\0${entry}`
  if (rev !== -1) {
    const hit = bundleResultCache.get(vfs)?.get(cacheKey)
    if (hit !== undefined && hit.rev === rev) return hit.result
  }

  await ensureEsbuild()
  const resolver = makeResolver(vfs)
  const tsPaths = loadTsPaths(vfs, projectDir)
  const cssFiles: string[] = []
  const loaderFor = (path: string): esbuild.Loader => {
    const ext = `.${vfsPath.ext(path)}`
    if (ext === '.tsx') return 'tsx'
    if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'ts'
    if (ext === '.jsx') return 'jsx'
    if (ext === '.json') return 'json'
    if (DATAURL_EXTS.includes(ext)) return 'dataurl'
    return 'js'
  }

  let pool = buildContextPool.get(vfs)
  if (pool === undefined) {
    pool = new Map()
    buildContextPool.set(vfs, pool)
  }
  let warm = pool.get(cacheKey)

  if (warm === undefined) {
    const state = { resolver, tsPaths, cssFiles }
    const plugin: esbuild.Plugin = {
      name: 'cell-vfs',
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          const cur = state
          const fromDir = args.kind === 'entry-point' ? projectDir : args.resolveDir || projectDir
          if (/\.css$/.test(args.path)) {
            const resolved = cur.resolver.resolve(fromDir, args.path)
            if (resolved !== null) {
              cur.cssFiles.push(resolved)
              return { path: 'cell-css', namespace: 'cell-css' }
            }
            return { errors: [{ text: `preview: cannot resolve css '${args.path}'` }] }
          }
          // tsconfig paths aliases (@/* → src/*)
          for (const [alias, targets] of Object.entries(cur.tsPaths)) {
            const star = alias.indexOf('/*')
            if (star === -1) {
              if (args.path === alias) {
                for (const target of targets) {
                  const found = tryCandidatesPath(cur.resolver, target)
                  if (found !== null) return { path: found, namespace: 'cell-fs' }
                }
              }
              continue
            }
            const prefix = alias.slice(0, star)
            const suffix = alias.slice(star + 1)
            if (args.path.startsWith(prefix) && args.path.endsWith(suffix)) {
              const rest = args.path.slice(prefix.length, args.path.length - suffix.length)
              for (const target of targets) {
                const substituted = target.includes('*') ? target.replace('*', rest) : `${target}/${rest}`
                const found = tryCandidatesPath(cur.resolver, substituted)
                if (found !== null) return { path: found, namespace: 'cell-fs' }
              }
            }
          }
          const resolved = cur.resolver.resolve(fromDir, args.path)
          if (resolved === null) {
            const isBare = !args.path.startsWith('.') && !args.path.startsWith('/')
            const pkgName = isBare ? args.path.split('/').slice(0, args.path.startsWith('@') ? 2 : 1).join('/') : null
            const looksAlias = /^@[^/]+\/|^~\//.test(args.path) && Object.keys(cur.tsPaths).some((alias) => args.path.startsWith(alias.split('/*')[0]))
            const missingDeps = !looksAlias && pkgName !== null && !vfs.isDir(`${projectDir}/node_modules/${pkgName}`)
            const hint = missingDeps
              ? ` — dependencies are not installed: run npm install in ${projectDir}`
              : looksAlias
                ? ` — tsconfig paths alias did not resolve (check the paths mapping)`
                : ''
            return { errors: [{ text: `preview: cannot resolve '${args.path}' from ${fromDir}${hint}` }] }
          }
          return { path: resolved, namespace: 'cell-fs' }
        })
        build.onLoad({ filter: /.*/, namespace: 'cell-fs' }, (args) => {
          const cur = state
          const loader = loaderFor(args.path)
          if (loader === 'dataurl') {
            const bytes = cur.resolver.readBytes(args.path)
            if (bytes === null) return { errors: [{ text: `preview: unreadable ${args.path}` }] }
            return { contents: bytes as unknown as Uint8Array, loader }
          }
          const text = cur.resolver.readText(args.path)
          if (text === null) return { errors: [{ text: `preview: unreadable ${args.path}` }] }
          return { contents: text, loader, resolveDir: vfsPath.dirname(args.path) }
        })
        build.onLoad({ filter: /.*/, namespace: 'cell-css' }, () => ({ contents: '', loader: 'js' }))
      },
    }

    if (pool.size >= MAX_WARM_CONTEXTS) {
      const oldestKey = pool.keys().next().value
      if (oldestKey !== undefined) {
        const evicted = pool.get(oldestKey)
        pool.delete(oldestKey)
        void evicted?.ctx.dispose().catch(() => {})
      }
    }

    try {
      const ctx = await esbuild.context({
        entryPoints: [entry],
        bundle: true,
        format: 'iife',
        platform: 'browser',
        jsx: 'automatic',
        plugins: [plugin],
        write: false,
        logLevel: 'silent',
      })
      warm = { ctx, state }
      pool.set(cacheKey, warm)
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      return { error: text.split('\n').slice(0, 6).join('\n') }
    }
  } else {
    warm.state.resolver = resolver
    warm.state.tsPaths = tsPaths
    warm.state.cssFiles = cssFiles
  }

  let result: esbuild.BuildResult
  try {
    result = await warm.ctx.rebuild()
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err)
    return { error: text.split('\n').slice(0, 6).join('\n') }
  }
  // single-output builds are named <stdout>; multi-output ones carry .js paths
  const js = result.outputFiles?.find((file) => file.path.endsWith('.js') || file.path === '<stdout>')?.text ?? ''
  if (js === '') {
    const failure = result.errors.map((item) => item.text).join('\n')
    return { error: failure !== '' ? failure : 'preview: bundler produced no javascript' }
  }
  // expand bare css imports per file (each resolves against its own dir),
  // then join — EXCEPT tailwindcss itself: that directive must survive for
  // the @tailwindcss/browser runtime, which compiles the whole stylesheet
  const css = [...new Set(cssFiles)]
    .map((path) => expandBareCssImports(resolver, resolver.readText(path) ?? '', vfsPath.dirname(path)))
    .join('\n')
  const tailwind = /@import\s+["']tailwindcss["']?\s*;|@(theme|custom-variant|utility|apply)\b/.test(css)
  const built: BundleResult = { js, css, tailwind }
  if (rev !== -1) {
    let map = bundleResultCache.get(vfs)
    if (map === undefined) {
      map = new Map()
      bundleResultCache.set(vfs, map)
    }
    if (map.size > 16) map.clear()
    map.set(cacheKey, { rev, result: built })
  }
  return built
}
