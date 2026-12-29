/**
 * Built-in project templates for `npm init <name>` / `cell new <name>`.
 * Custom templates that are not built in are fetched as `create-<name>`
 * npm packages and executed through the node runtime (non-interactive).
 */

export interface Template {
  description: string
  files: (projectName: string) => Record<string, string>
}

export const TEMPLATES: Record<string, Template> = {
  'node-app': {
    description: 'Plain Node.js app (CommonJS) with a script and a test',
    files: (name) => ({
      '/package.json': `${JSON.stringify(
        {
          name,
          version: '1.0.0',
          main: 'index.js',
          scripts: {
            start: 'node index.js',
            test: 'node test.js',
          },
          license: 'MIT',
        },
        null,
        2,
      )}\n`,
      '/index.js': `const { greet } = require('./lib/greet')\n\nconsole.log(greet('Cell'))\n`,
      '/lib/greet.js': `function greet(name) {\n  return \`Hello, \${name}! Running on the Cell V8 isolate.\`\n}\n\nmodule.exports = { greet }\n`,
      '/test.js': `const { greet } = require('./lib/greet')\n\nif (!greet('x').includes('Hello')) {\n  console.error('greet is broken')\n  process.exit(1)\n}\nconsole.log('all tests passed')\n`,
      '/.gitignore': 'node_modules/\n',
    }),
  },
  'ts-app': {
    description: 'TypeScript app typechecked live by ts-rust in WASM',
    files: (name) => ({
      '/package.json': `${JSON.stringify(
        {
          name,
          version: '1.0.0',
          scripts: {
            start: 'node src/index.ts',
            test: 'echo "no tests yet"',
          },
          devDependencies: {},
          license: 'MIT',
        },
        null,
        2,
      )}\n`,
      '/tsconfig.json': `{
  "compilerOptions": {
    "strict": true,
    "noEmit": false,
    "target": "ES2022",
    "module": "CommonJS",
    "moduleResolution": "node",
    "esModuleInterop": true,
    "skipLibCheck": true,
    "lib": ["ES2022"]
  },
  "include": ["src"]
}
`,
      '/src/index.ts': `import { sum } from './math'\n\nconst numbers = [1, 2, 3, 4]\n\nconsole.log('sum of', numbers.join(', '), 'is', sum(numbers))\n`,
      '/src/math.ts': `export function sum(values: number[]): number {\n  return values.reduce((a, b) => a + b, 0)\n}\n`,
      '/.gitignore': 'node_modules/\n',
    }),
  },
  'web-ts': {
    description: 'Zero-dependency TypeScript + Tailwind web app with /api routes, unit tests, and vite build',
    files: (name) => ({
      '/package.json': `${JSON.stringify(
        {
          name,
          private: true,
          version: '0.1.0',
          type: 'module',
          scripts: {
            dev: 'vite dev',
            build: 'vite build',
            typecheck: 'tsc --noEmit',
            test: 'vitest run',
          },
          license: 'MIT',
        },
        null,
        2,
      )}\n`,
      '/tsconfig.json': `${JSON.stringify(
        {
          compilerOptions: {
            strict: true,
            noEmit: true,
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            lib: ['ES2022', 'DOM', 'DOM.Iterable'],
            skipLibCheck: true,
          },
          include: ['src', 'api'],
        },
        null,
        2,
      )}\n`,
      '/index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name}</title>
  </head>
  <body class="bg-slate-950 text-slate-100 min-h-screen antialiased">
    <div id="app"></div>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`,
      '/src/styles.css': `@import "tailwindcss";\n`,
      '/src/counter.ts': `export interface CounterState {\n  count: number\n  step: number\n}\n\nexport function increment(state: CounterState): CounterState {\n  return { ...state, count: state.count + state.step }\n}\n\nexport function formatCount(count: number): string {\n  return \`Count: \${count}\`\n}\n`,
      '/src/main.ts': `import './styles.css'\nimport { increment, formatCount, type CounterState } from './counter'\n\nlet state: CounterState = { count: 0, step: 1 }\nconst root = document.getElementById('app')\nif (root) {\n  const render = () => {\n    root.innerHTML = \`<main class="max-w-xl mx-auto p-8 space-y-4"><h1 class="text-3xl font-bold">${name}</h1><p id="count" class="text-lg text-emerald-400">\${formatCount(state.count)}</p><button id="inc" class="px-4 py-2 rounded bg-emerald-600 hover:bg-emerald-500">Increment</button></main>\`\n    root.querySelector('#inc')?.addEventListener('click', () => {\n      state = increment(state)\n      render()\n    })\n  }\n  render()\n}\n`,
      '/src/counter.test.ts': `import { describe, expect, it } from 'vitest'\nimport { increment, formatCount } from './counter'\n\ndescribe('counter', () => {\n  it('increments by step', () => {\n    expect(increment({ count: 2, step: 3 })).toEqual({ count: 5, step: 3 })\n  })\n  it('formats count', () => {\n    expect(formatCount(7)).toBe('Count: 7')\n  })\n})\n`,
      '/api/health.ts': `export default function handler(req: { method: string }, res: { status: (c: number) => { json: (v: unknown) => void } }) {\n  res.status(200).json({ ok: true, app: ${JSON.stringify(name)}, method: req.method })\n}\n`,
      '/.gitignore': 'node_modules/\ndist/\n',
    }),
  },
  'react-ts': {
    description: 'React + TypeScript + Tailwind + CSS Modules + /api routes web application',
    files: (name) => ({
      '/package.json': `${JSON.stringify(
        {
          name,
          private: true,
          version: '0.1.0',
          type: 'module',
          scripts: {
            dev: 'vite dev',
            build: 'vite build',
            typecheck: 'tsc --noEmit',
            test: 'vitest run',
          },
          dependencies: {
            react: '^19.0.0',
            'react-dom': '^19.0.0',
          },
          license: 'MIT',
        },
        null,
        2,
      )}\n`,
      '/tsconfig.json': `${JSON.stringify(
        {
          compilerOptions: {
            strict: true,
            noEmit: true,
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            jsx: 'react-jsx',
            lib: ['ES2022', 'DOM', 'DOM.Iterable'],
            paths: { '@/*': ['./src/*'] },
            skipLibCheck: true,
          },
          include: ['src', 'api'],
        },
        null,
        2,
      )}\n`,
      '/index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name}</title>
  </head>
  <body class="bg-slate-950 text-slate-100">
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`,
      '/src/index.css': `@import "tailwindcss";\n`,
      '/src/App.module.css': `.badge { padding: 0.25rem 0.75rem; border-radius: 9999px; font-weight: 600; }\n`,
      '/src/App.tsx': `import { useState } from 'react'\nimport styles from './App.module.css'\n\nexport function App() {\n  const [count, setCount] = useState(0)\n  return (\n    <main className="max-w-2xl mx-auto p-8 space-y-4">\n      <h1 className="text-3xl font-bold">${name}</h1>\n      <span className={styles.badge}>Count: {count}</span>\n      <div>\n        <button className="px-4 py-2 rounded bg-emerald-600" onClick={() => setCount((c) => c + 1)}>Increment</button>\n      </div>\n    </main>\n  )\n}\n`,
      '/src/main.tsx': `import { createRoot } from 'react-dom/client'\nimport './index.css'\nimport { App } from './App'\n\ncreateRoot(document.getElementById('root')!).render(<App />)\n`,
      '/api/hello.ts': `export default function handler(req: { query: Record<string, string> }, res: { status: (c: number) => { json: (v: unknown) => void } }) {\n  res.status(200).json({ greeting: \`Hello, \${req.query.name || 'world'}!\` })\n}\n`,
      '/.gitignore': 'node_modules/\ndist/\n',
    }),
  },
  'api-ts': {
    description: 'TypeScript serverless REST API routes with dynamic params and unit tests',
    files: (name) => ({
      '/package.json': `${JSON.stringify(
        {
          name,
          private: true,
          version: '0.1.0',
          scripts: {
            typecheck: 'tsc --noEmit',
            test: 'vitest run',
          },
          license: 'MIT',
        },
        null,
        2,
      )}\n`,
      '/tsconfig.json': `${JSON.stringify(
        {
          compilerOptions: {
            strict: true,
            noEmit: true,
            target: 'ES2022',
            module: 'CommonJS',
            moduleResolution: 'node',
            esModuleInterop: true,
            skipLibCheck: true,
            lib: ['ES2022'],
          },
          include: ['src', 'api'],
        },
        null,
        2,
      )}\n`,
      '/src/math.ts': `export function clamp(n: number, min: number, max: number): number {\n  return Math.max(min, Math.min(max, n))\n}\n`,
      '/src/math.test.ts': `import { describe, expect, it } from 'vitest'\nimport { clamp } from './math'\n\ndescribe('clamp', () => {\n  it('clamps values to range', () => {\n    expect(clamp(15, 0, 10)).toBe(10)\n    expect(clamp(-5, 0, 10)).toBe(0)\n    expect(clamp(5, 0, 10)).toBe(5)\n  })\n})\n`,
      '/api/items/[id].ts': `export default function handler(req: { params: { id: string } }, res: { status: (c: number) => { json: (v: unknown) => void } }) {\n  res.status(200).json({ id: req.params.id, service: ${JSON.stringify(name)} })\n}\n`,
      '/.gitignore': 'node_modules/\ndist/\n',
    }),
  },
}

export function templateNames(): string[] {
  return Object.keys(TEMPLATES)
}
