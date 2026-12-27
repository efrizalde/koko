// Group a project's threads by worktree (#267): an optional view that clusters the threads of each checkout under its
// branch, keeping main-checkout threads with the project itself. A view choice only: the rows, their order inside a
// cluster, and everything a row does stay as they are, and a project with no worktree threads is left untouched.
import type { Thread } from '../../../../packages/koko-client/src/types.ts'

type Nested<T> = { thread: T; depth: number }

export type WorktreeCluster<R> = {
  /** The worktree folder, or for a thread whose worktree path wasn't recorded, its own folder. */
  key: string
  /** The branch, else the folder's name. Never blank. */
  label: string
  rows: R[]
  /** Top-level threads in it (children ride with their parent). */
  count: number
}

const folderName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

/** Where a top-level thread belongs: null for the main checkout. */
export function worktreeOf(thread: Pick<Thread, 'worktree' | 'cwd'>): { key: string; label: string } | null {
  const worktree = thread.worktree
  if (!worktree) return null
  const key = worktree.path || thread.cwd
  if (!key) return null
  return { key, label: worktree.branch || folderName(key) }
}

/** Split nested rows into the main checkout's and one cluster per worktree, in the order each first appears (most
 *  recent first, as the list is). A child row follows the top-level thread above it. Null when no row has a worktree. */
export function worktreeClusters<T extends Pick<Thread, 'worktree' | 'cwd'> & { parent_thread_id?: string | null }, R extends Nested<T>>(rows: readonly R[]): { main: R[]; clusters: WorktreeCluster<R>[] } | null {
  const main: R[] = []
  const clusters = new Map<string, WorktreeCluster<R>>()
  let current: WorktreeCluster<R> | null = null
  for (const row of rows) {
    if (row.depth === 0) {
      const place = worktreeOf(row.thread)
      if (place) {
        current = clusters.get(place.key) ?? null
        if (!current) {
          current = { key: place.key, label: place.label, rows: [], count: 0 }
          clusters.set(place.key, current)
        }
        current.count++
      } else current = null
    }
    if (current) current.rows.push(row)
    else main.push(row)
  }
  return clusters.size ? { main, clusters: [...clusters.values()] } : null
}

/** The key a cluster's folded state is kept under, per project. */
export const worktreeFoldKey = (projectId: string, cluster: string) => `${projectId}:${cluster}`
