import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { webHost } from '../native/webview.ts'
import * as docs from './visualDocs.ts'
import { useScrollFrame } from './visualScrollFrame.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

type Result = ReturnType<typeof useScrollFrame>
let result: Result, frame: docs.DocFrame | null, finish: (ok: boolean) => void
let root: { render: (node: unknown) => void }
const calls: number[] = []
const spies: { mockRestore(): void }[] = []
function Probe(props: { scrolling: boolean; look: string; ready: boolean }) {
  result = useScrollFrame({ id: 'page', height: 300, enabled: true, ...props })
  return null
}
const render = (props: Partial<Parameters<typeof Probe>[0]> = {}) => flushSync(() => root.render(<Probe scrolling={false} look="dark" ready {...props} />))
const until = async (check: () => boolean) => { const end = Date.now() + 2000; while (!check()) { if (Date.now() > end) throw Error('timed out'); await Bun.sleep(2) } }

beforeEach(() => {
  frame = null; calls.length = 0
  root = createRoot({ applyBatch: () => [] })
  spies.push(
    spyOn(docs, 'docFrame').mockImplementation(() => frame),
    spyOn(docs, 'captureFrame').mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve })),
    spyOn(webHost, 'present').mockImplementation((_id, to) => { calls.push(to.opacity) }),
  )
})
afterEach(() => { flushSync(() => root.render(null)); for (const spy of spies.splice(0)) spy.mockRestore() })

test('the page stays while its frame is captured and decoded, and returns before the frame goes', async () => {
  render()
  render({ scrolling: true })
  expect(result.showing).toBe(false)
  frame = { path: 'now.png', height: 300, look: 'dark', hash: 1 }
  finish(true)
  await until(() => result.frame?.path === 'now.png')
  expect(result.showing).toBe(false)
  expect(calls).toEqual([])

  flushSync(() => result.decoded('now.png'))
  expect(result.showing).toBe(true)
  await until(() => calls.length === 1)
  expect(calls).toEqual([0])

  render()
  expect(calls).toEqual([0, 1])
  expect(result.showing).toBe(true)
  await until(() => !result.showing)
})

test('an earlier frame does not stand in for a page that could not be captured', async () => {
  frame = { path: 'before.png', height: 300, look: 'dark', hash: 1 }
  render()
  flushSync(() => result.decoded('before.png'))
  render({ scrolling: true })
  finish(false)
  await Bun.sleep(0)
  render({ scrolling: true })
  expect(result.showing).toBe(false)
  expect(calls).toEqual([])
})

test('a frame of another theme or width is not used', () => {
  frame = { path: 'light.png', height: 300, look: 'light', hash: 1 }
  render()
  expect(result.frame).toBeNull()
})

test('a page gets a frame once it is up, and another when its width or theme changes', async () => {
  const capture = docs.captureFrame as unknown as { mock: { calls: unknown[][] } }
  render({ ready: false })
  render()
  await until(() => capture.mock.calls.length === 1)
  expect(capture.mock.calls[0]).toEqual(['page', 'dark', 300])
  render({ look: 'light' })
  await until(() => capture.mock.calls.length === 2)
  expect(capture.mock.calls[1]).toEqual(['page', 'light', 300])
})
