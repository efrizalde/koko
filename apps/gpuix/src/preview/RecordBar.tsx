import { browserOwner } from './identity.ts'
// Recording controls for the Browser tab: a compact Record button in the
// chrome (red dot and elapsed time while recording, so the state is
// unmistakable at rest), its settings in the More menu, and a strip under
// the chrome that carries the result: attached, saved, or failed with its
// next step. Colour means state here: red is recording, nothing else is.
import { useEffect, useState } from 'react'
import { useGpuix } from '@gpuix/react'
import { fadeTo } from '../shell/motion.ts'
import { glyph, Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { MenuItem, MenuLabel, MenuSeparator, Tip } from '../nav/overlay.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Button } from '../kit/Button.tsx'
import { ink, Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { resolveAction } from '../problems/actions.ts'
import { getState } from '../state.ts'
import { formatBytes, formatDuration } from './recordTimeline.ts'
import { dismissRecording, recordState, retryExport, saveRecordingCopy, setRecordSettings, startRecording, stopRecording, useRecording } from './recorder.ts'
import { claimRecordSpoken, nextSavedCopyAttempt, recordSpoken, runSavedCopy, savedCopySignature } from './recordSpoken.ts'
import { toastProblem } from '../problems/toast.ts'
import { A } from '../motion/actionGlyphs.ts'

const recordIcon = glyph('record')

function useElapsed(startedAt: number, active: boolean): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [active, startedAt])
  return active ? Math.max(0, now - startedAt) : 0
}

function RecordDot({ size = 8 }: { size?: number }) {
  const t = useTheme()
  const [dim, setDim] = useState(false)
  useEffect(() => {
    if (REDUCED_MOTION) return
    const timer = setInterval(() => setDim(value => !value), 800)
    return () => clearInterval(timer)
  }, [])
  const fade = fadeTo(dim ? 0.35 : 1)
  return <div paintTransform={fade.paintTransform} style={{ ...fade.style, width: size, height: size, borderRadius: size / 2, backgroundColor: t.red, flexShrink: 0 }} />
}

/** The chrome's Record control: icon-only at rest, dot + time while recording. */
export function RecordButton({ threadId }: { threadId: string }) {
  const t = useTheme(), s = useRecording(threadId)
  const elapsed = useElapsed(s.startedAt, s.phase === 'recording')
  if (s.phase === 'recording') {
    return <Tip label="Stop recording"><div testId="preview-record-stop" role="button" tabIndex={0} aria-label="Stop recording"
      onClick={() => void stopRecording(threadId)} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') void stopRecording(threadId) }}
      style={{ display: 'flex', alignItems: 'center', gap: 6, height: 28, paddingLeft: 8, paddingRight: 8, borderRadius: 8, cursor: 'pointer', backgroundColor: t.buttonSecondary, hover: { backgroundColor: t.hover } }}>
      <RecordDot />
      <Label color={t.text} size={12} style={{ fontVariantNumeric: 'tabular-nums' } as never}>{formatDuration(elapsed)}</Label>
      <Icon source={N.x} size={12} color={t.textSecondary} />
    </div></Tip>
  }
  if (s.phase === 'exporting') {
    return <Tip label="Making the video"><div style={{ display: 'flex', alignItems: 'center', height: 28, paddingLeft: 6, paddingRight: 6 }}><Label color={t.textSecondary} size={12}>Exporting…</Label></div></Tip>
  }
  return <IconButton testId="preview-record" icon={recordIcon} motion="recordPreview" size="md" label="Record this tab" onClick={() => startRecording(threadId)} />
}

/** Recording settings for the chrome's More menu. */
export function RecordMenuItems({ threadId }: { threadId: string }) {
  const s = useRecording(threadId), settings = s.settings
  const set = (patch: Partial<typeof settings>) => setRecordSettings(threadId, { ...settings, ...patch })
  const disabled = s.phase === 'recording' || s.phase === 'exporting'
  return <>
    <MenuLabel>Recording</MenuLabel>
    {([10, 15, 30] as const).map(fps => <MenuItem key={fps} id={`record-fps-${fps}`} testId={`preview-record-fps-${fps}`} label={`${fps} frames per second`} checked={settings.fps === fps} disabled={disabled} onSelect={() => set({ fps })} />)}
    <MenuItem id="record-cursor" testId="preview-record-cursor" label="Drawn cursor" checked={settings.cursor} disabled={disabled} onSelect={() => set({ cursor: !settings.cursor })} />
    <MenuItem id="record-rings" testId="preview-record-rings" label="Click rings" checked={settings.rings} disabled={disabled} onSelect={() => set({ rings: !settings.rings })} />
    <MenuItem id="record-keys" testId="preview-record-keys" label="Key presses" checked={settings.keys} disabled={disabled} onSelect={() => set({ keys: !settings.keys })} />
    <MenuSeparator />
  </>
}

/** The strip under the chrome while a recording runs or waits on its person. */
export function RecordStrip({ threadId }: { threadId: string }) {
  const t = useTheme(), s = useRecording(threadId)
  const elapsed = useElapsed(s.startedAt, s.phase === 'recording')
  const { renderer } = useGpuix()
  const [savedCopy, setSavedCopy] = useState<{ threadId: string, resultPath: string, target: string, attempt: number } | null>(null)
  const saved = savedCopy?.threadId === threadId && savedCopy.resultPath === s.result?.path ? savedCopy.target : null
  const [spoken, setSpoken] = useState<{ threadId: string, line: string }>({ threadId, line: '' })
  const line = recordSpoken(s, saved)
  const signature = saved && savedCopy ? savedCopySignature(s.revision, saved, savedCopy.attempt) : `${s.revision}:`
  useEffect(() => {
    if (!claimRecordSpoken(threadId, signature)) {
      setSpoken(current => current.threadId === threadId ? { threadId, line: '' } : current)
      return
    }
    // Clear first, so a repeated identical line is a live-region change.
    setSpoken({ threadId, line: '' })
    const timer = setTimeout(() => setSpoken({ threadId, line }), 50)
    return () => clearTimeout(timer)
  }, [threadId, signature, line])
  const announcer = <div testId="preview-record-announcer" role="status" aria-live="polite" aria-label={spoken.threadId === threadId ? spoken.line : ''} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  if (s.phase === 'idle') return announcer
  const owner = browserOwner(threadId)
  const projectId = getState().threads.find(thread => thread.id === owner)?.project_id ?? ''
  const saveCopy = () => runSavedCopy(async () => {
    const resultPath = s.result?.path
    if (!resultPath) return
    if (!renderer?.promptForPaths) throw new Error('The folder picker is not available.')
    const folders = await renderer.promptForPaths({ directories: true, files: false, prompt: 'Save recording' })
    const folder = folders?.[0]
    if (!folder || recordState(threadId).result?.path !== resultPath) return
    const target = saveRecordingCopy(threadId, folder)
    if (!target) throw new Error('The recording is no longer available to copy.')
    setSavedCopy({ threadId, resultPath, target, attempt: nextSavedCopyAttempt() })
  }, error => toastProblem(error, { action: 'save a copy of the recording', projectId, retry: () => void saveCopy() }))
  const install = s.needsFfmpeg ? resolveAction({ id: 'install_tool', label: 'Install ffmpeg', params: { tool: 'ffmpeg' } }, { projectId, retry: () => void retryExport(threadId) }, 'preview-record-install') : null
  return <>{announcer}<div testId="preview-record-strip" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 36, flexShrink: 0, paddingLeft: 10, paddingRight: 8, paddingTop: 4, paddingBottom: 4, borderBottomWidth: 1, borderColor: t.surfaceDivider, backgroundColor: t.buttonSecondary }}>
    {s.phase === 'recording' && <>
      <RecordDot />
      <Label color={ink(t, 0.9)} size={12} style={{ fontVariantNumeric: 'tabular-nums' } as never}>{`Recording ${formatDuration(elapsed)}`}</Label>
      <Label color={t.textSecondary} size={12} truncate>Only this tab is captured. Keys in password fields stay hidden.</Label>
      <div style={{ flexGrow: 1 }} />
      <Button size="sm" testId="preview-record-stop-strip" onClick={() => void stopRecording(threadId)}>Stop</Button>
    </>}
    {s.phase === 'exporting' && <>
      <Label color={ink(t, 0.9)} size={12}>Making the video…</Label>
      <Label color={t.textSecondary} size={12} truncate>Dead air is cut; the clip exports at 30 frames per second.</Label>
    </>}
    {s.phase === 'ready' && s.result && <>
      {s.result.posterPath && <img testId="preview-record-poster" src={s.result.posterPath} alt="Recording poster" objectFit="cover" style={{ width: 48, height: 28, borderRadius: 5, borderWidth: 1, borderColor: t.surfaceDivider, flexShrink: 0 }} />}
      <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <Label color={ink(t, 0.9)} size={12}>{s.result.attached ? 'Recording attached to your draft' : 'Recording ready'}</Label>
        <Label color={t.textSecondary} size={11} truncate>{[`${formatDuration(s.result.durationMs)} · ${formatBytes(s.result.bytes)}`, s.result.notice, saved ? `Saved to ${saved}` : null].filter(Boolean).join(' · ')}</Label>
      </div>
      <div style={{ flexGrow: 1 }} />
      <Button size="sm" variant="ghost" testId="preview-record-save" onClick={() => void saveCopy()}>Save a copy…</Button>
      <IconButton icon={A.dismissRecording} motion="dismissRecording" size="sm" label="Dismiss" testId="preview-record-dismiss" onClick={() => dismissRecording(threadId)} />
    </>}
    {s.phase === 'failed' && <>
      <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <Label color={t.red} size={12}>Recording not attached</Label>
        <Label color={t.textSecondary} size={11} truncate>{s.error}</Label>
      </div>
      <div style={{ flexGrow: 1 }} />
      {install && <Button size="sm" testId={install.testId} onClick={install.onClick}>{install.label}</Button>}
      {s.needsFfmpeg && <Button size="sm" variant="ghost" testId="preview-record-retry" onClick={() => void retryExport(threadId)}>Finish export</Button>}
      <IconButton icon={A.dismissRecording} motion="dismissRecording" size="sm" label="Dismiss" testId="preview-record-dismiss" onClick={() => dismissRecording(threadId)} />
    </>}
  </div></>
}
