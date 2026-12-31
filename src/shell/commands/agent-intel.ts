import type { Vfs } from '../../vfs/types'
import { vfsPath } from '../../vfs/types'

export interface OutlineSymbol {
  line: number
  kind: 'class' | 'interface' | 'type' | 'enum' | 'function' | 'const' | 'method' | 'heading' | 'key'
  name: string
  signature: string
  exported?: boolean
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.vite',
  '.turbo',
  '__pycache__',
  '.venv',
  'coverage',
  '.cell',
])

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py', '.md', '.json'])

function extOf(path: string): string {
  const base = vfsPath.basename(path)
  const dot = base.lastIndexOf('.')
  return dot === -1 ? '' : base.slice(dot).toLowerCase()
}

function isSkippedRelPath(rel: string): boolean {
  const parts = rel.split('/')
  for (const p of parts) {
    if (SKIP_DIRS.has(p)) return true
  }
  return false
}

export function extractSymbols(text: string, path: string): OutlineSymbol[] {
  const ext = extOf(path)
  if (ext === '.json') {
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const lines = text.split('\n')
        const out: OutlineSymbol[] = []
        for (const key of Object.keys(parsed as Record<string, unknown>).slice(0, 60)) {
          const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          const re = new RegExp(`^\\s{0,4}"${escaped}"\\s*:`)
          const idx = lines.findIndex((l) => re.test(l))
          const val = (parsed as Record<string, unknown>)[key]
          const kindLabel = Array.isArray(val) ? `array(${val.length})` : val === null ? 'null' : typeof val
          out.push({ line: idx === -1 ? 1 : idx + 1, kind: 'key', name: key, signature: `"${key}": ${kindLabel}` })
        }
        return out
      }
    } catch {
      return []
    }
    return []
  }

  const lines = text.split('\n')
  const symbols: OutlineSymbol[] = []

  if (ext === '.md') {
    let inFence = false
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
      if (m) symbols.push({ line: i + 1, kind: 'heading', name: m[2], signature: `${m[1]} ${m[2]}` })
    }
    return symbols
  }

  if (ext === '.py') {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const cls = /^(class)\s+([A-Za-z_]\w*)(?:\(([^)]*)\))?\s*:/.exec(line)
      if (cls) {
        symbols.push({ line: i + 1, kind: 'class', name: cls[2], signature: cls[3] ? `class ${cls[2]}(${cls[3]})` : `class ${cls[2]}` })
        continue
      }
      const fn = /^(\s*)(async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)(?:\s*->\s*([^:]+))?\s*:/.exec(line)
      if (fn) {
        const isMethod = fn[1].length >= 2
        const asyncKw = fn[2] ? 'async ' : ''
        const ret = fn[5] ? ` -> ${fn[5].trim()}` : ''
        symbols.push({
          line: i + 1,
          kind: isMethod ? 'method' : 'function',
          name: fn[3],
          signature: `${asyncKw}def ${fn[3]}(${fn[4].trim()})${ret}`,
        })
      }
    }
    return symbols
  }

  // TS/JS family
  const patterns: Array<{ re: RegExp; kind: OutlineSymbol['kind']; exportedIdx?: number; nameIdx: number }> = [
    { re: /^(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class', exportedIdx: 1, nameIdx: 2 },
    { re: /^(export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface', exportedIdx: 1, nameIdx: 2 },
    { re: /^(export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/, kind: 'type', exportedIdx: 1, nameIdx: 2 },
    { re: /^(export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum', exportedIdx: 1, nameIdx: 2 },
    { re: /^(export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/, kind: 'function', exportedIdx: 1, nameIdx: 2 },
    { re: /^(export\s+)(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/, kind: 'const', exportedIdx: 1, nameIdx: 2 },
  ]

  let inBlockComment = false
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false
      continue
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true
      continue
    }
    if (trimmed.startsWith('//') || trimmed === '') continue

    let matched = false
    for (const p of patterns) {
      const m = p.re.exec(raw)
      if (!m) continue
      const exported = p.exportedIdx !== undefined && Boolean(m[p.exportedIdx])
      const sig = trimmed.replace(/\s*\{.*$/, '').replace(/\s*=\s*$/, '').slice(0, 120)
      symbols.push({ line: i + 1, kind: p.kind, name: m[p.nameIdx], signature: sig, exported })
      matched = true
      break
    }
    if (!matched && /^\s{2,4}(?:public\s+|private\s+|protected\s+|static\s+|async\s+|readonly\s+|override\s+)*([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::\s*[^{]+)?\{/.test(raw)) {
      const mm = /^\s{2,4}(?:public\s+|private\s+|protected\s+|static\s+|async\s+|readonly\s+|override\s+)*([A-Za-z_$][\w$]*)\s*\(/.exec(raw)
      if (mm && !['if', 'for', 'while', 'switch', 'catch', 'return'].includes(mm[1])) {
        symbols.push({ line: i + 1, kind: 'method', name: mm[1], signature: trimmed.replace(/\s*\{.*$/, '').slice(0, 120) })
      }
    }
  }
  return symbols
}

export function fileOutline(
  vfs: Vfs,
  absPath: string,
): { ok: true; path: string; lineCount: number; symbols: OutlineSymbol[]; formatted: string } | { error: string } {
  const text = vfs.read(absPath)
  if (text === null) return { error: `outline: no such file (or binary): ${absPath}` }
  const lineCount = text.split('\n').length
  const symbols = extractSymbols(text, absPath)
  if (symbols.length === 0) {
    return { ok: true, path: absPath, lineCount, symbols: [], formatted: `${absPath} (${lineCount} lines): (no top-level symbols detected)` }
  }
  const lines = [`${absPath} (${lineCount} lines, ${symbols.length} symbols):`]
  for (const s of symbols) {
    lines.push(`  L${s.line}: ${s.signature}`)
  }
  return { ok: true, path: absPath, lineCount, symbols, formatted: lines.join('\n') }
}

export interface RepoMapOpts {
  maxFiles?: number
  maxChars?: number
  isDenied?: (path: string) => boolean
}

export function repoMap(vfs: Vfs, rootDir: string, opts?: RepoMapOpts): string {
  const normRoot = vfsPath.normalize(rootDir)
  const maxFiles = Math.max(10, Math.min(400, Math.floor(opts?.maxFiles ?? 120)))
  const maxChars = Math.max(1000, Math.min(20_000, Math.floor(opts?.maxChars ?? 8000)))
  const prefix = normRoot === '/' ? '/' : `${normRoot}/`
  const listed = vfs.listFilesUnder ? vfs.listFilesUnder(normRoot) : vfs.listAllFiles()

  const files: string[] = []
  let totalSkipped = 0
  for (let i = 0; i < listed.length; i++) {
    const p = listed[i]
    if (normRoot !== '/' && p !== normRoot && !p.startsWith(prefix)) continue
    if (opts?.isDenied?.(p)) continue
    const rel = normRoot === '/' ? p.slice(1) : p.slice(prefix.length)
    if (isSkippedRelPath(rel)) continue
    if (files.length >= maxFiles) {
      totalSkipped++
      continue
    }
    files.push(p)
  }
  files.sort()

  if (files.length === 0) return `repo_map (${normRoot}): (no files)`

  const out: string[] = [`# repo_map: ${normRoot} (${files.length} files${totalSkipped > 0 ? `, +${totalSkipped} omitted` : ''})`]
  let chars = out[0].length
  let shown = 0

  for (const file of files) {
    const rel = normRoot === '/' ? file.slice(1) : file.slice(prefix.length)
    const ext = extOf(file)
    let entry = rel
    if (CODE_EXTENSIONS.has(ext) && ext !== '.json') {
      const text = vfs.read(file)
      if (text !== null && text.length <= 200_000) {
        const syms = extractSymbols(text, file)
        const preferred = syms.filter((s) => s.exported)
        const pick = (preferred.length > 0 ? preferred : syms).slice(0, 8)
        if (pick.length > 0) {
          const names = pick.map((s) => (s.kind === 'heading' ? s.signature : s.name)).join(', ')
          entry = `${rel}  [${names}${syms.length > pick.length ? ', …' : ''}]`
        }
      }
    }
    if (chars + entry.length + 1 > maxChars) {
      out.push(`… [truncated at maxChars=${maxChars}; ${files.length - shown} files omitted]`)
      break
    }
    out.push(entry)
    chars += entry.length + 1
    shown++
  }

  return out.join('\n')
}

const MAX_LCS_LINES = 600

export function unifiedDiff(
  textA: string,
  textB: string,
  labelA = 'a',
  labelB = 'b',
  context = 3,
): string {
  if (textA === textB) return `(no differences between ${labelA} and ${labelB})`
  const a = textA.split('\n')
  const b = textB.split('\n')

  // Trim identical prefix/suffix once before checking LCS bounds or building DP table
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  const m = midA.length
  const n = midB.length

  if (m > MAX_LCS_LINES || n > MAX_LCS_LINES) {
    const ctxStart = Math.max(0, prefix - context)
    const ctxEnd = Math.min(a.length, a.length - suffix + context)
    const out = [
      `--- ${labelA}`,
      `+++ ${labelB}`,
      `@@ -${ctxStart + 1},${ctxEnd - ctxStart} +${ctxStart + 1},${Math.max(0, n + (prefix - ctxStart) + (ctxEnd - (a.length - suffix)))} @@`,
    ]
    for (let i = ctxStart; i < prefix; i++) out.push(` ${a[i]}`)
    for (const l of midA.slice(0, 100)) out.push(`-${l}`)
    if (m > 100) out.push(`-… (${m - 100} more removed lines)`)
    for (const l of midB.slice(0, 100)) out.push(`+${l}`)
    if (n > 100) out.push(`+… (${n - 100} more added lines)`)
    for (let i = a.length - suffix; i < ctxEnd; i++) out.push(` ${a[i]}`)
    return out.join('\n')
  }

  const width = n + 1
  const dp = new Int32Array((m + 1) * width)
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (midA[i] === midB[j]) dp[i * width + j] = dp[(i + 1) * width + (j + 1)] + 1
      else dp[i * width + j] = Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)])
    }
  }

  type Op = { kind: ' ' | '-' | '+'; line: string; lineA: number; lineB: number }
  const ops: Op[] = []
  for (let i = 0; i < prefix; i++) ops.push({ kind: ' ', line: a[i], lineA: i + 1, lineB: i + 1 })
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      ops.push({ kind: ' ', line: midA[i], lineA: prefix + i + 1, lineB: prefix + j + 1 })
      i++
      j++
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      ops.push({ kind: '-', line: midA[i], lineA: prefix + i + 1, lineB: prefix + j + 1 })
      i++
    } else {
      ops.push({ kind: '+', line: midB[j], lineA: prefix + i + 1, lineB: prefix + j + 1 })
      j++
    }
  }
  while (i < m) {
    ops.push({ kind: '-', line: midA[i], lineA: prefix + i + 1, lineB: prefix + j + 1 })
    i++
  }
  while (j < n) {
    ops.push({ kind: '+', line: midB[j], lineA: prefix + i + 1, lineB: prefix + j + 1 })
    j++
  }
  for (let s = 0; s < suffix; s++) {
    ops.push({ kind: ' ', line: a[a.length - suffix + s], lineA: a.length - suffix + s + 1, lineB: b.length - suffix + s + 1 })
  }

  const changedIndices: number[] = []
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].kind !== ' ') changedIndices.push(k)
  }
  if (changedIndices.length === 0) return `(no differences between ${labelA} and ${labelB})`

  const ranges: Array<[number, number]> = []
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - context)
    const end = Math.min(ops.length - 1, idx + context)
    const prev = ranges[ranges.length - 1]
    if (prev && start <= prev[1] + 1) prev[1] = Math.max(prev[1], end)
    else ranges.push([start, end])
  }

  const out = [`--- ${labelA}`, `+++ ${labelB}`]
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1)
    const countA = slice.filter((o) => o.kind !== '+').length
    const countB = slice.filter((o) => o.kind !== '-').length
    out.push(`@@ -${slice[0].lineA},${countA} +${slice[0].lineB},${countB} @@`)
    for (const o of slice) out.push(`${o.kind}${o.line}`)
  }
  return out.join('\n')
}
