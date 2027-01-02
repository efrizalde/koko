import { expect, test } from 'bun:test'
import { cells, TileBoard } from './tiles.ts'

const picture = (tiles: { x: number; y: number; data?: string }[], more = {}) => ({
  seq: 1, display: 1, width: 400, height: 200, whole: false, ...more,
  tiles: tiles.map((tile) => ({ width: 192, height: 192, data: Buffer.from(`${tile.x},${tile.y}`).toString('base64'), ...tile })),
})

test('the grid covers the picture without gaps at any size', () => {
  for (const [width, height, density] of [[400, 200, 1], [733.3, 366.65, 1], [517, 258.5, 2], [301, 150.5, 1.25]] as const) {
    const grid = cells({ width: 400, height: 200 }, { width, height }, density)
    expect(grid.map((cell) => cell.key)).toEqual(['0,0', '192,0', '384,0', '0,192', '192,192', '384,192'])
    for (const [a, b] of [[0, 1], [1, 2]] as const) expect(grid[a]!.left + grid[a]!.width).toBeCloseTo(grid[b]!.left, 6)
    expect(grid[0]!.top + grid[0]!.height).toBeCloseTo(grid[3]!.top, 6)
    for (const cell of grid) expect(Math.abs(cell.left * density - Math.round(cell.left * density))).toBeLessThan(1e-6)
    expect(Math.abs(grid[5]!.left + grid[5]!.width - width)).toBeLessThanOrEqual(0.5 / density + 1e-9)
  }
})

test('tiles go to their images, also to those that appear later', () => {
  const drawn: string[] = []
  const board = new TileBoard((id, bytes) => drawn.push(`${id}=${bytes.toString()}`))
  board.mount('0,0', 7)
  board.show(picture([{ x: 0, y: 0 }, { x: 192, y: 0 }]))
  expect(drawn).toEqual(['7=0,0'])
  const gone = board.mount('192,0', 8)
  expect(drawn).toEqual(['7=0,0', '8=192,0'])
  gone()
  board.show(picture([{ x: 192, y: 0 }]))
  expect(drawn.length).toBe(2)
})

test('tiles of another display or size are not kept', () => {
  const drawn: string[] = []
  const board = new TileBoard((id, bytes) => drawn.push(`${id}=${bytes.toString()}`))
  board.show(picture([{ x: 0, y: 0 }]))
  board.show(picture([{ x: 192, y: 0 }], { display: 2 }))
  board.mount('0,0', 1)
  board.mount('192,0', 2)
  expect(drawn).toEqual(['2=192,0'])
})

test('an image that cannot be drawn does not stop the others', () => {
  const drawn: number[] = []
  const board = new TileBoard((id) => { if (id === 1) throw new Error('broken'); drawn.push(id) })
  board.mount('0,0', 1)
  board.mount('192,0', 2)
  board.show(picture([{ x: 0, y: 0 }, { x: 192, y: 0 }]))
  expect(drawn).toEqual([2])
})
