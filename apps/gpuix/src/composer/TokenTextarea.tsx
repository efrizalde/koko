import { useGpuixRequired, type PublicInstance, type TextareaProps } from '@gpuix/react'
import { useImperativeHandle, useMemo, useRef, useEffect, useState, type Ref } from 'react'
import { DecoratedTextarea } from '../native/decorated-input.tsx'
import { decoratedInputCapabilities, nativeCapabilities, type InputDecoration, type InputSelection } from '../native/api.ts'
import { useTheme } from '../ui.tsx'
import { FONT_MONO, FONT_UI } from '../theme.ts'
import { alpha, tinted } from '../transcript/kit.tsx'
import { RichHistory, textEdit } from '../notes/rich-text.ts'
import { CHIP_ICON_SIZE, CHIP_PAD, editTokenText, snapToChips, tokenDisplayOffset, tokenSourceOffset, tokenText, type TokenReference, type TokenText } from './token-text.ts'
import { writeClipboardText, writeClipboardTextSync } from '../platform/os.ts'
import { pasteInk } from './token-icons.ts'
import { chordKeys } from '../native/local-build.ts'
import { sensitiveRanges } from '../privacy/mask.ts'
import { useMaskSensitive } from '../privacy/setting.ts'

export interface TokenTextareaHandle {
  selection(): InputSelection
  /** Select a source range (the edit menu's Select All), in source offsets like `selection`. */
  select(start: number, end: number): void
  /** `added`: the chips this edit introduces. The caller registers them in `references` only on its next render, so the
   * native text is written with them already applied; otherwise it holds the raw token while the decorations (computed
   * from the next render's references) no longer match it, and the chip shows only after the next keystroke. */
  edit(start: number, end: number, text: string, added?: readonly TokenReference[]): boolean
}
interface Props extends TextareaProps {
  testId: string
  value: string
  references: readonly TokenReference[]
  editorRef: Ref<TokenTextareaHandle>
  nativeRef: Ref<PublicInstance>
  onEditorError?: (message: string) => void
  /** Source ranges painted with the accent wash (the runs the secret catcher holds); ignored where one touches a chip. */
  wash?: readonly { start: number; end: number }[] | null
  /** A click on a painted token chip, with the raw token (`@pasted1`). */
  onTokenClick?: (token: string) => void
}
const historyDoc = (text: string) => ({ text, marks: [], lines: [] })
const EMPTY_DECORATIONS: InputDecoration[] = []
/** Keys this editor handles before native editing: copy/cut (chip-aware text), undo/redo (its own history), and deletion
 *  (the history records the selection the deletion started from). Chords where the addon matches them, so a plain c, x, z
 *  or y types natively instead of waiting on JS (`native/local-build.ts` `chordKeys`). */
const EDITOR_KEYS = chordKeys(['mod+c', 'mod+x', 'mod+z', 'ctrl+y', 'backspace', 'delete'])
/** Inline labels are native atomic runs. Offset conversion is confined here;
 * completion queries, clipboard serialization and wire parts use raw tokens. */
export function TokenTextarea({ references, editorRef, nativeRef, onEditorError, wash, ...props }: Props) {
  const t = useTheme()
  const accent = t.v('--color-accent-blue')
  const pasteColor = pasteInk(t)
  const renderer = useGpuixRequired()
  const node = useRef<PublicInstance | null>(null)
  // Memoized: a new projection object on every render would also rebuild `decorations` below, which the decorated input
  // then re-serializes. The value and references are unchanged on renders that only touch other composer state.
  // `onChange` already projected the value it emitted, so the render that commits that value reuses it.
  const projectionCache = useRef<{ value: string; references: readonly TokenReference[]; doc: TokenText } | null>(null)
  const projection = useMemo(() => {
    const cached = projectionCache.current
    if (cached && cached.value === props.value && cached.references === references) return cached.doc
    const doc = tokenText(props.value, references)
    projectionCache.current = { value: props.value, references, doc }
    return doc
  }, [props.value, references])
  const live = useRef(projection)
  live.current = projection
  const [history] = useState(() => new RichHistory({ doc: historyDoc(props.value), start: props.value.length, end: props.value.length }))
  /** Texts this editor wrote natively whose queued change events have not arrived yet, oldest first. More than one: the
   * host can edit again inside the change of an edit (a pasted thread link becomes a chip). */
  const nativeReplacements = useRef<string[]>([])
  /** The host is handling a change: an edit it makes there joins that change's undo step. */
  const changing = useRef(false)
  const lastEmitted = useRef(props.value)
  /** Values this editor emitted that the host has not committed back yet. A key handled before the host's render (Ctrl+Z
   * right after a Backspace, off macOS) emits again, and the late commit of the earlier value is this editor's own edit,
   * not an outside change: recording it would drop the history after it. */
  const uncommitted = useRef<string[]>([])
  const caret = useRef<Pick<InputSelection, 'start' | 'end' | 'reversed'> | null>(null)
  const composing = useRef(false)
  const lastRange = useRef<InputSelection | null>(null)
  // One native read per event: this editor and the composer both read the range in the same key and change handlers.
  const eventRange = useRef<{ id: number; range: InputSelection } | null>(null)
  /** The native range. Off macOS it is a waited UI-thread call, which throws when that thread stays busy for 2 s; the
   * key and change handlers read it, so a throw would drop the key and surface as an uncaught error: use the last range. */
  const nativeSelection = (id: number): InputSelection => {
    if (eventRange.current?.id === id) return eventRange.current.range
    let range: InputSelection
    try {
      range = lastRange.current = nativeCapabilities(renderer).getInputSelection(id)
    } catch (error) {
      console.error(error)
      // Kept for the rest of this event too: a second read would wait out the busy UI thread again.
      range = lastRange.current ?? { start: live.current.text.length, end: live.current.text.length, composing: false, reversed: false }
    }
    const read = eventRange.current = { id, range }
    queueMicrotask(() => { if (eventRange.current === read) eventRange.current = null })
    return range
  }
  /** Off macOS the addon sends each input event with the selection as of that event (#215): the reads of this event (this
   * editor's and the composer's handlers) use it instead of asking the UI thread. Older addons and macOS send none. */
  const adopt = (event: object) => {
    const range = (event as { selection?: InputSelection | null }).selection, id = node.current?.id
    if (!range || id == null) return
    lastRange.current = range
    const read = eventRange.current = { id, range }
    queueMicrotask(() => { if (eventRange.current === read) eventRange.current = null })
  }
  const read = (): InputSelection => {
    if (!node.current) return { start: 0, end: 0, composing: false, reversed: false }
    const range = nativeSelection(node.current.id), doc = live.current
    return { ...range, start: tokenSourceOffset(doc, range.start), end: tokenSourceOffset(doc, range.end, true) }
  }
  const emit = (value: string, at: number, typed: boolean, record = true, refs: readonly TokenReference[] = references, doc?: TokenText) => {
    lastEmitted.current = value; uncommitted.current.push(value)
    if (uncommitted.current.length > 32) uncommitted.current.shift()
    caret.current = { start: at, end: at, reversed: false }
    const nextDoc = doc ?? tokenText(value, refs)
    live.current = nextDoc
    if (refs === references) projectionCache.current = { value, references, doc: nextDoc }
    const nested = changing.current
    if (record) {
      const entry = { doc: historyDoc(value), start: at, end: at }
      if (nested) history.entries[history.index] = entry
      else history.record(entry, typed)
    }
    changing.current = true
    try { props.onChange?.({ value, elementId: node.current?.id ?? 0, eventType: 'change' }) } finally { changing.current = nested }
  }
  /** The native range for a source selection in `doc`, or null when `doc` cannot address it (a caret inside a surrogate
   * pair or past the end): the native input rejects those, so they are skipped instead of thrown. */
  const nativeRange = (doc: TokenText, selection: Pick<InputSelection, 'start' | 'end'>) => {
    const start = tokenDisplayOffset(doc, selection.start), end = tokenDisplayOffset(doc, selection.end, true)
    const inside = (at: number) => at > 0 && at < doc.text.length && /[\uDC00-\uDFFF]/.test(doc.text[at]!) && /[\uD800-\uDBFF]/.test(doc.text[at - 1]!)
    return start <= end && end <= doc.text.length && !inside(start) && !inside(end) ? { start, end } : null
  }
  const install = (value: string, at: number, record: boolean, selection?: Pick<InputSelection, 'start' | 'end' | 'reversed'>, added: readonly TokenReference[] = []) => {
    if (!node.current || props.readOnly || read().composing) return false
    const refs = added.length ? [...references, ...added] : references
    const previous = live.current, next = tokenText(value, refs), id = node.current.id
    // Only the changed range is replaced, so the native caret already ends after the inserted text (a picked chip).
    const change = snapToChips(previous, next, textEdit(previous.text, next.text))
    nativeReplacements.current.push(next.text)
    eventRange.current = null
    nativeCapabilities(renderer).editInput(id, { ...change, expectedValue: previous.text })
    const wanted = selection ?? { start: at, end: at, reversed: false }
    emit(value, at, false, record, refs, next)
    // The host edited again inside that change: the native buffer and the caret are that edit's now.
    if (live.current !== next) return true
    caret.current = wanted
    // `editInput` is synchronous, so the native buffer is `next.text` right now: place the caret against it here rather
    // than from a timer that can run before or after the host's own value write.
    const range = nativeRange(next, wanted)
    if (range) { nativeCapabilities(renderer).setInputSelection(id, range.start, range.end, wanted.reversed); eventRange.current = null }
    return true
  }
  /** `install` for a key handler: the native input refuses a write while typing is still on its way, and a throw there would take the window down. */
  const installFromKey = (action: string, ...args: Parameters<typeof install>) => {
    try { return install(...args) } catch (error) {
      console.error(error)
      onEditorError?.(`Unable to ${action}. Try the keyboard shortcut again.`)
      return false
    }
  }
  useImperativeHandle(editorRef, () => ({ selection: read, select: (start, end) => {
    if (!node.current) return
    const range = nativeRange(live.current, { start, end })
    if (!range) return
    eventRange.current = null
    try { nativeCapabilities(renderer).setInputSelection(node.current.id, range.start, range.end, false) } catch { return }
    caret.current = { start, end, reversed: false }
    history.selection(start, end, false)
  }, edit: (start, end, text, added) => {
    const value = live.current.source
    return install(value.slice(0, start) + text + value.slice(end), start + text.length, true, undefined, added)
  } }))
  useEffect(() => {
    const own = uncommitted.current.indexOf(props.value)
    if (own >= 0) uncommitted.current.splice(0, own + 1)
    else if (props.value !== lastEmitted.current) {
      lastEmitted.current = props.value
      history.record({ doc: historyDoc(props.value), start: props.value.length, end: props.value.length }, false)
    }
    if (caret.current != null && node.current) {
      const wanted = caret.current, id = node.current.id, expected = props.value
      // The host's value write for this commit can move the native caret again; put it back once that has landed. The
      // range is computed when the timer runs, against the text the editor holds then, and only applied if it moved.
      const restore = setTimeout(() => {
        if (node.current?.id !== id || live.current.source !== expected) return
        const now = read()
        if (now.composing || (now.start === wanted.start && now.end === wanted.end)) return
        const range = nativeRange(live.current, wanted)
        if (!range) return
        // A native buffer that still differs from `live` (typing not yet delivered) rejects the range; that keystroke's
        // own change places the caret, so a rejection here must never become an uncaught error.
        eventRange.current = null
        try { nativeCapabilities(renderer).setInputSelection(id, range.start, range.end, wanted.reversed) } catch {}
      }, 0)
      caret.current = null
      return () => clearTimeout(restore)
    }
  }, [props.value, projection.text])
  const rememberSelection = () => {
    const selection = read()
    history.selection(selection.start, selection.end, selection.reversed)
  }
  const ownKeys = props.interceptKeys?.join('\u0000') ?? ''
  const interceptKeys = useMemo(() => [...new Set([...(props.interceptKeys ?? []), ...EDITOR_KEYS])], [ownKeys])
  const masking = useMaskSensitive()
  const decorations = useMemo(() => {
    const washMarks = washDecoration(projection, wash, accent)
    // Masking paints detected secrets in the draft as a redacted bar: the value, caret offsets,
    // selection, and copied text are exactly what was typed.
    const maskMarks = masking ? sensitiveRanges(projection.text).map(range => ({
      start: range.start, end: range.end,
      style: { color: 'rgba(0, 0, 0, 0)', backgroundColor: alpha(t.text, 0.55), borderRadius: 4, backgroundOutsetX: 1 },
    })) : []
    if (projection.spans.length === 0 && washMarks.length === 0 && maskMarks.length === 0) return EMPTY_DECORATIONS
    return [...projection.spans.map((span, index) => {
      const icon = references.find(r => r.token === span.token)?.icon
      const style = /^@(?:image|file|audio|pasted)\d+$/.test(span.token)
        ? { color: pasteColor, fontWeight: 500, backgroundColor: alpha(pasteColor, 0.14), borderRadius: 4, backgroundOutsetX: 1 }
        : { color: accent, fontWeight: 500 }
      return { start: span.start, end: span.end, atomic: true, id: `token:${index}:${span.token}`, style, ...(icon ? { icon: { svg: tinted(icon, accent), color: '', font: CHIP_PAD.ui ? FONT_UI : FONT_MONO, size: CHIP_ICON_SIZE } } : {}) }
    }), ...washMarks, ...maskMarks]
  }, [projection, references, wash, accent, pasteColor, masking, t.text])
  return <DecoratedTextarea {...props} value={projection.text}
    ref={element => { node.current = element; if (typeof nativeRef === 'function') nativeRef(element); else if (nativeRef) nativeRef.current = element }}
    decorations={decorations}
    interceptKeys={interceptKeys}
    onChange={event => {
      adopt(event)
      const value = event.value ?? ''
      if (nativeReplacements.current.length) {
        const own = nativeReplacements.current.indexOf(value)
        // Events arrive in order, so one that is not ours means every earlier write has been reported.
        nativeReplacements.current.splice(0, own < 0 ? Infinity : own + 1)
        if (own >= 0) return
      }
      const previous = live.current, range = node.current ? nativeSelection(node.current.id) : null
      const next = range && !previous.spans.length ? { value, caret: range.start } : editTokenText(previous, value)
      const interim = tokenText(next.value, references)
      const at = range ? tokenSourceOffset(interim, range.start, true) : next.caret
      // Ordinary native typing has already placed the caret; no second write.
      emit(next.value, at, !composing.current && Math.abs(value.length - previous.text.length) === 1, !range?.composing, references, interim)
      composing.current = !!range?.composing
      caret.current = null
    }}
    onClick={event => {
      adopt(event); rememberSelection()
      if (props.onTokenClick && node.current && event.x !== undefined && event.y !== undefined) {
        try {
          const hit = decoratedInputCapabilities(renderer).hitTestInputDecoration(node.current.id, event.x, event.y)
          const token = hit && /^token:\d+:(.*)$/s.exec(hit)
          if (token) props.onTokenClick(token[1]!)
        } catch {}
      }
      props.onClick?.(event)
    }}
    onKeyUp={event => {
      adopt(event)
      if (!composing.current && references.length === 0 && !wash?.length && typeof event.key === 'string' && event.key.length === 1 && !event.modifiers?.cmd && !event.modifiers?.ctrl && !event.modifiers?.alt) {
        props.onKeyUp?.(event)
        return
      }
      const range = read()
      if (composing.current && !range.composing) {
        composing.current = false
        history.record({ doc: historyDoc(live.current.source), ...range }, false)
      }
      rememberSelection()
      props.onKeyUp?.(event)
    }}
    onKeyDown={event => {
      adopt(event)
      const range = read(), mod = event.modifiers?.cmd || event.modifiers?.ctrl
      const saved = history.entries[history.index]!
      if ((event as typeof event & { requestId?: number }).requestId != null && (saved.start !== range.start || saved.end !== range.end || saved.reversed !== range.reversed)) history.selection(range.start, range.end, range.reversed)
      if (!range.composing && mod && !event.modifiers?.alt) {
        if ((event.key === 'c' || event.key === 'x') && range.start !== range.end) {
          event.preventDefault()
          const source = live.current.source, selected = source.slice(range.start, range.end), cut = event.key === 'x' && !props.readOnly
          const finish = () => { if (cut && live.current.source === source) installFromKey('cut', source.slice(0, range.start) + source.slice(range.end), range.start, true) }
          if (process.platform === 'darwin') {
            try { writeClipboardTextSync(selected) } catch { onEditorError?.('Unable to copy. Try the keyboard shortcut again.'); return }
            finish()
          } else {
            // A clipboard tool is a process spawn off macOS (up to a second): copy without blocking the UI, and cut only once the
            // text is on the clipboard (and only if the field still holds what was copied from).
            void writeClipboardText(selected).then(finish, () => onEditorError?.('Unable to copy. Try the keyboard shortcut again.'))
          }
          return
        }
        if (!props.readOnly && (event.key === 'z' || (event.key === 'y' && event.modifiers?.ctrl))) {
          event.preventDefault()
          const step = event.key === 'y' || event.modifiers?.shift ? 1 : -1
          const entry = history.restore(step)
          if (entry && !installFromKey(step > 0 ? 'redo' : 'undo', entry.doc.text, entry.start, false, { start: entry.start, end: entry.end, reversed: !!entry.reversed })) history.index -= step
          return
        }
      }
      props.onKeyDown?.(event)
    }}
  />
}

/** The wash behind each caught run (`acc .16`, radius 4), in display offsets; none where one would overlap a chip. */
function washDecoration(doc: TokenText, ranges: readonly { start: number; end: number }[] | null | undefined, accent: string) {
  if (!ranges?.length) return []
  return ranges.flatMap((range, index) => {
    if (range.end <= range.start || range.end > doc.source.length) return []
    const start = tokenDisplayOffset(doc, range.start), end = tokenDisplayOffset(doc, range.end, true)
    if (end <= start || doc.spans.some(span => start < span.end && span.start < end)) return []
    return [{ start, end, id: `secret-catch-${index}`, style: { backgroundColor: alpha(accent, 0.16), borderRadius: 4 } }]
  })
}
