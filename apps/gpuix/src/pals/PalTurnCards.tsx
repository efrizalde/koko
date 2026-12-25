// Calm companion turn cards for Koko Pals (#248):
// - `PalThinkingRow`: understated inline shimmer + MatrixLoader with natural activity phrasing (no elapsed timer jargon).
// - `PalTurnActionCards`: compact glass-native cards for Pal-to-Pal relays and thread/delegation actions.
import { memo, useEffect, useMemo, useState } from 'react'
import type { Block, TurnGroup } from '../../../../packages/koko-client/src/transcript.ts'
import type { Pal, Thread, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { palThreads } from '../../../../packages/koko-client/src/pals.ts'
import { Icon } from '../icons.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { WorkingGlyph } from '../kit/Working.tsx'
import { N } from '../nav/glyphs.ts'
import { openThread } from '../nav/history.ts'
import { muted } from '../nav/overlay.tsx'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { getClient, useApp } from '../state.ts'
import { Shimmer } from '../transcript/motion.tsx'
import { hydrateToolOutput, useChildThreads } from '../transcript/store.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { pickPalActivityPhrase, resolvePalActivityCategory } from './activityPhrases.ts'
import { PalAvatar } from './PalAvatar.tsx'
import { openPal, usePals } from './store.ts'
import {
  extractPalTurnActions,
  resolvePalThreadActionTarget,
  type PalRelayAction,
  type PalThreadAction,
  type PalThreadActionKind,
} from './turnActions.ts'

const HYDRATE_TOOL_PATTERN = /(?:^|[^a-z0-9])(koko_agent_delegate|koko_thread_send)$/

function isHydratableActionTool(name: string): boolean {
  return HYDRATE_TOOL_PATTERN.test(name.toLowerCase())
}

function activeToolFromWork(work: readonly Block[]): { name: string; input: unknown } | null {
  for (let i = work.length - 1; i >= 0; i--) {
    const block = work[i]
    if (block && block.kind === 'tool' && !block.complete) {
      return { name: block.call.name, input: block.call.input }
    }
  }
  return null
}

function findRelayTargetName(input: unknown, pals: readonly Pal[], selfPalId: string): string | null {
  let threadId: string | undefined
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const raw = (input as Record<string, unknown>).thread_id
    if (typeof raw === 'string' && raw.trim()) threadId = raw.trim()
  } else if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const raw = (parsed as Record<string, unknown>).thread_id
        if (typeof raw === 'string' && raw.trim()) threadId = raw.trim()
      }
    } catch {
      return null
    }
  }
  if (!threadId) return null
  for (const pal of pals) {
    if (pal.id === selfPalId) continue
    if (pal.canonical_thread_id === threadId || palThreads(pal).includes(threadId)) {
      return pal.profile.name || 'Pal'
    }
  }
  return null
}

/** Calm inline thinking indicator shown in Pal calm mode while a turn is running. */
export const PalThinkingRow = memo(function PalThinkingRow({ pal, group }: { pal: Pal; group: TurnGroup }) {
  const t = useTheme()
  const pals = usePals((s) => s.pals)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 3500)
    return () => clearInterval(timer)
  }, [])

  const phrase = useMemo(() => {
    const activeTool = activeToolFromWork(group.work)
    if (activeTool && /(?:^|[^a-z0-9])koko_thread_send$/.test(activeTool.name.toLowerCase())) {
      const targetName = findRelayTargetName(activeTool.input, pals, pal.id)
      if (targetName) return `Talking with ${targetName}…`
    }
    const compacting = group.work.some((b) => b.kind === 'idle_compaction')
    const category = resolvePalActivityCategory({
      mark: 'working',
      toolName: activeTool?.name ?? null,
      compacting,
    })
    return pickPalActivityPhrase(category, `${pal.id}:${group.key}`, tick)
  }, [group.work, group.key, pal.id, pals, tick])

  return (
    <div
      testId="pal-thinking-row"
      style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 2, paddingBottom: 4 }}
    >
      <div style={{ display: 'flex', width: 16, justifyContent: 'center', flexShrink: 0 }}>
        <WorkingGlyph size={14} color={muted(t, 0.72)} />
      </div>
      <Shimmer text={phrase} color={muted(t, 0.85)} size={13.5} lineHeight={20} />
    </div>
  )
})

function OpenPillButton({
  label,
  ariaLabel,
  showArrow = false,
  testId,
  onClick,
}: {
  label: string
  ariaLabel: string
  showArrow?: boolean
  testId?: string
  onClick: () => void
}) {
  const t = useTheme()
  return (
    <div
      testId={testId}
      role="button"
      tabIndex={0}
      aria-label={ariaLabel}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'enter' || e.key === 'space' || e.key === ' ') {
          e.preventDefault?.()
          onClick()
        }
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        height: 24,
        paddingLeft: 9,
        paddingRight: showArrow ? 7 : 9,
        borderRadius: 999,
        cursor: 'pointer',
        flexShrink: 0,
        backgroundColor: ink(t, 0.04),
        borderWidth: 1,
        borderColor: ink(t, 0.08),
        hover: { backgroundColor: ink(t, 0.085) },
      }}
    >
      <Label color={muted(t, 0.9)} size={11.5} weight={500} lineHeight={16}>
        {label}
      </Label>
      {showArrow && <Icon source={N.arrowRight} size={11} color={muted(t, 0.72)} />}
    </div>
  )
}

function PalRelayCard({ selfPal, action }: { selfPal: Pal; action: PalRelayAction }) {
  const t = useTheme()
  const g = useGlass()
  const targetPal = usePals((s) => s.pals.find((p) => p.id === action.targetPalId))
  const targetName = targetPal?.profile.name || action.targetPalName
  const headline =
    action.status === 'sending'
      ? `Messaging ${targetName}…`
      : action.status === 'failed'
        ? `Couldn't reach ${targetName}`
        : `Asked ${targetName}`

  const handleOpen = () => {
    if (targetPal) void openPal(targetPal)
    else if (action.targetThreadId) openThread(action.targetThreadId)
  }

  return (
    <div
      testId={`pal-relay-card:${action.callId}`}
      style={{
        ...settingsCardStyle(t, g),
        maxWidth: 520,
        paddingTop: 10,
        paddingBottom: 10,
        paddingLeft: 12,
        paddingRight: 12,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <GlassEdge radius={12} color={g.highlight} />
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexGrow: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <PalAvatar pal={selfPal} size={22} />
            <Icon source={N.arrowRight} size={11} color={muted(t, 0.55)} />
            {targetPal ? (
              <PalAvatar pal={targetPal} size={22} />
            ) : (
              <div
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 11,
                  backgroundColor: ink(t, 0.08),
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Label color={muted(t, 0.9)} size={11} weight={600} lineHeight={22}>
                  {targetName.slice(0, 1).toUpperCase() || 'P'}
                </Label>
              </div>
            )}
          </div>
          <Label
            color={action.status === 'failed' ? t.red : t.text}
            size={13}
            weight={600}
            lineHeight={18}
            truncate
            style={{ flexGrow: 1 }}
          >
            {headline}
          </Label>
        </div>
        {(targetPal || action.targetThreadId) && (
          <OpenPillButton
            testId={`pal-relay-open:${action.callId}`}
            label="Open"
            ariaLabel={`Open ${targetName}`}
            onClick={handleOpen}
          />
        )}
      </div>

      {action.messagePreview && (
        <Label color={muted(t, 0.8)} size={12.5} lineHeight={18} style={{ lineClamp: 2, textOverflow: 'ellipsis' }}>
          {action.messagePreview}
        </Label>
      )}

      {action.replyPreview && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            paddingLeft: 10,
            paddingRight: 10,
            paddingTop: 6,
            paddingBottom: 6,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: ink(t, 0.06),
            backgroundColor: ink(t, t.variant === 'dark' ? 0.045 : 0.035),
          }}
        >
          <Label color={muted(t, 0.6)} size={11.5} weight={600} lineHeight={16} style={{ flexShrink: 0 }}>
            {`${targetName}:`}
          </Label>
          <Label color={muted(t, 0.8)} size={12} lineHeight={16} truncate>
            {action.replyPreview}
          </Label>
        </div>
      )}
    </div>
  )
}

const ACTION_LABELS: Record<PalThreadActionKind, string> = {
  started: 'Started task',
  messaged: 'Continued thread',
  renamed: 'Renamed thread',
  snoozed: 'Snoozed thread',
  stopped: 'Stopped thread',
  archived: 'Archived thread',
  deleted: 'Deleted thread',
}

function statusDotColor(
  t: ReturnType<typeof useTheme>,
  effective: 'running' | 'awaiting-approval' | 'failed' | 'done' | 'archived',
): string {
  const dark = t.variant === 'dark'
  if (effective === 'running') return t.link
  if (effective === 'awaiting-approval') return dark ? '#e6b86a' : '#c97b00'
  if (effective === 'failed') return t.red
  if (effective === 'archived') return ink(t, 0.35)
  return dark ? '#40c977' : '#16a34a'
}

function PalThreadActionCard({
  action,
  childThreads,
}: {
  action: PalThreadAction
  childThreads: readonly Thread[]
}) {
  const t = useTheme()
  const g = useGlass()
  const allThreads = useApp((s) => s.threads)
  const liveThread = useMemo(
    () => resolvePalThreadActionTarget(action, allThreads, childThreads),
    [action, allThreads, childThreads],
  )

  const effectiveStatus: 'running' | 'awaiting-approval' | 'failed' | 'done' | 'archived' = (() => {
    if (action.status === 'failed') return 'failed'
    if (action.action === 'deleted') return 'archived'
    if (liveThread) {
      if (liveThread.status === 'running') return 'running'
      if (liveThread.status === 'awaiting-approval') return 'awaiting-approval'
      if (liveThread.status === 'failed') return 'failed'
      if (liveThread.status === 'archived') return 'archived'
      return 'done'
    }
    if (action.action === 'archived') return 'archived'
    return action.status === 'running' ? 'running' : 'done'
  })()

  const label = ACTION_LABELS[action.action]
  const title = (action.action === 'renamed' ? action.title : liveThread?.title || action.title) || undefined
  const targetThreadId = liveThread?.id ?? action.threadId
  const targetMachineId = (liveThread as { machineId?: string } | undefined)?.machineId ?? action.machineId
  const canOpen = !!targetThreadId && action.action !== 'deleted'
  const handleOpen = () => {
    if (targetThreadId && canOpen) openThread(targetThreadId, targetMachineId)
  }

  return (
    <div
      testId={`pal-thread-action-card:${action.callId}`}
      role={canOpen ? 'button' : undefined}
      tabIndex={canOpen ? 0 : undefined}
      aria-label={canOpen ? (title ? `Open ${title}` : `Open ${label}`) : undefined}
      onClick={canOpen ? handleOpen : undefined}
      onKeyDown={
        canOpen
          ? (e) => {
              if (e.key === 'enter' || e.key === 'space' || e.key === ' ') {
                e.preventDefault?.()
                handleOpen()
              }
            }
          : undefined
      }
      style={{
        ...settingsCardStyle(t, g),
        maxWidth: 520,
        paddingTop: 10,
        paddingBottom: 10,
        paddingLeft: 12,
        paddingRight: 12,
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        ...(canOpen
          ? {
              cursor: 'pointer',
              hover: { backgroundColor: t.hover },
            }
          : {}),
      }}
    >
      <GlassEdge radius={12} color={g.highlight} />
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexGrow: 1 }}>
          <div
            style={{
              width: 7,
              height: 7,
              borderRadius: 4,
              backgroundColor: statusDotColor(t, effectiveStatus),
              flexShrink: 0,
            }}
          />
          <Label color={muted(t, 0.85)} size={12} weight={600} lineHeight={16} style={{ flexShrink: 0 }}>
            {label}
          </Label>
          {title && (
            <Label color={t.text} size={13} weight={500} lineHeight={18} truncate style={{ flexGrow: 1 }}>
              {title}
            </Label>
          )}
        </div>
        {canOpen && (
          <OpenPillButton
            testId={`pal-thread-action-open:${action.callId}`}
            label="Open"
            showArrow
            ariaLabel={title ? `Open ${title}` : 'Open thread'}
            onClick={handleOpen}
          />
        )}
      </div>

      {action.summary && (
        <Label color={muted(t, 0.75)} size={12} lineHeight={17} truncate style={{ paddingLeft: 15 }}>
          {action.summary}
        </Label>
      )}
    </div>
  )
}

/** Compact companion cards for Pal-to-Pal relays and delegated/thread actions in a turn. */
export const PalTurnActionCards = memo(function PalTurnActionCards({
  pal,
  group,
  threadId,
}: {
  pal: Pal
  group: TurnGroup
  threadId: ThreadId
}) {
  const pals = usePals((s) => s.pals)
  const connected = useApp((s) => s.status === 'open')
  const actions = useMemo(() => extractPalTurnActions(group.work, pals, pal.id), [group.work, pals, pal.id])
  const hasThreadActions = actions.some((action) => action.kind === 'thread_action')
  const childThreads = useChildThreads(threadId, connected && !!getClient() && hasThreadActions)

  // Hydrate omitted tool outputs so delegated thread ids and relay replies appear cleanly.
  useEffect(() => {
    for (const block of group.work) {
      if (block.kind === 'tool' && block.outputOmitted && isHydratableActionTool(block.call.name)) {
        void hydrateToolOutput(threadId, block)
      }
    }
  }, [threadId, group.work])

  if (!actions.length) return null

  return (
    <div
      testId="pal-turn-actions"
      style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4, marginBottom: 8 }}
    >
      {actions.map((action) =>
        action.kind === 'pal_relay' ? (
          <PalRelayCard key={action.callId} selfPal={pal} action={action} />
        ) : (
          <PalThreadActionCard key={action.callId} action={action} childThreads={childThreads} />
        ),
      )}
    </div>
  )
})
