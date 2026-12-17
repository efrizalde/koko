import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ReactNode } from 'react'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
const localBuild = await import('../native/local-build.ts')
mock.module('../native/local-build.ts', () => ({ ...localBuild, PATCHED_NATIVE: true }))
// The rendered diagram, without the worker: a large picture, so fit is well under 100%.
mock.module('./mermaid.ts', () => ({
  mermaidAvailable: () => true,
  renderMermaid: async () => ({ path: '/tmp/diagram.svg', width: 2400, height: 1600 }),
  releaseMermaid: () => {},
}))
const { MermaidTab } = await import('./MermaidBlock.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

const tick = () => new Promise(resolve => setTimeout(resolve, 5))

function harness() {
  const custom = new Map<number, Record<string, any>>()
  const styles = new Map<number, Record<string, any>>()
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') custom.set(id, {})
        else if (op === 'setCustomProp') custom.get(id)![a] = b
        else if (op === 'setStyle') styles.set(id, a ?? {})
        else if (op === 'destroyElement') custom.delete(id)
      }
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
    getWindowSize: () => ({ width: 1200, height: 800 }),
    getElementBounds: () => ({ x: 0, y: 0, width: 1000, height: 700 }),
    getMotionCapabilities: () => ({ rotate: true, physicalSprings: true, paintClip: true }),
  }
  const root = createRoot(renderer)
  const render = (node: ReactNode) => flushSync(() => root.render(<ThemeProvider>{node}</ThemeProvider>))
  const find = (testId: string) => [...custom].filter(([, props]) => props.testId === testId).at(-1)?.[0]
  const props = (testId: string) => custom.get(find(testId)!)!
  const style = (testId: string) => styles.get(find(testId)!)!
  const fire = (testId: string, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: find(testId), ...payload }, renderer))
  return { root, render, find, props, style, fire }
}

test('the diagram tab zooms, pans, resets, shows source and goes full screen (#391)', async () => {
  const h = harness()
  const keys: { current: ((event: { key?: string; modifiers?: object }) => boolean) | null } = { current: null }
  h.render(<MermaidTab code={'flowchart TD\n  A --> B'} keys={keys} />)
  await tick()
  // The picture arrives and the grouped toolbar is there: zoom buttons, source, copies, full screen.
  h.fire('mermaid-tab-pane', { eventType: 'layout', width: 1000, height: 700 })
  for (const id of ['mermaid-tab-zoom', 'mermaid-zoom-in', 'mermaid-zoom-out', 'mermaid-tab-source', 'mermaid-tab-copy', 'mermaid-tab-copy-image', 'mermaid-tab-fullscreen'])
    expect(h.find(id)).toBeDefined()
  // Zoom grows the laid-out box (the vector re-renders sharp), never a paint transform.
  const stage = () => h.style('mermaid-tab-zoom-stage')
  const percent = () => h.props('mermaid-tab-zoom-hud-percent')['aria-label'] as string
  expect(h.props('mermaid-tab-zoom-stage').paintTransform).toBeFalsy()
  expect(percent()).toContain('currently 100%')
  const fitted = stage()
  // Zoom in by button, pan by drag, zoom about the pointer by modifier-scroll.
  h.fire('mermaid-zoom-in', { eventType: 'click' })
  expect(percent()).toContain('currently 125%')
  expect(stage().width).toBeCloseTo(fitted.width * 1.25)
  expect(h.style('mermaid-tab-zoom').cursor).toBe('grab')
  const zoomed = stage()
  h.fire('mermaid-tab-zoom', { eventType: 'mouseDown', x: 500, y: 350, button: 0 })
  h.fire('mermaid-tab-zoom', { eventType: 'mouseMove', x: 420, y: 300, pressedButton: 0 })
  h.fire('mermaid-tab-zoom', { eventType: 'mouseUp' })
  expect(stage().left).toBeLessThan(zoomed.left)
  h.fire('mermaid-tab-zoom', { eventType: 'scroll', x: 500, y: 350, deltaX: 0, deltaY: 60, precise: true, modifiers: { cmd: true } })
  expect(stage().width).toBeGreaterThan(zoomed.width)
  // The range clamps at 300% in and 50% out.
  for (let i = 0; i < 12; i++) h.fire('mermaid-zoom-in', { eventType: 'click' })
  expect(percent()).toContain('currently 300%')
  for (let i = 0; i < 24; i++) h.fire('mermaid-zoom-out', { eventType: 'click' })
  expect(percent()).toContain('currently 50%')
  // Clicking the percentage resets to fit.
  h.fire('mermaid-tab-zoom-hud-percent', { eventType: 'click' })
  expect(percent()).toContain('currently 100%')
  expect(stage().width).toBeCloseTo(fitted.width)
  // Keyboard through the document host: + zooms, arrows pan, 0 resets to fit.
  let handled = false
  flushSync(() => { handled = keys.current?.({ key: '+', modifiers: {} }) ?? false })
  expect(handled).toBe(true)
  expect(percent()).toContain('currently 125%')
  const beforeArrow = stage().left
  flushSync(() => { keys.current?.({ key: 'right', modifiers: {} }) })
  expect(stage().left).toBeLessThan(beforeArrow)
  flushSync(() => { handled = keys.current?.({ key: '0', modifiers: {} }) ?? false })
  expect(handled).toBe(true)
  expect(percent()).toContain('currently 100%')
  // Source replaces the picture (the source itself unchanged); toggling back returns to the preview.
  h.fire('mermaid-tab-source', { eventType: 'click' })
  expect(h.find('mermaid-tab-source-view')).toBeDefined()
  h.fire('mermaid-tab-source', { eventType: 'click' })
  expect(h.find('mermaid-tab-source-view')).toBeUndefined()
  // Full screen keeps its own zoom on an opaque surface; the tab view is unchanged on return.
  h.fire('mermaid-zoom-in', { eventType: 'click' })
  expect(percent()).toContain('currently 125%')
  h.fire('mermaid-tab-fullscreen', { eventType: 'click' })
  expect(h.find('mermaid-fullscreen')).toBeDefined()
  expect(h.style('mermaid-fullscreen').backgroundColor).toBeDefined()
  h.fire('mermaid-tab-pane', { eventType: 'layout', width: 1200, height: 800 })
  expect(percent()).toContain('currently 100%')
  h.fire('mermaid-zoom-in', { eventType: 'click' })
  h.fire('mermaid-zoom-in', { eventType: 'click' })
  expect(percent()).toContain('currently 156%')
  h.fire('mermaid-fullscreen', { eventType: 'keyDown', key: 'escape' })
  // Back in the tab (the harness map keeps the destroyed anchored layer, so the tab's return is the signal).
  expect(h.find('mermaid-tab')).toBeDefined()
  h.fire('mermaid-tab-pane', { eventType: 'layout', width: 1000, height: 700 })
  expect(h.find('mermaid-tab-zoom')).toBeDefined()
  expect(percent()).toContain('currently 125%')
  h.root.unmount()
})
