import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { getNav, setNav } from '../nav/store.ts'
import { ThemeProvider } from '../ui.tsx'
import { palMarkSummaryLabel, summarizePalMarks } from './marks.tsx'
import { SectionToggle } from './SectionToggle.tsx'

test('the Pals and Groups sections fold independently, by click and by key', () => {
  const h = harness()
  const before = getNav().palSectionsCollapsed
  try {
    setNav({ palSectionsCollapsed: {} })
    h.render(<ThemeProvider><div><SectionToggle section="pals" label="Pals" color="#000000" /><SectionToggle section="groups" label="Groups" color="#000000" /></div></ThemeProvider>)
    const expanded = (id: string) => h.props(h.find(`${id}-section-toggle`)!)['aria-expanded']
    h.fire(h.find('pals-section-toggle')!, { eventType: 'click' })
    expect(getNav().palSectionsCollapsed).toEqual({ pals: true })
    expect([expanded('pals'), expanded('groups')]).toEqual([false, true])
    h.fire(h.find('groups-section-toggle')!, { eventType: 'keyDown', key: 'enter' })
    h.fire(h.find('pals-section-toggle')!, { eventType: 'keyDown', key: 'space' })
    expect(getNav().palSectionsCollapsed).toEqual({ pals: false, groups: true })
    expect([expanded('pals'), expanded('groups')]).toEqual([true, false])
  } finally {
    h.close()
    setNav({ palSectionsCollapsed: before })
  }
})

test('a folded section names its hidden state on the toggle, and the toggle is a full header target', () => {
  const summary = summarizePalMarks(['unread', 'waiting', 'error', 'working', 'unread', 'paused', 'none'])
  expect(summary).toEqual([
    { mark: 'waiting', count: 1 },
    { mark: 'error', count: 1 },
    { mark: 'working', count: 1 },
    { mark: 'unread', count: 2 },
  ])
  expect(palMarkSummaryLabel(summary)).toBe('1 waiting for you, 1 needs attention, 1 working, 2 unread')
  expect(palMarkSummaryLabel([{ mark: 'error', count: 2 }])).toBe('2 need attention')
  expect(summarizePalMarks(['paused', 'none'])).toEqual([])

  const h = harness()
  const before = getNav().palSectionsCollapsed
  try {
    setNav({ palSectionsCollapsed: { pals: true } })
    h.render(<ThemeProvider><SectionToggle section="pals" label="Pals" color="#000000" summary={<div testId="summary-mark" />} summaryLabel={palMarkSummaryLabel(summary)} /></ThemeProvider>)
    const toggle = h.find('pals-section-toggle')!
    expect(h.props(toggle)['aria-label']).toBe('Expand Pals, 1 waiting for you, 1 needs attention, 1 working, 2 unread')
    expect(h.find('summary-mark')).toBeDefined()
    const style = h.style(toggle)
    expect(style.height).toBe(28)
    expect(style.hover?.backgroundColor).toBeDefined()
    expect(style.active?.backgroundColor).toBeDefined()
    // Open again: the summary leaves with the fold, the rows themselves carry the marks.
    h.fire(toggle, { eventType: 'click' })
    expect(h.props(h.find('pals-section-toggle')!)['aria-label']).toBe('Collapse Pals')
    expect(h.find('summary-mark')).toBeUndefined()
  } finally {
    h.close()
    setNav({ palSectionsCollapsed: before })
  }
})
