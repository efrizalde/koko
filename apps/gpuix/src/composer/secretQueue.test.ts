import { expect, test } from 'bun:test'
import {
  beginHeldSecretStore,
  createSecretStoreRegistry,
  relocateHeldSecretQueue,
  secretStoreWorkspaceKey,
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

test('switching away and back during a store cannot start a second store', () => {
  const registry = createSecretStoreRegistry()
  const workspaceKey = secretStoreWorkspaceKey({ thread_id: 'thread-a', machine_id: 'machine-a' })!
  expect(secretStoreWorkspaceKey({ project_id: 'project-a' })).toBe(JSON.stringify(['local', 'project', 'project-a']))
  expect(secretStoreWorkspaceKey(null)).toBeNull()
  // Thread and project ids repeat across machines: the same id on another
  // machine is another workspace, never the pending store's blocker.
  expect(secretStoreWorkspaceKey({ thread_id: 'thread-a' })).not.toBe(workspaceKey)
  expect(secretStoreWorkspaceKey({ thread_id: 'thread-a', machine_id: 'machine-b' })).not.toBe(workspaceKey)
  expect(secretStoreWorkspaceKey({ project_id: 'project-a', machine_id: 'machine-a' }))
    .not.toBe(secretStoreWorkspaceKey({ project_id: 'project-a', machine_id: 'machine-b' }))

  // Thread A starts storing, then its composer unmounts on a switch away.
  const unmountA = registry.mount(workspaceKey, 'composer-a')
  const first = registry.begin({ workspaceKey, secretId: 1, ownerId: 'composer-a', name: 'FIRST_KEY', file: '.env.local' })
  expect(first).not.toBeNull()
  expect(registry.ownerMounted(first)).toBe(true)
  unmountA()
  expect(registry.ownerMounted(first)).toBe(false)

  // Back on thread A before it settles: a fresh composer, whose held-secret
  // ids restart at 1, sees the same pending store and cannot begin another.
  const unmountBack = registry.mount(workspaceKey, 'composer-a-again')
  expect(registry.current(workspaceKey)).toEqual(first)
  expect(registry.begin({ workspaceKey, secretId: 1, ownerId: 'composer-a-again', name: 'SECOND_KEY', file: '.env' })).toBeNull()
  // The same thread id on another machine is unaffected, and a stale token settles nothing.
  const otherKey = secretStoreWorkspaceKey({ thread_id: 'thread-a', machine_id: 'machine-b' })!
  const other = registry.begin({ workspaceKey: otherKey, secretId: 1, ownerId: 'composer-b', name: 'OTHER_KEY', file: '.env' })
  expect(other).not.toBeNull()
  expect(registry.settle('secret-store-stale')).toBeNull()
  expect(registry.current(workspaceKey)).toEqual(first)

  // The first completion settles only its own token. Its owner is gone, so
  // the caller lands it on a toast instead of the unmounted form.
  expect(registry.settle(first!.token)).toEqual(first)
  expect(registry.current(workspaceKey)).toBeNull()
  expect(registry.current(otherKey)).toEqual(other)
  unmountBack()

  // Only after that settle can the returned composer store again.
  const retry = registry.begin({ workspaceKey, secretId: 1, ownerId: 'composer-a-again', name: 'SECOND_KEY', file: '.env' })
  expect(retry?.token).not.toBe(first!.token)
})

test('two panes claim one pending announcer, transferring when the owner leaves', () => {
  const registry = createSecretStoreRegistry()
  const workspaceKey = secretStoreWorkspaceKey({ project_id: 'project-a', machine_id: 'machine-a' })!
  const unmountOwner = registry.mount(workspaceKey, 'composer-owner')
  const unmountB = registry.mount(workspaceKey, 'composer-b')
  const unmountC = registry.mount(workspaceKey, 'composer-c')
  const pending = registry.begin({ workspaceKey, secretId: 1, ownerId: 'composer-owner', name: 'FIRST_KEY', file: '.env.local' })!

  // The owner form speaks the storing line. The external pending lines in
  // the other panes stay visible but non-live.
  expect(registry.pendingSpeaker(pending, 'composer-owner')).toBe(true)
  expect(registry.pendingSpeaker(pending, 'composer-b')).toBe(false)
  expect(registry.pendingSpeaker(pending, 'composer-c')).toBe(false)

  // Owner leaves beside two panes: exactly one external line claims speech.
  unmountOwner()
  expect(registry.pendingSpeaker(pending, 'composer-b')).toBe(true)
  expect(registry.pendingSpeaker(pending, 'composer-c')).toBe(false)

  // That pane leaves too: the claim transfers, never duplicates.
  unmountB()
  expect(registry.pendingSpeaker(pending, 'composer-c')).toBe(true)
  unmountC()
  expect(registry.pendingSpeaker(pending, 'composer-c')).toBe(false)
})
