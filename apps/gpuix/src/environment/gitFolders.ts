// The additional folders the environment panel's Git rows can act on (#997).
import type { Thread, ThreadRoot } from '../../../../packages/koko-client/src/types.ts'

/** The chat's Git folders, in its own order; none when the daemon can't scope Git to a folder. */
export function gitFolders(thread: Pick<Thread, 'roots'> | null | undefined, supported: boolean): ThreadRoot[] {
  if (!supported || !thread) return []
  return (thread.roots ?? []).filter(root => root.is_git)
}
