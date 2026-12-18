import { describe, expect, test } from 'bun:test'
import { createSharedPanelWidth, normalizeSharedPanelWidth, type SharedPanelWidth } from './sharedWidth.ts'

function harness(initial: unknown = undefined) {
  const writes: SharedPanelWidth[] = []
  let told = 0
  let reject = false
  let scheduled: (() => void) | null = null
  const shared = createSharedPanelWidth({
    read: () => initial,
    write: (value) => { if (reject) throw new Error('read-only'); writes.push(value) },
    tell: () => { told++ },
    schedule: (fn) => { scheduled = fn; return fn },
    cancel: () => { scheduled = null },
  })
  return { shared, writes, told: () => told, reject: (next: boolean) => { reject = next }, runScheduled: () => { const fn = scheduled; scheduled = null; fn?.() } }
}

describe('shared panel width', () => {
  test('defaults off and corrupt values normalize to off with no width', () => {
    expect(normalizeSharedPanelWidth(undefined)).toEqual({ enabled: false, width: null })
    expect(normalizeSharedPanelWidth({ enabled: 'yes', width: 'wide' })).toEqual({ enabled: false, width: null })
    expect(normalizeSharedPanelWidth({ enabled: true, width: 9000 })).toEqual({ enabled: true, width: 1600 })
    expect(harness().shared.get()).toEqual({ enabled: false, width: null })
  })

  test('first turn-on seeds from the current thread, off keeps the width, back on reuses it', () => {
    const { shared, writes, told } = harness()
    shared.setEnabled(true, 720)
    expect(shared.get()).toEqual({ enabled: true, width: 720 })
    shared.setWidth(900)
    shared.flush()
    shared.setEnabled(false)
    expect(shared.get()).toEqual({ enabled: false, width: 900 })
    shared.setEnabled(true, 500)
    expect(shared.get()).toEqual({ enabled: true, width: 900 })
    expect(writes).toEqual([
      { enabled: true, width: 720 },
      { enabled: true, width: 900 },
      { enabled: false, width: 900 },
      { enabled: true, width: 900 },
    ])
    expect(told()).toBe(4)
  })

  test('a resize applies at once and saves once when the drag pauses or ends', () => {
    const { shared, writes, runScheduled } = harness({ enabled: true, width: 600 })
    const seen: (number | null)[] = []
    shared.subscribe(() => seen.push(shared.get().width))
    shared.setWidth(640)
    shared.setWidth(680)
    expect(shared.get().width).toBe(680)
    expect(writes).toEqual([])
    runScheduled()
    expect(writes).toEqual([{ enabled: true, width: 680 }])
    expect(seen).toEqual([640, 680])
  })

  test('a width write storage rejects is kept for the session and retried, without telling other windows', () => {
    const { shared, writes, told, reject } = harness({ enabled: true, width: 600 })
    reject(true)
    shared.setWidth(900)
    shared.flush()
    expect(shared.get()).toEqual({ enabled: true, width: 900 })
    expect(writes).toEqual([])
    expect(told()).toBe(0)
    reject(false)
    shared.flush()
    expect(writes).toEqual([{ enabled: true, width: 900 }])
    expect(told()).toBe(1)
  })

  test('turning the setting on or off still surfaces a rejected write, unchanged', () => {
    const { shared, reject } = harness()
    reject(true)
    expect(() => shared.setEnabled(true, 720)).toThrow('read-only')
    expect(shared.get()).toEqual({ enabled: false, width: null })
  })

  test('another window\u2019s saved value is adopted and a pending local width gives way', () => {
    const { shared, writes, runScheduled } = harness({ enabled: true, width: 600 })
    shared.setWidth(700)
    shared.reload({ enabled: false, width: 820 })
    expect(shared.get()).toEqual({ enabled: false, width: 820 })
    runScheduled()
    shared.flush()
    expect(writes).toEqual([])
    shared.reload({ enabled: false, width: 820 })
    expect(shared.get()).toEqual({ enabled: false, width: 820 })
  })

  test('resizing while off records nothing', () => {
    const { shared, writes } = harness({ enabled: false, width: 600 })
    shared.setWidth(900)
    shared.flush()
    expect(shared.get()).toEqual({ enabled: false, width: 600 })
    expect(writes).toEqual([])
  })
})
