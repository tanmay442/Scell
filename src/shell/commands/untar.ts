/**
 * Minimal POSIX tar reader & writer for npm tarballs and whole-workspace
 * snapshots: regular files, directories and pax extended headers (for long
 * paths). Everything else (hardlinks, symlinks, devices) is skipped.
 */

export interface TarEntry {
  path: string
  data: Uint8Array
  mode: number
  type: 'file' | 'dir'
}

const latin1Decoder = new TextDecoder('latin1')

function readString(block: Uint8Array, offset: number, length: number): string {
  const limit = offset + length
  let end = offset
  while (end < limit && block[end] !== 0) end++
  const n = end - offset
  if (n === 0) return ''
  // Fast inline ASCII decode avoids TextDecoder C++ boundary overhead for short header fields
  if (n <= 100) {
    let out = ''
    for (let i = offset; i < end; i++) out += String.fromCharCode(block[i])
    return out
  }
  return latin1Decoder.decode(block.subarray(offset, end))
}

function readOctal(block: Uint8Array, offset: number, length: number): number {
  const first = block[offset]
  // GNU base-256 encoding for huge values: high bit of first byte set
  if (first & 0x80) {
    let value = 0
    for (let i = offset + 1; i < offset + length; i++) {
      if (block[i] === 0) break
      value = value * 256 + block[i]
    }
    return value
  }
  let value = 0
  const limit = offset + length
  for (let i = offset; i < limit; i++) {
    const c = block[i]
    if (c === 0) break
    if (c >= 48 && c <= 55) value = value * 8 + (c - 48)
  }
  return value
}

function isZeroBlock(buffer: Uint8Array, offset: number): boolean {
  // Fast O(1) reject: 99.9% of headers start with a non-zero filename byte
  if (buffer[offset] !== 0) return false
  for (let i = offset + 1; i < offset + 512; i++) {
    if (buffer[i] !== 0) return false
  }
  return true
}

export function untar(buffer: Uint8Array, options?: { stripFirstSegment?: boolean }): TarEntry[] {
  const entries: TarEntry[] = []
  const stripFirst = options?.stripFirstSegment === true
  let offset = 0
  let paxPath: string | null = null

  while (offset + 512 <= buffer.length) {
    if (isZeroBlock(buffer, offset)) break // end-of-archive

    const name = readString(buffer, offset, 100)
    const size = readOctal(buffer, offset + 124, 12)
    const mode = readOctal(buffer, offset + 100, 8)
    const typeByte = buffer[offset + 156] || 0x30
    // Fast check: 99.9% of headers have prefix[0] === 0 — skip decoding both magic & prefix!
    const prefix =
      buffer[offset + 345] !== 0 &&
      buffer[offset + 257] === 117 && // 'u'
      buffer[offset + 258] === 115 && // 's'
      buffer[offset + 259] === 116 && // 't'
      buffer[offset + 260] === 97 &&  // 'a'
      buffer[offset + 261] === 114    // 'r'
        ? readString(buffer, offset + 345, 155)
        : ''

    let path = prefix !== '' ? `${prefix}/${name}` : name
    offset += 512
    const paddedSize = (size + 511) & ~511

    if (typeByte === 120 /* 'x' */ || typeByte === 103 /* 'g' */) {
      // pax extended header: parse "len key=value\n" records for path
      const text = latin1Decoder.decode(buffer.subarray(offset, offset + size))
      let pos = 0
      while (pos < text.length) {
        const nl = text.indexOf('\n', pos)
        if (nl === -1) break
        const sp = text.indexOf(' ', pos)
        if (sp !== -1 && sp < nl) {
          const eq = text.indexOf('=', sp + 1)
          if (eq !== -1 && eq < nl && text.slice(sp + 1, eq) === 'path') {
            paxPath = text.slice(eq + 1, nl)
          }
        }
        pos = nl + 1
      }
      offset += paddedSize
      continue
    }

    if (paxPath !== null) {
      path = paxPath
      paxPath = null
    }

    // npm strips the tarball's first segment (package/, or the @types name);
    // workspace snapshots carry absolute paths and must keep them
    let clean = path.startsWith('./') ? path.slice(2) : path
    if (stripFirst) {
      const slash = clean.indexOf('/')
      clean = slash === -1 ? '' : clean.slice(slash + 1)
    }

    if (typeByte === 48 /* '0' */ || typeByte === 55 /* '7' */ || typeByte === 0) {
      if (clean !== '') {
        // Zero-copy subarray view into the uncompressed tar buffer (eliminates full-archive memcpy)
        entries.push({ path: clean, data: buffer.subarray(offset, offset + size), mode, type: 'file' })
      }
    }
    // '5' dir, '1' hardlink, '2' symlink, others: skipped

    offset += paddedSize
  }

  return entries
}

function putAscii(buf: Uint8Array, base: number, text: string, maxLen: number): void {
  const n = Math.min(text.length, maxLen)
  for (let i = 0; i < n; i++) buf[base + i] = text.charCodeAt(i)
}

/** Pre-populated static 512-byte POSIX ustar header template + its constant byte sum. */
const TAR_HEADER_TEMPLATE = new Uint8Array(512)
putAscii(TAR_HEADER_TEMPLATE, 100, '0000644\0', 8)
putAscii(TAR_HEADER_TEMPLATE, 108, '0000000\0', 8)
putAscii(TAR_HEADER_TEMPLATE, 116, '0000000\0', 8)
for (let i = 148; i < 156; i++) TAR_HEADER_TEMPLATE[i] = 32
putAscii(TAR_HEADER_TEMPLATE, 257, 'ustar\x0000', 8)
let TEMPLATE_CONST_SUM = 0
for (let i = 100; i < 124; i++) TEMPLATE_CONST_SUM += TAR_HEADER_TEMPLATE[i]
for (let i = 148; i < 156; i++) TEMPLATE_CONST_SUM += TAR_HEADER_TEMPLATE[i]
for (let i = 257; i < 265; i++) TEMPLATE_CONST_SUM += TAR_HEADER_TEMPLATE[i]

function writeTarHeaderAt(
  out: Uint8Array,
  offset: number,
  name: string,
  size: number,
  typeCode: number,
  modeOctal: string,
  mtimeOctal: string,
  mtimeSum: number,
): void {
  out.set(TAR_HEADER_TEMPLATE, offset)
  const nameLen = Math.min(name.length, 100)
  let checksum = TEMPLATE_CONST_SUM + typeCode + mtimeSum
  for (let i = 0; i < nameLen; i++) {
    const c = name.charCodeAt(i)
    out[offset + i] = c
    checksum += c
  }
  if (modeOctal !== '0000644\0') {
    for (let i = 0; i < 8; i++) checksum -= TAR_HEADER_TEMPLATE[100 + i]
    for (let i = 0; i < modeOctal.length && i < 8; i++) {
      const c = modeOctal.charCodeAt(i)
      out[offset + 100 + i] = c
      checksum += c
    }
  }
  const sizeStr = `${size.toString(8).padStart(11, '0')}\0`
  for (let i = 0; i < 12; i++) {
    const c = sizeStr.charCodeAt(i)
    out[offset + 124 + i] = c
    checksum += c
  }
  for (let i = 0; i < 12; i++) out[offset + 136 + i] = mtimeOctal.charCodeAt(i)
  out[offset + 156] = typeCode
  const chkStr = `${checksum.toString(8).padStart(6, '0')}\0 `
  for (let i = 0; i < 8; i++) out[offset + 148 + i] = chkStr.charCodeAt(i)
}

function sumAscii(s: string): number {
  let sum = 0
  for (let i = 0; i < s.length; i++) sum += s.charCodeAt(i)
  return sum
}

function paxRecord(paxName: string): string {
  for (let len = paxName.length + 10; len < paxName.length + 30; len++) {
    const text = `${len} path=${paxName}\n`
    if (text.length === len) return text
  }
  return `${paxName.length + 10} path=${paxName}\n`
}

/** Tar writer for tests — produces the same format the reader accepts. */
export function tarForTest(entries: { path: string; data?: Uint8Array; type?: 'file' | 'dir' }[]): Uint8Array {
  let total = 1024
  for (let i = 0; i < entries.length; i++) {
    const size = entries[i].data?.byteLength ?? 0
    total += 512 + ((size + 511) & ~511)
  }
  const out = new Uint8Array(total)
  let offset = 0
  const mtimeOctal = '00000000000\0'
  const mtimeSum = sumAscii(mtimeOctal)
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    const data = entry.data
    const size = data?.byteLength ?? 0
    writeTarHeaderAt(out, offset, `package/${entry.path}`, size, entry.type === 'dir' ? 53 : 48, '0000644\0', mtimeOctal, mtimeSum)
    offset += 512
    if (data !== undefined && size > 0) {
      out.set(data, offset)
      offset += (size + 511) & ~511
    }
  }
  return out
}

/**
 * Single-pass tar writer for whole-workspace snapshots: computes exact total
 * size first, allocates ONE Uint8Array, and writes headers + file bytes
 * directly with zero intermediate padded buffers.
 */
export function tarFiles(files: { path: string; data: Uint8Array }[]): Uint8Array {
  const paxRecords: (string | null)[] = new Array(files.length)
  let total = 1024
  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    if (f.path.length > 100) {
      const rec = paxRecord(f.path)
      paxRecords[i] = rec
      total += 512 + ((rec.length + 511) & ~511)
    } else {
      paxRecords[i] = null
    }
    total += 512 + ((f.data.byteLength + 511) & ~511)
  }

  const out = new Uint8Array(total)
  const mtimeOctal = `${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`
  const mtimeSum = sumAscii(mtimeOctal)
  let offset = 0

  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    const rec = paxRecords[i]
    if (rec !== null) {
      writeTarHeaderAt(out, offset, '././@PaxHeader', rec.length, 120 /* 'x' */, '0000644\0', mtimeOctal, mtimeSum)
      offset += 512
      for (let j = 0; j < rec.length; j++) out[offset + j] = rec.charCodeAt(j)
      offset += (rec.length + 511) & ~511
    }
    const headerName = rec !== null ? f.path.slice(-99) : f.path
    const size = f.data.byteLength
    writeTarHeaderAt(out, offset, headerName, size, 48 /* '0' */, '0000644\0', mtimeOctal, mtimeSum)
    offset += 512
    if (size > 0) {
      out.set(f.data, offset)
      offset += (size + 511) & ~511
    }
  }

  return out
}
