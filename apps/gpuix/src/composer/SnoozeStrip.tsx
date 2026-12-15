// The snoozed thread's composer strip (#47): a countdown stating that
// sending cancels the reminder, with Return now and Change time. It ticks
// once a minute while shown; the daemon wakes the thread on send, so the
// strip clears itself through the live thread update.
import { useEffect, useState } from 'react'
import { isSnoozed, wakeCountdown, wakeLabel } from '../../../../packages/koko-client/src/snooze.ts'
import { Button } from '../kit/Button.tsx'
import { showDialog } from '../dialogs/store.ts'
import { Icon } from '../icons.tsx'
import { wakeThread } from '../nav/actions.ts'
import { N } from '../nav/glyphs.ts'
import { toastProblem } from '../problems/toast.ts'
import type { StateThread } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { TrayFrame } from './Tray.tsx'

export function SnoozeStrip({ thread }: { thread: StateThread }) {
  const t = useTheme()
  const [now, setNow] = useState(() => Date.now())
  const snoozed = isSnoozed(thread, now)
  useEffect(() => {
    if (!snoozed) return
    const tick = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(tick)
  }, [snoozed, thread.snoozed_until])
  if (!snoozed) return null
  const text = thread.snoozed_indefinitely
    ? 'Snoozed indefinitely. Sending cancels the snooze.'
    : `Snoozed ${wakeLabel(thread, new Date(now))} (${wakeCountdown(thread, now)}). Sending cancels the reminder.`
  return (
    <TrayFrame testId="snooze-strip">
      <div role="status" aria-live="polite" aria-label={text} style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0, minHeight: 32, paddingLeft: 4, paddingRight: 2 }}>
        <Icon source={N.moon} size={14} color={t.textSecondary} />
        <Label color={t.textSecondary} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0, flexGrow: 1 }}>{text}</Label>
        <Button variant="ghost" size="sm" testId="snooze-return-now" onClick={() => void wakeThread(thread).catch((e) => toastProblem(e, { action: 'wake the thread', projectId: thread.project_id }))}>Return now</Button>
        <Button variant="ghost" size="sm" testId="snooze-change-time" onClick={() => showDialog({ kind: 'snooze', threadId: thread.id })}>Change time</Button>
      </div>
    </TrayFrame>
  )
}
