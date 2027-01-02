// Another computer's screen over the whole window: its picture, this keyboard and mouse as that computer's own, and one bar
// with what a person needs around it. While the picture has the keyboard every key goes there; F6 gives it back to the bar.
import { useGpuix, type EventPayload, type ImgInstance, type PublicInstance, type StyleDesc } from '@gpuix/react'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { placeOnScreen, screenBox, specialKeys, type ScreenView } from '../../../../packages/koko-client/src/screenLive.ts'
import { ScreenLink, screenCaller, type ScreenLinkState } from '../../../../packages/koko-client/src/screenLink.ts'
import type { ScreenPointerShape, ScreenQuality } from '../../../../packages/koko-client/src/types.ts'
import { PopupLayer } from '../composer/Menu.tsx'
import { glyph as glyphOf, Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { clientFor, useMachines } from '../machines/index.ts'
import { MachineBadge } from '../sidebar/MachineBadge.tsx'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { Menu, MenuItem, MenuLabel, MenuSeparator, Tip } from '../nav/overlay.tsx'
import { TITLEBAR } from '../nav/TitleBar.tsx'
import { useWindowControlsLayout, WindowControls } from '../nav/WindowControls.tsx'
import { readClipboardText, writeClipboardText } from '../platform/os.ts'
import { describe } from '../problems/describe.ts'
import { toastProblem } from '../problems/toast.ts'
import { noteFullscreenLayer } from '../shell/fullscreenLayer.ts'
import { toast } from '../shell/toasts.tsx'
import { noteTerminalFocus } from '../terminal/focus.ts'
import { Label, useTheme } from '../ui.tsx'
import { screenKey, modifiersOf } from './keys.ts'
import { closeScreen, useViewedScreen } from './store.ts'
import { cells, TileBoard } from './tiles.ts'

const FULL_SCREEN = glyphOf('full-screen'), EXIT_FULL = glyphOf('arrow-shrink-02')
const BUTTONS = ['left', 'middle', 'right'] as const
/** A mouse wheel's notch is three lines of 20 here and 100 for the other computer. */
const NOTCH = 100 / 60
/** A window being resized asks for its new size once it rests. */
const RESIZE_REST_MS = 150
/** Behind and around the picture, in both themes: a screen is seen best against black. */
const BACKDROP = '#0b0b0b'
/** Full screen: how close to the top edge brings the bar back. */
const REVEAL = 3
/** Above the view itself, like a menu in a dialog. */
const MENU_PRIORITY = 7

const CURSORS: Partial<Record<ScreenPointerShape, StyleDesc['cursor']>> = {
  text: 'text', hand: 'pointer', cross: 'crosshair', move: 'move', resize_left_right: 'ew-resize', resize_up_down: 'ns-resize', blocked: 'not-allowed',
}
const QUALITIES: { value: ScreenQuality; label: string }[] = [
  { value: 'auto', label: 'Automatic' }, { value: 'sharp', label: 'Always sharp' }, { value: 'light', label: 'Use less data' },
]

/** Mount once, over the app. */
export function ScreenViewer() {
  const machineId = useViewedScreen()
  return machineId ? <Viewer key={machineId} machineId={machineId} /> : null
}

function Viewer({ machineId }: { machineId: string }) {
  const { renderer } = useGpuix()
  const machine = useMachines().find((row) => row.machineId === machineId)
  const [name] = useState(machine?.name ?? 'the other computer')
  const [board] = useState(() => new TileBoard((id, bytes) => renderer?.setImage?.(id, bytes)))
  const [link] = useState(() => new ScreenLink(screenCaller(() => clientFor(machineId)), name, (picture) => board.show(picture), (error) => {
    const view = describe(error, { action: `connect to ${name}`, machine: name })
    return { title: view.title, hint: view.body }
  }))
  const state = useSyncExternalStore(link.subscribe, link.state)
  const size = useNativeWindowSize()
  const full = isFullscreen(renderer)
  const [quality, setQuality] = useState<ScreenQuality>('auto')
  /** The person chose to only watch, though they may do more. */
  const [watching, setWatching] = useState(false)
  const driving = state.phase === 'live' && state.control && !watching

  const area = { x: 0, y: full ? 0 : TITLEBAR, width: size.width, height: Math.max(1, size.height - (full ? 0 : TITLEBAR)) }
  const density = size.scaleFactor || 1
  const view = useRef<Partial<ScreenView>>({})
  view.current = { width: Math.round(area.width * density), height: Math.round(area.height * density), quality }
  useEffect(() => {
    link.look(view.current)
    link.start()
    const off = onWindowVisibility((visible) => link.hide(!visible))
    if (!isWindowVisible()) link.hide(true)
    noteFullscreenLayer(true)
    return () => { off(); noteFullscreenLayer(false); link.close() }
  }, [link])
  useEffect(() => {
    const timer = setTimeout(() => link.look(view.current), RESIZE_REST_MS)
    return () => clearTimeout(timer)
  }, [link, area.width, area.height, density, quality])
  // Leaving also leaves the full screen this view turned on.
  const madeFull = useRef(false)
  useEffect(() => () => { if (madeFull.current && isFullscreen(renderer)) renderer?.toggleFullscreen?.() }, [renderer])
  const toggleFull = () => { madeFull.current = !full; renderer?.toggleFullscreen?.() }

  const layer = useRef<PublicInstance | null>(null), surface = useRef<PublicInstance | null>(null), bar = useRef<PublicInstance | null>(null)
  const captured = useRef(false)
  const setCaptured = (on: boolean) => { if (captured.current !== on) { captured.current = on; noteTerminalFocus(on) } }
  useEffect(() => () => setCaptured(false), [])
  // Koko's own shortcuts wait while the other computer has the keyboard.
  useEffect(() => addWindowKeyHandler(() => captured.current), [])
  const focusSurface = () => { if (surface.current) renderer?.focusElement?.(surface.current.id) }
  const focusBar = () => { if (bar.current) renderer?.focusElement?.(bar.current.id) }
  useEffect(() => { if (driving) focusSurface(); else focusBar() }, [driving])

  // Full screen hides the bar until the pointer reaches the top edge, or the keyboard is in it.
  const [barHeld, setBarHeld] = useState(false), [atTop, setAtTop] = useState(false), [menus, setMenus] = useState(0)
  const barShown = !full || !driving || barHeld || atTop || menus > 0
  const onMenu = useCallback((open: boolean) => setMenus((count) => Math.max(0, count + (open ? 1 : -1))), [])

  return <PopupLayer ref={layer as never} still material="none" position={{ x: 0, y: 0 }} priority={4} testId="screen-viewer" tabIndex={-1}
    onKeyDown={(event: EventPayload & { preventDefault?: () => void; stopPropagation?: () => void }) => {
      if (captured.current || !layer.current) return
      if (event.key === 'tab') {
        event.preventDefault?.()
        const move = event.modifiers?.shift ? renderer?.focusPreviousWithin : renderer?.focusNextWithin
        move?.call(renderer, layer.current.id)
      } else if (event.key === 'f6') {
        event.preventDefault?.(); event.stopPropagation?.()
        focusSurface()
      }
    }}
    style={{ position: 'relative', width: size.width, height: size.height, backgroundColor: BACKDROP, overflow: 'hidden' }}>
    <Surface link={link} state={state} board={board} name={name} area={area} density={density} driving={driving} surface={surface}
      onCapture={setCaptured} onLeaveKeys={() => { setBarHeld(true); setTimeout(focusBar) }} onTop={full ? setAtTop : undefined} />
    {state.phase !== 'live' && <Waiting state={state} name={name} area={area} onAgain={() => link.start()} />}
    {state.phase === 'live' && <Notes state={state} name={name} area={area} />}
    {barShown && <Bar bar={bar} link={link} state={state} name={name} glyph={machine?.glyph} full={full} watching={watching} quality={quality}
      onWatching={setWatching} onQuality={setQuality} onFull={toggleFull} onMenu={onMenu} onHeld={setBarHeld} onBack={() => setTimeout(focusSurface)} />}
  </PopupLayer>
}

/** Read on every render: a window only changes size with it, and that renders this. */
function isFullscreen(renderer: unknown): boolean {
  return !!(renderer as { getWindowChrome?: () => { fullscreen?: boolean } | null } | null)?.getWindowChrome?.()?.fullscreen
}

interface Area { x: number; y: number; width: number; height: number }

function Surface({ link, state, board, name, area, density, driving, surface, onCapture, onLeaveKeys, onTop }: {
  link: ScreenLink; state: ScreenLinkState; board: TileBoard; name: string; area: Area; density: number; driving: boolean
  surface: { current: PublicInstance | null }
  onCapture: (on: boolean) => void
  onLeaveKeys: () => void
  onTop?: (at: boolean) => void
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const { size, display, pointer, platform, displays } = state
  const picture = useMemo(() => {
    if (!size) return null
    const box = screenBox({ x: 0, y: 0, width: area.width, height: area.height }, size, Infinity)
    const snap = (value: number) => Math.round(value * density) / density
    return { ...box, x: snap(box.x), y: snap(box.y) }
  }, [size, area.width, area.height, density])
  const grid = useMemo(() => size && picture ? cells(size, picture, density) : [], [size, picture, density])
  /** The button being held, and where it was last: a release can come outside the picture, or never. */
  const held = useRef<{ button: number; x: number; y: number } | null>(null)
  const place = (event: EventPayload) => {
    const bounds = surface.current && renderer?.getElementBounds?.(surface.current.id)
    if (!bounds || !picture || event.x === undefined || event.y === undefined) return null
    return placeOnScreen({ ...picture, x: bounds.x + picture.x, y: bounds.y + picture.y }, event.x, event.y, !!held.current)
  }
  const letGo = () => {
    if (!held.current) return
    const { button, x, y } = held.current
    held.current = null
    link.act({ type: 'release', x, y, button: BUTTONS[button] ?? 'left' })
  }
  useEffect(() => { if (!driving) held.current = null }, [driving])
  const shownDisplay = displays.find((item) => item.id === display)
  /** How many of the other screen's pixels one point here covers. */
  const reach = shownDisplay && picture ? shownDisplay.width / Math.max(1, picture.width) : 1
  const input = driving ? {
    onFocus: () => onCapture(true),
    onBlur: () => { letGo(); onCapture(false) },
    onMouseDown: (event: EventPayload) => {
      if (surface.current) renderer?.focusElement?.(surface.current.id)
      letGo()
      const at = place(event)
      if (!at) return
      const button = event.button ?? 0, modifiers = modifiersOf(event.modifiers, platform)
      held.current = { button, ...at }
      link.act({ type: 'press', ...at, button: BUTTONS[button] ?? 'left', count: Math.min(3, Math.max(1, event.clickCount ?? 1)), ...(modifiers.length ? { modifiers } : {}) })
    },
    onMouseMove: (event: EventPayload) => {
      onTop?.(area.y === 0 && (event.y ?? REVEAL + 1) <= REVEAL)
      // Let go outside this window: nothing said so, but no button is down any more.
      if (held.current && event.pressedButton === undefined) letGo()
      const at = place(event)
      if (!at) return
      if (held.current) held.current = { ...held.current, ...at }
      link.act({ type: 'move', ...at })
    },
    onMouseUp: (event: EventPayload) => {
      const at = place(event)
      if (held.current && at) held.current = { ...held.current, ...at }
      letGo()
    },
    onScroll: (event: EventPayload) => {
      const at = place(event)
      if (!at) return
      const step = event.precise === false ? NOTCH : reach, modifiers = modifiersOf(event.modifiers, platform)
      // The window reports how far the content moves, the other computer how far to scroll.
      link.act({ type: 'wheel', ...at, dx: -(event.deltaX ?? 0) * step, dy: -(event.deltaY ?? 0) * step, ...(modifiers.length ? { modifiers } : {}) })
    },
    onKeyDown: (event: EventPayload & { preventDefault?: () => void; stopPropagation?: () => void }) => {
      event.preventDefault?.()
      event.stopPropagation?.()
      const key = screenKey(event, platform)
      if (key === 'leave') onLeaveKeys()
      else if (key) link.act(key)
    },
  } : { onMouseMove: onTop ? (event: EventPayload) => onTop((event.y ?? REVEAL + 1) <= REVEAL) : undefined }
  const cursor = driving ? CURSORS[pointer?.shape ?? 'arrow'] ?? 'default' : 'default'
  return <div ref={surface as never} testId="screen-surface" tabIndex={driving ? 0 : -1} role={driving ? 'application' : 'img'}
    aria-label={driving ? `The screen of ${name}. Your keyboard works there. Press F6 to get it back.` : `The screen of ${name}`} {...input}
    style={{ position: 'absolute', left: area.x, top: area.y, width: area.width, height: area.height, overflow: 'hidden', cursor, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring') } }}>
    {picture && <div testId="screen-picture" style={{ position: 'absolute', left: picture.x, top: picture.y, width: picture.width, height: picture.height, pointerEvents: 'none' }}>
      {grid.map((cell) => <Tile key={`${display}:${size!.width}x${size!.height}:${cell.key}`} board={board} cell={cell} />)}
      {!driving && pointer && pointer.shape !== 'hidden' && !state.covered && <Pointer x={pointer.x * picture.width} y={pointer.y * picture.height} />}
    </div>}
  </div>
}

function Tile({ board, cell }: { board: TileBoard; cell: { key: string; left: number; top: number; width: number; height: number } }) {
  const image = useCallback((node: ImgInstance | null) => node ? board.mount(cell.key, node.id) : undefined, [board, cell.key])
  return <img ref={image} alt="" objectFit="fill" style={{ position: 'absolute', left: cell.left, top: cell.top, width: cell.width, height: cell.height, pointerEvents: 'none' }} />
}

const POINTER = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><path d="M3 2v14.2l3.7-3.5 2.4 5.3 2.5-1.1-2.4-5.2h5.1z" fill="#000"/></svg>'
const POINTER_EDGE = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><path d="M3 2v14.2l3.7-3.5 2.4 5.3 2.5-1.1-2.4-5.2h5.1z" fill="none" stroke="#000" stroke-width="1.6" stroke-linejoin="round"/></svg>'
/** Where the mouse is over there, while it isn't this one. */
function Pointer({ x, y }: { x: number; y: number }) {
  const at = { position: 'absolute', left: x - 3, top: y - 2, pointerEvents: 'none' } as const
  return <>
    <Icon source={POINTER} size={20} color="#000000" style={at} />
    <Icon source={POINTER_EDGE} size={20} color="#ffffff" style={at} />
  </>
}

/** Before the first picture and after the last. */
function Waiting({ state, name, area, onAgain }: { state: ScreenLinkState; name: string; area: Area; onAgain: () => void }) {
  const t = useTheme()
  const { over } = state
  const title = over ? over.title : state.phase === 'asking' ? `Waiting for someone at ${name}` : `Connecting to ${name}…`
  const hint = over ? over.hint : state.phase === 'asking' ? 'Koko is asking there whether you may connect. It closes by itself after a minute.' : null
  return <div style={{ position: 'absolute', left: area.x, top: area.y, width: area.width, height: area.height, display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: over ? 'rgba(11, 11, 11, 0.72)' : BACKDROP }}>
    <div testId="screen-waiting" role="status" aria-live="polite" aria-label={[title, hint].filter(Boolean).join('. ')}
      style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16, width: 400, maxWidth: '90%', padding: 24, borderRadius: 16, borderWidth: 1, borderColor: t.border, backgroundColor: t.popover }}>
      {!over && <Spinner size={28} label={null} />}
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
        <Label color={t.text} size={16} lineHeight={22} weight={600} style={{ textAlign: 'center' }}>{title}</Label>
        {hint && <Label color={t.textSecondary} size={14} lineHeight={20} style={{ textAlign: 'center' }}>{hint}</Label>}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <Button testId="screen-close" onClick={closeScreen}>{over ? 'Close' : 'Cancel'}</Button>
        {over?.again && <Button testId="screen-again" variant="primary" onClick={onAgain}>Connect again</Button>}
      </div>
    </div>
  </div>
}

/** One line over the picture for what is wrong right now. */
function Notes({ state, name, area }: { state: ScreenLinkState; name: string; area: Area }) {
  const text = state.trouble ? `Reconnecting to ${name}…`
    : state.covered ? `${name} is showing its lock screen or a permission question. Koko can't see or answer those.`
    : state.note ? sentence(state.note)
    : state.size ? null : 'Waiting for the first picture…'
  if (!text) return null
  return <div style={{ position: 'absolute', left: area.x, width: area.width, bottom: 20, display: 'flex', justifyContent: 'center', pointerEvents: 'none' }}>
    <div testId="screen-note" role="status" aria-live="polite" aria-label={text} style={{ display: 'flex', alignItems: 'center', gap: 8, maxWidth: '80%', paddingLeft: 14, paddingRight: 14, paddingTop: 8, paddingBottom: 8, borderRadius: 18, backgroundColor: 'rgba(20, 20, 20, 0.92)', borderWidth: 1, borderColor: 'rgba(255, 255, 255, 0.14)' }}>
      {(state.trouble || !state.size) && <Spinner size={14} color="#ffffff" label={null} />}
      <Label color="rgba(255, 255, 255, 0.92)" size={13} lineHeight={18}>{text}</Label>
    </div>
  </div>
}
const sentence = (text: string) => { const upper = text.charAt(0).toUpperCase() + text.slice(1); return /[.!?…]$/.test(upper) ? upper : `${upper}.` }

function Bar({ bar, link, state, name, glyph, full, watching, quality, onWatching, onQuality, onFull, onMenu, onHeld, onBack }: {
  bar: { current: PublicInstance | null }
  link: ScreenLink; state: ScreenLinkState; name: string; glyph?: Parameters<typeof MachineBadge>[0]['glyph']; full: boolean; watching: boolean; quality: ScreenQuality
  onWatching: (watching: boolean) => void; onQuality: (quality: ScreenQuality) => void; onFull: () => void; onMenu: (open: boolean) => void; onHeld: (held: boolean) => void
  /** Give the keyboard back to the picture. */
  onBack: () => void
}) {
  const t = useTheme()
  const room = useWindowControlsLayout()
  const live = state.phase === 'live', driving = live && state.control && !watching
  const paste = async () => {
    try {
      const text = await readClipboardText()
      if (text) await link.paste(text)
      else toast.info('There is no text on this clipboard')
    } catch (error) { toastProblem(error, { action: `paste on ${name}`, machine: name }) }
  }
  const copy = async () => {
    try {
      const text = await link.copied()
      if (!text) return void toast.info(`There is no text on the clipboard of ${name}`)
      await writeClipboardText(text)
      toast.success('Copied to this computer')
    } catch (error) { toastProblem(error, { action: `copy from ${name}`, machine: name }) }
  }
  return <div ref={bar as never} testId="screen-bar" tabIndex={-1} windowDrag onMouseEnter={() => onHeld(true)} onMouseLeave={() => onHeld(false)}
    style={{ position: 'absolute', left: 0, top: 0, right: 0, height: TITLEBAR, display: 'flex', alignItems: 'center', gap: 8, paddingLeft: full ? 12 : room.leading, paddingRight: full ? 12 : room.trailing + 12, backgroundColor: t.surface, borderBottomWidth: 1, borderColor: t.border }}>
    {!full && <WindowControls side="left" />}
    {glyph && <MachineBadge glyph={glyph} size={18} />}
    <Label color={t.text} size={14} lineHeight={20} weight={600} truncate style={{ flexShrink: 1, minWidth: 0 }}>{name}</Label>
    {live && !state.control && <Label color={t.textSecondary} size={13} lineHeight={20} style={{ flexShrink: 0 }}>Watching only</Label>}
    <div style={{ flexGrow: 1 }} />
    {live && state.control && <div style={{ display: 'flex', flexShrink: 0 }}><Segmented testId="screen-mode" size="sm" aria-label="Your mouse and keyboard" value={watching ? 'watch' : 'control'} onChange={(value) => onWatching(value === 'watch')}
      options={[{ value: 'control', label: 'Control' }, { value: 'watch', label: 'Watch' }]} /></div>}
    {driving && <Menu testId="screen-keys" align="end" minWidth={208} priority={MENU_PRIORITY} onOpenChange={onMenu} trigger={() => <Button size="sm" variant="ghost" chevron>Keys</Button>}>
      {specialKeys(state.platform).map((special) => <MenuItem key={special.label} id={special.label} testId={`screen-key-${special.label}`} label={special.label}
        onSelect={() => { link.act({ type: 'key', key: special.key, ...(special.modifiers ? { modifiers: special.modifiers } : {}) }); onBack() }} />)}
    </Menu>}
    {driving && <Menu testId="screen-clipboard" align="end" minWidth={240} priority={MENU_PRIORITY} onOpenChange={onMenu} trigger={() => <Button size="sm" variant="ghost" chevron>Clipboard</Button>}>
      <MenuItem id="paste" testId="screen-paste" label={`Paste on ${name}`} onSelect={() => { void paste(); onBack() }} />
      <MenuItem id="copy" testId="screen-copy" label={`Copy from ${name}`} onSelect={() => { void copy(); onBack() }} />
    </Menu>}
    {live && <Menu testId="screen-view" align="end" minWidth={208} priority={MENU_PRIORITY} onOpenChange={onMenu} trigger={() => <Button size="sm" variant="ghost" chevron>View</Button>}>
      {state.displays.length > 1 && <>
        <MenuLabel>Display</MenuLabel>
        {state.displays.map((item) => <MenuItem key={item.id} id={`display-${item.id}`} testId={`screen-display-${item.id}`} label={item.name} detail={`${item.width} × ${item.height}`} checked={item.id === state.display} onSelect={() => { link.look({ display: item.id }); onBack() }} />)}
        <MenuSeparator />
      </>}
      <MenuLabel>Picture</MenuLabel>
      {QUALITIES.map(({ value, label }) => <MenuItem key={value} id={value} testId={`screen-quality-${value}`} label={label} checked={quality === value} onSelect={() => { onQuality(value); onBack() }} />)}
    </Menu>}
    {live && <Tip label={full ? 'Exit full screen' : 'Full screen'} side="bottom" size={24}>
      <IconButton testId="screen-full" size="sm" icon={full ? EXIT_FULL : FULL_SCREEN} motion={full ? 'exitFullscreen' : 'fullscreen'} label={full ? 'Exit full screen' : 'Full screen'} onClick={onFull} />
    </Tip>}
    {live && <Button testId="screen-disconnect" size="sm" variant="secondary" onClick={closeScreen}>Disconnect</Button>}
    {!full && <WindowControls side="right" />}
  </div>
}

