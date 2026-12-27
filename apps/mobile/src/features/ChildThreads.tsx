import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { mergeChildren, remoteChildrenOf } from "../machines/remoteChildren";
import type { Thread } from "../state/protocol";
import { childIsRunning, sortChildren } from "../state/orchestration";
import { machineHub, rpc, useMachineView, useThreadLive } from "../state/runtime";

const POLL_MS = 5000;
/** Parents whose last child list is kept: the open thread, the sheet over it, a few recent. */
const CACHED_PARENTS = 16;

/**
 * The last child list loaded per parent thread, shared by every reader. The thread
 * screen loads it first, so the Agents sheet (and the iPad inspector) open on it at
 * once instead of empty, then reload behind it. Bounded, oldest out first.
 */
const lastChildren = new Map<string, Thread[]>();
const childListeners = new Set<() => void>();
function remember(id: string, children: Thread[]) {
  lastChildren.delete(id);
  lastChildren.set(id, children);
  while (lastChildren.size > CACHED_PARENTS) lastChildren.delete(lastChildren.keys().next().value!);
  for (const listener of childListeners) listener();
}
const NONE: Thread[] = [];

/**
 * The child list the thread screen already loaded for a parent, read without loading it again. Transcript rows
 * resolve their delegated child from this list: delegated children are not in the main thread list, so a lookup
 * there finds nothing and the row stays on Working after the agent finishes.
 */
export function useLoadedChildThreads(parentId: string | undefined): Thread[] {
  const subscribe = useCallback((listener: () => void) => {
    childListeners.add(listener);
    return () => { childListeners.delete(listener); };
  }, []);
  const snapshot = useCallback(() => (parentId && lastChildren.get(parentId)) || NONE, [parentId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
/** A poll that brings back the same children keeps the old array, so nothing downstream redraws. */
function sameChildren(a: readonly Thread[], b: readonly Thread[]) {
  return (
    a.length === b.length &&
    a.every((thread, index) => {
      const other = b[index]!;
      return (
        thread.id === other.id &&
        thread.last_seq === other.last_seq &&
        thread.updated_at === other.updated_at &&
        thread.status === other.status &&
        thread.title === other.title
      );
    })
  );
}

/**
 * Threads this one started: delegated agents and subagents. They are left out of
 * the library, so the Agents sheet is how you reach them. A child's own progress
 * does not reach this thread's events, so the list reloads when the parent moves
 * and polls while anything runs. A thread on another machine is read from that machine
 * (and follows its `threads.changed`); a child another machine started under it joins from the
 * merged lists and opens on its own machine.
 */
export function useChildThreads(thread?: Thread | null, active = true): Thread[] {
  const id = thread?.id;
  const [loaded, setLoaded] = useState<{ id: string | undefined; children: Thread[] }>(() => ({
    id,
    children: (id && lastChildren.get(id)) || NONE,
  }));
  // A new parent starts from its cached list (or none), never the previous parent's.
  const children = loaded.id === id ? loaded.children : (id && lastChildren.get(id)) || NONE;
  const generation = useRef(0);
  const view = useMachineView();
  // The machine that owns the thread: `threads.list` takes a parent id, which does not name a machine by itself.
  const owner = id && view.machines.length > 1 ? machineHub().machineOfThread(id) : undefined;
  const connected = useThreadLive(id);
  const load = useCallback(async () => {
    if (!id || !connected) return;
    const current = ++generation.current;
    try {
      const result = await rpc(
        "threads.list",
        { parent_thread_id: id, include_archived: true },
        owner,
      );
      if (current !== generation.current) return;
      const sorted = sortChildren(result.threads);
      const previous = lastChildren.get(id);
      const next = previous && sameChildren(previous, sorted) ? previous : sorted;
      remember(id, next);
      setLoaded((current) => (current.id === id && current.children === next ? current : { id, children: next }));
    } catch {
      // Keep the last list; the next change or poll retries.
    }
  }, [id, connected, owner]);
  useEffect(() => {
    void load();
    return () => {
      generation.current++;
    };
  }, [load, thread?.last_seq, thread?.status]);
  // A thread on another machine: that machine's list changes reach the phone as `threads.changed`.
  useEffect(() => {
    if (!active || !id || !owner || owner === machineHub().primaryMachineId) return;
    try {
      return machineHub().set.handleFor(owner).onNotification("threads.changed", () => void load());
    } catch {
      return;
    }
  }, [active, id, owner, load]);
  const remote = useMemo(
    () => (id && owner ? remoteChildrenOf(view.threads.all, owner, id) : NONE),
    [view, id, owner],
  );
  const all = useMemo(() => mergeChildren(children, remote), [children, remote]);
  const running = all.some(childIsRunning);
  useEffect(() => {
    if (!active || (!running && thread?.status !== "running")) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, running, thread?.status, load]);
  return all;
}
