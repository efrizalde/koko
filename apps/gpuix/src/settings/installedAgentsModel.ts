// Pure rules for Settings › Agent providers › Installed agents (no React), so tests load them directly.
import type { HarnessInstall, HarnessUpdate, ProviderKind, ProviderStatus } from '../../../../packages/koko-client/src/types.ts'
import { duration, elapsedSince, relativeTime } from '../shared/lib/format.ts'
import { plainSentence } from '../../../../packages/koko-client/src/problems.ts'

/** "Checked 3h ago", "Checked just now", "Checked on 2 Nov". */
export function checkedPhrase(iso: string | null, now = Date.now()): string {
  if (!iso) return ''
  const when = relativeTime(iso, now)
  if (!when) return ''
  return when === 'now' ? 'Checked just now' : /^\d+[mhdw]$/.test(when) ? `Checked ${when} ago` : `Checked on ${when}`
}

/** How old the page's version checks are: the oldest answer among agents with a release feed, or null before the first. */
export function lastChecked(records: readonly HarnessUpdate[]): string | null {
  const times = records.flatMap((record) => (record.latest_version && record.latest_checked_at ? [record.latest_checked_at] : []))
  return times.filter((time) => !Number.isNaN(Date.parse(time))).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null
}

export const isBusy = (record: HarnessUpdate | undefined): boolean => record?.status === 'waiting' || record?.status === 'updating'

/** The newer version on offer, or null. */
const offered = (record: HarnessUpdate | undefined): string | null => (record?.update_available && record.latest_version) || null

/** The update line under an installed agent, or null when there is nothing true to say yet. */
export function updateLine(record: HarnessUpdate | undefined, now = Date.now()): { text: string; tone: 'normal' | 'warning' } | null {
  if (!record) return null
  const newer = offered(record)
  switch (record.status) {
    case 'waiting': return { text: record.message, tone: 'normal' }
    case 'updating': {
      const percent = record.progress_percent === undefined ? null : `${record.progress_percent}%`
      const elapsed = record.started_at ? duration(Math.max(1000, elapsedSince(record.started_at, now))) : null
      return { text: [record.message, percent, elapsed].filter(Boolean).join(' · '), tone: 'normal' }
    }
    // A failed attempt says so even while its version is still on offer: the button beside it tries again.
    case 'failed': return { text: newer ? `The update to ${newer} didn’t finish` : 'The last update didn’t finish', tone: 'warning' }
    case 'unsupported': return { text: newer ? `${newer} is out. ${record.message}` : record.message, tone: 'normal' }
  }
  if (newer) return { text: `${newer} is out`, tone: 'normal' }
  if (record.status === 'updated') return { text: 'Updated. New turns use this version.', tone: 'normal' }
  if (record.latest_version || record.status === 'current') return { text: 'Up to date', tone: 'normal' }
  return null
}

/** What a working agent still has to say about itself (Pi left a project's models out, or could not list its models), or null. */
export function discoveryNote(provider: ProviderStatus): string | null {
  return provider.available && provider.unavailable_reason ? plainSentence(provider.unavailable_reason.replace(/\s+/g, ' ')) : null
}

/** The technical text of a failed update, for Show details; null when the last update did not fail. */
export function failureDetail(record: HarnessUpdate | undefined): string | null {
  return record?.status === 'failed' && record.message ? record.message : null
}

/** An agent this machine doesn't have. One that is installed but can't run (too old, broken) is not missing, and one
 * turned off reports nothing about its program, so it keeps the row whose switch turns it on again. */
export const isMissing = (provider: ProviderStatus, disabled: readonly string[] | undefined): boolean =>
  !provider.available && !provider.binary_path && !disabled?.includes(provider.kind)

/** The version check found a newer version this machine can install. An agent too old to run needs it most. */
export function canUpdateNow(provider: ProviderStatus, record: HarnessUpdate | undefined, customBinary: boolean): boolean {
  return !customBinary && (provider.available || !!provider.binary_path) && offered(record) !== null
}

/** Koko knows no release feed for this install, but the agent's own updater may still find a newer version. */
export function canRunUpdater(provider: ProviderStatus, record: HarnessUpdate | undefined, customBinary: boolean): boolean {
  return provider.available && !customBinary && !!record && !record.latest_version && record.status !== 'unsupported' && !isBusy(record)
}

/** What put the agent on this machine, for its details. */
export const INSTALLED_WITH: Partial<Record<HarnessInstall, string>> = {
  native: 'Its own installer', standalone: 'Its own installer', script: 'Its install script', npm: 'npm or a compatible package manager',
  homebrew: 'Homebrew', scoop: 'Scoop', version_manager: 'A version manager, which also updates it',
}

/** The empty row the section shows, shared so speech matches the screen. */
export const NO_AGENT_INFO = 'No agent information available'
export const NO_AGENT_INFO_DETAIL = 'Check the connection to this machine.'

export type InstalledAgentsState = {
  providers: ProviderStatus[]
  records: HarnessUpdate[]
  /** Kinds turned off for new work, or undefined before settings load. */
  disabled: readonly string[] | undefined
  /** Kinds an update was just asked for and has not landed yet. */
  starting: readonly string[]
  /** Every agent's release feed is being asked. */
  checking: boolean
  /** While on, a finished update already speaks through its toast. */
  auto_update_harnesses: boolean
}

const names = (list: string[]): string =>
  list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`

/** What the summary says about one agent, in precedence order: an update just asked for replaces the finished and failed clauses, and a newer version the finished one. */
type InstalledAgentClause = 'off' | 'not-available' | 'starting' | 'waiting' | 'updating' | 'newer' | 'failed' | 'updated' | 'none'

function installedAgentClause(provider: ProviderStatus, record: HarnessUpdate | undefined, { disabled, starting, auto_update_harnesses }: InstalledAgentsState): InstalledAgentClause {
  if (disabled?.includes(provider.kind)) return 'off'
  if (!provider.available) return 'not-available'
  if (starting.includes(provider.kind) && !isBusy(record)) return 'starting'
  if (record?.status === 'waiting') return 'waiting'
  if (record?.status === 'updating') return 'updating'
  if (record?.status === 'failed') return 'failed'
  if (offered(record)) return 'newer'
  if (record?.status === 'updated' && !auto_update_harnesses) return 'updated'
  return 'none'
}

/**
 * The kinds whose finished or failed result this section's summary actually speaks right now. The harness updates
 * announcer cedes only these kinds to the summary, so a result the summary replaces with a newer version or a new
 * attempt still speaks beside the rail card.
 */
export function installedAgentsOwnedKinds(state: InstalledAgentsState): ProviderKind[] {
  return state.providers
    .filter((provider) => ['failed', 'updated'].includes(installedAgentClause(provider, state.records.find((item) => item.kind === provider.kind), state)))
    .map((provider) => provider.kind)
}

/**
 * Spoken summary for the Installed agents section. The status lines and
 * busy buttons are plain text with no live role, so the announcer is
 * their single spoken source: pressing check or update speaks by name,
 * and the result landing speaks again. Checked times and progress
 * messages stay out, so the busy poll cannot re-announce them. The
 * all-machines summary keeps its toast, while this machine's waiting
 * and updating states still speak by name beside it. A finished update
 * speaks by name here only while automatic updates are off. While they
 * are on, its toast is the single spoken source, so the updated clause
 * is skipped here.
 */
export function installedAgentsSpoken(state: InstalledAgentsState): string {
  const { providers, records } = state
  if (!providers.length) return `${NO_AGENT_INFO}. ${NO_AGENT_INFO_DETAIL}`
  let available = 0
  let notAvailable = 0
  let off = 0
  const starting: string[] = []
  const waiting: string[] = []
  const updating: string[] = []
  const updated: string[] = []
  const failed: string[] = []
  const events: string[] = []
  for (const provider of providers) {
    const name = provider.display_name
    const record = records.find((item) => item.kind === provider.kind)
    switch (installedAgentClause(provider, record, state)) {
      case 'off': off++; break
      case 'not-available': notAvailable++; break
      case 'starting': available++; starting.push(name); break
      case 'waiting': available++; waiting.push(name); break
      case 'updating': available++; updating.push(name); break
      case 'newer': available++; if (record) events.push(`${name} ${record.latest_version} is out.`); break
      case 'failed': available++; failed.push(name); break
      case 'updated': available++; updated.push(name); break
      case 'none': available++; break
    }
  }
  const counts = [`${available} available`]
  if (notAvailable) counts.push(`${notAvailable} not available`)
  if (off) counts.push(`${off} disabled`)
  const parts = [`Installed agents ready. ${counts.join(', ')}.`]
  if (state.checking) parts.push('Checking for updates.')
  if (starting.length) parts.push(`Getting ready to update ${names(starting)}.`)
  if (waiting.length) parts.push(`${names(waiting)} ${waiting.length === 1 ? 'update is' : 'updates are'} waiting.`)
  if (updating.length) parts.push(`Updating ${names(updating)}.`)
  parts.push(...events)
  if (failed.length) parts.push(`The last ${names(failed)} ${failed.length === 1 ? 'update' : 'updates'} didn't finish.`)
  if (updated.length) parts.push(`${names(updated)} updated. New turns use the new version.`)
  return parts.join(' ')
}
