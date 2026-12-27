import { expect, test } from 'bun:test'
import { describePalSpoken } from './describePalSpoken.ts'

test('describe Pal speaks writing, ready, applied, and failure once', () => {
  expect(describePalSpoken({ busy: false, draftName: null, error: '', applied: false })).toBe('')
  expect(describePalSpoken({ busy: true, draftName: 'Old', error: '', applied: true })).toBe('Writing a draft.')
  expect(describePalSpoken({ busy: false, draftName: 'Momo', error: '', applied: false })).toBe('Draft ready: Momo.')
  expect(describePalSpoken({ busy: false, draftName: 'Momo', error: '', applied: true })).toBe('Draft applied. Change anything below.')
  expect(describePalSpoken({ busy: false, draftName: 'Momo', error: 'Could not write a draft.', applied: false })).toBe('Could not write a draft.')
})
