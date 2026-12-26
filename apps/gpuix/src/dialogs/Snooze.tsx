// "Snooze thread" (#47): the preset choices plus a custom duration or time.
// An unreadable custom value shows an error and snoozes nothing; it never
// silently reuses the last duration. Opened from the thread menus, the
// composer strip's Change time, and ⌘⇧Z on the open thread.
import { useState } from 'react'
import { isSnoozed, parseCustomSnooze, SNOOZE_PRESETS, snoozePresetLabel, wakeLabel, type SnoozeChoice } from '../../../../packages/koko-client/src/snooze.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { snoozeThread, wakeThread } from '../nav/actions.ts'
import { Dialog, useDialogClose } from '../nav/overlay.tsx'
import { toastProblem } from '../problems/toast.ts'
import { useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { snoozeSpoken, type SnoozeAction } from './snoozeSpoken.ts'

export function SnoozeDialog({ threadId, close }: { threadId: string; close: () => void }) {
  const t = useTheme()
  const exit = useDialogClose()
  const dismiss = () => (exit ? exit() : close())
  const thread = useApp((s) => s.threads.find((x) => x.id === threadId) ?? (s.open.thread?.id === threadId ? s.open.thread : null))
  const [custom, setCustom] = useState('')
  const [error, setError] = useState('')
  const [action, setAction] = useState<SnoozeAction | null>(null)
  const busy = action !== null
  if (!thread) return null
  const snoozed = isSnoozed(thread)

  const apply = async (choice: SnoozeChoice) => {
    if (busy) return
    setAction('snooze'); setError('')
    try {
      await snoozeThread(thread, choice)
      dismiss()
    } catch (e) {
      toastProblem(e, { action: 'snooze the thread', projectId: thread.project_id })
      setAction(null)
    }
  }
  const wake = async () => {
    if (busy) return
    setAction('wake'); setError('')
    try {
      await wakeThread(thread)
      dismiss()
    } catch (e) {
      toastProblem(e, { action: 'wake the thread', projectId: thread.project_id })
      setAction(null)
    }
  }
  const applyCustom = () => {
    if (busy) return
    const choice = parseCustomSnooze(custom)
    if (!choice) {
      setError('That time could not be read. Try “45m”, “2 hours”, “tomorrow 9am”, or a date and time.')
      return
    }
    void apply(choice)
  }

  return (
    <Dialog onClose={() => { if (!busy) close() }} width={400} testId="snooze-dialog">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 20 }}>
        <div role="status" aria-live="polite" aria-label={snoozeSpoken({ error, action })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
        <Label weight={600} color={t.text}>{snoozed ? 'Change snooze' : 'Snooze thread'}</Label>
        <Label color={t.textSecondary} size={13} lineHeight={18}>
          {snoozed
            ? `Snoozed ${wakeLabel(thread)}. Pick a new time, or wake it now.`
            : 'It leaves the active list and wakes then, or sooner if it needs approval, asks a question, fails, or gets a message.'}
        </Label>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {SNOOZE_PRESETS.map((preset) => (
            <Button key={preset.id} variant="ghost" size="sm" testId={`snooze-preset-${preset.id}`} disabled={busy} onClick={() => void apply(preset.choice(new Date()))}>
              {snoozePresetLabel(preset)}
            </Button>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
          <div style={{ flexGrow: 1, minWidth: 0 }}>
            <TextField
              value={custom}
              placeholder="Custom: 45m, 2 hours, tomorrow 9am…"
              label="Custom snooze time"
              testId="snooze-custom-input"
              onChange={(value) => { setCustom(value); setError('') }}
              onSubmit={applyCustom}
            />
          </div>
          <Button size="sm" testId="snooze-custom-apply" disabled={busy || !custom.trim()} onClick={applyCustom}>Snooze</Button>
        </div>
        {error && <Label color={t.textSecondary} size={12} lineHeight={16}>{error}</Label>}
        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
          {snoozed && (
            <Button variant="ghost" size="sm" testId="snooze-wake-now" disabled={busy} onClick={() => void wake()}>Wake now</Button>
          )}
          <Button variant="ghost" size="sm" disabled={busy} onClick={dismiss}>Cancel</Button>
        </div>
      </div>
    </Dialog>
  )
}
