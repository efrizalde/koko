// "Thread goal" (#114): the one editor for a thread's persistent goal.
// Opened from the goal chip in the header (when a goal exists) and from the
// thread actions menu ("Set goal…" / "Edit goal…") otherwise, so there is
// exactly one visible control per surface. Saving never sends a message:
// the goal reaches the agent on the next turn, every turn, until paused or
// cleared here.
import { useEffect, useRef, useState } from 'react'
import { MAX_THREAD_GOAL_CHARS, type ThreadGoal } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { Dialog, useDialogClose } from '../nav/overlay.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { goalSpoken, type GoalAction } from './goalSpoken.ts'
import { callThread, useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'

export function GoalDialog({ threadId, machineId, close }: { threadId: string; machineId?: string; close: () => void }) {
  const t = useTheme()
  const exit = useDialogClose()
  const dismiss = () => (exit ? exit() : close())
  // Seed from the folded open state when this is the open thread, so the
  // editor opens with the current text instead of flashing empty; the
  // fetch below still answers for a thread that is not open.
  const folded = useApp((s) => (s.open.thread?.id === threadId ? s.open.goal : undefined))
  const [goal, setGoal] = useState<ThreadGoal | null | undefined>(folded)
  const [draft, setDraft] = useState(folded?.text ?? '')
  const [error, setError] = useState('')
  const [action, setAction] = useState<GoalAction | null>(null)
  const busy = action !== null
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    if (folded === undefined) {
      void callThread(threadId, 'threads.goal.get', { thread_id: threadId }, machineId)
        .then((current) => {
          if (!alive.current) return
          setGoal(current)
          setDraft(current?.text ?? '')
        })
        .catch((e) => {
          if (alive.current) setError(problemSentence(e, { action: 'load the goal' }))
        })
    }
    return () => { alive.current = false }
    // The dialog is keyed per opening; the seed is read once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const chars = [...draft.trim()].length
  const over = chars > MAX_THREAD_GOAL_CHARS
  const loaded = goal !== undefined
  const dirty = loaded && draft.trim() !== (goal?.text ?? '')

  const run = async (work: () => Promise<unknown>, verb: string, spoken: GoalAction) => {
    if (busy) return
    setAction(spoken)
    setError('')
    try {
      await work()
      if (alive.current) dismiss()
    } catch (e) {
      if (!alive.current) return
      setError(problemSentence(e, { action: verb }))
      setAction(null)
    }
  }
  const save = (paused?: boolean) =>
    run(
      () => callThread(threadId, 'threads.goal.set', {
        thread_id: threadId,
        text: draft.trim(),
        ...(paused === undefined ? {} : { paused }),
        expected_revision: goal?.revision ?? 0,
      }, machineId),
      'save the goal',
      paused === undefined ? 'save' : paused ? 'pause' : 'resume',
    )

  return (
    <Dialog onClose={() => { if (!busy) close() }} width={440} testId="goal-dialog">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 20 }}>
        <div role="status" aria-live="polite" aria-label={goalSpoken({ error, action, over, loading: !loaded })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
        <Label weight={600} color={t.text}>{goal ? 'Thread goal' : 'Set a goal'}</Label>
        <Label color={t.textSecondary} size={13} lineHeight={18}>
          {goal?.paused
            ? 'Paused: stored, but not sent to the agent until you resume it.'
            : 'Sent to the agent with every turn until you pause or clear it. Saving sends nothing now.'}
        </Label>
        <TextArea
          label="Thread goal"
          testId="goal-input"
          autoFocus
          value={draft}
          disabled={!loaded || busy}
          invalid={over}
          placeholder="What this thread exists to achieve…"
          onChange={(value) => { setDraft(value); setError('') }}
        />
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
          <Label color={over ? t.v('--color-decoration-deleted') : t.textTertiary} size={12} lineHeight={16}>
            {over ? `${chars} of ${MAX_THREAD_GOAL_CHARS} characters. Shorten it to save.` : chars ? `About ${Math.ceil(chars / 4)} token${Math.ceil(chars / 4) === 1 ? '' : 's'} each turn` : ''}
          </Label>
          <Label color={t.textTertiary} size={12} lineHeight={16}>{chars ? `${chars} / ${MAX_THREAD_GOAL_CHARS}` : ''}</Label>
        </div>
        {error && <Label color={t.v('--color-decoration-deleted')} size={13} lineHeight={18}>{error}</Label>}
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {goal && (
            <Button variant="ghost" size="sm" testId="goal-clear" disabled={busy} onClick={() => void run(
              () => callThread(threadId, 'threads.goal.clear', { thread_id: threadId, expected_revision: goal.revision }, machineId),
              'clear the goal',
              'clear',
            )}>Clear</Button>
          )}
          <div style={{ flexGrow: 1 }} />
          <Button variant="ghost" size="sm" disabled={busy} onClick={dismiss}>Cancel</Button>
          {goal && !dirty && (
            <Button variant="secondary" size="sm" testId="goal-pause" disabled={busy} onClick={() => void save(!goal.paused)}>
              {goal.paused ? 'Resume' : 'Pause'}
            </Button>
          )}
          <Button variant="primary" size="sm" testId="goal-save" busy={busy} disabled={!loaded || busy || over || !draft.trim() || (goal !== null && !dirty)} onClick={() => void save()}>
            Save goal
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
