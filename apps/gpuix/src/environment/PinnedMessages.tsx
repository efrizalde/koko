// Pinned messages (#282) in the environment panel, beside the thread's
// notes: transcript order, one row per pin, click lands on the exact
// message. A pin whose turn was rewound away stays listed,
// marked, and still jumps to the message as it reads now.
import { useState } from 'react'
import type { MessagePin } from '../../../../packages/koko-client/src/types.ts'
import { useControls } from '../kit/controls.ts'
import { usePaneId } from '../state.ts'
import { clockTime } from '../transcript/clock.ts'
import { MessagePinAnnouncer } from '../transcript/MessagePinAnnouncer.tsx'
import { requestPinJump } from '../transcript/pinJump.ts'
import { useThreadPins, useUnpin } from '../transcript/pins.ts'
import { Label, useTheme } from '../ui.tsx'
import { DetailRow, DetailSection, EmptyDetail } from './detailParts.tsx'
import { closeEnvironmentPanel } from './store.ts'

export function PinnedMessages({ threadId, scope }: { threadId: string; scope: string }) {
  const paneId = usePaneId()
  const { pins, reverted } = useThreadPins()
  const [all, setAll] = useState(false)
  // Announcers outlive their row: unpinning the last message replaces the
  // list with the empty line, and the result still has to speak.
  const [retained, setRetained] = useState<{ threadId: string; messageId: string }[]>([])
  const retain = (messageId: string) => setRetained((current) =>
    [...current.filter((item) => item.threadId !== threadId || item.messageId !== messageId), { threadId, messageId }].slice(-8))
  const announcing = [...new Set([
    ...pins.map((pin) => pin.message_id),
    ...retained.filter((item) => item.threadId === threadId).map((item) => item.messageId),
  ])]
  const announcers = announcing.map((messageId) => <MessagePinAnnouncer key={messageId} threadId={threadId} messageId={messageId} />)
  if (!pins.length) return <>{announcers}<EmptyDetail id="pinned" message="No pinned messages" /></>
  return <DetailSection id="pins" title="Pinned messages" summary={String(pins.length)} scope={scope}>
    {announcers}
    {(all ? pins : pins.slice(0, 3)).map((pin) => <PinRow key={pin.message_id} threadId={threadId} pin={pin} reverted={reverted(pin)} onUnpinStart={() => retain(pin.message_id)} onJump={() => { closeEnvironmentPanel(); requestPinJump(paneId, threadId, pin) }} />)}
    {pins.length > 3 && <DetailRow label={all ? 'Show less' : `Show ${pins.length - 3} more`} onClick={() => setAll(!all)} />}
  </DetailSection>
}

function PinRow({ threadId, pin, reverted, onJump, onUnpinStart }: { threadId: string; pin: MessagePin; reverted: boolean; onJump: () => void; onUnpinStart: () => void }) {
  const t = useTheme()
  const { busy, unpin } = useUnpin(threadId, pin.message_id)
  const c = useControls()
  const [hovered, setHovered] = useState(false)
  const showAction = hovered || busy
  const detail = `${pin.role === 'user' ? 'You' : 'Reply'} · pinned ${clockTime(pin.pinned_at)}${reverted ? ' · Reverted' : ''}`
  return <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, opacity: reverted ? 0.7 : 1 }}>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0 }}>
      <DetailRow testId={`environment-pin-${pin.message_id}`} label={pin.preview} tooltip={`${detail} · ${pin.preview}`} onClick={onJump}
        onHoverChange={setHovered}
        trailing={reverted && <Label color={t.textSecondary} size={12}>Reverted</Label>} />
    </div>
    <div testId={`environment-unpin-${pin.message_id}`} role="button" aria-label="Unpin message" tabIndex={0} aria-disabled={busy}
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      onClick={() => { onUnpinStart(); void unpin() }}
      onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') { onUnpinStart(); void unpin() } }}
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 48, height: 28, borderRadius: 6,
        cursor: 'pointer', hover: { backgroundColor: c.ghost.hover },
        focusVisible: { opacity: 1, backgroundColor: t.popover, outlineWidth: 2, outlineColor: c.focus },
        ...(!showAction && { position: 'absolute', right: 0, opacity: 0, pointerEvents: 'none' }) }}>
      <Label size={12} color={t.text} style={{ pointerEvents: 'none' }}>Unpin</Label>
    </div>
  </div>
}
