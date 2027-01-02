/**
 * The first 55 code points of a stem, dropping a character the cut would
 * split: a family emoji, a flag, or an accented letter at the boundary
 * goes whole or not at all, never as half a glyph in the saved name.
 */
function stemHead(stem: string): string {
  const segmenter =
    typeof Intl !== "undefined" && "Segmenter" in Intl
      ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
      : null;
  if (!segmenter) return Array.from(stem).slice(0, 55).join("");
  let head = "";
  let points = 0;
  for (const { segment } of segmenter.segment(stem)) {
    const width = Array.from(segment).length;
    if (points + width > 55) break;
    head += segment;
    points += width;
  }
  return head;
}

/** Use the original name, never a path supplied by another machine. */
export function downloadName(name: string, header?: Uint8Array): string {
  const leaf = (name.split(/[\\/]/).pop() ?? "")
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>:"|?*%#]/g, "_")
    .replace(/^[. ]+|[. ]+$/g, "") || "Download";
  const ext = leaf.match(/\.[a-z0-9]{1,12}$/i)?.[0] ?? "";
  const stem = stemHead(leaf.slice(0, leaf.length - ext.length)).replace(/[. ]+$/, "") || "Download";
  if (!header) return stem + ext;
  // Image labels are often captions. Derive the suffix from the full file.
  const bytes = String.fromCharCode(...header.slice(0, 16));
  const format = bytes.startsWith("\x89PNG\r\n\x1a\n") ? "png"
    : bytes.startsWith("\xff\xd8\xff") ? "jpg"
    : /^GIF8[79]a/.test(bytes) ? "gif"
    : bytes.startsWith("RIFF") && bytes.slice(8, 12) === "WEBP" ? "webp"
    : /^ftyp(avis|avif)/.test(bytes.slice(4)) ? "avif"
    : /^ftyp(heic|heix|mif1)/.test(bytes.slice(4)) ? "heic"
    // BMP and TIFF are image types the client already names, so a photo in
    // either format saves instead of reading as unsupported. A BMP header
    // carries four reserved zero bytes after its size; TIFF names its byte
    // order and magic (42, or 43 for BigTIFF) in the first four bytes.
    : header[0] === 0x42 && header[1] === 0x4d && header.length >= 14 &&
        header.slice(6, 10).every((byte) => byte === 0) ? "bmp"
    : /^(II(\*|\+)\0|MM\0(\*|\+))/.test(bytes) ? "tiff"
    : undefined;
  if (!format) throw new Error("Unsupported image");
  return stem + (ext.toLowerCase() === "." + format ||
    (format === "jpg" && /^\.jpe?g$/i.test(ext)) ||
    (format === "tiff" && /^\.tiff?$/i.test(ext)) ? ext : "." + format);
}

export function threadDownloadPath(threadId: string, path: string) {
  return "/threads/" + encodeURIComponent(threadId) + "/file?path=" + encodeURIComponent(path);
}
