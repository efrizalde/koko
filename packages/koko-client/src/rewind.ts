// Shared rewind rules for both clients: when a file restore may be offered,
// and the words the choice and its outcome use. The daemon enforces the same
// rules; these helpers keep the offer honest before the person picks.
import type { RewindConversation, ThreadId, ThreadStatus } from "./types.ts"

/** The thread facts the shared-folder check reads. */
export interface FolderThread {
  id: ThreadId
  cwd: string
  status: ThreadStatus
}

/**
 * Whether another thread is working in this thread's folder right now, so a
 * file restore would pull files from under it. The daemon also refuses when
 * the other thread holds a live session the client cannot see; this check
 * covers what the thread list shows (a running or approval-waiting thread).
 */
export function folderSharedWithRunningThread(threads: readonly FolderThread[], thread: FolderThread): boolean {
  return threads.some(
    (other) =>
      other.id !== thread.id &&
      other.cwd === thread.cwd &&
      (other.status === "running" || other.status === "awaiting-approval"),
  )
}

/** The line a rewind outcome shows: what happened to the conversation and the files. */
export function rewindOutcomeText(filesRestored: boolean, conversation: RewindConversation): string {
  const files = filesRestored ? "Files restored to before this message." : "Files kept as they are."
  const talk =
    conversation === "fresh-session"
      ? "The next reply starts a fresh session with the kept history."
      : conversation === "unchanged"
        ? "The agent's session still holds the rewound turns."
        : "Later messages left the conversation."
  return `${files} ${talk}`
}
