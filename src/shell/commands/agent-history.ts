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
 * Per-VFS incremental parsed-document cache:
 * - Reads, parses JSON, joins turns, and lowercases each session at most ONCE
 *   per `(size, mtime)` — distinct queries never re-read or re-JSON.parse
 *   unchanged sessions
 * - Tracks `vfs.revision()` to skip directory listing and 200 `stat()` calls
 *   when nothing in the VFS has mutated since the last search
 * - Searches cached `lower` strings directly using V8's SIMD `indexOf`
 */
interface IndexedSession {
  size: number
  mtime: number
  skippedBig: boolean
  corrupt: boolean
  id: string
  title: string | null
  startedAt: string | null
  haystack: string
  lower: string
}

interface VfsHistoryCache {
  docs: Map<string, IndexedSession>
  lastRev: number
  activeDocs: IndexedSession[]
  activeSkippedBig: number
}

const historyCacheByVfs = new WeakMap<Vfs, VfsHistoryCache>()

function getCache(vfs: Vfs): VfsHistoryCache {
  let cache = historyCacheByVfs.get(vfs)
  if (cache === undefined) {
    cache = { docs: new Map(), lastRev: -1, activeDocs: [], activeSkippedBig: 0 }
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
          startedAt: null,
          haystack: '',
          lower: '',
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
            startedAt: null,
            haystack: '',
            lower: '',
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
          doc = {
            size: st.size,
            mtime: st.mtime,
            skippedBig: false,
            corrupt: false,
            id,
            title: session.title ?? null,
            startedAt: session.startedAt ?? null,
            haystack,
            lower: haystack.toLowerCase(),
          }
        }
      }
      cache.docs.set(file, doc)
    }
    if (doc.skippedBig) skippedBig++
    else if (!doc.corrupt) activeDocs.push(doc)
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
}

/** sessions skipped by the per-file size cap on the last search (receipt) */
let lastSkippedBig = 0
export function lastHistorySkippedBig(): number {
  return lastSkippedBig
}

/**
 * Cross-thread search: full-text over saved session prompts, titles and
 * turn text, newest sessions first. This is how one bot keeps "all the
 * context" — the answer to "what did we decide about X last week" lives
 * in past threads, and this finds it without resuming them.
 */
export interface HistoryHit {
  sessionId: string
  title: string | null
  startedAt: string | null
  snippet: string
  score: number
}

const SNIPPET_RADIUS = 140

function snippetAround(text: string, index: number): string {
  const start = Math.max(0, index - SNIPPET_RADIUS)
  const end = Math.min(text.length, index + SNIPPET_RADIUS)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`
}

export function searchHistory(vfs: Vfs, query: string, limit = 8): HistoryHit[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return []
  const terms = needle.split(/\s+/).filter((t) => t.length > 1)
  if (terms.length === 0) return []

  const cache = getCache(vfs)
  syncCache(vfs, cache)
  lastSkippedBig = cache.activeSkippedBig

  const docs = cache.activeDocs
  const scored: { doc: IndexedSession; score: number; first: number }[] = []

  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i]
    const lower = doc.lower
    let score = 0
    let first = -1
    for (let t = 0; t < terms.length; t++) {
      const term = terms[t]
      let at = lower.indexOf(term)
      let count = 0
      while (at !== -1 && count < 20) {
        count++
        if (first === -1 || at < first) first = at
        at = lower.indexOf(term, at + term.length)
      }
      score += count
    }
    if (score === 0) continue
    scored.push({ doc, score, first })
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
