// Settings › Agent providers › Installed agents, and the ones Koko supports that this machine doesn't have. Each row says
// what is true now and offers the one action that applies: update, try again, stop, or install. Checking for new versions
// is one button for the page, and it never installs anything.
import { useEffect, useRef, useState } from 'react'
import { canControlUpdates, checkForHarnessUpdates, loadHarnessUpdates, registerInstalledAgentsAnnouncer, stopHarnessUpdate, updateHarnesses, updateOnAllMachines, useHarnessUpdates } from '../harnessUpdates/store.tsx'
import { shortVersion } from '../harnessUpdates/model.ts'
import { useNetwork } from '../machines/network.ts'
import { machineHub } from '../machines/index.ts'
import type { HarnessUpdate, ProviderKind, ProviderStatus } from '../../../../packages/koko-client/src/types.ts'
import { plainSentence } from '../../../../packages/koko-client/src/problems.ts'
import { resolveAction } from '../problems/actions.ts'
import { loadProviders } from '../nav/live.ts'
import { useNav } from '../nav/store.ts'
import { canRunUpdater, canUpdateNow, checkedPhrase, discoveryNote, failureDetail, INSTALLED_WITH, installedAgentsOwnedKinds, installedAgentsSpoken, isBusy, isMissing, lastChecked, NO_AGENT_INFO, NO_AGENT_INFO_DETAIL, updateLine } from './installedAgentsModel.ts'
import { SkeletonRows } from './skeletons.tsx'
import { Label, ink, useTheme } from '../ui.tsx'
import { Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { FONT_MONO } from '../theme.ts'
import { Button } from '../kit/Button.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { AgentTile } from '../kit/AgentTile.tsx'
import { Row, Section } from './controls.tsx'
import { Switch } from '../kit/Switch.tsx'
import { setProviderEnabled, useSettings } from './store.ts'

/** A daemon too old to push its records is re-read this often while an update waits or runs. */
const BUSY_POLL_MS = 2000
/** Where a row's text starts: the disclosure, the tile and their gaps. */
const TEXT_INSET = 76

/** `onRefresh` runs after a check, for the page's other lists. */
export function InstalledAgents({ providers, customBinary, onRefresh }: { providers: ProviderStatus[]; customBinary: (kind: ProviderKind) => boolean; onRefresh: () => void }) {
  const t = useTheme()
  const settings = useSettings().settings
  const providersLoaded = useNav((s) => s.providersLoaded)
  const disabled = settings?.disabled_providers
  const records = useHarnessUpdates((s) => s.records)
  const starting = useHarnessUpdates((s) => s.starting)
  const allMachines = useHarnessUpdates((s) => s.allMachines)
  const members = useNetwork().status?.members ?? []
  const [checking, setChecking] = useState(false)
  useEffect(() => { void loadHarnessUpdates() }, [])
  // This section's summary owns only the finished and failed clauses it actually speaks; the rail announcer cedes
  // those kinds and keeps every result the summary replaces or does not cover. Registration is stable per mount, so
  // a result queued before the section opened stays with the follower.
  const announcer = useRef<ReturnType<typeof registerInstalledAgentsAnnouncer> | null>(null)
  useEffect(() => {
    const registration = registerInstalledAgentsAnnouncer()
    announcer.current = registration
    return () => { registration.dispose(); announcer.current = null }
  }, [])
  const spokenState = { providers, records, disabled, starting, checking, auto_update_harnesses: settings?.auto_update_harnesses ?? false }
  const owned = installedAgentsOwnedKinds(spokenState).join(',')
  useEffect(() => { announcer.current?.update(owned ? owned.split(',') as ProviderKind[] : []) }, [owned])
  const busy = records.filter(isBusy).map((record) => record.kind).join(',')
  useEffect(() => {
    if (!busy || canControlUpdates()) return
    const timer = setTimeout(() => void loadHarnessUpdates(), BUSY_POLL_MS)
    return () => clearTimeout(timer)
  }, [busy, records])
  // Each update that ends may have changed a version, whatever the others are still doing.
  const wasBusy = useRef('')
  useEffect(() => {
    const now = busy.split(',')
    if (wasBusy.current && wasBusy.current.split(',').some((kind) => !now.includes(kind))) void loadProviders(true).catch(() => {})
    wasBusy.current = busy
  }, [busy])
  // The elapsed time of a running update.
  const [now, setNow] = useState(() => Date.now())
  const running = records.some((record) => record.status === 'updating')
  useEffect(() => {
    if (!running) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  const refresh = async () => {
    setChecking(true)
    try {
      await Promise.all([checkForHarnessUpdates(), loadProviders(true).catch(() => {})])
      onRefresh()
    } finally {
      setNow(Date.now())
      setChecking(false)
    }
  }
  const recordOf = (kind: ProviderKind) => records.find((record) => record.kind === kind)
  const missing = providers.filter((provider) => isMissing(provider, disabled))
  const installed = providers.filter((provider) => !missing.includes(provider))
  const outdated = installed.filter((provider) => {
    const record = recordOf(provider.kind)
    return !disabled?.includes(provider.kind) && !isBusy(record) && !starting.includes(provider.kind) && canUpdateNow(provider, record, customBinary(provider.kind))
  }).map((provider) => provider.kind)
  const nameOf = (id: string) => members.find((member) => member.machine_id === id)?.name ?? 'Another machine'
  const checked = settings?.check_harness_versions === false ? 'Version checks are off' : checkedPhrase(lastChecked(records), now)
  const actions = <>
    {checked && !checking && <Label color={t.textSecondary} size={12} lineHeight={18}>{checked}</Label>}
    <Button testId="agents-check" size="sm" variant="ghost" icon={N.refresh} busy={checking} busyLabel={null} onClick={() => void refresh()}>{checking ? 'Checking…' : 'Check for updates'}</Button>
    {/* Only with other machines to reach: on one machine, Update all is the same thing. */}
    {members.length > 1
      ? <Button testId="agents-update-all-machines" size="sm" busy={allMachines} onClick={() => void updateOnAllMachines(nameOf, machineHub().localMachineId)}>Update on all machines</Button>
      : outdated.length > 1 && <Button testId="agents-update-all" size="sm" onClick={() => void updateHarnesses(outdated)}>{`Update all ${outdated.length}`}</Button>}
  </>
  return (
    <>
      <div testId="installed-agents-announcer" role="status" aria-live="polite" aria-label={installedAgentsSpoken(spokenState)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Section id="installed-agents" title="Installed agents" accessory={actions}>
        {!providers.length && (
          providersLoaded
            ? <Row title={NO_AGENT_INFO} description={NO_AGENT_INFO_DETAIL} />
            : <SkeletonRows
                testId="installed-agents-loading"
                label="Loading installed agents"
                rows={[
                  { lead: 36, leadRadius: 9, titleWidth: 112, descWidth: 210, control: 'switch' },
                  { lead: 36, leadRadius: 9, titleWidth: 96, descWidth: 184, control: 'switch' },
                  { lead: 36, leadRadius: 9, titleWidth: 124, descWidth: 196, control: 'switch' },
                ]}
              />
        )}
        {providers.length > 0 && installed.length === 0 && <Row title="No agents installed yet" description="Install one below to start a thread." />}
        {installed.map((provider) => <AgentRow key={provider.kind} provider={provider} record={recordOf(provider.kind)} now={now}
          custom={customBinary(provider.kind)} starting={starting.includes(provider.kind)} enabled={disabled && !disabled.includes(provider.kind)} />)}
      </Section>
      {missing.length > 0 && <Section title="Not installed">
        {missing.map((provider) => <MissingRow key={provider.kind} provider={provider} onInstalled={() => void refresh()} />)}
      </Section>}
    </>
  )
}

function AgentRow({ provider, record, now, custom, starting, enabled }: {
  provider: ProviderStatus; record: HarnessUpdate | undefined; now: number; custom: boolean; starting: boolean; enabled?: boolean
}) {
  const t = useTheme()
  const [expanded, setExpanded] = useState(false)
  const { kind, display_name: name, binary_path: path } = provider
  const off = enabled === false
  const busy = isBusy(record)
  const note = discoveryNote(provider)
  const update = updateLine(record, now)
  const status = off ? 'Off for new work'
    : busy ? update?.text
    : starting ? 'Getting ready to update'
    : !provider.available ? (provider.unavailable_reason && plainSentence(provider.unavailable_reason)) || 'Installed, but it can’t run'
    : custom ? 'Runs your own executable, so Koko doesn’t update it'
    : update?.text || note || 'Ready'
  const warning = !off && !busy && !starting && !custom && (!provider.available || update?.tone === 'warning')
  const detail = off || starting || custom ? null : failureDetail(record)
  const percent = !off && record?.status === 'updating' ? record.progress_percent : undefined
  const facts: { label: string; value: string | null | undefined; mono?: boolean }[] = [
    { label: 'Version', value: provider.version ?? record?.version },
    { label: 'Installed with', value: custom ? 'Your own executable' : record?.install && INSTALLED_WITH[record.install] },
    { label: 'Location', value: path, mono: true },
  ]
  const action = off ? null
    : busy ? <>
        <Spinner size={14} label={null} />
        {canControlUpdates() && <Button testId={`agent-stop-${kind}`} size="sm" variant="ghost" label={record?.status === 'waiting' ? `Cancel the ${name} update` : `Stop updating ${name}`} onClick={() => void stopHarnessUpdate(kind)}>{record?.status === 'waiting' ? 'Cancel' : 'Stop'}</Button>}
      </>
    : canUpdateNow(provider, record, custom) && <Button testId={`agent-update-${kind}`} size="sm" busy={starting} busyLabel={null} label={`Update ${name}`} onClick={() => void updateHarnesses([kind])}>{record?.status === 'failed' ? 'Try again' : 'Update'}</Button>
  return (
    <div testId={`agent-row-${kind}`} style={{ display: 'flex', flexDirection: 'column', paddingLeft: 8, paddingRight: 18, paddingTop: 12, paddingBottom: 12, gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ display: 'flex', width: 24, flexShrink: 0 }}>
          {(path || detail) && <Tip label={expanded ? 'Hide details' : 'Show details'}><div>
            <Button testId={`agent-details-${kind}`} size="sm" variant="ghost" icon={expanded ? N.chevronDown : N.chevronRight}
              label={`${expanded ? 'Hide' : 'Show'} ${name} details`} onClick={() => setExpanded(!expanded)} />
          </div></Tip>}
        </div>
        <div style={{ flexShrink: 0, opacity: provider.available && !off ? 1 : 0.55 }}>
          <AgentTile name={name} kind={kind} size={36} />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flexGrow: 1, flexBasis: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Label color={t.text} size={14} lineHeight={21} weight={500}>{name}</Label>
            {provider.version && <Label color={t.textSecondary} size={12} truncate style={{ minWidth: 0, flexShrink: 1 }}>{shortVersion(provider.version) ?? provider.version}</Label>}
          </div>
          <Label color={warning ? t.warning : t.textSecondary} size={13} lineHeight={19} style={{ width: '100%' }}>{status}</Label>
          {note && note !== status && <Label color={t.textSecondary} size={13} lineHeight={19} style={{ width: '100%' }}>{note}</Label>}
          {percent !== undefined && <div testId={`agent-progress-${kind}`} aria-label={`${name} update ${percent}%`} style={{ height: 3, borderRadius: 2, backgroundColor: ink(t, 0.1), width: 200, marginTop: 6 }}><div style={{ height: 3, borderRadius: 2, width: `${percent}%`, backgroundColor: t.textSecondary }} /></div>}
        </div>
        {action}
        {enabled !== undefined && <Switch aria-label={`Use ${name} for new work`} testId={`settings-agent-enabled-${kind}`} checked={enabled} onCheckedChange={(checked) => void setProviderEnabled(kind, checked)} />}
      </div>
      {expanded && <div testId={`agent-detail-${kind}`} style={{ display: 'flex', flexDirection: 'column', gap: 4, marginLeft: TEXT_INSET }}>
        {facts.map(({ label, value, mono }) => value ? <div key={label} style={{ display: 'flex', gap: 12 }}>
          <Label color={t.textTertiary} size={12} lineHeight={18} style={{ width: 88, flexShrink: 0 }}>{label}</Label>
          <Label color={t.textSecondary} size={12} lineHeight={18} font={mono ? FONT_MONO : undefined} style={{ userSelect: 'text', minWidth: 0, flexGrow: 1, flexBasis: 0 }}>{value}</Label>
        </div> : null)}
        {detail && <Label color={t.textSecondary} size={12} lineHeight={18} font={FONT_MONO} style={{ userSelect: 'text', width: '100%', paddingTop: 4 }}>{detail}</Label>}
        {!off && !starting && canRunUpdater(provider, record, custom) && <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 4 }}>
          <Button testId={`agent-run-updater-${kind}`} size="sm" onClick={() => void updateHarnesses([kind])}>Run its updater</Button>
          <Label color={t.textSecondary} size={12} lineHeight={18}>Koko can’t look up new versions for this install.</Label>
        </div>}
      </div>}
    </div>
  )
}

/** An agent Koko supports that isn't on this machine: Install types its command into a terminal, for the person to run. */
function MissingRow({ provider, onInstalled }: { provider: ProviderStatus; onInstalled: () => void }) {
  const { kind, display_name: name } = provider
  const install = resolveAction({ id: 'install_tool', label: 'Install', params: { tool: kind } }, { done: onInstalled })
  return <Row
    testId={`agent-missing-${kind}`}
    title={name}
    lead={<div style={{ display: 'flex', paddingRight: 4, opacity: 0.55 }}><AgentTile name={name} kind={kind} size={36} /></div>}
    description={install ? 'Opens a terminal with the install command ready to run.' : (provider.unavailable_reason && plainSentence(provider.unavailable_reason)) || 'Install it on this machine, then check again.'}
  >
    {install && <Button testId={`agent-install-${kind}`} size="sm" label={`Install ${name}`} onClick={install.onClick}>Install</Button>}
  </Row>
}
