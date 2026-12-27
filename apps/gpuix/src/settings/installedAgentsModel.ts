// Pure rules for Settings › Agent providers › Installed agents (no React), so tests load them directly.
import type { CursorSetupStatus, HarnessUpdate, ProviderKind, ProviderStatus } from '../../../../packages/koko-client/src/types.ts'
import { relativeTime } from '../shared/lib/format.ts'
import { FAILED_UPDATE_LINE } from '../harnessUpdates/model.ts'
import { plainSentence } from '../../../../packages/koko-client/src/problems.ts'

/** "checked 3h ago", "checked just now", "checked on 2 Nov". */
export function checkedPhrase(iso: string | null, now = Date.now()): string {
  if (!iso) return ''
  const when = relativeTime(iso, now)
  if (!when) return ''
  return when === 'now' ? 'checked just now' : /^\d+[mhdw]$/.test(when) ? `checked ${when} ago` : `checked on ${when}`
}

/** The update line under an installed agent, or null when there is nothing true to say yet. */
export function updateLine(record: HarnessUpdate | undefined, now = Date.now()): { text: string; tone: 'normal' | 'warning' } | null {
  if (!record) return null
  const busy = record.status === 'waiting' || record.status === 'updating'
  // A newer version says so first; the failure of an earlier attempt is behind Show details.
  if (record.update_available && record.latest_version && !busy) return { text: `${record.latest_version} is out`, tone: 'normal' }
  const checked = checkedPhrase(record.checked_at, now)
  switch (record.status) {
    case 'not_checked': return null
    case 'current': return { text: checked ? `Up to date · ${checked}` : 'Up to date', tone: 'normal' }
    case 'updated': return { text: checked ? `Updated · ${checked}. New turns use this version.` : 'Updated. New turns use this version.', tone: 'normal' }
    case 'waiting':
    case 'updating':
    case 'unsupported': return { text: record.message, tone: 'normal' }
    case 'failed': return { text: FAILED_UPDATE_LINE, tone: 'warning' }
  }
}

/** What a working agent still has to say about itself (Pi left a project's models out, or could not list its models), or null. */
export function discoveryNote(provider: ProviderStatus): string | null {
  return provider.available && provider.unavailable_reason ? plainSentence(provider.unavailable_reason.replace(/\s+/g, ' ')) : null
}

/** The technical text of a failed update, for Show details; null when the last update did not fail. */
export function failureDetail(record: HarnessUpdate | undefined): string | null {
  return record?.status === 'failed' && !(record.update_available && record.latest_version) && record.message ? record.message : null
}

/** The version check found a newer version this machine can install: Update now. Cursor's CLI counts; its SDK is set up below. */
export function canUpdateNow(provider: ProviderStatus, record: HarnessUpdate | undefined, customBinary: boolean): boolean {
  return provider.available && !customBinary && !!record?.update_available && !!record.latest_version
}

/** Koko can run this agent's updater: it is installed, not a custom binary, and its install method has one. */
export function canCheckForUpdates(provider: ProviderStatus, record: HarnessUpdate | undefined, customBinary: boolean): boolean {
  return provider.available && provider.kind !== 'cursor' && !customBinary && record?.status !== 'unsupported'
}


/** What the Cursor row says while its SDK isn't usable, or null once it is. Written for this page: the action sits beside it. */
export function cursorSdkLine({ status, error }: { status: CursorSetupStatus | null; error: string }): string | null {
  if (!status || status.installed) return error || null
  if (status.installing) return `Installing SDK ${status.sdk_version}…`
  if (error) return error
  if (status.problem) return plainSentence(status.problem) ?? 'Cursor’s SDK needs setup. Check again, then try the install.'
  if (status.previous_version) return `SDK ${status.previous_version} is installed. This version of Koko needs ${status.sdk_version}.`
  return 'Needs Cursor’s SDK, which installs separately from the Cursor app.'
}

/** The empty row the section shows, shared so speech matches the screen. */
export const NO_AGENT_INFO = 'No agent information available'
export const NO_AGENT_INFO_DETAIL = 'Check the connection to this machine.'

export type InstalledAgentsState = {
  providers: ProviderStatus[]
  records: HarnessUpdate[]
  /** Kinds turned off for new work, or undefined before settings load. */
  disabled: readonly string[] | undefined
  /** Kinds a check or update was just asked for and has not landed yet. */
  starting: readonly string[]
  /** A check that threw, shown on that agent's row instead of its update line. */
  failure: { kind: string; text: string } | null
  /** While on, a finished update already speaks through its toast. */
  auto_update_harnesses: boolean
}

const names = (list: string[]): string =>
  list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`

/** What the summary says about one agent, in precedence order: a newer version, a local check failure, or a checking state replaces the finished and failed clauses. */
type InstalledAgentClause = 'off' | 'not-available' | 'failure' | 'checking' | 'waiting' | 'updating' | 'newer' | 'failed' | 'updated' | 'none'

function installedAgentClause(provider: ProviderStatus, record: HarnessUpdate | undefined, { disabled, starting, failure, auto_update_harnesses }: InstalledAgentsState): InstalledAgentClause {
  if (disabled?.includes(provider.kind)) return 'off'
  if (!provider.available) return 'not-available'
  const running = record?.status === 'waiting' || record?.status === 'updating'
  if (failure?.kind === provider.kind) return 'failure'
  if (starting.includes(provider.kind) && !running) return 'checking'
  if (record?.status === 'waiting') return 'waiting'
  if (record?.status === 'updating') return 'updating'
  if (record?.update_available && record.latest_version) return 'newer'
  if (record?.status === 'failed') return 'failed'
  if (record?.status === 'updated' && !auto_update_harnesses) return 'updated'
  return 'none'
}

/**
 * The kinds whose finished or failed result this section's summary actually speaks right now. The harness updates
 * announcer cedes only these kinds to the summary, so a result the summary replaces with a newer version, a local
 * check failure, or a checking state still speaks beside the rail card.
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
  const { providers, records, failure } = state
  if (!providers.length) return `${NO_AGENT_INFO}. ${NO_AGENT_INFO_DETAIL}`
  let available = 0
  let notAvailable = 0
  let off = 0
  const checking: string[] = []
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
      case 'failure': available++; if (failure) events.push(failure.text); break
      case 'checking': available++; checking.push(name); break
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
  if (checking.length) parts.push(`Checking ${names(checking)} for updates.`)
  if (waiting.length) parts.push(`${names(waiting)} ${waiting.length === 1 ? 'update is' : 'updates are'} waiting.`)
  if (updating.length) parts.push(`Updating ${names(updating)}.`)
  parts.push(...events)
  if (failed.length) parts.push(`The last ${names(failed)} ${failed.length === 1 ? 'update' : 'updates'} didn't finish.`)
  if (updated.length) parts.push(`${names(updated)} updated. New turns use the new version.`)
  return parts.join(' ')
}
