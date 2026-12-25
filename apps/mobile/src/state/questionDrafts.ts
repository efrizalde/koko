// Draft answers to pending questions, kept on the device so they survive
// navigation and restart (`packages/koko-client/src/questionDrafts.ts` holds
// the shape and the restore rules). A draft lives from the first pick or
// keystroke until the question is answered, declined, restored, or dismissed.
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import * as SecureStore from "expo-secure-store";
import {
  draftWorthSaving,
  parseQuestionDrafts,
  pruneQuestionDrafts,
  sameQuestionDraftAnswers,
  type QuestionDraft,
  type QuestionDraftAnswer,
  type QuestionDrafts,
} from "../../../../packages/koko-client/src/questionDrafts";

const KEY = "koko.question.drafts";

let drafts: QuestionDrafts = {};
const listeners = new Set<() => void>();

function publish(next: QuestionDrafts) {
  drafts = pruneQuestionDrafts(next);
  listeners.forEach((fn) => fn());
  if (Platform.OS !== "web")
    void SecureStore.setItemAsync(KEY, JSON.stringify(drafts)).catch(() => {});
}

// Read the kept drafts back once; cards re-open on them when they arrive.
if (Platform.OS !== "web")
  void SecureStore.getItemAsync(KEY)
    .then((value) => {
      if (!value) return;
      const kept = parseQuestionDrafts(JSON.parse(value));
      if (Object.keys(kept).length) publish({ ...kept, ...drafts });
    })
    .catch(() => {});

export function questionDraft(key: string): QuestionDraft | undefined {
  return drafts[key];
}

export function saveQuestionDraft(draft: QuestionDraft) {
  if (!draftWorthSaving(draft)) {
    clearQuestionDraft(draft.key);
    return;
  }
  publish({ ...drafts, [draft.key]: draft });
}

export function clearQuestionDraft(key: string) {
  if (!(key in drafts)) return;
  const next = { ...drafts };
  delete next[key];
  publish(next);
}

/**
 * A completing send clears the saved draft only when it still holds exactly
 * the answers that were sent; answers typed while the send waited are a
 * newer draft and stay for the expired-question restore to give back.
 */
export function clearQuestionDraftIfUnchanged(
  key: string,
  sent: readonly QuestionDraftAnswer[] | undefined,
) {
  if (!sameQuestionDraftAnswers(drafts[key]?.answers, sent)) return;
  clearQuestionDraft(key);
}

export function useQuestionDrafts(): QuestionDrafts {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => drafts,
    () => drafts,
  );
}

// Lines a declined question returns to its thread composer as an unsent draft.
// The card queues them; the thread screen hands them to the composer, which
// merges them after whatever is already typed. Nothing here sends anything.
let pendingRestores: Record<string, string[]> = {};
const restoreListeners = new Set<() => void>();

export function queueQuestionRestore(threadId: string, lines: string[]) {
  if (!lines.length) return;
  pendingRestores = { ...pendingRestores, [threadId]: [...(pendingRestores[threadId] ?? []), ...lines] };
  restoreListeners.forEach((fn) => fn());
}

export function clearQuestionRestore(threadId: string) {
  if (!(threadId in pendingRestores)) return;
  const next = { ...pendingRestores };
  delete next[threadId];
  pendingRestores = next;
  restoreListeners.forEach((fn) => fn());
}

export function usePendingQuestionRestore(threadId: string): string[] | undefined {
  return useSyncExternalStore(
    (fn) => {
      restoreListeners.add(fn);
      return () => { restoreListeners.delete(fn); };
    },
    () => pendingRestores[threadId],
    () => pendingRestores[threadId],
  );
}
