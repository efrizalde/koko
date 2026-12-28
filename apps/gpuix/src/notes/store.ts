import { parseMarkdownDocument } from '../shared/lib/markdownParser.ts'
import { itemClient } from '../machines/federated.ts'
const getClient = () => itemClient(rawClient)
import { homeClient, sharesHome, watchGlobalNotesHome } from './home.ts'
import { failure, type Failure } from '../problems/Line.tsx'
import { toastProblem } from '../problems/toast.ts'
import { useEffect, useSyncExternalStore } from 'react'
import type { Federation, Note, NoteSummary } from '../../../../packages/koko-client/src/types.ts'
import type { NotesFilter, NotesGroupBy, NotesSortBy } from '@/state/notesModel'
import { getClient as rawClient, getState, subscribe } from '../state.ts'
import { goPage } from '../nav/history.ts'
import { getNav, setNav } from '../nav/store.ts'
import * as tabModel from './tabs.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { load, save } from '../shell/persist.ts'
import { toast } from '../shell/toasts.tsx'
import { isFreeChatProject } from '../../../../packages/koko-client/src/types.ts'
import { resolveNewNoteHome } from '@/state/notesModel'
import { osLabels } from '../platform/os.ts'
import { machineHub } from '../machines/index.ts'
import { foreignOwner, MACHINE_ALL, ownerClient, pinnedIds, recordFederation } from '../machines/federated.ts'

export interface Capture { text: string; threadTitle: string; threadId: string; /** The message the selection came from, so the saved link can jump back (#312). */ seq?: number; /** A selection excerpt: bounded, code marked as code. Whole messages leave this out. */ excerpt?: { codeLanguage?: string } }
interface Display { layout: 'gallery' | 'list'; group: NotesGroupBy; sort: NotesSortBy; hints: boolean; outline: boolean }
interface State { /** "All machines": notes of every machine in the list; the footer names the ones left out. */ allMachines: boolean; federation: Federation | null; notes: NoteSummary[]; /** When categories began (`notes.list` `history_since`): undated notes predate it. */ historySince: string | null; loaded: boolean; error: Failure | null; openTabs: string[]; selected: string | null; filter: NotesFilter; display: Display; quick: boolean; capture: Capture | null; query: string }
const defaults: Display = { layout: 'gallery', group: 'none', sort: 'edited', hints: true, outline: true }
const CLOSED_TABS_LIMIT = 30
const closedTabs: { id: string; index: number }[] = []
const initialState = (): State => {
  const tabs = tabModel.readNotesTabs(load('koko.notes.tabs', null), load<string | null>('koko.notes.lastOpenId', null))
  return { allMachines: false, federation: null, notes: [], historySince: null, loaded: false, error: null, openTabs: tabs.tabs, selected: tabs.active, filter: { kind: 'all' }, display: { ...defaults, ...load<Partial<Display>>('koko.notes.display', {}) }, quick: false, capture: null, query: '' }
}
const currentTabs = (): tabModel.NotesTabsState => ({ tabs: state.openTabs, active: state.selected })
function commitTabs(next: tabModel.NotesTabsState) {
  if (next.tabs === state.openTabs && next.active === state.selected) return
  setNotes({ openTabs: next.tabs, selected: next.active })
  save('koko.notes.tabs', { tabs: next.tabs, active: next.active })
}
function recordClosedTabs(entries: { id: string; index: number }[]) {
  for (let i = entries.length - 1; i >= 0; i--) closedTabs.push(entries[i]!)
  while (closedTabs.length > CLOSED_TABS_LIMIT) closedTabs.shift()
}
let state: State = initialState()
const listeners = new Set<() => void>()
export const getNotes = () => state
export function setNotes(patch: Partial<State>) { state = { ...state, ...patch }; listeners.forEach((l) => l()) }
export const subscribeNotes = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
export function useNotes<T>(select: (s: State) => T): T { return useSyncExternalStore(subscribeNotes, () => select(state)) }
export function display(patch: Partial<Display>) { const value = { ...state.display, ...patch }; setNotes({ display: value }); save('koko.notes.display', value) }
export function openNote(id: string) { commitTabs(tabModel.openNoteTab(currentTabs(), id)); goPage('notes') }
/** Show the notes of every machine, or only this one's. */
export function setAllMachines(on: boolean) { setNotes({ allMachines: on }); void refreshNotes() }
export function gallery() { commitTabs(tabModel.selectNoteTab(currentTabs(), null)) }
export function selectNoteTab(id: string | null) { commitTabs(tabModel.selectNoteTab(currentTabs(), id)) }
export function closeNoteTab(id: string, options?: { recordClosed?: boolean }) {
  const index = state.openTabs.indexOf(id)
  if (index < 0) return
  if (options?.recordClosed !== false) recordClosedTabs([{ id, index }])
  commitTabs(tabModel.closeNoteTab(currentTabs(), id))
}
export function closeOtherNoteTabs(keepId: string | null) {
  const entries = state.openTabs
    .map((id, index) => ({ id, index }))
    .filter(({ id }) => id !== keepId)
  if (entries.length) recordClosedTabs(entries)
  commitTabs(tabModel.closeOtherNoteTabs(currentTabs(), keepId))
}
export function closeNoteTabsToRight(id: string) {
  const at = state.openTabs.indexOf(id)
  if (at < 0 || at === state.openTabs.length - 1) return
  recordClosedTabs(state.openTabs.slice(at + 1).map((tabId, offset) => ({ id: tabId, index: at + 1 + offset })))
  commitTabs(tabModel.closeNoteTabsToRight(currentTabs(), id))
}
export function closeAllNoteTabs() {
  if (state.openTabs.length) recordClosedTabs(state.openTabs.map((id, index) => ({ id, index })))
  commitTabs(tabModel.closeAllNoteTabs())
}
export function reopenNoteTab(): boolean {
  while (closedTabs.length) {
    const entry = closedTabs.pop()!
    const note = state.notes.find((n) => n.id === entry.id)
    if (!note || note.deleted_at || state.openTabs.includes(entry.id)) continue
    commitTabs(tabModel.reopenNoteTabAt(currentTabs(), entry.id, entry.index))
    return true
  }
  return false
}
export function cycleNoteTabs(delta: 1 | -1): boolean {
  if (state.openTabs.length === 0) return false
  const next = tabModel.cycleNoteTabs(currentTabs(), delta)
  if (next.active === state.selected) return false
  commitTabs(next)
  return true
}
export function numberNoteTab(n: number): boolean {
  const next = tabModel.numberNoteTab(currentTabs(), n)
  if (next.active === state.selected) return false
  commitTabs(next)
  return true
}
export function reconcileNoteTabs() {
  if (!state.loaded) return
  const valid = new Set(state.notes.map((n) => n.id))
  const cur = currentTabs()
  const next = tabModel.pruneNoteTabs(cur, valid)
  if (next.tabs.length !== cur.tabs.length || next.active !== cur.active) commitTabs(next)
}
export function resetNoteTabs() {
  closedTabs.length = 0
  setNotes({ openTabs: [], selected: null })
  save('koko.notes.tabs', { tabs: [], active: null })
}
export function notesTabsInView(): boolean {
  const nav = getNav()
  return nav.page === 'notes' && !nav.settingsOpen && !nav.paletteOpen && !state.quick && !state.capture
}
export function closeActiveNoteTab(): boolean {
  if (!notesTabsInView() || state.selected === null) return false
  setNav({ keyboardNav: true })
  closeNoteTab(state.selected)
  return true
}
export function openQuickNote() { setNotes({ quick: true }) }
export function currentNoteHome() {
  const app = getState()
  const projectId = app.selectedId ? app.threads.find((t) => t.id === app.selectedId)?.project_id : app.draft.projectId
  return resolveNewNoteHome({ focus: state.filter.kind === 'global' ? { kind: 'global' } : state.filter.kind === 'project' ? { kind: 'project', projectId: state.filter.projectId } : null, openNote: state.notes.find((n) => n.id === state.selected) ?? null, contextProjectId: projectId && !isFreeChatProject(projectId) ? projectId : null, projects: Object.fromEntries(app.projects.map((p) => [p.id, p])) })
}
/** The transcript owns its entry point; this opens the shared picker without coupling it to Notes UI. */
export function openSaveToNote(capture: Capture) { setNotes({ capture }) }
export function recordNote(note: NoteSummary) {
  const previous = state.notes.find((n) => n.id === note.id)
  if (previous && previous.revision > note.revision) return
  setNotes({ notes: [note, ...state.notes.filter((n) => n.id !== note.id)] })
}
const homeIds = new Set<string>()
export function rpc(id?: string, global = false) { if (foreignOwner('notes', id)) return ownerClient('notes', id, getClient)!; const client = sharesHome() && (global || (id && homeIds.has(id))) ? homeClient(() => void refreshNotes()) : getClient(); if (!client) throw new Error('Reconnect to save your note.'); return client }
/** Pinned foreign notes (opened from a thread on their machine) survive a list reload that does not include them. */
const withPinnedNotes = (notes: NoteSummary[]) => {
  const pinned = pinnedIds('notes')
  if (!pinned.size) return notes
  const present = new Set(notes.map((note) => note.id))
  const kept = state.notes.filter((note) => pinned.has(note.id) && !present.has(note.id))
  return kept.length ? [...notes, ...kept] : notes
}
let fetching: Promise<void> | null = null
let again = false
export function refreshNotes(): Promise<void> {
  if (fetching) { again = true; return fetching }
  const owner = activeEnvironment()
  const run = (async () => {
    do {
      again = false
      try {
        // "All machines": the machine the user is at merges what the online members hold and says who was left out.
        const all = state.allMachines && machineHub().machineCount > 1
        const result = await rpc().call('notes.list', all ? { machine: MACHINE_ALL } : {})
        if (owner !== activeEnvironment()) return
        recordFederation('notes', all ? result.federation : null)
        if (all) {
          homeIds.clear()
          setNotes({ notes: withPinnedNotes(result.notes), federation: result.federation ?? null, historySince: result.history_since ?? null, loaded: true, error: null })
          reconcileNoteTabs()
        } else if (sharesHome()) {
          const home = await homeClient(() => void refreshNotes()).call('notes.list', {}).catch((error) => {
            if (owner === activeEnvironment()) {
              setNotes({ notes: withPinnedNotes([...result.notes.filter((note) => note.scope !== 'global'), ...state.notes.filter((note) => homeIds.has(note.id))]), loaded: true, error: failure(`load your global notes ${osLabels().onThisComputer}`, error) })
              reconcileNoteTabs()
            }
            return null
          })
          if (!home) return
          if (owner !== activeEnvironment()) return
          homeIds.clear()
          const globals = home.notes.filter((note) => note.scope === 'global')
          globals.forEach((note) => homeIds.add(note.id))
          setNotes({ notes: withPinnedNotes([...result.notes.filter((note) => note.scope !== 'global'), ...globals]), federation: null, historySince: result.history_since ?? null, loaded: true, error: null })
          reconcileNoteTabs()
        } else {
          homeIds.clear()
          setNotes({ notes: withPinnedNotes(result.notes), federation: null, historySince: result.history_since ?? null, loaded: true, error: null })
          reconcileNoteTabs()
        }
      } catch (e) {
        if (owner !== activeEnvironment()) return
        setNotes({ error: failure('load the notes', e) })
      }
    } while (again)
  })().finally(() => { if (fetching === run) fetching = null })
  fetching = run
  return run
}
/** One live feed while the app is mounted. No polling; reconnect reloads the list. */
export function useNotesFeed() {
  useEffect(() => {
    let client = getClient()
    let stop: (() => void) | undefined
    let status = ''
    const sync = () => {
      const next = getClient()
      if (next !== client || !stop) { stop?.(); client = next; stop = client?.onNotification('notes.changed', () => void refreshNotes()) }
      const nextStatus = getState().status
      if (nextStatus !== status && client) void refreshNotes()
      status = nextStatus
    }
    sync()
    const off = subscribe(sync)
    const unwatch = watchGlobalNotesHome(() => { homeIds.clear(); resetNoteTabs(); setNotes({ notes: [], loaded: false }); void refreshNotes() })
    return () => { off(); stop?.(); unwatch() }
  }, [])
}
export async function createNote(body = '', title = '', projectId?: string): Promise<Note | null> {
  try {
    const home = currentNoteHome()
    const project = projectId === '' ? undefined : projectId ?? (home.scope === 'project' ? home.projectId : undefined)
    const note = await rpc(undefined, !project).call('notes.create', { scope: project ? 'project' : 'global', project_id: project, title, body })
    if (!project && sharesHome()) homeIds.add(note.id)
    recordNote(note)
    return note
  } catch (e) { toastProblem(e, { action: 'create the note' }); return null }
}
export async function newNote() { const note = await createNote(); if (note) openNote(note.id) }
export async function deleteNote(id: string) {
  try { recordNote(await rpc(id).call('notes.delete', { id })); closeNoteTab(id, { recordClosed: false }); toast('Note deleted', { action: { label: 'Undo', onClick: () => void restoreNote(id) } }) }
  catch (e) { toastProblem(e, { action: 'delete the note' }) }
}
export async function restoreNote(id: string) {
  try { recordNote(await rpc(id).call('notes.restore', { id })) }
  catch (e) { toastProblem(e, { action: 'restore the note' }) }
}

export async function searchNotes(query: string) {
  const env = await rpc().call('notes.search', { query, limit: 200 })
  if (!sharesHome()) return env.results
  const home = await homeClient(() => void refreshNotes()).call('notes.search', { query, limit: 200 })
  return [...env.results.filter((note) => state.notes.some((n) => n.id === note.id && n.scope !== 'global')), ...home.results.filter((note) => homeIds.has(note.id))]
}

type AssetNode = { type: string; url?: string; identifier?: string; children?: AssetNode[]; position?: { start: { offset?: number }; end: { offset?: number } } }
export function noteAssetUrls(body: string) {
  const nodes: AssetNode[] = []
  const walk = (node: AssetNode) => { nodes.push(node); node.children?.forEach(walk) }
  walk(parseMarkdownDocument(body) as AssetNode)
  const references = new Set(nodes.filter((node) => node.type === 'imageReference').map((node) => node.identifier?.toLowerCase()))
  return nodes.flatMap((node) => {
    if (node.type !== 'image' && !(node.type === 'definition' && references.has(node.identifier?.toLowerCase()))) return []
    const match = /^(?:koko|koko):\/\/asset\/([a-f\d-]{36})$/i.exec(node.url ?? '')
    if (!match) return []
    const start = node.position?.start.offset, end = node.position?.end.offset
    if (start === undefined || end === undefined) throw Error('Couldn’t locate a note image. The original note has not moved.')
    const sentinel = node.url === 'koko://asset/00000000-0000-0000-0000-000000000000'
      ? 'koko://asset/00000000-0000-0000-0000-000000000001' : 'koko://asset/00000000-0000-0000-0000-000000000000'
    let offset = body.indexOf(node.url!, start)
    while (offset >= 0 && offset + node.url!.length <= end) {
      const candidate = body.slice(0, offset) + sentinel + body.slice(offset + node.url!.length)
      let found = false
      const verify = (part: AssetNode) => {
        if (part.type === node.type && part.position?.start.offset === start && part.url === sentinel) found = true
        part.children?.forEach(verify)
      }
      verify(parseMarkdownDocument(candidate) as AssetNode)
      if (found) break
      offset = body.indexOf(node.url!, offset + 1)
    }
    if (offset < 0 || offset + node.url!.length > end) throw Error('Couldn’t locate a note image. The original note has not moved.')
    return [{ start: offset, end: offset + node.url!.length, id: match[1]! }]
  })
}

/** Match desktop's cross-environment move: copy first, then soft-delete the original. */
export async function moveNote(id: string, projectId?: string) {
  const owner = activeEnvironment()
  const source = rpc(id), target = rpc(undefined, !projectId)
  if (source === target) {
    recordNote(await source.call('notes.move', { id, scope: projectId ? 'project' : 'global', project_id: projectId }))
    return id
  }
  const { note } = await source.call('notes.get', { id })
  if (!note) throw Error('This note is unavailable.')
  let body = note.body
  const assets = noteAssetUrls(body)
  const uploadedAssets = new Map<string, string>()
  for (const { id } of assets) {
    if (uploadedAssets.has(id)) continue
    const response = await source.fetch(`/assets/${id}`)
    if (!response.ok) throw Error('Couldn’t copy a note image. The original note has not moved.')
    const image = await response.blob()
    if (image.size > 12 * 1024 * 1024 || !image.type.startsWith('image/')) throw Error('This image cannot be copied here. The original note has not moved.')
    const uploaded = await target.fetch('/assets', { method: 'POST', headers: { 'content-type': image.type, 'x-koko-filename': 'note-image' }, body: image })
    if (!uploaded.ok) throw Error('Couldn’t copy a note image. The original note has not moved.')
    const asset = await uploaded.json() as { id: string }
    uploadedAssets.set(id, asset.id)
  }
  for (const { start, end, id } of assets.reverse()) {
    body = body.slice(0, start) + `koko://asset/${uploadedAssets.get(id)!}` + body.slice(end)
  }
  const copy = await target.call('notes.create', { scope: projectId ? 'project' : 'global', project_id: projectId, title: note.title, body })
  if (note.pinned) await target.call('notes.pin', { id: copy.id, pinned: true })
  await source.call('notes.delete', { id })
  if (owner === activeEnvironment()) {
    await refreshNotes()
    const cur = currentTabs()
    commitTabs(cur.tabs.includes(id) ? tabModel.replaceNoteTab(cur, id, copy.id) : tabModel.openNoteTab(cur, copy.id))
    goPage('notes')
  }
  return copy.id
}
