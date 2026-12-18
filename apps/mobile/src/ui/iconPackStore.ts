// Downloaded icon packs on this phone: files in the document directory
// (one JSON per pack plus a small index), fetched glyph by glyph from
// the pinned upstream package, sanitized and hash-verified in
// iconPacks.ts, and installed atomically so a failed or corrupt
// download keeps the current set. Only the active pack is parsed into
// memory; the index alone drives the Appearance list, and each installed
// pack's house preview rides in the index so previews work offline.
import * as Crypto from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { Platform } from "react-native";
import {
  EMPTY_INSTALLED_INDEX,
  IconPackError,
  assertPackQuota,
  canonicalPackArtwork,
  downloadPackArtwork,
  hugeIconSvg,
  installPackAtomically,
  parseInstalledIndex,
  parsePackPayload,
  removePackAtomically,
  sanitizeIconSvg,
  type IconPack,
  type InstalledIndex,
  type PackDownloadProgress,
  type PackStorageAdapter,
} from "./iconPacks.ts";
import { registerDownloadedArtwork } from "./iconSets";

const DIR = "koko-icon-packs";

function packDir(): Directory {
  return new Directory(Paths.document, DIR);
}

function adapter(): PackStorageAdapter {
  const dir = packDir();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  const file = (name: string) => new File(dir, name);
  return {
    read: (name) => (file(name).exists ? file(name).textSync() : null),
    write: (name, text) => {
      const target = file(name);
      if (!target.exists) target.create();
      target.writeSync(text);
    },
    copy: (from, to) => file(from).copySync(file(to), { overwrite: true }),
    move: (from, to) => file(from).moveSync(file(to), { overwrite: true }),
    remove: (name) => {
      if (file(name).exists) file(name).delete();
    },
    exists: (name) => file(name).exists,
  };
}

/** The installed-pack index; stray staging files from a killed install go. */
export function loadInstalledIndex(): InstalledIndex {
  if (Platform.OS === "web") return EMPTY_INSTALLED_INDEX;
  try {
    const dir = packDir();
    if (dir.exists) {
      for (const entry of dir.list()) {
        if (/\.(tmp|bak)\.json$/.test(entry.name)) entry.delete();
      }
    }
    return parseInstalledIndex(adapter().read("index.json"));
  } catch {
    return EMPTY_INSTALLED_INDEX;
  }
}

async function digest(text: string): Promise<string> {
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text);
}

async function fetchText(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load an installed pack into memory as the active set. The payload is
 * re-sanitized and its hash checked against the index, so a corrupt
 * file draws Anime instead of broken glyphs. Returns whether it loaded.
 */
export async function loadInstalledPack(
  pack: IconPack,
  index: InstalledIndex,
): Promise<boolean> {
  const installed = index.packs[pack.id];
  if (!installed || Platform.OS === "web") return false;
  try {
    const artwork = parsePackPayload(adapter().read(`${pack.id}.json`), pack);
    if (!artwork) return false;
    if ((await digest(canonicalPackArtwork(artwork))) !== installed.sha256) return false;
    registerDownloadedArtwork(pack.id, artwork);
    return true;
  } catch {
    return false;
  }
}

/**
 * Download, verify, and atomically install a pack (or its update). On
 * any failure the previously installed pack and index are untouched and
 * the error says what happened in plain words.
 */
export async function downloadAndInstallPack(
  pack: IconPack,
  index: InstalledIndex,
  onProgress?: (progress: PackDownloadProgress) => void,
): Promise<InstalledIndex> {
  if (Platform.OS === "web") {
    throw new IconPackError("unsupported", "Icon packs can be downloaded in the iOS and Android apps.");
  }
  assertPackQuota(index, pack);
  try {
    if (Paths.availableDiskSpace > 0 && Paths.availableDiskSpace < pack.size * 2 + 1024 * 1024) {
      throw new IconPackError("quota", "This phone is nearly out of storage, so the pack was not downloaded.");
    }
  } catch (error) {
    if (error instanceof IconPackError) throw error;
  }
  const artwork = await downloadPackArtwork(pack, { fetchText, digest, onProgress });
  const next = installPackAtomically(adapter(), pack, artwork, index, Date.now());
  registerDownloadedArtwork(pack.id, artwork);
  return next;
}

/** Delete a downloaded pack; predownloaded sets cannot be deleted. */
export function deleteInstalledPack(pack: IconPack, index: InstalledIndex): InstalledIndex {
  if (pack.predownloaded) return index;
  const next = removePackAtomically(adapter(), pack, index);
  registerDownloadedArtwork(pack.id, null);
  return next;
}

const previewCache = new Map<string, string | null>();

/**
 * The house-glyph preview for a pack that is not installed yet, fetched
 * only while the Appearance list is open and kept in memory only. Null
 * offline or on any failure; the row still names the pack and its size.
 */
export async function fetchPackPreview(pack: IconPack): Promise<string | null> {
  if (!pack.preview) return null;
  const hit = previewCache.get(pack.id);
  if (hit !== undefined) return hit;
  let preview: string | null = null;
  try {
    const text = await fetchText(pack.preview);
    preview = pack.source === "huge" ? hugeIconSvg(text) : sanitizeIconSvg(text, pack.source);
  } catch {
    preview = null;
  }
  previewCache.set(pack.id, preview);
  return preview;
}

