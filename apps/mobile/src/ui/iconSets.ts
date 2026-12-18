// Icon sets: which artwork draws every meaning in iconMeanings.ts.
//
// Anime is the default. Kawaii and Kubai are bundled alternatives, and
// Current keeps the platform glyphs (SF Symbols on iOS, Material Symbols
// on Android) that Koko shipped before sets existed. Bundled artwork is
// in iconArtwork/, one module per set, required only when that set is
// first drawn: the other sets cost bundle bytes but no parse or memory
// until chosen, and everything works offline because the artwork ships
// in the app. A meaning a set cannot draw falls back to the Anime
// artwork, and if that is missing too, to Current, so a glyph is never
// blank. Brand and provider marks are identity, not icon-set artwork,
// and never change with the set.
import type { IconName } from "./icons";

export type IconSetId = "anime" | "kawaii" | "kubai" | "current";

export const DEFAULT_ICON_SET: IconSetId = "anime";

export const ICON_SETS: readonly {
  id: IconSetId;
  label: string;
  subtitle: string;
}[] = [
  { id: "anime", label: "Anime", subtitle: "Cel colour with ink outlines" },
  { id: "kawaii", label: "Kawaii", subtitle: "Pastel shapes with tiny faces" },
  { id: "kubai", label: "Kubai", subtitle: "Layered blue with soft depth" },
  { id: "current", label: "Current", subtitle: "SF Symbols and Material Symbols" },
];

/** A stored or unknown value reads as the default, never as a blank set. */
export function parseIconSet(value: unknown): IconSetId {
  return value === "kawaii" || value === "kubai" || value === "current"
    ? value
    : DEFAULT_ICON_SET;
}

type Artwork = Partial<Record<IconName, string>>;

const cache = new Map<IconSetId, Artwork | null>();

function load(set: Exclude<IconSetId, "current">): Artwork | null {
  const hit = cache.get(set);
  if (hit !== undefined) return hit;
  let artwork: Artwork | null = null;
  try {
    // Required lazily, on first draw of the set, so unchosen sets are
    // never parsed. Metro registers the modules in the bundle either
    // way, which is what keeps every set available offline.
    artwork =
      set === "anime"
        ? require("./iconArtwork/anime").artwork
        : set === "kawaii"
          ? require("./iconArtwork/kawaii").artwork
          : require("./iconArtwork/kubai").artwork;
  } catch {
    artwork = null;
  }
  cache.set(set, artwork);
  return artwork;
}

/**
 * The bundled SVG for one meaning in one set, or null when Current
 * should draw it: the Current set itself, a set that failed to load
 * with no Anime fallback, or a meaning no bundled set carries.
 */
export function iconArtwork(set: IconSetId, name: IconName): string | null {
  if (set === "current") return null;
  return load(set)?.[name] ?? load("anime")?.[name] ?? null;
}
