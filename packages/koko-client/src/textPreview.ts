// Bounded plain-text previews of attachments: how much is fetched, and how
// the fetched bytes read. Shared by desktop and mobile so both bound and
// word a preview the same way.

/** Bytes a text preview fetches at most. Larger files preview their head and say so. */
export const TEXT_PREVIEW_BYTES = 256 * 1024;

export type TextPreview =
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "binary" };

/**
 * Read fetched bytes as preview text. `totalSize` is the attachment's full
 * size; the preview is truncated when fewer bytes were fetched than the file
 * holds. Decoding is lossy UTF-8, cut at a character boundary so a partial
 * fetch never ends in a replacement glyph. Bytes with NULs in their head are
 * not text whatever the name claimed, and read as binary instead of garbage.
 */
export function textPreviewOf(bytes: Uint8Array, totalSize: number): TextPreview {
  const head = bytes.subarray(0, Math.min(bytes.length, 8192));
  if (head.includes(0)) return { kind: "binary" };
  const truncated = bytes.length < totalSize;
  let end = bytes.length;
  if (truncated) {
    // Back off a trailing partial UTF-8 sequence: count the continuation
    // bytes at the end; drop the sequence only when its lead byte promises
    // more of them than the fetch holds.
    let continuations = 0;
    while (continuations < 3 && end - continuations - 1 >= 0 && (bytes[end - continuations - 1]! & 0xc0) === 0x80) continuations++;
    const leadIndex = end - continuations - 1;
    if (leadIndex >= 0) {
      const lead = bytes[leadIndex]!;
      const promised = lead >= 0xf0 ? 3 : lead >= 0xe0 ? 2 : lead >= 0xc0 ? 1 : 0;
      if (continuations < promised) end = leadIndex;
    } else if (continuations > 0) {
      end = 0;
    }
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, end));
  return { kind: "text", text, truncated };
}

/** The `Range` header value a bounded preview fetch sends. */
export function textPreviewRange(): string {
  return `bytes=0-${TEXT_PREVIEW_BYTES - 1}`;
}

/** A byte count as people read it (`12 KB`, `1.4 MB`), for preview notes. */
export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = size / 1024;
  let unit = units[0]!;
  for (let i = 1; i < units.length && value >= 1023.5; i++) {
    value /= 1024;
    unit = units[i]!;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")} ${unit}`;
}

/** The note under a truncated preview: what is shown of how much. */
export function truncatedNote(shownBytes: number, totalSize: number): string {
  return `Showing the first ${formatBytes(shownBytes)} of ${formatBytes(totalSize)}.`;
}
