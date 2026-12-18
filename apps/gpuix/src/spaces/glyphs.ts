// The editor's curated icons (`docs/specs/spaces.md` §7.4), keyed by the slugs the daemon stores.
// A slug this client does not know draws the name's initials.
import { identityGlyph } from '../icons.tsx'
import { SPACE_ICONS } from '../../../../packages/koko-client/src/spaces.ts'

export const SPACE_GLYPHS: Record<string, string> = {
  briefcase: identityGlyph('briefcase-01'),
  building: identityGlyph('building-03'),
  team: identityGlyph('user-group'),
  user: identityGlyph('user'),
  rocket: identityGlyph('rocket-01'),
  target: identityGlyph('target-01'),
  idea: identityGlyph('idea-01'),
  code: identityGlyph('source-code'),
  terminal: identityGlyph('command-line'),
  cpu: identityGlyph('cpu'),
  server: identityGlyph('server-stack-01'),
  database: identityGlyph('database-01'),
  robot: identityGlyph('robot-01'),
  atom: identityGlyph('atom-01'),
  lab: identityGlyph('test-tube-01'),
  book: identityGlyph('book-02'),
  pen: identityGlyph('pen-01'),
  paint: identityGlyph('paint-board'),
  camera: identityGlyph('camera-01'),
  music: identityGlyph('music-note-01'),
  game: identityGlyph('game-controller-03'),
  puzzle: identityGlyph('puzzle'),
  package: identityGlyph('package'),
  globe: identityGlyph('globe-02'),
  leaf: identityGlyph('leaf-01'),
  coffee: identityGlyph('coffee-01'),
  heart: identityGlyph('favourite'),
  star: identityGlyph('star'),
  flash: identityGlyph('flash'),
  shield: identityGlyph('shield-01'),
  wallet: identityGlyph('wallet-01'),
}

// Every grid slug has a glyph.
for (const slug of SPACE_ICONS) if (!SPACE_GLYPHS[slug]) throw new Error(`Missing space glyph for ${slug}`)
