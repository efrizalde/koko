// Pin one message (#282): a quiet toggle in the message footer. At rest the
// outline pin matches Copy/Save; pinned, the filled pin takes the accent tint
// so the state reads at a glance. The daemon owns the list and broadcasts
// `message_pin_updated`, so this button only sends the intent and folds back.
// Busy and landed results speak through the shared announcer beside it;
// failure keeps its problem toast.
import { isMessagePinned } from '../../../../packages/koko-client/src/messagePins.ts'
import { MessageAction } from './MessageAction.tsx'
import { MessagePinAnnouncer } from './MessagePinAnnouncer.tsx'
import { forgetMessagePinBusy, offerMessagePinBusy, offerMessagePinResult } from './messagePinSpoken.ts'
import { useMessagePinIdentity, useMessagePinSpoken } from './useMessagePinSpoken.ts'
import { toastProblem } from '../problems/toast.ts'
import { requireThreadClient, useApp } from '../state.ts'
import { A } from '../motion/actionGlyphs.ts'

export function PinAction({ threadId, messageId, testId }: { threadId: string; messageId: string; testId?: string }) {
  const pinned = useApp((s) => isMessagePinned(s.open.pins ?? [], messageId))
  const selectedMachineId = useApp((s) => s.selectedMachineId)
  // Read-only threads offer no pin: a subagent's transcript, an inbound
  // record, and a thread that moved away (its pins live on the new machine).
  // The announcer stays mounted so a press that settles as the thread
  // becomes read-only still speaks its result.
  const readOnly = useApp((s) => !!(s.open.thread?.subagent || s.open.thread?.inbound || s.open.thread?.moved))
  const identity = useMessagePinIdentity(threadId, messageId)
  const { entry } = useMessagePinSpoken(identity, false)
  const busy = entry?.phase === 'busy'
  const toggle = async () => {
    const target = !pinned
    const attempt = offerMessagePinBusy(identity, target)
    if (attempt === null) return
    try {
      await requireThreadClient(threadId, selectedMachineId).call('threads.pins.set', { thread_id: threadId, message_id: messageId, pinned: target })
      offerMessagePinResult(identity, attempt)
    } catch (e) {
      forgetMessagePinBusy(identity, attempt)
      toastProblem(e, { action: pinned ? 'unpin this message' : 'pin this message' })
    }
  }
  return (
    <>
      <MessagePinAnnouncer threadId={threadId} messageId={messageId} />
      {!readOnly && (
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
      )}
    </>
  )
}
