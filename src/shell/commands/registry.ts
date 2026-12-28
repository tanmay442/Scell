import { gunzipSync } from 'fflate'
import { satisfies, valid, validRange, compare } from 'semver'
import { untar, type TarEntry } from './untar'

/**
 * npm registry client for the browser. registry.npmjs.org serves CORS on
 * GET, so metadata and tarballs come straight over HTTPS — no proxy.
 * Uses abbreviated install metadata (application/vnd.npm.install-v1+json,
 * ~10-30x smaller payloads), in-flight promise deduplication, and caches
 * already-extracted tar entries per tarball URL.
 */

const REGISTRY = 'https://registry.npmjs.org'
const ABBREV_ACCEPT = 'application/vnd.npm.install-v1+json, application/json;q=0.9'

export interface RegistryVersion {
  version: string
  dist: { tarball: string; shasum?: string }
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  bin?: string | Record<string, string>
  deprecated?: string
}

export interface RegistryMetadata {
  'dist-tags'?: Record<string, string>
  versions: Record<string, RegistryVersion>
}

const metadataCache = new Map<string, RegistryMetadata>()
const metadataInFlight = new Map<string, Promise<RegistryMetadata>>()
const entriesCache = new Map<string, TarEntry[]>()
const entriesInFlight = new Map<string, Promise<TarEntry[]>>()

const HEX_TABLE: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))

export async function fetchMetadata(name: string): Promise<RegistryMetadata> {
  const cached = metadataCache.get(name)
  if (cached !== undefined) return cached
  const inflight = metadataInFlight.get(name)
  if (inflight !== undefined) return inflight

  const promise = (async () => {
    const response = await fetch(`${REGISTRY}/${encodeURIComponent(name).replace('%40', '@')}`, {
      headers: { Accept: ABBREV_ACCEPT },
    })
    if (!response.ok) {
      throw new Error(
        response.status === 404
          ? `npm ERR! 404 Not Found - GET ${REGISTRY}/${name}`
          : `npm ERR! ${response.status} fetching ${name}`,
      )
    }
    const metadata = (await response.json()) as RegistryMetadata
    metadataCache.set(name, metadata)
    return metadata
  })().finally(() => {
    metadataInFlight.delete(name)
  })

  metadataInFlight.set(name, promise)
  return promise
}

export function pickVersion(metadata: RegistryMetadata, range?: string): RegistryVersion {
  const versions = metadata.versions
  if (!range || range === 'latest') {
    const latest = metadata['dist-tags']?.latest
    if (latest && versions[latest]) return versions[latest]
    const keys = Object.keys(versions)
    if (keys.length === 0) throw new Error(`npm ERR! no versions for package`)
    return versions[keys[keys.length - 1]]
  }
  if (valid(range)) {
    const exact = versions[range]
    if (!exact) throw new Error(`npm ERR! no matching version ${range}`)
    return exact
  }
  if (!validRange(range)) {
    throw new Error(`npm ERR! Invalid version range: ${range}`)
  }
  // Single-pass O(V) max over satisfying versions (avoids O(V log V) sort + coerce)
  const includePrerelease = range.includes('-')
  let best: string | null = null
  const keys = Object.keys(versions)
  for (let i = 0; i < keys.length; i++) {
    const v = keys[i]
    if (!satisfies(v, range, { includePrerelease })) continue
    if (best === null || compare(v, best) > 0) best = v
  }
  const pick = best ?? metadata['dist-tags']?.latest
  if (!pick || !versions[pick]) throw new Error(`npm ERR! No matching version found for ${range}`)
  return versions[pick]
}

async function sha1hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes as BufferSource))
  let hex = ''
  for (let i = 0; i < digest.length; i++) hex += HEX_TABLE[digest[i]]
  return hex
}

export async function fetchTarballEntries(version: RegistryVersion, name: string): Promise<TarEntry[]> {
  const url = version.dist.tarball
  const cached = entriesCache.get(url)
  if (cached !== undefined) return cached
  const inflight = entriesInFlight.get(url)
  if (inflight !== undefined) return inflight

  const promise = (async () => {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`npm ERR! ${response.status} fetching tarball for ${name}@${version.version}`)
    const tgz = new Uint8Array(await response.arrayBuffer())
    if (version.dist.shasum) {
      const actual = await sha1hex(tgz)
      if (actual !== version.dist.shasum) {
        throw new Error(`npm ERR! integrity mismatch for ${name}@${version.version} (want ${version.dist.shasum}, got ${actual})`)
      }
    }
    const entries = untar(gunzipSync(tgz), { stripFirstSegment: true })
    entriesCache.set(url, entries)
    return entries
  })().finally(() => {
    entriesInFlight.delete(url)
  })

  entriesInFlight.set(url, promise)
  return promise
}
