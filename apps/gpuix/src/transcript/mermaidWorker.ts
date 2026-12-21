import { render } from 'pele'

const SVG_LIMIT = 512 * 1024

const THEME_TOKENS: Record<'dark' | 'light', Record<string, string>> = {
  dark: {
    '--pele-bg': '#18181b',
    '--pele-fg': '#ededf0',
    '--pele-fg-on-dark': '#ededf0',
    '--pele-fg-on-light': '#18181b',
    '--pele-muted': '#a1a1aa',
    '--pele-line': '#a1a1aa',
    '--pele-surface': '#27272a',
    '--pele-surface-alt': '#3f3f46',
    '--pele-border': '#52525b',
    '--pele-accent': '#60a5fa',
    '--pele-critical': '#fb923c',
    '--pele-error': '#f87171',
    '--pele-radius': '6px',
    '--pele-heading-weight': 'bold',
    '--pele-font': 'sans-serif',
    '--pele-font-mono': 'monospace',
  },
  light: {
    '--pele-bg': '#ffffff',
    '--pele-fg': '#18181b',
    '--pele-fg-on-dark': '#ededf0',
    '--pele-fg-on-light': '#18181b',
    '--pele-muted': '#52525b',
    '--pele-line': '#52525b',
    '--pele-surface': '#f4f4f5',
    '--pele-surface-alt': '#e4e4e7',
    '--pele-border': '#a1a1aa',
    '--pele-accent': '#2563eb',
    '--pele-critical': '#ea580c',
    '--pele-error': '#dc2626',
    '--pele-radius': '6px',
    '--pele-heading-weight': 'bold',
    '--pele-font': 'sans-serif',
    '--pele-font-mono': 'monospace',
  },
}

const NAMED_COLORS: Record<string, [number, number, number, number]> = {
  transparent: [0, 0, 0, 0],
  black: [0, 0, 0, 1],
  white: [255, 255, 255, 1],
  red: [255, 0, 0, 1],
  green: [0, 128, 0, 1],
  blue: [0, 0, 255, 1],
  gray: [128, 128, 128, 1],
  grey: [128, 128, 128, 1],
}

function parseColor(value: string): [number, number, number, number] | null {
  const v = value.trim().toLowerCase()
  if (NAMED_COLORS[v]) return NAMED_COLORS[v]!
  if (v.startsWith('#')) {
    const h = v.slice(1)
    const full = h.length <= 4 ? [...h].map(c => c + c).join('') : h
    if (full.length !== 6 && full.length !== 8) return null
    return [
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
      full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
    ]
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(v)
  if (!m) return null
  const parts = m[1]!.split(/[\s,/]+/).filter(Boolean).map(Number)
  if (parts.length < 3 || parts.some(Number.isNaN)) return null
  return [parts[0]!, parts[1]!, parts[2]!, parts[3] ?? 1]
}

function formatRgba([r, g, b, a]: [number, number, number, number]): string {
  const rr = Math.max(0, Math.min(255, Math.round(r)))
  const gg = Math.max(0, Math.min(255, Math.round(g)))
  const bb = Math.max(0, Math.min(255, Math.round(b)))
  if (a >= 0.999) {
    return `#${rr.toString(16).padStart(2, '0')}${gg.toString(16).padStart(2, '0')}${bb.toString(16).padStart(2, '0')}`
  }
  return `rgba(${rr},${gg},${bb},${Number(a.toFixed(3))})`
}

function splitTopLevelCommas(input: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === '(') depth++
    else if (ch === ')' && depth > 0) depth--
    else if (ch === ',' && depth === 0) {
      out.push(input.slice(start, i))
      start = i + 1
    }
  }
  out.push(input.slice(start))
  return out
}

function resolveCssExpr(raw: string, vars: Record<string, string>, depth = 0): string {
  if (depth > 8 || (!raw.includes('var(') && !raw.includes('color-mix(') && !raw.includes('calc('))) return raw
  let out = ''
  let i = 0
  while (i < raw.length) {
    if (raw.startsWith('var(', i)) {
      const close = matchingParen(raw, i + 3)
      if (close > 0) {
        const inner = raw.slice(i + 4, close)
        const parts = splitTopLevelCommas(inner)
        const name = (parts[0] ?? '').trim()
        const fallback = parts.slice(1).join(',').trim()
        const resolved = vars[name]
        if (resolved !== undefined) out += resolveCssExpr(resolved, vars, depth + 1)
        else if (fallback) out += resolveCssExpr(fallback, vars, depth + 1)
        else out += name.includes('font') ? 'sans-serif' : vars['--pele-fg'] ?? '#18181b'
        i = close + 1
        continue
      }
    }
    if (raw.startsWith('color-mix(', i)) {
      const close = matchingParen(raw, i + 9)
      if (close > 0) {
        out += evalColorMix(raw.slice(i + 10, close), vars, depth + 1)
        i = close + 1
        continue
      }
    }
    if (raw.startsWith('calc(', i)) {
      const close = matchingParen(raw, i + 4)
      if (close > 0) {
        out += evalCalc(raw.slice(i + 5, close), vars, depth + 1)
        i = close + 1
        continue
      }
    }
    out += raw[i++]
  }
  return out
}

function matchingParen(s: string, openIndex: number): number {
  let depth = 0
  for (let i = openIndex; i < s.length; i++) {
    if (s[i] === '(') depth++
    else if (s[i] === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function evalColorMix(inner: string, vars: Record<string, string>, depth: number): string {
  const parts = splitTopLevelCommas(inner).map(p => p.trim())
  if (parts.length < 3) return vars['--pele-surface'] ?? '#27272a'
  const parseStop = (stop: string): { color: [number, number, number, number]; pct: number | null } | null => {
    const resolved = resolveCssExpr(stop, vars, depth)
    const pctMatch = /\s+(\d+(?:\.\d+)?)%\s*$/.exec(resolved)
    const pct = pctMatch ? Number(pctMatch[1]) / 100 : null
    const colorStr = pctMatch ? resolved.slice(0, pctMatch.index).trim() : resolved.trim()
    const color = parseColor(colorStr)
    return color ? { color, pct } : null
  }
  const a = parseStop(parts[1]!)
  const b = parseStop(parts[2]!)
  if (!a || !b) return vars['--pele-surface'] ?? '#27272a'
  const p = a.pct ?? (b.pct !== null ? 1 - b.pct : 0.5)
  const alpha = a.color[3] * p + b.color[3] * (1 - p)
  if (alpha <= 0) return 'none'
  const ch = (k: number) => (a.color[k]! * a.color[3] * p + b.color[k]! * b.color[3] * (1 - p)) / alpha
  return formatRgba([ch(0), ch(1), ch(2), alpha])
}

function evalCalc(inner: string, vars: Record<string, string>, depth: number): string {
  const resolved = resolveCssExpr(inner, vars, depth)
  const add = /^\s*([\d.]+)(?:px)?\s*\+\s*([\d.]+)(?:px)?\s*$/i.exec(resolved)
  if (add) return `${Number(add[1]) + Number(add[2])}px`
  const sub = /^\s*([\d.]+)(?:px)?\s*-\s*([\d.]+)(?:px)?\s*$/i.exec(resolved)
  if (sub) return `${Math.max(0, Number(sub[1]) - Number(sub[2]))}px`
  return resolved
}

/** Normalize Pele's CSS-variable SVG into standalone resvg-compatible SVG with concrete theme colors & dimensions. */
export function normalizePeleSvg(rawSvg: string, width: number, height: number, dark: boolean): string {
  const vars: Record<string, string> = { ...THEME_TOKENS[dark ? 'dark' : 'light'] }
  const openTagMatch = /^<svg\b([^>]*)>/i.exec(rawSvg)
  if (openTagMatch) {
    const styleMatch = /\bstyle\s*=\s*"([^"]*)"/i.exec(openTagMatch[1]!)
    if (styleMatch) {
      for (const decl of styleMatch[1]!.split(';')) {
        const colon = decl.indexOf(':')
        if (colon <= 0) continue
        const key = decl.slice(0, colon).trim()
        const val = decl.slice(colon + 1).trim()
        if (key.startsWith('--')) vars[key] = val
      }
      // Two passes resolve aliases defined on <svg> (--_fg -> --pele-fg -> concrete hex).
      for (const pass of [0, 1]) {
        void pass
        for (const [key, val] of Object.entries(vars)) vars[key] = resolveCssExpr(val, vars)
      }
    }
  }

  let svg = rawSvg
    // Strip executable or unsupported blocks before rewriting attributes.
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s(?:xlink:href|href)\s*=\s*"(?!#)[^"]*"/gi, '')

  // Resolve any CSS var(), color-mix(), and calc() references throughout the SVG, and replace currentColor.
  svg = resolveCssExpr(svg, vars).replace(/\bcurrentColor\b/gi, vars['--pele-fg']!)

  // Promote CSS rx/ry on <rect ... style="...rx:6px..."> into direct attributes BEFORE any self-closing `/>`!
  svg = svg.replace(/<rect\b([^>]*?)(\s*\/?)>/gi, (full, attrs: string, closing: string) => {
    const styleMatch = /\bstyle\s*=\s*"([^"]*)"/i.exec(attrs)
    if (!styleMatch) return full
    const decls = styleMatch[1]!.split(';').map(s => s.trim()).filter(Boolean)
    const promoted: string[] = []
    const keptDecls: string[] = []
    for (const decl of decls) {
      const m = /^(rx|ry)\s*:\s*([\d.]+)(?:px)?$/i.exec(decl)
      if (m) {
        const attrName = m[1]!.toLowerCase()
        if (!new RegExp(`\\b${attrName}\\s*=`, 'i').test(attrs)) {
          promoted.push(`${attrName}="${m[2]}"`)
        }
        continue
      }
      keptDecls.push(decl)
    }
    if (!promoted.length) return full
    const cleanStyle = keptDecls.join(';')
    const updatedAttrs = cleanStyle
      ? attrs.replace(styleMatch[0], ` style="${cleanStyle}"`)
      : attrs.replace(styleMatch[0], '')
    return `<rect${updatedAttrs} ${promoted.join(' ')}${closing}>`
  })

  // A decision reads apart from a step by colour as well as shape (#391): the diamond takes the
  // interaction accent's soft tint and edge in both themes, where steps stay on the neutral surface.
  const decision = dark ? { fill: '#203247', stroke: '#3386d6' } : { fill: '#eaf3ff', stroke: '#0169cc' }
  svg = svg.replace(/(<g class="pele-node pele-shape-diam"[^>]*><polygon\b[^>]*?)\sfill="[^"]*"(\s+stroke=")[^"]*(")/gi,
    (_full, head: string, mid: string, tail: string) => `${head} fill="${decision.fill}"${mid}${decision.stroke}${tail}`)
  // A branch label sits haloed off its line (#391): its background plate grows a few points past the
  // text on every side, so the edge never touches the glyphs.
  svg = svg.replace(/(<g class="pele-edge-label"[^>]*><rect\b[^>]*?)\bx="([\d.-]+)"(\s+y=")([\d.-]+)"(\s+width=")([\d.]+)"(\s+height=")([\d.]+)"/gi,
    (_full, head: string, x: string, yHead: string, y: string, wHead: string, w: string, hHead: string, h: string) =>
      `${head}x="${Number(x) - 4}"${yHead}${Number(y) - 2}"${wHead}${Number(w) + 8}"${hHead}${Number(h) + 4}"`)

  // Ensure root <svg> has explicit numeric width, height, and clean inline style without custom properties.
  const w = Math.max(1, Math.round(width))
  const h = Math.max(1, Math.round(height))
  // GPUI decodes file-backed SVGs once at twice their intrinsic size. Give narrow
  // diagrams enough samples for the full column without changing layout or export
  // dimensions. Bound the decoded texture to 4096 per side and 4 megapixels.
  const density = Math.min(Math.max(1, 960 / w), 2048 / Math.max(w, h), Math.sqrt(1_048_576 / (w * h)))
  const rasterWidth = Math.max(1, Math.round(w * density))
  const rasterHeight = Math.max(1, Math.round(h * density))
  svg = svg.replace(/^<svg\b([^>]*)>/i, (_full, attrs: string) => {
    const cleaned = attrs
      .replace(/\swidth\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replace(/\sheight\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replace(/\sviewBox\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
      .replace(/\sstyle\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    const vbMatch = /\bviewBox\s*=\s*"([^"]*)"/i.exec(attrs)
    const vb = vbMatch ? vbMatch[1] : `0 0 ${w} ${h}`
    const bg = vars['--pele-bg']!
    const fg = vars['--pele-fg']!
    return `<svg${cleaned} viewBox="${vb}" width="${rasterWidth}" height="${rasterHeight}" color="${fg}" style="background:${bg};font-family:${vars['--pele-font']}">`
  })

  return svg
}

export function renderMermaidSvg(
  code: string,
  dark: boolean,
  maxWidth = 720,
): { ok: true; svg: string; width: number; height: number } | { ok: false } {
  try {
    const out = render(code, {
      fontFamily: 'sans-serif',
      fontFamilyMono: 'monospace',
      fontSize: 14,
      maxWidth,
    })
    if (!out.svg) return { ok: false }
    const svg = normalizePeleSvg(out.svg, out.width, out.height, dark)
    if (svg.length > SVG_LIMIT) return { ok: false }
    return { ok: true, svg, width: Math.max(1, Math.round(out.width)), height: Math.max(1, Math.round(out.height)) }
  } catch {
    return { ok: false }
  }
}

declare const self: Worker | undefined
if (typeof self !== 'undefined' && (typeof Bun === 'undefined' ? typeof globalThis.window === 'undefined' : !Bun.isMainThread)) {
  self.onmessage = (event: MessageEvent<{ id: number; code: string; dark: boolean; maxWidth?: number }>) => {
    const { id, code, dark, maxWidth } = event.data
    const res = renderMermaidSvg(code, dark, maxWidth)
    self.postMessage({ id, ...res })
  }
}
