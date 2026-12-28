// Settings › Remote control: whether your other devices may see and use this computer's screen, what they may do, and who
// did. All of it is decided on the computer itself: from anywhere else the page only says where to go.
import { useEffect, useState, type ReactNode } from 'react'
import { screenVisitEnd } from '../../../../packages/koko-client/src/screenLive.ts'
import type { ComputerPermission, ScreenAllowParams, ScreenDevice, ScreenSession, ScreenStatus, ScreenVisit } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { Switch } from '../kit/Switch.tsx'
import { N } from '../nav/glyphs.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { toastProblem } from '../problems/toast.ts'
import { allowScreen, grantScreen, hostKnowsScreens, readScreenHost, stopScreen, useScreenHost } from '../screen/store.ts'
import { relativeTime } from '../shared/lib/format.ts'
import { useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { PANE_ACCESSIBILITY, PANE_SCREEN, computerOs, thisComputer } from './computerModel.ts'
import { Row, Section } from './controls.tsx'
import { openSystemSettings, systemSettingsFailure } from './external.ts'
import { toast } from '../shell/toasts.tsx'
import { SkeletonRows } from './skeletons.tsx'

/** While a permission is missing, look again this often: macOS says nothing when it is given. */
const PERMISSION_POLL_MS = 4_000

export function RemoteControl() {
  const connected = useApp((s) => s.status === 'open')
  const { status, error } = useScreenHost()
  const missing = !!status?.enabled && (status.screen_recording === 'missing' || (status.accessibility === 'missing' && !status.watch_only))
  useEffect(() => { if (connected) void readScreenHost() }, [connected])
  useEffect(() => {
    if (!connected || !missing) return
    const timer = setInterval(() => void readScreenHost(), PERMISSION_POLL_MS)
    return () => clearInterval(timer)
  }, [connected, missing])
  if (connected && !hostKnowsScreens()) return <Section id="remote-access" title="Access"><Row title="Update this computer's Koko" description="The Koko running here is older than remote control." /></Section>
  if (!status) return <Section id="remote-access" title="Access">{error
    ? <div style={{ padding: 16 }}><ProblemLine error={error} action="check remote control" retry={() => void readScreenHost()} testId="remote-problem" /></div>
    : <SkeletonRows testId="remote-loading" label="Loading remote control" rows={[{ titleWidth: 240, descWidth: 420, control: 'switch' }]} />}</Section>
  if (status.access !== 'own') return <Section id="remote-access" title="Access"><Row title="Change this at the computer itself" description="Open Koko on that computer, then Settings and Remote control. Nobody can turn it on from afar." /></Section>
  return <>
    <Access status={status} />
    {status.enabled && <Devices devices={status.devices ?? []} />}
    {!!status.visits?.length && <Visits visits={status.visits} />}
  </>
}

/** "12m ago", "just now", or the date of a longer time ago. */
const ago = (iso: string) => { const time = relativeTime(iso); return time === 'now' ? 'just now' : /^\d+[a-z]+$/.test(time) ? `${time} ago` : time }

function useChange() {
  const [busy, setBusy] = useState(false)
  const run = (action: string, work: () => Promise<void>) => {
    setBusy(true)
    void work().catch((error) => toastProblem(error, { action })).finally(() => setBusy(false))
  }
  return { busy, run }
}

function Access({ status }: { status: ScreenStatus }) {
  const { busy, run } = useChange()
  const os = computerOs(status)
  if (!status.supported) return <Section id="remote-access" title="Access"><Row title={`Remote control can't run on ${thisComputer(os)}`} description={status.reason ?? 'This system has no way to share its screen that Koko can use.'} /></Section>
  const { session, enabled } = status
  // Someone who already has the mouse must not be able to give themselves more. Less is always possible.
  const locked = !!session
  const lockedNote = session ? `You can allow more once ${session.name} is disconnected.` : undefined
  const change = (params: ScreenAllowParams) => run('change remote control', () => allowScreen(params))
  const mac = enabled && os === 'macos'
  const missing = mac && (status.screen_recording === 'missing' || (status.accessibility === 'missing' && !status.watch_only))
  const open = (address: string, pane: string) => void openSystemSettings(address).catch(() => toast.error("Couldn't open System Settings", { description: systemSettingsFailure(pane, '') }))
  return <Section id="remote-access" title="Access">
    {session?.state === 'live' && <Connected session={session} />}
    <Row searchId="remote-enabled" title="Let your devices control this computer" description="Your paired phone and computers can see this screen and use its mouse and keyboard. You are asked here before one connects." status={enabled ? status.reason ?? undefined : undefined}>
      <Switch testId="remote-enabled" aria-label="Let your devices control this computer" checked={enabled} disabled={busy || (locked && !enabled)} onCheckedChange={(next) => change({ enabled: next })} />
    </Row>
    {enabled && <Row searchId="remote-watch-only" title="Only let them watch" description="They see the screen, but can't click, type or use the clipboard." status={status.watch_only ? lockedNote : undefined}>
      <Switch testId="remote-watch-only" aria-label="Only let them watch" checked={status.watch_only} disabled={busy || (locked && status.watch_only)} onCheckedChange={(watch_only) => change({ watch_only })} />
    </Row>}
    {enabled && <Row searchId="remote-open-routes" title="Allow less private connections" description="Normally a device has to reach this computer over Tailscale. This also lets it in over your local network, where the picture isn't encrypted, and through another computer or a public address." status={status.open_routes ? undefined : lockedNote}>
      <Switch testId="remote-open-routes" aria-label="Allow less private connections" checked={status.open_routes} disabled={busy || (locked && !status.open_routes)} onCheckedChange={(open_routes) => change({ open_routes })} />
    </Row>}
    {mac && <Row title="Screen Recording" description="macOS lets Koko see the screen."><Permission state={status.screen_recording} />{status.screen_recording === 'missing' && <Button testId="remote-open-screen" size="sm" onClick={() => open(PANE_SCREEN, 'Privacy & Security › Screen & System Audio Recording')}>Open settings</Button>}</Row>}
    {mac && !status.watch_only && <Row title="Accessibility" description="macOS lets Koko use the mouse and keyboard."><Permission state={status.accessibility} />{status.accessibility === 'missing' && <Button testId="remote-open-accessibility" size="sm" onClick={() => open(PANE_ACCESSIBILITY, 'Privacy & Security › Accessibility')}>Open settings</Button>}</Row>}
    {missing && <Row title="" description="No device can connect until macOS allows this. The page updates when it does."><Button testId="remote-grant" variant="primary" busy={busy} onClick={() => run('ask macOS for permission', grantScreen)}>Ask macOS</Button></Row>}
  </Section>
}

function Connected({ session }: { session: ScreenSession }) {
  const { busy, run } = useChange()
  const t = useTheme()
  return <Row testId="remote-session" title={session.control ? `${session.name} is controlling this computer` : `${session.name} is watching this screen`} lead={<div style={{ width: 8, height: 8, borderRadius: 4, marginRight: 8, backgroundColor: t.v('--success') }} />} description={`Connected ${ago(session.started_at)}`}>
    <Button testId="remote-stop" variant="secondary" danger busy={busy} onClick={() => run(`disconnect ${session.name}`, () => stopScreen(session.id))}>Stop</Button>
  </Row>
}

function Permission({ state }: { state: ComputerPermission }) {
  const t = useTheme()
  const text = state === 'granted' ? 'Allowed' : state === 'missing' ? 'Not allowed' : 'Checking…'
  return <div role="status" aria-label={text} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{state === 'granted' && <Icon source={N.check} size={14} color={t.v('--success')} />}<Label color={state === 'missing' ? t.text : t.textSecondary} size={12} lineHeight={16}>{text}</Label></div>
}

function Devices({ devices }: { devices: ScreenDevice[] }) {
  const { busy, run } = useChange()
  return <Section id="remote-devices" title="Devices">
    {devices.length === 0
      ? <Row title="No device has connected yet" description="On your phone or another computer, open Koko, choose this computer under Machines, then Remote control. It has to be paired as Operator or Admin." />
      : devices.map((device) => <Row key={device.id} testId={`remote-device-${device.id}`} title={device.name} description={`${device.always ? 'Connects without asking' : 'Asks each time'} · Last connected ${ago(device.last_at)}`}>
        <Button testId={`remote-forget-${device.id}`} size="sm" disabled={busy} onClick={() => run(`change ${device.name}`, () => allowScreen({ forget: device.id }))}>{device.always ? 'Ask again' : 'Remove'}</Button>
      </Row>)}
  </Section>
}

const clock = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
/** "Dec 28, 1:04 PM · 12 min". */
export function visitTime(visit: Pick<ScreenVisit, 'started_at' | 'ended_at'>): string {
  const minutes = Math.round((Date.parse(visit.ended_at) - Date.parse(visit.started_at)) / 60_000)
  const length = minutes < 1 ? 'under a minute' : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
  return `${clock.format(new Date(visit.started_at))} · ${length}`
}

function Visits({ visits }: { visits: ScreenVisit[] }) {
  const t = useTheme()
  const line = (visit: ScreenVisit): ReactNode => <Label color={t.textSecondary} size={13} lineHeight={20} style={{ flexShrink: 0 }}>{screenVisitEnd(visit)}</Label>
  return <Section id="remote-history" title="Recent connections">
    {visits.map((visit) => <Row key={`${visit.started_at}:${visit.name}`} title={visit.name} description={visitTime(visit)}>{line(visit)}</Row>)}
  </Section>
}
