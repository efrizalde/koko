import { useMemo, useState, useSyncExternalStore } from 'react'
import { defaultEditor, folderEditorOptions, installedEditors, openFolderInEditor, subscribeEditors, type Editor } from '../dock/editors.ts'
import { DOCK_ICONS } from '../dock/icons.ts'
import { N } from '../nav/glyphs.ts'
import { DetailRow } from './detailParts.tsx'
import { ToolRow } from './Tools.tsx'
import { MenuItem } from '../nav/overlay.tsx'
import { toastProblem } from '../problems/toast.ts'
import { load, save } from '../shell/persist.ts'
import { editorIcons } from './editorIcons.ts'

// Explorer opens folders inside Koko, but must not replace the external editor for file tabs.
const EXPLORER_PREF = 'koko.env.openInExplorer'
const noEditors: Editor[] = []
const noPreferredEditor = () => null
const noInstalledEditors = () => noEditors

export function EditorAction({ local, cwd, onExplorer }: { local: boolean; cwd: string; onExplorer: () => void }) {
  const editors = useSyncExternalStore(subscribeEditors, local ? installedEditors : noInstalledEditors)
  const preferred = useSyncExternalStore(subscribeEditors, local ? defaultEditor : noPreferredEditor)
  const [explorer, setExplorer] = useState(() => load(EXPLORER_PREF, false))
  const { choices, selected } = useMemo(() => folderEditorOptions(editors, preferred, explorer), [editors, preferred, explorer])

  const open = (editor: Editor | null) => {
    if (!editor) return onExplorer()
    void openFolderInEditor(editor, cwd).catch(error => toastProblem(error, { action: `open the folder in ${editor.name}` }))
  }
  const choose = (editor: Editor | null) => {
    save(EXPLORER_PREF, !editor || undefined)
    setExplorer(!editor)
    open(editor)
  }
  const row = <DetailRow testId="environment-editor" label={`Open in ${selected?.name ?? 'Koko Explorer'}`}
    icon={selected ? editorIcons[selected.id] : DOCK_ICONS.explorer} onClick={() => open(selected)} />
  if (!choices.length) return row
  return <ToolRow row={row} label="Choose an editor" testId="environment-editor-picker" icon={N.chevronDown}>
    <MenuItem id="explorer" testId="environment-editor-explorer" label="Koko Explorer" icon={DOCK_ICONS.explorer} checked={!selected} onSelect={() => choose(null)} />
    {choices.map(editor => <MenuItem key={editor.id} id={editor.id} testId={`environment-editor-${editor.id}`} label={editor.name} icon={editorIcons[editor.id]}
      checked={selected === editor} onSelect={() => choose(editor)} />)}
  </ToolRow>
}
