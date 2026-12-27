import { beforeEach, describe, expect, test } from 'bun:test'
import {
  claimDeadlineSpoken,
  deadlineHead,
  deadlineVisibleLine,
  deliverDeadlineSpoken,
  offerDeadlineSpoken,
  releaseDeadlineSpoken,
  resetDeadlineSpoken,
} from './deadlineSpoken.ts'

const running = { phase: 'running' as const, chosen: 'In a 32 px row', time: '9:41', remainingMs: 581_000 }
const paused = { phase: 'paused' as const, chosen: 'In a 32 px row', time: '9:41', remainingMs: 581_000 }
const held = { phase: 'held' as const, chosen: 'In a 32 px row', time: '0:00', remainingMs: 0 }

function deliver(id: string, instance = 'shell') {
  const head = deadlineHead(id)
  expect(head).not.toBeNull()
  expect(claimDeadlineSpoken(id, instance)).toBe('pending')
  expect(deliverDeadlineSpoken(id, head!.id, instance)).toBe(true)
  return head!
}

beforeEach(() => resetDeadlineSpoken())

describe('deadline spoken results', () => {
  test('visible and spoken lines name the exact default, pause, and hold', () => {
    expect(deadlineVisibleLine(running)).toBe('Going with “In a 32 px row” in 9:41 unless you pick')
    expect(deadlineVisibleLine({ ...running, chosen: null })).toBe('Going with the defaults in 9:41 unless you pick')
    expect(deadlineVisibleLine(paused)).toBe('Paused while you choose. 9:41 left')
    expect(deadlineVisibleLine(held)).toBe('Koko waits for your answer.')

    offerDeadlineSpoken('a', running)
    expect(deadlineHead('a')?.text).toBe('Going with “In a 32 px row” in 9:41 unless you pick.')
    offerDeadlineSpoken('a', paused)
    expect(deadlineHead('a')?.text).toBe('Paused while you choose. 9:41 left.')
    offerDeadlineSpoken('a', held)
    expect(deadlineHead('a')?.text).toBe('Koko waits for your answer.')
  })

  test('shell claims once, announcer leaving hands over, same phase remount stays silent', () => {
    offerDeadlineSpoken('a', running)
    expect(claimDeadlineSpoken('a', 'shell-a')).toBe('pending')
    expect(claimDeadlineSpoken('a', 'shell-b')).toBe('other')
    releaseDeadlineSpoken('a', 'shell-a')
    expect(claimDeadlineSpoken('a', 'shell-b')).toBe('pending')
    const head = deadlineHead('a')!
    expect(deliverDeadlineSpoken('a', head.id, 'shell-b')).toBe(true)
    offerDeadlineSpoken('a', { ...running, time: '9:40', remainingMs: 580_000 })
    expect(deadlineHead('a')?.id).toBe(head.id)
  })

  test('rapid phase changes replace undelivered stale lines', () => {
    offerDeadlineSpoken('a', running)
    offerDeadlineSpoken('a', paused)
    offerDeadlineSpoken('a', { ...running, time: '9:40', remainingMs: 580_000 })
    expect(deadlineHead('a')?.text).toBe('Going with “In a 32 px row” in 9:40 unless you pick.')
    offerDeadlineSpoken('a', paused)
    offerDeadlineSpoken('a', held)
    expect(deadlineHead('a')?.text).toBe('Koko waits for your answer.')
  })

  test('delivered line holds before the next phase clears it', async () => {
    offerDeadlineSpoken('a', running)
    const first = deliver('a')
    offerDeadlineSpoken('a', paused)
    expect(deadlineHead('a')?.id).toBe(first.id)
    await new Promise(resolve => setTimeout(resolve, 650))
    expect(deadlineHead('a')?.text).toBe('Paused while you choose. 9:41 left.')
  })

  test('one minute warning fires on crossing, including return after crossing away', () => {
    offerDeadlineSpoken('a', { ...running, time: '1:01', remainingMs: 61_000 })
    deliver('a')
    offerDeadlineSpoken('a', { ...running, time: '1:00', remainingMs: 60_000 })
    // The delivered running line still holds the head; warning queues behind it.
    expect(deadlineHead('a')?.text).toContain('in 1:01')
    resetDeadlineSpoken()
    offerDeadlineSpoken('a', { ...running, time: '2:00', remainingMs: 120_000 })
    deliver('a')
    offerDeadlineSpoken('a', { ...running, time: '0:45', remainingMs: 45_000 })
    expect(deadlineHead('a')?.text).toContain('in 2:00')
  })

  test('warning superseded by pause can warn again after resume, delivered warning does not repeat', async () => {
    offerDeadlineSpoken('a', { ...running, time: '2:00', remainingMs: 120_000 })
    deliver('a')
    await new Promise(resolve => setTimeout(resolve, 650))
    offerDeadlineSpoken('a', { ...running, time: '0:59', remainingMs: 59_000 })
    expect(deadlineHead('a')?.text).toBe('One minute left. Going with “In a 32 px row” in 0:59 unless you pick.')
    offerDeadlineSpoken('a', { ...paused, time: '0:59', remainingMs: 59_000 })
    expect(deadlineHead('a')?.text).toBe('Paused while you choose. 0:59 left.')
    offerDeadlineSpoken('a', { ...running, time: '0:59', remainingMs: 59_000 })
    expect(deadlineHead('a')?.text).toBe('One minute left. Going with “In a 32 px row” in 0:59 unless you pick.')
    deliver('a')
    await new Promise(resolve => setTimeout(resolve, 650))
    offerDeadlineSpoken('a', { ...paused, time: '0:58', remainingMs: 58_000 })
    deliver('a')
    await new Promise(resolve => setTimeout(resolve, 650))
    offerDeadlineSpoken('a', { ...running, time: '0:58', remainingMs: 58_000 })
    expect(deadlineHead('a')?.text).toBe('Going with “In a 32 px row” in 0:58 unless you pick.')
  })

  test('expiry speaks the default once and a short first mount does not warn', () => {
    offerDeadlineSpoken('short', { ...running, time: '0:30', remainingMs: 30_000 })
    expect(deadlineHead('short')?.text).toBe('Going with “In a 32 px row” in 0:30 unless you pick.')
    offerDeadlineSpoken('short', { ...running, time: '0:00', remainingMs: 0 })
    expect(deadlineHead('short')?.text).toBe('Time is up. Going with “In a 32 px row”.')
    offerDeadlineSpoken('short', { ...running, chosen: null, time: '0:00', remainingMs: 0 })
    expect(deadlineHead('short')?.text).toBe('Time is up. Going with the defaults.')
  })

  test('pending expiry survives the card leaving and delivered expiry holds after it leaves', async () => {
    offerDeadlineSpoken('a', { ...running, time: '0:30', remainingMs: 30_000 })
    deliver('a')
    await new Promise(resolve => setTimeout(resolve, 650))
    offerDeadlineSpoken('a', { ...running, time: '0:00', remainingMs: 0 })
    // The card leaves here. It never claimed the line, so nothing releases
    // the shell announcer's pending expiry.
    releaseDeadlineSpoken('a', 'pane-a')
    expect(deadlineHead('a')?.text).toBe('Time is up. Going with “In a 32 px row”.')
    const expiry = deliver('a')
    releaseDeadlineSpoken('a', 'pane-a')
    expect(deadlineHead('a')?.id).toBe(expiry.id)
    await new Promise(resolve => setTimeout(resolve, 650))
    expect(deadlineHead('a')).toBeNull()
  })

  test('expiry queued behind a delivered warning still speaks after the card leaves', async () => {
    offerDeadlineSpoken('a', { ...running, time: '2:00', remainingMs: 120_000 })
    deliver('a')
    await new Promise(resolve => setTimeout(resolve, 650))
    offerDeadlineSpoken('a', { ...running, time: '0:59', remainingMs: 59_000 })
    const warning = deliver('a')
    offerDeadlineSpoken('a', { ...running, time: '0:00', remainingMs: 0 })
    releaseDeadlineSpoken('a', 'pane-a')
    expect(deadlineHead('a')?.id).toBe(warning.id)
    await new Promise(resolve => setTimeout(resolve, 650))
    expect(deadlineHead('a')?.text).toBe('Time is up. Going with “In a 32 px row”.')
    deliver('a')
  })

  test('delivered line keeps its shell owner when a pane leaves during the hold', async () => {
    offerDeadlineSpoken('a', paused)
    const first = deliver('a')
    releaseDeadlineSpoken('a', 'pane-a')
    expect(claimDeadlineSpoken('a', 'pane-b')).toBe('delivered')
    expect(deadlineHead('a')?.id).toBe(first.id)
    await new Promise(resolve => setTimeout(resolve, 650))
    expect(deadlineHead('a')).toBeNull()
  })

  test('identical approval ids are one shared deadline, different approvals stay apart', () => {
    offerDeadlineSpoken('a', running)
    offerDeadlineSpoken('b', paused)
    expect(deadlineHead('a')?.text).toContain('Going with')
    expect(deadlineHead('b')?.text).toContain('Paused')
  })
})
