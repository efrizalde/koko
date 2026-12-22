// A paste belongs to the moment and surface it was invoked on (#988): the clipboard read is
// async, so blur, window hide, or unmount while it is pending must drop the result instead of
// sending stale text into a terminal the person has left. Refocusing or showing the window
// again does not revive it; pasting again reads the clipboard fresh.

export interface PasteGuard {
  /** Blur, hide, or unmount: every paste started before this is dropped. */
  invalidate(): void
  /**
   * Read, then deliver only if nothing invalidated the guard while the read was pending.
   * The read gets a `stale` check so it can also hold back its own error notices. A dropped
   * paste is silent: no text, no error.
   */
  run<T>(read: (stale: () => boolean) => Promise<T>, deliver: (value: T) => void, onError?: (error: unknown) => void): Promise<void>
}

export function createPasteGuard(): PasteGuard {
  let epoch = 0
  return {
    invalidate: () => { epoch++ },
    run: async (read, deliver, onError) => {
      const started = epoch
      const stale = () => started !== epoch
      let value: Awaited<ReturnType<typeof read>>
      try {
        value = await read(stale)
      } catch (error) {
        if (!stale()) onError?.(error)
        return
      }
      if (!stale()) deliver(value)
    },
  }
}
