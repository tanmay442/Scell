import type { Vfs } from '../../vfs/types'

export interface FuzzyMatchResult {
  start: number
  end: number
  strategy: 'exact' | 'crlf' | 'trailing-ws' | 'trimmed-lines' | 'unicode'
  replacement: string
}

function normalizeUnicode(s: string): string {
  return s
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/\u00A0/g, ' ')
}

function lineOffsets(text: string): number[] {
  const offsets = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) offsets.push(i + 1)
  }
  return offsets
}

function matchByLines(
  content: string,
  oldText: string,
  newText: string,
  transform: (line: string) => string,
  strategy: 'trailing-ws' | 'trimmed-lines' | 'unicode',
  reindent: boolean,
): FuzzyMatchResult | { error: string } | null {
  const srcLines = content.split('\n')
  const oldLines = oldText.replace(/\r\n/g, '\n').split('\n')
  if (oldLines.length === 0) return null
  // Drop a single trailing empty line if caller ended snippet with newline
  const matchOld = oldLines.length > 1 && oldLines[oldLines.length - 1] === '' ? oldLines.slice(0, -1) : oldLines
  const normOld = matchOld.map(transform)
  const normSrc = srcLines.map(transform)

  const hits: number[] = []
  for (let i = 0; i <= normSrc.length - normOld.length; i++) {
    let ok = true
    for (let j = 0; j < normOld.length; j++) {
      if (normSrc[i + j] !== normOld[j]) {
        ok = false
        break
      }
    }
    if (ok) hits.push(i)
  }
  if (hits.length === 0) return null
  if (hits.length > 1) {
    return { error: `match is ambiguous (${hits.length} occurrences under ${strategy} matching) — include more surrounding lines` }
  }

  const startLine = hits[0]
  const offsets = lineOffsets(content)
  const start = offsets[startLine]
  const endLine = startLine + matchOld.length
  const hasTrailingNewline = oldLines.length > 1 && oldLines[oldLines.length - 1] === ''
  const end =
    hasTrailingNewline && endLine < offsets.length
      ? offsets[endLine]
      : endLine < offsets.length
        ? offsets[endLine] - 1
        : content.length

  let replacement = newText.replace(/\r\n/g, '\n')
  if (hasTrailingNewline && !replacement.endsWith('\n')) replacement += '\n'

  if (reindent) {
    const srcIndent = /^([ \t]*)/.exec(srcLines[startLine])?.[1] ?? ''
    const firstNonEmptyOld = matchOld.find((l) => l.trim() !== '') ?? ''
    const oldIndent = /^([ \t]*)/.exec(firstNonEmptyOld)?.[1] ?? ''
    if (srcIndent !== oldIndent) {
      const repLines = replacement.split('\n')
      replacement = repLines
        .map((line) => {
          if (line.trim() === '') return line
          if (oldIndent && line.startsWith(oldIndent)) return `${srcIndent}${line.slice(oldIndent.length)}`
          return `${srcIndent}${line}`
        })
        .join('\n')
    }
  }

  return { start, end, strategy, replacement }
}

/**
 * Multi-strategy fuzzy text matcher (exact -> CRLF -> trailing-ws ->
 * trimmed-lines with indent preservation -> unicode quote/dash normalization).
 */
export function findFuzzyMatch(
  content: string,
  oldText: string,
  newText: string,
): FuzzyMatchResult | { error: string } {
  if (oldText === '') return { error: 'oldText must not be empty' }

  // 1. Exact literal match
  const exactIdx = content.indexOf(oldText)
  if (exactIdx !== -1) {
    if (content.indexOf(oldText, exactIdx + Math.max(1, oldText.length)) !== -1) {
      return { error: 'oldText matches multiple times — include more surrounding context' }
    }
    return { start: exactIdx, end: exactIdx + oldText.length, strategy: 'exact', replacement: newText }
  }

  // 2. CRLF -> LF normalized exact match
  if (content.includes('\r\n') || oldText.includes('\r\n')) {
    const normContent = content.replace(/\r\n/g, '\n')
    const normOld = oldText.replace(/\r\n/g, '\n')
    const idx = normContent.indexOf(normOld)
    if (idx !== -1) {
      if (normContent.indexOf(normOld, idx + Math.max(1, normOld.length)) !== -1) {
        return { error: 'oldText matches multiple times after CRLF normalization' }
      }
      // Map normalized line range back to original CRLF content
      const before = normContent.slice(0, idx)
      const crlfOffsetStart = (before.match(/\n/g)?.length ?? 0)
      const spanNewlines = (normOld.match(/\n/g)?.length ?? 0)
      const usesCrlf = content.includes('\r\n')
      if (!usesCrlf) {
        return { start: idx, end: idx + normOld.length, strategy: 'crlf', replacement: newText.replace(/\r\n/g, '\n') }
      }
      return {
        start: idx + crlfOffsetStart,
        end: idx + crlfOffsetStart + normOld.length + spanNewlines,
        strategy: 'crlf',
        replacement: newText.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'),
      }
    }
  }

  // 3. Trailing whitespace trimmed
  const trailing = matchByLines(
    content,
    oldText,
    newText,
    (l) => l.replace(/[ \t\r]+$/, ''),
    'trailing-ws',
    false,
  )
  if (trailing !== null) return trailing

  // 4. Fully trimmed lines (preserves file indentation)
  const trimmed = matchByLines(
    content,
    oldText,
    newText,
    (l) => l.trim(),
    'trimmed-lines',
    true,
  )
  if (trimmed !== null) return trimmed

  // 5. Unicode punctuation + trim normalized
  const unicode = matchByLines(
    content,
    oldText,
    newText,
    (l) => normalizeUnicode(l.trim()),
    'unicode',
    true,
  )
  if (unicode !== null) return unicode

  return { error: 'oldText not found (tried exact, CRLF, trailing-whitespace, trimmed-lines, and unicode matching)' }
}

export function applySingleFuzzyPatch(
  content: string,
  oldText: string,
  newText: string,
): { ok: true; content: string; strategy: FuzzyMatchResult['strategy'] } | { error: string } {
  const matched = findFuzzyMatch(content, oldText, newText)
  if ('error' in matched) return matched
  const updated = content.slice(0, matched.start) + matched.replacement + content.slice(matched.end)
  return { ok: true, content: updated, strategy: matched.strategy }
}

export function isV4aPatch(text: string): boolean {
  return /^\*\*\* Begin Patch\s*$/m.test(text) && /^\*\*\* End Patch\s*$/m.test(text)
}

interface V4aOp {
  kind: 'add' | 'delete' | 'update'
  rawPath: string
  moveTo?: string
  addLines?: string[]
  hunks?: Array<{ oldLines: string[]; newLines: string[] }>
}

function parseV4aPatch(patchText: string): { ops: V4aOp[] } | { error: string } {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n')
  const beginIdx = lines.findIndex((l) => l.trim() === '*** Begin Patch')
  const endIdx = lines.findIndex((l, i) => i > beginIdx && l.trim() === '*** End Patch')
  if (beginIdx === -1 || endIdx === -1) {
    return { error: 'invalid V4A patch: expected "*** Begin Patch" and "*** End Patch"' }
  }
  const ops: V4aOp[] = []
  let i = beginIdx + 1
  while (i < endIdx) {
    const line = lines[i]
    if (line.trim() === '') {
      i++
      continue
    }
    if (line.startsWith('*** Add File: ')) {
      const rawPath = line.slice('*** Add File: '.length).trim()
      if (!rawPath) return { error: `line ${i + 1}: missing path after "*** Add File:"` }
      i++
      const addLines: string[] = []
      while (i < endIdx && !lines[i].startsWith('*** ')) {
        if (!lines[i].startsWith('+')) {
          return { error: `line ${i + 1}: Add File lines must start with "+"` }
        }
        addLines.push(lines[i].slice(1))
        i++
      }
      ops.push({ kind: 'add', rawPath, addLines })
      continue
    }
    if (line.startsWith('*** Delete File: ')) {
      const rawPath = line.slice('*** Delete File: '.length).trim()
      if (!rawPath) return { error: `line ${i + 1}: missing path after "*** Delete File:"` }
      ops.push({ kind: 'delete', rawPath })
      i++
      continue
    }
    if (line.startsWith('*** Update File: ')) {
      const rawPath = line.slice('*** Update File: '.length).trim()
      if (!rawPath) return { error: `line ${i + 1}: missing path after "*** Update File:"` }
      i++
      let moveTo: string | undefined
      if (i < endIdx && lines[i].startsWith('*** Move to: ')) {
        moveTo = lines[i].slice('*** Move to: '.length).trim()
        if (!moveTo) return { error: `line ${i + 1}: missing path after "*** Move to:"` }
        i++
      }
      const hunks: Array<{ oldLines: string[]; newLines: string[] }> = []
      let oldLines: string[] = []
      let newLines: string[] = []
      let inHunk = false
      const flushHunk = () => {
        if (inHunk && (oldLines.length > 0 || newLines.length > 0)) {
          hunks.push({ oldLines, newLines })
        }
        oldLines = []
        newLines = []
        inHunk = false
      }
      while (i < endIdx && !lines[i].startsWith('*** ')) {
        const hl = lines[i]
        if (hl.startsWith('@@')) {
          flushHunk()
          inHunk = true
          i++
          continue
        }
        if (hl === '\\ No newline at end of file') {
          i++
          continue
        }
        if (!inHunk) inHunk = true
        if (hl.startsWith(' ')) {
          oldLines.push(hl.slice(1))
          newLines.push(hl.slice(1))
        } else if (hl.startsWith('-')) {
          oldLines.push(hl.slice(1))
        } else if (hl.startsWith('+')) {
          newLines.push(hl.slice(1))
        } else {
          return { error: `line ${i + 1}: unexpected hunk line "${hl.slice(0, 40)}" (expected " ", "-", or "+")` }
        }
        i++
      }
      flushHunk()
      if (hunks.length === 0 && !moveTo) {
        return { error: `Update File "${rawPath}" has no hunks or Move to directive` }
      }
      ops.push({ kind: 'update', rawPath, ...(moveTo ? { moveTo } : {}), hunks })
      continue
    }
    return { error: `line ${i + 1}: unexpected patch directive "${line.slice(0, 50)}"` }
  }
  if (ops.length === 0) return { error: 'V4A patch contains no file operations' }
  return { ops }
}

/**
 * Atomically validate and apply a V4A multi-file patch against a Vfs.
 * No file is modified until every directive and hunk succeeds.
 */
export function applyV4aPatch(
  vfs: Vfs,
  patchText: string,
  resolvePath: (raw: string) => string,
  isWriteDenied: (absPath: string) => boolean,
): { ok: true; added: string[]; updated: string[]; deleted: string[]; moved: Array<{ from: string; to: string }>; summary: string } | { error: string } {
  const parsed = parseV4aPatch(patchText)
  if ('error' in parsed) return parsed

  const stagedWrites = new Map<string, string>()
  const stagedDeletes = new Set<string>()
  const stagedMoves: Array<{ from: string; to: string }> = []
  const added: string[] = []
  const updated: string[] = []
  const deleted: string[] = []

  const readCurrent = (abs: string): string | null => {
    if (stagedDeletes.has(abs)) return null
    if (stagedWrites.has(abs)) return stagedWrites.get(abs)!
    return vfs.read(abs)
  }

  for (const op of parsed.ops) {
    const abs = resolvePath(op.rawPath)
    if (isWriteDenied(abs)) {
      return { error: `refused: protected path is not writable (${abs})` }
    }
    if (op.kind === 'add') {
      const content = (op.addLines ?? []).join('\n')
      stagedWrites.set(abs, content)
      stagedDeletes.delete(abs)
      added.push(abs)
      continue
    }
    if (op.kind === 'delete') {
      if (readCurrent(abs) === null && !vfs.exists(abs)) {
        return { error: `Delete File: no such file ${abs}` }
      }
      stagedDeletes.add(abs)
      stagedWrites.delete(abs)
      deleted.push(abs)
      continue
    }
    // update (optionally move)
    let cur = readCurrent(abs)
    if (cur === null) {
      return { error: `Update File: no such file (or binary): ${abs}` }
    }
    for (let hi = 0; hi < (op.hunks ?? []).length; hi++) {
      const h = op.hunks![hi]
      if (h.oldLines.length === 0) {
        cur = cur.length === 0 ? h.newLines.join('\n') : `${cur}${cur.endsWith('\n') ? '' : '\n'}${h.newLines.join('\n')}`
        continue
      }
      const applied = applySingleFuzzyPatch(cur, h.oldLines.join('\n'), h.newLines.join('\n'))
      if ('error' in applied) {
        return { error: `Update File ${abs} hunk ${hi + 1}: ${applied.error}` }
      }
      cur = applied.content
    }
    if (op.moveTo) {
      const destAbs = resolvePath(op.moveTo)
      if (isWriteDenied(destAbs)) {
        return { error: `refused: protected move destination (${destAbs})` }
      }
      stagedDeletes.add(abs)
      stagedWrites.delete(abs)
      stagedWrites.set(destAbs, cur)
      stagedMoves.push({ from: abs, to: destAbs })
    } else {
      stagedWrites.set(abs, cur)
      updated.push(abs)
    }
  }

  // All validations succeeded — commit atomically
  for (const path of stagedDeletes) {
    if (vfs.exists(path)) vfs.delete(path)
  }
  for (const [path, content] of stagedWrites) {
    vfs.write(path, content)
  }

  const lines: string[] = ['patch applied atomically:']
  for (const p of added) lines.push(`  A ${p}`)
  for (const p of updated) lines.push(`  M ${p}`)
  for (const p of deleted) lines.push(`  D ${p}`)
  for (const m of stagedMoves) lines.push(`  R ${m.from} -> ${m.to}`)
  return { ok: true, added, updated, deleted, moved: stagedMoves, summary: lines.join('\n') }
}
