// A pressable settings row (#1538): the lead and text open the sheet, the trailing controls stay outside the
// press area, and a disabled row leaves the tab order.
import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
const { Row } = await import('./controls.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

function harness() {
  const children = new Map<number, number[]>(), custom = new Map<number, Record<string, any>>(), ops = new Map<number, any[]>()
  let rootId = 0
  const detach = (id: number) => { for (const list of children.values()) { const at = list.indexOf(id); if (at >= 0) list.splice(at, 1) } }
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) { ops.set(id, [...(ops.get(id) ?? []), [op, a, b]])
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
    getFocusedElementId: () => null, focusElement() {},
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => { out.push(id); for (const child of children.get(id) ?? []) walk(child, out); return out }
  return {
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find: (testId: string) => walk(rootId).find(id => custom.get(id)?.testId === testId),
    props: (id: number) => custom.get(id) ?? {},
    style: (id: number) => [...(ops.get(id) ?? [])].reverse().find(([op]) => op === 'setStyle')?.[1] ?? {},
    inside: (ancestor: number, id: number) => walk(ancestor).includes(id),
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
  }
}

test('pressing a row or opening it from the keyboard runs its action, named for the row', () => {
  const h = harness()
  let opened = 0
  h.render(<ThemeProvider><Row title="github" description="Running, 2 tools." status="npx github" pressTestId="row-open" pressLabel="Edit github" onPress={() => opened++} /></ThemeProvider>)
  const press = h.find('row-open')!
  expect(press).toBeDefined()
  expect(h.props(press).role).toBe('button')
  expect(h.props(press)['aria-label']).toBe('Edit github')
  expect(h.props(press).tabIndex).toBe(0)
  expect(h.style(press).cursor).toBe('pointer')
  expect(h.style(press).hover).toBeDefined()
  expect(h.style(press).focusVisible).toBeDefined()
  h.fire(press, { eventType: 'click' })
  h.fire(press, { eventType: 'keyDown', key: 'enter' })
  h.fire(press, { eventType: 'keyDown', key: 'space' })
  h.fire(press, { eventType: 'keyDown', key: 'tab' })
  expect(opened).toBe(3)
})

test('the trailing controls sit outside the press area and never open the row', () => {
  const h = harness()
  let opened = 0, fixed = 0, toggled = 0
  h.render(<ThemeProvider><Row title="github" pressTestId="row-open" pressLabel="Edit github" onPress={() => opened++}>
    <div testId="row-fix" role="button" tabIndex={0} onClick={() => fixed++} />
    <div testId="row-switch" role="switch" tabIndex={0} onClick={() => toggled++} />
  </Row></ThemeProvider>)
  const press = h.find('row-open')!
  expect(h.inside(press, h.find('row-fix')!)).toBe(false)
  expect(h.inside(press, h.find('row-switch')!)).toBe(false)
  h.fire(h.find('row-fix')!, { eventType: 'click' })
  h.fire(h.find('row-switch')!, { eventType: 'click' })
  expect(fixed).toBe(1)
  expect(toggled).toBe(1)
  expect(opened).toBe(0)
})

test('a disabled pressable row leaves the tab order and does not open', () => {
  const h = harness()
  let opened = 0
  h.render(<ThemeProvider><Row title="github" pressTestId="row-open" pressLabel="Edit github" pressDisabled onPress={() => opened++} /></ThemeProvider>)
  const press = h.find('row-open')!
  expect(h.props(press).tabIndex).toBe(-1)
    expect(h.style(press).cursor).toBe('default')
  expect(h.style(press).hover).toBeUndefined()
  expect(h.style(press).focusVisible).toBeUndefined()
  h.fire(press, { eventType: 'click' })
  h.fire(press, { eventType: 'keyDown', key: 'enter' })
  h.fire(press, { eventType: 'keyDown', key: 'space' })
  expect(opened).toBe(0)
})
