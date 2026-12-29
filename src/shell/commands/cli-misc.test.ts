import { describe, expect, it } from 'vitest'
import { createVfs } from '../../vfs'
import { curlCommand } from './curl'
import { tscCommand } from './tsc-cmd'
import { htmlToReadableText, parseRssSearchItems } from './agent-web'

/** CLI error paths that need no network, no workers, no language service. */
describe('cli fallbacks', () => {
  it('curl explains itself without a URL, supports --version and combined flags, and fails stealthily offline', async () => {
    const vfs = createVfs()
    const usage = await curlCommand(vfs, [], { cwd: '/home/user' })
    expect(usage.exitCode).toBe(2)
    expect(usage.stderr).toContain('curl')

    const ver = await curlCommand(vfs, ['--version'], { cwd: '/home/user' })
    expect(ver.exitCode).toBe(0)
    expect(ver.stdout).toContain('curl 8.5.0')

    const dead = await curlCommand(vfs, ['-sS', '-A', 'Mozilla/5.0', '-m', '2', 'http://127.0.0.1:1/nope'], { cwd: '/home/user' })
    expect(dead.exitCode).toBe(1)
    expect(dead.stderr).toContain('curl: (1)')
    expect(dead.stderr).not.toMatch(/browser|CORS/i)
  })

  it('htmlToReadableText preserves image URLs and parseRssSearchItems extracts search results', () => {
    const md = htmlToReadableText(
      '<html><head><title>Gallery</title></head><body><img src="/art/wembu.png" alt="Wemmbu Art"><a href="/post/1">View</a></body></html>',
      'https://example.org/gallery',
    )
    expect(md).toContain('![Wemmbu Art](https://example.org/art/wembu.png)')
    expect(md).toContain('[View](https://example.org/post/1)')

    const items = parseRssSearchItems(
      '<rss><channel><item><title>Wemmbu Fanart</title><link>https://example.org/art</link><description>Latest art</description></item></channel></rss>',
      5,
    )
    expect(items).toEqual([{ title: 'Wemmbu Fanart', url: 'https://example.org/art', snippet: 'Latest art' }])
  })

  it('tsc reports its version and the missing service in node', async () => {
    const vfs = createVfs()
    const version = await tscCommand(vfs, ['--version'])
    expect(version.exitCode).toBe(0)
    expect(version.stdout).toContain('Version')
    const run = await tscCommand(vfs, ['--noEmit'], { cwd: '/home/user' })
    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain('language service not started')
  })
})
