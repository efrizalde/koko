import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { outputHits, outputLines, OutputView } from './OutputView.tsx'

test('the output gutter counts empty lines once and ignores a final line ending', () => {
  expect(outputLines('').starts).toEqual([0])
  expect(outputLines('ab\n\nc\n').starts).toEqual([0, 3, 4])
  expect(outputLines('a\n'.repeat(32) + 'b').starts[32]).toBe(64)
  expect(outputLines('\tfoo').columns).toBe(7)
})

test('search jumps to the correct line and occurrence in the original output', () => {
  const text = '😃\r\nneedle NEEDLE\r\n\r\n' + 'line\n'.repeat(1000) + 'needle'
  const { starts } = outputLines(text)
  expect(outputHits(text, starts, 'needle')).toEqual([
    { line: 1, activeIndex: 0 }, { line: 1, activeIndex: 1 }, { line: 1003, activeIndex: 0 },
  ])
  expect(outputHits(text, starts, '')).toEqual([])
})

test('long output keeps a bounded window and one continuous, numbered list', () => {
  const h = harness()
  h.renderer.getWindowSize = () => ({ width: 1024, height: 768 })
  try {
    h.render(<div><OutputView text={'data\n'.repeat(10000)} title="Tool output" onClose={() => {}} /></div>)
    const list = h.find('output-lines')!
    expect(h.props(list).itemCount).toBe(10000)
    expect(h.children(list).length).toBe(100)
    h.fire(list, { eventType: 'visibleRange', startIndex: 9980, endIndex: 10000 })
    expect(h.textOf(list)).toContain('10000')
    expect(h.children(list).length).toBeLessThanOrEqual(100)
  } finally { h.close() }
})

test('find selects the first matching line and advances on Enter', () => {
  const h = harness()
  h.renderer.getWindowSize = () => ({ width: 1024, height: 768 })
  const jumps: number[] = []
  h.renderer.scrollToItem = (_id: number, line: number) => jumps.push(line)
  try {
    h.render(<div><OutputView text={'first\nsecond\nthird\nsecond'} title="Tool output" onClose={() => {}} /></div>)
    h.fire(h.find('output-find')!, { eventType: 'click' })
    h.fire(h.find('output-query')!, { eventType: 'change', value: 'second' })
    expect(jumps).toEqual([1])
    h.fire(h.find('output-query')!, { eventType: 'submit' })
    expect(jumps).toEqual([1, 3])
  } finally { h.close() }
})
