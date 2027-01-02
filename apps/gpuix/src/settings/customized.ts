// Whether a settings value differs from its default, for the customized marker and
// restore-default action on a row. Plain data only: primitives, arrays and records.
export function isCustomizedValue(value: unknown, fallback: unknown): boolean {
  if (Object.is(value, fallback)) return false
  if (Array.isArray(value) && Array.isArray(fallback)) {
    return value.length !== fallback.length || value.some((item, index) => isCustomizedValue(item, fallback[index]))
  }
  if (Array.isArray(value) || Array.isArray(fallback)) return true
  if (value && fallback && typeof value === 'object' && typeof fallback === 'object') {
    const keys = Object.keys(value as Record<string, unknown>)
    const fallbackKeys = Object.keys(fallback as Record<string, unknown>)
    return keys.length !== fallbackKeys.length
      || keys.some((key) => isCustomizedValue((value as Record<string, unknown>)[key], (fallback as Record<string, unknown>)[key]))
  }
  return true
}

/** The row prop for a simple value row: always present so the row reserves the slot, with
 *  `customized` naming whether the marker and restore action show. */
export function customizedProp<T>(value: T, fallback: T, restore: (value: T) => void, disabled = false) {
  return { customized: isCustomizedValue(value, fallback), onRestore: () => restore(fallback), disabled }
}
