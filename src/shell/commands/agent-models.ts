import { redactSecrets } from './agent-redact'

/**
 * Dynamic live model discovery for any configured LLM provider.
 *
 * Pure V8 / browser-compatible (uses standard `fetch` only, zero host imports,
 * zero hardcoded model lists). Given a provider kind, optional baseURL, and
 * API key, queries the provider's live `/models` endpoint and normalizes the
 * returned catalog.
 */

export interface DiscoveredModel {
  id: string
  label: string
  ownedBy?: string
  contextWindow?: number
}

export interface FetchModelsOptions {
  provider: string
  apiKey?: string
  baseURL?: string
  force?: boolean
  signal?: AbortSignal
}

export interface FetchModelsResult {
  models: DiscoveredModel[]
  error?: string
}

interface CacheEntry {
  at: number
  models: DiscoveredModel[]
}

const CACHE_TTL_MS = 60_000
const modelCache = new Map<string, CacheEntry>()

function cacheKey(opts: FetchModelsOptions): string {
  const keyTail = opts.apiKey ? `${opts.apiKey.length}:${opts.apiKey.slice(-4)}` : 'nokey'
  return `${opts.provider}|${(opts.baseURL ?? '').replace(/\/+$/, '')}|${keyTail}`
}

export function clearModelCache(): void {
  modelCache.clear()
}

function normalizeModelList(raw: unknown, provider: string): DiscoveredModel[] {
  let items: unknown[] = []
  if (Array.isArray(raw)) {
    items = raw
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    if (Array.isArray(obj.data)) items = obj.data
    else if (Array.isArray(obj.models)) items = obj.models
  }

  const seen = new Set<string>()
  const out: DiscoveredModel[] = []
  for (const item of items) {
    if (typeof item === 'string') {
      const id = item.trim()
      if (id && !seen.has(id)) {
        seen.add(id)
        out.push({ id, label: id })
      }
      continue
    }
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>

    // Gemini returns { name: "models/gemini-...", displayName, supportedGenerationMethods }
    if (provider === 'gemini') {
      const methods = Array.isArray(rec.supportedGenerationMethods)
        ? (rec.supportedGenerationMethods as unknown[]).map(String)
        : null
      if (methods !== null && !methods.includes('generateContent')) continue
      const rawName = String(rec.name ?? rec.id ?? '').trim()
      const id = rawName.replace(/^models\//, '')
      if (!id || seen.has(id)) continue
      seen.add(id)
      const displayName = typeof rec.displayName === 'string' && rec.displayName.trim() !== '' ? rec.displayName.trim() : id
      const ctx = typeof rec.inputTokenLimit === 'number' ? rec.inputTokenLimit : undefined
      out.push({ id, label: displayName !== id ? `${displayName} (${id})` : id, ...(ctx ? { contextWindow: ctx } : {}) })
      continue
    }

    const rawId = String(rec.id ?? rec.name ?? '').trim()
    if (!rawId || seen.has(rawId)) continue
    seen.add(rawId)
    const display =
      (typeof rec.display_name === 'string' && rec.display_name.trim()) ||
      (typeof rec.displayName === 'string' && rec.displayName.trim()) ||
      (typeof rec.name === 'string' && rec.name.trim() && rec.name.trim() !== rawId ? rec.name.trim() : '') ||
      rawId
    const ownedBy = typeof rec.owned_by === 'string' && rec.owned_by.trim() ? rec.owned_by.trim() : undefined
    const ctx =
      typeof rec.context_window === 'number'
        ? rec.context_window
        : typeof rec.context_length === 'number'
          ? rec.context_length
          : typeof rec.contextWindow === 'number'
            ? rec.contextWindow
            : undefined
    out.push({
      id: rawId,
      label: display !== rawId ? `${display} (${rawId})` : rawId,
      ...(ownedBy ? { ownedBy } : {}),
      ...(ctx ? { contextWindow: ctx } : {}),
    })
  }
  return out
}

function buildModelsRequest(opts: FetchModelsOptions): { url: string; headers: Record<string, string> } | { error: string } {
  const provider = opts.provider
  const apiKey = (opts.apiKey ?? '').trim()
  const baseURL = (opts.baseURL ?? '').trim().replace(/\/+$/, '')

  if (provider === 'compat') {
    if (!baseURL) return { error: 'Set a Base URL to discover models from an OpenAI-compatible provider.' }
    const headers: Record<string, string> = { accept: 'application/json' }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    return { url: `${baseURL}/models`, headers }
  }

  if (provider === 'openai') {
    if (!apiKey) return { error: 'Add an OpenAI API key to list available models.' }
    return {
      url: `${baseURL || 'https://api.openai.com/v1'}/models`,
      headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
    }
  }

  if (provider === 'anthropic') {
    if (!apiKey) return { error: 'Add an Anthropic API key to list available models.' }
    return {
      url: `${baseURL || 'https://api.anthropic.com/v1'}/models`,
      headers: {
        accept: 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
    }
  }

  if (provider === 'gemini') {
    if (!apiKey) return { error: 'Add a Gemini API key to list available models.' }
    const root = baseURL || 'https://generativelanguage.googleapis.com/v1beta'
    return {
      url: `${root}/models?key=${encodeURIComponent(apiKey)}`,
      headers: { accept: 'application/json' },
    }
  }

  if (provider === 'meta') {
    if (!apiKey) return { error: 'Add a Meta API key to list available models.' }
    return {
      url: `${baseURL || 'https://api.meta.ai/v1'}/models`,
      headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
    }
  }

  return { error: `Unknown provider "${provider}".` }
}

/** Query the configured provider's live `/models` endpoint. */
export async function fetchProviderModels(opts: FetchModelsOptions): Promise<FetchModelsResult> {
  const key = cacheKey(opts)
  if (!opts.force) {
    const cached = modelCache.get(key)
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return { models: cached.models }
    }
  }

  const req = buildModelsRequest(opts)
  if ('error' in req) return { models: [], error: req.error }

  try {
    const timeout = AbortSignal.timeout(12_000)
    const signal = opts.signal
      ? (() => {
          try {
            return AbortSignal.any([timeout, opts.signal])
          } catch {
            return timeout
          }
        })()
      : timeout
    const res = await fetch(req.url, { method: 'GET', headers: req.headers, signal })
    if (!res.ok) {
      const snippet = redactSecrets((await res.text()).slice(0, 200))
      return { models: [], error: `${opts.provider} /models returned HTTP ${res.status}${snippet ? `: ${snippet}` : ''}` }
    }
    const json = (await res.json()) as unknown
    const models = normalizeModelList(json, opts.provider)
    modelCache.set(key, { at: Date.now(), models })
    return { models }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { models: [], error: `Could not fetch models: ${redactSecrets(msg)}` }
  }
}
