import { describe, expect, test } from 'bun:test'
import { activitySpoken, NO_BACKGROUND_WORK, NO_BACKGROUND_WORK_DETAIL } from './activitySpoken.ts'

describe('activitySpoken', () => {
  test('loading speaks, a failed empty load stays silent beside its alert', () => {
    expect(activitySpoken(false, false, 0, 0)).toBe('Loading background work.')
    expect(activitySpoken(false, false, 2, 1)).toBe('Loading background work.')
    expect(activitySpoken(true, true, 0, 0)).toBe('')
  })

  test('empty speaks the shared empty state word for word', () => {
    expect(activitySpoken(true, false, 0, 0)).toBe(`${NO_BACKGROUND_WORK}. ${NO_BACKGROUND_WORK_DETAIL}`)
  })

  test('settled rows speak counts by section, singular and plural', () => {
    expect(activitySpoken(true, false, 1, 0)).toBe('1 background task. 1 active.')
    expect(activitySpoken(true, false, 0, 2)).toBe('2 background tasks. 2 recent.')
    expect(activitySpoken(true, false, 2, 3)).toBe('5 background tasks. 2 active, 3 recent.')
    expect(activitySpoken(true, true, 1, 1)).toBe('2 background tasks. 1 active, 1 recent.')
  })
})
