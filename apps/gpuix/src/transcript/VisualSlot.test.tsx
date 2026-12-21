import { expect, spyOn, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { webHost } from '../native/webview.ts'
import { VisualSlot } from './Visual.tsx'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

test('scrolling hides the page and rejects queued placements until fresh visible bounds arrive', () => {
  const observers: ((error: null, event: unknown) => void)[] = []
  const root = createRoot({
    applyBatch: () => [],
    addLayoutObserver: (_id: number, callback: typeof observers[number]) => observers.push(callback),
    removeLayoutObserver() {},
  })
  const place = spyOn(webHost, 'place').mockImplementation(() => {})
  const hide = spyOn(webHost, 'hide').mockImplementation(() => {})
  const render = (active: boolean) => flushSync(() => root.render(<VisualSlot id="scroll-test" height={200} active={active} />))
  const bounds = (y: number, height = 200) => {
    const rect = { x: 0, y, width: 300, height: 200 }
    return { rect, clippedRect: { ...rect, height } }
  }
  try {
    render(true)
    const old = observers.at(-1)!
    old(null, bounds(100))
    expect(place).toHaveBeenCalledTimes(1)
    render(false)
    expect(hide).toHaveBeenCalledWith('scroll-test')
    render(true)
    old(null, bounds(120))
    const fresh = observers.at(-1)!
    fresh(null, bounds(-200, 0))
    expect(place).toHaveBeenCalledTimes(1)
    fresh(null, bounds(50))
    expect(place).toHaveBeenCalledTimes(2)
    expect(place.mock.calls[1]![1].y).toBe(50)
  } finally {
    flushSync(() => root.render(null))
    place.mockRestore()
    hide.mockRestore()
  }
})
