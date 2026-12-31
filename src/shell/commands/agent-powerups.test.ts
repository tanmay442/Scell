import { describe, expect, it } from 'vitest'
import { createVfs, VfsCheckpointManager, checkEgressUrl, createQuotaVfs, VfsQuotaError } from '../../vfs'
import { runTool } from './agent-tools'
import { runAgent } from './agent'
import { htmlToReadableText } from './agent-web'
import { resetMcpSessionsForTest } from './agent-mcp'

const noopShell = { exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }) }

describe('native VFS agent tools (grep, glob, multi_edit, checkpoints)', () => {
  it('grep searches VFS files with regex, glob filter, context, and skips node_modules & ~/.cell', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/app/src/a.ts', 'const alpha = 1\nconst target = 42\nconst omega = 3\n')
    vfs.write('/home/user/app/src/b.js', 'const target = 99\n')
    vfs.write('/home/user/app/node_modules/pkg/index.js', 'const target = 0\n')
    vfs.write('/home/user/.cell/agent.json', '{"target":"secret"}\n')

    const res = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user/app' },
      { id: 'g1', name: 'grep', input: { pattern: 'target\\s*=\\s*\\d+', glob: '*.ts', context: 1 } },
    )
    expect(res.isError).toBeFalsy()
    expect(res.content).toContain('/home/user/app/src/a.ts:2:const target = 42')
    expect(res.content).toContain('/home/user/app/src/a.ts:1-const alpha = 1')
    expect(res.content).not.toContain('b.js')
    expect(res.content).not.toContain('node_modules')
    expect(res.content).not.toContain('.cell')

    const filesOnly = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user/app' },
      { id: 'g2', name: 'grep', input: { pattern: 'target', filesOnly: true } },
    )
    expect(filesOnly.content).toContain('/home/user/app/src/a.ts (1)')
    expect(filesOnly.content).toContain('/home/user/app/src/b.js (1)')
    expect(filesOnly.content).not.toContain('node_modules')
  })

  it('glob matches nested patterns and brace expansions natively over VFS', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/repo/src/index.ts', 'export {}')
    vfs.write('/home/user/repo/src/ui/App.tsx', 'export {}')
    vfs.write('/home/user/repo/src/ui/Button.css', 'a{}')
    vfs.write('/home/user/repo/node_modules/x/index.ts', 'export {}')

    const res = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user/repo' },
      { id: 'gl1', name: 'glob', input: { pattern: 'src/**/*.{ts,tsx}' } },
    )
    expect(res.isError).toBeFalsy()
    expect(res.content.split('\n')).toEqual([
      '/home/user/repo/src/index.ts',
      '/home/user/repo/src/ui/App.tsx',
    ])

    const starBraces = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user/repo' },
      { id: 'gl2', name: 'glob', input: { pattern: 'src/**/{*.ts,*.tsx}' } },
    )
    expect(starBraces.isError).toBeFalsy()
    expect(starBraces.content.split('\n')).toEqual([
      '/home/user/repo/src/index.ts',
      '/home/user/repo/src/ui/App.tsx',
    ])
  })

  it('edit and multi_edit preserve $-replacement tokens literally, and grep honors ^/$ multiline anchors', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/dollar.ts', 'line1\nPLACEHOLDER\nline3\n')
    const edited = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user' },
      { id: 'e1', name: 'edit', input: { path: '/home/user/dollar.ts', oldText: 'PLACEHOLDER', newText: "$& $$ $'" } },
    )
    expect(edited.isError).toBeFalsy()
    expect(vfs.read('/home/user/dollar.ts')).toBe("line1\n$& $$ $'\nline3\n")

    const multi = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user' },
      {
        id: 'e2',
        name: 'multi_edit',
        input: { edits: [{ path: '/home/user/dollar.ts', oldText: 'line3', newText: 'tail $& $$' }] },
      },
    )
    expect(multi.isError).toBeFalsy()
    expect(vfs.read('/home/user/dollar.ts')).toBe("line1\n$& $$ $'\ntail $& $$\n")

    const anchored = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user' },
      { id: 'g3', name: 'grep', input: { pattern: '^tail', path: '/home/user/dollar.ts' } },
    )
    expect(anchored.isError).toBeFalsy()
    expect(anchored.content).toContain('/home/user/dollar.ts:3:tail $& $$')
  })

  it('multi_edit applies multi-file edits atomically and rolls back completely if any edit fails', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/a.ts', 'const foo = 1\nconst foo2 = foo\n')
    vfs.write('/home/user/b.ts', 'export const bar = "old"\n')

    // Atomic failure: edit[1] misses -> a.ts must remain untouched
    const bad = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user' },
      {
        id: 'm1',
        name: 'multi_edit',
        input: {
          edits: [
            { path: '/home/user/a.ts', oldText: 'const foo = 1', newText: 'const foo = 2' },
            { path: '/home/user/b.ts', oldText: 'DOES_NOT_EXIST', newText: 'x' },
          ],
        },
      },
    )
    expect(bad.isError).toBe(true)
    expect(vfs.read('/home/user/a.ts')).toContain('const foo = 1')

    // Atomic success across both files + replaceAll
    const ok = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user' },
      {
        id: 'm2',
        name: 'multi_edit',
        input: {
          edits: [
            { path: '/home/user/a.ts', oldText: 'foo', newText: 'baz', replaceAll: true },
            { path: '/home/user/b.ts', oldText: '"old"', newText: '"new"' },
          ],
        },
      },
    )
    expect(ok.isError).toBeFalsy()
    expect(vfs.read('/home/user/a.ts')).toBe('const baz = 1\nconst baz2 = baz\n')
    expect(vfs.read('/home/user/b.ts')).toBe('export const bar = "new"\n')
  })

  it('checkpoint_save, checkpoint_diff, and checkpoint_restore time-travel VFS cleanly', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/proj/keep.txt', 'v1')
    vfs.write('/home/user/proj/remove-me.txt', 'original')
    vfs.write('/home/user/.cell/agent.json', '{"keep":"me"}')
    const checkpoints = new VfsCheckpointManager(vfs)

    const saved = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user/proj', checkpoints },
      { id: 'c1', name: 'checkpoint_save', input: { label: 'before refactor' } },
    )
    expect(saved.isError).toBeFalsy()
    const cpId = /saved checkpoint (\S+)/.exec(saved.content)?.[1] ?? ''
    expect(cpId).toBeTruthy()

    // Mutate workspace + ~/.cell
    vfs.write('/home/user/proj/keep.txt', 'v2')
    vfs.write('/home/user/proj/extra.txt', 'new file')
    vfs.delete('/home/user/proj/remove-me.txt')
    vfs.write('/home/user/.cell/agent.json', '{"keep":"updated"}')

    const diff = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user/proj', checkpoints },
      { id: 'c2', name: 'checkpoint_diff', input: { id: cpId } },
    )
    expect(diff.content).toContain('+ /home/user/proj/extra.txt')
    expect(diff.content).toContain('~ /home/user/proj/keep.txt')
    expect(diff.content).toContain('- /home/user/proj/remove-me.txt')

    const restored = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user/proj', checkpoints },
      { id: 'c3', name: 'checkpoint_restore', input: { id: cpId } },
    )
    expect(restored.isError).toBeFalsy()
    expect(vfs.read('/home/user/proj/keep.txt')).toBe('v1')
    expect(vfs.read('/home/user/proj/remove-me.txt')).toBe('original')
    expect(vfs.exists('/home/user/proj/extra.txt')).toBe(false)
    // Protected ~/.cell is never rolled back
    expect(vfs.read('/home/user/.cell/agent.json')).toBe('{"keep":"updated"}')
  })
})

describe('web_fetch, egress policy, VFS quotas, and MCP client', () => {
  it('enforces SSRF private IP blocking and domain allow/deny lists', () => {
    expect(checkEgressUrl('http://127.0.0.1:8080/admin').ok).toBe(false)
    expect(checkEgressUrl('http://169.254.169.254/latest/meta-data/').ok).toBe(false)
    expect(checkEgressUrl('http://localhost:3000').ok).toBe(false)
    expect(checkEgressUrl('http://[::1]/secret').ok).toBe(false)
    expect(checkEgressUrl('http://[fe81::1]/secret').ok).toBe(false)
    expect(checkEgressUrl('http://[ff02::1]/secret').ok).toBe(false)
    expect(checkEgressUrl('http://[64:ff9b::127.0.0.1]/secret').ok).toBe(false)
    expect(checkEgressUrl('file:///etc/passwd').ok).toBe(false)
    expect(checkEgressUrl('https://docs.example.com/guide', { allowDomains: ['*.example.com'] }).ok).toBe(true)
    expect(checkEgressUrl('https://evil.org/x', { allowDomains: ['*.example.com'] }).ok).toBe(false)
  })

  it('createQuotaVfs normalizes paths, forwards memoryStats/compactMemory, and enforces byte/file limits', () => {
    const qvfs = createQuotaVfs(createVfs(), { maxBytes: 20, maxFiles: 2 })
    qvfs.write('/a.txt', '1234567890') // 10 bytes
    qvfs.write('/./a.txt', '1234567890') // normalized same file -> still 10 bytes, 1 file
    qvfs.write('/b.txt', '1234567890') // 20 bytes total, 2 files
    expect(() => qvfs.write('/c.txt', 'x')).toThrow(VfsQuotaError)
    expect(() => qvfs.write('/b.txt', '12345678901')).toThrow(VfsQuotaError)
    qvfs.delete('/./a.txt')
    qvfs.write('/c.txt', '12345') // freed space allows write
    expect(qvfs.read('/c.txt')).toBe('12345')
    expect(qvfs.memoryStats?.().fileCount).toBe(2)
    expect(typeof qvfs.compactMemory?.()).toBe('number')
  })

  it('web_fetch blocks 302 redirects to metadata IP before contacting it and bounds oversized streams', async () => {
    const vfs = createVfs()
    const seenUrls: string[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input)
      seenUrls.push(u)
      if (u.startsWith('https://redir.example/')) {
        return new Response('', {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        })
      }
      let sent = 0
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ >= 10) {
            controller.close()
            return
          }
          controller.enqueue(new Uint8Array(512 * 1024).fill(65))
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } })
    }) as typeof fetch

    try {
      const blocked = await runTool(
        { vfs, shell: noopShell, cwd: '/home/user' },
        { id: 'wr1', name: 'web_fetch', input: { url: 'https://redir.example/start' } },
      )
      expect(blocked.isError).toBe(true)
      expect(blocked.content).toContain('redirect blocked')
      expect(seenUrls).toEqual(['https://redir.example/start'])

      const big = await runTool(
        { vfs, shell: noopShell, cwd: '/home/user' },
        { id: 'wr2', name: 'web_fetch', input: { url: 'https://big.example/huge', maxChars: 500 } },
      )
      expect(big.isError).toBeFalsy()
      expect(big.content).toContain('truncated')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('web_fetch converts HTML to readable markdown and blocks SSRF', async () => {
    const vfs = createVfs()
    const blocked = await runTool(
      { vfs, shell: noopShell, cwd: '/home/user' },
      { id: 'w0', name: 'web_fetch', input: { url: 'http://169.254.169.254/latest/meta-data/' } },
    )
    expect(blocked.isError).toBe(true)
    expect(blocked.content).toContain('refused private/local/metadata')

    const origFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(
        '<html><head><title>Scell Docs</title><style>body{color:red}</style></head><body><script>alert(1)</script><h1>Hello</h1><p>Read <a href="https://scell.dev">more</a>.</p></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      )) as typeof fetch
    try {
      const res = await runTool(
        { vfs, shell: noopShell, cwd: '/home/user' },
        { id: 'w1', name: 'web_fetch', input: { url: 'https://scell.dev/docs' } },
      )
      expect(res.isError).toBeFalsy()
      expect(res.content).toContain('[untrusted web content from scell.dev')
      expect(res.content).toContain('# Scell Docs')
      expect(res.content).toContain('[more](https://scell.dev)')
      expect(res.content).not.toContain('alert(1)')
      expect(res.content).not.toContain('color:red')
    } finally {
      globalThis.fetch = origFetch
    }
    expect(htmlToReadableText('<h2>Hi &amp; Bye</h2>')).toContain('## Hi & Bye')
  })

  it('mcp_list and mcp_call speak Streamable HTTP JSON-RPC 2.0 over fetch', async () => {
    resetMcpSessionsForTest()
    const vfs = createVfs()
    vfs.write(
      '/home/user/.cell/mcp.json',
      JSON.stringify({ servers: { demo: { url: 'https://mcp.demo.dev/rpc', headers: { Authorization: 'Bearer tok' } } } }),
    )
    const origFetch = globalThis.fetch
    const methods: string[] = []
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: any }
      methods.push(body.method)
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-42' },
        })
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 })
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'weather', description: 'Get weather' }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (body.method === 'tools/call') {
        // Test SSE response framing too
        const sse = `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: `Sunny in ${body.params.arguments.city}` }] },
        })}\n\n`
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    try {
      const listed = await runTool({ vfs, shell: noopShell, cwd: '/home/user' }, { id: 'm1', name: 'mcp_list', input: {} })
      expect(listed.isError).toBeFalsy()
      expect(listed.content).toContain('[demo] (1 tools):')
      expect(listed.content).toContain('weather: Get weather')

      const called = await runTool(
        { vfs, shell: noopShell, cwd: '/home/user' },
        { id: 'm2', name: 'mcp_call', input: { server: 'demo', tool: 'weather', arguments: { city: 'Tokyo' } } },
      )
      expect(called.isError).toBeFalsy()
      expect(called.content).toContain('Sunny in Tokyo')
      expect(called.content).toContain('[untrusted mcp output from demo/weather')
      expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call'])
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('re-initializes MCP session transparently when server returns HTTP 404 for expired session', async () => {
    resetMcpSessionsForTest()
    const vfs = createVfs()
    vfs.write(
      '/home/user/.cell/mcp.json',
      JSON.stringify({ servers: { demo: { url: 'https://mcp.expire.dev/rpc' } } }),
    )
    const origFetch = globalThis.fetch
    let initCount = 0
    let callAttempts = 0
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string }
      if (body.method === 'initialize') {
        initCount++
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': `sess-${initCount}` },
        })
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'tools/call') {
        callAttempts++
        if (callAttempts === 1) return new Response('Session expired', { status: 404 })
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'recovered' }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    try {
      const res = await runTool(
        { vfs, shell: noopShell, cwd: '/home/user' },
        { id: 'mr1', name: 'mcp_call', input: { server: 'demo', tool: 'ping', arguments: {} } },
      )
      expect(res.isError).toBeFalsy()
      expect(res.content).toContain('recovered')
      expect(initCount).toBe(2)
      expect(callAttempts).toBe(2)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

describe('parallel tool execution, prompt caching, SSE streaming, and Gemini provider', () => {
  it('executes consecutive read-only tools in parallel while preserving exact order and Anthropic prompt caching', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/.cell/agent.json', JSON.stringify({ provider: 'anthropic', apiKey: 'test-key' }))
    vfs.write('/home/user/f1.txt', 'alpha')
    vfs.write('/home/user/f2.txt', 'beta')
    vfs.write('/home/user/f3.txt', 'gamma')

    const requests: any[] = []
    let turn = 0
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      requests.push({ headers: init?.headers, body })
      if (turn++ === 0) {
        return new Response(
          JSON.stringify({
            usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 80 },
            content: [
              { type: 'tool_use', id: 'r1', name: 'read', input: { path: '/home/user/f1.txt' } },
              { type: 'tool_use', id: 'r2', name: 'read', input: { path: '/home/user/f2.txt' } },
              { type: 'tool_use', id: 'r3', name: 'read', input: { path: '/home/user/f3.txt' } },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      // Second turn: stream SSE deltas from Anthropic
      const sse = [
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_read_input_tokens":100}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"All three "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"files read!"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
      ].join('')
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch

    const deltas: string[] = []
    const usages: any[] = []
    try {
      const res = await runAgent(vfs, ['read all three'], {
        cwd: '/home/user',
        shell: noopShell,
        onProgress: (t) => deltas.push(t),
        onUsage: (u) => usages.push(u),
      })
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toContain('All three files read!')
      expect(deltas.join('')).toContain('All three files read!')
      // Verify Anthropic prompt caching markers
      expect(requests[0].headers['anthropic-beta']).toBe('prompt-caching-2024-07-31')
      expect(requests[0].body.system[0].cache_control).toEqual({ type: 'ephemeral' })
      expect(requests[0].body.tools[requests[0].body.tools.length - 1].cache_control).toEqual({ type: 'ephemeral' })
      // Verify tool result ordering preserved (r1, r2, r3)
      const toolResultMsg = requests[1].body.messages.find((m: any) => Array.isArray(m.content) && m.content[0]?.type === 'tool_result')
      expect(toolResultMsg.content.map((c: any) => c.tool_use_id)).toEqual(['r1', 'r2', 'r3'])
      expect(usages.length).toBe(2)
      expect(usages[0].cacheReadTokens).toBe(80)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('supports native Google Gemini provider with tool calls, SSE streaming, and usageMetadata', async () => {
    const vfs = createVfs()
    vfs.write('/home/user/.cell/agent.json', JSON.stringify({ provider: 'gemini', apiKey: 'gem-key', model: 'gemini-2.5-flash' }))
    vfs.write('/home/user/hello.txt', 'from-gemini-workspace')

    let turn = 0
    const urls: string[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (url) => {
      urls.push(String(url))
      if (turn++ === 0) {
        return new Response(
          JSON.stringify({
            candidates: [{
              finishReason: 'STOP',
              content: { parts: [{ functionCall: { name: 'read', args: { path: '/home/user/hello.txt' } } }] },
            }],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 15 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const sse =
        'data: {"candidates":[{"content":{"parts":[{"text":"Gemini read: "}]}}]}\n' +
        'data: {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"from-gemini-workspace"}]}}],"usageMetadata":{"promptTokenCount":80,"candidatesTokenCount":10}}\n'
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch

    const streamed: string[] = []
    try {
      const res = await runAgent(vfs, ['read hello.txt'], {
        cwd: '/home/user',
        shell: noopShell,
        onProgress: (line) => streamed.push(line),
      })
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toContain('Gemini read: from-gemini-workspace')
      expect(urls[0]).toContain('generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent')
      expect(streamed.join('')).toContain('Gemini read: from-gemini-workspace')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
