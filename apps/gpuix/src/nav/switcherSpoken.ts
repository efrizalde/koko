// What a screen reader hears from the recent-thread switcher
// (`ThreadSwitcher.tsx`). The preview takes no focus: the hold modifier is
// the keyboard's, so walking the highlight with repeated presses moves
// `aria-selected` where no reader is looking, and the highlighted thread
// is never named. The spoken line names the highlighted row the way its
// own label does, with its place in the list, so each step says where the
// release would land.
export function switcherSpoken(state: {
  position: number
  total: number
  title: string
  meta: string
  current: boolean
}): string {
  if (!state.total || state.position < 1 || state.position > state.total) return ''
  const name = state.meta ? `${state.title}, ${state.meta}` : state.title
  const current = state.current ? ', current thread' : ''
  return `${state.position} of ${state.total}. ${name}${current}.`
}
