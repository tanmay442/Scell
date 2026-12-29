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
  // Parse standard CPython CLI flags before the script / -c / -m target
  let idx = 0
  let unbuffered = false
  while (idx < args.length) {
    const a = args[idx]
    if (a === '--version' || a === '-V') {
      return { stdout: 'Python 3.14.2\n', stderr: '', exitCode: 0 }
    }
    if (a === '-u') { unbuffered = true; idx++; continue }
    if (a === '-B' || a === '-O' || a === '-OO' || a === '-E' || a === '-I' || a === '-s' || a === '-S' || a === '-P' || a === '-q') {
      idx++
      continue
    }
    if (a === '-W' || a === '-X') {
      idx += 2
      continue
    }
    if (a.startsWith('-W') || a.startsWith('-X')) {
      idx++
      continue
    }
    break
  }
  const rest = args.slice(idx)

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

  if (rest[0] === '-c') {
    code = rest[1] ?? ''
    if (code === '') return { stdout: '', stderr: 'python: -c: argument required\n', exitCode: 1 }
    entry = '-c'
    argv.push(...rest.slice(2))
  } else if (rest[0] === '-m') {
    const modName = rest[1] ?? ''
    if (modName === '') return { stdout: '', stderr: 'python: -m: module name required\n', exitCode: 1 }
    const modArgs = rest.slice(2)
    if (modName === 'pip') {
      return pipCommand(vfs, modArgs, opts)
    }
    code = `import runpy as _runpy, sys as _sys\n_sys.argv = [${JSON.stringify(modName)}, ...]\n`.replace(
      '...',
      modArgs.map((a) => JSON.stringify(a)).join(', '),
    ) + `_runpy.run_module(${JSON.stringify(modName)}, run_name='__main__', alter_sys=True)\n`
    entry = '-m'
    argv.push(...modArgs)
  } else if (rest[0] === '-' || rest[0] === undefined) {
    // read the program from stdin (piped scripts)
    // just-bash stdin is a ByteString: one char per byte (latin1)
    const stdinText = opts.stdin ?? ''
    if (stdinText.trim() === '') {
      return {
        stdout: 'Python 3.14.2 (main, Dec  8 2025, 00:00:00) [GCC 13.3.0] on linux\nType "help", "copyright", "credits" or "license" for more information.\n',
        stderr: '',
        exitCode: 0,
      }
    }
    code = stdinText
    entry = '-'
    programStdin = new Uint8Array(0)
  } else {
    const scriptArg = rest[0]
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
    argv.push(...rest.slice(1))
  }

  const env: Record<string, string> = {}
  for (const [key, value] of opts.env ?? new Map<string, string>()) {
    if (key !== 'MPLBACKEND') env[key] = value
  }
  if (unbuffered || env.PYTHONUNBUFFERED === undefined) env.PYTHONUNBUFFERED = '1'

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

/** Curated package catalog visible to `pip list` / `pip freeze` / `pip show` / `pip install`. */
const PIP_CATALOG: Record<string, { version: string; importName: string }> = {
  numpy: { version: '2.4.6', importName: 'numpy' },
  pandas: { version: '3.0.2', importName: 'pandas' },
  scipy: { version: '1.18.0', importName: 'scipy' },
  matplotlib: { version: '3.10.8', importName: 'matplotlib' },
  seaborn: { version: '0.13.2', importName: 'seaborn' },
  'scikit-learn': { version: '1.8.0', importName: 'sklearn' },
  statsmodels: { version: '0.14.6', importName: 'statsmodels' },
  sympy: { version: '1.14.0', importName: 'sympy' },
  duckdb: { version: '1.5.1', importName: 'duckdb' },
  pillow: { version: '12.2.0', importName: 'PIL' },
  imageio: { version: '2.37.3', importName: 'imageio' },
  'scikit-image': { version: '0.26.0', importName: 'skimage' },
  'opencv-python': { version: '4.11.0.86', importName: 'cv2' },
  pypdf: { version: '7.4.2', importName: 'pypdf' },
  pypdf2: { version: '7.4.2', importName: 'pypdf' },
  fpdf2: { version: '2.9.0', importName: 'fpdf' },
  reportlab: { version: '5.2.0', importName: 'reportlab' },
  'pdfminer.six': { version: '20260107', importName: 'pdfminer' },
  pdfplumber: { version: '0.11.11', importName: 'pdfplumber' },
  openpyxl: { version: '3.1.5', importName: 'openpyxl' },
  'et-xmlfile': { version: '2.0.0', importName: 'et_xmlfile' },
  xlsxwriter: { version: '3.3.7', importName: 'xlsxwriter' },
  'python-docx': { version: '1.2.0', importName: 'docx' },
  'python-pptx': { version: '1.0.2', importName: 'pptx' },
  lxml: { version: '6.1.3', importName: 'lxml' },
  beautifulsoup4: { version: '4.14.3', importName: 'bs4' },
  pyyaml: { version: '6.0.3', importName: 'yaml' },
  tabulate: { version: '0.10.0', importName: 'tabulate' },
  markdown: { version: '3.11.5', importName: 'markdown' },
  qrcode: { version: '8.3.1', importName: 'qrcode' },
  svgwrite: { version: '1.4.3', importName: 'svgwrite' },
  defusedxml: { version: '0.7.1', importName: 'defusedxml' },
  'python-dotenv': { version: '1.2.5', importName: 'dotenv' },
  fonttools: { version: '4.62.1', importName: 'fontTools' },
  cryptography: { version: '47.0.0', importName: 'cryptography' },
  'charset-normalizer': { version: '3.4.7', importName: 'charset_normalizer' },
  'typing-extensions': { version: '4.15.0', importName: 'typing_extensions' },
  'python-dateutil': { version: '2.9.0', importName: 'dateutil' },
  networkx: { version: '3.4.2', importName: 'networkx' },
  jinja2: { version: '3.1.6', importName: 'jinja2' },
  pydantic: { version: '2.10.6', importName: 'pydantic' },
  sqlalchemy: { version: '2.0.38', importName: 'sqlalchemy' },
  nltk: { version: '3.9.1', importName: 'nltk' },
  requests: { version: '2.32.3', importName: 'requests' },
  regex: { version: '2024.11.6', importName: 'regex' },
}

function normalizePipSpec(spec: string): string {
  return spec
    .trim()
    .replace(/\[.*\]/, '')
    .replace(/[=<>!~].*$/, '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-')
}

/** Realistic Linux `pip` / `pip3` / `python3 -m pip` CLI backed by the isolate's Python runtime. */
export async function pipCommand(
  vfs: Vfs,
  args: string[],
  opts: { cwd: string; env?: Map<string, string>; progress?: (line: string) => void },
): Promise<CommandResult> {
  const sub = args[0] ?? '--help'
  if (sub === '--version' || sub === '-V') {
    return { stdout: 'pip 24.3.1 from /usr/lib/python3/dist-packages/pip (python 3.14)\n', stderr: '', exitCode: 0 }
  }
  if (sub === 'list') {
    const rows = Object.entries(PIP_CATALOG)
      .filter(([name]) => name !== 'pypdf2')
      .sort(([a], [b]) => a.localeCompare(b))
    const header = 'Package              Version\n-------------------- -----------\n'
    const body = rows.map(([name, info]) => `${name.padEnd(20)} ${info.version}`).join('\n')
    return { stdout: `${header}${body}\n`, stderr: '', exitCode: 0 }
  }
  if (sub === 'freeze') {
    const rows = Object.entries(PIP_CATALOG)
      .filter(([name]) => name !== 'pypdf2')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, info]) => `${name}==${info.version}`)
    return { stdout: `${rows.join('\n')}\n`, stderr: '', exitCode: 0 }
  }
  if (sub === 'show') {
    const targets = args.slice(1).filter((a) => !a.startsWith('-'))
    const blocks: string[] = []
    for (const raw of targets) {
      const key = normalizePipSpec(raw)
      const entry = PIP_CATALOG[key]
      if (!entry) return { stdout: '', stderr: `WARNING: Package(s) not found: ${raw}\n`, exitCode: 1 }
      blocks.push(`Name: ${key}\nVersion: ${entry.version}\nLocation: /usr/lib/python3/dist-packages\n`)
    }
    return { stdout: blocks.join('---\n'), stderr: '', exitCode: blocks.length > 0 ? 0 : 1 }
  }
  if (sub === 'install') {
    const specs: string[] = []
    let quiet = false
    for (let i = 1; i < args.length; i++) {
      const a = args[i]
      if (a === '-q' || a === '--quiet') { quiet = true; continue }
      if (a === '-r' || a === '--requirement') {
        const reqArg = args[++i]
        if (!reqArg) return { stdout: '', stderr: 'ERROR: -r requires a filename\n', exitCode: 1 }
        const reqPath = reqArg.startsWith('/') ? reqArg : `${opts.cwd}/${reqArg}`.replace(/\/{2,}/g, '/')
        const text = vfs.read(reqPath)
        if (text === null) return { stdout: '', stderr: `ERROR: Could not open requirements file: [Errno 2] No such file or directory: '${reqArg}'\n`, exitCode: 1 }
        for (const line of text.split('\n')) {
          const clean = line.replace(/#.*$/, '').trim()
          if (clean !== '' && !clean.startsWith('-')) specs.push(clean)
        }
        continue
      }
      if (a.startsWith('-')) continue
      specs.push(a)
    }
    if (specs.length === 0) {
      return { stdout: '', stderr: 'ERROR: You must give at least one requirement to install\n', exitCode: 1 }
    }
    const imports: string[] = []
    const resolvedNames: string[] = []
    for (const raw of specs) {
      const key = normalizePipSpec(raw)
      const hit = PIP_CATALOG[key]
      if (hit) {
        imports.push(hit.importName)
        resolvedNames.push(`${key}-${hit.version}`)
      } else {
        // Still attempt direct import resolution inside Python (Pyodide has 350+ packages)
        const mod = key.replace(/-/g, '_')
        imports.push(mod)
        resolvedNames.push(key)
      }
    }
    const probeCode = imports.map((m) => `import ${m}`).join('\n')
    const res = await pythonCommand(vfs, ['-c', probeCode], { cwd: opts.cwd, env: opts.env, progress: opts.progress })
    if (res.exitCode !== 0) {
      return {
        stdout: '',
        stderr: `ERROR: Could not find a version that satisfies the requirement ${specs.join(' ')}\nERROR: No matching distribution found for ${specs[0]}\n`,
        exitCode: 1,
      }
    }
    return {
      stdout: quiet ? '' : `Requirement already satisfied / installed: ${resolvedNames.join(' ')}\n`,
      stderr: '',
      exitCode: 0,
    }
  }
  return {
    stdout: 'Usage:\n  pip <command> [options]\n\nCommands:\n  install   Install packages.\n  list      List installed packages.\n  freeze    Output installed packages in requirements format.\n  show      Show information about installed packages.\n',
    stderr: '',
    exitCode: sub === '--help' || sub === '-h' ? 0 : 1,
  }
}
