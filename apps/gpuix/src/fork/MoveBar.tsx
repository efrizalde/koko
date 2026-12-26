// The strip that takes the composer's place on a thread that is moving to another machine or already moved (design
// §7.2): "Moving to satyamas…" while the lease is held, "This thread continues on satyamas · Open" afterwards. A move
// whose answer never came back offers "Keep here", which asks the other machine and gives the thread back.
import { Spinner } from '../kit/Spinner.tsx'
import { writeClipboardText } from '../platform/os.ts'
import { describeProblem } from '../../../../packages/koko-client/src/problems.ts'
import { useId, useSyncExternalStore } from 'react'
import { moveBanner } from '../../../../packages/koko-client/src/continueOn.ts'
import { parseThreadLink } from '../../../../packages/koko-client/src/forkMachine.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../icons.tsx'
import { openThread } from '../nav/history.ts'
import { callThread } from '../state.ts'
import { toast } from '../shell/toasts.tsx'
import { T } from '../transcript/glyphs.ts'
import { muted } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'
import { beginMoveBarKeep, endMoveBarKeep, moveBarEntry, moveBarSpoken, subscribeMoveBarKeeps } from './moveBarSpoken.ts'

export function MoveBar({ thread, machineId }: { thread: Thread; machineId?: string }) {
  const t = useTheme()
  const banner = moveBanner(thread)
  const originId = useId()
  const key = `${machineId ?? ''}\0${thread.id}`
  const entry = useSyncExternalStore(subscribeMoveBarKeeps, () => moveBarEntry(key))
  const busy = !!entry?.keep
  if (!banner) return null
  const target = banner.open ? parseThreadLink(banner.open.href) : null
  const keep = async (force: boolean) => {
    if (!beginMoveBarKeep(key, { originId, machineName: banner.machineName, force })) return
    try {
      const result = await callThread(thread.id, 'threads.move_abandon', { thread_id: thread.id, force }, machineId)
      if (result.outcome === 'completed') toast.success(`${banner.machineName} already had the thread.`, { description: 'The move is done; this thread is read-only.' })
    } catch (e) {
      const view = describeProblem(e, { action: 'finish the move', machine: banner.machineName })
      toast.problem(view.title, {
        tone: 'warning', icon: 'alert',
        description: force ? view.body : 'Try again when the machine is online, or keep this thread anyway.',
        ...(force ? {} : { action: { label: 'Keep here anyway', onClick: () => void keep(true) } }),
        secondary: { label: 'Copy', onClick: () => { void writeClipboardText(view.detail).catch(() => {}) } },
      })
    } finally { endMoveBarKeep(key, originId) }
  }
  const spoken = moveBarSpoken({ bannerText: banner.text, bannerState: banner.state, machineName: banner.machineName, uncertain: banner.uncertain, entry, originId })
  return <div testId="move-bar" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, width: '100%', minHeight: 48, padding: 8, paddingLeft: 16, borderRadius: 19.2, borderWidth: 1, borderColor: t.border, backgroundColor: t.surface }}>
    <div role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    {banner.state === 'departing' && !banner.uncertain
      ? <div aria-hidden="true" style={{ display: 'flex', flexShrink: 0 }}><Spinner size={14} /></div>
      : <Icon source={banner.uncertain ? T.alert : T.check} size={14} color={muted(t)} />}
    <Label color={t.text} size={13} truncate>{banner.text}</Label>
    <div style={{ flexGrow: 1 }} />
    {banner.uncertain && <Button variant="ghost" size="sm" testId="move-keep-here" label="Keep here" disabled={busy} onClick={() => void keep(false)}>{busy ? <><div aria-hidden="true" style={{ display: 'flex', flexShrink: 0 }}><Spinner size={12} /></div><Label color={t.textTertiary} size={12} lineHeight={16} weight={500} style={{ whiteSpace: 'nowrap', pointerEvents: 'none' }}>Keep here</Label></> : 'Keep here'}</Button>}
    {target && <Button size="sm" testId="move-open" onClick={() => openThread(target.threadId, target.machineId)}>{banner.open!.label}</Button>}
  </div>
}
