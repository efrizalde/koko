// Pull request calls go to the machine that owns the project: `getClient()` is only the machine the user is
// at, so a project merged in from another machine would ask the wrong daemon.
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { createContext, useContext } from 'react'
import { scopedKey } from '../../../../packages/koko-client/src/machineMerge.ts'
import type { MethodName, ParamsOf, ResultOf } from '../../../../packages/koko-client/src/types.ts'
import { machineOfProjectId, projectClient } from '../state.ts'

export const PullMachine = createContext<string | undefined>(undefined)
export function usePullMachine(projectId?: string) {
  return useContext(PullMachine) ?? (projectId ? machineOfProjectId(projectId) : undefined)
}
export const pullProjectKey = (projectId: string, machine?: string) => machine ? scopedKey(machine, projectId) : projectId

// The owning machine's client; `null` while it is offline or before the first connect.
export function prClient(projectId: string, machine?: string): KokoClient | null {
  try { return projectClient(projectId, machine) } catch { return null }
}

/** One call on the project's machine; rejects (never throws) when that machine can't be reached. */
export function prCall<M extends MethodName>(projectId: string, method: M, params: ParamsOf<M>, machine?: string): Promise<ResultOf<M>> {
  const client = prClient(projectId, machine)
  return client ? client.call(method, params) : Promise.reject(new Error("This project's machine is offline. Try again when it's back."))
}
