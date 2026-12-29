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
