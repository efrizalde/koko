import { Button } from '../kit/Button.tsx'
import { useEnvironment } from './environment.ts'
// Connection chrome (`App.tsx` `ConnectionBanner` and `Welcome` in the desktop):
//
// - the banner over the content card while the daemon connection is lost:
//   "Reconnecting to {env}…" with a spinner, or the error with a Reconnect
//   button once the transport has given up;
// - the Welcome screen while the first connection is made ("Connecting to
//   {env}"), when the environment is unavailable, and when there is nothing to
//   open yet ("Add a project to begin").
//
// The banner slides in 4px and fades over 200 ms (ease-out) and leaves in 120 ms,
// both by paint (`Presence`: no layout or render per frame). Under Reduce Motion it
// only fades. The spinner uses the shared loader clock, which parks while it is not
// on screen.
import type { PaintTransformProps } from '@gpuix/native/host'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { restartLive } from '../nav/live.ts'
import { describe } from '../problems/describe.ts'
import { EASE } from '../motion/kit.tsx'
import { Presence } from '../motion/Presence.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { useWebOcclusionRef } from '../native/web-occlusion.ts'
import { useLoopRunning, useLoopVisibility } from '../native/loop-visibility.ts'
import { ISLAND, NATIVE_PAINT_ANIMATIONS, useLoaderStep } from '../MatrixLoader.tsx'
import { connect, getClient, getState, resetClient, selectThread, set, useApp } from '../state.ts'
import { ink, Label, LOGO_SVG, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { isCompleted, useFlow } from '../onboarding/flow.ts'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { frostBackdrop, frostFill, useGlass } from '../platform/glass.ts'
import { recoverSettings, settingsRejection, setSettingsRejection, subscribeSettingsRejection } from './settingsRecovery.ts'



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

/** The desktop spinner: a continuous rotating arc over a stationary faint ring. */
const SPINNER_RING='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-opacity="0.2" stroke-width="1.6"/></svg>'
const SPINNER_ARC='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>'
export function Spinner({ size = 14, color }: { size?: number; color: string }) {
  return NATIVE_PAINT_ANIMATIONS ? <ContinuousSpinner size={size} color={color} /> : <LegacySpinner size={size} color={color} />
}
const LEGACY_SPINNER = Array.from({ length: 8 }, (_, i) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6" stroke="#000" stroke-opacity="0.2" stroke-width="1.6"/><path d="M14 8a6 6 0 0 0-6-6" stroke="#000" stroke-width="1.6" stroke-linecap="round" transform="rotate(${i * 45} 8 8)"/></svg>`)
function LegacySpinner({ size, color }: { size: number; color: string }) {
  const loop = useLoopVisibility(!REDUCED_MOTION)
  const step = useLoaderStep(loop.visible)
  return <svg ref={loop.ref} source={LEGACY_SPINNER[step]!} style={{width:size,height:size,color,flexShrink:0}} />
}
function ContinuousSpinner({ size, color }: { size: number; color: string }) {
  const loop = useLoopRunning(!REDUCED_MOTION)
  return <div ref={loop.ref} {...ISLAND} style={{ width: size, height: size, position: 'relative', flexShrink: 0, pointerEvents: 'none' }}>
    <svg source={SPINNER_RING} style={{ width: size, height: size, color, pointerEvents: 'none' }} />
    <svg {...(loop.running ? {paintAnimation:{kind:"rotate",cycleMs:1300}} : {})} source={SPINNER_ARC} style={{ position: 'absolute', left: 0, top: 0, width: size, height: size, color, pointerEvents: 'none' }} />
  </div>
}

/** The banner's entrance: 4px down into place over 200 ms ease-out (opacity only under Reduce Motion). */
const BANNER_ENTER = (): PaintTransformProps | undefined => {
  if (!PATCHED_NATIVE) return undefined
  const ease = [...EASE.out] as [number, number, number, number]
  if (REDUCED_MOTION) return { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: 0.2, ease } }
  return { initial: { opacity: 0, translateY: -4 }, animate: { opacity: 1, translateY: 0 }, transition: { duration: 0.2, ease } }
}
const BANNER_EXIT = { to: { opacity: 0, translateY: -4 }, duration: 0.12, ease: EASE.out } as const

/** Mount once inside the content card; it overlays the top of the card. */
export function ConnectionBanner() {
  const { name: NAME, local } = useEnvironment()
  const t = useTheme()
  const g = useGlass()
  const status = useApp((s) => s.status)
  const detail = useApp((s) => s.statusDetail)
  const rejection = useSyncExternalStore(subscribeSettingsRejection, settingsRejection)
  const failure = rejection ? `Settings file rejected: ${rejection.diagnosis.reason}` : failureLine(detail, NAME, local)
  const show = status === 'reconnecting' || status === 'failed'
  const occludeRef = useWebOcclusionRef(10, show)
  // `Presence` keeps what the banner said last, so it can finish leaving with its own words.
  const failed = status === 'failed'
  return (
    <div
      testId="connection-banner"
      role="status"
      style={{ position: 'absolute', top: 56, left: 12, right: 12, display: 'flex', justifyContent: 'center', pointerEvents: 'none' }}
    >
      <Presence show={show} enter={BANNER_ENTER()} exit={BANNER_EXIT} style={{ flexDirection: 'row' }}>
      <div
        ref={occludeRef}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          maxWidth: 576,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 8,
          paddingBottom: 8,
          position: 'relative',
          borderRadius: 10,
          borderWidth: 1,
          borderColor: g.on ? g.frostRim : t.border,
          backgroundColor: frostFill(g, 'menus', t.popover, 'frostMenu'),
          ...(g.on ? {} : { boxShadow: { offsetX: 0, offsetY: 20, blurRadius: 25, spreadRadius: -5, color: 'rgba(0, 0, 0, 0.1)' } }),
        }}
        backdrop={frostBackdrop(g, 'menus', 10)}
      >
        <GlassEdge radius={10} color={g.frostHighlight} />
        {failed ? (
          <>
            <div style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, backgroundColor: t.red }} />
            <Label color={t.text} size={13} lineHeight={21} style={{ flexShrink: 1, minWidth: 0 }}>
              {failure}
            </Label>
            <ReconnectButton />
          </>
        ) : (
          <>
            <Spinner size={12} color={t.text} />
            <Label color={t.text} size={13} lineHeight={21} style={{ flexShrink: 1, minWidth: 0 }}>
              {`Reconnecting to ${NAME}…`}
            </Label>
          </>
        )}
      </div>
      </Presence>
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
  // `DelayedSpinner`: a quick connection never flashes a spinner.
  useEffect(() => {
    if (kind !== 'connecting') return
    const timer = setTimeout(() => setShown(true), 400)
    return () => clearTimeout(timer)
  }, [kind])
  const logo = ink(t, 0.8)
  return (
    <div
      testId="welcome"
      style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: 16, paddingLeft: 24, paddingRight: 24 }}
    >
      <svg source={LOGO_SVG} style={{ width: 40, height: 40, color: logo }} />
      {kind === 'connecting' ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{ display: 'flex', width: 13, height: 13, alignItems: 'center', justifyContent: 'center' }}>
            {shown && <Spinner size={13} color={t.textSecondary} />}
          </div>
          <Label color={t.textSecondary} size={12} lineHeight={16}>
            {`Connecting to ${NAME}`}
          </Label>
        </div>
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
 * the daemon is down (#84), else the plain line. Declining leaves the file untouched. */
function Unavailable() {
  const t = useTheme()
  const rejection = useSyncExternalStore(subscribeSettingsRejection, settingsRejection)
  const [phase, setPhase] = useState<'idle' | 'confirming' | 'busy' | 'done'>('idle')
  const [backup, setBackup] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  if (!rejection) return (
    <Label color={t.textSecondary} size={14} lineHeight={20}>
      This environment is unavailable. Reconnect or choose another machine.
    </Label>
  )
  const { diagnosis } = rejection
  const recover = async () => {
    setPhase('busy'); setError(null)
    try {
      const result = await recoverSettings(rejection)
      setBackup(result.backup); setPhase('done')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure)); setPhase('idle')
    }
  }
  return (
    <div testId="settings-rejected" style={{ display: 'flex', flexDirection: 'column', gap: 10, width: 480, maxWidth: '100%', paddingLeft: 20, paddingRight: 20, paddingTop: 18, paddingBottom: 16, borderRadius: 12, borderWidth: 1, borderColor: t.border, backgroundColor: t.popover }}>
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
            <Button testId="settings-recover-confirm" variant="primary" busy={phase === 'busy'} onClick={() => void recover()}>Back up and reset</Button>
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
