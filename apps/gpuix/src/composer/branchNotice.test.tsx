import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
const { BranchNoticeView } = await import('./BranchNotice.tsx')
const { TIP_MAX_WIDTH } = await import('../nav/overlay.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

function harness() {
  const children = new Map<number, number[]>()
  const custom = new Map<number, Record<string, any>>()
  const styles = new Map<number, Record<string, any>>()
  const types = new Map<number, string>()
  let rootId = 0
  const detach = (id: number) => {
    for (const list of children.values()) {
      const at = list.indexOf(id)
      if (at >= 0) list.splice(at, 1)
    }
  }
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') {
          children.set(id, [])
          custom.set(id, {})
          styles.set(id, {})
          types.set(id, a)
        } else if (op === 'setStyle') styles.set(id, a ?? {})
        else if (op === 'setCustomProp') custom.get(id)![a] = b
        else if (op === 'appendChild') {
          detach(a)
          children.get(id)!.push(a)
        } else if (op === 'insertBefore') {
          detach(a)
          const list = children.get(id)!
          const at = list.indexOf(b)
          list.splice(at < 0 ? list.length : at, 0, a)
        } else if (op === 'removeChild') detach(a)
        else if (op === 'destroyElement') {
          detach(id)
          gone.push(id)
        } else if (op === 'setRoot') rootId = id
      }
      return gone
    },
    getWindowSize: () => ({ width: 1200, height: 800 }),
    getElementBounds: (id: number) =>
      (children.get(id) ?? []).some(c => custom.get(c)?.testId === 'branch-notice-text')
        ? { x: 100, y: 500, width: 686, height: 32 }
        : null,
    focusElement() {},
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
    addLayoutObserver: () => 1,
    removeLayoutObserver() {},
    isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => {
    out.push(id)
    for (const child of children.get(id) ?? []) walk(child, out)
    return out
  }
  const parent = (id: number) => [...children.entries()].find(([, list]) => list.includes(id))?.[0]
  return {
    close: () => { flushSync(() => root.render(null)) },
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find: (testId: string) => walk(rootId).find(id => custom.get(id)?.testId === testId)!,
    walkFrom: (id: number) => walk(id),
    parent,
    styles,
    types,
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
  }
}

test('BranchNoticeView allows its Tip wrapper, trigger row, and label to shrink and truncate inside TrayFrame', () => {
  const h = harness()
  try {
    h.render(
      <ThemeProvider>
        <BranchNoticeView
          mismatch={{
            threadBranch: 'toco-credit/TOCOLARK-XXX/toco-credit-refund-disbursement-ui-v2',
            currentBranch: 'toco-credit/TOCOLARK-2241/tarik-dana-mandiri',
          }}
        />
      </ThemeProvider>,
    )

    const tray = h.find('branch-notice')
    const trigger = h.find('branch-notice-text')
    const tipWrapper = h.parent(trigger)!
    expect(h.styles.get(tray)).toMatchObject({ width: '93.33%', minWidth: 0 })
    expect(h.styles.get(tipWrapper)).toMatchObject({ flexGrow: 1, flexShrink: 1, minWidth: 0 })
    expect(h.styles.get(trigger)).toMatchObject({ flexGrow: 1, flexShrink: 1, minWidth: 0 })

    const label = h.walkFrom(trigger).find(id => h.types.get(id) === 'text')!
    expect(h.styles.get(label)).toMatchObject({
      whiteSpace: 'nowrap',
      textOverflow: 'ellipsis',
      overflow: 'hidden',
      minWidth: 0,
      flexShrink: 1,
      flexGrow: 1,
    })

    h.fire(trigger, { eventType: 'focus' })
    const tooltip = h.find('tooltip')
    expect(tooltip).toBeDefined()
    expect(h.styles.get(tooltip)?.maxWidth).toBe(TIP_MAX_WIDTH)
    const tipLabel = h.walkFrom(tooltip).find(id => h.types.get(id) === 'text')!
    expect(h.styles.get(tipLabel)).toMatchObject({ whiteSpace: 'normal', flexShrink: 1, minWidth: 0 })
  } finally {
    h.close()
  }
})
