// Pure Markdown helpers: images in a reply and table geometry. Kept free of React Native so the
// node tests can import them.

import { videoReference } from "../../../../packages/koko-client/src/responseImages.ts";

export type MarkdownImage = { alt: string; target: string };
export type ParagraphPart = { text: string } | { image: MarkdownImage };

// `![alt](dest "title")`; a destination with spaces or parentheses is written `<dest>`.
const IMAGE = /!\[([^\]]*)\]\(\s*(<[^>\n]*>|[^)\s]*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;

/** The destination as the daemon should read it: brackets off, otherwise as written. */
function destination(raw: string): string {
  const inner = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
  return inner.trim();
}

export function isRemoteImage(target: string): boolean {
  return /^https?:\/\//i.test(target);
}

/**
 * A local image path the daemon may serve: relative, absolute, `~/`, or `file://`. Other schemes
 * (`data:`, `javascript:`, `ftp:`...) are not paths and return null. A Windows drive letter is a path.
 */
export function localImagePath(target: string): string | null {
  const path = target.trim();
  if (!path) return null;
  if (/^file:\/\//i.test(path)) return path.length > "file://".length ? path : null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(path);
  if (scheme && scheme[1]!.length > 1) return null;
  return path;
}

/** A video line as a Markdown link, so it opens like any other file link (a web address opens in the browser). */
function videoLink(alt: string, video: { kind: "local" | "remote"; value: string }): string {
  const name = video.value.split(/[\\/]/).at(-1)?.split(/[?#]/)[0] ?? "";
  const label = (alt || name || "Video").replace(/[\[\]]/g, "");
  // Link destinations end at `)`, and a file link's path is percent-decoded, so keep both literal.
  const href = video.kind === "local" ? video.value.replace(/%/g, "%25").replace(/\(/g, "%28").replace(/\)/g, "%29") : video.value.replace(/\(/g, "%28").replace(/\)/g, "%29");
  return `[${label}](${href})`;
}

/** Splits a paragraph into text and images, in order. Text parts are trimmed and never empty. */
export function splitImages(para: string): ParagraphPart[] {
  const parts: ParagraphPart[] = [];
  let last = 0;
  for (const match of para.matchAll(IMAGE)) {
    const target = destination(match[2]!);
    if (!target) continue;
    const before = para.slice(last, match.index).trim();
    if (before) parts.push({ text: before });
    const video = videoReference(target);
    // The phone does not play video: `![x](clip.mp4)` becomes the same file link as `[x](clip.mp4)`.
    if (video) parts.push({ text: videoLink(match[1]!.trim(), video) });
    else parts.push({ image: { alt: match[1]!.trim(), target } });
    last = match.index + match[0].length;
  }
  if (!parts.length) return [];
  const rest = para.slice(last).trim();
  if (rest) parts.push({ text: rest });
  return parts;
}

/** The image when the whole paragraph is one image on its own. */
export function matchImageParagraph(para: string): MarkdownImage | null {
  const parts = splitImages(para.trim());
  return parts.length === 1 && "image" in parts[0]! ? parts[0].image : null;
}

/** The tallest shape a reply image may take, as width/height: taller images stop at this height. */
export const IMAGE_TALLEST_ASPECT = 0.6;

export type ImageFrame = { width: number; height: number };

/**
 * The frame a loaded reply image is drawn in, inside a column of `columnWidth`.
 * An image no taller than the cap takes the full column width at its own aspect.
 * A taller image keeps its own aspect at the capped height (the height a
 * `IMAGE_TALLEST_ASPECT` image would reach at full width), so its width comes
 * out narrower than the column and it sits at the leading edge instead of
 * letterboxed in a column-wide frame. Null when the aspect or width is not
 * known yet, so the caller can keep its placeholder.
 */
export function imageFrameSize(aspect: number | undefined, columnWidth: number): ImageFrame | null {
  if (!aspect || !Number.isFinite(aspect) || aspect <= 0) return null;
  if (!Number.isFinite(columnWidth) || columnWidth <= 0) return null;
  const maxHeight = columnWidth / IMAGE_TALLEST_ASPECT;
  const height = Math.min(columnWidth / aspect, maxHeight);
  return { width: height * aspect, height };
}

/** What a failed or blocked image shows: its caption, or a plain name for it. */
export function imagePlaceholderText(image: MarkdownImage): string {
  if (image.alt) return image.alt;
  const name = image.target.split(/[\\/]/).at(-1)?.split("?")[0];
  return name || "Image";
}

/** Table cells of one row, without the outer pipes. A `\|` stays inside its cell. */
export function tableCells(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  const body = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && body[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (body[i] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += body[i];
  }
  cells.push(cell.trim());
  return cells;
}

export const TABLE_MIN_COLUMN = 180;
export const TABLE_MAX_COLUMN = 260;
const CHAR_WIDTH = 8;
const CELL_PADDING = 24;

/** Column widths: 180 pt at least so a cell wraps readably, wider only for a long unbreakable word. */
export function tableColumnWidths(rows: string[][]): number[] {
  const columns = Math.max(0, ...rows.map((row) => row.length));
  return Array.from({ length: columns }, (_, c) => {
    const longest = Math.max(0, ...rows.map((row) => Math.max(0, ...(row[c] ?? "").split(/\s+/).map((word) => word.length))));
    return Math.min(TABLE_MAX_COLUMN, Math.max(TABLE_MIN_COLUMN, longest * CHAR_WIDTH + CELL_PADDING));
  });
}
