import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { getNav, setNav } from '../nav/store.ts'
import { getState, set } from '../state.ts'
import { openPullTab } from './openTab.ts'

const thread = { id: 't1', title: 't1', project_id: 'p', status: 'idle', updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'claude-code', instance: 'default' } } as unknown as Thread

let previousStatus: ReturnType<typeof getState>['status']
beforeEach(() => {
  previousStatus = getState().status
  set({ status: 'open', listsLoaded: true, selectedId: 't1', draft: {}, threads: [thread] })
  setNav({ page: 'home', settingsOpen: false, paletteOpen: false, history: { entries: [], index: -1 } })
})
afterEach(() => set({ status: previousStatus }))

// Home while on Home is the rail's "new free chat"; opening a PR tab from the thread's own card must not trigger it.
test('opening a pull request tab on Home keeps the thread and starts no free chat', () => {
  openPullTab({ projectId: 'p', number: 7 })
  expect(getState().selectedId).toBe('t1')
  expect(getState().draft.projectId).toBeUndefined()
  expect(getNav().page).toBe('home')
})

test('opening one from another page returns to the thread', () => {
  setNav({ page: 'pulls' })
  openPullTab({ projectId: 'p', number: 7 })
  expect(getState().selectedId).toBe('t1')
  expect(getNav().page).toBe('home')
})
