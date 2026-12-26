import { useEffect, useState } from 'react'
import { useGpuixRequired } from '@gpuix/react'
import type { ThreadsExportResult } from '../../../../packages/koko-client/src/types.ts'
import { formatBytes } from '../../../../packages/koko-client/src/machineUtilities.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { Button } from '../kit/Button.tsx'
import { ProblemLine } from '../problems/Line.tsx'
import { saveExportFile } from '../platform/files.ts'
import { requireThreadClient, useApp } from '../state.ts'
import { toast } from '../shell/toasts.tsx'
import { Label, useTheme } from '../ui.tsx'
import { exportThreadSpoken } from './exportThreadSpoken.ts'

/**
 * Export a thread as a ZIP (#289): the daemon builds the archive on the
 * thread's own machine, this dialog says what is inside before anything is
 * written, and Save streams it to the file the user chooses. Nothing is
 * sent anywhere else.
 */
export function ExportThread({ threadId, machineId, close }: { threadId: string; machineId?: string; close: () => void }) {
  const t = useTheme()
  const host = useGpuixRequired()
  const thread = useApp((s) => s.threads.find((th) => th.id === threadId && th.machineId === machineId))
  const [built, setBuilt] = useState<ThreadsExportResult | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    setBuilt(null)
    setError(null)
    let client
    try { client = requireThreadClient(threadId, machineId) } catch (e) { setError(asError(e)); return }
    void client.call('threads.export', { thread_id: threadId }).then(
      (next) => { if (live) setBuilt(next) },
      (e) => { if (live) setError(asError(e)) },
    )
    return () => { live = false }
  }, [threadId, machineId, attempt])
  const save = async () => {
    if (!built || busy) return
    setBusy(true)
    try {
      const client = requireThreadClient(threadId, machineId)
      const response = await client.fetch(`/exports/${built.export_id}`)
      if (!response.ok) throw Error(response.status === 404 ? 'The export expired. Build it again.' : `The export could not be fetched (${response.status}).`)
      if (await saveExportFile(host, built.file_name, response)) close()
    } catch (e) {
      toast.error('Unable to save export', { description: asError(e).message })
    } finally { setBusy(false) }
  }
  const dismiss = () => { if (!busy) close() }
  const title = thread?.title || 'This thread'
  const summary = built
    ? [
        `${built.entries} transcript ${built.entries === 1 ? 'entry' : 'entries'}`,
        built.attachments_included > 0
          ? `${built.attachments_included} attachment${built.attachments_included === 1 ? '' : 's'} included`
          : null,
        built.attachments_listed > 0
          ? `${built.attachments_listed} listed by name only (over the size limit, or missing)`
          : null,
        formatBytes(built.size_bytes),
      ].filter(Boolean).join(' · ')
    : null
  const spoken = exportThreadSpoken(error ? { state: 'failed' } : !built || !summary ? { state: 'preparing' } : busy ? { state: 'saving', fileName: built.file_name } : { state: 'ready', fileName: built.file_name, summary })
  return (
    <Dialog onClose={dismiss} width={512} testId="export-thread">
      <div role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <DialogHeader
        title="Export thread"
        description={`${title} as a ZIP: a readable transcript, a machine-readable thread file, and its attachments. Credential shapes are redacted.`}
        onClose={dismiss}
      />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>
        {error && <ProblemLine error={error} action="export the thread" retry={() => setAttempt((n) => n + 1)} testId="export-thread-problem" />}
        {!built && !error && <Label color={t.textSecondary} size={14}>Preparing export…</Label>}
        {built && (
          <>
            <Label color={t.text} size={14} lineHeight={22}>{built.file_name}</Label>
            <Label color={t.textSecondary} size={14} lineHeight={22}>{summary}</Label>
          </>
        )}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
          <Button size="lg" variant="ghost" disabled={busy} onClick={dismiss}>Close</Button>
          <Button size="lg" variant="primary" testId="export-thread-save" busy={busy} disabled={!built || busy} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save ZIP'}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
