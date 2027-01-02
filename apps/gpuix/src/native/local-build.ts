// Use the Koko-patched GPUIX native module (apps/gpuix/native) when it has
// been built. Imported first by main.tsx: @gpuix/native reads this variable when
// it loads. An explicit NAPI_RS_NATIVE_LIBRARY_PATH selects another local build;
// KOKO_GPUIX_NATIVE=npm disables the default override (and the island helpers).
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { UNIVERSAL_PROPS } from '@gpuix/native/host'
import { fileURLToPath } from 'node:url'

/**
 * napi-rs's name for this machine's addon: `darwin-arm64` on Apple Silicon,
 * `darwin-x64` on Intel, `linux-x64-gnu` and `win32-x64-msvc` for the ADE-52 port.
 */
export const NATIVE_ARCH =
  process.platform === 'linux' ? `linux-${process.arch}-gnu` : process.platform === 'win32' ? `win32-${process.arch}-msvc` : `darwin-${process.arch}`
const built = fileURLToPath(new URL(`../../native/build/gpuix-native.${NATIVE_ARCH}.node`, import.meta.url))

export const PATCHED_NATIVE =
  (process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32') &&
  (process.arch === 'arm64' || process.arch === 'x64') &&
  process.env.KOKO_GPUIX_NATIVE !== 'npm' &&
  existsSync(process.env.NAPI_RS_NATIVE_LIBRARY_PATH ?? built)

if (PATCHED_NATIVE && !process.env.NAPI_RS_NATIVE_LIBRARY_PATH) process.env.NAPI_RS_NATIVE_LIBRARY_PATH = built

interface Capabilities {
  edgeFade?: boolean
  interceptChords?: boolean
  backdrop?: boolean
  markdownStream?: boolean
  extendedAria?: boolean
  windowMaterials?: unknown
  desktopMaterial?: { translucent?: boolean; blur?: boolean }
}
/** `kokoCapabilities()` of the addon this process loads, read once; the stock addon has none. */
const CAPABILITIES: Capabilities = PATCHED_NATIVE ? (() => {
  try {
    const addon = createRequire(import.meta.url)(process.env.NAPI_RS_NATIVE_LIBRARY_PATH!) as { kokoCapabilities?: () => Capabilities }
    return addon.kokoCapabilities?.() ?? {}
  } catch { return {} }
})() : {}
/** Native `edgeFade` (an alpha ramp toward an element's edges, `src/native/backdrop.ts`); patched builds without it report false. */
export const EDGE_FADE: boolean = CAPABILITIES.edgeFade === true
/** Native `<markdown stream>` prop + blink timer support (separates stream animation from `theme`). */
export const MARKDOWN_STREAM: boolean = CAPABILITIES.markdownStream === true
/** Extended `aria-*` forwarding on built-in `div`/`text` elements. */
export const EXTENDED_ARIA: boolean = CAPABILITIES.extendedAria === true
/**
 * `interceptKeys` entries may name a chord (`'mod+c'`): only that chord waits on JS, and the plain letter types natively.
 * Without it an entry is a bare key name matched with any modifiers, so `chordKeys` falls back to the bare names.
 */
export const INTERCEPT_CHORDS: boolean = CAPABILITIES.interceptChords === true
/** The `interceptKeys` entries for these chords: as written where the addon matches chords, else their bare key names. */
export const chordKeys = (chords: readonly string[], supported = INTERCEPT_CHORDS): string[] =>
  supported ? [...chords] : [...new Set(chords.map(chord => chord === '+' || !chord.includes('+') ? chord : chord.endsWith('++') ? '+' : chord.slice(chord.lastIndexOf('+') + 1)))]
/**
 * The scene `backdrop` filter blurs on this OS's renderer: Metal in every patched macOS build, wgpu (Linux) and Direct3D 11
 * (Windows) in builds that report it (WP9). Without it a `backdrop` prop draws nothing and only the fill above it shows, so
 * frosted surfaces take their dense fills instead (`platform/glass.ts`, `platform/material.ts`).
 */
export const BACKDROP_BLUR: boolean = PATCHED_NATIVE && (process.platform === 'darwin' || CAPABILITIES.backdrop === true)
/** Window backgrounds the addon takes beyond opaque/blurred/transparent: `mica`, `mica-alt`, `acrylic` on Windows (WP9). */
export const WINDOW_MATERIALS: readonly string[] = Array.isArray(CAPABILITIES.windowMaterials) ? CAPABILITIES.windowMaterials.filter((m): m is string => typeof m === 'string') : []
// The reconciler forwards only listed props from built-in elements; the pinned JS patch predates these native props.
if (PATCHED_NATIVE) (UNIVERSAL_PROPS as Set<string>).add('clipWorkPage')
if (EDGE_FADE) (UNIVERSAL_PROPS as Set<string>).add('edgeFade')
if (EXTENDED_ARIA) {
  for (const prop of [
    'aria-checked',
    'aria-disabled',
    'aria-pressed',
    'aria-invalid',
    'aria-valuetext',
    'aria-valuemin',
    'aria-valuemax',
    'aria-valuenow',
    'aria-keyshortcuts',
    'aria-orientation',
    'aria-posinset',
    'aria-setsize',
    'aria-rowindex',
    'aria-colindex',
    'aria-rowcount',
    'aria-colcount',
    'aria-placeholder',
  ]) {
    (UNIVERSAL_PROPS as Set<string>).add(prop)
  }
}

export const LINUX_DESKTOP_MATERIAL = { translucent: CAPABILITIES.desktopMaterial?.translucent === true, blur: CAPABILITIES.desktopMaterial?.blur === true }
