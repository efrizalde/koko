// The spoken label and shared busy state for one message pin
// (`messagePinSpoken.ts`): the label is empty until this announcer claims
// the current line and the fill lands, and empty in every other pane or
// list showing the same message. The label is keyed to its attempt, so a
// new line clears the old one first and a delivered line cannot speak
// again when the announcer returns.
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import { machineOfThreadId, useApp } from '../state.ts'
import {
  claimMessagePinSpoken,
  deliverMessagePinSpoken,
  forgetDeliveredMessagePinResult,
  messagePinSpokenEntry,
  messagePinSpokenId,
  registerMessagePinAnnouncer,
  releaseMessagePinSpoken,
  subscribeMessagePinSpoken,
  type MessagePinIdentity,
  type MessagePinSpokenEntry,
} from './messagePinSpoken.ts'

/** Machine, thread, and message: ids are unique per machine only. */
export function useMessagePinIdentity(threadId: string, messageId: string): MessagePinIdentity {
  const selectedMachineId = useApp((s) => s.selectedMachineId)
  return { machine: machineOfThreadId(threadId, selectedMachineId) ?? 'local', thread: threadId, message: messageId }
}

interface MessagePinLabel { attempt: number; line: string }

export function useMessagePinSpoken(identity: MessagePinIdentity, announce = true): {
  spoken: string
  entry: MessagePinSpokenEntry | null
} {
  const instance = useId()
  const id = messagePinSpokenId(identity)
  const entry = useSyncExternalStore(
    subscribeMessagePinSpoken,
    () => messagePinSpokenEntry(id),
    () => messagePinSpokenEntry(id),
  )
  const [label, setLabel] = useState<MessagePinLabel | null>(null)
  const attempt = entry?.attempt ?? null

  useEffect(
    () => announce ? registerMessagePinAnnouncer(instance, identity) : undefined,
    // Identity parts are the registration; the object is rebuilt each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [announce, id, instance],
  )

  useEffect(() => {
    if (!announce) return
    const current = messagePinSpokenEntry(id)
    if (!current) {
      setLabel(null)
      return
    }
    if (current.phase === 'result' && current.delivered && current.owner === instance) {
      const clear = setTimeout(() => forgetDeliveredMessagePinResult(id, current.attempt, instance), 600)
      return () => clearTimeout(clear)
    }
    if (claimMessagePinSpoken(id, instance) !== 'pending') return
    // Clear a previous line first: pinning again after an unpin speaks the
    // same words, and an unchanged label would not announce again.
    setLabel((previous) => (previous?.attempt === current.attempt ? previous : null))
    const timer = setTimeout(() => {
      setLabel({ attempt: current.attempt, line: current.line })
      deliverMessagePinSpoken(id, current.attempt, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The entry re-runs this when another announcer claims, releases, or
    // delivers, so a remaining announcer picks the line up.
  }, [announce, id, attempt, instance, entry])

  useEffect(() => () => {
    if (!announce) return
    const current = messagePinSpokenEntry(id)
    if (current) forgetDeliveredMessagePinResult(id, current.attempt, instance)
    releaseMessagePinSpoken(id, instance)
  }, [announce, id, instance])

  return { spoken: entry && label?.attempt === entry.attempt ? label.line : '', entry }
}
