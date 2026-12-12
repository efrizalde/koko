import { expect, test } from 'bun:test'
import { DoneQuotes } from './doneQuote.ts'

const collect = () => {
  const bodies: string[] = []
  return { bodies, deliver: (body: string) => bodies.push(body) }
}

test('a reply already in quotes immediately', () => {
  const quotes = new DoneQuotes(10)
  const { bodies, deliver } = collect()
  quotes.turnStarted('t', 1)
  quotes.reply('t', 'm1', 'Fixed the **login** bug.\n\nDetails.', 2)
  quotes.completed('t', 'm1', deliver)
  expect(bodies).toEqual(['Fixed the login bug.'])
})

test('reply text landing after settle is waited for and quoted', async () => {
  const quotes = new DoneQuotes(50)
  const { bodies, deliver } = collect()
  quotes.turnStarted('t', 1)
  quotes.completed('t', 'm1', deliver)
  expect(bodies).toEqual([])
  quotes.reply('t', 'm1', 'All tests pass.', 3)
  expect(bodies).toEqual(['All tests pass.'])
})

test('the wait is bounded: no reply text means the generic line', async () => {
  const quotes = new DoneQuotes(10)
  const { bodies, deliver } = collect()
  quotes.turnStarted('t', 1)
  quotes.completed('t', 'm1', deliver)
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect(bodies).toEqual(['Finished working'])
})

test('a newer turn supersedes a waiting announcement entirely', async () => {
  const quotes = new DoneQuotes(10)
  const { bodies, deliver } = collect()
  quotes.turnStarted('t', 1)
  quotes.completed('t', 'm1', deliver)
  quotes.turnStarted('t', 5)
  quotes.reply('t', 'm1', 'Late reply.', 3)
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect(bodies).toEqual([])
})

test('an archive supersedes a waiting announcement entirely', async () => {
  const quotes = new DoneQuotes(10)
  const { bodies, deliver } = collect()
  quotes.turnStarted('t', 1)
  quotes.completed('t', 'm1', deliver)
  quotes.archived('t')
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect(bodies).toEqual([])
})

test("a quote never borrows an earlier turn's reply", () => {
  const quotes = new DoneQuotes(10)
  const { bodies, deliver } = collect()
  quotes.turnStarted('t', 1)
  quotes.reply('t', 'm1', 'First turn answer.', 2)
  quotes.turnStarted('t', 5)
  quotes.completed('t', null, deliver)
  expect(bodies).toEqual([])
  quotes.reply('t', 'm2', 'Second turn answer.', 7)
  expect(bodies).toEqual(['Second turn answer.'])
})

test('a code-only reply keeps the generic line', () => {
  const quotes = new DoneQuotes(10)
  const { bodies, deliver } = collect()
  quotes.turnStarted('t', 1)
  quotes.reply('t', 'm1', '```\nonly code\n```', 2)
  quotes.completed('t', 'm1', deliver)
  expect(bodies).toEqual(['Finished working'])
})

test('threads wait independently', async () => {
  const quotes = new DoneQuotes(10)
  const a = collect()
  const b = collect()
  quotes.turnStarted('a', 1)
  quotes.turnStarted('b', 1)
  quotes.completed('a', 'ma', a.deliver)
  quotes.completed('b', 'mb', b.deliver)
  quotes.reply('b', 'mb', 'Bee done.', 2)
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect(a.bodies).toEqual(['Finished working'])
  expect(b.bodies).toEqual(['Bee done.'])
})
