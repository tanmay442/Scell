import type { Vfs, VfsFileMap } from './types'
import { vfsPath } from './types'
import { encodeVfsSlab, decodeVfsSlab } from './persistence'
import { bytesEqual } from './vfs'

/**
 * Pure-V8 instant VFS checkpoints using the SCL1 binary slab codec.
 * Enables atomic time-travel rollback, diff inspection, and pre-turn
 * safety snapshots for AI agents with ~1-10ms overhead and zero host I/O.
 */

export interface CheckpointMeta {
  id: string
  label: string
  createdAt: string
  rootDir: string
  fileCount: number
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

interface StoredCheckpoint {
  meta: CheckpointMeta
  slab: Uint8Array
}

function isExcludedFromCheckpoint(path: string): boolean {
  // Never roll back agent transcripts, config, secrets, or job logs
  return path === '/home/user/.cell' || path.startsWith('/home/user/.cell/')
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

function sameValue(a: string | Uint8Array, b: string | Uint8Array): boolean {
  if (typeof a === 'string' && typeof b === 'string') return a === b
  if (a instanceof Uint8Array && b instanceof Uint8Array) return bytesEqual(a, b)
  return false
}

export class VfsCheckpointManager {
  private readonly vfs: Vfs
  private readonly maxCheckpoints: number
  private readonly store = new Map<string, StoredCheckpoint>()
  private readonly order: string[] = []
  private seq = 0

  constructor(vfs: Vfs, opts?: { maxCheckpoints?: number }) {
    this.vfs = vfs
    this.maxCheckpoints = opts?.maxCheckpoints ?? 25
  }

  save(label = 'checkpoint', rootDir = '/home/user'): CheckpointMeta {
    const normRoot = vfsPath.normalize(rootDir)
    const map = captureSubtree(this.vfs, normRoot)
    const slab = encodeVfsSlab(map)
    const id = `cp-${++this.seq}-${Date.now().toString(36)}`
    const meta: CheckpointMeta = {
      id,
      label: label.slice(0, 120),
      createdAt: new Date().toISOString(),
      rootDir: normRoot,
      fileCount: Object.keys(map).length,
      slabBytes: slab.byteLength,
      revision: this.vfs.revision ? this.vfs.revision() : 0,
    }
    this.store.set(id, { meta, slab })
    this.order.push(id)
    while (this.order.length > this.maxCheckpoints) {
      const oldest = this.order.shift()
      if (oldest !== undefined) this.store.delete(oldest)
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

  diff(id: string): CheckpointDiff | { error: string } {
    const item = this.store.get(id)
    if (item === undefined) return { error: `unknown checkpoint '${id}'` }
    const saved = decodeVfsSlab(item.slab)
    if (saved === null) return { error: `corrupt checkpoint slab '${id}'` }
    const current = captureSubtree(this.vfs, item.meta.rootDir)

    const added: string[] = []
    const modified: string[] = []
    const removed: string[] = []

    for (const [p, curVal] of Object.entries(current)) {
      const prevVal = saved[p]
      if (prevVal === undefined) {
        added.push(p)
      } else if (!sameValue(prevVal, curVal)) {
        modified.push(p)
      }
    }
    for (const p of Object.keys(saved)) {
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
    const saved = decodeVfsSlab(item.slab)
    if (saved === null) return { error: `corrupt checkpoint slab '${id}'` }
    const current = captureSubtree(this.vfs, item.meta.rootDir)

    let restored = 0
    let removed = 0
    let unchanged = 0

    // 1. Delete files created after the checkpoint
    for (const p of Object.keys(current)) {
      if (saved[p] === undefined) {
        this.vfs.delete(p)
        removed++
      }
    }
    // 2. Restore modified or deleted files (leave untouched files alone)
    for (const [p, val] of Object.entries(saved)) {
      const cur = current[p]
      if (cur !== undefined && sameValue(cur, val)) {
        unchanged++
        continue
      }
      if (typeof val === 'string') this.vfs.write(p, val)
      else this.vfs.writeBytes(p, val)
      restored++
    }
    return { restored, removed, unchanged }
  }
}
