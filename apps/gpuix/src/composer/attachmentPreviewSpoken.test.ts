import { expect, test } from 'bun:test'
import { attachmentPreviewSpoken } from './attachmentPreviewSpoken.ts'

test('preview dialog speaks ready, binary, failed, and copied by name, loading silent', () => {
  expect(attachmentPreviewSpoken({ state: 'loading' })).toBe('')
  expect(attachmentPreviewSpoken({ state: 'ready', name: 'notes.txt', note: '12 KB' })).toBe('Preview of notes.txt ready. 12 KB.')
  expect(attachmentPreviewSpoken({ state: 'ready', name: 'big.log', note: 'Showing the first 256 KB of 1.2 MB.' })).toBe('Preview of big.log ready. Showing the first 256 KB of 1.2 MB.')
  expect(attachmentPreviewSpoken({ state: 'binary', name: 'data.bin' })).toBe("data.bin doesn't look like text, so it can't preview.")
  expect(attachmentPreviewSpoken({ state: 'failed', name: 'notes.txt' })).toBe("Couldn't load the preview of notes.txt.")
  expect(attachmentPreviewSpoken({ state: 'copied', name: 'notes.txt' })).toBe('Preview text of notes.txt copied.')
})
