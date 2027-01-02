// Side chats on mobile (#51): a disposable lane beside a thread. The daemon
// marks one with `forked_from.side_chat`; older side chats only carry the
// desktop title shape, so both count (same rule as the desktop lineage).
// Pure, so it runs in tests.
import type { Thread } from "../../../../packages/koko-client/src/types.ts";

export function isSideChat(thread: Pick<Thread, "title" | "forked_from">): boolean {
  const fork = thread.forked_from;
  if (!fork) return false;
  return fork.side_chat ?? (fork.environment === "local" && thread.title === `Side chat · ${fork.title}`);
}

/** The parent a side chat belongs to, or null for any other thread. */
export function sideChatParent(thread: Thread): string | null {
  if (!isSideChat(thread)) return null;
  const parent = thread.forked_from?.thread_id;
  return parent && parent !== thread.id ? parent : null;
}

/** A thread's live side chats, most recently used first. */
export function sideChatsOf(threads: readonly Thread[], parentId: string): Thread[] {
  return threads
    .filter((t) => t.status !== "archived" && sideChatParent(t) === parentId)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.created_at.localeCompare(a.created_at));
}

/** One tap goes straight to the most recently used side chat, never a list. */
export function mostRecentSideChat(threads: readonly Thread[], parentId: string): Thread | null {
  return sideChatsOf(threads, parentId)[0] ?? null;
}

/** The next side chat to switch to, wrapping; null when there is no other. */
export function nextSideChat(threads: readonly Thread[], parentId: string, currentId: string): Thread | null {
  const chats = sideChatsOf(threads, parentId);
  const index = chats.findIndex((t) => t.id === currentId);
  if (index === -1) return chats[0] ?? null;
  if (chats.length < 2) return null;
  return chats[(index + 1) % chats.length] ?? null;
}

/** Why a side chat cannot start from this thread, or null when it can. */
export function sideChatRefusal(thread: Thread): string | null {
  if (isSideChat(thread)) return "Start a new side chat from the bar above the composer.";
  if (thread.subagent || thread.inbound || thread.moved || thread.read_only || thread.status === "archived")
    return "Start a side chat from an active conversation.";
  return null;
}

/**
 * Run `run` once per key while it is in flight: repeat calls for the same
 * key join the first promise, other keys run beside it, and the key frees
 * when the work settles, failed or not, so a retry can start fresh.
 */
export function singleFlight<K>(
  flights: Map<K, Promise<void>>,
  key: K,
  run: () => Promise<void>,
): Promise<void> {
  const held = flights.get(key);
  if (held) return held;
  const flight = run().finally(() => {
    if (flights.get(key) === flight) flights.delete(key);
  });
  flights.set(key, flight);
  return flight;
}

/** The restart record: one unconfirmed start, keyed so a retry reuses it. */
export type PendingSideChat = { parentId: string; operationId: string };

export function parsePendingSideChat(raw: string | null): PendingSideChat | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PendingSideChat>;
    return typeof value.parentId === "string" && value.parentId.trim() &&
      typeof value.operationId === "string" && value.operationId.trim()
      ? { parentId: value.parentId, operationId: value.operationId }
      : null;
  } catch {
    return null;
  }
}

/**
 * The operation id a start must use: the saved one when it is for this
 * parent (a retry after a restart continues the same side chat), else the
 * fresh one the caller made.
 */
export function pendingOperationId(
  pending: PendingSideChat | null,
  parentId: string,
  fresh: string,
): string {
  return pending?.parentId === parentId ? pending.operationId : fresh;
}

/**
 * Run store work one piece at a time, in call order. The restart record is
 * a single slot: a clear that read the old record must finish deleting
 * before a newer start saves its own, or the late delete erases the new
 * record and a restart retry starts a second side chat.
 */
export function serialQueue(): <T>(run: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (run) => {
    const result = tail.then(run, run);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}
