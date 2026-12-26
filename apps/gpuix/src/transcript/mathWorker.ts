import { createRequire } from 'node:module'
import path from 'node:path'

const SVG_LIMIT = 512 * 1024
const TEX_LIMIT = 16384

const TEX_PACKAGES = [
  'base', 'ams', 'newcommand', 'configmacros', 'amscd', 'bbox', 'boldsymbol', 'braket',
  'bussproofs', 'cancel', 'cases', 'centernot', 'color', 'colortbl', 'empheq', 'enclose',
  'extpfeil', 'gensymb', 'mathtools', 'mhchem', 'physics', 'textcomp', 'textmacros',
  'unicode', 'upgreek', 'verb',
]

type MathJaxApi = {
  tex2svg: (tex: string, options?: { display?: boolean }) => unknown
  startup: { adaptor: { innerHTML: (node: unknown) => string } }
}

let jaxPromise: Promise<MathJaxApi> | null = null

// AOT only executes code in the binary. MathJax asks for absolute filenames,
// so give the bundler literal imports for precisely the components we ship.
declare const KOKO_WINDOWS_AOT: boolean
function bundledComponent(filename: string) {
  const file = filename.replaceAll('\\', '/')
  if (file.endsWith('/input/tex-full.js')) return require('mathjax/es5/input/tex-full.js')
  if (file.endsWith('/output/svg.js')) return require('mathjax/es5/output/svg.js')
  if (file.endsWith('/output/svg/fonts/tex.js')) return require('mathjax/es5/output/svg/fonts/tex.js')
  throw Error(`Unsupported MathJax component: ${filename}`)
}

/**
 * MathJax's Node entry reads `require` and `__dirname` through `eval` and loads its TeX input, SVG
 * output and fonts from that folder at startup. A compiled Bun worker has neither global and no
 * `node_modules`. JIT packages ship the components in `<resources>/mathjax`. Windows AOT
 * supplies them from the binary, but the Node entry still needs both globals. The folder
 * comes with each request: the entry file sets `KOKO_GPUIX_RESOURCES` after start, which a compiled
 * worker's environment does not see.
 */
function preparePackagedMathJax(resources: string | undefined) {
  if (!resources) return
  const root = path.join(resources, 'mathjax')
  const scope = globalThis as { require?: unknown; __dirname?: unknown }
  scope.require = createRequire(path.join(root, 'loader.cjs'))
  scope.__dirname = root
}

async function getMathJax(resources: string | undefined): Promise<MathJaxApi> {
  if (!jaxPromise) {
    jaxPromise = (async () => {
      preparePackagedMathJax(resources)
      const mod = (await import('mathjax')) as {
        init?: (cfg: Record<string, unknown>) => Promise<MathJaxApi>
        default?: { init?: (cfg: Record<string, unknown>) => Promise<MathJaxApi> }
      }
      const init = mod.init ?? mod.default?.init
      if (!init) throw new Error('MathJax init entrypoint unavailable')
      return await init({
        loader: {
          load: ['input/tex-full', 'output/svg'],
          ...(typeof KOKO_WINDOWS_AOT !== 'undefined' && KOKO_WINDOWS_AOT ? { require: bundledComponent } : {}),
        },
        tex: {
          packages: TEX_PACKAGES,
          maxBuffer: TEX_LIMIT,
          maxMacros: 256,
          formatError: () => {
            throw new Error('TeX parse error')
          },
        },
        svg: { fontCache: 'none', scale: 1, minScale: 0.5 },
      })
    })().catch((err) => {
      jaxPromise = null
      throw err
    })
  }
  return jaxPromise
}

export async function renderMathSvg(
  tex: string,
  color: string,
  fontPx: number,
  resources?: string,
): Promise<{ ok: true; svg: string; width: number; height: number } | { ok: false }> {
  if (!tex.trim() || tex.length > TEX_LIMIT) return { ok: false }
  try {
    const MathJax = await getMathJax(resources)
    const node = MathJax.tex2svg(tex, { display: true })
    const raw = MathJax.startup.adaptor.innerHTML(node)
    if (!raw || raw.includes('data-mjx-error') || raw.includes('<merror')) return { ok: false }
    const vbMatch = /\bviewBox\s*=\s*"([^"]+)"/i.exec(raw)
    if (!vbMatch) return { ok: false }
    const box = vbMatch[1]!.trim().split(/[ ,]+/).map(Number)
    const w = Math.max(1, Math.round(((box[2] || 1000) / 1000) * fontPx))
    const h = Math.max(1, Math.round(((box[3] || 1000) / 1000) * fontPx))

    let svg = raw
      .replace(/<a\b[^>]*>/gi, '')
      .replace(/<\/a>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/\s(?:xlink:href|href)\s*=\s*"(?!#)[^"]*"/gi, '')
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replaceAll('currentColor', color)
      .replace(/^<svg\b([^>]*)>/i, (_full, attrs: string) => {
        const cleaned = attrs
          .replace(/\swidth\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
          .replace(/\sheight\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
          .replace(/\sstyle\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
        return `<svg${cleaned} width="${w}" height="${h}">`
      })

    if (svg.length > SVG_LIMIT) return { ok: false }
    return { ok: true, svg, width: w, height: h }
  } catch {
    return { ok: false }
  }
}

declare const self: Worker | undefined
if (typeof self !== 'undefined' && (typeof Bun === 'undefined' ? typeof globalThis.window === 'undefined' : !Bun.isMainThread)) {
  self.onmessage = async (event: MessageEvent<{ id: number; tex: string; color: string; fontPx: number; resources?: string }>) => {
    const { id, tex, color, fontPx, resources } = event.data
    const res = await renderMathSvg(tex, color, fontPx, resources)
    self.postMessage({ id, ...res })
  }
}
