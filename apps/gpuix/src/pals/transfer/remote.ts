// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// The Pals other computers publish (#248, "Multi-computer list shape"). The app already holds a client for every member of
// the machine network (`machines/`); each one is asked for `pals.list` and read again on its `pals.changed`. A daemon without
// Pals answers "method not found" and publishes none. The selected computer lives here too: the sidebar lists one computer's
// Pals at a time, and New Pal creates on the selected one.
import { useEffect, useSyncExternalStore } from 'react'
import type { KokoClient } from '../../../../../packages/koko-client/src/client.ts'
import { palThreadIds } from '../../../../../packages/koko-client/src/pals.ts'
import { NETWORK_FEATURES, PALS_CHANGED_NOTIFICATION, type ActivePalConsultation, type Pal } from '../../../../../packages/koko-client/src/types.ts'
import { openThread } from '../../nav/history.ts'
import { machineHub, useMachines } from '../../machines/index.ts'
import { toastProblem } from '../../problems/toast.ts'
import { clearDeletedPalQuestions, getClient } from '../../state.ts'
import type { ComputerPals, MachineFacts } from './logic.ts'

export interface RemotePalsState {
  /** By machine id; `null` while unread or on a daemon without Pals. */
  consultations: ReadonlyMap<string, ActivePalConsultation[]>
  byMachine: ReadonlyMap<string, Pal[] | null>
  /** The computer whose Pals the sidebar lists; `null` is this computer. */
  selected: string | null
}

let state: RemotePalsState = { byMachine: new Map(), consultations: new Map(), selected: null }
const listeners = new Set<() => void>()

function publish(next: Partial<RemotePalsState>) {
  state = { ...state, ...next }
  for (const listener of listeners) listener()
}

export const getRemotePals = () => state

export function useRemotePals<T>(select: (s: RemotePalsState) => T): T {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => select(state))
}

/** Show another computer's Pals, or this computer's with `null`. */
export const selectComputer = (machineId: string | null) => publish({ selected: machineId })

/** One computer's list, as its feed read it (also how tests seed it). */
export function setMachinePals(machineId: string, pals: Pal[] | null, rows: ActivePalConsultation[] = []) {
  const byMachine = new Map(state.byMachine)
  byMachine.set(machineId, pals)
  const consultations = new Map(state.consultations)
  consultations.set(machineId, rows)
  publish({ byMachine, consultations })
}

/** Every thread a Pal on another computer owns, kept out of the ordinary chat lists like this computer's. */
export function remotePalThreadIds(s: RemotePalsState = state): Set<string> {
  const ids = new Set<string>()
  for (const pals of s.byMachine.values()) for (const id of palThreadIds(pals ?? [])) ids.add(id)
  return ids
}

/** The other computers with their names and Pals, for the computer filter. */
export function useComputerPals(): ComputerPals[] {
  const machines = useMachines()
  const byMachine = useRemotePals((s) => s.byMachine)
  return machines.filter((machine) => !machine.isLocal).map((machine) => ({ machineId: machine.machineId, name: machine.name, pals: byMachine.get(machine.machineId) ?? null }))
}

/** The other computer the Pals list shows, or null for this computer. */
export function useSelectedComputer(): { machineId: string; name: string } | null {
  const selected = useRemotePals((s) => s.selected)
  const machines = useMachines()
  if (!selected) return null
  const row = machines.find((machine) => machine.machineId === selected && !machine.isLocal)
  return row ? { machineId: selected, name: row.name } : null
}

/** This computer's name, as the machine list shows it. */
export function useLocalComputerName(): string {
  const machines = useMachines()
  return machines.find((machine) => machine.isLocal)?.name || 'This computer'
}

/** Every computer with what a move needs to know about it. */
export function useMachineFacts(): MachineFacts[] {
  const machines = useMachines()
  return machines.map((machine) => ({
    machineId: machine.machineId,
    name: machine.name,
    offline: machine.offline,
    member: machine.member || machine.isLocal,
    features: machineHub().set.connection(machine.machineId)?.info?.features,
  }))
}

/** The id of the computer the user is at, when the machine set knows it. */
export const localMachineId = (): string | undefined => machineHub().localMachineId

export const PALS_TRANSFER_FEATURE = NETWORK_FEATURES.palsTransfer

/** The client for a computer; `null` is this computer. */
export function clientOfComputer(machineId: string | null): KokoClient {
  if (!machineId || machineId === localMachineId()) {
    const client = getClient()
    if (!client) throw new Error('Reconnect and try again.')
    return client
  }
  return machineHub().clientFor(machineId)
}

/** Follow the Pals of every other connected member. Mounted once, by the Pals section. */
export function useRemotePalsFeed() {
  const machines = useMachines()
  const key = machines.filter((machine) => !machine.isLocal && !machine.offline).map((machine) => machine.machineId).sort().join(',')
  useEffect(() => {
    const ids = key ? key.split(',') : []
    // A computer that left the set, or went offline, publishes nothing until it is back.
    const byMachine = new Map([...state.byMachine].filter(([machineId]) => ids.includes(machineId)))
    const consultations = new Map([...state.consultations].filter(([id]) => ids.includes(id)))
    publish({ byMachine, consultations, ...(state.selected && !ids.includes(state.selected) ? { selected: null } : {}) })
    let alive = true
    const offs: (() => void)[] = []
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    for (const machineId of ids) {
      let client: KokoClient
      try { client = machineHub().clientFor(machineId) } catch { continue }
      let generation = 0
      const read = () => {
        const current = ++generation
        client.call('pals.list', {}).then(
          (result) => { if (alive && current === generation) setMachinePals(machineId, Array.isArray(result.pals) ? result.pals : [], result.active_consultations) },
          () => { if (alive && current === generation) setMachinePals(machineId, null) },
        )
      }
      read()
      offs.push(client.onNotification(PALS_CHANGED_NOTIFICATION, change => {
        clearDeletedPalQuestions(change, machineId)
        clearTimeout(timers.get(machineId))
        timers.set(machineId, setTimeout(read, 80))
      }))
    }
    return () => {
      alive = false
      for (const off of offs) off()
      for (const timer of timers.values()) clearTimeout(timer)
    }
  }, [key])
}

/** Open a Pal that lives on another computer: its conversation there. */
export async function openRemotePal(machineId: string, pal: Pal): Promise<void> {
  try {
    const result = await machineHub().clientFor(machineId).call('pals.open', { pal_id: pal.id })
    openThread(result.thread_id, machineId)
  } catch (error) {
    toastProblem(error, { action: `open ${pal.profile.name}` })
  }
}
