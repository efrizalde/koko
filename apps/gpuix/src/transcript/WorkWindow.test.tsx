import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import wasmPath from '../../blood/viewport/viewport.wasm' with { type: 'file' }
import { pageStateFallback } from './workPageState.ts'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { useLayoutEffect } from 'react'
import { PaneProvider } from '../state.ts'
import { closeFind, getFind, openFind, selectFind } from '../find/store.ts'
import { WorkWindow, WorkViewport } from './WorkWindow.tsx'
import { hasWindowSelection, noteWindowSelectionChange } from './quoteSelection.ts'
import { createBoundedMemo, streamWordCount } from './streamPerf.ts'
import { searchModels } from '../../../../packages/koko-client/src/models.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

test('a long run mounts a bounded slice, reaches the final partial page and disposes its observers', () => {
  const observers = new Map<number, (error: null, event: unknown) => void>()
  const mounted = new Set<number>()
  let selection = ''
  function Row({ index }: { index: number }) {
    useLayoutEffect(() => {
      mounted.add(index)
      return () => { mounted.delete(index) }
    }, [index])
    return null
  }
  const root = createRoot({
    applyBatch() { return [] }, setWindowKeyEvents() {}, setWindowSelectionChange() {},
    getSelectedText() { return selection },
    addLayoutObserver(id: number, callback: (error: null, event: unknown) => void) {
      observers.set(id, callback)
      return id
    },
    removeLayoutObserver(id: number) { observers.delete(id) },
  })
  try {
    flushSync(() => root.render(<PaneProvider id="window-test"><WorkViewport.Provider value={{ top: 60, bottom: 880 }}>
      <WorkWindow count={1003} pageSize={10} rowKey={String} matches={(i, seq) => i === seq} estimate={() => 26}>
        {index => <Row key={index} index={index} />}
      </WorkWindow>
    </WorkViewport.Provider></PaneProvider>))
    expect(mounted.size).toBe(20)
    expect(observers.size).toBe(101)
    flushSync(() => {
      openFind('window-test', 'thread')
      const session = getFind('window-test')!
      session.query = session.searched = 'saved'
      session.hits = [{ seq: 554, part: 'tool_output', item_id: 'test', offset: 0, length: 5, snippet: 'saved' }]
      selectFind('window-test', 0)
    })
    expect(mounted.has(554)).toBe(true)
    expect(mounted.size).toBe(30)
    flushSync(() => closeFind('window-test'))
    expect(mounted.has(554)).toBe(false)
    const scroll = (offset: number) => flushSync(() => {
      let y = 60 - offset
      for (const callback of observers.values()) {
        callback(null, { rect: { y, height: 260 }, clippedRect: null })
        y += 260
      }
    })
    scroll(0)
    const previous = hasWindowSelection()
    try {
      selection = 'selected text'
      noteWindowSelectionChange(true)
      scroll(1500)
      expect(mounted.has(0)).toBe(true)
      expect(mounted.has(110)).toBe(true)
    } finally {
      selection = ''
      noteWindowSelectionChange(previous)
    }
    scroll(1550)
    expect(mounted.has(0)).toBe(true)
    // Page 12 enters below. Page 3 is 660 px away, still inside
    // the short reversal buffer of 615 + 96 px.
    scroll(1700)
    expect(mounted.has(120)).toBe(true)
    expect(mounted.has(0)).toBe(false)
    expect(mounted.has(20)).toBe(false)
    expect(mounted.has(30)).toBe(true)
    // Page 14 starts 2,820 px below the viewport. A reversal just after
    // prefetch must keep it warm. Once seen, it leaves at three screens.
    scroll(2260)
    expect(mounted.has(140)).toBe(true)
    scroll(0)
    expect(mounted.has(140)).toBe(true)
    scroll(3000)
    scroll(0)
    expect(mounted.has(140)).toBe(false)
    scroll(1700)
    scroll(3000)
    // Page 0 travelled farther than three screens after release. Its
    // return now waits for the 102.5 px lead, instead of the initial 615.
    scroll(590)
    expect(mounted.has(0)).toBe(false)
    scroll(363)
    expect(mounted.has(0)).toBe(false)
    scroll(362.5)
    expect(mounted.has(0)).toBe(true)
    scroll(0)
    expect(mounted.has(140)).toBe(false)
    scroll(26000)
    expect(mounted.has(1002)).toBe(true)
    expect(mounted.has(0)).toBe(false)
    // Returning from the end retires a trailing page below the viewport.
    scroll(23900)
    expect(mounted.has(1002)).toBe(true)
    scroll(23600)
    expect(mounted.has(880)).toBe(true)
    expect(mounted.has(1002)).toBe(false)
    scroll(0)
    expect(mounted.has(0)).toBe(true)
    expect(mounted.has(1002)).toBe(false)
  } finally { root.unmount(); closeFind('window-test') }
  expect(observers.size).toBe(0)
})

test('Blood and the fallback agree at both viewport edges and every retention boundary', () => {
  const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasmPath)))
  const page = wasm.exports.koko_work_page as typeof pageStateFallback
  // Short panes keep a full 100 px step. A jump straight into the
  // viewport bypasses prefetch, even if the page was released far away.
  expect(page(461, 260, 0, 360, -2, 1)).toBe(-2)
  expect(page(460, 260, 0, 360, -2, 1)).toBe(1)
  expect(page(300, 260, 0, 360, -2, 1)).toBe(2)
  expect(page(461, 260, 0, 360, 0, 1)).toBe(1)
  for (const viewport of [0, 360, 799, 800, 820.5, 1440]) {
    const top = 60
    const bottom = top + viewport
    const size = Math.max(viewport, 480)
    const lead = Math.max(100, size / 8)
    for (const state of [-2, -1, 0, 1, 2, 3, 4]) {
      for (const boundary of [0, lead, lead + 96, 0.75 * size, 0.75 * size + 96, 3 * size, 3.75 * size]) {
        for (const offset of [-0.25, 0, 0.25]) {
          const gap = boundary + offset
          for (const y of [top - gap - 260, bottom + gap]) {
            for (const compact of [0, 1]) {
              expect(page(y, 260, top, bottom, state, compact)).toBe(pageStateFallback(y, 260, top, bottom, state, compact))
            }
          }
        }
      }
    }
  }
})

test('word fades track split words, Unicode whitespace, replacement and shrink', () => {
  let previous: { text: string; count: number } | null = null
  for (const text of ['', 'one', 'one', 'oneTwo', 'oneTwo\u00a0', 'oneTwo\u00a0three\nfour', 'a b', 'a c d', '']) {
    const count = streamWordCount(text, previous)
    expect(count).toBe(text.match(/\S+/g)?.length ?? 0)
    previous = { text, count }
  }
})

test('stream cache limits retained text and recomputes changed chunks', () => {
  let calls = 0
  const memo = createBoundedMemo((text: string) => (++calls, text.toUpperCase()), { limit: 2, maxWeight: 5, weigh: key => String(key).length })
  for (const text of ['ab', 'ab', 'abc', 'abcd', 'ab', '123456', '123456']) expect(memo(text)).toBe(text.toUpperCase())
  expect(calls).toBe(6)
  expect(memo.size).toBe(1)
})

test('model search matches client ranking after a provider catalog update', () => {
  const models = [{ id: 'a', display_name: 'Écho-4' }, { id: 'echo', display_name: 'Echo 5' }]
  expect(searchModels(models, 'echo')).toEqual([models[1]!, models[0]!])
  models[0]!.display_name = 'Beta'
  expect(searchModels(models, 'beta')).toEqual([models[0]!])
})
