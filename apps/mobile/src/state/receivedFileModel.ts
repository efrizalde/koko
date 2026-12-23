// The pure half of receiving a file from another app (#1675): what Koko
// offers to open, checking the native report, and refusing what cannot
// attach before anything uploads. The native binding and the pending
// file store live in receivedFile.ts. A received file attaches through
// the same staging path as a picked file, so the size cap and its words
// match the composer exactly.

export interface ReceivedFile {
  /** Temporary local copy. Deleted on cancel and after staging. */
  uri: string;
  name: string;
  mimeType?: string;
  size?: number;
}

/** The composer's per-file cap (`attachmentUploads.ts`), restated pure. */
export const MAX_RECEIVED_BYTES = 25 * 1024 * 1024;

/**
 * The types Koko offers in the system open-with and share choices:
 * images, text and code, common documents, and archives. The config
 * plugin turns this list into Android intent filters; the iOS document
 * types beside it name the same set as UTIs.
 */
export const RECEIVED_MIME_TYPES: readonly string[] = [
  "image/*",
  "text/*",
  "application/pdf",
  "application/json",
  "application/xml",
  "application/zip",
  "application/x-tar",
  "application/gzip",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
];

export const RECEIVED_UTIS: readonly string[] = [
  "public.image",
  "public.text",
  "public.source-code",
  "public.json",
  "public.xml",
  "public.comma-separated-values-text",
  "com.adobe.pdf",
  "public.archive",
  "public.zip-archive",
  "public.tar-archive",
  "public.gnu-zip-archive",
  "org.openxmlformats.wordprocessingml.document",
  "org.openxmlformats.spreadsheetml.sheet",
  "org.openxmlformats.presentationml.presentation",
  "com.microsoft.word.doc",
  "com.microsoft.excel.xls",
  "com.microsoft.powerpoint.ppt",
  "org.oasis-open.opendocument.text",
  "org.oasis-open.opendocument.spreadsheet",
  "org.oasis-open.opendocument.presentation",
];

/**
 * Extensions that mark a supported file when the sending app reports a
 * generic or missing type, which code and archive files often arrive
 * with. The name only ever admits a file to the received screen; the
 * upload itself classifies by content as it does for picked files.
 */
const SUPPORTED_EXTENSIONS = new Set([
  // Images and documents.
  "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "svg", "tiff",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp",
  "txt", "md", "markdown", "csv", "tsv", "log", "rtf",
  // Archives.
  "zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz", "zst",
  // Code and config.
  "json", "jsonl", "ndjson", "xml", "yaml", "yml", "toml", "ini", "env",
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "py", "rb", "go", "rs", "java",
  "kt", "kts", "swift", "c", "h", "cpp", "hpp", "cs", "php", "sh", "bash",
  "zsh", "fish", "sql", "html", "css", "scss", "vue", "svelte", "lock",
  "gradle", "proto", "graphql", "diff", "patch",
]);

const SUPPORTED_EXACT = new Set(
  RECEIVED_MIME_TYPES.filter((type) => !type.endsWith("/*")),
);

function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Whether this file is one Koko offers to receive. */
export function isSupportedReceivedFile(file: Pick<ReceivedFile, "name" | "mimeType">): boolean {
  const type = (file.mimeType ?? "").split(";")[0]!.trim().toLowerCase();
  if (type.startsWith("image/") || type.startsWith("text/")) return true;
  if (SUPPORTED_EXACT.has(type)) return true;
  // A generic or missing type falls back to the name; a specific type
  // Koko does not offer stays refused even with a friendly name.
  if (!type || type === "application/octet-stream" || type === "binary/octet-stream")
    return SUPPORTED_EXTENSIONS.has(extensionOf(file.name));
  return false;
}

/**
 * Why this file cannot attach, in plain words, or null when it can.
 * Checked on the received screen, before anything uploads.
 */
export function receivedFileRefusal(file: ReceivedFile): string | null {
  if (!isSupportedReceivedFile(file)) return "Koko cannot attach this file type.";
  if (file.size !== undefined && file.size <= 0) return "That file is empty.";
  if ((file.size ?? 0) > MAX_RECEIVED_BYTES) return "Choose a file smaller than 25 MB.";
  return null;
}

/** The name a received file attaches under: its own, no folder part. */
export function receivedFileName(name: string): string {
  const base = name.split(/[\\/]/).pop()?.trim() ?? "";
  return base || "Received file";
}

/** A native report, checked field by field. Malformed drops to null. */
export function normalizeReceivedFile(event: unknown): ReceivedFile | null {
  if (!event || typeof event !== "object") return null;
  const record = event as Record<string, unknown>;
  if (typeof record.uri !== "string" || !record.uri) return null;
  const mimeType =
    typeof record.mimeType === "string" && record.mimeType ? record.mimeType : undefined;
  return {
    uri: record.uri,
    name: receivedFileName(typeof record.name === "string" ? record.name : ""),
    ...(mimeType ? { mimeType } : {}),
    ...(typeof record.size === "number" && Number.isFinite(record.size) && record.size >= 0
      ? { size: record.size }
      : {}),
  };
}

/**
 * A file opened into Koko on iOS arrives as a `file://` URL into the
 * app inbox. Anything else (the app scheme, a web link) is not a file.
 */
export function receivedFileFromUrl(url: string | null | undefined): ReceivedFile | null {
  if (!url || !url.startsWith("file://")) return null;
  let path = url.slice("file://".length).split(/[?#]/)[0]!;
  try {
    path = decodeURIComponent(path);
  } catch {
    // A name that does not decode still names the file as delivered.
  }
  const name = receivedFileName(path);
  if (name === "Received file") return null;
  return { uri: url.split(/[?#]/)[0]!, name };
}

/** One delivery, one screen: the same copy never opens twice. */
export function receivedFileKey(file: ReceivedFile): string {
  return `${file.uri}\n${file.name}\n${file.size ?? ""}`;
}
