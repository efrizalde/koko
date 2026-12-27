// The low-memory warning's words (#493): how the daemon's estimated breakdown
// reads in the banner and in the Machine load diagnostics. Estimates are
// labelled as estimates, a shared server is named by its provider, and a
// contributor without a thread offers no link.
import { formatBytes } from '../../../../packages/koko-client/src/machineUtilities.ts'
import { providerDisplayName, type MachineMemory, type MemoryContributor, type MemoryPressure } from '../../../../packages/koko-client/src/types.ts'

export function pressureLabel(pressure: MemoryPressure): string {
  switch (pressure) {
    case 'normal': return 'Normal'
    case 'warning': return 'Warning'
    case 'critical': return 'Critical'
    case 'unknown': return 'Not reported'
  }
}

export function contributorLabel(contributor: MemoryContributor): string {
  if (contributor.title) return contributor.title
  if (contributor.shared && contributor.provider) return `${providerDisplayName(contributor.provider)} (shared)`
  if (contributor.provider) return providerDisplayName(contributor.provider)
  return 'Other agents'
}

/** One contributor's approximate share of the combined footprint, as a percent. */
export function contributorShare(contributor: MemoryContributor, totalBytes: number | null | undefined): number | null {
  if (!totalBytes || totalBytes <= 0) return null
  return Math.round(contributor.bytes / totalBytes * 100)
}

export interface ContributorRow {
  label: string
  detail: string
  threadId: string | null
}

export function contributorRows(memory: MachineMemory, limit: number): ContributorRow[] {
  return (memory.contributors ?? []).slice(0, limit).map((contributor) => {
    const share = contributorShare(contributor, memory.total_bytes)
    return {
      label: contributorLabel(contributor),
      detail: `~${formatBytes(contributor.bytes)}${share === null ? '' : ` · ${share}%`}`,
      threadId: contributor.thread_id ?? null,
    }
  })
}

export const MEMORY_WARNING_TITLE = 'Memory pressure is high'
const MEMORY_WARNING_ACTION = 'Open the largest thread to stop it. Nothing stops on its own.'

/** The banner's summary line, or null when there is nothing to warn about. */
export function warningSummary(memory: MachineMemory | null | undefined): string | null {
  if (!memory?.warning || memory.total_bytes == null) return null
  const agents = memory.agents_bytes == null ? '' : `, about ${formatBytes(memory.agents_bytes)} of it agents`
  return `Koko and its agents are using an estimated ${formatBytes(memory.total_bytes)}${agents}. ${MEMORY_WARNING_ACTION}`
}

/**
 * The spoken warning: the title and action only. The estimate and contributor
 * rows stay browsable in the card, so a poll that only moves those numbers
 * cannot re-announce the same warning. An unknown poll holds the line from a
 * warning already spoken, so a lost connection cannot make the same warning
 * speak again on return. Dismissing or a measured clear empties the line, so
 * a later warning speaks the same words again.
 */
export function memoryBannerSpoken(memory: MachineMemory | null | undefined, dismissed: boolean, hadWarning: boolean): string {
  if (dismissed) return ''
  return warningSummary(memory) || (hadWarning && (!memory || memory.warning)) ? `${MEMORY_WARNING_TITLE}. ${MEMORY_WARNING_ACTION}` : ''
}

/** The diagnostics breakdown line under Machine load, when it was measured. */
export function breakdownLine(memory: MachineMemory | null | undefined): string | null {
  if (!memory || memory.total_bytes == null) return null
  const parts = [
    `Koko + agents ~${formatBytes(memory.total_bytes)}`,
    memory.desktop_bytes == null ? null : `desktop ~${formatBytes(memory.desktop_bytes)}`,
    memory.daemon_bytes == null ? null : `daemon ~${formatBytes(memory.daemon_bytes)}`,
    memory.agents_bytes == null ? null : `agents ~${formatBytes(memory.agents_bytes)}`,
    memory.terminals_bytes == null ? null : `terminals ~${formatBytes(memory.terminals_bytes)}`,
  ].filter(Boolean)
  return parts.join(' · ')
}
