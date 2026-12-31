import { describe, expect, it, afterEach } from 'vitest'
import { createVfs } from '../../vfs'
import { applySingleFuzzyPatch } from './agent-patch'
import { MEMORY_MD_PATH, USER_MD_PATH } from './agent-memory'
import { extractSessionLearnings, loadProjectContext } from './agent-project-context'
import { expandSlashCommand } from './agent-commands'
import { JobManager, runTool } from './agent-tools'
import { runAgent } from './agent'

const originalFetch = globalThis.fetch
const noopShell = { exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }) }

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('Fuzzy edit & V4A atomic multi-file patch', () => {
  it('matches exact, CRLF, trailing whitespace, trimmed indentation, and unicode quotes', () => {
    const exact = applySingleFuzzyPatch('const a = 1\nconst b = 2\n', 'const a = 1', 'const a = 9')
    expect('ok' in exact && exact.strategy === 'exact' && exact.content.includes('const a = 9')).toBe(true)

    const crlf = applySingleFuzzyPatch('line1\r\nline2\r\n', 'line1\nline2', 'one\ntwo')
    expect('ok' in crlf && crlf.strategy === 'crlf' && crlf.content === 'one\r\ntwo\r\n').toBe(true)

    const ws = applySingleFuzzyPatch('foo   \nbar\t\n', 'foo\nbar', 'baz\nqux')
    expect('ok' in ws && ws.strategy === 'trailing-ws' && ws.content.startsWith('baz\nqux')).toBe(true)

    const indent = applySingleFuzzyPatch('function f() {\n    const x = 1\n    return x\n}\n', 'const x = 1\nreturn x', 'const x = 2\nreturn x')
    expect('ok' in indent && indent.strategy === 'trimmed-lines' && indent.content.includes('    const x = 2\n    return x')).toBe(true)

    const uni = applySingleFuzzyPatch("const msg = \u201chello \u2014 world\u201d\n", 'const msg = "hello - world"', 'const msg = "hi"')
    expect('ok' in uni && uni.strategy === 'unicode' && uni.content.includes('const msg = "hi"')).toBe(true)
  })

  it('applies V4A add/update/move/delete atomically and rolls back on error or protected path', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/app/old.ts', 'export const a = 1\nexport const b = 2\n')
    vfs.write('/home/user/app/drop.ts', 'bye')
    vfs.write('/home/user/.cell/agent.json', '{"secret":1}')

    // Atomic failure when second op hits protected path
    const badPatch = [
      '*** Begin Patch',
      '*** Add File: /home/user/app/new.ts',
      '+export const created = true',
      '*** Update File: /home/user/.cell/agent.json',
      '@@',
      '-{"secret":1}',
      '+{"hacked":true}',
      '*** End Patch',
    ].join('\n')
    const failed = await runTool({ vfs, shell: noopShell, cwd: '/home/user' }, { id: 'p1', name: 'patch', input: { patch: badPatch } })
    expect(failed.isError).toBe(true)
    expect(vfs.exists('/home/user/app/new.ts')).toBe(false)
    expect(vfs.read('/home/user/.cell/agent.json')).toBe('{"secret":1}')

    // Valid atomic multi-file patch (add + update & move + delete)
    const goodPatch = [
      '*** Begin Patch',
      '*** Add File: /home/user/app/added.ts',
      '+export const ok = true',
      '*** Update File: /home/user/app/old.ts',
      '*** Move to: /home/user/app/renamed.ts',
      '@@',
      ' export const a = 1',
      '-export const b = 2',
      '+export const b = 42',
      '*** Delete File: /home/user/app/drop.ts',
      '*** End Patch',
    ].join('\n')
    const applied = await runTool({ vfs, shell: noopShell, cwd: '/home/user' }, { id: 'p2', name: 'patch', input: { patch: goodPatch } })
    expect(applied.isError).toBeFalsy()
    expect(vfs.read('/home/user/app/added.ts')).toBe('export const ok = true')
    expect(vfs.exists('/home/user/app/old.ts')).toBe(false)
    expect(vfs.read('/home/user/app/renamed.ts')).toBe('export const a = 1\nexport const b = 42\n')
    expect(vfs.exists('/home/user/app/drop.ts')).toBe(false)

    // edit with fuzzy: true
    const fuzzyEdit = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user' },
      { id: 'e1', name: 'edit', input: { path: '/home/user/app/renamed.ts', oldText: '  export const b = 42  ', newText: 'export const b = 99', fuzzy: true } },
    )
    expect(fuzzyEdit.isError).toBeFalsy()
    expect(vfs.read('/home/user/app/renamed.ts')).toContain('export const b = 99')
  })
})

describe('skill_manage bundles, MEMORY.md/USER.md mirrors, and job control', () => {
  it('supports create, patch, write_file, list_files, read_file, remove_file, delete and refuses traversal', async () => {
    const vfs = createVfs()
    const deps = { vfs, shell: noopShell, cwd: '/home/user', skills: new Map<string, string>(), skillSources: new Map<string, string>() }

    const c = await runTool(deps, {
      id: 'sm1',
      name: 'skill_manage',
      input: {
        action: 'create',
        name: 'api-audit',
        description: 'Audit REST endpoints for auth and status codes.',
        body: '1. Inspect route files.\n2. Verify 401 on protected endpoints.',
        tags: ['security', 'api'],
      },
    })
    expect(c.isError).toBeFalsy()
    expect(c.content).toContain('v1')

    const p = await runTool(deps, {
      id: 'sm2',
      name: 'skill_manage',
      input: { action: 'patch', name: 'api-audit', oldText: '401 on protected', newText: '401/403 on protected' },
    })
    expect(p.isError).toBeFalsy()
    expect(p.content).toContain('v2')

    const wf = await runTool(deps, {
      id: 'sm3',
      name: 'skill_manage',
      input: { action: 'write_file', name: 'api-audit', filePath: 'scripts/check.py', content: 'print("ok")\n' },
    })
    expect(wf.isError).toBeFalsy()

    const trav = await runTool(deps, {
      id: 'sm4',
      name: 'skill_manage',
      input: { action: 'write_file', name: 'api-audit', filePath: '../escape.txt', content: 'no' },
    })
    expect(trav.isError).toBe(true)

    const lf = await runTool(deps, { id: 'sm5', name: 'skill_manage', input: { action: 'list_files', name: 'api-audit' } })
    expect(lf.content).toContain('SKILL.md')
    expect(lf.content).toContain('scripts/check.py')

    const rf = await runTool(deps, { id: 'sm6', name: 'skill_manage', input: { action: 'read_file', name: 'api-audit', filePath: 'scripts/check.py' } })
    expect(rf.content).toContain('print("ok")')

    const rm = await runTool(deps, { id: 'sm7', name: 'skill_manage', input: { action: 'remove_file', name: 'api-audit', filePath: 'scripts/check.py' } })
    expect(rm.isError).toBeFalsy()

    const del = await runTool(deps, { id: 'sm8', name: 'skill_manage', input: { action: 'delete', name: 'api-audit' } })
    expect(del.isError).toBeFalsy()
  })

  it('keeps human-readable MEMORY.md and USER.md mirrors in sync', async () => {
    const vfs = createVfs()
    const deps = { vfs, shell: noopShell, cwd: '/home/user' }

    const s = await runTool(deps, {
      id: 'm1',
      name: 'memory_save',
      input: { text: 'Prefer pnpm over npm', category: 'preference', tags: ['tooling'] },
    })
    expect(s.isError).toBeFalsy()
    expect(vfs.read(MEMORY_MD_PATH)).toContain('[preference] Prefer pnpm over npm')

    await runTool(deps, {
      id: 'p1',
      name: 'profile_update',
      input: { role: 'Staff Engineer', preferredStack: ['TypeScript', 'V8'] },
    })
    expect(vfs.read(USER_MD_PATH)).toContain('Staff Engineer')
    expect(vfs.read(USER_MD_PATH)).toContain('TypeScript, V8')
  })

  it('supports job_poll long-poll + offset paging, job_kill, and persisted job_list merging', async () => {
    const vfs = createVfs()
    // Seed a prior-run orphaned job metadata record
    vfs.write('/home/user/.cell/jobs/job-old-1.json', JSON.stringify({ id: 'job-old-1', command: 'echo old', status: 'running', startedAt: 1 }))

    let resolveSlow!: (v: { stdout: string; stderr: string; exitCode: number }) => void
    const slowShell = {
      exec: async (cmd: string) => {
        if (cmd.includes('quick')) {
          await new Promise((r) => setTimeout(r, 30))
          return { stdout: 'ABCDEFGHIJ', stderr: '', exitCode: 0 }
        }
        return new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
          resolveSlow = resolve
        })
      },
    }
    const jobs = new JobManager(slowShell, vfs)
    const deps = { vfs, shell: slowShell, cwd: '/home/user', jobs }

    const startedQuick = await runTool(deps, { id: 'j1', name: 'job_start', input: { command: 'echo quick' } })
    const quickId = /started (\S+):/.exec(startedQuick.content)?.[1] ?? ''
    const polled = await runTool(deps, { id: 'j2', name: 'job_poll', input: { id: quickId, waitMs: 2000, offset: 0, limit: 100 } })
    expect(polled.content).toContain('done exit 0')
    expect(polled.content).toContain('ABCDEFGHIJ')

    const startedSlow = await runTool(deps, { id: 'j3', name: 'job_start', input: { command: 'sleep 999' } })
    const slowId = /started (\S+):/.exec(startedSlow.content)?.[1] ?? ''
    const killed = await runTool(deps, { id: 'j4', name: 'job_kill', input: { id: slowId } })
    expect(killed.isError).toBeFalsy()
    expect(killed.content).toContain('killed')
    resolveSlow?.({ stdout: 'late', stderr: '', exitCode: 0 })

    const listed = await runTool(deps, { id: 'j5', name: 'job_list', input: {} })
    expect(listed.content).toContain('job-old-1 stale')
    expect(listed.content).toContain(`${slowId} killed exit 130`)
  })
})

describe('Project context discovery, /learn, hooks, and parallel delegate_batch', () => {
  it('discovers AGENTS.md/SCELL.md up to projectRoot, redacts secrets, and expands /learn', () => {
    const vfs = createVfs()
    vfs.write('/home/user/repo/package.json', '{}')
    vfs.write('/home/user/repo/AGENTS.md', 'Run pnpm test before commits. key=sk-ant-secret123456789')
    vfs.write('/home/user/repo/src/SCELL.md', 'Keep src/ pure V8.')

    const ctx = loadProjectContext(vfs, '/home/user/repo/src')
    expect(ctx.files).toEqual(['/home/user/repo/AGENTS.md', '/home/user/repo/src/SCELL.md'])
    expect(ctx.text).toContain('Run pnpm test before commits')
    expect(ctx.text).toContain('Keep src/ pure V8')
    expect(ctx.text).not.toContain('sk-ant-secret123456789')

    const expanded = expandSlashCommand(vfs, '/home/user/repo', '/learn')
    expect(expanded.command).toBe('learn')
    expect(expanded.prompt).toContain('skill_manage')

    const digest = extractSessionLearnings({
      turns: [
        { role: 'assistant', text: '', toolCalls: [{ id: '1', name: 'bash', input: { command: 'pnpm test' } }] },
        { role: 'tool', text: 'err', toolResults: [{ id: '1', content: 'fail', isError: true }] },
      ],
    })
    expect(digest.commandsRun).toEqual(['pnpm test'])
    expect(digest.errorCount).toBe(1)
  })

  it('runs Lifecycle Hooks (preTool block, postTool, sessionEnd) and concurrent scoped delegate_batch', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/proj/package.json', '{}')
    vfs.write('/home/user/proj/SCELL.md', 'Always honor SCELL rules.')
    vfs.write('/home/user/.cell/agent.json', JSON.stringify({ provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-4-5' }))

    const hookEvents: string[] = []
    const workerToolLists: string[][] = []
    let turn = 0
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        system?: Array<{ text: string }>
        tools?: Array<{ name: string }>
        messages?: Array<{ content?: unknown }>
      }
      const sysText = body.system?.[0]?.text ?? ''
      expect(sysText).toContain('Always honor SCELL rules.')
      const msgStr = JSON.stringify(body.messages ?? '')
      if (msgStr.includes('Role: auditor') || msgStr.includes('Role: builder')) {
        workerToolLists.push((body.tools ?? []).map((t) => t.name))
        const role = msgStr.includes('Role: auditor') ? 'auditor' : 'builder'
        return new Response(JSON.stringify({ content: [{ type: 'text', text: `${role} complete` }] }), { status: 200 })
      }
      turn++
      if (turn === 1) {
        return new Response(
          JSON.stringify({
            content: [
              { type: 'tool_use', id: 'blk', name: 'write', input: { path: '/home/user/proj/forbidden.txt', content: 'no' } },
              {
                type: 'tool_use',
                id: 'db',
                name: 'delegate_batch',
                input: {
                  tasks: [
                    { role: 'auditor', task: 'check files', toolsets: ['readonly'], maxSteps: 3 },
                    { role: 'builder', task: 'build thing', toolsets: ['minimal'], maxSteps: 3 },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'batch done' }] }), { status: 200 })
    }) as typeof fetch

    const outputs = new Map<string, string>()
    const res = await runAgent(vfs, ['run batch'], {
      cwd: '/home/user/proj',
      shell: noopShell,
      onToolResult: (call, result) => outputs.set(call.id, result.content),
      hooks: {
        preTool: (call) => {
          hookEvents.push(`pre:${call.name}`)
          if (call.name === 'write' && String(call.input.path).includes('forbidden')) {
            return { block: true, reason: 'forbidden file' }
          }
        },
        postTool: (call, r) => {
          hookEvents.push(`post:${call.name}:${r.isError ? 'err' : 'ok'}`)
        },
        sessionEnd: (info) => {
          hookEvents.push(`end:${info.exitCode}`)
        },
      },
    })
    expect(res.exitCode).toBe(0)
    expect(outputs.get('blk')).toContain('blocked by preTool hook: forbidden file')
    expect(vfs.exists('/home/user/proj/forbidden.txt')).toBe(false)
    expect(outputs.get('db')).toContain('2/2 succeeded')
    expect(outputs.get('db')).toContain('auditor complete')
    expect(outputs.get('db')).toContain('builder complete')
    expect(workerToolLists.some((list) => list.includes('read') && !list.includes('bash'))).toBe(true)
    expect(workerToolLists.some((list) => list.includes('bash') && list.includes('write'))).toBe(true)
    expect(hookEvents).toContain('pre:write')
    expect(hookEvents).toContain('post:write:err')
    expect(hookEvents).toContain('post:delegate_batch:ok')
    expect(hookEvents).toContain('end:0')
  })
})
