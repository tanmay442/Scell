import type { Vfs } from '../../vfs/types'
import { vfsPath } from '../../vfs/types'
import { runNodeProcess, nodeBinaryReport } from '../../node/run'
import { transformEntry, isTypeScript } from '../../node/transform'
import { ensureEsbuild } from '../../preview/bundle'
import { discoverTestFiles } from './webdev-cmd'
import type { CommandResult } from './npm'

const HOME = '/home/user'

/**
 * `node` — executes JS (and TS, via the ts-rust WASM transform) from the
 * VFS inside a fresh V8 isolate with Node-flavored globals.
 */
export async function nodeCommand(vfs: Vfs, args: string[], opts: { cwd: string; env?: Record<string, string> }): Promise<CommandResult> {
  const { cwd, env: shellEnv } = opts

  if (args[0] === '-v' || args[0] === '--version') {
    return { stdout: `${nodeBinaryReport()}\n`, stderr: '', exitCode: 0 }
  }

  // `node --check <file>` / `node -c <file>` — syntax check without executing
  if (args[0] === '-c' || args[0] === '--check') {
    const target = args[1]
    if (!target) return { stdout: '', stderr: 'node: --check requires a file path\n', exitCode: 1 }
    const abs = vfsPath.normalize(target.startsWith('/') ? target : `${cwd === '/' ? '' : cwd}/${target}`)
    const src = vfs.read(abs)
    if (src === null) return { stdout: '', stderr: `node: cannot open '${target}': No such file or directory\n`, exitCode: 1 }
    if (isTypeScript(abs)) {
      const transformed = await transformEntry(vfs, abs)
      if (!transformed.ok) return { stdout: '', stderr: `${transformed.errorText}\n`, exitCode: 1 }
      return { stdout: '', stderr: '', exitCode: 0 }
    }
    try {
      // Strip leading shebang and check CJS/script syntax (ESM validated via esbuild if needed)
      const cleaned = src.replace(/^#!.*\n/, '')
      if (/^\s*(?:import|export)\b/m.test(cleaned)) {
        await ensureEsbuild()
        const esbuild = await import('esbuild-wasm')
        await esbuild.transform(cleaned, { loader: 'js', sourcefile: abs })
      } else {
        // eslint-disable-next-line no-new-func
        new Function(cleaned)
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    } catch (err) {
      return { stdout: '', stderr: `SyntaxError: ${err instanceof Error ? err.message : String(err)}\n`, exitCode: 1 }
    }
  }

  // `node --test [files...]` — native Node test runner inside the V8 isolate
  if (args[0] === '--test') {
    const rest = args.slice(1).filter((a) => !a.startsWith('-'))
    const files =
      rest.length > 0
        ? rest.map((f) => vfsPath.normalize(f.startsWith('/') ? f : `${cwd === '/' ? '' : cwd}/${f}`))
        : discoverTestFiles(vfs, cwd)
    if (files.length === 0) {
      return { stdout: '', stderr: `node --test: no test files found in ${cwd}\n`, exitCode: 1 }
    }
    let stdout = ''
    let stderr = ''
    let failed = 0
    for (const file of files) {
      const res = await nodeCommand(vfs, [file], opts)
      stdout += res.stdout
      stderr += res.stderr
      if (res.exitCode !== 0) failed++
    }
    return { stdout, stderr, exitCode: failed > 0 ? 1 : 0 }
  }

  if (args[0] === '-e' || args[0] === '--eval') {
    const code = args[1]
    if (code === undefined) return { stdout: '', stderr: 'node: -e requires a script string\n', exitCode: 1 }
    // unique temp name per eval: a fixed `.cell-eval.js` races parallel
    // `node -e` invocations against each other (P1-8)
    const suffix = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const evalPath = `${opts.cwd === '/' ? '' : opts.cwd}/.cell-eval-${suffix}.js`
    vfs.write(evalPath, code)
    try {
      const result = await runNodeProcess(vfs, { entry: evalPath, argv: [], cwd: opts.cwd, env: shellEnv })
      if (result.stderr) {
        result.stderr = result.stderr
          .split('\n')
          .filter((l) => !/https?:\/\/[^/\s]+\/src\/node\/runtime-worker\.ts/.test(l))
          .join('\n')
      }
      return result
    } finally {
      if (vfs.exists(evalPath)) vfs.delete(evalPath)
    }
  }

  const entryArg = args[0]
  if (!entryArg || entryArg.startsWith('-')) {
    return {
      stdout: '',
      stderr: `node: missing entry file\nusage: node <file.js|file.ts> [args...] | node -e "code" | node -v\n`,
      exitCode: 1,
    }
  }

  let entry = vfsPath.normalize(entryArg.startsWith('/') ? entryArg : `${cwd === '/' ? '' : cwd}/${entryArg}`)
  if (!vfs.exists(entry)) {
    return {
      stdout: '',
      stderr: `node: cannot find module '${entryArg}' (looked in ${cwd})\n`,
      exitCode: 1,
    }
  }
  // directories load like real node: package.json main, else index.js
  if (vfs.isDir(entry)) {
    const manifestRaw = vfs.read(`${entry}/package.json`)
    let main: string | null = null
    if (manifestRaw !== null) {
      try {
        const manifest = JSON.parse(manifestRaw) as { main?: unknown }
        if (typeof manifest.main === 'string') main = manifest.main
      } catch {
        // ignore a broken manifest, fall through to index.js
      }
    }
    const candidates = [
      ...(main !== null ? [`${entry}/${main}`] : []),
      `${entry}/index.js`,
      `${entry}/index.json`,
    ]
    const resolved = candidates.find((candidate) => vfs.isFile(candidate))
    if (resolved === undefined) {
      return {
        stdout: '',
        stderr: `node: cannot find module '${entryArg}' (directory has no index.js)\n`,
        exitCode: 1,
      }
    }
    entry = vfsPath.normalize(resolved)
  }

  if (isTypeScript(entry)) {
    const transformed = await transformEntry(vfs, entry)
    if (!transformed.ok) {
      return { stdout: '', stderr: `${transformed.errorText}\n`, exitCode: 1 }
    }
    const result = await runNodeProcess(vfs, {
      entry: transformed.entry,
      argv: args.slice(1),
      cwd,
      env: shellEnv,
      filesOverride: transformed.emitted,
      hidePaths: transformed.hidden,
      timeoutMs: 120_000,
    })
    return result
  }

  const result = await runNodeProcess(vfs, { entry, argv: args.slice(1), cwd, env: shellEnv, timeoutMs: 120_000 })
  return result
}
