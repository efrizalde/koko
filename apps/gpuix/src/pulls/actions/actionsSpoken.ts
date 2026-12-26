// What a screen reader hears from the Actions tab filters
// (`ActionsPage.tsx`). Status, workflow, and branch filters swap the
// branch groups under the controls, and the count and empty line are
// plain text, so neither reaches a reader on its own. Browsing with no
// filter stays silent, since the rows themselves are the announcement
// then. Loading and failure stay silent here too: the loading rows carry
// a status role and the problem state carries an alert, so each speaks
// once through its own surface. The count is branch groups on screen,
// the default branch card included, since that is what the filters
// narrow. Older runs beyond the loaded page may still match, so a
// capped list says more may be available instead of claiming a total.
export function actionsSpoken(state: {
  filtered: boolean
  loaded: boolean
  failed: boolean
  branches: number
  more: boolean
  emptyText: string
}): string {
  if (!state.filtered || !state.loaded || state.failed) return ''
  if (!state.branches) return state.emptyText
  const count = `${state.branches} branch${state.branches === 1 ? '' : 'es'}.`
  return state.more ? `${count} More may be available.` : count
}
