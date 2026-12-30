import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import path from 'node:path'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { collectReferenceDefinitions, FencedMarkdown, referenceDefinitionText } from '../transcript/markdown.tsx'
import { ThreadImage } from '../transcript/ThreadImage.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'
import { absoluteThreadFile } from '../transcript/threadFiles.ts'
import { imageSource } from '../../../../packages/koko-client/src/responseImages.ts'
import { FrontMatterProperties } from './FrontMatterProperties.tsx'
import { applyEntryEdit, splitFrontMatter, type FmEdit } from './frontMatter.ts'
import { collapsibleHeadings, footnoteDefinitionLabels, headingHasChildren, hiddenHeadingCount, outlineMoveTarget, splitMarkdownSections, visibleHeadings, type OutlineHeading } from './markdownOutline.ts'
import { setOutlinePrefs, useOutlinePrefs } from './filePrefs.ts'
import { observeElementBounds } from '../native/layout.ts'
import { glyph, Icon } from '../icons.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { canToggleTasks, toggleTask, type TaskItem } from './taskList.ts'
import { buildPreviewRows, type PreviewRow } from './previewRows.ts'
import { listScrollTop } from '../native/listScroll.ts'
import { N } from '../nav/glyphs.ts'
import { A } from '../motion/actionGlyphs.ts'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { getActiveRegion } from '../nav/focusRegions.ts'
import { isPrimaryChord } from '../platform/keys.ts'
import { editableHasFocus } from '../platform/editableFocus.ts'
import { editorHasFocus } from './editorFocus.ts'
import { terminalHasFocus } from '../terminal/focus.ts'
import { hasWindowSelection, subscribeWindowSelection } from '../transcript/quoteSelection.ts'
import { armPreviewSelectAll, claimPreviewFocus, claimPreviewSelection, disarmPreviewSelectAll, previewSelectionClaimed, releasePreviewSelection } from './previewCopy.ts'

const OUTLINE_ICON = glyph('check-list')
const HIDE_ICON = glyph('panel-right-close')
const COLLAPSE_ICON = glyph('chevron-up')
const EXPAND_ICON = glyph('chevron-down')
/** Below this preview width the outline rail would squeeze the document, so it hides until there is room again. */
const OUTLINE_MIN_WIDTH = 500
const OUTLINE_WIDTH = 184
/** One outline entry; the rail is a native list of them, so a long outline lays out only what it shows. */
const OUTLINE_ROW_HEIGHT = 24
/** How far below the preview's top edge the reading line sits for the active heading. */
const READING_LINE = 32
/** Reuse the native row geometry/input path; paint and selection rebuild at the current scroll offset. */
const SCROLL_LAYOUT = { cacheLayout: true, cache: 'fill' as const }
/** While text is selected, keep every row painted so a drag that scrolls keeps its starting point. */
const SELECTION_OVERDRAW = 1_000_000
/** Rows built past each viewport edge, so a wheel or a fling lands on rows already laid out. */
const SCROLL_OVERDRAW = 800
/** A row is a section or a 32-line piece of one; the list sizes its scrollbar from this until rows are measured. */
const ROW_ESTIMATE = 360
const PADDING = 12
const GAP = 10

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
  // The outline is one tab stop: it rests on the current heading while focus is
  // outside the list, and arrows move it entry to entry while focus is inside.
  const [roving, setRoving] = useState<number | null>(null)
  const outlineList = useRef<PublicInstance | null>(null)
  const outlineNodes = useRef(new Map<number, PublicInstance>())
  const outlineFocused = useRef<number | null>(null)
  const pendingOutlineFocus = useRef<number | null>(null)
  const [width, setWidth] = useState(0)
  const root = useRef<PublicInstance | null>(null)
  const list = useRef<PublicInstance | null>(null)
  const rowNodes = useRef(new Map<string, PublicInstance>())
  const rowRefs = useRef(new Map<string, (node: PublicInstance | null) => void>())
  // Selection in a long preview (#773): a pointer press or keyboard focus
  // here claims this preview as the selection surface (the last preview
  // claimed wins, so a Select All never arms a preview claimed earlier),
  // sections stay painted while text is selected, and Select All arms the
  // whole-file copy in `previewCopy.ts`. The arm and the retention end
  // together when the selection collapses. A press outside ends the claim
  // too, so a word picked in the chat after Select All here copies only
  // that word, and a drag that started outside claims the preview as it
  // enters, so its covered sections stay painted.
  const copyOwner = useRef({})
  const claimGeneration = useRef(0)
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
  const minimumLevel = useMemo(() => headings.length ? Math.min(...headings.map((h) => h.level)) : 1, [headings])
  const tabStop = visible.some((h) => h.index === roving) ? roving
    : visible.some((h) => h.index === active) ? active
    : visible[0]?.index
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const focusOutlineEntry = useCallback((index: number) => {
    outlineFocused.current = index
    setRoving(index)
    const node = outlineNodes.current.get(index)
    if (node) {
      pendingOutlineFocus.current = null
      renderer?.focusElement?.(node.id)
      renderer?.scrollIntoView?.(node.id)
      return
    }
    // Not mounted in the virtualized rail: scroll it into the window, then the
    // entry's ref (or this fallback) focuses it once it mounts.
    pendingOutlineFocus.current = index
    const at = visibleRef.current.findIndex((h) => h.index === index)
    if (outlineList.current && at >= 0) renderer?.scrollToItem?.(outlineList.current.id, at)
    setTimeout(() => {
      if (pendingOutlineFocus.current !== index) return
      const mounted = outlineNodes.current.get(index)
      pendingOutlineFocus.current = null
      if (mounted) renderer?.focusElement?.(mounted.id)
    }, 90)
  }, [renderer])
  const outlineEntryRef = useCallback((index: number, node: PublicInstance | null) => {
    if (node) {
      outlineNodes.current.set(index, node)
      if (pendingOutlineFocus.current === index) {
        pendingOutlineFocus.current = null
        renderer?.focusElement?.(node.id)
      }
    } else outlineNodes.current.delete(index)
  }, [renderer])
  // A focused entry folded away under an ancestor (or cut by depth) hands focus
  // to the nearest visible ancestor instead of dropping it.
  useEffect(() => {
    if (roving === null || visible.some((h) => h.index === roving)) return
    if (outlineFocused.current !== roving) { setRoving(null); return }
    const level = headings[roving]?.level ?? Infinity
    let fallback = visible[0]
    for (let i = Math.min(roving, headings.length) - 1; i >= 0; i--) {
      if (headings[i]!.level < level && visible.some((h) => h.index === i)) { fallback = headings[i]; break }
    }
    if (fallback) focusOutlineEntry(fallback.index)
    else { outlineFocused.current = null; setRoving(null) }
  }, [visible, roving, headings, focusOutlineEntry])

  // The preview's own width decides the narrow behavior; the dock and a file tab size it differently.
  useEffect(() => {
    if (!renderer || !root.current) return
    return observeElementBounds(renderer, root.current.id, (event) => {
      if (event.rect) setWidth((old) => Math.abs(old - event.rect!.width) < 1 ? old : event.rect!.width)
    })
  }, [renderer])

  // The document as native list rows, built once per revision. A row re-renders only when its
  // own text, the theme or the interactivity changes, never on rail, scroll or selection state,
  // and the list builds, lays out and paints only the rows near the viewport.
  const rows = useMemo(() => buildPreviewRows(sections, { definitions, footnoteLabels, tasks: tasksInteractive }), [sections, definitions, footnoteLabels, tasksInteractive])
  const lead = (doc ? 1 : 0) + (taskError ? 1 : 0)
  const rowsRef = useRef({ rows, lead, active })
  rowsRef.current = { rows, lead, active }
  const rowRef = (key: string) => {
    let ref = rowRefs.current.get(key)
    if (!ref) {
      ref = (node) => { if (node) rowNodes.current.set(key, node); else rowNodes.current.delete(key) }
      rowRefs.current.set(key, ref)
    }
    return ref
  }

  // Active heading while scrolling, with no React work per frame: the list's own layout
  // observation carries its first visible row, and while a heading row follows that row one
  // more observation tracks it across the reading line. Nothing is observed while the rail is
  // not shown.
  useEffect(() => {
    if (!renderer || !showRail || !list.current) return
    const listId = list.current.id
    let listY = 0
    let first = -1
    let nextY: number | null = null
    let stopNext: (() => void) | null = null
    const decide = () => {
      const { rows, lead, active } = rowsRef.current
      const here = rows[first - lead]?.under ?? -1
      const next = rows[first + 1 - lead]
      const value = next?.heading && nextY !== null && nextY - listY <= READING_LINE ? next.under : here
      // Scrolling within a section schedules nothing; only crossing a heading renders.
      if (value !== active) setActive(value)
    }
    const follow = (index: number) => {
      first = index
      stopNext?.()
      stopNext = null
      nextY = null
      const { rows, lead } = rowsRef.current
      const next = rows[index + 1 - lead]
      const node = next?.heading ? rowNodes.current.get(next.key) : undefined
      if (node) stopNext = observeElementBounds(renderer, node.id, (event) => { nextY = event.rect ? event.rect.y : null; decide() })
    }
    const stopList = observeElementBounds(renderer, listId, (event) => {
      if (!event.rect) return
      listY = event.rect.y
      const top = event.scrollTop ?? listScrollTop(renderer, listId)
      if (!top) return
      if (top[0]! !== first) follow(top[0]!)
      decide()
    })
    return () => { stopNext?.(); stopList() }
  }, [renderer, showRail, rows, lead])

  const scrollToHeading = (heading: OutlineHeading) => {
    setActive(heading.index)
    const index = rows.findIndex((row) => row.heading?.index === heading.index)
    if (!renderer || !list.current || index < 0) return
    renderer.scrollToItem?.(list.current.id, lead + index)
  }
  const toggleCollapsed = (index: number) => setCollapsed((old) => {
    const next = new Set(old)
    if (next.has(index)) next.delete(index); else next.add(index)
    return next
  })
  // Stable handlers for the memoized rows and rail entries, reading this render's closures.
  const moveOutline = (from: number, key: string) => {
    const target = outlineMoveTarget(visible, from, key)
    if (target !== null && target !== from) focusOutlineEntry(target)
  }
  const latest = useRef({ toggleTaskItem, scrollToHeading, toggleCollapsed, moveOutline })
  latest.current = { toggleTaskItem, scrollToHeading, toggleCollapsed, moveOutline }
  const onToggleTask = useCallback((ordinal: number, expected: boolean) => latest.current.toggleTaskItem(ordinal, expected), [])
  const onJump = useCallback((heading: OutlineHeading) => latest.current.scrollToHeading(heading), [])
  const onFold = useCallback((index: number) => latest.current.toggleCollapsed(index), [])
  const onMove = useCallback((from: number, key: string) => latest.current.moveOutline(from, key), [])
  const onEntryFocus = useCallback((index: number) => { outlineFocused.current = index; setRoving(index) }, [])
  const onEntryBlur = useCallback((index: number) => {
    if (outlineFocused.current !== index) return
    outlineFocused.current = null
    setRoving((old) => old === index ? null : old)
  }, [])

  const total = lead + rows.length
  const edge = (index: number) => ({ paddingLeft: PADDING, paddingRight: PADDING, paddingTop: index === 0 ? PADDING : GAP, paddingBottom: index === total - 1 ? PADDING : 0 })

  return <div ref={root} testId="markdown-preview" role="region" tabIndex={0} aria-label={`Preview of ${file}`}
    onMouseDown={() => { claimGeneration.current++; claimPreviewSelection(copyOwner.current, () => committedRef.current); setSelecting(true) }}
    onMouseDownOutside={(event: { button?: number; isRightClick?: boolean }) => {
      // A right press outside opens a menu whose Copy still takes the armed
      // whole-file copy, so only a left press ends the claim. The release
      // waits a tick: a left press on that menu's Copy item lands outside
      // too, and it must copy before the claim ends. A press or focus back
      // inside before the tick keeps the claim.
      if (event.isRightClick || (event.button !== undefined && event.button !== 0)) return
      const generation = claimGeneration.current
      setTimeout(() => {
        if (claimGeneration.current !== generation) return
        releasePreviewSelection(copyOwner.current)
        setSelecting(false)
      }, 0)
    }}
    onMouseMove={(event: { pressedButton?: number }) => {
      // Only a text selection drag claims the preview as it enters. A tab
      // or task dragged over it carries no selection and claims nothing.
      if (event.pressedButton !== 0 || hasWindowSelection() !== true) return
      if (!previewSelectionClaimed(copyOwner.current)) {
        claimGeneration.current++
        claimPreviewSelection(copyOwner.current, () => committedRef.current)
      }
      if (!selecting) setSelecting(true)
    }}
    onFocus={() => { claimGeneration.current++; focused.current = true; claimPreviewFocus(copyOwner.current, () => committedRef.current) }}
    onBlur={() => { focused.current = false }}
    onMouseUp={() => setTimeout(() => { if (!renderer?.getSelectedText?.()) setSelecting(false) }, 0)}
    style={{ display: 'flex', flexGrow: 1, minHeight: 0, minWidth: 0,
      focusVisible: { outlineWidth: 2, outlineOffset: -2, outlineColor: t.v('--ring') } }}>
    <virtual-list ref={list} testId="dock-file-content" {...SCROLL_LAYOUT} estimatedItemHeight={ROW_ESTIMATE}
      overdraw={selecting ? SELECTION_OVERDRAW : SCROLL_OVERDRAW} style={{ flexGrow: 1, minHeight: 0, minWidth: 0, overflowX: 'scroll' }}>
      {doc && <div key="front-matter" style={edge(0)}><FrontMatterProperties key={file} doc={doc} editable={editable && !!onChange} onApply={apply} /></div>}
      {taskError && <div key="task-error" testId="md-task-error" style={edge(doc ? 1 : 0)}><Label color={t.warning} size={12}>{taskError}</Label></div>}
      {rows.map((row, i) => <PreviewRowView key={row.key} row={row} rowRef={rowRef(row.key)} first={lead + i === 0} last={lead + i === total - 1}
        threadId={threadId} definitions={definitionText} base={base} interactive={tasksInteractive} onToggleTask={onToggleTask} />)}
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
      {visible.length === 0
        ? <div style={{ paddingLeft: 10, paddingTop: 4 }}><Label color={t.textTertiary} size={11}>No headings at this depth</Label></div>
        : <virtual-list ref={outlineList} testId="md-outline-list" {...SCROLL_LAYOUT} estimatedItemHeight={OUTLINE_ROW_HEIGHT} overdraw={OUTLINE_ROW_HEIGHT * 10}
            style={{ flexGrow: 1, minHeight: 0, paddingLeft: 4, paddingRight: 4, paddingBottom: 8 }}>
            {visible.map((heading) => <OutlineEntry key={heading.index} heading={heading}
              parent={headingHasChildren(headings, heading.index)} folded={collapsed.has(heading.index)} current={heading.index === active}
              tabStop={heading.index === tabStop}
              hidden={collapsed.has(heading.index) ? hiddenHeadingCount(headings, heading.index, prefs.depth, collapsed) : null}
              minimumLevel={minimumLevel} onJump={onJump} onFold={onFold} onMove={onMove}
              onEntryFocus={onEntryFocus} onEntryBlur={onEntryBlur} entryRef={outlineEntryRef} />)}
          </virtual-list>}
    </div>}
  </div>
}

/** One heading in the outline rail. Scrolling moves the current mark, which re-renders two entries, not the rail. */
const OutlineEntry = memo(function OutlineEntry({ heading, parent, folded, current, tabStop, hidden, minimumLevel, onJump, onFold, onMove, onEntryFocus, onEntryBlur, entryRef }: {
  heading: OutlineHeading
  /** The heading has subheadings to fold. */
  parent: boolean
  folded: boolean
  current: boolean
  /** This entry carries the outline's one tab stop. */
  tabStop: boolean
  /** Headings unfolding would reveal, while folded; null when not folded. */
  hidden: number | null
  minimumLevel: number
  onJump: (heading: OutlineHeading) => void
  onFold: (index: number) => void
  onMove: (from: number, key: string) => void
  onEntryFocus: (index: number) => void
  onEntryBlur: (index: number) => void
  entryRef: (index: number, node: PublicInstance | null) => void
}) {
  const t = useTheme()
  return <div ref={(node: PublicInstance | null) => entryRef(heading.index, node)}
    role="button" tabIndex={tabStop ? 0 : -1} testId={`md-outline-entry-${heading.index}`}
    aria-label={`${heading.text || 'Untitled heading'}, heading ${heading.level}${hidden === null ? '' : `, ${hidden} hidden heading${hidden === 1 ? '' : 's'}`}`}
    aria-expanded={parent ? !folded : undefined} aria-current={current || undefined}
    onFocus={() => onEntryFocus(heading.index)}
    onBlur={() => onEntryBlur(heading.index)}
    onKeyDown={(e) => {
      if (e.modifiers?.cmd || e.modifiers?.ctrl || e.modifiers?.alt) return
      if (e.key === 'enter' || e.key === 'space') { e.preventDefault?.(); onJump(heading) }
      else if (e.key === 'left' && parent && !folded) onFold(heading.index)
      else if (e.key === 'right' && parent && folded) onFold(heading.index)
      else if (e.key === 'up' || e.key === 'down' || e.key === 'home' || e.key === 'end') { e.preventDefault?.(); onMove(heading.index, e.key) }
    }}
    style={{ display: 'flex', alignItems: 'center', height: OUTLINE_ROW_HEIGHT, flexShrink: 0, borderRadius: 6, cursor: 'pointer',
      paddingLeft: 2 + Math.min(4, heading.level - minimumLevel) * 10, paddingRight: 6,
      backgroundColor: current ? t.selected : 'rgba(0, 0, 0, 0)',
      hover: { backgroundColor: current ? t.selected : t.hover },
      focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring') } }}>
    <div testId={parent ? `md-outline-toggle-${heading.index}` : undefined}
      onClick={parent ? () => onFold(heading.index) : undefined}
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 24, flexShrink: 0 }}>
      {parent && <Icon source={folded ? N.chevronRight : N.chevronDown} size={11} color={t.textTertiary} style={{ pointerEvents: 'none' }} />}
    </div>
    <div onClick={() => onJump(heading)} style={{ display: 'flex', alignItems: 'center', flexGrow: 1, minWidth: 0, height: 24 }}>
      <Label color={current ? t.text : t.textSecondary} size={12} weight={current ? 600 : 400} truncate style={{ pointerEvents: 'none' }}>{heading.text || 'Untitled'}</Label>
    </div>
    {hidden !== null && <Label color={t.textTertiary} size={11} style={{ flexShrink: 0, marginLeft: 6, pointerEvents: 'none' }}>{String(hidden)}</Label>}
  </div>
})

/**
 * One list row: a section, or a piece of a long one. Memoized on its parsed row, so scrolling,
 * the rail and selection never re-render document text. Task items are numbered from the row's
 * `taskStart`, their place in the body's document order that `toggleTask` scans by.
 */
const PreviewRowView = memo(function PreviewRowView({ row, rowRef, first, last, threadId, definitions, base, interactive, onToggleTask }: {
  row: PreviewRow
  rowRef: (node: PublicInstance | null) => void
  first: boolean
  last: boolean
  threadId?: string
  definitions: string
  base: string | null
  interactive: boolean
  onToggleTask: (ordinal: number, expected: boolean) => void
}) {
  const t = useTheme()
  const theme = cachedMarkdownTheme(t)
  const p = /^[a-z]:[\\/]/i.test(base ?? '') ? path.win32 : path.posix
  let ordinal = row.taskStart
  const renderTask = (item: TaskItem) => {
    const own = ordinal++
    return <div key={`task-${own}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, paddingLeft: Math.min(item.indent, 12) * 10, paddingTop: 2, paddingBottom: 2 }}>
      {item.ordered && <Label color={t.textSecondary} size={14} style={{ width: 22, flexShrink: 0 }}>{item.ordered}</Label>}
      <Checkbox testId={`md-task-${own}`} aria-label={item.plainLabel || 'Untitled task'} checked={item.checked}
        onCheckedChange={() => onToggleTask(own, item.checked)} style={{ marginTop: 2 }} />
      {item.label
        ? <div style={{ flexGrow: 1, minWidth: 0 }}>
            <FencedMarkdown wiki threadId={threadId} source={inlineLabelSource(item.label)} definitions={definitions} theme={theme}
              style={{ color: item.checked ? t.textSecondary : t.text, userSelect: 'text' }} />
          </div>
        : null}
    </div>
  }
  return <div ref={rowRef} style={{ display: 'flex', flexDirection: 'column', gap: GAP, paddingLeft: PADDING, paddingRight: PADDING,
    paddingTop: first ? PADDING : GAP, paddingBottom: last ? PADDING : 0 }}>
    {row.parts.map((part, i) => {
      if (part.kind === 'image') {
        const local = base && imageSource(part.source)?.kind === 'local' && !part.source.startsWith('~/') && !part.source.startsWith('file:')
        return <ThreadImage key={i} threadId={threadId ?? null} source={local ? p.resolve(p.dirname(base), part.source) : part.source} alt={part.alt} poster={part.poster} isVideo={part.isVideo} isAudio={part.isAudio} />
      }
      if (!interactive || !part.tasks) return <FencedMarkdown key={i} document wiki threadId={threadId} source={part.text} definitions={definitions} theme={theme} />
      return <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {part.tasks.map((segment, j) => segment.kind === 'task'
          ? renderTask(segment.item)
          : <FencedMarkdown key={j} document wiki threadId={threadId} source={segment.text} definitions={definitions} theme={theme} />)}
      </div>
    })}
  </div>
})
