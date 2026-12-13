import type { Row } from './model.ts'

// Each virtual row paints its part of the outline, including nested children and paging controls.
export function frameRows(rows: Row[], start: number) {
  const end = rows.length - 1
  for (let i = start; i <= end; i++) {
    rows[i]!.frame = i === start ? (i === end ? 'only' : 'first') : i === end ? 'last' : 'middle'
  }
}
