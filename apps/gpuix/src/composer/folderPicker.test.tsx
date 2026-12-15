// The Folders chip is a directory picker: Enter drills in without attaching,
// Use this folder attaches the folder being browsed, Escape cancels.
import { afterAll, expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { useState } from 'react'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

const listings: Record<string, { name: string; path: string; kind: string }[]> = {
  '': [
    { name: 'docs', path: 'docs', kind: 'directory' },
    { name: 'src', path: 'src', kind: 'directory' },
    { name: 'README.md', path: 'README.md', kind: 'file' },
  ],
  docs: [{ name: 'My Notes (draft)', path: 'docs/My Notes (draft)', kind: 'directory' }],
  'docs/My Notes (draft)': [],
}
const client = {
  status: 'open',
  call: async (method: string, params: any) => {
    if (method === 'files.list') return { entries: listings[params.path] ?? [] }
    if (method === 'files.search') return { files: [], folders: ['docs/My Notes (draft)'] }
    if (method === 'skills.list') return { skills: [] }
    return { threads: [], results: [] }
  },
}
const realState = { ...(await import('../state.ts')) }
mock.module('../state.ts', () => ({
  ...realState,
  localClient: () => client,
  projectClientOrNull: () => client,
  threadClientOrNull: () => client,
}))
const { useCompletion } = await import('./Completion.tsx')
const { ThemeProvider } = await import('../ui.tsx')
afterAll(() => mock.module('../state.ts', () => realState))

function harness() {
  const props = new Map<number, Record<string, any>>()
  const children = new Map<number, number[]>()
  const drop = (id: number) => { props.delete(id); for (const child of children.get(id) ?? []) drop(child); children.delete(id) }
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') { props.set(id, {}); children.set(id, []) }
        else if (op === 'setCustomProp' || op === 'setProp') props.get(id) && (props.get(id)![a] = b)
        else if (op === 'appendChild' || op === 'insertBefore') { for (const list of children.values()) { const at = list.indexOf(a); if (at >= 0) list.splice(at, 1) } children.get(id)?.push(a) }
        else if (op === 'removeChild') drop(a)
        else if (op === 'destroyElement' || op === 'removeElement') drop(id)
      }
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {}, registerFont() {},
    getWindowSize: () => ({ width: 1200, height: 800 }),
    addLayoutObserver() { return 1 }, removeLayoutObserver() {}, isLayoutObserverActive() { return false },
  }
  const root = createRoot(renderer)
  const has = (testId: string) => [...props.values()].some((p) => p.testId === testId)
  return { root, has, render: (node: React.ReactNode) => flushSync(() => root.render(<ThemeProvider>{node}</ThemeProvider>)) }
}

let api: { text: string; onKey: (key: string, shift: boolean) => boolean; buildParts: () => unknown[] } | null = null
function Probe({ initial }: { initial: string }) {
  const [text, setText] = useState(initial)
  const completion = useCompletion({ draftKey: `folder-probe:${initial}`, text, setText, projectId: 'project-one' as never, attachments: [], commands: [] })
  api = { text, onKey: completion.onKey, buildParts: completion.buildParts }
  return <div testId="probe">{completion.menu(600)}</div>
}
const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 10)); flushSync(() => {}) }
const key = async (name: string) => { flushSync(() => api!.onKey(name, false)); await settle() }

test('drilling attaches nothing; Use this folder attaches the browsed folder intact', async () => {
  const h = harness()
  h.render(<Probe initial="look in @folder:" />)
  await settle()
  // Rows: Use this folder, docs, src (the file is not a folder row).
  expect(h.has('completion-2')).toBe(true)
  expect(h.has('completion-3')).toBe(false)
  await key('down')
  await key('enter') // into docs: no attach, the trigger text stands
  expect(api!.text).toBe('look in @folder:')
  // Rows now: Use this folder, .., My Notes (draft).
  await key('down')
  await key('down')
  await key('enter') // into My Notes (draft)
  expect(api!.text).toBe('look in @folder:')
  await key('enter') // Use this folder (the highlight resets to the first row)
  expect(api!.text).toBe('look in @"My Notes (draft)" ')
  const parts = api!.buildParts() as { type: string; path?: string }[]
  expect(parts.find((p) => p.type === 'mention')?.path).toBe('koko://folder/docs%2FMy%20Notes%20(draft)')
  h.root.unmount()
})

test('escape cancels the picker without attaching', async () => {
  const h = harness()
  h.render(<Probe initial="look in @folder:" />)
  await settle()
  expect(api!.onKey('escape', false)).toBe(true)
  await settle()
  expect(api!.onKey('enter', false)).toBe(false)
  expect(api!.text).toBe('look in @folder:')
  h.root.unmount()
})
