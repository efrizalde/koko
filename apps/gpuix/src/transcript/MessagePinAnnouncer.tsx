// One polite live region for a message pin result. The transcript action
// and each pinned list mount one; the shared store lets exactly one of
// them speak each line.
import { useMessagePinIdentity, useMessagePinSpoken } from './useMessagePinSpoken.ts'

export function MessagePinAnnouncer({ threadId, messageId }: { threadId: string; messageId: string }) {
  const identity = useMessagePinIdentity(threadId, messageId)
  const { spoken } = useMessagePinSpoken(identity)
  return (
    <div
      testId={`message-pin-announcer-${messageId}`}
      role="status"
      aria-live="polite"
      aria-label={spoken}
      style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
    />
  )
}
