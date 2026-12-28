import { openDB, type IDBPDatabase } from 'idb'
import type { VfsFileMap, VfsPersistence } from './types'

const STORE = 'files'
/** out-of-band tombstone store: survives full file wipes (P0-9) */
const META_STORE = 'meta'
const SEED_FLAG = 'seeded'

/**
 * IndexedDB-backed persistence: one object store, path -> content.
 *
 * Everything persists — node_modules included. Saves are INCREMENTAL
 * (upserts + deletes, no clear-and-rewrite), which is what makes a
 * multi-hundred-MB workspace survivable; the full-rewrite save exists only
 * as the fallback for backends without saveChanges. Load reads the whole
 * store in ONE pass (getAll + getAllKeys) so a 5000-file boot stays fast.
 *
 * Degrades to a no-op when IndexedDB is unavailable (private mode, odd
 * embeds) — losing persistence is sad, crashing the app is worse.
 */
/**
 * Out-of-band seed tombstone (P0-9): an empty file image is ambiguous —
 * fresh browser or deliberate full wipe (autosave converges deletions, so a
 * wiped workspace loads as null exactly like a fresh one). The flag lives in
 * a separate object store the file wipe never touches. Best-effort: private
 * mode without IndexedDB simply always reports unseeded.
 */
const sharedDbPromises = new Map<string, Promise<IDBPDatabase>>()

function openSharedDb(dbName: string): Promise<IDBPDatabase> | null {
  if (typeof indexedDB === 'undefined') return null
  let pending = sharedDbPromises.get(dbName)
  if (pending === undefined) {
    pending = openDB(dbName, 2, {
      upgrade(database) {
        if (!database.objectStoreNames.contains(STORE)) database.createObjectStore(STORE)
        if (!database.objectStoreNames.contains(META_STORE)) database.createObjectStore(META_STORE)
      },
    }).catch((err) => {
      sharedDbPromises.delete(dbName)
      throw err
    })
    sharedDbPromises.set(dbName, pending)
  }
  return pending
}

export async function loadSeedFlag(dbName = 'cell-workspace-v2'): Promise<boolean> {
  try {
    const conn = openSharedDb(dbName)
    if (!conn) return false
    const database = await conn
    if (!database.objectStoreNames.contains(META_STORE)) return false
    return (await database.get(META_STORE, SEED_FLAG)) === true
  } catch {
    return false
  }
}

export async function saveSeedFlag(dbName = 'cell-workspace-v2'): Promise<void> {
  try {
    const conn = openSharedDb(dbName)
    if (!conn) return
    const database = await conn
    if (!database.objectStoreNames.contains(META_STORE)) return
    await database.put(META_STORE, true, SEED_FLAG)
  } catch {
    // private mode — persistence is best-effort anyway
  }
}

export function createIdbPersistence(dbName = 'cell-workspace-v2'): VfsPersistence {
  function db(): Promise<IDBPDatabase> | null {
    return openSharedDb(dbName)
  }

  return {
    async saveChanges(upserts: VfsFileMap, deletes: string[]) {
      const conn = db()
      if (!conn) return
      const database = await conn
      if (database.objectStoreNames.contains(STORE)) {
        const tx = database.transaction(STORE, 'readwrite')
        const store = tx.objectStore(STORE)
        // Fire-and-forget into the IDB transaction (zero per-key Promise.all wrappers);
        // `await tx.done` commits and awaits every queued put/delete atomically.
        for (let i = 0; i < deletes.length; i++) void store.delete(deletes[i])
        for (const path in upserts) {
          if (Object.prototype.hasOwnProperty.call(upserts, path)) {
            void store.put(upserts[path], path)
          }
        }
        await tx.done
      }
    },
    async load() {
      try {
        const conn = db()
        if (!conn) return null
        const database = await conn
        const [keys, values] = await Promise.all([
          database.getAllKeys(STORE),
          database.getAll(STORE),
        ])
        if (keys.length === 0) return null
        const files: Record<string, string | Uint8Array> = {}
        let count = 0
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i]
          const value = values[i]
          if (typeof key === 'string' && (typeof value === 'string' || value instanceof Uint8Array)) {
            files[key] = value
            count++
          }
        }
        return count > 0 ? files : null
      } catch {
        return null
      }
    },
    async save(files) {
      const conn = db()
      if (!conn) return
      const database = await conn
      // write-then-swap (P0-8): new keys land first; stale keys removed after.
      const oldKeys = (await database.getAllKeys(STORE)) as string[]
      const tx = database.transaction(STORE, 'readwrite')
      const store = tx.objectStore(STORE)
      const fresh = new Set<string>()
      for (const path in files) {
        if (Object.prototype.hasOwnProperty.call(files, path)) {
          fresh.add(path)
          void store.put(files[path], path)
        }
      }
      await tx.done
      const stale: string[] = []
      for (let i = 0; i < oldKeys.length; i++) {
        const key = oldKeys[i]
        if (typeof key === 'string' && !fresh.has(key)) stale.push(key)
      }
      if (stale.length > 0) {
        const sweep = database.transaction(STORE, 'readwrite')
        const sweepStore = sweep.objectStore(STORE)
        for (let i = 0; i < stale.length; i++) void sweepStore.delete(stale[i])
        await sweep.done
      }
    },
  }
}

/**
 * Compact contiguous binary slab codec for VfsFileMap (used by OPFS persistence
 * & fast workspace snapshots): single ArrayBuffer read/write avoids 5,000+
 * IndexedDB structured-clone transactions on boot.
 * Format: [magic 'SCL1' (4B)] [count (u32)] followed by count entries of:
 *   [kind (u8: 0=utf8 text, 1=bytes)] [pathLen (u32)] [dataLen (u32)] [pathBytes] [dataBytes]
 */
const SLAB_MAGIC = 0x314c4353 // 'SCL1' little-endian
const slabEnc = new TextEncoder()
const slabDec = new TextDecoder('utf-8', { fatal: false })

export function encodeVfsSlab(files: VfsFileMap): Uint8Array {
  const entries: { kind: number; pathBytes: Uint8Array; dataBytes: Uint8Array }[] = []
  let total = 8
  for (const path in files) {
    if (!Object.prototype.hasOwnProperty.call(files, path)) continue
    const val = files[path]
    const pathBytes = slabEnc.encode(path)
    const isText = typeof val === 'string'
    const dataBytes = isText ? slabEnc.encode(val) : val
    entries.push({ kind: isText ? 0 : 1, pathBytes, dataBytes })
    total += 9 + pathBytes.byteLength + dataBytes.byteLength
  }
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  view.setUint32(0, SLAB_MAGIC, true)
  view.setUint32(4, entries.length, true)
  let off = 8
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    out[off++] = e.kind
    view.setUint32(off, e.pathBytes.byteLength, true)
    off += 4
    view.setUint32(off, e.dataBytes.byteLength, true)
    off += 4
    out.set(e.pathBytes, off)
    off += e.pathBytes.byteLength
    out.set(e.dataBytes, off)
    off += e.dataBytes.byteLength
  }
  return out
}

export function decodeVfsSlab(slab: Uint8Array): VfsFileMap | null {
  if (slab.byteLength < 8) return null
  const view = new DataView(slab.buffer, slab.byteOffset, slab.byteLength)
  if (view.getUint32(0, true) !== SLAB_MAGIC) return null
  const count = view.getUint32(4, true)
  const files: VfsFileMap = {}
  let off = 8
  for (let i = 0; i < count; i++) {
    if (off + 9 > slab.byteLength) return null
    const kind = slab[off++]
    const pathLen = view.getUint32(off, true)
    off += 4
    const dataLen = view.getUint32(off, true)
    off += 4
    if (off + pathLen + dataLen > slab.byteLength) return null
    const path = slabDec.decode(slab.subarray(off, off + pathLen))
    off += pathLen
    const dataView = slab.subarray(off, off + dataLen)
    off += dataLen
    files[path] = kind === 0 ? slabDec.decode(dataView) : dataView.slice()
  }
  return count > 0 ? files : null
}
