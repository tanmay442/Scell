import type { Vfs } from '../../vfs/types'
import { buildRunPayload } from '../../node/run'
import { looksLikeText } from './git'
import type { CommandResult } from './npm'

/**
 * `python3` / `python` — CPython 3.12 compiled to WebAssembly (Pyodide),
 * running in its own worker with the same contract as the node runtime:
 * workspace snapshot in (node_modules/.git excluded), stdout/stderr
 * streaming, filesystem write-back — so scripts can read project CSVs and
 * drop PNGs into ~/artifacts that show up in the tree.
 *
 * Data-science packages (numpy, pandas, scipy, matplotlib, seaborn, …) load
 * on demand from Pyodide's package index, resolved from the script's imports.
 */

const HOME = '/home/user'
const TIMEOUT_MS = 300_000
const utf8Lossy = new TextDecoder('utf-8', { fatal: false })

function skipPythonDir(dir: string): boolean {
  return dir.endsWith('/node_modules') || dir.endsWith('/.git') || dir.includes('/node_modules/') || dir.includes('/.git/')
}

/** Warm reusable Pyodide worker: booting CPython 3.12 + scientific wheels
 * takes seconds; keeping a healthy worker warm turns subsequent `python3`
 * runs from seconds into milliseconds. Timeouts/errors still terminate &
 * replace the worker immediately (kill-switch semantics preserved). */
let warmPythonWorker: Worker | null = null
let warmWorkerBusy = false
let nextPythonRunId = 1

function acquirePythonWorker(): { worker: Worker; pooled: boolean } {
  if (warmPythonWorker !== null && !warmWorkerBusy) {
    warmWorkerBusy = true
    return { worker: warmPythonWorker, pooled: true }
  }
  // ISOLATE-GATE: worker-loader — spawning a nested Worker is how the
  // browser/node gets pyodide off the main thread. HONEST STATUS: the
  // in-isolate fallback for Cloudflare Workers (no nested workers) is
  // NOT implemented — only this marker. A real port must also replace
  // python-worker.ts's own non-isolate-clean loading (Blob-URL dynamic
  // import, top-level self.onmessage) and the kill-switch
  // (worker.terminate on timeout: in-isolate runs need DO-alarm CPU
  // guards instead, with a defined fate for in-flight FS writes).
  // See docs/ISOLATE_SEAM.md.
  const worker = new Worker(new URL('../../python/python-worker.ts', import.meta.url), { type: 'module' })
  if (warmPythonWorker === null) {
    warmPythonWorker = worker
    warmWorkerBusy = true
    return { worker, pooled: true }
  }
  return { worker, pooled: false }
}

function releasePythonWorker(worker: Worker, pooled: boolean, healthy: boolean): void {
  if (!healthy || !pooled) {
    worker.terminate()
    if (warmPythonWorker === worker) {
      warmPythonWorker = null
      warmWorkerBusy = false
    }
    return
  }
  worker.onmessage = null
  worker.onerror = null
  warmWorkerBusy = false
}

export async function pythonCommand(vfs: Vfs, args: string[], opts: { cwd: string; env?: Map<string, string>; stdin?: string; progress?: (line: string) => void }): Promise<CommandResult> {
  if (args[0] === '--version' || args[0] === '-V') {
    return { stdout: 'Python 3.12.7\n', stderr: '', exitCode: 0 }
  }

  let code: string
  let entry: string
  const argv: string[] = []
  // bytes for the PROGRAM's stdin (P0-7). When the program itself comes
  // from stdin (`python -` / bare `python`), stdin is consumed as source
  // and the program gets EOF; otherwise piped bytes flow to input()/read().
  const stdinBytesOf = (text: string): Uint8Array => {
    const len = text.length
    const out = new Uint8Array(len)
    for (let i = 0; i < len; i++) out[i] = text.charCodeAt(i) & 0xff
    return out
  }
  let programStdin = stdinBytesOf(opts.stdin ?? '')

  if (args[0] === '-c') {
    code = args[1] ?? ''
    if (code === '') return { stdout: '', stderr: 'python: -c: argument required\n', exitCode: 1 }
    entry = '-c'
    argv.push(...args.slice(2))
  } else if (args[0] === '-' || args[0] === undefined) {
    // read the program from stdin (piped scripts)
    // just-bash stdin is a ByteString: one char per byte (latin1)
    const stdinText = opts.stdin ?? ''
    if (stdinText.trim() === '') {
      return {
        stdout: 'Python 3.12.7 (main, Oct  1 2024, 00:00:00) [Wasm SIMD] on linux\nType "help", "copyright", "credits" or "license" for more information.\n',
        stderr: '',
        exitCode: 0,
      }
    }
    code = stdinText
    entry = '-'
    programStdin = new Uint8Array(0)
  } else {
    const scriptArg = args[0]
    entry = scriptArg.startsWith('/') ? scriptArg : `${opts.cwd}/${scriptArg}`.replace(/\/{2,}/g, '/')
    const text = vfs.read(entry)
    if (text !== null) {
      code = text
    } else {
      const bytes = vfs.readBytes(entry)
      if (bytes === null) {
        return { stdout: '', stderr: `python: can't open file '${scriptArg}': [Errno 2] No such file or directory\n`, exitCode: 2 }
      }
      code = utf8Lossy.decode(bytes)
    }
    argv.push(...args.slice(1))
  }

  const env: Record<string, string> = {}
  for (const [key, value] of opts.env ?? new Map<string, string>()) {
    if (key !== 'MPLBACKEND') env[key] = value
  }
  if (env.PYTHONUNBUFFERED === undefined) env.PYTHONUNBUFFERED = '1'

  let worker: Worker
  let pooled: boolean
  try {
    const acquired = acquirePythonWorker()
    worker = acquired.worker
    pooled = acquired.pooled
  } catch (err) {
    return { stdout: '', stderr: `python: cannot start the runtime: ${err instanceof Error ? err.message : String(err)}\n`, exitCode: 1 }
  }

  const runId = nextPythonRunId++
  // O(1) subtree pruning: skip node_modules/.git without building a giant hidePaths list
  const payload = buildRunPayload(vfs, [], {}, skipPythonDir)

  return new Promise<CommandResult>((resolve) => {
    let settled = false
    let oomSuspected = false
    const OOM_RE = /out of memory|allocation failed|heap out of memory|\bOOM\b|memory limit/i
    // 4MB cap per stream, head+tail with an explicit receipt (P0-6)
    const HEAD = 3 * 1024 * 1024
    const TAIL = 1 * 1024 * 1024
    const cappedStdout = { head: '', tail: '', total: 0 }
    const cappedStderr = { head: '', tail: '', total: 0 }
    const append = (stream: 'stdout' | 'stderr', text: string) => {
      const box = stream === 'stdout' ? cappedStdout : cappedStderr
      if (OOM_RE.test(text)) oomSuspected = true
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
    const finish = (result: { exitCode: number; timedOut?: boolean }, healthy: boolean, trailer?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      releasePythonWorker(worker, pooled, healthy)
      let stderr = assembled(cappedStderr)
      if (trailer !== undefined) stderr += trailer
      resolve({
        stdout: assembled(cappedStdout),
        stderr,
        exitCode: result.exitCode,
        ...(result.timedOut !== undefined ? { timedOut: result.timedOut } : {}),
        ...(oomSuspected ? { oomSuspected: true } : {}),
      })
    }

    // pyodide has no interruption API without SharedArrayBuffer — a wedged
    // script is bounded by terminating the worker (in-flight FS changes lost)
    const timer = setTimeout(() => {
      finish(
        { exitCode: 124, timedOut: true },
        false,
        `python: run exceeded ${TIMEOUT_MS / 1000}s — terminated (exit 124)\n`,
      )
    }, TIMEOUT_MS)

    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as
        | { type: 'out'; id?: number; stream: 'stdout' | 'stderr'; text: string }
        | { type: 'status'; id?: number; text: string }
        | { type: 'vfs-write'; id?: number; path: string; bytes: Uint8Array }
        | { type: 'vfs-delete'; id?: number; path: string }
        | { type: 'exit'; id?: number; code: number }
      if (msg.id !== undefined && msg.id !== 0 && msg.id !== runId) return
      switch (msg.type) {
        case 'out':
          append(msg.stream, msg.text)
          break
        case 'status':
          // loader chatter rides the live progress line, never stderr —
          // 2> captures and agent transcripts must see program output only
          opts.progress?.(msg.text)
          break
        case 'vfs-write': {
          if (!msg.path.startsWith('/')) break
          const copy = new Uint8Array(msg.bytes)
          if (looksLikeText(copy)) vfs.write(msg.path, utf8Lossy.decode(copy))
          else vfs.writeBytes(msg.path, copy)
          break
        }
        case 'vfs-delete': {
          if (msg.path.startsWith('/') && vfs.exists(msg.path)) vfs.delete(msg.path)
          break
        }
        case 'exit':
          finish({ exitCode: msg.code }, !oomSuspected)
          break
      }
    }

    worker.onerror = (event) => {
      const text = `${(event as ErrorEvent).message}\n`
      if (OOM_RE.test(text)) oomSuspected = true
      append('stderr', text)
      finish({ exitCode: 1 }, false)
    }

    // the program's stdin rides alongside the run request (P0-7); just-bash
    // stdin is a latin1 ByteString (one char per byte) — map it back to bytes
    worker.postMessage(
      { type: 'run', id: runId, payload, code, entry, argv, cwd: opts.cwd, env, stdin: programStdin },
      [payload.buffer.buffer as ArrayBuffer],
    )
  })
}
