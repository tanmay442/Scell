import type { Vfs } from '../../vfs/types'
import type { ShellLike } from './shell-types'
import { bashDenyReason, shellQuote } from './agent-tools'
import type { AgentHooks } from './agent'

export const HOOKS_CONFIG_PATH = '/home/user/.cell/hooks.json'
const HOOK_TIMEOUT_MS = 15_000

export interface HookRule {
  /** Optional tool name or regex pattern (e.g. "edit|write" or "bash") */
  tool?: string
  /** Shell command executed safely after substituting {{tool}}, {{path}}, {{command}}, {{sessionId}}, {{exitCode}} */
  command: string
}

export interface HooksConfig {
  preTool?: HookRule[]
  postTool?: HookRule[]
  sessionEnd?: HookRule[]
}

function matchesTool(rule: HookRule, toolName: string): boolean {
  if (!rule.tool || rule.tool.trim() === '' || rule.tool.trim() === '*') return true
  const pat = rule.tool.trim()
  if (pat === toolName) return true
  try {
    return new RegExp(`^(?:${pat})$`).test(toolName)
  } catch {
    return false
  }
}

function interpolateHookCommand(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(tool|path|command|sessionId|exitCode)\}\}/g, (_m, key: string) => shellQuote(vars[key] ?? ''))
}

function validateRuleList(raw: unknown, label: string, warnings: string[]): HookRule[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    warnings.push(`hooks.json: '${label}' must be an array`)
    return []
  }
  const out: HookRule[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!item || typeof item !== 'object') {
      warnings.push(`hooks.json: ${label}[${i}] must be an object`)
      continue
    }
    const r = item as Record<string, unknown>
    if (typeof r.command !== 'string' || r.command.trim() === '') {
      warnings.push(`hooks.json: ${label}[${i}].command must be a non-empty string`)
      continue
    }
    if (r.tool !== undefined && typeof r.tool !== 'string') {
      warnings.push(`hooks.json: ${label}[${i}].tool must be a string`)
      continue
    }
    out.push({
      command: r.command.trim(),
      ...(typeof r.tool === 'string' && r.tool.trim() !== '' ? { tool: r.tool.trim() } : {}),
    })
  }
  return out
}

export function loadDeclarativeHooks(
  vfs: Vfs,
  shell: ShellLike,
  cwd: string,
): { hooks: AgentHooks | null; warnings: string[] } {
  const warnings: string[] = []
  let raw: string | null = null
  try {
    raw = vfs.read(HOOKS_CONFIG_PATH)
  } catch {
    return { hooks: null, warnings }
  }
  if (raw === null || raw.trim() === '') return { hooks: null, warnings }

  let parsed: Record<string, unknown>
  try {
    const decoded = JSON.parse(raw) as unknown
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      warnings.push('hooks.json: expected a JSON object')
      return { hooks: null, warnings }
    }
    parsed = decoded as Record<string, unknown>
  } catch {
    warnings.push('hooks.json: invalid JSON')
    return { hooks: null, warnings }
  }

  const preToolRules = validateRuleList(parsed.preTool, 'preTool', warnings)
  const postToolRules = validateRuleList(parsed.postTool, 'postTool', warnings)
  const sessionEndRules = validateRuleList(parsed.sessionEnd, 'sessionEnd', warnings)

  if (preToolRules.length === 0 && postToolRules.length === 0 && sessionEndRules.length === 0) {
    return { hooks: null, warnings }
  }

  const runCmd = async (rule: HookRule, vars: Record<string, string>) => {
    const cmd = interpolateHookCommand(rule.command, vars)
    const denied = bashDenyReason(cmd, cwd)
    if (denied !== null) return { denied, exitCode: 1, output: denied }
    const res = await shell.exec(cmd, cwd, undefined, { timeoutMs: HOOK_TIMEOUT_MS })
    const output = `${res.stderr}${res.stderr && res.stdout ? '\n' : ''}${res.stdout}`.trim().slice(0, 400)
    return { denied: null, exitCode: res.exitCode, output }
  }

  const hooks: AgentHooks = {}
  if (preToolRules.length > 0) {
    hooks.preTool = async (call) => {
      const pathVal = typeof call.input.path === 'string' ? call.input.path : ''
      const cmdVal = typeof call.input.command === 'string' ? call.input.command : ''
      for (const rule of preToolRules) {
        if (!matchesTool(rule, call.name)) continue
        const res = await runCmd(rule, { tool: call.name, path: pathVal, command: cmdVal })
        if (res.denied !== null) return { block: true, reason: `hook denied by safety policy: ${res.denied}` }
        if (res.exitCode !== 0) {
          return { block: true, reason: res.output || `preTool hook exited ${res.exitCode}` }
        }
      }
      return undefined
    }
  }
  if (postToolRules.length > 0) {
    hooks.postTool = async (call, result) => {
      const pathVal = typeof call.input.path === 'string' ? call.input.path : ''
      const cmdVal = typeof call.input.command === 'string' ? call.input.command : ''
      for (const rule of postToolRules) {
        if (!matchesTool(rule, call.name)) continue
        await runCmd(rule, { tool: call.name, path: pathVal, command: cmdVal, exitCode: result.isError ? '1' : '0' }).catch(() => undefined)
      }
    }
  }
  if (sessionEndRules.length > 0) {
    hooks.sessionEnd = async (info) => {
      for (const rule of sessionEndRules) {
        await runCmd(rule, { sessionId: info.sessionId, exitCode: String(info.exitCode) }).catch(() => undefined)
      }
    }
  }

  return { hooks, warnings }
}

export function mergeAgentHooks(first?: AgentHooks | null, second?: AgentHooks | null): AgentHooks | undefined {
  if (!first && !second) return undefined
  if (!first) return second ?? undefined
  if (!second) return first
  return {
    preTool: async (call) => {
      const r1 = first.preTool ? await first.preTool(call) : undefined
      if (r1?.block) return r1
      return second.preTool ? await second.preTool(call) : undefined
    },
    postTool: async (call, result) => {
      if (first.postTool) await first.postTool(call, result)
      if (second.postTool) await second.postTool(call, result)
    },
    preCompact: async (chars) => {
      if (first.preCompact) await first.preCompact(chars)
      if (second.preCompact) await second.preCompact(chars)
    },
    sessionEnd: async (info) => {
      if (first.sessionEnd) await first.sessionEnd(info)
      if (second.sessionEnd) await second.sessionEnd(info)
    },
  }
}
