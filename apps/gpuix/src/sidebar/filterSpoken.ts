/** Spoken line for the sidebar thread filter. Silent while unfiltered, since the rows speak for themselves. */
export function sidebarFilterSpoken(filtering: boolean, summary: string, showing: number, emptyText: string): string {
  if (!filtering) return ''
  if (showing === 0) return emptyText || `${summary}: no threads showing.`
  const noun = showing === 1 ? 'thread' : 'threads'
  return `${summary}: ${showing} ${noun} showing.`
}
