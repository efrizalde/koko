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

async function getMathJax(): Promise<MathJaxApi> {
  if (!jaxPromise) {
    jaxPromise = (async () => {
      const mod = (await import('mathjax')) as {
        init?: (cfg: Record<string, unknown>) => Promise<MathJaxApi>
        default?: { init?: (cfg: Record<string, unknown>) => Promise<MathJaxApi> }
      }
      const init = mod.init ?? mod.default?.init
      if (!init) throw new Error('MathJax init entrypoint unavailable')
      return await init({
        loader: { load: ['input/tex-full', 'output/svg'] },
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
): Promise<{ ok: true; svg: string; width: number; height: number } | { ok: false }> {
  if (!tex.trim() || tex.length > TEX_LIMIT) return { ok: false }
  try {
    const MathJax = await getMathJax()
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
  self.onmessage = async (event: MessageEvent<{ id: number; tex: string; color: string; fontPx: number }>) => {
    const { id, tex, color, fontPx } = event.data
    const res = await renderMathSvg(tex, color, fontPx)
    self.postMessage({ id, ...res })
  }
}
