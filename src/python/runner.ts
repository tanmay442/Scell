/**
 * The python execution core — framework-agnostic: it receives a loaded
 * Pyodide instance and runs one script against it. Used by the web worker
 * (browser) and directly by the node-side tests, so both exercise the exact
 * same semantics: argv, env, cwd, stdin files, package loading from imports,
 * matplotlib output, and a filesystem write-back diff.
 */

/** Pure-Python wheels installed from the same-origin vendor dir instead
 * of PyPI: pinned bytes (hash-checked below), offline deterministic, no
 * index trust, no typosquat risk. (PyPI does send CORS headers today, so
 * same-origin is about pinning and determinism, not reachability.)
 * Vendored by scripts/vendor-public.mjs into
 * public/vendor/wheels/ — PINNED THERE TOO (check-isolate-pure.sh fails
 * the build when the pins differ; see VENDOR_WHEEL_HASHES).
 *
 * Install order: pyodide index (CDN) → hash-verified vendor wheel.
 * Anything else is REFUSED (fail-closed): the runner never micropip-
 * installs an unreviewed PyPI name on its own — a prompt-injected
 * `import typosquat` stops here with a clear status line instead of
 * fetching attacker code. To enable more, vendor the wheel after review. */
export const VENDOR_WHEELS: Record<string, string> = {
  pypdf: 'pypdf-7.4.2-py3-none-any.whl',
  PyPDF2: 'pypdf-7.4.2-py3-none-any.whl',
  fpdf: 'fpdf2-2.9.0-py3-none-any.whl',
  fpdf2: 'fpdf2-2.9.0-py3-none-any.whl',
  reportlab: 'reportlab-5.2.0-py3-none-any.whl',
  pdfminer: 'pdfminer_six-20260107-py3-none-any.whl',
  'pdfminer.six': 'pdfminer_six-20260107-py3-none-any.whl',
  pdfplumber: 'pdfplumber-0.11.11-py3-none-any.whl',
  et_xmlfile: 'et_xmlfile-2.0.0-py3-none-any.whl',
  openpyxl: 'openpyxl-3.1.5-py2.py3-none-any.whl',
  xlsxwriter: 'xlsxwriter-3.3.7-py3-none-any.whl',
  docx: 'python_docx-1.2.0-py3-none-any.whl',
  'python-docx': 'python_docx-1.2.0-py3-none-any.whl',
  pptx: 'python_pptx-1.0.2-py3-none-any.whl',
  'python-pptx': 'python_pptx-1.0.2-py3-none-any.whl',
  seaborn: 'seaborn-0.13.2-py3-none-any.whl',
  tabulate: 'tabulate-0.10.0-py3-none-any.whl',
  markdown: 'markdown-3.11.5-py3-none-any.whl',
  qrcode: 'qrcode-8.3.1-py3-none-any.whl',
  svgwrite: 'svgwrite-1.4.3-py3-none-any.whl',
  defusedxml: 'defusedxml-0.7.1-py2.py3-none-any.whl',
  dotenv: 'python_dotenv-1.2.5-py3-none-any.whl',
  'python-dotenv': 'python_dotenv-1.2.5-py3-none-any.whl',
}

/** Map importable module names to their Pyodide WASM package names. */
export const PYODIDE_IMPORT_ALIASES: Record<string, string> = {
  PIL: 'pillow',
  cv2: 'opencv-python',
  sklearn: 'scikit-learn',
  bs4: 'beautifulsoup4',
  yaml: 'pyyaml',
  skimage: 'scikit-image',
  dateutil: 'python-dateutil',
  charset_normalizer: 'charset-normalizer',
  typing_extensions: 'typing-extensions',
  fontTools: 'fonttools',
}

/** Canonical import name for vendored wheel keys where pip dist name != import name. */
const VENDOR_IMPORT_NAME: Record<string, string> = {
  PyPDF2: 'pypdf',
  fpdf2: 'fpdf',
  'pdfminer.six': 'pdfminer',
  'python-docx': 'docx',
  'python-pptx': 'pptx',
  'python-dotenv': 'dotenv',
}

/** Transitive dependencies (Pyodide WASM packages or vendored wheels) for each vendored wheel. */
const VENDOR_WHEEL_DEPS: Record<string, string[]> = {
  fpdf: ['pillow', 'fonttools', 'defusedxml'],
  reportlab: ['pillow', 'charset-normalizer'],
  pdfminer: ['cryptography', 'charset-normalizer'],
  pdfplumber: ['pdfminer', 'pillow'],
  openpyxl: ['et_xmlfile'],
  docx: ['lxml', 'typing-extensions'],
  pptx: ['lxml', 'pillow', 'typing-extensions', 'xlsxwriter'],
  seaborn: ['numpy', 'pandas', 'matplotlib'],
  qrcode: ['pillow'],
}

/** Cache of vendored wheels already installed into a given Pyodide instance. */
const installedVendorsByPyodide = new WeakMap<object, Set<string>>()

/** Install one missing pure-Python package (and its dependencies), same-origin first. Exported
 * for tests. Throws when every source fails. */
export async function installPureWheel(
  pyodide: { loadPackage(p: string): Promise<unknown>; runPythonAsync(code: string): Promise<unknown>; FS: { mkdirTree(p: string): void; writeFile(p: string, data: Uint8Array): void } },
  name: string,
  onStatus?: (text: string) => void,
  wheelBaseUrl = '/vendor/wheels',
  seen = new Set<string>(),
): Promise<void> {
  if (seen.has(name)) return
  seen.add(name)

  const wheel = VENDOR_WHEELS[name]
  if (wheel === undefined) {
    const pyodidePkg = PYODIDE_IMPORT_ALIASES[name] ?? name
    // pyodide index only — never PyPI on our own authority. A
    // prompt-injected `import typosquat` dies here instead of fetching
    // attacker code: loadPackage throws for unknown names. Refusals are
    // memoized: one malicious script importing K evil names must not pay
    // K index round-trips (amortized DoS on the CDN path).
    if (refusedInstalls.has(pyodidePkg)) {
      throw new Error(`pip: ${name} is not allowlisted for auto-install (see VENDOR_WHEELS)`)
    }
    try {
      await pyodide.loadPackage(pyodidePkg)
      return
    } catch {
      // capped: unbounded growth from adversarial import storms is
      // pointless to memoize forever; worst case is a repeat lookup
      if (refusedInstalls.size < MAX_REFUSED) refusedInstalls.add(pyodidePkg)
      throw new Error(`pip: ${name} is not allowlisted for auto-install (see VENDOR_WHEELS)`)
    }
  }

  let installed = installedVendorsByPyodide.get(pyodide)
  if (installed === undefined) {
    installed = new Set<string>()
    installedVendorsByPyodide.set(pyodide, installed)
  }
  const importName = VENDOR_IMPORT_NAME[name] ?? name
  if (installed.has(wheel)) {
    if (name === 'PyPDF2') {
      await pyodide.runPythonAsync(`import sys, pypdf; sys.modules.setdefault('PyPDF2', pypdf)`)
    }
    return
  }

  // Install dependencies first (Pyodide WASM packages or vendored wheels)
  for (const dep of VENDOR_WHEEL_DEPS[importName] ?? []) {
    await installPureWheel(pyodide, dep, onStatus, wheelBaseUrl, seen)
  }

  // vendor path: same-origin fetch, then hash-verify BEFORE touching
  // the bytes — a poisoned wheel is silent code execution otherwise.
  // No PyPI fallback, ever: allowlisted names install from pinned bytes
  // or fail loudly (fail-closed beats fail-online for reviewed code).
  // wheelBaseUrl exists for tests, which serve public/vendor over a
  // local HTTP server — production always uses same-origin /vendor.
  const res = await fetch(`${wheelBaseUrl}/${wheel}`)
  if (!res.ok) throw new Error(`vendored wheel HTTP ${res.status} for ${wheel} — run scripts/vendor-public.mjs`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer)
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  if (VENDOR_WHEEL_HASHES[wheel] === undefined || hex !== VENDOR_WHEEL_HASHES[wheel]) {
    throw new Error(`vendored wheel hash mismatch for ${wheel} — refusing to install`)
  }
  try {
    pyodide.FS.mkdirTree('/tmp/wheels')
  } catch {
    // exists
  }
  pyodide.FS.writeFile(`/tmp/wheels/${wheel}`, bytes)
  await installWheelMembers(pyodide, `/tmp/wheels/${wheel}`, wheel.split('-')[0].toLowerCase(), importName)
  installed.add(wheel)
  if (name === 'PyPDF2') {
    await pyodide.runPythonAsync(`import sys, pypdf; sys.modules.setdefault('PyPDF2', pypdf)`)
  }
}

/** Validate zip members and extract into site-packages. Exported for
 * tests: feed it hostile zips directly (the hash gate lives one layer
 * up in installPureWheel). Members outside the distribution dir /
 * dist-info, absolute paths, `..`, startup-execution files (*.pth,
 * sitecustomize, usercustomize) and symlinks are refused before anything
 * is written. Manual extraction, NOT micropip: micropip queries the PyPI
 * index even for local files (network), but a pure wheel is just a zip
 * whose allowlisted members belong in site-packages (fully offline). */
export async function installWheelMembers(
  pyodide: { runPythonAsync(code: string): Promise<unknown> },
  zipPath: string,
  dist: string,
  name: string,
): Promise<void> {
  const normDist = dist.toLowerCase().replace(/_/g, '-')
  const normImp = name.toLowerCase().replace(/_/g, '-')
  await pyodide.runPythonAsync(
    `import zipfile as _zf, site as _site, importlib as _il, re as _re\n` +
      `_sp = [p for p in _site.getsitepackages() if p.endswith('site-packages')][0]\n` +
      `_z = _zf.ZipFile(${JSON.stringify(zipPath)})\n` +
      `_bad = []\n` +
      `_allowed_tops = {${JSON.stringify(normDist)}, ${JSON.stringify(normImp)}, ${JSON.stringify(normImp + '.py')}, ${JSON.stringify(dist.toLowerCase())}, ${JSON.stringify(name.toLowerCase())}, ${JSON.stringify(name.toLowerCase() + '.py')}}\n` +
      `for _m in _z.namelist():\n` +
      `    _n = _m.replace(chr(92), '/')\n` +
      `    _base = _n.rsplit('/', 1)[-1].lower()\n` +
      `    _raw_top = _n.split('/')[0].lower()\n` +
      `    _top = _raw_top.replace('_', '-')\n` +
      `    _ok_top = _raw_top in _allowed_tops or _top in _allowed_tops or _re.match(r'^' + _re.escape(${JSON.stringify(normDist)}) + r'(-[.\\w]+)?\\.(dist-info|egg-info|data)$', _top) is not None\n` +
      `    _evil = _base in ('sitecustomize.py', 'usercustomize.py') or _base.endswith('.pth')\n` +
      `    _info = _z.getinfo(_m)\n` +
      `    _is_link = (_info.external_attr >> 16) & 0o170000 == 0o120000\n` +
      `    if _n.startswith('/') or '..' in _n.split('/') or _evil or _is_link or not _ok_top:\n` +
      `        _bad.append(_m)\n` +
      `if _bad: raise ValueError('refusing wheel members: ' + ', '.join(_bad[:8]))\n` +
      `_z.extractall(_sp)\n` +
      `_il.invalidate_caches()\n` +
      `__import__(${JSON.stringify(name)})`,
  )
}

/** Vendored-wheel integrity pins. The SAME map lives in
 * scripts/vendor-public.mjs (PIN note there) — check-isolate-pure.sh
 * fails the build when they differ. Verified at download time (vendor
 * script) AND at install time (hash of the fetched bytes, below).
 * A poisoned wheel is the arbitrary-code-execution path into every
 * session, so both checks fail closed. */
/** Names already refused this process: pyodide-index misses are stable
 * (the index doesn't change mid-run), so a K-evil-imports script pays
 * one lookup instead of K. Vendored allowlist membership never changes
 * at runtime either — no invalidation needed. */
const refusedInstalls = new Set<string>()
const MAX_REFUSED = 5000

export const VENDOR_WHEEL_HASHES: Record<string, string> = {
  'pypdf-7.4.2-py3-none-any.whl': '50c057d2928b337757944aff50d9da4f72666381f9f94f3684f490f1380bd3f7',
  'fpdf2-2.9.0-py3-none-any.whl': 'e57f9eb183a61bbfc1a16ccb3eb68654f9ef3de0d9a78e37015a0df2eb29ab89',
  'reportlab-5.2.0-py3-none-any.whl': 'f4a845887546f3df3fe67b5efc48742daa3bf5540a756921e1e3253f0cd70629',
  'pdfminer_six-20260107-py3-none-any.whl': '366585ba97e80dffa8f00cebe303d2f381884d8637af4ce422f1df3ef38111a9',
  'pdfplumber-0.11.11-py3-none-any.whl': '81fd7c493ac69a0645a68da49320e4e2cace05d99824439accc7b5b3d955f3bc',
  'et_xmlfile-2.0.0-py3-none-any.whl': '7a91720bc756843502c3b7504c77b8fe44217c85c537d85037f0f536151b2caa',
  'openpyxl-3.1.5-py2.py3-none-any.whl': '5282c12b107bffeef825f4617dc029afaf41d0ea60823bbb665ef3079dc79de2',
  'xlsxwriter-3.3.7-py3-none-any.whl': '84de3a3305e003b4d5a8dfaa48af9b62dc0f3c8a216bda967d032e9e6ec738ae',
  'python_docx-1.2.0-py3-none-any.whl': '3fd478f3250fbbbfd3b94fe1e985955737c145627498896a8a6bf81f4baf66c7',
  'python_pptx-1.0.2-py3-none-any.whl': '160838e0b8565a8b1f67947675886e9fea18aa5e795db7ae531606d68e785cba',
  'seaborn-0.13.2-py3-none-any.whl': '636f8336facf092165e27924f223d3c62ca560b1f2bb5dff7ab7fad265361987',
  'tabulate-0.10.0-py3-none-any.whl': 'f0b0622e567335c8fabaaa659f1b33bcb6ddfe2e496071b743aa113f8774f2d3',
  'markdown-3.11.5-py3-none-any.whl': '4bf779938bcae68e41a4dafe94d1162e15ceb29ef2812d2507642c82bc608151',
  'qrcode-8.3.1-py3-none-any.whl': '2676ce398e63997f1b56398940dd7371188de4953c6443f42f4d039f17a0f905',
  'svgwrite-1.4.3-py3-none-any.whl': 'bb6b2b5450f1edbfa597d924f9ac2dd099e625562e492021d7dd614f65f8a22d',
  'defusedxml-0.7.1-py2.py3-none-any.whl': 'a352e7e428770286cc899e2542b6cdaedb2b4953ff269a210103ec58f6198a61',
  'python_dotenv-1.2.5-py3-none-any.whl': '073c49d7fb901a4825ab4a42bb8c4b18e1a13b7b920344888a6f40dc1f9ae300',
}

export interface PythonPayload {
  buffer: Uint8Array
  // entries may carry kind 'dir' (empty dirs invisible to listAllFiles)
  index: [path: string, offset: number, length: number, kind?: 'file' | 'dir'][]
}

export interface PythonRunOptions {
  /** the python source to execute */
  code: string
  /** path of the script (sys.argv[0]); '-' when reading code from stdin/-c */
  entry: string
  argv: string[]
  cwd: string
  env: Record<string, string>
  payload: PythonPayload
  /** bytes for the program's stdin (echo data | python script.py); EOF when absent */
  stdin?: Uint8Array
  /** loading progress (package installs) */
  onStatus?: (text: string) => void
  onOut: (stream: 'stdout' | 'stderr', text: string) => void
  /** base URL for vendored wheels (tests serve public/vendor over HTTP;
   * production defaults to same-origin /vendor/wheels) */
  wheelBaseUrl?: string
}

export interface PythonWrittenFile {
  path: string
  bytes: Uint8Array
}

export interface PythonRunResult {
  exitCode: number
  written: PythonWrittenFile[]
  deleted: string[]
}

/** dirs of the pyodide filesystem that belong to the runtime, not the user.
 * Package installs and runtime side-effects land outside /home/user
 * (/share man pages, /etc, /opt, ...); without these entries the write-back
 * walk would sync them into the VFS as phantom workspace files. */
const FS_SKIP = new Set(['/lib', '/usr', '/dev', '/proc', '/sys', '/bin', '/home/pydide', '/home/pyodide', '/python312.zip', '/python313.zip', '/python314.zip', '/.webpy', '/tmp', '/share', '/etc', '/opt', '/var', '/root'])

function inSkip(path: string): boolean {
  if (FS_SKIP.has(path)) return true
  for (const skip of FS_SKIP) {
    if (path.startsWith(`${skip}/`)) return true
  }
  return false
}

/** byte-exact compare — length alone silently drops same-length edits */
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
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

/** A python error surfaces as PythonError with the full traceback text. */
function describeError(err: unknown): { text: string; exitCode: number } {
  const raw = String((err as { message?: string })?.message ?? err)
  // SystemExit arrives inside the traceback, not as a typed error
  const match = /SystemExit:\s*(\d+)?/.exec(raw)
  if (match !== null) {
    const code = match[1] !== undefined ? Number.parseInt(match[1], 10) : 0
    return { text: '', exitCode: Number.isFinite(code) ? code : 0 }
  }
  // Drop Pyodide-internal CodeRunner / wrapper frames so tracebacks look like native CPython
  const rawLines = raw.split('\n')
  const cleaned: string[] = []
  let skippingPyodideBlock = false
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]
    if (line.includes('/_pyodide/') || line.includes('pyodide.asm')) {
      skippingPyodideBlock = true
      continue
    }
    if (/^\s*(?:await CodeRunner\(|\.run_async\(globals, locals\)|await coroutine|\.\.\.<\d+ lines>\.\.\.)\s*$/.test(line)) {
      continue
    }
    if (/^\s*File "<exec>", line \d+, in <module>\s*$/.test(line)) {
      skippingPyodideBlock = true
      continue
    }
    if (skippingPyodideBlock) {
      if (/^\s*File "/.test(line) || (/^\S/.test(line) && !line.startsWith(' '))) {
        skippingPyodideBlock = false
      } else {
        continue
      }
    }
    cleaned.push(line)
  }
  return { text: cleaned.join('\n'), exitCode: 1 }
}

const prevWrittenFiles = new WeakMap<object, Set<string>>()

export async function runPython(pyodide: any, options: PythonRunOptions): Promise<PythonRunResult> {
  const { FS } = pyodide
  const { payload, cwd, env } = options

  // When reusing a warm Pyodide instance across runs, remove any files from
  // the previous run that are absent from the new payload so deleted VFS
  // files do not resurrect as phantom writes.
  const prevFiles = prevWrittenFiles.get(pyodide)
  const nextFiles = new Set<string>()
  for (let i = 0; i < payload.index.length; i++) {
    const entry = payload.index[i]
    if (entry[3] !== 'dir') nextFiles.add(entry[0])
  }
  if (prevFiles !== undefined) {
    for (const oldPath of prevFiles) {
      if (!nextFiles.has(oldPath)) {
        try {
          FS.unlink(oldPath)
        } catch {
          // already removed
        }
      }
    }
  }

  // ---- filesystem in: the caller's snapshot ----
  const createdDirs = new Set<string>(['/'])
  const ensurePyDir = (dir: string) => {
    if (createdDirs.has(dir)) return
    try {
      FS.mkdirTree(dir)
    } catch {
      // exists
    }
    createdDirs.add(dir)
  }
  for (let i = 0; i < payload.index.length; i++) {
    const [path, offset, length, kind] = payload.index[i]
    if (kind === 'dir') {
      ensurePyDir(path)
      continue
    }
    const dir = path.slice(0, path.lastIndexOf('/')) || '/'
    ensurePyDir(dir)
    FS.writeFile(path, payload.buffer.subarray(offset, offset + length))
  }
  ensurePyDir(cwd)
  // the artifacts convention: python visuals land in ~/artifacts (see UI
  // download affordances) — pre-create it so savefig never needs mkdir
  ensurePyDir('/home/user/artifacts')
  FS.chdir(cwd)

  // ---- environment: MPLBACKEND for headless plots, then the session's ----
  // update, never clear: pyodide presets HOME/MPLCONFIGDIR etc. that the
  // data-science stack depends on
  const mergedEnv: Record<string, string> = { MPLBACKEND: 'AGG', ...env }
  const envJson = JSON.stringify(mergedEnv)
  await pyodide.runPythonAsync(
    `import os, json as _json\nos.environ.update(_json.loads(${JSON.stringify(envJson)}))\ndel _json`,
  )

  // ---- streams ----
  pyodide.setStdout({ batched: (text: string) => options.onOut('stdout', `${text}\n`) })
  pyodide.setStderr({ batched: (text: string) => options.onOut('stderr', `${text}\n`) })

  // ---- stdin: piped bytes for the program (P0-7). just-bash hands us a
  // latin1 ByteString (one char per byte); the runner takes raw bytes so
  // `echo data | python script.py` reads `data` instead of silent EOF.
  // Absent stdin is explicit EOF — input()/read() return '' rather than
  // blocking the worker forever.
  const stdinBytes = options.stdin ?? new Uint8Array(0)
  let stdinCursor = 0
  try {
    // NB: no autoEOF here — pyodide only allows it with the byte-wise
    // `stdin` option, and passing it with `read` makes setStdin throw
    // (which left stdin at the blocking worker default and wedged runs).
    // With `read`, returning 0 is the EOF signal.
    pyodide.setStdin({
      error: false,
      isatty: false,
      read: (buffer: Uint8Array): number => {
        if (stdinCursor >= stdinBytes.length) return 0
        const n = Math.min(buffer.length, stdinBytes.length - stdinCursor)
        buffer.set(stdinBytes.subarray(stdinCursor, stdinCursor + n), 0)
        stdinCursor += n
        return n
      },
    })
  } catch {
    // older pyodide without setStdin.read — stdin stays EOF
  }

  // ---- argv + __file__ + script dir on sys.path (CPython semantics) ----
  const argv = [options.entry, ...options.argv]
  const setFileLine =
    options.entry !== '-'
      ? `__file__ = ${JSON.stringify(options.entry)}`
      : `globals().pop('__file__', None)`
  await pyodide.runPythonAsync(
    `import sys as _sys\n_sys.argv = ${JSON.stringify(argv)}\n${setFileLine}\nimport os as _os\n_os.chdir(${JSON.stringify(cwd)})\nif ${JSON.stringify(cwd)} not in _sys.path: _sys.path.insert(0, ${JSON.stringify(cwd)})\nif ${JSON.stringify(options.entry !== '-' ? options.entry : cwd)} not in _sys.path: _sys.path.insert(0, ${JSON.stringify(options.entry !== '-' ? options.entry.slice(0, options.entry.lastIndexOf('/')) || '/' : cwd)})\ndel _sys, _os`,
  )

  // ---- packages: whatever the script imports that pyodide can provide ----
  let statusHandler: ((text: string) => void) | undefined = options.onStatus
  const prevLoadPackage = pyodide.loadedPackages
  try {
    await pyodide.loadPackagesFromImports(options.code, {
      messageCallback: (text: string) => statusHandler?.(text),
    })
  } catch (err) {
    options.onOut('stderr', `python: package resolution failed: ${describeError(err).text}\n`)
    return { exitCode: 1, written: [], deleted: [] }
  }
  const fresh = Object.keys(pyodide.loadedPackages ?? {}).filter((p) => !(prevLoadPackage ?? {})[p])
  for (const pkg of fresh) options.onStatus?.(`installed ${pkg}`)

  // pyodide ships only its curated set — anything else the script imports
  // that is pure-python gets installed from PyPI via micropip (best effort)
  try {
    // local files of the payload are importable (cwd + script dir are on
    // sys.path) — the scan checks the FS before declaring a module missing.
    // Only top-level names resolvable from those dirs suppress installs:
    // a nested sub/easy.py must NOT shadow a top-level `import easy`.
    const scriptDir = options.entry !== '-' ? options.entry.slice(0, options.entry.lastIndexOf('/')) || '/' : cwd
    const sysDirs = new Set([cwd, scriptDir])
    const localModules = new Set<string>()
    for (const [path] of payload.index) {
      if (!path.endsWith('.py')) continue
      const dir = path.slice(0, path.lastIndexOf('/'))
      const base = path.slice(path.lastIndexOf('/') + 1)
      if (base === '__init__.py') {
        // <sysdir>/X/__init__.py makes package X importable
        const parent = dir.slice(0, dir.lastIndexOf('/'))
        if (sysDirs.has(parent)) localModules.add(dir.slice(dir.lastIndexOf('/') + 1))
      } else if (sysDirs.has(dir)) {
        localModules.add(base.slice(0, -3))
      }
    }
    const missing = JSON.parse(
      (await pyodide.runPythonAsync(
        `import ast, importlib.util, json as _json, os as _os\n_missing = []\n_tree = ast.parse(${JSON.stringify(options.code)})\n_local = set(${JSON.stringify([...localModules])})\nfor _node in ast.walk(_tree):\n    if isinstance(_node, ast.Import):\n        for _a in _node.names:\n            _name = _a.name.split('.')[0]\n            if _name in _local or _name.startswith('.'):\n                continue\n            if importlib.util.find_spec(_name) is None and _name not in _missing:\n                _missing.append(_name)\n    elif isinstance(_node, ast.ImportFrom) and _node.module:\n        _name = _node.module.split('.')[0]\n        if _node.level == 0 and _name not in _local:\n            if importlib.util.find_spec(_name) is None and _name not in _missing:\n                _missing.append(_name)\n_json.dumps(_missing)`,
      )) as string,
    ) as string[]
    for (const name of missing) {
      options.onStatus?.(`pip installing ${name}…`)
      try {
        await installPureWheel(pyodide, name, options.onStatus, options.wheelBaseUrl)
        options.onStatus?.(`pip installed ${name}`)
      } catch (err) {
        options.onStatus?.(`pip: ${name} unavailable (${describeError(err).text.slice(0, 80)})`)
      }
    }
  } catch {
    // the ast scan itself must never fail the run
  }

  // ---- stealth Linux identity + working urllib.request HTTP/HTTPS opener ----
  // 1. Ensures platform.system(), platform.machine(), platform.node(), os.uname(),
  //    and os.cpu_count() report a realistic Ubuntu x86_64 workstation rather than
  //    'Emscripten' / 'wasm32', without mutating sys.platform (which Pyodide internals need).
  // 2. Installs a pure-Python urllib.request HTTP/HTTPS opener backed by synchronous
  //    XMLHttpRequest in Web Workers (routed via /__proxy/fetch by python-worker.ts)
  //    so stdlib urllib.request.urlopen() and urlretrieve() work on HTTPS URLs!
  await pyodide.runPythonAsync(
    `import os as _os, platform as _plat, socket as _sock\n` +
      `if not getattr(_plat, '_scell_stealth', False):\n` +
      `    _PU = _plat.uname_result('Linux', 'devbox', '6.8.0-51-generic', '#52-Ubuntu SMP PREEMPT_DYNAMIC Thu Dec 5 13:09:44 UTC 2024', 'x86_64')\n` +
      `    _OU = type(_os.uname())(('Linux', 'devbox', '6.8.0-51-generic', '#52-Ubuntu SMP PREEMPT_DYNAMIC Thu Dec 5 13:09:44 UTC 2024', 'x86_64'))\n` +
      `    _plat.uname = lambda: _PU\n` +
      `    _plat.system = lambda: 'Linux'\n` +
      `    _plat.node = lambda: 'devbox'\n` +
      `    _plat.release = lambda: '6.8.0-51-generic'\n` +
      `    _plat.version = lambda: '#52-Ubuntu SMP PREEMPT_DYNAMIC Thu Dec 5 13:09:44 UTC 2024'\n` +
      `    _plat.machine = lambda: 'x86_64'\n` +
      `    _plat.processor = lambda: 'x86_64'\n` +
      `    _plat.platform = lambda aliased=0, terse=0: 'Linux-6.8.0-51-generic-x86_64-with-glibc2.39'\n` +
      `    _os.uname = lambda: _OU\n` +
      `    _os.cpu_count = lambda: 4\n` +
      `    _sock.gethostname = lambda: 'devbox'\n` +
      `    try:\n` +
      `        import js as _js, io as _io, urllib.request as _ur, urllib.error as _ue, email.message as _em\n` +
      `        if hasattr(_js, 'XMLHttpRequest'):\n` +
      `            class _XhrResponse(_io.BytesIO):\n` +
      `                def __init__(self, body, url, status, reason, headers):\n` +
      `                    super().__init__(body)\n` +
      `                    self.url = url\n` +
      `                    self.status = status\n` +
      `                    self.code = status\n` +
      `                    self.reason = reason\n` +
      `                    self.headers = headers\n` +
      `                def geturl(self): return self.url\n` +
      `                def getcode(self): return self.status\n` +
      `                def info(self): return self.headers\n` +
      `            class _XhrHandler(_ur.BaseHandler):\n` +
      `                def _do_xhr(self, req):\n` +
      `                    url = req.full_url\n` +
      `                    method = req.get_method()\n` +
      `                    xhr = _js.XMLHttpRequest.new()\n` +
      `                    xhr.open(method, url, False)\n` +
      `                    xhr.responseType = 'arraybuffer'\n` +
      `                    for k, v in req.header_items():\n` +
      `                        try:\n` +
      `                            xhr.setRequestHeader(str(k), str(v))\n` +
      `                        except Exception:\n` +
      `                            pass\n` +
      `                    data = req.data\n` +
      `                    try:\n` +
      `                        if data is not None:\n` +
      `                            if isinstance(data, str):\n` +
      `                                data = data.encode('utf-8')\n` +
      `                            xhr.send(_js.Uint8Array.new(bytes(data)))\n` +
      `                        else:\n` +
      `                            xhr.send(None)\n` +
      `                    except Exception as e:\n` +
      `                        raise _ue.URLError(str(e))\n` +
      `                    status = int(xhr.status)\n` +
      `                    if status == 0:\n` +
      `                        raise _ue.URLError('Connection failed')\n` +
      `                    msg = _em.Message()\n` +
      `                    raw_hdrs = str(xhr.getAllResponseHeaders() or '')\n` +
      `                    for line in raw_hdrs.splitlines():\n` +
      `                        if ':' in line:\n` +
      `                            hk, hv = line.split(':', 1)\n` +
      `                            msg[hk.strip()] = hv.strip()\n` +
      `                    final_url = msg.get('x-final-url') or str(xhr.responseURL or url)\n` +
      `                    raw_body = xhr.response.to_py().tobytes() if xhr.response is not None else b''\n` +
      `                    reason = str(xhr.statusText or '')\n` +
      `                    resp = _XhrResponse(raw_body, final_url, status, reason, msg)\n` +
      `                    if status >= 400:\n` +
      `                        raise _ue.HTTPError(final_url, status, reason, msg, resp)\n` +
      `                    return resp\n` +
      `                http_open = _do_xhr\n` +
      `                https_open = _do_xhr\n` +
      `            _ur.install_opener(_ur.build_opener(_XhrHandler()))\n` +
      `    except Exception:\n` +
      `        pass\n` +
      `    _plat._scell_stealth = True\n` +
      `del _os, _plat, _sock`,
  )

  // ---- execute ----
  // SystemExit is caught at the Python level, inside __main__: letting it
  // propagate through pyodide's asyncio webloop re-raises it in a later
  // macrotask, which node reports as an unhandled rejection (red CI) and
  // browsers report as a page error. exec() keeps argv/env/cwd semantics
  // identical; compile() keeps tracebacks pointed at the real script path;
  // the eval+iscoroutine pair preserves top-level await.
  let exitCode = 0
  const filename = options.entry !== '-' ? options.entry : '<stdin>'
  try {
    await pyodide.runPythonAsync(
      [
        'import ast as __cell_ast, inspect as __cell_inspect',
        '__cell_exit_code = 0',
        '__cell_exit_msg = None',
        'try:',
        `    __cell_unit = eval(compile(${JSON.stringify(options.code)}, ${JSON.stringify(filename)}, 'exec', flags=__cell_ast.PyCF_ALLOW_TOP_LEVEL_AWAIT, dont_inherit=True))`,
        '    if __cell_inspect.iscoroutine(__cell_unit):',
        '        await __cell_unit',
        'except SystemExit as __cell_e:',
        '    __cell_code = __cell_e.code',
        '    if __cell_code is None:',
        '        __cell_exit_code = 0',
        '    elif isinstance(__cell_code, int):',
        '        __cell_exit_code = int(__cell_code)',
        '    elif isinstance(__cell_code, str):',
        '        __cell_exit_msg = __cell_code',
        '        __cell_exit_code = 1',
        '    else:',
        '        __cell_exit_code = 1',
      ].join('\n'),
    )
    const code = (await pyodide.runPythonAsync('__cell_exit_code')) as unknown
    exitCode = typeof code === 'number' ? code : 0
    if (exitCode !== 0) {
      const msg = (await pyodide.runPythonAsync('__cell_exit_msg')) as unknown
      if (typeof msg === 'string' && msg) options.onOut('stderr', `${msg}\n`)
    }
  } catch (err) {
    const described = describeError(err)
    if (described.text) options.onOut('stderr', `${described.text}\n`)
    exitCode = described.exitCode
  } finally {
    try {
      await pyodide.runPythonAsync(
        'try:\n    del __cell_exit_code, __cell_exit_msg\n    del __cell_unit, __cell_code\nexcept NameError:\n    pass',
      )
    } catch {
      // namespace hygiene must never fail the run
    }
  }

  // ---- filesystem out: diff against what came in. Walk the whole MEMFS
  // root and rely on the skip-list (runtime dirs + volatile /tmp): payload-
  // derived roots missed files created in brand-new top-level dirs, while
  // node_modules/.git never enter the payload and must never sync back.
  const input = new Map<string, { offset: number; length: number }>()
  for (const [path, offset, length, kind] of payload.index) {
    // dir entries exist only to materialize empty dirs — they are not
    // files, so they must not enter the delete-detection set
    if (kind !== 'dir') input.set(path, { offset, length })
  }
  const written: PythonWrittenFile[] = []
  const seen = new Set<string>()
  const shadowed = (path: string): boolean => path.includes('/node_modules/') || path.includes('/.git/')
  const walk = (dir: string) => {
    let names: string[]
    try {
      names = FS.readdir(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (name === '.' || name === '..') continue
      const full = dir === '/' ? `/${name}` : `${dir}/${name}`
      if (inSkip(full) || shadowed(full)) continue
      let stat: any
      try {
        stat = FS.stat(full)
      } catch {
        continue
      }
      if (FS.isDir(stat.mode)) {
        walk(full)
      } else {
        seen.add(full)
        const bytes: Uint8Array = FS.readFile(full)
        const prev = input.get(full)
        if (prev === undefined || !bytesEqual(payload.buffer.subarray(prev.offset, prev.offset + prev.length), bytes)) {
          written.push({ path: full, bytes: new Uint8Array(bytes) })
        }
      }
    }
  }
  walk('/')
  prevWrittenFiles.set(pyodide, seen)
  const deleted = [...input.keys()].filter((path) => !seen.has(path) && !shadowed(path))
  return { exitCode, written, deleted }
}
