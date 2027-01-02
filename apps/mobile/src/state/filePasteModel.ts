// The pure half of pasted-file handling (#1595): naming, checking the
// native report, and routing one paste to the one composer that claimed
// it. The native binding lives in filePaste.ts.
import { baseMediaType } from "../../../../packages/koko-client/src/mediaTypes.ts";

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

// The types a pasted file can carry when its name has no extension.
// Android reports any of these for an extensionless display name, and
// the iOS side already names the file from its type, so the phone
// keeps the extension either way instead of attaching a bare name the
// preview and the provider cannot place. Images never reach here.
const MIME_EXTENSIONS: Record<string, string> = {
  "application/epub+zip": "epub",
  "application/gzip": "gz",
  "application/json": "json",
  "application/msword": "doc",
  "application/pdf": "pdf",
  "application/rtf": "rtf",
  "application/vnd.ms-excel": "xls",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.rar": "rar",
  "application/x-7z-compressed": "7z",
  "application/x-tar": "tar",
  "application/x-zip-compressed": "zip",
  "application/xml": "xml",
  "application/zip": "zip",
  "audio/flac": "flac",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "text/csv": "csv",
  "text/html": "html",
  "text/markdown": "md",
  "text/plain": "txt",
  "text/xml": "xml",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-matroska": "mkv",
};

/** The name a pasted file attaches under: its original name, with no
 * folder part, and an extension from its type when it has none. */
export function pastedFileName(name: string, mimeType?: string): string {
  const base = name.split(/[\\/]/).pop()?.trim() ?? "";
  // A trailing dot is not an extension; drop it so the type extension
  // does not land behind a second dot.
  const cleaned = base.replace(/\.+$/, "") || "Pasted file";
  if (/\.[^.]+$/.test(cleaned)) return cleaned;
  const extension = MIME_EXTENSIONS[baseMediaType(mimeType)];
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
