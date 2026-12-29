import type { Vfs, VfsFileMap } from './types'
import { vfsPath } from './types'
import { bytesEqual } from './vfs'

/**
 * Pure-V8 content-addressed deduplicated VFS checkpoints.
 *
 * Instead of serializing a full uncompressed workspace slab on every save
 * (which grew linearly as O(checkpoints * workspaceSize) in RAM), all
 * checkpoints share a reference-counted content-addressed blob pool:
 * - Unchanged files across 25 checkpoints consume ZERO additional memory.
 * - `save()` hashes files in microseconds and increments refcounts.
 * - `diff()` compares content keys in O(1) per file without decoding slabs.
 * - Evicting an old checkpoint decrements refcounts and frees unreferenced blobs.
 */

export interface CheckpointMeta {
  id: string
  label: string
  createdAt: string
  rootDir: string
  fileCount: number
  /** Deduplicated delta bytes newly added by this checkpoint (plus index overhead) */
  slabBytes: number
  revision: number
}

export interface CheckpointDiff {
  id: string
  label: string
  added: string[]
  modified: string[]
  removed: string[]
  summary: string
}

export interface CheckpointMemoryStats {
  checkpointCount: number
  uniqueBlobs: number
  logicalBytes: number
  storedBytes: number
  dedupRatio: number
}

interface PooledBlob {
  content: string | Uint8Array
  size: number
  refCount: number
}

interface StoredCheckpoint {
  meta: CheckpointMeta
  /** path -> content-addressed key in blobPool */
  entries: Map<string, string>
  logicalBytes: number
}

function isExcludedFromCheckpoint(path: string): boolean {
  // Never roll back agent transcripts, config, secrets, or job logs
  return path === '/home/user/.cell' || path.startsWith('/home/user/.cell/')
}

/** Fast deterministic 64-bit-ish content key (2x 32-bit FNV-1a + type + length).
 * Collisions are checked via exact `sameValue` against the pooled blob so
 * distinct contents can NEVER alias in the pool. */
function hashContent(content: string | Uint8Array): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  if (typeof content === 'string') {
    const len = content.length
    for (let i = 0; i < len; i++) {
      const c = content.charCodeAt(i)
      h1 = Math.imul(h1 ^ c, 0x01000193)
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b)
    }
    return `s:${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`
  }
  const len = content.byteLength
  for (let i = 0; i < len; i++) {
    const b = content[i]
    h1 = Math.imul(h1 ^ b, 0x01000193)
    h2 = Math.imul(h2 ^ (b + i), 0x85ebca6b)
  }
  return `b:${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`
}

function contentSize(val: string | Uint8Array): number {
  return typeof val === 'string' ? val.length : val.byteLength
}

function sameValue(a: string | Uint8Array, b: string | Uint8Array): boolean {
  if (typeof a === 'string' && typeof b === 'string') return a === b
  if (a instanceof Uint8Array && b instanceof Uint8Array) return bytesEqual(a, b)
  return false
}

function captureSubtree(vfs: Vfs, rootDir: string): VfsFileMap {
  const normRoot = vfsPath.normalize(rootDir)
  const out: VfsFileMap = {}
  const paths = vfs.listFilesUnder ? vfs.listFilesUnder(normRoot) : vfs.listAllFiles()
  const prefix = normRoot === '/' ? '/' : `${normRoot}/`
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i]
    if (normRoot !== '/' && p !== normRoot && !p.startsWith(prefix)) continue
    if (isExcludedFromCheckpoint(p)) continue
    const text = vfs.read(p)
    if (text !== null) {
      out[p] = text
    } else {
      const bytes = vfs.readBytes(p)
      if (bytes !== null) out[p] = bytes
    }
  }
  return out
}

export class VfsCheckpointManager {
  private readonly vfs: Vfs
  private readonly maxCheckpoints: number
  private readonly store = new Map<string, StoredCheckpoint>()
  private readonly blobPool = new Map<string, PooledBlob>()
  private readonly order: string[] = []
  private seq = 0

  constructor(vfs: Vfs, opts?: { maxCheckpoints?: number }) {
    this.vfs = vfs
    this.maxCheckpoints = opts?.maxCheckpoints ?? 25
  }

  /** Intern content into the ref-counted blob pool, returning its collision-safe key and newly allocated bytes. */
  private intern(content: string | Uint8Array): { key: string; newBytes: number } {
    const baseKey = hashContent(content)
    let key = baseKey
    let suffix = 0
    for (;;) {
      const existing = this.blobPool.get(key)
      if (existing === undefined) {
        const stored = typeof content === 'string' ? content : content.slice()
        const size = contentSize(stored)
        this.blobPool.set(key, { content: stored, size, refCount: 1 })
        return { key, newBytes: size }
      }
      if (sameValue(existing.content, content)) {
        existing.refCount++
        return { key, newBytes: 0 }
      }
      key = `${baseKey}#${++suffix}`
    }
  }

  private release(entries: Map<string, string>): void {
    for (const key of entries.values()) {
      const blob = this.blobPool.get(key)
      if (blob === undefined) continue
      blob.refCount--
      if (blob.refCount <= 0) this.blobPool.delete(key)
    }
  }

  save(label = 'checkpoint', rootDir = '/home/user'): CheckpointMeta {
    const normRoot = vfsPath.normalize(rootDir)
    const map = captureSubtree(this.vfs, normRoot)
    const entries = new Map<string, string>()
    let logicalBytes = 0
    let addedBytes = 0

    for (const [p, val] of Object.entries(map)) {
      const { key, newBytes } = this.intern(val)
      entries.set(p, key)
      logicalBytes += contentSize(val)
      addedBytes += newBytes
    }

    const id = `cp-${++this.seq}-${Date.now().toString(36)}`
    const meta: CheckpointMeta = {
      id,
      label: label.slice(0, 120),
      createdAt: new Date().toISOString(),
      rootDir: normRoot,
      fileCount: entries.size,
      slabBytes: addedBytes + entries.size * 32,
      revision: this.vfs.revision ? this.vfs.revision() : 0,
    }
    this.store.set(id, { meta, entries, logicalBytes })
    this.order.push(id)
    while (this.order.length > this.maxCheckpoints) {
      const oldest = this.order.shift()
      if (oldest !== undefined) {
        const evicted = this.store.get(oldest)
        if (evicted !== undefined) {
          this.release(evicted.entries)
          this.store.delete(oldest)
        }
      }
    }
    return meta
  }

  list(): CheckpointMeta[] {
    const out: CheckpointMeta[] = []
    for (let i = this.order.length - 1; i >= 0; i--) {
      const item = this.store.get(this.order[i])
      if (item !== undefined) out.push(item.meta)
    }
    return out
  }

  get(id: string): CheckpointMeta | null {
    return this.store.get(id)?.meta ?? null
  }

  memoryStats(): CheckpointMemoryStats {
    let logicalBytes = 0
    for (const cp of this.store.values()) logicalBytes += cp.logicalBytes
    let storedBytes = 0
    for (const blob of this.blobPool.values()) storedBytes += blob.size
    return {
      checkpointCount: this.store.size,
      uniqueBlobs: this.blobPool.size,
      logicalBytes,
      storedBytes,
      dedupRatio: storedBytes > 0 ? Number((logicalBytes / storedBytes).toFixed(2)) : 1,
    }
  }

  diff(id: string): CheckpointDiff | { error: string } {
    const item = this.store.get(id)
    if (item === undefined) return { error: `unknown checkpoint '${id}'` }
    const current = captureSubtree(this.vfs, item.meta.rootDir)

    const added: string[] = []
    const modified: string[] = []
    const removed: string[] = []

    for (const [p, curVal] of Object.entries(current)) {
      const prevKey = item.entries.get(p)
      if (prevKey === undefined) {
        added.push(p)
      } else {
        const blob = this.blobPool.get(prevKey)
        if (blob === undefined || !sameValue(blob.content, curVal)) {
          modified.push(p)
        }
      }
    }
    for (const p of item.entries.keys()) {
      if (current[p] === undefined) removed.push(p)
    }
    added.sort()
    modified.sort()
    removed.sort()

    const lines: string[] = []
    for (const p of added) lines.push(`+ ${p}`)
    for (const p of modified) lines.push(`~ ${p}`)
    for (const p of removed) lines.push(`- ${p}`)
    const summary =
      lines.length === 0
        ? '(no changes since checkpoint)'
        : `${added.length} added, ${modified.length} modified, ${removed.length} removed\n${lines.join('\n')}`

    return { id, label: item.meta.label, added, modified, removed, summary }
  }

  restore(id: string): { restored: number; removed: number; unchanged: number } | { error: string } {
    const item = this.store.get(id)
    if (item === undefined) return { error: `unknown checkpoint '${id}'` }
    const current = captureSubtree(this.vfs, item.meta.rootDir)

    let restored = 0
    let removed = 0
    let unchanged = 0

    // 1. Delete files created after the checkpoint
    for (const p of Object.keys(current)) {
      if (!item.entries.has(p)) {
        this.vfs.delete(p)
        removed++
      }
    }
    // 2. Restore modified or deleted files (leave untouched files alone)
    for (const [p, key] of item.entries) {
      const blob = this.blobPool.get(key)
      if (blob === undefined) continue
      const cur = current[p]
      if (cur !== undefined && sameValue(cur, blob.content)) {
        unchanged++
        continue
      }
      if (typeof blob.content === 'string') this.vfs.write(p, blob.content)
      else this.vfs.writeBytes(p, blob.content.slice())
      restored++
    }
    return { restored, removed, unchanged }
  }
}
