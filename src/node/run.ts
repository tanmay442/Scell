import type { Vfs } from '../vfs/types'

export interface NodeRunOptions {
  entry: string
  argv?: string[]
  cwd?: string
  /** the calling shell session's environment (exports included) */
  env?: Record<string, string>
  /** extra/overridden files (e.g. TS→JS emit output), VFS paths */
  filesOverride?: Record<string, string>
  /** files to hide from the sandbox (e.g. original .ts sources after emit) */
  hidePaths?: string[]
  timeoutMs?: number
}

export interface NodeRunResult {
  stdout: string
  stderr: string
  exitCode: number
  timedOut: boolean
  /** worker died under memory pressure, or the crash text says so — the
   *  exit code alone (usually 1) cannot tell OOM from a test failure */
  oomSuspected?: boolean
}

/**
 * The workspace snapshot for a node run: one buffer holding every file's
 * bytes plus an offset index. The buffer TRANSFERS to the worker (zero-copy)
 * — structured-cloning a giant string map froze the tab whenever a real CLI
 * (13MB+ of JavaScript) was installed.
 */
/** index entry: files carry their byte span; dirs (empty dirs invisible to
 * listAllFiles) carry kind 'dir' with a dummy span so runtimes materialize
 * them. Readers that ignore the 4th element keep working unchanged. */
export type RunPayloadEntry = [path: string, offset: number, length: number, kind?: 'file' | 'dir']

export interface RunPayload {
  buffer: Uint8Array
  index: RunPayloadEntry[]
}

const sharedEncoder = new TextEncoder()

/** Revision-keyed base payload cache: when the VFS has not mutated since the
 * last buildRunPayload(), return a single C++ memcpy slice of the packed slab
 * instead of re-traversing 5,000+ files and re-packing them individually. */
const payloadCache = new WeakMap<Vfs, { rev: number; buffer: Uint8Array; index: RunPayloadEntry[] }>()

export function buildRunPayload(
  vfs: Vfs,
  hidePaths: string[] = [],
  filesOverride: Record<string, string> = {},
  skipDir?: (dirPath: string) => boolean,
): RunPayload {
  const hasHide = hidePaths.length > 0
  const overrideKeys = Object.keys(filesOverride)
  const canUseBaseCache = !hasHide && overrideKeys.length === 0 && skipDir === undefined && vfs.revision !== undefined

  if (canUseBaseCache) {
    const rev = vfs.revision!()
    const cached = payloadCache.get(vfs)
    if (cached !== undefined && cached.rev === rev) {
      // Slice gives caller a fresh transferable ArrayBuffer via one native memcpy
      return { buffer: cached.buffer.slice(), index: cached.index.slice() }
    }
  }

  const parts: Uint8Array[] = []
  const index: RunPayload['index'] = []
  let offset = 0
  const add = (path: string, bytes: Uint8Array) => {
    parts.push(bytes)
    index.push([path, offset, bytes.byteLength])
    offset += bytes.byteLength
  }
  const hidden = hasHide ? new Set(hidePaths) : null
  const overrideSet = overrideKeys.length > 0 ? new Set(overrideKeys) : null

  // Precompute ancestors of hidden paths so hiddenDir() is O(1) instead of O(|hidePaths|).
  let hiddenAncestors: Set<string> | null = null
  if (hasHide) {
    hiddenAncestors = new Set<string>()
    for (let i = 0; i < hidePaths.length; i++) {
      let cur = hidePaths[i]
      for (;;) {
        const slash = cur.lastIndexOf('/')
        if (slash <= 0) break
        cur = cur.slice(0, slash)
        if (hiddenAncestors.has(cur)) break
        hiddenAncestors.add(cur)
      }
    }
  }

  const isDirExcluded = (dir: string): boolean => {
    if (skipDir !== undefined && skipDir(dir)) return true
    if (hidden !== null && hidden.has(dir)) return true
    if (hiddenAncestors !== null && hiddenAncestors.has(dir)) return true
    return false
  }

  if (vfs.forEachFile !== undefined && vfs.listEmptyDirs !== undefined) {
    vfs.forEachFile((path, content, cachedBytes) => {
      if (hidden !== null && hidden.has(path)) return
      if (overrideSet !== null && overrideSet.has(path)) return
      if (typeof content === 'string') {
        const bytes = cachedBytes ?? vfs.readBytes(path) ?? sharedEncoder.encode(content)
        add(path, bytes)
      } else {
        add(path, content)
      }
    }, skipDir)
    const emptyDirs = vfs.listEmptyDirs(isDirExcluded)
    for (let i = 0; i < emptyDirs.length; i++) {
      index.push([emptyDirs[i], 0, 0, 'dir'])
    }
  } else {
    for (const path of vfs.listAllFiles()) {
      if (hidden !== null && hidden.has(path)) continue
      if (overrideSet !== null && overrideSet.has(path)) continue
      if (skipDir !== undefined) {
        const dir = path.slice(0, path.lastIndexOf('/')) || '/'
        if (skipDir(dir)) continue
      }
      const bytes = vfs.readBytes(path)
      if (bytes !== null) add(path, bytes)
    }
    const ancestorWithFile = new Set<string>()
    for (let i = 0; i < index.length; i++) {
      let dir = index[i][0].slice(0, index[i][0].lastIndexOf('/')) || '/'
      while (!ancestorWithFile.has(dir)) {
        ancestorWithFile.add(dir)
        if (dir === '/') break
        dir = dir.slice(0, dir.lastIndexOf('/')) || '/'
      }
    }
    const walkDirs = (dir: string): void => {
      let names: string[]
      try {
        names = vfs.readDir(dir)
      } catch {
        return
      }
      const base = dir === '/' ? '' : dir
      for (let i = 0; i < names.length; i++) {
        const child = `${base}/${names[i]}`
        let isDir = false
        try {
          isDir = vfs.isDir(child)
        } catch {
          continue
        }
        if (isDir && !isDirExcluded(child)) {
          if (!ancestorWithFile.has(child)) index.push([child, 0, 0, 'dir'])
          walkDirs(child)
        }
      }
    }
    walkDirs('/')
  }

  for (let i = 0; i < overrideKeys.length; i++) {
    const path = overrideKeys[i]
    add(path, sharedEncoder.encode(filesOverride[path]))
  }
  const buffer = new Uint8Array(offset)
  let position = 0
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    buffer.set(part, position)
    position += part.byteLength
  }
  if (canUseBaseCache) {
    payloadCache.set(vfs, { rev: vfs.revision!(), buffer: buffer.slice(), index: index.slice() })
  }
  return { buffer, index }
}

/**
 * Warm reusable Node worker slot with incremental VFS delta tracking:
 * - First run seeds the worker with a full zero-copy payload slab
 * - Subsequent runs against the same VFS send ONLY dirty upserts/deletes
 *   (typically 0-3 files instead of 5,000+ files / 15MB) and reuse the
 *   already-JIT-warmed V8 isolate (~75-150x lower latency!)
 * - Timeouts, crashes, or OOM immediately terminate & evict the worker
 */
interface WarmNodeSlot {
  worker: Worker
  vfs: Vfs
  unwatch: () => void
  busy: boolean
  fullResync: boolean
  dirtyWrites: Set<string>
  dirtyDeletes: Set<string>
  dirtyDirs: Set<string>
  selfApplying: boolean
}

let warmNodeSlot: WarmNodeSlot | null = null
let nextNodeRunId = 1

function destroyWarmSlot(): void {
  if (warmNodeSlot !== null) {
    warmNodeSlot.unwatch()
    warmNodeSlot.worker.terminate()
    warmNodeSlot = null
  }
}

function attachWarmWatch(slot: WarmNodeSlot, vfs: Vfs): void {
  slot.unwatch()
  slot.vfs = vfs
  slot.fullResync = true
  slot.dirtyWrites.clear()
  slot.dirtyDeletes.clear()
  slot.dirtyDirs.clear()
  if (vfs.revision !== undefined) {
    slot.unwatch = vfs.watch((event) => {
      if (slot.selfApplying || slot.fullResync) return
      if (event.kind === 'write' && event.path === '/') {
        slot.fullResync = true
        slot.dirtyWrites.clear()
        slot.dirtyDeletes.clear()
        slot.dirtyDirs.clear()
        return
      }
      if (event.kind === 'rename') {
        slot.fullResync = true
        slot.dirtyWrites.clear()
        slot.dirtyDeletes.clear()
        slot.dirtyDirs.clear()
        return
      }
      if (event.kind === 'write') {
        slot.dirtyWrites.add(event.path)
        slot.dirtyDeletes.delete(event.path)
      } else if (event.kind === 'mkdir') {
        slot.dirtyDirs.add(event.path)
      } else if (event.kind === 'delete') {
        slot.dirtyDeletes.add(event.path)
        slot.dirtyWrites.delete(event.path)
        slot.dirtyDirs.delete(event.path)
      }
    })
  } else {
    slot.unwatch = () => {}
  }
}

/**
 * Pure-V8 in-isolate fallback adapter for environments without nested Web Workers
 * (Cloudflare Workers / workerd, headless single-isolate V8 runtimes, unit tests).
 * Loads `./runtime-worker` once in-process and routes `postMessage` / `onmessage`
 * through a serialized queue with full VFS diff write-back parity.
 */
interface InIsolateWorkerLike {
  onmessage: ((event: MessageEvent) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
  terminate(): void
}

let inIsolateQueue: Promise<void> = Promise.resolve()
let inIsolateSink: ((data: unknown) => void) | null = null
let inIsolateReady: Promise<(ev: { data: unknown }) => Promise<void>> | null = null

function loadInIsolateHandler(): Promise<(ev: { data: unknown }) => Promise<void>> {
  inIsolateReady ??= (async () => {
    const g = globalThis as unknown as {
      self?: { postMessage?: (msg: unknown) => void; onmessage?: ((ev: { data: unknown }) => Promise<void>) | null }
    }
    const bridge = {
      postMessage: (msg: unknown) => {
        inIsolateSink?.(msg)
      },
      onmessage: null as ((ev: { data: unknown }) => Promise<void>) | null,
    }
    if (g.self === undefined || typeof g.self.postMessage !== 'function') {
      g.self = bridge
    } else {
      const prevPost = g.self.postMessage.bind(g.self)
      g.self.postMessage = (msg: unknown) => {
        if (inIsolateSink) inIsolateSink(msg)
        else prevPost(msg)
      }
    }
    await import('./runtime-worker')
    const handler = g.self.onmessage
    if (typeof handler !== 'function') throw new Error('in-isolate runtime handler failed to attach')
    return handler
  })().catch((err: unknown) => {
    inIsolateReady = null
    throw err
  })
  return inIsolateReady
}

function createInIsolateWorker(): Worker {
  const adapter: InIsolateWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(message: unknown) {
      const run = inIsolateQueue.then(async () => {
        const handler = await loadInIsolateHandler()
        const prevSink = inIsolateSink
        inIsolateSink = (data: unknown) => {
          adapter.onmessage?.({ data } as MessageEvent)
        }
        try {
          await handler({ data: message })
        } catch (err) {
          adapter.onerror?.({ message: err instanceof Error ? err.message : String(err) } as ErrorEvent)
        } finally {
          inIsolateSink = prevSink
        }
      })
      inIsolateQueue = run.catch(() => {})
    },
    terminate() {
      adapter.onmessage = null
      adapter.onerror = null
    },
  }
  return adapter as unknown as Worker
}

/**
 * Run one "node process": reuses a warm delta-synced V8 worker when idle
 * (falling back to a fresh worker on concurrent runs, timeouts, or errors;
 * and seamlessly falling back to the single-isolate in-process runtime when
 * nested `Worker` is unavailable, such as Cloudflare Workers / headless V8).
 * Worker writes are applied back to the VFS when the process exits.
 */
export function runNodeProcess(vfs: Vfs, options: NodeRunOptions): Promise<NodeRunResult> {
  const { entry, argv = [], cwd = '/', timeoutMs = 300_000 } = options

  return new Promise<NodeRunResult>((resolve) => {
    const canPool = vfs.revision !== undefined
    let slot: WarmNodeSlot | null = null
    let worker: Worker
    let useDelta = false

    if (canPool && warmNodeSlot !== null && !warmNodeSlot.busy) {
      slot = warmNodeSlot
      slot.busy = true
      worker = slot.worker
      if (slot.vfs !== vfs) {
        attachWarmWatch(slot, vfs)
      } else if (!slot.fullResync) {
        useDelta = true
      }
    } else {
      // ISOLATE-GATE: worker-loader — uses a nested Web Worker in browsers
      // (non-blocking UI + terminate kill-switch), and falls back to the pure
      // single-isolate in-process runtime when `Worker` is unavailable.
      if (typeof Worker === 'undefined') {
        worker = createInIsolateWorker()
      } else {
        try {
          worker = new Worker(new URL('./runtime-worker.ts', import.meta.url), { type: 'module' })
        } catch (err) {
          resolve({
            stdout: '',
            stderr: `node: cannot start the runtime isolate: ${err instanceof Error ? err.message : String(err)}\n`,
            exitCode: 1,
            timedOut: false,
          })
          return
        }
      }
      if (canPool && warmNodeSlot === null) {
        slot = {
          worker,
          vfs,
          unwatch: () => {},
          busy: true,
          fullResync: true,
          dirtyWrites: new Set(),
          dirtyDeletes: new Set(),
          dirtyDirs: new Set(),
          selfApplying: false,
        }
        attachWarmWatch(slot, vfs)
        warmNodeSlot = slot
      }
    }

    const runId = nextNodeRunId++
    let settled = false
    const pendingOut: (boolean | string)[] = []
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    // 4MB cap per stream, head+tail with an explicit receipt (P0-6): the
    // first 3MB (the failure context that matters) plus the last 1MB
    // (the crash line), never silent middle-dropping.
    const HEAD = 3 * 1024 * 1024
    const TAIL = 1 * 1024 * 1024
    const cappedStdout = { head: '', tail: '', total: 0 }
    const cappedStderr = { head: '', tail: '', total: 0 }
    const appendCapped = (box: { head: string; tail: string; total: number }, text: string) => {
      box.total += text.length
      if (box.head.length < HEAD) {
        const space = HEAD - box.head.length
        box.head += text.slice(0, space)
        text = text.slice(space)
        if (text === '') return
      }
      box.tail += text
      if (box.tail.length > TAIL) box.tail = box.tail.slice(-TAIL)
    }
    const assembled = (box: { head: string; tail: string; total: number }): string => {
      const kept = box.head + box.tail
      const dropped = box.total - kept.length
      if (dropped <= 0) return kept
      return `${box.head}\n… [truncated ${dropped} chars]\n${box.tail}`
    }
    /** OOM looks like exit 1 from the outside — flag the suspicion (P0-5). */
    let oomSuspected = false
    const OOM_RE = /out of memory|allocation failed|heap out of memory|\bOOM\b|memory limit/i
    const scheduleFlush = () => {
      if (flushTimer !== null || settled) return
      flushTimer = setTimeout(() => {
        flushTimer = null
        for (let i = 0; i + 1 < pendingOut.length; i += 2) {
          const text = pendingOut[i + 1] ?? ''
          if (OOM_RE.test(String(text))) oomSuspected = true
          appendCapped(pendingOut[i] === true ? cappedStderr : cappedStdout, String(text))
        }
        pendingOut.length = 0
      }, 40)
    }

    const releaseWorker = (healthy: boolean) => {
      if (slot !== null) {
        if (!healthy) {
          destroyWarmSlot()
        } else {
          worker.onmessage = null
          worker.onerror = null
          slot.busy = false
        }
      } else {
        worker.terminate()
      }
    }

    const finish = (result: Omit<NodeRunResult, 'stdout' | 'stderr'>, healthy: boolean, trailer?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (flushTimer !== null) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      for (let i = 0; i + 1 < pendingOut.length; i += 2) {
        const text = pendingOut[i + 1] ?? ''
        if (OOM_RE.test(String(text))) oomSuspected = true
        appendCapped(pendingOut[i] === true ? cappedStderr : cappedStdout, String(text))
      }
      pendingOut.length = 0
      let stdout = assembled(cappedStdout)
      let stderr = assembled(cappedStderr)
      if (trailer !== undefined) stderr += trailer
      releaseWorker(healthy && !oomSuspected)
      resolve({ stdout, stderr, oomSuspected: oomSuspected || undefined, ...result })
    }

    const timer = setTimeout(() => {
      finish(
        { exitCode: 124, timedOut: true },
        false,
        `node: run exceeded ${Math.round(timeoutMs / 1000)}s — terminated (exit 124)\n`,
      )
    }, timeoutMs)

    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as
        | { type: 'out'; id: number; stream: 'stdout' | 'stderr'; text: string }
        | { type: 'vfs-write'; id: number; path: string; content: string }
        | { type: 'vfs-delete'; id: number; path: string }
        | { type: 'exit'; id: number; code: number }
      if (msg.id !== runId) return
      switch (msg.type) {
        case 'out':
          pendingOut.push(msg.stream === 'stderr', msg.text)
          scheduleFlush()
          break
        case 'vfs-write':
          if (msg.path.startsWith('/')) {
            if (slot !== null) slot.selfApplying = true
            try {
              vfs.write(msg.path, msg.content)
            } finally {
              if (slot !== null) slot.selfApplying = false
            }
          }
          break
        case 'vfs-delete':
          if (msg.path.startsWith('/')) {
            if (slot !== null) slot.selfApplying = true
            try {
              vfs.delete(msg.path)
            } finally {
              if (slot !== null) slot.selfApplying = false
            }
          }
          break
        case 'exit':
          finish({ exitCode: msg.code, timedOut: false }, true)
          break
      }
    }

    worker.onerror = (event) => {
      const text = `${(event as ErrorEvent).message}\n`
      if (OOM_RE.test(text)) oomSuspected = true
      appendCapped(cappedStderr, text)
      for (let i = 0; i + 1 < pendingOut.length; i += 2) {
        appendCapped(pendingOut[i] === true ? cappedStderr : cappedStdout, String(pendingOut[i + 1] ?? ''))
      }
      pendingOut.length = 0
      if (flushTimer !== null) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      if (settled) return
      settled = true
      clearTimeout(timer)
      releaseWorker(false)
      resolve({
        stdout: assembled(cappedStdout),
        stderr: assembled(cappedStderr),
        exitCode: 1,
        timedOut: false,
        oomSuspected: oomSuspected || undefined,
      })
    }

    // process.env, most-specific last: defaults in the worker < ~/.cell/env.json
    // (API keys and friends) < the shell session's exports
    let env: Record<string, string> | undefined
    const envRaw = vfs.read('/home/user/.cell/env.json')
    if (envRaw !== null) {
      try {
        const parsed = JSON.parse(envRaw) as Record<string, unknown>
        env = {}
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === 'string') env[key] = value
        }
      } catch {
        // malformed env file — run with defaults
      }
    }
    if (options.env !== undefined) {
      env = { ...(env ?? {}), ...options.env }
    }

    const hasPerRunOverlay =
      (options.hidePaths !== undefined && options.hidePaths.length > 0) ||
      (options.filesOverride !== undefined && Object.keys(options.filesOverride).length > 0)

    if (useDelta && slot !== null) {
      const upserts: [string, Uint8Array][] = []
      const transfers: ArrayBuffer[] = []
      for (const path of slot.dirtyWrites) {
        const bytes = vfs.readBytes(path)
        if (bytes !== null) {
          const copy = bytes.slice()
          upserts.push([path, copy])
          transfers.push(copy.buffer as ArrayBuffer)
        } else {
          slot.dirtyDeletes.add(path)
        }
      }
      const deletes = [...slot.dirtyDeletes]
      const dirs = [...slot.dirtyDirs]
      slot.dirtyWrites.clear()
      slot.dirtyDeletes.clear()
      slot.dirtyDirs.clear()
      worker.postMessage(
        {
          type: 'exec-delta',
          id: runId,
          upserts,
          deletes,
          dirs,
          filesOverride: options.filesOverride,
          hidePaths: options.hidePaths,
          entry,
          argv,
          cwd,
          env,
        },
        transfers,
      )
    } else {
      // Initial seed for a pooled worker always sends the clean base VFS (no
      // per-run overrides/hides baked into the base), then if overrides/hides
      // exist we either send them as delta or mark fullResync on next run.
      const payload = buildRunPayload(vfs, options.hidePaths ?? [], options.filesOverride ?? {})
      if (slot !== null) {
        slot.dirtyWrites.clear()
        slot.dirtyDeletes.clear()
        slot.dirtyDirs.clear()
        slot.fullResync = hasPerRunOverlay
      }
      worker.postMessage(
        { type: 'exec', id: runId, payload, entry, argv, cwd, env },
        [payload.buffer.buffer as ArrayBuffer],
      )
    }
  })
}

export function nodeBinaryReport(): string {
  return 'v22.14.0'
}
