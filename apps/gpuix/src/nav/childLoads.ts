// A second start can arrive after the daemon took the first snapshot.
// Coalesce a burst into one trailing read per parent.
export class ChildLoads {
  private pending = new Map<string, { again: boolean; promise: Promise<void> }>()

  clear() { this.pending.clear() }

  run(key: string, read: () => Promise<void>): Promise<void> {
    const current = this.pending.get(key)
    if (current) {
      current.again = true
      return current.promise
    }
    const entry = { again: false, promise: Promise.resolve() }
    this.pending.set(key, entry)
    entry.promise = (async () => {
      try {
        do {
          entry.again = false
          await read()
        } while (entry.again && this.pending.get(key) === entry)
      } finally {
        if (this.pending.get(key) === entry) this.pending.delete(key)
      }
    })()
    return entry.promise
  }
}
