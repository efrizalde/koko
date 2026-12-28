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

interface ProbeProps { key: string; line: string; shown: boolean }

function mount(initial: ProbeProps) {
  let spoken = ''
  let props = initial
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
  const until = async (want: string) => {
    const deadline = Date.now() + 2500
    while (spoken !== want && Date.now() < deadline) await settle(20)
    expect(spoken).toBe(want)
    return Date.now()
  }
  render()
  return {
    get spoken() { return spoken },
    settle,
    until,
    show(next: Partial<ProbeProps>) { props = { ...props, ...next }; render() },
    unmount() { flushSync(() => root.render(null)) },
  }
}

test('answering right after the fill keeps the line for its hold, then the next offer with the same words clears and fills', async () => {
  const probe = mount({ key: 'offer-a', line: 'Same words.', shown: true })
  try {
    const filledAt = await probe.until('Same words.')
    answerAccountOfferSpoken('offer-a')
    probe.show({ key: 'offer-b' })
    await probe.settle(200)
    expect(probe.spoken).toBe('Same words.')
    const clearedAt = await probe.until('')
    expect(clearedAt - filledAt).toBeGreaterThanOrEqual(500)
    await probe.until('Same words.')
  } finally {
    probe.unmount()
  }
})

test('hiding and updated words during the hold keep the filled line, then the update fills', async () => {
  const probe = mount({ key: 'offer-a', line: 'First words.', shown: true })
  try {
    await probe.until('First words.')
    probe.show({ shown: false })
    await probe.settle(120)
    expect(probe.spoken).toBe('First words.')
    probe.show({ shown: true, line: 'Updated words.' })
    await probe.settle(120)
    expect(probe.spoken).toBe('First words.')
    await probe.until('')
    await probe.until('Updated words.')
    // Delivered and hidden past the hold: the return stays silent.
    await probe.until('')
    probe.show({ shown: false })
    await probe.settle(20)
    probe.show({ shown: true })
    await probe.settle(120)
    expect(probe.spoken).toBe('')
  } finally {
    probe.unmount()
  }
})

test('hiding before the fill waits for the return, answering before the fill silences', async () => {
  const probe = mount({ key: 'offer-a', line: 'First offer.', shown: true })
  try {
    probe.show({ shown: false })
    await probe.settle(120)
    expect(probe.spoken).toBe('')
    probe.show({ shown: true })
    await probe.until('First offer.')
    await probe.until('')

    probe.show({ key: 'offer-b', line: 'Second offer.' })
    answerAccountOfferSpoken('offer-b')
    probe.show({ shown: false })
    await probe.settle(120)
    expect(probe.spoken).toBe('')
    probe.show({ shown: true })
    await probe.settle(120)
    expect(probe.spoken).toBe('')
  } finally {
    probe.unmount()
  }
})
