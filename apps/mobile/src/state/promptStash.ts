// The prompt stash on this phone (#40), kept across launches in a document
// file like the machine picks (`state/machineTarget.ts`): a hundred prompts
// with their mention chips are too much for a keychain item, and losing the
// file only costs the stash. This phone's stash only; other clients keep
// their own. The rules live in `promptStashModel.ts`.
import { File, Paths } from "expo-file-system";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  addStashEntry,
  parsePromptStash,
  removeStashEntry,
  restoreStashEntry,
  serializePromptStash,
  stashNewestFirst,
  type PromptStashEntry,
} from "./promptStashModel";

export type { PromptStashEntry } from "./promptStashModel";
export { PROMPT_STASH_LIMIT, stashAttachmentAction, stashPreview } from "./promptStashModel";

const file = () => new File(Paths.document, "koko-prompt-stash.json");

function readStash(): PromptStashEntry[] {
  if (Platform.OS === "web") return [];
  try {
    const held = file();
    return held.exists ? parsePromptStash(held.textSync()) : [];
  } catch {
    return [];
  }
}

let entries: PromptStashEntry[] = readStash();
let newestFirst: PromptStashEntry[] = stashNewestFirst(entries);
const listeners = new Set<() => void>();

/** Persist, then publish. A write that fails keeps the old list, so the UI never promises a stash the phone did not keep. */
function publish(next: PromptStashEntry[]): boolean {
  if (Platform.OS !== "web") {
    try {
      const held = file();
      if (!held.exists) held.create();
      held.writeSync(serializePromptStash(next));
    } catch {
      return false;
    }
  }
  entries = next;
  newestFirst = stashNewestFirst(entries);
  listeners.forEach((fn) => fn());
  return true;
}

/** Stash one prompt. False when the stash is full or the phone could not keep it; nothing is dropped either way. */
export function addPromptStash(entry: PromptStashEntry): boolean {
  const next = addStashEntry(entries, entry);
  return next !== null && publish(next);
}

export function removePromptStash(id: string): boolean {
  if (!entries.some((entry) => entry.id === id)) return true;
  return publish(removeStashEntry(entries, id));
}

/**
 * Discard one entry and hand it back with its place, so the Undo toast can
 * restore the exact prior state. Null when it was not held or the phone
 * could not keep the shorter list.
 */
export function discardPromptStash(
  id: string,
): { entry: PromptStashEntry; index: number } | null {
  const index = entries.findIndex((entry) => entry.id === id);
  if (index < 0) return null;
  const entry = entries[index]!;
  return publish(removeStashEntry(entries, id)) ? { entry, index } : null;
}

/** Undo a discard, back at its prior place. False when the stash filled meanwhile or the write failed. */
export function restorePromptStash(entry: PromptStashEntry, index: number): boolean {
  const next = restoreStashEntry(entries, entry, index);
  return next !== null && publish(next);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const readSnapshot = () => newestFirst;

/** The stash, newest first; re-renders when any composer stashes or restores. */
export function usePromptStash(): PromptStashEntry[] {
  return useSyncExternalStore(subscribe, readSnapshot, readSnapshot);
}
