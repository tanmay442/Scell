import { listSessions, loadSession } from './agent-sessions'
import { redactSecrets } from './agent-redact'
import type { Vfs } from '../../vfs/types'

export const MAX_HISTORY_SCANNED = 200
/** Single sessions bigger than this are skipped (with a receipt): parsing
 * 200 × 100KB transcripts per keystroke-query is the measured hot path. */
export const MAX_HISTORY_FILE_BYTES = 256 * 1024

/** Total session files (for the searched-N-of-M receipt). */
export function historySessionCount(vfs: Vfs): number {
  return listSessions(vfs).length
}

/**
 * Per-VFS incremental BM25 inverted/term-frequency cache:
 * - Parses & tokenizes each session at most ONCE per `(size, mtime)`
 * - Tracks `vfs.revision()` to skip directory listing & 200 `stat()` calls on cache hit
 * - Scores matches with BM25 (k1=1.5, b=0.75) + title weighting (3x) + recency boost
 *   + exact phrase/substring fallback for code symbols & file paths!
 */
interface IndexedSession {
  size: number
  mtime: number
  skippedBig: boolean
  corrupt: boolean
  id: string
  title: string | null
  titleLower: string
  startedAt: string | null
  startedAtMs: number
  haystack: string
  lower: string
  tokenCounts: Map<string, number>
  docLen: number
}

interface VfsHistoryCache {
  docs: Map<string, IndexedSession>
  lastRev: number
  activeDocs: IndexedSession[]
  activeSkippedBig: number
  avgDocLen: number
  docFreq: Map<string, number>
}

const historyCacheByVfs = new WeakMap<Vfs, VfsHistoryCache>()

function tokenize(lowerText: string): string[] {
  return lowerText.split(/[^a-z0-9_./-]+/).filter((t) => t.length > 1)
}

function getCache(vfs: Vfs): VfsHistoryCache {
  let cache = historyCacheByVfs.get(vfs)
  if (cache === undefined) {
    cache = { docs: new Map(), lastRev: -1, activeDocs: [], activeSkippedBig: 0, avgDocLen: 1, docFreq: new Map() }
    historyCacheByVfs.set(vfs, cache)
  }
  return cache
}

function syncCache(vfs: Vfs, cache: VfsHistoryCache): void {
  const rev = vfs.revision !== undefined ? vfs.revision() : -1
  if (rev !== -1 && rev === cache.lastRev) return

  const files = listSessions(vfs).slice(0, MAX_HISTORY_SCANNED)
  const activeDocs: IndexedSession[] = []
  let skippedBig = 0
  let totalLen = 0
  const docFreq = new Map<string, number>()

  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    const st = vfs.stat(`/home/user/.cell/sessions/${file}`)
    if (st === null) continue
    let doc = cache.docs.get(file)
    if (doc === undefined || doc.size !== st.size || doc.mtime !== st.mtime) {
      const id = file.replace(/\.json$/, '')
      if (st.size > MAX_HISTORY_FILE_BYTES) {
        doc = {
          size: st.size,
          mtime: st.mtime,
          skippedBig: true,
          corrupt: false,
          id,
          title: null,
          titleLower: '',
          startedAt: null,
          startedAtMs: 0,
          haystack: '',
          lower: '',
          tokenCounts: new Map(),
          docLen: 0,
        }
      } else {
        let loaded: ReturnType<typeof loadSession> | null = null
        try {
          loaded = loadSession(vfs, id)
        } catch {
          loaded = null
        }
        if (loaded === null || 'error' in loaded) {
          doc = {
            size: st.size,
            mtime: st.mtime,
            skippedBig: false,
            corrupt: true,
            id,
            title: null,
            titleLower: '',
            startedAt: null,
            startedAtMs: 0,
            haystack: '',
            lower: '',
            tokenCounts: new Map(),
            docLen: 0,
          }
        } else {
          const session = loaded.session
          const texts: string[] = [session.prompt, session.title ?? '']
          for (const turn of session.turns ?? []) {
            if (typeof turn.text === 'string') texts.push(turn.text)
            for (const result of turn.toolResults ?? []) {
              if (typeof result.content === 'string') texts.push(result.content)
            }
          }
          const haystack = texts.join('\n')
          const lower = haystack.toLowerCase()
          const tokens = tokenize(lower)
          const tokenCounts = new Map<string, number>()
          for (let ti = 0; ti < tokens.length; ti++) {
            const tok = tokens[ti]
            tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1)
          }
          const startedAt = session.startedAt ?? null
          const startedAtMs = startedAt ? Date.parse(startedAt) || 0 : 0
          doc = {
            size: st.size,
            mtime: st.mtime,
            skippedBig: false,
            corrupt: false,
            id,
            title: session.title ?? null,
            titleLower: (session.title ?? '').toLowerCase(),
            startedAt,
            startedAtMs,
            haystack,
            lower,
            tokenCounts,
            docLen: tokens.length,
          }
        }
      }
      cache.docs.set(file, doc)
    }
    if (doc.skippedBig) {
      skippedBig++
    } else if (!doc.corrupt) {
      activeDocs.push(doc)
      totalLen += doc.docLen
      for (const tok of doc.tokenCounts.keys()) {
        docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1)
      }
    }
  }

  // Keep per-VFS cache bounded when older sessions rotate out
  if (cache.docs.size > MAX_HISTORY_SCANNED + 32) {
    const activeSet = new Set(files)
    for (const key of cache.docs.keys()) {
      if (!activeSet.has(key)) cache.docs.delete(key)
    }
  }

  cache.lastRev = rev
  cache.activeDocs = activeDocs
  cache.activeSkippedBig = skippedBig
  cache.avgDocLen = activeDocs.length > 0 ? Math.max(1, totalLen / activeDocs.length) : 1
  cache.docFreq = docFreq
}

/** sessions skipped by the per-file size cap on the last search (receipt) */
let lastSkippedBig = 0
export function lastHistorySkippedBig(): number {
  return lastSkippedBig
}

export interface HistoryHit {
  sessionId: string
  title: string | null
  startedAt: string | null
  snippet: string
  score: number
}

const SNIPPET_RADIUS = 140
const BM25_K1 = 1.5
const BM25_B = 0.75

function snippetAround(text: string, index: number): string {
  const start = Math.max(0, index - SNIPPET_RADIUS)
  const end = Math.min(text.length, index + SNIPPET_RADIUS)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`
}

/**
 * Cross-thread BM25 full-text search over saved sessions (prompts, titles,
 * turns, and tool results), ranked by BM25 relevance + title weighting + recency.
 */
export function searchHistory(vfs: Vfs, query: string, limit = 8): HistoryHit[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return []
  const terms = needle.split(/\s+/).filter((t) => t.length > 1)
  if (terms.length === 0) return []

  const cache = getCache(vfs)
  syncCache(vfs, cache)
  lastSkippedBig = cache.activeSkippedBig

  const docs = cache.activeDocs
  const N = docs.length
  if (N === 0) return []
  const avgLen = cache.avgDocLen
  const now = Date.now()
  const scored: { doc: IndexedSession; score: number; first: number }[] = []

  for (let i = 0; i < N; i++) {
    const doc = docs[i]
    const lower = doc.lower
    let score = 0
    let first = -1

    for (let t = 0; t < terms.length; t++) {
      const term = terms[t]
      const exactTf = doc.tokenCounts.get(term) ?? 0
      const at = lower.indexOf(term)
      if (at !== -1 && (first === -1 || at < first)) first = at

      if (exactTf > 0) {
        const df = cache.docFreq.get(term) ?? 1
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
        const bm25 = idf * ((exactTf * (BM25_K1 + 1)) / (exactTf + BM25_K1 * (1 - BM25_B + BM25_B * (doc.docLen / avgLen))))
        score += bm25
      } else if (at !== -1) {
        // Substring fallback (e.g. camelCase identifiers, partial paths)
        let count = 0
        let pos = at
        while (pos !== -1 && count < 10) {
          count++
          pos = lower.indexOf(term, pos + term.length)
        }
        score += 0.6 * Math.log(1 + count)
      }
      if (doc.titleLower.includes(term)) score += 2.5
    }

    if (score === 0) continue
    // Exact multi-word phrase bonus
    if (terms.length > 1 && lower.includes(needle)) score *= 1.35
    // Gentle recency boost (sessions within the last 7 days get up to +15%)
    if (doc.startedAtMs > 0) {
      const ageDays = Math.max(0, (now - doc.startedAtMs) / 86_400_000)
      score *= 1 + 0.15 / (1 + ageDays / 7)
    }
    scored.push({ doc, score: Number(score.toFixed(4)), first })
  }

  scored.sort((a, b) => b.score - a.score || String(b.doc.startedAt).localeCompare(String(a.doc.startedAt)))
  const capped = Math.max(1, Math.min(20, limit))
  const top = scored.slice(0, capped)
  return top.map(({ doc, score, first }) => {
    const rawSnippet =
      first === -1 ? doc.haystack.slice(0, 200).replace(/\s+/g, ' ') : snippetAround(doc.haystack, first)
    return {
      sessionId: doc.id,
      title: doc.title,
      startedAt: doc.startedAt,
      snippet: redactSecrets(rawSnippet),
      score,
    }
  })
}

/**
 * Hermes-style trajectory export: converts a persisted session into clean,
 * secret-redacted ShareGPT JSON or JSONL for evaluation, replay, or fine-tuning.
 */
export function exportSessionTrajectory(
  vfs: Vfs,
  sessionId: string,
  format: 'sharegpt' | 'jsonl' = 'sharegpt',
): { ok: true; content: string; turns: number } | { error: string } {
  const loaded = loadSession(vfs, sessionId)
  if ('error' in loaded) return { error: loaded.error }
  const { session } = loaded
  const conversations: Array<{ from: 'human' | 'gpt' | 'tool'; value: string }> = []
  for (const turn of session.turns) {
    if (turn.role === 'user') {
      conversations.push({ from: 'human', value: redactSecrets(turn.text) })
    } else if (turn.role === 'assistant') {
      const callBlock =
        turn.toolCalls && turn.toolCalls.length > 0
          ? `\n${turn.toolCalls.map((c) => `<tool_call>${JSON.stringify({ name: c.name, arguments: c.input })}</tool_call>`).join('\n')}`
          : ''
      conversations.push({ from: 'gpt', value: redactSecrets(`${turn.text}${callBlock}`.trim()) })
    } else if (turn.role === 'tool') {
      const body =
        turn.toolResults && turn.toolResults.length > 0
          ? turn.toolResults.map((r) => `<tool_response id="${r.id}">${r.content}</tool_response>`).join('\n')
          : turn.text
      conversations.push({ from: 'tool', value: redactSecrets(body) })
    }
  }
  if (format === 'jsonl') {
    const lines = conversations.map((c, idx) =>
      JSON.stringify({ sessionId: session.id, model: session.model, step: idx + 1, ...c }),
    )
    return { ok: true, content: `${lines.join('\n')}\n`, turns: conversations.length }
  }
  const payload = {
    id: session.id,
    title: session.title ?? null,
    provider: session.provider,
    model: session.model,
    startedAt: session.startedAt,
    steps: session.steps,
    conversations,
  }
  return { ok: true, content: `${JSON.stringify(payload, null, 2)}\n`, turns: conversations.length }
}

/**
 * Compact, secret-redacted human-readable session transcript so agents can
 * inspect a prior session's work without pulling raw ShareGPT JSON.
 */
export function readSessionTranscript(
  vfs: Vfs,
  sessionId: string,
  tailTurns = 24,
): { ok: true; content: string; totalTurns: number; shownTurns: number } | { error: string } {
  const loaded = loadSession(vfs, sessionId)
  if ('error' in loaded) return { error: loaded.error }
  const { session } = loaded
  const limit = Math.max(2, Math.min(80, Math.floor(tailTurns || 24)))
  const totalTurns = session.turns.length
  const slice = totalTurns > limit ? session.turns.slice(totalTurns - limit) : session.turns

  const header: string[] = [
    `# Session ${session.id}${session.title ? ` — ${redactSecrets(session.title)}` : ''}`,
    `model: ${session.provider}/${session.model} | started: ${session.startedAt} | steps: ${session.steps}`,
  ]
  if (session.usage) {
    const u = session.usage
    header.push(
      `usage: ${u.inputTokens} in / ${u.outputTokens} out${u.cacheReadTokens > 0 ? ` (${u.cacheReadTokens} cache read)` : ''} | ${u.toolCalls} tool calls | ${u.compactions} compactions | ${Math.round(u.elapsedMs / 1000)}s`,
    )
  }
  header.push(`goal: ${redactSecrets(session.prompt.slice(0, 400))}`)
  if (totalTurns > slice.length) {
    header.push(`(showing last ${slice.length} of ${totalTurns} turns)`)
  }
  header.push('')

  const lines: string[] = [...header]
  for (const turn of slice) {
    if (turn.role === 'user') {
      lines.push(`[user] ${redactSecrets(turn.text.slice(0, 600))}`)
    } else if (turn.role === 'assistant') {
      if (turn.text.trim() !== '') lines.push(`[assistant] ${redactSecrets(turn.text.trim().slice(0, 1000))}`)
      for (const c of turn.toolCalls ?? []) {
        const argPreview =
          typeof c.input.path === 'string'
            ? c.input.path
            : typeof c.input.command === 'string'
              ? c.input.command.slice(0, 120)
              : JSON.stringify(c.input).slice(0, 120)
        lines.push(`  → ${c.name}(${redactSecrets(argPreview)})`)
      }
    } else if (turn.role === 'tool') {
      for (const r of turn.toolResults ?? []) {
        const tag = r.isError ? 'err' : 'ok'
        const body = redactSecrets(r.content.replace(/\s+/g, ' ').trim()).slice(0, 240)
        lines.push(`  ← [${tag}] ${body}`)
      }
    }
  }
  return { ok: true, content: lines.join('\n'), totalTurns, shownTurns: slice.length }
}
