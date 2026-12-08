// Live state of the daemon's multi-step request cards (sign-in, macOS permission, a question with a
// deadline), keyed by approval id. The daemon pushes `requests.progress`; the method of the same name
// lists the live cards on connect and when a card mounts. Never persisted: an entry goes when its
// approval resolves (the card unmounts) or the connection changes. A card of another machine's thread reads, follows
// and presses on that machine (`setRequestRouter`), as approvals are answered there (#372).
import { useSyncExternalStore } from "react";
import type { KokoClient } from "../../../../packages/koko-client/src/client";
import { REQUESTS_PROGRESS_NOTIFICATION, type RequestProgress } from "./protocol";

const items = new Map<string, RequestProgress>();
const listeners = new Set<() => void>();
let client: KokoClient | null = null;
let isCurrent = () => false;
const emit = () => listeners.forEach((listener) => listener());

const stale = (kept: RequestProgress | undefined, next: RequestProgress) => {
  if (!kept) return false;
  const a = Date.parse(kept.updated_at);
  const b = Date.parse(next.updated_at);
  return !Number.isNaN(a) && !Number.isNaN(b) && b < a;
};

function apply(next: RequestProgress) {
  // A run-in-terminal item has no card: the terminal is on the computer.
  if (next.kind === "terminal" || stale(items.get(next.approval_id), next)) return;
  items.set(next.approval_id, next);
  emit();
}

type Route = (threadId: string | null | undefined) => KokoClient | null;
/** The client of the machine that owns a thread when it isn't the computer the phone is at; null for that computer. */
let route: Route = () => null;
export function setRequestRouter(next: Route | null) {
  route = next ?? (() => null);
}
const ownerOf = (threadId: string | null | undefined): KokoClient | null => {
  try {
    return route(threadId) ?? (isCurrent() ? client : null);
  } catch {
    return null; // that machine is offline
  }
};

/** Follow one connection's request progress. Called with the other live feeds when the client changes. */
export function attachRequestProgress(next: KokoClient, current: () => boolean) {
  client = next;
  isCurrent = current;
  items.clear();
  emit();
  next.onNotification(REQUESTS_PROGRESS_NOTIFICATION, (params) => {
    if (current() && client === next && params && typeof params === "object") apply(params as RequestProgress);
  });
  next.onStatus((status) => {
    if (status === "open" && current() && client === next) void refreshRequestProgress();
  });
}

/** Read the live cards (one thread's, or all) and fold them in. An older daemon has none. */
export async function refreshRequestProgress(threadId?: string) {
  const active = threadId ? ownerOf(threadId) : isCurrent() ? client : null;
  if (!active || active.status !== "open") return;
  try {
    const { items: list } = await active.call("requests.progress", threadId ? { thread_id: threadId } : {});
    if (active === client || active === ownerOf(threadId)) list.forEach(apply);
  } catch {
    // No request progress on this daemon: cards keep their asking state.
  }
}

export function forgetRequestProgress(approvalId: string) {
  if (items.delete(approvalId)) emit();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const getRequestProgress = (approvalId: string): RequestProgress | null => items.get(approvalId) ?? null;
export function useRequestProgress(approvalId: string): RequestProgress | null {
  return useSyncExternalStore(subscribe, () => items.get(approvalId) ?? null);
}

/** A card's button that is not an answer, pressed on the machine that owns the card's thread. Throws when it can't be sent;
 *  what it did arrives as progress, which is read again. */
export async function actOnRequest(approvalId: string, action: string, value?: string, threadId = items.get(approvalId)?.thread_id) {
  const owner = ownerOf(threadId);
  if (!owner) throw new Error("Your computer is not connected. Reconnect, then try again.");
  await owner.call("requests.act", { approval_id: approvalId, action, ...(value === undefined ? {} : { value }) });
  if (threadId) void refreshRequestProgress(threadId);
}

/** Clients of other machines whose request progress is followed, with the threads whose cards are mounted. */
const followed = new Map<KokoClient, { threads: Map<string, number>; stops: (() => void)[] }>();

/** Follow the progress of another machine's card while it is mounted (the phone's own computer is always followed). Returns
 *  the stop for the card's unmount. */
export function followThreadRequestProgress(threadId: string): () => void {
  void refreshRequestProgress(threadId);
  let owner: KokoClient | null = null;
  try {
    owner = route(threadId);
  } catch {
    owner = null;
  }
  if (!owner || owner === client) return () => {};
  const remote = owner;
  let entry = followed.get(remote);
  if (!entry) {
    const threads = new Map<string, number>();
    entry = {
      threads,
      stops: [
        remote.onNotification(REQUESTS_PROGRESS_NOTIFICATION, (params) => {
          const next = params as RequestProgress | null;
          if (next && typeof next === "object" && threads.has(next.thread_id)) apply(next);
        }),
        remote.onStatus((status) => {
          if (status === "open") for (const id of threads.keys()) void refreshRequestProgress(id);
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
    else threads.delete(threadId);
    if (threads.size === 0) {
      followed.get(remote)?.stops.forEach((stop) => stop());
      followed.delete(remote);
    }
  };
}
