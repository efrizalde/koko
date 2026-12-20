import { afterEach, describe, expect, test } from 'bun:test'
import { askAside, asidesOf, dismissAside, MAX_ASIDES, parseAside, resetAsides } from './store.ts'

afterEach(resetAsides)

const answer = (text: string, running = true) => async () => ({ answer: text, through_seq: 7, running })

describe('side questions', () => {
  test('only a leading /btw is a side question', () => {
    expect(parseAside('/btw what is it doing?')).toBe('what is it doing?')
    expect(parseAside('  /btw\n  did it touch the store?  ')).toBe('did it touch the store?')
    expect(parseAside('/btw')).toBe('')
    expect(parseAside('/btwx hi')).toBeNull()
    expect(parseAside('please /btw hi')).toBeNull()
    expect(parseAside('/fork')).toBeNull()
  })

  test('a /btw repeated on the same line counts as one command', () => {
    expect(parseAside('/btw /btw what is it doing?')).toBe('what is it doing?')
    expect(parseAside('/btw  /btw\t/btw did it touch the store?')).toBe('did it touch the store?')
    expect(parseAside('/btw /btw')).toBe('')
    expect(parseAside('/btw what does /btw do?')).toBe('what does /btw do?')
    expect(parseAside('/btw\n/btw what is it doing?')).toBe('/btw what is it doing?')
    expect(parseAside('/btw /btwx hi')).toBe('/btwx hi')
  })

  test('a card shows asking, then the answer and whether the turn was still running', async () => {
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const asked = askAside('t1', 'what is it doing?', async () => { await gate; return { answer: 'Running the store tests.', through_seq: 7, running: true } })
    expect(asidesOf('t1')).toMatchObject([{ question: 'what is it doing?', state: 'asking' }])
    finish()
    await asked
    expect(asidesOf('t1')).toMatchObject([{ state: 'answered', answer: 'Running the store tests.', running: true }])
  })

  test('a failure keeps the question so it can be asked again', async () => {
    await askAside('t1', 'why?', async () => { throw new Error('No helper model could answer right now.') })
    const [card] = asidesOf('t1')
    expect(card).toMatchObject({ question: 'why?', state: 'failed' })
    expect((card as { error: Error }).error.message).toBe('No helper model could answer right now.')
  })

  test('each thread keeps its own few cards, oldest dropped first', async () => {
    for (let i = 0; i < MAX_ASIDES + 1; i++) await askAside('t1', `q${i}`, answer(`a${i}`))
    await askAside('t2', 'other', answer('elsewhere'))
    expect(asidesOf('t1').map(card => card.question)).toEqual(['q1', 'q2', 'q3'])
    expect(asidesOf('t2').map(card => card.question)).toEqual(['other'])
  })

  test('an answer that lands after its card was dismissed is dropped', async () => {
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const asked = askAside('t1', 'late?', async () => { await gate; return { answer: 'too late', through_seq: 1, running: false } })
    dismissAside(asidesOf('t1')[0]!.id)
    finish()
    await asked
    expect(asidesOf('t1')).toEqual([])
  })
})
