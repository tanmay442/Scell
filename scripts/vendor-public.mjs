#!/usr/bin/env node
/**
 * postinstall: materialize the gitignored browser-vendor tree from the
 * versioned npm packages, so every fresh clone can serve the preview's
 * offline fallbacks without committing megabytes:
 *
 *   public/vendor/pyodide/ <- node_modules/pyodide/{mjs,js,wasm,lock,stdlib}
 *
 * (The tailwind browser runtime needs no copy: document.ts imports it via
 * `@tailwindcss/browser?url`, which vite serves and bundles directly.)
 * Idempotent — reruns overwrite. Fails loudly when the npm layout changes.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'node_modules', 'pyodide', 'package.json'), 'utf8'))
console.log(`vendor-public: pyodide v${pkg.version}`)

const asmFile = existsSync(join(root, 'node_modules', 'pyodide', 'pyodide.asm.mjs'))
  ? 'pyodide.asm.mjs'
  : 'pyodide.asm.js'

const files = [
  'pyodide.mjs',
  'pyodide.js',
  asmFile,
  'pyodide.asm.wasm',
  'pyodide-lock.json',
  'python_stdlib.zip',
]
const dest = join(root, 'public', 'vendor', 'pyodide')
mkdirSync(dest, { recursive: true })
for (const file of files) {
  const src = join(root, 'node_modules', 'pyodide', file)
  if (!existsSync(src)) {
    console.error(`vendor-public: missing ${src} — pyodide npm layout changed, update scripts/vendor-public.mjs`)
    process.exit(1)
  }
  cpSync(src, join(dest, file))
  console.log(`vendor-public: ${file}`)
}

// Pure-Python wheels, pinned bytes served same-origin (offline-capable,
// deterministic, no index trust). PINNED HERE AND in src/python/runner.ts
// (VENDOR_WHEELS + VENDOR_WHEEL_HASHES) — check-isolate-pure.sh fails the
// build when filename or sha256 differ. Verified on download AND on
// every cached hit: a poisoned wheel is silent code execution otherwise.
const wheelsDir = join(root, 'public', 'vendor', 'wheels')
mkdirSync(wheelsDir, { recursive: true })
const wheels = [
  {
    file: 'pypdf-7.4.2-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/22/9e/d1dfa9f3fe72390050fff365c34137aab93f9d46771046fdd33ba0281ada/pypdf-7.4.2-py3-none-any.whl',
    sha256: '50c057d2928b337757944aff50d9da4f72666381f9f94f3684f490f1380bd3f7',
  },
  {
    file: 'fpdf2-2.9.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/2f/b0/f0e770163d0e635c81e8ba117686e31c6b172715e1185ff00ea2eb0b2f3d/fpdf2-2.9.0-py3-none-any.whl',
    sha256: 'e57f9eb183a61bbfc1a16ccb3eb68654f9ef3de0d9a78e37015a0df2eb29ab89',
  },
  {
    file: 'reportlab-5.2.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/41/aa/4816e6962bf88ec5c73185a5bd2b5185cfe76c1768c26ab2977e46950064/reportlab-5.2.0-py3-none-any.whl',
    sha256: 'f4a845887546f3df3fe67b5efc48742daa3bf5540a756921e1e3253f0cd70629',
  },
  {
    file: 'pdfminer_six-20260107-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/20/8b/28c4eaec9d6b036a52cb44720408f26b1a143ca9bce76cc19e8f5de00ab4/pdfminer_six-20260107-py3-none-any.whl',
    sha256: '366585ba97e80dffa8f00cebe303d2f381884d8637af4ce422f1df3ef38111a9',
  },
  {
    file: 'pdfplumber-0.11.11-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/25/27/0b40cb094fe566445fef76ff5c458b63031baf17c246b40b116d472ce2ac/pdfplumber-0.11.11-py3-none-any.whl',
    sha256: '81fd7c493ac69a0645a68da49320e4e2cace05d99824439accc7b5b3d955f3bc',
  },
  {
    file: 'et_xmlfile-2.0.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/c1/8b/5fe2cc11fee489817272089c4203e679c63b570a5aaeb18d852ae3cbba6a/et_xmlfile-2.0.0-py3-none-any.whl',
    sha256: '7a91720bc756843502c3b7504c77b8fe44217c85c537d85037f0f536151b2caa',
  },
  {
    file: 'openpyxl-3.1.5-py2.py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/c0/da/977ded879c29cbd04de313843e76868e6e13408a94ed6b987245dc7c8506/openpyxl-3.1.5-py2.py3-none-any.whl',
    sha256: '5282c12b107bffeef825f4617dc029afaf41d0ea60823bbb665ef3079dc79de2',
  },
  {
    file: 'xlsxwriter-3.3.7-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/ec/ae/fff452ce6310e87e8b94ea9b941123320b0b1567367466afab7c9ef8d60c/xlsxwriter-3.3.7-py3-none-any.whl',
    sha256: '84de3a3305e003b4d5a8dfaa48af9b62dc0f3c8a216bda967d032e9e6ec738ae',
  },
  {
    file: 'python_docx-1.2.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/d0/00/1e03a4989fa5795da308cd774f05b704ace555a70f9bf9d3be057b680bcf/python_docx-1.2.0-py3-none-any.whl',
    sha256: '3fd478f3250fbbbfd3b94fe1e985955737c145627498896a8a6bf81f4baf66c7',
  },
  {
    file: 'python_pptx-1.0.2-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/d9/4f/00be2196329ebbff56ce564aa94efb0fbc828d00de250b1980de1a34ab49/python_pptx-1.0.2-py3-none-any.whl',
    sha256: '160838e0b8565a8b1f67947675886e9fea18aa5e795db7ae531606d68e785cba',
  },
  {
    file: 'seaborn-0.13.2-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/83/11/00d3c3dfc25ad54e731d91449895a79e4bf2384dc3ac01809010ba88f6d5/seaborn-0.13.2-py3-none-any.whl',
    sha256: '636f8336facf092165e27924f223d3c62ca560b1f2bb5dff7ab7fad265361987',
  },
  {
    file: 'tabulate-0.10.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/99/55/db07de81b5c630da5cbf5c7df646580ca26dfaefa593667fc6f2fe016d2e/tabulate-0.10.0-py3-none-any.whl',
    sha256: 'f0b0622e567335c8fabaaa659f1b33bcb6ddfe2e496071b743aa113f8774f2d3',
  },
  {
    file: 'markdown-3.11.5-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/90/c6/a60b9c563fac91489ec9c90b325ae2c375716dc84b84702bfad71c35d85a/markdown-3.11.5-py3-none-any.whl',
    sha256: '4bf779938bcae68e41a4dafe94d1162e15ceb29ef2812d2507642c82bc608151',
  },
  {
    file: 'qrcode-8.3.1-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/cb/3b/1d8a6af6db744ba52478a23957c081691a16276bd81543abf99635b64ad1/qrcode-8.3.1-py3-none-any.whl',
    sha256: '2676ce398e63997f1b56398940dd7371188de4953c6443f42f4d039f17a0f905',
  },
  {
    file: 'svgwrite-1.4.3-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/84/15/640e399579024a6875918839454025bb1d5f850bb70d96a11eabb644d11c/svgwrite-1.4.3-py3-none-any.whl',
    sha256: 'bb6b2b5450f1edbfa597d924f9ac2dd099e625562e492021d7dd614f65f8a22d',
  },
  {
    file: 'defusedxml-0.7.1-py2.py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/07/6c/aa3f2f849e01cb6a001cd8554a88d4c77c5c1a31c95bdf1cf9301e6d9ef4/defusedxml-0.7.1-py2.py3-none-any.whl',
    sha256: 'a352e7e428770286cc899e2542b6cdaedb2b4953ff269a210103ec58f6198a61',
  },
  {
    file: 'python_dotenv-1.2.5-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/d8/a4/fcf237989bf55cbec89815d0520bc804748ff216537b905b8bc1efa902b6/python_dotenv-1.2.5-py3-none-any.whl',
    sha256: '073c49d7fb901a4825ab4a42bb8c4b18e1a13b7b920344888a6f40dc1f9ae300',
  },
]
for (const { file, url, sha256 } of wheels) {
  const dest = join(wheelsDir, file)
  if (existsSync(dest)) {
    const cached = readFileSync(dest)
    const digest = createHash('sha256').update(cached).digest('hex')
    if (digest === sha256) {
      console.log(`vendor-public: wheels/${file} (cached, hash verified)`)
      continue
    }
    console.error(`vendor-public: wheels/${file} cached hash MISMATCH (got ${digest}) — re-downloading`)
  }
  const res = await fetch(url)
  if (!res.ok) {
    console.error(`vendor-public: wheel fetch failed: ${url} HTTP ${res.status}`)
    process.exit(1)
  }
  const bytes = Buffer.from(await res.arrayBuffer())
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== sha256) {
    console.error(`vendor-public: wheels/${file} hash MISMATCH (got ${digest}) — refusing to write`)
    process.exit(1)
  }
  writeFileSync(dest, bytes)
  console.log(`vendor-public: wheels/${file} (hash verified)`)
}
