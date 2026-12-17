// "Edited N files" card and rows: totals, Undo on the last turn, and per-file rows
// that unfold their patch in a native `<diff>`. Designed to render both as a
// compact single card (`EditedFilesCard`, <=5 visible files) and as direct
// `virtual-list` rows (`EditedFilesHeader`, `EditedFilesRepoRow`, `EditedFileRow`,
// `EditedFilesMoreRow`) when expanded beyond 5 files so scroll stays O(viewport).
import { Fragment, memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { isGeneratedFile, orderFilesGeneratedLast } from '../../../../packages/koko-client/src/generatedFiles.ts'
import { editedFilesTitle, groupFilesByRepo, includedMembers, stripRepoPrefix, type RepoFileGroup } from '../../../../packages/koko-client/src/groups.ts'
import type { Diff, FileChange, ThreadId, ThreadMember } from '../../../../packages/koko-client/src/types.ts'
import { DiffCommentBar, DiffCommentCards, DiffCommentEditor, type CommentDraft } from '../dock/DiffComments.tsx'
import { firstChangedLine } from '../dock/diffComments.ts'
import { staleDiffComments } from '../dock/diffCommentQueue.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Collapse } from '../motion/kit.tsx'
import { desktopDiffTheme } from '../native/diff.ts'
import { diffFileIcons } from '../native/diff-file-icons.ts'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem } from '../nav/overlay.tsx'
import { raisedRim, useGlass } from '../platform/glass.ts'
import { osLabels } from '../platform/os.ts'
import { PR_SCROLL_LAYOUT } from '../pulls/scroll-layout.ts'
import { plural } from '../shared/lib/format.ts'
import { getFileIconName } from '../shared/lib/kit/fileIcons.ts'
import { useApp } from '../state.ts'
import { openTab } from '../tabs/open.ts'
import { MONO_ADVANCE, over, type Theme } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { useMessageColumnWidth } from './columnWidth.ts'
import { T } from './glyphs.ts'
import { alpha, Chevron, fg, muted, Para, TEXT } from './kit.tsx'
import { Shimmer } from './motion.tsx'
import { ShowInExplorerItem } from './ShowInExplorerItem.tsx'
import { filePatch, loadFilePatch, reportError, revertTo, useRowState } from './store.ts'
import { actOnThreadFile } from './threadFiles.ts'
import { useTranscriptRowLease } from './Window.tsx'

export const MAX_VISIBLE_CHANGED_FILES = 5
const CARD_RADIUS = 10.4
const DIFF_FONT_SIZE = 13
const INLINE_DIFF_BOUNDED_ROWS = 200
const INLINE_DIFF_BOUNDED_HEIGHT = 360
const INSTANT_COLLAPSE_THRESHOLD = 12
const SCROLL_COOLDOWN_MS = 120
const HOVER_REVEAL_DELAY_MS = 40

// ---- scroll-gated single-row hover controller ----

let lastScrollAt = 0
let hoveredRowKey: string | null = null
let pendingKey: string | null = null
let pendingTimer: ReturnType<typeof setTimeout> | undefined
const hoverListeners = new Set<() => void>()

function notifyHover() {
  for (const listener of [...hoverListeners]) listener()
}

function subscribeHover(listener: () => void) {
  hoverListeners.add(listener)
  return () => { hoverListeners.delete(listener) }
}

function setHoveredRow(next: string | null) {
  if (hoveredRowKey === next) return
  hoveredRowKey = next
  notifyHover()
}

/** Suppress quick-action hover mounts during active scrolling; clears at most once per gesture. */
export function noteEditedFilesScroll(now = performance.now()) {
  lastScrollAt = now
  if (pendingTimer !== undefined) {
    clearTimeout(pendingTimer)
    pendingTimer = undefined
  }
  pendingKey = null
  if (hoveredRowKey !== null) setHoveredRow(null)
}

/** Schedule single-row quick-action reveal once the pointer settles after scrolling. */
export function enterEditedFileRow(key: string, now = performance.now()) {
  if (pendingTimer !== undefined) {
    clearTimeout(pendingTimer)
    pendingTimer = undefined
  }
  if (hoveredRowKey === key) {
    pendingKey = null
    return
  }
  const sinceScroll = now - lastScrollAt
  const delay = sinceScroll < SCROLL_COOLDOWN_MS
    ? Math.max(HOVER_REVEAL_DELAY_MS, SCROLL_COOLDOWN_MS - sinceScroll)
    : HOVER_REVEAL_DELAY_MS
  pendingKey = key
  pendingTimer = setTimeout(() => {
    pendingTimer = undefined
    if (pendingKey !== key) return
    pendingKey = null
    if (performance.now() - lastScrollAt < SCROLL_COOLDOWN_MS) return
    setHoveredRow(key)
  }, delay)
}

/** Clear pending or active quick-action hover for `key` when the pointer leaves or row unmounts. */
export function leaveEditedFileRow(key: string) {
  if (pendingKey === key) {
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer)
      pendingTimer = undefined
    }
    pendingKey = null
  }
  if (hoveredRowKey === key) setHoveredRow(null)
}

/** Subscribe a single row to whether its scroll-gated quick-actions should mount. */
export function useEditedRowHovered(key: string): boolean {
  return useSyncExternalStore(subscribeHover, () => hoveredRowKey === key)
}

/** Reset module-level hover state between deterministic unit tests. */
export function resetEditedFilesHoverForTest() {
  if (pendingTimer !== undefined) {
    clearTimeout(pendingTimer)
    pendingTimer = undefined
  }
  lastScrollAt = 0
  hoveredRowKey = null
  pendingKey = null
}

// ---- pure file grouping & inline diff helpers ----

export interface PreparedEditedFiles {
  adds: number
  dels: number
  groups: RepoFileGroup<ThreadMember | { path: string; name: string }>[] | null
  files: Diff['files']
  repoByFile: Map<Diff['files'][number], RepoFileGroup<ThreadMember | { path: string; name: string }>>
  firstInRepo: Set<Diff['files'][number]>
}

const ungroupedCache = new WeakMap<Diff, PreparedEditedFiles>()

/** Precompute totals, repository groups, and O(1) lookup tables for an `EditedFiles` diff. */
export function prepareEditedFiles(diff: Diff, members?: readonly ThreadMember[] | null): PreparedEditedFiles {
  const hasMembers = !!members?.length
  if (!hasMembers) {
    const cached = ungroupedCache.get(diff)
    if (cached) return cached
  }
  let adds = 0
  let dels = 0
  for (const file of diff.files) {
    adds += file.additions
    dels += file.deletions
  }
  const groups = hasMembers
    ? groupFilesByRepo(diff, includedMembers(members)).filter((g) => g.files.length > 0)
    : null
  const files = groups ? groups.flatMap((g) => g.files) : orderFilesGeneratedLast(diff.files)
  const repoByFile = new Map<Diff['files'][number], RepoFileGroup<ThreadMember | { path: string; name: string }>>()
  const firstInRepo = new Set<Diff['files'][number]>()
  if (groups) {
    for (const group of groups) {
      if (group.files[0]) firstInRepo.add(group.files[0])
      for (const file of group.files) repoByFile.set(file, group)
    }
  }
  const prepared: PreparedEditedFiles = { adds, dels, groups, files, repoByFile, firstInRepo }
  if (!hasMembers) ungroupedCache.set(diff, prepared)
  return prepared
}

/** Count all patch rows (including context and `@@` hunk headers) and max column width for inline `<diff>` bounding. */
export function inlineDiffViewport(patch: string): { rows: number; bounded: boolean; columns: number } {
  let rows = 0
  let columns = 0
  for (let start = 0; start < patch.length; rows++) {
    const newline = patch.indexOf('\n', start)
    const end = newline < 0 ? patch.length : newline
    const lead = patch[start]
    if (lead === ' ' || lead === '+' || lead === '-') {
      const line = patch.slice(start + 1, end)
      let width = line.length
      if (line.includes('\t')) {
        for (let i = 0; i < line.length; i++) if (line.charCodeAt(i) === 9) width += 3
      }
      if (/[^\x00-\xff]/.test(line)) {
        const cjk = line.match(/[\u2e80-\u9fff\uac00-\ud7af\uff01-\uff60]/g)
        if (cjk) width += cjk.length
      }
      if (width > columns) columns = width
    }
    start = end + 1
  }
  return { rows, bounded: rows > INLINE_DIFF_BOUNDED_ROWS, columns }
}

type DiffThemeValue = ReturnType<typeof desktopDiffTheme>
const inlineDiffThemeCache = new WeakMap<Theme, { solid?: DiffThemeValue; glass?: DiffThemeValue }>()

function inlineDiffTheme(t: Theme, glass: boolean): DiffThemeValue {
  let entry = inlineDiffThemeCache.get(t)
  if (!entry) inlineDiffThemeCache.set(t, (entry = {}))
  const key = glass ? 'glass' : 'solid'
  let theme = entry[key]
  if (!theme) {
    const base = desktopDiffTheme(t, false, DIFF_FONT_SIZE, { glass })
    theme = { ...base, diff: { ...base.diff, horizontalScroll: false } }
    entry[key] = theme
  }
  return theme
}

const cardBorder = (t: Theme) => (t.variant === 'dark' ? alpha(t.borderLight, 0.55) : t.borderLight)

// ---- shared visual atoms ----

export function DiffStat({ additions, deletions, discarded }: { additions: number; deletions: number; discarded?: boolean }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
      <Label color={discarded ? muted(t, 0.7) : t.v('--color-decoration-added')} lineHeight={TEXT.lineHeight}>{`+${additions}`}</Label>
      <Label color={discarded ? muted(t, 0.7) : t.v('--color-decoration-deleted')} lineHeight={TEXT.lineHeight}>{`-${deletions}`}</Label>
    </div>
  )
}

/** Stateless native-hover 24×24 action button (zero `useState(hover)`, zero resting `paintTransform`). */
const RowActionButton = memo(function RowActionButton({
  icon,
  label,
  onClick,
  onFocus,
  onBlur,
  testId,
}: {
  icon: string
  label: string
  onClick: () => void
  onFocus?: () => void
  onBlur?: () => void
  testId?: string
}) {
  const t = useTheme()
  const c = useControls()
  return (
    <div
      testId={testId}
      role="button"
      tabIndex={0}
      aria-label={label}
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onClick() }}
      onFocus={onFocus}
      onBlur={onBlur}
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        width: 24, height: 24, borderRadius: 8, backgroundColor: 'rgba(0, 0, 0, 0)', cursor: 'pointer',
        hover: { backgroundColor: c.ghost.hover },
        active: { backgroundColor: c.ghost.press },
        focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 },
      }}
    >
      <Icon source={icon} size={14} color={t.iconSecondary} style={{ pointerEvents: 'none' }} />
    </div>
  )
})

/** Defer mounting `<Menu>` (and its tree/keyboard hooks) until the trigger is activated. */
const FileActionsMenu = memo(function FileActionsMenu({ threadId, filePath }: { threadId: ThreadId; filePath: string }) {
  const [menuOpen, setMenuOpen] = useState(false)
  useTranscriptRowLease(menuOpen)
  const trigger = useCallback(() => <RowActionButton testId={menuOpen ? undefined : `edited-actions-${filePath}`} icon={N.ellipsis} label="File actions" onClick={() => setMenuOpen(true)} />, [menuOpen, filePath])
  if (!menuOpen) return trigger()
  return (
    <Menu open onOpenChange={setMenuOpen} testId={`edited-actions-${filePath}`} align="end" trigger={() => <RowActionButton icon={N.ellipsis} label="File actions" onClick={() => {}} />}>
      <MenuItem id="reveal" label={osLabels().reveal} icon={N.folder} onSelect={() => void actOnThreadFile(threadId, filePath, 'reveal')} />
      <MenuItem id="open" label="Open" icon={N.external} onSelect={() => void actOnThreadFile(threadId, filePath, 'open')} />
      <ShowInExplorerItem threadId={threadId} file={filePath} />
    </Menu>
  )
})

// ---- card header, repo caption, row, and footer ----

export const EditedFilesHeader = memo(function EditedFilesHeader({
  diff,
  prepared,
  threadId,
  turnId,
  canUndo,
  discarded,
  expanded,
  onToggleExpanded,
  standalone = false,
}: {
  diff: Diff
  prepared: PreparedEditedFiles
  threadId: ThreadId
  turnId: string
  canUndo: boolean
  discarded: boolean
  expanded: boolean
  onToggleExpanded: () => void
  standalone?: boolean
}) {
  const t = useTheme()
  const g = useGlass()
  const [reverting, setReverting] = useState(false)
  const border = cardBorder(t)
  const { adds, dels, groups, files } = prepared
  // A reverted turn's queued comments refer to code that is gone: stale, not silently current (#105).
  useEffect(() => { if (discarded) staleDiffComments(threadId, `turn:${turnId}`) }, [discarded, threadId, turnId])
  const undo = async () => {
    setReverting(true)
    try {
      await revertTo(threadId, turnId)
    } catch (e) {
      reportError('Unable to revert', e)
    } finally {
      setReverting(false)
    }
  }
  const inner = (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        paddingLeft: 12,
        paddingRight: 12,
        paddingTop: 6,
        paddingBottom: 6,
        backgroundColor: g.on ? g.band : over(alpha(t.codeSurface, 0.4), t.surface),
        borderTopLeftRadius: CARD_RADIUS - 1,
        borderTopRightRadius: CARD_RADIUS - 1,
        borderBottomLeftRadius: expanded ? 0 : CARD_RADIUS - 1,
        borderBottomRightRadius: expanded ? 0 : CARD_RADIUS - 1,
        ...(expanded ? { borderBottomWidth: 1, borderColor: raisedRim(g, border) } : {}),
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        <Icon source={T.changes} size={14} color={muted(t, 0.7)} />
        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <Label color={discarded ? muted(t) : fg(t, 0.92)} lineHeight={TEXT.lineHeight} truncate>
              {groups ? editedFilesTitle(files.length, groups.map((group) => group.repo.name)) : `Edited ${plural(diff.files.length, 'file')}`}
            </Label>
            {discarded && (
              <div testId="edited-files-discarded" style={{ display: 'flex', flexShrink: 0, paddingLeft: 6, paddingRight: 6, paddingTop: 1, paddingBottom: 1, borderRadius: 999, borderWidth: 1, borderColor: border }}>
                <Label color={muted(t)} size={11} lineHeight={16} weight={500}>Discarded</Label>
              </div>
            )}
          </div>
          {discarded
            ? <Label color={muted(t, 0.8)} size={11} lineHeight={16}>Reverted — these changes are not in the workspace</Label>
            : (adds > 0 || dels > 0) && <DiffStat additions={adds} deletions={dels} />}
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        {canUndo && (
          <Button variant="ghost" size="sm" testId="edited-undo" busy={reverting} iconAfter={T.undo} onClick={() => void undo()}>Undo</Button>
        )}
        <Button testId="edited-review" size="sm" onClick={() => openTab(threadId, { kind: 'diff' })}>Review</Button>
        <IconButton testId="edited-files-toggle" label={discarded ? (expanded ? 'Hide discarded files' : 'Show discarded files') : expanded ? 'Hide edited files' : 'Show edited files'} icon={T.chevronDown} size="sm" onClick={onToggleExpanded}>
          <Chevron open={expanded} color={muted(t, t.variant === 'dark' ? 0.5 : 0.7)} />
        </IconButton>
      </div>
    </div>
  )
  if (!standalone) return inner
  return (
    <div
      testId="edited-files"
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        marginTop: 8,
        borderTopLeftRadius: CARD_RADIUS,
        borderTopRightRadius: CARD_RADIUS,
        overflow: 'hidden',
        borderLeftWidth: 1,
        borderRightWidth: 1,
        borderTopWidth: 1,
        borderColor: raisedRim(g, border),
        backgroundColor: g.on ? g.raised : undefined,
      }}
    >
      <GlassEdge radius={CARD_RADIUS} color={g.highlight} />
      {inner}
    </div>
  )
})

/** A repository's caption over its files in a group thread's card: the glyph and name, quiet. */
export const EditedFilesRepoRow = memo(function EditedFilesRepoRow({ name, first = false, framed = false }: { name: string; first?: boolean; framed?: boolean }) {
  const t = useTheme()
  const g = useGlass()
  const border = cardBorder(t)
  const content = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 2, ...(!framed && !first ? { borderTopWidth: 1, borderColor: border } : {}) }}>
      <Icon source={N.repo} size={12} color={muted(t, 0.55)} />
      <Label color={muted(t, 0.7)} size={12} lineHeight={16}>{name}</Label>
    </div>
  )
  if (!framed) return content
  return (
    <div style={{ display: 'flex', flexDirection: 'column', borderLeftWidth: 1, borderRightWidth: 1, borderColor: raisedRim(g, border), backgroundColor: g.on ? g.raised : undefined }}>
      {!first && <div style={{ height: 1, backgroundColor: border }} />}
      {content}
    </div>
  )
})

/** The footer toggle ("Show N more files" / "Show less") + queued comment bar. */
export const EditedFilesMoreRow = memo(function EditedFilesMoreRow({
  threadId,
  restCount,
  showAll,
  onToggleShowAll,
  standalone = false,
}: {
  threadId: ThreadId
  restCount: number
  showAll: boolean
  onToggleShowAll: () => void
  standalone?: boolean
}) {
  const t = useTheme()
  const g = useGlass()
  const border = cardBorder(t)
  const toggle = (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={showAll}
      aria-label={showAll ? 'Show fewer edited files' : `Show ${plural(restCount, 'more file')}`}
      onClick={onToggleShowAll}
      onKeyDown={(e) => {
        const k = e.key?.toLowerCase()
        if (k === 'enter' || k === 'space' || e.key === ' ') {
          e.preventDefault?.()
          onToggleShowAll()
        }
      }}
      style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, borderTopWidth: 1, borderColor: border, cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover } }}
    >
      <Chevron open={showAll} color={muted(t)} />
      <Label color={muted(t)}>{showAll ? 'Show less' : `Show ${plural(restCount, 'more file')}`}</Label>
    </div>
  )
  if (!standalone) return toggle
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        marginBottom: 4,
        borderLeftWidth: 1,
        borderRightWidth: 1,
        borderBottomWidth: 1,
        borderBottomLeftRadius: CARD_RADIUS,
        borderBottomRightRadius: CARD_RADIUS,
        overflow: 'hidden',
        borderColor: raisedRim(g, border),
        backgroundColor: g.on ? g.raised : undefined,
      }}
    >
      {toggle}
      <DiffCommentBar threadId={threadId} />
    </div>
  )
})

const EditedFileDiffBody = memo(function EditedFileDiffBody({
  file,
  threadId,
  turnId,
  border,
  discarded,
}: {
  file: FileChange
  threadId: ThreadId
  turnId: string
  border: string
  discarded?: boolean
}) {
  const t = useTheme()
  const g = useGlass()
  const columnWidth = useMessageColumnWidth()
  const [patch, setPatch] = useState(() => filePatch(threadId, turnId, file.path))
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle')
  useEffect(() => {
    if (patch || state === 'loading' || file.binary) return
    let live = true
    setState('loading')
    loadFilePatch(threadId, file.path, turnId)
      .then((result) => {
        if (!live) return
        setPatch(result)
        setState('idle')
      })
      .catch(() => { if (live) setState('failed') })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, turnId, file.path, file.binary])
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (state !== 'loading') { setSlow(false); return }
    const id = setTimeout(() => setSlow(true), 150)
    return () => clearTimeout(id)
  }, [state])
  const [draft, setDraft] = useState<CommentDraft | null>(null)
  const pickLine = useCallback((side: 'new' | 'old', line: number) => {
    if (!line || line < 1) return
    setDraft((current) => current && current.side === side
      ? { ...current, endLine: line }
      : { path: file.path, side, startLine: line, endLine: line })
  }, [file.path])
  const startComment = useCallback(() => {
    if (!patch) return
    const first = firstChangedLine(patch.text, file.path)
    if (first) setDraft({ path: file.path, side: first.side, startLine: first.line, endLine: first.line })
  }, [patch, file.path])
  const viewport = useMemo(() => (patch ? inlineDiffViewport(patch.text) : null), [patch])
  const diffTheme = useMemo(() => inlineDiffTheme(t, g.on), [t, g.on])
  if (!patch && !file.binary && state !== 'failed' && !slow) return null
  const minWidth = viewport ? Math.ceil(viewport.columns * DIFF_FONT_SIZE * MONO_ADVANCE) + 140 : 0
  const hostWidth = Math.max(columnWidth - 2, minWidth)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', borderTopWidth: 1, borderColor: raisedRim(g, border), backgroundColor: g.on ? 'rgba(0, 0, 0, 0)' : t.v('--background') }}>
      {discarded && (
        <div testId={`edited-discarded-${file.path}`} style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, borderBottomWidth: 1, borderColor: raisedRim(g, border) }}>
          <Icon source={T.undo} size={12} color={muted(t)} />
          <Para color={muted(t)} size={11}>Discarded version — this change was reverted and is not in the workspace.</Para>
        </div>
      )}
      {file.binary ? (
        <Para color={muted(t, 0.75)} size={11} style={{ paddingLeft: 12, paddingTop: 8, paddingBottom: 8 }}>Binary file</Para>
      ) : state === 'loading' ? (
        <div style={{ paddingLeft: 12, paddingTop: 8, paddingBottom: 8 }}>
          <Shimmer text="Loading changes…" color={muted(t, 0.75)} size={11} lineHeight={16} />
        </div>
      ) : state === 'failed' ? (
        <Para color={t.red} size={11} style={{ paddingLeft: 12, paddingTop: 8, paddingBottom: 8 }}>Unable to load this file’s changes.</Para>
      ) : patch && viewport ? (
        <>
          <div style={{ display: 'flex', width: '100%', minWidth: 0, overflowX: 'scroll', scrollbarColor: t.textTertiary }}>
            <diff
              patch={patch.text}
              onLineClick={(e: { oldLine?: number; newLine?: number }) => {
                if (e.newLine && e.newLine > 0) pickLine('new', e.newLine)
                else if (e.oldLine) pickLine('old', e.oldLine)
              }}
              scroll={viewport.bounded}
              {...(viewport.bounded ? PR_SCROLL_LAYOUT : {})}
              theme={diffTheme}
              style={{ userSelect: 'text', width: hostWidth, ...(viewport.bounded ? { height: INLINE_DIFF_BOUNDED_HEIGHT } : {}) }}
            />
          </div>
          {patch.truncated && <Para color={muted(t, 0.75)} size={11} style={{ paddingLeft: 12, paddingTop: 6, paddingBottom: 8 }}>The patch was truncated.</Para>}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 10 }}>
            <DiffCommentCards threadId={threadId} path={file.path} />
            {draft
              ? <DiffCommentEditor threadId={threadId} source={`turn:${turnId}`} patch={patch.text} draft={draft} onDraft={setDraft} onClose={() => setDraft(null)} />
              : <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Para color={muted(t, 0.75)} size={11} style={{ flexGrow: 1 }}>Click a line to comment on it.</Para>
                  <Button size="sm" variant="ghost" testId={`turn-diff-comment-start-${file.path}`} label={`Comment on a line in ${file.path}`} onClick={startComment}>Comment</Button>
                </div>}
          </div>
        </>
      ) : null}
    </div>
  )
})

export const EditedFileRow = memo(function EditedFileRow({
  file,
  threadId,
  turnId,
  first = false,
  border: borderProp,
  repo,
  discarded,
  framed = false,
}: {
  file: Diff['files'][number]
  threadId: ThreadId
  turnId: string
  first?: boolean
  border?: string
  /** The member it belongs to: its path prefix is drawn muted. */
  repo?: string
  /** The turn was reverted: the row stays inspectable as history, labeled discarded, with no live file actions. */
  discarded?: boolean
  /** Direct `virtual-list` row: draws card left/right borders and top hairline. */
  framed?: boolean
}) {
  const t = useTheme()
  const g = useGlass()
  const border = borderProp ?? cardBorder(t)
  const rowKey = `${turnId}:${file.path}`
  const hovered = useEditedRowHovered(rowKey)
  const [actionFocus, setActionFocus] = useState(false)
  const showQuickActions = hovered || actionFocus
  // Every row starts collapsed (generated files included) and the reader's toggle persists per turn and file.
  const [open, setOpen] = useRowState(`file:${turnId}:${file.path}`, false)
  useEffect(() => () => leaveEditedFileRow(rowKey), [rowKey])
  const iconSource = useMemo(() => diffFileIcons[getFileIconName(file.path)] ?? T.file, [file.path])
  const generated = useMemo(() => isGeneratedFile(file), [file])
  const openInTab = useCallback(() => openTab(threadId, { kind: 'diff', path: file.path }), [threadId, file.path])
  const openFile = useCallback(() => void actOnThreadFile(threadId, file.path, 'open'), [threadId, file.path])
  const revealFile = useCallback(() => void actOnThreadFile(threadId, file.path, 'reveal'), [threadId, file.path])
  const focusAction = useCallback(() => setActionFocus(true), [])
  const blurAction = useCallback(() => setActionFocus(false), [])
  const toggle = () => setOpen(!open)

  return (
    <div
      style={framed
        ? { display: 'flex', flexDirection: 'column', borderLeftWidth: 1, borderRightWidth: 1, borderColor: raisedRim(g, border), backgroundColor: g.on ? g.raised : undefined }
        : { display: 'flex', flexDirection: 'column', ...(first ? {} : { borderTopWidth: 1, borderColor: border }) }}
    >
      {framed && !first && <div style={{ height: 1, backgroundColor: border }} />}
      <div
        onMouseEnter={discarded ? undefined : () => enterEditedFileRow(rowKey)}
        onMouseLeave={discarded ? undefined : () => leaveEditedFileRow(rowKey)}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          paddingLeft: 12,
          paddingRight: 8,
          paddingTop: 10,
          paddingBottom: 10,
          minWidth: 0,
          cursor: 'pointer',
          hover: { backgroundColor: t.variant === 'dark' ? 'rgba(0, 0, 0, 0)' : t.buttonSecondaryHover },
        }}
      >
        <div
          testId={`edited-file-${file.path}`}
          role="button"
          tabIndex={0}
          aria-expanded={open}
          aria-label={`Toggle changes for ${file.path}`}
          onClick={toggle}
          onKeyDown={(e) => {
            const k = e.key?.toLowerCase()
            if (k === 'enter' || k === 'space' || e.key === ' ') {
              e.preventDefault?.()
              toggle()
            }
          }}
          style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0 }}
        >
          <Icon source={open ? N.chevronDown : N.chevronRight} size={14} color={muted(t, 0.6)} />
          <Icon source={iconSource} size={16} color={t.text} style={{ opacity: discarded ? 0.45 : t.variant === 'dark' ? 0.8 : 0.7 }} />
          {repo && repo !== '.' && file.path.startsWith(`${repo}/`) ? (
            <div style={{ display: 'flex', minWidth: 0, flexShrink: 1 }}>
              <Label color={muted(t, 0.6)} lineHeight={TEXT.lineHeight} style={{ flexShrink: 0 }}>{`${repo}/`}</Label>
              <Label color={discarded ? muted(t) : t.text} lineHeight={TEXT.lineHeight} truncate style={{ flexShrink: 1, hover: { textDecoration: 'underline' } }}>{stripRepoPrefix(file.path, repo)}</Label>
            </div>
          ) : (
            <Label color={discarded ? muted(t) : t.text} lineHeight={TEXT.lineHeight} truncate style={{ flexShrink: 1, hover: { textDecoration: 'underline' } }}>
              {file.path}
            </Label>
          )}
          {generated && <Label color={muted(t, 0.7)} size={10} style={{ borderRadius: 20, paddingLeft: 6, paddingRight: 6, backgroundColor: t.v('--color-background-elevated-secondary'), flexShrink: 0 }}>generated</Label>}
          <div style={{ flexGrow: 1 }} />
          {discarded && <Label color={muted(t, 0.8)} size={11} lineHeight={16}>Discarded</Label>}
          <DiffStat additions={file.additions} deletions={file.deletions} discarded={discarded} />
        </div>
        {!discarded && (
          <>
            {showQuickActions
              ? (
                <div style={{ display: 'flex', width: 48, flexShrink: 0 }}>
                  <RowActionButton onFocus={focusAction} onBlur={blurAction} label="Open" icon={N.external} onClick={openFile} />
                  <RowActionButton onFocus={focusAction} onBlur={blurAction} label={osLabels().reveal} icon={N.folder} onClick={revealFile} />
                </div>
              )
              : <div style={{ width: 48, height: 24, flexShrink: 0 }} />}
            <FileActionsMenu threadId={threadId} filePath={file.path} />
            <RowActionButton testId={`edited-review-${file.path}`} label={`Open the changes in ${file.path} in a tab`} icon={T.panelRight} onClick={openInTab} />
          </>
        )}
      </div>
      {open && <EditedFileDiffBody file={file} threadId={threadId} turnId={turnId} border={border} discarded={discarded} />}
    </div>
  )
})

/** "Edited N files": compact single card (<= 5 visible rows) preserving rounded card chrome and disclosure tween. */
export const EditedFilesCard = memo(function EditedFilesCard({
  diff,
  threadId,
  turnId,
  canUndo,
  discarded,
  expanded: controlledExpanded,
  onToggleExpanded,
  showAll: controlledShowAll,
  onToggleShowAll,
}: {
  diff: Diff
  threadId: ThreadId
  turnId: string
  canUndo: boolean
  discarded: boolean
  expanded?: boolean
  onToggleExpanded?: () => void
  showAll?: boolean
  onToggleShowAll?: () => void
}) {
  const t = useTheme()
  const g = useGlass()
  const [liveExpanded, setLiveExpanded] = useRowState(`files:${turnId}`, true)
  const [discardedExpanded, setDiscardedExpanded] = useRowState(`files-discarded:${turnId}`, false)
  const [ownShowAll, setOwnShowAll] = useRowState(`files-all:${turnId}`, false)
  const expanded = controlledExpanded ?? (discarded ? discardedExpanded : liveExpanded)
  const toggleExpanded = onToggleExpanded ?? (() => (discarded ? setDiscardedExpanded : setLiveExpanded)(!expanded))
  const showAll = controlledShowAll ?? ownShowAll
  const toggleShowAll = onToggleShowAll ?? (() => setOwnShowAll(!showAll))
  const members = useApp((s) => (s.open.thread?.id === threadId ? s.open.thread.members : undefined))
  const prepared = useMemo(() => prepareEditedFiles(diff, members), [diff, members])
  const { files, repoByFile, firstInRepo } = prepared
  const head = useMemo(() => files.slice(0, MAX_VISIBLE_CHANGED_FILES), [files])
  const rest = useMemo(() => files.slice(MAX_VISIBLE_CHANGED_FILES), [files])
  const border = cardBorder(t)
  const rowsFor = (part: Diff['files'], offset: number) => part.map((f, i) => {
    const repo = repoByFile.get(f)
    const first = firstInRepo.has(f)
    return (
      <Fragment key={f.path}>
        {first && repo && <EditedFilesRepoRow name={repo.repo.name} first={offset + i === 0} />}
        <EditedFileRow file={f} threadId={threadId} turnId={turnId} first={offset + i === 0 || first} border={border} repo={repo?.repo.path} discarded={discarded} />
      </Fragment>
    )
  })
  return (
    <div
      testId="edited-files"
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        marginTop: 8,
        marginBottom: 4,
        borderRadius: CARD_RADIUS,
        overflow: 'hidden',
        borderWidth: 1,
        borderColor: raisedRim(g, border),
        backgroundColor: g.on ? g.raised : undefined,
      }}
    >
      <GlassEdge radius={CARD_RADIUS} color={g.highlight} />
      <EditedFilesHeader
        diff={diff}
        prepared={prepared}
        threadId={threadId}
        turnId={turnId}
        canUndo={canUndo}
        discarded={discarded}
        expanded={expanded}
        onToggleExpanded={toggleExpanded}
      />
      <Collapse instant={files.length > INSTANT_COLLAPSE_THRESHOLD} open={expanded} testId="edited-files-panel">
        {rowsFor(head, 0)}
        {rest.length > 0 && (
          <Collapse instant={rest.length > INSTANT_COLLAPSE_THRESHOLD} open={expanded && showAll}>
            {expanded && showAll ? rowsFor(rest, head.length) : null}
          </Collapse>
        )}
        {rest.length > 0 && (
          <EditedFilesMoreRow threadId={threadId} restCount={rest.length} showAll={showAll} onToggleShowAll={toggleShowAll} />
        )}
      </Collapse>
      <DiffCommentBar threadId={threadId} />
    </div>
  )
})
