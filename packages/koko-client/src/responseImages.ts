import type { MediaRef } from "./types.ts"
import { dynamicResult, fields } from "./nativeToolResult.ts"

export interface ResponseImage { source: string; label: string }
const MIME = /^image\/(png|jpe?g|gif|webp|avif)$/i
const decodePath = (path: string) => { try { return decodeURIComponent(path) } catch { return path } }

/** The key of the object that stands where a stored tool result's base64 was (#298). */
export const MEDIA_REF_KEY = "koko_media"
const ASSET_PREFIX = "koko://asset/"

/** The reference a `{ koko_media: … }` object holds, or null. */
export function mediaRef(value: unknown): MediaRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== MEDIA_REF_KEY) return null
  const media = (value as Record<string, unknown>)[MEDIA_REF_KEY] as Partial<MediaRef> | null
  return media && typeof media.hash === "string" && /^[0-9a-f]{64}$/.test(media.hash) && typeof media.mime === "string"
    ? { hash: media.hash, mime: media.mime, size: Number(media.size ?? 0), ...(media.encoding ? { encoding: media.encoding } : {}) }
    : null
}

/** The client-side source of a stored file: `koko://asset/<id>`, fetched from the thread's owning machine as
 *  `/assets/<id>` with that machine's credentials. Never persisted. */
export function assetSource(id: string): string { return `${ASSET_PREFIX}${id}` }
export function mediaSource(media: MediaRef): string { return assetSource(media.hash) }
/** The daemon path of an asset source, or null. */
export function assetPath(source: string): string | null {
  const prefix = [ASSET_PREFIX, "koko://asset/"].find((value) => source.startsWith(value))
  const id = prefix ? source.slice(prefix.length) : ""
  return /^[0-9a-zA-Z-]{1,80}$/.test(id) ? `/assets/${id}` : null
}

/** A tile's fetch order for an asset path: the daemon's thumbnail first, the original as the fallback. */
export const assetFetchPlan = (path: string): string[] => [`${path}/thumb`, path]

export function imageSource(source: string): { kind: "remote" | "inline" | "local" | "asset"; value: string } | null {
  if (source.length > 70_000_000) return null
  const asset = assetPath(source)
  if (asset) return { kind: "asset", value: asset }
  if (/^data:image\/(png|jpe?g|gif|webp|avif)(?:;[a-z0-9!#$&^_.+-]+=[^;,]+)*;base64,[a-z0-9+/=\s]+$/i.test(source)) return { kind: "inline", value: source }
  if (/^https?:\/\//i.test(source)) return { kind: "remote", value: source }
  if (/^file:\/\//i.test(source)) {
    try { const url = new URL(source); return !url.hostname || url.hostname === "localhost" ? { kind: "local", value: decodePath(url.pathname) } : null } catch { return null }
  }
  // A Windows drive path (`D:\cache\a.png`) is a file, not a `d:` scheme.
  if (/^[a-z]:[\\/]/i.test(source)) return { kind: "local", value: source }
  if (/^[a-z][a-z0-9+.-]*:/i.test(source) || source.startsWith("//") || !source.trim()) return null
  try { return { kind: "local", value: decodeURIComponent(source) } } catch { return { kind: "local", value: source } }
}
export function responseImages(value: unknown): ResponseImage[] {
  const found = new Map<string, ResponseImage>()
  const visit = (value: unknown, depth: number) => {
    if (!value || typeof value !== "object" || depth > 10 || found.size >= 32) return
    if (Array.isArray(value)) { value.forEach((item) => visit(item, depth + 1)); return }
    const o = value as Record<string, unknown>
    const raw = o.source && typeof o.source === "object" ? o.source as Record<string, unknown> : o
    const mime = String(raw.mimeType ?? raw.media_type ?? raw.mime ?? "")
    // Bytes stored outside the event log (#298) stand as `{ koko_media }` where the base64 was.
    const stored = [raw.data, raw.base64, o.result, raw.url, o.image_url].map(mediaRef).find((media) => media && MIME.test(media.mime))
    let source = ""
    if (stored) source = mediaSource(stored)
    else if (o.type === "image" && typeof raw.data === "string" && MIME.test(mime)) source = `data:${mime};base64,${raw.data}`
    else if (MIME.test(mime) && typeof raw.url === "string") source = raw.url
    // Claude's Read result repeats the picture as `file: { base64, type }`; the same bytes give the same source, so it is shown once.
    else if (typeof raw.base64 === "string" && MIME.test(String(raw.type ?? ""))) source = `data:${raw.type};base64,${raw.base64}`
    else if (o.type === "image" && raw.type === "url" && typeof raw.url === "string") source = raw.url
    else if (o.type === "imageGeneration" && typeof o.result === "string") source = `data:image/${o.outputFormat === "jpeg" || o.outputFormat === "webp" ? o.outputFormat : "png"};base64,${o.result}`
    else if ((o.type === "imageView" || o.type === "imageGeneration") && typeof o.path === "string") source = o.path
    if (source && imageSource(source)) found.set(source, { source, label: String(o.filename ?? o.title ?? "Agent image") })
    if (mediaRef(o)) return
    for (const [key, child] of Object.entries(o)) if (!["data", "result", "base64"].includes(key) || typeof child === "object") visit(child, depth + 1)
  }
  const result = dynamicResult(value)
  visit(result, 0)
  if (result !== value) visit(fields(value).previewImage, 0)
  return [...found.values()]
}

/** JSON replacer: omit image bytes without cloning the whole result first. */
export function imageSafeValue(this: unknown, key: string, child: unknown): unknown {
  const record = this as Record<string, unknown> | null
  if (!Array.isArray(record) && typeof child === "string" && isImageBytes(record, key, child)) return "[Image shown above]"
  const media = mediaRef(child)
  if (media) return storedLabel(media)
  return child
}

/** What the text view shows where stored bytes stand. */
function storedLabel(media: MediaRef): string {
  return MIME.test(media.mime) ? "[Image shown above]" : `[${media.mime === "application/pdf" ? "PDF" : "File"}, ${Math.max(1, Math.round(media.size / 1024))} KB]`
}

/** A string that is an image's bytes: a `data:` URL, base64 `data`, a generated image's `result`, or Claude's Read result
 *  `file.base64` (`{ base64, type: "image/png" }`), which otherwise reached the text view as one line of base64 megabytes long. */
function isImageBytes(record: Record<string, unknown> | null, key: string, child: string): boolean {
  return child.startsWith("data:image/") || (key === "data" && (record?.type === "base64" || record?.type === "image")) || (key === "result" && record?.type === "imageGeneration")
    || (key === "base64" && MIME.test(String(record?.type ?? "")))
}

/** Keep binary payloads out of the expandable text view; the gallery displays them. */
export function imageSafeOutput(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(imageSafeOutput)
  if (!value || typeof value !== "object") return value
  const media = mediaRef(value)
  if (media) return storedLabel(media)
  const record = value as Record<string, unknown>
  return Object.fromEntries(Object.entries(record).map(([key, child]) => {
    if (typeof child === "string" && isImageBytes(record, key, child)) return [key, "[Image shown above]"]
    return [key, imageSafeOutput(child)]
  }))
}

/** A reply's `![…](…)` that names a video (MP4, WebM, MOV, or M4V) instead of an image: a file the thread's machine plays
 *  (`threads.videos.get`), or a web address. Null for anything else. */
export function videoReference(source: string): { kind: "local" | "remote"; value: string } | null {
  const target = imageSource(source.replace(/^<(.*)>$/, "$1"))
  if (target?.kind === "local") return VIDEO_FILE.test(target.value) ? { kind: "local", value: target.value } : null
  if (target?.kind !== "remote") return null
  try { return VIDEO_FILE.test(new URL(target.value).pathname) ? { kind: "remote", value: target.value } : null } catch { return null }
}
const VIDEO_FILE = /\.(?:mp4|webm|mov|m4v)$/i

/** A reply reference that names audio (MP3, WAV, M4A, OGG, OPUS or FLAC, the attachment classification) instead of
 *  an image: a file the thread's machine streams (`threads.videos.get`, shared with video), or a web address.
 *  Null for anything else. WebM stays video: its tracks decide, and a reference carries no track information. */
export function audioReference(source: string): { kind: "local" | "remote"; value: string } | null {
  const target = imageSource(source.replace(/^<(.*)>$/, "$1"))
  if (target?.kind === "local") return AUDIO_FILE.test(target.value) ? { kind: "local", value: target.value } : null
  if (target?.kind !== "remote") return null
  try { return AUDIO_FILE.test(new URL(target.value).pathname) ? { kind: "remote", value: target.value } : null } catch { return null }
}
const AUDIO_FILE = /\.(?:mp3|wav|m4a|ogg|opus|flac)$/i

// One pass, so an escaped entity stays text: `&amp;quot;` reads `&quot;`, not a quote.
const decodeHtmlAttr = (value: string) =>
  value.replace(/&(?:amp|quot|#39|lt|gt);/g, (entity) =>
    ({ "&amp;": "&", "&quot;": '"', "&#39;": "'", "&lt;": "<", "&gt;": ">" })[entity] ?? entity)

function htmlAttr(tag: string, name: string): string | undefined {
  // An unquoted value may carry slashes: an absolute path or a web address
  // written without quotes is still the whole value, not the part before
  // its first slash. A slash right before the closing bracket is the
  // self-closing marker the author wrote, so it stays out of the value.
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag)
  let raw = match ? (match[1] ?? match[2] ?? match[3]) : undefined
  if (match?.[3] !== undefined && raw?.endsWith("/") && match.index + match[0].length === tag.length - 1) raw = raw.slice(0, -1)
  return raw === undefined ? undefined : decodeHtmlAttr(raw).trim()
}

export const HTML_VIDEO_TAG = /<video\b[^>]*>(?:[\s\S]*?<\/video>)?/gi
export const HTML_AUDIO_TAG = /<audio\b[^>]*>(?:[\s\S]*?<\/audio>)?/gi
export const VIDEO_LINK_LINE = /^ {0,3}\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^()\s]+))(?:\s+"[^"\n]*")?\s*\)[ \t]*$/

/** Collapse multi-line `<video>...</video>` and `<audio>...</audio>` blocks outside fenced code onto a single
 *  line so line splitters see them. */
export function collapseVideoTagLines(source: string): string {
  if (!/<(?:video|audio)\b/i.test(source)) return source
  const rawLines = source.split("\n")
  const out: string[] = []
  let activeFence = ""
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i]!
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (activeFence) {
      out.push(line)
      if (marker && marker[1]![0] === activeFence[0] && marker[1]!.length >= activeFence.length) activeFence = ""
      continue
    }
    if (marker) { activeFence = marker[1]!; out.push(line); continue }
    const tag = /<(video|audio)\b/i.exec(line)?.[1]?.toLowerCase()
    if (tag && !new RegExp(`</${tag}>`, "i").test(line) && !/\/>/.test(line)) {
      let combined = line
      while (i + 1 < rawLines.length && !new RegExp(`</${tag}>`, "i").test(combined)) {
        combined += " " + rawLines[++i]!.trim()
      }
      line = combined
    }
    out.push(line)
  }
  return out.join("\n")
}

/** Extract `src`, `poster`, and label from an HTML `<video ...>` (with optional inner `<source>`). */
export function extractHtmlVideo(block: string): { source: string; alt: string; poster?: string } | null {
  const openTag = /^<video\b[^>]*>/i.exec(block)?.[0] ?? block
  let source = htmlAttr(openTag, "src")
  if (!source) {
    const sourceTag = /<source\b[^>]*>/i.exec(block)?.[0]
    source = sourceTag ? htmlAttr(sourceTag, "src") : undefined
  }
  if (!source) return null
  const poster = htmlAttr(openTag, "poster")
  const alt = htmlAttr(openTag, "aria-label") || htmlAttr(openTag, "title") || "Video"
  return { source, alt, ...(poster ? { poster } : {}) }
}

/** Extract `src` and label from an HTML `<audio ...>` (with optional inner `<source>`). */
export function extractHtmlAudio(block: string): { source: string; alt: string } | null {
  const openTag = /^<audio\b[^>]*>/i.exec(block)?.[0] ?? block
  let source = htmlAttr(openTag, "src")
  if (!source) {
    const sourceTag = /<source\b[^>]*>/i.exec(block)?.[0]
    source = sourceTag ? htmlAttr(sourceTag, "src") : undefined
  }
  if (!source) return null
  return { source, alt: htmlAttr(openTag, "aria-label") || htmlAttr(openTag, "title") || "Audio" }
}

/** Only supported raster-image file links enter the image preview route. */
export function localImageLink(source: string): boolean {
  const target = imageSource(source)
  return target?.kind === "local" && /\.(?:png|jpe?g|jfif|gif|webp|avif)$/i.test(target.value)
}

export function responseImageError(error: unknown): { message: string; retryable: boolean } {
  const message = error instanceof Error ? error.message : "Unable to load image. Try again."
  if (message.startsWith("Preview unavailable")) return { message, retryable: false }
  if (message === "use a PNG, JPEG, GIF, WebP, or AVIF image" || message === "images are limited to 50 MB") return { message, retryable: false }
  return { message, retryable: true }
}
