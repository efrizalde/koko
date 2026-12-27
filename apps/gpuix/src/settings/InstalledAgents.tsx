// Settings › Agent providers › Installed agents. Each row says what is true now: where the agent runs from (or why it can't
// run), when its update was last checked, and the one action that applies. Nothing here claims a state it hasn't read.
import { useEffect, useRef, useState } from 'react'
import { beginHarnessAsk, loadHarnessUpdates, registerInstalledAgentsAnnouncer, updateHarnesses, updateOnAllMachines, useHarnessUpdates } from '../harnessUpdates/store.tsx'
import { useNetwork } from '../machines/network.ts'
import { machineHub } from '../machines/index.ts'
import type { HarnessUpdate, ProviderKind, ProviderStatus } from '../../../../packages/koko-client/src/types.ts'
import { requireClient } from '../state.ts'
import { problemLine } from '../problems/describe.ts'
import { plainSentence } from '../../../../packages/koko-client/src/problems.ts'
import { AGENT_NAMES } from '../onboarding/model.ts'
import { loadProviders } from '../nav/live.ts'
import { useNav } from '../nav/store.ts'
import { canCheckForUpdates, canUpdateNow, cursorSdkLine, discoveryNote, failureDetail, installedAgentsOwnedKinds, installedAgentsSpoken, NO_AGENT_INFO, NO_AGENT_INFO_DETAIL, updateLine } from './installedAgentsModel.ts'
import { SkeletonRows } from './skeletons.tsx'
import { Label, useTheme } from '../ui.tsx'
import { Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { FONT_MONO } from '../theme.ts'
import { Button } from '../kit/Button.tsx'
import { AgentTile } from '../kit/AgentTile.tsx'
import { Row, Section } from './controls.tsx'
import { CursorSdkAction, type CursorSetup } from './Cursor.tsx'
import { Switch } from '../kit/Switch.tsx'
import { setProviderEnabled, useSettings } from './store.ts'

/** While an update waits or runs, its status is re-read on this interval; otherwise the list is read once. */
const BUSY_POLL_MS = 2000

export function InstalledAgents({ providers, customBinary, cursor }: { providers: ProviderStatus[]; customBinary: (kind: ProviderKind) => boolean; cursor: CursorSetup }) {
  const settings = useSettings().settings
  const providersLoaded = useNav((s) => s.providersLoaded)
  const disabledProviders = settings?.disabled_providers
  const records = useHarnessUpdates((s) => s.records)
  const updating = useHarnessUpdates((s) => s.starting)
  const allMachines = useHarnessUpdates((s) => s.allMachines)
  const members = useNetwork().status?.members ?? []
  const [failure, setFailure] = useState<{ kind: ProviderKind; text: string } | null>(null)
  const [starting, setStarting] = useState<ProviderKind | null>(null)
  const busy = records.some((record) => record.status === 'waiting' || record.status === 'updating')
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
  const spokenState = { providers, records, disabled: disabledProviders, starting: [...(starting ? [starting] : []), ...updating], failure, auto_update_harnesses: settings?.auto_update_harnesses ?? false }
  const owned = installedAgentsOwnedKinds(spokenState).join(',')
  useEffect(() => { announcer.current?.update(owned ? owned.split(',') as ProviderKind[] : []) }, [owned])
  // Follow a running update to its result; a daemon too old to send `harness_updates.changed` needs the re-read.
  useEffect(() => {
    if (!busy) return
    const timer = setTimeout(() => void loadHarnessUpdates(), BUSY_POLL_MS)
    return () => clearTimeout(timer)
  }, [busy, records])
  // An update that just finished may have changed a version.
  const [wasBusy, setWasBusy] = useState(false)
  useEffect(() => { if (wasBusy && !busy) void loadProviders(true); setWasBusy(busy) }, [busy])
  const check = async (kind: ProviderKind) => {
    setStarting(kind); setFailure(null)
    const ask = beginHarnessAsk(kind)
    try {
      await requireClient().call('harness_updates.run', { kind })
      ask.arm()
      await loadHarnessUpdates()
    } catch (e) {
      ask.end()
      setFailure({ kind, text: problemLine(e, { action: `check ${AGENT_NAMES[kind] ?? kind} for updates` }) })
    } finally { ask.clearBusy(); setStarting(null) }
  }
  const nameOf = (id: string) => members.find((member) => member.machine_id === id)?.name ?? 'Another machine'
  // Only with other machines to reach: on one machine, Update now is the same thing.
  const everywhere = members.length > 1
    ? <Button testId="agents-update-all-machines" size="sm" busy={allMachines} disabled={allMachines} onClick={() => void updateOnAllMachines(nameOf, machineHub().localMachineId)}>Update on all machines</Button>
    : null
  return (
    <>
      <div testId="installed-agents-announcer" role="status" aria-live="polite" aria-label={installedAgentsSpoken(spokenState)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Section id="installed-agents" title="Installed agents" accessory={everywhere}>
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
      {providers.map((provider) => {
        const record = records.find((item) => item.kind === provider.kind)
        return <AgentRow key={provider.kind} provider={provider} record={record} cursor={cursor}
          enabled={disabledProviders && !disabledProviders.includes(provider.kind)}
          failure={failure?.kind === provider.kind ? failure.text : null}
          checkable={canCheckForUpdates(provider, record, customBinary(provider.kind))}
          updatable={canUpdateNow(provider, record, customBinary(provider.kind))}
          starting={starting === provider.kind || updating.includes(provider.kind)} anyStarting={starting !== null} onCheck={() => void check(provider.kind)}
          onUpdate={() => void updateHarnesses([provider.kind])} />
      })}
      </Section>
    </>
  )
}

function AgentRow({ provider, record, cursor, failure, checkable, updatable, starting, anyStarting, onCheck, onUpdate, enabled }: {
  provider: ProviderStatus; record: HarnessUpdate | undefined; cursor: CursorSetup; failure: string | null
  checkable: boolean; updatable: boolean; starting: boolean; anyStarting: boolean; onCheck: () => void; onUpdate: () => void; enabled?: boolean
}) {
  const t = useTheme()
  const isCursor = provider.kind === 'cursor'
  const sdkLine = isCursor ? cursorSdkLine(cursor) : null
  const [expanded, setExpanded] = useState(false)
  const [details, setDetails] = useState(false)
  const note = discoveryNote(provider)
  const update = failure ? { text: failure, tone: 'warning' as const } : provider.available && (!isCursor || record?.update_available) ? updateLine(record) : null
  const running = record?.status === 'waiting' || record?.status === 'updating'
  const detail = failure ? null : failureDetail(record)
  const status = enabled === false ? 'Disabled for new work'
    : !provider.available ? sdkLine ?? (provider.unavailable_reason && plainSentence(provider.unavailable_reason)) ?? 'Not installed'
    : starting && !running ? 'Checking for updates…'
    : update?.text || note || 'Available'
  const path = provider.binary_path
  const name = provider.display_name
  return (
    <div testId={`agent-row-${provider.kind}`} style={{ display: 'flex', flexDirection: 'column', paddingLeft: 8, paddingRight: 18, paddingTop: 12, paddingBottom: 12, gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ display: 'flex', width: 24, flexShrink: 0 }}>
          {path && <Tip label={expanded ? 'Hide executable path' : 'Show executable path'}><div>
            <Button testId={`agent-path-${provider.kind}`} size="sm" variant="ghost" icon={expanded ? N.chevronDown : N.chevronRight}
              label={`${expanded ? 'Hide' : 'Show'} ${name} executable path`} onClick={() => setExpanded(!expanded)} />
          </div></Tip>}
        </div>
        <div style={{ flexShrink: 0, opacity: provider.available && enabled !== false ? 1 : 0.55 }}>
          <AgentTile name={name} kind={provider.kind} size={36} />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flexGrow: 1, flexBasis: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Label color={t.text} size={14} lineHeight={21} weight={500}>{name}</Label>
            {provider.version && <Label color={t.textSecondary} size={12} truncate style={{ minWidth: 0, flexShrink: 1 }}>{provider.version}</Label>}
          </div>
          <Label color={update?.tone === 'warning' ? t.warning : t.textSecondary} size={13} lineHeight={19} style={{ width: '100%' }}>{status}</Label>
          {note && note !== status && <Label color={t.textSecondary} size={13} lineHeight={19} style={{ width: '100%' }}>{note}</Label>}
        </div>
        {isCursor && enabled !== false && !provider.available && <CursorSdkAction setup={cursor} />}
        {enabled !== false && (updatable && !running
          ? <Button testId={`agent-update-${provider.kind}`} size="sm" disabled={anyStarting || starting} busy={starting} onClick={onUpdate}>Update now</Button>
          : checkable && <Tip label={`Check ${name} for updates`}><div>
            <Button testId={`agent-check-${provider.kind}`} variant="ghost" icon={N.refresh} label={`Check ${name} for updates`}
              disabled={anyStarting || running} busy={starting || running} onClick={onCheck} />
          </div></Tip>)}
        {enabled !== undefined && <Switch aria-label={`Use ${name} for new work`} testId={`settings-agent-enabled-${provider.kind}`} checked={enabled} onCheckedChange={(checked) => void setProviderEnabled(provider.kind, checked)} />}
      </div>
      {expanded && path && <Label color={t.textSecondary} size={12} lineHeight={18} font={FONT_MONO} style={{ marginLeft: 76, userSelect: 'text' }}>{path}</Label>}
      {detail && (details
        ? <div testId={`agent-failure-detail-${provider.kind}`} style={{ marginLeft: 76 }}><Label color={t.textSecondary} size={12} lineHeight={18} font={FONT_MONO} style={{ userSelect: 'text', width: '100%' }}>{detail}</Label></div>
        : <Button testId={`agent-failure-details-${provider.kind}`} size="sm" variant="ghost" onClick={() => setDetails(true)} style={{ alignSelf: 'flex-start', marginLeft: 68 }}>Show details</Button>)}
    </div>
  )
}
