export type NetworkCheckRow = { title: string; next: string; tone: 'good' | 'warn' | 'bad' }

const sentence = (line: string) => {
  const text = line.trim()
  return !text || /[.!?]$/.test(text) ? text : `${text}.`
}

export function networkCheckSpoken(busy: boolean, summary: string, rows: NetworkCheckRow[]): string {
  if (busy) return 'Checking the network.'
  if (!summary) return ''
  const attention = rows.filter((row) => row.tone !== 'good').flatMap((row) => [sentence(row.title), sentence(row.next)]).filter(Boolean)
  return [sentence(summary), ...attention].join(' ')
}
