// Live provider startup/wake-up progress (`threads.session_progress`), keyed
// by thread id and tagged with its source machine so disconnects clear only
// that machine's entries. Mirrors `requestProgress.ts` for primary and remote
// machine connections.
import { useSyncExternalStore } from "react";
import type { KokoClient } from "../../../../packages/koko-client/src/client";
import { isThreadsSessionProgress } from "../../../../packages/koko-client/src/sessionProgress.ts";
import {
  THREADS_SESSION_PROGRESS_NOTIFICATION,
  type ThreadId,
  type ThreadsSessionProgress,
} from "../../../../packages/koko-client/src/types.ts";

interface Entry {
  source: string;
  progress: ThreadsSessionProgress;
}

const entries = new Map<ThreadId, Entry>();
const listeners = new Set<() => void>();
let client: KokoClient | null = null;
const emit = () => listeners.forEach((listener) => listener());

export function applySessionProgress(next: ThreadsSessionProgress, source = "primary") {
  const existing = entries.get(next.thread_id);
  if (next.finished) {
    if (!existing || existing.progress.turn_id !== next.turn_id) return;
    entries.delete(next.thread_id);
    emit();
    return;
  }
  entries.set(next.thread_id, { source, progress: { ...next } });
  emit();
}

export function clearSessionProgress(source?: string) {
  if (source === undefined) {
    if (entries.size === 0) return;
    entries.clear();
    emit();
    return;
  }
  let changed = false;
  for (const [threadId, entry] of entries) {
    if (entry.source === source) {
      entries.delete(threadId);
      changed = true;
    }
  }
  if (changed) emit();
}

type Route = (threadId: string | null | undefined) => KokoClient | null;
let route: Route = () => null;
export function setSessionProgressRouter(next: Route | null) {
  route = next ?? (() => null);
}
const ownerOf = (threadId: string | null | undefined): KokoClient | null => {
  try {
    return route(threadId);
  } catch {
    return null;
  }
};

export function attachSessionProgress(next: KokoClient, current: () => boolean) {
  client = next;
  clearSessionProgress("primary");
  next.onNotification(THREADS_SESSION_PROGRESS_NOTIFICATION, (params) => {
    if (current() && client === next && isThreadsSessionProgress(params)) {
      applySessionProgress(params, "primary");
    }
  });
  next.onStatus((status) => {
    if (status !== "open" && current() && client === next) {
      clearSessionProgress("primary");
    }
  });
}

const followed = new Map<KokoClient, { threads: Map<string, number>; stops: (() => void)[] }>();

/** Follow provider startup progress for a thread on another machine while its screen is mounted. */
export function followThreadSessionProgress(threadId: string): () => void {
  const remote = ownerOf(threadId);
  if (!remote || remote === client) return () => {};
  const source = `remote:${threadId}`;
  let entry = followed.get(remote);
  if (!entry) {
    const threads = new Map<string, number>();
    entry = {
      threads,
      stops: [
        remote.onNotification(THREADS_SESSION_PROGRESS_NOTIFICATION, (params) => {
          if (isThreadsSessionProgress(params) && threads.has(params.thread_id)) {
            applySessionProgress(params, `remote:${params.thread_id}`);
          }
        }),
        remote.onStatus((status) => {
          if (status !== "open") {
            for (const id of threads.keys()) clearSessionProgress(`remote:${id}`);
          }
        }),
      ],
    };
    followed.set(remote, entry);
  }
  const { threads } = entry;
  threads.set(threadId, (threads.get(threadId) ?? 0) + 1);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    const left = (threads.get(threadId) ?? 1) - 1;
    if (left > 0) threads.set(threadId, left);
    else {
      threads.delete(threadId);
      // Another mounted screen may still follow this thread. Only the last
      // follower leaving clears its progress, or that screen loses the
      // startup label until the machine happens to send another update.
      clearSessionProgress(source);
    }
    if (threads.size === 0) {
      followed.get(remote)?.stops.forEach((stop) => stop());
      followed.delete(remote);
    }
  };
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const getSessionProgress = (threadId: string | null | undefined): ThreadsSessionProgress | undefined =>
  threadId ? entries.get(threadId)?.progress : undefined;

export function useSessionProgress(threadId: string | null | undefined): ThreadsSessionProgress | undefined {
  return useSyncExternalStore(subscribe, () => getSessionProgress(threadId));
}
