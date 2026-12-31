import { checkEgressUrl, type EgressPolicy } from '../../vfs/policy'

/**
 * Pure-V8 network fetch helper.
 *
 * - In server/Worker/Node/Vitest V8 isolates (no HTTP browser origin), calls
 *   native `fetch()` directly with zero overhead.
 * - In a browser tab or Web Worker (`http:`/`https:` origin), cross-origin
 *   requests to public URLs normally fail CORS unless the remote server sends
 *   `Access-Control-Allow-Origin`. Routing cross-origin public URLs through
 *   the same-origin SSRF-hardened egress relay (`/__proxy/fetch?url=...`)
 *   avoids CORS failures transparently, falling back to direct `fetch()` if
 *   the static host has no relay endpoint (404).
 */

const RELAY_PATH = '/__proxy/fetch'

/** Origins known to serve CORS directly (skip relay to avoid unnecessary hop). */
const DIRECT_CORS_HOSTS = new Set([
  'registry.npmjs.org',
  'cdn.jsdelivr.net',
  'pypi.org',
  'files.pythonhosted.org',
  'api.github.com',
])

function browserOrigin(): string | null {
  try {
    const loc = (globalThis as { location?: { protocol?: string; origin?: string } }).location
    if (loc && (loc.protocol === 'http:' || loc.protocol === 'https:') && loc.origin && loc.origin !== 'null') {
      return loc.origin
    }
  } catch {
    // non-browser V8 isolate
  }
  return null
}

/** Return the relay URL when running in a browser against a cross-origin public URL, else null. */
export function resolveBrowserRelayUrl(rawUrl: string, egressPolicy?: EgressPolicy): string | null {
  const origin = browserOrigin()
  if (!origin) return null
  let parsed: URL
  try {
    parsed = new URL(rawUrl, origin)
  } catch {
    return null
  }
  if (parsed.origin === origin) return null
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (DIRECT_CORS_HOSTS.has(parsed.hostname.toLowerCase())) return null
  const checked = checkEgressUrl(parsed.toString(), egressPolicy)
  if (!checked.ok) return null
  return `${origin}${RELAY_PATH}?url=${encodeURIComponent(parsed.toString())}`
}

function headersForRelay(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!initHeaders) return out
  const pairs: Array<[string, string]> = []
  if (initHeaders instanceof Headers) {
    initHeaders.forEach((v, k) => pairs.push([k, v]))
  } else if (Array.isArray(initHeaders)) {
    for (const [k, v] of initHeaders) pairs.push([k, v])
  } else {
    for (const [k, v] of Object.entries(initHeaders)) pairs.push([k, v])
  }
  for (const [k, v] of pairs) {
    const lower = k.toLowerCase()
    // Browsers block setting User-Agent directly on fetch(); forward via custom header
    if (lower === 'user-agent') {
      out['x-forward-user-agent'] = v
    } else if (lower === 'referer') {
      out['x-forward-referer'] = v
    } else {
      out[k] = v
    }
  }
  return out
}

export async function isolateFetch(
  rawUrl: string,
  init: RequestInit = {},
  egressPolicy?: EgressPolicy,
): Promise<Response> {
  const relayUrl = resolveBrowserRelayUrl(rawUrl, egressPolicy)
  if (relayUrl !== null) {
    try {
      const relayRes = await fetch(relayUrl, {
        ...init,
        headers: headersForRelay(init.headers),
      })
      // If hosted statically without a dev/edge relay, fall back to direct fetch
      if (relayRes.status !== 404 || relayRes.headers.get('x-cell-proxy') === '1') {
        return relayRes
      }
    } catch {
      // Fall through to direct fetch
    }
  }
  return fetch(rawUrl, init)
}

/** Final URL after redirects (prefers relay's x-final-url header when relayed). */
export function finalUrlOf(response: Response, fallback: string): string {
  const proxied = response.headers.get('x-final-url')
  if (proxied && /^https?:\/\//i.test(proxied)) return proxied
  if (response.url && !response.url.includes(RELAY_PATH)) return response.url
  return fallback
}

/**
 * Read a response body incrementally up to `maxBytes`. Cancels the underlying
 * stream immediately once the cap is exceeded so huge upstream responses
 * cannot OOM the isolate.
 */
export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = response.body?.getReader()
  if (!reader) {
    const buf = new Uint8Array(await response.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      return { bytes: buf.subarray(0, maxBytes), truncated: true }
    }
    return { bytes: buf, truncated: false }
  }
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    if (!value || value.byteLength === 0) continue
    if (total + value.byteLength > maxBytes) {
      const keep = Math.max(0, maxBytes - total)
      if (keep > 0) chunks.push(value.subarray(0, keep))
      total = maxBytes
      truncated = true
      await reader.cancel().catch(() => {})
      break
    }
    chunks.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return { bytes: out, truncated }
}

/**
 * Follow HTTP redirects manually while validating EVERY hop against
 * `checkEgressUrl` BEFORE issuing the request, stripping `authorization` on
 * cross-origin redirects and capping redirect hops at `maxRedirects`.
 */
export async function safeFollowFetch(
  rawUrl: string,
  init: RequestInit = {},
  egressPolicy?: EgressPolicy,
  maxRedirects = 5,
): Promise<{ ok: true; response: Response; finalUrl: string } | { ok: false; reason: string; status?: number }> {
  let currentUrl = rawUrl
  let method = (init.method ?? 'GET').toUpperCase()
  let body = init.body
  const headers: Record<string, string> = {}
  if (init.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => { headers[k] = v })
    } else if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) headers[k] = v
    } else {
      for (const [k, v] of Object.entries(init.headers)) headers[k] = v
    }
  }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const checked = checkEgressUrl(currentUrl, egressPolicy)
    if (!checked.ok) {
      return { ok: false, reason: hop === 0 ? checked.reason : `redirect blocked — ${checked.reason}` }
    }
    const response = await isolateFetch(
      checked.url.toString(),
      {
        ...init,
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
        redirect: 'manual',
      },
      egressPolicy,
    )
    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get('location')
      if (!loc) {
        return { ok: true, response, finalUrl: finalUrlOf(response, checked.url.toString()) }
      }
      if (hop === maxRedirects) {
        response.body?.cancel().catch(() => {})
        return { ok: false, reason: `too many redirects (>${maxRedirects})`, status: response.status }
      }
      let nextUrl: URL
      try {
        nextUrl = new URL(loc, checked.url)
      } catch {
        response.body?.cancel().catch(() => {})
        return { ok: false, reason: `invalid redirect location '${loc}'`, status: response.status }
      }
      if (nextUrl.origin !== checked.url.origin) {
        for (const k of Object.keys(headers)) {
          if (k.toLowerCase() === 'authorization') delete headers[k]
        }
      }
      if (checked.url.protocol === 'https:' && nextUrl.protocol === 'http:') {
        for (const k of Object.keys(headers)) {
          if (k.toLowerCase() === 'referer') delete headers[k]
        }
      }
      response.body?.cancel().catch(() => {})
      currentUrl = nextUrl.toString()
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        method = 'GET'
        body = undefined
      }
      continue
    }
    return { ok: true, response, finalUrl: finalUrlOf(response, checked.url.toString()) }
  }
  return { ok: false, reason: `too many redirects (>${maxRedirects})` }
}
