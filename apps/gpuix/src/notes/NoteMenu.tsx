import { noteSession } from './session.ts'
import { asError, errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { toastProblem } from '../problems/toast.ts'
import { saveTextFile } from '../platform/files.ts'
import { useGpuix } from '@gpuix/react'
import { useState } from 'react'
import { exportFileName, noteMarkdown } from '@/state/notesModel'
import type { NoteSummary } from '../../../../packages/koko-client/src/types.ts'
import { Menu, MenuItem, Dialog } from '../nav/overlay.tsx'
import { Button } from '../kit/Button.tsx'
import { useSpaceProjects } from '../spaces/current.ts'
import { toast } from '../shell/toasts.tsx'
import { Label, useTheme } from '../ui.tsx'
import { markNoteLeaving } from './motion.ts'
import { closeNoteTab, deleteNote, recordNote, refreshNotes, restoreNote, rpc, moveNote } from './store.ts'
import { writeClipboardText } from '../platform/os.ts'

export async function copyMarkdown(title: string, body: string) {
  await writeClipboardText(noteMarkdown(title, body)).catch((error) => { throw new Error(error instanceof Error && error.name === 'MissingToolError' ? errorMessage(error) : 'Clipboard unavailable') })
}
export function NoteMenu({ note, readText, part, trigger }: { note: NoteSummary; readText?: () => { title: string; body: string }; part?: 'share' | 'more'; trigger?: () => React.ReactNode }) {
  const t = useTheme()
  const projects = useSpaceProjects()
  const { renderer } = useGpuix()
  const [moving, setMoving] = useState(false)
  const [purging, setPurging] = useState(false)
  const run = (fn: () => Promise<unknown>) => { void fn().catch((e) => toastProblem(e, { action: 'update the note' })) }
  const text = async () => readText?.() ?? (await rpc(note.id).call('notes.get', { id: note.id })).note ?? { title: note.title, body: '' }
  const move = (projectId?: string) => run(async () => { await noteSession(note.id).flush(); await moveNote(note.id, projectId); setMoving(false) })
  return <>
    <Menu testId={part ? `note-menu-${part}` : 'note-menu'} align="end" sideOffset={6} trigger={trigger ?? (() => <div style={{ padding: 8 }}><Label color={t.textSecondary}>•••</Label></div>)}>
      {!note.deleted_at && !part && <MenuItem id="pin" testId="note-pin" label={note.pinned ? 'Unpin' : 'Pin'} onSelect={() => run(async () => recordNote(await rpc(note.id).call('notes.pin', { id: note.id, pinned: !note.pinned })))} />}
      {part !== 'share' && !note.deleted_at && note.scope !== 'thread' && !note.project_role && <MenuItem id="move" testId="note-move" label="Move to…" onSelect={() => setMoving(true)} />}
      {part !== 'more' && <MenuItem id="copy" testId="note-copy" label="Copy as Markdown" onSelect={() => run(async () => { const current = await text(); await copyMarkdown(current.title, current.body); toast('Copied as Markdown') })} />}
      {part !== 'more' && <MenuItem id="export" label="Export…" onSelect={() => void (async () => {
        // Desktop `exportNoteFile`: the native save panel picks the destination (`platform/files.ts`).
        try {
          const current = await text()
          const fileName = exportFileName(current.title)
          if (await saveTextFile(renderer, fileName, noteMarkdown(current.title, current.body))) toast(`Exported to ${fileName}`)
        } catch (e) { toastProblem(e, { action: 'export the note' }) }
      })()} />}
      {part === 'share' ? null : note.deleted_at ? <><MenuItem id="restore" label="Restore" onSelect={() => void restoreNote(note.id)} /><MenuItem id="purge" label="Delete forever…" destructive onSelect={() => setPurging(true)} /></> : <MenuItem id="delete" testId="note-delete" label="Delete" destructive onSelect={() => { markNoteLeaving(note); void deleteNote(note.id) }} />}
    </Menu>
    {moving && <Dialog onClose={() => setMoving(false)} width={360}><div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 20 }}><Label color={t.text} size={17}>Move note</Label><Button block onClick={() => move()}>Global</Button><virtual-list style={{ height: Math.min(280, projects.length * 36) }}>{projects.map((p) => <div key={p.id} style={{ paddingBottom: 8 }}><Button block onClick={() => move(p.id)}>{p.name}</Button></div>)}</virtual-list></div></Dialog>}
    {purging && <Dialog onClose={() => setPurging(false)} width={400}><div style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: 20 }}><Label color={t.text} size={17}>Delete this note forever?</Label><Label color={t.textSecondary}>This cannot be undone.</Label><div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}><Button size="lg" onClick={() => setPurging(false)}>Cancel</Button><Button size="lg" variant="destructive" testId="note-purge-confirm" onClick={() => run(async () => { await rpc(note.id).call('notes.purge', { id: note.id }); await refreshNotes(); closeNoteTab(note.id, { recordClosed: false }); setPurging(false) })}>Delete forever</Button></div></div></Dialog>}
  </>
}
