// Settings › Computer use: `views/SettingsScreen.tsx` `ComputerUseSettings` and `AppNotes`.
// Access (switch, cursor mode, agent cursor, allowed apps), Setup (CuaDriver,
// permissions) and per-app notes. Status is read on open and re-read every 4 s
// only while setup is unfinished, like the desktop; nothing polls once it is ready.
import { asError, errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { writeClipboardText } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { useEffect, useState } from 'react'
import type { ComputerCheck, ComputerDriver, ComputerNote, ComputerPermission, ComputerStatus } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { toast } from '../shell/toasts.tsx'
import { getClient, useApp } from '../state.ts'
import { Label, ink, useTheme } from '../ui.tsx'
import { Row, Section, Select } from './controls.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { TokenChip } from '../kit/TokenChip.tsx'
import { Switch } from '../kit/Switch.tsx'
import { openSystemSettings, systemSettingsFailure } from './external.ts'
import { COMPUTER_UNSUPPORTED, COMPUTER_UNSUPPORTED_TITLE, DRIVER_NAME, INSTALL_CHECKS, checkTitle, OWN_ROW_CHECKS, PANE_ACCESSIBILITY, PANE_SCREEN, activeDriver, computerOs, computerSpoken, driverHint, driverSetting, noteKey, offeredDrivers, readyHint, safetyNote, thisComputer } from './computerModel.ts'
import { latestSettings, refreshSettings, updateSettings, useSettings } from './store.ts'
import { SkeletonRows } from './skeletons.tsx'
import { A } from '../motion/actionGlyphs.ts'

/** Mirrors the daemon's per-app limit (`computer/notes.rs`). */
const APP_NOTE_MAX_CHARS = 1500

export function ComputerUse() {
  const t = useTheme()
  const connected = useApp((s) => s.status === 'open')
  const { settings } = useSettings()
  const [status, setStatus] = useState<ComputerStatus | null>(null)
  const [loadError, setLoadError] = useState<Error | null>(null)
  const [busy, setBusy] = useState<'install' | 'grant' | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const computer = settings?.computer_use
  const enabled = computer?.enabled ?? false
  // "Always allow" on an approval card changes settings in the daemon; read them fresh so the allowed apps are current.
  useEffect(() => { if (connected) void refreshSettings() }, [connected])
  const allowed = computer?.always_allowed_apps ?? []
  useEffect(() => {
    const client = getClient()
    if (!client || !connected) return
    let canceled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      try {
        const next = await client.call('computer.status', {})
        if (canceled) return
        setStatus(next)
        setLoadError(null)
        // Keep checking while the user works through setup in System Settings.
        if (next.enabled && next.installed && !next.ready) timer = setTimeout(() => void poll(), 4000)
      } catch (error) {
        if (!canceled) setLoadError(asError(error))
      }
    }
    void poll()
    return () => { canceled = true; clearTimeout(timer) }
  }, [enabled, refreshKey, connected])
  const os = computerOs(status)
  const where = thisComputer(os)
  const offered = offeredDrivers(status, os)
  const driver = activeDriver(status, os, computer?.driver)
  const holder = status?.permission_holder || (driver === 'cua_driver' ? 'CuaDriver' : 'Koko')
  const run = async (action: 'install' | 'grant_permissions') => {
    const client = getClient()
    if (!client) return
    setBusy(action === 'install' ? 'install' : 'grant')
    try {
      setStatus(await client.call('computer.setup', { action }))
      if (action === 'grant_permissions') toast(`Follow ${holder}’s prompts`, { description: `Allow Accessibility and Screen Recording for ${holder} in System Settings. This page updates when they are on.` })
      setRefreshKey((key) => key + 1)
    } catch (error) {
      toastProblem(error, { action: action === 'install' ? `${driver === 'agent_desktop' ? 'set up' : 'install'} ${DRIVER_NAME[driver]}` : 'open permission setup', retry: () => void run(action) })
    } finally {
      setBusy(null)
    }
  }
  if (!settings) return null
  const needsInstall = !!status && (!status.installed || status.checks.some((check) => INSTALL_CHECKS.includes(check.name) && check.name !== 'installed' && !check.ok))
  const needsInstallMessage = status?.checks.find((check) => !check.ok && INSTALL_CHECKS.includes(check.name))?.message
  const readiness = !enabled ? undefined : status?.ready ? readyHint(os) : status ? 'Finish setup below to start.' : undefined
  const announcer = <div role="status" aria-live="polite" aria-label={computerSpoken({ failed: !!loadError, supported: status ? status.supported : null, busy, driverName: DRIVER_NAME[driver], update: !!status?.installed, enabled, ready: !!status?.ready, installed: !!status?.installed, needsInstall, readiness, installMessage: needsInstall ? needsInstallMessage : undefined })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  if (loadError && !status) return <>{announcer}<Section title="Computer use"><div style={{ padding: 16 }}><ProblemLine error={loadError} action="check computer use" retry={() => setRefreshKey((key) => key + 1)} testId="computer-problem" /></div></Section></>
  if (status && !status.supported) return <>{announcer}<Section title="Computer use"><Row title={COMPUTER_UNSUPPORTED_TITLE} description={COMPUTER_UNSUPPORTED} /></Section></>
  // Only macOS has permissions to grant; Windows and Linux show the doctor's checks instead.
  const permissions = os === 'macos' && !!status && status.enabled && status.installed && !needsInstall
  const missingPermission = !!permissions && (status.accessibility !== 'granted' || status.screen_recording !== 'granted')
  const problems = status?.checks.filter((check) => !check.ok && !OWN_ROW_CHECKS.includes(check.name)) ?? []
  const onChooseDriver = (value: string) => update({ driver: driverSetting(value as ComputerDriver, offered) })
  const openPane = (address: string, pane: string) => void openSystemSettings(address).catch((error) => toast.problem('Couldn’t open System Settings', { tone: 'warning', icon: 'lock', description: systemSettingsFailure(pane, '').replace(/^Couldn’t open System Settings\. /, ''), secondary: { label: 'Copy', onClick: () => { void writeClipboardText(errorMessage(error)).catch(() => {}) } } }))
  const update = (patch: Partial<NonNullable<typeof computer>>) => void updateSettings({ computer_use: { enabled, foreground: 'ask', ...latestSettings()?.computer_use, ...patch } })
    return <>
    {announcer}
    <Section id="computer-access" title="Access">
      <Row title={`Let agents use apps on ${where}`} description="Agents can read an app’s window and click and type in it. You approve each app the first time a conversation uses it." status={readiness}><Switch testId="computer-enabled" aria-label={`Let agents use apps on ${where}`} checked={enabled} onCheckedChange={(checked) => update({ enabled: checked })} /></Row>
      <Row title="Your cursor and keyboard" description="Agents work in the background and leave your cursor alone. When a step needs the real cursor, or you ask to watch, they can ask to take over for that app."><Select testId="computer-foreground" label="Your cursor and keyboard" value={computer?.foreground ?? 'ask'} onChange={(foreground) => update({ foreground: foreground as 'ask' | 'never' })} options={[{ value: 'ask', label: 'Ask first' }, { value: 'never', label: 'Never' }]} /></Row>
      {driver === 'cua_driver' && <Row title="Show the agent’s cursor" description="Draws a second cursor on screen where agents click. CuaDriver can use over a gigabyte of memory while it’s on. The preview in each chat shows every step either way."><Switch testId="computer-cursor" aria-label="Show the agent’s cursor" checked={computer?.show_cursor ?? false} onCheckedChange={(checked) => update({ show_cursor: checked })} /></Row>}
      <Row title="When agents ask first" description="This follows each chat’s permission mode. Full access never asks. Approve for me asks only before using your cursor. Other modes ask once per app, unless you allow it below." />
      <Row title="Apps allowed without asking" description={allowed.length ? 'Agents use these in the background without asking. They still ask before taking over your cursor.' : 'None yet. Choose “Always allow” when an agent asks to use an app.'}>
        {allowed.length > 0 && <div testId="computer-allowed" style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6, maxWidth: 320 }}>{allowed.map((app) => <AllowedApp key={app} app={app} onRemove={() => update({ always_allowed_apps: allowed.filter((item) => item !== app) })} />)}</div>}
      </Row>
      <Row title="" description={safetyNote(os)} />
    </Section>
    <Section id="computer-setup" title="Setup">
      {status && <Row title="Driver" description={driverHint(os, offered.length > 1)}>
        {offered.length > 1
          ? <Select testId="computer-driver" label="Driver" value={driver} onChange={onChooseDriver} options={offered.map((value) => ({ value, label: DRIVER_NAME[value] }))} />
          : <Label color={t.textSecondary} size={14} lineHeight={21}>{DRIVER_NAME[driver]}</Label>}
      </Row>}
      <Row title={DRIVER_NAME[driver]} status={needsInstall ? needsInstallMessage : undefined} description={!status ? 'Checking…' : status.installed ? <DriverVersion status={status} driver={driver} /> : driver === 'agent_desktop' ? 'The free, open-source program Koko uses to see and control other apps. Koko sets it up for you.' : 'The free, open-source app Koko uses to see and control other apps. It installs into Applications.'}>
        {needsInstall ? <InstallButton driver={driver} busy={busy === 'install'} disabled={busy !== null} update={!!status?.installed} onClick={() => void run('install')} /> : status?.installed ? <PermissionState state="granted" granted="Installed" /> : null}
      </Row>
      {os === 'macos' && driver === 'agent_desktop' && permissions && <Row title="" description={`agent-desktop acts through Koko, so ${holder} needs both permissions in System Settings. ${holder} is the app you’ll see in each list.`} />}
      {permissions && <Row title="Accessibility" description={`Lets ${holder} read app windows and click and type in them.`}><PermissionState state={status.accessibility} />{driver === 'agent_desktop' && status.accessibility !== 'granted' && <Button testId="computer-open-accessibility" size="sm" onClick={() => openPane(PANE_ACCESSIBILITY, 'Privacy & Security › Accessibility')}>Open Accessibility</Button>}</Row>}
      {permissions && <Row title="Screen Recording" description={`Lets ${holder} take screenshots of app windows.`}><PermissionState state={status.screen_recording} />{driver === 'agent_desktop' && status.screen_recording !== 'granted' && <Button testId="computer-open-screen" size="sm" onClick={() => openPane(PANE_SCREEN, 'Privacy & Security › Screen & System Audio Recording')}>Open Screen Recording</Button>}</Row>}
      {missingPermission && <Row title="" description={`${holder} asks macOS for both permissions. This page updates when they’re on.`}><Button testId="computer-grant" variant="primary" disabled={busy !== null} onClick={() => void run('grant_permissions')}>Grant access</Button></Row>}
      {!enabled && !!status?.installed && !needsInstall && <Row title="" description={os === 'macos' ? `Turn on computer use to check ${holder}’s permissions.` : 'Turn on computer use to check that it works here.'} />}
      {os === 'linux' && !!status?.session && <Row title="Display session" description={status.session} />}
      {os !== 'macos' && !!status?.installed && status.checks.filter((check) => !['installed', 'enabled'].includes(check.name)).map((check) => <CheckRow key={check.name} check={check} />)}
      {os === 'macos' && problems.map((check) => <Row key={check.name} title="" description={check.message} status={check.fix ?? undefined} />)}
      {os !== 'macos' && !status?.installed && problems.map((check) => <Row key={check.name} title="" description={check.message} status={check.fix ?? undefined} />)}
    </Section>
    <AppNotes />
  </>
}

function DriverVersion({ status, driver }: { status: ComputerStatus; driver: ComputerDriver }) {
  const t = useTheme()
  const signed = status.signed ? (driver === 'cua_driver' ? ' · Signed by Cua AI' : ' · Checksum verified') : ''
  return <div style={{ display: 'flex', flexDirection: 'column' }}><Label color={t.textSecondary} size={14} lineHeight={21.7}>{`Version ${status.version ?? 'unknown'}${signed}${status.required_version ? ` · needs ${status.required_version} or newer` : ''}`}</Label>{status.app_path && <Label color={t.textSecondary} size={14} lineHeight={21.7} truncate>{status.app_path}</Label>}</div>
}

function InstallButton({ driver, busy, disabled, update, onClick }: { driver: ComputerDriver; busy: boolean; disabled: boolean; update: boolean; onClick: () => void }) {
  const name = DRIVER_NAME[driver]
  const label = update ? `Update ${name}` : driver === 'agent_desktop' ? `Set up ${name}` : `Install ${name}`
  return <Button testId="computer-install" variant="primary" label={label} busy={busy} disabled={disabled && !busy} onClick={onClick}>{busy ? (driver === 'agent_desktop' ? 'Setting up…' : 'Installing…') : label}</Button>
}

/** One doctor check on Windows and Linux: the same check mark as the permission rows, the fix under a failing one. */
function CheckRow({ check }: { check: ComputerCheck }) {
  const t = useTheme()
  const title = checkTitle(check.name)
  return <Row title={title} description={check.message} status={check.ok ? undefined : check.fix ?? undefined}>
    <div role="status" aria-label={check.ok ? 'OK' : 'Needs attention'} style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>{check.ok && <Icon source={N.check} size={14} color={t.v('--success')} />}<Label color={check.ok ? t.textSecondary : t.text} size={12} lineHeight={16}>{check.ok ? 'OK' : 'Needs attention'}</Label></div>
  </Row>
}

/** `PermissionState`: a check and "Allowed"/"Installed", "Not allowed", or "Checking…". */
function PermissionState({ state, granted = 'Allowed' }: { state: ComputerPermission; granted?: string }) {
  const t = useTheme()
  const text = state === 'granted' ? granted : state === 'missing' ? 'Not allowed' : 'Checking…'
  return <div role="status" aria-label={text} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{state === 'granted' && <Icon source={N.check} size={14} color={t.v('--success')} />}<Label color={state === 'missing' ? t.text : t.textSecondary} size={12} lineHeight={16}>{text}</Label></div>
}

function AllowedApp({ app, onRemove }: { app: string; onRemove: () => void }) {
  return <TokenChip testId={`computer-allowed-chip-${app}`} removeTestId={`computer-allowed-${app}`} removeLabel={`Stop allowing ${app}`} onRemove={onRemove}>{app}</TokenChip>
}

function AppNotes() {
  const t = useTheme()
  const connected = useApp((s) => s.status === 'open')
  const [notes, setNotes] = useState<ComputerNote[] | null>(null)
  const [editing, setEditing] = useState<{ bundleId: string; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const client = getClient()
    if (!client || !connected) return
    let live = true
    client.call('computer.notes.list', {}).then((result) => live && setNotes(result.notes)).catch(() => live && setNotes([]))
    return () => { live = false }
  }, [connected])
  const save = async (note: ComputerNote, text: string) => {
    const client = getClient()
    if (!client) return
    setBusy(true)
    try {
      setNotes((await client.call('computer.notes.set', { bundle_id: note.bundle_id, text, app: note.app })).notes)
      setEditing(null)
      if (!text.trim()) toast(`Deleted the notes on ${note.app}`, { action: { label: 'Undo', onClick: () => void save(note, note.text) } })
    } catch (error) {
      toastProblem(error, { action: `save the notes on ${note.app}`, retry: () => void save(note, text) })
    } finally {
      setBusy(false)
    }
  }
  if (notes === null) {
    if (!connected) return null
    return (
      <Section id="app-notes" title="App notes">
        <SkeletonRows
          testId="computer-notes-loading"
          label="Loading app notes"
          rows={[{ titleWidth: 132, descWidth: 288, control: 'button' }]}
        />
      </Section>
    )
  }
  return <Section id="app-notes" title="App notes">
    <Row title="" description="When an app needs a non-obvious approach, agents note what worked. A later conversation sees an app’s notes the first time it uses that app." />
    {notes.length === 0 && <Row title="" description="No notes yet." />}
    {notes.map((note) => editing?.bundleId === noteKey(note)
      ? <div key={noteKey(note)} style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 16, paddingBottom: 16 }}>
        <Label color={t.text} size={14} lineHeight={21} weight={500}>{note.app}</Label>
        <TextArea testId="computer-note-text" label={`Notes on ${note.app}`} disabled={busy} value={editing.text} onChange={(text) => setEditing({ bundleId: noteKey(note), text })} minRows={5} maxRows={12} />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <Label color={editing.text.length > APP_NOTE_MAX_CHARS ? t.v('--destructive') : t.textSecondary} size={12} lineHeight={16}>{`${editing.text.length} of ${APP_NOTE_MAX_CHARS} characters`}</Label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button>
            <Button testId="computer-note-save" size="sm" variant="secondary" disabled={busy || editing.text === note.text || editing.text.length > APP_NOTE_MAX_CHARS} onClick={() => void save(note, editing.text)}>Save notes</Button>
          </div>
        </div>
      </div>
      : <Row key={noteKey(note)} title={note.app} description={<Label color={t.textSecondary} size={14} lineHeight={21.7} style={{ maxWidth: 451 }}>{note.text.split('\n').slice(0, 4).join('\n')}</Label>}>
        <Button testId={`computer-note-edit-${noteKey(note)}`} disabled={busy} onClick={() => setEditing({ bundleId: noteKey(note), text: note.text })}>Edit</Button>
        <IconButton testId={`computer-note-delete-${noteKey(note)}`} icon={A.deleteComputerNote} motion="deleteComputerNote" label={`Delete the notes on ${note.app}`} size="sm" disabled={busy} onClick={() => void save(note, '')} />
      </Row>)}
  </Section>
}

