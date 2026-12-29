import type { Vfs, VfsEvent, VfsFileMap, VfsMemoryStats, VfsStat } from './types'
import { vfsPath, isAlreadyNormalized } from './types'

interface FileNode {
  type: 'file'
  content: string | Uint8Array
  /** lazily-computed UTF-8 bytes for string files so repeated readBytes / payload builds don't re-encode */
  cachedBytes?: Uint8Array
  mtime: number
  /** pre-allocated stat object updated in place on mutation: zero heap allocation per stat() */
  stat: VfsStat
}

interface DirNode {
  type: 'dir'
  mtime: number
  children: Map<string, Node>
  stat: VfsStat
}

type Node = FileNode | DirNode

function newDir(): DirNode {
  const now = Date.now()
  return { type: 'dir', mtime: now, children: new Map(), stat: { type: 'dir', size: 0, mtime: now } }
}

function sizeOf(content: string | Uint8Array): number {
  return typeof content === 'string' ? content.length : content.byteLength
}

/** Word-wise byte-exact compare (reference equality lies for Uint8Array — P1-3). */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  const len = a.byteLength
  if (len !== b.byteLength) return false
  if (a === b) return true
  if (len === 0) return true
  if (a[0] !== b[0] || a[len - 1] !== b[len - 1]) return false
  let i = 0
  if (len >= 32 && (a.byteOffset & 3) === 0 && (b.byteOffset & 3) === 0) {
    const words = len >>> 2
    const wa = new Uint32Array(a.buffer, a.byteOffset, words)
    const wb = new Uint32Array(b.buffer, b.byteOffset, words)
    for (let w = 0; w < words; w++) {
      if (wa[w] !== wb[w]) return false
    }
    i = words << 2
  }
  for (; i < len; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameContent(a: string | Uint8Array, b: string | Uint8Array): boolean {
  if (typeof a === 'string' && typeof b === 'string') return a === b
  if (a instanceof Uint8Array && b instanceof Uint8Array) return bytesEqual(a, b)
  return false
}

const encoder = new TextEncoder()

/**
 * Dual-indexed, hit-first in-memory Vfs:
 * - Hierarchical DirNode tree for O(1) readDir and subtree pruning
 * - Flat `nodes` and `files` Maps probed BEFORE path normalization (zero string
 *   scanning on 99% of lookups, since every indexed key is already normalized)
 * - Pre-allocated per-node `VfsStat` (zero allocation per `stat()`)
 * - Cached sorted `listAllFiles()` invalidated only on structural changes
 * - Revision-cached `snapshot()` cloned via V8 C++ dictionary fast-copy
 * - Lazily cached UTF-8 bytes per FileNode so payload/git/shell reads don't re-encode
 * - Monotonic `revision()` for downstream incremental delta sync & caches
 */
/** Hard cap on derived UTF-8 cachedBytes across text FileNodes (4 MB) so
 * reading/executing large node_modules trees never doubles VFS heap memory. */
const MAX_CACHED_UTF8_BYTES = 4 * 1024 * 1024

export function createVfs(initial?: VfsFileMap): Vfs {
  const root: DirNode = newDir()
  const nodes = new Map<string, Node>([['/', root]])
  const files = new Map<string, FileNode>()
  const watchers = new Set<(e: VfsEvent) => void>()
  /** Insertion-ordered LRU of FileNodes holding derived `cachedBytes`. */
  const cachedBytesLru = new Set<FileNode>()
  let cachedBytesTotal = 0
  let sortedFilesCache: string[] | null = null
  let rev = 0

  function dropCachedBytes(node: FileNode): void {
    if (node.cachedBytes !== undefined) {
      cachedBytesTotal -= node.cachedBytes.byteLength
      node.cachedBytes = undefined
      cachedBytesLru.delete(node)
    }
  }

  function storeCachedBytes(node: FileNode, bytes: Uint8Array): void {
    if (bytes.byteLength > MAX_CACHED_UTF8_BYTES) return
    dropCachedBytes(node)
    while (cachedBytesTotal + bytes.byteLength > MAX_CACHED_UTF8_BYTES && cachedBytesLru.size > 0) {
      const oldest = cachedBytesLru.values().next().value
      if (oldest === undefined) break
      dropCachedBytes(oldest)
    }
    node.cachedBytes = bytes
    cachedBytesTotal += bytes.byteLength
    cachedBytesLru.add(node)
  }

  function emit(e: VfsEvent) {
    rev++
    for (const w of watchers) w(e)
  }

  /** Hit-first lookup: probes `nodes` directly without normalizing; only falls
   * back to `vfsPath.normalize` if missing AND the input wasn't already normalized. */
  function lookupNode(path: string): Node | undefined {
    const direct = nodes.get(path)
    if (direct !== undefined) return direct
    if (isAlreadyNormalized(path)) return undefined
    return nodes.get(vfsPath.normalize(path))
  }

  function lookupFile(path: string): FileNode | undefined {
    const direct = files.get(path)
    if (direct !== undefined) return direct
    if (isAlreadyNormalized(path)) return undefined
    return files.get(vfsPath.normalize(path))
  }

  function ensureDir(dirPath: string): DirNode {
    const existing = nodes.get(dirPath)
    if (existing !== undefined) {
      if (existing.type !== 'dir') {
        const seg = dirPath.slice(dirPath.lastIndexOf('/') + 1)
        throw new Error(`not a directory: ${seg} under ${dirPath}`)
      }
      return existing
    }
    const missing: string[] = []
    let curPath = dirPath
    let curNode: Node | undefined
    while (curPath !== '/') {
      curNode = nodes.get(curPath)
      if (curNode !== undefined) break
      missing.push(curPath)
      const slash = curPath.lastIndexOf('/')
      curPath = slash <= 0 ? '/' : curPath.slice(0, slash)
    }
    let cur: DirNode
    if (curPath === '/') {
      cur = root
    } else if (curNode!.type === 'dir') {
      cur = curNode!
    } else {
      const seg = curPath.slice(curPath.lastIndexOf('/') + 1)
      throw new Error(`not a directory: ${seg} under ${dirPath}`)
    }
    for (let i = missing.length - 1; i >= 0; i--) {
      const p = missing[i]
      const seg = p.slice(p.lastIndexOf('/') + 1)
      const created = newDir()
      cur.children.set(seg, created)
      nodes.set(p, created)
      cur = created
    }
    return cur
  }

  function insertFile(p: string, content: string | Uint8Array) {
    const slash = p.lastIndexOf('/')
    const parentPath = slash <= 0 ? '/' : p.slice(0, slash)
    const name = p.slice(slash + 1)
    const parent = ensureDir(parentPath)
    const now = Date.now()
    const node: FileNode = {
      type: 'file',
      content,
      mtime: now,
      stat: { type: 'file', size: sizeOf(content), mtime: now },
    }
    parent.children.set(name, node)
    nodes.set(p, node)
    files.set(p, node)
    sortedFilesCache = null
  }

  function removeSubtreeFromIndex(path: string, node: Node) {
    nodes.delete(path)
    if (node.type === 'file') {
      dropCachedBytes(node)
      files.delete(path)
      return
    }
    for (const [name, child] of node.children) {
      removeSubtreeFromIndex(path === '/' ? `/${name}` : `${path}/${name}`, child)
    }
  }

  function reindexSubtree(oldPath: string, newPath: string, node: Node) {
    nodes.delete(oldPath)
    nodes.set(newPath, node)
    if (node.type === 'file') {
      files.delete(oldPath)
      files.set(newPath, node)
      return
    }
    for (const [name, child] of node.children) {
      reindexSubtree(`${oldPath}/${name}`, `${newPath}/${name}`, child)
    }
  }

  function collectFiles(node: Node, prefix: string, out: string[]) {
    if (node.type === 'file') {
      out.push(prefix)
      return
    }
    const names = [...node.children.keys()].sort()
    const base = prefix === '/' ? '' : prefix
    for (let i = 0; i < names.length; i++) {
      const name = names[i]
      collectFiles(node.children.get(name)!, `${base}/${name}`, out)
    }
  }

  function walkForEach(
    dir: DirNode,
    prefix: string,
    cb: (path: string, content: string | Uint8Array, cachedBytes?: Uint8Array) => void,
    skipDir?: (dirPath: string) => boolean,
  ) {
    const base = prefix === '/' ? '' : prefix
    for (const [name, child] of dir.children) {
      const full = `${base}/${name}`
      if (child.type === 'file') {
        cb(full, child.content, child.cachedBytes)
      } else if (!skipDir || !skipDir(full)) {
        walkForEach(child, full, cb, skipDir)
      }
    }
  }

  function walkEmptyDirs(
    dir: DirNode,
    prefix: string,
    out: string[],
    skipDir?: (dirPath: string) => boolean,
  ): boolean {
    let hasFile = false
    const base = prefix === '/' ? '' : prefix
    for (const [name, child] of dir.children) {
      const full = `${base}/${name}`
      if (child.type === 'file') {
        hasFile = true
      } else if (!skipDir || !skipDir(full)) {
        const subHasFile = walkEmptyDirs(child, full, out, skipDir)
        if (subHasFile) hasFile = true
        else out.push(full)
      }
    }
    return hasFile
  }

  if (initial) {
    for (const [path, content] of Object.entries(initial)) {
      insertFile(vfsPath.normalize(path), content)
    }
  }

  return {
    revision() {
      return rev
    },
    exists(path) {
      return lookupNode(path) !== undefined
    },
    isFile(path) {
      return lookupFile(path) !== undefined
    },
    isDir(path) {
      const node = lookupNode(path)
      return node !== undefined && node.type === 'dir'
    },
    isText(path) {
      const node = lookupFile(path)
      return node !== undefined && typeof node.content === 'string'
    },
    stat(path) {
      const node = lookupNode(path)
      return node === undefined ? null : node.stat
    },
    read(path) {
      const node = lookupNode(path)
      if (node === undefined) return null
      if (node.type !== 'file') throw new Error(`EISDIR: read of directory '${vfsPath.normalize(path)}'`)
      return typeof node.content === 'string' ? node.content : null
    },
    readBytes(path) {
      const node = lookupNode(path)
      if (node === undefined) return null
      if (node.type !== 'file') throw new Error(`EISDIR: read of directory '${vfsPath.normalize(path)}'`)
      if (typeof node.content === 'string') {
        let bytes = node.cachedBytes
        if (bytes !== undefined) {
          // Promote to MRU
          cachedBytesLru.delete(node)
          cachedBytesLru.add(node)
          return bytes
        }
        bytes = encoder.encode(node.content)
        storeCachedBytes(node, bytes)
        return bytes
      }
      return node.content
    },
    readDir(path) {
      const node = lookupNode(path)
      if (node === undefined) throw new Error(`ENOENT: no such directory '${vfsPath.normalize(path)}'`)
      if (node.type !== 'dir') throw new Error(`ENOTDIR: not a directory '${vfsPath.normalize(path)}'`)
      return [...node.children.keys()].sort()
    },
    write(path, content) {
      let existing = nodes.get(path)
      let p = path
      if (existing === undefined) {
        p = vfsPath.normalize(path)
        existing = p === path ? undefined : nodes.get(p)
      }
      if (p === '/') throw new Error(`EISDIR: cannot write '/'`)
      if (existing !== undefined) {
        if (existing.type === 'dir') throw new Error(`EISDIR: cannot write directory '${p}'`)
        if (sameContent(existing.content, content)) return
        const now = Date.now()
        dropCachedBytes(existing)
        existing.content = content
        existing.mtime = now
        existing.stat = { type: 'file', size: content.length, mtime: now }
        emit({ kind: 'write', path: p })
        return
      }
      insertFile(p, content)
      emit({ kind: 'write', path: p })
    },
    writeBytes(path, content) {
      let existing = nodes.get(path)
      let p = path
      if (existing === undefined) {
        p = vfsPath.normalize(path)
        existing = p === path ? undefined : nodes.get(p)
      }
      if (p === '/') throw new Error(`EISDIR: cannot write '/'`)
      if (existing !== undefined) {
        if (existing.type === 'dir') throw new Error(`EISDIR: cannot write directory '${p}'`)
        if (sameContent(existing.content, content)) return
        const now = Date.now()
        dropCachedBytes(existing)
        existing.content = content
        existing.mtime = now
        existing.stat = { type: 'file', size: content.byteLength, mtime: now }
        emit({ kind: 'write', path: p })
        return
      }
      insertFile(p, content)
      emit({ kind: 'write', path: p })
    },
    mkdir(path) {
      if (nodes.has(path)) return
      const p = vfsPath.normalize(path)
      if (nodes.has(p)) return
      ensureDir(p)
      emit({ kind: 'mkdir', path: p })
    },
    delete(path) {
      const p = isAlreadyNormalized(path) ? path : vfsPath.normalize(path)
      if (p === '/') throw new Error(`EPERM: cannot delete '/'`)
      const node = nodes.get(p)
      if (node === undefined) return
      const slash = p.lastIndexOf('/')
      const parentPath = slash <= 0 ? '/' : p.slice(0, slash)
      const parent = nodes.get(parentPath)
      if (parent === undefined || parent.type !== 'dir') throw new Error(`ENOENT: parent of '${p}'`)
      parent.children.delete(p.slice(slash + 1))
      removeSubtreeFromIndex(p, node)
      sortedFilesCache = null
      emit({ kind: 'delete', path: p })
    },
    rename(from, to) {
      const f = isAlreadyNormalized(from) ? from : vfsPath.normalize(from)
      const t = isAlreadyNormalized(to) ? to : vfsPath.normalize(to)
      if (f === '/') throw new Error(`EPERM: cannot rename '/'`)
      const node = nodes.get(f)
      if (node === undefined) throw new Error(`ENOENT: no such path '${f}'`)
      if (nodes.has(t)) throw new Error(`EEXIST: destination exists '${t}'`)
      if (t === f) return
      if (t.startsWith(`${f}/`)) throw new Error(`EINVAL: cannot move '${f}' into itself`)
      const srcSlash = f.lastIndexOf('/')
      const srcParentPath = srcSlash <= 0 ? '/' : f.slice(0, srcSlash)
      const srcParent = nodes.get(srcParentPath)
      if (srcParent === undefined || srcParent.type !== 'dir') throw new Error(`ENOENT: parent of '${f}'`)
      srcParent.children.delete(f.slice(srcSlash + 1))
      const dstSlash = t.lastIndexOf('/')
      const dstParentPath = dstSlash <= 0 ? '/' : t.slice(0, dstSlash)
      const dstParent = ensureDir(dstParentPath)
      dstParent.children.set(t.slice(dstSlash + 1), node)
      const now = Date.now()
      node.mtime = now
      node.stat =
        node.type === 'file'
          ? { type: 'file', size: sizeOf(node.content), mtime: now }
          : { type: 'dir', size: 0, mtime: now }
      reindexSubtree(f, t, node)
      sortedFilesCache = null
      emit({ kind: 'rename', path: f, to: t })
    },
    listAllFiles() {
      if (sortedFilesCache === null) {
        const out: string[] = []
        collectFiles(root, '/', out)
        sortedFilesCache = out
      }
      return sortedFilesCache.slice()
    },
    listFilesUnder(prefix) {
      const p = isAlreadyNormalized(prefix) ? prefix : vfsPath.normalize(prefix)
      if (p === '/') return this.listAllFiles()
      const node = nodes.get(p)
      if (node === undefined) return []
      const out: string[] = []
      collectFiles(node, p, out)
      return out
    },
    forEachFile(cb, skipDir) {
      if (skipDir === undefined) {
        for (const [path, node] of files) {
          cb(path, node.content, node.cachedBytes)
        }
        return
      }
      walkForEach(root, '/', cb, skipDir)
    },
    listEmptyDirs(skipDir) {
      const out: string[] = []
      walkEmptyDirs(root, '/', out, skipDir)
      return out
    },
    snapshot() {
      const out: VfsFileMap = {}
      for (const [path, node] of files) {
        out[path] = node.content
      }
      return out
    },
    restore(nextFiles) {
      root.children.clear()
      nodes.clear()
      nodes.set('/', root)
      files.clear()
      cachedBytesLru.clear()
      cachedBytesTotal = 0
      sortedFilesCache = null
      for (const [path, content] of Object.entries(nextFiles)) {
        insertFile(vfsPath.normalize(path), content)
      }
      emit({ kind: 'write', path: '/' })
    },
    memoryStats(): VfsMemoryStats {
      let textBytes = 0
      let binaryBytes = 0
      for (const node of files.values()) {
        if (typeof node.content === 'string') textBytes += node.content.length * 2
        else binaryBytes += node.content.byteLength
      }
      return {
        fileCount: files.size,
        textBytes,
        binaryBytes,
        cachedBytes: cachedBytesTotal,
        totalBytes: textBytes + binaryBytes + cachedBytesTotal,
      }
    },
    compactMemory(): number {
      const freed = cachedBytesTotal
      for (const node of cachedBytesLru) node.cachedBytes = undefined
      cachedBytesLru.clear()
      cachedBytesTotal = 0
      sortedFilesCache = null
      return freed
    },
    watch(cb) {
      watchers.add(cb)
      return () => watchers.delete(cb)
    },
  } satisfies Vfs
}
