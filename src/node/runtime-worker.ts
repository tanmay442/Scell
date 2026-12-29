/// <reference lib="webworker" />
import { resolveId, createResolveCache, type ResolverFs, type ResolveCache } from './resolve'

/**
 * Cell's node runtime: a V8 isolate (web worker) with a CommonJS module
 * system and Node-flavored globals over an in-memory filesystem snapshot.
 * stdout/stderr stream out as messages; file writes stay local until the
 * process exits, then the diff is reported back so the host can apply it to
 * the VFS. No imports from the app: this file is bundled standalone.
 */

interface ExecRequest {
  type: 'exec'
  id: number
  /** zero-copy workspace snapshot: one byte buffer + [path, offset, length, kind?] */
  payload: { buffer: Uint8Array; index: [string, number, number, ('file' | 'dir')?][] }
  /** user env from ~/.cell/env.json */
  env?: Record<string, string>
  entry: string
  argv: string[]
  cwd: string
}

interface ExecDeltaRequest {
  type: 'exec-delta'
  id: number
  /** incremental VFS mutations since last exec on this warm worker */
  upserts: [string, Uint8Array][]
  deletes: string[]
  dirs?: string[]
  filesOverride?: Record<string, string>
  hidePaths?: string[]
  env?: Record<string, string>
  entry: string
  argv: string[]
  cwd: string
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: false })

// Lazy file table: contents decode from the payload buffer on first use —
// eagerly decoding a whole installed-CLI workspace (90MB+) killed renderers.
// Base workspace files live in payloadBuffer+payloadIndex and deltaBytes (kept
// alive across warm runs). Per-run writes land in overlay/removed/runHidden/
// runOverrides and are rolled back cleanly after exit.
let payloadBuffer: Uint8Array<ArrayBufferLike> = new Uint8Array(0)
const payloadIndex = new Map<string, [number, number]>()
const deltaBytes = new Map<string, Uint8Array>()
const decoded = new Map<string, string>()
const overlay = new Map<string, string>()
const removed = new Set<string>()
const runOverrides = new Map<string, string>()
const runHidden = new Set<string>()
const runAddedFiles: string[] = []
const runAddedDirs: string[] = []
const knownDirs = new Set<string>(['/'])
const dirChildren = new Map<string, Set<string>>([['/', new Set()]])
let resolveCache: ResolveCache = createResolveCache()
let currentId = 0

function indexDir(dirPath: string, trackForRollback = false): void {
  if (knownDirs.has(dirPath)) return
  let cur = dirPath
  while (cur !== '/' && !knownDirs.has(cur)) {
    knownDirs.add(cur)
    if (trackForRollback) runAddedDirs.push(cur)
    if (!dirChildren.has(cur)) dirChildren.set(cur, new Set())
    const slash = cur.lastIndexOf('/')
    const parent = slash <= 0 ? '/' : cur.slice(0, slash)
    const name = cur.slice(slash + 1)
    let set = dirChildren.get(parent)
    if (set === undefined) {
      set = new Set()
      dirChildren.set(parent, set)
    }
    set.add(name)
    cur = parent
  }
}

function indexFile(filePath: string, trackForRollback = false): void {
  const slash = filePath.lastIndexOf('/')
  const parent = slash <= 0 ? '/' : filePath.slice(0, slash)
  const name = filePath.slice(slash + 1)
  if (!knownDirs.has(parent)) indexDir(parent, trackForRollback)
  let set = dirChildren.get(parent)
  if (set === undefined) {
    set = new Set()
    dirChildren.set(parent, set)
  }
  if (!set.has(name)) {
    set.add(name)
    if (trackForRollback) runAddedFiles.push(filePath)
  }
}

function unindexFile(filePath: string): void {
  const slash = filePath.lastIndexOf('/')
  const parent = slash <= 0 ? '/' : filePath.slice(0, slash)
  const name = filePath.slice(slash + 1)
  dirChildren.get(parent)?.delete(name)
}

function collectFilesUnder(dirPath: string, out: string[]): void {
  const children = dirChildren.get(dirPath)
  if (children === undefined) return
  const base = dirPath === '/' ? '' : dirPath
  for (const name of children) {
    const child = `${base}/${name}`
    if (fileHas(child)) out.push(child)
    if (dirChildren.has(child)) collectFilesUnder(child, out)
  }
}

function baseFileHas(path: string): boolean {
  return deltaBytes.has(path) || payloadIndex.has(path)
}

function baseFileRead(path: string): string | undefined {
  let text = decoded.get(path)
  if (text !== undefined) return text
  const delta = deltaBytes.get(path)
  if (delta !== undefined) {
    text = decoder.decode(delta)
    decoded.set(path, text)
    return text
  }
  const span = payloadIndex.get(path)
  if (span === undefined) return undefined
  text = decoder.decode(payloadBuffer.subarray(span[0], span[0] + span[1]))
  decoded.set(path, text)
  return text
}

function fileHas(path: string): boolean {
  if (overlay.has(path)) return true
  if (removed.has(path)) return false
  if (runOverrides.has(path)) return true
  if (runHidden.has(path)) return false
  return baseFileHas(path)
}

function fileRead(path: string): string | undefined {
  const written = overlay.get(path)
  if (written !== undefined) return written
  if (removed.has(path)) return undefined
  const overridden = runOverrides.get(path)
  if (overridden !== undefined) return overridden
  if (runHidden.has(path)) return undefined
  return baseFileRead(path)
}

function fileSize(path: string): number {
  const written = overlay.get(path)
  if (written !== undefined) return written.length
  const overridden = runOverrides.get(path)
  if (overridden !== undefined) return overridden.length
  const delta = deltaBytes.get(path)
  if (delta !== undefined) return delta.byteLength
  const span = payloadIndex.get(path)
  return span !== undefined ? span[1] : 0
}

function fileWrite(path: string, text: string) {
  const isNew = !fileHas(path)
  overlay.set(path, text)
  removed.delete(path)
  if (isNew) indexFile(path, true)
  if (resolveCache.resolved.size > 0 || resolveCache.manifests.size > 0) {
    resolveCache = createResolveCache()
  }
}

function fileDelete(path: string) {
  overlay.delete(path)
  removed.add(path)
  unindexFile(path)
  if (resolveCache.resolved.size > 0 || resolveCache.manifests.size > 0) {
    resolveCache = createResolveCache()
  }
}

function send(message: unknown) {
  self.postMessage(message)
}

// ---- the sandbox filesystem -------------------------------------------

function normalizePath(p: string, cwd: string): string {
  if (!p.startsWith('/')) p = `${cwd}/${p}`
  const len = p.length
  if (len === 1) return '/'
  if (p.charCodeAt(len - 1) !== 47 && !p.includes('//') && !p.includes('/.')) return p
  const parts: string[] = []
  let start = 1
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

/** node resolves relative fs paths against process.cwd() */
function resolveFsPath(p: string): string {
  if (p.startsWith('file://')) return p
  if (p.charCodeAt(0) === 47) {
    const len = p.length
    if (len === 1 || (p.charCodeAt(len - 1) !== 47 && !p.includes('//') && !p.includes('/.'))) return p
    return normalizePath(p, '/')
  }
  return normalizePath(p, processShim.cwd())
}

const sandboxFs = {
  existsSync(path: string) {
    const resolved = resolveFsPath(path)
    return fileHas(resolved) || knownDirs.has(resolved)
  },
  statSync(rawPath: string) {
    const path = resolveFsPath(rawPath)
    if (fileHas(path)) {
      return { isFile: () => true, isDirectory: () => false, size: fileSize(path) }
    }
    if (knownDirs.has(path)) {
      return { isFile: () => false, isDirectory: () => true, size: 0 }
    }
    const err = new Error(`ENOENT: no such file or directory, stat '${path}'`) as Error & { code: string }
    err.code = 'ENOENT'
    throw err
  },
  readFileSync(rawPath: string, encoding?: string) {
    const path = resolveFsPath(rawPath)
    const content = fileRead(path)
    if (content === undefined) {
      const err = new Error(`ENOENT: no such file or directory, open '${path}'`) as Error & { code: string }
      err.code = 'ENOENT'
      throw err
    }
    // node parity: no encoding → Buffer; string encodings → string
    if (encoding === undefined) return BufferShim.from(content, 'utf8')
    if (encoding === 'utf8' || encoding === 'utf-8') return content
    return BufferShim.from(content, 'utf8').toString(encoding as 'base64' | 'hex' | 'latin1') as unknown as string
  },
  writeFileSync(rawPath: string, data: string | Uint8Array) {
    const path = resolveFsPath(rawPath)
    fileWrite(path, typeof data === 'string' ? data : decoder.decode(data))
  },
  appendFileSync(rawPath: string, data: string | Uint8Array) {
    const path = resolveFsPath(rawPath)
    const prev = fileRead(path) ?? ''
    fileWrite(path, prev + (typeof data === 'string' ? data : decoder.decode(data)))
  },
  unlinkSync(rawPath: string) {
    const path = resolveFsPath(rawPath)
    fileDelete(path)
  },
  mkdirSync(path: string, _options?: { recursive?: boolean }) {
    indexDir(resolveFsPath(path))
  },
  rmdirSync(rawPath: string) {
    const path = resolveFsPath(rawPath)
    const doomed: string[] = []
    collectFilesUnder(path, doomed)
    for (let i = 0; i < doomed.length; i++) fileDelete(doomed[i])
    knownDirs.delete(path)
    dirChildren.delete(path)
    unindexFile(path)
  },
  rmSync(rawPath: string, options?: { recursive?: boolean }) {
    const path = resolveFsPath(rawPath)
    if (fileHas(path)) fileDelete(path)
    else if (options?.recursive) {
      const doomed: string[] = []
      collectFilesUnder(path, doomed)
      for (let i = 0; i < doomed.length; i++) fileDelete(doomed[i])
      knownDirs.delete(path)
      dirChildren.delete(path)
      unindexFile(path)
    }
  },
  readdirSync(rawPath: string): string[] {
    const path = resolveFsPath(rawPath)
    if (!knownDirs.has(path)) {
      const err = new Error(`ENOENT: no such file or directory, scandir '${path}'`) as Error & { code: string }
      err.code = 'ENOENT'
      throw err
    }
    const children = dirChildren.get(path)
    if (children === undefined || children.size === 0) return []
    return [...children].sort()
  },
}

function asyncFs<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      try {
        resolve(fn())
      } catch (err) {
        reject(err)
      }
    }, 0)
  })
}

const fsPromises = {
  readFile: (path: string, encoding?: string) => asyncFs(() => sandboxFs.readFileSync(path, encoding)),
  writeFile: (path: string, data: string | Uint8Array) => asyncFs(() => sandboxFs.writeFileSync(path, data)),
  appendFile: (path: string, data: string | Uint8Array) => asyncFs(() => sandboxFs.appendFileSync(path, data)),
  readdir: (path: string) => asyncFs(() => sandboxFs.readdirSync(path)),
  stat: (path: string) => asyncFs(() => sandboxFs.statSync(path)),
  unlink: (path: string) => asyncFs(() => sandboxFs.unlinkSync(path)),
  mkdir: (path: string) => asyncFs(() => sandboxFs.mkdirSync(path)),
  rm: (path: string, options?: { recursive?: boolean }) => asyncFs(() => sandboxFs.rmSync(path, options)),
}

// ---- Buffer ------------------------------------------------------------

class BufferShim extends Uint8Array {
  // `any` on purpose: keeps this static compatible with Uint8Array.from's
  // overloads while accepting Node's Buffer.from(input, encoding) shape
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  static from(input: any, encodingOrMapfn: string | ((v: number, k: number) => number) = 'utf8'): BufferShim {
    if (typeof input === 'string') {
      const encoding = typeof encodingOrMapfn === 'string' ? encodingOrMapfn : 'utf8'
      const bytes =
        encoding === 'base64'
          ? base64ToBytes(input)
          : encoding === 'latin1'
            ? latin1ToBytes(input)
            : encoding === 'hex'
              ? hexToBytes(input)
              : encoder.encode(input)
      return new BufferShim(bytes)
    }
    if (typeof encodingOrMapfn === 'function' && input && typeof input[Symbol.iterator] === 'function') {
      return new BufferShim(new Uint8Array(Array.from(input as Iterable<number>, encodingOrMapfn as (v: number, k: number) => number)))
    }
    if (input instanceof Uint8Array) return new BufferShim(input)
    if (input instanceof ArrayBuffer) return new BufferShim(new Uint8Array(input))
    if (Array.isArray(input)) return new BufferShim(new Uint8Array(input))
    throw new TypeError('Buffer.from: unsupported input')
  }
  static alloc(size: number, fill = 0): BufferShim {
    const arr = new Uint8Array(size)
    if (fill) arr.fill(fill)
    return new BufferShim(arr)
  }
  static isBuffer(value: unknown): value is BufferShim {
    return value instanceof BufferShim
  }
  static concat(parts: Uint8Array[]): BufferShim {
    let size = 0
    for (const part of parts) size += part.byteLength
    const out = new Uint8Array(size)
    let offset = 0
    for (const part of parts) {
      out.set(part, offset)
      offset += part.byteLength
    }
    return new BufferShim(out)
  }
  static byteLength(value: string): number {
    return encoder.encode(value).byteLength
  }
  static allocUnsafe(size: number): BufferShim {
    return new BufferShim(new Uint8Array(size))
  }
  static compare(a: Uint8Array, b: Uint8Array): number {
    const len = Math.min(a.byteLength, b.byteLength)
    for (let i = 0; i < len; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
    }
    return a.byteLength === b.byteLength ? 0 : a.byteLength < b.byteLength ? -1 : 1
  }
  toString(encoding = 'utf8'): string {
    if (encoding === 'base64') return bytesToBase64(this)
    if (encoding === 'hex') {
      const len = this.byteLength
      const parts = new Array<string>(len)
      for (let i = 0; i < len; i++) parts[i] = HEX_TABLE[this[i]]
      return parts.join('')
    }
    if (encoding === 'latin1' || encoding === 'binary') {
      const len = this.byteLength
      if (len === 0) return ''
      const chunks: string[] = []
      for (let i = 0; i < len; i += 8192) {
        chunks.push(String.fromCharCode(...this.subarray(i, Math.min(i + 8192, len))))
      }
      return chunks.join('')
    }
    return decoder.decode(this)
  }
  equals(other: Uint8Array): boolean {
    if (other.byteLength !== this.byteLength) return false
    for (let i = 0; i < this.byteLength; i++) if (this[i] !== other[i]) return false
    return true
  }
  compare(other: Uint8Array): number {
    return BufferShim.compare(this, other)
  }
  indexOf(value: string | number | Uint8Array, byteOffset = 0): number {
    if (typeof value === 'number') return this.indexOfByte(value & 0xff, byteOffset)
    const needle = typeof value === 'string' ? encoder.encode(value) : value
    for (let i = Math.max(0, byteOffset); i <= this.byteLength - needle.byteLength; i++) {
      let hit = true
      for (let j = 0; j < needle.byteLength; j++) {
        if (this[i + j] !== needle[j]) {
          hit = false
          break
        }
      }
      if (hit) return i
    }
    return -1
  }
  private indexOfByte(byte: number, from: number): number {
    for (let i = Math.max(0, from); i < this.byteLength; i++) {
      if (this[i] === byte) return i
    }
    return -1
  }
  readUInt32BE(offset = 0): number {
    return ((this[offset] << 24) | (this[offset + 1] << 16) | (this[offset + 2] << 8) | this[offset + 3]) >>> 0
  }
  readUInt32LE(offset = 0): number {
    return ((this[offset + 3] << 24) | (this[offset + 2] << 16) | (this[offset + 1] << 8) | this[offset]) >>> 0
  }
  readUInt16BE(offset = 0): number {
    return (this[offset] << 8) | this[offset + 1]
  }
  readUInt8(offset = 0): number {
    return this[offset]
  }
  writeUInt32BE(value: number, offset = 0): number {
    this[offset] = (value >>> 24) & 0xff
    this[offset + 1] = (value >>> 16) & 0xff
    this[offset + 2] = (value >>> 8) & 0xff
    this[offset + 3] = value & 0xff
    return offset + 4
  }
  writeUInt32LE(value: number, offset = 0): number {
    this[offset] = value & 0xff
    this[offset + 1] = (value >>> 8) & 0xff
    this[offset + 2] = (value >>> 16) & 0xff
    this[offset + 3] = (value >>> 24) & 0xff
    return offset + 4
  }
  toJSON(): { type: 'Buffer'; data: number[] } {
    return { type: 'Buffer', data: Array.from(this) }
  }
}

const HEX_TABLE: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_DECODE = new Uint8Array(128)
for (let i = 0; i < B64_CHARS.length; i++) B64_DECODE[B64_CHARS.charCodeAt(i)] = i

const HEX_NIBBLE = new Int8Array(128).fill(-1)
for (let i = 0; i < 10; i++) HEX_NIBBLE[48 + i] = i
for (let i = 0; i < 6; i++) {
  HEX_NIBBLE[65 + i] = 10 + i
  HEX_NIBBLE[97 + i] = 10 + i
}

function hexToBytes(text: string): Uint8Array {
  const len = text.length
  const out = new Uint8Array(len >>> 1)
  let o = 0
  let hi = -1
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i)
    const nib = code < 128 ? HEX_NIBBLE[code] : -1
    if (nib === -1) continue
    if (hi === -1) hi = nib
    else {
      out[o++] = (hi << 4) | nib
      hi = -1
    }
  }
  return o === out.length ? out : out.subarray(0, o)
}

function latin1ToBytes(text: string): Uint8Array {
  const len = text.length
  const out = new Uint8Array(len)
  for (let i = 0; i < len; i++) out[i] = text.charCodeAt(i) & 0xff
  return out
}

function base64ToBytes(text: string): Uint8Array {
  const stripped = text.replace(/[^A-Za-z0-9+/=]/g, '')
  const rem = stripped.length & 3
  const clean = rem === 0 ? stripped : stripped + '='.repeat(4 - rem)
  const len = clean.length
  if (len === 0) return new Uint8Array(0)
  const pad = clean.charCodeAt(len - 1) === 61 ? (clean.charCodeAt(len - 2) === 61 ? 2 : 1) : 0
  const outLen = ((len * 3) >>> 2) - pad
  const out = new Uint8Array(outLen)
  let offset = 0
  for (let i = 0; i < len; i += 4) {
    const c0 = clean.charCodeAt(i)
    const c1 = clean.charCodeAt(i + 1)
    const c2 = clean.charCodeAt(i + 2)
    const c3 = clean.charCodeAt(i + 3)
    const n =
      ((c0 < 128 ? B64_DECODE[c0] : 0) << 18) |
      ((c1 < 128 ? B64_DECODE[c1] : 0) << 12) |
      ((c2 < 128 ? B64_DECODE[c2] : 0) << 6) |
      (c3 < 128 ? B64_DECODE[c3] : 0)
    if (offset < outLen) out[offset++] = (n >> 16) & 0xff
    if (offset < outLen) out[offset++] = (n >> 8) & 0xff
    if (offset < outLen) out[offset++] = n & 0xff
  }
  return out
}

/** Synchronous SHA-256 (FIPS 180-4) for crypto.createHash('sha256').
 * The sandbox digest() is synchronous, so WebCrypto (async-only) cannot
 * serve it — this blocking implementation does. */
function sha256Bytes(bytes: Uint8Array): Uint8Array {
  const k = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19
  const bitLen = bytes.length * 8
  const paddedLen = (((bytes.length + 8) >> 6) + 1) << 6
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 4, bitLen >>> 0)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000))
  const w = new Array<number>(64)
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n))
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + s1 + ch + k[i] + w[i]) | 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (s0 + maj) | 0
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0
  }
  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  outView.setUint32(0, h0 >>> 0); outView.setUint32(4, h1 >>> 0); outView.setUint32(8, h2 >>> 0); outView.setUint32(12, h3 >>> 0)
  outView.setUint32(16, h4 >>> 0); outView.setUint32(20, h5 >>> 0); outView.setUint32(24, h6 >>> 0); outView.setUint32(28, h7 >>> 0)
  return out
}

function sha1Bytes(bytes: Uint8Array): Uint8Array {
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0
  const bitLen = bytes.length * 8
  const paddedLen = (((bytes.length + 8) >> 6) + 1) << 6
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 4, bitLen >>> 0)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000))
  const w = new Int32Array(80)
  const rotl = (x: number, n: number) => (x << n) | (x >>> (32 - n))
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4)
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1)
    let a = h0, b = h1, c = h2, d = h3, e = h4
    for (let i = 0; i < 80; i++) {
      let f = 0, k = 0
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999 }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1 }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc }
      else { f = b ^ c ^ d; k = 0xca62c1d6 }
      const temp = (rotl(a, 5) + f + e + k + w[i]) | 0
      e = d; d = c; c = rotl(b, 30); b = a; a = temp
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0
  }
  const out = new Uint8Array(20)
  const outView = new DataView(out.buffer)
  outView.setUint32(0, h0 >>> 0); outView.setUint32(4, h1 >>> 0); outView.setUint32(8, h2 >>> 0)
  outView.setUint32(12, h3 >>> 0); outView.setUint32(16, h4 >>> 0)
  return out
}

function hmacBytes(hashFn: (b: Uint8Array) => Uint8Array, keyBytes: Uint8Array, msgBytes: Uint8Array): Uint8Array {
  const blockSize = 64
  const key = new Uint8Array(blockSize)
  key.set(keyBytes.byteLength > blockSize ? hashFn(keyBytes) : keyBytes)
  const oPad = new Uint8Array(blockSize)
  const iPad = new Uint8Array(blockSize)
  for (let i = 0; i < blockSize; i++) {
    oPad[i] = key[i] ^ 0x5c
    iPad[i] = key[i] ^ 0x36
  }
  const inner = new Uint8Array(blockSize + msgBytes.byteLength)
  inner.set(iPad, 0)
  inner.set(msgBytes, blockSize)
  const innerHash = hashFn(inner)
  const outer = new Uint8Array(blockSize + innerHash.byteLength)
  outer.set(oPad, 0)
  outer.set(innerHash, blockSize)
  return hashFn(outer)
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (let i = 0; i < chunks.length; i++) total += chunks[i].byteLength
  const out = new Uint8Array(total)
  let off = 0
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off)
    off += chunks[i].byteLength
  }
  return out
}

const HEX256: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.byteLength; i++) out += HEX256[bytes[i]]
  return out
}

function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256Bytes(bytes))
}

function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength
  if (len === 0) return ''
  const parts: string[] = []
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]
    const b1 = bytes[i + 1]
    const b2 = bytes[i + 2]
    parts.push(
      B64_CHARS[b0 >> 2] +
        B64_CHARS[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)] +
        (b1 === undefined ? '=' : B64_CHARS[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)]) +
        (b2 === undefined ? '=' : B64_CHARS[b2 & 63]),
    )
  }
  return parts.join('')
}

// ---- path / os / util / events ----------------------------------------

function normalize(p: string): string {
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return `/${parts.join('/')}`
}

const pathShim = {
  sep: '/',
  delimiter: ':',
  posix: null as unknown,
  resolve(...segments: string[]) {
    let resolved = ''
    for (const segment of segments) {
      if (segment.startsWith('/')) resolved = segment
      else if (resolved === '') resolved = `${processShim.cwd()}/${segment}`
      else resolved = `${resolved}/${segment}`
    }
    return normalize(resolved === '' ? processShim.cwd() : resolved)
  },
  normalize(p: string) {
    return normalize(p)
  },
  isAbsolute(p: string) {
    return p.startsWith('/')
  },
  join(...parts: string[]) {
    return normalize(parts.join('/'))
  },
  dirname(p: string) {
    const n = normalize(p)
    const i = n.lastIndexOf('/')
    return i <= 0 ? '/' : n.slice(0, i)
  },
  basename(p: string, ext?: string) {
    const n = normalize(p)
    const base = n === '/' ? '/' : n.slice(n.lastIndexOf('/') + 1)
    return ext && base.endsWith(ext) ? base.slice(0, -ext.length) : base
  },
  extname(p: string) {
    const base = pathShim.basename(p)
    const i = base.lastIndexOf('.')
    return i <= 0 ? '' : base.slice(i)
  },
  relative(from: string, to: string) {
    const a = normalize(from).split('/').filter(Boolean)
    const b = normalize(to).split('/').filter(Boolean)
    let i = 0
    while (i < a.length && i < b.length && a[i] === b[i]) i++
    const up = '../'.repeat(Math.max(0, a.length - i))
    return `${up}${b.slice(i).join('/')}` || '.'
  },
  parse(p: string) {
    const base = pathShim.basename(p)
    const ext = pathShim.extname(p)
    return {
      root: '/',
      dir: pathShim.dirname(p),
      base,
      ext,
      name: base.slice(0, base.length - ext.length),
    }
  },
}
pathShim.posix = pathShim

const osShim = {
  EOL: '\n',
  platform: () => 'linux',
  arch: () => 'x64',
  machine: () => 'x86_64',
  type: () => 'Linux',
  release: () => '6.8.0-51-generic',
  version: () => '#52-Ubuntu SMP PREEMPT_DYNAMIC Thu Dec 5 13:09:44 UTC 2024',
  hostname: () => 'devbox',
  homedir: () => '/home/user',
  tmpdir: () => '/tmp',
  endianness: () => 'LE',
  uptime: () => Math.max(8640, Math.floor(globalThis.performance.now() / 1000) + 8640),
  loadavg: () => [0.31, 0.24, 0.19],
  userInfo: () => ({ uid: 1000, gid: 1000, username: 'user', homedir: '/home/user', shell: '/bin/bash' }),
  cpus: () =>
    [0, 1, 2, 3].map(() => ({
      model: 'Intel(R) Xeon(R) Platinum 8375C CPU @ 2.90GHz',
      speed: 2900,
      times: { user: 36100, nice: 0, sys: 9400, idle: 2107200, irq: 0 },
    })),
  availableParallelism: () => 4,
  totalmem: () => 16 * 1024 * 1024 * 1024,
  freemem: () => 9 * 1024 * 1024 * 1024,
  networkInterfaces: () => ({
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    eth0: [{ address: '10.0.2.15', netmask: '255.255.255.0', family: 'IPv4', mac: '02:42:ac:11:00:02', internal: false, cidr: '10.0.2.15/24' }],
  }),
}

class EventEmitterShim {
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  on(event: string, fn: (...args: unknown[]) => void) {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(fn)
    return this
  }
  addListener(event: string, fn: (...args: unknown[]) => void) {
    return this.on(event, fn)
  }
  once(event: string, fn: (...args: unknown[]) => void) {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped)
      fn(...args)
    }
    return this.on(event, wrapped)
  }
  off(event: string, fn: (...args: unknown[]) => void) {
    this.listeners.get(event)?.delete(fn)
    return this
  }
  removeListener(event: string, fn: (...args: unknown[]) => void) {
    return this.off(event, fn)
  }
  emit(event: string, ...args: unknown[]) {
    const set = this.listeners.get(event)
    if (!set) return false
    for (const fn of [...set]) fn(...args)
    return set.size > 0
  }
  listenerCount(event: string) {
    return this.listeners.get(event)?.size ?? 0
  }
}

// ---- console + inspect -------------------------------------------------

function inspect(value: unknown, depth = 0, seen = new Set<unknown>()): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  const type = typeof value
  if (type === 'string') return depth === 0 ? (value as string) : `'${value as string}'`
  if (type === 'number' || type === 'boolean' || type === 'bigint') return String(value)
  if (type === 'symbol') return String(value)
  if (type === 'function') {
    const name = (value as { name?: string }).name || '(anonymous)'
    return (value as () => Promise<unknown>).constructor?.name === 'AsyncFunction' ? `[AsyncFunction: ${name}]` : `[Function: ${name}]`
  }
  if (value instanceof Error) {
    return value.stack ?? `${value.name}: ${value.message}`
  }
  if (seen.has(value)) return '[Circular]'
  if (depth > 3) return Array.isArray(value) ? '[Array]' : '[Object]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const items = value.map((item) => inspect(item, depth + 1, seen)).join(', ')
      return `[${items.length > 60 ? `${items.slice(0, 60)}… ${value.length} items` : items}]`
    }
    if (value instanceof Map) {
      const items = [...value.entries()].map(([k, v]) => `${inspect(k, depth + 1, seen)} => ${inspect(v, depth + 1, seen)}`).join(', ')
      return `Map(${value.size}) {${items}}`
    }
    if (value instanceof Set) {
      const items = [...value].map((v) => inspect(v, depth + 1, seen)).join(', ')
      return `Set(${value.size}) {${items}}`
    }
    if (value instanceof Date) return value.toISOString()
    const entries = Object.entries(value as Record<string, unknown>)
    const body = entries
      .map(([key, v]) => `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : `'${key}'`}: ${inspect(v, depth + 1, seen)}`)
      .join(', ')
    const name = (value as object).constructor?.name
    const prefix = name && name !== 'Object' ? `${name} ` : ''
    return `${prefix}{ ${body} }`
  } finally {
    seen.delete(value)
  }
}

function format(args: unknown[]): string {
  if (args.length === 0) return ''
  const first = args[0]
  if (typeof first === 'string' && /%[sdifjoO%]/.test(first)) {
    let out = ''
    let argIndex = 1
    let i = 0
    while (i < first.length) {
      if (first[i] === '%' && i + 1 < first.length) {
        const spec = first[i + 1]
        if (spec === '%') {
          out += '%'
          i += 2
          continue
        }
        const arg = args[argIndex++]
        if (spec === 's') out += inspect(arg, arg === undefined ? 0 : 0) === 'undefined' ? 'undefined' : String(arg)
        else if (spec === 'd' || spec === 'i') out += String(parseInt(String(arg), 10))
        else if (spec === 'f') out += String(parseFloat(String(arg)))
        else if (spec === 'j') out += JSON.stringify(arg)
        else if (spec === 'o' || spec === 'O') out += inspect(arg, 1)
        else {
          out += first[i] + spec
        }
        i += 2
        continue
      }
      out += first[i]
      i += 1
    }
    return out + (argIndex < args.length ? ` ${args.slice(argIndex).map((a) => inspect(a, 1)).join(' ')}` : '')
  }
  return args.map((arg) => inspect(arg, 0)).join(' ')
}

let currentStdout = (text: string) => {}
let currentStderr = (text: string) => {}

const consoleShim = {
  log: (...args: unknown[]) => currentStdout(`${format(args)}\n`),
  info: (...args: unknown[]) => currentStdout(`${format(args)}\n`),
  debug: (...args: unknown[]) => currentStdout(`${format(args)}\n`),
  warn: (...args: unknown[]) => currentStderr(`${format(args)}\n`),
  error: (...args: unknown[]) => currentStderr(`${format(args)}\n`),
  trace: (...args: unknown[]) => currentStderr(`Trace: ${format(args)}\n`),
}

// ---- module system ------------------------------------------------------

interface NodeError extends Error {
  code?: string
}

function nodeError(code: string, message: string): NodeError {
  const err = new Error(message) as NodeError
  err.code = code
  return err
}

class ExitError extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`)
    exitRequested = code
  }
}

const resolverFs: ResolverFs = {
  isFile(path) {
    return fileHas(path)
  },
  readText(path) {
    return fileRead(path) ?? null
  },
  isDir(path) {
    return knownDirs.has(path)
  },
}

// ONE cache per process, like node's require.cache — a per-closure cache
// made circular imports (semver, yargs, …) recurse until stack overflow
const moduleCache = new Map<string, { exports: unknown }>()

/**
 * Stateless compiled CJS wrapper cache across warm worker runs:
 * The Function produced by `new Function('require', 'module', ...)` captures
 * zero per-run state (all runtime bindings arrive as arguments), so caching
 * `(path -> { source, fn })` preserves 100% per-process isolation while keeping
 * V8's parsed AST and TurboFan JIT machine code warm across runs!
 */
type CjsWrapper = (...args: unknown[]) => void
const compiledFnCache = new Map<string, { source: string; fn: CjsWrapper }>()
const MAX_COMPILED_FNS = 1024

function makeRequire(fromFile: string) {
  ;(require as unknown as { resolve: (id: string) => string }).resolve = (id: string): string => {
    const resolved = resolveId(resolverFs, fromFile, id, resolveCache)
    if (resolved.kind === 'builtin') return resolved.name
    if (resolved.kind === 'not-found') {
      throw nodeError('MODULE_NOT_FOUND', `Cannot find module '${id}'. Required from '${fromFile}'`)
    }
    return resolved.path
  }
  return require

  function require(id: string): unknown {
    const resolved = resolveId(resolverFs, fromFile, id, resolveCache)
    if (resolved.kind === 'builtin') {
      return builtinModule(resolved.name, fromFile)
    }
    if (resolved.kind === 'not-found') {
      throw nodeError(
        'MODULE_NOT_FOUND',
        `Cannot find module '${id}'. Required from '${fromFile}'`,
      )
    }
    if (moduleCache.has(resolved.path)) return moduleCache.get(resolved.path)!.exports
    if (resolved.path.endsWith('.json')) {
      const text = fileRead(resolved.path)!
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (err) {
        throw new Error(`SyntaxError: ${resolved.path}: ${(err as Error).message}`)
      }
      moduleCache.set(resolved.path, { exports: parsed })
      return parsed
    }
    const module = { exports: {} as unknown }
    moduleCache.set(resolved.path, module)
    // node strips a leading hashbang before parsing; a bare "#!" is a
    // SyntaxError anywhere else in the file. Keep the newline so stack
    // traces keep their line numbers.
    const raw = fileRead(resolved.path) ?? ''
    const dirname = pathShim.dirname(resolved.path)

    let fn: CjsWrapper
    const cached = compiledFnCache.get(resolved.path)
    if (cached !== undefined && cached.source === raw) {
      fn = cached.fn
    } else {
      const source = raw.startsWith('#!') ? raw.replace(/^#![^\n]*\n/, '\n') : raw
      try {
        fn = new Function(
          'require',
          'module',
          'exports',
          '__filename',
          '__dirname',
          'process',
          'console',
          'Buffer',
          'setTimeout',
          'setInterval',
          'clearTimeout',
          'clearInterval',
          'setImmediate',
          'globalThis',
          `"use strict";\n${source}\n//# sourceURL=${resolved.path}`,
        ) as unknown as CjsWrapper
      } catch (err) {
        if (err instanceof SyntaxError && /import statement|export statement|import\.meta/.test(err.message)) {
          throw nodeError(
            'ERR_REQUIRE_ESM',
            `require() of ES Module ${resolved.path} not supported.\n` +
              `Instead change the require of ${resolved.path} to a dynamic import() or compile to CommonJS.`,
          )
        }
        throw err
      }
      if (compiledFnCache.size >= MAX_COMPILED_FNS) compiledFnCache.clear()
      compiledFnCache.set(resolved.path, { source: raw, fn })
    }

    // the arguments must line up with the parameter list above, positionally
    fn(
      makeRequire(resolved.path),
      module,
      module.exports,
      resolved.path,
      dirname,
      processShim,
      consoleShim,
      BufferShim,
      trackedSetTimeout,
      trackedSetInterval,
      trackedClearTimeout,
      trackedClearInterval,
      (fn2: () => void) => trackedSetTimeout(fn2, 0),
      globalThis,
    )
    return module.exports
  }
}

// ---- pure-V8 stream, deepEqual, virtual HTTP, zlib, and node:test shims ----

function isDeepStrictEqual(a: unknown, b: unknown, seen = new WeakMap<object, object>()): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  if (seen.get(a) === b) return true
  seen.set(a, b)
  if (a instanceof Date && b instanceof Date) return Object.is(a.getTime(), b.getTime())
  if (a instanceof RegExp && b instanceof RegExp) return a.source === b.source && a.flags === b.flags
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    const ba = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
    const bb = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
    if (ba.byteLength !== bb.byteLength) return false
    for (let i = 0; i < ba.byteLength; i++) if (ba[i] !== bb[i]) return false
    return true
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false
    for (const [k, v] of a) if (!b.has(k) || !isDeepStrictEqual(v, b.get(k), seen)) return false
    return true
  }
  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false
    for (const v of a) if (!b.has(v)) return false
    return true
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!isDeepStrictEqual(a[i], b[i], seen)) return false
    return true
  }
  const keysA = Object.keys(a as Record<string, unknown>)
  const keysB = Object.keys(b as Record<string, unknown>)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    if (!isDeepStrictEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], seen)) return false
  }
  return true
}

class StreamShim extends EventEmitterShim {
  pipe<T extends WritableShim>(dest: T): T {
    this.on('data', (chunk) => dest.write(chunk))
    this.on('end', () => dest.end())
    this.on('error', (err) => dest.emit('error', err))
    return dest
  }
}

class ReadableShim extends StreamShim {
  private readonly _buf: unknown[] = []
  private _ended = false
  private _encoding: string | null = null
  private _readFn?: (size?: number) => void
  readable = true
  constructor(opts?: { read?: (size?: number) => void; encoding?: string }) {
    super()
    this._readFn = opts?.read
    if (opts?.encoding) this._encoding = opts.encoding
  }
  setEncoding(enc: string) {
    this._encoding = enc
    return this
  }
  push(chunk: unknown): boolean {
    if (chunk === null) {
      this._ended = true
      queueMicrotask(() => this.emit('end'))
      return false
    }
    const out = this._encoding && chunk instanceof Uint8Array ? BufferShim.from(chunk).toString(this._encoding) : chunk
    this._buf.push(out)
    queueMicrotask(() => {
      while (this._buf.length > 0) this.emit('data', this._buf.shift())
    })
    return true
  }
  read() {
    if (this._readFn) this._readFn()
    return this._buf.length > 0 ? this._buf.shift() : null
  }
  resume() {
    if (this._readFn) this._readFn()
    return this
  }
  pause() {
    return this
  }
  destroy(err?: Error) {
    if (err) this.emit('error', err)
    this.emit('close')
    return this
  }
  async *[Symbol.asyncIterator]() {
    if (this._readFn) this._readFn()
    const items: unknown[] = []
    let done = this._ended
    let err: unknown = null
    let wake: (() => void) | null = null
    const notify = () => {
      const fn = wake
      wake = null
      fn?.()
    }
    this.on('data', (c) => { items.push(c); notify() })
    this.on('end', () => { done = true; notify() })
    this.on('error', (e) => { err = e; done = true; notify() })
    while (!done || items.length > 0) {
      if (items.length > 0) yield items.shift()
      else await new Promise<void>((r) => { wake = r })
    }
    if (err) throw err
  }
  static from(iterable: Iterable<unknown> | AsyncIterable<unknown> | string | Uint8Array): ReadableShim {
    const r = new ReadableShim()
    pendingTimers++
    pendingTimerEpoch++
    queueMicrotask(async () => {
      try {
        if (typeof iterable === 'string' || iterable instanceof Uint8Array) {
          r.push(iterable)
        } else if (Symbol.asyncIterator in (iterable as object)) {
          for await (const item of iterable as AsyncIterable<unknown>) r.push(item)
        } else {
          for (const item of iterable as Iterable<unknown>) r.push(item)
        }
        r.push(null)
      } catch (err) {
        r.emit('error', err)
      } finally {
        pendingTimers--
        pendingTimerEpoch++
      }
    })
    return r
  }
}

class WritableShim extends StreamShim {
  writable = true
  writableEnded = false
  private _writeFn?: (chunk: unknown, enc: string, cb: (err?: Error | null) => void) => void
  private _finalFn?: (cb: (err?: Error | null) => void) => void
  constructor(opts?: {
    write?: (chunk: unknown, enc: string, cb: (err?: Error | null) => void) => void
    final?: (cb: (err?: Error | null) => void) => void
  }) {
    super()
    this._writeFn = opts?.write
    this._finalFn = opts?.final
  }
  write(chunk: unknown, encodingOrCb?: string | ((err?: Error | null) => void), cb?: (err?: Error | null) => void): boolean {
    const enc = typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8'
    const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb
    if (this._writeFn) {
      this._writeFn(chunk, enc, (err) => {
        if (err) this.emit('error', err)
        done?.(err ?? null)
      })
    } else {
      done?.(null)
    }
    return true
  }
  end(chunkOrCb?: unknown, encodingOrCb?: string | (() => void), cb?: () => void): this {
    if (typeof chunkOrCb === 'function') {
      cb = chunkOrCb as () => void
    } else if (chunkOrCb !== undefined) {
      this.write(chunkOrCb, typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8')
    }
    const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb
    this.writableEnded = true
    const finish = () => {
      this.emit('finish')
      done?.()
    }
    if (this._finalFn) this._finalFn((err) => { if (err) this.emit('error', err); finish() })
    else queueMicrotask(finish)
    return this
  }
  destroy(err?: Error) {
    if (err) this.emit('error', err)
    this.emit('close')
    return this
  }
}

class DuplexShim extends ReadableShim {
  writable = true
  writableEnded = false
  private _writeFn?: (chunk: unknown, enc: string, cb: (err?: Error | null) => void) => void
  constructor(opts?: {
    read?: (size?: number) => void
    write?: (chunk: unknown, enc: string, cb: (err?: Error | null) => void) => void
  }) {
    super(opts)
    this._writeFn = opts?.write
  }
  write(chunk: unknown, encodingOrCb?: string | ((err?: Error | null) => void), cb?: (err?: Error | null) => void): boolean {
    const enc = typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8'
    const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb
    if (this._writeFn) this._writeFn(chunk, enc, (err) => { if (err) this.emit('error', err); done?.(err ?? null) })
    else done?.(null)
    return true
  }
  end(chunkOrCb?: unknown, cb?: () => void): this {
    if (typeof chunkOrCb === 'function') cb = chunkOrCb as () => void
    else if (chunkOrCb !== undefined) this.write(chunkOrCb)
    this.writableEnded = true
    this.push(null)
    queueMicrotask(() => { this.emit('finish'); cb?.() })
    return this
  }
}

class TransformShim extends DuplexShim {
  private _transformFn?: (chunk: unknown, enc: string, cb: (err?: Error | null, data?: unknown) => void) => void
  private _flushFn?: (cb: (err?: Error | null, data?: unknown) => void) => void
  constructor(opts?: {
    transform?: (chunk: unknown, enc: string, cb: (err?: Error | null, data?: unknown) => void) => void
    flush?: (cb: (err?: Error | null, data?: unknown) => void) => void
  }) {
    super()
    this._transformFn = opts?.transform
    this._flushFn = opts?.flush
  }
  override write(chunk: unknown, encodingOrCb?: string | ((err?: Error | null) => void), cb?: (err?: Error | null) => void): boolean {
    const enc = typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8'
    const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb
    if (this._transformFn) {
      this._transformFn(chunk, enc, (err, data) => {
        if (err) this.emit('error', err)
        if (data !== undefined) this.push(data)
        done?.(err ?? null)
      })
    } else {
      this.push(chunk)
      done?.(null)
    }
    return true
  }
  override end(chunkOrCb?: unknown, cb?: () => void): this {
    if (typeof chunkOrCb === 'function') cb = chunkOrCb as () => void
    else if (chunkOrCb !== undefined) this.write(chunkOrCb)
    this.writableEnded = true
    const finish = () => {
      this.push(null)
      this.emit('finish')
      cb?.()
    }
    if (this._flushFn) {
      this._flushFn((err, data) => {
        if (err) this.emit('error', err)
        if (data !== undefined) this.push(data)
        finish()
      })
    } else {
      queueMicrotask(finish)
    }
    return this
  }
}

class PassThroughShim extends TransformShim {}

function streamPipeline(...args: unknown[]): Promise<void> | void {
  const last = args[args.length - 1]
  const cb = typeof last === 'function' ? (last as (err?: Error | null) => void) : null
  const streams = (cb ? args.slice(0, -1) : args) as StreamShim[]
  for (let i = 0; i < streams.length - 1; i++) {
    streams[i].pipe(streams[i + 1] as unknown as WritableShim)
  }
  const tail = streams[streams.length - 1]
  if (cb) {
    tail.on('finish', () => cb(null))
    tail.on('end', () => cb(null))
    tail.on('error', (e) => cb(e as Error))
    return
  }
  return new Promise<void>((resolve, reject) => {
    tail.on('finish', () => resolve())
    tail.on('end', () => resolve())
    tail.on('error', (e) => reject(e))
  })
}

async function webCompress(input: string | Uint8Array, format: 'gzip' | 'deflate' | 'deflate-raw', decompress: boolean): Promise<BufferShim> {
  const raw = typeof input === 'string' ? encoder.encode(input) : input
  const StreamCtor = decompress
    ? (globalThis as unknown as { DecompressionStream?: new (f: string) => TransformStream<Uint8Array, Uint8Array> }).DecompressionStream
    : (globalThis as unknown as { CompressionStream?: new (f: string) => TransformStream<Uint8Array, Uint8Array> }).CompressionStream
  if (typeof StreamCtor !== 'function') {
    throw new Error(`zlib: ${decompress ? 'DecompressionStream' : 'CompressionStream'} is unavailable in this isolate`)
  }
  const stream = new StreamCtor(format)
  const writer = stream.writable.getWriter()
  void writer.write(raw).then(() => writer.close())
  const reader = stream.readable.getReader()
  const chunks: Uint8Array[] = []
  for (;;) {
    const { value, done } = await reader.read()
    if (value) chunks.push(value)
    if (done) break
  }
  return new BufferShim(concatBytes(chunks))
}

const HTTP_STATUS_CODES: Record<number, string> = {
  200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content',
  301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified',
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
  405: 'Method Not Allowed', 409: 'Conflict', 422: 'Unprocessable Entity', 429: 'Too Many Requests',
  500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
}

type VirtualHttpHandler = (req: Record<string, unknown>, res: Record<string, unknown>) => void
const virtualServers = new Map<number, VirtualHttpHandler>()
let nextEphemeralPort = 40000

function createHttpShim(defaultProtocol: 'http:' | 'https:') {
  class VirtualServer extends EventEmitterShim {
    private _port: number | null = null
    private _handler: VirtualHttpHandler
    constructor(handler?: VirtualHttpHandler) {
      super()
      this._handler = handler ?? (() => {})
      if (handler) this.on('request', handler as (...args: unknown[]) => void)
    }
    listen(portOrCb?: number | (() => void), hostOrCb?: string | (() => void), cb?: () => void) {
      const port = typeof portOrCb === 'number' && portOrCb > 0 ? portOrCb : nextEphemeralPort++
      const done = typeof portOrCb === 'function' ? portOrCb : typeof hostOrCb === 'function' ? hostOrCb : cb
      this._port = port
      virtualServers.set(port, (req, res) => this.emit('request', req, res))
      pendingTimers++
      pendingTimerEpoch++
      queueMicrotask(() => {
        try {
          this.emit('listening')
          done?.()
        } finally {
          pendingTimers--
          pendingTimerEpoch++
        }
      })
      return this
    }
    address() {
      return this._port !== null ? { address: '127.0.0.1', family: 'IPv4', port: this._port } : null
    }
    close(cb?: () => void) {
      if (this._port !== null) {
        virtualServers.delete(this._port)
        this._port = null
      }
      queueMicrotask(() => {
        this.emit('close')
        cb?.()
      })
      return this
    }
  }

  function request(
    urlOrOpts: string | URL | Record<string, unknown>,
    optsOrCb?: Record<string, unknown> | ((res: ReadableShim & { statusCode: number; statusMessage: string; headers: Record<string, string> }) => void),
    cb?: (res: ReadableShim & { statusCode: number; statusMessage: string; headers: Record<string, string> }) => void,
  ) {
    let targetUrl: URL
    let opts: Record<string, unknown> = {}
    let callback = cb
    if (typeof optsOrCb === 'function') callback = optsOrCb
    else if (optsOrCb && typeof optsOrCb === 'object') opts = optsOrCb

    if (typeof urlOrOpts === 'string') {
      targetUrl = new URL(urlOrOpts)
    } else if (urlOrOpts instanceof URL) {
      targetUrl = urlOrOpts
    } else {
      opts = { ...urlOrOpts, ...opts }
      const proto = String(opts.protocol ?? defaultProtocol)
      const host = String(opts.hostname ?? opts.host ?? '127.0.0.1')
      const port = opts.port !== undefined ? `:${opts.port}` : ''
      const reqPath = String(opts.path ?? '/')
      targetUrl = new URL(`${proto}//${host}${port}${reqPath}`)
    }

    const method = String(opts.method ?? 'GET').toUpperCase()
    const rawHeaders = (opts.headers && typeof opts.headers === 'object' ? opts.headers : {}) as Record<string, string>
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = String(v)
    const bodyChunks: Uint8Array[] = []

    const clientReq = new WritableShim({
      write(chunk, _enc, done) {
        bodyChunks.push(typeof chunk === 'string' ? encoder.encode(chunk) : chunk instanceof Uint8Array ? chunk : encoder.encode(String(chunk)))
        done()
      },
      final(done) {
        done()
        pendingTimers++
        pendingTimerEpoch++
        const finishTask = () => {
          pendingTimers--
          pendingTimerEpoch++
        }
        const bodyBytes = concatBytes(bodyChunks)
        const portNum = targetUrl.port ? Number(targetUrl.port) : targetUrl.protocol === 'https:' ? 443 : 80
        const isLocal = targetUrl.hostname === '127.0.0.1' || targetUrl.hostname === 'localhost'
        const localHandler = isLocal ? virtualServers.get(portNum) : undefined

        if (localHandler) {
          // Pure in-isolate loopback dispatch (zero sockets, zero kernel)
          const reqStream = new ReadableShim() as ReadableShim & Record<string, unknown>
          reqStream.method = method
          reqStream.url = `${targetUrl.pathname}${targetUrl.search}`
          reqStream.headers = headers
          reqStream.httpVersion = '1.1'
          if (bodyBytes.byteLength > 0) reqStream.push(new BufferShim(bodyBytes))
          reqStream.push(null)

          const resChunks: Uint8Array[] = []
          const resHeaders: Record<string, string> = {}
          let statusCode = 200
          let statusMessage = 'OK'
          const serverRes = new WritableShim({
            write(chunk, _e, d) {
              resChunks.push(typeof chunk === 'string' ? encoder.encode(chunk) : chunk instanceof Uint8Array ? chunk : encoder.encode(String(chunk)))
              d()
            },
          }) as WritableShim & Record<string, unknown>
          serverRes.statusCode = 200
          serverRes.statusMessage = 'OK'
          serverRes.setHeader = (k: string, v: string | number | string[]) => {
            resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
            return serverRes
          }
          serverRes.getHeader = (k: string) => resHeaders[k.toLowerCase()]
          serverRes.removeHeader = (k: string) => { delete resHeaders[k.toLowerCase()] }
          serverRes.writeHead = (code: number, msgOrHeaders?: string | Record<string, string>, hdrs?: Record<string, string>) => {
            statusCode = code
            serverRes.statusCode = code
            if (typeof msgOrHeaders === 'string') {
              statusMessage = msgOrHeaders
              if (hdrs) for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = String(v)
            } else if (msgOrHeaders && typeof msgOrHeaders === 'object') {
              statusMessage = HTTP_STATUS_CODES[code] ?? 'OK'
              for (const [k, v] of Object.entries(msgOrHeaders)) resHeaders[k.toLowerCase()] = String(v)
            }
            serverRes.statusMessage = statusMessage
            return serverRes
          }
          const origEnd = serverRes.end.bind(serverRes)
          serverRes.end = (chunk?: unknown, encOrCb?: string | (() => void), endCb?: () => void) => {
            origEnd(chunk, encOrCb, endCb)
            queueMicrotask(() => {
              const incoming = new ReadableShim() as ReadableShim & { statusCode: number; statusMessage: string; headers: Record<string, string> }
              incoming.statusCode = Number(serverRes.statusCode ?? statusCode)
              incoming.statusMessage = String(serverRes.statusMessage ?? statusMessage)
              incoming.headers = resHeaders
              callback?.(incoming)
              clientReq.emit('response', incoming)
              const payload = concatBytes(resChunks)
              if (payload.byteLength > 0) incoming.push(new BufferShim(payload))
              incoming.push(null)
              finishTask()
            })
            return serverRes
          }
          try {
            localHandler(reqStream, serverRes)
          } catch (err) {
            clientReq.emit('error', err)
            finishTask()
          }
          return
        }

        // External HTTP(S) over fetch()
        fetch(targetUrl.toString(), {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' || bodyBytes.byteLength === 0 ? undefined : new Uint8Array(bodyBytes),
        })
          .then(async (resp) => {
            const respBytes = new Uint8Array(await resp.arrayBuffer())
            const incoming = new ReadableShim() as ReadableShim & { statusCode: number; statusMessage: string; headers: Record<string, string> }
            incoming.statusCode = resp.status
            incoming.statusMessage = resp.statusText || HTTP_STATUS_CODES[resp.status] || ''
            incoming.headers = {}
            resp.headers.forEach((v, k) => { incoming.headers[k.toLowerCase()] = v })
            callback?.(incoming)
            clientReq.emit('response', incoming)
            if (respBytes.byteLength > 0) incoming.push(new BufferShim(respBytes))
            incoming.push(null)
            finishTask()
          })
          .catch((err) => {
            clientReq.emit('error', err)
            finishTask()
          })
      },
    })
    return clientReq
  }

  function get(
    urlOrOpts: string | URL | Record<string, unknown>,
    optsOrCb?: Record<string, unknown> | ((res: ReadableShim & { statusCode: number; statusMessage: string; headers: Record<string, string> }) => void),
    cb?: (res: ReadableShim & { statusCode: number; statusMessage: string; headers: Record<string, string> }) => void,
  ) {
    const req = request(urlOrOpts, optsOrCb, cb)
    req.end()
    return req
  }

  const mod = {
    STATUS_CODES: HTTP_STATUS_CODES,
    createServer: (handler?: VirtualHttpHandler) => new VirtualServer(handler),
    Server: VirtualServer,
    request,
    get,
  }
  return { ...mod, default: mod }
}

interface ScheduledNodeTest {
  name: string
  fn: (t: { test: (name: string, fn: () => unknown | Promise<unknown>) => Promise<void> }) => unknown | Promise<unknown>
}
const scheduledNodeTests: ScheduledNodeTest[] = []
let currentSuitePrefix = ''

async function runScheduledNodeTests(): Promise<boolean> {
  if (scheduledNodeTests.length === 0) return true
  const tests = scheduledNodeTests.splice(0, scheduledNodeTests.length)
  let passed = 0
  let failed = 0
  for (let i = 0; i < tests.length; i++) {
    const item = tests[i]
    try {
      const ctx = {
        async test(subName: string, subFn: () => unknown | Promise<unknown>) {
          await subFn()
          currentStdout(`  ok - ${subName}\n`)
        },
      }
      await item.fn(ctx)
      passed++
      currentStdout(`ok ${i + 1} - ${item.name}\n`)
    } catch (err) {
      failed++
      const msg = err instanceof Error ? (err.stack ?? err.message) : String(err)
      currentStdout(`not ok ${i + 1} - ${item.name}\n`)
      currentStderr(`  ${msg}\n`)
    }
  }
  currentStdout(`# tests ${tests.length}\n# pass ${passed}\n# fail ${failed}\n`)
  return failed === 0
}

function createNodeTestShim() {
  const registerTest = (name: string, optsOrFn: unknown, maybeFn?: unknown) => {
    const fn = (typeof optsOrFn === 'function' ? optsOrFn : maybeFn) as ScheduledNodeTest['fn']
    const fullName = currentSuitePrefix ? `${currentSuitePrefix} > ${name}` : name
    scheduledNodeTests.push({ name: fullName, fn })
  }
  const describe = (name: string, fn: () => void) => {
    const prev = currentSuitePrefix
    currentSuitePrefix = prev ? `${prev} > ${name}` : name
    try {
      fn()
    } finally {
      currentSuitePrefix = prev
    }
  }
  const testFn = Object.assign(registerTest, {
    describe,
    it: registerTest,
    test: registerTest,
    skip: (_name: string) => {},
    todo: (_name: string) => {},
  })
  ;(testFn as unknown as { default: unknown }).default = testFn
  return testFn
}

const NODE_BUILTIN_NAMES = [
  'assert', 'buffer', 'crypto', 'events', 'fs', 'fs/promises', 'http', 'https',
  'module', 'os', 'path', 'path/posix', 'perf_hooks', 'process', 'querystring',
  'stream', 'stream/promises', 'string_decoder', 'test', 'timers', 'tty', 'url', 'util', 'zlib',
]

function builtinModule(name: string, fromFile: string): unknown {
  // subpath imports: resolve the root, then take a provided member —
  // require('fs/promises') is the promises API, not a node_modules lookup
  const slash = name.indexOf('/')
  if (slash !== -1) {
    const rootName = name.slice(0, slash)
    const rest = name.slice(slash + 1)
    if (rootName === 'path' && rest === 'posix') return { ...pathShim, default: pathShim }
    if (rootName === 'stream' && rest === 'promises') return { pipeline: streamPipeline }
    if (rootName === 'assert' && rest === 'strict') return builtinModule('assert', fromFile)
    const rootMod = builtinModule(rootName, fromFile) as Record<string, unknown> | null
    if (rootMod !== null && typeof rootMod === 'object' && rest in rootMod) {
      return rootMod[rest]
    }
    throw nodeError(
      'ERR_MODULE_NOT_FOUND',
      `Cannot find module '${name}' (required from ${fromFile})`,
    )
  }
  switch (name) {
    case 'fs':
      return { ...sandboxFs, promises: fsPromises, default: sandboxFs }
    case 'path':
      return { ...pathShim, posix: pathShim, default: pathShim }
    case 'os':
      return { ...osShim, default: osShim }
    case 'events':
      return { EventEmitter: EventEmitterShim, default: EventEmitterShim }
    case 'stream': {
      const streamMod = {
        Stream: StreamShim,
        Readable: ReadableShim,
        Writable: WritableShim,
        Duplex: DuplexShim,
        Transform: TransformShim,
        PassThrough: PassThroughShim,
        pipeline: streamPipeline,
        promises: { pipeline: streamPipeline },
      }
      return { ...streamMod, default: StreamShim }
    }
    case 'zlib': {
      const wrapCb = (format: 'gzip' | 'deflate' | 'deflate-raw', decompress: boolean) =>
        (input: string | Uint8Array, optsOrCb: unknown, maybeCb?: (err: Error | null, res?: BufferShim) => void) => {
          const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as ((err: Error | null, res?: BufferShim) => void) | undefined
          const p = webCompress(input, format, decompress)
          if (!cb) return p
          pendingTimers++
          p.then(
            (res) => { pendingTimers--; cb(null, res) },
            (err) => { pendingTimers--; cb(err instanceof Error ? err : new Error(String(err))) },
          )
        }
      const mod = {
        gzip: wrapCb('gzip', false),
        gunzip: wrapCb('gzip', true),
        deflate: wrapCb('deflate', false),
        inflate: wrapCb('deflate', true),
        deflateRaw: wrapCb('deflate-raw', false),
        inflateRaw: wrapCb('deflate-raw', true),
      }
      return { ...mod, default: mod }
    }
    case 'http':
      return createHttpShim('http:')
    case 'https':
      return createHttpShim('https:')
    case 'test':
      return createNodeTestShim()
    case 'perf_hooks':
      return { performance: globalThis.performance, default: { performance: globalThis.performance } }
    case 'module':
      return {
        builtinModules: [...NODE_BUILTIN_NAMES],
        isBuiltin: (id: string) => NODE_BUILTIN_NAMES.includes(id.startsWith('node:') ? id.slice(5) : id),
        createRequire: (filename: string) => makeRequire(filename.startsWith('file://') ? filename.slice(7) : filename),
      }
    case 'util': {
      const utilMod = {
        format,
        inspect: (value: unknown) => inspect(value, 1),
        TextEncoder,
        TextDecoder,
        isDeepStrictEqual: (a: unknown, b: unknown) => isDeepStrictEqual(a, b),
        deprecate: <T extends (...args: unknown[]) => unknown>(fn: T) => fn,
        inherits: (ctor: { prototype: object }, superCtor: { prototype: object }) => {
          Object.setPrototypeOf(ctor.prototype, superCtor.prototype)
        },
        stripVTControlCharacters: (str: string) => str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, ''),
        promisify: (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
          new Promise((resolve, reject) => {
            ;(fn as (...a: unknown[]) => unknown)(...args, (err: unknown, ...values: unknown[]) => {
              if (err !== null && err !== undefined) reject(err)
              else resolve(values[0])
            })
          }),
        callbackify: (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
          const callback = args.pop() as (err: unknown, value?: unknown) => void
          Promise.resolve()
            .then(() => (fn as (...a: unknown[]) => unknown)(...args))
            .then(
              (value) => callback(null, value),
              (err) => callback(err ?? new Error('callbackified function rejected')),
            )
        },
        types: {
          isDate: (v: unknown) => v instanceof Date,
          isPromise: (v: unknown) => v instanceof Promise,
          isRegExp: (v: unknown) => v instanceof RegExp,
          isUint8Array: (v: unknown) => v instanceof Uint8Array,
          isArrayBuffer: (v: unknown) => v instanceof ArrayBuffer,
          isMap: (v: unknown) => v instanceof Map,
          isSet: (v: unknown) => v instanceof Set,
          isNativeError: (v: unknown) => v instanceof Error,
        },
      }
      return { ...utilMod, default: utilMod }
    }
    case 'buffer':
      return { Buffer: BufferShim, default: { Buffer: BufferShim } }
    case 'process':
      return processShim
    case 'crypto': {
      const webcrypto = globalThis.crypto
      const randomBytes = (size: number) => {
        const out = new BufferShim(new Uint8Array(size))
        webcrypto.getRandomValues(out)
        return out
      }
      const randomInt = (minOrMax: number, max?: number) => {
        const lo = max === undefined ? 0 : minOrMax
        const hi = max === undefined ? minOrMax : max
        const range = hi - lo
        if (range <= 0) throw new RangeError('randomInt: max must be greater than min')
        const arr = new Uint32Array(1)
        webcrypto.getRandomValues(arr)
        return lo + (arr[0] % range)
      }
      const timingSafeEqual = (a: Uint8Array, b: Uint8Array) => {
        if (a.byteLength !== b.byteLength) throw new RangeError('Input buffers must have the same byte length')
        let diff = 0
        for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i]
        return diff === 0
      }
      const pickHashFn = (algorithm: string): ((b: Uint8Array) => Uint8Array) => {
        const algo = algorithm.toLowerCase().replace(/-/g, '')
        if (algo === 'sha256') return sha256Bytes
        if (algo === 'sha1') return sha1Bytes
        throw nodeError(
          'ERR_CRYPTO_UNKNOWN_DIGEST',
          `Digest method not supported in the Cell sandbox: ${algorithm} (sha256 and sha1 are available)`,
        )
      }
      const formatDigest = (digestBytes: Uint8Array, encoding?: string) => {
        if (encoding === 'hex') return bytesToHex(digestBytes)
        if (encoding === 'base64') return bytesToBase64(digestBytes)
        if (encoding === 'latin1' || encoding === 'binary') return new BufferShim(digestBytes).toString('latin1')
        return new BufferShim(digestBytes)
      }
      const createHash = (algorithm: string) => {
        const hashFn = pickHashFn(algorithm)
        const chunks: Uint8Array[] = []
        return {
          update(input: string | Uint8Array) {
            chunks.push(typeof input === 'string' ? encoder.encode(input) : input)
            return this
          },
          digest(encoding?: string) {
            return formatDigest(hashFn(concatBytes(chunks)), encoding)
          },
        }
      }
      const createHmac = (algorithm: string, key: string | Uint8Array) => {
        const hashFn = pickHashFn(algorithm)
        const keyBytes = typeof key === 'string' ? encoder.encode(key) : key
        const chunks: Uint8Array[] = []
        return {
          update(input: string | Uint8Array) {
            chunks.push(typeof input === 'string' ? encoder.encode(input) : input)
            return this
          },
          digest(encoding?: string) {
            return formatDigest(hmacBytes(hashFn, keyBytes, concatBytes(chunks)), encoding)
          },
        }
      }
      const cryptoMod = {
        webcrypto,
        randomBytes,
        randomInt,
        randomUUID: () => webcrypto.randomUUID(),
        timingSafeEqual,
        createHash,
        createHmac,
      }
      return { ...cryptoMod, default: cryptoMod }
    }
    case 'tty':
      return {
        isatty: () => false,
        WriteStream: class { isTTY = false },
        ReadStream: class { isTTY = false },
        default: { isatty: () => false },
      }
    case 'assert': {
      const ok = (value: unknown, message?: string) => {
        if (!value) throw new Error(`AssertionError: ${message ?? 'ok() failed'}`)
      }
      const assertMod = Object.assign(ok, {
        ok,
        equal: (a: unknown, b: unknown, message?: string) => {
          // eslint-disable-next-line eqeqeq
          if (a != b) throw new Error(`AssertionError: ${message ?? `${inspect(a, 1)} == ${inspect(b, 1)}`}`)
        },
        notEqual: (a: unknown, b: unknown, message?: string) => {
          // eslint-disable-next-line eqeqeq
          if (a == b) throw new Error(`AssertionError: ${message ?? `${inspect(a, 1)} != ${inspect(b, 1)}`}`)
        },
        strictEqual: (a: unknown, b: unknown, message?: string) => {
          if (!Object.is(a, b)) throw new Error(`AssertionError: ${message ?? `${inspect(a, 1)} === ${inspect(b, 1)}`}`)
        },
        notStrictEqual: (a: unknown, b: unknown, message?: string) => {
          if (Object.is(a, b)) throw new Error(`AssertionError: ${message ?? `${inspect(a, 1)} !== ${inspect(b, 1)}`}`)
        },
        deepStrictEqual: (a: unknown, b: unknown, message?: string) => {
          if (!isDeepStrictEqual(a, b)) throw new Error(`AssertionError: ${message ?? `${inspect(a, 1)} deepStrictEqual ${inspect(b, 1)}`}`)
        },
        deepEqual: (a: unknown, b: unknown, message?: string) => {
          if (!isDeepStrictEqual(a, b)) throw new Error(`AssertionError: ${message ?? `${inspect(a, 1)} deepEqual ${inspect(b, 1)}`}`)
        },
        notDeepStrictEqual: (a: unknown, b: unknown, message?: string) => {
          if (isDeepStrictEqual(a, b)) throw new Error(`AssertionError: ${message ?? `${inspect(a, 1)} notDeepStrictEqual ${inspect(b, 1)}`}`)
        },
        match: (str: string, re: RegExp, message?: string) => {
          if (!re.test(str)) throw new Error(`AssertionError: ${message ?? `${inspect(str, 1)} does not match ${re}`}`)
        },
        throws: (fn: () => void, expected?: RegExp | { message?: RegExp } | ((e: unknown) => boolean), message?: string) => {
          let threw = false
          let caught: unknown
          try { fn() } catch (e) { threw = true; caught = e }
          if (!threw) throw new Error(`AssertionError: ${message ?? 'Missing expected exception'}`)
          if (expected instanceof RegExp) {
            const msg = caught instanceof Error ? caught.message : String(caught)
            if (!expected.test(msg)) throw new Error(`AssertionError: error '${msg}' did not match ${expected}`)
          } else if (typeof expected === 'function') {
            if (!expected(caught)) throw new Error(`AssertionError: ${message ?? 'error predicate returned false'}`)
          }
        },
        doesNotThrow: (fn: () => void, message?: string) => {
          try { fn() } catch (e) { throw new Error(`AssertionError: ${message ?? `Unexpected error: ${e}`}`) }
        },
        rejects: async (fnOrPromise: (() => Promise<unknown>) | Promise<unknown>, expected?: RegExp) => {
          let rejected = false
          let caught: unknown
          try { await (typeof fnOrPromise === 'function' ? fnOrPromise() : fnOrPromise) } catch (e) { rejected = true; caught = e }
          if (!rejected) throw new Error('AssertionError: Missing expected rejection')
          if (expected instanceof RegExp) {
            const msg = caught instanceof Error ? caught.message : String(caught)
            if (!expected.test(msg)) throw new Error(`AssertionError: rejection '${msg}' did not match ${expected}`)
          }
        },
        fail: (message?: string) => { throw new Error(`AssertionError: ${message ?? 'Failed'}`) },
      })
      ;(assertMod as unknown as { strict: unknown; default: unknown }).strict = assertMod
      ;(assertMod as unknown as { strict: unknown; default: unknown }).default = assertMod
      return assertMod
    }
    case 'url': {
      const fileURLToPath = (u: string | URL) => {
        const parsed = typeof u === 'string' ? new URL(u) : u
        if (parsed.protocol !== 'file:') throw new TypeError('The URL must be of scheme file')
        return decodeURIComponent(parsed.pathname)
      }
      const pathToFileURL = (p: string) => new URL(`file://${encodeURI(normalizePath(p, processShim.cwd()))}`)
      return { URL, URLSearchParams, fileURLToPath, pathToFileURL, default: { URL, URLSearchParams, fileURLToPath, pathToFileURL } }
    }
    case 'querystring':
      return {
        parse: (qs: string) => Object.fromEntries(new URLSearchParams(qs)),
        stringify: (obj: Record<string, string>) => new URLSearchParams(obj).toString(),
        default: {},
      }
    case 'timers':
      return { setTimeout: trackedSetTimeout, setInterval: trackedSetInterval, clearTimeout: trackedClearTimeout, clearInterval: trackedClearInterval, setImmediate: (fn: () => void) => trackedSetTimeout(fn, 0), default: {} }
    case 'string_decoder':
      return { StringDecoder: class StringDecoder { decode(bytes: Uint8Array) { return decoder.decode(bytes) } }, default: {} }
    default:
      throw nodeError(
        'MODULE_NOT_FOUND',
        `Module '${name}' is a Node builtin that the Cell sandbox does not implement yet (required from ${fromFile}). Browser-safe packages may offer a /browser entry — install that instead.`,
      )
  }
}

// ---- process ------------------------------------------------------------

const argv0 = '/usr/local/bin/node'

const processShim = {
  argv: [argv0, '/index.js'] as string[],
  argv0,
  execPath: argv0,
  env: { NODE_ENV: 'development', HOME: '/home/user', USER: 'user', SHELL: '/bin/bash', PATH: '/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin' } as Record<string, string>,
  pid: Math.floor(Math.random() * 30000) + 1000,
  ppid: 1,
  platform: 'linux',
  arch: 'x64',
  version: 'v22.14.0',
  versions: {
    node: '22.14.0',
    v8: '12.4.254.21-node.22',
    uv: '1.49.2',
    zlib: '1.3.1',
    brotli: '1.1.0',
    ares: '1.34.4',
    modules: '127',
    nghttp2: '1.64.0',
    napi: '9',
    llhttp: '9.2.1',
    openssl: '3.0.15+quic',
    unicode: '16.0',
  },
  release: { name: 'node', lts: 'Jod' },
  cwd: () => '/',
  chdir: (_dir?: string) => {},
  uptime: () => globalThis.performance.now() / 1000,
  exit: (code = 0) => {
    throw new ExitError(code)
  },
  nextTick: (fn: (...args: unknown[]) => void, ...args: unknown[]) => {
    queueMicrotask(() => fn(...(args as [])))
  },
  hrtime: Object.assign(
    (prev?: [number, number]): [number, number] => {
      const nowMs = globalThis.performance.now()
      const sec = Math.floor(nowMs / 1000)
      const ns = Math.floor((nowMs - sec * 1000) * 1e6)
      if (!prev) return [sec, ns]
      let ds = sec - prev[0]
      let dns = ns - prev[1]
      if (dns < 0) { ds--; dns += 1e9 }
      return [ds, dns]
    },
    { bigint: () => BigInt(Math.round(globalThis.performance.now() * 1e6)) },
  ),
  memoryUsage: () => ({ rss: 48 * 1024 * 1024, heapTotal: 20 * 1024 * 1024, heapUsed: 12 * 1024 * 1024, external: 2 * 1024 * 1024, arrayBuffers: 1024 * 1024 }),
  on: () => {},
  stdout: { write: (text: string) => { currentStdout(typeof text === 'string' ? text : decoder.decode(text)) ; return true }, isTTY: false },
  stderr: { write: (text: string) => { currentStderr(typeof text === 'string' ? text : decoder.decode(text)); return true }, isTTY: false },
}

// ---- exec ---------------------------------------------------------------

/** Bounded event-loop drain: wait until no timer fires within a quiet
 * window (or the hard cap hits). process.exit() short-circuits it. */
let exitRequested: number | null = null
async function drainEventLoop(quietMs = 120, capMs = 240_000): Promise<void> {
  const deadline = Date.now() + capMs
  // Always flush pending microtasks scheduled synchronously during module eval
  for (let m = 0; m < 4; m++) await Promise.resolve()
  for (;;) {
    if (exitRequested !== null) return
    if (pendingTimers === 0) {
      await Promise.resolve()
      if (pendingTimers === 0) return
    }
    const before = pendingTimerEpoch
    await new Promise((resolve) => setTimeout(resolve, quietMs))
    if (pendingTimerEpoch === before && pendingTimers === 0) return
    if (Date.now() > deadline) return
  }
}

/** every setTimeout/setInterval bumps this epoch */
let pendingTimerEpoch = 0
let pendingTimers = 0
const pendingTimerHandles = new Set<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>()
function trackedSetTimeout(fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]): ReturnType<typeof setTimeout> {
  pendingTimerEpoch++
  pendingTimers++
  const handle = setTimeout(() => {
    pendingTimers--
    pendingTimerHandles.delete(handle)
    try {
      fn(...rest)
    } catch (err) {
      currentStderr(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
    }
  }, ms)
  pendingTimerHandles.add(handle)
  return handle
}
function trackedSetInterval(fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]): ReturnType<typeof setInterval> {
  pendingTimerEpoch++
  const handle = setInterval(() => {
    try {
      fn(...rest)
    } catch (err) {
      currentStderr(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
    }
  }, ms)
  pendingTimerHandles.add(handle)
  return handle
}
/** clears must release the tracked handle — otherwise a cleared timer
 * makes the event-loop drain spin until the host timeout kills the run */
function trackedClearTimeout(handle: unknown): void {
  if (pendingTimerHandles.delete(handle as ReturnType<typeof setTimeout>)) pendingTimers--
  clearTimeout(handle as ReturnType<typeof setTimeout>)
}
function trackedClearInterval(handle: unknown): void {
  pendingTimerHandles.delete(handle as ReturnType<typeof setInterval>)
  clearInterval(handle as ReturnType<typeof setInterval>)
}

const BASE_PROCESS_ENV: Record<string, string> = {
  NODE_ENV: 'development',
  HOME: '/home/user',
  PATH: '/usr/local/bin:/usr/bin:/bin',
}

function resetRunTransientState() {
  // Restore any base files that were deleted during the previous run
  for (const path of removed) {
    if (baseFileHas(path)) indexFile(path, false)
  }
  // Remove any files/dirs only added transiently by the previous run
  for (let i = 0; i < runAddedFiles.length; i++) {
    const f = runAddedFiles[i]
    if (!baseFileHas(f)) unindexFile(f)
  }
  runAddedFiles.length = 0
  for (let i = runAddedDirs.length - 1; i >= 0; i--) {
    const d = runAddedDirs[i]
    const ch = dirChildren.get(d)
    if (ch === undefined || ch.size === 0) {
      knownDirs.delete(d)
      dirChildren.delete(d)
      unindexFile(d)
    }
  }
  runAddedDirs.length = 0
  // Restore hidden paths back into dirChildren if they exist in base
  for (const h of runHidden) {
    if (baseFileHas(h)) indexFile(h, false)
  }
  runHidden.clear()
  runOverrides.clear()
  overlay.clear()
  virtualServers.clear()
  scheduledNodeTests.length = 0
  currentSuitePrefix = ''
  removed.clear()
}

self.onmessage = async (event: MessageEvent<ExecRequest | ExecDeltaRequest>) => {
  const msg = event.data
  if (msg.type !== 'exec' && msg.type !== 'exec-delta') return
  currentId = msg.id
  exitRequested = null
  moduleCache.clear()
  for (const handle of pendingTimerHandles) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
    clearInterval(handle as ReturnType<typeof setInterval>)
  }
  pendingTimerHandles.clear()
  pendingTimers = 0
  resolveCache = createResolveCache()
  // Reset process.env cleanly to baseline + per-run env (zero cross-run leakage)
  processShim.env = { ...BASE_PROCESS_ENV, ...(msg.env ?? {}) }

  if (msg.type === 'exec') {
    knownDirs.clear()
    knownDirs.add('/')
    dirChildren.clear()
    dirChildren.set('/', new Set())
    payloadBuffer = msg.payload.buffer
    payloadIndex.clear()
    deltaBytes.clear()
    decoded.clear()
    overlay.clear()
    removed.clear()
    runOverrides.clear()
    runHidden.clear()
    runAddedFiles.length = 0
    runAddedDirs.length = 0
    for (let i = 0; i < msg.payload.index.length; i++) {
      const [path, offset, length, kind] = msg.payload.index[i]
      if (kind === 'dir') {
        indexDir(path, false)
        continue
      }
      payloadIndex.set(path, [offset, length])
      indexFile(path, false)
    }
  } else {
    // Incremental delta exec on a warm worker: apply ONLY changed/deleted files in O(delta)!
    resetRunTransientState()
    for (let i = 0; i < msg.deletes.length; i++) {
      const del = msg.deletes[i]
      if (deltaBytes.delete(del) || payloadIndex.delete(del)) {
        decoded.delete(del)
        unindexFile(del)
      } else if (knownDirs.has(del)) {
        const doomed: string[] = []
        collectFilesUnder(del, doomed)
        for (let j = 0; j < doomed.length; j++) {
          deltaBytes.delete(doomed[j])
          payloadIndex.delete(doomed[j])
          decoded.delete(doomed[j])
          unindexFile(doomed[j])
        }
        knownDirs.delete(del)
        dirChildren.delete(del)
        unindexFile(del)
      }
    }
    if (msg.dirs !== undefined) {
      for (let i = 0; i < msg.dirs.length; i++) indexDir(msg.dirs[i], false)
    }
    for (let i = 0; i < msg.upserts.length; i++) {
      const [path, bytes] = msg.upserts[i]
      deltaBytes.set(path, bytes)
      decoded.delete(path)
      indexFile(path, false)
    }
    if (msg.hidePaths !== undefined) {
      for (let i = 0; i < msg.hidePaths.length; i++) {
        const h = msg.hidePaths[i]
        runHidden.add(h)
        unindexFile(h)
      }
    }
    if (msg.filesOverride !== undefined) {
      for (const [path, text] of Object.entries(msg.filesOverride)) {
        runOverrides.set(path, text)
        indexFile(path, true)
      }
    }
  }

  processShim.argv = [argv0, msg.entry, ...msg.argv]
  ;(processShim as { exitCode?: number }).exitCode = undefined
  processShim.cwd = () => msg.cwd
  processShim.chdir = (dir?: string) => {
    msg.cwd = normalizePath(dir ?? '/', msg.cwd)
  }

  let exitCode = 0
  currentStdout = (text) => send({ type: 'out', id: msg.id, stream: 'stdout', text })
  currentStderr = (text) => send({ type: 'out', id: msg.id, stream: 'stderr', text })

  try {
    const entry = msg.entry
    if (!fileHas(entry)) {
      throw nodeError('MODULE_NOT_FOUND', `Cannot find module '${entry}'`)
    }
    const entryBase = entry.slice(entry.lastIndexOf('/') + 1)
    makeRequire(entry)(`./${entryBase}`)
  } catch (err) {
    if (err instanceof ExitError) {
      exitCode = err.code
    } else {
      exitCode = 1
      const text = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : inspect(err, 1)
      currentStderr(`${text}\n`)
    }
  }

  await drainEventLoop()
  if (scheduledNodeTests.length > 0) {
    const allPassed = await runScheduledNodeTests()
    if (!allPassed && exitCode === 0) exitCode = 1
    await drainEventLoop()
  }
  if (exitRequested !== null) {
    exitCode = exitRequested
  } else if (exitCode === 0) {
    const shimCode = (processShim as { exitCode?: unknown }).exitCode
    if (typeof shimCode === 'number') exitCode = shimCode
  }

  // report the filesystem diff so the host can apply it to the real VFS —
  // only what this process actually touched
  for (const [path, content] of overlay) {
    const original = runOverrides.has(path) ? runOverrides.get(path) : baseFileRead(path)
    if (original !== content) {
      send({ type: 'vfs-write', id: msg.id, path, content })
      // Keep warm worker base in sync with the host write-back
      deltaBytes.set(path, encoder.encode(content))
      decoded.set(path, content)
      indexFile(path, false)
    }
  }
  for (const path of removed) {
    if (baseFileHas(path)) {
      send({ type: 'vfs-delete', id: msg.id, path })
      deltaBytes.delete(path)
      payloadIndex.delete(path)
      decoded.delete(path)
      unindexFile(path)
    }
  }
  resetRunTransientState()
  send({ type: 'exit', id: msg.id, code: exitCode })
}
