import { expect, test } from 'bun:test'
import { installRuntimeSafetyNet } from './errors.ts'

const shown: { title: string; description?: string }[] = []
const notify = (title: string, description: string) => { shown.push({ title, description }) }

test('a throw from a timer or promise becomes a logged error toast, and GPUIX does not install its window-wide screen', () => {
  const before = { exception: process.listenerCount('uncaughtException'), rejection: process.listenerCount('unhandledRejection') }
  const logged: unknown[][] = []
  const error = console.error
  console.error = (...args: unknown[]) => { logged.push(args) }
  try {
    installRuntimeSafetyNet(notify)
    // @gpuix/react's `installRuntimeErrorHandlers` returns early when this key is set.
    expect(Reflect.get(globalThis, '__gpuixRuntimeErrorHandlers')).toBeTruthy()
    installRuntimeSafetyNet(notify)
    expect(process.listenerCount('uncaughtException')).toBe(before.exception + 1)
    const handlers = Reflect.get(globalThis, '__gpuixRuntimeErrorHandlers') as { uncaughtException(e: unknown): void; unhandledRejection(e: unknown): void }
    handlers.uncaughtException(new Error('Selection must use ordered UTF-16 character boundaries'))
    handlers.unhandledRejection(new Error('second, within the toast interval'))
    expect(shown).toEqual([{ title: 'Something went wrong', description: 'Koko kept running. If this repeats, restart the app.' }])
    // The message is for the log, not the toast.
    expect(String(logged[0]![1])).toContain('Selection must use ordered UTF-16 character boundaries')
    expect(logged.length).toBe(2)
    expect(String(logged[1]![1])).toContain('second, within the toast interval')
  } finally {
    console.error = error
    const handlers = Reflect.get(globalThis, '__gpuixRuntimeErrorHandlers') as { uncaughtException(e: unknown): void; unhandledRejection(e: unknown): void }
    process.off('uncaughtException', handlers.uncaughtException)
    process.off('unhandledRejection', handlers.unhandledRejection)
    Reflect.deleteProperty(globalThis, '__gpuixRuntimeErrorHandlers')
    Reflect.deleteProperty(globalThis, '__gpuixNativeErrorHandler')
  }
})

test('a call on a machine that is not connected is logged, not shown as something going wrong', async () => {
  const { OfflineError } = await import('../../../../packages/koko-client/src/machines.ts')
  const seen: string[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => { seen.push(String(args[1])) }
  try {
    installRuntimeSafetyNet(notify)
    const handlers = Reflect.get(globalThis, '__gpuixRuntimeErrorHandlers') as { uncaughtException(e: unknown): void; unhandledRejection(e: unknown): void }
    const before = shown.length
    handlers.unhandledRejection(new OfflineError('pc-1', true))
    expect(shown.length).toBe(before)
    expect(seen).toEqual(['This machine is offline'])
  } finally {
    console.warn = warn
    const handlers = Reflect.get(globalThis, '__gpuixRuntimeErrorHandlers') as { uncaughtException(e: unknown): void; unhandledRejection(e: unknown): void }
    process.off('uncaughtException', handlers.uncaughtException)
    process.off('unhandledRejection', handlers.unhandledRejection)
    Reflect.deleteProperty(globalThis, '__gpuixRuntimeErrorHandlers')
    Reflect.deleteProperty(globalThis, '__gpuixNativeErrorHandler')
  }
})

test('an error from native event dispatch is logged and handled, not left to GPUIX\'s window-wide screen', () => {
  const key = '__gpuixNativeErrorHandler'
  const logged: string[] = []
  const error = console.error
  console.error = (...args: unknown[]) => { logged.push(String(args[1])) }
  try {
    installRuntimeSafetyNet(notify, () => {})
    expect(typeof Reflect.get(globalThis, key)).toBe('function')
    // What the patched @gpuix/react does for a throw with no component stack (native dispatch, the frame loop).
    expect((Reflect.get(globalThis, key) as (e: unknown) => boolean)(new Error('Timed out after 2 seconds waiting for the GPUI list scroll query'))).toBe(true)
    expect(logged[0]).toContain('Timed out after 2 seconds waiting for the GPUI list scroll query')
  } finally {
    console.error = error
    const handlers = Reflect.get(globalThis, '__gpuixRuntimeErrorHandlers') as { uncaughtException(e: unknown): void; unhandledRejection(e: unknown): void }
    process.off('uncaughtException', handlers.uncaughtException)
    process.off('unhandledRejection', handlers.unhandledRejection)
    Reflect.deleteProperty(globalThis, '__gpuixRuntimeErrorHandlers')
    Reflect.deleteProperty(globalThis, key)
  }
})

test('the installed @gpuix/react offers native errors to that handler before showing its screen', async () => {
  const source = await Bun.file(new URL('../../node_modules/@gpuix/react/dist/reconciler/renderer.js', import.meta.url)).text()
  expect(source).toContain('__gpuixNativeErrorHandler')
})
