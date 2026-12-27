import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { FREE_CHAT_PROJECT_ID, type Project, type Space, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { currentEntry, goPage } from '../nav/history.ts'
import { getNav, setNav } from '../nav/store.ts'
import { getState, set } from '../state.ts'
import { activateSpace, completeDeletedSpaceNavigation, currentSpaceId, getSpaceNavigationGeneration, getSpaceNavigationSnapshot, getSwitchIndicator, runSwitchFeedback, scopedProjects, startSpaces, switchSpace } from './current.ts'
import { shouldMoveAfterDeleteSpace } from './deleteSpaceSpoken.ts'
import { setSpacesState } from './store.ts'

const space = (id: string, position: number): Space => ({
  id, name: id, color: 'blue', logo: { kind: 'initials' }, position, is_default: position === 0, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
})
const project = (id: string, space_id: string): Project => ({ id, name: id, path: `/${id}`, is_git: false, brief_in_all_threads: false, space_id }) as unknown as Project
const thread = (id: string, project_id: string): Thread =>
  ({ id, title: id, project_id, status: 'idle', updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'claude-code', instance: 'default' } }) as unknown as Thread

startSpaces()

let previousStatus: ReturnType<typeof getState>['status']
beforeEach(() => {
  previousStatus = getState().status
  setSpacesState({ supported: true, spaces: [space('s1', 0), space('s2', 1)] })
  set({
    status: 'open', listsLoaded: true, selectedId: null, draft: {},
    projects: [project('a', 's1'), project('b', 's1'), project('c', 's2')],
    threads: [thread('ta', 'a'), thread('tc', 'c'), thread('chat', FREE_CHAT_PROJECT_ID)],
  })
  setNav({ page: 'home', spaceId: 's1', spaceViews: {}, projectOrder: [], settingsOpen: false, paletteOpen: false, keyboardNav: false, history: { entries: [], index: -1 } })
})
// An open connection here is only a fixture for navigation history.
afterEach(() => set({ status: previousStatus }))

describe('currentSpaceId', () => {
  test('is the saved id, else the first space, and null when the daemon has none', () => {
    expect(currentSpaceId()).toBe('s1')
    setNav({ spaceId: 'gone' })
    expect(currentSpaceId()).toBe('s1')
    setNav({ spaceId: null })
    expect(currentSpaceId()).toBe('s1')
    setSpacesState({ supported: false, spaces: [] })
    expect(currentSpaceId()).toBeNull()
  })
  test('uses the saved id while the list is still loading', () => {
    setSpacesState({ supported: null, spaces: [] })
    setNav({ spaceId: 's2' })
    expect(currentSpaceId()).toBe('s2')
  })
})

test('scopedProjects keeps free chat and the space’s projects', () => {
  expect(scopedProjects(getState().projects, 's1').map((p) => p.id)).toEqual(['a', 'b'])
  expect(scopedProjects(getState().projects, null).length).toBe(3)
})

describe('switchSpace', () => {
  test('ignores the current space and unknown ids', () => {
    expect(switchSpace('s1', 'pointer')).toBe(false)
    expect(switchSpace('nope', 'pointer')).toBe(false)
    expect(getNav().spaceId).toBe('s1')
  })

  test('opens the first project’s draft of a space with no remembered view', () => {
    setNav({ projectOrder: ['b', 'a'] })
    set({ selectedId: null, draft: { projectId: 'a' } })
    expect(switchSpace('s2', 'pointer')).toBe(true)
    expect(getNav().spaceId).toBe('s2')
    expect(currentEntry()).toEqual({ kind: 'draft', draft: { projectId: 'c' } })
  })

  test('falls back to a free chat draft when the space has no projects', () => {
    setSpacesState({ supported: true, spaces: [space('s1', 0), space('s2', 1), space('s3', 2)] })
    switchSpace('s3', 'pointer')
    expect(getNav().spaceId).toBe('s3')
    expect(currentEntry()).toEqual({ kind: 'draft', draft: {} })
  })

  test('saves the view it leaves and restores it when switching back', () => {
    set({ selectedId: 'ta' })
    switchSpace('s2', 'pointer')
    expect(getNav().spaceViews.s1).toEqual({ kind: 'thread', id: 'ta' })
    expect(getState().selectedId).toBeNull()
    switchSpace('s1', 'pointer')
    expect(getState().selectedId).toBe('ta')
  })

  test('never remembers a view from another space for the space it left', () => {
    set({ selectedId: 'ta' })
    set({ selectedId: 'tc' }) // the follow rule moves to s2
    expect(getNav().spaceId).toBe('s2')
    expect(getNav().spaceViews.s1).toEqual({ kind: 'thread', id: 'ta' })
    expect(getNav().spaceViews.s2).toEqual({ kind: 'thread', id: 'tc' })
  })

  test('a keyboard switch sets keyboardNav, closes Settings and the palette', () => {
    setNav({ settingsOpen: true, paletteOpen: true })
    switchSpace('s2', 'keyboard')
    expect(getNav()).toMatchObject({ keyboardNav: true, settingsOpen: false, paletteOpen: false })
  })

  test('keeps the page and swaps the chat behind it', () => {
    set({ selectedId: 'ta' })
    setNav({ page: 'tasks' })
    switchSpace('s2', 'pointer')
    expect(getNav().page).toBe('tasks')
    expect(currentEntry()).toEqual({ kind: 'tasks' })
    expect(getState().draft).toEqual({ projectId: 'c' })
    expect(getState().selectedId).toBeNull()
    switchSpace('s1', 'pointer')
    expect(getNav().page).toBe('tasks')
    expect(getState().selectedId).toBe('ta')
  })

  test('a delete completion does not yank a reader who switched during the call', () => {
    setSpacesState({ supported: true, spaces: [space('s1', 0), space('s2', 1), space('s3', 2)] })
    // Press Delete on the active s1; its projects would move to s2.
    const pressGeneration = getSpaceNavigationGeneration()
    const completion = () => shouldMoveAfterDeleteSpace({
      wasActive: true,
      pressGeneration,
      currentGeneration: getSpaceNavigationGeneration(),
      currentSpaceId: getNav().spaceId,
      deliberateSpaceId: getSpaceNavigationSnapshot().spaceId,
      pinnedId: 's1',
      movedTo: 's2',
    })
    // The stale-saved fallback write is not a switch: generation holds, so
    // a completion with no switch during the call still moves.
    setNav({ spaceId: 'gone' })
    expect(getSpaceNavigationGeneration()).toBe(pressGeneration)
    expect(completion()).toBe(true)
    // Switch to s3 while the delete runs: completion must stay on s3.
    switchSpace('s3', 'pointer')
    expect(getNav().spaceId).toBe('s3')
    expect(completion()).toBe(false)
    // The follow rule counts as a switch too.
    switchSpace('s1', 'pointer')
    const beforeFollow = getSpaceNavigationGeneration()
    set({ selectedId: 'tc' })
    expect(getNav().spaceId).toBe('s2')
    expect(getSpaceNavigationGeneration()).toBeGreaterThan(beforeFollow)
  })

  // Rail order B, A, D, C with D the default move target. Adoption of the
  // remaining spaces lets reconcile write fallback B over deleted A before
  // completion runs; the deliberate switch target must still land on D.
  const rail = () => [
    { ...space('b', 0), is_default: false },
    space('a', 1),
    { ...space('d', 2), is_default: true },
    space('c', 3),
  ]
  const freeChatOnly = () => set({ projects: [], threads: [thread('chat', FREE_CHAT_PROJECT_ID)], selectedId: 'chat', draft: {} })
  const adoptRemaining = () => setSpacesState({
    supported: true,
    spaces: rail().filter((s) => s.id !== 'a').map((s, position) => ({ ...s, position })),
  })

  test('switching away and back during delete lands on the move target, not the rail fallback', () => {
    setSpacesState({ supported: true, spaces: rail() })
    freeChatOnly()
    setNav({ spaceId: 'a' })
    const press = getSpaceNavigationSnapshot()
    switchSpace('c', 'pointer')
    switchSpace('a', 'pointer')
    expect(getState().selectedId).toBe('chat')
    adoptRemaining()
    // Reconcile has already overwritten the missing saved id with fallback B.
    expect(getNav().spaceId).toBe('b')
    expect(getSpaceNavigationSnapshot().spaceId).toBe('a')
    expect(completeDeletedSpaceNavigation({ pinnedId: 'a', movedTo: 'd', wasActive: true, pressGeneration: press.generation })).toBe(true)
    expect(getNav().spaceId).toBe('d')
  })

  test('switching into a non-active deleted space lands on the move target', () => {
    setSpacesState({ supported: true, spaces: rail() })
    freeChatOnly()
    setNav({ spaceId: 'c' })
    const press = getSpaceNavigationSnapshot()
    switchSpace('a', 'pointer')
    adoptRemaining()
    expect(getNav().spaceId).toBe('b')
    expect(getSpaceNavigationSnapshot().spaceId).toBe('a')
    expect(completeDeletedSpaceNavigation({ pinnedId: 'a', movedTo: 'd', wasActive: false, pressGeneration: press.generation })).toBe(true)
    expect(getNav().spaceId).toBe('d')
  })
})

describe('Home and the active space (ADE-63)', () => {
  test('Home from a page shows the active space’s chat and never switches space', () => {
    set({ selectedId: 'tc' }) // s2 via the follow rule
    setNav({ page: 'tasks' })
    switchSpace('s1', 'pointer')
    goPage('home')
    expect(getNav().spaceId).toBe('s1')
    expect(getNav().page).toBe('home')
    expect(getState().selectedId).toBeNull() // s1's remembered chat, a draft, not s2's thread
  })

  test('a chat from another space left behind a page is replaced by this space’s', () => {
    set({ selectedId: 'ta' })
    setNav({ page: 'tasks' })
    set({ selectedId: 'tc' }) // selected while a page shows: no follow, back to s1's chat
    expect(getNav().spaceId).toBe('s1')
    expect(getState().selectedId).toBe('ta')
    goPage('home')
    expect(getNav().spaceId).toBe('s1')
  })

  test('the active space’s tile goes to its Home; another tile keeps the page', () => {
    set({ selectedId: 'ta' })
    setNav({ page: 'notes' })
    expect(activateSpace('s1', 'pointer')).toBe(true)
    expect(getNav().page).toBe('home')
    expect(getState().selectedId).toBe('ta')
    setNav({ page: 'tasks' })
    expect(activateSpace('s2', 'pointer')).toBe(true)
    expect(getNav()).toMatchObject({ spaceId: 's2', page: 'tasks' })
    expect(activateSpace('nope', 'pointer')).toBe(false)
  })

  test('the active space’s tile on Home leaves the chat alone', () => {
    set({ selectedId: 'ta' })
    activateSpace('s1', 'pointer')
    expect(getState().selectedId).toBe('ta')
    expect(getNav().page).toBe('home')
  })

  test('a remembered page entry from an older build is ignored', () => {
    setNav({ spaceViews: { s2: { kind: 'tasks' } } })
    switchSpace('s2', 'pointer')
    expect(currentEntry()).toEqual({ kind: 'draft', draft: { projectId: 'c' } })
  })
})

describe('the follow rule', () => {
  test('opening a thread in another space activates that space', () => {
    set({ selectedId: 'tc' })
    expect(getNav().spaceId).toBe('s2')
  })
  test('opening a project draft in another space activates that space', () => {
    set({ selectedId: null, draft: { projectId: 'c' } })
    expect(getNav().spaceId).toBe('s2')
  })
  test('a free chat never changes the space', () => {
    set({ selectedId: 'chat' })
    expect(getNav().spaceId).toBe('s1')
    set({ selectedId: null, draft: {} })
    expect(getNav().spaceId).toBe('s1')
  })
  test('a project moved while open pulls the space along', () => {
    set({ selectedId: 'ta' })
    expect(getNav().spaceId).toBe('s1')
    set({ projects: getState().projects.map((p) => (p.id === 'a' ? { ...p, space_id: 's2' } : p)) })
    expect(getNav().spaceId).toBe('s2')
  })
  test('a stale saved space resolves to the open view’s space', () => {
    setNav({ spaceId: 'gone' })
    set({ selectedId: 'tc' })
    expect(getNav().spaceId).toBe('s2')
  })
})

describe('switch feedback', () => {
  test('a fast switch never shows the indicator', async () => {
    expect(await runSwitchFeedback('s2', () => {}, () => {})).toBe(true)
    expect(getSwitchIndicator()).toBeNull()
  })
  test('a slower switch shows the indicator until it lands', async () => {
    let release!: () => void
    const done = runSwitchFeedback('s2', () => new Promise<void>((resolve) => { release = resolve }), () => {})
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(getSwitchIndicator()).toBe('s2')
    release()
    expect(await done).toBe(true)
    expect(getSwitchIndicator()).toBeNull()
  })
  test('a failed switch rolls back', async () => {
    let rolledBack = false
    expect(await runSwitchFeedback('s2', () => { throw new Error('read failed') }, () => { rolledBack = true })).toBe(false)
    expect(rolledBack).toBe(true)
    expect(getSwitchIndicator()).toBeNull()
  })
  test('a skipped rollback and a failing rollback both settle without an indicator', async () => {
    expect(await runSwitchFeedback('s2', () => { throw new Error('read failed') }, () => false)).toBe(false)
    expect(await runSwitchFeedback('s2', () => { throw new Error('read failed') }, () => { throw new Error('restore failed') })).toBe(false)
    expect(getSwitchIndicator()).toBeNull()
  })
  test('an older switch settling does not clear the newer switch indicator', async () => {
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    const first = runSwitchFeedback('s2', () => new Promise<void>((resolve) => { releaseFirst = resolve }), () => {})
    const second = runSwitchFeedback('s1', () => new Promise<void>((resolve) => { releaseSecond = resolve }), () => {})
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(getSwitchIndicator()).toBe('s1')
    releaseFirst()
    expect(await first).toBe(true)
    expect(getSwitchIndicator()).toBe('s1')
    releaseSecond()
    expect(await second).toBe(true)
    expect(getSwitchIndicator()).toBeNull()
  })
})
