import { Children, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { parsePairingInvitation, pairingInvitation, normalizeDaemonUrl } from '../../../../packages/koko-client/src/address.ts'
import { isPrivateCleartext } from '../../../../packages/koko-client/src/machineRoutes.ts'
import { deviceAccess } from '../../../../packages/koko-client/src/deviceAccess.ts'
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
import { DURATION, EASE, ZOOM } from '../motion/tokens.ts'
import { nextPresenceGeneration } from '../motion/Presence.tsx'
import { useEscapeLayer } from '../kit/AlertDialog.tsx'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import type { PaintTransformValue } from '@gpuix/native/host'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { copyText } from '../transcript/store.ts'
import { asError, errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { failure, ProblemLine, type Failure } from '../problems/Line.tsx'
import { toast } from '../shell/toasts.tsx'
import { saveMachine, setupSshEnvironment } from './actions.ts'
import { HostKeyProblem, trustHostKey } from './hostKeys.ts'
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
import { glyph, Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { readSshConfigHosts, type BootstrapProgress, type BootstrapStep } from './ssh.ts'
import { sshHostSpoken } from './sshHostSpoken.ts'
import { addMachineSpoken } from './addMachineSpoken.ts'
import { FONT_MONO } from '../theme.ts'
import { relativeTime } from '../shared/lib/format.ts'
import { DialogBody, DialogFooter, DialogHeader, Disclosure, ErrorText, Field, Hint } from './kit.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { TextField } from '../kit/Field.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { useMaskSensitive } from '../privacy/setting.ts'

type Screen = { kind: 'add' | 'pair'; target?: string; name?: string }
let screen: Screen | null = null
const listeners = new Set<() => void>()
export function showEnvironmentDialog(next: Screen | null) { screen = next; for (const listener of listeners) listener() }
export function EnvironmentDialogs() {
  const value = useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn) } }, () => screen)
  if (!value) return null
  const close = () => showEnvironmentDialog(null)
  return <Dialog onClose={close} width={value.kind === 'pair' ? 480 : 512} testId="environment-dialog">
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
  const [submitted, setSubmitted] = useState<string | null>(null)
  const [unreadIncludes, setUnreadIncludes] = useState<string[]>([])
  useEffect(() => { let live = true; void readSshConfigHosts(process.env.KOKO_SSH_CONFIG).then(found => { if (live) { setHosts(found.hosts); setUnreadIncludes(found.skipped) } }); return () => { live = false } }, [])
  const ready = !!name.trim() && !!target.trim()
  const hostKey = error instanceof HostKeyProblem
  const submit = async (trusted = false) => {
    if (busy || !ready || (hostKey && !trusted)) return
    setBusy(true); setError(null); setSteps({}); setSubmitted(name.trim()); controller.current = new AbortController()
    try {
      const saved = await setupSshEnvironment({ name, target, data_dir: dataDir }, progress => setSteps(old => ({ ...old, [progress.step]: progress })), controller.current.signal)
      toast.success(`Added ${saved.name}`); close()
    }
    catch (e) { setError(asError(e)) } finally { setBusy(false) }
  }
  /** The person confirmed the fingerprint they saw: record it, then run setup again. */
  const trust = async (problem: HostKeyProblem) => {
    if (busy) return
    setBusy(true); controller.current = new AbortController()
    try { await trustHostKey(problem, controller.current.signal) } catch (e) { setError(asError(e)); setBusy(false); return }
    setBusy(false); await submit(true)
  }
  /** The question is about one machine: editing the target drops it, so trust never applies to a different host. */
  const changeTarget = (value: string) => { setTarget(value); if (hostKey) setError(null) }
  const hostMatches = target ? hosts.filter(host => host.startsWith(target) && host !== target) : []
  const suggestions = hostMatches.slice(0, 4)
  const host = target.trim().replace(/^ssh:\/\//, '').replace(/^[^@]*@/, '')
  return <>
    <DialogHeader title="Add a machine" description="It joins your list of machines. Each keeps its own projects and threads, and you see them all together." onClose={close} />
    <div testId="add-machine-announcer" role="status" aria-live="polite" aria-label={addMachineSpoken({ name: submitted, phase: busy ? 'ssh' : 'idle', step: BOOTSTRAP_STEPS.find((step) => steps[step.id]?.state === 'running')?.label })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <DialogBody footer>
      {chooser}
      <Field label="Name"><TextField size="lg" width="100%" testId="environment-name" label="Name" autoFocus value={name} onChange={setName} disabled={busy} placeholder="Dev server" onSubmit={() => void submit()} /></Field>
      <Field label="Machine"><TextField size="lg" width="100%" testId="environment-machine" label="SSH machine" value={target} onChange={changeTarget} disabled={busy} placeholder="user@host" onSubmit={() => void submit()} />
        <div testId="ssh-host-announcer" role="status" aria-live="polite" aria-label={sshHostSpoken(target, hostMatches.length, suggestions.length)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
        {suggestions.length > 0 && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{suggestions.map(item => <Button key={item} variant="ghost" size="sm" testId={`ssh-host-${item}`} onClick={() => changeTarget(item)}>{item}</Button>)}</div>}
      </Field>
      {unreadIncludes.length > 0 && <div testId="ssh-unread-includes"><Hint>{`Hosts from ${unreadIncludes.length === 1 ? 'this file are' : 'these files are'} missing because your SSH config includes ${unreadIncludes.length === 1 ? 'it' : 'them'} but Koko could not read ${unreadIncludes.length === 1 ? 'it' : 'them'}: ${unreadIncludes.join(', ')}`}</Hint></div>}
      <Hint>Koko signs in with your SSH keys, never a password, installs and starts the daemon there, and pairs this device through a tunnel it keeps open. Aliases from ~/.ssh/config and host:port work too.</Hint>
      <Disclosure testId="environment-advanced" label="Advanced" open={advanced} toggle={() => setAdvanced(!advanced)} />
      {advanced && <Field label="Data directory on that machine (optional)"><TextField size="lg" width="100%" testId="environment-data-dir" label="Data directory on that machine (optional)" value={dataDir} onChange={setDataDir} disabled={busy} placeholder="~/.koko" onSubmit={() => void submit()} /></Field>}
      {!!Object.keys(steps).length && <div testId="environment-setup-progress" aria-label="Setup progress" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: ink(t, t.variant === 'dark' ? .06 : .08) }}>{BOOTSTRAP_STEPS.map(step => { const state = steps[step.id]?.state ?? 'pending'; return <div key={step.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}><div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, marginTop: 2 }}>{state === 'running' ? <Spinner size={13} /> : state === 'done' ? <Icon source={N.check} size={14} color="#10b981" /> : state === 'failed' ? <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: t.red }} /> : <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: ink(t, .4 * .58) }} />}</div><div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}><Label color={state === 'pending' ? t.textSecondary : t.text} size={13} lineHeight={17.5}>{step.label}</Label>{steps[step.id]?.detail && state !== 'failed' && <Hint>{steps[step.id]!.detail!}</Hint>}</div></div> })}</div>}
      {error instanceof HostKeyProblem ? <HostKeyQuestion problem={error} busy={busy} trust={() => void trust(error)} cancel={() => setError(null)} />
        : error && <SshProblem error={error} target={target.trim()} showKeyCommand={!!host} />}
    </DialogBody>
    <DialogFooter><Button size="lg" variant="primary" testId="environment-save" disabled={!ready || hostKey} busy={busy} onClick={() => void submit()}>{busy ? 'Setting up' : 'Set up and connect'}</Button></DialogFooter>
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
  const [awaitingApproval, setAwaitingApproval] = useState(false)
  const [submitted, setSubmitted] = useState<string | null>(null)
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
    setBusy(true); setError(null); setAwaitingApproval(false); setSubmitted(name.trim())
    try {
      const saved = await saveMachine({ name, address, code: code || undefined, token: token || undefined, expectedIdentity, allowLanCleartext: lanCleartext && allowLanCleartext, onAwaitingApproval: () => setAwaitingApproval(true) })
      toast.success(`Added ${saved.name}`); close()
    } catch (e) {
      setError(asError(e))
    } finally { setBusy(false); setAwaitingApproval(false) }
  }
  return <>
    <DialogHeader title="Add a machine" description="It joins your list of machines. Each keeps its own projects and threads, and you see them all together." onClose={close} />
    <div testId="add-machine-announcer" role="status" aria-live="polite" aria-label={addMachineSpoken({ name: submitted, phase: awaitingApproval ? 'waiting' : busy ? 'connecting' : 'idle' })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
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
      {awaitingApproval && <Hint>Waiting for approval on the other machine. Approve this device there, for example with koko pair approve.</Hint>}
      {!!error && <AddMachineProblem error={error} loopback={isLoopback(address)} retry={() => void submit()} />}
    </DialogBody>
    <DialogFooter><Button size="lg" variant="primary" testId="environment-save" disabled={!ready} busy={busy} onClick={() => void submit()}>{awaitingApproval ? 'Waiting for approval' : busy ? 'Connecting' : 'Save and connect'}</Button></DialogFooter>
  </>
}

export { isLoopbackAddress, suggestedAddress }

const ARROW_UP_RIGHT = glyph('arrow-up-right-01')
const PHONE = glyph('smart-phone-01')
const SHIELD = glyph('shield-01')
const WIFI = glyph('wifi-01')
const EXPAND = glyph('square-arrow-expand-01')

/** What each pairing role may do, from `ClientRole::scopes` (`koko-protocol/src/auth.rs`). */
const ROLES: { value: ClientRole; label: string; hint: string }[] = [
  { value: 'viewer', label: 'Viewer', hint: 'Read-only: it can follow threads and machines but not change them.' },
  { value: 'agent', label: 'Agent', hint: 'Runs threads and their tools and reviews changes. No terminal, accounts or network admin.' },
  { value: 'operator', label: 'Operator', hint: 'Everything an agent can do, plus direct terminal access.' },
  { value: 'admin', label: 'Admin', hint: 'Full control, including terminals, accounts and network administration.' },
]
const EXPIRY = [
  { value: 'never', label: 'Never' },
  { value: '3600', label: 'In 1 hour' },
  { value: '86400', label: 'In 24 hours' },
  { value: '604800', label: 'In 7 days' },
  { value: '2592000', label: 'In 30 days' },
]
const elevatedRole = (role: ClientRole) => role === 'operator' || role === 'admin'

/** 12/16.5 secondary text: the pairing dialog's captions. */
function Caption({ children, color, center = false, testId }: { children: ReactNode; color?: string; center?: boolean; testId?: string }) {
  const t = useTheme()
  const text = <Label color={color ?? t.textSecondary} size={12} lineHeight={16.5} style={center ? { textAlign: 'center' } : undefined}>{children}</Label>
  return testId ? <div testId={testId} style={{ display: 'flex', flexDirection: 'column' }}>{text}</div> : text
}

/** A small section heading over a group, with an optional trailing action. */
function GroupTitle({ title, detail, children }: { title: string; detail?: string; children?: ReactNode }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', gap: 6, minHeight: 24, paddingLeft: 2 }}>
    <Label color={ink(t, .8)} size={12} lineHeight={16} weight={600}>{title}</Label>
    {detail && <Label color={t.textTertiary} size={12} lineHeight={16}>{detail}</Label>}
    <div style={{ flexGrow: 1 }} />
    {children}
  </div>
}

/** A bordered card whose rows are split by hairlines. Falsy children are skipped. */
function Group({ children, testId }: { children: ReactNode; testId?: string }) {
  const t = useTheme()
  const rows = Children.toArray(children)
  return <div testId={testId} style={{ display: 'flex', flexDirection: 'column', borderRadius: 12, borderWidth: 1, borderColor: t.cardEdge, backgroundColor: t.variant === 'dark' ? ink(t, .02) : ink(t, .012) }}>
    {rows.map((row, index) => <div key={index} style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 10, borderTopWidth: index ? 1 : 0, borderColor: t.surfaceDivider }}>{row}</div>)}
  </div>
}

/** An icon, a title over a caption, and a trailing control: one line of a `Group`. */
function GroupRow({ icon, iconColor, title, caption, children }: { icon?: string; iconColor?: string; title: ReactNode; caption?: ReactNode; children?: ReactNode }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
    {icon && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, borderRadius: 8, flexShrink: 0, backgroundColor: ink(t, t.variant === 'dark' ? .06 : .05) }}><Icon source={icon} size={15} color={iconColor ?? t.iconSecondary} /></div>}
    <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      {typeof title === 'string' ? <Label color={t.text} size={13} lineHeight={18} weight={500} truncate>{title}</Label> : title}
      {caption && (typeof caption === 'string' ? <Caption>{caption}</Caption> : caption)}
    </div>
    {children && <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>{children}</div>}
  </div>
}

/** The six-digit code in mono cells, split three and three like a phone keypad entry. */
function CodeDigits({ code, expired }: { code: string; expired: boolean }) {
  const t = useTheme()
  return <div testId="pairing-code" aria-label={`Pairing code ${code}`} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>{code.split('').map((digit, index) => <div key={index} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 26, height: 34, marginLeft: index === 3 ? 6 : 0, borderRadius: 7, borderWidth: 1, borderColor: t.cardEdge, backgroundColor: ink(t, t.variant === 'dark' ? .05 : .03) }}><Label color={expired ? t.textTertiary : t.text} size={19} lineHeight={24} weight={500} font={FONT_MONO}>{digit}</Label></div>)}</div>
}

type Rect = { x: number; y: number; width: number; height: number }
/** The white QR tile at any size: the same margin and corner in proportion, so a scaled large tile lands exactly on the small one. */
function QrTile({ qr, size, testId }: { qr: string; size: number; testId?: string }) {
  const margin = Math.round(size * 0.0625)
  return <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: size, height: size, borderRadius: Math.round(size * 0.078), backgroundColor: '#ffffff', flexShrink: 0 }}><svg testId={testId} source={qr} style={{ width: size - margin * 2, height: size - margin * 2, color: '#000000' }} /></div>
}
const QR_THUMB = 128
/** Under the large QR: a 14 px gap, the code (34), an 8 px gap and one caption line. */
const QR_ZOOM_TAIL = 14 + 34 + 8 + 16.5
type Timing = { duration: number; ease: [number, number, number, number] }
const ZOOM_OPEN: Timing = { duration: ZOOM.open, ease: [...ZOOM.ease] }
const ZOOM_CLOSE: Timing = { duration: ZOOM.close, ease: [...ZOOM.ease] }

/**
 * The QR enlarged over the dialog. Pointer: the tile travels from the thumbnail to the centre on the zoom curve while the dialog fades
 * under it and the code rises in; a click anywhere or Escape sends it back into the thumbnail. Paint-only (no layout moves). Keyboard,
 * Reduce Motion and the stock addon open and close at once.
 */
function QrLightbox({ qr, code, expired, from, card, source, onClose }: { qr: string; code: string; expired: boolean; from: Rect | null; card: Rect; source: () => Rect | null; onClose: () => void }) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const root = useRef<PublicInstance | null>(null)
  const layer = useEscapeLayer(true)
  const size = Math.round(Math.max(160, Math.min(384, card.width - 96, card.height - QR_ZOOM_TAIL - 48)))
  const target: Rect = { x: card.x + (card.width - size) / 2, y: card.y + (card.height - (size + QR_ZOOM_TAIL)) / 2, width: size, height: size }
  const animated = PATCHED_NATIVE && !REDUCED_MOTION
  const onto = (r: Rect): PaintTransformValue => ({ scale: r.width / size, translateX: r.x + r.width / 2 - (target.x + size / 2), translateY: r.y + r.height / 2 - (target.y + size / 2) })
  // Decided once: the opening values must not restart on a re-render.
  const [start] = useState(() => (animated && from ? onto(from) : null))
  const [closing, setClosing] = useState<{ to: PaintTransformValue; generation: number } | null>(null)
  const done = useRef(false)
  const finish = () => { if (!done.current) { done.current = true; onClose() } }
  useEffect(() => { try { if (root.current) (renderer as { focusElement?: (id: number) => void }).focusElement?.(root.current.id) } catch { /* Window closed. */ } }, [renderer])
  const close = (keyboard: boolean) => {
    if (closing) return
    if (keyboard || !animated || !start) return finish()
    const back = source()
    setClosing({ to: back ? onto(back) : { scale: 0.9, opacity: 0 }, generation: nextPresenceGeneration() })
    setTimeout(finish, ZOOM.close * 1000 + 40)
  }
  const timing = closing ? ZOOM_CLOSE : ZOOM_OPEN
  return <>
    <div paintTransform={start ? { initial: { opacity: 0 }, animate: { opacity: closing ? 0 : 1 }, transition: timing, ...(closing ? { generation: closing.generation } : {}) } : undefined} style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, backgroundColor: t.popover }} />
    <div ref={root} testId="pairing-qr-zoom" role="dialog" aria-label="Pairing QR code, enlarged" tabIndex={0}
      onClick={() => close(false)}
      onKeyDown={e => { if ((e.key === 'escape' || e.key === 'enter' || e.key === 'space') && layer.claim()) close(true) }}
      style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
      <div paintTransform={start ? { initial: start, animate: closing ? closing.to : { scale: 1, translateX: 0, translateY: 0, opacity: 1 }, transition: timing, ...(closing ? { generation: closing.generation } : {}) } : undefined} style={{ display: 'flex' }}>
        <QrTile qr={qr} size={size} />
      </div>
      {/* The code waits until the tile is most of the way there, so it never shows over the dialog it is leaving. */}
      <div paintTransform={start ? { initial: { opacity: 0, translateY: 6 }, animate: closing ? { opacity: 0, translateY: 6 } : { opacity: 1, translateY: 0 }, ...(closing ? { transition: { duration: ZOOM.close * 0.5, ease: timing.ease }, generation: closing.generation } : { transition: timing, keyframes: [{ offset: 0.45, opacity: 0, translateY: 6 }] }) } : undefined} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, paddingTop: 14 }}>
        <CodeDigits code={code} expired={expired} />
        <Caption center>Click anywhere or press Esc to close</Caption>
      </div>
    </div>
  </>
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
  const [showRevoked, setShowRevoked] = useState(false)
  const renderer = useGpuixRequired()
  const thumb = useRef<PublicInstance | null>(null)
  const cardProbe = useRef<PublicInstance | null>(null)
  /** Pointer over (or keyboard focus on) the QR thumbnail: its enlarge badge shows. */
  const [thumbHot, setThumbHot] = useState(false)
  const [zoom, setZoom] = useState<{ from: Rect | null; card: Rect } | null>(null)
  const [error, setError] = useState<Failure | null>(null)
  const [exposureError, setExposureError] = useState<Error | null>(null)
  useEffect(() => {
    let live = true
    void client.call('access.exposure.get', {}).then((value) => { if (live) setExposure(value) }, () => { /* Older daemons have no exposure control; the card stays hidden. */ })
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
  // A QR that goes away (expired, a new address) takes its enlarged view with it.
  useEffect(() => { if (!qr) setZoom(null) }, [qr])
  const boundsOf = (node: PublicInstance | null): Rect | null => { const box = node ? (renderer as { getElementBounds?: (id: number) => Rect | null }).getElementBounds?.(node.id) : null; return box && box.width > 0 && box.height > 0 ? { x: box.x, y: box.y, width: box.width, height: box.height } : null }
  const openZoom = (keyboard: boolean) => { const card = boundsOf(cardProbe.current); if (card) setZoom({ from: keyboard ? null : boundsOf(thumb.current), card }) }
  const create = async (nextExposure = exposure) => {
    const expires_in_secs = expiry === 'never' ? undefined : Number(expiry)
    const next = await client.call('access.pairing.create', {
      role,
      ...(allowElevated && elevatedRole(role) ? { allow_elevated: true } : {}),
      ...(expires_in_secs ? { expires_in_secs } : {}),
    })
    setAddress(suggestedAddress(next.endpoints, nextExposure, activeEnvironment().local ? null : client.endpoint.url))
    setInvitation(next)
  }
  const run = async (action: string, work: () => Promise<void>) => { setBusy(true); setError(null); try { await work() } catch (e) { setError(failure(action, e)) } finally { setBusy(false) } }
  const createInvitation = () => void run('create the invitation', () => create())
  const refreshExposure = async () => {
    if (refreshingExposure || exposureBusy) return
    setRefreshingExposure(true)
    setExposureError(null)
    try {
      setExposure(await client.call('access.exposure.get', {}))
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
      // A live invitation follows the new exposure: a fresh code with the address the other device can now reach.
      if (invitation) await create(value)
    } catch (e) {
      setExposureError(asError(e))
    } finally {
      setExposureBusy(false)
    }
  }
  // One writes value for the status line, the switch and the device rows below.
  const access = deviceAccess(client.info?.scopes)
  const paired = devices.filter(d => d.label !== 'bootstrap')
  const active = paired.filter(d => !d.revoked)
  const revoked = paired.filter(d => d.revoked)
  const modeOptions = exposure ? tailscaleModeOptions(exposure) : []
  const activeMode = exposure ? effectiveTailscaleMode(exposure) : 'magic_dns_ws'
  const onboarding = exposure ? tailscaleOnboarding(exposure) : null
  const exposureActionUrl = exposureError ? extractTailscaleActionUrl(exposureError) : null
  const canFallbackMagicDnsWs = modeOptions.some(o => o.value === 'magic_dns_ws' && !o.unavailable)
  const roleInfo = ROLES.find(r => r.value === role)!
  const needsApproval = elevatedRole(role) && !allowElevated
  const loopback = !!address && isLoopbackAddress(address)
  const expiresAt = invitation ? new Date(invitation.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''
  // Masking for sharing/recording: pairing details and device names stay hidden, and the
  // actions that need a visible identity are disabled while they are.
  const masking = useMaskSensitive()
  const deviceCaption = (device: TokenInfo) => [device.role ? ROLES.find(r => r.value === device.role)?.label ?? device.role : null, device.last_used_at ? `used ${relativeTime(device.last_used_at)}${relativeTime(device.last_used_at) === 'now' ? '' : ' ago'}` : 'never used', device.expires_at ? `expires ${new Date(device.expires_at).toLocaleDateString([], { month: 'short', day: 'numeric' })}` : null].filter(Boolean).join(' · ')
  return <>
    <DialogHeader title="Pair a device" description={`Give a phone or another computer access to ${activeEnvironment().name}${machineHub().machineCount > 1 ? ' and, through it, your other machines' : ''}.`} onClose={close} />
    <DialogBody testId="environment-access-body" scroll>
      {exposure && <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <GroupTitle title="Connection" />
        <Group>
          <GroupRow icon={WIFI} iconColor={exposure.tailscale ? t.green : undefined} title="Reachable over Tailscale" caption={tailscaleSummaryHint(exposure)}>
            <Switch
              testId="environment-tailscale"
              aria-label="Reachable over Tailscale"
              checked={exposure.tailscale}
              disabled={exposureBusy || !access.writes || (!exposure.tailscale && !canEnableTailscale(exposure))}
              onCheckedChange={tailscale => void applyExposure(tailscale, tailscale ? defaultEnableMode(exposure) : undefined)}
            />
          </GroupRow>
          {supportsTailscaleModes(exposure) && exposure.tailscale_running && <>
            <Segmented fill size="sm" testId="environment-tailscale-mode" aria-label="Connection mode" value={activeMode} options={modeOptions} busy={exposureBusy || !access.writes} onChange={next => void applyExposure(true, next as TailscaleAccessMode)} />
            <Caption>{tailscaleModeCaption(exposure, activeMode)}</Caption>
          </>}
          {onboarding && <div testId={`tailscale-onboarding-${onboarding.kind}`} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <StatusDot tone={onboarding.tone} />
              <Label color={t.text} size={13} lineHeight={18} weight={600} style={{ flexGrow: 1, minWidth: 0 }}>{onboarding.title}</Label>
            </div>
            <Caption>{onboarding.body}</Caption>
            {onboarding.steps.length > 0 && <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              {onboarding.steps.map((step, idx) => <Caption key={idx}>{`${idx + 1}. ${step}`}</Caption>)}
            </div>}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, paddingTop: 2 }}>
              <Button size="sm" variant="secondary" iconAfter={ARROW_UP_RIGHT} testId="tailscale-onboarding-action" onClick={() => openUrl(onboarding.action.url)}>{onboarding.action.label}</Button>
              {onboarding.canRefresh && <Button size="sm" variant="ghost" testId="tailscale-recheck" busy={refreshingExposure} onClick={() => void refreshExposure()}>Check again</Button>}
            </div>
          </div>}
          {!!exposureError && <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <ProblemLine error={exposureError} action="change how this machine is reached" testId="environment-tailscale-error" />
            {(exposureActionUrl || canFallbackMagicDnsWs) && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {exposureActionUrl && <Button size="sm" variant="secondary" iconAfter={ARROW_UP_RIGHT} testId="tailscale-error-link" onClick={() => openUrl(exposureActionUrl)}>Open Tailscale link</Button>}
              {canFallbackMagicDnsWs && <Button size="sm" variant="ghost" testId="tailscale-fallback-ws" disabled={exposureBusy || !access.writes} onClick={() => void applyExposure(true, 'magic_dns_ws')}>Switch to MagicDNS WS</Button>}
            </div>}
          </div>}
        </Group>
      </div>}

      {invitation ? <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <GroupTitle title="Invitation" detail={`${roleInfo.label} · token expires ${EXPIRY.find(e => e.value === expiry)?.label.toLowerCase() ?? 'never'}`}>
          {access.writes && <Button size="sm" variant="ghost" testId="pairing-new" onClick={() => { setInvitation(null); setError(null) }}>Change access</Button>}
        </GroupTitle>
        <Group testId="pairing-invitation">
          {masking ? <Caption>Pairing details are hidden while sensitive details are masked. Turn masking off in Settings to show the code.</Caption> : <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            {qr && <div ref={thumb} testId="pairing-qr-open" role="button" aria-label="Enlarge pairing QR code" tabIndex={0} onClick={() => openZoom(false)} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') openZoom(true) }}
              onMouseEnter={() => setThumbHot(true)} onMouseLeave={() => setThumbHot(false)} onFocus={() => setThumbHot(true)} onBlur={() => setThumbHot(false)}
              style={{ display: 'flex', position: 'relative', flexShrink: 0, cursor: 'pointer', opacity: zoom ? 0 : 1 }}>
              <QrTile qr={qr} size={QR_THUMB} testId="pairing-qr" />
              {/* Only while pointed at, and inside the white margin's corner (tile margin plus the code's 4-module quiet zone, about
                  16 px at this size), so it never covers a module; at rest nothing sits on the code a phone scans. */}
              <div testId="pairing-qr-badge" paintTransform={PATCHED_NATIVE ? { initial: false, animate: { opacity: thumbHot ? 1 : 0, scale: thumbHot ? 1 : 0.85 }, transition: { duration: DURATION.quick, ease: [...EASE.out] } } : undefined}
                style={{ position: 'absolute', right: 1, bottom: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', width: 15, height: 15, borderRadius: 4, backgroundColor: 'rgba(0, 0, 0, 0.72)', pointerEvents: 'none', ...(PATCHED_NATIVE ? {} : { opacity: thumbHot ? 1 : 0 }) }}>
                <Icon source={EXPAND} size={10} color="#ffffff" />
              </div>
            </div>}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flexGrow: 1, minWidth: 0 }}>
              <Caption>{qr ? 'Scan with the Koko app, or enter the code' : 'Enter this code on the other device'}</Caption>
              <CodeDigits code={invitation.code} expired={expired} />
              <Caption testId="pairing-expiry-note" color={expired ? t.red : undefined}>{expired ? 'This code has expired.' : `Single use, valid until ${expiresAt}`}</Caption>
              {expired
                ? <Button size="md" variant="primary" icon="plus" testId="pairing-create" disabled={!access.writes} busy={busy} onClick={createInvitation} style={{ alignSelf: 'flex-start' }}>New code</Button>
                : <Button size="md" variant="primary" icon="copy" testId="pairing-copy" disabled={!link} onClick={() => { if (link) void copyText(link).then((ok) => { if (ok) toast('Copied pairing invitation') }) }} style={{ alignSelf: 'flex-start' }}>Copy invitation link</Button>}
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <Caption>Address the other device connects to</Caption>
            <TextField size="md" width="100%" mono testId="pairing-address" label="Connection address" value={address} onChange={setAddress} placeholder="https://machine.example.ts.net" invalid={!address || loopback} />
            {!address && <Caption color={t.warning}>Enter an address the other device can reach, such as your Tailscale HTTPS address.</Caption>}
            {loopback && <Caption color={t.warning}>{`This address only works on this machine.${exposure?.tailscale_ip && !exposure.tailscale ? ' Turn on Reachable over Tailscale to get one other devices can use.' : ' Enter one the other device can reach.'}`}</Caption>}
          </div>
          </>}
        </Group>
      </div> : access.writes ? <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <GroupTitle title="Access" />
        <Group>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Label color={t.text} size={13} lineHeight={18} weight={500} style={{ flexGrow: 1 }}>Role</Label>
              <Segmented size="sm" aria-label="Access role" testId="pairing-role" value={role} onChange={v => { setRole(v as ClientRole); if (!elevatedRole(v as ClientRole)) setAllowElevated(false) }} options={ROLES.map(({ value, label }) => ({ value, label }))} />
            </div>
            <Caption>{roleInfo.hint}</Caption>
          </div>
          {elevatedRole(role) && <GroupRow icon={SHIELD} iconColor={allowElevated ? t.warning : undefined} title="Approve elevated access" caption={`I understand this device can run terminal commands${role === 'admin' ? ' and administer accounts and the network' : ''}.`}>
            <Switch testId="pairing-allow-elevated" aria-label="Allow elevated pairing role" checked={allowElevated} onCheckedChange={setAllowElevated} />
          </GroupRow>}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={18} weight={500}>Access expires</Label>
              <Caption>When this device's access ends.</Caption>
            </div>
            <Select size="sm" width={132} label="Token expiry" testId="pairing-expiry" value={expiry} onValueChange={v => setExpiry(v ?? 'never')} options={EXPIRY} />
          </div>
        </Group>
        <Button size="lg" block variant="primary" icon="plus" testId="pairing-create" disabled={needsApproval} busy={busy} onClick={createInvitation} style={{ marginTop: 4 }}>Create invitation</Button>
        {needsApproval && <Caption center>Approve elevated access above to create an invitation with this role.</Caption>}
      </div> : null}

      {!!error && <ProblemLine error={error.error} action={error.action} retry={error.action === 'create the invitation' ? createInvitation : undefined} testId="environment-access-error" />}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <GroupTitle title="Paired devices" detail={active.length ? String(active.length) : undefined}>
          {access.writes && active.length > 1 && <Button variant="ghost" size="sm" danger testId="revoke-all" disabled={masking} onClick={() => void run('revoke the paired devices', async () => { await client.call('access.tokens.revoke_all', { except_self: true }); setDevices(list => list.map(d => d.label === 'bootstrap' ? d : { ...d, revoked: true })) })}>Revoke all</Button>}
        </GroupTitle>
        {active.length
          ? <Group testId="paired-devices">{active.map(device => <GroupRow key={device.id} icon={PHONE} title={masking ? 'Hidden device' : device.label} caption={deviceCaption(device)}>
              {access.writes && <Button variant="ghost" size="sm" danger testId={`revoke-${device.id}`} disabled={masking} onClick={() => void run('revoke the device', async () => { await client.call('access.tokens.revoke', { token_id: device.id }); setDevices(list => list.map(d => d.id === device.id ? { ...d, revoked: true } : d)) })}>Revoke</Button>}
            </GroupRow>)}</Group>
          : <div style={{ display: 'flex', paddingLeft: 2 }}><Caption>No devices yet. Create an invitation, then open it on the device you want to connect.</Caption></div>}
        {!access.writes && <Caption color={t.textTertiary}>This connection can see paired devices but cannot change access. Manage paired devices on that computer.</Caption>}
        {revoked.length > 0 && <>
          <Disclosure testId="paired-devices-revoked" label={`${revoked.length} revoked`} open={showRevoked} toggle={() => setShowRevoked(!showRevoked)} />
          {showRevoked && <Group testId="paired-devices-revoked-list">{revoked.map(device => <GroupRow key={device.id} icon={PHONE} title={masking ? 'Hidden device' : device.label} caption={device.role ? ROLES.find(r => r.value === device.role)?.label ?? device.role : undefined}>
            {access.writes && <>
              <Button variant="ghost" size="sm" testId={`restore-${device.id}`} disabled={masking} onClick={() => void run('restore the device', async () => { await client.call('access.tokens.restore', { token_id: device.id }); setDevices(list => list.map(d => d.id === device.id ? { ...d, revoked: false } : d)) })}>Restore</Button>
              <Button variant="ghost" size="sm" danger testId={`delete-${device.id}`} disabled={masking} onClick={() => void run('delete the device', async () => { await client.call('access.tokens.delete', { token_id: device.id }); setDevices(list => list.filter(d => d.id !== device.id)) })}>Delete</Button>
            </>}
          </GroupRow>)}</Group>}
        </>}
      </div>
    </DialogBody>
    {/* The card's box, for the lightbox's geometry: absolute children of the dialog card cover it. */}
    <div ref={cardProbe} style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, pointerEvents: 'none' }} />
    {zoom && qr && invitation && !masking && <QrLightbox qr={qr} code={invitation.code} expired={expired} from={zoom.from} card={zoom.card} source={() => boundsOf(thumb.current)} onClose={() => setZoom(null)} />}
  </>
}

/** Adding over SSH failed. A refused key gets its own fix (the `ssh-copy-id` line to run); anything else is worded by `describeProblem`. */
const keyName = (type: string) => type.startsWith('ecdsa') ? 'ecdsa' : type.replace(/^ssh-/, '').replace(/-cert-v01@openssh\.com$/, '')
/** ssh refused a host key (#214). Inline in the form, never a chained modal: first contact asks, a changed key needs a deliberate
 * choice beside the recorded fingerprints, a revoked key is refused without a choice. */
export function HostKeyQuestion({ problem, busy, trust, cancel }: { problem: HostKeyProblem; busy: boolean; trust: () => void; cancel: () => void }) {
  const t = useTheme()
  const fingerprint = (label: string, value: string, testId: string) => <div key={testId} testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
    <Label color={t.textSecondary} size={12} lineHeight={16}>{label}</Label>
    <Label color={t.text} size={13} lineHeight={19.5} font={FONT_MONO}>{value}</Label>
  </div>
  const offered = keyName(problem.type)
  if (problem.state === 'revoked') return <ProblemRow tone="danger" icon="lock" title={`The host key for ${problem.host} is revoked`} body="Koko never connects to a revoked key. Ask whoever runs that machine which key is current." detail={`${offered.toUpperCase()} ${problem.fingerprint}`} testId="host-key-revoked" />
  const changed = problem.state === 'changed'
  return <div testId="host-key-question" role="alert" style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: changed ? 'rgba(220, 38, 38, 0.45)' : ink(t, t.variant === 'dark' ? .12 : .14), backgroundColor: changed ? 'rgba(220, 38, 38, 0.08)' : 'transparent' }}>
    <Label color={t.text} size={14} lineHeight={21} weight={500}>{changed ? `The host key for ${problem.host} changed` : `First connection to ${problem.host}`}</Label>
    <Hint>{changed ? 'The machine may have been reinstalled, or someone may be intercepting the connection. Trust the new key only if you know why it changed.' : `Check that this fingerprint matches the machine before you trust it. On that machine, ssh-keygen -lf /etc/ssh/ssh_host_${offered}_key.pub prints it.`}</Hint>
    {changed && problem.recorded.map((key, index) => fingerprint(`Recorded ${keyName(key.type).toUpperCase()} key${key.source === 'yours' ? ', from your known_hosts' : ''}`, key.fingerprint, `host-key-recorded-${index}`))}
    {fingerprint(changed ? `New ${offered.toUpperCase()} key` : `${offered.toUpperCase()} key`, problem.fingerprint, 'host-key-offered')}
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
      <Button variant="ghost" testId="host-key-cancel" disabled={busy} onClick={cancel}>Cancel</Button>
      <Button variant={changed ? 'destructive' : 'primary'} testId="host-key-trust" busy={busy} onClick={trust}>{changed ? 'Trust the new key' : 'Trust and connect'}</Button>
    </div>
  </div>
}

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
