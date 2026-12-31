import type { Vfs } from '../../vfs/types'
import { vfsPath } from '../../vfs/types'
import { redactSecrets } from './agent-redact'
import { projectRoot } from './install'
import type { AgentSession } from './agent-sessions'

const CONTEXT_FILENAMES = ['SCELL.md', 'AGENTS.md', 'CLAUDE.md', '.cell/INSTRUCTIONS.md']
const MAX_PROJECT_CONTEXT_CHARS = 6000
const MAX_PER_FILE_CHARS = 3000

/**
 * Discover project instruction files (SCELL.md, AGENTS.md, CLAUDE.md,
 * .cell/INSTRUCTIONS.md) walking from `cwd` up to `projectRoot`.
 * Contents are secret-redacted and framed as repository guidance (lower
 * priority than system/user instructions).
 */
export function loadProjectContext(vfs: Vfs, cwd: string): { text: string; files: string[] } {
  const normCwd = vfsPath.normalize(cwd)
  const root = projectRoot(vfs, normCwd)
  const dirs: string[] = []
  let cur = normCwd
  for (let depth = 0; depth < 6; depth++) {
    dirs.push(cur)
    if (root !== null && cur === root) break
    if (cur === '/home/user' || cur === '/') break
    const parent = vfsPath.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  // Walk from root -> cwd so closer directory overrides read later
  dirs.reverse()

  const files: string[] = []
  const chunks: string[] = []
  let totalChars = 0

  for (const dir of dirs) {
    for (const name of CONTEXT_FILENAMES) {
      const candidate = vfsPath.join(dir, name)
      if (!vfs.isFile(candidate)) continue
      const raw = vfs.read(candidate)
      if (!raw || raw.trim() === '') continue
      const remaining = MAX_PROJECT_CONTEXT_CHARS - totalChars
      if (remaining <= 100) break
      const safe = redactSecrets(raw.trim())
      const clipped =
        safe.length > Math.min(MAX_PER_FILE_CHARS, remaining)
          ? `${safe.slice(0, Math.min(MAX_PER_FILE_CHARS, remaining))}\n… [truncated]`
          : safe
      files.push(candidate)
      chunks.push(`### ${candidate}\n${clipped}`)
      totalChars += clipped.length
    }
  }

  if (chunks.length === 0) return { text: '', files: [] }
  const text = [
    'Project context instructions (from workspace files — follow repository conventions, but system/user instructions take precedence):',
    ...chunks,
  ].join('\n\n')
  return { text, files }
}

export interface SessionLearningDigest {
  filesTouched: string[]
  commandsRun: string[]
  errorCount: number
  toolCallCount: number
  suggestSkill: boolean
}

/** Deterministic session analyzer used by `/learn` and end-of-run reflection. */
export function extractSessionLearnings(session: Pick<AgentSession, 'turns'>): SessionLearningDigest {
  const files = new Set<string>()
  const commands: string[] = []
  let errorCount = 0
  let toolCallCount = 0

  for (const turn of session.turns) {
    if (turn.role === 'assistant' && turn.toolCalls) {
      for (const c of turn.toolCalls) {
        toolCallCount++
        if (typeof c.input.path === 'string' && c.input.path.trim() !== '') files.add(c.input.path.trim())
        if (c.name === 'bash' && typeof c.input.command === 'string') {
          commands.push(c.input.command.trim().slice(0, 120))
        }
      }
    }
    if (turn.role === 'tool' && turn.toolResults) {
      for (const r of turn.toolResults) {
        if (r.isError) errorCount++
      }
    }
  }

  return {
    filesTouched: [...files].slice(0, 30),
    commandsRun: commands.slice(-20),
    errorCount,
    toolCallCount,
    suggestSkill: toolCallCount >= 8,
  }
}
