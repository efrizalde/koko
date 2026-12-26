// The confirm dialog for deleting a space (`docs/specs/spaces.md` §7.8).
import { useRef, useState } from 'react'
import { SPACE_COPY, canDeleteSpace, deleteTarget } from '../../../../packages/koko-client/src/spaces.ts'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { getNav, setNav } from '../nav/store.ts'
import { toast } from '../shell/toasts.tsx'
import { useApp } from '../state.ts'
import { currentSpaceId, getSpaceNavigationGeneration } from './current.ts'
import { deleteSpace, useSpaces } from './store.ts'
import { deleteSpaceSpoken, shouldMoveAfterDeleteSpace } from './deleteSpaceSpoken.ts'
import { closeDeleteSpace, useSpaceUi } from './ui.ts'

export function DeleteSpace() {
  const id = useSpaceUi((s) => s.deleting)
  const spaces = useSpaces((s) => s.spaces)
  const projects = useApp((s) => s.projects)
  // The dialog keeps its words while it fades out.
  const [shown, setShown] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<{ id: string; name: string } | null>(null)
  const inFlight = useRef<string | null>(null)
  if (id && id !== shown) setShown(id)
  const space = spaces.find((candidate) => candidate.id === (id ?? shown))
  // The announcer stays mounted outside the dialog, which closes at press and leaves the
  // list on success. Idle is silent, and the result toast remains the only result line.
  const announcer = <div testId="delete-space-announcer" role="status" aria-live="polite" aria-label={deleteSpaceSpoken(deleting?.name ?? null)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  if (!space) return announcer
  // The menu disables Delete for the default space; this keeps a stale request from asking.
  if (!canDeleteSpace(space)) return announcer
  const target = deleteTarget(spaces, space.id)
  const inside = projects.filter((project) => project.space_id === space.id)
  const description =
    inside.length === 0 ? SPACE_COPY.deleteNone
    : inside.length === 1 ? SPACE_COPY.deleteOne(inside[0]!.name, target?.name ?? '')
    : SPACE_COPY.deleteMany(inside.length, target?.name ?? '')
  const confirm = async () => {
    if (inFlight.current) return
    const pinned = { id: space.id, name: space.name }
    const wasActive = currentSpaceId() === pinned.id
    const pressGeneration = getSpaceNavigationGeneration()
    inFlight.current = pinned.id
    setDeleting(pinned)
    try {
      const result = await deleteSpace(pinned.id)
      const spaceViews = { ...getNav().spaceViews }
      delete spaceViews[pinned.id]
      // Move only if the reader is still where the press left them. A switch
      // during the call already chose a space; never yank them to the target.
      const shouldMove = shouldMoveAfterDeleteSpace({
        wasActive,
        pressGeneration,
        currentGeneration: getSpaceNavigationGeneration(),
        currentSpaceId: getNav().spaceId,
        pinnedId: pinned.id,
        movedTo: result.moved_to,
      })
      setNav({ spaceViews, ...(shouldMove ? { spaceId: result.moved_to } : {}) })
      toast(SPACE_COPY.deletedToast(pinned.name))
    } catch {
      toast.error(SPACE_COPY.deleteFailure)
    } finally {
      if (inFlight.current === pinned.id) inFlight.current = null
      setDeleting((current) => current?.id === pinned.id ? null : current)
    }
  }
  return (
    <>
      {announcer}
      <AlertDialog open={!!id} onOpenChange={(open) => { if (!open) closeDeleteSpace() }} width={448} testId="delete-space">
        <AlertDialogHeader>
          <AlertDialogTitle>{SPACE_COPY.deleteTitle(space.name)}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose variant="outline" testId="delete-space-cancel">{SPACE_COPY.cancel}</AlertDialogClose>
          <AlertDialogClose variant="destructive" testId="delete-space-confirm" disabled={!!deleting} onClick={() => void confirm()}>{SPACE_COPY.deleteConfirm}</AlertDialogClose>
        </AlertDialogFooter>
      </AlertDialog>
    </>
  )
}
