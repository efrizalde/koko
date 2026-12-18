import { expect, test } from 'bun:test'
import { clipboardAttachments, type ClipboardImage } from './clipboard.ts'

const image = (bytes: number[]): ClipboardImage => ({ data: new Uint8Array(bytes), mediaType: 'image/png' })

test('a valid clipboard image attaches as before, read once', () => {
  let reads = 0
  const payload = clipboardAttachments({ readClipboardImage: () => { reads++; return image([1, 2, 3]) } })
  expect(payload).toEqual({ paths: [], image: image([1, 2, 3]), emptyImage: false })
  expect(reads).toBe(1)
})

test('file paths win over an image and the image is never read', () => {
  let reads = 0
  const payload = clipboardAttachments({
    readClipboardPaths: () => ['/tmp/shot.png'],
    readClipboardImage: () => { reads++; return image([]) },
  })
  expect(payload).toEqual({ paths: ['/tmp/shot.png'], image: null, emptyImage: false })
  expect(reads).toBe(0)
})

test('a blank clipboard is neither an image nor an empty image', () => {
  expect(clipboardAttachments({ readClipboardImage: () => null })).toEqual({ paths: [], image: null, emptyImage: false })
  expect(clipboardAttachments({})).toEqual({ paths: [], image: null, emptyImage: false })
})

test('an empty image gets one bounded re-read and its real bytes attach', () => {
  const reads = [image([]), image([9, 8, 7])]
  let calls = 0
  const payload = clipboardAttachments({ readClipboardImage: () => reads[calls++] ?? null })
  expect(payload).toEqual({ paths: [], image: image([9, 8, 7]), emptyImage: false })
  expect(calls).toBe(2)
})

test('an image still empty after the re-read attaches nothing and is refused in place', () => {
  let calls = 0
  const payload = clipboardAttachments({ readClipboardImage: () => { calls++; return image([]) } })
  expect(payload).toEqual({ paths: [], image: null, emptyImage: true })
  expect(calls).toBe(2)
})

test('a re-read that finds nothing, or fails, still refuses the empty image', () => {
  const gone = [image([]), null]
  let calls = 0
  expect(clipboardAttachments({ readClipboardImage: () => gone[calls++] ?? null }).emptyImage).toBe(true)
  let attempts = 0
  const failed = clipboardAttachments({
    readClipboardImage: () => { if (++attempts === 1) return image([]); throw new Error('clipboard gone') },
  })
  expect(failed).toEqual({ paths: [], image: null, emptyImage: true })
  expect(attempts).toBe(2)
})
