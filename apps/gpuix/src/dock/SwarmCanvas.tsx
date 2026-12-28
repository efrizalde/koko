import { useMemo, useState } from 'react'
import {
  pluralizeSwarmUnit,
  swarmMemberCounts,
  swarmStatusSummary,
} from '../../../../packages/koko-client/src/swarm.ts'
import type { ThreadSwarmSnapshot } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { FILL_ISLAND } from '../MatrixLoader.tsx'
import { N } from '../nav/glyphs.ts'
import { muted } from '../nav/overlay.tsx'
import { useApp } from '../state.ts'
import { useThreadRecord } from '../tabs/Strip.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { DOCK_ICONS } from './icons.ts'
import { LoadingLines } from './loading.tsx'
import { DockEmpty, ErrorLine, Section } from './parts.tsx'
import { openSideThread } from './store.ts'
import { SwarmConstellation } from './SwarmConstellation.tsx'
import {
  AttentionRow,
  BoardFeed,
  PopCount,
  QuickSteerBar,
  SelectedMemberSpotlight,
  SwarmLiveTicker,
  WorkstreamRailRow,
} from './SwarmDeckParts.tsx'
import { useSwarm } from './swarmStore.ts'

export function SwarmCanvasTab({ threadId, width }: { threadId: string; width: number }) {
  const t = useTheme()
  const thread = useThreadRecord(threadId)
  const machineId = useApp((s) => (s.selectedId === threadId ? s.selectedMachineId : undefined))
  const { swarm, loaded, error, supported, refresh } = useSwarm(thread, { open: true })
  const [selectedMember, setSelectedMember] = useState<string | null>(null)
  const [showKilled, setShowKilled] = useState(false)
  const [channel, setChannel] = useState('')
  const [query, setQuery] = useState('')
  const [compactTab, setCompactTab] = useState<'plan' | 'board'>('plan')

  const counts = useMemo(() => swarmMemberCounts(swarm), [swarm])
  const summary = useMemo(() => swarmStatusSummary(swarm), [swarm])
  const wide = width >= 760

  const handleSelectMember = (name: string | null) => {
    setSelectedMember(name)
  }

  if (!supported) {
    return <DockEmpty icon={N.info} title="Swarm unavailable" body="Update this machine's daemon to inspect Antigravity swarms here." />
  }
  if (!loaded && !swarm) return <LoadingLines testId="swarm-tab-loading" />
  if (!swarm) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
        <ErrorLine error={error} action="load the swarm board" retry={refresh} testId="swarm-tab-problem" />
        <DockEmpty icon={N.users} title="No swarm yet" body="Run /swarm in this Antigravity thread to open the live constellation and board." />
      </div>
    )
  }

  const chosenMember = selectedMember ? (swarm.members ?? []).find((m) => m.name === selectedMember) ?? null : null
  const killedCount = (swarm.members ?? []).filter((m) => m.status === 'killed').length
  const leftWidth = wide ? Math.max(400, Math.round(width * 0.55)) : width
  const constellationWidth = Math.max(240, leftWidth - 32)
  const railWidth = Math.max(180, leftWidth - 54)

  const planColumn = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: '100%', minWidth: 0, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 20 }}>
      <SwarmConstellation
        swarm={swarm}
        width={constellationWidth}
        height={wide ? 284 : 210}
        compact={!wide}
        showKilled={showKilled}
        selectedMember={selectedMember}
        onSelectMember={handleSelectMember}
        onOpenSide={(targetId) => openSideThread(threadId, targetId, machineId)}
        testIdPrefix="swarm-tab-map"
      />
      <SwarmLiveTicker swarm={swarm} onSelectMember={handleSelectMember} />
      {chosenMember ? (
        <SelectedMemberSpotlight
          ownerId={threadId}
          machineId={machineId}
          member={chosenMember}
          swarmHead={swarm.head}
          onClear={() => setSelectedMember(null)}
          testId="swarm-tab-spotlight"
        />
      ) : (
        <Label color={muted(t, 0.65)} size={11}>
          Click any member node to inspect recent steps and filter the board.
        </Label>
      )}
      <PlanSections
        ownerId={threadId}
        machineId={machineId}
        swarm={swarm}
        railWidth={railWidth}
        onSelectMember={handleSelectMember}
      />
    </div>
  )

  return (
    <div {...FILL_ISLAND} testId="swarm-tab" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, width: '100%', overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 16, paddingRight: 12, paddingTop: 12, paddingBottom: 10, borderBottomWidth: 1, borderColor: t.surfaceDivider, flexShrink: 0 }}>
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, gap: 2 }}>
          <Label color={t.text} size={15} weight={600} truncate>{swarm.title || 'Swarm'}</Label>
          <Label color={muted(t, 0.72)} size={12} truncate>{summary}</Label>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <MetricChip label="working" count={counts.working} active={counts.working > 0} />
          <MetricChip label="posts" count={swarm.messages?.length ?? 0} />
          {counts.attention > 0 && <MetricChip label="alerts" count={counts.attention} warn />}
        </div>
        {killedCount > 0 && (
          <Button size="sm" variant="ghost" testId="swarm-tab-toggle-killed" onClick={() => setShowKilled((prev) => !prev)}>
            {showKilled ? `Hide stopped (${killedCount})` : `Show stopped (${killedCount})`}
          </Button>
        )}
        <IconButton testId="swarm-tab-refresh" icon={DOCK_ICONS.refresh} motion="refreshLinks" label="Refresh swarm board" size="sm" onClick={refresh} />
      </div>
      <ErrorLine error={error} action="refresh the swarm board" retry={refresh} testId="swarm-tab-problem" />

      {wide ? (
        <div style={{ display: 'flex', flexDirection: 'row', flexGrow: 1, minHeight: 0, minWidth: 0, width: '100%', overflow: 'hidden' }}>
          <div style={{ display: 'flex', flexDirection: 'column', width: leftWidth, flexShrink: 0, minHeight: 0, minWidth: 0, overflow: 'hidden', overflowY: 'scroll' }}>
            {planColumn}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0, overflow: 'hidden', borderLeftWidth: 1, borderColor: t.surfaceDivider }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 4, flexShrink: 0 }}>
              <Label color={t.text} size={12} weight={600}>
                {selectedMember ? `Board · @${selectedMember}` : 'Live board'}
              </Label>
              <Label color={muted(t, 0.66)} size={11}>
                {pluralizeSwarmUnit(swarm.messages?.length ?? 0, 'post')}
              </Label>
            </div>
            <BoardFeed
              ownerId={threadId}
              swarm={swarm}
              channel={channel}
              memberFilter={selectedMember ?? ''}
              query={query}
              onChannel={setChannel}
              onMember={(name) => setSelectedMember(name || null)}
              onQuery={setQuery}
              listTestId="swarm-tab-board"
            />
            <QuickSteerBar
              ownerId={threadId}
              machineId={machineId}
              targetMember={selectedMember}
              onClearTarget={() => setSelectedMember(null)}
              testId="swarm-tab-steer"
            />
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
          <div style={{ display: 'flex', paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 4, flexShrink: 0 }}>
            <Segmented
              options={[
                { label: 'Overview', value: 'plan' },
                { label: 'Board', value: 'board', ...(swarm.messages?.length ? { count: swarm.messages.length } : {}) },
              ]}
              value={compactTab}
              size="sm"
              tone="neutral"
              aria-label="Swarm canvas view"
              onChange={(v) => setCompactTab(v as 'plan' | 'board')}
            />
          </div>
          {compactTab === 'plan' ? (
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, overflowY: 'scroll' }}>
              {planColumn}
            </div>
          ) : (
            <BoardFeed
              ownerId={threadId}
              swarm={swarm}
              channel={channel}
              memberFilter={selectedMember ?? ''}
              query={query}
              onChannel={setChannel}
              onMember={(name) => setSelectedMember(name || null)}
              onQuery={setQuery}
              listTestId="swarm-tab-board"
            />
          )}
          <QuickSteerBar
            ownerId={threadId}
            machineId={machineId}
            targetMember={selectedMember}
            onClearTarget={() => setSelectedMember(null)}
            testId="swarm-tab-steer"
          />
        </div>
      )}
    </div>
  )
}

function MetricChip({ label, count, active = false, warn = false }: { label: string; count: number; active?: boolean; warn?: boolean }) {
  const t = useTheme()
  const color = warn ? t.warning : active ? t.green : t.textSecondary
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, height: 22, paddingLeft: 8, paddingRight: 8, borderRadius: 999, backgroundColor: ink(t, 0.05) }}>
      <PopCount value={count} color={color} size={11} weight={600} />
      <Label color={muted(t, 0.7)} size={11}>{label}</Label>
    </div>
  )
}

function PlanSections({
  ownerId,
  machineId,
  swarm,
  railWidth,
  onSelectMember,
}: {
  ownerId: string
  machineId?: string
  swarm: ThreadSwarmSnapshot
  railWidth: number
  onSelectMember: (name: string) => void
}) {
  const t = useTheme()
  const attention = swarm.attention ?? []
  const goal = swarm.plan?.goal
  const overview = swarm.overview
  const workstreams = overview?.workstreams ?? []
  const tracks = swarm.plan?.threads ?? []
  const milestones = overview?.milestones ?? []
  const risks = overview?.risks ?? []

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {attention.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Section label={`Attention · ${attention.length}`} />
          {attention.map((item) => (
            <AttentionRow key={item.id} ownerId={ownerId} machineId={machineId} item={item} onSelectMember={onSelectMember} />
          ))}
        </div>
      )}
      {(goal || overview?.headline) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: 12, borderRadius: 11, backgroundColor: t.buttonSecondary }}>
          <Label color={t.text} size={13} weight={600} style={{ whiteSpace: 'normal' }}>{goal?.title || overview?.headline || ''}</Label>
          {(goal?.line || (goal?.title && overview?.headline)) && (
            <Label color={muted(t, 0.78)} size={12} lineHeight={18} style={{ whiteSpace: 'normal' }}>{goal?.line || overview?.headline}</Label>
          )}
          {overview?.phase_label && <Label color={muted(t, 0.65)} size={11}>{overview.phase_label}</Label>}
        </div>
      )}
      {workstreams.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Section label={`Workstreams · ${workstreams.length}`} />
          {workstreams.map((stream) => (
            <WorkstreamRailRow
              key={stream.id}
              stream={stream}
              members={swarm.members ?? []}
              railWidth={railWidth}
              onSelectOwner={onSelectMember}
            />
          ))}
        </div>
      )}
      {workstreams.length === 0 && tracks.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Section label={`Tracks · ${tracks.length}`} />
          {tracks.map((track) => (
            <div key={track.id} style={{ display: 'flex', flexDirection: 'column', gap: 3, padding: 10, borderRadius: 10, backgroundColor: t.surface, borderWidth: 1, borderColor: t.borderLight }}>
              <Label color={t.text} size={12} weight={600}>{track.title}</Label>
              {track.goal && <Label color={muted(t, 0.75)} size={11} style={{ whiteSpace: 'normal' }}>{track.goal}</Label>}
              {!!track.tasks?.length && <Label color={muted(t, 0.65)} size={10}>{track.tasks.join(', ')}</Label>}
            </div>
          ))}
        </div>
      )}
      {milestones.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <Section label={`Milestones · ${milestones.length}`} />
          {milestones.map((item) => (
            <div key={item.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, paddingLeft: 4, paddingRight: 4, paddingTop: 2, paddingBottom: 2 }}>
              <Icon source={N.circleCheck} size={13} color={t.green} style={{ marginTop: 2 }} />
              <Label color={t.text} size={12} lineHeight={17} style={{ flexGrow: 1, whiteSpace: 'normal' }}>{item.text}</Label>
            </div>
          ))}
        </div>
      )}
      {risks.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <Section label={`Risks · ${risks.length}`} />
          {risks.map((item) => (
            <div key={item.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, paddingLeft: 4, paddingRight: 4, paddingTop: 2, paddingBottom: 2 }}>
              <Icon source={N.alert} size={13} color={t.warning} style={{ marginTop: 2 }} />
              <Label color={t.text} size={12} lineHeight={17} style={{ flexGrow: 1, whiteSpace: 'normal' }}>{item.text}</Label>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
