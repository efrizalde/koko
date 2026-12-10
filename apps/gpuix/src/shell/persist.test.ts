import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { preservedStateFileName, prunePreservedStateFiles, readStateFile, stateFileNoticeText, writeAllowed } from './persist.ts'

const scratchStateFile = () => path.join(mkdtempSync(path.join(tmpdir(), 'koko-persist-')), 'gpuix-ui.json')

const home = '/Users/someone'

test('automation runs never write into the real ~/.koko', () => {
  const env = { GPUIX_BACKGROUND: '1' }
  expect(writeAllowed('/Users/someone/.koko/gpuix-ui.json', env, home)).toBe(false)
  expect(writeAllowed('/Users/someone/.koko/gpuix-ui.json', env, home)).toBe(false)
  expect(writeAllowed('/Users/someone/.koko/gpuix-ui-abc123.json', env, home)).toBe(false)
  expect(writeAllowed('/tmp/gpuix-scratch/data/gpuix-ui.json', env, home)).toBe(true)
  expect(writeAllowed('/Users/someone/.koko-scratch/gpuix-ui.json', env, home)).toBe(true)
})

test('normal runs write wherever the environment points', () => {
  expect(writeAllowed('/Users/someone/.koko/gpuix-ui.json', {}, home)).toBe(true)
})

test('a missing state file reads as a first launch', () => {
  const file = scratchStateFile()
  expect(readStateFile(file)).toEqual({ data: {}, corrupt: false, preserved: null })
  expect(existsSync(file)).toBe(false)
})

test('a valid state file reads back its values', () => {
  const file = scratchStateFile()
  writeFileSync(file, JSON.stringify({ 'koko.drafts': [['t1', { text: 'hi', attachments: [] }]] }))
  const read = readStateFile(file)
  expect(read.corrupt).toBe(false)
  expect(read.data['koko.drafts']).toEqual([['t1', { text: 'hi', attachments: [] }]])
})

test('a corrupt state file is moved aside, not overwritten', () => {
  const file = scratchStateFile()
  const torn = '{"koko.drafts":[["t1",{"text":"do not lose me"'
  writeFileSync(file, torn)
  const at = new Date('2026-12-10T21:45:30Z')
  const read = readStateFile(file, at)
  expect(read).toEqual({ data: {}, corrupt: true, preserved: preservedStateFileName(file, at) })
  expect(existsSync(file)).toBe(false)
  expect(readFileSync(read.preserved!, 'utf8')).toBe(torn)
  // Fresh state written after preservation leaves the preserved copy alone.
  writeFileSync(file, JSON.stringify({ 'koko.drafts': [['t2', { text: 'new', attachments: [] }]] }))
  expect(readFileSync(read.preserved!, 'utf8')).toBe(torn)
  expect(readStateFile(file).data['koko.drafts']).toEqual([['t2', { text: 'new', attachments: [] }]])
})

test('state that is not a JSON object is preserved the same way', () => {
  const file = scratchStateFile()
  writeFileSync(file, '["not","state"]')
  const read = readStateFile(file, new Date('2026-12-10T21:45:30Z'))
  expect(read.corrupt).toBe(true)
  expect(readFileSync(read.preserved!, 'utf8')).toBe('["not","state"]')
})

test('preserved copies carry a dated suffix', () => {
  expect(preservedStateFileName('/data/gpuix-ui.json', new Date('2026-12-10T21:45:30Z'))).toBe('/data/gpuix-ui.json.corrupt-2026-12-10T21-45-30')
})

test('the notice names the preserved file', () => {
  const notice = stateFileNoticeText('/data/gpuix-ui.json.corrupt-2026-12-10T21-45-30')
  expect(notice.title).toBe('Saved drafts could not be read')
  expect(notice.description).toContain('/data/gpuix-ui.json.corrupt-2026-12-10T21-45-30')
  expect(stateFileNoticeText(null).description).toContain('left untouched')
})

test('preservation keeps only the newest copies', () => {
  const file = scratchStateFile()
  const dir = path.dirname(file)
  for (const stamp of ['2026-12-01T00-00-00', '2026-12-02T00-00-00', '2026-12-03T00-00-00', '2026-12-04T00-00-00', '2026-12-05T00-00-00']) {
    writeFileSync(`${file}.corrupt-${stamp}`, 'x')
  }
  prunePreservedStateFiles(file)
  expect(readdirSync(dir).sort()).toEqual([
    'gpuix-ui.json.corrupt-2026-12-03T00-00-00',
    'gpuix-ui.json.corrupt-2026-12-04T00-00-00',
    'gpuix-ui.json.corrupt-2026-12-05T00-00-00',
  ])
})
