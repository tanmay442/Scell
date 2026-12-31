/**
 * Secret redaction for agent transcripts and persisted sessions.
 *
 * Anything that looks like a credential is replaced before it reaches the
 * terminal transcript or ~/.cell/sessions/*.json: Meta LLM_ keys, Anthropic
 * sk-ant- keys, generic sk- keys, Bearer headers, and apiKey/key fields in
 * JSON blobs. Tool output can echo the environment (env dumps, curl -v),
 * so every tool result and every model message passes through here.
 */

const PATTERNS: { re: RegExp; replace: string }[] = [
  // Meta provisioning keys: LLM_<alphanumerics>
  { re: /LLM_[A-Za-z0-9_-]{8,}/g, replace: 'LLM_…[redacted]' },
  // Anthropic + OpenAI secret keys
  { re: /sk-ant-[A-Za-z0-9_-]{8,}/g, replace: 'sk-ant-…[redacted]' },
  { re: /sk-[A-Za-z0-9_-]{8,}/g, replace: 'sk-…[redacted]' },
  // GitHub tokens: ghp_/gho_/ghu_/ghs_/ghr_ + fine-grained github_pat_
  { re: /gh[opusr]_[A-Za-z0-9_]{8,}/g, replace: 'gh…[redacted]' },
  { re: /github_pat_[A-Za-z0-9_]{8,}/g, replace: 'github_pat_…[redacted]' },
  // Slack tokens, AWS access keys, Google API keys, xAI keys
  { re: /xox[baprs]-[A-Za-z0-9-]{8,}/g, replace: 'xox…[redacted]' },
  { re: /AKIA[0-9A-Z]{16}/g, replace: 'AKIA…[redacted]' },
  { re: /AIza[0-9A-Za-z_-]{8,}/g, replace: 'AIza…[redacted]' },
  { re: /xai-[A-Za-z0-9_-]{8,}/g, replace: 'xai-…[redacted]' },
  // Google OAuth client secrets + tokens (client secret, access, refresh)
  { re: /GOCSPX-[A-Za-z0-9_-]{8,}/g, replace: 'GOCSPX-…[redacted]' },
  { re: /ya29\.[A-Za-z0-9._-]{8,}/g, replace: 'ya29.…[redacted]' },
  { re: /1\/\/[A-Za-z0-9._-]{8,}/g, replace: '1//…[redacted]' },
  // Telegram bot tokens (123456:AAH-…) and bot API URLs embedding them:
  // pasted tokens must never persist into transcripts/sessions
  { re: /\b\d{5,}:[A-Za-z0-9_-]{20,}/g, replace: '[redacted-telegram-token]' },
  { re: /(https:\/\/api\.telegram\.org\/bot)[^/\s]+/g, replace: '$1[redacted]' },
  // Authorization: Bearer <token> (any case)
  { re: /bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: 'Bearer …[redacted]' },
  // JSON / JS fields: "apiKey", "api_key", "key", secretAccessKey, secret, token —
  // double- or single-quoted, colon or equals
  { re: /(["'](?:apiKey|api_key|secretAccessKey|secret|token)["']\s*[:=]\s*["'])[^"']{4,}(["'])/g, replace: '$1…[redacted]$2' },
  { re: /(["']key["']\s*[:=]\s*["'])[^"']{8,}(["'])/g, replace: '$1…[redacted]$2' },
  { re: /(x-api-key["'\s:]+)[A-Za-z0-9_.-]{8,}/gi, replace: '$1…[redacted]' },
  // bare KEY=value env lines (env dumps, .env files): SECRET=…, MY_API_KEY=…
  { re: /((?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD)[A-Za-z_]*=)[^\s]+/gm, replace: '$1…[redacted]' },
  // ?api_key= / &token= URL params
  { re: /([?&](?:api_key|apiKey|key|token|secret)=)[^&\s]+/g, replace: '$1…[redacted]' },
  // PEM private-key blocks (multiline — replaced whole)
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replace: '-----BEGIN PRIVATE KEY…[redacted]-----' },
]

/**
 * Tier-1 AVX2 SIMD `indexOf` byte pre-filter (~20+ GB/s in V8):
 * Every single pattern in PATTERNS contains at least one of these literal
 * markers (`_`, `-`, `:`, `=`, `//`, `AKIA`, `AIza`, `ya29.`, `earer`/`EARER`).
 * Clean text without any of these exits in nanoseconds without invoking Irregexp.
 */
function mayContainSecret(text: string): boolean {
  if (
    text.indexOf('_') === -1 &&
    text.indexOf('-') === -1 &&
    text.indexOf(':') === -1 &&
    text.indexOf('=') === -1 &&
    text.indexOf('//') === -1 &&
    text.indexOf('AKIA') === -1 &&
    text.indexOf('AIza') === -1 &&
    text.indexOf('ya29.') === -1 &&
    text.indexOf('earer') === -1 &&
    text.indexOf('EARER') === -1
  ) {
    return false
  }
  return SECRET_HINT_RE.test(text)
}

/**
 * Tier-2 case-sensitive superset check: strict superset of all 21 patterns in
 * PATTERNS (zero false negatives).
 */
const SECRET_HINT_RE =
  /LLM_|sk-|gh[opusr]_|github_pat_|xox[baprs]-|AKIA|AIza|xai-|GOCSPX-|ya29\.|1\/\/|telegram\.org\/bot|[Bb][Ee][Aa][Rr][Ee][Rr]\s|[Xx]-[Aa][Pp][Ii]-[Kk][Ee][Yy]|apiKey|api_key|secretAccessKey|secret|token|["']key["']|[?&]key=|KEY|SECRET|TOKEN|PASSWORD|PRIVATE KEY|\d{5,}:[A-Za-z0-9_-]{20}/

/**
 * Pure-function memoization cache for strings >= 32 chars:
 * `saveSession()` redacts the entire 40-turn session after every single agent
 * step, re-scanning the same committed turns up to 40×. Caching deterministic
 * redaction results makes repeat step saves O(1) while preserving exact output.
 */
const redactMemo = new Map<string, string>()
const REDACT_MEMO_MAX = 512

export function redactSecrets(text: string): string {
  const len = text.length
  if (len === 0) return text
  const cacheable = len >= 32 && len <= 8192
  if (cacheable) {
    const cached = redactMemo.get(text)
    if (cached !== undefined) return cached
  }
  let out = text
  if (mayContainSecret(text)) {
    for (let i = 0; i < PATTERNS.length; i++) {
      const { re, replace } = PATTERNS[i]
      re.lastIndex = 0
      out = out.replace(re, replace)
    }
  }
  if (cacheable) {
    if (redactMemo.size >= REDACT_MEMO_MAX) redactMemo.clear()
    redactMemo.set(text, out)
  }
  return out
}

/** Redact every string value in a JSON-serializable structure (copy-on-write:
 * avoids cloning objects/arrays when no nested string contains a secret). */
export function redactJson<T>(value: T): T {
  if (typeof value === 'string') return redactSecrets(value) as T
  if (Array.isArray(value)) {
    let changed = false
    const out = new Array(value.length)
    for (let i = 0; i < value.length; i++) {
      const next = redactJson(value[i])
      out[i] = next
      if (next !== value[i]) changed = true
    }
    return (changed ? out : value) as T
  }
  if (value !== null && typeof value === 'object') {
    let changed = false
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key in src) {
      if (!Object.prototype.hasOwnProperty.call(src, key)) continue
      const orig = src[key]
      const next = redactJson(orig)
      out[key] = next
      if (next !== orig) changed = true
    }
    return (changed ? out : value) as T
  }
  return value
}
