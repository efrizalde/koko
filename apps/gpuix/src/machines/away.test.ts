import { expect, test } from 'bun:test'
import { OfflineError } from '../../../../packages/koko-client/src/machineClient.ts'
import { UnknownMachineError, type MachineConnectionStatus } from '../../../../packages/koko-client/src/machines.ts'
import { awaySentence, machineLive, offlineSentence, onMachineLive, orNullWhenAway, type LivenessSource } from './away.ts'

test('an away machine reads as no client; any other failure still throws', () => {
  expect(orNullWhenAway(() => { throw new OfflineError('sm', false) })).toBeNull()
  expect(orNullWhenAway(() => { throw new UnknownMachineError('gone') })).toBeNull()
  expect(orNullWhenAway(() => 'client')).toBe('client')
  expect(() => orNullWhenAway(() => { throw new TypeError('bug') })).toThrow('bug')
})

test('an away action names its machine; anything else is left to the caller', () => {
  expect(offlineSentence('SatyaMas')).toBe('SatyaMas is offline. Try again when it reconnects.')
  expect(offlineSentence()).toBe('This machine is offline. Try again when it reconnects.')
  // The name the surface passes wins; a named error keeps its name; an unnamed one still reads plainly.
  expect(awaySentence(new OfflineError('sm', false), 'SatyaMas')).toBe('SatyaMas is offline. Try again when it reconnects.')
  expect(awaySentence(new OfflineError('sm', false, 'SatyaMas is offline. Try again when it reconnects.'))).toBe('SatyaMas is offline. Try again when it reconnects.')
  expect(awaySentence(new OfflineError('sm', false))).toBe('This machine is offline. Try again when it reconnects.')
  expect(awaySentence(new UnknownMachineError('gone'))).toBe('That machine is no longer in your list.')
  expect(awaySentence(new TypeError('bug'))).toBeNull()
  expect(awaySentence('nope')).toBeNull()
})

function fakeHub(status: MachineConnectionStatus) {
  const listeners = new Set<() => void>()
  const hub = {
    status,
    set: { connection: (id: string) => (id === 'sm' ? { status: hub.status } : undefined) },
    onMachinesChanged(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    flip(next: MachineConnectionStatus) { hub.status = next; for (const listener of [...listeners]) listener() },
    listeners,
  }
  return hub satisfies LivenessSource & object
}

test('a machine is waited for until it is live, then the wait ends', async () => {
  const hub = fakeHub('offline')
  expect(machineLive('sm', hub)).toBe(false)
  expect(machineLive(undefined, hub)).toBe(true)
  expect(machineLive('unknown', hub)).toBe(false)
  let calls = 0
  onMachineLive('sm', () => calls++, { source: hub })
  hub.flip('paused')
  expect(calls).toBe(0)
  hub.flip('online')
  hub.flip('online')
  expect(calls).toBe(1)
  expect(hub.listeners.size).toBe(0)

  // Already live: the next tick, unless the caller waits for a change.
  const ready = await new Promise<number>((resolve) => { onMachineLive('sm', () => resolve(1), { source: hub }) })
  expect(ready).toBe(1)
  let waited = 0
  const stop = onMachineLive('sm', () => waited++, { source: hub, waitForChange: true })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(waited).toBe(0)
  stop()
  hub.flip('online')
  expect(waited).toBe(0)
})
