// Pin one message (#282): a quiet toggle in the message footer. At rest the
// outline pin matches Copy/Save; pinned, the filled pin takes the accent tint
// so the state reads at a glance. The daemon owns the list and broadcasts
// `message_pin_updated`, so this button only sends the intent and folds back.
import { useState } from 'react'
import { isMessagePinned } from '../../../../packages/koko-client/src/messagePins.ts'
import { MessageAction } from './MessageAction.tsx'
import { N } from '../nav/glyphs.ts'
import { toastProblem } from '../problems/toast.ts'
import { requireThreadClient, useApp } from '../state.ts'
import { A } from '../motion/actionGlyphs.ts'

export function PinAction({ threadId, messageId, testId }: { threadId: string; messageId: string; testId?: string }) {
  const pinned = useApp((s) => isMessagePinned(s.open.pins ?? [], messageId))
  // Read-only threads offer no pin: a subagent's transcript, an inbound
  // record, and a thread that moved away (its pins live on the new machine).
  const readOnly = useApp((s) => !!(s.open.thread?.subagent || s.open.thread?.inbound || s.open.thread?.moved))
  const [busy, setBusy] = useState(false)
  const toggle = async () => {
    if (busy) return
    setBusy(true)
    try {
      await requireThreadClient(threadId).call('threads.pins.set', { thread_id: threadId, message_id: messageId, pinned: !pinned })
    } catch (e) {
      toastProblem(e, { action: pinned ? 'unpin this message' : 'pin this message' })
    } finally {
      setBusy(false)
    }
  }
  if (readOnly) return null
  return (
    <MessageAction
      testId={testId}
      label={pinned ? 'Unpin message' : 'Pin message'}
      icon={pinned ? A.pinMessageFilled : A.pinMessage}
      motion="pinMessage"
      glyph={13.5}
      size="sm"
      active={pinned}
      disabled={busy}
      onClick={() => void toggle()}
    />
  )
}
