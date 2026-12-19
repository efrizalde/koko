import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  getInstalledIndex, iconPack, parseInstalledIndex, registerDownloadedArtwork, registerInstalledIndex,
} from './iconPacks.ts'
import { currentArtwork } from './current.ts'
import {
  currentSvgFor, identityToken, iconToken, parseIconSet,
  parseIconToken, resolveGlyph, resolvePackSvg, tintOpacity,
} from './iconSets.ts'
import { iconMeanings, type MeaningId } from './meanings.ts'

const meanings = Object.entries(iconMeanings) as [MeaningId, (typeof iconMeanings)[MeaningId]][]
const identity = meanings.filter(([, m]) => m.anime === null).map(([id]) => id)

test('registry covers every meaning in Anime except identity marks', () => {
  expect(meanings.length).toBe(351)
  expect(identity.sort()).toEqual(['apple', 'github', 'github-01', 'windows-new'])
  expect(meanings.filter(([, m]) => m.anime !== null).length).toBe(347)
  expect(meanings.filter(([, m]) => m.kubai !== null).length).toBe(316)
  for (const [id] of meanings) expect(currentArtwork[id]).toContain('<svg')
})

test('no glyph shape is shared by two meanings in a bundled set', () => {
  for (const set of ['anime', 'kubai'] as const) {
    const names = meanings.map(([, m]) => m[set]).filter(Boolean)
    expect(new Set(names).size).toBe(names.length)
  }
})

for (const set of ['anime', 'kawaii', 'kubai'] as const) {
  test(`bundled ${set} artwork is unique per meaning and never blank`, () => {
    const { artwork } = require(`./artwork/${set}.ts`) as { artwork: Record<string, string | [string, string]> }
    const entries = Object.entries(artwork)
    expect(entries.length).toBe(set === 'kubai' ? 316 : 347)
    const sprites = entries.map(([, v]) => (typeof v === 'string' ? v : v[0]))
    expect(new Set(sprites).size).toBe(sprites.length)
    for (const sprite of sprites) expect(sprite.startsWith('data:image/png;base64,')).toBe(true)
    for (const id of identity) expect(artwork[id]).toBeUndefined()
  })
}

test('fallback is set, then Anime, then Koko Duotone, never blank', () => {
  const kubaiGap = meanings.find(([, m]) => m.kubai === null && m.anime !== null)![0]
  const fromKubai = resolveGlyph(parseIconToken(iconToken(kubaiGap))!, 'kubai', 'dark', '#888888')
  expect(fromKubai.kind).toBe('sprite')
  const fromCurrent = resolveGlyph(parseIconToken(iconToken(kubaiGap))!, 'current', 'dark', '#888888')
  expect(fromCurrent.kind).toBe('svg')
  for (const [id] of meanings) {
    for (const set of ['anime', 'kawaii', 'kubai', 'current', 'line', 'clay'] as const) {
      const resolved = resolveGlyph(parseIconToken(iconToken(id))!, set, 'dark', '#888888')
      expect(resolved.kind === 'sprite' ? resolved.src.length : resolved.source.length).toBeGreaterThan(50)
    }
  }
})

test('identity glyphs stay Koko Duotone monochrome', () => {
  const identityResolved = resolveGlyph(parseIconToken(identityToken('home-01'))!, 'anime', 'dark', '#888888')
  expect(identityResolved.kind).toBe('svg')
  expect(tintOpacity('rgba(0, 0, 0, 0)')).toBeCloseTo(0.45)
  expect(tintOpacity('#888888')).toBe(1)
})

test('tokens and stored values parse safely', () => {
  expect(parseIconSet('anime')).toBe('anime')
  expect(parseIconSet('current')).toBe('current')
  expect(iconPack('current')?.name).toBe('Koko Duotone')
  expect(parseIconSet('kawaii')).toBe('kawaii')
  expect(parseIconSet('line')).toBe('line')
  expect(parseIconSet('clay')).toBe('clay')
  // A downloadable pack that is not installed cannot draw yet.
  expect(parseIconSet('glass')).toBe('line')
  expect(parseIconSet('nope')).toBe('line')
  expect(parseIconSet(undefined)).toBe('line')
  expect(parseIconToken(iconToken('home-01', 2))).toEqual({ meaning: 'home-01', stroke: '2', identity: false })
  expect(parseIconToken(identityToken('home-01'))?.identity).toBe(true)
  expect(parseIconToken('<svg></svg>')).toBeNull()
  expect(currentSvgFor('<svg></svg>')).toBe('<svg></svg>')
  expect(currentSvgFor(iconToken('home-01'))).toContain('<svg')
})

test('status meanings own distinct contours in every set', () => {
  const status = ['hourglass', 'octagon-x', 'alert-02', 'check-check', 'radar-02'] as const
  for (const id of status) expect(iconMeanings[id]).toBeDefined()
  const anime = status.map((id) => iconMeanings[id].anime)
  expect(new Set(anime).size).toBe(status.length)
})

test('no legacy icon dependency references remain in desktop source', () => {
  const src = join(import.meta.dir, '..')
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(ts|tsx)$/.test(entry.name)) files.push(path)
    }
  }
  walk(src)
  // The legacy package is not a dependency or an import anywhere; the
  // downloadable Hugeicons pack references its CDN files by URL only
  // (iconPacks.ts), which is artwork fetched on demand, not a bundle dep.
  const legacy = ['@huge', 'icons'].join('')
  const hits = files.filter((f) => !f.endsWith('iconPacks.ts')
    && readFileSync(f, 'utf8').toLowerCase().includes(legacy))
  expect(hits).toEqual([])
}, 15_000) // A cold scan of the full desktop source tree can exceed 5s on Windows.

test('the desktop bundle includes each lazy artwork module', async () => {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, 'iconSets.ts')],
    target: 'bun',
    metafile: true,
  })
  const modules = Object.keys(build.metafile!.inputs).map(path => path.replaceAll('\\', '/'))
  for (const set of ['anime', 'kawaii', 'kubai', 'line', 'clay']) {
    expect(modules.some(path => path.endsWith(`artwork/${set}.ts`))).toBe(true)
  }
})

test('rail and preview tints never switch the artwork to Koko Duotone', () => {
  for (const variant of ['dark', 'light'] as const) {
    for (const color of ['rgba(255, 255, 255, 0.62)', '#ffffff', '#f5f5f5', '#121212']) {
      for (const id of ['home-01', 'feather', 'check-list', 'calendar-range', 'git-pull-request', 'chart-column-increasing'] as const) {
        const token = parseIconToken(iconToken(id))!
        const sources = new Set<string>()
        for (const set of ['anime', 'kawaii', 'kubai', 'line', 'clay']) {
          const resolved = resolveGlyph(token, set, variant, color)
          if (set === 'line') {
            expect(resolved.kind).toBe('svg')
            if (resolved.kind === 'svg') {
              expect(resolved.source).toContain('currentColor')
              expect(resolved.source).not.toBe(currentArtwork[id])
              sources.add(resolved.source)
            }
          } else {
            expect(resolved.kind).toBe('sprite')
            if (resolved.kind === 'sprite') sources.add(resolved.src)
          }
        }
        expect(sources.size).toBe(iconMeanings[id].kubai === null ? 4 : 5)
      }
    }
  }
})

test('a downloaded set needs both its index entry and verified artwork', () => {
  const previous = getInstalledIndex()
  const home = parseIconToken(iconToken('home-01'))!
  const fallback = resolveGlyph(home, 'anime', 'dark', '#ffffff')
  try {
    registerInstalledIndex(parseInstalledIndex(JSON.stringify({
      packs: { hugeicons: { version: '4.5.0', sha256: 'test' } },
    })))
    expect(parseIconSet('hugeicons')).toBe('line')
    registerDownloadedArtwork('hugeicons', {
      'home-01': '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M3 3h18v18H3Z"/></svg>',
    })
    expect(parseIconSet('hugeicons')).toBe('hugeicons')
    expect(resolveGlyph(home, 'hugeicons', 'dark', '#ffffff')).not.toEqual(fallback)
    registerDownloadedArtwork('hugeicons', null)
    expect(resolveGlyph(home, 'hugeicons', 'dark', '#ffffff')).toEqual(fallback)
    expect(parseIconSet('hugeicons')).toBe('line')
  } finally {
    registerDownloadedArtwork('hugeicons', null)
    registerInstalledIndex(previous)
  }
})

test('thin strokes use a stable native mask while multicolour fills stay intact', () => {
  const stroke = '<svg viewBox="0 0 24 24"><path stroke="currentColor" stroke-width="1.3" stroke-opacity="0.5" d="M2 2L18 18"/></svg>'
  for (const id of ['sketch', 'line', 'hugeicons', 'kubai-line', 'duo']) {
    for (const color of ['#111111', 'rgba(255, 255, 255, 0.62)']) {
      expect(resolvePackSvg(stroke, iconPack(id)!, color)).toEqual({ kind: 'svg', source: stroke })
    }
  }
  const mixed = '<svg viewBox="0 0 24 24" fill="currentColor"><path fill="#FFFFFF" d="M2 2L18 18"/></svg>'
  for (const id of ['pixel', 'clay']) {
    const result = resolvePackSvg(mixed, iconPack(id)!, '#123456')
    if (result.kind !== 'sprite') throw new Error(`${id} lost its fixed fills`)
    const svg = Buffer.from(result.src.split(',')[1]!, 'base64').toString()
    expect(svg).toBe(id === 'pixel' ? mixed.replace('currentColor', '#123456') : mixed)
  }
})
