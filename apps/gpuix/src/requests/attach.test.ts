import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EMPTY_IMAGE_NOTICE, emptyImageFileNotice } from '../composer/clipboard.ts'
import { imageType, uploadImage, uploadImageFile } from './attach.ts'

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

describe('empty images', () => {
  test('an empty pasted or captured image is refused before any upload', async () => {
    await expect(uploadImage('pasted-image.png', 'image/png', new Uint8Array())).rejects.toThrow(EMPTY_IMAGE_NOTICE)
  })

  test('an empty image file is refused by name before any upload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'koko-empty-image-'))
    try {
      const path = join(dir, 'shot.png')
      writeFileSync(path, '')
      await expect(uploadImageFile(path)).rejects.toThrow(emptyImageFileNotice('shot.png'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
