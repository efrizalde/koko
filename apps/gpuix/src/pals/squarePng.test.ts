import { expect, spyOn, test } from 'bun:test'
import { crc32, deflateSync } from 'node:zlib'
import * as pngRows from './pngRows.ts'
import { decodePng, encodePng, squarePng } from './squarePng.ts'

/** A `width` × `height` RGBA image whose pixel (x, y) is (x, y, 7, 255). */
function gradient(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rgba.set([x, y, 7, 255], (y * width + x) * 4)
  return rgba
}

test('an encoded PNG decodes back to its pixels', () => {
  const rgba = gradient(5, 3)
  const decoded = decodePng(encodePng(5, 3, rgba))
  expect(decoded).not.toBeNull()
  if (!decoded) return
  expect(decoded.width).toBe(5)
  expect(decoded.height).toBe(3)
  expect([...decoded.rgba]).toEqual([...rgba])
})

// Replace the encoder's single unfiltered IDAT with mixed PNG scanlines.
function filteredPng(width: number, height: number, raw: Uint8Array) {
  const png = Buffer.from(encodePng(width, height, new Uint8Array(width * height * 4)))
  const data = deflateSync(raw)
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(data, crc32('IDAT')))
  return Buffer.concat([png.subarray(0, 33), length, Buffer.from('IDAT'), data, checksum, png.subarray(-12)])
}

test('Blood reconstructs all five filters across batches with the same pixels as the TS fallback', () => {
  const width = 509, height = 395, stride = width * 4
  const raw = Uint8Array.from({ length: (stride + 1) * height }, (_, i) => (i * 17 + (i >> 11)) & 255)
  for (let y = 0; y < height; y++) raw[y * (stride + 1)] = y % 5
  const png = filteredPng(width, height, raw)
  const rows = spyOn(pngRows, 'unfilterRgba')
  try {
    const decoded = decodePng(png)
    expect(rows).toHaveReturnedWith(true)
    expect(decoded?.rgba.length).toBe(stride * height)
    rows.mockImplementation((_raw, _stride, out) => {
      out.fill(255) // Simulate a failure after writing part of the image.
      return false
    })
    expect(decodePng(png)?.rgba).toEqual(decoded!.rgba)
  } finally {
    rows.mockRestore()
  }
})

test('bad filters and truncated scanlines never yield a partial image', () => {
  const stride = 256 * 4
  const raw = new Uint8Array((stride + 1) * 256)
  const out = new Uint8Array(stride * 256)
  expect(pngRows.unfilterRgba(raw.subarray(1), stride, out)).toBe(false)
  raw[255 * (stride + 1)] = 5
  expect(pngRows.unfilterRgba(raw, stride, out)).toBe(false)
  expect(decodePng(filteredPng(256, 256, raw))).toBeNull()
})

test('a wide PNG keeps its centred square', () => {
  const out = decodePng(squarePng(encodePng(6, 2, gradient(6, 2)))!)
  expect(out).not.toBeNull()
  if (!out) return
  expect(out.width).toBe(2)
  expect(out.height).toBe(2)
  // Columns 2 and 3 of the original.
  expect([...out.rgba.subarray(0, 4)]).toEqual([2, 0, 7, 255])
  expect([...out.rgba.subarray(4, 8)]).toEqual([3, 0, 7, 255])
})

test('a large square is scaled down to the limit', () => {
  const out = decodePng(squarePng(encodePng(40, 40, gradient(40, 40)), 10)!)
  expect(out?.width).toBe(10)
  expect([...out!.rgba.subarray(4, 8)]).toEqual([4, 0, 7, 255])
})

test('anything that is not a PNG is left alone', () => {
  expect(squarePng(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0]))).toBe(null)
})
