// Archiving a project's last visible thread holds the project in place (#722)
// so cleanup does not reshuffle the sidebar under the pointer. Intentional
// navigation releases the hold and live ordering resumes at once.
import { expect, test } from 'bun:test'
import { set } from '../state.ts'
import { startNavHistory } from './history.ts'
import { DEFAULT_FILTER, getNav, setNav } from './store.ts'

test('sort, filter, view, machine, and space changes release an archive hold', () => {
  const releases = [
    { projectOrder: ['b', 'a'] },
    { filter: { threads: 'pinned' as const, agent: null, tag: null } },
    { attentionFilter: true },
    { hideEmptyProjects: true },
    { sidebarView: 'activity' as const },
    { machineFilter: 'other-machine' },
    { spaceId: 'space-2' },
  ]
  for (const patch of releases) {
    setNav({ heldProjects: ['a', 'b'] })
    setNav(patch)
    expect(getNav().heldProjects).toEqual([])
    // Restore for the next release trigger.
    setNav({ projectOrder: [], filter: DEFAULT_FILTER, attentionFilter: false, hideEmptyProjects: false, sidebarView: 'projects', machineFilter: null, spaceId: null })
  }
})

test('unrelated updates and repeated archives keep the hold', () => {
  setNav({ heldProjects: ['a'] })
  setNav({ paletteOpen: true })
  expect(getNav().heldProjects).toEqual(['a'])
  setNav({ heldProjects: ['a', 'b'] })
  setNav({ paletteOpen: false })
  expect(getNav().heldProjects).toEqual(['a', 'b'])
  setNav({ heldProjects: [] })
})

test('any change of view releases the hold, whichever path selected it', () => {
  set({ selectedId: null, draft: { projectId: 'a' } })
  startNavHistory()
  // Staying on the same view (archiving during cleanup) keeps the hold.
  setNav({ heldProjects: ['a', 'b'] })
  set({ draft: { projectId: 'a' } })
  expect(getNav().heldProjects).toEqual(['a', 'b'])
  // Switching project releases it at once, with no openThread/newThread call.
  set({ draft: { projectId: 'b' } })
  expect(getNav().heldProjects).toEqual([])
  // Creating or opening a thread, and leaving Home, release it too.
  setNav({ heldProjects: ['b'] })
  set({ selectedId: 't1', draft: {} })
  expect(getNav().heldProjects).toEqual([])
  setNav({ heldProjects: ['b'] })
  setNav({ page: 'notes' })
  expect(getNav().heldProjects).toEqual([])
  setNav({ page: 'home' })
  set({ selectedId: null, draft: {} })
})
