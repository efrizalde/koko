/** Read only the local height neighborhood, even with tens of thousands of slots. */
export function pixelWindowRange(length: number, height: (index: number) => number, anchor: number, offset: number, viewport: number, overdraw = 1536) {
  let start = Math.max(0, Math.min(length, anchor))
  if (anchor >= length) {
    let remaining = viewport + overdraw
    while (start > 0 && remaining > 0) remaining -= Math.max(1, height(--start))
  } else {
    let remaining = overdraw
    while (start > 0 && remaining > 0) remaining -= Math.max(1, height(--start))
  }
  let end = Math.max(0, Math.min(length, anchor)), remaining = viewport + overdraw + Math.abs(offset)
  while (end < length && remaining > 0) remaining -= Math.max(1, height(end++))
  return { start, end }
}

/** One past the last row on screen from the painted top; a row counts once half of it shows. */
export function rowsInViewEnd(length: number, height: (index: number) => number, first: number, offset: number, viewport: number) {
  let end = Math.max(0, Math.min(length, first)), y = -offset
  while (end < length && y + height(end) / 2 < viewport) y += height(end++)
  return end
}
