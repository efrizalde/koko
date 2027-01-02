import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
const { PATCHED_NATIVE } = await import('../native/local-build.ts')
const { PickerItem, PickerMenu, PopupLayer, PopupPresence, popupGlassFill } = await import('./Menu.tsx')
const { materialFor, themeFor } = await import('../theme.ts')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

/** Records the element tree and test ids, and delivers events to one element. */
function harness() {
  const children = new Map<number, number[]>(), custom = new Map<number, Record<string, any>>()
  let rootId = 0
  const detach = (id: number) => { for (const list of children.values()) { const at = list.indexOf(id); if (at >= 0) list.splice(at, 1) } }
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') { children.set(id, []); custom.set(id, {}) }
        else if (op === 'setCustomProp') custom.get(id)![a] = b
        else if (op === 'appendChild') { detach(a); children.get(id)!.push(a) }
        else if (op === 'insertBefore') { detach(a); const list = children.get(id)!; const at = list.indexOf(b); list.splice(at < 0 ? list.length : at, 0, a) }
        else if (op === 'removeChild') detach(a)
        else if (op === 'destroyElement') { detach(id); gone.push(id) }
        else if (op === 'setRoot') rootId = id
      }
      return gone
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => { out.push(id); for (const child of children.get(id) ?? []) walk(child, out); return out }
  return {
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find: (testId: string) => walk(rootId).find(id => custom.get(id)?.testId === testId)!,
    props: (id: number) => custom.get(id)!,
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
  }
}

(PATCHED_NATIVE ? test : test.skip)('a popup exits without rebuilding its rows and ignores completion from a previous dismissal', () => {
  const h = harness()
  let renders = 0
  function Rows() {
    renders++
    return <div testId="rows" />
  }
  const view = (open: boolean) => <ThemeProvider><div>
    <PopupPresence>{open && <PopupLayer testId="panel"><Rows /></PopupLayer>}</PopupPresence>
  </div></ThemeProvider>
  h.render(view(true))
  const panel = h.find('panel')
  const before = renders
  h.render(view(false))
  const exit = h.props(panel).paintTransform
  expect(exit.animate.opacity).toBe(0)
  expect(h.props(panel).tabIndex).toBe(-1)
  expect(renders).toBe(before)
  h.render(view(true))
  expect(h.find('panel')).toBe(panel)
  expect(h.props(panel).paintTransform.initial).toBe(false)
  expect(h.props(panel).paintTransform.animate.opacity).toBe(1)
  h.render(view(false))
  h.fire(panel, { eventType: 'motionComplete', motionGeneration: exit.generation })
  expect(h.find('rows')).toBeDefined()
  h.fire(panel, { eventType: 'motionComplete', motionGeneration: h.props(panel).paintTransform.generation })
  expect(h.find('panel')).toBeUndefined()
})

test('a leaving popup answers no keys or outside presses', () => {
  const h = harness(), keys: string[] = [], outside: number[] = []
  const popup = (leaving: boolean) => <ThemeProvider><PopupLayer testId="popup" leaving={leaving} onLeft={() => {}} onKeyDown={(e: { key?: string }) => keys.push(e.key ?? '')} onMouseDownOutside={() => outside.push(1)}><div /></PopupLayer></ThemeProvider>
  h.render(popup(false))
  h.fire(h.find('popup'), { eventType: 'keyDown', key: 'enter' })
  h.fire(h.find('popup'), { eventType: 'mouseDownOutside' })
  expect(keys).toEqual(['enter'])
  expect(outside).toEqual([1])
  // A pointer pick closes it: during its exit an Enter must not run the item again.
  h.render(popup(true))
  h.fire(h.find('popup'), { eventType: 'keyDown', key: 'enter' })
  h.fire(h.find('popup'), { eventType: 'mouseDownOutside' })
  expect(keys).toEqual(['enter'])
  expect(outside).toEqual([1])
})

test('a dense popup (a submenu over its parent picker) is near-opaque on translucent windows, both themes', () => {
  const alpha = (css: string) => Number(css.match(/[\d.]+/g)![3] ?? 1)
  for (const variant of ['dark', 'light'] as const) {
    // Whole-window glass: the dense float, never the frost-menu tint the parent would read through.
    const g = materialFor(variant, 'window', 90, 90, null).glass
    const t = themeFor(variant, 'window', false, false)
    expect(popupGlassFill('menu', true, g, t)).toBe(g.denseFloat)
    expect(alpha(popupGlassFill('menu', true, g, t))).toBeGreaterThanOrEqual(0.92)
    expect(popupGlassFill('menu', true, g, t)).not.toBe(g.frostMenu)
    // Sidebar only: the dense popover fill, likewise near-opaque.
    const sidebarG = materialFor(variant, 'sidebar', 90).glass
    const sidebarT = themeFor(variant, 'sidebar', false, false)
    expect(popupGlassFill('menu', true, sidebarG, sidebarT)).toBe(sidebarT.glass.dense)
    expect(alpha(popupGlassFill('menu', true, sidebarG, sidebarT))).toBeGreaterThanOrEqual(0.92)
    // A tooltip keeps the same dense treatment; a plain menu keeps the frost path.
    expect(popupGlassFill('tooltip', false, g, t)).toBe(g.denseFloat)
    expect([g.frostMenu, g.denseFloat]).toContain(popupGlassFill('menu', false, g, t))
  }
})

test('highlightId highlights the search Enter target and clears with the query', () => {
  const h = harness()
  const seen: (string | null)[] = []
  const view = (highlightId: string | null) => <ThemeProvider>
    <PickerMenu testId="pick" open highlightId={highlightId} onActiveChange={(id) => seen.push(id)} trigger={() => <div />}>
      <PickerItem id="first" testId="row-first" onSelect={() => {}}>{({ active }) => <div testId={active ? 'active-first' : 'idle-first'} />}</PickerItem>
      <PickerItem id="second" testId="row-second" onSelect={() => {}}>{({ active }) => <div testId={active ? 'active-second' : 'idle-second'} />}</PickerItem>
    </PickerMenu>
  </ThemeProvider>
  const fill = (testId: string) => h.find(testId.replace('row-', 'active-'))
  h.render(view(null))
  expect(fill('row-first')).toBeUndefined()
  expect(fill('row-second')).toBeUndefined()
  h.render(view('first'))
  expect(fill('row-first')).toBeDefined()
  expect(fill('row-second')).toBeUndefined()
  h.render(view('second'))
  expect(fill('row-first')).toBeUndefined()
  expect(fill('row-second')).toBeDefined()
  h.render(view(null))
  expect(fill('row-second')).toBeUndefined()
  expect(seen).toEqual([null, 'first', 'second', null])
})
