// An issue's or a pull request's Markdown as GitHub writes it, split into text and images. Native Markdown paints a Markdown
// image as a link and raw HTML as text, so GitHub's own `<img width="512" height="687" alt="Image" src="…/user-attachments/…" />`
// showed as a line of HTML. Images that stand on their own lines (Markdown, linked Markdown, or HTML `<img>` with the `<a>`,
// `<p>` and `<picture>` around it) become image segments; an HTML `<img>` inside a sentence is lifted out of it. Fenced code is
// left as it is. Other inline HTML stays text, as before.

import { collapseVideoTagLines, extractHtmlVideo, HTML_VIDEO_TAG, VIDEO_LINK_LINE, videoReference } from '../../../../../packages/koko-client/src/responseImages.ts'

export interface GithubImageMeta {
  source: string
  alt: string
  href?: string
  width?: number
  height?: number
  widthPercent?: number
  align?: 'left' | 'center' | 'right'
}

export type GithubSegment =
  | { kind: 'text'; text: string }
  | ({ kind: 'image' } & GithubImageMeta)
  | { kind: 'badges'; items: GithubImageMeta[] }
  | { kind: 'video'; source: string; alt: string; poster?: string }

// As in `transcript/markdown.tsx`: bare destinations may hold spaces and one level of parentheses.
const DEST = String.raw`(?:<([^>\n]+)>|([^()\s](?:[^()\n]*?(?:\([^()\n]*\))?)*?))(?:\s+"[^"\n]*")?\s*`
const IMAGE = String.raw`!\[([^\]\n]*)\]\(${DEST}\)`
const LINKED_IMAGE = String.raw`\[${IMAGE}\]\(\s*${DEST}\)`
const REF_IMAGE = String.raw`!\[([^\]\n]*)\]\[([^\]\n]*)\]`
/** `![alt](src)`, `[![alt](src)](href)`, or `![alt][ref]`. */
const MARKDOWN_IMAGE = new RegExp(`${LINKED_IMAGE}|${IMAGE}|${REF_IMAGE}`, 'g')
const MARKDOWN_IMAGE_LINE = new RegExp(String.raw`^ {0,3}(?:(?:${LINKED_IMAGE}|${IMAGE}|${REF_IMAGE})\s*)+$`)
const HTML_IMAGE = /<img\b[^>]*>/gi
const LINKED_HTML_IMAGE = /<a\b([^>]*)>\s*(<img\b[^>]*>)\s*<\/a\s*>/gi
/** Tags that only wrap an image and would otherwise be left behind as text. */
const WRAPPER = /<\/?(?:a|p|picture|div|span|center)\b[^>]*>|<source\b[^>]*>|<br\s*\/?>/gi

/** Collects `[label]: destination` definitions outside code fences for resolving reference images. */
function collectRefs(source: string): Map<string, string> {
  const map = new Map<string, string>()
  if (!source.includes(']:')) return map
  let fence = ''
  for (const rawLine of source.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = ''
      continue
    }
    if (marker && !(marker[1]![0] === '`' && marker[2]!.includes('`'))) { fence = marker[1]!; continue }
    const def = /^ {0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))/.exec(line)
    if (def && !def[1]!.trim().startsWith('^')) {
      const key = def[1]!.replace(/\s+/g, ' ').trim().toLowerCase()
      const dest = (def[2] ?? def[3] ?? '').trim()
      if (key && dest && !map.has(key)) map.set(key, dest)
    }
  }
  return map
}

/** One attribute of an HTML tag, unquoted or quoted either way. */
function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(String.raw`\s${name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+))`, 'i').exec(tag)
  const value = match ? (match[1] ?? match[2] ?? match[3]) : undefined
  return value === undefined ? undefined : decodeEntities(value)
}

const decodeEntities = (value: string) => value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')

/** A width or height attribute in pixels ("512", "512px"); percentages and nonsense are ignored. */
function pixels(value: string | undefined): number | undefined {
  const match = value && /^\s*(\d{1,5})(?:px)?\s*$/i.exec(value)
  const n = match ? Number(match[1]) : NaN
  return n > 0 ? n : undefined
}

function percentWidth(value: string | undefined): number | undefined {
  const match = value && /^\s*(\d{1,3})%\s*$/i.exec(value)
  const n = match ? Number(match[1]) : NaN
  return n > 0 && n <= 100 ? n : undefined
}

function alignAttr(value: string | undefined): 'left' | 'center' | 'right' | undefined {
  const v = value?.trim().toLowerCase()
  return v === 'left' || v === 'center' || v === 'right' ? v : undefined
}

/** An `<img>` tag as an image segment. One without a source is still an image (its caption shows where it would be). */
function htmlImage(tag: string, extra?: { href?: string; align?: 'left' | 'center' | 'right' }): GithubSegment {
  const source = attribute(tag, 'src')?.trim() ?? ''
  const rawW = attribute(tag, 'width')
  const width = pixels(rawW)
  const widthPercent = width ? undefined : percentWidth(rawW)
  const height = pixels(attribute(tag, 'height'))
  const align = alignAttr(attribute(tag, 'align')) ?? extra?.align
  return {
    kind: 'image',
    source,
    alt: (attribute(tag, 'alt') ?? '').trim(),
    ...(extra?.href ? { href: extra.href } : {}),
    ...(width ? { width } : {}),
    ...(widthPercent ? { widthPercent } : {}),
    ...(height ? { height } : {}),
    ...(align ? { align } : {}),
  }
}

/** The images of a line that holds nothing else. */
function markdownImages(line: string, refs: Map<string, string>): GithubSegment[] | null {
  const images: GithubSegment[] = []
  for (const m of line.matchAll(MARKDOWN_IMAGE)) {
    // Groups 1..5: LINKED_IMAGE `[![alt](src)](href)` (alt=1, src=2|3, href=4|5).
    if (m[1] !== undefined || m[2] !== undefined || m[3] !== undefined) {
      const alt = (m[1] ?? '').trim()
      const source = (m[2] ?? m[3] ?? '').trim()
      const href = (m[4] ?? m[5] ?? '').trim()
      if (source) images.push({ kind: 'image', source, alt, ...(href ? { href } : {}) })
      continue
    }
    // Groups 6..8: IMAGE `![alt](src)` (alt=6, src=7|8).
    if (m[6] !== undefined || m[7] !== undefined || m[8] !== undefined) {
      const alt = (m[6] ?? '').trim()
      const source = (m[7] ?? m[8] ?? '').trim()
      if (source) images.push({ kind: 'image', source, alt })
      continue
    }
    // Groups 9..10: REF_IMAGE `![alt][ref]` (alt=9, ref=10).
    const alt = (m[9] ?? '').trim()
    const key = ((m[10] ?? '').trim() || alt).replace(/\s+/g, ' ').toLowerCase()
    const resolved = refs.get(key)
    if (!resolved) return null
    images.push({ kind: 'image', source: resolved, alt })
  }
  return images
}

function collapseBadges(segments: GithubSegment[]): GithubSegment[] {
  const out: GithubSegment[] = []
  let badgeRun: GithubImageMeta[] = []
  const flushBadges = () => {
    if (badgeRun.length === 1) {
      out.push({ kind: 'image', ...badgeRun[0]! })
    } else if (badgeRun.length >= 2) {
      out.push({ kind: 'badges', items: badgeRun })
    }
    badgeRun = []
  }
  for (const seg of segments) {
    if (seg.kind === 'image' && seg.href) {
      const { kind: _k, ...meta } = seg
      badgeRun.push(meta)
      continue
    }
    flushBadges()
    out.push(seg)
  }
  flushBadges()
  return out
}

/** Split `text` into text, image, badge-row, and video segments, in order. Text that holds no media comes back as one segment. */
export function githubSegments(text: string): GithubSegment[] {
  const source = text.replace(/<!--[\s\S]*?-->/g, '')
  const hasVideoHint = /<video\b/i.test(source) || /\.(?:mp4|webm|mov|m4v)\b/i.test(source)
  if (!/!\[|<img\b/i.test(source) && !hasVideoHint) return [{ kind: 'text', text: source.trim() }]
  const refs = collectRefs(source)
  const lines = collapseVideoTagLines(source).replace(HTML_IMAGE, tag => tag.replace(/\s+/g, ' ')).split('\n')
  const out: GithubSegment[] = []
  let held: string[] = [], fence = ''
  const flush = () => {
    const joined = held.join('\n')
    if (joined.trim()) out.push({ kind: 'text', text: joined })
    held = []
  }
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) { if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length) fence = ''; held.push(rawLine); continue }
    if (marker) { fence = marker[1]!; held.push(rawLine); continue }
    const linkVideo = VIDEO_LINK_LINE.exec(line)
    if (linkVideo) {
      const dest = (linkVideo[2] ?? linkVideo[3] ?? '').trim()
      if (videoReference(dest)) {
        flush()
        out.push({ kind: 'video', source: dest, alt: linkVideo[1]!.trim() || 'Video' })
        continue
      }
    }
    if (MARKDOWN_IMAGE_LINE.test(line)) {
      const imgs = markdownImages(line, refs)
      if (imgs) {
        flush()
        for (const img of imgs) {
          if (img.kind === 'image' && videoReference(img.source)) out.push({ kind: 'video', source: img.source, alt: img.alt || 'Video' })
          else out.push(img)
        }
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
        const before = line.slice(last, m.index)
        if (before.replace(WRAPPER, '').trim()) held.push(before.replace(WRAPPER, '').trimEnd())
        flush()
        out.push({ kind: 'video', ...video })
        last = m.index! + m[0].length
      }
      if (matched) {
        const after = line.slice(last).replace(WRAPPER, '')
        if (after.trim()) held.push(after.trim())
        continue
      }
    }
    // A line of wrapper tags only (`<picture>`, `<source …>`, `<p align="center">`) holds the images around it.
    if (!/<img\b/i.test(line)) { if (!line.trim() || line.replace(WRAPPER, '').trim()) held.push(rawLine); continue }

    const pAlign = alignAttr(attribute((/^ {0,3}<(?:p|div)\b([^>]*)>/i.exec(line)?.[0] ?? ''), 'align'))
    const linkedRanges = new Map<number, { end: number; href?: string; imgTag: string }>()
    for (const lm of line.matchAll(LINKED_HTML_IMAGE)) {
      const href = attribute(`<a ${lm[1]!}>`, 'href')?.trim()
      linkedRanges.set(lm.index!, { end: lm.index! + lm[0].length, href, imgTag: lm[2]! })
    }
    // HTML images: each one its own segment (preserving enclosing <a href> and %/align hints).
    let last = 0
    for (const m of line.matchAll(HTML_IMAGE)) {
      const idx = m.index!
      // Check if this <img> sits inside a linked <a> wrapper we already captured.
      let ownerStart = -1
      let owner: { end: number; href?: string; imgTag: string } | undefined
      for (const [start, info] of linkedRanges) {
        if (idx >= start && idx < info.end) { ownerStart = start; owner = info; break }
      }
      const cutAt = owner ? ownerStart : idx
      if (cutAt < last) continue
      const before = line.slice(last, cutAt)
      if (before.replace(WRAPPER, '').trim()) held.push(before.replace(WRAPPER, '').trimEnd())
      flush()
      out.push(htmlImage(owner ? owner.imgTag : m[0], { ...(owner?.href ? { href: owner.href } : {}), ...(pAlign ? { align: pAlign } : {}) }))
      last = owner ? owner.end : idx + m[0].length
    }
    const after = line.slice(last).replace(WRAPPER, '')
    if (after.trim()) held.push(after.trim())
  }
  flush()
  const collapsed = collapseBadges(out)
  return collapsed.length ? collapsed : [{ kind: 'text', text: source.trim() }]
}
