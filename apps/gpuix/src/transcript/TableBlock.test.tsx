import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'
import { splitTables, type ParsedTable, type TableCopyFormat } from '../../../../packages/koko-client/src/tableCopy.ts'

const { TableBlock } = await import('./TableBlock.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

const table = splitTables('| A | B |\n| --- | --- |\n| 1 | 2 |').find(s => s.kind === 'table')!.table as ParsedTable

/** Records the element tree and test ids, and delivers events to one element (the overlay test's harness). */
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
    getElementBounds: () => ({ x: 100, y: 50, width: 220, height: 200 }),
    focusElement() {},
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => { out.push(id); for (const child of children.get(id) ?? []) walk(child, out); return out }
  return {
    close: () => { flushSync(() => root.render(null)) },
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find: (testId: string) => walk(rootId).find(id => custom.get(id)?.testId === testId),
    props: (testId: string) => custom.get(walk(rootId).find(id => custom.get(id)?.testId === testId)!),
    ariaLabels: () => walk(rootId).map(id => custom.get(id)?.['aria-label']).filter(Boolean),
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
  }
}

const tick = () => Bun.sleep(30)

function blockHarness(copy: (table: ParsedTable, format: TableCopyFormat) => Promise<void>) {
  const h = harness()
  h.render(<ThemeProvider><TableBlock table={table} copy={copy}><div testId="fake-table" /></TableBlock></ThemeProvider>)
  return h
}

test('the copy trigger rests hidden, reveals on hover, and copies the picked format', async () => {
  const copied: TableCopyFormat[] = []
  const h = blockHarness(async (_table, format) => { copied.push(format) })
  try {
    expect(h.props('table-copy-reveal')!.paintTransform.animate.opacity).toBe(0)
    h.fire(h.find('table-block')!, { eventType: 'mouseEnter' })
    expect(h.props('table-copy-reveal')!.paintTransform.animate.opacity).toBe(1)
    h.fire(h.find('table-copy')!, { eventType: 'click', x: 120, y: 60 })
    await tick()
    expect(h.find('table-copy-menu')).toBeDefined()
    h.fire(h.find('table-copy-csv')!, { eventType: 'click', x: 140, y: 120 })
    await tick()
    expect(copied).toEqual(['csv'])
    expect(h.find('table-copy-problem')).toBeUndefined()
  } finally { h.close() }
})

test('keyboard opens the menu and picks with arrows and Enter', async () => {
  const copied: TableCopyFormat[] = []
  const h = blockHarness(async (_table, format) => { copied.push(format) })
  try {
    h.fire(h.find('table-copy')!, { eventType: 'keyDown', key: 'enter' })
    await tick()
    const panel = h.find('table-copy-menu')!
    expect(panel).toBeDefined()
    h.fire(panel, { eventType: 'keyDown', key: 'down' })
    h.fire(panel, { eventType: 'keyDown', key: 'down' })
    h.fire(panel, { eventType: 'keyDown', key: 'enter' })
    await tick()
    expect(copied).toEqual(['csv'])
    expect(h.ariaLabels()).toContain('Copied')
    expect(h.ariaLabels()).not.toContain('Copy table')
  } finally { h.close() }
})

test('a failed copy names its format in a problem row and retries', async () => {
  let attempts = 0
  const h = blockHarness(async () => { attempts++; if (attempts === 1) throw new Error('clipboard unavailable') })
  try {
    h.fire(h.find('table-copy')!, { eventType: 'click', x: 120, y: 60 })
    await tick()
    h.fire(h.find('table-copy-html')!, { eventType: 'click', x: 140, y: 160 })
    await tick()
    expect(h.find('table-copy-problem')).toBeDefined()
    expect(h.props('table-copy-problem')!.children ?? '').toBeDefined()
    h.fire(h.find('table-copy-problem-primary')!, { eventType: 'click', x: 140, y: 220 })
    await tick()
    expect(attempts).toBe(2)
    expect(h.find('table-copy-problem')).toBeUndefined()
  } finally { h.close() }
})
