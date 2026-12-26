import { expect, test } from 'bun:test'
import { backgroundErrorSpoken } from './backgroundErrorSpoken.ts'

test('background error speaks word for word, no error stays silent', () => {
  expect(backgroundErrorSpoken('')).toBe('')
  expect(backgroundErrorSpoken('  ')).toBe('')
  expect(backgroundErrorSpoken('Could not extract colors from this image format. Try a PNG or SVG image.'))
    .toBe('Could not extract colors from this image format. Try a PNG or SVG image.')
  expect(backgroundErrorSpoken('Could not import the image'))
    .toBe('Could not import the image.')
})
