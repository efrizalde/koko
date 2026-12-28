// What a screen reader hears when stopping what a settled thread left
// running (`SettledWork.tsx`). Stop and Stop all only spun their button:
// success shrank or removed the card in silence, and the daemon's skipped
// reasons were dropped. Stopping speaks by the process name pinned at
// press, or as everything the thread started. The result carries the
// target PID through the daemon's stopped, skipped, and remaining
// identities, so a surviving target is never claimed as stopped just
// because processes below it stopped. Each distinct skipped reason
// speaks word for word. A failure already speaks once through the toast
// announcer, so idle stays silent.
const sentence = (line: string) => (/[.!?]$/.test(line) ? line : `${line}.`)
const processes = (count: number) => (count === 1 ? '1 process' : `${count} processes`)

export function settledWorkSpoken(input: { stopping: string | null; result: string }): string {
  return input.stopping ?? input.result
}

export function settledStopResult(input: {
  target: { pid: number; name: string } | null
  stopped: readonly number[]
  skipped: readonly { pid: number; reason: string }[]
  remaining: readonly number[]
}): string {
  const lines: string[] = []
  const remaining = input.remaining.length
  if (input.target) {
    const { pid, name } = input.target
    const survives = input.remaining.includes(pid)
    const targetStopped = input.stopped.includes(pid) && !survives
    const belowStopped = input.stopped.filter((stoppedPid) => stoppedPid !== pid).length
    if (targetStopped) {
      lines.push(belowStopped > 0 ? `Stopped ${name} and ${processes(belowStopped)} below it.` : `Stopped ${name}.`)
    } else if (belowStopped > 0) {
      lines.push(`${name} did not stop. Stopped ${processes(belowStopped)} below it.`)
    } else if (input.skipped.length > 0 || survives) {
      lines.push(`${name} did not stop.`)
    } else {
      lines.push(`${name} was already stopped.`)
    }
  } else if (input.stopped.length > 0) {
    lines.push(`Stopped ${processes(input.stopped.length)} from this thread.`)
  } else if (input.skipped.length > 0 || remaining > 0) {
    lines.push('Nothing stopped.')
  } else {
    lines.push('Nothing from this thread was still running.')
  }
  for (const reason of new Set(input.skipped.map((skipped) => skipped.reason))) lines.push(sentence(reason))
  if (remaining > 0) {
    lines.push(`${processes(remaining)} from this thread ${remaining === 1 ? 'is' : 'are'} still running.`)
  } else if (input.stopped.length > 0 || input.skipped.length > 0) {
    lines.push('Nothing from this thread is still running.')
  }
  return lines.join(' ')
}
