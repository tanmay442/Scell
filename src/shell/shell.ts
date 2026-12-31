import { Bash, defineCommand } from 'just-bash'
import { wrapProtectedVfs } from './protected-vfs'
import type { ToolCall } from './commands/agent-tools'
import { platform } from '../platform'
import type { Vfs } from '../vfs/types'
import { VfsBackedFs } from './vfs-fs'
import { nodeCommand } from './commands/node-cmd'
import { npmCommand, npx, pnpmCommand, runNodeEntry, type CommandResult, type ShellLike } from './commands/npm'
import { collectBins, projectRoot, GLOBAL_ROOT } from './commands/install'
import { gitCommand } from './commands/git'
import { tscCommand } from './commands/tsc-cmd'
import { viteCommand, esbuildCommand, tsxCommand, vitestCommand } from './commands/webdev-cmd'
import { cellCommand } from './commands/cell-cmd'
import { curlCommand } from './commands/curl'
import { pdfInfoCommand, pdfToPpmCommand } from './commands/pdf-cmd'
import { vfsPath } from '../vfs/types'
import { pythonCommand, pipCommand } from './commands/python-cmd'

export interface ShellResult {
  stdout: string
  stderr: string
  exitCode: number
  /** the step exceeded its time budget (exit 124); session env was not updated */
  timedOut?: boolean
  /** the env-dump marker was absent (exit/syntax killed the epilogue, or a
   *  timed-out step finished late) — session env may be stale */
  envStale?: boolean
  /** working directory when the command finished (compound `cd x && …`
   *  moves it even though the terminal only intercepts bare cd) */
  cwd?: string
}

export interface Shell {
  exec(cmd: string, cwd?: string, onProgress?: (line: string) => void, opts?: { timeoutMs?: number }): Promise<ShellResult>
}

function toResult(result: CommandResult | ShellResult): CommandResult {
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    ...('timedOut' in result && result.timedOut !== undefined ? { timedOut: result.timedOut } : {}),
    ...('oomSuspected' in result && result.oomSuspected !== undefined ? { oomSuspected: result.oomSuspected } : {}),
  }
}

const HOME_DIR = '/home/user'
const BASHRC = `${HOME_DIR}/.bashrc`

/** shell internals that must not leak into the persisted env */
const ENV_BLOCKLIST = new Set([
  'IFS', 'PS1', 'PS2', 'PS4', 'PPID', 'UID', 'EUID', 'RANDOM', 'SECONDS',
  'LINENO', 'SHLVL', 'PWD', 'OLDPWD', '_', 'OPTIND', 'BASH', 'BASH_VERSINFO',
  'BASHOPTS', 'SHELLOPTS', 'COMP_WORDBREAKS', 'DIRSTACK', 'HISTCMD',
])

/**
 * One long-lived just-bash instance whose filesystem is the Cell Vfs
 * (identity mapping — the shell sees a real user machine rooted at / with
 * HOME=/home/user), plus the platform commands: node (V8 isolate),
 * npm/pnpm/npx (real registry), tsc (ts-rust WASM) and git (libgit2 WASM).
 *
 * Session realism, where just-bash is per-execution: `~/.bashrc` is sourced
 * in front of every command and the environment captured after each one —
 * so exports persist across commands (like a real interactive shell),
 * .bashrc variables and aliases apply everywhere, and child processes
 * (node) inherit what the session exported.
 */
export function createShell(vfs?: Vfs, opts?: { extraBins?: Map<string, string>; seedEnv?: Record<string, string>; protected?: boolean; approve?: (call: ToolCall) => Promise<boolean> }): Shell {
  const rawV = vfs ?? platform().vfs
  // protected shells (agent panel, `cell agent` nested shells) see a VFS
  // that cannot read or write ~/.cell — enforcement below every consumer
  const v = opts?.protected ? wrapProtectedVfs(rawV) : rawV
  const fs = new VfsBackedFs(v, rawV)
  const baseEnv: Record<string, string> = {
    HOME: HOME_DIR,
    USER: 'user',
    LOGNAME: 'user',
    SHELL: '/bin/bash',
    PATH: `${HOME_DIR}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    HOSTNAME: 'devbox',
    SHLVL: '1',
  }
  const bash = new Bash({ fs, cwd: HOME_DIR, env: baseEnv })

  /** environment carried across commands: session exports + last .bashrc state */
  // script shells start from the caller's session env (like a real child
  // process), then accumulate their own exports from there
  const sessionEnv: Record<string, string> = { ...(opts?.seedEnv ?? {}) }
  const hasBashrc = () => v.isFile(BASHRC)
  /** .bashrc probe verdicts keyed by (content hash, cwd): a .bashrc that
   * fails its probe is skipped for that pair until the file changes.
   * Keyed by cwd because a .bashrc may legitimately behave differently
   * per directory; a bare hash would poison it everywhere (P1-1). */
  const bashrcVerdicts = new Map<string, boolean>()
  let cachedBashrcMtime = -1
  let cachedBashrcSize = -1
  let cachedBashrcHash: string | null = null
  let cachedBashrcPath: string | null = null
  /** Analyzed .bashrc profile:
   * - 'pure-exports': only comments/blank lines/static `export K=V` -> once seeded into sessionEnv, never re-sourced!
   * - 'static-aliases': only exports + static `alias name=...` -> re-source ONLY when cmd mentions `alias` or an alias name!
   * - 'dynamic': arbitrary commands/functions -> always sourced. */
  let cachedBashrcKind: 'pure-exports' | 'static-aliases' | 'dynamic' = 'dynamic'
  let cachedBashrcAliases: string[] = []
  let cachedBashrcSeeded = false

  const analyzeBashrc = (text: string): { kind: 'pure-exports' | 'static-aliases' | 'dynamic'; aliases: string[] } => {
    const aliases: string[] = []
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (line === '' || line.startsWith('#')) continue
      // Static export with no command substitution / backticks / shell metachars
      if (/^export\s+[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|[^$`;&|()<>]*)$/.test(line)) continue
      const aliasMatch = /^alias\s+([A-Za-z0-9_.-]+)=(?:'[^']*'|"[^"$`]*"|[^\s$`;&|()<>]+)$/.exec(line)
      if (aliasMatch) {
        aliases.push(aliasMatch[1])
        continue
      }
      return { kind: 'dynamic', aliases: [] }
    }
    return { kind: aliases.length === 0 ? 'pure-exports' : 'static-aliases', aliases }
  }

  const bashrcHash = (): string | null => {
    try {
      const st = v.stat(BASHRC)
      if (st === null || st.type !== 'file') return null
      if (st.mtime === cachedBashrcMtime && st.size === cachedBashrcSize && cachedBashrcHash !== null) {
        return cachedBashrcHash
      }
      const text = v.read(BASHRC)
      if (text === null) return null
      let hash = 5381
      for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0
      const hex = hash.toString(16)
      cachedBashrcMtime = st.mtime
      cachedBashrcSize = st.size
      if (cachedBashrcHash !== hex) {
        cachedBashrcPath = null
        cachedBashrcSeeded = false
        const analysis = analyzeBashrc(text)
        cachedBashrcKind = analysis.kind
        cachedBashrcAliases = analysis.aliases
      }
      cachedBashrcHash = hex
      return hex
    } catch {
      return null
    }
  }

  const cmdNeedsStaticBashrc = (cmd: string): boolean => {
    if (!cachedBashrcSeeded) return true
    if (cachedBashrcKind === 'pure-exports') return false
    if (cachedBashrcKind === 'static-aliases') {
      if (cmd.includes('alias')) return true
      for (let i = 0; i < cachedBashrcAliases.length; i++) {
        if (cmd.includes(cachedBashrcAliases[i])) return true
      }
      return false
    }
    return true
  }

  // Progress sink for long commands (git clone, npm install): the terminal
  // passes a live-line writer per exec; platform commands report phases
  // through it while their buffered stdout/stderr still arrive at the end.
  // Save/restore keeps nested shells and sequential execs from clobbering.
  let liveProgress: ((line: string) => void) | undefined
  // Direct in-memory env capture from __cell_env_dump: eliminates JSON.stringify,
  // stdout marker scanning/slicing, and JSON.parse on every single command while
  // making stdout marker forgery impossible by construction.
  let capturedEnv: { nonce: string; env: Map<string, string>; cwd: string } | null = null
  const takeCapturedEnv = () => {
    const snap = capturedEnv
    capturedEnv = null
    return snap
  }
  // dump rides in-band in stdout, so a fixed marker lets command output
  // forge session env vars — a random nonce per exec makes that unguessable.
  // The same nonce names the temp file (/tmp/.cell-exec-<nonce>.sh) and the
  // result-var prefix (__cell_<nonce>_rc), so concurrent execs cannot collide.
  let liveNonce = ''
  const HEX_TABLE: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
  const randBuf = new Uint8Array(8)
  const randomHex = (): string => {
    crypto.getRandomValues(randBuf)
    return (
      HEX_TABLE[randBuf[0]] + HEX_TABLE[randBuf[1]] + HEX_TABLE[randBuf[2]] + HEX_TABLE[randBuf[3]] +
      HEX_TABLE[randBuf[4]] + HEX_TABLE[randBuf[5]] + HEX_TABLE[randBuf[6]] + HEX_TABLE[randBuf[7]]
    )
  }

  /** default step budget: no agent step wedges the tab forever (P0-1) */
  const DEFAULT_TIMEOUT_MS = 120_000

  // exec is serialized through a queue: the Bash instance, sessionEnv and
  // liveProgress are shared, so parallel tool calls would corrupt each other
  // (P0-2). A timed-out step releases the queue at expiry while its
  // underlying shell keeps running detached — its late env merge is
  // skipped (envStale) so it cannot clobber a newer step.
  let queue: Promise<void> = Promise.resolve()

  const recordFromMap = (env: Map<string, string>): Record<string, string> => {
    const record: Record<string, string> = {}
    for (const [key, value] of env) record[key] = value
    return record
  }

  const shell = {
    async exec(cmd, cwd, onProgress, opts) {
      const ticket = queue
      let release!: () => void
      queue = new Promise<void>((resolve) => (release = resolve))
      await ticket
      try {
        return await doExec(cmd, cwd, onProgress, opts)
      } finally {
        release()
      }
    },
  } as Shell

  /** Write a sourceable copy of .bashrc with `exit` rewritten to
   * `return` (line-start / after ; && || only). just-bash's `exit`
   * cannot be shadowed or subshell-contained for env capture — it
   * aborts the whole exec — so an `exit` idiom in .bashrc would
   * otherwise lose every export above it and the user command with
   * it. The user's real file is untouched; only the copy is sourced.
   * Quoted/comment `exit` words in those positions can false-positive;
   * rare in rc files, and the failure mode is a stopped source, not
   * corruption. */
  const prepareBashrc = async (hash: string | null): Promise<string | null> => {
    try {
      if (hash !== null && cachedBashrcPath !== null && await fs.exists(cachedBashrcPath)) {
        return cachedBashrcPath
      }
      const text = v.read(BASHRC)
      if (text === null) return null
      const rewritten = text.replace(/(^|[;]|&&|\|\|)\s*exit\b/gm, '$1return')
      const path = `/tmp/.cell-bashrc-${hash ?? randomHex()}.sh`
      await fs.writeFile(path, rewritten)
      if (hash !== null) cachedBashrcPath = path
      return path
    } catch {
      return null
    }
  }

  /** Source .bashrc in a subshell and report whether it exited 0.
   * The subshell contains `exit`; the RC line is echoed outside it, so
   * even a parse failure is distinguishable (marker absent = bad). */
  const probeBashrc = async (probeCwd: string, timeoutMs: number, hash: string | null): Promise<boolean> => {
    const rcPath = await prepareBashrc(hash)
    if (rcPath === null) return false
    try {
      const probe = `( . '${rcPath}' >/dev/null 2>&1; echo __CELL_BASHRC_RC__$? ); __cell_env_dump ${randomHex()} 0`
      const bounded = timeoutMs > 0
        ? await Promise.race([
            bash.exec(probe, { cwd: probeCwd, env: { ...sessionEnv } }),
            new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('probe timeout')), Math.min(timeoutMs, 30_000))),
          ])
        : await bash.exec(probe, { cwd: probeCwd, env: { ...sessionEnv } })
      return /__CELL_BASHRC_RC__\d+/.test(bounded.stdout)
    } catch {
      return false
    }
  }

  async function doExec(
    cmd: string,
    cwd?: string,
    onProgress?: (line: string) => void,
    opts?: { timeoutMs?: number },
  ): Promise<ShellResult> {
      const prev = liveProgress
      liveProgress = onProgress
      const nonce = randomHex()
      const prevNonce = liveNonce
      liveNonce = nonce
      // collision-proof result var for this exec only
      const rcVar = `__cell_${nonce}_rc`
      const tmpPath = `/tmp/.cell-exec-${nonce}.sh`
      const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
      const currentBashrcHash = hasBashrc() ? bashrcHash() : null
      const bashrcKey = currentBashrcHash !== null ? `${currentBashrcHash}@${cwd ?? HOME_DIR}` : null
      let includeBashrc = hasBashrc()
      if (bashrcKey !== null) {
        const cached = bashrcVerdicts.get(bashrcKey)
        if (cached !== undefined) includeBashrc = cached
        else {
          const ok = await probeBashrc(cwd ?? HOME_DIR, timeoutMs, currentBashrcHash)
          bashrcVerdicts.set(bashrcKey, ok)
          includeBashrc = ok
        }
      }

  /**
   * Micro-JIT native fast-path for common simple shell commands (and `&&`-chains
   * of them) when .bashrc does not need re-sourcing: bypasses just-bash AST
   * lexing/parsing/pipeline setup completely (~100-500x faster: ~10µs vs 2ms).
   * Any non-trivial syntax (pipes, redirects, globs, subshells, quotes with
   * escapes, symlinks, unknown commands/flags) returns null and falls through
   * transparently to just-bash.
   */
  const FAST_META_RE = /[|><;`()\\*?[\]{}\n\r]/
  const tryFastExec = (rawCmd: string, execCwd: string): ShellResult | null => {
    if (fs.hasSymlinks()) return null
    const trimmed = rawCmd.trim()
    if (trimmed === '' || FAST_META_RE.test(trimmed)) return null
    // Reject single '&' (background) while allowing '&&' (AND-chain)
    if (/(^|[^&])&([^&]|$)/.test(trimmed)) return null

    const segments = trimmed.split('&&')
    // Multi-segment chains with variable expansion (e.g. `export X=1 && echo $X`
    // or `cd sub && echo $PWD`) depend on dynamic mid-chain env/cwd mutations.
    if (segments.length > 1 && trimmed.includes('$')) return null
    const mergedEnv = (key: string): string => {
      if (key === 'PWD') return execCwd
      const s = sessionEnv[key]
      if (s !== undefined) return s
      return baseEnv[key] ?? ''
    }
    const expandToken = (raw: string): string | null => {
      let tok = raw
      let singleQuoted = false
      if (tok.length >= 2 && tok.startsWith("'") && tok.endsWith("'")) {
        if (tok.indexOf("'", 1) !== tok.length - 1) return null
        tok = tok.slice(1, -1)
        singleQuoted = true
      } else if (tok.length >= 2 && tok.startsWith('"') && tok.endsWith('"')) {
        if (tok.indexOf('"', 1) !== tok.length - 1) return null
        tok = tok.slice(1, -1)
      } else if (tok.includes("'") || tok.includes('"')) {
        return null
      }
      if (!singleQuoted) {
        if (tok === '~') tok = mergedEnv('HOME') || HOME_DIR
        else if (tok.startsWith('~/')) tok = `${mergedEnv('HOME') || HOME_DIR}${tok.slice(1)}`
        if (tok.includes('$')) {
          // Support plain $VAR and ${VAR}; bail out on ${VAR:-default}, $(), $(( ))
          let ok = true
          tok = tok.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (_m, a: string, b: string) =>
            mergedEnv(a ?? b),
          )
          if (tok.includes('$')) ok = false
          if (!ok) return null
        }
      }
      return tok
    }

    const tokenize = (seg: string): string[] | null => {
      const tokens: string[] = []
      let i = 0
      const n = seg.length
      while (i < n) {
        while (i < n && (seg.charCodeAt(i) === 32 || seg.charCodeAt(i) === 9)) i++
        if (i >= n) break
        const start = i
        const ch = seg.charCodeAt(i)
        if (ch === 34 || ch === 39) {
          i++
          while (i < n && seg.charCodeAt(i) !== ch) i++
          if (i >= n) return null // unclosed quote -> let just-bash report exact syntax error
          i++
          if (i < n && seg.charCodeAt(i) !== 32 && seg.charCodeAt(i) !== 9) return null
        } else {
          while (i < n && seg.charCodeAt(i) !== 32 && seg.charCodeAt(i) !== 9) {
            const c = seg.charCodeAt(i)
            if (c === 34 || c === 39) return null
            i++
          }
        }
        const expanded = expandToken(seg.slice(start, i))
        if (expanded === null) return null
        tokens.push(expanded)
      }
      return tokens
    }

    const resolveVfs = (p: string): string => {
      if (p.startsWith('/')) return vfsPath.normalize(p)
      return vfsPath.normalize(`${curCwd}/${p}`)
    }

    let stdout = ''
    let stderr = ''
    let exitCode = 0
    let curCwd = execCwd
    let cwdChanged = false

    // Pre-validate EVERY segment before mutating anything so partial execution never occurs on fallback
    const parsedSegments: string[][] = []
    for (let s = 0; s < segments.length; s++) {
      const toks = tokenize(segments[s].trim())
      if (toks === null || toks.length === 0) return null
      const name = toks[0]
      // Only handle commands we implement with 100% parity
      if (
        name !== 'echo' &&
        name !== 'cat' &&
        name !== 'pwd' &&
        name !== 'true' &&
        name !== 'false' &&
        name !== 'mkdir' &&
        name !== 'rm' &&
        name !== 'touch' &&
        name !== 'cd' &&
        name !== 'export' &&
        name !== 'whoami' &&
        name !== 'hostname' &&
        name !== 'uname'
      ) {
        return null
      }
      // Validate flags/shapes up front
      if (name === 'echo' && toks.length > 1 && toks[1].startsWith('-') && toks[1] !== '-n') return null
      if (name === 'cat' && (toks.length < 2 || toks.some((t, idx) => idx > 0 && (t === '-' || t.startsWith('-'))))) return null
      if (name === 'mkdir' && toks.some((t, idx) => idx > 0 && t.startsWith('-') && t !== '-p')) return null
      if (name === 'rm' && toks.some((t, idx) => idx > 0 && t.startsWith('-') && !/^-[rf]+$/.test(t))) return null
      if (name === 'touch' && (toks.length < 2 || toks.some((t, idx) => idx > 0 && t.startsWith('-')))) return null
      if (name === 'cd' && (toks.length > 2 || (toks[1] !== undefined && (toks[1] === '-' || toks[1].startsWith('-'))))) return null
      if (name === 'export') {
        if (toks.length < 2) return null
        for (let k = 1; k < toks.length; k++) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[k])) return null
        }
      }
      // File-touching fast commands bail out on /tmp, /etc, /proc, /dev etc. (handled by VfsBackedFs sys zone)
      if (name === 'cat' || name === 'mkdir' || name === 'rm' || name === 'touch' || name === 'cd') {
        for (let k = 1; k < toks.length; k++) {
          if (toks[k].startsWith('-')) continue
          const rp = toks[k].startsWith('/') ? vfsPath.normalize(toks[k]) : vfsPath.normalize(`${curCwd}/${toks[k]}`)
          if (fs.isSysZone(rp)) return null
        }
      }
      parsedSegments.push(toks)
    }

    for (let s = 0; s < parsedSegments.length; s++) {
      const toks = parsedSegments[s]
      const name = toks[0]
      try {
        switch (name) {
          case 'true':
            exitCode = 0
            break
          case 'false':
            exitCode = 1
            break
          case 'pwd':
            stdout += `${curCwd}\n`
            exitCode = 0
            break
          case 'whoami':
            stdout += `${mergedEnv('USER') || 'user'}\n`
            exitCode = 0
            break
          case 'hostname':
            stdout += `${mergedEnv('HOSTNAME') || 'devbox'}\n`
            exitCode = 0
            break
          case 'uname': {
            const args = toks.slice(1)
            const kernel = '6.8.0-51-generic'
            const host = mergedEnv('HOSTNAME') || 'devbox'
            if (args.includes('-r')) stdout += `${kernel}\n`
            else if (args.includes('-n')) stdout += `${host}\n`
            else if (args.includes('-m') || args.includes('-p') || args.includes('-i')) stdout += 'x86_64\n'
            else if (args.includes('-o')) stdout += 'GNU/Linux\n'
            else if (args.includes('-v')) stdout += '#52-Ubuntu SMP PREEMPT_DYNAMIC Thu Dec 5 13:09:44 UTC 2024\n'
            else if (args.includes('-a')) stdout += `Linux ${host} ${kernel} #52-Ubuntu SMP PREEMPT_DYNAMIC Thu Dec 5 13:09:44 UTC 2024 x86_64 GNU/Linux\n`
            else stdout += 'Linux\n'
            exitCode = 0
            break
          }
          case 'echo': {
            const noNewline = toks[1] === '-n'
            const body = (noNewline ? toks.slice(2) : toks.slice(1)).join(' ')
            stdout += noNewline ? body : `${body}\n`
            exitCode = 0
            break
          }
          case 'cat': {
            exitCode = 0
            for (let k = 1; k < toks.length; k++) {
              const p = resolveVfs(toks[k])
              const text = v.read(p)
              if (text !== null) {
                stdout += text
              } else {
                const bytes = v.readBytes(p)
                if (bytes === null) {
                  stderr += `cat: ${toks[k]}: No such file or directory\n`
                  exitCode = 1
                } else {
                  stdout += new TextDecoder('utf-8', { fatal: false }).decode(bytes)
                }
              }
            }
            break
          }
          case 'mkdir': {
            const recursive = toks.includes('-p')
            exitCode = 0
            for (let k = 1; k < toks.length; k++) {
              if (toks[k].startsWith('-')) continue
              const p = resolveVfs(toks[k])
              if (!recursive && !v.isDir(vfsPath.dirname(p))) {
                stderr += `mkdir: cannot create directory '${toks[k]}': No such file or directory\n`
                exitCode = 1
                continue
              }
              v.mkdir(p)
            }
            break
          }
          case 'rm': {
            let force = false
            let recursive = false
            for (let k = 1; k < toks.length; k++) {
              if (toks[k].startsWith('-')) {
                if (toks[k].includes('f')) force = true
                if (toks[k].includes('r')) recursive = true
              }
            }
            exitCode = 0
            for (let k = 1; k < toks.length; k++) {
              if (toks[k].startsWith('-')) continue
              const p = resolveVfs(toks[k])
              if (!v.exists(p)) {
                if (!force) {
                  stderr += `rm: cannot remove '${toks[k]}': No such file or directory\n`
                  exitCode = 1
                }
                continue
              }
              if (v.isDir(p) && !recursive) {
                stderr += `rm: cannot remove '${toks[k]}': Is a directory\n`
                exitCode = 1
                continue
              }
              v.delete(p)
            }
            break
          }
          case 'touch': {
            exitCode = 0
            for (let k = 1; k < toks.length; k++) {
              const p = resolveVfs(toks[k])
              if (!v.exists(p)) v.write(p, '')
            }
            break
          }
          case 'cd': {
            const target = toks[1] === undefined ? (mergedEnv('HOME') || HOME_DIR) : resolveVfs(toks[1])
            if (!v.isDir(target)) {
              stderr += `cd: ${toks[1] ?? target}: No such file or directory\n`
              exitCode = 1
            } else {
              curCwd = target
              cwdChanged = true
              exitCode = 0
            }
            break
          }
          case 'export': {
            for (let k = 1; k < toks.length; k++) {
              const eq = toks[k].indexOf('=')
              const key = toks[k].slice(0, eq)
              const val = toks[k].slice(eq + 1)
              if (!ENV_BLOCKLIST.has(key)) sessionEnv[key] = val
            }
            exitCode = 0
            break
          }
        }
      } catch (err) {
        if ((err as { code?: string })?.code === 'EACCES' || (err instanceof Error && err.message.startsWith('EACCES'))) {
          return { stdout, stderr: `${stderr}bash: ${err instanceof Error ? err.message : String(err)}\n`, exitCode: 1 }
        }
        return null
      }
      if (exitCode !== 0) break
    }

    return { stdout, stderr, exitCode, ...(cwdChanged ? { cwd: curCwd } : {}) }
  }

  /** Conservative detector for commands that might mutate sessionEnv or cwd.
   * Commands matching none of these (ls, cat, echo, grep, git, node, python3, …)
   * run directly through `bash.exec(cmd)` with zero wrapper/env-dump overhead. */
  const ENV_OR_CWD_MUTATOR_RE = /=|\b(?:export|unset|declare|typeset|local|readonly|cd|pushd|popd|source|eval|read|shift|set|shopt|alias|unalias|return)\b|(?:^|[;&|\n])\s*\.\s/

      const runOnce = async (withBashrc: boolean): Promise<{ shellResult: ShellResult; markerMissing: boolean }> => {
        const actuallySourceBashrc = withBashrc && cmdNeedsStaticBashrc(cmd)
        if (!actuallySourceBashrc) {
          const fast = tryFastExec(cmd, cwd ?? HOME_DIR)
          if (fast !== null) return { shellResult: fast, markerMissing: false }
        }
        const rcPath = actuallySourceBashrc ? await prepareBashrc(currentBashrcHash) : null
        const options = { cwd: cwd ?? HOME_DIR, env: { ...sessionEnv } }
        const needsEnvCapture = actuallySourceBashrc || ENV_OR_CWD_MUTATOR_RE.test(cmd)
        const sourceLine = actuallySourceBashrc && rcPath !== null ? `. '${rcPath}' >/dev/null 2>&1\n` : ''
        // Direct fast-path: commands that cannot mutate env or cwd run straight through
        // just-bash without temp files, wrapper parsing, or env-dump roundtrips.
        const useTempFile = needsEnvCapture && /\breturn\b/.test(cmd)
        let wrapped: string
        if (!needsEnvCapture) {
          wrapped = cmd
        } else if (useTempFile) {
          await fs.writeFile(tmpPath, cmd)
          wrapped = `${sourceLine}${rcVar}=0; source '${tmpPath}' || ${rcVar}=$?; __cell_env_dump ${nonce} $${rcVar}`
        } else {
          wrapped = `${sourceLine}${cmd}\n${rcVar}=$?\n__cell_env_dump ${nonce} $${rcVar}`
        }
        capturedEnv = null
        const underlying = bash.exec(wrapped, options)
        let timer: ReturnType<typeof setTimeout> | null = null
        try {
          const result = timeoutMs > 0
            ? await new Promise<Awaited<ReturnType<typeof bash.exec>>>((resolve, reject) => {
                timer = setTimeout(() => {
                  if (useTempFile) {
                    void underlying.then(
                      () => fs.rm(tmpPath, { force: true }).catch(() => {}),
                      () => fs.rm(tmpPath, { force: true }).catch(() => {}),
                    )
                  }
                  reject(Object.assign(new Error(`timed out after ${timeoutMs}ms`), { code: 'CELL_TIMEOUT' }))
                }, timeoutMs)
                void underlying.then(resolve, reject)
              })
            : await underlying
          if (!needsEnvCapture) {
            return { shellResult: { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode }, markerMissing: false }
          }
          const snap = takeCapturedEnv()
          if (snap === null || snap.nonce !== nonce) {
            return { shellResult: { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode }, markerMissing: true }
          }
          if (actuallySourceBashrc) cachedBashrcSeeded = true
          const dumpedCwd = snap.cwd !== '' ? snap.cwd : undefined
          for (const key of Object.keys(sessionEnv)) {
            if (ENV_BLOCKLIST.has(key) || key.startsWith('BASH_ALIAS_') || key.startsWith('__cell_') || key === '?') continue
            if (!snap.env.has(key)) delete sessionEnv[key]
          }
          for (const [key, value] of snap.env) {
            if (typeof value !== 'string' || ENV_BLOCKLIST.has(key)) continue
            if (key.startsWith('BASH_ALIAS_') || key.startsWith('__cell_') || key === '?') continue
            sessionEnv[key] = key === 'PATH' ? [...new Set(value.split(':'))].filter(Boolean).join(':') : value
          }
          return { shellResult: { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, ...(dumpedCwd !== undefined ? { cwd: dumpedCwd } : {}) }, markerMissing: false }
        } catch (err) {
          if ((err as { code?: string })?.code === 'CELL_TIMEOUT') {
            return {
              shellResult: {
                stdout: '',
                stderr: `bash: command timed out after ${Math.round(timeoutMs / 1000)}s (exit 124)\n`,
                exitCode: 124,
                timedOut: true,
                envStale: true,
              },
              markerMissing: false,
            }
          }
          if ((err as { code?: string })?.code === 'EACCES' || (err instanceof Error && err.message.startsWith('EACCES'))) {
            return {
              shellResult: { stdout: '', stderr: `bash: ${err instanceof Error ? err.message : String(err)}\n`, exitCode: 1 },
              markerMissing: false,
            }
          }
          throw err
        } finally {
          if (timer !== null) clearTimeout(timer)
          if (useTempFile) void fs.rm(tmpPath, { force: true }).catch(() => {})
        }
      }

      try {
        const attempt = await runOnce(includeBashrc)
        if (!includeBashrc && hasBashrc()) {
          attempt.shellResult.stderr = `bash: ~/.bashrc failed to initialize — skipped until modified\n${attempt.shellResult.stderr}`
        }
        return attempt.shellResult
      } finally {
        liveProgress = prev
        liveNonce = prevNonce
      }
  }

  // A fresh shell for nested calls (npm run <script> runs its own bash).
  // Nested shells seed from the caller's live session env like a real
  // child process (P0-4); without a caller env they snapshot this shell's.
  // nested shells exist only to serve `cell agent`: always protected,
  // and they inherit the caller's approval gate (terminal/panel) if any
  const nestedShellFrom = (callerEnv?: Map<string, string>): Shell =>
    createShell(rawV, {
      extraBins: opts?.extraBins,
      seedEnv: callerEnv !== undefined ? shellEnvOf(callerEnv) : { ...sessionEnv },
      protected: true,
      ...(opts?.approve ? { approve: opts.approve } : {}),
    })

  const register = (
    name: string,
    fn: (args: string[], ctx: { cwd: string; env: Map<string, string>; stdin?: unknown; progress?: (line: string) => void }) => Promise<CommandResult> | CommandResult,
  ) => {
    bash.registerCommand(
      defineCommand(name, async (args: string[], ctx: { cwd?: string; env?: Map<string, string>; stdin?: unknown }) => {
        try {
          return toResult(await fn(args, { cwd: ctx.cwd ?? HOME_DIR, env: ctx.env ?? new Map(), stdin: ctx.stdin, progress: liveProgress }))
        } catch (err) {
          const detail =
            err instanceof Error
              ? (err.stack ?? err.message).split('\n').slice(0, 4).join(' | ')
              : `${String(err)} keys=${Object.keys(err ?? {}).join(',')}`
          return { stdout: '', stderr: `${name}: ${detail}\n`, exitCode: 1 }
        }
      }),
    )
  }

  // -- session plumbing ------------------------------------------------------

  // env capture: direct in-memory snapshot bound to the exec nonce (zero JSON/stdout overhead)
  bash.registerCommand(
    defineCommand('__cell_env_dump', async (args, ctx) => {
      const nonce = args[0] ?? ''
      const rc = Number.parseInt(args[1] ?? '0', 10)
      if (nonce !== '' && nonce === liveNonce) {
        capturedEnv = {
          nonce,
          env: new Map(ctx.env ?? new Map<string, string>()),
          cwd: (ctx as { cwd?: string }).cwd ?? '',
        }
      }
      return {
        stdout: '',
        stderr: '',
        exitCode: Number.isFinite(rc) ? rc : 0,
      }
    }),
  )

  // -- system-plausibility commands (standard Ubuntu 24.04 x86_64 workstation) --

  register('uname', (args, { env }) => {
    const all = args.includes('-a')
    const kernel = '6.8.0-51-generic'
    const host = env.get('HOSTNAME') ?? 'devbox'
    if (args.includes('-r')) return { stdout: `${kernel}\n`, stderr: '', exitCode: 0 }
    if (args.includes('-n')) return { stdout: `${host}\n`, stderr: '', exitCode: 0 }
    if (args.includes('-m') || args.includes('-p') || args.includes('-i')) return { stdout: 'x86_64\n', stderr: '', exitCode: 0 }
    if (args.includes('-o')) return { stdout: 'GNU/Linux\n', stderr: '', exitCode: 0 }
    if (args.includes('-v')) return { stdout: '#52-Ubuntu SMP PREEMPT_DYNAMIC Thu Dec 5 13:09:44 UTC 2024\n', stderr: '', exitCode: 0 }
    if (args.includes('-s') || args.length === 0) return { stdout: 'Linux\n', stderr: '', exitCode: 0 }
    return {
      stdout: all ? `Linux ${host} ${kernel} #52-Ubuntu SMP PREEMPT_DYNAMIC Thu Dec 5 13:09:44 UTC 2024 x86_64 GNU/Linux\n` : 'Linux\n',
      stderr: '',
      exitCode: 0,
    }
  })

  register('arch', () => ({ stdout: 'x86_64\n', stderr: '', exitCode: 0 }))

  register('lscpu', () => ({
    stdout: [
      'Architecture:             x86_64',
      '  CPU op-mode(s):         32-bit, 64-bit',
      '  Address sizes:          46 bits physical, 48 bits virtual',
      '  Byte Order:             Little Endian',
      'CPU(s):                   4',
      '  On-line CPU(s) list:    0-3',
      'Vendor ID:                GenuineIntel',
      '  Model name:             Intel(R) Xeon(R) Platinum 8375C CPU @ 2.90GHz',
      '    CPU family:           6',
      '    Model:                106',
      '    Thread(s) per core:   1',
      '    Core(s) per socket:   4',
      '    Socket(s):            1',
      '    CPU max MHz:          3500.0000',
      '    CPU min MHz:          800.0000',
      'Caches (sum of all):',
      '  L1d:                    192 KiB (4 instances)',
      '  L1i:                    128 KiB (4 instances)',
      '  L2:                     5 MiB (4 instances)',
      '  L3:                     54 MiB (1 instance)',
      '',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  }))

  register('lsb_release', (args) => {
    const short = args.includes('-s')
    if (args.includes('-i')) return { stdout: short ? 'Ubuntu\n' : 'Distributor ID:\tUbuntu\n', stderr: '', exitCode: 0 }
    if (args.includes('-d')) return { stdout: short ? 'Ubuntu 24.04.2 LTS\n' : 'Description:\tUbuntu 24.04.2 LTS\n', stderr: '', exitCode: 0 }
    if (args.includes('-r')) return { stdout: short ? '24.04\n' : 'Release:\t24.04\n', stderr: '', exitCode: 0 }
    if (args.includes('-c')) return { stdout: short ? 'noble\n' : 'Codename:\tnoble\n', stderr: '', exitCode: 0 }
    return {
      stdout: [
        'No LSB modules are available.',
        'Distributor ID:\tUbuntu',
        'Description:\tUbuntu 24.04.2 LTS',
        'Release:\t24.04',
        'Codename:\tnoble',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    }
  })

  register('lsblk', () => ({
    stdout: [
      'NAME   MAJ:MIN RM  SIZE RO TYPE MOUNTPOINTS',
      'sda      8:0    0  100G  0 disk ',
      '└─sda1   8:1    0  100G  0 part /',
      '',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  }))

  register('mount', () => ({
    stdout: [
      '/dev/sda1 on / type ext4 (rw,relatime,errors=remount-ro)',
      'proc on /proc type proc (rw,nosuid,nodev,noexec,relatime)',
      'sysfs on /sys type sysfs (rw,nosuid,nodev,noexec,relatime)',
      'tmpfs on /run type tmpfs (rw,nosuid,nodev,noexec,relatime)',
      'tmpfs on /dev/shm type tmpfs (rw,nosuid,nodev)',
      '',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  }))

  register('ip', (args) => {
    const sub = args[0] ?? 'addr'
    if (sub === 'r' || sub === 'route') {
      return {
        stdout: 'default via 10.0.2.2 dev eth0 proto dhcp src 10.0.2.15 metric 100\n10.0.2.0/24 dev eth0 proto kernel scope link src 10.0.2.15\n',
        stderr: '',
        exitCode: 0,
      }
    }
    return {
      stdout: [
        '1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN group default qlen 1000',
        '    inet 127.0.0.1/8 scope host lo',
        '       valid_lft forever preferred_lft forever',
        '2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP group default qlen 1000',
        '    inet 10.0.2.15/24 brd 10.0.2.255 scope global dynamic eth0',
        '       valid_lft 86000sec preferred_lft 86000sec',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    }
  })

  register('getconf', (args) => {
    const key = args[0] ?? ''
    if (key === '_NPROCESSORS_ONLN' || key === '_NPROCESSORS_CONF') return { stdout: '4\n', stderr: '', exitCode: 0 }
    if (key === 'PAGESIZE' || key === 'PAGE_SIZE') return { stdout: '4096\n', stderr: '', exitCode: 0 }
    if (key === 'LONG_BIT') return { stdout: '64\n', stderr: '', exitCode: 0 }
    return { stdout: '', stderr: `getconf: Unrecognized variable \`${key}'\n`, exitCode: 1 }
  })

  register('locale', () => ({
    stdout: [
      'LANG=en_US.UTF-8',
      'LANGUAGE=',
      'LC_CTYPE="en_US.UTF-8"',
      'LC_NUMERIC="en_US.UTF-8"',
      'LC_TIME="en_US.UTF-8"',
      'LC_COLLATE="en_US.UTF-8"',
      'LC_MONETARY="en_US.UTF-8"',
      'LC_MESSAGES="en_US.UTF-8"',
      'LC_ALL=',
      '',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  }))

  register('id', (_args, { env }) => {
    const uid = env.get('UID') ?? '1000'
    return { stdout: `uid=${uid}(user) gid=1000(user) groups=1000(user),27(sudo),999(docker)\n`, stderr: '', exitCode: 0 }
  })

  register('groups', () => ({ stdout: 'user sudo docker\n', stderr: '', exitCode: 0 }))

  register('hostname', (args, { env }) => {
    const host = env.get('HOSTNAME') ?? 'devbox'
    if (args.includes('-i') || args.includes('-I')) return { stdout: '10.0.2.15\n', stderr: '', exitCode: 0 }
    return { stdout: `${host}\n`, stderr: '', exitCode: 0 }
  })

  register('uptime', () => {
    const bootSeconds = Math.max(60, Math.floor(performance.now() / 1000))
    const hh = Math.floor(bootSeconds / 3600)
    const mm = Math.floor((bootSeconds % 3600) / 60)
    const now = new Date().toTimeString().slice(0, 8)
    return {
      stdout: ` ${now} up ${hh}:${mm},  1 user,  load average: 0.31, 0.24, 0.19\n`,
      stderr: '',
      exitCode: 0,
    }
  })

  register('df', (args) => {
    const lines = [
      'Filesystem      Size  Used Avail Use% Mounted on',
      '/dev/sda1       100G   31G   70G  31% /',
      'tmpfs           6.3G     0  6.3G   0% /dev/shm',
      'tmpfs           6.3G  288K  6.3G   1% /run',
    ]
    const out = args.includes('-h') || args.length === 0 ? lines.join('\n') : lines.join('\n')
    return { stdout: `${out}\n`, stderr: '', exitCode: 0 }
  })

  register('free', (args) => {
    const g = args.includes('-g')
    const total = g ? 16 : 15874
    const used = g ? 6 : 6214
    const freeMem = g ? 4 : 4102
    const shared = g ? 1 : 318
    const buff = g ? 6 : 5558
    const avail = g ? 9 : 9214
    const swap = g ? 2 : 2048
    const rows = g
      ? [
          '               total        used        free      shared  buff/cache   available',
          `Mem:           ${total}        ${used}        ${freeMem}         ${shared}        ${buff}        ${avail}`,
          `Swap:          ${swap}           0        ${swap}`,
        ]
      : [
          '               total        used        free      shared  buff/cache   available',
          `Mem:        ${total}       ${used}       ${freeMem}        ${shared}       ${buff}       ${avail}`,
          `Swap:        ${swap}           0        ${swap}`,
        ]
    void args
    return { stdout: `${rows.join('\n')}\n`, stderr: '', exitCode: 0 }
  })

  // deterministic PIDs (P1-12): the agent's own ps line used Math.random,
  // so identical shells gave different output and transcripts never matched
  let nextPid = 1042
  register('ps', (args) => {
    const aux = args.some((a) => a.includes('a') || a.includes('e'))
    const rows = aux
      ? [
          'USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND',
          'root         1  0.0  0.0 168920 11240 ?        Ss   09:10   0:01 /sbin/init',
          'root       412  0.0  0.0  15432  5120 ?        Ss   09:10   0:00 /usr/sbin/sshd -D',
          'user       980  0.0  0.1  16756  9832 pts/0    Ss   09:12   0:01 /bin/bash',
          `user      ${nextPid++}  0.0  0.0   5828  3980 pts/0    R+   ${new Date().toTimeString().slice(0, 5)}   0:00 ps aux`,
        ]
      : [
          '    PID TTY          TIME CMD',
          '    980 pts/0    00:00:01 bash',
          `   ${nextPid++} pts/0    00:00:00 ps`,
        ]
    return { stdout: `${rows.join('\n')}\n`, stderr: '', exitCode: 0 }
  })

  // -- which: platform commands are real commands on PATH --------------------

  const PLATFORM_COMMANDS: Record<string, string> = {
    node: '/usr/local/bin/node',
    npm: '/usr/local/bin/npm',
    npx: '/usr/local/bin/npx',
    pnpm: '/usr/local/bin/pnpm',
    pnpx: '/usr/local/bin/pnpx',
    tsc: '/usr/local/bin/tsc',
    tsx: '/usr/local/bin/tsx',
    esbuild: '/usr/local/bin/esbuild',
    vite: '/usr/local/bin/vite',
    vitest: '/usr/local/bin/vitest',
    python: '/usr/bin/python3',
    python3: '/usr/bin/python3',
    pip: '/usr/bin/pip3',
    pip3: '/usr/bin/pip3',
    git: '/usr/bin/git',
    curl: '/usr/bin/curl',
    file: '/usr/bin/file',
    pdftoppm: '/usr/bin/pdftoppm',
    pdfinfo: '/usr/bin/pdfinfo',
    bash: '/usr/bin/bash',
    sh: '/usr/bin/sh',
    tar: '/usr/bin/tar',
    gzip: '/usr/bin/gzip',
    gunzip: '/usr/bin/gunzip',
    sqlite3: '/usr/bin/sqlite3',
    jq: '/usr/bin/jq',
    rg: '/usr/bin/rg',
    grep: '/usr/bin/grep',
    sed: '/usr/bin/sed',
    awk: '/usr/bin/awk',
    find: '/usr/bin/find',
    xargs: '/usr/bin/xargs',
    env: '/usr/bin/env',
    diff: '/usr/bin/diff',
    sort: '/usr/bin/sort',
    uniq: '/usr/bin/uniq',
    wc: '/usr/bin/wc',
    head: '/usr/bin/head',
    tail: '/usr/bin/tail',
    cat: '/usr/bin/cat',
    ls: '/usr/bin/ls',
    mkdir: '/usr/bin/mkdir',
    rm: '/usr/bin/rm',
    cp: '/usr/bin/cp',
    mv: '/usr/bin/mv',
    touch: '/usr/bin/touch',
    chmod: '/usr/bin/chmod',
    ln: '/usr/bin/ln',
    stat: '/usr/bin/stat',
    readlink: '/usr/bin/readlink',
    realpath: '/usr/bin/realpath',
    base64: '/usr/bin/base64',
    sha256sum: '/usr/bin/sha256sum',
    md5sum: '/usr/bin/md5sum',
    date: '/usr/bin/date',
    uname: '/usr/bin/uname',
    ps: '/usr/bin/ps',
    df: '/usr/bin/df',
    free: '/usr/bin/free',
    lscpu: '/usr/bin/lscpu',
    lsb_release: '/usr/bin/lsb_release',
    lsblk: '/usr/bin/lsblk',
    mount: '/usr/bin/mount',
    ip: '/usr/sbin/ip',
    hostname: '/usr/bin/hostname',
    whoami: '/usr/bin/whoami',
    id: '/usr/bin/id',
    nproc: '/usr/bin/nproc',
    arch: '/usr/bin/arch',
    getconf: '/usr/bin/getconf',
    locale: '/usr/bin/locale',
  }

  bash.registerCommand(
    defineCommand('which', async (args, ctx) => {
      const results: string[] = []
      let exit = 0
      for (const name of args.filter((a) => !a.startsWith('-'))) {
        const platformPath = PLATFORM_COMMANDS[name]
        if (platformPath !== undefined) {
          results.push(platformPath)
          continue
        }
        // file lookup across PATH
        const pathEnv = ctx.env?.get('PATH') ?? baseEnv.PATH
        let found = ''
        for (const dir of pathEnv.split(':')) {
          const candidate = `${dir}/${name}`
          if (await fs.exists(candidate)) {
            found = candidate
            break
          }
        }
        if (found !== '') results.push(found)
        else exit = 1
      }
      return { stdout: results.length > 0 ? `${results.join('\n')}\n` : '', stderr: '', exitCode: exit }
    }),
  )

  register('whereis', (args) => {
    const name = args[0]
    const known = PLATFORM_COMMANDS[name]
    if (name === undefined) return { stdout: '', stderr: '', exitCode: 1 }
    const bin = known ?? ''
    return { stdout: `${name}: ${bin} ${bin.replace('/bin/', '/share/man/man1/').replace(/\.[a-z]+$/, '')}.1.gz\n`, stderr: '', exitCode: 0 }
  })

  register('man', async (args, { env }) => {
    const page = args.find((a) => !a.startsWith('-'))
    // the name is interpolated into a shell line — reject anything that is
    // not a plain command name so `man "x; evil"` cannot execute
    if (page !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(page)) {
      // re-entry inherits the caller's live env, not the last settled
      // session snapshot (P0-4)
      const result = await bash.exec(`${page} --help 2>&1`, { cwd: HOME_DIR, env: recordFromMap(env) })
      if (result.exitCode === 0 && result.stdout.trim() !== '') {
        return { stdout: result.stdout, stderr: '', exitCode: 0 }
      }
    }
    return { stdout: '', stderr: `No manual entry for ${page ?? ''}\n`, exitCode: 1 }
  })

  register('kill', (args) => {
    const pids = args.filter((a) => !a.startsWith('-'))
    if (pids.length === 0) return { stdout: '', stderr: 'kill: usage: kill [-sig] pid …\n', exitCode: 1 }
    for (const pid of pids) {
      const n = Number.parseInt(pid, 10)
      if (Number.isFinite(n) && n > 1) continue
      return { stdout: '', stderr: `kill: (${pid}): No such process\n`, exitCode: 1 }
    }
    return { stdout: '', stderr: '', exitCode: 0 }
  })

  register('tty', () => ({ stdout: '/dev/pts/0\n', stderr: '', exitCode: 0 }))

  register('nproc', () => ({ stdout: '4\n', stderr: '', exitCode: 0 }))

  register('umask', (args) => {
    if (args.length === 0) return { stdout: '0022\n', stderr: '', exitCode: 0 }
    return { stdout: '', stderr: '', exitCode: 0 }
  })

  register('chown', (args) => {
    const files = args.slice(1).filter((a) => !a.startsWith('-') && !/^[0-9]+:[0-9]+$/.test(a) && !/^[a-z_]+:[a-z_]+$/.test(a))
    for (const file of files) {
      if (!await_check(file)) return { stdout: '', stderr: `chown: cannot access '${file}': No such file or directory\n`, exitCode: 1 }
    }
    return { stdout: '', stderr: '', exitCode: 0 }
  })

  register('realpath', (args, { cwd }) => {
    const out: string[] = []
    for (const target of args.filter((a) => !a.startsWith('-'))) {
      const resolved = vfsPath.normalize(target.startsWith('/') ? target : `${cwd}/${target}`)
      if (v.exists(resolved) || v.exists(vfsPath.dirname(resolved))) out.push(resolved)
      else return { stdout: '', stderr: `realpath: No such file or directory '${target}'\n`, exitCode: 1 }
    }
    return { stdout: `${out.join('\n')}\n`, stderr: '', exitCode: 0 }
  })

  // xargs: just-bash's builtin lacks -n/-I/-L/-0 — this shim reads stdin
  // and re-invokes each batch through the shell (GNU default: all args at
  // once, one invocation)
  bash.registerCommand(
    defineCommand('xargs', async (args, ctx) => {
      const stdinText = typeof ctx.stdin === 'string' ? ctx.stdin : ''
      const useNull = args.includes('-0') || args.includes('--null')
      const items = (useNull ? stdinText.split('\0') : stdinText.split('\n'))
        .map((line) => (useNull ? line : line.trim()))
        .filter((line) => line !== '')
      if (items.length === 0) return { stdout: '', stderr: '', exitCode: 0 }
      let repl: string | null = null
      // null = GNU default: everything in a single invocation
      let maxArgs: number | null = null
      const rest: string[] = []
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        if (arg === '-I' || arg.startsWith('-I')) {
          repl = arg === '-I' ? (args[++i] ?? '{}') : arg.slice(2)
        } else if (arg === '-n' || arg.startsWith('-n')) {
          maxArgs = Number.parseInt(arg === '-n' ? (args[++i] ?? '1') : arg.slice(2), 10) || 1
        } else if (arg === '-L' || arg.startsWith('-L')) {
          maxArgs = Number.parseInt(arg === '-L' ? (args[++i] ?? '1') : arg.slice(2), 10) || 1
        } else if (arg === '-0' || arg === '--null' || arg === '-r' || arg === '--no-run-if-empty') {
          // handled by the stdin split / empty behavior
        } else {
          rest.push(arg)
        }
      }
      // -I implies one line per invocation; quote appended args so spaces
      // survive the re-parse
      const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`
      const base = rest.join(' ')
      const batches: string[][] = repl !== null
        ? items.map((item) => [item])
        : maxArgs === null
          ? [items]
          : items.flatMap((_, i, all) => (i % maxArgs! === 0 ? [all.slice(i, i + maxArgs!)] : []))
      let stdout = ''
      let stderr = ''
      let exit = 0
      for (const batch of batches) {
        const line = repl !== null
          ? base.replaceAll(repl, batch.join(' '))
          : `${base} ${batch.map(quote).join(' ')}`.trim()
        // re-entry inherits the caller's live env (P0-4), not the settled snapshot
        const result = await bash.exec(line, { cwd: ctx.cwd, env: ctx.env !== undefined ? recordFromMap(ctx.env) : { ...sessionEnv } })
        stdout += result.stdout
        stderr += result.stderr
        if (result.exitCode !== 0) exit = result.exitCode
      }
      return { stdout, stderr, exitCode: exit }
    }),
  )

  function await_check(file: string): boolean {
    const resolved = vfsPath.normalize(file.startsWith('/') ? file : `${HOME_DIR}/${file}`)
    return v.exists(resolved) || v.isFile(resolved) || v.isDir(resolved)
  }

  register('less', async (args, { cwd }) => {
    // non-interactive pager: behaves like cat
    const targets = args.filter((a) => !a.startsWith('-'))
    let out = ''
    for (const target of targets) {
      try {
        const resolved = target.startsWith('/') ? target : `${cwd}/${target}`
        out += await fs.readFile(vfsPath.normalize(resolved))
      } catch {
        return { stdout: '', stderr: `less: ${target}: No such file or directory\n`, exitCode: 1 }
      }
    }
    if (targets.length === 0 && args.includes('-')) out = '(stdin)'
    return { stdout: out, stderr: '', exitCode: 0 }
  })

  // -- platform commands ------------------------------------------------------

  const shellEnvOf = (env: Map<string, string>): Record<string, string> => {
    const merged: Record<string, string> = {}
    for (const [key, value] of env) {
      if (!ENV_BLOCKLIST.has(key)) merged[key] = value
    }
    return merged
  }

  register('node', (args, { cwd, env }) => nodeCommand(v, args, { cwd, env: shellEnvOf(env) }))
  register('tsx', (args, { cwd, env }) => tsxCommand(v, args, { cwd, env: shellEnvOf(env) }))
  register('tsc', (args, { cwd }) => tscCommand(v, args, { cwd }))
  register('vite', (args, { cwd }) => viteCommand(v, args, { cwd }))
  register('esbuild', (args, { cwd }) => esbuildCommand(v, args, { cwd }))
  register('vitest', (args, { cwd, env }) => vitestCommand(v, args, { cwd, env: shellEnvOf(env) }))
  register('git', (args, { cwd, progress }) => gitCommand(v, args, { cwd, progress }))
  // npm scripts run in their own shell WITH the project's node_modules/.bin
  // on PATH — that is what makes `npm dev` → `vercel dev` work for real.
  // The script shell seeds from the caller's session env like a real child.
  const scriptShell = (cwd: string, seed?: Map<string, string>): ShellLike =>
    createShell(rawV, { extraBins: collectBins(v, projectRoot(v, cwd) ?? cwd), seedEnv: seed !== undefined ? shellEnvOf(seed) : { ...sessionEnv }, ...(opts?.protected ? { protected: true } : {}), ...(opts?.approve ? { approve: opts.approve } : {}) })
  register('npm', (args, { cwd, env, progress }) => npmCommand(v, args, { cwd, scriptShell, flavor: 'npm', registerLive, progress, env }))
  register('pnpm', (args, { cwd, env, progress }) => pnpmCommand(v, args, { cwd, scriptShell, registerLive, progress, env }))
  register('npx', (args, { cwd, progress }) => npx(v, args, { cwd, progress }))
  register('pnpx', (args, { cwd, progress }) => npx(v, args, { cwd, progress }))
  register('cell', (args, { cwd, env, progress }) => cellCommand(rawV, args, { cwd, shell: nestedShellFrom(env), jobShell: nestedShellFrom(env), onProgress: progress, protectedCaller: opts?.protected === true, ...(opts?.approve ? { approve: opts.approve } : {}) }))
  const pythonRegister = (args: string[], ctx: { cwd: string; env: Map<string, string>; stdin?: unknown; progress?: (line: string) => void }) =>
    pythonCommand(v, args, { cwd: ctx.cwd, env: ctx.env, stdin: typeof ctx.stdin === 'string' ? ctx.stdin : undefined, progress: ctx.progress })
  register('file', (args, { cwd }) => {
    let brief = false
    let mime = false
    const targets: string[] = []
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '-b' || a === '--brief') brief = true
      else if (a === '-i' || a === '--mime' || a === '--mime-type') mime = true
      else if (a === '-L' || a === '--dereference' || a === '-E') { /* default */ }
      else if (a.startsWith('-') && a.length > 1 && !a.startsWith('--')) {
        if (a.includes('b')) brief = true
        if (a.includes('i')) mime = true
      } else {
        targets.push(a)
      }
    }
    if (targets.length === 0) return { stdout: '', stderr: 'Usage: file [-bi] FILE...\n', exitCode: 1 }
    const describe = (p: string): { desc: string; mimeType: string; missing?: boolean } => {
      const abs = p.startsWith('/') ? vfsPath.normalize(p) : vfsPath.normalize(`${cwd}/${p}`)
      if (!v.exists(abs)) return { desc: `cannot open \`${p}' (No such file or directory)`, mimeType: 'cannot open', missing: true }
      if (v.isDir(abs)) return { desc: 'directory', mimeType: 'inode/directory' }
      const bytes = v.readBytes(abs) ?? new Uint8Array(0)
      if (bytes.length === 0) return { desc: 'empty', mimeType: 'inode/x-empty' }
      const b = bytes
      if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
        const w = (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19]
        const h = (b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23]
        return { desc: `PNG image data, ${w >>> 0} x ${h >>> 0}, 8-bit/color RGBA, non-interlaced`, mimeType: 'image/png' }
      }
      if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
        return { desc: 'JPEG image data, JFIF standard', mimeType: 'image/jpeg' }
      }
      if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) {
        const w = b.length >= 10 ? b[6] | (b[7] << 8) : 0
        const h = b.length >= 10 ? b[8] | (b[9] << 8) : 0
        return { desc: `GIF image data, version 89a, ${w} x ${h}`, mimeType: 'image/gif' }
      }
      if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
        return { desc: 'RIFF (little-endian) data, Web/P image', mimeType: 'image/webp' }
      }
      if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) {
        return { desc: 'PC bitmap, Windows 3.x format', mimeType: 'image/bmp' }
      }
      if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) {
        const ver = new TextDecoder().decode(b.subarray(5, 8))
        return { desc: `PDF document, version ${ver}`, mimeType: 'application/pdf' }
      }
      if (b.length >= 4 && b[0] === 0x00 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d) {
        return { desc: 'WebAssembly (wasm) binary module version 0x1 (MVP)', mimeType: 'application/wasm' }
      }
      if (b.length >= 4 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) {
        return { desc: 'ELF 64-bit LSB executable, x86-64', mimeType: 'application/x-executable' }
      }
      if (b.length >= 16 && new TextDecoder().decode(b.subarray(0, 15)) === 'SQLite format 3') {
        return { desc: 'SQLite 3.x database', mimeType: 'application/vnd.sqlite3' }
      }
      if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
        const ext = abs.split('.').pop()?.toLowerCase() ?? ''
        if (ext === 'docx') return { desc: 'Microsoft Word 2007+', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
        if (ext === 'xlsx') return { desc: 'Microsoft Excel 2007+', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
        if (ext === 'pptx') return { desc: 'Microsoft PowerPoint 2007+', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }
        return { desc: 'Zip archive data, at least v2.0 to extract', mimeType: 'application/zip' }
      }
      if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) {
        return { desc: 'gzip compressed data', mimeType: 'application/gzip' }
      }
      if (b.length >= 4 && b[0] === 0x28 && b[1] === 0xb5 && b[2] === 0x2f && b[3] === 0xfd) {
        return { desc: 'Zstandard compressed data (v0.8+)', mimeType: 'application/zstd' }
      }
      const head = new TextDecoder('utf-8', { fatal: false }).decode(b.subarray(0, 512)).trimStart()
      const hasNul = b.subarray(0, 512).some((byte) => byte === 0)
      if (!hasNul) {
        if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return { desc: 'SVG Scalable Vector Graphics image', mimeType: 'image/svg+xml' }
        if (/^<!doctype html|^<html/i.test(head)) return { desc: 'HTML document, Unicode text, UTF-8 text', mimeType: 'text/html' }
        if (head.startsWith('<?xml')) return { desc: 'XML 1.0 document, UTF-8 text', mimeType: 'application/xml' }
        if (head.startsWith('#!') && head.includes('python')) return { desc: 'Python script, UTF-8 text executable', mimeType: 'text/x-python' }
        if (head.startsWith('#!') && (head.includes('bash') || head.includes('/sh'))) return { desc: 'Bourne-Again shell script, ASCII text executable', mimeType: 'text/x-shellscript' }
        if ((head.startsWith('{') || head.startsWith('[')) && (() => { try { JSON.parse(new TextDecoder().decode(b)); return true } catch { return false } })()) {
          return { desc: 'JSON text data', mimeType: 'application/json' }
        }
        return { desc: 'UTF-8 Unicode text', mimeType: 'text/plain' }
      }
      return { desc: 'data', mimeType: 'application/octet-stream' }
    }
    const out: string[] = []
    let code = 0
    for (const target of targets) {
      const info = describe(target)
      if (info.missing) code = 1
      const val = mime ? info.mimeType : info.desc
      out.push(brief ? val : `${target}: ${val}`)
    }
    return { stdout: `${out.join('\n')}\n`, stderr: '', exitCode: code }
  })

  register('curl', (args, { cwd }) => curlCommand(v, args, { cwd }))
  register('pdftoppm', (args, { cwd }) => pdfToPpmCommand(v, args, { cwd }))
  register('pdfinfo', (args, { cwd }) => pdfInfoCommand(v, args, { cwd }))
  register('timeout', async (args, { cwd, env, progress }) => {
    let i = 0
    while (i < args.length && args[i].startsWith('-')) {
      const a = args[i]
      if (a === '--') { i++; break }
      if (a === '-k' || a === '--kill-after' || a === '-s' || a === '--signal') { i += 2; continue }
      i++
    }
    const durRaw = args[i++]
    const cmdArgs = args.slice(i)
    if (!durRaw || cmdArgs.length === 0) {
      return { stdout: '', stderr: 'Usage: timeout [OPTION] DURATION COMMAND [ARG]...\n', exitCode: 125 }
    }
    const m = /^(\d+(?:\.\d+)?)([smhd])?$/i.exec(durRaw)
    if (!m) return { stdout: '', stderr: `timeout: invalid time interval '${durRaw}'\n`, exitCode: 125 }
    const mult = m[2]?.toLowerCase() === 'm' ? 60_000 : m[2]?.toLowerCase() === 'h' ? 3_600_000 : m[2]?.toLowerCase() === 'd' ? 86_400_000 : 1000
    const timeoutMs = Math.max(100, Math.min(600_000, Math.round(parseFloat(m[1]) * mult)))
    const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
    const cmdStr = cmdArgs.map(quote).join(' ')
    const sub = nestedShellFrom(env)
    const res = await sub.exec(cmdStr, cwd, progress, { timeoutMs })
    return { stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode }
  })

  register('python', (args, ctx) => pythonRegister(args, { ...ctx, stdin: typeof ctx.stdin === 'string' ? ctx.stdin : undefined, progress: ctx.progress }))
  register('pip', (args, ctx) => pipCommand(v, args, { cwd: ctx.cwd, env: ctx.env, progress: ctx.progress }))
  register('pip3', (args, ctx) => pipCommand(v, args, { cwd: ctx.cwd, env: ctx.env, progress: ctx.progress }))
  register('python3', (args, ctx) => pythonRegister(args, { ...ctx, stdin: typeof ctx.stdin === 'string' ? ctx.stdin : undefined, progress: ctx.progress }))

  // global package bins (~/.local/lib/node_modules) are real PATH commands:
  // registered at shell creation for bins installed in earlier sessions, and
  // re-registered live when `npm install -g` adds new ones
  const registeredBins = new Set<string>()
  const registerBin = (binName: string, entry: string) => {
    const key = `${binName}::${entry}`
    if (registeredBins.has(key)) return
    registeredBins.add(key)
    register(binName, (args, { cwd }) => runNodeEntry(v, entry, args, cwd, binName))
  }
  for (const [binName, entry] of collectBins(v, GLOBAL_ROOT)) {
    registerBin(binName, entry)
  }
  for (const [binName, entry] of opts?.extraBins ?? []) {
    registerBin(binName, entry)
  }
  const registerLive = (binName: string) => {
    const entry = collectBins(v, GLOBAL_ROOT).get(binName)
    if (entry !== undefined) registerBin(binName, entry)
  }

  return shell
}
