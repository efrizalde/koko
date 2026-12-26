/**
 * Spoken summary for the Project pane. The pane shows no loading row, so
 * the first load speaks here; a failed first load stays silent beside its
 * alert, and the settled line names the brief, setup note, and memory
 * notes on screen. `loaded` is false until this project's own notes land,
 * so a thread switch never speaks the previous project's counts. A failure
 * beside standing rows keeps the settled line beside its alert.
 */
export function projectPaneSpoken(loaded: boolean, failed: boolean, brief: boolean, setup: boolean, memory: number): string {
  if (!loaded) return failed ? '' : 'Loading project notes.'
  const notes = memory === 1 ? '1 memory note' : `${memory} memory notes`
  return `Project notes ready. ${brief ? 'Brief saved' : 'No brief'}, ${setup ? 'setup note saved' : 'no setup note'}, ${notes}.`
}
