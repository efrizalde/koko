import { describe, expect, test } from 'bun:test'
import { FREE_CHAT_PROJECT_ID, type Project, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { DEFAULT_FILTER } from '../nav/store.ts'
import { rememberedActivitySections } from './activity.ts'
import { buildRows, dismissedChildren, type Row } from './model.ts'
import { byPinnedThenNewestLive, liveProgress } from '../liveProgress.ts'

const delegated = (id: string, status: 'running' | 'completed'): Thread => ({
  id, title: id, status: status === 'running' ? 'running' : 'idle', parent_thread_id: 'parent',
  delegation: { task_id: id, operation_id: id, parent_thread_id: 'parent', depth: 1, role: 'general', workspace: 'shared', status, started_at: '2026-10-20T00:00:00Z' },
} as unknown as Thread)

test('a child that finished, left and was re-woken by a message is listed again', () => {
  const nav = { dismissed: { a: true, b: true, gone: true } as Record<string, true>, children: { a: delegated('a', 'running'), b: delegated('b', 'completed') } }
  expect([...dismissedChildren(nav)].sort()).toEqual(['b', 'gone'])
})

test('the child being viewed stays listed after it was dismissed here, a remote one too', () => {
  const remote = { ...delegated('r', 'completed'), machineId: 'vps' } as unknown as Thread
  const nav = { dismissed: { r: true } as Record<string, true>, children: { r: remote } }
  expect([...dismissedChildren(nav)]).toEqual(['r'])
  expect([...dismissedChildren(nav, 'r')]).toEqual([])
})

describe('buildRows in a space', () => {
  const project = (id: string, space_id: string | null) => ({ id, name: id, path: `/${id}`, is_git: false, brief_in_all_threads: false, space_id }) as unknown as Project
  const thread = (id: string, project_id: string) => ({ id, title: id, project_id, status: 'idle', updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'claude-code', instance: 'default' } }) as unknown as Thread
  const nav = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  test('free chats show both running children in projects and activity', () => {
    const children = Object.fromEntries(['one', 'two'].map(id => [id, { ...delegated(id, 'running'), project_id: FREE_CHAT_PROJECT_ID }]))
    for (const sidebarView of ['projects', 'activity'] as const) {
      const rows = buildRows({ ...input(null), threads: [thread('parent', FREE_CHAT_PROJECT_ID)], nav: { ...nav, children, sidebarView } })
      expect(rows.filter(row => row.kind === 'child').map(row => row.key)).toEqual(['one', 'two'])
    }
  })

  const projects = [project('a', 's1'), project('b', 's2'), project('c', 's1')]
  const threads = [thread('ta', 'a'), thread('tb', 'b'), thread('chat', FREE_CHAT_PROJECT_ID)]
  const input = (spaceId: string | null, projectOrder: string[] = [], count = 2) => ({
    projects, threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav: { ...nav, projectOrder }, now: 0,
    space: { id: spaceId, count },
  })
  const kinds = (rows: Row[]) => rows.map((row) => (row.kind === 'project' ? `project:${row.project.id}` : row.kind === 'thread' ? `thread:${row.thread.id}` : row.kind))

  test('side chats stay in the dock across renames while regular forks keep their sidebar rows', () => {
    const source = { thread_id: 'ta', turn_id: 't', title: 'Before rename', environment: 'local', conversation: 'native' } as const
    const title = `Side chat · ${source.title}`
    const legacy = { ...thread('legacy', 'a'), title, forked_from: source }
    const renamed = { ...thread('renamed', 'a'), title: 'Follow-up', pinned: true, forked_from: { ...source, side_chat: true } }
    const ordinary = { ...thread('fork', 'a'), title, forked_from: { ...source, side_chat: false } }
    const similar = { ...thread('similar', 'a'), title }
    const base = { ...input('s1'), selectedId: renamed.id, threads: [renamed, legacy, threads[0]!, ordinary, similar] }
    for (const sidebarView of ['projects', 'activity'] as const) {
      const rows = buildRows({ ...base, nav: { ...nav, sidebarView } })
      expect(rows.filter(row => row.kind === 'thread').map(row => row.key)).toEqual(['ta', 'fork', 'similar'])
      if (sidebarView === 'activity') expect(rows[0]).toMatchObject({ section: 'active', count: 3 })
      const alerts = buildRows({ ...base, nav: { ...nav, sidebarView, attentionFilter: true, unread: { renamed: true } } })
      expect(alerts.some(row => row.key === renamed.id)).toBe(true)
    }
  })

  test('Activity combines the current space and free chats without leaking hidden projects or their paging controls', () => {
    const base = { ...input('s1'), nav: { ...nav, sidebarView: 'activity' as const }, collapsed: { a: true }, omitted: { a: 3, b: 9 } }
    const folded = buildRows(base)
    expect(folded.map(row => row.key)).toEqual(['activity:active', 'ta', 'chat', 'activity:settled'])
    expect(folded[1]).toMatchObject({ activityProject: projects[0], settle: 'settle' })
    expect(folded[2]).toMatchObject({ activityProject: null })
    expect(folded[3]).toMatchObject({ kind: 'section', section: 'settled', count: 3, open: false })

    const open = buildRows({ ...base, nav: { ...base.nav, activityCollapsed: { settled: false } } })
    expect(open.map(row => row.key)).toEqual(['activity:active', 'ta', 'chat', 'activity:settled', 'a:older-more'])
    expect(open[4]).toMatchObject({ projectName: 'a', count: 3, frame: 'only' })
  })

  test('an activity row names the subfolder project, not the repository it is listed under', () => {
    const sub = { ...thread('tsub', 'a'), ownProjectName: 'packages-web' } as unknown as Thread
    const rows = buildRows({ ...input('s1'), threads: [sub, thread('troot', 'a')], nav: { ...nav, sidebarView: 'activity' as const } })
    const byKey = new Map(rows.filter(row => row.kind === 'thread').map(row => [row.key, row]))
    expect(byKey.get('tsub')).toMatchObject({ activityProject: projects[0], activityProjectName: 'packages-web' })
    expect(byKey.get('troot')).not.toHaveProperty('activityProjectName')
  })

  test('holds only its projects and their threads, and keeps Recents', () => {
    const rows = buildRows(input('s1'))
    expect(kinds(rows)).toEqual(['project:a', 'thread:ta', 'project:c', 'no-threads', 'recents', 'thread:chat'])
    expect(rows[0]).toMatchObject({ hasCoordinator: false })
  })

  test('the reader’s order applies within the space', () => {
    const rows = buildRows(input('s1', ['c', 'b', 'a']))
    expect(kinds(rows).filter((k) => k.startsWith('project:'))).toEqual(['project:c', 'project:a'])
  })

  test('a space without projects shows the empty row; with no spaces it keeps the old message', () => {
    expect(buildRows(input('s3')).map((row) => row.kind)).toEqual(['empty-space', 'recents', 'thread'])
    expect(buildRows(input('s3'))[0]).toMatchObject({ kind: 'empty-space', onlySpace: false })
    expect(buildRows(input('s3', [], 1))[0]).toMatchObject({ kind: 'empty-space', onlySpace: true })
    expect(buildRows({ ...input(null), projects: [] })[0]).toMatchObject({ kind: 'message' })
  })

  test('without a space every project shows', () => {
    expect(kinds(buildRows(input(null))).filter((k) => k.startsWith('project:'))).toEqual(['project:a', 'project:b', 'project:c'])
  })
})

describe('"Show more" with a bounded list (#248)', () => {
  const project = { id: 'p', name: 'p', path: '/p', is_git: false, brief_in_all_threads: false, space_id: null } as unknown as Project
  const thread = (i: number) => ({ id: `t${i}`, title: `t${i}`, project_id: 'p', status: 'idle', updated_at: `2026-10-${String(28 - i).padStart(2, '0')}T00:00:00Z`, last_seq: 1, provider: { kind: 'claude-code', instance: 'default' } }) as unknown as Thread
  const nav = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  const more = (count: number, omitted: Record<string, number>, showAll = false) => {
    const rows = buildRows({ projects: [project], threads: Array.from({ length: count }, (_, i) => thread(i)), selectedId: null, draft: null, collapsed: {}, showAll: { p: showAll }, omitted, expanded: {}, nav, now: 0 })
    return rows.find((row) => row.kind === 'more') as Extract<Row, { kind: 'more' }> | undefined
  }

  test('counts the rows the daemon left out', () => {
    expect(more(12, {})).toMatchObject({ count: 4, showAll: false })
    expect(more(12, { p: 30 })).toMatchObject({ count: 34, showAll: false })
    // Fewer listed rows than the panel shows, but more on the daemon: the row is still offered.
    expect(more(3, { p: 5 })).toMatchObject({ count: 5, showAll: false })
  })

  test('once opened it offers the rows still on the daemon, then "Show less"', () => {
    expect(more(12, { p: 30 }, true)).toMatchObject({ count: 30, showAll: false })
    expect(more(12, {}, true)).toMatchObject({ count: 4, showAll: true })
  })
})

describe('the Older group and the Archived row', () => {
  const project = { id: 'p', name: 'p', path: '/p', is_git: false, brief_in_all_threads: false } as unknown as Project
  const thread = (id: string, extra: Partial<Thread> = {}) => ({ id, title: id, project_id: 'p', status: 'idle', pinned: false, updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'claude-code', instance: 'default' }, ...extra }) as unknown as Thread
  const old = (id: string, extra: Partial<Thread> = {}) => thread(id, { older_at: '2026-11-01T00:00:00Z', ...extra })
  const nav = { children: {}, activity: {}, unread: {} as Record<string, true>, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  const input = (threads: Thread[], extra: Partial<Parameters<typeof buildRows>[0]> = {}) =>
    ({ projects: [project], threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav, now: 0, ...extra }) as Parameters<typeof buildRows>[0]
  const keys = (rows: Row[]) => rows.filter((row) => row.kind !== 'project').map((row) => row.key)

  const activity = { ...nav, sidebarView: 'activity' as const }
  test('Activity keeps requests visible and groups working parents with their agents even when folded', () => {
    const threads = [thread('pin', { pinned: true }), thread('ask', { status: 'running' }), thread('parent'), thread('bg'), old('older')]
    const options = { ...activity, children: { child: delegated('child', 'running') }, activity: { bg: 'monitoring' as const }, pending: { ask: { child: 'question' as const } } }
    const rows = buildRows(input(threads, { nav: options }))
    expect(keys(rows)).toEqual(['activity:pinned', 'pin', 'activity:active', 'ask', 'activity:working', 'parent', 'child', 'bg', 'activity:settled'])
    expect(rows[3]).toMatchObject({ settle: undefined })
    expect(rows[4]).toMatchObject({ count: 2 })
    expect(rows[5]).toMatchObject({ settle: undefined, childCount: 1 })
    expect(rows[6]).toMatchObject({ kind: 'child', depth: 1 })
    const folded = buildRows(input(threads, { nav: options, expanded: { parent: false } }))
    expect(keys(folded)).toEqual(keys(rows).filter(key => key !== 'child'))
    const bell = buildRows(input(threads, { nav: { ...options, attentionFilter: true } }))
    expect(keys(bell)).toEqual(['activity:active', 'ask'])
  })

  test('each Activity card ends at its last visible row, including a nested agent', () => {
    const options = { ...activity, children: { child: delegated('child', 'running') } }
    const threads = [thread('one'), thread('parent'), old('done')]
    const rows = buildRows(input(threads, { nav: options }))
    expect(rows.map(row => [row.key, row.frame])).toEqual([
      ['activity:active', undefined], ['one', 'only'],
      ['activity:working', undefined], ['parent', 'first'], ['child', 'last'],
      ['activity:settled', undefined],
    ])
    const folded = buildRows(input(threads, { expanded: { parent: false }, nav: { ...options, activityCollapsed: { settled: false } } }))
    expect(folded.find(row => row.key === 'parent')?.frame).toBe('only')
    expect(folded.find(row => row.key === 'done')?.frame).toBe('only')
  })

  test('Activity folds omitted paging controls into Settled and frames them at its end when opened', () => {
    const threads = [thread('recent'), old('done')]
    const folded = buildRows(input(threads, { omitted: { p: 6 }, nav: activity }))
    expect(keys(folded)).toEqual(['activity:active', 'recent', 'activity:settled'])
    expect(folded.find(row => row.key === 'activity:settled')).toMatchObject({ count: 7, open: false })

    const opened = buildRows(input(threads, { omitted: { p: 6 }, nav: { ...activity, activityCollapsed: { settled: false } } }))
    expect(keys(opened)).toEqual(['activity:active', 'recent', 'activity:settled', 'done', 'p:older-more'])
    expect(opened.find(row => row.key === 'done')?.frame).toBe('first')
    expect(opened.find(row => row.key === 'p:older-more')).toMatchObject({ projectName: 'p', count: 6, frame: 'last' })
  })

  test('Settled stays folded under an agent filter even for the selected thread, until explicitly opened', () => {
    const threads = [old('done'), thread('recent')]
    const filtered = { ...activity, filter: { threads: 'all' as const, agent: 'claude-code' as const, tag: null } }
    const selected = { selectedId: 'done', nav: filtered }
    expect(keys(buildRows(input(threads, selected)))).toEqual(['activity:active', 'recent', 'activity:settled'])
    const activityCollapsed = { active: true, settled: false }
    expect(keys(buildRows(input(threads, { ...selected, nav: { ...filtered, activityCollapsed } })))).toEqual(['activity:active', 'activity:settled', 'done'])
    const restored = { ...filtered, activityCollapsed: rememberedActivitySections(activityCollapsed) }
    expect(keys(buildRows(input(threads, { ...selected, nav: restored })))).toEqual(['activity:active', 'activity:settled'])
    expect(activityCollapsed.settled).toBe(false)
  })

  test('manual settlement follows one machine and revision; new work, unread and pins resurface', () => {
    const mark = { seq: 1, at: Date.parse('2026-11-03T00:00:00Z') }
    const options = { ...activity, settled: { done: mark, 'remote:local': mark }, activityCollapsed: { settled: false } }
    const rows = buildRows(input([thread('local'), old('older'), thread('done')], { nav: options }))
    expect(keys(rows)).toEqual(['activity:active', 'local', 'activity:settled', 'done', 'older'])
    expect(rows[3]).toMatchObject({ settle: 'reopen' })
    expect(keys(buildRows(input([thread('done', { last_seq: 2 })], { nav: options })))).toEqual(['activity:active', 'done'])
    expect(keys(buildRows(input([thread('done')], { nav: { ...options, unread: { done: true } } })))).toEqual(['activity:active', 'done'])
    expect(keys(buildRows(input([thread('done', { pinned: true })], { nav: options })))).toEqual(['activity:pinned', 'done'])
    expect(keys(buildRows(input([thread('done', { status: 'running' })], { nav: options })))).toEqual(['activity:working', 'done'])
    expect(keys(buildRows(input([thread('done')])))).toEqual(['done'])
  })

  test('an unseen mention leads Active and no fold buries its group (#443)', () => {
    const mention = (group: string, at: string) => ({ id: `${group}:m`, group_id: group, message_id: 'm', turn_id: 't', seq: 1, role: 'assistant' as const, preview: '@you', at })
    const options = { ...activity, mentionReminders: [mention('older', '2026-11-02T00:00:00Z'), mention('snoozed', '2026-11-03T00:00:00Z')] }
    const threads = [thread('plain'), old('older'), thread('snoozed', { snoozed_indefinitely: true } as Partial<Thread>)]
    const rows = buildRows(input(threads, { nav: options, now: Date.parse('2026-11-04T00:00:00Z') }))
    // Mentions first, newest first; neither Settled nor Snoozed claims a mentioned group.
    expect(keys(rows)).toEqual(['activity:active', 'snoozed', 'older', 'plain'])
    expect(rows.find((row) => row.key === 'older')).toMatchObject({ settle: undefined })
    // Project view: the mentioned group stays out of Older too.
    const projectRows = buildRows(input(threads, { nav: { ...nav, mentionReminders: options.mentionReminders, olderOpen: { p: true } } }))
    expect(keys(projectRows)).toContain('older')
    expect(keys(projectRows)).not.toContain('p:older')
  })

  test('the coordinator stays ahead of pins, never duplicates in Older, and suppresses creation even when hidden', () => {
    const threads = [thread('pin', { pinned: true }), old('lead', { coordinator_project_id: 'p' }), old('other')]
    const rows = buildRows(input(threads, { nav: { ...nav, olderOpen: { p: true } } }))
    expect(keys(rows)).toEqual(['lead', 'pin', 'p:older', 'other'])
    expect(buildRows(input(threads, { collapsed: { p: true } }))[0]).toMatchObject({ hasCoordinator: true, open: false })
    const pinned = buildRows(input(threads, { nav: { ...nav, filter: { threads: 'pinned' as const, agent: null, tag: null } } }))
    expect(keys(pinned)).toEqual(['pin'])
    expect(pinned[0]).toMatchObject({ hasCoordinator: true })
  })

  test('inactive threads wait in a collapsed Settled group below the rest', () => {
    expect(keys(buildRows(input([thread('a'), old('b'), thread('c'), old('d')])))).toEqual(['a', 'c', 'p:older'])
    expect(buildRows(input([old('b')])).find((row) => row.kind === 'older')).toMatchObject({ open: false })
  })

  test('Projects rows offer Settle, and settled rows offer Reopen', () => {
    const rows = buildRows(input([thread('a'), thread('run', { status: 'running' }), old('b')], { nav: { ...nav, olderOpen: { p: true } } }))
    expect(rows.find((row) => row.key === 'a')).toMatchObject({ settle: 'settle' })
    expect(rows.find((row) => row.key === 'run')).toMatchObject({ settle: undefined })
    expect(rows.find((row) => row.key === 'b')).toMatchObject({ settle: 'reopen' })
  })

  test('opening it lists them, and the project remembers', () => {
    const rows = buildRows(input([thread('a'), old('b'), old('d')], { nav: { ...nav, olderOpen: { p: true } } }))
    expect(keys(rows)).toEqual(['a', 'p:older', 'b', 'd'])
    expect(rows.find((row) => row.kind === 'older')).toMatchObject({ open: true })
  })

  test('an unread thread stays in the main list until it is read', () => {
    expect(keys(buildRows(input([old('b')], { nav: { ...nav, unread: { b: true } } })))).toEqual(['b'])
  })

  test('the rows the daemon left out load from the Older group when there is one', () => {
    const rows = buildRows(input([thread('a'), old('b')], { omitted: { p: 30 }, nav: { ...nav, olderOpen: { p: true } } }))
    expect(keys(rows)).toEqual(['a', 'p:older', 'b', 'p:older-more'])
    expect(rows.find((row) => row.key === 'p:older-more')).toMatchObject({ kind: 'more', count: 30, older: true })
    expect(keys(buildRows(input([thread('a')], { omitted: { p: 30 } })))).toEqual(['a', 'p:more'])
  })

  test('a tag filter lists only the threads carrying it, Older included', () => {
    const rows = buildRows(input([thread('a', { tags: ['Urgent'] }), old('b', { tags: ['urgent', 'waiting'] }), thread('c', { tags: ['waiting'] }), thread('d')], { nav: { ...nav, filter: { threads: 'all' as const, agent: null, tag: 'urgent' } } }))
    expect(keys(rows)).toEqual(['a', 'b'])
  })

  test('a filter lists every match together', () => {
    const rows = buildRows(input([thread('a', { pinned: true }), old('b', { pinned: false })], { nav: { ...nav, filter: { threads: 'all' as const, agent: 'claude-code' as const, tag: null } } }))
    expect(rows.some((row) => row.kind === 'older')).toBe(false)
  })

  test('snoozed threads leave the active list for their own group and Activity section', () => {
    const snoozed = (id: string, extra: Partial<Thread> = {}) => thread(id, { snoozed_until: '2026-10-21T09:00:00Z', ...extra })
    expect(keys(buildRows(input([thread('a'), snoozed('b'), thread('c')])))).toEqual(['a', 'c', 'p:snoozed'])
    expect(keys(buildRows(input([thread('a'), snoozed('b')], { nav: { ...nav, snoozedOpen: { p: true } } })))).toEqual(['a', 'p:snoozed', 'b'])
    const rows = buildRows(input([thread('a'), snoozed('b', { pinned: true }), snoozed('ask', { status: 'awaiting-approval' })], { nav: activity }))
    expect(keys(rows)).toEqual(['activity:active', 'a', 'ask', 'activity:snoozed', 'b'])
  })

  test('a project with archived threads ends with its Archived row', () => {
    expect(keys(buildRows(input([thread('a'), old('b')], { archivedCounts: { p: 2 } })))).toEqual(['a', 'p:older', 'p:archived'])
    expect(keys(buildRows(input([], { archivedCounts: { p: 1 } })))).toEqual(['p:empty', 'p:archived'])
    expect(keys(buildRows(input([thread('a')], { archivedCounts: {} })))).toEqual(['a'])
  })
})

describe('a copy of a project whose folder is gone on another machine', () => {
  const project = { id: 'p', name: 'p', path: '/p', is_git: false, brief_in_all_threads: false, space_id: null } as unknown as Project
  const nav = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  const copy = { machineId: 'vps', projectId: 'p-vps' }
  const rows = (collapsed: Record<string, boolean>) =>
    buildRows({ projects: [project], threads: [], selectedId: null, draft: null, collapsed, showAll: {}, expanded: {}, nav, now: 0, goneCopies: (id) => (id === 'p' ? [copy] : []) })

  test('is a line under the open project, before the empty state', () => {
    const kinds = rows({}).map((row) => row.kind)
    expect(kinds).toEqual(['project', 'gone-copy', 'no-threads'])
    expect(rows({}).find((row) => row.kind === 'gone-copy')).toMatchObject({ key: 'p:gone:vps', copy })
  })

  test('is hidden with the project collapsed', () => {
    expect(rows({ p: true }).some((row) => row.kind === 'gone-copy')).toBe(false)
  })
})

test('grouped, collapsed, activity, and Recents rows keep running order through steady ticks (#745)', () => {
  const project = { id: 'p', name: 'p', path: '/p', is_git: false, brief_in_all_threads: false, space_id: null } as unknown as Project
  const running = (id: string, project_id = 'p') => ({ id, title: id, project_id, status: 'running', pinned: false, updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'claude-code', instance: 'default' } }) as unknown as Thread
  const threads = [running('a'), running('b'), running('c', FREE_CHAT_PROJECT_ID), running('d', FREE_CHAT_PROJECT_ID)]
  const nav = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  let seq = 0
  const tick = (thread_id: string, at: string) => liveProgress.note(null, {
    kind: 'assistant_text_delta', seq: ++seq, thread_id, at, message_id: 'm', origin: { kind: 'root' }, delta: 'x'.repeat(64),
  } as never)
  const orders = () => {
    const sorted = [...threads].sort(byPinnedThenNewestLive)
    const base = { projects: [project], threads: sorted, selectedId: null, draft: null, showAll: {}, expanded: {}, nav, now: Date.parse('2026-10-21T00:00:00Z') }
    const grouped = buildRows({ ...base, collapsed: {} })
    const collapsed = buildRows({ ...base, collapsed: { p: true, [FREE_CHAT_PROJECT_ID]: true } })
    const activity = buildRows({ ...base, collapsed: {}, nav: { ...nav, sidebarView: 'activity' as const } })
    return {
      grouped: grouped.filter(row => row.kind === 'thread').map(row => row.key),
      collapsedThreads: collapsed.find(row => row.kind === 'project')?.kind === 'project'
        ? collapsed.find(row => row.kind === 'project')!.collapsedThreads?.map(thread => thread.id) : undefined,
      activity: activity.filter(row => row.kind === 'thread').map(row => row.key),
    }
  }
  liveProgress.clearAll()
  try {
    // b and d anchor after a and c, so they lead their lists.
    expect(tick('a', '2026-10-21T00:00:00Z')).toBe(true)
    expect(tick('b', '2026-10-21T00:00:01Z')).toBe(true)
    expect(tick('c', '2026-10-21T00:00:00Z')).toBe(true)
    expect(tick('d', '2026-10-21T00:00:01Z')).toBe(true)
    const before = orders()
    expect(before).toEqual({ grouped: ['b', 'a', 'd', 'c'], collapsedThreads: ['b', 'a'], activity: ['b', 'd', 'a', 'c'] })
    // Alternating steady ticks from every running thread move nothing, in
    // any view: they all read the one run anchor.
    for (const [id, at] of [['a', '2026-10-21T00:05:00Z'], ['c', '2026-10-21T00:06:00Z'], ['b', '2026-10-21T00:07:00Z'], ['d', '2026-10-21T00:08:00Z']] as const)
      expect(tick(id, at)).toBe(false)
    expect(orders()).toEqual(before)
  } finally {
    liveProgress.clearAll()
  }
})

describe('hide empty projects (#744)', () => {
  const project = (id: string) => ({ id, name: id, path: `/${id}`, is_git: false, brief_in_all_threads: false, space_id: null }) as unknown as Project
  const thread = (id: string, project_id: string, extra: Partial<Thread> = {}) =>
    ({ id, title: id, project_id, status: 'idle', pinned: false, updated_at: '2026-10-20T00:00:00Z', last_seq: 1, provider: { kind: 'claude-code', instance: 'default' }, ...extra }) as unknown as Thread
  const nav = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: ['a', 'b', 'c'], composerDrafts: {}, attentionDismissals: {} }
  const projects = [project('a'), project('b'), project('c')]
  const build = (threads: Thread[], extra: Partial<Parameters<typeof buildRows>[0]> = {}) =>
    buildRows({ projects, threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav: { ...nav, hideEmptyProjects: true }, now: 0, ...extra } as Parameters<typeof buildRows>[0])
  const projectIds = (rows: Row[]) => rows.filter((row) => row.kind === 'project').map((row) => row.key)

  test('off by default: an empty project keeps its row and empty state', () => {
    const rows = buildRows({ projects, threads: [thread('ta', 'a')], selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav, now: 0 })
    expect(projectIds(rows)).toEqual(['a', 'b', 'c'])
    expect(rows.some((row) => row.key === 'b:empty')).toBe(true)
  })

  test('on: empty and archived-only projects leave, order of the rest is kept, off restores the exact list', () => {
    const threads = [thread('ta', 'a'), thread('tc', 'c')]
    const hidden = build(threads, { archivedCounts: { b: 3 } })
    expect(projectIds(hidden)).toEqual(['a', 'c'])
    expect(hidden.some((row) => row.key.startsWith('b'))).toBe(false)
    const restored = buildRows({ projects, threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav, now: 0, archivedCounts: { b: 3 } })
    expect(projectIds(restored)).toEqual(['a', 'b', 'c'])
  })

  test('a new or restored thread brings the project back in its original place', () => {
    expect(projectIds(build([thread('ta', 'a'), thread('tc', 'c')]))).toEqual(['a', 'c'])
    expect(projectIds(build([thread('ta', 'a'), thread('tb', 'b'), thread('tc', 'c')]))).toEqual(['a', 'b', 'c'])
  })

  test('under the pinned filter, individually pinned threads remain and other projects stay hidden', () => {
    const rows = build([thread('ta', 'a'), thread('pin', 'b', { pinned: true }), thread('tc', 'c')], {
      nav: { ...nav, hideEmptyProjects: true, filter: { threads: 'pinned', agent: null, tag: null } },
    })
    expect(projectIds(rows)).toEqual(['b'])
    expect(rows.some((row) => row.key === 'pin')).toBe(true)
  })

  test('threads left out by the bounded list, drafts, and gone copies keep the project visible', () => {
    const threads = [thread('ta', 'a')]
    expect(projectIds(build(threads, { omitted: { b: 4 } }))).toEqual(['a', 'b'])
    expect(projectIds(build(threads, { draft: { projectId: 'b' } }))).toEqual(['a', 'b'])
    expect(projectIds(build(threads, { nav: { ...nav, hideEmptyProjects: true, composerDrafts: { 'project:b:main': true } } }))).toEqual(['a', 'b'])
    const copy = { machineId: 'vps', projectId: 'b-vps' }
    const gone = build(threads, { goneCopies: (id) => (id === 'b' ? [copy] : []) })
    expect(projectIds(gone)).toEqual(['a', 'b'])
    expect(gone.some((row) => row.kind === 'gone-copy')).toBe(true)
  })

  test('a visible child thread keeps its project visible', () => {
    const child = { ...delegated('kid', 'running'), project_id: 'b' } as unknown as Thread
    const rows = build([thread('ta', 'a')], { nav: { ...nav, hideEmptyProjects: true, children: { kid: child } } })
    expect(projectIds(rows)).toEqual(['a', 'b'])
  })

  test('an archive hold keeps a just-emptied project in place; without it the rows below shift up (#722)', () => {
    const threads = [thread('ta', 'a'), thread('tc', 'c')]
    expect(projectIds(build(threads))).toEqual(['a', 'c'])
    const held = build(threads, { nav: { ...nav, hideEmptyProjects: true, heldProjects: ['b'] } })
    expect(projectIds(held)).toEqual(['a', 'b', 'c'])
    // Several archives in a row hold every emptied project, order unchanged.
    const heldBoth = build([thread('tc', 'c')], { nav: { ...nav, hideEmptyProjects: true, heldProjects: ['a', 'b'] } })
    expect(projectIds(heldBoth)).toEqual(['a', 'b', 'c'])
  })

  test('an archive hold also keeps the project under a filter until navigation releases it (#722)', () => {
    const threads = [thread('pin', 'a', { pinned: true }), thread('tc', 'c')]
    const filter = { threads: 'pinned', agent: null, tag: null } as const
    expect(projectIds(build(threads, { nav: { ...nav, hideEmptyProjects: true, filter } }))).toEqual(['a'])
    expect(projectIds(build(threads, { nav: { ...nav, hideEmptyProjects: true, filter, heldProjects: ['c'] } }))).toEqual(['a', 'c'])
  })

  test('new-thread under a filter keeps its project header when the hold releases (#722)', () => {
    const threads = [thread('pin', 'a', { pinned: true }), thread('tc', 'c')]
    const filter = { threads: 'pinned', agent: null, tag: null } as const
    // Held during cleanup, then the draft in c replaces the hold: c stays.
    const held = build(threads, { nav: { ...nav, hideEmptyProjects: true, filter, heldProjects: ['c'] } })
    expect(projectIds(held)).toEqual(['a', 'c'])
    const draft = build(threads, { draft: { projectId: 'c' }, nav: { ...nav, hideEmptyProjects: true, filter } })
    expect(projectIds(draft)).toEqual(['a', 'c'])
    expect(draft.find((row) => row.kind === 'project' && row.key === 'c')).toMatchObject({ active: true })
  })

  test('everything hidden: a message offers showing empty projects again, Recents still list', () => {
    const rows = build([thread('chat', FREE_CHAT_PROJECT_ID)])
    expect(rows[0]).toMatchObject({ kind: 'message', key: '__empty-hidden', showEmptyProjects: true })
    expect(rows.map((row) => row.kind)).toContain('recents')
  })
})

describe('model comparison runs in the sidebar (#42)', () => {
  const project = { id: 'p', name: 'p', path: '/p', is_git: true, brief_in_all_threads: false } as unknown as Project
  const run = (id: string, created_at: string, extra: Partial<Thread> = {}) =>
    ({ id, title: 'Same prompt', project_id: 'p', status: 'idle', pinned: false, created_at, updated_at: created_at, last_seq: 1, provider: { kind: 'codex', instance: 'default' }, comparison_group_id: 'g1', ...extra }) as unknown as Thread
  const nav = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  const labels = (threads: Thread[], sidebarView?: 'activity') =>
    buildRows({ projects: [project], threads, selectedId: null, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav: sidebarView ? { ...nav, sidebarView } : nav, now: 0 })
      .flatMap((row) => row.kind === 'thread' && row.compareLabel ? [[row.thread.id, row.compareLabel]] : [])

  test('live runs are numbered oldest first in both views; archived and lone runs get no label', () => {
    const threads = [
      run('third', '2026-10-20T00:00:03Z'),
      run('first', '2026-10-20T00:00:01Z'),
      run('second', '2026-10-20T00:00:02Z'),
      run('gone', '2026-10-20T00:00:04Z', { status: 'archived' }),
      run('lone', '2026-10-20T00:00:05Z', { comparison_group_id: 'g2' }),
    ]
    const expected = [['third', 'Compare 3 of 3'], ['first', 'Compare 1 of 3'], ['second', 'Compare 2 of 3']]
    expect(labels(threads)).toEqual(expected)
    expect(labels(threads, 'activity')).toEqual(expected)
    // Archiving one run renumbers the rest and never touches them.
    expect(labels(threads.map((t) => t.id === 'first' ? { ...t, status: 'archived' as const } : t)))
      .toEqual([['third', 'Compare 2 of 2'], ['second', 'Compare 1 of 2']])
  })
})

describe('group by worktree (#267)', () => {
  const project = { id: 'p', name: 'p', path: '/p', is_git: true, brief_in_all_threads: false, space_id: null } as unknown as Project
  const thread = (i: number, worktree?: { path: string; branch: string }) => ({ id: `t${i}`, title: `t${i}`, project_id: 'p', status: 'idle', cwd: worktree?.path ?? '/p', worktree: worktree ?? null, updated_at: `2026-10-${String(28 - i).padStart(2, '0')}T00:00:00Z`, last_seq: 1, provider: { kind: 'claude-code', instance: 'default' } }) as unknown as Thread
  const base = { children: {}, activity: {}, unread: {}, dismissed: {}, filter: DEFAULT_FILTER, attentionFilter: false, projectOrder: [] as string[], composerDrafts: {}, attentionDismissals: {} }
  const one = { path: '/w/one', branch: 'koko/one' }, two = { path: '/w/two', branch: 'koko/two' }
  const threads = [thread(1, one), thread(2), thread(3, two), thread(4, one)]
  const shape = (nav: object, selectedId: string | null = null) => buildRows({ projects: [project], threads, selectedId, draft: null, collapsed: {}, showAll: {}, expanded: {}, nav: { ...base, ...nav }, now: 0 })
    .filter((row) => row.kind === 'thread' || row.kind === 'worktree')
    .map((row) => row.kind === 'thread' ? row.thread.id : `[${(row as Extract<Row, { kind: 'worktree' }>).label}]`)

  test('off, the list is exactly as before; on, each worktree is a labeled cluster after the main checkout', () => {
    expect(shape({})).toEqual(['t1', 't2', 't3', 't4'])
    expect(shape({ groupByWorktree: true })).toEqual(['t2', '[koko/one]', 't1', 't4', '[koko/two]', 't3'])
  })

  test('a folded cluster hides its chats, except the open one', () => {
    expect(shape({ groupByWorktree: true, worktreeFolded: { 'p:/w/one': true } })).toEqual(['t2', '[koko/one]', '[koko/two]', 't3'])
    expect(shape({ groupByWorktree: true, worktreeFolded: { 'p:/w/one': true } }, 't4')).toEqual(['t2', '[koko/one]', 't1', 't4', '[koko/two]', 't3'])
  })

  test('a filter lists matches flat', () => {
    expect(shape({ groupByWorktree: true, filter: { ...DEFAULT_FILTER, threads: 'pinned' } })).toEqual([])
  })
})
