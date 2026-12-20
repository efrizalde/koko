// Bounded retention for transcript-side caches (turn diffs, file patches, child
// threads). Entries are evicted deterministically, oldest first: entries pinned
// by a mounted component are never evicted, and entries of visible threads are
// kept in preference to inactive ones. A single entry heavier than the byte
// budget is served but not retained, so one huge patch cannot empty the cache.

export interface RetentionStats {
  entries: number
  bytes: number
  evicted: number
  skipped: number
}

export interface BoundedRetentionOptions<K, V> {
  /** Maximum retained entries (must be positive). */
  maxEntries: number
  /** Maximum estimated retained bytes (default unlimited). */
  maxBytes?: number
  /** Estimated bytes of a value together with its key (default 1). */
  weigh?: (value: V, key: K) => number
  /** Entries for which this returns true are never evicted (mounted rows). */
  isPinned?: (key: K, value: V) => boolean
  /** Owners kept in preference to others while trimming (visible panes). */
  protectedOwners?: () => ReadonlySet<string>
}

interface Entry<V> {
  value: V
  bytes: number
  owner?: string
}

export class BoundedRetention<K, V> {
  private readonly map = new Map<K, Entry<V>>()
  private bytes = 0
  private evicted = 0
  private skipped = 0
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly weigh: (value: V, key: K) => number
  private readonly isPinned?: (key: K, value: V) => boolean
  private readonly protectedOwners?: () => ReadonlySet<string>

  constructor(options: BoundedRetentionOptions<K, V>) {
    if (!Number.isFinite(options.maxEntries) || options.maxEntries <= 0) throw new RangeError('maxEntries must be positive')
    this.maxEntries = Math.floor(options.maxEntries)
    this.maxBytes = options.maxBytes ?? Infinity
    if (Number.isNaN(this.maxBytes) || this.maxBytes <= 0) throw new RangeError('maxBytes must be positive')
    this.weigh = options.weigh ?? (() => 1)
    this.isPinned = options.isPinned
    this.protectedOwners = options.protectedOwners
  }

  get size() { return this.map.size }
  get retainedBytes() { return this.bytes }
  stats(): RetentionStats {
    return { entries: this.map.size, bytes: this.bytes, evicted: this.evicted, skipped: this.skipped }
  }

  has(key: K): boolean { return this.map.has(key) }

  /** Read without changing recency. */
  peek(key: K): V | undefined { return this.map.get(key)?.value }

  /** Read and mark most recently used. */
  get(key: K): V | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  /** Retain `value` under `key`; returns false when it was served but not retained (oversized). */
  set(key: K, value: V, owner?: string): boolean {
    const weighed = this.weigh(value, key)
    const bytes = Number.isFinite(weighed) ? Math.max(0, weighed) : Infinity
    if (bytes > this.maxBytes && !this.isPinned?.(key, value)) {
      this.delete(key)
      this.skipped++
      return false
    }
    const previous = this.map.get(key)
    if (previous) {
      this.bytes -= previous.bytes
      this.map.delete(key)
    }
    this.map.set(key, { value, bytes, ...(owner !== undefined ? { owner } : previous?.owner !== undefined ? { owner: previous.owner } : {}) })
    this.bytes += bytes
    this.trim()
    return true
  }

  delete(key: K): boolean {
    const entry = this.map.get(key)
    if (!entry) return false
    this.map.delete(key)
    this.bytes -= entry.bytes
    return true
  }

  deleteWhere(predicate: (key: K) => boolean): number {
    let removed = 0
    for (const [key, entry] of this.map) {
      if (!predicate(key)) continue
      this.map.delete(key)
      this.bytes -= entry.bytes
      removed++
    }
    return removed
  }

  clear() {
    this.map.clear()
    this.bytes = 0
    this.evicted = 0
    this.skipped = 0
  }

  /** Reapply limits as soon as a mounted consumer releases its pin. */
  trim() {
    if (this.map.size <= this.maxEntries && this.bytes <= this.maxBytes) return
    const active = this.protectedOwners?.()
    const passes = active && active.size > 0 ? 2 : 1
    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      let removed = false
      for (let pass = 0; pass < passes; pass++) {
        const keepActive = passes === 2 && pass === 0
        for (const [key, entry] of this.map) {
          if (this.isPinned?.(key, entry.value)) continue
          if (keepActive && active && entry.owner !== undefined && active.has(entry.owner)) continue
          this.map.delete(key)
          this.bytes -= entry.bytes
          this.evicted++
          removed = true
          break
        }
        if (removed) break
      }
      if (!removed) break
    }
  }
}

/** Rough retained size of JSON-like data: strings at two bytes per character, small fixed object overhead, depth capped. */
export function estimateRetainedBytes(value: unknown, budget = { nodes: 20_000 }): number {
  const walk = (item: unknown, depth: number): number => {
    if (budget.nodes <= 0 || depth > 8) return 0
    budget.nodes--
    if (typeof item === 'string') return item.length * 2
    if (typeof item === 'number' || typeof item === 'bigint') return 8
    if (typeof item === 'boolean' || item == null) return 4
    if (typeof item !== 'object') return 0
    if (Array.isArray(item)) {
      let bytes = 32
      for (const child of item) {
        if (budget.nodes <= 0) break
        bytes += 8 + walk(child, depth + 1)
      }
      return bytes
    }
    let bytes = 32
    const record = item as Record<string, unknown>
    for (const key in record) {
      if (budget.nodes <= 0) break
      bytes += key.length * 2 + 8 + walk(record[key], depth + 1)
    }
    return bytes
  }
  return walk(value, 0)
}
