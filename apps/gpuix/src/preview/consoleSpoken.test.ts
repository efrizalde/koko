import { describe, expect, test } from 'bun:test'
import { consoleSpoken } from './consoleSpoken.ts'

describe('preview console spoken results', () => {
  test('browsing All stays silent', () => {
    expect(consoleSpoken({ filter: 'all', count: 5, dropped: 0, emptyText: 'Nothing logged yet.' })).toBe('')
    expect(consoleSpoken({ filter: 'all', count: 0, dropped: 0, emptyText: 'Nothing logged yet.' })).toBe('')
  })

  test('a narrowed level speaks its shown count', () => {
    expect(consoleSpoken({ filter: 'log', count: 1, dropped: 0, emptyText: 'Nothing at this level.' })).toBe('1 log entry shown.')
    expect(consoleSpoken({ filter: 'warn', count: 2, dropped: 0, emptyText: 'Nothing at this level.' })).toBe('2 warnings shown.')
    expect(consoleSpoken({ filter: 'error', count: 3, dropped: 1, emptyText: 'Nothing at this level.' }))
      .toBe('3 errors shown. 1 earlier entry dropped.')
  })

  test('no entries speaks the shared empty line', () => {
    expect(consoleSpoken({ filter: 'error', count: 0, dropped: 0, emptyText: 'Nothing at this level.' })).toBe('Nothing at this level.')
    expect(consoleSpoken({ filter: 'warn', count: 0, dropped: 0, emptyText: 'Console output is not available for this page.' }))
      .toBe('Console output is not available for this page.')
  })
})
