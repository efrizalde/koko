// Downloaded icon packs on this computer: files in the data directory
// (one JSON per pack plus a small index), fetched glyph by glyph from
// the pinned source package, sanitized and hash-verified in
// iconPacks.ts, and installed atomically so a failed or corrupt
// download keeps the current set. Only the active pack is parsed into
// memory; the index alone drives the Appearance list, and each installed
// pack's house preview rides in the index so previews work offline.
import { createHash } from 'node:crypto'
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { activeEnvironment } from '../shell/environment.ts'
import { writeAllowed } from '../shell/persist.ts'
import {
  EMPTY_INSTALLED_INDEX, IconPackError, assertPackQuota, canonicalPackArtwork,
  downloadPackArtwork, getInstalledIndex, hugeIconSvg, iconPack,
  installPackAtomically, parseInstalledIndex, parsePackPayload,
  registerDownloadedArtwork, registerInstalledIndex, removePackAtomically,
  sanitizeIconSvg, type IconPack, type InstalledIndex,
  type PackDownloadProgress, type PackStorageAdapter,
} from './iconPacks.ts'

const DIR = 'icon-packs'

function packDir(): string {
  return path.join(activeEnvironment().dataDir, DIR)
}

function adapter(): PackStorageAdapter {
  const dir = packDir()
  mkdirSync(dir, { recursive: true })
  const file = (name: string) => path.join(dir, name)
  return {
    read: name => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : null),
    write: (name, text) => writeFileSync(file(name), text),
    copy: (from, to) => copyFileSync(file(from), file(to)),
    move: (from, to) => renameSync(file(from), file(to)),
    remove: name => rmSync(file(name), { force: true }),
    exists: name => existsSync(file(name)),
  }
}

let indexLoaded = false

/** The installed-pack index; stray staging files from a killed install go. */
export function loadInstalledIndex(): InstalledIndex {
  try {
    const dir = packDir()
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        if (/\.(tmp|bak)\.json$/.test(name)) rmSync(path.join(dir, name), { force: true })
      }
    }
    const index = parseInstalledIndex(adapter().read('index.json'))
    registerInstalledIndex(index)
    indexLoaded = true
    return index
  } catch {
    registerInstalledIndex(EMPTY_INSTALLED_INDEX)
    indexLoaded = true
    return EMPTY_INSTALLED_INDEX
  }
}

const digest = async (text: string) => createHash('sha256').update(text).digest('hex')
const digestSync = (text: string) => createHash('sha256').update(text).digest('hex')

async function fetchText(url: string): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.text()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Load an installed pack into memory as the active set. The payload is
 * re-sanitized and its hash checked against the index, so a corrupt
 * file draws Anime instead of broken glyphs. Returns whether it loaded.
 */
export function loadInstalledPack(pack: IconPack, index: InstalledIndex): boolean {
  const installed = index.packs[pack.id]
  if (!installed) return false
  try {
    const artwork = parsePackPayload(adapter().read(`${pack.id}.json`), pack)
    if (!artwork) return false
    if (digestSync(canonicalPackArtwork(artwork)) !== installed.sha256) return false
    registerDownloadedArtwork(pack.id, artwork)
    return true
  } catch {
    return false
  }
}

let ensured = false

/**
 * Startup: read the index and, when the saved set is a downloaded pack,
 * parse it into memory before icons draw. Called once from the theme
 * provider; later calls are no-ops. A pack that fails to load leaves
 * the Anime fallback drawing, never blank glyphs.
 */
export function ensureActivePackLoaded(savedSet: string) {
  if (ensured) return
  ensured = true
  const index = indexLoaded ? getInstalledIndex() : loadInstalledIndex()
  const pack = iconPack(savedSet)
  if (pack && !pack.predownloaded) loadInstalledPack(pack, index)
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
) {
  if (!writeAllowed(packDir())) {
    throw new IconPackError('unsupported', 'Icon packs cannot be downloaded in this run.')
  }
  assertPackQuota(index, pack)
  const artwork = await downloadPackArtwork(pack, { fetchText, digest, onProgress })
  // Other downloads or deletions may have completed while we fetched.
  const latest = getInstalledIndex()
  assertPackQuota(latest, pack)
  const next = installPackAtomically(adapter(), pack, artwork, latest, Date.now())
  registerInstalledIndex(next)
  return { index: next, artwork }
}

/** Delete a downloaded pack; predownloaded sets cannot be deleted. */
export function deleteInstalledPack(pack: IconPack, index: InstalledIndex): InstalledIndex {
  if (pack.predownloaded) return index
  const next = removePackAtomically(adapter(), pack, index)
  registerInstalledIndex(next)
  registerDownloadedArtwork(pack.id, null)
  return next
}

const previewCache = new Map<string, string | null>()

/**
 * The house-glyph preview for a pack that is not installed yet, fetched
 * only while the Appearance list is open and kept in memory only. Null
 * offline or on any failure; the row still names the pack and its size.
 */
export async function fetchPackPreview(pack: IconPack): Promise<string | null> {
  if (!pack.preview) return null
  const hit = previewCache.get(pack.id)
  if (hit !== undefined) return hit
  let preview: string | null = null
  try {
    const text = await fetchText(pack.preview)
    preview = pack.source === 'huge' ? hugeIconSvg(text) : sanitizeIconSvg(text, pack.source)
  } catch {
    preview = null
  }
  previewCache.set(pack.id, preview)
  return preview
}
