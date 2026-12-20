// Dedicated glass-native right sidebar for a Pal conversation: identity, model, quick controls,
// technical-step visibility, background tasks, saved memories, chat apps, and teammate Pals.
import { useMemo, type ReactNode } from 'react'
import type { Pal, Thread, ThreadStatus } from '../../../../packages/koko-client/src/types.ts'
import { setDock } from '../dock/store.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Switch, withAlpha } from '../kit/Switch.tsx'
import { N } from '../nav/glyphs.ts'
import { openThread } from '../nav/history.ts'
import { settingsCardStyle, useGlass } from '../platform/glass.ts'
import { useApp } from '../state.ts'
import { useChildThreads } from '../transcript/store.ts'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { PROVIDER_NAME, statusChip, type ChannelTone } from './channels/model.ts'
import { useChannels, usePalChannelsFeed } from './channels/store.ts'
import { usePalMark } from './marks.tsx'
import { PalAvatar, palStateColor } from './PalAvatar.tsx'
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

const MAX_TASKS = 8

function threadRank(status: ThreadStatus): number {
  if (status === 'awaiting-approval') return 0
  if (status === 'running') return 1
  if (status === 'failed') return 2
  return 3
}

function channelDotColor(t: ReturnType<typeof useTheme>, tone: ChannelTone): string {
  const dark = t.variant === 'dark'
  if (tone === 'success') return dark ? '#40c977' : '#16a34a'
  if (tone === 'info') return t.link
  if (tone === 'warning') return dark ? '#e6b86a' : '#c97b00'
  if (tone === 'danger') return t.red
  return ink(t, 0.34)
}

function DetailCard({ children, testId }: { children: ReactNode; testId?: string }) {
  const t = useTheme()
  const g = useGlass()
  return (
    <div
      testId={testId}
      style={{
        ...settingsCardStyle(t, g),
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
        overflow: 'hidden',
      }}
    >
      {g.on && <GlassEdge radius={12} color={g.highlight} />}
      {children}
    </div>
  )
}

export function PalDetailPane({
  pal,
  thread,
  width: _width,
}: {
  pal: Pal
  thread: Thread
  width: number
}) {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  const mark = usePalMark(pal)
  const ring = mark === 'none' ? 'idle' : mark
  const showTechnical = usePalsUi((s) => s.showTechnicalSteps)
  const allThreads = useApp((s) => s.threads)
  const parentId = pal.canonical_thread_id ?? ''
  const fetchedChildren = useChildThreads(parentId, !!parentId)
  const allChannels = useChannels((s) => s.channels)
  const allPals = usePals((s) => s.pals)
  usePalChannelsFeed()

  const name = pal.profile.name || 'Untitled Pal'
  const paused = pal.status === 'paused'
  const model = pal.profile.capabilities.model
  const modelChosen = hasExplicitPalModel(model)
  const modelText = modelChosen ? palModelLabel(model) : 'Select model'
  const memoryOn = pal.profile.capabilities.memory

  const amber = dark ? '#e6b86a' : '#c97b00'
  const positive = dark ? '#40c977' : '#16a34a'

  const stateLabel = paused
    ? 'Paused'
    : mark === 'working'
      ? 'Working'
      : mark === 'waiting'
        ? 'Needs approval'
        : mark === 'error'
          ? 'Error'
          : 'Idle'

  const stateColor = palStateColor(t, ring)
  const stateBg = mark === 'working'
    ? withAlpha(t.link, dark ? 0.16 : 0.1)
    : mark === 'waiting'
      ? withAlpha(amber, dark ? 0.18 : 0.12)
      : mark === 'error'
        ? withAlpha(t.red, dark ? 0.16 : 0.1)
        : ink(t, dark ? 0.08 : 0.055)
  const stateFg = mark === 'working'
    ? t.link
    : mark === 'waiting'
      ? amber
      : mark === 'error'
        ? t.red
        : t.textSecondary

  const childThreads = useMemo(() => {
    if (!parentId) return []
    const byId = new Map<string, Thread>()
    for (const th of fetchedChildren) byId.set(th.id, th)
    for (const th of allThreads) {
      if (th.parent_thread_id === parentId && !byId.has(th.id)) byId.set(th.id, th)
    }
    return [...byId.values()]
      .filter((th) => !!th.delegation || !th.subagent)
      .sort((a, b) => {
        const diff = threadRank(a.status) - threadRank(b.status)
        if (diff !== 0) return diff
        return (b.updated_at ?? '').localeCompare(a.updated_at ?? '')
      })
      .slice(0, MAX_TASKS)
  }, [fetchedChildren, allThreads, parentId])

  const channels = useMemo(
    () => allChannels.filter((ch) => ch.pal_id === pal.id),
    [allChannels, pal.id],
  )

  const teammates = useMemo(
    () => allPals.filter((p) => p.id !== pal.id && !p.hidden),
    [allPals, pal.id],
  )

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
      {/* Top bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          height: 40,
          paddingLeft: 16,
          paddingRight: 10,
          flexShrink: 0,
          borderBottomWidth: 1,
          borderColor: ink(t, dark ? 0.09 : 0.08),
        }}
      >
        <Label color={t.text} size={13} lineHeight={18} weight={600}>
          Pal details
        </Label>
        <IconButton
          icon={N.x}
          label="Close Pal details"
          size="sm"
          glyph={15}
          testId="pal-detail-close"
          onClick={() => setDock(thread.id, { open: false })}
        />
      </div>

      {/* Scrollable body */}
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
          paddingTop: 16,
          paddingBottom: 16,
          gap: 16,
        }}
      >
        {/* Card 1 — Identity & Quick Controls */}
        <DetailCard testId="pal-detail-identity">
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              paddingLeft: 14,
              paddingRight: 14,
              paddingTop: 14,
              paddingBottom: 14,
              gap: 12,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, minWidth: 0 }}>
              <PalAvatar pal={pal} size={44} ring={ring} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexGrow: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <Label color={t.text} size={15} lineHeight={20} weight={600} truncate style={{ flexShrink: 1 }}>
                    {name}
                  </Label>
                  <div
                    testId="pal-detail-status"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 5,
                      paddingLeft: 7,
                      paddingRight: 7,
                      paddingTop: 2,
                      paddingBottom: 2,
                      borderRadius: 999,
                      backgroundColor: stateBg,
                      flexShrink: 0,
                    }}
                  >
                    <div
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: stateColor,
                        flexShrink: 0,
                      }}
                    />
                    <Label color={stateFg} size={11} lineHeight={14} weight={500}>
                      {stateLabel}
                    </Label>
                  </div>
                </div>
                {pal.profile.description ? (
                  <Label color={t.textSecondary} size={12.5} lineHeight={17}>
                    {pal.profile.description}
                  </Label>
                ) : null}
              </div>
            </div>

            {/* Clickable Model Row */}
            <div
              role="button"
              tabIndex={0}
              testId="pal-detail-model"
              aria-label={`Model: ${modelText}. Change model`}
              onClick={() => openPalSettings(pal.id, 'model')}
              onKeyDown={(e) => {
                if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id, 'model')
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                paddingLeft: 10,
                paddingRight: 8,
                paddingTop: 8,
                paddingBottom: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: modelChosen ? ink(t, dark ? 0.08 : 0.07) : withAlpha(amber, dark ? 0.35 : 0.3),
                backgroundColor: modelChosen ? ink(t, dark ? 0.045 : 0.03) : withAlpha(amber, dark ? 0.1 : 0.06),
                cursor: 'pointer',
                hover: {
                  backgroundColor: modelChosen ? ink(t, dark ? 0.08 : 0.055) : withAlpha(amber, dark ? 0.15 : 0.1),
                },
              }}
            >
              {modelChosen && model?.provider?.kind ? (
                <ProviderMark kind={model.provider.kind} size={14} />
              ) : (
                <div
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 3.5,
                    backgroundColor: amber,
                    flexShrink: 0,
                  }}
                />
              )}
              <Label
                color={modelChosen ? t.text : amber}
                size={12.5}
                lineHeight={16}
                weight={500}
                truncate
                style={{ flexGrow: 1 }}
              >
                {modelText}
              </Label>
              <Icon source={N.chevronRight} size={13} color={ink(t, 0.42)} style={{ flexShrink: 0 }} />
            </div>

            {/* Quick actions */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Button
                variant="secondary"
                size="sm"
                icon={paused ? N.arrowRight : N.stop}
                testId="pal-detail-lifecycle"
                onClick={() => void palLifecycle(pal, paused ? 'resume' : 'pause')}
                style={{ flexGrow: 1 }}
              >
                {paused ? 'Resume' : 'Pause'}
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon={N.settings}
                testId="pal-detail-settings"
                onClick={() => openPalSettings(pal.id)}
                style={{ flexGrow: 1 }}
              >
                All settings…
              </Button>
            </div>
          </div>
        </DetailCard>

        {/* Card 2 — View & Chat Controls */}
        <DetailCard testId="pal-detail-view">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              paddingLeft: 14,
              paddingRight: 14,
              paddingTop: 12,
              paddingBottom: 12,
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={18} weight={500}>
                Show technical steps
              </Label>
              <Label color={t.textSecondary} size={12} lineHeight={16}>
                Show raw tool calls and step logs in chat
              </Label>
            </div>
            <Switch
              checked={showTechnical}
              onCheckedChange={() => togglePalTechnicalSteps()}
              aria-label="Show technical steps"
              testId="pal-detail-technical-steps"
            />
          </div>
        </DetailCard>

        {/* Card 3 — Background Tasks & Threads */}
        <DetailCard testId="pal-detail-tasks">
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              paddingLeft: 14,
              paddingRight: 14,
              paddingTop: 12,
              paddingBottom: 12,
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Label color={t.text} size={13} lineHeight={18} weight={600}>
                Background tasks
              </Label>
              {childThreads.length > 0 && (
                <div
                  style={{
                    paddingLeft: 6,
                    paddingRight: 6,
                    paddingTop: 1,
                    paddingBottom: 1,
                    borderRadius: 999,
                    backgroundColor: ink(t, dark ? 0.09 : 0.06),
                  }}
                >
                  <Label color={t.textSecondary} size={11} lineHeight={14} weight={500}>
                    {String(childThreads.length)}
                  </Label>
                </div>
              )}
            </div>

            {childThreads.length === 0 ? (
              <Label color={t.textSecondary} size={12} lineHeight={16}>
                {`Background tasks started by ${name} appear here.`}
              </Label>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {childThreads.map((th) => {
                  const dotColor =
                    th.status === 'running'
                      ? t.link
                      : th.status === 'awaiting-approval'
                        ? amber
                        : th.status === 'failed'
                          ? t.red
                          : ink(t, 0.3)
                  return (
                    <div
                      key={th.id}
                      role="button"
                      tabIndex={0}
                      testId={`pal-detail-task-${th.id}`}
                      onClick={() => openThread(th.id, (th as { machineId?: string }).machineId)}
                      onKeyDown={(e) => {
                        if (e.key === 'enter' || e.key === 'space') openThread(th.id, (th as { machineId?: string }).machineId)
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        paddingLeft: 8,
                        paddingRight: 6,
                        paddingTop: 7,
                        paddingBottom: 7,
                        borderRadius: 8,
                        cursor: 'pointer',
                        hover: { backgroundColor: t.hover },
                      }}
                    >
                      <div
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 3,
                          backgroundColor: dotColor,
                          flexShrink: 0,
                        }}
                      />
                      <ProviderMark kind={th.provider.kind} size={13} />
                      <Label color={t.text} size={12.5} lineHeight={16} truncate style={{ flexGrow: 1 }}>
                        {th.title || 'Untitled task'}
                      </Label>
                      <Icon source={N.chevronRight} size={12} color={ink(t, 0.36)} style={{ flexShrink: 0 }} />
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </DetailCard>

        {/* Card 4 — Memories & Learning */}
        <DetailCard testId="pal-detail-memory-card">
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              paddingLeft: 14,
              paddingRight: 14,
              paddingTop: 12,
              paddingBottom: 12,
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Label color={t.text} size={13} lineHeight={18} weight={600}>
                Memory
              </Label>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  paddingLeft: 7,
                  paddingRight: 7,
                  paddingTop: 1,
                  paddingBottom: 1,
                  borderRadius: 999,
                  backgroundColor: memoryOn
                    ? withAlpha(positive, dark ? 0.16 : 0.1)
                    : ink(t, dark ? 0.08 : 0.055),
                }}
              >
                <div
                  style={{
                    width: 5,
                    height: 5,
                    borderRadius: 2.5,
                    backgroundColor: memoryOn ? positive : ink(t, 0.32),
                  }}
                />
                <Label
                  color={memoryOn ? positive : t.textSecondary}
                  size={11}
                  lineHeight={14}
                  weight={500}
                >
                  {memoryOn ? 'On' : 'Off'}
                </Label>
              </div>
              <div style={{ flexGrow: 1 }} />
              <Button
                variant="ghost"
                size="sm"
                testId="pal-detail-memory-manage"
                onClick={() => openPalSettings(pal.id, 'memory')}
              >
                Manage →
              </Button>
            </div>
            <SavedMemories scope={{ kind: 'pal', pal_id: pal.id }} testId="pal-detail-memories" />
          </div>
        </DetailCard>

        {/* Card 5 — Chat Apps & Teammates */}
        <DetailCard testId="pal-detail-connections">
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              paddingLeft: 14,
              paddingRight: 14,
              paddingTop: 12,
              paddingBottom: 12,
              gap: 12,
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <Label color={t.text} size={13} lineHeight={18} weight={600}>
                  Chat apps
                </Label>
                {channels.length > 0 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    testId="pal-detail-apps-manage"
                    onClick={() => openPalSettings(pal.id, 'chat-apps')}
                  >
                    Manage
                  </Button>
                )}
              </div>

              {channels.length === 0 ? (
                <Button
                  variant="secondary"
                  size="sm"
                  block
                  icon={N.mention}
                  testId="pal-detail-connect-apps"
                  onClick={() => openPalSettings(pal.id, 'chat-apps')}
                >
                  Connect Telegram, Discord or Slack
                </Button>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {channels.map((ch) => {
                    const chip = statusChip(ch)
                    const dot = channelDotColor(t, chip.tone)
                    return (
                      <div
                        key={ch.id}
                        role="button"
                        tabIndex={0}
                        testId={`pal-detail-channel-${ch.id}`}
                        onClick={() => openPalSettings(pal.id, 'chat-apps')}
                        onKeyDown={(e) => {
                          if (e.key === 'enter' || e.key === 'space') openPalSettings(pal.id, 'chat-apps')
                        }}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          paddingLeft: 9,
                          paddingRight: 9,
                          paddingTop: 5,
                          paddingBottom: 5,
                          borderRadius: 999,
                          borderWidth: 1,
                          borderColor: ink(t, dark ? 0.1 : 0.09),
                          backgroundColor: g.on ? g.raised : ink(t, dark ? 0.05 : 0.03),
                          cursor: 'pointer',
                          hover: {
                            backgroundColor: g.on ? g.raisedHover : ink(t, dark ? 0.09 : 0.06),
                          },
                        }}
                      >
                        <div
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: 3,
                            backgroundColor: dot,
                            flexShrink: 0,
                          }}
                        />
                        <Label color={t.text} size={12} lineHeight={15} weight={500}>
                          {PROVIDER_NAME[ch.provider]}
                        </Label>
                        <Label color={t.textSecondary} size={11} lineHeight={14}>
                          {chip.label}
                        </Label>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            {teammates.length > 0 && (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  paddingTop: 12,
                  borderTopWidth: 1,
                  borderColor: ink(t, dark ? 0.08 : 0.07),
                }}
              >
                <Label color={t.text} size={13} lineHeight={18} weight={600}>
                  Teammates
                </Label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {teammates.map((mate) => (
                    <div
                      key={mate.id}
                      role="button"
                      tabIndex={0}
                      testId={`pal-detail-mate-${mate.id}`}
                      onClick={() => void openPal(mate)}
                      onKeyDown={(e) => {
                        if (e.key === 'enter' || e.key === 'space') void openPal(mate)
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        paddingLeft: 5,
                        paddingRight: 9,
                        paddingTop: 4,
                        paddingBottom: 4,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: ink(t, dark ? 0.09 : 0.08),
                        backgroundColor: g.on ? g.raised : ink(t, dark ? 0.045 : 0.025),
                        cursor: 'pointer',
                        hover: {
                          backgroundColor: g.on ? g.raisedHover : ink(t, dark ? 0.09 : 0.06),
                        },
                      }}
                    >
                      <PalAvatar pal={mate} size={18} />
                      <Label color={t.text} size={12} lineHeight={15} weight={500} truncate>
                        {mate.profile.name || 'Untitled Pal'}
                      </Label>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </DetailCard>
      </div>
    </div>
  )
}
