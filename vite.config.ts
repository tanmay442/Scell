import { lookup } from 'node:dns/promises'
import { readFileSync, existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { checkEgressUrl } from './src/vfs/policy'

interface PiModel {
  id: string
  name?: string
  contextWindow?: number
}

interface PiProvider {
  baseUrl?: string
  api?: string
  apiKey?: string
  models?: PiModel[]
}

const LOCAL_PROXY_KEY_SENTINEL = '__local_proxy__'

interface ResolvedLocalProvider {
  id: string
  name: string
  provider: 'compat' | 'anthropic' | 'openai' | 'gemini'
  baseURL: string
  directBaseURL: string
  apiKey: string
  configuredModels: Array<{ id: string; label: string; contextWindow?: number }>
}

function readPiProviders(): Record<string, PiProvider> {
  try {
    const modelsPath = join(homedir(), '.pi', 'agent', 'models.json')
    if (!existsSync(modelsPath)) return {}
    const raw = JSON.parse(readFileSync(modelsPath, 'utf8')) as { providers?: Record<string, PiProvider> }
    return raw.providers ?? {}
  } catch {
    return {}
  }
}

function mapProviderKind(api?: string): 'compat' | 'anthropic' | 'openai' | 'gemini' {
  const norm = (api ?? '').toLowerCase()
  if (norm.includes('anthropic')) return 'anthropic'
  if (norm.includes('gemini') || norm.includes('google')) return 'gemini'
  return 'compat'
}

function formatProviderName(key: string): string {
  return key
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(' ')
}

function isLocalhostUrl(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url)
}

function listLocalProviders(): ResolvedLocalProvider[] {
  const raw = readPiProviders()
  const out: Array<{ item: ResolvedLocalProvider; hasKey: boolean }> = []
  for (const [key, cfg] of Object.entries(raw)) {
    if (!cfg?.baseUrl || typeof cfg.baseUrl !== 'string' || cfg.baseUrl.trim() === '') continue
    const cleanBase = cfg.baseUrl.trim().replace(/\/+$/, '')
    const hasKey = typeof cfg.apiKey === 'string' && cfg.apiKey.trim() !== ''
    const configuredModels = (cfg.models ?? [])
      .filter((m): m is PiModel => Boolean(m && typeof m.id === 'string' && m.id.trim() !== ''))
      .map((m) => ({
        id: m.id.trim(),
        label: m.name && m.name.trim() !== '' && m.name.trim() !== m.id.trim() ? `${m.name.trim()} (${m.id.trim()})` : m.id.trim(),
        ...(typeof m.contextWindow === 'number' ? { contextWindow: m.contextWindow } : {}),
      }))
    out.push({
      hasKey,
      item: {
        id: key,
        name: formatProviderName(key),
        provider: mapProviderKind(cfg.api),
        baseURL: `/__proxy/provider/${encodeURIComponent(key)}`,
        directBaseURL: cleanBase,
        apiKey: hasKey ? LOCAL_PROXY_KEY_SENTINEL : '',
        configuredModels,
      },
    })
  }
  // Prefer remote API-keyed providers ahead of local loopback providers;
  // among remote keyed providers, prefer the richer configured catalog first.
  return out
    .sort((a, b) => {
      const score = (e: { item: ResolvedLocalProvider; hasKey: boolean }) =>
        e.hasKey && !isLocalhostUrl(e.item.directBaseURL) ? 0 : 1
      const diff = score(a) - score(b)
      if (diff !== 0) return diff
      return b.item.configuredModels.length - a.item.configuredModels.length
    })
    .map((e) => e.item)
}

async function readBodyBuffer(req: IncomingMessage, maxBytes?: number): Promise<Buffer | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return undefined
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buf.byteLength
    if (maxBytes !== undefined && total > maxBytes) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 })
    }
    chunks.push(buf)
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined
}

const FORWARD_REQ_HEADERS = new Set([
  'content-type',
  'authorization',
  'accept',
  'x-api-key',
  'anthropic-version',
  'anthropic-beta',
  'user-agent',
])

const SKIP_RES_HEADERS = new Set([
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'connection',
  'keep-alive',
])

const PUBLIC_FETCH_DEFAULT_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const PUBLIC_FETCH_MAX_BYTES = 20 * 1024 * 1024 // 20 MB cap
const PUBLIC_FETCH_MAX_REDIRECTS = 5

/** Validate that a public URL passes SSRF rules AND that every DNS-resolved IP is public. */
async function validatePublicTarget(rawUrl: string): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
  const checked = checkEgressUrl(rawUrl)
  if (!checked.ok) return checked
  const host = checked.url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) === 0) {
    try {
      const records = await lookup(host, { all: true })
      if (records.length === 0) return { ok: false, reason: `could not resolve host '${host}'` }
      for (const rec of records) {
        const ipHost = rec.address.includes(':') ? `[${rec.address}]` : rec.address
        const ipCheck = checkEgressUrl(`http://${ipHost}/`)
        if (!ipCheck.ok) {
          return { ok: false, reason: `refused host '${host}' resolving to private address` }
        }
      }
    } catch {
      return { ok: false, reason: `DNS lookup failed for '${host}'` }
    }
  }
  return checked
}

/**
 * Dev-only middleware:
 * 1. `GET /__local/providers` dynamically discovers ALL providers from
 *    `~/.pi/agent/models.json` without hardcoding any provider name, URL,
 *    model list, or API key into source files or production builds.
 * 2. `/__proxy/provider/<id>/*` dynamically proxies requests (including live
 *    SSE streaming and `/models`) to the configured `baseUrl` of `<id>`,
 *    stripping browser Origin/Referer/Sec-Fetch headers so CORS and WAF
 *    checks never block browser or Tailnet clients.
 */
function localPiProvidersPlugin(): Plugin {
  return {
    name: 'local-pi-providers',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__local/providers', (_req, res) => {
        res.setHeader('content-type', 'application/json')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify({ providers: listLocalProviders() }))
      })

      /**
       * SSRF-hardened public HTTP egress relay (`/__proxy/fetch?url=...`) so
       * browser-hosted V8 isolates (`web_fetch`, `web_search`, `curl`, Python
       * `requests`/`urllib`) can reach public websites without hitting browser
       * CORS blocks, while strictly blocking loopback, RFC1918, Tailscale
       * CGNAT (100.64.0.0/10), cloud metadata, and private DNS targets.
       */
      server.middlewares.use('/__proxy/fetch', async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method === 'OPTIONS') {
          res.statusCode = 204
          res.end()
          return
        }
        const parsedReq = new URL(req.url ?? '/', 'http://localhost')
        const targetParam = parsedReq.searchParams.get('url')?.trim() ?? ''
        if (!targetParam) {
          res.statusCode = 400
          res.setHeader('x-cell-proxy', '1')
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ error: 'Missing ?url= query parameter' }))
          return
        }

        const abort = new AbortController()
        res.on('close', () => {
          if (!res.writableEnded) abort.abort()
        })

        try {
          const body = await readBodyBuffer(req, PUBLIC_FETCH_MAX_BYTES)
          const headers: Record<string, string> = {
            'user-agent': PUBLIC_FETCH_DEFAULT_UA,
            'accept-language': 'en-US,en;q=0.9',
          }
          for (const [k, v] of Object.entries(req.headers)) {
            if (v === undefined) continue
            const lower = k.toLowerCase()
            const val = Array.isArray(v) ? v.join(', ') : v
            if (lower === 'x-forward-user-agent') headers['user-agent'] = val
            else if (lower === 'x-forward-referer') headers['referer'] = val
            else if (lower === 'content-type' || lower === 'accept' || lower === 'accept-language' || lower === 'authorization') {
              headers[lower] = val
            }
          }

          let currentUrl = targetParam
          let method = req.method ?? 'GET'
          let currentBody: Uint8Array | undefined = body ? new Uint8Array(body) : undefined
          let upstream: Response | null = null
          let exceededRedirects = false

          for (let hop = 0; hop <= PUBLIC_FETCH_MAX_REDIRECTS; hop++) {
            const check = await validatePublicTarget(currentUrl)
            if (!check.ok) {
              res.statusCode = 403
              res.setHeader('x-cell-proxy', '1')
              res.setHeader('content-type', 'application/json')
              res.end(JSON.stringify({ error: check.reason }))
              return
            }
            const timeout = AbortSignal.timeout(25_000)
            const signal = AbortSignal.any([abort.signal, timeout])
            upstream = await fetch(check.url.toString(), {
              method,
              headers,
              body: method === 'GET' || method === 'HEAD' ? undefined : currentBody,
              redirect: 'manual',
              signal,
            })
            if (upstream.status >= 300 && upstream.status < 400) {
              const loc = upstream.headers.get('location')
              if (!loc) break
              if (hop === PUBLIC_FETCH_MAX_REDIRECTS) {
                upstream.body?.cancel().catch(() => {})
                exceededRedirects = true
                break
              }
              const nextUrl = new URL(loc, check.url)
              if (nextUrl.origin !== check.url.origin) {
                delete headers['authorization']
              }
              if (check.url.protocol === 'https:' && nextUrl.protocol === 'http:') {
                delete headers['referer']
              }
              upstream.body?.cancel().catch(() => {})
              currentUrl = nextUrl.toString()
              if (upstream.status === 303 || ((upstream.status === 301 || upstream.status === 302) && method === 'POST')) {
                method = 'GET'
                currentBody = undefined
              }
              continue
            }
            break
          }

          if (!upstream || exceededRedirects) {
            res.statusCode = 502
            res.setHeader('x-cell-proxy', '1')
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({ error: 'Too many redirects' }))
            return
          }

          res.statusCode = upstream.status
          res.setHeader('x-cell-proxy', '1')
          res.setHeader('x-final-url', currentUrl)
          upstream.headers.forEach((value, key) => {
            const lower = key.toLowerCase()
            if (!SKIP_RES_HEADERS.has(lower) && lower !== 'set-cookie') {
              res.setHeader(key, value)
            }
          })
          res.flushHeaders()
          if (!upstream.body || req.method === 'HEAD') {
            res.end()
            return
          }
          const reader = upstream.body.getReader()
          let written = 0
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            if (value) {
              written += value.byteLength
              if (written > PUBLIC_FETCH_MAX_BYTES) {
                reader.cancel().catch(() => {})
                break
              }
              res.write(value)
            }
          }
          res.end()
        } catch (err) {
          if (abort.signal.aborted) {
            if (!res.writableEnded) res.end()
            return
          }
          if (!res.headersSent) {
            res.statusCode = (err as { statusCode?: number })?.statusCode ?? 502
            res.setHeader('x-cell-proxy', '1')
            res.setHeader('content-type', 'application/json')
          }
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
        }
      })

      server.middlewares.use('/__proxy/provider', async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method === 'OPTIONS') {
          res.statusCode = 204
          res.end()
          return
        }
        const rawUrl = req.url ?? '/'
        const qIdx = rawUrl.indexOf('?')
        const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
        const query = qIdx === -1 ? '' : rawUrl.slice(qIdx)
        const match = /^\/([^/]+)(\/.*)?$/.exec(pathname)
        if (!match) {
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'Missing provider id in /__proxy/provider/<id>/...' }))
          return
        }
        const providerId = decodeURIComponent(match[1])
        const restPath = match[2] ?? ''
        const providers = readPiProviders()
        const cfg = providers[providerId]
        if (!cfg?.baseUrl) {
          res.statusCode = 404
          res.end(JSON.stringify({ error: `Provider "${providerId}" not configured in ~/.pi/agent/models.json` }))
          return
        }
        const kind = mapProviderKind(cfg.api)
        const searchParams = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query)
        const headers: Record<string, string> = {}
        for (const [k, v] of Object.entries(req.headers)) {
          const lower = k.toLowerCase()
          if (!FORWARD_REQ_HEADERS.has(lower) || v === undefined) continue
          headers[lower] = Array.isArray(v) ? v.join(', ') : v
        }
        const sentinelAuth = headers.authorization === `Bearer ${LOCAL_PROXY_KEY_SENTINEL}`
        const sentinelApiKey = headers['x-api-key'] === LOCAL_PROXY_KEY_SENTINEL
        const sentinelQueryKey = searchParams.get('key') === LOCAL_PROXY_KEY_SENTINEL
        const needsKeyInjection =
          (!headers.authorization || sentinelAuth) &&
          (!headers['x-api-key'] || sentinelApiKey) &&
          (!searchParams.has('key') || sentinelQueryKey)
        if (needsKeyInjection && cfg.apiKey) {
          if (sentinelAuth) delete headers.authorization
          if (sentinelApiKey) delete headers['x-api-key']
          if (kind === 'anthropic') {
            headers['x-api-key'] = cfg.apiKey
          } else if (kind === 'gemini') {
            searchParams.set('key', cfg.apiKey)
          } else {
            headers.authorization = `Bearer ${cfg.apiKey}`
          }
        }
        const finalQuery = searchParams.toString()
        const targetUrl = `${cfg.baseUrl.trim().replace(/\/+$/, '')}${restPath}${finalQuery ? `?${finalQuery}` : ''}`

        const abort = new AbortController()
        res.on('close', () => {
          if (!res.writableEnded) abort.abort()
        })

        try {
          const body = await readBodyBuffer(req)
          const upstream = await fetch(targetUrl, {
            method: req.method ?? 'GET',
            headers,
            body: body ? new Uint8Array(body) : undefined,
            signal: abort.signal,
          })
          res.statusCode = upstream.status
          upstream.headers.forEach((value, key) => {
            if (!SKIP_RES_HEADERS.has(key.toLowerCase())) {
              res.setHeader(key, value)
            }
          })
          res.flushHeaders()
          if (!upstream.body) {
            res.end()
            return
          }
          const reader = upstream.body.getReader()
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            if (value) res.write(value)
          }
          res.end()
        } catch (err) {
          if (abort.signal.aborted) {
            if (!res.writableEnded) res.end()
            return
          }
          if (!res.headersSent) {
            res.statusCode = 502
            res.setHeader('content-type', 'application/json')
          }
          res.end(JSON.stringify({ error: `Proxy error for ${providerId}: ${err instanceof Error ? err.message : String(err)}` }))
        }
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), localPiProvidersPlugin()],
  resolve: {
    alias: {
      // just-bash's browser bundle imports node:zlib for gzip commands —
      // give it the fflate-backed shim instead
      'node:zlib': fileURLToPath(new URL('./src/shell/zlib-shim.ts', import.meta.url)),
    },
  },
  server: {
    // Expose on localhost + LAN/Tailnet so you can reach Scell over Tailscale
    host: true,
    allowedHosts: true,
    // README, all e2e scripts and the preview probes agree on :5199 —
    // pin it so plain `pnpm dev` lands there instead of vite's :5173
    port: 5199,
    fs: { allow: ['..'] },
  },
  worker: { format: 'es' },
})
