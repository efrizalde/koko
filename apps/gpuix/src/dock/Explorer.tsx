import { actOnThreadFile, absoluteThreadFile } from '../transcript/threadFiles.ts'
import { isPdfFile } from '../../../../packages/koko-client/src/mediaTypes.ts'
import { PdfPreview } from './PdfPreview.tsx'
import { MarkdownPreview } from './MarkdownPreview.tsx'
import { HtmlPreview, RtfPreview, SvgFilePreview, TablePreview } from './FilePreview.tsx'
import { binaryFileNote, breakablePath, fileSizeLabel, isZipContainer, middleTruncateName, opensOutsideOnOpen, previewKind } from './previewFiles.ts'
import { useBoxWidth } from '../usage/useBoxWidth.ts'
import { VirtualCode, type SyntaxDocument } from '../native/syntax.tsx'
import { acquireSyntax, cachedRead, forgetRead, peekSyntax, rememberRead } from './fileCache.ts'
import { adoptRead, bufferKey, discardBuffer, EDITABLE_BYTES, getBuffer, noteFileReloading, noteGone, openBuffer, overwriteBuffer, readFile, releaseBuffer, reloadBuffer, saveBuffer, setBufferText, useBufferState, type FileRoot } from './fileBuffers.ts'
import { DISK_POLL_MS, DISK_POLL_SEARCH_TICKS, refreshDirs, sameEntries, samePaths } from './diskRefresh.ts'
import { leaveNotice } from './leaveGuard.ts'
import { contentSearchSpoken } from './contentSearchStatus.ts'
import { FILE_SEARCH_LIMIT, fileSearchSpoken } from './fileSearchStatus.ts'
import { flushAutosaves, setFileViewVisible } from './autosave.ts'
import { FileEditor, type FileEditorHandle } from './FileEditor.tsx'
import { FileQuoteBar, type FileLineSelection } from './FileQuoteBar.tsx'
import { previewLineSelection, type LineSelection } from './fileQuoteSelection.ts'
import { defaultEditor, installedEditors, openInEditor, type Editor } from './editors.ts'
import { setWrapLines, useWrapLines } from './filePrefs.ts'
import { DocumentKeys, type DocumentKey } from '../tabs/hidden.ts'
import { isWindowVisible } from '../native/visibility.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { useGpuix, useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ArchiveListing, FileContentMatch, FileEntry, FilesReadResult, ThreadRoot } from '../../../../packages/koko-client/src/types.ts'
import { FILES_SEARCH_CONTENT_FEATURE, PROJECT_ROOTS_FILES_FEATURE } from '../../../../packages/koko-client/src/types.ts'
import { PickerChip } from '../kit/PickerChip.tsx'
import { G } from '../composer/glyphs.ts'
import { folderFile } from './folders.ts'

import { ISLAND } from '../MatrixLoader.tsx'
import { asError, problemOf } from '../../../../packages/koko-client/src/problem.ts'
import { directoryMissKey, permanentMissKind, sharedNegativeCache } from '../../../../packages/koko-client/src/negativeCache.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { N } from '../nav/glyphs.ts'
import { ContextMenu, Menu, MenuCheckboxItem, MenuItem, MenuLabel, MenuSeparator, MenuSub, Tip } from '../nav/overlay.tsx'
import { sendTargets } from '../../../../packages/koko-client/src/machineUtilities.ts'
import { useMachines } from '../machines/index.ts'
import { sendPath } from '../machines/utilities.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Button } from '../kit/Button.tsx'
import { callThread, machineOfThreadId, ownProjectId, threadClientOrNull, useApp } from '../state.ts'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { copyText } from '../transcript/store.ts'
import { controlsFor } from '../kit/controls.ts'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { Rise } from '../motion/kit.tsx'
import { LoadingLines } from './loading.tsx'
import { foldsCase, takeExplorerSelection, useExplorerSelection, type ExplorerRootKind } from './explorerSelection.ts'
import { openTab } from '../tabs/open.ts'
import { openDockFile } from './store.ts'
import { DockEmpty, ErrorLine } from './parts.tsx'
import { MotionFileTreeRows, type TreeRow } from './MotionFileTree.tsx'
import { TREE_ROW_HEIGHT, TREE_WINDOW_THRESHOLD, treeWindowRange } from './fileTreeMotion.ts'
import { osLabels, revealQuietly } from '../platform/os.ts'
import { publishSurfaceReference } from '../nav/copySurface.ts'
import { isOtherCommand, isPrimary } from '../platform/keys.ts'
import { chordCaps, useCommandChord } from '../nav/keybindings.ts'
import { listScrollTop } from '../native/listScroll.ts'
import { A } from '../motion/actionGlyphs.ts'

type Listing = FileEntry[] | 'loading' | 'error'
// Reuse the native row geometry/input path used by the PR viewports. Paint,
// hit testing and selection are rebuilt at the current scroll offset.
const EXPLORER_SCROLL_LAYOUT = { cacheLayout: true, cache: 'fill' as const }
/** `rootKind` `thread`: a worktree thread's Explorer lists that thread's folder (`files.list` with `thread_id`) and opens its files as
 * `root: 'thread'` tabs, so it shows the files its agent is changing. The Dock remounts the Explorer when the root changes. */
/**
 * The Explorer, with a switcher when the thread was given additional folders (#997): Main shows the workspace as before;
 * a folder lists and searches that folder (`root_id`), and its files open read-only through the thread's own link path.
 */
export function Explorer(props: { projectId: string; thread: { id: string; project_id: string; ownProjectId?: string }; rootKind?: ExplorerRootKind; width: number }) {
  const given = useApp((s) => s.threads.find((t) => t.id === props.thread.id)?.roots) ?? NO_ROOTS
  // A daemon from before folder files lists only Main.
  const roots = threadClientOrNull(props.thread.id)?.info?.features?.includes(PROJECT_ROOTS_FILES_FEATURE) ? given : NO_ROOTS
  const [rootId, setRootId] = useState<string | null>(null)
  const folder = roots.find((root) => root.root_id === rootId) ?? null
  const switcher = roots.length ? <FolderSwitcher threadId={props.thread.id} roots={roots} folder={folder} onPick={setRootId} /> : null
  return <ExplorerTree key={folder?.root_id ?? 'main'} {...props} folder={folder} switcher={switcher} />
}

const NO_ROOTS: ThreadRoot[] = []


function FolderSwitcher({ threadId, roots, folder, onPick }: { threadId: string; roots: ThreadRoot[]; folder: ThreadRoot | null; onPick: (rootId: string | null) => void }) {
  return (
    <Menu
      testId="dock-file-folders"
      side="bottom"
      align="start"
      sideOffset={6}
      width={260}
      trigger={(open) => <PickerChip bare icon={A.foldersPicker} motion="foldersPicker" open={open} truncate maxWidth={140} label={`Folder: ${folder?.alias ?? 'Main'}`}>{folder?.alias ?? 'Main'}</PickerChip>}
    >
      <MenuLabel>Folders in this chat</MenuLabel>
      <MenuItem id="main" label="Main" description="The chat’s working folder" checked={!folder} onSelect={() => onPick(null)} />
      {roots.map((root) => (
        <MenuItem key={root.root_id} id={root.root_id} testId={`dock-file-folder-${root.alias}`} label={root.alias} description={`${root.access === 'read_write' ? 'Can edit' : 'Read-only'} · ${root.effective_path}`} checked={folder?.root_id === root.root_id} onSelect={() => onPick(root.root_id)} />
      ))}
      {folder && <MenuSeparator />}
      {folder && <MenuItem id="terminal" icon={G.terminal} label={`Open a terminal in ${folder.alias}`} onSelect={() => void import('./documents.tsx').then((dock) => dock.addTerminal(threadId, folder.root_id))} />}
    </Menu>
  )
}

function ExplorerTree({ projectId, thread, rootKind = 'project', width, folder, switcher }: { projectId: string; thread: { id: string; project_id: string; ownProjectId?: string }; rootKind?: ExplorerRootKind; width: number; folder: ThreadRoot | null; switcher: ReactNode }) {
  // Where listings and searches look: the chosen folder of the thread, the thread's workspace, or the project.
  const scope = folder ? { thread_id: thread.id, root_id: folder.root_id } : rootKind === 'thread' ? { thread_id: thread.id } : {}
  const t = useTheme()
  const { renderer } = useGpuix()
  const tree = useRef<PublicInstance | null>(null)
  const treeList = useRef<PublicInstance | null>(null)
  const [focus, setFocus] = useState(0)
  const [treeWindow, setTreeWindow] = useState({ start: 0, end: 128 })
  const typeAhead = useRef({ value: '', at: 0 })
  const [listings, setListings] = useState<Record<string, Listing>>({})
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<string[] | null>(null)
  // Which query the rows on screen belong to, so the spoken count never
  // names the previous search while the next one is still out.
  const [resultsQuery, setResultsQuery] = useState('')
  const [searchFailed, setSearchFailed] = useState(false)
  // Text mode searches file contents on the daemon, streamed in batches.
  // An older daemon without the feature keeps the plain file search.
  const canText = !!threadClientOrNull(thread.id)?.info?.features?.includes(FILES_SEARCH_CONTENT_FEATURE)
  const [mode, setMode] = useState<'files' | 'text'>('files')
  const textMode = canText && mode === 'text'
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [content, setContent] = useState<{ matches: FileContentMatch[]; done: boolean; capped: boolean; skippedBinary: number; skippedLarge: number } | null>(null)
  const [contentFailed, setContentFailed] = useState(false)
  const contentRun = useRef(0)
  const selectionRequest = useExplorerSelection(), threadId = useApp(s => s.selectedId)
  const reveal = useRef<string | null>(null)
  const [menu, setMenu] = useState<{ row: TreeRow; at: { x: number; y: number } } | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
    const [error, setError] = useState<Error | null>(null)
  const requested = useRef(new Set<string>())
  const live = useRef(true)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  // Folders and files "Show in Koko Explorer" asked for that a listing leaves out (dist, build, target, dot-folders…): the daemon
  // lists such a folder when asked by name, it only never offers it as a child, so the tree adds the row itself.
  const [pinned, setPinned] = useState<Record<string, 'directory' | 'file'>>({})
  const fetchDir = useCallback((dir: string, explicit = false): Promise<FileEntry[]> => {
    // A deleted or denied directory is remembered at directory level for a short window (#479),
    // scoped to this account, device and normalized path: remounts serve the error instead of
    // re-probing, while Retry and "Show in Koko Explorer" (explicit) always probe again.
    const account = activeEnvironment().id
    const root = folder ? `${ownProjectId(thread)}/${thread.id}/folder:${folder.root_id}` : rootKind === 'thread' ? `${ownProjectId(thread)}/${thread.id}` : ownProjectId(thread)
    const missKey = directoryMissKey(machineOfThreadId(thread.id) ?? 'local', `${root}/${dir}`)
    const remembered = sharedNegativeCache.lookup(account, missKey, explicit)
    if (remembered) {
      const failure = Object.assign(Error(remembered.kind === 'permission' ? 'Permission denied' : 'No such directory'), {
        data: { problem: { kind: remembered.kind, detail: dir || root } },
      })
      if (live.current) { setError(failure); setListings((previous) => ({ ...previous, [dir]: 'error' })) }
      return Promise.reject(failure)
    }
    const probe = sharedNegativeCache.begin(account)
    setListings((previous) => ({ ...previous, [dir]: 'loading' }))
    // `callThread` rejects for an away machine ("SatyaMas is offline" in the tree's error) instead of throwing into the dock.
    return callThread(thread.id, 'files.list', { project_id: ownProjectId(thread), path: dir, ...scope }).then((result) => {
      sharedNegativeCache.forget(account, missKey)
      if (live.current) setListings((previous) => ({ ...previous, [dir]: result.entries }))
      return result.entries
    }, (e) => {
      const miss = permanentMissKind(e)
      if (miss) sharedNegativeCache.record(probe, missKey, miss)
      if (live.current) { setError(asError(e)); setListings((previous) => ({ ...previous, [dir]: 'error' })) }
      throw e
    })
  }, [thread.id, ownProjectId(thread), rootKind])
  const load = useCallback((dir: string, retry = false) => {
    if (!retry && requested.current.has(dir)) return
    requested.current.add(dir)
    void fetchDir(dir, retry).catch(() => {})
  }, [fetchDir])
  useEffect(() => { load('') }, [load])
  // Follow the checkout on disk (#591): re-list the root and the expanded folders on the file
  // editor's cadence, so a tag hop, a same-branch reset or a pull re-lists the tree without typing.
  // Listings compare by identity first, so an unchanged checkout re-renders nothing and focus,
  // selection and scroll stay; a failed re-list keeps the old rows quietly for the next tick.
  // Search results follow on a slower tick (search rebuilds the daemon's file index).
  const diskState = useRef({ listings, expanded, pinned, query, results })
  diskState.current = { listings, expanded, pinned, query, results }
  useEffect(() => {
    let busy = false, ticks = 0
    const timer = setInterval(() => {
      if (busy || !live.current || !isWindowVisible()) return
      busy = true
      ticks++
      const { listings: current, expanded: open, pinned: pins, query: searching, results: found } = diskState.current
      const dirs = refreshDirs(current, open, new Set(Object.keys(pins)))
      void (async () => {
        const changed: Record<string, FileEntry[]> = {}
        for (const dir of dirs) {
          const account = activeEnvironment().id
          const root = folder ? `${ownProjectId(thread)}/${thread.id}/folder:${folder.root_id}` : rootKind === 'thread' ? `${ownProjectId(thread)}/${thread.id}` : ownProjectId(thread)
          const missKey = directoryMissKey(machineOfThreadId(thread.id) ?? 'local', `${root}/${dir}`)
          if (sharedNegativeCache.lookup(account, missKey)) continue
          const probe = sharedNegativeCache.begin(account)
          try {
            const result = await callThread(thread.id, 'files.list', { project_id: ownProjectId(thread), path: dir, ...scope })
            sharedNegativeCache.forget(account, missKey)
            const before = diskState.current.listings[dir]
            if (!Array.isArray(before) || !sameEntries(before, result.entries)) changed[dir] = result.entries
          } catch (e) {
            const miss = permanentMissKind(e)
            if (miss) sharedNegativeCache.record(probe, missKey, miss)
            /* keep the old rows; the next tick retries */
          }
          if (!live.current) return
        }
        if (Object.keys(changed).length) {
          setListings((previous) => ({ ...previous, ...changed }))
          if (changed[''] && diskState.current.listings[''] === 'error') setError(null)
        }
        if (searching.trim() && found && ticks % DISK_POLL_SEARCH_TICKS === 0) {
          // Search shares the root listing's miss window (#479): a deleted or denied folder is not
          // re-probed by the search timer either. Typing a search stays an explicit action and asks.
          const account = activeEnvironment().id
          const root = folder ? `${ownProjectId(thread)}/${thread.id}/folder:${folder.root_id}` : rootKind === 'thread' ? `${ownProjectId(thread)}/${thread.id}` : ownProjectId(thread)
          const missKey = directoryMissKey(machineOfThreadId(thread.id) ?? 'local', `${root}/`)
          if (!sharedNegativeCache.lookup(account, missKey)) {
            try {
              const result = await callThread(thread.id, 'files.search', { project_id: ownProjectId(thread), query: searching.trim(), limit: FILE_SEARCH_LIMIT, ...scope })
              if (live.current && diskState.current.query === searching && !samePaths(diskState.current.results ?? [], result.files)) { setResults(result.files); setResultsQuery(searching.trim()) }
            } catch { /* keep the old results; the listing poll records a permanent miss */ }
          }
        }
      })().finally(() => { busy = false })
    }, DISK_POLL_MS)
    return () => clearInterval(timer)
  }, [thread.id, ownProjectId(thread), rootKind])
  useEffect(() => {
    if (!selectionRequest || !threadId) return
    const request = takeExplorerSelection(threadId, projectId)
    if (!request) return
    setQuery('')
    void (async () => {
      // Walk the path folder by folder: each name takes the case the listing has (Windows and macOS ignore case), and a name the
      // listing omits is pinned so the row exists.
      const folds = foldsCase(request.root), same = (a: string, b: string) => a === b || (folds && a.toLowerCase() === b.toLowerCase())
      const parts = request.path.split('/'), real: string[] = [], pins: Record<string, 'directory' | 'file'> = {}
      try {
        for (const [index, part] of parts.entries()) {
          const dir = real.join('/'), last = index === parts.length - 1
          requested.current.add(dir)
          const entries = await fetchDir(dir, true)
          const entry = entries.find(e => e.name === part) ?? entries.find(e => same(e.name, part))
          // A listing hides dot-names and some folders, never an ordinary file: that one is gone.
          if (!entry && last && !part.startsWith('.')) { toast(`Couldn’t find ${part} in the ${rootKind === 'thread' ? 'worktree' : 'project'}. It may have been moved or deleted.`); return }
          real.push(entry?.name ?? part)
          if (!entry) pins[real.join('/')] = last ? 'file' : 'directory'
        }
      } catch (e) {
        if (live.current) toastProblem(e, { action: 'show the file in Koko Explorer' })
        return
      }
      if (!live.current) return
      const path = real.join('/'), ancestors = real.slice(0, -1).map((_, i) => real.slice(0, i + 1).join('/'))
      setPinned(previous => ({ ...previous, ...pins }))
      setSelected(path); reveal.current = path
      setExpanded(previous => new Set([...previous, ...ancestors]))
    })()
  }, [selectionRequest, threadId, projectId, fetchDir])
  useEffect(() => {
    let current = true
    if (textMode || !query.trim()) { setResults(null); setSearchFailed(false); return }
    setSearchFailed(false)
    const timer = setTimeout(() => {
      void callThread(thread.id, 'files.search', { project_id: ownProjectId(thread), query: query.trim(), limit: FILE_SEARCH_LIMIT, ...scope }).then((result) => { if (current) { setResults(result.files); setResultsQuery(query.trim()) } }, (e) => { if (current) { setSearchFailed(true); setError(asError(e)) } })
    }, 200)
    return () => { current = false; clearTimeout(timer) }
  }, [query, textMode, thread.id, ownProjectId(thread), rootKind])
  // Content search: ask for capped batches until done, the cap, or Stop.
  // A new query, toggle, or mode supersedes the run; its late batches drop.
  useEffect(() => {
    const run = ++contentRun.current
    if (!textMode || !query.trim()) { setContent(null); setContentFailed(false); return }
    setContentFailed(false)
    setContent({ matches: [], done: false, capped: false, skippedBinary: 0, skippedLarge: 0 })
    const timer = setTimeout(() => {
      void (async () => {
        let cursor: string | undefined
        let found: FileContentMatch[] = []
        let skippedBinary = 0, skippedLarge = 0
        try {
          for (;;) {
            const batch = await callThread(thread.id, 'files.search_content', {
              project_id: ownProjectId(thread), query: query.trim(), case_sensitive: caseSensitive,
              whole_word: wholeWord, limit: 100, panel: `explorer-content:${thread.id}`,
              ...(cursor ? { cursor } : {}), ...scope,
            })
            if (contentRun.current !== run) return
            found = [...found, ...batch.matches]
            skippedBinary += batch.skipped_binary ?? 0
            skippedLarge += batch.skipped_large ?? 0
            cursor = batch.next_cursor
            const capped = found.length >= CONTENT_MATCH_CAP && !!cursor
            setContent({ matches: found.slice(0, CONTENT_MATCH_CAP), done: !cursor || capped, capped, skippedBinary, skippedLarge })
            if (!cursor || capped) return
          }
        } catch (e) {
          if (contentRun.current === run) { setContent((previous) => previous ? { ...previous, done: true } : previous); setContentFailed(true); setError(asError(e)) }
        }
      })()
    }, 300)
    return () => clearTimeout(timer)
  }, [query, textMode, caseSensitive, wholeWord, thread.id, ownProjectId(thread), rootKind, folder])
  const rows = useMemo(() => {
    if (results) return results.map((path, index): TreeRow => ({ key: path, path, name: path, kind: 'file', depth: 0, position: index + 1, setSize: results.length }))
    const out: TreeRow[] = []
    const append = (dir: string, depth: number) => {
      const listing = listings[dir]
      if (!Array.isArray(listing)) { out.push({ key: `${dir}:state`, path: dir, depth, kind: listing ?? 'loading', name: listing === 'error' ? 'Couldn’t read this folder · Retry' : 'Loading…', position: 1, setSize: 1 }); return }
      const present = new Set(listing.map(e => e.path))
      const extra = Object.entries(pinned).filter(([path]) => !present.has(path) && (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '') === dir)
        .map(([path, kind]): FileEntry => ({ name: path.slice(path.lastIndexOf('/') + 1), path, kind, size: null }))
      const entries = extra.length ? [...listing, ...extra] : listing
      if (!entries.length) out.push({ key: `${dir}:empty`, path: dir, depth, kind: 'empty', name: 'Empty folder', position: 1, setSize: 1 })
      const sorted = [...entries].sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name))
      for (const [index, file] of sorted.entries()) {
        out.push({ key: file.path, path: file.path, name: file.name, kind: file.kind, depth, position: index + 1, setSize: sorted.length })
        if (file.kind === 'directory' && expanded.has(file.path)) append(file.path, depth + 1)
      }
    }
    append('', 0)
    return out
  }, [listings, expanded, results, pinned])
  // Folders whose listing is still being read show a spinner in their chevron slot (after 150 ms).
  const loadingDirs = useMemo(() => new Set(Object.entries(listings).filter(([, value]) => value === 'loading').map(([dir]) => dir)), [listings])
  // ⌘⇧C (#332): the focused row's absolute path is this panel's reference.
  useEffect(() => {
    const row = rows[focus]
    const absolute = row && (row.kind === 'file' || row.kind === 'directory') ? absoluteThreadFile(thread.id, row.path, rootKind) : null
    publishSurfaceReference(`explorer:${thread.id}`, absolute && row ? { kind: row.kind === 'directory' ? 'folder-path' : 'file-path', text: absolute } : null)
  }, [rows, focus, thread.id, rootKind])
  useEffect(() => () => publishSurfaceReference(`explorer:${thread.id}`, null), [thread.id])
  const virtualTree = rows.length > TREE_WINDOW_THRESHOLD
  const TreeHost = virtualTree ? 'virtual-list' : 'div'
  useEffect(() => { setTreeWindow({ start: 0, end: 128 }) }, [virtualTree, results])
  const scrollToRow = useCallback((index: number) => {
    const id = treeList.current?.id
    if (id == null) return
    if (virtualTree) { setTreeWindow(previous => treeWindowRange(rows.length, index, index + 1, previous)); renderer?.scrollToItem?.(id, index); return }
    const bounds = renderer?.getElementBounds?.(id), offset = renderer?.getScrollOffset?.(id)
    if (!bounds) return
    const top = -(offset?.[1] ?? 0), target = index * TREE_ROW_HEIGHT
    if (target < top) renderer?.scrollTo?.(id, 0, -target)
    else if (target + TREE_ROW_HEIGHT > top + bounds.height) renderer?.scrollTo?.(id, 0, -(target + TREE_ROW_HEIGHT - bounds.height))
  }, [renderer, virtualTree, rows.length])
  useEffect(() => {
    if (!reveal.current) return
    const index = rows.findIndex(row => row.path === reveal.current && row.kind === 'file')
    if (index < 0 || !treeList.current) return
    setFocus(index); scrollToRow(index); reveal.current = null
  }, [rows, scrollToRow])
  const activate = useCallback((row: TreeRow, keep = false) => {
    reveal.current = null
    if (row.kind === 'directory') {
      setExpanded((previous) => { const next = new Set(previous); if (next.has(row.path)) next.delete(row.path); else next.add(row.path); return next })
      load(row.path)
    } else if (row.kind === 'error') { setError(null); load(row.path, true) }
    else if (row.kind !== 'loading' && row.kind !== 'empty') {
      setSelected(row.path)
      if (threadId) openDockFile(threadId, folder ? `file:thread:${folderFile(folder, row.path)}` : `file:${rootKind}:${row.path}`, !keep)
    }
  }, [load, threadId, rootKind, folder])
  // How the last file was chosen: Enter/Space opens it without the pane entrance (keyboard actions are instant); a click plays it.
  const byKey = useRef(false)
  const activateRow = useCallback((row: TreeRow, index: number, clicks = 1) => {
    byKey.current = false
    setFocus(index); activate(row, clicks >= 2)
    if (tree.current) renderer?.focusElement?.(tree.current.id)
  }, [activate, renderer])
  return <div style={{ display: 'flex', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, position: 'relative' }}>
      {/* Never shrinks: a long tree squeezed this row until the field hung over the first rows (ADE-60). */}
      <div {...ISLAND} style={{ display: 'flex', width: '100%', height: 44, flexShrink: 0, alignItems: 'center', padding: 8 }}>
        {switcher}
        <SearchField testId="dock-file-search" placeholder={textMode ? 'Search text…' : folder ? `Search ${folder.alias}…` : 'Search files…'} label={textMode ? 'Search text' : 'Search files'} value={query} onChange={setQuery} width="100%" />
      </div>
      {canText && <div style={{ display: 'flex', width: '100%', flexShrink: 0, alignItems: 'center', gap: 6, paddingLeft: 8, paddingRight: 8, paddingBottom: 6 }}>
        <Segmented size="sm" testId="dock-search-mode" aria-label="Search mode" value={mode} onChange={(value) => setMode(value === 'text' ? 'text' : 'files')} options={[{ value: 'files', label: 'Files' }, { value: 'text', label: 'Text' }]} />
        {textMode && <>
          <SearchToggle testId="dock-search-case" label="Aa" title="Match case" active={caseSensitive} onClick={() => setCaseSensitive((value) => !value)} />
          <SearchToggle testId="dock-search-word" label="Word" title="Whole word" active={wholeWord} onClick={() => setWholeWord((value) => !value)} />
        </>}
      </div>}
      {!textMode && <div testId="dock-file-search-announcer" role="status" aria-live="polite" aria-label={fileSearchSpoken({ query, settledQuery: resultsQuery, count: results?.length ?? null, failed: searchFailed })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />}
      <ErrorLine error={error} action="read the project files" retry={() => { setError(null); load('', true) }} projectId={ownProjectId(thread)} />
      {textMode && query.trim() ? <ContentResults
        content={content}
        failed={contentFailed}
        onStop={() => { contentRun.current++; setContent((previous) => previous ? { ...previous, done: true } : previous) }}
        onOpen={(match) => { if (threadId) openTab(threadId, folder ? { kind: 'file', root: 'thread', path: folderFile(folder, match.path), line: match.line } : { kind: 'file', root: rootKind, path: match.path, line: match.line }) }}
      /> : null}
      <div ref={tree} testId="dock-file-tree-focus" tabIndex={0} role="tree" aria-label="Project files" style={{ display: textMode && query.trim() ? 'none' : 'flex', width: '100%', flexGrow: 1, minHeight: 0 }} onKeyDown={event => {
        byKey.current = true
        const index = Math.min(focus, rows.length - 1), row = rows[index]
        if (!row || !event.key || event.modifiers?.cmd || event.modifiers?.ctrl || event.modifiers?.alt) return
        let next = index
        if (event.key === 'down') next = Math.min(rows.length - 1, index + 1)
        else if (event.key === 'up') next = Math.max(0, index - 1)
        else if (event.key === 'pagedown' || event.key === 'pageup') { const bounds = tree.current && renderer?.getElementBounds?.(tree.current.id); const page = Math.max(1, Math.floor((bounds?.height ?? 280) / TREE_ROW_HEIGHT)); next = Math.max(0, Math.min(rows.length - 1, index + (event.key === 'pagedown' ? page : -page))) }
        else if (event.key === 'home') next = 0
        else if (event.key === 'end') next = rows.length - 1
        else if (event.key === 'right') { if (row.kind === 'directory' && !expanded.has(row.path)) activate(row); else if (row.kind === 'directory') next = Math.min(rows.length - 1, index + 1) }
        else if (event.key === 'left') { if (row.kind === 'directory' && expanded.has(row.path)) activate(row); else { for (let i = index - 1; i >= 0; i--) if (rows[i]!.depth < row.depth) { next = i; break } } }
        else if (event.key === 'enter' || event.key === 'space') activate(row, true)
        else if (event.key.length === 1) {
          const now = Date.now(), previous = typeAhead.current
          const value = (now - previous.at < 700 ? previous.value : '') + event.key.toLocaleLowerCase()
          const prefix = [...value].every(char => char === value[0]) ? value[0]! : value
          typeAhead.current = { value, at: now }
          for (let step = 1; step <= rows.length; step++) { const i = (index + step) % rows.length; if (rows[i]!.name.toLocaleLowerCase().startsWith(prefix)) { next = i; break } }
        } else return
        setFocus(next)
        scrollToRow(next)
      }}>
      <TreeHost ref={treeList} testId="dock-file-tree" {...(virtualTree ? { ...EXPLORER_SCROLL_LAYOUT, estimatedItemHeight: TREE_ROW_HEIGHT, overdraw: 0, onVisibleRange: (event: { startIndex?: number; endIndex?: number }) => {
        setTreeWindow(previous => treeWindowRange(rows.length, event.startIndex ?? 0, event.endIndex ?? 0, previous))
      } } : {})} style={{ display: 'flex', flexDirection: 'column', width: '100%', flexGrow: 1, minHeight: 0, overflowY: virtualTree ? undefined : 'scroll', overflowX: 'hidden' }}>
        <MotionFileTreeRows rows={rows} open={expanded} loading={loadingDirs} selected={selected} focus={focus} virtual={virtualTree} window={virtualTree ? treeWindow : undefined} search={results !== null} activate={activateRow} context={(row, at) => { if (row.kind === 'file' || row.kind === 'directory') setMenu({ row, at }) }} />
      </TreeHost>
      </div>
      {menu && <ContextMenu at={menu.at} onClose={() => setMenu(null)} testId="dock-file-menu">
        {menu.row.kind === 'file' && threadId && <MenuItem id="open-new-tab" label="Open in new tab" testId="dock-file-open-new-tab" onSelect={() => { setSelected(menu.row.path); openDockFile(threadId, folder ? `file:thread:${folderFile(folder, menu.row.path)}` : `file:${rootKind}:${menu.row.path}`) }} />}
        {menu.row.kind === 'file' && threadId && <MenuItem id="open-main" label="Open in main" onSelect={() => openTab(threadId, folder ? { kind: 'file', root: 'thread', path: folderFile(folder, menu.row.path) } : { kind: 'file', root: rootKind, path: menu.row.path })} />}
        {/* `files.send` reads the project's checkout, so a worktree's or another folder's row would send the main checkout's file of that name. */}
        <SendToMenu thread={rootKind === 'project' && !folder ? thread : undefined} path={menu.row.path} />
        {menu.row.kind === 'file' && threadId && <MenuItem id="copy-file" testId="dock-file-copy-file" label="Copy file" onSelect={() => void actOnThreadFile(threadId, (folder ? absoluteThreadFile(threadId, folderFile(folder, menu.row.path)) : absoluteThreadFile(threadId, menu.row.path, rootKind)) ?? menu.row.path, 'copy')} />}
        <MenuItem id="relative" label="Copy relative path" onSelect={() => copyText(menu.row.path)} />
      </ContextMenu>}
    </div>
  </div>
}

/**
 * A file tab's body (ADE-54, editable since ADE-61): a project file (`projectId`, `files.read` / `files.write`) or a path a chat
 * names (`threadId`, `threads.files.*`, relative to the thread's folder). A text file up to 2 MB opens in the editor; larger,
 * truncated or binary files are read-only. `line` brings that line into view. The file is checked for changes on disk every
 * 2 s while the tab shows, read-only files included (#591): a clean buffer follows the checkout, a dirty one shows
 * "Changed on disk." with Overwrite / Reload, and a deleted file shows as gone.
 */
export const FileViewer = memo(function FileViewer({ projectId, threadId, path, line, instant = false }: { projectId?: string; threadId?: string; path: string; line?: number; instant?: boolean }) {
  const t = useTheme()
  const copySurfaceChord = useCommandChord('copy-surface')
  const owner = projectId ? `p:${projectId}` : `t:${threadId}`
  // Decided when the viewer mounts: the loaded file enters as `t-pane` unless it was opened from the keyboard or is cached.
  const [play] = useState(() => !instant && !cachedRead(owner, path))
  const kind = previewKind(path)
  const isPdf = isPdfFile(path)
  const project = useApp((s) => s.projects.find((p) => p.id === projectId))
  const thread = useApp((s) => threadId ? s.threads.find((th) => th.id === threadId) : undefined)
  const absolutePath = threadId ? absoluteThreadFile(threadId, path, projectId ? 'project' : 'thread') : project ? `${project.path}/${path}` : null
  // A project root is read through the machine of the thread that shows it.
  const root = useMemo<FileRoot | null>(() => projectId ? { projectId, ...(threadId ? { threadId } : {}) } : threadId ? { threadId } : null, [projectId, threadId])
  const key = root ? bufferKey(root, path) : null
  // A file shown before (`fileCache.ts`) draws at once and is re-read behind it; an unchanged read keeps the same object, so its
  // syntax document is not rebuilt.
  const [file, setFile] = useState<FilesReadResult | null>(() => cachedRead(owner, path) ?? null)
  const [error, setError] = useState<Error | null>(null)
  const errorRef = useRef(error)
  errorRef.current = error
  const [preview, setPreview] = useState(() => !!kind)
  useEffect(() => { setPreview(!!previewKind(path)) }, [path])
  const [reload, setReload] = useState(0)
  const [pdfReload, setPdfReload] = useState(0)
  // An explicit reload reads the file again: the tab's close slot spins until the read lands.
  const reloadFile = useCallback(() => { if (key) noteFileReloading(key, true); setReload((n) => n + 1) }, [key])
  const editable = !!file && !file.binary && !file.truncated && !file.read_only && file.size <= EDITABLE_BYTES
  const buffer = useBufferState(key)
  // Reload discards the draft: the first click arms its confirmation, the second reloads (#296).
  const [confirmReload, setConfirmReload] = useState(false)
  // The held file whose outside open is in flight (a remote file downloads first).
  const [openingOutside, setOpeningOutside] = useState<string | null>(null)
  useEffect(() => { if (!buffer?.conflict && !buffer?.gone) setConfirmReload(false) }, [buffer?.conflict, buffer?.gone])
  const editor = useRef<FileEditorHandle | null>(null)
  const wrap = useWrapLines()
  // A line selection in the editor or read-only preview offers Quote / Comment (#411).
  const [lineSelection, setLineSelection] = useState<FileLineSelection | null>(null)
  const noteLineSelection = useCallback((selection: (LineSelection & { x: number; y: number }) | null) => {
    setLineSelection(selection ? { ...selection, path, root: projectId ? 'project' : 'thread' } : null)
  }, [path, projectId])
  useEffect(() => { setLineSelection(null) }, [path])
  useEffect(() => {
    if (isPdf || !root || !key) return
    let current = true
    setError(null)
    void readFile(root, path).then((result) => {
      if (!current) return
      const cached = cachedRead(owner, path)
      const same = cached && cached.content === result.content && cached.truncated === result.truncated && cached.binary === result.binary && cached.encoding === result.encoding && JSON.stringify(cached.archive ?? null) === JSON.stringify(result.archive ?? null)
      if (!same) rememberRead(owner, path, result)
      setFile(same ? cached : result)
      if (result.binary || result.truncated || result.read_only || result.size > EDITABLE_BYTES) return
      const before = getBuffer(key)
      openBuffer(root, path, result)
      if (before) { const shown = adoptRead(key, result); if (shown != null) editor.current?.replace(shown) }
    }, (e) => {
      if (!current) return
      // The checkout deleted this file: forget the cached text so it cannot show again, keep any
      // dirty edits behind the gone notice, and say so instead of showing the old commit's text.
      if (problemOf(e)?.kind === 'not_found') { forgetRead(owner, path); noteGone(key); if (!getBuffer(key)?.dirty) setFile(null) }
      setError(asError(e))
    }).finally(() => { if (key) noteFileReloading(key, false) })
    return () => { current = false }
  }, [isPdf, owner, root, key, path, reload])
  // Changes on disk (an agent edited the file, or the checkout moved, #591): a cheap version check
  // every 2 s while this tab shows and the window is visible, for read-only and binary files too.
  // A clean buffer follows the disk, a dirty one keeps its edits and shows the conflict, and a file
  // the checkout deleted shows as gone instead of the old commit's text; an unchanged version is a
  // no-op, so the caret and scroll never move when the commit does not change.
  const fileRef = useRef(file)
  fileRef.current = file
  useEffect(() => {
    if (isPdf || !root || !key) return
    let current = true, busy = false
    const timer = setInterval(() => {
      const known = getBuffer(key), shownFile = fileRef.current
      if (busy || known?.saving || !isWindowVisible() || (!known && !shownFile && problemOf(errorRef.current)?.kind !== 'not_found')) return
      busy = true
      void readFile(root, path, known?.version ?? shownFile?.version).then((result) => {
        if (!current || result.unchanged) return
        const editableNow = !result.binary && !result.truncated && !result.read_only && result.size <= EDITABLE_BYTES
        const beforeFile = fileRef.current
        const sameShown = beforeFile && beforeFile.content === result.content && beforeFile.binary === result.binary && beforeFile.truncated === result.truncated && beforeFile.size === result.size && beforeFile.read_only === result.read_only && beforeFile.encoding === result.encoding && JSON.stringify(beforeFile.archive ?? null) === JSON.stringify(result.archive ?? null)
        if (editableNow) {
          const before = getBuffer(key)
          openBuffer(root, path, result)
          if (before) { const shown = adoptRead(key, result); if (shown != null) editor.current?.replace(shown) }
          rememberRead(owner, path, result)
          if (!sameShown) setFile(result)
          setError(null)
        } else if (!getBuffer(key)?.dirty) {
          // Became binary, truncated or read-only in the new checkout: show that, not the old text.
          rememberRead(owner, path, result)
          if (!sameShown) setFile(result)
          setError(null)
        }
        // Dirty edits against a now-binary file stay in the editor; saving is version-guarded and
        // meets the conflict there, never overwriting the checkout silently.
      }, (e) => {
        if (!current || problemOf(e)?.kind !== 'not_found') return
        forgetRead(owner, path)
        noteGone(key)
        if (!getBuffer(key)?.dirty) { setFile(null); setError(asError(e)) }
      }).finally(() => { busy = false })
    }, DISK_POLL_MS)
    return () => { current = false; clearInterval(timer) }
  }, [isPdf, root, key, path, owner])
  // A clean buffer goes with its tab; unsaved edits stay until saved or discarded. Leaving the file view (another
  // tab, thread, or project) flushes a pending autosave now instead of waiting out its delay (#336). While the
  // view is mounted its error line is the autosave failure notice, so the toast stays quiet.
  useEffect(() => {
    if (!key) return
    setFileViewVisible(key, true)
    return () => { setFileViewVisible(key, false); void flushAutosaves([key]); releaseBuffer(key) }
  }, [key])
  const save = useCallback(() => { if (key && editable) void saveBuffer(key) }, [key, editable])
  // Manual override for a mis-detected legacy file (#167): re-read decoded as
  // the chosen encoding. Only a clean buffer, so edits are never reinterpreted.
  const reopenAs = useCallback((encoding: string) => {
    if (!root || !key || getBuffer(key)?.dirty) return
    void readFile(root, path, null, encoding).then((result) => {
      rememberRead(owner, path, result)
      setFile(result)
      setError(null)
      if (result.binary || result.truncated || result.read_only || result.size > EDITABLE_BYTES) return
      const before = getBuffer(key)
      openBuffer(root, path, result)
      if (before) { const shown = adoptRead(key, result); if (shown != null) editor.current?.replace(shown) }
    }, (e) => setError(asError(e)))
  }, [root, key, path, owner])
  const editors = installedEditors()
  const preferred = defaultEditor()
  const openIn = useCallback((target: Editor | null) => {
    if (!target || !absolutePath || (!activeEnvironment().local || !!(threadId && machineOfThreadId(threadId)))) return
    openInEditor(target, absolutePath, editor.current?.caretLine() ?? line ?? 1).catch((e: unknown) => toastProblem(e, { action: `open the file in ${target.name}` }))
  }, [absolutePath, line])
  useEffect(() => {
    // Archives and office documents wait for a deliberate click (#48, previewFiles.ts); PDFs preview in Koko.
    if (!isPdf && file && threadId && opensOutsideOnOpen(path) && (file.binary || /\.(?:mp4|mov|mkv|webm|avi)$/i.test(path))) void actOnThreadFile(threadId, absolutePath ?? path, 'open')
  }, [isPdf, file?.binary, threadId, path, absolutePath])
  // A truncated read is incomplete text: previewing it would present a partial table or drawing as whole.
  const binaryNote = file?.binary ? binaryFileNote(path, file.size) : null
  // The unreadable note keeps the deliberate open-outside step (#48). A listed
  // archive opens from the file menu instead, so the action shows once.
  const openOutsideAction = threadId && !opensOutsideOnOpen(path) ? <Button size="sm" variant="secondary" testId="file-open-outside" busy={openingOutside === path} onClick={() => {
    if (openingOutside === path) return
    setOpeningOutside(path)
    void actOnThreadFile(threadId, absolutePath ?? path, 'open').finally(() => setOpeningOutside((current) => current === path ? null : current))
  }}>Open outside Koko</Button> : undefined
  const canPreview = !!kind && !!file && !file.binary && !file.truncated
  const showPreview = preview && canPreview
  const showPreviewRef = useRef(showPreview)
  showPreviewRef.current = showPreview
  // ⌘S saves, ⌘F finds, ⌘G / ⇧⌘G step through matches, ⌘⇧L goes to a line, ⌘⇧O opens the file in the default editor.
  const keys = useContext(DocumentKeys)
  useEffect(() => {
    if (!keys) return
    const handler = (event: DocumentKey) => {
      const m = event.modifiers
      if (!isPrimary(m) || isOtherCommand(m) || m?.alt) return false
      if (event.key === 's' && !m?.shift) { save(); return true }
      if (event.key === 'f' && !m?.shift && editable && !showPreviewRef.current) { editor.current?.find(); return true }
      if (event.key === 'g') return editor.current?.findNext(!!m?.shift) ?? false
      if (event.key === 'l' && m?.shift && editable && !showPreviewRef.current) { editor.current?.goToLine(); return true }
      if (event.key === 'o' && m?.shift) { openIn(defaultEditor()); return true }
      return false
    }
    keys.current = handler
    return () => { if (keys.current === handler) keys.current = null }
  }, [keys, save, openIn, editable])
  return <>
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, height: 36, paddingLeft: 10, paddingRight: 4, flexShrink: 0, borderBottomWidth: 0.6, borderColor: t.borderLight }}>
      {/* A PDF tab already shows the file name, so its header keeps only the folder. */}
      <Label color={t.textSecondary} size={11} truncate style={{ flexGrow: 1 }}>{isPdf ? path.split('/').slice(0, -1).join(' › ') : path.replaceAll('/', ' › ')}</Label>
      {file?.encoding && <div testId="file-encoding" style={{ display: 'flex', flexShrink: 0 }}><Label color={t.textTertiary} size={11}>{file.encoding}</Label></div>}
      {(buffer?.saving || buffer?.dirty) && <div testId={buffer.saving ? 'file-saving' : 'file-unsaved'} style={{ display: 'flex', flexShrink: 0 }}><Label color={t.textTertiary} size={11}>{buffer.saving ? 'Saving…' : buffer.restored ? 'Restored draft' : 'Unsaved'}</Label></div>}
      {canPreview && <Button size="sm" testId="file-preview-toggle" onClick={() => setPreview(!preview)}>{showPreview ? kind === 'table' ? 'Raw' : 'Source' : 'Preview'}</Button>}
      <Menu align="end" minWidth={220} testId="dock-file-actions" trigger={() => <IconButton icon={N.ellipsis} motion="fileActions" label="File actions" />}>
        {isPdf ? (
          <MenuItem id="reload-pdf" label="Reload" onSelect={() => setPdfReload((n) => n + 1)} testId="file-action-reload-pdf" />
        ) : (
          <>
            <MenuItem id="save" label="Save" shortcut="⌘S" disabled={!buffer?.dirty || buffer.saving} onSelect={save} testId="file-action-save" />
            <MenuCheckboxItem id="wrap" label="Wrap lines" checked={wrap} disabled={!!file?.binary} onCheckedChange={setWrapLines} testId="file-action-wrap" />
            {file && !file.binary && <MenuSub id="encoding" label="Reopen as" width={180}>
              {['UTF-8', 'GBK', 'Shift_JIS', 'CP949', 'Windows-1252'].map((encoding) => <MenuItem key={encoding} id={`encoding-${encoding}`} label={encoding} disabled={!!buffer?.dirty || buffer?.saving} onSelect={() => reopenAs(encoding)} testId={`file-encoding-${encoding}`} />)}
            </MenuSub>}
          </>
        )}
        <MenuSeparator />
        {!isPdf && editors.length > 0 && absolutePath && activeEnvironment().local && !(threadId && machineOfThreadId(threadId)) && <>
          <MenuLabel>Open in</MenuLabel>
          {editors.map((candidate) => <MenuItem key={candidate.id} id={`open-${candidate.id}`} label={candidate.name} shortcut={candidate.id === preferred?.id ? '⌘⇧O' : undefined} testId={`file-open-${candidate.id}`} onSelect={() => openIn(candidate)} />)}
          <MenuSeparator />
        </>}
        <MenuItem id="open" label="Open" disabled={!threadId} onSelect={() => { if (threadId) void actOnThreadFile(threadId, absolutePath ?? path, 'open') }} />
        <MenuItem id="reveal" label={osLabels().reveal} icon={N.folder} disabled={!threadId} onSelect={() => { if (threadId) void actOnThreadFile(threadId, absolutePath ?? path, 'reveal') }} />
        <SendToMenu thread={projectId && !path.startsWith('/') ? thread : undefined} path={path} separated />
        <MenuItem id="copy-file" testId="file-action-copy-file" label="Copy file" disabled={!threadId || !!buffer?.gone} onSelect={() => { if (threadId) void actOnThreadFile(threadId, absolutePath ?? path, 'copy') }} />
        <MenuItem id="relative" label="Copy relative path" onSelect={() => copyText(path)} />
        <MenuItem id="absolute" label="Copy absolute path" shortcut={copySurfaceChord ? chordCaps(copySurfaceChord).join('') : undefined} disabled={!absolutePath} onSelect={() => { if (absolutePath) copyText(absolutePath) }} />
        {!isPdf && <MenuItem id="contents" label="Copy contents" disabled={!file || file.binary} onSelect={() => { const text = key ? getBuffer(key)?.text : undefined; if (text != null) copyText(text); else if (file && !file.binary) copyText(file.content) }} />}
      </Menu>
    </div>
    {(buffer?.conflict || (buffer?.gone && buffer.dirty)) && <div testId="file-conflict" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, paddingLeft: 12, paddingRight: 8, flexShrink: 0, backgroundColor: t.variant === 'dark' ? 'rgba(255, 186, 73, 0.10)' : 'rgba(186, 120, 0, 0.08)', borderBottomWidth: 0.6, borderColor: t.borderLight }}>
      {/* One notice (#296): a refused save and the external change never stack; Overwrite and Reload decide.
          A file the checkout deleted (#591) cannot be overwritten back. Copy keeps the edits before Reload discards them. */}
      <Label color={t.text} size={12} style={{ flexGrow: 1 }}>{confirmReload ? 'Reloading discards your edits.' : buffer.gone && !buffer.conflict ? `${path.split('/').pop() || path} was deleted on disk. Your edits are kept here and are not saved over the checkout.` : `${leaveNotice(buffer, path.split('/').pop() || path).title}. ${leaveNotice(buffer, path.split('/').pop() || path).detail}`}</Label>
      {confirmReload
        ? <><Button size="sm" testId="file-conflict-reload-cancel" onClick={() => setConfirmReload(false)}>Keep editing</Button>
          <Button size="sm" variant="secondary" danger testId="file-conflict-reload" onClick={() => { if (!key) return; if (buffer.gone && !buffer.conflict) { discardBuffer(key); forgetRead(owner, path); setFile(null); reloadFile() } else { const shown = reloadBuffer(key); if (shown != null) editor.current?.replace(shown) } }}>Discard edits</Button></>
        : <>{buffer.gone && !buffer.conflict
            ? <Button size="sm" testId="file-gone-copy" onClick={() => { if (key) copyText(getBuffer(key)?.text ?? '') }}>Copy contents</Button>
            : !buffer.gone && <Button size="sm" testId="file-conflict-keep" onClick={() => { if (key) void overwriteBuffer(key) }}>Overwrite</Button>}
          <Button size="sm" variant="primary" testId="file-conflict-reload" onClick={() => setConfirmReload(true)}>Reload</Button></>}
    </div>}
    {buffer?.convertPrompt && buffer.dirty && !buffer.conflict && <div testId="file-convert" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, paddingLeft: 12, paddingRight: 8, flexShrink: 0, backgroundColor: t.variant === 'dark' ? 'rgba(255, 186, 73, 0.10)' : 'rgba(186, 120, 0, 0.08)', borderBottomWidth: 0.6, borderColor: t.borderLight }}>
      <Label color={t.text} size={12} style={{ flexGrow: 1 }}>{`Some characters cannot be saved in ${buffer.convertPrompt.encoding}. Convert this file to UTF-8, or edit them out and save again.`}</Label>
      <Button size="sm" variant="primary" testId="file-convert-utf8" onClick={() => { if (key) void saveBuffer(key, true) }}>Convert to UTF-8</Button>
    </div>}
    {/* The conflict bar is the failure notice while it shows; the error line never duplicates it. */}
    <ErrorLine error={error ?? (buffer?.conflict || (buffer?.gone && buffer.dirty) ? null : buffer?.error ?? null)} action={error ? 'open the file' : `save ${path.split('/').pop()}`} retry={error ? reloadFile : save} />
    {isPdf ? <PdfPreview threadId={threadId} path={path} externalPath={absolutePath ?? path} root={projectId ? 'project' : 'thread'} name={path.split('/').pop() ?? path} reloadKey={pdfReload} /> : file ? <Rise kind="pane" play={play} style={{ flexGrow: 1, minHeight: 0, minWidth: 0 }}>{file.binary && file.archive && isZipContainer(path) ? <ArchiveListingView listing={file.archive} size={file.size} /> : file.binary ? <DockEmpty icon={N.file} title={binaryNote!.title} body={binaryNote!.body} action={openOutsideAction} /> : <>
      {!editable && <ReadOnlyNote size={file.size} outside={file.read_only} />}
      {showPreview ? kind === 'table' ? <TablePreview key={path} source={(key ? getBuffer(key)?.text : undefined) ?? file.content} path={path} />
        : kind === 'svg' ? <SvgFilePreview key={path} source={(key ? getBuffer(key)?.text : undefined) ?? file.content} path={path} />
        : kind === 'html' ? <HtmlPreview key={path} source={(key ? getBuffer(key)?.text : undefined) ?? file.content} />
        : kind === 'rtf' ? <RtfPreview key={path} source={(key ? getBuffer(key)?.text : undefined) ?? file.content} />
        : <MarkdownPreview key={path} source={(key ? getBuffer(key)?.text : undefined) ?? file.content} threadId={threadId} file={path} editable={editable && !!key} conflicted={!!buffer?.conflict} onChange={key ? (next) => setBufferText(key, next) : undefined} /> : editable && key && buffer ? <FileEditor key={key} bufferKey={key} path={path} wrap={wrap} line={line} handle={editor} onSelectLines={threadId ? noteLineSelection : undefined} />
        : <FileCode content={file.content} path={path} line={line} wrap={wrap} onSelectLines={threadId ? noteLineSelection : undefined} />}
    </>}</Rise> : !error && <LoadingLines testId="dock-file-loading" />}
    {lineSelection && threadId && <FileQuoteBar key={`${lineSelection.startLine}-${lineSelection.endLine}-${lineSelection.x}-${lineSelection.y}`} selection={lineSelection} threadId={threadId} onClose={() => setLineSelection(null)} />}
  </>
})

/** "Send to…" (U1): the other machines, an offline one still selectable. Nothing renders with a single machine. */
function SendToMenu({ thread, path, separated = false }: { thread?: { id: string; project_id: string; ownProjectId?: string }; path: string; separated?: boolean }) {
  const targets = sendTargets(useMachines())
  if (!thread || !targets.length) return null
  const client = threadClientOrNull(thread.id)
  return <>
    {separated && <MenuSeparator />}
    <MenuSub id="send" label="Send to…" icon={A.sendTo} testId="file-send-to" width={232}>
      {targets.map((target) => <MenuItem key={target.machineId} id={`send-${target.machineId}`} testId={`file-send-${target.machineId}`} label={target.name} detail={target.online ? undefined : 'Offline · sends when it returns'} onSelect={() => { if (client) void sendPath(client, ownProjectId(thread), path, target) }} />)}
    </MenuSub>
  </>
}


/** ZIP contents as a plain list (#48): names and sizes only, nothing unpacked or opened. */
function ArchiveListingView({ listing, size }: { listing: ArchiveListing; size: number }) {
  const t = useTheme()
  const [box, paneWidth] = useBoxWidth()
  const shown = listing.entries.length
  const total = listing.total_entries
  const summary = listing.truncated
    ? `Showing first ${shown.toLocaleString()} of ${total.toLocaleString()} entries · ${fileSizeLabel(size)} · nothing has been unpacked`
    : `${total.toLocaleString()} ${total === 1 ? 'entry' : 'entries'} · ${fileSizeLabel(size)} · nothing has been unpacked`
  // Characters that fit beside the size at 12px, so a long name can cut from the
  // middle and keep its file name. Until the pane measures, a mid width stands in.
  const nameBudget = Math.max(24, Math.floor(((paneWidth || 480) - 24 - 72) / 6.4))
  return <div ref={box} testId="dock-archive-listing" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
    {/* The summary wraps in a narrow pane instead of truncating the safety phrase mid word. */}
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 32, paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, flexShrink: 0, borderBottomWidth: 0.6, borderColor: t.borderLight }}>
      <Label color={t.textSecondary} size={12} lineHeight={16} style={{ flexGrow: 1, minWidth: 0 }}>{summary}</Label>
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, overflowY: 'scroll', overflowX: 'hidden', paddingTop: 4, paddingBottom: 8 }}>
      {listing.entries.map((entry, index) => {
        const shownName = entry.name || 'Unnamed entry'
        const meta = entry.directory ? entry.encrypted ? 'locked' : '' : `${fileSizeLabel(entry.size)}${entry.encrypted ? ' · locked' : ''}`
        return <div key={`${index}-${entry.name}`} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', minHeight: 24, paddingLeft: 12, paddingRight: 12, minWidth: 0 }}>
          <Tip label={breakablePath(shownName)} align="start" rootStyle={{ flexGrow: 1, minWidth: 0, flexShrink: 1 }}><div style={{ display: 'flex', flexGrow: 1, minWidth: 0 }}><Label color={entry.directory ? t.textSecondary : t.text} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>{middleTruncateName(shownName, nameBudget)}</Label></div></Tip>
          {meta && <Label color={t.textSecondary} size={12} style={{ flexShrink: 0, paddingLeft: 12 }}>{meta}</Label>}
        </div>
      })}
      {/* An empty archive takes the archive glyph; the document glyph stays for a file Koko could not list. */}
      {shown === 0 && <DockEmpty icon={N.archive} title="This archive is empty" />}
    </div>
  </div>
}

/** Why a file opened read-only. */
function ReadOnlyNote({ size, outside }: { size: number; outside?: boolean }) {
  const t = useTheme()
  const reason = outside ? 'This file is outside the workspace' : size > EDITABLE_BYTES ? `This file is ${(Math.ceil(size / 1024 / 1024 * 10) / 10).toFixed(1)} MB, over the 2 MB the editor opens` : 'Only part of this file could be read'
  return <div testId="file-read-only" style={{ display: 'flex', alignItems: 'center', minHeight: 32, paddingLeft: 12, paddingRight: 12, flexShrink: 0, borderBottomWidth: 0.6, borderColor: t.borderLight }}>
    <Label color={t.textSecondary} size={12}>{`Read-only. ${reason}; open it in your editor to change it.`}</Label>
  </div>
}

// Share one whole-document parse across the bounded native rows.
export function FileCode({ content, path, line, wrap = false, onSelectLines }: { content: string; path: string; line?: number; wrap?: boolean; onSelectLines?: (selection: (LineSelection & { x: number; y: number }) | null) => void }) {
  const renderer = useGpuixRequired()
  // A document parsed for this text before (`fileCache.ts`) draws on the first render; otherwise it parses once and is kept.
  const [ready, setReady] = useState<{ content: string; path: string; document: SyntaxDocument } | null>(() => {
    const document = peekSyntax(renderer, path, content)
    return document ? { content, path, document } : null
  })
  const [error, setError] = useState<Error | null>(null)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let live = true
    setError(null)
    const lease = acquireSyntax(renderer, path, content)
    void lease.pending.then(next => {
      if (live) setReady((prev) => prev?.document.id === next.id && prev.content === content && prev.path === path ? prev : { content, path, document: next })
    }, error => { if (live) setError(asError(error)) })
    return () => { live = false; lease.release() }
  }, [renderer, content, path, retry])
  const document = ready?.content === content && ready.path === path ? ready.document : null
  const chunks = useMemo(() => document ? Array.from({ length: Math.ceil(document.lineCount / 64) }, (_, index) => ({
    start: index * 64, end: Math.min(document.lineCount, (index + 1) * 64),
  })) : [], [document])
  const sourceWidth = useMemo(() => content.split('\n').reduce((width, line) => Math.max(width, line.length * 7.3 + 60), 400), [content])
  const t = useTheme()
  // A link to `path:line` scrolls the line into view (three lines of context above it) and marks it.
  const list = useRef<PublicInstance | null>(null)
  useEffect(() => {
    if (!document || !line || !list.current) return
    const at = Math.max(0, line - 4)
    const id = list.current.id, item = Math.floor(at / 64), offset = (at % 64) * 20
    const native = renderer as { scrollToItem?: (id: number, index: number, offset?: number) => void; getListScrollTop?: (id: number) => number[] | null }
    // A scroll asked before the list has laid out its first rows is dropped, so it is asked again until the list sits on the line's chunk.
    let tries = 0
    const timer = setInterval(() => {
      native.scrollToItem?.(id, item, offset)
      if (listScrollTop(renderer, id)?.[0] === item || ++tries >= 20) clearInterval(timer)
    }, 50)
    native.scrollToItem?.(id, item, offset)
    return () => clearInterval(timer)
  }, [document, line, renderer])
  if (error) return <ErrorLine error={error} action="open the file" retry={() => setRetry(n => n + 1)} />
  if (!document) return <LoadingLines testId="dock-source-loading" />
  // Wrapped, a chunk is as tall as its wrapped rows (the list measures it) and the native gutter keeps each number on its line.
  return <div testId="dock-file-horizontal" style={{ display: 'flex', flexGrow: 1, minHeight: 0, minWidth: 0, overflowX: wrap ? 'hidden' : 'scroll' }}><virtual-list key={wrap ? 'wrap' : 'scroll'} ref={list} testId="dock-file-content" {...EXPLORER_SCROLL_LAYOUT} estimatedItemHeight={1280} overdraw={0} style={{ flexGrow: 1, flexShrink: wrap ? 1 : 0, minHeight: 0, minWidth: 0, height: '100%', width: wrap ? '100%' : sourceWidth }}>
    {chunks.map(chunk => wrap
      ? <WrappedChunk key={chunk.start} document={document} start={chunk.start} end={chunk.end} content={content} onSelectLines={onSelectLines} />
      : <CodeChunk key={chunk.start} document={document} start={chunk.start} end={chunk.end} content={content} onSelectLines={onSelectLines} mark={line && line > chunk.start && line <= chunk.end ? line : undefined} />)}
  </virtual-list></div>
}
type ChunkSelect = { content: string; onSelectLines?: (selection: (LineSelection & { x: number; y: number }) | null) => void }
/** A mouse-up ending a read-only selection: the selected text matched to its lines in this chunk (#411). */
function chunkMouseUp(renderer: { getSelectedText?: () => string | null; getElementBounds?: (id: number) => { x: number; y: number; width: number; height: number } | null }, node: { current: PublicInstance | null }, start: number, end: number, props: ChunkSelect) {
  return (event: { x?: number; y?: number; button?: number }) => {
    if (!props.onSelectLines || (event.button !== undefined && event.button !== 0)) return
    const selected = renderer.getSelectedText?.() ?? null
    if (!selected?.trim()) { props.onSelectLines(null); return }
    const bounds = node.current ? renderer.getElementBounds?.(node.current.id) : null
    const hint = bounds && event.y !== undefined ? start + Math.floor((event.y - bounds.y) / 20) + 1 : end
    const lines = previewLineSelection(props.content, selected, start, end, hint)
    props.onSelectLines(lines ? { ...lines, x: event.x ?? 0, y: event.y ?? 0 } : null)
  }
}
const WrappedChunk = memo(function WrappedChunk({ document, start, end, content, onSelectLines }: { document: SyntaxDocument; start: number; end: number } & ChunkSelect) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const node = useRef<PublicInstance | null>(null)
  return <div ref={node} testId={`dock-code-chunk-${start}`} onMouseUp={chunkMouseUp(renderer, node, start, end, { content, onSelectLines })} style={{ display: 'flex', width: '100%', minWidth: 0 }}>
    <VirtualCode document={document.id} revision={document.revision} startLine={start} endLine={end} showLineNumbers softWrap theme={cachedMarkdownTheme(t)} style={{ userSelect: 'text', flexGrow: 1, minWidth: 0, fontFamily: FONT_MONO, fontSize: 12, lineHeight: 20 }} />
  </div>
})
const CodeChunk = memo(function CodeChunk({ document, start, end, mark, content, onSelectLines }: { document: SyntaxDocument; start: number; end: number; mark?: number } & ChunkSelect) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const node = useRef<PublicInstance | null>(null)
  return <div ref={node} testId={`dock-code-chunk-${start}`} onMouseUp={chunkMouseUp(renderer, node, start, end, { content, onSelectLines })} style={{ display: 'flex', height: (end - start) * 20, width: '100%', minWidth: 0, position: 'relative' }}>
    {mark !== undefined && <div testId="dock-code-line-mark" style={{ position: 'absolute', left: 0, right: 0, top: (mark - 1 - start) * 20, height: 20, backgroundColor: controlsFor(t).acc(t.variant === 'dark' ? 0.14 : 0.08), pointerEvents: 'none' }} />}
    <text style={{ width: 44, flexShrink: 0, paddingRight: 10, fontFamily: FONT_MONO, fontSize: 12, lineHeight: 20, color: t.textTertiary, textAlign: 'right', userSelect: 'none' }}>{Array.from({ length: end - start }, (_, i) => String(start + i + 1)).join('\n')}</text>
    <VirtualCode document={document.id} revision={document.revision} startLine={start} endLine={end} theme={cachedMarkdownTheme(t)} style={{ userSelect: 'text', flexGrow: 1, minWidth: 0, fontFamily: FONT_MONO, fontSize: 12, lineHeight: 20 }} />
  </div>
})

const CONTENT_MATCH_CAP = 1000

/** A small pressed-state toggle for the Text search options. */
function SearchToggle({ testId, label, title, active, onClick }: { testId: string; label: string; title: string; active: boolean; onClick: () => void }) {
  const t = useTheme()
  return <div testId={testId} role="button" tabIndex={0} aria-label={title} aria-pressed={active}
    onClick={onClick} onKeyDown={(event) => { if (event.key === 'enter' || event.key === 'space') onClick() }}
    style={{ display: 'flex', alignItems: 'center', height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 7, cursor: 'pointer', backgroundColor: active ? t.selected : undefined, hover: { backgroundColor: t.buttonSecondaryHover } }}>
    <Label color={active ? t.text : t.textSecondary} size={12} weight={500}>{label}</Label>
  </div>
}

type ContentState = { matches: FileContentMatch[]; done: boolean; capped: boolean; skippedBinary: number; skippedLarge: number }

/** Content matches grouped by file. The count and Stop stay visible while batches stream in. */
function ContentResults({ content, failed, onStop, onOpen }: { content: ContentState | null; failed: boolean; onStop: () => void; onOpen: (match: FileContentMatch) => void }) {
  const t = useTheme()
  const matches = content?.matches ?? []
  const files = new Set(matches.map((match) => match.path)).size
  const skipped = [
    content?.skippedBinary ? `${content.skippedBinary} binary` : '',
    content?.skippedLarge ? `${content.skippedLarge} large` : '',
  ].filter(Boolean).join(', ')
  const status = !content || !content.done
    ? `Searching… ${matches.length} ${matches.length === 1 ? 'match' : 'matches'}`
    : content.capped
      ? `Showing first ${matches.length} matches`
      : matches.length
        ? `${matches.length} ${matches.length === 1 ? 'match' : 'matches'} in ${files} ${files === 1 ? 'file' : 'files'}`
        : 'No matches'
  let lastPath = ''
  return <div testId="dock-content-results" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, width: '100%' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 12, paddingRight: 8, paddingTop: 2, paddingBottom: 6, flexShrink: 0 }}>
      <div testId="dock-content-status" role="status" aria-live="polite" aria-label={contentSearchSpoken({ done: !!content?.done, capped: !!content?.capped, matches: matches.length, files, failed })} style={{ display: 'flex' }}><Label color={t.textSecondary} size={12}>{status}{skipped ? ` · Skipped ${skipped}` : ''}</Label></div>
      {content && !content.done && <Button variant="ghost" size="sm" testId="dock-content-stop" onClick={onStop}>Stop</Button>}
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, overflowY: 'scroll', overflowX: 'hidden', paddingBottom: 8 }}>
      {matches.map((match, index) => {
        const header = match.path !== lastPath ? match.path : null
        lastPath = match.path
        return <div key={`${match.path}:${match.line}:${index}`} style={{ display: 'flex', flexDirection: 'column', width: '100%' }}>
          {header && <Label color={t.textTertiary} size={12} weight={500} truncate style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 2 }}>{header}</Label>}
          <div testId={`dock-content-match-${match.path}-${match.line}`} role="button" tabIndex={0} aria-label={`${match.path} line ${match.line}`}
            onClick={() => onOpen(match)} onKeyDown={(event) => { if (event.key === 'enter' || event.key === 'space') onOpen(match) }}
            style={{ display: 'flex', alignItems: 'baseline', gap: 8, paddingLeft: 12, paddingRight: 12, paddingTop: 3, paddingBottom: 3, cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover } }}>
            <Label color={t.textTertiary} size={12} font={FONT_MONO} style={{ flexShrink: 0, minWidth: 28, textAlign: 'right' }}>{match.line}</Label>
            <div style={{ display: 'flex', flexDirection: 'row', minWidth: 0, overflow: 'hidden' }}>
              {[match.text.slice(0, match.match_start), match.text.slice(match.match_start, match.match_end), match.text.slice(match.match_end)].map((part, partIndex) => part ? <text key={partIndex} style={{ color: partIndex === 1 ? t.text : t.textSecondary, fontSize: 12, lineHeight: 16, fontFamily: FONT_MONO, whiteSpace: 'pre', flexShrink: 0, ...(partIndex === 1 ? { backgroundColor: t.selected, fontWeight: 600 } : {}) } as never}>{part}</text> : null)}
            </div>
          </div>
        </div>
      })}
    </div>
  </div>
}
