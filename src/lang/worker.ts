/// <reference lib="webworker" />
import { tsc } from './tsc-wasm/browser.js'
import type { TsRustDiagnostic } from './types'

const PROJECT = '/project'
const WASM_URL = '/wasm/ts_rust.wasm'

/** Shallowest user tsconfig (node_modules copies don't count). */
function findTsconfig(files: Map<string, string>): { path: string; synthesized: boolean } | null {
  const candidates: string[] = []
  for (const key of files.keys()) {
    if (key.endsWith('/tsconfig.json') && !key.includes('/node_modules/')) {
      candidates.push(key)
    }
  }
  candidates.sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length)
  for (const candidate of candidates) {
    let parsed: Record<string, unknown> = {}
    try {
      parsed = JSON.parse(files.get(candidate)!) as Record<string, unknown>
    } catch {
      continue
    }
    if (parsed.include !== undefined || parsed.files !== undefined || (parsed.compilerOptions !== undefined && parsed.references === undefined)) {
      return { path: candidate, synthesized: false }
    }
  }
  return null
}

function tsconfigDir(path: string): string {
  const dir = path.slice(0, path.lastIndexOf('/'))
  return dir === '' ? '/' : dir
}

const FALLBACK_TSCONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      strict: true,
      noEmit: true,
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      lib: ['ES2022', 'DOM'],
      jsx: 'react-jsx',
      allowJs: true,
      skipLibCheck: true,
    },
    include: ['**/*'],
  },
  null,
  2,
)}\n`

interface SyncFullRequest {
  type: 'sync-full'
  files: Record<string, string>
}

interface SyncDeltaRequest {
  type: 'sync-delta'
  upserts: [string, string][]
  deletes: string[]
}

interface CheckRequest {
  type: 'check'
  id: number
  files?: Record<string, string>
}

interface TscRequest {
  type: 'tsc'
  id: number
  args: string[]
  files?: Record<string, string>
  extraFiles?: Record<string, string>
}

type WorkerRequest = SyncFullRequest | SyncDeltaRequest | CheckRequest | TscRequest

/** Persistent mirror of workspace text files inside the worker — updated incrementally via sync-delta. */
const mirroredFiles = new Map<string, string>()

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data
  if (msg.type === 'sync-full') {
    mirroredFiles.clear()
    for (const [k, v] of Object.entries(msg.files)) mirroredFiles.set(k, v)
    return
  }
  if (msg.type === 'sync-delta') {
    for (let i = 0; i < msg.deletes.length; i++) {
      const del = msg.deletes[i]
      if (!mirroredFiles.delete(del)) {
        const prefix = `${del}/`
        for (const key of [...mirroredFiles.keys()]) {
          if (key.startsWith(prefix)) mirroredFiles.delete(key)
        }
      }
    }
    for (let i = 0; i < msg.upserts.length; i++) {
      mirroredFiles.set(msg.upserts[i][0], msg.upserts[i][1])
    }
    return
  }
  if (msg.type === 'check') {
    const files = msg.files !== undefined ? new Map(Object.entries(msg.files)) : new Map(mirroredFiles)
    const tsconfig = findTsconfig(files)
    if (!tsconfig) {
      files.set(`${PROJECT}/tsconfig.json`, FALLBACK_TSCONFIG)
    }
    const projectDir = tsconfig ? tsconfigDir(tsconfig.path) : PROJECT
    try {
      const result = await tsc(['-p', projectDir], {
        files,
        diagnostics: 'json',
        wasm: WASM_URL,
      })
      const response: { type: 'diagnostics'; id: number; diagnostics: TsRustDiagnostic[] } = {
        type: 'diagnostics',
        id: msg.id,
        diagnostics: result.diagnostics ?? [],
      }
      self.postMessage(response)
    } catch (err) {
      const response: { type: 'error'; id: number; message: string } = {
        type: 'error',
        id: msg.id,
        message: err instanceof Error ? `${err.message}${'stderr' in err ? `: ${(err as Error & { stderr: string }).stderr}` : ''}` : String(err),
      }
      self.postMessage(response)
    }
    return
  }
  if (msg.type === 'tsc') {
    try {
      const files = msg.files !== undefined ? new Map(Object.entries(msg.files)) : new Map(mirroredFiles)
      if (msg.extraFiles !== undefined) {
        for (const [k, v] of Object.entries(msg.extraFiles)) {
          if (!files.has(k)) files.set(k, v)
        }
      }
      let runArgs = msg.args
      if (runArgs.length === 0) {
        const tsconfig = findTsconfig(files)
        if (tsconfig) {
          runArgs = ['-p', tsconfigDir(tsconfig.path)]
        } else {
          files.set(`${PROJECT}/tsconfig.json`, FALLBACK_TSCONFIG)
          runArgs = ['-p', PROJECT]
        }
      }
      const result = await tsc(runArgs, {
        files,
        diagnostics: 'json',
        wasm: WASM_URL,
      })
      self.postMessage({
        type: 'tsc-result',
        id: msg.id,
        exitCode: result.exitCode,
        diagnostics: result.diagnostics ?? [],
        files: [...(result.files ?? new Map<string, string>())] as [string, string][],
      })
    } catch (err) {
      self.postMessage({
        type: 'tsc-error',
        id: msg.id,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }
}
