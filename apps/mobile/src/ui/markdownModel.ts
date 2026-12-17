// Pure Markdown helpers: images in a reply and table geometry. Kept free of React Native so the
// node tests can import them.

import { videoReference } from "../../../../packages/koko-client/src/responseImages.ts";
import { isShellLanguage } from "../../../../packages/koko-client/src/shellCode.ts";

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

/**
 * The exact text a fenced section may run in the thread's terminal (#254), or null: only a closed
 * shell fence qualifies. An unclosed fence is a block still streaming (or a reply cut off mid-block),
 * so its text is partial. The body is the fence's own lines, byte-identical; the display copy may trim
 * trailing blank lines, which never changes what the body runs.
 */
export function fenceRunText(section: string): string | null {
  if (!section.startsWith("```")) return null;
  const first = section.indexOf("\n");
  if (first < 0) return null;
  const language = section.slice(3, first).trim();
  if (!isShellLanguage(language)) return null;
  const rest = section.slice(first + 1);
  const closing = /\n```[^\S\n]*$/.exec(rest);
  if (!closing) return null;
  const body = rest.slice(0, closing.index);
  return body.trim() ? body : null;
}

export type StreamingTail = { rich: string; held: string };

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING_LINE = /^#{1,6}(?:\s|$)/;
const QUOTE_LINE = /^ {0,3}>/;
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/;
const PIPE_LINE = /\|/;
const RULE_LINE = /^\s*(?:[-*_]\s*){2,}$/;

/**
 * Split a reply that is still streaming into the part that may render richly
 * and the unfinished trailing line held back as plain text (#206). A line is
 * unfinished until its newline lands; rendering it richly mid-line makes a
 * table resize column by column, a list reflow around its bullet, and a
 * heading change size token by token. Completed lines stay rich, so a table
 * keeps the widths its completed rows earned and only the partial row waits
 * below it as the text it is. A half-arrived table delimiter holds its header
 * with it, since the header alone would flicker between prose and table.
 * Plain prose is already stable, so it is never held. Code inside an unclosed
 * fence stays live exactly as written. Once the reply settles (finished,
 * stopped, or errored) nothing is held, so a block cut off mid-line renders
 * in its final form and is never hidden.
 */
export function streamingTail(text: string, settled: boolean): StreamingTail {
  const whole = { rich: text, held: "" };
  if (settled || !text || text.endsWith("\n")) return whole;
  const lines = text.split("\n");
  const last = lines[lines.length - 1]!;
  if (!last.trim()) return whole;
  // Inside an unclosed fence the code shows live; only its opener line waits.
  let fence = "";
  for (const line of lines.slice(0, -1)) {
    const marker = FENCE_LINE.exec(line);
    if (!marker) continue;
    if (!fence) fence = marker[1]!;
    else if (marker[1]![0] === fence[0] && marker[1]!.length >= fence.length) fence = "";
  }
  if (fence) return whole;
  // The trailing block: the lines since the last blank line.
  let blockStart = lines.length - 1;
  while (blockStart > 0 && lines[blockStart - 1]!.trim()) blockStart--;
  const block = lines.slice(blockStart);
  const holdFrom = (lineIndex: number): StreamingTail => {
    const at = lines.slice(0, lineIndex).reduce((sum, line) => sum + line.length + 1, 0);
    return { rich: text.slice(0, at), held: text.slice(at) };
  };
  const isTable =
    block.length >= 2 &&
    block[0]!.includes("|") &&
    /^\s*\|?[\s:|-]+$/.test(block[1]!) &&
    block[1]!.includes("-");
  if (isTable) return holdFrom(block.length === 2 ? blockStart : lines.length - 1);
  if (
    HEADING_LINE.test(last) ||
    QUOTE_LINE.test(last) ||
    LIST_LINE.test(last) ||
    PIPE_LINE.test(last) ||
    RULE_LINE.test(last) ||
    FENCE_LINE.test(last)
  )
    return holdFrom(lines.length - 1);
  // A continuation line of a list or quote belongs to that block, so it waits
  // with the same plain reading instead of reflowing the block around it.
  if (block.length > 1 && (LIST_LINE.test(block[0]!) || QUOTE_LINE.test(block[0]!)))
    return holdFrom(lines.length - 1);
  return whole;
}

/** Column widths: 180 pt at least so a cell wraps readably, wider only for a long unbreakable word. */
export function tableColumnWidths(rows: string[][]): number[] {
  const columns = Math.max(0, ...rows.map((row) => row.length));
  return Array.from({ length: columns }, (_, c) => {
    const longest = Math.max(0, ...rows.map((row) => Math.max(0, ...(row[c] ?? "").split(/\s+/).map((word) => word.length))));
    return Math.min(TABLE_MAX_COLUMN, Math.max(TABLE_MIN_COLUMN, longest * CHAR_WIDTH + CELL_PADDING));
  });
}
