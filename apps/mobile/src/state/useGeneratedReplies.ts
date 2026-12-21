import * as SecureStore from "expo-secure-store";
import { useEffect, useState } from "react";
import { createReplyPool, generateReplies, replyExcerpt, replyModels } from "./replyGeneration";
import { useReplySuggestionSettings } from "./replySuggestions";

export const replyPool = createReplyPool();
const KEY = "koko.replies.openrouter";
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

export async function hasReplyKey() {
  return !!(await SecureStore.getItemAsync(KEY));
}

export async function saveReplyKey(key: string) {
  if (key) await SecureStore.setItemAsync(KEY, key, options);
  else await SecureStore.deleteItemAsync(KEY);
  replyPool.clear();
}

export function useGeneratedReplies(
  enabled: boolean, machine: string | undefined, thread: string,
  preview: string | null | undefined, local: readonly string[],
) {
  const prefs = useReplySuggestionSettings();
  const model = prefs.model !== "on-device" && prefs.model.provider === "openrouter"
    ? prefs.model.id : "";
  const excerpt = enabled && machine && prefs.enabled && local.length && preview &&
    replyModels.some(m => m.id === model) ? replyExcerpt(preview) : "";
  const style = !prefs.personalization ? "" : local[0] === local[0]?.toLowerCase()
    ? "Use casual lowercase." : "Use sentence case.";
  const id = excerpt ? JSON.stringify([machine, thread, model, preview, style]) : "";
  const [result, setResult] = useState<{ id: string; replies: string[] }>();
  useEffect(() => {
    if (!id) { setResult(undefined); return; }
    let cancelled = false;
    let stop: (() => void) | undefined;
    void SecureStore.getItemAsync(KEY).then(key => {
      if (cancelled || !key) return;
      stop = replyPool.schedule(id,
        signal => generateReplies(model, excerpt, key, signal, style),
        replies => setResult({ id, replies }));
    }).catch(() => {});
    return () => { cancelled = true; stop?.(); };
  }, [id, model, excerpt, style]);
  return id && result?.id === id ? result.replies : local;
}
