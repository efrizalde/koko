import path from 'node:path'
import { useSyncExternalStore } from 'react'
import { machineHub } from '../machines/index.ts'
import { getState, machineOfThreadId, ownProjectId, threadClientOrNull } from '../state.ts'
import { getNav } from '../nav/store.ts'
import { toast } from '../shell/toasts.tsx'
import { activeEnvironment } from '../shell/environment.ts'
import { FILES_THREAD_ROOT_FEATURE } from '../../../../packages/koko-client/src/types.ts'
import { chooseTab, setDock } from './store.ts'
/** What Koko Explorer lists: the project's checkout, or (`thread`) the thread's own folder, a worktree, which `files.list`
 * with `thread_id` reads and `root: 'thread'` tabs open. */
export type ExplorerRootKind = 'project' | 'thread'
export interface ExplorerContext { environmentId: string; revision: number; threadId: string; projectId: string; cwd: string; projectRoot: string; explorer: ExplorerRootKind; root: string }
export interface ExplorerSelection extends ExplorerContext { path: string; ancestors: string[] }
/** Windows and macOS file systems ignore case, so a link's `Docs/A.pdf` is the listing's `docs/a.pdf`. A Windows-style path folds on any client. */
export const foldsCase = (root: string) => /^[a-z]:[\\/]/i.test(root) || process.platform === 'win32' || process.platform === 'darwin'
const pathsFor = (root: string) => /^[a-z]:[\\/]/i.test(root) ? path.win32 : path.posix
const fold = (root: string, value: string) => foldsCase(root) ? value.toLowerCase() : value
/** `relative` of `absolute` under `root`, or null outside it (or at the root itself). */
function within(root: string, absolute: string) {
  const paths = pathsFor(root), relative = paths.relative(fold(root, root), fold(root, absolute))
  return !relative || paths.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${paths.sep}`) ? null : relative
}
/** A thread working in a folder other than the project's checkout (a worktree) gets that folder, when its daemon can list it
 * (`files.thread_root.v1`); otherwise the project, as before. */
export function explorerRootOf(cwd: string, projectRoot: string, threadRoots: boolean): { explorer: ExplorerRootKind; root: string } {
  const elsewhere = !!cwd && pathsFor(projectRoot).relative(fold(projectRoot, projectRoot), fold(projectRoot, cwd)) !== ''
  return elsewhere && threadRoots ? { explorer: 'thread', root: cwd } : { explorer: 'project', root: projectRoot }
}
/** The Explorer never maps a file onto a same-named file of another checkout: a worktree thread's Explorer shows the worktree,
 * and a project Explorer only the project. The request also expires on workspace changes. */
export function explorerSelection(context: ExplorerContext, absolute: string): ExplorerSelection | null {
  const relative = within(context.root, absolute)
  if (!relative) return null
  // The folded path only decided what is inside; the names come from the original, so the case people wrote survives.
  const paths = pathsFor(context.root)
  const count = relative.split(paths.sep).length, parts = paths.normalize(absolute).split(paths.sep).filter(Boolean).slice(-count)
  const ancestors = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'))
  return { ...context, path: parts.join('/'), ancestors }
}
export function sameExplorerContext(a: ExplorerContext, b: ExplorerContext) { return a.environmentId === b.environmentId && a.revision === b.revision && a.threadId === b.threadId && a.projectId === b.projectId && a.cwd === b.cwd && a.projectRoot === b.projectRoot && a.explorer === b.explorer && a.root === b.root }
let pending: ExplorerSelection | null = null
const listeners = new Set<() => void>(), emit = () => listeners.forEach(l => l())
function contextFor(threadId: string, projectId: string): ExplorerContext | null {
  // The same places `fileThread` looks: the list, the open thread and a subagent's child thread.
  const state = getState(), found = state.threads.find(t => t.id === threadId) ?? (state.open.thread?.id === threadId ? state.open.thread : undefined) ?? getNav().children[threadId]
  const thread = found?.project_id === projectId ? found : undefined, project = state.projects.find(p => p.id === projectId), environment = activeEnvironment()
  const machine = machineOfThreadId(threadId) ?? machineHub().localMachineId
  const instance = thread && machineHub().view().projects.flatMap(p => p.instances).find(p => p.machineId === machine && p.project.id === ownProjectId(thread))
  if (!thread || !project) return null
  const projectRoot = instance?.project.path ?? project.path
  // Read during render (`ExplorerPane`): an away machine must not throw here.
  const threadRoots = !!threadClientOrNull(threadId)?.info?.features?.includes(FILES_THREAD_ROOT_FEATURE)
  return { environmentId: environment.id, revision: environment.revision, threadId, projectId, cwd: thread.cwd, projectRoot, ...explorerRootOf(thread.cwd, projectRoot, threadRoots) }
}
/** What the Explorer of this thread lists. */
export function explorerRoot(threadId: string, projectId: string): { explorer: ExplorerRootKind; root: string } {
  const context = contextFor(threadId, projectId)
  return context ? { explorer: context.explorer, root: context.root } : { explorer: 'project', root: '' }
}
export function canShowFileInExplorer(threadId: string, projectId: string, absolute: string) { const context = contextFor(threadId, projectId); return !!context && !!explorerSelection(context, absolute) }
export function showFileInExplorer(threadId: string, projectId: string, absolute: string) {
  const context = contextFor(threadId, projectId)
  if (!context) { toast('Open the conversation again, then try Show in Koko Explorer.'); return }
  pending = explorerSelection(context, absolute)
  if (!pending) { toast(context.explorer === 'thread' ? 'Koko Explorer shows this conversation’s worktree, and this file isn’t in it. Use Show in Explorer instead.' : 'Koko Explorer shows the project’s own files, and this file isn’t one of them. Use Show in Explorer instead.'); return }
  chooseTab(threadId, 'explorer'); setDock(threadId, { open: true }); emit()
}
export function takeExplorerSelection(threadId: string, projectId: string) {
  const request = pending
  // Another visible/frozen pane must not consume the intended Explorer's request.
  if (!request || request.threadId !== threadId || request.projectId !== projectId) return null
  const context = contextFor(threadId, projectId)
  pending = null; emit()
  return request && context && sameExplorerContext(request, context) ? request : null
}
export function useExplorerSelection() { return useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l) } }, () => pending) }
