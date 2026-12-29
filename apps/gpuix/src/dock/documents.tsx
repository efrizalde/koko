import { useState } from 'react'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { AlertDialog, AlertDialogClose, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { TextField } from '../kit/Field.tsx'
import { ContextMenu, MenuItem, MenuSeparator } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { webHost } from '../native/webview.ts'
import { PreviewPane } from '../preview/Preview.tsx'
import { browserSession } from '../preview/identity.ts'
import { openPreview, previewLink, previewState, setPreview } from '../preview/store.ts'
import { toastProblem } from '../problems/toast.ts'
import { getState, requireThreadClient } from '../state.ts'
import { DocumentHost, TerminalTab } from '../tabs/Body.tsx'
import { closeTerminal, openTab } from '../tabs/open.ts'
import { DiffPane } from './Diff.tsx'
import { FileViewer } from './Explorer.tsx'
import { ReviewPane } from './Review.tsx'
import { DOCK_ICONS } from './icons.ts'
import { chooseTab, closeTab, dirtyDockBuffer, dockDocument, dockTabLabel, getDock, moveTab, setDock, useDock, type DockTab } from './store.ts'
import { A } from '../motion/actionGlyphs.ts'

export function documentLabel(tab: DockTab) {
  const doc = dockDocument(tab)
  switch (doc?.kind) {
    case 'preview': return { label: 'Browser', icon: DOCK_ICONS.preview, motion: 'panelBrowser' as const }
    case 'terminal': return { label: 'Terminal', icon: DOCK_ICONS.terminal, motion: 'panelTerminal' as const }
    case 'file': return { label: doc.path.split('/').pop()!, icon: A.panelExplorer, motion: 'panelExplorer' as const }
    case 'diff': return { label: doc.path?.split('/').pop() ?? 'All changes', icon: A.panelChanges, motion: 'panelChanges' as const }
    default: return null
  }
}

export function addBrowser(id: string, source?: DockTab) {
  const tab: DockTab = `browser:${crypto.randomUUID()}`
  chooseTab(id, tab)
  if (!source) return
  const key = browserSession(id, source)
  const address = previewLink(key), state = previewState(key)
  const entry = state.entries[state.index]
  if (address) void openPreview(browserSession(id, tab), address, false, false, false, { machine: entry?.machine, proxy: entry?.proxy })
}

export function receiveTerminal(id: string, replace?: DockTab) {
  const machine = getState().selectedMachineId
  const before = getDock(id, machine)
  return (terminalId: string, remote?: string) => {
    const dock = getDock(id, machine)
    if (replace && !dock.tabs.includes(replace)) return closeTerminal(id, { kind: 'terminal', id: terminalId, machineId: remote })
    const key: DockTab = `terminal:${remote ? remote + '/' : ''}${terminalId}`
    const tabs = replace ? dock.tabs.map(tab => tab === replace ? key : tab) : [...dock.tabs, key]
    const activate = dock.tab === (replace ?? before.tab) && dock.open
    setDock(id, { tabs, tab: activate || !dock.tab || dock.tab === replace ? key : dock.tab }, machine)
  }
}
/** A new terminal in the thread's folder, or in one of its additional folders (`rootId`, #997). */
export async function addTerminal(id: string, rootId?: string) {
  const receive = receiveTerminal(id)
  try {
    const terminal = await requireThreadClient(id).call('terminals.create', { thread_id: id, cols: 100, rows: 24, ...(rootId ? { root_id: rootId } : {}) })
    receive(terminal.id)
  } catch (error) { toastProblem(error, { action: 'open a terminal' }) }
}

export function DockDocument({ thread, tab, width, preview }: { thread: Thread; tab: DockTab; width: number; preview: boolean }) {
  const doc = dockDocument(tab), id = thread.id
  if (!doc) return null
  if (doc.kind === 'preview') return <PreviewPane threadId={browserSession(id, tab)} />
  if (doc.kind === 'terminal') {
    const replace = receiveTerminal(id, tab)
    return <TerminalTab threadId={id} tab={doc} onReplace={next => replace(next, doc.machineId)} onExit={() => closeTab(id, tab)} />
  }
  const keep = () => { if (getDock(id).preview === tab) setDock(id, { preview: undefined }) }
  return <DocumentHost testId="dock-document" onUsed={preview ? keep : undefined}>
    {doc.kind === 'file' ? <FileViewer threadId={id} projectId={doc.root === 'project' ? thread.project_id : undefined} path={doc.path} instant />
      : doc.kind === 'diff' ? <DiffPane thread={thread} mode="all" path={doc.path} /> : <ReviewPane thread={thread} width={width} />}
  </DocumentHost>
}

export interface TabMenu { tab: DockTab; at: { x: number; y: number }; label: string }
export function DockTabMenu({ id, menu, dismiss }: { id: string; menu: TabMenu; dismiss: () => void }) {
  const { tab, at } = menu
  const dock = useDock(id), index = dock.tabs.indexOf(tab)
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(menu.label)
  if (index < 0) return null
  const rename = () => {
    const labels: Partial<Record<DockTab, string>> = { ...dock.labels, [tab]: dockTabLabel(name) }
    if (!labels[tab]) delete labels[tab]
    setDock(id, { labels, preview: dock.preview === tab ? undefined : dock.preview })
    dismiss()
  }
  if (editing) return <AlertDialog open onOpenChange={open => { if (!open) dismiss() }} width={360} testId="dock-rename">
    <AlertDialogHeader><AlertDialogTitle>Rename tab</AlertDialogTitle></AlertDialogHeader>
    <TextField label="Tab name" value={name} onChange={setName} testId="dock-tab-name" onKeyDown={e => { if (e.key === 'enter') rename() }} />
    <AlertDialogFooter><AlertDialogClose variant="outline">Cancel</AlertDialogClose><AlertDialogClose variant="primary" onClick={rename}>Save</AlertDialogClose></AlertDialogFooter>
  </AlertDialog>
  const doc = dockDocument(tab), session = browserSession(id, tab)
  const muted = previewState(session).muted
  const bulk = (tabs: DockTab[]) => {
    for (const key of tabs) if (!dirtyDockBuffer(id, key)) closeTab(id, key)
  }
  const saved = dock.tabs.some(key => dirtyDockBuffer(id, key))
  return <ContextMenu at={at} onClose={dismiss} testId="dock-tab-menu">
    {dock.preview === tab && <MenuItem id="keep" label="Keep open" onSelect={() => setDock(id, { preview: undefined })} />}
    {doc?.kind === 'preview' && <MenuItem id="duplicate" label="Duplicate" onSelect={() => addBrowser(id, tab)} />}
    {doc?.kind === 'preview' && webHost.available && <MenuItem id="mute" label={muted ? 'Unmute tab' : 'Mute tab'} onSelect={() => setPreview(session, { muted: !muted })} />}
    {doc && doc.kind !== 'preview' && doc.kind !== 'terminal' && <MenuItem id="main" label="Open in main" onSelect={() => openTab(id, doc)} />}
    <MenuItem id="rename" label="Rename tab…" keepOpen onSelect={() => setEditing(true)} />
    <MenuSeparator />
    <MenuItem id="left" label="Move left" disabled={index === 0} onSelect={() => moveTab(id, tab, index - 1)} />
    <MenuItem id="right" label="Move right" disabled={index === dock.tabs.length - 1} onSelect={() => moveTab(id, tab, index + 1)} />
    <MenuSeparator />
    <MenuItem id="close" label="Close tab" onSelect={() => closeTab(id, tab)} />
    <MenuItem id="others" label={saved ? 'Close other saved tabs' : 'Close others'} disabled={dock.tabs.length === 1} onSelect={() => bulk(dock.tabs.filter(key => key !== tab))} />
    <MenuItem id="after" label={saved ? 'Close saved tabs to the right' : 'Close tabs to the right'} disabled={index === dock.tabs.length - 1} onSelect={() => bulk(dock.tabs.slice(index + 1))} />
    <MenuItem id="all" label={saved ? 'Close all saved tabs' : 'Close all'} onSelect={() => bulk(dock.tabs)} />
  </ContextMenu>
}
