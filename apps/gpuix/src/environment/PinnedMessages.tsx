// Pinned messages (#282) in the environment panel, beside the thread's
// notes: transcript order, one row per pin, click lands on the exact
// message. The section exists only while pins do, so an unpinned thread's
// panel is unchanged. A pin whose turn was rewound away stays listed,
// marked, and still jumps to the message as it reads now.
import { useMemo, useState } from 'react'
import { messagePinReverted } from '../../../../packages/koko-client/src/messagePins.ts'
import { rewoundTurnIds, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { MessagePin } from '../../../../packages/koko-client/src/types.ts'
import { useControls } from '../kit/controls.ts'
import { toastProblem } from '../problems/toast.ts'
import { requireThreadClient, useApp, usePaneId } from '../state.ts'
import { clockTime } from '../transcript/clock.ts'
import { requestPinJump } from '../transcript/pinJump.ts'
import { Label, useTheme } from '../ui.tsx'
import { DetailRow, DetailSection } from './detailParts.tsx'
import { closeEnvironmentPanel } from './store.ts'

export function PinnedMessages({ threadId, scope }: { threadId: string; scope: string }) {
  const paneId = usePaneId()
  const pins = useApp((s) => s.open.pins ?? [])
  const selectRewound = useMemo(() => {
    let seenBlocks: readonly Block[] | undefined
    let seenKey = ''
    let seenSet = new Set<string>()
    return (s: { open: { pins?: MessagePin[]; blocks: Block[] } }) => {
      if (!(s.open.pins?.length)) return seenSet
      const blocks = s.open.blocks
      if (blocks === seenBlocks) return seenSet
      seenBlocks = blocks
      const next = rewoundTurnIds(blocks)
      const key = next.size === 0 ? '' : [...next].join('\0')
      if (key === seenKey) return seenSet
      seenKey = key
      seenSet = next
      return next
    }
  }, [])
  const rewound = useApp(selectRewound)
  const [all, setAll] = useState(false)
  if (!pins.length) return null
  return <DetailSection id="pins" title="Pinned messages" summary={String(pins.length)} scope={scope}>
    {(all ? pins : pins.slice(0, 3)).map((pin) => <PinRow key={pin.message_id} threadId={threadId} pin={pin} reverted={messagePinReverted(pin, rewound)} onJump={() => { closeEnvironmentPanel(); requestPinJump(paneId, threadId, pin) }} />)}
    {pins.length > 3 && <DetailRow label={all ? 'Show less' : `Show ${pins.length - 3} more`} onClick={() => setAll(!all)} />}
  </DetailSection>
}

function PinRow({ threadId, pin, reverted, onJump }: { threadId: string; pin: MessagePin; reverted: boolean; onJump: () => void }) {
  const t = useTheme()
  const machineId = useApp(s => s.selectedMachineId)
  const [busy, setBusy] = useState(false)
  const c = useControls()
  const [hovered, setHovered] = useState(false)
  const showAction = hovered || busy
  const detail = `${pin.role === 'user' ? 'You' : 'Reply'} · pinned ${clockTime(pin.pinned_at)}${reverted ? ' · Reverted' : ''}`
  const unpin = async () => {
    if (busy) return
    setBusy(true)
    try {
      await requireThreadClient(threadId, machineId).call('threads.pins.set', { thread_id: threadId, message_id: pin.message_id, pinned: false })
    } catch (e) {
      toastProblem(e, { action: 'unpin this message' })
      setBusy(false)
    }
  }
  return <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, opacity: reverted ? 0.7 : 1 }}>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexBasis: 0, minWidth: 0 }}>
      <DetailRow testId={`environment-pin-${pin.message_id}`} label={pin.preview} tooltip={`${detail} · ${pin.preview}`} onClick={onJump}
        onHoverChange={setHovered}
        trailing={reverted && <Label color={t.textSecondary} size={12}>Reverted</Label>} />
    </div>
    <div testId={`environment-unpin-${pin.message_id}`} role="button" aria-label="Unpin message" tabIndex={0} aria-disabled={busy}
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      onClick={() => void unpin()}
      onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') void unpin() }}
      style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 48, height: 28, borderRadius: 6,
        cursor: 'pointer', hover: { backgroundColor: c.ghost.hover },
        focusVisible: { opacity: 1, backgroundColor: t.popover, outlineWidth: 2, outlineColor: c.focus },
        ...(!showAction && { position: 'absolute', right: 0, opacity: 0, pointerEvents: 'none' }) }}>
      <Label size={12} color={t.text} style={{ pointerEvents: 'none' }}>Unpin</Label>
    </div>
  </div>
}
