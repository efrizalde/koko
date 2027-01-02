// The file editor's find math: match options, replace expansion, and go to line parsing. Pure functions over the buffer
// text; `FileEditor.tsx` owns the bar, the selection, and applying edits as single undo steps.

export interface FindOptions { caseSensitive: boolean; wholeWord: boolean; regex: boolean }
export interface FileMatch { start: number; end: number; groups: (string | undefined)[] }

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Every match of `query` in `text`, capped at `cap`. An invalid pattern returns no matches and a short error to show,
 * never a silent empty result. Zero-width matches advance by one code point so patterns like `x*` cannot loop,
 * including before an astral character, where one code unit would land inside its surrogate pair.
 */
export function findMatches(text: string, query: string, options: FindOptions, cap = 10_000): { matches: FileMatch[]; error: string | null } {
  if (!query) return { matches: [], error: null }
  const source = options.regex ? query : escapeRegExp(query)
  const bounded = options.wholeWord ? `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])` : source
  let pattern: RegExp
  try {
    pattern = new RegExp(bounded, `gu${options.caseSensitive ? '' : 'i'}`)
  } catch {
    return { matches: [], error: 'Bad pattern' }
  }
  const matches: FileMatch[] = []
  for (let hit = pattern.exec(text); hit && matches.length < cap; hit = pattern.exec(text)) {
    matches.push({ start: hit.index, end: hit.index + hit[0].length, groups: hit.slice(1) })
    if (!hit[0].length) pattern.lastIndex += (text.codePointAt(hit.index) ?? 0) > 0xffff ? 2 : 1
  }
  return { matches, error: null }
}

/** The text one match becomes. Regex mode expands `$1` to `$99`, `$&` (the match), and `$$` (a literal dollar). */
export function expandReplacement(replacement: string, match: FileMatch, text: string, regex: boolean): string {
  if (!regex) return replacement
  return replacement.replace(/\$(\$|&|\d{1,2})/g, (whole, ref: string) => {
    if (ref === '$') return '$'
    if (ref === '&') return text.slice(match.start, match.end)
    const index = Number(ref)
    const group = match.groups[index - 1]
    // $0 names no group ($& is the whole match), so it stays literal like a
    // reference past the last group instead of vanishing from the replacement.
    return group ?? (index >= 1 && index <= match.groups.length ? '' : whole)
  })
}

/** The whole buffer with every match replaced, and how many there were. Uncapped: replace all means all. */
export function replaceAllText(text: string, query: string, replacement: string, options: FindOptions): { text: string; count: number; error: string | null } {
  const { matches, error } = findMatches(text, query, options, Number.POSITIVE_INFINITY)
  if (error || !matches.length) return { text, count: 0, error }
  let out = ''
  let at = 0
  for (const match of matches) {
    out += text.slice(at, match.start) + expandReplacement(replacement, match, text, options.regex)
    at = match.end
  }
  return { text: out + text.slice(at), count: matches.length, error: null }
}

export type GoToLine = { line: number; column: number } | { error: string }

/**
 * A go to line entry: `42`, `42:7`, `+5` or `-3` from the current line, or `50%` through the file. Anything else, or a
 * line outside the file, names the valid range instead of guessing.
 */
export function parseGoToLine(input: string, totalLines: number, currentLine: number): GoToLine {
  const range = `Line 1 to ${totalLines}`
  const entry = input.trim()
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(entry)
  if (percent) {
    const share = Number(percent[1])
    if (share > 100) return { error: range }
    return { line: Math.min(totalLines, Math.max(1, Math.round((share / 100) * totalLines))), column: 1 }
  }
  const relative = /^([+-])(\d+)$/.exec(entry)
  if (relative) {
    const line = currentLine + (relative[1] === '-' ? -1 : 1) * Number(relative[2])
    return line >= 1 && line <= totalLines ? { line, column: 1 } : { error: range }
  }
  const absolute = /^(\d+)(?::(\d+))?$/.exec(entry)
  if (!absolute) return { error: range }
  const line = Number(absolute[1])
  const column = absolute[2] ? Number(absolute[2]) : 1
  return line >= 1 && line <= totalLines && column >= 1 ? { line, column } : { error: range }
}

/** The offset of a 1-based line and column, clamped to the line's end. */
export function offsetOfLine(text: string, line: number, column: number): number {
  let at = 0
  for (let current = 1; current < line; current++) {
    const next = text.indexOf('\n', at)
    if (next < 0) return text.length
    at = next + 1
  }
  const end = text.indexOf('\n', at)
  return Math.min(at + column - 1, end < 0 ? text.length : end)
}
