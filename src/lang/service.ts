import { platform } from '../platform'
import { isProtectedPath } from '../vfs/protected-paths'
import { diagnosticsStore } from '../diagnostics-store'
import { mapDiagnostics } from './map'
import type { TsRustDiagnostic } from './types'

const DEBOUNCE_MS = 350
const TYPECHECK_EXTS = /\.(?:[cm]?[tj]sx?|json)$/i

function isTypecheckRelevant(path: string): boolean {
  if (path === '/') return true
  if (isProtectedPath(path)) return false
  if (path.includes('/node_modules/') || path.endsWith('/node_modules') || path.includes('/.git/') || path.endsWith('/.git')) {
    return false
  }
  return TYPECHECK_EXTS.test(path)
}

function skipLangDir(dir: string): boolean {
  return (
    isProtectedPath(dir) ||
    dir.endsWith('/node_modules') ||
    dir.endsWith('/.git') ||
    dir.includes('/node_modules/') ||
    dir.includes('/.git/')
  )
}

export interface TscRunResult {
  exitCode: number
  diagnostics: TsRustDiagnostic[]
  /** every file after the run, emitted ones included */
  files: Map<string, string>
}

/**
 * The language service: one module worker running ts-rust (TypeScript 7 in
 * WASM). Uses an incremental delta wire protocol (`sync-delta`) so edits ship
 * ONLY the changed/deleted files to the worker instead of structured-cloning
 * the entire project on every keystroke.
 */
class LanguageService {
  private worker: Worker
  private requestId = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private pendingTsc = new Map<number, { resolve: (r: TscRunResult) => void; reject: (e: Error) => void }>()
  private workerSynced = false
  private fullResyncNeeded = true
  private dirtyUpserts = new Set<string>()
  private dirtyDeletes = new Set<string>()

  constructor(private vfs = platform().vfs) {
    // ISOLATE-GATE: worker-loader — ts-rust WASM runs in a dedicated V8 Web Worker
    // so typechecking never blocks the UI thread; zero host/OS access.
    this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    this.worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as
        | { type: 'diagnostics'; id: number; diagnostics: TsRustDiagnostic[] }
        | { type: 'error'; id: number; message: string }
        | { type: 'tsc-result'; id: number; exitCode: number; diagnostics: TsRustDiagnostic[]; files: [string, string][] }
        | { type: 'tsc-error'; id: number; message: string }
      if (msg.id !== this.requestId && msg.type !== 'tsc-result' && msg.type !== 'tsc-error') {
        if (msg.type === 'diagnostics' && msg.id < this.requestId) return
      }
      if (msg.type === 'diagnostics') {
        const items = mapDiagnostics(msg.diagnostics)
        diagnosticsStore.set(items)
        platform().bus.emit('diagnostics:updated', { diagnostics: items, version: diagnosticsStore.get().version })
      } else if (msg.type === 'error') {
        platform().bus.emit('app:status', { message: `typechecker: ${msg.message}`.slice(0, 140), tone: 'error' })
      } else if (msg.type === 'tsc-result') {
        this.pendingTsc.get(msg.id)?.resolve({ exitCode: msg.exitCode, diagnostics: msg.diagnostics, files: new Map(msg.files) })
        this.pendingTsc.delete(msg.id)
      } else if (msg.type === 'tsc-error') {
        this.pendingTsc.get(msg.id)?.reject(new Error(msg.message))
        this.pendingTsc.delete(msg.id)
      }
    }

    this.vfs.watch((event) => {
      if (event.path.includes('/node_modules/') || event.path.includes('/.git/') || isProtectedPath(event.path)) return
      if (event.kind === 'write' && event.path === '/') {
        this.fullResyncNeeded = true
        this.dirtyUpserts.clear()
        this.dirtyDeletes.clear()
      } else if (event.kind === 'rename') {
        this.fullResyncNeeded = true
        this.dirtyUpserts.clear()
        this.dirtyDeletes.clear()
      } else if (event.kind === 'delete') {
        this.dirtyDeletes.add(event.path)
        this.dirtyUpserts.delete(event.path)
      } else if (event.kind === 'write') {
        if (!isTypecheckRelevant(event.path)) return
        this.dirtyUpserts.add(event.path)
        this.dirtyDeletes.delete(event.path)
      } else {
        return
      }
      if (this.timer) clearTimeout(this.timer)
      this.timer = setTimeout(() => this.check(), DEBOUNCE_MS)
    })
    this.check()
  }

  private textFiles(): Record<string, string> {
    const files: Record<string, string> = {}
    if (this.vfs.forEachFile !== undefined) {
      this.vfs.forEachFile((path, content) => {
        if (typeof content === 'string' && !isProtectedPath(path)) {
          files[`/project${path}`] = content
        }
      }, skipLangDir)
      return files
    }
    for (const path of this.vfs.listAllFiles()) {
      if (isProtectedPath(path)) continue
      if (path.includes('/node_modules/') || path.includes('/.git/')) continue
      const text = this.vfs.read(path)
      if (text !== null) files[`/project${path}`] = text
    }
    return files
  }

  /** Flush pending VFS changes to the worker using full snapshot once, then deltas only. */
  private flushWorkerSync(): void {
    if (!this.workerSynced || this.fullResyncNeeded) {
      this.worker.postMessage({ type: 'sync-full', files: this.textFiles() })
      this.workerSynced = true
      this.fullResyncNeeded = false
      this.dirtyUpserts.clear()
      this.dirtyDeletes.clear()
      return
    }
    if (this.dirtyUpserts.size === 0 && this.dirtyDeletes.size === 0) return
    const upserts: [string, string][] = []
    for (const path of this.dirtyUpserts) {
      const text = this.vfs.read(path)
      if (text !== null) upserts.push([`/project${path}`, text])
      else this.dirtyDeletes.add(path)
    }
    const deletes: string[] = []
    for (const path of this.dirtyDeletes) deletes.push(`/project${path}`)
    this.dirtyUpserts.clear()
    this.dirtyDeletes.clear()
    this.worker.postMessage({ type: 'sync-delta', upserts, deletes })
  }

  private check() {
    const id = ++this.requestId
    this.flushWorkerSync()
    this.worker.postMessage({ type: 'check', id })
  }

  tscRun(args: string[], extraFiles: Record<string, string> = {}, timeoutMs = 120_000): Promise<TscRunResult> {
    const id = ++this.requestId
    this.flushWorkerSync()
    return new Promise<TscRunResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingTsc.delete(id)
        reject(new Error(`tsc: typechecker timed out after ${timeoutMs / 1000}s — reload the tab to restart it`))
      }, timeoutMs)
      this.pendingTsc.set(id, {
        resolve: (result) => {
          clearTimeout(timer)
          resolve(result)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })
      this.worker.postMessage({ type: 'tsc', id, args, extraFiles })
    })
  }
}

let service: LanguageService | null = null

export function startLanguageService(): LanguageService {
  if (!service) service = new LanguageService()
  return service
}

/** Access the running service (null before boot or in tests). */
export function langService(): LanguageService | null {
  return service
}
