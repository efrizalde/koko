import { useTreeSlot } from '../tree/Tree.tsx'
import { useTranscriptRowLease } from './Window.tsx'
import { InboundMessage, DelegatedResults } from './Messages.tsx'
// The user's message (`UserBubble` in `views/Transcript.tsx`): attachments and
// images above an 80%-wide bubble, inline skill/mention tokens, and a hover
// footer with the time, Copy and Save to note. Messages from other threads and
// delegated results are rows of their own (`views/delegations/ThreadMessageRows.tsx`),
// shown here in compact form.
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { partToken } from '../../../../packages/koko-client/src/composerTokens.ts'
import { agentResultItems, threadMessagePart } from '../../../../packages/koko-client/src/delegations.ts'
import type { ContentPart } from '../../../../packages/koko-client/src/types.ts'
import { clockTime } from './clock.ts'
import { Icon } from '../icons.tsx'
import { usePalForThread } from '../pals/store.ts'
import { openSaveToNote } from '../notes/store.ts'
import { useApp, usePaneId } from '../state.ts'
import { useTheme } from '../ui.tsx'
import { Label } from '../ui.tsx'
import { maskSensitiveText } from '../privacy/mask.ts'
import { useMaskSensitive } from '../privacy/setting.ts'
import { convergeOwnBubbleFill, useOwnBubbleColor } from './bubbleColor.ts'
import { rgbToHex } from '../theme/catalog.ts'
import { Button } from '../kit/Button.tsx'
import { MessageAction } from './MessageAction.tsx'
import { useControls } from '../kit/controls.ts'
import { raisedFill, useGlass } from '../platform/glass.ts'
import { T } from './glyphs.ts'
import { useAssetSource } from './assetSource.ts'
import { ImageViewer } from '../motion/ImageMorph.tsx'
import { ResponseImage } from './images.tsx'
import { assetPath, mediaSource } from '../../../../packages/koko-client/src/responseImages.ts'
import { AttachmentImage } from '../composer/AttachmentImage.tsx'
import { AttachmentTextPreview } from '../composer/AttachmentTextPreview.tsx'
import { formatDurationMs, isAudioAttachment, isPdfAttachment, isTextAttachment } from '../../../../packages/koko-client/src/mediaTypes.ts'
import { cachedCodeTheme, cachedMarkdownTheme, Chevron, CODE, fg, META, muted, TEXT } from './kit.tsx'
import { fileQuoteLabel, splitFileQuotes } from '../../../../packages/koko-client/src/quoteText.ts'
import { openTab } from '../tabs/open.ts'
import { FONT_MONO, FONT_UI } from '../theme.ts'
import { revealTransform, Rise } from '../motion/kit.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { writeClipboardText } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { useRowState } from './store.ts'
import { SwapOnChange, useFresh } from './motion.tsx'
import { claimFlight, reportFlightTarget, useFlightHidden } from '../draft/store.ts'
import { observeElementBounds, type LayoutRect } from '../native/layout.ts'
import { EditFromHereDialog } from './EditFromHereDialog.tsx'
import { ShareImageAction } from './ShareImageDialog.tsx'
import { PinAction } from './PinAction.tsx'
import { isMessagePinned } from '../../../../packages/koko-client/src/messagePins.ts'
import { N } from '../nav/glyphs.ts'
import { AttachmentName, AttachmentStrip } from '../composer/AttachmentStrip.tsx'
import { inlinePreviews, TokenText, tokenSegments } from './InlineTokens.tsx'
import { messageMenuHandlers, noteQuoteMouseUp } from './quoteSelection.ts'
import { USER_MESSAGE_CLAMP_LINES, clampHeight, clampOverflows } from '../../../../packages/koko-client/src/messageClamp.ts'
import { scheduleCaptionLabel, scheduleRow } from '../../../../packages/koko-client/src/scheduledPrompt.ts'
import { goPage } from '../nav/history.ts'
import { Tip } from '../nav/overlay.tsx'
import { eventHint } from './eventLines.ts'
import { useWaveArrival, WavyLine } from './WavyLine.tsx'
import { useFindTarget, useOpenForFind } from '../find/mark.ts'
import { EDGE_FADE } from '../native/local-build.ts'
import { clear } from '../notes/kit.tsx'
import { keyboardAnswer } from '../requests/Panel.tsx'
import { A } from '../motion/actionGlyphs.ts'

/** `MessageActionButton` + `CopyAction`: a 2em square, copy glyph swapping to a
 *  green check for 1.4s through `IconSwap` (here the kit's `Swap`, 250 ms). */
export function CopyAction({ text, testId, code = false, label }: { text: string; testId?: string; code?: boolean; label?: string }) {
  const t = useTheme()
  const [copied, setCopied] = useState(false)
  const reset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(reset.current), [])
  useTranscriptRowLease(copied)
  const copy = () => {
    void writeClipboardText(text).then(() => {
      clearTimeout(reset.current)
      setCopied(true)
      reset.current = setTimeout(() => setCopied(false), 1400)
    }, error => toastProblem(error, { action: 'copy the text', retry: copy }))
  }
  return (
    <MessageAction
      testId={testId}
      label={copied ? 'Copied' : label ?? (code ? 'Copy code' : 'Copy message')}
      icon={T.copy}
      motion={code ? 'copyCode' : label ? 'copyOutput' : 'copyMessage'}
      size="sm"
      disabled={!text}
      onClick={copy}
    >
      <SwapOnChange kind="icon" active={copied ? 'check' : 'copy'}>
        <Icon source={copied ? T.check : T.copy} size={13.5} color={copied ? t.green : t.iconSecondary} style={{ pointerEvents: 'none' }} />
      </SwapOnChange>
    </MessageAction>
  )
}

/** `SaveToNoteAction`: opens the shared "Save to note" picker (`notes/Overlays.tsx`) with this text. */
export function SaveToNoteAction({ text, testId, threadId: fromThreadId, seq }: { text: string; testId?: string; /** The message's own thread and seq, so the saved link jumps back to it (#312). */ threadId?: string; seq?: number }) {
  const selectedId = useApp((s) => s.selectedId)
  const threadId = fromThreadId ?? selectedId
  const title = useApp((s) => (s.open.thread?.id === threadId ? s.open.thread.title : s.threads.find((thread) => thread.id === threadId)?.title) ?? '')
  const enabled = !!text && !!threadId
  return <MessageAction testId={testId} label="Save to note" icon={A.saveNote} motion="saveNote" glyph={13.5} size="sm" disabled={!enabled} onClick={() => openSaveToNote({ text, threadTitle: title, threadId: threadId!, seq })} />
}

/** An inline image part (older messages) or one stored outside the event log (#298). */
const partImageSource = (p: Extract<ContentPart, { type: 'image' | 'media' }>) => p.type === 'media' ? mediaSource(p.media) : `data:${p.media_type};base64,${p.data}`

export function messageText(parts: ContentPart[]): string {
  let text = ''
  for (const p of parts) {
    if (p.type === 'text') text += p.text
    else if (p.type === 'image' || p.type === 'media' || p.type === 'attachment' || p.type === 'system_row' || p.type === 'thread_message' || p.type === 'agent_results') continue
    else {
      const token = partToken(p)
      if (token) text += token
    }
  }
  return text
}

/** The footer's height: `pt-1` over a 24px action. */
const FOOTER_HEIGHT = 28

export const UserBubble = memo(function UserBubble({ steered, parts, at, id, pending = false, clampLines = USER_MESSAGE_CLAMP_LINES, clampLabel = 'Show more', clampTestId = 'user-clamp-toggle', seq, edit, pinThreadId, source, threadId, interactionMode }: { steered?: boolean; parts: ContentPart[]; at: string; /** The message id: an optimistic bubble keeps it when the daemon's copy replaces it. */ id?: string; pending?: boolean; /** Line budget past which the message clamps with a fade and a toggle (#286); a subagent prompt passes its tighter budget. */ clampLines?: number; /** The toggle's collapsed label ("Show full prompt" for a subagent prompt). */ clampLabel?: string; clampTestId?: string; /** The block's seq, so a find jump into the clamped text opens it. */ seq?: number; /** Edit-from-here (#252): the turn this message started, when rewinding to it is offered. */ edit?: { threadId: string; turnId: string; disabled: boolean }; /** Pin message (#282): the thread this message belongs to, when pinning is offered. */ pinThreadId?: string; /** Selection actions (#290): the settled message a selection here quotes from. Absent while pending. */ source?: { threadId: string; seq: number }; /** The thread this message belongs to: its skill chips resolve through that thread's project skill index (#392). */ threadId?: string; /** Interaction mode this turn ran in (#111); Plan/Debug name themselves in the footer. */ interactionMode?: 'default' | 'plan' | 'debug' }) {
  const pinned = useApp((s) => isMessagePinned(s.open.pins ?? [], id))
  const controls = useControls()
  const paneId = usePaneId()
  const t = useTheme()
  const pal = usePalForThread(steered ? threadId : undefined)
  const g = useGlass()
  const [hover, setHover] = useState(false)
  const [textPreview, setTextPreview] = useState<{ assetId: string; name: string; size: number } | null>(null)
  const openAttachmentPreview = (item: { assetId: string; name: string; size: number; pdf?: boolean }) => {
    if (item.pdf && threadId) {
      openTab(threadId, { kind: 'pdf', assetId: item.assetId, name: item.name })
      return
    }
    setTextPreview(item)
  }
  // Keyboard focus reveals the footer too: tabbing must not land on invisible actions.
  const [focused, setFocused] = useState(false)
  const focusTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const handleFocusIn = () => {
    if (focusTimer.current) { clearTimeout(focusTimer.current); focusTimer.current = null }
    setFocused(true)
  }
  const handleFocusOut = () => {
    if (focusTimer.current) clearTimeout(focusTimer.current)
    focusTimer.current = setTimeout(() => { focusTimer.current = null; setFocused(false) }, 0)
  }
  useEffect(() => () => { if (focusTimer.current) clearTimeout(focusTimer.current) }, [])
  const [editing, setEditing] = useState(false)
  const renderer = useGpuixRequired()
  const [expanded, setExpanded] = useRowState(`prompt:${at}`, false)
  // A scheduled run's prompt folds into its caption (#393); the fold is row state, so recycling keeps it.
  const schedule = scheduleRow(parts)
  const [scheduleOpen, setScheduleOpen] = useRowState(`schedule-prompt:${id ?? at}`, false)
  const [overflowing, setOverflowing] = useState(false)
  // Decided once on mount: only a bubble sent just now plays the send animation.
  const fresh = useFresh(at)
  const waveArrival = useWaveArrival(fresh)
  // The new chat's first message: a stand-in flies here from the composer (`draft/Morph.tsx`). This row mounts invisible at its
  // final place, reports where its text box and images are, and shows itself in the frame the stand-in lands.
  // Keyed by the message id when there is one: the new chat's bubble starts as a pending send and becomes the daemon's
  // block (a later `at`) mid-flight, under the same row.
  const flightKey = id ?? at
  const [flight] = useState(() => fresh && !pending && claimFlight(flightKey))
  const flightHidden = useFlightHidden(flightKey, flight)
  const fillNode = useRef<PublicInstance | null>(null)
  const fileNodes = useRef<(PublicInstance | null)[]>([])
  useEffect(() => {
    if (!flight) return
    const rects: { text: LayoutRect | null; images: (LayoutRect | null)[] } = { text: null, images: [] }
    const report = () => reportFlightTarget(flightKey, { text: rects.text, images: rects.images.filter((r): r is LayoutRect => !!r) })
    const stops = [
      ...(fillNode.current ? [observeElementBounds(renderer, { id: fillNode.current.id }, (e) => { rects.text = e.rect; report() })] : []),
      ...fileNodes.current.flatMap((node, i) => node ? [observeElementBounds(renderer, { id: node.id }, (e) => { rects.images[i] = e.rect; report() })] : []),
    ]
    return () => stops.forEach((stop) => stop())
  }, [flight, flightKey, renderer])
  const text = useMemo(() => messageText(parts), [parts])
  // Masking paints over detected secrets in the sent message; copy actions keep the original.
  const masking = useMaskSensitive()
  const ownColor = useOwnBubbleColor()
  const shown = (value: string) => masking ? maskSensitiveText(value) : value
  // Short one-line messages with `code` spans get chips like desktop's inline code.
  const chips = useMemo(() => {
    if (text.length > 70 || text.includes('\n') || !/`[^`]+`/.test(text)) return null
    return text.split(/(`[^`]+`)/).filter(Boolean).map((seg) => seg.length > 2 && seg.startsWith('`') && seg.endsWith('`') ? { code: true, text: seg.slice(1, -1) } : { code: false, text: seg })
  }, [text])
  const [previewImage, setPreviewImage] = useState<ContentPart | null>(null)
  const tokens = useMemo(() => tokenSegments(parts, setPreviewImage), [parts])
  const plainText = useMemo(() => parts.map((p) => (p.type === 'text' ? p.text : '')).join(''), [parts])
  // A sent file quote (#411) renders as a highlighted excerpt under its file/range header, not raw fence text.
  const fileQuotes = useMemo(() => splitFileQuotes(text), [text])
  const hasFileQuote = fileQuotes.some((segment) => segment.kind === 'file-quote')
  // Find in thread: a jump to a match inside the clamped text opens it, like a folded work row.
  const findTarget = useFindTarget(seq, 'message')
  useOpenForFind(findTarget?.generation ?? 0, expanded, setExpanded)
  useOpenForFind(findTarget?.generation ?? 0, scheduleOpen, setScheduleOpen)
  const inbound = threadMessagePart(parts)
  const results = agentResultItems(parts)
  const systemRow = parts.find((p): p is Extract<ContentPart, { type: 'system_row' }> => p.type === 'system_row')
  if (inbound) return <InboundMessage part={inbound} at={at} />
  if (results) return <DelegatedResults items={results} at={at} />
  // Keep the file reachable when a quote replaces the inline token renderer.
  const inline = inlinePreviews(hasFileQuote ? null : tokens)
  const files = parts.filter((p): p is Extract<ContentPart, { type: 'image' | 'media' | 'attachment' }> => !inline.images.has(p) && (p.type === 'image' || p.type === 'media' || (p.type === 'attachment' && !inline.files.has(p.asset_id))))
  // Your message color (#270): a picked tint paints solid, converged so the ink reads on it; no pick keeps the theme fill.
  const bubbleFill = ownColor
    ? convergeOwnBubbleFill(ownColor, rgbToHex([t.inkRgb[0], t.inkRgb[1], t.inkRgb[2]]))
    : raisedFill(g, t.variant === 'dark' ? t.composer : 'rgba(255, 255, 255, 0.743)')
  const shut = !expanded
  const openSchedule = () => {
    if (!schedule?.schedule_id) return
    const wanted = schedule.schedule_id
    void import('../schedules/store.ts').then(async (store) => {
      await store.refreshSchedules()
      const listed = Object.values(store.scheduleState().schedules).find((s) => s.id === wanted)
      const { listKey } = await import('../schedules/homes.ts')
      store.openSchedule(listed ? listKey(listed.holder, listed.id) : wanted)
      goPage('schedules')
    })
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: schedule ? 8 : 20 }}>
      {schedule ? (
        // A scheduled run is an event line (`WavyLine.tsx`): "∿∿ ◷ From schedule Daily triage · Prompt ⌄  Open ∿∿".
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <WavyLine side="left" transform={waveArrival?.left} />
          <div paintTransform={waveArrival?.label} style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 1, minWidth: 0 }}>
            <Tip label={eventHint(at) ?? schedule.text} side="top" rootStyle={{ flexShrink: 1, minWidth: 0 }}>
              <div
                testId="schedule-caption"
                role="button"
                tabIndex={0}
                aria-label={scheduleCaptionLabel(schedule, scheduleOpen)}
                aria-expanded={scheduleOpen}
                onClick={() => setScheduleOpen(!scheduleOpen)}
                onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault?.(); setScheduleOpen(!scheduleOpen) } }}
                style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 7, minWidth: 0, cursor: 'pointer', hover: { backgroundColor: t.hover } }}
              >
                <Icon source={N.schedules} size={13} color={muted(t, 0.7)} style={{ pointerEvents: 'none' }} />
                <Label color={muted(t, 0.85)} size={12} truncate>{schedule.text}</Label>
                <Label color={muted(t, 0.55)} size={12}>{scheduleOpen ? 'Hide' : 'Prompt'}</Label>
                <Chevron open={scheduleOpen} size={12} color={muted(t, 0.7)} />
              </div>
            </Tip>
            {schedule.schedule_id && (
              <Button variant="ghost" size="sm" testId="schedule-open" label={`Open ${schedule.text.replace(/^From schedule /, '')}`} onClick={openSchedule}>Open</Button>
            )}
            {!scheduleOpen && <CopyAction text={text || plainText} testId="schedule-copy" />}
          </div>
          <WavyLine side="right" transform={waveArrival?.right} />
        </div>
      ) : systemRow && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <WavyLine side="left" transform={waveArrival?.left} />
          <Label color={muted(t, 0.7)} size={12} truncate style={{ flexShrink: 1, minWidth: 0 }}>
            {systemRow.text}
          </Label>
          <WavyLine side="right" transform={waveArrival?.right} />
        </div>
      )}

      {(!schedule || scheduleOpen) && (text || files.length > 0) && (
        <Rise kind="send" play={fresh && !flight} paint={flight ? { initial: false, animate: { opacity: flightHidden ? 0 : 1 }, transition: { duration: 0 }, retain: true } : undefined} style={{ alignItems: 'flex-end', width: '100%' }}>
          <div
            testId="user-bubble"
            onMouseEnter={() => setHover(true)}
            onMouseLeave={() => setHover(false)}
            style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 1, maxWidth: '80%', position: 'relative', opacity: pending ? 0.7 : 1 }}
          >
            {inline.cards.length > 0 && <AttachmentStrip sent items={inline.cards.map(({ label, imagePart, filePart, attachment, open }) => ({
              label, name: filePart?.name ?? attachment?.name ?? (imagePart?.type === 'attachment' ? imagePart.name : label),
              image: imagePart?.type === 'image' ? partImageSource(imagePart) : undefined,
              assetPath: imagePart?.type === 'attachment' ? '/assets/' + encodeURIComponent(imagePart.asset_id)
                : imagePart?.type === 'media' ? assetPath(mediaSource(imagePart.media)) ?? undefined : undefined,
              open: attachment ? () => openAttachmentPreview(attachment) : open,
            }))} />}
            {steered && !pal && (
              <Label color={t.link} size={META.size} lineHeight={META.lineHeight} weight={500}>
                Steered
              </Label>
            )}
            {files.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 8, maxWidth: 240, marginBottom: 4 }}>
                {files.map((p, i) => flight ? (
                  // Only on the flight's row: a box per file, so its rect can be reported (the structure never changes after mount).
                  <div key={p.type === 'attachment' ? p.asset_id : i} ref={p.type === 'image' || (p.type === 'media' && p.media.mime.startsWith('image/')) || (p.type === 'attachment' && p.media_type.startsWith('image/')) ? (node) => { fileNodes.current[i] = node } : undefined} style={{ display: 'flex' }}>
                    {p.type === 'media' && isPdfAttachment('', p.media.mime) ? <FileChip name="Document.pdf" assetId={p.media.hash} />
                      : p.type !== 'attachment' ? <ResponseImage source={partImageSource(p)} label={`Attached image ${i + 1}`} thumbnail at={at} />
                      : p.media_type.startsWith('image/') ? <AttachmentImage assetId={p.asset_id} name={p.name} />
                      : <FileChip name={p.name} durationMs={p.duration_ms} audio={isAudioAttachment(p.name, p.media_type)} />}
                  </div>
                ) :
                  p.type === 'media' && isPdfAttachment('', p.media.mime) ? (
                    <FileChip key={i} name="Document.pdf" assetId={p.media.hash} onPreview={threadId ? () => openTab(threadId, { kind: 'pdf', assetId: p.media.hash, name: 'Document.pdf' }) : undefined} />
                  ) : p.type !== 'attachment' ? (
                    <ResponseImage key={i} source={partImageSource(p)} label={`Attached image ${i + 1}`} thumbnail at={at} />
                  ) : p.media_type.startsWith('image/') ? (
                    <AttachmentImage key={p.asset_id} assetId={p.asset_id} name={p.name} />
                  ) : (
                    <FileChip key={i} name={p.name} durationMs={p.duration_ms} audio={isAudioAttachment(p.name, p.media_type)} assetId={p.asset_id} onPreview={isPdfAttachment(p.name, p.media_type) && threadId ? () => openTab(threadId, { kind: 'pdf', assetId: p.asset_id, name: p.name }) : isTextAttachment(p.name, p.media_type) ? () => setTextPreview({ assetId: p.asset_id, name: p.name, size: p.size }) : undefined} />
                  ),
                )}
              </div>
            )}
            {text && (
              <div
                ref={flight ? (node) => { fillNode.current = node } : undefined}
                {...(source && !pending ? {
                  onMouseUp: (event: { x?: number; y?: number; button?: number }) => noteQuoteMouseUp(renderer, event, { paneId, threadId: source.threadId, seq: source.seq, role: 'user', sourceText: text }),
                  ...messageMenuHandlers(renderer, { paneId, threadId: source.threadId, seq: source.seq, role: 'user', sourceText: text }),
                } : {})}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  paddingLeft: 12,
                  paddingRight: 12,
                  paddingTop: 9,
                  paddingBottom: 9,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: g.on ? g.rim : t.borderLight,
                  // Whole-window glass: the raised tint over the coat, not the composer's near-opaque fill.
                  backgroundColor: bubbleFill,
                }}
              >
                {/* Plain text, not <markdown>: native markdown has no intrinsic width, and the
                    bubble must hug short messages (`w-max max-w-full`). Past the line budget the
                    message clamps (#286): the full text stays in the tree (selection, copy, and
                    screen readers reach all of it), only the paint stops, under a fade. */}
                <div style={{ display: 'flex', flexDirection: 'column', position: 'relative' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', ...(shut ? { maxHeight: clampHeight(TEXT.lineHeight, clampLines), overflow: 'hidden' as const } : {}) }} edgeFade={g.on && EDGE_FADE && shut && overflowing ? { bottom: 49 } : undefined}>
                    {/* Measure the full body when layout arrives, even if the send was confirmed before first paint. */}
                    <div
                      onLayout={({ height }) => { if (height !== undefined) setOverflowing(clampOverflows(height, TEXT.lineHeight, clampLines)) }}
                      style={{ display: 'flex', flexDirection: 'column', flexShrink: 0 }}
                    >
                      {hasFileQuote ? (
                        <div testId="file-quote-message" style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
                          {fileQuotes.map((segment, i) => segment.kind === 'text' ? (
                            <text key={i} style={{ color: t.text, fontSize: TEXT.size, lineHeight: TEXT.lineHeight, fontFamily: FONT_UI, userSelect: 'text' }}>{shown(segment.text)}</text>
                          ) : (
                            <div key={i} testId="file-quote-block" style={{ display: 'flex', flexDirection: 'column', minWidth: 0, borderRadius: CODE.radius, overflow: 'hidden', backgroundColor: t.codeSurface }}>
                              <div testId="file-quote-open" role="button" tabIndex={0} aria-label={`Open ${fileQuoteLabel(segment)}`}
                                onClick={() => { const id = threadId ?? source?.threadId; if (id) openTab(id, { kind: 'file', path: segment.path, root: 'thread', line: segment.startLine }) }}
                                onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') { const id = threadId ?? source?.threadId; if (id) openTab(id, { kind: 'file', path: segment.path, root: 'thread', line: segment.startLine }) } }}
                                style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 9.6, paddingRight: 9.6, paddingTop: 5, paddingBottom: 5, cursor: 'pointer' }}>
                                <Icon source={T.quote} size={12} color={muted(t)} style={{ flexShrink: 0 }} />
                                <Label color={t.text} size={11.52} lineHeight={16.128} font={FONT_MONO} truncate style={{ flexGrow: 1 }}>{fileQuoteLabel(segment)}{segment.truncated ? ' · truncated' : ''}</Label>
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 9.6, paddingRight: 9.6, paddingBottom: 8, minWidth: 0 }}>
                                <code softWrap code={segment.code} language={segment.language || undefined} theme={cachedCodeTheme(t, segment.language || undefined)} style={{ minWidth: 0, userSelect: 'text' }} />
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : tokens ? <TokenText segments={tokens} threadId={threadId} onOpenAttachment={openAttachmentPreview} /> : chips ? (
                        <div style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' }}>
                          {chips.map((seg, i) => seg.code
                            ? <div key={i} style={{ paddingLeft: 5.6, paddingRight: 5.6, marginLeft: 2, marginRight: 2, borderRadius: 6.4, backgroundColor: t.variant === 'dark' ? 'rgba(252, 252, 252, 0.09)' : 'rgba(13, 13, 13, 0.09)' }}>
                                <text style={{ color: t.text, fontSize: CODE.size, lineHeight: TEXT.lineHeight, fontFamily: FONT_MONO, userSelect: 'text' }}>{shown(seg.text)}</text>
                              </div>
                            : <text key={i} style={{ color: t.text, fontSize: TEXT.size, lineHeight: TEXT.lineHeight, fontFamily: FONT_UI, whiteSpace: 'nowrap', userSelect: 'text' }}>{shown(seg.text)}</text>)}
                        </div>
                      ) : <text style={{ color: t.text, fontSize: TEXT.size, lineHeight: TEXT.lineHeight, fontFamily: FONT_UI, userSelect: 'text' }}>{shown(text)}</text>}
                    </div>
                  </div>
                  {shut && overflowing && !g.on && <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 49, pointerEvents: 'none', background: { type: 'linear-gradient', angle: 180, stops: [{ color: clear(bubbleFill), position: 0 }, { color: bubbleFill, position: 1 }] } }} />}
                </div>
                {(overflowing || expanded) && (
                  <div style={g.on && !EDGE_FADE && shut ? { display: 'flex', flexDirection: 'column', marginTop: 6, paddingTop: 6, borderTopWidth: 1, borderColor: g.rim } : { display: 'flex', flexDirection: 'column' }}>
                    <Button variant="ghost" size="sm" testId={clampTestId} label={expanded ? 'Show less of your message' : `${clampLabel} of your message`} onKeyboard={keyboardAnswer} onClick={() => setExpanded(!expanded)} style={{ alignSelf: 'flex-start', marginLeft: -8 }}>{expanded ? 'Show less' : clampLabel}</Button>
                  </div>
                )}
              </div>
            )}

            {/* Keep the footer in flow so short bubbles still cover all actions on hover. */}
            <div
              testId="user-footer"
              onFocus={handleFocusIn}
              onBlur={handleFocusOut}
              // The actions fade in over 150 ms and out over 100 ms (opacity only: they sit under the text, no slide).
              paintTransform={revealTransform(hover || focused, false)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 3,
                minHeight: FOOTER_HEIGHT,
                paddingTop: 4,
                paddingRight: 2,
                ...(PATCHED_NATIVE ? {} : { opacity: hover || focused ? 1 : 0 }),
                ...(hover || focused ? {} : { pointerEvents: 'none' as const }),
              }}
            >
              {interactionMode && interactionMode !== 'default' && (
                <Label color={t.link} size={META.size} lineHeight={META.lineHeight} weight={500}>
                  {interactionMode === 'plan' ? 'Plan' : 'Debug'}
                </Label>
              )}
              <Label color={t.textSecondary} size={META.size} lineHeight={META.lineHeight}>
                {clockTime(at)}
              </Label>
              {edit && (
                <MessageAction
                  testId="user-edit"
                  label={edit.disabled ? 'Edit from here (available when this thread finishes)' : 'Edit from here'}
                  icon={A.editFromHere}
                  motion="editFromHere"
                  glyph={13.5}
                  size="sm"
                  disabled={edit.disabled}
                  onClick={() => setEditing(true)}
                />
              )}
              <CopyAction text={text || plainText} testId="user-copy" />
              <ShareImageAction markdown={plainText || text} plain testId="user-share-image" />
              <SaveToNoteAction text={text || plainText} testId="user-save-note" threadId={source?.threadId ?? threadId} seq={source?.seq} />
              {pinThreadId && id && !pending && <PinAction threadId={pinThreadId} messageId={id} testId="user-pin" />}
            </div>
            {/* Pinned at rest: one filled pin where the footer will appear, so the state
                reads without hovering and the transcript stays quiet. */}
            {pinned && !hover && !focused && (
              <div testId="user-pinned-marker" style={{ position: 'absolute', right: 7, bottom: 7, display: 'flex', pointerEvents: 'none' }}>
                <Icon source={N.pinFilled} size={13.5} color={controls.iconButton.activeFg} />
              </div>
            )}
            {edit && editing && <EditFromHereDialog threadId={edit.threadId} turnId={edit.turnId} parts={parts} onClose={() => setEditing(false)} />}
          </div>
        </Rise>
      )}
      {previewImage && <ChipImagePreview part={previewImage} close={() => setPreviewImage(null)} />}
      {textPreview && <AttachmentTextPreview key={textPreview.assetId} draftThreadId={pending ? undefined : threadId ?? source?.threadId} assetId={textPreview.assetId} name={textPreview.name} size={textPreview.size} onClose={() => setTextPreview(null)} />}
    </div>
  )
})

function ChipImagePreview({ part, close }: { part: ContentPart; close: () => void }) {
  if (part.type === 'image') return <ImageViewer testId="image-lightbox" src={partImageSource(part)} label="Attached image" from={null} source={() => null} onClose={close} />
  const path = part.type === 'attachment' ? '/assets/' + encodeURIComponent(part.asset_id) : part.type === 'media' ? assetPath(mediaSource(part.media)) : null
  return path ? <AssetPreview key={path} path={path} label={part.type === 'attachment' ? part.name : 'Attached image'} close={close} /> : null
}

function AssetPreview({ path, label, close }: { path: string; label: string; close: () => void }) {
  const image = useAssetSource(path)
  const [full, setFull] = useState<string | null>(null)
  useEffect(() => {
    if (!image.source) return
    let active = true
    void image.loadFull().then(src => { if (active) setFull(src) })
    return () => { active = false }
  }, [image.source])
  if (!image.source) return <Button variant="ghost" size="sm" onClick={close}>{image.failed ? 'Image unavailable · Dismiss' : 'Loading image… Cancel'}</Button>
  return <ImageViewer testId="image-lightbox" src={full ?? image.source} label={label} from={null} source={() => null} onClose={close} />
}

/** A non-image attachment above the bubble. A text attachment's chip opens its text preview. */
function FileChip({ name, assetId, onPreview, durationMs, audio }: { name: string; assetId?: string; onPreview?: () => void; durationMs?: number | null; audio?: boolean }) {
  const t = useTheme()
  const g = useGlass()
  const duration = audio && durationMs != null ? formatDurationMs(durationMs) : null
  // The chip row is capped at 240 px, so a trailing duration label takes
  // its width plus the gap out of the name budget. Without that, the
  // fitted name is cut again by the label and the extension is lost.
  const nameMaxWidth = 200 - (duration ? 6 + duration.length * 7 : 0) - (onPreview ? 18 : 0)
  return (
    <div
      {...(onPreview ? {
        role: 'button',
        tabIndex: 0,
        'aria-label': `Preview ${name}`,
        testId: `attachment-text-chip-${assetId}`,
        onClick: onPreview,
        onKeyDown: (e: { key?: string; preventDefault?: () => void }) => {
          const k = e.key?.toLowerCase()
          if (k === 'enter' || k === 'space' || e.key === ' ') { e.preventDefault?.(); onPreview() }
        },
      } : {})}
      style={{ display: 'flex', alignItems: 'center', gap: 6, height: 34, maxWidth: 240, paddingLeft: 9, paddingRight: 9, borderRadius: 9, borderWidth: 1, borderColor: t.borderLight, backgroundColor: raisedFill(g, t.composer), ...(onPreview ? { cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover }, focusVisible: { outlineWidth: 2, outlineColor: t.link } } : {}) }}
    >
      <Icon source={T.file} size={14} color={t.text} />
      <AttachmentName name={name} color={t.text} size={13} weight={500} maxWidth={nameMaxWidth} />
      {duration && (
        <Label color={muted(t, 0.7)} size={12}>
          {duration}
        </Label>
      )}
      {onPreview && <Icon source={T.expand} size={12} color={t.textSecondary} />}
    </div>
  )
}

/** An inline bubble for a message sent mid-turn (`WorkRow` case "user"). */
export function MidTurnMessage({ steered, parts, at, seq, id, pinThreadId, threadId }: { steered?: boolean; parts: ContentPart[]; at: string; seq?: number; id?: string; pinThreadId?: string; threadId?: string }) {
  // Inside a work group the stem runs past the message (`../tree`).
  const tree = useTreeSlot()
  return (
    <div paintTransform={tree.rise} style={{ position: 'relative', paddingTop: 12, paddingBottom: 16 }}>
      <UserBubble steered={steered} parts={parts} at={at} id={id} seq={seq} pinThreadId={pinThreadId} threadId={threadId} />
      {tree.lines}
    </div>
  )
}
