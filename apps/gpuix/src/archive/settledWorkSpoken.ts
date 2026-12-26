// What a screen reader hears when stopping what a settled thread left
// running (`SettledWork.tsx`). Stop and Stop all only spun their button:
// success shrank or removed the card in silence, and the daemon's skipped
// reasons were dropped. Stopping speaks by the process name pinned at
// press, or as everything the thread started. The result says what
// stopped, each distinct skipped reason word for word, and what still
// runs. A failure already speaks once through the toast announcer, so
// idle stays silent.
const sentence = (line: string) => (/[.!?]$/.test(line) ? line : `${line}.`)
const processes = (count: number) => (count === 1 ? '1 process' : `${count} processes`)

export function settledWorkSpoken(input: { stopping: string | null; result: string }): string {
  return input.stopping ?? input.result
}

export function settledStopResult(input: {
  target: string | null
  stopped: number
  skipped: readonly string[]
  remaining: number
}): string {
  const lines: string[] = []
  if (input.stopped > 0) {
    if (input.target) {
      const below = input.stopped - 1
      lines.push(below > 0 ? `Stopped ${input.target} and ${processes(below)} below it.` : `Stopped ${input.target}.`)
    } else {
      lines.push(`Stopped ${processes(input.stopped)} from this thread.`)
    }
  } else if (input.skipped.length > 0) {
    lines.push(input.target ? `${input.target} did not stop.` : 'Nothing stopped.')
  } else if (input.remaining === 0) {
    lines.push(input.target ? `${input.target} was already stopped.` : 'Nothing from this thread was still running.')
  } else {
    lines.push('Nothing stopped.')
  }
  for (const reason of new Set(input.skipped)) lines.push(sentence(reason))
  if (input.remaining > 0) {
    lines.push(`${processes(input.remaining)} from this thread ${input.remaining === 1 ? 'is' : 'are'} still running.`)
  } else if (input.stopped > 0 || input.skipped.length > 0) {
    lines.push('Nothing from this thread is still running.')
  }
  return lines.join(' ')
}
