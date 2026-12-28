import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { ThemeProvider } from '../ui.tsx'
import { DiffBaseMenu } from './Diff.tsx'

test('the diff base picker pages a long branch list and searches beyond the visible page', () => {
  const h = harness()
  const bases = Array.from({ length: 100 }, (_, i) => ({ name: `feature/${i}`, committed_at: 0, is_current: false }))
  const picked: (string | null)[] = []
  try {
    h.render(<ThemeProvider><DiffBaseMenu bases={bases} base={null} automatic="main" onPick={(name) => { picked.push(name) }} /></ThemeProvider>)
    h.fire(h.find('diff-base-menu')!, { eventType: 'click' })
    expect(h.text()).toContain('feature/31')
    expect(h.text()).not.toContain('feature/32')
    expect(h.text()).toContain('1–32 of 100')
    h.fire(h.find('diff-base-next')!, { eventType: 'click' })
    expect(h.text()).toContain('feature/32')
    expect(h.text()).toContain('33–64 of 100')
    h.fire(h.find('diff-base-search')!, { eventType: 'change', value: 'feature/99' })
    h.fire(h.find('diff-base-item-feature/99')!, { eventType: 'click' })
    expect(picked).toEqual(['feature/99'])
  } finally {
    h.close()
  }
})

test('a short branch list stays a plain menu with no search or paging', () => {
  const h = harness()
  const bases = [
    { name: 'main', committed_at: 0, is_current: true },
    { name: 'release/1', committed_at: 0, is_current: false },
  ]
  try {
    h.render(<ThemeProvider><DiffBaseMenu bases={bases} base={null} automatic="main" onPick={() => {}} /></ThemeProvider>)
    h.fire(h.find('diff-base-menu')!, { eventType: 'click' })
    expect(h.text()).toContain('release/1')
    expect(h.find('diff-base-search')).toBeUndefined()
    expect(h.find('diff-base-next')).toBeUndefined()
  } finally {
    h.close()
  }
})

test('the diff base search finds a branch by its words in any order', () => {
  const h = harness()
  const bases = [
    ...Array.from({ length: 40 }, (_, i) => ({ name: `feature/${i}`, committed_at: 0, is_current: false })),
    { name: 'fix-login', committed_at: 0, is_current: false },
  ]
  try {
    h.render(<ThemeProvider><DiffBaseMenu bases={bases} base={null} automatic="main" onPick={() => {}} /></ThemeProvider>)
    h.fire(h.find('diff-base-menu')!, { eventType: 'click' })
    h.fire(h.find('diff-base-search')!, { eventType: 'change', value: 'login fix' })
    expect(h.find('diff-base-item-fix-login')).toBeDefined()
    h.fire(h.find('diff-base-search')!, { eventType: 'change', value: 'login logout' })
    expect(h.find('diff-base-item-fix-login')).toBeUndefined()
  } finally {
    h.close()
  }
})
