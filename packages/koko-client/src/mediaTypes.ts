// The media type an upload carries. Platforms name a file's type from its
// extension, and `.jfif` (a JPEG saved by a Windows browser) is missing from
// some of those tables: Bun calls it `application/octet-stream`, and a phone
// picker may report nothing at all. The bytes are plain JPEG, so the name
// decides, and the file previews and uploads as the JPEG it is.

/**
 * Extensions whose content is plain text even though platforms report a
 * non-text media type for them (subtitles as `application/x-subrip`,
 * line-delimited transcripts as `application/x-ndjson`). The name decides:
 * these preview as text. The daemon mirrors this list when it stores an
 * upload, so both clients classify the same way.
 */
export const TEXT_ATTACHMENT_EXTENSIONS: readonly string[] = ["srt", "smi", "sami", "jsonl", "ndjson"];

/** The lowercased extension of a file name, or "" when it has none. */
export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/** The media type without parameters (`text/plain; charset=utf-8` → `text/plain`), lowercased. */
export function baseMediaType(mediaType: string | null | undefined): string {
  return (mediaType ?? "").split(";")[0]!.trim().toLowerCase();
}

/**
 * Whether an attachment previews as text: its reported type is a text type,
 * or its name carries one of the text-like extensions platforms misreport.
 * Text treatment only ever means a read-only plain-text preview; it never
 * upgrades a file into rendered HTML or anything executable.
 */
export function isTextAttachment(name: string, mediaType?: string | null): boolean {
  if (baseMediaType(mediaType).startsWith("text/")) return true;
  return TEXT_ATTACHMENT_EXTENSIONS.includes(fileExtension(name));
}

/** The content type for uploading `name`: `image/jpeg` for a `.jfif` file, text for a text-like name, else the type the platform reported. */
export function uploadMediaType(name: string, reported?: string | null): string {
  if (/\.jfif$/i.test(name)) return "image/jpeg"
  if (TEXT_ATTACHMENT_EXTENSIONS.includes(fileExtension(name))) return "text/plain; charset=utf-8"
  return reported || "application/octet-stream"
}
