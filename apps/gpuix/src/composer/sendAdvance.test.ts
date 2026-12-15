import { describe, expect, test } from 'bun:test'
import { FREE_CHAT_PROJECT_ID, type Project, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { DEFAULT_FILTER } from '../nav/store.ts'
import { setKeyPlatform } from '../platform/keys.ts'
import { buildRows } from '../sidebar/model.ts'
import { addPending, removePending, updatePending } from './pending.ts'
import { advanceChord, advanceChordLabel, isAdvanceKey, nextVisibleThreadId, visibleThreadIds, waitForSendSettlement } from './sendAdvance.ts'

describe('the advance chord composes with the send chord', () => {
  test('plain-Enter send advances on the primary modifier', () => {
    expect(advanceChord({ primary: false })).toEqual({ primary: true, shift: false })
    expect(advanceChordLabel({ primary: false })).toBe('⌘↵')
  })

  test('a send chord that already requires the modifier adds Shift', () => {
    expect(advanceChord({ primary: true })).toEqual({ primary: true, shift: true })
    expect(advanceChordLabel({ primary: true })).toBe('⌘⇧↵')
  })

  test('matches ⌘↵ on macOS and Ctrl+Enter elsewhere, and nothing else', () => {
    const restoreMac = setKeyPlatform('darwin')
    try {
      expect(isAdvanceKey('enter', { cmd: true })).toBe(true)
      expect(isAdvanceKey('enter', {})).toBe(false) // plain Enter still just sends
      expect(isAdvanceKey('enter', { shift: true })).toBe(false) // Shift+Enter still breaks the line
      expect(isAdvanceKey('enter', { cmd: true, shift: true })).toBe(false) // ⌘⇧↵ stays send-oldest-queued
      expect(isAdvanceKey('enter', { cmd: true, alt: true })).toBe(false)
      expect(isAdvanceKey('enter', { cmd: true, ctrl: true })).toBe(false)
      expect(isAdvanceKey('a', { cmd: true })).toBe(false)
      // With a modifier send chord (#35), the advance chord moves to ⌘⇧↵.
      expect(isAdvanceKey('enter', { cmd: true, shift: true }, { primary: true })).toBe(true)
      expect(isAdvanceKey('enter', { cmd: true }, { primary: true })).toBe(false)
    } finally {
      restoreMac()
    }
    const restoreLinux = setKeyPlatform('linux')
    try {
      expect(isAdvanceKey('enter', { ctrl: true })).toBe(true)
      expect(isAdvanceKey('enter', { cmd: true })).toBe(false) // the Super key is not the shortcut modifier
      expect(isAdvanceKey('enter', { ctrl: true, alt: true })).toBe(false) // AltGr text is not a shortcut
    } finally {
      restoreLinux()
    }
  })
})

describe('next thread in visible sidebar order', () => {
  const project = (id: string) => ({ id, name: id, path: `/${id}`, is_git: false, brief_in_all_threads: false, space_id: null }) as unknown as Project
  const thread = (id: string, project_id: string, status = 'idle') => ({ id, title: id, project_id, status, updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'claude-code', instance: 'default' } }) as unknown as Thread
  const nav = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  const projects = [project('a'), project('b')]
  const threads = [thread('a1', 'a'), thread('a2', 'a'), thread('b1', 'b'), thread('chat', FREE_CHAT_PROJECT_ID)]
  const rows = (over: Partial<Parameters<typeof buildRows>[0]> = {}) =>
    buildRows({ projects, threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav, now: 0, ...over })

  test('follows the rows across projects, Recents last', () => {
    const all = rows()
    expect(visibleThreadIds(all)).toEqual(['a1', 'a2', 'b1', 'chat'])
    expect(nextVisibleThreadId(all, threads, 'a1')).toBe('a2')
    expect(nextVisibleThreadId(all, threads, 'a2')).toBe('b1')
    expect(nextVisibleThreadId(all, threads, 'b1')).toBe('chat')
    expect(nextVisibleThreadId(all, threads, 'chat')).toBeNull() // after the last thread: a new draft
  })

  test('a collapsed project’s threads are not next', () => {
    const collapsed = rows({ collapsed: { b: true } })
    expect(visibleThreadIds(collapsed)).toEqual(['a1', 'a2', 'chat'])
    expect(nextVisibleThreadId(collapsed, threads, 'a2')).toBe('chat')
  })

  test('the reader’s project order decides', () => {
    const ordered = rows({ nav: { ...nav, projectOrder: ['b', 'a'] } })
    expect(visibleThreadIds(ordered)).toEqual(['b1', 'a1', 'a2', 'chat'])
    expect(nextVisibleThreadId(ordered, threads, 'b1')).toBe('a1')
  })

  test('a filter that hides the current thread advances by list order to the next shown one', () => {
    const working = [thread('a1', 'a', 'running'), thread('a2', 'a'), thread('b1', 'b', 'running')]
    const filtered = buildRows({
      projects, threads: working, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {},
      nav: { ...nav, filter: { threads: 'working' as const, agent: null, tag: null } }, now: 0,
    })
    expect(visibleThreadIds(filtered)).toEqual(['a1', 'b1'])
    expect(nextVisibleThreadId(filtered, working, 'a2')).toBe('b1')
    expect(nextVisibleThreadId(filtered, working, 'b1')).toBeNull()
  })

  test('child rows are not advance targets', () => {
    const child = {
      ...thread('kid', 'a', 'running'), parent_thread_id: 'a1',
      delegation: { task_id: 'kid', operation_id: 'kid', parent_thread_id: 'a1', depth: 1, role: 'general', workspace: 'shared', status: 'running', started_at: '2026-10-20T00:00:00Z' },
    } as unknown as Thread
    const withChild = rows({ nav: { ...nav, children: { kid: child } }, expanded: { a1: true } })
    expect(withChild.some((row) => row.kind === 'child')).toBe(true)
    expect(nextVisibleThreadId(withChild, threads, 'a1')).toBe('a2')
  })
})

describe('advance waits for the send to settle', () => {
  const send = (id: string) => ({ id, threadId: 't-advance', message: { parts: [{ type: 'text' as const, text: 'hi' }] }, at: '2026-10-20T00:00:00Z', delivery: 'send' as const, state: 'sending' as const })

  test('accepted and waiting advance; failed stays', async () => {
    addPending(send('s-accepted'))
    const accepted = waitForSendSettlement('t-advance', 's-accepted')
    updatePending('t-advance', 's-accepted', { state: 'accepted' })
    expect(await accepted).toBe('accepted')

    addPending(send('s-waiting'))
    const waiting = waitForSendSettlement('t-advance', 's-waiting')
    updatePending('t-advance', 's-waiting', { state: 'waiting' })
    expect(await waiting).toBe('waiting')

    addPending(send('s-failed'))
    const failed = waitForSendSettlement('t-advance', 's-failed')
    updatePending('t-advance', 's-failed', { state: 'failed', error: 'nope' })
    expect(await failed).toBe('failed')
  })

  test('an accepted send that leaves the store still counts as accepted', async () => {
    addPending(send('s-gone'))
    const settled = waitForSendSettlement('t-advance', 's-gone')
    removePending('t-advance', 's-gone')
    expect(await settled).toBe('accepted')
  })

  test('a send that never settles does not advance', async () => {
    addPending(send('s-stuck'))
    expect(await waitForSendSettlement('t-advance', 's-stuck', 20)).toBe('failed')
    removePending('t-advance', 's-stuck')
  })
})
