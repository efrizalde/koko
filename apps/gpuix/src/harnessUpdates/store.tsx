// This machine's harness update records (`harness_updates.list`, then `harness_updates.changed`), what the person
// dismissed, and the actions behind the rail's update card and Settings › Agent providers. Rules live in `model.ts`.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { HARNESS_UPDATE_CONTROL_FEATURE, HARNESS_UPDATES_CHANGED_NOTIFICATION, type HarnessUpdate, type HarnessUpdatesRunAllResult, type ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { getClient, requireClient, useApp } from '../state.ts'
import { latestSettings, useSettings } from '../settings/store.ts'
import { load, save } from '../shell/persist.ts'
import { toast } from '../shell/toasts.tsx'
import { toastProblem } from '../problems/toast.ts'
import { AGENT_NAMES } from '../onboarding/model.ts'
import { cedeUpdateResultLines, dismiss, justUpdated, queueUpdateResultLines, runAllSummary, updateResultLines, updatedText, updateRows, type Dismissed, type SettingsAnnouncerSection, type UpdateResultLine, type UpdateRow } from './model.ts'

const DISMISSED_KEY = 'koko.harnessUpdates.dismissed'

/** Whether this daemon checks every feed on request, stops an update, and pushes each change. */
export const canControlUpdates = (): boolean => !!getClient()?.info?.features?.includes(HARNESS_UPDATE_CONTROL_FEATURE)

interface State {
  records: HarnessUpdate[]
  dismissed: Dismissed
  /** Kinds whose update this window is asking for right now, one entry per overlapping ask. */
  starting: ProviderKind[]
  allMachines: boolean
  /** Settled results waiting for the announcer, oldest first. */
  spoken: (UpdateResultLine & { id: number })[]
}
let state: State = { records: [], dismissed: {}, starting: [], allMachines: false, spoken: [] }
let nextSpokenId = 1
let nextAskId = 1
/**
 * Asks this window made that have not settled yet. Queued asks have not reached the daemon, so a result settling
 * meanwhile cannot answer them. Armed once the daemon accepts the ask, so a list landing after that speaks the
 * result even without a waiting state in between.
 */
const asked = new Map<number, { kind: ProviderKind; phase: 'queued' | 'pending' | 'armed' }>()
/** Busy entries by ask id, so one ask returning cannot clear another ask for the same kind. */
const busyAsks = new Map<number, ProviderKind>()
/** Open Installed agents sections and the kinds each summary currently owns, keyed by section so updates keep the opening line id. */
const settingsSections = new Map<number, SettingsAnnouncerSection>()
let nextSectionId = 1
let dismissedLoaded = false
const listeners = new Set<() => void>()
const emit = (patch: Partial<State>) => { state = { ...state, ...patch }; for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export function useHarnessUpdates<T>(pick: (s: State) => T): T {
  if (!dismissedLoaded) { dismissedLoaded = true; state = { ...state, dismissed: load<Dismissed>(DISMISSED_KEY, {}) } }
  return useSyncExternalStore(subscribe, () => pick(state))
}

/** Take a new list; settled results queue for the announcer, and an automatic update that just finished gets one quiet toast instead. */
export function receive(records: HarnessUpdate[]) {
  const before = state.records
  const auto = latestSettings()?.auto_update_harnesses ?? false
  const armed = [...asked.values()].filter((ask) => ask.phase === 'armed').map((ask) => ask.kind)
  const lines = updateResultLines(before, records, auto, armed).map((line) => ({ ...line, id: nextSpokenId++ }))
  // A settled kind answers the oldest ask for it, so a duplicate list cannot speak the same result twice and a
  // later update finishing elsewhere cannot borrow the ask.
  const settled = new Set(lines.flatMap((line) => line.kinds))
  if (auto && before.length > 0) for (const record of justUpdated(before, records)) settled.add(record.kind)
  for (const kind of settled) {
    const ask = [...asked.entries()].find(([, item]) => item.kind === kind && item.phase !== 'queued')
    if (ask) asked.delete(ask[0])
  }
  emit({ records, spoken: queueUpdateResultLines(state.spoken, lines) })
  if (before.length === 0 || !auto) return
  const text = updatedText(justUpdated(before, records))
  if (text) toast.success(text, { id: 'harness-updated', description: 'New turns use the new version.' })
}

/**
 * Ask the daemon to check or update one harness. The busy entry clears when the ask returns; the ask itself stays
 * until the result settles, so a list that never showed the waiting state still speaks how the attempt ended.
 * Call `start` when the ask reaches the daemon, `arm` once it accepts, `clearBusy` when the ask returns either
 * way, and `end` when it refuses. A queued ask shows busy without letting an earlier result answer it.
 */
export function beginHarnessAsk(kind: ProviderKind, options: { queued?: boolean; busy?: boolean } = {}): { start: () => void; arm: () => void; clearBusy: () => void; end: () => void } {
  const id = nextAskId++
  asked.set(id, { kind, phase: options.queued ? 'queued' : 'pending' })
  if (options.busy !== false) {
    busyAsks.set(id, kind)
    emit({ starting: [...busyAsks.values()] })
  }
  const clearBusy = () => {
    if (busyAsks.delete(id)) emit({ starting: [...busyAsks.values()] })
  }
  return {
    start: () => { const ask = asked.get(id); if (ask && ask.phase === 'queued') ask.phase = 'pending' },
    arm: () => { const ask = asked.get(id); if (ask) ask.phase = 'armed' },
    clearBusy,
    end: () => { asked.delete(id); clearBusy() },
  }
}

/**
 * The Installed agents section is open. Register once per mount, then `update` with the kinds its summary currently
 * speaks a finished or failed clause for; queued lines those kinds own are ceded to the summary, split where only
 * some kinds are covered. Lines queued before the section opened stay with the follower.
 */
export function registerInstalledAgentsAnnouncer(): { update: (kinds: readonly ProviderKind[]) => void; dispose: () => void } {
  const id = nextSectionId++
  settingsSections.set(id, { since: nextSpokenId, kinds: [] })
  return {
    update: (kinds) => {
      const section = settingsSections.get(id)
      if (!section) return
      section.kinds = [...kinds]
      const spoken = cedeUpdateResultLines(state.spoken, [...settingsSections.values()])
      if (spoken.length !== state.spoken.length || spoken.some((line, index) => line !== state.spoken[index])) emit({ spoken })
    },
    dispose: () => { settingsSections.delete(id) },
  }
}

const ackSpokenLine = (id: number) => emit({ spoken: state.spoken.filter((line) => line.id !== id) })

/** Read the list again (after an action, or for a daemon too old to send `harness_updates.changed`). */
export async function loadHarnessUpdates() {
  const client = getClient()
  if (!client) return
  try { receive((await client.call('harness_updates.list', {})).updates) } catch { /* the next notification or reconnect catches up */ }
}

/**
 * Follow this machine's records while connected, and speak settled update results. Mount once (`App.tsx`), so the
 * announcer outlives the rail card and its rows: a finished update's row goes, the result still lands. One polite
 * live region, cleared before each line fills so a repeat failure speaks again, with a short dwell between queued
 * lines so neither cuts the other off. Lines the Installed agents summary owns are ceded when that section updates,
 * so they never reach the head here. Unmounting before a line fills leaves it queued for the next mount.
 */
export function HarnessUpdatesFollower() {
  const open = useApp((s) => s.status === 'open')
  const head = useHarnessUpdates((s) => s.spoken[0])
  const [spoken, setSpoken] = useState('')
  const deliveredAt = useRef(0)
  useEffect(() => {
    const client = getClient()
    if (!open || !client) return
    // A reconnect starts from the daemon's list, without toasting what changed while away or replaying stale lines.
    asked.clear()
    busyAsks.clear()
    emit({ records: [], spoken: [], starting: [] })
    void loadHarnessUpdates()
    return client.onNotification(HARNESS_UPDATES_CHANGED_NOTIFICATION, (params) => receive((params as { updates: HarnessUpdate[] }).updates))
  }, [open])
  useEffect(() => {
    if (!head) return
    const wait = Math.max(0, deliveredAt.current + 800 - Date.now())
    const clear = setTimeout(() => setSpoken(''), wait)
    const fill = setTimeout(() => { deliveredAt.current = Date.now(); setSpoken(head.text); ackSpokenLine(head.id) }, wait + 50)
    return () => { clearTimeout(clear); clearTimeout(fill) }
  }, [head])
  return <div testId="harness-update-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

/** The harnesses with an update to offer in the rail's card, and the kinds this window just asked to update. */
export function useUpdateRows(): { rows: UpdateRow[]; starting: ProviderKind[] } {
  const records = useHarnessUpdates((s) => s.records)
  const dismissed = useHarnessUpdates((s) => s.dismissed)
  const starting = useHarnessUpdates((s) => s.starting)
  const auto = useSettings().settings?.auto_update_harnesses ?? false
  return { rows: useMemo(() => updateRows(records, dismissed, auto), [records, dismissed, auto]), starting }
}

/** Hide one harness's row until a newer version comes out. */
export function dismissHarness(kind: ProviderKind) {
  const dismissed = dismiss(state.records, state.dismissed, kind)
  save(DISMISSED_KEY, dismissed)
  emit({ dismissed })
}

/** Update harnesses on this machine. Each one waits until its agent is idle. */
export async function updateHarnesses(kinds: readonly ProviderKind[]) {
  const asks = kinds.map((kind) => beginHarnessAsk(kind, { queued: true }))
  try {
    for (const [index, kind] of kinds.entries()) {
      try {
        asks[index].start()
        await requireClient().call('harness_updates.run', { kind })
        asks[index].arm()
      } catch (error) {
        asks[index].end()
        toastProblem(error, { action: `update ${AGENT_NAMES[kind] ?? kind}` })
      }
    }
    await loadHarnessUpdates()
  } finally {
    for (const ask of asks) ask.clearBusy()
  }
}

/** Ask every agent's release feed for its newest version now. Installs nothing. */
export async function checkForHarnessUpdates() {
  try {
    if (!canControlUpdates()) return await loadHarnessUpdates()
    const { updates, unreachable = [] } = await requireClient().call('harness_updates.check', {})
    receive(updates)
    if (unreachable.length === 0) return
    const names = new Intl.ListFormat('en-US', { type: 'conjunction' }).format(unreachable.map((kind) => AGENT_NAMES[kind] ?? kind))
    toast.problem(`Couldn’t check ${names}`, { id: 'harness-check', tone: 'warning', icon: 'alert', description: 'The release feed didn’t answer. Check your connection, then try again.' })
  } catch (error) {
    toastProblem(error, { action: 'check for updates' })
  }
}

/** Stop an update that is waiting or running. */
export async function stopHarnessUpdate(kind: ProviderKind) {
  try {
    await requireClient().call('harness_updates.cancel', { kind })
    await loadHarnessUpdates()
  } catch (error) {
    toastProblem(error, { action: `stop the ${AGENT_NAMES[kind] ?? kind} update` })
  }
}

/** "Update on all machines": this machine and every online member, each updating what its own check found. */
export async function updateOnAllMachines(nameOf: (machineId: string) => string, localId: string | undefined): Promise<HarnessUpdatesRunAllResult | null> {
  emit({ allMachines: true })
  // The daemon decides which local kinds start; arm only those, so their settled results speak here too.
  const asks = state.records.map((record) => ({ kind: record.kind, ask: beginHarnessAsk(record.kind, { queued: true, busy: false }) }))
  try {
    const result = await requireClient().call('harness_updates.run_all', {})
    const localKinds = new Set(result.started.find((entry) => entry.machine_id === localId)?.kinds ?? [])
    for (const { kind, ask } of asks) {
      if (localKinds.has(kind)) { ask.start(); ask.arm() } else ask.end()
    }
    const summary = runAllSummary(result, nameOf, localId)
    if (summary.started) toast.success(summary.started, { description: 'Each harness updates once its agents are idle.' })
    else if (summary.problems.length === 0) toast.info('Every harness is up to date')
    for (const problem of summary.problems) {
      toast.problem(problem.title, { id: `harness-run-all-${problem.machineId}`, tone: problem.offline ? 'neutral' : 'warning', icon: problem.offline ? 'offline' : 'alert', description: problem.body })
    }
    await loadHarnessUpdates()
    return result
  } catch (error) {
    for (const { ask } of asks) ask.end()
    toastProblem(error, { action: 'update harnesses on your machines' })
    return null
  } finally {
    emit({ allMachines: false })
  }
}
