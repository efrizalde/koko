// Math in Markdown (#75): where display formulas and `math` fences sit in a document, and how inline
// formulas are told apart from prices. Pure text work, shared by the transcript and every Markdown
// preview. Display math is split out for typesetting; inline math is rewritten to a code span (the
// styled native text a single native Markdown node can carry) until inline typesetting can sit on
// the text baseline. Nothing here typesets: a renderer takes the TeX a segment carries.

/** A piece of a Markdown document: prose to draw as Markdown, or a display formula to typeset. */
export type MathSegment =
  | { kind: 'markdown'; text: string }
  /** `tex` is the formula; `source` is what the reader wrote (delimiters kept for `$$`, the body for a fence), which the source view shows and Copy reads. */
  | { kind: 'math'; tex: string; source: string; fence: boolean }

export const DISPLAY_TEX_LIMIT = 8192
export const INLINE_TEX_LIMIT = 1024

/** The fence tag that means math. */
export function isMathLanguage(language?: string): boolean {
  return (language ?? '').trim().split(/\s+/)[0]!.toLowerCase() === 'math'
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const DISPLAY_OPEN = /^ {0,3}\$\$(.*)$/

/** A cheap test that comes before any splitting: most Markdown has no math and is left alone. */
export function hasMath(source: string): boolean {
  return source.includes('$') || /(?:`{3,}|~{3,})[ \t]*math\b/im.test(source)
}

/** The closing `$$` on a line at or after `from`, or -1. An escaped `\$$` is TeX, not a delimiter. */
function displayClose(line: string, from: number): number {
  for (let i = line.indexOf('$$', from); i >= 0; i = line.indexOf('$$', i + 1)) if (line[i - 1] !== '\\') return i
  return -1
}

/**
 * `source` cut at its display formulas: `$$...$$` blocks (opened at the start of a line, possibly
 * spanning lines), same-line `$$...$$` inside a paragraph, and top-level `math` fences. Math inside
 * another fence stays in the Markdown, where its own block draws it. A display block still open at
 * the end (a reply still streaming) stays prose until its closing `$$` arrives, so partial
 * delimiters never flash a broken formula. Every other character stays in the `markdown` segments,
 * in order: footnote definitions and references outside math are untouched, and a footnote
 * look-alike inside math is part of the TeX.
 */
export function splitMath(source: string): MathSegment[] {
  if (!hasMath(source)) return [{ kind: 'markdown', text: source }]
  const lines = source.split('\n')
  const segments: MathSegment[] = []
  let prose: string[] = []
  const flush = () => {
    const text = prose.join('\n')
    if (text) segments.push({ kind: 'markdown', text })
    prose = []
  }
  const pushMath = (tex: string, written: string, fence: boolean) => {
    flush()
    segments.push({ kind: 'math', tex, source: written, fence })
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fence = FENCE.exec(line)
    if (fence && !(fence[1]![0] === '`' && fence[2]!.includes('`'))) {
      const marker = fence[1]!
      let close = i + 1
      while (close < lines.length) {
        const end = FENCE.exec(lines[close]!)
        if (end && end[1]![0] === marker[0] && end[1]!.length >= marker.length && !end[2]!.trim()) break
        close++
      }
      const body = lines.slice(i + 1, close)
      if (isMathLanguage(fence[2]) && body.join('\n').length <= DISPLAY_TEX_LIMIT) pushMath(body.join('\n'), body.join('\n'), true)
      else prose.push(...lines.slice(i, Math.min(close + 1, lines.length)))
      i = close
      continue
    }
    const open = DISPLAY_OPEN.exec(line)
    if (open) {
      const rest = open[1]!
      const sameLine = displayClose(rest, 0)
      if (sameLine >= 0) {
        const tex = rest.slice(0, sameLine)
        // The same flanking guard as inline: `$$5 and $$10` is prices, not a formula.
        const afterClose = rest[sameLine + 2]
        if (tex.trim() && !/^\s|\s$/.test(tex) && !(afterClose !== undefined && /[0-9]/.test(afterClose)) && tex.length <= DISPLAY_TEX_LIMIT) {
          pushMath(tex, `$$${tex}$$`, false)
          const after = rest.slice(sameLine + 2)
          // What follows the closing delimiter is its own line now: it may carry another formula.
          if (after.trim()) lines.splice(i + 1, 0, after)
          continue
        }
      } else {
        // Multiline: gather until a line carries the closing delimiter.
        const body = [rest]
        let close = i + 1
        let tex: string | null = null
        let tail = ''
        while (close < lines.length) {
          const at = displayClose(lines[close]!, 0)
          if (at >= 0) {
            body.push(lines[close]!.slice(0, at))
            tail = lines[close]!.slice(at + 2)
            tex = body.join('\n')
            break
          }
          body.push(lines[close]!)
          if (body.join('\n').length > DISPLAY_TEX_LIMIT) break
          close++
        }
        if (tex !== null && tex.trim() && tex.length <= DISPLAY_TEX_LIMIT) {
          pushMath(tex, `$$${tex}$$`, false)
          if (tail.trim()) lines.splice(close + 1, 0, tail)
          i = close
          continue
        }
      }
      prose.push(line)
      continue
    }
    // A same-line `$$...$$` inside a paragraph: the opening delimiter stands apart from the word
    // before it and the closing one from the word after, so prices like `$$5 and $$10` (closing
    // delimiter hard against a digit, content ending in a space) stay prose.
    const inline = sameLineDisplay(line)
    if (inline) {
      if (inline.before.trim()) prose.push(inline.before)
      pushMath(inline.tex, `$$${inline.tex}$$`, false)
      if (inline.after.trim()) lines.splice(i + 1, 0, inline.after)
      continue
    }
    prose.push(line)
  }
  flush()
  return segments.length ? segments : [{ kind: 'markdown', text: source }]
}

function sameLineDisplay(line: string): { before: string; tex: string; after: string } | null {
  for (let at = line.indexOf('$$'); at >= 0; at = line.indexOf('$$', at + 1)) {
    if (line[at - 1] === '\\' || line[at - 1] !== undefined && !/[\s(]/.test(line[at - 1]!)) continue
    const close = displayClose(line, at + 2)
    if (close < 0) return null
    const tex = line.slice(at + 2, close)
    if (!tex.trim() || tex.length > DISPLAY_TEX_LIMIT || /^\s|\s$/.test(tex)) continue
    const after = line[close + 2]
    if (after !== undefined && /[0-9A-Za-z]/.test(after)) continue
    return { before: line.slice(0, at), tex, after: line.slice(close + 2) }
  }
  return null
}

/**
 * Inline `$...$` in one Markdown segment rewritten to code spans, so a formula reads as styled
 * native text inside the paragraph. The currency guard follows the usual flanking rules: an opening
 * `$` is not escaped, not glued to a word before it, and not followed by a space; a closing `$` is
 * not preceded by a space and not followed by a digit. That keeps "$5 and $10", "costs $3.50" and
 * "$100-$200" plain while "$5 for $x$ items" still finds its formula. Code spans, fenced code and
 * indented code are never rewritten, `\$` stays escaped, `$$` is display syntax (left to
 * `splitMath`), and an unclosed `$` (a reply still streaming) stays literal.
 */
export function rewriteInlineMath(text: string): string {
  if (!text.includes('$')) return text
  const lines = text.split('\n')
  const out: string[] = []
  let fence = ''
  let indentedCode = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const marker = FENCE.exec(line)
    if (fence) {
      out.push(line)
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = ''
      continue
    }
    if (marker && !(marker[1]![0] === '`' && marker[2]!.includes('`'))) {
      fence = marker[1]!
      out.push(line)
      continue
    }
    // An indented block after a blank line is code; its dollars are code too.
    if (/^ {4}/.test(line) && (indentedCode || i === 0 || !lines[i - 1]!.trim())) {
      indentedCode = true
      out.push(line)
      continue
    }
    if (line.trim()) indentedCode = false
    out.push(rewriteLine(line))
  }
  return out.join('\n')
}

function rewriteLine(line: string): string {
  let out = ''
  let i = 0
  while (i < line.length) {
    const ch = line[i]!
    if (ch === '\\' && (line[i + 1] === '$' || line[i + 1] === '`')) {
      out += line.slice(i, i + 2)
      i += 2
      continue
    }
    if (ch === '`') {
      // A code span: copy through its closing run of the same length. An unmatched run is literal text.
      let run = 0
      while (line[i + run] === '`') run++
      const close = codeSpanClose(line, i + run, run)
      const end = close < 0 ? i + run : close + run
      out += line.slice(i, end)
      i = end
      continue
    }
    if (ch === ']' && line[i + 1] === '(') {
      // A link destination: dollars in a URL are the URL's, never a formula's.
      const end = line.indexOf(')', i + 2)
      const stop = end < 0 ? line.length : end + 1
      out += line.slice(i, stop)
      i = stop
      continue
    }
    if (ch === '$' && line[i + 1] === '$') {
      out += '$$'
      i += 2
      continue
    }
    if (ch === '$' && opensInline(line, i)) {
      const close = inlineClose(line, i + 1)
      if (close > 0) {
        out += `\`${line.slice(i + 1, close)}\``
        i = close + 1
        continue
      }
    }
    out += ch
    i++
  }
  return out
}

function codeSpanClose(line: string, from: number, run: number): number {
  for (let i = from; i < line.length; i++) {
    if (line[i] !== '`') continue
    let n = 0
    while (line[i + n] === '`') n++
    if (n === run) return i
    i += n - 1
  }
  return -1
}

function opensInline(line: string, at: number): boolean {
  const before = line[at - 1]
  if (before !== undefined && /[0-9A-Za-z$\\]/.test(before)) return false
  const next = line[at + 1]
  return next !== undefined && !/\s/.test(next)
}

/** The closing `$` for an opening at `from - 1`, or -1. The first `$` met decides: if it cannot close (space before it, digit after), this opening has no formula. */
function inlineClose(line: string, from: number): number {
  for (let i = from; i < line.length && i - from <= INLINE_TEX_LIMIT; i++) {
    const ch = line[i]!
    if (ch === '`') return -1
    if (ch === '\\') {
      i++
      continue
    }
    if (ch !== '$') continue
    if (/\s/.test(line[i - 1]!)) return -1
    const next = line[i + 1]
    if (next !== undefined && /[0-9]/.test(next)) return -1
    return i > from ? i : -1
  }
  return -1
}
