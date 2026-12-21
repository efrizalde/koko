import { useEffect, useMemo, useRef, useState } from 'react'
import path from 'node:path'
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
import { Checkbox } from '../kit/Checkbox.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { canToggleTasks, splitTaskSegments, toggleTask, type TaskItem } from './taskList.ts'
import { N } from '../nav/glyphs.ts'
import { A } from '../motion/actionGlyphs.ts'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { getActiveRegion } from '../nav/focusRegions.ts'
import { isPrimaryChord } from '../platform/keys.ts'
import { editableHasFocus } from '../platform/editableFocus.ts'
import { editorHasFocus } from './editorFocus.ts'
import { terminalHasFocus } from '../terminal/focus.ts'
import { subscribeWindowSelection } from '../transcript/quoteSelection.ts'
import { armPreviewSelectAll, claimPreviewFocus, claimPreviewSelection, disarmPreviewSelectAll, previewSelectionClaimed, releasePreviewSelection } from './previewCopy.ts'

const OUTLINE_ICON = glyph('check-list')
const HIDE_ICON = glyph('panel-right-close')
const COLLAPSE_ICON = glyph('chevron-up')
const EXPAND_ICON = glyph('chevron-down')
/** Below this preview width the outline rail would squeeze the document, so it hides until there is room again. */
const OUTLINE_MIN_WIDTH = 500
const OUTLINE_WIDTH = 184
/** Rail rows rendered at once; deeper documents still scroll by their shown headings. */
const OUTLINE_ROW_CAP = 400
/** How far below the preview's top edge the reading line sits for the active heading. */
const READING_LINE = 32
/** Reuse the native row geometry/input path; paint and selection rebuild at the current scroll offset. */
const SCROLL_LAYOUT = { cacheLayout: true, cache: 'fill' as const }
/** While text is selected, keep every section painted so a drag that scrolls keeps its starting point. */
const SELECTION_OVERDRAW = 1_000_000

/** A task label is inline content; drawn on its own, a leading block marker would reparse it as a heading or list. */
function inlineLabelSource(label: string): string {
  if (/^[#>\-+*=~`]/.test(label)) return `\\${label}`
  return label.replace(/^(\d{1,9})([.)])(?=\s)/, '$1\\$2')
}

export function MarkdownPreview({ source, threadId, file, editable = false, conflicted = false, outline = true, onChange }: {
  source: string
  threadId?: string
  file: string
  /** The file can be edited: front-matter properties and task checkboxes commit through `onChange` (the file buffer). */
  editable?: boolean
  /** The buffer's file changed on disk: task checkboxes stay read-only until Overwrite / Reload decides. */
  conflicted?: boolean
  /** Offer the headings rail; a page with its own rail (a skill's) leaves it out. */
  outline?: boolean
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
  const [taskError, setTaskError] = useState<string | null>(null)
  if (seen !== source) {
    setSeen(source)
    setTaskError(null)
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
  // Task checkboxes (#25): a toggle rewrites one marker in the buffer and waits for
  // Save, like a front-matter edit, so dirty, conflict, autosave, and failed-save
  // handling stay the file buffer's. The ordinal is the item's place among the body's
  // task items; the expected state guards against a source that moved under the click.
  const tasksInteractive = canToggleTasks({ editable, conflicted, hasBuffer: !!onChange })
  const toggleTaskItem = (ordinal: number, expected: boolean) => {
    const current = committedRef.current
    const fresh = splitFrontMatter(current)
    const next = toggleTask(current, fresh ? current.length - fresh.body.length : 0, ordinal, expected)
    if (next === null) {
      setTaskError('That task changed since the preview drew it, so nothing was toggled. Reopen the preview to see the current file.')
      return
    }
    committedRef.current = next
    setCommitted(next)
    setTaskError(null)
    onChange?.(next)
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
  // Selection in a long preview (#773): a pointer press or keyboard focus
  // here claims this preview as the selection surface (the last preview
  // claimed wins, so a Select All never arms a preview claimed earlier),
  // sections stay painted while text is selected, and Select All arms the
  // whole-file copy in `previewCopy.ts`. The arm and the retention end
  // together when the selection collapses.
  const copyOwner = useRef({})
  const focused = useRef(false)
  const [selecting, setSelecting] = useState(false)
  useEffect(() => subscribeWindowSelection((active) => {
    if (active === false) { setSelecting(false); disarmPreviewSelectAll() }
    // A selection extended from the keyboard after a click (Shift and an
    // arrow, a shift-click) starts with no press held, so the press alone
    // never turned retention on. While this preview holds the claim, any
    // live selection keeps its sections painted.
    else if (active === true && previewSelectionClaimed(copyOwner.current)) setSelecting(true)
  }), [])
  useEffect(() => addWindowKeyHandler((event) => {
    if (event.key === 'escape') { disarmPreviewSelectAll(); return false }
    if (event.key !== 'a' || !isPrimaryChord(event.modifiers)) return false
    const region = getActiveRegion()
    // Focus inside this preview is the surer signal: a skill page preview
    // sits outside the dock and conversation regions, and its Select All
    // still belongs to the preview. The root's focus event does not fire on
    // every platform, so ask the renderer where focus sits: the focused
    // element's bounds inside this root (the root itself, an outline entry)
    // claim the preview at chord time.
    const focusedId = renderer?.getFocusedElementId?.()
    const rootBox = root.current ? renderer?.getElementBounds?.(root.current.id) : null
    const focusBox = focusedId != null ? renderer?.getElementBounds?.(focusedId) : null
    if (rootBox && focusBox) {
      focused.current = focusBox.x >= rootBox.x - 1 && focusBox.y >= rootBox.y - 1
        && focusBox.x + focusBox.width <= rootBox.x + rootBox.width + 1
        && focusBox.y + focusBox.height <= rootBox.y + rootBox.height + 1
      if (focused.current) claimPreviewFocus(copyOwner.current, () => committedRef.current)
    }
    if (!focused.current && region !== 'dock' && region !== 'conversation') return false
    if (editableHasFocus() || editorHasFocus() || terminalHasFocus()) return false
    if (armPreviewSelectAll(copyOwner.current)) setSelecting(true)
    return false
  }), [])
  useEffect(() => () => releasePreviewSelection(copyOwner.current), [])

  const hasOutline = outline && headings.length >= 2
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

  // Task items are numbered in document order as sections render, matching the scan
  // `toggleTask` runs over the whole body. Reset each render; sections always render
  // in order and none is hidden, so the numbering is the document's.
  let taskOrdinal = 0
  const renderTask = (item: TaskItem) => {
    const ordinal = taskOrdinal++
    return <div key={`task-${ordinal}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, paddingLeft: Math.min(item.indent, 12) * 10, paddingTop: 2, paddingBottom: 2 }}>
      {item.ordered && <Label color={t.textSecondary} size={14} style={{ width: 22, flexShrink: 0 }}>{item.ordered}</Label>}
      <Checkbox testId={`md-task-${ordinal}`} aria-label={item.plainLabel || 'Untitled task'} checked={item.checked}
        onCheckedChange={() => toggleTaskItem(ordinal, item.checked)} style={{ marginTop: 2 }} />
      {item.label
        ? <div style={{ flexGrow: 1, minWidth: 0 }}>
            <FencedMarkdown wiki threadId={threadId} source={inlineLabelSource(item.label)} definitions={definitionText} theme={cachedMarkdownTheme(t)}
              style={{ color: item.checked ? t.textSecondary : t.text, userSelect: 'text' }} />
          </div>
        : null}
    </div>
  }
  const renderText = (text: string, key: number) => {
    if (!tasksInteractive) {
      return <FencedMarkdown key={key} document wiki threadId={threadId} source={text} definitions={definitionText} theme={cachedMarkdownTheme(t)} />
    }
    const segments = splitTaskSegments(text)
    if (segments.length === 1 && segments[0]!.kind === 'markdown') {
      return <FencedMarkdown key={key} document wiki threadId={threadId} source={text} definitions={definitionText} theme={cachedMarkdownTheme(t)} />
    }
    return <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      {segments.map((segment, i) => segment.kind === 'task'
        ? renderTask(segment.item)
        : <FencedMarkdown key={i} document wiki threadId={threadId} source={segment.text} definitions={definitionText} theme={cachedMarkdownTheme(t)} />)}
    </div>
  }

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
        ? renderText(elsewhere?.size ? resolveCrossBlockFootnotes(part.text, elsewhere) : part.text, i)
        : <ThreadImage key={i} threadId={threadId ?? null} source={base && imageSource(part.source)?.kind === 'local' && !part.source.startsWith('~/') && !part.source.startsWith('file:') ? p.resolve(p.dirname(base), part.source) : part.source} alt={part.alt} poster={part.poster} isVideo={part.isVideo} />)}
    </div>
  }

  return <div ref={root} role="region" tabIndex={0} aria-label={`Preview of ${file}`}
    onMouseDown={() => { claimPreviewSelection(copyOwner.current, () => committedRef.current); setSelecting(true) }}
    onFocus={() => { focused.current = true; claimPreviewFocus(copyOwner.current, () => committedRef.current) }}
    onBlur={() => { focused.current = false }}
    onMouseUp={() => setTimeout(() => { if (!renderer?.getSelectedText?.()) setSelecting(false) }, 0)}
    style={{ display: 'flex', flexGrow: 1, minHeight: 0, minWidth: 0,
      focusVisible: { outlineWidth: 2, outlineOffset: -2, outlineColor: t.v('--ring') } }}>
    <virtual-list ref={list} testId="dock-file-content" {...SCROLL_LAYOUT} overdraw={selecting ? SELECTION_OVERDRAW : 0} style={{ flexGrow: 1, minHeight: 0, minWidth: 0, overflowX: 'scroll' }}>
      <div ref={column} style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 12 }}>
        {doc && <FrontMatterProperties doc={doc} editable={editable && !!onChange} onApply={apply} />}
        {taskError && <div testId="md-task-error"><Label color={t.warning} size={12}>{taskError}</Label></div>}
        {sections.map((section, i) => section.heading || section.text.trim() ? renderSection(section, i) : null)}
      </div>
    </virtual-list>
    {showStrip && <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: 28, flexShrink: 0, paddingTop: 6, borderLeftWidth: 0.6, borderColor: t.borderLight }}>
      <IconButton size="sm" icon={OUTLINE_ICON} motion="showOutline" label="Show outline" testId="md-outline-show" onClick={() => setOutlinePrefs({ hidden: false })} />
    </div>}
    {showRail && <div testId="md-outline" style={{ display: 'flex', flexDirection: 'column', width: OUTLINE_WIDTH, flexShrink: 0, minHeight: 0, borderLeftWidth: 0.6, borderColor: t.borderLight }}>
      <div style={{ display: 'flex', alignItems: 'center', height: 36, paddingLeft: 10, paddingRight: 4, flexShrink: 0 }}>
        <Label color={t.textTertiary} size={11} weight={600} style={{ flexGrow: 1 }}>Outline</Label>
        <IconButton size="sm" icon={COLLAPSE_ICON} motion="collapseHeadings" label="Collapse all headings" testId="md-outline-collapse-all" onClick={() => setCollapsed(new Set(collapsibleHeadings(headings)))} />
        <IconButton size="sm" icon={EXPAND_ICON} motion="expandHeadings" label="Expand all headings" testId="md-outline-expand-all" onClick={() => setCollapsed(new Set())} />
        <IconButton size="sm" icon={A.hideOutline} motion="hideOutline" label="Hide outline" testId="md-outline-hide" onClick={() => setOutlinePrefs({ hidden: true })} />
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
