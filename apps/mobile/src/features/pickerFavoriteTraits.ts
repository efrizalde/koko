// Picker-only favorite settings kept on this device (UltraCode per favorite):
// the shared favorite row already remembers effort and Fast mode; this small
// sidecar remembers the UltraCode trait the star captured, in SecureStore.
// The pure parse/key rules live in modelPickerModel.ts.
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  mergePickerFavoriteTraits,
  parsePickerFavoriteTraits,
  serializePickerFavoriteTraits,
  type PickerFavoriteTraits,
} from "./modelPickerModel.ts";

const KEY = "koko.ink.pickerFavoriteTraits";

let traits: PickerFavoriteTraits = {};
let loadStarted = false;
let loaded = false;
let toggledBeforeLoad = false;
const listeners = new Set<() => void>();

function publish(next: PickerFavoriteTraits) {
  traits = next;
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

const read = () => traits;

function save() {
  if (Platform.OS !== "web") {
    void SecureStore.setItemAsync(KEY, serializePickerFavoriteTraits(traits)).catch(() => {});
  }
}

function loadOnce() {
  if (loadStarted || Platform.OS === "web") return;
  loadStarted = true;
  void SecureStore.getItemAsync(KEY)
    .then((raw) => {
      loaded = true;
      const stored = parsePickerFavoriteTraits(raw);
      publish(toggledBeforeLoad ? mergePickerFavoriteTraits(stored, traits) : stored);
      if (toggledBeforeLoad) save();
    })
    .catch(() => {
      loaded = true;
    });
}

/** The picker's extra favorite traits and their setter (undefined removes one). */
export function usePickerFavoriteTraits() {
  const current = useSyncExternalStore(subscribe, read, read);
  useEffect(loadOnce, []);
  const setTrait = useCallback((key: string, value: string | undefined) => {
    if (!loaded) toggledBeforeLoad = true;
    const next = { ...traits };
    if (value) next[key] = value;
    else delete next[key];
    publish(next);
    save();
  }, []);
  return { traits: current, setTrait };
}
