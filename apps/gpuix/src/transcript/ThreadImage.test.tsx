import { afterAll, expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

// Fetched images are stored in this file's own folder, never the user's image cache or another test file's.
const configBefore = process.env.KOKO_CLIENT_CONFIG_DIR
const configDir = mkdtempSync(path.join(tmpdir(), 'koko-thread-image-'))
process.env.KOKO_CLIENT_CONFIG_DIR = configDir

// Review 2026-10-21: a missing image made three requests (the load, its one automatic retry, then one more).
let requests = 0
// `shots/shot.png` is a file an agent saves again: its bytes and `ETag` are `shot`, and the conditional requests are kept.
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
let shot = { tag: 'W/"1-p"', bytes: new Uint8Array([...PNG, 1]) }
const conditional: (string | null)[] = []
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  if (new URL(request.url).searchParams.get('path') === 'shots/shot.png') {
    const known = request.headers.get('if-none-match')
    if (known) conditional.push(known)
    if (known === shot.tag) return new Response(null, { status: 304, headers: { etag: shot.tag } })
    return new Response(shot.bytes, { headers: { 'content-type': 'image/png', etag: shot.tag } })
  }
  requests++
  return new Response('missing', { status: 404 })
} })
afterAll(() => {
  server.stop(true)
  if (configBefore === undefined) delete process.env.KOKO_CLIENT_CONFIG_DIR
  else process.env.KOKO_CLIENT_CONFIG_DIR = configBefore
  rmSync(configDir, { recursive: true, force: true })
})
const real = await import('../state.ts')
const { KokoClient } = await import('../../../../packages/koko-client/src/client.ts')
const fake = new KokoClient({ url: `ws://127.0.0.1:${server.port}/ws`, token: 'test' })
mock.module('../state.ts', () => ({ ...real, getClient: () => fake, threadClient: () => fake }))
mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
const { ThreadImage } = await import('./ThreadImage.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

test('a missing image is asked for twice: once, then one automatic retry', async () => {
  const texts: string[] = []
  const renderer = {
    applyBatch(json: string) { for (const [op, , a] of JSON.parse(json) as [string, number, any][]) if (op === 'setText') texts.push(a); return [] },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer)
  flushSync(() => root.render(<ThemeProvider><ThreadImage threadId="thread" source="shots/missing.png" alt="Missing" /></ThemeProvider>))
  await Bun.sleep(2600)
  expect(requests).toBe(2)
  expect(texts.some(t => t.includes('Image not found'))).toBe(true)
  root.unmount()
})

// 2026-12-16: an agent saved new screenshots over the same path; its reply's tile kept the first one from the session's
// cache, and only the viewer a click opened showed the new file.
test('a tile cached from an earlier version of the file shows the file as it is now', async () => {
  const { useThreadImage } = await import('./ThreadImage.tsx')
  const seen: Record<string, string | undefined> = {}
  function Probe({ name }: { name: string }) {
    seen[name] = useThreadImage('thread', 'shots/shot.png').image?.source
    return null
  }
  const renderer = {
    applyBatch() { return [] }, setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
  }
  const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10); expect(done()).toBe(true) }
  const root = createRoot(renderer)
  flushSync(() => root.render(<Probe name="earlier" />))
  await until(() => !!seen.earlier)
  const first = seen.earlier

  // The same file, unchanged: a later reply's tile asks with the tag and is answered without the image.
  await Bun.sleep(1100)
  flushSync(() => root.render(<><Probe name="earlier" /><Probe name="later" /></>))
  await until(() => conditional.length === 1)
  expect(conditional[0]).toBe('W/"1-p"')
  expect(seen.later).toBe(first)

  // Saved again: the next tile to mount finds the new version, and the earlier tile repaints with it too.
  shot = { tag: 'W/"2-p"', bytes: new Uint8Array([...PNG, 2]) }
  await Bun.sleep(1100)
  flushSync(() => root.render(<><Probe name="earlier" /><Probe name="later" /><Probe name="latest" /></>))
  await until(() => !!seen.latest && seen.latest !== first && seen.earlier === seen.latest && seen.later === seen.latest)
  expect(conditional).toEqual(['W/"1-p"', 'W/"1-p"'])
  root.unmount()
})

// ADE-122: images are served from any folder, so no failure tells the reader the image is in the wrong place.
test('failure copy never blames the image folder', async () => {
  const { imageFailure } = await import('./ThreadImage.tsx')
  expect(imageFailure(404).reason).toContain('Image not found')
  expect(imageFailure(403, 'token cannot read images').reason).toContain('Pair it again')
  expect(imageFailure(415).reason).toContain('Not a PNG')
  expect(imageFailure(413).reason).toContain('50 MB')
  for (const status of [401, 403, 404, 413, 415, 0]) expect(imageFailure(status).reason).not.toMatch(/folder|protected|names it/i)
})

// 2026-12-11: `preview=1` was refused with a 400 by the daemon (a boolean flag), so no response image loaded.
test('the preview flag is spelled as the boolean the daemon reads', async () => {
  const { threadImageUrl } = await import('./ThreadImage.tsx')
  expect(threadImageUrl('thread', 'C:\\shots\\a b.png', true)).toBe('/threads/thread/image?path=C%3A%5Cshots%5Ca%20b.png&preview=true')
  expect(threadImageUrl('thread', 'shots/a.png', false)).toBe('/threads/thread/image?path=shots%2Fa.png')
})
