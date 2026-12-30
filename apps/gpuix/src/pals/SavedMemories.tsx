// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Saved memories (#248 §2): one scope's entries grouped About you, Preferences, Projects and References (a project's own by
// Preferences, Decisions, Fixes and Finished work), each with its title and opening line; search through `memory.search`; and an entry opened in place to read and edit, saving as you type. A save
// carries the entry's `updated_at` from when it opened: when a session changed it meanwhile, the choice is "Use latest" or
// "Keep my changes". Used in a Pal's settings drawer, in Settings › Memory, and for an entry a receipt opens.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { MemoryEntry, MemoryEntrySummary, MemoryScope, MemorySearchHit, ProjectMemoryDetails } from '../../../../packages/koko-client/src/types.ts'
import { MEMORY_BODY_HARD_BYTES, MEMORY_TITLE_MAX_CHARS } from '../../../../packages/koko-client/src/types.ts'
import { groupMemoryEntries, memoryPreview, memoryScopeKey, palCharCount } from '../../../../packages/koko-client/src/pals.ts'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { SKELETON_FADE, SkeletonBar } from '../settings/skeletons.tsx'
import { muted } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { Icon } from '../icons.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { toast } from '../shell/toasts.tsx'
import { ink, Label, useTheme } from '../ui.tsx'
import { openThread } from '../nav/history.ts'
import { useApp } from '../state.ts'
import { memoriesSpoken } from './memoriesSpoken.ts'
import { deleteMemory, readMemory, searchMemory, updateMemory, useMemoryEntries } from './memory.ts'
import { isConflict } from './store.ts'

/** Who loses a deleted entry. */
const FORGETS: Record<MemoryScope['kind'], string> = { user: 'Every Pal', pal: 'This Pal', project: 'Every agent in this project' }

/** Who wrote a project's entry, and what it replaced. */
export function projectMemorySource(details: ProjectMemoryDetails): string {
  const by = details.automatic ? 'Koko saved this from a chat.' : 'Saved by an agent or edited by you.'
  if (!details.replaces) return by
  return `${by} It replaced ${details.replaces === 1 ? 'an older version' : `${details.replaces} older versions`}.`
}

const SAVE_DELAY_MS = 800
const SEARCH_DELAY_MS = 250
const bytesOf = (text: string) => new TextEncoder().encode(text).length

/** A scope's saved memories, with search and an entry editor in place. */
export function SavedMemories({ scope, emptyText = 'Nothing saved yet', initialName = null, testId = 'saved-memories' }: {
  scope: MemoryScope
  emptyText?: string
  /** An entry to open straight away. */
  initialName?: string | null
  testId?: string
}) {
  const t = useTheme()
  const list = useMemoryEntries(scope)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<MemorySearchHit[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [open, setOpen] = useState<string | null>(initialName)
  const scopeKey = memoryScopeKey(scope)
  useEffect(() => { setOpen(initialName); setQuery(''); setSearching(false) }, [scopeKey])
  useEffect(() => {
    const text = query.trim()
    if (!text) { setHits(null); setSearching(false); return }
    let alive = true
    const timer = setTimeout(() => {
      searchMemory(scope, text).then(
        (found) => { if (alive) { setHits(found); setSearching(false) } },
        () => { if (alive) { setHits([]); setSearching(false) } },
      )
    }, SEARCH_DELAY_MS)
    return () => { alive = false; clearTimeout(timer) }
  }, [query, scopeKey])
  const groups = useMemo(() => groupMemoryEntries(list.entries), [list.entries])
  const noMatchText = 'No memories match'
  const spoken = memoriesSpoken({ query, searching, results: hits ? hits.length : null, emptyText: noMatchText })

  if (open) return <MemoryEntryEditor key={`${scopeKey}:${open}`} scope={scope} name={open} onBack={() => setOpen(null)} testId={`${testId}-entry`} />
  if (list.unsupported) return <Label color={muted(t, 0.7)}>Saved memories need a newer Koko on this machine.</Label>
  return (
    <div testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div testId={`${testId}-announcer`} role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      {(list.entries.length > 0 || query) && (
        <SearchField label="Search memories" placeholder="Search memories" value={query} onChange={(value) => { setQuery(value); setSearching(!!value.trim()) }} width="100%" testId={`${testId}-search`} />
      )}
      {!list.loaded && (
        <div
          testId={`${testId}-loading`}
          aria-busy="true"
          paintTransform={SKELETON_FADE}
          style={{ display: 'flex', flexDirection: 'column', gap: 2 }}
        >
          {[
            [148, 280],
            [116, 232],
            [164, 256],
          ].map(([titleWidth, previewWidth], i) => (
            <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 5, paddingLeft: 8, paddingRight: 8, paddingTop: 8, paddingBottom: 8 }}>
              <SkeletonBar width={titleWidth} height={13} radius={5} />
              <SkeletonBar width={previewWidth} height={11} radius={5} />
            </div>
          ))}
        </div>
      )}
      {list.loaded && !!list.error && !list.unsupported && (
        <ProblemRow testId={`${testId}-problem`} title="Unable to read the memories" body={problemSentence(list.error, { action: 'read the memories' })} primary={{ label: 'Try again', onClick: list.reload }} />
      )}
      {hits ? (
        hits.length === 0
          ? <Label color={muted(t, 0.7)}>{noMatchText}</Label>
          : <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              {hits.map((hit) => <MemoryRow key={`${memoryScopeKey(hit.scope)}:${hit.name}`} entry={hit} preview={hit.snippet.replace(/\*\*/g, '')} onOpen={() => setOpen(hit.name)} testId={`${testId}-hit-${hit.name}`} />)}
            </div>
      ) : list.loaded && !list.error && list.entries.length === 0 ? (
        <Label color={muted(t, 0.7)}>{emptyText}</Label>
      ) : (
        groups.map((group) => (
          <div key={group.type} testId={`${testId}-group-${group.type}`} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <Label color={ink(t, 0.6)} size={12} lineHeight={18} weight={500} style={{ paddingLeft: 8 }}>{group.label}</Label>
            {group.entries.map((entry) => <MemoryRow key={entry.name} entry={entry} preview={memoryPreview(entry)} onOpen={() => setOpen(entry.name)} testId={`${testId}-row-${entry.name}`} />)}
          </div>
        ))
      )}
    </div>
  )
}

function MemoryRow({ entry, preview, onOpen, testId }: { entry: MemoryEntrySummary; preview: string; onOpen: () => void; testId: string }) {
  const t = useTheme()
  return (
    <div
      testId={testId}
      role="button"
      tabIndex={0}
      aria-label={entry.title || entry.name}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onOpen() }}
      style={{ display: 'flex', flexDirection: 'column', gap: 1, paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6, borderRadius: 8, cursor: 'pointer', hover: { backgroundColor: t.hover } }}
    >
      <Label color={t.text} size={13} lineHeight={18} weight={500} truncate>{entry.title || entry.name}</Label>
      {preview && <Label color={muted(t, 0.75)} size={12} lineHeight={17} truncate>{preview}</Label>}
    </div>
  )
}

type SaveState = 'idle' | 'saving' | 'saved' | 'conflict' | 'error'

/** One entry, read in full and edited in place; changes save on their own. */
export function MemoryEntryEditor({ scope, name, onBack, backLabel = 'All memories', testId = 'memory-entry' }: {
  scope: MemoryScope
  name: string
  onBack: () => void
  backLabel?: string
  testId?: string
}) {
  const t = useTheme()
  const [entry, setEntry] = useState<MemoryEntry | null>(null)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [save, setSave] = useState<SaveState>('idle')
  const [saveError, setSaveError] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  // When the editor opened (or last saved) the entry: a save expects it unchanged since.
  const expected = useRef<string | null>(null)
  const saved = useRef({ title: '', body: '' })
  const load = () => {
    setLoadError(null)
    readMemory(scope, name).then(
      (value) => {
        setEntry(value); setTitle(value.title); setBody(value.body)
        expected.current = value.updated_at
        saved.current = { title: value.title, body: value.body }
        setSave('idle')
      },
      (error) => setLoadError(error),
    )
  }
  useEffect(load, [memoryScopeKey(scope), name])

  const titleProblem = !title.trim() ? 'Add a title' : palCharCount(title) > MEMORY_TITLE_MAX_CHARS ? `Title is ${palCharCount(title)} of ${MEMORY_TITLE_MAX_CHARS} characters` : null
  const bodyProblem = bytesOf(body) > MEMORY_BODY_HARD_BYTES ? 'Too long to save. Keep a memory under 8 KB.' : null
  // The chat it came from, while there still is one.
  const from = entry?.project?.thread_id
  const source = useApp((s) => (from && s.threads.some((thread) => thread.id === from) ? from : null))
  const dirty = !!entry && (title !== saved.current.title || body !== saved.current.body)

  const write = async (force: boolean) => {
    const sent = { title, body }
    setSave('saving'); setSaveError('')
    try {
      const next = await updateMemory(scope, name, sent.title.trim(), sent.body, expected.current, force)
      expected.current = next.updated_at
      saved.current = sent
      setEntry(next)
      setSave('saved')
    } catch (error) {
      if (isConflict(error)) setSave('conflict')
      else { setSave('error'); setSaveError(problemSentence(error, { action: 'save the memory' })) }
    }
  }
  useEffect(() => {
    if (!dirty || titleProblem || bodyProblem || save === 'conflict' || save === 'saving') return
    const timer = setTimeout(() => void write(false), SAVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [title, body, dirty, save])

  const useLatest = () => load()
  const remove = async () => {
    try {
      await deleteMemory(scope, name, expected.current)
      toast(`Deleted ${title || name}`)
      onBack()
    } catch (error) {
      if (isConflict(error)) { toast.warning('This memory changed since you opened it', { description: 'Check the latest version, then delete it again.' }); load() }
      else toast.error(problemSentence(error, { action: 'delete the memory' }))
    }
  }

  return (
    <div testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Button variant="ghost" size="sm" icon={N.arrowLeft} testId={`${testId}-back`} onClick={onBack}>{backLabel}</Button>
        <div style={{ flexGrow: 1 }} />
        <SaveLabel state={save} />
        {entry && <Button variant="ghost" size="sm" danger icon={N.trash} testId={`${testId}-delete`} onClick={() => setConfirmDelete(true)}>Delete</Button>}
      </div>
      {!!loadError && <ProblemRow testId={`${testId}-problem`} title="Unable to read this memory" body={problemSentence(loadError, { action: 'read the memory' })} primary={{ label: 'Try again', onClick: load }} />}
      {!entry && !loadError && (
        <div testId={`${testId}-loading`} aria-busy="true" paintTransform={SKELETON_FADE} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <SkeletonBar width={42} height={13} radius={5} />
            <SkeletonBar width="100%" height={34} radius={8} />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <SkeletonBar width={64} height={13} radius={5} />
            <SkeletonBar width="100%" height={128} radius={8} />
          </div>
        </div>
      )}
      {save === 'conflict' && (
        <ProblemRow
          tone="warning"
          testId={`${testId}-conflict`}
          title="A conversation changed this memory"
          body="It changed after you opened it. Use the latest version, or keep your changes and replace it."
          primary={{ label: 'Keep my changes', onClick: () => void write(true), testId: `${testId}-keep` }}
          secondary={{ label: 'Use latest', onClick: useLatest, testId: `${testId}-latest` }}
        />
      )}
      {save === 'error' && saveError && <Label color={t.red} size={12}>{saveError}</Label>}
      {entry?.project && (
        <div testId={`${testId}-source`} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Label color={muted(t, 0.75)} size={12} style={{ flexShrink: 1, minWidth: 0 }}>{projectMemorySource(entry.project)}</Label>
          {source && <Button variant="ghost" size="sm" testId={`${testId}-chat`} onClick={() => openThread(source)}>Open chat</Button>}
        </div>
      )}
      {entry && (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Label color={t.text} size={13} weight={500}>Title</Label>
              <div style={{ flexGrow: 1 }} />
              {titleProblem && <Label color={t.red} size={12}>{titleProblem}</Label>}
            </div>
            <TextField label="Title" value={title} invalid={!!titleProblem} testId={`${testId}-title`} onChange={setTitle} />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Label color={t.text} size={13} weight={500}>Memory</Label>
              <div style={{ flexGrow: 1 }} />
              {bodyProblem && <Label color={t.red} size={12}>{bodyProblem}</Label>}
            </div>
            <TextArea label="Memory" value={body} minRows={6} maxRows={18} invalid={!!bodyProblem} testId={`${testId}-body`} onChange={setBody} />
            <Label color={muted(t, 0.7)} size={12}>Changes apply to new conversations. Ones already running keep what they read.</Label>
          </div>
        </>
      )}
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete} width={420} testId={`${testId}-delete-dialog`}>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Delete “${title || name}”?`}</AlertDialogTitle>
          <AlertDialogDescription>{`${FORGETS[scope.kind]} forgets it${entry?.project?.replaces ? ', with the older versions it replaced' : ''}. This can’t be undone.`}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose variant="outline" testId={`${testId}-delete-cancel`}>Cancel</AlertDialogClose>
          <AlertDialogClose variant="destructive" testId={`${testId}-delete-confirm`} onClick={() => void remove()}>Delete memory</AlertDialogClose>
        </AlertDialogFooter>
      </AlertDialog>
    </div>
  )
}

/** Saving, saved, or nothing. */
export function SaveLabel({ state, conflictText }: { state: SaveState; conflictText?: string }) {
  const t = useTheme()
  if (state === 'saving') return <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 4 }}><Spinner size={11} color={muted(t, 0.6)} /><Label color={muted(t, 0.7)} size={12}>Saving…</Label></div>
  if (state === 'saved') return <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 4 }}><Icon source={N.check} size={12} color={muted(t, 0.7)} /><Label color={muted(t, 0.7)} size={12}>Saved</Label></div>
  if (state === 'conflict' && conflictText) return <div role="status" style={{ display: 'flex' }}><Label color={muted(t, 0.8)} size={12}>{conflictText}</Label></div>
  if (state === 'error') return <div role="status" style={{ display: 'flex' }}><Label color={t.red} size={12}>Not saved</Label></div>
  return null
}
