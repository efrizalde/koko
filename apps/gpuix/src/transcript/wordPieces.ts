import { graphemeClusters } from '../../../../packages/koko-client/src/text.ts'

// Long words in a sent message (ADE-118): the bubble's sentence is a wrapping row of word nodes (`InlineTokens.tsx`), so a
// word longer than a line, a tracking URL or a key, is drawn as short pieces the row can wrap between, its
// `overflow-wrap: anywhere`. Kept apart from the component so it can be tested without the renderer.

/** Words up to this long stay one piece. */
export const LONG_WORD = 20
/** The longest piece of a long word: about 65 px of body text, the most a wrapped line can fall short of its edge. */
export const PIECE = 8

/**
 * Letters that kern tightly with their neighbours (`LW`, `AV`, `To`, `ry`, …). Each piece is its own text node, so a cut
 * between two of them loses the kerning and shows as a gap that reads like a space; cuts avoid them.
 */
const TIGHT = /[AFJKLPTVWXYfjkrtvwxy]/
const LETTER = /[A-Za-z]/
/** Two letters, at least one of which kerns tightly: a cut between them would show. */
export function tightPair(a: string, b: string): boolean {
  return LETTER.test(a) && LETTER.test(b) && (TIGHT.test(a) || TIGHT.test(b))
}

/** A run without punctuation in chunks of at most `PIECE`, each cut moved up to 3 characters earlier to a loose pair. A cut never lands inside a character, so a joined emoji or combining mark stays whole in its piece. */
function runChunks(run: string): string[] {
  const clusters = graphemeClusters(run)
  const prefix = [0]
  for (const cluster of clusters) prefix.push(prefix[prefix.length - 1]! + cluster.length)
  const chunks: string[] = []
  let start = 0
  while (prefix[clusters.length]! - prefix[start]! > PIECE) {
    let end = start
    while (end < clusters.length && (end === start || prefix[end + 1]! - prefix[start]! <= PIECE)) end++
    let cut = end
    for (let at = end; at > start + 1 && prefix[at]! - prefix[start]! > PIECE - 4; at--) {
      if (!tightPair(clusters[at - 1]!, clusters[at]!)) { cut = at; break }
    }
    chunks.push(clusters.slice(start, cut).join(''))
    start = cut
  }
  chunks.push(clusters.slice(start).join(''))
  return chunks
}

/**
 * A word cut into pieces the row may wrap between: after URL punctuation (`/`, `?`, `&`, `=`, …), short neighbours merged,
 * and runs without any cut every `PIECE` characters or a little before, between letters that don't kern (`TIGHT`). Joined,
 * the pieces are the word. Short words come back whole.
 */
export function wordPieces(word: string): string[] {
  if (word.length <= LONG_WORD) return [word]
  const pieces: string[] = []
  let current = ''
  for (const part of word.split(/(?<=[/?&=#%\-_.,;:+~@!|\\])/)) {
    for (const chunk of runChunks(part)) {
      if (current && current.length + chunk.length > PIECE) { pieces.push(current); current = '' }
      current += chunk
    }
  }
  if (current) pieces.push(current)
  return pieces
}
