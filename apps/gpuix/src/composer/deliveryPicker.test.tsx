// Issue #249: the running-turn delivery control. The picked Queue/Steer mode drives the button, a held primary modifier
// overrides it for one send, the menu marks and changes the mode, and a non-steerable agent gets no menu.
import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
import type { DeliveryMode } from './DeliveryPicker.tsx'
// Load the controls after installing the window visibility mock.
const { deliveryLabel, effectiveSteer, RunningControls } = await import('./DeliveryPicker.tsx')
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
    focusElement() {},
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => { out.push(id); for (const child of children.get(id) ?? []) walk(child, out); return out }
  return {
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find: (testId: string) => walk(rootId).find(id => custom.get(id)?.testId === testId),
    props: (testId: string) => custom.get(walk(rootId).find(id => custom.get(id)?.testId === testId)!),
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
  }
}

const held = { cmd: true, ctrl: true }

function control(h: ReturnType<typeof harness>, mode: DeliveryMode, canSteer = true, held = false) {
  const submits: boolean[] = [], modes: DeliveryMode[] = []
  const render = (next: DeliveryMode) => h.render(
    <ThemeProvider>
      <RunningControls
        sending={false}
        steering={effectiveSteer(next, held, canSteer)}
        mode={next}
        canSend
        canSteer={canSteer}
        onModeChange={(picked) => { modes.push(picked); render(picked) }}
        onSubmit={(steer) => submits.push(steer)}
      />
    </ThemeProvider>,
  )
  render(mode)
  return { submits, modes }
}

test('deliveryLabel: the pill stays short while the menu carries the detail', () => {
  expect(deliveryLabel(false, false)).toBe('Queue')
  expect(deliveryLabel(false, true)).toBe('Steer')
  expect(deliveryLabel(true, false)).toBe('Sending…')
  expect(deliveryLabel(true, true)).toBe('Sending…')
})

test('effectiveSteer: the mode decides, a held modifier overrides, no steering support never steers', () => {
  expect(effectiveSteer('queue', false, true)).toBe(false)
  expect(effectiveSteer('steer', false, true)).toBe(true)
  expect(effectiveSteer('queue', true, true)).toBe(true)
  expect(effectiveSteer('steer', true, false)).toBe(false)
  expect(effectiveSteer('queue', true, false)).toBe(false)
})

test('the button follows the picked mode and a held modifier steers one send', () => {
  const h = harness()
  const { submits } = control(h, 'queue')
  h.fire(h.find('queue')!, { eventType: 'click' })
  expect(submits).toEqual([false])
  h.fire(h.find('queue')!, { eventType: 'click', modifiers: held })
  expect(submits).toEqual([false, true])
  // The override is one send only: the mode is still Queue.
  h.fire(h.find('queue')!, { eventType: 'click' })
  expect(submits).toEqual([false, true, false])
})

test('Ctrl/Command on a focused send icon steers once without changing the picked mode', () => {
  const h = harness()
  const { submits } = control(h, 'queue')
  h.fire(h.find('queue')!, { eventType: 'keyDown', key: 'enter', modifiers: held })
  h.fire(h.find('queue')!, { eventType: 'keyDown', key: 'space' })
  expect(submits).toEqual([true, false])
})

test('picking Steer now in the menu makes the button steer, and the mode persists across sends', () => {
  const h = harness()
  const { submits, modes } = control(h, 'queue')
  h.fire(h.find('delivery-menu')!, { eventType: 'mouseDown' })
  h.fire(h.find('delivery-menu')!, { eventType: 'click' })
  expect(h.find('delivery-steer')).toBeDefined()
  h.fire(h.find('delivery-steer')!, { eventType: 'click' })
  expect(modes).toEqual(['steer'])
  h.fire(h.find('queue')!, { eventType: 'click' })
  h.fire(h.find('queue')!, { eventType: 'click' })
  expect(submits).toEqual([true, true])
})

test('keyboard only: the menu opens, arrows move, Enter picks', () => {
  const h = harness()
  const { modes } = control(h, 'queue')
  h.fire(h.find('delivery-menu')!, { eventType: 'keyDown', key: 'down' })
  const menu = h.find('delivery-menu-menu')!
  h.fire(menu, { eventType: 'keyDown', key: 'down' })
  h.fire(menu, { eventType: 'keyDown', key: 'down' })
  h.fire(menu, { eventType: 'keyDown', key: 'enter' })
  expect(modes).toEqual(['steer'])
})

test('a non-steerable agent gets no menu and the button only queues', () => {
  const h = harness()
  const { submits } = control(h, 'queue', false)
  expect(h.find('delivery-menu')).toBeUndefined()
  h.fire(h.find('queue')!, { eventType: 'click', modifiers: held })
  expect(submits).toEqual([false])
})

test('the mode picker and submit action have distinct accessible labels', () => {
  const h = harness()
  control(h, 'queue')
  expect(h.props('delivery-menu')?.['aria-label']).toContain('Choose delivery mode: Queue')
  expect(h.props('queue')?.['aria-label']).toContain('Queue follow-up')
  const steer = harness()
  control(steer, 'steer')
  expect(steer.props('delivery-menu')?.['aria-label']).toContain('Choose delivery mode: Steer')
  expect(steer.props('queue')?.['aria-label']).toContain('Steer now')
})

test('a held modifier previews Steer but a click after release still queues', () => {
  const h = harness()
  const { submits } = control(h, 'queue', true, true)
  expect(h.props('delivery-menu')?.['aria-label']).toContain('Steer')
  expect(h.props('queue')?.['aria-label']).toContain('Steer now')
  h.fire(h.find('queue')!, { eventType: 'click' })
  expect(submits).toEqual([false])
})
