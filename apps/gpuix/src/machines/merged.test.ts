// How other machines' projects and threads join the local lists.
import { beforeEach, expect, test } from 'bun:test'
import { mergeProjects, mergeThreads } from '../../../../packages/koko-client/src/machineMerge.ts'
import type { MergedView } from '../../../../packages/koko-client/src/machines.ts'
import { FREE_CHAT_PROJECT_ID, type Project, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { setSpacePlacements, spaceProject } from '../../../../packages/koko-client/src/spacePlacements.ts'
beforeEach(() => setSpacePlacements([]))
import { asListed, ListMerger, byPinnedThenNewest, ownProjectOf, replaceListed, type StateThread } from './merged.ts'
import { underParents } from '../nav/remoteChildren.ts'
import { liveProgress } from '../liveProgress.ts'

const project = (id: string, name: string, root: string | null, extra: Partial<Project> = {}): Project => ({ id, name, path: `/w/${name}`, is_git: true, brief_in_all_threads: false, repo: root ? { root_commit: root } : null, space_id: 's-mac', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', ...extra }) as Project
const thread = (id: string, project_id: string, updated_at: string, extra: Record<string, unknown> = {}): Thread => ({ id, project_id, title: id, status: 'idle', pinned: false, updated_at, ...extra }) as unknown as Thread

function view(local: { projects: Project[]; threads: Thread[] }, remote: { projects: Project[]; threads: Thread[] }, offline = false): MergedView {
  const projects = new Map([['mac', local.projects], ['vps', remote.projects]])
  const logical = mergeProjects(projects, { localMachineId: 'mac', machineOrder: ['mac', 'vps'], offline: offline ? new Set(['vps']) : new Set() })
  const threads = mergeThreads(new Map([['mac', local.threads], ['vps', remote.threads]]), logical, { offline: offline ? new Set(['vps']) : new Set(), lastSeenAt: new Map(offline ? [['vps', 1000]] : []) })
  return { version: 1, machines: [{ machineId: 'mac', isLocal: true }, { machineId: 'vps', isLocal: false }] as never, projects: logical, threads, showGlyphs: true }
}

const space = () => 's-default'

test('the same repository on two machines is one project row, with the remote threads listed under it', () => {
  const localProjects = [project('p-mac', 'koko', 'r1')]
  const remoteProjects = [project('p-vps', 'koko', 'r1', { space_id: 's-vps' })]
  const v = view({ projects: localProjects, threads: [thread('t1', 'p-mac', '2026-10-02T00:00:00Z')] }, { projects: remoteProjects, threads: [thread('t2', 'p-vps', '2026-10-03T00:00:00Z')] })
  const lists = new ListMerger().merge({ view: v, localProjects, spaceOfForeign: space })
  expect(lists.projects).toEqual(localProjects)
  expect(lists.projects[0]).toBe(localProjects[0]!)
  expect(lists.threads).toHaveLength(1)
  const remote = lists.threads[0]!
  expect([remote.id, remote.project_id, remote.machineId, remote.ownProjectId]).toEqual(['t2', 'p-mac', 'vps', 'p-vps'])
  expect(ownProjectOf(remote)).toBe('p-vps')
  expect(lists.machinesOf.get('p-mac')).toEqual(['mac', 'vps'])
})

test('a project only the other machine has is listed after the local ones, in the default space, and keeps its own id', () => {
  const localProjects = [project('p-mac', 'koko', 'r1')]
  const remoteProjects = [project('p-site', 'site', 'r2', { space_id: 's-vps' })]
  const v = view({ projects: localProjects, threads: [] }, { projects: remoteProjects, threads: [thread('t3', 'p-site', '2026-10-03T00:00:00Z')] })
  const lists = new ListMerger().merge({ view: v, localProjects, spaceOfForeign: space })
  expect(lists.projects.map((p) => [p.id, p.space_id])).toEqual([['p-mac', 's-mac'], ['p-site', 's-default']])
  const remote = lists.threads[0]!
  expect([remote.project_id, remote.ownProjectId]).toEqual(['p-site', undefined])
  expect(lists.machinesOf.get('p-site')).toEqual(['vps'])
})

test('a remote free chat is listed with the local chats', () => {
  const localProjects = [project(FREE_CHAT_PROJECT_ID, 'Chats', null)]
  const remoteProjects = [project(FREE_CHAT_PROJECT_ID, 'Chats', null)]
  const v = view({ projects: localProjects, threads: [] }, { projects: remoteProjects, threads: [thread('c1', FREE_CHAT_PROJECT_ID, '2026-10-03T00:00:00Z')] })
  const lists = new ListMerger().merge({ view: v, localProjects, spaceOfForeign: space })
  expect(lists.projects).toHaveLength(1)
  expect(lists.threads[0]!.project_id).toBe(FREE_CHAT_PROJECT_ID)
})

test('subagent and archived threads of other machines are not listed', () => {
  const localProjects = [project('p-mac', 'koko', 'r1')]
  const remoteProjects = [project('p-vps', 'koko', 'r1')]
  const v = view({ projects: localProjects, threads: [] }, { projects: remoteProjects, threads: [
    thread('keep', 'p-vps', '2026-10-03T00:00:00Z'),
    thread('child', 'p-vps', '2026-10-03T00:00:00Z', { subagent: { kind: 'x' } }),
    thread('old', 'p-vps', '2026-10-03T00:00:00Z', { status: 'archived' }),
  ] })
  expect(new ListMerger().merge({ view: v, localProjects, spaceOfForeign: space }).threads.map((t) => t.id)).toEqual(['keep'])
})

test('an offline machine’s threads are marked with when it was last seen', () => {
  const localProjects = [project('p-mac', 'koko', 'r1')]
  const v = view({ projects: localProjects, threads: [] }, { projects: [project('p-vps', 'koko', 'r1')], threads: [thread('t2', 'p-vps', '2026-10-03T00:00:00Z')] }, true)
  const remote = new ListMerger().merge({ view: v, localProjects, spaceOfForeign: space }).threads[0]!
  expect([remote.offline, remote.lastSeenAt]).toEqual([true, 1000])
})

test('rows that did not change keep their identity between merges', () => {
  const merger = new ListMerger()
  const localProjects = [project('p-mac', 'koko', 'r1')]
  const remote = { projects: [project('p-vps', 'koko', 'r1'), project('p-site', 'site', 'r2')], threads: [thread('t2', 'p-vps', '2026-10-03T00:00:00Z'), thread('t3', 'p-site', '2026-10-04T00:00:00Z')] }
  const v = view({ projects: localProjects, threads: [] }, remote)
  const first = merger.merge({ view: v, localProjects, spaceOfForeign: space })
  const second = merger.merge({ view: view({ projects: localProjects, threads: [] }, remote), localProjects, spaceOfForeign: space })
  expect(second.threads[0]).toBe(first.threads[0]!)
  expect(second.threads[1]).toBe(first.threads[1]!)
  expect(second.projects[1]).toBe(first.projects[1]!)
  // A different default space makes a new object for the project only.
  const moved = merger.merge({ view: v, localProjects, spaceOfForeign: () => 's-other' })
  expect(moved.projects[1]).not.toBe(first.projects[1]!)
  expect(moved.threads[1]).toBe(first.threads[1]!)
})

test('pinned threads sort first, then the newest', () => {
  const rows = [thread('a', 'p', '2026-10-01T00:00:00Z'), thread('b', 'p', '2026-10-03T00:00:00Z'), thread('c', 'p', '2026-10-02T00:00:00Z', { pinned: true })]
  expect([...rows].sort(byPinnedThenNewest).map((t) => t.id)).toEqual(['c', 'b', 'a'])
})

test('a running remote thread rises on live progress, keyed by its machine (#658)', () => {
  liveProgress.clearAll()
  try {
    const rows = [
      thread('same', 'p', '2026-10-01T00:00:00Z', { status: 'running', machineId: 'vps' }),
      thread('same', 'p', '2026-10-03T00:00:00Z', { status: 'idle' }),
      thread('newer', 'p', '2026-10-02T00:00:00Z', { status: 'idle' }),
    ]
    expect([...rows].sort(byPinnedThenNewest).map((t) => t.updated_at)).toEqual([
      '2026-10-03T00:00:00Z', '2026-10-02T00:00:00Z', '2026-10-01T00:00:00Z',
    ])
    // Substantive output on the remote machine raises only its copy.
    liveProgress.note('vps', {
      kind: 'assistant_text_delta', seq: 7, thread_id: 'same', at: '2026-10-04T00:00:00Z',
      message_id: 'm', origin: { kind: 'root' }, delta: 'x'.repeat(64),
    } as never)
    const sorted = [...rows].sort(byPinnedThenNewest)
    expect(sorted[0]).toBe(rows[0]!)
    expect(sorted[1]).toBe(rows[1]!)
    // Disconnecting that machine settles it back to its persisted position.
    liveProgress.clearMachine('vps')
    expect([...rows].sort(byPinnedThenNewest)[2]).toBe(rows[0]!)
  } finally {
    liveProgress.clearAll()
  }
})

test('a child another machine runs for a local thread is a child of that thread, not a thread of its own', () => {
  const localProjects = [project('p-mac', 'koko', 'r1')]
  const remoteProjects = [project('p-vps', 'koko', 'r1')]
  const child = thread('c1', 'p-vps', '2026-10-03T00:00:00Z', { delegation: { status: 'running', started_at: '2026-10-03T00:00:00Z' }, origin: { machine_id: 'mac', thread_id: 'parent-1' } })
  const lists = new ListMerger().merge({ view: view({ projects: localProjects, threads: [thread('parent-1', 'p-mac', '2026-10-02T00:00:00Z')] }, { projects: remoteProjects, threads: [child, thread('t2', 'p-vps', '2026-10-03T00:00:00Z')] }), localProjects, spaceOfForeign: space })
  expect(lists.threads.map((t) => t.id)).toEqual(['t2'])
  expect(lists.children.map((t) => [t.id, t.parent_thread_id, t.project_id, t.machineId])).toEqual([['c1', 'parent-1', 'p-mac', 'vps']])
})

test('a remote-only project retains a replicated Space after a refresh while its owning machine is offline', () => {
  const p = project('p-site', 'site', 'r2', { space_id: 'old-peer-space' })
  const v = view({ projects: [], threads: [] }, { projects: [p], threads: [] }, true)
  const rail = [{ id: 'work', is_default: false }, { id: 'personal', is_default: true }] as never
  setSpacePlacements(rail, [{ project: spaceProject('vps', p), space_id: 'work', lamport: 2, signer: 'mac', op_id: 'move' }])
  const merger = new ListMerger()
  const first = merger.merge({ view: v, localProjects: [], spaceOfForeign: () => 'personal' })
  expect(first.projects[0]?.space_id).toBe('work')
  expect(merger.merge({ view: v, localProjects: [], spaceOfForeign: () => 'personal' }).projects[0]).toBe(first.projects[0]!)
})

test('the children of a remote thread carry their machine and are listed under the merged project row (ADE-107)', () => {
  const localProjects = [project('p-mac', 'koko', 'r1')]
  const remoteProjects = [project('p-vps', 'koko', 'r1'), project('p-site', 'site', 'r2')]
  const parent = thread('parent-1', 'p-vps', '2026-10-02T00:00:00Z')
  const child = thread('c1', 'p-vps', '2026-10-03T00:00:00Z', { parent_thread_id: 'parent-1', delegation: { status: 'running', started_at: '2026-10-03T00:00:00Z' } })
  const sub = thread('s1', 'p-site', '2026-10-03T00:00:00Z', { parent_thread_id: 'other', subagent: { status: 'running' } })
  const merger = new ListMerger()
  const input = { view: view({ projects: localProjects, threads: [] }, { projects: remoteProjects, threads: [parent] }), localProjects, spaceOfForeign: space, children: new Map([['vps', [child, sub]], ['mac', [thread('ignored', 'p-mac', '2026-10-03T00:00:00Z', { parent_thread_id: 'x', delegation: {} })]]]) }
  const lists = merger.merge(input)
  expect(lists.threads.map((t) => [t.id, t.project_id])).toEqual([['parent-1', 'p-mac']])
  expect(lists.children.map((t) => [t.id, t.parent_thread_id, t.project_id, t.ownProjectId, t.machineId])).toEqual([['c1', 'parent-1', 'p-mac', 'p-vps', 'vps'], ['s1', 'other', 'p-site', undefined, 'vps']])
  // Unchanged children keep their identity, so `nav.children` does not change.
  expect(merger.merge(input).children[0]).toBe(lists.children[0])
})

test('a child nests under its parent on another machine, whichever machine runs it, and keeps its own machine (ADE-107)', () => {
  // The user is at the Mac; the parent is on instabox. Its children run on instabox itself, on the Mac, and on a third machine.
  const projects = new Map([['mac', [project('p-mac', 'koko', 'r1')]], ['insta', [project('p-insta', 'koko', 'r1')]], ['sat', [project('p-sat', 'other', 'r9')]]])
  const order = ['mac', 'insta', 'sat']
  const logical = mergeProjects(projects, { localMachineId: 'mac', machineOrder: order, offline: new Set() })
  const delegated = (id: string, project_id: string, extra: Record<string, unknown>) => thread(id, project_id, '2026-10-03T00:00:00Z', { delegation: { status: 'running', started_at: '2026-10-03T00:00:00Z' }, ...extra })
  const fromInsta = { machine_id: 'insta', thread_id: 'parent' }
  const onSat = delegated('c-sat', 'p-sat', { origin: fromInsta })
  const threads = mergeThreads(new Map([['mac', []], ['insta', [thread('parent', 'p-insta', '2026-10-02T00:00:00Z')]], ['sat', [onSat]]]), logical, {})
  const merged: MergedView = { version: 1, machines: order.map((machineId) => ({ machineId, isLocal: machineId === 'mac' })) as never, projects: logical, threads, showGlyphs: true }
  const onInsta = delegated('c-insta', 'p-insta', { parent_thread_id: 'parent' })
  const onMac = delegated('c-mac', 'p-mac', { origin: fromInsta })
  const lists = new ListMerger().merge({ view: merged, localProjects: projects.get('mac')!, spaceOfForeign: space, children: new Map([['insta', [onInsta]]]) })
  // What `state.ts` does with the merge and the children another machine's threads started on the Mac.
  const children = underParents([...lists.children, onMac], lists.threads, 'mac')
  expect(lists.threads.map((t) => [t.id, t.project_id, t.machineId])).toEqual([['parent', 'p-mac', 'insta']])
  expect(children.map((t) => [t.id, t.parent_thread_id, t.project_id, t.machineId])).toEqual([
    ['c-sat', 'parent', 'p-mac', 'sat'],
    ['c-insta', 'parent', 'p-mac', 'insta'],
    ['c-mac', 'parent', 'p-mac', undefined],
  ])
})

test('a group whose folder is gone on the other machine stays in its row, and the row lists that copy as gone', () => {
  // The other machine's daemon keeps the last identity of each missing repository, so its group still merges.
  const repos = [{ root_commit: 'api' }, { root_commit: 'web' }]
  const members = (status: 'ok' | 'missing') => [{ path: 'api', name: 'api', status }, { path: 'web', name: 'web', status }]
  const localProjects = [project('g-mac', 'group', null, { kind: 'group', repos, members: members('ok') } as Partial<Project>)]
  const remoteProjects = [project('g-vps', 'group', null, { kind: 'group', repos, members: members('missing') } as Partial<Project>)]
  const v = view({ projects: localProjects, threads: [] }, { projects: remoteProjects, threads: [] })
  const lists = new ListMerger().merge({ view: v, localProjects, spaceOfForeign: space })
  expect(lists.projects.map((p) => p.id)).toEqual(['g-mac'])
  expect(lists.goneOf.get('g-mac')).toEqual([{ machineId: 'vps', projectId: 'g-vps' }])

  // With every repository there, nothing is listed as gone.
  const healthy = [project('g-vps', 'group', null, { kind: 'group', repos, members: members('ok') } as Partial<Project>)]
  const fine = new ListMerger().merge({ view: view({ projects: localProjects, threads: [] }, { projects: healthy, threads: [] }), localProjects, spaceOfForeign: space })
  expect(fine.goneOf.size).toBe(0)
})

test('a subfolder project listed under its repository keeps its own name on its threads', () => {
  const localProjects = [project('p-mac', 'repo', 'r1')]
  const remoteProjects = [project('p-vps-root', 'repo', 'r1'), project('p-vps-sub', 'packages-web', 'r1', { path: '/w/repo/packages/web' })]
  const v = view({ projects: localProjects, threads: [] }, { projects: remoteProjects, threads: [thread('t-sub', 'p-vps-sub', '2026-10-03T00:00:00Z'), thread('t-root', 'p-vps-root', '2026-10-04T00:00:00Z')] })
  const lists = new ListMerger().merge({ view: v, localProjects, spaceOfForeign: space })
  const byId = new Map(lists.threads.map((t) => [t.id, t]))
  expect([byId.get('t-sub')!.project_id, byId.get('t-sub')!.ownProjectName]).toEqual(['p-mac', 'packages-web'])
  expect(byId.get('t-root')!.ownProjectName).toBeUndefined()
  expect(lists.projects.map((p) => p.name)).toEqual(['repo'])
})

test('a daemon answer lists in listed form, keeping machine and project mapping', () => {
  const listed = { ...thread('t1', 'p-mac', '2026-10-02T00:00:00Z', { latest_reply_preview: 'hi', diff_layout: 'split', tags: ['a'] }), machineId: 'vps', ownProjectId: 'p-vps', ownProjectName: 'sub' } as StateThread
  // The answer names its own project and no machine; an absent layout and tags clear both.
  const answer = thread('t1', 'p-vps', '2026-10-03T00:00:00Z', { title: 'renamed', older_at: '2026-10-03T00:00:00Z' })
  const row = asListed(listed, answer)
  expect([row.title, row.project_id, row.machineId, row.ownProjectId, row.ownProjectName]).toEqual(['renamed', 'p-mac', 'vps', 'p-vps', 'sub'])
  expect([row.diff_layout, row.tags, row.latest_reply_preview]).toEqual([null, [], 'hi'])
  expect(ownProjectOf(row)).toBe('p-vps')
})

test('replacing an answer touches only the same id on the same machine', () => {
  const local = thread('same', 'p-mac', '2026-10-02T00:00:00Z') as StateThread
  const remote = { ...thread('same', 'p-mac', '2026-10-02T00:00:00Z'), machineId: 'vps', ownProjectId: 'p-vps' } as StateThread
  const rows = replaceListed([local, remote], remote, thread('same', 'p-vps', '2026-10-03T00:00:00Z', { title: 'settled' }))
  expect(rows[0]).toBe(local)
  expect([rows[1]!.title, rows[1]!.machineId, rows[1]!.project_id, rows[1]!.ownProjectId]).toEqual(['settled', 'vps', 'p-mac', 'p-vps'])
  // And the local answer leaves the remote row alone.
  const back = replaceListed([local, remote], local, thread('same', 'p-mac', '2026-10-03T00:00:00Z', { title: 'local' }))
  expect(back[1]).toBe(remote)
  expect([back[0]!.title, back[0]!.machineId]).toEqual(['local', undefined])
})

test('a handed-off thread inherits the mapping, not the preview or target', () => {
  const listed = { ...thread('t1', 'p-mac', '2026-10-02T00:00:00Z', { latest_reply_preview: 'hi', next_turn_target: { provider: { kind: 'x' } } }), machineId: 'vps', ownProjectId: 'p-vps' } as unknown as StateThread
  const row = asListed(listed, thread('t2', 'p-vps', '2026-10-03T00:00:00Z'))
  expect([row.id, row.project_id, row.machineId, row.ownProjectId]).toEqual(['t2', 'p-mac', 'vps', 'p-vps'])
  expect([row.latest_reply_preview, row.next_turn_target]).toEqual([undefined, undefined])
})
