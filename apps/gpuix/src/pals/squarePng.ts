// Square-crop a PNG for a Pal's avatar without an image library: decode 8-bit, non-interlaced grayscale, RGB, palette or RGBA
// PNGs (zlib from Node), keep the centred square, and write it back as an RGBA PNG. Other images (JPEG, WebP, 16-bit or
// interlaced PNG) are sent as they are and drawn cropped to a circle with `objectFit="cover"`.
import { deflateSync, inflateSync } from 'node:zlib'
import { unfilterRows } from './pngRows.ts'

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]

let crcTable: Uint32Array | null = null
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** The image's pixels as RGBA, or null for a PNG this decoder does not read. */
export function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } | null {
  return readPng(bytes)
}

function readPng(bytes: Uint8Array, max?: number) {
  if (bytes.length < 8 || SIGNATURE.some((value, i) => bytes[i] !== value)) return null
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let width = 0, height = 0, depth = 0, color = -1, interlace = 0
  let palette: Uint8Array | null = null
  let alpha: Uint8Array | null = null
  const data: Buffer[] = []
  while (offset + 8 <= view.length) {
    const length = view.readUInt32BE(offset)
    const type = view.toString('ascii', offset + 4, offset + 8)
    const body = view.subarray(offset + 8, offset + 8 + length)
    if (body.length !== length) return null
    if (type === 'IHDR') {
      if (body.length < 13) return null
      width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]!; color = body[9]!; interlace = body[12]!
    } else if (type === 'PLTE') palette = body
    else if (type === 'tRNS') alpha = body
    else if (type === 'IDAT') data.push(body)
    else if (type === 'IEND') break
    offset += 12 + length
  }
  const channels = color === 0 ? 1 : color === 2 ? 3 : color === 3 ? 1 : color === 4 ? 2 : color === 6 ? 4 : 0
  if (!width || !height || depth !== 8 || interlace !== 0 || !channels || (color === 3 && !palette)) return null
  if (width * height > 40_000_000) return null
  const stride = width * channels
  const expected = (stride + 1) * height
  let raw: Buffer
  try { raw = inflateSync(data.length === 1 ? data[0]! : Buffer.concat(data), { maxOutputLength: expected }) } catch { return null }
  if (raw.length !== expected) return null
  const side = Math.min(width, height)
  const outWidth = max === undefined ? width : Math.min(side, max)
  const outHeight = max === undefined ? height : outWidth
  const left = max === undefined ? 0 : Math.floor((width - side) / 2)
  const top = max === undefined ? 0 : Math.floor((height - side) / 2)
  const rgba = new Uint8Array(outWidth * outHeight * 4)
  const result = { width: outWidth, height: outHeight, rgba }

  // Output row y reads source row top + floor(y * side / outHeight).
  // Start each batch independently so a retry overwrites partial results.
  function sample(pixels: Uint8Array, first: number, count: number, rowBytes = stride) {
    if (max === undefined && color === 6 && rowBytes === stride) {
      rgba.set(pixels, first * width * 4)
      return
    }
    const start = max === undefined ? first : Math.max(0, Math.ceil((first - top) * outHeight / side))
    for (let y = start; y < outHeight; y++) {
      const sy = max === undefined ? y : top + Math.floor(y * side / outHeight)
      if (sy >= first + count) break
      const row = (sy - first) * rowBytes
      for (let x = 0; x < outWidth; x++) {
        const sx = max === undefined ? x : left + Math.floor(x * side / outWidth)
        const p = row + sx * channels
        const j = (y * outWidth + x) * 4
        if (color === 0 || color === 4) {
          rgba[j] = rgba[j + 1] = rgba[j + 2] = pixels[p]!
          rgba[j + 3] = color === 4 ? pixels[p + 1]! : 255
        } else if (color === 3) {
          const index = pixels[p]!
          rgba[j] = palette![index * 3] ?? 0
          rgba[j + 1] = palette![index * 3 + 1] ?? 0
          rgba[j + 2] = palette![index * 3 + 2] ?? 0
          rgba[j + 3] = alpha?.[index] ?? 255
        } else {
          rgba[j] = pixels[p]!
          rgba[j + 1] = pixels[p + 1]!
          rgba[j + 2] = pixels[p + 2]!
          rgba[j + 3] = color === 6 ? pixels[p + 3]! : 255
        }
      }
    }
  }

  // Unfiltered images can be sampled directly, skipping the filter byte on each row.
  let offsetInRaw = 0
  while (offsetInRaw < raw.length && raw[offsetInRaw] === 0) offsetInRaw += stride + 1
  if (offsetInRaw === raw.length) {
    sample(raw.subarray(1), 0, height, stride + 1)
    return result
  }
  if (channels >= 3 && stride * height >= 256 * 1024 && unfilterRows(raw, stride, channels, height, sample)) return result
  // The inflater owns this buffer. Compact forward, always writing behind the unread filter bytes.
  const pixels = raw.subarray(0, stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!
    const src = y * (stride + 1) + 1
    const row = y * stride
    for (let x = 0; x < stride; x++) {
      const value = raw[src + x]!
      const left = x >= channels ? pixels[row + x - channels]! : 0
      const up = y > 0 ? pixels[row - stride + x]! : 0
      const corner = y > 0 && x >= channels ? pixels[row - stride + x - channels]! : 0
      const predicted = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : filter === 4 ? paeth(left, up, corner) : -1
      if (predicted < 0) return null
      pixels[row + x] = (value + predicted) & 0xff
    }
  }
  sample(pixels, 0, height)
  return result
}

/** An RGBA PNG of `rgba` (`width` × `height`). */
export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1)
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 6
  return new Uint8Array(Buffer.concat([Buffer.from(SIGNATURE), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))]))
}

/** The centred square of a PNG, at most `max` pixels a side (nearest-neighbour). Null when the PNG can't be read here. */
export function squarePng(bytes: Uint8Array, max = 512): Uint8Array | null {
  const image = readPng(bytes, max)
  return image ? encodePng(image.width, image.height, image.rgba) : null
}
