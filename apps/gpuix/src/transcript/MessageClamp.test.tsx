import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { ThemeProvider } from '../ui.tsx'
import { PaneProvider } from '../state.ts'
import { UserBubble } from './bubble.tsx'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

test('a sent message gets Show more when its full layout arrives after confirmation', () => {
  let body: number | undefined
  // GPUIX removes the whole subtree by its outermost element.
  const toggle = new Set<number>()
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, key, value] of JSON.parse(json)) {
        if (op === 'setEventListener' && key === 'layout' && value) body = id
        if (op === 'setCustomProp' && key === 'testId' && value === 'user-clamp-toggle') toggle.add(id)
        if (op === 'appendChild' && toggle.has(key)) toggle.add(id)
        if (op === 'destroyElement' && toggle.has(id)) toggle.clear()
      }
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {},
  }
  const root = createRoot(renderer)
  const render = (pending: boolean) => flushSync(() => root.render(
    <ThemeProvider><PaneProvider id="clamp-test"><UserBubble id="prompt" pending={pending}
      at="2025-01-01T00:00:00Z" parts={[{ type: 'text', text: 'long message\n'.repeat(20) }]} /></PaneProvider></ThemeProvider>
  ))
  try {
    render(true)
    expect(body).toBeDefined()
    const elementId = body
    const layout = (height: number) => flushSync(() => handleGpuixEvent({ elementId, eventType: 'layout', height }, renderer))
    layout(22)
    expect(toggle.size).toBe(0)
    render(false)
    expect(body).toBe(elementId)
    layout(440)
    expect(toggle.size).toBeGreaterThan(0)
    layout(220)
    expect(toggle.size).toBe(0)
  } finally {
    flushSync(() => root.render(null))
  }
})
