import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { getNav, setNav } from '../nav/store.ts'
import { ThemeProvider } from '../ui.tsx'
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

test('the section toggle is a full header target with hover and press fills', () => {
  const h = harness()
  const before = getNav().palSectionsCollapsed
  try {
    setNav({ palSectionsCollapsed: { pals: true } })
    h.render(<ThemeProvider><SectionToggle section="pals" label="Pals" color="#000000" /></ThemeProvider>)
    const toggle = h.find('pals-section-toggle')!
    expect(h.props(toggle)['aria-label']).toBe('Expand Pals')
    const style = h.style(toggle)
    expect(style.height).toBe(28)
    expect(style.hover?.backgroundColor).toBeDefined()
    expect(style.active?.backgroundColor).toBeDefined()
  } finally {
    h.close()
    setNav({ palSectionsCollapsed: before })
  }
})
