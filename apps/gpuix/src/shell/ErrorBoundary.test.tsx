import { expect, spyOn, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
import { useEffect, useRef } from 'react'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import { OfflineError } from '../../../../packages/koko-client/src/machineClient.ts'
import { ThemeProvider } from '../ui.tsx'
import { observeElementBounds } from '../native/layout.ts'

function harness() {
  const custom = new Map<number, Record<string, unknown>>()
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, key, value] of JSON.parse(json)) {
        if (op === 'createElement') custom.set(id, {})
        if (op === 'setCustomProp') custom.get(id)![key] = value
        if (op === 'removeElement') custom.delete(id)
      }
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver() { throw Error('Element is not mounted') }, removeLayoutObserver() {},
  }
  return { renderer, root: createRoot(renderer), custom }
}
const until = async (ready: () => boolean) => {
  const end = Date.now() + 2000
  while (!ready()) { if (Date.now() > end) throw Error('boundary did not settle'); await new Promise(resolve => setTimeout(resolve, 1)) }
}

test('a transient failure remounts the surface automatically', async () => {
  const h = harness()
  let failed = false
  function Child() { useEffect(() => { if (!failed) { failed = true; throw Error('transient') } }, []); return <div testId="recovered" /> }
  flushSync(() => h.root.render(<ThemeProvider><ErrorBoundary><Child /></ErrorBoundary></ThemeProvider>))
  await until(() => [...h.custom.values()].some(p => p.testId === 'recovered'))
  expect(failed).toBe(true)
  h.root.unmount()
})

test('a persistent effect failure retries twice and then stops rendering', async () => {
  const h = harness()
  let mounts = 0
  function Broken() { useEffect(() => { mounts++; throw Error('persistent') }, []); return <div /> }
  flushSync(() => h.root.render(<ThemeProvider><ErrorBoundary><Broken /></ErrorBoundary></ThemeProvider>))
  await until(() => [...h.custom.values()].some(p => p.testId === 'error-fallback'))
  expect(mounts).toBe(3)
  await new Promise(resolve => setImmediate(resolve))
  expect(mounts).toBe(3)
  expect([...h.custom.values()].some(p => p.testId === 'error-fallback')).toBe(true)
  const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000)
  try {
    flushSync(() => h.root.render(<ThemeProvider><ErrorBoundary><Broken /></ErrorBoundary></ThemeProvider>))
    expect([...h.custom.values()].some(p => p.testId === 'error-fallback')).toBe(true)
  } finally { clock.mockRestore() }
  h.root.unmount()
})

test('a transcript host lost between render and effect stays unpainted without a boundary failure', async () => {
  const h = harness()
  let observations = 0
  function Row() {
    const host = useRef<{ id: number } | null>(null)
    useEffect(() => observeElementBounds(h.renderer, host.current!, e => { expect(e.rect).toBeNull(); observations++ }), [])
    return <div ref={node => { host.current = node }} testId="transcript-row" />
  }
  flushSync(() => h.root.render(<ThemeProvider><ErrorBoundary label="transcript"><Row /></ErrorBoundary></ThemeProvider>))
  await until(() => observations > 0)
  expect(observations).toBe(1)
  expect([...h.custom.values()].some(p => p.testId === 'error-fallback')).toBe(false)
  h.root.unmount()
})

// A thread's machine dropping offline is not a crash. The surface waits without the card and comes back by itself.
test('a machine that is away shows no card, and the surface remounts once it is live again', async () => {
  const h = harness()
  const waits: { machineId: string | undefined; onLive: () => void }[] = []
  const watch = ErrorBoundary.watchMachine, delay = ErrorBoundary.offlineLineDelayMs
  ErrorBoundary.watchMachine = (machineId, onLive) => { waits.push({ machineId, onLive }); return () => {} }
  ErrorBoundary.offlineLineDelayMs = 0
  let live = false, mounts = 0
  function Composer() {
    useEffect(() => { mounts++; if (!live) throw new OfflineError('sm', false, 'SatyaMas is offline. Try again when it reconnects.') }, [])
    return <div testId="composer" />
  }
  const shows = (id: string) => [...h.custom.values()].some(p => p.testId === id)
  try {
    flushSync(() => h.root.render(<ThemeProvider><ErrorBoundary label="the composer" compact><Composer /></ErrorBoundary></ThemeProvider>))
    await until(() => shows('error-offline-problem'))
    expect(shows('error-fallback')).toBe(false)
    expect(waits.map(w => w.machineId)).toEqual(['sm'])
    // Each failed remount waits again; none of them ends on the "Something went wrong" card.
    waits.pop()!.onLive()
    await until(() => waits.length === 1)
    waits.pop()!.onLive()
    await until(() => waits.length === 1)
    expect(shows('error-fallback')).toBe(false)
    live = true
    waits.pop()!.onLive()
    await until(() => mounts === 4)
    await new Promise(resolve => setImmediate(resolve))
    expect(shows('composer')).toBe(true)
    expect(waits).toHaveLength(0)
  } finally {
    ErrorBoundary.watchMachine = watch
    ErrorBoundary.offlineLineDelayMs = delay
    h.root.unmount()
  }
})
