import { useEffect, useRef, useState } from 'react'
import { problemSentence } from '../problems/sentence.ts'
import type { Note } from '../../../../packages/koko-client/src/types.ts'
import { requireThreadClient, threadClient, threadSyncKey, useApp } from '../state.ts'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { load, save } from '../shell/persist.ts'
import { Button } from '../kit/Button.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { Label, useTheme } from '../ui.tsx'
import { DetailSection } from './detailParts.tsx'
import { idleThreadNoteStatus, settleThreadNoteStatus, threadNoteSpoken, threadNoteStatusFor, updateThreadNoteStatus, type ThreadNoteStatus } from './threadNoteSpoken.ts'

/** Compact Markdown draft. Revision checks keep edits from overwriting another client. */
export function ThreadNote({ threadId, scope }: { threadId: string; scope: string }) {
  const t = useTheme()
  const machineId = useApp((s) => s.selectedMachineId)
  const key = `koko.env.note-draft.${machineId ? threadSyncKey(threadId, machineId) : threadId}`
  const [note, setNote] = useState<Note | null>(null)
  const [body, setBody] = useState(() => load<string | null>(key, null) ?? '')
  // Busy, saved, and error are scoped to the note identity generation,
  // which bumps whenever the thread or machine changes. A status from
  // the previous note never renders or speaks on the next one. Loaded
  // is scoped the same way, so the next note cannot be edited or saved
  // with the previous note's body before its own load lands.
  const [seen, setSeen] = useState({ key, generation: 0 })
  if (seen.key !== key) setSeen({ key, generation: seen.generation + 1 })
  const generation = seen.key === key ? seen.generation : seen.generation + 1
  const [loadedGeneration, setLoadedGeneration] = useState(-1)
  const loaded = loadedGeneration === generation
  const generationRef = useRef(generation)
  generationRef.current = generation
  const [status, setStatus] = useState<ThreadNoteStatus>(() => idleThreadNoteStatus(0))
  const { busy, saved, error } = threadNoteStatusFor(status, generation)
  const updateStatus = (patch: Partial<Omit<ThreadNoteStatus, 'generation'>>) =>
    setStatus((prev) => updateThreadNoteStatus(prev, generation, patch))
  const [reload, setReload] = useState(0)
  useEffect(() => {
    updateStatus({ saved: false })
    let live = true
    let client: KokoClient
    try { client = requireThreadClient(threadId, machineId) } catch (e) { updateStatus({ error: problemSentence(e, { action: 'load the note' }) }); return }
    void client.call('notes.get', { thread_id: threadId }).then(({ note }) => {
      if (!live) return
      setNote(note ?? null)
      setBody(load<string | null>(key, null) ?? note?.body ?? '')
      setLoadedGeneration(generation)
    }, (e) => { if (live) updateStatus({ error: problemSentence(e, { action: 'load the note' }) }) })
    return () => { live = false }
    // updateStatus captures the generation of this identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, machineId, key, reload])
  const commit = async () => {
    if (busy || !loaded) return
    const started = generation
    const settle = (patch: Partial<Omit<ThreadNoteStatus, 'generation'>>) =>
      setStatus((prev) => settleThreadNoteStatus(prev, started, patch))
    updateStatus({ busy: true, saved: false, error: '' })
    let client: KokoClient | undefined
    try {
      client = requireThreadClient(threadId, machineId)
      const next = await client.call('notes.update', { thread_id: threadId, expected_revision: note?.revision ?? 0, body })
      if (threadClient(threadId, machineId) !== client) return
      save(key, undefined)
      if (generationRef.current === started) setNote(next)
      settle({ saved: true })
    } catch (e) {
      // A client that changed mid flight claims no failure here.
      if (client && threadClient(threadId, machineId) !== client) return
      settle({ error: problemSentence(e, { action: 'save the note' }) })
    } finally { settle({ busy: false }) }
  }
  const dirty = body !== (note?.body ?? '')
  return <DetailSection title="Notes" scope={scope} id="notes">
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: 4 }}>
      <div testId="environment-note-announcer" role="status" aria-live="polite" aria-label={threadNoteSpoken({ error, busy, saved })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <TextArea testId="environment-note" label="Thread note" value={body} disabled={!loaded || busy} placeholder="Add a note…" size="sm" minRows={2} maxRows={8}
        onChange={(value) => { setBody(value); updateStatus({ saved: false }); save(key, value) }} />
      {error && <><Label color={t.red} size={11}>{error}</Label><Button size="sm" onClick={() => { updateStatus({ error: '', saved: false }); setReload((n) => n + 1) }}>Reload saved revision</Button></>}
      {dirty && <div style={{ display: 'flex', justifyContent: 'flex-end' }}><Button size="sm" variant="primary" testId="environment-note-save" disabled={!loaded || busy} onClick={() => void commit()}>{busy ? 'Saving…' : 'Save note'}</Button></div>}
    </div>
  </DetailSection>
}
