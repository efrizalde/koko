import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { isEditorImagePath, loadEditorImage, uploadEditorImages } from './images.ts'

test('a dropped .jfif file is taken as an image, like .jpg', () => {
  for (const path of ['/photos/beach.jfif', 'beach.JFIF', 'beach.jpg', 'beach.jpeg', 'a.png', 'a.tiff', 'a.svg']) expect(isEditorImagePath(path)).toBe(true)
  for (const path of ['notes.txt', 'beach.jfif.bak', 'jfif', 'a.pdf']) expect(isEditorImagePath(path)).toBe(false)
})

test('editor reloads a reclaimed native decode and shares a pending read', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'koko-editor-image-'))
  const src = path.join(dir, 'fixture.png')
  writeFileSync(src, Buffer.from([1, 2, 3, 4]))
  let resident = false, decodes = 0
  const renderer = {
    hasRichEditorImage: () => resident,
    setRichEditorImage: (_src: string, bytes: Buffer) => { expect([...bytes]).toEqual([1, 2, 3, 4]); decodes++; resident = true },
  }
  try {
    const first = loadEditorImage(renderer, null, src)
    expect(loadEditorImage(renderer, null, src)).toBe(first)
    await first
    await loadEditorImage(renderer, null, src)
    expect(decodes).toBe(1)
    resident = false
    await loadEditorImage(renderer, null, src)
    expect(decodes).toBe(2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('inline images send only their decoded bytes and reload after eviction', async () => {
  const bytes = Buffer.alloc(7000, 17)
  const src = `data:image/png;base64,${bytes.toString('base64')}`
  let resident = false, decodes = 0
  const renderer = {
    hasRichEditorImage: () => resident,
    setRichEditorImage: (_src: string, decoded: Buffer) => { expect(decoded).toEqual(bytes); decodes++; resident = true },
  }
  await loadEditorImage(renderer, null, src)
  await loadEditorImage(renderer, null, src)
  expect(decodes).toBe(1)
  resident = false
  await loadEditorImage(renderer, null, src)
  expect(decodes).toBe(2)
})

test('a Windows image path uploads under its file name, not its whole path', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'koko-editor-image-'))
  // On POSIX a literal backslash name stands in for the native Windows path a drop or pick reports.
  const src = process.platform === 'win32' ? path.join(dir, 'beach.png') : path.join(dir, 'C:\\photos\\beach.png')
  writeFileSync(src, Buffer.from([1, 2, 3, 4]))
  let filename = ''
  const home = { client: () => ({ fetch: async (_path: string, init?: RequestInit) => {
    filename = (init?.headers as Record<string, string>)['x-koko-filename'] ?? ''
    return new Response(JSON.stringify({ id: 'asset-1' }), { status: 200, headers: { 'content-type': 'application/json' } })
  } }) }
  try {
    const inserted = await uploadEditorImages(home as never, [src])
    expect(inserted).toEqual([{ src: 'koko://asset/asset-1', alt: 'beach' }])
    expect(decodeURIComponent(filename)).toBe('beach.png')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
