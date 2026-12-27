// This machine's harness update records (`harness_updates.list`, then `harness_updates.changed`), what the person
// dismissed, and the actions behind the rail's update card and Settings › Agent providers. Rules live in `model.ts`.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { HARNESS_UPDATES_CHANGED_NOTIFICATION, type HarnessUpdate, type HarnessUpdatesRunAllResult, type ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { getClient, requireClient, useApp } from '../state.ts'
import { latestSettings, useSettings } from '../settings/store.ts'
import { load, save } from '../shell/persist.ts'
import { toast } from '../shell/toasts.tsx'
import { toastProblem } from '../problems/toast.ts'
import { AGENT_NAMES } from '../onboarding/model.ts'
import { dismiss, justUpdated, runAllSummary, updateResultLines, updatedText, updateRows, type Dismissed, type UpdateResultLine, type UpdateRow } from './model.ts'

const DISMISSED_KEY = 'koko.harnessUpdates.dismissed'

interface State {
  records: HarnessUpdate[]
  dismissed: Dismissed
  /** Kinds whose update this window asked for and has not heard back about yet. */
  starting: ProviderKind[]
  allMachines: boolean
  /** Settled results waiting for the announcer, oldest first. */
  spoken: (UpdateResultLine & { id: number })[]
  /** Kinds an open Installed agents summary covers, counted per section; it owns the lines marked for it. */
  settingsCovered: Partial<Record<ProviderKind, number>>
}
let state: State = { records: [], dismissed: {}, starting: [], allMachines: false, spoken: [], settingsCovered: {} }
let nextSpokenId = 1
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
  const lines = updateResultLines(before, records, auto, state.starting)
    .filter((line) => !settingsOwns(line, state.settingsCovered))
    .map((line) => ({ ...line, id: nextSpokenId++ }))
  emit({ records, spoken: [...state.spoken, ...lines] })
  if (before.length === 0 || !auto) return
  const text = updatedText(justUpdated(before, records))
  if (text) toast.success(text, { id: 'harness-updated', description: 'New turns use the new version.' })
}

const settingsOwns = (line: UpdateResultLine, covered: State['settingsCovered']) =>
  line.settingsOwns && line.kinds.every((kind) => (covered[kind] ?? 0) > 0)

/** The Installed agents section is open over these kinds: its summary speaks the lines marked for it, so the announcer here leaves those to it. */
export function registerInstalledAgentsAnnouncer(kinds: readonly ProviderKind[]): () => void {
  const shift = (by: number) => {
    const settingsCovered = { ...state.settingsCovered }
    for (const kind of kinds) settingsCovered[kind] = Math.max(0, (settingsCovered[kind] ?? 0) + by)
    emit({ settingsCovered })
  }
  shift(1)
  return () => shift(-1)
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
 * lines so neither cuts the other off. A line the Installed agents summary owns is dropped if that section opens
 * before it fills. Unmounting before a line fills leaves it queued for the next mount.
 */
export function HarnessUpdatesFollower() {
  const open = useApp((s) => s.status === 'open')
  const head = useHarnessUpdates((s) => s.spoken[0])
  const settingsCovered = useHarnessUpdates((s) => s.settingsCovered)
  const [spoken, setSpoken] = useState('')
  const deliveredAt = useRef(0)
  useEffect(() => {
    const client = getClient()
    if (!open || !client) return
    // A reconnect starts from the daemon's list, without toasting what changed while away.
    emit({ records: [] })
    void loadHarnessUpdates()
    return client.onNotification(HARNESS_UPDATES_CHANGED_NOTIFICATION, (params) => receive((params as { updates: HarnessUpdate[] }).updates))
  }, [open])
  useEffect(() => {
    if (!head) return
    if (settingsOwns(head, settingsCovered)) { ackSpokenLine(head.id); return }
    const wait = Math.max(0, deliveredAt.current + 800 - Date.now())
    const clear = setTimeout(() => setSpoken(''), wait)
    const fill = setTimeout(() => { deliveredAt.current = Date.now(); setSpoken(head.text); ackSpokenLine(head.id) }, wait + 50)
    return () => { clearTimeout(clear); clearTimeout(fill) }
  }, [head, settingsCovered])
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
  emit({ starting: [...new Set([...state.starting, ...kinds])] })
  try {
    for (const kind of kinds) {
      try {
        await requireClient().call('harness_updates.run', { kind })
      } catch (error) {
        toastProblem(error, { action: `update ${AGENT_NAMES[kind] ?? kind}` })
      }
    }
    await loadHarnessUpdates()
  } finally {
    emit({ starting: state.starting.filter((kind) => !kinds.includes(kind)) })
  }
}

/** "Update on all machines": this machine and every online member, each updating what its own check found. */
export async function updateOnAllMachines(nameOf: (machineId: string) => string, localId: string | undefined): Promise<HarnessUpdatesRunAllResult | null> {
  emit({ allMachines: true })
  try {
    const result = await requireClient().call('harness_updates.run_all', {})
    const summary = runAllSummary(result, nameOf, localId)
    if (summary.started) toast.success(summary.started, { description: 'Each harness updates once its agents are idle.' })
    else if (summary.problems.length === 0) toast.info('Every harness is up to date')
    for (const problem of summary.problems) {
      toast.problem(problem.title, { id: `harness-run-all-${problem.machineId}`, tone: problem.offline ? 'neutral' : 'warning', icon: problem.offline ? 'offline' : 'alert', description: problem.body })
    }
    await loadHarnessUpdates()
    return result
  } catch (error) {
    toastProblem(error, { action: 'update harnesses on your machines' })
    return null
  } finally {
    emit({ allMachines: false })
  }
}
