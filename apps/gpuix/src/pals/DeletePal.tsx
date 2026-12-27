// Delete a Pal (#248 §8): a confirmation whose Cancel takes the focus, so Enter cannot delete by accident. "Keep conversations
// as chats" keeps the Pal's threads as ordinary chats (`keep_threads`); without it they go with the Pal.
import { useState } from 'react'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { AlertDialog, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { Label, useTheme } from '../ui.tsx'
import { deletePalSpoken } from './deletePalSpoken.ts'
import { closeDeletePal, deletePal, usePal, usePalsUi } from './store.ts'

export function DeletePalDialog() {
  const id = usePalsUi((s) => s.deleting)
  const pal = usePal(id)
  // The dialog keeps its words while it fades out.
  const [shown, setShown] = useState<Pal | null>(null)
  const [busy, setBusy] = useState(false)
  if (pal && pal !== shown) setShown(pal)
  const current = pal ?? shown
  if (!current) return null
  return (
    <AlertDialog open={!!id && !!pal} onOpenChange={(open) => { if (!open && !busy) closeDeletePal() }} width={448} testId="delete-pal">
      <DeletePalBody key={current.id} pal={current} onBusyChange={setBusy} />
    </AlertDialog>
  )
}

function DeletePalBody({ pal, onBusyChange }: { pal: Pal; onBusyChange: (busy: boolean) => void }) {
  const t = useTheme()
  const [keep, setKeep] = useState(true)
  const [deletingName, setDeletingName] = useState<string | null>(null)
  const busy = deletingName !== null
  const name = pal.profile.name || 'this Pal'
  const confirm = async () => {
    if (busy) return
    setDeletingName(name)
    onBusyChange(true)
    const done = await deletePal(pal, keep)
    setDeletingName(null)
    onBusyChange(false)
    if (done) closeDeletePal()
  }
  return (
    <>
      <div role="status" aria-live="polite" aria-label={deletePalSpoken(deletingName)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <AlertDialogHeader>
        <AlertDialogTitle>{`Delete “${name}”?`}</AlertDialogTitle>
        <AlertDialogDescription>
          {pal.built_in
            ? 'Its settings and memory are removed. A fresh built-in Pal returns the next time you use Pals.'
            : 'Its settings and memory are removed. This can’t be undone.'}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 8 }}>
        <Checkbox checked={keep} disabled={busy} onCheckedChange={(checked) => setKeep(checked)} aria-label="Keep conversations as chats" testId="delete-pal-keep" />
        <div onClick={() => { if (!busy) setKeep(!keep) }} style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, cursor: busy ? 'default' : 'pointer' }}>
          <Label color={t.text} size={14} lineHeight={20}>Keep conversations as chats</Label>
          <Label color={t.textSecondary} size={13} lineHeight={18}>They move to your chats instead of being deleted.</Label>
        </div>
      </div>
      <AlertDialogFooter>
        <Button variant="secondary" size="lg" autoFocus disabled={busy} testId="delete-pal-cancel" onClick={closeDeletePal}>Cancel</Button>
        <Button variant="destructive" size="lg" busy={busy} testId="delete-pal-confirm" onClick={() => void confirm()}>Delete Pal</Button>
      </AlertDialogFooter>
    </>
  )
}
