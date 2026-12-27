// Starting, promoting, and closing mobile side chats (#51). One behavior for
// the composer entry and the thread menu entry: go straight to the most
// recently used side chat, or create one read-only (supervised) beside the
// thread. The unconfirmed start is saved before the call, so a restart
// before confirmation retries the same operation instead of making a second
// empty side chat.
import { randomUUID } from "expo-crypto";
import { router } from "expo-router";
import * as SecureStore from "expo-secure-store";
import type { Thread } from "../state/protocol";
import { rpc } from "../state/runtime";
import {
  mostRecentSideChat,
  parsePendingSideChat,
  pendingOperationId,
  serialQueue,
  sideChatRefusal,
  singleFlight,
  type PendingSideChat,
} from "../state/sideChatModel";

const PENDING_KEY = "koko.sideChat.pending";

// Every touch of the restart record goes through this queue, so a clear
// finishes before the next start saves and can never erase a newer record.
const pendingStore = serialQueue();

async function readPending(): Promise<PendingSideChat | null> {
  return parsePendingSideChat(await SecureStore.getItemAsync(PENDING_KEY).catch(() => null));
}

/** Save this start before the call, reusing a saved retry for the parent. */
function claimPending(parentId: string, fresh: string): Promise<string> {
  return pendingStore(async () => {
    const operationId = pendingOperationId(await readPending(), parentId, fresh);
    await SecureStore.setItemAsync(
      PENDING_KEY,
      JSON.stringify({ parentId, operationId } satisfies PendingSideChat),
    ).catch(() => {});
    return operationId;
  });
}

/** Clear the saved start only while it still names this operation. */
function clearPending(operationId: string): Promise<void> {
  return pendingStore(async () => {
    const pending = await readPending();
    if (pending?.operationId === operationId)
      await SecureStore.deleteItemAsync(PENDING_KEY).catch(() => {});
  });
}

/** Clear a saved start for this parent; it already landed as `recent`. */
function clearPendingForParent(parentId: string): Promise<void> {
  return pendingStore(async () => {
    const pending = await readPending();
    if (pending?.parentId === parentId)
      await SecureStore.deleteItemAsync(PENDING_KEY).catch(() => {});
  });
}

export function openThread(threadId: string, replace = false) {
  const route = { pathname: "/thread/[id]", params: { id: threadId } } as const;
  // Switching between side chats replaces the current one, so back returns
  // to the main thread instead of walking every side chat visited.
  if (replace) router.replace(route);
  else router.push(route);
}

// In-flight opens and starts, keyed by parent thread. A double tap on the
// menu, the composer entry, or New joins the first call instead of pushing
// the thread twice or starting a second side chat.
const opening = new Map<string, Promise<void>>();
const starting = new Map<string, Promise<void>>();

/**
 * Create a side chat beside `parent` and enter it. Throws with the refusal
 * or the daemon error; the saved start stays for the retry either way.
 * `seed` runs with the new thread id before it opens, so a quote picked in
 * the parent is already held in the side chat's composer on arrival (#39).
 * `replace` swaps the current route for the side chat instead of pushing
 * it, so back returns to the parent, not to the sheet that started it.
 */
export function createSideChat(
  parent: Thread,
  options: { seed?: (threadId: string) => void; replace?: boolean } = {},
): Promise<void> {
  return singleFlight(starting, parent.id, () => startSideChat(parent, options));
}

async function startSideChat(
  parent: Thread,
  options: { seed?: (threadId: string) => void; replace?: boolean },
): Promise<void> {
  const refusal = sideChatRefusal(parent);
  if (refusal) throw new Error(refusal);
  const operationId = await claimPending(parent.id, randomUUID());
  const result = await rpc("threads.fork", {
    thread_id: parent.id,
    environment: "local",
    side_chat: true,
    title: `Side chat · ${parent.title}`,
    // Read-only by default: it asks before editing or running anything,
    // whatever mode the parent runs in. Promoting is the opt-in.
    permission_mode: "supervised",
    operation_id: operationId,
  });
  await clearPending(operationId);
  options.seed?.(result.thread.id);
  openThread(result.thread.id, options.replace);
}

/** The side-question entry: most recent side chat, or a new one. */
export function openSideChat(parent: Thread, threads: readonly Thread[]): Promise<void> {
  return singleFlight(opening, parent.id, () => openSideChatOnce(parent, threads));
}

async function openSideChatOnce(parent: Thread, threads: readonly Thread[]): Promise<void> {
  const refusal = sideChatRefusal(parent);
  if (refusal) throw new Error(refusal);
  const recent = mostRecentSideChat(threads, parent.id);
  if (recent) {
    // A saved start for this parent already landed; it is this chat.
    await clearPendingForParent(parent.id);
    openThread(recent.id);
    return;
  }
  await createSideChat(parent);
}

/** Promotion: a normal thread again, carrying the parent's permission mode. */
export async function promoteSideChat(side: Thread, parent?: Thread | null): Promise<void> {
  await rpc("threads.update", {
    thread_id: side.id,
    promote_side_chat: true,
    ...(parent && parent.permission_mode !== side.permission_mode
      ? { permission_mode: parent.permission_mode }
      : {}),
  });
}
