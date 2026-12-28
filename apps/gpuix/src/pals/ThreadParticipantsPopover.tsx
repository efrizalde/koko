// Compact avatar stack + popover in a regular thread header showing the primary agent and every Pal that contributed.
import { memo, useState } from 'react'
import type { ThreadPalParticipant } from '../../../../packages/koko-client/src/transcript.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import type { StateThread } from '../machines/merged.ts'
import { providerLabel } from '../sidebar/model.ts'
import { PalAvatar, PalAvatarView } from './PalAvatar.tsx'
import { openPalSettings, useMachinePals } from './store.ts'
import { requestInsertPalMention } from '../composer/store.ts'
import { Button } from '../kit/Button.tsx'
import { Menu, MenuSeparator, muted } from '../nav/overlay.tsx'
import { alpha } from '../transcript/kit.tsx'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { useControls } from '../kit/controls.ts'

const MAX_STACK = 3
const AVATAR_SIZE = 18

export const ThreadParticipantsPopover = memo(function ThreadParticipantsPopover({
  thread,
  participants,
}: {
  thread: Thread
  participants: readonly ThreadPalParticipant[]
}) {
  const t = useTheme()
  const controls = useControls()
  const [open, setOpen] = useState(false)
  const machineId = (thread as StateThread).machineId
  const hostPals = useMachinePals(machineId)
  if (!participants.length) return null

  const visible = participants.slice(0, MAX_STACK)
  const extra = participants.length - visible.length
  const itemBox = AVATAR_SIZE + 3
  const step = itemBox - 6
  const totalSlots = visible.length + (extra > 0 ? 1 : 0)
  const stackWidth = totalSlots > 0 ? (totalSlots - 1) * step + itemBox : 0
  const primaryName = providerLabel(thread.provider.kind) ?? thread.provider.kind
  const summary =
    participants.length === 1
      ? `1 Pal in this thread`
      : `${participants.length} Pals in this thread`

  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      align="end"
      minWidth={280}
      testId="thread-participants-popover"
      trigger={() => (
        <div
          testId="thread-participants-trigger"
          role="button"
          aria-label={summary}
          style={{
            display: 'flex',
            alignItems: 'center',
            height: 26,
            paddingLeft: 4,
            paddingRight: 4,
            borderRadius: 13,
            cursor: 'pointer',
            flexShrink: 0,
            pointerEvents: 'none',
            hover: { backgroundColor: t.hover },
          }}
        >
          <div style={{ position: 'relative', width: stackWidth, height: itemBox, flexShrink: 0 }}>
            {visible.map((participant, index) => {
              const live = hostPals.find((p) => p.id === participant.palId)
              const name = live?.profile.name || participant.palName || 'Pal'
              return (
                <div
                  key={participant.palId}
                  style={{
                    position: 'absolute',
                    left: index * step,
                    top: 0,
                    display: 'flex',
                    borderRadius: itemBox / 2,
                    borderWidth: 1.5,
                    borderColor: t.v('--app-frame-surface'),
                    flexShrink: 0,
                  }}
                >
                  {live ? (
                    <PalAvatar pal={live} machineId={machineId} size={AVATAR_SIZE} />
                  ) : (
                    <PalAvatarView
                      avatar={participant.palAvatar ?? null}
                      name={name}
                      seed={participant.palId}
                      hue={participant.palHue}
                      size={AVATAR_SIZE}
                    />
                  )}
                </div>
              )
            })}
            {extra > 0 && (
              <div
                testId="thread-participants-extra"
                style={{
                  position: 'absolute',
                  left: visible.length * step,
                  top: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  height: itemBox,
                  minWidth: itemBox,
                  paddingLeft: 4,
                  paddingRight: 4,
                  borderRadius: itemBox / 2,
                  backgroundColor: t.buttonSecondary,
                  borderWidth: 1.5,
                  borderColor: t.v('--app-frame-surface'),
                  flexShrink: 0,
                }}
              >
                <Label color={t.text} size={10} weight={600}>
                  {`+${extra}`}
                </Label>
              </div>
            )}
          </div>
        </div>
      )}
    >
      {/* Primary agent row */}
      <div
        testId="thread-participant-primary"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          paddingLeft: 8,
          paddingRight: 8,
          paddingTop: 6,
          paddingBottom: 6,
        }}
      >
        <ProviderMark kind={thread.provider.kind} size={16} />
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
          <Label color={t.text} size={13} lineHeight={17} weight={500} truncate>
            {primaryName}
          </Label>
          {thread.model && (
            <Label color={muted(t, 0.7)} size={11} lineHeight={14} truncate>
              {thread.model}
            </Label>
          )}
        </div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            height: 18,
            paddingLeft: 6,
            paddingRight: 6,
            borderRadius: 9,
            backgroundColor: alpha(t.text, 0.06),
            flexShrink: 0,
          }}
        >
          <Label color={muted(t, 0.8)} size={11} weight={500}>
            Primary
          </Label>
        </div>
      </div>

      <MenuSeparator />

      {/* Contributing Pals */}
      {participants.map((participant) => {
        const live = hostPals.find((p) => p.id === participant.palId)
        const name = live?.profile.name || participant.palName || 'Pal'
        const subtitle = live ? live.profile.description || 'Pal' : 'Deleted'
        return (
          <div
            key={participant.palId}
            testId={`thread-participant-pal:${participant.palId}`}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              paddingLeft: 8,
              paddingRight: 6,
              paddingTop: 6,
              paddingBottom: 6,
              minWidth: 0,
            }}
          >
            <div style={{ position: 'relative', display: 'flex', flexShrink: 0 }}>
              {live ? (
                <PalAvatar pal={live} machineId={machineId} size={22} />
              ) : (
                <PalAvatarView
                  avatar={participant.palAvatar ?? null}
                  name={name}
                  seed={participant.palId}
                  hue={participant.palHue}
                  size={22}
                />
              )}
              {participant.active && (
                <div
                  testId={`thread-participant-active:${participant.palId}`}
                  style={{
                    position: 'absolute',
                    right: -1,
                    bottom: -1,
                    width: 7,
                    height: 7,
                    borderRadius: 3.5,
                    backgroundColor: controls.accent,
                    borderWidth: 1,
                    borderColor: t.popover,
                  }}
                />
              )}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={17} weight={500} truncate>
                {name}
              </Label>
              <Label color={muted(t, live ? 0.72 : 0.55)} size={11} lineHeight={14} truncate>
                {subtitle}
              </Label>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
              <Button
                variant="ghost"
                size="sm"
                testId={`thread-participant-mention:${participant.palId}`}
                onClick={() => {
                  setOpen(false)
                  requestInsertPalMention(thread.id, { id: participant.palId, name })
                }}
              >
                Mention
              </Button>
              {live && (
                <Button
                  variant="ghost"
                  size="sm"
                  testId={`thread-participant-details:${participant.palId}`}
                  onClick={() => {
                    setOpen(false)
                    openPalSettings(live.id)
                  }}
                >
                  Details
                </Button>
              )}
            </div>
          </div>
        )
      })}
    </Menu>
  )
})
