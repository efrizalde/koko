import { readFileSync } from 'node:fs'
import wasmPath from '../../blood/transcript/transcript.wasm' with { type: 'file' }

interface TranscriptExports {
  memory: WebAssembly.Memory
  __wasm_call_ctors(): void
  blood_alloc(bytes: number, alignment: number): number
  identity(text: number, length: number): number
  find_ascii(text: number, length: number, query: number, size: number, occurrence: number): number
}

// One synchronous scratch buffer per JS context. Keep both the copy cost
// and retained memory bounded, even if a tool prints megabytes of output.
const capacity = 256 * 1024
function load() {
  const module = new WebAssembly.Module(readFileSync(wasmPath))
  const wasm = new WebAssembly.Instance(module).exports as unknown as TranscriptExports
  wasm.__wasm_call_ctors()
  const base = wasm.blood_alloc(capacity * 2, 16)
  if (!base) return null
  return { wasm, base, buffer: Buffer.from(wasm.memory.buffer, base, capacity * 2) }
}
let instance: ReturnType<typeof load> | undefined

/** No host imports or callbacks. Offsets use the same UTF-16 units as JS slices. */
function scan(text: string, query: string, occurrence: number): number | undefined {
  const size = text.length + query.length
  if (text.length < 8192 || size > capacity || instance === null) return
  try {
    if (instance === undefined) instance = load()
    if (!instance) return
    const { wasm, base, buffer } = instance
    if (buffer.write(text, 'utf16le') !== text.length * 2) return
    if (!query) return wasm.identity(base, text.length) >>> 0
    if (buffer.write(query, text.length * 2, 'utf16le') !== query.length * 2) return
    const at = wasm.find_ascii(base, text.length, base + text.length * 2, query.length, occurrence)
    return at === -2 ? undefined : at
  } catch {
    instance = null
  } finally {
    instance?.buffer.fill(0, 0, size * 2)
  }
}

export function bloodMatch(text: string, query: string, occurrence: number): number | undefined {
  if (!query || query.length > 32 || /[^\x00-\x7f]/.test(query) || occurrence >>> 0 !== occurrence) return
  return scan(text, query.toLowerCase(), occurrence)
}

export function bloodIdentity(text: string): number | undefined {
  return scan(text, '', 0)
}
