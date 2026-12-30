// Icon packs: the six predownloaded sets that ship in the app (Line,
// Koko Duotone, Hugeicons, Duo, Solid, Bauhaus) and every other style from the same
// catalogues, downloadable on demand so unchosen styles cost no bundle
// bytes. A download fetches only the glyphs Koko's meaning registry names
// (351 meanings) from the pinned source package on a CDN, sanitizes each
// SVG, verifies the assembled pack against the manifest SHA-256, and only
// then installs it atomically; a corrupt or failed download leaves the
// current set untouched. A meaning a pack cannot draw falls back to
// Koko Duotone, so a glyph is never blank. This module is pure
// (no fs or React imports) so tests and the pack generator share the exact
// sanitizer, canonical form, and install logic the app runs; the fs and
// network side lives in iconPackStore.ts.
import { iconMeanings, type MeaningId } from './meanings.ts'
import { ICON_PACK_MANIFEST } from './iconPackManifest.ts' 

export type IconPackSource = "with" | "with-plus" | "kubai" | "huge" | "platform";

export interface IconPackDef {
  id: string;
  name: string;
  subtitle: string;
  version: string;
  license: string;
  source: IconPackSource;
  /** Source style directory (with/kubai), empty for huge/platform. */
  style: string;
  /** Ships in the app and works offline with no download. */
  predownloaded: boolean;
  /** currentColor is the main ink, so the caller's tint colours the glyph. */
  tintable: boolean;
}

export interface IconPack extends IconPackDef {
  /** Download size in bytes (sum of the glyph files); 0 when predownloaded. */
  size: number;
  /** SHA-256 of the canonical assembled artwork (see canonicalPackArtwork). */
  sha256: string;
  /** Meanings this pack draws natively, out of 351. */
  glyphCount: number;
  /** Registry meanings the source variant has no glyph for. */
  missing: readonly string[];
  /** House-glyph preview URL, or null for the platform set. */
  preview: string | null;
  /** Where the glyph files come from, pinned to `version`. */
  sourceUrl: string;
}

const WITH_LICENSE = "MIT, with icons contributors";
const KUBAI_LICENSE = "MIT, Kubai087 and the Kubai Icons contributors";
const HUGE_LICENSE = "MIT, Hugeicons";

function withPack(
  id: string,
  name: string,
  subtitle: string,
  source: "with" | "with-plus",
  predownloaded = false,
  tintable = false,
): IconPackDef {
  return {
    id,
    name,
    subtitle,
    version: "0.6.0",
    license: WITH_LICENSE,
    source,
    style: id,
    predownloaded,
    tintable,
  };
}

function kubaiPack(
  id: string,
  name: string,
  subtitle: string,
  style: string,
  predownloaded = false,
  tintable = false,
): IconPackDef {
  return {
    id,
    name,
    subtitle,
    version: "0.28.1",
    license: KUBAI_LICENSE,
    source: "kubai",
    style,
    predownloaded,
    tintable,
  };
}

// Every style in the catalogues: 34 with-icons styles, the 5 Kubai
// variants, the one free Hugeicons style (Stroke Rounded; its other
// styles are pro-only and not redistributable here), and Koko Duotone.
export const ICON_PACK_DEFS: readonly IconPackDef[] = [
  withPack("line", "Line", "Tint-following outline", "with", true, true),
  {
    id: "current",
    name: "Koko Duotone",
    subtitle: "Duotone silhouettes",
    version: "1",
    license: "Koko artwork",
    source: "platform",
    style: "",
    predownloaded: true,
    tintable: true,
  },
  {
    id: "hugeicons",
    name: "Hugeicons",
    subtitle: "Stroke Rounded outline",
    version: "4.5.0",
    license: HUGE_LICENSE,
    source: "huge",
    style: "",
    predownloaded: true,
    tintable: true,
  },
  withPack("duo", "Duo", "Outline over a soft tonal fill", "with", true, true),
  withPack("solid", "Solid", "Bold filled silhouettes", "with", true, true),
  withPack("bauhaus", "Bauhaus", "Primary-colour geometry", "with", true),
  withPack("anime", "Anime", "Cel colour, ink outlines", "with"),
  withPack("kawaii", "Kawaii", "Pastel shapes, tiny faces", "with"),
  kubaiPack("kubai", "Kubai", "Layered blue, soft depth", "svg"),
  withPack("clay", "Clay", "Soft faux-3D clay", "with-plus"),
  withPack("blueprint", "Blueprint", "Drafting-table linework", "with", false, true),
  withPack("coquette", "Coquette", "Ballet-pink romance", "with"),
  withPack("engrave", "Engrave", "Banknote intaglio hatching", "with", false, true),
  withPack("glass", "Glass", "Frosted glass with a colour glow", "with"),
  withPack("gloss", "Gloss", "Inflated glossy vinyl", "with", false, true),
  withPack("gothic", "Gothic", "Stained glass and limestone", "with"),
  withPack("luxe", "Luxe", "Enamel, gold and ruby slabs", "with"),
  withPack("pastel", "Pastel", "Soft pastel colour fields", "with"),
  withPack("pixel", "Pixel", "16-bit pixel art", "with", false, true),
  withPack("plush", "Plush", "Stuffed felt toys", "with"),
  withPack("retro", "Retro", "Warm 70s chunky colour", "with"),
  withPack("sketch", "Sketch", "Marker ink over pencil", "with", false, true),
  withPack("skeuo", "Skeuo", "Tactile real materials", "with"),
  withPack("sticker", "Sticker", "Die-cut candy stickers", "with"),
  withPack("bento", "Bento", "Gradient squircle tiles", "with-plus"),
  withPack("brutal", "Brutal", "Neo-brutalist loud colour", "with-plus"),
  withPack("christmas", "Christmas", "Cosy holiday craft", "with-plus"),
  withPack("chrome", "Chrome", "Liquid-metal Y2K chrome", "with-plus"),
  withPack("dock", "Dock", "Glossy app-icon tiles", "with-plus"),
  withPack("halloween", "Halloween", "Spooky-cute Halloween", "with-plus"),
  withPack("liquid", "Liquid", "Refractive glass", "with-plus"),
  withPack("lunar", "Lunar", "Lunar New Year lacquer", "with-plus"),
  withPack("rangoli", "Rangoli", "Diwali rangoli craft", "with-plus"),
  withPack("soft3d", "Soft 3D", "Soft studio-lit 3D", "with-plus"),
  withPack("suite", "Suite", "Office-suite colour planes", "with-plus"),
  withPack("utsav", "Utsav", "Marigold festive craft", "with-plus"),
  withPack("valentine", "Valentine", "Pink-to-red stickers", "with-plus"),
  kubaiPack("kubai-soft", "Kubai Soft", "Kubai in muted slate blue", "svg-soft"),
  kubaiPack("kubai-line", "Kubai Line", "Kubai outline that follows the tint", "svg-line", false, true),
  kubaiPack("kubai-duotone", "Kubai Duotone", "Kubai two-tone blue", "svg-duotone"),
  kubaiPack("kubai-duotone-mono", "Kubai Mono", "Kubai two-tone that follows the tint", "svg-duotone-mono", false, true),
];

export const DEFAULT_ICON_PACK = "line";
/** Downloaded packs may use at most this much local storage in total. */
export const ICON_PACK_QUOTA_BYTES = 48 * 1024 * 1024;

function sourceBase(def: IconPackDef): string {
  switch (def.source) {
    case "with":
      return `https://cdn.jsdelivr.net/npm/@withicons/static@${def.version}/dist/svg/${def.style}/`;
    case "with-plus":
      return `https://cdn.jsdelivr.net/npm/@withicons/static-plus@${def.version}/dist/svg/${def.style}/`;
    case "kubai":
      return `https://cdn.jsdelivr.net/npm/kubai-icons-static@${def.version}/${def.style}/`;
    case "huge":
      return `https://cdn.jsdelivr.net/npm/@hugeicons/core-free-icons@${def.version}/dist/esm/`;
    case "platform":
      return "";
  }
}

export const ICON_PACKS: readonly IconPack[] = ICON_PACK_DEFS.map((def) => {
  const entry = ICON_PACK_MANIFEST[def.id] ?? {
    size: 0,
    sha256: "",
    glyphCount: 0,
    missing: [],
  };
  const base = sourceBase(def);
  return {
    ...def,
    size: def.predownloaded ? 0 : entry.size,
    sha256: entry.sha256,
    glyphCount: entry.glyphCount,
    missing: entry.missing,
    preview:
      def.source === "platform"
        ? null
        : def.source === "huge"
          ? `${base}Home01Icon.js`
          : `${base}home.svg`,
    sourceUrl: base,
  };
});

export const PREDOWNLOADED_PACKS = ICON_PACKS.filter((pack) => pack.predownloaded);
export const DOWNLOADABLE_PACKS = ICON_PACKS.filter((pack) => !pack.predownloaded);

export function iconPack(id: string): IconPack | null {
  return ICON_PACKS.find((pack) => pack.id === id) ?? null;
}

export const ICON_MEANINGS = Object.keys(iconMeanings) as MeaningId[]

/** The source glyph name drawing one meaning in one pack, if it has one. */
/** The Hugeicons module drawing one meaning: the meaning id is the
 * Hugeicons glyph name in kebab case, so PascalCase plus Icon names its
 * module (home-01 -> Home01Icon). The generator verifies every module
 * exists in the pinned package. */
const HUGE_EXCEPTIONS: Partial<Record<MeaningId, string>> = {
  // No module by the meaning's own name (or alias collisions / chevron names)
  // in the free Stroke Rounded set; each pick keeps a distinct contour.
  'arrow-left-01': 'ArrowLeft02Icon',
  'arrow-left-02': 'ArrowLeft03Icon',
  'arrow-right-01': 'ArrowRight02Icon',
  'arrow-right-02': 'ArrowRight03Icon',
  'arrow-up-01': 'ArrowUp02Icon',
  'arrow-up-02': 'ArrowUp03Icon',
  'arrow-down-01': 'ArrowDown02Icon',
  'arrow-down-02': 'ArrowDown03Icon',
  flowchart: 'FlowIcon',
  'loading-03': 'Loading02Icon',
  'maximize-01': 'MaximizeScreenIcon',
  more: 'MoreHorizontalCircle01Icon',
  'rotate-clockwise': 'ArrowReloadHorizontalIcon',
  'square-arrow-down-01': 'SquareArrowDown02Icon',
  'zoom-in': 'ZoomInAreaIcon',
  'zoom-out': 'ZoomOutAreaIcon',
  shield: 'Shield02Icon',
  'pin-filled': 'Pin02Icon',
  'star-filled': 'StarCircleIcon',
  'flash-filled': 'EnergyIcon',
  'stop-filled': 'SquareStopIcon',
}

export function hugeGlyphName(meaning: MeaningId): string {
  return HUGE_EXCEPTIONS[meaning]
    ?? meaning.split('-').map(part => part ? part[0].toUpperCase() + part.slice(1) : part).join('') + 'Icon'
}

export function packGlyphName(pack: IconPackDef, meaning: MeaningId): string | null {
  const glyphs = iconMeanings[meaning]
  if (!glyphs) return null
  switch (pack.source) {
    case "with":
    case "with-plus":
      return glyphs.anime
    case "kubai":
      return glyphs.kubai
    case "huge":
      return glyphs.anime === null ? null : hugeGlyphName(meaning)
    case "platform":
      return meaning
  }
}

/** Meanings a download of this pack must contain, in registry order. */
export function packMeanings(pack: IconPack): MeaningId[] {
  const missing = new Set(pack.missing);
  return ICON_MEANINGS.filter(
    (meaning) => packGlyphName(pack, meaning) !== null && !missing.has(meaning),
  );
}

export function packGlyphUrl(pack: IconPack, meaning: MeaningId): string | null {
  const glyph = packGlyphName(pack, meaning);
  if (!glyph || !pack.sourceUrl) return null;
  return pack.source === "huge"
    ? `${pack.sourceUrl}${glyph}.js`
    : `${pack.sourceUrl}${glyph}.svg`;
}

export function formatPackSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  // Promote at 1023.5 KB, so a pack just under 1 MB reads 1.0 MB,
  // never 1024 KB.
  if (bytes < 1023.5 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** True when the bundled manifest carries a newer version than installed. */
export function packUpdateAvailable(installedVersion: string, pack: IconPack): boolean {
  const parse = (v: string) => v.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parse(installedVersion), parse(pack.version)];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((b[i] ?? 0) !== (a[i] ?? 0)) return (b[i] ?? 0) > (a[i] ?? 0);
  }
  return false;
}

// --- Sanitized SVG only -------------------------------------------------
// Downloaded artwork is untrusted input rendered by GPUI resvg, so
// it passes an allowlist: known drawing elements and attributes only, no
// scripts, links, images, event handlers, styles, or external references.
// Kubai shadow/highlight filters are stripped (the renderer cannot do
// them at frame cost, same as the bundled Kubai set) and its padded
// viewBox is cropped to the ink bounds so it sits at the same optical
// size as the other sets.

const ALLOWED_ELEMENTS = new Set([
  "svg", "defs", "linearGradient", "radialGradient", "stop", "path",
  "circle", "ellipse", "rect", "line", "polyline", "polygon", "g",
  "clipPath", "mask", "text", "tspan",
]);
const ALLOWED_ATTRS = new Set([
  "xmlns", "width", "height", "viewBox", "fill", "fill-opacity",
  "fill-rule", "clip-rule", "points", "stroke", "stroke-width", "stroke-linecap",
  "stroke-linejoin", "stroke-opacity", "stroke-dasharray", "stroke-dashoffset", "opacity", "d",
  "cx", "cy", "r", "rx", "ry", "x", "y", "x1", "x2", "y1", "y2", "fx",
  "fy", "offset", "stop-color", "stop-opacity", "gradientUnits",
  "gradientTransform", "id", "clip-path", "clipPathUnits", "mask",
  "maskUnits", "transform", "shape-rendering", "color", "pathLength",
  "font-family", "font-size", "font-weight", "text-anchor", "dy",
]);
const MAX_GLYPH_BYTES = 128 * 1024;

export function sanitizeIconSvg(raw: string, source: IconPackSource): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_GLYPH_BYTES) return null;
  if (/<!|<\?/.test(raw)) return null;
  let svg = raw.trim();
  // Strip filter definitions; the filter attribute goes with them below.
  svg = svg.replace(/<filter\b[^>]*>[\s\S]*?<\/filter>/g, "");
  const stack: string[] = [];
  let roots = 0;
  let cursor = 0;
  const tagPattern = /<(\/?)([A-Za-z][\w:-]*)((?:\s+[A-Za-z_:][\w:.-]*(?:\s*=\s*"[^"]*")?)*)\s*(\/?)>/g;
  let match: RegExpExecArray | null;
  const pieces: string[] = [];
  while ((match = tagPattern.exec(svg)) !== null) {
    const text = svg.slice(cursor, match.index);
    const inText = stack[stack.length - 1] === "text" || stack[stack.length - 1] === "tspan";
    if (text.trim() !== "" && (!inText || !/^[\w\s.,:;!?()'’%+-]+$/.test(text))) return null;
    pieces.push(text);
    cursor = match.index + match[0].length;
    const [, closing, element, attrText, selfClosing] = match;
    if (!ALLOWED_ELEMENTS.has(element)) return null;
    if (closing) {
      if (stack.pop() !== element) return null;
      pieces.push(`</${element}>`);
      continue;
    }
    if (stack.length === 0) {
      roots += 1;
      if (element !== "svg" || roots > 1) return null;
    }
    const attrs: string[] = [];
    const attrPattern = /([A-Za-z_:][\w:.-]*)(?:\s*=\s*"([^"]*)")?/g;
    let attr: RegExpExecArray | null;
    let hasViewBox = false;
    while ((attr = attrPattern.exec(attrText)) !== null) {
      const [, name, value = ""] = attr;
      if (name === "class" || name === "filter") continue; // dropped, not rendered
      if (!ALLOWED_ATTRS.has(name)) return null;
      if (/javascript:|data:|<|>|&/.test(value)) return null;
      if (/https?:\/\//.test(value) && value !== "http://www.w3.org/2000/svg") return null;
      const urlRefs = value.match(/url\(([^)]*)\)/g) ?? [];
      if (urlRefs.some((ref) => !/^url\(#[A-Za-z][\w-]*\)$/.test(ref))) return null;
      if (name === "viewBox") hasViewBox = true;
      attrs.push(`${name}="${value}"`);
    }
    if (element === "svg" && !hasViewBox) return null;
    pieces.push(`<${element}${attrs.length ? ` ${attrs.join(" ")}` : ""}${selfClosing ? "/>" : ">"}`);
    if (!selfClosing) stack.push(element);
  }
  if (svg.slice(cursor).trim() !== "" || stack.length !== 0 || roots !== 1) return null;
  let clean = pieces.join("");
  if (source === "kubai") {
    clean = clean.replace('viewBox="-2.5 -5.5 36 36"', 'viewBox="0.7 -2.7 30 30"');
  }
  return clean;
}

/**
 * One Hugeicons glyph module (a JS array of drawing nodes) as a sanitized
 * SVG string. The module text is parsed, never evaluated, and only
 * allowlisted elements and attributes survive.
 */
export function hugeIconSvg(moduleText: string): string | null {
  if (typeof moduleText !== "string" || moduleText.length > MAX_GLYPH_BYTES) return null;
  const elements = new Set(["path", "circle", "ellipse", "rect", "line", "polyline", "polygon"]);
  const attrs = new Set([
    "d", "cx", "cy", "r", "rx", "ry", "x", "y", "x1", "x2", "y1", "y2",
    "points", "stroke", "strokeWidth", "strokeLinecap", "strokeLinejoin",
    "fill", "fillRule", "clipRule", "opacity", "strokeDasharray", "transform",
  ]);
  const parts: string[] = [];
  const nodePattern = /\[\s*"([A-Za-z]+)",\s*\{([^}]*)\}\s*\]/g;
  let node: RegExpExecArray | null;
  while ((node = nodePattern.exec(moduleText)) !== null) {
    const [, element, attrText] = node;
    if (!elements.has(element)) return null;
    const rendered: string[] = [];
    const attrPattern = /([A-Za-z]+):\s*"([^"]*)"/g;
    let attr: RegExpExecArray | null;
    let seen = 0;
    while ((attr = attrPattern.exec(attrText)) !== null) {
      const [, name, value] = attr;
      seen += 1;
      if (name === "key") continue;
      if (!attrs.has(name)) return null;
      if (!/^[A-Za-z0-9\s.,_#%()+-]+$/.test(value)) return null;
      const kebab = name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
      rendered.push(`${kebab}="${value}"`);
    }
    if (seen === 0) return null;
    parts.push(`<${element} ${rendered.join(" ")}/>`);
  }
  if (parts.length === 0) return null;
  // Apply the same policy at download and reload, before hashing the pack.
  return sanitizeIconSvg(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">${parts.join("")}</svg>`, "huge");
}

/** The exact string the manifest SHA-256 covers, meaning by meaning. */
export function canonicalPackArtwork(artwork: Partial<Record<MeaningId, string>>): string {
  return (Object.keys(artwork) as MeaningId[])
    .sort()
    .map((meaning) => `${meaning}\n${artwork[meaning]}\n`)
    .join("");
}

export type IconPackErrorCode = "network" | "corrupt" | "hash" | "quota" | "storage" | "unsupported";

export class IconPackError extends Error {
  code: IconPackErrorCode;
  constructor(code: IconPackErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface PackDownloadProgress {
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
}

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code >= 0xd800 && code <= 0xdbff ? 4 : 3;
    if (code >= 0xd800 && code <= 0xdbff) i += 1;
  }
  return bytes;
}

/**
 * Fetch, sanitize, and hash-verify a whole pack. Nothing is installed
 * here: on any failure this throws and the caller keeps the current set.
 */
export async function downloadPackArtwork(
  pack: IconPack,
  deps: {
    fetchText: (url: string) => Promise<string>;
    digest: (text: string) => Promise<string>;
    onProgress?: (progress: PackDownloadProgress) => void;
    concurrency?: number;
  },
): Promise<Partial<Record<MeaningId, string>>> {
  if (pack.predownloaded || !pack.sourceUrl) {
    throw new IconPackError("unsupported", `${pack.name} already ships with Koko.`);
  }
  const meanings = packMeanings(pack);
  const artwork: Partial<Record<MeaningId, string>> = {};
  let next = 0;
  let filesDone = 0;
  let bytesDone = 0;
  const report = () =>
    deps.onProgress?.({
      filesDone,
      filesTotal: meanings.length,
      bytesDone,
      bytesTotal: pack.size,
    });
  report();
  const worker = async () => {
    while (next < meanings.length) {
      const meaning = meanings[next];
      next += 1;
      const url = packGlyphUrl(pack, meaning);
      if (!url) throw new IconPackError("corrupt", `${pack.name} has no glyph for ${meaning}.`);
      let text: string;
      try {
        text = await deps.fetchText(url);
      } catch {
        throw new IconPackError("network", `Could not download ${pack.name}. Check your connection and try again.`);
      }
      bytesDone += utf8Bytes(text);
      const svg = pack.source === "huge" ? hugeIconSvg(text) : sanitizeIconSvg(text, pack.source);
      if (!svg) {
        throw new IconPackError("corrupt", `${pack.name} artwork failed its safety check, so nothing was installed.`);
      }
      artwork[meaning] = svg;
      filesDone += 1;
      report();
    }
  };
  const lanes = Math.max(1, Math.min(deps.concurrency ?? 6, meanings.length));
  await Promise.all(Array.from({ length: lanes }, worker));
  const digest = await deps.digest(canonicalPackArtwork(artwork));
  if (digest.toLowerCase() !== pack.sha256.toLowerCase()) {
    throw new IconPackError("hash", `${pack.name} did not match its published checksum, so nothing was installed.`);
  }
  return artwork;
}

// --- Installed packs on this device -------------------------------------

export interface InstalledPack {
  version: string;
  size: number;
  sha256: string;
  /** House glyph, extracted at install time so previews work offline. */
  preview: string | null;
  installedAt: number;
}

export interface InstalledIndex {
  version: 1;
  packs: Record<string, InstalledPack>;
}

export const EMPTY_INSTALLED_INDEX: InstalledIndex = { version: 1, packs: {} };

export function parseInstalledIndex(raw: string | null): InstalledIndex {
  if (!raw) return { version: 1, packs: {} };
  try {
    const parsed = JSON.parse(raw) as { packs?: Record<string, unknown> };
    const packs: Record<string, InstalledPack> = {};
    for (const [id, value] of Object.entries(parsed.packs ?? {})) {
      const pack = iconPack(id);
      const entry = value as Partial<InstalledPack>;
      if (!pack || pack.predownloaded) continue;
      if (typeof entry.version !== "string" || typeof entry.sha256 !== "string") continue;
      packs[id] = {
        version: entry.version,
        size: typeof entry.size === "number" && entry.size > 0 ? entry.size : pack.size,
        sha256: entry.sha256,
        preview:
          typeof entry.preview === "string"
            ? sanitizeIconSvg(entry.preview, pack.source)
            : null,
        installedAt: typeof entry.installedAt === "number" ? entry.installedAt : 0,
      };
    }
    return { version: 1, packs };
  } catch {
    return { version: 1, packs: {} };
  }
}

export function installedBytes(index: InstalledIndex): number {
  return Object.values(index.packs).reduce((sum, pack) => sum + pack.size, 0);
}

/** Refuse a download that would push downloaded packs past the quota. */
export function assertPackQuota(index: InstalledIndex, pack: IconPack): void {
  const replaced = index.packs[pack.id]?.size ?? 0;
  if (installedBytes(index) - replaced + pack.size > ICON_PACK_QUOTA_BYTES) {
    throw new IconPackError(
      "quota",
      `Icon packs are using ${formatPackSize(installedBytes(index))} of ${formatPackSize(ICON_PACK_QUOTA_BYTES)}. Delete a pack you no longer use, then try again.`,
    );
  }
}

/**
 * A stored preference reads as itself only when that set can actually
 * draw: predownloaded, or downloaded and installed. Anything else
 * (unknown, corrupt, deleted pack) falls back to Line.
 */
export function resolveIconPackPref(value: unknown, index: InstalledIndex): string {
  if (typeof value !== "string") return DEFAULT_ICON_PACK;
  const pack = iconPack(value);
  if (!pack) return DEFAULT_ICON_PACK;
  if (pack.predownloaded || index.packs[pack.id]) return pack.id;
  return DEFAULT_ICON_PACK;
}

/** The on-disk pack file, validated before anything draws from it. */
export function parsePackPayload(
  raw: string | null,
  pack: IconPack,
): Partial<Record<MeaningId, string>> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      id?: unknown;
      artwork?: Record<string, unknown>;
    };
    if (parsed.id !== pack.id || !parsed.artwork) return null;
    const artwork: Partial<Record<MeaningId, string>> = {};
    for (const [meaning, svg] of Object.entries(parsed.artwork)) {
      if (!(meaning in iconMeanings) || typeof svg !== "string") return null;
      const clean = sanitizeIconSvg(svg, pack.source);
      if (!clean || clean !== svg) return null;
      artwork[meaning as MeaningId] = svg;
    }
    return Object.keys(artwork).length > 0 ? artwork : null;
  } catch {
    return null;
  }
}

export function packPayloadText(
  pack: IconPack,
  artwork: Partial<Record<MeaningId, string>>,
): string {
  return JSON.stringify({ id: pack.id, version: pack.version, sha256: pack.sha256, artwork });
}

// Atomic install/delete over a tiny storage adapter, so a failure midway
// rolls back to the pack and index that were there before. The app backs
// this with files in the document directory; tests back it with a map
// that can fail on cue.
export interface PackStorageAdapter {
  read(name: string): string | null;
  write(name: string, text: string): void;
  copy(from: string, to: string): void;
  move(from: string, to: string): void;
  remove(name: string): void;
  exists(name: string): boolean;
}

const INDEX_FILE = "index.json";

function restore(adapter: PackStorageAdapter, backup: string, target: string): void {
  try {
    if (adapter.exists(backup)) adapter.move(backup, target);
    else if (adapter.exists(target)) adapter.remove(target);
  } catch {
    // Rollback is best effort; the index check on next launch falls back
    // to Line rather than drawing from a half-written pack.
  }
}

export function installPackAtomically(
  adapter: PackStorageAdapter,
  pack: IconPack,
  artwork: Partial<Record<MeaningId, string>>,
  index: InstalledIndex,
  now: number,
): InstalledIndex {
  const nextIndex: InstalledIndex = {
    version: 1,
    packs: {
      ...index.packs,
      [pack.id]: {
        version: pack.version,
        size: pack.size,
        sha256: pack.sha256,
        preview: artwork['home-01'] ?? null,
        installedAt: now,
      },
    },
  };
  const file = `${pack.id}.json`;
  const tmp = `${pack.id}.tmp.json`;
  const backup = `${pack.id}.bak.json`;
  const indexTmp = "index.tmp.json";
  const indexBackup = "index.bak.json";
  try {
    adapter.write(tmp, packPayloadText(pack, artwork));
    adapter.write(indexTmp, JSON.stringify(nextIndex));
    if (adapter.exists(file)) adapter.copy(file, backup);
    if (adapter.exists(INDEX_FILE)) adapter.copy(INDEX_FILE, indexBackup);
    adapter.move(tmp, file);
    adapter.move(indexTmp, INDEX_FILE);
  } catch (error) {
    restore(adapter, backup, file);
    restore(adapter, indexBackup, INDEX_FILE);
    for (const stray of [tmp, indexTmp, backup, indexBackup]) {
      try {
        if (adapter.exists(stray)) adapter.remove(stray);
      } catch {}
    }
    throw error instanceof IconPackError
      ? error
      : new IconPackError("storage", `Could not save ${pack.name} on this computer, so nothing changed.`);
  }
  for (const stray of [backup, indexBackup]) {
    try {
      if (adapter.exists(stray)) adapter.remove(stray);
    } catch {}
  }
  return nextIndex;
}

export function removePackAtomically(
  adapter: PackStorageAdapter,
  pack: IconPack,
  index: InstalledIndex,
): InstalledIndex {
  const packs = { ...index.packs };
  delete packs[pack.id];
  const nextIndex: InstalledIndex = { version: 1, packs };
  const file = `${pack.id}.json`;
  const backup = `${pack.id}.bak.json`;
  const indexTmp = "index.tmp.json";
  const indexBackup = "index.bak.json";
  try {
    if (adapter.exists(file)) adapter.copy(file, backup);
    if (adapter.exists(INDEX_FILE)) adapter.copy(INDEX_FILE, indexBackup);
    adapter.write(indexTmp, JSON.stringify(nextIndex));
    if (adapter.exists(file)) adapter.remove(file);
    adapter.move(indexTmp, INDEX_FILE);
  } catch (error) {
    restore(adapter, backup, file);
    restore(adapter, indexBackup, INDEX_FILE);
    for (const stray of [indexTmp, backup, indexBackup]) {
      try {
        if (adapter.exists(stray)) adapter.remove(stray);
      } catch {}
    }
    throw error instanceof IconPackError
      ? error
      : new IconPackError("storage", `Could not delete ${pack.name}, so it is still installed.`);
  }
  for (const stray of [backup, indexBackup]) {
    try {
      if (adapter.exists(stray)) adapter.remove(stray);
    } catch {}
  }
  return nextIndex;
}

// --- Downloaded artwork registry ----------------------------------------
// The store (iconPackStore.ts) registers the installed index and the one
// downloaded pack parsed into memory here, so iconSets.ts can resolve
// glyphs without importing fs code and no import cycle forms. Only the
// active downloaded pack is held; registering another replaces it.

let installedIndex: InstalledIndex = EMPTY_INSTALLED_INDEX
let downloaded: { id: string; artwork: Partial<Record<MeaningId, string>> } | null = null
let registryVersion = 0

export function registerInstalledIndex(index: InstalledIndex) {
  installedIndex = index
  registryVersion += 1
}
export function getInstalledIndex(): InstalledIndex { return installedIndex }

export function registerDownloadedArtwork(
  id: string,
  artwork: Partial<Record<MeaningId, string>> | null,
) {
  if (artwork) downloaded = { id, artwork }
  else if (downloaded?.id === id) downloaded = null
  registryVersion += 1
}
export function downloadedArtwork(id: string): Partial<Record<MeaningId, string>> | null {
  return downloaded?.id === id ? downloaded.artwork : null
}
/** Bumped on every registry change; part of the appearance snapshot. */
export function iconRegistryVersion(): number { return registryVersion }
