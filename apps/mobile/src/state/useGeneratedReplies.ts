import * as SecureStore from "expo-secure-store";
import { useEffect, useState } from "react";
import { createReplyPool, generateReplies, parseGeneratedReplies, replyExcerpt, replyModels } from "./replyGeneration";
import { useReplySuggestionSettings } from "./replySuggestions";
import { connectedReplyTarget } from "./replySuggestionsModel";
import { rpc, threadSupports } from "./runtime";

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
  const choice = prefs.model;
  const target = enabled && prefs.enabled ? connectedReplyTarget(choice, machine) : undefined;
  const connected = target && threadSupports(thread, "thread.suggest_replies.v1") ? target : undefined;
  const model = choice !== "on-device" && choice.provider === "openrouter" ? choice.id : "";
  const excerpt = enabled && machine && prefs.enabled && local.length && preview &&
    (connected || replyModels.some(m => m.id === model)) ? replyExcerpt(preview) : "";
  const lowercase = prefs.personalization ? local[0] === local[0]?.toLowerCase() : undefined;
  const style = lowercase === undefined ? "" : lowercase ? "Use casual lowercase." : "Use sentence case.";
  const id = excerpt ? JSON.stringify([machine, thread, connected ?? model, preview, style]) : "";
  const [result, setResult] = useState<{ id: string; replies: string[] }>();
  useEffect(() => {
    if (!id) { setResult(undefined); return; }
    if (connected) {
      return replyPool.schedule(id, async () => {
        const replies = await rpc("threads.suggest_replies", {
          thread_id: thread,
          provider: { kind: connected.provider, instance: connected.instance },
          model: connected.id, excerpt,
          lowercase,
        }, connected.machine);
        return { replies: parseGeneratedReplies(replies) };
      }, replies => setResult({ id, replies }));
    }
    let cancelled = false;
    let stop: (() => void) | undefined;
    void SecureStore.getItemAsync(KEY).then(key => {
      if (cancelled || !key) return;
      stop = replyPool.schedule(id,
        signal => generateReplies(model, excerpt, key, signal, style),
        replies => setResult({ id, replies }));
    }).catch(() => {});
    return () => { cancelled = true; stop?.(); };
  }, [id, model, excerpt, style, lowercase, connected, thread]);
  return id && result?.id === id ? result.replies : local;
}
