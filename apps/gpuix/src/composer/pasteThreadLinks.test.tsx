// A pasted thread link becomes a chip inside the paste's own change (`Composer.tsx` onChange): the completion state, the
// token editor and the native input together, since each of them was right alone while the paste was broken.
import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { useRef, useState, type ReactNode } from 'react'
import { threadLinksInText } from '../../../../packages/koko-client/src/threadReferences.ts'
import { useCompletion } from './Completion.tsx'
import { insertedRange } from './secretCatcher.ts'
import { TokenTextarea, type TokenTextareaHandle } from './TokenTextarea.tsx'
import { tokenText } from './token-text.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

const A = '0193a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b', B = '0193a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5c'
const link = (id: string, title: string) => `[${title}](koko://thread/${id})`

/** The native rules (`input_api.rs`, `input.rs`): a stale edit or a split range is refused, every edit queues its own
 * change event, and a value React writes replaces the text unless it is already there. */
function composer(initial = '') {
  const native = { text: '', at: { start: 0, end: 0 }, edits: 0, queued: [] as string[] }
  const renderer = {
    applyBatch(json: string) {
      for (const [op, , key, value] of JSON.parse(json) as [string, number, any, any][]) {
        if ((op === 'setProp' || op === 'setCustomProp') && key === 'value' && value !== native.text) { native.text = value; native.at = { start: value.length, end: value.length } }
      }
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {}, registerFont() {}, getTextSelection() { return null }, setTextSelection() {},
    getInputSelection() { return { ...native.at, reversed: false, composing: false } },
    setInputSelection(_id: number, start: number, end: number) {
      if (start > end || end > native.text.length) throw Error('Selection must use ordered UTF-16 character boundaries')
      native.at = { start, end }
    },
    editInput(_id: number, edit: { start: number; end: number; text: string; expectedValue: string }) {
      if (edit.expectedValue !== native.text) throw Error('Input changed before transaction')
      native.text = native.text.slice(0, edit.start) + edit.text + native.text.slice(edit.end)
      native.at = { start: edit.start + edit.text.length, end: edit.start + edit.text.length }
      native.edits++; native.queued.push(native.text)
    },
    setInputDecorations() {}, hitTestInputDecoration() { return null },
    addLayoutObserver() { return 1 }, removeLayoutObserver() {}, isLayoutObserverActive() { return false },
  }
  const root = createRoot(renderer)
  let id = 0, text = initial, completion!: ReturnType<typeof useCompletion>, handle!: TokenTextareaHandle
  function Host() {
    const [value, setValue] = useState(initial)
    const now = useRef(initial), editor = useRef<TokenTextareaHandle>(null)
    const edit = (start: number, end: number, replacement: string, added?: Parameters<TokenTextareaHandle['edit']>[3]) => editor.current!.edit(start, end, replacement, added)
    completion = useCompletion({ draftKey: `paste:${initial}`, text: value, setText: setValue, caret: value.length, edit, attachments: [], commands: [] })
    text = value; handle = editor.current!
    return <TokenTextarea testId="composer" editorRef={editor} nativeRef={element => { if (element) id = element.id }} value={value} references={completion.tokens}
      onChange={event => {
        const next = event.value ?? '', inserted = insertedRange(now.current, next)
        const links = inserted ? threadLinksInText(next.slice(inserted.start, inserted.end)) : []
        now.current = next
        setValue(next)
        if (inserted && links.length) completion.insertThreadLinks(next, inserted.start, links)
      }} />
  }
  const settle = (act: () => void) => {
    flushSync(act)
    while (native.queued.length) { const value = native.queued.shift()!; flushSync(() => handleGpuixEvent({ elementId: id, eventType: 'change', value }, renderer)) }
    flushSync(() => root.render(<Host /> as ReactNode))
    expect(native.text).toBe(tokenText(text, completion.tokens).text)
  }
  settle(() => root.render(<Host />))
  return {
    native,
    text: () => text,
    threads: () => completion.buildParts().flatMap(part => part.type === 'thread_reference' ? [part.thread_id] : []),
    paste: (insert: string, at = text.length) => settle(() => { expect(handle.edit(at, at, insert)).toBe(true) }),
    key: (key: string, modifiers = {}) => settle(() => handleGpuixEvent({ elementId: id, eventType: 'keyDown', key, modifiers }, renderer)),
    close: () => root.unmount(),
  }
}

test('a pasted thread link becomes its chip, and the editor takes the next edit', () => {
  const c = composer('see ')
  c.paste(link(A, 'Fix login'))
  expect(c.text()).toBe('see @"Fix login" ')
  expect(c.threads()).toEqual([A])
  c.paste('now')
  expect(c.text()).toBe('see @"Fix login" now')
  c.close()
})

test('every link in one paste keeps its own thread, even when two share a title', () => {
  const c = composer()
  c.paste(`${link(A, 'Fix login')} and ${link(B, 'Fix login')}`)
  expect(c.threads()).toEqual([A, B])
  // The paste and one replacement, however many links it holds.
  expect(c.native.edits).toBe(2)
  c.close()
})

test('pasting the same thread twice keeps both chips', () => {
  const c = composer()
  c.paste(link(A, 'Fix login'))
  c.paste(link(A, 'Fix login'))
  expect(c.threads()).toEqual([A, A])
  c.close()
})

test('a link inside a pasted code block stays literal, and one pasted above a code block still chips', () => {
  const sample = `\`\`\`\n${link(A, 'Fix login')}\n\`\`\``
  const pasted = composer()
  pasted.paste(sample)
  expect(pasted.text()).toBe(sample)
  pasted.close()
  const above = composer('\n```\ncode\n```')
  above.paste(link(A, 'Fix login'), 0)
  expect(above.text()).toBe('@"Fix login" \n```\ncode\n```')
  expect(above.threads()).toEqual([A])
  above.close()
})

test('one undo takes the whole paste back, and redo brings the chip back', () => {
  const c = composer('see ')
  c.paste(link(A, 'Fix login'))
  c.key('z', { ctrl: true })
  expect(c.text()).toBe('see ')
  c.key('y', { ctrl: true })
  expect(c.text()).toBe('see @"Fix login" ')
  expect(c.threads()).toEqual([A])
  c.close()
})
