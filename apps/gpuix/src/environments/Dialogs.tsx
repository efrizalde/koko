import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { parsePairingInvitation, pairingInvitation, normalizeDaemonUrl } from '../../../../packages/koko-client/src/address.ts'
import { isPrivateCleartext } from '../../../../packages/koko-client/src/machineRoutes.ts'
import type { ClientRole, Exposure, PairingCreateResult, TailscaleAccessMode, TokenInfo } from '../../../../packages/koko-client/src/types.ts'
import { Dialog } from '../nav/overlay.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Select } from '../kit/Select.tsx'
import { Switch } from '../kit/Switch.tsx'
import { StatusDot } from '../sidebar/MachineFilter.tsx'
import { openUrl } from '../pulls/PrStates.tsx'
import { activeEnvironment } from '../shell/environment.ts'
import { machineHub } from '../machines/index.ts'
import { getClient } from '../state.ts'
import { ink, Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { DURATION, EASE } from '../motion/tokens.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { copyText } from '../transcript/store.ts'
import { asError, errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { toast } from '../shell/toasts.tsx'
import { saveMachine, setupSshEnvironment } from './actions.ts'
import {
  canEnableTailscale,
  defaultEnableMode,
  effectiveTailscaleMode,
  extractTailscaleActionUrl,
  isLoopbackAddress,
  suggestedAddress,
  supportsTailscaleModes,
  tailscaleModeCaption,
  tailscaleModeOptions,
  tailscaleOnboarding,
  tailscaleSummaryHint,
} from './pairingAccess.ts'
import { pairingQrSvg } from './qr.ts'
import { ArrowUpRight01Icon, Delete02Icon } from '@hugeicons/core-free-icons'
import { glyph, Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { listSshHosts, type BootstrapProgress, type BootstrapStep } from './ssh.ts'
import { FONT_MONO } from '../theme.ts'
import { DialogBody, DialogFooter, DialogHeader, Disclosure, ErrorText, Field, Hint } from './kit.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { TextField } from '../kit/Field.tsx'
import { Spinner } from '../shell/Connection.tsx'

type Screen = { kind: 'add' | 'pair'; target?: string; name?: string }
let screen: Screen | null = null
const listeners = new Set<() => void>()
export function showEnvironmentDialog(next: Screen | null) { screen = next; for (const listener of listeners) listener() }
export function EnvironmentDialogs() {
  const value = useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn) } }, () => screen)
  if (!value) return null
  const close = () => showEnvironmentDialog(null)
  return <Dialog onClose={close} width={512} testId="environment-dialog">
    {value.kind === 'add' ? <EnvironmentForm close={close} target={value.target} name={value.name} /> : <DeviceAccess close={close} />}
  </Dialog>
}

function EnvironmentForm({ close, target, name }: { close: () => void; target?: string; name?: string }) {
  const initialMode = 'ssh'
  const [selection, setSelection] = useState({ mode: initialMode, previous: initialMode, keyboard: false })
  const [busy, setBusy] = useState(false)
  const { mode } = selection
  const chooser = <EnvironmentChooser {...selection} busy={busy} onChange={(next, keyboard) => setSelection({ mode: next, previous: mode, keyboard })} />
  return mode === 'ssh' ? <SshForm initialTarget={target} initialName={name} close={close} chooser={chooser} busy={busy} setBusy={setBusy} /> : <AddressForm close={close} chooser={chooser} busy={busy} setBusy={setBusy} />
}
/** The desktop's `t-tabs` sliding pill: 478px track, 4px padding, two 233px tabs of 31.5px. */
function EnvironmentChooser({ mode, previous, keyboard, busy, onChange }: { mode: string; previous: string; keyboard: boolean; busy: boolean; onChange: (mode: string, keyboard: boolean) => void }) {
  const t = useTheme()
  return <div role="tablist" aria-label="How to reach the machine" style={{ display: 'flex', position: 'relative', padding: 4, height: 39.5, width: '100%', gap: 4, borderRadius: 10, backgroundColor: t.buttonSecondary }}>
    {/* `t-tabs-pill`: 250 ms smooth-out, by paint. The chooser is remounted with each form, so it starts from where the pill was; the keyboard and Reduce Motion put it in place. */}
    <div paintTransform={PATCHED_NATIVE ? { initial: keyboard || REDUCED_MOTION ? false : { translateX: previous === 'ssh' ? 0 : 237 }, animate: { translateX: mode === 'ssh' ? 0 : 237 }, transition: { duration: DURATION.fast, ease: [...EASE.smoothOut] } } : undefined} style={{ position: 'absolute', top: 4, left: 4 + (PATCHED_NATIVE ? 0 : mode === 'ssh' ? 0 : 237), width: 233, height: 31.5, borderRadius: 8, backgroundColor: t.v('--sidebar-accent-active'), pointerEvents: 'none' }} />
    {[['ssh', 'Over SSH'], ['address', 'Address or invitation']].map(([id, label]) => <div key={id} testId={`environment-tab-${id}`} role="tab" aria-selected={mode === id} tabIndex={busy ? -1 : 0} onClick={() => { if (!busy) onChange(id!, false) }} onKeyDown={e => { if (!busy && (e.key === 'enter' || e.key === 'space')) onChange(id!, true) }} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 233, height: 31.5, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}><Label color={mode === id ? t.v('--sidebar-accent-foreground') : ink(t, 0.95)} size={13} lineHeight={19.5}>{label}</Label></div>)}
  </div>
}
const BOOTSTRAP_STEPS: { id: BootstrapStep; label: string }[] = [{ id: 'connect', label: 'Connect over SSH' }, { id: 'install', label: 'Install kokod' }, { id: 'start', label: 'Start the daemon' }, { id: 'pair', label: 'Pair this device' }]
function SshForm({ close, chooser, busy, setBusy, initialTarget, initialName }: { close: () => void; chooser: ReactNode; busy: boolean; setBusy: (busy: boolean) => void; initialTarget?: string; initialName?: string }) {
  const t = useTheme()
  const [name, setName] = useState(initialName ?? '')
  const [target, setTarget] = useState(initialTarget ?? '')
  const [dataDir, setDataDir] = useState('')
  const [hosts, setHosts] = useState<string[]>([])
  const [advanced, setAdvanced] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const [steps, setSteps] = useState<Partial<Record<BootstrapStep, BootstrapProgress>>>({})
  const [error, setError] = useState<Error | null>(null)
  useEffect(() => { let live = true; void listSshHosts(process.env.KOKO_SSH_CONFIG).then(found => { if (live) setHosts(found) }); return () => { live = false } }, [])
  const ready = !!name.trim() && !!target.trim()
  const submit = async () => {
    if (busy || !ready) return
    setBusy(true); setError(null); setSteps({}); controller.current = new AbortController()
    try {
      const saved = await setupSshEnvironment({ name, target, data_dir: dataDir }, progress => setSteps(old => ({ ...old, [progress.step]: progress })), controller.current.signal)
      toast.success(`Added ${saved.name}`); close()
    }
    catch (e) { setError(asError(e)) } finally { setBusy(false) }
  }
  const suggestions = !!target && hosts.some(host => host.startsWith(target) && host !== target) ? hosts.filter(host => host.startsWith(target) && host !== target).slice(0, 4) : []
  const host = target.trim().replace(/^ssh:\/\//, '').replace(/^[^@]*@/, '')
  return <>
    <DialogHeader title="Add a machine" description="It joins your list of machines. Each keeps its own projects and threads, and you see them all together." onClose={close} />
    <DialogBody footer>
      {chooser}
      <Field label="Name"><TextField size="lg" width="100%" testId="environment-name" label="Name" autoFocus value={name} onChange={setName} disabled={busy} placeholder="Dev server" onSubmit={() => void submit()} /></Field>
      <Field label="Machine"><TextField size="lg" width="100%" testId="environment-machine" label="SSH machine" value={target} onChange={setTarget} disabled={busy} placeholder="user@host" onSubmit={() => void submit()} />
        {suggestions.length > 0 && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{suggestions.map(item => <Button key={item} variant="ghost" size="sm" testId={`ssh-host-${item}`} onClick={() => setTarget(item)}>{item}</Button>)}</div>}
      </Field>
      <Hint>Koko signs in with your SSH keys, never a password, installs and starts the daemon there, and pairs this device through a tunnel it keeps open. Aliases from ~/.ssh/config and host:port work too.</Hint>
      <Disclosure testId="environment-advanced" label="Advanced" open={advanced} toggle={() => setAdvanced(!advanced)} />
      {advanced && <Field label="Data directory on that machine (optional)"><TextField size="lg" width="100%" testId="environment-data-dir" label="Data directory on that machine (optional)" value={dataDir} onChange={setDataDir} disabled={busy} placeholder="~/.koko" onSubmit={() => void submit()} /></Field>}
      {!!Object.keys(steps).length && <div testId="environment-setup-progress" aria-label="Setup progress" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: ink(t, t.variant === 'dark' ? .06 : .08) }}>{BOOTSTRAP_STEPS.map(step => { const state = steps[step.id]?.state ?? 'pending'; return <div key={step.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}><div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, marginTop: 2 }}>{state === 'running' ? <Spinner size={13} color={t.text} /> : state === 'done' ? <Icon source={N.check} size={14} color="#10b981" /> : state === 'failed' ? <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: t.red }} /> : <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: ink(t, .4 * .58) }} />}</div><div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}><Label color={state === 'pending' ? t.textSecondary : t.text} size={13} lineHeight={17.5}>{step.label}</Label>{steps[step.id]?.detail && state !== 'failed' && <Hint>{steps[step.id]!.detail!}</Hint>}</div></div> })}</div>}
      {error && <SshProblem error={error} target={target.trim()} showKeyCommand={!!host} />}
    </DialogBody>
    <DialogFooter><Button size="lg" variant="primary" testId="environment-save" disabled={!ready} busy={busy} onClick={() => void submit()}>{busy ? 'Setting up' : 'Set up and connect'}</Button></DialogFooter>
  </>
}

/** `isLoopbackAddress` for the address a user typed, tolerant of scheme-less input. */
function isLoopback(address: string) { return isLoopbackAddress(address.includes('://') ? address : `ws://${address}`) }
function AddressForm({ close, chooser, busy, setBusy }: { close: () => void; chooser: ReactNode; busy: boolean; setBusy: (busy: boolean) => void }) {
  const t = useTheme()
  const [name, setName] = useState('')
  const [address, setAddress] = useState('')
  const [code, setCode] = useState('')
  const [token, setToken] = useState('')
  const [expectedIdentity, setExpectedIdentity] = useState<string | undefined>(undefined)
  const [advanced, setAdvanced] = useState(false)
  const [allowLanCleartext, setAllowLanCleartext] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [addressError, setAddressError] = useState('')
  const lanCleartext = useMemo(() => {
    try { return isPrivateCleartext(normalizeDaemonUrl(address)) } catch { return false }
  }, [address])
  const validateAddress = () => {
    try { normalizeDaemonUrl(address); setAddressError(''); return true }
    catch { setAddressError('Enter a machine address, such as https://machine.example.ts.net.'); return false }
  }
  /** Pasting a complete invitation fills the address and the code, like the desktop. */
  const setAddressOrInvitation = (value: string) => {
    setAddressError('')
    setAllowLanCleartext(false)
    const invitation = parsePairingInvitation(value)
    if (invitation) { setAddress(invitation.url); setCode(invitation.code); setToken(''); setExpectedIdentity(invitation.environmentId) }
    else { setAddress(value); setExpectedIdentity(undefined) }
  }
  const ready = !!name.trim() && !!address.trim() && (code.length === 6 || !!token.trim()) && (!lanCleartext || allowLanCleartext)
  const submit = async () => {
    if (busy || !ready || !validateAddress()) return
    setBusy(true); setError(null)
    try {
      const saved = await saveMachine({ name, address, code: code || undefined, token: token || undefined, expectedIdentity, allowLanCleartext: lanCleartext && allowLanCleartext })
      toast.success(`Added ${saved.name}`); close()
    } catch (e) {
      setError(asError(e))
    } finally { setBusy(false) }
  }
  return <>
    <DialogHeader title="Add a machine" description="It joins your list of machines. Each keeps its own projects and threads, and you see them all together." onClose={close} />
    <DialogBody footer>
      {chooser}
      <Field label="Name"><TextField size="lg" width="100%" testId="environment-name" autoFocus label="Name" value={name} onChange={setName} disabled={busy} placeholder="Dev server" onSubmit={() => void submit()} /></Field>
      <Field label="Address or pairing invitation"><TextField size="lg" width="100%" testId="environment-address" label="Address or pairing invitation" value={address} onChange={setAddressOrInvitation} disabled={busy} invalid={!!addressError} onBlur={() => { if (address.trim()) validateAddress() }} placeholder="https://machine.example.ts.net" onSubmit={() => void submit()} />
        {!!addressError && <ErrorText testId="environment-address-error">{addressError}</ErrorText>}</Field>
      {lanCleartext && <div testId="lan-cleartext-warning" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: 'rgba(217, 119, 6, 0.45)', backgroundColor: 'rgba(217, 119, 6, 0.10)' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
          <Label color={t.text} size={13} lineHeight={18} weight={500}>Unencrypted LAN connection</Label>
          <Hint>Koko cannot verify that this connection is encrypted. Use HTTPS or allow this address only on a network you trust.</Hint>
        </div>
        <Switch testId="allow-lan-cleartext" aria-label="Allow unencrypted LAN connection" checked={allowLanCleartext} disabled={busy} onCheckedChange={setAllowLanCleartext} />
      </div>}
      <Field label="Pairing code"><TextField size="lg" width="100%" testId="environment-code" label="Pairing code" value={code} onChange={(value) => { setCode(value.replace(/\D/g, '').slice(0, 6)); setToken('') }} disabled={busy} placeholder="000000" onSubmit={() => void submit()} /></Field>
      <Hint>On the other machine, open Settings → Paired devices and choose Pair a device. For a server or VPS, run koko pair over SSH.</Hint>
      <Disclosure testId="environment-token-toggle" label="Use an existing device token" open={advanced} toggle={() => setAdvanced(!advanced)} />
      {advanced && <Field label="Device token"><TextField size="lg" width="100%" secure testId="environment-token" label="Device token" value={token} onChange={value => { setToken(value); setCode('') }} disabled={busy} placeholder="Device token" onSubmit={() => void submit()} /></Field>}
      {!!error && <AddMachineProblem error={error} loopback={isLoopback(address)} retry={() => void submit()} />}
    </DialogBody>
    <DialogFooter><Button size="lg" variant="primary" testId="environment-save" disabled={!ready} busy={busy} onClick={() => void submit()}>{busy ? 'Connecting' : 'Save and connect'}</Button></DialogFooter>
  </>
}

export { isLoopbackAddress, suggestedAddress }

const ARROW_UP_RIGHT = glyph(ArrowUpRight01Icon)

/** The invitation code in `font-mono text-3xl tracking-[0.25em]`: one 18px cell per digit, 7.5px apart (GPUIX text has no letter spacing). */
function CodeDigits({ code }: { code: string }) {
  const t = useTheme()
  return <div testId="pairing-code" style={{ display: 'flex', justifyContent: 'center', gap: 7.5, paddingLeft: 7.5 }}>{code.split('').map((digit, index) => <div key={index} style={{ display: 'flex', justifyContent: 'center', width: 18 }}><Label color={t.text} size={30} lineHeight={36} font={FONT_MONO}>{digit}</Label></div>)}</div>
}

const DEVICES_POLL_MS = 5000
function DeviceAccess({ close }: { close: () => void }) {
  const t = useTheme()
  const [client] = useState(() => getClient()!)
  const [exposure, setExposure] = useState<Exposure | null>(null)
  const [devices, setDevices] = useState<TokenInfo[]>([])
  const [invitation, setInvitation] = useState<PairingCreateResult | null>(null)
  const [address, setAddress] = useState('')
  const [expired, setExpired] = useState(false)
  const [busy, setBusy] = useState(false)
  const [exposureBusy, setExposureBusy] = useState(false)
  const [refreshingExposure, setRefreshingExposure] = useState(false)
  const [role, setRole] = useState<ClientRole>('agent')
  const [allowElevated, setAllowElevated] = useState(false)
  const [expiry, setExpiry] = useState('never')
  const [error, setError] = useState<Failure | null>(null)
  const [exposureError, setExposureError] = useState<Error | null>(null)
  useEffect(() => {
    let live = true
    void client.call('access.exposure.get', {}).then((value) => { if (live) setExposure(value) }, () => { /* Older daemons have no exposure control; the row stays hidden. */ })
    return () => { live = false }
  }, [client])
  // The paired-device list follows the other machines: refreshed every 5 s while this dialog is open, like the desktop.
  useEffect(() => {
    let live = true, loading = false
    const refresh = () => {
      if (loading || client.status !== 'open') return
      loading = true
      void client.call('access.tokens.list', {}).then((value) => { if (live) setDevices(value.tokens) }, (e) => { if (live) setError(failure('list the paired devices', e)) }).finally(() => { loading = false })
    }
    refresh()
    const timer = setInterval(refresh, DEVICES_POLL_MS)
    return () => { live = false; clearInterval(timer) }
  }, [client])
  useEffect(() => {
    if (!invitation) return
    const left = Date.parse(invitation.expires_at) - Date.now()
    setExpired(left <= 0)
    if (left <= 0) return
    const timer = setTimeout(() => setExpired(true), left)
    return () => clearTimeout(timer)
  }, [invitation])
  const link = useMemo(() => { try { return invitation && address && client.info ? pairingInvitation(address, invitation.code, client.info.environment_id) : null } catch { return null } }, [invitation, address, client])
  const qr = useMemo(() => { if (!link || expired || isLoopbackAddress(address)) return null; try { return pairingQrSvg(link) } catch { return null } }, [link, expired, address])
  const create = async (nextExposure = exposure) => {
    const expires_in_secs = expiry === 'never' ? undefined : Number(expiry)
    const next = await client.call('access.pairing.create', {
      role,
      ...(allowElevated ? { allow_elevated: true } : {}),
      ...(expires_in_secs ? { expires_in_secs } : {}),
    })
    setAddress(suggestedAddress(next.endpoints, nextExposure, activeEnvironment().local ? null : client.endpoint.url))
  }
  const run = async (action: () => Promise<void>) => { setBusy(true); setError(null); try { await action() } catch (e) { setError(failure('create the invitation', e)) } finally { setBusy(false) } }
  const refreshExposure = async () => {
    if (refreshingExposure || exposureBusy) return
    setRefreshingExposure(true)
    setExposureError(null)
    try {
      const value = await client.call('access.exposure.get', {})
      setExposure(value)
    } catch (e) {
      setExposureError(asError(e))
    } finally {
      setRefreshingExposure(false)
    }
  }
  const applyExposure = async (tailscale: boolean, mode?: TailscaleAccessMode) => {
    if (exposureBusy) return
    setExposureBusy(true)
    setExposureError(null)
    try {
      const value = await client.call('access.exposure.set', { tailscale, ...(mode ? { mode } : {}) })
      setExposure(value)
      if (invitation) await create(value)
    } catch (e) {
      setExposureError(asError(e))
    } finally {
      setExposureBusy(false)
    }
  }
  const paired = devices.filter(d => d.label !== 'bootstrap')
  const hasActivePaired = paired.some(d => !d.revoked)
  const modeOptions = exposure ? tailscaleModeOptions(exposure) : []
  const activeMode = exposure ? effectiveTailscaleMode(exposure) : 'magic_dns_ws'
  const onboarding = exposure ? tailscaleOnboarding(exposure) : null
  const exposureActionUrl = exposureError ? extractTailscaleActionUrl(exposureError) : null
  const canFallbackMagicDnsWs = modeOptions.some(o => o.value === 'magic_dns_ws' && !o.unavailable)
  // `bg-muted/40`, measured in the desktop frontend: one level over the popover in dark (46 → 47), 1.6% black in light (255 → 251).
  const card = { display: 'flex', borderRadius: 14, backgroundColor: t.variant === 'dark' ? ink(t, .005) : ink(t, .016) }
  return <>
    <DialogHeader title="Pair a device" description={`Give another device access to ${activeEnvironment().name}${machineHub().machineCount > 1 ? ' and, through it, your other machines' : ''}.`} onClose={close} />
    <DialogBody testId="environment-access-body" scroll>
      {exposure && <div style={{ ...card, flexDirection: 'column', gap: 12, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
            <Label color={t.text} size={14} lineHeight={21} weight={500}>Reachable over Tailscale</Label>
            <Hint>{tailscaleSummaryHint(exposure)}</Hint>
          </div>
          <Switch
            testId="environment-tailscale"
            aria-label="Reachable over Tailscale"
            checked={exposure.tailscale}
            disabled={exposureBusy || (!exposure.tailscale && !canEnableTailscale(exposure))}
            onCheckedChange={tailscale => void applyExposure(tailscale, tailscale ? defaultEnableMode(exposure) : undefined)}
          />
        </div>
        {supportsTailscaleModes(exposure) && exposure.tailscale_running && <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Field label="Connection mode">
            <Segmented
              fill
              size="sm"
              testId="environment-tailscale-mode"
              aria-label="Connection mode"
              value={activeMode}
              options={modeOptions}
              busy={exposureBusy}
              onChange={next => void applyExposure(true, next as TailscaleAccessMode)}
            />
          </Field>
          <Hint>{tailscaleModeCaption(exposure, activeMode)}</Hint>
        </div>}
        {onboarding && <div testId={`tailscale-onboarding-${onboarding.kind}`} style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: ink(t, t.variant === 'dark' ? .08 : .1) }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <StatusDot tone={onboarding.tone} />
            <Label color={t.text} size={13} lineHeight={18} weight={600} style={{ flexGrow: 1, minWidth: 0 }}>{onboarding.title}</Label>
          </div>
          <Hint>{onboarding.body}</Hint>
          {onboarding.steps.length > 0 && <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {onboarding.steps.map((step, idx) => <Label key={idx} color={t.textSecondary} size={12} lineHeight={18}>{`${idx + 1}. ${step}`}</Label>)}
          </div>}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingTop: 2 }}>
            <Button size="sm" variant="secondary" iconAfter={ARROW_UP_RIGHT} testId="tailscale-onboarding-action" onClick={() => openUrl(onboarding.action.url)}>{onboarding.action.label}</Button>
            {onboarding.canRefresh && <Button size="sm" variant="ghost" testId="tailscale-recheck" busy={refreshingExposure} onClick={() => void refreshExposure()}>Check again</Button>}
          </div>
        </div>}
        {!!exposureError && <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <ProblemLine error={exposureError} action="change how this machine is reached" testId="environment-tailscale-error" />
          {(exposureActionUrl || canFallbackMagicDnsWs) && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {exposureActionUrl && <Button size="sm" variant="secondary" iconAfter={ARROW_UP_RIGHT} testId="tailscale-error-link" onClick={() => openUrl(exposureActionUrl)}>Open Tailscale link</Button>}
            {canFallbackMagicDnsWs && <Button size="sm" variant="ghost" testId="tailscale-fallback-ws" disabled={exposureBusy} onClick={() => void applyExposure(true, 'magic_dns_ws')}>Switch to MagicDNS WS</Button>}
          </div>}
        </div>}
      </div>}
      {invitation && <>
        {qr && <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}><div role="img" aria-label="Pairing QR code" style={{ width: 176, height: 176, padding: 12, borderRadius: 14, backgroundColor: '#ffffff' }}><svg testId="pairing-qr" source={qr} style={{ width: 152, height: 152, color: '#000000' }} /></div><Hint center>Scan with the Koko mobile app, or copy the invitation below.</Hint></div>}
        <div style={{ ...card, flexDirection: 'column', alignItems: 'center', gap: 8, padding: 16 }}><CodeDigits code={invitation.code} /><Hint>{expired ? 'Code expired. Create a new invitation.' : `Use once before ${new Date(invitation.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}</Hint></div>
        <Field label="Connection address"><TextField size="lg" width="100%" testId="pairing-address" label="Connection address" value={address} onChange={setAddress} placeholder="https://machine.example.ts.net" /></Field>
        {!address && <Hint>Enter an address the other device can reach, such as your Tailscale HTTPS address or SSH tunnel address.</Hint>}
        {!!address && isLoopbackAddress(address) && <Hint>{`This address only works on the machine itself.${exposure?.tailscale_ip && !exposure.tailscale ? ' Turn on Reachable over Tailscale to get one other devices can use.' : ' Enter an address the other device can reach.'}`}</Hint>}
        <Button size="lg" block icon="copy" testId="pairing-copy" disabled={!link || expired} onClick={() => { if (link) { copyText(link); toast('Copied pairing invitation') } }}>Copy invitation</Button>
      </>}
      <Field label="Access role">
        <Segmented fill aria-label="Access role" testId="pairing-role" value={role} onChange={v => { setRole(v as ClientRole); if (v === 'viewer' || v === 'agent') setAllowElevated(false) }} options={[
          { value: 'viewer', label: 'Viewer' },
          { value: 'agent', label: 'Agent' },
          { value: 'operator', label: 'Operator' },
          { value: 'admin', label: 'Admin' },
        ]} />
      </Field>
      {role === 'agent' && <Hint>Agent access can operate threads and invoke their configured tools, but cannot use direct terminal RPCs or administer accounts, the network, or paired devices. This is not OS-level isolation.</Hint>}
      {(role === 'operator' || role === 'admin') && <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <Switch testId="pairing-allow-elevated" aria-label="Allow elevated pairing role" checked={allowElevated} onCheckedChange={setAllowElevated} />
        <Hint>I explicitly approve this elevated role. It can access terminal operations{role === 'admin' ? ', accounts, and network administration' : ''}.</Hint>
      </div>}
      <Field label="Token expiry">
        <Select label="Token expiry" testId="pairing-expiry" value={expiry} onValueChange={v => setExpiry(v ?? 'never')} options={[
          { value: 'never', label: 'No expiry' },
          { value: '3600', label: '1 hour' },
          { value: '86400', label: '24 hours' },
          { value: '604800', label: '7 days' },
          { value: '2592000', label: '30 days' },
        ]} />
      </Field>
      <Button size="lg" block variant={invitation && !expired ? 'secondary' : 'primary'} testId="pairing-create" disabled={(role === 'operator' || role === 'admin') && !allowElevated} busy={busy} onClick={() => void run(() => create())}>{invitation ? 'Create new invitation' : 'Create pairing invitation'}</Button>
      <div style={{ display: 'flex', flexDirection: 'column', paddingTop: 16 }}><div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingBottom: 4 }}><Label color={t.text} size={14} lineHeight={21} weight={500}>Paired devices</Label>{hasActivePaired && <Button variant="ghost" size="sm" testId="revoke-all" onClick={() => void run(async () => { await client.call('access.tokens.revoke_all', { except_self: true }); setDevices(list => list.map(d => d.label === 'bootstrap' ? d : { ...d, revoked: true })) })}>Revoke all</Button>}</div>
        {!paired.length && <div style={{ paddingTop: 8, paddingBottom: 8 }}><Hint>Create an invitation, then open it on the device you want to connect.</Hint></div>}
        {paired.map(device => <div key={device.id} style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 8, paddingBottom: 8 }}><Label color={t.text} size={13} lineHeight={21.125} style={{ flexGrow: 1, minWidth: 0 }}>{`${device.label}${device.role ? ` · ${device.role}` : ''}`}</Label>{device.revoked ? <Label color={t.textSecondary} size={12} lineHeight={16}>Revoked</Label> : <Button variant="ghost" size="sm" testId={`revoke-${device.id}`} onClick={() => void run(async () => { await client.call('access.tokens.revoke', { token_id: device.id }); setDevices(list => list.map(d => d.id === device.id ? { ...d, revoked: true } : d)) })}>Revoke access</Button>}</div>)}
      </div>
      {!!error && <ProblemLine error={error.error} action={error.action} retry={() => void run(() => create())} testId="environment-access-error" />}
    </DialogBody>
  </>
}

/** Adding over SSH failed. A refused key gets its own fix (the `ssh-copy-id` line to run); anything else is worded by `describeProblem`. */
export function SshProblem({ error, target, showKeyCommand }: { error: Error; target: string; showKeyCommand: boolean }) {
  const t = useTheme()
  const refused = /Permission denied|publickey|ssh-copy-id/i.test(errorMessage(error))
  if (!refused) return <div testId="environment-setup-error"><ProblemLine error={error} action="add this machine over SSH" /></div>
  return <div testId="environment-setup-error" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
    <ProblemRow tone="warning" icon="lock" title="That machine didn’t accept your SSH key" body={showKeyCommand ? 'Copy your key to it with the command below, then try again.' : 'Copy your key to it with ssh-copy-id, then try again.'} detail={errorMessage(error)} testId="environment-setup-problem" />
    {showKeyCommand && <Label color={t.text} size={13} lineHeight={21.125} font={FONT_MONO}>{`ssh-copy-id ${target}`}</Label>}
  </div>
}

/** Adding a machine by address failed: an address on the other machine's own loopback or one that cannot be reached has a clearer sentence than the transport error. */
export function AddMachineProblem({ error, loopback, retry }: { error: Error; loopback: boolean; retry: () => void }) {
  const unreachable = /error sending request|connection refused|timed out|Unable to connect|ConnectionRefused|fetch failed|Unable to reach/i.test(errorMessage(error))
  if (unreachable && loopback) return <ProblemRow tone="warning" icon="alert" title="That address only works on the other machine" body="It points at the other machine's own loopback address. For a daemon that listens on 127.0.0.1, add it over SSH instead, or bind it to an address this device can reach." detail={errorMessage(error)} testId="environment-save-error" />
  if (unreachable) return <ProblemRow tone="neutral" icon="offline" title="Can’t reach that machine" body="Check its address and network connection, then try again." primary={{ label: 'Try again', onClick: retry }} detail={errorMessage(error)} testId="environment-save-error" />
  return <div testId="environment-save-error"><ProblemLine error={error} action="add this machine" retry={retry} /></div>
}
