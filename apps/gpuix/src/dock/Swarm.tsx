import { useMemo, useState } from 'react'
import {
  pluralizeSwarmUnit,
  sortSwarmMembers,
  swarmMemberCounts,
  swarmStatusSummary,
} from '../../../../packages/koko-client/src/swarm.ts'
import type {
  SwarmMember,
  Thread,
  ThreadSwarmSnapshot,
} from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { WorkingGlyph } from '../kit/Working.tsx'
import { FILL_ISLAND } from '../MatrixLoader.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { Collapse, SwapOnChange } from '../motion/kit.tsx'
import { N } from '../nav/glyphs.ts'
import { openThreadInMain } from '../nav/history.ts'
import { muted } from '../nav/overlay.tsx'
import { getState, useApp } from '../state.ts'
import { pinChildThread } from '../tabs/Body.tsx'
import { openTab } from '../tabs/open.ts'
import { Shimmer } from '../transcript/motion.tsx'
import { ink, Label, modelLabel, useTheme } from '../ui.tsx'
import { DOCK_ICONS } from './icons.ts'
import { LoadingLines } from './loading.tsx'
import { DockEmpty, ErrorLine, Section } from './parts.tsx'
import { openSideThread, setDock } from './store.ts'
import { SwarmConstellation } from './SwarmConstellation.tsx'
import {
  AttentionRow,
  BoardFeed,
  QuickSteerBar,
  SelectedMemberSpotlight,
  SwarmLiveTicker,
  WorkerPeekSteps,
  WorkstreamRailRow,
} from './SwarmDeckParts.tsx'
import { useSwarm } from './swarmStore.ts'

type SwarmTab = 'overview' | 'members' | 'board'

const VIEWS = [
  { label: 'Overview', value: 'overview' },
  { label: 'Members', value: 'members' },
  { label: 'Board', value: 'board' },
]

export function SwarmPane({ thread, width }: { thread: Thread; width?: number }) {
  const t = useTheme()
  const machineId = useApp((s) => (s.selectedId === thread.id ? s.selectedMachineId : undefined))
  const { swarm, loaded, error, supported, refresh } = useSwarm(thread, { open: true })
  const [tab, setTab] = useState<SwarmTab>('overview')
  const [showKilled, setShowKilled] = useState(false)
  const [channel, setChannel] = useState<string>('')
  const [selectedMember, setSelectedMember] = useState<string | null>(null)
  const [query, setQuery] = useState('')

  const counts = useMemo(() => swarmMemberCounts(swarm), [swarm])
  const summary = useMemo(() => swarmStatusSummary(swarm), [swarm])
  const panelWidth = Math.max(260, Math.round(width ?? 392))
  const constellationWidth = Math.max(220, panelWidth - 20)
  const railWidth = Math.max(140, panelWidth - 42)

  if (!supported) {
    return <DockEmpty icon={N.info} title="Swarm unavailable" body="Update this machine's daemon to inspect Antigravity swarms here." />
  }
  if (!loaded && !swarm) return <LoadingLines testId="dock-swarm-loading" />
  if (!swarm) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
        <ErrorLine error={error} action="load the swarm board" retry={refresh} testId="dock-swarm-problem" />
        <DockEmpty icon={N.users} title="No swarm yet" body="Run /swarm in this Antigravity thread to coordinate workers and view the live board here." />
      </div>
    )
  }

  const chosenMember = selectedMember ? (swarm.members ?? []).find((m) => m.name === selectedMember) ?? null : null

  return (
    <div {...FILL_ISLAND} testId="dock-swarm" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, width: '100%', overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%', minWidth: 0, paddingLeft: 12, paddingRight: 8, paddingTop: 10, paddingBottom: 8, borderBottomWidth: 1, borderColor: t.surfaceDivider, flexShrink: 0 }}>
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, gap: 2 }}>
          <Label color={t.text} size={13} weight={600} truncate>{swarm.title || 'Swarm'}</Label>
          <Label color={muted(t, 0.72)} size={11} truncate>{summary}</Label>
        </div>
        <IconButton
          testId="dock-swarm-expand"
          icon={A.openDiagram}
          label="Open swarm in a tab"
          size="sm"
          onClick={() => {
            openTab(thread.id, { kind: 'swarm' })
            setDock(thread.id, { open: false }, machineId)
          }}
          style={{ flexShrink: 0 }}
        />
        <IconButton
          testId="dock-swarm-refresh"
          icon={DOCK_ICONS.refresh}
          motion="refreshLinks"
          label="Refresh swarm board"
          size="sm"
          onClick={refresh}
          style={{ flexShrink: 0 }}
        />
      </div>
      <ErrorLine error={error} action="refresh the swarm board" retry={refresh} testId="dock-swarm-problem" />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%', minWidth: 0, paddingLeft: 10, paddingRight: 10, paddingTop: 8, paddingBottom: 4, flexShrink: 0 }}>
        <SwarmConstellation
          swarm={swarm}
          width={constellationWidth}
          height={158}
          compact
          showKilled={showKilled}
          selectedMember={selectedMember}
          onSelectMember={setSelectedMember}
          onOpenSide={(targetId) => openSideThread(thread.id, targetId, machineId)}
          testIdPrefix="dock-swarm-map"
        />
        {chosenMember?.name !== (swarm.members ?? []).find((m) => m.status === 'working')?.name && (
          <SwarmLiveTicker swarm={swarm} onSelectMember={setSelectedMember} />
        )}
        {chosenMember && (
          <SelectedMemberSpotlight
            ownerId={thread.id}
            machineId={machineId}
            member={chosenMember}
            swarmHead={swarm.head}
            onClear={() => setSelectedMember(null)}
            onFilterBoard={(name) => {
              setSelectedMember(name)
              setTab('board')
            }}
            testId="dock-swarm-spotlight"
          />
        )}
      </div>

      <div style={{ display: 'flex', width: '100%', minWidth: 0, paddingLeft: 12, paddingRight: 12, paddingTop: 4, paddingBottom: 6, flexShrink: 0 }}>
        <Segmented
          options={VIEWS.map((view) => ({
            ...view,
            ...(view.value === 'members' && counts.total > 0 ? { count: counts.live } : {}),
            ...(view.value === 'board' && swarm.messages?.length ? { count: swarm.messages.length } : {}),
          }))}
          value={tab}
          size="sm"
          tone="neutral"
          aria-label="Swarm view"
          testId="dock-swarm-view"
          onChange={(value) => setTab(value as SwarmTab)}
        />
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, width: '100%', overflow: 'hidden' }}>
        {tab === 'overview' && (
          <OverviewView
            ownerId={thread.id}
            machineId={machineId}
            swarm={swarm}
            railWidth={railWidth}
            onSelectMember={setSelectedMember}
          />
        )}
        {tab === 'members' && (
          <MembersView
            ownerId={thread.id}
            machineId={machineId}
            swarmHead={swarm.head}
            members={swarm.members ?? []}
            selectedMember={selectedMember}
            onSelectMember={setSelectedMember}
            showKilled={showKilled}
            onToggleKilled={() => setShowKilled((prev) => !prev)}
          />
        )}
        {tab === 'board' && (
          <BoardFeed
            ownerId={thread.id}
            swarm={swarm}
            channel={channel}
            memberFilter={selectedMember ?? ''}
            query={query}
            onChannel={setChannel}
            onMember={(name) => setSelectedMember(name || null)}
            onQuery={setQuery}
            listTestId="dock-swarm-board"
          />
        )}
      </div>

      <QuickSteerBar
        ownerId={thread.id}
        machineId={machineId}
        targetMember={selectedMember}
        onClearTarget={() => setSelectedMember(null)}
        testId="dock-swarm-steer"
      />
    </div>
  )
}

function OverviewView({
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
  const milestones = overview?.milestones ?? []
  const risks = overview?.risks ?? []
  const hasAnything = attention.length > 0 || !!goal || !!overview?.headline || workstreams.length > 0 || milestones.length > 0 || risks.length > 0 || (swarm.plan?.threads?.length ?? 0) > 0

  if (!hasAnything) {
    return <DockEmpty icon={N.info} title="Overview is quiet" body="Goals, alerts, workstreams, and milestones appear here as the swarm reports them." />
  }

  return (
    <virtual-list testId="dock-swarm-overview" style={{ width: '100%', height: '100%' }}>
      {attention.length > 0 && <Section label={`Attention · ${attention.length}`} />}
      {attention.map((item) => (
        <div key={item.id} style={{ marginLeft: 10, marginRight: 10, marginBottom: 6 }}>
          <AttentionRow ownerId={ownerId} machineId={machineId} item={item} onSelectMember={onSelectMember} />
        </div>
      ))}
      {(goal || overview?.headline) && <Section label="Goal" />}
      {(goal || overview?.headline) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginLeft: 10, marginRight: 10, marginBottom: 8, padding: 10, borderRadius: 10, backgroundColor: t.buttonSecondary }}>
          <Label color={t.text} size={13} weight={600} style={{ whiteSpace: 'normal' }}>{goal?.title || overview?.headline || ''}</Label>
          {(goal?.line || (goal?.title && overview?.headline)) && (
            <Label color={muted(t, 0.78)} size={12} lineHeight={17} style={{ whiteSpace: 'normal' }}>{goal?.line || overview?.headline}</Label>
          )}
          {overview?.phase_label && <Label color={muted(t, 0.65)} size={11}>{overview.phase_label}</Label>}
        </div>
      )}
      {workstreams.length > 0 && <Section label={`Workstreams · ${workstreams.length}`} />}
      {workstreams.map((stream) => (
        <div key={stream.id} style={{ marginLeft: 10, marginRight: 10, marginBottom: 6 }}>
          <WorkstreamRailRow stream={stream} members={swarm.members ?? []} railWidth={railWidth} onSelectOwner={onSelectMember} />
        </div>
      ))}
      {(swarm.plan?.threads?.length ?? 0) > 0 && workstreams.length === 0 && <Section label={`Tracks · ${swarm.plan!.threads!.length}`} />}
      {workstreams.length === 0 && (swarm.plan?.threads ?? []).map((track) => (
        <div key={track.id} style={{ display: 'flex', flexDirection: 'column', gap: 3, marginLeft: 10, marginRight: 10, marginBottom: 6, padding: 10, borderRadius: 8, backgroundColor: t.surface, borderWidth: 1, borderColor: t.borderLight }}>
          <Label color={t.text} size={12} weight={500}>{track.title}</Label>
          {track.goal && <Label color={muted(t, 0.75)} size={11} style={{ whiteSpace: 'normal' }}>{track.goal}</Label>}
          {!!track.tasks?.length && <Label color={muted(t, 0.62)} size={10}>{track.tasks.join(', ')}</Label>}
        </div>
      ))}
      {milestones.length > 0 && <Section label={`Milestones · ${milestones.length}`} />}
      {milestones.map((item) => (
        <div key={item.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, paddingLeft: 14, paddingRight: 14, paddingTop: 4, paddingBottom: 4 }}>
          <Icon source={N.circleCheck} size={13} color={t.green} style={{ marginTop: 2 }} />
          <Label color={t.text} size={12} lineHeight={17} style={{ flexGrow: 1, whiteSpace: 'normal' }}>{item.text}</Label>
        </div>
      ))}
      {risks.length > 0 && <Section label={`Risks · ${risks.length}`} />}
      {risks.map((item) => (
        <div key={item.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, paddingLeft: 14, paddingRight: 14, paddingTop: 4, paddingBottom: 4 }}>
          <Icon source={N.alert} size={13} color={t.warning} style={{ marginTop: 2 }} />
          <Label color={t.text} size={12} lineHeight={17} style={{ flexGrow: 1, whiteSpace: 'normal' }}>{item.text}</Label>
        </div>
      ))}
      <div style={{ height: 16 }} />
    </virtual-list>
  )
}

function MembersView({
  ownerId,
  machineId,
  swarmHead,
  members,
  selectedMember,
  onSelectMember,
  showKilled,
  onToggleKilled,
}: {
  ownerId: string
  machineId?: string
  swarmHead?: number
  members: readonly SwarmMember[]
  selectedMember: string | null
  onSelectMember: (name: string | null) => void
  showKilled: boolean
  onToggleKilled: () => void
}) {
  const t = useTheme()
  const sorted = useMemo(() => sortSwarmMembers(members), [members])
  const killedCount = sorted.filter((member) => member.status === 'killed').length
  const visible = showKilled ? sorted : sorted.filter((member) => member.status !== 'killed')
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
      {killedCount > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingLeft: 14, paddingRight: 10, paddingBottom: 6, flexShrink: 0 }}>
          <Label color={muted(t, 0.7)} size={11}>{`${visible.length} shown`}</Label>
          <Button size="sm" variant="ghost" testId="dock-swarm-toggle-killed" onClick={onToggleKilled}>
            {showKilled ? `Hide stopped (${killedCount})` : `Show stopped (${killedCount})`}
          </Button>
        </div>
      )}
      {visible.length === 0 ? (
        <DockEmpty icon={N.users} title="No active members" body={killedCount > 0 ? 'Show stopped workers to inspect finished members.' : 'Workers appear here once added to the swarm.'} />
      ) : (
        <virtual-list testId="dock-swarm-members" style={{ width: '100%', height: '100%' }}>
          {visible.map((member) => (
            <MemberRow
              key={member.conversation_id || member.name}
              ownerId={ownerId}
              machineId={machineId}
              swarmHead={swarmHead}
              member={member}
              selected={selectedMember === member.name}
              onToggleSelect={() => onSelectMember(selectedMember === member.name ? null : member.name)}
            />
          ))}
        </virtual-list>
      )}
    </div>
  )
}

function MemberRow({
  ownerId,
  machineId,
  swarmHead,
  member,
  selected,
  onToggleSelect,
}: {
  ownerId: string
  machineId?: string
  swarmHead?: number
  member: SwarmMember
  selected: boolean
  onToggleSelect: () => void
}) {
  const t = useTheme()
  const targetId = member.thread_id && member.thread_id !== ownerId ? member.thread_id : null
  const linkedThread = useApp((s) => {
    if (!targetId) return null
    return s.threads.find((item) => item.id === targetId && item.machineId === machineId) ?? null
  })
  const [expanded, setExpanded] = useState(false)
  const canOpen = !!targetId
  const statusWord = member.failure ? member.failure.kind : member.status
  const statusColor = member.failure ? t.red : member.status === 'working' ? t.text : muted(t, 0.68)
  const metaParts = [
    member.role,
    member.model ? modelLabel(member.model) : null,
    member.workspace_mode,
    member.steps ? pluralizeSwarmUnit(member.steps, 'step') : null,
    member.posts ? pluralizeSwarmUnit(member.posts, 'post') : null,
    member.unread ? `${member.unread} unread` : null,
  ].filter(Boolean)

  return (
    <div
      testId={`dock-swarm-member-${member.name}`}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        marginLeft: 10,
        marginRight: 10,
        marginBottom: 6,
        padding: 10,
        borderRadius: 10,
        backgroundColor: selected ? ink(t, 0.05) : t.surface,
        borderWidth: 1,
        borderColor: member.failure ? t.red : selected ? t.border : t.borderLight,
      }}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onToggleSelect}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onToggleSelect() }}
        style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, cursor: 'pointer' }}
      >
        {member.status === 'working'
          ? <WorkingGlyph size={12} />
          : <Icon source={member.failure ? N.info : member.status === 'killed' ? N.x : N.clock} size={12} color={statusColor} />}
        <Label color={t.text} size={13} weight={600} truncate style={{ flexGrow: 1 }}>{member.name}</Label>
        <SwapOnChange active={statusWord}>
          <Label color={statusColor} size={11} weight={500}>{statusWord}</Label>
        </SwapOnChange>
      </div>
      <Label color={muted(t, 0.72)} size={11} truncate>{metaParts.join(' · ')}</Label>
      {member.activity && (
        member.status === 'working'
          ? <Shimmer text={member.activity} color={ink(t, 0.85)} size={12} lineHeight={16} />
          : <Label color={ink(t, 0.85)} size={12} lineHeight={16} truncate>{member.activity}</Label>
      )}
      {member.failure && <Label color={t.red} size={11} lineHeight={16} style={{ whiteSpace: 'normal' }}>{member.failure.text}</Label>}
      <Collapse open={expanded}>
        {expanded && (
          <WorkerPeekSteps
            threadId={targetId}
            machineId={machineId}
            refreshNonce={(member.steps ?? 0) * 1000 + (swarmHead ?? 0)}
          />
        )}
      </Collapse>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, paddingTop: 2 }}>
        {canOpen && (
          <Button size="sm" testId={`dock-swarm-side-${member.name}`} onClick={() => openSideThread(ownerId, targetId, machineId)}>Open on side</Button>
        )}
        {canOpen && (
          <Button size="sm" variant="ghost" testId={`dock-swarm-main-${member.name}`} onClick={() => openThreadInMain(targetId, machineId)}>Open in main</Button>
        )}
        {canOpen && (
          <Button
            size="sm"
            variant="ghost"
            testId={`dock-swarm-pin-${member.name}`}
            onClick={() => {
              const found = linkedThread ?? getState().threads.find((item) => item.id === targetId)
              if (found) pinChildThread(ownerId, found)
              else openSideThread(ownerId, targetId, machineId)
            }}
          >
            Pin as tab
          </Button>
        )}
        {canOpen && (
          <Button size="sm" variant="ghost" onClick={() => setExpanded((prev) => !prev)}>
            {expanded ? 'Hide steps' : 'Steps'}
          </Button>
        )}
      </div>
    </div>
  )
}
