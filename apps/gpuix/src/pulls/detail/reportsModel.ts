// Words for the Reports section (#1070): sizes and file kinds in plain short form.

/** A report size for a quiet row: `812 B`, `46 KB`, `1.2 MB`. */
export function reportSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${trim(bytes / 1024)} KB`
  return `${trim(bytes / 1024 / 1024)} MB`
}

const trim = (value: number) => value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, '')

/** What opening a report file shows: Markdown rendered, HTML as source. */
export const reportKindWord = (kind: string) => kind === 'html' ? 'HTML source' : 'Markdown'
