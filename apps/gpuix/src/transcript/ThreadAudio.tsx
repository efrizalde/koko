// An audio file in an agent reply (`[voice](out/voice.mp3)`, `![Voice](out/voice.mp3)` or `<audio>`): MP3, WAV,
// M4A, OGG, OPUS or FLAC. It plays in a compact card whose strip is the daemon page's native `<audio controls>`
// (play and pause, scrubber, elapsed and total time, replay after the end), streamed by byte range from the
// thread's own machine through the same ticket routes as video (`thread_video.rs`), so a file on another machine
// streams from that machine instead of downloading first. One clip plays at a time across audio and video (the
// shared active slot), and stopping or unmounting destroys the web view.
//
// Linux (the WPE web view is built without GStreamer) and a machine whose daemon predates the media routes open
// the file in the system's player instead, and the card says so.
import { useEffect, useId } from 'react'
import { audioReference } from '../../../../packages/koko-client/src/responseImages.ts'
import { formatBytes } from '../../../../packages/koko-client/src/machineUtilities.ts'
import { glyph, Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'
import { Rise } from '../motion/kit.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { webHost } from '../native/webview.ts'
import { openTarget, osLabels } from '../platform/os.ts'
import { actOnThreadFile } from './threadFiles.ts'
import { muted } from './kit.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { activateInlineVideo, audioFailure, deactivateInlineVideo, InlineMediaFrame, useActiveInlineVideo, useMediaInfo } from './ThreadVideo.tsx'

const PLAY = glyph('play')
const CARD_WIDTH = 440
const STRIP_HEIGHT = 44

/** Why a clip cannot play inline here, in one short line under its name; empty when it can. */
export function audioFallbackReason(kind: 'local' | 'remote', opts: { platform?: NodeJS.Platform; webAvailable?: boolean; legacy?: boolean } = {}): string {
  const platform = opts.platform ?? process.platform, webAvailable = opts.webAvailable ?? webHost.available
  if (opts.legacy) return 'Update Koko on that machine to play here'
  if (platform === 'linux' || !webAvailable) return kind === 'remote' ? 'Opens in browser' : 'Opens in system player'
  return ''
}

/** Accessible name for the card's main control when it cannot play inline: it opens the clip elsewhere, so it is not Play. */
export function audioOpenLabel(kind: 'local' | 'remote', title: string): string {
  return kind === 'remote' ? `Open ${title} in browser` : `Open ${title} in system player`
}

const reference = (source: string) => source.replace(/^<(.*)>$/, '$1')
const baseName = (value: string) => value.split(/[\\/]/).pop() || value

/** The card a reply's audio reference shows: play in place where this computer can, the system player where it cannot. */
export function ThreadAudio({ threadId, source, alt, isAudio = false }: { threadId: string | null; source: string; alt: string; isAudio?: boolean }) {
  const t = useTheme()
  const c = useControls()
  const slotId = useId()
  const playing = useActiveInlineVideo(slotId)
  const cleanSource = reference(source).trim()
  const parsed = audioReference(source)
  const audio = parsed ?? (isAudio && /^https?:\/\//i.test(cleanSource) ? { kind: 'remote' as const, value: cleanSource } : null)
  const local = audio?.kind === 'local' ? cleanSource : null
  const info = useMediaInfo(threadId, local, audioFailure)
  // Playback stops when the row unmounts: the frame's cleanup destroys the web view, this frees the shared slot.
  useEffect(() => () => deactivateInlineVideo(slotId), [slotId])
  if (!audio) return null
  const urlName = (() => {
    if (audio.kind !== 'remote') return baseName(audio.value)
    try { return baseName(new URL(audio.value).pathname) || 'Audio' } catch { return 'Audio' }
  })()
  const name = info.info?.name ?? urlName
  const title = alt && alt !== 'Audio' ? alt : name
  const detailName = title !== name ? name : ''
  const canInline = process.platform !== 'linux' && webHost.available && (audio.kind === 'remote' || (!!threadId && !!local && !info.legacy))
  const fallback = canInline ? '' : audioFallbackReason(audio.kind, { legacy: info.legacy })
  const failure = info.failure
  const canOpen = audio.kind === 'remote' || (!!threadId && !!local)
  // Size and the fallback reason stay readable on the one detail line; the file name is what truncates.
  const detailMeta = [info.info ? formatBytes(info.info.size) : '', fallback, canOpen ? '' : 'This audio cannot be opened here'].filter(Boolean).join(' · ')
  // On failure the main control is disabled, so Play stays its name and the external control below is the open path.
  const primaryLabel = canInline || failure ? `Play ${title}` : audioOpenLabel(audio.kind, title)
  const openExternal = () => {
    deactivateInlineVideo(slotId)
    if (audio.kind === 'remote') void openTarget(audio.value)
    else if (threadId && local) void actOnThreadFile(threadId, local, 'open')
  }
  const play = () => {
    if (failure || !canOpen) return
    if (canInline) activateInlineVideo(slotId)
    else openExternal()
  }
  const iconButton = (testId: string, label: string, icon: Parameters<typeof Icon>[0]['source'], onPress: () => void) => (
    <Tip label={label} side="bottom" size={24}>
      <div testId={testId} role="button" aria-label={label} tabIndex={0} onClick={onPress}
        onKeyDown={(e: { key?: string; preventDefault(): void }) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); onPress() } }}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, borderRadius: 6, cursor: 'pointer', flexShrink: 0, hover: { backgroundColor: t.buttonTertiaryHover }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }}>
        <Icon source={icon} size={12} color={t.iconSecondary} />
      </div>
    </Tip>
  )
  return <Rise kind="row">
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', maxWidth: CARD_WIDTH, marginTop: 12, marginBottom: 12, borderRadius: 12, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.codeSurface, overflow: 'hidden', position: 'relative' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingLeft: 12, paddingRight: 10, paddingTop: 12, paddingBottom: 12, minWidth: 0 }}>
        {playing && !failure
          ? <div testId="thread-audio-stop" role="button" aria-label={`Stop ${title}`} tabIndex={0} onClick={() => deactivateInlineVideo(slotId)}
              onKeyDown={(e: { key?: string; preventDefault(): void }) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); deactivateInlineVideo(slotId) } }}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 36, height: 36, borderRadius: 18, backgroundColor: t.text, cursor: 'pointer', flexShrink: 0, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 2 } }}>
              <Icon source={N.x} size={14} color={t.surface} />
            </div>
          : <div testId="thread-audio" role="button" aria-label={primaryLabel} aria-disabled={!!failure || !canOpen} tabIndex={0} onClick={play}
              onKeyDown={(e: { key?: string; preventDefault(): void }) => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); play() } }}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 36, height: 36, borderRadius: 18, backgroundColor: t.text, cursor: failure || !canOpen ? 'default' : 'pointer', flexShrink: 0, opacity: failure || !canOpen ? 0.45 : 1, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 2 } }}>
              <Icon source={PLAY} size={15} color={t.surface} />
            </div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <Label color={t.text} size={13} weight={500} truncate>{title}</Label>
          {failure
            ? <Label color={muted(t)} size={12} lineHeight={16}>{failure.reason}</Label>
            : (detailName || detailMeta) && <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                {detailName && <Label color={muted(t)} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>{detailName}</Label>}
                {detailMeta && <Label color={muted(t)} size={12} lineHeight={16} truncate style={{ flexShrink: 0 }}>{detailName ? `· ${detailMeta}` : detailMeta}</Label>}
              </div>}
        </div>
        {failure && failure.retryable && <Button size="sm" testId="thread-audio-retry" onClick={info.retry}>Retry</Button>}
        {failure && threadId && local && <Button variant="ghost" size="sm" testId="thread-audio-reveal" onClick={() => void actOnThreadFile(threadId, local, 'reveal')}>{osLabels().reveal.replace('Reveal', 'Show')}</Button>}
        {/* One action, one control: when inline play is unavailable the main control already opens externally,
            so the quiet icon only appears beside inline play, or on failure where the main control is disabled. */}
        {canOpen && (canInline || failure) && iconButton('thread-audio-external', 'Open externally', A.openFileExternal, openExternal)}
      </div>
      {playing && !failure && (
        <div style={{ height: STRIP_HEIGHT, borderTopWidth: 1, borderColor: t.borderLight, position: 'relative' }}>
          <InlineMediaFrame slotId={slotId} threadId={threadId} video={audio} label={title} media="audio" />
        </div>
      )}
    </div>
  </Rise>
}
