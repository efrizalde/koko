// Remote control. Two sides share this file: the machine whose screen this window shows (`openScreen`), and this
// computer as the one being controlled (`useScreenHost`), which its daemon tells only to this app.
import { useSyncExternalStore } from 'react'
import { SCREEN_CONTROL_FEATURE, type ScreenAllowParams, type ScreenAnswer, type ScreenStatus } from '../../../../packages/koko-client/src/types.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { machineHub, type MachineRow } from '../machines/index.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { getClient } from '../state.ts'

// ---- another machine's screen ----

let viewing: string | null = null
const viewers = new Set<() => void>()
const setViewing = (machineId: string | null) => {
  if (viewing === machineId) return
  viewing = machineId
  for (const listener of viewers) listener()
}

/** Show this machine's screen over the window. One at a time. */
export const openScreen = (machineId: string) => setViewing(machineId)
export const closeScreen = () => setViewing(null)
/** While one is shown it covers the whole window, so live pictures under it can rest. */
export const viewedScreen = () => viewing
export const onViewedScreen = (listener: () => void) => { viewers.add(listener); return () => { viewers.delete(listener) } }
export const useViewedScreen = () => useSyncExternalStore(onViewedScreen, viewedScreen)

const knows = (client: KokoClient | null | undefined) => !!client?.info?.features?.includes(SCREEN_CONTROL_FEATURE)

/** Whether remote control can be offered for a machine: another one, reachable, with a Koko that has it. */
export function canShowScreen(machine: Pick<MachineRow, 'machineId' | 'offline' | 'isLocal'>): boolean {
  // A window can also be at another computer; its own daemon is then as far away as any other.
  if (machine.offline || (machine.isLocal && activeEnvironment().local)) return false
  return !!machineHub().set.connection(machine.machineId)?.info?.features?.includes(SCREEN_CONTROL_FEATURE)
}

// ---- this computer ----

export interface ScreenHostState {
  status: ScreenStatus | null
  error: Error | null
}

let host: ScreenHostState = { status: null, error: null }
const watchers = new Set<() => void>()
const setHost = (next: Partial<ScreenHostState>) => {
  host = { ...host, ...next }
  for (const listener of watchers) listener()
}
export const getScreenHost = () => host
export const useScreenHost = () => useSyncExternalStore((listener) => { watchers.add(listener); return () => { watchers.delete(listener) } }, getScreenHost)
export const hostKnowsScreens = () => knows(getClient())

/** Read this computer's state again. */
export async function readScreenHost(): Promise<void> {
  const client = getClient()
  if (!client || !knows(client)) return
  try {
    setHost({ status: await client.call('screen.status', {}), error: null })
  } catch (error) {
    setHost({ error: asError(error) })
  }
}

/** Follow this computer's state for as long as the window is connected. */
export function followScreenHost(): () => void {
  const client = getClient()
  if (!client || !knows(client)) return () => {}
  const off = client.onNotification('screen.changed', (params) => setHost({ status: params as ScreenStatus, error: null }))
  void readScreenHost()
  return off
}

async function change(call: (client: KokoClient) => Promise<ScreenStatus>): Promise<void> {
  const client = getClient()
  if (!client) throw new Error('Koko is not connected.')
  setHost({ status: await call(client), error: null })
}

export const allowScreen = (params: ScreenAllowParams) => change((client) => client.call('screen.allow', params))
export const answerScreen = (session: string, answer: ScreenAnswer) => change((client) => client.call('screen.answer', { session_id: session, answer }))
/** Have macOS ask for the permissions that are missing. */
export const grantScreen = () => change((client) => client.call('screen.grant', {}))
export async function stopScreen(session: string): Promise<void> {
  await getClient()?.call('screen.stop', { session_id: session })
}
