// The fork choice (#277): where the new thread runs. A worktree of its own
// is the safe default (both threads can work at once); the same folder is
// offered with its collision warning spelled out. Short labels on the
// choices, the explanation inside the dialog (DESIGN.md voice).
import { useEffect, useRef, useState } from 'react'
import type { ForkEnvironment, ThreadId, TurnId } from '../../../../packages/koko-client/src/types.ts'
import { AlertDialog, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { RADIUS, useControls } from '../kit/controls.ts'
import { Radio } from '../kit/Radio.tsx'
import { openThread } from '../nav/history.ts'
import { problemSentence } from '../problems/sentence.ts'
import { useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { forkFromTurnSpoken } from './forkFromTurnSpoken.ts'
import { forkThread } from './store.ts'

export function ForkFromTurnDialog({ threadId, turnId, onClose }: { threadId: ThreadId; turnId: TurnId | null; onClose: () => void }) {
  const t = useTheme()
  const thread = useApp((s) => (s.open.thread?.id === threadId ? s.open.thread : s.threads.find((th) => th.id === threadId)))
  const project = useApp((s) => s.projects.find((p) => p.id === thread?.project_id))
  const group = project?.kind === 'group' || (thread?.members?.length ?? 0) > 0
  const worktreeBlocked = !project?.is_git && !group ? "This project isn't a git repository, so the fork can't get its own worktree." : null
  const [environment, setEnvironment] = useState<ForkEnvironment>(worktreeBlocked ? 'local' : 'worktree')
  const [busy, setBusy] = useState<ForkEnvironment | null>(null)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  const localDetail = thread?.worktree
    ? `Runs in this thread's worktree (${thread.worktree.branch}). Both threads write the same files, so edits can collide.`
    : 'Runs in this thread’s folder. Both threads write the same files, so edits can collide.'

  const confirm = async () => {
    if (busy) return
    setBusy(environment)
    setError(null)
    try {
      const result = await forkThread(threadId, turnId, environment)
      // Left this thread while the fork ran: do not yank the reader to it.
      if (!alive.current) return
      onClose()
      openThread(result.thread.id)
    } catch (e) {
      if (!alive.current) return
      setError(problemSentence(e, { action: 'fork this thread' }))
      setBusy(null)
    }
  }

  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && !busy) onClose() }} testId="fork-from-turn-dialog">
      <div testId="fork-from-turn-announcer" role="status" aria-live="polite" aria-label={forkFromTurnSpoken({ busy, error })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <AlertDialogHeader>
        <AlertDialogTitle>{turnId ? 'Fork from here' : 'Fork thread'}</AlertDialogTitle>
        <AlertDialogDescription>
          {turnId
            ? 'Starts a new thread with this conversation through this reply. This thread doesn’t change, and the new thread continues from there.'
            : 'Starts a new thread with this conversation through its last finished reply. This thread doesn’t change, and the new thread continues from there.'}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 16, paddingRight: 16, paddingBottom: 4 }}>
        <Choice
          testId="fork-worktree"
          label="New worktree"
          detail={worktreeBlocked ?? 'Starts from this reply’s files on its own branch. Both threads can work at once without colliding.'}
          checked={environment === 'worktree'}
          disabled={!!busy || !!worktreeBlocked}
          onSelect={() => setEnvironment('worktree')}
        />
        <Choice
          testId="fork-local"
          label="Same folder"
          detail={localDetail}
          checked={environment === 'local'}
          disabled={!!busy}
          onSelect={() => setEnvironment('local')}
        />
        {error && (
          <Label color={t.v('--color-decoration-deleted')} size={13} lineHeight={18}>
            {error}
          </Label>
        )}
      </div>
      <AlertDialogFooter>
        <Button size="lg" variant="secondary" disabled={!!busy} onClick={onClose}>
          Cancel
        </Button>
        <Button size="lg" variant="primary" testId="fork-from-turn-confirm" busy={!!busy} onClick={() => void confirm()}>
          Fork
        </Button>
      </AlertDialogFooter>
    </AlertDialog>
  )
}

/** One fork choice as a radio tile, the edit-from-here pattern. */
function Choice({ testId, label, detail, checked, disabled, onSelect }: { testId: string; label: string; detail: string; checked: boolean; disabled: boolean; onSelect: () => void }) {
  const t = useTheme()
  const c = useControls()
  return (
    <div
      testId={testId}
      role="radio"
      aria-checked={checked}
      aria-label={label}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
      onClick={disabled ? undefined : onSelect}
      onKeyDown={(e) => { if (!disabled && (e.key === 'enter' || e.key === 'space')) onSelect() }}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        paddingTop: 8,
        paddingBottom: 8,
        paddingLeft: 10,
        paddingRight: 10,
        borderRadius: RADIUS.lg,
        borderWidth: 1,
        borderColor: checked ? c.focus : c.ink(0.08),
        backgroundColor: checked ? c.optionSelected : 'rgba(0, 0, 0, 0)',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.55 : 1,
        ...(disabled ? {} : { hover: { backgroundColor: checked ? c.optionSelected : c.ink(0.04) }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } }),
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, pointerEvents: 'none' }}>
        <Label color={t.text} size={14} lineHeight={20} weight={500}>
          {label}
        </Label>
        <Label color={t.textSecondary} size={12} lineHeight={16}>
          {detail}
        </Label>
      </div>
      <Radio checked={checked} disabled={disabled} />
    </div>
  )
}
