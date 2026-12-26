import type { UpdateRow } from '../../../../packages/koko-client/src/updateRun.ts'

const names = (list: string[]): string =>
  list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`

const sentence = (text: string): string => {
  const trimmed = text.trim().replace(/…$/, '')
  return !trimmed || /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

/**
 * Spoken summary for the machine Updates section. The summary line and the
 * row status lines are plain text with no live role, so the announcer is
 * their single spoken source: pressing Update all machines or Retry speaks
 * the checking machines by name, and each phase landing speaks again.
 * Download progress stays out, so the status poll cannot re-announce it.
 * A retry that throws keeps its toast as a second, different fact.
 */
export function machineUpdatesSpoken(rows: readonly UpdateRow[], summary: string): string {
  const parts: string[] = []
  const head = sentence(summary)
  if (head) parts.push(head)
  const checking: string[] = []
  const downloading: string[] = []
  const installing: string[] = []
  const restarting: string[] = []
  const ready: string[] = []
  const offline: string[] = []
  const events: string[] = []
  for (const row of rows) {
    switch (row.phase) {
      case 'checking': checking.push(row.name); break
      case 'downloading': downloading.push(row.name); break
      case 'installing': installing.push(row.name); break
      case 'restarting': restarting.push(row.name); break
      case 'waiting': events.push(`${row.name} is ${row.text.charAt(0).toLowerCase()}${row.text.slice(1)}.`); break
      case 'legacy': events.push(`Update started on ${row.name}.`); break
      case 'updated': events.push(row.currentVersion ? `${row.name} updated to ${row.currentVersion}.` : `${row.name} updated.`); break
      case 'failed': events.push(`${row.name} failed. ${sentence(row.text)}`); break
      case 'skipped':
        if (row.text === 'Ready to update') ready.push(row.name)
        else if (row.text === 'Offline') offline.push(row.name)
        else if (row.text !== 'Check for updates' && !row.text.startsWith('Already on ')) events.push(`${row.name}: ${sentence(row.text)}`)
        break
    }
  }
  if (checking.length) parts.push(`Checking ${names(checking)} for updates.`)
  if (downloading.length) parts.push(`Downloading on ${names(downloading)}.`)
  if (installing.length) parts.push(`Installing on ${names(installing)}.`)
  if (restarting.length) parts.push(`Restarting ${names(restarting)}.`)
  parts.push(...events)
  if (ready.length) parts.push(`Ready to update: ${names(ready)}.`)
  if (offline.length) parts.push(`${names(offline)} ${offline.length === 1 ? 'is' : 'are'} offline.`)
  return parts.join(' ')
}
