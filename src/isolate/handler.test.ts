import { describe, expect, it } from 'vitest'
import { createIsolateServer } from './handler'
import { matchApiRoute } from '../preview/run-api'
import { createVfs } from '../vfs'

describe('pure-V8 single-isolate fetch server', () => {
  it('serves health, bearer auth, VFS CRUD, byte quotas, checkpoints, and SCL1 slab hibernation', async () => {
    const srv = createIsolateServer({
      bearerToken: 'secret-token',
      vfsQuota: { maxBytes: 4096, maxFiles: 20 },
      initialFiles: { '/home/user/hello.txt': 'v1' },
    })

    // Public health probe works without auth
    const health = await srv.fetch(new Request('https://isolate.local/health'))
    expect(health.status).toBe(200)
    const healthJson = await health.json()
    expect(healthJson.ok).toBe(true)
    expect(healthJson.runtime).toBe('pure-v8-isolate')

    // Protected route rejects missing/wrong token
    const unauth = await srv.fetch(new Request('https://isolate.local/vfs/files'))
    expect(unauth.status).toBe(401)

    const authHeaders = { Authorization: 'Bearer secret-token' }

    // Save checkpoint via HTTP
    const cpRes = await srv.fetch(
      new Request('https://isolate.local/checkpoints', {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'initial', rootDir: '/home/user' }),
      }),
    )
    expect(cpRes.status).toBe(201)
    const cpId = (await cpRes.json()).checkpoint.id

    // Mutate file + verify quota enforcement (507)
    const putOk = await srv.fetch(
      new Request('https://isolate.local/vfs/file?path=/home/user/hello.txt', {
        method: 'PUT',
        headers: authHeaders,
        body: 'v2-updated',
      }),
    )
    expect(putOk.status).toBe(200)

    const overQuota = await srv.fetch(
      new Request('https://isolate.local/vfs/file?path=/home/user/huge.txt', {
        method: 'PUT',
        headers: authHeaders,
        body: 'x'.repeat(5000),
      }),
    )
    expect(overQuota.status).toBe(507)

    // Diff & restore checkpoint
    const diff = await (await srv.fetch(new Request(`https://isolate.local/checkpoints/${cpId}/diff`, { headers: authHeaders }))).json()
    expect(diff.modified).toEqual(['/home/user/hello.txt'])

    const restored = await srv.fetch(
      new Request(`https://isolate.local/checkpoints/${cpId}/restore`, { method: 'POST', headers: authHeaders }),
    )
    expect(restored.status).toBe(200)
    expect(srv.vfs.read('/home/user/hello.txt')).toBe('v1')

    // Hibernate entire isolate as binary SCL1 slab and boot a brand-new isolate from it
    const slabRes = await srv.fetch(new Request('https://isolate.local/vfs/slab', { headers: authHeaders }))
    expect(slabRes.status).toBe(200)
    const slab = new Uint8Array(await slabRes.arrayBuffer())

    const coldSrv = createIsolateServer({ bearerToken: 'secret-token' })
    const importRes = await coldSrv.fetch(
      new Request('https://isolate.local/vfs/slab', { method: 'POST', headers: authHeaders, body: slab }),
    )
    expect(importRes.status).toBe(200)
    expect(coldSrv.vfs.read('/home/user/hello.txt')).toBe('v1')
  })

  it('executes shell commands and streams SSE agent runs inside thread-isolated scopes', async () => {
    const srv = createIsolateServer({
      initialFiles: {
        '/home/user/.cell/agent.json': JSON.stringify({ provider: 'anthropic', apiKey: 'test-key' }),
        '/home/user/secret-other.txt': 'do-not-touch',
      },
    })

    const shRes = await srv.fetch(
      new Request('https://isolate.local/shell/exec', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'echo pure-v8-shell' }),
      }),
    )
    const shJson = await shRes.json()
    expect(shJson.exitCode).toBe(0)
    expect(shJson.stdout.trim()).toBe('pure-v8-shell')

    const origFetch = globalThis.fetch
    let step = 0
    globalThis.fetch = (async () => {
      if (step++ === 0) {
        return new Response(
          JSON.stringify({
            content: [{ type: 'tool_use', id: 'w1', name: 'write', input: { path: '/home/user/threads/t1/out.txt', content: 'thread-ok' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'finished in thread' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    try {
      const sseRes = await srv.fetch(
        new Request('https://isolate.local/agent/run', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'write out.txt', threadId: 't1', stream: true }),
        }),
      )
      expect(sseRes.status).toBe(200)
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
      const body = await sseRes.text()
      expect(body).toContain('event: done')
      expect(body).toContain('finished in thread')
      expect(srv.vfs.read('/home/user/threads/t1/out.txt')).toBe('thread-ok')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('matchApiRoute resolves static, dynamic [id], and catch-all [...slug] preview API routes with priority', () => {
    const vfs = createVfs()
    vfs.write('/app/api/users/me.ts', 'export default () => {}')
    vfs.write('/app/api/users/[id].ts', 'export default () => {}')
    vfs.write('/app/api/files/[...slug].js', 'export default () => {}')

    expect(matchApiRoute(vfs, '/app', '/api/users/me')).toEqual({
      file: '/app/api/users/me.ts',
      params: {},
    })
    expect(matchApiRoute(vfs, '/app', '/api/users/42')).toEqual({
      file: '/app/api/users/[id].ts',
      params: { id: '42' },
    })
    expect(matchApiRoute(vfs, '/app', '/api/files/docs/2026/report.pdf')).toEqual({
      file: '/app/api/files/[...slug].js',
      params: { slug: 'docs/2026/report.pdf' },
    })
    expect(matchApiRoute(vfs, '/app', '/api/missing')).toBeNull()
  })

  it('rejects invalid threadId and malformed JSON with 400 and exposes memoryStats/compactMemory under vfsQuota', async () => {
    const srv = createIsolateServer({ vfsQuota: { maxBytes: 1024 * 1024, maxFiles: 100 } })

    const badJsonShell = await srv.fetch(
      new Request('https://isolate.local/shell/exec', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-json',
      }),
    )
    expect(badJsonShell.status).toBe(400)

    const badJsonAgent = await srv.fetch(
      new Request('https://isolate.local/agent/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-json',
      }),
    )
    expect(badJsonAgent.status).toBe(400)

    const badThread = await srv.fetch(
      new Request('https://isolate.local/agent/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hi', threadId: '../..' }),
      }),
    )
    expect(badThread.status).toBe(400)

    const health = (await (await srv.fetch(new Request('https://isolate.local/health'))).json()) as { memory?: { fileCount: number } }
    expect(typeof health.memory?.fileCount).toBe('number')

    const compact = await srv.fetch(new Request('https://isolate.local/vfs/compact', { method: 'POST' }))
    expect(compact.status).toBe(200)
    const compactJson = (await compact.json()) as { ok: boolean; memory?: { fileCount: number } }
    expect(compactJson.ok).toBe(true)
    expect(typeof compactJson.memory?.fileCount).toBe('number')
  })

  it('serves authenticated read-only /sessions, /sessions/:id, /tools, /skills, and /memory endpoints', async () => {
    const srv = createIsolateServer({
      bearerToken: 'tok',
      initialFiles: {
        '/home/user/.cell/sessions/s1.json': JSON.stringify({
          id: 's1',
          title: 'Inspect repo sk-ant-secret1234567890abcdef',
          startedAt: '2026-12-31T00:00:00Z',
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          prompt: 'map repo',
          steps: 2,
          usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0, toolCalls: 1, compactions: 0, elapsedMs: 900 },
          transcript: [],
          turns: [{ role: 'user', text: 'map repo' }, { role: 'assistant', text: 'done' }],
        }),
        '/home/user/.cell/plans/s1.json': JSON.stringify({
          goal: 'map repo',
          updatedAt: '2026-12-31T00:00:00Z',
          steps: [{ title: 'scan files', status: 'done' }],
        }),
        '/home/user/.cell/memory.json': JSON.stringify({
          facts: [{ id: 'm1', text: 'Uses pnpm sk-ant-secret1234567890abcdef', category: 'preference', addedAt: '2026-12-31T00:00:00Z' }],
        }),
        '/home/user/.cell/profile.json': JSON.stringify({ role: 'Engineer' }),
      },
    })

    for (const path of ['/sessions', '/sessions/s1', '/tools', '/skills', '/memory']) {
      const unauth = await srv.fetch(new Request(`https://isolate.local${path}`))
      expect(unauth.status).toBe(401)
    }

    const headers = { Authorization: 'Bearer tok' }

    const listJson = (await (await srv.fetch(new Request('https://isolate.local/sessions', { headers }))).json()) as {
      sessions: Array<{ id: string; title: string; usage?: { inputTokens: number } }>
    }
    expect(listJson.sessions[0].id).toBe('s1')
    expect(listJson.sessions[0].title).not.toContain('sk-ant-secret1234567890abcdef')
    expect(listJson.sessions[0].usage?.inputTokens).toBe(100)

    const detailJson = (await (await srv.fetch(new Request('https://isolate.local/sessions/s1', { headers }))).json()) as {
      id: string
      transcript: string
      usage: { outputTokens: number }
      plan: { goal: string }
    }
    expect(detailJson.id).toBe('s1')
    expect(detailJson.transcript).toContain('map repo')
    expect(detailJson.usage.outputTokens).toBe(25)
    expect(detailJson.plan.goal).toBe('map repo')

    expect((await srv.fetch(new Request('https://isolate.local/sessions/missing', { headers }))).status).toBe(404)
    expect((await srv.fetch(new Request('https://isolate.local/sessions/%E0%A4%A', { headers }))).status).toBe(400)

    const toolsJson = (await (await srv.fetch(new Request('https://isolate.local/tools', { headers }))).json()) as {
      tools: Array<{ name: string }>
      presets: Record<string, string[]>
      groups: Record<string, string[]>
    }
    expect(toolsJson.tools.some((t) => t.name === 'outline')).toBe(true)
    expect(toolsJson.presets.readonly).toContain('files_readonly')
    expect(toolsJson.groups.history).toContain('history_read')

    const skillsJson = (await (await srv.fetch(new Request('https://isolate.local/skills', { headers }))).json()) as {
      skills: Array<{ name: string }>
    }
    expect(skillsJson.skills.some((s) => s.name === 'bot')).toBe(true)

    const memJson = (await (await srv.fetch(new Request('https://isolate.local/memory', { headers }))).json()) as {
      facts: Array<{ text: string }>
      profile: { role: string }
    }
    expect(memJson.facts[0].text).not.toContain('sk-ant-secret1234567890abcdef')
    expect(memJson.profile.role).toBe('Engineer')
  })
})
