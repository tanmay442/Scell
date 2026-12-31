import { describe, expect, it, afterEach } from 'vitest'
import { createVfs } from '../../vfs'
import { createShell } from '../shell'
import { callModel, emptyProviderState, newProviderState } from './agent-providers'
import { applyCompaction } from './agent-context'
import { loadMemory, saveMemoryFact, syncMarkdownToMemory } from './agent-memory'
import { applySingleFuzzyPatch, applyV4aPatch } from './agent-patch'
import { HOOKS_CONFIG_PATH, loadDeclarativeHooks } from './agent-hooks'
import { loadSession } from './agent-sessions'
import { runTool } from './agent-tools'
import { runAgent } from './agent'
import { ensureAgentConfig } from '../../../server/bootstrap'

const originalFetch = globalThis.fetch
const noopShell = { exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }) }

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('Runtime stress-test regressions', () => {
  it('omits tools key when entries is empty for OpenAI, compat, and Anthropic', async () => {
    const bodies: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: 'ok' }],
          choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    await callModel({ provider: 'openai', apiKey: 'k', model: 'gpt-4o', permission: 'full' }, newProviderState('hi'), [], 'sys')
    await callModel({ provider: 'compat', apiKey: 'k', model: 'm', baseURL: 'https://example.invalid/v1', permission: 'full' }, newProviderState('hi'), [], 'sys')
    await callModel({ provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-4-5', permission: 'full' }, newProviderState('hi'), [], 'sys')

    expect(bodies).toHaveLength(3)
    for (const body of bodies) {
      expect('tools' in body).toBe(false)
    }
  })

  it('never sends empty tool_calls:[] on resumed OpenAI/compat assistant turns', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/.cell/agent.json', JSON.stringify({ provider: 'openai', apiKey: 'k', model: 'gpt-4o' }))
    const sentMessages: Array<Array<{ role?: string; tool_calls?: unknown[] }>> = []
    globalThis.fetch = (async (_url, init) => {
      const b = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role?: string; tool_calls?: unknown[] }> }
      sentMessages.push(b.messages ?? [])
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'done' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    let sid = ''
    await runAgent(vfs, ['turn 1'], { cwd: '/home/user', shell: noopShell, onSession: (id) => { if (!sid) sid = id } })
    await runAgent(vfs, ['--resume', sid, 'turn 2'], { cwd: '/home/user', shell: noopShell })

    const assistantTurn = sentMessages[1]?.find((m) => m.role === 'assistant')
    expect(assistantTurn).toBeDefined()
    expect('tool_calls' in (assistantTurn ?? {})).toBe(false)
  })

  it('sends stream_options.include_usage for compat streaming and retries once if rejected with 400', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let attempt = 0
    globalThis.fetch = (async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')))
      attempt++
      if (attempt === 1) {
        return new Response('{"error":"unknown field stream_options"}', { status: 400 })
      }
      const sse = [
        'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
        'data: [DONE]',
      ].join('\n')
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch

    const turn = await callModel(
      { provider: 'compat', apiKey: 'k', model: 'm', baseURL: 'https://example.invalid/v1', permission: 'full' },
      newProviderState('hi'),
      [],
      'sys',
      () => {},
    )
    expect('error' in turn).toBe(false)
    if (!('error' in turn)) expect(turn.text).toBe('hello')
    expect(bodies[0].stream_options).toEqual({ include_usage: true })
    expect('stream_options' in bodies[1]).toBe(false)
  })

  it('treats premature reasoning-only stream EOF as truncated and caps runaway truncation retries', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/.cell/agent.json', JSON.stringify({ provider: 'compat', apiKey: 'k', model: 'm', baseURL: 'https://example.invalid/v1' }))
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      const sse = 'data: {"choices":[{"delta":{"content":"","reasoning":"thinking"},"finish_reason":null}]}\n'
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch

    const res = await runAgent(vfs, ['do something'], { cwd: '/home/user', shell: noopShell, maxSteps: 10, onProgress: () => {} })
    expect(res.exitCode).toBe(1)
    expect(calls).toBe(4) // 3 continuation nudges, then stops on the 4th consecutive truncation
    expect(res.stdout).toContain('truncated repeatedly')
  })

  it('coalesces adjacent same-role Gemini contents and trims leading orphan tool turns during compaction', async () => {
    const state = emptyProviderState()
    const recent = [
      { role: 'tool' as const, text: 'orphan output', toolResults: [{ id: 't0', content: 'orphan' }] },
      { role: 'user' as const, text: 'next question' },
      { role: 'assistant' as const, text: 'answer' },
    ]
    const kept = applyCompaction(state, 'gemini', 'summary checkpoint', recent, (st, _prov, turns) => {
      for (const t of turns) {
        st.geminiContents.push({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: t.text }] })
      }
    })
    expect(kept[0].role).toBe('user')
    expect(kept.some((t) => t.role === 'tool')).toBe(false)

    // Verify callGemini coalesces the two consecutive user turns (summary + next question)
    let sentContents: Array<{ role: string; parts: unknown[] }> = []
    globalThis.fetch = (async (_url, init) => {
      const b = JSON.parse(String(init?.body ?? '{}')) as { contents: Array<{ role: string; parts: unknown[] }> }
      sentContents = b.contents
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    await callModel({ provider: 'gemini', apiKey: 'k', model: 'gemini-2.5-flash', permission: 'full' }, state, [], 'sys')
    expect(sentContents).toHaveLength(2)
    expect(sentContents[0].role).toBe('user')
    expect(sentContents[0].parts).toHaveLength(2)
    expect(sentContents[1].role).toBe('model')
  })

  it('does not falsely collapse distinct numbered facts in memory_save and preserves 100-fact round-trip', () => {
    const vfs = createVfs()
    for (let i = 0; i < 105; i++) {
      saveMemoryFact(vfs, `Unique technical preference number ${i} about module_${i}`, { category: 'fact' })
    }
    const facts = loadMemory(vfs)
    expect(facts).toHaveLength(100)
    expect(facts[0].text).toContain('number 5')
    expect(facts[99].text).toContain('number 104')

    const round = syncMarkdownToMemory(vfs)
    expect('ok' in round && round.total === 100).toBe(true)

    // True paraphrase without differing numbers still deduplicates
    const vfs2 = createVfs()
    const a = saveMemoryFact(vfs2, 'Prefer pnpm over npm for TypeScript projects', { category: 'preference' })
    const b = saveMemoryFact(vfs2, 'Prefer pnpm over npm for TypeScript project', { category: 'preference' })
    expect('ok' in a && 'ok' in b && b.duplicateOf === a.id && b.total === 1).toBe(true)
  })

  it('preserves literal $ tokens in fuzzy patches, handles V4A delete+add, and resists hook shell injection', async () => {
    const sp = applySingleFuzzyPatch('const x = "old"\n', '"old"', '"$1 $$ $& $\' $`"')
    expect('ok' in sp && sp.content.includes('"$1 $$ $& $\' $`"')).toBe(true)

    const vfs = createVfs()
    vfs.write('/home/user/a.txt', 'v1\n')
    const patch = ['*** Begin Patch', '*** Delete File: /home/user/a.txt', '*** Add File: /home/user/a.txt', '+reborn', '*** End Patch'].join('\n')
    const res = applyV4aPatch(vfs, patch, (p) => p, () => false)
    expect('ok' in res).toBe(true)
    expect(vfs.read('/home/user/a.txt')).toBe('reborn')

    const shell = createShell(vfs)
    vfs.write(HOOKS_CONFIG_PATH, JSON.stringify({ preTool: [{ tool: 'write', command: 'echo {{path}} > /home/user/out.txt' }] }))
    const loaded = loadDeclarativeHooks(vfs, shell, '/home/user')
    await loaded.hooks?.preTool?.({ id: 'h1', name: 'write', input: { path: '$(touch /home/user/pwned)' } })
    expect(vfs.exists('/home/user/pwned')).toBe(false)
    expect(vfs.read('/home/user/out.txt')?.trim()).toBe('$(touch /home/user/pwned)')
  })

  it('allows gemini and custom baseURL in server/bootstrap ensureAgentConfig', () => {
    const vfs = createVfs()
    const prevProv = process.env.CELL_PROVIDER
    const prevBase = process.env.CELL_BASE_URL
    const prevModel = process.env.CELL_MODEL
    try {
      process.env.CELL_PROVIDER = 'gemini'
      process.env.CELL_BASE_URL = 'https://proxy.example.com/v1beta'
      process.env.CELL_MODEL = 'gemini-2.5-pro'
      ensureAgentConfig(vfs)
      const cfg = JSON.parse(vfs.read('/home/user/.cell/agent.json') ?? '{}') as Record<string, string>
      expect(cfg.provider).toBe('gemini')
      expect(cfg.baseURL).toBe('https://proxy.example.com/v1beta')
      expect(cfg.model).toBe('gemini-2.5-pro')
    } finally {
      if (prevProv === undefined) delete process.env.CELL_PROVIDER
      else process.env.CELL_PROVIDER = prevProv
      if (prevBase === undefined) delete process.env.CELL_BASE_URL
      else process.env.CELL_BASE_URL = prevBase
      if (prevModel === undefined) delete process.env.CELL_MODEL
      else process.env.CELL_MODEL = prevModel
    }
  })

  it('persists pair-safe turns after compaction so resume never replays orphan tool turns', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/.cell/agent.json', JSON.stringify({ provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-4-5', contextWindow: 1000 }))
    let step = 0
    globalThis.fetch = (async (_url, init) => {
      const b = JSON.parse(String(init?.body ?? '{}')) as { system?: Array<{ text: string }> }
      if (b.system?.[0]?.text.includes('summarize agent sessions')) {
        return new Response(JSON.stringify({ content: [{ type: 'text', text: '## Goal\ncompact test' }] }), { status: 200 })
      }
      step++
      if (step <= 4) {
        return new Response(
          JSON.stringify({ content: [{ type: 'tool_use', id: `r${step}`, name: 'read', input: { path: `/home/user/f${step}.txt` } }] }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'all done' }] }), { status: 200 })
    }) as typeof fetch

    for (let i = 1; i <= 4; i++) vfs.write(`/home/user/f${i}.txt`, 'X'.repeat(12_000))
    let sid = ''
    let compactOnce = false
    const res = await runAgent(vfs, ['read big files'], {
      cwd: '/home/user',
      shell: noopShell,
      onSession: (id) => { if (!sid) sid = id },
      shouldCompact: () => {
        if (step === 4 && !compactOnce) {
          compactOnce = true
          return true
        }
        return false
      },
    })
    expect(res.exitCode).toBe(0)
    const loaded = loadSession(vfs, sid)
    expect('error' in loaded).toBe(false)
    if (!('error' in loaded)) {
      // Turn after compaction summary must never be an orphaned role:'tool'
      const summaryIdx = loaded.session.turns.findIndex((t) => t.role === 'user' && t.text.includes('context checkpoint'))
      expect(summaryIdx).toBeGreaterThanOrEqual(0)
      expect(loaded.session.turns[summaryIdx + 1]?.role).not.toBe('tool')
    }
  })

  it('does not leak subagent session ids into parent onSession and isolates throwing delegate_batch workers', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/.cell/agent.json', JSON.stringify({ provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-4-5' }))
    let step = 0
    globalThis.fetch = (async (_url, init) => {
      const msg = String(init?.body ?? '')
      if (msg.includes('Sub-task from the parent agent')) {
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'child done' }] }), { status: 200 })
      }
      step++
      if (step === 1) {
        return new Response(
          JSON.stringify({ content: [{ type: 'tool_use', id: 'd1', name: 'delegate', input: { task: 'sub work' } }] }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'parent done' }] }), { status: 200 })
    }) as typeof fetch

    const seenSessions: string[] = []
    const res = await runAgent(vfs, ['parent work'], {
      cwd: '/home/user',
      shell: noopShell,
      onSession: (id) => seenSessions.push(id),
    })
    expect(res.exitCode).toBe(0)
    expect(seenSessions).toHaveLength(1)

    // Throwing worker in delegate_batch must not reject the entire batch
    const batchRes = await runTool(
      {
        vfs,
        shell: noopShell,
        cwd: '/home/user',
        delegate: async (task) => {
          if (task.includes('boom')) throw new Error('worker crashed')
          return { text: 'survived', steps: 1, elapsedMs: 5 }
        },
      },
      {
        id: 'db1',
        name: 'delegate_batch',
        input: {
          tasks: [
            { role: 'bad', task: 'boom' },
            { role: 'good', task: 'ok' },
          ],
        },
      },
    )
    expect(batchRes.isError).toBe(false)
    expect(batchRes.content).toContain('1/2 succeeded')
    expect(batchRes.content).toContain('worker crashed')
    expect(batchRes.content).toContain('survived')
  })
})
