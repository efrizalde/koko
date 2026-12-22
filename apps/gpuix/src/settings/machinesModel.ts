// What a machine card says (Settings → Machines, design §5.2), from the machine set's row, the member card the network
// reported and the machine's own `machines.info`. Pure, so the words are tested without a window.
import { looksGeneratedName, shortMachineName } from '../../../../packages/koko-client/src/forkMachine.ts'
import { harnessChips, machineSpecs, osKind, type HarnessChip, type MachineSpecs, type OsKind } from '../../../../packages/koko-client/src/machineSpecs.ts'
import type { KeepReachableStatus, MachineCard, MachineId, MachineInfo } from '../../../../packages/koko-client/src/types.ts'
import type { MachineRow } from '../machines/index.ts'
import { daemonLinkDown, LINK_DOWN_TEXT, reachText, shownStatus, statusText, statusTone, type Tone } from '../machines/format.ts'

export interface MachineCardModel {
  machineId: string
  /** As people say it: no `.local` or tailnet suffix. */
  name: string
  row: MachineRow
  member: boolean
  tone: Tone
  status: string
  /** The machine's version, shown beside its status. */
  version: string | null
  os: OsKind | null
  /** "macOS", or the raw name of an OS we have no mark for. */
  osLabel: string | null
  /** The Tailscale name: a tooltip on the machine's name. */
  tsName: string | null
  /** CPU, memory and GPUs once the machine answered `machines.info`; empty while unknown. */
  specs: MachineSpecs
  /** Only the harnesses the machine has. */
  harnesses: HarnessChip[]
  /** The machine (or its network card) said which harnesses it has; false for one that never answered. */
  harnessesKnown: boolean
  /** The daemon the user is at reports it online, and this app is still connecting to it. */
  reaching: boolean
  /** This app reaches it, and the daemon of this computer has no session to it: what goes through the daemon fails. */
  linkDown: boolean
  /** Learned often-offline: online less than about 22 hours on most recent days. */
  oftenOffline: boolean
  /** The machine runs an older version than the one the user is at. */
  behind: boolean
  canPause: boolean
  canRename: boolean
  /** A manual attempt is on offer: another machine, not paused, not already connecting, and down or showing an error. */
  canRetry: boolean
}

const OS_NAME: Record<string, string> = { macos: 'macOS', darwin: 'macOS', windows: 'Windows', linux: 'Linux' }
export const osName = (os: string | undefined | null) => (os ? OS_NAME[os.toLowerCase()] ?? os : null)

/** Version numbers compared by their numeric parts; a missing or odd one is never "behind". */
export function isBehind(version: string | undefined | null, latest: string | undefined | null): boolean {
  const parse = (v: string | undefined | null) => (v ?? '').split('-')[0]!.split('.').map((n) => Number.parseInt(n, 10))
  const a = parse(version), b = parse(latest)
  if (!a.length || !b.length || a.some(Number.isNaN) || b.some(Number.isNaN)) return false
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0)
  return false
}

export function buildCards(input: {
  rows: readonly MachineRow[]
  members: readonly MachineCard[]
  infos: Record<string, MachineInfo | false>
  /** The version of the machine the user is at: the newest this window can compare with. */
  latest?: string | null
  now?: number
}): MachineCardModel[] {
  const cards = new Map(input.members.map((card) => [card.machine_id, card]))
  const names = new Map(input.rows.map((row) => [row.machineId, row.name]))
  return input.rows.map((raw) => {
    const card = cards.get(raw.machineId)
    // The status the picker shows: online when the daemon the user is at says so, even while this app's own connection
    // is down, with a note that this computer is still reaching it (ADE-124).
    const status = shownStatus(raw.status, card?.status)
    const reaching = status !== raw.status
    const linkDown = daemonLinkDown(raw.status, card?.status, raw.isLocal)
    // When it was last seen: whichever saw it last, this app or the daemon.
    const daemonSeen = card?.last_seen_at ? Date.parse(card.last_seen_at) : NaN
    const lastSeenAt = Number.isFinite(daemonSeen) ? Math.max(daemonSeen, raw.lastSeenAt ?? 0) : raw.lastSeenAt
    const row: MachineRow = { ...raw, status, offline: reaching ? false : raw.offline, ...(lastSeenAt !== undefined ? { lastSeenAt } : {}) }
    const version = card?.version ?? row.version
    const harnesses = card?.harnesses?.length ? card.harnesses : []
    const info = input.infos[row.machineId]
    const via = card?.relay_via ? names.get(card.relay_via) : row.relayVia ? names.get(row.relayVia) : undefined
    return {
      machineId: row.machineId,
      name: shortMachineName(row.name) || row.name,
      row,
      member: row.member,
      tone: reaching || linkDown ? 'warn' : statusTone(row.status),
      status: reaching ? reachText(!!row.connecting) : linkDown ? LINK_DOWN_TEXT : statusText({ status: row.status, ...(row.lastSeenAt !== undefined ? { lastSeenAt: row.lastSeenAt } : {}), ...(via ? { via } : {}), ...(row.error ? { error: row.error } : {}) }, input.now),
      reaching,
      linkDown,
      version: version || null,
      os: osKind(card?.os ?? row.os),
      osLabel: osName(card?.os ?? row.os),
      tsName: card?.ts_name || null,
      specs: machineSpecs(info),
      harnesses: harnessChips(info && info.harnesses?.length ? info.harnesses : harnesses),
      harnessesKnown: !!(info && info.harnesses) || !!card?.harnesses,
      oftenOffline: !!(card?.often_offline ?? row.oftenOffline),
      behind: !row.isLocal && isBehind(version, input.latest),
      canPause: row.member && !row.isLocal,
      canRename: row.member,
      canRetry: !row.isLocal && !row.paused && !row.connecting && !reaching && (row.offline || !!row.error),
    }
  })
}

export { doctorRows, doctorSummary, outboxRows, updateResultRows, updateSummary } from '../../../../packages/koko-client/src/networkSettings.ts'
export type { DoctorRow, OutboxRowModel, UpdateResultRow } from '../../../../packages/koko-client/src/networkSettings.ts'

// ---- "Name your machines" ----

/** Members whose name looks made up by a host or an installer (`srv1544252`, `VM-3-60-ubuntu`): the ones worth renaming. */
export function unnamedMachines(cards: readonly Pick<MachineCardModel, 'name' | 'member' | 'canRename'>[]): typeof cards {
  return cards.filter((card) => card.member && card.canRename && looksGeneratedName(card.name))
}

/**
 * "Keep this machine reachable when Koko is closed": what the switch's row says, or null where this machine cannot
 * register a login item (an older daemon, an unsupported system). A problem replaces the explanation.
 */
export function reachableRow(status: KeepReachableStatus | null | undefined): { description: string; problem: boolean; locked: boolean } | null {
  if (!status?.kind) return null
  if (status.external) return { description: 'Another service on this computer already starts Koko when you sign in.', problem: false, locked: true }
  const problem = status.error ?? status.warnings?.[0]
  if (problem) return { description: problem, problem: true, locked: false }
  if (!status.enabled) return { description: 'Your other machines reach this one only while Koko is open.', problem: false, locked: false }
  return { description: 'Koko starts in the background when you sign in, so your other machines reach this one with the app closed.', problem: false, locked: false }
}

/** The shape the Machines page last loaded in this session, for one environment: what to reserve while the
 * member list is on its way again, so reopening the page does not move the controls below it (#786). */
export interface MachinesShape {
  machines: number
  found: number
  enabled: boolean
}

/** Reserved heights for the sections the member list gates, in page order. Null while nothing is known yet
 * (first load, a context switch, a failed read): the page keeps its existing placeholder then. A network
 * that is off reserves nothing, so a single-machine setup collapses cleanly once the list returns. */
export function machinesReserve(shape: MachinesShape | null | undefined): { found: number; setup: number; network: number } | null {
  if (!shape || !shape.enabled) return null
  // Section title (36) + one row per found machine (~74) + the section's bottom padding (30).
  const found = shape.found > 0 ? 66 + shape.found * 74 : 0
  // "Connect your other machines": title, the intro line and its card padding.
  const setup = 190
  // "Your network": title, its switch rows and the bottom padding.
  const network = shape.machines > 1 ? 396 : 322
  return { found, setup, network }
}
