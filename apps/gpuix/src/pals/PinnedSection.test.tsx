import { afterEach, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { MessagePin, Pal } from '../../../../packages/koko-client/src/types.ts'
import { getState, set } from '../state.ts'
import { usePinJump, type PinJump } from '../transcript/pinJump.ts'
import { ThemeProvider } from '../ui.tsx'
import { PinnedSection } from './PalDetailPane.tsx'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

const before = getState().open
afterEach(() => set({ open: before }))

const pin = (n: number): MessagePin => ({ message_id: `m${n}`, turn_id: `t${n}`, seq: n, role: 'assistant', preview: `Pin ${n}`, pinned_at: '2026-12-20T09:00:00Z' })
const pal = { id: 'riri', profile: { name: 'Riri' } } as Pal

function mount(pins: MessagePin[]) {
  const ids = new Map<string, number>()
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, key, value] of JSON.parse(json)) {
        if (op === 'setCustomProp' && key === 'testId' && value) ids.set(value, id)
        if (op === 'destroyElement') for (const [name, at] of ids) if (at === id) ids.delete(name)
      }
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {},
  }
  let jump: PinJump | null = null
  const Probe = () => { jump = usePinJump(); return null }
  set({ open: { ...before, pins } })
  const root = createRoot(renderer)
  flushSync(() => root.render(<ThemeProvider><PinnedSection pal={pal} threadId="thread" /><Probe /></ThemeProvider>))
  return {
    rows: () => [...ids.keys()].filter((id) => id.startsWith('pal-detail-pin-')).map((id) => id.slice('pal-detail-pin-'.length)),
    has: (id: string) => ids.has(id),
    click: (id: string) => flushSync(() => handleGpuixEvent({ elementId: ids.get(id), eventType: 'click' }, renderer)),
    jump: () => jump,
    close: () => flushSync(() => root.render(null)),
  }
}

test('a Pal shows its newest pins first, the rest on demand, and a row jumps to its message', () => {
  const view = mount([1, 2, 3, 4, 5, 6].map(pin))
  try {
    expect(view.rows()).toEqual(['m6', 'm5', 'm4', 'm3'])
    view.click('pal-detail-pins-all')
    expect(view.rows()).toHaveLength(6)
    view.click('pal-detail-pin-m1')
    expect(view.jump()).toMatchObject({ threadId: 'thread', pin: { message_id: 'm1', seq: 1 } })
  } finally { view.close() }
})

test('a Pal with no pins shows no rows and nothing to expand', () => {
  const view = mount([])
  try {
    expect(view.rows()).toEqual([])
    expect(view.has('pal-detail-pins')).toBe(true)
    expect(view.has('pal-detail-pins-all')).toBe(false)
  } finally { view.close() }
})
