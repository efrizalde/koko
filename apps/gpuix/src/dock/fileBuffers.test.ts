// Buffer rules when the checkout moves under an open file (#591): a clean buffer follows the new
// commit's text, a dirty one keeps its edits as a conflict, a deleted file marks the buffer gone
// (saving stays off), and the file returning clears gone as a conflict against the edits.
// `fileBuffers.ts` reads app state, so each scenario runs in its own process like `store.test.ts`.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

async function isolated(source: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gpuix-scratch-buffers-test-'))
  try {
    const child = Bun.spawn(['bun', '-e', `import { openBuffer, adoptRead, noteGone, reloadBuffer, saveBuffer, setBufferText, bufferKey, getBuffer, noteFileReloading, fileTabActivity, discardBuffer, parseFileTabActivities } from ${JSON.stringify(path.resolve(import.meta.dir, 'fileBuffers.ts'))}; ${source}`], { env: { ...process.env, KOKO_DATA_DIR: dir, KOKO_CLIENT_CONFIG_DIR: path.join(dir, 'config'), KOKO_URL: '', KOKO_TOKEN: '' }, stdout: 'pipe', stderr: 'pipe' })
    const output = await new Response(child.stdout).text()
    const errors = await new Response(child.stderr).text()
    expect(await child.exited, errors).toBe(0)
    return JSON.parse(output)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const read = (content: string, version: string) => `{ content: ${JSON.stringify(content)}, version: ${JSON.stringify(version)}, truncated: false, binary: false, size: ${content.length} }`

test('a clean buffer follows a same-branch checkout move; an unchanged read is a no-op', async () => {
  const result = await isolated(`
    const root = { threadId: 't1' }, key = bufferKey(root, 'app.ts')
    openBuffer(root, 'app.ts', ${read('v2 text', 'v2')})
    const shown = adoptRead(key, ${read('v1 text', 'v1')})
    const again = adoptRead(key, ${read('v1 text', 'v1')})
    console.log(JSON.stringify({ shown, again, text: getBuffer(key).text, dirty: getBuffer(key).dirty, conflict: getBuffer(key).conflict }))
  `)
  expect(result).toEqual({ shown: 'v1 text', again: null, text: 'v1 text', dirty: false, conflict: null })
})

test('a dirty buffer keeps its edits as a conflict across the move', async () => {
  const result = await isolated(`
    const root = { threadId: 't1' }, key = bufferKey(root, 'app.ts')
    openBuffer(root, 'app.ts', ${read('v2 text', 'v2')})
    setBufferText(key, 'my edits')
    const shown = adoptRead(key, ${read('v1 text', 'v1')})
    const buffer = getBuffer(key)
    console.log(JSON.stringify({ shown, text: buffer.text, dirty: buffer.dirty, conflict: buffer.conflict }))
  `)
  expect(result).toEqual({ shown: null, text: 'my edits', dirty: true, conflict: { content: 'v1 text', version: 'v1', encoding: null } })
})

test('a deleted file marks the buffer gone, saving stays off, and its return conflicts', async () => {
  const result = await isolated(`
    const root = { threadId: 't1' }, key = bufferKey(root, 'app.ts')
    openBuffer(root, 'app.ts', ${read('v2 text', 'v2')})
    setBufferText(key, 'my edits')
    noteGone(key)
    const savedWhileGone = await saveBuffer(key)
    const gone = { ...getBuffer(key) }
    const shown = adoptRead(key, ${read('v1 text', 'v1')})
    const back = getBuffer(key)
    console.log(JSON.stringify({ savedWhileGone, gone: gone.gone, text: gone.text, shown, backGone: back.gone, conflict: back.conflict }))
  `)
  expect(result).toEqual({ savedWhileGone: false, gone: true, text: 'my edits', shown: null, backGone: false, conflict: { content: 'v1 text', version: 'v1', encoding: null } })
})


test('tab activity: an explicit reload spins until it lands, and discarding clears it', async () => {
  const result = await isolated(`
    const root = { threadId: 't1' }, key = bufferKey(root, 'app.ts')
    openBuffer(root, 'app.ts', ${read('v1 text', 'v1')})
    const before = fileTabActivity(key)
    noteFileReloading(key, true)
    const during = fileTabActivity(key)
    noteFileReloading(key, false)
    const after = fileTabActivity(key)
    noteFileReloading(key, true)
    discardBuffer(key)
    const discarded = fileTabActivity(key)
    const parsed = [...parseFileTabActivities('saving\\0' + key + '\\nreloading\\0other').entries()]
    console.log(JSON.stringify({ before, during, after, discarded, parsed }))
  `)
  expect(result).toEqual({ before: null, during: 'reloading', after: null, discarded: null, parsed: [['t:t1\0app.ts', 'saving'], ['other', 'reloading']] })
})

test('a stale read of a superseded version never reverts the buffer or fakes a conflict', async () => {
  const result = await isolated(`
    const root = { threadId: 't1' }, key = bufferKey(root, 'app.ts')
    openBuffer(root, 'app.ts', ${read('v1 text', 'v1')})
    // Our save (or a checkout move) lands v2; a poll that started before it then returns v1.
    const landed = adoptRead(key, ${read('v2 text', 'v2')})
    const staleClean = adoptRead(key, ${read('v1 text', 'v1')})
    const clean = { ...getBuffer(key) }
    // Typing after the save: the same stale read must not raise a false conflict either.
    setBufferText(key, 'my edits')
    const staleDirty = adoptRead(key, ${read('v1 text', 'v1')})
    const dirty = { ...getBuffer(key) }
    // A later external change arrives under a new version and still conflicts.
    const external = adoptRead(key, ${read('v3 text', 'v3')})
    const conflicted = { ...getBuffer(key) }
    // Settling it by Reload retires v2 too; neither stale version comes back.
    const reloaded = reloadBuffer(key)
    const staleAfterReload = [adoptRead(key, ${read('v1 text', 'v1')}), adoptRead(key, ${read('v2 text', 'v2')})]
    const after = getBuffer(key)
    console.log(JSON.stringify({ landed, staleClean, cleanText: clean.text, cleanVersion: clean.version,
      staleDirty, dirtyText: dirty.text, dirtyConflict: dirty.conflict, external, conflict: conflicted.conflict,
      reloaded, staleAfterReload, afterText: after.text, afterVersion: after.version, afterDirty: after.dirty }))
  `)
  expect(result).toEqual({
    landed: 'v2 text', staleClean: null, cleanText: 'v2 text', cleanVersion: 'v2',
    staleDirty: null, dirtyText: 'my edits', dirtyConflict: null, external: null,
    conflict: { content: 'v3 text', version: 'v3', encoding: null },
    reloaded: 'v3 text', staleAfterReload: [null, null], afterText: 'v3 text', afterVersion: 'v3', afterDirty: false,
  })
})
