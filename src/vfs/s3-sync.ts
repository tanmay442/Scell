import { gunzipSync, gzipSync } from 'fflate'
import type { Vfs, VfsFileMap } from './types'
import { vfsPath } from './types'
import { encodeVfsSlab, decodeVfsSlab } from './persistence'
import { s3Fetch, s3DeleteObjects, type S3Config } from '../shell/commands/sigv4'

/**
 * Pure-V8 Ultra-Low-Cost S3 Content-Addressed Packed Delta Sync Engine.
 *
 * Minimizes S3 bills across ALL three AWS S3 / Cloudflare R2 cost axes:
 *   1. PUT request count: Packs all newly added/changed files into ONE single
 *      compressed SCL1 pack object (`packs/<sha>.sclz`) + ONE compact manifest
 *      (`manifests/delta-<ts>-<short>.json.gz`). Zero-change saves issue 0 PUTs!
 *   2. Storage GB-month: Deduplicates identical file contents across files and
 *      across snapshots; excludes regenerable build/dependency/cache artifacts;
 *      `compactS3Workspace()` squashes fragmented delta packs and batch-deletes
 *      orphaned objects with free S3 multi-object DELETE (`POST ?delete`).
 *   3. GET / Egress bandwidth: Immutable pack objects are cached in a bounded
 *      local LRU so restores & cross-session syncs never re-download unchanged
 *      packs; list calls use ETag / `If-None-Match` (HTTP 304 = 0 egress).
 */

export const S3_STATE_PATH = '/home/user/.cell/s3-state.json'

/** Directories/files that are regenerable or ephemeral — never shipped to S3. */
const EXCLUDED_SEGMENTS = [
  '/node_modules/',
  '/.git/',
  '/dist/',
  '/dist-server/',
  '/build/',
  '/.vite/',
  '/.next/',
  '/.nuxt/',
  '/.svelte-kit/',
  '/.cache/',
  '/__pycache__/',
  '/.pytest_cache/',
  '/coverage/',
  '/.cell/jobs/',
  '/.cell/s3-cache/',
]

export function isSyncExcluded(path: string): boolean {
  if (path === S3_STATE_PATH) return true
  if (path.endsWith('/.DS_Store') || path.endsWith('.pyc') || path.endsWith('.pyo')) return true
  for (let i = 0; i < EXCLUDED_SEGMENTS.length; i++) {
    if (path.includes(EXCLUDED_SEGMENTS[i])) return true
  }
  return false
}

export interface DeltaManifestEntry {
  /** SHA-256 hex digest of the raw file bytes */
  sha256: string
  /** Pack key relative to config.prefix (e.g. "packs/<packSha>.sclz") */
  pack: string
  /** Uncompressed byte length */
  size: number
  /** True when the file should be restored as UTF-8 text */
  text: boolean
}

export interface DeltaManifest {
  version: 1
  createdAt: string
  /** Optional target fingerprint (`endpoint|bucket|prefix`) preventing cross-bucket delta reuse */
  target?: string
  /** Deterministic SHA-256 over sorted path->sha256 entries */
  treeHash: string
  files: Record<string, DeltaManifestEntry>
}

export interface SyncResult {
  unchanged: boolean
  manifestKey: string | null
  packKey: string | null
  putCount: number
  uploadedBytes: number
  reusedFiles: number
  changedFiles: number
  deletedFiles: number
  excludedFiles: number
  excludedBytes: number
  totalLogicalBytes: number
  /** Percentage of logical workspace bytes avoided on the wire */
  bandwidthSavedPct: number
  /** Suggest compaction when pack fan-out grows too large */
  packCount: number
}

export interface LoadDeltaResult {
  manifestKey: string
  files: number
  bytes: number
  packsFetched: number
  packsFromCache: number
  downloadedBytes: number
}

export interface CompactResult {
  manifestKey: string
  packKey: string
  files: number
  packedBytes: number
  deletedObjects: number
}

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: false })
const HEX: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  let out = ''
  for (let i = 0; i < digest.length; i++) out += HEX[digest[i]]
  return out
}

/** Per-VFS file hash cache keyed by path -> { mtime, size, bytes, sha256 } so unchanged files aren't re-hashed. */
const fileHashCacheByVfs = new WeakMap<Vfs, Map<string, { mtime: number; size: number; bytes: Uint8Array; sha256: string }>>()

async function hashVfsFile(
  vfs: Vfs,
  path: string,
  bytes: Uint8Array,
): Promise<string> {
  let cache = fileHashCacheByVfs.get(vfs)
  if (cache === undefined) {
    cache = new Map()
    fileHashCacheByVfs.set(vfs, cache)
  }
  const st = vfs.stat(path)
  if (st !== null) {
    const hit = cache.get(path)
    if (hit !== undefined && hit.mtime === st.mtime && hit.size === st.size && hit.bytes === bytes) {
      return hit.sha256
    }
    const sha256 = await sha256Hex(bytes)
    cache.set(path, { mtime: st.mtime, size: st.size, bytes, sha256 })
    return sha256
  }
  return sha256Hex(bytes)
}

/** Bounded LRU cache of immutable content-addressed packs (cap: 16 MB). */
const MAX_PACK_CACHE_BYTES = 16 * 1024 * 1024
const packCache = new Map<string, { blobs: VfsFileMap; approxBytes: number }>()
let packCacheBytes = 0

function getCachedPack(packKey: string): VfsFileMap | undefined {
  const hit = packCache.get(packKey)
  if (hit === undefined) return undefined
  packCache.delete(packKey)
  packCache.set(packKey, hit)
  return hit.blobs
}

function putCachedPack(packKey: string, blobs: VfsFileMap, approxBytes: number): void {
  if (approxBytes > MAX_PACK_CACHE_BYTES) return
  const existing = packCache.get(packKey)
  if (existing !== undefined) {
    packCacheBytes -= existing.approxBytes
    packCache.delete(packKey)
  }
  while (packCacheBytes + approxBytes > MAX_PACK_CACHE_BYTES && packCache.size > 0) {
    const oldestKey = packCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = packCache.get(oldestKey)!
    packCacheBytes -= oldest.approxBytes
    packCache.delete(oldestKey)
  }
  packCache.set(packKey, { blobs, approxBytes })
  packCacheBytes += approxBytes
}

export function clearS3PackCache(): void {
  packCache.clear()
  packCacheBytes = 0
}

function configTarget(config: S3Config): string {
  return `${config.endpoint.replace(/\/+$/, '')}|${config.bucket}|${config.prefix ?? 'cell/'}`
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** ETag-cached S3 list response so repeated `cell list` calls pay 0 egress on HTTP 304. */
const listEtagCache = new Map<string, { etag: string; keys: string[] }>()

export function invalidateListCache(config: S3Config): void {
  const base = `${config.endpoint}|${config.bucket}|${config.prefix ?? 'cell/'}`
  for (const key of listEtagCache.keys()) {
    if (key.startsWith(base)) listEtagCache.delete(key)
  }
}

export async function listS3Keys(
  config: S3Config,
  subPrefix = '',
): Promise<{ keys: string[]; notModified: boolean } | { error: string }> {
  const prefix = `${config.prefix ?? 'cell/'}${subPrefix}`
  const cacheKey = `${config.endpoint}|${config.bucket}|${prefix}`
  const cached = listEtagCache.get(cacheKey)
  const keys: string[] = []
  let continuationToken: string | undefined
  let firstEtag: string | null = null

  for (;;) {
    const query: Record<string, string> = { 'list-type': '2', prefix, 'max-keys': '1000' }
    if (continuationToken) query['continuation-token'] = continuationToken
    const res = await s3Fetch(config, 'GET', '', {
      rawKey: true,
      query,
      extraHeaders: cached && !continuationToken ? { 'If-None-Match': cached.etag } : undefined,
    })
    if (res.status === 304 && !continuationToken && cached !== undefined) {
      return { keys: cached.keys.slice(), notModified: true }
    }
    if (!res.ok) {
      return { error: `HTTP ${res.status} listing ${prefix}` }
    }
    if (firstEtag === null) firstEtag = res.headers.get('etag')
    const xml = await res.text()
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(unescapeXml(m[1]))
    const isTruncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml)
    if (!isTruncated) break
    const nextMatch = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/i.exec(xml)
    if (!nextMatch) break
    continuationToken = unescapeXml(nextMatch[1])
  }

  keys.sort().reverse()
  if (firstEtag && !continuationToken) listEtagCache.set(cacheKey, { etag: firstEtag, keys })
  return { keys, notModified: false }
}

function readLocalState(vfs: Vfs): DeltaManifest | null {
  try {
    const raw = vfs.read(S3_STATE_PATH)
    if (raw === null) return null
    const parsed = JSON.parse(raw) as DeltaManifest
    if (parsed && parsed.version === 1 && parsed.files && typeof parsed.treeHash === 'string') {
      return parsed
    }
  } catch {
    // ignore corrupt state -> clean baseline sync
  }
  return null
}

function writeLocalState(vfs: Vfs, manifest: DeltaManifest): void {
  try {
    vfs.write(S3_STATE_PATH, JSON.stringify(manifest))
  } catch {
    // best-effort state cache
  }
}

function stampString(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
}

async function computeTreeHash(files: Record<string, DeltaManifestEntry>): Promise<string> {
  const lines = Object.keys(files)
    .sort()
    .map((p) => `${p}\0${files[p].sha256}\0${files[p].text ? 't' : 'b'}`)
    .join('\n')
  return sha256Hex(enc.encode(lines))
}

/**
 * Incrementally sync the workspace to S3 with content-addressed packed deltas:
 * - Zero changes -> 0 PUTs, 0 bytes uploaded
 * - Any number of edits -> at most 2 PUTs (1 compressed delta pack + 1 tiny manifest)
 */
export async function syncWorkspaceToS3(
  vfs: Vfs,
  config: S3Config,
): Promise<SyncResult | { error: string }> {
  const target = configTarget(config)
  const rawPrev = readLocalState(vfs)
  const prev = rawPrev !== null && (rawPrev.target === undefined || rawPrev.target === target) ? rawPrev : null
  const prevByHash = new Map<string, string>() // sha256 -> packKey
  if (prev !== null) {
    for (const entry of Object.values(prev.files)) {
      prevByHash.set(entry.sha256, entry.pack)
    }
  }

  const allPaths = vfs.listAllFiles()
  let excludedFiles = 0
  let excludedBytes = 0
  let totalLogicalBytes = 0
  let reusedFiles = 0
  let changedFiles = 0

  const nextFiles: Record<string, DeltaManifestEntry> = {}
  /** Unique new content blobs keyed by sha256 (deduplicated across identical files!) */
  const newBlobs: VfsFileMap = {}
  const pendingPackEntries: Array<{ path: string; sha256: string; size: number; text: boolean }> = []

  for (let i = 0; i < allPaths.length; i++) {
    const path = allPaths[i]
    if (isSyncExcluded(path)) {
      excludedFiles++
      excludedBytes += vfs.stat(path)?.size ?? 0
      continue
    }
    const bytes = vfs.readBytes(path)
    if (bytes === null) continue
    totalLogicalBytes += bytes.byteLength
    const isText = vfs.isText(path)
    const sha256 = await hashVfsFile(vfs, path, bytes)
    const existingPack = prevByHash.get(sha256)
    if (existingPack !== undefined) {
      nextFiles[path] = { sha256, pack: existingPack, size: bytes.byteLength, text: isText }
      reusedFiles++
    } else {
      changedFiles++
      if (newBlobs[sha256] === undefined) {
        newBlobs[sha256] = bytes
      }
      pendingPackEntries.push({ path, sha256, size: bytes.byteLength, text: isText })
    }
  }

  const pendingPaths = new Set(pendingPackEntries.map((e) => e.path))
  let deletedFiles = 0
  if (prev !== null) {
    for (const oldPath of Object.keys(prev.files)) {
      if (nextFiles[oldPath] === undefined && !pendingPaths.has(oldPath)) {
        deletedFiles++
      }
    }
  }

  // Assign a placeholder pack for treeHash computation (treeHash depends only on path+sha256+kind)
  for (const item of pendingPackEntries) {
    nextFiles[item.path] = { sha256: item.sha256, pack: '', size: item.size, text: item.text }
  }
  const treeHash = await computeTreeHash(nextFiles)

  if (prev !== null && prev.treeHash === treeHash) {
    const uniquePacks = new Set(Object.values(prev.files).map((f) => f.pack))
    return {
      unchanged: true,
      manifestKey: null,
      packKey: null,
      putCount: 0,
      uploadedBytes: 0,
      reusedFiles,
      changedFiles: 0,
      deletedFiles: 0,
      excludedFiles,
      excludedBytes,
      totalLogicalBytes,
      bandwidthSavedPct: 100,
      packCount: uniquePacks.size,
    }
  }

  let putCount = 0
  let uploadedBytes = 0
  let packKey: string | null = null

  if (Object.keys(newBlobs).length > 0) {
    const slab = encodeVfsSlab(newBlobs)
    const compressedPack = gzipSync(slab, { level: 9 })
    const packSha = (await sha256Hex(compressedPack)).slice(0, 24)
    packKey = `packs/${packSha}.sclz`
    const packRes = await s3Fetch(config, 'PUT', packKey, {
      body: compressedPack,
      contentType: 'application/octet-stream',
    })
    if (!packRes.ok) {
      return { error: `S3 PUT ${packKey} failed — HTTP ${packRes.status}` }
    }
    putCount++
    uploadedBytes += compressedPack.byteLength
    putCachedPack(packKey, newBlobs, slab.byteLength)

    for (const item of pendingPackEntries) {
      nextFiles[item.path].pack = packKey
    }
  }

  const manifest: DeltaManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    target,
    treeHash,
    files: nextFiles,
  }
  const manifestBytes = gzipSync(enc.encode(JSON.stringify(manifest)), { level: 9 })
  const manifestKey = `manifests/delta-${stampString()}-${treeHash.slice(0, 8)}.json.gz`
  const manRes = await s3Fetch(config, 'PUT', manifestKey, {
    body: manifestBytes,
    contentType: 'application/gzip',
  })
  if (!manRes.ok) {
    return { error: `S3 PUT ${manifestKey} failed — HTTP ${manRes.status}` }
  }
  putCount++
  uploadedBytes += manifestBytes.byteLength

  invalidateListCache(config)
  writeLocalState(vfs, manifest)
  const uniquePacks = new Set(Object.values(nextFiles).map((f) => f.pack))
  const savedPct =
    totalLogicalBytes > 0
      ? Math.max(0, Math.min(100, Number((((totalLogicalBytes - uploadedBytes) / totalLogicalBytes) * 100).toFixed(1))))
      : 0

  return {
    unchanged: false,
    manifestKey,
    packKey,
    putCount,
    uploadedBytes,
    reusedFiles,
    changedFiles,
    deletedFiles,
    excludedFiles,
    excludedBytes,
    totalLogicalBytes,
    bandwidthSavedPct: savedPct,
    packCount: uniquePacks.size,
  }
}

/**
 * Restore a workspace from a delta manifest key (relative to config.prefix or full bucket key).
 * Uses the local immutable pack cache so unchanged packs incur ZERO S3 GET requests!
 */
export async function loadDeltaFromS3(
  vfs: Vfs,
  config: S3Config,
  manifestKey: string,
): Promise<LoadDeltaResult | { error: string }> {
  const prefix = config.prefix ?? 'cell/'
  const relKey = manifestKey.startsWith(prefix) ? manifestKey.slice(prefix.length) : manifestKey
  const res = await s3Fetch(config, 'GET', relKey)
  if (!res.ok) return { error: `S3 GET ${relKey} failed — HTTP ${res.status}` }

  const manBuf = new Uint8Array(await res.arrayBuffer())
  let downloadedBytes = manBuf.byteLength
  let manifest: DeltaManifest
  try {
    manifest = JSON.parse(dec.decode(gunzipSync(manBuf))) as DeltaManifest
  } catch (err) {
    return { error: `corrupt delta manifest: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (manifest.version !== 1 || !manifest.files) {
    return { error: 'unsupported delta manifest version' }
  }

  const neededPacks = [...new Set(Object.values(manifest.files).map((f) => f.pack).filter(Boolean))]
  const packData = new Map<string, VfsFileMap>()
  let packsFetched = 0
  let packsFromCache = 0

  try {
    await Promise.all(
      neededPacks.map(async (pk) => {
        const cached = getCachedPack(pk)
        if (cached !== undefined) {
          packData.set(pk, cached)
          packsFromCache++
          return
        }
        const pRes = await s3Fetch(config, 'GET', pk)
        if (!pRes.ok) throw new Error(`S3 GET ${pk} failed — HTTP ${pRes.status}`)
        const gz = new Uint8Array(await pRes.arrayBuffer())
        downloadedBytes += gz.byteLength
        const slab = gunzipSync(gz)
        const blobs = decodeVfsSlab(slab)
        if (blobs === null) throw new Error(`corrupt SCL1 pack ${pk}`)
        putCachedPack(pk, blobs, slab.byteLength)
        packData.set(pk, blobs)
        packsFetched++
      }),
    )
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }

  const restoredFiles: VfsFileMap = {}
  let totalBytes = 0
  for (const [rawPath, entry] of Object.entries(manifest.files)) {
    if (rawPath.split('/').includes('..')) continue
    const path = vfsPath.normalize(rawPath)
    if (path === '/') continue
    const blobs = packData.get(entry.pack)
    const raw = blobs?.[entry.sha256]
    if (raw === undefined) return { error: `missing blob ${entry.sha256.slice(0, 12)} in pack ${entry.pack}` }
    if (entry.text) {
      const text = typeof raw === 'string' ? raw : dec.decode(raw)
      restoredFiles[path] = text
      totalBytes += text.length
    } else {
      const bytes = typeof raw === 'string' ? enc.encode(raw) : raw.slice()
      restoredFiles[path] = bytes
      totalBytes += bytes.byteLength
    }
  }

  vfs.restore(restoredFiles)
  writeLocalState(vfs, { ...manifest, target: manifest.target ?? configTarget(config) })
  return {
    manifestKey: relKey,
    files: Object.keys(restoredFiles).length,
    bytes: totalBytes,
    packsFetched,
    packsFromCache,
    downloadedBytes,
  }
}

/**
 * Compact fragmented delta packs into 1 consolidated base pack and batch-delete
 * all unreferenced packs & old manifests using S3's free multi-object DELETE.
 */
export async function compactS3Workspace(
  vfs: Vfs,
  config: S3Config,
): Promise<CompactResult | { error: string }> {
  const prefix = config.prefix ?? 'cell/'
  const allPaths = vfs.listAllFiles()
  const blobs: VfsFileMap = {}
  const entries: Record<string, DeltaManifestEntry> = {}

  for (let i = 0; i < allPaths.length; i++) {
    const path = allPaths[i]
    if (isSyncExcluded(path)) continue
    const bytes = vfs.readBytes(path)
    if (bytes === null) continue
    const sha256 = await hashVfsFile(vfs, path, bytes)
    if (blobs[sha256] === undefined) blobs[sha256] = bytes
    entries[path] = { sha256, pack: '', size: bytes.byteLength, text: vfs.isText(path) }
  }

  const slab = encodeVfsSlab(blobs)
  const compressed = gzipSync(slab, { level: 9 })
  const packSha = (await sha256Hex(compressed)).slice(0, 24)
  const packKey = `packs/${packSha}.sclz`

  const putPack = await s3Fetch(config, 'PUT', packKey, {
    body: compressed,
    contentType: 'application/octet-stream',
  })
  if (!putPack.ok) return { error: `S3 PUT ${packKey} failed — HTTP ${putPack.status}` }
  putCachedPack(packKey, blobs, slab.byteLength)

  for (const e of Object.values(entries)) e.pack = packKey
  const treeHash = await computeTreeHash(entries)
  const manifest: DeltaManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    target: configTarget(config),
    treeHash,
    files: entries,
  }
  const manGz = gzipSync(enc.encode(JSON.stringify(manifest)), { level: 9 })
  const manifestKey = `manifests/compact-${stampString()}-${treeHash.slice(0, 8)}.json.gz`
  const putMan = await s3Fetch(config, 'PUT', manifestKey, {
    body: manGz,
    contentType: 'application/gzip',
  })
  if (!putMan.ok) return { error: `S3 PUT ${manifestKey} failed — HTTP ${putMan.status}` }

  invalidateListCache(config)
  writeLocalState(vfs, manifest)

  // Garbage-collect obsolete packs & old manifests via batch DELETE
  const livePackFull = `${prefix}${packKey}`
  const liveManFull = `${prefix}${manifestKey}`
  const [packList, manList] = await Promise.all([
    listS3Keys(config, 'packs/'),
    listS3Keys(config, 'manifests/'),
  ])
  const stale: string[] = []
  if (!('error' in packList)) {
    for (const k of packList.keys) if (k !== livePackFull) stale.push(k)
  }
  if (!('error' in manList)) {
    for (const k of manList.keys) if (k !== liveManFull) stale.push(k)
  }
  const gc = await s3DeleteObjects(config, stale)
  invalidateListCache(config)
  if (gc.error) return { error: `compacted, but GC failed: ${gc.error}` }

  return {
    manifestKey,
    packKey,
    files: Object.keys(entries).length,
    packedBytes: compressed.byteLength,
    deletedObjects: gc.deleted,
  }
}
