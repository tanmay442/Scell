/**
 * Pure CommonJS resolver — the same rules Node walks: builtins first, then
 * relative/absolute paths with extension probing, then node_modules lookup
 * up the directory tree. Kept free of DOM/worker imports so it is testable
 * in plain node.
 */

export const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto', 'dgram',
  'dns', 'domain', 'events', 'fs', 'http', 'http2', 'https', 'module', 'net', 'os', 'path',
  'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder',
  'test', 'timers', 'tls', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib',
])

export interface ResolverFs {
  isFile(path: string): boolean
  readText(path: string): string | null
  /** Optional O(1) directory probe: skips all file probes inside missing node_modules dirs. */
  isDir?(path: string): boolean
  /** Optional revision counter: enables automatic O(1) cross-call resolution caching. */
  revision?(): number
}

export type Resolved =
  | { kind: 'builtin'; name: string }
  | { kind: 'file'; path: string }
  | { kind: 'not-found'; id: string; from: string }

export interface ResolveCache {
  resolved: Map<string, Resolved>
  manifests: Map<string, Record<string, unknown> | null>
}

export function createResolveCache(): ResolveCache {
  return { resolved: new Map(), manifests: new Map() }
}

/** Content-addressed JSON parse cache: keyed by exact manifest string so
 * mutations can never return stale data while eliminating repeated JSON.parse. */
const parsedManifestByText = new Map<string, Record<string, unknown> | null>()
const MAX_PARSED_MANIFESTS = 2048

function parseManifestText(text: string): Record<string, unknown> | null {
  const cached = parsedManifestByText.get(text)
  if (cached !== undefined) return cached
  let parsed: Record<string, unknown> | null = null
  try {
    parsed = JSON.parse(text) as Record<string, unknown>
  } catch {
    parsed = null
  }
  if (parsedManifestByText.size >= MAX_PARSED_MANIFESTS) {
    parsedManifestByText.clear()
  }
  parsedManifestByText.set(text, parsed)
  return parsed
}

function dirname(p: string): string {
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

function isSimpleClean(p: string): boolean {
  const len = p.length
  if (len === 0 || p.charCodeAt(0) !== 47) return false
  if (len === 1) return true
  if (p.charCodeAt(len - 1) === 47) return false
  for (let i = 0; i < len; i++) {
    if (p.charCodeAt(i) === 47) {
      const next = p.charCodeAt(i + 1)
      if (next === 47 || next === 46) return false
    }
  }
  return true
}

function normalize(p: string): string {
  if (isSimpleClean(p)) return p
  const parts: string[] = []
  let start = p.charCodeAt(0) === 47 ? 1 : 0
  const len = p.length
  while (start <= len) {
    let slash = p.indexOf('/', start)
    if (slash === -1) slash = len
    if (slash > start) {
      const seg = p.slice(start, slash)
      if (seg === '..') {
        if (parts.length > 0) parts.pop()
      } else if (seg !== '.') {
        parts.push(seg)
      }
    }
    start = slash + 1
  }
  return `/${parts.join('/')}`
}

function join(a: string, b: string): string {
  if (b.charCodeAt(0) === 47) return normalize(b)
  // Fast path: b starts with './' and has no further dot segments
  if (b.charCodeAt(0) === 46 && b.charCodeAt(1) === 47) {
    const rest = b.slice(2)
    if (rest.length > 0 && !rest.includes('./') && !rest.includes('//') && rest.charCodeAt(rest.length - 1) !== 47) {
      return a === '/' ? `/${rest}` : `${a}/${rest}`
    }
  } else if (b.length > 0 && b.charCodeAt(0) !== 46 && !b.includes('/.') && !b.includes('//') && b.charCodeAt(b.length - 1) !== 47) {
    return a === '/' ? `/${b}` : `${a}/${b}`
  }
  return normalize(`${a}/${b}`)
}

function readManifest(fs: ResolverFs, pkgDir: string, cache?: ResolveCache): { exists: boolean; data: Record<string, unknown> | null } {
  const pkgJsonPath = `${pkgDir}/package.json`
  if (cache !== undefined && cache.manifests.has(pkgJsonPath)) {
    const cached = cache.manifests.get(pkgJsonPath)!
    return cached === null ? { exists: false, data: null } : { exists: true, data: cached }
  }
  const text = fs.readText(pkgJsonPath)
  if (text === null) {
    cache?.manifests.set(pkgJsonPath, null)
    return { exists: false, data: null }
  }
  const parsed = parseManifestText(text)
  if (parsed !== null) cache?.manifests.set(pkgJsonPath, parsed)
  return { exists: true, data: parsed }
}

/** package.json main/exports entry resolution, node-flavored. */
function packageEntry(fs: ResolverFs, pkgDir: string, cache?: ResolveCache): string | null {
  const defaultIndex = `${pkgDir}/index.js`
  const { exists, data: manifest } = readManifest(fs, pkgDir, cache)
  if (!exists) {
    return fs.isFile(defaultIndex) ? defaultIndex : null
  }
  if (manifest === null) {
    return defaultIndex
  }
  const fromExports = pickExports(manifest.exports)
  if (fromExports !== null) {
    const candidate = join(pkgDir, fromExports)
    if (fs.isFile(candidate)) return candidate
    const withExt = `${candidate}.js`
    if (fs.isFile(withExt)) return withExt
  }
  if (typeof manifest.main === 'string' && manifest.main.length > 0) {
    const candidate = join(pkgDir, manifest.main)
    if (fs.isFile(candidate)) return candidate
    const withExt = `${candidate}.js`
    if (fs.isFile(withExt)) return withExt
    const asIndex = `${candidate}/index.js`
    if (fs.isFile(asIndex)) return asIndex
  }
  return fs.isFile(defaultIndex) ? defaultIndex : null
}

/** pick a string target from an exports-map node, CJS conditions first */
function exportsTargetFs(node: unknown, depth = 0): string | null {
  if (depth > 6 || node === undefined) return null
  if (typeof node === 'string') return node
  if (node !== null && typeof node === 'object' && !Array.isArray(node)) {
    const map = node as Record<string, unknown>
    for (const key of ['node', 'require', 'default', 'browser', 'import', 'module']) {
      const picked = exportsTargetFs(map[key], depth + 1)
      if (picked !== null) return picked
    }
  }
  return null
}

/** resolve a `pkg/subpath` through the package exports map (exact + `*`). */
function exportsSubpath(fs: ResolverFs, pkgDir: string, subpath: string, cache?: ResolveCache): string | null {
  const { data: manifest } = readManifest(fs, pkgDir, cache)
  const exportsField = manifest?.exports as Record<string, unknown> | undefined
  if (exportsField === undefined || typeof exportsField === 'string') return null
  const resolveTarget = (node: unknown, rest = ''): string | null => {
    const target = exportsTargetFs(node)
    if (target === null) return null
    const substituted = rest !== '' && target.includes('*') ? target.replace('*', rest) : target
    const rel = substituted.startsWith('./') ? substituted.slice(2) : substituted
    return tryCandidates(fs, join(pkgDir, rel), cache)
  }
  const wanted = `./${subpath}`
  if (wanted in exportsField) {
    const found = resolveTarget(exportsField[wanted])
    if (found !== null) return found
  }
  for (const [pattern, node] of Object.entries(exportsField)) {
    const star = pattern.indexOf('*')
    if (star === -1) continue
    const prefix = pattern.slice(0, star)
    const suffix = pattern.slice(star + 1)
    if (wanted.startsWith(prefix) && wanted.endsWith(suffix) && wanted.length >= prefix.length + suffix.length) {
      const found = resolveTarget(node, wanted.slice(prefix.length, wanted.length - suffix.length))
      if (found !== null) return found
    }
  }
  return null
}

/** Minimal exports-field support: '.', string or condition objects. */
function pickExports(exportsField: unknown, depth = 0): string | null {
  if (depth > 6) return null
  if (typeof exportsField === 'string') return exportsField
  if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const obj = exportsField as Record<string, unknown>
    const dot = obj['.']
    if (dot !== undefined) return pickExports(dot, depth + 1)
    for (const key of ['node', 'require', 'default']) {
      if (obj[key] !== undefined) {
        const picked = pickExports(obj[key], depth + 1)
        if (picked !== null) return picked
      }
    }
  }
  return null
}

function tryCandidates(fs: ResolverFs, base: string, cache?: ResolveCache): string | null {
  if (fs.isFile(base)) return base
  const js = `${base}.js`
  if (fs.isFile(js)) return js
  const json = `${base}.json`
  if (fs.isFile(json)) return json
  const index = `${base}/index.js`
  if (fs.isFile(index)) return index
  const indexJson = `${base}/index.json`
  if (fs.isFile(indexJson)) return indexJson
  // base might be a package directory (node_modules/<pkg>)
  return packageEntry(fs, base, cache)
}

/** Automatic revision-keyed resolution cache when `ResolverFs.revision()` is present. */
const autoCacheByFs = new WeakMap<ResolverFs, { rev: number; cache: ResolveCache }>()

export function resolveId(fs: ResolverFs, fromFile: string, id: string, cache?: ResolveCache): Resolved {
  // builtins match the root segment: require('fs/promises') and
  // require('node:path/posix') must not fall through to node_modules
  const bare = id.startsWith('node:') ? id.slice(5) : id
  const slashIdx = bare.indexOf('/')
  const rootSeg = slashIdx === -1 ? bare : bare.slice(0, slashIdx)
  if (NODE_BUILTINS.has(rootSeg)) {
    return { kind: 'builtin', name: bare }
  }
  let effectiveCache = cache
  if (effectiveCache === undefined && fs.revision !== undefined) {
    const rev = fs.revision()
    let entry = autoCacheByFs.get(fs)
    if (entry === undefined || entry.rev !== rev) {
      entry = { rev, cache: createResolveCache() }
      autoCacheByFs.set(fs, entry)
    }
    effectiveCache = entry.cache
  }
  const fromDir = dirname(fromFile)
  if (effectiveCache !== undefined) {
    const key = `${fromDir}\0${id}`
    const hit = effectiveCache.resolved.get(key)
    if (hit !== undefined) return hit
    const result = resolveUncached(fs, fromDir, fromFile, id, effectiveCache)
    effectiveCache.resolved.set(key, result)
    return result
  }
  return resolveUncached(fs, fromDir, fromFile, id, undefined)
}

function resolveUncached(
  fs: ResolverFs,
  fromDir: string,
  fromFile: string,
  id: string,
  cache?: ResolveCache,
): Resolved {
  const c0 = id.charCodeAt(0)
  if (c0 === 47 || (c0 === 46 && (id.charCodeAt(1) === 47 || (id.charCodeAt(1) === 46 && id.charCodeAt(2) === 47)))) {
    const base = c0 === 47 ? normalize(id) : join(fromDir, id)
    const found = tryCandidates(fs, base, cache)
    return found !== null ? { kind: 'file', path: found } : { kind: 'not-found', id, from: fromFile }
  }
  // bare specifier: split off any subpath (scoped names carry one slash of
  // their own), then walk node_modules upward
  let pkgName: string
  let subpath: string
  if (c0 === 64 /* '@' */) {
    const first = id.indexOf('/')
    const second = first === -1 ? -1 : id.indexOf('/', first + 1)
    if (second === -1) {
      pkgName = id
      subpath = ''
    } else {
      pkgName = id.slice(0, second)
      subpath = id.slice(second + 1)
    }
  } else {
    const first = id.indexOf('/')
    if (first === -1) {
      pkgName = id
      subpath = ''
    } else {
      pkgName = id.slice(0, first)
      subpath = id.slice(first + 1)
    }
  }
  let dir = fromDir
  const hasIsDir = fs.isDir !== undefined
  for (;;) {
    const nmDir = dir === '/' ? '/node_modules' : `${dir}/node_modules`
    if (!hasIsDir || fs.isDir!(nmDir)) {
      const pkgDir = `${nmDir}/${pkgName}`
      if (subpath !== '') {
        // exports map first (condition + `*` patterns), then the legacy
        // direct-file layout
        const viaExports = exportsSubpath(fs, pkgDir, subpath, cache)
        if (viaExports !== null) return { kind: 'file', path: viaExports }
        const found = tryCandidates(fs, join(pkgDir, subpath), cache)
        if (found !== null) return { kind: 'file', path: found }
      } else {
        // packageEntry covers package.json + index.js; only probe direct file/json if absent
        const found =
          packageEntry(fs, pkgDir, cache) ??
          (fs.isFile(pkgDir)
            ? pkgDir
            : fs.isFile(`${pkgDir}.js`)
              ? `${pkgDir}.js`
              : fs.isFile(`${pkgDir}.json`)
                ? `${pkgDir}.json`
                : fs.isFile(`${pkgDir}/index.json`)
                  ? `${pkgDir}/index.json`
                  : null)
        if (found !== null) return { kind: 'file', path: found }
      }
    }
    if (dir === '/') break
    dir = dirname(dir)
  }
  return { kind: 'not-found', id, from: fromFile }
}
