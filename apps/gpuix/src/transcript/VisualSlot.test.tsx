import { expect, spyOn, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { webHost } from '../native/webview.ts'
import { PaneProvider } from '../state.ts'
import { ThemeProvider } from '../ui.tsx'
import * as pictures from './visualPicture.ts'
import { VisualCard, VisualSlot } from './Visual.tsx'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

test('an inactive slot hides the page and rejects queued placements until fresh visible bounds arrive', () => {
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

test('a hovered visual action remains visible when its hover fill takes the pointer from the card', async () => {
  const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)
  const picture = spyOn(pictures, 'usePicture').mockReturnValue({
    picture: { path: 'preview.png', width: 720, height: 400, clamp: 400, controls: [], fade: null },
    error: '', loading: false, retry() {},
  })
  const ids = new Map<string, number>()
  const opacity: number[] = []
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, key, value] of JSON.parse(json)) {
        if (op === 'setCustomProp' && key === 'testId') ids.set(value, id)
        if (id !== ids.get('visual-actions')) continue
        if (op === 'setStyle' && key.opacity !== undefined) opacity.push(key.opacity)
        if (op === 'setCustomProp' && key === 'paintTransform' && value?.animate) opacity.push(value.animate.opacity)
      }
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {},
  }
  const root = createRoot(renderer)
  const mouse = (name: string, eventType: string) => flushSync(() => handleGpuixEvent({ elementId: ids.get(name), eventType }, renderer))
  try {
    flushSync(() => root.render(<ThemeProvider><PaneProvider id="hover-test"><VisualCard threadId="thread" visual={{ id: 'page', title: 'Preview', height: 400 }} /></PaneProvider></ThemeProvider>))
    mouse('visual-card', 'mouseEnter')
    mouse('visual-reload', 'mouseEnter')
    mouse('visual-card', 'mouseLeave')
    expect(opacity.at(-1)).toBe(1)
    mouse('visual-reload', 'mouseLeave')
    expect(opacity.at(-1)).toBe(0)
  } finally {
    flushSync(() => root.render(null))
    picture.mockRestore()
  }
})
