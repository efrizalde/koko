/** Compare packaged Windows builds with the same wheel workload. CPU submissions are not display FPS. */
import { resolve } from 'node:path'
import { actionFixture } from '../../src/pulls/verify.fixture.ts'
import { launchFixture } from '../../src/requests/harness.ts'
import { Telemetry } from '../bench/telemetry.ts'
import { distribution } from '../bench/model.ts'

const [entry, out] = process.argv.slice(2)
if (!entry?.toLowerCase().endsWith('.exe')) throw Error('Usage: bun perf/typing/scroll.ts <Koko.exe> [results.json]')
const turns = 160
const events = 160
const fixture = actionFixture({ liveRouting: true, markdownTurns: turns })
const telemetry = new Telemetry()
let running: Awaited<ReturnType<typeof launchFixture>> | undefined
try {
  running = await launchFixture(resolve(entry), {
    ...fixture.env, KOKO_WHATS_NEW: '', KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_GPUIX_THREAD: fixture.threadId,
    KOKO_WINDOW_SIZE: '1280x800', KOKO_FRAME_TIMES: '1', KOKO_FRAME_COSTS: '1', KOKO_INPUT_FRAME_DRAW: '1',
  }, telemetry)
  const { app } = running
  await app.getByTestId('app-ready').waitFor({ timeoutMs: 15_000 })
  const lastVisible = async () => {
    const { text } = await app.call('getPaintedText', {})
    return [...String(text).matchAll(/Review item (\d+)/g)].map(m => Number(m[1])).at(-1)
  }
  const deadline = performance.now() + 8000
  while (await lastVisible() !== turns - 1) {
    if (performance.now() >= deadline) throw Error('Did not reach the end of the fixture transcript')
    await Bun.sleep(50)
  }
  const mark = telemetry.mark()
  const start = performance.now()
  const waits: number[] = []
  for (let i = 0; i < events; i++) {
    const sent = performance.now()
    await app.call('scrollWheel', { x: 810, y: 340, deltaX: 0, deltaY: 90, phase: i ? 'moved' : 'started' })
    waits.push(performance.now() - sent)
    await Bun.sleep(Math.max(1, start + (i + 1) * 1000 / 60 - performance.now()))
  }
  await app.call('scrollWheel', { x: 810, y: 340, deltaX: 0, deltaY: 0, phase: 'ended' })
  const elapsedMs = performance.now() - start
  const last = await lastVisible()
  const { frames, work, nativeInput } = telemetry.result(mark)
  if (last === undefined || last >= turns - 1 || frames.p95 === null) throw Error('Missing scroll movement or telemetry')
  const report = { entry, events, elapsedMs, turnsMoved: turns - 1 - last, rpcMs: distribution(waits), frames, work, nativeInput }
  if (out) await Bun.write(out, JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
} finally {
  try { await running?.close() } finally { fixture.close() }
}
