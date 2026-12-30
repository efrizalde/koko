import { readClipboardText } from '../platform/os.ts'
import { shellExecutableLabel } from './title.ts'
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useGpuix, type PublicInstance, type EventPayload } from '@gpuix/react'
import type { CommandHistoryEntry, TerminalInfo, TerminalOutputNotification, TerminalExitedNotification, ProviderStatus, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { exitBadge, HISTORY_LIMIT, historyMeta, historySpoken, insertText, runText } from './history.ts'
import { localClient, requireThreadClient, threadClientOrNull, useApp, useThreadLive } from '../state.ts'
import { clientFor, glyphOfMachine, useMachines } from '../machines/index.ts'
import { readClipboardFrom } from '../machines/clipboard.ts'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { clipboardSources, type SendTarget } from '../../../../packages/koko-client/src/machineUtilities.ts'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { ContextMenu, Menu, MenuItem, MenuLabel, MenuSeparator, MenuSub } from '../nav/overlay.tsx'
import { SidebarIconButton } from '../sidebar/rows.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { copyText } from '../transcript/store.ts'
import { publishTerminalSelection } from '../nav/copySurface.ts'
import { makeTerminalQuote } from '../composer/quotes.ts'
import { insertQuoteIntoComposer } from '../composer/store.ts'
import { findSecret } from '../composer/secretCatcher.ts'
import { toast } from '../shell/toasts.tsx'
import { N } from '../nav/glyphs.ts'
import { Icon } from '../icons.tsx'
import { DOCK_ICONS } from '../dock/icons.ts'
import { Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { ErrorLine } from '../dock/parts.tsx'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { OfflineError } from '../../../../packages/koko-client/src/machineClient.ts'
import { machineHub } from '../machines/index.ts'
import { offlineSentence } from '../machines/away.ts'
import { Tabs, type TabsItem } from '../kit/Tabs.tsx'
import { DURATION, EASE, revealTransform } from '../motion/kit.tsx'
import { fadeTo } from '../shell/motion.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { noteTerminalFocus, noteTerminalFocused, registerTerminalFocus } from './focus.ts'
import { createInputStream, type InputStream } from './inputStream.ts'
import { createWriteNotice, type WriteNotice } from './writeNotice.ts'
import { createPasteGuard } from './pasteGuard.ts'
import { clearSuggestion, keyEndsSuggestion, onSuggestionChange, suggestionFor } from './suggestion.ts'
import { toastProblem } from '../problems/toast.ts'
import { VT, cellWidth, type Line, type Pen } from './vt.ts'
import { announcementText, caretLine, newCompletedLines, recalledAnnouncement, terminalSearchSpoken, visibleTerminalLines, type CaretLine } from './screenReader.ts'
import { glyphRects, isCustomGlyph } from './glyphs.ts'
import { allRange, lineRange, selectedText, selectionByIndex, selectionColumns, wordRange, type TerminalSelection } from './selection.ts'
import { observeElementBounds } from '../native/layout.ts'
import { terminalCommand, terminalKey, terminalPaste, terminalMouse, terminalViewportKey, terminalWheelCell, type TerminalMouseEvent } from './keys.ts'
import { SHORTCUT } from '../platform/keys.ts'
import { Utf8ToUtf32 } from './utf8.ts'
import { fitTerminal, PANE_BOTTOM, PANE_X, XTERM_X, XTERM_Y } from './fit.ts'
import { blend, indexedColor, parseCss, terminalColors, terminalPalette, type TerminalPalette } from './palette.ts'
import { drawnUnderline, resolveUnderlineColor, underlineRects } from './underline.ts'
import { A } from '../motion/actionGlyphs.ts'
import { selectableProviders } from '../../../../packages/koko-client/src/unifiedProviders.ts'

// xterm.js on the desktop: JetBrains Mono 12px, line height 1.35. Its cell is 7 x 21.5 CSS px
// at 2x (device width floor(7.2 * 2) = 14, height floor(32 * 1.35) = 43). The font is sized so a
// glyph advances exactly one cell, because a run is one native text node and must not drift.
const FONT = 'JetBrains Mono'
// `fontWeight: 300`, `fontWeightBold: 500`; italic faces are registered as their own family (main.tsx).
const FONT_ITALIC = 'JetBrains Mono Italic', WEIGHT = 300, WEIGHT_BOLD = 500
const CELL = 7, ROW = 21.5, FONT_SIZE = 12 * CELL / 7.2
// Desktop pane padding plus `.xterm` padding (see fit.ts): text starts 24px from the dock edge and 13.6px below the tab row.
// The grid is exactly rows × ROW from the top, like xterm's viewport; the remainder stays below it.
const PAD_X = PANE_X + XTERM_X, PAD_TOP = 13.6, PAD_BOTTOM = PANE_BOTTOM + XTERM_Y
const BLINK_MS = 600
const OUTPUT_MS = 33

/** What the tab shows: shells announce `user@host:/path` and only the folder matters (desktop `onTitle`). */
function shortTitle(raw: string) {
  const title = raw.trim()
  if (!title) return ''
  const shell = shellExecutableLabel(title)
  if (shell) return shell
  const match = /^[^@\s]+@[^:]+:(.+)$/.exec(title)
  const path = match?.[1] ?? title
  const name = path.replace(/\/+$/, '').split('/').pop() || path
  return name.length > 32 ? `${name.slice(0, 31)}…` : name
}

interface Tab { info: TerminalInfo; title: string; kind: string }
export function TerminalPane({ threadId, width }: { threadId: string; width: number }) {
  const t = useTheme()
  const connected = useApp(s => s.status === 'open')
  const [tabs, setTabs] = useState<TerminalInfo[]>([])
  const [selected, select] = useState<string | null>(null)
  const [titles, setTitles] = useState<Record<string, string>>({})
  const kinds = useRef(new Map<string, string>())
  const [providers, setProviders] = useState<ProviderStatus[]>([])
  const [error, setError] = useState<Error | null>(null)
  const [busy, setBusy] = useState(false)
  const [historySignal, setHistorySignal] = useState(0)
  const alive = useRef(true)
  const current = tabs.find(tab => tab.id === selected) ?? tabs[tabs.length - 1]
  const cols = () => Math.max(20, fitTerminal(width, 0, CELL, ROW).cols)
  const refresh = async () => {
    try { const result = await requireThreadClient(threadId).call('terminals.list', { thread_id: threadId }); if (alive.current) setTabs(result.terminals) }
    catch (e) { if (alive.current) setError(asError(e)) }
  }
  const create = async (command?: string[], kind = 'shell') => {
    if (busy) return
    setBusy(true); setError(null)
    try {
      const tab = await requireThreadClient(threadId).call('terminals.create', { thread_id: threadId, cols: cols(), rows: 24, ...(command ? { command } : {}) })
      kinds.current.set(tab.id, kind)
      if (alive.current) { setTabs(old => [...old.filter(t => t.id !== tab.id), tab]); select(tab.id) }
    } catch (e) { if (alive.current) setError(asError(e)) } finally { if (alive.current) setBusy(false) }
  }
  const close = async (id: string) => {
    try {
      await requireThreadClient(threadId).call('terminals.close', { terminal_id: id })
      const left = tabs.filter(t => t.id !== id)
      setTabs(left); if (selected === id) select(null)
      // The pane always shows a live terminal: closing the last tab opens a fresh shell.
      if (!left.length) void create()
    } catch (e) { setError(asError(e)) }
  }
  // Opened while the thread's machine was away: the error names it, and the list is read again once it is back.
  const reachable = useThreadLive(threadId)
  const reopen = error ? reachable : true
  useEffect(() => {
    alive.current = true
    if (!connected) return
    let live = true
    let client: ReturnType<typeof requireThreadClient>
    try { client = requireThreadClient(threadId) } catch (e) { setError(asError(e)); return }
    setError(null)
    void client.call('terminals.list', { thread_id: threadId }).then(async result => {
      if (!live) return
      setTabs(result.terminals)
      if (!result.terminals.length) await create()
    }).catch(e => { if (live) setError(asError(e)) })
    void localClient()?.call('providers.list', {}).then(result => { if (live) setProviders(result.providers) }).catch(() => {})
    const off = client.onNotification('terminal.exited', () => void refresh())
    return () => { live = false; alive.current = false; off() }
  }, [threadId, connected, reopen])
  // The tab switched to by the pointer fades in over 150 ms (opacity only: terminal text must not shift). The first tab, and a tab
  // that is only the first to be selected after the list loaded, render plainly.
  const shown = useRef<string | undefined>(undefined)
  const fadeFor = useRef<string | null>(null)
  if (shown.current !== current?.id) {
    fadeFor.current = shown.current !== undefined && current ? current.id : null
    shown.current = current?.id
  }
  const label = (tab: TerminalInfo, index: number) => {
    const kind = kinds.current.get(tab.id)
    if (kind && kind !== 'shell') return `${providers.find(p => p.kind === kind)?.display_name ?? kind} ${tabs.filter((x, i) => i <= index && (kinds.current.get(x.id) ?? 'shell') === kind).length}`
    if (titles[tab.id]) return titles[tab.id]!
    if (/^(zsh|bash|sh|fish)$/.test(tab.title)) return tab.cwd.split('/').filter(Boolean).at(-1) || 'Terminal'
    return shellExecutableLabel(tab.title) ?? (tab.title || (index ? `Terminal ${index + 1}` : 'Terminal'))
  }
  return <div testId="dock-terminal" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
    <div style={{ display: 'flex', alignItems: 'center', minHeight: 36, gap: 4, paddingLeft: 6, paddingRight: 6, paddingTop: 4, paddingBottom: 4, flexShrink: 0 }}>
      {/* The kit strip at the sm size (ADE-55 §2.7). In a thread, each session is its own tab beside the chat; this pane hosts several. */}
      <Tabs testId="terminal-tabs" size="sm" minWidth={0} underlineGap={6}
        items={tabs.map((tab, index): TabsItem => { const kind = kinds.current.get(tab.id) ?? 'shell'; return { key: tab.id, label: label(tab, index), testId: `terminal-tab-${tab.id}`, closeTestId: `terminal-tab-close-${tab.id}`, ...(kind === 'shell' ? { icon: DOCK_ICONS.terminal } : { mark: kind }) } })}
        active={current?.id ?? null} onSelect={select} onClose={(id) => void close(id)}
        trailing={<SidebarIconButton icon={A.newTerminal} size="sm" label="New terminal" tooltip="New terminal" tooltipSide="bottom" testId="terminal-new" onClick={() => { if (!busy) void create() }} />} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
        <div style={{ opacity: current ? 1 : 0.45 }}><SidebarIconButton icon={A.commandHistory} size="sm" label="Command history" tooltip="Command history" tooltipSide="bottom" testId="terminal-history" onClick={() => { if (current) setHistorySignal(v => v + 1) }} /></div>
        <Menu align="end" testId="terminal-cli" width={208} trigger={() => <SidebarIconButton icon={DOCK_ICONS.terminal} size="sm" label="Open an agent CLI" tooltip="Open an agent CLI" tooltipSide="bottom" />}>
          <MenuLabel>Open in a new tab</MenuLabel>
          <MenuItem id="shell" icon={DOCK_ICONS.terminal} label="Shell" onSelect={() => void create()} />
          {providers.some(p => p.available && p.binary_path) && <><MenuSeparator /><MenuLabel>Agent CLIs in this environment</MenuLabel></>}
          {selectableProviders(providers).filter(p => p.available && p.binary_path).map(p => <MenuItem key={p.kind} id={p.kind} iconNode={<ProviderMark kind={p.kind} size={14} />} label={p.display_name} onSelect={() => void create([p.binary_path!], p.kind)} />)}
        </Menu>
        <div style={{ opacity: current ? 1 : 0.45 }}><SidebarIconButton icon={A.closeTerminal} size="sm" label="Close active terminal tab" tooltip="Close terminal" tooltipSide="bottom" testId={current ? `terminal-close-${current.id}` : undefined} onClick={() => { if (current) void close(current.id) }} /></div>
      </div>
    </div>
    <ErrorLine error={error} action="open the terminal" retry={() => void refresh()} />
    {current ? <div key={current.id} paintTransform={PATCHED_NATIVE && fadeFor.current === current.id ? { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: DURATION.quick, ease: [...EASE.out] as [number, number, number, number] } } : undefined} style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
      <Screen info={current} threadId={threadId} width={width} historySignal={historySignal} onTitle={title => setTitles(old => old[current.id] === title ? old : { ...old, [current.id]: title })} onExit={() => void close(current.id)} />
    </div> : <Button style={{ alignSelf: 'flex-start', margin: 8 }} onClick={() => void create()}>Open terminal</Button>}
  </div>
}

interface RowProps {
  line: Line; revision: number; model: VT; palette: TerminalPalette; surface: string; selectionColor: string; cursorColor: string; successColor: string; failureColor: string
  cursor: number; cursorShape: 'block' | 'underline' | 'bar' | 'outline'; selection: [number, number] | null
  selectCell: (line: Line, column: number, begin: boolean, end: boolean, clicks: number, shift: boolean, rows?: number) => void
  reportMouse: (line: Line, column: number, event: EventPayload, kind: TerminalMouseEvent['kind'], rows?: number) => boolean
  press: () => void
}
function resolveRun(pen: Pen, props: { palette: TerminalPalette; surface: string; model: VT }) {
  const { palette, surface, model } = props
  const color = (value: Pen['fg'], fallback: string, bright = false) => {
    if (value === undefined) return fallback
    if (typeof value === 'string') return value
    // drawBoldTextInBrightColors: bold text in ANSI 0-7 uses the bright 8-15.
    return indexedColor(bright && value < 8 ? value + 8 : value, palette, model.paletteOverrides)
  }
  const defaultFg = model.foregroundOverride ? `rgb(${model.foregroundOverride.join(',')})` : palette.foreground
  const defaultBg = model.backgroundOverride ? `rgb(${model.backgroundOverride.join(',')})` : surface
  let fg = color(pen.fg, defaultFg, !!pen.bold), bg: string | undefined = pen.bg === undefined ? undefined : color(pen.bg, defaultBg)
  if (pen.inverse) { const swap = bg ?? defaultBg; bg = fg; fg = swap }
  if (pen.dim) fg = blend(fg, bg ?? defaultBg, 0.5)
  if (pen.hidden) fg = bg ?? defaultBg
  // SGR 58's colour stands on its own: inverse and dim move the text, not the underline a program coloured.
  const underline = resolveUnderlineColor(pen, palette, model.paletteOverrides) ?? fg
  return { fg, bg, underline }
}
const TerminalLine = memo(function TerminalLine({ line, model, palette, surface, selectionColor, cursorColor, successColor, failureColor, cursor, cursorShape, selection, selectCell, reportMouse, press }: RowProps) {
  const { renderer } = useGpuix(), row = useRef<PublicInstance | null>(null)
  const x0 = (x: number | undefined) => { const bounds = row.current && renderer?.getElementBounds?.(row.current.id); return bounds && x !== undefined ? x - bounds.x : undefined }
  // A row with mouse down and move captures the pointer (native `capture_pointer`): after the press, every move and the release
  // come to this row wherever the pointer is, so a drag reaches other rows by its distance from this one.
  const rows = (y: number | undefined) => { const bounds = row.current && renderer?.getElementBounds?.(row.current.id); return bounds && y !== undefined ? Math.floor((y - bounds.y) / ROW) : 0 }
  const column = (x: number | undefined) => { const local = x0(x); return local === undefined ? 0 : Math.max(0, Math.min(model.cols, Math.round(local / CELL))) }
  const mouseColumn = (x: number | undefined) => { const local = x0(x); return local === undefined ? 0 : Math.max(0, Math.min(model.cols - 1, Math.floor(local / CELL))) }
  const cell = (x: number | undefined) => { const local = x0(x); return local === undefined ? 0 : Math.max(0, Math.min(model.cols - 1, Math.floor(local / CELL))) }
  const char = cursor >= 0 && cursorShape === 'block' ? line.chars[cursor] : undefined
  // Box drawing and block glyphs are rectangles (see glyphs.ts); their cells hold a space in the text.
  const runs = []
  let col = 0
  for (const run of model.runs(line)) {
    const { fg, bg, underline } = resolveRun(run.style, { palette, surface, model })
    let plain = '', c = col
    const overlays: { key: string; x: number; y: number; w: number; h: number; alpha?: number; color?: string }[] = []
    for (const ch of run.text) {
      const cp = ch.codePointAt(0)!, width = cellWidth(ch)
      if (width === 1 && cp >= 0x2500 && cp <= 0x259f && isCustomGlyph(cp) && !run.style.hidden) {
        plain += ' '
        glyphRects(cp, CELL, ROW).forEach((rect, n) => overlays.push({ key: `${c}-${n}`, x: c * CELL + rect.x, y: rect.y, w: rect.w, h: rect.h, alpha: rect.alpha }))
      } else plain += ch
      c += width
    }
    // A coloured or styled underline is drawn under the run (see underline.ts); the native
    // decoration covers only the plain foreground-coloured single underline.
    const drawn = drawnUnderline(run.style)
    if (drawn) underlineRects(run.style.underlineStyle, run.columns, CELL, ROW).forEach((rect, n) => overlays.push({ key: `u-${col}-${n}`, x: col * CELL + rect.x, y: rect.y, w: rect.w, h: rect.h, color: underline }))
    runs.push({ run, plain, overlays, fg, bg, drawn })
    col += run.columns
  }
  return <div ref={row} testId={`terminal-line-${line.id}`}
    // The capture also hides the press from the screen's own focus-on-press and click, so the row focuses it.
    onMouseDown={e => { press(); if (!reportMouse(line, mouseColumn(e.x), e, 'down') && e.button === 0) selectCell(line, e.clickCount && e.clickCount > 1 ? cell(e.x) : column(e.x), true, false, e.clickCount ?? 1, !!e.modifiers?.shift) }}
    onMouseMove={e => { const dy = rows(e.y); if (!reportMouse(line, mouseColumn(e.x), e, 'move', dy) && e.pressedButton === 0) selectCell(line, column(e.x), false, false, 1, false, dy) }}
    onMouseUp={e => { const dy = rows(e.y); if (!reportMouse(line, mouseColumn(e.x), e, 'up', dy)) selectCell(line, column(e.x), false, true, 1, false, dy) }}
    style={{ display: 'flex', height: ROW, minHeight: ROW, flexShrink: 0, position: 'relative', cursor: model.mouseTracking ? 'default' : 'text' }}>
    {runs.map(({ run, plain, overlays, fg, bg, drawn }, i) => <Fragment key={i}>
      <text style={{ width: run.columns * CELL, flexShrink: 0, fontFamily: run.style.italic ? FONT_ITALIC : FONT, fontSize: FONT_SIZE, lineHeight: ROW, color: fg, ...(bg ? { backgroundColor: bg } : {}), fontWeight: run.style.bold ? WEIGHT_BOLD : WEIGHT, ...(!drawn && (run.style.underline || run.style.link) ? { textDecoration: 'underline' } : run.style.strike ? { textDecoration: 'line-through' } : {}), whiteSpace: 'nowrap', userSelect: 'none', pointerEvents: 'none' }}>{plain}</text>
      {overlays.map(o => <div key={o.key} style={{ position: 'absolute', left: o.x, top: o.y, width: o.w, height: o.h, backgroundColor: o.color ?? fg, opacity: o.alpha ?? 1, pointerEvents: 'none' }} />)}
    </Fragment>)}
    {/* A finished command's exit mark sits in the left padding, clear of the
        text grid: a check for exit 0, a cross for any other code, in the
        theme's quiet success and failure colours. Display only, no control. */}
    {line.exitCode !== undefined && <div testId={`terminal-exit-mark-${line.id}`} role="img" aria-label={`Exit code ${line.exitCode}`} style={{ position: 'absolute', left: -19, top: 0, width: 14, height: ROW, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}><text style={{ fontSize: 11, lineHeight: ROW, color: line.exitCode === 0 ? successColor : failureColor, userSelect: 'none' }}>{line.exitCode === 0 ? '✓' : '✕'}</text></div>}
    {selection && selection[1] > selection[0] && <div style={{ position: 'absolute', top: 0, height: ROW, left: selection[0] * CELL, width: (selection[1] - selection[0]) * CELL, backgroundColor: selectionColor, pointerEvents: 'none' }} />}
    {cursor >= 0 && cursorShape === 'bar' && <div style={{ position: 'absolute', left: cursor * CELL, top: 0, width: 1, height: ROW, backgroundColor: cursorColor, pointerEvents: 'none' }} />}
    {cursor >= 0 && cursorShape === 'outline' && <div style={{ position: 'absolute', left: cursor * CELL, top: 0, width: CELL, height: ROW, borderWidth: 1, borderColor: cursorColor, pointerEvents: 'none' }} />}
    {cursor >= 0 && cursorShape === 'underline' && <div style={{ position: 'absolute', left: cursor * CELL, top: ROW - 1, width: CELL, height: 1, backgroundColor: cursorColor, pointerEvents: 'none' }} />}
    {cursor >= 0 && cursorShape === 'block' && <div style={{ position: 'absolute', left: cursor * CELL, top: 0, width: CELL * (char !== undefined && char !== '' && model.runs(line).length ? 1 : 1), height: ROW, backgroundColor: cursorColor, pointerEvents: 'none', display: 'flex' }}><text style={{ fontFamily: FONT, fontSize: FONT_SIZE, fontWeight: WEIGHT, lineHeight: ROW, color: surface, whiteSpace: 'nowrap', userSelect: 'none' }}>{!char || char === '\0' ? ' ' : char}</text></div>}
  </div>
})

/** Also embedded by the Add account sheet's sign-in terminal, which keeps its tab when the program ends. */
export function Screen({ info, threadId, machineId, width, historySignal = 0, onTitle, onExit }: { info: TerminalInfo; threadId?: string; /** A terminal on another machine: its calls and notifications go to that machine's client. */ machineId?: string; width: number; /** Bumped by the pane's history button to open the history palette. */ historySignal?: number; onTitle?: (title: string) => void; onExit?: () => void }) {
  const t = useTheme()
  const clientOf = () => { try { return machineId ? clientFor(machineId) : threadClientOrNull(threadId) } catch { return null } }
  const awayError = () => new OfflineError(machineId ?? '', false, offlineSentence(machineId ? machineHub().set.displayName(machineId) : 'This computer'))
  const palette = t.terminalOverride ?? terminalPalette(t.variant)
  const { renderer } = useGpuix()
  const host = useRef<PublicInstance | null>(null), list = useRef<PublicInstance | null>(null)
  // Keystrokes, pastes and the program's own query replies share one ordered stream (see inputStream.ts).
  const input = useRef<InputStream | null>(null)
  // A failed write toasts once per outage (#495), not once per keystroke; see writeNotice.ts.
  const writeNotice = useRef<WriteNotice | null>(null)
  const model = useMemo(() => new VT(info.cols, info.rows, 24_000, 6_000_000, response => { input.current?.push(Buffer.from(response)) }), [info.id])
  model.colors = terminalColors(t.variant, t.surface, t.terminalOverride)
  model.blinkOption = true // the desktop terminal sets `cursorBlink: true`
  const [version, update] = useState(0)
  const [error, setError] = useState<Error | null>(null)
  const [exit, setExit] = useState<number | null>(info.alive ? null : info.exit_code ?? 0)
  const [range, setRange] = useState({ start: 0, end: 48 })
  const follow = useRef(true)
  const [selection, setSelection] = useState<TerminalSelection | null>(null)
  const selecting = useRef(false)
  const wheelDelta = useRef(0), arrowDelta = useRef(0)
  const [focused, setFocused] = useState(false)
  // A pending paste is dropped on blur, window hide, or unmount (see pasteGuard.ts).
  const pasteGuard = useMemo(() => createPasteGuard(), [])
  useEffect(() => {
    const visibility = onWindowVisibility(shown => { if (!shown) pasteGuard.invalidate() })
    return () => { visibility(); pasteGuard.invalidate() }
  }, [pasteGuard])
  // A terminal that unmounts while focused would otherwise hold the count up.
  useEffect(() => () => { if (model.focused) { model.focused = false; noteTerminalFocus(false) } }, [model])
  const [blinkOn, setBlinkOn] = useState(true)
  const titleRef = useRef(onTitle); titleRef.current = onTitle
  const exitRef = useRef(onExit); exitRef.current = onExit
  const lines = model.mouseTracking ? model.screen : model.lines()
  const selectCell = useCallback((pressed: Line, column: number, begin: boolean, end: boolean, clicks: number, shift: boolean, rows = 0) => {
    const all = model.mouseTracking ? model.screen : model.lines()
    const line = rows ? all[Math.max(0, Math.min(all.length - 1, all.indexOf(pressed) + rows))] ?? pressed : pressed
    if (begin) {
      follow.current = false
      const index = all.indexOf(line)
      if (clicks >= 3) { selecting.current = false; setSelection(lineRange(all, index, model.cols)); return }
      if (clicks === 2) { selecting.current = false; setSelection(wordRange(all, index, column, model.cols)); return }
      selecting.current = true
      setSelection(previous => shift && previous ? { ...previous, head: { line: line.id, column } } : { anchor: { line: line.id, column }, head: { line: line.id, column } })
    } else if (selecting.current) setSelection(previous => previous ? { ...previous, head: { line: line.id, column } } : null)
    if (end) selecting.current = false
  }, [model])
  const [search, setSearch] = useState<string | null>(null)
  // Command history (#113): a keyboard-first palette over this machine's recorded commands.
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyQuery, setHistoryQuery] = useState('')
  const [historyScope, setHistoryScope] = useState<'project' | 'all'>('project')
  const [historyFailures, setHistoryFailures] = useState(false)
  const [historyEntries, setHistoryEntries] = useState<CommandHistoryEntry[]>([])
  const [historyIndex, setHistoryIndex] = useState(0)
  const [historyError, setHistoryError] = useState<Error | null>(null)
  const [historyTotal, setHistoryTotal] = useState<{ total: number; cap: number } | null>(null)
  const [historySettled, setHistorySettled] = useState<string | null>(null)
  const historyKey = JSON.stringify([info.id, machineId, threadId, historyScope, historyFailures, historyQuery.trim()])
  const historyEmpty = historyQuery.trim() || historyFailures ? 'No commands match.' : 'No commands recorded yet. Commands you run in Koko terminals appear here.'
  const historyAnnouncement = historySpoken({ query: historyQuery, failures: historyFailures, pending: historySettled !== historyKey, failed: historyError !== null, count: historyEntries.length, emptyText: historyEmpty })
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  // A selection that looks like it holds a secret (#104): held here, not staged, until the person says so.
  const [secretHold, setSecretHold] = useState<{ intent: 'explain' | 'fix'; text: string; provider: string } | null>(null)
  // A suggested command inserted at this prompt without running (#104): marked
  // by the bar below until the line is edited or run. The insert happens from
  // the transcript, so the marker arrives through the shared registry.
  const [suggestion, setSuggestion] = useState<string | null>(() => suggestionFor(info.id))
  useEffect(() => {
    setSuggestion(suggestionFor(info.id))
    return onSuggestionChange(() => setSuggestion(suggestionFor(info.id)))
  }, [info.id])
  const [match, setMatch] = useState(-1)
  const find = (query: string, backwards = false, from = match) => {
    setSearch(query)
    const rows = model.lines(), needle = query.toLocaleLowerCase()
    if (!needle) { setMatch(-1); return }
    for (let step = 1; step <= rows.length; step++) {
      const index = ((from < 0 ? (backwards ? 0 : -1) : from) + (backwards ? -step : step) + rows.length * 2) % rows.length
      if (rows[index]!.chars.map(c => c === '\0' ? ' ' : c).join('').toLocaleLowerCase().includes(needle)) {
        follow.current = false; setMatch(index)
        setRange({ start: Math.max(0, index - 4), end: Math.min(rows.length, index + model.rows + 4) })
        if (list.current) renderer?.scrollToItem?.(list.current.id, index)
        return
      }
    }
    setMatch(-1)
  }
  const send = (text: string, encoding: 'utf8' | 'latin1' = 'utf8') => { if (text) input.current?.push(Buffer.from(text, encoding)) }
  const openHistory = useCallback(() => { setHistoryOpen(true); setHistoryQuery(''); setHistoryIndex(0); setHistorySettled(null) }, [])
  useEffect(() => { if (historySignal > 0) openHistory() }, [historySignal, openHistory])
  useEffect(() => {
    if (!historyOpen) return
    const client = clientOf()
    if (!client) { setHistoryError(awayError()); return }
    let live = true
    const key = historyKey
    const timer = setTimeout(() => {
      void client.call('terminals.history.list', {
        ...(historyQuery.trim() ? { query: historyQuery.trim() } : {}),
        ...(historyScope === 'project' && threadId ? { thread_id: threadId } : {}),
        failures_only: historyFailures,
        limit: HISTORY_LIMIT,
      }).then(result => {
        if (!live) return
        setHistoryEntries(result.entries); setHistoryTotal({ total: result.total, cap: result.cap }); setHistoryError(null); setHistoryIndex(0); setHistorySettled(key)
      }).catch(e => { if (live) setHistoryError(asError(e)) })
    }, 120)
    return () => { live = false; clearTimeout(timer) }
  }, [historyOpen, historyQuery, historyScope, historyFailures, info.id, machineId, threadId])
  const closeHistory = () => { setHistoryOpen(false); if (host.current) renderer?.focusElement?.(host.current.id) }
  const pickHistory = (entry: CommandHistoryEntry | undefined, run: boolean) => {
    if (!entry || exit !== null) return
    follow.current = true
    clearSuggestion(info.id)
    send(run ? runText(entry) : insertText(entry))
    closeHistory()
  }
  useEffect(() => {
    // A fresh notice per terminal: switching tabs starts a new outage budget. The toast names the
    // failure; it replaces the inline error line for writes, so the failure is never shown twice.
    const notice = createWriteNotice(e => toastProblem(e, { action: 'send that input to the terminal' }))
    writeNotice.current = notice
    const stream = createInputStream(data => {
      const client = clientOf()
      if (!client) return Promise.reject(awayError())
      return client.call('terminals.input', { terminal_id: info.id, data }).then(result => { notice.recovered(); return result })
    }, e => notice.failed(e))
    input.current = stream
    return () => { stream.close(); if (input.current === stream) input.current = null; if (writeNotice.current === notice) writeNotice.current = null }
  }, [info.id, machineId, threadId])
  /** Fits the model and the pty to the pane; resolves when the daemon has the new size. */
  const fit = (): Promise<void> => {
    const bounds = host.current && renderer?.getElementBounds?.(host.current.id)
    if (!bounds) return Promise.resolve()
    const { cols, rows } = fitTerminal(bounds.width, bounds.height, CELL, ROW)
    if (cols === model.cols && rows === model.rows) return Promise.resolve()
    model.resize(cols, rows); update(v => v + 1)
    return Promise.resolve(clientOf()?.call('terminals.resize', { terminal_id: info.id, cols: model.cols, rows: model.rows })).then(() => {}, e => { setError(asError(e)) })
  }
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout> | undefined, syncGuard: ReturnType<typeof setTimeout> | undefined, closing: ReturnType<typeof setTimeout> | undefined
    const decoder = new Utf8ToUtf32()
    const client = clientOf()
    if (!client) { setError(awayError()); return }
    model.titleChanged = title => { const short = shortTitle(title); if (short) titleRef.current?.(short) }
    const changed = () => {
      // Synchronized output (DECSET 2026) holds the picture until the program finishes its update, for at most a second.
      if (model.synchronizedOutput) { if (!syncGuard) syncGuard = setTimeout(() => { syncGuard = undefined; model.synchronizedOutput = false; if (live) update(v => v + 1) }, 1000); return }
      if (syncGuard) { clearTimeout(syncGuard); syncGuard = undefined }
      if (!timer && isWindowVisible()) timer = setTimeout(() => { timer = undefined; if (live) update(v => v + 1) }, OUTPUT_MS)
    }
    const output = client.onNotification('terminal.output', params => { const output = params as TerminalOutputNotification; if (output.terminal_id === info.id) { model.write(decoder.decodeString(Buffer.from(output.data, 'base64')), output.replay === true); changed() } })
    const exited = client.onNotification('terminal.exited', params => {
      const event = params as TerminalExitedNotification
      if (event.terminal_id !== info.id) return
      model.write(`\r\n\x1b[2m[process exited${event.exit_code != null ? ` with ${event.exit_code}` : ''}]\x1b[0m\r\n`)
      clearSuggestion(info.id)
      setExit(event.exit_code ?? 0); update(v => v + 1)
      // A tab whose program ended closes itself.
      if (exitRef.current) closing = setTimeout(() => { if (live) exitRef.current?.() }, 600)
    })
    // The pty takes the pane's size before the replay starts, so the scrollback is drawn at the width it is shown at (a replay at
    // the old width, resized afterwards, scrambled lines on a remote terminal).
    const attach = () => fit().then(() => client.call('terminals.subscribe', { terminal_id: info.id, replay: true })).then(() => { if (live) { void fit(); update(v => v + 1); if (host.current) renderer?.focusElement?.(host.current.id) } }).catch(e => { if (live) setError(asError(e)) })
    // The daemon dropped output for this client: start over from its replay.
    const lagged = client.onNotification('terminal.lagged', params => { if ((params as { terminal_id: string }).terminal_id === info.id) { model.write('\x1bc'); void attach() } })
    // The daemon keeps a terminal's subscription per connection: after a reconnect a screen that stays mounted (the sign-in sheets'),
    // would get no more output and look dead. Subscribe again from the replay, as after a lag.
    let dropped = false
    const status = client.onStatus(s => { if (s !== 'open') dropped = true; else if (dropped) { dropped = false; writeNotice.current?.recovered(); model.write('\x1bc'); void attach() } })
    const visibility = onWindowVisibility(shown => { if (shown) { update(v => v + 1); fit() } else { clearTimeout(timer); timer = undefined } })
    void attach()
    return () => { live = false; clearTimeout(timer); clearTimeout(syncGuard); clearTimeout(closing); output(); exited(); lagged(); status(); visibility(); void client.call('terminals.unsubscribe', { terminal_id: info.id }).catch(() => {}) }
  }, [info.id, model])
  useEffect(() => {
    if (!renderer || !host.current) return
    return observeElementBounds(renderer, host.current.id, event => { if (event.rect) fit() })
  }, [renderer, model])
  // The cursor blinks only while the terminal has focus, the window shows and motion is allowed; typing restarts it solid.
  const blink = (model.cursorBlink ?? model.blinkOption) && focused && !REDUCED_MOTION && model.cursorVisible
  const [restart, setRestart] = useState(0)
  useEffect(() => {
    setBlinkOn(true)
    if (!blink) return
    let on = true
    const timer = setInterval(() => { if (!isWindowVisible()) return; on = !on; setBlinkOn(on) }, BLINK_MS)
    return () => clearInterval(timer)
  }, [blink, restart])
  const indexedSelection = selectionByIndex(lines, selection)
  useEffect(() => { if (follow.current && list.current) { setRange({ start: Math.max(0, lines.length - model.rows - 8), end: lines.length }); renderer?.scrollToItem?.(list.current.id, Math.max(0, lines.length - model.rows)) } }, [version])
  const start = Math.min(range.start, Math.max(0, lines.length - 1)), end = Math.min(lines.length, Math.max(start + 1, range.end))
  const paste = () => void pasteGuard.run(
    () => readClipboardText(),
    (stdout) => {
      // xterm.js turns pasted newlines into carriage returns.
      follow.current = true; clearSuggestion(info.id); send(terminalPaste(stdout.replace(/\r?\n/g, '\r'), model.bracketedPaste))
    },
    (error) => setError(asError(error)),
  )
  const machines = useMachines()
  const pasteFrom = (source: SendTarget) => void pasteGuard.run(
    (stale) => readClipboardFrom(source, stale),
    (text) => { if (text !== null) { follow.current = true; clearSuggestion(info.id); send(terminalPaste(text.replace(/\r?\n/g, '\r'), model.bracketedPaste)) } },
  )
  const copy = () => { const text = selectedText(model.lines(), selection, model.cols); if (text) copyText(text) }
  // Explain / fix (#104): stage the selection as a chip in this thread's draft with the ask preset.
  // Nothing is sent and nothing runs; the person reviews the exact chip (it expands) and sends it.
  const stageAsk = async (intent: 'explain' | 'fix', text: string) => {
    if (!threadId) return
    let command: string | undefined, exitCode: number | null | undefined, cwd = info.cwd
    try {
      const client = clientOf()
      const result = client ? await client.call('terminals.history.list', { thread_id: threadId, failures_only: false, limit: 100 }) : null
      const latest = result?.entries.find(entry => entry.terminal_id === info.id)
      if (latest) { command = latest.display_command; exitCode = latest.exit_code; cwd = latest.cwd || cwd }
    } catch { /* history is context, not a requirement */ }
    const chip = makeTerminalQuote(crypto.randomUUID(), threadId as ThreadId, { intent, cwd, command, exitCode }, text)
    if (!chip) return
    insertQuoteIntoComposer(`thread:${threadId}`, chip)
    toast(`${intent === 'explain' ? 'Explain' : 'Fix'} added to the draft${chip.truncated ? ` (truncated, ${chip.terminal!.omittedChars} character${chip.terminal!.omittedChars === 1 ? '' : 's'} omitted)` : ''}, review and send when ready`)
  }
  const ask = (intent: 'explain' | 'fix') => {
    if (!threadId) return
    const text = selectedText(model.lines(), selection, model.cols)
    if (!text.trim()) return
    const secret = findSecret(text)
    if (secret) { setSecretHold({ intent, text, provider: secret.provider }); return }
    void stageAsk(intent, text)
  }
  // ⌘⇧C (#332) reads the focused terminal's selection from here: native text selection never sees terminal cells.
  useEffect(() => {
    if (focused) publishTerminalSelection(selection ? selectedText(model.lines(), selection, model.cols) : null)
  }, [focused, selection, model, version])
  useEffect(() => () => publishTerminalSelection(null), [])
  const cursorLine = (model.alternate || model.mouseTracking ? 0 : model.history.length) + model.y
  // Screen readers get the visible lines as navigable text (the mirror below)
  // plus a polite announcement of newly completed lines, coalesced so bulk
  // output announces its tail once. The watermark starts past the replay, so
  // opening or switching tabs never re-announces old output; focus never moves.
  const [announcement, setAnnouncement] = useState('')
  const announcedUpTo = useRef<number | null>(null)
  const pendingAnnouncement = useRef<string[]>([])
  const announcementTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // The line being typed, exposed on the textbox for reading on demand. It
  // is a description, not a live region, so typing never announces.
  const caret = caretLine(lines, model.alternate || model.mouseTracking ? model.y : cursorLine, model.x, model.pens)
  // Up or Down at a shell prompt: remember the line before the keypress and
  // announce the recalled line once the shell redraws it, not on the key
  // itself, or the previous line would be spoken. Full-screen programs
  // (alternate screen, mouse tracking) keep their current behavior.
  const pendingRecall = useRef<{ at: number; before: CaretLine } | null>(null)
  const recallTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    const completed = newCompletedLines(lines, cursorLine, announcedUpTo.current ?? Number.MAX_SAFE_INTEGER, model.pens)
    if (announcedUpTo.current === null) {
      announcedUpTo.current = lines.reduce((max, line) => Math.max(max, line.id), 0)
    } else {
      announcedUpTo.current = completed.watermark
      if (completed.texts.length) {
        pendingAnnouncement.current.push(...completed.texts)
        clearTimeout(announcementTimer.current)
        announcementTimer.current = setTimeout(() => {
          setAnnouncement(announcementText(pendingAnnouncement.current))
          pendingAnnouncement.current = []
        }, 600)
      }
    }
    const recall = pendingRecall.current
    if (!recall) return
    // A recall the shell never answered expires, so later typing or output
    // is not mistaken for it.
    if (Date.now() - recall.at > 1500) { pendingRecall.current = null; return }
    if (!recalledAnnouncement(recall.before, caret)) return
    // The redraw can arrive in pieces; announce the settled line once.
    clearTimeout(recallTimer.current)
    recallTimer.current = setTimeout(() => {
      pendingRecall.current = null
      const now = model.mouseTracking ? model.screen : model.lines()
      const text = caretLine(now, model.alternate || model.mouseTracking ? model.y : model.history.length + model.y, model.x, model.pens).text
      if (text) setAnnouncement(text)
    }, 120)
  }, [version])
  useEffect(() => () => { clearTimeout(announcementTimer.current); clearTimeout(recallTimer.current) }, [])
  const readableLines = visibleTerminalLines(lines.slice(start, end), model.pens)
  const press = useCallback(() => { if (host.current) renderer?.focusElement?.(host.current.id) }, [renderer])
  // Re-opening this thread returns focus here when this terminal is the
  // surface on top, or held focus right before the sidebar press (#771).
  useEffect(() => registerTerminalFocus(info.id, press), [info.id, press])
  const reportMouse = (line: Line, column: number, event: EventPayload, kind: TerminalMouseEvent['kind'], rows = 0) => {
    if (kind === 'wheel' && model.alternate && !model.mouseTracking && !event.modifiers?.shift) {
      // xterm.js: in the alternate buffer the wheel moves the cursor, three lines a notch, in bursts the trackpad softens.
      const pixels = event.precise ? (event.deltaY ?? 0) : (event.deltaY ?? 0) * 20
      let amount = pixels / ROW
      if (Math.abs(pixels) < 50) amount *= 0.3
      arrowDelta.current += amount
      const count = Math.min(20, Math.floor(Math.abs(arrowDelta.current)))
      arrowDelta.current %= 1
      if (count && exit === null) send((model.applicationCursor ? '\x1bO' : '\x1b[') .concat(pixels > 0 ? 'B' : 'A').repeat(count))
      return true
    }
    const row = Math.max(0, Math.min(model.rows - 1, model.screen.indexOf(line) + rows))
    const text = terminalMouse({ kind, column: Math.min(column, model.cols - 1), row, button: kind === 'move' ? event.pressedButton : event.button, deltaY: event.deltaY, modifiers: event.modifiers, px: (event.x ?? 0), py: (event.y ?? 0) }, model)
    if (text && exit === null) {
      let count = 1
      if (kind === 'wheel') {
        // The pinned native bridge reports pixels in both modes; line-based
        // wheel deltas are multiplied by its 20px default line height.
        wheelDelta.current += (event.deltaY ?? 0) / (event.precise ? ROW : 20)
        count = Math.min(20, Math.floor(Math.abs(wheelDelta.current)))
        wheelDelta.current -= Math.sign(wheelDelta.current) * count
      }
      if (count) send(text.repeat(count), model.mouseSgr ? 'utf8' : 'latin1')
      return true
    }
    return false
  }
  // Unfocused, xterm.js draws `cursorInactiveStyle: 'outline'` (a 1px box inside the cell) and does not blink.
  const shape = focused ? model.cursorShape ?? 'bar' : 'outline'
  const cursorVisible = model.cursorVisible && model.cursorInitialized && exit === null && (!focused || blinkOn)
  const renderLine = (line: Line, index: number) => <TerminalLine key={line.id} line={line} revision={line.revision} model={model} palette={palette} surface={t.surface} selectionColor={palette.selection} successColor={t.green} failureColor={t.red} cursorColor={model.cursorOverride ? `rgb(${model.cursorOverride.join(',')})` : palette.cursor} selection={selectionColumns(indexedSelection, index, model.cols)} selectCell={selectCell} reportMouse={reportMouse} press={press} cursorShape={shape} cursor={cursorVisible && index === cursorLine ? Math.min(model.x, model.cols - 1) : -1} />
  return <>
    <ErrorLine error={error} action="keep the terminal running" machine={machineId ? machines.find(m => m.machineId === machineId)?.name : undefined} />
    {historyOpen && <div testId="terminal-history-panel" style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6, flexShrink: 0, borderBottomWidth: 1, borderColor: t.border }}>
      <div testId="terminal-history-announcer" role="status" aria-live="polite" aria-label={historyAnnouncement} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, overflow: 'hidden', pointerEvents: 'none' }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <TextField testId="terminal-history-search" autoFocus label="Search command history" value={historyQuery} placeholder="Search command history…" onChange={setHistoryQuery}
          onSubmit={() => pickHistory(historyEntries[historyIndex], false)}
          onKeyDown={e => {
            if (e.key === 'escape') closeHistory()
            else if (e.key === 'down') { e.preventDefault(); setHistoryIndex(i => Math.min(historyEntries.length - 1, i + 1)) }
            else if (e.key === 'up') { e.preventDefault(); setHistoryIndex(i => Math.max(0, i - 1)) }
            else if (e.key === 'enter' && e.modifiers?.shift) { e.preventDefault(); pickHistory(historyEntries[historyIndex], true) }
          }} shell={{ flexGrow: 1 }} />
        <Button testId="terminal-history-scope" variant="ghost" size="sm" onClick={() => setHistoryScope(s => s === 'project' ? 'all' : 'project')}>{historyScope === 'project' ? 'This project' : 'All projects'}</Button>
        <Button testId="terminal-history-failures" variant={historyFailures ? 'primary' : 'ghost'} size="sm" onClick={() => setHistoryFailures(v => !v)}>Failures</Button>
        <Button variant="ghost" size="sm" onClick={closeHistory}>Close</Button>
      </div>
      {historyError ? <div role="alert"><Label color={t.red} size={11}>History could not be read: {historyError.message}</Label></div>
        : historyEntries.length === 0 ? <Label color={t.textSecondary} size={11}>{historyEmpty}</Label>
        : <div testId="terminal-history-list" style={{ display: 'flex', flexDirection: 'column', maxHeight: 220, overflow: 'auto' }}>
          {historyEntries.map((entry, index) => {
            const badge = exitBadge(entry)
            return <div key={entry.id} testId={`terminal-history-entry-${entry.id}`} onClick={() => pickHistory(entry, false)} style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 6, paddingRight: 6, paddingTop: 4, paddingBottom: 4, borderRadius: 6, cursor: 'pointer', backgroundColor: index === historyIndex ? t.selected : undefined }}>
              <Label color={badge.tone === 'ok' ? t.green : badge.tone === 'failed' ? t.red : t.textTertiary} size={10} style={{ flexShrink: 0, minWidth: 64 }}>{badge.label}</Label>
              <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
                <Label color={t.text} size={12} style={{ fontFamily: FONT, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{entry.display_command}</Label>
                <Label color={t.textTertiary} size={10}>{historyMeta(entry)}</Label>
              </div>
              <Button testId={`terminal-history-run-${entry.id}`} variant="ghost" size="sm" onClick={() => pickHistory(entry, true)}>Run</Button>
            </div>
          })}
        </div>}
      <Label color={t.textTertiary} size={10}>Enter inserts without running · Shift+Enter or Run runs it{historyTotal ? ` · ${historyTotal.total} of ${historyTotal.cap} kept on this machine` : ''}</Label>
    </div>}
    {suggestion && exit === null && <div testId="terminal-suggestion" style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6, flexShrink: 0, borderBottomWidth: 1, borderColor: t.border }}>
      <Label color={t.text} size={12} style={{ flexGrow: 1 }}>Suggested command at the prompt, not run. Edit it, or press Enter to run it.</Label>
    </div>}
    {secretHold && <div testId="terminal-secret-hold" style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6, flexShrink: 0, borderBottomWidth: 1, borderColor: t.border }}>
      <Label color={t.text} size={12} style={{ flexGrow: 1 }}>This selection looks like it contains {secretHold.provider === 'a key' || secretHold.provider === 'a private key' || secretHold.provider === 'a JWT' || secretHold.provider === 'a service URL' ? secretHold.provider : `a ${secretHold.provider} key`}. It has not been added to the draft or sent anywhere.</Label>
      <Button testId="terminal-secret-cancel" variant="ghost" size="sm" onClick={() => setSecretHold(null)}>Cancel</Button>
      <Button testId="terminal-secret-anyway" variant="primary" size="sm" onClick={() => { const hold = secretHold; setSecretHold(null); void stageAsk(hold.intent, hold.text) }}>Add to draft anyway</Button>
    </div>}
    {search !== null && <div style={{ display: 'flex', alignItems: 'center', height: 32, gap: 4, paddingLeft: 8 }}>
      <TextField testId="terminal-search" autoFocus label="Search terminal scrollback" value={search} placeholder="Search scrollback…" onChange={v => { find(v, false, -1) }} onSubmit={() => find(search)} onKeyDown={e => { if (e.key === 'escape') { setSearch(null); if (host.current) renderer?.focusElement?.(host.current.id) } }} shell={{ flexGrow: 1 }} />
      <div testId="terminal-search-count" role="status" aria-live="polite" aria-label={terminalSearchSpoken(search, match)} style={{ display: 'flex', flexShrink: 0 }}><Label color={t.textSecondary} size={10}>{match < 0 ? 'No match' : `Line ${match + 1}`}</Label></div><Button variant="ghost" size="sm" label="Previous match" onClick={() => find(search, true)}>↑</Button><Button variant="ghost" size="sm" label="Next match" onClick={() => find(search)}>↓</Button><Button variant="ghost" size="sm" onClick={() => setSearch(null)}>Close</Button>
    </div>}
    {/* The readable mirror: visible lines in order for screen-reader navigation, and the live announcer. Visually hidden; the drawn grid below is hidden from readers so lines are not read twice. */}
    <div testId="terminal-output" role="log" aria-label="Terminal output" style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, overflow: 'hidden', pointerEvents: 'none' }}>
      {readableLines.map(line => <text key={line.id}>{line.text || ' '}</text>)}
    </div>
    <div testId="terminal-announcer" role="status" aria-live="polite" aria-label={announcement} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, overflow: 'hidden', pointerEvents: 'none' }} />
    <div ref={host} testId="terminal-screen" tabIndex={0} role="textbox" aria-label="Terminal" aria-description={`Current line: ${caret.text || 'blank'}, caret offset ${caret.offset}`}
      onFocus={() => { if (!model.focused) noteTerminalFocus(true); noteTerminalFocused(info.id, threadId ?? null); model.focused = true; model.cursorInitialized = true; setFocused(true); if (model.focusReporting) send('\x1b[I') }}
      onBlur={() => { pasteGuard.invalidate(); if (model.focused) noteTerminalFocus(false); model.focused = false; setFocused(false); if (model.focusReporting) send('\x1b[O') }}
      onAuxClick={e => { if ((!model.mouseTracking || e.modifiers?.shift) && (e.isRightClick || e.button === 2)) setMenuAt({ x: e.x ?? 0, y: e.y ?? 0 }) }}
      onMouseUp={() => { selecting.current = false }} onMouseDownOutside={() => { selecting.current = false }}
      // Wheel routes from the whole surface, scrollbar strip and padding included, not only from a row: the strip is part of the terminal, and a dead strip reads as a frozen program. The reported cell clamps to the grid edge. Native scrollback scrolling and scrollbar dragging stay with the list.
      onScroll={e => { const bounds = host.current && renderer?.getElementBounds?.(host.current.id); const cell = terminalWheelCell(bounds && e.x !== undefined ? e.x - bounds.x - PAD_X : 0, bounds && e.y !== undefined ? e.y - bounds.y - PAD_TOP : 0, CELL, ROW, model.cols, model.rows); const line = model.screen[cell.row]; if (line) reportMouse(line, cell.column, e, 'wheel') }}
      onClick={() => { if (host.current) renderer?.focusElement?.(host.current.id); fit() }}
      onKeyDown={e => {
        const action = terminalViewportKey(e)
        if (action === 'selectall') { setSelection(allRange(model.lines(), model.cols)); return }
        if (action === 'pageup' || action === 'pagedown') { follow.current = false; const at = Math.max(0, Math.min(lines.length - 1, (range.start + (action === 'pageup' ? -model.rows : model.rows)))); if (list.current) renderer?.scrollToItem?.(list.current.id, at); return }
        const command = terminalCommand(e)
        if (command === 'copy') copy(); else if (command === 'paste') paste(); else if (command === 'find') setSearch(''); else if (command === 'history') openHistory(); else if (command === 'explain') ask('explain'); else if (command === 'fix') ask('fix'); else if (command === 'latest') { follow.current = true; update(v => v + 1) }
        // ⌘ never reaches the shell (off macOS that is the Windows / Super key).
        if (command || e.modifiers?.cmd) return
        const text = terminalKey(e, model.applicationCursor)
        if (text !== null) {
          e.preventDefault() /* Tab belongs to the shell, not window focus navigation */
          // Plain Up or Down recalls history at a shell prompt; the redraw
          // that follows is announced for screen readers (see above).
          if ((e.key === 'up' || e.key === 'down') && !e.modifiers?.shift && !e.modifiers?.alt && !e.modifiers?.ctrl && !model.alternate && !model.mouseTracking && exit === null) pendingRecall.current = { at: Date.now(), before: caret }
          // Editing or running the line ends the suggestion marker (#104); moving the caret keeps it.
          if (keyEndsSuggestion(e)) clearSuggestion(info.id)
          follow.current = true; setSelection(null); setRestart(n => n + 1); send(text)
        }
      }}
      style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, paddingLeft: PAD_X, paddingRight: PAD_X, paddingTop: PAD_TOP, paddingBottom: PAD_BOTTOM, backgroundColor: t.content }}>
      {model.mouseTracking ? <div aria-hidden testId="terminal-mouse-screen" style={{ display: 'flex', flexDirection: 'column', height: model.rows * ROW, flexShrink: 1, minHeight: 0, overflow: 'hidden' }}>{lines.map(renderLine)}</div> : <virtual-list aria-hidden ref={list} testId="terminal-lines" itemCount={lines.length} windowStart={start} estimatedItemHeight={ROW} overdraw={ROW * 4} onVisibleRange={e => { const a = e.startIndex ?? 0, b = e.endIndex ?? a + 40; setRange(old => old.start === Math.max(0, a - 4) && old.end === Math.min(lines.length, b + 4) ? old : { start: Math.max(0, a - 4), end: Math.min(lines.length, b + 4) }); follow.current = b >= lines.length - 1 }} style={{ height: model.rows * ROW, flexShrink: 1, minHeight: 0, width: '100%' }}>
        {lines.slice(start, end).map((line, i) => renderLine(line, start + i))}
      </virtual-list>}
    </div>
    {menuAt && <ContextMenu at={menuAt} onClose={() => setMenuAt(null)} testId="terminal-menu">
      <MenuItem id="find" testId="terminal-find" label="Find" shortcut={SHORTCUT.terminalFind} onSelect={() => setSearch('')} />
      <MenuItem id="history" testId="terminal-history-menu" label="Command history" shortcut={SHORTCUT.terminalHistory} onSelect={openHistory} />
      <MenuItem id="copy" testId="terminal-copy" label="Copy" shortcut={SHORTCUT.terminalCopy} onSelect={copy} />
      <MenuItem id="explain" testId="terminal-explain" label="Explain this" shortcut={SHORTCUT.terminalExplain} disabled={!threadId || !selectedText(model.lines(), selection, model.cols).trim()} onSelect={() => ask('explain')} />
      <MenuItem id="fix" testId="terminal-fix" label="Fix this command" shortcut={SHORTCUT.terminalFix} disabled={!threadId || !selectedText(model.lines(), selection, model.cols).trim()} onSelect={() => ask('fix')} />
      <MenuItem id="paste" label="Paste" shortcut={SHORTCUT.terminalPaste} disabled={exit !== null} onSelect={paste} />
      {clipboardSources(machines).length > 0 && <MenuSub id="paste-from" label="Paste from…" testId="terminal-paste-from" width={216} disabled={exit !== null}>
        {clipboardSources(machines).map((source) => <MenuItem key={source.machineId} id={`paste-from-${source.machineId}`} testId={`terminal-paste-from-${source.machineId}`} iconNode={<MachineBadge glyph={glyphOfMachine(source.machineId)} size={16} />} label={source.name} disabled={exit !== null} onSelect={() => pasteFrom(source)} />)}
      </MenuSub>}
      <MenuItem id="latest" testId="terminal-bottom" label="Scroll to latest" shortcut={SHORTCUT.terminalLatest} onSelect={() => { follow.current = true; update(v => v + 1) }} />
    </ContextMenu>}
  </>
}
void parseCss
