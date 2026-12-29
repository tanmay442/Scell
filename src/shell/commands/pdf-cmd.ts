import type { Vfs } from '../../vfs/types'
import { vfsPath } from '../../vfs/types'
import type { CommandResult } from './npm'

/**
 * Pure-V8 PDF inspection and PDF-to-image rasterization commands:
 * - `pdfinfo <file.pdf>` — prints page count, page size, metadata, PDF version.
 * - `pdftoppm [-png|-jpeg] [-r dpi] [-f first] [-l last] [-singlefile] <file.pdf> <prefix>`
 *   — renders PDF pages purely in V8 using Mozilla pdfjs-dist + Canvas2D into
 *   VFS PNG/JPEG image files. Zero native binaries or host processes.
 */

let pdfjsReady: Promise<typeof import('pdfjs-dist')> | null = null

async function loadPdfJs(): Promise<typeof import('pdfjs-dist')> {
  if (pdfjsReady === null) {
    pdfjsReady = (async () => {
      const pdfjs = await import('pdfjs-dist')
      if (pdfjs.GlobalWorkerOptions && !pdfjs.GlobalWorkerOptions.workerSrc) {
        try {
          pdfjs.GlobalWorkerOptions.workerSrc = new URL(
            'pdfjs-dist/build/pdf.worker.min.mjs',
            import.meta.url,
          ).href
        } catch {
          // fallback: pdfjs runs on main thread if worker URL cannot resolve
        }
      }
      return pdfjs
    })()
  }
  return pdfjsReady
}

function resolveVfsPath(p: string, cwd: string): string {
  return p.startsWith('/') ? vfsPath.normalize(p) : vfsPath.normalize(`${cwd}/${p}`)
}

async function renderPageToBytes(
  page: {
    getViewport(opts: { scale: number }): { width: number; height: number }
    render(params: Record<string, unknown>): { promise: Promise<void> }
  },
  scale: number,
  mime: 'image/png' | 'image/jpeg',
): Promise<Uint8Array> {
  const viewport = page.getViewport({ scale })
  const width = Math.max(1, Math.round(viewport.width))
  const height = Math.max(1, Math.round(viewport.height))

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not initialize 2D rendering context')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    await page.render({ canvasContext: ctx, viewport, canvas }).promise
    const blob = await canvas.convertToBlob({ type: mime, quality: mime === 'image/jpeg' ? 0.92 : undefined })
    return new Uint8Array(await blob.arrayBuffer())
  }

  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not initialize 2D rendering context')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    await page.render({ canvasContext: ctx, viewport, canvas }).promise
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('canvas.toBlob failed'))),
        mime,
        mime === 'image/jpeg' ? 0.92 : undefined,
      )
    })
    return new Uint8Array(await blob.arrayBuffer())
  }

  throw new Error('2D canvas rendering is unavailable in this headless runtime')
}

export async function pdfInfoCommand(vfs: Vfs, args: string[], opts: { cwd: string }): Promise<CommandResult> {
  const target = args.find((a) => !a.startsWith('-'))
  if (!target) {
    return { stdout: '', stderr: 'Usage: pdfinfo <PDF-file>\n', exitCode: 1 }
  }
  const abs = resolveVfsPath(target, opts.cwd)
  const bytes = vfs.readBytes(abs)
  if (!bytes) {
    return { stdout: '', stderr: `I/O Error: Couldn't open file '${target}': No such file or directory.\n`, exitCode: 1 }
  }
  try {
    const pdfjs = await loadPdfJs()
    const loadingTask = pdfjs.getDocument({ data: bytes.slice(), useWorkerFetch: false })
    const doc = await loadingTask.promise
    try {
      const meta = (await doc.getMetadata().catch(() => null)) as { info?: Record<string, unknown> } | null
      const info = meta?.info ?? {}
      const page1 = await doc.getPage(1)
      const vp = page1.getViewport({ scale: 1 })
      const lines: string[] = []
      if (info.Title) lines.push(`Title:           ${String(info.Title)}`)
      if (info.Subject) lines.push(`Subject:         ${String(info.Subject)}`)
      if (info.Author) lines.push(`Author:          ${String(info.Author)}`)
      if (info.Creator) lines.push(`Creator:         ${String(info.Creator)}`)
      if (info.Producer) lines.push(`Producer:        ${String(info.Producer)}`)
      lines.push(`Pages:           ${doc.numPages}`)
      lines.push(`Page size:       ${Math.round(vp.width * 100) / 100} x ${Math.round(vp.height * 100) / 100} pts`)
      lines.push(`File size:       ${bytes.byteLength} bytes`)
      lines.push(`PDF version:     ${String(info.PDFFormatVersion ?? '1.4')}`)
      return { stdout: `${lines.join('\n')}\n`, stderr: '', exitCode: 0 }
    } finally {
      await loadingTask.destroy()
    }
  } catch (err) {
    return {
      stdout: '',
      stderr: `Syntax Error: ${err instanceof Error ? err.message : String(err)}\n`,
      exitCode: 1,
    }
  }
}

export async function pdfToPpmCommand(vfs: Vfs, args: string[], opts: { cwd: string }): Promise<CommandResult> {
  if (args.includes('-v') || args.includes('--version')) {
    return { stdout: 'pdftoppm version 24.02.0\nCopyright 2005-2024 The Poppler Developers\n', stderr: '', exitCode: 0 }
  }
  let format: 'png' | 'jpeg' = 'png'
  let dpi = 150
  let firstPage = 1
  let lastPage = Number.POSITIVE_INFINITY
  let singleFile = false
  const positional: string[] = []

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-png') format = 'png'
    else if (a === '-jpeg' || a === '-jpg') format = 'jpeg'
    else if (a === '-singlefile') singleFile = true
    else if (a === '-r' || a === '-rx' || a === '-ry') {
      const n = parseFloat(args[++i] ?? '')
      if (Number.isFinite(n) && n >= 18 && n <= 600) dpi = n
    } else if (a === '-f') {
      const n = parseInt(args[++i] ?? '', 10)
      if (Number.isFinite(n) && n >= 1) firstPage = n
    } else if (a === '-l') {
      const n = parseInt(args[++i] ?? '', 10)
      if (Number.isFinite(n) && n >= 1) lastPage = n
    } else if (a === '-scale-to' || a === '-scale-to-x' || a === '-scale-to-y') {
      i++ // accept gracefully
    } else if (a.startsWith('-')) {
      return { stdout: '', stderr: `pdftoppm: unsupported option '${a}'\n`, exitCode: 1 }
    } else {
      positional.push(a)
    }
  }

  if (positional.length < 2) {
    return {
      stdout: '',
      stderr: 'Usage: pdftoppm [-png|-jpeg] [-r dpi] [-f first] [-l last] [-singlefile] <PDF-file> <image-root>\n',
      exitCode: 1,
    }
  }

  const pdfAbs = resolveVfsPath(positional[0], opts.cwd)
  const prefixAbs = resolveVfsPath(positional[1], opts.cwd)
  const bytes = vfs.readBytes(pdfAbs)
  if (!bytes) {
    return { stdout: '', stderr: `I/O Error: Couldn't open file '${positional[0]}': No such file or directory.\n`, exitCode: 1 }
  }

  try {
    const pdfjs = await loadPdfJs()
    const loadingTask = pdfjs.getDocument({ data: bytes.slice(), useWorkerFetch: false })
    const doc = await loadingTask.promise
    try {
      const total = doc.numPages
      const from = Math.max(1, Math.min(firstPage, total))
      const to = singleFile ? from : Math.max(from, Math.min(lastPage, total))
      const padWidth = String(total).length
      const scale = dpi / 72
      const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png'
      const ext = format === 'jpeg' ? 'jpg' : 'png'

      for (let p = from; p <= to; p++) {
        const page = await doc.getPage(p)
        const imgBytes = await renderPageToBytes(page as never, scale, mime)
        const outPath = singleFile
          ? `${prefixAbs}.${ext}`
          : `${prefixAbs}-${String(p).padStart(padWidth, '0')}.${ext}`
        vfs.writeBytes(outPath, imgBytes)
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    } finally {
      await loadingTask.destroy()
    }
  } catch (err) {
    return {
      stdout: '',
      stderr: `pdftoppm error: ${err instanceof Error ? err.message : String(err)}\n`,
      exitCode: 1,
    }
  }
}
