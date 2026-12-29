// Unsent Pal mention drafts on this phone, persisted per thread so tagged Pal
// chips survive reloads and retries without losing their `koko://pal/<id>` paths.
import { File, Paths } from "expo-file-system";
import { Platform } from "react-native";
import type { ComposerMentionReference } from "../../../../packages/koko-client/src/composerTokens";
import {
  parsePalDraftStore,
  serializePalDraftStore,
  serializePalMentionDraft,
  type SerializedPalDraft,
  type SerializedPalDraftStore,
} from "./composerDraftModel";

const file = () => new File(Paths.document, "koko-pal-drafts.json");

let loaded = false;
let store: SerializedPalDraftStore = {};

function ensureLoaded() {
  if (loaded || Platform.OS === "web") return;
  loaded = true;
  try {
    const held = file();
    if (held.exists) store = parsePalDraftStore(held.textSync());
  } catch {
    store = {};
  }
}

function flush() {
  if (Platform.OS === "web") return;
  try {
    const held = file();
    if (!Object.keys(store).length) {
      if (held.exists) held.delete();
      return;
    }
    if (!held.exists) held.create();
    held.writeSync(serializePalDraftStore(store));
  } catch {
    // Live draft chips remain in memory even if disk write fails.
  }
}

export function loadPalDraft(threadId: string): SerializedPalDraft | null {
  ensureLoaded();
  return store[threadId] ?? null;
}

export function savePalDraft(
  threadId: string,
  text: string,
  mentionRefs: readonly ComposerMentionReference[],
) {
  ensureLoaded();
  const next = serializePalMentionDraft(text, mentionRefs);
  if (!next) {
    if (threadId in store) {
      delete store[threadId];
      flush();
    }
    return;
  }
  const prev = store[threadId];
  if (
    prev &&
    prev.text === next.text &&
    prev.parts.length === next.parts.length &&
    prev.parts.every((part, i) => part.path === next.parts[i]?.path)
  )
    return;
  store[threadId] = next;
  flush();
}

export function clearPalDraft(threadId: string) {
  ensureLoaded();
  if (!(threadId in store)) return;
  delete store[threadId];
  flush();
}
