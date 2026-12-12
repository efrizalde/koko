import { N } from '../nav/glyphs.ts'
import { useLinkIcons } from './linkIcons.ts'
import { actOnThreadFile } from './threadFiles.ts'
import { ShowInExplorerItem } from './ShowInExplorerItem.tsx'
import { osLabels } from '../platform/os.ts'
import { ContextMenu, MenuItem } from '../nav/overlay.tsx'
import { knownPullTarget } from '../pulls/OpenPullRequest.tsx'
import { knownRunTarget, openRunTarget } from '../pulls/openRun.ts'
import { knownIssueTarget, openIssueTarget } from '../pulls/openIssue.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { isImageFile, resolveWorkspaceFile } from './fileLinks.ts'
import { allowOutsideFile, useRefusedFileLinks } from './outsideFile.ts'
import { useTranscriptRowLease } from './Window.tsx'
// Native GFM keeps prose, tables and syntax highlighting in single bounded
// nodes. Code expansion contributes rows to the OUTER transcript virtual list.
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useGpuix, type MarkdownProps, type PublicInstance } from '@gpuix/react'
import { chatLink } from '../../../../packages/koko-client/src/chatLinks.ts'
import { fileRefCandidates, linkifyFileRefs } from '../../../../packages/koko-client/src/fileRefs.ts'
import { absoluteFileLinks, unlinkFileLinks } from '../../../../packages/koko-client/src/outsideLinks.ts'
import { TOOL_RESULT_CHAR_LIMIT, TOOL_RESULT_LINE_LIMIT } from '../shared/lib/toolResultText.ts'
import { threadClient, threadClientOrNull, usePaneAccess } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { FONT_MONO } from '../theme.ts'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { cachedCodeTheme, cachedMarkdownTheme, CODE, muted, TEXT } from './kit.tsx'
import { CopyAction } from './bubble.tsx'
import { RunCodeAction } from './RunCodeAction.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { T } from './glyphs.ts'
import { reportError, useRowState } from './store.ts'
import { chipifyKokoRefs } from './refs.ts'
import { repairTables, resolveWikiLinks, splitAlerts, wikiKey, wikiTargets } from './mdDialects.ts'
import { AlertCallout } from './AlertCallout.tsx'
import { useFileRefs } from './fileRefs.ts'
import { useNotes, openNote } from '../notes/store.ts'
import { useTasks, openTask } from '../tasks/store.ts'
import { goPage, openThread } from '../nav/history.ts'
import type { NoteSummary, TaskItem } from '../../../../packages/koko-client/src/types.ts'
import type { MarkdownStream } from '../native/markdown.ts'
import { StreamMarkdown } from './StreamMarkdown.tsx'
import { DiffChunk } from './DiffChunk.tsx'
import { hasDiffFence, isDiffLanguage, splitDiffFences } from './diffFence.ts'
import { hasMath, rewriteInlineMath, splitMath } from './mathText.ts'
import { splitTables, type ParsedTable } from '../../../../packages/koko-client/src/tableCopy.ts'
import { TableBlock } from './TableBlock.tsx'
import { MathBlock } from './MathBlock.tsx'
import { useMathEnabled } from './mathSetting.ts'
import { DocumentMarkdown } from '../native/markdownDocument.tsx'
import { ThreadImage, ThreadImagePreview } from './ThreadImage.tsx'
import { localImageLink } from '../../../../packages/koko-client/src/responseImages.ts'
import { observeElementBounds, type ElementBoundsEvent } from '../native/layout.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { openTarget } from '../platform/os.ts'

/** `image`: a Markdown image on a line of its own (`text` is its source as written, `alt` its caption).
 *  `closed` on a code part: the closing fence was seen, so `text` is the whole fence body; an unclosed
 *  fence (a reply cut off mid-block) is partial and must not be treated as a complete command. */
export type MarkdownPart = { kind: 'prose' | 'code' | 'image'; text: string; language?: string; alt?: string; closed?: boolean; key: string }

// Bare destinations may hold spaces: agents write `![x](/path/Booking form.png)` without the `<…>` CommonMark wants.
const IMAGE = /!\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^()\s](?:[^()\n]*?(?:\([^()\n]*\))?)*?))(?:\s+"[^"\n]*")?\s*\)/g
// One own-line image token: inline `![alt](dest)`, full/collapsed reference `![alt][label]` / `![alt][]`, or shortcut `![label]`.
const IMAGE_TOKEN = new RegExp(`${IMAGE.source}|!\\[([^\\]\\n]*)\\]\\[([^\\]\\n]*)\\]|!\\[([^\\]\\n]*)\\]`, 'g')
const IMAGE_LINE = new RegExp(`^ {0,3}(?:(?:${IMAGE_TOKEN.source})[ \\t]*)+$`)

/** A Markdown link reference definition (`[label]: <destination> "title"`), as collected from a whole document. */
export type ReferenceDefinition = { label: string; destination: string; title?: string }

const unescapeMarkdown = (text: string) => text.replace(/\\([!-/:-@\[-`{-~])/g, '$1')
/** A reference label as Markdown matches it: escapes resolved, whitespace collapsed, case folded. */
export const normalizeReferenceLabel = (label: string) => unescapeMarkdown(label).replace(/\s+/g, ' ').trim().toLowerCase()

/** The line with its blockquote markers (`> `, nested) removed, so a quoted block reads as its own content. */
function stripQuoteMarkers(line: string): string {
  let rest = line
  for (let m = /^ {0,3}>[ \t]?/.exec(rest); m; m = /^ {0,3}>[ \t]?/.exec(rest)) rest = rest.slice(m[0].length)
  return rest
}

const HTML_BLOCK_TAGS = 'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul'
/** An HTML block starting on this line: the pattern that ends it, or null when a blank line ends it. `single` ends on the same line. */
function htmlBlockStart(line: string, afterBlank: boolean): { end: RegExp | null; single: boolean } | null {
  const rawText = /^ {0,3}<(pre|script|style|textarea)(?=[\s>]|$)/i.exec(line)
  if (rawText) { const end = new RegExp(`</${rawText[1]}\\s*>`, 'i'); return { end, single: end.test(line) } }
  if (/^ {0,3}<!--/.test(line)) return { end: /-->/, single: line.indexOf('-->', line.indexOf('<!--') + 4) >= 0 }
  if (/^ {0,3}<\?/.test(line)) return { end: /\?>/, single: line.includes('?>') }
  if (/^ {0,3}<!\[CDATA\[/.test(line)) return { end: /\]\]>/, single: line.includes(']]>') }
  if (/^ {0,3}<![A-Z]/.test(line)) return { end: />/, single: line.includes('>') }
  if (new RegExp(`^ {0,3}</?(?:${HTML_BLOCK_TAGS})(?=[\\s/>]|$)`, 'i').test(line)) return { end: null, single: false }
  // A lone complete tag starts an HTML block only where it does not interrupt a paragraph.
  if (afterBlank && /^ {0,3}<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*?)?\/?>[ \t]*$/.test(line)) return { end: null, single: false }
  return null
}

/** Backtick runs in a line, as code-span state after it: an opening run's length, or 0 when no span is open. */
function scanCodeSpans(line: string, open: number): number {
  for (const m of line.replace(/\\`/g, '').matchAll(/`+/g)) {
    if (!open) open = m[0].length
    else if (m[0].length === open) open = 0
  }
  return open
}

/** A link destination at `pos` in `text` (angle-bracketed or bare with balanced parentheses), escapes resolved. */
function parseDestination(text: string, pos: number): { destination: string; end: number } | null {
  if (text[pos] === '<') {
    for (let i = pos + 1; i < text.length; i++) {
      const c = text[i]!
      if (c === '\\') i++
      else if (c === '>') return { destination: unescapeMarkdown(text.slice(pos + 1, i)), end: i + 1 }
      else if (c === '<' || c === '\n') return null
    }
    return null
  }
  let depth = 0, i = pos
  for (; i < text.length; i++) {
    const c = text[i]!
    if (c === '\\') { i++; continue }
    if (c === ' ' || c === '\t' || c === '\n') break
    if (c === '(') depth++
    else if (c === ')') { if (!depth) break; depth-- }
  }
  return i > pos && !depth ? { destination: unescapeMarkdown(text.slice(pos, i)), end: i } : null
}

/** A link title (`"…"` / `'…'` / `(…)`) at `pos` in `text`, escapes resolved. */
function parseTitle(text: string, pos: number): { title: string; end: number } | null {
  const opener = text[pos]
  const closer = opener === '(' ? ')' : opener
  if (closer !== '"' && closer !== "'" && closer !== ')') return null
  for (let i = pos + 1; i < text.length; i++) {
    const c = text[i]!
    if (c === '\\') i++
    else if (c === closer) return { title: unescapeMarkdown(text.slice(pos + 1, i)), end: i + 1 }
    else if (opener === '(' && c === '(') return null
  }
  return null
}

/**
 * The reference definition starting at line `start`, if the line is one: `[label]:` then a destination and an
 * optional title, each allowed on the following line. A definition may sit in a blockquote or a list item.
 * Anything else on the line makes it prose, not a definition. Footnote definitions (`[^1]: …`) are not collected.
 */
function parseReferenceDefinition(lines: string[], start: number): { definition: ReferenceDefinition; next: number } | null {
  let line = stripQuoteMarkers(lines[start]!)
  line = line.replace(/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/, '')
  line = stripQuoteMarkers(line)
  const head = /^ {0,3}\[((?:\\.|[^\[\]\\])+)\]:(.*)$/.exec(line)
  if (!head || head[1]!.length > 999 || head[1]!.trim().startsWith('^')) return null
  let tail = head[2]!, last = start
  // The definition continues on the next line while it is still incomplete; a blank line or a fence ends it.
  const extend = (): boolean => {
    const next = lines[last + 1]
    if (next === undefined || !next.trim() || /^(\s*)(`{3,}|~{3,})/.test(stripQuoteMarkers(next))) return false
    last++; tail += '\n' + stripQuoteMarkers(next); return true
  }
  const skipSpace = (pos: number) => { while (pos < tail.length && ' \t\n'.includes(tail[pos]!)) pos++; return pos }
  let pos = skipSpace(0)
  if (pos >= tail.length && extend()) pos = skipSpace(pos)
  const destination = parseDestination(tail, pos)
  if (!destination) return null
  pos = destination.end
  // A title on the same line must parse and end the line; one on the next line is taken only when it stands alone there.
  let title: string | undefined
  const sameLine = /^[ \t]*/.exec(tail.slice(pos))![0].length
  if (pos + sameLine < tail.length && tail[pos + sameLine] !== '\n') {
    let parsed = parseTitle(tail, pos + sameLine)
    while (!parsed && extend()) parsed = parseTitle(tail, pos + sameLine)
    if (!parsed) return null
    title = parsed.title; pos = parsed.end
    if (!/^[ \t]*$/.test(tail.slice(pos))) return null
  } else {
    const savedTail = tail, savedLast = last
    if (extend()) {
      const at = skipSpace(pos), parsed = parseTitle(tail, at)
      if (parsed && /^[ \t]*$/.test(tail.slice(parsed.end))) { title = parsed.title; pos = parsed.end } else { tail = savedTail; last = savedLast }
    }
  }
  const label = unescapeMarkdown(head[1]!).replace(/\s+/g, ' ').trim()
  if (!label) return null
  return { definition: { label, destination: destination.destination, ...(title !== undefined ? { title } : {}) }, next: last + 1 }
}

/**
 * A document's link reference definitions by normalized label, first definition winning, in document order.
 * Definitions inside fenced code, indented code, HTML blocks and code spans are not definitions and are skipped.
 */
export function collectReferenceDefinitions(text: string): Map<string, ReferenceDefinition> {
  const definitions = new Map<string, ReferenceDefinition>()
  if (!text.includes(']:')) return definitions
  const lines = text.split('\n')
  let fence: { char: string; length: number } | null = null
  let htmlEnd: RegExp | null | undefined // undefined: no HTML block; null: ends at a blank line
  let spanOpen = 0, afterBlank = true, indentedCode = false
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!, line = stripQuoteMarkers(raw)
    const marker = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[2]![0] === fence.char && marker[2]!.length >= fence.length && !marker[3]!.trim()) fence = null
      afterBlank = false; continue
    }
    if (htmlEnd !== undefined) {
      if (htmlEnd ? htmlEnd.test(raw) : !raw.trim()) htmlEnd = undefined
      afterBlank = !raw.trim(); if (htmlEnd !== undefined || raw.trim()) continue
    }
    if (!raw.trim()) { afterBlank = true; spanOpen = 0; continue }
    if (marker && !(marker[2]![0] === '`' && marker[3]!.includes('`'))) { fence = { char: marker[2]![0]!, length: marker[2]!.length }; spanOpen = 0; indentedCode = false; afterBlank = false; continue }
    if (/^(?: {4}|\t)/.test(line) && (afterBlank || indentedCode)) { indentedCode = true; afterBlank = false; continue }
    indentedCode = false
    const html = htmlBlockStart(line, afterBlank)
    if (html) { if (!html.single) htmlEnd = html.end; spanOpen = 0; afterBlank = false; continue }
    if (spanOpen) { spanOpen = scanCodeSpans(raw, spanOpen); afterBlank = false; continue }
    const parsed = parseReferenceDefinition(lines, i)
    if (parsed) {
      const key = normalizeReferenceLabel(parsed.definition.label)
      if (key && !definitions.has(key)) definitions.set(key, parsed.definition)
      i = parsed.next - 1; afterBlank = false; continue
    }
    spanOpen = scanCodeSpans(raw, 0); afterBlank = false
  }
  return definitions
}

/** The collected definitions as Markdown source: one `[label]: <destination> "title"` line each, invisible when rendered. */
export function referenceDefinitionText(definitions: Iterable<ReferenceDefinition>): string {
  return [...definitions].map(({ label, destination, title }) => {
    const bare = destination && !/[\s<>\\]/.test(destination) && balancedParens(destination)
    const dest = bare ? destination : `<${destination.replace(/([\\<>])/g, '\\$1')}>`
    return `[${label.replace(/([\\[\]])/g, '\\$1')}]: ${dest}${title !== undefined ? ` "${title.replace(/([\\"])/g, '\\$1')}"` : ''}`
  }).join('\n')
}

function balancedParens(text: string): boolean {
  let depth = 0
  for (const c of text) { if (c === '(') depth++; else if (c === ')' && --depth < 0) return false }
  return !depth
}

/**
 * A rendered piece with the document's definitions carried into it, so reference uses resolve wherever their
 * definition sits in the document. The definitions go first: a piece holding a later duplicate definition must
 * still resolve to the document's first. Pieces keep their own text (and identity) untouched.
 */
export function withReferenceDefinitions(piece: string, definitions: string): string {
  if (!definitions || !piece.trim() || piece.startsWith(definitions)) return piece
  return `${definitions}\n\n${piece}`
}
export type TextSegment = { kind: 'text'; text: string } | { kind: 'image'; source: string; alt: string }
/** Split images that stand on their own lines out of Markdown text (outside fences), so they render as images: native
 *  Markdown paints them as links. Inline images inside a sentence stay where they are. Reference-style images
 *  (`![alt][label]`, `![alt][]`, `![label]`) resolve through the document's definitions (`definitions`, collected
 *  from `text` itself when not given); one whose label has no definition stays literal text, as Markdown renders it. */
export function splitImages(text: string, definitions?: Map<string, ReferenceDefinition>): TextSegment[] {
  if (!text.includes('![')) return [{ kind: 'text', text }]
  const defs = definitions ?? collectReferenceDefinitions(text)
  const out: TextSegment[] = []
  let lines: string[] = [], fence = ''
  const flush = () => { const joined = lines.join('\n'); if (joined.trim()) out.push({ kind: 'text', text: joined }); lines = [] }
  for (const line of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) { if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length) fence = ''; lines.push(line); continue }
    if (marker) { fence = marker[1]!; lines.push(line); continue }
    const images = ownLineImages(line, defs)
    if (!images) { lines.push(line); continue }
    flush()
    out.push(...images)
  }
  flush()
  return out.length ? out : [{ kind: 'text', text }]
}

/** The images of a line holding nothing else, or null when the line is prose (including an unresolved reference image). */
function ownLineImages(line: string, definitions: Map<string, ReferenceDefinition>): TextSegment[] | null {
  if (!IMAGE_LINE.test(line)) return null
  const images: TextSegment[] = []
  for (const m of line.matchAll(IMAGE_TOKEN)) {
    if (m[1] !== undefined) { images.push({ kind: 'image', alt: m[1].trim(), source: (m[2] ?? m[3])! }); continue }
    const alt = (m[4] ?? m[6])!, label = m[4] !== undefined && m[5]!.trim() ? m[5]! : alt
    const definition = definitions.get(normalizeReferenceLabel(label))
    if (!definition) return null
    images.push({ kind: 'image', alt: alt.trim(), source: definition.destination })
  }
  return images.length ? images : null
}
const cache = new Map<string, MarkdownPart[]>()
const MAX_MD_CACHE = 256
/** Top-level fences only: nested list/quote fences remain native Markdown. */
export function markdownParts(source: string): MarkdownPart[] {
  const hit = cache.get(source)
  if (hit) return hit
  // Fast path: plain prose with no fenced code blocks or Markdown images avoids line splits and regex passes.
  if (!source.includes('```') && !source.includes('~~~') && !source.includes('![')) {
    const parts: MarkdownPart[] = source ? [{ kind: 'prose', text: source, language: undefined, key: '0' }] : []
    if (source.length <= 32_768) {
      if (cache.size >= MAX_MD_CACHE) cache.delete(cache.keys().next().value!)
      cache.set(source, parts)
    }
    return parts
  }
  const parts: MarkdownPart[] = []
  const lines = source.split('\n')
  let prose: string[] = [], code: string[] = [], fence = '', language = ''
  const push = (kind: MarkdownPart['kind'], text: string, lang?: string, alt?: string, closed?: boolean) => {
    if (text) parts.push({ kind, text, language: lang, ...(alt !== undefined ? { alt } : {}), ...(closed !== undefined ? { closed } : {}), key: String(parts.length) })
  }
  // Reference images resolve against the whole document's definitions, including ones after a fence.
  const definitions = collectReferenceDefinitions(source)
  const flush = () => {
    for (const segment of splitImages(prose.join('\n'), definitions)) segment.kind === 'image' ? push('image', segment.source, undefined, segment.alt) : push('prose', segment.text)
    prose = []
  }
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) {
        push('code', code.join('\n'), language, undefined, true); code = []; fence = ''
      } else code.push(line)
    } else if (marker && !(marker[1]![0] === '`' && marker[2]!.includes('`'))) {
      flush(); fence = marker[1]!; language = marker[2]!.trim().split(/\s+/)[0] ?? ''
    } else prose.push(line)
  }
  if (fence) push('code', code.join('\n'), language, undefined, false)
  flush()
  // Cache only small answers; retained source strings must remain bounded.
  if (source.length <= 32_768) {
    if (cache.size >= MAX_MD_CACHE) cache.delete(cache.keys().next().value!)
    cache.set(source, parts)
  }
  return parts
}

const BLOCK_MARGIN = 10.4 // kit.css `.chat-markdown p, ul, ol, blockquote, pre, table { margin: 0.65rem 0 }`
const RULE_MARGIN = 24 // `.chat-markdown hr { margin: 1.5rem 0 }`
const HEADING_SCALE = [1.75, 1.55, 1.35, 1.2, 1.1, 1] // `.chat-markdown h1..h6` font sizes, in em
/**
 * The margin a part's outer block contributes at one of its edges. Parts are
 * separate virtual rows, but the desktop lays them out as siblings of one block
 * flow where adjoining margins collapse to the larger: a rule is 1.5rem, a
 * heading `1.1em` above and `.35em` below, everything else .65rem.
 */
export function edgeMargin(part: MarkdownPart | undefined, edge: 'start' | 'end'): number {
  if (!part || part.kind !== 'prose') return BLOCK_MARGIN
  const lines = part.text.split('\n')
  const line = (edge === 'start' ? lines.find(l => l.trim()) : [...lines].reverse().find(l => l.trim())) ?? ''
  if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) return RULE_MARGIN
  const heading = /^ {0,3}(#{1,6})(?:[ \t]|$)/.exec(line)
  if (heading) {
    const size = HEADING_SCALE[heading[1]!.length - 1]! * TEXT.size
    return Math.max(BLOCK_MARGIN, edge === 'start' ? 1.1 * size : 0.35 * size)
  }
  return BLOCK_MARGIN
}
/** The collapsed gap between two neighbouring parts. */
export const partGap = (before: MarkdownPart, after: MarkdownPart) => Math.max(edgeMargin(before, 'end'), edgeMargin(after, 'start'))

/** Bound lines and characters, including a pathological single long line. It splits anywhere, so it is for code and
 *  plain text; Markdown prose goes through `textChunks`. */
const MARKDOWN_FILE = /\.(md|mdx|markdown)$/i

export function lineChunks(text: string): string[] {
  const chunks: string[] = []
  let start = 0, lines = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') lines++
    if (lines >= TOOL_RESULT_LINE_LIMIT || i - start + 1 >= TOOL_RESULT_CHAR_LIMIT) {
      // Do not split a surrogate pair at the character boundary.
      if (text.charCodeAt(i) >= 0xd800 && text.charCodeAt(i) <= 0xdbff) i++
      chunks.push(text.slice(start, i + 1)); start = i + 1; lines = 0
    }
  }
  if (start < text.length || !chunks.length) chunks.push(text.slice(start))
  return chunks
}

/** Past this a piece splits inside a block (only pathological answers: a 256-line table, one giant list). */
const HARD_LINES = TOOL_RESULT_LINE_LIMIT * 8
const HARD_CHARS = TOOL_RESULT_CHAR_LIMIT * 8
const TABLE_DELIMITER = /^ {0,3}\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/

/** A fence marker at any indentation (list items nest fences deeper than CommonMark's three spaces): indent, marker, rest. */
const FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/

/**
 * Markdown prose in bounded pieces that are each a whole run of blocks. A piece ends only before a line that starts a
 * new top-level block after a blank line (column 0: not an indented continuation or code), so a table, list, quote or
 * paragraph is never cut in two; cutting between a table's header and delimiter rows turned the rest of the table into
 * a paragraph of pipes. Inside a fenced code block nothing is a block start (a `def` after a blank line is code), at
 * any indentation and with either marker. A piece aims for 32 lines or 8 KB, takes the last boundary in reach, else
 * grows to the next one, and only past 8x that splits inside a block, repeating a table's header and delimiter so the
 * rest stays a table, or closing a fence and opening it again in the next piece so both halves stay code.
 * Every piece but the last ends with its newline; joined (minus repeated headers and fences) they are the source.
 * Prefix-stable: appending text never moves an earlier cut, so streamed pieces keep their identity.
 */
export function textChunks(text: string): string[] {
  if (text.length < TOOL_RESULT_CHAR_LIMIT && lineCount(text) <= TOOL_RESULT_LINE_LIMIT) return [text]
  const lines = text.split('\n')
  const out: string[] = []
  let first = 0, carried = '', chars = 0, cut = -1
  let table: { header: string; at: number } | null = null
  let fence: { marker: string; opener: string; indent: string } | null = null
  const close = (end: number, carry = '', closing = '') => {
    out.push(carried + lines.slice(first, end).join('\n') + '\n' + closing)
    carried = carry
    first = end
    cut = -1
    chars = carry.length
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!fence) {
      if (table && (!line.trim() || !line.includes('|'))) table = null
      if (!table && i > 0 && line.includes('-') && lines[i - 1]!.includes('|') && TABLE_DELIMITER.test(line)) table = { header: `${lines[i - 1]}\n${line}\n`, at: i }
      if (i > first && !lines[i - 1]!.trim() && /^\S/.test(line)) cut = i
    }
    const size = i - first
    if ((size >= TOOL_RESULT_LINE_LIMIT || chars >= TOOL_RESULT_CHAR_LIMIT) && cut > first) {
      close(cut)
      for (let j = first; j < i; j++) chars += lines[j]!.length + 1
    } else if (size >= HARD_LINES || chars >= HARD_CHARS) {
      if (fence) close(i, `${fence.opener}\n`, `${fence.indent}${fence.marker}\n`)
      else close(i, table && i > table.at ? table.header : '')
    }
    const marker = FENCE.exec(line)
    if (fence) {
      if (marker && marker[2]![0] === fence.marker[0] && marker[2]!.length >= fence.marker.length && !marker[3]!.trim()) fence = null
    } else if (marker && !(marker[2]![0] === '`' && marker[3]!.includes('`'))) {
      fence = { marker: marker[2]!, opener: line, indent: marker[1]! }
      table = null
    }
    chars += line.length + 1
  }
  out.push(carried + lines.slice(first).join('\n'))
  // A single line longer than any bound (a pasted blob) still splits, by characters.
  return out.some(piece => piece.length > HARD_CHARS * 2) ? out.flatMap(piece => (piece.length > HARD_CHARS * 2 ? lineChunks(piece) : [piece])) : out
}

function lineCount(text: string) {
  let n = 1
  for (let i = text.indexOf('\n'); i >= 0 && n <= TOOL_RESULT_LINE_LIMIT; i = text.indexOf('\n', i + 1)) n++
  return n
}

/** `.chat-markdown-codeblock__header`: 1.6px 6.4px 1.6px 9.6px around 24px kit buttons; no border or rule under the header. */
export const CodeHeader = memo(function CodeHeader({ part, expanded, wrap, onExpand, onWrap, runThreadId }: {
  part: MarkdownPart; expanded: boolean; wrap: boolean; onExpand?: () => void; onWrap: () => void
  /** Set when this block may run in the thread's terminal (#254); the caller gates shell/closed/truncation. */
  runThreadId?: string
}) {
  const t = useTheme()
  return <div testId="code-header" style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 1.6, paddingBottom: 1.6, paddingLeft: 9.6, paddingRight: 6.4, borderTopLeftRadius: CODE.radius, borderTopRightRadius: CODE.radius, overflow: 'hidden', backgroundColor: t.codeSurface }}>
    <Label color={muted(t)} size={11.52} lineHeight={16.128} font={FONT_MONO} style={{ flexGrow: 1 }}>{part.language === 'mermaid' ? 'Mermaid source' : part.language || 'text'}</Label>
    {onExpand && <Button testId="code-expand" variant="ghost" size="sm" onClick={onExpand}>{expanded ? 'Show less' : 'Show more'}</Button>}
    {runThreadId && <RunCodeAction text={part.text} language={part.language} threadId={runThreadId} />}
    <IconButton testId="code-wrap" label={wrap ? 'Disable line wrap' : 'Wrap lines'} icon={T.textWrap} glyph={13} size="sm" active={wrap} onClick={onWrap} />
    <CopyAction text={part.text} testId="code-copy" />
  </div>
})

/** `pre` is padded .5rem .6rem; the body continues the header's surface. */
export const CodeChunk = memo(function CodeChunk({ text, language, wrap, first = true, last = true }: { text: string; language?: string; wrap: boolean; first?: boolean; last?: boolean }) {
  const t = useTheme()
  // `diff` and `patch` fences get the diff view's line styling (#294).
  if (isDiffLanguage(language)) return <DiffChunk text={text} wrap={wrap} first={first} last={last} />
  return <div testId="code-body" style={{ display: 'flex', flexDirection: 'column', paddingLeft: 9.6, paddingRight: 9.6, paddingTop: first ? 8 : 0, paddingBottom: last ? 8 : 0, backgroundColor: t.codeSurface, minWidth: 0, borderBottomLeftRadius: last ? CODE.radius : 0, borderBottomRightRadius: last ? CODE.radius : 0, overflow: 'hidden' }}>
    <code softWrap={wrap} code={text.replace(/\n$/, '')} language={language} theme={cachedCodeTheme(t, language)} style={{ minWidth: 0, userSelect: 'text' }} />
  </div>
})

const NO_NOTES: NoteSummary[] = []
const NO_TASKS: Record<string, TaskItem> = {}

/** Lines shown above a linked line, so the preview starts with some context. */
const LINE_CONTEXT = 3
/** The file from a little above `line` (1-based), and the line it starts at. */
export function fromLine(text: string, line: number | undefined): { text: string; start: number } {
  if (!line || line <= LINE_CONTEXT + 1) return { text, start: 1 }
  let start = 1, index = 0
  while (start < line - LINE_CONTEXT) {
    const next = text.indexOf('\n', index)
    if (next < 0) return { text, start: 1 }
    index = next + 1; start++
  }
  return { text: text.slice(index), start }
}

/** `withStream`: the live answer's caret and fading words go in the cached theme's `markdown` block. */
export function withStream<T extends { markdown: object }>(theme: T, stream: MarkdownStream | undefined): T {
  return stream ? { ...theme, markdown: { ...theme.markdown, stream } } : theme
}

/** Wiki-link resolution (`mdDialects.ts`): a `[[target]]` resolves to a note or task by title (or id/key), or to a
 *  workspace file the daemon confirms; anything else stays literal. Loads the stores only when the text can use them. */
function useWikiResolver(text: string, threadId: string | null) {
  const wanted = text.includes('[[')
  const notes = useNotes(s => (wanted ? s.notes : NO_NOTES))
  const tasks = useTasks(s => (wanted ? s.tasks : NO_TASKS))
  const fileCandidates = useMemo(() => wikiTargets(text).filter(target => target.includes('/') || /\.[a-z0-9]+$/i.test(target)), [text])
  const fileOf = useFileRefs(threadId, fileCandidates)
  return useMemo(() => {
    if (!wanted) return null
    const byKey = new Map<string, string>()
    for (const note of notes) {
      if (note.deleted_at) continue
      if (note.title.trim()) byKey.set(wikiKey(note.title), `koko://note/${note.id}`)
      byKey.set(wikiKey(note.id), `koko://note/${note.id}`)
    }
    for (const task of Object.values(tasks)) {
      if (task.title.trim() && !byKey.has(wikiKey(task.title))) byKey.set(wikiKey(task.title), `koko://task/${task.id}`)
      if (task.key && !byKey.has(wikiKey(task.key))) byKey.set(wikiKey(task.key), `koko://task/${task.id}`)
    }
    return (target: string) => byKey.get(wikiKey(target)) ?? fileOf(target) ?? null
  }, [wanted, notes, tasks, fileOf])
}

export const Prose = memo(function Prose({ text, definitions }: { text: string; definitions?: string }) {
  const pane = usePaneAccess()
  const t = useTheme()
  const refs = (text.includes('koko://') || text.includes('koko://'))
  const notes = useNotes(s => (refs ? s.notes : NO_NOTES))
  const tasks = useTasks(s => (refs ? s.tasks : NO_TASKS))
  // Inline code that names a workspace file reads as a link once the daemon confirms it.
  const threadId = pane.get().selectedId
  const candidates = useMemo(() => fileRefCandidates(text), [text])
  const fileOf = useFileRefs(threadId, candidates)
  const wikiResolve = useWikiResolver(text, threadId)
  // A link to a file this client cannot open (outside the workspace, on a machine that did not allow it) reads as plain text.
  const fileLinks = useMemo(() => absoluteFileLinks(text), [text])
  const refused = useRefusedFileLinks(threadId, () => threadClientOrNull(threadId, pane.get().selectedMachineId), fileLinks)
  const mathOn = useMathEnabled()
  // One transform for prose and alert bodies: table repair, wiki links, ref chips, file links, refused-file
  // unlinking, then inline math last (#75), so a formula's TeX is never chipified or linkified.
  const transform = useCallback((segment: string) => {
    const repaired = repairTables(segment)
    const wiki = wikiResolve ? resolveWikiLinks(repaired, wikiResolve) : repaired
    const chips = refs || wiki !== repaired ? chipifyKokoRefs(wiki, id => notes.find(n => n.id === id), id => tasks[id]) : wiki
    const linked = chips.includes('`') ? linkifyFileRefs(chips, fileOf) : chips
    const unlinked = unlinkFileLinks(linked, refused)
    return mathOn ? rewriteInlineMath(unlinked) : unlinked
  }, [refs, notes, tasks, fileOf, refused, wikiResolve, mathOn])
  // Display formulas split out first (#75); alerts split inside each prose segment.
  const mathSegments = useMemo(() => (mathOn && hasMath(text) ? splitMath(text) : null), [text, mathOn])
  const source = useMemo(() => mathSegments
    ? mathSegments.map(segment => segment.kind === 'markdown' ? transform(segment.text) : segment.source).join('\n')
    : transform(text), [mathSegments, text, transform])
  const [preview, setPreview] = useState<{ title: string; text: string; code: boolean; line?: number; whole?: boolean; markdown?: boolean; raw?: boolean } | null>(null)
  useTranscriptRowLease(preview !== null)
  // The whole answer's definitions ride into this piece, so its reference links resolve wherever they are defined.
  const carried = useMemo(() => withReferenceDefinitions(source, definitions ?? ''), [source, definitions])
  const linkIcons = useLinkIcons(carried, threadId, t)
  // A previewed file's definitions come from the whole file, even when the preview starts part-way down it.
  const previewText = preview?.text
  const previewDefinitions = useMemo(() => (previewText ? referenceDefinitionText(collectReferenceDefinitions(previewText).values()) : ''), [previewText])
  const theme = useMemo(() => { const base = cachedMarkdownTheme(t); return { ...base, markdown: { ...base.markdown, linkIcons: [...linkIcons, ...base.markdown.linkIcons] } } }, [t, linkIcons])
  const [fileMenu, setFileMenu] = useState<{ path: string; at: { x: number; y: number } } | null>(null)
  const [image, setImage] = useState<string | null>(null)
  const open = async (href: string) => {
    const link = chatLink(href)
    // An image link (or an inline image native Markdown paints as a link) opens the image, wherever its folder is.
    if (localImageLink(href) || (link.kind === 'file' && isImageFile(link.path))) { setImage(href); return }
    try {
      if (link.kind === 'external') {
        const target = await knownPullTarget(link.url)
        if (target && openTabFromPane(pane.id, {kind:'pr', ...target})) return
        // A GitHub Actions run or job of a known repository opens in the Actions view; other links go to the browser.
        const run = await knownRunTarget(link.url)
        if (run) { openRunTarget(run); return }
        // An issue of a known repository opens in the Issues view too.
        const issue = await knownIssueTarget(link.url)
        if (issue) { openIssueTarget(issue); return }
        openTarget(link.url).catch(e => reportError('Unable to open link', e)); return
      }
      const client = threadClient(threadId, pane.get().selectedMachineId)
      if (!client) return
      // From inside a thread, files, notes and tasks open as permanent tabs beside the chat (ADE-54); the page is a click away.
      if (link.kind === 'file') {
        const threadId = pane.get().selectedId
        if (!threadId) return
        // The path as the workspace spells it (an agent writes from its shell's folder); one the daemon cannot place opens as written,
        // and the tab says why.
        let path = await resolveWorkspaceFile(client, threadId, link.path)
        if (!path) {
          // Outside the workspace: it opens read-only once the daemon (and, on this machine, the user) allows it.
          const outside = await allowOutsideFile(client, threadId, link.path)
          if (outside === 'cancelled') return
          path = outside ?? link.path
        }
        if (/\.(?:pdf|mp4|mov|mkv|webm|avi|zip|docx?|xlsx?|pptx?)$/i.test(path)) { void actOnThreadFile(threadId, path, 'open'); return }
        const header = await client.call('threads.files.read', { thread_id: threadId, path, max_bytes: 512 })
        if (header.binary) { void actOnThreadFile(threadId, path, 'open'); return }
        if (!openTabFromPane(pane.id, { kind: 'file', path, root: 'thread', ...(link.line ? { line: link.line } : {}) })) {
          const file = await client.call('threads.files.read', { thread_id: threadId, path })
          setPreview({ title: link.line ? `${path}:${link.line}` : path, text: file.content, code: true, line: link.line, markdown: MARKDOWN_FILE.test(path) })
        }
      } else if (link.kind === 'thread') {
        // A thread of another machine (`koko://thread/<machine>/<thread>`), e.g. the fork this thread started.
        openThread(link.threadId, link.machineId)
      } else if (link.kind === 'koko') {
        if (link.target === 'note') { if (!openTabFromPane(pane.id, { kind: 'note', id: link.id })) openNote(link.id) }
        else if (!openTabFromPane(pane.id, { kind: 'task', id: link.id })) { goPage('tasks'); openTask(link.id) }
      }
    } catch (e) { reportError('Unable to open link', e) }
  }
  // A Markdown file opens rendered, whole (`ChatFileLink.tsx`); "Show source" goes back to the numbered code view.
  const rendered = !!preview?.markdown && !preview.raw
  const shown = preview && fromLine(preview.text, preview.whole || rendered ? undefined : preview.line)
  // FencedMarkdown, not the raw node, so tables in the prose carry their copy menu (#253) beside the diff fences.
  const proseNode = (segmentSource: string) => <FencedMarkdown testId="reply-prose" source={segmentSource} theme={theme} onLinkClick={e => { if (e.value) void open(e.value) }} onLinkContextMenu={e => { if (!e.value) return; const target = chatLink(e.value); if (target.kind === 'file') setFileMenu({ path: target.path, at: { x: e.x ?? 0, y: e.y ?? 0 } }) }} style={{ color: t.text, userSelect: 'text' }} />
  const alertNode = (segmentSource: string) => {
    const parts = splitAlerts(segmentSource)
    if (parts.length === 1 && parts[0]!.kind === 'text') return proseNode(withReferenceDefinitions(transform(segmentSource), definitions ?? ''))
    return <div testId="reply-prose" style={{ display: 'flex', flexDirection: 'column', gap: BLOCK_MARGIN }}>
      {parts.map((segment, i) => segment.kind === 'alert'
        ? <AlertCallout key={i} kind={segment.alert}><FencedMarkdown source={withReferenceDefinitions(transform(segment.body), definitions ?? '')} theme={theme} onLinkClick={e => { if (e.value) void open(e.value) }} style={{ color: t.text, userSelect: 'text' }} /></AlertCallout>
        : <FencedMarkdown key={i} source={withReferenceDefinitions(transform(segment.text), definitions ?? '')} theme={theme} onLinkClick={e => { if (e.value) void open(e.value) }} onLinkContextMenu={e => { if (!e.value) return; const target = chatLink(e.value); if (target.kind === 'file') setFileMenu({ path: target.path, at: { x: e.x ?? 0, y: e.y ?? 0 } }) }} style={{ color: t.text, userSelect: 'text' }} />)}
    </div>
  }
  return <>
    {mathSegments?.some(segment => segment.kind === 'math')
      ? <div testId="reply-prose" style={{ display: 'flex', flexDirection: 'column', gap: BLOCK_MARGIN }}>
        {mathSegments.map((segment, i) => segment.kind === 'math'
          ? <MathFence key={i} tex={segment.tex} source={segment.source} />
          : <div key={i} style={{ display: 'flex', flexDirection: 'column' }}>{alertNode(segment.text)}</div>)}
      </div>
      : alertNode(text)}
    {fileMenu && threadId && <ContextMenu testId="reply-file-menu" at={fileMenu.at} onClose={() => setFileMenu(null)}>
      <MenuItem id="reveal" label={osLabels().reveal} icon={N.folder} onSelect={() => void actOnThreadFile(threadId, fileMenu.path, 'reveal')} />
      <MenuItem id="open" label="Open" icon={N.external} onSelect={() => void actOnThreadFile(threadId, fileMenu.path, 'open')} />
      <ShowInExplorerItem threadId={threadId} file={fileMenu.path} />
    </ContextMenu>}
    {image && threadId && <ThreadImagePreview threadId={threadId} source={image} onClose={() => setImage(null)} />}
    {preview && shown && <Dialog width={720} onClose={() => setPreview(null)} testId="chat-link-preview">
      <DialogHeader title={preview.title} onClose={() => setPreview(null)} />
      {(shown.start > 1 || preview.markdown) && <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 16 }}>
        <Label color={muted(t)} style={{ flexGrow: 1 }}>{shown.start > 1 ? `From line ${shown.start}` : ''}</Label>
        {shown.start > 1 && <Button testId="chat-link-whole-file" variant="ghost" size="sm" onClick={() => setPreview({ ...preview, whole: true })}>Show whole file</Button>}
        {preview.markdown && <Button testId="chat-link-markdown-source" variant="ghost" size="sm" onClick={() => setPreview({ ...preview, raw: !preview.raw })}>{preview.raw ? 'Show preview' : 'Show source'}</Button>}
      </div>}
      <virtual-list style={{ height: 480 }} estimatedItemHeight={300} overdraw={240}>
        {(preview.code && !rendered ? lineChunks(shown.text) : textChunks(shown.text)).map((chunk, i) => <div key={i} style={{ padding: 16 }}>{preview.code && !rendered ? <CodeChunk text={chunk} wrap={true} /> : <FencedMarkdown source={chunk} definitions={previewDefinitions} theme={cachedMarkdownTheme(t)} style={{ color: t.text, userSelect: 'text' }} />}</div>)}
      </virtual-list>
    </Dialog>}
  </>
})

/** Work rows cannot become nested vertical scrollers. Their expanded output
 * opens a separate virtual surface; short output keeps the same native node. */
export function TextDetail({ text, title, code = false, onClose }: { text: string; title: string; code?: boolean; onClose: () => void }) {
  useTranscriptRowLease(true)
  const t = useTheme()
  const chunks = useMemo(() => (code ? lineChunks(text) : textChunks(text)), [text, code])
  const definitions = useMemo(() => (code ? '' : referenceDefinitionText(collectReferenceDefinitions(text).values())), [text, code])
  return <Dialog width={760} onClose={onClose} testId="text-detail">
    <DialogHeader title={title} onClose={onClose} />
    <div style={{ display: 'flex', justifyContent: 'flex-end', paddingRight: 16 }}><CopyAction text={text} /></div>
    <virtual-list style={{ height: 480 }} estimatedItemHeight={400} overdraw={240}>
      {chunks.map((chunk, i) => <div key={i} style={{ padding: 12 }}>
        {code ? <CodeChunk text={chunk} wrap={true} /> : <FencedMarkdown source={chunk} definitions={definitions} theme={cachedMarkdownTheme(t)} style={{ color: t.text, userSelect: 'text' }} />}
      </div>)}
    </virtual-list>
  </Dialog>
}

/** `KOKO_REPLY_CULL=0` keeps every piece of a long reply mounted (the A/B control for `BoundedMarkdown`'s culling). */
const REPLY_CULL = PATCHED_NATIVE && process.env.KOKO_REPLY_CULL !== '0'
/** Pieces stay mounted this far above and below the visible part of a reply, so a scroll finds them painted. */
const OVERSCAN = Number(process.env.KOKO_REPLY_OVERSCAN ?? 600)

type Piece = { kind: 'text'; text: string } | { kind: 'image'; source: string; alt: string } | { kind: 'alert'; alert: import('./mdDialects.ts').AlertKind; body: string }
type Measured = { piece: Piece; width: number; height: number }

/**
 * A `diff` or `patch` fence drawn as a diff (#294) inside Markdown that native `<markdown>` or a worker-parsed document
 * draws: the header with its Copy and wrap buttons, then `DiffChunk`s of at most one chunk of lines each. Wrap starts on
 * (diff lines are long and the pieces sit in a column of prose); the reader can switch it off. Wrap and Show more are row
 * state (`useRowState`) keyed by the fence's content, so a reply piece culled offscreen, or a transcript row scrolled out of
 * the virtual list, comes back as the reader left it. Copy reads the fence's raw body (`raw`, CRLF kept).
 */
const DiffFence = memo(function DiffFence({ text, raw = text, language }: { text: string; raw?: string; language: string }) {
  const key = useMemo(() => `diff-fence:${language}:${text.length}:${contentHash(text)}`, [text, language])
  const [wrap, setWrap] = useRowState(`${key}:wrap`, true)
  const [expanded, setExpanded] = useRowState(`${key}:expanded`, false)
  const part = useMemo<MarkdownPart>(() => ({ kind: 'code', text: raw, language, key: 'diff' }), [raw, language])
  const chunks = useMemo(() => lineChunks(text), [text])
  const shown = expanded ? chunks : chunks.slice(0, 1)
  return <div testId="diff-fence" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    <CodeHeader part={part} expanded={expanded} wrap={wrap} onWrap={() => setWrap(!wrap)} onExpand={chunks.length > 1 ? () => setExpanded(!expanded) : undefined} />
    {shown.map((chunk, i) => <CodeChunk key={i} text={chunk} language={language} wrap={wrap} first={i === 0} last={i === shown.length - 1} />)}
  </div>
})

/** 32-bit FNV-1a of `text`: an identity for a diff fence's row state that survives remounts. */
function contentHash(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(36)
}

type FencedBlock =
  | { kind: 'markdown'; text: string }
  | { kind: 'diff'; text: string; raw: string; language: string }
  | { kind: 'math'; tex: string; source: string }
  | { kind: 'table'; text: string; table: ParsedTable }

/** A display formula inside Markdown that native `<markdown>` or a worker-parsed document draws (#75). The Preview/Source
 *  choice is row state keyed by the formula, so a culled piece comes back as the reader left it. */
const MathFence = memo(function MathFence({ tex, source }: { tex: string; source: string }) {
  const key = useMemo(() => `math-fence:${tex.length}:${contentHash(tex)}`, [tex])
  const [showSource, setShowSource] = useRowState(`${key}:source`, false)
  return <MathBlock tex={tex} source={source} showSource={showSource} onSource={setShowSource} />
})

/**
 * Drop-in for `<markdown>` (and, with `document`, a worker-parsed `DocumentMarkdown`) that also draws the `diff` / `patch`
 * fences it contains as diffs and, while the math setting is on (#75), its display formulas as typeset math and its
 * inline formulas as styled code spans. Markdown with none of those is the same single element as before. With one, the
 * document is cut at the fence or formula: prose pieces stay native Markdown (same props, so links, themes and selection
 * are unchanged) and the fence is a `DiffFence` or `MathFence`, separated by the margin native blocks keep between each
 * other. A streaming reply uses `StreamMarkdown` instead and keeps native fences until it is whole.
 */
export const FencedMarkdown = memo(function FencedMarkdown({ document = false, definitions, ...props }: MarkdownProps & { document?: boolean; definitions?: string }) {
  const source = useMemo(() => repairTables(props.source ?? ''), [props.source])
  const alerts = useMemo(() => splitAlerts(source), [source])
  const mathOn = useMathEnabled()
  const blocks = useMemo((): FencedBlock[] | null => {
    const diffs = hasDiffFence(source) ? splitDiffFences(source) : null
    const base: FencedBlock[] = diffs?.some(segment => segment.kind === 'diff')
      ? diffs.map(segment => segment.kind === 'diff' ? segment : { kind: 'markdown', text: segment.text })
      : [{ kind: 'markdown', text: source }]
    // Tables split out of the prose so each carries its copy menu (#253); the
    // parsed table reads the source as written, before any math rewrite.
    const withTables: FencedBlock[] = []
    let changed = base.some(block => block.kind !== 'markdown')
    for (const block of base) {
      if (block.kind !== 'markdown') { withTables.push(block); continue }
      for (const segment of splitTables(block.text)) {
        if (segment.kind === 'table') { withTables.push({ kind: 'table', text: segment.text, table: segment.table }); changed = true }
        else withTables.push({ kind: 'markdown', text: segment.text })
      }
    }
    if (!mathOn || !hasMath(source)) return changed ? withTables : null
    const out: FencedBlock[] = []
    for (const block of withTables) {
      // A table's render text takes the inline rewrite; its parsed cells keep the source for copying.
      if (block.kind === 'table') { out.push({ ...block, text: rewriteInlineMath(block.text) }); continue }
      if (block.kind !== 'markdown') { out.push(block); continue }
      for (const segment of splitMath(block.text)) {
        if (segment.kind === 'math') { out.push({ kind: 'math', tex: segment.tex, source: segment.source }); changed = true; continue }
        const rewritten = rewriteInlineMath(segment.text)
        if (rewritten !== segment.text) changed = true
        out.push({ kind: 'markdown', text: rewritten })
      }
    }
    return changed ? out : null
  }, [source, mathOn])
  const Prose = document ? DocumentMarkdown : 'markdown'
  // Definitions from a larger document ride into every piece; a document split at a diff fence or a formula carries its own.
  const carried = useMemo(() => definitions ?? (blocks ? referenceDefinitionText(collectReferenceDefinitions(source).values()) : ''), [definitions, blocks, source])
  // Alerts draw as labeled callouts wherever this renderer is used (transcript pieces arrive already split; the
  // file-preview document path reaches them here). Bodies recurse, so a diff fence inside an alert still draws.
  if (alerts.some(segment => segment.kind === 'alert')) {
    const [box, text] = splitBoxStyle(props.style)
    const { ref: _alertRef, ...rest } = props as MarkdownProps & { ref?: unknown }
    return <div style={{ display: 'flex', flexDirection: 'column', gap: BLOCK_MARGIN, minWidth: 0, ...box }}>
      {alerts.map((segment, i) => segment.kind === 'alert'
        ? <AlertCallout key={i} kind={segment.alert}><FencedMarkdown {...rest} document={document} definitions={carried} style={text} source={segment.body} /></AlertCallout>
        : <div key={i} style={{ display: 'flex', flexDirection: 'column' }}><FencedMarkdown {...rest} document={document} definitions={carried} style={text} source={segment.text} /></div>)}
    </div>
  }
  if (!blocks) return <Prose {...props} source={withReferenceDefinitions(source, carried)} />
  if (blocks.length === 1 && blocks[0]!.kind === 'markdown') return <Prose {...props} source={withReferenceDefinitions(blocks[0]!.text, carried)} />
  // The caller's box (a capped height that scrolls, margins, size) belongs to the whole document; the pieces keep the
  // text style (colour, selection), or each prose piece would be capped and scroll on its own.
  const [box, text] = splitBoxStyle(props.style)
  const { ref: _ref, ...rest } = props as MarkdownProps & { ref?: unknown }
  const firstProse = blocks.findIndex(block => block.kind === 'markdown')
  return <div style={{ display: 'flex', flexDirection: 'column', gap: BLOCK_MARGIN, minWidth: 0, ...box }}>
    {blocks.map((block, i) => block.kind === 'diff'
      ? <DiffFence key={i} text={block.text} raw={block.raw} language={block.language} />
      : block.kind === 'math'
        ? <MathFence key={i} tex={block.tex} source={block.source} />
        : block.kind === 'table'
          ? <TableBlock key={i} table={block.table}><Prose {...rest} style={text} source={withReferenceDefinitions(block.text, carried)} /></TableBlock>
          : <div key={i} style={{ display: 'flex', flexDirection: 'column' }}><Prose {...(i === firstProse ? props : rest)} style={text} source={withReferenceDefinitions(block.text, carried)} /></div>)}
  </div>
})

const BOX_STYLE = new Set(['height', 'minHeight', 'maxHeight', 'width', 'minWidth', 'maxWidth', 'overflow', 'overflowX', 'overflowY', 'flexGrow', 'flexShrink', 'flexBasis', 'alignSelf', 'margin', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight', 'padding', 'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight'])
/** `style` as the layout of the box around a split document and the text style its pieces keep. */
function splitBoxStyle(style: MarkdownProps['style']): [Record<string, unknown>, MarkdownProps['style']] {
  const box: Record<string, unknown> = {}
  const text: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(style ?? {})) (BOX_STYLE.has(key) ? box : text)[key] = value
  return [box, text as MarkdownProps['style']]
}

/** An agent's reply, always whole: `textChunks` pieces (whole blocks each) stacked with the margin the blocks would have
 *  between them in one document. Only the last piece streams, so a live reply re-parses its tail only. GPUIX lays out
 *  every mounted element each frame and native Markdown builds an element per block, so a long reply that grows (or
 *  just follows the tail) re-lays out all of it; pieces well outside the visible part are therefore spacers of their
 *  measured height, and a frame lays out what is on screen. Clamping is the caller's choice (`ClampedMarkdown` for
 *  agent-to-agent messages), never a cut here. */
export const BoundedMarkdown = memo(function BoundedMarkdown({ text, tone = 'bright', stream, at }: { text: string; tone?: 'bright' | 'muted'; stream?: MarkdownStream; at?: string }) {
  const t = useTheme()
  const threadId = usePaneAccess().get().selectedId
  // The reply's reference definitions, carried into every piece so a definition resolves uses in earlier pieces
  // too. The carried text changes only when the definitions do, so settled pieces keep their identity while streaming.
  const definitions = useMemo(() => collectReferenceDefinitions(text), [text])
  const definitionText = useMemo(() => referenceDefinitionText(definitions.values()), [definitions])
  const wikiResolve = useWikiResolver(text, threadId)
  const transform = useCallback((segment: string) => {
    const repaired = repairTables(segment)
    return wikiResolve ? resolveWikiLinks(repaired, wikiResolve) : repaired
  }, [wikiResolve])
  // Text pieces, the images that stand on their own lines between them, and alert callouts, in order.
  const pieces = useMemo(() => splitImages(text, definitions).flatMap((segment): Piece[] =>
    segment.kind === 'image' ? [segment] : splitAlerts(segment.text).flatMap((part): Piece[] =>
      part.kind === 'alert' ? [{ kind: 'alert', alert: part.alert, body: transform(part.body) }] : textChunks(part.text).map(chunk => ({ kind: 'text', text: transform(chunk) })))), [text, definitions, transform])
  const gaps = useMemo(() => pieces.map((piece, i) => {
    const before = pieces[i - 1]
    return !before ? 0 : before.kind === 'text' && piece.kind === 'text' ? chunkGap(before.text, piece.text) : BLOCK_MARGIN
  }), [pieces])
  const theme = cachedMarkdownTheme(t, tone)
  // One style object per colour: a new object every streamed render would update every piece's node.
  const color = tone === 'bright' ? t.text : muted(t)
  const style = useMemo(() => ({ color, userSelect: 'text' as const }), [color])
  const renderer = useGpuix()?.renderer as { addLayoutObserver?: unknown; getWindowSize?: () => { height: number } } | undefined
  const cull = REPLY_CULL && pieces.length > 2 && typeof renderer?.addLayoutObserver === 'function'
  // Heights of mounted pieces (at the width they painted at), the reply's last bounds, and the pieces drawn as spacers.
  const heights = useRef(new Map<number, Measured>())
  const bounds = useRef<ElementBoundsEvent | null>(null)
  const [culled, setCulled] = useState<{ key: string; set: ReadonlySet<number> }>({ key: '', set: new Set() })
  const latest = useRef({ pieces, gaps })
  latest.current = { pieces, gaps }
  const recompute = useCallback(() => {
    const rect = bounds.current?.rect, clip = bounds.current?.clippedRect
    if (!rect) return
    const { pieces, gaps } = latest.current
    // The visible part in reply coordinates; offscreen, the window stands in for the transcript viewport.
    const view = clip && clip.height > 0 && clip.width > 0 ? { top: clip.y - rect.y, bottom: clip.y + clip.height - rect.y } : { top: -rect.y, bottom: (renderer?.getWindowSize?.().height ?? 0) - rect.y }
    const next: number[] = []
    let y = 0
    for (let i = 0; i < pieces.length - 1; i++) {
      y += gaps[i]!
      const known = heights.current.get(i)
      // From the first piece without a current height on, offsets are unknown: keep the rest mounted.
      if (!known || known.piece !== pieces[i] && !samePiece(known.piece, pieces[i]!) || Math.abs(known.width - rect.width) >= 0.5) break
      if (y + known.height < view.top - OVERSCAN || y > view.bottom + OVERSCAN) next.push(i)
      y += known.height
    }
    const key = next.join(',')
    setCulled(old => (old.key === key ? old : { key, set: new Set(next) }))
  }, [renderer])
  const column = useRef<PublicInstance | null>(null)
  useEffect(() => {
    if (!cull || !column.current) return
    return observeElementBounds(renderer!, column.current.id, event => { bounds.current = event; recompute() })
  }, [renderer, cull, recompute])
  const measure = useCallback((index: number, piece: Piece, width: number, height: number) => {
    const old = heights.current.get(index)
    if (old && old.piece === piece && old.width === width && old.height === height) return
    heights.current.set(index, { piece, width, height })
    recompute()
  }, [recompute])
  return <div ref={column} style={{ display: 'flex', flexDirection: 'column' }}>
    {pieces.map((piece, i) => {
      const last = i === pieces.length - 1, gap = gaps[i]!
      const spacer = cull && culled.set.has(i) ? heights.current.get(i) : undefined
      if (spacer) return <div key={i} style={{ height: spacer.height, flexShrink: 0, ...(gap ? { marginTop: gap } : {}) }} />
      const body = piece.kind === 'image'
        ? <ThreadImage threadId={threadId} source={piece.source} alt={piece.alt} at={at} />
        : piece.kind === 'alert'
          ? <AlertCallout kind={piece.alert}>{stream && last ? <StreamMarkdown source={withReferenceDefinitions(piece.body, definitionText)} theme={withStream(theme, stream)} style={style} /> : <FencedMarkdown source={piece.body} definitions={definitionText} theme={last ? withStream(theme, stream) : theme} style={style} />}</AlertCallout>
          : (stream && last ? <StreamMarkdown source={withReferenceDefinitions(piece.text, definitionText)} theme={withStream(theme, stream)} style={style} /> : <FencedMarkdown source={piece.text} definitions={definitionText} theme={last ? withStream(theme, stream) : theme} style={style} />)
      const flex = piece.kind === 'image' ? { display: 'flex' as const } : { display: 'flex' as const, flexDirection: 'column' as const }
      if (!cull || last) return <div key={i} style={{ ...flex, ...(gap ? { marginTop: gap } : {}) }}>{body}</div>
      return <MeasuredPiece key={i} index={i} piece={piece} gap={gap} flex={flex} onMeasure={measure}>{body}</MeasuredPiece>
    })}
  </div>
})

const samePiece = (a: Piece, b: Piece) => a.kind === 'text' ? b.kind === 'text' && a.text === b.text : a.kind === 'alert' ? b.kind === 'alert' && a.alert === b.alert && a.body === b.body : b.kind === 'image' && a.source === b.source && a.alt === b.alt

/** A mounted piece that reports its painted height whenever it changes (a first paint can still be short). */
function MeasuredPiece({ index, piece, gap, flex, onMeasure, children }: { index: number; piece: Piece; gap: number; flex: { display: 'flex'; flexDirection?: 'column' }; onMeasure: (index: number, piece: Piece, width: number, height: number) => void; children: ReactNode }) {
  const renderer = useGpuix()?.renderer
  const ref = useRef<PublicInstance | null>(null)
  const report = useRef({ index, piece, onMeasure })
  report.current = { index, piece, onMeasure }
  useEffect(() => {
    if (!renderer || !ref.current) return
    return observeElementBounds(renderer, ref.current.id, event => {
      const rect = event.rect
      if (rect && rect.height > 0) report.current.onMeasure(report.current.index, report.current.piece, rect.width, rect.height)
    })
  }, [renderer])
  return <div ref={ref} style={{ ...flex, ...(gap ? { marginTop: gap } : {}) }}>{children}</div>
}

/** The collapsed margin between two neighbouring prose pieces, as between parts (`partGap`). */
export const chunkGap = (before: string, after: string) => partGap({ kind: 'prose', text: before, key: '' }, { kind: 'prose', text: after, key: '' })
