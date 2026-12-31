// The desktop's `views/AppUpdate.tsx` on GPUIX: the rail's update badge with its
// card (progress and retry stay in place), the once-per-version release
// announcement in the bottom-right corner, and the release details dialog.
// State and actions are `platform/update.ts`; copy and order match the desktop.
import { FencedMarkdown } from '../transcript/markdown.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useWindowSize } from '@gpuix/react'
import type { PaintTransformProps } from '@gpuix/native/host'
import { releasePresentation } from '@/lib/releaseNotes'
import { glyph, identityGlyph, Icon, ICONS } from '../icons.tsx'
import { Dialog, Tip, muted } from '../nav/overlay.tsx'
import { popoverStyle, PopupLayer, surfaceShadow } from '../composer/Menu.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { Button } from '../kit/Button.tsx'
import { withAlpha } from '../kit/Switch.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { openUrl } from '../pulls/PrStates.tsx'
import { ink, Label, LOGO_SVG, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { CARD, HarnessUpdateRow, idleKinds, UpdateCapsule, UpdateListRow, UpdateTile } from '../harnessUpdates/Rows.tsx'
import { MenuItem } from '../nav/overlay.tsx'
import { useControls } from '../kit/controls.ts'
import type { Theme } from '../theme.ts'
import { getClient, useApp } from '../state.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { compareVersions } from '../shell/platform.ts'
import { railName } from '../harnessUpdates/model.ts'
import { updateHarnesses, useUpdateRows } from '../harnessUpdates/store.tsx'
import { canCheckForUpdates, closeUpdateDetails, dismissUpdateAnnouncement, downloadAppUpdate, installAppUpdate, manualUpdateText, openUpdateDetails, remindUpdateTomorrow, useAppUpdate } from './update.ts'
import { pressTransform } from '../motion/press.ts'
import { BLUR, EASE, SCALE } from '../motion/kit.tsx'
import { Presence } from '../motion/Presence.tsx'
import { frostBackdrop, frostFill, useGlass } from './glass.ts'
import { writeClipboardText } from './os.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { GargantuaBanner, gargantuaRimColor, gargantuaVoidBg } from '../onboarding/Gargantua.tsx'
import { NOTIFICATION_INSET } from '../shell/toastPlacement.ts'
import { useWebOcclusionRef } from '../native/web-occlusion.ts'

const ICON = { download: glyph('download-04'), arrowRight: glyph('arrow-right-01'), arrowUpRight: glyph('arrow-up-right-01'), x: identityGlyph('cancel-01') }

/** `--toast-open` 350 ms / `--toast-close` 250 ms, `--toast-ease`, 16px rise, scale `--scale-medium` and a 2px blur (motion.css:68-96). */
const TOAST_HIDDEN = { opacity: 0, translateY: 16, scale: SCALE.medium, blur: BLUR.small } as const
const TOAST_ENTER = (): PaintTransformProps | undefined => PATCHED_NATIVE && !REDUCED_MOTION
  ? { initial: TOAST_HIDDEN, animate: { opacity: 1, translateY: 0, scale: 1, blur: 0 }, transition: { duration: 0.35, ease: [...EASE.smoothOut] } }
  : undefined
const TOAST_EXIT = { to: TOAST_HIDDEN, duration: 0.25, ease: EASE.smoothOut } as const

const WAITING = 'Waiting for running tasks to finish…'
const RESTART = 'Koko will restart. If tasks need to finish first, Koko will wait.'

function useUpdateLabel() {
  const phase = useAppUpdate(s => s.phase)
  const progress = useAppUpdate(s => s.progress)
  const errorKind = useAppUpdate(s => s.errorKind)
  const downloading = useAppUpdate(s => s.downloading)
  const downloaded = useAppUpdate(s => s.downloaded)
  // A deb or rpm install downloads the package for the user to install (`update.ts` `manualUpdate`).
  const manual = useAppUpdate(s => s.manual)
  // Downloading does not disable installing: choosing it queues behind the download already running.
  const busy = phase === 'installing' || phase === 'checking'
  const waiting = useAppUpdate(s => s.waitingForIdle)
  const label = waiting ? 'Waiting…' : manual ? 'Download update'
    : phase === 'installing' ? (progress === null ? 'Updating…' : `Updating… ${Math.round(progress * 100)}%`)
    : downloading ? (progress === null ? 'Downloading…' : `Downloading… ${Math.round(progress * 100)}%`)
    : downloaded ? 'Install and restart'
    : errorKind === 'install' ? 'Retry update' : 'Update and restart'
  return { busy, waiting, label, errorKind, manual, downloading, downloaded }
}

export function ReleaseArtwork({ compact = false, active = true }: { compact?: boolean; active?: boolean }) {
  const t = useTheme()
  const size = useWindowSize({ intervalMs: 250 })
  // `h-36` compact, `h-[clamp(5rem,20vh,11rem)]` in the dialog.
  const maxWidth = compact ? 352 : 576
  const width = Math.max(120, Math.min(maxWidth, size.width - 32) - 24)
  const height = compact ? 144 : Math.round(Math.min(176, Math.max(80, size.height * 0.2)))
  const voidBg = gargantuaVoidBg(t.variant)
  const logoColor = t.variant === 'dark' ? '#FFFFFF' : '#141414'
  const logoSize = compact ? 56 : Math.round(Math.min(68, height * 0.42))
  const scrimSize = Math.round(logoSize * 2.1)
  const scrimSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${scrimSize} ${scrimSize}"><defs><radialGradient id="g" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#000" stop-opacity="0.86"/><stop offset="48%" stop-color="#000" stop-opacity="0.55"/><stop offset="100%" stop-color="#000" stop-opacity="0"/></radialGradient></defs><rect width="${scrimSize}" height="${scrimSize}" fill="url(#g)"/></svg>`
  return <div style={{ display: 'flex', position: 'relative', alignItems: 'center', justifyContent: 'center', marginLeft: 12, marginRight: 12, marginTop: 12, height, flexShrink: 0, borderRadius: 16, borderWidth: 1, borderColor: gargantuaRimColor(t.variant), backgroundColor: voidBg, overflow: 'hidden', pointerEvents: 'none' }}>
    <GargantuaBanner width={width} height={height} compact={compact} active={active} testId={compact ? 'release-artwork-compact' : 'release-artwork'} />
    <svg source={scrimSvg} style={{ position: 'absolute', width: scrimSize, height: scrimSize, color: voidBg, pointerEvents: 'none' }} />
    <svg source={LOGO_SVG} style={{ position: 'relative', width: logoSize, height: logoSize, color: logoColor, pointerEvents: 'none' }} />
  </div>
}

/** The round close button over the artwork, tuned for both dark and light Gargantua voids. */
export function ArtworkClose({ label, onClick, testId }: { label: string; onClick: () => void; testId: string }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  return <IconButton testId={testId} label={label} icon={ICON.x} size="lg" color={dark ? '#ffffff' : '#141414'} onClick={onClick} style={{ position: 'absolute', right: 20, top: 20, borderRadius: 16, backgroundColor: dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(20, 20, 20, 0.08)', hover: { backgroundColor: dark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(20, 20, 20, 0.15)' }, active: { backgroundColor: dark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(20, 20, 20, 0.22)' } }} />
}

/** The card's depth without a border: a hairline ring of shadow, a close contact shadow and a soft ambient one. */
function cardShadow(t: Theme) {
  return t.variant === 'dark'
    ? [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 0.5, color: 'rgba(255, 255, 255, 0.10)' }, { offsetX: 0, offsetY: 2, blurRadius: 6, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.24)' }, { offsetX: 0, offsetY: 12, blurRadius: 32, spreadRadius: -4, color: 'rgba(0, 0, 0, 0.40)' }]
    : [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 0.5, color: 'rgba(0, 0, 0, 0.08)' }, { offsetX: 0, offsetY: 2, blurRadius: 6, spreadRadius: 0, color: 'rgba(0, 0, 0, 0.05)' }, { offsetX: 0, offsetY: 12, blurRadius: 32, spreadRadius: -4, color: 'rgba(0, 0, 0, 0.14)' }]
}

/** "Update All" in the card's header: accent text, no fill until hover. */
function UpdateAllButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  const t = useTheme()
  const c = useControls()
  return <div testId="harness-update-all" role="button" aria-label="Update All" aria-disabled={disabled || undefined} tabIndex={disabled ? -1 : 0}
    onClick={() => { if (!disabled) onClick() }} onKeyDown={(e) => { if (!disabled && (e.key === 'enter' || e.key === 'space')) onClick() }}
    paintTransform={pressTransform(!disabled, 0.96, 0.15, 0.15)}
    style={{ display: 'flex', alignItems: 'center', height: 24, paddingLeft: 6, paddingRight: 6, borderRadius: 6, cursor: disabled ? 'default' : 'pointer', ...(disabled ? {} : { hover: { backgroundColor: c.acc(0.1) }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }) }}>
    <Label color={disabled ? t.textTertiary : c.accentFg} size={13} lineHeight={18} weight={500} style={{ pointerEvents: 'none' }}>Update All</Label>
  </div>
}

function useDaemonWarning() {
  const desktop = useAppUpdate(s => s.appVersion)
  const running = useApp(s => s.status === 'open' ? getClient()?.info?.version : null)
  if (!desktop || !running || activeEnvironment().id !== 'local' || process.env.KOKO_URL) return null
  try {
    if (compareVersions(running, desktop) >= 0) return null
  } catch {
    return null // A development build may not have a release version.
  }
  return `Daemon v${running.replace(/^v/, '')} needs a restart to match Koko v${desktop.replace(/^v/, '')}.`
}

export function RailDaemonWarning() {
  const t = useTheme()
  const warning = useDaemonWarning()
  const [open, setOpen] = useState(false)
  const pressedWhileOpen = useRef(false)
  if (!warning) {
    if (open) setOpen(false)
    return null
  }
  return <div style={{ display: 'flex', position: 'relative' }}>
    <Tip label={warning} side="right" sideOffset={6} size={36} disabled={open}>
      <IconButton testId="rail-daemon-warning" icon={ICONS.alert} color={t.warning} glyph={19} label={warning} expanded={open}
        onMouseDown={() => { pressedWhileOpen.current = open }}
        onClick={() => { setOpen(!open && !pressedWhileOpen.current); pressedWhileOpen.current = false }}
        style={{ width: 36, height: 36, borderRadius: 10, backgroundColor: withAlpha(t.warning, 0.14), hover: { backgroundColor: withAlpha(t.warning, 0.22) } }} />
    </Tip>
    {open && <PopupLayer side="right" align="end" sideOffset={10} tabIndex={0} autoFocus testId="rail-daemon-details"
      onMouseDownOutside={() => setOpen(false)} onKeyDown={e => { if (e.key === 'escape') setOpen(false) }}
      style={{ ...popoverStyle(t), display: 'flex', flexDirection: 'column', width: 300, padding: 14, gap: 6 }}>
      <Label color={t.text} size={13} lineHeight={18} weight={600} style={{ whiteSpace: 'normal' }}>{warning}</Label>
      <Label color={t.textSecondary} size={13} lineHeight={18} style={{ whiteSpace: 'normal' }}>Koko retries automatically after 30 seconds of idle time. Open terminals, running tasks, queued messages and sign-ins keep the daemon busy.</Label>
    </PopupLayer>}
  </div>
}

/**
 * The app rail's update entry, above Settings, shown when a Koko release is ready or a harness has a newer version.
 * Updating Koko restarts the app, so the badge opens a small card instead of installing on one
 * click; the card lists the Koko update first, then a row per harness (`harnessUpdates/Rows.tsx`).
 */
export function RailUpdateButton() {
  const t = useTheme()
  const c = useControls()
  const version = useAppUpdate(s => s.version)
  const { busy, waiting, label, errorKind, manual, downloading } = useUpdateLabel()
  const progress = useAppUpdate(s => s.progress)
  const { rows, starting } = useUpdateRows()
  const [open, setOpen] = useState(false)
  const pressedWhileOpen = useRef(false)
  const app = !!version && canCheckForUpdates()
  if (open && !app && rows.length === 0) setOpen(false)
  const name = railName(app ? version : null, rows)
  if (!name) return null
  const short = version?.replace(/^v/, '')
  const both = rows.length > 0
  const anyBusy = (app && (busy || downloading)) || rows.some((row) => row.busy || starting.includes(row.kind))
  const tip = waiting ? WAITING : both ? 'Updates available' : downloading ? label : busy ? label : `Koko v${short} is ready`
  const idle = idleKinds(rows, starting)
  // The capsule's word: Restart, or Download for a deb or rpm install, Retry after a failed install, the percent while installing.
  const capsuleText = waiting ? 'Waiting' : busy || downloading ? (progress === null ? '' : `${Math.round(progress * 100)}%`) : manual ? 'Download' : errorKind === 'install' ? 'Retry' : 'Restart'
  return <div style={{ display: 'flex', position: 'relative' }}>
    <Tip label={tip} side="right" sideOffset={6} size={36} disabled={open}>
      <div testId="rail-update" role="button" aria-label={name} aria-expanded={open} tabIndex={0}
        onMouseDown={() => { pressedWhileOpen.current = open }}
        onClick={() => { if (pressedWhileOpen.current) { pressedWhileOpen.current = false; return setOpen(false) } setOpen(true) }}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setOpen((v) => !v) }}
        paintTransform={pressTransform()}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 36,
          height: 36,
          borderRadius: 10,
          cursor: 'pointer',
          backgroundColor: open ? c.primary.hover : c.primary.bg,
          hover: { backgroundColor: c.primary.hover },
          active: { backgroundColor: c.primary.press },
          focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 },
        }}>
        {anyBusy
          ? <Spinner size={16} color={c.primary.fg} />
          : <Icon source={ICON.download} size={18} color={c.primary.fg} style={{ pointerEvents: 'none' }} />}
      </div>
    </Tip>
    {open && <PopupLayer side="right" align="end" sideOffset={10} tabIndex={0} autoFocus testId="rail-update-card"
      onMouseDownOutside={() => setOpen(false)} onKeyDown={(e) => { if (e.key === 'escape') setOpen(false) }}
      style={{ display: 'flex', flexDirection: 'column', width: CARD.width, padding: CARD.padding, borderRadius: CARD.radius, backgroundColor: t.popover, boxShadow: cardShadow(t) }}>
      {(app ? 1 : 0) + rows.length > 1 && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 32, paddingLeft: 8, paddingRight: 4 }}>
        <Label color={t.text} size={13} lineHeight={18} weight={600}>Updates</Label>
        {rows.length > 1 && <UpdateAllButton disabled={idle.length === 0} onClick={() => void updateHarnesses(idle)} />}
      </div>}
      {app && <UpdateListRow testId="rail-update-app" label={waiting ? WAITING : `Koko v${short} is ready`} name="Koko"
        tile={<UpdateTile><svg source={LOGO_SVG} style={{ width: 18, height: 18, color: t.text, pointerEvents: 'none' }} /></UpdateTile>}
        tip={waiting ? WAITING : manual ? manualUpdateText(manual) : errorKind === 'install' ? 'The last update didn’t install. Try again, or see what’s new.' : RESTART}
        onOpen={() => { setOpen(false); openUpdateDetails() }}
        capsule={<UpdateCapsule testId="rail-update-install" label={waiting ? WAITING : label} busy={busy && !waiting} disabled={waiting} onClick={() => void installAppUpdate()}>{capsuleText}</UpdateCapsule>}
        menu={<MenuItem id="details" testId="rail-update-details-menu" label="See What’s New" onSelect={() => { setOpen(false); openUpdateDetails() }} />} />}
      {rows.map((row) => <HarnessUpdateRow key={row.kind} row={row} starting={starting} />)}
    </PopupLayer>}
  </div>
}

/** Infrequent update notices use the toast transition and never take focus. */
function UpdateAnnouncement({ version, notes, leaving, onGone }: { version: string; notes: string | null; leaving: boolean; onGone: () => void }) {
  const t = useTheme()
  const g = useGlass()
  const size = useWindowSize({ intervalMs: 250 })
  const release = useMemo(() => releasePresentation(version, notes), [version, notes])
  const phase = useAppUpdate(s => s.phase)
  const progress = useAppUpdate(s => s.progress)
  const downloading = useAppUpdate(s => s.downloading)
  const downloaded = useAppUpdate(s => s.downloaded)
  const manual = useAppUpdate(s => s.manual)
  const error = useAppUpdate(s => s.error)
  const errorKind = useAppUpdate(s => s.errorKind)
  // Install and restart asks first, in this same card; the download may still be running behind it.
  const [confirming, setConfirming] = useState(false)
  const waiting = useAppUpdate(s => s.waitingForIdle)
  const installing = phase === 'installing'
  const percent = progress === null ? null : Math.round(progress * 100)
  const occludeRef = useWebOcclusionRef(24, !leaving, 0, false, 'notice')
  // The card enters and leaves by paint (`t-toast`: 16px, scale 0.97 and a 2px blur, 350 / 250 ms) with no layout per frame. Reduce
  // Motion shows it at once and fades it out over 100 ms (`Presence`).
  return <anchored position={{ x: size.width - NOTIFICATION_INSET, y: size.height - NOTIFICATION_INSET }} anchor="bottomRight" fit="snap" snapMargin={NOTIFICATION_INSET} deferred priority={5} occlude style={{ borderRadius: 24 }}>
    <Presence show={!leaving} enter={TOAST_ENTER()} exit={TOAST_EXIT} onGone={onGone} style={{ borderRadius: 24 }}>
    <div ref={occludeRef} testId="update-announcement" aria-label="Koko update available" backdrop={frostBackdrop(g, 'menus', 24)} style={{ display: 'flex', flexDirection: 'column', position: 'relative', width: Math.min(352, size.width - 32), borderRadius: 24, borderWidth: 1, borderColor: g.on ? g.frostRim : t.border, backgroundColor: frostFill(g, 'menus', t.popover, 'frostMenu'), boxShadow: surfaceShadow(t), overflow: 'hidden' }}>
      <ReleaseArtwork compact active={!leaving} />
      <ArtworkClose testId="update-announcement-dismiss" label="Dismiss update announcement" onClick={dismissUpdateAnnouncement} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 20 }}>
        <Label color={muted(t, 1)} size={12} weight={500}>{`New · v${version.replace(/^v/, '')}`}</Label>
        <Label color={t.text} size={18} lineHeight={24} weight={500}>{release.title}</Label>
        <Label color={muted(t, 1)} size={14} lineHeight={22} style={{ lineClamp: 3 }}>{release.summary}</Label>
        <Button testId="update-announcement-details" variant="ghost" iconAfter={ICON.arrowRight} onClick={openUpdateDetails} style={{ alignSelf: 'flex-start', marginTop: 8, marginLeft: -12 }}>See what’s new</Button>
        {(downloading || installing) && <div testId="update-announcement-progress" style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
          <Label color={muted(t, 1)} size={12}>{waiting ? WAITING : installing && !downloading ? 'Installing…' : percent === null ? 'Downloading the update…' : percent >= 100 ? 'Verifying the download…' : `Downloading the update… ${percent}%`}</Label>
          {progress !== null && <div style={{ height: 4, borderRadius: 2, backgroundColor: ink(t, 0.12), overflow: 'hidden' }}><div style={{ width: `${Math.round(progress * 1000) / 10}%`, height: 4, backgroundColor: t.text }} /></div>}
        </div>}
        {!downloading && !installing && downloaded && !manual && <Label color={muted(t, 1)} size={12} lineHeight={19}>Downloaded and verified. Install it whenever you can restart.</Label>}
        {manual && <Label color={muted(t, 1)} size={12} lineHeight={19} style={{ userSelect: 'text' }}>{manualUpdateText(manual)}</Label>}
        {error && errorKind === 'install' && !installing && <Label color={t.red} size={12} lineHeight={19}>{error}</Label>}
        {confirming && !installing
          ? <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
            <Label color={t.text} size={13} lineHeight={19}>Restart Koko? If the update needs to stop any tasks, it will wait for them to finish.</Label>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <Button testId="update-announcement-confirm" variant="primary" onClick={() => { setConfirming(false); void installAppUpdate() }}>Install and restart</Button>
              <Button testId="update-announcement-cancel" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
            </div>
          </div>
          : <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
            {manual
              ? <>
                <Button testId="update-announcement-download" variant="primary" icon={ICON.download} onClick={() => void downloadAppUpdate()}>Download</Button>
                {manual.command && <CopyUpdateCommand command={manual.command} testId="update-announcement-copy" />}
              </>
              : <>
                {!downloaded && <Button testId="update-announcement-download" variant="secondary" icon={ICON.download} busy={downloading} disabled={installing} onClick={() => void downloadAppUpdate()}>{downloading ? 'Downloading…' : 'Download'}</Button>}
                <Button testId="update-announcement-install" variant="primary" disabled={installing} onClick={() => setConfirming(true)}>Install and restart</Button>
              </>}
            <Button testId="update-announcement-remind" variant="ghost" disabled={installing} onClick={remindUpdateTomorrow}>Remind me tomorrow</Button>
          </div>}
      </div>
    </div>
    </Presence>
  </anchored>
}

/** A deb or rpm install updates with a command (`manualUpdate` in `update.ts`); this puts it on the clipboard. */
export function CopyUpdateCommand({ command, size, testId }: { command: string; size?: 'sm' | 'lg'; testId: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])
  return <Button size={size} variant="secondary" testId={testId} onClick={() => void writeClipboardText(command).then(() => setCopied(true), () => {})}>{copied ? 'Copied' : 'Copy command'}</Button>
}

function UpdateDetails({ version, notes }: { version: string; notes: string | null }) {
  const t = useTheme()
  const size = useWindowSize({ intervalMs: 250 })
  const release = useMemo(() => releasePresentation(version, notes), [version, notes])
  const phase = useAppUpdate(s => s.phase)
  const progress = useAppUpdate(s => s.progress)
  const error = useAppUpdate(s => s.error)
  const { label, manual, downloading, downloaded, waiting } = useUpdateLabel()
  return <Dialog onClose={closeUpdateDetails} width={576} radius={24} testId="update-details">
    <div style={{ display: 'flex', flexDirection: 'column', position: 'relative', maxHeight: size.height - 32, minHeight: 0 }}>
      <ReleaseArtwork />
      <ArtworkClose testId="update-details-close" label="Close release details" onClick={closeUpdateDetails} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 24, paddingRight: 24, paddingTop: 20, paddingBottom: 12, flexShrink: 0 }}>
        <Label color={muted(t, 1)} size={12} weight={500}>{`New · v${version.replace(/^v/, '')}`}</Label>
        <Label color={t.text} size={20} lineHeight={26} weight={500}>{release.title}</Label>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 24, paddingRight: 24, paddingBottom: 16, minHeight: 0, flexShrink: 1, overflowY: 'scroll' }}>
        {release.notes
          ? <FencedMarkdown source={release.notes} theme={cachedMarkdownTheme(t)} style={{ color: t.text, userSelect: 'text' }} />
          : <Label color={muted(t, 1)} size={14} lineHeight={22}>{release.summary}</Label>}
        <Button testId="update-details-notes" variant="ghost" iconAfter={ICON.arrowUpRight} onClick={() => openUrl(release.url)} style={{ alignSelf: 'flex-start', marginTop: 12, marginLeft: -12 }}>Read release notes</Button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 24, paddingRight: 24, paddingTop: 8, flexShrink: 0 }}>
        {phase === 'installing' || downloading
          ? <div testId="update-progress" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <Label color={muted(t, 1)} size={12}>{waiting ? WAITING : phase === 'installing' && !downloading ? 'Finishing installation…' : progress === 1 ? 'Verifying the download…' : 'Downloading the update…'}</Label>
            {progress !== null && <div style={{ height: 4, borderRadius: 2, backgroundColor: ink(t, 0.12), overflow: 'hidden' }}><div style={{ width: `${Math.round(progress * 1000) / 10}%`, height: 4, backgroundColor: t.text }} /></div>}
          </div>
          : manual ? <Label color={muted(t, 1)} size={12} lineHeight={19} style={{ userSelect: 'text' }}>{manualUpdateText(manual)}</Label>
          : <Label color={muted(t, 1)} size={12} lineHeight={19}>{downloaded ? `Downloaded and verified. ${RESTART}` : RESTART}</Label>}
        {error && <Label color={t.red} size={12} lineHeight={19}>{error}</Label>}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingLeft: 24, paddingRight: 24, paddingTop: 16, paddingBottom: 20, flexShrink: 0 }}>
        <Button size="lg" variant="ghost" testId="update-details-later" onClick={closeUpdateDetails}>Later</Button>
        {manual?.command && phase !== 'installing' && <CopyUpdateCommand command={manual.command} size="lg" testId="update-details-copy" />}
        <Button size="lg" variant="primary" testId="update-details-install" disabled={phase === 'installing' || phase === 'checking'} onClick={() => void installAppUpdate()}>{label}</Button>
      </div>
    </div>
  </Dialog>
}

/** App-wide updates stay independent of the selected project or connected daemon. */
export function AppUpdateSurface() {
  const version = useAppUpdate(s => s.version)
  const notes = useAppUpdate(s => s.notes)
  const announcementOpen = useAppUpdate(s => s.announcementOpen)
  const detailsOpen = useAppUpdate(s => s.detailsOpen)
  const showAnnouncement = !!version && announcementOpen && !detailsOpen
  // Keep the card mounted through its exit (AnimatePresence on the desktop).
  const [shown, setShown] = useState<{ version: string; notes: string | null } | null>(null)
  if (showAnnouncement && (shown?.version !== version || shown.notes !== notes)) setShown({ version: version!, notes })
  const gone = useCallback(() => setShown(null), [])
  return <>
    {shown && <AnnouncementPresence key={shown.version} version={shown.version} notes={shown.notes} visible={showAnnouncement} onGone={gone} />}
    {version && detailsOpen && <UpdateDetails version={version} notes={notes} />}
  </>
}

function AnnouncementPresence({ version, notes, visible, onGone }: { version: string; notes: string | null; visible: boolean; onGone: () => void }) {
  return <UpdateAnnouncement version={version} notes={notes} leaving={!visible} onGone={onGone} />
}
