// The strip that takes the composer's place on a thread that is moving to another machine or already moved (design
// §7.2): "Moving to satyamas…" while the lease is held, "This thread continues on satyamas · Open" afterwards. A move
// whose answer never came back offers "Keep here", which asks the other machine and gives the thread back.
import { Spinner } from '../kit/Spinner.tsx'
import { writeClipboardText } from '../platform/os.ts'
import { describeProblem } from '../../../../packages/koko-client/src/problems.ts'
import { useEffect, useState, useSyncExternalStore } from 'react'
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
import { announceMoveBarKeepResult, beginMoveBarKeep, endMoveBarKeep, mountMoveBar, moveBarAnnouncement, moveBarEntry, moveBarKey, observeMoveBarBanner, subscribeMoveBar } from './moveBarSpoken.ts'

/**
 * The one move live region, mounted by the app shell. It stays mounted
 * when every move bar unmounts, so the failure toast's force retry speaks
 * after switching away. Clearing first makes an identical later line
 * speak again.
 */
export function MoveBarAnnouncer() {
  const announcement = useSyncExternalStore(subscribeMoveBar, moveBarAnnouncement)
  const [spoken, setSpoken] = useState('')
  useEffect(() => {
    if (!announcement.text) return
    setSpoken('')
    const timer = setTimeout(() => setSpoken(announcement.text), 50)
    return () => clearTimeout(timer)
  }, [announcement.sequence, announcement.text])
  return <div testId="move-bar-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

export function MoveBar({ thread, machineId }: { thread: Thread; machineId?: string }) {
  const t = useTheme()
  const banner = moveBanner(thread)
  const operationId = thread.moved?.operation_id ?? ''
  const key = banner ? moveBarKey(machineId, thread.id, banner.machineId, operationId) : ''
  const entry = useSyncExternalStore(subscribeMoveBar, () => key ? moveBarEntry(key) : null)
  const busy = !!entry?.keep
  const bannerState = banner?.state
  const bannerUncertain = banner?.uncertain
  const bannerText = banner?.text
  useEffect(() => key ? mountMoveBar(key) : undefined, [key])
  useEffect(() => {
    if (!key || !bannerState || bannerUncertain === undefined || !bannerText) return
    observeMoveBarBanner(key, `${bannerState}\0${bannerUncertain}\0${bannerText}`, bannerText)
  }, [key, bannerState, bannerUncertain, bannerText])
  if (!banner) return null
  const target = banner.open ? parseThreadLink(banner.open.href) : null
  const keep = async (force: boolean) => {
    if (!beginMoveBarKeep(key, { machineName: banner.machineName, force })) return
    try {
      const result = await callThread(thread.id, 'threads.move_abandon', { thread_id: thread.id, operation_id: operationId || undefined, force }, machineId)
      if (result.outcome === 'completed') toast.success(`${banner.machineName} already had the thread.`, { description: 'The move is done; this thread is read-only.' })
      else announceMoveBarKeepResult(key, result.outcome, banner.machineName)
    } catch (e) {
      const view = describeProblem(e, { action: 'finish the move', machine: banner.machineName })
      toast.problem(view.title, {
        tone: 'warning', icon: 'alert',
        description: force ? view.body : 'Try again when the machine is online, or keep this thread anyway.',
        ...(force ? {} : { action: { label: 'Keep here anyway', onClick: () => void keep(true) } }),
        secondary: { label: 'Copy', onClick: () => { void writeClipboardText(view.detail).catch(() => {}) } },
      })
    } finally { endMoveBarKeep(key) }
  }
  return <div testId="move-bar" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, width: '100%', minHeight: 48, padding: 8, paddingLeft: 16, borderRadius: 19.2, borderWidth: 1, borderColor: t.border, backgroundColor: t.surface }}>
    {banner.state === 'departing' && !banner.uncertain
      ? <Spinner size={14} label={null} />
      : <Icon source={banner.uncertain ? T.alert : T.check} size={14} color={muted(t)} />}
    <Label color={t.text} size={13} truncate>{banner.text}</Label>
    <div style={{ flexGrow: 1 }} />
    {banner.uncertain && <Button variant="ghost" size="sm" testId="move-keep-here" label="Keep here" busy={busy} busyLabel={null} onClick={() => void keep(false)}>Keep here</Button>}
    {target && <Button size="sm" testId="move-open" onClick={() => openThread(target.threadId, target.machineId)}>{banner.open!.label}</Button>}
  </div>
}
