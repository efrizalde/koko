export function terminalSheetSpoken(input: {
  title: string
  ready: boolean
  exited: boolean
  error: string | null
  runKey: string
}): string {
  if (input.error) return `Couldn’t open a terminal. ${input.error}`
  if (input.exited) return 'Done. Close the terminal and Koko checks again.'
  if (input.ready) return `${input.title}. Press ${input.runKey} to run it. Nothing runs until you do.`
  return `Opening the terminal for ${input.title}.`
}
