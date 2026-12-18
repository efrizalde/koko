// Icon sets: which pack (iconPacks.ts) draws every meaning in
// iconMeanings.ts. Anime is the default. Six sets are predownloaded and
// work offline: Anime, Kawaii, Kubai, Current (the platform glyphs),
// Line, and Clay. Their artwork modules are required only when that set
// is first drawn, so unchosen sets cost bundle bytes but no parse or
// memory. Every other style is a downloadable pack: only the active
// pack's artwork is kept in memory (registered by iconPackStore.ts),
// and a meaning it cannot draw falls back to Anime, then to Current, so
// a glyph is never blank. Brand and provider marks are identity, not
// icon-set artwork, and never change with the set.
import type { IconName } from "./icons";
import {
  DEFAULT_ICON_PACK,
  PREDOWNLOADED_PACKS,
  iconPack,
  resolveIconPackPref,
  type InstalledIndex,
} from "./iconPacks.ts";

/** A pack id from iconPacks.ts (predownloaded or downloadable). */
export type IconSetId = string;

export const DEFAULT_ICON_SET: IconSetId = DEFAULT_ICON_PACK;

/** The predownloaded sets, in picker order. */
export const ICON_SETS = PREDOWNLOADED_PACKS.map((pack) => ({
  id: pack.id,
  label: pack.name,
  subtitle: pack.subtitle,
}));

/**
 * A stored value reads as itself only when that set can draw on this
 * phone (predownloaded, or a downloaded pack that is installed);
 * anything else falls back to Anime.
 */
export function parseIconSet(
  value: unknown,
  index: InstalledIndex = { version: 1, packs: {} },
): IconSetId {
  return resolveIconPackPref(value, index);
}

type Artwork = Partial<Record<IconName, string>>;

const bundledCache = new Map<string, Artwork | null>();

function loadBundled(set: string): Artwork | null {
  const hit = bundledCache.get(set);
  if (hit !== undefined) return hit;
  let artwork: Artwork | null = null;
  try {
    // Required lazily, on first draw of the set, so unchosen sets are
    // never parsed. Metro registers the modules in the bundle either
    // way, which is what keeps predownloaded sets available offline.
    artwork =
      set === "anime"
        ? require("./iconArtwork/anime").artwork
        : set === "kawaii"
          ? require("./iconArtwork/kawaii").artwork
          : set === "kubai"
            ? require("./iconArtwork/kubai").artwork
            : set === "line"
              ? require("./iconArtwork/line").artwork
              : set === "clay"
                ? require("./iconArtwork/clay").artwork
                : null;
  } catch {
    artwork = null;
  }
  bundledCache.set(set, artwork);
  return artwork;
}

// The one downloaded pack whose artwork is in memory: the active set.
// Switching sets replaces it, so downloaded packs never accumulate.
let downloaded: { id: string; artwork: Artwork } | null = null;

export function registerDownloadedArtwork(id: string, artwork: Artwork | null): void {
  downloaded = artwork ? { id, artwork } : null;
}

export function downloadedArtworkId(): string | null {
  return downloaded?.id ?? null;
}

/**
 * The SVG for one meaning in one set, or null when Current should draw
 * it: the Current set itself, a pack that is not loaded yet, or a
 * meaning no artwork set carries.
 */
export function iconArtwork(set: IconSetId, name: IconName): string | null {
  if (set === "current") return null;
  const pack = iconPack(set);
  if (!pack) return loadBundled("anime")?.[name] ?? null;
  if (pack.predownloaded) {
    return loadBundled(set)?.[name] ?? loadBundled("anime")?.[name] ?? null;
  }
  if (downloaded?.id === set && downloaded.artwork[name]) {
    return downloaded.artwork[name];
  }
  return loadBundled("anime")?.[name] ?? null;
}

/** Whether the caller's tint colours this set's glyphs (outline sets). */
export function iconSetTintable(set: IconSetId): boolean {
  return iconPack(set)?.tintable ?? false;
}
