import { expect, test } from 'bun:test'
import type { PalGroup } from '../../../../packages/koko-client/src/types.ts'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { getNav, setNav } from '../nav/store.ts'
import { ThemeProvider } from '../ui.tsx'
import { setGroupsState } from './groups.ts'
import { PalGroupsArea } from './GroupsSection.tsx'

const talking = {
  id: 'group-release',
  name: 'Release crew',
  members: [],
  created_at: '2026-12-18T09:00:00Z',
  updated_at: '2026-12-20T09:00:00Z',
  round: { id: 'round-1', responders: [], speaking: [], posted: 0, started_at: '2026-12-20T09:00:00Z' },
} as PalGroup

test('a folded Groups header keeps the talking dot its rows would show', () => {
  const h = harness()
  const before = getNav().palSectionsCollapsed
  try {
    setGroupsState({ supported: true, groups: [talking] })
    setNav({ palSectionsCollapsed: { groups: true } })
    h.render(<ThemeProvider><PalGroupsArea /></ThemeProvider>)
    expect(h.props(h.find('groups-collapsed-talking')!)['aria-label']).toBe('Pals are talking')
    // Open, the row itself carries the dot, so the header stays quiet.
    setNav({ palSectionsCollapsed: {} })
    h.render(<ThemeProvider><PalGroupsArea /></ThemeProvider>)
    expect(h.find('groups-collapsed-talking')).toBeUndefined()
    expect(h.find('pal-group-row-group-release')).toBeDefined()
  } finally {
    h.close()
    setGroupsState({ supported: null, groups: [], timelines: {} })
    setNav({ palSectionsCollapsed: before })
  }
})
