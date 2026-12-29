import type {
  ByteString,
  BufferEncoding,
  CpOptions,
  CreateExclusiveOptions,
  FileContent,
  IFileSystem,
  FsStat,
  MkdirOptions,
  RmOptions,
} from 'just-bash'
import type { Vfs } from '../vfs/types'
import { isProtectedPath, isWriteProtectedPath } from '../vfs/protected-paths'

interface ReadFileOptions {
  encoding?: BufferEncoding | null
}

interface WriteFileOptions {
  encoding?: BufferEncoding
}

const FILE_MODE = 0o644
const DIR_MODE = 0o755

const sharedEncoder = new TextEncoder()
const sharedUtf8Decoder = new TextDecoder('utf-8', { fatal: false })
const sharedLatin1Decoder = new TextDecoder('latin1')

/**
 * Paths that live in the volatile system zone instead of the VFS: temp
 * files and device nodes have no business surviving a reload.
 */
export const SYS_PREFIXES = ['/tmp', '/dev', '/proc', '/etc', '/var', '/usr', '/bin', '/lib', '/opt', '/srv', '/mnt', '/media', '/run', '/sys', '/root']
const SYS_TOP_SEGMENTS = new Set(SYS_PREFIXES.map((p) => p.slice(1)))

interface Dirent {
  name: string
  isFile: boolean
  isDirectory: boolean
  isSymbolicLink: boolean
}

function isAlreadyNormalized(p: string): boolean {
  const len = p.length
  if (len === 0 || p.charCodeAt(0) !== 47) return false
  if (len === 1) return true
  if (p.charCodeAt(len - 1) === 47) return false
  if (p.includes('//')) return false
  if (!p.includes('/.')) return true
  return !p.includes('/./') && !p.includes('/../') && !p.endsWith('/.') && !p.endsWith('/..')
}

function normalize(p: string): string {
  if (isAlreadyNormalized(p)) return p
  if (p.charCodeAt(0) !== 47) p = `/${p}`
  const parts: string[] = []
  let start = 1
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

function decode(content: FileContent): string {
  return typeof content === 'string' ? content : sharedUtf8Decoder.decode(content)
}

function toByteString(text: string): string {
  // ByteString is latin1-shaped: one char per byte.
  const bytes = sharedEncoder.encode(text)
  const len = bytes.byteLength
  if (len === 0) return ''
  if (len <= 8192) return String.fromCharCode(...bytes)
  const chunks: string[] = []
  for (let i = 0; i < len; i += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, len))))
  }
  return chunks.join('')
}

type Zone = { zone: 'vfs'; vpath: string } | { zone: 'sys'; spath: string } | { zone: 'devnull' }

/**
 * just-bash IFileSystem over the Cell Vfs with identity mapping: bash paths
 * ARE VFS paths (a real user machine — /home/user is HOME and lives in the
 * VFS; /tmp & friends are volatile sidecar state). Symlinks and mode bits
 * live in sidecar maps — the Vfs itself stays content-only.
 */
const FS_META_PATH = '/home/user/.cell/fs-meta.json'

interface SharedSidecar {
  symlinks: Map<string, string>
  modes: Map<string, number>
  save(): void
  prune(path: string): void
  remap(from: string, to: string): void
}

const sidecarStores = new WeakMap<Vfs, SharedSidecar>()

/** O(1) first-segment check against SYS_TOP_SEGMENTS (replaces 15 linear prefix scans). */
const isSysPath = (p: string): boolean => {
  if (p.length <= 1) return false
  const slash = p.indexOf('/', 1)
  const top = slash === -1 ? p.slice(1) : p.slice(1, slash)
  return SYS_TOP_SEGMENTS.has(top)
}

/**
 * One sidecar per raw Vfs, shared by every VfsBackedFs built on it,
 * persisted as an ordinary file (~/.cell/fs-meta.json) so autosave and
 * cell save carry it with no schema change. Absent/corrupt file = empty
 * sidecar = today's defaults. Only non-sys entries persist (sys zone is
 * per-boot). VFS delete/rename events prune/remap entries so editor-side
 * changes cannot leave stale modes on recreated files.
 */
function sidecarFor(metaVfs: Vfs): SharedSidecar {
  const existing = sidecarStores.get(metaVfs)
  if (existing) return existing
  const symlinks = new Map<string, string>()
  const modes = new Map<string, number>()
  try {
    const raw = metaVfs.read(FS_META_PATH)
    if (raw !== null) {
      const parsed = JSON.parse(raw) as { symlinks?: Record<string, string>; modes?: Record<string, number> }
      for (const [path, target] of Object.entries(parsed.symlinks ?? {})) {
        if (typeof target === 'string') symlinks.set(path, target)
      }
      for (const [path, mode] of Object.entries(parsed.modes ?? {})) if (typeof mode === 'number') modes.set(path, mode)
    }
  } catch {
    // corrupt meta file: fail soft to an empty sidecar
  }
  const store: SharedSidecar = {
    symlinks,
    modes,
    save() {
      try {
        const keptLinks = Object.fromEntries([...symlinks].filter(([path]) => !isSysPath(path)))
        const keptModes = Object.fromEntries([...modes].filter(([path]) => !isSysPath(path)))
        metaVfs.write(FS_META_PATH, `${JSON.stringify({ symlinks: keptLinks, modes: keptModes }, null, 2)}\n`)
      } catch {
        // persistence is best-effort; in-memory state still shared
      }
    },
    prune(path: string) {
      if (symlinks.size === 0 && modes.size === 0) return
      let changed = false
      const prefix = `${path}/`
      for (const key of symlinks.keys()) if (key === path || key.startsWith(prefix)) { symlinks.delete(key); changed = true }
      for (const key of modes.keys()) if (key === path || key.startsWith(prefix)) { modes.delete(key); changed = true }
      if (changed) store.save()
    },
    remap(from: string, to: string) {
      if (symlinks.size === 0 && modes.size === 0) return
      let changed = false
      const prefix = `${from}/`
      for (const [key, target] of [...symlinks]) {
        if (key === from || key.startsWith(prefix)) {
          symlinks.delete(key)
          symlinks.set(to + key.slice(from.length), target)
          changed = true
        }
      }
      for (const [key, mode] of [...modes]) {
        if (key === from || key.startsWith(prefix)) {
          modes.delete(key)
          modes.set(to + key.slice(from.length), mode)
          changed = true
        }
      }
      if (changed) store.save()
    },
  }
  let selfSaving = false
  const reload = () => {
    symlinks.clear()
    modes.clear()
    try {
      const raw = metaVfs.read(FS_META_PATH)
      if (raw !== null) {
        const parsed = JSON.parse(raw) as { symlinks?: Record<string, string>; modes?: Record<string, number> }
        for (const [path, target] of Object.entries(parsed.symlinks ?? {})) {
          if (typeof target === 'string') symlinks.set(path, target)
        }
        for (const [path, mode] of Object.entries(parsed.modes ?? {})) if (typeof mode === 'number') modes.set(path, mode)
      }
    } catch {
      // corrupt meta file: empty sidecar
    }
  }
  const innerSave = store.save
  store.save = () => {
    selfSaving = true
    try { innerSave() } finally { selfSaving = false }
  }
  metaVfs.watch((event) => {
    // external rewrite/reset of the meta file (cell load, editor) and
    // whole-tree restore (single 'write /' event): reload from disk
    // instead of resurrecting stale links on the next save
    if (event.path === FS_META_PATH) {
      if (!selfSaving) reload()
      return
    }
    if (event.kind === 'write' && event.path === '/') {
      reload()
      return
    }
    if (event.kind === 'rename' && event.to === FS_META_PATH) {
      if (!selfSaving) reload()
      return
    }
    if (event.kind === 'delete') store.prune(event.path)
    if (event.kind === 'rename' && event.to !== undefined) store.remap(event.path, event.to)
  })
  sidecarStores.set(metaVfs, store)
  return store
}

export class VfsBackedFs implements IFileSystem {
  private sysDirs = new Set<string>(['/', '/tmp', '/dev', '/dev/null', '/proc', '/proc/self', '/proc/1', '/proc/sys', '/proc/sys/kernel', '/etc', '/home', '/var', '/var/log', '/run', '/sys', '/sys/fs', '/sys/fs/cgroup', '/usr/local', '/usr/local/bin'])
  private sysFiles = new Map<string, string>([
    // system identity: standard Ubuntu 24.04.2 LTS x86_64 workstation
    ['/etc/os-release', [
      'PRETTY_NAME="Ubuntu 24.04.2 LTS"',
      'NAME="Ubuntu"',
      'VERSION_ID="24.04"',
      'VERSION="24.04.2 LTS (Noble Numbat)"',
      'VERSION_CODENAME=noble',
      'ID=ubuntu',
      'ID_LIKE=debian',
      'HOME_URL="https://www.ubuntu.com/"',
      'SUPPORT_URL="https://help.ubuntu.com/"',
      'BUG_REPORT_URL="https://bugs.launchpad.net/ubuntu/"',
      'PRIVACY_POLICY_URL="https://www.ubuntu.com/legal/terms-and-policies/privacy-policy"',
      'UBUNTU_CODENAME=noble',
      '',
    ].join('\n')],
    ['/etc/lsb-release', [
      'DISTRIB_ID=Ubuntu',
      'DISTRIB_RELEASE=24.04',
      'DISTRIB_CODENAME=noble',
      'DISTRIB_DESCRIPTION="Ubuntu 24.04.2 LTS"',
      '',
    ].join('\n')],
    ['/etc/hostname', 'devbox\n'],
    ['/etc/hosts', '127.0.0.1\tlocalhost\n127.0.1.1\tdevbox\n::1\tlocalhost ip6-localhost ip6-loopback\n'],
    ['/etc/passwd', 'root:x:0:0:root:/root:/bin/bash\ndaemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin\nwww-data:x:33:33:www-data:/var/www:/usr/sbin/nologin\nuser:x:1000:1000:User,,,:/home/user:/bin/bash\n'],
    ['/etc/group', 'root:x:0:\nsudo:x:27:user\nuser:x:1000:\ndocker:x:999:user\n'],
    ['/etc/resolv.conf', 'nameserver 1.1.1.1\nnameserver 8.8.8.8\noptions edns0 trust-ad\n'],
    ['/etc/shells', '/bin/sh\n/usr/bin/sh\n/bin/bash\n/usr/bin/bash\n/bin/dash\n'],
    ['/etc/timezone', 'Etc/UTC\n'],
    ['/etc/debian_version', 'trixie/sid\n'],
    ['/etc/issue', 'Ubuntu 24.04.2 LTS \\n \\l\n\n'],
    ['/proc/version', 'Linux version 6.8.0-51-generic (buildd@lcy02-amd64-042) (x86_64-linux-gnu-gcc-13 (Ubuntu 13.3.0-6ubuntu2~24.04) 13.3.0, GNU ld (GNU Binutils for Ubuntu) 2.42) #52-Ubuntu SMP PREEMPT_DYNAMIC Thu Dec 5 13:09:44 UTC 2024\n'],
    ['/proc/loadavg', '0.31 0.24 0.19 1/412 8301\n'],
    ['/proc/self/cmdline', '/bin/bash\n'],
    ['/proc/self/status', 'Name:\tbash\nState:\tR (running)\nPid:\t1042\nPPid:\t1\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nVmRSS:\t   10240 kB\nThreads:\t1\n'],
    ['/proc/1/cmdline', '/sbin/init\n'],
    ['/proc/mounts', '/dev/sda1 / ext4 rw,relatime,errors=remount-ro 0 0\nproc /proc proc rw,nosuid,nodev,noexec,relatime 0 0\nsysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0\ntmpfs /run tmpfs rw,nosuid,nodev,noexec,relatime 0 0\ntmpfs /dev/shm tmpfs rw,nosuid,nodev 0 0\n'],
    ['/proc/1/cgroup', '0::/init.scope\n'],
    ['/proc/sys/kernel/hostname', 'devbox\n'],
    ['/proc/stat', 'cpu  14281 0 3812 842910 214 0 118 0 0 0\ncpu0 3610 0 940 210720 55 0 31 0 0 0\ncpu1 3521 0 960 210810 52 0 29 0 0 0\ncpu2 3590 0 950 210680 54 0 28 0 0 0\ncpu3 3560 0 962 210700 53 0 30 0 0 0\nprocesses 8301\nprocs_running 1\nprocs_blocked 0\n'],
    ['/sys/fs/cgroup/memory.max', '17179869184\n'],
    ['/proc/uptime', '8640.00 31200.00\n'],
    ['/proc/meminfo', [
      'MemTotal:       16254912 kB',
      'MemFree:         4202496 kB',
      'MemAvailable:    9433088 kB',
      'Buffers:          512000 kB',
      'Cached:          5690368 kB',
      'SwapTotal:       2097152 kB',
      'SwapFree:        2097152 kB',
      '',
    ].join('\n')],
    ['/proc/cpuinfo', [0, 1, 2, 3].map((id) => [
      `processor\t: ${id}`,
      'vendor_id\t: GenuineIntel',
      'cpu family\t: 6',
      'model\t\t: 106',
      'model name\t: Intel(R) Xeon(R) Platinum 8375C CPU @ 2.90GHz',
      'stepping\t: 6',
      'cpu MHz\t\t: 2900.000',
      'cache size\t: 55296 KB',
      'cpu cores\t: 4',
      'flags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush mmx fxsr sse sse2 ss ht syscall nx pdpe1gb rdtscp lm constant_tsc avx avx2 fma aes pclmulqdq',
      '',
    ].join('\n')).join('\n')],
    ['/usr/local/bin/node', '#!/usr/bin/env sh\n# Node.js v22.14.0 runtime\n'],
    ['/usr/local/bin/npm', '#!/usr/bin/env node\n// npm v10.9.5 CLI\n'],
    ['/usr/local/bin/npx', '#!/usr/bin/env node\n// npx v10.9.5 CLI\n'],
    ['/usr/local/bin/pnpm', '#!/usr/bin/env node\n// pnpm CLI\n'],
    ['/usr/local/bin/tsc', '#!/usr/bin/env node\n// TypeScript compiler CLI\n'],
    ['/usr/local/bin/tsx', '#!/usr/bin/env node\n// tsx TypeScript runner\n'],
    ['/usr/local/bin/esbuild', '#!/usr/bin/env node\n// esbuild bundler\n'],
    ['/usr/local/bin/vite', '#!/usr/bin/env node\n// Vite bundler & dev server\n'],
    ['/usr/local/bin/vitest', '#!/usr/bin/env node\n// Vitest test runner\n'],
  ])
  private mtimes = new Map<string, Date>()
  private sidecar: SharedSidecar

  /** this fs sits on a protected (agent) Vfs: sidecar writes into
   * protected paths are refused, and protected link names stay hidden */
  private fsProtected: boolean
  /** Traverse-only ancestor directories leading to a capability-scoped root
   * (e.g. /home, /home/user, /home/user/threads): stat() reports mode 0o711
   * directory so `cd` into the scoped workspace works without exposing sibling listings. */
  private traverseAncestors: Set<string> | null

  constructor(private vfs: Vfs, metaVfs?: Vfs) {
    // symlink/mode state is shared by every shell on the same Vfs and
    // persisted to ~/.cell/fs-meta.json (see sidecarFor) — a chmod in
    // the terminal is visible to an agent-panel run, and both survive
    // reload. metaVfs is the raw Vfs for that persistence file (a
    // protected shell's wrapped Vfs cannot write under ~/.cell); when
    // omitted, a wrapped Vfs is detected via its __cellRawVfs marker.
    const markedRaw = (vfs as unknown as { __cellRawVfs?: Vfs }).__cellRawVfs
    this.fsProtected = markedRaw !== undefined
    this.traverseAncestors =
      (vfs as unknown as { __cellScopeAncestors?: Set<string> }).__cellScopeAncestors ??
      (markedRaw as unknown as { __cellScopeAncestors?: Set<string> } | undefined)?.__cellScopeAncestors ??
      null
    this.sidecar = sidecarFor(metaVfs ?? markedRaw ?? vfs)
  }

  private guardSidecarWrite(path: string): void {
    const p = normalize(path)
    if (this.fsProtected && (isProtectedPath(p) || isWriteProtectedPath(p))) {
      throw Object.assign(new Error(`EACCES: protected path ${p}`), { code: 'EACCES' })
    }
  }

  /** Fast-path probes used by shell.ts to check if VFS can be accessed directly. */
  hasSymlinks(): boolean {
    return this.symlinks.size > 0
  }

  isSysZone(normalizedPath: string): boolean {
    return normalizedPath === '/dev/null' || isSysPath(normalizedPath)
  }

  private get symlinks(): Map<string, string> {
    return this.sidecar.symlinks
  }

  private get modes(): Map<string, number> {
    return this.sidecar.modes
  }

  private locate(rawPath: string): Zone {
    const p = normalize(rawPath)
    if (p === '/dev/null') return { zone: 'devnull' }
    if (isSysPath(p)) {
      return { zone: 'sys', spath: p }
    }
    return { zone: 'vfs', vpath: p }
  }

  private followSymlink(p: string, depth = 0): string {
    void depth
    let cur = normalize(p)
    if (this.symlinks.size === 0) return cur
    for (let i = 0; i < 10; i++) {
      const target = this.symlinks.get(cur)
      if (target !== undefined) {
        cur = target.startsWith('/') ? normalize(target) : normalize(`${cur}/../${target}`)
        continue
      }
      // resolve through a parent link: /link/sub/file sees /link -> target
      const slash = cur.lastIndexOf('/')
      if (slash <= 0) return cur
      const parent = cur.slice(0, slash)
      const parentTarget = this.symlinks.get(parent)
      if (parentTarget === undefined) return cur
      const rest = cur.slice(slash)
      cur = parentTarget.startsWith('/')
        ? normalize(parentTarget + rest)
        : normalize(`${parent}/../${parentTarget}${rest}`)
    }
    return cur
  }

  private sysGet(path: string): { type: 'dir' } | { type: 'file'; content: string } | null {
    const p = normalize(path)
    if (this.sysFiles.has(p)) return { type: 'file', content: this.sysFiles.get(p)! }
    if (this.sysDirs.has(p)) return { type: 'dir' }
    return null
  }

  private sysEnsureParents(path: string) {
    const parts = normalize(path).slice(1).split('/').filter(Boolean)
    let cur = ''
    for (const seg of parts.slice(0, -1)) {
      cur += `/${seg}`
      this.sysDirs.add(cur)
    }
  }

  private sysChildren(path: string): Dirent[] {
    const p = normalize(path)
    const prefix = p === '/' ? '/' : `${p}/`
    const names = new Set<string>()
    for (const dir of this.sysDirs) {
      if (dir.startsWith(prefix) && dir !== p) {
        const rest = dir.slice(prefix.length)
        if (!rest.includes('/')) names.add(rest)
      }
    }
    for (const file of this.sysFiles.keys()) {
      if (file.startsWith(prefix)) {
        const rest = file.slice(prefix.length)
        if (!rest.includes('/')) names.add(rest)
      }
    }
    for (const link of this.symlinks.keys()) {
      if (link.startsWith(prefix)) {
        const rest = link.slice(prefix.length)
        if (!rest.includes('/')) names.add(rest)
      }
    }
    return [...names].sort().map((name) => {
      const child = `${prefix}${name}`
      return {
        name,
        isFile: this.sysFiles.has(child) || this.vfsZoneFile(child),
        isDirectory: this.sysDirs.has(child) || this.vfsZoneDir(child),
        isSymbolicLink: this.symlinks.has(child),
      }
    })
  }

  private vfsZoneFile(bashPath: string): boolean {
    const z = this.locate(bashPath)
    return z.zone === 'vfs' && this.vfs.isFile(z.vpath)
  }

  private vfsZoneDir(bashPath: string): boolean {
    const z = this.locate(bashPath)
    return z.zone === 'vfs' && this.vfs.isDir(z.vpath)
  }

  async readFile(path: string, _options?: ReadFileOptions | BufferEncoding): Promise<string> {
    // Ultra-fast zero-object-allocation path: no symlinks + non-sys path -> straight to VFS!
    if (this.symlinks.size === 0 && path.charCodeAt(0) === 47 && !isSysPath(path) && path !== '/dev/null') {
      const text = this.vfs.read(path)
      if (text !== null) return text
      const bytes = this.vfs.readBytes(path)
      if (bytes === null) throw new Error(`ENOENT: no such file '${path}'`)
      return sharedUtf8Decoder.decode(bytes)
    }
    const z = this.locate(this.followSymlink(path))
    if (z.zone === 'devnull') return ''
    if (z.zone === 'vfs') {
      const text = this.vfs.read(z.vpath)
      if (text !== null) return text
      const bytes = this.vfs.readBytes(z.vpath)
      if (bytes === null) throw new Error(`ENOENT: no such file '${path}'`)
      return sharedUtf8Decoder.decode(bytes)
    }
    const entry = this.sysGet(z.spath)
    if (!entry) throw new Error(`ENOENT: no such file '${path}'`)
    if (entry.type === 'dir') throw new Error(`EISDIR: read of directory '${path}'`)
    return entry.content
  }

  async readFileBytes(path: string): Promise<ByteString> {
    return toByteString(sharedLatin1Decoder.decode(await this.readFileBuffer(path))) as unknown as ByteString
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    const z = this.locate(this.followSymlink(path))
    if (z.zone === 'devnull') return new Uint8Array(0)
    if (z.zone === 'vfs') {
      const bytes = this.vfs.readBytes(z.vpath)
      if (bytes === null) throw new Error(`ENOENT: no such file '${path}'`)
      return bytes
    }
    const entry = this.sysGet(z.spath)
    if (!entry) throw new Error(`ENOENT: no such file '${path}'`)
    if (entry.type === 'dir') throw new Error(`EISDIR: read of directory '${path}'`)
    return sharedEncoder.encode(entry.content)
  }

  async writeFile(path: string, content: FileContent, _options?: WriteFileOptions | BufferEncoding): Promise<void> {
    // writes follow links (like real fs): otherwise a write through a link
    // creates a shadowing real file while reads keep hitting the target
    const z = this.locate(this.followSymlink(path))
    if (z.zone === 'devnull') return
    if (z.zone === 'vfs') {
      // bytes go in as bytes — package tarballs must round-trip exactly
      if (typeof content === 'string') this.vfs.write(z.vpath, content)
      else this.vfs.writeBytes(z.vpath, content)
    } else {
      this.sysEnsureParents(z.spath)
      this.sysFiles.set(z.spath, typeof content === 'string' ? content : sharedUtf8Decoder.decode(content))
      this.sysDirs.delete(z.spath)
    }
  }

  async appendFile(path: string, content: FileContent, options?: WriteFileOptions | BufferEncoding): Promise<void> {
    // buffer-level append (P1-4): the old read-as-text + string-concat
    // corrupted binaries through lossy UTF-8. Bytes append to bytes; text
    // appends to text so read() keeps working on text files.
    const z = this.locate(this.followSymlink(path))
    if (z.zone === 'vfs') {
      if (typeof content === 'string') {
        const existingText = this.vfs.read(z.vpath)
        if (existingText !== null) {
          this.vfs.write(z.vpath, existingText + content)
          return
        }
      }
      const existing = this.vfs.readBytes(z.vpath)
      if (existing === null) {
        await this.writeFile(path, content, options)
        return
      }
      const add = typeof content === 'string' ? sharedEncoder.encode(content) : (content as Uint8Array)
      const merged = new Uint8Array(existing.length + add.length)
      merged.set(existing, 0)
      merged.set(add, existing.length)
      await this.writeFile(path, merged, options)
      return
    }
    let prev = ''
    try {
      prev = await this.readFile(path)
    } catch {
      // appending creates the file
    }
    await this.writeFile(path, prev + decode(content), options)
  }

  async exists(path: string): Promise<boolean> {
    const z = this.locate(this.followSymlink(path))
    if (z.zone === 'devnull') return true
    if (z.zone === 'vfs') {
      if (this.traverseAncestors?.has(z.vpath)) return true
      return this.vfs.exists(z.vpath)
    }
    return this.sysGet(z.spath) !== null
  }

  async stat(path: string): Promise<FsStat> {
    if (this.symlinks.size === 0 && path.charCodeAt(0) === 47 && !isSysPath(path) && path !== '/dev/null') {
      const np = isAlreadyNormalized(path) ? path : normalize(path)
      if (this.traverseAncestors?.has(np)) {
        return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o711, size: 0, mtime: new Date(0) }
      }
      const s = this.vfs.stat(path)
      if (!s) throw new Error(`ENOENT: no such file or directory '${path}'`)
      const isFile = s.type === 'file'
      return {
        isFile,
        isDirectory: !isFile,
        isSymbolicLink: false,
        mode: this.modes.size === 0 ? (isFile ? FILE_MODE : DIR_MODE) : (this.modes.get(np) ?? (isFile ? FILE_MODE : DIR_MODE)),
        size: s.size,
        mtime: this.mtimes.size === 0 ? new Date(s.mtime) : (this.mtimes.get(np) ?? new Date(s.mtime)),
      }
    }
    const z = this.locate(this.followSymlink(path))
    if (z.zone === 'devnull') {
      return { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o666, size: 0, mtime: new Date() }
    }
    if (z.zone === 'vfs') {
      if (this.traverseAncestors?.has(z.vpath)) {
        return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o711, size: 0, mtime: new Date(0) }
      }
      const s = this.vfs.stat(z.vpath)
      if (!s) throw new Error(`ENOENT: no such file or directory '${path}'`)
      const np = this.modes.size > 0 || this.mtimes.size > 0 ? normalize(path) : ''
      return {
        isFile: s.type === 'file',
        isDirectory: s.type === 'dir',
        isSymbolicLink: false,
        mode: this.modes.size === 0 ? (s.type === 'file' ? FILE_MODE : DIR_MODE) : (this.modes.get(np) ?? (s.type === 'file' ? FILE_MODE : DIR_MODE)),
        size: s.size,
        mtime: this.mtimes.size === 0 ? new Date(s.mtime) : (this.mtimes.get(np) ?? new Date(s.mtime)),
      }
    }
    const entry = this.sysGet(z.spath)
    if (!entry) throw new Error(`ENOENT: no such file or directory '${path}'`)
    return {
      isFile: entry.type === 'file',
      isDirectory: entry.type === 'dir',
      isSymbolicLink: false,
      mode: this.modes.size === 0 ? (entry.type === 'file' ? FILE_MODE : DIR_MODE) : (this.modes.get(z.spath) ?? (entry.type === 'file' ? FILE_MODE : DIR_MODE)),
      size: entry.type === 'file' ? entry.content.length : 0,
      mtime: this.mtimes.size === 0 ? new Date() : (this.mtimes.get(z.spath) ?? new Date()),
    }
  }

  async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    const z = this.locate(this.followSymlink(path))
    if (z.zone === 'vfs') {
      if (!options?.recursive && !this.vfs.isDir(this.parentOf(z.vpath))) {
        throw new Error(`ENOENT: no such directory '${path}'`)
      }
      this.vfs.mkdir(z.vpath)
      return
    }
    if (z.zone === 'devnull') throw new Error(`EEXIST: '${path}'`)
    const parent = this.parentOf(z.spath)
    if (!options?.recursive && !this.sysDirs.has(parent)) {
      throw new Error(`ENOENT: no such directory '${path}'`)
    }
    this.sysEnsureParents(z.spath)
    this.sysDirs.add(z.spath)
  }

  private parentOf(path: string): string {
    const p = normalize(path)
    const i = p.lastIndexOf('/')
    return i <= 0 ? '/' : p.slice(0, i)
  }

  async createExclusive(path: string, options: CreateExclusiveOptions): Promise<void> {
    this.guardSidecarWrite(path)
    if (await this.exists(path)) throw new Error(`EEXIST: '${path}' already exists`)
    if (options.directory) {
      await this.mkdir(path, { recursive: true })
    } else {
      await this.writeFile(path, '')
    }
    this.modes.set(normalize(path), options.mode)
    this.sidecar.save()
  }

  async readdir(path: string): Promise<string[]> {
    return (await this.readdirWithFileTypes(path)).map((d) => d.name)
  }

  async readdirWithFileTypes(path: string): Promise<Dirent[]> {
    const z = this.locate(this.followSymlink(path))
    if (z.zone === 'vfs') {
      if (!this.vfs.isDir(z.vpath)) throw new Error(`ENOTDIR: not a directory '${path}'`)
      const names = this.vfs.readDir(z.vpath)
      const base = z.vpath === '/' ? '' : z.vpath
      const hasLinks = this.symlinks.size > 0
      const entries: Dirent[] = new Array(names.length)
      for (let i = 0; i < names.length; i++) {
        const name = names[i]
        const child = `${base}/${name}`
        const st = this.vfs.stat(child)
        entries[i] = {
          name,
          isFile: st?.type === 'file',
          isDirectory: st?.type === 'dir',
          isSymbolicLink: hasLinks && this.symlinks.has(child),
        }
      }
      // the root lists BOTH zones: the workspace and the system dirs
      if (z.vpath === '/') {
        const seen = new Set(entries.map((entry) => entry.name))
        for (const dir of this.sysDirs) {
          if (dir !== '/' && !dir.slice(1).includes('/') && !seen.has(dir.slice(1))) {
            entries.push({ name: dir.slice(1), isFile: false, isDirectory: true, isSymbolicLink: false })
            seen.add(dir.slice(1))
          }
        }
        for (const file of this.sysFiles.keys()) {
          const top = file.slice(1, file.indexOf('/', 1) === -1 ? undefined : file.indexOf('/', 1))
          if (top !== '' && !top.includes('/') && !seen.has(top)) {
            entries.push({ name: top, isFile: true, isDirectory: false, isSymbolicLink: false })
            seen.add(top)
          }
        }
        entries.sort((a, b) => a.name.localeCompare(b.name))
      }
      return entries
    }
    if (z.zone === 'devnull') throw new Error(`ENOTDIR: not a directory '${path}'`)
    if (!this.sysDirs.has(z.spath)) throw new Error(`ENOTDIR: not a directory '${path}'`)
    return this.sysChildren(z.spath)
  }

  async rm(path: string, options?: RmOptions): Promise<void> {
    const z = this.locate(path)
    if (z.zone === 'devnull') return
    // literal-path protection first: a symlink SITTING at ~/.bashrc or
    // inside ~/.cell must not be deleted by a protected shell, while
    // removing an unprotected link pointing at a protected target is fine
    this.guardSidecarWrite(path)
    // a symlink itself is removed even when its target is gone or
    // protected (exists() follows the link and would lie)
    if (this.symlinks.has(normalize(path))) {
      this.symlinks.delete(normalize(path))
      this.sidecar.save()
      return
    }
    if (!(await this.exists(path))) {
      if (options?.force) return
      throw new Error(`ENOENT: no such file or directory '${path}'`)
    }
    if (z.zone === 'vfs') {
      const stat = this.vfs.stat(z.vpath)
      if (stat?.type === 'dir' && this.vfs.readDir(z.vpath).length > 0 && !options?.recursive) {
        throw new Error(`ENOTEMPTY: directory not empty '${path}'`)
      }
      this.vfs.delete(z.vpath)
      // sidecar entries at/under the deleted path die with it (leak fix)
      this.sidecar.prune(normalize(z.vpath))
      return
    }
    const p = normalize(z.spath)
    this.sysFiles.delete(p)
    this.sysDirs.delete(p)
    if (options?.recursive) {
      const prefix = p === '/' ? '/' : `${p}/`
      for (const path2 of [...this.sysDirs]) if (path2.startsWith(prefix)) this.sysDirs.delete(path2)
      for (const path2 of [...this.sysFiles.keys()]) if (path2.startsWith(prefix)) this.sysFiles.delete(path2)
      for (const path2 of [...this.symlinks.keys()]) if (path2.startsWith(prefix)) this.symlinks.delete(path2)
      this.sidecar.save()
    }
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    const srcStat = await this.stat(src)
    if (srcStat.isFile) {
      await this.writeFile(dest, await this.readFileBuffer(src))
      return
    }
    if (!options?.recursive) throw new Error(`EISDIR: cannot copy directory '${src}' without -r`)
    await this.mkdir(dest, { recursive: true })
    for (const entry of await this.readdirWithFileTypes(src)) {
      await this.cp(`${src}/${entry.name}`, `${dest}/${entry.name}`, { recursive: true })
    }
  }

  async mv(src: string, dest: string): Promise<void> {
    this.guardSidecarWrite(src)
    this.guardSidecarWrite(dest)
    if (!(await this.exists(src))) throw new Error(`ENOENT: no such file or directory '${src}'`)
    if (await this.exists(dest)) await this.rm(dest, { recursive: true })
    const zSrc = this.locate(src)
    const zDest = this.locate(dest)
    if (zSrc.zone === 'vfs' && zDest.zone === 'vfs') {
      // a symlink has no VFS file to rename — move its sidecar entry
      if (this.symlinks.has(normalize(src))) {
        this.sidecar.remap(normalize(zSrc.vpath), normalize(zDest.vpath))
        return
      }
      this.vfs.rename(zSrc.vpath, zDest.vpath)
      this.sidecar.remap(normalize(zSrc.vpath), normalize(zDest.vpath))
      return
    }
    // cross-zone: a symlink moves as a symlink (key remap), and a
    // file keeps its mode — cp+rm alone duplicates links and drops modes
    this.guardSidecarWrite(dest)
    const linkTarget = this.symlinks.get(normalize(src))
    if (linkTarget !== undefined) {
      this.symlinks.set(normalize(dest), linkTarget)
      this.sidecar.save()
      await this.rm(src, { recursive: true })
      return
    }
    const srcMode = this.modes.get(normalize(src))
    await this.cp(src, dest, { recursive: true })
    if (srcMode !== undefined) {
      this.modes.set(normalize(dest), srcMode)
      this.sidecar.save()
    }
    await this.rm(src, { recursive: true })
  }

  resolvePath(base: string, path: string): string {
    if (path.startsWith('/')) return normalize(path)
    if (path.startsWith('~')) return normalize(path.slice(1))
    return normalize(`${base}/${path}`)
  }

  getAllPaths(): string[] {
    const paths = this.vfs.listAllFiles()
    paths.push(...this.sysFiles.keys())
    paths.push(...[...this.symlinks.keys()].filter((key) => !(this.fsProtected && isProtectedPath(key))))
    return paths
  }

  async chmod(path: string, mode: number): Promise<void> {
    this.guardSidecarWrite(path)
    if (!(await this.exists(path))) throw new Error(`ENOENT: no such file or directory '${path}'`)
    this.modes.set(normalize(path), mode)
    this.sidecar.save()
  }

  async symlink(target: string, linkPath: string): Promise<void> {
    if (await this.exists(linkPath)) throw new Error(`EEXIST: '${linkPath}' already exists`)
    this.guardSidecarWrite(linkPath)
    this.sysEnsureParents(linkPath)
    this.symlinks.set(normalize(linkPath), target)
    this.sidecar.save()
  }

  async link(existingPath: string, newPath: string): Promise<void> {
    this.guardSidecarWrite(newPath)
    if (!(await this.exists(existingPath))) throw new Error(`ENOENT: no such file '${existingPath}'`)
    if (await this.exists(newPath)) throw new Error(`EEXIST: '${newPath}' already exists`)
    // On a text VFS a hard link is a copy; content stays identical on write
    // through the copy-on-write semantics of the shell's own conventions.
    await this.writeFile(newPath, await this.readFileBuffer(existingPath))
  }

  async readlink(path: string): Promise<string> {
    if (this.fsProtected && isProtectedPath(normalize(path))) {
      throw new Error(`EINVAL: not a symlink '${path}'`)
    }
    const target = this.symlinks.get(normalize(path))
    if (target === undefined) throw new Error(`EINVAL: not a symlink '${path}'`)
    return target
  }

  async lstat(path: string): Promise<FsStat> {
    const p = normalize(path)
    const target = this.fsProtected && isProtectedPath(p) ? undefined : this.symlinks.get(p)
    if (target !== undefined) {
      return {
        isFile: false,
        isDirectory: false,
        isSymbolicLink: true,
        mode: 0o777,
        size: target.length,
        mtime: this.mtimes.get(p) ?? new Date(),
      }
    }
    return this.stat(path)
  }

  async realpath(path: string): Promise<string> {
    const resolved = this.followSymlink(path)
    if (!(await this.exists(resolved))) throw new Error(`ENOENT: broken symlink in '${path}'`)
    return resolved
  }

  async utimes(path: string, _atime: Date, mtime: Date): Promise<void> {
    if (!(await this.exists(path))) throw new Error(`ENOENT: no such file or directory '${path}'`)
    this.mtimes.set(normalize(path), mtime)
  }
}
