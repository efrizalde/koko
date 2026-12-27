import { afterEach, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { answerAccountOfferSpoken, resetAccountOfferSpoken } from './accountOfferSpoken.ts'
import { useAccountOfferSpoken } from './useAccountOfferSpoken.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
// The headless reconciler is internal to GPUIX and has no public import path.
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

afterEach(resetAccountOfferSpoken)

test('hiding waits, answering silences, delivery never repeats, the next offer holds', async () => {
  let spoken = ''
  let props = { key: 'offer-a', line: 'First offer.', shown: true }
  function Probe() {
    spoken = useAccountOfferSpoken(props.key, props.line, props.shown)
    return null
  }
  const root = createRoot({ applyBatch() { return [] } })
  const render = () => flushSync(() => root.render(<Probe />))
  const settle = async (ms: number) => {
    await Bun.sleep(ms)
    flushSync(() => {})
    await Bun.sleep(1)
    flushSync(() => {})
  }
  try {
    // Hidden before the fill: nothing speaks while hidden, the line
    // lands on return.
    render()
    props = { ...props, shown: false }
    render()
    await settle(90)
    expect(spoken).toBe('')
    props = { ...props, shown: true }
    render()
    await settle(90)
    expect(spoken).toBe('First offer.')
    const filledAt = Date.now()

    // Delivered, hidden, and back: silent.
    props = { ...props, shown: false }
    render()
    await settle(5)
    expect(spoken).toBe('')
    props = { ...props, shown: true }
    render()
    await settle(90)
    expect(spoken).toBe('')

    // The next offer clears first and fills only after the hold, even
    // with the same words.
    props = { key: 'offer-b', line: 'First offer.', shown: true }
    render()
    await settle(5)
    expect(spoken).toBe('')
    await settle(120)
    if (Date.now() - filledAt < 550) expect(spoken).toBe('')
    const deadline = Date.now() + 2000
    while (spoken !== 'First offer.' && Date.now() < deadline) await settle(25)
    expect(spoken).toBe('First offer.')

    // Answered before the fill: never speaks, even if shown again.
    props = { key: 'offer-c', line: 'Third offer.', shown: true }
    render()
    answerAccountOfferSpoken('offer-c')
    props = { ...props, shown: false }
    render()
    await settle(90)
    expect(spoken).toBe('')
    props = { ...props, shown: true }
    render()
    await settle(90)
    expect(spoken).toBe('')
  } finally {
    flushSync(() => root.render(null))
  }
})
