// The strip that takes the composer's place on an archived thread: the conversation reads as it was, and Unarchive puts it
// back in its project's list. The composer returns by itself once the daemon reports the thread idle (`thread_updated`).
import { useState } from 'react'
import type { MachineId, Thread } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../icons.tsx'
import { unarchiveThread } from '../nav/actions.ts'
import { archivedBatchCount } from '../nav/archiveSearch.ts'
import { N } from '../nav/glyphs.ts'
import { toastProblem } from '../problems/toast.ts'
import { requireThreadClient } from '../state.ts'
import { muted } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'
import { archivedBarRestoreKey, archivedBarSpoken } from './archivedBarSpoken.ts'

export function ArchivedBar({ thread, machineId }: { thread: Thread; machineId?: MachineId }) {
  const t = useTheme()
  const [restoring, setRestoring] = useState<ReadonlyMap<string, string>>(new Map())
  const restoreKey = archivedBarRestoreKey(thread.id, machineId)
  const busy = restoring.has(restoreKey)
  const unarchive = async () => {
    if (busy) return
    const title = thread.title.trim() || 'this thread'
    setRestoring((prev) => new Map(prev).set(restoreKey, title))
    try {
      // A child that went with its parent is in the Archived count, so
      // restoring it alone takes one off; its siblings stay counted (#457).
      await unarchiveThread(thread.id, requireThreadClient(thread.id, machineId), undefined, archivedBatchCount(thread, 0))
    } catch (e) {
      toastProblem(e, { action: 'bring the thread back', projectId: thread.project_id })
    } finally {
      setRestoring((prev) => {
        if (!prev.has(restoreKey)) return prev
        const next = new Map(prev)
        next.delete(restoreKey)
        return next
      })
    }
  }
  return (
    <div testId="archived-bar" style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: 48, padding: 8, paddingLeft: 16, borderRadius: 19.2, borderWidth: 1, borderColor: t.border, backgroundColor: t.surface }}>
      <div testId="archived-bar-announcer" role="status" aria-live="polite" aria-label={archivedBarSpoken(restoring, restoreKey)} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Icon source={N.archive} size={14} color={muted(t)} />
      <Label color={t.text} size={13} truncate>This thread is archived</Label>
      <div style={{ flexGrow: 1 }} />
      <Button size="sm" testId="archived-bar-unarchive" busy={busy} onClick={() => void unarchive()}>Unarchive</Button>
    </div>
  )
}
