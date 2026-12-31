import type { ToolInfo } from './agent-tools'

export const TOOLSET_MEMBERS: Record<string, readonly string[]> = {
  files: ['read', 'ls', 'grep', 'glob', 'outline', 'repo_map', 'diff_files', 'edit', 'multi_edit', 'patch', 'write'],
  files_readonly: ['read', 'ls', 'grep', 'glob', 'outline', 'repo_map', 'diff_files'],
  shell: ['bash', 'job_start', 'job_poll', 'job_list', 'job_kill'],
  web: ['web_search', 'web_fetch'],
  memory: ['memory_save', 'memory_list', 'memory_search', 'memory_update', 'memory_delete', 'profile_update'],
  history: ['history_search', 'history_read', 'history_export'],
  skills: ['load_skill', 'skill_list', 'skill_search', 'skill_save', 'skill_delete', 'skill_manage', 'skill_install'],
  planning: ['plan_write', 'plan_read'],
  checkpoints: ['checkpoint_save', 'checkpoint_list', 'checkpoint_diff', 'checkpoint_restore'],
  mcp: ['mcp_list', 'mcp_call'],
  automation: ['remind', 'schedule_add', 'schedule_list', 'schedule_remove', 'background_task'],
  delegation: ['delegate', 'delegate_batch'],
  tools: ['tool_list', 'tool_register', 'tool_delete'],
  gmail: ['gmail_search', 'gmail_read', 'gmail_draft', 'gmail_send'],
}

export const TOOLSET_PRESETS: Record<string, readonly string[]> = {
  all: [...Object.keys(TOOLSET_MEMBERS), 'custom'],
  coding: ['files', 'shell', 'web', 'skills', 'planning', 'checkpoints', 'memory', 'history', 'delegation', 'tools', 'custom'],
  research: ['files_readonly', 'web', 'history', 'memory', 'skills', 'planning'],
  reviewer: ['files_readonly', 'shell', 'checkpoints', 'history', 'skills', 'planning'],
  planner: ['files_readonly', 'web', 'history', 'memory', 'skills', 'planning'],
  readonly: ['files_readonly', 'history', 'skills', 'planning'],
  minimal: ['files', 'shell'],
}

function expandToken(token: string, outNames: Set<string>): { includeCustom: boolean } {
  const norm = token.trim().toLowerCase()
  if (norm === 'custom') return { includeCustom: true }
  const preset = TOOLSET_PRESETS[norm]
  if (preset) {
    let includeCustom = false
    for (const member of preset) {
      if (member === 'custom') includeCustom = true
      else {
        const tools = TOOLSET_MEMBERS[member]
        if (tools) for (const t of tools) outNames.add(t)
      }
    }
    return { includeCustom }
  }
  const group = TOOLSET_MEMBERS[norm]
  if (group) {
    for (const t of group) outNames.add(t)
    return { includeCustom: false }
  }
  if (norm !== '') outNames.add(token.trim())
  return { includeCustom: false }
}

export function filterToolEntries(entries: ToolInfo[], toolsets?: readonly string[]): ToolInfo[] {
  if (!toolsets || toolsets.length === 0) return entries

  const positives: string[] = []
  const negatives: string[] = []
  for (const raw of toolsets) {
    const t = raw.trim()
    if (!t) continue
    if (t.startsWith('-') && t.length > 1) negatives.push(t.slice(1))
    else positives.push(t)
  }

  const includedNames = new Set<string>()
  let includeCustom = false
  let includeAllBuiltins = false

  if (positives.length === 0) {
    includeAllBuiltins = true
    includeCustom = true
  } else {
    for (const pos of positives) {
      const res = expandToken(pos, includedNames)
      if (res.includeCustom) includeCustom = true
    }
  }

  const excludedNames = new Set<string>()
  let excludeCustom = false
  for (const neg of negatives) {
    const res = expandToken(neg, excludedNames)
    if (res.includeCustom) excludeCustom = true
  }

  return entries.filter((entry) => {
    if (entry.custom) {
      return includeCustom && !excludeCustom && !excludedNames.has(entry.name)
    }
    const allowed = includeAllBuiltins || includedNames.has(entry.name)
    return allowed && !excludedNames.has(entry.name)
  })
}

export function listToolsetNames(): string[] {
  return [...new Set([...Object.keys(TOOLSET_PRESETS), ...Object.keys(TOOLSET_MEMBERS), 'custom'])].sort()
}
