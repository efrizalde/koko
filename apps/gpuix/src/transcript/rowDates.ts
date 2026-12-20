import { calendarDateKey } from '../shared/lib/format.ts'
import { pauseLabel } from './eventLines.ts'

// Settled turns keep their identity during streaming. Weak keys let old pages
// go when the transcript drops them. Recreate this cache on time zone changes.
export function createRowDates() {
  const times = new WeakMap<object, { at: string; day: string; ms: number }>()
  const pauses = new WeakMap<object, { from: string; to: string; label: string | null }>()
  return {
    timestamp(turn: object, at: string) {
      const old = times.get(turn)
      if (old?.at === at) return old
      const info = { at, day: calendarDateKey(at), ms: Date.parse(at) }
      times.set(turn, info)
      return info
    },
    pause(turn: object, from: string, to: string) {
      // Prepending history or rewinding can change the preceding turn.
      const old = pauses.get(turn)
      if (old?.from === from && old.to === to) return old.label
      const label = pauseLabel(from, to)
      pauses.set(turn, { from, to, label })
      return label
    },
  }
}
