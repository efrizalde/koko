// Settings › Paired devices: phones and other devices that can see and drive every machine from one pairing. The page
// explains pairing and lists the devices already paired; pairing a new one happens in the "Pair a device" dialog
// (`environments/Dialogs.tsx`), which shows the same list.
import { useEffect, useState, type ReactNode } from 'react'
import type { Exposure, TokenInfo } from '../../../../packages/koko-client/src/types.ts'
import { getClient, useApp } from '../state.ts'
import { Row, Section } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { showEnvironmentDialog } from '../environments/Dialogs.tsx'
import { Disclosure } from '../environments/kit.tsx'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { glyph, Icon } from '../icons.tsx'
import { relativeTime } from '../shared/lib/format.ts'
import { useMachines } from '../machines/index.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { StatusDot } from '../sidebar/MachineFilter.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { pairedDevicesSpoken, PAIRED_EMPTY_BODY, PAIRED_EMPTY_TITLE, PAIRED_OFFLINE_BODY, PAIRED_OFFLINE_TITLE } from './pairedDevicesSpoken.ts'
import { SkeletonRows } from './skeletons.tsx'

type Client = NonNullable<ReturnType<typeof getClient>>

const PHONE = glyph('smart-phone-01')
const DEVICES_POLL_MS = 5000
const EXPOSURE_POLL_MS = 10000
const ROLE_LABELS: Record<string, string> = { viewer: 'Viewer', agent: 'Agent', operator: 'Operator', admin: 'Admin' }

export function PairedDevices() {
  const connected = useApp((s) => s.status === 'open')
  const client = connected ? getClient() : null
  return <>
    <PairCard client={client} />
    {client
      ? <DeviceList client={client} />
      : <><div testId="paired-devices-announcer" role="status" aria-live="polite" aria-label={pairedDevicesSpoken({ offline: true, loaded: false, failed: false, active: 0, revoked: 0 })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} /><Section title="Your devices"><Row testId="paired-devices-offline" title={PAIRED_OFFLINE_TITLE} description={PAIRED_OFFLINE_BODY} /></Section></>}
  </>
}

/** How this machine is reached, re-read every few seconds so a change made in the pairing dialog shows here. Null on daemons without exposure control. */
function useExposure(client: Client | null) {
  const [exposure, setExposure] = useState<Exposure | null>(null)
  useEffect(() => {
    if (!client) { setExposure(null); return }
    let live = true
    const read = () => { if (client.status === 'open') void client.call('access.exposure.get', {}).then((value) => { if (live) setExposure(value) }, () => {}) }
    read()
    const timer = setInterval(read, EXPOSURE_POLL_MS)
    return () => { live = false; clearInterval(timer) }
  }, [client])
  return exposure
}

/** "Studio", "Studio and Laptop", "Studio, Laptop and Mini", "Studio and 4 other machines". */
function reachText(names: string[]) {
  if (names.length <= 1) return names[0] ?? 'this machine'
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
  return `${names[0]} and ${names.length - 1} other machines`
}

/**
 * The page's one commit: what pairing is for, and the button that starts it. Under it, a strip of live facts instead of
 * instructions: the machines a paired phone reaches (their real badges, this machine first) and whether it can reach them
 * away from this network.
 */
function PairCard({ client }: { client: Client | null }) {
  const t = useTheme()
  const machines = useMachines()
  const exposure = useExposure(client)
  const ordered = [...machines.filter(m => m.isLocal), ...machines.filter(m => !m.isLocal)]
  const names = ordered.length ? ordered.map(m => m.name) : [activeEnvironment().name]
  const anywhere = !!exposure?.tailscale
  return <Section id="paired-devices" title="Pair a device">
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 24, paddingLeft: 22, paddingRight: 22, paddingTop: 22, paddingBottom: 22 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <Label color={t.text} size={16} lineHeight={22} weight={600}>Bring your workspace to your phone</Label>
          <Label color={t.textSecondary} size={14} lineHeight={21.7} style={{ maxWidth: 460 }}>Scan a one-time code with the Koko app. You choose what the phone can do, and you can revoke it here at any time.</Label>
        </div>
        <Button testId="paired-devices-open" variant="primary" icon="plus" disabled={!client} onClick={() => showEnvironmentDialog({ kind: 'pair' })}>Pair a device</Button>
      </div>
      <div testId="paired-devices-reach" style={{ display: 'flex', alignItems: 'center', gap: 16, paddingLeft: 22, paddingRight: 22, paddingTop: 13, paddingBottom: 13, borderTopWidth: 1, borderColor: t.surfaceDivider, backgroundColor: ink(t, t.variant === 'dark' ? .018 : .012) }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <Icon source={PHONE} size={15} color={t.iconSecondary} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 3, paddingLeft: 2, paddingRight: 2 }}>{[0, 1, 2, 3, 4].map(i => <div key={i} style={{ width: 2, height: 2, borderRadius: 1, backgroundColor: ink(t, .18 + i * .07) }} />)}</div>
          {ordered.length > 0 && <div style={{ display: 'flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>{ordered.slice(0, 4).map(m => <MachineBadge key={m.machineId} glyph={m.glyph} name={m.name} size={18} />)}</div>}
          <Label color={t.textSecondary} size={13} lineHeight={18} truncate style={{ flexShrink: 1, minWidth: 0 }}>{`Reaches ${reachText(names)}`}</Label>
        </div>
        {exposure && <div testId="paired-devices-reachability" style={{ display: 'flex', alignItems: 'center', gap: 7, flexShrink: 0 }}>
          <StatusDot tone={anywhere ? 'good' : 'warn'} />
          <Label color={t.textSecondary} size={13} lineHeight={18}>{anywhere ? 'From anywhere, over Tailscale' : 'Only on this network'}</Label>
        </div>}
      </div>
    </div>
  </Section>
}

/** The 32 px rounded tile a device row leads with. */
function IconTile({ icon }: { icon: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 32, height: 32, borderRadius: 9, backgroundColor: ink(t, t.variant === 'dark' ? .06 : .05) }}><Icon source={icon} size={16} color={t.iconSecondary} /></div>
}

function Block({ children, gap = 8 }: { children: ReactNode; gap?: number }) {
  return <div style={{ display: 'flex', flexDirection: 'column', gap, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>{children}</div>
}

function DeviceList({ client }: { client: Client }) {
  const t = useTheme()
  const [devices, setDevices] = useState<TokenInfo[] | null>(null)
  const [showRevoked, setShowRevoked] = useState(false)
  const [error, setError] = useState<Failure | null>(null)
  // Refreshed every 5 s while the page is open, so pairing or revoking in the dialog shows here too.
  useEffect(() => {
    let live = true, loading = false
    const refresh = () => {
      if (loading || client.status !== 'open') return
      loading = true
      void client.call('access.tokens.list', {}).then((value) => { if (live) { setDevices(value.tokens); setError(null) } }, (e) => { if (live) setError(failure('list the paired devices', e)) }).finally(() => { loading = false })
    }
    refresh()
    const timer = setInterval(refresh, DEVICES_POLL_MS)
    return () => { live = false; clearInterval(timer) }
  }, [client])
  const run = async (action: string, work: () => Promise<void>) => { setError(null); try { await work() } catch (e) { setError(failure(action, e)) } }
  const revoke = (device: TokenInfo) => void run('revoke the device', async () => { await client.call('access.tokens.revoke', { token_id: device.id }); setDevices(list => list && list.map(d => d.id === device.id ? { ...d, revoked: true } : d)) })
  const revokeAll = () => void run('revoke the paired devices', async () => { await client.call('access.tokens.revoke_all', { except_self: true }); setDevices(list => list && list.map(d => d.label === 'bootstrap' ? d : { ...d, revoked: true })) })
  const paired = (devices ?? []).filter(d => d.label !== 'bootstrap')
  const active = paired.filter(d => !d.revoked)
  const revoked = paired.filter(d => d.revoked)
  const caption = (device: TokenInfo) => [device.role ? ROLE_LABELS[device.role] ?? device.role : null, device.last_used_at ? `used ${relativeTime(device.last_used_at)}${relativeTime(device.last_used_at) === 'now' ? '' : ' ago'}` : 'never used', device.expires_at ? `expires ${new Date(device.expires_at).toLocaleDateString([], { month: 'short', day: 'numeric' })}` : null].filter(Boolean).join(' · ')
  const accessory = active.length > 1 ? <Button variant="ghost" size="sm" danger testId="revoke-all" onClick={revokeAll}>Revoke all</Button> : undefined
  const spoken = pairedDevicesSpoken({ offline: false, loaded: !!devices, failed: !!error, active: active.length, revoked: revoked.length })
  return <><div testId="paired-devices-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} /><Section title={active.length ? `Your devices · ${active.length}` : 'Your devices'} accessory={accessory}>
    {active.length
      ? active.map(device => <Row key={device.id} testId={`paired-device-${device.id}`} lead={<IconTile icon={PHONE} />} title={device.label} description={caption(device)}>
          <Button variant="ghost" size="sm" danger testId={`revoke-${device.id}`} onClick={() => revoke(device)}>Revoke</Button>
        </Row>)
      : !devices && !error
        ? <SkeletonRows testId="paired-devices-loading" label="Loading devices" rows={[{ lead: 36, leadRadius: 9, titleWidth: 148, descWidth: 220, control: 'button' }, { lead: 36, leadRadius: 9, titleWidth: 120, descWidth: 188, control: 'button' }]} />
        : devices
          ? <Row key="empty" testId="paired-devices-empty" lead={<IconTile icon={PHONE} />} title={PAIRED_EMPTY_TITLE} description={PAIRED_EMPTY_BODY} />
          : null}
    {revoked.length > 0 && <Block key="revoked" gap={6}>
      <Disclosure testId="paired-devices-revoked" label={`${revoked.length} revoked`} open={showRevoked} toggle={() => setShowRevoked(!showRevoked)} />
      {showRevoked && <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 16 }}>{revoked.map(device => <Label key={device.id} color={t.textTertiary} size={13} lineHeight={19}>{`${device.label}${device.role ? ` · ${ROLE_LABELS[device.role] ?? device.role}` : ''}`}</Label>)}</div>}
    </Block>}
    {!!error && <Block key="error"><ProblemLine error={error.error} action={error.action} testId="paired-devices-error" /></Block>}
  </Section></>
}
