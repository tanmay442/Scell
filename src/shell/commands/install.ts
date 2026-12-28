import type { Vfs } from '../../vfs/types'
import { vfsPath } from '../../vfs/types'
import { fetchMetadata, fetchTarballEntries, pickVersion, type RegistryVersion } from './registry'
import { satisfies } from 'semver'

/**
 * Dependency installer: streaming concurrent DAG scheduler with true flat
 * hoisting (first-wins at the project root, nested node_modules ONLY on
 * version conflict). Direct deps resolve metadata first so they claim root
 * hoisting slots deterministically; then all tarball downloads and transitive
 * metadata fetches pipeline concurrently through a shared worker pool.
 *
 * Installs are rooted: a project install lives under the package.json that
 * owns it (found by walking up from the cwd), a `npm i -g` install lives
 * under GLOBAL_ROOT so its bins become PATH commands.
 */

export const GLOBAL_ROOT = '/home/user/.local/lib/node_modules'

const MAX_CONCURRENCY = 16
const utf8Lossy = new TextDecoder('utf-8', { fatal: false })

/** The node_modules dir of an install root (GLOBAL_ROOT already is one). */
function modulesDir(root: string): string {
  return root.endsWith('/node_modules') ? root : `${root === '/' ? '' : root}/node_modules`
}

export interface InstallReport {
  added: { name: string; version: string; nested: boolean }[]
  warnings: string[]
}

interface Queued {
  name: string
  range?: string
  /** parent package dir when nesting is needed on conflict; equals root for top-level */
  parentRoot: string
  topLevel: boolean
  /** optional pre-resolved metadata+version from the direct-dep phase */
  resolvedVersion?: RegistryVersion
}

/**
 * npm aliases: a dependency of the form `"<alias>": "npm:<real>@<version>"`
 * installs the REAL package under the ALIAS name — dependents require it by
 * the alias key. vercel and many modern packages lean on these.
 */
function expandAlias(name: string, range?: string): { realName: string; realRange?: string } {
  if (range !== undefined && range.startsWith('npm:')) {
    const spec = range.slice(4)
    const at = spec.lastIndexOf('@')
    if (at > 0) return { realName: spec.slice(0, at), realRange: spec.slice(at + 1) }
    return { realName: spec }
  }
  return { realName: name, realRange: range }
}

/** keep browser tabs responsive without adding artificial latency in headless/Node */
const IS_BROWSER = typeof document !== 'undefined'
let lastYieldAt = 0
async function maybeYieldToUi(): Promise<void> {
  if (!IS_BROWSER) return
  const now = performance.now()
  if (now - lastYieldAt < 16) return
  lastYieldAt = now
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

function versionSatisfies(installed: string | undefined, range?: string): boolean {
  if (typeof installed !== 'string') return false
  try {
    return satisfies(installed, range ?? '*', { includePrerelease: true })
  } catch {
    return false
  }
}

export async function installPackages(
  vfs: Vfs,
  requests: { name: string; range?: string }[],
  root = '/',
  onProgress?: (line: string) => void,
): Promise<InstallReport> {
  const report: InstallReport = { added: [], warnings: [] }
  const rootModules = modulesDir(root)
  const topLevelNames = new Set(requests.map((r) => r.name))

  /** Version claimed/installed at `<root>/node_modules/<name>` (first-wins hoisting). */
  const rootClaimed = new Map<string, string>()
  /** Exact target dir already claimed/installing. */
  const installedDirs = new Set<string>()
  /** Already checked `(parentRoot, name, realRange)` edges so diamonds don't re-queue. */
  const seenEdges = new Set<string>()

  // Pre-seed rootClaimed from already-installed packages in root node_modules
  if (vfs.isDir(rootModules)) {
    for (const entry of vfs.readDir(rootModules)) {
      if (entry.startsWith('@') && vfs.isDir(`${rootModules}/${entry}`)) {
        for (const scoped of vfs.readDir(`${rootModules}/${entry}`)) {
          const pkgName = `${entry}/${scoped}`
          const m = readManifest(vfs, `${rootModules}/${pkgName}/package.json`)
          if (m && typeof m.version === 'string') rootClaimed.set(pkgName, m.version)
        }
      } else {
        const m = readManifest(vfs, `${rootModules}/${entry}/package.json`)
        if (m && typeof m.version === 'string') rootClaimed.set(entry, m.version)
      }
    }
  }

  /** Check if an already-installed/claimed copy satisfies `realRange`. */
  const alreadySatisfied = (parentRoot: string, name: string, realRange?: string): boolean => {
    const rootVer = rootClaimed.get(name)
    if (rootVer !== undefined && versionSatisfies(rootVer, realRange)) {
      if (parentRoot === root) return true
      const nestedManifest = readManifest(vfs, `${modulesDir(parentRoot)}/${name}/package.json`)
      if (nestedManifest === null) return true
      return versionSatisfies(nestedManifest.version as string | undefined, realRange)
    }
    if (parentRoot !== root) {
      const nestedManifest = readManifest(vfs, `${modulesDir(parentRoot)}/${name}/package.json`)
      if (nestedManifest !== null && versionSatisfies(nestedManifest.version as string | undefined, realRange)) {
        return true
      }
    }
    return false
  }

  // Phase 1: resolve direct-request metadata concurrently so direct deps claim
  // root hoisting slots before transitive deps can race for them.
  const queue: Queued[] = []
  const directPending = requests.map(async (r) => {
    const { realName, realRange } = expandAlias(r.name, r.range)
    const edgeKey = `${root}::${r.name}::${realRange ?? '*'}`
    if (seenEdges.has(edgeKey)) return
    seenEdges.add(edgeKey)
    if (alreadySatisfied(root, r.name, realRange)) return
    onProgress?.(`resolving ${r.name}${r.range ? `@${r.range}` : ''}`)
    const metadata = await fetchMetadata(realName)
    const version = pickVersion(metadata, realRange)
    queue.push({ name: r.name, range: r.range, parentRoot: root, topLevel: true, resolvedVersion: version })
  })
  await Promise.all(directPending)

  if (queue.length === 0) return report

  // Phase 2: streaming concurrent DAG pool — as soon as ANY package's metadata
  // resolves, its transitive dependencies are pushed to the live queue and
  // picked up immediately by idle workers IN PARALLEL with tarball downloads!
  let active = 0
  let fatalError: unknown = null
  const waiters: Array<() => void> = []

  const wakeWaiters = () => {
    while (waiters.length > 0 && (queue.length > 0 || active === 0 || fatalError !== null)) {
      waiters.pop()!()
    }
  }

  const enqueue = (item: Queued) => {
    queue.push(item)
    if (waiters.length > 0) waiters.pop()!()
  }

  const processItem = async (item: Queued) => {
    const { name, range, parentRoot, topLevel } = item
    const { realName, realRange } = expandAlias(name, range)

    let version: RegistryVersion
    if (item.resolvedVersion !== undefined) {
      version = item.resolvedVersion
    } else {
      const edgeKey = `${parentRoot}::${name}::${realRange ?? '*'}`
      if (seenEdges.has(edgeKey)) return
      seenEdges.add(edgeKey)
      if (alreadySatisfied(parentRoot, name, realRange)) return
      onProgress?.(`resolving ${name}${range ? `@${range}` : ''}`)
      const metadata = await fetchMetadata(realName)
      version = pickVersion(metadata, realRange)
    }

    // Decide placement synchronously (no await inside this block):
    let installDir: string
    let nested: boolean
    const existingRootVer = rootClaimed.get(name)

    if (existingRootVer === undefined) {
      rootClaimed.set(name, version.version)
      installDir = `${rootModules}/${name}`
      nested = false
    } else if (versionSatisfies(existingRootVer, realRange)) {
      return
    } else if (topLevel) {
      report.warnings.push(`npm WARN keeping ${name}@${existingRootVer} at root; ${version.version} requested additionally`)
      return
    } else {
      installDir = `${modulesDir(parentRoot)}/${name}`
      nested = true
    }

    if (installedDirs.has(installDir)) return
    installedDirs.add(installDir)

    if (version.deprecated) {
      report.warnings.push(`npm WARN deprecated ${name}@${version.version}: ${version.deprecated}`)
    }
    for (const [peer, peerRange] of Object.entries(version.peerDependencies ?? {})) {
      if (!rootClaimed.has(peer) && !topLevelNames.has(peer)) {
        report.warnings.push(`npm WARN ${name}@${version.version} requires a peer of ${peer}@${peerRange} but none was installed`)
      }
    }

    // Enqueue transitive deps BEFORE downloading our tarball so child metadata
    // fetches overlap with this package's tarball download!
    const deps = version.dependencies
    if (deps !== undefined) {
      for (const [depName, depRange] of Object.entries(deps)) {
        enqueue({ name: depName, range: depRange, parentRoot: installDir, topLevel: false })
      }
    }

    onProgress?.(`fetching ${name}@${version.version}`)
    const entries = await fetchTarballEntries(version, name)
    const prefix = `${installDir}/`
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      vfs.writeBytes(vfsPath.join(prefix, entry.path), entry.data)
      if ((i & 255) === 255) await maybeYieldToUi()
    }
    await maybeYieldToUi()
    report.added.push({ name, version: version.version, nested })
  }

  const worker = async () => {
    for (;;) {
      if (fatalError !== null) return
      const next = queue.shift()
      if (next === undefined) {
        if (active === 0) return
        await new Promise<void>((resolve) => waiters.push(resolve))
        continue
      }
      active++
      try {
        await processItem(next)
      } catch (err) {
        if (fatalError === null) fatalError = err
      } finally {
        active--
        wakeWaiters()
      }
    }
  }

  await Promise.all(Array.from({ length: MAX_CONCURRENCY }, () => worker()))
  if (fatalError !== null) throw fatalError
  return report
}

/** Nearest ancestor (cwd included) holding a package.json, like npm itself. */
export function projectRoot(vfs: Vfs, cwd: string): string | null {
  let dir = vfsPath.normalize(cwd)
  for (;;) {
    if (vfs.isFile(vfsPath.join(dir, 'package.json'))) return dir
    if (dir === '/') return null
    dir = vfsPath.dirname(dir)
  }
}

/** The dependency graph a project package.json declares. */
export function rootDependencies(vfs: Vfs, root = '/'): { name: string; range: string }[] {
  const manifest = vfs.read(`${root === '/' ? '' : root}/package.json`)
  if (manifest === null) return []
  try {
    const json = JSON.parse(manifest) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
    return [
      ...Object.entries(json.dependencies ?? {}),
      ...Object.entries(json.devDependencies ?? {}),
    ].map(([name, range]) => ({ name, range }))
  } catch {
    return []
  }
}

export function readManifest(vfs: Vfs, path = '/package.json'): Record<string, unknown> | null {
  const text = vfs.read(path)
  if (text !== null) {
    try {
      return JSON.parse(text) as Record<string, unknown>
    } catch {
      return null
    }
  }
  const bytes = vfs.readBytes(path)
  if (bytes === null) return null
  try {
    return JSON.parse(utf8Lossy.decode(bytes)) as Record<string, unknown>
  } catch {
    return null
  }
}

export function writeManifest(vfs: Vfs, manifest: Record<string, unknown>, path = '/package.json'): void {
  vfs.write(path, `${JSON.stringify(manifest, null, 2)}\n`)
}

/** bin command map for one node_modules root: name -> absolute js/exe path. */
export function collectBins(vfs: Vfs, root = '/'): Map<string, string> {
  const bins = new Map<string, string>()
  const modules = modulesDir(root)
  if (!vfs.isDir(modules)) return bins
  const packageDirs: string[] = []
  for (const entry of vfs.readDir(modules)) {
    if (entry.startsWith('@') && vfs.isDir(`${modules}/${entry}`)) {
      for (const scoped of vfs.readDir(`${modules}/${entry}`)) {
        packageDirs.push(`${entry}/${scoped}`)
      }
    } else {
      packageDirs.push(entry)
    }
  }
  for (const pkgName of packageDirs) {
    const manifest = readManifest(vfs, `${modules}/${pkgName}/package.json`)
    if (!manifest || (typeof manifest.bin !== 'string' && typeof manifest.bin !== 'object')) continue
    const pkgDir = `${modules}/${pkgName}`
    const resolveBin = (rel: string) => `${pkgDir}/${rel.replace(/^\.\//, '')}`
    if (typeof manifest.bin === 'string') {
      bins.set(pkgName.split('/').pop()!, resolveBin(manifest.bin))
    } else {
      for (const [command, rel] of Object.entries(manifest.bin as Record<string, string>)) {
        bins.set(command, resolveBin(rel))
      }
    }
  }
  return bins
}

/**
 * npm's bin resolution: nearest node_modules first, walking up, global last —
 * so a project-local bin always wins over a global one.
 */
export function findBins(vfs: Vfs, cwd: string): Map<string, string> {
  const bins = new Map<string, string>()
  let dir = vfsPath.normalize(cwd)
  const roots: string[] = []
  for (;;) {
    roots.push(dir)
    if (dir === '/') break
    dir = vfsPath.dirname(dir)
  }
  for (const root of [GLOBAL_ROOT, ...roots.slice().reverse()]) {
    for (const [name, path] of collectBins(vfs, root)) bins.set(name, path)
  }
  return bins
}
