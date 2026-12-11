// The per-client balancing setting for new threads (issue #268), kept with the rest of the UI
// state (`shell/persist.ts`): whether balancing is on, and a weight per machine. This computer's
// choice only; other clients keep their own.
import { useSyncExternalStore } from 'react'
import { NO_BALANCING, type BalancePrefs, type MachineWeight } from '../../../../packages/koko-client/src/machineBalance.ts'
import type { MachineId } from '../../../../packages/koko-client/src/types.ts'
import { load, save } from '../shell/persist.ts'

const KEY = 'koko.machines.balance'
const listeners = new Set<() => void>()
let prefs: BalancePrefs | null = null

const read = (): BalancePrefs => {
  if (prefs) return prefs
  const saved = load<Partial<BalancePrefs>>(KEY, NO_BALANCING)
  const weights: BalancePrefs['weights'] = {}
  for (const [id, weight] of Object.entries(saved.weights ?? {})) {
    if (weight === 'prefer' || weight === 'normal' || weight === 'less' || weight === 'manual') weights[id] = weight
  }
  prefs = { enabled: saved.enabled === true, weights }
  return prefs
}

const write = (next: BalancePrefs) => {
  prefs = next
  save(KEY, next)
  for (const listener of listeners) listener()
}

export function useBalancePrefs(): BalancePrefs {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, read)
}

export const balancePrefs = read

export function setBalancingEnabled(enabled: boolean) {
  write({ ...read(), enabled })
}

export function setMachineWeight(machineId: MachineId, weight: MachineWeight) {
  const current = read()
  const weights = { ...current.weights }
  if (weight === 'normal') delete weights[machineId]
  else weights[machineId] = weight
  write({ ...current, weights })
}
