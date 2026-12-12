// Sanitized SVG fences as image files (`svgFence.ts`): the native SVG renderer draws a file
// inertly, the same way it draws Mermaid's output, so a picture needs no web view and no script
// ever runs. Results are cached by content, a few at a time, and dropped with the process.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { renderSvgFence, type SvgFenceResult, type SvgPicture } from '../../../../packages/koko-client/src/svgFence.ts'

export interface SvgImage extends SvgPicture { path: string }

const dir = path.join(tmpdir(), `koko-gpuix-svg-${process.pid}`)
const cache = new Map<string, SvgImage | null>()

function remember(key: string, image: SvgImage | null) {
  cache.delete(key); cache.set(key, image)
  while (cache.size > 8) { const [old, value] = cache.entries().next().value!; cache.delete(old); if (value) rmSync(value.path, { force: true }) }
}

/** The fence's picture as a file, or the reason it stays source. `ink` colors currentColor artwork. */
export function svgImage(code: string, dark: boolean, ink: string): { result: SvgFenceResult; image: SvgImage | null } {
  const key = `${dark}\0${ink}\0${code}`
  const hit = cache.get(key)
  if (hit !== undefined) {
    cache.delete(key); cache.set(key, hit)
    if (!hit) return { result: renderSvgFence(code, dark, ink), image: null }
    if (existsSync(hit.path)) return { result: { kind: 'picture', picture: hit }, image: hit }
    cache.delete(key)
  }
  const result = renderSvgFence(code, dark, ink)
  if (result.kind !== 'picture') { remember(key, null); return { result, image: null } }
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${createHash('sha1').update(key).digest('hex').slice(0, 16)}.svg`)
  writeFileSync(file, result.picture.svg)
  const image = { ...result.picture, path: file }
  remember(key, image)
  return { result, image }
}

process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* Best effort. */ } })
