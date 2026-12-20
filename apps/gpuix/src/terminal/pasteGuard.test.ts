import { expect, test } from 'bun:test'
import { createPasteGuard } from './pasteGuard.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('a paste that resolves while focused delivers, and its error shows', async () => {
  const guard = createPasteGuard()
  const sent: string[] = []
  const errors: unknown[] = []
  await guard.run(() => Promise.resolve('ls\r'), (text) => sent.push(text), (e) => errors.push(e))
  const down = new Error('clipboard down')
  await guard.run(() => Promise.reject(down), (text) => sent.push(text), (e) => errors.push(e))
  expect(sent).toEqual(['ls\r'])
  expect(errors).toEqual([down])
})

test('blur before the clipboard resolves drops the paste, refocus does not revive it', async () => {
  const guard = createPasteGuard()
  const sent: string[] = []
  const read = deferred<string>()
  const paste = guard.run(() => read.promise, (text) => sent.push(text))
  guard.invalidate() // blur
  // Refocus is not an event the guard hears: nothing re-arms the pending paste.
  read.resolve('rm -rf /\r')
  await paste
  expect(sent).toEqual([])
  // Pasting again after refocus reads fresh and delivers.
  await guard.run(() => Promise.resolve('ls\r'), (text) => sent.push(text))
  expect(sent).toEqual(['ls\r'])
})

test('hide then show before the clipboard resolves drops the paste and its error', async () => {
  const guard = createPasteGuard()
  const sent: string[] = []
  const errors: unknown[] = []
  const read = deferred<string>()
  let staleDuringRead: (() => boolean) | undefined
  const paste = guard.run((stale) => { staleDuringRead = stale; return read.promise }, (text) => sent.push(text), (e) => errors.push(e))
  expect(staleDuringRead?.()).toBe(false)
  guard.invalidate() // window hides
  expect(staleDuringRead?.()).toBe(true)
  // The window shows again before the read resolves: still dropped, silently.
  read.resolve('stale text')
  await paste
  expect(sent).toEqual([])
  expect(errors).toEqual([])

  const failing = deferred<string>()
  const pasteFrom = guard.run(() => failing.promise, (text) => sent.push(text), (e) => errors.push(e))
  guard.invalidate() // hide again, then show, then the read fails
  failing.reject(new Error('clipboard down'))
  await pasteFrom
  expect(sent).toEqual([])
  expect(errors).toEqual([])
})

test('unmount invalidation drops a pending paste the same way', async () => {
  const guard = createPasteGuard()
  const sent: string[] = []
  const read = deferred<string>()
  const paste = guard.run(() => read.promise, (text) => sent.push(text))
  guard.invalidate() // unmount cleanup
  read.resolve('late text')
  await paste
  expect(sent).toEqual([])
})
