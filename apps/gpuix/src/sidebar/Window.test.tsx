import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { useEffect, useState } from 'react'
import type { PublicInstance } from '@gpuix/react'
import { NO_STICKY_HEADER, SidebarWindow, stickyHeaderAt, useSidebarRowLease, type SidebarWindowEntry, type StickyHeaderState } from './Window.tsx'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

test('sidebar bounds follow jumps with bounded bodies, sparse slots and overlay/editor leases', async () => {
  let anchor = [0, 0, 700], token = 0
  const observers = new Map<number, (error: null, event: unknown) => void>()
  const hosts = new Set<number>(), children = new Map<number, Set<number>>(), parents = new Map<number, number>()
  const mounted = new Set<number>(), open = new Map<number, (value: boolean) => void>(), firstMounts = new Map<number, boolean>()
  const renderer = {
    applyBatch(json: string) {
      const destroyed: number[] = []
      const drop = (id: number) => { for (const child of children.get(id) ?? []) drop(child); children.delete(id); hosts.delete(id); destroyed.push(id) }
      for (const [op, id, value] of JSON.parse(json)) {
        if (op === 'createElement') hosts.add(id)
        if (op === 'destroyElement') drop(id)
        if (op === 'appendChild' || op === 'insertBefore') { children.get(parents.get(value)!)?.delete(value); parents.set(value, id); if (!children.has(id)) children.set(id, new Set()); children.get(id)!.add(value) }
      }
      return destroyed
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {}, getListScrollTop() { return anchor },
    addLayoutObserver(_target: unknown, callback: (error: null, event: unknown) => void) { observers.set(++token, callback); return token },
    removeLayoutObserver(id: number) { observers.delete(id) }, isLayoutObserverActive(id: number) { return observers.has(id) },
  }
  function Body({ index, first }: { index: number; first: boolean }) {
    const [held, setHeld] = useState(false)
    useSidebarRowLease(held)
    useEffect(() => { mounted.add(index); open.set(index, setHeld); firstMounts.set(index, first); return () => { mounted.delete(index); open.delete(index) } }, [index, first])
    return <text>{`Body ${index}`}</text>
  }
  let entries: SidebarWindowEntry[] = Array.from({ length: 3000 }, (_, index) => ({ key: String(index), height: index % 16 === 0 ? 40 : 30, render: (first: boolean) => <Body index={index} first={first} /> }))
  entries[1000]!.key = entries[1000]!.headerKey = entries[1001]!.headerKey = 'Atlas'
  entries[1000]!.height = 40
  entries[1002]!.key = entries[1002]!.headerKey = entries[1003]!.headerKey = 'activity:working'
  entries[1002]!.height = 40
  const headings: (string | null)[] = []
  const onSticky = (sticky: StickyHeaderState) => { headings.push(sticky.key) }
  function List() {
    const [list, setList] = useState<PublicInstance | null>(null)
    return <SidebarWindow entries={entries} list={list} box={null} setList={setList} onSticky={onSticky} />
  }
  const root = createRoot(renderer)
  const settle = async () => { await Bun.sleep(1); flushSync(() => {}); await Bun.sleep(1) }
  const move = async (index: number, frame: number) => {
    anchor = [index, 12, 700]
    const callback = [...observers.values()][0]!
    expect(callback).toBeDefined()
    flushSync(() => callback(null, { elementId: 1, rect: null, frame, scrollTop: [anchor[0], anchor[1]] }))
    await settle()
  }
  try {
    flushSync(() => root.render(<List />)); await settle()
    expect(mounted.size).toBeLessThan(90); expect(firstMounts.get(0)).toBe(true)
    expect(hosts.size).toBeLessThan(220); expect(observers.size).toBe(1)
    // Completion/disclosure owners mount outside the viewport until their
    // lifecycle removes the entry; normal rows remain bounded.
    entries = entries.map((entry,index) => index === 2500 ? {...entry,pinned:true} : entry)
    flushSync(() => root.render(<List />)); await settle()
    expect(mounted.has(2500)).toBe(true)
    entries = entries.map((entry,index) => index === 2500 ? {...entry,pinned:false} : entry)
    flushSync(() => root.render(<List />)); await settle()
    expect(mounted.has(2500)).toBe(false)
    flushSync(() => open.get(0)!(true)); await settle()
    await move(1000, 10)
    expect(mounted.has(1000)).toBe(true); expect(mounted.has(0)).toBe(true)
    // The header is still in view. Scrolling one row inside the mounted
    // buffer must pin its name even though the virtual window doesn't move.
    expect(headings).toEqual([])
    await move(1001, 11)
    expect(headings).toEqual(['Atlas'])
    flushSync(() => open.get(0)!(false)); await settle()
    expect(mounted.has(0)).toBe(false)
    // Cached replay can deliver older frame numbers after newer ones.
    await move(1500, 9); expect(mounted.has(1000)).toBe(true); expect(mounted.has(1500)).toBe(false)
    expect(headings).toEqual(['Atlas'])
    await move(1002, 12)
    expect(headings).toEqual(['Atlas', null])
    await move(1003, 13)
    expect(headings.at(-1)).toBe('activity:working')
    await move(1002, 14)
    expect(headings.at(-1)).toBeNull()
    await move(2000, 15); expect(mounted.has(2000)).toBe(true); expect(mounted.has(1000)).toBe(false)
    await move(0, 16); expect(mounted.has(0)).toBe(true); expect(firstMounts.get(0)).toBe(false)
    expect(mounted.size).toBeLessThan(140); expect(observers.size).toBeLessThan(140)
    expect(hosts.size).toBeLessThan(300)
  } finally { root.unmount() }
  expect(observers.size).toBe(0); expect(mounted.size).toBe(0); expect(hosts.size).toBe(0)
})

test('stickyHeaderAt pins open headers and pushes out across section boundaries', () => {
  const entry = (key: string, height: number | null, headerKey?: string): SidebarWindowEntry => ({
    key,
    height,
    headerKey,
    render: () => null,
  })
  const entries: SidebarWindowEntry[] = [
    entry('p1', 28, 'p1'),
    entry('p1:empty', 36, 'p1'),
    entry('p2', 40, 'p2'),
    entry('p2:t1', 30, 'p2'),
    entry('p2:var', null, 'p2'),
    entry('p2:t2', 34, 'p2'),
    entry('p3', 40),
    entry('__recents', 40),
  ]

  // Leading project header (height 28): sticks once it scrolls past y = 0.
  expect(stickyHeaderAt(entries, [0, 0])).toEqual(NO_STICKY_HEADER)
  expect(stickyHeaderAt(entries, [0, 1])).toEqual({ key: 'p1', clip: 28 })

  // Last body row of p1 (height 36): stays full height until < 28px remain, then pushes out.
  expect(stickyHeaderAt(entries, [1, 8])).toEqual({ key: 'p1', clip: 28 })
  expect(stickyHeaderAt(entries, [1, 22])).toEqual({ key: 'p1', clip: 14 })
  expect(stickyHeaderAt(entries, [1, 36])).toEqual(NO_STICKY_HEADER)

  // Non-first project header (height 40, 12px top gap): sticks only after the 12px gap scrolls away.
  expect(stickyHeaderAt(entries, [2, 0])).toEqual(NO_STICKY_HEADER)
  expect(stickyHeaderAt(entries, [2, 12])).toEqual(NO_STICKY_HEADER)
  expect(stickyHeaderAt(entries, [2, 13])).toEqual({ key: 'p2', clip: 28 })

  // Body row followed by another row in the same section keeps full clip.
  expect(stickyHeaderAt(entries, [3, 15])).toEqual({ key: 'p2', clip: 28 })

  // Variable-height row followed by another row in the same section keeps full clip.
  expect(stickyHeaderAt(entries, [4, 12])).toEqual({ key: 'p2', clip: 28 })

  // Collapsed project and Recents never stick.
  expect(stickyHeaderAt(entries, [6, 20])).toEqual(NO_STICKY_HEADER)
  expect(stickyHeaderAt(entries, [7, 20])).toEqual(NO_STICKY_HEADER)
})

// A list shorter than its mounted buffer never moves the virtual window, yet what is on screen still changes: the
// below-the-fold pill has to hear about it.
test('sidebar reports the rows in view while a fully mounted list scrolls', async () => {
  let top = [0, 0], token = 0, id = 0
  const observers = new Map<number, (error: null, event: unknown) => void>()
  const renderer = {
    applyBatch() { return [] },
    setWindowKeyEvents() {}, setWindowSelectionChange() {}, getListScrollTop() { return top },
    addLayoutObserver(_target: unknown, callback: (error: null, event: unknown) => void) { observers.set(++token, callback); return token },
    removeLayoutObserver(key: number) { observers.delete(key) }, isLayoutObserverActive(key: number) { return observers.has(key) },
  }
  const entries: SidebarWindowEntry[] = Array.from({ length: 40 }, (_, index) => ({ key: String(index), height: 30, render: () => <text>{index}</text> }))
  let seen: readonly string[] = []
  const onVisible = (keys: readonly string[]) => { seen = keys }
  function List() {
    const [list, setList] = useState<PublicInstance | null>(null)
    return <SidebarWindow entries={entries} list={list} box={null} setList={setList} onVisible={onVisible} />
  }
  const root = createRoot(renderer)
  const settle = async () => { await Bun.sleep(1); flushSync(() => {}); await Bun.sleep(1) }
  const scroll = async (index: number, offset: number) => {
    top = [index, offset]
    flushSync(() => [...observers.values()][0]!(null, { elementId: ++id, rect: null, frame: ++id, scrollTop: [index, offset] }))
    await settle()
  }
  try {
    flushSync(() => root.render(<List />)); await settle()
    // The observer's first report, sent after paint. 820 px of 30 px rows: row 26 shows more than half, row 27 does not.
    await scroll(0, 0)
    expect(seen.at(-1)).toBe('26')
    await scroll(3, 0)
    expect([seen[0], seen.at(-1)]).toEqual(['3', '29'])
    await scroll(12, 20)
    expect(seen.at(-1)).toBe('39')
  } finally { root.unmount() }
})
