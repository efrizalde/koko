import { transcriptMarkdownStyle } from '../native/markdown.ts'

// Small transcript primitives: the desktop's chat type scale, muted tones,
// kit buttons (`components/kit/button.tsx` sm variants) and the disclosure
// chevron. Values cite `chatTypography.ts` and `kit.css`.

import type { StyleDesc } from '@gpuix/react'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { Icon } from '../icons.tsx'
import { currentSvgFor } from '../icons/iconSets.ts'
import { controlsFor } from '../kit/controls.ts'
import { FONT_MONO, FONT_UI, type Theme } from '../theme.ts'
import { ink, Label, proseDirectionStyle, truncatedDirectionStyle, useTheme } from '../ui.tsx'
import { T } from './glyphs.ts'




/** `getChatTranscriptTextStyle()`: 14px at `leading-relaxed` (1.625). */
export const TEXT = { size: 14, lineHeight: 22.75 }
/** `getChatMessageFooterTextStyle()`: chat size − 2 at the same leading. */
export const META = { size: 12, lineHeight: 19.5 }
/** Tool and work rows: CHAT_FONT at `leading-6`. */
export const ROW_LINE = 24
export const CODE = { size: 13, lineHeight: 21.125, font: FONT_MONO, radius: 12 }
export const codeBar = (t: Theme) => ({
  display: 'flex', alignItems: 'center', gap: 6, minHeight: 38, minWidth: 0,
  paddingLeft: 12, paddingRight: 8, paddingTop: 5, paddingBottom: 5,
  borderBottomWidth: 1, borderColor: t.borderLight,
} as const)

/** `text-muted-foreground` at an extra opacity (`/65` → 0.65). */
export function muted(t: Theme, alpha = 1): string {
  return ink(t, (t.variant === 'dark' ? 0.58 : 0.598) * alpha)
}

/** A hex or rgb()/rgba() colour at an extra opacity. */
export function alpha(color: string, a: number): string {
  if (color.startsWith('#')) {
    const h = color.slice(1)
    const full = h.length <= 4 ? [...h].map((c) => c + c).join('') : h
    const n = (i: number) => parseInt(full.slice(i, i + 2), 16)
    const base = full.length === 8 ? n(6) / 255 : 1
    return `rgba(${n(0)}, ${n(2)}, ${n(4)}, ${Number(Math.min(1, base * a).toFixed(3))})`
  }
  const m = color.match(/rgba?\(([^)]+)\)/)
  if (!m) return color
  const [r, g, b, base = '1'] = m[1].split(/[\s,]+/)
  return `rgba(${r}, ${g}, ${b}, ${Number(Math.min(1, Number(base) * a).toFixed(3))})`
}

/** The brand accent (`brand-accent`, DESIGN.md) at an opacity: lime in dark and olive in light, since lime vanishes on bone.
 *  Any other color theme uses its own accent, at the contrast that keeps it readable as text. */
export function brandAccent(t: Theme, a = 1): string {
  return alpha(!t.isDefaultKoko ? controlsFor(t).accentFg : t.variant === 'dark' ? KOKO_COLORS.lime : '#526d28', a)
}

/** `text-destructive` at an opacity. */
export const destructive = (t: Theme, a = 1) => alpha(t.red, a)

/** `text-foreground` at an opacity (`text-foreground/92`). */
export const fg = (t: Theme, alpha = 1) => ink(t, alpha)

/** DisclosureChevron: one chevron that turns 90° with the content it controls (`motion/Chevron.tsx`, 220 ms `--ease-out`, paint-only). */
export { Chevron } from '../motion/Chevron.tsx'

/** The 16px icon slot every work row leads with (`flex size-4`). */
export function RowIcon({ source, color, size = 14, box = 16 }: { source: string; color: string; size?: number; box?: number }) {
  return (
    <div style={{ display: 'flex', width: box, height: box, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <Icon source={source} size={size} color={color} />
    </div>
  )
}

/** "1/3" count chip (`h-4 rounded bg-elevated-secondary px-1 text-[9.5px]`). */
export function CountBadge({ text }: { text: string }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', height: 16, paddingLeft: 4, paddingRight: 4, borderRadius: 4, backgroundColor: t.v('--color-background-elevated-secondary'), flexShrink: 0 }}>
      <Label color={t.textSecondary} size={9.5} weight={500} lineHeight={12}>
        {text}
      </Label>
    </div>
  )
}

/** Plain paragraph text that wraps. */
export function Para({ children, color, size = TEXT.size, lineHeight = TEXT.lineHeight, weight, selectable, style }: { children: string; color: string; size?: number; lineHeight?: number; weight?: number; selectable?: boolean; style?: StyleDesc }) {
  // A clamped paragraph follows its own direction, like a truncated label;
  // unclamped prose follows most of its words. A caller's alignment wins.
  const direction = style?.lineClamp != null ? truncatedDirectionStyle(children, style.lineClamp === 1) : proseDirectionStyle(children)
  return (
    <text
      style={{
        color,
        fontSize: size,
        lineHeight,
        fontFamily: FONT_UI,
        ...(weight ? { fontWeight: weight } : {}),
        ...(selectable ? { userSelect: 'text' } : {}),
        minWidth: 0,
        ...direction,
        ...style,
        ...(direction.textOverflow ? { textOverflow: direction.textOverflow } : {}),
      }}
    >
      {children}
    </text>
  )
}

/** Token colours of Shiki's `github-dark-default` / `github-light-default`, the themes
 *  `lib/highlight.worker.ts` renders transcript code with, mapped onto the native
 *  highlight kinds (TextMate scopes → nearest kind, `native/syntax`). */
const GITHUB_SLOTS = {
  dark: { fg: '#e6edf3', comment: '#8b949e', keyword: '#ff7b72', string: '#a5d6ff', constant: '#79c0ff', entity: '#ffa657', fn: '#d2a8ff', tag: '#7ee787', invalid: '#ffa198' },
  light: { fg: '#1f2328', comment: '#6e7781', keyword: '#cf222e', string: '#0a3069', constant: '#0550ae', entity: '#953800', fn: '#8250df', tag: '#116329', invalid: '#82071e' },
} as const
type Slot = keyof typeof GITHUB_SLOTS.dark
type SyntaxKind = 'comment' | 'keyword' | 'string' | 'stringSpecial' | 'escape' | 'number' | 'boolean' | 'typeName' | 'typeBuiltin' | 'constructor' | 'function' | 'functionBuiltin' | 'macroName' | 'property' | 'constant' | 'variable' | 'variableSpecial' | 'parameter' | 'operator' | 'punctuation' | 'tag' | 'attribute' | 'label' | 'invalid'
/** The slot each native kind takes unless a language says otherwise. */
const BASE_KINDS: Record<SyntaxKind, Slot> = {
  comment: 'comment', keyword: 'keyword', string: 'string', stringSpecial: 'string', escape: 'constant', number: 'constant', boolean: 'constant',
  typeName: 'entity', typeBuiltin: 'entity', constructor: 'entity', function: 'fn', functionBuiltin: 'fn', macroName: 'fn', property: 'constant', constant: 'constant',
  variable: 'fg', variableSpecial: 'constant', parameter: 'entity', operator: 'keyword', punctuation: 'fg', tag: 'tag', attribute: 'constant', label: 'entity', invalid: 'invalid',
}
/** One kind covers scopes Shiki colours differently per language (the native renderer uses Sublime grammars, Shiki the
 *  VS Code ones), so each common language re-points the kinds whose Shiki colour differs. Measured as the share of
 *  characters with the Shiki colour over real source (`perf/syntax-parity-2026-10-18.md`). `plain` colours text no
 *  grammar scope covers: in shell that is every argument, which Shiki draws as a string. */
const LANGUAGE_KINDS: Record<string, { plain?: Slot; kinds: Partial<Record<Exclude<SyntaxKind, 'constructor'>, Slot>> }> = {
  bash: { plain: 'string', kinds: { variable: 'entity', parameter: 'constant', functionBuiltin: 'constant', number: 'keyword' } },
  typescript: { kinds: { typeBuiltin: 'constant', property: 'fg' } },
  rust: { kinds: { property: 'fg', parameter: 'fg' } },
  python: { kinds: { typeBuiltin: 'constant', functionBuiltin: 'constant', parameter: 'fg' } },
  json: { kinds: { property: 'tag', escape: 'keyword' } },
  css: { kinds: { typeBuiltin: 'fg', functionBuiltin: 'fg', constant: 'fg', tag: 'keyword' } },
}
const LANGUAGE_ALIASES: Record<string, string> = {
  sh: 'bash', bash: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', shellscript: 'bash',
  ts: 'typescript', typescript: 'typescript', tsx: 'typescript', js: 'typescript', javascript: 'typescript', jsx: 'typescript', mjs: 'typescript', cjs: 'typescript', mts: 'typescript', cts: 'typescript',
  rust: 'rust', rs: 'rust', python: 'python', py: 'python', python3: 'python', json: 'json', jsonc: 'json', css: 'css',
}
/** The `LANGUAGE_KINDS` entry a fence tag uses, if any. */
export const syntaxProfile = (language?: string) => LANGUAGE_ALIASES[(language ?? '').trim().split(/\s+/)[0]!.toLowerCase()]
import type { SyntaxSlots } from '../theme/catalog.ts'
export function githubSyntax(variant: 'dark' | 'light', profile?: string, customSlots?: SyntaxSlots | null) {
  const c = customSlots ?? GITHUB_SLOTS[variant], kinds = { ...BASE_KINDS, ...(profile ? LANGUAGE_KINDS[profile]?.kinds : undefined) }
  return Object.fromEntries(Object.entries(kinds).map(([kind, slot]) => [kind, c[slot]])) as Record<SyntaxKind, string>
}

/** An icon source (`#000` strokes, tinted by the mask elsewhere) with its real colour, for icons drawn as images. */
export const tinted = (svg: string, color: string) => currentSvgFor(svg).replace(/(fill|stroke)=(['"])(?!none\2|transparent\2)[^'"]+\2/g, (_match, attr, quote) => `${attr}=${quote}${color}${quote}`)
/** `koko://note/…` and `koko://task/…` links read as the desktop's chips: an icon before the label. */
function kokoLinkIcons(t: Theme) {
  const chip = t.v('--color-accent-blue')
  return [{ prefix: 'koko://note/', svg: tinted(T.note, chip), color: '', textColor: chip, weight: 500 }, { prefix: 'koko://task/', svg: tinted(T.listChecks, chip), color: '', textColor: chip, weight: 500 }, { prefix: 'koko://note/', svg: tinted(T.note, chip), color: '', textColor: chip, weight: 500 }, { prefix: 'koko://task/', svg: tinted(T.listChecks, chip), color: '', textColor: chip, weight: 500 }]
}

/** Native markdown tokens for chat prose (`.chat-markdown`, kit.css). `tone`
 *  "muted" is the settled work log's `[&_*]:text-muted-foreground`. */
export function markdownTheme(t: Theme, tone: 'bright' | 'muted' = 'bright', codeLineHeight = CODE.size * 1.5) {
  const text = tone === 'muted' ? muted(t) : t.text
  return {
    appearance: t.variant,
    text,
    textMuted: t.textSecondary,
    textFaint: t.textTertiary,
    textDim: t.textSecondary,
    // List markers have their own Markdown token; links use the accent.
    accent: t.link,
    border: t.border,
    codeText: text,
    codeWash: t.codeSurface,
    syntax: githubSyntax(t.variant, undefined, t.syntaxSlots),
    // WebKit puts a disc's centre 6.2px and `1.` 3.8px from the text; discs are 5.3px; hr margin is 1.5rem.
    markdown: {...transcriptMarkdownStyle(text, t.textSecondary, t.border, t.codeSurface, TEXT.size, CODE.size),listMarkerGap:3.8,listBulletGap:11.15,listMarkerSize:5.3,ruleMargin:24,link:{color:t.v('--color-token-text-link-foreground'),underline:'hover' as const},linkIcons:kokoLinkIcons(t)},
    bg: t.codeSurface,
    fontSans: FONT_UI,
    fontMono: FONT_MONO,
    diffAdd: alpha(t.green, t.variant === 'dark' ? 0.16 : 0.12),
    diffDel: alpha(t.red, t.variant === 'dark' ? 0.16 : 0.12),
    metrics: {
      mdTextSize: TEXT.size,
      mdLineHeight: TEXT.lineHeight,
      mdBlockGap: 10.4,
      mdHeadingSizes: [24.5, 21.7, 18.9, 16.8],
      mdHeadingLineHeights: [30.6, 27.1, 23.6, 21],
      mdInlineCodeRadius: 6.4,
      mdCodeRadius: CODE.radius,
      mdCodePaddingX: 9.6,
      mdCodePaddingY: 8,
      mdCodeHeaderPaddingY: 1.6,
      mdCodeHeaderTextSize: 11.52,
      codeTextSize: CODE.size,
      codeLineHeight,
      diffTextSize: 12,
      diffLineHeight: 19.5,
    },
  }
}

const themeCache = new WeakMap<Theme, Record<string, ReturnType<typeof markdownTheme>>>()
/** One stable theme object per (theme, tone), so memoized native nodes never see a new prop. */
export function cachedMarkdownTheme(t: Theme, tone: 'bright' | 'muted' = 'bright') {
  let entry = themeCache.get(t)
  if (!entry) themeCache.set(t, (entry = {}))
  return (entry[tone] ??= markdownTheme(t, tone))
}

const codeThemeCache = new WeakMap<Theme, Map<string, ReturnType<typeof markdownTheme>>>()
/** Answer fences: `pre` keeps the chat's 22.75px line box (`pre code` is 13px/1.5 inside it), unlike tool output.
 *  `language` picks the fence's Shiki-matched palette (`LANGUAGE_KINDS`). */
export function cachedCodeTheme(t: Theme, language?: string) {
  const profile = syntaxProfile(language) ?? ''
  let themes = codeThemeCache.get(t)
  if (!themes) codeThemeCache.set(t, (themes = new Map()))
  let theme = themes.get(profile)
  if (!theme) {
    const base = markdownTheme(t, 'bright', TEXT.lineHeight), plain = LANGUAGE_KINDS[profile]?.plain
    const slots = t.syntaxSlots ?? GITHUB_SLOTS[t.variant]
    themes.set(profile, (theme = profile ? { ...base, ...(plain ? { text: slots[plain], codeText: slots[plain] } : {}), syntax: githubSyntax(t.variant, profile, t.syntaxSlots) } : base))
  }
  return theme
}
