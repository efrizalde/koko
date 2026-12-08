import { expect, test } from 'bun:test'
import { imageSize } from './images.tsx'

// An AVIF header as encoders write it: ftyp, then meta → iprp → ipco with one `ispe` per image property set.
const box = (type: string, ...body: number[][]) => {
  const bytes = body.flat(), size = 8 + bytes.length
  return [size >>> 24, (size >>> 16) & 255, (size >>> 8) & 255, size & 255, ...[...type].map(c => c.charCodeAt(0)), ...bytes]
}
const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
const ascii = (s: string) => [...s].map(c => c.charCodeAt(0))
const avif = (...properties: number[][]) => {
  const bytes = [
    ...box('ftyp', ascii('avif'), u32(0), ascii('mif1'), ascii('miaf')),
    ...box('meta', u32(0), box('hdlr', u32(0), u32(0), ascii('pict')), box('iprp', box('ipco', ...properties))),
  ]
  return `data:image/avif;base64,${Buffer.from(bytes).toString('base64')}`
}
const ispe = (width: number, height: number) => box('ispe', u32(0), u32(width), u32(height))

test('an AVIF image has the size of its largest image property', () => {
  expect(imageSize(avif(ispe(160, 90), ispe(1920, 1080)))).toEqual({ width: 1920, height: 1080 })
})

test('an AVIF turned a quarter by irot swaps its sides', () => {
  expect(imageSize(avif(ispe(1920, 1080), box('irot', [1])))).toEqual({ width: 1080, height: 1920 })
  expect(imageSize(avif(ispe(1920, 1080), box('irot', [2])))).toEqual({ width: 1920, height: 1080 })
})

test('an ISO BMFF file that is not AVIF has no size', () => {
  const heic = `data:image/heic;base64,${Buffer.from(box('ftyp', ascii('heic'), u32(0), ascii('mif1'))).toString('base64')}`
  expect(imageSize(heic)).toBeNull()
})
