// Your message color on the phone (#270): the same presets and contrast
// convergence as desktop, from the shared client model. The pick is kept on
// this device only in SecureStore (never synced to a computer) and shared by
// Settings and every conversation through a tiny external store like
// `transcriptDensity.ts`. No pick keeps the theme's own bubble fill.
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { normalizeOwnBubbleColor } from "../../../../packages/koko-client/src/ownBubbleColor";

// SecureStore keys allow [A-Za-z0-9._-].
const KEY = "koko.transcript.ownBubbleColor";

let chosen: string | null = null;
let loadStarted = false;
let loaded = false;
let changedBeforeLoad = false;
const listeners = new Set<() => void>();
function publish(next: string | null) {
  chosen = next;
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const read = () => chosen;

function save() {
  if (Platform.OS === "web") return;
  if (chosen)
    void SecureStore.setItemAsync(KEY, chosen).catch(() => {});
  else
    void SecureStore.deleteItemAsync(KEY).catch(() => {});
}

function loadOnce() {
  if (loadStarted || Platform.OS === "web") return;
  loadStarted = true;
  void SecureStore.getItemAsync(KEY)
    .then((raw) => {
      loaded = true;
      // A pick that raced the load wins; write it back over the stale read.
      if (changedBeforeLoad) save();
      else publish(normalizeOwnBubbleColor(raw));
    })
    .catch(() => {
      loaded = true;
    });
}

/** The current pick and the setter that applies it to every conversation at once. */
export function useOwnBubbleColor() {
  const current = useSyncExternalStore(subscribe, read, read);
  useEffect(loadOnce, []);
  const setColor = useCallback((next: string | null) => {
    const normalized = normalizeOwnBubbleColor(next);
    if (normalized === chosen) return;
    if (!loaded) changedBeforeLoad = true;
    publish(normalized);
    save();
  }, []);
  return { color: current, setColor };
}
