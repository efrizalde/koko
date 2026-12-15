// The sidebar's keyboard cursor: the row F6 lands on and ↑/↓ move. Only rows
// with an action take the cursor — projects, threads (nested ones included),
// and the Older / Show more / Archived disclosures. Labels and empty states
// are passed over.
import type { Row } from './model.ts'

const FOCUSABLE = new Set(['project', 'section', 'thread', 'child', 'more', 'older', 'snoozed', 'archived'])

/** The cursor stops in render order. */
export function focusableRowKeys(rows: readonly Row[]): string[] {
  return rows.filter((row) => FOCUSABLE.has(row.kind)).map((row) => row.key)
}

/** The stop after `current` in `direction`, clamped at the ends; the first (or last) stop when the cursor is unset or its row left. */
export function stepCursor(keys: readonly string[], current: string | null, direction: 1 | -1): string | null {
  if (!keys.length) return null
  const at = current ? keys.indexOf(current) : -1
  if (at < 0) return direction === 1 ? keys[0]! : keys[keys.length - 1]!
  return keys[Math.max(0, Math.min(keys.length - 1, at + direction))]!
}

/** Where the cursor lands when the sidebar takes focus: the cursor's row while it exists, else the open thread's, else the first stop. */
export function cursorHome(keys: readonly string[], current: string | null, selectedKey: string | null): string | null {
  if (current && keys.includes(current)) return current
  if (selectedKey && keys.includes(selectedKey)) return selectedKey
  return keys[0] ?? null
}
