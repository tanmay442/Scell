import { describe, expect, it, beforeAll } from 'vitest'
import { createVfs } from '../vfs'
import { buildRunPayload } from './run'

let outbox: { type: string; stream?: string; text?: string; code?: number }[] = []
const selfMock: { postMessage: (message: unknown) => void; onmessage: ((event: unknown) => Promise<void>) | null } = {
  postMessage: (message) => outbox.push(message as never),
  onmessage: null,
}
;(globalThis as unknown as { self: unknown }).self = selfMock

beforeAll(async () => {
  await import('./runtime-worker')
})

async function runJs(vfs: ReturnType<typeof createVfs>, entry: string, source: string, cwd = '/home/user') {
  vfs.write(entry, source)
  const payload = buildRunPayload(vfs)
  outbox = []
  const handler = selfMock.onmessage
  if (typeof handler !== 'function') throw new Error('worker handler not attached')
  await handler({ data: { type: 'exec', id: 1, payload, entry, argv: [], cwd } })
  const stdout = outbox.filter((m) => m.type === 'out' && m.stream === 'stdout').map((m) => m.text ?? '').join('')
  const stderr = outbox.filter((m) => m.type === 'out' && m.stream === 'stderr').map((m) => m.text ?? '').join('')
  const exit = outbox.find((m) => m.type === 'exit')
  return { stdout, stderr, exitCode: exit?.code ?? -1 }
}

describe('pure-V8 Node isolate expanded builtins', () => {
  it('stream Transform + pipeline + async iteration work natively', async () => {
    const vfs = createVfs()
    const res = await runJs(
      vfs,
      '/stream-test.js',
      `const { Readable, Transform, Writable, pipeline } = require('stream')
const upper = new Transform({
  transform(chunk, _enc, cb) { cb(null, String(chunk).toUpperCase()) }
})
let out = ''
const sink = new Writable({
  write(chunk, _enc, cb) { out += String(chunk); cb() }
})
pipeline(Readable.from(['hello ', 'v8']), upper, sink, (err) => {
  if (err) throw err
  console.log('piped:' + out)
})`,
    )
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('piped:HELLO V8')
  })

  it('zlib gzip + gunzip round-trip via Web CompressionStream', async () => {
    const vfs = createVfs()
    const res = await runJs(
      vfs,
      '/zlib-test.js',
      `const zlib = require('zlib')
zlib.gzip('pure v8 isolate compression', (err, zipped) => {
  if (err) throw err
  zlib.gunzip(zipped, (err2, unzipped) => {
    if (err2) throw err2
    console.log('zlib:' + unzipped.toString('utf8'))
  })
})`,
    )
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('zlib:pure v8 isolate compression')
  })

  it('http.createServer + http.request/get run pure in-isolate loopback with zero sockets', async () => {
    const vfs = createVfs()
    const res = await runJs(
      vfs,
      '/http-test.js',
      `const http = require('http')
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => body += c.toString())
  req.on('end', () => {
    res.writeHead(201, { 'content-type': 'application/json', 'x-echo': req.method })
    res.end(JSON.stringify({ url: req.url, body }))
  })
})
server.listen(4321, () => {
  const req = http.request({ hostname: '127.0.0.1', port: 4321, path: '/items?a=1', method: 'POST' }, (res) => {
    let data = ''
    res.on('data', (c) => data += c.toString())
    res.on('end', () => {
      console.log('status:' + res.statusCode + ' header:' + res.headers['x-echo'] + ' body:' + data)
      server.close()
    })
  })
  req.end('hello-server')
})`,
    )
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('status:201 header:POST body:{"url":"/items?a=1","body":"hello-server"}')
  })

  it('crypto HMAC-SHA256, SHA-1, timingSafeEqual, and assert.deepStrictEqual match standard vectors', async () => {
    const vfs = createVfs()
    const res = await runJs(
      vfs,
      '/crypto-test.js',
      `const crypto = require('crypto')
const assert = require('assert')
// RFC 4231 Test Case 2: key="Jefe", data="what do ya want for nothing?"
const hmac = crypto.createHmac('sha256', 'Jefe').update('what do ya want for nothing?').digest('hex')
assert.strictEqual(hmac, '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843')
// FIPS 180-4 SHA-1("abc")
assert.strictEqual(crypto.createHash('sha1').update('abc').digest('hex'), 'a9993e364706816aba3e25717850c26c9cd0d89d')
assert.strictEqual(crypto.timingSafeEqual(Buffer.from('abcd'), Buffer.from('abcd')), true)
assert.strictEqual(crypto.timingSafeEqual(Buffer.from('abcd'), Buffer.from('abce')), false)
assert.deepStrictEqual({ a: [1, 2], b: new Map([['k', 3]]) }, { a: [1, 2], b: new Map([['k', 3]]) })
assert.throws(() => { throw new Error('boom') }, /boom/)
const n = crypto.randomInt(10, 20)
assert.ok(n >= 10 && n < 20)
console.log('crypto-assert-ok')`,
    )
    expect(res.stderr).toBe('')
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toContain('crypto-assert-ok')
  })

  it('node:test runs suites and reports pass/fail exit codes cleanly', async () => {
    const vfs = createVfs()
    const okRun = await runJs(
      vfs,
      '/suite.test.js',
      `const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
describe('math', () => {
  it('adds', async () => {
    assert.strictEqual(2 + 2, 4)
  })
})`,
    )
    expect(okRun.exitCode).toBe(0)
    expect(okRun.stdout).toContain('ok 1 - math > adds')
    expect(okRun.stdout).toContain('# pass 1')

    const failRun = await runJs(
      vfs,
      '/fail.test.js',
      `const test = require('node:test')
const assert = require('node:assert')
test('breaks', () => { assert.strictEqual(1, 2) })`,
    )
    expect(failRun.exitCode).toBe(1)
    expect(failRun.stdout).toContain('not ok 1 - breaks')
    expect(failRun.stdout).toContain('# fail 1')
  })
})
