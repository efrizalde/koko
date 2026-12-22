import { describe, expect, test } from 'bun:test'
import { eventHint, eventShown, pauseLabel, rewindLabel } from './eventLines.ts'

describe('eventShown', () => {
  test('All shows everything; Important drops minor lines; None keeps only lines that hold content', () => {
    expect(['always', 'important', 'minor'].map((i) => eventShown('all', i as never))).toEqual([true, true, true])
    expect(['always', 'important', 'minor'].map((i) => eventShown('important', i as never))).toEqual([true, true, false])
    expect(['always', 'important', 'minor'].map((i) => eventShown('none', i as never))).toEqual([true, false, false])
  })
})

describe('pauseLabel', () => {
  const at = (h: number, m = 0) => new Date(2026, 11, 18, h, m).toISOString()
  test('three hours or more on one day', () => {
    expect(pauseLabel(at(9), at(12, 5))).toBe('3 hours later')
    expect(pauseLabel(at(8), at(19))).toBe('11 hours later')
  })
  test('nothing for a shorter gap, a new day (it has a date header), or a missing time', () => {
    expect(pauseLabel(at(9), at(11, 59))).toBeNull()
    expect(pauseLabel(at(22), new Date(2026, 11, 19, 9).toISOString())).toBeNull()
    expect(pauseLabel(undefined, at(12))).toBeNull()
    expect(pauseLabel('not a date', at(12))).toBeNull()
  })
})

describe('rewindLabel', () => {
  test('names the turns and whether the files went back', () => {
    expect(rewindLabel(3, true)).toBe('Reverted 3 turns')
    expect(rewindLabel(1, false)).toBe('Rewound 1 turn · files kept')
    expect(rewindLabel(0, true)).toBe('Reverted')
  })
})

describe('eventHint', () => {
  test('when, with who first when known', () => {
    const now = new Date().toISOString()
    expect(eventHint(now)).toStartWith('Today at ')
    expect(eventHint(now, 'Was main')).toStartWith('Was main · Today at ')
  })
  test('who alone without a time, nothing without either', () => {
    expect(eventHint(undefined, 'You')).toBe('You')
    expect(eventHint(undefined)).toBeUndefined()
  })
})
