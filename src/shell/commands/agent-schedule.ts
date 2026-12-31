import type { Vfs } from '../../vfs/types'

/**
 * Pure-V8 Hermes-style Cron Scheduler & Task Plan Scratchpad.
 *
 * 1. Cron Scheduler (`~/.cell/schedules.json`):
 *    Standard 5-field cron expressions (`min hour dom month dow`) plus presets
 *    (`@hourly`, `@daily`, `@weekly`, `@every 15m`), pure JS timestamp calculation
 *    with zero OS cron dependencies. Integrates with `IsolateServer` `/schedules/tick`.
 *
 * 2. Task Plan Scratchpad (`~/.cell/plans/<key>.json`):
 *    Structured multi-step checklists that survive context compaction so long
 *    autonomous coding sessions never lose track of remaining subtasks.
 */

export const SCHEDULES_PATH = '/home/user/.cell/schedules.json'
const PLANS_DIR = '/home/user/.cell/plans'
const MAX_SCHEDULES = 32
const MAX_TASK_CHARS = 1000

export interface CronSchedule {
  id: string
  name: string
  cron: string
  task: string
  enabled: boolean
  createdAt: string
  lastRunAt: string | null
  nextRunAt: string
  runCount: number
}

export interface PlanStep {
  title: string
  status: 'pending' | 'in_progress' | 'done' | 'blocked'
  notes?: string
}

export interface TaskPlan {
  goal: string
  steps: PlanStep[]
  updatedAt: string
}

const CRON_PRESETS: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 9 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 9 * * 1',
  '@monthly': '0 9 1 * *',
}

function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>()
  for (const part of field.split(',')) {
    const stepParts = part.split('/')
    if (stepParts.length > 2) return null
    if (stepParts.length === 2 && !/^\d+$/.test(stepParts[1])) return null
    const step = stepParts.length === 2 ? Number.parseInt(stepParts[1], 10) : 1
    if (!Number.isInteger(step) || step <= 0) return null
    const range = stepParts[0]
    let start = min
    let end = max
    if (range !== '*') {
      if (range.includes('-')) {
        const bounds = range.split('-')
        if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) return null
        const [a, b] = bounds.map((x) => Number.parseInt(x, 10))
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) return null
        start = a
        end = b
      } else {
        if (!/^\d+$/.test(range)) return null
        const n = Number.parseInt(range, 10)
        if (!Number.isInteger(n) || n < min || n > max) return null
        start = n
        end = stepParts.length === 2 ? max : n
      }
    }
    for (let v = start; v <= end; v += step) out.add(v)
  }
  return out.size > 0 ? out : null
}

/** Validate a cron expression and compute the next UTC fire time after `fromMs`. */
export function nextCronRun(expr: string, fromMs = Date.now()): { nextMs: number; normalized: string } | { error: string } {
  const clean = expr.trim().toLowerCase()
  const everyMatch = /^@every\s+(\d+)\s*(m|min|mins|h|hr|hrs|d|day|days)$/.exec(clean)
  if (everyMatch) {
    const n = Number.parseInt(everyMatch[1], 10)
    const u = everyMatch[2]
    const mult = u.startsWith('m') ? 60_000 : u.startsWith('h') ? 3_600_000 : 86_400_000
    if (n <= 0 || n * mult < 60_000) return { error: 'cron: minimum interval is 1 minute' }
    return { nextMs: fromMs + n * mult, normalized: clean }
  }

  const expanded = CRON_PRESETS[clean] ?? clean
  const fields = expanded.split(/\s+/)
  if (fields.length !== 5) {
    return { error: `cron: expected 5 fields (min hour dom month dow) or @hourly/@daily/@weekly/@every 15m, got '${expr}'` }
  }
  const mins = parseCronField(fields[0], 0, 59)
  const hours = parseCronField(fields[1], 0, 23)
  const doms = parseCronField(fields[2], 1, 31)
  const months = parseCronField(fields[3], 1, 12)
  const dows = parseCronField(fields[4], 0, 7)
  if (!mins || !hours || !doms || !months || !dows) {
    return { error: `cron: invalid field syntax in '${expr}'` }
  }
  if (dows.has(7)) dows.add(0)

  // Advance minute by minute (jumping days/hours when possible), bounded to 366 days
  const cursor = new Date(fromMs)
  cursor.setUTCSeconds(0, 0)
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1)
  const limitMs = fromMs + 366 * 86_400_000

  while (cursor.getTime() <= limitMs) {
    if (!months.has(cursor.getUTCMonth() + 1)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1)
      cursor.setUTCHours(0, 0, 0, 0)
      continue
    }
    if (!doms.has(cursor.getUTCDate()) || !dows.has(cursor.getUTCDay())) {
      cursor.setUTCDate(cursor.getUTCDate() + 1)
      cursor.setUTCHours(0, 0, 0, 0)
      continue
    }
    if (!hours.has(cursor.getUTCHours())) {
      cursor.setUTCHours(cursor.getUTCHours() + 1, 0, 0, 0)
      continue
    }
    if (!mins.has(cursor.getUTCMinutes())) {
      cursor.setUTCMinutes(cursor.getUTCMinutes() + 1, 0, 0)
      continue
    }
    return { nextMs: cursor.getTime(), normalized: expanded }
  }
  return { error: `cron: no matching date within 366 days for '${expr}'` }
}

export function loadSchedules(vfs: Vfs): CronSchedule[] {
  try {
    const raw = vfs.read(SCHEDULES_PATH)
    if (!raw) return []
    const parsed = JSON.parse(raw) as { schedules?: unknown }
    if (!Array.isArray(parsed.schedules)) return []
    return parsed.schedules.filter(
      (s): s is CronSchedule =>
        typeof s === 'object' &&
        s !== null &&
        typeof (s as CronSchedule).id === 'string' &&
        typeof (s as CronSchedule).cron === 'string' &&
        typeof (s as CronSchedule).task === 'string',
    )
  } catch {
    return []
  }
}

function saveSchedules(vfs: Vfs, schedules: CronSchedule[]): void {
  vfs.write(SCHEDULES_PATH, JSON.stringify({ schedules }, null, 2))
}

export function addSchedule(
  vfs: Vfs,
  input: { name: string; cron: string; task: string },
  nowMs = Date.now(),
): { ok: true; schedule: CronSchedule } | { error: string } {
  const name = input.name.trim().slice(0, 60)
  if (!name) return { error: 'schedule_add: name is required' }
  const task = input.task.trim()
  if (!task) return { error: 'schedule_add: task is required' }
  if (task.length > MAX_TASK_CHARS) return { error: `schedule_add: task exceeds ${MAX_TASK_CHARS} chars` }

  const computed = nextCronRun(input.cron, nowMs)
  if ('error' in computed) return computed

  const schedules = loadSchedules(vfs)
  if (schedules.length >= MAX_SCHEDULES) return { error: `schedule_add: max ${MAX_SCHEDULES} schedules reached` }
  const rand = [...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(16).padStart(2, '0')).join('')
  const schedule: CronSchedule = {
    id: `cron-${Date.now().toString(36)}-${rand}`,
    name,
    cron: computed.normalized,
    task,
    enabled: true,
    createdAt: new Date(nowMs).toISOString(),
    lastRunAt: null,
    nextRunAt: new Date(computed.nextMs).toISOString(),
    runCount: 0,
  }
  schedules.push(schedule)
  saveSchedules(vfs, schedules)
  return { ok: true, schedule }
}

export function removeSchedule(vfs: Vfs, idOrName: string): { ok: true; removed: string } | { error: string } {
  const key = idOrName.trim().toLowerCase()
  const schedules = loadSchedules(vfs)
  const hit = schedules.find((s) => s.id.toLowerCase() === key || s.name.toLowerCase() === key)
  if (!hit) return { error: `schedule_remove: no schedule matching '${idOrName}'` }
  saveSchedules(
    vfs,
    schedules.filter((s) => s.id !== hit.id),
  )
  return { ok: true, removed: hit.id }
}

export function dueSchedules(vfs: Vfs, nowMs = Date.now()): CronSchedule[] {
  return loadSchedules(vfs).filter((s) => s.enabled && Date.parse(s.nextRunAt) <= nowMs)
}

export function markScheduleRan(vfs: Vfs, id: string, nowMs = Date.now()): CronSchedule | null {
  const schedules = loadSchedules(vfs)
  const item = schedules.find((s) => s.id === id)
  if (!item) return null
  item.lastRunAt = new Date(nowMs).toISOString()
  item.runCount = (item.runCount ?? 0) + 1
  const next = nextCronRun(item.cron, nowMs)
  if (!('error' in next)) item.nextRunAt = new Date(next.nextMs).toISOString()
  saveSchedules(vfs, schedules)
  return item
}

// ---- Task Plan Scratchpad ----

function planPath(key: string): string {
  const safe = key.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'default'
  return `${PLANS_DIR}/${safe}.json`
}

export function writePlan(vfs: Vfs, key: string, goal: string, steps: PlanStep[]): TaskPlan {
  const validStatuses = new Set(['pending', 'in_progress', 'done', 'blocked'])
  const cleanSteps: PlanStep[] = steps.slice(0, 30).map((s) => ({
    title: String(s.title ?? '').trim().slice(0, 160),
    status: validStatuses.has(s.status) ? s.status : 'pending',
    ...(typeof s.notes === 'string' && s.notes.trim() !== '' ? { notes: s.notes.trim().slice(0, 300) } : {}),
  }))
  const plan: TaskPlan = {
    goal: goal.trim().slice(0, 300),
    steps: cleanSteps,
    updatedAt: new Date().toISOString(),
  }
  vfs.write(planPath(key), JSON.stringify(plan, null, 2))
  return plan
}

export function readPlan(vfs: Vfs, key: string): TaskPlan | null {
  try {
    const raw = vfs.read(planPath(key))
    if (!raw) return null
    const parsed = JSON.parse(raw) as TaskPlan
    if (!parsed || !Array.isArray(parsed.steps)) return null
    return parsed
  } catch {
    return null
  }
}

export function formatPlan(plan: TaskPlan): string {
  const icon = (s: PlanStep['status']) => (s === 'done' ? '[x]' : s === 'in_progress' ? '[>]' : s === 'blocked' ? '[!]' : '[ ]')
  const lines = [`Goal: ${plan.goal}`]
  for (let i = 0; i < plan.steps.length; i++) {
    const st = plan.steps[i]
    lines.push(`${i + 1}. ${icon(st.status)} ${st.title}${st.notes ? ` — ${st.notes}` : ''}`)
  }
  return lines.join('\n')
}
