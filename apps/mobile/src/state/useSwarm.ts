import { useEffect, useMemo, useSyncExternalStore } from "react";
import { supportsThreadSwarm, swarmHasWorking } from "../../../../packages/koko-client/src/swarm";
import type { Thread, ThreadSwarmSnapshot } from "../state/protocol";
import { errorText, rpc, threadMachine, threadSupports, useThreadConnection } from "./runtime";
import { THREAD_SWARM_FEATURE } from "./protocol";

export interface MobileSwarmEntry {
  swarm: ThreadSwarmSnapshot | null;
  etag?: string;
  loaded: boolean;
  error: string;
}

const EMPTY: MobileSwarmEntry = { swarm: null, loaded: false, error: "" };
const CACHED_SWARMS = 16;
const POLL_WORKING_MS = 1500;
const POLL_IDLE_MS = 5000;

interface Feed {
  threadId: string;
  entry: MobileSwarmEntry;
  listeners: Set<() => void>;
  openCount: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  pendingRefetch: boolean;
}

const feeds = new Map<string, Feed>();
const listenersById = new Map<string, Set<() => void>>();
let lruIds: string[] = [];

function stopTimer(feed: Feed | undefined) {
  if (feed?.timer) {
    clearTimeout(feed.timer);
    feed.timer = null;
  }
}

function touchLru(threadId: string) {
  lruIds = lruIds.filter((id) => id !== threadId);
  lruIds.push(threadId);
  while (lruIds.length > CACHED_SWARMS) {
    const oldest = lruIds[0]!;
    const feed = feeds.get(oldest);
    if (feed && (feed.listeners.size > 0 || feed.openCount > 0)) {
      lruIds.shift();
      lruIds.push(oldest);
      break;
    }
    lruIds.shift();
    stopTimer(feed);
    feeds.delete(oldest);
  }
}

function emit(feed: Feed) {
  const extra = listenersById.get(feed.threadId);
  if (extra) for (const listener of extra) listener();
}

function getOrCreateFeed(threadId: string): Feed {
  let feed = feeds.get(threadId);
  if (!feed) {
    feed = {
      threadId,
      entry: EMPTY,
      listeners: new Set(),
      openCount: 0,
      timer: null,
      inFlight: false,
      pendingRefetch: false,
    };
    feeds.set(threadId, feed);
  }
  touchLru(threadId);
  return feed;
}

function scheduleNext(feed: Feed) {
  stopTimer(feed);
  if (!feed.listeners.size) return;
  if (feed.openCount === 0 && !swarmHasWorking(feed.entry.swarm)) return;
  const delay = swarmHasWorking(feed.entry.swarm) ? POLL_WORKING_MS : POLL_IDLE_MS;
  feed.timer = setTimeout(() => {
    feed.timer = null;
    void fetchSwarm(feed);
  }, delay);
}

async function fetchSwarm(feed: Feed) {
  if (!threadSupports(feed.threadId, THREAD_SWARM_FEATURE)) {
    stopTimer(feed);
    return;
  }
  if (feed.inFlight) {
    feed.pendingRefetch = true;
    return;
  }
  feed.inFlight = true;
  feed.pendingRefetch = false;
  try {
    const owner = threadMachine(feed.threadId);
    const result = await rpc(
      "threads.swarm.get",
      {
        thread_id: feed.threadId,
        ...(feed.entry.etag ? { etag: feed.entry.etag } : {}),
      },
      owner,
    );
    if (result.unchanged) {
      if (!feed.entry.loaded || feed.entry.error) {
        feed.entry = { ...feed.entry, loaded: true, error: "", etag: result.etag ?? feed.entry.etag };
        emit(feed);
      }
    } else {
      feed.entry = {
        swarm: result.swarm ?? null,
        etag: result.etag,
        loaded: true,
        error: "",
      };
      emit(feed);
    }
  } catch (e) {
    feed.entry = { ...feed.entry, loaded: true, error: errorText(e) };
    emit(feed);
  } finally {
    feed.inFlight = false;
    if (feed.pendingRefetch && feed.listeners.size > 0) {
      feed.pendingRefetch = false;
      void fetchSwarm(feed);
    } else {
      scheduleNext(feed);
    }
  }
}

export function swarmSupported(threadId: string | null | undefined): boolean {
  if (!threadId) return false;
  return threadSupports(threadId, THREAD_SWARM_FEATURE);
}

export function refreshSwarm(threadId: string) {
  if (!threadId) return;
  void fetchSwarm(getOrCreateFeed(threadId));
}

export function useSwarm(
  thread: Thread | null | undefined,
  { active = true, open = false }: { active?: boolean; open?: boolean } = {},
): MobileSwarmEntry & { supported: boolean; refresh: () => void } {
  const threadId = thread?.id ?? "";
  const connection = useThreadConnection(threadId || undefined);
  const supported = useMemo(() => {
    if (!thread || thread.provider.kind !== "antigravity" || !connection.open) return false;
    return supportsThreadSwarm(threadSupports(thread.id, THREAD_SWARM_FEATURE) ? [THREAD_SWARM_FEATURE] : []);
  }, [thread, connection.open]);

  useEffect(() => {
    if (!threadId || !supported || !active) return;
    const feed = getOrCreateFeed(threadId);
    if (open) feed.openCount += 1;
    const token = () => {};
    feed.listeners.add(token);
    void fetchSwarm(feed);
    return () => {
      feed.listeners.delete(token);
      if (open) feed.openCount = Math.max(0, feed.openCount - 1);
      if (!feed.listeners.size) stopTimer(feed);
      else scheduleNext(feed);
    };
  }, [threadId, supported, active, open]);

  const entry = useSyncExternalStore(
    (listener) => {
      if (!threadId) return () => {};
      let set = listenersById.get(threadId);
      if (!set) listenersById.set(threadId, (set = new Set()));
      set.add(listener);
      return () => {
        set.delete(listener);
        if (!set.size) listenersById.delete(threadId);
      };
    },
    () => (threadId ? (feeds.get(threadId)?.entry ?? EMPTY) : EMPTY),
    () => EMPTY,
  );

  return {
    ...entry,
    supported,
    refresh: () => {
      if (threadId && supported) refreshSwarm(threadId);
    },
  };
}
