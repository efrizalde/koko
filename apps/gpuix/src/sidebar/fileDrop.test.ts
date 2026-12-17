import { expect, test } from 'bun:test'
import { onComposerAttachFile } from '../composer/store.ts'
import { dropFilesOnRow } from './fileDrop.ts'

test('a drop queues to the draft key, not the open composer, and lands when it mounts', async () => {
  const landed: string[] = []
  const other: string[] = []
  const detachOther = onComposerAttachFile('main:thread:open', (path) => other.push(path))
  try {
    expect(dropFilesOnRow('project:p1', ['/tmp/a.png', '', '/tmp/b.png'])).toBe(2)
    expect(other).toEqual([])
    const detach = onComposerAttachFile('main:project:p1', (path) => landed.push(path))
    await new Promise((resolve) => setTimeout(resolve, 10))
    detach()
    expect(landed).toEqual(['/tmp/a.png', '/tmp/b.png'])
  } finally {
    detachOther()
  }
})

test('an empty drop queues nothing', () => {
  expect(dropFilesOnRow('project:p1', undefined)).toBe(0)
  expect(dropFilesOnRow('project:p1', [])).toBe(0)
})
