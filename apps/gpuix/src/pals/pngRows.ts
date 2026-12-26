import { readFileSync } from 'node:fs'
import wasmPath from '../../blood/png.wasm' with { type: 'file' }

type PngExports = {
  memory: WebAssembly.Memory
  __wasm_call_ctors(): void
  blood_alloc(bytes: number, alignment: number): number
  koko_png_rows(address: number, bytes: number, stride: number, channels: number): number
}

// Keep the compiled code. Each upload gets fresh memory, released with the instance.
const batchBytes = 256 * 1024
let compiled: WebAssembly.Module | undefined

/** Consume each batch before the next one reuses its memory. Raw stays intact for fallback. */
export function unfilterRows(raw: Uint8Array, stride: number, channels: number, height: number,
  consume: (pixels: Uint8Array, firstRow: number, rowCount: number) => void): boolean {
  const rows = Math.floor((batchBytes - stride) / (stride + 1))
  if (rows < 1 || stride <= 0 || (channels !== 3 && channels !== 4) || stride % channels || raw.length < (stride + 1) * height) return false
  try {
    compiled ??= new WebAssembly.Module(readFileSync(wasmPath))
    const wasm = new WebAssembly.Instance(compiled).exports as unknown as PngExports
    wasm.__wasm_call_ctors()
    const base = wasm.blood_alloc(batchBytes, 16)
    if (!base) return false
    const data = new Uint8Array(wasm.memory.buffer, base, batchBytes)
    data.fill(0, 0, stride)
    for (let y = 0; y < height; y += rows) {
      const count = Math.min(rows, height - y)
      const start = y * (stride + 1)
      const bytes = count * (stride + 1)
      data.set(raw.subarray(start, start + bytes), stride)
      if (wasm.koko_png_rows(base, stride + bytes, stride, channels) !== 1) return false
      consume(data.subarray(stride, (count + 1) * stride), y, count)
      // The next batch needs the last decoded scanline as its previous row.
      data.copyWithin(0, count * stride, (count + 1) * stride)
    }
    return true
  } catch {
    return false
  }
}
