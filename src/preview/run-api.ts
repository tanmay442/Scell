import type { Vfs } from '../vfs/types'
import { runNodeProcess } from '../node/run'
import { transpileEsmJs } from '../node/transform'
import { vfsPath } from '../vfs/types'

/**
 * Executes Vercel-style serverless functions (api/*.js|ts, including dynamic
 * [param] and catch-all [...slug] routes, ESM `export default (req, res) => {}`)
 * inside the V8 node isolate — with real request headers, cookies, route params,
 * JSON body parsing, multi-header responses, redirects, and binary responses.
 */

export interface ApiRequest {
  method: string
  path: string
  /** raw request body, if any */
  body: string | null
  /** optional incoming HTTP headers */
  headers?: Record<string, string>
}

export interface ApiResponse {
  status: number
  contentType: string
  body: string
  /** full normalized response headers */
  headers?: Record<string, string>
  /** true when body is base64-encoded binary (PNG, PDF, etc.) */
  isBase64Encoded?: boolean
}

const driverPath = (projectDir: string) => `${projectDir}/.cell-build/__driver.js`
const MARKER = '__CELL_API_RESULT__'

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** Match an incoming API path against exact, dynamic `[id]`, or catch-all `[...slug]` files. */
export function matchApiRoute(
  vfs: Vfs,
  projectDir: string,
  cleanPath: string,
): { file: string; params: Record<string, string> } | null {
  const normDir = vfsPath.normalize(projectDir)
  // 1. Exact static candidates first (fast O(1) path)
  const exactCandidates = [
    `${normDir}${cleanPath}.js`,
    `${normDir}${cleanPath}.ts`,
    `${normDir}${cleanPath}/index.js`,
    `${normDir}${cleanPath}/index.ts`,
  ]
  for (const candidate of exactCandidates) {
    if (vfs.isFile(candidate)) return { file: candidate, params: {} }
  }

  // 2. Dynamic / catch-all route scan under `<projectDir>/api`
  const apiRoot = `${normDir}/api`
  if (!vfs.isDir(apiRoot)) return null
  const reqSegments = cleanPath.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  if (reqSegments[0] !== 'api') return null

  const files = vfs.listFilesUnder ? vfs.listFilesUnder(apiRoot) : vfs.listAllFiles()
  const prefix = `${normDir}/`

  // Sort static segments before [param], and [param] before [...catchAll]
  const candidates: { file: string; params: Record<string, string>; score: number }[] = []
  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    if (!file.startsWith(`${apiRoot}/`)) continue
    if (!file.endsWith('.js') && !file.endsWith('.ts')) continue
    const rel = file.slice(prefix.length).replace(/\.(js|ts)$/, '')
    const routeSegs = rel.split('/')
    if (routeSegs[routeSegs.length - 1] === 'index') routeSegs.pop()

    const params: Record<string, string> = {}
    let matched = true
    let score = 0
    let ri = 0
    for (let si = 0; si < routeSegs.length; si++) {
      const seg = routeSegs[si]
      if (seg.startsWith('[...') && seg.endsWith(']')) {
        const paramName = seg.slice(4, -1)
        if (ri >= reqSegments.length) {
          matched = false
          break
        }
        params[paramName] = safeDecode(reqSegments.slice(ri).join('/'))
        ri = reqSegments.length
        score += 1
        break
      }
      if (ri >= reqSegments.length) {
        matched = false
        break
      }
      if (seg.startsWith('[') && seg.endsWith(']')) {
        const paramName = seg.slice(1, -1)
        params[paramName] = safeDecode(reqSegments[ri++])
        score += 10
      } else if (seg === reqSegments[ri]) {
        ri++
        score += 100
      } else {
        matched = false
        break
      }
    }
    if (matched && ri === reqSegments.length) {
      candidates.push({ file, params, score })
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.score - a.score)
  return { file: candidates[0].file, params: candidates[0].params }
}

function driverSource(entry: string, request: ApiRequest, params: Record<string, string>): string {
  const query: Record<string, string> = { ...params }
  const qIndex = request.path.indexOf('?')
  if (qIndex >= 0) {
    for (const pair of request.path.slice(qIndex + 1).split('&')) {
      const eq = pair.indexOf('=')
      const rawKey = eq >= 0 ? pair.slice(0, eq) : pair
      const rawVal = eq >= 0 ? pair.slice(eq + 1) : ''
      if (rawKey) query[safeDecode(rawKey)] = safeDecode(rawVal)
    }
  }
  const normalizedHeaders: Record<string, string> = { 'content-type': 'application/json' }
  if (request.headers) {
    for (const [k, v] of Object.entries(request.headers)) {
      normalizedHeaders[k.toLowerCase()] = String(v)
    }
  }
  const cookies: Record<string, string> = {}
  const cookieHeader = normalizedHeaders['cookie']
  if (cookieHeader) {
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=')
      if (idx > 0) cookies[part.slice(0, idx).trim()] = safeDecode(part.slice(idx + 1).trim())
    }
  }

  return `
const mod = require(${JSON.stringify(entry)})
const handler = mod.default ?? mod
if (typeof handler !== 'function') {
  console.error(${JSON.stringify(`${vfsPath.basename(entry)}: no default export function`)})
  process.exit(1)
}
const rawBody = ${JSON.stringify(request.body)}
const headers = ${JSON.stringify(normalizedHeaders)}
let parsedBody = rawBody
if (typeof rawBody === 'string' && rawBody.length > 0 && /json/i.test(headers['content-type'] || '')) {
  try { parsedBody = JSON.parse(rawBody) } catch {}
}
const req = {
  method: ${JSON.stringify(request.method)},
  url: ${JSON.stringify(request.path)},
  query: ${JSON.stringify(query)},
  params: ${JSON.stringify(params)},
  headers,
  cookies: ${JSON.stringify(cookies)},
  rawBody,
  body: parsedBody,
}
let status = 200
const resHeaders = { 'content-type': 'application/json' }
let done = ''
const binChunks = []
let isBase64Encoded = false
const res = {
  status(code) { status = code; return res },
  setHeader(name, value) { resHeaders[String(name).toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value); return res },
  getHeader(name) { return resHeaders[String(name).toLowerCase()] },
  removeHeader(name) { delete resHeaders[String(name).toLowerCase()]; return res },
  writeHead(code, hdrs) {
    status = code
    if (hdrs && typeof hdrs === 'object') {
      for (const [k, v] of Object.entries(hdrs)) res.setHeader(k, v)
    }
    return res
  },
  redirect(statusOrUrl, maybeUrl) {
    if (typeof statusOrUrl === 'number') { status = statusOrUrl; res.setHeader('location', String(maybeUrl ?? '/')) }
    else { status = 302; res.setHeader('location', String(statusOrUrl)) }
    return res
  },
  write(chunk) {
    if (chunk instanceof Uint8Array) { binChunks.push(Buffer.from(chunk)); isBase64Encoded = true }
    else if (chunk !== undefined && chunk !== null) { done += String(chunk) }
    return true
  },
  json(payload) { res.setHeader('content-type', 'application/json'); binChunks.length = 0; isBase64Encoded = false; done = JSON.stringify(payload); return res },
  send(payload) {
    if (payload instanceof Uint8Array) {
      if (resHeaders['content-type'] === 'application/json') res.setHeader('content-type', 'application/octet-stream')
      binChunks.length = 0
      binChunks.push(Buffer.from(payload))
      isBase64Encoded = true
    } else if (payload !== null && typeof payload === 'object') {
      res.json(payload)
    } else {
      if (resHeaders['content-type'] === 'application/json') res.setHeader('content-type', 'text/plain; charset=utf-8')
      binChunks.length = 0
      isBase64Encoded = false
      done = String(payload ?? '')
    }
    return res
  },
  end(payload) {
    if (payload instanceof Uint8Array) { binChunks.push(Buffer.from(payload)); isBase64Encoded = true }
    else if (payload !== undefined && payload !== null) { done += String(payload) }
    return res
  },
}
Promise.resolve()
  .then(() => handler(req, res))
  .catch((err) => {
    status = 500
    res.setHeader('content-type', 'application/json')
    binChunks.length = 0
    isBase64Encoded = false
    done = JSON.stringify({ error: err && err.message ? err.message : String(err) })
  })
  .then(() => {
    const contentType = resHeaders['content-type'] || 'application/json'
    const body = isBase64Encoded ? Buffer.concat(binChunks).toString('base64') : done
    console.log(${JSON.stringify(MARKER)} + JSON.stringify({ status, contentType, body, headers: resHeaders, ...(isBase64Encoded ? { isBase64Encoded: true } : {}) }))
  })
`
}

/** Run one api function call. Returns an error object when the function doesn't exist. */
export async function runApiFunction(
  vfs: Vfs,
  projectDir: string,
  request: ApiRequest,
): Promise<ApiResponse | { error: string }> {
  const cleanPath = request.path.split('?')[0].replace(/\/+$/, '')
  const matched = matchApiRoute(vfs, projectDir, cleanPath)
  if (!matched) {
    return { error: `no function at ${cleanPath}.js` }
  }

  const transform = await transpileEsmJs(vfs, matched.file)
  if (!transform.ok) {
    return { error: transform.errorText ?? `could not load ${matched.file}` }
  }

  const driver = driverSource(transform.entry, request, matched.params)
  const result = await runNodeProcess(
    vfs,
    {
      entry: driverPath(projectDir),
      argv: [],
      cwd: projectDir,
      timeoutMs: 90_000,
      filesOverride: { ...transform.emitted, [driverPath(projectDir)]: driver },
    },
  )

  const markerAt = result.stdout.lastIndexOf(MARKER)
  if (markerAt === -1) {
    const why = result.stderr.trim().split('\n').slice(0, 3).join(' | ') || `exit ${result.exitCode}`
    return { error: `${vfsPath.basename(matched.file)} failed: ${why}` }
  }
  try {
    const parsed = JSON.parse(result.stdout.slice(markerAt + MARKER.length)) as ApiResponse
    return parsed
  } catch {
    return { error: `${vfsPath.basename(matched.file)} returned a malformed response` }
  }
}
