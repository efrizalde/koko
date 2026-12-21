// The rows a Markdown file preview gives its native list: one per section, and a long section cut
// into whole-block pieces (`textChunks`, as a chat reply is). The list builds, lays out and paints
// only the rows near its viewport, so a frame costs what is on screen, not the whole file. All the
// parsing a row draws from (images, cross-piece footnotes, task items and their document numbers)
// happens here once per revision, never while scrolling.
import { resolveCrossBlockFootnotes, splitImages, textChunks, type ReferenceDefinition, type TextSegment } from '../transcript/markdown.tsx'
import { footnoteDefinitionLabels, type MarkdownSection, type OutlineHeading } from './markdownOutline.ts'
import { splitTaskSegments, type TaskSegment } from './taskList.ts'

export type PreviewPart =
  | { kind: 'text'; text: string; tasks: TaskSegment[] | null }
  | Extract<TextSegment, { kind: 'image' }>

export interface PreviewRow {
  /** Stable for a section's piece across revisions that keep the sections before it. */
  key: string
  /** The heading that opens the row's section; null on a section's later pieces and the preamble. */
  heading: OutlineHeading | null
  /** The heading the row is read under, -1 in the preamble. */
  under: number
  parts: PreviewPart[]
  /** Document-order number of the row's first task item, the ordinal `toggleTask` scans by. */
  taskStart: number
}

/** `<details>` and display math may span blank lines, where a piece could be cut, so their sections stay whole. */
function pieces(text: string): string[] {
  if (/<details\b/i.test(text) || text.includes('$$') || text.includes('\\[')) return [text]
  return textChunks(text)
}

export function buildPreviewRows(sections: readonly MarkdownSection[], options: {
  definitions: Map<string, ReferenceDefinition>
  /** Footnote labels defined anywhere in the body; a piece resolves the ones defined outside it. */
  footnoteLabels: ReadonlySet<string>
  /** Task items are drawn as checkboxes; otherwise they stay Markdown. */
  tasks: boolean
}): PreviewRow[] {
  const rows: PreviewRow[] = []
  let ordinal = 0
  let under = -1
  const taskCount = (parts: PreviewPart[]) => {
    let n = 0
    for (const part of parts) if (part.kind === 'text' && part.tasks) for (const segment of part.tasks) if (segment.kind === 'task') n++
    return n
  }
  const partsOf = (piece: string): PreviewPart[] => {
    // A citation whose definition sits in another piece cannot resolve inside this piece's
    // document; it reads as its label, as in a split reply.
    const local = options.footnoteLabels.size ? footnoteDefinitionLabels(piece) : null
    const elsewhere = local ? new Set([...options.footnoteLabels].filter((label) => !local.has(label))) : null
    return splitImages(piece, options.definitions).map((part): PreviewPart => {
      if (part.kind === 'image') return part
      const text = elsewhere?.size ? resolveCrossBlockFootnotes(part.text, elsewhere) : part.text
      const segments = options.tasks ? splitTaskSegments(text) : null
      return { kind: 'text', text, tasks: segments && !(segments.length === 1 && segments[0]!.kind === 'markdown') ? segments : null }
    })
  }
  sections.forEach((section, s) => {
    if (section.heading) under = section.heading.index
    if (!section.heading && !section.text.trim()) return
    let split = pieces(section.text).map(partsOf)
    // Task numbers must match the whole-body scan `toggleTask` runs. A cut that changed what
    // the line scanner sees as a task keeps the section whole instead.
    if (options.tasks && split.length > 1) {
      const whole = partsOf(section.text)
      if (split.reduce((sum, parts) => sum + taskCount(parts), 0) !== taskCount(whole)) split = [whole]
    }
    split.forEach((parts, p) => {
      rows.push({ key: `${s}.${p}`, heading: p === 0 ? section.heading : null, under, parts, taskStart: ordinal })
      ordinal += taskCount(parts)
    })
  })
  return rows
}
