import { hostname } from 'node:os'
import { ensureSshTunnel, stopSshTunnel, bootstrapSsh, runSsh, type BootstrapInput, type BootstrapProgress, type SavedSsh } from './ssh.ts'
import { KokoClient, type Endpoint } from '../../../../packages/koko-client/src/client.ts'
import { httpBase, normalizeDaemonUrl, parsePairingInvitation } from '../../../../packages/koko-client/src/address.ts'
import { routeRefusal } from '../../../../packages/koko-client/src/machineRoutes.ts'
import { PairingError, pairWithCode } from '../../../../packages/koko-client/src/pairWithCode.ts'
import { machineHub } from '../machines/index.ts'
import { desktopVersion } from '../shell/daemon.ts'
import { enableUnconfigured } from '../machines/setup.ts'
import { readPackagedReleaseTag } from '../../packaging/release-tag.ts'

/** Verify protocol and environment identity with the same transport as the workspace. */
export async function verifyEndpoint(endpoint: Endpoint) {
  const refusal = routeRefusal(
    { kind: 'direct_advertised', url: endpoint.url },
    { allowLanCleartext: Boolean(endpoint.allowLanCleartext) },
  )
  if (refusal) throw Error(refusal)
  const client = new KokoClient(endpoint, { requestTimeoutMs: 15000, createSocket: (url, token) => new WebSocket(url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${token}` } } as unknown as string[]) })
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { stop(); reject(Error('Unable to reach this machine. Check its address and network, then reconnect.')) }, 15000)
      const stop = client.onStatus((status, detail) => {
        if (status === 'open') { clearTimeout(timeout); stop(); resolve() }
        else if (status === 'failed') { clearTimeout(timeout); stop(); reject(Error(detail ?? 'Connection failed')) }
      })
      client.connect()
    })
    return client.info!
  } finally { client.close() }
}

/** What the other machine lists this computer as, and names when it asks someone there about it. */
const ownLabel = () => `Koko desktop · ${hostname().replace(/\.local$/, '')}`

/** A machine added by address, pairing code, invitation or SSH setup: where it lives and what the machine set calls it. */
export interface SavedMachine { machineId: string; name: string }

/**
 * Add a machine to this device's list (design §5.2): it joins the machine set, which connects it and merges its
 * threads into the sidebar. The device token is kept under `machine:<id>` before any socket opens, so a pairing code that
 * was used once is never lost to a network failure.
 */
export async function saveMachine(input: { id?: string; name: string; address: string; code?: string; token?: string; ssh?: SavedSsh; expectedIdentity?: string; allowLanCleartext?: boolean; onAwaitingApproval?: () => void; signal?: AbortSignal }): Promise<SavedMachine> {
  const name = input.name.trim()
  if (!name || name.length > 80) throw Error('Enter a machine name of 1–80 characters')
  const invitation = parsePairingInvitation(input.address)
  const url = normalizeDaemonUrl(invitation?.url ?? input.address)
  const allowLanCleartext = Boolean(input.allowLanCleartext)
  if (!input.ssh) {
    const refusal = routeRefusal({ kind: 'direct_advertised', url }, { allowLanCleartext })
    if (refusal) throw Error(refusal)
  }
  const code = (invitation?.code ?? input.code ?? '').trim()
  let token = input.token?.trim() ?? ''
  let expected = invitation?.environmentId ?? input.expectedIdentity ?? undefined
  if (code && token) throw Error('Use a pairing code or a device token, not both')
  if (code && !/^\d{6}$/.test(code)) throw Error('Enter the six-digit pairing code')
  const hub = machineHub()
  const duplicate = (id: string | undefined) => !!id && !!hub.set.connection(id)
  if (duplicate(expected)) throw Error('This machine is already in your list.')
  if (code) {
    // The other machine may hold this device until someone there approves it; `onAwaitingApproval` says so.
    const result = await pairWithCode({ base: httpBase(url), code, deviceName: ownLabel(), expectedEnvironmentId: expected, onAwaitingApproval: input.onAwaitingApproval, signal: input.signal })
      .catch((e: unknown) => { throw desktopPairingProblem(e) })
    token = result.token; expected = result.environment_id
    if (duplicate(expected)) throw Error('This machine is already in your list.')
  }
  if (!token) throw Error('Enter a pairing code from the other machine')
  // A token given without a code is checked first: the machine's own id is what the list is keyed by.
  if (!expected) {
    const info = await verifyEndpoint({ url, token, ...(allowLanCleartext ? { allowLanCleartext } : {}) })
    expected = info.machine_id || info.environment_id
    if (duplicate(expected)) throw Error('This machine is already in your list.')
  }
  const route = input.ssh ? { kind: 'ssh' as const, url: `http://127.0.0.1:${input.ssh.local_port}` } : { kind: 'direct_advertised' as const, url: httpBase(url) }
  // The profile id names the SSH tunnel and a saved token of the old kind; an SSH machine keeps one so its tunnel can be reopened.
  const legacyProfileId = input.ssh ? (input.id ?? crypto.randomUUID()) : undefined
  // `member: false`: a daemon added by hand is not in the network (design §4.3); the network offers to add it from Settings → Machines.
  await hub.set.addMachine({ machineId: expected, name, routes: [route], member: false, ...(allowLanCleartext && !input.ssh ? { allowLanCleartext: true } : {}), ...(legacyProfileId ? { legacyProfileId } : {}), ...(input.ssh ? { ssh: input.ssh } : {}) } as Parameters<typeof hub.set.addMachine>[0], token)
  return { machineId: expected, name }
}

/** Say what went wrong in pairing and what to do next. */
export function desktopPairingProblem(e: unknown): unknown {
  if (!(e instanceof PairingError)) return e
  switch (e.reason) {
    case 'mismatch': return Error('This invitation belongs to a different machine. Add it separately.')
    case 'incomplete': return Error('The pairing response was incomplete. Create a new invitation.')
    case 'rejected': return Error('The other machine rejected this device. Ask for a new invitation if that was a mistake.')
    case 'lapsed': return Error('The other machine did not approve this device in time. Create a new invitation and approve it there.')
    case 'not_sent': return Error('Pairing stopped before the code was sent. The code still works; try again when ready.')
    case 'aborted': return Error('Stopped waiting for approval. The code is used up; create a new invitation to try again.')
    default: return Error(`Pairing failed (${e.status ?? 'error'}). Create a new invitation on that machine.`)
  }
}

// Several saved aliases can point at the same host. Serialize pairing by verified identity.
const pairing = new Map<string, Promise<unknown>>()
async function pairOnce<T>(identity: string, action: () => Promise<T>): Promise<T> {
  const previous = pairing.get(identity)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  pairing.set(identity, held)
  try { await previous?.catch(() => {}); return await action() }
  finally { release(); if (pairing.get(identity) === held) pairing.delete(identity) }
}

/** Native-independent SSH lifecycle; the same endpoint/pairing checks as address connections. */
export async function setupSshEnvironment(input: BootstrapInput, report: (progress: BootstrapProgress) => void, signal?: AbortSignal) {
  const withClient = async <T>(port: number, token: string, action: (client: KokoClient) => Promise<T>) => {
    const client = new KokoClient({ url: `ws://127.0.0.1:${port}/ws`, token }, { requestTimeoutMs: 10000, createSocket: (url, token) => new WebSocket(url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${token}` } } as never) })
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('The daemon did not answer through the tunnel.')), 10000)
        client.onStatus((status, detail) => { if (status === 'open') { clearTimeout(timer); resolve() } else if (status === 'failed') { clearTimeout(timer); reject(Error(detail ?? 'Unable to connect through the tunnel.')) } })
        client.connect()
      })
      return await action(client)
    } finally { client.close() }
  }
  const version = desktopVersion()
  return bootstrapSsh(input, report, {
    version, releaseTag: readPackagedReleaseTag(process.env.KOKO_GPUIX_RESOURCES),
    signal, run: plan => runSsh(plan, signal), tunnel: ensureSshTunnel, stop: stopSshTunnel,
    info: (port, token) => verifyEndpoint({ url: `ws://127.0.0.1:${port}/ws`, token }),
    shutdown: (port, token) => withClient(port, token, client => client.call('daemon.shutdown', {})).then(() => {}),
    pair: async (port, token, next, ssh, identity) => pairOnce(identity, async () => {
      if (input.expectedIdentity && input.expectedIdentity !== identity) throw Error('This SSH connection belongs to a different machine. Verify the address and add it separately.')
      const network = input.network_setup ? await withClient(port, token, async client => {
        signal?.throwIfAborted()
        return enableUnconfigured(client, signal)
      }) : undefined
      const existing = machineHub().set.connection(identity)
      if (existing || network?.enabled === false) {
        if (next.id) stopSshTunnel(next.id)
        return { machineId: identity, name: existing?.record.name ?? next.name, networkEnabled: network?.enabled }
      }
      signal?.throwIfAborted()
      const invitation = await withClient(port, token, client => client.call('access.pairing.create', { label: ownLabel() }))
      const saved = await saveMachine({ id: next.id, name: next.name, address: `ws://127.0.0.1:${port}/ws`, code: invitation.code, expectedIdentity: identity, ssh })
      return { ...saved, networkEnabled: network?.enabled }
    }),
  })
}
