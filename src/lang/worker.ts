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

/** Built-in ambient declarations for Cell's zero-install pure-V8 test runners
 * (`vitest`, `vitest/globals`, `node:test`, `node:assert`) so `tsc --noEmit`
 * succeeds cleanly even before `npm install`. */
const BUILTIN_VITEST_DTS = `
declare module 'vitest' {
  export interface Assertion<T = any> {
    toBe(expected: any): void
    toEqual(expected: any): void
    toStrictEqual(expected: any): void
    toContain(expected: any): void
    toMatch(expected: string | RegExp): void
    toThrow(expected?: string | RegExp | Error | (new (...args: any[]) => any)): void
    toBeInstanceOf(expected: new (...args: any[]) => any): void
    toBeNaN(): void
    toBeTruthy(): void
    toBeFalsy(): void
    toBeNull(): void
    toBeUndefined(): void
    toBeDefined(): void
    toBeGreaterThan(n: number): void
    toBeGreaterThanOrEqual(n: number): void
    toBeLessThan(n: number): void
    toBeLessThanOrEqual(n: number): void
    toBeCloseTo(n: number, digits?: number): void
    toHaveLength(n: number): void
    toHaveProperty(key: string, value?: any): void
    toMatchObject(obj: Record<string, any>): void
    toHaveBeenCalled(): void
    toHaveBeenCalledTimes(n: number): void
    toHaveBeenCalledWith(...args: any[]): void
    not: Assertion<T>
    resolves: Assertion<Awaited<T>>
    rejects: Assertion<any>
  }
  export function describe(name: string, fn: () => void): void
  export function it(name: string, fn: () => void | Promise<void>): void
  export function test(name: string, fn: () => void | Promise<void>): void
  export function expect<T = any>(actual: T): Assertion<T>
  export function beforeEach(fn: () => void | Promise<void>): void
  export function afterEach(fn: () => void | Promise<void>): void
  export function beforeAll(fn: () => void | Promise<void>): void
  export function afterAll(fn: () => void | Promise<void>): void
  export const vi: {
    fn<T extends (...args: any[]) => any = (...args: any[]) => any>(impl?: T): T & { mock: { calls: any[][] }; mockReturnValue(v: any): any; mockImplementation(f: any): any; mockReset(): void }
    spyOn(obj: any, method: string): any
    restoreAllMocks(): void
    clearAllMocks(): void
    useFakeTimers(): void
    useRealTimers(): void
    advanceTimersByTime(ms: number): void
  }
}
declare module 'node:test' {
  export function describe(name: string, fn: () => void | Promise<void>): void
  export function it(name: string, fn: () => void | Promise<void>): void
  export function test(name: string, fn: () => void | Promise<void>): void
  export default test
}
declare module 'node:assert' {
  export function ok(value: unknown, message?: string | Error): asserts value
  export function equal(actual: unknown, expected: unknown, message?: string | Error): void
  export function strictEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T
  export function notStrictEqual(actual: unknown, expected: unknown, message?: string | Error): void
  export function deepEqual(actual: unknown, expected: unknown, message?: string | Error): void
  export function deepStrictEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T
  export function throws(fn: () => unknown, error?: RegExp | Function | Error, message?: string): void
  export function rejects(fn: Promise<unknown> | (() => Promise<unknown>), error?: RegExp | Function | Error): Promise<void>
  export function match(str: string, re: RegExp, message?: string): void
  interface AssertFn {
    (value: unknown, message?: string | Error): asserts value
    ok: typeof ok
    equal: typeof equal
    strictEqual: typeof strictEqual
    notStrictEqual: typeof notStrictEqual
    deepEqual: typeof deepEqual
    deepStrictEqual: typeof deepStrictEqual
    throws: typeof throws
    rejects: typeof rejects
    match: typeof match
  }
  const assert: AssertFn
  export default assert
}
declare module 'node:assert/strict' {
  export function ok(value: unknown, message?: string | Error): asserts value
  export function equal(actual: unknown, expected: unknown, message?: string | Error): void
  export function strictEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T
  export function notStrictEqual(actual: unknown, expected: unknown, message?: string | Error): void
  export function deepEqual(actual: unknown, expected: unknown, message?: string | Error): void
  export function deepStrictEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T
  export function throws(fn: () => unknown, error?: RegExp | Function | Error, message?: string): void
  export function rejects(fn: Promise<unknown> | (() => Promise<unknown>), error?: RegExp | Function | Error): Promise<void>
  export function match(str: string, re: RegExp, message?: string): void
  interface StrictAssertFn {
    (value: unknown, message?: string | Error): asserts value
    ok: typeof ok
    equal: typeof equal
    strictEqual: typeof strictEqual
    notStrictEqual: typeof notStrictEqual
    deepEqual: typeof deepEqual
    deepStrictEqual: typeof deepStrictEqual
    throws: typeof throws
    rejects: typeof rejects
    match: typeof match
  }
  const strictAssert: StrictAssertFn
  export default strictAssert
}
`

const BUILTIN_VITEST_GLOBALS_DTS = `
import type { Assertion } from 'vitest'
declare global {
  function describe(name: string, fn: () => void): void
  function it(name: string, fn: () => void | Promise<void>): void
  function test(name: string, fn: () => void | Promise<void>): void
  function expect<T = any>(actual: T): Assertion<T>
  function beforeEach(fn: () => void | Promise<void>): void
  function afterEach(fn: () => void | Promise<void>): void
  function beforeAll(fn: () => void | Promise<void>): void
  function afterAll(fn: () => void | Promise<void>): void
}
export {}
`

function injectBuiltinTypes(files: Map<string, string>, projectDir?: string): void {
  const roots = new Set<string>([PROJECT])
  if (projectDir && projectDir.startsWith(PROJECT)) roots.add(projectDir)
  for (const root of roots) {
    const vitestPkg = `${root}/node_modules/vitest/package.json`
    if (!files.has(vitestPkg)) {
      files.set(vitestPkg, '{"name":"vitest","types":"./index.d.ts","exports":{".":{"types":"./index.d.ts"},"./globals":{"types":"./globals.d.ts"}}}\n')
      files.set(`${root}/node_modules/vitest/index.d.ts`, BUILTIN_VITEST_DTS)
      files.set(`${root}/node_modules/vitest/globals.d.ts`, BUILTIN_VITEST_GLOBALS_DTS)
    }
    const globalsAtTypes = `${root}/node_modules/@types/vitest/globals.d.ts`
    if (!files.has(globalsAtTypes)) {
      files.set(globalsAtTypes, BUILTIN_VITEST_GLOBALS_DTS)
    }
    const globalsAtTypesPkg = `${root}/node_modules/@types/vitest__globals/index.d.ts`
    if (!files.has(globalsAtTypesPkg)) {
      files.set(globalsAtTypesPkg, BUILTIN_VITEST_GLOBALS_DTS)
    }
    const vitePkg = `${root}/node_modules/vite/package.json`
    if (!files.has(vitePkg)) {
      files.set(vitePkg, '{"name":"vite","types":"./index.d.ts"}\n')
      files.set(
        `${root}/node_modules/vite/index.d.ts`,
        `export interface UserConfig { [key: string]: any }\nexport function defineConfig<T = UserConfig>(config: T): T\n`,
      )
    }
  }
}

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
      const projectIdx = runArgs.findIndex((a) => a === '-p' || a === '--project')
      const explicitDir =
        projectIdx !== -1 && runArgs[projectIdx + 1]
          ? runArgs[projectIdx + 1].endsWith('.json')
            ? tsconfigDir(runArgs[projectIdx + 1])
            : runArgs[projectIdx + 1]
          : undefined
      injectBuiltinTypes(files, explicitDir)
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
