import { setWindowCloseHandler } from '@gpuix/native/host'
import { problemSentence } from '../problems/sentence.ts'
import { useGpuixRequired } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { Dialog } from '../nav/overlay.tsx'
import { errorText } from '../nav/actions.ts'
import { callThread, flushTranscriptCache, getState, type StateThread } from '../state.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { useThreadPalAvatar } from '../pals/threadAvatar.tsx'
import { load, save, flushBeforeClose } from './persist.ts'
import { closeFocusedTab } from '../dock/store.ts'
import { commandChord, parseChord, sameChord } from '../nav/keybindings.ts'
import { closeActiveNoteTab } from '../notes/store.ts'
import { closeRequestSource } from '../tabs/closeKey.ts'
import { dirtyBufferKeys, getBuffer, overwriteBuffer, saveBuffer } from '../dock/fileBuffers.ts'
import { bulkSavePrimary } from '../dock/leaveGuard.ts'
import { flushAutosaves } from '../dock/autosave.ts'
import { lapseArmedSwitchesOnWindowClose } from '../composer/store.ts'
import { closeGuardSpoken } from './closeGuardSpoken.ts'
import { createCloseGuardClaim } from './closeGuardClaim.ts'

/** The one spoken source for the guard: mounts empty and fills after a
 *  beat, clearing before each new line, so the opening question and a
 *  repeat failure land as changes. Answering claims the guard and clears
 *  the line, so a pointer exit or a terminal answer before it fills
 *  never speaks the question after the person has answered. */
function CloseGuardAnnouncer({ line }: { line: string }) {
  const [label, setLabel] = useState('')
  useEffect(() => {
    setLabel('')
    const timer = setTimeout(() => setLabel(line), 50)
    return () => clearTimeout(timer)
  }, [line])
  return <div testId="close-guard-announcer" role="status" aria-live="polite" aria-label={label} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

/** Threads still working or waiting, when the reader wants to be asked about them before the window closes. */
function busyThreads(): Thread[] | null {
  const busy = getState().threads.filter((t) => t.status === 'running' || t.status === 'awaiting-approval')
  return load('koko.askBeforeClose', true) && busy.length ? busy : null
}

export function CloseGuard() {
  const palAvatar = useThreadPalAvatar()
  const renderer = useGpuixRequired()
  const theme = useTheme()
  const [pending, setPending] = useState<Thread[] | null>(null)
  // File tabs with unsaved edits (ADE-61), asked about before the working threads.
  const [unsaved, setUnsaved] = useState<string[] | null>(null)
  const [stopping, setStopping] = useState(false)
  const [askAgain, setAskAgain] = useState(true)
  const [error, setError] = useState('')
  const [answered, setAnswered] = useState(false)
  const resolve = useRef<((allow: boolean) => void) | null>(null)
  // Synchronous claim: disabled state alone lets a same-tick second press,
  // a cancel beside the press, or a second terminal answer run before a
  // rerender. The first answer wins and silences the announcer.
  const [claim] = useState(createCloseGuardClaim)
  const claimAnswer = () => {
    if (!claim.answer()) return false
    setAnswered(true)
    return true
  }
  // A files answer hands over to the threads question: release that phase
  // claim once the threads dialog is the one on screen.
  useEffect(() => {
    if (!pending || claim.finished) return
    claim.nextPhase()
    setAnswered(false)
  }, [claim, pending])
  useEffect(() => {
    if (!renderer.setCloseGuard || !renderer.resolveCloseRequest) return
    const off = setWindowCloseHandler(renderer, () => {
      // ⌘W closes the active document tab (or active Notes tab), never the thread; on the chat tab or Notes gallery the window closes as before (ADE-54).
      // Only while Close tab still names ⌘W (#35): a moved or unassigned
      // binding leaves ⌘W to the window, as the menu item says.
      const closeTabChord = commandChord('close-tab')
      if (closeRequestSource() !== 'pointer' && closeTabChord && sameChord(closeTabChord, parseChord('mod+w')!) && (closeActiveNoteTab() || closeFocusedTab())) return false
      // Pending autosaves flush first (#336): only buffers that still could not save (conflicted, refused) ask.
      return flushAutosaves(undefined, false).then(async () => {
        const dirty = dirtyBufferKeys()
        // Transcripts written behind are saved first, so the next launch draws them at once.
        if (!dirty.length && !busyThreads()) {
          await Promise.allSettled([flushBeforeClose(), lapseArmedSwitchesOnWindowClose()])
          return flushTranscriptCache().then(() => true, () => true)
        }
        claim.reset(); setAnswered(false); setStopping(false)
        setUnsaved(dirty.length ? dirty : null); setPending(dirty.length ? null : busyThreads()); setAskAgain(true); setError('')
        return new Promise<boolean>((done) => { resolve.current = done })
      })
    })
    // Screenshot fixture (visual/screens/shell.gpuix.ts): raise the guard over the first two seeded threads.
    if (process.env.KOKO_PREVIEW_CLOSE_GUARD) {
      setTimeout(() => {
        const busy = getState().threads.filter((t) => ['Visual worktree', 'Dock visual review'].includes(t.title)).map((t) => ({ ...t, status: 'running' as const }))
        if (busy.length) setPending(busy)
      }, 1200)
    }
    // Workspace remounts on environment changes; a pending native request must
    // never close a different environment's window.
    return () => { resolve.current?.(false); resolve.current = null; off() }
  }, [claim, renderer])
  const finish = (allow: boolean) => {
    if (!claim.finish()) return
    setAnswered(true)
    if (allow) save('koko.askBeforeClose', askAgain)
    const done = resolve.current
    resolve.current = null
    // An allowed decision removes the native window immediately; do not queue
    // a React commit against a renderer whose window has gone.
    if (!allow) { setPending(null); setUnsaved(null); done?.(false); return }
    void Promise.allSettled([flushBeforeClose(), flushTranscriptCache(), lapseArmedSwitchesOnWindowClose()]).then(() => done?.(true))
  }
  // The unsaved files are settled: go on to the working threads, or close.
  const afterFiles = () => {
    if (!claimAnswer()) return
    const busy = busyThreads()
    if (!busy) { finish(true); return }
    setUnsaved(null); setPending(busy); setError('')
  }
  if (unsaved) {
    const names = unsaved.map((key) => getBuffer(key)?.path.split('/').pop() ?? '').filter(Boolean)
    // What the primary button will do, decided from the buffers as shown (#296): a file that
    // changed on disk is written only by the explicit Overwrite the button names, a deleted
    // file is never saved back, and the rest save plainly. A conflict that lands while the
    // dialog is open is not in this plan, so its save fails and the dialog re-renders naming
    // Overwrite instead of overwriting under a button that said Save.
    const plan = unsaved.map((key) => {
      const buffer = getBuffer(key)
      return { key, name: buffer?.path.split('/').pop() ?? '', action: buffer?.gone ? 'gone' as const : buffer?.conflict ? 'overwrite' as const : 'save' as const }
    })
    const primary = bulkSavePrimary(plan.map(({ action }) => ({ conflict: action === 'overwrite' ? {} : null, gone: action === 'gone' })))
    const changed = plan.filter(({ action }) => action === 'overwrite').map(({ name }) => name).filter(Boolean)
    const deleted = plan.filter(({ action }) => action === 'gone').map(({ name }) => name).filter(Boolean)
    const title = names.length === 1 ? `Save changes to ${names[0]}?` : `Save changes to ${names.length} files?`
    const body = `${names.length > 1 ? `${names.slice(0, 4).join(', ')}${names.length > 4 ? ` and ${names.length - 4} more` : ''}. ` : ''}${changed.length ? `${changed.join(', ')} changed on disk; overwriting replaces ${changed.length === 1 ? 'it' : 'them'} with your edits. ` : ''}${deleted.length ? `${deleted.join(', ')} ${deleted.length === 1 ? 'was' : 'were'} deleted on disk; ${deleted.length === 1 ? 'its' : 'their'} edits cannot be saved. ` : ''}Your edits are lost if you close without saving.`
    const saveAll = async () => {
      if (!claim.begin()) return
      setStopping(true); setError('')
      const saved = await Promise.all(plan.map(({ key, action }) => action === 'gone' ? Promise.resolve(false) : action === 'overwrite' ? overwriteBuffer(key) : saveBuffer(key)))
      if (!resolve.current) { claim.end(); return }
      claim.end()
      setStopping(false)
      const remaining = unsaved.filter((key) => getBuffer(key)?.dirty)
      if (!remaining.length && !dirtyBufferKeys().length) afterFiles()
      else {
        // Settled files leave the dialog; what stays keeps its offer (Overwrite / Reload in
        // its tab, Don't save here) instead of a Save that could never land.
        setUnsaved(remaining.length ? remaining : unsaved)
        const failed = plan.filter(({ key, action }, i) => action !== 'gone' && (!saved[i] || getBuffer(key)?.dirty)).map(({ name }) => name).filter(Boolean)
        setError(failed.length ? `Failed to save ${failed.join(', ')}. Your edits are kept; save again, or close without saving.` : '')
      }
    }
    return <Dialog testId="close-guard-files" width={448} canClose={() => claim.canAct()} onLeaving={() => { claimAnswer() }} onClose={() => { if (claim.canAct() || claim.answered) finish(false) }}>
      <CloseGuardAnnouncer line={answered ? '' : closeGuardSpoken({ title, body, busy: stopping ? 'Saving your changes.' : null, error })} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 16, paddingRight: 16, paddingTop: 16, paddingBottom: 8 }}>
        <Label color={theme.text} size={18} weight={600} lineHeight={22}>{title}</Label>
        <Label color={theme.textSecondary} size={14} lineHeight={19}>{body}</Label>
      </div>
      {error && <div style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}><Label color={theme.red} size={12}>{error}</Label></div>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>
        <Button size="lg" variant="secondary" danger testId="close-guard-files-discard" disabled={stopping || answered} onClick={() => { if (claim.canAct()) afterFiles() }}>Don't save</Button>
        <div style={{ flexGrow: 1 }} />
        <Button size="lg" variant="secondary" testId="close-guard-files-cancel" disabled={stopping || answered} onClick={() => { if (claim.canAct()) finish(false) }}>Cancel</Button>
        {primary && <Button size="lg" variant="primary" testId="close-guard-files-save" disabled={stopping || answered} onClick={() => void saveAll()}>{stopping ? 'Saving…' : primary}</Button>}
      </div>
    </Dialog>
  }
  if (!pending) return null
  const cancel = () => { if (claim.canAct()) finish(false) }
  const dismiss = () => { if (claim.canAct() || claim.answered) finish(false) }
  const stop = async () => {
    if (!claim.begin()) return
    setStopping(true); setError('')
    // The list holds other machines' threads too: each is stopped on the machine that runs it.
    const results = await Promise.allSettled(pending.map((thread) => callThread(thread.id, 'threads.interrupt', { thread_id: thread.id }, (thread as StateThread).machineId)))
    if (!resolve.current) { claim.end(); return }
    const failed = results.find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') { claim.end(); setStopping(false); setError(problemSentence(failed.reason, { action: 'stop every thread' })) }
    else finish(true)
  }
  const waiting = pending.filter((thread) => thread.status === 'awaiting-approval').length
  const title = waiting === pending.length
    ? `${pending.length} ${pending.length === 1 ? 'thread is' : 'threads are'} waiting for your approval`
    : `${pending.length} ${pending.length === 1 ? 'thread is' : 'threads are'} still working`
  const body = `Agents keep working after the window closes. Open Koko again to see what they did.${waiting ? ' Threads waiting for approval stay paused until you answer.' : ''}`
  return <Dialog testId="close-guard" width={448} canClose={() => claim.canAct()} onLeaving={() => { claimAnswer() }} onClose={dismiss}>
    <CloseGuardAnnouncer line={answered ? '' : closeGuardSpoken({ title, body, busy: stopping ? `Stopping ${pending.length} ${pending.length === 1 ? 'thread' : 'threads'}.` : null, error })} />
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 16, paddingRight: 16, paddingTop: 16, paddingBottom: 8 }}>
      <Label color={theme.text} size={18} weight={600} lineHeight={22}>{title}</Label>
      <Label color={theme.textSecondary} size={14} lineHeight={19}>{body}</Label>
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 12 }}>
      {pending.slice(0, 4).map((thread) => <div key={thread.id} style={{ display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6 }}>{palAvatar(thread.id, 16) ?? <ProviderMark kind={thread.provider.kind} size={16} />}<Label color={theme.text} size={14} lineHeight={21} truncate style={{ flexGrow: 1 }}>{thread.title || 'Untitled'}</Label><Label color={theme.textSecondary} size={13}>{thread.status === 'awaiting-approval' ? 'Waiting for approval' : 'Working'}</Label></div>)}
      {pending.length > 4 && <div style={{ paddingLeft: 10, paddingTop: 4, paddingBottom: 4 }}><Label color={theme.textSecondary} size={12}>{`and ${pending.length - 4} more`}</Label></div>}
    </div>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 16, paddingBottom: 4 }}>
      <Checkbox testId="close-guard-remember" aria-label="Ask again next time" checked={askAgain} onCheckedChange={(next) => { if (claim.canAct()) setAskAgain(next) }} disabled={stopping || answered} />
      <div onClick={() => { if (claim.canAct()) setAskAgain(!askAgain) }} style={{ display: 'flex', cursor: stopping || answered ? 'default' : 'pointer' }}><Label color={theme.textSecondary} size={14} lineHeight={20}>Ask again next time</Label></div>
    </div>
    {error && <div style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}><Label color={theme.red} size={12}>{error}</Label></div>}
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>
      <Button size="lg" variant="secondary" danger testId="close-guard-stop" disabled={stopping || answered} onClick={() => void stop()}>{stopping ? 'Stopping…' : 'Stop threads and close'}</Button>
      <div style={{ flexGrow: 1 }} />
      <Button size="lg" variant="secondary" testId="close-guard-cancel" disabled={stopping || answered} onClick={cancel}>Cancel</Button>
      <Button size="lg" variant="primary" testId="close-guard-close" disabled={stopping || answered} onClick={() => { if (claim.canAct()) finish(true) }}>Close window</Button>
    </div>
  </Dialog>
}
