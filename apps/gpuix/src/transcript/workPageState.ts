import { readFileSync } from 'node:fs'
import wasmPath from '../../blood/viewport/viewport.wasm' with { type: 'file' }

// 0 unmounted, 1 prefetched, 2 seen. Seen pages in the outer buffer
// (3 above, 4 below) may leave on a prefetch from the opposite side.
export function pageStateFallback(y: number, height: number, top: number, bottom: number, state: number): number {
  const gap = Math.max(y - bottom, top - (y + height))
  if (gap <= 0) return 2
  const size = Math.max(480, bottom - top)
  if (state >= 2) {
    if (gap > 3 * size) return 0
    if (gap <= 0.75 * size + 96) return 2
    return y > bottom ? 4 : 3
  }
  return gap <= (state === 1 ? 3.75 : 0.75) * size ? 1 : 0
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
