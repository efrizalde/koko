// Koko-original contemporary Pal Dossier right sidebar (`DESIGN.md`: "The quiet workbench"):
// Asymmetric left-aligned rounded-square portrait + editorial header + compact model bar,
// hairline-underlined 4-tab text navigation (Work, Safety, Mind, Device), and flat hairline-ruled
// workbench sections with carbon-and-bone neutrals and Koko's brand lime/olive accent reserved for state.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ComputerStatus, MessagePin, Pal, Thread } from '../../../../packages/koko-client/src/types.ts'
import { setDock } from '../dock/store.ts'
import { glyph, Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { highlightRing } from '../kit/highlightRing.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { Switch, withAlpha } from '../kit/Switch.tsx'
import { TokenChip } from '../kit/TokenChip.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { N } from '../nav/glyphs.ts'
import { openThread } from '../nav/history.ts'
import { Tip } from '../nav/overlay.tsx'
import { setNav } from '../nav/store.ts'
import { listKey } from '../schedules/homes.ts'
import { timingShort, whenLabel } from '../schedules/format.ts'
import { openSchedule, sortedSchedules, useSchedules, useSchedulesFeed } from '../schedules/store.ts'
import { DRIVER_NAME, activeDriver, computerOs } from '../settings/computerModel.ts'
import { openSettingsTab } from '../settings/SettingsScreen.tsx'
import { latestSettings, refreshSettings, updateSettings, useSettings } from '../settings/store.ts'
import { getClient, useApp, usePaneId } from '../state.ts'
import { FONT_MONO } from '../theme.ts'
import { MessagePinAnnouncer } from '../transcript/MessagePinAnnouncer.tsx'
import { requestPinJump } from '../transcript/pinJump.ts'
import { useThreadPins, useUnpin } from '../transcript/pins.ts'
import { useChildThreads } from '../transcript/store.ts'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { PROVIDER_NAME, statusChip, type ChannelTone } from './channels/model.ts'
import { useChannels, usePalChannelsFeed } from './channels/store.ts'
import { TaggedRows } from './TaggedRows.tsx'
import { usePalMark } from './marks.tsx'
import { useMemoryEntries } from './memory.ts'
import { PalAvatar } from './PalAvatar.tsx'
import {
  extractPalApprovals,
  formatActivityTime,
  formatRelativeAgo,
  formatStudioDate,
  groupActivityThreads,
  matchPalSchedules,
  type PalApprovalCategory,
} from './palDetailHelpers.ts'
import { hasExplicitPalModel, usePalModelLabel } from './PalModelControl.tsx'
import { SavedMemories } from './SavedMemories.tsx'
import {
  openPal,
  openPalSettings,
  palLifecycle,
  togglePalTechnicalSteps,
  setPalBrowser,
  usePals,
  usePalsUi,
  useTaggedThreads,
  taggedWaitLabel,
  workingIn,
} from './store.ts'

export type PalDetailTab = 'activity' | 'approvals' | 'identity' | 'computer'

const SHIELD_GLYPH = glyph('shield-check')
const COMPUTER_GLYPH = glyph('computer')

const TAB_DEFS: readonly { id: PalDetailTab; label: string }[] = [
  { id: 'activity', label: 'Work' },
  { id: 'approvals', label: 'Safety' },
  { id: 'identity', label: 'Mind' },
  { id: 'computer', label: 'Device' },
]

function channelDotColor(t: ReturnType<typeof useTheme>, tone: ChannelTone): string {
  const dark = t.variant === 'dark'
  if (tone === 'success') return dark ? '#40c977' : '#008A38'
  if (tone === 'info') return t.link
  if (tone === 'warning') return dark ? '#DFBD7C' : '#856014'
  if (tone === 'danger') return t.red
  return ink(t, 0.34)
}

function approvalCategoryTag(category: PalApprovalCategory): string {
  switch (category) {
    case 'web': return 'WEB'
    case 'command': return 'CMD'
    case 'computer': return 'APP'
    case 'file': return 'FILE'
    case 'schedule': return 'SCHED'
    default: return 'PERM'
  }
}

function Hairline({ inset = false }: { inset?: boolean }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  return (
    <div
      style={{
        height: 1,
        backgroundColor: ink(t, dark ? 0.085 : 0.08),
        marginLeft: inset ? 16 : 0,
        marginRight: inset ? 16 : 0,
        flexShrink: 0,
      }}
    />
  )
}

function SectionRowHeader({
  title,
  count,
  action,
  collapsible,
  collapsed,
  onToggle,
}: {
  title: string
  count?: number
  action?: ReactNode
  collapsible?: boolean
  collapsed?: boolean
  onToggle?: () => void
}) {
  const t = useTheme()
  const left = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
      {collapsible && (
        <Icon source={collapsed ? N.chevronRight : N.chevronDown} size={11} color={t.textTertiary} />
      )}
      <Label color={t.textSecondary} size={11.5} lineHeight={16} weight={600}>
        {title}
      </Label>
      {count !== undefined && count > 0 && (
        <Label color={t.textTertiary} size={11} lineHeight={15} style={{ fontFamily: FONT_MONO }}>
          {String(count)}
        </Label>
      )}
    </div>
  )

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        paddingTop: 2,
        paddingBottom: 2,
      }}
    >
      {collapsible && onToggle ? (
        <div
          role="button"
          tabIndex={0}
          aria-expanded={!collapsed}
          onClick={onToggle}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onToggle() }}
          style={{ display: 'flex', alignItems: 'center', cursor: 'pointer', flexGrow: 1, minWidth: 0 }}
        >
          {left}
        </div>
      ) : (
        left
      )}
      {action}
    </div>
  )
}

function QuietAction({
  label,
  icon,
  testId,
  onClick,
}: {
  label: string
  icon?: string
  testId?: string
  onClick: () => void
}) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  return (
    <div
      testId={testId}
      role="button"
      tabIndex={0}
      aria-label={label}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onClick() }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        paddingLeft: 6,
        paddingRight: 6,
        height: 22,
        borderRadius: 6,
        cursor: 'pointer',
        backgroundColor: hover ? t.hover : 'transparent',
        ...(focused ? { boxShadow: highlightRing(t) } : {}),
        flexShrink: 0,
      }}
    >
      {icon && <Icon source={icon} size={11.5} color={hover ? t.text : t.textSecondary} />}
      <Label color={hover ? t.text : t.textSecondary} size={11.5} lineHeight={15} weight={500}>
        {label}
      </Label>
    </div>
  )
}

export function PalDetailPane({
  pal,
  thread,
  width,
  initialTab = 'activity',
}: {
  pal: Pal
  thread: Thread
  width: number
  initialTab?: PalDetailTab
}) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const [tab, setTab] = useState<PalDetailTab>(initialTab)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [portraitHover, setPortraitHover] = useState(false)
  const [modelHover, setModelHover] = useState(false)
  const [modelFocused, setModelFocused] = useState(false)
  const [focusedTab, setFocusedTab] = useState<PalDetailTab | null>(null)

  const mark = usePalMark(pal)
  const ring = mark === 'none' ? 'idle' : mark
  const connected = useApp((s) => s.status === 'open')
  const pendingApprovalCount = useApp((s) => s.open.pendingApprovals.length)
  const allThreads = useApp((s) => s.threads)
  const parentId = pal.canonical_thread_id ?? ''
  const fetchedChildren = useChildThreads(parentId, connected && !!getClient() && !!parentId)
  const schedulesMap = useSchedules((s) => s.schedules)
  const { settings } = useSettings()
  const [computerStatus, setComputerStatus] = useState<ComputerStatus | null>(null)

  useSchedulesFeed()
  usePalChannelsFeed()

  useEffect(() => {
    if (connected) void refreshSettings()
  }, [connected])

  useEffect(() => {
    const client = getClient()
    if (!client || !connected) return
    let cancelled = false
    client
      .call('computer.status', {})
      .then((next) => { if (!cancelled) setComputerStatus(next) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [connected, settings?.computer_use?.enabled])

  const childThreads = useMemo(() => {
    if (!parentId) return []
    const byId = new Map<string, Thread>()
    for (const th of fetchedChildren) byId.set(th.id, th)
    for (const th of allThreads) {
      if (th.parent_thread_id === parentId && !byId.has(th.id)) byId.set(th.id, th)
    }
    return [...byId.values()].filter((th) => !!th.delegation || !th.subagent)
  }, [fetchedChildren, allThreads, parentId])

  const allSchedules = useMemo(() => sortedSchedules(schedulesMap), [schedulesMap])
  const palSchedules = useMemo(() => matchPalSchedules(allSchedules, pal), [allSchedules, pal])

  const tagged = useTaggedThreads(pal.id)
  const runningCount = tagged.size + childThreads.filter((th) => th.status === 'running' || th.status === 'awaiting-approval').length

  const name = pal.profile.name || 'Untitled Pal'
  const tagline = pal.profile.description?.trim() || 'Companion workspace'
  const paused = pal.status === 'paused'
  const model = pal.profile.capabilities.model
  const modelChosen = hasExplicitPalModel(model)
  const modelName = usePalModelLabel(model)
  const modelText = modelChosen ? modelName : 'Select a model'

  const amber = dark ? '#DFBD7C' : '#856014'
  const positive = dark ? '#40C977' : '#008A38'
  const computerReady = !!settings?.computer_use?.enabled && (computerStatus?.ready ?? true)

  const statusText = paused
    ? 'Paused'
    : mark === 'working'
      ? runningCount ? workingIn(runningCount) : 'Working'
      : mark === 'waiting'
        ? taggedWaitLabel(tagged)
        : mark === 'error'
          ? 'Attention'
          : connected
            ? 'Ready'
            : 'Offline'

  const statusColor = paused
    ? ink(t, 0.45)
    : mark === 'working'
      ? t.link
      : mark === 'waiting'
        ? amber
        : mark === 'error'
          ? t.red
          : connected
            ? positive
            : ink(t, 0.45)

  return (
    <div
      testId="pal-detail-pane"
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        minHeight: 0,
        minWidth: 0,
        overflow: 'hidden',
      }}
    >
      {/* Top workbench utility bar: settings gear top-left, revision tag, dismiss top-right */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          height: 38,
          paddingLeft: 8,
          paddingRight: 8,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <Tip label="Pal settings">
            <IconButton
              icon={N.settings}
              label="Pal settings"
              size="sm"
              glyph={15}
              testId="pal-detail-settings"
              onClick={() => openPalSettings(pal.id)}
            />
          </Tip>
          <Label
            color={t.textTertiary}
            size={10.5}
            lineHeight={14}
            weight={500}
            style={{ fontFamily: FONT_MONO }}
          >
            {"PAL · v0.1"}
          </Label>
        </div>
        <IconButton
          icon={N.x}
          label="Close Pal details"
          size="sm"
          glyph={15}
          testId="pal-detail-close"
          onClick={() => setDock(thread.id, { open: false })}
        />
      </div>

      {/* Asymmetric Koko Editorial Identity Header */}
      <div
        testId="pal-detail-identity"
        style={{
          display: 'flex',
          flexDirection: 'column',
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 6,
          paddingBottom: 12,
          gap: 10,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          {/* 56x56 rounded-square editorial portrait */}
          <div
            testId="pal-detail-edit-avatar"
            role="button"
            tabIndex={0}
            aria-label={`Edit ${name} profile`}
            onMouseEnter={() => setPortraitHover(true)}
            onMouseLeave={() => setPortraitHover(false)}
            onClick={() => openPalSettings(pal.id, 'profile')}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id, 'profile') }}
            style={{ position: 'relative', display: 'flex', flexShrink: 0, cursor: 'pointer' }}
          >
            <PalAvatar pal={pal} size={54} radius={13} ring={ring} />
            <div
              style={{
                position: 'absolute',
                right: -3,
                bottom: -3,
                width: 20,
                height: 20,
                borderRadius: 6,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                borderWidth: 1,
                borderColor: portraitHover ? t.link : ink(t, dark ? 0.16 : 0.14),
                backgroundColor: dark ? '#202020' : '#FFFFFF',
              }}
            >
              <Icon source={N.pencil} size={10.5} color={portraitHover ? t.link : t.textSecondary} />
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flexGrow: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
              <Label color={t.text} size={18} lineHeight={22} weight={650} truncate style={{ flexShrink: 1 }}>
                {name}
              </Label>
              <div testId="pal-detail-status" style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusColor }} />
                <Label color={statusColor} size={11.5} lineHeight={15} weight={500}>
                  {statusText}
                </Label>
              </div>
            </div>
            <Label color={t.textSecondary} size={12} lineHeight={16} truncate>
              {tagline}
            </Label>
          </div>
        </div>

        {/* Full-width compact workbench model selector strip */}
        <div
          testId="pal-detail-model-chip"
          role="button"
          tabIndex={0}
          aria-label={`Model: ${modelText}. Activate to change model.`}
          onMouseEnter={() => setModelHover(true)}
          onMouseLeave={() => setModelHover(false)}
          onFocus={() => setModelFocused(true)}
          onBlur={() => setModelFocused(false)}
          onClick={() => openPalSettings(pal.id, 'model')}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id, 'model') }}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            height: 30,
            paddingLeft: 10,
            paddingRight: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: modelChosen
              ? (modelHover ? ink(t, dark ? 0.16 : 0.15) : ink(t, dark ? 0.085 : 0.08))
              : withAlpha(amber, 0.5),
            backgroundColor: modelChosen
              ? (modelHover ? ink(t, dark ? 0.065 : 0.045) : ink(t, dark ? 0.035 : 0.025))
              : withAlpha(amber, dark ? 0.12 : 0.08),
            cursor: 'pointer',
            ...(modelFocused ? { boxShadow: highlightRing(t) } : {}),
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flexGrow: 1 }}>
            {modelChosen && model.provider && <ProviderMark kind={model.provider.kind} size={12} />}
            <Label
              color={modelChosen ? t.text : amber}
              size={11.5}
              lineHeight={15}
              weight={500}
              truncate
              style={{ fontFamily: modelChosen ? FONT_MONO : undefined }}
            >
              {modelText}
            </Label>
          </div>
          <Icon source={N.chevronRight} size={12} color={modelHover ? t.text : t.textTertiary} style={{ flexShrink: 0 }} />
        </div>
      </div>

      {/* Contemporary Koko Text-Underline Tab Strip */}
      <div
        testId="pal-detail-tabs"
        role="tablist"
        style={{
          display: 'flex',
          alignItems: 'stretch',
          paddingLeft: 16,
          paddingRight: 16,
          gap: 18,
          height: 34,
          borderBottomWidth: 1,
          borderColor: ink(t, dark ? 0.09 : 0.085),
          flexShrink: 0,
        }}
      >
        {TAB_DEFS.map((item) => {
          const active = tab === item.id
          const count =
            item.id === 'activity'
              ? runningCount
              : item.id === 'approvals'
                ? pendingApprovalCount
                : 0
          const showDot = item.id === 'computer' && computerReady
          const isFocused = focusedTab === item.id
          return (
            <div
              key={item.id}
              testId={`pal-detail-tab-${item.id}`}
              role="tab"
              tabIndex={0}
              aria-selected={active}
              onFocus={() => setFocusedTab(item.id)}
              onBlur={() => setFocusedTab((cur) => (cur === item.id ? null : cur))}
              onClick={() => setTab(item.id)}
              onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setTab(item.id) }}
              style={{
                position: 'relative',
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                height: '100%',
                cursor: 'pointer',
                paddingLeft: 2,
                paddingRight: 2,
                borderRadius: 4,
                ...(isFocused ? { boxShadow: highlightRing(t) } : {}),
              }}
            >
              <Label
                color={active ? t.text : t.textSecondary}
                size={12.5}
                lineHeight={16}
                weight={active ? 600 : 500}
              >
                {item.label}
              </Label>
              {count > 0 && (
                <Label
                  color={item.id === 'approvals' ? amber : (dark ? t.link : t.text)}
                  size={10.5}
                  lineHeight={14}
                  weight={600}
                  style={{ fontFamily: FONT_MONO }}
                >
                  {String(count)}
                </Label>
              )}
              {showDot && (
                <div style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: positive }} />
              )}
              {active && (
                <div
                  style={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    bottom: -1,
                    height: 2,
                    borderRadius: 1,
                    backgroundColor: t.link,
                  }}
                />
              )}
            </div>
          )
        })}
      </div>

      {/* Scrollable Editorial Body */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          flexGrow: 1,
          minHeight: 0,
          minWidth: 0,
          width,
          maxWidth: '100%',
          overflowY: 'scroll',
          paddingTop: 14,
          paddingBottom: 24,
        }}
      >
        {tab === 'activity' && (
          <WorkTab
            pal={pal}
            threadId={thread.id}
            childThreads={childThreads}
            palSchedules={palSchedules}
            allSchedulesCount={allSchedules.length}
          />
        )}
        {tab === 'approvals' && <SafetyTab pal={pal} />}
        {tab === 'identity' && (
          <MindTab
            pal={pal}
            memoryOpen={memoryOpen}
            onToggleMemory={() => setMemoryOpen((open) => !open)}
          />
        )}
        {tab === 'computer' && <DeviceTab pal={pal} computerStatus={computerStatus} />}
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Tab 1: Work (Telemetry Strip + Pinned + Routines + Activity Stream)        */
/* -------------------------------------------------------------------------- */

const PINS_SHOWN = 4

/** Pinned messages, newest first: the way back to what matters in a chat that never ends. A row jumps to its message. */
export function PinnedSection({ pal, threadId }: { pal: Pal; threadId: string }) {
  const t = useTheme()
  const paneId = usePaneId()
  const { pins, reverted } = useThreadPins()
  const [collapsed, setCollapsed] = useState(false)
  const [all, setAll] = useState(false)
  // Announcers outlive their row: unpinning the last message empties the
  // section, and the result still has to speak.
  const [retained, setRetained] = useState<{ threadId: string; messageId: string }[]>([])
  const retain = (messageId: string) => setRetained((current) =>
    [...current.filter((item) => item.threadId !== threadId || item.messageId !== messageId), { threadId, messageId }].slice(-8))
  const announcing = [...new Set([
    ...pins.map((pin) => pin.message_id),
    ...retained.filter((item) => item.threadId === threadId).map((item) => item.messageId),
  ])]
  const newest = useMemo(() => [...pins].reverse(), [pins])
  const extra = newest.length - PINS_SHOWN
  return (
    <div testId="pal-detail-pins" style={{ display: 'flex', flexDirection: 'column', paddingLeft: 16, paddingRight: 16, gap: 6 }}>
      {announcing.map((messageId) => <MessagePinAnnouncer key={messageId} threadId={threadId} messageId={messageId} />)}
      <SectionRowHeader
        title="Pinned"
        count={pins.length}
        collapsible={pins.length > 0}
        collapsed={collapsed}
        onToggle={() => setCollapsed((c) => !c)}
        action={extra > 0 && !collapsed && (
          <QuietAction testId="pal-detail-pins-all" label={all ? 'Show less' : `Show ${extra} more`} onClick={() => setAll(!all)} />
        )}
      />
      {pins.length === 0 ? (
        <Label color={t.textSecondary} size={12} lineHeight={17} style={{ paddingTop: 2, paddingBottom: 2 }}>
          Pin a message to find it here later.
        </Label>
      ) : !collapsed && (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {(all ? newest : newest.slice(0, PINS_SHOWN)).map((pin, idx) => (
            <PinnedRow
              key={pin.message_id}
              threadId={threadId}
              pin={pin}
              author={pin.role === 'user' ? 'You' : pal.profile.name || 'Untitled Pal'}
              reverted={reverted(pin)}
              first={idx === 0}
              onUnpinStart={() => retain(pin.message_id)}
              onJump={() => requestPinJump(paneId, threadId, pin)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function PinnedRow({ threadId, pin, author, reverted, first, onJump, onUnpinStart }: {
  threadId: string
  pin: MessagePin
  author: string
  reverted: boolean
  first: boolean
  onJump: () => void
  onUnpinStart: () => void
}) {
  const t = useTheme()
  const { busy, unpin } = useUnpin(threadId, pin.message_id)
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 4,
        borderTopWidth: first ? 0 : 1,
        borderColor: ink(t, t.variant === 'dark' ? 0.065 : 0.06),
        opacity: reverted ? 0.7 : 1,
      }}
    >
      <div
        testId={`pal-detail-pin-${pin.message_id}`}
        role="button"
        tabIndex={0}
        aria-label={`Go to pinned message: ${pin.preview}`}
        onClick={onJump}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onJump() }}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
          flexGrow: 1,
          flexBasis: 0,
          minWidth: 0,
          paddingTop: 9,
          paddingBottom: 9,
          paddingLeft: 4,
          paddingRight: 4,
          borderRadius: 6,
          cursor: 'pointer',
          hover: { backgroundColor: t.hover },
          focusVisible: { boxShadow: highlightRing(t) },
        }}
      >
        <Label color={t.text} size={13} lineHeight={18} style={{ lineClamp: 2, textOverflow: 'ellipsis', pointerEvents: 'none' }}>
          {pin.preview}
        </Label>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, pointerEvents: 'none' }}>
          <Label color={t.textSecondary} size={11.5} lineHeight={15} truncate>
            {reverted ? `${author} · Reverted` : author}
          </Label>
          <Label color={t.textTertiary} size={11} lineHeight={15} style={{ fontFamily: FONT_MONO, flexShrink: 0 }}>
            {formatRelativeAgo(pin.pinned_at)}
          </Label>
        </div>
      </div>
      <div style={{ paddingTop: 7, flexShrink: 0 }}>
        <Tip label="Unpin message" side="left" size={24}>
          <IconButton
            testId={`pal-detail-unpin-${pin.message_id}`}
            icon={A.pinMessageFilled}
            motion="pinMessage"
            label="Unpin message"
            size="sm"
            glyph={13}
            disabled={busy}
            onClick={() => { onUnpinStart(); void unpin() }}
          />
        </Tip>
      </div>
    </div>
  )
}

function WorkTab({
  pal,
  threadId,
  childThreads,
  palSchedules,
  allSchedulesCount,
}: {
  pal: Pal
  threadId: string
  childThreads: readonly Thread[]
  palSchedules: ReturnType<typeof matchPalSchedules>
  allSchedulesCount: number
}) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const [routinesCollapsed, setRoutinesCollapsed] = useState(false)
  const [collapsedBuckets, setCollapsedBuckets] = useState<Record<string, boolean>>({})

  const buckets = useMemo(() => groupActivityThreads(childThreads), [childThreads])
  const tagged = useTaggedThreads(pal.id)
  const runningCount = tagged.size + childThreads.filter((th) => th.status === 'running' || th.status === 'awaiting-approval').length

  const amber = dark ? '#DFBD7C' : '#856014'
  const positive = dark ? '#40C977' : '#008A38'
  const toggleBucket = (id: string) => setCollapsedBuckets((prev) => ({ ...prev, [id]: !prev[id] }))

  return (
    <div testId="pal-detail-tab-panel-activity" style={{ display: 'flex', flexDirection: 'column', width: '100%', flexShrink: 0, gap: 16 }}>
      {/* 3-Column Tabular Telemetry Strip */}
      <div
        style={{
          display: 'flex',
          marginLeft: 16,
          marginRight: 16,
          paddingTop: 10,
          paddingBottom: 10,
          borderTopWidth: 1,
          borderBottomWidth: 1,
          borderColor: ink(t, dark ? 0.085 : 0.08),
        }}
      >
        {[
          { label: 'Active', value: runningCount, accent: runningCount > 0 },
          { label: 'Routines', value: palSchedules.length, accent: false },
          { label: 'Tasks', value: childThreads.length, accent: false },
        ].map((metric, idx) => (
          <div
            key={metric.label}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
              flexGrow: 1,
              flexBasis: 0,
              minWidth: 0,
              paddingLeft: idx === 0 ? 2 : 12,
              borderLeftWidth: idx === 0 ? 0 : 1,
              borderColor: ink(t, dark ? 0.085 : 0.08),
            }}
          >
            <Label
              color={metric.accent ? (dark ? t.link : t.text) : t.text}
              size={16}
              lineHeight={20}
              weight={600}
              style={{ fontFamily: FONT_MONO }}
            >
              {String(metric.value)}
            </Label>
            <Label color={t.textSecondary} size={11} lineHeight={14}>
              {metric.label}
            </Label>
          </div>
        ))}
      </div>

      {tagged.size > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 16, paddingRight: 16, gap: 6 }}>
          <Label size={12} color={t.textSecondary} weight={600}>Tagged in threads</Label>
          <TaggedRows groups={tagged} />
        </div>
      )}
      <PinnedSection pal={pal} threadId={threadId} />

      <Hairline inset />

      {/* Scheduled Routines */}
      <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 16, paddingRight: 16, gap: 6 }}>
        <SectionRowHeader
          title="Routines"
          count={palSchedules.length}
          collapsible
          collapsed={routinesCollapsed}
          onToggle={() => setRoutinesCollapsed((c) => !c)}
          action={
            <QuietAction
              testId="pal-detail-all-schedules"
              label={allSchedulesCount > 0 ? 'All schedules' : 'Schedules'}
              onClick={() => setNav({ page: 'schedules' })}
            />
          }
        />

        {!routinesCollapsed && (
          palSchedules.length === 0 ? (
            <Label color={t.textSecondary} size={12} lineHeight={17} style={{ paddingTop: 2, paddingBottom: 2 }}>
              {`No recurring routines linked to ${pal.profile.name || 'this Pal'}.`}
            </Label>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              {palSchedules.slice(0, 4).map((schedule, idx) => {
                const paused = !schedule.enabled
                const nextLine = paused
                  ? 'Paused'
                  : schedule.next_run_at
                    ? whenLabel(schedule.next_run_at)
                    : 'Active'
                const cadence = timingShort(schedule.timing)
                const key = listKey(schedule.holder, schedule.id)
                return (
                  <div
                    key={key}
                    testId={`pal-detail-schedule-${schedule.id}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => { openSchedule(key); setNav({ page: 'schedules' }) }}
                    onKeyDown={(e) => {
                      if (e.key === 'enter' || e.key === 'space') { openSchedule(key); setNav({ page: 'schedules' }) }
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'stretch',
                      gap: 10,
                      paddingTop: 9,
                      paddingBottom: 9,
                      paddingLeft: 4,
                      paddingRight: 4,
                      borderTopWidth: idx === 0 ? 0 : 1,
                      borderColor: ink(t, dark ? 0.065 : 0.06),
                      borderRadius: 6,
                      cursor: 'pointer',
                      hover: { backgroundColor: t.hover },
                    }}
                  >
                    <div
                      style={{
                        width: 2,
                        borderRadius: 1,
                        backgroundColor: paused ? amber : t.link,
                        flexShrink: 0,
                      }}
                    />
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexGrow: 1 }}>
                      <Label color={t.text} size={13} lineHeight={17} weight={500} truncate>
                        {schedule.name || 'Scheduled task'}
                      </Label>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <Label color={t.textTertiary} size={11.5} lineHeight={15} truncate>
                          {cadence}
                        </Label>
                        <Label
                          color={paused ? amber : t.textSecondary}
                          size={11}
                          lineHeight={15}
                          style={{ fontFamily: FONT_MONO, flexShrink: 0 }}
                        >
                          {nextLine}
                        </Label>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )
        )}
      </div>

      <Hairline inset />

      {/* Time-grouped Background & Delegated Activity */}
      <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 16, paddingRight: 16, gap: 14 }}>
        {buckets.length === 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <SectionRowHeader title="Tasks" />
            <Label color={t.textSecondary} size={12} lineHeight={17}>
              {`Delegated runs started by ${pal.profile.name || 'this Pal'} appear here.`}
            </Label>
          </div>
        ) : (
          buckets.map((bucket) => {
            const collapsed = !!collapsedBuckets[bucket.id]
            return (
              <div key={bucket.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <SectionRowHeader
                  title={bucket.label}
                  count={bucket.items.length}
                  collapsible
                  collapsed={collapsed}
                  onToggle={() => toggleBucket(bucket.id)}
                />
                {!collapsed && (
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    {bucket.items.map((th, idx) => {
                      const running = th.status === 'running'
                      const waiting = th.status === 'awaiting-approval'
                      const failed = th.status === 'failed'
                      const icon = waiting
                        ? SHIELD_GLYPH
                        : running
                          ? N.statusMonitoring
                          : failed
                            ? N.statusFailed
                            : N.circleCheck
                      const iconColor = waiting
                        ? amber
                        : running
                          ? t.link
                          : failed
                            ? t.red
                            : positive
                      const subtitle = waiting
                        ? 'Needs approval'
                        : running
                          ? 'Running'
                          : failed
                            ? 'Failed'
                            : 'Done'
                      const stamp = formatActivityTime(th.updated_at || th.created_at)
                      return (
                        <div
                          key={th.id}
                          testId={`pal-detail-task-${th.id}`}
                          role="button"
                          tabIndex={0}
                          onClick={() => openThread(th.id, (th as { machineId?: string }).machineId)}
                          onKeyDown={(e) => {
                            if (e.key === 'enter' || e.key === 'space') openThread(th.id, (th as { machineId?: string }).machineId)
                          }}
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 10,
                            paddingTop: 9,
                            paddingBottom: 9,
                            paddingLeft: 4,
                            paddingRight: 4,
                            borderTopWidth: idx === 0 ? 0 : 1,
                            borderColor: ink(t, dark ? 0.065 : 0.06),
                            borderRadius: 6,
                            cursor: 'pointer',
                            hover: { backgroundColor: t.hover },
                          }}
                        >
                          <div style={{ paddingTop: 2, flexShrink: 0 }}>
                            <Icon source={icon} size={14} color={iconColor} />
                          </div>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexGrow: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                              <Label color={t.text} size={13} lineHeight={17} weight={500} truncate style={{ flexGrow: 1 }}>
                                {th.title || 'Background task'}
                              </Label>
                              {stamp && (
                                <Label
                                  color={t.textTertiary}
                                  size={11}
                                  lineHeight={15}
                                  style={{ fontFamily: FONT_MONO, flexShrink: 0 }}
                                >
                                  {stamp}
                                </Label>
                              )}
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                              <ProviderMark kind={th.provider.kind} size={11} />
                              <Label color={waiting ? amber : t.textSecondary} size={11.5} lineHeight={15} truncate>
                                {subtitle}
                              </Label>
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Tab 2: Safety (Behavior Controls + Approvals Log)                          */
/* -------------------------------------------------------------------------- */

function SafetyTab({ pal }: { pal: Pal }) {
  const pendingApprovals = useApp((s) => s.open.pendingApprovals)
  const openBlocks = useApp((s) => s.open.blocks)
  const approvals = useMemo(
    () => extractPalApprovals(pendingApprovals, openBlocks),
    [pendingApprovals, openBlocks],
  )
  const t = useTheme()
  const dark = t.variant === 'dark'
  const showTechnical = usePalsUi((s) => s.showTechnicalSteps)
  const paused = pal.status === 'paused'
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})

  const amber = dark ? '#DFBD7C' : '#856014'
  const positive = dark ? '#40C977' : '#008A38'
  const toggleItem = (id: string) => setExpanded((prev) => ({ ...prev, [id]: !prev[id] }))

  return (
    <div testId="pal-detail-tab-panel-approvals" style={{ display: 'flex', flexDirection: 'column', width: '100%', flexShrink: 0, gap: 16 }}>
      {/* Flat Hairline-Divided Controls */}
      <div
        testId="pal-detail-controls"
        style={{ display: 'flex', flexDirection: 'column', paddingLeft: 16, paddingRight: 16 }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            paddingTop: 2,
            paddingBottom: 11,
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexGrow: 1 }}>
            <Label color={t.text} size={13} lineHeight={18} weight={500}>
              Technical steps
            </Label>
            <Label color={t.textSecondary} size={11.5} lineHeight={16}>
              Show tool calls and reasoning inline
            </Label>
          </div>
          <Switch
            testId="pal-detail-technical-toggle"
            aria-label="Show technical steps"
            checked={showTechnical}
            onCheckedChange={() => togglePalTechnicalSteps()}
          />
        </div>

        <Hairline />

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            paddingTop: 11,
            paddingBottom: 2,
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexGrow: 1 }}>
            <Label color={t.text} size={13} lineHeight={18} weight={500}>
              Pause Pal
            </Label>
            <Label color={t.textSecondary} size={11.5} lineHeight={16}>
              Hold proactive replies and routines
            </Label>
          </div>
          <Switch
            testId="pal-detail-pause-toggle"
            aria-label="Pause Pal"
            checked={paused}
            onCheckedChange={(checked) => { void palLifecycle(pal, checked ? 'pause' : 'resume') }}
          />
        </div>
      </div>

      <Hairline inset />

      {/* Approvals Ledger */}
      <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 16, paddingRight: 16, gap: 6 }}>
        <SectionRowHeader title="Approvals log" count={approvals.length} />

        {approvals.length === 0 ? (
          <Label color={t.textSecondary} size={12} lineHeight={17} style={{ paddingTop: 2 }}>
            {`Permission requests from ${pal.profile.name || 'this Pal'} appear here.`}
          </Label>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {approvals.map((item, idx) => {
              const isOpen = !!expanded[item.id]
              const ago = formatRelativeAgo(item.at)
              const dotColor =
                item.tone === 'pending'
                  ? amber
                  : item.tone === 'denied'
                    ? t.red
                    : positive
              return (
                <div
                  key={item.id}
                  testId={`pal-detail-approval-${item.id}`}
                  role="button"
                  tabIndex={0}
                  aria-expanded={isOpen}
                  onClick={() => toggleItem(item.id)}
                  onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggleItem(item.id) }}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    paddingTop: 10,
                    paddingBottom: 10,
                    paddingLeft: 4,
                    paddingRight: 4,
                    borderTopWidth: idx === 0 ? 0 : 1,
                    borderColor: ink(t, dark ? 0.065 : 0.06),
                    borderRadius: 6,
                    backgroundColor: item.pending ? withAlpha(amber, dark ? 0.08 : 0.06) : 'transparent',
                    cursor: 'pointer',
                    hover: { backgroundColor: t.hover },
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexGrow: 1 }}>
                      <Label
                        color={t.textTertiary}
                        size={10}
                        lineHeight={14}
                        weight={600}
                        style={{
                          fontFamily: FONT_MONO,
                          paddingLeft: 5,
                          paddingRight: 5,
                          paddingTop: 1,
                          paddingBottom: 1,
                          borderRadius: 4,
                          backgroundColor: ink(t, dark ? 0.07 : 0.055),
                          flexShrink: 0,
                        }}
                      >
                        {approvalCategoryTag(item.category)}
                      </Label>
                      <Label color={t.text} size={13} lineHeight={17} weight={550} truncate>
                        {item.title}
                      </Label>
                    </div>
                    {ago && (
                      <Label color={t.textTertiary} size={11} lineHeight={15} style={{ fontFamily: FONT_MONO, flexShrink: 0 }}>
                        {ago}
                      </Label>
                    )}
                  </div>
                  <Label
                    color={t.textSecondary}
                    size={12}
                    lineHeight={17}
                    style={isOpen ? { whiteSpace: 'normal' } : { lineClamp: 2 }}
                  >
                    {item.description}
                  </Label>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, paddingTop: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                      <div style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: dotColor }} />
                      <Label color={item.pending ? amber : t.textTertiary} size={11.5} lineHeight={15}>
                        {item.outcomeLabel}
                      </Label>
                    </div>
                    <Icon source={isOpen ? N.chevronDown : N.chevronRight} size={11} color={t.textTertiary} />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Tab 3: Mind (Editorial Voice Pull-Quote + Soul|Memory Ledger + Channels)   */
/* -------------------------------------------------------------------------- */

function MindTab({
  pal,
  memoryOpen,
  onToggleMemory,
}: {
  pal: Pal
  memoryOpen: boolean
  onToggleMemory: () => void
}) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const allChannels = useChannels((s) => s.channels)
  const allPals = usePals((s) => s.pals)
  const memoryList = useMemoryEntries({ kind: 'pal', pal_id: pal.id })
  const [soulHover, setSoulHover] = useState(false)
  const [memHover, setMemHover] = useState(false)

  const channels = useMemo(() => allChannels.filter((ch) => ch.pal_id === pal.id), [allChannels, pal.id])
  const teammates = useMemo(() => allPals.filter((p) => p.id !== pal.id && !p.hidden), [allPals, pal.id])

  const name = pal.profile.name || 'Untitled Pal'
  const voiceText =
    pal.profile.soul?.trim() ||
    pal.profile.description?.trim() ||
    'No instructions written yet. Define tone and working habits in settings.'
  const memoryOn = pal.profile.capabilities.memory
  const memoryCount = memoryList.entries.length
  const latestMemoryAt = memoryList.entries[0]?.updated_at ?? pal.updated_at

  return (
    <div testId="pal-detail-tab-panel-identity" style={{ display: 'flex', flexDirection: 'column', width: '100%', flexShrink: 0, gap: 16 }}>
      {/* Editorial Voice Pull-Quote */}
      <div testId="pal-detail-vibe-card" style={{ display: 'flex', flexDirection: 'column', paddingLeft: 16, paddingRight: 16, gap: 8 }}>
        <SectionRowHeader
          title="Voice & instructions"
          action={
            <QuietAction
              testId="pal-detail-edit-vibe"
              icon={N.pencil}
              label="Edit"
              onClick={() => openPalSettings(pal.id, 'personality')}
            />
          }
        />
        <div
          style={{
            display: 'flex',
            paddingLeft: 12,
            paddingTop: 2,
            paddingBottom: 2,
            borderLeftWidth: 2,
            borderColor: t.link,
          }}
        >
          <Label color={t.text} size={13} lineHeight={20} style={{ whiteSpace: 'normal', lineClamp: 5 }}>
            {voiceText}
          </Label>
        </div>
      </div>

      {/* Architectural 2-Column Soul | Memory Ledger (flat carbon/bone surface, hairline divider) */}
      <div style={{ paddingLeft: 16, paddingRight: 16 }}>
        <div
          style={{
            display: 'flex',
            borderRadius: 10,
            borderWidth: 1,
            borderColor: ink(t, dark ? 0.095 : 0.09),
            backgroundColor: ink(t, dark ? 0.03 : 0.02),
            overflow: 'hidden',
          }}
        >
          {/* Soul cell */}
          <div
            testId="pal-detail-soul-tile"
            role="button"
            tabIndex={0}
            aria-label="Edit Soul instructions"
            onMouseEnter={() => setSoulHover(true)}
            onMouseLeave={() => setSoulHover(false)}
            onClick={() => openPalSettings(pal.id, 'personality')}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id, 'personality') }}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              flexGrow: 1,
              flexBasis: 0,
              minWidth: 0,
              padding: 12,
              cursor: 'pointer',
              backgroundColor: soulHover ? t.hover : 'transparent',
            }}
          >
            <Label color={t.textTertiary} size={10.5} lineHeight={14} weight={600} style={{ fontFamily: FONT_MONO }}>
              SOUL
            </Label>
            <Label color={t.text} size={14} lineHeight={19} weight={600} style={{ fontFamily: FONT_MONO }}>
              {`rev ${pal.version}`}
            </Label>
            <Label color={t.textSecondary} size={11.5} lineHeight={15} truncate>
              {formatStudioDate(pal.updated_at)}
            </Label>
          </div>

          <div style={{ width: 1, backgroundColor: ink(t, dark ? 0.09 : 0.085), flexShrink: 0 }} />

          {/* Memory cell */}
          <div
            testId="pal-detail-memory-tile"
            role="button"
            tabIndex={0}
            aria-expanded={memoryOpen}
            aria-label={memoryOpen ? 'Hide saved memories' : 'Inspect saved memories'}
            onMouseEnter={() => setMemHover(true)}
            onMouseLeave={() => setMemHover(false)}
            onClick={onToggleMemory}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onToggleMemory() }}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              flexGrow: 1,
              flexBasis: 0,
              minWidth: 0,
              padding: 12,
              cursor: 'pointer',
              backgroundColor: memoryOpen
                ? withAlpha(t.link, dark ? 0.1 : 0.08)
                : memHover
                  ? t.hover
                  : 'transparent',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
              <Label
                color={memoryOpen ? (dark ? t.link : t.text) : t.textTertiary}
                size={10.5}
                lineHeight={14}
                weight={600}
                style={{ fontFamily: FONT_MONO }}
              >
                MEMORY
              </Label>
              <Icon source={memoryOpen ? N.chevronDown : N.chevronRight} size={11} color={t.textTertiary} />
            </div>
            <Label color={t.text} size={14} lineHeight={19} weight={600} style={{ fontFamily: FONT_MONO }}>
              {memoryOn ? `${memoryCount} ${memoryCount === 1 ? 'item' : 'items'}` : 'Paused'}
            </Label>
            <Label color={t.textSecondary} size={11.5} lineHeight={15} truncate>
              {memoryOpen ? 'Showing below' : formatStudioDate(latestMemoryAt)}
            </Label>
          </div>
        </div>
      </div>

      {/* Expandable Inline SavedMemories Panel */}
      {memoryOpen && (
        <div
          testId="pal-detail-memory-card"
          style={{
            display: 'flex',
            flexDirection: 'column',
            marginLeft: 16,
            marginRight: 16,
            padding: 12,
            gap: 10,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: ink(t, dark ? 0.1 : 0.09),
            backgroundColor: dark ? '#1B1B1C' : '#FFFFFF',
          }}
        >
          <SectionRowHeader
            title="Saved memories"
            count={memoryCount}
            action={
              <QuietAction
                testId="pal-detail-memory-settings"
                label="Manage"
                onClick={() => openPalSettings(pal.id, 'memory')}
              />
            }
          />
          <SavedMemories
            scope={{ kind: 'pal', pal_id: pal.id }}
            emptyText={`Notes ${name} saves about you appear here.`}
            testId="pal-detail-memories"
          />
        </div>
      )}

      <Hairline inset />

      {/* Chat Apps (flat inspector rows) */}
      <div testId="pal-detail-channels-card" style={{ display: 'flex', flexDirection: 'column', paddingLeft: 16, paddingRight: 16, gap: 6 }}>
        <SectionRowHeader
          title="Chat apps"
          action={
            <QuietAction
              testId="pal-detail-connect-apps"
              label={channels.length > 0 ? 'Manage' : 'Connect'}
              onClick={() => openPalSettings(pal.id, 'chat-apps')}
            />
          }
        />
        {channels.length === 0 ? (
          <Label color={t.textSecondary} size={12} lineHeight={16}>
            Connect Telegram, Discord, or Slack in settings.
          </Label>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {channels.map((ch, idx) => {
              const chip = statusChip(ch)
              return (
                <div
                  key={ch.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    paddingTop: 7,
                    paddingBottom: 7,
                    borderTopWidth: idx === 0 ? 0 : 1,
                    borderColor: ink(t, dark ? 0.065 : 0.06),
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                    <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: channelDotColor(t, chip.tone), flexShrink: 0 }} />
                    <Label color={t.text} size={13} lineHeight={17} weight={500} truncate>
                      {PROVIDER_NAME[ch.provider]}
                    </Label>
                  </div>
                  <Label color={t.textSecondary} size={11.5} lineHeight={15} style={{ fontFamily: FONT_MONO }}>
                    {chip.label}
                  </Label>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Teammate Pals Quick Switcher */}
      {teammates.length > 0 && (
        <>
          <Hairline inset />
          <div testId="pal-detail-teammates" style={{ display: 'flex', flexDirection: 'column', paddingLeft: 16, paddingRight: 16, gap: 8 }}>
            <SectionRowHeader title="Switch Pal" />
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {teammates.slice(0, 6).map((peer) => (
                <div
                  key={peer.id}
                  testId={`pal-detail-peer-${peer.id}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => { void openPal(peer) }}
                  onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') void openPal(peer) }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    paddingLeft: 4,
                    paddingRight: 8,
                    height: 28,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: ink(t, dark ? 0.085 : 0.08),
                    backgroundColor: ink(t, dark ? 0.03 : 0.02),
                    cursor: 'pointer',
                    hover: { backgroundColor: t.hover },
                  }}
                >
                  <PalAvatar pal={peer} size={18} radius={5} />
                  <Label color={t.text} size={12} lineHeight={16} weight={500} truncate style={{ maxWidth: 84 }}>
                    {peer.profile.name || 'Pal'}
                  </Label>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Tab 4: Device (Computer use and Browser use)                              */
/* -------------------------------------------------------------------------- */

function DeviceTab({ pal, computerStatus }: { pal: Pal; computerStatus: ComputerStatus | null }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const { settings } = useSettings()
  const computer = settings?.computer_use
  const enabled = computer?.enabled ?? false
  const allowed = computer?.always_allowed_apps ?? []
  const os = computerOs(computerStatus)
  const driver = activeDriver(computerStatus, os, computer?.driver)
  const foregroundLabel = (computer?.foreground ?? 'ask') === 'never' ? 'Never take cursor' : 'Ask before cursor'

  const amber = dark ? '#DFBD7C' : '#856014'
  const positive = dark ? '#40C977' : '#008A38'

  const updateComputer = (patch: Partial<NonNullable<typeof computer>>) => {
    void updateSettings({
      computer_use: {
        enabled,
        foreground: 'ask',
        ...latestSettings()?.computer_use,
        ...patch,
      },
    })
  }

  const ready = enabled && (computerStatus ? computerStatus.ready : true)
  const needsSetup = enabled && !!computerStatus && !computerStatus.ready
  const statusLabel = !enabled ? 'OFF' : ready ? 'READY' : 'SETUP'
  const statusTint = !enabled ? t.textTertiary : ready ? positive : amber

  return (
    <div testId="pal-detail-tab-panel-computer" style={{ display: 'flex', flexDirection: 'column', width: '100%', flexShrink: 0, paddingLeft: 16, paddingRight: 16, gap: 14 }}>
      {/* Live Computer Use Module (surface step + top state bar) */}
      <div
        testId="pal-detail-computer-card"
        style={{
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 11,
          borderWidth: 1,
          borderColor: ink(t, dark ? 0.1 : 0.095),
          backgroundColor: dark ? '#1C1C1D' : '#FFFFFF',
          overflow: 'hidden',
        }}
      >
        <div style={{ height: 2, backgroundColor: enabled ? statusTint : ink(t, dark ? 0.08 : 0.06) }} />
        <div style={{ display: 'flex', flexDirection: 'column', padding: 14, gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0, flexGrow: 1 }}>
              <Icon source={COMPUTER_GLYPH} size={16} color={enabled ? statusTint : t.textSecondary} />
              <Label color={t.text} size={14} lineHeight={18} weight={600}>
                Computer use
              </Label>
              <Label
                color={statusTint}
                size={10}
                lineHeight={14}
                weight={600}
                style={{ fontFamily: FONT_MONO }}
              >
                {statusLabel}
              </Label>
            </div>
            <Switch
              testId="pal-detail-computer-toggle"
              aria-label="Enable computer use"
              checked={enabled}
              onCheckedChange={(checked) => updateComputer({ enabled: checked })}
            />
          </div>

          <Label color={t.textSecondary} size={12.5} lineHeight={18}>
            Read app windows, click, and type on this machine. Each app asks your approval first.
          </Label>

          {/* Driver & Cursor specs */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              paddingTop: 8,
              paddingBottom: 8,
              borderTopWidth: 1,
              borderBottomWidth: 1,
              borderColor: ink(t, dark ? 0.075 : 0.07),
            }}
          >
            <Label color={t.textTertiary} size={11} lineHeight={15} style={{ fontFamily: FONT_MONO }}>
              {DRIVER_NAME[driver]}
            </Label>
            <Label color={t.textSecondary} size={11} lineHeight={15} style={{ fontFamily: FONT_MONO }}>
              {foregroundLabel}
            </Label>
          </div>

          {needsSetup && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <Icon source={N.alert} size={13} color={amber} />
              <Label color={amber} size={12} lineHeight={16} style={{ flexGrow: 1 }}>
                Finish driver setup in Computer settings.
              </Label>
            </div>
          )}

          {/* Always Allowed Apps */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <Label color={t.textTertiary} size={10.5} lineHeight={14} weight={600} style={{ fontFamily: FONT_MONO }}>
              ALLOWED APPS
            </Label>
            {allowed.length === 0 ? (
              <Label color={t.textSecondary} size={12} lineHeight={16}>
                None yet. Choose “Always allow” when a Pal asks to use an app.
              </Label>
            ) : (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {allowed.map((app) => (
                  <TokenChip
                    key={app}
                    testId={`pal-detail-allowed-app-${app}`}
                    removeLabel={`Stop allowing ${app}`}
                    onRemove={() => updateComputer({ always_allowed_apps: allowed.filter((item) => item !== app) })}
                  >
                    {app}
                  </TokenChip>
                ))}
              </div>
            )}
          </div>

          <Button
            size="sm"
            variant="secondary"
            testId="pal-detail-open-computer-settings"
            onClick={() => openSettingsTab('computer')}
          >
            Open Computer settings
          </Button>
        </div>
      </div>

      <BrowserUseCard pal={pal} />
    </div>
  )
}

/** Browser use as the Device tab shows it: the switch for every agent, this Pal's own, and the sites agents open without asking. */
function BrowserUseCard({ pal }: { pal: Pal }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const { settings } = useSettings()
  // A machine on an older Koko has no browser to turn on.
  const browser = settings?.browser_use
  if (!browser) return null
  const { enabled } = browser
  const allowed = browser.allowed_sites ?? []
  const update = (patch: Partial<typeof browser>) => void updateSettings({ browser_use: { ...browser, ...latestSettings()?.browser_use, ...patch } })
  const tint = !enabled ? t.textTertiary : dark ? '#40C977' : '#008A38'
  return (
    <div
      testId="pal-detail-browser-card"
      style={{
        display: 'flex',
        flexDirection: 'column',
        borderRadius: 11,
        borderWidth: 1,
        borderColor: ink(t, dark ? 0.1 : 0.095),
        backgroundColor: dark ? '#1C1C1D' : '#FFFFFF',
        overflow: 'hidden',
      }}
    >
      <div style={{ height: 2, backgroundColor: enabled ? tint : ink(t, dark ? 0.08 : 0.06) }} />
      <div style={{ display: 'flex', flexDirection: 'column', padding: 14, gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0, flexGrow: 1 }}>
            <Icon source={N.agentBrowser} size={16} color={enabled ? tint : t.textSecondary} />
            <Label color={t.text} size={14} lineHeight={18} weight={600}>
              Browser use
            </Label>
            <Label color={tint} size={10} lineHeight={14} weight={600} style={{ fontFamily: FONT_MONO }}>
              {enabled ? 'ON' : 'OFF'}
            </Label>
          </div>
          <Switch
            testId="pal-detail-browser-toggle"
            aria-label="Enable browser use"
            checked={enabled}
            onCheckedChange={(checked) => update({ enabled: checked })}
          />
        </div>

        <Label color={t.textSecondary} size={12.5} lineHeight={18}>
          Open web pages, read them, and click and type in them, in a private browser for each chat.
        </Label>

        {enabled && pal.profile.capabilities.browser !== undefined && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingTop: 8, paddingBottom: 8, borderTopWidth: 1, borderBottomWidth: 1, borderColor: ink(t, dark ? 0.075 : 0.07) }}>
            <Label color={t.text} size={12.5} lineHeight={17} style={{ minWidth: 0, flexGrow: 1 }}>
              {`${pal.profile.name} can use it`}
            </Label>
            <Switch
              testId="pal-detail-pal-browser-toggle"
              aria-label={`${pal.profile.name} can use the browser`}
              checked={pal.profile.capabilities.browser}
              onCheckedChange={(checked) => { void setPalBrowser(pal, checked) }}
            />
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Label color={t.textTertiary} size={10.5} lineHeight={14} weight={600} style={{ fontFamily: FONT_MONO }}>
            ALLOWED SITES
          </Label>
          {allowed.length === 0 ? (
            <Label color={t.textSecondary} size={12} lineHeight={16}>
              None yet. Choose “Always allow” when a Pal asks to open a site.
            </Label>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {allowed.map((site) => (
                <TokenChip
                  key={site}
                  testId={`pal-detail-allowed-site-${site}`}
                  removeLabel={`Stop allowing ${site}`}
                  onRemove={() => update({ allowed_sites: allowed.filter((item) => item !== site) })}
                >
                  {site}
                </TokenChip>
              ))}
            </div>
          )}
        </div>

        <Button size="sm" variant="secondary" testId="pal-detail-open-browser-settings" onClick={() => openSettingsTab('browser')}>
          Open Browser use settings
        </Button>
      </div>
    </div>
  )
}
