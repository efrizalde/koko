// Images reach the native <img> as files sized for their slot. A `data:` URL was
// copied into JS strings, the native image cache key and every prop update, and
// every source decoded at full size: a 2880×1800 screenshot is 20 MB of pixels
// for a 280 pt reply image, and a reply that streams several of them re-decoded
// them as the image cache churned (`perf/memlog/README.md`). Each source is
// written once per content (`data:` URLs and fetched bytes) or used in place
// (local files), plus a filtered copy at most twice its slot wide (ImageIO on macOS, the bundled CLI elsewhere); the
// viewer and image tabs read the original. The folder is pruned to CACHE_BYTES at
// launch, oldest first.
//
// The folder can disappear while the app runs (a disk cleanup, ADE-122): a write
// that finds it gone makes it again and tries once more, and bytes that still
// cannot be written there go to this process's own folder in the OS temp dir
// (made with mkdtemp, removed on exit), so a fetched image still shows.
import { bundledCommand } from '../shell/daemon.ts'
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync, unlinkSync, utimesSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { useEffect, useMemo, useState } from 'react'
import { imageSource } from '../../../../packages/koko-client/src/responseImages.ts'
import { gpuixCacheDir } from '../platform/os.ts'

const CACHE_BYTES = 256 * 1024 * 1024
const MEMORY_ENTRIES = 512
/** Conversion processes at a time. */
const CONVERSIONS = 2
const ENABLED = process.env.KOKO_IMAGE_FILES !== '0'
const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/svg+xml': 'svg' }

/** The media type a local image file carries, by extension; anything unlisted is written as PNG. */
export const localImageMediaType = (file: string): string => /\.(?:jpe?g|jfif)$/i.test(file)
  ? 'image/jpeg'
  : /\.gif$/i.test(file)
    ? 'image/gif'
    : /\.webp$/i.test(file)
      ? 'image/webp'
      : /\.avif$/i.test(file)
        ? 'image/avif'
        : 'image/png'

/** Returns `true` when leading WebP bytes indicate an animated WebP container (`VP8X` animation flag or `ANIM` chunk). */
export function isAnimatedWebpBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 21) return false
  if (bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46) return false
  if (bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) return false
  // Extended WebP header (`VP8X`) puts the animation bit (0x02) at byte 20.
  if (bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x58) {
    if ((bytes[20]! & 0x02) !== 0) return true
  }
  for (let i = 12; i + 4 <= Math.min(bytes.length, 64); i++) {
    if (bytes[i] === 0x41 && bytes[i + 1] === 0x4e && bytes[i + 2] === 0x49 && bytes[i + 3] === 0x4d) return true
  }
  return false
}

function isAnimatedWebpFile(file: string): boolean {
  try {
    const fd = openSync(file, 'r')
    try {
      const header = new Uint8Array(64)
      const n = readSync(fd, header, 0, header.length, 0)
      return isAnimatedWebpBytes(header.subarray(0, n))
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

let folder: string | null = null
/** The `KOKO_CLIENT_CONFIG_DIR` `folder` was found for: tests that run in one process each give it their own folder. */
let folderFor: string | undefined
function cacheFolder() {
  if (folder && folderFor === process.env.KOKO_CLIENT_CONFIG_DIR) return folder
  folderFor = process.env.KOKO_CLIENT_CONFIG_DIR
  folder = gpuixCacheDir('image-cache', 'images')
  mkdirSync(folder, { recursive: true })
  prune(folder)
  return folder
}

/** The cache folder, made again when something deleted it since. */
function ensureCacheFolder(): string {
  const dir = cacheFolder()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'

/** Run a write into the cache folder; when the folder is gone, make it again and run it once more. */
async function intoCache<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write()
  } catch (error) {
    if (!missing(error)) throw error
    await mkdir(cacheFolder(), { recursive: true })
    return await write()
  }
}

/** This process's own folders in the OS temp dir, removed when it exits. */
const tempFolders: string[] = []
/** A folder in the OS temp dir for when the cache folder cannot be written. `mkdtemp` makes it, so its name cannot be
 *  guessed and no other user's file or link can be waiting there in the shared temp dir; one deleted since is made anew
 *  the same way, never again at a known path. Removed on exit. */
export function tempImageFolder(): string {
  const current = tempFolders.at(-1)
  if (current && existsSync(current)) return current
  const folder = mkdtempSync(path.join(tmpdir(), 'koko-gpuix-images-'))
  if (!tempFolders.length) process.once('exit', () => { for (const dir of tempFolders) try { rmSync(dir, { recursive: true, force: true }) } catch { /* Left for the OS to clear. */ } })
  tempFolders.push(folder)
  return folder
}

/** Where fetched bytes go when the cache folder cannot be written at all: still a file (never a `data:` URL). */
async function fallbackFile(name: string, bytes: Uint8Array): Promise<string> {
  const file = path.join(tempImageFolder(), name)
  if (!existsSync(file)) {
    const temp = `${file}.${++writes}.tmp`
    await writeFile(temp, bytes)
    await rename(temp, file)
  }
  return file
}

/** Oldest first until the folder fits CACHE_BYTES; a used file is touched, so it counts as new. */
function prune(dir: string) {
  try {
    const files = readdirSync(dir).map(name => { const file = path.join(dir, name); const stat = statSync(file); return { file, size: stat.size, at: stat.mtimeMs } })
    let total = files.reduce((sum, f) => sum + f.size, 0)
    for (const f of files.sort((a, b) => a.at - b.at)) {
      if (total <= CACHE_BYTES) break
      try { unlinkSync(f.file); total -= f.size } catch { /* In use or gone. */ }
    }
  } catch { /* An unreadable cache folder only costs disk space. */ }
}

/** A file in the image cache for the native layer to write (a live visual's frame); pruned with the rest. The folder
 *  exists when this returns, even if something deleted it since launch. */
export function imageCachePath(name: string): string {
  try { return path.join(ensureCacheFolder(), name) } catch { return path.join(tempImageFolder(), name) }
}

const hex = (value: string | Uint8Array) => Bun.hash(value).toString(16).padStart(16, '0')
const touch = (file: string) => { try { const now = new Date(); utimesSync(file, now, now) } catch { /* Pruned later. */ } }

let writes = 0
/** Fetched image bytes as a cached file; returns its path. */
export async function storeImageBytes(bytes: Uint8Array, media: string): Promise<string> {
  const name = `${hex(bytes)}.${EXTENSIONS[media] ?? 'img'}`
  let file: string
  try { file = path.join(cacheFolder(), name) } catch { return fallbackFile(name, bytes) }
  if (existsSync(file)) { touch(file); return file }
  try {
    // Renamed into place, so a reader never sees a partial file. A temp file the folder lost with it is written again.
    await intoCache(async () => {
      const temp = `${file}.${process.pid}.${++writes}.tmp`
      await writeFile(temp, bytes)
      await rename(temp, file)
    })
    return file
  } catch {
    // An unwritable cache folder still shows the image.
    return fallbackFile(name, bytes)
  }
}

let running = 0
const waiting: (() => void)[] = []
async function convert(input: string, output: string, width: number, jpeg: boolean) {
  // macOS uses ImageIO; Windows/Linux use the bundled CLI's filtered decoder.
  const helper = process.platform === 'darwin' ? null : bundledCommand('koko')
  if (running >= CONVERSIONS) await new Promise<void>(resolve => waiting.push(resolve))
  running++
  try {
    const once = async () => {
      // `sips` cannot make the folder it writes into: one deleted since launch is made again first.
      ensureCacheFolder()
      const temp = `${output}.${process.pid}.${++writes}.tmp`
      const ok = await new Promise<boolean>(resolve => {
        const child = helper
          ? spawn(helper, ['image-preview', input, temp, '--width', String(width)], { stdio: 'ignore', windowsHide: true })
          : spawn('/usr/bin/sips', ['--resampleWidth', String(width), '-s', 'format', jpeg ? 'jpeg' : 'png', input, '--out', temp], { stdio: 'ignore' })
        child.on('error', () => resolve(false))
        child.on('exit', code => resolve(code === 0))
      })
      if (ok) await rename(temp, output)
      else try { unlinkSync(temp) } catch { /* Never written. */ }
      return ok
    }
    // The narrow copy is optional: when it cannot be made, callers show the original.
    return await intoCache(once).catch(() => false)
  } finally {
    running--
    waiting.shift()?.()
  }
}

export type ImageFiles = { inline: string; full: string }
const imageKey = (source: string, maxPx: number) => `${maxPx}:${source.length > 4096 ? hex(source) : source}`
const memory = new Map<string, Promise<ImageFiles | null>>()
/** Settled `memory` entries, so a row remounted by the virtual list paints its image on its first frame. */
const settled = new Map<string, ImageFiles | null>()

/** The original and a copy at most `maxPx` wide, as files. `null` when the source is not a readable image file or
 *  `data:` URL (callers keep the source as it was). `width`: the source's pixel width, when known. */
export function imageFiles(source: string, maxPx: number, width: number | null, key = imageKey(source, maxPx)): Promise<ImageFiles | null> {
  let pending = memory.get(key)
  if (pending) { memory.delete(key); memory.set(key, pending); return pending }
  pending = prepare(source, maxPx, width).catch(() => null)
  pending.then(files => { if (memory.has(key)) settled.set(key, files) })
  memory.set(key, pending)
  while (memory.size > MEMORY_ENTRIES) { const oldest = memory.keys().next().value!; memory.delete(oldest); settled.delete(oldest) }
  return pending
}

async function prepare(source: string, maxPx: number, width: number | null): Promise<ImageFiles | null> {
  if (!ENABLED) return null
  const target = imageSource(source)
  if (!target || target.kind === 'remote') return null
  let full: string, id: string, media: string, animated = false
  if (target.kind === 'inline') {
    const comma = target.value.indexOf(',')
    media = target.value.slice(5, target.value.indexOf(';')).toLowerCase().replace(/^image\/jpg$/, 'image/jpeg')
    const raw = Buffer.from(target.value.slice(comma + 1), 'base64')
    animated = media === 'image/gif' || (media === 'image/webp' && isAnimatedWebpBytes(raw))
    full = await storeImageBytes(raw, media)
    id = path.basename(full).replace(/\.\w+$/, '')
  } else {
    if (!path.isAbsolute(target.value)) return null
    const stat = statSync(target.value)
    full = target.value
    id = hex(`${full}:${stat.size}:${stat.mtimeMs}`)
    media = localImageMediaType(full)
    animated = media === 'image/gif' || (media === 'image/webp' && isAnimatedWebpFile(full))
  }
  // Small enough already, animated (GIF/animated WebP keep their frames), or AVIF (leave original intact).
  if (animated || media === 'image/avif' || (width != null && width <= maxPx)) return { inline: full, full }
  const jpeg = process.platform === 'darwin' && media === 'image/jpeg'
  const inline = path.join(cacheFolder(), `${id}-w${maxPx}.${jpeg ? 'jpg' : 'png'}`)
  if (existsSync(inline)) { touch(inline); return { inline, full } }
  return await convert(full, inline, maxPx, jpeg) ? { inline, full } : { inline: full, full }
}

/** `imageFiles` for a component: `null` while the files are prepared, then the files, or the source as it was. */
export function useImageFiles(source: string | null, maxPx: number, width: number | null): ImageFiles | null {
  const key = useMemo(() => source ? imageKey(source, maxPx) : '', [source, maxPx])
  const known = (files: ImageFiles | null | undefined) => files === undefined ? null : files ?? (source ? { inline: source, full: source } : null)
  const [state, setState] = useState<{ key: string; files: ImageFiles | null }>(() => ({ key, files: known(settled.get(key)) }))
  useEffect(() => {
    if (!source) return
    if (settled.has(key)) { setState(s => s.key === key ? s : { key, files: known(settled.get(key)) }); return }
    let alive = true
    void imageFiles(source, maxPx, width, key).then(files => { if (alive) setState({ key, files: files ?? { inline: source, full: source } }) })
    return () => { alive = false }
    // `key` is `source` (hashed when long) and `maxPx`.
  }, [key])
  return state.key === key ? state.files : known(settled.get(key))
}
