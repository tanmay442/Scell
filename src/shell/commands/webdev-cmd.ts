import * as esbuild from 'esbuild-wasm'
import { gzipSync } from 'fflate'
import type { Vfs } from '../../vfs/types'
import { vfsPath } from '../../vfs/types'
import { bundleEntry, ensureEsbuild } from '../../preview/bundle'
import { collectPublicAssets } from '../../preview/document'
import { runNodeProcess } from '../../node/run'
import { transformEntry, isTypeScript } from '../../node/transform'
import { nodeCommand } from './node-cmd'
import { platform } from '../../platform'
import { looksLikeText } from './git'
import type { CommandResult } from './shell-types'

/**
 * Pure-V8 Web Development CLI Toolchain:
 * - `vite` (`vite build`, `vite dev`, `vite preview`, `vite --version`) powered by esbuild-wasm
 * - `esbuild` CLI over VFS (`--bundle`, `--outfile`, `--outdir`, `--minify`, `--format`, `--platform`, `--sourcemap`, `--define:`)
 * - `tsx` direct TypeScript/TSX runner via ts-rust WASM + V8 node isolate
 * - `vitest` (`vitest run [filter]`) pure-V8 TypeScript/JS unit test runner
 *
 * Runs 100% inside V8 isolates with ZERO native binaries or child processes.
 */

function ensureEsbuildCli(): Promise<void> {
  return ensureEsbuild()
}

function resolveArgPath(cwd: string, p: string): string {
  const clean = p.replace(/^~/, '/home/user')
  return vfsPath.normalize(clean.startsWith('/') ? clean : `${cwd === '/' ? '' : cwd}/${clean}`)
}

function shortContentHash(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0').slice(0, 4)}${(h2 >>> 0).toString(16).padStart(8, '0').slice(0, 4)}`
}

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(2)} kB`
}

function emitPreviewOpen(dir: string): void {
  try {
    platform().bus.emit('preview:open', { dir })
  } catch {
    // headless / unit test
  }
}

/** `vite` — production static bundler (`vite build`) & live preview (`vite dev` / `vite preview`). */
export async function viteCommand(vfs: Vfs, args: string[], opts: { cwd: string }): Promise<CommandResult> {
  const sub = args[0] ?? 'dev'
  if (sub === '--version' || sub === '-v') {
    return { stdout: 'vite/6.1.0 linux-x64 node-v22.14.0\n', stderr: '', exitCode: 0 }
  }

  const startMs = performance.now()
  if (sub === 'build') {
    let outDirArg = 'dist'
    let minify = true
    let sourcemap = false
    let base = '/'
    for (let i = 1; i < args.length; i++) {
      const a = args[i]
      if (a === '--outDir' && args[i + 1]) outDirArg = args[++i]
      else if (a.startsWith('--outDir=')) outDirArg = a.slice(9)
      else if (a === '--base' && args[i + 1]) base = args[++i]
      else if (a.startsWith('--base=')) base = a.slice(7)
      else if (a === '--minify=false' || a === '--no-minify') minify = false
      else if (a === '--sourcemap') sourcemap = true
    }

    const projectDir = opts.cwd
    const htmlPath = vfsPath.join(projectDir, 'index.html')
    const html = vfs.read(htmlPath)
    if (html === null) {
      return { stdout: '', stderr: `vite build: could not find index.html in ${projectDir}\n`, exitCode: 1 }
    }

    const outDir = resolveArgPath(projectDir, outDirArg)
    if (vfs.isDir(outDir)) vfs.delete(outDir)
    vfs.mkdir(`${outDir}/assets`)

    const scriptRe = /<script\b([^>]*)>\s*<\/script>/gi
    const emittedRows: Array<{ file: string; size: number; gzip: number }> = []
    let outHtml = html
    const matches = [...html.matchAll(scriptRe)].filter((m) => /\btype=["']module["']/i.test(m[1]) && /\bsrc=["']([^"']+)["']/i.test(m[1]))
    const collectedCss: string[] = []
    let usedTailwind = false

    for (const m of matches) {
      const srcMatch = /\bsrc=["']([^"']+)["']/i.exec(m[1])
      if (!srcMatch) continue
      const rawSrc = srcMatch[1]
      const entryPath = rawSrc.startsWith('/')
        ? vfsPath.join(projectDir, rawSrc)
        : vfsPath.normalize(`${projectDir}/${rawSrc}`)
      const built = await bundleEntry(vfs, projectDir, entryPath, {
        minify,
        format: 'esm',
        mode: 'production',
        sourcemap,
      })
      if ('error' in built) {
        return { stdout: '', stderr: `vite build failed:\n${built.error}\n`, exitCode: 1 }
      }
      const jsHash = shortContentHash(built.js)
      const jsRel = `assets/index-${jsHash}.js`
      const jsOut = vfsPath.join(outDir, jsRel)
      vfs.write(jsOut, built.js)
      const jsBytes = new TextEncoder().encode(built.js)
      emittedRows.push({ file: `${outDirArg}/${jsRel}`, size: jsBytes.byteLength, gzip: gzipSync(jsBytes).byteLength })
      const prefix = base.endsWith('/') ? base : `${base}/`
      const replacement = `<script type="module" crossorigin src="${prefix}${jsRel}"></script>`
      outHtml = outHtml.replace(m[0], () => replacement)
      if (built.css.trim() !== '') collectedCss.push(built.css)
      if (built.tailwind) usedTailwind = true
    }

    if (collectedCss.length > 0) {
      const cssAll = collectedCss.join('\n')
      const cssHash = shortContentHash(cssAll)
      const cssRel = `assets/index-${cssHash}.css`
      vfs.write(vfsPath.join(outDir, cssRel), cssAll)
      const cssBytes = new TextEncoder().encode(cssAll)
      emittedRows.push({ file: `${outDirArg}/${cssRel}`, size: cssBytes.byteLength, gzip: gzipSync(cssBytes).byteLength })
      const prefix = base.endsWith('/') ? base : `${base}/`
      const linkTag = `<link rel="stylesheet" crossorigin href="${prefix}${cssRel}">`
      outHtml = outHtml.includes('</head>') ? outHtml.replace('</head>', `  ${linkTag}\n</head>`) : `${linkTag}\n${outHtml}`
    }

    // Copy public/* assets into outDir (preserving text vs binary VFS storage)
    const textDec = new TextDecoder('utf-8', { fatal: false })
    for (const asset of collectPublicAssets(vfs, projectDir)) {
      const dest = vfsPath.join(outDir, asset.url)
      if (looksLikeText(asset.bytes)) vfs.write(dest, textDec.decode(asset.bytes))
      else vfs.writeBytes(dest, asset.bytes)
    }

    vfs.write(vfsPath.join(outDir, 'index.html'), outHtml)
    const htmlBytes = new TextEncoder().encode(outHtml)
    emittedRows.unshift({ file: `${outDirArg}/index.html`, size: htmlBytes.byteLength, gzip: gzipSync(htmlBytes).byteLength })

    const elapsed = Math.max(1, Math.round(performance.now() - startMs))
    const report = [
      `vite v6.1.0 building for production...`,
      `✓ built in ${elapsed}ms${usedTailwind ? ' (tailwind css detected)' : ''}`,
      ...emittedRows.map((r) => `${r.file.padEnd(36)} ${formatKb(r.size).padStart(10)} │ gzip: ${formatKb(r.gzip).padStart(9)}`),
    ].join('\n')
    return { stdout: `${report}\n`, stderr: '', exitCode: 0 }
  }

  if (sub === 'dev' || sub === 'preview' || sub === 'serve') {
    const projectDir = opts.cwd
    if (!vfs.isFile(vfsPath.join(projectDir, 'index.html'))) {
      return { stdout: '', stderr: `vite: no index.html in ${projectDir}\n`, exitCode: 1 }
    }
    emitPreviewOpen(projectDir)
    return {
      stdout: `  VITE v6.1.0  ready in ${Math.max(1, Math.round(performance.now() - startMs))} ms\n\n  ➜  Local:   preview active for ${projectDir} (hot reload enabled)\n`,
      stderr: '',
      exitCode: 0,
    }
  }

  return {
    stdout: 'usage: vite [build|dev|preview] [--outDir dist] [--sourcemap] [--no-minify]\n',
    stderr: '',
    exitCode: sub === '--help' || sub === '-h' ? 0 : 1,
  }
}

/** `esbuild` — pure-V8 esbuild-wasm CLI over the VFS. */
export async function esbuildCommand(vfs: Vfs, args: string[], opts: { cwd: string }): Promise<CommandResult> {
  if (args.includes('--version') || args.includes('-v')) {
    return { stdout: '0.28.2\n', stderr: '', exitCode: 0 }
  }
  const entries: string[] = []
  let bundle = false
  let minify = false
  let sourcemap = false
  let outfile: string | undefined
  let outdir: string | undefined
  let format: 'esm' | 'cjs' | 'iife' = 'esm'
  let platformOpt: 'browser' | 'node' | 'neutral' = 'browser'
  let target = 'es2022'
  let jsx: 'automatic' | 'transform' | 'preserve' = 'automatic'
  const define: Record<string, string> = {}

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--bundle') bundle = true
    else if (a === '--minify') minify = true
    else if (a === '--sourcemap') sourcemap = true
    else if (a.startsWith('--outfile=')) outfile = a.slice(10)
    else if (a === '--outfile' && args[i + 1]) outfile = args[++i]
    else if (a.startsWith('--outdir=')) outdir = a.slice(9)
    else if (a === '--outdir' && args[i + 1]) outdir = args[++i]
    else if (a.startsWith('--format=')) format = a.slice(9) as 'esm' | 'cjs' | 'iife'
    else if (a.startsWith('--platform=')) platformOpt = a.slice(11) as 'browser' | 'node' | 'neutral'
    else if (a.startsWith('--target=')) target = a.slice(9)
    else if (a.startsWith('--jsx=')) jsx = a.slice(6) as 'automatic' | 'transform' | 'preserve'
    else if (a.startsWith('--define:')) {
      const eq = a.indexOf('=', 9)
      if (eq > 9) define[a.slice(9, eq)] = a.slice(eq + 1)
    } else if (!a.startsWith('-')) {
      entries.push(resolveArgPath(opts.cwd, a))
    }
  }

  if (entries.length === 0) {
    return {
      stdout: '',
      stderr: 'usage: esbuild <entry...> [--bundle] [--outfile=out.js | --outdir=dist] [--minify] [--format=esm|cjs|iife] [--platform=browser|node]\n',
      exitCode: 1,
    }
  }

  await ensureEsbuildCli()
  const decoder = new TextDecoder('utf-8', { fatal: false })
  const exts = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json']
  const resolveVfsFile = (base: string): string | null => {
    if (vfs.isFile(base)) return base
    for (const ext of exts) if (vfs.isFile(`${base}${ext}`)) return `${base}${ext}`
    for (const ext of exts) if (vfs.isFile(`${base}/index${ext}`)) return `${base}/index${ext}`
    return null
  }

  const plugin: esbuild.Plugin = {
    name: 'vfs-esbuild-cli',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (resolveArgs) => {
        const fromDir = resolveArgs.kind === 'entry-point' ? opts.cwd : resolveArgs.resolveDir || opts.cwd
        if (resolveArgs.path.startsWith('.') || resolveArgs.path.startsWith('/')) {
          const cand = resolveArgs.path.startsWith('/')
            ? vfsPath.normalize(resolveArgs.path)
            : vfsPath.normalize(`${fromDir}/${resolveArgs.path}`)
          const found = resolveVfsFile(cand)
          if (found) return { path: found, namespace: 'vfs' }
          return { errors: [{ text: `Could not resolve "${resolveArgs.path}"` }] }
        }
        // Walk up node_modules
        let dir = fromDir
        for (;;) {
          const modDir = vfsPath.join(dir, `node_modules/${resolveArgs.path}`)
          const found = resolveVfsFile(modDir)
          if (found) return { path: found, namespace: 'vfs' }
          const pkgJson = vfs.read(`${modDir}/package.json`)
          if (pkgJson) {
            try {
              const m = JSON.parse(pkgJson) as { module?: string; main?: string }
              const mainTarget = m.module ?? m.main ?? 'index.js'
              const resolved = resolveVfsFile(vfsPath.join(modDir, mainTarget))
              if (resolved) return { path: resolved, namespace: 'vfs' }
            } catch {
              // ignore
            }
          }
          if (dir === '/') break
          dir = vfsPath.dirname(dir)
        }
        return { external: true }
      })
      build.onLoad({ filter: /.*/, namespace: 'vfs' }, (loadArgs) => {
        const text = vfs.read(loadArgs.path) ?? (() => {
          const b = vfs.readBytes(loadArgs.path)
          return b ? decoder.decode(b) : null
        })()
        if (text === null) return { errors: [{ text: `Unreadable file: ${loadArgs.path}` }] }
        const ext = vfsPath.ext(loadArgs.path)
        const loader: esbuild.Loader =
          ext === 'tsx' ? 'tsx' : ext === 'ts' || ext === 'mts' || ext === 'cts' ? 'ts' : ext === 'jsx' ? 'jsx' : ext === 'json' ? 'json' : ext === 'css' ? 'css' : 'js'
        return { contents: text, loader, resolveDir: vfsPath.dirname(loadArgs.path) }
      })
    },
  }

  try {
    const result = await esbuild.build({
      entryPoints: entries,
      bundle,
      minify,
      sourcemap: sourcemap ? 'inline' : false,
      format,
      platform: platformOpt,
      target,
      jsx,
      define,
      write: false,
      ...(outfile ? { outfile: resolveArgPath(opts.cwd, outfile) } : outdir ? { outdir: resolveArgPath(opts.cwd, outdir) } : {}),
      plugins: [plugin],
      logLevel: 'silent',
    })
    const files = result.outputFiles ?? []
    if (!outfile && !outdir) {
      return { stdout: files.map((f) => f.text).join('\n'), stderr: '', exitCode: 0 }
    }
    const written: string[] = []
    for (const f of files) {
      if (f.path !== '/dev/null') vfs.write(f.path, f.text)
      written.push(`${f.path} (${formatKb(f.contents.byteLength)})`)
    }
    return { stdout: `${written.join('\n')}\n`, stderr: '', exitCode: 0 }
  } catch (err) {
    return { stdout: '', stderr: `esbuild: ${err instanceof Error ? err.message : String(err)}\n`, exitCode: 1 }
  }
}

/** `tsx` — execute TypeScript/TSX directly via our ts-rust/esbuild WASM + V8 node isolate. */
export async function tsxCommand(
  vfs: Vfs,
  args: string[],
  opts: { cwd: string; env?: Record<string, string> },
): Promise<CommandResult> {
  if (args[0] === '--version' || args[0] === '-v') {
    return { stdout: 'tsx v4.19.2\nnode v22.14.0\n', stderr: '', exitCode: 0 }
  }
  if (args[0] === '-e' || args[0] === '--eval') {
    const code = args[1]
    if (code === undefined) return { stdout: '', stderr: 'tsx: -e requires a script string\n', exitCode: 1 }
    const suffix = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const evalPath = `${opts.cwd === '/' ? '' : opts.cwd}/.tsx-eval-${suffix}.ts`
    vfs.write(evalPath, code)
    try {
      return await nodeCommand(vfs, [evalPath, ...args.slice(2)], opts)
    } finally {
      if (vfs.exists(evalPath)) vfs.delete(evalPath)
    }
  }
  return nodeCommand(vfs, args, opts)
}

/** Lightweight pure-V8 vitest-compatible test harness shim injected for `vitest run`. */
const VITEST_SHIM_SOURCE = `
const suites = [];
let currentSuite = { name: '', tests: [], beforeAll: [], afterAll: [], beforeEach: [], afterEach: [] };
suites.push(currentSuite);

function describe(name, fn) {
  const prev = currentSuite;
  const s = { name: prev.name ? prev.name + ' > ' + name : name, parent: prev, tests: [], beforeAll: [], afterAll: [], beforeEach: [], afterEach: [] };
  suites.push(s);
  currentSuite = s;
  try { fn(); } finally { currentSuite = prev; }
}
describe.skip = () => {};
describe.only = describe;

function it(name, fn) { currentSuite.tests.push({ name, fn }); }
it.skip = () => {};
it.only = it;
const test = it;
function beforeAll(fn) { currentSuite.beforeAll.push(fn); }
function afterAll(fn) { currentSuite.afterAll.push(fn); }
function beforeEach(fn) { currentSuite.beforeEach.push(fn); }
function afterEach(fn) { currentSuite.afterEach.push(fn); }

function deepEq(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  if (a instanceof RegExp || b instanceof RegExp) return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array && b instanceof Uint8Array) || a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) if (!b.has(k) || !deepEq(v, b.get(k))) return false;
    return true;
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEq(a[k], b[k]));
}

function makeExpect(actual, negated = false) {
  const check = (pass, msg) => {
    const ok = negated ? !pass : pass;
    if (!ok) throw new Error(negated ? 'Expected NOT: ' + msg : msg);
  };
  const api = {
    get not() { return makeExpect(actual, !negated); },
    toBe(exp) { check(Object.is(actual, exp), 'expected ' + JSON.stringify(actual) + ' to be ' + JSON.stringify(exp)); },
    toEqual(exp) { check(deepEq(actual, exp), 'expected ' + JSON.stringify(actual) + ' to equal ' + JSON.stringify(exp)); },
    toStrictEqual(exp) { check(deepEq(actual, exp), 'expected ' + JSON.stringify(actual) + ' to strictly equal ' + JSON.stringify(exp)); },
    toBeTruthy() { check(Boolean(actual), 'expected truthy, got ' + JSON.stringify(actual)); },
    toBeFalsy() { check(!actual, 'expected falsy, got ' + JSON.stringify(actual)); },
    toBeNull() { check(actual === null, 'expected null, got ' + JSON.stringify(actual)); },
    toBeDefined() { check(actual !== undefined, 'expected defined'); },
    toBeUndefined() { check(actual === undefined, 'expected undefined'); },
    toBeNaN() { check(Number.isNaN(actual), 'expected NaN, got ' + actual); },
    toBeInstanceOf(ctor) { check(actual instanceof ctor, 'expected instance of ' + (ctor && ctor.name)); },
    toBeGreaterThan(n) { check(actual > n, 'expected ' + actual + ' > ' + n); },
    toBeGreaterThanOrEqual(n) { check(actual >= n, 'expected ' + actual + ' >= ' + n); },
    toBeLessThan(n) { check(actual < n, 'expected ' + actual + ' < ' + n); },
    toBeLessThanOrEqual(n) { check(actual <= n, 'expected ' + actual + ' <= ' + n); },
    toBeCloseTo(n, digits = 2) { check(Math.abs(actual - n) < Math.pow(10, -digits) / 2, 'expected ' + actual + ' close to ' + n); },
    toContain(item) {
      const ok = typeof actual === 'string' ? actual.includes(item) : Array.isArray(actual) && actual.includes(item);
      check(ok, 'expected ' + JSON.stringify(actual) + ' to contain ' + JSON.stringify(item));
    },
    toMatch(re) {
      const ok = re instanceof RegExp ? re.test(String(actual)) : String(actual).includes(String(re));
      check(ok, 'expected ' + JSON.stringify(actual) + ' to match ' + String(re));
    },
    toHaveLength(n) { check(actual && actual.length === n, 'expected length ' + n + ', got ' + (actual && actual.length)); },
    toHaveProperty(key, val) {
      const parts = Array.isArray(key) ? key : String(key).split('.');
      let cur = actual, exists = true;
      for (const p of parts) { if (cur != null && Object.prototype.hasOwnProperty.call(cur, p)) cur = cur[p]; else { exists = false; break; } }
      check(exists && (arguments.length < 2 || deepEq(cur, val)), 'expected property ' + key);
    },
    toMatchObject(subset) {
      const matches = (a, b) => {
        if (b === null || typeof b !== 'object') return deepEq(a, b);
        if (a === null || typeof a !== 'object') return false;
        return Object.keys(b).every((k) => matches(a[k], b[k]));
      };
      check(matches(actual, subset), 'expected ' + JSON.stringify(actual) + ' to match ' + JSON.stringify(subset));
    },
    toHaveBeenCalled() { check(Boolean(actual && actual.mock && actual.mock.calls.length > 0), 'expected spy to have been called'); },
    toHaveBeenCalledTimes(n) { check(Boolean(actual && actual.mock && actual.mock.calls.length === n), 'expected spy to be called ' + n + ' times'); },
    toHaveBeenCalledWith(...expected) { check(Boolean(actual && actual.mock && actual.mock.calls.some((c) => deepEq(c, expected))), 'expected spy to be called with ' + JSON.stringify(expected)); },
    toThrow(match) {
      let threw = false, err = null;
      try { actual(); } catch (e) { threw = true; err = e; }
      const matchesErr = (e, m) => {
        if (m === undefined) return true;
        if (typeof m === 'function') return e instanceof m;
        if (m instanceof RegExp) return m.test(String(e && e.message || e));
        if (m instanceof Error) return String(e && e.message || e).includes(m.message);
        return String(e && e.message || e).includes(String(m));
      };
      check(threw && matchesErr(err, match), 'expected function to throw' + (match ? ' matching ' + (match.name || match) : ''));
    },
    get resolves() {
      const p = Promise.resolve(actual);
      return new Proxy({}, {
        get(_t, prop) {
          return (...args) => p.then((val) => {
            const inner = makeExpect(val, negated);
            if (typeof inner[prop] !== 'function') throw new Error('Unknown matcher: ' + String(prop));
            return inner[prop](...args);
          });
        },
      });
    },
    get rejects() {
      const p = Promise.resolve(actual);
      const matchReject = (err, m) => {
        if (m === undefined) return true;
        if (typeof m === 'function') return err instanceof m;
        if (m instanceof RegExp) return m.test(String(err && err.message || err));
        if (m instanceof Error) return String(err && err.message || err).includes(m.message);
        return String(err && err.message || err).includes(String(m));
      };
      return {
        toThrow(match) {
          return p.then(
            () => { if (!negated) throw new Error('expected promise to reject'); },
            (err) => {
              const ok = matchReject(err, match);
              check(ok, 'expected rejected error to match ' + (match && match.name || match) + ', got ' + String(err && err.message || err));
            },
          );
        },
        toBe(expected) { return p.then(() => { throw new Error('expected promise to reject'); }, (err) => makeExpect(err, negated).toBe(expected)); },
        toEqual(expected) { return p.then(() => { throw new Error('expected promise to reject'); }, (err) => makeExpect(err, negated).toEqual(expected)); },
        toMatch(re) { return p.then(() => { throw new Error('expected promise to reject'); }, (err) => makeExpect(err && err.message || err, negated).toMatch(re)); },
        toBeInstanceOf(ctor) { return p.then(() => { throw new Error('expected promise to reject'); }, (err) => makeExpect(err, negated).toBeInstanceOf(ctor)); },
      };
    },
  };
  return api;
}
const expect = (actual) => makeExpect(actual, false);
const __spies = [];
const vi = {
  fn(impl) {
    let curImpl = impl;
    const mock = (...args) => { mock.mock.calls.push(args); return curImpl ? curImpl(...args) : undefined; };
    mock.mock = { calls: [] };
    mock.mockReturnValue = (v) => { curImpl = () => v; return mock; };
    mock.mockImplementation = (f) => { curImpl = f; return mock; };
    mock.mockReset = () => { mock.mock.calls = []; curImpl = impl; return mock; };
    mock.mockClear = () => { mock.mock.calls = []; return mock; };
    return mock;
  },
  spyOn(obj, method) {
    const orig = obj[method];
    const spy = vi.fn(orig ? (...a) => orig.apply(obj, a) : undefined);
    spy.mockRestore = () => { obj[method] = orig; };
    obj[method] = spy;
    __spies.push(spy);
    return spy;
  },
  restoreAllMocks() { for (const s of __spies.splice(0)) s.mockRestore && s.mockRestore(); },
  clearAllMocks() { for (const s of __spies) s.mockClear && s.mockClear(); },
};

async function __runAllSuites() {
  let passed = 0, failed = 0;
  const chainOf = (s) => {
    const chain = [];
    let cur = s;
    while (cur) { chain.unshift(cur); cur = cur.parent; }
    return chain;
  };
  for (const s of suites) {
    if (s.tests.length === 0) continue;
    const chain = chainOf(s);
    for (const h of s.beforeAll) await h();
    for (const t of s.tests) {
      for (const cs of chain) for (const h of cs.beforeEach) await h();
      try {
        await t.fn();
        passed++;
        console.log('  ✓ ' + (s.name ? s.name + ' > ' : '') + t.name);
      } catch (err) {
        failed++;
        console.error('  ✗ ' + (s.name ? s.name + ' > ' : '') + t.name + '\\n    ' + (err && err.message ? err.message : String(err)));
      } finally {
        for (let ci = chain.length - 1; ci >= 0; ci--) for (const h of chain[ci].afterEach) await h();
      }
    }
    for (const h of s.afterAll) await h();
  }
  return { passed, failed };
}

module.exports = { describe, it, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi, __runAllSuites };
`

/** Discover `*.test.{ts,tsx,js,jsx,mjs,cjs}` and `*.spec.*` files under `dir`. */
export function discoverTestFiles(vfs: Vfs, dir: string, filter?: string): string[] {
  const norm = vfsPath.normalize(dir)
  const all = vfs.listFilesUnder ? vfs.listFilesUnder(norm) : vfs.listAllFiles()
  const prefix = norm === '/' ? '/' : `${norm}/`
  const out: string[] = []
  for (const p of all) {
    if (norm !== '/' && !p.startsWith(prefix)) continue
    if (p.includes('/node_modules/') || p.includes('/.git/') || p.includes('/dist/')) continue
    if (!/\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(p)) continue
    if (filter && !p.includes(filter)) continue
    out.push(p)
  }
  return out
}

/** `vitest` — pure-V8 TypeScript/JS unit test runner inside the isolate. */
export async function vitestCommand(
  vfs: Vfs,
  args: string[],
  opts: { cwd: string; env?: Record<string, string> },
): Promise<CommandResult> {
  if (args.includes('--version') || args.includes('-v')) {
    return { stdout: 'vitest/3.2.7 linux-x64 node-v22.14.0\n', stderr: '', exitCode: 0 }
  }
  const positional = args.filter((a) => !a.startsWith('-') && a !== 'run')
  const files: string[] = []
  if (positional.length > 0) {
    for (const p of positional) {
      const abs = resolveArgPath(opts.cwd, p)
      if (vfs.isFile(abs)) files.push(abs)
      else files.push(...discoverTestFiles(vfs, opts.cwd, p))
    }
  } else {
    files.push(...discoverTestFiles(vfs, opts.cwd))
  }

  const uniqueFiles = [...new Set(files)]
  if (uniqueFiles.length === 0) {
    return { stdout: '', stderr: `vitest: no test files found in ${opts.cwd}\n`, exitCode: 1 }
  }

  const startMs = performance.now()
  const outLines: string[] = []
  const errLines: string[] = []
  let filesPassed = 0
  let filesFailed = 0

  await ensureEsbuildCli()
  const decoder = new TextDecoder('utf-8', { fatal: false })
  const tsExts = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json']
  const resolveTestTarget = (base: string): string | null => {
    if (vfs.isFile(base)) return base
    // TypeScript NodeNext/bundler style: import './store.js' -> './store.ts'
    if (/\.(?:m|c)?js$/i.test(base)) {
      const stem = base.replace(/\.(?:m|c)?js$/i, '')
      for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
        if (vfs.isFile(`${stem}${ext}`)) return `${stem}${ext}`
      }
    }
    for (const ext of tsExts) if (vfs.isFile(`${base}${ext}`)) return `${base}${ext}`
    for (const ext of tsExts) if (vfs.isFile(`${base}/index${ext}`)) return `${base}/index${ext}`
    return null
  }

  for (const file of uniqueFiles) {
    const shimPath = `${opts.cwd}/node_modules/vitest/index.js`
    const bundlePath = `${opts.cwd}/.vitest-bundle-${shortContentHash(file)}.js`
    const driverPath = `${opts.cwd}/.vitest-driver-${shortContentHash(file)}.js`
    let entryForRequire = file
    let extraOverrides: Record<string, string> = {}
    const hidePaths: string[] = []

    // Bundle test file + its local TS/ESM imports directly into pure CommonJS via
    // esbuild-wasm so vitest works identically on `"type": "module"`, `"module": "ESNext"`,
    // `.js`-extension TS imports, and CommonJS projects with zero ERR_REQUIRE_ESM errors.
    const testPlugin: esbuild.Plugin = {
      name: 'vfs-vitest-cjs',
      setup(build) {
        build.onResolve({ filter: /.*/ }, (resolveArgs) => {
          if (resolveArgs.path === 'vitest' || resolveArgs.path.startsWith('node:')) {
            return { path: resolveArgs.path, external: true }
          }
          const fromDir = resolveArgs.kind === 'entry-point' ? opts.cwd : resolveArgs.resolveDir || opts.cwd
          if (resolveArgs.path.startsWith('.') || resolveArgs.path.startsWith('/')) {
            const cand = resolveArgs.path.startsWith('/')
              ? vfsPath.normalize(resolveArgs.path)
              : vfsPath.normalize(`${fromDir}/${resolveArgs.path}`)
            const found = resolveTestTarget(cand)
            if (found) return { path: found, namespace: 'vfs' }
            return { errors: [{ text: `Could not resolve "${resolveArgs.path}"` }] }
          }
          return { path: resolveArgs.path, external: true }
        })
        build.onLoad({ filter: /.*/, namespace: 'vfs' }, (loadArgs) => {
          const text = vfs.read(loadArgs.path) ?? (() => {
            const b = vfs.readBytes(loadArgs.path)
            return b ? decoder.decode(b) : null
          })()
          if (text === null) return { errors: [{ text: `Unreadable file: ${loadArgs.path}` }] }
          const ext = vfsPath.ext(loadArgs.path)
          const loader: esbuild.Loader =
            ext === 'tsx' ? 'tsx' : ext === 'ts' || ext === 'mts' || ext === 'cts' ? 'ts' : ext === 'jsx' ? 'jsx' : ext === 'json' ? 'json' : 'js'
          return { contents: text, loader, resolveDir: vfsPath.dirname(loadArgs.path) }
        })
      },
    }

    try {
      const built = await esbuild.build({
        entryPoints: [file],
        bundle: true,
        format: 'cjs',
        platform: 'node',
        target: 'es2022',
        jsx: 'automatic',
        write: false,
        plugins: [testPlugin],
        logLevel: 'silent',
      })
      const cjsCode = built.outputFiles?.[0]?.text ?? ''
      entryForRequire = bundlePath
      extraOverrides[bundlePath] = cjsCode
    } catch (err) {
      filesFailed++
      errLines.push(`FAIL ${file}\n${err instanceof Error ? err.message : String(err)}`)
      continue
    }

    // Strip `"type": "module"` in-memory for the test run so our CJS bundle + driver
    // load via require() even in ESM Vite projects.
    const pkgPath = `${opts.cwd}/package.json`
    const rawPkg = vfs.read(pkgPath)
    if (rawPkg !== null) {
      try {
        const parsed = JSON.parse(rawPkg) as Record<string, unknown>
        if (parsed.type === 'module') {
          const { type: _omitted, ...rest } = parsed
          extraOverrides = { ...extraOverrides, [pkgPath]: JSON.stringify(rest, null, 2) }
        }
      } catch {
        // leave package.json untouched if invalid JSON
      }
    }

    const driverCode = [
      `const __v = require(${JSON.stringify(shimPath)});`,
      `globalThis.describe = __v.describe; globalThis.it = __v.it; globalThis.test = __v.test; globalThis.expect = __v.expect;`,
      `globalThis.beforeAll = __v.beforeAll; globalThis.afterAll = __v.afterAll; globalThis.beforeEach = __v.beforeEach; globalThis.afterEach = __v.afterEach; globalThis.vi = __v.vi;`,
      `require(${JSON.stringify(entryForRequire)});`,
      `__v.__runAllSuites().then((r) => { if (r.failed > 0) process.exitCode = 1; });`,
    ].join('\n')

    const filesOverride: Record<string, string> = {
      ...extraOverrides,
      [shimPath]: VITEST_SHIM_SOURCE,
      [driverPath]: driverCode,
    }
    const run = await runNodeProcess(vfs, {
      entry: driverPath,
      argv: [],
      cwd: opts.cwd,
      env: opts.env,
      filesOverride,
      hidePaths,
      timeoutMs: 60_000,
    })

    if (run.exitCode === 0) {
      filesPassed++
      outLines.push(`✓ ${file.replace(`${opts.cwd}/`, '')}`)
      if (run.stdout.trim()) outLines.push(run.stdout.trimEnd())
    } else {
      filesFailed++
      errLines.push(`✗ ${file.replace(`${opts.cwd}/`, '')}`)
      if (run.stdout.trim()) outLines.push(run.stdout.trimEnd())
      if (run.stderr.trim()) errLines.push(run.stderr.trimEnd())
    }
  }

  const elapsed = Math.max(1, Math.round(performance.now() - startMs))
  outLines.push(`\n Test Files  ${filesFailed > 0 ? `${filesFailed} failed | ` : ''}${filesPassed} passed (${uniqueFiles.length}) in ${elapsed}ms`)
  return {
    stdout: `${outLines.join('\n')}\n`,
    stderr: errLines.length > 0 ? `${errLines.join('\n')}\n` : '',
    exitCode: filesFailed > 0 ? 1 : 0,
  }
}
