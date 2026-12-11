// Issue #249: the running-turn delivery control. The picked Queue/Steer mode drives the button, a held primary modifier
// overrides it for one send, the menu marks and changes the mode, and a non-steerable agent gets no menu. The pill
// rests as the mode icon alone and expands (word + chevron) on hover, keyboard focus, an open menu, a held modifier,
// or while sending.
import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
import type { DeliveryMode } from './DeliveryPicker.tsx'
const { deliveryExpanded, deliveryFallbackWidth, deliveryLabel, effectiveSteer, expandTiming, RunningControls } = await import('./DeliveryPicker.tsx')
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

/** The expand region's animated width: 0 at rest (icon only), the word + chevron width when expanded. */
const expandWidth = (h: ReturnType<typeof harness>) => h.props('delivery-expand')?.motion?.animate?.width

test('deliveryLabel: the expanded pill stays short while the menu carries the detail', () => {
  expect(deliveryLabel(false, false)).toBe('Queue')
  expect(deliveryLabel(false, true)).toBe('Steer')
  expect(deliveryLabel(true, false)).toBe('Sending…')
  expect(deliveryLabel(true, true)).toBe('Sending…')
})

test('deliveryFallbackWidth: short labels set the reveal width, and a narrow footer reveals only the chevron', () => {
  expect(deliveryFallbackWidth('Queue', true, true)).toBe(75)
  expect(deliveryFallbackWidth('Steer', true, true)).toBe(69)
  expect(deliveryFallbackWidth('Queue', true, false)).toBe(29)
  expect(deliveryFallbackWidth('Queue', false, true)).toBe(40)
  expect(deliveryFallbackWidth('Queue', false, false)).toBe(0)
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

test('deliveryExpanded: hover, focus, an open menu, a held modifier, or sending each expand; rest does not', () => {
  const rest = { hover: false, focus: false, menuOpen: false, held: false, sending: false }
  expect(deliveryExpanded(rest)).toBe(false)
  expect(deliveryExpanded({ ...rest, hover: true })).toBe(true)
  expect(deliveryExpanded({ ...rest, focus: true })).toBe(true)
  expect(deliveryExpanded({ ...rest, menuOpen: true })).toBe(true)
  expect(deliveryExpanded({ ...rest, held: true })).toBe(true)
  expect(deliveryExpanded({ ...rest, sending: true })).toBe(true)
})

test('expandTiming: 250 ms smooth-out in, 150 ms out, instant under Reduce Motion', () => {
  expect(expandTiming(true, false)).toEqual({ duration: 0.25, ease: [0.22, 1, 0.36, 1] })
  expect(expandTiming(false, false)).toEqual({ duration: 0.15, ease: [0.23, 1, 0.32, 1] })
  expect(expandTiming(true, true).duration).toBe(0)
  expect(expandTiming(false, true).duration).toBe(0)
})

test('at rest the pill is icon only, and its accessible label names the mode and shortcut', () => {
  const h = harness()
  control(h, 'queue')
  expect(expandWidth(h)).toBe(0)
  expect(h.props('queue')?.['aria-label']).toContain('Queue follow-up')
  const steer = harness()
  control(steer, 'steer')
  expect(expandWidth(steer)).toBe(0)
  expect(steer.props('queue')?.['aria-label']).toContain('Steer now')
})

test('hover expands to the word and chevron, leaving collapses', () => {
  const h = harness()
  control(h, 'queue')
  h.fire(h.find('delivery-pill')!, { eventType: 'mouseEnter' })
  expect(expandWidth(h)).toBe(75)
  h.fire(h.find('delivery-pill')!, { eventType: 'mouseLeave' })
  expect(expandWidth(h)).toBe(0)
})

test('keyboard focus on either segment expands; blur collapses', () => {
  const h = harness()
  control(h, 'queue')
  h.fire(h.find('queue')!, { eventType: 'focus' })
  expect(expandWidth(h)).toBeGreaterThan(0)
  h.fire(h.find('queue')!, { eventType: 'blur' })
  expect(expandWidth(h)).toBe(0)
  // Focus reaching the chevron (e.g. shift-tabbing back) also expands, so the menu stays reachable.
  h.fire(h.find('delivery-menu')!, { eventType: 'focus' })
  expect(expandWidth(h)).toBeGreaterThan(0)
  h.fire(h.find('delivery-menu')!, { eventType: 'blur' })
  expect(expandWidth(h)).toBe(0)
})

test('an open menu keeps the pill expanded after the pointer leaves', () => {
  const h = harness()
  control(h, 'queue')
  h.fire(h.find('delivery-pill')!, { eventType: 'mouseEnter' })
  h.fire(h.find('delivery-menu')!, { eventType: 'mouseDown' })
  h.fire(h.find('delivery-menu')!, { eventType: 'click' })
  expect(h.find('delivery-steer')).toBeDefined()
  h.fire(h.find('delivery-pill')!, { eventType: 'mouseLeave' })
  expect(expandWidth(h)).toBeGreaterThan(0)
})

test('a held steer modifier expands the pill and shows the steer state', () => {
  const h = harness()
  control(h, 'queue', true, true)
  expect(expandWidth(h)).toBe(69)
  expect(h.props('queue')?.['aria-label']).toContain('Steer now')
})

test('the resting icon still sends with the active mode', () => {
  const h = harness()
  const { submits } = control(h, 'steer')
  expect(expandWidth(h)).toBe(0)
  h.fire(h.find('queue')!, { eventType: 'click' })
  expect(submits).toEqual([true])
})

test('a non-steerable agent still expands its word on hover, without a chevron', () => {
  const h = harness()
  control(h, 'queue', false)
  expect(expandWidth(h)).toBe(0)
  h.fire(h.find('delivery-pill')!, { eventType: 'mouseEnter' })
  expect(expandWidth(h)).toBe(40)
  expect(h.find('delivery-menu')).toBeUndefined()
})
