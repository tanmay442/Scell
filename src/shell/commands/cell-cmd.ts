import { gunzipSync, gzipSync } from 'fflate'
import type { Vfs, VfsFileMap } from '../../vfs/types'
import { looksLikeText } from './git'
import { s3Fetch, type S3Config } from './sigv4'
import { runAgent } from './agent'
import { listSessions, loadSession } from './agent-sessions'
import { loadSkills } from './agent-skills'
import { listMemoryFacts } from './agent-memory'
import { TOOLSET_PRESETS, TOOLSET_MEMBERS } from './agent-toolsets'
import { redactSecrets } from './agent-redact'
import { vfsPath } from '../../vfs/types'
import { isProtectedPath } from '../../vfs/protected-paths'
import { tarFiles, untar } from './untar'
import { syncWorkspaceToS3, loadDeltaFromS3, compactS3Workspace } from '../../vfs/s3-sync'
import type { CommandResult } from './npm'
import type { ShellLike } from './shell-types'
import { platform } from '../../platform'

function platformBusEmit(payload: { dir: string }): void {
  try {
    platform().bus.emit('preview:open', payload)
  } catch {
    // platform not up (unit tests) — the preview command is a no-op then
  }
}

/**
 * `cell` — workspace-level tooling for long agentic sessions:
 *
 *   cell save      tar+gzip the whole VFS and PUT it to S3-compatible storage
 *   cell list      snapshots in the bucket
 *   cell load [n]  restore a snapshot (latest by default) — replaces the VFS
 *   cell status    configuration and workspace summary
 *
 * Storage is configured in ~/.cell/storage.json (endpoint, region, bucket,
 * keys, optional prefix) — Cloudflare R2, MinIO, AWS S3, anything speaking
 * the S3 REST API with CORS enabled for this origin.
 */

const CONFIG_PATH = '/home/user/.cell/storage.json'

function readConfig(vfs: Vfs): { config: S3Config } | { error: string } {
  const raw = vfs.read(CONFIG_PATH)
  if (raw === null) {
    return {
      error: `cell: no storage configured — create ${CONFIG_PATH}:\n{\n  "endpoint": "https://<account>.r2.cloudflarestorage.com",\n  "region": "auto",\n  "bucket": "cell-workspaces",\n  "accessKeyId": "...",\n  "secretAccessKey": "...",\n  "prefix": "cell/"\n}\n`,
    }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<S3Config>
    if (!parsed.endpoint || !parsed.bucket || !parsed.accessKeyId || !parsed.secretAccessKey) {
      return { error: `cell: ${CONFIG_PATH} needs endpoint, bucket, accessKeyId, secretAccessKey\n` }
    }
    return {
      config: {
        endpoint: parsed.endpoint,
        region: parsed.region ?? 'auto',
        bucket: parsed.bucket,
        accessKeyId: parsed.accessKeyId,
        secretAccessKey: parsed.secretAccessKey,
        prefix: parsed.prefix ?? 'cell/',
      },
    }
  } catch {
    return { error: `cell: ${CONFIG_PATH} is not valid JSON\n` }
  }
}

function snapshotName(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `workspace-${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}.tar.gz`
}

function workspaceTar(vfs: Vfs): { bytes: Uint8Array; skipped: number; skippedBytes: number } {
  // P1-6: reinstallable heavies never ship — node_modules and .git bloat
  // snapshots unbounded and restore slower without helping the agent
  const files: { path: string; data: Uint8Array }[] = []
  let skipped = 0
  let skippedBytes = 0
  for (const path of vfs.listAllFiles()) {
    if (path.includes('/node_modules/') || path.includes('/.git/')) {
      skipped++
      skippedBytes += vfs.stat(path)?.size ?? 0
      continue
    }
    const data = vfs.readBytes(path)
    if (data !== null) files.push({ path, data })
  }
  return { bytes: gzipSync(tarFiles(files)), skipped, skippedBytes }
}

function restoreTar(vfs: Vfs, bytes: Uint8Array): { files: number; bytes: number } {
  const entries = untar(bytes, { stripFirstSegment: false })
  const files: VfsFileMap = {}
  for (const entry of entries) {
    if (entry.type && entry.type !== 'file') continue
    // snapshots store root-absolute paths, but never trust the archive:
    // normalize everything in and drop anything that escapes the root
    const path = `/${entry.path.replace(/^\.\//, '').replace(/^\/+/, '')}`
    if (path === '/' || path.includes('/../')) continue
    files[path] = looksLikeText(entry.data) ? new TextDecoder().decode(entry.data) : entry.data
  }
  if (Object.keys(files).length === 0) {
    throw new Error('archive contains no restorable files — workspace left untouched')
  }
  vfs.restore(files)
  let total = 0
  for (const data of Object.values(files)) total += typeof data === 'string' ? data.length : data.byteLength
  return { files: Object.keys(files).length, bytes: total }
}

async function listSnapshots(config: S3Config): Promise<{ names: string[] } | { error: string }> {
  const response = await s3Fetch(config, 'GET', '', { query: { 'list-type': '2', 'max-keys': '100' } })
  if (!response.ok) {
    return { error: `cell: list failed — HTTP ${response.status} ${await safeText(response)}\n(hint: the endpoint must allow CORS for this origin)\n` }
  }
  const xml = await response.text()
  const names: string[] = []
  for (const match of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) names.push(match[1])
  names.sort().reverse()
  return { names }
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 200).replace(/\n/g, ' ')
  } catch {
    return ''
  }
}

export async function cellCommand(vfs: Vfs, args: string[], opts: { cwd: string; shell?: ShellLike; jobShell?: ShellLike; onProgress?: (line: string) => void; protectedCaller?: boolean; approve?: (call: import('./agent-tools').ToolCall) => Promise<boolean> }): Promise<CommandResult> {
  const sub = args[0] ?? 'help'

  if (sub === 'agent') {
    const agentSub = args.length === 2 ? args[1] : undefined
    if (agentSub === 'sessions') {
      const files = listSessions(vfs).slice(0, 30)
      if (files.length === 0) return { stdout: '(no saved sessions)\n', stderr: '', exitCode: 0 }
      const lines = files.map((file) => {
        const id = file.replace(/\.json$/, '')
        const loaded = loadSession(vfs, id)
        if ('error' in loaded) return `- ${id} (unreadable)`
        const s = loaded.session
        const title = redactSecrets((s.title ?? s.prompt.slice(0, 50)).replace(/\s+/g, ' ').trim())
        const usage = s.usage ? ` · ${s.usage.inputTokens + s.usage.outputTokens} tok · ${s.usage.toolCalls} calls` : ''
        return `- ${id} [${s.provider}/${s.model}, ${s.steps} steps${usage}] ${title}`
      })
      return { stdout: `${lines.join('\n')}\n`, stderr: '', exitCode: 0 }
    }
    if (agentSub === 'skills') {
      const { skills, warnings } = loadSkills(vfs, opts.cwd)
      const lines = skills.map((sk) => `- ${sk.name} (${sk.source}): ${sk.description}`)
      for (const w of warnings) lines.push(`warning: ${w}`)
      return { stdout: `${lines.length > 0 ? lines.join('\n') : '(no skills loaded)'}\n`, stderr: '', exitCode: 0 }
    }
    if (agentSub === 'memory') {
      const facts = listMemoryFacts(vfs)
      if (facts.length === 0) return { stdout: '(no durable memories stored)\n', stderr: '', exitCode: 0 }
      const lines = facts.map((f) => `- [${f.id ?? 'mem'}] (${f.category ?? 'fact'}) ${redactSecrets(f.text)}`)
      return { stdout: `${lines.join('\n')}\n`, stderr: '', exitCode: 0 }
    }
    if (agentSub === 'toolsets') {
      const lines: string[] = ['Presets:']
      for (const [name, groups] of Object.entries(TOOLSET_PRESETS)) {
        lines.push(`  ${name.padEnd(10)} ${groups.join(', ')}`)
      }
      lines.push('', 'Groups:')
      for (const [name, tools] of Object.entries(TOOLSET_MEMBERS)) {
        lines.push(`  ${name.padEnd(15)} ${tools.join(', ')}`)
      }
      return { stdout: `${lines.join('\n')}\n`, stderr: '', exitCode: 0 }
    }
    if (!opts.shell) return { stdout: '', stderr: 'cell agent: no shell available in this context\n', exitCode: 1 }
    return runAgent(vfs, args.slice(1), { cwd: opts.cwd, shell: opts.shell, ...(opts.jobShell ? { jobShell: opts.jobShell } : {}), onProgress: opts.onProgress, ...(opts.approve ? { approve: opts.approve } : {}) })
  }

  // protected callers: snapshots, storage status, and S3 listing are
  // human actions; preview stays available for project dirs only
  if (opts.protectedCaller && (sub === 'status' || sub === 'list' || sub === 'ls')) {
    return { stdout: '', stderr: `cell ${sub}: refused from agent shells\n`, exitCode: 1 }
  }

  if (sub === 'preview') {
    const positional = args.slice(1).filter((a) => !a.startsWith('-'))
    const dir = positional[0] !== undefined ? vfsPath.normalize(positional[0].replace(/^~/, '/home/user').startsWith('/') ? positional[0].replace(/^~/, '/home/user') : `${opts.cwd}/${positional[0]}`) : opts.cwd
    if (opts.protectedCaller && isProtectedPath(dir)) {
      return { stdout: '', stderr: 'cell preview: protected paths are not previewable from agent shells\n', exitCode: 1 }
    }
    if (!vfs.isFile(vfsPath.join(dir, 'index.html'))) {
      return { stdout: '', stderr: `cell preview: no index.html in ${dir}\n`, exitCode: 1 }
    }
    const functions = vfs.isDir(`${dir}/api`) ? vfs.readDir(`${dir}/api`).filter((name) => name.endsWith('.js')) : []
    platformBusEmit({ dir })
    return {
      stdout: `preview opened for ${dir.replace(/^\/home\/user/, '~')} — the panel renders index.html live.\n${functions.length > 0 ? `api functions: ${functions.map((name) => `/api/${name.replace(/\.js$/, '')}`).join(', ')} run in the node isolate on every call.\n` : ''}edits reload it automatically (600ms debounce).\n`,
      stderr: '',
      exitCode: 0,
    }
  }

  if (sub === 'status') {
    const configured = readConfig(vfs)
    const paths = vfs.listAllFiles()
    let total = 0
    for (const path of paths) total += vfs.stat(path)?.size ?? 0
    const mem = vfs.memoryStats?.()
    const lines = [
      `workspace: ${paths.length} files, ${(total / 1024).toFixed(1)} KB`,
      ...(mem ? [`memory: text ${(mem.textBytes / 1024).toFixed(1)} KB, binary ${(mem.binaryBytes / 1024).toFixed(1)} KB, cache ${(mem.cachedBytes / 1024).toFixed(1)} KB`] : []),
      `storage: ${'config' in configured ? `${configured.config.bucket} @ ${configured.config.endpoint}` : 'not configured'}`,
      'persistence: IndexedDB (incremental) + S3 content-addressed delta sync (`cell sync` / `cell compact`)',
    ]
    return { stdout: `${lines.join('\n')}\n`, stderr: '', exitCode: 0 }
  }

  if ((sub === 'save' || sub === 'push' || sub === 'sync' || sub === 'compact' || sub === 'load' || sub === 'pull' || sub === 'restore') && opts.protectedCaller) {
    return { stdout: '', stderr: 'cell: save/load/sync are refused from agent shells — snapshots are a human action\n', exitCode: 1 }
  }

  if (sub === 'sync' || (sub === 'save' && args.includes('--delta'))) {
    const configured = readConfig(vfs)
    if ('error' in configured) return { stdout: '', stderr: configured.error, exitCode: 1 }
    const res = await syncWorkspaceToS3(vfs, configured.config)
    if ('error' in res) return { stdout: '', stderr: `cell sync: ${res.error}\n`, exitCode: 1 }
    if (res.unchanged) {
      return { stdout: `already up to date — 0 S3 PUTs, 0 B transferred (${res.reusedFiles} files unchanged, ${res.packCount} packs)\n`, stderr: '', exitCode: 0 }
    }
    const hint = res.packCount > 10 ? ' (tip: run `cell compact` to squash packs & prune old objects)' : ''
    return {
      stdout: `synced ${res.manifestKey} (${(res.uploadedBytes / 1024).toFixed(1)} KB across ${res.putCount} PUT${res.putCount === 1 ? '' : 's'}, ${res.changedFiles} changed, ${res.reusedFiles} reused, ${res.deletedFiles} deleted, ${res.bandwidthSavedPct}% bandwidth saved)${hint}\n`,
      stderr: '',
      exitCode: 0,
    }
  }

  if (sub === 'compact') {
    const configured = readConfig(vfs)
    if ('error' in configured) return { stdout: '', stderr: configured.error, exitCode: 1 }
    const res = await compactS3Workspace(vfs, configured.config)
    if ('error' in res) return { stdout: '', stderr: `cell compact: ${res.error}\n`, exitCode: 1 }
    return {
      stdout: `compacted ${res.files} files into ${res.packKey} (${(res.packedBytes / 1024).toFixed(1)} KB); pruned ${res.deletedObjects} obsolete S3 objects\n`,
      stderr: '',
      exitCode: 0,
    }
  }

  if (sub === 'save' || sub === 'push') {
    const configured = readConfig(vfs)
    if ('error' in configured) return { stdout: '', stderr: configured.error, exitCode: 1 }
    const name = snapshotName()
    const { bytes: body, skipped } = workspaceTar(vfs)
    const response = await s3Fetch(configured.config, 'PUT', name, {
      body,
      contentType: 'application/gzip',
    })
    if (!response.ok) {
      return {
        stdout: '',
        stderr: `cell: save failed — HTTP ${response.status} ${await safeText(response)}\n(hint: the endpoint must allow CORS PUT for this origin)\n`,
        exitCode: 1,
      }
    }
    const skippedNote = skipped > 0 ? ` (excluded ${skipped} node_modules/.git files — reinstall with npm install)` : ''
    return { stdout: `saved ${name} (${(body.byteLength / 1024).toFixed(1)} KB) to ${configured.config.bucket}${skippedNote}\n`, stderr: '', exitCode: 0 }
  }

  if (sub === 'list' || sub === 'ls') {
    const configured = readConfig(vfs)
    if ('error' in configured) return { stdout: '', stderr: configured.error, exitCode: 1 }
    const listed = await listSnapshots(configured.config)
    if ('error' in listed) return { stdout: '', stderr: listed.error, exitCode: 1 }
    if (listed.names.length === 0) return { stdout: 'no snapshots yet — run `cell save`\n', stderr: '', exitCode: 0 }
    return { stdout: `${listed.names.map((name, i) => `${listed.names.length - i}. ${name}`).join('\n')}\n`, stderr: '', exitCode: 0 }
  }

  if (sub === 'load' || sub === 'pull' || sub === 'restore') {
    const configured = readConfig(vfs)
    if ('error' in configured) return { stdout: '', stderr: configured.error, exitCode: 1 }
    const listed = await listSnapshots(configured.config)
    if ('error' in listed) return { stdout: '', stderr: listed.error, exitCode: 1 }
    if (listed.names.length === 0) {
      return { stdout: '', stderr: 'cell: no snapshots to load — run `cell save` first\n', exitCode: 1 }
    }
    const index = args[1] !== undefined ? parseInt(args[1], 10) : 1
    const name = Number.isFinite(index) && index >= 1 && index <= listed.names.length
      ? listed.names[index - 1]
      : args[1]
    if (!name || !listed.names.includes(name)) {
      return { stdout: '', stderr: `cell: no such snapshot — run \`cell list\` (${listed.names.length} available)\n`, exitCode: 1 }
    }
    if (name.endsWith('.json.gz') && name.includes('manifests/')) {
      const loaded = await loadDeltaFromS3(vfs, configured.config, name)
      if ('error' in loaded) return { stdout: '', stderr: `cell: load failed: ${loaded.error}\n`, exitCode: 1 }
      return {
        stdout: `restored ${loaded.manifestKey} — ${loaded.files} files (${(loaded.bytes / 1024).toFixed(1)} KB; ${loaded.packsFetched} packs fetched, ${loaded.packsFromCache} cached, ${(loaded.downloadedBytes / 1024).toFixed(1)} KB downloaded).\n`,
        stderr: '',
        exitCode: 0,
      }
    }
    const response = await s3Fetch(configured.config, 'GET', name)
    if (!response.ok) {
      return { stdout: '', stderr: `cell: load failed — HTTP ${response.status}\n`, exitCode: 1 }
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    let restored: { files: number; bytes: number }
    try {
      restored = restoreTar(vfs, gunzipSync(bytes))
    } catch (err) {
      return { stdout: '', stderr: `cell: snapshot is corrupt: ${err instanceof Error ? err.message : String(err)}\n`, exitCode: 1 }
    }
    return {
      stdout: `restored ${name} — ${restored.files} files (${(restored.bytes / 1024).toFixed(1)} KB). Reload advised: everything is live in the tree.\n`,
      stderr: '',
      exitCode: 0,
    }
  }

  return {
    stdout:
      'usage: cell <command>\n\npreview run the app right here: cell preview [dir] — static + Vercel-style api/\nagent   run the headless AI agent: cell agent "task" [--steps N] [--resume <id>] [--toolsets a,b] [--context-window N] [--thinking level] [--model id] [--json]\n        inspect: cell agent sessions | skills | memory | toolsets\nsave    snapshot the whole workspace to object storage (tar.gz, SigV4 PUT)\nlist    snapshots in the bucket\nload    restore a snapshot: `cell load` (latest) or `cell load 3`\nstatus  configuration and workspace summary\n\nagent config: ~/.cell/agent.json — hooks: ~/.cell/hooks.json — storage: ~/.cell/storage.json — env keys: ~/.cell/env.json\n',
    stderr: '',
    exitCode: sub === 'help' ? 0 : 1,
  }
}
