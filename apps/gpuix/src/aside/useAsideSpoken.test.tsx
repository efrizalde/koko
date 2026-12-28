import { afterEach, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { asideAnsweredLine, resetAsideSpoken } from './asideSpoken.ts'
import type { Aside } from './store.ts'
import { useAsideSpoken } from './useAsideSpoken.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
// The headless reconciler is internal to GPUIX and has no public import path.
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

afterEach(resetAsideSpoken)

test('two queued answered lines each hold long enough to announce', async () => {
  const cards: Aside[] = [
    { id: 'aside-first', threadId: 'thread-a', question: 'first', state: 'answered', answer: 'one', running: true },
    { id: 'aside-second', threadId: 'thread-a', question: 'second', state: 'answered', answer: 'two', running: false },
  ]
  let spoken = ''
  function Probe() {
    spoken = useAsideSpoken(cards)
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
    expect(spoken).toBe(asideAnsweredLine(true))
    const filledAt = Date.now()

    // The old same-tick delivery cleared this label and filled the second
    // line about 50ms later. It must still be present well after that.
    await settle(250)
    expect(spoken).toBe(asideAnsweredLine(true))

    const deadline = Date.now() + 2000
    while (spoken === asideAnsweredLine(true) && Date.now() < deadline) await settle(25)
    expect(Date.now() - filledAt).toBeGreaterThanOrEqual(500)
    expect(spoken).toBe('')

    while (spoken !== asideAnsweredLine(false) && Date.now() < deadline) await settle(25)
    expect(spoken).toBe(asideAnsweredLine(false))
  } finally {
    flushSync(() => root.render(null))
  }
})
