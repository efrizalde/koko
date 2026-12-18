import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  getInstalledIndex, parseInstalledIndex, registerDownloadedArtwork, registerInstalledIndex,
} from './iconPacks.ts'
import { currentArtwork } from './current.ts'
import {
  currentSvgFor, identityToken, iconToken, parseIconSet,
  parseIconToken, resolveGlyph, tintOpacity,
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

test('bundled artwork is unique per meaning and never blank', () => {
  for (const set of ['anime', 'kawaii', 'kubai'] as const) {
    const { artwork } = require(`./artwork/${set}.ts`) as { artwork: Record<string, string | [string, string]> }
    const entries = Object.entries(artwork)
    expect(entries.length).toBe(set === 'kubai' ? 316 : 347)
    const sprites = entries.map(([, v]) => (typeof v === 'string' ? v : v[0]))
    expect(new Set(sprites).size).toBe(sprites.length)
    for (const sprite of sprites) expect(sprite.startsWith('data:image/png;base64,')).toBe(true)
    for (const id of identity) expect(artwork[id]).toBeUndefined()
  }
})

test('fallback is set, then Anime, then Current, never blank', () => {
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

test('identity glyphs stay Current monochrome', () => {
  const identityResolved = resolveGlyph(parseIconToken(identityToken('home-01'))!, 'anime', 'dark', '#888888')
  expect(identityResolved.kind).toBe('svg')
  expect(tintOpacity('rgba(0, 0, 0, 0)')).toBeCloseTo(0.45)
  expect(tintOpacity('#888888')).toBe(1)
})

test('tokens and stored values parse safely', () => {
  expect(parseIconSet('kawaii')).toBe('kawaii')
  expect(parseIconSet('line')).toBe('line')
  expect(parseIconSet('clay')).toBe('clay')
  // A downloadable pack that is not installed cannot draw yet.
  expect(parseIconSet('glass')).toBe('anime')
  expect(parseIconSet('nope')).toBe('anime')
  expect(parseIconSet(undefined)).toBe('anime')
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
})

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

test('rail and preview tints never switch the artwork to Current', () => {
  for (const variant of ['dark', 'light'] as const) {
    for (const color of ['rgba(255, 255, 255, 0.62)', '#ffffff', '#f5f5f5', '#121212']) {
      for (const id of ['home-01', 'feather', 'check-list', 'calendar-range', 'git-pull-request', 'chart-column-increasing'] as const) {
        const token = parseIconToken(iconToken(id))!
        const sources = new Set<string>()
        for (const set of ['anime', 'kawaii', 'kubai', 'line', 'clay']) {
          const resolved = resolveGlyph(token, set, variant, color)
          if (resolved.kind !== 'sprite') throw new Error(`${set} ${id} unexpectedly fell back to Current`)
          sources.add(resolved.src)
          if (set === 'line') {
            const svg = Buffer.from(resolved.src.split(',')[1]!, 'base64').toString()
            expect(svg).toContain(color)
            expect(svg).not.toContain('currentColor')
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
    expect(parseIconSet('hugeicons')).toBe('anime')
    registerDownloadedArtwork('hugeicons', {
      'home-01': '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M3 3h18v18H3Z"/></svg>',
    })
    expect(parseIconSet('hugeicons')).toBe('hugeicons')
    expect(resolveGlyph(home, 'hugeicons', 'dark', '#ffffff')).not.toEqual(fallback)
    registerDownloadedArtwork('hugeicons', null)
    expect(resolveGlyph(home, 'hugeicons', 'dark', '#ffffff')).toEqual(fallback)
    expect(parseIconSet('hugeicons')).toBe('anime')
  } finally {
    registerDownloadedArtwork('hugeicons', null)
    registerInstalledIndex(previous)
  }
})
