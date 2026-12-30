import { expect, test } from 'bun:test'
import { splitTables, tableCopyPayload } from '../../../../packages/koko-client/src/tableCopy.ts'
import { imageTableRows } from './markdown.tsx'

function tableOf(body: string) {
  const block = splitTables('| Before | After |\n| --- | --- |\n' + body)[0]
  if (block?.kind !== 'table') throw Error('Expected a table')
  return block.table
}

test('local files and remote references stay in their cells and copy as written', () => {
  const table = tableOf('| ![Old](shots/old.png) | ![New][shot] |')
  const source = table.source
  const rows = imageTableRows(table, '[shot]: https://raw.githubusercontent.com/org/app/main/new.png')
  expect(rows?.[1]).toEqual([
    [{ kind: 'image', alt: 'Old', source: 'shots/old.png' }],
    [{ kind: 'image', alt: 'New', source: 'https://raw.githubusercontent.com/org/app/main/new.png' }],
  ])
  expect(tableCopyPayload(table, 'markdown').text).toBe(source)
})

test('mixed cells retain formatted text and multiple previews', () => {
  const rows = imageTableRows(tableOf('| **Dark** | Left ![A](a.png) and ![B](b.png) |'), '')
  expect(rows?.[1]?.[0]).toEqual([{ kind: 'text', text: '**Dark**' }])
  expect(rows?.[1]?.[1]?.map(part => part.kind)).toEqual(['text', 'image', 'text', 'image'])
})

test('ordinary tables, code, escaped images and blocked schemes keep native rendering', () => {
  for (const cell of ['Plain', '`![A](a.png)`', '\\![A](a.png)', '![A](javascript:alert)', '![A](clip.mp4)', '![A][missing]']) {
    expect(imageTableRows(tableOf('| ' + cell + ' | Text |'), '')).toBeNull()
  }
})
