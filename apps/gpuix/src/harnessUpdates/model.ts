// Pure rules for harness version notices (no React), so tests load them directly: the rows in the rail's update card, what
// dismissing one remembers, the quiet toast after an automatic update, and the summary of "Update on all machines".
import type { HarnessUpdate, HarnessUpdatesRunAllResult, ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { AGENT_NAMES } from '../onboarding/model.ts'

/** The version each harness was dismissed at. A newer version shows it again. */
export type Dismissed = Partial<Record<ProviderKind, string>>

/** One harness with a newer version, as a row of the rail's update card. */
export interface UpdateRow {
  kind: ProviderKind
  /** "Claude Code". The version is in `text`, for a screen reader. */
  name: string
  /** "Claude Code 2.1.330 is out". */
  text: string
  /** Waiting for its agents to be idle, or updating: the row stays, with a busy button, until the new version is in. */
  busy: boolean
  /** How far a running update is, when its updater says so. */
  percent?: number
  /** The last attempt did not finish. */
  failed: boolean
}

/** What a failed row says; the technical text stays in Settings › Agent providers. */
export const FAILED_UPDATE_LINE = 'The last update didn’t finish. Try again, or run the updater in your terminal.'

const waiting = (record: HarnessUpdate) => record.status === 'waiting' || record.status === 'updating'

const newer = (record: HarnessUpdate, dismissed: Dismissed) =>
  // Cursor's chats run on the SDK Koko pins, and new ones on Grok Build: its CLI has nothing to update here.
  record.kind !== 'cursor' && !!record.update_available && !!record.latest_version && dismissed[record.kind] !== record.latest_version

/**
 * The harness rows of the rail's update card. Automatic updates install on their own, so they need none. A row that was
 * asked to update stays, busy, until the record says the new version is in (it then has no newer version).
 */
export function updateRows(records: readonly HarnessUpdate[], dismissed: Dismissed, autoUpdate: boolean): UpdateRow[] {
  if (autoUpdate) return []
  return records.filter((record) => newer(record, dismissed)).map((record) => {
    const name = AGENT_NAMES[record.kind] ?? record.kind
    return { kind: record.kind, name, text: `${name} ${record.latest_version} is out`, busy: waiting(record), failed: record.status === 'failed', ...(record.progress_percent === undefined ? {} : { percent: record.progress_percent }) }
  })
}

/** The rail update button's accessible name, or null when it has nothing to show: a Koko release, a harness, or both. */
export function railName(appVersion: string | null, rows: readonly UpdateRow[]): string | null {
  return rows.length > 0 || appVersion ? 'Updates available' : null
}

/** Dismissing remembers the version a row named, so only a newer one brings it back. Without a kind it dismisses every pending row. */
export function dismiss(records: readonly HarnessUpdate[], dismissed: Dismissed, kind?: ProviderKind): Dismissed {
  const next = { ...dismissed }
  for (const record of records.filter((r) => newer(r, dismissed) && (kind === undefined || r.kind === kind))) next[record.kind] = record.latest_version
  return next
}

/** The version to show for an installed harness: the number from its `--version` line. */
export function shortVersion(line: string | null | undefined): string | null {
  if (!line) return null
  // Grok Build counts its unified CLI apart from what it publishes, and names both: the published one is what its feed offers.
  const token = (/\bpublic (\d.*)/.exec(line)?.[1] ?? line).split(/[\s(),/]+/).map((part) => part.replace(/^rust-v/, '').replace(/^v(?=\d)/, '')).find((part) => /^\d+\.\d/.test(part))
  return token ?? null
}

/** The harnesses an automatic update just finished for: their record moved to `updated` with a new version. */
export function justUpdated(before: readonly HarnessUpdate[], after: readonly HarnessUpdate[]): HarnessUpdate[] {
  const previous = new Map(before.map((record) => [record.kind, record]))
  return after.filter((record) => {
    const was = previous.get(record.kind)
    return record.status === 'updated' && !!was && (was.status !== 'updated' || was.version !== record.version)
  })
}

/** "Updated Claude Code to 2.1.330", or "Updated Claude Code and Codex" for several. */
export function updatedText(records: readonly HarnessUpdate[]): string | null {
  if (records.length === 0) return null
  if (records.length === 1) {
    const [record] = records
    const version = shortVersion(record.version)
    return `Updated ${AGENT_NAMES[record.kind] ?? record.kind}${version ? ` to ${version}` : ''}`
  }
  const names = records.map((record) => AGENT_NAMES[record.kind] ?? record.kind)
  return `Updated ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** One settled update result, in words. */
export interface UpdateResultLine {
  text: string
  /** The harnesses the line names. */
  kinds: ProviderKind[]
  /**
   * The named harnesses whose result the Installed agents summary can own: a finished update or a failure with no
   * newer version left to offer. The summary speaks those clauses only while no newer version, local check failure,
   * or checking state replaces them, so the store cedes a kind only while the open section actually includes it.
   */
  settingsOwnsKinds: ProviderKind[]
  /** The finished records behind an updated line, so ceding some kinds can rebuild the line for the rest. */
  updated: HarnessUpdate[]
}

/**
 * The results an update list landing settles, for the announcer beside the rail card. A row vanishing is not a result a
 * screen reader hears, and a failed row's next step is only a tooltip there, so each attempt that was waiting, updating,
 * or just asked for by this window speaks how it ended. `starting` holds the kinds this window asked for and has not
 * heard settle yet, so a result landing without a waiting state in between still speaks, even when the settled status
 * matches the one before the attempt. An update finishing elsewhere, with no waiting state seen here and no ask from
 * this window, settles nothing here. The first list after connecting settles nothing: it reports state, not a result.
 * A finished automatic update keeps its toast as the single spoken source, so it queues no line here.
 */
export function updateResultLines(before: readonly HarnessUpdate[], after: readonly HarnessUpdate[], autoUpdate: boolean, starting: readonly ProviderKind[] = []): UpdateResultLine[] {
  if (before.length === 0) return []
  const previous = new Map(before.map((record) => [record.kind, record]))
  const asked = (record: HarnessUpdate) => {
    const was = previous.get(record.kind)
    return !!was && (waiting(was) || starting.includes(record.kind))
  }
  const updated = justUpdated(before, after).filter(asked)
  // A just-asked attempt can also land on the updated record it started from, with no version change to notice.
  for (const record of after) {
    if (record.status === 'updated' && starting.includes(record.kind) && previous.has(record.kind) && !updated.some((item) => item.kind === record.kind)) updated.push(record)
  }
  updated.sort((a, b) => after.findIndex((record) => record.kind === a.kind) - after.findIndex((record) => record.kind === b.kind))
  const updatedKinds = new Set(updated.map((record) => record.kind))
  const lines: UpdateResultLine[] = []
  let updatedSpoken = false
  for (const record of after) {
    const name = AGENT_NAMES[record.kind] ?? record.kind
    if (updatedKinds.has(record.kind)) {
      if (!updatedSpoken && !autoUpdate) {
        const text = updatedText(updated)
        if (text) {
          lines.push({
            text: `${text}. New turns use the new version.`,
            kinds: updated.map((item) => item.kind),
            settingsOwnsKinds: updated.filter((item) => !(item.update_available && item.latest_version)).map((item) => item.kind),
            updated,
          })
        }
      }
      updatedSpoken = true
      continue
    }
    const was = previous.get(record.kind)
    if (!was || !asked(record)) continue
    if (was.status === record.status && !starting.includes(record.kind)) continue
    if (record.status === 'current') lines.push({ text: `${name} is up to date.`, kinds: [record.kind], settingsOwnsKinds: [], updated: [] })
    else if (record.status === 'failed') {
      lines.push({
        text: `${name} update didn’t finish. Try again, or run the updater in your terminal.`,
        kinds: [record.kind],
        settingsOwnsKinds: [record.kind],
        updated: [],
      })
    } else if (record.status === 'unsupported') {
      lines.push({ text: record.message ? `${name} can’t update here. ${sentence(record.message)}` : `${name} can’t update here.`, kinds: [record.kind], settingsOwnsKinds: [], updated: [] })
    }
  }
  return lines
}

/** An open Installed agents section: the kinds its summary currently speaks a finished or failed clause for. */
export interface SettingsAnnouncerSection {
  /** The next spoken line id when the section opened; only lines queued from then on can be ceded to it. */
  since: number
  kinds: readonly ProviderKind[]
}

/**
 * Drop the parts of queued lines an open Installed agents summary has already spoken. A section only owns lines
 * queued after it opened: opening the section after a result settled cannot be relied on to announce the summary
 * already sitting in its live region, so the follower keeps those lines. A combined updated line splits by coverage,
 * so the follower still names the kinds the summary does not cover.
 */
export function cedeUpdateResultLines<T extends UpdateResultLine & { id: number }>(lines: readonly T[], sections: readonly SettingsAnnouncerSection[]): T[] {
  const ceded = (line: T, kind: ProviderKind) =>
    line.settingsOwnsKinds.includes(kind) && sections.some((section) => section.since <= line.id && section.kinds.includes(kind))
  const kept: T[] = []
  for (const line of lines) {
    if (!line.kinds.some((kind) => ceded(line, kind))) { kept.push(line); continue }
    const updated = line.updated.filter((record) => !ceded(line, record.kind))
    if (updated.length === 0) continue
    const text = updatedText(updated)
    if (!text) continue
    kept.push({
      ...line,
      text: `${text}. New turns use the new version.`,
      kinds: updated.map((record) => record.kind),
      settingsOwnsKinds: line.settingsOwnsKinds.filter((kind) => updated.some((record) => record.kind === kind)),
      updated,
    })
  }
  return kept
}

/** Queue settled lines oldest first, keeping only the newest few so a stalled announcer cannot replay stale results. */
export function queueUpdateResultLines<T>(queued: readonly T[], lines: readonly T[]): T[] {
  return [...queued, ...lines].slice(-8)
}

export interface RunAllSummary {
  /** The success line, or null when nothing started anywhere. */
  started: string | null
  /** Machines that were not updated for a reason someone may act on, each with its own headline. */
  problems: { machineId: string; title: string; body: string; offline: boolean }[]
}

const UP_TO_DATE = /up to date|not installed/i

/**
 * "Update on all machines", in words. A machine already up to date is no problem; an offline one is named, and so is
 * any other that could not start, with the machine's own reason as the sentence.
 */
export function runAllSummary(result: HarnessUpdatesRunAllResult, nameOf: (machineId: string) => string, localId: string | undefined): RunAllSummary {
  const machines = result.started.length
  const started = machines === 0 ? null : machines === 1
    ? (result.started[0].machine_id === localId ? 'Updating harnesses on this computer' : `Updating harnesses on ${nameOf(result.started[0].machine_id)}`)
    : `Updating harnesses on ${machines} machines`
  const problems = result.skipped.filter((skipped) => !UP_TO_DATE.test(skipped.reason)).map((skipped) => {
    const here = skipped.machine_id === localId
    const name = here ? 'this computer' : nameOf(skipped.machine_id)
    const offline = skipped.reason === 'Offline'
    return offline
      ? { machineId: skipped.machine_id, title: `${name} is offline`, body: 'Its harnesses update the next time you run this while it is online.', offline }
      : { machineId: skipped.machine_id, title: here ? 'Couldn’t update harnesses on this computer' : `Couldn’t update harnesses on ${name}`, body: sentence(skipped.reason), offline }
  })
  return { started, problems }
}

const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`)
