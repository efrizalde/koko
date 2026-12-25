// Harmonized code syntax and terminal ANSI palettes derived per theme.
// Default Koko Carbon / Koko Bone return null so existing palettes stay byte-identical.
import type { TerminalPalette } from '../terminal/palette.ts'
import { isDefaultKokoTheme, mixHexColors, parseHex, type KokoThemeDefinition, type SyntaxSlots } from './catalog.ts'

const CURATED_SYNTAX: Record<string, Partial<Record<'dark' | 'light', SyntaxSlots>>> = {
  catppuccin: {
    dark: { fg: '#cdd6f4', comment: '#7f849c', keyword: '#cba6f7', string: '#a6e3a1', constant: '#fab387', entity: '#f9e2af', fn: '#89b4fa', tag: '#94e2d5', invalid: '#f38ba8' },
    light: { fg: '#4c4f69', comment: '#7c7f93', keyword: '#8839ef', string: '#40a02b', constant: '#fe640b', entity: '#df8e1d', fn: '#1e66f5', tag: '#179299', invalid: '#d20f39' },
  },
  'tokyo-night': {
    dark: { fg: '#c0caf5', comment: '#565f89', keyword: '#bb9af7', string: '#9ece6a', constant: '#ff9e64', entity: '#e0af68', fn: '#7aa2f7', tag: '#7dcfff', invalid: '#f7768e' },
  },
  dracula: {
    dark: { fg: '#f8f8f2', comment: '#6272a4', keyword: '#ff79c6', string: '#f1fa8c', constant: '#bd93f9', entity: '#ffb86c', fn: '#50fa7b', tag: '#8be9fd', invalid: '#ff5555' },
  },
  'rose-pine': {
    dark: { fg: '#e0def4', comment: '#908caa', keyword: '#3e8fb0', string: '#f6c177', constant: '#ea9a97', entity: '#9ccfd8', fn: '#c4a7e7', tag: '#eb6f92', invalid: '#eb6f92' },
    light: { fg: '#575279', comment: '#9893a5', keyword: '#286983', string: '#ea9d34', constant: '#d7827e', entity: '#56949f', fn: '#907aa9', tag: '#b4637a', invalid: '#b4637a' },
  },
  gruvbox: {
    dark: { fg: '#ebdbb2', comment: '#928374', keyword: '#fb4934', string: '#b8bb26', constant: '#d3869b', entity: '#fabd2f', fn: '#8ec07c', tag: '#fe8019', invalid: '#cc241d' },
    light: { fg: '#3c3836', comment: '#7c6f64', keyword: '#9d0006', string: '#79740e', constant: '#8f3f71', entity: '#b57614', fn: '#427b58', tag: '#af3a03', invalid: '#cc241d' },
  },
  nord: {
    dark: { fg: '#d8dee9', comment: '#616e88', keyword: '#81a1c1', string: '#a3be8c', constant: '#b48ead', entity: '#ebcb8b', fn: '#88c0d0', tag: '#8fbcbb', invalid: '#bf616a' },
  },
  everforest: {
    dark: { fg: '#d3c6aa', comment: '#859289', keyword: '#e67e80', string: '#a7c080', constant: '#d699b6', entity: '#dbbc7f', fn: '#7fbbb3', tag: '#83c092', invalid: '#e67e80' },
    light: { fg: '#5c6a72', comment: '#829181', keyword: '#f85552', string: '#8da101', constant: '#df69ba', entity: '#dfa000', fn: '#3a94c5', tag: '#35a77c', invalid: '#f85552' },
  },
  solarized: {
    dark: { fg: '#839496', comment: '#586e75', keyword: '#859900', string: '#2aa198', constant: '#d33682', entity: '#b58900', fn: '#268bd2', tag: '#cb4b16', invalid: '#dc322f' },
    light: { fg: '#657b83', comment: '#93a1a1', keyword: '#859900', string: '#2aa198', constant: '#d33682', entity: '#b58900', fn: '#268bd2', tag: '#cb4b16', invalid: '#dc322f' },
  },
  'night-owl': {
    dark: { fg: '#d6deeb', comment: '#637777', keyword: '#c792ea', string: '#ecc48d', constant: '#f78c6c', entity: '#ffcb8b', fn: '#82aaff', tag: '#7fdbca', invalid: '#ef5350' },
  },
  ayu: {
    dark: { fg: '#bfbdb6', comment: '#636a72', keyword: '#ff8f40', string: '#aad94c', constant: '#d2a6ff', entity: '#ffb454', fn: '#59c2ff', tag: '#39bae6', invalid: '#f07178' },
  },
  monokai: {
    dark: { fg: '#f8f8f2', comment: '#75715e', keyword: '#f92672', string: '#e6db74', constant: '#ae81ff', entity: '#fd971f', fn: '#a6e22e', tag: '#66d9ef', invalid: '#f92672' },
  },
  matrix: {
    dark: { fg: '#b5f5c6', comment: '#3b6b4a', keyword: '#00ff6a', string: '#7effa8', constant: '#4dff91', entity: '#a6ffc1', fn: '#00e676', tag: '#1de9b6', invalid: '#ff5252' },
  },
  one: {
    dark: { fg: '#abb2bf', comment: '#7f848e', keyword: '#c678dd', string: '#98c379', constant: '#d19a66', entity: '#e5c07b', fn: '#61afef', tag: '#56b6c2', invalid: '#e06c75' },
    light: { fg: '#383a42', comment: '#7c7e86', keyword: '#a626a4', string: '#50a14f', constant: '#986801', entity: '#c18401', fn: '#4078f2', tag: '#0184bc', invalid: '#e45649' },
  },
  github: {
    dark: { fg: '#e6edf3', comment: '#8b949e', keyword: '#ff7b72', string: '#a5d6ff', constant: '#79c0ff', entity: '#ffa657', fn: '#d2a8ff', tag: '#7ee787', invalid: '#ffa198' },
    light: { fg: '#1f2328', comment: '#6e7781', keyword: '#cf222e', string: '#0a3069', constant: '#0550ae', entity: '#953800', fn: '#8250df', tag: '#116329', invalid: '#82071e' },
  },
}

const DEFAULT_BASE_SYNTAX: Record<'dark' | 'light', SyntaxSlots> = {
  dark: CURATED_SYNTAX.github!.dark!,
  light: CURATED_SYNTAX.github!.light!,
}

export function resolveSyntaxSlots(def: KokoThemeDefinition | undefined): SyntaxSlots | null {
  if (!def || isDefaultKokoTheme(def)) return null
  const curated = CURATED_SYNTAX[def.id]?.[def.variant]
  const base = curated ?? {
    ...DEFAULT_BASE_SYNTAX[def.variant],
    fg: def.seed.ink,
    string: def.seed.semanticColors.diffAdded,
    invalid: def.seed.semanticColors.diffRemoved,
    keyword: def.seed.semanticColors.skill,
    fn: def.seed.accent,
  }
  return def.syntax ? { ...base, ...def.syntax } : base
}

function rgbaCss(hex: string, alpha: number): string {
  const rgb = parseHex(hex) ?? [180, 203, 255]
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha})`
}

function rgbCss(hex: string): string {
  const rgb = parseHex(hex) ?? [255, 255, 255]
  return `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`
}

export function deriveTerminalPalette(def: KokoThemeDefinition | undefined): TerminalPalette | null {
  if (!def || isDefaultKokoTheme(def)) return null
  const { surface, ink, accent, semanticColors } = def.seed
  const dark = def.variant === 'dark'
  const slots = resolveSyntaxSlots(def) ?? DEFAULT_BASE_SYNTAX[def.variant]
  const warn = dark ? '#f5b44a' : '#b45309'
  const cyan = slots.tag
  const green = semanticColors.diffAdded
  const red = semanticColors.diffRemoved
  const magenta = semanticColors.skill
  const blue = accent
  const dimBg = mixHexColors(surface, ink, dark ? 0.12 : 0.1)
  const brightBlack = mixHexColors(surface, ink, 0.45)
  const white = mixHexColors(surface, ink, 0.88)
  const lift = (hex: string) => mixHexColors(hex, dark ? '#ffffff' : '#000000', 0.18)

  return {
    foreground: rgbCss(ink),
    cursor: rgbCss(accent),
    selection: rgbaCss(accent, dark ? 0.25 : 0.2),
    ansi: [
      rgbCss(dark ? dimBg : ink),
      rgbCss(red),
      rgbCss(green),
      rgbCss(warn),
      rgbCss(blue),
      rgbCss(magenta),
      rgbCss(cyan),
      rgbCss(dark ? white : dimBg),
      rgbCss(brightBlack),
      rgbCss(lift(red)),
      rgbCss(lift(green)),
      rgbCss(lift(warn)),
      rgbCss(lift(blue)),
      rgbCss(lift(magenta)),
      rgbCss(lift(cyan)),
      rgbCss(dark ? ink : surface),
    ],
  }
}
