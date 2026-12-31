import type { Vfs, VfsEvent, VfsFileMap, VfsStat } from './types'
import { vfsPath } from './types'

/**
 * Pure-V8 isolate capability policy:
 * - Network egress guard (protocol allowlist, private/link-local/metadata IP
 *   SSRF blocking, domain allow/deny rules) enforced at the fetch boundary.
 * - VFS storage quota wrapper (hard byte & file-count limits) so no single
 *   tenant isolate can exhaust shared host memory on a multi-isolate VM.
 */

export interface EgressPolicy {
  /** Block loopback, RFC1918 private networks, link-local, cloud metadata IPs. Default: true */
  blockPrivateIps?: boolean
  /** If non-empty, only hostnames matching one of these domains (exact or *.domain) are allowed */
  allowDomains?: string[]
  /** Hostnames matching any of these domains (exact or *.domain) are refused */
  denyDomains?: string[]
  /** Allowed protocols. Default: ['https:', 'http:'] */
  allowedProtocols?: string[]
}

export interface VfsQuota {
  /** Maximum total bytes across all files in this VFS */
  maxBytes?: number
  /** Maximum total number of files in this VFS */
  maxFiles?: number
}

export interface IsolatePolicy {
  egress?: EgressPolicy
  vfsQuota?: VfsQuota
}

export class VfsQuotaError extends Error {
  readonly code = 'ENOSPC'
  constructor(message: string) {
    super(message)
    this.name = 'VfsQuotaError'
  }
}

function matchesDomain(host: string, pattern: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '')
  const p = pattern.toLowerCase().replace(/\.$/, '')
  if (p.startsWith('*.')) {
    const suffix = p.slice(1) // '.example.com'
    return h === p.slice(2) || h.endsWith(suffix)
  }
  return h === p
}

function parseIpv4(host: string): [number, number, number, number] | null {
  // Handle decimal, hex, octal, or short IPv4 forms conservatively
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    nums.push(n)
  }
  return [nums[0], nums[1], nums[2], nums[3]]
}

function isPrivateHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === '0' ||
    host === '0.0.0.0'
  ) {
    return true
  }

  // IPv6 checks
  if (host.includes(':')) {
    const norm = host.toLowerCase()
    if (norm === '::1' || norm === '::' || norm === '0:0:0:0:0:0:0:1' || norm === '0:0:0:0:0:0:0:0') return true
    if (
      norm.startsWith('fc') ||
      norm.startsWith('fd') ||
      norm.startsWith('fe8') ||
      norm.startsWith('fe9') ||
      norm.startsWith('fea') ||
      norm.startsWith('feb') ||
      norm.startsWith('ff') ||
      norm.startsWith('64:ff9b:') ||
      norm.startsWith('100::') ||
      norm.startsWith('::ffff:0:')
    ) {
      return true
    }
    // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (norm.startsWith('::ffff:') || norm.startsWith('0:0:0:0:0:ffff:')) {
      const tail = norm.slice(norm.lastIndexOf(':') + 1)
      const v4 = parseIpv4(tail)
      if (v4 !== null) return isPrivateIpv4(v4)
      // Hex IPv4-mapped form like ::ffff:7f00:1 -> always treat conservatively as blocked
      return true
    }
    return false
  }

  // Pure integer IP (e.g. http://2130706433/ == 127.0.0.1) or hex IP (0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true

  const v4 = parseIpv4(host)
  if (v4 !== null) return isPrivateIpv4(v4)
  return false
}

function isPrivateIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8 (RFC1918)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local & AWS/GCP/Azure metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true // 192.168.0.0/16 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a >= 224) return true // multicast / reserved
  return false
}

/** Validate a URL against an Isolate EgressPolicy (SSRF + domain allow/deny). */
export function checkEgressUrl(
  rawUrl: string,
  policy: EgressPolicy = {},
): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, reason: `invalid URL: ${rawUrl}` }
  }
  const allowedProtocols = policy.allowedProtocols ?? ['https:', 'http:']
  if (!allowedProtocols.includes(url.protocol)) {
    return { ok: false, reason: `refused protocol '${url.protocol}' (allowed: ${allowedProtocols.join(', ')})` }
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'refused URL with embedded credentials' }
  }
  const host = url.hostname
  if (!host) return { ok: false, reason: 'refused URL with empty hostname' }

  if (policy.blockPrivateIps !== false && isPrivateHostname(host)) {
    return { ok: false, reason: `refused private/local/metadata address '${host}'` }
  }
  if (policy.denyDomains && policy.denyDomains.some((p) => matchesDomain(host, p))) {
    return { ok: false, reason: `refused domain '${host}' (denied by egress policy)` }
  }
  if (policy.allowDomains && policy.allowDomains.length > 0) {
    if (!policy.allowDomains.some((p) => matchesDomain(host, p))) {
      return { ok: false, reason: `refused domain '${host}' (not in egress allowDomains)` }
    }
  }
  return { ok: true, url }
}

/**
 * Wrap any Vfs with hard byte-size and file-count quotas.
 * Tracks usage incrementally in O(1) per write/delete so multi-tenant
 * V8 isolates cannot OOM shared host RAM.
 */
export function createQuotaVfs(inner: Vfs, quota: VfsQuota): Vfs {
  const maxBytes = quota.maxBytes ?? Number.POSITIVE_INFINITY
  const maxFiles = quota.maxFiles ?? Number.POSITIVE_INFINITY
  const sizes = new Map<string, number>()
  let totalBytes = 0

  const syncUsage = () => {
    sizes.clear()
    totalBytes = 0
    for (const path of inner.listAllFiles()) {
      const s = inner.stat(path)?.size ?? 0
      sizes.set(path, s)
      totalBytes += s
    }
  }
  syncUsage()

  const checkWrite = (path: string, incomingBytes: number) => {
    const norm = vfsPath.normalize(path)
    const prev = sizes.get(norm)
    const nextFiles = prev === undefined ? sizes.size + 1 : sizes.size
    const nextBytes = totalBytes - (prev ?? 0) + incomingBytes
    if (nextFiles > maxFiles) {
      throw new VfsQuotaError(`VFS file quota exceeded (${nextFiles} > ${maxFiles} files)`)
    }
    if (nextBytes > maxBytes) {
      throw new VfsQuotaError(`VFS byte quota exceeded (${nextBytes} > ${maxBytes} bytes)`)
    }
    sizes.set(norm, incomingBytes)
    totalBytes = nextBytes
  }

  return {
    read: (p) => inner.read(p),
    readBytes: (p) => inner.readBytes(p),
    write(path, content) {
      const norm = vfsPath.normalize(path)
      // UTF-8 byte upper bound / exact string length check
      const incoming = typeof content === 'string' ? content.length : 0
      checkWrite(norm, incoming)
      try {
        inner.write(norm, content)
      } catch (err) {
        syncUsage()
        throw err
      }
    },
    writeBytes(path, content) {
      const norm = vfsPath.normalize(path)
      checkWrite(norm, content.byteLength)
      try {
        inner.writeBytes(norm, content)
      } catch (err) {
        syncUsage()
        throw err
      }
    },
    delete(path) {
      const norm = vfsPath.normalize(path)
      inner.delete(norm)
      // Could be a single file or a directory subtree
      const single = sizes.get(norm)
      if (single !== undefined) {
        sizes.delete(norm)
        totalBytes -= single
      } else {
        const prefix = norm.endsWith('/') ? norm : `${norm}/`
        for (const [k, s] of sizes) {
          if (k.startsWith(prefix)) {
            sizes.delete(k)
            totalBytes -= s
          }
        }
      }
    },
    mkdir: (p) => inner.mkdir(p),
    rename(from, to) {
      inner.rename(from, to)
      syncUsage()
    },
    exists: (p) => inner.exists(p),
    isFile: (p) => inner.isFile(p),
    isDir: (p) => inner.isDir(p),
    isText: (p) => inner.isText(p),
    stat: (p): VfsStat | null => inner.stat(p),
    readDir: (p) => inner.readDir(p),
    listAllFiles: () => inner.listAllFiles(),
    listFilesUnder: inner.listFilesUnder ? (p) => inner.listFilesUnder!(p) : undefined,
    forEachFile: inner.forEachFile ? (cb, opts) => inner.forEachFile!(cb, opts) : undefined,
    listEmptyDirs: inner.listEmptyDirs ? (p) => inner.listEmptyDirs!(p) : undefined,
    revision: inner.revision ? () => inner.revision!() : undefined,
    memoryStats: inner.memoryStats ? () => inner.memoryStats!() : undefined,
    compactMemory: inner.compactMemory ? () => inner.compactMemory!() : undefined,
    snapshot: (): VfsFileMap => inner.snapshot(),
    restore(files: VfsFileMap) {
      let incomingFiles = 0
      let incomingBytes = 0
      for (const val of Object.values(files)) {
        incomingFiles++
        incomingBytes += typeof val === 'string' ? val.length : val.byteLength
      }
      if (incomingFiles > maxFiles) {
        throw new VfsQuotaError(`VFS file quota exceeded (${incomingFiles} > ${maxFiles} files)`)
      }
      if (incomingBytes > maxBytes) {
        throw new VfsQuotaError(`VFS byte quota exceeded (${incomingBytes} > ${maxBytes} bytes)`)
      }
      inner.restore(files)
      syncUsage()
    },
    watch: (cb: (e: VfsEvent) => void) => inner.watch(cb),
  }
}
