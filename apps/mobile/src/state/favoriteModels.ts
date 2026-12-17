// Starred models, kept on this device only (no sync): one versioned JSON
// list in SecureStore, shared by every picker through a tiny external store
// like `projectScope.ts`. The read/write rules live in
// `favoriteModelsModel.ts`; toggling reuses the shared model keying, so a
// star names the same harness, account (`instance`) and model row as on the
// desktop.
import * as SecureStore from "expo-secure-store";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  toggleFavoriteModel,
  type FavoriteConfig,
  type FavoriteModel,
} from "../../../../packages/koko-client/src/models.ts";
import type { ProviderModel } from "../../../../packages/koko-client/src/types.ts";
import {
  mergeLoadedFavorites,
  removeFavoriteModel,
  parseFavoriteModels,
  serializeFavoriteModels,
} from "./favoriteModelsModel.ts";

// SecureStore keys allow [A-Za-z0-9._-].
const KEY = "koko.ink.favoriteModels";

let favorites: FavoriteModel[] = [];
let loadStarted = false;
let loaded = false;
let toggledBeforeLoad = false;
const listeners = new Set<() => void>();
function publish(next: FavoriteModel[]) {
  favorites = next;
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const read = () => favorites;

function save() {
  if (Platform.OS !== "web") {
    void SecureStore.setItemAsync(KEY, serializeFavoriteModels(favorites)).catch(() => {});
  }
}

function loadOnce() {
  if (loadStarted || Platform.OS === "web") return;
  loadStarted = true;
  void SecureStore.getItemAsync(KEY)
    .then((raw) => {
      loaded = true;
      const stored = parseFavoriteModels(raw);
      publish(toggledBeforeLoad ? mergeLoadedFavorites(stored, favorites) : stored);
      // A toggle that raced the load may have saved a partial list; write the merged one back.
      if (toggledBeforeLoad) save();
    })
    .catch(() => {
      loaded = true;
    });
}

/** The device's starred models and the star toggle for one picker row. */
export function useFavoriteModels() {
  const current = useSyncExternalStore(subscribe, read, read);
  useEffect(loadOnce, []);
  const toggleFavorite = useCallback(
    (
      model: Pick<ProviderModel, "id" | "resolved_id" | "variants">,
      kind: string,
      instance = "default",
      config?: FavoriteConfig,
    ) => {
      if (!loaded) toggledBeforeLoad = true;
      publish(toggleFavoriteModel(favorites, kind, model, instance, config));
      save();
    },
    [],
  );
  const removeFavorite = useCallback((favorite: FavoriteModel) => {
    if (!loaded) toggledBeforeLoad = true;
    publish(removeFavoriteModel(favorites, favorite));
    save();
  }, []);
  return { favorites: current, toggleFavorite, removeFavorite };
}
