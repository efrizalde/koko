// Managed local wallpaper assets stored under `gpuixConfigDir()/backgrounds/`.
// Originals are copied with a content hash so moving or deleting the source file
// never breaks the user's background, and disk usage stays bounded by quota.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { gpuixConfigDir } from '../platform/os.ts'

export const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.svg'])
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024
export const BACKGROUND_QUOTA_BYTES = 100 * 1024 * 1024

export interface SavedBackgroundImage {
  path: string
  label: string
  bytes: number
}

export function backgroundsDir(): string {
  return path.join(gpuixConfigDir(), 'backgrounds')
}

function isInsideBackgroundsDir(targetPath: string): boolean {
  const root = path.resolve(backgroundsDir())
  const resolved = path.resolve(targetPath)
  const rel = path.relative(root, resolved)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export function listSavedBackgroundImages(): SavedBackgroundImage[] {
  const dir = backgroundsDir()
  if (!existsSync(dir)) return []
  const items: SavedBackgroundImage[] = []
  try {
    for (const name of readdirSync(dir)) {
      const ext = path.extname(name).toLowerCase()
      if (!ALLOWED_IMAGE_EXTS.has(ext)) continue
      const full = path.join(dir, name)
      try {
        const st = statSync(full)
        if (!st.isFile()) continue
        items.push({ path: full, label: name, bytes: st.size })
      } catch {
        // Skip unreadable entries.
      }
    }
  } catch {
    return []
  }
  return items.sort((a, b) => a.label.localeCompare(b.label))
}

export function savedBackgroundBytes(): number {
  return listSavedBackgroundImages().reduce((sum, item) => sum + item.bytes, 0)
}

export function importBackgroundImage(sourcePath: string): SavedBackgroundImage {
  const ext = path.extname(sourcePath).toLowerCase()
  if (!ALLOWED_IMAGE_EXTS.has(ext)) {
    throw new Error('Choose a PNG, JPEG, WebP, BMP, or SVG image.')
  }
  let st
  try {
    st = statSync(sourcePath)
  } catch {
    throw new Error('Could not read the selected image file.')
  }
  if (!st.isFile()) throw new Error('Select an image file, not a folder.')
  if (st.size <= 0) throw new Error('The selected image file is empty.')
  if (st.size > MAX_IMAGE_BYTES) {
    throw new Error('Choose an image smaller than 25 MB.')
  }

  const dir = backgroundsDir()
  mkdirSync(dir, { recursive: true })

  // Content-hash the source file so picking the same image twice reuses one copy.
  const hash = createHash('sha1')
  hash.update(readFileSync(sourcePath))
  const fileName = `${hash.digest('hex').slice(0, 12)}${ext}`
  const destPath = path.join(dir, fileName)

  if (!existsSync(destPath)) {
    const used = savedBackgroundBytes()
    if (used + st.size > BACKGROUND_QUOTA_BYTES) {
      throw new Error('Background storage is full (100 MB limit). Remove a saved image first.')
    }
    const tmpPath = `${destPath}.tmp-${process.pid}`
    copyFileSync(sourcePath, tmpPath)
    renameSync(tmpPath, destPath)
  }

  return {
    path: destPath,
    label: path.basename(sourcePath),
    bytes: st.size,
  }
}

export function deleteSavedBackgroundImage(filePath: string): boolean {
  if (!isInsideBackgroundsDir(filePath)) return false
  try {
    if (!existsSync(filePath)) return false
    rmSync(filePath, { force: true })
    return true
  } catch {
    return false
  }
}
