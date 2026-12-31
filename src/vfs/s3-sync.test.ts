import { describe, expect, it } from 'vitest'
import {
  createVfs,
  VfsCheckpointManager,
  syncWorkspaceToS3,
  loadDeltaFromS3,
  compactS3Workspace,
  clearS3PackCache,
  isSyncExcluded,
} from './index'
import type { S3Config } from '../shell/commands/sigv4'

const S3_CFG: S3Config = {
  endpoint: 'https://s3.example.test',
  region: 'auto',
  bucket: 'agent-ws',
  accessKeyId: 'AKIA_TEST',
  secretAccessKey: 'SECRET_TEST',
  prefix: 'ws/',
}

function createFakeS3() {
  const objects = new Map<string, Uint8Array>()
  const log: Array<{ method: string; path: string; query: string; bytes: number }> = []
  const origFetch = globalThis.fetch

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = init?.body ? new Uint8Array(await new Response(init.body).arrayBuffer()) : new Uint8Array(0)
    const bucketPrefix = `/${S3_CFG.bucket}/`
    const key = url.pathname.startsWith(bucketPrefix) ? url.pathname.slice(bucketPrefix.length) : ''
    log.push({ method, path: key, query: url.search, bytes: body.byteLength })

    if (method === 'PUT') {
      objects.set(key, body.slice())
      return new Response('', { status: 200, headers: { etag: `"${body.byteLength}"` } })
    }
    if (method === 'POST' && url.searchParams.has('delete')) {
      const xml = new TextDecoder().decode(body)
      for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
        objects.delete(m[1])
      }
      return new Response('<?xml version="1.0"?><DeleteResult/>', { status: 200 })
    }
    if (method === 'GET' && url.searchParams.get('list-type') === '2') {
      const pref = url.searchParams.get('prefix') ?? ''
      const keys = [...objects.keys()].filter((k) => k.startsWith(pref)).sort()
      const xml = `<?xml version="1.0"?><ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`
      return new Response(xml, { status: 200, headers: { etag: `"list-${keys.length}"` } })
    }
    if (method === 'GET') {
      const hit = objects.get(key)
      if (!hit) return new Response('Not Found', { status: 404 })
      return new Response(new Uint8Array(hit), { status: 200 })
    }
    return new Response('Method Not Allowed', { status: 405 })
  }) as typeof fetch

  return {
    objects,
    log,
    restore: () => {
      globalThis.fetch = origFetch
    },
  }
}

describe('S3 content-addressed packed delta sync', () => {
  it('excludes regenerable bloat paths', () => {
    expect(isSyncExcluded('/home/user/app/node_modules/react/index.js')).toBe(true)
    expect(isSyncExcluded('/home/user/app/.git/objects/pack/a')).toBe(true)
    expect(isSyncExcluded('/home/user/app/dist/bundle.js')).toBe(true)
    expect(isSyncExcluded('/home/user/app/__pycache__/a.cpython-314.pyc')).toBe(true)
    expect(isSyncExcluded('/home/user/.cell/jobs/job-1.log')).toBe(true)
    expect(isSyncExcluded('/home/user/app/src/App.tsx')).toBe(false)
  })

  it('achieves 0 PUTs on unchanged sync, >90% savings on single-file delta, and caches packs on restore', async () => {
    clearS3PackCache()
    const s3 = createFakeS3()
    try {
      const vfs = createVfs()
      // Create 40 source files + duplicate binary + excluded node_modules/dist
      for (let i = 0; i < 40; i++) {
        vfs.write(`/home/user/app/src/mod-${i}.ts`, `export const value${i} = "${`payload-${i}-`.repeat(120)}";\n`)
      }
      const logo = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8])
      vfs.writeBytes('/home/user/app/public/logo-a.png', logo)
      vfs.writeBytes('/home/user/app/public/logo-b.png', logo) // duplicate content -> deduplicated
      vfs.write('/home/user/app/node_modules/big/index.js', 'x'.repeat(50_000))
      vfs.write('/home/user/app/dist/out.js', 'y'.repeat(50_000))

      // 1. Initial sync: 2 PUTs (1 pack + 1 manifest)
      const first = await syncWorkspaceToS3(vfs, S3_CFG)
      expect('error' in first).toBe(false)
      if ('error' in first) throw new Error(first.error)
      expect(first.unchanged).toBe(false)
      expect(first.putCount).toBe(2)
      expect(first.changedFiles).toBe(42)
      expect(first.excludedFiles).toBe(2)
      expect(first.manifestKey).toMatch(/^manifests\/delta-/)

      // 2. Unchanged sync: 0 PUTs, 0 bytes uploaded!
      const second = await syncWorkspaceToS3(vfs, S3_CFG)
      expect('error' in second).toBe(false)
      if ('error' in second) throw new Error(second.error)
      expect(second.unchanged).toBe(true)
      expect(second.putCount).toBe(0)
      expect(second.uploadedBytes).toBe(0)
      expect(second.bandwidthSavedPct).toBe(100)

      // 3. Edit 1 file out of 42: only 1 file uploaded, 41 reused, >95% bandwidth saved!
      vfs.write('/home/user/app/src/mod-0.ts', 'export const value0 = "updated";\n')
      const third = await syncWorkspaceToS3(vfs, S3_CFG)
      expect('error' in third).toBe(false)
      if ('error' in third) throw new Error(third.error)
      expect(third.unchanged).toBe(false)
      expect(third.putCount).toBe(2)
      expect(third.changedFiles).toBe(1)
      expect(third.reusedFiles).toBe(41)
      expect(third.bandwidthSavedPct).toBeGreaterThan(95)

      // 4. Restore into a fresh isolate (warm pack cache -> 0 pack GETs!)
      const fresh1 = createVfs()
      const load1 = await loadDeltaFromS3(fresh1, S3_CFG, third.manifestKey!)
      expect('error' in load1).toBe(false)
      if ('error' in load1) throw new Error(load1.error)
      expect(load1.files).toBe(42)
      expect(load1.packsFetched).toBe(0)
      expect(load1.packsFromCache).toBe(2)
      expect(fresh1.read('/home/user/app/src/mod-0.ts')).toBe('export const value0 = "updated";\n')
      expect([...(fresh1.readBytes('/home/user/app/public/logo-b.png') ?? [])]).toEqual([...logo])

      // 5. Cold cache restore fetches both packs cleanly
      clearS3PackCache()
      const fresh2 = createVfs()
      const load2 = await loadDeltaFromS3(fresh2, S3_CFG, third.manifestKey!)
      expect('error' in load2).toBe(false)
      if ('error' in load2) throw new Error(load2.error)
      expect(load2.packsFetched).toBe(2)
      expect(fresh2.read('/home/user/app/src/mod-10.ts')).toContain('payload-10-')

      // 6. Compact squashes fragmented packs & batch-deletes old S3 objects
      const beforeObjects = s3.objects.size
      expect(beforeObjects).toBe(4) // 2 packs + 2 manifests
      const compacted = await compactS3Workspace(vfs, S3_CFG)
      expect('error' in compacted).toBe(false)
      if ('error' in compacted) throw new Error(compacted.error)
      expect(compacted.deletedObjects).toBe(4)
      expect(s3.objects.size).toBe(2) // 1 consolidated pack + 1 manifest!
    } finally {
      s3.restore()
    }
  })

  it('detects same-size same-ms edits, returns error on missing pack, and avoids reusing packs across buckets', async () => {
    clearS3PackCache()
    const s3 = createFakeS3()
    try {
      const vfs = createVfs()
      vfs.write('/home/user/app/a.txt', 'hello')
      const first = await syncWorkspaceToS3(vfs, S3_CFG)
      expect('error' in first).toBe(false)
      if ('error' in first) throw new Error(first.error)
      expect(first.changedFiles).toBe(1)

      // Same length, likely same millisecond
      vfs.write('/home/user/app/a.txt', 'world')
      const second = await syncWorkspaceToS3(vfs, S3_CFG)
      expect('error' in second).toBe(false)
      if ('error' in second) throw new Error(second.error)
      expect(second.unchanged).toBe(false)
      expect(second.changedFiles).toBe(1)

      // Switching bucket/prefix must NOT reuse packs from previous bucket
      const otherCfg: S3Config = { ...S3_CFG, bucket: 'other-ws', prefix: 'other/' }
      const crossBucket = await syncWorkspaceToS3(vfs, otherCfg)
      expect('error' in crossBucket).toBe(false)
      if ('error' in crossBucket) throw new Error(crossBucket.error)
      expect(crossBucket.unchanged).toBe(false)
      expect(crossBucket.reusedFiles).toBe(0)
      expect(crossBucket.changedFiles).toBe(1)

      // Missing pack returns { error } instead of throwing
      clearS3PackCache()
      s3.objects.delete(`${otherCfg.prefix}${crossBucket.packKey}`)
      const fresh = createVfs()
      const loadMissing = await loadDeltaFromS3(fresh, otherCfg, crossBucket.manifestKey!)
      expect('error' in loadMissing).toBe(true)
    } finally {
      s3.restore()
    }
  })
})

describe('VFS memory optimization & deduplicated checkpoints', () => {
  it('deduplicates unchanged files across 25 checkpoints (>15x RAM reduction)', () => {
    const vfs = createVfs()
    for (let i = 0; i < 20; i++) {
      vfs.write(`/home/user/proj/file-${i}.ts`, `// file ${i}\n${'const x = 1;\n'.repeat(500)}`)
    }
    const mgr = new VfsCheckpointManager(vfs, { maxCheckpoints: 25 })
    for (let step = 0; step < 25; step++) {
      vfs.write('/home/user/proj/file-0.ts', `// edited step ${step}\n`)
      mgr.save(`step-${step}`, '/home/user/proj')
    }
    const stats = mgr.memoryStats()
    expect(stats.checkpointCount).toBe(25)
    expect(stats.dedupRatio).toBeGreaterThan(15)
    expect(stats.storedBytes).toBeLessThan(stats.logicalBytes / 15)
  })

  it('tracks VFS memory stats and sheds derived cachedBytes on compactMemory()', () => {
    const vfs = createVfs()
    vfs.write('/home/user/big.txt', 'hello world '.repeat(20_000))
    const beforeRead = vfs.memoryStats!()
    expect(beforeRead.cachedBytes).toBe(0)
    // Reading bytes populates derived UTF-8 cache
    expect(vfs.readBytes('/home/user/big.txt')?.byteLength).toBeGreaterThan(200_000)
    const afterRead = vfs.memoryStats!()
    expect(afterRead.cachedBytes).toBeGreaterThan(200_000)
    // compactMemory sheds derived bytes without losing file content
    const freed = vfs.compactMemory!()
    expect(freed).toBeGreaterThan(200_000)
    expect(vfs.memoryStats!().cachedBytes).toBe(0)
    expect(vfs.read('/home/user/big.txt')?.startsWith('hello world')).toBe(true)
  })
})
