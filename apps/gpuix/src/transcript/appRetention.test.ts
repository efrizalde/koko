import { describe, expect, test } from 'bun:test'
import { AppAskQueue, AppRetention, APP_HIDDEN_GRACE_MS, APP_SCROLL_GRACE_MS } from './appRetention.ts'

describe('app retention rounds', () => {
  test('scrolling away and back within the grace period keeps the same round alive', () => {
    const retention = new AppRetention()
    const started = retention.begin('scroll', 1_000)
    expect(started).toEqual({ round: 1, deadline: 1_000 + APP_SCROLL_GRACE_MS })
    expect(retention.retained).toBe(true)
    retention.resume()
    expect(retention.retained).toBe(false)
    expect(retention.deadline).toBeNull()
  })

  test('hiding keeps the app longer, and hiding after a scroll-away does not extend the deadline', () => {
    const hidden = new AppRetention()
    expect(hidden.begin('hidden', 0)?.deadline).toBe(APP_HIDDEN_GRACE_MS)
    expect(APP_HIDDEN_GRACE_MS).toBeGreaterThan(APP_SCROLL_GRACE_MS)

    const scrolled = new AppRetention()
    const first = scrolled.begin('scroll', 5_000)
    // The chat hides while the app is already retained: the original deadline stands.
    expect(scrolled.begin('hidden', 6_000)).toBeNull()
    expect(scrolled.deadline).toBe(first!.deadline)
  })

  test('a stale expiry or teardown from an earlier round cannot end a newer one', () => {
    const retention = new AppRetention()
    const first = retention.begin('scroll', 0)!
    retention.resume()
    // The first round's expiry timer and teardown completion arrive late, after the app came back.
    expect(retention.isCurrent(first.round)).toBe(false)
    const second = retention.begin('hidden', 20_000)!
    expect(retention.isCurrent(first.round)).toBe(false)
    expect(retention.isCurrent(second.round)).toBe(true)
    expect(retention.deadline).toBe(20_000 + APP_HIDDEN_GRACE_MS)
  })
})

describe('app consent queue', () => {
  test('questions wait in order and none is answered while hidden', async () => {
    let changes = 0
    const queue = new AppAskQueue<string>(() => { changes++ })
    const first = queue.ask('run tool')
    const second = queue.ask('send message')
    expect(queue.current?.request).toBe('run tool')
    let settled = false
    void first.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    const { seq } = queue.current!
    queue.answer(seq, true)
    expect(await first).toBe(true)
    expect(queue.current?.request).toBe('send message')
    // The dialog's closing answers the same question again: the next one still waits for the person.
    queue.answer(seq, false)
    expect(queue.current?.request).toBe('send message')
    queue.answer(queue.current!.seq, false)
    expect(await second).toBe(false)
    expect(queue.current).toBeNull()
    expect(changes).toBeGreaterThan(0)
  })

  test('ending the app leaves every waiting question unanswered, not refused', async () => {
    const queue = new AppAskQueue<string>(() => {})
    const first = queue.ask('run tool')
    const second = queue.ask('save files')
    queue.dropAll()
    expect(await first).toBeUndefined()
    expect(await second).toBeUndefined()
    expect(queue.current).toBeNull()
  })
})
