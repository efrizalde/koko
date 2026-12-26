import type { CommandHistoryEntry } from '../../../../packages/koko-client/src/types.ts'

/** Rows one history read asks for; a full page may hide older matches. */
export const HISTORY_LIMIT = 100

/**
 * What the history panel speaks for its search and Failures filter. Browsing
 * stays silent; a pending read speaks searching so the previous count never
 * stands for the new filter; a settled read names only loaded rows.
 */
export function historySpoken(input: {
  query: string
  failures: boolean
  pending: boolean
  failed: boolean
  count: number
  emptyText: string
}): string {
  const query = input.query.trim()
  if ((!query && !input.failures) || input.failed) return ''
  if (input.pending) return 'Searching command history.'
  if (input.count === 0) return input.emptyText
  const noun = input.failures ? 'failed command' : 'command'
  const plural = input.count === 1 ? noun : `${noun}s`
  if (input.count >= HISTORY_LIMIT) {
    return query
      ? `Showing ${input.count} ${plural} matching “${query}”. More may be available.`
      : `Showing ${input.count} ${plural}. More may be available.`
  }
  return query ? `${input.count} ${plural} match${input.count === 1 ? 'es' : ''} “${query}”.` : `${input.count} ${plural}.`
}

/** The exit status a history row shows at a glance. */
export function exitBadge(entry: Pick<CommandHistoryEntry, 'exit_code' | 'finished_at'>): { label: string; tone: 'ok' | 'failed' | 'unknown' } {
  if (entry.exit_code != null) return entry.exit_code === 0 ? { label: 'exit 0', tone: 'ok' } : { label: `exit ${entry.exit_code}`, tone: 'failed' }
  return entry.finished_at ? { label: 'exit unknown', tone: 'unknown' } : { label: 'running', tone: 'unknown' }
}

/** Text sent to the prompt on insert: the command, never a newline, so nothing runs. */
export function insertText(entry: Pick<CommandHistoryEntry, 'command'>): string {
  return entry.command.replace(/\r\n|\r|\n/g, ' ')
}

/** Text sent by the explicit run action: the command, then Enter. */
export function runText(entry: Pick<CommandHistoryEntry, 'command'>): string {
  return entry.command.replace(/\r\n|\n/g, '\r') + '\r'
}

/** A short "when" for a history row: relative under a day, then the date. */
export function historyWhen(startedAt: string, now = Date.now()): string {
  const at = Date.parse(startedAt)
  if (Number.isNaN(at)) return ''
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d ago`
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** The folder a history row ran in, for the meta line. */
export function historyFolder(cwd: string): string {
  const trimmed = cwd.replace(/[/\\]+$/, '')
  return trimmed.split(/[/\\]/).pop() || trimmed || cwd
}

/** The meta line under a command: project, folder, when, and the masked note. */
export function historyMeta(entry: CommandHistoryEntry, now = Date.now()): string {
  const parts = [entry.project_name || null, historyFolder(entry.cwd), historyWhen(entry.started_at, now), entry.secret_like ? 'masked' : null]
  return parts.filter(Boolean).join(' · ')
}
