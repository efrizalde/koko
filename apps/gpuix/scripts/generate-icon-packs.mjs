// Regenerate the icon pack manifest and the bundled Line and Clay artwork
// from the pinned source packages. Download the exact versions
// iconPacks.ts pins, extract them, and point this script at each root:
//
//   npm pack @withicons/static@0.6.0 @withicons/static-plus@0.6.0 \
//     kubai-icons-static@0.28.1 @hugeicons/core-free-icons@4.5.0
//   node --experimental-strip-types scripts/generate-icon-packs.mjs \
//     --withicons <static/package> --withicons-plus <static-plus/package> \
//     --kubai <kubai/package> --hugeicons <hugeicons/package>
//
// The sanitizer and canonical form come from src/icons/iconPacks.ts, so
// the manifest hashes cover exactly what the app verifies after a
// download. Anime, Kawaii, and Kubai ship as PNG sprites (artwork/) and
// Current as vendored silhouettes, so only their glyph counts are read
// here; Line and Clay ship as sanitized SVG strings.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ICON_PACK_DEFS, canonicalPackArtwork, hugeIconSvg, packGlyphName, sanitizeIconSvg,
} from '../src/icons/iconPacks.ts'
import { iconMeanings } from '../src/icons/meanings.ts'

const args = process.argv.slice(2)
const option = name => {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : null
}
const roots = {
  with: option('--withicons'),
  'with-plus': option('--withicons-plus'),
  kubai: option('--kubai'),
  huge: option('--hugeicons'),
}
for (const [source, root] of Object.entries(roots)) {
  if (!root || !existsSync(root)) {
    console.error(`missing package root for ${source}`)
    process.exit(1)
  }
}

const gpuixRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const meanings = Object.keys(iconMeanings)
const sha256 = text => createHash('sha256').update(text).digest('hex')

function glyphFile(pack, meaning) {
  const glyph = packGlyphName(pack, meaning)
  if (!glyph) return null
  switch (pack.source) {
    case 'with':
    case 'with-plus':
      return join(roots[pack.source], 'dist', 'svg', pack.style, `${glyph}.svg`)
    case 'kubai':
      return join(roots.kubai, pack.style, `${glyph}.svg`)
    case 'huge':
      return join(roots.huge, 'dist', 'esm', `${glyph}.js`)
    default:
      return null
  }
}

// House redraws that replace a source glyph whose contour collides with
// another meaning at control size. Line and Duo draw folder-add as the
// plain folder outline with a small plus inside, near-identical to the
// project folder beside it in the new chat picker; the badge breaking the
// folder outline keeps Add project distinct at 14 to 18 px, the way the
// Hugeicons and Koko Duotone sets already draw it.
const ARTWORK_OVERRIDES = {
  line: {
    'folder-add': '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 7.5 A2 2 0 0 1 4.5 5.5 H8.5 L10.5 7.5 H16 A2 2 0 0 1 18 9.5 V13.25 M13.25 18.5 H4.5 A2 2 0 0 1 2.5 16.5 V7.5"/><path d="M21.75 17.5 A4.25 4.25 0 1 1 13.25 17.5 A4.25 4.25 0 1 1 21.75 17.5 Z"/><path d="M17.5 15.5 V19.5"/><path d="M15.5 17.5 H19.5"/></svg>',
  },
  duo: {
    'folder-add': '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 7.5 A2 2 0 0 1 4.5 5.5 H8.5 L10.5 7.5 H16 A2 2 0 0 1 18 9.5 V16.5 A2 2 0 0 1 16 18.5 H4.5 A2 2 0 0 1 2.5 16.5 Z" fill="currentColor" fill-opacity="0.2" stroke="none" fill-rule="evenodd"/><path d="M21.75 17.5 A4.25 4.25 0 1 1 13.25 17.5 A4.25 4.25 0 1 1 21.75 17.5 Z" fill="currentColor" fill-opacity="0.2" stroke="none" fill-rule="evenodd"/><path d="M2.5 7.5 A2 2 0 0 1 4.5 5.5 H8.5 L10.5 7.5 H16 A2 2 0 0 1 18 9.5 V13.25 M13.25 18.5 H4.5 A2 2 0 0 1 2.5 16.5 V7.5"/><path d="M21.75 17.5 A4.25 4.25 0 1 1 13.25 17.5 A4.25 4.25 0 1 1 21.75 17.5 Z"/><path d="M17.5 15.5 V19.5" stroke="currentColor"/><path d="M15.5 17.5 H19.5" stroke="currentColor"/></svg>',
  },
}

function readPack(pack) {
  const artwork = {}
  const missing = []
  let size = 0
  for (const meaning of meanings) {
    const file = glyphFile(pack, meaning)
    if (!file) continue // Registry gap: Anime fallback, not missing source.
    if (!existsSync(file)) {
      missing.push(meaning)
      continue
    }
    const raw = readFileSync(file, 'utf8')
    size += Buffer.byteLength(raw)
    const svg = pack.source === 'huge' ? hugeIconSvg(raw) : sanitizeIconSvg(raw, pack.source)
    if (!svg) throw new Error(`${pack.id} ${meaning}: artwork failed sanitization`)
    artwork[meaning] = svg
  }
  if (missing.length > 0 && pack.source !== 'kubai') {
    throw new Error(`${pack.id}: source is missing ${missing.join(', ')}`)
  }
  Object.assign(artwork, ARTWORK_OVERRIDES[pack.id])
  return { artwork, missing, size }
}

const manifest = {}
const BUNDLED_PACKS = new Set(['line', 'hugeicons', 'duo', 'solid', 'bauhaus'])
const generatedArtwork = {}

for (const pack of ICON_PACK_DEFS) {
  if (pack.source === 'platform') {
    manifest[pack.id] = { size: 0, sha256: sha256(''), glyphCount: meanings.length, missing: [] }
    continue
  }
  const { artwork, missing, size } = readPack(pack)
  manifest[pack.id] = {
    size: pack.predownloaded ? 0 : size,
    sha256: sha256(canonicalPackArtwork(artwork)),
    glyphCount: Object.keys(artwork).length,
    missing,
  }
  if (BUNDLED_PACKS.has(pack.id)) generatedArtwork[pack.id] = artwork
  console.log(`${pack.id}: ${Object.keys(artwork).length}/${meanings.length} glyphs, ${size} bytes${missing.length ? `, missing ${missing.length}` : ''}`)
}

function artworkModule(pack, artwork) {
  const source = pack.source === 'huge'
    ? `free Stroke Rounded set ${pack.version}`
    : pack.source === 'with-plus'
      ? `@withicons/static-plus ${pack.version}, ${pack.style} style`
      : `@withicons/static ${pack.version}, ${pack.style} style`
  const license = pack.source === 'huge' ? 'MIT' : 'MIT, Copyright (c) 2026 with icons contributors'
  const lines = meanings
    .filter(meaning => artwork[meaning])
    .map(meaning => `  ${JSON.stringify(meaning)}: ${JSON.stringify(artwork[meaning])},`)
  return [
    `// Bundled ${pack.id} icon artwork, keyed by meaning (../meanings.ts), as`,
    `// sanitized SVG strings. Source: ${source} (${license}). Full notices: THIRD_PARTY_NOTICES.md. Generated by`,
    '// scripts/generate-icon-packs.mjs; edit the meaning registry and',
    '// regenerate rather than hand-editing artwork here. Loaded on demand by',
    '// ../iconSets.ts, only when this set is selected.',
    "import type { MeaningId } from '../meanings.ts'",
    '',
    'export const artwork: Partial<Record<MeaningId, string>> = {',
    ...lines,
    '}',
    '',
  ].join('\n')
}

for (const pack of ICON_PACK_DEFS) {
  if (generatedArtwork[pack.id]) {
    writeFileSync(join(gpuixRoot, 'src/icons/artwork', `${pack.id}.ts`), artworkModule(pack, generatedArtwork[pack.id]))
  }
}

const manifestLines = ICON_PACK_DEFS.map(pack => {
  const entry = manifest[pack.id]
  return `  ${JSON.stringify(pack.id)}: { size: ${entry.size}, sha256: ${JSON.stringify(entry.sha256)}, glyphCount: ${entry.glyphCount}, missing: ${JSON.stringify(entry.missing)} },`
})
writeFileSync(join(gpuixRoot, 'src/icons/iconPackManifest.ts'), [
  '// Generated by scripts/generate-icon-packs.mjs from the pinned source',
  '// packages. Do not hand-edit: size is the download size in bytes,',
  '// sha256 covers the canonical assembled artwork, glyphCount is how many',
  '// of the 351 meanings the pack draws natively, and missing names the',
  '// registry meanings the source variant has no glyph for (those fall',
  '// back to Anime, then Current).',
  'export interface IconPackManifestEntry {',
  '  size: number',
  '  sha256: string',
  '  glyphCount: number',
  '  missing: readonly string[]',
  '}',
  '',
  'export const ICON_PACK_MANIFEST: Record<string, IconPackManifestEntry> = {',
  ...manifestLines,
  '}',
  '',
].join('\n'))
console.log('manifest and bundled artwork written')
