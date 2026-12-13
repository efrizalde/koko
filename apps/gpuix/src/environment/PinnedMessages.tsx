// Pinned messages (#282) in the environment panel, beside the thread's
// notes: transcript order, one row per pin, click lands on the exact
// message. The section exists only while pins do, so an unpinned thread's
// panel is unchanged. A pin whose turn was rewound away stays listed,
// marked, and still jumps to the message as it reads now.
import { useMemo, useState } from 'react'
import { messagePinReverted } from '../../../../packages/koko-client/src/messagePins.ts'
import { rewoundTurnIds } from '../../../../packages/koko-client/src/transcript.ts'
import type { MessagePin } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { useControls } from '../kit/controls.ts'
import { N } from '../nav/glyphs.ts'
import { toastProblem } from '../problems/toast.ts'
import { requireThreadClient, useApp, usePaneId } from '../state.ts'
import { clockTime } from '../transcript/clock.ts'
import { requestPinJump } from '../transcript/pinJump.ts'
import { Label, useTheme } from '../ui.tsx'
import { muted } from '../nav/overlay.tsx'
import { load, save } from '../shell/persist.ts'
import { closeEnvironmentPanel } from './store.ts'

export function PinnedMessages({ threadId }: { threadId: string }) {
  const t = useTheme()
  const paneId = usePaneId()
  const pins = useApp((s) => s.open.pins ?? [])
  const blocks = useApp((s) => s.open.blocks)
  const [open, setOpen] = useState(() => load('koko.env.pins', true))
  const rewound = useMemo(() => rewoundTurnIds(blocks), [blocks])
  if (!pins.length) return null
  const toggle = () => { setOpen(!open); save('koko.env.pins', !open) }
  return <>
    <div style={{ height: 1, backgroundColor: t.borderLight, marginTop: 4, marginBottom: 4 }} />
    <div testId="environment-pins-toggle" tabIndex={0} aria-expanded={open} onClick={toggle} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggle() }} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 25, paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4, borderRadius: 8, hover: { backgroundColor: t.buttonSecondaryHover } }}>
      <Label color={muted(t, 0.4)} size={13} lineHeight={16}>{`Pinned · ${pins.length}`}</Label>
      <Icon source={open ? N.chevronDown : N.chevronRight} size={12} color={muted(t, 0.6)} />
    </div>
    {open && <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 2 }}>
      {pins.map((pin) => <PinRow key={pin.message_id} threadId={threadId} pin={pin} reverted={messagePinReverted(pin, rewound)} onJump={() => { closeEnvironmentPanel(); requestPinJump(paneId, threadId, pin) }} />)}
    </div>}
  </>
}

function PinRow({ threadId, pin, reverted, onJump }: { threadId: string; pin: MessagePin; reverted: boolean; onJump: () => void }) {
  const t = useTheme()
  const controls = useControls()
  const [busy, setBusy] = useState(false)
  const detail = `${pin.role === 'user' ? 'You' : 'Reply'} · pinned ${clockTime(pin.pinned_at)}${reverted ? ' · Reverted' : ''}`
  const unpin = async () => {
    if (busy) return
    setBusy(true)
    try {
      await requireThreadClient(threadId).call('threads.pins.set', { thread_id: threadId, message_id: pin.message_id, pinned: false })
    } catch (e) {
      toastProblem(e, { action: 'unpin this message' })
      setBusy(false)
    }
  }
  return (
    <div testId={`environment-pin-${pin.message_id}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 4, borderRadius: 8, opacity: reverted ? 0.65 : 1, hover: { backgroundColor: t.buttonSecondaryHover } }}>
      <div tabIndex={0} role="button" aria-label={`Jump to pinned message: ${pin.preview}`} onClick={onJump} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onJump() }} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flexGrow: 1, minWidth: 0, paddingLeft: 8, paddingTop: 6, paddingBottom: 6, cursor: 'pointer' }}>
        <div style={{ display: 'flex', paddingTop: 2, flexShrink: 0 }}>
          <Icon source={N.pinFilled} size={13.5} color={reverted ? muted(t, 0.5) : controls.iconButton.activeFg} />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flexGrow: 1 }}>
          <Label color={t.text} size={13} lineHeight={18} style={{ lineClamp: 2, textOverflow: 'ellipsis' }}>{pin.preview}</Label>
          <Label color={muted(t, 0.5)} size={12} lineHeight={16}>{detail}</Label>
        </div>
      </div>
      <div style={{ display: 'flex', paddingTop: 2, paddingRight: 2, flexShrink: 0 }}>
        {/* Quiet at rest: the row's filled pin already says pinned; this is only the way out. */}
        <IconButton testId={`environment-unpin-${pin.message_id}`} label="Unpin message" icon={N.pin} glyph={13.5} size="sm" disabled={busy} onClick={() => void unpin()} />
      </div>
    </div>
  )
}
