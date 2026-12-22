import { expect, test } from 'bun:test'
import { LIVE_BUFFER_MS, MAX_CPS, MAX_FRAME_MS, smoothAdvance } from '../shared/lib/smoothStream.ts'
import { advanceReveal, revealBoundary, type RevealState } from './reveal.ts'

test('word reveal stays monotonic, preserves surrogate pairs, and reaches exact final text', () => {
  for (const text of ['One pleasant sentence.', '🌿🤝🌱 unicode', 'averylongunbrokentokenwithoutspaces', '漢字仮名交じり文']) {
    let previous = 0
    for (let i = 0; i <= text.length; i++) {
      const end = revealBoundary(text, i)
      expect(end).toBeGreaterThanOrEqual(previous)
      expect(end).toBeLessThanOrEqual(i)
      expect(end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!)).toBe(false)
      previous = end
    }
    expect(text.slice(0, previous)).toBe(text)
  }
  expect(revealBoundary('One pleasant sentence.', 8)).toBe(4)
})

test('sustained 25 Hz high throughput catches up and shows LastMarker within 100 ms', () => {
  const delta = (i: number) => ` **Step ${i}** with inline code. `
  for (const tick of [66, 16]) {
    const arrivals: { at: number; target: string }[] = []
    let target = 'First marker '
    for (let i = 0; i < 150; i++) {
      target += delta(i)
      arrivals.push({ at: i * 40, target })
    }
    const markerAt = 149 * 40 + 1
    target += ' LastMarker'
    arrivals.push({ at: markerAt, target })
    const markerEnd = target.length

    let state: RevealState | null = null
    let index = 0
    let shownTarget = ''
    let markerSeenAt: number | null = null
    let previousShown = 0
    let previousVisible = 0
    let previousAt = 0
    let steadyTicks = 0
    let steadyAdvance = 0
    let steadySquares = 0
    let stalls = 0
    expect(markerEnd).toBeGreaterThan(0)

    for (let at = tick; at <= markerAt + 1000; at += tick) {
      while (index < arrivals.length && arrivals[index]!.at <= at) {
        shownTarget = arrivals[index]!.target
        index++
      }
      const prior = state
      state = advanceReveal(state, shownTarget, at)
      const visible = revealBoundary(shownTarget, state.shown)
      expect(state.shown).toBeGreaterThanOrEqual(previousShown)
      expect(state.shown).toBeLessThanOrEqual(shownTarget.length)
      expect(state.vel).toBeLessThanOrEqual(MAX_CPS / 1000 + 1e-9)
      if (prior) {
        const dt = Math.min(at - previousAt, MAX_FRAME_MS)
        expect(state.shown - previousShown).toBeLessThanOrEqual((MAX_CPS / 1000) * dt + 1e-9)
        if (at >= 2000 && at < markerAt) {
          const advance = state.shown - previousShown
          steadyTicks++
          steadyAdvance += advance
          steadySquares += advance * advance
          if (visible === previousVisible && shownTarget.length > visible) stalls++
        }
      }
      if (markerSeenAt === null && visible >= markerEnd) markerSeenAt = at
      previousShown = state.shown
      previousVisible = visible
      previousAt = at
      if (markerSeenAt !== null) break
    }

    expect(markerSeenAt).not.toBeNull()
    expect(markerSeenAt! - markerAt).toBeLessThan(100)
    expect(stalls).toBe(0)
    const mean = steadyAdvance / steadyTicks
    const deviation = Math.sqrt(Math.max(0, steadySquares / steadyTicks - mean * mean))
    expect(deviation / mean).toBeLessThan(0.35)
  }
})

test('adaptive catch-up keeps Unicode output monotonic and never splits surrogate pairs', () => {
  const arrivals: { at: number; target: string }[] = []
  let target = ''
  for (let i = 0; i < 150; i++) {
    target += `🌿漢字 **Step ${i}** `
    arrivals.push({ at: i * 40, target })
  }
  let state: RevealState | null = null
  let index = 0
  let shownTarget = ''
  let previousShown = 0
  let previousVisible = 0
  for (let at = 66; at <= 6500; at += 66) {
    while (index < arrivals.length && arrivals[index]!.at <= at) {
      shownTarget = arrivals[index]!.target
      index++
    }
    state = advanceReveal(state, shownTarget, at)
    const visible = revealBoundary(shownTarget, state.shown)
    expect(state.shown).toBeGreaterThanOrEqual(previousShown)
    expect(visible).toBeGreaterThanOrEqual(previousVisible)
    expect(visible > 0 && /[\uD800-\uDBFF]/.test(shownTarget[visible - 1]!)).toBe(false)
    previousShown = state.shown
    previousVisible = visible
  }
  expect(state!.shown).toBe(shownTarget.length)
})

function expectOrdinarySmoothing(arrivals: { at: number; target: string }[]): void {
  let state: RevealState | null = null
  let expected = { shown: 0, vel: 0 }
  let index = 0
  let target = ''
  const end = arrivals.at(-1)!.at + 1000
  for (let at = 66; at <= end; at += 66) {
    while (index < arrivals.length && arrivals[index]!.at <= at) {
      target = arrivals[index]!.target
      index++
    }
    const previous = state
    state = advanceReveal(previous, target, at)
    if (!previous) {
      expected = { shown: target.length, vel: 0 }
      continue
    }
    const receivedAt = previous.target === target ? previous.receivedAt : at
    const paused = at - receivedAt >= LIVE_BUFFER_MS
    expected = smoothAdvance(expected, target.length, at - previous.at, paused)
    expect(state.shown).toBe(expected.shown)
    expect(state.vel).toBe(expected.vel)
  }
}

test('short bursts, low rates and irregular gaps keep the shared live smoothing', () => {
  {
    const arrivals: { at: number; target: string }[] = []
    let target = 'First marker '
    for (let i = 0; i < 10; i++) {
      target += ` **Step ${i}** with inline code. `
      arrivals.push({ at: i * 40, target })
    }
    expectOrdinarySmoothing(arrivals)
  }
  {
    const arrivals: { at: number; target: string }[] = []
    let target = 'Start '
    for (let i = 0; i < 20; i++) {
      target += 'a word in a slow stream '
      arrivals.push({ at: i * 200, target })
    }
    expectOrdinarySmoothing(arrivals)
  }
  {
    const arrivals: { at: number; target: string }[] = []
    let target = 'Start '
    for (let i = 0; i < 20; i++) {
      for (const gap of [40, 160]) {
        target += ' **Step x** with inline code. '
        arrivals.push({ at: arrivals.length === 0 ? gap : arrivals.at(-1)!.at + gap, target })
      }
    }
    expectOrdinarySmoothing(arrivals)
  }
})

test('live reveal drains a paused 25 Hz stream within 800 ms and resumes from rest', () => {
  let state = advanceReveal(null, '', 0)
  const target = 'a'.repeat(4500)
  for (let at = 66; at < 6000; at += 66) {
    const text = target.slice(0, Math.floor(at / 40) * 30)
    state = advanceReveal(state, text, at)
  }
  state = advanceReveal(state, target, 6000)
  for (let gap = 66; gap <= 800; gap += 66) {
    state = advanceReveal(state, target, 6000 + gap)
  }
  expect(state.shown).toBe(target.length)
  const resumed = advanceReveal(state, target + ' more', 6900)
  expect(resumed.shown).toBe(smoothAdvance(state, target.length + 5, 6900 - state.at, false).shown)
})

test('a long gap after adaptive catch-up returns to ordinary smoothing without stale pace', () => {
  const arrivals: { at: number; target: string }[] = []
  let target = 'First marker '
  for (let i = 0; i < 150; i++) {
    target += ` **Step ${i}** with inline code. `
    arrivals.push({ at: i * 40, target })
  }
  let state: RevealState | null = null
  let index = 0
  let shownTarget = ''
  const last = 149 * 40
  for (let at = 66; at <= last + 900; at += 66) {
    while (index < arrivals.length && arrivals[index]!.at <= at) {
      shownTarget = arrivals[index]!.target
      index++
    }
    state = advanceReveal(state, shownTarget, at)
  }
  expect(state!.shown).toBe(shownTarget.length)
  expect(state!.vel).toBe(0)
  const resumedTarget = shownTarget + ' after the pause'
  const resumed = advanceReveal(state, resumedTarget, last + 966)
  const expected = smoothAdvance(state!, resumedTarget.length, last + 966 - state!.at, false)
  expect(resumed.shown).toBe(expected.shown)
  expect(resumed.vel).toBe(expected.vel)
})
