// The reader's transcript density choice, kept on this device only in
// SecureStore (never synced to a computer) and shared by Settings and every
// conversation through a tiny external store like `usageFill.ts`. The default
// stays show-all until the reader picks a quieter mode. Visibility rules are
// pure and live in `transcriptDensityModel.ts`.
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  normalizeTranscriptDensity,
  type TranscriptDensity,
} from "./transcriptDensityModel";

export type { TranscriptDensity };

// SecureStore keys allow [A-Za-z0-9._-].
const KEY = "koko.transcript.density";

let density: TranscriptDensity = "all";
let loadStarted = false;
let loaded = false;
let changedBeforeLoad = false;
const listeners = new Set<() => void>();
function publish(next: TranscriptDensity) {
  density = next;
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const read = () => density;

function save() {
  if (Platform.OS !== "web") {
    void SecureStore.setItemAsync(KEY, density).catch(() => {});
  }
}

function loadOnce() {
  if (loadStarted || Platform.OS === "web") return;
  loadStarted = true;
  void SecureStore.getItemAsync(KEY)
    .then((raw) => {
      loaded = true;
      // A switch that raced the load wins; write it back over the stale read.
      if (changedBeforeLoad) save();
      else publish(normalizeTranscriptDensity(raw));
    })
    .catch(() => {
      loaded = true;
    });
}

/** The current density and the switch that applies it to every conversation at once. */
export function useTranscriptDensity() {
  const current = useSyncExternalStore(subscribe, read, read);
  useEffect(loadOnce, []);
  const setDensity = useCallback((next: TranscriptDensity) => {
    if (next === density) return;
    if (!loaded) changedBeforeLoad = true;
    publish(next);
    save();
  }, []);
  return { density: current, setDensity };
}
