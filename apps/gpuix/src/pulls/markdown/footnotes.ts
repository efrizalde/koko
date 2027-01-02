// Footnote syntax kept out of collapsed comment previews. A preview truncates the raw comment
// body, so footnote references (`[^1]`) and definitions (`[^1]: …`) would read as noise.
// `withoutFootnotes` derives the preview source the way the full renderer reads the body:
// definitions (with their indented continuations) never appear and references are omitted,
// while fenced code and inline code spans keep their text exactly. Bodies without footnotes
// come back unchanged; the expanded comment always renders the original source.

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const DEFINITION = /^ {0,3}(?:> ?)*\[\^([^\]\n]+)\]:/
const QUOTE = /^ {0,3}(?:> ?)+/
const CONTINUATION = /^(?: {4}|\t)/
const REFERENCE = /\[\^([^\]\n]+)\]/g

/** The line with any blockquote markers removed, for definition matching. */
const dequote = (line: string) => line.replace(QUOTE, '')

/** A footnote label the renderer would accept: non-empty, no surrounding space. */
const label = (raw: string) => raw.trim() === raw && raw.length > 0

/** Whether the lines after `start` continue a definition: indented, with blanks between. */
function continues(lines: string[], start: number): number {
  let end = start
  for (let i = start; i < lines.length; i++) {
    const line = dequote(lines[i]!)
    if (CONTINUATION.test(line)) { end = i + 1; continue }
    if (line.trim() === '') continue
    break
  }
  return end
}

/** Whether the character at `i` is backslash escaped: an odd run of backslashes before it. */
const escaped = (line: string, i: number) => {
  let run = 0
  while (line[i - 1 - run] === '\\') run++
  return run % 2 === 1
}

/** References omitted outside inline code spans; a space left before punctuation goes too. */
function omitReferences(line: string): string {
  let out = ''
  let i = 0
  while (i < line.length) {
    if (line[i] === '`') {
      let tickLen = 0
      while (line[i + tickLen] === '`') tickLen++
      const opener = line.slice(i, i + tickLen)
      const close = line.indexOf(opener, i + tickLen)
      const end = close === -1 ? line.length : close + tickLen
      out += line.slice(i, end)
      i = end
      continue
    }
    if (line[i] === '[' && line[i + 1] === '^' && !escaped(line, i) && !(line[i - 1] === '!' && !escaped(line, i - 1))) {
      REFERENCE.lastIndex = i
      const match = REFERENCE.exec(line)
      if (match && match.index === i && label(match[1]!) && line[i + match[0].length] !== '(') {
        i += match[0].length
        if (out.endsWith(' ') && /[.,;:!?)\]]/.test(line[i] ?? '')) out = out.slice(0, -1)
        continue
      }
    }
    out += line[i]
    i++
  }
  return out
}

/** The comment source with footnote definitions removed and references omitted, for previews. */
export function withoutFootnotes(source: string): string {
  if (!source.includes('[^')) return source
  const lines = source.split('\n')
  const kept: string[] = []
  let fence: string | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fenceMatch = FENCE.exec(line)
    if (fence) {
      kept.push(line)
      if (fenceMatch && fenceMatch[1]![0] === fence[0] && fenceMatch[1]!.length >= fence.length) fence = null
      continue
    }
    if (fenceMatch) { fence = fenceMatch[1]!; kept.push(line); continue }
    const definition = DEFINITION.exec(line)
    if (definition && label(definition[1]!)) {
      let end = continues(lines, i + 1)
      // A blank separator after the block goes too when one already precedes it.
      if (dequote(kept[kept.length - 1] ?? 'x').trim() === '' && (lines[end] ?? 'x').trim() === '') end++
      i = end - 1
      continue
    }
    kept.push(omitReferences(line))
  }
  return kept.join('\n')
}
