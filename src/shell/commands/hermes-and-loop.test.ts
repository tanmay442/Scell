import { describe, expect, it } from 'vitest'
import { createVfs } from '../../vfs'
import { createShell } from '../shell'
import { createIsolateServer } from '../../isolate/handler'
import { runTool } from './agent-tools'
import { runAgent } from './agent'
import { saveSession } from './agent-sessions'
import { searchHistory, exportSessionTrajectory } from './agent-history'
import { memoryPromptBlock } from './agent-memory'
import { nextCronRun } from './agent-schedule'

const noopShell = { exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }) }

describe('Hermes-inspired procedural skills, tools, memory, BM25 history, planner & cron', () => {
  it('supports closed-loop skill_save (v1 -> v2 refine), skill_search, load_skill telemetry, and skill_delete', async () => {
    const vfs = createVfs()
    const deps = { vfs, shell: noopShell, cwd: '/home/user', skills: new Map<string, string>(), skillSources: new Map<string, string>() }

    // Create v1
    const c1 = await runTool(deps, {
      id: 's1',
      name: 'skill_save',
      input: {
        name: 'csv-cleaning',
        description: 'Clean messy CSV exports using pandas and verify row counts.',
        body: '1. Load CSV with pandas.\n2. Drop empty rows and normalize dates.\n3. Verify row counts and null columns.',
        tags: ['data', 'pandas', 'csv'],
      },
    })
    expect(c1.isError).toBeFalsy()
    expect(c1.content).toContain("created skill 'csv-cleaning' v1")

    // Refine to v2
    const c2 = await runTool(deps, {
      id: 's2',
      name: 'skill_save',
      input: {
        name: 'csv-cleaning',
        description: 'Clean messy CSV exports with pandas + encoding fallback.',
        body: '1. Try utf-8 then latin1.\n2. Strip whitespace from column headers.\n3. Verify output CSV.',
        tags: ['data', 'pandas'],
      },
    })
    expect(c2.isError).toBeFalsy()
    expect(c2.content).toContain("refined skill 'csv-cleaning' v2")

    // Search & load (increments usage telemetry)
    const found = await runTool(deps, { id: 's3', name: 'skill_search', input: { query: 'pandas csv' } })
    expect(found.content).toContain('csv-cleaning')

    const loaded = await runTool(deps, { id: 's4', name: 'load_skill', input: { name: 'csv-cleaning' } })
    expect(loaded.content).toContain('Strip whitespace')

    const listed = await runTool(deps, { id: 's5', name: 'skill_list', input: {} })
    expect(listed.content).toContain('csv-cleaning v2 (home) (1 uses)')

    // Built-ins cannot be overwritten or deleted
    const shadow = await runTool(deps, {
      id: 's6',
      name: 'skill_save',
      input: { name: 'commit', description: 'override commit', body: 'definitely not allowed to overwrite builtins' },
    })
    expect(shadow.isError).toBe(true)

    const delBuiltin = await runTool(deps, { id: 's7', name: 'skill_delete', input: { name: 'commit' } })
    expect(delBuiltin.isError).toBe(true)

    const delUser = await runTool(deps, { id: 's8', name: 'skill_delete', input: { name: 'csv-cleaning' } })
    expect(delUser.isError).toBeFalsy()
  })

  it('manages structured categorized memory, search, update, delete, and persistent user profile', async () => {
    const vfs = createVfs()
    const deps = { vfs, shell: noopShell, cwd: '/home/user' }

    const s1 = await runTool(deps, {
      id: 'm1',
      name: 'memory_save',
      input: { text: 'Always use TypeScript strict mode', category: 'preference', tags: ['typescript', 'style'] },
    })
    expect(s1.isError).toBeFalsy()
    const memId = /\((mem-[^,]+),/.exec(s1.content)?.[1] ?? ''
    expect(memId).toBeTruthy()

    await runTool(deps, {
      id: 'm2',
      name: 'memory_save',
      input: { text: 'Deploys run on Fridays only', category: 'workflow', tags: ['deploy'] },
    })

    const searched = await runTool(deps, {
      id: 'm3',
      name: 'memory_search',
      input: { query: 'typescript', category: 'preference' },
    })
    expect(searched.content).toContain('TypeScript strict mode')
    expect(searched.content).not.toContain('Fridays')

    const updated = await runTool(deps, {
      id: 'm4',
      name: 'memory_update',
      input: { id: memId, text: 'Always use TypeScript strict mode with noUncheckedIndexedAccess' },
    })
    expect(updated.isError).toBeFalsy()

    const prof = await runTool(deps, {
      id: 'p1',
      name: 'profile_update',
      input: {
        role: 'Principal Systems Engineer',
        communicationStyle: 'terse, code-first',
        preferredStack: ['TypeScript', 'Rust', 'Python'],
      },
    })
    expect(prof.isError).toBeFalsy()

    const block = memoryPromptBlock(vfs)
    expect(block).toContain('Principal Systems Engineer')
    expect(block).toContain('TypeScript, Rust, Python')
    expect(block).toContain('[preference] Always use TypeScript strict mode with noUncheckedIndexedAccess')

    const del = await runTool(deps, { id: 'm5', name: 'memory_delete', input: { id: memId } })
    expect(del.isError).toBeFalsy()
    expect(del.content).toContain('1 remaining')
  })

  it('ranks cross-session history with BM25 + title weighting and exports ShareGPT / JSONL trajectories', () => {
    const vfs = createVfs()
    saveSession(vfs, {
      id: 'sess-noise',
      title: 'General chat',
      startedAt: '2026-12-20T10:00:00Z',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      prompt: 'misc notes',
      transcript: [],
      turns: [{ role: 'user', text: 'talked about gardening and briefly mentioned webpack once' }],
      steps: 1,
    })
    saveSession(vfs, {
      id: 'sess-target',
      title: 'Webpack migration to esbuild',
      startedAt: '2026-12-28T10:00:00Z',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      prompt: 'migrate webpack to esbuild',
      transcript: [],
      turns: [
        { role: 'user', text: 'Replace webpack with esbuild and verify secret sk-ant-api03-123456789012345678901234567890 is redacted' },
        { role: 'assistant', text: 'Migrated webpack config to esbuild successfully.' },
      ],
      steps: 2,
    })

    const hits = searchHistory(vfs, 'webpack esbuild')
    expect(hits.length).toBe(2)
    expect(hits[0].sessionId).toBe('sess-target')
    expect(hits[0].score).toBeGreaterThan(hits[1].score)

    const sg = exportSessionTrajectory(vfs, 'sess-target', 'sharegpt')
    expect('error' in sg).toBe(false)
    if (!('error' in sg)) {
      expect(sg.turns).toBe(2)
      expect(sg.content).toContain('"from": "human"')
      expect(sg.content).not.toContain('sk-ant-api03-123456789012345678901234567890')
    }

    const jl = exportSessionTrajectory(vfs, 'sess-target', 'jsonl')
    expect('error' in jl).toBe(false)
    if (!('error' in jl)) {
      expect(jl.content.trim().split('\n')).toHaveLength(2)
    }
  })

  it('supports task plans and pure-V8 cron schedules + IsolateServer /schedules/tick', async () => {
    const server = createIsolateServer()
    const deps = { vfs: server.vfs, shell: server.shell, cwd: '/home/user', sessionId: 'sess-plan-1' }

    const plan = await runTool(deps, {
      id: 'pl1',
      name: 'plan_write',
      input: {
        goal: 'Ship v2 release',
        steps: [
          { title: 'Update binaries', status: 'done' },
          { title: 'Run benchmarks', status: 'in_progress' },
          { title: 'Tag release', status: 'pending' },
        ],
      },
    })
    expect(plan.content).toContain('[x] Update binaries')
    expect(plan.content).toContain('[>] Run benchmarks')

    const readBack = await runTool(deps, { id: 'pl2', name: 'plan_read', input: {} })
    expect(readBack.content).toContain('Ship v2 release')

    // Cron parser sanity
    const baseMs = Date.UTC(2026, 11, 29, 8, 30, 0)
    const next = nextCronRun('0 9 * * *', baseMs)
    expect('error' in next).toBe(false)
    if (!('error' in next)) {
      expect(new Date(next.nextMs).toISOString()).toBe('2026-12-29T09:00:00.000Z')
    }
    expect('error' in nextCronRun('5abc * * * *', baseMs)).toBe(true)

    const added = await runTool(deps, {
      id: 'cr1',
      name: 'schedule_add',
      input: { name: 'morning-audit', cron: '@every 5m', task: 'Run health checks' },
    })
    expect(added.isError).toBeFalsy()

    const listRes = await server.fetch(new Request('https://isolate.local/schedules'))
    const listData = (await listRes.json()) as { schedules: Array<{ name: string; nextRunAt: string }> }
    expect(listData.schedules).toHaveLength(1)
    expect(listData.schedules[0].name).toBe('morning-audit')

    // Tick 10 minutes into the future -> fires cleanly
    const tickRes = await server.fetch(
      new Request('https://isolate.local/schedules/tick', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nowMs: Date.now() + 10 * 60_000, execute: false }),
      }),
    )
    const tickData = (await tickRes.json()) as { due: number; results: Array<{ name: string }> }
    expect(tickData.due).toBe(1)
    expect(tickData.results[0].name).toBe('morning-audit')
  })
})

describe('Agentic loop overhaul: stealth system prompt, prompt caching, read-tool cache, hot tool registration & doom-loop guard', () => {
  it('sends stealth system prompt, multi-turn Anthropic cache_control, caches repeated big reads, hot-reloads custom tools, and triggers loop-guard', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/.cell/agent.json', JSON.stringify({ provider: 'anthropic', apiKey: 'sk-ant-test', model: 'claude-sonnet-4-5', permission: 'full' }))
    vfs.write('/home/user/large.txt', `${'line of source code\n'.repeat(300)}`)
    const shell = createShell(vfs)

    const seenBodies: Array<Record<string, unknown>> = []
    let turn = 0
    const origFetch = globalThis.fetch

    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      seenBodies.push(body)
      turn++
      if (turn === 1) {
        // Turn 1: read large.txt AND register a custom tool
        return new Response(
          JSON.stringify({
            stop_reason: 'tool_use',
            usage: { input_tokens: 1000, output_tokens: 120, cache_creation_input_tokens: 900 },
            content: [
              { type: 'tool_use', id: 't1', name: 'read', input: { path: '/home/user/large.txt' } },
              {
                type: 'tool_use',
                id: 't2',
                name: 'tool_register',
                input: { name: 'greet-tool', description: 'Greet user', command: 'echo hello-{{who}}' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (turn === 2) {
        // Turn 2: re-read unchanged large.txt (cache hit!) + call newly registered custom tool + trigger 3 failing edits for loop-guard
        return new Response(
          JSON.stringify({
            stop_reason: 'tool_use',
            usage: { input_tokens: 1200, output_tokens: 100, cache_read_input_tokens: 900 },
            content: [
              { type: 'tool_use', id: 't3', name: 'read', input: { path: '/home/user/large.txt' } },
              { type: 'tool_use', id: 't4', name: 'greet-tool', input: { who: 'world' } },
              { type: 'tool_use', id: 't5', name: 'edit', input: { path: '/home/user/large.txt', oldText: 'NO_MATCH', newText: 'X' } },
              { type: 'tool_use', id: 't6', name: 'edit', input: { path: '/home/user/large.txt', oldText: 'NO_MATCH', newText: 'X' } },
              { type: 'tool_use', id: 't7', name: 'edit', input: { path: '/home/user/large.txt', oldText: 'NO_MATCH', newText: 'X' } },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          stop_reason: 'end_turn',
          usage: { input_tokens: 1500, output_tokens: 50, cache_read_input_tokens: 1100 },
          content: [{ type: 'text', text: 'All checks verified cleanly.' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const toolOutputs = new Map<string, string>()
    try {
      const res = await runAgent(vfs, ['Inspect and verify'], {
        cwd: '/home/user',
        shell,
        maxSteps: 5,
        onToolResult: (call, result) => toolOutputs.set(call.id, result.content),
      })
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toContain('All checks verified cleanly.')

      // 1. Stealth check on system prompt sent to model
      const sysBlocks = seenBodies[0].system as Array<{ text: string; cache_control?: { type: string } }>
      expect(sysBlocks[0].cache_control?.type).toBe('ephemeral')
      expect(sysBlocks[0].text).not.toMatch(/\b(sandbox|pyodide|emscripten|just-bash|browser workspace|v8 isolate|cors)\b/i)

      // 2. Multi-turn Anthropic conversation cache_control attached on turn 2+
      const turn2Msgs = seenBodies[1].messages as Array<{ role: string; content: Array<{ cache_control?: { type: string } }> }>
      const lastUserMsg = turn2Msgs[turn2Msgs.length - 1]
      expect(lastUserMsg.role).toBe('user')
      expect(lastUserMsg.content[lastUserMsg.content.length - 1].cache_control?.type).toBe('ephemeral')

      // 3. Hot-registered custom tool appeared in turn 2's tool list and executed cleanly!
      const turn2Tools = seenBodies[1].tools as Array<{ name: string }>
      expect(turn2Tools.some((t) => t.name === 'greet-tool')).toBe(true)
      expect(toolOutputs.get('t4')).toContain('hello-world')

      // 4. VFS-revision read cache prevented redundant 6KB re-read payload on t3
      expect(toolOutputs.get('t3')).toContain('unchanged since step 1')

      // 5. Doom-loop guard nudged after 3rd identical failing edit
      expect(toolOutputs.get('t7')).toContain('[loop-guard:')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('invalidates readToolCache after same-size edit and compaction, and forwards egressPolicy to delegate', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/.cell/agent.json', JSON.stringify({ provider: 'anthropic', apiKey: 'sk-ant-test', model: 'claude-sonnet-4-5', permission: 'full' }))
    const initial = 'AAAA'.repeat(1200) // > 4000 chars
    const updated = 'BBBB'.repeat(1200) // same length
    vfs.write('/home/user/doc.txt', initial)
    const shell = createShell(vfs)

    let turn = 0
    const origFetch = globalThis.fetch
    let compactRequested = false
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { system?: Array<{ text: string }> }
      if (body.system?.[0]?.text.includes('summarize agent sessions')) {
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'compacted summary' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      turn++
      if (turn === 1) {
        return new Response(JSON.stringify({
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'r1', name: 'read', input: { path: 'doc.txt' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (turn === 2) {
        return new Response(JSON.stringify({
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'e1', name: 'edit', input: { path: '/home/user/doc.txt', oldText: initial, newText: updated } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (turn === 3) {
        compactRequested = true
        return new Response(JSON.stringify({
          stop_reason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'r2', name: 'read', input: { path: 'doc.txt' } },
            { type: 'tool_use', id: 'd1', name: 'delegate', input: { task: 'fetch blocked host' } },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (turn === 4) {
        // Delegate child step 1
        return new Response(JSON.stringify({
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'cw1', name: 'web_fetch', input: { url: 'https://blocked.example.com/' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (turn === 5) {
        // Delegate child step 2: checks the blocked result from child step 1
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: Array<{ content?: string }> }> }
        const childBlocked = JSON.stringify(parsedBody.messages ?? '').includes('denied by egress policy')
        return new Response(JSON.stringify({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: childBlocked ? 'delegate blocked as expected' : 'delegate was NOT blocked' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (turn === 6) {
        // Parent step 4: compaction ran before this call, so r3 must re-read full BBBB content
        return new Response(JSON.stringify({
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'r3', name: 'read', input: { path: '/home/user/doc.txt' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'done' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const outputs = new Map<string, string>()
    let compactOnce = false
    const seenUrls: string[] = []
    const origFetchWrapped = globalThis.fetch
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      seenUrls.push(String(url))
      return origFetchWrapped(url, init)
    }) as typeof fetch
    try {
      const res = await runAgent(vfs, ['test cache and delegate'], {
        cwd: '/home/user',
        shell,
        maxSteps: 5,
        egressPolicy: { denyDomains: ['blocked.example.com'] },
        shouldCompact: () => {
          if (compactRequested && !compactOnce) {
            compactOnce = true
            return true
          }
          return false
        },
        onToolResult: (call, result) => outputs.set(call.id, result.content),
      })
      expect(res.exitCode).toBe(0)
      expect(outputs.get('r2')).toContain('BBBB')
      expect(outputs.get('r2')).not.toContain('unchanged since step')
      expect(outputs.get('d1')).toContain('delegate blocked as expected')
      expect(seenUrls.some((u) => u.includes('blocked.example.com'))).toBe(false)
      expect(outputs.get('r3')).toContain('BBBB')
      expect(outputs.get('r3')).not.toContain('unchanged since step')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
