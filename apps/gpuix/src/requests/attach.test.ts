import { describe, expect, test } from 'bun:test'
import { imageType } from './attach.ts'

describe('imageType', () => {
  test('a .jfif photo is a JPEG, like .jpg and .jpeg', () => {
    expect(imageType('/photos/beach.jfif')).toBe('image/jpeg')
    expect(imageType('beach.JFIF')).toBe('image/jpeg')
    expect(imageType('beach.jpg')).toBe('image/jpeg')
    expect(imageType('beach.jpeg')).toBe('image/jpeg')
  })

  test('the other accepted types are unchanged, and the rest are refused', () => {
    expect(imageType('a.png')).toBe('image/png')
    expect(imageType('a.webp')).toBe('image/webp')
    expect(imageType('a.pdf')).toBe('application/pdf')
    expect(imageType('a.jfif.bak')).toBeUndefined()
    expect(imageType('notes.txt')).toBeUndefined()
    expect(imageType('no-extension')).toBeUndefined()
  })
})
