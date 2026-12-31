import type { Vfs } from '../../vfs/types'

/**
 * Hermes-style durable cross-session memory + persistent user profile modeling:
 * - Structured categorized memories (`preference`, `profile`, `project`, `workflow`, `fact`)
 *   with IDs, tags, search, update, and delete — 100% backwards-compatible with
 *   legacy `{ facts: [{ text, addedAt }] }` files.
 * - Local User Profile (`~/.cell/profile.json`): persistent working model of user
 *   preferences, primary tech stack, communication style, and workflow habits.
 */
export const MEMORY_PATH = '/home/user/.cell/memory.json'
export const BOT_PATH = '/home/user/.cell/bot.json'
export const PROFILE_PATH = '/home/user/.cell/profile.json'
export const MEMORY_MD_PATH = '/home/user/.cell/MEMORY.md'
export const USER_MD_PATH = '/home/user/.cell/USER.md'

const MAX_FACTS = 100
const MAX_FACT_CHARS = 500
/** facts attached to every system prompt stay small enough to be free */
const PROMPT_FACT_BUDGET = 1500
const PROFILE_PROMPT_BUDGET = 800

export type MemoryCategory = 'preference' | 'profile' | 'project' | 'workflow' | 'fact'

const VALID_CATEGORIES = new Set<MemoryCategory>(['preference', 'profile', 'project', 'workflow', 'fact'])

export interface MemoryFact {
  id?: string
  text: string
  category?: MemoryCategory
  tags?: string[]
  addedAt: string
  updatedAt?: string
}

export interface UserProfile {
  role?: string
  communicationStyle?: string
  preferredStack?: string[]
  workflows?: string[]
  notes?: string
  updatedAt?: string
}

export interface BotIdentity {
  /** display name the agent uses for itself ("Cell" unless changed) */
  name: string
  /** IANA timezone for reminders, briefs and "later today" math */
  timezone: string
}

function makeMemoryId(): string {
  const bytes = [...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `mem-${Date.now().toString(36)}-${bytes}`
}

export function defaultBotIdentity(): BotIdentity {
  return { name: 'Cell', timezone: 'UTC' }
}

/** Bot identity: tolerant read, defaults when absent or malformed. */
export function readBotIdentity(vfs: Vfs): BotIdentity {
  const fallback = defaultBotIdentity()
  let raw: string | null = null
  try {
    raw = vfs.read(BOT_PATH)
  } catch {
    return fallback
  }
  if (raw === null) return fallback
  try {
    const parsed = JSON.parse(raw) as Partial<BotIdentity>
    return {
      name: typeof parsed.name === 'string' && parsed.name.trim() !== '' ? parsed.name.trim().slice(0, 40) : fallback.name,
      timezone: typeof parsed.timezone === 'string' && parsed.timezone.trim() !== '' ? parsed.timezone.trim().slice(0, 60) : fallback.timezone,
    }
  } catch {
    return fallback
  }
}

export function writeBotIdentity(vfs: Vfs, identity: BotIdentity): void {
  vfs.write(BOT_PATH, JSON.stringify({ ...identity, updatedAt: new Date().toISOString() }, null, 2))
}

export function loadMemory(vfs: Vfs): MemoryFact[] {
  let raw: string | null = null
  try {
    raw = vfs.read(MEMORY_PATH)
  } catch {
    return []
  }
  if (raw === null) return []
  try {
    const parsed = JSON.parse(raw) as { facts?: unknown }
    if (!Array.isArray(parsed.facts)) return []
    return parsed.facts
      .filter((f): f is MemoryFact => typeof f === 'object' && f !== null && typeof (f as MemoryFact).text === 'string')
      .map((f, idx) => ({
        id: typeof f.id === 'string' && f.id !== '' ? f.id : `mem-legacy-${idx + 1}`,
        text: f.text.slice(0, MAX_FACT_CHARS),
        category: f.category && VALID_CATEGORIES.has(f.category) ? f.category : 'fact',
        ...(Array.isArray(f.tags) ? { tags: f.tags.filter((t): t is string => typeof t === 'string').slice(0, 8) } : {}),
        addedAt: typeof f.addedAt === 'string' ? f.addedAt : '',
        ...(typeof f.updatedAt === 'string' ? { updatedAt: f.updatedAt } : {}),
      }))
      .slice(0, MAX_FACTS)
  } catch {
    return []
  }
}

/** Classic injection shapes have no business as durable facts. Narrow by
 * design: only direct instruction-override phrasing is refused — broader
 * policing would false-positive on legit preferences. */
const MEMORY_REFUSALS = [
  /ignore\s+((all|previous|prior)\s+)*instructions/i,
  /disregard\s+((all|previous|prior)\s+)*(instructions|.*system prompt)/i,
  /jailbreak/i,
]

/** Keep human-readable Hermes-style MEMORY.md & USER.md mirrors in sync. */
export function syncMemoryMarkdown(vfs: Vfs): void {
  try {
    const facts = loadMemory(vfs)
    const memLines = ['# Durable Memory', '']
    for (const f of facts) {
      const cat = f.category ? `[${f.category}] ` : ''
      const tags = f.tags && f.tags.length > 0 ? ` (${f.tags.map((t) => `#${t}`).join(' ')})` : ''
      memLines.push(`- ${cat}${f.text}${tags} <!-- ${f.id ?? ''} -->`)
    }
    vfs.write(MEMORY_MD_PATH, `${memLines.join('\n')}\n`)

    const p = readUserProfile(vfs)
    const userLines = ['# User Profile', '']
    if (p.role) userLines.push(`- **Role:** ${p.role}`)
    if (p.communicationStyle) userLines.push(`- **Style:** ${p.communicationStyle}`)
    if (p.preferredStack && p.preferredStack.length > 0) userLines.push(`- **Stack:** ${p.preferredStack.join(', ')}`)
    if (p.workflows && p.workflows.length > 0) userLines.push(`- **Workflows:** ${p.workflows.join('; ')}`)
    if (p.notes) userLines.push(`- **Notes:** ${p.notes}`)
    vfs.write(USER_MD_PATH, `${userLines.join('\n')}\n`)
  } catch {
    // mirrors are best-effort
  }
}

function normalizeTokens(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .map((w) => w.replace(/^[._-]+|[._-]+$/g, ''))
    .filter((w) => w.length >= 1)
  return new Set(words)
}

function numericSignature(text: string): string {
  const nums = text.match(/\d+(?:\.\d+)?/g)
  return nums ? nums.join(',') : ''
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const w of a) if (b.has(w)) shared++
  return shared / (a.size + b.size - shared)
}

/** Pull manual edits from ~/.cell/MEMORY.md back into ~/.cell/memory.json. */
export function syncMarkdownToMemory(vfs: Vfs): { ok: true; total: number; skipped: number } | { error: string } {
  const raw = vfs.read(MEMORY_MD_PATH)
  if (raw === null) return { error: `memory sync: ${MEMORY_MD_PATH} does not exist` }
  const existing = loadMemory(vfs)
  const existingById = new Map<string, MemoryFact>()
  for (const f of existing) if (f.id) existingById.set(f.id, f)

  const next: MemoryFact[] = []
  let skipped = 0
  const seenText = new Set<string>()
  const now = new Date().toISOString()

  for (const line of raw.split('\n')) {
    const m = /^-\s+(?:\[(preference|profile|project|workflow|fact)\]\s+)?(.+?)(?:\s+<!--\s*([^>\s]*)\s*-->)?\s*$/.exec(line.trim())
    if (!m) continue
    const category: MemoryCategory = (m[1] as MemoryCategory | undefined) ?? 'fact'
    let body = m[2].trim()
    const idComment = m[3]?.trim() ?? ''
    let tags: string[] | undefined
    const tagMatch = /\s+(?:\((#[a-z0-9_-]+(?:\s+#[a-z0-9_-]+)*)\)|(#[a-z0-9_-]+(?:\s+#[a-z0-9_-]+)*))\s*$/i.exec(body)
    if (tagMatch) {
      const tagStr = tagMatch[1] ?? tagMatch[2]
      tags = tagStr.split(/\s+/).map((t) => t.slice(1).toLowerCase()).slice(0, 8)
      body = body.slice(0, tagMatch.index).trim()
    }
    if (!body || body.length > MAX_FACT_CHARS || MEMORY_REFUSALS.some((re) => re.test(body))) {
      skipped++
      continue
    }
    const key = body.toLowerCase()
    if (seenText.has(key)) continue
    seenText.add(key)
    const prev = idComment ? existingById.get(idComment) : undefined
    next.push({
      id: prev?.id ?? (idComment || makeMemoryId()),
      text: body,
      category,
      ...(tags && tags.length > 0 ? { tags } : {}),
      addedAt: prev?.addedAt ?? now,
      ...(prev && prev.text !== body ? { updatedAt: now } : prev?.updatedAt ? { updatedAt: prev.updatedAt } : {}),
    })
    if (next.length >= MAX_FACTS) break
  }

  vfs.write(MEMORY_PATH, JSON.stringify({ facts: next }, null, 2))
  syncMemoryMarkdown(vfs)
  return { ok: true, total: next.length, skipped }
}

export function saveMemoryFact(
  vfs: Vfs,
  text: string,
  opts?: { category?: MemoryCategory; tags?: string[] },
): { ok: true; total: number; id: string; duplicateOf?: string } | { error: string } {
  const clean = text.trim().replace(/\s+/g, ' ')
  if (clean === '') return { error: 'memory_save: empty fact — nothing stored' }
  if (MEMORY_REFUSALS.some((re) => re.test(clean))) {
    return { error: 'memory_save: refusing instruction-override phrasing — memory holds user facts, not directives' }
  }
  if (clean.length > MAX_FACT_CHARS) return { error: `memory_save: fact is ${clean.length} chars, cap is ${MAX_FACT_CHARS} — shorten it` }
  const category: MemoryCategory = opts?.category && VALID_CATEGORIES.has(opts.category) ? opts.category : 'fact'
  const tags = opts?.tags?.map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 8)

  const facts = loadMemory(vfs)
  const dup = facts.find((f) => f.text.toLowerCase() === clean.toLowerCase())
  if (dup) {
    return { ok: true, total: facts.length, id: dup.id ?? 'existing', duplicateOf: dup.id ?? 'existing' }
  }
  const tokens = normalizeTokens(clean)
  const cleanNums = numericSignature(clean)
  if (tokens.size >= 4) {
    const near = facts.find(
      (f) =>
        (f.category ?? 'fact') === category &&
        numericSignature(f.text) === cleanNums &&
        jaccardSimilarity(tokens, normalizeTokens(f.text)) >= 0.75,
    )
    if (near) {
      return { ok: true, total: facts.length, id: near.id ?? 'existing', duplicateOf: near.id ?? 'existing' }
    }
  }
  const id = makeMemoryId()
  facts.push({
    id,
    text: clean,
    category,
    ...(tags && tags.length > 0 ? { tags } : {}),
    addedAt: new Date().toISOString(),
  })
  while (facts.length > MAX_FACTS) facts.shift()
  vfs.write(MEMORY_PATH, JSON.stringify({ facts }, null, 2))
  syncMemoryMarkdown(vfs)
  return { ok: true, total: facts.length, id }
}

export function updateMemoryFact(
  vfs: Vfs,
  idOrMatch: string,
  nextText: string,
  opts?: { category?: MemoryCategory; tags?: string[] },
): { ok: true; id: string } | { error: string } {
  const clean = nextText.trim().replace(/\s+/g, ' ')
  if (clean === '') return { error: 'memory_update: empty text' }
  if (MEMORY_REFUSALS.some((re) => re.test(clean))) {
    return { error: 'memory_update: refusing instruction-override phrasing' }
  }
  if (clean.length > MAX_FACT_CHARS) return { error: `memory_update: text exceeds ${MAX_FACT_CHARS} chars` }

  const facts = loadMemory(vfs)
  const target = idOrMatch.trim().toLowerCase()
  const idx = facts.findIndex(
    (f) => f.id?.toLowerCase() === target || f.text.toLowerCase().includes(target),
  )
  if (idx === -1) return { error: `memory_update: no matching memory for '${idOrMatch}'` }

  facts[idx] = {
    ...facts[idx],
    text: clean,
    ...(opts?.category && VALID_CATEGORIES.has(opts.category) ? { category: opts.category } : {}),
    ...(opts?.tags ? { tags: opts.tags.map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 8) } : {}),
    updatedAt: new Date().toISOString(),
  }
  vfs.write(MEMORY_PATH, JSON.stringify({ facts }, null, 2))
  syncMemoryMarkdown(vfs)
  return { ok: true, id: facts[idx].id ?? `mem-${idx}` }
}

export function deleteMemoryFact(
  vfs: Vfs,
  idOrMatch: string,
): { ok: true; removed: number; total: number } | { error: string } {
  const target = idOrMatch.trim().toLowerCase()
  if (target === '') return { error: 'memory_delete: id or match text required' }
  const facts = loadMemory(vfs)
  const kept = facts.filter((f) => f.id?.toLowerCase() !== target && f.text.toLowerCase() !== target)
  if (kept.length === facts.length) {
    return { error: `memory_delete: no memory matched '${idOrMatch}'` }
  }
  vfs.write(MEMORY_PATH, JSON.stringify({ facts: kept }, null, 2))
  syncMemoryMarkdown(vfs)
  return { ok: true, removed: facts.length - kept.length, total: kept.length }
}

export function searchMemoryFacts(
  vfs: Vfs,
  query: string,
  opts?: { category?: MemoryCategory; limit?: number },
): MemoryFact[] {
  const facts = loadMemory(vfs)
  const q = query.trim().toLowerCase()
  const terms = q.split(/\s+/).filter(Boolean)
  const limit = Math.max(1, Math.min(50, opts?.limit ?? 15))
  const scored: Array<{ fact: MemoryFact; score: number }> = []
  for (const fact of facts) {
    if (opts?.category && fact.category !== opts.category) continue
    if (terms.length === 0) {
      scored.push({ fact, score: 1 })
      continue
    }
    const textL = fact.text.toLowerCase()
    const tagsL = (fact.tags ?? []).join(' ').toLowerCase()
    const catL = (fact.category ?? '').toLowerCase()
    let score = 0
    for (const t of terms) {
      if (textL.includes(t)) score += 3
      if (tagsL.includes(t)) score += 4
      if (catL === t) score += 2
    }
    if (score > 0) scored.push({ fact, score })
  }
  scored.sort((a, b) => b.score - a.score || (b.fact.updatedAt ?? b.fact.addedAt).localeCompare(a.fact.updatedAt ?? a.fact.addedAt))
  return scored.slice(0, limit).map((s) => s.fact)
}

/** Newest-first facts, for memory_list. */
export function listMemoryFacts(vfs: Vfs): MemoryFact[] {
  return loadMemory(vfs).slice().reverse()
}

// ---- Persistent User Profile Modeling (Hermes/Honcho-inspired) ----

export function readUserProfile(vfs: Vfs): UserProfile {
  try {
    const raw = vfs.read(PROFILE_PATH)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as UserProfile
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function updateUserProfile(
  vfs: Vfs,
  patch: Partial<UserProfile>,
): { ok: true; profile: UserProfile } | { error: string } {
  const textCheck = [patch.role, patch.communicationStyle, patch.notes, ...(patch.preferredStack ?? []), ...(patch.workflows ?? [])]
    .filter((s): s is string => typeof s === 'string')
    .join(' ')
  if (MEMORY_REFUSALS.some((re) => re.test(textCheck))) {
    return { error: 'profile_update: refusing instruction-override phrasing' }
  }
  const cur = readUserProfile(vfs)
  const next: UserProfile = {
    ...cur,
    ...(typeof patch.role === 'string' ? { role: patch.role.trim().slice(0, 120) } : {}),
    ...(typeof patch.communicationStyle === 'string' ? { communicationStyle: patch.communicationStyle.trim().slice(0, 200) } : {}),
    ...(Array.isArray(patch.preferredStack) ? { preferredStack: patch.preferredStack.map((s) => String(s).trim().slice(0, 40)).filter(Boolean).slice(0, 15) } : {}),
    ...(Array.isArray(patch.workflows) ? { workflows: patch.workflows.map((s) => String(s).trim().slice(0, 120)).filter(Boolean).slice(0, 10) } : {}),
    ...(typeof patch.notes === 'string' ? { notes: patch.notes.trim().slice(0, 400) } : {}),
    updatedAt: new Date().toISOString(),
  }
  vfs.write(PROFILE_PATH, JSON.stringify(next, null, 2))
  syncMemoryMarkdown(vfs)
  return { ok: true, profile: next }
}

export function profilePromptBlock(vfs: Vfs): string {
  const p = readUserProfile(vfs)
  const parts: string[] = []
  if (p.role) parts.push(`Role: ${p.role}`)
  if (p.communicationStyle) parts.push(`Style: ${p.communicationStyle}`)
  if (p.preferredStack && p.preferredStack.length > 0) parts.push(`Stack: ${p.preferredStack.join(', ')}`)
  if (p.workflows && p.workflows.length > 0) parts.push(`Workflows: ${p.workflows.join('; ')}`)
  if (p.notes) parts.push(`Notes: ${p.notes}`)
  if (parts.length === 0) return ''
  const block = `User profile:\n${parts.map((l) => `- ${l}`).join('\n')}`
  return block.slice(0, PROFILE_PROMPT_BUDGET)
}

/** System-prompt block: '' when empty so short sessions pay nothing. */
export function memoryPromptBlock(vfs: Vfs): string {
  const profile = profilePromptBlock(vfs)
  const facts = loadMemory(vfs)
  const sections: string[] = []
  if (profile !== '') sections.push(profile)
  if (facts.length > 0) {
    const lines: string[] = []
    let chars = 0
    for (const fact of facts) {
      const cat = fact.category && fact.category !== 'fact' ? `[${fact.category}] ` : ''
      const line = `- ${cat}${fact.text}`
      if (chars + line.length > PROMPT_FACT_BUDGET) break
      lines.push(line)
      chars += line.length + 1
    }
    const more = facts.length - lines.length
    sections.push(
      `Durable memory (facts the user taught you across sessions — honor them without re-asking):\n${lines.join('\n')}${more > 0 ? `\n(+${more} more — memory_search / memory_list to see them)` : ''}`,
    )
  }
  return sections.join('\n\n')
}
