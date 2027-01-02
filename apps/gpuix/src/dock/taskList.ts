// Interactive task-list checkboxes for the workspace Markdown file preview (#25).
//
// The native Markdown element draws `- [ ]` items but offers no toggle callback, so the
// preview lifts top-level task lines out of the prose and draws them as real checkboxes
// (MarkdownPreview.tsx). This module is the source mapping behind that: which lines are
// task items a reader sees, and how a toggle rewrites exactly one marker character in
// the buffer, leaving every other byte (line endings included) as written.
//
// A task line is a list item whose content starts with `[ ]`, `[x]`, or `[X]`:
// unordered (`-`, `*`, `+`) or ordered (`1.`, `1)`), nested by indentation. Lines a
// reader does not see as task items stay read-only native rendering: fenced code,
// block quotes (alerts included), `<details>`, HTML blocks and comments, and indented
// code. This is a line scanner, not a full CommonMark parser, like markdownOutline.ts;
// where it is unsure (a deeply indented item after a blank line) it declines, so a
// toggle can never rewrite a line that was not drawn as a checkbox.

import { inlineHeadingText } from './markdownOutline.ts'

export interface TaskItem {
  /** Whether the marker is `[x]` / `[X]`. */
  checked: boolean
  /** The item's inline Markdown after the marker, exactly as written. */
  label: string
  /** The label with inline markup removed, for the checkbox's accessible name. */
  plainLabel: string
  /** Indentation width in columns (tabs expanded), for nesting. */
  indent: number
  /** The ordered marker as written (`3.` / `3)`), or null for a bullet item. */
  ordered: string | null
  /** Source line of the item. */
  line: number
}

export type TaskSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'task'; item: TaskItem }

interface ScannedTask extends TaskItem {
  /** Offset of the marker character (the space / `x` inside the brackets) in the scanned source. */
  marker: number
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const BLOCKQUOTE = /^ {0,3}>/
const TASK = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)\[([ xX])\](?:[ \t]+(.*))?$/
const LIST_ITEM = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]/
const HTML_BLOCK = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\s/>])/i

/** Indentation width in columns, tabs advancing to the next multiple of four. */
function indentWidth(indent: string): number {
  let width = 0
  for (const char of indent) width += char === '\t' ? 4 - (width % 4) : 1
  return width
}

/** Every task item a reader sees at the top level of `source`, in document order. */
export function scanTaskItems(source: string): ScannedTask[] {
  const items: ScannedTask[] = []
  let fence: { marker: string; length: number } | null = null
  let details = 0
  let comment = false
  let htmlBlock = false
  // The previous line was a list item or an indented continuation of one, so a
  // deeply indented item nests inside it instead of reading as indented code.
  let inList = false
  let offset = 0
  const lines = source.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const lineOffset = offset
    offset += raw.length + 1
    if (fence) {
      const close = FENCE.exec(line)
      if (close && close[1]![0] === fence.marker && close[1]!.length >= fence.length && !close[2]!.trim()) fence = null
      inList = false
      continue
    }
    if (comment) {
      if (line.includes('-->')) comment = false
      inList = false
      continue
    }
    if (!line.trim()) {
      htmlBlock = false
      inList = false
      continue
    }
    const fenceStart = FENCE.exec(line)
    if (fenceStart && !(fenceStart[1]![0] === '`' && fenceStart[2]!.includes('`'))) {
      fence = { marker: fenceStart[1]![0]!, length: fenceStart[1]!.length }
      inList = false
      continue
    }
    const trimmed = line.trimStart()
    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->', 4)) comment = true
      inList = false
      continue
    }
    // Count every tag on the line, in order: a block that opens and closes on
    // one line (`<details><summary>..</summary></details>`) must not leave the
    // scanner inside it, hiding every task item after it.
    if (/^<\/?details(?=[\s>])/i.test(trimmed)) {
      for (const tag of trimmed.matchAll(/<\/?details(?=[\s>])[^>]*>/gi)) {
        details = tag[0].startsWith('</') ? Math.max(0, details - 1) : details + 1
      }
    }
    if (details > 0 || BLOCKQUOTE.test(line)) {
      inList = false
      continue
    }
    if (htmlBlock) {
      inList = false
      continue
    }
    if (HTML_BLOCK.test(line)) {
      htmlBlock = true
      inList = false
      continue
    }
    const task = TASK.exec(line)
    if (task) {
      const indent = indentWidth(task[1]!)
      if (indent <= 3 || inList) {
        const label = task[5] ?? ''
        items.push({
          checked: task[4] !== ' ',
          label,
          plainLabel: inlineHeadingText(label),
          indent,
          ordered: /^\d/.test(task[2]!) ? task[2]! : null,
          line: i,
          marker: lineOffset + task[1]!.length + task[2]!.length + task[3]!.length + 1,
        })
        inList = true
        continue
      }
    }
    const item = LIST_ITEM.exec(line)
    // A list item, or an indented continuation line of one, keeps nesting open;
    // anything else at the margin closes it.
    inList = !!item || (inList && /^[ \t]{2,}/.test(line))
  }
  return items
}

/**
 * `text` split into prose and task lines, in order. The task items are the ones
 * `scanTaskItems` finds in `text`, so a caller walking sections in document order
 * can number them against a scan of the whole body.
 */
export function splitTaskSegments(text: string): TaskSegment[] {
  const items = scanTaskItems(text)
  if (!items.length) return [{ kind: 'markdown', text }]
  const byLine = new Map(items.map((item) => [item.line, item]))
  const segments: TaskSegment[] = []
  let prose: string[] = []
  const flush = () => {
    const joined = prose.join('\n')
    if (joined.trim()) segments.push({ kind: 'markdown', text: joined })
    prose = []
  }
  text.split('\n').forEach((line, i) => {
    const item = byLine.get(i)
    if (!item) {
      prose.push(line)
      return
    }
    flush()
    const { marker: _marker, ...rest } = item
    segments.push({ kind: 'task', item: rest })
  })
  flush()
  return segments
}

/**
 * The source with the `ordinal`-th task item (in `source.slice(bodyOffset)`, so front
 * matter above the body is never scanned or rewritten) flipped, or null when that
 * item is gone or no longer in the `expected` state: a stale preview must not toggle
 * whatever now sits at that position. Only the marker character changes; the rest of
 * the buffer, dirty edits and line endings included, is preserved exactly. The caller
 * commits the result to the editable buffer, so Save, autosave, conflict, and failure
 * handling are the file buffer's, exactly as for front-matter edits.
 */
export function toggleTask(source: string, bodyOffset: number, ordinal: number, expected: boolean): string | null {
  const item = scanTaskItems(source.slice(bodyOffset))[ordinal]
  if (!item || item.checked !== expected) return null
  const at = bodyOffset + item.marker
  return source.slice(0, at) + (item.checked ? ' ' : 'x') + source.slice(at + 1)
}

/**
 * Whether preview checkboxes are interactive. `editable` already excludes binary,
 * truncated, read-only, and oversized files (Explorer.tsx); a conflicted buffer waits
 * for Overwrite / Reload before any further edit, and without a buffer callback there
 * is nowhere for a toggle to land.
 */
export function canToggleTasks(state: { editable: boolean; conflicted: boolean; hasBuffer: boolean }): boolean {
  return state.editable && !state.conflicted && state.hasBuffer
}
