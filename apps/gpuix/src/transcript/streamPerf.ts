// Small bounded memo helpers for the Markdown streaming pipeline. Every
// cached function is pure over its key, so invalidation is by exact input:
// a fence that closes, a table that completes, a formula that arrives, a
// reference link whose definition lands, or a replacement edit all change
// the key and miss the cache. Limits keep retained keys and derived values
// bounded across a long session.

export interface BoundedMemoOptions {
  /** Maximum live entries. */
  limit: number
  /** Maximum estimated retained weight (default: unlimited). */
  maxWeight?: number
  /** Estimated weight of one key (default 1). */
  weigh?: (key: unknown) => number
}

export interface BoundedMemo<K, V> {
  (key: K): V
  /** Current entry count, for tests and diagnostics. */
  readonly size: number
  clear(): void
}

/** Memoize a pure function, evicting the oldest entry when the entry count or
 * weight limit is exceeded. Entries are insertion-ordered. */
export function createBoundedMemo<K, V>(compute: (key: K) => V, { limit, maxWeight = Infinity, weigh = () => 1 }: BoundedMemoOptions): BoundedMemo<K, V> {
  if (!Number.isFinite(limit) || limit <= 0) throw new RangeError('limit must be positive')
  const map = new Map<K, V>()
  let weight = 0
  const dropOldest = () => {
    const oldest = map.keys().next()
    if (oldest.done) return
    weight -= Math.max(0, weigh(oldest.value))
    map.delete(oldest.value)
  }
  const memo = ((key: K): V => {
    if (map.has(key)) return map.get(key)!
    const value = compute(key)
    const cost = Math.max(0, weigh(key))
    // A single oversized entry is still served; it is not retained.
    if (cost <= maxWeight) {
      while (map.size >= limit || (map.size > 0 && weight + cost > maxWeight)) dropOldest()
      map.set(key, value)
      weight += cost
    }
    return value
  }) as BoundedMemo<K, V>
  Object.defineProperty(memo, 'size', { get: () => map.size })
  memo.clear = () => { map.clear(); weight = 0 }
  return memo
}

/** Count only appended words. A token boundary may split a non-whitespace run. */
export function streamWordCount(text: string, previous: { text: string; count: number } | null) {
  const append = previous && text.startsWith(previous.text)
  const offset = append ? previous.text.length : 0
  let count = append ? previous.count : 0
  if (offset === text.length) return count
  if (offset && /\S/.test(text[offset - 1]!) && /\S/.test(text[offset]!)) count--
  const words = /\S+/g
  words.lastIndex = offset
  while (words.test(text)) count++
  return count
}
