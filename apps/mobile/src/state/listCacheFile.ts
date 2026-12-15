// The list cache's file (`listCache.ts`) in the app's document folder.
import { File, Paths } from "expo-file-system";
import { Platform } from "react-native";
import type { ListCacheStorage } from "./listCache";

export function fileStorage(name = "koko-list-cache.json"): ListCacheStorage {
  if (Platform.OS === "web") return { read: () => null, write: () => {} };
  const file = () => new File(Paths.document, name);
  return {
    // Absent is null; a present-but-unreadable file throws, so callers never
    // treat a transient failure as an empty cache and overwrite it (#475).
    read: () => {
      const target = file();
      return target.exists ? target.textSync() : null;
    },
    write: (text) => {
      try {
        const target = file();
        if (!target.exists) target.create();
        target.writeSync(text);
      } catch {
        // The next change writes again.
      }
    },
  };
}
