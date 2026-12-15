import { readFileSync, mkdirSync, promises as fs } from 'node:fs'
import { join } from 'node:path'
import { configDir } from '../environments/registry.ts'
import { UpdateRunStore } from '../../../../packages/koko-client/src/updateRun.ts'
// The network as Settings → Machines and the sidebar footer read it: `network.status` from the machine the
// user is at (any member answers for all of them), `machines.info` from each machine about itself, and the
// actions of design §4.1. One store; it reads while something shows it and follows `network.changed`.
import { useEffect, useSyncExternalStore } from 'react'
import { NETWORK_CHANGED_NOTIFICATION, NETWORK_MACHINE_CHANGED_NOTIFICATION, OUTBOX_CHANGED_NOTIFICATION, type DoctorReport, type MachineCard, type MachineId, type MachineInfo, type NetworkAddResult, type NetworkCodeCreateResult, type NetworkRemoveParams, type NetworkStatus, type NetworkUpdateAllResult, type OutboxItem } from '../../../../packages/koko-client/src/types.ts'
import { isNetworkStatus } from '../../../../packages/koko-client/src/machines.ts'
import { getClient } from '../state.ts'
import { describe, problemLine } from '../problems/describe.ts'
import { machineHub } from './index.ts'

export interface NetworkState {
  /** `null` until the first answer; stays `null` on a daemon without the network. */
  status: NetworkStatus | null
  /** This daemon does not know the network (older than 0.19) or refused the read. */
  unavailable: boolean
  /** Previous status may still be visible after a failed read. */
  statusFailed?: boolean
  error: string
  /** Each machine's own report of its hardware and harnesses. `false` while it cannot answer. */
  infos: Record<MachineId, MachineInfo | false>
  /** An action is running (its machine id, or the action name for network-wide ones). */
  busy: string | null
  /** Work waiting for, or stuck on its way to, another machine (the outbox list); empty while nothing waits. */
  outbox: OutboxItem[]
  /** What the last "Update all machines" did on each machine, until the page is left. */
  updated: NetworkUpdateAllResult | null
  /** What the last "Run check" found, kept until the next one so the list can be read and acted on. */
  doctor: DoctorReport | null
}

let state: NetworkState = { status: null, unavailable: false, error: '', infos: {}, busy: null, outbox: [], updated: null, doctor: null }
const listeners = new Set<() => void>()
export const updateRuns = new UpdateRunStore(async value => { const dir = configDir(); mkdirSync(dir, { recursive: true }); await fs.writeFile(join(dir, 'machine-updates.json'), value) })
try { updateRuns.hydrate(readFileSync(join(configDir(), 'machine-updates.json'), 'utf8')) } catch {}
export const useUpdateRun = () => useSyncExternalStore(updateRuns.subscribe, updateRuns.get)
const emit = (patch: Partial<NetworkState>) => { if (patch.status) updateRuns.reconcile(patch.status.members ?? []); state = { ...state, ...patch }; for (const listener of listeners) listener() }
export const getNetwork = () => state
/** Tests: forget everything. */
export function resetNetwork() { state = { status: null, unavailable: false, error: '', infos: {}, busy: null, outbox: [], updated: null, doctor: null }; reading = undefined; again = false; pushes = 0 }

let reading: Promise<void> | undefined
let again = false
/** Statuses `network.changed` delivered: a read sent before one is older than what it delivered. */
let pushes = 0

/** `network.changed` from `client` carries the whole status: it is shown as is, without reading `network.status` again
 *  (which would also make the daemon's discovery tick as if Machines were open). `false` for a payload that is no status
 *  (an older daemon sends `{}`): the caller reads it then. */
export function applyNetworkChanged(client: unknown, params: unknown): boolean {
  if (!isNetworkStatus(params)) return false
  if (getClient() !== client) return true
  pushes++
  emit({ status: params, statusFailed: false, unavailable: false, error: '' })
  return true
}
/** Read `network.status` from the machine the user is at. Reads that arrive during a read fold into one rerun. */
export async function refreshNetwork(): Promise<void> {
  if (reading) { again = true; return reading }
  const run = (async () => {
    do {
      again = false
      const client = getClient()
      if (!client || client.status !== 'open') return
      try {
        const seen = pushes
        const status = await client.call('network.status', {})
        if (getClient() !== client) { again = true; continue }
        if (pushes === seen) emit({ status, statusFailed: false, unavailable: false, error: '' })
      } catch (error) {
        if (getClient() !== client) { again = true; continue }
        // Method not found: a daemon older than the network.
        // An RPC the daemon doesn't have is a daemon older than the network (`update_needed`): the page says so, not a failure.
        const unavailable = describe(error, { action: 'read the network' }).kind === 'update_needed'
        emit({ unavailable, statusFailed: true, error: problemLine(error, { action: 'read the network' }) })
      }
    } while (again)
  })()
  const pending = run.finally(() => { if (reading === pending) reading = undefined })
  reading = pending
  return pending
}

/** The work that has not reached its machine yet (queued, sending, failed or expired). */
export async function loadOutbox(): Promise<void> {
  const client = getClient()
  if (!client || client.status !== 'open') return
  try {
    const { items } = await client.call('outbox.list', {})
    if (getClient() === client) emit({ outbox: items })
  } catch { /* a daemon without the outbox: nothing waits */ }
}

/** One machine's `machines.info`, read from that machine (the page asks for the machines it shows). */
export async function loadMachineInfo(machineId: MachineId): Promise<void> {
  try {
    const info = await machineHub().clientFor(machineId).call('machines.info', {})
    emit({ infos: { ...state.infos, [machineId]: info } })
  } catch {
    emit({ infos: { ...state.infos, [machineId]: false } })
  }
}

/** Follow the network while a surface shows it. */
export function useNetwork(): NetworkState {
  const value = useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn) } }, () => state)
  useEffect(() => {
    const client = getClient()
    void refreshNetwork()
    if (!client) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const soon = () => { clearTimeout(timer); timer = setTimeout(() => void refreshNetwork(), 200) }
    void loadOutbox()
    let outboxTimer: ReturnType<typeof setTimeout> | undefined
    const outboxSoon = () => { clearTimeout(outboxTimer); outboxTimer = setTimeout(() => void loadOutbox(), 200) }
    const stops = [client.onNotification(NETWORK_CHANGED_NOTIFICATION, (params) => { if (!applyNetworkChanged(client, params)) soon() }), client.onNotification(NETWORK_MACHINE_CHANGED_NOTIFICATION, soon), client.onNotification(OUTBOX_CHANGED_NOTIFICATION, () => { soon(); outboxSoon() })]
    const off = machineHub().onMachinesChanged(soon)
    return () => { clearTimeout(timer); clearTimeout(outboxTimer); off(); for (const stop of stops) stop() }
  }, [])
  return value
}

/** Watch Tailscale only while setup is visible. Leave action errors in place until a manual retry. */
export function useTailscaleSetup(net: NetworkState) {
  const connected = net.status?.tailscale?.running
  const paused = net.unavailable || !!net.error || !!net.busy
  useEffect(() => {
    if (paused) return
    const timer = setInterval(() => void refreshNetwork(), connected ? 30000 : 6000)
    return () => clearInterval(timer)
  }, [connected, paused])
}

// ---- actions: each runs on the machine the user is at (a member), then reads the network again ----

async function act<T>(key: string, action: string, run: (client: NonNullable<ReturnType<typeof getClient>>) => Promise<T>): Promise<T> {
  const client = getClient()
  if (!client) {
    // Nothing ran: say so in words (the page shows this, not a crash on a missing client).
    const notConnected = new Error('Koko isn’t connected yet. Try again in a moment.')
    emit({ error: problemLine(notConnected, { action }) })
    throw notConnected
  }
  emit({ busy: key, error: '' })
  try {
    const result = await run(client)
    await refreshNetwork()
    // The set learns who joined or left from any member.
    await machineHub().set.syncMembers()
    return result
  } catch (error) {
    emit({ error: problemLine(error, { action }) })
    throw error
  } finally { emit({ busy: null }) }
}

export const addFound = (foundId: string): Promise<NetworkAddResult> => act(`found:${foundId}`, 'add that machine', (c) => c.call('network.add', { found_id: foundId }))
export const mergeFound = (foundId: string) => act(`found:${foundId}`, 'merge that machine', (c) => c.call('network.merge', { found_id: foundId }))
/** "Add by code": a member joins the machine whose code and address the user typed. */
export const joinByCode = (code: string, address: string, migrate = false) => act('join', 'join that machine', (c) => c.call('network.join', { code: code.trim(), address: address.trim(), ...(migrate ? { migrate } : {}) }))
export const pauseMachine = (machineId: MachineId, paused: boolean) => act(machineId, paused ? 'pause the machine' : 'resume the machine', (c) => c.call('network.pause', { machine_id: machineId, paused }))
export const renameMachine = (machineId: MachineId, name: string) => act(machineId, 'rename the machine', (c) => c.call('network.rename', { machine_id: machineId, name }))
export const removeFromNetwork = (params: NetworkRemoveParams) => act(params.machine_id, 'remove the machine', (c) => c.call('network.remove', params))
export const setNetworkEnabled = (enabled: boolean) => act('enabled', enabled ? 'turn on the network' : 'turn off the network', async (c) => {
  const setup = await import('./setupRuntime.ts')
  if (!enabled) setup.cancelMachineSetup()
  const result = await c.call('network.set_enabled', { enabled })
  if (enabled) setup.startMachineSetup()
  return result
})
export async function updateAllMachines(): Promise<NetworkUpdateAllResult> {
  const members = state.status?.members ?? []
  updateRuns.begin(members)
  try {
    return await act('update', 'update your machines', async c => {
      const updated = await c.call('network.update_all', {})
      updateRuns.accept(updated, state.status?.members ?? members)
      emit({ updated })
      return updated
    })
  } catch (e) { updateRuns.fail(members.map(m => m.machine_id)); throw e }
}
export async function retryMachineUpdate(id: string) {
  const existing = state.status?.members.filter(m => m.machine_id === id) ?? []
  const conn = machineHub().set.connection(id)
  const members: MachineCard[] = existing.length ? existing : [{
    machine_id: id,
    name: conn?.record.name ?? id,
    os: conn?.info?.os ?? '',
    status: 'online',
    is_self: id === machineHub().localMachineId,
    version: conn?.info?.version ?? null,
    features: conn?.info?.features ?? [],
    harnesses: [],
    allow: {},
  } as MachineCard]
  updateRuns.begin(members)
  try {
    const update = await machineHub().clientFor(id).call('daemon_update.run', {})
    updateRuns.reconcile(members.map(m => ({ ...m, update })))
    return update
  } catch (e) { updateRuns.fail([id]); throw e }
}
/** "Keep all machines on the same version": a member that sees a newer version updates itself when idle. */
export const setFollowUpdates = (enabled: boolean) => act('follow', 'change the update setting', (c) => c.call('network.follow_updates.set', { enabled }))
/** "Keep this machine reachable when Koko is closed": the daemon registers or removes its login item before answering. */
export const setKeepReachable = (enabled: boolean) => act('reachable', 'change the reachability setting', (c) => c.call('network.keep_reachable.set', { enabled }))
export const retryOutbox = (id: string) => act(`outbox:${id}`, 'retry that work', async (c) => { const item = await c.call('outbox.retry', { id }); await loadOutbox(); return item })
export const cancelOutbox = (id: string) => act(`outbox:${id}`, 'cancel that work', async (c) => { const item = await c.call('outbox.cancel', { id }); await loadOutbox(); return item })
export const doctor = (machineId?: MachineId): Promise<DoctorReport> => act('doctor', 'check the network', async (c) => { const report = await c.call('network.doctor', { machine_id: machineId ?? null }); emit({ doctor: report }); return report })
/** "Show a code for this machine": the code another machine's member types, on a machine that is not in a network yet. */
export const showCode = (): Promise<NetworkCodeCreateResult> => act('code', 'make a code', (c) => c.call('network.code.create', {}))
