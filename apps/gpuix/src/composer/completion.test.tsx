import { afterAll, expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { useState } from 'react'
import type { AttachmentReference } from '../../../../packages/koko-client/src/composerTokens.ts'

// Isolate from sibling test files that leave a mock client installed on `../state.ts`.
const realState = { ...(await import('../state.ts')) }
mock.module('../state.ts', () => ({
  ...realState,
  localClient: () => null,
  projectClient: () => null,
  threadClient: () => null,
  projectClientOrNull: () => null,
  threadClientOrNull: () => null,
}))
const { useCompletion } = await import('./Completion.tsx')
const { ThemeProvider } = await import('../ui.tsx')
afterAll(() => { mock.module('../state.ts', () => realState) })

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

/** Records every mounted element's custom props, so a row's check mark (`completion-attached-<i>`) can be found. */
function harness() {
  const props = new Map<number, Record<string, any>>()
  const children = new Map<number, number[]>()
  /** A removed element takes its subtree with it (an unchecked row leaves the attached group, whose check mark was a descendant). */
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
  const find = (testId: string) => [...props.values()].filter((p) => p.testId === testId).at(-1)
  const checked = (i: number) => !!find(`completion-attached-${i}`)
  const has = (testId: string) => !!find(testId)
  return { root, find, checked, has, render: (node: React.ReactNode) => flushSync(() => root.render(<ThemeProvider>{node}</ThemeProvider>)) }
}

const attachment = (label: string, id: string): AttachmentReference => ({ token: `@${label}`, part: { type: 'attachment', asset_id: id, name: `${label}.png`, media_type: 'image/png', size: 1 } })
let api: { text: string; setText: (text: string) => void; setCaret: (caret: number | undefined) => void; onKey: (key: string, shift: boolean, ctrl?: boolean, alt?: boolean, cmd?: boolean) => boolean; buildParts: () => unknown[] } | null = null

/** The composer's shape without the native editor: the text is state, the caret sits at its end. */
function Probe({ initial, caret: initialCaret, projectId, providers }: { initial: string; caret?: number; projectId?: string; providers?: never[] }) {
  const [text, setText] = useState(initial)
  const [caret, setCaret] = useState<number | undefined>(initialCaret)
  const completion = useCompletion({ draftKey: `probe:${initial}`, text, setText, caret, projectId, providers, attachments: [attachment('image1', 'a1'), attachment('image10', 'a10')], attachmentViews: new Map([['image1', { title: 'Pasted image 1', preview: null }], ['image10', { title: 'Pasted image 10', preview: null }]]), commands: [] })
  api = { text, setText, setCaret, onKey: completion.onKey, buildParts: completion.buildParts }
  return <div testId="probe">{completion.menu(600)}</div>
}

// Review 2026-10-23: the check must follow the text (undo, paste, keyboard deletion, clearing), not a list that can drift.
test('an attached row is checked while its token stands in the text, and picking it again removes it in one edit', () => {
  const h = harness()
  h.render(<Probe initial="look @image1 then @im" />)
  // Rows: image1 (in the text, checked), image10 (not in the text: `@image1` is not `@image10`).
  expect(h.checked(0)).toBe(true)
  expect(h.checked(1)).toBe(false)
  // Enter on the checked row removes the token and the trigger, leaving no gap.
  flushSync(() => api!.onKey('enter', false))
  expect(api!.text).toBe('look then ')
  // An undo (the text comes back) checks it again; a paste of the token anywhere does too.
  flushSync(() => api!.setText('look @image1 then @im'))
  expect(h.checked(0)).toBe(true)
  // Deleting the chip from the keyboard, or clearing the draft, unchecks it.
  flushSync(() => api!.setText('look then @im'))
  expect(h.checked(0)).toBe(false)
  flushSync(() => api!.setText('@image1 @im'))
  expect(h.checked(0)).toBe(true)
  // Picking an unchecked row inserts it, and the row checks.
  flushSync(() => api!.setText('x @im'))
  flushSync(() => api!.onKey('enter', false))
  expect(api!.text).toBe('x @image1 ')
  flushSync(() => api!.setText('x @image1 @im'))
  expect(h.checked(0)).toBe(true)
  expect(h.checked(1)).toBe(false)
  h.root.unmount()
})

// The mention picker opens after full-width punctuation, and a pick made right
// before closing punctuation leaves no stray space before it.
test('a mention picked after a full-width comma hugs the closing period', () => {
  const h = harness()
  h.render(<Probe initial="你好，@im。" caret={6} />)
  expect(h.has('completion-0')).toBe(true)
  flushSync(() => api!.onKey('enter', false))
  expect(api!.text).toBe('你好，@image1。')
  h.root.unmount()
})

// #246: what the draft carries leads the list as one group; only the live row shows a ×, and the highlight starts where it did.
test('attached rows lead the list in one group, and only the live row shows the ×', () => {
  const h = harness()
  h.render(<Probe initial="@image10 @im" />)
  // Unsorted, image1 comes first and is not attached; sorted, the attached image10 leads and image1 follows it.
  expect(h.has('completion-attached-group')).toBe(true)
  expect(h.checked(0)).toBe(true)
  expect(h.checked(1)).toBe(false)
  // The highlight starts on the row that used to be first (image1, now second), so Enter still adds it.
  expect(h.has('completion-remove-0')).toBe(false)
  flushSync(() => api!.onKey('up', false))
  expect(h.has('completion-remove-0')).toBe(true)
  // Enter on the attached row removes it, as before.
  flushSync(() => api!.onKey('enter', false))
  expect(api!.text).toBe('')
  h.root.unmount()
})

test('without attached rows there is no group', () => {
  const h = harness()
  h.render(<Probe initial="@im" />)
  expect(h.has('completion-attached-group')).toBe(false)
  h.root.unmount()
})

// #261: models are pickable with the same keyboard flow as every other kind,
// and the send payload carries the structured reference.
test('a model picked from the @ picker sends as a model reference', () => {
  const h = harness()
  const providers = [{
    kind: 'codex', display_name: 'Codex', available: true, instances: ['default'], supported_permission_modes: [], supports_fork: false, supports_model_switch: true,
    models: [
      { id: 'gpt-5', display_name: 'GPT-5', efforts: [] },
      { id: 'gpt-5-mini', display_name: 'GPT-5 Mini', efforts: [] },
    ],
  }] as never[]
  h.render(<Probe initial="delegate to @model:gpt" providers={providers} />)
  expect(h.has('completion-0')).toBe(true)
  expect(h.has('completion-1')).toBe(true)
  // Down then Enter picks the second model, like any other picker row.
  flushSync(() => api!.onKey('down', false))
  flushSync(() => api!.onKey('enter', false))
  expect(api!.text).toBe('delegate to @"GPT-5 Mini" ')
  const parts = api!.buildParts() as { type: string; path?: string }[]
  expect(parts.find((p) => p.type === 'mention')?.path).toBe('koko://model/codex/default/gpt-5-mini')
  h.root.unmount()
})

// #261: the `#` picker follows the same keyboard rules: Escape dismisses it,
// and Enter then does nothing.
test('escape dismisses the pull-request picker like the mention picker', () => {
  const h = harness()
  h.render(<Probe initial="see #4" projectId="project-one" />)
  expect(h.has('completion')).toBe(true)
  expect(api!.onKey('escape', false)).toBe(true)
  expect(api!.onKey('enter', false)).toBe(false)
  expect(api!.text).toBe('see #4')
  h.root.unmount()
})

// #1069: only plain Tab picks. A modified Tab is the system or app chord
// (switching windows or tabs, moving focus backwards), so it stands down
// unhandled with the draft and the open menu untouched.
test('a modified Tab does not accept a completion item, and plain Tab still does', () => {
  const h = harness()
  h.render(<Probe initial="look @im" />)
  expect(h.has('completion')).toBe(true)
  // Shift, Ctrl, Alt, and Cmd, each on its own.
  for (const [shift, ctrl, alt, cmd] of [[true, false, false, false], [false, true, false, false], [false, false, true, false], [false, false, false, true]] as const) {
    expect(api!.onKey('tab', shift, ctrl, alt, cmd)).toBe(false)
    expect(api!.text).toBe('look @im')
    expect(h.has('completion')).toBe(true)
  }
  // Plain Tab still accepts the highlighted item.
  flushSync(() => api!.onKey('tab', false))
  expect(api!.text).toBe('look @image1 ')
  h.root.unmount()
})

// A multi-word name keeps the open picker up, and the pick replaces the
// whole spaced query. The same text arriving cold never opens it.
test('typing spaces in a mention name keeps the picker open and the pick replaces it all', () => {
  const h = harness()
  h.render(<Probe initial="look @Pasted" />)
  expect(h.has('completion-0')).toBe(true)
  flushSync(() => api!.setText('look @Pasted image'))
  expect(h.has('completion-0')).toBe(true)
  flushSync(() => api!.onKey('enter', false))
  expect(api!.text).toBe('look @image1 ')
  h.root.unmount()

  const cold = harness()
  cold.render(<Probe initial="look @Pasted image" />)
  expect(cold.has('completion-0')).toBe(false)
  cold.root.unmount()

  // Escape closes it, and typing on across a space does not bring it back.
  const escaped = harness()
  escaped.render(<Probe initial="look @Pasted" />)
  expect(api!.onKey('escape', false)).toBe(true)
  flushSync(() => api!.setText('look @Pasted image'))
  expect(escaped.has('completion-0')).toBe(false)
  expect(api!.onKey('enter', false)).toBe(false)
  expect(api!.text).toBe('look @Pasted image')
  escaped.root.unmount()
})

test('picking a mention closes the picker and typing after it stays closed', () => {
  const h = harness()
  h.render(<Probe initial="look @Pasted" />)
  flushSync(() => api!.setText('look @Pasted image'))
  expect(h.has('completion')).toBe(true)
  flushSync(() => api!.onKey('enter', false))
  expect(api!.text).toBe('look @image1 ')
  expect(h.has('completion')).toBe(false)
  flushSync(() => api!.setText('look @image1 what can you learn from this threads'))
  expect(h.has('completion')).toBe(false)
  h.root.unmount()

  const providers = [{
    kind: 'codex', display_name: 'Codex', available: true, instances: ['default'], supported_permission_modes: [], supports_fork: false, supports_model_switch: true,
    models: [
      { id: 'gpt-5-mini', display_name: 'GPT-5 Mini', efforts: [] },
    ],
  }] as never[]
  const model = harness()
  model.render(<Probe initial="@model:gpt" providers={providers} />)
  expect(model.has('completion-0')).toBe(true)
  flushSync(() => api!.onKey('enter', false))
  expect(api!.text).toBe('@"GPT-5 Mini" ')
  expect(model.has('completion')).toBe(false)
  flushSync(() => api!.setText('@"GPT-5 Mini" what can you learn from this threads'))
  expect(model.has('completion')).toBe(false)
  // Touching the right edge of an already-picked chip must not reopen the picker.
  flushSync(() => api!.setCaret('@"GPT-5 Mini"'.length))
  expect(model.has('completion')).toBe(false)
  model.root.unmount()
})

test('picking right before closing punctuation closes the picker', () => {
  const h = harness()
  h.render(<Probe initial="你好，@im。" caret={6} />)
  expect(h.has('completion-0')).toBe(true)
  flushSync(() => api!.onKey('enter', false))
  expect(api!.text).toBe('你好，@image1。')
  expect(h.has('completion')).toBe(false)
  h.root.unmount()
})

test('pressing space after a zero-match query closes the picker', () => {
  const zero = harness()
  try {
    zero.render(<Probe initial="look @zzzzz" />)
    expect(zero.has('completion')).toBe(true)
    flushSync(() => api!.setText('look @zzzzz '))
    expect(zero.has('completion')).toBe(false)
    flushSync(() => api!.setText('look @zzzzz what can you learn'))
    expect(zero.has('completion')).toBe(false)
  } finally {
    zero.root.unmount()
  }

  const second = harness()
  try {
    second.render(<Probe initial="look @Pasted" />)
    flushSync(() => api!.setText('look @Pasted '))
    expect(second.has('completion-0')).toBe(true)
    flushSync(() => api!.setText('look @Pasted nope'))
    expect(second.has('completion')).toBe(true)
    flushSync(() => api!.setText('look @Pasted nope '))
    expect(second.has('completion')).toBe(false)
  } finally {
    second.root.unmount()
  }
})

test('moving the caret past the active mention closes the picker', () => {
  const h = harness()
  h.render(<Probe initial="check @Pasted what can you learn" caret={13} />)
  expect(h.has('completion-0')).toBe(true)
  flushSync(() => api!.setCaret(14))
  expect(h.has('completion')).toBe(false)
  flushSync(() => api!.setCaret(32))
  expect(h.has('completion')).toBe(false)
  h.root.unmount()
})

test('escape dismissal clears after leaving the trigger so retyping at the same offset reopens', () => {
  const h = harness()
  h.render(<Probe initial="@im" />)
  expect(h.has('completion')).toBe(true)
  flushSync(() => api!.onKey('escape', false))
  expect(h.has('completion')).toBe(false)
  flushSync(() => api!.setText(''))
  expect(h.has('completion')).toBe(false)
  flushSync(() => api!.setText('@im'))
  expect(h.has('completion')).toBe(true)
  h.root.unmount()
})
