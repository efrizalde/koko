import { InlineDiffHeader } from './InlineDiff.tsx'
import { OutputView } from './OutputView.tsx'
import { bloodIdentity } from './blood.ts'
import { patchOffsets, type HunkCursor } from './patchInfo.ts'
import { N } from '../nav/glyphs.ts'
import { useLinkIcons } from './linkIcons.ts'
import { absoluteThreadFile, actOnThreadFile, threadFilesAreLocal } from './threadFiles.ts'
import { ShowInExplorerItem } from './ShowInExplorerItem.tsx'
import { osLabels } from '../platform/os.ts'
import { ContextMenu, MenuItem } from '../nav/overlay.tsx'
import { browserClick, linkClicks } from './linkClick.ts'
import { knownPullTarget } from '../pulls/OpenPullRequest.tsx'
import { knownRunTarget, openRunTarget } from '../pulls/openRun.ts'
import { knownIssueTarget, openIssueTarget } from '../pulls/openIssue.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { isImageFile, resolveWorkspaceFile, underWorkspace } from './fileLinks.ts'
import { DOCK_ICONS } from '../dock/icons.ts'
import { changedFileFor, requestDiffFocus } from '../dock/diffFocus.ts'
import { allowOutsideFile, useBareFileLinks, useRefusedFileLinks } from './outsideFile.ts'
import { useTranscriptRowLease } from './Window.tsx'
// Native GFM keeps prose, tables and syntax highlighting in single bounded
// nodes. Code expansion contributes rows to the OUTER transcript virtual list.
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { useGpuix, type MarkdownProps, type PublicInstance } from '@gpuix/react'
import { chatLink, kokoLinkRefusal } from '../../../../packages/koko-client/src/chatLinks.ts'
import { bareAbsolutePathCandidates, fileRefCandidate, fileRefCandidates, linkifyBareAbsolutePaths, linkifyFileRefs } from '../../../../packages/koko-client/src/fileRefs.ts'
import { absoluteFileLinks, unlinkFileLinks } from '../../../../packages/koko-client/src/outsideLinks.ts'
import { TOOL_RESULT_CHAR_LIMIT, TOOL_RESULT_LINE_LIMIT } from '../shared/lib/toolResultText.ts'
import { getFocusedPaneId, threadClient, threadClientOrNull, usePaneAccess } from '../state.ts'
import { Label, ink, useTheme } from '../ui.tsx'
import { Icon } from '../icons.tsx'
import { FONT_MONO } from '../theme.ts'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { cachedCodeTheme, cachedMarkdownTheme, CODE, codeBar, muted, TEXT } from './kit.tsx'
import { CopyAction } from './bubble.tsx'
import { RunCodeAction } from './RunCodeAction.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { T } from './glyphs.ts'
import { reportError, useRowState } from './store.ts'
import { chipifyKokoRefs } from './refs.ts'
import { linkifyBareUrls, repairTables, resolveWikiLinks, splitAlerts, wikiKey, wikiTargets } from './mdDialects.ts'
import { AlertCallout } from './AlertCallout.tsx'
import { useFileRefs } from './fileRefs.ts'
import { useNotes, openNote } from '../notes/store.ts'
import { useTasks, openTask } from '../tasks/store.ts'
import { goPage } from '../nav/history.ts'
import type { NoteSummary, TaskItem } from '../../../../packages/koko-client/src/types.ts'
import type { MarkdownStream } from '../native/markdown.ts'
import { StreamMarkdown } from './StreamMarkdown.tsx'
import { DiffChunk, diffRunTheme, diffTint } from './DiffChunk.tsx'
import { isDiffLanguage } from './diffFence.ts'
import { createStreamingSplitter, isMermaidLanguage, isSuggestionLanguage, parseSuggestionTag, splitSpecialBlocks } from '../../../../packages/koko-client/src/specialFences.ts'
import { hasMath, rewriteInlineMath, splitMath } from './mathText.ts'
import { splitTables, type ParsedTable } from '../../../../packages/koko-client/src/tableCopy.ts'
import { useBoxWidth } from '../usage/useBoxWidth.ts'
import { TableBlock } from './TableBlock.tsx'
import { MathBlock } from './MathBlock.tsx'
import { MermaidBlock } from './MermaidBlock.tsx'
import { SvgBlock } from './SvgBlock.tsx'
import { useMathEnabled } from './mathSetting.ts'
import { DocumentMarkdown } from '../native/markdownDocument.tsx'
import { ThreadImage, ThreadImagePreview } from './ThreadImage.tsx'
import { audioReference, collapseVideoTagLines, extractHtmlAudio, extractHtmlVideo, HTML_AUDIO_TAG, HTML_VIDEO_TAG, imageSource, localImageLink, VIDEO_LINK_LINE, videoReference } from '../../../../packages/koko-client/src/responseImages.ts'
import { observeElementBounds, type ElementBoundsEvent } from '../native/layout.ts'
import { MARKDOWN_STREAM, PATCHED_NATIVE } from '../native/local-build.ts'
import { openTarget } from '../platform/os.ts'
import { createBoundedMemo } from './streamPerf.ts'
import { A } from '../motion/actionGlyphs.ts'
import { openPromptLink, openThreadPromptLink } from './promptLinkOpen.ts'
import { toast } from '../shell/toasts.tsx'

/** `image`: a Markdown image split out of the prose (`text` is its source as written, `alt` its caption).
 *  `closed` on a code part: the closing fence was seen, so `text` is the whole fence body; an unclosed
 *  fence (a reply cut off mid-block) is partial and must not be treated as a complete command. */
export type MarkdownPart = { kind: 'prose' | 'code' | 'image'; text: string; language?: string; alt?: string; closed?: boolean; key: string; isVideo?: boolean; isAudio?: boolean; poster?: string; link?: string }

// Bare destinations may hold spaces: agents write `![x](/path/Booking form.png)` without the `<…>` CommonMark wants.
const IMAGE = /!\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^()\s](?:[^()\n]*?(?:\([^()\n]*\))?)*?))(?:\s+"[^"\n]*")?\s*\)/g
// One own-line image token: inline `![alt](dest)`, full/collapsed reference `![alt][label]` / `![alt][]`, or shortcut `![label]`.
const IMAGE_TOKEN = new RegExp(`${IMAGE.source}|!\\[([^\\]\\n]*)\\]\\[([^\\]\\n]*)\\]|!\\[([^\\]\\n]*)\\]`, 'g')
const IMAGE_LINE = new RegExp(`^ {0,3}(?:(?:${IMAGE_TOKEN.source})[ \\t]*)+$`)
/** Whether any line can be a standalone video link: the line splitter's entry condition when no image syntax is present. */
const MAY_BE_LINK_LINE = /^ {0,3}\[/m
/** Tables and inline math run per prose piece on every streaming tick; unchanged settled pieces reuse the result. */
const repairTablesMemo = createBoundedMemo(repairTables, { limit: 256, maxWeight: 2_000_000, weigh: (key) => String(key).length })
const startMarginMemo = createBoundedMemo((text: string) => edgeMargin({ kind: 'prose', text, key: '' }, 'start'), { limit: 256, maxWeight: 2_000_000, weigh: (key) => String(key).length })
const endMarginMemo = createBoundedMemo((text: string) => edgeMargin({ kind: 'prose', text, key: '' }, 'end'), { limit: 256, maxWeight: 2_000_000, weigh: (key) => String(key).length })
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
  const lines = text.split('\n').map(l => (l.endsWith('\r') ? l.slice(0, -1) : l))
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
export type TextSegment = { kind: 'text'; text: string } | { kind: 'image'; source: string; alt: string; isVideo?: boolean; isAudio?: boolean; poster?: string; link?: string }
const VIDEO_EXT_HINT = /\.(?:mp4|webm|mov|m4v)\b/i
const AUDIO_EXT_HINT = /\.(?:mp3|wav|m4a|ogg|opus|flac)\b/i
const MEDIA_EXT_HINT = /\.(?:mp4|webm|mov|m4v|mp3|wav|m4a|ogg|opus|flac)\b/i
/** The line with its inline code spans blanked (same length, so match positions hold): an image written inside
 *  backticks is an example, not an image. An unmatched backtick run blanks to the end of the line, since the span
 *  may close on a later line of the paragraph. */
function maskCodeSpans(line: string): string {
  if (!line.includes('`')) return line
  const chars = line.split('')
  let open = -1, openLength = 0
  for (let i = 0; i < line.length;) {
    if (line[i] === '\\') { i += 2; continue }
    if (line[i] !== '`') { i++; continue }
    let j = i
    while (line[j] === '`') j++
    if (open < 0) { open = i; openLength = j - i }
    else if (j - i === openLength) { for (let k = open; k < j; k++) chars[k] = ' '; open = -1 }
    i = j
  }
  if (open >= 0) for (let k = open; k < chars.length; k++) chars[k] = ' '
  return chars.join('')
}

const TABLE_DELIMITER_LINE = /^ {0,3}\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/
const STRUCTURAL_LINE = /^ {0,3}(?:>|#{1,6}(?:[ \t]|$)|[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$))/

/**
 * The images embedded in one paragraph line, as text/image segments in reading order, or null when the line holds
 * none that may split. Native Markdown has no inline image element, so an embedded image takes its own block
 * between the prose before and after it (#26); contexts where that split would break the structure around it keep
 * the native rendering instead: lists, quotes, headings, tables, HTML, indented code, a code span opened on an
 * earlier line, a link wrapping the image (a badge), emphasis spanning it, and sources the image loader refuses
 * (an unsafe scheme) or reads as a video. An unresolved reference image stays literal, as Markdown renders it.
 */
function inlineImages(line: string, nextLine: string, definitions: Map<string, ReferenceDefinition>, guard: { spanOpen: number; afterBlank: boolean; inTable: boolean }): TextSegment[] | null {
  if (guard.spanOpen || guard.inTable || !line.includes('![')) return null
  if (guard.afterBlank && /^(?: {4}|\t)/.test(line)) return null
  if (STRUCTURAL_LINE.test(line) || /^ {0,3}<\/?[a-zA-Z!]/.test(line) || /^ {0,3}\[(?:\\.|[^\[\]\\])+\]:/.test(line)) return null
  if (line.trimStart().startsWith('|')) return null
  if (line.includes('|') && TABLE_DELIMITER_LINE.test(nextLine)) return null // a table header row
  if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(nextLine)) return null // a setext heading
  const masked = maskCodeSpans(line)
  const accepted: { start: number; end: number; alt: string; source: string; isAudio?: boolean }[] = []
  for (const m of masked.matchAll(IMAGE_TOKEN)) {
    const start = m.index!, before = masked.slice(0, start)
    // Escaped, or wrapped in a link (`[![alt](img)](url)`): the link is the point, so it stays whole.
    if (/(?:^|[^\\])(?:\\\\)*\\$/.test(before) || before.endsWith('[')) continue
    // Inside link text, or inside emphasis that spans the image: splitting would strand the markers.
    let depth = 0
    for (const c of before) { if (c === '[') depth++; else if (c === ']' && depth) depth-- }
    if (depth) continue
    if (['**', '__', '~~'].some(marker => before.split(marker).length % 2 === 0)) continue
    let alt: string, source: string
    if (m[1] !== undefined) { alt = m[1].trim(); source = (m[2] ?? m[3])! }
    else {
      alt = (m[4] ?? m[6])!
      const label = m[4] !== undefined && m[5]!.trim() ? m[5]! : alt
      const definition = definitions.get(normalizeReferenceLabel(label))
      if (!definition) continue
      alt = alt.trim(); source = definition.destination
    }
    // Only sources the existing loader shows split out; anything else (a refused scheme, a video embed, whose
    // inline form keeps today's rendering) stays in the prose exactly as written. An audio embed splits: its
    // card is compact and reads in place between the prose around it.
    if (!imageSource(source) || videoReference(source)) continue
    accepted.push({ start, end: start + m[0].length, alt, source, ...(audioReference(source) ? { isAudio: true } : {}) })
  }
  if (!accepted.length) return null
  const segments: TextSegment[] = []
  let last = 0
  for (const image of accepted) {
    if (image.start > last) segments.push({ kind: 'text', text: line.slice(last, image.start) })
    segments.push({ kind: 'image', alt: image.alt, source: image.source, ...(image.isAudio ? { isAudio: true } : {}) })
    last = image.end
  }
  if (last < line.length) segments.push({ kind: 'text', text: line.slice(last) })
  // A sentence ending on its image (`Result ![shot](a.png).`) keeps its punctuation with the sentence, not as a
  // lone prose block under the picture.
  const tail = segments[segments.length - 1]!
  if (tail.kind === 'text' && /^[\s.,;:!?\u2026)\]]+$/.test(tail.text)) {
    const prior = [...segments].reverse().find(segment => segment.kind === 'text' && segment !== tail)
    if (prior?.kind === 'text') { prior.text = prior.text.trimEnd() + tail.text.trim(); segments.pop() }
  }
  return segments
}

/** Split images (and HTML/standalone videos) out of Markdown text (outside fences), so they render as images:
 *  native Markdown paints them as links. An image on its own line splits as before; one embedded in a paragraph
 *  sentence splits between the prose around it (`inlineImages`, #26). Reference-style images
 *  (`![alt][label]`, `![alt][]`, `![label]`) resolve through the document's definitions (`definitions`, collected
 *  from `text` itself when not given); one whose label has no definition stays literal text, as Markdown renders it. */
export function splitImages(text: string, definitions?: Map<string, ReferenceDefinition>): TextSegment[] {
  if (!text.includes('![') && !/<(?:video|audio)\b/i.test(text) && !MEDIA_EXT_HINT.test(text)) return [{ kind: 'text', text }]
  if (!text.includes('![') && !/<(?:video|audio)\b/i.test(text) && !(MEDIA_EXT_HINT.test(text) && MAY_BE_LINK_LINE.test(text))) return [{ kind: 'text', text }]
  const defs = definitions ?? collectReferenceDefinitions(text)
  const out: TextSegment[] = []
  let lines: string[] = [], fence = '', spanOpen = 0, afterBlank = true, inTable = false
  const flush = () => { const joined = lines.join('\n'); if (joined.trim()) out.push({ kind: 'text', text: joined }); lines = [] }
  const rawLines = collapseVideoTagLines(text).split('\n')
  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]!
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const nextLine = (rawLines[i + 1] ?? '').replace(/\r$/, '')
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) { if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length) fence = ''; lines.push(line); afterBlank = false; continue }
    if (marker) { fence = marker[1]!; spanOpen = 0; lines.push(line); afterBlank = false; continue }
    if (!line.trim()) { lines.push(line); spanOpen = 0; afterBlank = true; inTable = false; continue }
    const guard = { spanOpen, afterBlank, inTable }
    spanOpen = scanCodeSpans(line, spanOpen)
    afterBlank = false
    inTable = line.includes('|') && TABLE_DELIMITER_LINE.test(line) ? true : inTable && line.includes('|')
    const linkMedia = VIDEO_LINK_LINE.exec(line)
    if (linkMedia) {
      const dest = (linkMedia[2] ?? linkMedia[3] ?? '').trim()
      const video = videoReference(dest), audio = video ? null : audioReference(dest)
      const reference = video ?? audio
      if (reference) {
        flush()
        // A local clip linked (not embedded) keeps its link line: an assistant reply draws the clickable
        // filename and its file menu above the player (#417); other surfaces ignore `link` as before.
        out.push({ kind: 'image', source: dest, alt: linkMedia[1]!.trim() || (audio ? 'Audio' : 'Video'), ...(audio ? { isAudio: true } : { isVideo: true }), ...(reference.kind === 'local' ? { link: line.trim() } : {}) })
        continue
      }
    }
    if (/<video\b/i.test(line)) {
      let last = 0
      let matched = false
      for (const m of line.matchAll(HTML_VIDEO_TAG)) {
        const video = extractHtmlVideo(m[0])
        if (!video) continue
        matched = true
        const before = line.slice(last, m.index).trimEnd()
        if (before) lines.push(before)
        flush()
        out.push({ kind: 'image', source: video.source, alt: video.alt, isVideo: true, ...(video.poster ? { poster: video.poster } : {}) })
        last = m.index! + m[0].length
      }
      if (matched) {
        const after = line.slice(last).trimStart()
        if (after) lines.push(after)
        continue
      }
    }
    if (/<audio\b/i.test(line)) {
      let last = 0
      let matched = false
      for (const m of line.matchAll(HTML_AUDIO_TAG)) {
        const audio = extractHtmlAudio(m[0])
        if (!audio) continue
        matched = true
        const before = line.slice(last, m.index).trimEnd()
        if (before) lines.push(before)
        flush()
        out.push({ kind: 'image', source: audio.source, alt: audio.alt, isAudio: true })
        last = m.index! + m[0].length
      }
      if (matched) {
        const after = line.slice(last).trimStart()
        if (after) lines.push(after)
        continue
      }
    }
    const images = ownLineImages(line, defs)
    if (images) { flush(); out.push(...images); continue }
    const inline = inlineImages(line, nextLine, defs, guard)
    if (!inline) { lines.push(line); continue }
    for (const segment of inline) {
      if (segment.kind === 'text') lines.push(segment.text)
      else { flush(); out.push(segment) }
    }
  }
  flush()
  return out.length ? out : [{ kind: 'text', text }]
}


/** A local video or audio file an assistant reply links to, for the player drawn below the link (#417). */
export type LinkedVideo = { source: string; alt: string; isAudio?: boolean }
const LINK_TOKEN = /(?<!!)\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^()\s]+(?:\([^()\n]*\))?[^()\s]*))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g
const REFERENCE_LINK_TOKEN = /(?<!!)\[([^\]\n]+)\]\[([^\]\n]*)\]/g
const SHORTCUT_LINK_TOKEN = /(?<!!)\[([^\]\n]+)\](?![([:])/g
const CODE_SPAN_TOKEN = /(`+)([^`\n]+?)\1(?!`)/g
const IMAGE_TOKEN_STRIP = /!\[[^\]\n]*\](?:\([^)\n]*\)|\[[^\]\n]*\])?/g
const videoBaseName = (value: string) => value.split(/[\\/]/).pop() || value
const linkLabel = (text: string) => text.replace(/[`*_~]/g, '').trim()

/**
 * The supported local videos a reply's prose links to: ordinary and reference-style Markdown links anywhere in
 * the text (a sentence, a list item, a quote), plus inline code references the daemon resolved to a video file
 * (`resolvedFile`). External URLs, embeds, code spans and fences, and unsupported files stay as they are; the
 * same clip linked twice in one piece gets one player. Playback itself is the existing card's, on click only.
 */
export function linkedMedia(text: string, definitions?: Map<string, ReferenceDefinition>, resolvedFile?: (path: string) => string | null | undefined): LinkedVideo[] {
  if (!MEDIA_EXT_HINT.test(text)) return []
  const out: LinkedVideo[] = [], seen = new Set<string>()
  const add = (source: string, label: string) => {
    const video = videoReference(source), audio = video ? null : audioReference(source)
    const reference = video ?? audio
    if (reference?.kind !== 'local' || seen.has(reference.value) || out.length >= 8) return
    seen.add(reference.value)
    out.push({ source, alt: linkLabel(label) || videoBaseName(reference.value), ...(audio ? { isAudio: true } : {}) })
  }
  let fence = ''
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) { if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length) fence = ''; continue }
    if (marker) { fence = marker[1]!; continue }
    // A definition line names where a reference points; only a use of it is a link in the reply.
    if (/^ {0,3}\[[^\]\n]+\]:/.test(line)) continue
    if (resolvedFile && line.includes('`')) {
      for (const span of line.matchAll(CODE_SPAN_TOKEN)) {
        const candidate = fileRefCandidate(span[2]!)
        if (!candidate) continue
        const exact = candidate.text !== candidate.path ? resolvedFile(candidate.text) : null
        const resolved = exact ?? resolvedFile(candidate.path)
        if (resolved) add(resolved, videoBaseName(resolved))
      }
    }
    const prose = line.replace(CODE_SPAN_TOKEN, ' ').replace(IMAGE_TOKEN_STRIP, ' ')
    for (const m of prose.matchAll(LINK_TOKEN)) add((m[2] ?? m[3] ?? '').trim(), m[1]!)
    if (!definitions?.size) continue
    const rest = prose.replace(LINK_TOKEN, ' ')
    for (const m of rest.matchAll(REFERENCE_LINK_TOKEN)) {
      const definition = definitions.get(normalizeReferenceLabel(m[2]!.trim() ? m[2]! : m[1]!))
      if (definition) add(definition.destination, m[1]!)
    }
    for (const m of rest.replace(REFERENCE_LINK_TOKEN, ' ').matchAll(SHORTCUT_LINK_TOKEN)) {
      if (m[1]!.trim().startsWith('^')) continue
      const definition = definitions.get(normalizeReferenceLabel(m[1]!))
      if (definition) add(definition.destination, m[1]!)
    }
  }
  return out
}

/** The linked local videos only, for callers that draw no audio player. */
export const linkedVideos = (text: string, definitions?: Map<string, ReferenceDefinition>, resolvedFile?: (path: string) => string | null | undefined): LinkedVideo[] =>
  linkedMedia(text, definitions, resolvedFile).filter(item => !item.isAudio)

/** The images of a line holding nothing else, or null when the line is prose (including an unresolved reference image). */
function ownLineImages(line: string, definitions: Map<string, ReferenceDefinition>): TextSegment[] | null {
  if (!IMAGE_LINE.test(line)) return null
  const images: TextSegment[] = []
  for (const m of line.matchAll(IMAGE_TOKEN)) {
    const mark = (source: string) => audioReference(source) ? { isAudio: true } : videoReference(source) ? { isVideo: true } : {}
    if (m[1] !== undefined) { const source = (m[2] ?? m[3])!; images.push({ kind: 'image', alt: m[1].trim(), source, ...mark(source) }); continue }
    const alt = (m[4] ?? m[6])!, label = m[4] !== undefined && m[5]!.trim() ? m[5]! : alt
    const definition = definitions.get(normalizeReferenceLabel(label))
    if (!definition) return null
    images.push({ kind: 'image', alt: alt.trim(), source: definition.destination, ...mark(definition.destination) })
  }
  return images.length ? images : null
}
const cache = new Map<string, MarkdownPart[]>()
const MAX_MD_CACHE = 256
/** Top-level fences only: nested list/quote fences remain native Markdown. */
export function markdownParts(source: string): MarkdownPart[] {
  const hit = cache.get(source)
  if (hit) return hit
  // Fast path: plain prose with no fenced code blocks, Markdown images, or video media avoids line splits and regex passes.
  if (!source.includes('```') && !source.includes('~~~') && !source.includes('![') && !/<(?:video|audio)\b/i.test(source) && !MEDIA_EXT_HINT.test(source)) {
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
  const push = (kind: MarkdownPart['kind'], text: string, lang?: string, alt?: string, closed?: boolean, extra?: { isVideo?: boolean; isAudio?: boolean; poster?: string; link?: string }) => {
    if (text) parts.push({ kind, text, language: lang, ...(alt !== undefined ? { alt } : {}), ...(closed !== undefined ? { closed } : {}), ...(extra?.isVideo ? { isVideo: true } : {}), ...(extra?.isAudio ? { isAudio: true } : {}), ...(extra?.poster ? { poster: extra.poster } : {}), ...(extra?.link ? { link: extra.link } : {}), key: String(parts.length) })
  }
  // Reference images resolve against the whole document's definitions, including ones after a fence.
  const definitions = collectReferenceDefinitions(source)
  const flush = () => {
    for (const segment of splitImages(prose.join('\n'), definitions)) segment.kind === 'image' ? push('image', segment.source, undefined, segment.alt, undefined, segment) : push('prose', segment.text)
    prose = []
  }
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) {
        push('code', code.join('\n'), language, undefined, true); code = []; fence = ''
      } else code.push(rawLine)
    } else if (marker && !(marker[1]![0] === '`' && marker[2]!.includes('`'))) {
      flush(); fence = marker[1]!; language = marker[2]!.trim().split(/\s+/)[0] ?? ''
    } else prose.push(rawLine)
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

export function codeMoreLabel(text: string, preview: string): string {
  // A character limit can cut through a single line.
  if (!preview.endsWith('\n')) return 'Show remaining code'
  let lines = text.endsWith('\n') ? 0 : 1
  for (let i = text.indexOf('\n', preview.length); i >= 0; i = text.indexOf('\n', i + 1)) lines++
  return `Show ${lines} more ${lines === 1 ? 'line' : 'lines'}`
}

export function CodeMore({ text, preview, onExpand }: { text: string; preview: string; onExpand: () => void }) {
  const t = useTheme()
  const label = useMemo(() => codeMoreLabel(text, preview), [text, preview])
  return <div style={{ display: 'flex', flexDirection: 'column', padding: 4, borderTopWidth: 1, borderColor: t.borderLight, backgroundColor: t.codeSurface, borderBottomLeftRadius: CODE.radius, borderBottomRightRadius: CODE.radius }}>
    <Button testId="code-more" variant="ghost" size="sm" onClick={onExpand} style={{ alignSelf: 'stretch' }}>{label}</Button>
  </div>
}

export function visibleCodeChunks(text: string, chunks: string[], expanded: boolean, wrap: boolean, diff: boolean): string[] {
  if (!expanded) return chunks.slice(0, 1)
  // Each native code node owns its horizontal offset. Keep an unwrapped fence
  // in one node. Wrapped text and styled diff runs still use virtual rows.
  return wrap || diff ? chunks : [text]
}

export function lineChunks(text: string): string[] {
  const chunks: string[] = []
  // Keep the next newline across character cuts, including a very long single line.
  let newline = text.indexOf('\n')
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + TOOL_RESULT_CHAR_LIMIT)
    for (let lines = 1; newline >= 0 && newline < end; lines++) {
      if (lines === TOOL_RESULT_LINE_LIMIT) end = newline + 1
      newline = text.indexOf('\n', newline + 1)
    }
    const last = text.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff && end < text.length) {
      end++
      if (newline === end - 1) newline = text.indexOf('\n', end)
    }
    chunks.push(text.slice(start, end))
    start = end
  }
  return chunks.length ? chunks : ['']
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
  const lines = text.split('\n').map(l => (l.endsWith('\r') ? l.slice(0, -1) : l))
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

/** The toolbar and code live in separate virtual rows but share one surface. */
export const CodeHeader = memo(function CodeHeader({ part, expanded, wrap, onExpand, onWrap, runThreadId }: {
  part: MarkdownPart; expanded: boolean; wrap: boolean; onExpand?: () => void; onWrap: () => void
  /** Set when this block may run in the thread's terminal (#254); the caller gates shell/closed/truncation. */
  runThreadId?: string
}) {
  const t = useTheme()
  return <div testId="code-header" style={{ ...codeBar(t), borderTopLeftRadius: CODE.radius, borderTopRightRadius: CODE.radius, overflow: 'hidden', backgroundColor: t.codeSurface }}>
    <Label color={t.textSecondary} size={12} lineHeight={18} weight={500} font={FONT_MONO} truncate style={{ flexGrow: 1, minWidth: 0 }}>{part.language === 'mermaid' ? 'Mermaid source' : part.language || 'text'}</Label>
    {onExpand && <Button testId="code-expand" variant="ghost" size="sm" onClick={onExpand}>{expanded ? 'Show less' : 'Show more'}</Button>}
    {runThreadId && <RunCodeAction text={part.text} language={part.language} threadId={runThreadId} />}
    <IconButton testId="code-wrap" label={wrap ? 'Disable line wrap' : 'Wrap lines'} icon={T.textWrap} motion="wrapLines" glyph={13} size="sm" active={wrap} onClick={onWrap} />
    <CopyAction code text={part.text} testId="code-copy" />
  </div>
})

/** `pre` is padded .5rem .6rem; the body continues the header's surface. */
export const CodeChunk = memo(function CodeChunk({ text, language, wrap, first = true, last = true, start }: { start?: HunkCursor; text: string; language?: string; wrap: boolean; first?: boolean; last?: boolean }) {
  const t = useTheme()
  // `diff` and `patch` fences get the diff view's line styling (#294).
  if (isDiffLanguage(language)) return <DiffChunk text={text} start={start} wrap={wrap} first={first} last={last} />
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
const EMPTY_WIKI_PATHS: readonly string[] = []
function useWikiResolver(text: string, threadId: string | null, resolveFiles = true) {
  const wanted = text.includes('[[')
  const notes = useNotes(s => (wanted ? s.notes : NO_NOTES))
  const tasks = useTasks(s => (wanted ? s.tasks : NO_TASKS))
  const fileCandidates = useMemo(() => (resolveFiles && wanted ? wikiTargets(text).filter(target => target.includes('/') || /\.[a-z0-9]+$/i.test(target)) : EMPTY_WIKI_PATHS), [text, wanted, resolveFiles])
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

type LinkEvent = { value?: string; modifiers?: { ctrl?: boolean; cmd?: boolean } }

type FilePreview = { title: string; text: string; code: boolean; line?: number; whole?: boolean; markdown?: boolean; raw?: boolean }

/** Opens an external, pull/issue/run, `koko://`, image, or file link cleanly across any Markdown surface. */
export async function openMarkdownHref(
  href: string,
  opts?: {
    threadId?: string | null
    machineId?: string
    paneId?: string
    browser?: boolean
    onImage?: (source: string) => void
    onPreview?: (preview: FilePreview) => void
  },
): Promise<void> {
  const link = chatLink(href)
  if (opts?.browser && link.kind === 'external') {
    await openTarget(link.url).catch(e => reportError('Unable to open link', e))
    return
  }
  if (opts?.onImage && (localImageLink(href) || (link.kind === 'file' && isImageFile(link.path)))) {
    opts.onImage(href)
    return
  }
  try {
    if (link.kind === 'external') {
      const paneId = opts?.paneId ?? getFocusedPaneId()
      const target = await knownPullTarget(link.url)
      if (target && paneId && openTabFromPane(paneId, { kind: 'pr', ...target })) return
      const run = await knownRunTarget(link.url)
      if (run) { openRunTarget(run); return }
      const issue = await knownIssueTarget(link.url)
      if (issue) { openIssueTarget(issue); return }
      openTarget(link.url).catch(e => reportError('Unable to open link', e))
      return
    }
    const threadId = opts?.threadId ?? null
    const paneId = opts?.paneId ?? getFocusedPaneId()
    if (link.kind === 'unsupported' && link.host) { toast(kokoLinkRefusal(link.host)); return }
    if (link.kind === 'prompt') { openPromptLink(link); return }
    if (link.kind === 'thread') { openThreadPromptLink(link); return }
    if (link.kind === 'folder') {
      if (!threadId || !threadFilesAreLocal(threadId)) {
        reportError('Unable to open folder', new Error('This folder is on another computer. Open the chat on that computer.'))
        return
      }
      const target = absoluteThreadFile(threadId, link.path)
      if (!target) throw Error('Open the conversation again, then retry.')
      await openTarget(target)
      return
    }
    if (link.kind === 'koko') {
      if (link.target === 'note') { if (!paneId || !openTabFromPane(paneId, { kind: 'note', id: link.id })) openNote(link.id) }
      else if (!paneId || !openTabFromPane(paneId, { kind: 'task', id: link.id })) { goPage('tasks'); openTask(link.id) }
      return
    }
    if (link.kind !== 'file' || !threadId) return
    const client = threadClient(threadId, opts?.machineId)
    if (!client) return
    const workspaceFile = await resolveWorkspaceFile(client, threadId, link.path)
    let resolved: string
    if (workspaceFile) {
      resolved = workspaceFile
    } else {
      const outside = await allowOutsideFile(client, threadId, link.path)
      if (outside === 'cancelled') return
      resolved = outside ?? link.path
    }
    if (/\.(?:mp4|mov|mkv|webm|avi|zip|docx?|xlsx?|pptx?)$/i.test(resolved)) { void actOnThreadFile(threadId, resolved, 'open'); return }
    const isPdf = /\.pdf$/i.test(resolved)
    if (!isPdf) {
      const header = await client.call('threads.files.read', { thread_id: threadId, path: resolved, max_bytes: 512 })
      if (header.binary) { void actOnThreadFile(threadId, resolved, 'open'); return }
    }
    if (!paneId || !openTabFromPane(paneId, { kind: 'file', path: resolved, root: 'thread', ...(link.line ? { line: link.line } : {}) })) {
      if (!isPdf && opts?.onPreview) {
        const file = await client.call('threads.files.read', { thread_id: threadId, path: resolved })
        opts.onPreview({ title: link.line ? `${resolved}:${link.line}` : resolved, text: file.content, code: true, line: link.line, markdown: MARKDOWN_FILE.test(resolved) })
      } else {
        void actOnThreadFile(threadId, resolved, 'open')
      }
    }
  } catch (e) { reportError('Unable to open link', e) }
}

/** Shared link click, file context menu, image lightbox and file-preview modal for chat Markdown surfaces. */
function useChatLinkHandler() {
  const pane = usePaneAccess()
  const t = useTheme()
  const threadId = pane.get().selectedId
  const [preview, setPreview] = useState<FilePreview | null>(null)
  useTranscriptRowLease(preview !== null)
  // `diffPath` is the file's path in the thread diff (#385): undefined while the check runs, null when it has no diff.
  const [fileMenu, setFileMenu] = useState<{ path: string; at: { x: number; y: number }; diffPath?: string | null; diffThreadId?: string } | null>(null)
  const fileMenuCheck = useRef(0)
  const [image, setImage] = useState<string | null>(null)
  const open = useCallback((href: string, browser = false) => {
    const snap = pane.get()
    return openMarkdownHref(href, {
      browser,
      threadId: snap.selectedId,
      machineId: snap.selectedMachineId,
      paneId: pane.id,
      onImage: setImage,
      onPreview: setPreview,
    })
  }, [pane])
  const { onMouseDown, onLinkClick } = useMemo(() => linkClicks(open), [open])
  const onLinkContextMenu = useCallback((e: { value?: string; x?: number; y?: number }) => {
    if (!e.value) return
    const target = chatLink(e.value)
    if (target.kind !== 'file') return
    const snap = pane.get()
    // A subagent's changes land in its parent thread's diff, and its tabs open there (`openTabFromPane`).
    const openThread = snap.open.thread?.id === snap.selectedId ? snap.open.thread : null
    const diffThreadId = (openThread?.subagent ? openThread.parent_thread_id : null) ?? snap.selectedId ?? undefined
    const check = ++fileMenuCheck.current
    setFileMenu({ path: target.path, at: { x: e.x ?? 0, y: e.y ?? 0 }, diffThreadId })
    if (!diffThreadId) { setFileMenu((menu) => menu && fileMenuCheck.current === check ? { ...menu, diffPath: null } : menu); return }
    // The plain click's resolution first, so a link written from a subfolder still finds its changed file.
    void (async () => {
      let diffPath: string | null = null
      try {
        const client = threadClient(diffThreadId, snap.selectedMachineId)
        if (client) {
          const resolved = await resolveWorkspaceFile(client, diffThreadId, target.path)
            ?? underWorkspace(target.path, openThread?.cwd)
            ?? target.path
          const diff = await client.call('threads.diff', { thread_id: diffThreadId, source: { kind: 'thread' }, include_patch: false })
          diffPath = changedFileFor(diff.files, resolved)?.path ?? null
        }
      } catch { /* no diff entry to offer; the item explains itself below */ }
      if (fileMenuCheck.current === check) setFileMenu((menu) => menu ? { ...menu, diffPath } : menu)
    })()
  }, [pane])
  const linkProps = useMemo(() => ({ onLinkClick, onLinkContextMenu }), [onLinkClick, onLinkContextMenu])
  const previewText = preview?.text
  const previewDefinitions = useMemo(() => (previewText ? referenceDefinitionText(collectReferenceDefinitions(previewText).values()) : ''), [previewText])
  const rendered = !!preview?.markdown && !preview.raw
  const shown = preview && fromLine(preview.text, preview.whole || rendered ? undefined : preview.line)
  const overlays = (
    <>
      {fileMenu && threadId && <ContextMenu testId="reply-file-menu" at={fileMenu.at} onClose={() => { fileMenuCheck.current++; setFileMenu(null) }}>
        <MenuItem id="open-diff" testId="reply-file-open-diff" label="Open diff" icon={DOCK_ICONS.changes} motion="openDiff"
          detail={fileMenu.diffPath === undefined ? '…' : fileMenu.diffPath === null ? 'No changes' : undefined}
          disabled={!fileMenu.diffPath}
          onSelect={() => { if (fileMenu.diffPath && fileMenu.diffThreadId) { requestDiffFocus(fileMenu.diffThreadId, fileMenu.diffPath); openTabFromPane(pane.id, { kind: 'diff' }) } }} />
        <MenuItem id="reveal" label={osLabels().reveal} icon={A.revealFile} motion="revealFile" onSelect={() => void actOnThreadFile(threadId, fileMenu.path, 'reveal')} />
        <MenuItem id="open" label="Open" icon={A.openFileExternal} motion="openFileExternal" onSelect={() => void actOnThreadFile(threadId, fileMenu.path, 'open')} />
        <MenuItem id="copy-file" testId="reply-file-copy-file" label="Copy file" icon={A.copyFile} motion="copyFile" onSelect={() => void actOnThreadFile(threadId, fileMenu.path, 'copy')} />
        <ShowInExplorerItem threadId={threadId} file={fileMenu.path} />
      </ContextMenu>}
      {image && threadId && <ThreadImagePreview threadId={threadId} source={image} onClose={() => setImage(null)} />}
      {preview && shown && <Dialog width={820} radius={CODE.radius} onClose={() => setPreview(null)} testId="chat-link-preview">
        <DialogHeader title={preview.title} onClose={() => setPreview(null)} />
        {(shown.start > 1 || preview.markdown) && <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 16 }}>
          <Label color={muted(t)} style={{ flexGrow: 1 }}>{shown.start > 1 ? `From line ${shown.start}` : ''}</Label>
          {shown.start > 1 && <Button testId="chat-link-whole-file" variant="ghost" size="sm" onClick={() => setPreview({ ...preview, whole: true })}>Show whole file</Button>}
          {preview.markdown && <Button testId="chat-link-markdown-source" variant="ghost" size="sm" onClick={() => setPreview({ ...preview, raw: !preview.raw })}>{preview.raw ? 'Show preview' : 'Show source'}</Button>}
        </div>}
        <virtual-list style={{ height: 480 }} estimatedItemHeight={300} overdraw={240}>
          {(preview.code && !rendered ? lineChunks(shown.text) : textChunks(shown.text)).map((chunk, i, all) => <div key={i} onMouseDown={onMouseDown} style={preview.code && !rendered ? {} : { padding: 16 }}>{preview.code && !rendered ? <CodeChunk text={chunk} wrap first={i === 0} last={i === all.length - 1} /> : <FencedMarkdown source={chunk} definitions={previewDefinitions} wiki={rendered} threadId={threadId} theme={cachedMarkdownTheme(t)} {...linkProps} style={{ color: t.text, userSelect: 'text' }} />}</div>)}
        </virtual-list>
      </Dialog>}
    </>
  )
  return { threadId, pane, linkProps, onMouseDown, overlays }
}

export const Prose = memo(function Prose({ text, definitions, linkedVideos: showLinkedVideos = true }: { text: string; definitions?: string; linkedVideos?: boolean }) {
  const t = useTheme()
  const { threadId, pane, linkProps, onMouseDown, overlays } = useChatLinkHandler()
  const refs = text.includes('koko://')
  const notes = useNotes(s => (refs ? s.notes : NO_NOTES))
  const tasks = useTasks(s => (refs ? s.tasks : NO_TASKS))
  // Inline code that names a workspace file reads as a link once the daemon confirms it.
  const candidates = useMemo(() => fileRefCandidates(text), [text])
  const fileOf = useFileRefs(threadId, candidates)
  // A bare absolute path in prose links the same way once the daemon confirms
  // it names a file this client can open; a missing or refused one stays plain.
  const barePaths = useMemo(() => bareAbsolutePathCandidates(text), [text])
  const bareFileOf = useBareFileLinks(threadId, () => threadClientOrNull(threadId, pane.get().selectedMachineId), barePaths)
  const wikiResolve = useWikiResolver(text, threadId)
  // A link to a file this client cannot open (outside the workspace, on a machine that did not allow it) reads as plain text.
  const fileLinks = useMemo(() => absoluteFileLinks(text), [text])
  const refused = useRefusedFileLinks(threadId, () => threadClientOrNull(threadId, pane.get().selectedMachineId), fileLinks)
  const mathOn = useMathEnabled()
  // One transform for prose and alert bodies: table repair, wiki links, ref chips, file links, refused-file
  // unlinking, then inline math last (#75), so a formula's TeX is never chipified or linkified.
  const transform = useCallback((segment: string) => {
    const repaired = repairTablesMemo(segment)
    const wiki = wikiResolve ? resolveWikiLinks(repaired, wikiResolve) : repaired
    const chips = refs || wiki !== repaired ? chipifyKokoRefs(wiki, id => notes.find(n => n.id === id), id => tasks[id]) : wiki
    const coded = chips.includes('`') ? linkifyFileRefs(chips, fileOf) : chips
    const linked = barePaths.length ? linkifyBareAbsolutePaths(coded, bareFileOf) : coded
    const unlinked = linkifyBareUrls(unlinkFileLinks(linked, refused))
    return mathOn ? rewriteInlineMath(unlinked) : unlinked
  }, [refs, notes, tasks, fileOf, barePaths, bareFileOf, refused, wikiResolve, mathOn])
  // Display formulas split out first (#75); alerts split inside each prose segment.
  const mathSegments = useMemo(() => (mathOn && hasMath(text) ? splitMath(text) : null), [text, mathOn])
  const source = useMemo(() => mathSegments
    ? mathSegments.map(segment => segment.kind === 'markdown' ? transform(segment.text) : segment.source).join('\n')
    : transform(text), [mathSegments, text, transform])
  // The whole answer's definitions ride into this piece, so its reference links resolve wherever they are defined.
  const carried = useMemo(() => withReferenceDefinitions(source, definitions ?? ''), [source, definitions])
  const linkIcons = useLinkIcons(carried, threadId, t)
  const theme = useMemo(() => { const base = cachedMarkdownTheme(t); return { ...base, markdown: { ...base.markdown, linkIcons: [...linkIcons, ...base.markdown.linkIcons] } } }, [t, linkIcons])
  // FencedMarkdown, not the raw node, so tables in the prose carry their copy menu (#253) beside the diff fences.
  const proseNode = (segmentSource: string) => <FencedMarkdown testId="reply-prose" source={segmentSource} threadId={threadId} theme={theme} skipRepair skipAlerts {...linkProps} style={{ color: t.text, userSelect: 'text' }} />
  const alertNode = (segmentSource: string) => {
    const parts = splitAlerts(segmentSource)
    if (parts.length === 1 && parts[0]!.kind === 'text') return proseNode(withReferenceDefinitions(transform(segmentSource), definitions ?? ''))
    return <div testId="reply-prose" style={{ display: 'flex', flexDirection: 'column', gap: BLOCK_MARGIN }}>
      {parts.map((segment, i) => segment.kind === 'alert'
        ? <AlertCallout key={i} kind={segment.alert}><FencedMarkdown source={withReferenceDefinitions(transform(segment.body), definitions ?? '')} threadId={threadId} theme={theme} skipRepair skipAlerts {...linkProps} style={{ color: t.text, userSelect: 'text' }} /></AlertCallout>
        : <FencedMarkdown key={i} source={withReferenceDefinitions(transform(segment.text), definitions ?? '')} threadId={threadId} theme={theme} skipRepair skipAlerts {...linkProps} style={{ color: t.text, userSelect: 'text' }} />)}
    </div>
  }
  // A linked local clip plays below its link (#417); the link and its file menu stay as written. The
  // standalone-link row passes `linkedVideos={false}` because it draws the player beside this link itself.
  const players = useMemo(() => showLinkedVideos
    ? linkedMedia(text, collectReferenceDefinitions(`${definitions ?? ''}\n${text}`), fileOf)
    : [], [showLinkedVideos, text, definitions, fileOf])
  return <>
    <div onMouseDown={onMouseDown} style={{ display: 'flex', flexDirection: 'column' }}>
    {mathSegments?.some(segment => segment.kind === 'math')
      ? <div testId="reply-prose" style={{ display: 'flex', flexDirection: 'column', gap: BLOCK_MARGIN }}>
        {mathSegments.map((segment, i) => segment.kind === 'math'
          ? <MathFence key={i} tex={segment.tex} source={segment.source} />
          : <div key={i} style={{ display: 'flex', flexDirection: 'column' }}>{alertNode(segment.text)}</div>)}
      </div>
      : alertNode(text)}
    </div>
    {players.map(item => <ThreadImage key={item.source} threadId={threadId} source={item.source} alt={item.alt} isVideo={!item.isAudio} isAudio={item.isAudio} />)}
    {overlays}
  </>
})

/** Keep the full result out of the transcript row's scroll area. */
export function TextDetail({ text, title, code = false, onClose }: { text: string; title: string; code?: boolean; onClose: () => void }) {
  return code ? <OutputView text={text} title={title} onClose={onClose} /> : <MarkdownDetail text={text} title={title} onClose={onClose} />
}

function MarkdownDetail({ text, title, onClose }: { text: string; title: string; onClose: () => void }) {
  useTranscriptRowLease(true)
  const t = useTheme()
  const chunks = useMemo(() => textChunks(text), [text])
  const definitions = useMemo(() => referenceDefinitionText(collectReferenceDefinitions(text).values()), [text])
  return <Dialog width={760} radius={CODE.radius} onClose={onClose} testId="text-detail">
    <DialogHeader title={title} onClose={onClose} />
    <div style={{ display: 'flex', justifyContent: 'flex-end', paddingRight: 16 }}><CopyAction text={text} /></div>
    <virtual-list style={{ height: 480 }} estimatedItemHeight={400} overdraw={240}>
      {chunks.map((chunk, i) => <div key={i} style={{ padding: 12 }}>
        <FencedMarkdown source={chunk} definitions={definitions} theme={cachedMarkdownTheme(t)} style={{ color: t.text, userSelect: 'text' }} />
      </div>)}
    </virtual-list>
  </Dialog>
}

/** `KOKO_REPLY_CULL=0` keeps every piece of a long reply mounted (the A/B control for `BoundedMarkdown`'s culling). */
const REPLY_CULL = PATCHED_NATIVE && process.env.KOKO_REPLY_CULL !== '0'
/** Pieces stay mounted this far above and below the visible part of a reply, so a scroll finds them painted. */
const OVERSCAN = Number(process.env.KOKO_REPLY_OVERSCAN ?? 600)

type Piece = { kind: 'text'; text: string } | { kind: 'image'; source: string; alt: string; isVideo?: boolean; isAudio?: boolean; poster?: string; link?: string } | { kind: 'alert'; alert: import('./mdDialects.ts').AlertKind; body: string }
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
  const [collapsed, setCollapsed] = useRowState(key + ':collapsed', false)
  const chunks = useMemo(() => lineChunks(text), [text])
  const shown = collapsed ? [] : expanded ? chunks : chunks.slice(0, 1)
  const offsets = useMemo(() => expanded && !collapsed ? patchOffsets(chunks) : [], [chunks, expanded, collapsed])
  return <div testId="diff-fence" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    <InlineDiffHeader chunks={chunks} text={raw} collapsed={collapsed} onCollapse={() => setCollapsed(!collapsed)} expanded={expanded} wrap={wrap} onWrap={() => setWrap(!wrap)} onExpand={chunks.length > 1 ? () => setExpanded(!expanded) : undefined} />
    {shown.map((chunk, i) => <CodeChunk key={i} start={offsets[i]} text={chunk} language={language} wrap={wrap} first={i === 0} last={i === chunks.length - 1} />)}
    {!collapsed && !expanded && chunks.length > 1 && <CodeMore text={text} preview={chunks[0]!} onExpand={() => setExpanded(true)} />}
  </div>
})

/** 32-bit FNV-1a of `text`: an identity for a diff fence's row state that survives remounts. */
function contentHash(text: string): string {
  const identity = bloodIdentity(text)
  if (identity !== undefined) return identity.toString(36)
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  return (hash >>> 0).toString(36)
}

type FencedBlock =
  | { kind: 'markdown'; text: string }
  | { kind: 'diff'; text: string; raw: string; language: string }
  | { kind: 'mermaid'; code: string }
  | { kind: 'svg'; code: string }
  | { kind: 'suggestion'; code: string; range?: string }
  | { kind: 'details'; summary: string; body: string; open: boolean }
  | { kind: 'alert'; alert: import('./mdDialects.ts').AlertKind; body: string }
  | { kind: 'math'; tex: string; source: string }
  | { kind: 'table'; text: string; table: ParsedTable }

/** A display formula inside Markdown that native `<markdown>` or a worker-parsed document draws (#75). The Preview/Source
 *  choice is row state keyed by the formula, so a culled piece comes back as the reader left it. */
const MathFence = memo(function MathFence({ tex, source }: { tex: string; source: string }) {
  const key = useMemo(() => `math-fence:${tex.length}:${contentHash(tex)}`, [tex])
  const [showSource, setShowSource] = useRowState(`${key}:source`, false)
  return <MathBlock tex={tex} source={source} showSource={showSource} onSource={setShowSource} />
})

const MermaidFence = memo(function MermaidFence({ code }: { code: string }) {
  const key = useMemo(() => `mermaid-fence:${code.length}:${contentHash(code)}`, [code])
  const [showSource, setShowSource] = useRowState(`${key}:source`, false)
  return <MermaidBlock code={code} source={showSource} onSource={setShowSource} />
})

const SvgFence = memo(function SvgFence({ code }: { code: string }) {
  const key = useMemo(() => `svg-fence:${code.length}:${contentHash(code)}`, [code])
  const [showSource, setShowSource] = useRowState(`${key}:source`, false)
  return <SvgBlock code={code} source={showSource} onSource={setShowSource} />
})

export const SuggestionBlock = memo(function SuggestionBlock({ code, range }: { code: string; range?: string }) {
  const t = useTheme()
  const display = useMemo(() => code.split('\n').map(l => `+ ${l}`).join('\n'), [code])
  const addTint = diffTint(t, 'add')
  const addTheme = diffRunTheme(t, 'add')
  return <div testId="suggestion-block" style={{ display: 'flex', flexDirection: 'column', borderRadius: CODE.radius, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.codeSurface, overflow: 'hidden', minWidth: 0 }}>
    <div testId="code-header" style={codeBar(t)}>
      <Label color={t.textSecondary} size={12} lineHeight={18} weight={500} font={FONT_MONO} truncate style={{ flexGrow: 1, minWidth: 0 }}>
        {range ? `Suggested change (${range})` : 'Suggested change'}
      </Label>
      <CopyAction code text={code} testId="code-copy" />
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 9.6, paddingRight: 9.6, paddingTop: 6, paddingBottom: 8, minWidth: 0, ...(addTint ? { backgroundColor: addTint } : {}) }}>
      <code softWrap code={display || '+ '} theme={addTheme} style={{ minWidth: 0, userSelect: 'text' }} />
    </div>
  </div>
})

const DetailsBlock = memo(function DetailsBlock({
  summary,
  body,
  defaultOpen,
  document,
  definitions,
  threadId,
  hostProps,
  textStyle,
}: {
  summary: string
  body: string
  defaultOpen: boolean
  document: boolean
  definitions: string
  threadId?: string | null
  hostProps: Record<string, unknown>
  textStyle: MarkdownProps['style']
}) {
  const t = useTheme()
  const key = useMemo(() => `details:${summary.length}:${body.length}:${contentHash(summary + '\0' + body)}`, [summary, body])
  const [expanded, setExpanded] = useRowState(`${key}:open`, defaultOpen)
  const toggle = useCallback(() => setExpanded(!expanded), [expanded, setExpanded])
  return <div testId="details-block" style={{ display: 'flex', flexDirection: 'column', borderRadius: CODE.radius, borderWidth: 1, borderColor: t.borderLight, backgroundColor: ink(t, 0.025), minWidth: 0 }}>
    <div
      testId="details-toggle"
      role="button"
      tabIndex={0}
      aria-expanded={expanded}
      aria-label={summary}
      onClick={toggle}
      onKeyDown={e => {
        const k = e.key?.toLowerCase()
        if (k === 'enter' || k === 'space' || e.key === ' ') {
          e.preventDefault?.()
          toggle()
        }
      }}
      style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 10, paddingRight: 12, paddingTop: 7, paddingBottom: 7, cursor: 'pointer', minWidth: 0 }}
    >
      <Icon source={expanded ? T.chevronDown : T.chevronRight} size={14} color={muted(t)} />
      <Label color={t.text} weight={500} style={{ whiteSpace: 'normal', flexGrow: 1 }}>{summary}</Label>
    </div>
    {expanded && body ? (
      <div testId="details-body" style={{ display: 'flex', flexDirection: 'column', paddingLeft: 12, paddingRight: 12, paddingBottom: 10, paddingTop: 2, minWidth: 0 }}>
        <FencedMarkdown {...hostProps} document={document} definitions={definitions} skipRepair skipAlerts={false} threadId={threadId} style={textStyle} source={body} />
      </div>
    ) : null}
  </div>
})

const EMPTY_FOOTNOTE_LABELS: ReadonlySet<string> = new Set()

function collectFootnoteLabels(text: string): Set<string> {
  const labels = new Set<string>()
  if (!text.includes('[^')) return labels
  let fence = ''
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const fm = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (fm && fm[1]![0] === fence[0] && fm[1]!.length >= fence.length && !fm[2]!.trim()) fence = ''
      continue
    }
    if (fm && !(fm[1]![0] === '`' && fm[2]!.includes('`'))) { fence = fm[1]!; continue }
    const def = /^ {0,3}(?:> ?)*\[\^([^\]\s]+)\]:/.exec(line)
    if (def) labels.add(def[1]!)
  }
  return labels
}

/**
 * When `FencedMarkdown` splits a document across diagrams/formulas/tables, footnote citations (`[^1]`) in one chunk
 * cannot see definitions (`[^1]: ...`) in a later chunk, so `pulldown-cmark` would render literal `[^1]`. Rewrite only
 * citations whose definitions exist elsewhere in the document into `[1]`, matching native `Event::FootnoteReference`.
 */
export function resolveCrossBlockFootnotes(text: string, definedLabels: ReadonlySet<string>): string {
  if (definedLabels.size === 0 || !text.includes('[^')) return text
  const lines = text.split('\n')
  const out: string[] = []
  let fence = ''
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const fm = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      out.push(rawLine)
      if (fm && fm[1]![0] === fence[0] && fm[1]!.length >= fence.length && !fm[2]!.trim()) fence = ''
      continue
    }
    if (fm && !(fm[1]![0] === '`' && fm[2]!.includes('`'))) { fence = fm[1]!; out.push(rawLine); continue }
    if (!line.includes('[^') || /^ {0,3}(?:> ?)*\[\^[^\]\s]+\]:/.test(line)) { out.push(rawLine); continue }
    let rebuilt = ''
    let i = 0
    while (i < line.length) {
      if (line[i] === '\\' && line[i + 1] === '`') { rebuilt += line.slice(i, i + 2); i += 2; continue }
      if (line[i] === '`') {
        let ticks = 0
        while (line[i + ticks] === '`') ticks++
        const close = line.indexOf('`'.repeat(ticks), i + ticks)
        const end = close < 0 ? i + ticks : close + ticks
        rebuilt += line.slice(i, end)
        i = end
        continue
      }
      if (line[i] === '[' && line[i + 1] === '^' && line[i - 1] !== '!' && line[i - 1] !== '\\') {
        const close = line.indexOf(']', i + 2)
        if (close > i + 2) {
          const label = line.slice(i + 2, close)
          const after = line[close + 1]
          if (!/\s/.test(label) && definedLabels.has(label) && after !== ':' && after !== '(') {
            rebuilt += `[${label}]`
            i = close + 1
            continue
          }
        }
      }
      rebuilt += line[i]
      i++
    }
    out.push(rebuilt + (rawLine.endsWith('\r') ? '\r' : ''))
  }
  return out.join('\n')
}

// PR descriptions must use their repository's image loader, including for nested Markdown.
const TableImage = createContext<ComponentType<{ source: string; alt: string; room: number; compact: boolean }> | null>(null)
export const TableImageProvider = TableImage.Provider

/** Only image tables need custom cells. Keep escaped markers, links and code in native Markdown. */
export function imageTableRows(table: ParsedTable, definitions: string) {
  if (!table.source.includes('![')) return null
  const refs = collectReferenceDefinitions(definitions)
  let found = false
  const rows = [table.header, ...table.rows].map(row => row.map((cell): TextSegment[] => {
    const parts = inlineImages(cell, '', refs, { spanOpen: 0, afterBlank: false, inTable: false })
    if (!parts || parts.some(part => part.kind === 'image' && part.isAudio)) return [{ kind: 'text', text: cell }]
    found = true
    return parts
  }))
  return found ? rows : null
}

function ImageTable({ rows, table, renderImage, renderText }: {
  rows: TextSegment[][][]
  table: ParsedTable
  renderImage: (source: string, alt: string, room: number) => ReactNode
  renderText: (source: string, header: boolean) => ReactNode
}) {
  const t = useTheme()
  const [box, width] = useBoxWidth()
  // Subtract the outer border, then the padding and divider inside each equal-width column.
  const padding = 8
  const room = Math.floor((width - 2) / table.header.length) - 2 * padding - 1
  return <div ref={box} testId="image-table" style={{ display: 'flex', flexDirection: 'column', alignSelf: 'stretch', borderWidth: 1, borderColor: t.borderLight }}>
    {rows.map((row, i) => <div key={i} style={{ display: 'flex', borderTopWidth: i ? 1 : 0, borderColor: t.borderLight }}>
      {row.map((cell, j) => {
        const align = table.alignments[j]
        const alignItems = align === 'right' ? 'flex-end' : align === 'center' ? 'center' : 'flex-start'
        return <div key={j} style={{
          display: 'flex', flexDirection: 'column', alignItems, flexGrow: 1, flexBasis: 0, minWidth: 0,
          gap: 4, padding, borderLeftWidth: j ? 1 : 0, borderColor: t.borderLight,
        }}>
          {cell.map((part, k) => <div key={k} style={{ display: 'flex', flexDirection: 'column', maxWidth: '100%' }}>
            {part.kind === 'text' ? part.text.trim() && renderText(part.text.trim(), i === 0)
              : room > 0 && renderImage(part.source, part.alt, room)}
          </div>)}
        </div>
      })}
    </div>)}
  </div>
}

/**
 * Drop-in for `<markdown>` (and, with `document`, a worker-parsed `DocumentMarkdown`) that also draws `diff` / `patch`,
 * `mermaid`, `svg`, `suggestion`, `<details>` blocks, tables, alerts, and typeset math (#75) across every Markdown surface.
 * With `wiki`, `[[target]]` links also resolve against known notes, tasks, and workspace files (#55), as in the
 * transcript; file previews opt in, other surfaces (PR bodies, release notes) keep the literal text.
 */
export const FencedMarkdown = memo(function FencedMarkdown({ document = false, definitions, skipRepair = false, skipAlerts = false, wiki = false, threadId, ...props }: MarkdownProps & { document?: boolean; definitions?: string; skipRepair?: boolean; skipAlerts?: boolean; wiki?: boolean; threadId?: string | null }) {
  const Image = useContext(TableImage)
  const defaultLinkClick = useCallback((e: LinkEvent) => {
    if (e.value) void openMarkdownHref(e.value, { threadId, browser: browserClick(e) })
  }, [threadId])
  const hostProps = props.onLinkClick ? props : { ...props, onLinkClick: defaultLinkClick }
  const wikiResolve = useWikiResolver(wiki ? (props.source ?? '') : '', threadId ?? null)
  const source = useMemo(() => {
    const repaired = skipRepair ? (props.source ?? '') : repairTablesMemo(props.source ?? '')
    const linked = wikiResolve ? resolveWikiLinks(repaired, wikiResolve) : repaired
    return skipRepair ? linked : linkifyBareUrls(linked)
  }, [props.source, skipRepair, wikiResolve])
  const mathOn = useMathEnabled()
  const blocks = useMemo((): FencedBlock[] | null => {
    const special = splitSpecialBlocks(source)
    const base: FencedBlock[] = special ?? [{ kind: 'markdown', text: source }]
    let changed = special !== null
    // Split alerts out of top-level markdown segments so alert callouts work inside PRs, previews, and <details>
    // without breaking <details> tags or diagram fences apart.
    const withAlerts: FencedBlock[] = []
    for (const block of base) {
      if (block.kind !== 'markdown' || skipAlerts || !block.text.includes('[!')) { withAlerts.push(block); continue }
      const parts = splitAlerts(block.text)
      if (parts.some(segment => segment.kind === 'alert')) {
        changed = true
        for (const segment of parts) {
          withAlerts.push(segment.kind === 'alert' ? { kind: 'alert', alert: segment.alert, body: segment.body } : { kind: 'markdown', text: segment.text })
        }
      } else {
        withAlerts.push(block)
      }
    }
    // Tables split out of the prose so each carries its copy menu (#253); the
    // parsed table reads the source as written, before any math rewrite.
    const withTables: FencedBlock[] = []
    for (const block of withAlerts) {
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
  }, [source, mathOn, skipAlerts])
  const Prose = document ? DocumentMarkdown : 'markdown'
  // Definitions from a larger document ride into every piece; a document split at a special fence or formula carries its own.
  const carried = useMemo(() => definitions ?? (blocks ? referenceDefinitionText(collectReferenceDefinitions(source).values()) : ''), [definitions, blocks, source])
  const footnoteLabels = useMemo(() => (blocks && blocks.length > 1 && source.includes('[^') ? collectFootnoteLabels(source) : EMPTY_FOOTNOTE_LABELS), [blocks, source])
  if (!blocks) return <Prose {...hostProps} source={withReferenceDefinitions(source, carried)} />
  if (blocks.length === 1 && blocks[0]!.kind === 'markdown') return <Prose {...hostProps} source={withReferenceDefinitions(blocks[0]!.text, carried)} />
  // The caller's box (a capped height that scrolls, margins, size) belongs to the whole document; the pieces keep the
  // text style (colour, selection), or each prose piece would be capped and scroll on its own.
  const [box, text] = splitBoxStyle(hostProps.style)
  const { ref: _ref, ...rest } = hostProps as MarkdownProps & { ref?: unknown }
  const renderTable = (block: Extract<FencedBlock, { kind: 'table' }>) => {
    const rows = Image || threadId ? imageTableRows(block.table, carried) : null
    const prose = (value: string) => withReferenceDefinitions(resolveCrossBlockFootnotes(value, footnoteLabels), carried)
    if (!rows) return <Prose {...rest} style={text} source={prose(block.text)} />
    return <ImageTable rows={rows} table={block.table}
      renderImage={(source, alt, room) => Image
        ? <Image source={source} alt={alt} room={room} compact />
        : <ThreadImage threadId={threadId ?? null} source={source} alt={alt} maxWidth={room} />}
      renderText={(value, header) => <markdown {...rest} style={header ? { ...text, fontWeight: 600 } : text} source={prose(mathOn ? rewriteInlineMath(value) : value)} />} />
  }
  const firstProse = blocks.findIndex(block => block.kind === 'markdown')
  return <div style={{ display: 'flex', flexDirection: 'column', gap: BLOCK_MARGIN, minWidth: 0, ...box }}>
    {blocks.map((block, i) => block.kind === 'diff'
      ? <DiffFence key={i} text={block.text} raw={block.raw} language={block.language} />
      : block.kind === 'mermaid'
        ? <MermaidFence key={i} code={block.code} />
      : block.kind === 'svg'
        ? <SvgFence key={i} code={block.code} />
      : block.kind === 'suggestion'
        ? <SuggestionBlock key={i} code={block.code} {...(block.range ? { range: block.range } : {})} />
      : block.kind === 'details'
        ? <DetailsBlock key={i} summary={block.summary} body={block.body} defaultOpen={block.open} document={document} definitions={carried} threadId={threadId} hostProps={rest} textStyle={text} />
      : block.kind === 'alert'
        ? <AlertCallout key={i} kind={block.alert}><FencedMarkdown {...rest} document={document} definitions={carried} skipRepair skipAlerts threadId={threadId} style={text} source={resolveCrossBlockFootnotes(block.body, footnoteLabels)} /></AlertCallout>
      : block.kind === 'math'
        ? <MathFence key={i} tex={block.tex} source={block.source} />
      : block.kind === 'table'
        ? <TableBlock key={i} table={block.table}>{renderTable(block)}</TableBlock>
      : <div key={i} style={{ display: 'flex', flexDirection: 'column' }}><Prose {...(i === firstProse ? hostProps : rest)} style={text} source={withReferenceDefinitions(resolveCrossBlockFootnotes(block.text, footnoteLabels), carried)} /></div>)}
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
export const BoundedMarkdown = memo(function BoundedMarkdown({ text, tone = 'bright', stream, at, linkedVideos: showLinkedVideos = false }: { text: string; tone?: 'bright' | 'muted'; stream?: MarkdownStream; at?: string; linkedVideos?: boolean }) {
  const t = useTheme()
  const { threadId, pane, linkProps: linkHandlers, onMouseDown, overlays } = useChatLinkHandler()
  // The reply's reference definitions, carried into every piece so a definition resolves uses in earlier pieces
  // too. The carried text changes only when the definitions do, so settled pieces keep their identity while streaming.
  const definitions = useMemo(() => collectReferenceDefinitions(text), [text])
  const definitionText = useMemo(() => referenceDefinitionText(definitions.values()), [definitions])
  const wikiResolve = useWikiResolver(text, threadId, !stream)
  const splitTail = useMemo(() => stream ? createStreamingSplitter() : null, [!!stream])
  // Assistant replies only (#417): inline code naming a workspace file resolves like settled prose, so a
  // resolved clip reference gets its player. Streaming text never asks the daemon.
  const fileCandidates = useMemo(() => showLinkedVideos && !stream ? fileRefCandidates(text) : [], [showLinkedVideos, stream, text])
  const fileOf = useFileRefs(threadId, fileCandidates)
  // Bare absolute paths in the settled reply, confirmed like Prose's; streaming text never asks.
  const barePaths = useMemo(() => showLinkedVideos && !stream ? bareAbsolutePathCandidates(text) : [], [showLinkedVideos, stream, text])
  const bareFileOf = useBareFileLinks(threadId, () => threadClientOrNull(threadId, pane.get().selectedMachineId), barePaths)
  const transform = useCallback((segment: string) => {
    const repaired = repairTablesMemo(segment)
    const wiki = wikiResolve ? resolveWikiLinks(repaired, wikiResolve) : repaired
    const coded = showLinkedVideos && !stream && wiki.includes('`') ? linkifyFileRefs(wiki, fileOf) : wiki
    const linked = barePaths.length ? linkifyBareAbsolutePaths(coded, bareFileOf) : coded
    return linkifyBareUrls(linked)
  }, [wikiResolve, showLinkedVideos, stream, fileOf, barePaths, bareFileOf])
  // Text pieces, the images split out of them, and alert callouts, in order.
  const pieces = useMemo(() => splitImages(text, definitions).flatMap((segment): Piece[] =>
    segment.kind === 'image' ? [segment] : splitAlerts(segment.text).flatMap((part): Piece[] =>
      part.kind === 'alert' ? [{ kind: 'alert', alert: part.alert, body: transform(part.body) }] : textChunks(part.text).map(chunk => ({ kind: 'text', text: transform(chunk) })))), [text, definitions, transform])
  const gaps = useMemo(() => pieces.map((piece, i) => {
    const before = pieces[i - 1]
    return !before ? 0 : before.kind === 'text' && piece.kind === 'text' ? Math.max(endMarginMemo(before.text), startMarginMemo(piece.text)) : BLOCK_MARGIN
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
  return <>
    <div ref={column} onMouseDown={onMouseDown} style={{ display: 'flex', flexDirection: 'column' }}>
      {pieces.map((piece, i) => {
        const last = i === pieces.length - 1, gap = gaps[i]!
        const spacer = cull && culled.set.has(i) ? heights.current.get(i) : undefined
        if (spacer) return <div key={i} style={{ height: spacer.height, flexShrink: 0, ...(gap ? { marginTop: gap } : {}) }} />
        const renderStreamingOrSettled = (rawText: string) => {
          const split = splitTail?.(rawText)
          if (!split) {
            return <StreamMarkdown source={withReferenceDefinitions(rawText, definitionText)} {...(MARKDOWN_STREAM ? { theme, stream } : { theme: withStream(theme, stream) })} {...linkHandlers} style={style} />
          }
          return <div style={{ display: 'flex', flexDirection: 'column', gap: BLOCK_MARGIN, minWidth: 0 }}>
            <FencedMarkdown source={split.settled} definitions={definitionText} skipRepair skipAlerts threadId={threadId} theme={theme} {...linkHandlers} style={style} />
            {split.tail ? <StreamMarkdown source={withReferenceDefinitions(split.tail, definitionText)} {...(MARKDOWN_STREAM ? { theme, stream } : { theme: withStream(theme, stream) })} {...linkHandlers} style={style} /> : null}
          </div>
        }
        const players = showLinkedVideos && piece.kind !== 'image'
          ? linkedMedia(piece.kind === 'alert' ? piece.body : piece.text, definitions, fileOf)
          : []
        const withPlayers = (node: ReactNode) => players.length
          ? <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>{node}{players.map(item => <ThreadImage key={item.source} threadId={threadId} source={item.source} alt={item.alt} at={at} isVideo={!item.isAudio} isAudio={item.isAudio} />)}</div>
          : node
        const body = piece.kind === 'image'
          ? (showLinkedVideos && piece.link
            ? <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                <FencedMarkdown source={piece.link} definitions={definitionText} skipRepair skipAlerts threadId={threadId} theme={theme} {...linkHandlers} style={style} />
                <ThreadImage threadId={threadId} source={piece.source} alt={piece.alt} at={at} poster={piece.poster} isVideo={piece.isVideo} isAudio={piece.isAudio} />
              </div>
            : <ThreadImage threadId={threadId} source={piece.source} alt={piece.alt} at={at} poster={piece.poster} isVideo={piece.isVideo} isAudio={piece.isAudio} />)
          : piece.kind === 'alert'
          ? withPlayers(<AlertCallout kind={piece.alert}>{stream && last ? renderStreamingOrSettled(piece.body) : <FencedMarkdown source={piece.body} definitions={definitionText} skipRepair skipAlerts threadId={threadId} theme={last && !MARKDOWN_STREAM ? withStream(theme, stream) : theme} {...(last && MARKDOWN_STREAM && stream ? { stream } : {})} {...linkHandlers} style={style} />}</AlertCallout>)
          : withPlayers(stream && last ? renderStreamingOrSettled(piece.text) : <FencedMarkdown source={piece.text} definitions={definitionText} skipRepair skipAlerts threadId={threadId} theme={last && !MARKDOWN_STREAM ? withStream(theme, stream) : theme} {...(last && MARKDOWN_STREAM && stream ? { stream } : {})} {...linkHandlers} style={style} />)
        const flex = piece.kind === 'image' ? { display: 'flex' as const } : { display: 'flex' as const, flexDirection: 'column' as const }
        if (!cull || last) return <div key={i} style={{ ...flex, ...(gap ? { marginTop: gap } : {}) }}>{body}</div>
        return <MeasuredPiece key={i} index={i} piece={piece} gap={gap} flex={flex} onMeasure={measure}>{body}</MeasuredPiece>
      })}
    </div>
    {overlays}
  </>
})

const samePiece = (a: Piece, b: Piece) => a.kind === 'text' ? b.kind === 'text' && a.text === b.text : a.kind === 'alert' ? b.kind === 'alert' && a.alert === b.alert && a.body === b.body : b.kind === 'image' && a.source === b.source && a.alt === b.alt && a.isVideo === b.isVideo && a.isAudio === b.isAudio && a.poster === b.poster && a.link === b.link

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
export const chunkGap = (before: string, after: string) => Math.max(endMarginMemo(before), startMarginMemo(after))
