// The phone bottom bar's order and hidden sections, kept on this device
// only (no sync): one versioned JSON value in SecureStore, shared by the
// bar and its Settings page through a tiny external store like
// `favoriteModels.ts`. The read/write rules live in `bottomBarModel.ts`, so
// a saved order from an older version gains newer sections at the end.
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  DEFAULT_BOTTOM_BAR_PREFS,
  moveBottomBarSection,
  parseBottomBarPrefs,
  serializeBottomBarPrefs,
  setBottomBarSectionHidden,
  type BottomBarPrefs,
  type BottomBarSectionId,
} from "./bottomBarModel.ts";

// SecureStore keys allow [A-Za-z0-9._-].
const KEY = "koko.ink.bottomBar";

let prefs: BottomBarPrefs = {
  order: [...DEFAULT_BOTTOM_BAR_PREFS.order],
  hidden: [],
};
let loadStarted = false;
let loaded = false;
let editedBeforeLoad = false;
const listeners = new Set<() => void>();
function publish(next: BottomBarPrefs) {
  if (next === prefs) return;
  prefs = next;
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const read = () => prefs;

function save() {
  if (Platform.OS !== "web") {
    void SecureStore.setItemAsync(KEY, serializeBottomBarPrefs(prefs)).catch(() => {});
  }
}

function loadOnce() {
  if (loadStarted || Platform.OS === "web") return;
  loadStarted = true;
  void SecureStore.getItemAsync(KEY)
    .then((raw) => {
      loaded = true;
      // An edit that raced the load was made against the defaults the bar
      // was showing; it wins, and is written back whole.
      if (editedBeforeLoad) save();
      else publish(parseBottomBarPrefs(raw));
    })
    .catch(() => {
      loaded = true;
    });
}

function edit(next: BottomBarPrefs) {
  if (!loaded) editedBeforeLoad = true;
  publish(next);
  save();
}

/** The reader's bottom-bar preferences and the edits Settings offers. */
export function useBottomBarPrefs() {
  const current = useSyncExternalStore(subscribe, read, read);
  useEffect(loadOnce, []);
  const move = useCallback((id: BottomBarSectionId, delta: -1 | 1) => {
    edit(moveBottomBarSection(prefs, id, delta));
  }, []);
  const setHidden = useCallback((id: BottomBarSectionId, hidden: boolean) => {
    edit(setBottomBarSectionHidden(prefs, id, hidden));
  }, []);
  const reset = useCallback(() => {
    edit({ order: [...DEFAULT_BOTTOM_BAR_PREFS.order], hidden: [] });
  }, []);
  return { prefs: current, move, setHidden, reset };
}
