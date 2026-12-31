import type { Vfs } from '../../vfs/types'
import { vfsPath } from '../../vfs/types'
import { checkEgressUrl, type EgressPolicy } from '../../vfs/policy'
import type { CommandResult } from './npm'
import { isolateFetch, readBoundedBytes, safeFollowFetch } from './net-fetch'

const CURL_MAX_BYTES = 50 * 1024 * 1024

/**
 * `curl` — full-featured HTTP(S) client built on isolateFetch: methods,
 * headers, bodies, combined short flags (-sSL, -fsS, -sI), user-agent,
 * referer, HEAD, timeouts, -o/-O binary-safe downloads into the VFS,
 * -w format output, and --version.
 */

interface CurlOptions {
  silent: boolean
  showError: boolean
  includeHeaders: boolean
  headOnly: boolean
  failOnError: boolean
  verbose: boolean
  remoteName: boolean
  method: string
  headers: Record<string, string>
  data?: string
  output?: string
  writeOut?: string
  maxTime: number
  showVersion: boolean
}

const CURL_VERSION_TEXT =
  'curl 8.5.0 (x86_64-pc-linux-gnu) libcurl/8.5.0 OpenSSL/3.0.13 zlib/1.3 brotli/1.1.0 zstd/1.5.5 libidn2/2.3.7 nghttp2/1.59.0\n' +
  'Release-Date: 2023-12-06\n' +
  'Protocols: dict file ftp ftps gopher gophers http https imap imaps mqtt pop3 pop3s rtsp smb smbs smtp smtps telnet tftp\n' +
  'Features: alt-svc AsynchDNS brotli GSS-API HSTS HTTP2 HTTPS-proxy IDN IPv6 Kerberos Largefile libz NTLM SPNEGO SSL threadsafe TLS-SRP UnixSockets zstd\n'

function parseArgs(args: string[], cwd: string): { options: CurlOptions; url: string } | { error: string } {
  const options: CurlOptions = {
    silent: false,
    showError: false,
    includeHeaders: false,
    headOnly: false,
    failOnError: false,
    verbose: false,
    remoteName: false,
    method: 'GET',
    headers: {},
    maxTime: 30,
    showVersion: false,
  }
  let url = ''
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--version' || arg === '-V') {
      options.showVersion = true
      continue
    }
    if (arg === '--') {
      if (i + 1 < args.length) url = url || args[i + 1]
      break
    }
    if (arg === '--silent') options.silent = true
    else if (arg === '--show-error') options.showError = true
    else if (arg === '--include') options.includeHeaders = true
    else if (arg === '--head') {
      options.headOnly = true
      options.method = 'HEAD'
    } else if (arg === '--request') options.method = args[++i] ?? ''
    else if (arg === '--header') {
      const header = args[++i] ?? ''
      const idx = header.indexOf(':')
      if (idx > 0) options.headers[header.slice(0, idx).trim()] = header.slice(idx + 1).trim()
    } else if (arg === '--user-agent') {
      options.headers['User-Agent'] = args[++i] ?? ''
    } else if (arg === '--referer') {
      options.headers['Referer'] = args[++i] ?? ''
    } else if (arg === '--data' || arg === '--data-raw' || arg === '--data-binary' || arg === '--data-urlencode') {
      options.data = args[++i] ?? ''
      if (options.method === 'GET') options.method = 'POST'
      if (!Object.keys(options.headers).some((name) => name.toLowerCase() === 'content-type')) {
        options.headers['Content-Type'] = 'application/x-www-form-urlencoded'
      }
    } else if (arg === '--output') {
      options.output = args[++i]
    } else if (arg === '--remote-name') {
      options.remoteName = true
    } else if (arg === '--write-out') {
      options.writeOut = args[++i] ?? ''
    } else if (arg === '--max-time' || arg === '--connect-timeout') {
      const seconds = parseFloat(args[++i] ?? '')
      if (Number.isFinite(seconds) && seconds > 0) options.maxTime = Math.min(options.maxTime, seconds)
    } else if (arg === '--retry' || arg === '--retry-delay' || arg === '--continue-at' || arg === '--dump-header') {
      i++ // accept gracefully
    } else if (arg === '--fail' || arg === '--fail-with-body') {
      options.failOnError = true
    } else if (arg === '--verbose') {
      options.verbose = true
    } else if (arg === '--location' || arg === '--compressed' || arg === '--insecure' || arg === '--globoff' || arg === '--http1.1' || arg === '--http2' || arg === '--get') {
      // handled natively by fetch
    } else if (arg.startsWith('--')) {
      return { error: `curl: option ${arg}: is unknown\n` }
    } else if (arg.startsWith('-') && arg.length > 1) {
      // Support combined short flags like -sS, -sSL, -fsSL, -sI, -m15
      for (let j = 1; j < arg.length; j++) {
        const ch = arg[j]
        const takeVal = (): string => (j + 1 < arg.length ? ((j = arg.length), arg.slice(arg.indexOf(ch) + 1)) : (args[++i] ?? ''))
        if (ch === 's') options.silent = true
        else if (ch === 'S') options.showError = true
        else if (ch === 'i') options.includeHeaders = true
        else if (ch === 'I') {
          options.headOnly = true
          options.method = 'HEAD'
        } else if (ch === 'f') options.failOnError = true
        else if (ch === 'v') options.verbose = true
        else if (ch === 'O') options.remoteName = true
        else if (ch === 'L' || ch === 'k' || ch === 'g' || ch === 'G') {
          // follow redirects / insecure / globoff / get
        } else if (ch === 'X') {
          options.method = j + 1 < arg.length ? arg.slice(j + 1) : (args[++i] ?? '')
          break
        } else if (ch === 'H') {
          const header = j + 1 < arg.length ? arg.slice(j + 1) : (args[++i] ?? '')
          const idx = header.indexOf(':')
          if (idx > 0) options.headers[header.slice(0, idx).trim()] = header.slice(idx + 1).trim()
          break
        } else if (ch === 'A') {
          options.headers['User-Agent'] = j + 1 < arg.length ? arg.slice(j + 1) : (args[++i] ?? '')
          break
        } else if (ch === 'e') {
          options.headers['Referer'] = j + 1 < arg.length ? arg.slice(j + 1) : (args[++i] ?? '')
          break
        } else if (ch === 'd') {
          options.data = j + 1 < arg.length ? arg.slice(j + 1) : (args[++i] ?? '')
          if (options.method === 'GET') options.method = 'POST'
          if (!Object.keys(options.headers).some((name) => name.toLowerCase() === 'content-type')) {
            options.headers['Content-Type'] = 'application/x-www-form-urlencoded'
          }
          break
        } else if (ch === 'o') {
          options.output = j + 1 < arg.length ? arg.slice(j + 1) : (args[++i] ?? '')
          break
        } else if (ch === 'w') {
          options.writeOut = j + 1 < arg.length ? arg.slice(j + 1) : (args[++i] ?? '')
          break
        } else if (ch === 'D' || ch === 'C') {
          if (j + 1 >= arg.length) i++
          break
        } else if (ch === 'm') {
          const raw = takeVal()
          const seconds = parseFloat(raw)
          if (Number.isFinite(seconds) && seconds > 0) options.maxTime = seconds
          break
        } else {
          return { error: `curl: option -${ch}: is unknown\n` }
        }
      }
    } else {
      url = url || arg
    }
  }
  if (options.showVersion) return { options, url }
  if (!url) return { error: 'curl: try \'curl <url>\'\n' }
  if (options.output) {
    options.output = options.output.startsWith('/') ? vfsPath.normalize(options.output) : vfsPath.normalize(`${cwd}/${options.output}`)
  } else if (options.remoteName) {
    try {
      const seg = new URL(url).pathname.split('/').filter(Boolean).pop() || 'index.html'
      options.output = vfsPath.normalize(`${cwd}/${seg}`)
    } catch {
      options.output = vfsPath.normalize(`${cwd}/download`)
    }
  }
  return { options, url }
}

function formatWriteOut(template: string, response: Response, sizeBytes: number): string {
  return template
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/%\{http_code\}/g, String(response.status))
    .replace(/%\{content_type\}/g, response.headers.get('content-type') ?? '')
    .replace(/%\{size_download\}/g, String(sizeBytes))
    .replace(/%\{url_effective\}/g, response.headers.get('x-final-url') ?? response.url)
}

export async function curlCommand(vfs: Vfs, args: string[], opts: { cwd: string; egressPolicy?: EgressPolicy }): Promise<CommandResult> {
  const parsed = parseArgs(args, opts.cwd)
  if ('error' in parsed) return { stdout: '', stderr: parsed.error, exitCode: 2 }

  const { options, url } = parsed
  if (options.showVersion) {
    return { stdout: CURL_VERSION_TEXT, stderr: '', exitCode: 0 }
  }
  if (opts.egressPolicy !== undefined) {
    const checked = checkEgressUrl(url, opts.egressPolicy)
    if (!checked.ok) return { stdout: '', stderr: `curl: (7) ${checked.reason}\n`, exitCode: 7 }
  }
  let response: Response
  try {
    const reqInit: RequestInit = {
      method: options.method,
      headers: options.headers,
      body: options.data === undefined || options.headOnly ? undefined : options.data,
      signal: AbortSignal.timeout(options.maxTime * 1000),
    }
    if (opts.egressPolicy !== undefined) {
      const followed = await safeFollowFetch(url, reqInit, opts.egressPolicy)
      if (!followed.ok) {
        return { stdout: '', stderr: `curl: (7) ${followed.reason}\n`, exitCode: 7 }
      }
      response = followed.response
    } else {
      response = await isolateFetch(url, reqInit, opts.egressPolicy)
    }
  } catch (err) {
    const reason =
      err instanceof Error && /timeout|abort/i.test(err.name)
        ? 'Operation timed out'
        : 'Failed to connect to host'
    const stderr = options.silent && !options.showError ? '' : `curl: (1) ${reason}: ${url}\n`
    return { stdout: '', stderr, exitCode: 1 }
  }

  const headText = `${statusLine(response)}\n${[...response.headers]
    .filter(([name]) => !name.toLowerCase().startsWith('x-cell-proxy'))
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n')}\n\n`

  if (options.failOnError && !response.ok) {
    const stderr = options.silent && !options.showError
      ? ''
      : `curl: (22) The requested URL returned error: ${response.status}\n`
    return { stdout: options.writeOut ? formatWriteOut(options.writeOut, response, 0) : '', stderr, exitCode: 22 }
  }

  if (options.headOnly) {
    const extra = options.writeOut ? formatWriteOut(options.writeOut, response, 0) : ''
    return { stdout: headText + extra, stderr: '', exitCode: 0 }
  }

  const { bytes } = await readBoundedBytes(response, CURL_MAX_BYTES)
  const extra = options.writeOut ? formatWriteOut(options.writeOut, response, bytes.byteLength) : ''
  if (options.output) {
    if (options.output !== '/dev/null') vfs.writeBytes(options.output, bytes)
    const header = options.includeHeaders ? headText : ''
    return { stdout: `${header}${extra}`, stderr: '', exitCode: 0 }
  }

  const contentType = response.headers.get('content-type') ?? ''
  const isText =
    /^text\/|json|javascript|xml|urlencoded|^application\/(yaml|toml|rss\+xml|atom\+xml)/i.test(contentType) ||
    bytes.every((b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127)) ||
    bytes.length === 0
  const body = isText
    ? new TextDecoder('utf-8', { fatal: false }).decode(bytes)
    : `${bytes.byteLength} bytes (binary) — use -o <file> to save`
  const head = options.includeHeaders ? headText : ''
  return { stdout: head + body + extra, stderr: '', exitCode: 0 }
}

function statusLine(response: Response): string {
  return `HTTP/1.1 ${response.status} ${response.statusText}`
}
