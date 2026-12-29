import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearModelCache, fetchProviderModels } from './agent-models'

describe('fetchProviderModels (dynamic provider catalog)', () => {
  const origFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = origFetch
    clearModelCache()
    vi.restoreAllMocks()
  })

  it('fetches OpenAI-compatible /models with bearer auth and parses data[]', async () => {
    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe('/__proxy/provider/tokenharbor/models')
      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer sk-live-123')
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'deepseek-v4.1-flash:free', owned_by: 'deepseek', context_window: 131072 },
            { id: 'mimo-v2.6-flash:free', owned_by: 'xiaomi' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    globalThis.fetch = mockFetch as unknown as typeof fetch

    const res = await fetchProviderModels({
      provider: 'compat',
      baseURL: '/__proxy/provider/tokenharbor/',
      apiKey: 'sk-live-123',
    })
    expect(res.error).toBeUndefined()
    expect(res.models).toEqual([
      { id: 'deepseek-v4.1-flash:free', label: 'deepseek-v4.1-flash:free', ownedBy: 'deepseek', contextWindow: 131072 },
      { id: 'mimo-v2.6-flash:free', label: 'mimo-v2.6-flash:free', ownedBy: 'xiaomi' },
    ])

    // Cached on second call unless force: true
    await fetchProviderModels({ provider: 'compat', baseURL: '/__proxy/provider/tokenharbor', apiKey: 'sk-live-123' })
    expect(mockFetch).toHaveBeenCalledTimes(1)

    await fetchProviderModels({ provider: 'compat', baseURL: '/__proxy/provider/tokenharbor', apiKey: 'sk-live-123', force: true })
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('fetches Anthropic /v1/models with direct browser header and display_name', async () => {
    globalThis.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.anthropic.com/v1/models')
      const headers = init?.headers as Record<string, string>
      expect(headers['x-api-key']).toBe('sk-ant-key')
      expect(headers['anthropic-dangerous-direct-browser-access']).toBe('true')
      return new Response(
        JSON.stringify({ data: [{ id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5' }] }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const res = await fetchProviderModels({ provider: 'anthropic', apiKey: 'sk-ant-key' })
    expect(res.models).toEqual([{ id: 'claude-sonnet-5', label: 'Claude Sonnet 5 (claude-sonnet-5)' }])
  })

  it('fetches Gemini models and filters to generateContent-capable models', async () => {
    globalThis.fetch = vi.fn(async (url: string | URL) => {
      expect(String(url)).toContain('generativelanguage.googleapis.com/v1beta/models?key=gem-key')
      return new Response(
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', inputTokenLimit: 1000000, supportedGenerationMethods: ['generateContent'] },
            { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
          ],
        }),
        { status: 200 },
      )
    }) as unknown as typeof fetch

    const res = await fetchProviderModels({ provider: 'gemini', apiKey: 'gem-key' })
    expect(res.models).toEqual([
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro (gemini-2.5-pro)', contextWindow: 1000000 },
    ])
  })

  it('returns clear error when compat baseURL is missing', async () => {
    const res = await fetchProviderModels({ provider: 'compat', baseURL: '' })
    expect(res.models).toEqual([])
    expect(res.error).toMatch(/Base URL/i)
  })
})
