// "Clone from address…" (#461): start a background clone into a new project and follow it here. The daemon picks
// the folder when none is given, streams progress, and adds the project once the clone finished. Closing the
// sheet leaves a running clone going; opening it again shows it, with Cancel, Try again and Dismiss.
import { useEffect, useState } from 'react'
import { CLONE_COPY, CLONE_POLL_MS, anyCloning, cloneStatusLine, looksLikeRepositoryAddress } from '../../../../packages/koko-client/src/projectClone.ts'
import type { ProjectClone } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { TextField } from '../kit/Field.tsx'
import { Dialog, useDialogClose } from '../nav/overlay.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { cloneProjectSpoken } from './cloneProjectSpoken.ts'
import { currentSpaceId } from '../spaces/current.ts'
import { getSpaces } from '../spaces/store.ts'
import { getClient, refreshLists } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'

export function CloneProject({ close }: { close: () => void }) {
  return (
    <Dialog onClose={close} width={500} testId="clone-project">
      <CloneSheet close={close} />
    </Dialog>
  )
}

function CloneSheet({ close }: { close: () => void }) {
  const t = useTheme()
  const exit = useDialogClose()
  const dismiss = () => (exit ? exit() : close())
  const [url, setUrl] = useState('')
  const [folder, setFolder] = useState('')
  const [shallow, setShallow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [clones, setClones] = useState<ProjectClone[]>([])
  const cloning = anyCloning(clones)

  const load = async () => {
    const client = getClient()
    if (!client) return
    try {
      const { clones: next } = await client.call('projects.clone.list', {})
      setClones((before) => {
        // A clone that just finished adds a project: show it in the sidebar.
        if (next.some((c) => c.status === 'done' && before.find((b) => b.id === c.id)?.status === 'cloning')) void refreshLists()
        return next
      })
    } catch (e) {
      setError(problemSentence(e, { action: 'read the clones' }))
    }
  }
  useEffect(() => { void load() }, [])
  useEffect(() => {
    if (!cloning) return
    const timer = setInterval(() => void load(), CLONE_POLL_MS)
    return () => clearInterval(timer)
  }, [cloning])

  const act = async (run: () => Promise<unknown>, action: string) => {
    setError('')
    try { await run() } catch (e) { setError(problemSentence(e, { action })) }
    await load()
  }
  const start = async () => {
    const client = getClient()
    if (busy || !client || !looksLikeRepositoryAddress(url)) return
    setBusy(true)
    const spaceId = getSpaces().supported === true ? currentSpaceId() : null
    await act(() => client.call('projects.clone.start', { url: url.trim(), shallow, ...(folder.trim() ? { path: folder.trim() } : {}), ...(spaceId ? { space_id: spaceId } : {}) }).then(() => { setUrl(''); setFolder('') }), 'start the clone')
    setBusy(false)
  }
  const call = (method: 'projects.clone.cancel' | 'projects.clone.dismiss', clone: ProjectClone, action: string) =>
    void act(() => getClient()!.call(method, { clone_id: clone.id }), action)
  const retry = (clone: ProjectClone, again: boolean) => void act(() => getClient()!.call('projects.clone.retry', { clone_id: clone.id, shallow: again }), 'try the clone again')

  const valid = looksLikeRepositoryAddress(url)
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingLeft: 20, paddingRight: 20, paddingTop: 20, paddingBottom: 16 }}>
      <div role="status" aria-live="polite" aria-label={cloneProjectSpoken({ busy, error, clones })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <Label color={t.text} size={17} lineHeight={22} weight={600}>{CLONE_COPY.title}</Label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Label color={t.textSecondary} size={12} lineHeight={16}>{CLONE_COPY.address}</Label>
        <TextField label={CLONE_COPY.address} testId="clone-url" mono autoFocus value={url} invalid={!!url && !valid} width="100%" placeholder={CLONE_COPY.addressPlaceholder} onChange={(v) => { setUrl(v); setError('') }} onSubmit={() => void start()} />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Label color={t.textSecondary} size={12} lineHeight={16}>{CLONE_COPY.folder}</Label>
        <TextField label={CLONE_COPY.folder} testId="clone-folder" mono value={folder} width="100%" placeholder={CLONE_COPY.folderPlaceholder} onChange={(v) => { setFolder(v); setError('') }} />
        <Label color={t.textTertiary} size={12} lineHeight={17}>{CLONE_COPY.folderHelp}</Label>
      </div>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
        <Checkbox checked={shallow} onCheckedChange={setShallow} aria-label={CLONE_COPY.shallow} testId="clone-shallow" />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexShrink: 1 }}>
          <Label color={t.text} size={13} lineHeight={17}>{CLONE_COPY.shallow}</Label>
          <Label color={t.textTertiary} size={12} lineHeight={17}>{CLONE_COPY.shallowHelp}</Label>
        </div>
      </div>
      {clones.map((clone) => (
        <div key={clone.id} testId={`clone-${clone.id}`} style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: t.border }}>
          <Label color={t.text} size={13} lineHeight={17} weight={600} truncate>{clone.name}</Label>
          <Label color={t.textTertiary} size={12} lineHeight={16} truncate>{clone.path}</Label>
          <Label color={clone.status === 'failed' ? t.red : t.textSecondary} size={12} lineHeight={17}>{cloneStatusLine(clone)}</Label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            {clone.status === 'cloning' && <Button size="sm" variant="secondary" testId={`clone-cancel-${clone.id}`} onClick={() => call('projects.clone.cancel', clone, 'cancel the clone')}>{CLONE_COPY.cancel}</Button>}
            {clone.status === 'failed' && <Button size="sm" variant="ghost" testId={`clone-dismiss-${clone.id}`} onClick={() => call('projects.clone.dismiss', clone, 'dismiss the clone')}>{CLONE_COPY.dismiss}</Button>}
            {clone.status === 'failed' && !clone.shallow && <Button size="sm" variant="secondary" testId={`clone-shallow-${clone.id}`} onClick={() => retry(clone, true)}>{CLONE_COPY.retryShallow}</Button>}
            {clone.status === 'failed' && <Button size="sm" variant="primary" testId={`clone-retry-${clone.id}`} onClick={() => retry(clone, clone.shallow)}>{CLONE_COPY.retry}</Button>}
            {clone.status === 'done' && <Button size="sm" variant="ghost" testId={`clone-dismiss-${clone.id}`} onClick={() => call('projects.clone.dismiss', clone, 'dismiss the clone')}>{CLONE_COPY.dismiss}</Button>}
          </div>
        </div>
      ))}
      {error && <Label color={t.red} size={12} lineHeight={17}>{error}</Label>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Button testId="clone-close" variant="secondary" onClick={dismiss}>Close</Button>
        <Button testId="clone-start" variant="primary" disabled={busy || !valid} onClick={() => void start()}>{busy ? CLONE_COPY.starting : CLONE_COPY.start}</Button>
      </div>
    </div>
  )
}
