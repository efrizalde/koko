// Synchronous claim for one close-guard question. Busy work and the first
// answer both refuse every later action in the same tick, before disabled
// state can rerender. A files answer that hands over to the threads question
// releases only the answer claim for that next phase; a finished guard stays
// claimed until the next close request resets it.
export function createCloseGuardClaim() {
  let busy = false
  let answered = false
  let finished = false
  return {
    get answered() { return answered },
    get finished() { return finished },
    canAct: () => !busy && !answered,
    begin: () => {
      if (busy || answered) return false
      busy = true
      return true
    },
    end: () => { busy = false },
    answer: () => {
      if (busy || answered) return false
      answered = true
      return true
    },
    finish: () => {
      if (finished) return false
      finished = true
      answered = true
      return true
    },
    nextPhase: () => { if (!finished) answered = false },
    reset: () => { busy = false; answered = false; finished = false },
  }
}
