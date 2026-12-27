// The machine picker hides its chip while there is no choice, but its failure announcer stays mounted:
// a group matching failure can land while the chip is away, and a live region that mounts with its text
// never speaks. The composer mounts the picker unconditionally and the picker self-hides.
import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'
import type { MachineTarget } from './machineTarget.ts'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
const { MachinePicker } = await import('./MachinePicker.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

/** Records the element tree, test ids, custom props, and styles. */
function harness() {
  const children = new Map<number, number[]>(), custom = new Map<number, Record<string, any>>(), styles = new Map<number, Record<string, any>>()
  let rootId = 0
  const detach = (id: number) => { for (const list of children.values()) { const at = list.indexOf(id); if (at >= 0) list.splice(at, 1) } }
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') { children.set(id, []); custom.set(id, {}); styles.set(id, {}) }
        else if (op === 'setStyle') styles.set(id, a ?? {})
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
    close: () => { flushSync(() => root.render(null)) },
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find: (testId: string) => walk(rootId).find(id => custom.get(id)?.testId === testId),
    props: (id: number) => custom.get(id),
    style: (id: number) => styles.get(id),
  }
}

test('the announcer is mounted while the picker is hidden, so a failure that lands then speaks', () => {
  const h = harness()
  const hidden: MachineTarget = { show: false, choices: [], remote: true, reachable: true, key: 'group:web+api' }
  try {
    h.render(<ThemeProvider><MachinePicker target={hidden} /></ThemeProvider>)
    expect(h.find('machine-picker')).toBeUndefined()
    const announcer = h.find('machine-picker-announcer')
    expect(announcer).toBeDefined()
    expect(h.props(announcer!)).toMatchObject({ role: 'status', 'aria-label': '' })
    // Absolute and 1 by 1: the hidden mount takes no footer width or gap.
    expect(h.style(announcer!)).toMatchObject({ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' })

    const line = "Couldn't reach the project on that machine."
    h.render(<ThemeProvider><MachinePicker target={{ ...hidden, groupPathsError: line }} /></ThemeProvider>)
    // Same live region, new text: that is what a screen reader speaks.
    expect(h.find('machine-picker-announcer')).toBe(announcer)
    expect(h.props(announcer!)?.['aria-label']).toBe(line)
    expect(h.find('machine-picker')).toBeUndefined()
  } finally {
    h.close()
  }
})

test('the announcer node survives show and hide, including a failure that lands as the chip hides', () => {
  const h = harness()
  const hidden: MachineTarget = { show: false, choices: [], remote: true, reachable: true, key: 'group:web+api' }
  const local = { machineId: 'local', name: 'Desk', isLocal: true, state: 'online' as const, selectable: true, detail: 'Online' }
  const shown: MachineTarget = { show: true, choices: [local], chosen: local, remote: false, reachable: true, key: 'group:web+api' }
  // Inside a host div, as in the composer footer: the picker is a sibling
  // there, never the root, so both states render into the same container.
  try {
    h.render(<ThemeProvider><div><MachinePicker target={hidden} /></div></ThemeProvider>)
    const announcer = h.find('machine-picker-announcer')
    expect(announcer).toBeDefined()

    h.render(<ThemeProvider><div><MachinePicker target={shown} /></div></ThemeProvider>)
    expect(h.find('machine-picker')).toBeDefined()
    expect(h.find('machine-picker-announcer')).toBe(announcer)

    const line = "Couldn't reach the project on that machine."
    h.render(<ThemeProvider><div><MachinePicker target={{ ...hidden, groupPathsError: line }} /></div></ThemeProvider>)
    expect(h.find('machine-picker')).toBeUndefined()
    // Same node, so the text change is announced instead of mounting with it.
    expect(h.find('machine-picker-announcer')).toBe(announcer)
    expect(h.props(announcer!)?.['aria-label']).toBe(line)
  } finally {
    h.close()
  }
})
