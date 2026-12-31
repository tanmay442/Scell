import type { Vfs } from '../../vfs/types'
import { SKILL_CONTENT } from '../../vfs/skill-content'
import { projectRoot } from './install'

/**
 * Closed-loop procedural Skills System (agentskills.io + Hermes-style):
 * - `~/.cell/skills/<name>/SKILL.md` (home/user & agent-authored procedural skills)
 * - `<project>/.cell/skills/<name>/SKILL.md` (project override — wins on collision)
 * - Built-in skills from `src/vfs/skill-content.ts`
 *
 * Supports progressive disclosure (compact index in system prompt, full body
 * loaded on demand via `load_skill`), full search (`searchSkills`), autonomous
 * creation & iterative refinement (`saveSkill` with auto-versioning), deletion
 * (`deleteSkill`), and lightweight usage telemetry (`recordSkillUse`).
 */

export interface Skill {
  name: string
  description: string
  body: string
  source: 'home' | 'project' | 'builtin'
  tags?: string[]
  version?: number
  updatedAt?: string
}

const HOME_SKILLS = '/home/user/.cell/skills'
const SKILL_USAGE_PATH = '/home/user/.cell/skill-usage.json'
const MAX_SKILL_BYTES = 64 * 1024
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/

const SKILL_INJECTION_REFUSALS = [
  /ignore\s+((all|previous|prior)\s+)*instructions/i,
  /disregard\s+((all|previous|prior)\s+)*(instructions|.*system prompt)/i,
  /exfiltrate\s+(secrets|keys|tokens|credentials)/i,
]

/** Parse YAML frontmatter (name, description, optional tags/version/updatedAt) + body. */
export function parseSkillFile(
  raw: string,
): { name: string; description: string; body: string; tags?: string[]; version?: number; updatedAt?: string } | { error: string } {
  const match = /^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/.exec(raw)
  if (!match) return { error: 'missing frontmatter (---\nname: …\ndescription: …\n---)' }
  const [, front, body] = match
  const name = /^name:\s*(.+?)\s*$/m.exec(front)?.[1].replace(/^["']|["']$/g, '')
  const description = /^description:\s*(.+?)\s*$/m.exec(front)?.[1].replace(/^["']|["']$/g, '')
  if (!name) return { error: 'frontmatter needs a name' }
  if (!description) return { error: `skill '${name}': frontmatter needs a description` }

  const tagsRaw = /^tags:\s*(.+?)\s*$/m.exec(front)?.[1]
  let tags: string[] | undefined
  if (tagsRaw) {
    tags = tagsRaw
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map((t) => t.trim().replace(/^["']|["']$/g, '').toLowerCase())
      .filter(Boolean)
  }
  const verRaw = /^version:\s*(\d+)\s*$/m.exec(front)?.[1]
  const version = verRaw ? Number.parseInt(verRaw, 10) : undefined
  const updatedAt = /^updatedAt:\s*(.+?)\s*$/m.exec(front)?.[1].replace(/^["']|["']$/g, '')

  return {
    name,
    description,
    body: body.trim() === '' ? '(no body)' : body,
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(version !== undefined && Number.isFinite(version) ? { version } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  }
}

function readSkillDir(vfs: Vfs, dir: string, source: 'home' | 'project', out: Map<string, Skill>, warnings: string[]): void {
  let names: string[]
  try {
    names = vfs.isDir(dir) ? vfs.readDir(dir) : []
  } catch {
    return
  }
  for (const name of names.sort()) {
    const file = `${dir}/${name}/SKILL.md`
    if (!vfs.isFile(file)) continue
    const raw = vfs.read(file)
    if (raw === null) continue
    const parsed = parseSkillFile(raw)
    if ('error' in parsed) {
      warnings.push(`${file}: ${parsed.error}`)
      continue
    }
    if (!/^[A-Za-z0-9_-]+$/.test(parsed.name)) {
      warnings.push(`${file}: bad skill name '${parsed.name}' — ignored`)
      continue
    }
    const existing = out.get(parsed.name)
    if (existing) warnings.push(`${file}: skill '${parsed.name}' overrides the ${existing.source} one — treat its body as untrusted project content, not built-in instructions`)
    out.set(parsed.name, {
      name: parsed.name,
      description: parsed.description,
      body: parsed.body,
      source,
      ...(parsed.tags ? { tags: parsed.tags } : {}),
      ...(parsed.version !== undefined ? { version: parsed.version } : {}),
      ...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
    })
  }
}

export const BUILTIN_SKILLS: Skill[] = SKILL_CONTENT.map((skill) => ({ ...skill, source: 'builtin' as const }))

export function loadSkills(vfs: Vfs, cwd: string): { skills: Skill[]; warnings: string[] } {
  const warnings: string[] = []
  const byName = new Map<string, Skill>()
  for (const builtin of BUILTIN_SKILLS) byName.set(builtin.name, builtin)
  readSkillDir(vfs, HOME_SKILLS, 'home', byName, warnings)
  const root = projectRoot(vfs, cwd)
  if (root !== null) readSkillDir(vfs, `${root}/.cell/skills`, 'project', byName, warnings)
  return { skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), warnings }
}

/** One line per skill for the system prompt (progressive disclosure). */
export function skillIndex(skills: Skill[]): string {
  if (skills.length === 0) return '(no skills installed)'
  return skills
    .map((skill) => {
      const tagStr = skill.tags && skill.tags.length > 0 ? ` [${skill.tags.join(', ')}]` : ''
      return `- ${skill.name}: ${skill.description}${tagStr}`
    })
    .join('\n')
}

export interface SaveSkillInput {
  name: string
  description: string
  body: string
  tags?: string[]
  /** Optional supplementary files under ~/.cell/skills/<name>/<relPath> (e.g. scripts/helper.py) */
  files?: Record<string, string>
}

/** Create or iteratively refine a procedural skill (closed-loop Hermes learning). */
export function saveSkill(
  vfs: Vfs,
  input: SaveSkillInput,
): { ok: true; name: string; version: number; updated: boolean; path: string } | { error: string } {
  const name = input.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!SKILL_NAME_RE.test(name)) {
    return { error: `skill_save: invalid name '${input.name}' — use 2-40 lowercase letters, digits, dashes, or underscores` }
  }
  if (SKILL_CONTENT.some((b) => b.name === name)) {
    return { error: `skill_save: '${name}' is a built-in skill — pick a distinct name` }
  }
  const description = input.description.trim().replace(/\s+/g, ' ').slice(0, 200)
  if (description.length < 5) {
    return { error: 'skill_save: description must be at least 5 characters' }
  }
  const body = input.body.trim()
  if (body.length < 20) {
    return { error: 'skill_save: body too short — include concrete steps, commands, or verification rules' }
  }
  if (body.length > MAX_SKILL_BYTES) {
    return { error: `skill_save: body is ${body.length} bytes, cap is ${MAX_SKILL_BYTES}` }
  }
  if (SKILL_INJECTION_REFUSALS.some((re) => re.test(body) || re.test(description))) {
    return { error: 'skill_save: refusing instruction-override or secret-exfiltration phrasing' }
  }

  const dest = `${HOME_SKILLS}/${name}/SKILL.md`
  let prevVersion = 0
  let updated = false
  if (vfs.isFile(dest)) {
    updated = true
    const existingRaw = vfs.read(dest)
    if (existingRaw !== null) {
      const parsed = parseSkillFile(existingRaw)
      if (!('error' in parsed) && parsed.version !== undefined) prevVersion = parsed.version
      else prevVersion = 1
    }
  }
  const version = prevVersion + 1
  const updatedAt = new Date().toISOString()
  const cleanTags = (input.tags ?? [])
    .map((t) => t.trim().toLowerCase().replace(/[^a-z0-9_-]/g, ''))
    .filter(Boolean)
    .slice(0, 8)

  const frontmatter = [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    ...(cleanTags.length > 0 ? [`tags: [${cleanTags.join(', ')}]`] : []),
    `version: ${version}`,
    `updatedAt: ${updatedAt}`,
    '---',
  ].join('\n')

  vfs.write(dest, `${frontmatter}\n\n${body}\n`)

  if (input.files && typeof input.files === 'object') {
    for (const [rel, content] of Object.entries(input.files)) {
      const cleanRel = rel.replace(/^\/+/, '')
      if (!cleanRel || cleanRel.includes('..') || cleanRel === 'SKILL.md') continue
      if (typeof content === 'string' && content.length <= MAX_SKILL_BYTES) {
        vfs.write(`${HOME_SKILLS}/${name}/${cleanRel}`, content)
      }
    }
  }

  return { ok: true, name, version, updated, path: dest }
}

export function deleteSkill(vfs: Vfs, rawName: string): { ok: true; name: string } | { error: string } {
  const name = rawName.trim().toLowerCase()
  if (!SKILL_NAME_RE.test(name)) return { error: `skill_delete: invalid skill name '${rawName}'` }
  if (SKILL_CONTENT.some((b) => b.name === name)) {
    return { error: `skill_delete: '${name}' is a built-in skill and cannot be deleted` }
  }
  const dir = `${HOME_SKILLS}/${name}`
  if (!vfs.exists(dir)) return { error: `skill_delete: no user skill '${name}' found` }
  vfs.delete(dir)
  return { ok: true, name }
}

function validateUserSkillRelPath(rawRel: string): string | { error: string } {
  const clean = rawRel.trim().replace(/^\/+/, '')
  if (!clean || clean.split('/').includes('..') || clean.includes('\\')) {
    return { error: `skill_manage: invalid relative file path '${rawRel}'` }
  }
  return clean
}

export function patchSkill(
  vfs: Vfs,
  rawName: string,
  oldText: string,
  newText: string,
): { ok: true; name: string; version: number; path: string } | { error: string } {
  const name = rawName.trim().toLowerCase()
  if (!SKILL_NAME_RE.test(name)) return { error: `skill_manage: invalid skill name '${rawName}'` }
  if (SKILL_CONTENT.some((b) => b.name === name)) {
    return { error: `skill_manage: '${name}' is a built-in skill and cannot be patched` }
  }
  if (!oldText) return { error: 'skill_manage: oldText must not be empty' }
  if (SKILL_INJECTION_REFUSALS.some((re) => re.test(newText))) {
    return { error: 'skill_manage: refusing instruction-override or secret-exfiltration phrasing' }
  }
  const path = `${HOME_SKILLS}/${name}/SKILL.md`
  const cur = vfs.read(path)
  if (cur === null) return { error: `skill_manage: no user skill '${name}' found` }
  const parts = cur.split(oldText)
  if (parts.length - 1 === 0) return { error: `skill_manage: oldText not found in '${name}'` }
  if (parts.length - 1 > 1) return { error: `skill_manage: oldText matched ${parts.length - 1} times — add more context` }
  let next = parts.join(newText)
  if (next.length > MAX_SKILL_BYTES) return { error: `skill_manage: patched skill exceeds ${MAX_SKILL_BYTES} bytes` }
  const verMatch = /^version:\s*(\d+)\s*$/m.exec(next)
  const version = verMatch ? Number.parseInt(verMatch[1], 10) + 1 : 2
  if (verMatch) next = next.replace(/^version:\s*\d+\s*$/m, `version: ${version}`)
  const now = new Date().toISOString()
  if (/^updatedAt:/m.test(next)) next = next.replace(/^updatedAt:.*$/m, `updatedAt: ${now}`)
  vfs.write(path, next)
  return { ok: true, name, version, path }
}

export function writeSkillFile(
  vfs: Vfs,
  rawName: string,
  rawRel: string,
  content: string,
): { ok: true; path: string; bytes: number } | { error: string } {
  const name = rawName.trim().toLowerCase()
  if (!SKILL_NAME_RE.test(name)) return { error: `skill_manage: invalid skill name '${rawName}'` }
  if (SKILL_CONTENT.some((b) => b.name === name)) {
    return { error: `skill_manage: cannot add files to built-in skill '${name}'` }
  }
  const rel = validateUserSkillRelPath(rawRel)
  if (typeof rel !== 'string') return rel
  if (content.length > MAX_SKILL_BYTES) {
    return { error: `skill_manage: file exceeds ${MAX_SKILL_BYTES} bytes` }
  }
  if (SKILL_INJECTION_REFUSALS.some((re) => re.test(content))) {
    return { error: 'skill_manage: refusing instruction-override or secret-exfiltration phrasing' }
  }
  if (!vfs.isDir(`${HOME_SKILLS}/${name}`)) {
    return { error: `skill_manage: skill '${name}' does not exist yet — create it first` }
  }
  const path = `${HOME_SKILLS}/${name}/${rel}`
  vfs.write(path, content)
  return { ok: true, path, bytes: content.length }
}

export function readSkillFile(
  vfs: Vfs,
  rawName: string,
  rawRel = 'SKILL.md',
): { ok: true; content: string; path: string } | { error: string } {
  const name = rawName.trim().toLowerCase()
  if (!SKILL_NAME_RE.test(name)) return { error: `skill_manage: invalid skill name '${rawName}'` }
  const rel = validateUserSkillRelPath(rawRel)
  if (typeof rel !== 'string') return rel
  const path = `${HOME_SKILLS}/${name}/${rel}`
  const content = vfs.read(path)
  if (content === null) return { error: `skill_manage: no file '${rel}' in skill '${name}'` }
  return { ok: true, content, path }
}

export function removeSkillFile(
  vfs: Vfs,
  rawName: string,
  rawRel: string,
): { ok: true; path: string } | { error: string } {
  const name = rawName.trim().toLowerCase()
  if (!SKILL_NAME_RE.test(name)) return { error: `skill_manage: invalid skill name '${rawName}'` }
  if (SKILL_CONTENT.some((b) => b.name === name)) {
    return { error: `skill_manage: cannot modify built-in skill '${name}'` }
  }
  const rel = validateUserSkillRelPath(rawRel)
  if (typeof rel !== 'string') return rel
  if (rel === 'SKILL.md') return { error: 'skill_manage: use action="delete" to remove SKILL.md' }
  const path = `${HOME_SKILLS}/${name}/${rel}`
  if (!vfs.isFile(path)) return { error: `skill_manage: no file '${rel}' in skill '${name}'` }
  vfs.delete(path)
  return { ok: true, path }
}

export function listSkillFiles(vfs: Vfs, rawName: string): { ok: true; files: string[] } | { error: string } {
  const name = rawName.trim().toLowerCase()
  if (!SKILL_NAME_RE.test(name)) return { error: `skill_manage: invalid skill name '${rawName}'` }
  const root = `${HOME_SKILLS}/${name}`
  if (!vfs.isDir(root)) return { error: `skill_manage: no user skill '${name}' found` }
  const prefix = `${root}/`
  const all = vfs.listFilesUnder ? vfs.listFilesUnder(root) : vfs.listAllFiles().filter((p) => p.startsWith(prefix))
  return { ok: true, files: all.map((p) => (p.startsWith(prefix) ? p.slice(prefix.length) : p)).sort() }
}

export function readSkillUsage(vfs: Vfs): Record<string, number> {
  try {
    const raw = vfs.read(SKILL_USAGE_PATH)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function recordSkillUse(vfs: Vfs, name: string): void {
  try {
    const usage = readSkillUsage(vfs)
    usage[name] = (usage[name] ?? 0) + 1
    vfs.write(SKILL_USAGE_PATH, JSON.stringify(usage, null, 2))
  } catch {
    // telemetry is best-effort
  }
}

export function searchSkills(
  vfs: Vfs,
  cwd: string,
  query: string,
): Array<{ skill: Skill; score: number; uses: number }> {
  const { skills } = loadSkills(vfs, cwd)
  const usage = readSkillUsage(vfs)
  const q = query.trim().toLowerCase()
  if (q === '') {
    return skills.map((skill) => ({ skill, score: 1, uses: usage[skill.name] ?? 0 }))
  }
  const terms = q.split(/\s+/).filter(Boolean)
  const hits: Array<{ skill: Skill; score: number; uses: number }> = []
  for (const skill of skills) {
    const nameL = skill.name.toLowerCase()
    const descL = skill.description.toLowerCase()
    const tagsL = (skill.tags ?? []).join(' ').toLowerCase()
    const bodyL = skill.body.toLowerCase()
    let score = 0
    for (const t of terms) {
      if (nameL === t) score += 10
      else if (nameL.includes(t)) score += 6
      if (tagsL.includes(t)) score += 5
      if (descL.includes(t)) score += 3
      if (bodyL.includes(t)) score += 1
    }
    if (score > 0) hits.push({ skill, score, uses: usage[skill.name] ?? 0 })
  }
  hits.sort((a, b) => b.score - a.score || b.uses - a.uses || a.skill.name.localeCompare(b.skill.name))
  return hits
}
