// A file tab's editor (ADE-61): the native code editor (`native/code-editor.tsx`) over the file's buffer (`fileBuffers.ts`).
// Typing is native and immediate; the syntax document is reparsed on the napi worker pool one revision at a time, and the native
// side keeps the previous colours outside the edited span meanwhile. Tab/Enter/brackets go through `codeEditing.ts` as single
// `editInput` transactions (one undo step each), and ⌘F opens a find bar that selects matches in the editor.
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { nativeCapabilities } from '../native/api.ts'
import { CodeEditorInput } from '../native/code-editor.tsx'
import { createSyntaxDocument, releaseSyntaxDocument, updateSyntaxDocument, type SyntaxDocument } from '../native/syntax.tsx'
import { textEdit } from '../notes/rich-text.ts'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { useEditMenu } from '../kit/EditMenu.tsx'
import { TextField } from '../kit/Field.tsx'
import { Button } from '../kit/Button.tsx'
import { expandReplacement, findMatches, offsetOfLine, parseGoToLine, replaceAllText, type FindOptions } from './fileFind.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { useControls } from '../kit/controls.ts'
import { Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { codeKeyEdit, indentUnit, lineOf } from './codeEditing.ts'
import { getBuffer, setBufferText } from './fileBuffers.ts'
import { noteEditorFocus } from './editorFocus.ts'
import { useKeyboardOwnerRef } from '../platform/editableFocus.ts'
import { editorLineSelection, type LineSelection } from './fileQuoteSelection.ts'
import { A } from '../motion/actionGlyphs.ts'

export interface FileEditorHandle {
  /** Show text that came from disk: one native edit of the changed span, so the caret and scroll stay (and ⌘Z undoes it). */
  replace(text: string): void
  /** ⌘F. */
  find(): void
  /** ⌘G / ⇧⌘G while the find bar has a query. */
  findNext(backwards: boolean): boolean
  /** ⌘⇧L. */
  goToLine(): void
  /** The caret's 1-based line ("Open in…" opens the file there). */
  caretLine(): number
}

// Keys `codeKeyEdit` may take over; everything else goes straight to the native editor.
const INTERCEPT = ['tab', 'enter', 'backspace', '9', '0', '[', ']', "'", '`']
const MAX_MATCHES = 10_000
// The replace row stays as the person left it, across files, for the session.
let replaceWasOpen = false
// While a reparse runs, edits wait for it: at most one parse in flight per editor.
export function FileEditor({ bufferKey, path, wrap, line, handle, onEdit, onSelectLines }: { bufferKey: string; path: string; wrap: boolean; line?: number; handle: MutableRefObject<FileEditorHandle | null>; onEdit?: () => void; onSelectLines?: (selection: (LineSelection & { x: number; y: number }) | null) => void }) {
  const renderer = useGpuixRequired()
  const t = useTheme()
  const controls = useControls()
  const theme = cachedMarkdownTheme(t)
  const [initial] = useState(() => getBuffer(bufferKey)?.text ?? '')
  const text = useRef(initial)
  const node = useRef<PublicInstance | null>(null)
  const unit = useMemo(() => indentUnit(initial), [initial])

  // Syntax: one document per mounted editor, updated with each edit's text.
  const [syntax, setSyntax] = useState<SyntaxDocument | null>(null)
  const doc = useRef<{ current: SyntaxDocument | null; busy: boolean; released: boolean }>({ current: null, busy: false, released: false })
  const reparse = () => {
    const state = doc.current
    if (!state.current || state.busy || state.released) return
    const sent = text.current
    if (sent.length > 2 * 1024 * 1024) return
    state.busy = true
    void updateSyntaxDocument(renderer, state.current.id, { expectedRevision: state.current.revision, text: sent }).then((next) => {
      if (state.released) return
      state.current = next
      setSyntax(next)
    }, () => {}).finally(() => {
      state.busy = false
      if (!state.released && text.current !== sent) reparse()
    })
  }
  useEffect(() => {
    const state = doc.current
    state.released = false
    void createSyntaxDocument(renderer, { text: text.current, path }).then((created) => {
      if (state.released) { releaseSyntaxDocument(renderer, created.id); return }
      state.current = created
      setSyntax(created)
      if (text.current !== initial) reparse()
    }, () => {})
    return () => {
      state.released = true
      if (state.current) releaseSyntaxDocument(renderer, state.current.id)
      state.current = null
    }
  }, [renderer, path])

  const changed = (value: string) => {
    if (value === text.current) return
    text.current = value
    setBufferText(bufferKey, value)
    reparse()
    onEdit?.()
  }
  const caps = () => nativeCapabilities(renderer)

  // `line` (a `path:line` link) brings that line into view, once per new value.
  // Without one, the caret starts on line 1 (the native editor would put it at the end of the file).
  const [reveal, setReveal] = useState(() => `${line ?? 1}:0`)
  const revealed = useRef(line)
  useEffect(() => { if (line && line !== revealed.current) { revealed.current = line; setReveal(`${line}:${Date.now()}`) } }, [line])

  // Find bar, with match options and a replace row. This editor only mounts for editable files, so replace never
  // runs in a read-only buffer; read-only files keep their preview and no find bar, as before.
  const [find, setFind] = useState<{ query: string; index: number; count: number; error: string | null } | null>(null)
  const [options, setOptions] = useState<FindOptions>({ caseSensitive: false, wholeWord: false, regex: false })
  const [replacement, setReplacement] = useState('')
  const [replaceOpen, setReplaceOpen] = useState(replaceWasOpen)
  const findField = useRef<PublicInstance | null>(null)
  const replaceField = useRef<PublicInstance | null>(null)
  const composing = (field: MutableRefObject<PublicInstance | null>) => {
    try { return !!field.current && !!caps().getInputSelection(field.current.id).composing } catch { return false }
  }
  const select = (query: string, opts: FindOptions, backwards: boolean, from?: number) => {
    const { matches: found, error } = findMatches(text.current, query, opts, MAX_MATCHES)
    if (!node.current || !found.length) { setFind({ query, index: -1, count: 0, error }); return false }
    const selection = caps().getInputSelection(node.current.id)
    const origin = from ?? (backwards ? selection.start : selection.end)
    let index = -1
    if (backwards) { for (let i = found.length - 1; i >= 0; i--) if (found[i]!.start < origin) { index = i; break } } else index = found.findIndex((match) => match.start >= origin)
    if (index < 0) index = backwards ? found.length - 1 : 0
    const match = found[index]!
    try { caps().setInputSelection(node.current.id, match.start, match.end, false) } catch { /* typing raced the find */ }
    setFind({ query, index, count: found.length, error: null })
    return true
  }
  const applyEdit = (start: number, end: number, insert: string) => {
    if (!node.current) return false
    try {
      caps().editInput(node.current.id, { start, end, text: insert, expectedValue: text.current })
    } catch { return false }
    changed(text.current.slice(0, start) + insert + text.current.slice(end))
    return true
  }
  const replaceOne = () => {
    if (!find?.query || find.error) return
    const { matches: found } = findMatches(text.current, find.query, options, MAX_MATCHES)
    const match = found[find.index] ?? found[0]
    if (!match) return
    const insert = expandReplacement(replacement, match, text.current, options.regex)
    if (applyEdit(match.start, match.end, insert)) select(find.query, options, false, match.start + insert.length)
  }
  const replaceAll = () => {
    if (!find?.query || find.error) return
    const result = replaceAllText(text.current, find.query, replacement, options)
    if (!result.count) return
    const edit = textEdit(text.current, result.text)
    if (applyEdit(edit.start, edit.end, edit.text)) select(find.query, options, false, 0)
  }
  const toggleOption = (key: keyof FindOptions) => {
    const next = { ...options, [key]: !options[key] }
    setOptions(next)
    if (find) select(find.query, next, false, node.current ? caps().getInputSelection(node.current.id).start : 0)
  }
  // Go to line: a small field over the editor, closed by Escape or by clicking away.
  const [goto, setGoto] = useState<{ value: string; error: string | null; current: number; total: number } | null>(null)
  const gotoField = useRef<PublicInstance | null>(null)
  const totalLines = () => text.current.split('\n').length
  const submitGoto = () => {
    if (!goto || composing(gotoField)) return
    const current = node.current ? lineOf(text.current, caps().getInputSelection(node.current.id).start) : 1
    const parsed = parseGoToLine(goto.value, totalLines(), current)
    if ('error' in parsed) { setGoto({ ...goto, error: parsed.error }); return }
    setGoto(null)
    setReveal(`${parsed.line}:${Date.now()}`)
    if (node.current) {
      const at = offsetOfLine(text.current, parsed.line, parsed.column)
      try { caps().setInputSelection(node.current.id, at, at, false) } catch { /* typing raced the jump */ }
      renderer.focusElement?.(node.current.id)
    }
  }
  handle.current = {
    replace: (next) => {
      if (!node.current || next === text.current) return
      const id = node.current.id
      const selection = caps().getInputSelection(id)
      const edit = textEdit(text.current, next)
      try {
        caps().editInput(id, { ...edit, expectedValue: text.current })
        // Put the caret back where it was (shifted when the change was before it).
        const shift = (at: number) => at <= edit.start ? at : Math.max(edit.start, at + edit.text.length - (edit.end - edit.start))
        caps().setInputSelection(id, shift(selection.start), shift(selection.end), selection.reversed)
        text.current = next
        setBufferText(bufferKey, next)
        reparse()
      } catch { /* typing raced the reload: the next read retries */ }
    },
    find: () => {
      const selection = node.current ? caps().getInputSelection(node.current.id) : null
      const picked = selection && selection.end > selection.start && selection.end - selection.start < 200 ? text.current.slice(selection.start, selection.end) : ''
      setFind((previous) => ({ query: picked && !picked.includes('\n') ? picked : previous?.query ?? '', index: -1, count: 0, error: null }))
      setTimeout(() => { if (findField.current) renderer.focusElement?.(findField.current.id) }, 0)
    },
    findNext: (backwards) => !!find?.query && select(find.query, options, backwards),
    goToLine: () => { setGoto({ value: '', error: null, current: node.current ? lineOf(text.current, caps().getInputSelection(node.current.id).start) : 1, total: totalLines() }); setTimeout(() => { if (gotoField.current) renderer.focusElement?.(gotoField.current.id) }, 0) },
    caretLine: () => node.current ? lineOf(text.current, caps().getInputSelection(node.current.id).start) : 1,
  }
  const closeFind = () => { setFind(null); if (node.current) renderer.focusElement?.(node.current.id) }
  const editMenu = useEditMenu({ value: () => text.current, testId: 'file-editor', elementId: () => node.current?.id ?? null, focus: () => { if (node.current) renderer.focusElement?.(node.current.id) } })
  // While the editor or its find field has focus, ⌘F and ⌘G are the file's, not the thread's (`find/keys.ts`).
  const ownerRef = useKeyboardOwnerRef()
  const focused = useRef(false)
  const focus = (gained: boolean) => { if (focused.current !== gained) { focused.current = gained; noteEditorFocus(gained) } }
  useEffect(() => () => focus(false), [])

  // A settled selection offers Quote / Comment (#411); collapsing it takes the offer away.
  const noteSelection = (event: { x?: number; y?: number; button?: number }) => {
    if (!onSelectLines || (event.button !== undefined && event.button !== 0) || !node.current) return
    const selection = caps().getInputSelection(node.current.id)
    const lines = editorLineSelection(text.current, selection.start, selection.end)
    if (!lines) { onSelectLines(null); return }
    const bounds = renderer.getElementBounds?.(node.current.id)
    onSelectLines({ ...lines, x: event.x ?? (bounds ? bounds.x + bounds.width / 2 : 0), y: event.y ?? (bounds ? bounds.y + 40 : 0) })
  }
  return <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
    {goto && <div testId="file-goto-bar" style={{ display: 'flex', alignItems: 'center', gap: 6, height: 40, paddingLeft: 8, paddingRight: 4, flexShrink: 0, minWidth: 0, borderBottomWidth: 0.6, borderColor: t.borderLight }}>
      <TextField ref={gotoField} testId="file-goto-field" label="Go to line" placeholder="42, +5, 50%" size="md" width={160} shell={{ flexShrink: 1, minWidth: 96 }} value={goto.value} invalid={!!goto.error}
        interceptKeys={['escape']}
        onFocus={() => focus(true)} onBlur={() => { focus(false); setGoto(null) }}
        onChange={(value) => setGoto((previous) => previous && { ...previous, value, error: null })}
        onSubmit={submitGoto}
        onKeyDown={(event) => { if (event.key === 'escape' && !composing(gotoField)) { event.preventDefault(); setGoto(null); if (node.current) renderer.focusElement?.(node.current.id) } }} />
      <div testId="file-goto-hint" role="status" aria-live="polite" style={{ display: 'flex', flexShrink: 1, minWidth: 0 }}><Label truncate color={goto.error ? t.red : t.textSecondary} size={12}>{goto.error ?? `Line ${goto.current} of ${goto.total}`}</Label></div>
    </div>}
    {find && <div testId="file-find-bar" style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, borderBottomWidth: 0.6, borderColor: t.borderLight }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, height: 40, paddingLeft: 4, paddingRight: 4, minWidth: 0 }}>
        <Tip label={replaceOpen ? 'Hide replace' : 'Show replace'} side="bottom"><IconButton testId="file-find-replace-toggle" icon={A.toggleReplace} motion="toggleReplace" color={replaceOpen ? controls.accentFg : undefined} label={replaceOpen ? 'Hide replace' : 'Show replace'} expanded={replaceOpen} onClick={() => { replaceWasOpen = !replaceOpen; setReplaceOpen(!replaceOpen) }} /></Tip>
        <SearchField ref={findField} testId="file-find-field" label="Find in file" placeholder="Find" size="md" width={240} shell={{ flexShrink: 8, minWidth: 72 }} value={find.query} invalid={!!find.error}
          interceptKeys={['escape']}
          onFocus={() => focus(true)} onBlur={() => focus(false)}
          onChange={(query) => select(query, options, false, node.current ? caps().getInputSelection(node.current.id).start : 0)}
          onSubmit={(event) => { if (!composing(findField)) select(find.query, options, !!event.modifiers?.shift) }}
          onKeyDown={(event) => { if (event.key === 'escape' && !composing(findField)) { event.preventDefault(); closeFind() } }} />
        <Tip label="Match case" side="bottom"><IconButton testId="file-find-case" icon="" label="Match case" active={options.caseSensitive} onClick={() => toggleOption('caseSensitive')}><Label color={options.caseSensitive ? controls.accentFg : t.textTertiary} size={11}>Aa</Label></IconButton></Tip>
        <Tip label="Whole word" side="bottom"><IconButton testId="file-find-word" icon="" label="Whole word" active={options.wholeWord} onClick={() => toggleOption('wholeWord')}><Label color={options.wholeWord ? controls.accentFg : t.textTertiary} size={11} style={{ textDecoration: 'underline' }}>ab</Label></IconButton></Tip>
        <Tip label="Regex" side="bottom"><IconButton testId="file-find-regex" icon="" label="Regex" active={options.regex} onClick={() => toggleOption('regex')}><Label color={options.regex ? controls.accentFg : t.textSecondary} size={options.regex ? 11 : 13}>.*</Label></IconButton></Tip>
        <div testId="file-find-count" role="status" aria-live="polite" style={{ display: 'flex', flexShrink: 0 }}><Label color={find.error ? t.red : t.textSecondary} size={12}>{find.error ?? (!find.query ? '' : find.count ? `${find.index + 1} of ${find.count}${find.count >= MAX_MATCHES ? '+' : ''}` : 'No results')}</Label></div>
        <div style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }} />
        <IconButton testId="file-find-previous" icon={A.previousMatch} motion="findPrev" label="Previous match" disabled={!find.count} onClick={() => select(find.query, options, true)} />
        <IconButton testId="file-find-next" icon={A.nextMatch} motion="findNext" label="Next match" disabled={!find.count} onClick={() => select(find.query, options, false)} />
        <IconButton testId="file-find-close" icon={N.x} motion="closeFind" label="Close find" onClick={closeFind} />
      </div>
      {replaceOpen && <div testId="file-replace-row" style={{ display: 'flex', alignItems: 'center', gap: 6, height: 40, paddingLeft: 38, paddingRight: 4, minWidth: 0 }}>
        <TextField ref={replaceField} testId="file-replace-field" label="Replace with" placeholder="Replace with" size="md" width={240} shell={{ flexShrink: 1, minWidth: 72 }} value={replacement}
          interceptKeys={['escape']}
          onFocus={() => focus(true)} onBlur={() => focus(false)}
          onChange={setReplacement}
          onSubmit={() => { if (!composing(replaceField)) replaceOne() }}
          onKeyDown={(event) => { if (event.key === 'escape' && !composing(replaceField)) { event.preventDefault(); closeFind() } }} />
        <Button size="sm" variant="primary" testId="file-replace-one" disabled={!find.count} onClick={replaceOne}>Replace</Button>
        <Button size="sm" variant="ghost" testId="file-replace-all" disabled={!find.count} onClick={replaceAll}>Replace all</Button>
      </div>}
    </div>}
    <div onAuxClick={editMenu.onAuxClick} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
    <CodeEditorInput
      ref={(element) => { node.current = element; ownerRef(element) }}
      testId="file-editor"
      value={initial}
      theme={theme}
      syntaxDocument={syntax?.id}
      syntaxRevision={syntax?.revision}
      softWrap={wrap}
      showLineNumbers
      revealLine={reveal}
      interceptKeys={INTERCEPT}
      aria-label={`Edit ${path}`}
      onFocus={() => focus(true)}
      onBlur={() => focus(false)}
      onMouseUp={noteSelection}
      onKeyUp={(event) => { if (event.key?.startsWith('arrow') || event.key === 'home' || event.key === 'end' || event.key === 'pageup' || event.key === 'pagedown') noteSelection({}) }}
      onChange={(event) => changed(event.value ?? '')}
      onKeyDown={(event) => {
        const m = event.modifiers
        if (!event.key || !INTERCEPT.includes(event.key) || m?.cmd || m?.ctrl || m?.alt || !node.current) return
        const id = node.current.id
        const selection = caps().getInputSelection(id)
        if (selection.composing) return
        const edit = codeKeyEdit(text.current, selection, event.key, event.keyChar, !!m?.shift, unit, path)
        if (!edit) return
        try {
          if (edit.text || edit.start !== edit.end) caps().editInput(id, { start: edit.start, end: edit.end, text: edit.text, expectedValue: text.current })
          caps().setInputSelection(id, edit.caret, edit.caretEnd ?? edit.caret, false)
        } catch { return /* the native buffer moved on: the native default handles this key */ }
        event.preventDefault()
        changed(text.current.slice(0, edit.start) + edit.text + text.current.slice(edit.end))
      }}
      style={{ flexGrow: 1, minHeight: 0, minWidth: 0, height: '100%', paddingTop: 4, fontFamily: FONT_MONO, fontSize: 12, lineHeight: 20, color: t.text }}
    />
    </div>
    {editMenu.menu}
  </div>
}
