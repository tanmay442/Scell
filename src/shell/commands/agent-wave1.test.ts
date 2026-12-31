import { describe, expect, it, afterEach } from 'vitest'
import { createVfs } from '../../vfs'
import { createIsolateServer } from '../../isolate/handler'
import {
  COMPACT_AT_CHARS,
  buildDeterministicDigest,
  compactThresholdChars,
  isContextOverflowError,
  pruneOldToolOutputs,
  summarizeTurnsStructured,
} from './agent-context'
import { filterToolEntries, listToolsetNames } from './agent-toolsets'
import { callModel, newProviderState } from './agent-providers'
import { registryEntries } from './agent-tools'
import { runAgent } from './agent'
import { listSessions, loadSession } from './agent-sessions'

const originalFetch = globalThis.fetch
const noopShell = { exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }) }

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('Hermes 3-phase context compressor', () => {
  it('computes dynamic compaction thresholds and detects context overflow errors', () => {
    expect(compactThresholdChars()).toBe(COMPACT_AT_CHARS)
    expect(compactThresholdChars({ contextWindowTokens: 100_000, compressAtRatio: 0.5 })).toBe(200_000)
    expect(compactThresholdChars({ contextWindowTokens: 10_000 })).toBe(32_000)
    expect(isContextOverflowError('anthropic 400: prompt is too long: 210000 tokens > 200000')).toBe(true)
    expect(isContextOverflowError('openai 400: context_length_exceeded')).toBe(true)
    expect(isContextOverflowError('request too large (413)')).toBe(true)
    expect(isContextOverflowError('anthropic 429: rate limit')).toBe(false)
  })

  it('prunes old tool outputs across anthropic, openai, and gemini while preserving recent messages', () => {
    const huge = 'X'.repeat(6000)
    const state = newProviderState('start')
    for (let i = 0; i < 6; i++) {
      state.anthropicMessages.push({ role: 'assistant', content: [{ type: 'tool_use', id: `a${i}`, name: 'read', input: {} }] })
      state.anthropicMessages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `a${i}`, content: huge }] })
      state.openaiMessages.push({ role: 'assistant', content: null })
      state.openaiMessages.push({ role: 'tool', content: huge } as never)
      state.geminiContents.push({ role: 'model', parts: [{ functionCall: { name: 'read', args: {} } }] })
      state.geminiContents.push({ role: 'user', parts: [{ functionResponse: { name: 'read', response: { output: huge } } }] })
    }
    const resA = pruneOldToolOutputs(state, 'anthropic', 4)
    expect(resA.pruned).toBe(true)
    expect(resA.charsSaved).toBeGreaterThan(10_000)
    const tailA = state.anthropicMessages[state.anthropicMessages.length - 1].content as Array<{ content: string }>
    expect(tailA[0].content).toBe(huge)

    const resO = pruneOldToolOutputs(state, 'openai', 4)
    expect(resO.pruned).toBe(true)
    expect(state.openaiMessages[state.openaiMessages.length - 1].content).toBe(huge)

    const resG = pruneOldToolOutputs(state, 'gemini', 4)
    expect(resG.pruned).toBe(true)
    const tailG = state.geminiContents[state.geminiContents.length - 1].parts[0].functionResponse as { response: { output: string } }
    expect(tailG.response.output).toBe(huge)
  })

  it('uses structured LLM summary and falls back to redacted deterministic digest on failure', async () => {
    const turns = [
      { role: 'user' as const, text: 'Refactor auth module and keep key sk-ant-secret123456789 safe' },
      { role: 'assistant' as const, text: 'Inspecting files.', toolCalls: [{ id: 't1', name: 'edit', input: { path: '/home/user/auth.ts', oldText: 'a', newText: 'b' } }] },
      { role: 'tool' as const, text: 'edited', toolResults: [{ id: 't1', content: 'edited' }] },
    ]
    const digest = buildDeterministicDigest(turns, '1. [x] Refactor auth\n2. [ ] Run tests')
    expect(digest).toContain('[context checkpoint — factual summary')
    expect(digest).toContain('/home/user/auth.ts')
    expect(digest).toContain('## Active Task Plan')
    expect(digest).not.toContain('sk-ant-secret123456789')

    globalThis.fetch = (async () => new Response('boom', { status: 500 })) as typeof fetch
    const fallback = await summarizeTurnsStructured(
      { provider: 'anthropic', apiKey: 'test', model: 'claude-sonnet-4-5' },
      turns,
      '1. [ ] Verify',
    )
    expect(fallback.usedFallback).toBe(true)
    expect(fallback.summary).toContain('/home/user/auth.ts')
    expect(fallback.summary).toContain('## Active Task Plan')

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ content: [{ type: 'text', text: '## Goal\nAuth refactored.' }] }), { status: 200 })) as typeof fetch
    const structured = await summarizeTurnsStructured(
      { provider: 'anthropic', apiKey: 'test', model: 'claude-sonnet-4-5' },
      turns,
      null,
    )
    expect(structured.usedFallback).toBe(false)
    expect(structured.summary).toContain('## Goal')
  })

  it('automatically recovers from context overflow errors inside runAgent', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/.cell/agent.json', JSON.stringify({ provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-4-5' }))
    let calls = 0
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { system?: Array<{ text: string }> }
      if (body.system?.[0]?.text.includes('summarize agent sessions')) {
        return new Response(JSON.stringify({ content: [{ type: 'text', text: '## Goal\nKeep going.' }] }), { status: 200 })
      }
      calls++
      if (calls === 1) {
        return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 'c1', name: 'ls', input: { path: '/home/user' } }] }), { status: 200 })
      }
      if (calls === 2) {
        return new Response('maximum context length exceeded', { status: 400 })
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'recovered after overflow' }] }), { status: 200 })
    }) as typeof fetch

    const res = await runAgent(vfs, ['inspect'], { cwd: '/home/user', shell: noopShell })
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('context overflow detected')
    expect(res.stdout).toContain('recovered after overflow')

    const sid = listSessions(vfs)[0].replace(/\.json$/, '')
    const loaded = loadSession(vfs, sid)
    expect('error' in loaded).toBe(false)
    if (!('error' in loaded)) {
      expect(loaded.session.usage?.compactions).toBe(1)
      expect(loaded.session.usage?.toolCalls).toBe(1)
    }
  })
})

describe('Composable toolsets', () => {
  it('filters presets, groups, custom tools, and negations cleanly', () => {
    const vfs = createVfs()
    vfs.write(
      '/home/user/.cell/tools/ping.json',
      JSON.stringify({ name: 'ping', description: 'ping', run: { kind: 'bash', command: 'echo pong' } }),
    )
    const { entries } = registryEntries(vfs)
    expect(listToolsetNames()).toContain('readonly')
    expect(listToolsetNames()).toContain('coding')

    const roNames = filterToolEntries(entries, ['readonly']).map((e) => e.name)
    expect(roNames).toContain('read')
    expect(roNames).toContain('grep')
    expect(roNames).not.toContain('bash')
    expect(roNames).not.toContain('write')
    expect(roNames).not.toContain('ping')

    const researchNames = filterToolEntries(entries, ['research']).map((e) => e.name)
    expect(researchNames).toContain('web_fetch')
    expect(researchNames).not.toContain('edit')

    const minimalNames = filterToolEntries(entries, ['minimal']).map((e) => e.name)
    expect(minimalNames).toContain('bash')
    expect(minimalNames).toContain('write')
    expect(minimalNames).not.toContain('gmail_send')

    const negatedNames = filterToolEntries(entries, ['all', '-gmail', '-bash']).map((e) => e.name)
    expect(negatedNames).toContain('ping')
    expect(negatedNames).toContain('read')
    expect(negatedNames).not.toContain('bash')
    expect(negatedNames).not.toContain('gmail_send')
  })

  it('enforces toolsets in runAgent and IsolateServer /agent/run', async () => {
    const srv = createIsolateServer({
      initialFiles: {
        '/home/user/.cell/agent.json': JSON.stringify({ provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-4-5' }),
      },
    })
    const seenToolNames: string[][] = []
    let turn = 0
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { tools?: Array<{ name: string }>; messages?: unknown }
      seenToolNames.push((body.tools ?? []).map((t) => t.name))
      turn++
      if (turn === 1) {
        return new Response(
          JSON.stringify({ content: [{ type: 'tool_use', id: 'b1', name: 'bash', input: { command: 'echo no' } }] }),
          { status: 200 },
        )
      }
      const refused = JSON.stringify(body.messages ?? '').includes('not enabled in this run')
      return new Response(
        JSON.stringify({ content: [{ type: 'text', text: refused ? 'toolset enforced' : 'toolset leaked' }] }),
        { status: 200 },
      )
    }) as typeof fetch

    const res = await srv.fetch(
      new Request('https://isolate.local/agent/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'try bash', toolsets: ['readonly'] }),
      }),
    )
    expect(res.status).toBe(200)
    const data = (await res.json()) as { stdout: string }
    expect(seenToolNames[0]).toContain('read')
    expect(seenToolNames[0]).not.toContain('bash')
    expect(data.stdout).toContain('toolset enforced')
  })
})

describe('Cross-provider adaptive thinking and fallback chain', () => {
  it('sends thinking config for Anthropic Claude 4, OpenAI o3/gpt-5, and Gemini 2.5 (skipping thought parts)', async () => {
    const payloads: Array<{ url: string; body: Record<string, unknown> }> = []
    globalThis.fetch = (async (input, init) => {
      const url = String(input)
      payloads.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
      if (url.includes('anthropic.com')) {
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }), { status: 200 })
      }
      if (url.includes('openai.com')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'internal reasoning', thought: true },
                  { text: 'final visible answer' },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      )
    }) as typeof fetch

    await callModel(
      { provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-4-5', thinking: 'high', maxOutputTokens: 2000 },
      newProviderState('hi'),
      [],
      'sys',
    )
    expect(payloads[0].body.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 })
    expect(Number(payloads[0].body.max_tokens)).toBeGreaterThanOrEqual(8192 + 4096)

    await callModel(
      { provider: 'openai', apiKey: 'k', model: 'o3-mini', thinking: 'high', maxOutputTokens: 3000 },
      newProviderState('hi'),
      [],
      'sys',
    )
    expect(payloads[1].body.reasoning_effort).toBe('high')
    expect(payloads[1].body.max_completion_tokens).toBe(3000)
    expect(payloads[1].body.max_tokens).toBeUndefined()

    const gemRes = await callModel(
      { provider: 'gemini', apiKey: 'k', model: 'gemini-2.5-flash', thinking: 'low' },
      newProviderState('hi'),
      [],
      'sys',
    )
    const genCfg = payloads[2].body.generationConfig as { thinkingConfig?: { thinkingBudget?: number } }
    expect(genCfg.thinkingConfig?.thinkingBudget).toBe(1024)
    expect('error' in gemRes).toBe(false)
    if (!('error' in gemRes)) {
      expect(gemRes.text).toBe('final visible answer')
    }
  })

  it('fails over from primary 529 to configured fallback provider and records usage telemetry', async () => {
    const vfs = createVfs()
    vfs.write(
      '/home/user/.cell/agent.json',
      JSON.stringify({
        provider: 'anthropic',
        apiKey: 'anth-k',
        model: 'claude-sonnet-4-5',
        fallbacks: [{ provider: 'compat', model: 'backup-model', baseURL: 'https://backup.local/v1', apiKey: 'bk-k' }],
      }),
    )

    let primaryHits = 0
    globalThis.fetch = (async (input) => {
      const url = String(input)
      if (url.includes('anthropic.com')) {
        primaryHits++
        return new Response('overloaded', { status: 529 })
      }
      return new Response(
        JSON.stringify({
          usage: { prompt_tokens: 100, completion_tokens: 25 },
          choices: [{ finish_reason: 'stop', message: { content: 'answered by fallback' } }],
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const res = await runAgent(vfs, ['hello'], { cwd: '/home/user', shell: noopShell })
    expect(res.exitCode).toBe(0)
    expect(primaryHits).toBeGreaterThan(0)
    expect(res.stdout).toContain('switched to fallback compat/backup-model')
    expect(res.stdout).toContain('answered by fallback')

    const sid = listSessions(vfs)[0].replace(/\.json$/, '')
    const loaded = loadSession(vfs, sid)
    expect('error' in loaded).toBe(false)
    if (!('error' in loaded)) {
      expect(loaded.session.provider).toBe('compat')
      expect(loaded.session.model).toBe('backup-model')
      expect(loaded.session.usage?.fallbacksUsed).toBe(1)
      expect(loaded.session.usage?.inputTokens).toBe(100)
      expect(loaded.session.usage?.outputTokens).toBe(25)
    }
  })
})
