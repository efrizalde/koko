import { expect, spyOn, test } from 'bun:test'
import { crc32, deflateSync } from 'node:zlib'
import * as pngRows from './pngRows.ts'
import { decodePngPixels } from '../theme/extractPalette.ts'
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

function chunk(type: string, bytes: number[] | Uint8Array) {
  const body = Buffer.from(bytes)
  const header = Buffer.alloc(8)
  header.writeUInt32BE(body.length)
  header.write(type, 4)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(body, crc32(type)))
  return Buffer.concat([header, body, checksum])
}

// Replace the encoder's colour type and IDAT with the supplied scanlines.
function filteredPng(width: number, height: number, raw: Uint8Array, color = 6) {
  const png = Buffer.from(encodePng(width, height, new Uint8Array(width * height * 4)))
  png[25] = color
  png.writeUInt32BE(crc32(png.subarray(12, 29)), 29)
  return Buffer.concat([png.subarray(0, 33), chunk('IDAT', deflateSync(raw)), png.subarray(-12)])
}

for (const channels of [3, 4]) {
  for (const [width, height] of [[509, 395], [399, 803], [512, 512]] as const) {
    test(`Blood decodes and crops ${width}x${height} with ${channels} channels across batches`, () => {
      const stride = width * channels
      const raw = Uint8Array.from({ length: (stride + 1) * height }, (_, i) => (i * 17 + (i >> 11)) & 255)
      for (let y = 0; y < height; y++) raw[y * (stride + 1)] = y % 5
      const png = filteredPng(width, height, raw, channels === 3 ? 2 : 6)
      const rows = spyOn(pngRows, 'unfilterRows')
      try {
        const image = decodePng(png)!
        const crop = squarePng(png, 137)!
        expect(decodePngPixels(png)?.pixels).toEqual(image.rgba)
        expect(rows).toHaveBeenCalledTimes(3)
        expect(rows).toHaveReturnedWith(true)
        expect(image.rgba.length).toBe(width * height * 4)
        const side = Math.min(width, height)
        const expected = new Uint8Array(137 * 137 * 4)
        for (let y = 0; y < 137; y++) for (let x = 0; x < 137; x++) {
          const sx = Math.floor((width - side) / 2) + Math.floor(x * side / 137)
          const sy = Math.floor((height - side) / 2) + Math.floor(y * side / 137)
          const from = (sy * width + sx) * 4
          expected.set(image.rgba.subarray(from, from + 4), (y * 137 + x) * 4)
        }
        expect(crop).toEqual(encodePng(137, 137, expected))
        rows.mockImplementation((_raw, _stride, _channels, _height, consume) => {
          consume(new Uint8Array(stride * height), 0, height)
          return false
        })
        expect(decodePng(png)?.rgba).toEqual(image.rgba)
        expect(decodePngPixels(png)?.pixels).toEqual(image.rgba)
        expect(squarePng(png, 137)).toEqual(crop)
      } finally {
        rows.mockRestore()
      }
    })
  }
}

test('a bad filter after the last sampled row still rejects the whole crop', () => {
  const stride = 256 * 4
  const raw = new Uint8Array((stride + 1) * 256)
  expect(pngRows.unfilterRows(raw.subarray(1), stride, 4, 256, () => {})).toBe(false)
  raw[255 * (stride + 1)] = 5
  expect(pngRows.unfilterRows(raw, stride, 4, 256, () => {})).toBe(false)
  const png = filteredPng(256, 256, raw)
  expect(decodePng(png)).toBeNull()
  expect(squarePng(png, 32)).toBeNull()
})

test('grayscale, alpha and palette pixels keep their channels when cropping in place', () => {
  // The Sub filter reconstructs the second pixel from the first one.
  const gray = filteredPng(3, 1, Uint8Array.of(1, 20, 30, 40), 0)
  expect([...decodePng(squarePng(gray)!)!.rgba]).toEqual([50, 50, 50, 255])
  const alpha = filteredPng(3, 1, Uint8Array.of(1, 20, 7, 30, 9, 40, 11), 4)
  expect([...decodePng(squarePng(alpha)!)!.rgba]).toEqual([50, 50, 50, 16])
  const indexed = filteredPng(3, 1, Uint8Array.of(1, 0, 1, 255), 3)
  const png = Buffer.concat([indexed.subarray(0, 33), chunk('PLTE', [1, 2, 3, 4, 5, 6]), chunk('tRNS', [255, 87]), indexed.subarray(33)])
  expect([...decodePng(squarePng(png)!)!.rgba]).toEqual([4, 5, 6, 87])
})

test('unfiltered rows bypass Wasm and reject extra or missing inflated bytes', () => {
  const rows = spyOn(pngRows, 'unfilterRows')
  try {
    const raw = new Uint8Array(1025 * 256)
    raw[1025 + 1] = 42
    expect(decodePng(filteredPng(256, 256, raw))!.rgba[1024]).toBe(42)
    expect(decodePngPixels(filteredPng(256, 256, raw))!.pixels[1024]).toBe(42)
    expect(rows).not.toHaveBeenCalled()
    expect(squarePng(filteredPng(256, 256, raw.subarray(1)))).toBeNull()
    expect(squarePng(filteredPng(256, 256, new Uint8Array(raw.length + 1)))).toBeNull()
  } finally {
    rows.mockRestore()
  }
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
