export type MapCounts = { layout: number; commands: number; busy: number; removed: number }

/**
 * Spoken summary for the Map pane. The first load stays silent beside
 * the Working row and a failed first load beside its alert, so each
 * speaks once. A rebuild over standing rows speaks instead of leaving
 * a stale count current, and the settled line names each section's
 * rows. `counts` is null until this project's own map lands, so a
 * thread switch never speaks the previous project's map.
 */
export function mapSpoken(loading: boolean, counts: MapCounts | null, emptyText: string): string {
  if (!counts) return ''
  if (loading) return 'Rebuilding map.'
  const parts = [
    counts.layout ? `${counts.layout} layout ${counts.layout === 1 ? 'area' : 'areas'}` : '',
    counts.commands ? `${counts.commands} ${counts.commands === 1 ? 'command' : 'commands'}` : '',
    counts.busy ? `${counts.busy} busy ${counts.busy === 1 ? 'area' : 'areas'}` : '',
    counts.removed ? `${counts.removed} removed or renamed` : '',
  ].filter(Boolean)
  return parts.length ? `Project map ready. ${parts.join(', ')}.` : emptyText
}
