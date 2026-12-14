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

/**
 * Extensions that are unambiguously audio. WebM is absent on purpose: it
 * is a video container until its tracks say otherwise, and the daemon
 * sniffs the content at upload, storing `audio/webm` for an audio-only
 * file. Mirrors the daemon's audio classification.
 */
export const AUDIO_ATTACHMENT_EXTENSIONS: readonly string[] = ["wav", "mp3", "m4a", "ogg", "opus"];

const AUDIO_MEDIA_TYPES: Record<string, string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  opus: "audio/ogg",
};

/** Whether an attachment is audio: an `audio/*` type, or an unambiguously audio name. */
export function isAudioAttachment(name: string, mediaType?: string | null): boolean {
  if (baseMediaType(mediaType).startsWith("audio/")) return true;
  return AUDIO_ATTACHMENT_EXTENSIONS.includes(fileExtension(name));
}

/** A recording's playing time as `1:05` (or `1:02:03` past an hour). */
export function formatDurationMs(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return seconds >= 3600
    ? `${Math.floor(seconds / 3600)}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`
    : `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`;
}

/** The content type for uploading `name`: `image/jpeg` for a `.jfif` file, text for a text-like name, the audio type for a recording platforms misreport, else the type the platform reported. */
export function uploadMediaType(name: string, reported?: string | null): string {
  if (/\.jfif$/i.test(name)) return "image/jpeg"
  if (TEXT_ATTACHMENT_EXTENSIONS.includes(fileExtension(name))) return "text/plain; charset=utf-8"
  const audio = AUDIO_MEDIA_TYPES[fileExtension(name)]
  if (audio && !baseMediaType(reported).startsWith("audio/")) return audio
  return reported || "application/octet-stream"
}
