import { afterEach, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { answerOutsideFileSpoken, resetOutsideFileSpoken } from './outsideFileSpoken.ts'
import { useOutsideFileSpoken } from './useOutsideFileSpoken.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
// The headless reconciler is internal to GPUIX and has no public import path.
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

afterEach(resetOutsideFileSpoken)

interface ProbeProps { key: number; line: string; shown: boolean }

function mount(initial: ProbeProps) {
  let spoken = ''
  let props = initial
  function Probe() {
    spoken = useOutsideFileSpoken(props.key, props.line, props.shown)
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

test('answering right after the fill keeps the line for its hold, then the same question clears and fills again', async () => {
  const probe = mount({ key: 1, line: 'Same words.', shown: true })
  try {
    const filledAt = await probe.until('Same words.')
    answerOutsideFileSpoken(1)
    probe.show({ key: 2 })
    await probe.settle(200)
    expect(probe.spoken).toBe('Same words.')
    const clearedAt = await probe.until('')
    expect(clearedAt - filledAt).toBeGreaterThanOrEqual(500)
    await probe.until('Same words.')
  } finally {
    probe.unmount()
  }
})

test('answering or replacing before the fill silences that question', async () => {
  const probe = mount({ key: 1, line: 'First question.', shown: true })
  try {
    answerOutsideFileSpoken(1)
    probe.show({ shown: false })
    await probe.settle(120)
    expect(probe.spoken).toBe('')

    probe.show({ key: 2, line: 'Second question.', shown: true })
    probe.show({ key: 3, line: 'Third question.' })
    await probe.settle(120)
    expect(probe.spoken).toBe('Third question.')
  } finally {
    probe.unmount()
  }
})
