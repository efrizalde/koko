// Settings › About (desktop `SettingsScreen.tsx` `About`, `AppUpdateRow`,
// `CommandLineRow`): the app version with its update action, the update track,
// the connected daemon, and the bundled `koko` command (`platform/cli.ts`).
import { useEffect, useState } from 'react'
import { Label, useTheme } from '../ui.tsx'
import { toast } from '../shell/toasts.tsx'
import { canCheckForUpdates, checkForAppUpdate, installAppUpdate, manualUpdateText, updateTrackChanged, useAppUpdate, type UpdateTrack } from '../platform/update.ts'
import { CopyUpdateCommand } from '../platform/UpdateSurface.tsx'
import { ReleaseHistorySection } from '../platform/WhatsNew.tsx'
import { cliStatus, installCli, managedCliCopy, removeOtherCli, uninstallCli, type CliStatus } from '../platform/cli.ts'
import { Row, Section } from './controls.tsx'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { writeClipboardText } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { cliActionPhrase, cliRefusedCopy } from './cliProblem.ts'
import { appUpdateSpoken } from './appUpdateSpoken.ts'
import { terminalCommandSpoken } from './terminalCommandSpoken.ts'
import { Button } from '../kit/Button.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { isConnectionPending, useResource } from './resource.ts'
import { InlineSkeleton, SkeletonRows } from './skeletons.tsx'
import { useApp } from '../state.ts'
import { latestSettings, updateSettings, useSettings } from './store.ts'
import { setNav } from '../nav/store.ts'
import { restartOnboarding } from '../onboarding/lifecycle.ts'

type Line = { text?: string; node?: React.ReactNode; tone?: 'muted' | 'warning' | 'error' }

/** `Row` with a description of several lines (desktop rows use spans with roles). */
function DetailRow({ title, lines, children, testId }: { title: string; lines: Line[]; children?: React.ReactNode; testId?: string }) {
  const t = useTheme()
  return <div testId={testId} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 20, paddingLeft: 18, paddingRight: 18, paddingTop: 16, paddingBottom: 16 }}>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexGrow: 1, minWidth: 0 }}>
      <Label color={t.text} size={14} lineHeight={21} weight={500}>{title}</Label>
      {lines.map((line, i) => line.node ? <div key={i} style={{ display: 'flex' }}>{line.node}</div> : <Label key={i} color={line.tone === 'error' ? t.red : line.tone === 'warning' ? t.text : t.textSecondary} size={14} lineHeight={21.7} style={{ maxWidth: 451 }}>{line.text}</Label>)}
    </div>
    {children && <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>{children}</div>}
  </div>
}

function AppUpdateRow() {
  const update = useAppUpdate(s => s)
  const busy = update.phase === 'checking' || update.phase === 'installing'
  const label = update.phase === 'checking' ? 'Checking…'
    : update.waitingForIdle ? 'Waiting for work to finish…'
    : update.phase === 'installing' ? (update.progress === null ? 'Installing…' : `Installing… ${Math.round(update.progress * 100)}%`)
    : update.downloading ? (update.progress === null ? 'Downloading…' : `Downloading… ${Math.round(update.progress * 100)}%`)
    : update.phase === 'available' ? (update.manual ? `Download ${update.version}` : update.downloaded ? `Install ${update.version} and restart` : `Update to ${update.version}`)
    : 'Check for updates'
  const status = update.phase === 'available' ? (update.manual ? `${update.version} is out. ${manualUpdateText(update.manual)}` : update.downloaded ? `${update.version} is downloaded and verified. Installing restarts the app. Running tasks continue.` : `${update.version} is ready. Installing restarts the app. Running tasks continue.`)
    : update.phase === 'error' ? update.error
    : update.phase === 'current' && update.unpublished ? `Koko ${update.unpublished} is out. This preview updates once its build is published.`
    : update.phase === 'current' && update.checkedAt ? `Up to date · checked ${new Date(update.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
    : null
  return <>
    <div testId="app-update-announcer" role="status" aria-live="polite" aria-label={appUpdateSpoken({ phase: update.phase, waiting: !!update.waitingForIdle, downloading: update.downloading, status })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <DetailRow title="Koko" testId="about-app" lines={[update.appVersion ? { text: update.appVersion } : { node: <InlineSkeleton width={68} height={13} label="Loading app version" /> }, ...(status ? [{ text: status, tone: update.phase === 'error' ? 'error' as const : 'muted' as const }] : [])]}>
      {update.phase === 'available' && update.manual?.command && <CopyUpdateCommand command={update.manual.command} testId="about-update-copy" />}
      {canCheckForUpdates() && <Button testId="about-update" disabled={busy} onClick={() => void (update.phase === 'available' ? installAppUpdate() : checkForAppUpdate({ manual: true }))}>{label}</Button>}
    </DetailRow>
  </>
}

const TRACK_OPTIONS = [{ value: 'stable', label: 'Stable' }, { value: 'dev', label: 'Dev' }] as const

/** A version with a prerelease part (`0.21.0-dev.2`) is a dev build. */
const isDevBuild = (version: string | null) => !!version && /^v?\d+\.\d+\.\d+-/.test(version)

/**
 * The daemon's `update_track` setting (shared across the machine network): this app and every daemon that updates
 * itself read it. Leaving Dev never downgrades; the status line says so.
 */
function UpdateTrackRow() {
  const { settings } = useSettings()
  const connectionStatus = useApp((s) => s.status)
  const appVersion = useAppUpdate(s => s.appVersion)
  if (!settings) {
    if (!isConnectionPending(connectionStatus)) return null
    return <SkeletonRows testId="about-update-track-loading" label="Loading update track" rows={[{ titleWidth: 96, descWidth: 320, control: 'segmented' }]} />
  }
  const track: UpdateTrack = settings.update_track === 'dev' ? 'dev' : 'stable'
  const status = track === 'dev' ? 'Switching back to Stable keeps this version until a stable release is newer.'
    : isDevBuild(appVersion) ? `Koko stays on ${appVersion} until a stable release is newer.`
    : undefined
  const choose = (value: string) => {
    const next = value === 'dev' ? 'dev' : 'stable'
    if (next === track) return
    // Look again only once the daemon saved it; a failed save shows its error and leaves the track as it was.
    void updateSettings({ update_track: next }).then(() => { if (latestSettings()?.update_track === next) updateTrackChanged(next) })
  }
  return <Row searchId="update-track" title="Update track" description="Dev gets new features first and may have rough edges. Stable gets them once they have settled." status={status} shared="update_track">
    <Segmented testId="about-update-track" aria-label="Update track" options={TRACK_OPTIONS} value={track} onChange={choose} />
  </Row>
}

export function About() {
  const info = useResource('daemon.info', {})
  return <>
    <Section id="about-app" title="About">
      <AppUpdateRow />
      <UpdateTrackRow />
      {info.error ? <div style={{ padding: 16 }}><ProblemLine error={info.error} action="read this machine's details" retry={info.refresh} testId="about-problem" /></div> : <>
        <Row title="Daemon" description={info.data?.version ?? (info.loading ? <InlineSkeleton width={84} height={13} label="Loading daemon version" /> : '-')} />
        <Row title="Protocol" description={info.data ? String(info.data.protocol_version) : (info.loading ? <InlineSkeleton width={42} height={13} label="Loading protocol version" /> : '-')} />
        <Row title="Host" description={info.data ? `${info.data.hostname} · ${info.data.os} ${info.data.arch}` : (info.loading ? <InlineSkeleton width={188} height={13} label="Loading host details" /> : '-')} />
        <Row title="Data" description={info.data?.data_dir ?? (info.loading ? <InlineSkeleton width={248} height={13} label="Loading data directory" /> : '-')} />
      </>}
      <Row searchId="setup-again" title="Setup Again" description="Run Koko’s setup flow again. Your projects, chats, and settings stay intact.">
        <Button testId="about-setup-again" onClick={() => { setNav({ settingsOpen: false }); restartOnboarding() }}>Setup Again</Button>
      </Row>
    </Section>
    <Section id="command-line" title="Command line"><CommandLineRow /></Section>
    <ReleaseHistorySection />
  </>
}

/** The `koko` command shipped inside the app: a link made here (macOS, a Linux AppImage), or the installer's or package's own (Windows, deb, rpm). */
function CommandLineRow() {
  const [status, setStatus] = useState<CliStatus | null>(null)
  const [busy, setBusy] = useState<'install' | 'uninstall' | 'remove' | null>(null)
  const [justInstalled, setJustInstalled] = useState(false)
  useEffect(() => {
    let canceled = false
    void cliStatus().then(next => { if (!canceled) setStatus(next) }).catch(() => { if (!canceled) setStatus({ method: 'unavailable', installed: false, problem: 'Could not check the terminal command.' } as CliStatus) })
    return () => { canceled = true }
  }, [])
  const run = async (action: 'install' | 'uninstall' | 'remove') => {
    setBusy(action)
    try {
      const next = action === 'install' ? await installCli() : action === 'uninstall' ? await uninstallCli() : await removeOtherCli(status?.resolved ?? '')
      setStatus(next)
      setJustInstalled(action !== 'uninstall' && next.installed)
    } catch (error) {
      const text = errorMessage(error)
      const refused = cliRefusedCopy(action, text)
      if (text === 'canceled') return
      if (refused) toast.problem(refused.title, { tone: 'warning', icon: 'lock', description: refused.body, secondary: { label: 'Copy', onClick: () => { void writeClipboardText(text).catch(() => {}) } } })
      else toastProblem(error, { action: cliActionPhrase(action), retry: () => void run(action) })
    } finally { setBusy(null) }
  }
  const announcer = (lines: string[]) => <div testId="terminal-command-announcer" role="status" aria-live="polite" aria-label={terminalCommandSpoken({ checking: !status, busy, lines })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  if (!status) return <>{announcer([])}<Row title="Terminal command" description={<InlineSkeleton width={196} height={13} label="Checking terminal command" />} /></>
  if (status.method === 'unavailable') {
    const line = status.problem ?? 'Not available in this build.'
    return <>{announcer([line])}<Row title="Terminal command" description={line} /></>
  }
  // Shorter, familiar paths in a terminal context: ~/.local/bin/koko.
  const tidy = (file: string) => status.home && (file.startsWith(`${status.home}/`) || file.startsWith(`${status.home}\\`)) ? `~${file.slice(status.home.length)}` : file
  const where = tidy(status.target ?? '')
  // The Windows installer and Linux packages own the command: say whether it is on PATH, offer nothing to install or remove.
  if (status.method === 'path' || status.method === 'package') {
    const copy = managedCliCopy(status.method === 'path' ? 'installer' : 'package') ?? ''
    const lines: Line[] = [{ text: status.installed ? `Installed at ${where}. It updates with the app.` : copy }, ...(status.problem ? [{ text: status.problem, tone: 'warning' as const }] : [])]
    return <>{announcer(lines.map(line => line.text ?? ''))}<DetailRow title="Terminal command" testId="about-cli" lines={lines} /></>
  }
  const description = status.installed ? `Installed at ${where}. It updates with the app.` : 'Run Koko from a terminal with koko. It stays in step with the app.'
  const other = status.resolved && (status.shadowed || !status.installed) ? status.resolved : null
  const otherVersion = status.resolved_version ? `koko ${status.resolved_version}` : 'another koko'
  const notes: Line[] = []
  if (status.problem) notes.push({ text: status.problem, tone: 'warning' })
  if (status.installed && status.shadowed && other) notes.push({ text: `Terminals still run ${otherVersion} at ${tidy(other)}, which comes first on your PATH.`, tone: 'warning' })
  else if (!status.installed && other) notes.push({ text: `Terminals currently run ${otherVersion} at ${tidy(other)}.` })
  if (status.installed && !status.target_on_path) notes.push({ text: `Add ${tidy(status.target ?? '').replace(/[\\/][^\\/]+$/, '')} to your PATH to use it.`, tone: 'warning' })
  else if (justInstalled && !status.shadowed) notes.push({ text: 'Open a new terminal window to use it.' })
  const canInstall = !status.installed && !status.problem
  const lines: Line[] = [{ text: description }, ...notes]
  return <>{announcer(lines.map(line => line.text ?? ''))}<DetailRow title="Terminal command" testId="about-cli" lines={lines}>
      {status.installed && status.shadowed && other && <Button testId="cli-remove-other" disabled={busy !== null} onClick={() => void run('remove')}>{busy === 'remove' ? 'Removing…' : 'Remove older copy'}</Button>}
      {canInstall && <Button testId="cli-install" variant="primary" disabled={busy !== null} onClick={() => void run('install')}>{busy === 'install' ? 'Installing…' : status.needs_admin ? 'Install…' : 'Install'}</Button>}
      {status.installed && <Button testId="cli-uninstall" disabled={busy !== null} onClick={() => void run('uninstall')}>{busy === 'uninstall' ? 'Uninstalling…' : 'Uninstall'}</Button>}
  </DetailRow></>
}
