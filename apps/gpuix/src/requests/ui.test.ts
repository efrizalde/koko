import { afterEach, expect, test } from 'bun:test'
import { forgetCardUi, getCardUi, patchCardUi, retainCardUi } from './ui.ts'

afterEach(() => forgetCardUi('approval-a'))

test('one pane leaving keeps the sending row for the remaining pane', () => {
  const leavePaneA = retainCardUi('approval-a')
  const leavePaneB = retainCardUi('approval-a')
  // A decline row that landed stays sending in both panes. Pane A leaving
  // must not forget it, or pane B would show live rows and Escape could
  // press over the terminal decline.
  patchCardUi('approval-a', { sending: 2, note: false, error: '' })
  leavePaneA()
  expect(getCardUi('approval-a').sending).toBe(2)
  leavePaneB()
  expect(getCardUi('approval-a').sending).toBeNull()
})
