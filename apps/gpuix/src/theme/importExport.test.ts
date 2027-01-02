import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { defaultBackgroundConfig } from '../background/model.ts'
import { createThemeShareString } from '../shared/lib/kit/theme/theme.logic.ts'
import { findTheme, wcagContrast } from './catalog.ts'
import { decodePngPixels, extractThemeFromGradient, extractThemeFromImageFile, extractThemeFromPixels } from './extractPalette.ts'
import { KOKO_SHARE_PREFIX, exportThemeShareString, importThemeFromText } from './importExport.ts'

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (const byte of buf) {
    c ^= byte
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([len, tag, data, crcBuf])
}

function makeTestPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const rows = Buffer.alloc(height * (width * 4 + 1))
  for (let y = 0; y < height; y++) {
    const start = y * (width * 4 + 1)
    rows[start] = 0
    for (let x = 0; x < width; x++) {
      const p = start + 1 + x * 4
      rows[p] = rgb[0]
      rows[p + 1] = rgb[1]
      rows[p + 2] = rgb[2]
      rows[p + 3] = 255
    }
  }
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))])
}

describe('theme import / export', () => {
  test('round-trips Koko share strings with optional background config', () => {
    const theme = findTheme('tokyo-night', 'dark')
    const bg = { ...defaultBackgroundConfig('dark'), kind: 'gradient' as const }
    const code = exportThemeShareString(theme, bg)
    expect(code.startsWith(KOKO_SHARE_PREFIX)).toBe(true)

    const imported = importThemeFromText(code)
    expect(imported.format).toBe('koko')
    expect(imported.theme.name).toBe('Tokyo Night')
    expect(imported.theme.variant).toBe('dark')
    expect(imported.theme.seed.surface).toBe(theme.seed.surface)
    expect(imported.background?.kind).toBe('gradient')
  })

  test('share codes keep id, description, and syntax, and never carry a local image path', () => {
    const theme = {
      ...findTheme('tokyo-night', 'dark'),
      id: 'ocean-2',
      name: 'Ocean',
      description: 'Deep water, quiet panels.',
      syntax: { keyword: '#bb9af7', string: '#9ece6a' },
    }
    const bg = {
      ...defaultBackgroundConfig('dark'),
      kind: 'gradient' as const,
      image: { path: '/home/someone/backgrounds/sea.png', label: 'Sea', fit: 'cover' as const },
    }
    const code = exportThemeShareString(theme, bg)
    expect(code).not.toContain('/home/someone')
    const imported = importThemeFromText(code)
    expect(imported.theme.id).toBe('ocean-2')
    expect(imported.theme.description).toBe('Deep water, quiet panels.')
    expect(imported.theme.syntax).toEqual({ keyword: '#bb9af7', string: '#9ece6a' })
    expect(imported.background?.kind).toBe('gradient')
    expect(imported.background?.image).toBeNull()

    const imageBg = { ...bg, kind: 'image' as const }
    const imageCode = exportThemeShareString(theme, imageBg)
    expect(imageCode).not.toContain('/home/someone')
    expect(importThemeFromText(imageCode).background).toBeUndefined()
  })

  test('an older share code cannot point the background at a path from another machine', () => {
    const theme = findTheme('tokyo-night', 'dark')
    const payload = {
      v: 1,
      id: 'ocean',
      name: 'Ocean',
      variant: 'dark',
      seed: theme.seed,
      syntax: { keyword: '#bb9af7', bogus: '#ffffff' },
      background: {
        ...defaultBackgroundConfig('dark'),
        kind: 'image',
        image: { path: '/home/someone/backgrounds/sea.png', label: 'Sea', fit: 'cover' },
      },
    }
    const imported = importThemeFromText(`${KOKO_SHARE_PREFIX}${JSON.stringify(payload)}`)
    expect(imported.background).toBeUndefined()
    expect(imported.theme.syntax).toEqual({ keyword: '#bb9af7' })
  })

  test('imports Codex share strings', () => {
    const mocha = findTheme('catppuccin', 'dark')
    const codexCode = createThemeShareString('dark', { codeThemeId: 'catppuccin', theme: mocha.seed })
    const imported = importThemeFromText(codexCode)
    expect(imported.format).toBe('codex')
    expect(imported.theme.variant).toBe('dark')
    expect(imported.theme.seed.accent).toBe('#cba6f7')
  })

  test('imports VS Code theme JSON', () => {
    const vscode = JSON.stringify({
      name: 'Lime Studio',
      type: 'dark',
      colors: {
        'editor.background': '#141914',
        'editor.foreground': '#eef2e6',
        'button.background': '#d8f795',
        'gitDecoration.addedResourceForeground': '#40c977',
        'gitDecoration.deletedResourceForeground': '#fa423e',
      },
      tokenColors: [
        { scope: ['comment'], settings: { foreground: '#6d7a69' } },
        { scope: 'keyword.control', settings: { foreground: '#c8e878' } },
      ],
    })
    const imported = importThemeFromText(vscode)
    expect(imported.format).toBe('vscode')
    expect(imported.theme.name).toBe('Lime Studio')
    expect(imported.theme.seed.accent).toBe('#d8f795')
    expect(imported.theme.syntax?.comment).toBe('#6d7a69')
    expect(imported.theme.syntax?.keyword).toBe('#c8e878')
  })

  test('imports VS Code short hex colors with an alpha digit', () => {
    const vscode = JSON.stringify({
      name: 'Short Hex',
      type: 'dark',
      colors: {
        'editor.background': '#141c',
        'editor.foreground': '#eeff',
        'button.background': '#d8f7',
      },
    })
    const imported = importThemeFromText(vscode)
    expect(imported.theme.seed.surface).toBe('#114411')
    expect(imported.theme.seed.ink).toBe('#eeeeff')
    expect(imported.theme.seed.accent).toBe('#dd88ff')
  })

  test('imports Zed theme JSON', () => {
    const zed = JSON.stringify({
      themes: [
        {
          name: 'Zed Carbon',
          appearance: 'dark',
          style: {
            background: '#161618',
            text: '#ececef',
            'text.accent': '#89b4fa',
            created: '#a6e3a1',
            deleted: '#f38ba8',
            syntax: { function: { color: '#7aa2f7' } },
          },
        },
      ],
    })
    const imported = importThemeFromText(zed)
    expect(imported.format).toBe('zed')
    expect(imported.theme.name).toBe('Zed Carbon')
    expect(imported.theme.seed.accent).toBe('#89b4fa')
    expect(imported.theme.syntax?.fn).toBe('#7aa2f7')
  })

  test('imports Ghostty config and Base16 YAML', () => {
    const ghostty = `
background = #1a1b26
foreground = #c0caf5
palette = 1=#f7768e
palette = 2=#9ece6a
palette = 4=#7aa2f7
palette = 5=#bb9af7
`
    const g = importThemeFromText(ghostty)
    expect(g.format).toBe('ghostty')
    expect(g.theme.seed.surface).toBe('#1a1b26')
    expect(g.theme.seed.accent).toBe('#7aa2f7')

    const base16 = `
scheme: "Base16 Lime"
base00: "151515"
base05: "f1f0ea"
base08: "fa423e"
base0B: "40c977"
base0D: "d8f795"
base0E: "ad7bf9"
`
    const b = importThemeFromText(base16)
    expect(b.format).toBe('base16')
    expect(b.theme.name).toBe('Base16 Lime')
    expect(b.theme.seed.accent).toBe('#d8f795')
  })

  test('throws plain errors on invalid input', () => {
    expect(() => importThemeFromText('')).toThrow()
    expect(() => importThemeFromText('koko-theme-v1:{broken')).toThrow()
    expect(() => importThemeFromText('hello world')).toThrow()
  })
})

describe('palette extraction', () => {
  test('extracts accessible dark and light themes from pixels, gradients, PNG, and SVG', () => {
    const pixels = new Uint8Array(16 * 4)
    for (let i = 0; i < 16; i++) {
      pixels[i * 4] = 180
      pixels[i * 4 + 1] = 240
      pixels[i * 4 + 2] = 90
      pixels[i * 4 + 3] = 255
    }
    for (const variant of ['dark', 'light'] as const) {
      const seeds = extractThemeFromPixels(pixels, 4, 4, 'rgba', variant)
      expect(wcagContrast(seeds.ink, seeds.surface)).toBeGreaterThanOrEqual(10)
      expect(wcagContrast(seeds.accent, seeds.surface)).toBeGreaterThanOrEqual(4.5)
    }

    const gradSeeds = extractThemeFromGradient(defaultBackgroundConfig('dark').gradient, 'dark')
    expect(wcagContrast(gradSeeds.ink, gradSeeds.surface)).toBeGreaterThanOrEqual(10)

    const dir = mkdtempSync(path.join(tmpdir(), 'koko-extract-'))
    try {
      const pngPath = path.join(dir, 'sample.png')
      writeFileSync(pngPath, makeTestPng(8, 8, [216, 247, 149]))
      const decoded = decodePngPixels(makeTestPng(8, 8, [216, 247, 149]))
      expect(decoded?.width).toBe(8)
      expect(decoded?.height).toBe(8)
      const fromPng = extractThemeFromImageFile(pngPath, 'dark')
      expect(fromPng).not.toBeNull()
      expect(wcagContrast(fromPng!.ink, fromPng!.surface)).toBeGreaterThanOrEqual(10)

      const svgPath = path.join(dir, 'sample.svg')
      writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#223344"/><circle fill="#7aa2f7"/></svg>')
      const fromSvg = extractThemeFromImageFile(svgPath, 'light')
      expect(fromSvg).not.toBeNull()
      expect(wcagContrast(fromSvg!.ink, fromSvg!.surface)).toBeGreaterThanOrEqual(10)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
