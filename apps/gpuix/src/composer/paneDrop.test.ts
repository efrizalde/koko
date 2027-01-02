import { expect, test } from 'bun:test'
import { onComposerAttachFile } from './store.ts'
import { dropFilesOnPane, paneDropShown } from './paneDrop.ts'

test('a pane drop attaches to that pane composer key, never another pane', () => {
  const landed: string[] = []
  const other: string[] = []
  const detach = onComposerAttachFile('thread:pane-a', (path) => landed.push(path))
  const detachOther = onComposerAttachFile('thread:pane-b', (path) => other.push(path))
  try {
    expect(dropFilesOnPane(true, 'thread:pane-a', ['/tmp/a.png', '', '/tmp/b.md'])).toBe(2)
    expect(landed).toEqual(['/tmp/a.png', '/tmp/b.md'])
    expect(other).toEqual([])
  } finally {
    detach()
    detachOther()
  }
})

test('a pane with no composer that can take files takes nothing', () => {
  const landed: string[] = []
  const detach = onComposerAttachFile('thread:archived', (path) => landed.push(path))
  try {
    expect(dropFilesOnPane(false, 'thread:archived', ['/tmp/a.png'])).toBe(0)
    expect(dropFilesOnPane(true, 'thread:archived', undefined)).toBe(0)
    expect(dropFilesOnPane(true, 'thread:archived', [])).toBe(0)
    expect(landed).toEqual([])
  } finally {
    detach()
  }
})

test('the drop surface shows only while dragging over a pane that can take files', () => {
  expect(paneDropShown(true, true)).toBe(true)
  expect(paneDropShown(true, false)).toBe(false)
  expect(paneDropShown(false, true)).toBe(false)
  expect(paneDropShown(false, false)).toBe(false)
})
