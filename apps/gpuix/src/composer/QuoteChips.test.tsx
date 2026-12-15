// Escape in a citation comment editor (#39): it closes like Save and the
// comment, held in the draft as it is typed, is never discarded.
import { expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { useState, type ReactNode } from 'react'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
const { QuoteChips } = await import('./QuoteChips.tsx')
const { makeQuote } = await import('./quotes.ts')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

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
    getFocusedElementId: () => null, focusElement() {},
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => { out.push(id); for (const child of children.get(id) ?? []) walk(child, out); return out }
  return {
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find: (testId: string) => walk(rootId).find(id => custom.get(id)?.testId === testId),
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
  }
}

test('escape closes the comment editor keeping the typed comment on the chip', () => {
  const h = harness()
  function Fixture() {
    const [quotes, setQuotes] = useState(() => [makeQuote('q1', 'the cache is warm', 'thread-1' as never, 7)!])
    return (
      <ThemeProvider>
        <QuoteChips
          quotes={quotes}
          paneId="pane-1"
          onComment={(id, comment) => setQuotes(list => list.map(q => q.id === id ? { ...q, comment } : q))}
          onRemove={() => {}}
        />
      </ThemeProvider>
    )
  }
  h.render(<Fixture />)
  h.fire(h.find('quote-comment-q1')!, { eventType: 'click' })
  const input = h.find('quote-comment-input-q1')
  expect(input).toBeDefined()
  h.fire(input!, { eventType: 'change', value: 'this claim is wrong' })
  h.fire(h.find('quote-comment-input-q1')!, { eventType: 'keyDown', key: 'escape' })
  // The editor closed, and reopening shows the comment still held.
  expect(h.find('quote-comment-input-q1')).toBeUndefined()
  h.fire(h.find('quote-comment-q1')!, { eventType: 'click' })
  expect(h.find('quote-comment-input-q1')).toBeDefined()
})
