import { describe, expect, test } from 'bun:test'
import { workCapsules, type WorkCapsuleState } from './workCapsules.ts'

const base: WorkCapsuleState = { goalText: null, goalPaused: false, planDone: 0, planTotal: 0, planShowing: false }

describe('workCapsules', () => {
  test('no goal and no plan is no row', () => {
    expect(workCapsules(base)).toEqual([])
  })

  test('a goal reads as its text, paused named first', () => {
    expect(workCapsules({ ...base, goalText: 'Ship the composer' })).toEqual([
      { kind: 'goal', label: 'Ship the composer', spoken: 'Goal: Ship the composer', muted: false },
    ])
    expect(workCapsules({ ...base, goalText: 'Ship the composer', goalPaused: true })).toEqual([
      { kind: 'goal', label: 'Paused · Ship the composer', spoken: 'Paused goal: Ship the composer', muted: true },
    ])
  })

  test('an unfinished plan keeps a capsule while its strip is gone', () => {
    expect(workCapsules({ ...base, planDone: 2, planTotal: 5 })).toEqual([
      { kind: 'plan', label: 'Plan 2/5', spoken: 'Plan, 2 of 5 done. Show tasks' },
    ])
  })

  test('the strip on screen or a finished plan leaves no plan capsule', () => {
    expect(workCapsules({ ...base, planDone: 2, planTotal: 5, planShowing: true })).toEqual([])
    expect(workCapsules({ ...base, planDone: 5, planTotal: 5 })).toEqual([])
  })

  test('goal and plan sit in one row, goal first', () => {
    expect(workCapsules({ ...base, goalText: 'Ship it', planDone: 1, planTotal: 3 }).map(c => c.kind))
      .toEqual(['goal', 'plan'])
  })
})
