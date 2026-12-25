// Files copied in another app and pasted into the composer (#1595). The
// native KokoFilePaste module watches the explicit paste in the focused
// composer, copies any files to a temporary folder, and reports them
// here. Text and image pastes never reach this module. The composer
// attaches reported files through the file picker path and deletes each
// temporary copy once it has staged or refused it.
import { NativeModule, requireOptionalNativeModule } from "expo";
import {
  createFilePasteRouter,
  normalizeFilePasteEvent,
  type FilePasteEvent,
} from "./filePasteModel";

export type { FilePasteEvent, PastedFile } from "./filePasteModel";

type FilePasteEvents = {
  onFilePaste: (event: FilePasteEvent) => void;
};

declare class NativeKokoFilePaste extends NativeModule<FilePasteEvents> {
  setComposerFocused(focused: boolean): void;
}

// Optional so a build without the module (Expo Go, web) keeps the old
// paste behavior instead of failing to load the composer.
const native = requireOptionalNativeModule<NativeKokoFilePaste>("KokoFilePaste");
const router = createFilePasteRouter();
native?.addListener("onFilePaste", (event) => {
  router.dispatch(normalizeFilePasteEvent(event));
});

function setNativeFocused(focused: boolean): void {
  try {
    native?.setComposerFocused(focused);
  } catch {
    // A missing native watch leaves paste as it was.
  }
}

/**
 * The focused composer claims pasted files and arms the native watch.
 * Focus only arms the watch; the clipboard is read on the explicit
 * paste, never here. Returns the release for unmount.
 */
export function claimFilePaste(listener: (event: FilePasteEvent) => void): () => void {
  const release = router.claim(listener);
  setNativeFocused(true);
  return release;
}

/** Blur disarms the native watch. The claim stays until another
 * composer claims, so a paste already copying still lands. */
export function releaseFilePasteFocus(): void {
  setNativeFocused(false);
}
