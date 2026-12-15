import { useEffect, useMemo, useRef, useState } from 'react'
import path from 'node:path'
import { PanelRightCloseIcon, TextAlignLeftIcon } from '@hugeicons/core-free-icons'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { collectReferenceDefinitions, FencedMarkdown, referenceDefinitionText, resolveCrossBlockFootnotes, splitImages } from '../transcript/markdown.tsx'
import { ThreadImage } from '../transcript/ThreadImage.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'
import { absoluteThreadFile } from '../transcript/threadFiles.ts'
import { imageSource } from '../../../../packages/koko-client/src/responseImages.ts'
import { FrontMatterProperties } from './FrontMatterProperties.tsx'
import { applyEntryEdit, splitFrontMatter, type FmEdit } from './frontMatter.ts'
import { activeHeadingIndex, collapsibleHeadings, footnoteDefinitionLabels, headingHasChildren, splitMarkdownSections, visibleHeadings, type OutlineHeading } from './markdownOutline.ts'
import { setOutlinePrefs, useOutlinePrefs } from './filePrefs.ts'
import { observeElementBounds } from '../native/layout.ts'
import { glyph, Icon } from '../icons.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { N } from '../nav/glyphs.ts'

const OUTLINE_ICON = glyph(TextAlignLeftIcon)
const HIDE_ICON = glyph(PanelRightCloseIcon)
/** Below this preview width the outline rail would squeeze the document, so it hides until there is room again. */
const OUTLINE_MIN_WIDTH = 500
const OUTLINE_WIDTH = 184
/** Rail rows rendered at once; deeper documents still scroll by their shown headings. */
const OUTLINE_ROW_CAP = 400
/** How far below the preview's top edge the reading line sits for the active heading. */
const READING_LINE = 32
/** Reuse the native row geometry/input path; paint and selection rebuild at the current scroll offset. */
const SCROLL_LAYOUT = { cacheLayout: true, cache: 'fill' as const }

export function MarkdownPreview({ source, threadId, file, editable = false, onChange }: {
  source: string
  threadId?: string
  file: string
  /** The file can be edited: front-matter properties commit through `onChange` (the file buffer). */
  editable?: boolean
  onChange?: (next: string) => void
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const prefs = useOutlinePrefs()
  // The buffer only notifies on dirty flips, so a second property edit would never re-render this
  // preview from the prop alone: the committed source lives here, and a prop that differs from it
  // is an external change (a disk adopt, a reload) that replaces it.
  const [committed, setCommitted] = useState(source)
  const committedRef = useRef(source)
  const [seen, setSeen] = useState(source)
  if (seen !== source) {
    setSeen(source)
    if (source !== committedRef.current) { committedRef.current = source; setCommitted(source) }
  }
  const doc = useMemo(() => splitFrontMatter(committed), [committed])
  const body = doc ? doc.body : committed
  const definitions = useMemo(() => collectReferenceDefinitions(body), [body])
  const definitionText = useMemo(() => referenceDefinitionText(definitions.values()), [definitions])
  // Parsed once per revision: the outline and the section split share the one scan.
  const { headings, sections } = useMemo(() => splitMarkdownSections(body), [body])
  const footnoteLabels = useMemo(() => footnoteDefinitionLabels(body), [body])
  const base = threadId ? absoluteThreadFile(threadId, file) : null
  const p = /^[a-z]:[\\/]/i.test(base ?? '') ? path.win32 : path.posix
  const apply = (edit: FmEdit): string | null => {
    const fresh = splitFrontMatter(committedRef.current)
    if (!fresh) return 'The front matter changed; reopen the preview to edit it.'
    const result = applyEntryEdit(fresh, edit)
    if (!result.ok) return result.error
    committedRef.current = result.source
    setCommitted(result.source)
    onChange?.(result.source)
    return null
  }

  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(new Set())
  const [active, setActive] = useState(-1)
  const [width, setWidth] = useState(0)
  const root = useRef<PublicInstance | null>(null)
  const list = useRef<PublicInstance | null>(null)
  const column = useRef<PublicInstance | null>(null)
  const sectionNodes = useRef(new Map<number, PublicInstance>())
  const tops = useRef<(number | undefined)[]>([])
  const listTop = useRef(0)

  const hasOutline = headings.length >= 2
  const narrow = width > 0 && width < OUTLINE_MIN_WIDTH
  const showRail = hasOutline && !narrow && !prefs.hidden
  const showStrip = hasOutline && !narrow && prefs.hidden
  const visible = useMemo(() => visibleHeadings(headings, prefs.depth, collapsed), [headings, prefs.depth, collapsed])
  const minimumLevel = headings.length ? Math.min(...headings.map((h) => h.level)) : 1

  // The preview's own width decides the narrow behavior; the dock and a file tab size it differently.
  useEffect(() => {
    if (!renderer || !root.current) return
    return observeElementBounds(renderer, root.current.id, (event) => {
      if (event.rect) setWidth((old) => Math.abs(old - event.rect!.width) < 1 ? old : event.rect!.width)
    })
  }, [renderer])

  // Active heading while scrolling: section tops are measured against the column
  // (scroll-independent), re-measured after the column's height settles (sections
  // parse and images load asynchronously), and the column's own moves drive the
  // reading line. Measuring is skipped while the rail is not shown.
  useEffect(() => {
    if (!renderer || !showRail || !column.current || !list.current) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let measuredHeight = -1
    const measure = () => {
      const columnBox = column.current ? renderer.getElementBounds?.(column.current.id) : null
      if (!columnBox) return
      measuredHeight = columnBox.height
      tops.current = headings.map((heading) => {
        const node = sectionNodes.current.get(heading.index)
        const box = node ? renderer.getElementBounds?.(node.id) : null
        return box ? box.y - columnBox.y : undefined
      })
    }
    const update = (columnY: number) => {
      const next = activeHeadingIndex(tops.current, listTop.current - columnY + READING_LINE)
      setActive((old) => old === next ? old : next)
    }
    const stopList = observeElementBounds(renderer, list.current.id, (event) => { if (event.rect) listTop.current = event.rect.y })
    const stopColumn = observeElementBounds(renderer, column.current.id, (event) => {
      if (!event.rect) return
      if (Math.abs(event.rect.height - measuredHeight) >= 1) {
        if (timer !== undefined) clearTimeout(timer)
        timer = setTimeout(() => { timer = undefined; measure(); const box = column.current ? renderer.getElementBounds?.(column.current.id) : null; if (box) update(box.y) }, 150)
      }
      update(event.rect.y)
    })
    measure()
    const box = renderer.getElementBounds?.(column.current.id)
    if (box) update(box.y)
    return () => { if (timer !== undefined) clearTimeout(timer); stopList(); stopColumn() }
  }, [renderer, showRail, headings, width])

  const scrollToHeading = (heading: OutlineHeading) => {
    setActive(heading.index)
    const node = sectionNodes.current.get(heading.index)
    if (!renderer || !node || !list.current) return
    const sectionBox = renderer.getElementBounds?.(node.id)
    const listBox = renderer.getElementBounds?.(list.current.id)
    const offset = renderer.getScrollOffset?.(list.current.id)
    if (!sectionBox || !listBox) return
    const contentY = sectionBox.y - listBox.y - (offset?.[1] ?? 0)
    renderer.scrollTo?.(list.current.id, 0, -Math.max(0, contentY - 12))
  }
  const toggleCollapsed = (index: number) => setCollapsed((old) => {
    const next = new Set(old)
    if (next.has(index)) next.delete(index); else next.add(index)
    return next
  })

  const renderSection = (section: (typeof sections)[number], key: number) => {
    // A citation whose footnote definition sits in another section cannot resolve
    // inside this section's document; it reads as its label, as in a split reply.
    const local = footnoteLabels.size ? footnoteDefinitionLabels(section.text) : null
    const elsewhere = local ? new Set([...footnoteLabels].filter((label) => !local.has(label))) : null
    const parts = splitImages(section.text, definitions)
    return <div key={key} ref={(node: PublicInstance | null) => {
      if (section.heading) {
        if (node) sectionNodes.current.set(section.heading.index, node)
        else sectionNodes.current.delete(section.heading.index)
      }
    }} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {parts.map((part, i) => part.kind === 'text'
        ? <FencedMarkdown key={i} document threadId={threadId} source={elsewhere?.size ? resolveCrossBlockFootnotes(part.text, elsewhere) : part.text} definitions={definitionText} theme={cachedMarkdownTheme(t)} />
        : <ThreadImage key={i} threadId={threadId ?? null} source={base && imageSource(part.source)?.kind === 'local' && !part.source.startsWith('~/') && !part.source.startsWith('file:') ? p.resolve(p.dirname(base), part.source) : part.source} alt={part.alt} poster={part.poster} isVideo={part.isVideo} />)}
    </div>
  }

  return <div ref={root} style={{ display: 'flex', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
    <virtual-list ref={list} testId="dock-file-content" {...SCROLL_LAYOUT} overdraw={0} style={{ flexGrow: 1, minHeight: 0, minWidth: 0, overflowX: 'scroll' }}>
      <div ref={column} style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 12 }}>
        {doc && <FrontMatterProperties doc={doc} editable={editable && !!onChange} onApply={apply} />}
        {sections.map((section, i) => section.heading || section.text.trim() ? renderSection(section, i) : null)}
      </div>
    </virtual-list>
    {showStrip && <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: 28, flexShrink: 0, paddingTop: 6, borderLeftWidth: 0.6, borderColor: t.borderLight }}>
      <IconButton size="sm" icon={OUTLINE_ICON} label="Show outline" testId="md-outline-show" onClick={() => setOutlinePrefs({ hidden: false })} />
    </div>}
    {showRail && <div testId="md-outline" style={{ display: 'flex', flexDirection: 'column', width: OUTLINE_WIDTH, flexShrink: 0, minHeight: 0, borderLeftWidth: 0.6, borderColor: t.borderLight }}>
      <div style={{ display: 'flex', alignItems: 'center', height: 36, paddingLeft: 10, paddingRight: 4, flexShrink: 0 }}>
        <Label color={t.textTertiary} size={11} weight={600} style={{ flexGrow: 1 }}>Outline</Label>
        <IconButton size="sm" icon={N.chevronRight} label="Collapse all headings" testId="md-outline-collapse-all" onClick={() => setCollapsed(new Set(collapsibleHeadings(headings)))} />
        <IconButton size="sm" icon={N.chevronDown} label="Expand all headings" testId="md-outline-expand-all" onClick={() => setCollapsed(new Set())} />
        <IconButton size="sm" icon={HIDE_ICON} label="Hide outline" testId="md-outline-hide" onClick={() => setOutlinePrefs({ hidden: true })} />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 1, paddingLeft: 8, paddingRight: 6, paddingBottom: 8, flexShrink: 0 }}>
        <Label color={t.textTertiary} size={11} style={{ marginRight: 4 }}>Depth</Label>
        {[1, 2, 3, 4, 5, 6].map((depth) => <div key={depth} role="button" tabIndex={0} aria-pressed={prefs.depth === depth}
          aria-label={`Show headings to H${depth}`} testId={`md-outline-depth-${depth}`}
          onClick={() => setOutlinePrefs({ depth })}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setOutlinePrefs({ depth }) }}
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 22, borderRadius: 6, cursor: 'pointer',
            backgroundColor: prefs.depth === depth ? t.selected : 'rgba(0, 0, 0, 0)',
            hover: { backgroundColor: prefs.depth === depth ? t.selected : t.hover },
            focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring') } }}>
          <Label color={prefs.depth === depth ? t.text : t.textTertiary} size={11} weight={prefs.depth === depth ? 600 : 400} style={{ pointerEvents: 'none' }}>{`H${depth}`}</Label>
        </div>)}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, overflow: 'scroll', paddingLeft: 4, paddingRight: 4, paddingBottom: 8 }}>
        {visible.length === 0 && <div style={{ paddingLeft: 6, paddingTop: 4 }}><Label color={t.textTertiary} size={11}>No headings at this depth</Label></div>}
        {visible.slice(0, OUTLINE_ROW_CAP).map((heading) => {
          const children = headingHasChildren(headings, heading.index)
          const folded = collapsed.has(heading.index)
          const current = heading.index === active
          return <div key={heading.index} role="button" tabIndex={0} testId={`md-outline-entry-${heading.index}`}
            aria-label={`${heading.text || 'Untitled heading'}, heading ${heading.level}`}
            aria-expanded={children ? !folded : undefined} aria-current={current || undefined}
            onKeyDown={(e) => {
              if (e.key === 'enter' || e.key === 'space') scrollToHeading(heading)
              else if (e.key === 'left' && children && !folded) toggleCollapsed(heading.index)
              else if (e.key === 'right' && children && folded) toggleCollapsed(heading.index)
            }}
            style={{ display: 'flex', alignItems: 'center', height: 24, flexShrink: 0, borderRadius: 6, cursor: 'pointer',
              paddingLeft: 2 + Math.min(4, heading.level - minimumLevel) * 10, paddingRight: 6,
              backgroundColor: current ? t.selected : 'rgba(0, 0, 0, 0)',
              hover: { backgroundColor: current ? t.selected : t.hover },
              focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring') } }}>
            <div testId={children ? `md-outline-toggle-${heading.index}` : undefined}
              onClick={children ? () => toggleCollapsed(heading.index) : undefined}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 24, flexShrink: 0 }}>
              {children && <Icon source={folded ? N.chevronRight : N.chevronDown} size={11} color={t.textTertiary} style={{ pointerEvents: 'none' }} />}
            </div>
            <div onClick={() => scrollToHeading(heading)} style={{ display: 'flex', alignItems: 'center', flexGrow: 1, minWidth: 0, height: 24 }}>
              <Label color={current ? t.text : t.textSecondary} size={12} weight={current ? 600 : 400} truncate style={{ pointerEvents: 'none' }}>{heading.text || 'Untitled'}</Label>
            </div>
          </div>
        })}
        {visible.length > OUTLINE_ROW_CAP && <div style={{ paddingLeft: 6, paddingTop: 4 }}><Label color={t.textTertiary} size={11}>{`+${visible.length - OUTLINE_ROW_CAP} more headings`}</Label></div>}
      </div>
    </div>}
  </div>
}
