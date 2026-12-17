// Mermaid diagrams rendered natively off the main thread in a Bun Worker using `pele`.
// Each rendered SVG resolves all CSS custom properties to concrete colors so GPUI's `resvg`
// rasterizes crisp diagrams without a WebView.
import { fileURLToPath } from 'node:url'
import { createSvgWorkerClient, type SvgFileResult } from './svgWorkerClient.ts'

export type DiagramImage = SvgFileResult

const SOURCE_LIMIT = 32 * 1024
const CACHE_ENTRIES = 64

const client = createSvgWorkerClient<{ code: string; dark: boolean }>({
  dirPrefix: 'koko-gpuix-mermaid-',
  // Compiled Bun entrypoints live in the executable, outside the installed resources folder.
  workerPath: process.env.KOKO_GPUIX_RESOURCES
    ? './src/transcript/mermaidWorker.js'
    : fileURLToPath(new URL('./mermaidWorker.ts', import.meta.url)),
  maxCache: CACHE_ENTRIES,
  buildPayload: ({ code, dark }) => ({ code, dark }),
})

/** Mermaid renders inside a Bun Worker with zero WebView requirement, so it is always available. */
export const mermaidAvailable = () => true

/** Render `code` into an SVG file, or null when invalid, oversized, or aborted. */
export function renderMermaid(code: string, dark: boolean, signal?: AbortSignal): Promise<DiagramImage | null> {
  if (!code.trim() || code.length > SOURCE_LIMIT) return Promise.resolve(null)
  const key = `${dark ? 'd' : 'l'}\0${code}`
  return client.render(key, { code, dark }, signal)
}

/** Drop cached diagram files and terminate the worker. */
export function releaseMermaid() {
  client.release()
}
