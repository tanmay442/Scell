import { createVfs, createQuotaVfs, VfsCheckpointManager, encodeVfsSlab, decodeVfsSlab } from '../vfs'
import type { EgressPolicy, VfsQuota } from '../vfs/policy'
import { scopeVfs } from '../vfs/scope'
import type { Vfs, VfsFileMap } from '../vfs/types'
import { vfsPath } from '../vfs/types'
import { createShell, type Shell } from '../shell/shell'
import { runAgent } from '../shell/commands/agent'
import { loadSchedules, dueSchedules, markScheduleRan, readPlan } from '../shell/commands/agent-schedule'
import { listSessions, loadSession } from '../shell/commands/agent-sessions'
import { readSessionTranscript } from '../shell/commands/agent-history'
import { registryEntries } from '../shell/commands/agent-tools'
import { TOOLSET_PRESETS, TOOLSET_MEMBERS } from '../shell/commands/agent-toolsets'
import { loadSkills } from '../shell/commands/agent-skills'
import { listMemoryFacts, readUserProfile } from '../shell/commands/agent-memory'
import { redactSecrets } from '../shell/commands/agent-redact'
import type { TokenUsage } from '../shell/commands/agent-providers'
import { runApiFunction } from '../preview/run-api'

/**
 * Pure-V8 Single-Isolate Fetch Server (`(Request) => Promise<Response>`).
 *
 * Runs the ENTIRE Scell stack — VFS with byte/file quotas, instant binary SCL1
 * slab hibernation/restore, time-travel checkpoints, bash/node/git/npm shell,
 * parallel-tool AI agent loop with SSE streaming, thread-scoped isolation,
 * SSRF/egress policy, and Vercel-style dynamic `api/` serverless functions —
 * inside ONE pure V8 isolate with ZERO Node/OS/host dependencies.
 *
 * Drop-in compatible with Cloudflare Workers (`workerd`), Deno Deploy,
 * V8 isolate fleets, ServiceWorkers, or any Web-Standard Fetch server.
 */

export interface IsolateServerOptions {
  /** Initial VFS files to seed the isolate */
  initialFiles?: VfsFileMap
  /** Optional hard VFS byte/file quota to protect multi-tenant host memory */
  vfsQuota?: VfsQuota
  /** Optional network egress policy (SSRF/domain allow/deny) */
  egressPolicy?: EgressPolicy
  /** Optional bearer token required on all non-health requests */
  bearerToken?: string
  /** Optional project directory for `/api/*` preview function routing (default: `/home/user`) */
  apiProjectDir?: string
  /** Max checkpoints retained in memory (default: 25) */
  maxCheckpoints?: number
}

export interface IsolateServer {
  fetch(request: Request): Promise<Response>
  vfs: Vfs
  shell: Shell
  checkpoints: VfsCheckpointManager
  /** Serialize the entire isolate workspace into a compact SCL1 binary slab for instant hibernation */
  exportSlab(): Uint8Array
  /** Restore a hibernated SCL1 binary slab into this isolate */
  importSlab(slab: Uint8Array): { restored: number }
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extraHeaders },
  })
}

export function createIsolateServer(opts: IsolateServerOptions = {}): IsolateServer {
  const baseVfs = createVfs(opts.initialFiles)
  const vfs = opts.vfsQuota ? createQuotaVfs(baseVfs, opts.vfsQuota) : baseVfs
  const shell = createShell(vfs)
  const checkpoints = new VfsCheckpointManager(vfs, { maxCheckpoints: opts.maxCheckpoints ?? 25 })
  const apiProjectDir = opts.apiProjectDir ?? '/home/user'

  const exportSlab = (): Uint8Array => encodeVfsSlab(vfs.snapshot())

  const importSlab = (slab: Uint8Array): { restored: number } => {
    const map = decodeVfsSlab(slab)
    if (map === null) throw new Error('invalid SCL1 binary slab')
    let count = 0
    for (const [p, val] of Object.entries(map)) {
      if (typeof val === 'string') vfs.write(p, val)
      else vfs.writeBytes(p, val)
      count++
    }
    return { restored: count }
  }

  const checkAuth = (request: Request): Response | null => {
    if (!opts.bearerToken) return null
    const auth = request.headers.get('authorization') ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    if (!constantTimeEquals(token, opts.bearerToken)) {
      return jsonResponse({ error: 'unauthorized' }, 401)
    }
    return null
  }

  const handleFetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const pathname = url.pathname
    const method = request.method.toUpperCase()

    // Health probe is always public
    if (method === 'GET' && pathname === '/health') {
      return jsonResponse({
        ok: true,
        runtime: 'pure-v8-isolate',
        files: vfs.listAllFiles().length,
        revision: vfs.revision ? vfs.revision() : 0,
        checkpoints: checkpoints.list().length,
        memory: vfs.memoryStats ? vfs.memoryStats() : undefined,
        checkpointMemory: checkpoints.memoryStats(),
        schedules: loadSchedules(vfs).length,
      })
    }

    const denied = checkAuth(request)
    if (denied !== null) return denied

    try {
      // ---- VFS endpoints ----
      if (method === 'GET' && pathname === '/vfs/files') {
        const prefix = url.searchParams.get('prefix')
        const files = prefix
          ? (vfs.listFilesUnder ? vfs.listFilesUnder(vfsPath.normalize(prefix)) : vfs.listAllFiles().filter((p) => p.startsWith(prefix)))
          : vfs.listAllFiles()
        return jsonResponse({ files, revision: vfs.revision ? vfs.revision() : 0 })
      }

      if (pathname === '/vfs/file') {
        const rawPath = url.searchParams.get('path')
        if (!rawPath) return jsonResponse({ error: 'missing ?path= parameter' }, 400)
        const path = vfsPath.normalize(rawPath)
        if (method === 'GET') {
          const text = vfs.read(path)
          if (text !== null) return new Response(text, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
          const bytes = vfs.readBytes(path)
          if (bytes !== null) return new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
          return jsonResponse({ error: `not found: ${path}` }, 404)
        }
        if (method === 'PUT' || method === 'POST') {
          const ct = (request.headers.get('content-type') ?? '').toLowerCase()
          if (ct.includes('octet-stream') || url.searchParams.get('binary') === '1') {
            vfs.writeBytes(path, new Uint8Array(await request.arrayBuffer()))
          } else {
            vfs.write(path, await request.text())
          }
          return jsonResponse({ ok: true, path, revision: vfs.revision ? vfs.revision() : 0 })
        }
        if (method === 'DELETE') {
          vfs.delete(path)
          return jsonResponse({ ok: true, path, revision: vfs.revision ? vfs.revision() : 0 })
        }
      }

      // ---- SCL1 binary slab hibernation / restore ----
      if (pathname === '/vfs/slab') {
        if (method === 'GET') {
          const slab = exportSlab()
          return new Response(new Uint8Array(slab), {
            status: 200,
            headers: {
              'content-type': 'application/octet-stream',
              'x-scell-slab-bytes': String(slab.byteLength),
            },
          })
        }
        if (method === 'POST' || method === 'PUT') {
          const slab = new Uint8Array(await request.arrayBuffer())
          const res = importSlab(slab)
          return jsonResponse({ ok: true, ...res })
        }
      }

      if (method === 'POST' && pathname === '/vfs/compact') {
        const freedBytes = vfs.compactMemory ? vfs.compactMemory() : 0
        return jsonResponse({
          ok: true,
          freedBytes,
          memory: vfs.memoryStats ? vfs.memoryStats() : undefined,
          checkpointMemory: checkpoints.memoryStats(),
        })
      }

      // ---- Cron schedules ----
      if (method === 'GET' && pathname === '/schedules') {
        return jsonResponse({ schedules: loadSchedules(vfs) })
      }

      // ---- Read-only inspection endpoints (sessions, tools, skills, memory) ----
      if (method === 'GET' && pathname === '/sessions') {
        const files = listSessions(vfs).slice(0, 50)
        const sessions = files.map((file) => {
          const id = file.replace(/\.json$/, '')
          const loaded = loadSession(vfs, id)
          if ('error' in loaded) return { id, title: null, provider: null, model: null, startedAt: null, steps: 0 }
          const s = loaded.session
          return {
            id: s.id,
            title: s.title ? redactSecrets(s.title) : null,
            prompt: redactSecrets(s.prompt.slice(0, 160)),
            provider: s.provider,
            model: s.model,
            startedAt: s.startedAt,
            steps: s.steps,
            ...(s.usage ? { usage: s.usage } : {}),
          }
        })
        return jsonResponse({ sessions })
      }
      if (method === 'GET' && pathname.startsWith('/sessions/')) {
        let id: string
        try {
          id = decodeURIComponent(pathname.slice('/sessions/'.length))
        } catch {
          return jsonResponse({ error: 'bad session id' }, 400)
        }
        if (!id || id.includes('/') || id.includes('..')) {
          return jsonResponse({ error: 'bad session id' }, 400)
        }
        const loaded = loadSession(vfs, id)
        if ('error' in loaded) return jsonResponse({ error: loaded.error }, 404)
        const transcriptRes = readSessionTranscript(vfs, id, 40)
        const transcript = 'ok' in transcriptRes ? transcriptRes.content : ''
        const plan = readPlan(vfs, id)
        return jsonResponse({
          id: loaded.session.id,
          transcript,
          usage: loaded.session.usage ?? null,
          plan,
        })
      }
      if (method === 'GET' && pathname === '/tools') {
        const { entries } = registryEntries(vfs)
        return jsonResponse({
          tools: entries.map((e) => ({ name: e.name, description: e.description, approval: e.approval, custom: e.custom })),
          presets: TOOLSET_PRESETS,
          groups: TOOLSET_MEMBERS,
        })
      }
      if (method === 'GET' && pathname === '/skills') {
        const { skills } = loadSkills(vfs, '/home/user')
        return jsonResponse({
          skills: skills.map((s) => ({ name: s.name, description: s.description, source: s.source })),
        })
      }
      if (method === 'GET' && pathname === '/memory') {
        const facts = listMemoryFacts(vfs).map((f) => ({ ...f, text: redactSecrets(f.text) }))
        const profile = readUserProfile(vfs)
        return jsonResponse({ facts, profile })
      }
      if (method === 'POST' && pathname === '/schedules/tick') {
        const body = (await request.json().catch(() => ({}))) as { nowMs?: number; execute?: boolean }
        const nowMs = typeof body.nowMs === 'number' ? body.nowMs : Date.now()
        const due = dueSchedules(vfs, nowMs)
        const results: Array<{ id: string; name: string; nextRunAt: string | null; ran: boolean; exitCode?: number }> = []
        for (const item of due) {
          let exitCode: number | undefined
          if (body.execute === true) {
            const run = await runAgent(vfs, [item.task], {
              cwd: '/home/user',
              shell,
              checkpoints,
              egressPolicy: opts.egressPolicy,
            })
            exitCode = run.exitCode
          }
          const updated = markScheduleRan(vfs, item.id, nowMs)
          results.push({
            id: item.id,
            name: item.name,
            nextRunAt: updated?.nextRunAt ?? null,
            ran: body.execute === true,
            ...(exitCode !== undefined ? { exitCode } : {}),
          })
        }
        return jsonResponse({ ok: true, due: due.length, results })
      }

      // ---- Checkpoints ----
      if (pathname === '/checkpoints') {
        if (method === 'GET') return jsonResponse({ checkpoints: checkpoints.list() })
        if (method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as { label?: string; rootDir?: string }
          const meta = checkpoints.save(body.label ?? 'api checkpoint', body.rootDir ?? '/home/user')
          return jsonResponse({ ok: true, checkpoint: meta }, 201)
        }
      }
      const cpMatch = /^\/checkpoints\/([^/]+)\/(diff|restore)$/.exec(pathname)
      if (cpMatch) {
        const [, id, action] = cpMatch
        if (action === 'diff' && method === 'GET') {
          const diff = checkpoints.diff(id)
          if ('error' in diff) return jsonResponse(diff, 404)
          return jsonResponse(diff)
        }
        if (action === 'restore' && method === 'POST') {
          const restored = checkpoints.restore(id)
          if ('error' in restored) return jsonResponse(restored, 404)
          return jsonResponse({ ok: true, ...restored })
        }
      }

      // ---- Shell execution ----
      if (method === 'POST' && pathname === '/shell/exec') {
        let body: { command?: string; cwd?: string; timeoutMs?: number }
        try {
          body = (await request.json()) as { command?: string; cwd?: string; timeoutMs?: number }
        } catch {
          return jsonResponse({ error: 'invalid JSON body' }, 400)
        }
        if (!body || typeof body.command !== 'string' || !body.command) {
          return jsonResponse({ error: 'missing command' }, 400)
        }
        const res = await shell.exec(body.command, body.cwd ?? '/home/user', undefined, {
          ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
        })
        return jsonResponse(res)
      }

      // ---- Agent execution (JSON or SSE stream) ----
      if (method === 'POST' && pathname === '/agent/run') {
        let body: {
          prompt?: string
          threadId?: string
          resumeId?: string
          maxSteps?: number
          stream?: boolean
          autoCheckpoint?: boolean
          toolsets?: string[]
          contextWindow?: number
        }
        try {
          body = (await request.json()) as typeof body
        } catch {
          return jsonResponse({ error: 'invalid JSON body' }, 400)
        }
        const prompt = String(body?.prompt ?? '').trim()
        if (!prompt) return jsonResponse({ error: 'missing prompt' }, 400)

        let threadId: string | undefined
        if (body.threadId !== undefined && body.threadId !== '') {
          if (typeof body.threadId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(body.threadId)) {
            return jsonResponse({ error: 'invalid threadId' }, 400)
          }
          threadId = body.threadId
        }
        const workDir = threadId ? `/home/user/threads/${threadId}` : '/home/user'
        if (threadId && !vfs.isDir(workDir)) vfs.mkdir(workDir)
        const targetVfs = threadId ? scopeVfs(vfs, workDir, { '/home/user/.cell': '/home/user/.cell' }) : vfs
        const targetShell = threadId ? createShell(targetVfs) : shell
        const targetCheckpoints = threadId ? new VfsCheckpointManager(targetVfs) : checkpoints

        if (body.autoCheckpoint === true) {
          targetCheckpoints.save(`pre-turn: ${prompt.slice(0, 60)}`, workDir)
        }

        const args: string[] = []
        if (body.resumeId) args.push('--resume', body.resumeId)
        if (body.maxSteps !== undefined) args.push('--steps', String(body.maxSteps))
        args.push(prompt)

        const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
        const onUsage = (u: TokenUsage) => {
          totalUsage.inputTokens += u.inputTokens
          totalUsage.outputTokens += u.outputTokens
          totalUsage.cacheReadTokens = (totalUsage.cacheReadTokens ?? 0) + (u.cacheReadTokens ?? 0)
          totalUsage.cacheWriteTokens = (totalUsage.cacheWriteTokens ?? 0) + (u.cacheWriteTokens ?? 0)
        }

        if (body.stream === true) {
          const enc = new TextEncoder()
          const abort = new AbortController()
          const onReqAbort = () => abort.abort(request.signal.reason ?? new Error('client disconnected'))
          if (request.signal.aborted) onReqAbort()
          else request.signal.addEventListener('abort', onReqAbort, { once: true })
          let sessionIdOut = ''
          let closed = false
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              const sendEvent = (event: string, data: unknown) => {
                if (closed) return
                try {
                  controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
                } catch {
                  closed = true
                  abort.abort(new Error('stream closed'))
                }
              }
              try {
                const res = await runAgent(targetVfs, args, {
                  cwd: workDir,
                  shell: targetShell,
                  checkpoints: targetCheckpoints,
                  egressPolicy: opts.egressPolicy,
                  threadId,
                  signal: abort.signal,
                  ...(Array.isArray(body.toolsets) ? { toolsets: body.toolsets.filter((t): t is string => typeof t === 'string') } : {}),
                  ...(typeof body.contextWindow === 'number' && Number.isFinite(body.contextWindow) && body.contextWindow > 0 ? { contextWindow: body.contextWindow } : {}),
                  onSession: (id) => {
                    if (!sessionIdOut) sessionIdOut = id
                    sendEvent('session', { sessionId: id })
                  },
                  onProgress: (line) => sendEvent('delta', { text: line }),
                  onToolResult: (call, result) => sendEvent('tool_result', { name: call.name, id: call.id, isError: result.isError ?? false }),
                  onUsage,
                })
                sendEvent('done', {
                  sessionId: sessionIdOut,
                  exitCode: res.exitCode,
                  stdout: res.stdout,
                  stderr: res.stderr,
                  usage: totalUsage,
                })
              } catch (err) {
                sendEvent('error', { error: err instanceof Error ? err.message : String(err) })
              } finally {
                request.signal.removeEventListener('abort', onReqAbort)
                if (!closed) {
                  closed = true
                  try {
                    controller.close()
                  } catch {
                    // already closed
                  }
                }
              }
            },
            cancel() {
              closed = true
              request.signal.removeEventListener('abort', onReqAbort)
              abort.abort(new Error('stream cancelled'))
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
          })
        }

        let sessionIdOut = ''
        const res = await runAgent(targetVfs, args, {
          cwd: workDir,
          shell: targetShell,
          checkpoints: targetCheckpoints,
          egressPolicy: opts.egressPolicy,
          threadId,
          ...(Array.isArray(body.toolsets) ? { toolsets: body.toolsets.filter((t): t is string => typeof t === 'string') } : {}),
          ...(typeof body.contextWindow === 'number' && Number.isFinite(body.contextWindow) && body.contextWindow > 0 ? { contextWindow: body.contextWindow } : {}),
          onSession: (id) => { if (!sessionIdOut) sessionIdOut = id },
          onUsage,
        })
        return jsonResponse({
          sessionId: sessionIdOut,
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          usage: totalUsage,
        }, res.exitCode === 0 ? 200 : 500)
      }

      // ---- Vercel-style dynamic /api/* serverless functions ----
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        const headersObj: Record<string, string> = {}
        request.headers.forEach((v, k) => { headersObj[k.toLowerCase()] = v })
        const bodyText = method === 'GET' || method === 'HEAD' ? null : await request.text()
        const apiRes = await runApiFunction(vfs, apiProjectDir, {
          method,
          path: `${pathname}${url.search}`,
          body: bodyText,
          headers: headersObj,
        })
        if ('error' in apiRes) return jsonResponse(apiRes, 404)
        const outHeaders: Record<string, string> = {
          'content-type': apiRes.contentType,
          ...(apiRes.headers ?? {}),
        }
        if (apiRes.isBase64Encoded) {
          const bin = atob(apiRes.body)
          const bytes = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
          return new Response(bytes, { status: apiRes.status, headers: outHeaders })
        }
        return new Response(apiRes.body, { status: apiRes.status, headers: outHeaders })
      }

      return jsonResponse({ error: `not found: ${method} ${pathname}` }, 404)
    } catch (err) {
      const status = (err as { code?: string })?.code === 'ENOSPC' ? 507 : 500
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, status)
    }
  }

  return { fetch: handleFetch, vfs, shell, checkpoints, exportSlab, importSlab }
}
