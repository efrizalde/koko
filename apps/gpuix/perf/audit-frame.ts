// Run with bun perf/audit-frame.ts from apps/gpuix. Measures automation visibility, not physical display latency.
import { launchFixture } from '../native/frame-harness.ts'
import { Telemetry } from './bench/telemetry.ts'
import { join } from 'node:path'

function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  if (!sorted.length) throw new Error('No samples. Check the patched native addon and frame logging.')
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1]!
  return { n: sorted.length, p50: percentile(.5), p95: percentile(.95), max: percentile(1), over33: sorted.filter(v => v > 33).length }
}

const telemetry = new Telemetry()
const start = performance.now()
const f = await launchFixture(join(import.meta.dir, 'audit-frame-lab.tsx'), {
  NODE_ENV: 'production', KOKO_FRAME_COSTS: '1', KOKO_FRAME_TIMES: '1', GPUIX_BACKGROUND: '1',
}, telemetry.stderr)
try {
  const root = await f.app.getByTestId('ready').element()
  const readyMs = performance.now() - start
  const mark = telemetry.submissions.length
  const input = []
  for (let i = 1; i <= 180; i++) {
    const t = performance.now()
    await f.app.call('keyDown', { elementId: root.id, key: 'a' })
    await f.app.getByTestId('counter-' + i).waitFor({ timeoutMs: 3000 })
    input.push(performance.now() - t)
  }
  const ts = telemetry.submissions.slice(mark).map(s => s.native)
  const intervals = ts.slice(1).map((t, i) => t - ts[i]!)
  console.log(JSON.stringify({ readyMs, render: telemetry.costs.length ? summary(telemetry.costs.map(c => c.render)) : null, input: summary(input), frames: summary(intervals),
    fps: intervals.length * 1000 / (ts.at(-1)! - ts[0]!), overBudget: intervals.filter(v => v > 1000 / 60).length }))
} finally {
  await f.close()
}
