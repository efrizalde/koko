// The desktop's live-progress ordering (#658, #745): one tracker fed by the local
// event stream (`nav/live.ts`) and every other machine's (`nav/remoteLive.ts`),
// keyed per machine. Local threads carry no `machineId`, so they key under
// null; a remote thread keys under its owner, so identical ids never collide.
import { LiveProgress, byPinnedThenRecentLive, byRecentLive, type LiveProgressOf } from '../../../packages/koko-client/src/liveProgress.ts'
import type { Thread } from '../../../packages/koko-client/src/types.ts'

export const liveProgress = new LiveProgress()

export const progressOfThread: LiveProgressOf = (thread: Thread) =>
  liveProgress.get((thread as Thread & { machineId?: string }).machineId, thread.id)

/** Pinned first, then most recent by run-anchor-or-persisted time: the sidebar order. */
export const byPinnedThenNewestLive = byPinnedThenRecentLive(progressOfThread)

/** Most recent first by run-anchor-or-persisted time (Recents, free chats). */
export const byRecentLiveDesktop = byRecentLive(progressOfThread)
