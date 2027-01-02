import { UpdatesSection, UpdateAllConfirm } from './Updates.tsx'
import { useUpdateRun, retryMachineUpdate } from '../machines/network.ts'
import { isUpdating, updateRunSummary } from '../../../../packages/koko-client/src/updateRun.ts'
import { writeClipboardText } from '../platform/os.ts'
import { useSettings, updateSettings } from './store.ts'
// Settings › Machines (design §5.2): your network. It replaces the environment switcher. One card per machine: its
// status and version, then icon chips for the OS, processor, memory, graphics and installed harnesses (the Tailscale name is a tooltip); Pause and Remove; machines found on the tailnet; Add by
// code; Update all machines. Everything goes through the `network.*` RPCs of the machine the user is at, which any member
// answers for the rest. Words come from `machinesModel.ts`.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { DoctorReport, FoundMachine, NetworkStatus, OutboxItem } from '../../../../packages/koko-client/src/types.ts'
import { Dialog, Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { toastProblem } from '../problems/toast.ts'
import { problemLine } from '../problems/describe.ts'
import { toast } from '../shell/toasts.tsx'
import { footerText } from '../machines/format.ts'
import { machineHub, useMachines } from '../machines/index.ts'
import { addFound, doctor, joinByCode, cancelOutbox, loadMachineInfo, mergeFound, pauseMachine, refreshNetwork, removeFromNetwork, renameMachine, retryOutbox, setFollowUpdates, setKeepReachable, setNetworkEnabled, showCode, updateAllMachines, useNetwork, useTailscaleSetup } from '../machines/network.ts'
import { showEnvironmentDialog } from '../environments/Dialogs.tsx'
import { stopSshTunnel } from '../environments/ssh.ts'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { canShowScreen, openScreen } from '../screen/store.ts'
import { StatusDot } from '../sidebar/MachineFilter.tsx'
import { DialogBody, DialogFooter, DialogHeader, ErrorText, Field, Hint } from '../environments/kit.tsx'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { FONT_MONO } from '../theme.ts'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { TextField } from '../kit/Field.tsx'
import { StatusChip } from '../kit/StatusChip.tsx'
import { Switch } from '../kit/Switch.tsx'
import { readClipboardAuto, setClipboardAuto } from '../machines/clipboard.ts'
import { MACHINE_WEIGHT_LABELS, MACHINE_WEIGHTS, type MachineWeight } from '../../../../packages/koko-client/src/machineBalance.ts'
import { Segmented } from '../kit/Segmented.tsx'
import { setBalancingEnabled, setMachineWeight, useBalancePrefs } from '../machines/balancePrefs.ts'
import { setBackgroundSyncMode, useBackgroundSyncMode, type BackgroundSyncMode } from '../machines/backgroundSync.ts'
import { S } from './glyphs.ts'
import { Row, Section } from './controls.tsx'
import { buildCards, doctorRows, doctorSummary, machinesReserve, outboxRows, reachableRow, unnamedMachines, type MachineCardModel, type MachinesShape } from './machinesModel.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { dismissNamesHint, namesHintDismissed } from '../machines/notice.ts'
import { configDir } from '../environments/registry.ts'
import { machineGlyph } from '../../../../packages/koko-client/src/machineMerge.ts'
import { openIntro, tailscaleGuide, tailscaleNote } from '../machines/intro.ts'
import { TAILSCALE_DOWNLOAD } from '../machines/NetworkIntro.tsx'
import { openUrl } from '../pulls/PrStates.tsx'
import { MachineSetupSection } from '../machines/MachineSetup.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { addMachineCodeSpoken, type AddMachineCodeAction } from './addMachineCodeSpoken.ts'
import { networkCheckSpoken } from './networkCheckSpoken.ts'

/** The shape this page last loaded, per environment, within the session (#786): while the member list is on
 * its way again the gated sections reserve that space, so the controls below them stay put. A context switch
 * has no shape of its own yet and keeps the existing placeholder. */
const lastShape = new Map<string, MachinesShape>()

export function Machines() {
  const t = useTheme()
  const net = useNetwork()
  useTailscaleSetup(net)
  const updateRun = useUpdateRun()
  const settingsState = useSettings()
  const machines = useMachines()
  const [removing, setRemoving] = useState<MachineCardModel | null>(null)
  const status = net.status
  // Each connected machine says what it has; the page asks once per machine each time it connects (one that could not
  // answer before is asked again when it comes back).
  const online = machines.filter((machine) => !machine.offline).map((machine) => machine.machineId).join(',')
  useEffect(() => { for (const id of online.split(',').filter(Boolean)) if (!net.infos[id]) void loadMachineInfo(id) }, [online])
  const latest = machines.find((machine) => machine.isLocal)?.version
  const cards = useMemo(() => buildCards({ rows: machines, members: status?.members ?? [], infos: net.infos, latest }).map(card => updateRun[card.machineId]?.phase === 'restarting' ? { ...card, status: 'Restarting…', tone: 'warn' as const, row: { ...card.row, offline: false } } : card), [machines, status, net.infos, latest, updateRun])
  // A machine the daemon reports online and this app has not reached: open the page, and it is dialed now instead of
  // after its backoff, once per visit (ADE-124).
  const reaching = cards.filter((card) => card.reaching && !card.row.connecting).map((card) => card.machineId).join(',')
  const dialed = useRef(new Set<string>())
  useEffect(() => {
    for (const id of reaching.split(',').filter(Boolean)) {
      if (dialed.current.has(id)) continue
      dialed.current.add(id)
      void machineHub().set.reach(id).catch(() => {})
    }
  }, [reaching])
  const found = (status?.found ?? []).filter((item) => !item.machine_id || !machines.some((machine) => machine.machineId === item.machine_id))
  const setup = <TailscaleSetup status={status} failed={!!net.statusFailed} hasOther={machines.length > 1 || found.length > 0} />
  const waiting = status?.outbox.queued ?? 0
  const environmentId = activeEnvironment().id
  useEffect(() => {
    if (status && !net.unavailable) lastShape.set(environmentId, { machines: machines.length, found: found.length, enabled: status.enabled })
  }, [status, net.unavailable, environmentId, machines.length, found.length])
  const reserve = !status && !net.unavailable && !net.statusFailed ? machinesReserve(lastShape.get(environmentId)) : null
  // Off (the default): say what it is and offer to turn it on, instead of an empty list. Saved machines still show.
  if (status && !status.enabled && !net.unavailable) return <>
    <Section id="your-network" title="Your network">
      {setup}
      <NetworkOff busy={net.busy === 'enabled'} />
    </Section>
    {cards.length > 1 && <Section id="saved-machines" title="Saved machines">
      {cards.filter((card) => !card.row.isLocal).map((card) => <MachineCardRow key={card.machineId} card={card} busy={net.busy === card.machineId} infoPending={net.infos[card.machineId] === undefined && !card.row.offline} onRemove={() => setRemoving(card)} />)}
    </Section>}
    {cards.length > 1 && <BackgroundSync />}
    {net.error && <Section title="Something went wrong"><Row title="" description={<ErrorText>{net.error}</ErrorText>} /></Section>}
    {removing && <RemoveDialog card={removing} others={cards.filter((card) => card.machineId !== removing.machineId && card.member)} onClose={() => setRemoving(null)} />}
  </>
  const doctorNames = new Map(cards.map((card) => [card.machineId, card.name]))
  const doctorSpoken = networkCheckSpoken(net.busy === 'doctor', net.doctor ? doctorSummary(net.doctor) : '', net.doctor ? doctorRows(net.doctor, doctorNames) : [])
  return <>
    <div testId="network-check-announcer" role="status" aria-live="polite" aria-label={doctorSpoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <NameYourMachines cards={cards} />
    <Section id="machines-list" title="Machines" accessory={machines.length > 1 ? <Label color={t.textSecondary} size={13} lineHeight={19.5}>{footerText(cards.map((card) => card.row), waiting)}</Label> : undefined}>
      {cards.map((card) => <MachineCardRow key={card.machineId} card={card} busy={net.busy === card.machineId} infoPending={net.infos[card.machineId] === undefined && !card.row.offline} onRemove={() => setRemoving(card)} />)}
      {!net.unavailable && setup}
    </Section>
    {!net.unavailable && machines.length > 1 && <ClipboardAuto machineId={machines.find((machine) => machine.isLocal)?.machineId} />}
    {machines.length > 1 && <BackgroundSync />}
    {machines.length > 1 && <Balancing cards={cards} />}
    {net.unavailable && <Section id="your-network" title="Your network"><Row title="Update this machine's daemon" description="It is older than your network features, so other machines can't be found from here yet. Update Koko, then come back." /></Section>}
    {!net.unavailable && !net.statusFailed && status?.tailscale?.running && found.length > 0 && <TailnetSection found={found} busy={net.busy} />}
    {reserve && reserve.found > 0 && <Reserve testId="machines-reserve-found" height={reserve.found} />}
    {!net.unavailable && status?.enabled && <MachineSetupSection />}
    {reserve && <Reserve testId="machines-reserve-setup" height={reserve.setup} />}
    {!net.unavailable && <AddByCode busy={net.busy === 'join'} />}
    {!net.unavailable && <Outbox items={net.outbox} machines={cards} />}
    {!net.unavailable && <Updates busy={net.busy === 'update'} following={status ? !!status.follow_updates : undefined} machines={cards} />}
    {!net.unavailable && status && <Section id="your-network" title="Your network" accessory={<Button testId="machines-intro" size="sm" variant="ghost" onClick={() => openIntro(true)}>What is this?</Button>}>
      <Row title="Let your machines find each other" description="Machines signed in to the same Tailscale account join without a code. Turn this off to leave the network and keep your machines separate."><Switch aria-label="Use your network" testId="machines-enabled" checked={status.enabled} disabled={net.busy === 'enabled'} onCheckedChange={(enabled) => void setNetworkEnabled(enabled).catch((e) => toastProblem(e, { action: 'change the network' }))} /></Row>
      <KeepReachable status={status.keep_reachable} busy={net.busy === 'reachable'} />
      {settingsState.settings?.network && <Row title="Keep network data" description="Keep cached project and thread lists from your other machines on this computer.">
        <Switch aria-label="Keep network data" testId="machines-keep-network-data" checked={settingsState.settings.network.keep_network_data !== false}
          onCheckedChange={(enabled) => void updateSettings({ network: { ...settingsState.settings!.network!, keep_network_data: enabled } })} />
      </Row>}
      <Row title="Check the network" description="Looks at Tailscale, the pairing and each machine, and says what to fix."><Button testId="machines-doctor" busy={net.busy === 'doctor'} onClick={() => void runDoctor()}>Run check</Button></Row>
      {net.doctor && <DoctorResults report={net.doctor} names={doctorNames} />}
    </Section>}
    {reserve && <Reserve testId="machines-reserve-network" height={reserve.network} />}
    {net.error && !net.unavailable && <Section title="Something went wrong"><Row title="" description={<ErrorText>{net.error}</ErrorText>} /></Section>}
    {removing && <RemoveDialog card={removing} others={cards.filter((card) => card.machineId !== removing.machineId && card.member)} onClose={() => setRemoving(null)} />}
  </>
}

/** Space held for a section the member list gates, while it loads again: invisible, unfocusable, and gone
 * the moment the list lands (or collapses, on a setup that turns out to have nothing to show). */
function Reserve({ testId, height }: { testId: string; height: number }) {
  return <div testId={testId} aria-hidden style={{ height, flexShrink: 0, pointerEvents: 'none' }} />
}

/** The network is off: the intro's one line, Turn on, and the way back to the intro. */
function NetworkOff({ busy }: { busy: boolean }) {
  const t = useTheme()
  const turnOn = () => void setNetworkEnabled(true).then(() => openIntro(true, 'on'), (e) => toastProblem(e, { action: 'turn on the network' }))
  return <div testId="machines-off" style={{ display: 'flex', alignItems: 'flex-start', gap: 16, paddingLeft: 18, paddingRight: 18, paddingTop: 18, paddingBottom: 18 }}>
    <BadgeStack />
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={t.text} size={14} lineHeight={21} weight={500}>Use all your computers from one window</Label>
      <Label color={t.textSecondary} size={14} lineHeight={21.7} style={{ maxWidth: 451 }}>Turn on the Koko network to use agents, terminals and previews on your other computers from this sidebar.</Label>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 12 }}>
        <Button testId="machines-turn-on" variant="primary" size="sm" busy={busy} onClick={turnOn}>Turn on Koko network</Button>
        <Button testId="machines-intro" variant="ghost" size="sm" onClick={() => openIntro(true)}>What is this?</Button>
      </div>
    </div>
  </div>
}

/** Three machine badges in a small cluster: this computer and two others. */
function BadgeStack() {
  const local = useMachines().find((machine) => machine.isLocal)
  const glyphs = [local?.glyph ?? machineGlyph({ machineId: 'example-macbook', name: 'MacBook' }), machineGlyph({ machineId: 'example-windows-pc', name: 'Windows PC' }), machineGlyph({ machineId: 'example-linux-server', name: 'Linux server' })]
  const at = [{ left: 0, top: 12 }, { left: 23, top: 1 }, { left: 23, top: 23 }]
  return <div style={{ display: 'flex', position: 'relative', width: 43, height: 44, flexShrink: 0 }}>
    {glyphs.map((glyph, i) => <div key={i} style={{ position: 'absolute', ...at[i] }}><MachineBadge glyph={glyph} size={20} /></div>)}
  </div>
}

/** Off by default and only for this machine: another machine's copies appear here only when both turned it on. */
function ClipboardAuto({ machineId }: { machineId: string | undefined }) {
  const [on, setOn] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { void readClipboardAuto().then(setOn, () => setOn(false)) }, [])
  if (!machineId) return null
  const change = (next: boolean) => {
    setBusy(true)
    void setClipboardAuto(machineId, next).then(() => setOn(next), (e) => toastProblem(e, { action: 'change the clipboard setting' })).finally(() => setBusy(false))
  }
  return <Section id="this-machine" title="This machine">
    <Row title="Share clipboard automatically" description="Copies you make here appear on your other machines that also turned this on. Anything that looks like a password or a key is never shared."><Switch aria-label="Share clipboard automatically" testId="machines-clipboard-auto" checked={!!on} disabled={on === null || busy} onCheckedChange={change} /></Row>
  </Section>
}

/** Background sync (#655): how much of the other computers this device keeps connected. Per device, Full by default;
 * shown only with more than one computer, so one computer (and phone or browser) sees no setting and no change. */
function BackgroundSync() {
  const mode = useBackgroundSyncMode()
  return <Section id="machines-background-sync" title="Background sync">
    <Row title="Other computers" description="Full keeps every computer's projects, chats and terminal alerts connected. Light keeps projects, chats and attention, and connects a computer's terminals when you open it; terminal finish alerts from a computer you have not opened yet wait until you do, and open terminals are never cut off. Saved on this device.">
      <Segmented
        aria-label="Background sync for other computers"
        testId="machines-background-sync-mode"
        options={[{ value: 'full', label: 'Full' }, { value: 'light', label: 'Light' }]}
        value={mode}
        onChange={(value) => setBackgroundSyncMode(value as BackgroundSyncMode)}
      />
    </Row>
  </Section>
}

/** Balancing new threads across machines (issue #268): this client's opt-in and per-machine weights. */
function Balancing({ cards }: { cards: MachineCardModel[] }) {
  const prefs = useBalancePrefs()
  return <Section id="machines-new-threads" title="New threads">
    <Row title="Balance across machines" description="New threads in shared projects start on the machine that can take them best: online, with an account for the model, and least busy. A machine you pick in the composer always wins, and the draft names where the thread will run before you send.">
      <Switch aria-label="Balance across machines" testId="machines-balance" checked={prefs.enabled} onCheckedChange={setBalancingEnabled} />
    </Row>
    {prefs.enabled && cards.map((card) => <Row key={card.machineId} title={card.row.isLocal ? `${card.name} (this computer)` : card.name} description={card.oftenOffline ? 'Often offline: online less than about 22 hours on most recent days. Balancing picks it only when nothing else can take the thread, and the label clears after sustained uptime.' : undefined}>
      <Segmented
        aria-label={`Balancing weight for ${card.name}`}
        testId={`machine-weight-${card.machineId}`}
        size="sm"
        options={MACHINE_WEIGHTS.map((weight) => ({ value: weight, label: MACHINE_WEIGHT_LABELS[weight] }))}
        value={prefs.weights[card.machineId] ?? 'normal'}
        onChange={(weight) => setMachineWeight(card.machineId, weight as MachineWeight)}
      />
    </Row>)}
  </Section>
}

function runDoctor() {
  // The result stays on the page (`DoctorResults`); a toast only says when the check itself could not run.
  return doctor().catch((e) => { toastProblem(e, { action: 'check the network' }) })
}

/** What "Run check" found: failures first, each with what to do next. It stays until the next check. */
function DoctorResults({ report, names }: { report: DoctorReport; names: ReadonlyMap<string, string> }) {
  const t = useTheme()
  const rows = doctorRows(report, names)
  return <div testId="machines-doctor-results" style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}>
    <Label color={t.textSecondary} size={13} lineHeight={20} weight={500}>{doctorSummary(report)}</Label>
    {rows.map((row) => <div key={row.id} testId={`doctor-${row.id}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', height: 20 }}><StatusDot tone={row.tone === 'bad' ? 'bad' : row.tone === 'warn' ? 'warn' : 'good'} /></div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flexGrow: 1 }}>
        <Label color={t.text} size={13} lineHeight={20}>{row.title}</Label>
        {row.next && <Label color={t.textSecondary} size={13} lineHeight={20}>{row.next}</Label>}
      </div>
    </div>)}
  </div>
}

/** Hosts name machines `srv1544252` and `VM-3-60-ubuntu`, and nobody can tell them apart: a one-time hint with a field per such machine. */
function NameYourMachines({ cards }: { cards: MachineCardModel[] }) {
  const t = useTheme()
  const [dismissed, setDismissed] = useState(() => namesHintDismissed(configDir()))
  const [names, setNames] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const unnamed = unnamedMachines(cards) as MachineCardModel[]
  if (dismissed || unnamed.length === 0) return null
  const save = (card: MachineCardModel) => {
    const next = (names[card.machineId] ?? '').trim()
    if (!next) return
    setBusy(card.machineId)
    void renameMachine(card.machineId, next).catch((e) => toastProblem(e, { action: 'rename the machine' })).finally(() => setBusy(null))
  }
  const dismiss = () => { dismissNamesHint(configDir()); setDismissed(true) }
  return <Section id="name-your-machines" title="Name your machines" accessory={<Button testId="machines-names-dismiss" size="sm" variant="secondary" onClick={dismiss}>Not now</Button>}>
    <Row title="" description={<Hint>{`${unnamed.length === 1 ? 'This machine has a name its host made up.' : 'These machines have names their hosts made up.'} A name you recognise shows on its badge, in the thread header and in the machine picker.`}</Hint>} />
    {unnamed.map((card) => <div key={card.machineId} testId={`name-hint-${card.machineId}`} style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 6, paddingBottom: 10 }}>
      <MachineBadge glyph={card.row.glyph} size={18} />
      <Label color={t.textSecondary} size={13} lineHeight={20} truncate style={{ width: 150, flexShrink: 0 }}>{card.name}</Label>
      <TextField testId={`name-hint-input-${card.machineId}`} label={`New name for ${card.name}`} width="100%" shell={{ flexGrow: 1 }} value={names[card.machineId] ?? ''} onChange={(value) => setNames({ ...names, [card.machineId]: value })} placeholder="For example, Studio PC" onSubmit={() => save(card)} />
      <Button testId={`name-hint-save-${card.machineId}`} variant="primary" size="sm" busy={busy === card.machineId} disabled={!(names[card.machineId] ?? '').trim()} onClick={() => save(card)}>Rename</Button>
    </div>)}
  </Section>
}

export function MachineCardRow({ card, busy, infoPending = false, onRemove }: { card: MachineCardModel; busy: boolean; /** Its `machines.info` has not answered yet: the chip rows reserve their height (#786). */ infoPending?: boolean; onRemove: () => void }) {
  const t = useTheme()
  const [renaming, setRenaming] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [name, setName] = useState(card.name)
  const { row } = card
  const save = () => {
    setRenaming(false)
    const next = name.trim()
    if (next && next !== card.name) void renameMachine(card.machineId, next).catch((e) => toastProblem(e, { action: 'rename the machine' }))
    else setName(card.name)
  }
  const { specs } = card
  const osGlyph = card.os === 'macos' ? S.osMacos : card.os === 'windows' ? S.osWindows : S.osLinux
  const nameLabel = <Label color={t.text} size={14} lineHeight={21} weight={500} truncate style={{ flexShrink: 1, minWidth: 0 }}>{card.name}</Label>
  const actions = <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
    {card.canRetry && <Button testId={`machine-retry-${card.machineId}`} size="sm" busy={retrying} onClick={() => { setRetrying(true); void machineHub().set.retry(card.machineId).catch((e) => toastProblem(e, { action: 'reach the machine' })).finally(() => setRetrying(false)) }}>Try again</Button>}
    {canShowScreen(row) && <Button testId={`machine-screen-${card.machineId}`} size="sm" onClick={() => openScreen(card.machineId)}>Remote control</Button>}
    {card.canPause && <Button testId={`machine-pause-${card.machineId}`} size="sm" busy={busy} onClick={() => void pauseMachine(card.machineId, !row.paused).catch((e) => toastProblem(e, { action: 'change the machine' }))}>{row.paused ? 'Resume' : 'Pause'}</Button>}
    {!row.isLocal && <Button testId={`machine-remove-${card.machineId}`} size="sm" variant="secondary" danger onClick={onRemove}>Remove</Button>}
  </div>
  return <div testId={`machine-${card.machineId}`} style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 16, paddingBottom: 16, opacity: row.offline && !row.paused ? 0.78 : 1 }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, minHeight: 28 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 1, minWidth: 0 }}>
        <MachineBadge glyph={row.glyph} size={18} />
        {renaming
          ? <TextField testId={`machine-name-${card.machineId}`} label="Machine name" size="md" width={240} autoFocus value={name} onChange={setName} onSubmit={save} onBlur={save} />
          : card.tsName ? <Tip label={card.tsName} side="bottom" size={Math.min(240, [...card.name].length * 8)}><div style={{ display: 'flex', flexShrink: 1, minWidth: 0 }}>{nameLabel}</div></Tip> : nameLabel}
        {row.isLocal && <Label color={t.textSecondary} size={12} lineHeight={18} style={{ flexShrink: 0 }}>This computer</Label>}
        {card.canRename && !renaming && <div style={{ display: 'flex', flexShrink: 0 }}><IconButton testId={`machine-rename-${card.machineId}`} label={`Rename ${card.name}`} icon={A.renameMachine} motion="renameMachine" size="sm" onClick={() => { setName(card.name); setRenaming(true) }} /></div>}
      </div>
      {actions}
    </div>
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 6 }}><StatusDot tone={card.tone} /><Label color={t.textSecondary} size={13} lineHeight={20}>{[card.status, card.version].filter(Boolean).join(' · ')}</Label>{card.oftenOffline && <Label color={t.textSecondary} size={13} lineHeight={20}>· Often offline</Label>}{card.behind && <Label color={t.textSecondary} size={13} lineHeight={20}>· Needs an update</Label>}</div>
    <div testId={`machine-specs-${card.machineId}`} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minHeight: 22 }}>
      {card.osLabel && <StatusChip icon={osGlyph}>{card.osLabel}</StatusChip>}
      {specs.cpu && <StatusChip icon={S.cpu}>{specs.cores ? `${specs.cpu} · ${specs.cores}` : specs.cpu}</StatusChip>}
      {specs.memory && <StatusChip icon={S.memory}>{specs.memory}</StatusChip>}
      {specs.gpus.length > 0 && <StatusChip icon={S.gpu}>{specs.gpus.join(', ')}</StatusChip>}
    </div>
    {!card.harnessesKnown && infoPending && <div testId={`machine-harnesses-pending-${card.machineId}`} aria-hidden style={{ height: 22, flexShrink: 0 }} />}
    {card.harnessesKnown && (card.harnesses.length > 0
      ? <div testId={`machine-harnesses-${card.machineId}`} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
        {card.harnesses.map((harness) => <StatusChip key={harness.kind} tone={harness.signedOut ? 'warning' : 'neutral'} lead={<ProviderMark kind={harness.kind} size={14} />}>{harness.signedOut ? `${harness.label} · signed out` : harness.label}</StatusChip>)}
      </div>
      : <Label color={t.textSecondary} size={13} lineHeight={20}>No agents installed</Label>)}
    {!card.member && <Label color={t.textSecondary} size={13} lineHeight={20}>Saved on this device, not in your network.</Label>}
  </div>
}

function TailscaleMark() {
  const t = useTheme()
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
    {[0, 1, 2].map(y => <div key={y} style={{ display: 'flex', gap: 2 }}>
      {[0, 1, 2].map(x => <div key={x} style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: y === 1 || (x === 1 && y === 2) ? t.text : ink(t, 0.22) }} />)}
    </div>)}
  </div>
}

function TailscaleSetup({ status, failed, hasOther }: { status: NetworkStatus | null; failed: boolean; hasOther: boolean }) {
  const [checking, setChecking] = useState(false)
  const note = tailscaleNote(status?.tailscale, failed)
  const connected = note === 'connected'
  const guide = tailscaleGuide[note] ?? tailscaleGuide.unknown
  const check = async () => {
    setChecking(true)
    try { await refreshNetwork() } finally { setChecking(false) }
  }
  const description = !connected ? guide.action
    : !status?.enabled ? 'Turn on the Koko network to find your other computers.'
    : !hasOther ? 'On your other computer, sign in to Tailscale with the same account and turn on the Koko network.' : undefined
  return <Row key={note} testId={`machines-tailscale-${note}`} lead={<TailscaleMark />} title={guide.title} description={description}>
    {note === 'missing' && <Button testId="machines-tailscale" variant="primary" size="sm" iconAfter={S.externalLink} motion="getTailscale" onClick={() => openUrl(TAILSCALE_DOWNLOAD)}>Get Tailscale</Button>}
    {note === 'missing' || connected
      ? <IconButton testId="machines-tailscale-check" label="Check Tailscale" icon={A.checkTailscale} motion="checkTailscale" size="sm" disabled={checking} onClick={() => void check()} />
      : <Button testId="machines-tailscale-check" size="sm" icon={A.checkTailscale} motion="checkTailscale" busy={checking} onClick={() => void check()}>Check status</Button>}
  </Row>
}

function TailnetSection({ found, busy }: { found: FoundMachine[]; busy: string | null }) {
  const t = useTheme()
  return <Section id="found-on-tailnet" title="Computers found on Tailscale">
    {found.map((item) => <Row key={item.found_id} title={item.name} description={[item.os, item.ts_name, item.version ? `Version ${item.version}` : null].filter(Boolean).join(' · ') || 'Running Koko'}>
      {item.action === 'code'
        ? <Label color={ink(t, 0.6)} size={13} lineHeight={20}>Enter the code shown on {item.name} below</Label>
        : <Button testId={`found-${item.found_id}`} variant="primary" size="sm" busy={busy === `found:${item.found_id}`} onClick={() => void (item.action === 'merge' ? mergeFound(item.found_id) : addFound(item.found_id).then((r) => { if (r.needs_code) toast.info(`Enter the code shown on ${item.name}`, { description: 'It could not be verified from here. Use Add by code.' }) })).catch((e) => toastProblem(e, { action: `add ${item.name}`, machine: item.name }))}>{item.action === 'merge' ? 'Merge' : 'Add'}</Button>}
    </Row>)}
  </Section>
}

function AddByCode({ busy }: { busy: boolean }) {
  const t = useTheme()
  const [code, setCode] = useState('')
  const [address, setAddress] = useState('')
  const [error, setError] = useState('')
  const [shown, setShown] = useState<{ code: string; endpoints: string[] } | null>(null)
  const [action, setAction] = useState<AddMachineCodeAction>(null)
  const ready = /^\d{6}$/.test(code.trim()) && !!address.trim()
  const add = async () => {
    if (action) return
    setAction('add'); setError('')
    try { const card = await joinByCode(code, address); toast.success(`Added ${card.name}`); setCode(''); setAddress('') } catch (e) { setError(problemLine(e, { action: 'add that machine' })) } finally { setAction(null) }
  }
  const show = async () => {
    if (action) return
    setAction('show'); setError('')
    try { const result = await showCode(); setShown({ code: result.code, endpoints: result.endpoints }) } catch (e) { setError(problemLine(e, { action: 'make a code' })) } finally { setAction(null) }
  }
  return <>
    <div testId="add-machine-code-announcer" role="status" aria-live="polite" aria-label={addMachineCodeSpoken(action, error, shown)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Section id="add-by-code" title="Add by code">
    <Row title="Add a machine" description="On the other machine, choose Show a code for this machine (or run koko machines code), then enter the code and its address here." />
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}>
      <TextField testId="machines-code" label="Code" width={110} mono value={code} onChange={setCode} placeholder="123456" onSubmit={() => void add()} />
      <TextField testId="machines-address" label="Address" width="100%" shell={{ flexGrow: 1 }} value={address} onChange={setAddress} placeholder="https://machine.ts.net" onSubmit={() => void add()} />
      <Button testId="machines-add" variant="primary" disabled={!ready || !!action} busy={busy || action === 'add'} onClick={() => void add()}>Add</Button>
    </div>
    <Row title="Add over SSH or an address" description="For a machine that is not on your Tailscale network, or one that runs an older Koko. Koko can install and start the daemon there over SSH."><Button testId="machines-add-ssh" onClick={() => showEnvironmentDialog({ kind: 'add' })}>Add a machine</Button></Row>
    <Row title="Show a code for this machine" description="Another machine of yours enters it to add this one."><Button testId="machines-show-code" busy={action === 'show'} disabled={!!action} onClick={() => void show()}>Show a code</Button></Row>
    {shown && <Row title="" description={<div testId="machines-shown-code" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><Label color={t.text} size={22} lineHeight={28} weight={600} font={FONT_MONO}>{shown.code}</Label><Hint>{shown.endpoints.length ? `Address: ${shown.endpoints.join(' · ')}` : 'No reachable address yet.'} The code works for ten minutes.</Hint></div>} />}
    {error && <Row title="" description={<ErrorText testId="machines-error">{error}</ErrorText>} />}
    </Section>
  </>
}

function Updates({ busy, following, machines }: { busy: boolean; following: boolean | undefined; machines: MachineCardModel[] }) {
  const net = useNetwork()
  const [error, setError] = useState('')
  const behind = machines.filter((card) => card.behind).length
  const updates = useUpdateRun()
  const rows = machines.map(m => {
    const row = updates[m.machineId]
    if (row && (!m.row.offline || row.phase === 'restarting')) {
      return m.version && row.currentVersion !== m.version && !isUpdating(row) ? { ...row, currentVersion: m.version } : row
    }
    return {
      machineId: m.machineId,
      name: m.name,
      phase: 'skipped' as const,
      currentVersion: m.version ?? '',
      startedAt: 0,
      text: m.row.offline ? 'Offline' : m.behind ? 'Ready to update' : 'Check for updates',
    }
  })
  const hasRun = machines.some(m => { const row = updates[m.machineId]; return !!row && (!m.row.offline || row.phase === 'restarting') })
  const active = rows.some(isUpdating)
  const [now, setNow] = useState(Date.now)
  const slowAt = Math.min(...rows.filter(isUpdating).map(r => r.startedAt)) + 180_000
  useEffect(() => { if (!active) return; const timer = setTimeout(() => setNow(Date.now()), Math.max(0, slowAt - Date.now())); return () => clearTimeout(timer) }, [active, slowAt])
  const [confirming, setConfirming] = useState(false)
  const members = net.status?.members ?? []
  const run = async () => {
    setError('')
    try { await updateAllMachines() } catch (e) { setError(problemLine(e, { action: 'update your machines' })) }
  }
  return <><UpdatesSection rows={rows} summary={error || (hasRun ? updateRunSummary(Object.fromEntries(rows.map(r => [r.machineId, r])), now) : behind ? `${behind} machines can update` : 'Check for updates on your machines.')} busy={busy} following={following} followBusy={net.busy === 'follow'} onUpdate={() => members.length ? setConfirming(true) : void run()} onRetry={id => void retryMachineUpdate(id).catch(e => toastProblem(e, { action: 'retry the update' }))} onFollow={enabled => void setFollowUpdates(enabled).catch(e => toastProblem(e, { action: 'change the setting' }))} /><UpdateAllConfirm open={confirming} members={members} onOpenChange={setConfirming} onConfirm={() => void run()} /></>
}

/** "Keep this machine reachable when Koko is closed" (ADE-119): the daemon starts at login while this machine is in a network. */
function KeepReachable({ status, busy }: { status: NetworkStatus['keep_reachable']; busy: boolean }) {
  const row = reachableRow(status)
  if (!status || !row) return null
  return <Row title="Keep this machine reachable when Koko is closed" description={row.problem ? <ErrorText>{row.description}</ErrorText> : row.description}>
    <Switch aria-label="Keep this machine reachable when Koko is closed" testId="machines-keep-reachable" checked={status.enabled} disabled={busy || row.locked} onCheckedChange={(enabled) => void setKeepReachable(enabled).catch((e) => toastProblem(e, { action: 'change the setting' }))} />
  </Row>
}

/** Work waiting for a machine that is away, or stuck: Retry sends it again, Cancel drops it (design §6.4). */
function Outbox({ items, machines }: { items: OutboxItem[]; machines: MachineCardModel[] }) {
  const t = useTheme()
  const net = useNetwork()
  const rows = outboxRows(items, new Map(machines.map((card) => [card.machineId, card.name])))
  if (rows.length === 0) return null
  const fail = (action: string) => (e: unknown) => { toastProblem(e, { action }) }
  return <Section id="outbox" title="Outbox" accessory={<Label color={t.textSecondary} size={13} lineHeight={19.5}>{`${rows.length} waiting`}</Label>}>
    {rows.map((row) => <Row key={row.id} title={row.title} description={row.detail}>
      {row.editText !== undefined && <Button testId={`outbox-copy-${row.id}`} size="sm" variant="secondary" onClick={() => void writeClipboardText(row.editText!).then(() => toast('Edit copied'), fail('copy your edit'))}>Copy edit</Button>}
      {row.canRetry && <Button testId={`outbox-retry-${row.id}`} size="sm" busy={net.busy === `outbox:${row.id}`} onClick={() => void retryOutbox(row.id).catch(fail('retry that work'))}>Retry</Button>}
      {row.canCancel && <Button testId={`outbox-cancel-${row.id}`} size="sm" variant="secondary" disabled={net.busy === `outbox:${row.id}`} onClick={() => void cancelOutbox(row.id).catch(fail('cancel that work'))}>Cancel</Button>}
    </Row>)}
  </Section>
}

function RemoveDialog({ card, others, onClose }: { card: MachineCardModel; others: MachineCardModel[]; onClose: () => void }) {
  const t = useTheme()
  const [stolen, setStolen] = useState(false)
  const [also, setAlso] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const remove = async () => {
    setBusy(true); setError('')
    try {
      if (card.member) await removeFromNetwork({ machine_id: card.machineId, stolen, also_remove: others.filter((other) => also[other.machineId]).map((other) => other.machineId) })
      else {
        const profile = machineHub().set.connection(card.machineId)?.record.legacyProfileId
        await machineHub().set.removeMachine(card.machineId)
        if (profile) stopSshTunnel(profile)
      }
      onClose()
    } catch (e) { setError(problemLine(e, { action: 'remove the machine' })); setBusy(false) }
  }
  return <Dialog onClose={onClose} width={480} testId="machine-remove-dialog">
    <DialogHeader title={`Remove ${card.name}?`} description={card.member ? `${card.name} leaves your network on every machine. Its projects and threads stay on it.` : `${card.name} is forgotten on this device. Its projects and threads stay on it.`} onClose={onClose} />
    <DialogBody footer>
      {card.member && <Field label="If it is lost or stolen"><div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Checkbox testId="machine-remove-stolen" aria-label="This machine might be lost or stolen" checked={stolen} onCheckedChange={setStolen} /><Label color={t.text} size={14} lineHeight={21}>This machine might be lost or stolen</Label></div><Hint>Every machine then drops the keys and device tokens it gave it.</Hint></Field>}
      {card.member && others.length > 0 && <Field label="Also remove machines it added">{others.map((other) => <div key={other.machineId} style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Checkbox testId={`machine-remove-also-${other.machineId}`} aria-label={`Also remove ${other.name}`} checked={!!also[other.machineId]} onCheckedChange={(checked) => setAlso({ ...also, [other.machineId]: checked })} /><Label color={t.text} size={14} lineHeight={21}>{other.name}</Label></div>)}</Field>}
      {error && <ErrorText testId="machine-remove-error">{error}</ErrorText>}
    </DialogBody>
    <DialogFooter><Button size="lg" onClick={onClose}>Cancel</Button><Button size="lg" variant="destructive" testId="machine-remove-confirm" busy={busy} onClick={() => void remove()}>{card.member ? 'Remove from network' : 'Forget machine'}</Button></DialogFooter>
  </Dialog>
}
