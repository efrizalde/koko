import assert from 'node:assert/strict'
import { mock } from 'bun:test'
const environment = { id: 'test', revision: 1 }, actions: unknown[] = []
const thread = { id: 'one', project_id: 'project', cwd: '/repo' }
const opened: { thread: typeof thread | null } = { thread: null }, children: Record<string, typeof thread> = {}, toasts: string[] = []
const daemon = { info: { features: [] as string[] } }
mock.module('../nav/store.ts', () => ({ getNav: () => ({ children }) }))
mock.module('../shell/toasts.tsx', () => ({ toast: (title: string) => { toasts.push(title) } }))
mock.module('../machines/index.ts', () => ({ machineHub: () => ({ localMachineId: 'local', view: () => ({ projects: [] }) }) }))
mock.module('../state.ts', () => ({ threadClientOrNull: () => daemon, machineOfThreadId: () => undefined, ownProjectId: (t: typeof thread) => t.project_id, getState: () => ({ threads: [thread], open: opened, projects: [{ id: 'project', path: '/repo' }] }) }))
mock.module('../shell/environment.ts', () => ({ activeEnvironment: () => environment }))
mock.module('./store.ts', () => ({ chooseTab: (...args: unknown[]) => actions.push(args), setDock: (...args: unknown[]) => actions.push(args) }))
const { showFileInExplorer, takeExplorerSelection, canShowFileInExplorer, explorerSelection, explorerRootOf } = await import('./explorerSelection.ts')
showFileInExplorer('one', 'project', '/repo/mock/deep/page.html')
const selected = takeExplorerSelection('one', 'project')
assert.equal(selected?.path, 'mock/deep/page.html'); assert.deepEqual(selected?.ancestors, ['mock', 'mock/deep'])
assert.equal(takeExplorerSelection('one', 'project'), null, 'must consume only once; ordinary selection is untouched thereafter')
assert.deepEqual(actions, [['one', 'explorer'], ['one', { open: true }]])
assert.equal(canShowFileInExplorer('one', 'project', '/worktree/mock/deep/page.html'), false)
assert.equal(canShowFileInExplorer('one', 'project', '/repo/../outside'), false)
showFileInExplorer('one', 'project', '/repo/page.html'); thread.cwd = '/worktree'
assert.equal(takeExplorerSelection('one', 'project'), null, 'workspace changes invalidate selection')
thread.cwd = '/repo'; showFileInExplorer('one', 'project', '/repo/page.html'); environment.revision++
assert.equal(takeExplorerSelection('one', 'project'), null, 'same environment reconnect cannot consume old selection')
showFileInExplorer('one', 'project', '/repo/page.html'); assert.equal(takeExplorerSelection('other', 'project'), null)
assert.equal(takeExplorerSelection('one', 'other'), null)
assert.equal(takeExplorerSelection('one', 'project')?.path, 'page.html', 'unrelated Explorer must leave the intended request pending')
console.log('PASS one-shot Explorer handoff: current environment/thread/project/workspace; ancestor expansion plan; no stale or outside paths')

assert.equal(explorerSelection({ environmentId: 'test', revision: 1, threadId: 'one', projectId: 'project', cwd: 'D:\\repo', projectRoot: 'D:\\repo', explorer: 'project', root: 'D:\\repo' }, 'D:\\repo\\screens\\demo.gif')?.path, 'screens/demo.gif')

// A daemon without `files.thread_root.v1` lists the project for a worktree thread too, so a worktree path is refused there
// (a disabled menu item, and a toast if forced) rather than mapped onto the project's same-named file.
const worktree = { environmentId: 'test', revision: 1, threadId: 'one', projectId: 'project', cwd: '/home/ada/.koko/worktrees/repo/abc', projectRoot: '/repo', explorer: 'project' as const, root: '/repo' }
assert.equal(explorerSelection(worktree, '/home/ada/.koko/worktrees/repo/abc/report.pdf'), null)
assert.equal(explorerSelection(worktree, '/repo/report.pdf')?.path, 'report.pdf')
// With it, the worktree thread's Explorer lists the worktree: its files (skipped folders too) show, the main checkout's don't.
const rooted = { ...worktree, explorer: 'thread' as const, root: worktree.cwd }
assert.deepEqual(explorerSelection(rooted, '/home/ada/.koko/worktrees/repo/abc/dist/report.pdf'), { ...rooted, path: 'dist/report.pdf', ancestors: ['dist'] })
assert.equal(explorerSelection(rooted, '/repo/report.pdf'), null)
assert.deepEqual(explorerRootOf(worktree.cwd, '/repo', true), { explorer: 'thread', root: worktree.cwd })
assert.deepEqual(explorerRootOf(worktree.cwd, '/repo', false), { explorer: 'project', root: '/repo' }, 'older daemons list the project')
assert.deepEqual(explorerRootOf('/repo/', '/repo', true), { explorer: 'project', root: '/repo' }, 'a main-checkout thread keeps the project')
assert.deepEqual(explorerRootOf('c:\\Users\\Ada\\Repo', 'C:\\Users\\Ada\\Repo', true).explorer, 'project', 'whatever the drive letter case')
// Case: ignored on Windows paths and on macOS, exact on a POSIX path elsewhere; the written case is kept.
const windows = { ...worktree, cwd: 'C:\\Users\\Ada\\Repo', projectRoot: 'C:\\Users\\Ada\\Repo', root: 'C:\\Users\\Ada\\Repo' }
assert.deepEqual(explorerSelection(windows, 'c:\\users\\ada\\repo\\Dist\\Report.PDF'), { ...windows, path: 'Dist/Report.PDF', ancestors: ['Dist'] })
assert.equal(explorerSelection(windows, 'C:\\Users\\Ada\\Repository\\a.pdf'), null)
assert.equal(explorerSelection({ ...worktree, projectRoot: '/Repo', root: '/Repo' }, '/repo/a.pdf') !== null, process.platform === 'darwin' || process.platform === 'win32')
// Outside the project, and the project's skipped folders (dist, dot-folders) stay reachable: the Explorer pins them.
assert.equal(explorerSelection(worktree, '/home/ada/Documents/report.pdf'), null)
assert.deepEqual(explorerSelection(worktree, '/repo/dist/.cache/out.pdf')?.ancestors, ['dist', 'dist/.cache'])
// The thread comes from the open thread or a subagent child when the list lacks it.
thread.id = 'gone'
assert.equal(canShowFileInExplorer('one', 'project', '/repo/a.pdf'), false)
opened.thread = { id: 'one', project_id: 'project', cwd: '/repo' }
assert.equal(canShowFileInExplorer('one', 'project', '/repo/a.pdf'), true, 'the open thread counts')
opened.thread = null; children.one = { id: 'one', project_id: 'project', cwd: '/repo' }
assert.equal(canShowFileInExplorer('one', 'project', '/repo/a.pdf'), true, 'a child thread counts')
delete children.one
showFileInExplorer('one', 'project', '/repo/a.pdf'); assert.equal(toasts.length, 1, 'a missing thread says so')
opened.thread = { id: 'one', project_id: 'project', cwd: '/repo' }
showFileInExplorer('one', 'project', '/elsewhere/a.pdf'); assert.equal(toasts.length, 2, 'an outside file says so')
// End to end: a worktree thread on a daemon that lists thread folders reveals its own files, relative to the worktree.
opened.thread = { id: 'one', project_id: 'project', cwd: '/worktrees/abc' }
assert.equal(canShowFileInExplorer('one', 'project', '/worktrees/abc/dist/out.pdf'), false, 'not before the daemon says it can')
daemon.info.features = ['files.thread_root.v1']
assert.equal(canShowFileInExplorer('one', 'project', '/worktrees/abc/dist/out.pdf'), true)
assert.equal(canShowFileInExplorer('one', 'project', '/repo/a.pdf'), false, 'the main checkout is not the worktree')
showFileInExplorer('one', 'project', '/worktrees/abc/dist/out.pdf')
assert.deepEqual(takeExplorerSelection('one', 'project'), { environmentId: 'test', revision: 2, threadId: 'one', projectId: 'project', cwd: '/worktrees/abc', projectRoot: '/repo', explorer: 'thread', root: '/worktrees/abc', path: 'dist/out.pdf', ancestors: ['dist'] })
showFileInExplorer('one', 'project', '/worktrees/abc/a.pdf'); daemon.info.features = []
assert.equal(takeExplorerSelection('one', 'project'), null, 'a root that changed since the request expires it')
console.log('PASS worktree, case, outside and thread lookup')
