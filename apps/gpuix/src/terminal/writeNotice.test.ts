import { expect, test } from 'bun:test'
import { createWriteNotice } from './writeNotice.ts'

test('one notice per outage, re-armed by recovery', () => {
  const seen: unknown[] = []
  const notice = createWriteNotice((e) => seen.push(e))
  const down = new Error('down')
  notice.failed(down)
  notice.failed(new Error('still down'))
  notice.failed(new Error('still down'))
  expect(seen).toEqual([down])
  // A write succeeds (or the connection is live again): the next outage notifies again.
  notice.recovered()
  const later = new Error('down again')
  notice.failed(later)
  notice.failed(new Error('still down'))
  expect(seen).toEqual([down, later])
  // Recovery with no outage behind it is harmless and keeps the notice armed.
  notice.recovered(); notice.recovered()
  notice.failed(down)
  expect(seen).toEqual([down, later, down])
})
