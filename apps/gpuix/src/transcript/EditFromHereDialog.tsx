// The edit-from-here choice (#252): rewinding the conversation is the safe
// default; restoring files is a destructive choice that says exactly what it
// undoes. Short labels on the choices, the explanation inside the dialog
// (DESIGN.md voice: confirmations name what happens and repeat the verb).
import { useEffect, useRef, useState } from 'react'
import { folderSharedWithRunningThread } from '../../../../packages/koko-client/src/rewind.ts'
import type { ContentPart, ThreadId, TurnId } from '../../../../packages/koko-client/src/types.ts'
import { AlertDialog, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { RADIUS, useControls } from '../kit/controls.ts'
import { Radio } from '../kit/Radio.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { editFromHere } from './editFromHere.ts'
import { editFromHereSpoken } from './editFromHereSpoken.ts'

export function EditFromHereDialog({ threadId, turnId, parts, onClose }: { threadId: ThreadId; turnId: TurnId; parts: ContentPart[]; onClose: () => void }) {
  const t = useTheme()
  const threads = useApp((s) => s.threads)
  const thread = useApp((s) => (s.open.thread?.id === threadId ? s.open.thread : s.threads.find((th) => th.id === threadId)))
  const [restoreFiles, setRestoreFiles] = useState(false)
  const [busy, setBusy] = useState<'keep' | 'revert' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const sharedFolder = !!thread && folderSharedWithRunningThread(threads, thread)
  const revertBlocked = sharedFolder ? 'Another thread is working in this folder right now, so files can\'t be restored.' : null

  const confirm = async () => {
    if (busy) return
    setBusy(restoreFiles ? 'revert' : 'keep')
    setError(null)
    try {
      await editFromHere(threadId, turnId, restoreFiles, parts)
      if (alive.current) onClose()
    } catch (e) {
      if (!alive.current) return
      setError(problemSentence(e, { action: 'rewind this thread' }))
      setBusy(null)
    }
  }

  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && !busy) onClose() }} testId="edit-from-here-dialog">
      <div testId="edit-from-here-announcer" role="status" aria-live="polite" aria-label={editFromHereSpoken({ busy, error })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <AlertDialogHeader>
        <AlertDialogTitle>Edit from here</AlertDialogTitle>
        <AlertDialogDescription>
          The conversation goes back to before this message, and the message returns to the composer for editing. Turns after it leave the conversation. Anything the agent already did outside this folder (sent messages, pushed code) can't be undone.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 16, paddingRight: 16, paddingBottom: 4 }}>
        <Choice
          testId="edit-keep-changes"
          label="Keep changes"
          detail="Rewind the conversation only. Files stay as they are now."
          checked={!restoreFiles}
          disabled={!!busy}
          onSelect={() => setRestoreFiles(false)}
        />
        <Choice
          testId="edit-revert-files"
          label="Revert"
          detail={revertBlocked ?? 'Rewind, and restore files to before this message. Later edits, including yours, are undone.'}
          checked={restoreFiles}
          disabled={!!busy || !!revertBlocked}
          onSelect={() => setRestoreFiles(true)}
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
        <Button
          size="lg"
          variant={restoreFiles ? 'destructive' : 'primary'}
          testId="edit-from-here-confirm"
          busy={!!busy}
          onClick={() => void confirm()}
        >
          {restoreFiles ? 'Revert' : 'Rewind'}
        </Button>
      </AlertDialogFooter>
    </AlertDialog>
  )
}

/** One rewind choice as a radio tile, the fork sheet's machine-tile pattern. */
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
