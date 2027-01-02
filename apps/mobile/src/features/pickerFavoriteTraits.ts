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
// Traits cleared while the stored copy is still loading. The merge must not
// resurrect them, and nothing writes to disk before the load lands: a save
// in that window would erase every other stored trait from the file.
const removedBeforeLoad = new Set<string>();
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
      publish(
        toggledBeforeLoad ? mergePickerFavoriteTraits(stored, traits, removedBeforeLoad) : stored,
      );
      removedBeforeLoad.clear();
      if (toggledBeforeLoad) save();
    })
    .catch(() => {
      loaded = true;
      removedBeforeLoad.clear();
      // The stored copy could not be read; keep the toggles made meanwhile.
      if (toggledBeforeLoad) save();
    });
}

/** The picker's extra favorite traits and their setter (undefined removes one). */
export function usePickerFavoriteTraits() {
  const current = useSyncExternalStore(subscribe, read, read);
  useEffect(loadOnce, []);
  const setTrait = useCallback((key: string, value: string | undefined) => {
    if (!loaded) {
      toggledBeforeLoad = true;
      if (value) removedBeforeLoad.delete(key);
      else removedBeforeLoad.add(key);
    }
    const next = { ...traits };
    if (value) next[key] = value;
    else delete next[key];
    publish(next);
    // Before the load lands the merged save writes this toggle back; writing
    // the partial map now would erase the stored traits still in flight.
    if (loaded) save();
  }, []);
  return { traits: current, setTrait };
}
