// Redesigned Koko-native Pal Detail right sidebar:
// Centered companion hero (avatar + quick edit badge, live status, clickable model chip) above a 4-tab frosted pill bar:
//   1. Activity      — collapsible scheduled routines + time-grouped delegated/background tasks
//   2. Approvals     — live & historical approvals timeline + quick safety/display controls
//   3. Identity      — persona/vibe card, signature Koko SOUL & MEMORY studio tiles (+ inline SavedMemories), chat apps & teammates
//   4. Computer/Web  — live Koko Computer Use toggle, driver status & approved apps + Browser Use ("Coming soon")
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ComputerStatus, Pal, Thread } from '../../../../packages/koko-client/src/types.ts'
import { setDock } from '../dock/store.ts'
import { glyph, Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Switch, withAlpha } from '../kit/Switch.tsx'
import { TokenChip } from '../kit/TokenChip.tsx'
import { N } from '../nav/glyphs.ts'
import { openThread } from '../nav/history.ts'
import { Tip } from '../nav/overlay.tsx'
import { setNav } from '../nav/store.ts'
import { frostBackdrop, frostFill, raisedRim, settingsCardStyle, useGlass } from '../platform/glass.ts'
import { listKey } from '../schedules/homes.ts'
import { timingShort, whenLabel } from '../schedules/format.ts'
import { openSchedule, sortedSchedules, useSchedules, useSchedulesFeed } from '../schedules/store.ts'
import { DRIVER_NAME, activeDriver, computerOs } from '../settings/computerModel.ts'
import { openSettingsTab } from '../settings/SettingsScreen.tsx'
import { latestSettings, refreshSettings, updateSettings, useSettings } from '../settings/store.ts'
import { getClient, useApp } from '../state.ts'
import { useChildThreads } from '../transcript/store.ts'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { PROVIDER_NAME, statusChip, type ChannelTone } from './channels/model.ts'
import { useChannels, usePalChannelsFeed } from './channels/store.ts'
import { usePalMark } from './marks.tsx'
import { useMemoryEntries } from './memory.ts'
import { PalAvatar, palStateColor } from './PalAvatar.tsx'
import {
  extractPalApprovals,
  formatActivityTime,
  formatRelativeAgo,
  formatStudioDate,
  groupActivityThreads,
  matchPalSchedules,
  type PalApprovalCategory,
  type PalApprovalItem,
} from './palDetailHelpers.ts'
import { hasExplicitPalModel, palModelLabel } from './PalModelControl.tsx'
import { SavedMemories } from './SavedMemories.tsx'
import {
  openPal,
  openPalSettings,
  palLifecycle,
  togglePalTechnicalSteps,
  usePals,
  usePalsUi,
} from './store.ts'

export type PalDetailTab = 'activity' | 'approvals' | 'identity' | 'computer'

const SHIELD_GLYPH = glyph('shield-check')
const SPARKLES_GLYPH = glyph('ai-sparkles')
const COMPUTER_GLYPH = glyph('computer')
const BROWSER_GLYPH = glyph('browser')
const FLASH_GLYPH = glyph('flash')
const BRAIN_GLYPH = glyph('ai-brain-01')
const HEART_GLYPH = glyph('favourite')
const TERMINAL_GLYPH = glyph('computer-terminal-01')

const TAB_DEFS: readonly { id: PalDetailTab; label: string; icon: string }[] = [
  { id: 'activity', label: 'Activity & schedules', icon: N.tasks },
  { id: 'approvals', label: 'Approvals & safety', icon: SHIELD_GLYPH },
  { id: 'identity', label: 'Identity, soul & memory', icon: SPARKLES_GLYPH },
  { id: 'computer', label: 'Computer & browser use', icon: COMPUTER_GLYPH },
]

function channelDotColor(t: ReturnType<typeof useTheme>, tone: ChannelTone): string {
  const dark = t.variant === 'dark'
  if (tone === 'success') return dark ? '#40c977' : '#16a34a'
  if (tone === 'info') return t.link
  if (tone === 'warning') return dark ? '#e6b86a' : '#c97b00'
  if (tone === 'danger') return t.red
  return ink(t, 0.34)
}

function approvalGlyph(category: PalApprovalCategory): string {
  switch (category) {
    case 'web': return N.globe
    case 'command': return TERMINAL_GLYPH
    case 'computer': return COMPUTER_GLYPH
    case 'file': return N.file
    case 'schedule': return N.schedules
    default: return SHIELD_GLYPH
  }
}

function KokoCard({
  children,
  testId,
  padding = 14,
  gap = 10,
}: {
  children: ReactNode
  testId?: string
  padding?: number
  gap?: number
}) {
  const t = useTheme()
  const g = useGlass()
  return (
    <div
      testId={testId}
      style={{
        ...settingsCardStyle(t, g),
        borderRadius: 14,
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
        paddingLeft: padding,
        paddingRight: padding,
        paddingTop: padding,
        paddingBottom: padding,
        gap,
        overflow: 'hidden',
      }}
    >
      {g.on && <GlassEdge radius={14} color={g.highlight} />}
      {children}
    </div>
  )
}

function SectionHeading({
  title,
  collapsible = false,
  collapsed = false,
  onToggle,
  trailing,
}: {
  title: string
  collapsible?: boolean
  collapsed?: boolean
  onToggle?: () => void
  trailing?: ReactNode
}) {
  const t = useTheme()
  if (collapsible && onToggle) {
    return (
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onToggle() }}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          paddingTop: 2,
          paddingBottom: 2,
          cursor: 'pointer',
        }}
      >
        <Label color={t.text} size={13.5} lineHeight={18} weight={600}>
          {title}
        </Label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {trailing}
          <Icon source={collapsed ? N.chevronRight : N.chevronDown} size={13} color={ink(t, 0.5)} />
        </div>
      </div>
    )
  }
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingTop: 2, paddingBottom: 2 }}>
      <Label color={t.text} size={13.5} lineHeight={18} weight={600}>
        {title}
      </Label>
      {trailing}
    </div>
  )
}

export function PalDetailPane({
  pal,
  thread,
  width: _width,
  initialTab = 'activity',
}: {
  pal: Pal
  thread: Thread
  width: number
  initialTab?: PalDetailTab
}) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  const [tab, setTab] = useState<PalDetailTab>(initialTab)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [editHover, setEditHover] = useState(false)
  const [modelHover, setModelHover] = useState(false)

  const mark = usePalMark(pal)
  const ring = mark === 'none' ? 'idle' : mark
  const connected = useApp((s) => s.status === 'open')
  const pendingApprovals = useApp((s) => s.open.pendingApprovals)
  const openBlocks = useApp((s) => s.open.blocks)
  const allThreads = useApp((s) => s.threads)
  const parentId = pal.canonical_thread_id ?? ''
  const fetchedChildren = useChildThreads(parentId, connected && !!getClient() && !!parentId)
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

  const approvals = useMemo(
    () => extractPalApprovals(pendingApprovals, openBlocks),
    [pendingApprovals, openBlocks],
  )
  const pendingApprovalCount = approvals.filter((a) => a.pending).length

  const name = pal.profile.name || 'Untitled Pal'
  const paused = pal.status === 'paused'
  const model = pal.profile.capabilities.model
  const modelChosen = hasExplicitPalModel(model)
  const modelText = modelChosen ? palModelLabel(model) : 'Select model'

  const amber = dark ? '#e6b86a' : '#c97b00'
  const positive = dark ? '#40c977' : '#16a34a'
  const computerReady = !!settings?.computer_use?.enabled && (computerStatus?.ready ?? true)

  const statusText = paused
    ? 'Paused'
    : mark === 'working'
      ? 'Working'
      : mark === 'waiting'
        ? 'Needs approval'
        : mark === 'error'
          ? 'Attention needed'
          : connected
            ? 'Connected'
            : 'Offline'

  const statusColor = paused
    ? ink(t, 0.48)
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
      {/* Top bar: settings gear on top-left, dismiss on top-right */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingTop: 10,
          paddingRight: 10,
          paddingLeft: 10,
          flexShrink: 0,
        }}
      >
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
        <IconButton
          icon={N.x}
          label="Close Pal details"
          size="sm"
          glyph={15}
          testId="pal-detail-close"
          onClick={() => setDock(thread.id, { open: false })}
        />
      </div>

      {/* Centered Companion Hero */}
      <div
        testId="pal-detail-identity"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 2,
          paddingBottom: 14,
          gap: 6,
          flexShrink: 0,
        }}
      >
        <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <PalAvatar pal={pal} size={80} ring={ring} />
          <div
            testId="pal-detail-edit-avatar"
            role="button"
            tabIndex={0}
            aria-label={`Edit ${name}`}
            onMouseEnter={() => setEditHover(true)}
            onMouseLeave={() => setEditHover(false)}
            onClick={() => openPalSettings(pal.id, 'profile')}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id, 'profile') }}
            backdrop={frostBackdrop(g, 'pills', 14)}
            style={{
              position: 'absolute',
              right: -2,
              bottom: -2,
              width: 28,
              height: 28,
              borderRadius: 14,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderWidth: 1,
              borderColor: raisedRim(g, editHover ? withAlpha(t.link, 0.5) : ink(t, dark ? 0.16 : 0.14)),
              backgroundColor: frostFill(g, 'pills', dark ? '#242426' : '#ffffff'),
              cursor: 'pointer',
              ...(g.on ? {} : { boxShadow: { offsetX: 0, offsetY: 2, blurRadius: 8, spreadRadius: 0, color: dark ? 'rgba(0,0,0,0.45)' : 'rgba(0,0,0,0.14)' } }),
            }}
          >
            {g.on && <GlassEdge radius={14} color={g.frostHighlight} />}
            <Icon source={N.pencil} size={13} color={editHover ? t.link : t.text} />
          </div>
        </div>

        <Label color={t.text} size={18} lineHeight={22} weight={650} truncate style={{ maxWidth: '100%', marginTop: 4 }}>
          {name}
        </Label>

        <div testId="pal-detail-status" style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          {connected && !paused && mark !== 'error' && mark !== 'waiting' ? (
            <div
              style={{
                width: 15,
                height: 15,
                borderRadius: 8,
                backgroundColor: withAlpha(statusColor, dark ? 0.22 : 0.16),
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Icon source={FLASH_GLYPH} size={10} color={statusColor} />
            </div>
          ) : (
            <div style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: statusColor }} />
          )}
          <Label color={t.textSecondary} size={12.5} lineHeight={16} weight={500}>
            {statusText}
          </Label>
        </div>

        {/* Quiet clickable Koko model chip */}
        <div
          testId="pal-detail-model-chip"
          role="button"
          tabIndex={0}
          aria-label={`Model: ${modelText} — change model`}
          onMouseEnter={() => setModelHover(true)}
          onMouseLeave={() => setModelHover(false)}
          onClick={() => openPalSettings(pal.id, 'model')}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id, 'model') }}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 5,
            height: 24,
            paddingLeft: 9,
            paddingRight: 9,
            marginTop: 2,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: modelChosen
              ? (modelHover ? withAlpha(t.link, 0.45) : ink(t, dark ? 0.1 : 0.09))
              : withAlpha(amber, 0.45),
            backgroundColor: modelChosen
              ? (modelHover ? ink(t, dark ? 0.09 : 0.06) : ink(t, dark ? 0.045 : 0.035))
              : withAlpha(amber, dark ? 0.14 : 0.1),
            cursor: 'pointer',
            maxWidth: '100%',
          }}
        >
          {modelChosen && model.provider && <ProviderMark kind={model.provider.kind} size={12} />}
          <Label
            color={modelChosen ? t.textSecondary : amber}
            size={11.5}
            lineHeight={15}
            weight={500}
            truncate
          >
            {modelText}
          </Label>
        </div>
      </div>

      {/* 4-Tab Koko Frosted Pill Bar */}
      <div style={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 14, flexShrink: 0 }}>
        <div
          testId="pal-detail-tabs"
          role="tablist"
          style={{
            position: 'relative',
            display: 'flex',
            alignItems: 'center',
            height: 36,
            padding: 3,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: ink(t, dark ? 0.1 : 0.09),
            backgroundColor: ink(t, dark ? 0.055 : 0.045),
          }}
        >
          {TAB_DEFS.map((item, index) => {
            const active = tab === item.id
            const prevActive = index > 0 && tab === TAB_DEFS[index - 1]!.id
            const showDivider = index > 0 && !active && !prevActive
            const badgeColor =
              item.id === 'approvals' && pendingApprovalCount > 0
                ? amber
                : item.id === 'computer' && computerReady
                  ? positive
                  : null
            return (
              <div
                key={item.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  flexGrow: 1,
                  flexBasis: 0,
                  height: '100%',
                  minWidth: 0,
                }}
              >
                {showDivider && (
                  <div
                    style={{
                      width: 1,
                      height: 14,
                      backgroundColor: ink(t, dark ? 0.11 : 0.1),
                      flexShrink: 0,
                    }}
                  />
                )}
                <Tip label={item.label} rootStyle={{ display: 'flex', flexGrow: 1, height: '100%', minWidth: 0 }}>
                  <div
                    testId={`pal-detail-tab-${item.id}`}
                    role="tab"
                    tabIndex={0}
                    aria-selected={active}
                    aria-label={item.label}
                    onClick={() => setTab(item.id)}
                    onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setTab(item.id) }}
                    style={{
                      position: 'relative',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: '100%',
                      height: '100%',
                      borderRadius: 999,
                      cursor: 'pointer',
                      borderWidth: 1,
                      borderColor: active ? withAlpha(t.link, dark ? 0.55 : 0.5) : 'transparent',
                      backgroundColor: active
                        ? (dark ? withAlpha(t.link, 0.14) : withAlpha(t.link, 0.12))
                        : 'transparent',
                      hover: active ? undefined : { backgroundColor: ink(t, dark ? 0.05 : 0.04) },
                    }}
                  >
                    <Icon
                      source={item.icon}
                      size={15}
                      color={active ? (dark ? t.link : t.text) : ink(t, dark ? 0.62 : 0.56)}
                    />
                    {badgeColor && (
                      <div
                        style={{
                          position: 'absolute',
                          top: 5,
                          right: 12,
                          width: 5,
                          height: 5,
                          borderRadius: 3,
                          backgroundColor: badgeColor,
                        }}
                      />
                    )}
                  </div>
                </Tip>
              </div>
            )
          })}
        </div>
      </div>

      {/* Scrollable Tab Body */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          flexGrow: 1,
          minHeight: 0,
          minWidth: 0,
          overflowY: 'scroll',
          paddingLeft: 16,
          paddingRight: 16,
          paddingBottom: 20,
          gap: 16,
        }}
      >
        {tab === 'activity' && <ActivityTab pal={pal} childThreads={childThreads} />}
        {tab === 'approvals' && <ApprovalsTab pal={pal} approvals={approvals} />}
        {tab === 'identity' && (
          <IdentityTab
            pal={pal}
            memoryOpen={memoryOpen}
            onToggleMemory={() => setMemoryOpen((open) => !open)}
          />
        )}
        {tab === 'computer' && <ComputerAndBrowserTab computerStatus={computerStatus} />}
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Tab 1 — Activity: Scheduled routines + Time-grouped delegated tasks        */
/* -------------------------------------------------------------------------- */

function ActivityTab({ pal, childThreads }: { pal: Pal; childThreads: readonly Thread[] }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const schedulesMap = useSchedules((s) => s.schedules)
  const [schedulesCollapsed, setSchedulesCollapsed] = useState(false)
  const [collapsedBuckets, setCollapsedBuckets] = useState<Record<string, boolean>>({})

  const allSchedules = useMemo(() => sortedSchedules(schedulesMap), [schedulesMap])
  const palSchedules = useMemo(() => matchPalSchedules(allSchedules, pal), [allSchedules, pal])
  const buckets = useMemo(() => groupActivityThreads(childThreads), [childThreads])

  const amber = dark ? '#e6b86a' : '#c97b00'
  const positive = dark ? '#40c977' : '#16a34a'

  const toggleBucket = (id: string) => setCollapsedBuckets((prev) => ({ ...prev, [id]: !prev[id] }))

  return (
    <div testId="pal-detail-tab-panel-activity" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Scheduled routines */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <SectionHeading
          title={
            palSchedules.length > 0
              ? `${palSchedules.length} scheduled ${palSchedules.length === 1 ? 'task' : 'tasks'}`
              : 'Scheduled tasks'
          }
          collapsible
          collapsed={schedulesCollapsed}
          onToggle={() => setSchedulesCollapsed((c) => !c)}
        />

        {!schedulesCollapsed && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {palSchedules.length === 0 ? (
              <Label color={t.textSecondary} size={12} lineHeight={17} style={{ paddingLeft: 2 }}>
                {`No routines scheduled for ${pal.profile.name || 'this Pal'} yet.`}
              </Label>
            ) : (
              palSchedules.slice(0, 4).map((schedule) => {
                const paused = !schedule.enabled
                const once = schedule.timing.kind === 'once'
                const icon = paused ? N.schedules : once ? N.bell : N.clock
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
                      alignItems: 'flex-start',
                      gap: 11,
                      paddingLeft: 6,
                      paddingRight: 6,
                      paddingTop: 7,
                      paddingBottom: 7,
                      borderRadius: 11,
                      cursor: 'pointer',
                      hover: { backgroundColor: t.hover },
                    }}
                  >
                    <div
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: 17,
                        flexShrink: 0,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        borderWidth: 1,
                        borderColor: paused
                          ? withAlpha(amber, dark ? 0.35 : 0.3)
                          : ink(t, dark ? 0.1 : 0.08),
                        backgroundColor: paused
                          ? withAlpha(amber, dark ? 0.14 : 0.1)
                          : once
                            ? ink(t, dark ? 0.08 : 0.055)
                            : withAlpha(t.link, dark ? 0.14 : 0.1),
                      }}
                    >
                      <Icon
                        source={icon}
                        size={15}
                        color={paused ? amber : once ? t.textSecondary : (dark ? t.link : t.text)}
                      />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flexGrow: 1 }}>
                      <Label color={t.text} size={13} lineHeight={17} weight={550} truncate>
                        {schedule.name || 'Scheduled task'}
                      </Label>
                      <Label color={paused ? amber : t.textSecondary} size={12} lineHeight={16} truncate>
                        {nextLine}
                      </Label>
                      <Label color={t.textTertiary} size={11.5} lineHeight={15} truncate>
                        {cadence}
                      </Label>
                    </div>
                  </div>
                )
              })
            )}

            <div
              testId="pal-detail-all-schedules"
              role="button"
              tabIndex={0}
              onClick={() => setNav({ page: 'schedules' })}
              onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setNav({ page: 'schedules' }) }}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                height: 30,
                borderRadius: 9,
                marginTop: 2,
                cursor: 'pointer',
                hover: { backgroundColor: t.hover },
              }}
            >
              <Label color={t.text} size={12.5} lineHeight={16} weight={550}>
                {allSchedules.length > 0 ? 'See all scheduled tasks' : 'Open schedules'}
              </Label>
            </div>
          </div>
        )}
      </div>

      {/* Divider */}
      <div style={{ height: 1, backgroundColor: ink(t, dark ? 0.08 : 0.07), flexShrink: 0 }} />

      {/* Time-grouped Background & Delegated Tasks */}
      {buckets.length === 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <SectionHeading title="Today" />
          <Label color={t.textSecondary} size={12} lineHeight={17} style={{ paddingLeft: 2 }}>
            {`Tasks and delegated runs started by ${pal.profile.name || 'this Pal'} appear here.`}
          </Label>
        </div>
      ) : (
        buckets.map((bucket) => {
          const collapsed = !!collapsedBuckets[bucket.id]
          return (
            <div key={bucket.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <SectionHeading
                title={bucket.label}
                collapsible
                collapsed={collapsed}
                onToggle={() => toggleBucket(bucket.id)}
              />
              {!collapsed && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {bucket.items.map((th) => {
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
                      ? 'Waiting for your approval'
                      : running
                        ? 'Running in background'
                        : failed
                          ? 'Ended with an error'
                          : 'Completed'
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
                          gap: 11,
                          paddingLeft: 6,
                          paddingRight: 6,
                          paddingTop: 7,
                          paddingBottom: 7,
                          borderRadius: 11,
                          cursor: 'pointer',
                          hover: { backgroundColor: t.hover },
                        }}
                      >
                        <div
                          style={{
                            width: 34,
                            height: 34,
                            borderRadius: 10,
                            flexShrink: 0,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            borderWidth: 1,
                            borderColor: running || waiting
                              ? withAlpha(iconColor, dark ? 0.34 : 0.28)
                              : ink(t, dark ? 0.09 : 0.08),
                            backgroundColor: running || waiting
                              ? withAlpha(iconColor, dark ? 0.13 : 0.09)
                              : ink(t, dark ? 0.055 : 0.04),
                          }}
                        >
                          <Icon source={icon} size={15} color={iconColor} />
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flexGrow: 1 }}>
                          <Label color={t.text} size={13} lineHeight={17} weight={550} style={{ lineClamp: 2 }}>
                            {th.title || 'Background task'}
                          </Label>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                            <ProviderMark kind={th.provider.kind} size={11} />
                            <Label color={t.textSecondary} size={12} lineHeight={16} truncate>
                              {subtitle}
                            </Label>
                          </div>
                          {stamp && (
                            <Label color={t.textTertiary} size={11.5} lineHeight={15}>
                              {stamp}
                            </Label>
                          )}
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
  )
}

/* -------------------------------------------------------------------------- */
/* Tab 2 — Approvals & Safety                                                 */
/* -------------------------------------------------------------------------- */

function ApprovalsTab({ pal, approvals }: { pal: Pal; approvals: readonly PalApprovalItem[] }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const showTechnical = usePalsUi((s) => s.showTechnicalSteps)
  const paused = pal.status === 'paused'
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const amber = dark ? '#e6b86a' : '#c97b00'

  const toggleItem = (id: string) => setExpanded((prev) => ({ ...prev, [id]: !prev[id] }))

  return (
    <div testId="pal-detail-tab-panel-approvals" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Approvals history */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <SectionHeading
          title="Approvals history"
          trailing={
            approvals.length > 0 ? (
              <Label color={t.textTertiary} size={11.5} lineHeight={15}>
                {String(approvals.length)}
              </Label>
            ) : undefined
          }
        />

        {approvals.length === 0 ? (
          <KokoCard padding={14} gap={4}>
            <Label color={t.text} size={13} lineHeight={18} weight={550}>
              No approvals yet
            </Label>
            <Label color={t.textSecondary} size={12} lineHeight={17}>
              {`When ${pal.profile.name || 'this Pal'} asks permission for web access, shell commands, or apps, every decision is logged here.`}
            </Label>
          </KokoCard>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {approvals.map((item) => {
              const isOpen = !!expanded[item.id]
              const ago = formatRelativeAgo(item.at)
              const meta = ago ? `${item.outcomeLabel} · ${ago}` : item.outcomeLabel
              const toneColor =
                item.tone === 'pending'
                  ? amber
                  : item.tone === 'denied'
                    ? t.red
                    : t.textTertiary
              return (
                <div
                  key={item.id}
                  testId={`pal-detail-approval-${item.id}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => toggleItem(item.id)}
                  onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggleItem(item.id) }}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 11,
                    paddingLeft: 6,
                    paddingRight: 6,
                    paddingTop: 8,
                    paddingBottom: 8,
                    borderRadius: 11,
                    cursor: 'pointer',
                    backgroundColor: item.pending ? withAlpha(amber, dark ? 0.1 : 0.08) : 'transparent',
                    hover: { backgroundColor: t.hover },
                  }}
                >
                  <div
                    style={{
                      width: 34,
                      height: 34,
                      borderRadius: 10,
                      flexShrink: 0,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      borderWidth: 1,
                      borderColor: item.pending
                        ? withAlpha(amber, 0.4)
                        : ink(t, dark ? 0.09 : 0.08),
                      backgroundColor: item.pending
                        ? withAlpha(amber, dark ? 0.16 : 0.12)
                        : ink(t, dark ? 0.06 : 0.045),
                    }}
                  >
                    <Icon
                      source={approvalGlyph(item.category)}
                      size={15}
                      color={item.pending ? amber : t.textSecondary}
                    />
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexGrow: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <Label color={t.text} size={13} lineHeight={17} weight={600} truncate style={{ flexGrow: 1 }}>
                        {item.title}
                      </Label>
                      <Icon
                        source={isOpen ? N.chevronDown : N.chevronRight}
                        size={12}
                        color={ink(t, 0.4)}
                        style={{ flexShrink: 0 }}
                      />
                    </div>
                    <Label
                      color={t.textSecondary}
                      size={12}
                      lineHeight={17}
                      style={isOpen ? { whiteSpace: 'normal' } : { lineClamp: 3 }}
                    >
                      {item.description}
                    </Label>
                    <Label color={toneColor} size={11.5} lineHeight={15} style={{ marginTop: 1 }}>
                      {meta}
                    </Label>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Divider */}
      <div style={{ height: 1, backgroundColor: ink(t, dark ? 0.08 : 0.07), flexShrink: 0 }} />

      {/* Controls & Safety */}
      <KokoCard testId="pal-detail-controls" padding={14} gap={12}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexGrow: 1 }}>
            <Label color={t.text} size={13} lineHeight={18} weight={550}>
              Show technical steps
            </Label>
            <Label color={t.textSecondary} size={11.5} lineHeight={16}>
              Reveal tool calls and reasoning inline
            </Label>
          </div>
          <Switch
            testId="pal-detail-technical-toggle"
            aria-label="Show technical steps"
            checked={showTechnical}
            onCheckedChange={() => togglePalTechnicalSteps()}
          />
        </div>

        <div style={{ height: 1, backgroundColor: ink(t, dark ? 0.08 : 0.07) }} />

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexGrow: 1 }}>
            <Label color={t.text} size={13} lineHeight={18} weight={550}>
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
      </KokoCard>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Tab 3 — Identity, Soul & Memory                                            */
/* -------------------------------------------------------------------------- */

function IdentityTab({
  pal,
  memoryOpen,
  onToggleMemory,
}: {
  pal: Pal
  memoryOpen: boolean
  onToggleMemory: () => void
}) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  const allChannels = useChannels((s) => s.channels)
  const allPals = usePals((s) => s.pals)
  const memoryList = useMemoryEntries({ kind: 'pal', pal_id: pal.id })
  const [editBtnHover, setEditBtnHover] = useState(false)
  const [soulHover, setSoulHover] = useState(false)
  const [memHover, setMemHover] = useState(false)

  const channels = useMemo(() => allChannels.filter((ch) => ch.pal_id === pal.id), [allChannels, pal.id])
  const teammates = useMemo(() => allPals.filter((p) => p.id !== pal.id && !p.hidden), [allPals, pal.id])

  const name = pal.profile.name || 'Untitled Pal'
  const summary = pal.profile.description?.trim() || 'Your Koko companion'
  const vibe =
    pal.profile.soul?.trim() ||
    pal.profile.description?.trim() ||
    'No vibe written yet. Add personality, tone, and working style in settings.'
  const memoryOn = pal.profile.capabilities.memory
  const memoryCount = memoryList.entries.length
  const latestMemoryAt = memoryList.entries[0]?.updated_at ?? pal.updated_at

  const roseInk = dark ? '#fda4af' : '#be123c'
  const roseFill = dark
    ? (soulHover ? '#4a1b28' : '#3a1520')
    : (soulHover ? '#ffe4ea' : '#fff1f4')
  const roseRim = dark ? 'rgba(251, 113, 133, 0.34)' : 'rgba(225, 29, 72, 0.22)'

  const cobaltInk = dark ? '#93c5fd' : '#1d4ed8'
  const cobaltFill = dark
    ? (memHover || memoryOpen ? '#1c2d54' : '#162342')
    : (memHover || memoryOpen ? '#dbeafe' : '#eff6ff')
  const cobaltRim = dark
    ? (memoryOpen ? withAlpha(t.link, 0.55) : 'rgba(129, 174, 255, 0.34)')
    : (memoryOpen ? withAlpha(t.link, 0.55) : 'rgba(59, 130, 246, 0.22)')

  return (
    <div testId="pal-detail-tab-panel-identity" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Vibe / Identity Card */}
      <KokoCard testId="pal-detail-vibe-card" padding={14} gap={12}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexGrow: 1 }}>
            <Label color={t.text} size={14} lineHeight={19} weight={650} truncate>
              {name}
            </Label>
            <Label color={t.textSecondary} size={12} lineHeight={16} truncate>
              {summary}
            </Label>
          </div>
          <div
            style={{
              width: 34,
              height: 34,
              borderRadius: 17,
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderWidth: 1,
              borderColor: withAlpha(t.link, dark ? 0.35 : 0.3),
              backgroundColor: withAlpha(t.link, dark ? 0.14 : 0.12),
            }}
          >
            <Icon source={SPARKLES_GLYPH} size={15} color={dark ? t.link : t.text} />
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <Label color={t.textTertiary} size={10.5} lineHeight={14} weight={650}>
            VIBE
          </Label>
          <Label color={t.text} size={12.5} lineHeight={18} style={{ whiteSpace: 'normal', lineClamp: 5 }}>
            {vibe}
          </Label>
        </div>

        <div
          testId="pal-detail-edit-vibe"
          role="button"
          tabIndex={0}
          onMouseEnter={() => setEditBtnHover(true)}
          onMouseLeave={() => setEditBtnHover(false)}
          onClick={() => openPalSettings(pal.id, 'personality')}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id, 'personality') }}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            height: 32,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: editBtnHover ? withAlpha(t.link, 0.45) : ink(t, dark ? 0.11 : 0.1),
            backgroundColor: editBtnHover ? ink(t, dark ? 0.1 : 0.07) : ink(t, dark ? 0.065 : 0.045),
            cursor: 'pointer',
          }}
        >
          <Icon source={N.pencil} size={12.5} color={t.text} />
          <Label color={t.text} size={12.5} lineHeight={16} weight={550}>
            Edit
          </Label>
        </div>
      </KokoCard>

      {/* Signature Koko 2-Up Studio Cards: SOUL & MEMORY */}
      <div style={{ display: 'flex', gap: 10, width: '100%' }}>
        {/* SOUL card */}
        <div
          testId="pal-detail-soul-tile"
          role="button"
          tabIndex={0}
          onMouseEnter={() => setSoulHover(true)}
          onMouseLeave={() => setSoulHover(false)}
          onClick={() => openPalSettings(pal.id, 'personality')}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id, 'personality') }}
          style={{
            position: 'relative',
            flexGrow: 1,
            flexBasis: 0,
            minWidth: 0,
            height: 118,
            borderRadius: 16,
            padding: 13,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            borderWidth: 1,
            borderColor: roseRim,
            backgroundColor: roseFill,
            cursor: 'pointer',
            overflow: 'hidden',
          }}
        >
          {g.on && <GlassEdge radius={16} color={roseRim} />}
          <div
            style={{
              position: 'absolute',
              right: -24,
              bottom: -28,
              width: 96,
              height: 96,
              borderRadius: 48,
              backgroundColor: dark ? 'rgba(244, 63, 94, 0.28)' : 'rgba(244, 63, 94, 0.12)',
              pointerEvents: 'none',
            }}
          />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <Label color={dark ? '#ffffff' : '#881337'} size={13.5} lineHeight={17} weight={700}>
              SOUL
            </Label>
            <Label color={roseInk} size={9.5} lineHeight={13} weight={600} truncate>
              VOICE &amp; CRAFT
            </Label>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <Label color={roseInk} size={11} lineHeight={14} weight={500}>
              {formatStudioDate(pal.updated_at)}
            </Label>
            <Icon source={HEART_GLYPH} size={14} color={roseInk} />
          </div>
        </div>

        {/* MEMORY card */}
        <div
          testId="pal-detail-memory-tile"
          role="button"
          tabIndex={0}
          aria-expanded={memoryOpen}
          onMouseEnter={() => setMemHover(true)}
          onMouseLeave={() => setMemHover(false)}
          onClick={onToggleMemory}
          onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onToggleMemory() }}
          style={{
            position: 'relative',
            flexGrow: 1,
            flexBasis: 0,
            minWidth: 0,
            height: 118,
            borderRadius: 16,
            padding: 13,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            borderWidth: 1,
            borderColor: cobaltRim,
            backgroundColor: cobaltFill,
            cursor: 'pointer',
            overflow: 'hidden',
          }}
        >
          {g.on && <GlassEdge radius={16} color={cobaltRim} />}
          <div
            style={{
              position: 'absolute',
              right: -24,
              bottom: -28,
              width: 96,
              height: 96,
              borderRadius: 48,
              backgroundColor: dark ? 'rgba(96, 165, 250, 0.26)' : 'rgba(59, 130, 246, 0.12)',
              pointerEvents: 'none',
            }}
          />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <Label color={dark ? '#ffffff' : '#1e3a8a'} size={13.5} lineHeight={17} weight={700}>
              MEMORY
            </Label>
            <Label color={cobaltInk} size={9.5} lineHeight={13} weight={600} truncate>
              {memoryOn ? `${memoryCount} SAVED` : 'PAUSED'}
            </Label>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <Label color={cobaltInk} size={11} lineHeight={14} weight={500}>
              {formatStudioDate(latestMemoryAt)}
            </Label>
            <Icon source={BRAIN_GLYPH} size={14} color={cobaltInk} />
          </div>
        </div>
      </div>

      {/* Expandable inline SavedMemories panel */}
      {memoryOpen && (
        <KokoCard testId="pal-detail-memory-card" padding={12} gap={10}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Label color={t.text} size={13} lineHeight={18} weight={600}>
              Saved memories
            </Label>
            <Button
              size="sm"
              variant="ghost"
              testId="pal-detail-memory-settings"
              onClick={() => openPalSettings(pal.id, 'memory')}
            >
              Manage
            </Button>
          </div>
          <SavedMemories
            scope={{ kind: 'pal', pal_id: pal.id }}
            emptyText={`Things ${name} remembers appear here.`}
            testId="pal-detail-memories"
          />
        </KokoCard>
      )}

      {/* Chat apps card */}
      <KokoCard testId="pal-detail-channels-card" padding={12} gap={8}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <Label color={t.text} size={13} lineHeight={18} weight={600}>
            Chat apps
          </Label>
          <Button
            size="sm"
            variant="ghost"
            testId="pal-detail-connect-apps"
            onClick={() => openPalSettings(pal.id, 'chat-apps')}
          >
            {channels.length > 0 ? 'Manage' : 'Connect'}
          </Button>
        </div>
        {channels.length === 0 ? (
          <Label color={t.textSecondary} size={12} lineHeight={16}>
            Reach this Pal on Telegram, Discord, or Slack.
          </Label>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {channels.map((ch) => {
              const chip = statusChip(ch)
              return (
                <div
                  key={ch.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    paddingTop: 3,
                    paddingBottom: 3,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                    <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: channelDotColor(t, chip.tone), flexShrink: 0 }} />
                    <Label color={t.text} size={12.5} lineHeight={16} weight={500} truncate>
                      {PROVIDER_NAME[ch.provider]}
                    </Label>
                  </div>
                  <Label color={t.textSecondary} size={11.5} lineHeight={15}>
                    {chip.label}
                  </Label>
                </div>
              )
            })}
          </div>
        )}
      </KokoCard>

      {/* Teammate Pals quick switcher */}
      {teammates.length > 0 && (
        <KokoCard testId="pal-detail-teammates" padding={12} gap={8}>
          <Label color={t.text} size={13} lineHeight={18} weight={600}>
            Other Pals
          </Label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {teammates.slice(0, 6).map((peer) => (
              <Tip key={peer.id} label={`Open ${peer.profile.name || 'Pal'}`}>
                <div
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
                    paddingRight: 9,
                    paddingTop: 3,
                    paddingBottom: 3,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: ink(t, dark ? 0.09 : 0.08),
                    backgroundColor: ink(t, dark ? 0.045 : 0.03),
                    cursor: 'pointer',
                    hover: { backgroundColor: t.hover },
                  }}
                >
                  <PalAvatar pal={peer} size={20} />
                  <Label color={t.text} size={12} lineHeight={16} weight={500} truncate style={{ maxWidth: 86 }}>
                    {peer.profile.name || 'Pal'}
                  </Label>
                </div>
              </Tip>
            ))}
          </div>
        </KokoCard>
      )}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Tab 4 — Computer & Browser Use                                             */
/* -------------------------------------------------------------------------- */

function ComputerAndBrowserTab({ computerStatus }: { computerStatus: ComputerStatus | null }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const { settings } = useSettings()
  const computer = settings?.computer_use
  const enabled = computer?.enabled ?? false
  const allowed = computer?.always_allowed_apps ?? []
  const os = computerOs(computerStatus)
  const driver = activeDriver(computerStatus, os, computer?.driver)
  const foregroundLabel = (computer?.foreground ?? 'ask') === 'never' ? 'Never take cursor' : 'Ask before cursor'

  const amber = dark ? '#e6b86a' : '#c97b00'
  const positive = dark ? '#40c977' : '#16a34a'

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
  const statusLabel = !enabled ? 'Off' : ready ? 'Ready' : 'Needs setup'
  const statusTint = !enabled ? ink(t, 0.45) : ready ? positive : amber

  return (
    <div testId="pal-detail-tab-panel-computer" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* Computer Use Card */}
      <KokoCard testId="pal-detail-computer-card" padding={14} gap={12}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flexGrow: 1 }}>
            <div
              style={{
                width: 36,
                height: 36,
                borderRadius: 11,
                flexShrink: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                borderWidth: 1,
                borderColor: enabled ? withAlpha(statusTint, 0.35) : ink(t, dark ? 0.1 : 0.08),
                backgroundColor: enabled ? withAlpha(statusTint, dark ? 0.14 : 0.1) : ink(t, dark ? 0.06 : 0.045),
              }}
            >
              <Icon source={COMPUTER_GLYPH} size={17} color={enabled ? statusTint : t.textSecondary} />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Label color={t.text} size={13.5} lineHeight={18} weight={650}>
                  Computer use
                </Label>
                <div
                  style={{
                    paddingLeft: 6,
                    paddingRight: 6,
                    paddingTop: 1,
                    paddingBottom: 1,
                    borderRadius: 999,
                    backgroundColor: withAlpha(statusTint, dark ? 0.16 : 0.12),
                  }}
                >
                  <Label color={statusTint} size={10.5} lineHeight={14} weight={600}>
                    {statusLabel}
                  </Label>
                </div>
              </div>
              <Label color={t.textTertiary} size={11.5} lineHeight={15} truncate>
                {`${DRIVER_NAME[driver]} · ${foregroundLabel}`}
              </Label>
            </div>
          </div>
          <Switch
            testId="pal-detail-computer-toggle"
            aria-label="Enable computer use"
            checked={enabled}
            onCheckedChange={(checked) => updateComputer({ enabled: checked })}
          />
        </div>

        <Label color={t.textSecondary} size={12} lineHeight={17}>
          Let Koko read app windows, click, and type on this computer. Each app asks your approval first.
        </Label>

        {needsSetup && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              paddingLeft: 10,
              paddingRight: 10,
              paddingTop: 7,
              paddingBottom: 7,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: withAlpha(amber, 0.35),
              backgroundColor: withAlpha(amber, dark ? 0.12 : 0.09),
            }}
          >
            <Icon source={N.alert} size={13} color={amber} />
            <Label color={amber} size={11.5} lineHeight={16} style={{ flexGrow: 1 }}>
              Finish driver setup in Computer settings to start.
            </Label>
          </div>
        )}

        <div style={{ height: 1, backgroundColor: ink(t, dark ? 0.08 : 0.07) }} />

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Label color={t.textTertiary} size={10.5} lineHeight={14} weight={650}>
            ALWAYS ALLOWED APPS
          </Label>
          {allowed.length === 0 ? (
            <Label color={t.textSecondary} size={12} lineHeight={16}>
              None yet. Choose “Always allow” when an agent asks to use an app.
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
          Computer settings…
        </Button>
      </KokoCard>

      {/* Browser Use Card — Coming Soon */}
      <KokoCard testId="pal-detail-browser-card" padding={14} gap={11}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flexGrow: 1 }}>
            <div
              style={{
                width: 36,
                height: 36,
                borderRadius: 11,
                flexShrink: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                borderWidth: 1,
                borderColor: withAlpha(t.link, dark ? 0.28 : 0.25),
                backgroundColor: withAlpha(t.link, dark ? 0.1 : 0.08),
              }}
            >
              <Icon source={BROWSER_GLYPH} size={17} color={dark ? t.link : t.text} />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <Label color={t.text} size={13.5} lineHeight={18} weight={650}>
                Browser use
              </Label>
              <Label color={t.textTertiary} size={11.5} lineHeight={15} truncate>
                Browser automation
              </Label>
            </div>
          </div>
          <div
            testId="pal-detail-browser-coming-soon"
            style={{
              paddingLeft: 8,
              paddingRight: 8,
              paddingTop: 3,
              paddingBottom: 3,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: withAlpha(t.link, dark ? 0.42 : 0.35),
              backgroundColor: withAlpha(t.link, dark ? 0.14 : 0.11),
              flexShrink: 0,
            }}
          >
            <Label color={dark ? t.link : t.text} size={10.5} lineHeight={14} weight={650}>
              Coming soon
            </Label>
          </div>
        </div>

        <Label color={t.textSecondary} size={12} lineHeight={17}>
          Autonomous browsing, live tab inspection, and web workflows right from your Pal. On the roadmap.
        </Label>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {['Live tabs', 'Form fill', 'Page capture'].map((tag) => (
            <div
              key={tag}
              style={{
                paddingLeft: 8,
                paddingRight: 8,
                paddingTop: 3,
                paddingBottom: 3,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: ink(t, dark ? 0.09 : 0.08),
                backgroundColor: ink(t, dark ? 0.04 : 0.03),
              }}
            >
              <Label color={t.textTertiary} size={11} lineHeight={14}>
                {tag}
              </Label>
            </div>
          ))}
        </div>
      </KokoCard>
    </div>
  )
}
