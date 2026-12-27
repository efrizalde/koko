import { beforeEach, describe, expect, test } from 'bun:test'
import {
  armDeadlineSpoken,
  cancelDeadlineSpoken,
  claimDeadlineSpoken,
  deadlineHead,
  deadlineVisibleLine,
  deliverDeadlineSpoken,
  offerDeadlineSpoken,
  releaseDeadlineSpoken,
  resetDeadlineSpoken,
  resolveDeadlineSpoken,
} from './deadlineSpoken.ts'
import { applyProgress, forgetProgress } from './progress.ts'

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

async function untilHead(id: string, text: string) {
  const deadline = Date.now() + 1000
  while (deadlineHead(id)?.text !== text) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${text}, head is ${deadlineHead(id)?.text ?? 'empty'}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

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

  test('shell expiry fires from ends_at after the pane and card leave and ticking stops', async () => {
    offerDeadlineSpoken('a', { ...running, time: '0:30', remainingMs: 30_000 })
    deliver('a')
    await sleep(650)
    armDeadlineSpoken('a', { chosen: 'In a 32 px row', endsAt: Date.now() + 40 })
    // No card offers another phase and no tick runs from here.
    await untilHead('a', 'Time is up. Going with “In a 32 px row”.')
    deliver('a')
  })

  test('shell warning fires at one minute after the card leaves, ticking seconds never speak', async () => {
    offerDeadlineSpoken('a', { ...running, time: '1:01', remainingMs: 61_000 })
    const first = deliver('a')
    armDeadlineSpoken('a', { chosen: 'In a 32 px row', endsAt: Date.now() + 60_040 })
    // Ticking offers of the same phase do not replace or repeat the line.
    offerDeadlineSpoken('a', { ...running, time: '1:00', remainingMs: 60_500 })
    expect(deadlineHead('a')?.id).toBe(first.id)
    await sleep(650)
    await untilHead('a', 'One minute left. Going with “In a 32 px row” in 1:00 unless you pick.')
    deliver('a')
  })

  test('pause and held cancel shell timers, resume rearms expiry from the new ends_at', async () => {
    armDeadlineSpoken('paused', { chosen: 'In a 32 px row', endsAt: Date.now() + 40 })
    offerDeadlineSpoken('paused', { ...paused, time: '0:30', remainingMs: 30_000 })
    cancelDeadlineSpoken('paused', 'In a 32 px row')
    await sleep(80)
    expect(deadlineHead('paused')?.text).toBe('Paused while you choose. 0:30 left.')

    armDeadlineSpoken('paused', { chosen: 'In a 32 px row', endsAt: Date.now() + 40 })
    await untilHead('paused', 'Time is up. Going with “In a 32 px row”.')

    armDeadlineSpoken('held', { chosen: 'In a 32 px row', endsAt: Date.now() + 40 })
    offerDeadlineSpoken('held', held)
    cancelDeadlineSpoken('held', 'In a 32 px row')
    await sleep(80)
    expect(deadlineHead('held')?.text).toBe('Koko waits for your answer.')
  })

  test('warning replaced by pause speaks on resume rearm, then expiry stays armed', async () => {
    offerDeadlineSpoken('a', { ...running, time: '2:00', remainingMs: 120_000 })
    deliver('a')
    await sleep(650)
    offerDeadlineSpoken('a', { ...running, time: '0:59', remainingMs: 59_000 })
    offerDeadlineSpoken('a', { ...paused, time: '0:59', remainingMs: 59_000 })
    cancelDeadlineSpoken('a', 'In a 32 px row')
    armDeadlineSpoken('a', { chosen: 'In a 32 px row', endsAt: Date.now() + 59_000 })
    expect(deadlineHead('a')?.text).toBe('One minute left. Going with “In a 32 px row” in 0:59 unless you pick.')
    deliver('a')
  })

  test('pause after crossing one minute while away still owes warning on resume', async () => {
    offerDeadlineSpoken('a', { ...running, time: '2:00', remainingMs: 120_000 })
    deliver('a')
    await sleep(650)
    armDeadlineSpoken('a', { chosen: 'In a 32 px row', endsAt: Date.now() + 120_000 })
    offerDeadlineSpoken('a', { ...paused, time: '0:59', remainingMs: 59_000 })
    cancelDeadlineSpoken('a', 'In a 32 px row')
    armDeadlineSpoken('a', { chosen: 'In a 32 px row', endsAt: Date.now() + 59_000 })
    expect(deadlineHead('a')?.text).toBe('One minute left. Going with “In a 32 px row” in 0:59 unless you pick.')
    deliver('a')
  })

  test('resolved manual answer silences undelivered lines and cancels expiry', async () => {
    offerDeadlineSpoken('a', { ...running, time: '0:30', remainingMs: 30_000 })
    armDeadlineSpoken('a', { chosen: 'In a 32 px row', endsAt: Date.now() + 40 })
    resolveDeadlineSpoken('a', false)
    expect(deadlineHead('a')).toBeNull()
    await sleep(80)
    expect(deadlineHead('a')).toBeNull()
    offerDeadlineSpoken('a', { ...running, time: '0:00', remainingMs: 0 })
    armDeadlineSpoken('a', { chosen: 'In a 32 px row', endsAt: Date.now() + 40 })
    await sleep(80)
    expect(deadlineHead('a')).toBeNull()
  })

  test('resolved auto answer speaks expiry before the shell timer and only once', async () => {
    offerDeadlineSpoken('a', { ...running, time: '0:30', remainingMs: 30_000 })
    deliver('a')
    await sleep(650)
    armDeadlineSpoken('a', { chosen: 'In a 32 px row', endsAt: Date.now() + 40 })
    resolveDeadlineSpoken('a', true)
    expect(deadlineHead('a')?.text).toBe('Time is up. Going with “In a 32 px row”.')
    const expiry = deliver('a')
    await sleep(80)
    expect(deadlineHead('a')?.id).toBe(expiry.id)
  })

  test('shell progress arms, pause cancels, resume rearms, held cancels after the card leaves', async () => {
    const progress = (phase: 'asking' | 'paused' | 'held', updatedAt: string, endsAt?: number) => ({
      approval_id: 'progress-a',
      thread_id: 'thread-a',
      kind: 'question' as const,
      phase,
      ends_at: endsAt ? new Date(endsAt).toISOString() : null,
      remaining_ms: phase === 'paused' ? 30_000 : null,
      updated_at: updatedAt,
    })
    applyProgress(progress('asking', '2026-12-27T00:00:00Z', Date.now() + 40))
    applyProgress(progress('paused', '2026-12-27T00:00:01Z'))
    await sleep(80)
    expect(deadlineHead('progress-a')?.text).toBe('Paused while you choose. 0:30 left.')

    applyProgress(progress('asking', '2026-12-27T00:00:02Z', Date.now() + 40))
    await untilHead('progress-a', 'Time is up. Going with the defaults.')
    forgetProgress('progress-a')

    applyProgress(progress('asking', '2026-12-27T00:00:03Z', Date.now() + 40))
    applyProgress(progress('held', '2026-12-27T00:00:04Z'))
    await sleep(80)
    expect(deadlineHead('progress-a')?.text).toBe('Koko waits for your answer.')
    forgetProgress('progress-a')
  })

  test('first sighting paused or held speaks once, card naming the default does not repeat it', () => {
    const progress = (id: string, phase: 'paused' | 'held') => ({
      approval_id: id, thread_id: 'thread-a', kind: 'question' as const, phase,
      ends_at: null, remaining_ms: phase === 'paused' ? 30_000 : null,
      updated_at: '2026-12-27T00:00:00Z',
    })
    applyProgress(progress('first-paused', 'paused'))
    const pausedHead = deadlineHead('first-paused')!
    expect(pausedHead.text).toBe('Paused while you choose. 0:30 left.')
    offerDeadlineSpoken('first-paused', { ...paused, time: '0:30', remainingMs: 30_000 })
    expect(deadlineHead('first-paused')?.id).toBe(pausedHead.id)
    forgetProgress('first-paused')

    applyProgress(progress('first-held', 'held'))
    const heldHead = deadlineHead('first-held')!
    expect(heldHead.text).toBe('Koko waits for your answer.')
    offerDeadlineSpoken('first-held', held)
    expect(deadlineHead('first-held')?.id).toBe(heldHead.id)
    forgetProgress('first-held')
  })

  test('identical approval ids are one shared deadline, different approvals stay apart', () => {
    offerDeadlineSpoken('a', running)
    offerDeadlineSpoken('b', paused)
    expect(deadlineHead('a')?.text).toContain('Going with')
    expect(deadlineHead('b')?.text).toContain('Paused')
  })
})
