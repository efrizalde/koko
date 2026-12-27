// "Open <path> read-only?" for a link to a file outside the thread's workspace (`outsideFile.ts`). One dialog for the window.
import { useState } from 'react'
import { AlertDialog, AlertDialogClose, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { outsideChoices, useOutsideRequest, type OutsideChoice, type OutsideRequest } from './outsideFile.ts'
import { answerOutsideFileSpoken, outsideFileSpokenKey, outsideFileSpokenLine, outsideFileTitle, OUTSIDE_FILE_CHOICE_LABEL } from './outsideFileSpoken.ts'
import { useOutsideFileSpoken } from './useOutsideFileSpoken.ts'

export function OutsideFileDialog() {
  const request = useOutsideRequest()
  // The dialog keeps its words while it fades out.
  const [shown, setShown] = useState<OutsideRequest | null>(null)
  if (request && request !== shown) setShown(request)
  const current = request ?? shown
  const key = current ? outsideFileSpokenKey(current) : 0
  const spoken = useOutsideFileSpoken(key, current ? outsideFileSpokenLine(current) : '', !!request)
  const announcer = <div testId="outside-file-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  if (!current) return announcer
  const [first, second] = outsideChoices(current)
  const answer = (choice: OutsideChoice | null) => {
    answerOutsideFileSpoken(key)
    current.answer(choice)
  }
  const choose = (choice: OutsideChoice) => () => answer(choice)
  return (
    <>
      {announcer}
      <AlertDialog open={!!request} onOpenChange={(open) => { if (!open) answer(null) }} width={448} testId="outside-file">
        <AlertDialogHeader>
          <AlertDialogTitle>{outsideFileTitle(current.path)}</AlertDialogTitle>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose variant="outline" testId="outside-file-cancel">Cancel</AlertDialogClose>
          {second && <AlertDialogClose variant="outline" testId={`outside-file-${second}`} onClick={choose(second)}>{OUTSIDE_FILE_CHOICE_LABEL[second]}</AlertDialogClose>}
          <AlertDialogClose variant="primary" testId={`outside-file-${first}`} onClick={choose(first!)}>{OUTSIDE_FILE_CHOICE_LABEL[first!]}</AlertDialogClose>
        </AlertDialogFooter>
      </AlertDialog>
    </>
  )
}
