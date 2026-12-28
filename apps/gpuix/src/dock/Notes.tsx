import { useGpuix, type PublicInstance } from '@gpuix/react'
import { Working } from '../kit/Working.tsx'
import { useEditMenu } from '../kit/EditMenu.tsx'
import { memo, useEffect, useRef, useState } from 'react'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { isEmptyThreadNote, noteTitle } from '@/state/notesModel'
import { relativeTime } from '@/lib/format'
import { isFreeChatProject, type NoteSummary, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { ProjectDot, Ring } from '../notes/kit.tsx'
import { muted, Tip } from '../nav/overlay.tsx'
import { DecoratedTextarea } from '../native/decorated-input.tsx'
import { markdownInputDecorations, noteInputMarkColors } from '../native/input-marks.ts'
import { NoteEditor } from '../notes/NoteEditor.tsx'
import { getNotes, openNote, openQuickNote, recordNote, refreshNotes, rpc, setNotes, useNotes } from '../notes/store.ts'
import { load, save } from '../shell/persist.ts'
import { goPage } from '../nav/history.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { getFocusedPaneId, machineOfThreadId, threadSyncKey, type StateThread } from '../state.ts'
import { N } from '../nav/glyphs.ts'
import { DOCK_ICONS } from './icons.ts'
import { glyph } from '../icons.tsx'
const ARROW_UP_RIGHT = glyph('arrow-up-right-01')
import { useApp } from '../state.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { Button } from '../kit/Button.tsx'
import { TaskWindow, type TaskWindowEntry } from '../tasks/TaskWindow.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { ErrorLine, Section } from './parts.tsx'
import { groupNotes, noteAuthor, noteSnippet } from '../../../../packages/koko-client/src/notesHistory.ts'
import { notesPaneSpoken, notesPaneSpokenKey, notesPaneSpokenSections } from './notesPaneSpoken.ts'

export function ScopeHeader({ thread, action }: { thread: Thread; action: React.ReactNode }) {
  const name = useApp(s => s.projects.find(p => p.id === thread.project_id)?.name)
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', height: 36, flexShrink: 0, gap: 8, paddingLeft: 14, paddingRight: 6 }}><div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 14 }}><ProjectDot projectId={isFreeChatProject(thread.project_id) ? null : thread.project_id} /></div><Label color={ink(t, 0.85)} size={14} weight={500} truncate style={{ flexGrow: 1 }}>{isFreeChatProject(thread.project_id) ? 'Global' : name ?? 'Project'}</Label>{action}</div>
}
export function NotesPane({ thread }: { thread: Thread }) {
  const notes = useNotes(s => s.notes)
  const loaded = useNotes(s => s.loaded)
  const historySince = useNotes(s => s.historySince)
  const error = useNotes(s => s.error)
  const project = isFreeChatProject(thread.project_id) ? null : thread.project_id
  const projectName = useApp(s => s.projects.find(p => p.id === thread.project_id)?.name)
  const threads = useApp(s => s.threads)
  // Thread ids are unique per machine only, so the refill identity
  // below needs the owning machine, not the id alone.
  const machine = useApp(s => s.selectedId === thread.id ? s.selectedMachineId : machineOfThreadId(thread.id, (thread as StateThread).machineId))
  const own = notes.find(n => n.thread_id === thread.id && !n.deleted_at)
  const scope = (n: NoteSummary) => project ? n.scope !== 'global' && n.project_id === project : n.scope === 'global'
  const live = notes.filter(n => !n.deleted_at && !isEmptyThreadNote(n) && n.id !== own?.id)
  const recent = (a: NoteSummary, b: NoteSummary) => b.updated_at.localeCompare(a.updated_at)
  const pinnedAll = live.filter(n => n.pinned && (scope(n) || n.scope === 'global')).sort(recent)
  const otherAll = live.filter(n => !n.pinned && scope(n)).sort(recent)
  const pinned = pinnedAll.slice(0, 8)
  const other = otherAll.slice(0, 50 - pinned.length)
  // Section counts name every note in the section, not only the rows the dock shows.
  const allGroups = groupNotes(otherAll)
  const otherCounts = new Map(allGroups.map(group => [group.key, group.notes.length]))
  const entries: TaskWindowEntry[] = []
  // Notes the Coordinator keeps as history sit under their category; a project with none keeps the single "Recent" run.
  const sections = [{ key: 'Pinned', label: 'Pinned', notes: pinned, count: pinnedAll.length }, ...groupNotes(other).map((group) => ({ ...(group.key === 'other' && group.notes.length === other.length ? { ...group, key: 'Recent' as const, label: 'Recent' } : group), count: otherCounts.get(group.key) ?? group.notes.length }))]
  for (const { key, label, notes: items, count } of sections) {
    if (items.length) { const lead = entries.length === 0; entries.push({ key: `section:${key}`, height: lead ? 28 : 36, render: () => <div style={{ paddingTop: lead ? 0 : 8 }}><DockSection label={label} count={count} /></div> }) }
    for (const note of items) entries.push({ key: note.id, height: 55, render: () => <NoteRow note={note} author={noteAuthor(note, threads)} historySince={historySince} /> })
  }
  const all = () => { setNotes({ selected: null, filter: project ? { kind: 'project', projectId: project } : { kind: 'global' } }); goPage('notes') }
  const quick = () => {
    const draft = load<{ title: string; body: string } | null>('koko.notes.quick', null)
    if (!draft?.title && !draft?.body) save('koko.notes.quick', { title: '', body: '', home: project ? { scope: 'project', projectId: project } : { scope: 'global' } })
    openQuickNote()
  }
  entries.push({ key: 'footer', height: 40, render: () => <DockFooter testId="dock-all-notes" onClick={all}>Show all in Notes</DockFooter> })
  const shownCounts = new Map(groupNotes(other).map(group => [group.key, group.notes.length]))
  const spoken = notesPaneSpoken(loaded, error != null, project ? projectName ?? 'this project' : 'Global', notesPaneSpokenSections({ count: pinnedAll.length, shown: pinned.length }, allGroups.map(group => ({ key: group.key, label: group.label, count: group.notes.length })), shownCounts))
  // Clear, then fill after a beat, keyed to machine plus thread:
  // switching threads in the same scope with matching counts, or to
  // the same thread id on another machine, re-announces instead of
  // leaving a byte-identical label in the same announcer.
  const spokenKey = notesPaneSpokenKey(threadSyncKey(thread.id, machine), spoken)
  const [filled, setFilled] = useState<{ key: string; line: string } | null>(null)
  useEffect(() => {
    if (!spoken) return
    const timer = setTimeout(() => setFilled({ key: spokenKey, line: spoken }), 50)
    return () => clearTimeout(timer)
  }, [spoken, spokenKey])
  const announced = filled?.key === spokenKey ? filled.line : ''
  return <div testId="dock-notes" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, position: 'relative' }}>
    <div role="status" aria-live="polite" aria-label={announced} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <ScopeHeader thread={thread} action={<IconButton icon={DOCK_ICONS.noteAdd} motion="newNote" size="sm" label="New note" testId="dock-new-note" onClick={quick} />} />
    <DockSection label="This thread">{own && !isEmptyThreadNote(own) && <Tip label="Open in Notes" side="top" size={24}><IconButton icon={ARROW_UP_RIGHT} motion="openNotes" size="sm" glyph={14} label="Open in Notes" onClick={() => openNote(own.id)} /></Tip>}</DockSection>
    <div style={{ paddingLeft: 8, paddingRight: 8, paddingBottom: 16 }}><ThreadNote key={thread.id} threadId={thread.id} noteId={own?.id} /></div>
    <ErrorLine error={error?.error} action={error?.action} retry={() => void refreshNotes()} />
    {!loaded ? <Working size={11} label="Loading notes" style={{ height: 32, flexShrink: 0, paddingLeft: 14 }} /> : entries.length ? <TaskWindow entries={entries} testId="dock-notes-list" /> : <Section label={`Other notes for ${project ? projectName ?? 'this project' : 'Global'} appear here.`} />}
  </div>
}
const NoteRow = memo(function NoteRow({ note, author, historySince }: { note: NoteSummary; author: string; historySince: string | null }) {
  const t = useTheme()
  // A note opens as a tab beside the chat (ADE-54); "Show all in Notes" still leaves for the Notes page.
  const open = () => { if (!openTabFromPane(getFocusedPaneId(), { kind: 'note', id: note.id, title: noteTitle(note) })) openNote(note.id) }
  const snippet = noteSnippet(note, historySince)
  return <div testId={`dock-note-${note.id}`} role="button" tabIndex={0} onClick={open} onKeyDown={e => { if (e.key === 'enter') open() }} style={{ display: 'flex', flexDirection: 'column', gap: 2, height: 54, paddingTop: 6, paddingBottom: 6, paddingLeft: 8, paddingRight: 8, marginLeft: 6, marginRight: 6, borderRadius: 6, cursor: 'pointer', hover: { backgroundColor: t.hover } }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, pointerEvents: 'none' }}><Label color={t.text} size={14} lineHeight={21} truncate style={{ flexGrow: 1 }}>{noteTitle(note)}</Label>{note.checklist.total > 0 && <Ring done={note.checklist.done} total={note.checklist.total} color={muted(t, 0.55)} />}<Label color={muted(t, 0.55)} size={13}>{relativeTime(note.updated_at, Date.now())}</Label></div>
    {/* A stale note says why in a warning dot and one line; the preview comes back once its claims are checked.
        The author caps at part of the line so a long thread title never hides the preview or the stale line. */}
    <div testId={snippet.kind === 'stale' ? `dock-note-stale-${note.id}` : undefined} style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, pointerEvents: 'none' }}>
      {snippet.kind === 'stale' && <div style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, backgroundColor: t.warning }} />}
      <Label color={muted(t, snippet.kind === 'undated' ? 0.5 : 0.6)} size={13} lineHeight={19.5} truncate style={{ flexShrink: 1, maxWidth: '45%' }}>{author}</Label>
      {snippet.text && <Label color={muted(t, snippet.kind === 'undated' ? 0.5 : 0.6)} size={13} lineHeight={19.5} truncate style={{ flexGrow: 1, flexShrink: 1 }}>{`· ${snippet.text}`}</Label>}
    </div>
  </div>
})
function ThreadNote({ threadId, noteId }: { threadId: string; noteId?: string }) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const field = useRef<PublicInstance>(null)
  const key = `koko.notes.threadDraft:${threadId}`
  const [body, setBody] = useState(() => load<string>(key, ''))
  const draft = useRef(body)
  const busy = useRef(false)
  const [saving, setSaving] = useState(false)
  const id = useRef(noteId)
  id.current = noteId ?? id.current
  const [error, setError] = useState<Error | null>(null)
  const [created, setCreated] = useState<string>()
  const flush = async () => {
    if (!draft.current.trim() || busy.current || id.current) return
    busy.current = true; setSaving(true)
    try {
      const note = await rpc().call('notes.update', { thread_id: threadId, expected_revision: 0, body: draft.current })
      if (draft.current !== note.body) save(`koko.notes.draft:env:note:${note.id}`, { title: note.title, body: draft.current, baseRevision: note.revision })
      id.current = note.id; save(key, undefined); setCreated(note.id); recordNote(note)
    } catch (e) {
      setError(asError(e))
      if ((e as { code?: number }).code === -32004) { await refreshNotes(); const remote = getNotes().notes.find(n => n.thread_id === threadId); if (remote) save(`koko.notes.draft:env:note:${remote.id}`, { title: remote.title, body: draft.current, baseRevision: 0 }) }
    } finally { busy.current = false; setSaving(false) }
  }
  useEffect(() => { if (!body || noteId || created) return; const timer = setTimeout(() => void flush(), 500); return () => clearTimeout(timer) }, [body, noteId, created])
  useEffect(() => () => { void flush() }, [])
  const editMenu = useEditMenu({ value: () => draft.current, testId: 'thread-note-new', elementId: () => field.current?.id ?? null, focus: () => { if (field.current) renderer?.focusElement?.(field.current.id) } })
  if ((noteId || created) && !saving) return <NoteEditor id={(noteId ?? created)!} compact />
  // The textarea's own placeholder has a fixed colour; draw the desktop's (muted 14px) over the empty field.
  return <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', height: 96, paddingLeft: 10, paddingRight: 10, paddingTop: 8, paddingBottom: 8, borderRadius: 10, backgroundColor: ink(t, 0.05) }}>
    {!body && <div style={{ position: 'absolute', left: 10, top: 8, right: 10, pointerEvents: 'none' }}><Label color={muted(t, 0.45)} size={14} lineHeight={20} truncate>Ideas, reminders, to-dos. Type / for formatting</Label></div>}
    <div onAuxClick={editMenu.onAuxClick} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}><DecoratedTextarea ref={field} decorations={markdownInputDecorations(body, noteInputMarkColors(t))} testId="thread-note-new" aria-label="Thread note" value={body} minRows={3} maxRows={6} onChange={e => { draft.current = e.value ?? ''; setBody(draft.current); save(key, draft.current) }} onBlur={() => { if (!editMenu.isOpen()) void flush() }} theme={{ text: t.text, caret: t.text }} style={{ flexGrow: 1, width: '100%', fontSize: 14, lineHeight: 20, color: t.text, backgroundColor: 'transparent' }} /></div>{editMenu.menu}<ErrorLine error={error} action="save the note" retry={() => void flush()} /></div>
}

export function DockSection({ label, count, children }: { label: string; count?: number; children?: React.ReactNode }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', height: 28, flexShrink: 0, gap: 6, paddingLeft: 14, paddingRight: 6 }}><Label color={muted(t, 0.58)} size={13}>{label}</Label>{count !== undefined && <Label color={muted(t, 0.4)} size={13}>{String(count)}</Label>}<div style={{ flexGrow: 1 }} />{children}</div>
}
export function DockFooter({ children, testId, onClick }: { children: string; testId: string; onClick: () => void }) {
  // `DockFooterLink`: a ghost button.
  return <Button variant="ghost" size="sm" testId={testId} onClick={onClick} style={{ alignSelf: 'flex-start', marginLeft: 6, marginTop: 4, marginBottom: 8 }}>{children}</Button>
}
