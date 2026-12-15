// The reader's diff display choices (#43), kept on this device only in
// SecureStore and shared by every diff surface through a tiny external
// store like `usageFill.ts`, so changing one in Settings redraws an open
// diff at once instead of waiting for a reload. Never synced to a computer.
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  DEFAULT_DIFF_DISPLAY,
  normalizeDiffDisplay,
  serializeDiffDisplay,
  type DiffDisplaySettings,
} from "./diffDisplayModel";

export type { DiffDisplaySettings, DiffPalette } from "./diffDisplayModel";

// SecureStore keys allow [A-Za-z0-9._-].
const KEY = "koko.diff.display";

let settings: DiffDisplaySettings = { ...DEFAULT_DIFF_DISPLAY };
let loadStarted = false;
let loaded = false;
let changedBeforeLoad = false;
const listeners = new Set<() => void>();
function publish(next: DiffDisplaySettings) {
  settings = next;
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const read = () => settings;

function save() {
  if (Platform.OS !== "web") {
    void SecureStore.setItemAsync(KEY, serializeDiffDisplay(settings)).catch(() => {});
  }
}

function loadOnce() {
  if (loadStarted || Platform.OS === "web") return;
  loadStarted = true;
  void SecureStore.getItemAsync(KEY)
    .then((raw) => {
      loaded = true;
      // A change that raced the load wins; write it back over the stale read.
      if (changedBeforeLoad) save();
      else publish(normalizeDiffDisplay(raw));
    })
    .catch(() => {
      loaded = true;
    });
}

/** The current diff display choices and the switch that flips every diff at once. */
export function useDiffDisplay() {
  const current = useSyncExternalStore(subscribe, read, read);
  useEffect(loadOnce, []);
  const setDiffDisplay = useCallback((patch: Partial<DiffDisplaySettings>) => {
    const next = normalizeDiffDisplay({ ...settings, ...patch });
    if (serializeDiffDisplay(next) === serializeDiffDisplay(settings)) return;
    if (!loaded) changedBeforeLoad = true;
    publish(next);
    save();
  }, []);
  return { diffDisplay: current, setDiffDisplay };
}
