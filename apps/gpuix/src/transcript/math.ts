// Display math formulas rendered in a headless MathJax Bun Worker (`mathWorker.ts`).
// Outputs standalone SVG files with explicit pixel dimensions and concrete theme colors
// for GPUI's native `resvg` renderer, requiring no WebView.
import { fileURLToPath } from 'node:url'
import { DISPLAY_TEX_LIMIT } from './mathText.ts'
import { createSvgWorkerClient, type SvgFileResult } from './svgWorkerClient.ts'

export type FormulaImage = SvgFileResult

const CACHE_ENTRIES = 128

const client = createSvgWorkerClient<{ tex: string; color: string; fontPx: number }>({
  dirPrefix: 'koko-gpuix-math-',
  // Compiled Bun entrypoints live in the executable, outside the installed resources folder.
  workerPath: process.env.KOKO_GPUIX_RESOURCES
    ? './src/transcript/mathWorker.js'
    : fileURLToPath(new URL('./mathWorker.ts', import.meta.url)),
  maxCache: CACHE_ENTRIES,
  // The packaged worker loads MathJax from the install's resources (`mathWorker.ts`).
  buildPayload: ({ tex, color, fontPx }) => ({ tex, color, fontPx, resources: process.env.KOKO_GPUIX_RESOURCES }),
})

/** Headless MathJax runs inside a Bun Worker with zero WebView requirement. */
export const mathAvailable = () => true

/** A concrete color the SVG renderer can use: the theme's resolved text color, or a per-variant stand-in. */
export function formulaColor(text: string, dark: boolean): string {
  return /^#[0-9a-f]{3,8}$/i.test(text) || /^rgba?\([\d\s.,%]+\)$/i.test(text) ? text : dark ? '#ededf0' : '#27272a'
}

/** Render `tex` into an SVG file, or null when invalid, oversized, or aborted. */
export function renderMath(tex: string, color: string, fontPx: number, signal?: AbortSignal): Promise<FormulaImage | null> {
  if (!tex.trim() || tex.length > DISPLAY_TEX_LIMIT) return Promise.resolve(null)
  const key = `${fontPx}\0${color}\0${tex}`
  return client.render(key, { tex, color, fontPx }, signal)
}

/** Drop cached formula files and terminate the worker. */
export function releaseMath() {
  client.release()
}
