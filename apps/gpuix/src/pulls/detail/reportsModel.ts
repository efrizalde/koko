// Words for the Reports section (#1070): sizes and file kinds in plain short form.

/** A report size for a quiet row: `812 B`, `46 KB`, `1.2 MB`. */
export function reportSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  // Promote at 1023.5 KB, where rounding would read 1024 KB for a report
  // just under 1 MB. That size takes the next unit instead.
  if (bytes < 1023.5 * 1024) return `${trim(bytes / 1024)} KB`
  return `${trim(bytes / 1024 / 1024)} MB`
}

const trim = (value: number) => value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, '')

/** What opening a report file shows: Markdown rendered, HTML as source. */
export const reportKindWord = (kind: string) => kind === 'html' ? 'HTML source' : 'Markdown'

/** Screen reader name for an artifact row: name, size, or expired. */
export function reportArtifactLabel(name: string, sizeBytes: number, expired: boolean): string {
  if (expired) return `${name} report, Expired`
  const size = reportSize(sizeBytes)
  return size ? `${name} report, ${size}` : `${name} report`
}

/** Screen reader name for a report file row: path, kind, or too large. */
export const reportFileLabel = (path: string, kind: string, tooLarge: boolean) =>
  `${path}, ${tooLarge ? 'Too large' : reportKindWord(kind)}`
