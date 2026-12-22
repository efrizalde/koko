// What an expanded Read tool call shows besides its text: the images and files
// the result carried, and the file path it read. Kept pure so the extraction
// rules can be tested without a device; the UI turns these references into
// machine-scoped previews only while the row is open.
import { fileBaseName } from "../../../../packages/koko-client/src/mediaTypes.ts";
import { dynamicResult, nativeName, nativeResult } from "../../../../packages/koko-client/src/nativeToolResult.ts";
import { mediaRef, responseImages, type ResponseImage } from "../../../../packages/koko-client/src/responseImages.ts";
import type { ToolActivityKind } from "../../../../packages/koko-client/src/toolActivity.ts";
import type { ToolPreview } from "../../../../packages/koko-client/src/toolPreviewTypes.ts";
import type { JsonValue, MediaRef, ToolCall } from "../../../../packages/koko-client/src/types.ts";

/** A non-image file or binary file a Read call returned. */
export interface ReadFilePreview {
  name: string;
  /** Stored bytes on the thread's machine (`GET /assets/<id>`), e.g. a PDF read by a harness. */
  assetId?: string;
  /** A workspace file opened through the thread's file viewer. */
  path?: string;
  mime?: string;
  size?: number;
  binary?: boolean;
}

export interface ReadPreviewModel {
  /** The path the call read, when the call or its preview names one. */
  path?: string;
  /** Images found in the result (inline bytes, stored asset, or a machine-local path). */
  images: ResponseImage[];
  /** An image file read without inline image bytes; loaded through the thread image route. */
  imagePath?: string;
  /** Non-image files in the result or a binary file read; capped at four. */
  files: ReadFilePreview[];
  /** The result describes a binary file rather than text. */
  binary: boolean;
  /** Visible text, without the misleading "Empty file" placeholder for binary results. */
  text: string;
}

const RASTER_PATH = /\.(?:png|jpe?g|jfif|gif|webp|avif)$/i;
const RASTER_MIME = /^image\/(?:png|jpe?g|gif|webp|avif)$/i;
const MAX_IMAGES = 4;
const MAX_FILES = 4;
const MAX_PARSE_CHARS = 1_000_000;
const MAX_DEPTH = 10;
const NESTED_INPUT_KEYS = ["raw", "raw_input", "rawInput", "input", "arguments", "args", "params", "item", "data", "call"] as const;

/** The image formats the daemon's thread image route decodes. */
export function isRasterImagePath(path: string): boolean {
  return RASTER_PATH.test(path);
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function inputPath(input: unknown, depth = 0): string | undefined {
  if (depth > 4 || input === null || typeof input !== "object") return undefined;
  if (Array.isArray(input)) {
    for (const item of input.slice(0, 20)) {
      const found = inputPath(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const record = input as Record<string, unknown>;
  for (const key of ["file_path", "filePath", "path", "file", "target"]) {
    const path = stringOf(record[key]);
    if (path) return path;
  }
  for (const key of NESTED_INPUT_KEYS) {
    const found = inputPath(record[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** Decode only the transport layers, matching `toolPreview`'s own reading of the result. */
function decodedResult(call: ToolCall, output: unknown): unknown {
  if (output == null) return output;
  const decoded = nativeName(call.name) ? nativeResult(output) : dynamicResult(output);
  return decoded === undefined ? output : decoded;
}

function parseJsonString(value: unknown): unknown {
  if (typeof value !== "string" || value.length > MAX_PARSE_CHARS || !/^\s*[[{]/.test(value)) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function uniqueImages(lists: ResponseImage[]): ResponseImage[] {
  const found = new Map<string, ResponseImage>();
  for (const image of lists) {
    if (!found.has(image.source)) found.set(image.source, image);
    if (found.size >= MAX_IMAGES) break;
  }
  return [...found.values()];
}

function collectImages(call: ToolCall, output: unknown, decoded: unknown): ResponseImage[] {
  const direct = responseImages(decoded);
  if (direct.length) return uniqueImages(direct);
  const fallback = responseImages(output);
  if (fallback.length) return uniqueImages(fallback);
  const parsed = parseJsonString(output);
  return parsed === undefined ? [] : uniqueImages(responseImages(parsed));
}

interface BinaryInfo {
  path?: string;
  size?: number;
}

function findBinary(value: unknown, depth = 0): BinaryInfo | null {
  if (depth > 8 || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 50)) {
      const found = findBinary(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record.binary === true && (typeof record.content === "string" || typeof record.size === "number")) {
    const path = stringOf(record.path) ?? stringOf(record.file_path);
    const size = typeof record.size === "number" && Number.isFinite(record.size) ? record.size : undefined;
    return { ...(path ? { path } : {}), ...(size !== undefined ? { size } : {}) };
  }
  for (const child of Object.values(record).slice(0, 80)) {
    if (child && typeof child === "object") {
      const found = findBinary(child, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function mediaOf(parent: Record<string, unknown>): MediaRef[] {
  const out: MediaRef[] = [];
  const direct = mediaRef(parent);
  if (direct) out.push(direct);
  for (const key of ["data", "base64", "result", "url", "image_url"]) {
    const media = mediaRef(parent[key]);
    if (media) out.push(media);
  }
  const file = parent.file;
  if (file && typeof file === "object" && !Array.isArray(file)) {
    const fields = file as Record<string, unknown>;
    for (const key of ["base64", "data"]) {
      const media = mediaRef(fields[key]);
      if (media) out.push(media);
    }
  }
  return out;
}

function collectFiles(value: unknown, readPath: string | undefined): ReadFilePreview[] {
  const files: ReadFilePreview[] = [];
  const seen = new Set<string>();
  const visit = (node: unknown, depth: number) => {
    if (depth > MAX_DEPTH || files.length >= MAX_FILES || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 100)) {
        if (files.length >= MAX_FILES) return;
        visit(item, depth + 1);
      }
      return;
    }
    const record = node as Record<string, unknown>;
    const marker = mediaRef(record);
    const media = mediaOf(record);
    for (const ref of media) {
      if (RASTER_MIME.test(ref.mime) || seen.has(ref.hash)) continue;
      seen.add(ref.hash);
      const named =
        stringOf(record.name) ??
        stringOf(record.filename) ??
        stringOf(record.path) ??
        (readPath ? fileBaseName(readPath) : undefined) ??
        (ref.mime === "application/pdf" ? "Document.pdf" : "File");
      files.push({
        name: fileBaseName(named),
        assetId: ref.hash,
        mime: ref.mime,
        size: ref.size,
        ...(readPath ? { path: readPath } : {}),
      });
      if (files.length >= MAX_FILES) return;
    }
    if (marker) return;
    for (const child of Object.values(record)) {
      if (files.length >= MAX_FILES) return;
      if (child && typeof child === "object") visit(child, depth + 1);
    }
  };
  visit(value, 0);
  return files;
}

function previewText(preview: ToolPreview | null, binary: boolean): string {
  if (!preview) return "";
  if (preview.kind === "read") return preview.text;
  if (preview.kind === "text") {
    if (binary && preview.text === "Empty file") return "";
    return preview.text;
  }
  return "";
}

/**
 * Derive the preview model for one expanded tool call. `activity` and the
 * preview decide whether the call read a file; ordinary tool images still
 * pass through `images` so callers keep their existing image display.
 */
export function readPreviewModel({
  call,
  output,
  preview,
  activity,
  complete,
  isError,
}: {
  call: ToolCall;
  output: JsonValue | null;
  preview: ToolPreview | null;
  activity?: ToolActivityKind;
  complete: boolean;
  isError: boolean;
}): ReadPreviewModel {
  const decoded = decodedResult(call, output);
  const images = collectImages(call, output, decoded);
  const readLike = activity === "read" || activity === "image" || preview?.kind === "read";
  const parsed = readLike && complete && !isError ? (parseJsonString(decoded) ?? (decoded !== output ? parseJsonString(output) : undefined)) : undefined;
  const binary = readLike && complete && !isError
    ? (findBinary(decoded) ?? (decoded !== output ? findBinary(output) : null) ?? (parsed ? findBinary(parsed) : null))
    : null;
  const readPath =
    (preview?.kind === "read" ? preview.path : undefined) ??
    binary?.path ??
    (readLike ? inputPath(call.input) : undefined);
  const imagePath =
    complete && !isError && readLike && images.length === 0 && readPath && isRasterImagePath(readPath) ? readPath : undefined;
  const collected = complete && !isError && readLike ? collectFiles(decoded, readPath) : [];
  const files = collected.length || !parsed ? collected : collectFiles(parsed, readPath);
  if (binary) {
    if (readPath && isRasterImagePath(readPath)) {
      // The image opens in the lightbox, never in the text-only file screen;
      // the row below it only keeps the name and size visible.
      if (!files.some((file) => file.name === fileBaseName(readPath))) {
        files.unshift({ name: fileBaseName(readPath), size: binary.size, binary: true });
      }
    } else if (!files.length) {
      files.push({
        name: readPath ? fileBaseName(readPath) : "Binary file",
        ...(readPath ? { path: readPath } : {}),
        size: binary.size,
        binary: true,
      });
    }
  }
  return {
    ...(readPath ? { path: readPath } : {}),
    images,
    ...(imagePath ? { imagePath } : {}),
    files: files.slice(0, MAX_FILES),
    binary: !!binary,
    text: previewText(preview, !!binary),
  };
}
