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
  type QuestionDraft,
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
