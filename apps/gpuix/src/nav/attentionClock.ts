// Keeps failed-thread attention expiry live: wakes at the next expiry instant and advances the nav clock, so markers
// clear in open lists without a restart. The bound and the next-instant rule live in the shared attention model
// (`threadAttention.ts`); this only owns the wake-up.
import { nextFailedAttentionExpiry, type AttentionSignals } from '../../../../packages/koko-client/src/threadAttention.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { getState, subscribe } from '../state.ts'
import { getNav, setNav, subscribeNav } from './store.ts'

export interface AttentionClockDeps {
  /** The threads and signals expiry is judged from, plus the clock the surfaces currently read. */
  read?: () => { threads: readonly Thread[]; signals: AttentionSignals; attentionNow: number }
  /** Advance the surfaces' clock. */
  advance?: (now: number) => void
  /** Notify when threads or signals may have changed. */
  onChange?: (listener: () => void) => () => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (id: unknown) => void
}

export function startAttentionClock(deps: AttentionClockDeps = {}): () => void {
  const now = deps.now ?? Date.now
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>))
  const read =
    deps.read ??
    (() => {
      const nav = getNav()
      return {
        threads: getState().threads,
        signals: { unread: nav.unread, attentionDismissals: nav.attentionDismissals, pending: nav.pending },
        attentionNow: nav.attentionNow,
      }
    })
  const advance = deps.advance ?? ((at) => setNav({ attentionNow: at }))
  const onChange =
    deps.onChange ??
    ((listener) => {
      const stops = [subscribe(listener), subscribeNav(listener)]
      return () => stops.forEach((stop) => stop())
    })

  let timer: unknown
  let armedFor: number | null = null
  let stopped = false

  const clear = () => {
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
    armedFor = null
  }

  const arm = () => {
    if (stopped) return
    const { threads, signals, attentionNow } = read()
    const at = nextFailedAttentionExpiry(threads, { ...signals, now: attentionNow })
    // An expiry already passed while timers slept (machine sleep, a hidden window): advance now, the change re-arms.
    if (at !== null && at <= now()) {
      clear()
      advance(now())
      return
    }
    if (at === armedFor) return
    clear()
    if (at === null) return
    armedFor = at
    timer = setTimer(() => {
      timer = undefined
      armedFor = null
      advance(now())
      arm()
    }, Math.max(0, at - now()))
  }

  const stopChanges = onChange(arm)
  arm()
  return () => {
    stopped = true
    stopChanges()
    clear()
  }
}
