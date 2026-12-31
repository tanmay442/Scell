import { redactSecrets } from './agent-redact'
import type { ToolCall, ToolInfo } from './agent-tools'

/**
 * Model transports for the agent harness.
 *
 * META (verified live 2026-10-28 with a curl probe against the machine key):
 *   POST https://api.meta.ai/v1/responses
 *   headers: { content-type: application/json, authorization: Bearer <meta.key> }
 *   body: { model: "muse-spark-1.3-contributor",
 *           input: [{ role: "user", content: [{ type: "input_text", text }] }],
 *           tools: [{ type: "function", name, description, parameters }],
 *           tool_choice: "auto", max_output_tokens }
 *   reply: { id: "resp_…", status: "completed", output: [
 *     { type: "reasoning", … },
 *     { type: "message", role: "assistant",
 *       content: [{ type: "output_text", text }] },
 *     { type: "function_call", id: "fc_…", call_id: "call_…",
 *       name, arguments: "{…json…}" } ], usage: {…} }
 *   follow-up: { model, previous_response_id: "<last resp id>",
 *     input: [{ type: "function_call_output", call_id, output }],
 *     tools, max_output_tokens }
 *   Long multi-step runs can fail a follow-up with 400 "referenced response
 *   not found or expired" (observed live 2026-10-28: the workspace changes
 *   were real and kept, only the summary hop died). The transport re-anchors
 *   once: it drops the dead chain id and replays the flattened turns as a
 *   fresh first turn, so the run continues instead of dying.
 *   stream:true gives SSE: `event: response.output_text.delta` /
 *   `data: {"delta":"…"}` chunks, then `event: response.completed` with the
 *   full response, then a `[DONE]` terminator line.
 *
 * ANTHROPIC: POST https://api.anthropic.com/v1/messages (messages array,
 * tool_use blocks, browser-direct-access header) — unchanged from before.
 * OPENAI: POST https://api.openai.com/v1/chat/completions (chat messages,
 * function tools) — unchanged from before.
 */

export type ProviderKind = 'anthropic' | 'openai' | 'meta' | 'compat' | 'gemini'

/** Providers that speak the OpenAI chat-completions shape. */
export const isOpenAIShaped = (provider: ProviderKind): boolean => provider === 'openai' || provider === 'compat'

export interface FallbackTarget {
  provider: ProviderKind
  model: string
  apiKey?: string
  baseURL?: string
  maxOutputTokens?: number
}

export interface AgentConfig {
  provider: ProviderKind
  apiKey: string
  model: string
  /** 'full' (default): ask-tools run ungated; 'ask': per-call approval */
  permission?: 'full' | 'ask'
  /** reasoning effort across meta/anthropic/openai/gemini (minimal..xhigh) */
  thinking?: string
  maxOutputTokens?: number
  /** compat provider only (or override): API root, e.g. https://api.x.ai/v1 */
  baseURL?: string
  /** optional context window token budget for dynamic compaction threshold */
  contextWindow?: number
  /** optional toolset allow/deny list (presets, groups, tool names, or -exclusions) */
  toolsets?: string[]
  /** optional fallback providers/models tried on transient/capacity failures */
  fallbacks?: FallbackTarget[]
}

const FALLBACK_TRIGGER_RE =
  /\b(408|425|429|500|502|503|504|529)\b|stalled|timed out|exceeded \d+s ceiling|network\/CORS|fetch failed|ECONNRESET|ETIMEDOUT/i

const FALLBACK_SKIP_RE =
  /stopped by user|context_length_exceeded|maximum context length|prompt is too long|too many tokens|exceeds the context window|input is too long|token limit|request too large|\b413\b/i

export function isFallbackTriggerError(error: string): boolean {
  if (FALLBACK_SKIP_RE.test(error)) return false
  return FALLBACK_TRIGGER_RE.test(error)
}

const ANTHROPIC_THINKING_BUDGETS: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
}

const GEMINI_THINKING_BUDGETS: Record<string, number> = {
  minimal: 512,
  low: 1024,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
}

function mapOpenAIReasoningEffort(thinking?: string): 'low' | 'medium' | 'high' | undefined {
  if (!thinking || thinking === 'off') return undefined
  if (thinking === 'minimal' || thinking === 'low') return 'low'
  if (thinking === 'high' || thinking === 'xhigh') return 'high'
  return 'medium'
}

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

export interface ModelTurn {
  text: string
  calls: ToolCall[]
  truncated: boolean
  usage?: TokenUsage
}

export interface ProviderState {
  anthropicMessages: { role: 'user' | 'assistant'; content: unknown }[]
  openaiMessages: { role: string; content: unknown }[]
  geminiContents: { role: 'user' | 'model'; parts: Record<string, unknown>[] }[]
  metaResponseId: string | null
  metaFirstInput: { role: string; content: Record<string, unknown>[] } | null
  /** new user text awaiting send on the chained (previous_response_id) path */
  metaPendingUser: string | null
  /** function_call_output items awaiting send on the next chained request */
  metaPendingOutputs: { type: string; call_id: string; output: string }[] | null
}

export interface ImageAttachment {
  name: string
  mime: string
  /** raw bytes as base64 (never persisted to sessions — too big) */
  base64: string
}

/** Merge consecutive user-role messages (Anthropic rejects repeats with
 * 400). Delivery mirrors and resume appends stack them; the wire must not
 * depend on upstream turn hygiene. Exported for tests. */
export function coalesceAnthropicUsers(
  messages: Array<{ role: 'user' | 'assistant'; content: unknown }>,
): Array<{ role: 'user' | 'assistant'; content: unknown }> {
  const toBlocks = (content: unknown): Array<Record<string, unknown>> => {
    if (typeof content === 'string') return [{ type: 'text', text: content }]
    if (Array.isArray(content)) return content as Array<Record<string, unknown>>
    return [{ type: 'text', text: String(content ?? '') }]
  }
  const out: Array<{ role: 'user' | 'assistant'; content: unknown }> = []
  for (const message of messages) {
    const tail = out[out.length - 1]
    if (message.role === 'user' && tail !== undefined && tail.role === 'user') {
      const blocks = [...toBlocks(tail.content), ...toBlocks(message.content)]
      tail.content = blocks.length === 1 && blocks[0]['type'] === 'text' ? String(blocks[0]['text'] ?? '') : blocks
      continue
    }
    out.push({ role: message.role, content: message.content })
  }
  return out
}

export function newProviderState(prompt: string, images: ImageAttachment[] = []): ProviderState {
  const anthropicContent: unknown =
    images.length === 0
      ? prompt
      : [
          { type: 'text', text: prompt },
          ...images.map((img) => ({
            type: 'image',
            source: { type: 'base64', media_type: img.mime, data: img.base64 },
          })),
        ]
  const openaiContent: unknown =
    images.length === 0
      ? prompt
      : [
          { type: 'text', text: prompt },
          ...images.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mime};base64,${img.base64}` },
          })),
        ]
  const geminiParts: Record<string, unknown>[] = [
    { text: prompt },
    ...images.map((img) => ({ inlineData: { mimeType: img.mime, data: img.base64 } })),
  ]
  return {
    anthropicMessages: [{ role: 'user', content: anthropicContent }],
    openaiMessages: [{ role: 'user', content: openaiContent }],
    geminiContents: [{ role: 'user', parts: geminiParts }],
    metaResponseId: null,
    metaFirstInput: {
      role: 'user',
      content: [
        { type: 'input_text', text: prompt },
        ...images.map((img) => ({ type: 'input_image', image_url: `data:${img.mime};base64,${img.base64}` })),
      ],
    },
    metaPendingUser: prompt,
    metaPendingOutputs: null,
  }
}

/** Empty seed for --resume: rebuildState replays the persisted turns, so
 * seeding the prompt here would duplicate it (P0-5). */
export function emptyProviderState(): ProviderState {
  return {
    anthropicMessages: [],
    openaiMessages: [],
    geminiContents: [],
    metaResponseId: null,
    metaFirstInput: null,
    metaPendingUser: null,
    metaPendingOutputs: null,
  }
}

function toAnthropicTools(entries: ToolInfo[]) {
  return entries.map((entry, idx) => ({
    name: entry.name,
    description: entry.description,
    input_schema: entry.parameters,
    ...(idx === entries.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
  }))
}

function toGeminiTools(entries: ToolInfo[]) {
  if (entries.length === 0) return undefined
  return [
    {
      functionDeclarations: entries.map((entry) => ({
        name: entry.name,
        description: entry.description,
        parameters: entry.parameters,
      })),
    },
  ]
}

function toOpenAITools(entries: ToolInfo[]) {
  return entries.map((entry) => ({ type: 'function' as const, function: { name: entry.name, description: entry.description, parameters: entry.parameters } }))
}

function toMetaTools(entries: ToolInfo[]) {
  return entries.map((entry) => ({ type: 'function' as const, name: entry.name, description: entry.description, parameters: entry.parameters }))
}

/** Transient statuses worth a retry (429/529 rate limits, 5xx, 408/425). */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 529])

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('stopped by user'))
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('stopped by user'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** POST with jittered backoff on 429/529/5xx/timeout (P0-7). Model calls
 * happen before any tool runs, so a retried call cannot double-execute. */
async function fetchWithRetry(url: string, init: RequestInit, attempts = 4): Promise<Response> {
  const signal = init.signal ?? undefined
  let lastError: unknown = null
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new Error('stopped by user')
    try {
      const response = await fetch(url, init)
      if (response.ok || !RETRYABLE_STATUS.has(response.status) || attempt === attempts) return response
      response.body?.cancel().catch(() => {})
      const retryAfter = response.headers.get('retry-after')
      const headerMs = retryAfter && /^\d+$/.test(retryAfter.trim()) ? Math.min(10_000, Number(retryAfter.trim()) * 1000) : 0
      const backoffMs = Math.max(headerMs, Math.min(6000, 400 * 2 ** (attempt - 1)) + Math.random() * 250)
      await sleepAbortable(backoffMs, signal)
    } catch (err) {
      if (signal?.aborted) throw err
      lastError = err
      if (attempt === attempts) throw err
      await sleepAbortable(Math.min(5000, 300 * 2 ** (attempt - 1)) + Math.random() * 250, signal)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

const META_URL = 'https://api.meta.ai/v1/responses'

function metaEndpoint(config: AgentConfig): string {
  return config.baseURL ? `${config.baseURL.replace(/\/+$/, '')}/responses` : META_URL
}

/**
 * Activity-aware stream guard:
 * - Resets the idle timer on every chunk received (`touch()`), so an actively
 *   streaming model generating a large SVG, HTML visual, or long code file is
 *   never killed at 120s while tokens are still flowing.
 * - Still aborts if the stream goes completely silent for `idleMs`, exceeds
 *   the overall `maxTotalMs` ceiling, or the user clicks Stop (`userSignal`).
 */
interface StreamGuard {
  signal: AbortSignal
  touch(): void
  dispose(): void
}

export function createStreamGuard(idleMs = 120_000, maxTotalMs = 600_000, userSignal?: AbortSignal): StreamGuard {
  const controller = new AbortController()
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let totalTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const abortWith = (reason: string) => {
    if (!disposed && !controller.signal.aborted) {
      controller.abort(new Error(reason))
    }
  }
  const resetIdle = () => {
    if (disposed) return
    if (idleTimer !== null) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => abortWith(`stream stalled (no data for ${Math.round(idleMs / 1000)}s)`), idleMs)
  }
  const onUserAbort = () => {
    if (!disposed && !controller.signal.aborted) {
      controller.abort(userSignal?.reason ?? new Error('stopped by user'))
    }
  }

  if (userSignal?.aborted) {
    onUserAbort()
  } else {
    userSignal?.addEventListener('abort', onUserAbort, { once: true })
    resetIdle()
    totalTimer = setTimeout(() => abortWith(`request exceeded ${Math.round(maxTotalMs / 1000)}s ceiling`), maxTotalMs)
  }

  return {
    signal: controller.signal,
    touch: resetIdle,
    dispose() {
      disposed = true
      if (idleTimer !== null) clearTimeout(idleTimer)
      if (totalTimer !== null) clearTimeout(totalTimer)
      idleTimer = null
      totalTimer = null
      userSignal?.removeEventListener('abort', onUserAbort)
    },
  }
}

/** Combine the per-call timeout with the user's stop signal. */
function mergedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (signal === undefined) return timeout
  try {
    return AbortSignal.any([timeout, signal])
  } catch {
    return timeout
  }
}

function parseMetaResponse(data: {
  id?: string
  status?: string
  incomplete_details?: unknown
  output?: { type: string; content?: { type: string; text?: string }[]; call_id?: string; id?: string; name?: string; arguments?: string }[]
}): ModelTurn & { responseId?: string } {
  const outputs = data.output ?? []
  const text = outputs
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === 'output_text')
    .map((part) => part.text ?? '')
    .join('\n')
  const calls: ToolCall[] = []
  for (const item of outputs) {
    if (item.type !== 'function_call') continue
    let input: Record<string, unknown> = {}
    try {
      input = JSON.parse(item.arguments ?? '{}') as Record<string, unknown>
    } catch {
      input = {}
    }
    calls.push({ id: item.call_id ?? item.id ?? '', name: item.name ?? '', input })
  }
  const truncated = data.status === 'incomplete'
  return { text, calls, truncated, responseId: data.id }
}

/** Minimal SSE parser for the Meta streaming channel (event: + data: lines).
 * Tolerates CRLF, accumulates multiple data: lines per block (spec), and
 * skips the [DONE] terminator. Used by the non-streaming fallback path;
 * the live path reads incrementally via readMetaStream. */
export function parseMetaSseEvents(raw: string): { deltas: string[]; final: unknown | null } {
  const deltas: string[] = []
  let final: unknown | null = null
  const blocks = raw.split(/\r?\n\r?\n/)
  for (const block of blocks) {
    const lines = block.split(/\r?\n/)
    let event = ''
    const dataLines: string[] = []
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length === 0) continue
    const dataText = dataLines.filter((line) => line !== '[DONE]').join('\n').trim()
    if (dataText === '' || dataText === '[DONE]') continue
    if (event === 'response.output_text.delta') {
      try {
        const parsed = JSON.parse(dataText) as { delta?: string }
        if (typeof parsed.delta === 'string') deltas.push(parsed.delta)
      } catch {
        // partial chunk — ignore
      }
    } else if (event === 'response.completed') {
      try {
        final = (JSON.parse(dataText) as { response?: unknown }).response ?? JSON.parse(dataText)
      } catch {
        // ignore
      }
    }
  }
  return { deltas, final }
}

/** Cap for live-streamed text before a truncation mark (P1-2). */
const META_STREAM_MAX = 20_000

/** Incremental SSE reader: parses chunks as they arrive, forwards each
 * redacted delta to onProgress live, and marks truncation instead of
 * silently slicing (P1-2). Falls back to buffered parsing when the
 * body stream is unavailable (tests, non-browser transports). */
async function readMetaStream(
  response: Response,
  onProgress: (line: string) => void,
  maxChars = META_STREAM_MAX,
  onActivity?: () => void,
): Promise<{ deltas: string[]; final: unknown | null; truncated: boolean }> {
  if (response.body === null || typeof (response.body as ReadableStream).getReader !== 'function') {
    const raw = await response.text()
    const { deltas, final } = parseMetaSseEvents(raw)
    let total = 0
    let truncated = false
    for (const delta of deltas) {
      if (delta === '') continue
      total += delta.length
      if (total > maxChars && !truncated) {
        truncated = true
        onProgress(`… [truncated ${total - maxChars} chars of streamed output]`)
        continue
      }
      if (!truncated) onProgress(redactSecrets(delta).slice(0, 500))
    }
    return { deltas, final, truncated }
  }
  const reader = (response.body as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let done = false
  const deltas: string[] = []
  let final: unknown | null = null
  let total = 0
  let truncated = false
  const handleBlock = (block: string) => {
    const lines = block.split(/\r?\n/)
    let event = ''
    const dataLines: string[] = []
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length === 0) return
    const dataText = dataLines.filter((line) => line !== '[DONE]').join('\n').trim()
    if (dataText === '' || dataText === '[DONE]') return
    if (event === 'response.output_text.delta') {
      try {
        const parsed = JSON.parse(dataText) as { delta?: string }
        if (typeof parsed.delta === 'string' && parsed.delta !== '') {
          deltas.push(parsed.delta)
          total += parsed.delta.length
          if (total > maxChars) {
            if (!truncated) {
              truncated = true
              onProgress(`… [truncated ${total - maxChars} chars of streamed output]`)
            }
          } else {
            onProgress(redactSecrets(parsed.delta).slice(0, 500))
          }
        }
      } catch {
        // partial chunk — ignore
      }
    } else if (event === 'response.completed') {
      try {
        final = (JSON.parse(dataText) as { response?: unknown }).response ?? JSON.parse(dataText)
      } catch {
        // ignore
      }
    }
  }
  while (!done) {
    const chunk = await reader.read()
    onActivity?.()
    done = chunk.done
    buffer += decoder.decode(chunk.value, { stream: !done })
    let sep = /\r?\n\r?\n/.exec(buffer)
    while (sep !== null) {
      handleBlock(buffer.slice(0, sep.index))
      buffer = buffer.slice(sep.index + sep[0].length)
      sep = /\r?\n\r?\n/.exec(buffer)
    }
  }
  if (buffer.trim() !== '') handleBlock(buffer)
  return { deltas, final, truncated }
}

export interface MetaHistoryTurn {
  role: 'user' | 'assistant' | 'tool'
  text: string
  toolCalls?: { id: string; name: string; input: Record<string, unknown> }[]
  toolResults?: { id: string; content: string; isError?: boolean }[]
}

export async function callModel(
  config: AgentConfig,
  state: ProviderState,
  entries: ToolInfo[],
  systemPrompt: string,
  onProgress?: (line: string) => void,
  /** full turns for the Meta re-anchor fallback (chained id expiry) */
  history?: MetaHistoryTurn[],
  /** user stop signal: aborts the in-flight fetch/stream immediately */
  signal?: AbortSignal,
): Promise<ModelTurn | { error: string }> {
  try {
    if (signal?.aborted) return { error: 'stopped by user' }
    if (config.provider === 'meta') return await callMeta(config, state, entries, systemPrompt, onProgress, history, signal)
    if (config.provider === 'anthropic') return await callAnthropic(config, state, entries, systemPrompt, onProgress, signal)
    if (config.provider === 'gemini') return await callGemini(config, state, entries, systemPrompt, onProgress, signal)
    const url = config.provider === 'compat'
      ? `${(config.baseURL ?? '').replace(/\/+$/, '')}/chat/completions`
      : 'https://api.openai.com/v1/chat/completions'
    return await callOpenAI(config, state, entries, systemPrompt, url, onProgress, signal)
  } catch (err) {
    const hint = err instanceof TypeError ? ' (network/CORS — the browser could not reach the API)' : ''
    return { error: redactSecrets(`${err instanceof Error ? err.message : String(err)}${hint}`) }
  }
}

async function readAnthropicStream(
  response: Response,
  onProgress: (line: string) => void,
  onActivity?: () => void,
): Promise<ModelTurn> {
  const textParts: string[] = []
  const toolBlocks = new Map<number, { id: string; name: string; json: string }>()
  let stopReason = ''
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let streamed = 0
  let capped = false

  const consumeEvent = (rawEvent: string) => {
    for (const line of rawEvent.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(payload) as Record<string, unknown>
      } catch {
        continue
      }
      const type = String(ev.type ?? '')
      if (type === 'message_start') {
        const msg = ev.message as { usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } } | undefined
        if (msg?.usage) {
          inputTokens += msg.usage.input_tokens ?? 0
          cacheReadTokens += msg.usage.cache_read_input_tokens ?? 0
          cacheWriteTokens += msg.usage.cache_creation_input_tokens ?? 0
        }
      } else if (type === 'content_block_start') {
        const idx = Number(ev.index ?? 0)
        const block = ev.content_block as { type?: string; id?: string; name?: string } | undefined
        if (block?.type === 'tool_use') {
          toolBlocks.set(idx, { id: block.id ?? '', name: block.name ?? '', json: '' })
        }
      } else if (type === 'content_block_delta') {
        const idx = Number(ev.index ?? 0)
        const delta = ev.delta as { type?: string; text?: string; partial_json?: string } | undefined
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          textParts.push(delta.text)
          if (!capped) {
            streamed += delta.text.length
            if (streamed <= 200_000) onProgress(delta.text)
            else {
              capped = true
              onProgress(`… [truncated streamed output]`)
            }
          }
        } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const tb = toolBlocks.get(idx)
          if (tb) tb.json += delta.partial_json
        }
      } else if (type === 'message_delta') {
        const delta = ev.delta as { stop_reason?: string } | undefined
        if (delta?.stop_reason) stopReason = delta.stop_reason
        const usage = ev.usage as { output_tokens?: number } | undefined
        if (usage?.output_tokens) outputTokens += usage.output_tokens
      }
    }
  }

  const reader = response.body?.getReader()
  if (!reader) {
    for (const chunk of (await response.text()).split(/\r?\n\r?\n/)) consumeEvent(chunk)
  } else {
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      onActivity?.()
      if (value) buf += dec.decode(value, { stream: !done })
      let sep = /\r?\n\r?\n/.exec(buf)
      while (sep !== null) {
        consumeEvent(buf.slice(0, sep.index))
        buf = buf.slice(sep.index + sep[0].length)
        sep = /\r?\n\r?\n/.exec(buf)
      }
      if (done) {
        if (buf.trim()) consumeEvent(buf)
        break
      }
    }
  }

  const calls: ToolCall[] = [...toolBlocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tb]) => {
      let input: Record<string, unknown> = {}
      try {
        input = tb.json ? (JSON.parse(tb.json) as Record<string, unknown>) : {}
      } catch {
        input = {}
      }
      return { id: tb.id, name: tb.name, input }
    })

  return {
    text: textParts.join(''),
    calls,
    truncated: stopReason === 'max_tokens',
    usage: inputTokens || outputTokens ? { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } : undefined,
  }
}

/** Attach an ephemeral prompt-cache breakpoint to the latest user turn (when
 * there are >= 2 messages) so multi-step tool loops hit Anthropic's prefix
 * cache across the entire conversation history without mutating live state. */
function withConversationCacheBreakpoint(
  messages: Array<{ role: 'user' | 'assistant'; content: unknown }>,
): Array<{ role: 'user' | 'assistant'; content: unknown }> {
  if (messages.length < 2) return messages
  let targetIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      targetIdx = i
      break
    }
  }
  if (targetIdx === -1) return messages
  return messages.map((msg, idx) => {
    if (idx !== targetIdx) return msg
    if (typeof msg.content === 'string') {
      return { role: msg.role, content: [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }] }
    }
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      const blocks = msg.content.map((b, bi) =>
        bi === (msg.content as unknown[]).length - 1 && typeof b === 'object' && b !== null
          ? { ...(b as Record<string, unknown>), cache_control: { type: 'ephemeral' } }
          : b,
      )
      return { role: msg.role, content: blocks }
    }
    return msg
  })
}

async function callAnthropic(
  config: AgentConfig,
  state: ProviderState,
  entries: ToolInfo[],
  systemPrompt: string,
  onProgress?: (line: string) => void,
  signal?: AbortSignal,
): Promise<ModelTurn | { error: string }> {
  const wantStream = onProgress !== undefined
  const messages = withConversationCacheBreakpoint(coalesceAnthropicUsers(state.anthropicMessages))
  const guard = createStreamGuard(120_000, 600_000, signal)
  const endpoint = `${(config.baseURL || 'https://api.anthropic.com/v1').replace(/\/+$/, '')}/messages`
  const wantThinking =
    config.thinking !== undefined &&
    config.thinking !== 'off' &&
    /claude-(?:3-7|3\.7|sonnet-4|opus-4|haiku-4|4)/i.test(config.model)
  const thinkingBudget = wantThinking ? (ANTHROPIC_THINKING_BUDGETS[config.thinking!] ?? 4096) : undefined
  const baseMaxTokens = config.maxOutputTokens ?? 8192
  const maxTokens = thinkingBudget !== undefined ? Math.max(baseMaxTokens, thinkingBudget + 4096) : baseMaxTokens
  try {
    const response = await fetchWithRetry(endpoint, {
      method: 'POST',
      signal: guard.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'prompt-caching-2024-07-31',
        'anthropic-dangerous-direct-browser-access': 'true',
        ...(wantStream ? { accept: 'text/event-stream' } : {}),
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: maxTokens,
        ...(thinkingBudget !== undefined ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : {}),
        system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }],
        messages,
        ...(entries.length > 0 ? { tools: toAnthropicTools(entries) } : {}),
        ...(wantStream ? { stream: true } : {}),
      }),
    })
    guard.touch()
    if (!response.ok) {
      return { error: `anthropic ${response.status}: ${redactSecrets((await response.text()).slice(0, 300))}` }
    }
    const ct = (response.headers.get('content-type') ?? '').toLowerCase()
    if (wantStream && ct.includes('text/event-stream')) {
      return await readAnthropicStream(response, onProgress, guard.touch)
    }
    const data = (await response.json()) as {
      stop_reason?: string
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
      content: { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }[]
    }
    const text = (data.content ?? []).filter((block) => block.type === 'text').map((block) => block.text ?? '').join('\n')
    const calls = (data.content ?? [])
      .filter((block) => block.type === 'tool_use')
      .map((block) => ({ id: block.id ?? '', name: block.name ?? '', input: block.input ?? {} }))
    const usage: TokenUsage | undefined = data.usage
      ? {
          inputTokens: data.usage.input_tokens ?? 0,
          outputTokens: data.usage.output_tokens ?? 0,
          cacheReadTokens: data.usage.cache_read_input_tokens,
          cacheWriteTokens: data.usage.cache_creation_input_tokens,
        }
      : undefined
    return { text, calls, truncated: data.stop_reason === 'max_tokens', usage }
  } finally {
    guard.dispose()
  }
}

async function readOpenAIStream(
  response: Response,
  onProgress: (line: string) => void,
  onActivity?: () => void,
): Promise<ModelTurn | { error: string }> {
  const textParts: string[] = []
  const toolAcc = new Map<number, { id: string; name: string; args: string }>()
  let finishReason = ''
  let sawDone = false
  let sawReasoning = false
  let sawAnyChunk = false
  let usage: TokenUsage | undefined
  let streamed = 0
  let capped = false

  const consumeLine = (line: string) => {
    if (!line.startsWith('data:')) return
    const payload = line.slice(5).trim()
    if (!payload) return
    if (payload === '[DONE]') {
      sawDone = true
      return
    }
    let ev: {
      choices?: Array<{
        finish_reason?: string | null
        delta?: {
          content?: string | null
          reasoning?: string | null
          reasoning_content?: string | null
          tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string | Record<string, unknown> } }>
        }
      }>
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
    }
    try {
      ev = JSON.parse(payload)
    } catch {
      return
    }
    sawAnyChunk = true
    if (ev.usage) {
      usage = {
        inputTokens: ev.usage.prompt_tokens ?? 0,
        outputTokens: ev.usage.completion_tokens ?? 0,
        cacheReadTokens: ev.usage.prompt_tokens_details?.cached_tokens,
      }
    }
    const ch = ev.choices?.[0]
    if (!ch) return
    if (ch.finish_reason) finishReason = ch.finish_reason
    const delta = ch.delta
    if (!delta) return
    if (
      (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) ||
      (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0)
    ) {
      sawReasoning = true
    }
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      textParts.push(delta.content)
      if (!capped) {
        streamed += delta.content.length
        if (streamed <= 200_000) onProgress(delta.content)
        else {
          capped = true
          onProgress('… [truncated streamed output]')
        }
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0
        let acc = toolAcc.get(idx)
        if (!acc) {
          acc = { id: '', name: '', args: '' }
          toolAcc.set(idx, acc)
        }
        if (tc.id) acc.id = tc.id
        if (tc.function?.name) acc.name += tc.function.name
        if (typeof tc.function?.arguments === 'string') acc.args += tc.function.arguments
        else if (tc.function?.arguments && typeof tc.function.arguments === 'object') {
          acc.args += JSON.stringify(tc.function.arguments)
        }
      }
    }
  }

  const reader = response.body?.getReader()
  if (!reader) {
    for (const line of (await response.text()).split(/\r?\n/)) consumeLine(line)
  } else {
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      onActivity?.()
      if (value) buf += dec.decode(value, { stream: !done })
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        consumeLine(buf.slice(0, nl))
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
      }
      if (done) {
        if (buf.trim()) consumeLine(buf)
        break
      }
    }
  }

  const calls: ToolCall[] = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([idx, tc]) => {
      let input: Record<string, unknown> = {}
      try {
        input = tc.args ? (JSON.parse(tc.args) as Record<string, unknown>) : {}
      } catch {
        input = {}
      }
      return { id: tc.id || `call_${idx}`, name: tc.name, input }
    })

  const text = textParts.join('')
  if (!sawDone && !finishReason && text.trim() === '' && calls.length === 0) {
    if (sawReasoning) {
      return { text: '', calls: [], truncated: true, usage }
    }
    if (sawAnyChunk) {
      return { error: 'stream ended prematurely without finish_reason or output' }
    }
  }

  return { text, calls, truncated: finishReason === 'length', usage }
}

async function callOpenAI(
  config: AgentConfig,
  state: ProviderState,
  entries: ToolInfo[],
  systemPrompt: string,
  url = 'https://api.openai.com/v1/chat/completions',
  onProgress?: (line: string) => void,
  signal?: AbortSignal,
): Promise<ModelTurn | { error: string }> {
  if (url.startsWith('/chat/completions') || url === 'chat/completions') {
    return { error: 'compat provider needs "baseURL" in ~/.cell/agent.json (e.g. https://api.x.ai/v1)' }
  }
  const wantStream = onProgress !== undefined
  const guard = createStreamGuard(120_000, 600_000, signal)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(wantStream ? { accept: 'text/event-stream' } : {}),
  }
  if (config.apiKey.trim() !== '') {
    headers.authorization = `Bearer ${config.apiKey}`
  }
  const isOpenAIReasoning = config.provider === 'openai' && /^(?:o1|o3|o4|gpt-5)/i.test(config.model)
  const reasoningEffort = isOpenAIReasoning ? mapOpenAIReasoningEffort(config.thinking) : undefined
  const tokenLimitField =
    config.maxOutputTokens !== undefined
      ? isOpenAIReasoning
        ? { max_completion_tokens: config.maxOutputTokens }
        : { max_tokens: config.maxOutputTokens }
      : {}
  try {
    const buildBody = (includeStreamOptions: boolean) =>
      JSON.stringify({
        model: config.model,
        messages: [{ role: 'system', content: systemPrompt }, ...state.openaiMessages],
        ...(entries.length > 0 ? { tools: toOpenAITools(entries) } : {}),
        ...tokenLimitField,
        ...(reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
        ...(wantStream
          ? { stream: true, ...(includeStreamOptions ? { stream_options: { include_usage: true } } : {}) }
          : {}),
      })
    let response = await fetchWithRetry(url, {
      method: 'POST',
      signal: guard.signal,
      headers,
      body: buildBody(wantStream),
    })
    guard.touch()
    if (!response.ok && wantStream && response.status === 400 && config.provider === 'compat') {
      const errText = await response.text()
      if (/stream_options/i.test(errText)) {
        response = await fetchWithRetry(url, {
          method: 'POST',
          signal: guard.signal,
          headers,
          body: buildBody(false),
        })
        guard.touch()
      } else {
        return { error: `${config.provider} ${response.status}: ${redactSecrets(errText.slice(0, 300))}` }
      }
    }
    if (!response.ok) {
      return { error: `${config.provider} ${response.status}: ${redactSecrets((await response.text()).slice(0, 300))}` }
    }
    const ct = (response.headers.get('content-type') ?? '').toLowerCase()
    if (wantStream && ct.includes('text/event-stream')) {
      return await readOpenAIStream(response, onProgress, guard.touch)
    }
    const data = (await response.json()) as {
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
      choices: { finish_reason?: string; message: { content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string | Record<string, unknown> } }[] } }[]
    }
    const message = data.choices[0]?.message
    const calls = (message?.tool_calls ?? []).map((call) => {
      let input: Record<string, unknown> = {}
      try {
        input =
          typeof call.function.arguments === 'string'
            ? (JSON.parse(call.function.arguments) as Record<string, unknown>)
            : call.function.arguments && typeof call.function.arguments === 'object'
              ? call.function.arguments
              : {}
      } catch {
        input = {}
      }
      return { id: call.id, name: call.function.name, input }
    })
    const usage: TokenUsage | undefined = data.usage
      ? {
          inputTokens: data.usage.prompt_tokens ?? 0,
          outputTokens: data.usage.completion_tokens ?? 0,
          cacheReadTokens: data.usage.prompt_tokens_details?.cached_tokens,
        }
      : undefined
    return { text: message?.content ?? '', calls, truncated: data.choices[0]?.finish_reason === 'length', usage }
  } finally {
    guard.dispose()
  }
}

function coalesceGeminiContents(
  contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }>,
): Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> {
  const out: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = []
  for (const item of contents) {
    const prev = out[out.length - 1]
    if (prev && prev.role === item.role) {
      out[out.length - 1] = { role: prev.role, parts: [...prev.parts, ...item.parts] }
    } else {
      out.push(item)
    }
  }
  return out
}

/** Native Google Gemini v1beta transport (supports streaming SSE + tool calling + vision). */
async function callGemini(
  config: AgentConfig,
  state: ProviderState,
  entries: ToolInfo[],
  systemPrompt: string,
  onProgress?: (line: string) => void,
  signal?: AbortSignal,
): Promise<ModelTurn | { error: string }> {
  const wantStream = onProgress !== undefined
  const base = (config.baseURL ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '')
  const endpoint = wantStream
    ? `${base}/models/${encodeURIComponent(config.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(config.apiKey)}`
    : `${base}/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`
  const tools = toGeminiTools(entries)
  const wantGeminiThinking =
    config.thinking !== undefined &&
    config.thinking !== 'off' &&
    /gemini-(?:2\.5|3)/i.test(config.model)
  const geminiThinkingBudget = wantGeminiThinking ? (GEMINI_THINKING_BUDGETS[config.thinking!] ?? 4096) : undefined
  const guard = createStreamGuard(120_000, 600_000, signal)
  try {
    const response = await fetchWithRetry(endpoint, {
      method: 'POST',
      signal: guard.signal,
      headers: {
        'content-type': 'application/json',
        ...(wantStream ? { accept: 'text/event-stream' } : {}),
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: coalesceGeminiContents(state.geminiContents),
        ...(tools ? { tools } : {}),
        generationConfig: {
          maxOutputTokens: config.maxOutputTokens ?? 8192,
          ...(geminiThinkingBudget !== undefined ? { thinkingConfig: { thinkingBudget: geminiThinkingBudget } } : {}),
        },
      }),
    })
    guard.touch()
    if (!response.ok) {
      return { error: `gemini ${response.status}: ${redactSecrets((await response.text()).slice(0, 300))}` }
    }

    type GeminiChunk = {
      candidates?: Array<{
        finishReason?: string
        content?: { parts?: Array<{ text?: string; thought?: boolean; functionCall?: { name?: string; args?: Record<string, unknown> } }> }
      }>
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number }
    }

    const textParts: string[] = []
    const calls: ToolCall[] = []
    let truncated = false
    let usage: TokenUsage | undefined
    let callSeq = 0

    const consumeChunk = (data: GeminiChunk, emitDelta: boolean) => {
      if (data.usageMetadata) {
        usage = {
          inputTokens: data.usageMetadata.promptTokenCount ?? 0,
          outputTokens: data.usageMetadata.candidatesTokenCount ?? 0,
          cacheReadTokens: data.usageMetadata.cachedContentTokenCount,
        }
      }
      const cand = data.candidates?.[0]
      if (!cand) return
      if (cand.finishReason === 'MAX_TOKENS') truncated = true
      for (const part of cand.content?.parts ?? []) {
        if (part.thought === true) continue
        if (typeof part.text === 'string' && part.text.length > 0) {
          textParts.push(part.text)
          if (emitDelta && onProgress) onProgress(part.text)
        }
        if (part.functionCall && part.functionCall.name) {
          calls.push({
            id: `gemini_call_${++callSeq}`,
            name: part.functionCall.name,
            input: (part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {}) as Record<string, unknown>,
          })
        }
      }
    }

    const ct = (response.headers.get('content-type') ?? '').toLowerCase()
    if (wantStream && ct.includes('text/event-stream')) {
      const reader = response.body?.getReader()
      const parseLine = (line: string) => {
        if (!line.startsWith('data:')) return
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') return
        try {
          consumeChunk(JSON.parse(payload) as GeminiChunk, true)
        } catch {
          // ignore malformed chunk
        }
      }
      if (!reader) {
        for (const line of (await response.text()).split(/\r?\n/)) parseLine(line)
      } else {
        const dec = new TextDecoder()
        let buf = ''
        for (;;) {
          const { value, done } = await reader.read()
          guard.touch()
          if (value) buf += dec.decode(value, { stream: !done })
          let nl = buf.indexOf('\n')
          while (nl !== -1) {
            parseLine(buf.slice(0, nl))
            buf = buf.slice(nl + 1)
            nl = buf.indexOf('\n')
          }
          if (done) {
            if (buf.trim()) parseLine(buf)
            break
          }
        }
      }
    } else {
      consumeChunk((await response.json()) as GeminiChunk, false)
    }

    return { text: textParts.join(''), calls, truncated, usage }
  } finally {
    guard.dispose()
  }
}

async function callMeta(
  config: AgentConfig,
  state: ProviderState,
  entries: ToolInfo[],
  systemPrompt: string,
  onProgress?: (line: string) => void,
  history?: MetaHistoryTurn[],
  signal?: AbortSignal,
): Promise<ModelTurn | { error: string }> {
  const maxOutput = config.maxOutputTokens ?? 4096
  const tools = toMetaTools(entries)
  // Streaming when the shell offers a progress line: text deltas stream
  // live through onProgress; the final response still comes from the
  // response.completed event. Non-streaming otherwise (simpler for tests).
  if (onProgress !== undefined) {
    return callMetaStream(config, state, tools, systemPrompt, maxOutput, onProgress, history, signal)
  }
  const reasoning = config.thinking !== undefined && config.thinking !== 'off' ? { reasoning: { effort: config.thinking } } : {}
  const requestBody = state.metaResponseId === null
    ? {
        model: config.model,
        input: metaInput(state, systemPrompt),
        tools,
        tool_choice: 'auto',
        max_output_tokens: maxOutput,
        ...reasoning,
      }
    : {
        model: config.model,
        previous_response_id: state.metaResponseId,
        input: metaInput(state, systemPrompt),
        tools,
        tool_choice: 'auto',
        max_output_tokens: maxOutput,
        ...reasoning,
      }
  const response = await fetchWithRetry(metaEndpoint(config), {
    method: 'POST',
    signal: mergedSignal(180_000, signal),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify(requestBody),
  })
  if (!response.ok) {
    const reanchored = await tryMetaReanchor(response, config, state, tools, systemPrompt, maxOutput, history, reasoning, signal)
    if (reanchored !== null) return reanchored
    return { error: `meta ${response.status}: ${redactSecrets((await response.text()).slice(0, 300))}` }
  }
  const data = (await response.json()) as Parameters<typeof parseMetaResponse>[0]
  const parsed = parseMetaResponse(data)
  if (parsed.responseId) state.metaResponseId = parsed.responseId
  return parsed
}

async function callMetaStream(
  config: AgentConfig,
  state: ProviderState,
  tools: ReturnType<typeof toMetaTools>,
  systemPrompt: string,
  maxOutput: number,
  onProgress: (line: string) => void,
  history?: MetaHistoryTurn[],
  signal?: AbortSignal,
): Promise<ModelTurn | { error: string }> {
  const reasoning = config.thinking !== undefined && config.thinking !== 'off' ? { reasoning: { effort: config.thinking } } : {}
  const requestBody =
    state.metaResponseId === null
      ? {
          model: config.model,
          stream: true,
          input: metaInput(state, systemPrompt),
          tools,
          tool_choice: 'auto',
          max_output_tokens: maxOutput,
          ...reasoning,
        }
      : {
          model: config.model,
          stream: true,
          previous_response_id: state.metaResponseId,
          input: metaInput(state, systemPrompt),
          tools,
          tool_choice: 'auto',
          max_output_tokens: maxOutput,
          ...reasoning,
        }
  const guard = createStreamGuard(120_000, 600_000, signal)
  try {
    const response = await fetchWithRetry(metaEndpoint(config), {
      method: 'POST',
      signal: guard.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}`, accept: 'text/event-stream' },
      body: JSON.stringify(requestBody),
    })
    guard.touch()
    if (!response.ok) {
      const reanchored = await tryMetaReanchorStream(response, config, state, tools, systemPrompt, maxOutput, history, onProgress, reasoning, signal)
      if (reanchored !== null) return reanchored
      return { error: `meta ${response.status}: ${redactSecrets((await response.text()).slice(0, 300))}` }
    }
    const { final } = await readMetaStream(response, onProgress, META_STREAM_MAX, guard.touch)
    if (final === null) return { error: 'meta: stream ended without response.completed' }
    const parsed = parseMetaResponse(final as Parameters<typeof parseMetaResponse>[0])
    if (parsed.responseId) state.metaResponseId = parsed.responseId
    return parsed
  } finally {
    guard.dispose()
  }
}

/**
 * Long runs can fail a chained follow-up with 400 "referenced response
 * not found or expired". Re-anchor once: drop the dead chain id and
 * replay the flattened conversation as a fresh first turn, so the run
 * continues instead of dying honestly with its work kept but summary lost.
 */
function isMetaChainExpiry(status: number, bodyText: string): boolean {
  return status === 400 && /referenced response|response not found|expired/i.test(bodyText)
}

function metaReanchorText(history: MetaHistoryTurn[] | undefined, pendingUser: string | null): string {
  const lines: string[] = [
    '[re-anchored: the previous chained response expired, replaying the conversation as a fresh turn \u2014 continue the task]',
  ]
  for (const turn of (history ?? []).slice(-40)) {
    if (turn.role === 'user') {
      lines.push(`user: ${turn.text.slice(0, 8000)}`)
    } else if (turn.role === 'assistant') {
      const calls = (turn.toolCalls ?? []).map((c) => `${c.name} ${JSON.stringify(c.input).slice(0, 500)}`).join('; ')
      lines.push(`assistant: ${turn.text.slice(0, 4000)}${calls ? ` [tool calls: ${calls}]` : ''}`)
    } else {
      const results = (turn.toolResults ?? []).map((r) => r.content.slice(0, 4000)).join('\n')
      lines.push(`tool: ${(results || turn.text).slice(0, 8000)}`)
    }
  }
  if (pendingUser !== null && pendingUser !== '') lines.push(`user: ${pendingUser.slice(0, 8000)}`)
  return lines.join('\n').slice(0, 60_000)
}

async function tryMetaReanchor(
  response: Response,
  config: AgentConfig,
  state: ProviderState,
  tools: ReturnType<typeof toMetaTools>,
  systemPrompt: string,
  maxOutput: number,
  history: MetaHistoryTurn[] | undefined,
  reasoning: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ModelTurn | null> {
  const bodyText = await response.clone().text().catch(() => '')
  if (!isMetaChainExpiry(response.status, bodyText) || state.metaResponseId === null) return null
  state.metaResponseId = null
  state.metaFirstInput = {
    role: 'user',
    content: [{ type: 'input_text', text: metaReanchorText(history, state.metaPendingUser) }],
  }
  state.metaPendingUser = null
  state.metaPendingOutputs = null
  const retry = await fetchWithRetry(metaEndpoint(config), {
    method: 'POST',
    signal: mergedSignal(180_000, signal),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify({
      model: config.model,
      input: metaInput(state, systemPrompt),
      tools,
      tool_choice: 'auto',
      max_output_tokens: maxOutput,
      ...reasoning,
    }),
  })
  if (!retry.ok) return null
  const data = (await retry.json()) as Parameters<typeof parseMetaResponse>[0]
  const parsed = parseMetaResponse(data)
  if (parsed.responseId) state.metaResponseId = parsed.responseId
  return parsed
}

async function tryMetaReanchorStream(
  response: Response,
  config: AgentConfig,
  state: ProviderState,
  tools: ReturnType<typeof toMetaTools>,
  systemPrompt: string,
  maxOutput: number,
  history: MetaHistoryTurn[] | undefined,
  onProgress: (line: string) => void,
  reasoning: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ModelTurn | { error: string } | null> {
  const bodyText = await response.clone().text().catch(() => '')
  if (!isMetaChainExpiry(response.status, bodyText) || state.metaResponseId === null) return null
  state.metaResponseId = null
  state.metaFirstInput = {
    role: 'user',
    content: [{ type: 'input_text', text: metaReanchorText(history, state.metaPendingUser) }],
  }
  state.metaPendingUser = null
  state.metaPendingOutputs = null
  const guard = createStreamGuard(120_000, 600_000, signal)
  try {
    const retry = await fetchWithRetry(metaEndpoint(config), {
      method: 'POST',
      signal: guard.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}`, accept: 'text/event-stream' },
      body: JSON.stringify({
        model: config.model,
        stream: true,
        input: metaInput(state, systemPrompt),
        tools,
        tool_choice: 'auto',
        max_output_tokens: maxOutput,
        ...reasoning,
      }),
    })
    guard.touch()
    if (!retry.ok) return null
    const { final } = await readMetaStream(retry, onProgress, META_STREAM_MAX, guard.touch)
    if (final === null) return { error: 'meta: stream ended without response.completed' }
    const parsed = parseMetaResponse(final as Parameters<typeof parseMetaResponse>[0])
    if (parsed.responseId) state.metaResponseId = parsed.responseId
    return parsed
  } finally {
    guard.dispose()
  }
}

/** Stash function_call_output items for the next Meta request (chained via previous_response_id). */
export function setMetaOutputs(state: ProviderState, outputs: { type: string; call_id: string; output: string }[]): void {
  state.metaPendingOutputs = outputs
  state.metaPendingUser = null
}

/** Stash new user text for the next chained Meta request (e.g. after --resume). */
export function setMetaPendingUser(state: ProviderState, text: string): void {
  state.metaPendingUser = text
  state.metaPendingOutputs = null
}

/** Resume flush (P0-6): tool outputs recorded in the saved session but
 * never sent on the chain go out together with the new user message —
 * outputs first, then the user turn, in one chained request. */
export function setMetaResumeFlush(
  state: ProviderState,
  outputs: { type: string; call_id: string; output: string }[],
  text: string,
): void {
  state.metaPendingOutputs = outputs
  state.metaPendingUser = text
}

/**
 * Input for the next Meta request. First turn: system + user prompt.
 * Later turns chain through previous_response_id: queued tool results go
 * first as function_call_output items, then a fresh user message — so a
 * resumed run flushes unsent outputs before the new prompt (P0-6).
 */
function metaInput(state: ProviderState, systemPrompt: string): Record<string, unknown>[] {
  if (state.metaResponseId === null) {
    return [
      { role: 'system', content: [{ type: 'input_text', text: systemPrompt }] },
      state.metaFirstInput ?? { role: 'user', content: [{ type: 'input_text', text: state.metaPendingUser ?? '' }] },
    ]
  }
  const items: Record<string, unknown>[] = [...(state.metaPendingOutputs ?? [])]
  state.metaPendingOutputs = null
  if (state.metaPendingUser !== null) {
    const text = state.metaPendingUser
    state.metaPendingUser = null
    items.push({ role: 'user', content: [{ type: 'input_text', text }] })
  }
  return items
}

/** Cap for live provider message logs (P1-4). Meta needs none — it chains
 * through previous_response_id instead of a local log. */
const MAX_LIVE_MESSAGES = 100

/** Drop a prefix of the log, then repair the new head: the tail must not
 * start with a continuation (tool_result/tool message) whose opener was
 * dropped, and must not break user/assistant alternation. The prompt
 * (index 0) is always kept. */
function capLog<T>(messages: T[], roleOf: (message: T) => string, isContinuation: (message: T) => boolean): boolean {
  let dropped = false
  while (messages.length > MAX_LIVE_MESSAGES) {
    let cut = 1 + (messages.length - MAX_LIVE_MESSAGES)
    while (cut < messages.length && (isContinuation(messages[cut]) || roleOf(messages[cut]) === roleOf(messages[0]))) cut++
    if (cut >= messages.length) cut = messages.length - 1
    messages.splice(1, Math.max(1, cut - 1))
    dropped = true
  }
  return dropped
}

/** Drop oldest whole exchanges, newest kept, never orphaning a tool_use
 * from its tool_result (P1-4). Keeps the first message (the prompt). */
export function capLiveState(state: ProviderState): boolean {
  // anthropic: skip tool_result replies (their assistant was dropped) and any
  // user turn (parity with the kept prompt) — the tail starts at an
  // assistant whose pairs follow it intact. openai: skip orphan tool msgs.
  const a = capLog(state.anthropicMessages, (message) => message.role, (message) => message.role === 'user')
  const o = capLog(
    state.openaiMessages,
    (message) => message.role,
    (message) => message.role === 'tool',
  )
  const g = capLog(
    state.geminiContents,
    (message) => message.role,
    (message) => message.role === 'user' && message.parts.some((p) => 'functionResponse' in p),
  )
  return a || o || g
}

