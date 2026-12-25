import { describe, expect, test } from 'bun:test'
import { FREE_CHAT_PROJECT_ID, type Project, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { DEFAULT_FILTER } from '../nav/store.ts'
import { buildRows, type SidebarInput } from './model.ts'
import { revealPlan } from './reveal.ts'

const project = (id: string, space_id: string | null = null) =>
  ({ id, name: id, path: `/${id}`, is_git: false, brief_in_all_threads: false, space_id }) as unknown as Project
const thread = (id: string, project_id = 'p', extra: Partial<Thread> = {}) =>
  ({ id, title: id, project_id, status: 'idle', pinned: false, updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'claude-code', instance: 'default' }, ...extra }) as unknown as Thread
const nav = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
const input = (threads: Thread[], extra: Partial<SidebarInput> = {}): SidebarInput =>
  ({ projects: [project('p'), project('q')], threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav, now: 0, ...extra })
const plan = (base: SidebarInput, id: string) => revealPlan(base, buildRows(base), id)

describe('revealPlan', () => {
  test('a listed thread needs no disclosure opened', () => {
    expect(plan(input([thread('a')]), 'a')).toEqual({ ancestors: [] })
  })

  test('a collapsed project is the only group opened', () => {
    const base = input([thread('a'), thread('b', 'q')], { collapsed: { p: true, q: true } })
    expect(plan(base, 'a')).toEqual({ ancestors: [], projectId: 'p' })
  })

  test('collapsed Recents opens for a free chat', () => {
    const base = input([thread('chat', FREE_CHAT_PROJECT_ID)], { collapsed: { [FREE_CHAT_PROJECT_ID]: true } })
    expect(plan(base, 'chat')).toEqual({ ancestors: [], projectId: FREE_CHAT_PROJECT_ID })
  })

  test('a thread past the bounded list opens Show more for its project only', () => {
    const threads = Array.from({ length: 10 }, (_, i) => thread(`t${i}`))
    expect(plan(input(threads), 't9')).toEqual({ ancestors: [], showAllProjectId: 'p' })
    expect(plan(input(threads), 't7')).toEqual({ ancestors: [] })
  })

  test('an Older thread opens Older, not Snoozed or Show more', () => {
    const base = input([thread('new'), thread('old', 'p', { older_at: '2026-11-01T00:00:00Z' })])
    expect(plan(base, 'old')).toEqual({ ancestors: [], group: { kind: 'older', projectId: 'p' } })
  })

  test('a Snoozed thread opens Snoozed, not Older', () => {
    const base = input([thread('new'), thread('nap', 'p', { snoozed_indefinitely: true }), thread('old', 'p', { older_at: '2026-11-01T00:00:00Z' })])
    expect(plan(base, 'nap')).toEqual({ ancestors: [], group: { kind: 'snoozed', projectId: 'p' } })
  })

  test('a closed Activity section opens, an open one needs nothing', () => {
    const activity = { ...nav, sidebarView: 'activity' as const }
    const settled = thread('old', 'p', { older_at: '2026-11-01T00:00:00Z' })
    expect(plan(input([settled], { nav: activity }), 'old')).toEqual({ ancestors: [], activitySection: 'settled' })
    expect(plan(input([thread('a')], { nav: { ...activity, activityCollapsed: { active: true } } }), 'a'))
      .toEqual({ ancestors: [], activitySection: 'active' })
  })

  test('an explicitly folded ancestor reopens for its child', () => {
    const child = { ...thread('kid'), parent_thread_id: 'a', subagent: { status: 'running' } } as unknown as Thread
    const base = input([thread('a')], { expanded: { a: false }, nav: { ...nav, children: { kid: child } } })
    expect(plan(base, 'kid')).toEqual({ ancestors: ['a'] })
  })

  test('outside the current scope there is no plan', () => {
    // Filtered out.
    const pinned = { ...nav, filter: { threads: 'pinned' as const, agent: null, tag: null } }
    expect(plan(input([thread('a')], { nav: pinned }), 'a')).toBeNull()
    // Another space.
    const spaced = input([thread('a')], { projects: [project('p', 's2')], space: { id: 's1', count: 2 } })
    expect(plan(spaced, 'a')).toBeNull()
    // A free chat past the Recents bound.
    const chats = Array.from({ length: 9 }, (_, i) => thread(`c${i}`, FREE_CHAT_PROJECT_ID, { updated_at: `2026-10-${String(28 - i)}T00:00:00Z` }))
    expect(plan(input(chats), 'c8')).toBeNull()
    // Not listed at all.
    expect(plan(input([thread('a')]), 'missing')).toBeNull()
  })

  test('a filter that keeps the thread does not reopen its collapsed project', () => {
    const pinned = { ...nav, filter: { threads: 'pinned' as const, agent: null, tag: null } }
    const base = input([thread('a', 'p', { pinned: true })], { collapsed: { p: true }, nav: pinned })
    expect(plan(base, 'a')).toEqual({ ancestors: [] })
  })
})
