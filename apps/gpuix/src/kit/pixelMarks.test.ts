import { expect, test } from 'bun:test'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import { liveMark } from '../transcript/liveMark.ts'
import { LOGO_LAYERS, MARK_CELLS, MARK_LAYERS, PIXEL_MARKS } from './pixelMarks.ts'

test('every mark is a full grid whose steps all fall inside its cycle', () => {
  for (const [kind, { rows, cycleMs }] of Object.entries(PIXEL_MARKS)) {
    expect([kind, rows.map(row => row.length)]).toEqual([kind, Array(MARK_CELLS).fill(MARK_CELLS)])
    const { pulses } = MARK_LAYERS[kind as keyof typeof PIXEL_MARKS]
    expect(pulses.length).toBeGreaterThan(1)
    for (const { delayMs } of pulses) expect(delayMs).toBeLessThan(cycleMs)
  }
})

test('no two marks share a drawing', () => {
  const shapes = Object.values(PIXEL_MARKS).map(({ rows }) => rows.join('\n').replace(/\d/g, '#'))
  expect(new Set(shapes).size).toBe(shapes.length)
})

test('the light reaches every part of the logo before it starts again', () => {
  for (const { source, delayMs } of LOGO_LAYERS.pulses) {
    expect(source).not.toContain('d=""')
    expect(delayMs).toBeLessThan(LOGO_LAYERS.cycleMs)
  }
})

const tool = (name: string, input: object, complete = false) => ({ kind: 'tool', id: name, at: '', call: { id: name, name, input }, complete, isError: false }) as unknown as Block

test('the working mark follows the newest call still in flight', () => {
  const read = tool('Read', { file_path: 'a.ts' })
  expect(liveMark([])).toBeNull()
  expect(liveMark([read])).toBe('read')
  expect(liveMark([read, tool('Bash', { command: 'pnpm test' })])).toBe('run')
  expect(liveMark([read, tool('Bash', { command: 'pnpm test' }, true)])).toBe('read')
  expect(liveMark([tool('Read', { file_path: 'a.ts' }, true)])).toBeNull()
  expect(liveMark([tool('Edit', { file_path: 'a.ts', old_string: 'a', new_string: 'b' })])).toBe('edit')
  expect(liveMark([tool('Grep', { pattern: 'x' })])).toBe('search')
  expect(liveMark([tool('WebSearch', { query: 'x' })])).toBe('web')
})
