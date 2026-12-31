import { describe, expect, it } from 'vitest'
import { createIsolateServer } from '../../isolate/handler'

describe('Full TypeScript web application lifecycle inside pure V8 isolate', () => {
  it('scaffolds web-ts, runs vitest unit tests, bundles with esbuild & vite build (with CSS modules & ?raw), and serves /api/*.ts', async () => {
    const server = createIsolateServer({ apiProjectDir: '/home/user/myapp' })
    const { vfs, shell } = server

    // 1. Scaffold TypeScript + Tailwind + /api web app
    vfs.mkdir('/home/user/myapp')
    const init = await shell.exec('npm init web-ts myapp', '/home/user/myapp')
    expect(init.exitCode).toBe(0)
    expect(vfs.isFile('/home/user/myapp/index.html')).toBe(true)
    expect(vfs.isFile('/home/user/myapp/src/main.ts')).toBe(true)
    expect(vfs.isFile('/home/user/myapp/api/health.ts')).toBe(true)

    // Add a CSS module + ?raw markdown import to verify full Vite feature parity
    vfs.write('/home/user/myapp/src/card.module.css', '.card { padding: 16px; }\n.title { font-weight: 700; }\n')
    vfs.write('/home/user/myapp/src/banner.txt', 'Welcome to MyApp')
    vfs.write(
      '/home/user/myapp/src/main.ts',
      [
        "import './styles.css'",
        "import cardStyles from './card.module.css'",
        "import banner from './banner.txt?raw'",
        "import { increment, formatCount } from './counter'",
        'const next = increment({ count: 1, step: 2 })',
        'const mode = import.meta.env.MODE',
        'console.log(banner, cardStyles.card, formatCount(next.count), mode)',
      ].join('\n'),
    )
    vfs.write('/home/user/myapp/public/robots.txt', 'User-agent: *\nAllow: /\n')

    // 2. Run pure-V8 vitest TypeScript unit tests
    const tested = await shell.exec('vitest run', '/home/user/myapp')
    expect(tested.exitCode, tested.stderr).toBe(0)
    expect(tested.stdout).toContain('✓ src/counter.test.ts')
    expect(tested.stdout).toContain('increments by step')
    expect(tested.stdout).toContain('1 passed')

    // 3. Direct TypeScript execution via tsx
    const ranTsx = await shell.exec(
      `tsx -e "const { increment } = require('./src/counter'); console.log(increment({ count: 10, step: 5 }).count)"`,
      '/home/user/myapp',
    )
    expect(ranTsx.exitCode, ranTsx.stderr).toBe(0)
    expect(ranTsx.stdout.trim()).toBe('15')

    // 4. Direct esbuild CLI bundling
    const builtEsbuild = await shell.exec(
      'esbuild src/counter.ts --bundle --minify --format=esm --outfile=out/counter.min.js',
      '/home/user/myapp',
    )
    expect(builtEsbuild.exitCode, builtEsbuild.stderr).toBe(0)
    const minJs = vfs.read('/home/user/myapp/out/counter.min.js') ?? ''
    expect(minJs).toContain('Count:')

    // 5. Production `vite build`
    const viteBuild = await shell.exec('vite build', '/home/user/myapp')
    expect(viteBuild.exitCode, viteBuild.stderr).toBe(0)
    expect(viteBuild.stdout).toContain('dist/index.html')
    expect(viteBuild.stdout).toContain('dist/assets/index-')
    expect(viteBuild.stdout).toContain('tailwind css detected')

    const distHtml = vfs.read('/home/user/myapp/dist/index.html') ?? ''
    expect(distHtml).toMatch(/src="\/assets\/index-[0-9a-f]+\.js"/)
    expect(distHtml).toMatch(/href="\/assets\/index-[0-9a-f]+\.css"/)
    // Verify public/ copied to dist/
    expect(vfs.read('/home/user/myapp/dist/robots.txt')).toContain('Allow: /')

    // Verify CSS Module class scoping & ?raw & import.meta.env.MODE === 'production'
    const assetFiles = vfs.listFilesUnder!('/home/user/myapp/dist/assets')
    const jsAsset = assetFiles.find((f) => f.endsWith('.js'))!
    const cssAsset = assetFiles.find((f) => f.endsWith('.css'))!
    const builtJs = vfs.read(jsAsset) ?? ''
    const builtCss = vfs.read(cssAsset) ?? ''
    expect(builtJs).toContain('Welcome to MyApp')
    expect(builtJs).toContain('production')
    expect(builtJs).toMatch(/card_[a-z0-9]+/)
    expect(builtCss).toMatch(/\.card_[a-z0-9]+/)

    // 6. Execute TypeScript `/api/health` serverless route inside the isolate
    const apiRes = await server.fetch(new Request('https://isolate.local/api/health'))
    expect(apiRes.status).toBe(200)
    const apiBody = (await apiRes.json()) as { ok: boolean; app: string; method: string }
    expect(apiBody).toEqual({ ok: true, app: 'myapp', method: 'GET' })

    // 7. Compact isolate VFS memory & check /health telemetry
    const compactRes = await server.fetch(new Request('https://isolate.local/vfs/compact', { method: 'POST' }))
    expect(compactRes.status).toBe(200)
    const healthRes = await server.fetch(new Request('https://isolate.local/health'))
    const health = (await healthRes.json()) as { ok: boolean; runtime: string; memory: { fileCount: number } }
    expect(health.ok).toBe(true)
    expect(health.runtime).toBe('pure-v8-isolate')
    expect(health.memory.fileCount).toBeGreaterThan(5)

    // 8. Verify vitest matchers (toMatchObject, toHaveProperty, toHaveBeenCalledWith), Date deepEq, and nested beforeEach
    vfs.write(
      '/home/user/myapp/src/matchers.test.ts',
      [
        "import { describe, it, expect, beforeEach, vi } from 'vitest'",
        "describe('outer', () => {",
        '  let order: string[] = []',
        "  beforeEach(() => { order = ['outer'] })",
        "  describe('inner', () => {",
        "    beforeEach(() => { order.push('inner') })",
        "    it('runs matchers, Date equality, and nested hooks', () => {",
        "      expect(order).toEqual(['outer', 'inner'])",
        "      expect({ a: 1, b: { c: 2 } }).toMatchObject({ b: { c: 2 } })",
        "      expect({ a: { b: 42 } }).toHaveProperty('a.b', 42)",
        '      const spy = vi.fn()',
        "      spy('hi', { n: 1 })",
        "      expect(spy).toHaveBeenCalledWith('hi', { n: 1 })",
        '      expect(new Date(0)).not.toEqual(new Date(1000))',
        '      expect(new Date(500)).toEqual(new Date(500))',
        '    })',
        '  })',
        '})',
      ].join('\n'),
    )
    const matcherTest = await shell.exec('vitest run matchers', '/home/user/myapp')
    expect(matcherTest.exitCode, matcherTest.stderr).toBe(0)
    expect(matcherTest.stdout).toContain('runs matchers, Date equality, and nested hooks')

    // 9. Verify vite build handles reversed script attribute order (src before type="module")
    vfs.write(
      '/home/user/myapp/index.html',
      '<!doctype html><html><head></head><body><div id="app"></div><script src="/src/main.ts" type="module"></script></body></html>',
    )
    const reversedBuild = await shell.exec('vite build', '/home/user/myapp')
    expect(reversedBuild.exitCode, reversedBuild.stderr).toBe(0)
    expect(vfs.read('/home/user/myapp/dist/index.html') ?? '').toMatch(/src="\/assets\/index-[0-9a-f]+\.js"/)

    // 10. Verify multi-chunk binary /api response concatenation and malformed %ZZ query handling
    vfs.write(
      '/home/user/myapp/api/bin.ts',
      [
        'export default function handler(_req: unknown, res: any) {',
        "  res.setHeader('content-type', 'application/octet-stream')",
        '  res.write(new Uint8Array([1, 2]))',
        '  res.write(new Uint8Array([3, 4]))',
        '  res.end(new Uint8Array([5]))',
        '}',
      ].join('\n'),
    )
    const binRes = await server.fetch(new Request('https://isolate.local/api/bin?bad=%ZZ'))
    expect(binRes.status).toBe(200)
    expect([...new Uint8Array(await binRes.arrayBuffer())]).toEqual([1, 2, 3, 4, 5])
  }, 60_000)
})
