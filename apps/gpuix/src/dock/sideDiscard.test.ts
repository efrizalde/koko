import { expect, test } from 'bun:test'
import { discardSideChat } from './sideDiscard.ts'

test('a discarded side chat archives first, then its pane closes', async () => {
  const order: string[] = []
  const done = await discardSideChat(
    async () => { order.push('archive'); return true },
    () => { order.push('close') },
  )
  expect(done).toBe(true)
  expect(order).toEqual(['archive', 'close'])
})

test('a refused archive keeps the side chat open', async () => {
  let closed = false
  const done = await discardSideChat(async () => false, () => { closed = true })
  expect(done).toBe(false)
  expect(closed).toBe(false)
})

test('a failed archive keeps the side chat open', async () => {
  let closed = false
  await expect(discardSideChat(
    async () => { throw new Error('offline') },
    () => { closed = true },
  )).rejects.toThrow('offline')
  expect(closed).toBe(false)
})
