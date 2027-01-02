import { Stars, Working } from '../kit/Working.tsx'
import { Button } from '../kit/Button.tsx'
import { PixelLogo } from '../kit/PixelMark.tsx'
import { useEnvironment } from './environment.ts'
import { shieldPriority, shieldState, type ShieldState } from './shield.ts'
// Connection chrome (`App.tsx` `ConnectionShield` and `Welcome` in the desktop):
//
// - the shield over the whole window while the daemon connection is lost: every
//   click is stopped (pages, menus, dialogs and settings all read the daemon;
//   What's new and the crash report do not, and stay usable over it),
//   and a centred card says "Reconnecting to {env}" over the sparkles, or the
//   error with a Reconnect button once the transport has given up;
// - the Welcome screen while the first connection is made ("Connecting to
//   {env}"), when the environment is unavailable, and when there is nothing to
//   open yet ("Add a project to begin").
//
// The shield holds 300 ms before its scrim fades in over 200 ms (a blip never
// flashes it), the card rises 6px as it fades, and both leave in 150 ms, all by
// paint (no layout or render per frame). Under Reduce Motion they only fade.
import type { PaintTransformProps } from '@gpuix/native/host'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useDialog } from '../dialogs/store.ts'
import { restartLive } from '../nav/live.ts'
import { useWhatsNew } from '../platform/whatsNew.ts'
import { describe } from '../problems/describe.ts'
import { EASE } from '../motion/kit.tsx'
import { usePresence, useReturnFocus, WindowSized } from '../kit/AlertDialog.tsx'
import { TITLEBAR } from '../nav/TitleBar.tsx'
import { useWindowControlsLayout } from '../nav/WindowControls.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { useWebOcclusionRef } from '../native/web-occlusion.ts'
import { connect, getClient, getState, resetClient, selectThread, set, useApp } from '../state.ts'
import { ink, Label, LOGO_SVG, REDUCED_MOTION, useMaterial, useTheme } from '../ui.tsx'
import { isCompleted, useFlow } from '../onboarding/flow.ts'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { frostBackdrop, frostFill, useGlass } from '../platform/glass.ts'
import { recoverSettings, settingsRejection, setSettingsRejection, subscribeSettingsRejection } from './settingsRecovery.ts'
import { releasePage, startupDiagnostics, startupFailure, subscribeStartupFailure, type StartupFailure } from './startupRecovery.ts'
import { compareVersions } from './platform.ts'
import { canCheckForUpdates, checkForAppUpdate, installAppUpdate, useAppUpdate } from '../platform/update.ts'
import { openExternal } from '../settings/external.ts'
import { copyText } from '../transcript/store.ts'
import { quitOtherWindows } from '../windows/registry.ts'
import { useDetails } from '../kit/Problem.tsx'
import { settingsRecoverySpoken } from './settingsRecoverySpoken.ts'



/** Reconnect after the transport gave up: a fresh client re-reads the port and token (the daemon may have restarted). */
export async function reconnect() {
  const reopen = getState().selectedId
  resetClient()
  set({ status: 'connecting', statusDetail: null })
  await connect()
  const client = getClient()
  if (!client) return
  restartLive()
  if (!reopen) return
  if (client.status === 'open') { void selectThread(reopen); return }
  const stop = client.onStatus((status) => {
    if (status !== 'open') return
    stop()
    void selectThread(reopen)
  })
}

/** A short blip never flashes the scrim: it holds this long before fading in. Clicks are stopped from the first frame. */
const REVEAL_DELAY = 0.3
const FADE_IN = 0.2
const FADE_OUT = 0.15
const swallow = () => {}
/** No backing of its own: the scrim paints its true alpha over the window (as toasts and the zoom pill do). */
const CLEAR = { blur: 0 }

/**
 * Freezes the window while the daemon connection is lost (`shieldState`): a scrim over everything but the window's own
 * buttons, with a centred card that says what is happening, or why it stopped and how to reconnect. The title bar stays a
 * drag region. Mount once at the window root; `paused` holds it back (the first-run flow owns the window then).
 */
export function ConnectionShield({ paused = false }: { paused?: boolean }) {
  const status = useApp((s) => s.status)
  const loaded = useApp((s) => s.listsLoaded)
  const state = shieldState(status, loaded)
  const block = state.block && !paused
  const presence = usePresence(block, FADE_OUT * 1000)
  // What the shield said last, so it can finish leaving with its own words.
  const [card, setCard] = useState(state.card)
  if (block && state.card !== card) setCard(state.card)
  const dialog = useDialog()?.kind
  const localDialog = !!useWhatsNew() || dialog === 'crash' || dialog === 'report'
  // A reconnect while a local dialog is open must not pull focus out of it.
  useReturnFocus((block && !!card) || localDialog)
  if (!presence.mounted) return null
  // The stock native gives an anchored layer an opaque backing, so a card-less click guard there would black out the Welcome screen.
  if (!card && !PATCHED_NATIVE) return null
  return <WindowSized>{(size) => <ShieldLayers size={size} card={card} localDialog={localDialog} phase={presence.phase} gen={presence.gen} done={presence.done} />}</WindowSized>
}
/** The former top banner's name, for the labs that still mount it. */
export const ConnectionBanner = ConnectionShield

function ShieldLayers({ size, card, localDialog, phase, gen, done }: {
  size: { width: number; height: number }
  card: ShieldState['card']
  localDialog: boolean
  phase: 'enter' | 'exit'
  gen: number
  done: (event: { motionGeneration?: number }) => void
}) {
  const t = useTheme()
  const fills = useMaterial()
  const { leading, trailing } = useWindowControlsLayout()
  // The reveal belongs to the mount: a later change (failed → reconnecting) swaps the card in place.
  const first = useRef(gen).current
  const delay = card === 'failed' ? 0 : REVEAL_DELAY
  // Without a card (the first connection, under the Welcome screen) the shield only stops clicks. The stock native
  // cannot show the window through a layer, so there the scrim is the window's own fill instead of a dimming wash.
  const tint = !card ? 'rgba(0, 0, 0, 0.004)'
    : !PATCHED_NATIVE ? fills.frame
    : t.variant === 'dark' ? 'rgba(0, 0, 0, 0.45)' : 'rgba(250, 250, 250, 0.6)'
  const fade = (lift: boolean): PaintTransformProps | undefined => {
    if (!PATCHED_NATIVE) return undefined
    const ease = [...EASE.out] as [number, number, number, number]
    const away = { opacity: 0, translateY: lift && !REDUCED_MOTION ? 6 : 0, scale: lift && !REDUCED_MOTION ? 0.98 : 1 }
    const here = { opacity: 1, translateY: 0, scale: 1 }
    if (phase === 'exit') return { initial: false, animate: away, transition: { duration: FADE_OUT, ease }, generation: gen }
    return { initial: gen === first ? away : false, animate: here, transition: { duration: FADE_IN, delay: gen === first ? delay : 0, ease }, generation: gen }
  }
  const exiting = phase === 'exit' ? { pointerEvents: 'none' as const } : {}
  // Native web views (previews, pages) draw above the window, so they are dimmed and stopped under the scrim as well:
  // input only while there is no card, and not once the shield is leaving.
  const occludeRef = useWebOcclusionRef(0, phase === 'enter', card ? (t.variant === 'dark' ? 0.45 : 0.25) : 0, !card)
  const priority = shieldPriority(card, localDialog)
  // A local dialog keeps the keyboard. The card is keyed on this, so it takes focus once the dialog closes: a tick
  // later, after the dialog has given focus back to the frozen page.
  const [cardFocus, setCardFocus] = useState(!localDialog)
  useEffect(() => {
    const timer = setTimeout(() => setCardFocus(!localDialog), 0)
    return () => clearTimeout(timer)
  }, [localDialog])
  const stripWidth = Math.max(0, size.width - leading - trailing)
  return (
    <>
      {/* The title bar: it still drags the window, and the window's own buttons stay free. */}
      <anchored backdrop={CLEAR} position={{ x: leading, y: 0 }} fit="snap" snapMargin={0} deferred occlude priority={priority}>
        <div windowDrag onMouseDown={swallow} onClick={swallow} paintTransform={fade(false)} style={{ width: stripWidth, height: TITLEBAR, backgroundColor: tint, ...exiting }} />
      </anchored>
      <anchored backdrop={CLEAR} position={{ x: 0, y: TITLEBAR }} fit="snap" snapMargin={0} deferred occlude priority={priority}>
        <div
          ref={occludeRef}
          testId="connection-shield"
          onMouseDown={swallow}
          onClick={swallow}
          paintTransform={fade(false)}
          {...(PATCHED_NATIVE ? { onMotionComplete: (event: { motionGeneration?: number }) => { if (phase === 'exit' && event.motionGeneration === gen) done(event) } } : {})}
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: size.width, height: Math.max(0, size.height - TITLEBAR), paddingBottom: TITLEBAR, backgroundColor: tint, ...exiting }}
        >
          {card && <div paintTransform={fade(true)} style={{ display: 'flex' }}><ShieldCard key={cardFocus ? 'top' : 'under'} card={card} focus={cardFocus} width={Math.min(400, size.width - 32)} /></div>}
        </div>
      </anchored>
    </>
  )
}

/** The card in the middle of the frozen window: the logo and sparkles while reconnecting, the reason and Reconnect once it gave up. */
function ShieldCard({ card, focus, width }: { card: 'reconnecting' | 'failed'; focus: boolean; width: number }) {
  const { name: NAME, local } = useEnvironment()
  const t = useTheme()
  const g = useGlass()
  const detail = useApp((s) => s.statusDetail)
  const rejection = useSyncExternalStore(subscribeSettingsRejection, settingsRejection)
  const failure = rejection ? `Settings file rejected: ${rejection.diagnosis.reason}` : failureLine(detail, NAME, local)
  const failed = card === 'failed'
  // The card is cut clean out of a web view under it (the scrim only dims one).
  const occludeRef = useWebOcclusionRef(16)
  return (
    <div
      ref={occludeRef}
      testId="connection-banner"
      role="status"
      tabIndex={0}
      autoFocus={focus}
      backdrop={frostBackdrop(g, 'menus', 16)}
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 10,
        width,
        paddingLeft: 24,
        paddingRight: 24,
        paddingTop: 22,
        paddingBottom: 20,
        position: 'relative',
        borderRadius: 16,
        borderWidth: 1,
        borderColor: g.on ? g.frostRim : t.border,
        backgroundColor: frostFill(g, 'menus', t.popover, 'frostMenu'),
        ...(g.on ? {} : { boxShadow: { offsetX: 0, offsetY: 16, blurRadius: 40, spreadRadius: -12, color: t.variant === 'dark' ? 'rgba(0, 0, 0, 0.6)' : 'rgba(0, 0, 0, 0.18)' } }),
      }}
    >
      <GlassEdge radius={16} color={g.frostHighlight} />
      <div style={{ display: 'flex', width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }}>
        {failed
          ? <div style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: t.red }} />
          : <PixelLogo />}
      </div>
      <Label color={t.text} size={15} lineHeight={20} weight={600} style={{ textAlign: 'center' }}>
        {failed ? `Can’t reach ${NAME}` : `Reconnecting to ${NAME}`}
      </Label>
      <Label color={t.textSecondary} size={13} lineHeight={19} style={{ textAlign: 'center', width: '100%' }}>
        {failed ? failure : 'Koko is paused until the connection is back.'}
      </Label>
      <div style={{ display: 'flex', paddingTop: 6 }}>{failed ? <ReconnectButton /> : <Stars />}</div>
    </div>
  )
}

/** What the banner says once the transport gave up: the outcome and what to do, never the transport's own text (that stays in `statusDetail`). */
export function failureLine(detail: string | null, name: string, local: boolean): string {
  const view = describe(new Error(detail ?? ''), { action: `connect to ${name}`, ...(local ? {} : { machine: name }) })
  return view.kind === 'internal' ? `Couldn’t connect to ${name}. Check that Koko is running there, then reconnect.` : `${view.title}. ${view.body}`
}

function ReconnectButton() {
  return <Button testId="connection-reconnect" size="sm" onClick={reconnect} style={{ pointerEvents: 'auto' }}>Reconnect</Button>
}

export type WelcomeKind = 'connecting' | 'unavailable' | 'empty'

/** Which Welcome screen the window shows, if any: nothing once there is a workspace to show. */
export function useWelcome(): WelcomeKind | null {
  const status = useApp((s) => s.status)
  const loaded = useApp((s) => s.listsLoaded)
  const nothing = useApp((s) => s.projects.length === 0 && s.threads.length === 0 && s.selectedId === null)
  // A first run is the onboarding's (`onboarding/`); once it ended, an empty window is the Draft (a free chat), not this screen.
  const finished = useFlow((s) => s.finished || s.open) || isCompleted()
  if (!loaded) return status === 'failed' || status === 'closed' ? 'unavailable' : 'connecting'
  return status === 'open' && nothing && !finished ? 'empty' : null
}

/** The first line of a fresh window: before the daemon answers, and before any project exists. */
export function Welcome({ kind }: { kind: WelcomeKind }) {
  const { name: NAME } = useEnvironment()
  const t = useTheme()
  const [shown, setShown] = useState(false)
  // A quick connection never flashes a loader.
  useEffect(() => {
    if (kind !== 'connecting') return
    const timer = setTimeout(() => setShown(true), 400)
    return () => clearTimeout(timer)
  }, [kind])
  return (
    <div
      testId="welcome"
      style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: 16, paddingLeft: 24, paddingRight: 24 }}
    >
      {kind === 'connecting' ? <PixelLogo /> : <svg source={LOGO_SVG} style={{ width: 40, height: 40, color: ink(t, 0.8) }} />}
      {kind === 'connecting' ? (
        <div style={{ display: 'flex', height: 18 }}>{shown && <Working label={`Connecting to ${NAME}`} />}</div>
      ) : kind === 'unavailable' ? (
        <Unavailable />
      ) : (
        <>
          <Label color={ink(t, 0.95)} size={30} lineHeight={34.5}>
            Add a project to begin
          </Label>
          <div style={{ display: 'flex', width: 384, maxWidth: '100%' }}>
            <Label color={ink(t, 0.58 * 0.7)} size={12} lineHeight={16} style={{ textAlign: 'center', width: '100%' }}>
              Koko runs coding agents inside your repositories. Pick a folder and start a thread.
            </Label>
          </div>
        </>
      )}
    </div>
  )
}

/** The unavailable startup surface: the settings diagnosis with its recovery offer when that is why
 * the daemon is down (#84), else the plain line. Declining leaves the file untouched. The card mounts
 * with its words and its settled lines are plain labels, so one polite live region speaks them
 * (`settingsRecoverySpoken.ts`); the busy spinner is decorative beside it. */
function Unavailable() {
  const t = useTheme()
  const rejection = useSyncExternalStore(subscribeSettingsRejection, settingsRejection)
  const [phase, setPhase] = useState<'idle' | 'confirming' | 'busy' | 'done'>('idle')
  const [backup, setBackup] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const failed = useSyncExternalStore(subscribeStartupFailure, startupFailure)
  const [attempt, setAttempt] = useState(0)
  const [spoken, setSpoken] = useState('')
  const recovering = useRef(false)
  const line = !rejection ? settingsRecoverySpoken({ phase: 'unavailable' })
    : phase === 'done' && backup ? settingsRecoverySpoken({ phase: 'done', backup })
    : phase === 'busy' ? settingsRecoverySpoken({ phase: 'busy' })
    : phase === 'confirming' ? settingsRecoverySpoken({ phase: 'confirming' })
    : error ? settingsRecoverySpoken({ phase: 'failed', error })
    : settingsRecoverySpoken({ phase: 'idle', reason: rejection.diagnosis.reason })
  const lineKey = `${phase}:${attempt}:${line}`
  // Clearing first makes the opening line speak after mount, and a repeat
  // failure with the same words speak again through the busy line.
  useEffect(() => {
    setSpoken('')
    const timer = setTimeout(() => setSpoken(line), 50)
    return () => clearTimeout(timer)
  }, [lineKey, line])
  const announcer = (
    <div testId="settings-recovery-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  )
  if (!rejection && failed) return <StartupFailed failure={failed} />
  if (!rejection) return (
    <>
      {announcer}
      <Label color={t.textSecondary} size={14} lineHeight={20}>
        This environment is unavailable. Reconnect or choose another machine.
      </Label>
    </>
  )
  const { diagnosis } = rejection
  const recover = async () => {
    if (recovering.current) return
    recovering.current = true
    setAttempt((count) => count + 1)
    setPhase('busy'); setError(null)
    try {
      const result = await recoverSettings(rejection)
      setBackup(result.backup); setPhase('done')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure)); setPhase('idle')
    } finally {
      recovering.current = false
    }
  }
  return (
    <div testId="settings-rejected" style={{ display: 'flex', flexDirection: 'column', gap: 10, width: 480, maxWidth: '100%', paddingLeft: 20, paddingRight: 20, paddingTop: 18, paddingBottom: 16, borderRadius: 12, borderWidth: 1, borderColor: t.border, backgroundColor: t.popover }}>
      {announcer}
      <Label color={t.text} size={15} lineHeight={20} weight={600}>Koko cannot start: settings file rejected</Label>
      <Label color={t.textSecondary} size={13} lineHeight={19}>{diagnosis.reason}</Label>
      <Label color={t.textSecondary} size={12} lineHeight={17} style={{ overflowWrap: 'anywhere' } as never}>{diagnosis.path}</Label>
      {diagnosis.detail && <Label color={t.textSecondary} size={12} lineHeight={17}>{`Detail: ${diagnosis.detail}`}</Label>}
      {phase === 'done' && backup ? (
        <>
          <Label color={t.text} size={13} lineHeight={19} style={{ overflowWrap: 'anywhere' } as never}>
            {`Moved the rejected settings to ${backup} and wrote default settings. Restore the backup by copying it back over settings.json.`}
          </Label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
            <Button testId="settings-recovered-reconnect" variant="primary" onClick={() => { setSettingsRejection(null); void reconnect() }}>Reconnect</Button>
          </div>
        </>
      ) : phase === 'confirming' || phase === 'busy' ? (
        <>
          <Label color={t.textSecondary} size={13} lineHeight={19}>
            Move the rejected file aside as a timestamped backup and start with default settings? The backup keeps the
            rejected file unchanged so you can restore or diff it. Provider sign-ins and this machine’s identity are
            stored separately and are not touched.
          </Label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
            <Button testId="settings-recover-cancel" variant="ghost" disabled={phase === 'busy'} onClick={() => setPhase('idle')}>Cancel</Button>
            <Button testId="settings-recover-confirm" variant="primary" busy={phase === 'busy'} busyLabel={null} onClick={() => void recover()}>Back up and reset</Button>
          </div>
        </>
      ) : (
        <>
          {error && <Label color={t.red} size={13} lineHeight={19}>{error}</Label>}
          <Label color={t.textSecondary} size={13} lineHeight={19}>
            Fix the file, then reconnect. Or move it aside as a backup and start with default settings.
          </Label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
            <Button testId="settings-rejected-reconnect" variant="secondary" onClick={() => void reconnect()}>Reconnect</Button>
            <Button testId="settings-recover" variant="primary" onClick={() => setPhase('confirming')}>Back up and reset</Button>
          </div>
        </>
      )}
    </div>
  )
}

/** Koko's background service didn't start on this computer (#343): the error, and four ways out that need no
 * daemon. An update only ever moves forward, so a newer release is offered as an update and the last version that
 * started as its release page. */
function StartupFailed({ failure }: { failure: StartupFailure }) {
  const t = useTheme()
  const update = useAppUpdate((s) => s)
  const [copied, setCopied] = useState(false)
  useEffect(() => { if (canCheckForUpdates()) void checkForAppUpdate() }, [])
  const newer = update.version && compareVersions(update.version, failure.version) > 0 ? update.version : null
  const older = failure.lastStarted && compareVersions(failure.lastStarted, failure.version) < 0 ? failure.lastStarted : null
  const installing = update.phase === 'installing' || update.downloading
  const view = describe(failure.error, { action: 'start Koko' })
  const details = useDetails(view.detail, 'startup-failed')
  const copy = () => { void copyText(startupDiagnostics(failure)).then((ok) => { if (ok) setCopied(true) }) }
  const quit = () => { void quitOtherWindows(2000).catch(() => []).finally(() => process.exit(0)) }
  return (
    <div testId="startup-failed" style={{ display: 'flex', flexDirection: 'column', gap: 10, width: 480, maxWidth: '100%', paddingLeft: 20, paddingRight: 20, paddingTop: 18, paddingBottom: 16, borderRadius: 12, borderWidth: 1, borderColor: t.border, backgroundColor: t.popover }}>
      <Label color={t.text} size={15} lineHeight={20} weight={600}>{`Koko ${failure.version} couldn’t start`}</Label>
      <Label color={t.textSecondary} size={13} lineHeight={19}>{view.body}</Label>
      {(newer || older) && (
        <Label color={t.textSecondary} size={13} lineHeight={19}>
          {newer ? `Koko ${newer} is out. Updating may fix this.` : `Koko ${older} started on this computer. You can download it again.`}
        </Label>
      )}
      <div style={{ alignSelf: 'flex-start', marginLeft: -8 }}>{details.toggle}</div>
      {details.box}
      {update.error && update.errorKind === 'install' && <Label color={t.red} size={13} lineHeight={19}>{update.error}</Label>}
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
        <Button testId="startup-quit" variant="ghost" onClick={quit}>Quit</Button>
        <Button testId="startup-copy" variant="ghost" onClick={copy}>{copied ? 'Copied' : 'Copy diagnostics'}</Button>
        {older && <Button testId="startup-older" variant="secondary" onClick={() => void openExternal(releasePage(older)).catch(() => {})}>{`Get ${older}`}</Button>}
        <Button testId="startup-retry" variant={newer ? 'secondary' : 'primary'} onClick={() => void reconnect()}>Try again</Button>
        {newer && <Button testId="startup-update" variant="primary" busy={installing} onClick={() => void installAppUpdate()}>{`Update to ${newer}`}</Button>}
      </div>
    </div>
  )
}
