import { useMemo, useRef, useState } from 'react'
import {
  deriveWorkstreamProgress,
  filterSwarmMessages,
  formatAttentionKind,
  pluralizeSwarmUnit,
} from '../../../../packages/koko-client/src/swarm.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import type {
  SwarmAttentionItem,
  SwarmMember,
  SwarmMessage,
  SwarmOverviewWorkstream,
  ThreadSwarmSnapshot,
} from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { popAnimation, useCountPop } from '../kit/Pop.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { WorkingGlyph } from '../kit/Working.tsx'
import { Collapse, enterTransform, SwapOnChange } from '../motion/kit.tsx'
import { MeterFill } from '../motion/Meter.tsx'
import { N } from '../nav/glyphs.ts'
import { openThreadInMain } from '../nav/history.ts'
import { muted } from '../nav/overlay.tsx'
import { getState, useApp } from '../state.ts'
import { pinChildThread } from '../tabs/Body.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { FencedMarkdown } from '../transcript/markdown.tsx'
import { Shimmer } from '../transcript/motion.tsx'
import { ink, Label, modelLabel, useTheme } from '../ui.tsx'
import { DockEmpty, ErrorLine } from './parts.tsx'
import { openSideThread } from './store.ts'
import { sendSwarmSteer, useWorkerPeek } from './swarmStore.ts'

function alphaColor(hex: string, opacity: number, fallback: string): string {
  const clean = hex.trim().replace(/^#/, '')
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return fallback
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${opacity})`
}

export function PopCount({ value, color, size = 11, weight = 600 }: { value: number; color: string; size?: number; weight?: number }) {
  const popKey = useCountPop(value)
  return (
    <Label key={popKey} color={color} size={size} weight={weight} paintAnimation={popAnimation()}>
      {String(value)}
    </Label>
  )
}

export function SwarmLiveTicker({
  swarm,
  onSelectMember,
}: {
  swarm: ThreadSwarmSnapshot
  onSelectMember: (name: string) => void
}) {
  const t = useTheme()
  const c = useControls()
  const active = (swarm.members ?? []).find((member) => member.status === 'working')
  if (!active) return null
  const statusLine = active.activity || 'Working on assigned task'

  return (
    <div
      role="button"
      tabIndex={0}
      testId="swarm-live-ticker"
      onClick={() => onSelectMember(active.name)}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onSelectMember(active.name) }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        width: '100%',
        minWidth: 0,
        minHeight: 28,
        paddingLeft: 10,
        paddingRight: 10,
        borderRadius: 9,
        backgroundColor: c.primary.bg,
        borderWidth: 1,
        borderColor: alphaColor(c.accent, 0.24, t.borderLight),
        cursor: 'pointer',
        flexShrink: 0,
        overflow: 'hidden',
      }}
    >
      <WorkingGlyph size={11} color={c.accent} />
      <Label color={c.accentFg} size={11} weight={600} style={{ flexShrink: 0 }}>{active.name}</Label>
      <div style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, overflow: 'hidden' }}>
        <Shimmer text={statusLine} color={ink(t, 0.8)} size={11} lineHeight={16} />
      </div>
      <Label color={muted(t, 0.65)} size={10} style={{ flexShrink: 0 }}>Inspect</Label>
    </div>
  )
}

export function WorkerPeekSteps({
  threadId,
  machineId,
  refreshNonce,
  emptyText = 'No recent steps recorded yet.',
}: {
  threadId: string | null
  machineId?: string
  refreshNonce?: number
  emptyText?: string
}) {
  const t = useTheme()
  const c = useControls()
  const { steps, loading, error } = useWorkerPeek(threadId, machineId, refreshNonce)

  if (!threadId) {
    return <Label color={muted(t, 0.62)} size={11} style={{ whiteSpace: 'normal' }}>{emptyText}</Label>
  }
  if (loading && steps.length === 0) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingTop: 2, paddingBottom: 2 }}>
        <WorkingGlyph size={10} color={c.accent} />
        <Label color={muted(t, 0.7)} size={11}>Loading recent steps</Label>
      </div>
    )
  }
  if (error && steps.length === 0) {
    return <ErrorLine error={error} action="read recent steps" testId="swarm-peek-problem" />
  }
  if (steps.length === 0) {
    return <Label color={muted(t, 0.62)} size={11} style={{ whiteSpace: 'normal' }}>{emptyText}</Label>
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingTop: 2 }}>
      {steps.map((step) => (
        <div
          key={step.id}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            minWidth: 0,
            paddingLeft: 8,
            paddingRight: 8,
            paddingTop: 4,
            paddingBottom: 4,
            borderRadius: 7,
            backgroundColor: ink(t, 0.035),
          }}
        >
          {step.active ? (
            <WorkingGlyph size={10} color={c.accent} />
          ) : (
            <Icon
              source={step.kind === 'error' ? N.info : step.kind === 'tool' ? N.clock : N.circleCheck}
              size={10}
              color={step.kind === 'error' ? t.red : muted(t, 0.6)}
            />
          )}
          <div style={{ flexGrow: 1, minWidth: 0 }}>
            {step.active ? (
              <Shimmer text={step.text} color={ink(t, 0.88)} size={11} lineHeight={15} />
            ) : (
              <Label color={step.kind === 'error' ? t.red : t.textSecondary} size={11} lineHeight={15} truncate>
                {step.text}
              </Label>
            )}
          </div>
        </div>
      ))}
    </div>
  )
}

export function SelectedMemberSpotlight({
  ownerId,
  machineId,
  member,
  swarmHead,
  onClear,
  onFilterBoard,
  testId = 'swarm-spotlight',
}: {
  ownerId: string
  machineId?: string
  member: SwarmMember
  swarmHead?: number
  onClear: () => void
  onFilterBoard?: (name: string) => void
  testId?: string
}) {
  const t = useTheme()
  const c = useControls()
  const targetId = member.thread_id && member.thread_id !== ownerId ? member.thread_id : null
  const linkedThread = useApp((s) => {
    if (!targetId) return null
    return s.threads.find((item) => item.id === targetId && item.machineId === machineId) ?? null
  })
  const stateWord = member.failure ? member.failure.kind : member.status
  const stateColor = member.failure ? t.red : member.status === 'working' ? c.accentFg : muted(t, 0.72)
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
      testId={testId}
      paintTransform={enterTransform('panel')}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        padding: 10,
        borderRadius: 11,
        backgroundColor: ink(t, 0.03),
        borderWidth: 1,
        borderColor: member.failure ? alphaColor(t.red, 0.45, t.red) : alphaColor(c.accent, 0.3, t.borderLight),
        flexShrink: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        {member.status === 'working' ? (
          <WorkingGlyph size={12} color={c.accent} />
        ) : (
          <Icon source={member.failure ? N.info : member.status === 'killed' ? N.x : N.users} size={12} color={stateColor} />
        )}
        <Label color={t.text} size={13} weight={600} truncate style={{ flexGrow: 1 }}>{member.name}</Label>
        <SwapOnChange active={stateWord}>
          <Label color={stateColor} size={11} weight={600}>{stateWord}</Label>
        </SwapOnChange>
        <IconButton icon={N.x} label="Clear selected member" size="sm" onClick={onClear} />
      </div>

      {metaParts.length > 0 && (
        <Label color={muted(t, 0.72)} size={11} truncate>{metaParts.join(' · ')}</Label>
      )}

      {member.activity && (
        member.status === 'working' ? (
          <Shimmer text={member.activity} color={ink(t, 0.85)} size={12} lineHeight={16} />
        ) : (
          <Label color={ink(t, 0.85)} size={12} lineHeight={16} style={{ whiteSpace: 'normal' }}>{member.activity}</Label>
        )
      )}

      {member.failure && (
        <Label color={t.red} size={11} lineHeight={16} style={{ whiteSpace: 'normal' }}>{member.failure.text}</Label>
      )}

      <WorkerPeekSteps
        threadId={targetId}
        machineId={machineId}
        refreshNonce={(member.steps ?? 0) * 1000 + (swarmHead ?? 0)}
        emptyText={targetId ? 'No recent transcript steps yet.' : 'Coordinator thread is already open beside this view.'}
      />

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, paddingTop: 2 }}>
        {targetId && (
          <Button size="sm" variant="primary" testId={`${testId}-side`} onClick={() => openSideThread(ownerId, targetId, machineId)}>
            Open on side
          </Button>
        )}
        {targetId && (
          <Button size="sm" variant="ghost" testId={`${testId}-main`} onClick={() => openThreadInMain(targetId, machineId)}>
            Open in main
          </Button>
        )}
        {targetId && (
          <Button
            size="sm"
            variant="ghost"
            testId={`${testId}-pin`}
            onClick={() => {
              const found = linkedThread ?? getState().threads.find((item) => item.id === targetId)
              if (found) pinChildThread(ownerId, found)
              else openSideThread(ownerId, targetId, machineId)
            }}
          >
            Pin as tab
          </Button>
        )}
        {onFilterBoard && (
          <Button size="sm" variant="ghost" onClick={() => onFilterBoard(member.name)}>
            Filter board
          </Button>
        )}
      </div>
    </div>
  )
}

export function WorkstreamRailRow({
  stream,
  members,
  railWidth,
  onSelectOwner,
}: {
  stream: SwarmOverviewWorkstream
  members: readonly SwarmMember[]
  railWidth: number
  onSelectOwner?: (name: string) => void
}) {
  const t = useTheme()
  const c = useControls()
  const progress = useMemo(() => deriveWorkstreamProgress(stream, members), [stream, members])
  const barWidth = Math.max(120, Math.round(railWidth))
  const toneColor = progress.tone === 'done'
    ? t.green
    : progress.tone === 'blocked'
      ? t.warning
      : progress.tone === 'active'
        ? c.accent
        : ink(t, 0.25)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 5, width: '100%', minWidth: 0, overflow: 'hidden', padding: 10, borderRadius: 10, backgroundColor: t.surface, borderWidth: 1, borderColor: t.borderLight }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0 }}>
        <Label color={t.text} size={12} weight={600} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }} truncate>{stream.title}</Label>
        <Label color={progress.tone === 'done' ? t.green : progress.tone === 'blocked' ? t.warning : muted(t, 0.75)} size={11} weight={500} style={{ flexShrink: 0 }}>
          {progress.label}
        </Label>
      </div>
      <div style={{ display: 'flex', borderRadius: 2, backgroundColor: ink(t, 0.08), height: 4, width: barWidth, overflow: 'hidden' }}>
        <MeterFill value={progress.ratio} axis="x" length={barWidth} thickness={4} radius={2} color={toneColor} play />
      </div>
      {stream.note && (
        <Label color={muted(t, 0.75)} size={11} lineHeight={16} style={{ whiteSpace: 'normal' }}>{stream.note}</Label>
      )}
      {!!stream.owners?.length && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {stream.owners.map((owner) => (
            <div
              key={owner}
              role="button"
              tabIndex={0}
              onClick={() => onSelectOwner?.(owner)}
              onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onSelectOwner?.(owner) }}
              style={{
                display: 'flex',
                alignItems: 'center',
                height: 20,
                paddingLeft: 7,
                paddingRight: 7,
                borderRadius: 999,
                backgroundColor: ink(t, 0.06),
                cursor: onSelectOwner ? 'pointer' : 'default',
                hover: onSelectOwner ? { backgroundColor: c.primary.bg } : undefined,
              }}
            >
              <Label color={muted(t, 0.8)} size={10} weight={500}>{`@${owner}`}</Label>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function AttentionRow({
  ownerId,
  machineId,
  item,
  onSelectMember,
}: {
  ownerId: string
  machineId?: string
  item: SwarmAttentionItem
  onSelectMember?: (name: string) => void
}) {
  const t = useTheme()
  const severe = item.kind === 'error' || item.kind === 'quota' || item.kind === 'failure'
  const baseTone = severe ? t.red : item.kind === 'stuck' || item.kind === 'decision' || item.kind === 'review' ? t.warning : t.textSecondary
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        padding: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: alphaColor(baseTone, 0.22, t.borderLight),
        backgroundColor: alphaColor(baseTone, 0.07, t.surface),
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        <Icon source={severe ? N.info : N.alert} size={13} color={baseTone} />
        <Label color={baseTone} size={11} weight={600}>{formatAttentionKind(item.kind)}</Label>
        {item.member && (
          <div
            role="button"
            tabIndex={0}
            onClick={() => onSelectMember?.(item.member!)}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onSelectMember?.(item.member!) }}
            style={{ cursor: onSelectMember ? 'pointer' : 'default', paddingLeft: 4, paddingRight: 4, borderRadius: 4, hover: onSelectMember ? { backgroundColor: ink(t, 0.06) } : undefined }}
          >
            <Label color={muted(t, 0.8)} size={11} weight={500}>{`@${item.member}`}</Label>
          </div>
        )}
      </div>
      <Label color={t.text} size={12} lineHeight={17} style={{ whiteSpace: 'normal' }}>{item.text}</Label>
      {item.detail && <Label color={muted(t, 0.72)} size={11} lineHeight={16} style={{ whiteSpace: 'normal' }}>{item.detail}</Label>}
      {item.thread_id && item.thread_id !== ownerId && (
        <div style={{ display: 'flex', gap: 4, paddingTop: 2 }}>
          <Button size="sm" variant="ghost" onClick={() => openSideThread(ownerId, item.thread_id!, machineId)}>Open on side</Button>
          <Button size="sm" variant="ghost" onClick={() => openThreadInMain(item.thread_id!, machineId)}>Open in main</Button>
        </div>
      )}
    </div>
  )
}

export function FilterChip({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  const t = useTheme()
  const c = useControls()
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
        backgroundColor: active ? c.primary.bg : ink(t, 0.05),
        borderWidth: 1,
        borderColor: active ? alphaColor(c.accent, 0.35, t.borderLight) : 'transparent',
        hover: { backgroundColor: active ? c.primary.hover : ink(t, 0.09) },
      }}
    >
      <Label color={active ? c.accentFg : t.textSecondary} size={11} weight={active ? 600 : 500}>{label}</Label>
    </div>
  )
}

export function BoardFeed({
  ownerId,
  swarm,
  channel,
  memberFilter,
  query,
  onChannel,
  onMember,
  onQuery,
  listTestId = 'dock-swarm-board',
}: {
  ownerId: string
  swarm: ThreadSwarmSnapshot
  channel: string
  memberFilter: string
  query: string
  onChannel: (value: string) => void
  onMember: (value: string) => void
  onQuery: (value: string) => void
  listTestId?: string
}) {
  const t = useTheme()
  const channels = swarm.channels ?? []
  const members = swarm.members ?? []
  const messages = useMemo(
    () => filterSwarmMessages(swarm.messages ?? [], { channel, member: memberFilter, query }).slice().reverse(),
    [swarm.messages, channel, memberFilter, query],
  )
  const initialMaxSeqRef = useRef<number | null>(null)
  if (initialMaxSeqRef.current === null && (swarm.messages?.length ?? 0) > 0) {
    initialMaxSeqRef.current = (swarm.messages ?? []).reduce((max, msg) => Math.max(max, msg.seq), 0)
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, width: '100%', overflow: 'hidden' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%', minWidth: 0, paddingLeft: 12, paddingRight: 12, paddingBottom: 8, paddingTop: 4, flexShrink: 0 }}>
        <SearchField
          label="Search board messages"
          placeholder="Search board messages"
          size="sm"
          value={query}
          onChange={onQuery}
          testId={`${listTestId}-search`}
          shell={{ width: '100%', minWidth: 0 }}
        />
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
        <virtual-list testId={listTestId} style={{ width: '100%', height: '100%' }}>
          {messages.map((message) => (
            <BoardMessageRow
              key={message.seq}
              ownerId={ownerId}
              message={message}
              fresh={initialMaxSeqRef.current !== null && message.seq > initialMaxSeqRef.current}
              onSelectMember={(name) => onMember(memberFilter === name ? '' : name)}
            />
          ))}
        </virtual-list>
      )}
    </div>
  )
}

function BoardMessageRow({
  ownerId,
  message,
  fresh,
  onSelectMember,
}: {
  ownerId: string
  message: SwarmMessage
  fresh: boolean
  onSelectMember: (name: string) => void
}) {
  const t = useTheme()
  const isLong = message.text.length > 420 || message.text.split('\n').length > 10
  const [expanded, setExpanded] = useState(!isLong)
  const preview = useMemo(
    () => (isLong && !expanded ? message.text.split('\n').slice(0, 6).join('\n').slice(0, 320) : message.text),
    [expanded, isLong, message.text],
  )
  const mentions = message.mentions ?? []

  return (
    <div
      testId={`dock-swarm-msg-${message.seq}`}
      paintTransform={fresh ? enterTransform('row') : undefined}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        marginLeft: 10,
        marginRight: 10,
        marginBottom: 6,
        padding: 10,
        borderRadius: 10,
        backgroundColor: t.surface,
        borderWidth: 1,
        borderColor: t.borderLight,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => onSelectMember(message.agent)}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onSelectMember(message.agent) }}
          style={{ cursor: 'pointer', borderRadius: 4, hover: { backgroundColor: ink(t, 0.06) } }}
        >
          <Label color={t.text} size={12} weight={600} truncate>{message.agent}</Label>
        </div>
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
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, paddingTop: 1 }}>
        {mentions.map((mention) => (
          <div
            key={mention}
            role="button"
            tabIndex={0}
            onClick={() => onSelectMember(mention)}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onSelectMember(mention) }}
            style={{
              display: 'flex',
              alignItems: 'center',
              height: 18,
              paddingLeft: 6,
              paddingRight: 6,
              borderRadius: 999,
              backgroundColor: ink(t, 0.055),
              cursor: 'pointer',
              hover: { backgroundColor: ink(t, 0.1) },
            }}
          >
            <Label color={muted(t, 0.78)} size={10} weight={500}>{`@${mention}`}</Label>
          </div>
        ))}
        <div style={{ flexGrow: 1 }} />
        {message.time && <Label color={muted(t, 0.55)} size={10}>{message.time}</Label>}
      </div>
    </div>
  )
}

export function QuickSteerBar({
  ownerId,
  machineId,
  targetMember,
  onClearTarget,
  testId = 'swarm-quick-steer',
}: {
  ownerId: string
  machineId?: string
  targetMember: string | null
  onClearTarget?: () => void
  testId?: string
}) {
  const t = useTheme()
  const c = useControls()
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<Error | null>(null)

  const focusLabel = targetMember && targetMember.toLowerCase() !== 'coordinator' ? `@${targetMember}` : '@coordinator'
  const placeholder = targetMember && targetMember.toLowerCase() !== 'coordinator'
    ? `Steer coordinator about @${targetMember}…`
    : 'Steer swarm coordinator…'

  const submit = async () => {
    const trimmed = draft.trim()
    if (!trimmed || sending) return
    setSending(true)
    setError(null)
    setNotice(null)
    try {
      const result = await sendSwarmSteer(ownerId, targetMember, trimmed, machineId)
      if (result.sent) {
        setDraft('')
        setNotice(result.queued ? 'Queued for coordinator.' : 'Sent to coordinator.')
      }
    } catch (e) {
      setError(asError(e))
    } finally {
      setSending(false)
    }
  }

  return (
    <div
      testId={testId}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        width: '100%',
        minWidth: 0,
        overflow: 'hidden',
        paddingLeft: 10,
        paddingRight: 10,
        paddingTop: 8,
        paddingBottom: 9,
        borderTopWidth: 1,
        borderColor: t.surfaceDivider,
        backgroundColor: t.surface,
        flexShrink: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%', minWidth: 0 }}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => onClearTarget?.()}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onClearTarget?.() }}
          style={{
            display: 'flex',
            alignItems: 'center',
            height: 24,
            paddingLeft: 7,
            paddingRight: 7,
            borderRadius: 999,
            backgroundColor: targetMember && targetMember !== 'coordinator' ? c.primary.bg : ink(t, 0.06),
            cursor: onClearTarget ? 'pointer' : 'default',
            flexShrink: 0,
          }}
        >
          <Label color={targetMember && targetMember !== 'coordinator' ? c.accentFg : t.textSecondary} size={10} weight={600}>
            {focusLabel}
          </Label>
        </div>
        <TextField
          label="Steer swarm coordinator"
          placeholder={placeholder}
          size="sm"
          value={draft}
          onChange={(next) => {
            setDraft(next)
            if (notice) setNotice(null)
            if (error) setError(null)
          }}
          onSubmit={() => void submit()}
          testId={`${testId}-input`}
          shell={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}
        />
        <Button
          size="sm"
          variant="primary"
          busy={sending}
          disabled={!draft.trim() || sending}
          testId={`${testId}-send`}
          onClick={() => void submit()}
          style={{ flexShrink: 0 }}
        >
          Send
        </Button>
      </div>
      {error && <ErrorLine error={error} action="send to the coordinator" retry={() => void submit()} testId={`${testId}-problem`} />}
      {!error && notice && <Label color={muted(t, 0.72)} size={10} style={{ paddingLeft: 2 }}>{notice}</Label>}
    </div>
  )
}
