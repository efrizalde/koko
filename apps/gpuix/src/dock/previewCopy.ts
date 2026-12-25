// Copying a whole rendered Markdown preview (#773). A long preview only keeps
// nearby sections painted, so Select All followed by copy silently copies
// just those sections. When Select All was pressed in the preview, the copy
// chord swaps the preview's painted chunk inside the native selection for
// the file's full current source, keeping any selected text outside the
// preview on either side. A selection made any other way is untouched.

/** A source line as the rendered preview's selection text reads it: markers off, spacing folded. */
function matchLine(line: string): string {
  // Fences, table separators, rules, setext underlines, and reference
  // definitions paint no selectable text of their own.
  if (/^\s*(?:```|~~~)/.test(line)) return ''
  if (/^\s*(?:[|:\s-]*-[|:\s-]*|=+)\s*$/.test(line)) return ''
  if (/^\s{0,3}\[[^\]]+\]:\s*\S+/.test(line)) return ''
  return line
    .replace(/^\s*(?:>\s?)+/, '')
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/\s+#+\s*$/, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) =>
      ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' })[entity] ?? entity)
    .replace(/\|/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

interface Token {
  text: string
  /** Offset in the selection; source tokens carry 0. */
  start: number
  end: number
}

/** A word as both sides read it: smart punctuation folded, edge markers off. */
function tokenText(raw: string): string {
  return raw
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/^[*_~`#[\](){}<>"'.,;:!?|\\/+-]+/, '')
    .replace(/[*_~`#[\](){}<>"'.,;:!?|\\/+-]+$/, '')
}

function sourceTokens(source: string): Token[] {
  const tokens: Token[] = []
  for (const line of source.split('\n')) {
    for (const raw of matchLine(line).split(/\s+/)) {
      const text = tokenText(raw)
      if (text) tokens.push({ text, start: 0, end: 0 })
    }
  }
  return tokens
}

function selectionTokens(selection: string): Token[] {
  const tokens: Token[] = []
  for (const match of selection.matchAll(/\S+/g)) {
    const text = tokenText(match[0])
    if (text) tokens.push({ text, start: match.index, end: match.index + match[0].length })
  }
  return tokens
}

interface Run {
  from: number
  to: number
  sourceFrom: number
  sourceTo: number
  chars: number
}

/** The longest word run the selection and the source share, matched on rendered text. */
function longestRun(picked: Token[], lines: Token[]): Run | null {
  // A chunk painted in a small window may anchor on only a word or two.
  for (let width = Math.min(3, picked.length, lines.length); width >= 1; width--) {
    const run = runOfWidth(picked, lines, width)
    if (!run) continue
    if (width === 3) return run
    // A one or two word anchor must be distinctive, not a word the file
    // repeats everywhere, or unrelated text would splice the file into it.
    const key = gramKey(picked, run.from, width)
    let copies = 0
    for (let at = 0; at + width <= lines.length && copies <= 2; at++) {
      if (gramKey(lines, at, width) === key) copies++
    }
    if (copies <= 2) return run
  }
  return null
}

function gramKey(tokens: Token[], at: number, width: number): string {
  let key = tokens[at]!.text
  for (let i = 1; i < width; i++) key += `\0${tokens[at + i]!.text}`
  return key
}

function runOfWidth(picked: Token[], lines: Token[], width: number): Run | null {
  const starts = new Map<string, number[]>()
  for (let at = 0; at + width <= lines.length; at++) {
    const key = gramKey(lines, at, width)
    const found = starts.get(key)
    if (found) found.push(at)
    else starts.set(key, [at])
  }
  let best: Run | null = null
  for (let from = 0; from + width <= picked.length; from++) {
    const key = gramKey(picked, from, width)
    // A repeated passage anchors at its first copies; trying every copy of a
    // refrain would make the scan quadratic for the same splice.
    for (const sourceFrom of (starts.get(key) ?? []).slice(0, 16)) {
      let length = 0
      let chars = 0
      while (
        from + length < picked.length &&
        sourceFrom + length < lines.length &&
        picked[from + length]!.text === lines[sourceFrom + length]!.text
      ) {
        chars += picked[from + length]!.text.length
        length++
      }
      if (!best || chars > best.chars) {
        best = { from, to: from + length, sourceFrom, sourceTo: sourceFrom + length, chars }
      }
    }
  }
  return best
}

/**
 * Grow a run over the small gaps rendering leaves: a list number or footnote
 * marker the source never had, an image's alt text the selection never got.
 * Growth stops at the last matched word, so outside text stays outside.
 */
function growRun(run: Run, picked: Token[], lines: Token[]): Run {
  let { from, to, sourceFrom, sourceTo } = run
  for (const dir of [-1, 1] as const) {
    let at = dir < 0 ? from - 1 : to
    let sourceAt = dir < 0 ? sourceFrom - 1 : sourceTo
    let skips = 0
    let streak = 0
    let gapped = false
    // Tentative edge: growth past a gap commits only after three matched
    // words, so outside text sharing a word with the file stays outside.
    let edge = dir < 0 ? from : to
    let sourceEdge = dir < 0 ? sourceFrom : sourceTo
    while (at >= 0 && at < picked.length && sourceAt >= 0 && sourceAt < lines.length) {
      if (picked[at]!.text === lines[sourceAt]!.text) {
        streak++
        edge = dir < 0 ? at : at + 1
        sourceEdge = dir < 0 ? sourceAt : sourceAt + 1
        if (!gapped || streak >= 3) {
          if (dir < 0) { from = edge; sourceFrom = sourceEdge } else { to = edge; sourceTo = sourceEdge }
          gapped = false
        }
        at += dir
        sourceAt += dir
        skips = 0
      } else if (skips < 2 && picked[at + dir]?.text === lines[sourceAt]!.text) {
        at += dir
        skips++
        streak = 0
        gapped = true
      } else if (skips < 2 && picked[at]!.text === lines[sourceAt + dir]?.text) {
        sourceAt += dir
        skips++
        streak = 0
        gapped = true
      } else break
    }
  }
  return { ...run, from, to, sourceFrom, sourceTo }
}

/**
 * The selection with the preview's painted chunk replaced by the full source.
 * The armed caller only reaches here after Select All in the preview, so a
 * selection holding no recognisable chunk (a diagram, an image) still copies
 * the whole file rather than a silent part of it. A chunk already covering
 * the whole file needs no swap: the native copy holds it, flavours and all.
 * Matching is word by word, so hard-wrapped paragraphs, tables, and code
 * fences anchor even though their rendered lines differ from the source's.
 */
export function wholePreviewCopy(selection: string | null, source: string): string | null {
  if (!selection?.trim() || !source.trim()) return null
  const picked = selectionTokens(selection)
  const lines = sourceTokens(source)
  const found = longestRun(picked, lines)
  if (!found) return source
  const run = growRun(found, picked, lines)
  const outside = run.from > 0 || run.to < picked.length
  if (!outside && run.sourceFrom === 0 && run.sourceTo >= lines.length) return null
  // A bullet or list number sharing the chunk's first or last line belongs to
  // the chunk, not to the text outside it.
  let start = picked[run.from]!.start
  const lineStart = selection.lastIndexOf('\n', start - 1) + 1
  if (/^[\s•·*+-]*\d*[.)]?\s*$/.test(selection.slice(lineStart, start))) start = lineStart
  let end = picked[run.to - 1]!.end
  const lineEnd = selection.indexOf('\n', end)
  const tail = selection.slice(end, lineEnd === -1 ? selection.length : lineEnd)
  if (/^[\s•·*-]*[\[\]\d]*$/.test(tail)) end += tail.length
  const before = selection.slice(0, start).trimEnd()
  const after = selection.slice(end).trimStart()
  return [before, source.trimEnd(), after].filter(Boolean).join('\n\n')
}

// The preview a selection was last pressed or focused in, and the preview
// Select All was pressed in, if any. Several previews can be mounted at
// once (the dock, a file tab, a skill page), so the claim decides which
// one a Select All arms: without it, every preview that was ever pressed
// would arm and the last handler to run would win, copying the wrong file
// whole. The source is read at copy time, so unsaved buffer edits ride along. Arming
// survives the copy itself (copying twice copies the same whole file) and
// ends when the selection collapses, a new selection starts in a preview, a
// press lands outside the preview, or Escape is pressed. The owner keeps one
// preview's unmount or outside press from releasing or disarming another
// preview's claim or Select All.
interface PreviewClaim {
  source: () => string
  owner: object
}

let claimed: PreviewClaim | null = null
let armed: PreviewClaim | null = null

/** A press in a preview: it becomes the selection surface, and any armed copy ends. */
export function claimPreviewSelection(owner: object, source: () => string) {
  claimed = { owner, source }
  armed = null
}

/**
 * Focus landing in a preview: it becomes the selection surface, so a preview
 * opened and reached by keyboard alone can arm Select All without a press.
 * Focus moving inside the same preview keeps its armed copy; focus moving
 * to another preview ends the first preview's arm.
 */
export function claimPreviewFocus(owner: object, source: () => string) {
  if (claimed?.owner === owner) return
  claimed = { owner, source }
  armed = null
}

/** Whether this preview is the one a selection was last pressed or focused in. */
export function previewSelectionClaimed(owner: object): boolean {
  return claimed?.owner === owner
}

/** A preview unmounted: drop its claim and arm, never another preview's. */
export function releasePreviewSelection(owner: object) {
  if (claimed?.owner === owner) claimed = null
  if (armed?.owner === owner) armed = null
}

/** Select All: arm the whole-file copy, only in the preview last pressed or focused in. */
export function armPreviewSelectAll(owner: object): boolean {
  if (claimed?.owner !== owner) return false
  armed = claimed
  return true
}

export function disarmPreviewSelectAll(owner?: object) {
  if (!owner || armed?.owner === owner) armed = null
}

/** The whole-file copy for an armed Select All, or null to let the native copy run. */
export function armedPreviewCopy(selection: string | null): string | null {
  if (!armed) return null
  const source = armed.source()
  // The painted chunk may hold no selectable text at all (diagrams, images),
  // so Select All leaves an empty native selection. Arming ends when the
  // selection collapses, so an armed empty selection still means the whole
  // preview was selected, and copying nothing would lose the file silently.
  if (!selection?.trim()) return source.trim() ? source : null
  return wholePreviewCopy(selection, source)
}
