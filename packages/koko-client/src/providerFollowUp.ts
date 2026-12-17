// Converging a seeded `providers.list` answer (#478). The daemon answers a
// cold start from its last known catalog while a background refresh runs and
// marks that answer `refreshing`; the surface that read it reads again
// shortly, so the fresh catalog replaces the seed in place instead of the
// seed standing until the next settings change or reconnect. Re-reads are
// bounded and single-flight per surface: a daemon that keeps answering
// `refreshing` (a probe that never lands) costs a few cheap seeded reads,
// never a poll for the life of the app, and a fresh answer resets the count.

export interface ProviderFollowUp {
  timer?: ReturnType<typeof setTimeout>
  attempts: number
}

export const createProviderFollowUp = (): ProviderFollowUp => ({ attempts: 0 })

/** How long to wait before re-reading a seeded catalog. */
export const PROVIDER_FOLLOW_UP_MS = 2_000
/** Most seeded re-reads before leaving the seed to the next natural read. */
export const PROVIDER_FOLLOW_UP_MAX = 15

export function followProviderRefresh(
  state: ProviderFollowUp,
  refreshing: boolean | undefined,
  reload: () => void,
  delayMs = PROVIDER_FOLLOW_UP_MS,
  maxAttempts = PROVIDER_FOLLOW_UP_MAX,
): void {
  if (!refreshing) {
    state.attempts = 0
    if (state.timer) clearTimeout(state.timer)
    state.timer = undefined
    return
  }
  if (state.timer || state.attempts >= maxAttempts) return
  state.attempts += 1
  state.timer = setTimeout(() => {
    state.timer = undefined
    reload()
  }, delayMs)
  ;(state.timer as { unref?: () => void }).unref?.()
}
