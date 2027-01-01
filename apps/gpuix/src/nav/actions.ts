// Thread and project writes from the panel, title bar and dialogs, with the
// desktop's RPCs (`state/rpc.ts`). Each updates the lists at once; the events
// subscription confirms them.
import { RpcCallError, type KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { seedFromGet } from '../../../../packages/koko-client/src/transcript.ts'
import { codes, isFreeChatProject, type DiffLayout, type MachineId, type ProviderInstance, type SavedSession, type Thread, type ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { newChats } from '../composer/newChats.ts'
import { pendingFor, removePending } from '../composer/pending.ts'
import { machineHub } from '../machines/index.ts'
import { asListed, byPinnedThenNewest, ownProjectOf, replaceListed } from '../machines/merged.ts'
import { forgetThreadTranscript, getPane, getPaneIds, getState, localClient, machineOfThreadId, noteConfirmedArchive, noteConfirmedProject, noteConfirmedThread, projectClient, refreshLists, selectDraft, selectPaneThread, selectThread, set, threadClient, type StateThread } from '../state.ts'
import { archivedBatchCount } from './archiveSearch.ts'
import { markArchived, markUnarchived } from './live.ts'
import { toastProblem } from '../problems/toast.ts'
import { isArchiveNewActivity } from '../../../../packages/koko-client/src/problems.ts'
import { toast } from '../shell/toasts.tsx'
import { getNav, setNav, type NavState } from './store.ts'
import { addProjectToCurrentSpace } from '../spaces/add.ts'
import { settlementKey } from '../sidebar/activity.ts'
import { isSnoozed, snoozeAdvanceTarget, snoozePatch, snoozeRestorePatch, wakeLabel, WAKE_PATCH, type SnoozeChoice } from '../../../../packages/koko-client/src/snooze.ts'
import { undoToast } from './undo.ts'
import { visibleSidebarRows } from '../sidebar/visibleRows.ts'
import { openThread } from './history.ts'
import { sessionClient, sessionProjectId } from './sessionSource.ts'
import { migrationSeed } from './migrate.ts'

function rpc(owner: { thread?: ThreadId; project?: string }) {
  const client = owner.project ? projectClient(owner.project) : threadClient(owner.thread)
  if (!client) throw new Error('Not connected to kokod')
  return client
}

/** The message an error carries, for a dialog line. */
export function errorText(error: unknown): string {
  return errorMessage(error)
}

/**
 * List a daemon's answer over its row. `machineId` names the row's machine (`null` for this
 * machine); left out, the first listed row with the id decides, as before. Thread ids are
 * unique per machine, so a known machine must never replace a same-id row of another one.
 */
function replaceThread(thread: Thread, machineId?: MachineId | null) {
  const listed = (machineId === undefined
    ? getState().threads.find((t) => t.id === thread.id)
    : getState().threads.find((t) => t.id === thread.id && t.machineId === (machineId ?? undefined))) as StateThread | undefined
  // Another machine's row lives in the set: patch it there, so a list read of
  // that machine in flight replays the position instead of putting it back.
  const owner = machineId ?? listed?.machineId
  if (owner) machineHub().set.patchThread(owner, thread)
  else noteConfirmedThread(thread)
  if (listed) set({ threads: replaceListed(getState().threads, listed, thread) })
}

/** Rename, pin, settle, reopen, snooze, or remember a diff layout (`updateThread`; `diff_layout: null` resets to the default). */
export async function updateThread(threadId: ThreadId, patch: { title?: string; pinned?: boolean; keep_out_of_older?: boolean; settle?: boolean; move_out_of_older?: boolean; diff_layout?: DiffLayout | null; tags?: string[]; snoozed_until?: string | null; snooze_indefinitely?: boolean; snooze_client_now?: string }, listed?: StateThread) {
  // A caller holding the listed row names its machine, so the call and the
  // replacement land on that machine even when another lists the same id.
  const client = listed ? (listed.machineId ? threadClient(threadId, listed.machineId) : localClient()) : rpc({ thread: threadId })
  if (!client) throw new Error('Not connected to kokod')
  const thread = await client.call('threads.update', { thread_id: threadId, ...patch })
  replaceThread(thread, listed ? listed.machineId ?? null : undefined)
  // Pinned threads sort first; keep the list in the desktop's order.
  set({ threads: [...getState().threads].sort(byPinnedThenNewest) })
  return thread
}

const byPinnedThenRecent = byPinnedThenNewest

/**
 * Settle or reopen a thread. The daemon records the settle, so every client groups it the same way and it
 * survives restarts; a daemon too old to know the field answers without `older_at`, and the local mark this
 * window kept before carries the settle instead. Settling never archives or stops anything.
 */
export async function setThreadSettled(thread: StateThread, settle: boolean) {
  const key = settlementKey(thread)
  if (!settle) {
    if (thread.older_at) await updateThread(thread.id, { move_out_of_older: true }, thread)
    const settled = { ...getNav().settled }
    delete settled[key]
    setNav({ settled, activityCollapsed: { ...getNav().activityCollapsed, active: false } })
    return
  }
  const before = getState().threads.find(t => settlementKey(t) === key)
  if (!before || before.last_seq !== thread.last_seq || before.pinned !== thread.pinned || before.status !== thread.status) return
  if (before.coordinator_project_id || before.status === 'running' || before.status === 'awaiting-approval' || before.status === 'archived' || getNav().pending[before.id] || getNav().activity[before.id]) return
  // Settling the open thread moves selection to the next active one, so keyboard flow never lands on a settled row.
  const listed = getState().threads
  const at = listed.findIndex(t => settlementKey(t) === key)
  const active = (t: StateThread) => settlementKey(t) !== key && t.status !== 'archived' && !t.older_at && !getNav().settled[settlementKey(t)]
  const next = getState().selectedId === thread.id ? (listed.slice(at + 1).find(active) ?? listed.slice(0, at).reverse().find(active)) : undefined
  const updated = await updateThread(thread.id, { settle: true, ...(thread.pinned ? { pinned: false } : {}) }, thread)
  const current = getState().threads.find(t => settlementKey(t) === key)
  if (!current) return
  const daemonSettled = !!updated.older_at
  const mark = { seq: current.last_seq, at: Date.now() }
  const nav = getNav()
  const unread = { ...nav.automaticUnread }
  delete unread[thread.id]
  const settled = { ...nav.settled }
  if (daemonSettled) delete settled[key]
  else settled[key] = mark
  setNav({
    settled,
    automaticUnread: unread,
    ...(current.status === 'failed' ? { attentionDismissals: { ...nav.attentionDismissals, [thread.id]: mark.seq } } : {}),
  })
  if (getState().selectedId === thread.id) {
    if (next) void selectThread(next.id, next.machineId)
    else selectDraft(isFreeChatProject(thread.project_id) ? undefined : thread.project_id)
  }
  undoToast('Thread settled', () => {
      const live = getNav()
      if (!daemonSettled && live.settled[key] !== mark) return
      const settled = { ...live.settled }
      delete settled[key]
      const attentionDismissals = { ...live.attentionDismissals }
      if (current.status === 'failed' && attentionDismissals[thread.id] === mark.seq) {
        const previous = nav.attentionDismissals[thread.id]
        if (previous === undefined) delete attentionDismissals[thread.id]
        else attentionDismissals[thread.id] = previous
      }
      setNav({ settled, attentionDismissals, ...(nav.automaticUnread[thread.id] ? { automaticUnread: { ...live.automaticUnread, [thread.id]: true } } : {}) })
      const reopen = daemonSettled && getState().threads.find(t => settlementKey(t) === key)?.older_at
        ? updateThread(thread.id, { move_out_of_older: true, ...(thread.pinned ? { pinned: true } : {}) }, thread)
        : thread.pinned ? updateThread(thread.id, { pinned: true }, thread) : Promise.resolve()
      void reopen.catch(e => toastProblem(e, { action: 'reopen the thread', projectId: thread.project_id }))
  })
}

/** Settle the thread, or reopen it when settled (the assignable shortcut, #1).
 *  False when settling cannot act, so the chord is not consumed: running,
 *  waiting, archived, coordinator, pending and busy threads stay active,
 *  the same guard the row and palette actions apply. */
export function toggleThreadSettled(thread: StateThread): boolean {
  const nav = getNav()
  const settled = !!thread.older_at || !!nav.settled[settlementKey(thread)]
  if (!settled && (thread.coordinator_project_id || thread.status === 'running' || thread.status === 'awaiting-approval' || thread.status === 'archived' || nav.pending[thread.id] || nav.activity[thread.id])) return false
  void setThreadSettled(thread, !settled).catch(e => toastProblem(e, { action: settled ? 'reopen the thread' : 'settle the thread', projectId: thread.project_id }))
  return true
}

/** The sidebar's Archived row counts this machine's archived threads; it moves at once, and the next list read corrects it. */
function countArchived(projectId: string, by: number) {
  const counts = { ...getState().archivedCounts }
  const next = (counts[projectId] ?? 0) + by
  if (next > 0) counts[projectId] = next
  else delete counts[projectId]
  set({ archivedCounts: counts })
}

/**
 * Archive a saved thread with Undo, or dismiss a failed chat the daemon never saved.
 * False when the archive was refused and the thread stays as it was, so a caller
 * that closes a surface on archive can keep it open instead. `title` names the
 * Undo toast for callers whose verb is not Archive, and `onUndo` runs after the
 * thread is back, for reopening the surface the archive closed.
 */
export async function archiveThread(threadId: ThreadId, options?: { title?: string; onUndo?: () => void }): Promise<boolean> {
  const attempt = newChats.get(threadId)
  const listed = getState().threads.find((t) => t.id === threadId) as StateThread | undefined
  const childRow = listed ? undefined : (getNav().children[threadId] as (Thread & { machineId?: MachineId }) | undefined)
  // A failed create belongs to the machine it was attempted on, even when a
  // same id thread is listed on another machine: resolving through the listed
  // row would archive or forget the wrong machine's thread and copy. Without
  // an attempt, the listed or child row names the owner, and the hub lookup
  // is the last resort. `undefined` is the machine the user is at.
  const ownerMachineId = attempt
    ? attempt.machineId ? machineOfThreadId(threadId, attempt.machineId) : undefined
    : listed?.machineId ?? childRow?.machineId ?? machineOfThreadId(threadId)
  // Only the owner's own row may name the seen sequence, the count, or Undo.
  const ownListed = listed?.machineId === ownerMachineId ? listed : undefined
  const ownChild = childRow?.machineId === ownerMachineId ? childRow : undefined
  const ownerClient = attempt && !ownerMachineId ? localClient() : threadClient(threadId, ownerMachineId)
  if (!ownerClient) throw new Error('Not connected to kokod')
  const owner = ownerClient
  let archivedChildren = 0
  let archivedChildIds: ThreadId[] = []
  try {
    // Finished children archived with it (#457): the Undo toast names them.
    // The archive names the listed row's `last_seq`, so activity that landed
    // after a stale sidebar row was drawn refuses it instead of being buried
    // unseen (#1085). An older daemon ignores the sequence.
    const result = await owner.call('threads.archive', { thread_id: threadId, ...(ownListed ? { seen_last_seq: ownListed.last_seq } : {}) })
    archivedChildIds = result.archived_child_thread_ids ?? []
    archivedChildren = archivedChildIds.length
  } catch (error) {
    // The row stays, the lists refresh to what actually landed, and one
    // short notice says why; this is not a failure to report again.
    if (isArchiveNewActivity(error)) {
      // Its turn-completed event may never have arrived here either: the
      // row reads unread until opened, unless it is the open thread.
      if (ownListed && !ownListed.parent_thread_id && getState().selectedId !== threadId && !getNav().automaticUnread[threadId])
        setNav({ automaticUnread: { ...getNav().automaticUnread, [threadId]: true } })
      void refreshLists()
      toast('Not archived: this thread has new activity')
      return false
    }
    // A failed create may have saved its row before failing. Dismiss only when its owner confirms it is missing.
    if (!(error instanceof RpcCallError) || error.code !== codes.NOT_FOUND ||
      attempt?.state !== 'failed' || attempt.outboxId || newChats.get(threadId) !== attempt) throw error
    for (const paneId of getPaneIds()) {
      if (getPane(paneId)?.selectedId === threadId) void selectPaneThread(paneId, null)
    }
    for (const send of pendingFor(threadId)) removePending(threadId, send.id)
    forgetThreadTranscript(threadId, ownerMachineId)
    newChats.forget(threadId)
    return true
  }
  if (attempt?.state === 'failed' && newChats.get(threadId) === attempt) newChats.forget(threadId)
  markArchived(threadId)
  // The saved copies go now, not when the archive event lands: parent and
  // children archived with it, keyed by the machine that owns them.
  for (const id of [threadId, ...archivedChildIds]) forgetThreadTranscript(id, ownerMachineId)
  if (ownListed?.machineId) machineHub().set.removeThread(ownListed.machineId, threadId)
  else if (!ownerMachineId) noteConfirmedArchive(threadId)
  // The Archived count moves by the whole batch (#457): a child thread lives
  // only in the children map, and archiving one counts its finished children
  // even though the child itself is not counted. Another machine's threads
  // are not in this machine's count. Undo takes the same number back off.
  const child = ownChild
  const counted = ownListed && !ownListed.machineId ? archivedBatchCount(ownListed, archivedChildren) : child && !child.machineId ? archivedBatchCount(child, archivedChildren) : 0
  const countedProjectId = ownListed?.project_id ?? child?.project_id
  if (counted && countedProjectId) countArchived(countedProjectId, counted)
  if (!ownListed?.parent_thread_id) {
    // Undo restores the pre-archive updated_at, so the thread keeps its exact
    // place in the lists instead of jumping to the top. Archiving ends a
    // snooze, so Undo also puts the snooze back: exact prior state, not just
    // place. An explicit Unarchive still comes back awake.
    const prior = ownListed ?? child
    const priorSnooze = prior ? { snoozed_until: prior.snoozed_until, snoozed_indefinitely: prior.snoozed_indefinitely } : undefined
    undoToast(options?.title ?? (archivedChildren ? `Thread archived with ${archivedChildren} child thread${archivedChildren === 1 ? '' : 's'}` : 'Thread archived'), () =>
      void unarchiveThread(threadId, owner, ownListed?.updated_at, counted, priorSnooze)
        .then(() => options?.onUndo?.())
        .catch((e) => toastProblem(e, { action: 'bring the thread back', ...(ownListed ? { projectId: ownListed.project_id } : {}) })),
    )
  }
  // Hold the project in place (#722): if this was its last visible thread,
  // hide-empty or a filter would drop the header and shift every row below
  // it up under the pointer. A child thread lives only in the children map,
  // so its project comes from there. Navigation clears the hold; more
  // archives add to it.
  const heldProjectId = ownListed?.project_id ?? ownChild?.project_id
  if (heldProjectId && !isFreeChatProject(heldProjectId) && !getNav().heldProjects.includes(heldProjectId))
    setNav({ heldProjects: [...getNav().heldProjects, heldProjectId] })
  set({ threads: getState().threads.filter((t) => t.id !== threadId || t.machineId !== ownerMachineId) })
  if (getNav().children[threadId]) {
    const children = { ...getNav().children }
    delete children[threadId]
    setNav({ children })
  }
  // Archiving the open thread leaves it on screen, as the desktop does; it reopens from history.
  return true
}

/** Bring an archived thread back (`threads.unarchive`): idle, at the top of its list, ready to continue. `owner` is the
 *  machine it is on when that is not the one the user is at. `knownRestored` is how many of the restored batch the
 *  Archived count carries, when the caller knows it (the archive Undo, the archived list's folded row); the result
 *  does not name the children that came back with it (#457), so a caller that does not know leaves it out and the
 *  list read below settles the count. `restoreSnooze` is the snooze the thread had before archiving (the archive
 *  Undo): archiving ended it, so it goes back on before the row returns. Left out, the thread comes back awake. */
export async function unarchiveThread(threadId: ThreadId, owner: ReturnType<typeof rpc> = rpc({ thread: threadId }), restoreUpdatedAt?: string, knownRestored?: number, restoreSnooze?: Pick<Thread, 'snoozed_until' | 'snoozed_indefinitely'>): Promise<Thread> {
  let thread = await owner.call('threads.unarchive', { thread_id: threadId, ...(restoreUpdatedAt ? { restore_updated_at: restoreUpdatedAt } : {}) })
  const snooze = restoreSnooze ? snoozeRestorePatch(restoreSnooze) : null
  let restoreError: unknown
  if (snooze) {
    try {
      thread = await owner.call('threads.update', { thread_id: threadId, ...snooze })
    } catch (e) {
      // The thread is back either way; its row returns below and the caller
      // still hears that the snooze did not.
      restoreError = e
    }
  }
  markUnarchived(threadId)
  const local = owner === threadClient(null)
  if (local) noteConfirmedThread(thread)
  if (local) {
    const restored = knownRestored ?? (thread.parent_thread_id ? 0 : 1)
    if (restored) countArchived(thread.project_id, -restored)
  }
  if (local && !thread.parent_thread_id) {
    if (!getState().threads.some((t) => t.id === threadId && !(t as StateThread).machineId)) set({ threads: [thread, ...getState().threads].sort(byPinnedThenRecent) })
    else replaceThread(thread, null)
  }
  void refreshLists()
  if (restoreError) throw restoreError
  return thread
}

/** Pin or unpin with Undo (#47). The daemon publishes pins quietly, so Undo
 * restores the exact prior place, pin order included. */
export async function togglePin(thread: StateThread) {
  const pinned = !thread.pinned
  await updateThread(thread.id, { pinned }, thread)
  undoToast(pinned ? 'Thread pinned' : 'Thread unpinned', () =>
    void updateThread(thread.id, { pinned: !pinned }, thread).catch((e) => toastProblem(e, { action: pinned ? 'unpin the thread' : 'pin the thread', projectId: thread.project_id })),
  )
}

/** The next active (not snoozed) thread in visible sidebar order, wrapping past the last row. */
function nextActiveThreadId(currentId: ThreadId): ThreadId | null {
  const rows = visibleSidebarRows().filter((row) => row.kind === 'thread' && !isSnoozed(row.thread))
  const ids = rows.map((row) => (row as Extract<typeof row, { kind: 'thread' }>).thread.id)
  return snoozeAdvanceTarget(ids, currentId)
}

/**
 * Snooze a thread (#47): it leaves the active list for the Snoozed section,
 * keeps working in the background, and wakes at its deadline or early on an
 * approval, question, failure or new message. Snoozing the open thread
 * advances to the next active one. Undo restores the prior snooze state.
 */
export async function snoozeThread(thread: StateThread, choice: SnoozeChoice) {
  const prior = { snoozed_until: thread.snoozed_until, snoozed_indefinitely: thread.snoozed_indefinitely }
  const wasOpen = getState().selectedId === thread.id
  const next = wasOpen ? nextActiveThreadId(thread.id) : null
  await updateThread(thread.id, snoozePatch(choice), thread)
  const label = 'indefinitely' in choice ? 'Snoozed indefinitely' : `Snoozed ${wakeLabel({ snoozed_until: choice.until.toISOString() })}`
  undoToast(label, () =>
    void updateThread(thread.id, snoozeRestorePatch(prior) ?? { ...WAKE_PATCH }, thread).catch((e) => toastProblem(e, { action: 'undo the snooze', projectId: thread.project_id })),
  )
  if (wasOpen && next && getState().selectedId === thread.id) {
    const target = getState().threads.find((t) => t.id === next)
    openThread(next, target?.machineId)
  }
}

/** Wake a snoozed thread now, with Undo back to its prior snooze. */
export async function wakeThread(thread: StateThread) {
  const prior = { snoozed_until: thread.snoozed_until, snoozed_indefinitely: thread.snoozed_indefinitely }
  await updateThread(thread.id, { ...WAKE_PATCH }, thread)
  undoToast('Thread woken', () => {
    const restore = snoozeRestorePatch(prior)
    if (restore) void updateThread(thread.id, restore, thread).catch((e) => toastProblem(e, { action: 'snooze the thread again', projectId: thread.project_id }))
  })
}

/** The conversation so far as plain text (user and assistant turns, tool calls in one line), to seed a new thread. */
async function transcriptText(client: KokoClient, threadId: ThreadId): Promise<string> {
  const open = getState().selectedId === threadId && getState().open.loaded ? getState().open : null
  const t = open ?? seedFromGet(await client.call('threads.get', { thread_id: threadId, include_tool_output: false }))
  const lines: string[] = []
  for (const b of t.blocks) {
    if (b.kind === 'user') {
      const text = b.message.parts
        .map((p) =>
          p.type === 'text'
            ? p.text
            : p.type === 'file_mention'
              ? `@${p.path}`
              : p.type === 'skill'
                ? `$${p.name}`
                : p.type === 'mention'
                  ? `@${p.display_name ?? p.name}`
                  : `[${p.type}]`,
        )
        .join('')
      lines.push(`User:\n${text}`)
    } else if (b.kind === 'assistant' && b.text.trim()) {
      lines.push(`Assistant:\n${b.text.trim()}`)
    } else if (b.kind === 'tool') {
      const detail = typeof b.call.input === 'object' && b.call.input ? JSON.stringify(b.call.input).slice(0, 200) : ''
      lines.push(`Tool ${b.call.name}: ${detail}`)
    }
  }
  return lines.join('\n\n')
}

/** Start a new thread with another agent, seeded with the conversation so far (`handOff`). */
export async function handOff(threadId: ThreadId, provider: ProviderInstance, model?: string): Promise<ThreadId> {
  const thread = (getState().threads.find((t) => t.id === threadId) ?? getNav().children[threadId]) as StateThread | undefined
  if (!thread) throw new Error('Thread not found')
  const client = thread.machineId ? threadClient(threadId, thread.machineId) : localClient()
  if (!client) throw new Error('Not connected to kokod')
  const transcript = await transcriptText(client, threadId)
  const seed = [
    'You are taking over a coding session that another agent started in this repository. Continue from where it left off.',
    'Do not redo completed work. Read the transcript, then ask what to do next if the last request is already done.',
    '',
    'Transcript so far:',
    '',
    transcript,
  ].join('\n')
  // The owning machine knows the project by its own id, not the merged row's.
  const created = await client.call('threads.create', {
    project_id: ownProjectOf(thread),
    provider,
    permission_mode: thread.permission_mode,
    model,
    message: { parts: [{ type: 'text', text: seed }] },
  })
  // Patch the owning machine's list and list the new thread in listed form,
  // so it keeps its machine and project mapping instead of reading as local.
  if (thread.machineId) machineHub().set.patchThread(thread.machineId, created)
  else noteConfirmedThread(created)
  const row = asListed(thread, created)
  set({ threads: [row, ...getState().threads.filter((x) => x.id !== created.id || x.machineId !== row.machineId)] })
  setNav({ page: 'home' })
  void selectThread(created.id, thread.machineId)
  return created.id
}

/**
 * "Migrate to project…": continue a thread started in the wrong project in the right one. A new thread on the same
 * agent, model and permission mode starts in `projectId`, seeded with the conversation so far and told the folder
 * changed; with `archive`, the original is archived (the toast's Undo brings it back). Both live on the same machine.
 */
export async function migrateThread(threadId: ThreadId, projectId: string, opts: { archive: boolean }): Promise<ThreadId> {
  const client = rpc({ thread: threadId })
  const thread = getState().threads.find((t) => t.id === threadId) ?? getNav().children[threadId]
  if (!thread) throw new Error('Thread not found')
  if (thread.project_id === projectId) throw new Error('The thread is already in that project')
  const target = getState().projects.find((p) => p.id === projectId)
  if (!target) throw new Error('Project not found')
  const source = getState().projects.find((p) => p.id === thread.project_id)
  const seed = migrationSeed({ name: source && !isFreeChatProject(source.id) ? source.name : null, path: thread.cwd }, target, await transcriptText(client, threadId))
  const created = await client.call('threads.create', {
    project_id: target.id,
    provider: thread.provider,
    permission_mode: thread.permission_mode,
    ...(thread.model ? { model: thread.model } : {}),
    ...(thread.effort ? { effort: thread.effort } : {}),
    ...(thread.title ? { title: thread.title } : {}),
    message: { parts: [{ type: 'text', text: seed }] },
  })
  set({ threads: [created, ...getState().threads.filter((x) => x.id !== created.id)] })
  setNav({ page: 'home' })
  void selectThread(created.id)
  if (opts.archive) {
    // The new thread already runs: a refused archive leaves the original listed and says so.
    await archiveThread(threadId).catch((e) => toastProblem(e, { action: 'archive the original thread', projectId: thread.project_id }))
  }
  return created.id
}

/** Resume a saved provider session as a Koko thread, then open it (`SessionsDialog` `resume`). */
export async function resumeSession(
  session: SavedSession,
  projectId: string | null,
  scope: NonNullable<NavState['sessions']>,
  client: KokoClient,
  machineId: MachineId | undefined,
) {
  const connection = client.info
  const sameSource = () => sessionClient(machineId) === client && client.info === connection
  const current = () => getNav().sessions === scope && sameSource()
  if (!current()) return
  let thread: Thread
  try {
    thread = await client.call('sessions.resume', { provider: session.provider, session_id: session.id, project_id: sessionProjectId(projectId, machineId) })
  } catch (error) {
    if (current()) throw error
    return
  }
  if (!sameSource()) return
  if (client === localClient()) await refreshLists()
  else if (machineId) await machineHub().refreshMachineLists(machineId)
  if (!current()) return
  setNav({ page: 'home', sessions: null })
  void selectThread(thread.id, machineId)
}

/** Add a project folder (`addProject`) and open its draft. */
export async function addProject(folder: string) {
  return addProjectToCurrentSpace(folder)
}

/**
 * Change a project's display name (never its folder). The sidebar shows the new name at once; a refusal puts the old
 * one back and rejects with the daemon's message.
 */
export async function renameProject(projectId: string, name: string) {
  const before = getState().projects.find((p) => p.id === projectId)
  if (!before) return
  const patch = (value: string) => set({ projects: getState().projects.map((p) => (p.id === projectId ? { ...p, name: value } : p)) })
  patch(name)
  try {
    const project = await rpc({ project: projectId }).call('projects.update', { project_id: projectId, name })
    noteConfirmedProject(project, before)
    set({ projects: getState().projects.map((p) => (p.id === projectId ? project : p)) })
  } catch (error) {
    patch(before.name)
    throw error
  }
}

export async function removeProject(projectId: string) {
  await rpc({ project: projectId }).call('projects.remove', { project_id: projectId })
  await refreshLists()
}

/** Remove one machine's copy of a project (its folder is gone there); the other machines keep theirs. */
export async function removeProjectCopy(projectId: string, machineId: MachineId) {
  const client = projectClient(projectId, machineId)
  if (!client) throw new Error('Not connected to kokod')
  await client.call('projects.remove', { project_id: projectId })
  await machineHub().refreshMachineLists(machineId)
  await refreshLists()
}
