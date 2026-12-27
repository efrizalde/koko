/** Spoken summary for the Artifacts pane. Silent until the first list lands, silent beside the Working row and a failed load with no rows, then the shown count so refresh and Load earlier re-announce. */
export function artifactsSpoken(loaded: boolean, loading: boolean, shown: number, earlier: boolean, failed: boolean, emptyText: string): string {
  if (!loaded) return ''
  if (loading) return shown ? 'Loading artifacts.' : ''
  if (!shown) return failed ? '' : emptyText
  const count = `${shown} ${shown === 1 ? 'artifact' : 'artifacts'} shown.`
  return earlier ? `${count} Earlier artifacts are available.` : count
}
