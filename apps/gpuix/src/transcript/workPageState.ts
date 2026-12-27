import { readFileSync } from 'node:fs'
import wasmPath from '../../blood/viewport/viewport.wasm' with { type: 'file' }

// 0 new, 1 prefetched, 2 seen, 3 above and 4 below the retention buffer.
// A released page is -1 until it travels over three screens away (-2).
export function pageStateFallback(y: number, height: number, top: number, bottom: number, state: number, compact: number): number {
  const gap = Math.max(y - bottom, top - (y + height))
  if (gap <= 0) return 2
  const size = Math.max(480, bottom - top)
  if (state === 0) return gap <= size * 0.75 ? 1 : 0
  if (state === 1) return gap <= size * 3.75 ? 1 : 0
  if (gap > size * 3) return -2
  const lead = compact ? Math.max(100, size / 8) : size * 0.75
  if (state < 0) return gap <= lead ? 1 : state
  if (gap <= lead + 96) return 2
  return y > bottom ? 4 : 3
}

type PageState = typeof pageStateFallback
let decide: PageState | undefined

// Load only when a long work run first reports bounds.
export function workPageState(...args: Parameters<PageState>): number {
  if (!decide) {
    try {
      const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasmPath)))
      decide = wasm.exports.koko_work_page as PageState
    } catch {
      decide = pageStateFallback
    }
  }
  return decide(...args)
}
