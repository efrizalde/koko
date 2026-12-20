import { expect, test } from 'bun:test'
import { lazyRow, materializeRowNode } from '../Transcript.tsx'

test('a deferred row builds its node on the first materialization and reuses it', () => {
  let builds = 0
  const row = lazyRow((props: { text: string }) => {
    builds++
    return <div>{props.text}</div>
  }, { text: 'hello' })
  expect(builds).toBe(0)
  const first = materializeRowNode(row)
  expect(builds).toBe(1)
  expect(materializeRowNode(row)).toBe(first)
  expect(row.materialize()).toBe(first)
  expect(builds).toBe(1)
})

test('a plain node passes through materialization unchanged', () => {
  const node = <div>visible</div>
  expect(materializeRowNode(node)).toBe(node)
})
