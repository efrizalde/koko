// A file opened or shared into Koko from another app (#1675). Android
// delivers it through the KokoReceivedFile native module, which copies
// the shared stream to the cache folder; iOS delivers a file URL into
// the app inbox through Linking. Either way one pending file waits
// here for the received-file screen, which attaches it to a chosen
// thread through the normal staging path or deletes the copy on
// cancel. Nothing here sends a message.
import { NativeModule, requireOptionalNativeModule } from "expo";
import { File } from "expo-file-system";
import { useSyncExternalStore } from "react";
import { AppState, Linking, Platform } from "react-native";
import {
  normalizeReceivedFile,
  receivedFileFromUrl,
  receivedFileKey,
  type ReceivedFile,
} from "./receivedFileModel";

export type { ReceivedFile } from "./receivedFileModel";

type ReceivedFileEvents = {
  onReceivedFile: (event: unknown) => void;
};

declare class NativeKokoReceivedFile extends NativeModule<ReceivedFileEvents> {
  /** Read and consume the activity intent, if it carries a file. */
  takeReceivedFile(): void;
}

// Optional so a build without the module (Expo Go, web, iOS) keeps
// working; iOS receives through Linking instead.
const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<NativeKokoReceivedFile>("KokoReceivedFile")
    : null;

let pending: ReceivedFile | null = null;
let lastKey = "";
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

function offer(file: ReceivedFile | null): void {
  if (!file) return;
  const key = receivedFileKey(file);
  // The same delivery can surface twice (initial URL plus event, a
  // foreground re-read); one copy opens one screen.
  if (key === lastKey) return;
  lastKey = key;
  if (pending && pending.uri !== file.uri) deleteCopy(pending);
  pending = file;
  emit();
}

function deleteCopy(file: ReceivedFile): void {
  try {
    const copy = new File(file.uri);
    if (copy.exists) copy.delete();
  } catch {
    // The cache and inbox folders are swept by the system.
  }
}

native?.addListener("onReceivedFile", (event) => {
  offer(normalizeReceivedFile(event));
});

let started = false;
/** Start listening for received files. Safe to call on every mount. */
export function startReceivedFiles(): void {
  if (started || Platform.OS === "web") return;
  started = true;
  const take = () => {
    try {
      native?.takeReceivedFile();
    } catch {
      // No native reader in this build; nothing was received.
    }
  };
  take();
  void Linking.getInitialURL()
    .then((url) => offer(receivedFileFromUrl(url)))
    .catch(() => {});
  Linking.addEventListener("url", ({ url }) => offer(receivedFileFromUrl(url)));
  // A share while the app sits in the background lands as a new intent;
  // reading it on return covers the warm start the same way.
  AppState.addEventListener("change", (state) => {
    if (state === "active") take();
  });
}

export function usePendingReceivedFile(): ReceivedFile | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => pending,
    () => pending,
  );
}

/** The screen is done with this file: drop it, copy included on cancel. */
export function clearPendingReceivedFile(file: ReceivedFile, deleteFile: boolean): void {
  if (pending !== file) return;
  pending = null;
  if (deleteFile) deleteCopy(file);
  emit();
}
