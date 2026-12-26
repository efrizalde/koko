import { expect, test } from 'bun:test'
import {
  beginHeldSecretStore,
  relocateHeldSecretQueue,
  settleHeldSecretStore,
  type HeldSecret,
} from './secretQueue.ts'

const held = (id: number, phase: HeldSecret['phase'] = 'detected'): HeldSecret => ({
  id,
  phase,
  match: { start: id * 10, end: id * 10 + 5, value: `value-${id}`, provider: 'a key', name: `KEY_${id}` },
})

test('deleting the first of two held keys during a store cannot advance the queue', () => {
  const first = held(1, 'name')
  const second = held(2)
  let queue = [first, second]
  let storingId = beginHeldSecretStore(queue, null, first.id)
  expect(storingId).toBe(first.id)

  // The editor deletes the first raw key. Its form stays mounted as the
  // pinned head, and the second key cannot open or start a concurrent store.
  queue = relocateHeldSecretQueue(queue, [null, second.match], storingId)
  expect(queue.map(entry => entry.id)).toEqual([1, 2])
  expect(beginHeldSecretStore(queue, storingId, second.id)).toBeNull()
  expect(beginHeldSecretStore(queue, storingId, first.id)).toBeNull()

  // A stale completion for the second key cannot remove or unlock the first.
  expect(settleHeldSecretStore(queue, storingId, second.id, true)).toEqual({
    queue,
    storingId: first.id,
    accepted: false,
  })

  // Failure leaves the first form mounted. Only then can it resolve and the
  // second key become the head through the normal queue path.
  const failed = settleHeldSecretStore(queue, storingId, first.id, false)
  expect(failed).toEqual({ queue, storingId: null, accepted: true })
  queue = relocateHeldSecretQueue(failed.queue, [null, second.match], failed.storingId)
  expect(queue.map(entry => entry.id)).toEqual([2])
})

test('a stored first key removed from the text still settles only its own head', () => {
  const first = held(1, 'name')
  const second = held(2)
  const storingId = beginHeldSecretStore([first, second], null, first.id)
  const queue = relocateHeldSecretQueue([first, second], [null, second.match], storingId)

  expect(settleHeldSecretStore(queue, storingId, first.id, true)).toEqual({
    queue: [second],
    storingId: null,
    accepted: true,
  })
})
