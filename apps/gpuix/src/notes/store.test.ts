import { expect, test } from 'bun:test'
import { noteAssetUrls } from './store.ts'

test('finds inline and reference images with escaped titles without touching prose', () => {
  const id = 'abcdefab-1234-1234-1234-123456789abc'
  const body = String.raw`Prose koko://asset/${id}

![x](koko://asset/${id} "a \"caption\"")
![y][img]

[img]: koko://asset/${id} 'a \'caption\''`
  const refs = noteAssetUrls(body)
  expect(refs.map(({ id }) => id)).toEqual([id, id])
  let result = body
  for (const { start, end } of refs.reverse()) result = result.slice(0, start) + 'koko://asset/new' + result.slice(end)
  expect(result).toBe(String.raw`Prose koko://asset/${id}

![x](koko://asset/new "a \"caption\"")
![y][img]

[img]: koko://asset/new 'a \'caption\''`)
})

test('locates destinations after escaped alt delimiters and leaves identical alt and title text untouched', () => {
  const url = 'koko://asset/abcdefab-1234-1234-1234-123456789abc'
  const body = String.raw`![${url} \]( b](${url} "${url}")`
  const refs = noteAssetUrls(body)
  expect(refs).toHaveLength(1)
  const { start, end } = refs[0]!
  expect(body.slice(start, end)).toBe(url)
  expect(body.slice(0, start) + 'replacement' + body.slice(end)).toBe(String.raw`![${url} \]( b](replacement "${url}")`)
})
