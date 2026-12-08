import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
const { FullscreenView } = await import('./McpAppFullscreen.tsx')
const { installFocusHandback } = await import('../native/focusHandback.ts')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

const tick = () => new Promise(resolve => setTimeout(resolve, 5))

test('full screen returns inline when focus moves outside it, and stays when the page or the view takes it', async () => {
  const custom = new Map<number, Record<string, unknown>>()
  let focused = null as number | null
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') custom.set(id, {})
        else if (op === 'setCustomProp') custom.get(id)![a] = b
      }
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
    getFocusedElementId: (): number | null => focused,
    focusElement(id: number) { focused = id },
  }
  installFocusHandback(renderer)
  const find = (testId: string) => [...custom].find(([, props]) => props.testId === testId)![0]
  let exits = 0
  flushSync(() => createRoot(renderer).render(<ThemeProvider><FullscreenView server="counter" size={{ width: 1200, height: 800 }} strip={0} controls={null} onSize={() => {}} onExit={() => { exits++ }}>{() => <div />}</FullscreenView></ThemeProvider>))
  const view = find('mcp-app-fullscreen')

  // A press on the view's own header focuses the view (so Escape works there).
  flushSync(() => handleGpuixEvent({ elementId: view, eventType: 'mouseDown' }, renderer as never))
  await tick()
  expect(focused).toBe(view)
  expect(exits).toBe(0)
  // Tab to the header's exit button stays inside.
  renderer.focusElement(find('mcp-app-fullscreen-exit'))
  await tick()
  expect(exits).toBe(0)
  // The page takes the keyboard: GPUI has no focused element, as when the window loses focus.
  focused = null
  flushSync(() => handleGpuixEvent({ elementId: view, eventType: 'blur' }, renderer as never))
  await tick()
  expect(exits).toBe(0)
  // A shortcut moves focus to the composer behind the view.
  renderer.focusElement(9999)
  await tick()
  expect(exits).toBe(1)
  // Escape on the view.
  flushSync(() => handleGpuixEvent({ elementId: view, eventType: 'keyDown', key: 'escape' }, renderer as never))
  expect(exits).toBe(2)
})
