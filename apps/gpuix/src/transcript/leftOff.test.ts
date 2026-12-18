import { describe, expect, test } from 'bun:test'
import { leftOffAfter, withMark } from './leftOff.ts'

const turns = (...ids: string[]) => ids.map((turnId, i) => ({ turnId, last: (i + 1) * 10 }))
const mark = (turnId: string, seq?: number) => ({ turnId, at: 7, ...(seq === undefined ? {} : { seq }) })
const last = (turn: { last: number }) => turn.last

describe('leftOffAfter', () => {
  test('marks the last seen turn when newer turns follow', () => {
    expect(leftOffAfter(turns('a', 'b', 'c', 'd'), mark('b'))).toEqual({ turnId: 'b', newer: 2, at: 7 })
  })
  test('no line when nothing new arrived', () => {
    expect(leftOffAfter(turns('a', 'b'), mark('b'))).toBeNull()
  })
  test('no line for a first visit or a turn not loaded (older page, rewound)', () => {
    expect(leftOffAfter(turns('a', 'b'), null)).toBeNull()
    expect(leftOffAfter(turns('a', 'b'), mark('gone'))).toBeNull()
  })
  test('a turn seen to its end keeps the line under it', () => {
    expect(leftOffAfter(turns('a', 'b', 'c'), mark('b', 20), last)?.turnId).toBe('b')
  })
  test('a turn that kept going after the reader left moves the line above it', () => {
    expect(leftOffAfter(turns('a', 'b', 'c'), mark('b', 15), last)).toEqual({ turnId: 'a', newer: 2, at: 7 })
    expect(leftOffAfter(turns('a', 'b'), mark('a', 5), last)).toBeNull()
  })
})

describe('withMark', () => {
  test('replaces a thread mark', () => {
    expect(withMark({ t1: { turnId: 'a', at: 1 } }, 't1', { turnId: 'b', at: 2 })).toEqual({ t1: { turnId: 'b', at: 2 } })
  })
  test('drops the least recently seen past the cap', () => {
    const next = withMark({ old: { turnId: 'a', at: 1 }, mid: { turnId: 'b', at: 5 } }, 'new', { turnId: 'c', at: 9 }, 2)
    expect(Object.keys(next).sort()).toEqual(['mid', 'new'])
  })
})
