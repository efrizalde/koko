import { useMemo, useState } from 'react'
import {
  filterSwarmMessages,
  sortSwarmMembers,
  swarmMemberCounts,
  swarmStatusSummary,
} from '../../../../packages/koko-client/src/swarm.ts'
import type {
  SwarmAttentionItem,
  SwarmMember,
  SwarmMessage,
  SwarmOverviewWorkstream,
  Thread,
  ThreadSwarmSnapshot,
} from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { WorkingGlyph } from '../kit/Working.tsx'
import { FILL_ISLAND } from '../MatrixLoader.tsx'
import { Collapse } from '../motion/kit.tsx'
import { N } from '../nav/glyphs.ts'
import { openThreadInMain } from '../nav/history.ts'
import { muted } from '../nav/overlay.tsx'
import { getState, useApp } from '../state.ts'
import { pinChildThread } from '../tabs/Body.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { FencedMarkdown } from '../transcript/markdown.tsx'
import { ink, Label, modelLabel, useTheme } from '../ui.tsx'
import { DOCK_ICONS } from './icons.ts'
import { LoadingLines } from './loading.tsx'
import { DockEmpty, ErrorLine, Section } from './parts.tsx'
import { openSideThread } from './store.ts'
import { useSwarm } from './swarmStore.ts'

type SwarmTab = 'overview' | 'members' | 'board'

const VIEWS = [
  { label: 'Overview', value: 'overview' },
  { label: 'Members', value: 'members' },
  { label: 'Board', value: 'board' },
]

export function SwarmPane({ thread }: { thread: Thread }) {
  const t = useTheme()
  const machineId = useApp((s) => (s.selectedId === thread.id ? s.selectedMachineId : undefined))
  const { swarm, loaded, error, supported, refresh } = useSwarm(thread, { open: true })
  const [tab, setTab] = useState<SwarmTab>('overview')
  const [showKilled, setShowKilled] = useState(false)
  const [channel, setChannel] = useState<string>('')
  const [memberFilter, setMemberFilter] = useState<string>('')
  const [query, setQuery] = useState('')

  const counts = useMemo(() => swarmMemberCounts(swarm), [swarm])
  const summary = useMemo(() => swarmStatusSummary(swarm), [swarm])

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

  return (
    <div {...FILL_ISLAND} testId="dock-swarm" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 12, paddingRight: 8, paddingTop: 10, paddingBottom: 8, borderBottomWidth: 1, borderColor: t.surfaceDivider, flexShrink: 0 }}>
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, gap: 2 }}>
          <Label color={t.text} size={13} weight={600} truncate>{swarm.title || 'Swarm'}</Label>
          <Label color={muted(t, 0.72)} size={11} truncate>{summary}</Label>
        </div>
        <IconButton testId="dock-swarm-refresh" icon={DOCK_ICONS.refresh} motion="refreshLinks" label="Refresh swarm board" size="sm" onClick={refresh} />
      </div>
      <ErrorLine error={error} action="refresh the swarm board" retry={refresh} testId="dock-swarm-problem" />
      <div style={{ display: 'flex', paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 6, flexShrink: 0 }}>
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
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
        {tab === 'overview' && <OverviewView ownerId={thread.id} machineId={machineId} swarm={swarm} />}
        {tab === 'members' && (
          <MembersView
            ownerId={thread.id}
            machineId={machineId}
            members={swarm.members ?? []}
            showKilled={showKilled}
            onToggleKilled={() => setShowKilled((prev) => !prev)}
          />
        )}
        {tab === 'board' && (
          <BoardView
            ownerId={thread.id}
            swarm={swarm}
            channel={channel}
            memberFilter={memberFilter}
            query={query}
            onChannel={setChannel}
            onMember={setMemberFilter}
            onQuery={setQuery}
          />
        )}
      </div>
    </div>
  )
}

function OverviewView({ ownerId, machineId, swarm }: { ownerId: string; machineId?: string; swarm: ThreadSwarmSnapshot }) {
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
      {attention.map((item) => <AttentionCard key={item.id} ownerId={ownerId} machineId={machineId} item={item} />)}
      {(goal || overview?.headline) && <Section label="Goal" />}
      {(goal || overview?.headline) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginLeft: 12, marginRight: 12, marginBottom: 8, padding: 10, borderRadius: 10, backgroundColor: t.buttonSecondary }}>
          <Label color={t.text} size={13} weight={600} style={{ whiteSpace: 'normal' }}>{goal?.title || overview?.headline || ''}</Label>
          {(goal?.line || (goal?.title && overview?.headline)) && (
            <Label color={muted(t, 0.78)} size={12} lineHeight={17} style={{ whiteSpace: 'normal' }}>{goal?.line || overview?.headline}</Label>
          )}
          {overview?.phase_label && <Label color={muted(t, 0.65)} size={11}>{overview.phase_label}</Label>}
        </div>
      )}
      {workstreams.length > 0 && <Section label={`Workstreams · ${workstreams.length}`} />}
      {workstreams.map((stream) => <WorkstreamRow key={stream.id} stream={stream} />)}
      {(swarm.plan?.threads?.length ?? 0) > 0 && workstreams.length === 0 && <Section label={`Tracks · ${swarm.plan!.threads!.length}`} />}
      {workstreams.length === 0 && (swarm.plan?.threads ?? []).map((track) => (
        <div key={track.id} style={{ display: 'flex', flexDirection: 'column', gap: 3, marginLeft: 12, marginRight: 12, marginBottom: 6, padding: 10, borderRadius: 8, backgroundColor: t.surface }}>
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

function AttentionCard({ ownerId, machineId, item }: { ownerId: string; machineId?: string; item: SwarmAttentionItem }) {
  const t = useTheme()
  const severe = item.kind === 'error' || item.kind === 'quota' || item.kind === 'failure'
  const tone = severe ? t.red : item.kind === 'stuck' || item.kind === 'decision' || item.kind === 'review' ? t.warning : t.textSecondary
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginLeft: 12, marginRight: 12, marginBottom: 6, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: severe ? t.red : t.borderLight, backgroundColor: t.surface }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Icon source={severe ? N.info : N.alert} size={13} color={tone} />
        <Label color={tone} size={11} weight={600}>{item.kind.toUpperCase()}</Label>
        {item.member && <Label color={muted(t, 0.72)} size={11}>{item.member}</Label>}
      </div>
      <Label color={t.text} size={12} lineHeight={17} style={{ whiteSpace: 'normal' }}>{item.text}</Label>
      {item.detail && <Label color={muted(t, 0.7)} size={11} lineHeight={16} style={{ whiteSpace: 'normal' }}>{item.detail}</Label>}
      {item.thread_id && item.thread_id !== ownerId && (
        <div style={{ display: 'flex', gap: 4, paddingTop: 2 }}>
          <Button size="sm" variant="ghost" onClick={() => openSideThread(ownerId, item.thread_id!, machineId)}>Open on side</Button>
          <Button size="sm" variant="ghost" onClick={() => openThreadInMain(item.thread_id!, machineId)}>Open in main</Button>
        </div>
      )}
    </div>
  )
}

function WorkstreamRow({ stream }: { stream: SwarmOverviewWorkstream }) {
  const t = useTheme()
  const done = /done|complete/i.test(stream.state)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginLeft: 12, marginRight: 12, marginBottom: 6, padding: 10, borderRadius: 8, backgroundColor: t.surface }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Label color={t.text} size={12} weight={500} style={{ flexGrow: 1 }} truncate>{stream.title}</Label>
        <Label color={done ? t.green : muted(t, 0.72)} size={10} weight={500}>{stream.state}</Label>
      </div>
      {stream.note && <Label color={muted(t, 0.75)} size={11} lineHeight={16} style={{ whiteSpace: 'normal' }}>{stream.note}</Label>}
      {!!stream.owners?.length && <Label color={muted(t, 0.62)} size={10}>{stream.owners.join(', ')}</Label>}
    </div>
  )
}

function MembersView({ ownerId, machineId, members, showKilled, onToggleKilled }: {
  ownerId: string; machineId?: string; members: readonly SwarmMember[]; showKilled: boolean; onToggleKilled: () => void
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
            {showKilled ? `Hide killed (${killedCount})` : `Show killed (${killedCount})`}
          </Button>
        </div>
      )}
      {visible.length === 0 ? (
        <DockEmpty icon={N.users} title="No active members" body={killedCount > 0 ? 'Toggle Show killed to inspect stopped workers.' : 'Workers appear here once added to the swarm.'} />
      ) : (
        <virtual-list testId="dock-swarm-members" style={{ width: '100%', height: '100%' }}>
          {visible.map((member) => (
            <MemberRow key={member.conversation_id || member.name} ownerId={ownerId} machineId={machineId} member={member} />
          ))}
        </virtual-list>
      )}
    </div>
  )
}

function MemberRow({ ownerId, machineId, member }: { ownerId: string; machineId?: string; member: SwarmMember }) {
  const t = useTheme()
  const targetId = member.thread_id && member.thread_id !== ownerId ? member.thread_id : null
  const linkedThread = useApp((s) => {
    if (!targetId) return null
    return s.threads.find((item) => item.id === targetId && item.machineId === machineId) ?? null
  })
  const canOpen = !!targetId
  const statusColor = member.failure ? t.red : member.status === 'working' ? t.text : muted(t, 0.68)
  const metaParts = [
    member.role,
    member.model ? modelLabel(member.model) : null,
    member.workspace_mode,
    member.steps ? `${member.steps} steps` : null,
    member.posts ? `${member.posts} posts` : null,
    member.unread ? `${member.unread} unread` : null,
  ].filter(Boolean)

  return (
    <div testId={`dock-swarm-member-${member.name}`} style={{ display: 'flex', flexDirection: 'column', gap: 4, marginLeft: 10, marginRight: 10, marginBottom: 6, padding: 10, borderRadius: 10, backgroundColor: t.surface, borderWidth: 1, borderColor: member.failure ? t.red : t.borderLight }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        {member.status === 'working'
          ? <WorkingGlyph size={12} />
          : <Icon source={member.failure ? N.info : member.status === 'killed' ? N.x : N.clock} size={12} color={statusColor} />}
        <Label color={t.text} size={13} weight={600} truncate style={{ flexGrow: 1 }}>{member.name}</Label>
        <Label color={statusColor} size={11} weight={500}>{member.failure ? member.failure.kind : member.status}</Label>
      </div>
      <Label color={muted(t, 0.72)} size={11} truncate>{metaParts.join(' · ')}</Label>
      {member.activity && <Label color={ink(t, 0.85)} size={12} lineHeight={16} truncate>{member.activity}</Label>}
      {member.failure && <Label color={t.red} size={11} lineHeight={16} style={{ whiteSpace: 'normal' }}>{member.failure.text}</Label>}
      {canOpen && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, paddingTop: 2 }}>
          <Button size="sm" testId={`dock-swarm-side-${member.name}`} onClick={() => openSideThread(ownerId, targetId, machineId)}>Open on side</Button>
          <Button size="sm" variant="ghost" testId={`dock-swarm-main-${member.name}`} onClick={() => openThreadInMain(targetId, machineId)}>Open in main</Button>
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
        </div>
      )}
    </div>
  )
}

function BoardView({ ownerId, swarm, channel, memberFilter, query, onChannel, onMember, onQuery }: {
  ownerId: string
  swarm: ThreadSwarmSnapshot
  channel: string
  memberFilter: string
  query: string
  onChannel: (value: string) => void
  onMember: (value: string) => void
  onQuery: (value: string) => void
}) {
  const t = useTheme()
  const channels = swarm.channels ?? []
  const members = swarm.members ?? []
  const messages = useMemo(
    () => filterSwarmMessages(swarm.messages ?? [], { channel, member: memberFilter, query }).slice().reverse(),
    [swarm.messages, channel, memberFilter, query],
  )
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 12, paddingRight: 12, paddingBottom: 8, flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, height: 28, paddingLeft: 8, paddingRight: 8, borderRadius: 8, backgroundColor: t.buttonSecondary }}>
          <Icon source={N.search} size={13} color={muted(t, 0.7)} />
          <input
            value={query}
            placeholder="Search board messages"
            testId="dock-swarm-search"
            onChange={(e) => onQuery(e.value ?? '')}
            style={{ flexGrow: 1, minWidth: 0, height: 24, fontSize: 12, color: t.text, backgroundColor: 'transparent', borderWidth: 0 }}
          />
          {query && <IconButton icon={N.x} label="Clear search" size="sm" onClick={() => onQuery('')} />}
        </div>
        {channels.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            <FilterChip label="All channels" active={!channel} onClick={() => onChannel('')} />
            {channels.map((ch) => (
              <FilterChip key={ch.name} label={`#${ch.name}`} active={channel === ch.name} onClick={() => onChannel(channel === ch.name ? '' : ch.name)} />
            ))}
          </div>
        )}
        {members.length > 1 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            <FilterChip label="Anyone" active={!memberFilter} onClick={() => onMember('')} />
            {members.map((m) => (
              <FilterChip key={m.name} label={`@${m.name}`} active={memberFilter === m.name} onClick={() => onMember(memberFilter === m.name ? '' : m.name)} />
            ))}
          </div>
        )}
      </div>
      {messages.length === 0 ? (
        <DockEmpty icon={N.info} title="No matching posts" body="Adjust the filters or wait for workers to post to the board." />
      ) : (
        <virtual-list testId="dock-swarm-board" style={{ width: '100%', height: '100%' }}>
          {messages.map((message) => <BoardMessageRow key={message.seq} ownerId={ownerId} message={message} />)}
        </virtual-list>
      )}
    </div>
  )
}

function FilterChip({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  const t = useTheme()
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onClick() }}
      style={{
        display: 'flex',
        alignItems: 'center',
        height: 22,
        paddingLeft: 8,
        paddingRight: 8,
        borderRadius: 999,
        cursor: 'pointer',
        backgroundColor: active ? t.selected : t.buttonSecondary,
      }}
    >
      <Label color={active ? t.text : t.textSecondary} size={11} weight={active ? 600 : 500}>{label}</Label>
    </div>
  )
}

function BoardMessageRow({ ownerId, message }: { ownerId: string; message: SwarmMessage }) {
  const t = useTheme()
  const isLong = message.text.length > 420 || message.text.split('\n').length > 10
  const [expanded, setExpanded] = useState(!isLong)
  const preview = useMemo(
    () => (isLong && !expanded ? message.text.split('\n').slice(0, 6).join('\n').slice(0, 320) : message.text),
    [expanded, isLong, message.text],
  )
  return (
    <div testId={`dock-swarm-msg-${message.seq}`} style={{ display: 'flex', flexDirection: 'column', gap: 4, marginLeft: 10, marginRight: 10, marginBottom: 6, padding: 10, borderRadius: 10, backgroundColor: t.surface, borderWidth: 1, borderColor: t.borderLight }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        <Label color={t.text} size={12} weight={600} truncate>{message.agent}</Label>
        <Label color={muted(t, 0.65)} size={11}>{`#${message.channel}`}</Label>
        {message.kind && <Label color={muted(t, 0.6)} size={10}>{message.kind}</Label>}
        <div style={{ flexGrow: 1 }} />
        <Label color={muted(t, 0.58)} size={10}>{`#${message.seq}`}</Label>
      </div>
      <Collapse open={expanded || !isLong}>
        <FencedMarkdown threadId={ownerId} source={preview} theme={cachedMarkdownTheme(t)} style={{ userSelect: 'text' }} />
      </Collapse>
      {!expanded && isLong && (
        <Label color={ink(t, 0.85)} size={12} lineHeight={16} style={{ whiteSpace: 'normal' }}>{`${preview}…`}</Label>
      )}
      {isLong && (
        <Button size="sm" variant="ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setExpanded((prev) => !prev)}>
          {expanded ? 'Show less' : 'Show more'}
        </Button>
      )}
      {message.time && <Label color={muted(t, 0.55)} size={10}>{message.time}</Label>}
    </div>
  )
}
