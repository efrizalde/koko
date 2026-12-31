import { ConversationLoading } from './transcript/ConversationLoading.tsx'
import { Working } from './kit/Working.tsx'
import { InlineDiffHeader } from './transcript/InlineDiff.tsx'
import { patchOffsets } from './transcript/patchInfo.ts'
import { isDiffLanguage } from './transcript/diffFence.ts'
import { SparseRetention, sparseIndices, useSparseList } from './kit/sparseList.tsx'
import { noteRegionFocus, registerFocusRegion, useActiveRegion } from './nav/focusRegions.ts'
import { useNav } from './nav/store.ts'
import { getFocusedPaneId, selectPaneThread } from './state.ts'
import { TRANSCRIPT_SCROLL_LAYOUT } from './transcript/scroll-layout.ts'
import { TranscriptFocusRestoration, TranscriptSlot, TranscriptScrolling, TranscriptTail, useTranscriptWindow } from './transcript/Window.tsx'
import { TranscriptRowStateScope } from './transcript/rowStateScope.ts'
import { SubagentDivider } from './subagents/Page.tsx'
import { HeartbeatCard } from './pals/Heartbeat.tsx'
import { PalEmptyHero } from './pals/PalChatHero.tsx'
import { hasExplicitPalModel } from './pals/PalModelControl.tsx'
import { usePalForThread } from './pals/store.ts'
import { WorkViewport } from './transcript/WorkWindow.tsx'
import { observeElementBounds, type LayoutRect } from './native/layout.ts'
import { useWebOcclusionRef } from './native/web-occlusion.ts'
// The thread transcript (`views/Transcript.tsx`): turns grouped by the shared
// `groupTurns`, rows centred at 736px inside 56px gutters, a date line where a
// day starts, a virtual list that follows the tail, earlier pages loaded when
// the top comes into view (reading position kept), and the 32px "Scroll to
// bottom" button while away from the tail. Rows live in `transcript/`.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react'
import { motion, useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { createTurnGrouper, type Block, type TurnGroup } from '../../../packages/koko-client/src/transcript.ts'
import { createRowDates } from './transcript/rowDates.ts'
import { Icon } from './icons.tsx'
import { useIconMotion } from './motion/iconMotion.ts'
import { subscribe, threadSyncKey, useApp, usePaneAccess, usePaneCompact } from './state.ts'
import { useSyncingVisible } from './transcript/warm.ts'
import { sideHistory } from './transcript/sideHistory.ts'
import { Label, modelLabel, REDUCED_MOTION, useTheme } from './ui.tsx'
import { BLUR, DISTANCE, DURATION, EASE } from './motion/kit.tsx'
import { Presence } from './motion/Presence.tsx'
import { PATCHED_NATIVE } from './native/local-build.ts'
import { chunkGap, CodeChunk, CodeHeader, CodeMore, collectReferenceDefinitions, lineChunks, markdownParts, partGap, Prose, referenceDefinitionText, SuggestionBlock, textChunks, visibleCodeChunks } from './transcript/markdown.tsx'
import { runnableCode } from './transcript/runInTerminal.ts'
import { ThreadImage } from './transcript/ThreadImage.tsx'
import { ImageGallery } from './transcript/ImageGallery.tsx'
import { galleryEligible, galleryEstimate, imageRunLength } from './transcript/imageGallery.ts'
import { EventNoticeRow, isEventNotice } from './transcript/EventNotices.tsx'
import { compactionEventLabel, noticeCompaction } from './transcript/Compaction.tsx'
import { leftOffAfter, leftOffTurn, rememberLeftOff } from './transcript/leftOff.ts'
import { eventShown, publishEvents, requestRowJump, rewindLabel, useEventDensity, useRowJump, type EventImportance } from './transcript/eventLines.ts'
import { accountNotice } from '../../../packages/koko-client/src/accountNotices.ts'
import { harnessSwitchNotice } from '../../../packages/koko-client/src/harnessSwitch.ts'
import { branchChangeText, permissionChangeText, settingsChangeText } from '../../../packages/koko-client/src/transcript.ts'
import { providerDisplayName } from '../../../packages/koko-client/src/types.ts'
import { formatEffort } from '@/lib/format'
import { N } from './nav/glyphs.ts'
import { MermaidBlock } from './transcript/MermaidBlock.tsx'
import { SvgBlock } from './transcript/SvgBlock.tsx'
import { isSvgLanguage } from '../../../packages/koko-client/src/svgFence.ts'
import { isMermaidLanguage, isSuggestionLanguage, parseSuggestionTag } from '../../../packages/koko-client/src/specialFences.ts'
import { MathBlock } from './transcript/MathBlock.tsx'
import { isMathLanguage } from './transcript/mathText.ts'
import { useMathEnabled } from './transcript/mathSetting.ts'
import { GUTTER, STANDARD_COLUMN, messageRailFits, useMessageColumnWidth } from './transcript/columnWidth.ts'
import { takeNotificationOpen, useOpenAtLastMessage } from './transcript/openAtLast.ts'
import { openAnchor } from '../../../packages/koko-client/src/historyPaging.ts'
import { MessageRail } from './transcript/rail.tsx'
import { createTranscriptNavigation, type TranscriptNavigationItem } from './shared/lib/transcriptNavigation.ts'
import { T } from './transcript/glyphs.ts'
import { alpha, CODE, muted } from './transcript/kit.tsx'
import { over } from './theme.ts'
import type { Diff } from '../../../packages/koko-client/src/types.ts'
import { AnswerImages, DateSeparator, hasAnswerImages, hasTurnFooterPre, Turn, TurnFooter, TurnFooterPre, turnTimestamp } from './transcript/Turn.tsx'
import { EditedFileRow, EditedFilesHeader, EditedFilesMoreRow, EditedFilesRepoRow, MAX_VISIBLE_CHANGED_FILES, noteEditedFilesScroll, prepareEditedFiles } from './transcript/EditedFiles.tsx'
import { diffRangeFor } from './dock/binaryDiffInfo.ts'
import { MessageMenu, QuoteToolbar } from './transcript/QuoteToolbar.tsx'
import { messageMenuHandlers, noteQuoteMouseUp } from './transcript/quoteSelection.ts'
import { RotationRow } from './transcript/Rotation.tsx'
import { AgentUpdatedRow, ContextChangedRow, ForkedRow, LeftOffRow, PauseRow, RewindRow, SessionClearedRow, SettingsChangedRow } from './transcript/SessionMarkers.tsx'
import { IdleCompactionRow } from './transcript/IdleCompaction.tsx'
import { WAVE_ROW_ESTIMATE, waveColor } from './transcript/WavyLine.tsx'
import { composerFade } from './composer/surface.ts'
import { useComposerOverlayHeight } from './composer/height.ts'
import { GlassEdge } from './kit/GlassEdge.tsx'
import { frostBackdrop, frostFill, frostHoverFill, useGlass } from './platform/glass.ts'
import { loadedTurnDiff, loadEarlier, readRowState, useEarlierError, usePacedBlocks, useThreadDiffVersion, writeRowState } from './transcript/store.ts'
import { FindBar } from './find/FindBar.tsx'
import { setFindReadingPosition, useFind } from './find/store.ts'
import { findWash, useFindMark, useFindTarget, type FindHighlight } from './find/mark.ts'
import { answerMatch, matchesBefore } from './find/model.ts'
import { turnHolds, type FindRowInfo } from './find/jump.ts'
import { useFindJump } from './find/useFindJump.ts'
import { usePinJump, turnHoldsPin } from './transcript/pinJump.ts'
import { usePinJumpLanding } from './transcript/usePinJump.ts'
import { listScrollTop } from './native/listScroll.ts'
import { addWindowKeyHandler } from './nav/keys.ts'
import { chordMatches, commandChord } from './nav/keybindings.ts'
import { stepTurn } from './transcript/turnStep.ts'

export { markdownTheme } from './transcript/kit.tsx'

export { GUTTER }
export const COLUMN = STANDARD_COLUMN
/** Space kept between the last response and whatever floats over the bottom (`bottomInset + 64`, `Transcript.tsx:479`). */
const OVERLAY_GAP = 64
/** The overlay's height before its first measurement (a one-line composer in its gutter), and in hosts without one. */
const OVERLAY_FALLBACK = 128
/** Older pages loaded in a row while the reader stays at the top (`loadFromTop`). */
const TOP_CHAIN = 8
// Only immutable projections can outlive a pane. Row nodes close over its
// controls, selection and expansion state and stay in the local row cache.
let dateCache: { zone: string; dates: ReturnType<typeof createRowDates> } | undefined
const projections = new WeakMap<Block[], {
  turns: TurnGroup[]
  navigationItems: TranscriptNavigationItem[]
}>()
const TURN_BATCH = 32
const sparse = process.env.KOKO_SPARSE_LIST !== '0' && process.env.KOKO_GPUIX_NATIVE !== 'npm' && process.env.KOKO_TRANSCRIPT_WINDOW !== '0'
const turnKey = (group: TurnGroup, index: number) => group.key || group.turnId || group.user?.id || `turn-${index}`
/** An optimistic send (`composer/pending.ts`) renders as turn `pending:<message id>`; the daemon's turn for that message
 * keeps the pending row's key, so the row stays mounted (no remount, jump or replayed entrance) when the real id arrives. */
function keyTurns(aliases: Map<string, string>) {
  return (group: TurnGroup, index: number) => {
    const user = group.user?.id
    if (group.turnId.startsWith('pending:') && user) {
      aliases.set(user, group.turnId)
      if (aliases.size > 32) aliases.delete(aliases.keys().next().value!)
    }
    return (user && aliases.get(user)) || turnKey(group, index)
  }
}

type TurnNodes = Map<string, {row?: PublicInstance | null; user?: PublicInstance | null}>
type CodeState = { collapsed?: boolean; expanded: boolean; wrap: boolean; source?: boolean }
type SavedAnchor = { key: string; offset: number; tail: boolean; code: Record<string, CodeState> }
const scrollAnchors = new Map<string, SavedAnchor>()

/** Offscreen rows keep only their small props; JSX is built once when the row is first rendered. Exported for its focused test. */
export type LazyRowNode = { materialize: () => ReactNode }
export const lazyRow = <P,>(build: (props: P) => ReactNode, props: P): LazyRowNode => {
  let node: ReactNode
  let built = false
  return { materialize: () => { if (!built) { node = build(props); built = true } return node } }
}
export const materializeRowNode = (node: ReactNode | LazyRowNode): ReactNode =>
  typeof node === 'object' && node !== null && 'materialize' in node ? (node as LazyRowNode).materialize() : node

function useTranscriptScrollbar(dark: boolean) {
  const [scrolling, setScrolling] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const showScrollbar = useCallback(() => {
    if (timer.current === undefined) setScrolling(true)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = undefined
      setScrolling(false)
    }, 300)
  }, [])
  // GPUIX raises the thumb's alpha on track hover and drag. Keep its hitbox
  // and theme color even at zero alpha so both work while idle.
  const scrollbarColor = dark
    ? `rgba(255, 255, 255, ${scrolling ? 0.22 : 0})`
    : `rgba(0, 0, 0, ${scrolling ? 0.24 : 0})`
  return { scrollbarColor, showScrollbar, scrolling }
}

export function Transcript({ onOpenMain, hasComposer }: { onOpenMain?: () => void; hasComposer?: boolean }) {
  const pane = usePaneAccess()
  const t = useTheme()
  const { scrollbarColor, showScrollbar, scrolling } = useTranscriptScrollbar(t.variant === 'dark')
  const renderer = useGpuixRequired()
  const threadId = useApp((s) => s.selectedId)
  const thread = useApp(s => s.open.thread)
  const pal = usePalForThread(threadId)
  const paced = usePacedBlocks()
  const sideFork = onOpenMain ? thread?.forked_from : null
  const { blocks, marker } = useMemo(() => sideHistory(paced, sideFork), [paced, sideFork])
  const loaded = useApp((s) => s.open.loaded)
  const syncing = useSyncingVisible(useApp((s) => (s.selectedId ? threadSyncKey(s.selectedId, 'generation' in s ? (s as { machineId?: string }).machineId : s.selectedMachineId) : null)))
  const hasEarlier = useApp((s) => s.open.nextBeforeSeq != null) && !marker
  const loadingEarlier = useApp((s) => !!s.open.loadingEarlier)
  const threadRunning = useApp((s) => s.open.thread?.status === 'running' || s.open.thread?.status === 'awaiting-approval')
  const earlierError = useEarlierError()
  const openAtLast = useOpenAtLastMessage()
  const openingGap = useApp((s) => s.open.openingGap ?? null)
  const diffVersion = useThreadDiffVersion(threadId)
  const threadMembers = useApp((s) => (s.open.thread?.id === threadId ? s.open.thread.members : undefined))
  const [filesStateRev, setFilesStateRev] = useState(0)
  const [aligning, setAligning] = useState(false)
  const groupTurns = useMemo(() => createTurnGrouper(), [threadId])
  const buildNavigation = useMemo(() => createTranscriptNavigation(), [threadId])
  const { turns, navigationItems } = useMemo(() => {
    const cached = projections.get(blocks)
    if (cached) return cached
    const turns = groupTurns(blocks)
    const projection = { turns, navigationItems: buildNavigation(turns as never) }
    projections.set(blocks, projection)
    return projection
  }, [blocks, groupTurns, buildNavigation])
  // "Where you left off" (`transcript/leftOff.ts`): read once as the thread opens, so the line stays put for the visit,
  // while the stored mark follows the newest turn on screen.
  const leftOffMark = useMemo(() => (threadId && !sideFork ? leftOffTurn(threadId) : null), [threadId, sideFork])
  const newest = turns.length ? turns[turns.length - 1]! : null
  const newestTurnId = newest?.turnId ?? null
  const newestSeq = newest ? turnLastSeq(newest) : undefined
  // Where the line goes is settled once, when the thread has loaded, so the turn being watched never jumps under it.
  const leftOffAnchor = useRef<{ threadId: string | null; turnId: string | null; at: number } | null>(null)
  if (loaded && leftOffAnchor.current?.threadId !== threadId) {
    const line = leftOffAfter(turns, leftOffMark, turnLastSeq)
    leftOffAnchor.current = { threadId, turnId: line?.turnId ?? null, at: line?.at ?? 0 }
  }
  const leftOffTurnId = leftOffAnchor.current?.threadId === threadId ? leftOffAnchor.current.turnId : null
  const leftOffAt = leftOffAnchor.current?.at ?? 0
  useEffect(() => {
    if (threadId && !sideFork && loaded && newestTurnId) rememberLeftOff(threadId, newestTurnId, newestSeq)
  }, [threadId, sideFork, loaded, newestTurnId, newestSeq])
  const rowStateScope = useMemo(() => new Map<string, unknown>(), [threadId])
  const list = useRef<PublicInstance>(null)
  const currentAnchorRef = useRef<() => readonly number[] | null>(() => (list.current ? listScrollTop(renderer, list.current.id) : null))
  const restoreFocus = useCallback((elementId: number) => {
    const node = list.current
    const anchor = currentAnchorRef.current()
    // GPUIX focusElement scrolls a row that is not fully visible to the nearest
    // edge. Restore the existing logical offset in the same update, before native
    // painting, so a partly hidden row (a tall image) never moves the reading
    // position and List's end sentinel survives while a real tail is following.
    renderer.focusElement?.(elementId)
    if (node && anchor) renderer.scrollToItem?.(node.id, anchor[0]!, anchor[1]!)
  }, [renderer])
  const turnNodes = useRef<TurnNodes>(new Map())
  const [jump, setJump] = useState<{ id: string } | null>(null)
  // The virtual list reports no element bounds (its rect is always null), so the
  // viewport size comes from the surface around it, which fills the same box.
  const [surfaceNode, setSurfaceNode] = useState<PublicInstance | null>(null)
  const [topNode, setTopNode] = useState<PublicInstance | null>(null)
  const [bottomNode, setBottomNode] = useState<PublicInstance | null>(null)
  const listRef = useCallback((node: PublicInstance | null) => { list.current = node }, [])
  const topRef = useCallback((node: PublicInstance | null) => setTopNode(node), [])
  const bottomRef = useCallback((node: PublicInstance | null) => setBottomNode(node), [])
  const surfaceRef = useCallback((node: PublicInstance | null) => setSurfaceNode(node), [])
  // The conversation is an F6 area: focus lands on the surface, and arrows /
  // Page keys / Home / End scroll the reading position while it holds focus.
  const surfaceLive = useRef({ surfaceNode, count: 0 })
  useEffect(() => registerFocusRegion('conversation', {
    focus: () => {
      if (getFocusedPaneId() !== pane.id || !surfaceLive.current.surfaceNode) return false
      renderer.focusElement?.(surfaceLive.current.surfaceNode.id)
      return true
    },
    visible: () => getFocusedPaneId() === pane.id,
  }), [pane.id, renderer])
  const activeRegion = useActiveRegion()
  const keyboardNav = useNav((s) => s.keyboardNav)
  const scrollByKey = (key: string) => {
    const node = list.current
    if (!node || !surfaceNode || renderer.getFocusedElementId?.() !== surfaceNode.id) return
    const anchor = currentAnchorRef.current()
    const at = anchor?.[0] ?? 0
    const last = Math.max(0, surfaceLive.current.count - 1)
    const step = key === 'down' ? 1 : key === 'up' ? -1 : key === 'pagedown' ? 8 : key === 'pageup' ? -8 : 0
    if (!step && key !== 'home' && key !== 'end') return
    showScrollbar()
    const target = key === 'home' ? 0 : key === 'end' ? last : Math.max(0, Math.min(last, at + step))
    renderer.scrollToItem?.(node.id, target)
  }
  const saved = useMemo(() => scrollAnchors.get(`${pane.id}:${threadId}`), [pane.id, threadId])
  const [atTail, setAtTail] = useState(saved?.tail ?? true)
  const tailRef = useRef(true)
  tailRef.current = atTail
  const [overflow, setOverflow] = useState(false)
  const [paneTop, setPaneTop] = useState(0)
  const [paneHeight, setPaneHeight] = useState(0)
  const workViewport = useMemo(() => ({ top: paneTop, bottom: paneTop + paneHeight }), [paneTop, paneHeight])
  const [paneWidth, setPaneWidth] = useState(0)
  const railFits = messageRailFits(usePaneCompact(), paneWidth, useMessageColumnWidth())
  const jumpStop = useRef<(() => void) | null>(null)
  useEffect(() => () => jumpStop.current?.(), [threadId])
  const hasTurns = turns.length > 0
  useEffect(() => {
    if (!loaded || !hasTurns || !surfaceNode) { setOverflow(false); return }
    const rects: Record<string, LayoutRect | null> = {}
    // A frozen outgoing page can share its pane id with the incoming transcript.
    // Observe these instances, never globally resolved test ids. Endpoint refs
    // also detach/rebind as the virtual list unmounts and restores its rows.
    const nodes = { viewport: surfaceNode, top: topNode, bottom: bottomNode }
    const stops = Object.entries(nodes).flatMap(([key, node]) => node ? [observeElementBounds(renderer, node.id, event => {
      rects[key] = event.rect
      const { viewport, top, bottom } = rects
      if (!viewport) return
      setPaneTop(viewport.y)
      setPaneHeight(viewport.height)
      setPaneWidth(viewport.width)
      if (hasEarlier || (top && bottom)) setOverflow(hasEarlier || bottom!.y + bottom!.height - top!.y > viewport.height + 1)
      // Neither endpoint is painted when restoring into the middle of a long list.
      else setOverflow(true)
    })] : [])
    return () => stops.forEach(stop => stop())
  }, [renderer, surfaceNode, topNode, bottomNode, threadId, loaded, hasTurns, hasEarlier])
  const initialCode = useMemo(() => saved?.code ?? {}, [threadId, saved])
  const [codeState, setCodeState] = useState<Record<string, CodeState>>(initialCode)
  const mathOn = useMathEnabled()
  const eventDensity = useEventDensity()
  const activeIdRef = useRef<string | null>(null)
  const activeListeners = useRef(new Set<() => void>())
  const setActiveId = useCallback((id: string | null) => {
    if (activeIdRef.current === id) return
    activeIdRef.current = id
    for (const listener of activeListeners.current) listener()
  }, [])
  const activeStore = useMemo(() => ({
    subscribe: (listener: () => void) => {
      activeListeners.current.add(listener)
      return () => { activeListeners.current.delete(listener) }
    },
    get: () => activeIdRef.current,
  }), [])
  // Bound previous/next-turn chords step prompt to prompt from anywhere in the thread view,
  // composer included; at either end the key passes through. The jump itself is the rail's.
  const turnJumpRef = useRef<(id: string) => void>(() => {})
  const railIdsRef = useRef<string[]>([])
  railIdsRef.current = useMemo(() => navigationItems.map(item => item.id), [navigationItems])
  useEffect(() => addWindowKeyHandler((event) => {
    if (pane.frozen || getFocusedPaneId() !== pane.id) return false
    for (const [id, direction] of [['previous-turn', -1], ['next-turn', 1]] as const) {
      const chord = commandChord(id)
      if (!chord || !chordMatches(chord, event)) continue
      const target = stepTurn(railIdsRef.current, activeIdRef.current, direction)
      if (!target) return false
      turnJumpRef.current(target)
      return true
    }
    return false
  }), [pane])
  const nearTop = useRef(false)
  // Reaching the top asks for one page. A page from inside a long turn adds
  // nothing to the screen, so it does not use up that intent while the reader
  // is still at the top; a page that shows a turn or prompt ends the chain.
  // A page that does show something can still leave the reader at the top: a delegating turn arrives collapsed, a line
  // or two tall, and the reader cannot scroll any higher to re-enter the top. So after it lays out, a reader still at
  // the top gets the next page too, up to `TOP_CHAIN` pages per visit to the top.
  const loadFromTop = useCallback(function next(chain = 0) {
    if (sideFork && sideHistory(pane.get().open.blocks, sideFork).marker) return
    const id = pane.get().selectedId
    void loadEarlier(pane.id).then(nothing => {
      const still = () => nearTop.current && !pane.frozen && pane.get().selectedId === id
      if (nothing) { if (still()) next(chain) }
      else if (chain + 1 < TOP_CHAIN) setTimeout(() => { if (still() && pane.get().open.nextBeforeSeq != null) next(chain + 1) }, 120)
    })
  }, [pane, sideFork])

  useEffect(() => {
    setCodeState(initialCode)
    setAtTail(saved?.tail ?? true)
    nearTop.current = false
  }, [initialCode, saved])
  // Scrolling up while already at the top reports no new visible range, so after a chain of pages ends with the reader
  // still there, that wheel is the intent for the next page.
  const wheelAtTop = useCallback((event: { deltaY?: number }) => {
    if ((event.deltaY ?? 0) <= 0 || !nearTop.current || pane.frozen || earlierError) return
    const open = pane.get().open
    if (open.nextBeforeSeq != null && !open.loadingEarlier) loadFromTop()
  }, [pane, earlierError, loadFromTop])
  // Consume one top-entry intent per page. Prepending or a retry must not
  // recursively download every older page without another reading gesture.

  // Every answer block/chunk is a direct virtual-list item. Expanding a 5k
  // line fence never mounts 5k native rows, nor adds a nested scroller.
  /** `event`: a wavy event line, for the density setting and the thread menu's jump list (`transcript/eventLines.ts`). */
  type RenderRow = FindRowInfo & {deferred?: number; key: string; turn: TurnGroup; node: React.ReactNode | LazyRowNode; estimate?: number; event?: { label: string; importance: EventImportance; at?: string }}
  type CodeSlice = [string, CodeState | undefined][]
  const EMPTY_CODE_SLICE: CodeSlice = []
  const sameCodeSlice = (slice: CodeSlice, next: Record<string, CodeState>) => {
    for (let i = 0; i < slice.length; i++) if (next[slice[i]![0]] !== slice[i]![1]) return false
    return true
  }
  const rowCache = useMemo(() => new Map<string, {turn: TurnGroup; date: string | null; isLast: boolean; lastOfTurn: boolean; running: boolean; codeSlice: CodeSlice; math: boolean; gap: string; diff: Diff | undefined; filesKey: string; rows: RenderRow[]}>(), [threadId])
  const keyOf = useMemo(() => keyTurns(new Map()), [threadId])
  const membersKey = threadMembers ? threadMembers.map((m) => `${m.path}:${m.included}:${m.missing ?? false}`).join('|') : ''
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (dateCache?.zone !== zone) dateCache = { zone, dates: createRowDates() }
  const dates = dateCache.dates
  const findSeq = useFind(session => session?.threadId === threadId ? session.target?.seq : undefined, pane.id)
  const pinJump = usePinJump(pane.id)
  const pinId = pinJump?.threadId === threadId ? pinJump.pin.message_id : undefined
  const [batch, setBatch] = useState<number | null>(null)
  // Jumps measure backwards from the destination. Prepare its neighbours
  // before that measurement so expanding a preceding slot cannot move it.
  const targets = useMemo(() => {
    const indices: number[] = []
    if (findSeq !== undefined) indices.push(turns.findIndex(turn => turnHolds(turn, findSeq)))
    if (pinId) indices.push(turns.findIndex(turn => turnHoldsPin(turn, pinId)))
    if (saved && !saved.tail) indices.push(turns.findIndex((turn, i) => {
      const key = turnKey(turn, i)
      return saved.key === key || saved.key.startsWith(key + ':')
    }))
    return indices.filter(index => index >= 0)
  }, [turns, saved, findSeq, pinId])
  const rows = useMemo(() => {
    const keep = new Set<string>()
    let previousDayKey = ''
    const next = turns.flatMap<RenderRow>((turn, i) => {
      const key = keyOf(turn, i)
      const at = turnTimestamp(turn)
      const dayKey = dates.timestamp(turn, at).day
      const startsDay = !!at && ((!hasEarlier && i === 0) || (i > 0 && dayKey !== previousDayKey))
      previousDayKey = dayKey
      const date = startsDay ? at : null, isLast = i === turns.length - 1, lastOfTurn = turns[i + 1]?.turnId !== turn.turnId
      // A resumed segment can lack an end marker after a newer turn takes over.
      const isPalOnlyTurn = !!turn.user?.pal_mentions?.length
        && !turn.continuation
        && turn.work.length === 0
        && turn.approvals.length === 0
        && !(turn.visuals?.length)
        && !(turn.pages?.length)
        && !(turn.apps?.length)
      const running = !isPalOnlyTurn && isLast && !turn.end && (threadRunning || (turn.running && !turn.continuation))
      // A distant turn occupies one keyed slot until overdraw reaches it.
      // Keep event lines and explicit jump/restore destinations addressable
      // even when the reader has never scrolled through the intervening turns.
      if (sparse && i < turns.length - TURN_BATCH && !running && !rowCache.has(key)
        && (batch === null || Math.abs(i - batch) > TURN_BATCH)
        && !targets.some(target => Math.abs(i - target) <= TURN_BATCH)
        && !turn.markers?.length && !turn.work.some(b => b.kind === 'idle_compaction' || b.kind === 'rotation' || isEventNotice(b))) {
        return { key, turn, main: true, deferred: i, estimate: 160, node: null }
      }
      const diff = !running && lastOfTurn && turn.end ? loadedTurnDiff(threadId, turn.turnId) : undefined
      const expanded = diff && diff.files.length > 0
        ? readRowState(pane.id, rowStateScope, turn.discarded ? `files-discarded:${turn.turnId}` : `files:${turn.turnId}`, !turn.discarded)
        : false
      const showAll = diff && diff.files.length > MAX_VISIBLE_CHANGED_FILES
        ? readRowState(pane.id, rowStateScope, `files-all:${turn.turnId}`, false)
        : false
      const filesKey = diff && diff.files.length > 0 ? `${expanded ? 1 : 0}:${showAll ? 1 : 0}:${membersKey}` : ''
      keep.add(key)
      const cached = rowCache.get(key)
      const gapKey = openingGap && openingGap.turn_id === turn.turnId ? `${openingGap.after_seq}:${openingGap.before_seq}:${openingGap.skipped_rows}:${loadingEarlier}` : ''
      if(cached && cached.turn === turn && cached.date === date && cached.isLast === isLast && cached.lastOfTurn === lastOfTurn && cached.running === running && cached.math === mathOn && cached.gap === gapKey && cached.diff === diff && cached.filesKey === filesKey && sameCodeSlice(cached.codeSlice, codeState)) return cached.rows
      // Koko's compaction of an idle thread is one notice row: no message, work or footer of its own.
      const idle = turn.work.find((block): block is Extract<typeof block, { kind: 'idle_compaction' }> => block.kind === 'idle_compaction')
      if (idle) {
        const rows: RenderRow[] = [{ key, turn, estimate: WAVE_ROW_ESTIMATE, event: { label: 'Compacted while idle', importance: 'always', at: idle.at }, node: <Row><IdleCompactionRow block={idle} /></Row> }]
        rowCache.set(key, { turn, date, isLast, lastOfTurn, running, codeSlice: EMPTY_CODE_SLICE, math: mathOn, gap: gapKey, diff, filesKey, rows })
        return rows
      }
      const result: RenderRow[] = [{ key, turn, main: true, estimate: (turn.user ? 52 : 0) + (turn.work.length ? 36 : 0) + (startsDay ? 44 : 0), node: lazyRow(buildTurnItem, { nodes: turnNodes.current, turn, threadId: threadId!, isLast: i === turns.length - 1, threadRunning: i === turns.length - 1 && threadRunning, dateAt: startsDay ? at : null }) }]
      let codeSlice: CodeSlice = EMPTY_CODE_SLICE
      const remember = () => { rowCache.set(key, {turn, date, isLast, lastOfTurn, running, codeSlice, math:mathOn, gap: gapKey, diff, filesKey, rows:result}); return result }
      // The skipped middle of a turn too long for the opening page (#532): a clear gap
      // between its starting message and the loaded tail, paging in on request.
      if (gapKey && openingGap) result.push({ key: `${key}:gap`, turn, estimate: 44, node: <Row><div testId="opening-gap" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 32, paddingTop: 8, paddingBottom: 8 }}>
        <Label color={muted(t)} truncate style={{ flexShrink: 1 }}>{`${openingGap.skipped_rows} earlier ${openingGap.skipped_rows === 1 ? 'row' : 'rows'} in this turn ${openingGap.skipped_rows === 1 ? "isn't" : "aren't"} loaded`}</Label>
        <div role="button" tabIndex={0} aria-label="Load the skipped part of this turn" onClick={() => void loadEarlier(pane.id)}
          onKeyDown={(e) => { const k = e.key?.toLowerCase(); if (k === 'enter' || k === 'space' || e.key === ' ') { e.preventDefault?.(); void loadEarlier(pane.id) } }}
          style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6, borderRadius: 6, backgroundColor: t.buttonSecondary, cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover } }}>
          <Label color={t.text} weight={500}>{loadingEarlier ? 'Loading…' : 'Load'}</Label>
        </div>
      </div></Row> })
      if (running) return remember()
      if (hasAnswerImages(turn)) result.push({ key: `${key}:images`, turn, estimate: galleryEstimate(turn.images.length), node: <Row><AnswerImages group={turn} threadId={threadId!} /></Row> })
      const answerText = turn.answer?.text ?? ''
      const answerSeq = turn.answer?.seq ?? -1
      const parts = markdownParts(answerText)
      // Where each piece sits in the answer's text, so find can tell which row holds a match (`find/jump.ts`).
      let cursor = 0
      const definitionsForAnswer = lazyDefinitions(answerText)
      const locate = (text: string, from: number) => { const at = text ? answerText.indexOf(text, from) : -1; return at < 0 ? from : at }
      for (let partIndex = 0; partIndex < parts.length; partIndex++) {
        const part = parts[partIndex]!
        const partKey = `${key}:answer:${part.key}`
        const chunks = part.kind === 'code' ? lineChunks(part.text) : textChunks(part.text)
        // Native Markdown owns spacing inside prose; separate virtual parts
        // share the desktop's collapsed margin at their boundary (`partGap`).
        if (partIndex > 0) result.push({ key: `${partKey}:before`, turn, estimate: partGap(parts[partIndex - 1]!, part), node: <div style={{ height: partGap(parts[partIndex - 1]!, part) }} /> })
        if (part.kind === 'image') {
          // A run of two or more consecutive images is one gallery strip (#173); a lone image (or a video, which
          // keeps its card) renders as before. Text and code parts break runs by not being images.
          const run = imageRunLength(parts, partIndex, p => p.kind === 'image' && galleryEligible(p.text))
          if (run >= 2) {
            const runParts = parts.slice(partIndex, partIndex + run)
            result.push({ key: `${partKey}:gallery`, turn, estimate: galleryEstimate(run), node: <Row><ImageGallery threadId={threadId!} images={runParts.map(p => ({ source: p.text, alt: p.alt ?? '', at: turn.answer?.at }))} /></Row> })
            partIndex += run - 1
          } else {
            // A Markdown image on its own line (`splitImages`): the image itself, or why it cannot show.
            // A linked local clip keeps its clickable filename (and file menu) above the player (#417).
            const definitions = part.link ? definitionsForAnswer() : undefined
            result.push({ key: partKey, turn, estimate: part.link ? 340 : 234, node: <Row>{part.link
              ? <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}><Prose text={part.link} definitions={definitions} linkedVideos={false} /><ThreadImage threadId={threadId!} source={part.text} alt={part.alt ?? ''} at={turn.answer?.at} poster={part.poster} isVideo={part.isVideo} isAudio={part.isAudio} /></div>
              : <ThreadImage threadId={threadId!} source={part.text} alt={part.alt ?? ''} at={turn.answer?.at} poster={part.poster} isVideo={part.isVideo} isAudio={part.isAudio} />}</Row> })
          }
        } else if (part.kind === 'code' && isMathLanguage(part.language) && mathOn) {
          // One row: the header (Preview/Source, copy) and the formula or its TeX source.
          const entry = codeState[partKey]
          if (codeSlice === EMPTY_CODE_SLICE) codeSlice = []
          codeSlice.push([partKey, entry])
          const state = entry ?? { expanded: false, wrap: false }
          result.push({ key: partKey, turn, node: <Row><MathBlock tex={part.text} source={part.text} showSource={!!state.source} onSource={source => setCodeState(value => ({ ...value, [partKey]: { ...state, source } }))} /></Row> })
        } else if (part.kind === 'code' && isSvgLanguage(part.language) && part.closed) {
          // One row: the header (Preview/Source, expand, copy) and the picture or its source. A fence
          // still streaming stays code below until its closing fence arrives (#338).
          const entry = codeState[partKey]
          if (codeSlice === EMPTY_CODE_SLICE) codeSlice = []
          codeSlice.push([partKey, entry])
          const state = entry ?? { expanded: false, wrap: false }
          result.push({ key: partKey, turn, node: <Row><SvgBlock code={part.text} source={!!state.source} onSource={source => setCodeState(value => ({ ...value, [partKey]: { ...state, source } }))} /></Row> })
        } else if (part.kind === 'code' && isMermaidLanguage(part.language) && part.closed) {
          // One row: the header (Preview/Source, expand, copy) and the diagram or its source. A fence still streaming stays raw until closed.
          const entry = codeState[partKey]
          if (codeSlice === EMPTY_CODE_SLICE) codeSlice = []
          codeSlice.push([partKey, entry])
          const state = entry ?? { expanded: false, wrap: false }
          result.push({ key: partKey, turn, node: <Row><MermaidBlock code={part.text} source={!!state.source} onSource={source => setCodeState(value => ({ ...value, [partKey]: { ...state, source } }))} /></Row> })
        } else if (part.kind === 'code' && isSuggestionLanguage(part.language) && part.closed) {
          const sug = parseSuggestionTag(part.language)
          result.push({ key: partKey, turn, node: <Row><SuggestionBlock code={part.text} {...(sug?.range ? { range: sug.range } : {})} /></Row> })
        } else if (part.kind === 'code') {
          // Desktop code starts unwrapped; horizontal scrolling preserves long lines.
          const entry = codeState[partKey]
          if (codeSlice === EMPTY_CODE_SLICE) codeSlice = []
          codeSlice.push([partKey, entry])
          const state = entry ?? { expanded: false, wrap: false }
          const update = (patch: Partial<typeof state>) => setCodeState(value => ({ ...value, [partKey]: { ...state, ...patch } }))
          const partStart = locate(part.text, cursor)
          cursor = partStart + part.text.length
          const diff = isDiffLanguage(part.language)
          const offsets = diff && state.expanded && !state.collapsed ? patchOffsets(chunks) : undefined
          const controls = { ...state, onWrap: () => update({ wrap: !state.wrap }), onExpand: chunks.length > 1 ? () => update({ expanded: !state.expanded }) : undefined }
          result.push({ key: partKey, turn, estimate: diff ? 40 : 27.2, answer: { start: partStart, end: cursor, partKey, code: true, header: true }, node: <Row>{diff
            ? <InlineDiffHeader {...controls} text={part.text} chunks={chunks} collapsed={!!state.collapsed} onCollapse={() => update({ collapsed: !state.collapsed })} />
            : <CodeHeader part={part} {...controls} runThreadId={runnableCode(part, chunks.length, state.expanded) ? threadId! : undefined} />}</Row> })
          if (diff && state.collapsed) continue
          let inPart = partStart
          const shown = visibleCodeChunks(part.text, chunks, state.expanded, state.wrap, diff)
          for (const [chunkIndex, chunk] of shown.entries()) {
            const start = locate(chunk, inPart)
            inPart = start + chunk.length
            result.push({ key: `${partKey}:${chunkIndex}`, turn, answer: { start, end: inPart, partKey, code: true }, node: <AnswerPiece seq={answerSeq} answer={answerText} start={start} text={chunk} code><CodeChunk start={offsets?.[chunkIndex]} text={chunk} language={part.language} wrap={state.wrap} first={chunkIndex === 0} last={state.expanded ? chunkIndex === shown.length - 1 : chunks.length === 1} /></AnswerPiece> })
          }
          if (!state.expanded && chunks.length > 1) {
            result.push({ key: `${partKey}:more`, turn, estimate: 33, node: <Row><CodeMore text={part.text} preview={chunks[0]!} onExpand={() => update({ expanded: true })} /></Row> })
          }
        } else {
          for (const [chunkIndex, chunk] of chunks.entries()) {
            // Pieces are whole blocks (`textChunks`); between them goes the margin those blocks have in one document.
            if (chunkIndex > 0) result.push({ key: `${partKey}:${chunkIndex}:before`, turn, estimate: chunkGap(chunks[chunkIndex - 1]!, chunk), node: <div style={{ height: chunkGap(chunks[chunkIndex - 1]!, chunk) }} /> })
            const start = locate(chunk, cursor)
            cursor = start + chunk.length
            result.push({ key: `${partKey}:${chunkIndex}`, turn, answer: { start, end: cursor, partKey }, node: lazyRow(buildAnswerPiece, { definitionsForAnswer, seq: answerSeq, answer: answerText, start, text: chunk }) })
          }
        }
      }
      const virtualizeFiles = !!diff && diff.files.length > MAX_VISIBLE_CHANGED_FILES && expanded && showAll
      if (virtualizeFiles && diff) {
        const toggleFilesExpanded = () => {
          const stateKey = turn.discarded ? `files-discarded:${turn.turnId}` : `files:${turn.turnId}`
          writeRowState(pane.id, rowStateScope, stateKey, !expanded)
          setFilesStateRev((n) => n + 1)
        }
        const toggleFilesShowAll = () => {
          writeRowState(pane.id, rowStateScope, `files-all:${turn.turnId}`, !showAll)
          setFilesStateRev((n) => n + 1)
        }
        const prepared = prepareEditedFiles(diff, threadMembers)
        if (hasTurnFooterPre(turn)) {
          result.push({ key: `${key}:footer:pre`, turn, estimate: 40, node: <Row><TurnFooterPre group={turn} threadId={threadId!} lastOfTurn={lastOfTurn} /></Row> })
        }
        result.push({
          key: `${key}:files:header`,
          turn,
          estimate: 56,
          node: (
            <Row>
              <EditedFilesHeader
                standalone
                diff={diff}
                prepared={prepared}
                threadId={threadId!}
                turnId={turn.turnId}
                canUndo={isLast && !turn.discarded && !turn.rewound}
                discarded={turn.discarded}
                expanded={expanded}
                onToggleExpanded={toggleFilesExpanded}
              />
            </Row>
          ),
        })
        for (let fi = 0; fi < prepared.files.length; fi++) {
          const f = prepared.files[fi]!
          const repo = prepared.repoByFile.get(f)
          const firstRepo = prepared.firstInRepo.has(f)
          if (firstRepo && repo) {
            result.push({
              key: `${key}:files:repo:${repo.repo.path}`,
              turn,
              estimate: 28,
              node: <Row><EditedFilesRepoRow framed name={repo.repo.name} first={fi === 0} /></Row>,
            })
          }
          result.push({
            key: `${key}:files:row:${f.path}`,
            turn,
            estimate: 44,
            node: (
              <Row>
                <EditedFileRow
                  framed
                  file={f}
                  threadId={threadId!}
                  turnId={turn.turnId}
                  diffRange={diffRangeFor(diff, f)}
                  first={fi === 0 || firstRepo}
                  discarded={turn.discarded}
                />
              </Row>
            ),
          })
        }
        result.push({
          key: `${key}:files:more`,
          turn,
          estimate: 40,
          node: (
            <Row>
              <EditedFilesMoreRow
                standalone
                threadId={threadId!}
                restCount={prepared.files.length - MAX_VISIBLE_CHANGED_FILES}
                showAll
                onToggleShowAll={toggleFilesShowAll}
              />
            </Row>
          ),
        })
        result.push({
          key: `${key}:footer`,
          turn,
          estimate: 35,
          node: <Row><TurnFooter hideEditedFiles group={turn} threadId={threadId!} isLast={isLast} lastOfTurn={lastOfTurn} /></Row>,
        })
      } else {
        const footerEstimate = diff && diff.files.length > 0
          ? (expanded
            ? 100 + Math.min(diff.files.length, MAX_VISIBLE_CHANGED_FILES) * 45 + (diff.files.length > MAX_VISIBLE_CHANGED_FILES ? 36 : 0)
            : 92)
          : 35
        result.push({
          key: `${key}:footer`,
          turn,
          estimate: footerEstimate,
          node: lazyRow(buildTurnFooter, { turn, threadId: threadId!, isLast, lastOfTurn, diff, expanded, showAll, paneId: pane.id, rowStateScope, setFilesStateRev }),
        })
      }
      // Context refreshes (Coordinator): each is its own row after the turn it followed, settling in place.
      for (const block of turn.work) if (block.kind === 'rotation') result.push({ key: `${key}:${block.id}`, turn, estimate: WAVE_ROW_ESTIMATE, event: { label: 'Context refreshed', importance: 'always', at: block.at }, node: <Row><RotationRow block={block} threadId={threadId!} /></Row> })
      // Event notices (account switches and waits, harness switches, background compactions), likewise one wavy row each
      // after the turn. Account lines also show here while the turn runs, as before; the others wait for it to settle.
      for (const block of turn.work) {
        if (!isEventNotice(block) || (running && !accountNotice(block.data))) continue
        // A harness compaction changes what the next turn runs with, like a harness switch; a background copy is incidental.
        const importance: EventImportance = accountNotice(block.data) ? 'always' : harnessSwitchNotice(block.data) || noticeCompaction(block) ? 'important' : 'minor'
        result.push({ key: `${key}:${block.id}`, turn, estimate: WAVE_ROW_ESTIMATE, event: { label: compactionEventLabel(block) ?? block.text, importance, at: block.at }, node: <Row><EventNoticeRow block={block} threadId={threadId!} /></Row> })
      }
      // `/clear`, model/effort, permission and branch changes, agent updates and the fork boundary: one wavy event line
      // each (two for a permission and branch change together), between this turn and the next.
      for (const block of turn.markers ?? []) {
        const marker = markerRow(block)
        result.push({ key: `${key}:${block.id}`, turn, estimate: WAVE_ROW_ESTIMATE * marker.lines, event: { label: marker.label, importance: marker.importance, at: block.at }, node: <Row>{marker.node}</Row> })
      }
      return remember()
    })
    for(const key of rowCache.keys()) if(!keep.has(key)) rowCache.delete(key)
    // Lines that depend on more than one turn, so they stay out of the per-turn cache: a rewind before the first turn it
    // took out, and a pause between two turns hours apart on the same day.
    const withSpans: RenderRow[] = []
    let prompts: Map<string, string> | undefined
    let previous: TurnGroup | null = null
    for (const row of next) {
      if (row.turn !== previous) {
        if (previous) {
          const at = turnTimestamp(row.turn)
          const label = dates.pause(row.turn, previous.end?.at ?? turnTimestamp(previous), at)
          if (label) withSpans.push({ key: `pause:${row.turn.turnId}`, turn: row.turn, estimate: WAVE_ROW_ESTIMATE, event: { label, importance: 'minor', at }, node: <Row><PauseRow label={label} at={at} /></Row> })
        }
        const revert = row.turn.reverted
        if (revert) {
          const from = turns.indexOf(row.turn)
          const removedTurns = turns.slice(Math.max(0, from)).filter(turn => turn.rewound)
          const count = revert.removedTurnIds?.length ?? removedTurns.length
          const labels = prompts ??= new Map(navigationItems.map(item => [item.id, item.label]))
          const removed = removedTurns.flatMap(turn => { const label = turn.user ? labels.get(turn.user.id) : undefined; return label ? [label] : [] })
          withSpans.push({ key: `rewind:${revert.id}`, turn: row.turn, estimate: WAVE_ROW_ESTIMATE, event: { label: rewindLabel(count, revert.filesRestored), importance: 'important', at: revert.at }, node: <Row><RewindRow block={revert} count={count} removed={removed} /></Row> })
        }
        previous = row.turn
      }
      withSpans.push(row)
    }
    // The line under the last turn seen before this visit, after that turn's own event rows.
    if (leftOffTurnId && turns.at(-1)?.turnId !== leftOffTurnId) {
      let at = withSpans.length - 1
      while (at >= 0 && withSpans[at]!.turn.turnId !== leftOffTurnId) at--
      if (at >= 0) withSpans.splice(at + 1, 0, { key: `left-off:${leftOffTurnId}`, turn: withSpans[at]!.turn, estimate: WAVE_ROW_ESTIMATE, event: { label: 'Where you left off', importance: 'important' }, node: <Row><LeftOffRow at={leftOffAt} /></Row> })
    }
    return eventDensity === 'all' ? withSpans : withSpans.filter(row => !row.event || eventShown(eventDensity, row.event.importance))
  }, [batch, targets, dates, turns, hasEarlier, threadId, threadRunning, codeState, mathOn, rowCache, openingGap, loadingEarlier, diffVersion, filesStateRev, membersKey, pane.id, rowStateScope, leftOffTurnId, leftOffAt, navigationItems, eventDensity])
  // A top spacer is present even without earlier history.
  const lead = 1
  const count = lead + rows.length + 1
  surfaceLive.current = { surfaceNode, count }
  const now = Date.now()
  const rowKeys = useMemo(() => rows.map(row => row.key), [rows])
  const estimates = useMemo(() => rows.map(row => row.estimate ?? 160), [rows])
  const readIndex = useRef(0)
  const initialKey = saved && !saved.tail ? saved.key : rowKeys.at(-1)
  const mountWindow = useTranscriptWindow(rowKeys, list, paneHeight, threadId, paneWidth, estimates, index => { readIndex.current = index; setActiveId(rows[index]?.turn.user?.id ?? null) }, sparse ? initialKey : undefined)
  currentAnchorRef.current = mountWindow.currentAnchor
  // Find in thread (#297): the first jump goes forward from the row the reader is on.
  const readRows = useRef(rows)
  readRows.current = rows
  useEffect(() => {
    if (pane.frozen) return
    setFindReadingPosition(pane.id, () => {
      const turn = readRows.current[readIndex.current]?.turn
      return turn ? (turn.user?.seq ?? turn.work[0]?.seq ?? turn.answer?.seq ?? null) : null
    })
    return () => setFindReadingPosition(pane.id, null)
  }, [pane])
  // Reuse the element itself for unchanged slots. Memoizing the component alone
  // still allocates and compares thousands of fresh element/props objects on a
  // live-tail update or a mount-window boundary.
  const slotCache = useMemo(() => new Map<string, {mounted:boolean; height:number; node:React.ReactNode; element:React.ReactNode}>(), [threadId])
  useEffect(() => {
    const valid = new Set(rowKeys)
    for(const key of slotCache.keys()) if(!valid.has(key)) slotCache.delete(key)
  }, [rowKeys, slotCache])
  const logicalKeys = useMemo(() => ['__top', ...rowKeys, '__bottom'], [rowKeys])
  // The mounted footer measures panel-height changes directly; keep that motion
  // from resending every historical estimate through the native bridge.
  const logicalEstimates = useMemo(() => [hasEarlier ? 48 : 16, ...estimates, OVERLAY_FALLBACK + OVERLAY_GAP], [estimates, hasEarlier])
  const nativeWindow = useSparseList(logicalKeys, logicalEstimates, `${threadId}:${paneWidth}:${t.variant}`)
  // Only fresh and live rows need a lease outside the reading window. Avoid
  // a Map of every turn and an empty array per historical row on each delta.
  const pinnedCandidates = useMemo(() => {
    const pins: { index: number; live: boolean; until: number }[] = []
    const last = turns.at(-1)
    const at = Date.now()
    let previous: TurnGroup | undefined
    let until = 0
    for (let index = 0; index < rows.length; index++) {
      const turn = rows[index]!.turn
      if (previous !== turn) {
        until = dates.timestamp(turn, turnTimestamp(turn)).ms + 3000
        previous = turn
      }
      const live = turn === last && (turn.running || threadRunning)
      if (live || (until > at && until < at + 6000)) pins.push({ index: index + 1, live, until })
    }
    return pins
  }, [rows, threadRunning, turns, dates])
  const pinnedRows = pinnedCandidates.filter(pin => pin.live || pin.until > now).map(pin => pin.index)
  const windowIndices = sparse ? sparseIndices(mountWindow.range.start + 1, mountWindow.range.end + 1, count,
    [0, count - 1, ...pinnedRows, ...[...nativeWindow.retained, ...mountWindow.pinned].flatMap(key => { const index = nativeWindow.indices.get(key); return index === undefined ? [] : [index] })]) : undefined
  // Expand a neighbourhood at a time. A rail jump can put two disjoint
  // ranges in the window, so never expand the gap between them.
  useLayoutEffect(() => {
    if (!windowIndices) return
    for (const item of windowIndices) {
      const index = rows[item - lead]?.deferred
      if (index === undefined) continue
      setBatch(index)
      break
    }
  }, [rows, windowIndices])
  const cacheSlots = process.env.KOKO_TRANSCRIPT_SLOT_CACHE !== '0'
  const windowed = process.env.KOKO_TRANSCRIPT_WINDOW !== '0'
  const pinnedSlots = !sparse && windowed ? new Set(pinnedRows) : null
  useEffect(() => {
    if (!windowIndices) return
    const active = new Set(windowIndices.flatMap(index => logicalKeys[index] ? [logicalKeys[index]!] : []))
    for (const key of slotCache.keys()) if (!active.has(key)) slotCache.delete(key)
  }, [sparse, mountWindow.range.start, mountWindow.range.end, mountWindow.pinned, nativeWindow.retained, rowKeys])
  const restored = useRef<string | null>(null)
  const snapshot = useRef({ threadId, rowKeys, atTail, codeState })
  snapshot.current = { threadId, rowKeys, atTail, codeState }
  useEffect(() => subscribe(() => {
    const old = snapshot.current
    if (!old.threadId || pane.get().selectedId === old.threadId || !list.current) return
    const anchor = currentAnchorRef.current()
    if (!anchor || !old.rowKeys.length) return
    scrollAnchors.delete(`${pane.id}:${old.threadId}`)
    scrollAnchors.set(`${pane.id}:${old.threadId}`, { key: old.rowKeys[Math.max(0, anchor[0]! - 1)] ?? old.rowKeys[0]!, offset: anchor[1]!, tail: old.atTail, code: old.codeState })
    if (scrollAnchors.size > 100) scrollAnchors.delete(scrollAnchors.keys().next().value!)
    restored.current = null
  }), [renderer, pane])
  useLayoutEffect(() => {
    const node = list.current
    return () => {
      const current = snapshot.current
      if (pane.frozen || !node || !current.threadId || !current.rowKeys.length) return
      const anchor = currentAnchorRef.current()
      if (anchor) scrollAnchors.set(`${pane.id}:${current.threadId}`, { key: current.rowKeys[Math.max(0, anchor[0]! - 1)] ?? current.rowKeys[0]!, offset: anchor[1]!, tail: current.atTail, code: current.codeState })
    }
  }, [renderer, pane, loaded])
  const notificationOpen = useRef<{ threadId: string; value: boolean } | null>(null)
  const anchorPages = useRef(0)
  const alignUserScrolled = useRef(false)
  useEffect(() => { anchorPages.current = 0; alignUserScrolled.current = false }, [threadId])
  // Never hide the transcript for long: if alignment cannot decide, show the tail.
  useEffect(() => {
    if (!aligning) return
    const timer = setTimeout(() => { if (threadId) restored.current = threadId; setAligning(false) }, 1500)
    return () => clearTimeout(timer)
  }, [aligning, threadId])
  useLayoutEffect(() => {
    if (!threadId || !loaded || !list.current || restored.current === threadId) return
    if (saved && !saved.tail) {
      // followTail owns the first paint of a newly created native list.
      // Restore only once that list has a viewport, or it can overwrite
      // the saved position with the tail during its initial layout.
      if (!paneHeight || codeState !== saved.code) return
      const index = rowKeys.indexOf(saved.key)
      if (!pane.frozen && index < 0 && hasEarlier && !loadingEarlier && !earlierError) { void loadEarlier(pane.id); return }
      restored.current = threadId
      setAligning(false)
      mountWindow.reveal(Math.max(0, index))
      renderer.scrollToItem?.(list.current.id, Math.max(0, index) + 1, saved.offset)
      setAtTail(false)
      setActiveId(rows[Math.max(0, index)]?.turn.user?.id ?? null)
      return
    }
    // No scrolled-up place to restore: the opt-in setting (#532) may anchor on
    // the reader's last message. Notification opens land at the tail as today.
    if (notificationOpen.current?.threadId !== threadId)
      notificationOpen.current = { threadId, value: takeNotificationOpen(threadId) }
    if (!openAtLast || notificationOpen.current.value || alignUserScrolled.current) { restored.current = threadId; setAligning(false); return }
    let index = -1
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.main && rows[i]!.turn.user) { index = i; break }
    if (index < 0 && hasEarlier && !earlierError && anchorPages.current < 8) {
      // The last message itself is still in unloaded history: page it in hidden.
      setAligning(true)
      if (!loadingEarlier && !pane.frozen) { anchorPages.current++; void loadEarlier(pane.id) }
      return
    }
    if (index < 0) { restored.current = threadId; setAligning(false); return }
    if (!paneHeight) { setAligning(true); return }
    const replyHeight = rows.slice(index).reduce((sum, row) => sum + mountWindow.height(row.key, row.estimate), 0) + OVERLAY_GAP
    const decision = openAnchor({ enabled: true, restored: false, replyHeight, viewportHeight: paneHeight })
    restored.current = threadId
    setAligning(false)
    if (decision !== 'last-message') return
    mountWindow.reveal(index)
    renderer.scrollToItem?.(list.current.id, index + 1, 0)
    setAtTail(false)
    setActiveId(rows[index]!.turn.user?.id ?? null)
  }, [threadId, loaded, rowKeys, codeState, hasEarlier, loadingEarlier, earlierError, renderer, openAtLast, paneHeight])

  // Keep the reader's place when an older page is inserted above: read the list's
  // anchor before the commit, then shift it by the number of new turns.
  const firstKey = rowKeys[0] ?? ''
  const previous = useRef<{ threadId: string | null; firstKey: string; keys: string[]; lead: number } | null>(null)
  const pendingAnchor = useRef<{ index: number; offset: number } | null>(null)
  if (previous.current?.threadId === threadId && previous.current.firstKey && previous.current.firstKey !== firstKey && list.current) {
    const shift = rowKeys.indexOf(previous.current!.firstKey)
    const anchor = currentAnchorRef.current()
    if (shift > 0 && anchor) pendingAnchor.current = { index: anchor[0]! - previous.current.lead + lead + shift, offset: anchor[1]! }
  }
  previous.current = { threadId, firstKey, keys: rowKeys, lead }
  useLayoutEffect(() => {
    const anchor = pendingAnchor.current
    if (!anchor || !list.current) return
    pendingAnchor.current = null
    renderer.scrollToItem?.(list.current.id, anchor.index, anchor.offset)
  }, [firstKey, renderer])

  const find = useFindJump({
    pane, threadId, rows, rowKeys, lead, count, list, surface: surfaceNode, renderer, mountWindow, currentAnchor: mountWindow.currentAnchor, atTail, setAtTail,
    expandCode: (partKey) => setCodeState((value) => ({ ...value, [partKey]: { ...(value[partKey] ?? { expanded: false, wrap: false }), expanded: true, collapsed: false } })),
    rowHeight: (item) => { const row = rows[item - lead]; return row ? mountWindow.height(row.key, row.estimate) : item < lead ? (hasEarlier ? 48 : 16) : 0 },
  })
  usePinJumpLanding({ jump: loaded ? pinJump : null, pane, threadId, rows, lead, list, renderer, mountWindow, setAtTail, paneHeight })
  // The event lines this pane shows, for the thread menu's jump list; a jump from it lands the row a third down.
  useEffect(() => {
    if (pane.frozen) return
    publishEvents(pane.id, threadId, rows.flatMap(row => row.event ? [{ key: row.key, label: row.event.label, ...(row.event.at ? { at: row.event.at } : {}) }] : []))
  }, [rows, threadId, pane])
  useEffect(() => () => { if (!pane.frozen) publishEvents(pane.id, null, []) }, [pane])
  const rowJump = useRowJump(pane.id)
  const rowJumped = useRef(0)
  useEffect(() => {
    if (!rowJump || rowJump.threadId !== threadId || pane.frozen || rowJumped.current === rowJump.generation || !list.current) return
    const index = rows.findIndex(row => row.key === rowJump.key)
    if (index < 0) return
    const nearby = rows.slice(Math.max(0, index - TURN_BATCH), index + TURN_BATCH).find(row => row.deferred !== undefined)
    if (nearby?.deferred !== undefined) { setBatch(nearby.deferred); return }
    rowJumped.current = rowJump.generation
    setAtTail(false)
    mountWindow.reveal(index)
    let [item, offset] = [index + lead, -Math.round(paneHeight / 3)]
    while (offset < 0 && item > 0) { item--; const row = rows[item - lead]; offset += row ? mountWindow.height(row.key, row.estimate) : item < lead ? (hasEarlier ? 48 : 16) : 0 }
    renderer.scrollToItem?.(list.current.id, item, Math.max(0, offset))
  }, [rowJump?.generation, threadId, rows])
  // "↑ 3 new since you left": until the reader reaches the line or takes the jump.
  const leftOffKey = leftOffTurnId ? `left-off:${leftOffTurnId}` : null
  const leftOffIndex = leftOffKey ? rows.findIndex(row => row.key === leftOffKey) : -1
  const [leftOffSeen, setLeftOffSeen] = useState<string | null>(null)
  const leftOffNear = leftOffIndex >= 0 && leftOffIndex >= mountWindow.range.start && leftOffIndex < mountWindow.range.end
  useEffect(() => { if (leftOffNear && leftOffKey) setLeftOffSeen(leftOffKey) }, [leftOffNear, leftOffKey])
  const leftOffNewer = leftOffTurnId ? turns.length - 1 - turns.findIndex(turn => turn.turnId === leftOffTurnId) : 0
  const showLeftOffPill = !!threadId && !pane.frozen && leftOffIndex >= 0 && leftOffSeen !== leftOffKey && !leftOffNear && leftOffNewer > 0
  const washKey = useFind((session) => (session && session.threadId === threadId ? findWash(session)?.query ?? '' : ''), pane.id)
  const surfaceWash = useMemo(() => (washKey ? { query: washKey } : null), [washKey])

  // A message the reader just sent brings the tail back into view (`followKey`).
  const latestUser = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) if (turns[i]!.user) return turns[i]!.user!.id
    return null
  }, [turns])
  const seenUser = useRef(latestUser)
  const seenThread = useRef(threadId)
  useEffect(() => {
    // Another thread: its newest message is not "just sent".
    if (seenThread.current !== threadId) {
      seenThread.current = threadId
      seenUser.current = latestUser
      return
    }
    if (seenUser.current === latestUser) return
    const fresh = seenUser.current !== null
    seenUser.current = latestUser
    if (fresh && list.current) {
      // With the setting on, sending moves the anchor to the new message (#532).
      let index = -1
      if (openAtLast) for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.main && rows[i]!.turn.user?.id === latestUser) { index = i; break }
      if (index >= 0) {
        mountWindow.reveal(index)
        renderer.scrollToItem?.(list.current.id, index + 1, 0)
        setAtTail(false)
      } else {
        mountWindow.reveal(rows.length)
        renderer.scrollToItem?.(list.current.id, count)
        setAtTail(true)
      }
      setActiveId(turns.at(-1)?.user?.id ?? null)
    }
  }, [latestUser, count, renderer, threadId, openAtLast])

  // The destination body now mounts asynchronously. Bind observers after that
  // commit, by instance id (split/frozen panes may repeat message test ids).
  useEffect(() => {
    if(!jump || !list.current) return
    const { id } = jump, nodes = turnNodes.current.get(id)
    if(!nodes?.row || !nodes.user) return
    const target = list.current.id
    const rects: Record<string, LayoutRect | null> = {}
    // `scrollToItem` redraws at once and that reports new bounds: place from a deferred call, at most
    // three times, and stop once the offset stops changing, or the observer would chase its own scroll.
    let placed: number | null = null
    let attempts = 0
    let queued: ReturnType<typeof setTimeout> | undefined
    const place = () => {
      if (!paneHeight || attempts >= 3 || queued) return
      queued = setTimeout(() => {
        queued = undefined
        // Bounds arrive one host at a time. Read both after the batch,
        // never capture one fresh rect with the other host's old position.
        const { row, user } = rects
        if (!row || !user) return
        const bubble = user.height - 16
        const offset = Math.round(user.y - row.y - (paneHeight - bubble) / 2)
        if (offset === placed) return
        placed = offset
        attempts++
        const index = readRows.current.findIndex(row => row.turn.user?.id === id)
        if (index >= 0) renderer.scrollToItem?.(target, index + lead, offset)
      }, 0)
    }
    const stops = (['row', 'user'] as const).map(key => observeElementBounds(renderer, nodes[key]!.id, event => { rects[key] = event.rect; place() }))
    const timer = setTimeout(() => stop(), 1500)
    const stop = () => { clearTimeout(timer); clearTimeout(queued); stops.forEach(s => s()); jumpStop.current = null }
    jumpStop.current = stop
    return stop
  }, [jump, renderer, paneHeight])

  // `count` is gpui's at-end sentinel: the list's last pixel, not the last item's top.
  const scrollToBottom = useCallback(() => {
    if (!list.current) return
    mountWindow.reveal(readRows.current.length)
    showScrollbar()
    renderer.scrollToItem?.(list.current.id, surfaceLive.current.count)
    // A programmatic jump reports no new visible range, so update both states here.
    setAtTail(true)
    setActiveId(turns.at(-1)?.user?.id ?? null)
  }, [mountWindow, renderer, setActiveId, showScrollbar, turns])
  const pendingRail = useRef<string | null>(null)
  const onJumpRail = useCallback((id: string) => {
    const index = readRows.current.findIndex(row => row.turn.user?.id === id)
    if (index < 0 || !list.current) return
    const deferred = readRows.current[index]!.deferred
    if (deferred !== undefined) {
      pendingRail.current = id
      setBatch(deferred)
      return
    }
    setAtTail(false)
    setActiveId(id)
    // The desktop brings the prompt to the middle of the viewport (`navigationModel.scrollToItem`).
    // Mount the turn first, then place it from its measured row and bubble, whatever is scrolled now.
    jumpStop.current?.()
    const target = list.current.id
    mountWindow.reveal(index)
    showScrollbar()
    renderer.scrollToItem?.(target, index + lead, 0)
    setJump({ id })
  }, [mountWindow, renderer, setActiveId, showScrollbar])
  turnJumpRef.current = onJumpRail
  useLayoutEffect(() => {
    const id = pendingRail.current
    if (!id) return
    pendingRail.current = null
    turnJumpRef.current(id)
  }, [rows])

  if (!loaded || syncing)
    return (
      <div testId="transcript-loading" style={{ display: 'flex', flexGrow: 1, justifyContent: 'center' }}>
        {/* The loader is the delayed sync state (`transcript/warm.ts`): only after 400 ms without anything to draw, then
            at least 400 ms, so a quick load never flashes it and a cached copy never shows it. */}
        {syncing && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: REDUCED_MOTION ? 0 : 0.2, ease: 'easeOut' }} style={{ display: 'flex', justifyContent: 'center', width: '100%' }}>
            <ConversationLoading />
          </motion.div>
        )}
      </div>
    )

  const showHeartbeat = !!pal && !!hasComposer && thread?.status === 'idle' && !!threadId && hasExplicitPalModel(pal.profile.capabilities.model)

  if (turns.length === 0 && !marker) {
    if (pal) return <PalEmptyHero key={pal.id} pal={pal} hasComposer={hasComposer} />
    return (
      <div testId="transcript-empty" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, alignItems: 'center', paddingTop: 16 }}>
        {thread?.subagent && <div style={{ width: '100%', maxWidth: 750, paddingLeft: 24, paddingRight: 24 }}><SubagentDivider thread={thread} /></div>}
        <Label color={muted(t, 0.3)}>{thread?.subagent ? 'Waiting for the first message.' : 'Send a message to start the conversation.'}</Label>
      </div>
    )
  }

  return (
    <WorkViewport.Provider value={workViewport}><TranscriptScrolling.Provider value={scrolling}><TranscriptTail.Provider value={tailRef}><TranscriptFocusRestoration.Provider value={restoreFocus}><TranscriptRowStateScope.Provider value={rowStateScope}><SparseRetention.Provider value={nativeWindow.context}><div ref={surfaceRef} testId="transcript-surface" tabIndex={0} highlight={surfaceWash} onMouseDown={() => noteRegionFocus('conversation')} onFocus={() => noteRegionFocus('conversation')} onKeyDown={(event: { key?: string }) => { if (event.key) scrollByKey(event.key) }}
      onScroll={(event: { deltaY?: number }) => {
        if (event.deltaY) {
          noteEditedFilesScroll()
          alignUserScrolled.current = true
          showScrollbar()
          find.noteScroll()
        }
        wheelAtTop(event)
      }}
      style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, position: 'relative', ...(activeRegion === 'conversation' && keyboardNav ? { boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1, color: t.v('--ring'), inset: true }] } : {}) }}>
      <div edgeFade={hasComposer ? composerFade : undefined} style={{ opacity: aligning ? 0 : 1, display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
      <virtual-list
        {...TRANSCRIPT_SCROLL_LAYOUT}
        {...(sparse ? { estimatedItemHeight: 160, itemCount: count, windowStart: windowIndices?.[0] ?? 0, windowIndices, ...nativeWindow.props } : { estimatedItemHeight: 160 })}
        ref={listRef}
        testId="transcript"
        alignment="top"
        followTail
        overdraw={Number(process.env.KOKO_OVERDRAW ?? 512)}
        style={{
          flexGrow: 1,
          minHeight: 0,
          scrollbarColor,
          scrollbarWidth: 6,
        }}
        onVisibleRange={(event) => {
          const start = event.startIndex ?? 0
          const end = event.endIndex ?? count
          mountWindow.onRange(Math.max(0, start - lead), Math.min(rows.length, end - lead))
          // The reader's place: the first or last prompt at either end, else the row mid-screen (`MessageScroller.activeId`).
          const tail = end >= count
          // Native can deliver the initial tail and the restored range in
          // one batch. Comparing with the render's old state loses the latter.
          setAtTail(tail)
          // Prefetch while the first turns are on screen (`useEarlierHistory`).
          const top = start <= lead + 1
          if (!pane.frozen && top && !nearTop.current && !earlierError && pane.get().open.nextBeforeSeq != null && !pane.get().open.loadingEarlier) loadFromTop()
          nearTop.current = top
        }}
      >
        {[
          ...(hasEarlier
            ? [
                <Row key="__earlier">
                  <div testId="earlier-status" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 32, paddingTop: pal ? 124 : 8, paddingBottom: 8 }}>
                    {earlierError ? (
                      <>
                        <Label color={muted(t)} truncate style={{ flexShrink: 1 }}>{earlierError}</Label>
                        <div
                          role="button"
                          tabIndex={0}
                          aria-label="Retry loading earlier messages"
                          onClick={() => void loadEarlier(pane.id)}
                          onKeyDown={(e) => {
                            const k = e.key?.toLowerCase()
                            if (k === 'enter' || k === 'space' || e.key === ' ') {
                              e.preventDefault?.()
                              void loadEarlier(pane.id)
                            }
                          }}
                          style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6, borderRadius: 6, backgroundColor: t.buttonSecondary, cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover } }}
                        >
                          <Label color={t.text} weight={500}>Retry</Label>
                        </div>
                      </>
                    ) : (
                      loadingEarlier ? <Working size={14} color={muted(t)} label="Loading earlier messages" /> : <Label color={muted(t)}>Scroll up for earlier messages</Label>
                    )}
                  </div>
                  <QuotedFromRow />
                </Row>,
              ]
            : [
                <div key="__top" style={{ display: 'flex', flexDirection: 'column' }}>
                  <div ref={topRef} testId={`transcript-top:${pane.id}`} style={{ height: pal ? 124 : 16 }} />
                  {marker ? <Row><ForkedRow block={marker} onOpenMain={onOpenMain} /></Row> : <QuotedFromRow />}
                </div>,
              ]),
          ...(windowIndices ? windowIndices.filter(i => i > 0 && i < count - 1).map(i => i - 1) : rows.map((_,i) => i)).map(index => {
            const row = rows[index]!
            const height = mountWindow.height(row.key, row.estimate)
            const mounted = row.deferred === undefined && (sparse || !windowed || pinnedSlots?.has(index + 1) || mountWindow.pinned.has(row.key) || (index >= mountWindow.range.start && index < mountWindow.range.end))
            const node = materializeRowNode(row.node)
            const cached = cacheSlots ? slotCache.get(row.key) : undefined
            // Only an unmounted placeholder uses the measured height.
            if(cached?.mounted === mounted && (mounted || cached.height === height) && cached.node === node) return cached.element
            const element = <TranscriptSlot key={row.key} rowKey={row.key} height={height} mounted={mounted} measure={mountWindow.measure} sync={mountWindow.sync}>{node}</TranscriptSlot>
            if(cacheSlots) slotCache.set(row.key, {mounted, height, node, element})
            return element
          }),
          <div key="__bottom" style={{ display: 'flex', flexDirection: 'column' }}>
            {showHeartbeat && <Row><HeartbeatCard pal={pal} threadId={threadId} /></Row>}
            <BottomSpace nodeRef={bottomRef} testId={`transcript-bottom:${pane.id}`} />
          </div>,
        ]}
      </virtual-list>
      </div>
      {/* A Pal chat keeps growing and the rail only knows loaded prompts, so it stays off there. Find covers the whole history. */}
      {!pal && overflow && railFits && <OverlayRail items={navigationItems} activeStore={activeStore} height={paneHeight} onJump={onJumpRail} />}
      <OverlayScrollButton visible={!atTail} onClick={scrollToBottom} />
      <LeftOffPill visible={showLeftOffPill} newer={leftOffNewer} onClick={() => { if (threadId && leftOffKey) { setLeftOffSeen(leftOffKey); requestRowJump(pane.id, threadId, leftOffKey) } }} />
      {find.open && !pane.frozen && <FindBar />}
      {threadId && !pane.frozen && <QuoteToolbar paneId={pane.id} threadId={threadId} paneWidth={paneWidth} />}
      {threadId && !pane.frozen && <MessageMenu paneId={pane.id} threadId={threadId} />}
    </div></SparseRetention.Provider></TranscriptRowStateScope.Provider></TranscriptFocusRestoration.Provider></TranscriptTail.Provider></TranscriptScrolling.Provider></WorkViewport.Provider>
  )
}

// The overlay's height changes whenever the composer grows a line. Only these small pieces subscribe to it, so typing
// re-renders them and not the whole transcript.
/** Whatever floats at the bottom (composer, the panels stacked on it, or a blocking question alone) as the app lays it out. */
const useOverlay = () => useComposerOverlayHeight() || OVERLAY_FALLBACK
export const useTranscriptBottomSpace = () => useOverlay() + OVERLAY_GAP
function BottomSpace({ nodeRef, testId }: { nodeRef: (node: PublicInstance | null) => void; testId: string }) {
  return <div ref={nodeRef} testId={testId} style={{ height: useTranscriptBottomSpace() }} />
}
function OverlayRail({ activeStore, ...props }: Omit<ComponentProps<typeof MessageRail>, 'bottomInset' | 'active'> & { activeStore: { subscribe: (listener: () => void) => () => void; get: () => string | null } }) {
  const active = useSyncExternalStore(activeStore.subscribe, activeStore.get)
  return <MessageRail {...props} active={active} bottomInset={useOverlay()} />
}
const OverlayScrollButton = memo(function OverlayScrollButton({ visible, onClick }: { visible: boolean; onClick: () => void }) {
  return <ScrollToBottom visible={visible} bottom={useOverlay() + 24} onClick={onClick} />
})

/** The centred chat column (`ROW`: 736px, no inset of its own). `highlight` and `markRef`: the active find match is in it. */
function Row({ children, highlight, markRef, onMouseUp, onMouseDown, onAuxClick }: { children: React.ReactNode; highlight?: FindHighlight; markRef?: (node: PublicInstance | null) => void; onMouseUp?: (event: { x?: number; y?: number; button?: number }) => void; onMouseDown?: (event: { button?: number; isRightClick?: boolean }) => void; onAuxClick?: (event: { button?: number; isRightClick?: boolean; x?: number; y?: number }) => void }) {
  const gutter = usePaneCompact() ? 20 : GUTTER
  const column = useMessageColumnWidth()
  return (
    <div style={{ display: 'flex', justifyContent: 'center', width: '100%', paddingLeft: gutter, paddingRight: gutter }}>
      <div ref={markRef} highlight={highlight} onMouseUp={onMouseUp} onMouseDown={onMouseDown} onAuxClick={onAuxClick} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, width: '100%', minWidth: 0, maxWidth: column }}>{children}</div>
    </div>
  )
}

/** The quiet source line on a chat started from a selection (#290): where it came from, and a way back. */
function QuotedFromRow() {
  const t = useTheme()
  const pane = usePaneAccess()
  const quotedFrom = useApp((s) => s.open.thread?.quoted_from ?? null)
  const sourceTitle = useApp((s) => (quotedFrom ? s.threads.find((thread) => thread.id === quotedFrom.thread_id)?.title : undefined))
  if (!quotedFrom) return null
  return (
    <Row>
      <div testId="quoted-from" style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 10, paddingBottom: 2 }}>
        <Icon source={T.quote} size={12} color={muted(t)} />
        <Label color={muted(t)} size={12} truncate style={{ flexShrink: 1 }}>
          {`Started from a selection in ${sourceTitle ? `“${sourceTitle}”` : 'another chat'}`}
        </Label>
        <div
          testId="quoted-from-open"
          role="link"
          tabIndex={0}
          aria-label="Open quoted source thread"
          onClick={() => void selectPaneThread(pane.id, quotedFrom.thread_id)}
          onKeyDown={(e) => {
            const k = e.key?.toLowerCase()
            if (k === 'enter' || k === 'space' || e.key === ' ') {
              e.preventDefault?.()
              void selectPaneThread(pane.id, quotedFrom.thread_id)
            }
          }}
          style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, borderRadius: 6, cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover } }}
        >
          <Label color={t.text} size={12} weight={500}>Open</Label>
        </div>
      </div>
    </Row>
  )
}

/** A piece of a settled answer (`text` at `start` of `answer`): it draws the active find match when that match falls in it. */
const lineCount = (text: string) => { let n = 0; for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++; return n }
const AnswerPiece = memo(function AnswerPiece({ seq, answer, start, text, code = false, children }: { seq: number; answer: string; start: number; text: string; code?: boolean; children: React.ReactNode }) {
  const target = useFindTarget(seq, 'message')
  const query = useFind((session) => (target ? session?.searched ?? '' : ''))
  const at = target ? answerMatch(target, answer, query) : -1
  const inside = at >= start && at < start + text.length
  // In a code piece the match is on its own line, up to a chunk of lines down.
  const dy = inside && code ? lineCount(text.slice(0, at - start)) * CODE.lineHeight : 0
  const mark = useFindMark(inside ? target : null, inside ? matchesBefore(text, query, false, at - start) : null, dy)
  // A selection ending in this piece raises the selection bar; a right-click
  // opens the message menu with the selection as captured on mouse-down.
  const renderer = useGpuixRequired()
  const pane = usePaneAccess()
  const source = () => {
    const threadId = pane.get().selectedId
    return threadId && !pane.frozen ? { paneId: pane.id, threadId, seq, role: 'assistant' as const } : null
  }
  const onMouseUp = (event: { x?: number; y?: number; button?: number }) => {
    const at = source()
    if (at) noteQuoteMouseUp(renderer, event, { ...at, sourceText: answer })
  }
  const menu = () => {
    const at = source()
    return at ? messageMenuHandlers(renderer, { ...at, sourceText: answer }) : { onMouseDown: undefined, onAuxClick: undefined }
  }
  const handlers = menu()
  return <Row highlight={mark.highlight} markRef={mark.ref} onMouseUp={onMouseUp} onMouseDown={handlers.onMouseDown} onAuxClick={handlers.onAuxClick}>{children}</Row>
})

function buildTurnItem(props: { turn: TurnGroup; threadId: string; isLast: boolean; threadRunning: boolean; dateAt: string | null; nodes: TurnNodes }) {
  return <TurnItem nodes={props.nodes} turn={props.turn} threadId={props.threadId} isLast={props.isLast} threadRunning={props.threadRunning} dateAt={props.dateAt} />
}
// Share one parse across all visible prose chunks and linked images, without retaining the row builder.
function lazyDefinitions(answer: string) {
  let definitions: string | undefined
  return () => definitions ??= referenceDefinitionText(collectReferenceDefinitions(answer).values())
}

function buildAnswerPiece(props: { definitionsForAnswer: () => string; seq: number; answer: string; start: number; text: string }) {
  // The answer's reference definitions ride into every prose piece, so a definition after a fence or in a
  // later piece still resolves the uses before it.
  return <AnswerPiece seq={props.seq} answer={props.answer} start={props.start} text={props.text}><Prose text={props.text} definitions={props.definitionsForAnswer()} /></AnswerPiece>
}
function buildTurnFooter(props: { turn: TurnGroup; threadId: string; isLast: boolean; lastOfTurn: boolean; diff: Diff | undefined; expanded: boolean; showAll: boolean; paneId: string; rowStateScope: Map<string, unknown> | null; setFilesStateRev: (update: (n: number) => number) => void }) {
  const { turn, paneId, rowStateScope, expanded, showAll, setFilesStateRev } = props
  const toggleFilesExpanded = () => {
    const stateKey = turn.discarded ? `files-discarded:${turn.turnId}` : `files:${turn.turnId}`
    writeRowState(paneId, rowStateScope, stateKey, !expanded)
    setFilesStateRev((n) => n + 1)
  }
  const toggleFilesShowAll = () => {
    writeRowState(paneId, rowStateScope, `files-all:${turn.turnId}`, !showAll)
    setFilesStateRev((n) => n + 1)
  }
  return (
    <Row>
      <TurnFooter
        group={turn}
        threadId={props.threadId}
        isLast={props.isLast}
        lastOfTurn={props.lastOfTurn}
        filesExpanded={props.diff && props.diff.files.length > 0 ? expanded : undefined}
        filesShowAll={props.diff && props.diff.files.length > MAX_VISIBLE_CHANGED_FILES ? showAll : undefined}
        onToggleFilesExpanded={toggleFilesExpanded}
        onToggleFilesShowAll={toggleFilesShowAll}
      />
    </Row>
  )
}
const TurnItem = memo(function TurnItem({ turn, threadId, isLast, threadRunning, dateAt, nodes }: { turn: TurnGroup; threadId: string; isLast: boolean; threadRunning: boolean; dateAt: string | null; nodes: TurnNodes }) {
  const id = turn.user?.id
  const attach = useCallback((key: 'row' | 'user', node: PublicInstance | null) => {
    if(!id) return
    const entry = nodes.get(id) ?? {}
    entry[key] = node
    if(entry.row || entry.user) nodes.set(id, entry)
    else nodes.delete(id)
  }, [nodes, id])
  const rowRef = useCallback((node: PublicInstance | null) => attach('row', node), [attach])
  const userRef = useCallback((node: PublicInstance | null) => attach('user', node), [attach])
  return (
    <Row>
      <div ref={rowRef} testId={turn.user ? `turn-row:${turn.user.id}` : undefined} style={{ display: 'flex', flexDirection: 'column' }}>
        {dateAt && <DateSeparator at={dateAt} />}
        <Turn userRef={userRef} group={turn} threadId={threadId} isLast={isLast} threadRunning={isLast && threadRunning} />
      </div>
    </Row>
  )
})

/** 32px round button with an arrow (`size-8 rounded-full border bg-elevated-primary-opaque`).
 *  The desktop moves it between `translate-y-0 opacity-100` and `-translate-y-1
 *  scale-95 opacity-0 blur-[2px]` over `--duration-fast` / `--ease-smooth-out`,
 *  both ways. Here the same values run on the paint-only `Presence`: it appears
 *  mid-scroll, so nothing may re-lay out the window per frame. The exit is
 *  faster (150 ms). Reduce Motion fades only. */
export function ScrollToBottom({ visible, bottom, onClick }: { visible: boolean; bottom: number; onClick: () => void }) {
  const [hover, setHover] = useState(false)
  const t = useTheme()
  const iconMotionTransform = useIconMotion()
  const g = useGlass()
  const occludeRef = useWebOcclusionRef(16, visible)
  const hidden = { opacity: 0, translateY: -DISTANCE.micro, scale: 0.95, blur: BLUR.small }
  return (
    <Presence
      show={visible}
      enter={{ initial: REDUCED_MOTION ? { opacity: 0 } : hidden, animate: { opacity: 1, translateY: 0, scale: 1, blur: 0 }, transition: { duration: REDUCED_MOTION ? DURATION.quick : DURATION.fast, ease: [...EASE.smoothOut] as [number, number, number, number] }, origin: [0.5, 1] }}
      exit={{ to: hidden, duration: 0.15 }}
      style={{ position: 'absolute', left: 0, right: 0, bottom, alignItems: 'center', pointerEvents: 'none' }}
    >
      <div
        ref={occludeRef}
        testId="scroll-to-bottom"
        role="button"
        tabIndex={visible ? 0 : -1}
        aria-label="Scroll to bottom"
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onClick={visible ? onClick : undefined}
        onKeyDown={visible ? (e) => {
          const k = e.key?.toLowerCase()
          if (k === 'enter' || k === 'space' || e.key === ' ') {
            e.preventDefault?.()
            onClick()
          }
        } : undefined}
        // Whole-window glass (`platform/glass.ts`): a frost pill with a hairline rim and no shadow; else the opaque elevated pill.
        backdrop={frostBackdrop(g, 'pills', 16)}
        style={{
          position: 'relative',
          display: 'flex',
          width: 32,
          height: 32,
          borderRadius: 16,
          alignItems: 'center',
          justifyContent: 'center',
          borderWidth: 1,
          borderColor: g.on ? g.pillRim : t.border,
          backgroundColor: frostFill(g, 'pills', t.v('--color-background-elevated-primary-opaque')),
          cursor: 'pointer',
          pointerEvents: visible ? 'auto' : 'none',
          ...(g.on ? {} : { boxShadow: { offsetX: 0, offsetY: 2, blurRadius: 8, spreadRadius: -2, color: alpha('#000000', t.variant === 'dark' ? 0.4 : 0.12) } }),
          hover: { backgroundColor: frostHoverFill(g, 'pills', over(t.v('--color-background-elevated-secondary'), t.surface)) },
        }}
      >
        <GlassEdge radius={16} color={g.frostHighlight} />
        <Icon source={T.arrowDown} size={14} color={t.text} paintTransform={iconMotionTransform?.('scrollBottom', hover && visible)} />
      </div>
    </Presence>
  )
}

/** A turn's newest event seq: what the "Where you left off" mark remembers (`transcript/leftOff.ts`). */
function turnLastSeq(turn: TurnGroup): number {
  let last = Math.max(turn.user?.seq ?? -1, turn.answer?.seq ?? -1, turn.end?.seq ?? -1)
  for (const block of turn.work) if (block.seq > last) last = block.seq
  return last
}

type MarkerBlock = NonNullable<TurnGroup['markers']>[number]

/** One marker's row, what it says in the jump list, how important it is, and how many lines it draws. */
function markerRow(block: MarkerBlock): { node: React.ReactNode; label: string; importance: EventImportance; lines: number } {
  switch (block.kind) {
    case 'session_cleared': return { node: <SessionClearedRow block={block} />, label: 'New session', importance: 'important', lines: 1 }
    case 'forked': return { node: <ForkedRow block={block} />, label: `Forked from “${block.sourceTitle}”`, importance: 'important', lines: 1 }
    case 'context_changed': {
      const parts = [permissionChangeText(block), branchChangeText(block)].filter((part): part is string => !!part)
      return { node: <ContextChangedRow block={block} />, label: parts.join(' · ') || 'Context changed', importance: 'important', lines: Math.max(1, parts.length) }
    }
    case 'agent_updated': return { node: <AgentUpdatedRow block={block} />, label: `${providerDisplayName(block.provider)} updated`, importance: 'minor', lines: 1 }
    case 'settings_changed': return { node: <SettingsChangedRow block={block} />, label: settingsChangeText(block.change, modelLabel, formatEffort), importance: 'important', lines: 1 }
  }
}

/** "↑ 3 new since you left": a pill at the top of the transcript that jumps to the "Where you left off" line. */
const LeftOffPill = memo(function LeftOffPill({ visible, newer, onClick }: { visible: boolean; newer: number; onClick: () => void }) {
  const t = useTheme()
  const g = useGlass()
  const occludeRef = useWebOcclusionRef(14, visible)
  const hidden = { opacity: 0, translateY: DISTANCE.micro, scale: 0.95, blur: BLUR.small }
  const label = `${newer} new since you left`
  return (
    <Presence
      show={visible}
      enter={{ initial: REDUCED_MOTION ? { opacity: 0 } : hidden, animate: { opacity: 1, translateY: 0, scale: 1, blur: 0 }, transition: { duration: REDUCED_MOTION ? DURATION.quick : DURATION.fast, ease: [...EASE.smoothOut] as [number, number, number, number] }, origin: [0.5, 0] }}
      exit={{ to: hidden, duration: 0.15 }}
      style={{ position: 'absolute', left: 0, right: 0, top: 12, alignItems: 'center', pointerEvents: 'none' }}
    >
      <div
        ref={occludeRef}
        testId="left-off-jump"
        role="button"
        tabIndex={visible ? 0 : -1}
        aria-label={`Jump to where you left off, ${label}`}
        onClick={visible ? onClick : undefined}
        onKeyDown={visible ? (e) => { const k = e.key?.toLowerCase(); if (k === 'enter' || k === 'space' || e.key === ' ') { e.preventDefault?.(); onClick() } } : undefined}
        backdrop={frostBackdrop(g, 'pills', 14)}
        style={{
          position: 'relative', display: 'flex', alignItems: 'center', gap: 6, height: 28, paddingLeft: 10, paddingRight: 12, borderRadius: 14,
          borderWidth: 1, borderColor: g.on ? g.pillRim : t.border,
          backgroundColor: frostFill(g, 'pills', t.v('--color-background-elevated-primary-opaque')),
          cursor: 'pointer', pointerEvents: visible ? 'auto' : 'none',
          ...(g.on ? {} : { boxShadow: { offsetX: 0, offsetY: 2, blurRadius: 8, spreadRadius: -2, color: alpha('#000000', t.variant === 'dark' ? 0.4 : 0.12) } }),
          hover: { backgroundColor: frostHoverFill(g, 'pills', over(t.v('--color-background-elevated-secondary'), t.surface)) },
        }}
      >
        <GlassEdge radius={14} color={g.frostHighlight} />
        <Icon source={N.arrowUp} size={13} color={waveColor(t, 'mark')} />
        <Label color={t.text} size={12} lineHeight={16}>{label}</Label>
      </div>
    </Presence>
  )
})
