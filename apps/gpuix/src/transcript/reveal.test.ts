import { expect, test } from 'bun:test'
import { LIVE_BUFFER_MS, smoothAdvance } from '../shared/lib/smoothStream.ts'
import { advanceReveal, revealBoundary } from './reveal.ts'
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

test('live reveal covers burst gaps and drains a paused 25 Hz stream within 800 ms', () => {
  let state = advanceReveal(null, '', 0)
  const target = 'a'.repeat(4500)
  for (let at = 66; at < 6000; at += 66) {
    const text = target.slice(0, Math.floor(at / 40) * 30)
    const expected = smoothAdvance(state, text.length, 66, false)
    state = advanceReveal(state, text, at)
    expect(state.shown).toBe(expected.shown)
  }
  state = advanceReveal(state, target, 6000)
  for (let gap = 66; gap <= 800; gap += 66) {
    const expected = smoothAdvance(state, target.length, 66, false)
    state = advanceReveal(state, target, 6000 + gap)
    if (gap < LIVE_BUFFER_MS) expect(state.shown).toBe(expected.shown)
  }
  expect(state.shown).toBe(target.length)
  const resumed = advanceReveal(state, target + ' more', 6900)
  expect(resumed.shown).toBe(smoothAdvance(state, target.length + 5, 6900 - state.at, false).shown)
})
