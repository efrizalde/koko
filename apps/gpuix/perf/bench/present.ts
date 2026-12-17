import { distribution } from './model.ts'

// A proxy for outstanding work on one swap chain. PresentMon measures completion
// relative to Present(), not when the driver queued each command buffer.
export function presentationOverlap(columns: string[], rows: string[][]) {
  const start = columns.indexOf('TimeInMs')
  const latency = columns.indexOf('MsRenderPresentLatency')
  if (start < 0 || latency < 0) throw Error('Missing GPU timing columns')
  const pending: number[] = []
  const depths: number[] = []
  const gaps: number[] = []
  let over20 = 0
  let followedWithin6 = 0
  let previousInterval = 0
  let previous: number | undefined
  for (const row of rows) {
    const at = Number(row[start])
    const ms = Number(row[latency])
    if (!Number.isFinite(at) || !Number.isFinite(ms) || ms < 0 || (previous != null && at < previous)) {
      throw Error('Incomplete or unordered GPU timing data')
    }
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i]! <= at) pending.splice(i, 1)
    }
    if (previous != null) {
      const interval = at - previous
      if (interval > 33) gaps.push(pending.length)
      if (interval > 20) over20++
      if (previousInterval > 20 && interval < 6) followedWithin6++
      previousInterval = interval
    }
    depths.push(pending.length)
    pending.push(at + ms)
    previous = at
  }
  return {
    pendingAtPresent: distribution(depths),
    withPending: depths.filter(n => n > 0).length,
    gapsOver33: gaps.length,
    gapsWithPending: gaps.filter(n => n > 0).length,
    over20, followedWithin6,
  }
}
