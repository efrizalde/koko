import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { preservedStateFileName, prunePreservedStateFiles, readStateFile, serializeStateFile, stateFileNoticeText, writeAllowed } from './persist.ts'

const scratchStateFile = () => path.join(mkdtempSync(path.join(tmpdir(), 'koko-persist-')), 'gpuix-ui.json')

const home = '/Users/someone'

for (const env of [{ GPUIX_BACKGROUND: '1' }, { NODE_ENV: 'test' }]) {
  test(`${Object.keys(env)[0]} protects real UI state and crash files while allowing scratch directories`, () => {
    for (const file of ['gpuix-ui.json', 'gpuix-ui-abc123.json', 'gpuix-errors.log', 'gpuix-crash.json', '..nested/state']) {
      expect(writeAllowed(path.join(home, '.koko', file), env, home)).toBe(false)
    }
    expect(writeAllowed('/tmp/gpuix-scratch/data/gpuix-ui.json', env, home)).toBe(true)
    expect(writeAllowed('/Users/someone/.koko-scratch/gpuix-ui.json', env, home)).toBe(true)
  })
}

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

test('the flush body matches stringifying the whole store', () => {
  const store = {
    'koko.composer.drafts': [['t1', { text: 'hi', attachments: [{ path: 'data:image/png;base64,AQID' }] }]],
    'koko.sidebar.width': 280,
    'koko.gone': undefined,
  }
  expect(serializeStateFile(store, new Map())).toBe(JSON.stringify(store))
})

test('the flush body reuses each key\'s cached serialization instead of stringifying it again', () => {
  const drafts: [string, { text: string; attachments: { path: string }[] }][] = [['t1', { text: 'hi', attachments: [{ path: 'data:image/png;base64,AQID' }] }]]
  const cache = new Map([['koko.composer.drafts', JSON.stringify(drafts)]])
  // Mutating the saved value in place must not change the body: the cached
  // form is what `save` stringified, and re-stringifying the drafts (inline
  // attachment bytes and all) on every flush is the work being removed.
  drafts[0]![1].text = 'changed without saving'
  const body = serializeStateFile({ 'koko.composer.drafts': drafts, 'koko.sidebar.width': 280 }, cache)
  expect(JSON.parse(body)).toEqual({
    'koko.composer.drafts': [['t1', { text: 'hi', attachments: [{ path: 'data:image/png;base64,AQID' }] }]],
    'koko.sidebar.width': 280,
  })
  // A key read back from the file at startup is cached after its first flush.
  expect(cache.get('koko.sidebar.width')).toBe('280')
})

test('a failed state write stays pending, so the close flush retries it without a new change', async () => {
  // The store is module state keyed by the data dir, so this runs in a child
  // process with its own scratch dir. A directory where the temp file goes
  // makes each write fail; removing it lets the retry land.
  const dir = mkdtempSync(path.join(tmpdir(), 'koko-persist-retry-'))
  const script = `
    import { save, flush, flushBeforeClose } from ${JSON.stringify(path.join(import.meta.dir, 'persist.ts'))}
    import { mkdirSync, readFileSync, rmdirSync } from 'node:fs'
    import path from 'node:path'
    const target = path.join(process.env.KOKO_DATA_DIR, 'gpuix-ui.json')
    const tmp = target + '.' + process.pid + '.tmp'
    const block = () => mkdirSync(tmp)
    const unblock = () => rmdirSync(tmp)
    save('koko.composer.drafts', [['t1', { text: 'first', attachments: [] }]])
    block(); flush(); unblock(); flush()
    if (!readFileSync(target, 'utf8').includes('first')) throw new Error('sync retry lost the draft')
    save('koko.composer.drafts', [['t1', { text: 'second', attachments: [] }]])
    block()
    await Bun.sleep(600)
    unblock()
    await flushBeforeClose()
    if (!readFileSync(target, 'utf8').includes('second')) throw new Error('async retry lost the draft')
  `
  try {
    const child = Bun.spawn([process.execPath, '-e', script], {
      env: { ...process.env, KOKO_DATA_DIR: dir, KOKO_URL: undefined },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(stderr).toBe('')
    expect(code).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
