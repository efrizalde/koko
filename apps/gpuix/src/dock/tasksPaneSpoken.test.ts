import { describe, expect, test } from 'bun:test'
import { tasksPaneSpoken } from './tasksPaneSpoken.ts'

const none = { loaded: true, failed: false, total: 0, shown: 0, sections: [] }

describe('tasksPaneSpoken', () => {
  test('loading and failed empty stay silent beside their spoken sources, empty speaks the visible copy', () => {
    expect(tasksPaneSpoken({ ...none, loaded: false })).toBe('')
    expect(tasksPaneSpoken({ ...none, failed: true })).toBe('')
    expect(tasksPaneSpoken(none)).toBe('No open tasks. Tasks for this project appear here.')
  })

  test('settled line names sections on screen, singular and plural', () => {
    expect(tasksPaneSpoken({ ...none, total: 3, shown: 3, sections: [{ label: 'Running', count: 1 }, { label: 'To do', count: 2 }] }))
      .toBe('Tasks ready. 3 open tasks. 1 Running, 2 To do.')
    expect(tasksPaneSpoken({ ...none, total: 1, shown: 1, sections: [{ label: 'Inbox', count: 1 }] }))
      .toBe('Tasks ready. 1 open task. 1 Inbox.')
  })

  test('capped list names shown of total, failure beside rows keeps the count', () => {
    const capped = { ...none, total: 63, shown: 50, sections: [{ label: 'Running', count: 4 }, { label: 'To do', count: 59 }] }
    expect(tasksPaneSpoken(capped)).toBe('Tasks ready. 50 of 63 open tasks shown. 4 Running, 59 To do.')
    expect(tasksPaneSpoken({ ...capped, failed: true })).toBe('Tasks ready. 50 of 63 open tasks shown. 4 Running, 59 To do.')
  })
})
