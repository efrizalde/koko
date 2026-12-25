import { expect, test } from 'bun:test'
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
