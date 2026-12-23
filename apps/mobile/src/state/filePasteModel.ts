// The pure half of pasted-file handling (#1595): naming, checking the
// native report, and routing one paste to the one composer that claimed
// it. The native binding lives in filePaste.ts.

export interface PastedFile {
  /** Temporary local copy. The composer deletes it after staging. */
  uri: string;
  name: string;
  mimeType?: string;
  size?: number;
}

export interface FilePasteEvent {
  files: PastedFile[];
  /** Plain words for a file that could not be read, when one failed. */
  error?: string;
}

const MIME_EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "text/plain": "txt",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
};

/** The name a pasted file attaches under: its original name, with no
 * folder part, and an extension from its type when it has none. */
export function pastedFileName(name: string, mimeType?: string): string {
  const base = name.split(/[\\/]/).pop()?.trim() ?? "";
  const cleaned = base || "Pasted file";
  if (/\.[^.]+$/.test(cleaned)) return cleaned;
  const extension = mimeType ? MIME_EXTENSIONS[mimeType] : undefined;
  return extension ? `${cleaned}.${extension}` : cleaned;
}

/** A native paste report, checked field by field. Anything malformed
 * drops its file instead of reaching the attachment path. */
export function normalizeFilePasteEvent(event: unknown): FilePasteEvent {
  if (!event || typeof event !== "object") return { files: [] };
  const record = event as Record<string, unknown>;
  const files: PastedFile[] = [];
  if (Array.isArray(record.files)) {
    for (const entry of record.files) {
      if (!entry || typeof entry !== "object") continue;
      const file = entry as Record<string, unknown>;
      if (typeof file.uri !== "string" || !file.uri) continue;
      const mimeType = typeof file.mimeType === "string" && file.mimeType ? file.mimeType : undefined;
      files.push({
        uri: file.uri,
        name: pastedFileName(typeof file.name === "string" ? file.name : "", mimeType),
        ...(mimeType ? { mimeType } : {}),
        ...(typeof file.size === "number" && Number.isFinite(file.size) && file.size >= 0
          ? { size: file.size }
          : {}),
      });
    }
  }
  return {
    files,
    ...(typeof record.error === "string" && record.error ? { error: record.error } : {}),
  };
}

/**
 * Several composers can be mounted at once, but a paste belongs to the
 * one that was focused when it happened. The focused composer claims
 * the next paste; a later claim replaces it, and releasing a claim that
 * was already replaced does nothing. The claim outlives blur, so a copy
 * that finishes after the user taps away still lands in its composer.
 */
export function createFilePasteRouter() {
  let active: ((event: FilePasteEvent) => void) | null = null;
  return {
    claim(listener: (event: FilePasteEvent) => void): () => void {
      active = listener;
      return () => {
        if (active === listener) active = null;
      };
    },
    dispatch(event: FilePasteEvent): boolean {
      if (!active) return false;
      active(event);
      return true;
    },
  };
}
