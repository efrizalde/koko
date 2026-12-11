// Whether limit rings fill by the share used or the share remaining, kept on
// this device only in SecureStore and shared by every usage surface through a
// tiny external store like `favoriteModels.ts`. Mobile rings have always
// filled by what is used, so that stays the starting direction until the
// reader picks the other one.
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  normalizeLimitFillMode,
  type LimitFillMode,
} from "../../../../packages/koko-client/src/limitFill.ts";

export type { LimitFillMode };

// SecureStore keys allow [A-Za-z0-9._-].
const KEY = "koko.usage.fillMode";
/** Mobile's long-standing direction; existing readers keep it until they switch. */
export const MOBILE_DEFAULT_FILL_MODE: LimitFillMode = "used";

let mode: LimitFillMode = MOBILE_DEFAULT_FILL_MODE;
let loadStarted = false;
let loaded = false;
let changedBeforeLoad = false;
const listeners = new Set<() => void>();
function publish(next: LimitFillMode) {
  mode = next;
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const read = () => mode;

function save() {
  if (Platform.OS !== "web") {
    void SecureStore.setItemAsync(KEY, mode).catch(() => {});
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
      else publish(normalizeLimitFillMode(raw, MOBILE_DEFAULT_FILL_MODE));
    })
    .catch(() => {
      loaded = true;
    });
}

/** The current fill direction and the switch that flips every limit ring at once. */
export function useLimitFillMode() {
  const current = useSyncExternalStore(subscribe, read, read);
  useEffect(loadOnce, []);
  const setFillMode = useCallback((next: LimitFillMode) => {
    if (next === mode) return;
    if (!loaded) changedBeforeLoad = true;
    publish(next);
    save();
  }, []);
  return { fillMode: current, setFillMode };
}
