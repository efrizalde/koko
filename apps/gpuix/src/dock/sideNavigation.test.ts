import { afterEach, expect, test } from 'bun:test'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { cancelSideNavigation, registerSideConversation, requestSideNavigation, sideOwner } from './sideNavigation.ts'

afterEach(cancelSideNavigation)

test('renamed side chats keep their owner, ordinary forks and archived chats open normally', () => {
  const side = { id: 'side', title: 'Research', status: 'idle', forked_from: { thread_id: 'main', side_chat: true } } as Thread
  expect(sideOwner(side)).toBe('main')
  expect(sideOwner({ ...side, status: 'archived' })).toBeUndefined()
  expect(sideOwner({ ...side, id: 'main' })).toBeUndefined()
  expect(sideOwner({ ...side, forked_from: { ...side.forked_from!, side_chat: false } })).toBeUndefined()
})

test('a notification waits for the right side pane and refocuses it on another click', async () => {
  const focused: string[] = []
  requestSideNavigation('side', () => focused.push('first'))
  const other = registerSideConversation('other')
  await Promise.resolve()
  expect(focused).toEqual([])
  const close = registerSideConversation('side')
  await Promise.resolve()
  expect(focused).toEqual(['first'])
  requestSideNavigation('side', () => focused.push('again'))
  await Promise.resolve()
  expect(focused).toEqual(['first', 'again'])
  close()
  other()
})

test('a late mount or queued focus cannot override a newer destination', async () => {
  const focused: string[] = []
  requestSideNavigation('old', () => focused.push('old'))
  requestSideNavigation('new', () => focused.push('new'))
  const old = registerSideConversation('old')
  const current = registerSideConversation('new')
  await Promise.resolve()
  expect(focused).toEqual(['new'])
  requestSideNavigation('new', () => focused.push('late'))
  cancelSideNavigation()
  await Promise.resolve()
  expect(focused).toEqual(['new'])
  old()
  current()
})
