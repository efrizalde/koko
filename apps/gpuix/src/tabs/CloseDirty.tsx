// Closing a file tab with unsaved edits (ADE-61) asks first: Save, Don't save, or Cancel. The same dialog
// blocks leaving a draft whose save failed or conflicted (#296): the blocked navigation (`close`) runs only
// after a save lands, an explicit Overwrite, a Reload, or a discard. A failed save keeps the dialog open with
// the failure named — it never dismisses into a silent abandonment. One dialog for the window (App.tsx).
import { useState } from 'react'
import { AlertDialog, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { discardBuffer, getBuffer, overwriteBuffer, reloadBuffer, saveBuffer, useBufferState } from '../dock/fileBuffers.ts'
import { leaveNotice } from '../dock/leaveGuard.ts'
import { problemSentence } from '../problems/sentence.ts'
import { closeTab } from '../split/store.ts'
import { requestCloseDirty, useCloseDirtyRequest, type CloseDirtyRequest as Pending } from './closeDirtyRequest.ts'

const set = requestCloseDirty

export function CloseDirtyDialog() {
  const request = useCloseDirtyRequest()
  // The dialog keeps its words while it fades out.
  const [shown, setShown] = useState<Pending | null>(null)
  if (request && request !== shown) setShown(request)
  const current = request ?? shown
  const buffer = useBufferState(current?.buffer ?? null)
  const [saving, setSaving] = useState(false)
  if (!current) return null
  const close = 'close' in current ? current.close : () => closeTab(current.leafId, current.key)
  const state = buffer ?? { dirty: true, saving: false, conflict: null, gone: false, error: null }
  const notice = leaveNotice(state, current.name)
  const detail = state.error && !state.conflict && !state.gone
    ? `${problemSentence(state.error, { action: `save ${current.name}` })} Your edits are kept here.`
    : notice.detail
  const finish = () => { set(null); close() }
  const save = async () => {
    if (saving) return
    setSaving(true)
    const saved = state.conflict ? await overwriteBuffer(current.buffer) : await saveBuffer(current.buffer)
    setSaving(false)
    // Still dirty (typed during the save, or the save failed): stay, with the notice now naming the failure.
    if (saved && !getBuffer(current.buffer)?.dirty) finish()
  }
  const discard = () => {
    if (state.conflict) reloadBuffer(current.buffer)
    else discardBuffer(current.buffer)
    finish()
  }
  return (
    <AlertDialog open={!!request} onOpenChange={(open) => { if (!open && !saving) set(null) }} width={448} testId="close-dirty">
      <AlertDialogHeader>
        <AlertDialogTitle>{notice.title}</AlertDialogTitle>
        <AlertDialogDescription>{detail}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <div style={{ display: 'flex', flexGrow: 1 }}>
          <Button size="lg" variant="secondary" danger testId="close-dirty-discard" disabled={saving} onClick={discard}>{notice.discard}</Button>
        </div>
        <Button size="lg" variant="secondary" testId="close-dirty-cancel" disabled={saving} onClick={() => set(null)}>Cancel</Button>
        {/* A deleted file cannot be saved back over the checkout (#591): Reload or Cancel decide. */}
        {!state.gone && <Button size="lg" variant="primary" testId="close-dirty-save" disabled={saving} onClick={() => void save()}>{saving ? 'Saving…' : notice.primary}</Button>}
      </AlertDialogFooter>
    </AlertDialog>
  )
}
