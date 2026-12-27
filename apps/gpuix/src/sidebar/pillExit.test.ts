import { expect, test } from 'bun:test'
import { pillExit } from './pillExit.ts'

const view = { x: 0, y: 100, width: 250, height: 600 }
const pill = { x: 40, y: 664, width: 170, height: 26 }

test('the pill flies to the mark on a row in view, and fades in place otherwise', () => {
  const row = { x: 8, y: 300, width: 234, height: 30 }
  expect(pillExit(pill, row, view).to).toEqual({ opacity: 0, scale: 0.08, translateX: 103, translateY: -362 })
  for (const gone of [pillExit(pill, { ...row, y: 900 }, view), pillExit(pill, { ...row, y: 20 }, view), pillExit(pill, undefined, view)])
    expect(gone.to).toEqual({ opacity: 0, scale: 0.98 })
})
