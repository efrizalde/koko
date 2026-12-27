// Schedules (#297): the list the Schedules page shows, kept fresh by `schedules.changed`. A schedule lives on the daemon of the
// machine that keeps it (`homes.ts`): this computer's, or another machine's in the network. The list is every reachable
// machine's schedules together, each machine's last list kept for when it is away.
import { useEffect, useState, useSyncExternalStore } from 'react'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { configDir } from '../environments/registry.ts'
import type {
  KokoClient,
} from '../../../../packages/koko-client/src/client.ts'
import type {
  ProjectId,
  RepoScheduleProblem,
  Schedule,
  ScheduleDraft,
  ScheduleRun,
  ScheduleSessionsOnDelete,
  ScheduleTiming,
  SchedulesChangedNotification,
  Thread,
} from '../../../../packages/koko-client/src/types.ts'
import { NETWORK_FEATURES, REPO_SCHEDULES_FILE } from '../../../../packages/koko-client/src/types.ts'
import { OfflineError } from '../../../../packages/koko-client/src/machineClient.ts'
import { isOutcomeUnknown } from '../../../../packages/koko-client/src/client.ts'
import { replaySchedulePositions } from '../../../../packages/koko-client/src/listReplay.ts'
import { failure, type Failure } from '../problems/Line.tsx'
import { toastProblem } from '../problems/toast.ts'
import { getClient, useApp } from '../state.ts'
import { machineHub, useMachines } from '../machines/index.ts'
import { toast } from '../shell/toasts.tsx'
import { openThread } from '../nav/history.ts'
import { listKey, mergeLists, type Holder, type ListedSchedule, type MachineList, type Machines, type ProjectCopies } from './homes.ts'

export type { ListedSchedule } from './homes.ts'

/** A new schedule being written, before its first save. */
export interface NewSchedule {
  prompt: string
  projectId: ProjectId | null
  /** Changes each time "New schedule" or "Schedule…" opens one, so the editor starts over. */
  nonce: number
  /** An example's name and timing (the empty page's examples). */
  name?: string
  timing?: ScheduleTiming
  target?: { thread: Thread; holder: Holder }
}

interface State {
  /** Every machine's schedules, keyed by `listKey`. */
  schedules: Record<string, ListedSchedule>
  loaded: boolean
  error: Failure | null
  holderErrors: Record<Holder, Failure | undefined>
  /** The home machine's time zone, for new schedules. */
  timeZone: string
  /** Each keeper's time zone from its own schedule list, only while it has answered: `''` is this computer. */
  timeZones: Record<Holder, string>
  /** The open schedule's list key. */
  openId: string | null
  creating: NewSchedule | null
  /** The schedule whose delete is being confirmed (its list key). */
  deleting: string | null
  /** This computer's projects whose `.koko/schedules.json` can't be read as a whole (#300). */
  repoProblems: RepoScheduleProblem[]
  /** Suggested automations (#301) dismissed for good, by template id. Saved on this computer. */
  dismissedSuggestions: string[]
  /** "Not now" on the Suggested section: hidden until the app restarts. */
  suggestionsHidden: boolean
}

const suggestionsFile = () => path.join(configDir(), 'schedules-suggestions.json')
function loadDismissed(): string[] {
  try {
    const saved = JSON.parse(readFileSync(suggestionsFile(), 'utf8')) as { dismissed?: unknown }
    return Array.isArray(saved.dismissed) ? saved.dismissed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

let state: State = {
  schedules: {},
  loaded: false,
  error: null,
  holderErrors: {},
  timeZone: '',
  timeZones: {},
  openId: null,
  creating: null,
  deleting: null,
  repoProblems: [],
  dismissedSuggestions: loadDismissed(),
  suggestionsHidden: false,
}

/** Dismiss a suggested automation for good (#301); "Not now" only hides the section for this run. */
export function dismissSuggestion(id: string) {
  const dismissedSuggestions = [...new Set([...state.dismissedSuggestions, id])]
  setSchedules({ dismissedSuggestions })
  try {
    mkdirSync(configDir(), { recursive: true })
    const file = suggestionsFile()
    writeFileSync(`${file}.tmp`, JSON.stringify({ dismissed: dismissedSuggestions }))
    renameSync(`${file}.tmp`, file)
  } catch {}
}

export function hideSuggestions() {
  setSchedules({ suggestionsHidden: true })
}
const listeners = new Set<() => void>()
export const scheduleState = () => state
export function setSchedules(patch: Partial<State>) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}
export function useSchedules<T>(selector: (s: State) => T) {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => selector(state),
  )
}

/** Each machine's last list: `''` is this computer. The other machines' lists are saved, so a machine that is away when the app
 * starts still shows its rows, marked unavailable. */
const lists: Record<Holder, MachineList> = {}
const cacheFile = () => path.join(configDir(), 'schedules-cache.json')
let cacheLoaded = false
function loadCache() {
  if (cacheLoaded) return
  cacheLoaded = true
  try {
    const saved = JSON.parse(readFileSync(cacheFile(), 'utf8')) as Record<string, Schedule[]>
    for (const [holder, schedules] of Object.entries(saved)) if (holder && Array.isArray(schedules) && !lists[holder]) lists[holder] = { schedules, offline: true }
  } catch {}
}
function saveCache() {
  try {
    const out = Object.fromEntries(Object.entries(lists).filter(([holder]) => holder).map(([holder, list]) => [holder, list.schedules]))
    mkdirSync(configDir(), { recursive: true })
    const file = cacheFile()
    writeFileSync(`${file}.tmp`, JSON.stringify(out))
    renameSync(`${file}.tmp`, file)
  } catch {}
}
function publish(patch: Partial<State> = {}) {
  setSchedules({ schedules: mergeLists(lists), ...patch })
}
/**
 * A list read in flight for one keeper, and the rows confirmed while it runs
 * (`listReplay.ts`): their position replays over the read's snapshot instead
 * of being put back, and the change schedules one follow-up read rather than
 * joining this one, which may predate it.
 */
interface ScheduleRead {
  puts: Map<string, Schedule>
  drops: Set<string>
  again: boolean
}
const scheduleReads = new Map<Holder, Set<ScheduleRead>>()
function beginScheduleRead(holder: Holder): ScheduleRead {
  const read: ScheduleRead = { puts: new Map(), drops: new Set(), again: false }
  const active = scheduleReads.get(holder) ?? new Set()
  active.add(read)
  scheduleReads.set(holder, active)
  return read
}
function finishScheduleRead(holder: Holder, read: ScheduleRead, snapshot: Schedule[]): { schedules: Schedule[]; again: boolean } {
  scheduleReads.get(holder)?.delete(read)
  return { schedules: replaySchedulePositions(snapshot, read.puts.values(), read.drops), again: read.again }
}
function noteSchedulePut(holder: Holder, schedule: Schedule, before: Schedule | undefined) {
  if (before && JSON.stringify(before) === JSON.stringify(schedule)) return
  for (const read of scheduleReads.get(holder) ?? []) {
    read.puts.set(schedule.id, schedule)
    read.drops.delete(schedule.id)
    read.again = true
  }
}
function noteScheduleDrop(holder: Holder, id: string) {
  for (const read of scheduleReads.get(holder) ?? []) {
    read.drops.add(id)
    read.puts.delete(id)
    read.again = true
  }
}
function putIn(holder: Holder, schedule: Schedule) {
  const list = lists[holder] ?? { schedules: [], offline: false }
  noteSchedulePut(holder, schedule, list.schedules.find((s) => s.id === schedule.id))
  lists[holder] = { ...list, schedules: [...list.schedules.filter((s) => s.id !== schedule.id), schedule] }
}
function dropFrom(holder: Holder, id: string) {
  const list = lists[holder]
  if (list?.schedules.some((s) => s.id === id)) noteScheduleDrop(holder, id)
  if (list) lists[holder] = { ...list, schedules: list.schedules.filter((s) => s.id !== id) }
}

export function openSchedule(key: string | null) {
  setSchedules({ openId: key, creating: null })
}

/** "New schedule", or "Schedule…" on a task with its text as the prompt. */
export function newSchedule(prompt = '', projectId: ProjectId | null = null, options?: Pick<NewSchedule, 'name' | 'timing' | 'target'>) {
  setSchedules({ openId: null, creating: { prompt, projectId, nonce: Date.now(), ...options } })
}

/** Newest first by creation, as the list shows them, with finished one-time schedules due for cleanup after the rest (#1523). */
export function sortedSchedules(map: Record<string, ListedSchedule>): ListedSchedule[] {
  return Object.values(map).sort((a, b) => Number(!!a.cleanup_at) - Number(!!b.cleanup_at) || b.created_at.localeCompare(a.created_at))
}

// ---- the machines ----

/** The machines as `homes.ts` needs them. */
export function machinesNow(): Machines {
  const hub = machineHub()
  return {
    localId: hub.localMachineId,
    keeps: (id) => !!hub.set.connection(id)?.info?.features?.includes(NETWORK_FEATURES.schedulesHome),
  }
}

/** Every project with each machine's copy of it, and the id the window lists it under. */
export function projectCopies(): ProjectCopies[] {
  const hub = machineHub()
  const local = hub.localMachineId
  return hub.view().projects.map((logical) => ({
    listed: logical.instances.find((i) => i.machineId === local)?.project.id ?? logical.primary.project.id,
    copies: logical.instances.map((i) => ({ machineId: i.machineId, projectId: i.project.id })),
  }))
}

/** Include a directly paired machine while inspecting one of its threads or schedules. */
function remoteHolders(focused?: Holder): string[] {
  const hub = machineHub()
  if (hub.machineCount <= 1 && !focused) return []
  const local = hub.localMachineId
  const holders = hub.connections().filter((c) => c.record.member && c.record.machineId !== local).map((c) => c.record.machineId)
  if (focused && focused !== local && !holders.includes(focused)) holders.push(focused)
  return holders
}

/** The client of the machine that keeps a schedule. Throws a readable error when it is away. */
export function holderClient(holder: Holder): KokoClient {
  if (!holder) {
    const c = getClient()
    if (!c) throw new Error('Reconnect and try again.')
    return c
  }
  return machineHub().clientFor(holder)
}

let generation = 0
async function readList(holder: Holder, token: number): Promise<void> {
  const read = beginScheduleRead(holder)
  try {
    const result = await holderClient(holder).call('schedules.list', {})
    const { schedules, again } = finishScheduleRead(holder, read, result.schedules)
    if (token !== generation) return
    lists[holder] = { schedules, offline: false }
    const timeZones = result.time_zone ? { ...state.timeZones, [holder]: result.time_zone } : state.timeZones
    if (!holder) publish({ timeZone: result.time_zone, timeZones, loaded: true, error: null, repoProblems: result.repo_problems ?? [] })
    else {
      saveCache()
      publish({ timeZones, holderErrors: { ...state.holderErrors, [holder]: undefined } })
    }
    // A change confirmed during this read gets one follow-up read, so fields
    // the replay does not carry (a new name, say) land without another event.
    if (again) await readList(holder, token)
  } catch (error) {
    const { again } = finishScheduleRead(holder, read, [])
    if (token !== generation) return
    // No answer, no zone: a cached zone from before it went away could mislead a new schedule.
    const timeZones = { ...state.timeZones }
    delete timeZones[holder]
    if (!holder) publish({ timeZone: '', timeZones, loaded: true, error: failure('load the schedules', error) })
    else {
      // Away (or a Koko without schedules): its last list stays, marked unavailable.
      if (lists[holder]) lists[holder] = { ...lists[holder]!, offline: true }
      publish({ timeZones, holderErrors: { ...state.holderErrors, [holder]: failure('load the schedules', error) } })
    }
    if (again) await readList(holder, token)
  }
}

export async function refreshSchedules(focused?: Holder) {
  const token = ++generation
  await Promise.all(['', ...remoteHolders(focused)].map((holder) => readList(holder, token)))
}

// Subscribe only to the thread's daemon. Wait for its list before showing cached proposals.
export function useProposalFeed(holder: Holder | null) {
  const online = useMachines().some(m => m.machineId === holder && !m.offline)
  const [ready, setReady] = useState<Holder | null>(null)
  useEffect(() => {
    setReady(null)
    if (holder === null || (holder && !online)) return
    let client: KokoClient
    try { client = holderClient(holder) } catch { return }
    let live = true
    const off = client.onNotification('schedules.changed', value => {
      const event = value as SchedulesChangedNotification
      if (event.deleted_id) dropFrom(holder, event.deleted_id)
      if (event.schedule) putIn(holder, event.schedule)
      publish()
    })
    const readOnce = () => {
      const read = beginScheduleRead(holder)
      void client.call('schedules.list', {}).then(result => {
        const { schedules, again } = finishScheduleRead(holder, read, Array.isArray(result.schedules) ? result.schedules : [])
        if (!live || !Array.isArray(result.schedules)) return
        lists[holder] = { schedules, offline: false }
        publish(result.time_zone ? { timeZones: { ...state.timeZones, [holder]: result.time_zone } } : {})
        setReady(holder)
        if (again) readOnce()
      }).catch(() => { finishScheduleRead(holder, read, []) /* Older daemons may not support schedules. */ })
    }
    readOnce()
    return () => { live = false; off() }
  }, [holder, online])
  return holder !== null && ready === holder && (!holder || online)
}

export function useSchedulesFeed(focused?: Holder) {
  const status = useApp((s) => s.status)
  const machines = useMachines()
  const reachable = machines.filter((m) => !m.isLocal && (m.member || m.machineId === focused) && !m.offline).map((m) => m.machineId).sort().join()
  useEffect(() => {
    const offs: (() => void)[] = []
    const listen = (holder: Holder, client: KokoClient) =>
      offs.push(client.onNotification('schedules.changed', (value) => {
        const event = value as SchedulesChangedNotification
        if (event.deleted_id) {
          dropFrom(holder, event.deleted_id)
          const gone = listKey(holder, event.deleted_id)
          publish({ openId: state.openId === gone ? null : state.openId })
        }
        if (event.schedule) putIn(holder, event.schedule)
        // A permission block or auto-pause surfaces at once, even when the schedule is otherwise quiet.
        // Its own page already shows the card, so there the toast would only duplicate it.
        if (event.attention && !(event.schedule && state.openId === listKey(holder, event.schedule.id))) {
          toast.warning(event.schedule ? `${event.schedule.name} needs attention` : 'A schedule needs attention', { description: event.attention, duration: 10_000 })
        }
        if (holder) saveCache()
        publish()
      }))
    const local = getClient()
    if (local) listen('', local)
    const members = new Set(remoteHolders(focused))
    for (const holder of members) {
      try {
        listen(holder, machineHub().set.handleFor(holder))
      } catch {}
    }
    // A machine that left the network takes its rows with it.
    loadCache()
    // Only once the machines are known: at startup the list of members may not have loaded yet.
    if (machineHub().localMachineId) {
      for (const holder of Object.keys(lists)) if (holder && !members.has(holder)) delete lists[holder]
      saveCache()
    }
    for (const holder of members) if (!machines.find((m) => m.machineId === holder && !m.offline) && lists[holder]) lists[holder] = { ...lists[holder]!, offline: true }
    // Away or gone machines lose their zone at once, before a new schedule can follow a stale one.
    const timeZones = Object.fromEntries(Object.entries(state.timeZones).filter(([holder]) => !holder || (members.has(holder) && machines.some((m) => m.machineId === holder && !m.offline))))
    if (Object.keys(timeZones).length !== Object.keys(state.timeZones).length) publish({ timeZones })
    void refreshSchedules(focused)
    return () => {
      offs.forEach((off) => off())
      generation++
    }
  }, [status, reachable, focused])
}

// ---- changes, each sent to the machine that keeps the schedule ----

/** The holder a schedule the local daemon handed over lives on now. */
function holderOf(schedule: Schedule): Holder {
  const local = machineHub().localMachineId
  return schedule.home_machine_id && schedule.home_machine_id !== local ? schedule.home_machine_id : ''
}

/** Create on this computer; the daemon hands a schedule for a machine that keeps its own over to it. */
export async function createSchedule(draft: ScheduleDraft): Promise<ListedSchedule> {
  const schedule = await holderClient('').call('schedules.create', draft)
  const holder = holderOf(schedule)
  putIn(holder, schedule)
  publish({ openId: listKey(holder, schedule.id), creating: null })
  return { ...schedule, holder }
}

export async function createThreadSchedule(draft: ScheduleDraft, { thread, holder }: NonNullable<NewSchedule['target']>) {
  const client = holderClient(holder)
  // A due timer must not fire between creation and binding, which would start a different thread.
  const created = await client.call('schedules.create', { ...draft, machine: { kind: 'home' }, thread_policy: 'continue', enabled: false })
  let linked: Schedule
  try {
    linked = await client.call('schedules.keep_thread', { id: created.id, thread_id: thread.id })
  } catch (error) {
    try {
      await client.call('schedules.delete', { id: created.id })
      dropFrom(holder, created.id)
      publish()
    } catch (cleanupError) {
      toastProblem(cleanupError, { action: 'remove the unlinked, paused schedule' })
    }
    throw error
  }
  if (draft.enabled) {
    try {
      linked = await client.call('schedules.set_enabled', { id: linked.id, enabled: true })
    } catch (error) {
      toastProblem(error, { action: 'start the new schedule' })
    }
  }
  putIn(holder, linked)
  publish(state.creating?.target?.thread === thread ? { openId: listKey(holder, linked.id), creating: null } : {})
}

/** Save changes where the schedule lives. */
export async function saveSchedule(listed: ListedSchedule, draft: ScheduleDraft): Promise<ListedSchedule> {
  const open = state.openId === listKey(listed.holder, listed.id)
  const schedule = await holderClient(listed.holder).call('schedules.update', { id: listed.id, draft })
  return settle(listed, schedule, open)
}

/** Move to `machineId` (this computer's id for here), with `draft`'s changes. */
export async function moveSchedule(listed: ListedSchedule, machineId: string, draft?: ScheduleDraft): Promise<ListedSchedule> {
  const open = state.openId === listKey(listed.holder, listed.id)
  const schedule = await holderClient(listed.holder).call('schedules.move', { id: listed.id, machine_id: machineId, ...(draft ? { draft } : {}) })
  return settle(listed, schedule, open)
}

/**
 * Record where a saved schedule lives now: the same machine, or another one it moved to. `open`: it was open when the save
 * started, so it stays open on its new machine (the old copy's delete notice may have closed it meanwhile).
 */
function settle(before: ListedSchedule, schedule: Schedule, open: boolean): ListedSchedule {
  const fromHolder = before.holder
  const holder = schedule.home_machine_id ? holderOf(schedule) : fromHolder
  if (holder !== fromHolder) dropFrom(fromHolder, before.id)
  putIn(holder, schedule)
  const key = listKey(holder, schedule.id)
  const still = state.openId === null || state.openId === listKey(fromHolder, before.id)
  publish(open && still && !state.creating ? { openId: key } : {})
  return { ...schedule, holder }
}

/**
 * Point a schedule that keeps its thread at the thread it became after a move (`target`), or at none so the next
 * run starts a new kept thread, then resume it. The daemon re-checks the thread at that run, so resuming a
 * schedule whose thread is still moved pauses it again instead of firing into a replacement.
 */
export async function repointSchedule(schedule: ListedSchedule, target: { thread_id: string; machine_id?: string } | null): Promise<boolean> {
  try {
    const client = holderClient(schedule.holder)
    const pointed = await client.call('schedules.keep_thread', { id: schedule.id, thread_id: target?.thread_id ?? null, machine_id: target?.machine_id ?? '' })
    putIn(schedule.holder, await client.call('schedules.set_enabled', { id: pointed.id, enabled: true }))
    publish()
    return true
  } catch (error) {
    toastProblem(error, { action: target ? 'point the schedule at the moved thread' : 'start a new thread for the schedule' })
    return false
  }
}

export async function setScheduleEnabled(schedule: ListedSchedule, enabled: boolean): Promise<boolean> {
  try {
    putIn(schedule.holder, await holderClient(schedule.holder).call('schedules.set_enabled', { id: schedule.id, enabled }))
    publish()
    return true
  } catch (error) {
    toastProblem(error, { action: enabled ? 'resume the schedule' : 'pause the schedule' })
    return false
  }
}

export async function runScheduleNow(schedule: ListedSchedule): Promise<ScheduleRun | null> {
  try {
    const run = await holderClient(schedule.holder).call('schedules.run', { id: schedule.id })
    if (run.queued && run.thread_id) {
      const threadId = run.thread_id
      const machine = run.machine_id || schedule.holder || undefined
      toast(`${schedule.name} queued behind the running turn`, { action: { label: 'Open', onClick: () => openThread(threadId, machine) } })
    } else if (run.outcome === 'starting') {
      // Accepted on the keeping machine (#497): it launches there and the list follows it live.
      // No Open yet: the thread may not exist until the launch lands.
      toast(`${schedule.name} starting`)
    } else if (run.outcome === 'started' && run.thread_id) {
      const threadId = run.thread_id
      // A run's machine is named from the keeping machine's side: empty is that machine.
      const machine = run.machine_id || schedule.holder || undefined
      toast(`${schedule.name} started`, { action: { label: 'Open', onClick: () => openThread(threadId, machine) } })
    } else {
      toast(run.reason ?? 'The run didn’t start')
    }
    return run
  } catch (error) {
    // Sent to another machine and unanswered (#497): it may already be running there, so this
    // is not a failure and offers no re-run. Refresh the list and let it say what happened.
    // A failure before sending, and any local failure, stays a plain problem.
    if (schedule.holder && isOutcomeUnknown(error)) {
      toast.warning(`${schedule.name}: outcome unknown`, {
        description: 'The request may already be running on the other machine. Check the list before running it again.',
        duration: 10_000,
      })
      void refreshSchedules(schedule.holder)
      return null
    }
    toastProblem(error, { action: 'run the schedule' })
    return null
  }
}

/** A copy, paused, so it never runs twice by accident. Made on this computer, as a new schedule is. */
export async function duplicateSchedule(schedule: ListedSchedule, projectId: ProjectId) {
  const { id: _id, next_run_at: _next, thread_id: _thread, thread_machine_id: _machine, last_run: _last, created_at: _created, updated_at: _updated, home_machine_id: _home, paused_reason: _paused, moved_thread: _moved, holder: _holder, unavailable: _unavailable, repo: _repo, ...draft } = schedule
  try {
    await createSchedule({ ...draft, project_id: projectId, name: `${schedule.name} copy`, enabled: false })
    toast('Copy created, paused')
  } catch (error) {
    toastProblem(error, { action: 'duplicate the schedule' })
  }
}

/**
 * Let a shared schedule (#300) run on this machine. `contentHash` is the content the person reviewed: the daemon re-reads the
 * repository file first and refuses when it changed since, so a newer edit is never approved unseen.
 */
export async function approveSchedule(schedule: ListedSchedule, contentHash: string): Promise<boolean> {
  try {
    putIn(schedule.holder, await holderClient(schedule.holder).call('schedules.approve', { id: schedule.id, content_hash: contentHash }))
    publish()
    toast(`${schedule.name} approved on this computer`)
    return true
  } catch (error) {
    toastProblem(error, { action: 'approve the schedule' })
    void refreshSchedules()
    return false
  }
}

/**
 * A person opened the schedule (#106): its failed runs are no longer news. Best effort; an older daemon has no such call.
 */
export async function markScheduleSeen(schedule: ListedSchedule) {
  try {
    putIn(schedule.holder, await holderClient(schedule.holder).call('schedules.mark_seen', { id: schedule.id }))
    publish()
  } catch {
    // The count stays until the next time it is opened.
  }
}

/** Write a schedule into its project's `.koko/schedules.json`, so everyone with the repository sees it (#300). */
export async function shareSchedule(schedule: ListedSchedule) {
  try {
    putIn(schedule.holder, await holderClient(schedule.holder).call('schedules.share', { id: schedule.id }))
    publish()
    toast(`${schedule.name} added to ${REPO_SCHEDULES_FILE}. Commit it to share it.`)
  } catch (error) {
    toastProblem(error, { action: 'share the schedule with the repository' })
  }
}

/**
 * Delete a schedule, doing `sessions` with the threads its runs started (#301; default keep, the dialog's
 * preselected choice). Returns whether it was deleted: archiving or deleting sessions on a machine that
 * can't be reached refuses and keeps the schedule, so the dialog stays open for another choice.
 */
export async function deleteSchedule(key: string, sessions: ScheduleSessionsOnDelete = 'keep'): Promise<boolean> {
  const schedule = state.schedules[key]
  if (!schedule) return false
  try {
    const result = await holderClient(schedule.holder).call('schedules.delete', { id: schedule.id, sessions })
    dropFrom(schedule.holder, schedule.id)
    publish({ openId: state.openId === key ? null : state.openId })
    const done =
      sessions === 'archive' && result.archived
        ? `, ${result.archived} session${result.archived === 1 ? '' : 's'} archived`
        : sessions === 'delete' && result.deleted
          ? `, ${result.deleted} session${result.deleted === 1 ? '' : 's'} deleted`
          : ''
    toast(`${schedule.name} deleted${done}`)
    if (result.unreachable?.length) toast(`Its run on ${result.unreachable.join(', ')} could not be stopped`)
    return true
  } catch (error) {
    toastProblem(error, { action: 'delete the schedule' })
    return false
  }
}

export async function loadRuns(schedule: ListedSchedule): Promise<{ runs: ScheduleRun[]; olderRunsExist: boolean }> {
  const result = await holderClient(schedule.holder).call('schedules.get', { id: schedule.id, run_limit: 50 })
  putIn(schedule.holder, result.schedule)
  publish()
  return { runs: result.runs, olderRunsExist: !!result.older_runs_exist }
}

/** Whether an error means the keeping machine is away. */
export const isAway = (error: unknown) => error instanceof OfflineError
