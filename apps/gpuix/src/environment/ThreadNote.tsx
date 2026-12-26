import { useEffect, useState } from 'react'
import { problemSentence } from '../problems/sentence.ts'
import type { Note } from '../../../../packages/koko-client/src/types.ts'
import { requireThreadClient, threadClient, threadSyncKey, useApp } from '../state.ts'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { load, save } from '../shell/persist.ts'
import { Button } from '../kit/Button.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { Label, useTheme } from '../ui.tsx'
import { DetailSection } from './detailParts.tsx'
import { threadNoteSpoken } from './threadNoteSpoken.ts'

/** Compact Markdown draft. Revision checks keep edits from overwriting another client. */
export function ThreadNote({ threadId, scope }: { threadId: string; scope: string }) {
  const t = useTheme()
  const machineId = useApp((s) => s.selectedMachineId)
  const key = `koko.env.note-draft.${machineId ? threadSyncKey(threadId, machineId) : threadId}`
  const [note, setNote] = useState<Note | null>(null)
  const [body, setBody] = useState(() => load<string | null>(key, null) ?? '')
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  useEffect(() => {
    setSaved(false)
    let live = true
    let client: KokoClient
    try { client = requireThreadClient(threadId, machineId) } catch (e) { setError(problemSentence(e, { action: 'load the note' })); return }
    void client.call('notes.get', { thread_id: threadId }).then(({ note }) => {
      if (!live) return
      setNote(note ?? null)
      setBody(load<string | null>(key, null) ?? note?.body ?? '')
      setLoaded(true)
    }, (e) => { if (live) setError(problemSentence(e, { action: 'load the note' })) })
    return () => { live = false }
  }, [threadId, machineId, key, reload])
  const commit = async () => {
    if (busy || !loaded) return
    setBusy(true); setSaved(false); setError('')
    let client: KokoClient | undefined
    try {
      client = requireThreadClient(threadId, machineId)
      const next = await client.call('notes.update', { thread_id: threadId, expected_revision: note?.revision ?? 0, body })
      if (threadClient(threadId, machineId) !== client) return
      setNote(next); save(key, undefined); setSaved(true)
    } catch (e) { setError(problemSentence(e, { action: 'save the note' })) } finally { setBusy(false) }
  }
  const dirty = body !== (note?.body ?? '')
  return <DetailSection title="Notes" scope={scope} id="notes">
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: 4 }}>
      <div testId="environment-note-announcer" role="status" aria-live="polite" aria-label={threadNoteSpoken({ error, busy, saved })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <TextArea testId="environment-note" label="Thread note" value={body} disabled={!loaded || busy} placeholder="Add a note…" size="sm" minRows={2} maxRows={8}
        onChange={(value) => { setBody(value); setSaved(false); save(key, value) }} />
      {error && <><Label color={t.red} size={11}>{error}</Label><Button size="sm" onClick={() => { setError(''); setSaved(false); setReload((n) => n + 1) }}>Reload saved revision</Button></>}
      {dirty && <div style={{ display: 'flex', justifyContent: 'flex-end' }}><Button size="sm" variant="primary" testId="environment-note-save" disabled={!loaded || busy} onClick={() => void commit()}>{busy ? 'Saving…' : 'Save note'}</Button></div>}
    </div>
  </DetailSection>
}
