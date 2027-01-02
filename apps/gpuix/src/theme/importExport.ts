// Import and export themes across Koko share strings, Codex share strings,
// VS Code JSON, Zed JSON, Ghostty configs, and Base16 schemes.
import {
  normalizeChromeTheme,
  parseThemeShareString,
  type ThemeVariant,
} from '../shared/lib/kit/theme/theme.logic.ts'
import {
  normalizeBackgroundConfig,
  type BackgroundConfig,
} from '../background/model.ts'
import {
  isValidHex6,
  relativeLuminance,
  themeSlug,
  type KokoThemeDefinition,
  type SyntaxSlots,
} from './catalog.ts'

export const KOKO_SHARE_PREFIX = 'koko-theme-v1:'

export type ImportFormat = 'koko' | 'codex' | 'vscode' | 'zed' | 'ghostty' | 'base16'

export interface ImportedThemeResult {
  theme: KokoThemeDefinition
  background?: BackgroundConfig
  format: ImportFormat
}

function cleanHex(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (isValidHex6(trimmed)) return trimmed.toLowerCase()
  const short = trimmed.match(/^#([0-9a-fA-F]{3})[0-9a-fA-F]?$/)
  if (short) {
    return `#${[...short[1]!].map((c) => c + c).join('')}`.toLowerCase()
  }
  const withAlpha = trimmed.match(/^#([0-9a-fA-F]{6})[0-9a-fA-F]{2}$/)
  if (withAlpha) return `#${withAlpha[1]!}`.toLowerCase()
  return null
}

function cleanName(value: unknown, fallback = 'Imported theme'): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim().slice(0, 48)
  return trimmed || fallback
}

function inferVariant(surfaceHex: string, declared?: unknown): ThemeVariant {
  if (declared === 'light' || declared === 'dark') return declared
  return relativeLuminance(surfaceHex) > 0.45 ? 'light' : 'dark'
}

const SYNTAX_SLOTS: readonly (keyof SyntaxSlots)[] = ['fg', 'comment', 'keyword', 'string', 'constant', 'entity', 'fn', 'tag', 'invalid']

/** A background that can travel in a share code. An image background is a file on this machine, so its path
 * must never ride along: the code would leak a local path and point at a file the other machine does not have. */
function shareableBackground(background: BackgroundConfig | undefined): BackgroundConfig | undefined {
  if (!background || background.kind === 'none' || background.kind === 'image') return undefined
  return { ...background, image: null }
}

export function exportThemeShareString(def: KokoThemeDefinition, background?: BackgroundConfig): string {
  const shared = shareableBackground(background)
  const payload: Record<string, unknown> = {
    v: 1,
    id: def.id,
    name: def.name,
    variant: def.variant,
    ...(def.description ? { description: def.description } : {}),
    seed: def.seed,
    ...(def.syntax ? { syntax: def.syntax } : {}),
    ...(shared ? { background: shared } : {}),
  }
  return `${KOKO_SHARE_PREFIX}${JSON.stringify(payload)}`
}

function parseKokoPayload(payload: Record<string, unknown>): ImportedThemeResult {
  const seedRaw = payload.seed && typeof payload.seed === 'object' ? (payload.seed as Record<string, unknown>) : null
  if (!seedRaw) throw new Error('Missing theme colors in Koko theme data.')
  const surface = cleanHex(seedRaw.surface)
  const ink = cleanHex(seedRaw.ink)
  const accent = cleanHex(seedRaw.accent)
  if (!surface || !ink || !accent) {
    throw new Error('Koko themes require valid 6-digit hex colors for surface, ink, and accent.')
  }
  const variant = inferVariant(surface, payload.variant)
  const name = cleanName(payload.name, 'Custom theme')
  const id = typeof payload.id === 'string' && payload.id.trim() ? themeSlug(payload.id) : themeSlug(name)
  const seed = normalizeChromeTheme(
    {
      ...seedRaw,
      surface,
      ink,
      accent,
    },
    variant,
  )
  const syntaxRaw = payload.syntax && typeof payload.syntax === 'object' ? (payload.syntax as Record<string, unknown>) : null
  const syntax = syntaxRaw
    ? (Object.fromEntries(
        SYNTAX_SLOTS.flatMap((slot) => {
          const hex = cleanHex(syntaxRaw[slot])
          return hex ? [[slot, hex]] : []
        }),
      ) as Partial<SyntaxSlots>)
    : undefined
  // Older share codes can carry an image background path from the sender's machine. Never apply a path
  // from a pasted code; gradient and live backgrounds still travel, with any stored image dropped.
  const background =
    payload.background && typeof payload.background === 'object'
      ? shareableBackground(normalizeBackgroundConfig(payload.background, variant))
      : undefined
  const description =
    typeof payload.description === 'string' && payload.description.trim()
      ? payload.description.trim().slice(0, 120)
      : undefined
  return {
    format: 'koko',
    theme: {
      id,
      name,
      variant,
      category: 'custom',
      builtin: false,
      ...(description ? { description } : {}),
      seed,
      ...(syntax && Object.keys(syntax).length ? { syntax } : {}),
    },
    ...(background ? { background } : {}),
  }
}

function parseVsCodeTheme(obj: Record<string, unknown>): ImportedThemeResult {
  const colors = obj.colors as Record<string, unknown>
  const surface = cleanHex(colors['editor.background']) ?? cleanHex(colors['sideBar.background'])
  const ink = cleanHex(colors['editor.foreground']) ?? cleanHex(colors['foreground'])
  if (!surface || !ink) {
    throw new Error('VS Code theme JSON is missing editor.background or editor.foreground.')
  }
  const accent =
    cleanHex(colors['button.background']) ??
    cleanHex(colors['focusBorder']) ??
    cleanHex(colors['textLink.foreground']) ??
    cleanHex(colors['activityBarBadge.background']) ??
    (relativeLuminance(surface) > 0.45 ? '#0169cc' : '#d8f795')
  const variant = inferVariant(surface, obj.type === 'light' || obj.type === 'vs' ? 'light' : obj.type === 'dark' || obj.type === 'vs-dark' || obj.type === 'hc-black' ? 'dark' : undefined)
  const diffAdded =
    cleanHex(colors['gitDecoration.addedResourceForeground']) ??
    cleanHex(colors['terminal.ansiGreen']) ??
    (variant === 'dark' ? '#40c977' : '#00a240')
  const diffRemoved =
    cleanHex(colors['gitDecoration.deletedResourceForeground']) ??
    cleanHex(colors['editorError.foreground']) ??
    cleanHex(colors['terminal.ansiRed']) ??
    (variant === 'dark' ? '#fa423e' : '#ba2623')
  const skill =
    cleanHex(colors['terminal.ansiMagenta']) ??
    cleanHex(colors['symbolIcon.functionForeground']) ??
    accent
  const name = cleanName(obj.name, 'VS Code theme')
  const syntax: Partial<SyntaxSlots> = {}
  const tokenColors = Array.isArray(obj.tokenColors) ? obj.tokenColors : []
  for (const entry of tokenColors) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as { scope?: string | string[]; settings?: { foreground?: string } }
    const fg = cleanHex(rec.settings?.foreground)
    if (!fg) continue
    const scopes = Array.isArray(rec.scope) ? rec.scope : typeof rec.scope === 'string' ? rec.scope.split(',') : []
    for (const rawScope of scopes) {
      const s = rawScope.trim().toLowerCase()
      if (!syntax.comment && s.includes('comment')) syntax.comment = fg
      else if (!syntax.keyword && (s === 'keyword' || s.startsWith('keyword.control'))) syntax.keyword = fg
      else if (!syntax.string && s.startsWith('string')) syntax.string = fg
      else if (!syntax.constant && s.startsWith('constant')) syntax.constant = fg
      else if (!syntax.entity && (s.startsWith('entity.name.type') || s.startsWith('support.type'))) syntax.entity = fg
      else if (!syntax.fn && s.startsWith('entity.name.function')) syntax.fn = fg
      else if (!syntax.tag && s.startsWith('entity.name.tag')) syntax.tag = fg
    }
  }
  return {
    format: 'vscode',
    theme: {
      id: themeSlug(name),
      name,
      variant,
      category: 'custom',
      builtin: false,
      seed: normalizeChromeTheme(
        { surface, ink, accent, contrast: 0, fonts: { ui: null, code: null }, opaqueWindows: false, semanticColors: { diffAdded, diffRemoved, skill } },
        variant,
      ),
      ...(Object.keys(syntax).length ? { syntax } : {}),
    },
  }
}

function parseZedTheme(obj: Record<string, unknown>): ImportedThemeResult {
  const list = obj.themes as unknown[]
  const first = list.find((item): item is Record<string, unknown> => !!item && typeof item === 'object')
  const style = first?.style && typeof first.style === 'object' ? (first.style as Record<string, unknown>) : null
  if (!first || !style) throw new Error('Zed theme JSON is missing themes[0].style.')
  const surface = cleanHex(style['editor.background']) ?? cleanHex(style.background) ?? cleanHex(style['surface.background'])
  const ink = cleanHex(style.text) ?? cleanHex(style['editor.foreground'])
  if (!surface || !ink) {
    throw new Error('Zed theme JSON is missing background or text colors.')
  }
  const variant = inferVariant(surface, first.appearance)
  const accent =
    cleanHex(style['text.accent']) ??
    cleanHex(style['border.focused']) ??
    cleanHex(style['element.selected']) ??
    (variant === 'dark' ? '#d8f795' : '#0169cc')
  const diffAdded = cleanHex(style.created) ?? (variant === 'dark' ? '#40c977' : '#00a240')
  const diffRemoved = cleanHex(style.deleted) ?? cleanHex(style.error) ?? (variant === 'dark' ? '#fa423e' : '#ba2623')
  const skill = cleanHex(style['terminal.ansi.magenta']) ?? accent
  const name = cleanName(first.name ?? obj.name, 'Zed theme')
  const zedSyntax = style.syntax && typeof style.syntax === 'object' ? (style.syntax as Record<string, { color?: string }>) : {}
  const syntax: Partial<SyntaxSlots> = {}
  const pick = (slot: keyof SyntaxSlots, keys: string[]) => {
    for (const k of keys) {
      const hex = cleanHex(zedSyntax[k]?.color)
      if (hex) { syntax[slot] = hex; return }
    }
  }
  pick('comment', ['comment', 'comment.doc'])
  pick('keyword', ['keyword'])
  pick('string', ['string'])
  pick('constant', ['constant', 'number'])
  pick('entity', ['type'])
  pick('fn', ['function'])
  pick('tag', ['tag', 'property'])
  return {
    format: 'zed',
    theme: {
      id: themeSlug(name),
      name,
      variant,
      category: 'custom',
      builtin: false,
      seed: normalizeChromeTheme(
        { surface, ink, accent, contrast: 0, fonts: { ui: null, code: null }, opaqueWindows: false, semanticColors: { diffAdded, diffRemoved, skill } },
        variant,
      ),
      ...(Object.keys(syntax).length ? { syntax } : {}),
    },
  }
}

function parseBase16Map(map: Record<string, unknown>, fallbackName = 'Base16 theme'): ImportedThemeResult {
  const get = (key: string) => {
    const raw = map[key]
    if (typeof raw !== 'string') return null
    const normalized = raw.trim().replace(/^['"]|['"]$/g, '')
    return cleanHex(normalized.startsWith('#') ? normalized : `#${normalized}`)
  }
  const surface = get('base00')
  const ink = get('base05')
  if (!surface || !ink) throw new Error('Base16 scheme is missing base00 or base05.')
  const variant = inferVariant(surface)
  const accent = get('base0D') ?? get('base0B') ?? (variant === 'dark' ? '#d8f795' : '#0169cc')
  const diffAdded = get('base0B') ?? (variant === 'dark' ? '#40c977' : '#00a240')
  const diffRemoved = get('base08') ?? (variant === 'dark' ? '#fa423e' : '#ba2623')
  const skill = get('base0E') ?? accent
  const name = cleanName(map.scheme ?? map.name, fallbackName)
  const syntax: Partial<SyntaxSlots> = {}
  const c = get('base03'); if (c) syntax.comment = c
  const k = get('base0E'); if (k) syntax.keyword = k
  const s = get('base0B'); if (s) syntax.string = s
  const n = get('base09'); if (n) syntax.constant = n
  const e = get('base0A'); if (e) syntax.entity = e
  const f = get('base0D'); if (f) syntax.fn = f
  const t = get('base0C'); if (t) syntax.tag = t
  const inv = get('base08'); if (inv) syntax.invalid = inv
  return {
    format: 'base16',
    theme: {
      id: themeSlug(name),
      name,
      variant,
      category: 'custom',
      builtin: false,
      seed: normalizeChromeTheme(
        { surface, ink, accent, contrast: 0, fonts: { ui: null, code: null }, opaqueWindows: false, semanticColors: { diffAdded, diffRemoved, skill } },
        variant,
      ),
      ...(Object.keys(syntax).length ? { syntax } : {}),
    },
  }
}

function parseGhosttyConfig(text: string): ImportedThemeResult | null {
  let surface: string | null = null
  let ink: string | null = null
  const palette: Record<number, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    const val = line.slice(eq + 1).trim()
    if (key === 'background') surface = cleanHex(val)
    else if (key === 'foreground') ink = cleanHex(val)
    else if (key === 'palette') {
      const m = val.match(/^(\d{1,2})\s*=\s*(#[0-9a-fA-F]{3,8})$/)
      if (m) {
        const hex = cleanHex(m[2])
        if (hex) palette[Number(m[1])] = hex
      }
    }
  }
  if (!surface || !ink) return null
  const variant = inferVariant(surface)
  const accent = palette[4] ?? palette[12] ?? palette[2] ?? (variant === 'dark' ? '#d8f795' : '#0169cc')
  const diffAdded = palette[2] ?? palette[10] ?? (variant === 'dark' ? '#40c977' : '#00a240')
  const diffRemoved = palette[1] ?? palette[9] ?? (variant === 'dark' ? '#fa423e' : '#ba2623')
  const skill = palette[5] ?? palette[13] ?? accent
  return {
    format: 'ghostty',
    theme: {
      id: 'ghostty-theme',
      name: 'Ghostty theme',
      variant,
      category: 'custom',
      builtin: false,
      seed: normalizeChromeTheme(
        { surface, ink, accent, contrast: 0, fonts: { ui: null, code: null }, opaqueWindows: false, semanticColors: { diffAdded, diffRemoved, skill } },
        variant,
      ),
    },
  }
}

export function importThemeFromText(raw: string): ImportedThemeResult {
  const input = raw.trim()
  if (!input) throw new Error('Paste a theme share code, JSON file, or Ghostty config first.')

  if (input.startsWith(KOKO_SHARE_PREFIX)) {
    const rest = input.slice(KOKO_SHARE_PREFIX.length).trim()
    const jsonText = rest.startsWith('{') ? rest : decodeURIComponent(rest)
    let parsed: unknown
    try {
      parsed = JSON.parse(jsonText)
    } catch {
      throw new Error('The Koko theme code does not contain valid JSON.')
    }
    if (!parsed || typeof parsed !== 'object') throw new Error('Invalid Koko theme payload.')
    return parseKokoPayload(parsed as Record<string, unknown>)
  }

  if (input.startsWith('codex-theme-v1:')) {
    const codex = parseThemeShareString(input)
    const name = `${codex.codeThemeId.replace(/-/g, ' ')}`.replace(/\b\w/g, (c) => c.toUpperCase())
    return {
      format: 'codex',
      theme: {
        id: themeSlug(codex.codeThemeId),
        name,
        variant: codex.variant,
        category: 'custom',
        builtin: false,
        seed: codex.theme,
      },
    }
  }

  if (input.startsWith('{')) {
    let parsed: unknown
    try {
      // Allow trailing commas / single-line comments lightly in VS Code JSONC files.
      parsed = JSON.parse(input.replace(/^\s*\/\/.*$/gm, '').replace(/,\s*([}\]])/g, '$1'))
    } catch {
      throw new Error('Could not parse theme JSON. Check for syntax errors.')
    }
    if (!parsed || typeof parsed !== 'object') throw new Error('Theme JSON must be an object.')
    const obj = parsed as Record<string, unknown>
    if (obj.seed && typeof obj.seed === 'object') return parseKokoPayload(obj)
    if (Array.isArray(obj.themes)) return parseZedTheme(obj)
    if (obj.colors && typeof obj.colors === 'object') return parseVsCodeTheme(obj)
    if (typeof obj.base00 === 'string' && typeof obj.base05 === 'string') return parseBase16Map(obj)
    throw new Error('Unrecognized theme JSON format. Supported: Koko, VS Code, Zed, and Base16.')
  }

  const ghostty = parseGhosttyConfig(input)
  if (ghostty) return ghostty

  // Base16 YAML (`base00: "151515"` style).
  if (/^\s*base00\s*:/m.test(input)) {
    const map: Record<string, string> = {}
    for (const line of input.split(/\r?\n/)) {
      const m = line.match(/^\s*([a-zA-Z0-9_]+)\s*:\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/)
      if (m) map[m[1]!] = m[2]!.trim()
    }
    return parseBase16Map(map)
  }

  throw new Error('Unrecognized theme format. Supported: Koko share code, Codex share code, VS Code JSON, Zed JSON, Ghostty, and Base16.')
}
