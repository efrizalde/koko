// The Windows clipboard's text through user32 and kernel32 (#235), read and written in process through bun:ffi like
// `osDisplay.ts` and `systemPrefs.ts` read their settings: no PowerShell child, no cold start, no timeout. `os.ts` uses it
// when the GPUIX addon has no clipboard binding and keeps the PowerShell commands as the fallback when this module cannot
// load or the clipboard stays busy.
//
// Text goes on the clipboard as CF_UNICODETEXT (UTF-16 with a closing NUL) in GMEM_MOVEABLE memory the system takes over
// once SetClipboardData succeeds. Another program can hold the clipboard open for a moment (clipboard managers, remote
// desktop), so opening it is retried briefly before giving up.
import { dlopen, FFIType, type Pointer } from 'bun:ffi'

/** The Win32 calls the clipboard needs. Tests pass a fake; `windowsClipboard()` binds the real DLLs. */
export interface WinClipboardCalls {
  openClipboard: () => boolean
  closeClipboard: () => void
  emptyClipboard: () => boolean
  isTextAvailable: () => boolean
  /** GetClipboardData(CF_UNICODETEXT). */
  getText: () => Pointer | null
  /** RegisterClipboardFormatW("HTML Format"); 0 when registration fails. */
  registerHtmlFormat?: () => number
  /** IsClipboardFormatAvailable(format). */
  isFormatAvailable?: (format: number) => boolean
  /** GetClipboardData(format). */
  getData?: (format: number) => Pointer | null
  /** SetClipboardData(CF_UNICODETEXT, memory). */
  setText: (memory: Pointer) => boolean
  /** GlobalAlloc(GMEM_MOVEABLE, size). */
  alloc: (size: number) => Pointer | null
  free: (memory: Pointer) => void
  lock: (memory: Pointer) => Pointer | null
  unlock: (memory: Pointer) => void
  size: (memory: Pointer) => number
  /** Copy bytes into locked memory. */
  copyTo: (target: Pointer, bytes: Uint8Array) => void
  /** Copy `length` bytes out of locked memory. */
  copyFrom: (source: Pointer, length: number) => Uint8Array
  sleep: (ms: number) => void
}

/** The clipboard stayed open in another program, or Windows refused a step. `os.ts` falls back to PowerShell. */
export class WinClipboardError extends Error {
  constructor(message: string) { super(message); this.name = 'WinClipboardError' }
}

const OPEN_ATTEMPTS = 10
const OPEN_RETRY_MS = 10

function open(calls: WinClipboardCalls) {
  for (let attempt = 0; attempt < OPEN_ATTEMPTS; attempt++) {
    if (calls.openClipboard()) return
    if (attempt < OPEN_ATTEMPTS - 1) calls.sleep(OPEN_RETRY_MS)
  }
  throw new WinClipboardError('The clipboard is in use by another program.')
}

/** Put text on the clipboard. Empty text clears it, as `Set-Clipboard -Value $null` did. */
export function writeText(calls: WinClipboardCalls, text: string): void {
  open(calls)
  try {
    if (!calls.emptyClipboard()) throw new WinClipboardError('Windows refused to clear the clipboard.')
    if (text.length === 0) return
    const bytes = new Uint8Array(Buffer.from(`${text}\0`, 'utf16le'))
    const memory = calls.alloc(bytes.byteLength)
    if (!memory) throw new WinClipboardError('Windows could not allocate memory for the clipboard.')
    let owned = false
    try {
      const target = calls.lock(memory)
      if (!target) throw new WinClipboardError('Windows could not lock the clipboard memory.')
      try { calls.copyTo(target, bytes) } finally { calls.unlock(memory) }
      // On success the system owns the memory; on failure it is still ours to free.
      owned = calls.setText(memory)
      if (!owned) throw new WinClipboardError('Windows refused the clipboard text.')
    } finally {
      if (!owned) calls.free(memory)
    }
  } finally {
    calls.closeClipboard()
  }
}

/** The clipboard's text, or '' when it holds no text. */
export function readText(calls: WinClipboardCalls): string {
  open(calls)
  try {
    if (!calls.isTextAvailable()) return ''
    const memory = calls.getText()
    if (!memory) return ''
    const source = calls.lock(memory)
    if (!source) return ''
    try {
      const bytes = calls.copyFrom(source, calls.size(memory) & ~1)
      const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf16le')
      const end = text.indexOf('\0')
      return end === -1 ? text : text.slice(0, end)
    } finally {
      // The system owns clipboard memory: unlock it, never free it.
      calls.unlock(memory)
    }
  } finally {
    calls.closeClipboard()
  }
}

/**
 * The clipboard's HTML flavor (the registered "HTML Format", CF_HTML bytes),
 * or null when it holds none. The fragment inside is `os.ts`'s to extract.
 */
export function readHtml(calls: WinClipboardCalls): string | null {
  const format = calls.registerHtmlFormat?.() ?? 0
  if (!format || !calls.isFormatAvailable || !calls.getData) return null
  open(calls)
  try {
    if (!calls.isFormatAvailable(format)) return null
    const memory = calls.getData(format)
    if (!memory) return null
    const source = calls.lock(memory)
    if (!source) return null
    try {
      const bytes = calls.copyFrom(source, calls.size(memory))
      const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')
      const end = text.indexOf('\0')
      return end === -1 ? text : text.slice(0, end)
    } finally {
      calls.unlock(memory)
    }
  } finally {
    calls.closeClipboard()
  }
}

const CF_UNICODETEXT = 13
const GMEM_MOVEABLE = 0x0002

function bind(): WinClipboardCalls {
  const user32 = dlopen('user32.dll', {
    OpenClipboard: { args: [FFIType.ptr], returns: FFIType.i32 },
    CloseClipboard: { args: [], returns: FFIType.i32 },
    EmptyClipboard: { args: [], returns: FFIType.i32 },
    IsClipboardFormatAvailable: { args: [FFIType.u32], returns: FFIType.i32 },
    GetClipboardData: { args: [FFIType.u32], returns: FFIType.ptr },
    RegisterClipboardFormatW: { args: [FFIType.ptr], returns: FFIType.u32 },
    SetClipboardData: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.ptr },
  })
  const kernel32 = dlopen('kernel32.dll', {
    GlobalAlloc: { args: [FFIType.u32, FFIType.u64], returns: FFIType.ptr },
    GlobalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
    GlobalLock: { args: [FFIType.ptr], returns: FFIType.ptr },
    GlobalUnlock: { args: [FFIType.ptr], returns: FFIType.i32 },
    GlobalSize: { args: [FFIType.ptr], returns: FFIType.u64 },
    RtlMoveMemory: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.void },
  })
  const u = user32.symbols, k = kernel32.symbols
  // bun-types widens pointer returns to include bigint; at runtime they are numbers or null.
  const pointer = (value: Pointer | bigint | null): Pointer | null =>
    typeof value === 'bigint' ? (value === 0n ? null : (Number(value) as Pointer)) : value
  return {
    openClipboard: () => u.OpenClipboard(null) !== 0,
    closeClipboard: () => { u.CloseClipboard() },
    emptyClipboard: () => u.EmptyClipboard() !== 0,
    isTextAvailable: () => u.IsClipboardFormatAvailable(CF_UNICODETEXT) !== 0,
    getText: () => pointer(u.GetClipboardData(CF_UNICODETEXT)),
    registerHtmlFormat: () => u.RegisterClipboardFormatW(Buffer.from('HTML Format\0', 'utf16le')),
    isFormatAvailable: (format) => u.IsClipboardFormatAvailable(format) !== 0,
    getData: (format) => pointer(u.GetClipboardData(format)),
    setText: (memory) => u.SetClipboardData(CF_UNICODETEXT, memory) !== null,
    alloc: (size) => pointer(k.GlobalAlloc(GMEM_MOVEABLE, size)),
    free: (memory) => { k.GlobalFree(memory) },
    lock: (memory) => pointer(k.GlobalLock(memory)),
    unlock: (memory) => { k.GlobalUnlock(memory) },
    size: (memory) => Number(k.GlobalSize(memory)),
    copyTo: (target, bytes) => { k.RtlMoveMemory(target, bytes, bytes.byteLength) },
    copyFrom: (source, length) => {
      const bytes = new Uint8Array(length)
      if (length > 0) k.RtlMoveMemory(bytes, source, length)
      return bytes
    },
    sleep: (ms) => Bun.sleepSync(ms),
  }
}

let bound: WinClipboardCalls | null | undefined
/** The real Win32 clipboard, or null off Windows or when the DLLs cannot be bound. Bound once, on first use. */
export function windowsClipboard(platform: NodeJS.Platform = process.platform): WinClipboardCalls | null {
  if (platform !== 'win32') return null
  if (bound !== undefined) return bound
  try { bound = bind() } catch { bound = null }
  return bound
}
