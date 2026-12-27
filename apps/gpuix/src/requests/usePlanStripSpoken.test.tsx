import { afterEach, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { planStripKey, resetPlanStripSpoken } from './planStripSpoken.ts'
import { usePlanStripSpoken } from './usePlanStripSpoken.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
// The headless reconciler is internal to GPUIX and has no public import path.
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

afterEach(resetPlanStripSpoken)

test('a filled line holds through rapid steps, then the newest step speaks', async () => {
  const key = planStripKey('thread-hook', 'turn-1')
  const first = 'Tasks, 0 of 3 done. Now: Reading the code.'
  const second = 'Tasks, 1 of 3 done. Now: Running the tests.'
  const third = 'Tasks, 2 of 3 done. Now: Writing the summary.'
  let line = first
  let spoken = ''
  function Probe() {
    spoken = usePlanStripSpoken(key, line)
    return null
  }
  const root = createRoot({ applyBatch() { return [] } })
  const settle = async (ms: number) => {
    await Bun.sleep(ms)
    flushSync(() => {})
    await Bun.sleep(1)
    flushSync(() => {})
  }
  try {
    flushSync(() => root.render(<Probe />))
    await settle(80)
    expect(spoken).toBe(first)
    const filledAt = Date.now()

    // Two steps land during the hold. The filled line must not clear at
    // once, and the middle step coalesces away.
    line = second
    flushSync(() => root.render(<Probe />))
    await settle(120)
    expect(spoken).toBe(first)
    line = third
    flushSync(() => root.render(<Probe />))
    await settle(120)
    expect(spoken).toBe(first)

    const deadline = Date.now() + 2500
    while (spoken === first && Date.now() < deadline) await settle(25)
    expect(Date.now() - filledAt).toBeGreaterThanOrEqual(500)
    expect(spoken).toBe('')
    while (spoken !== third && Date.now() < deadline) await settle(25)
    expect(spoken).toBe(third)
  } finally {
    flushSync(() => root.render(null))
  }
})
