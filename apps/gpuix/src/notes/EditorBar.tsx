// The Notes title-bar row: one pinned Notes gallery tab plus open note tabs
// using the shared `kit/Tabs` strip, then contextual actions on the right
// (Search/Display/New note on the gallery; Pin/Share/More on a note).
import { useMemo, useState, useSyncExternalStore } from 'react'
import { noteTitle } from '@/state/notesModel'
import { Icon } from '../icons.tsx'
import { IconButton as KitIconButton } from '../kit/IconButton.tsx'
import { Tabs, type TabsItem } from '../kit/Tabs.tsx'
import type { IconMotion } from '../motion/iconMotion.ts'
import { N } from '../nav/glyphs.ts'
import { ContextMenu, MenuItem, Tip } from '../nav/overlay.tsx'
import { ink, useTheme } from '../ui.tsx'
import { toastProblem } from '../problems/toast.ts'
import { NotesHeaderActions } from './Header.tsx'
import { NoteMenu } from './NoteMenu.tsx'
import { runNotePin } from './pin.ts'
import { ProjectDot, SHARE } from './kit.tsx'
import { noteSession, peekNoteSession, subscribeNoteTabMeta } from './session.ts'
import {
  closeAllNoteTabs,
  closeNoteTab,
  closeNoteTabsToRight,
  closeOtherNoteTabs,
  newNote,
  recordNote,
  rpc,
  selectNoteTab,
  useNotes,
} from './store.ts'
import { NOTES_GALLERY_TAB } from './tabs.ts'
import { A } from '../motion/actionGlyphs.ts'

function IconButton({ icon, motion, label, shortcut, testId, onClick, pressed }: { icon: string; motion?: IconMotion; label: string; shortcut?: string[]; testId?: string; onClick?: () => void; pressed?: boolean }) {
  return (
    <Tip label={label} shortcut={shortcut} side="bottom">
      <KitIconButton testId={testId} icon={icon} motion={motion} label={label} active={pressed} onClick={onClick} />
    </Tip>
  )
}

interface TabMenuState {
  key: string
  at: { x: number; y: number }
}

export function NotesBar() {
  const t = useTheme()
  const openTabs = useNotes((s) => s.openTabs)
  const selected = useNotes((s) => s.selected)
  const notes = useNotes((s) => s.notes)
  const loaded = useNotes((s) => s.loaded)
  const [menu, setMenu] = useState<TabMenuState | null>(null)
  const metaSnapshot = useSyncExternalStore(subscribeNoteTabMeta, () =>
    openTabs.map((id) => {
      const snap = peekNoteSession(id)?.getSnapshot()
      return `${id}\0${snap?.title ?? ''}\0${snap?.status ?? ''}`
    }).join('\n')
  )

  const items = useMemo((): TabsItem[] => {
    const out: TabsItem[] = [
      { key: NOTES_GALLERY_TAB, pinned: true, label: 'Notes', icon: N.note, testId: 'tab-notes-gallery' },
    ]
    if (!loaded) return out
    for (const id of openTabs) {
      const note = notes.find((entry) => entry.id === id)
      if (!note) continue
      const snap = peekNoteSession(id)?.getSnapshot()
      const label = snap?.title.trim() || noteTitle(note)
      const needsAttention = snap?.status === 'error' || snap?.status === 'conflict'
      const tooltip = snap?.status === 'conflict'
        ? `${label} · choose a version`
        : snap?.status === 'error'
          ? `${label} · couldn’t save`
          : undefined
      out.push({
        key: id,
        label,
        iconNode: <ProjectDot projectId={note.scope === 'global' ? null : note.project_id ?? null} />,
        dirty: needsAttention,
        ...(tooltip ? { tooltip } : {}),
        testId: `tab-note-${id}`,
      })
    }
    return out
  }, [openTabs, notes, loaded, metaSnapshot])

  const activeNote = loaded && selected ? notes.find((entry) => entry.id === selected) ?? null : null
  const activeKey = activeNote ? activeNote.id : NOTES_GALLERY_TAB

  const trailing = activeNote ? (
    <Tip label="New note" shortcut={['⌘', 'N']} side="bottom">
      <div
        testId="notes-tabs-add"
        role="button"
        aria-label="New note"
        onClick={() => void newNote()}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 24,
          height: 24,
          marginLeft: 2,
          borderRadius: 6,
          flexShrink: 0,
          cursor: 'pointer',
          hover: { backgroundColor: ink(t, 0.06) },
        }}
      >
        <Icon source={N.plus} size={14} color={t.textSecondary} />
      </div>
    </Tip>
  ) : undefined

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0, height: '100%', paddingLeft: 6, paddingRight: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', flexShrink: 1, minWidth: 0, height: '100%' }}>
        <Tabs
          testId="notes-tabs"
          items={items}
          active={activeKey}
          size="md"
          underlineGap={9}
          dividerAfter={NOTES_GALLERY_TAB}
          separators
          onSelect={(key) => selectNoteTab(key === NOTES_GALLERY_TAB ? null : key)}
          onClose={(key) => { if (key !== NOTES_GALLERY_TAB) closeNoteTab(key) }}
          onTabMenu={(key, at) => {
            if (key === NOTES_GALLERY_TAB && openTabs.length === 0) return
            setMenu({ key, at })
          }}
          trailing={trailing}
        />
      </div>
      <div windowDrag style={{ flexGrow: 1, minWidth: 8, height: '100%' }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        {activeNote ? <NoteEditorActions id={activeNote.id} /> : <NotesHeaderActions />}
      </div>
      {menu && <NotesTabMenu key={menu.key} menu={menu} openTabs={openTabs} dismiss={() => setMenu(null)} />}
    </div>
  )
}

function NotesTabMenu({ menu, openTabs, dismiss }: { menu: TabMenuState; openTabs: string[]; dismiss: () => void }) {
  if (menu.key === NOTES_GALLERY_TAB) {
    return (
      <ContextMenu at={menu.at} onClose={dismiss} testId="notes-tab-menu">
        <MenuItem id="close-all" label="Close all" disabled={openTabs.length === 0} onSelect={closeAllNoteTabs} />
      </ContextMenu>
    )
  }
  const index = openTabs.indexOf(menu.key)
  if (index < 0) return null
  return (
    <ContextMenu at={menu.at} onClose={dismiss} testId="notes-tab-menu">
      <MenuItem id="close" label="Close tab" onSelect={() => closeNoteTab(menu.key)} />
      <MenuItem id="others" label="Close others" disabled={openTabs.length <= 1} onSelect={() => closeOtherNoteTabs(menu.key)} />
      <MenuItem id="right" label="Close tabs to the right" disabled={index === openTabs.length - 1} onSelect={() => closeNoteTabsToRight(menu.key)} />
      <MenuItem id="all" label="Close all" onSelect={closeAllNoteTabs} />
    </ContextMenu>
  )
}

function NoteEditorActions({ id }: { id: string }) {
  const note = useNotes((s) => s.notes.find((n) => n.id === id))
  const session = noteSession(id)
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot)
  if (!note) return null
  const readText = () => ({ title: snap.title, body: snap.body })
  return (
    <>
      {!note.deleted_at && <IconButton icon={note.pinned ? A.pinNoteFilled : A.pinNote} motion="pinNote" label={note.pinned ? 'Unpin' : 'Pin'} testId="note-pin" pressed={note.pinned} onClick={() => {
        const pinned = !note.pinned
        // A failure says so with a retry, like the same pin in the note menu.
        runNotePin(
          async () => recordNote(await rpc(id).call('notes.pin', { id, pinned })),
          (error, retry) => toastProblem(error, { action: pinned ? 'pin the note' : 'unpin the note', retry }),
        )
      }} />}
      <NoteMenu note={note} readText={readText} part="share" trigger={() => <IconButton icon={SHARE} motion="shareNote" label="Share" />} />
      <NoteMenu note={note} readText={readText} part="more" trigger={() => <IconButton icon={A.menuNote} motion="menuNote" label="More" />} />
    </>
  )
}
