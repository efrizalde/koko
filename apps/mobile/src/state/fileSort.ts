// The file list's sort choice, remembered per project on this device only
// in SecureStore, shared through a tiny external store like `diffDisplay.ts`.
// An unreadable saved value falls back to name order (see fileSortModel.ts).
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  parseFileSorts,
  serializeFileSorts,
  type FileSort,
} from "./fileSortModel";

export type { FileSort } from "./fileSortModel";

// SecureStore keys allow [A-Za-z0-9._-].
const KEY = "koko.files.sort";

let sorts: Record<string, FileSort> = {};
let loadStarted = false;
let loaded = false;
let changedBeforeLoad = false;
const listeners = new Set<() => void>();
function publish(next: Record<string, FileSort>) {
  sorts = next;
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const read = () => sorts;

function save() {
  if (Platform.OS !== "web") {
    void SecureStore.setItemAsync(KEY, serializeFileSorts(sorts)).catch(() => {});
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
      else publish(parseFileSorts(raw));
    })
    .catch(() => {
      loaded = true;
    });
}

/** One project's sort choice and the switch that remembers it. */
export function useFileSort(projectId: string) {
  const current = useSyncExternalStore(subscribe, read, read);
  useEffect(loadOnce, []);
  const setFileSort = useCallback(
    (sort: FileSort) => {
      if (sorts[projectId] === sort) return;
      if (!loaded) changedBeforeLoad = true;
      publish({ ...sorts, [projectId]: sort });
      save();
    },
    [projectId],
  );
  return { fileSort: current[projectId] ?? "name", setFileSort };
}
