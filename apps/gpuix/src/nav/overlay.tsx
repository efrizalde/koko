// Menus, context menus, tooltips and dialogs for the panel, rail and title bar.
// All of them are `<anchored>` layers with opaque fills, so they paint above the
// transcript. The menu chrome is the composer's picker shell (`composer/Menu.tsx`,
// `ComposerPickerMenuPopup`); items add the desktop's leading icon, trailing
// shortcut and destructive tone (`components/kit/menu.tsx`).
//
// Motion (`components/kit/menu.tsx`, `tooltip.tsx`, `dialog.tsx`): menus and
// context menus open with the kit's `POPUP.menu` timing (250 ms smooth-out,
// fading in and drifting 4px from the trigger in place of the desktop's 0.97
// scale and blur); tooltips wait like Base UI's, then fade in over 150 ms
// (`POPUP.tooltip`), at once when a neighbour's just closed (`data-instant`).
// Dialogs fade their backdrop and card in over 250 ms. Their exit takes 150 ms.
// Dismissal follows the input that dismissed: Escape, or Enter/Space choosing
// a menu item, unmounts at once; a pointer dismissal plays the exit.
//
// The tween runs on the `<anchored>` surface itself (the composer's `PopupLayer`):
// GPUIX paints an opaque #1A1A1A backing under every anchored layer, so fading
// only its content would show that backing first.
import { useGpuix, useWindowSize, type PublicInstance, type StyleDesc } from '@gpuix/react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { muted, popoverStyle, PopupLayer, surfaceShadow } from '../composer/Menu.tsx'
import { Icon } from '../icons.tsx'
import { hoverTrigger, useHover } from '../kit/hover.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { isEmacsCtrl, keyCaps, shortcutLabel, type KeyMods } from '../platform/keys.ts'
import { kitOverlayOpen } from '../kit/AlertDialog.tsx'
import { TOOLTIP_DELAY_MS, TOOLTIP_SKIP_MS } from '../kit/hoverController.ts'
import { useIconMotion, type IconMotion } from '../motion/iconMotion.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { N } from './glyphs.ts'
import { containsPoint, CONTEXT_MENU_VISIBLE_ROWS, MENU_ROW_HEIGHT, menuPanelMaxHeight, submenuCorridor, submenuOverlapsParent, type Point } from './menuGeometry.ts'
import { pointerNav } from './store.ts'
import { noteDialogOpen, noteMenuOpen } from './overlayState.ts'
export { navDialogOpen, navMenuOpen } from './overlayState.ts'
import { observeElementBounds } from '../native/layout.ts'

export { muted }

// Open-surface counters live in `overlayState.ts` (the stray-typing and
// re-open focus guards read them without importing these components).

// ---- menus ----
//
// One menu tree per open root (`Menu`, `ContextMenu`): the root panel plus any `MenuSub` panels opened from it, at
// any depth. Pointer decisions are geometric, from the positions native events carry, never from timers racing
// enter/leave notifications: GPUI treats a deferred overlay as a hard hover barrier, so entering a submenu always
// sends its trigger (and the root panel) a leave. A leave whose point lies inside any panel of the tree changes
// nothing; a leave outside all of them closes the submenus (the root stays); hovering a sibling row of an open
// submenu's trigger closes it unless the pointer is inside the safe triangle toward it (Base UI's safePolygon).
// Keys are routed once, at the root panel (native key events bubble from the focused submenu up through the
// root), to the level that owns them: the deepest one the keyboard or pointer last touched.

type MenuKeyEvent = { key?: string; modifiers?: KeyMods }
type PointerPayload = { x?: number; y?: number }

interface Entry {
  key: string
  disabled: boolean
  keepOpen: boolean
  /** The current choice of a radio group: a capped list opens scrolled to it. Checkboxes do not count. */
  checked?: boolean
  /** The row's element, so arrow keys can scroll it into view inside a capped panel. */
  element?: () => PublicInstance | null
  onSelect: () => void
  /** A submenu trigger: open its menu (by key: focus moves into it and its first item lights up). */
  openSub?: (byKey: boolean) => void
}

interface ChildHandle {
  key: string
  close: () => void
  /** The pointer is inside the child or on the safe path to it. */
  protects: (point: Point) => boolean
}

interface MenuTree {
  /** Close the root. `instant` is a keyboard dismissal: no exit, gone in the same frame. */
  close: (instant?: boolean) => void
  /** The depth whose handlers get the keys. */
  owner: { current: number }
  levels: Map<number, { onKeyDown: (event: MenuKeyEvent) => void; panel: () => PublicInstance | null; closeChild: () => void; clearActive: () => void }>
  contains: (point: Point) => boolean
  closeSubs: () => void
  /** The latest pointer position any panel or row of the tree reported. */
  last: { current: (Point & { t: number }) | null }
  /** A native hover leave can come from layout reconciliation while the pointer is still inside the menu tree. */
  left: (depth: number, point?: PointerPayload) => void
  note: (point: PointerPayload | undefined) => void
}

interface MenuContextValue {
  active: string | null
  setActive: (key: string | null) => void
  /** A row was hovered. False when a submenu's safe path protects the pointer (the highlight stays put). */
  hover: (key: string, point?: PointerPayload) => boolean
  register: (entry: Entry) => () => void
  pick: (key: string, instant?: boolean) => void
  child: { current: ChildHandle | null }
  pending: { current: { key: string; cancel: () => void } | null }
  tree: MenuTree
  depth: number
  focus: () => void
  first: () => void
}

export const MenuContext = createContext<MenuContextValue | null>(null)
/** The root menu is leaving (its exit plays): its submenus leave with it instead of staying on screen at full opacity. */
const MenuLeaving = createContext(false)

function useMenuTree(close: (instant?: boolean) => void): MenuTree {
  const { renderer } = useGpuix()
  const tree = useRef<MenuTree | null>(null)
  if (!tree.current) {
    const levels: MenuTree['levels'] = new Map()
    const last: { current: (Point & { t: number }) | null } = { current: null }
    const panelAt = (point: Point | null) => {
      if (!point) return -1
      for (const [depth, level] of levels) {
        const el = level.panel()
        if (el && containsPoint(renderer?.getElementBounds?.(el.id), point)) return depth
      }
      return -1
    }
    tree.current = {
      close,
      owner: { current: 0 },
      levels,
      contains: (point) => panelAt(point) >= 0,
      closeSubs: () => levels.get(0)?.closeChild(),
      last,
      note: (point) => { if (point?.x !== undefined && point.y !== undefined) last.current = { x: point.x, y: point.y, t: performance.now() } },
      left: (depth, position) => {
        // Current native leaves carry the actual pointer position. Opening a deferred submenu or replaying a cached
        // header can make its parent lose hover without the pointer leaving the menu. Silence after that event is not an
        // exit: keep the submenu while the pointer is inside any panel, including the parent trigger's panel.
        if (position?.x !== undefined && position.y !== undefined) {
          const point = { x: position.x, y: position.y }
          last.current = { ...point, t: performance.now() }
          if (panelAt(point) < 0) {
            levels.get(0)?.closeChild()
            levels.get(0)?.clearActive()
          }
          return
        }
        // Older addons omit leave coordinates. Let a move on another panel distinguish entering a submenu from
        // leaving the whole tree. A later positioned event also invalidates this fallback.
        const at = performance.now()
        setTimeout(() => {
          const point = last.current
          if (!point || point.t >= at - 5) return
          const inside = panelAt(point)
          if (inside === -1 || inside === depth) {
            levels.get(0)?.closeChild()
            // The pointer is off the menu: no row stays lit, so the keyboard starts from the top again.
            levels.get(0)?.clearActive()
          }
        }, 50)
      },
    }
  }
  tree.current.close = close
  return tree.current
}

function useMenuLevel(tree: MenuTree, depth: number, closeSelf: () => void, shown = true) {
  const { renderer } = useGpuix()
  const [active, setActive] = useState<string | null>(null)
  const activeRef = useRef<string | null>(null)
  activeRef.current = active
  const entries = useRef<Entry[]>([])
  const child = useRef<ChildHandle | null>(null)
  const pending = useRef<{ key: string; cancel: () => void } | null>(null)
  const panelRef = useRef<PublicInstance | null>(null)
  const register = useCallback((entry: Entry) => {
    entries.current = [...entries.current.filter((e) => e.key !== entry.key), entry]
    return () => {
      entries.current = entries.current.filter((e) => e !== entry)
    }
  }, [])
  const pick = useCallback(
    (key: string, instant = false) => {
      const entry = entries.current.find((e) => e.key === key)
      if (!entry || entry.disabled) return
      if (entry.openSub) return entry.openSub(false)
      if (!entry.keepOpen) tree.close(instant)
      entry.onSelect()
    },
    [tree],
  )
  const hover = useCallback(
    (key: string, point?: PointerPayload) => {
      tree.note(point)
      if (pending.current && pending.current.key !== key) pending.current.cancel()
      if (child.current && child.current.key !== key) {
        if (point?.x !== undefined && point.y !== undefined && child.current.protects({ x: point.x, y: point.y })) return false
        child.current.close()
      }
      tree.owner.current = depth
      setActive(key)
      return true
    },
    [tree, depth],
  )
  const reveal = useCallback((entry: Entry | undefined) => {
    const el = entry?.element?.()
    if (el) renderer?.scrollIntoView?.(el.id)
  }, [renderer])
  const move = (step: 1 | -1) => {
    const enabled = entries.current.filter((e) => !e.disabled)
    if (!enabled.length) return
    const at = enabled.findIndex((e) => e.key === activeRef.current)
    const next = at < 0 ? (step > 0 ? 0 : enabled.length - 1) : (at + step + enabled.length) % enabled.length
    child.current?.close()
    setActive(enabled[next]!.key)
    reveal(enabled[next])
  }
  const first = useCallback(() => {
    const enabled = entries.current.find((e) => !e.disabled)
    if (enabled) { setActive(enabled.key); reveal(enabled) }
  }, [reveal])
  // A capped list opens on its current choice. Child layout effects register the rows before this parent
  // effect runs; scrollIntoView is a no-op for a choice already in view, so short menus open as they did.
  // The first call can land before the opening panel's capped layout settles and scroll nowhere (seen in
  // capture: a tag submenu opened at the top), so repeat it each frame while the panel opens. Moving the
  // active row, by pointer or keys, takes over and stops the repeats.
  const wasShown = useRef(false)
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    if (shown && !wasShown.current) {
      const target = entries.current.find((e) => e.checked && !e.keepOpen && !e.disabled)
      const activeAtOpen = activeRef.current
      reveal(target)
      let tries = 0
      const again = () => {
        if (activeRef.current !== activeAtOpen) return
        reveal(target)
        if (++tries < 12) timer = setTimeout(again, 16)
      }
      if (target) timer = setTimeout(again, 16)
    }
    wasShown.current = shown
    return () => { if (timer) clearTimeout(timer) }
  }, [shown, reveal])
  const focus = useCallback(() => {
    tree.owner.current = depth
    const el = panelRef.current
    if (el) renderer?.focusElement?.(el.id)
  }, [tree, depth, renderer])
  const onKeyDown = (e: MenuKeyEvent) => {
    if (e.key === 'escape') return depth > 0 ? closeSelf() : tree.close(true)
    // Only the bare arrows step between levels: a modified ←/→ is a navigation chord, not a submenu step.
    const bare = !e.modifiers?.cmd && !e.modifiers?.ctrl && !e.modifiers?.alt && !e.modifiers?.shift
    if (e.key === 'left' && depth > 0) return bare ? closeSelf() : undefined
    // → opens a submenu from the keyboard, and so do Enter and Space on its trigger (focus moves in, first item lit).
    const sub = entries.current.find((en) => en.key === activeRef.current && en.openSub && !en.disabled)
    if (e.key === 'right') {
      if (bare) sub?.openSub?.(true)
    } else if ((e.key === 'enter' || e.key === 'space') && sub) {
      sub.openSub?.(true)
    } else if (e.key === 'down' || (e.key === 'n' && isEmacsCtrl(e.modifiers))) move(1)
    else if (e.key === 'up' || (e.key === 'p' && isEmacsCtrl(e.modifiers))) move(-1)
    else if ((e.key === 'enter' || e.key === 'space') && activeRef.current) pick(activeRef.current, true)
  }
  useLayoutEffect(() => {
    tree.levels.set(depth, { onKeyDown, panel: () => panelRef.current, closeChild: () => child.current?.close(), clearActive: () => setActive(null) })
  })
  useLayoutEffect(() => () => { tree.levels.delete(depth) }, [tree, depth])
  const context = useMemo<MenuContextValue>(
    () => ({ active, setActive, hover, register, pick, child, pending, tree, depth, focus, first }),
    [active, hover, register, pick, tree, depth, focus, first],
  )
  /** Key handler for the root panel: routes to the level that owns the keys. */
  const route = (e: MenuKeyEvent) => tree.levels.get(tree.owner.current)?.onKeyDown(e)
  return { context, route, panelRef }
}

/**
 * A menu panel never outgrows the window. Its width caps at the window width less the layer's 8px snap margin
 * on each side (the tooltip's cap), so at a narrow window the panel shrinks and its rows' labels truncate
 * instead of the border and submenu chevrons sliding off screen. Its height caps at about twelve rows (half
 * of the next row showing) and the rows scroll inside it, so a long list stays reachable by pointer and keys.
 * A panel that already fits keeps its width, minimum, and height.
 */
function panelStyle(
  t: ReturnType<typeof useTheme>,
  width?: number,
  minWidth = 128,
  windowSize?: { width: number; height: number },
  rows?: number,
): StyleDesc {
  const cap = windowSize?.width ? Math.max(1, windowSize.width - 16) : undefined
  const capped = (value: number) => (cap === undefined ? value : Math.min(value, cap))
  return {
    ...popoverStyle(t),
    display: 'flex',
    flexDirection: 'column',
    padding: 4,
    maxHeight: menuPanelMaxHeight(windowSize?.height, rows),
    overflowY: 'scroll',
    overflowX: 'hidden',
    ...(cap === undefined ? {} : { maxWidth: cap }),
    ...(width ? { width: capped(width), minWidth: capped(width) } : { minWidth: capped(minWidth) }),
  }
}

/** A menu opened from a trigger (`Menu` + `ComposerPickerMenuPopup`). */
export function Menu({
  trigger,
  children,
  open: openProp,
  onOpenChange,
  side = 'bottom',
  align = 'start',
  sideOffset = 4,
  width,
  minWidth,
  testId,
  rootStyle,
  fit,
  panel,
  priority,
}: {
  trigger: (open: boolean) => ReactNode
  children: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  width?: number
  minWidth?: number
  testId?: string
  rootStyle?: StyleDesc
  /** `'switch'` flips to the other side of the trigger when the popup does not fit, like Base UI's collision handling. */
  fit?: 'snap' | 'switch'
  /** Overrides on the menu panel, for a popover opened from a trigger (its radius and padding). */
  panel?: StyleDesc
  /** Layer order: a menu inside a dialog passes 7, like the kit `Select`, to sit above the dialog's card. */
  priority?: number
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const [ownOpen, setOwnOpen] = useState(false)
  const open = openProp ?? ownOpen
  const [present, setPresent] = useState(open)
  if (open && !present) setPresent(true)
  const leaving = !open && present
  const triggerRef = useRef<PublicInstance | null>(null)
  const pressedWhileOpen = useRef(false)
  const dismissedByOutside = useRef(false)
  const setOpen = useCallback(
    (next: boolean) => {
      if (openProp === undefined) setOwnOpen(next)
      onOpenChange?.(next)
      if (!next && triggerRef.current) renderer?.focusElement?.(triggerRef.current.id)
    },
    [openProp, onOpenChange, renderer],
  )
  const close = useCallback((instant = false) => {
    setOpen(false)
    // Keyboard dismissal: drop the panel now instead of keeping it for the exit.
    // A controlled owner that declines the close keeps `open`, and `present` restores above.
    if (instant) setPresent(false)
  }, [setOpen])
  const tree = useMenuTree(close)
  const menu = useMenuLevel(tree, 0, close, open)
  // GPUI's own `switch` mirrors the popup around one point (the trigger edge plus the gap), which lands it
  // on top of the trigger. Instead: after the first paint, a popup that was pushed above the trigger's
  // bottom did not fit below, so it opens on the top side when there is room there.
  const popup = menu.panelRef
  const [flipped, setFlipped] = useState(false)
  const shown = open || leaving
  useEffect(() => {
    if (!shown) return
    return noteMenuOpen()
  }, [shown])
  useEffect(() => {
    if (!shown) { setFlipped(false); return }
    if (fit !== 'switch' || side !== 'bottom' || !renderer || !popup.current || !triggerRef.current) return
    let decided = false
    return observeElementBounds(renderer, { id: popup.current.id }, ({ rect }) => {
      const anchor = triggerRef.current && renderer.getElementBounds?.(triggerRef.current.id)
      if (decided || !rect || !anchor) return
      decided = true
      // `rect` is the content box: add the panel's padding and 1px border back.
      const inset = 2 * ((typeof panel?.padding === 'number' ? panel.padding : 4) + 1)
      if (rect.y < anchor.y + anchor.height && anchor.y - sideOffset - (rect.height + inset) >= 8) setFlipped(true)
    })
  }, [shown, fit, side, sideOffset, renderer])
  return (
    <div style={{ display: 'flex', position: 'relative', minWidth: 0, ...rootStyle }}>
      <div
        ref={(el) => {
          triggerRef.current = el
        }}
        testId={testId}
        tabIndex={0}
        onMouseDown={() => {
          pressedWhileOpen.current = open
        }}
        onClick={() => {
          if (dismissedByOutside.current) {
            dismissedByOutside.current = false
            return
          }
          if (pressedWhileOpen.current) {
            pressedWhileOpen.current = false
            return setOpen(false)
          }
          menu.context.setActive(null)
          setOpen(!open)
        }}
        onKeyDown={(e) => {
          if (e.key === 'enter' || e.key === 'space' || e.key === 'down') setOpen(true)
        }}
        style={{ display: 'flex', minWidth: 0, flexShrink: 1, flexGrow: 1 }}
      >
        {trigger(open)}
      </div>
      {(open || leaving) && (
        <PopupLayer
          ref={menu.panelRef}
          side={flipped ? 'top' : side}
          align={align}
          sideOffset={sideOffset}
          fit={fit}
          {...(priority !== undefined ? { priority } : {})}
          tabIndex={0}
          autoFocus
          leaving={leaving}
          onLeft={() => setPresent(false)}
          testId={testId ? `${testId}-menu` : undefined}
          onMouseDownOutside={(e) => {
            // A press inside a submenu panel is outside this one's element but inside the tree.
            if (e.x !== undefined && e.y !== undefined && tree.contains({ x: e.x, y: e.y })) return
            dismissedByOutside.current = true
            queueMicrotask(() => {
              dismissedByOutside.current = false
            })
            setOpen(false)
          }}
          onKeyDown={menu.route}
          onMouseMove={tree.note}
          onMouseLeave={(e) => tree.left(0, e)}
          onMouseDown={pointerNav}
          style={panel ? { ...panelStyle(t, width, minWidth, renderer?.getWindowSize?.()), ...panel } : panelStyle(t, width, minWidth, renderer?.getWindowSize?.())}
        >
          <MenuLeaving.Provider value={leaving}>
            <MenuContext.Provider value={menu.context}>{children}</MenuContext.Provider>
          </MenuLeaving.Provider>
        </PopupLayer>
      )}
    </div>
  )
}

/** A context menu at the pointer (`ContextMenuContent`, `w-48`). */
export function ContextMenu({
  at,
  onClose,
  children,
  width = 192,
  testId,
  priority = 2,
}: {
  at: { x: number; y: number }
  onClose: () => void
  children: ReactNode
  width?: number
  testId?: string
  /** Layer above dialogs (3/4) when a menu opens from inside one, as the field edit menu does. */
  priority?: number
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const [leaving, setLeaving] = useState(false)
  // Keyboard dismissal calls `onClose` at once; pointer keeps the exit, then `onLeft`.
  // An owner that declines the instant close keeps the menu fully present.
  const close = useCallback((instant = false) => { if (instant) onClose(); else setLeaving(true) }, [onClose])
  const tree = useMenuTree(close)
  const menu = useMenuLevel(tree, 0, close)
  useEffect(() => noteMenuOpen(), [])
  // The layer carries the panel's radius, as `FloatingLayer` does, or it paints square corners.
  return (
    // It opens down and right from the pointer, so it grows from its top-left corner.
    <PopupLayer
      ref={menu.panelRef}
      position={at}
      fit="switch"
      priority={priority}
      testId={testId}
      tabIndex={0}
      autoFocus
      leaving={leaving}
      onLeft={onClose}
      onMouseDownOutside={(e) => {
        if (e.x !== undefined && e.y !== undefined && tree.contains({ x: e.x, y: e.y })) return
        close()
      }}
      onKeyDown={menu.route}
      onMouseMove={tree.note}
      onMouseLeave={(e) => tree.left(0, e)}
      onMouseDown={pointerNav}
      style={panelStyle(t, undefined, width, renderer?.getWindowSize?.(), CONTEXT_MENU_VISIBLE_ROWS)}
    >
      <MenuLeaving.Provider value={leaving}>
        <MenuContext.Provider value={menu.context}>{children}</MenuContext.Provider>
      </MenuLeaving.Provider>
    </PopupLayer>
  )
}

/** Longest description line a menu row carries, visible and accessible alike; past it the row would outgrow the menu. */
export const MENU_DESCRIPTION_LIMIT = 120

/** A row's description as shown and announced: one line, capped, and absent when blank (the row then renders undescribed). */
export function menuDescription(description?: string): string | undefined {
  const line = description?.replace(/\s+/g, ' ').trim()
  if (!line) return undefined
  const chars = [...line]
  return chars.length <= MENU_DESCRIPTION_LIMIT ? line : `${chars.slice(0, MENU_DESCRIPTION_LIMIT - 1).join('').trimEnd()}…`
}

/** A menu row: optional 16px icon, label, trailing shortcut, detail or `trailing` node (a status glyph with its own `Tip`). */
export function MenuItem({
  id,
  icon,
  motion,
  iconNode,
  label,
  description,
  shortcut,
  detail,
  checked,
  destructive,
  disabled = false,
  keepOpen = false,
  onSelect,
  testId,
  trailing,
}: {
  id: string
  icon?: string
  /** Bespoke glyph micro-motion while this row is the active one. */
  motion?: IconMotion
  iconNode?: ReactNode
  label: string
  /** After the label and detail: a small status glyph. It keeps the pointer, so a `Tip` around it can say what it means. */
  trailing?: ReactNode
  /** A second, muted line that says what the item does (the Projects "+" menu); the icon then sits on the first line. Capped by `menuDescription` and exposed as the row's accessible description. */
  description?: string
  shortcut?: string
  detail?: string
  /** A radio item: shows the 12px check when true. */
  checked?: boolean
  destructive?: boolean
  disabled?: boolean
  keepOpen?: boolean
  onSelect: () => void
  testId?: string
}) {
  const t = useTheme()
  const iconMotionTransform = useIconMotion()
  const menu = useContext(MenuContext)!
  const select = useRef(onSelect)
  select.current = onSelect
  const row = useRef<PublicInstance | null>(null)
  useLayoutEffect(
    () => menu.register({ key: id, disabled, keepOpen, checked, element: () => row.current, onSelect: () => select.current() }),
    [menu.register, id, disabled, keepOpen, checked],
  )
  const active = menu.active === id && !disabled
  const color = disabled ? t.textTertiary : destructive ? t.red : t.text
  const described = menuDescription(description)
  return (
    <div
      ref={row}
      testId={testId}
      {...(described || checked !== undefined
        ? {
            role: checked === undefined ? 'menuitem' : keepOpen ? 'menuitemcheckbox' : 'menuitemradio',
            'aria-label': label,
            ...(described ? { 'aria-description': described } : {}),
            ...(checked !== undefined ? { 'aria-checked': checked } : {}),
            ...(disabled ? { 'aria-disabled': true } : {}),
          }
        : {})}
      onMouseMove={(e) => {
        if (!disabled) menu.hover(id, e)
      }}
      onMouseLeave={() => {
        if (menu.active === id) menu.setActive(null)
      }}
      // A row inside a nested overlay only receives its click when it also listens for the press (GPUIX hit routing).
      onMouseDown={() => {}}
      onClick={() => menu.pick(id)}
      style={{
        display: 'flex',
        flexShrink: 0,
        alignItems: described ? 'flex-start' : 'center',
        gap: 8,
        minHeight: 26,
        paddingLeft: 8,
        paddingRight: 8,
        paddingTop: described ? 5 : 1,
        paddingBottom: described ? 6 : 1,
        borderRadius: 8,
        opacity: disabled ? 0.64 : 1,
        ...(active ? { backgroundColor: t.buttonSecondaryHover } : {}),
      }}
    >
      {iconNode ? <div paintTransform={iconMotionTransform?.(motion, active)} style={{ display: 'flex', flexShrink: 0 }}>{iconNode}</div> : (icon && <Icon source={icon} size={16} color={disabled ? t.iconTertiary : destructive ? t.red : ink(t, 0.8)} paintTransform={iconMotionTransform?.(motion, active)} style={described ? { marginTop: 2 } : undefined} />)}
      {described ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flexGrow: 1, minWidth: 0 }}>
          <Label color={color} lineHeight={20} truncate>{label}</Label>
          <Label color={muted(t, 0.72)} size={12} lineHeight={16}>{described}</Label>
        </div>
      ) : (
        <Label color={color} truncate style={{ flexGrow: 1 }}>
          {label}
        </Label>
      )}
      {detail && (
        <Label color={muted(t, 0.72)} size={12} weight={500}>
          {detail}
        </Label>
      )}
      {shortcut && (
        <Label color={muted(t, 0.72)} size={12} weight={500}>
          {shortcutLabel(shortcut)}
        </Label>
      )}
      {trailing}
      {checked !== undefined && (
        <div style={{ display: 'flex', width: 12, height: 12, flexShrink: 0 }}>
          {checked && <Icon source={N.check} size={12} color={t.text} />}
        </div>
      )}
    </div>
  )
}

/**
 * `MenuSub` + `MenuSubTrigger` + `MenuSubPopup`: a row with a trailing chevron that opens a nested menu to its right
 * (to its left when there is no room). Hover opens after 100 ms (Base UI's submenu delay); ArrowRight/Enter open it
 * with the first item lit; ArrowLeft/Escape close it and return to the trigger. On a translucent window it takes the
 * near-opaque dense fill (`PopupLayer dense`), beside the parent as well as over it, so parent labels never show
 * through its rows; root menus keep the frost. The popup sits at the trigger's
 * edge, 5px above its row (`alignOffset -5`: the popup's padding and border), 192px wide like the desktop's.
 */
export function MenuSub({
  id,
  label,
  icon,
  motion,
  hint,
  trailing,
  children,
  width = 192,
  testId,
  disabled = false,
  maxHeight,
}: {
  id: string
  label: string
  icon?: string
  motion?: IconMotion
  /** Muted text right after the label ("primary"). */
  hint?: string
  /** Before the chevron (a repository's branch in the composer's branch menu). */
  trailing?: ReactNode
  children: ReactNode
  width?: number
  testId?: string
  disabled?: boolean
  /** Scroll the popup past this height (a long list). */
  maxHeight?: number
}) {
  const t = useTheme()
  const iconMotionTransform = useIconMotion()
  const parent = useContext(MenuContext)!
  // The root is closing with an exit: this panel leaves with it (together, not left on screen at full opacity).
  const parentLeaving = useContext(MenuLeaving)
  const { renderer } = useGpuix()
  const [open, setOpen] = useState(false)
  const [byKey, setByKey] = useState(false)
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const origin = useRef<Point | null>(null)
  const wrapper = useRef<PublicInstance | null>(null)
  const cancelOpen = () => {
    if (openTimer.current) clearTimeout(openTimer.current)
    openTimer.current = null
    if (parent.pending.current?.key === id) parent.pending.current = null
  }
  const close = useCallback(() => {
    cancelOpen()
    setOpen(false)
    if (parent.child.current?.key === id) parent.child.current = null
    // The submenu's panel unmounts with its focus: the parent panel takes the keys back.
    if (parent.tree.owner.current > parent.depth) parent.focus()
  }, [parent, id])
  const menu = useMenuLevel(parent.tree, parent.depth + 1, () => {
    close()
    parent.setActive(id)
  }, open)
  const protects = (point: Point) => {
    const el = menu.panelRef.current
    return submenuCorridor(origin.current, el ? renderer?.getElementBounds?.(el.id) : null, point)
  }
  const show = (viaKey: boolean) => {
    cancelOpen()
    parent.setActive(id)
    if (parent.child.current && parent.child.current.key !== id) parent.child.current.close()
    parent.child.current = { key: id, close, protects }
    setByKey(viaKey)
    setOpen(true)
    if (viaKey) parent.tree.owner.current = parent.depth + 1
  }
  const showRef = useRef(show)
  showRef.current = show
  useLayoutEffect(
    () => parent.register({ key: id, disabled, keepOpen: true, onSelect: () => showRef.current(true), openSub: (viaKey) => showRef.current(viaKey) }),
    [parent.register, id, disabled],
  )
  // On unmount only: `parent` (the context value) changes whenever the highlight does.
  const parentRef = useRef(parent)
  parentRef.current = parent
  useLayoutEffect(() => () => {
    if (openTimer.current) clearTimeout(openTimer.current)
    if (parentRef.current.child.current?.key === id) parentRef.current.child.current = null
  }, [id])
  // Opened from the keyboard: light the first item once its rows have registered.
  useLayoutEffect(() => {
    if (open && byKey) menu.context.first()
  }, [open, byKey])
  const lit = open || parent.active === id
  // GPUI's `switch` mirrors the popup onto its own trigger's menu. Kept in the window (`snap`), a popup that did not fit on the
  // right lands over the parent instead, and then opens on the left of the row.
  const [flipped, setFlipped] = useState(false)
  useEffect(() => {
    if (!open) { setFlipped(false); return }
    const popup = menu.panelRef.current
    if (!renderer || !popup || !wrapper.current) return
    let decided = false
    return observeElementBounds(renderer, { id: popup.id }, ({ rect }) => {
      const row = wrapper.current && renderer.getElementBounds?.(wrapper.current.id)
      if (decided || !rect || !row) return
      decided = true
      if (submenuOverlapsParent(rect, row)) setFlipped(true)
    })
  }, [open, renderer])
  // Enter and move do the same: a single synthetic move may arrive as an enter only.
  const hoverTrigger = (e: PointerPayload) => {
    if (disabled) return
    if (e.x !== undefined && e.y !== undefined) origin.current = { x: e.x, y: e.y }
    if (!parent.hover(id, e)) return
    if (!open && !openTimer.current) {
      parent.pending.current = { key: id, cancel: cancelOpen }
      openTimer.current = setTimeout(() => showRef.current(false), 100)
    }
  }
  return (
    <div ref={wrapper} style={{ position: 'relative', display: 'flex', flexDirection: 'column', flexShrink: 0, minHeight: 26 }}>
      <div
        testId={testId}
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={disabled}
        onMouseMove={hoverTrigger}
        onMouseEnter={hoverTrigger}
        onMouseDown={() => {}}
        onClick={() => {
          if (!disabled) {
            pointerNav()
            show(false)
          }
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          minHeight: 26,
          paddingLeft: 8,
          paddingRight: 8,
          paddingTop: 1,
          paddingBottom: 1,
          borderRadius: 8,
          opacity: disabled ? 0.64 : 1,
          ...(lit && !disabled ? { backgroundColor: t.buttonSecondaryHover } : {}),
        }}
      >
        {icon && <Icon source={icon} size={16} color={ink(t, 0.8)} paintTransform={iconMotionTransform?.(motion, lit && !disabled)} />}
        <Label color={t.text} truncate style={{ flexGrow: hint ? 0 : 1, flexShrink: hint ? 0 : 1, pointerEvents: 'none' }}>
          {label}
        </Label>
        {hint && (
          <Label color={muted(t, 0.6)} size={12} truncate style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, pointerEvents: 'none' }}>
            {hint}
          </Label>
        )}
        {trailing && <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 1, minWidth: 0, pointerEvents: 'none' }}>{trailing}</div>}
        <Icon source={N.chevronRight} size={16} color={t.text} style={{ marginRight: -2, pointerEvents: 'none' }} />
      </div>
      {open && (
        <PopupLayer
          ref={menu.panelRef}
          side={flipped ? 'left' : 'right'}
          align="start"
          sideOffset={0}
          alignOffset={-5}
          fit="snap"
          dense
          priority={parent.depth + 3}
          tabIndex={0}
          autoFocus={byKey}
          leaving={parentLeaving}
          testId={testId ? `${testId}-menu` : undefined}
          onMouseMove={(e) => {
            // The pointer arrived: the corridor did its job, and this menu takes the keys.
            parent.tree.note(e)
            origin.current = null
            parent.tree.owner.current = parent.depth + 1
          }}
          onMouseLeave={(e) => parent.tree.left(parent.depth + 1, e)}
          onMouseDown={pointerNav}
          style={panelStyle(t, width, 128, renderer?.getWindowSize?.(), maxHeight ? maxHeight / MENU_ROW_HEIGHT : undefined)}
        >
          <MenuLeaving.Provider value={parentLeaving}>
            <MenuContext.Provider value={menu.context}>
              {children}
            </MenuContext.Provider>
          </MenuLeaving.Provider>
        </PopupLayer>
      )}
    </div>
  )
}

/** `MenuCheckboxItem` (default variant): a row whose trailing 12px check shows while `checked`. Selecting toggles and keeps the menu open. */
export function MenuCheckboxItem({
  id,
  icon,
  motion,
  label,
  checked,
  onCheckedChange,
  disabled,
  testId,
}: {
  id: string
  icon?: string
  motion?: IconMotion
  label: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  disabled?: boolean
  testId?: string
}) {
  return <MenuItem id={id} icon={icon} motion={motion} label={label} checked={checked} keepOpen disabled={disabled} testId={testId} onSelect={() => onCheckedChange(!checked)} />
}

/** `MenuGroupLabel`. */
export function MenuLabel({ children }: { children: string }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', flexShrink: 0, paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6 }}>
      <Label color={muted(t, 0.45)} size={12} lineHeight={16}>
        {children}
      </Label>
    </div>
  )
}

/** `MenuSeparator`. */
export function MenuSeparator() {
  const t = useTheme()
  return <div style={{ height: 1, flexShrink: 0, marginTop: 4, marginBottom: 4, marginLeft: 8, marginRight: 8, backgroundColor: t.border }} />
}

// ---- tooltips ----

/** Tooltip box metrics: 13px text, 8px × 4px padding, 1px border; `Kbd` chips are 18px (`kit/Kbd.tsx`). */
const TIP_TEXT_EM = 0.53
const TIP_LINE_HEIGHT = 17
const TIP_HEIGHT = 4 * 2 + TIP_LINE_HEIGHT + 2
const TIP_KBD_HEIGHT = 4 * 2 + 18 + 2
const TIP_CHROME_X = 8 * 2 + 2
const TIP_MIN_WIDTH = 160
export const TIP_MAX_WIDTH = 384

/** Estimated tooltip width and wrapped height; GPUIX cannot measure a layer before it paints. */
export function tipLayout(
  label: string,
  keys?: string[],
  maxWidth = TIP_MAX_WIDTH,
): { wraps: boolean; width: number; height: number; kbdWidth: number } {
  // A one-glyph chip is 18 wide; a word ("Ctrl", "Enter" off macOS) is its 11px text plus 8 padding.
  const kbdWidth = keys?.length
    ? 8 + keys.reduce((sum, key) => sum + Math.max(18, Math.round(key.length > 1 ? key.length * 11 * 0.6 + 8 : 18)) + 3, 0) - 3
    : 0
  const lines = label.split('\n')
  const longestLinePx = Math.max(0, ...lines.map((line) => line.length * 13 * TIP_TEXT_EM))
  const naturalWidth = Math.round(longestLinePx + kbdWidth + TIP_CHROME_X)
  const wraps = naturalWidth > maxWidth || lines.length > 1
  const width = wraps ? Math.min(naturalWidth, maxWidth) : naturalWidth
  if (!wraps) {
    return { wraps: false, width, height: keys?.length ? TIP_KBD_HEIGHT : TIP_HEIGHT, kbdWidth }
  }
  const innerTextWidth = Math.max(1, maxWidth - TIP_CHROME_X - kbdWidth)
  const wrappedLines = lines.reduce(
    (sum, line) => sum + Math.max(1, Math.ceil((line.length * 13 * TIP_TEXT_EM) / innerTextWidth)),
    0,
  )
  return { wraps: true, width, height: 4 * 2 + wrappedLines * TIP_LINE_HEIGHT + 2, kbdWidth }
}

/**
 * A hover tooltip (`TooltipPopup`): 13px text on the opaque popover, radius 10,
 * 8px × 4px padding, centred on its trigger. GPUIX 0.10.0's `align: "center"`
 * puts the layer's far edge on the trigger's centre, so the layer is
 * start-aligned and offset by half the size difference instead. `size` is the
 * trigger's extent along the alignment axis (measured from the wrapper when omitted).
 */
export function Tip({
  label,
  shortcut,
  side = 'top',
  sideOffset = 4,
  align = 'center',
  size,
  maxWidth = TIP_MAX_WIDTH,
  rootStyle,
  priority,
  children,
  disabled,
  open: forcedOpen,
}: {
  label: string
  shortcut?: string[]
  side?: 'top' | 'bottom' | 'left' | 'right'
  sideOffset?: number
  /** `start` lines the tooltip up with the trigger's start edge, for full width rows. */
  align?: 'center' | 'start'
  /** Show it regardless of hover (a drag target naming where the drop goes). */
  open?: boolean
  size?: number
  maxWidth?: number
  rootStyle?: StyleDesc
  priority?: number
  /** One host element (a `div`) that takes the trigger's handlers. */
  children: ReactElement
  disabled?: boolean
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const wrapperRef = useRef<PublicInstance | null>(null)
  // Opening right after a neighbour closed skips the delay and the fade (`data-instant`).
  // The controller keeps one tooltip visible app-wide and applies every leave (R4-1).
  const { ctl, state } = useHover({ delay: TOOLTIP_DELAY_MS, skip: TOOLTIP_SKIP_MS })
  const pressed = useRef(false)
  const open = forcedOpen === true || state.active !== null
  // The tooltip stays mounted for its 80 ms exit after the pointer leaves; one that opened `instant` (a neighbour had just closed) also leaves at once.
  const [present, setPresent] = useState(open)
  if (open && !present) setPresent(true)
  const leaving = !open && present
  if (disabled) return children
  // Labels carry macOS glyphs ("Toggle sidebar (⌘B)"); off macOS they read Ctrl+B (`platform/keys.ts`).
  label = shortcutLabel(label)
  const caps = shortcut && keyCaps(shortcut)
  const vertical = side === 'left' || side === 'right'
  const shown = open || leaving
  const windowWidth = shown ? renderer?.getWindowSize?.()?.width : undefined
  const widthCap = windowWidth ? Math.max(TIP_MIN_WIDTH, Math.min(maxWidth, windowWidth - 16)) : maxWidth
  const layout = tipLayout(label, caps, widthCap)
  const triggerBounds = shown && size === undefined && wrapperRef.current ? renderer?.getElementBounds?.(wrapperRef.current.id) : null
  const triggerSize = size ?? (triggerBounds ? (vertical ? triggerBounds.height : triggerBounds.width) : 28)
  const extent = vertical ? layout.height : layout.width
  const alignOffset = align === 'start' ? 0 : Math.round((triggerSize - extent) / 2)
  return (
    <div ref={wrapperRef} style={{ display: 'flex', position: 'relative', alignItems: 'start', flexShrink: 0, ...rootStyle }}>
      {/* The control itself is the trigger: a wrapper would be occluded by the
          control's own hover fill and lose the pointer at once. */}
      {hoverTrigger(ctl, true, children, pressed)}
      {shown && (
        // `TooltipContent`'s placement, with the surface animated.
        <PopupLayer
          testId="tooltip"
          kind="tooltip"
          still={state.instant || forcedOpen === true}
          leaving={leaving}
          onLeft={() => setPresent(false)}
          side={side}
          sideOffset={sideOffset}
          alignOffset={alignOffset}
          {...(priority !== undefined ? { priority } : {})}
          occlude={false}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            ...(layout.wraps ? { maxWidth: widthCap } : {}),
            paddingLeft: 8,
            paddingRight: 8,
            paddingTop: 4,
            paddingBottom: 4,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: t.border,
            backgroundColor: t.popover,
            boxShadow: surfaceShadow(t),
            pointerEvents: 'none',
          }}
        >
          <Label
            color={t.text}
            size={13}
            lineHeight={TIP_LINE_HEIGHT}
            style={
              layout.wraps
                ? {
                    whiteSpace: 'normal',
                    flexShrink: 1,
                    minWidth: 0,
                    maxWidth: Math.max(1, widthCap - TIP_CHROME_X - layout.kbdWidth),
                  }
                : { whiteSpace: 'nowrap' }
            }
          >
            {label}
          </Label>
          {caps && <Kbd keys={shortcut!} />}
        </PopupLayer>
      )}
    </div>
  )
}

// ---- dialogs ----

/**
 * A centred dialog (`components/kit/dialog.tsx`): `bg-black/60` over the whole
 * window and an opaque `rounded-3xl` popover card with the light border and
 * lift shadow. Escape and a click outside close. The scrim fades in over
 * `--duration-fast` smooth-out and the card grows from 0.96 with a 2 px blur
 * (`dialog.tsx:27,55`), both paint-only; the exit is 150 ms (the card to 0.98).
 * Escape calls `onClose` at once, with no exit: a busy dialog that declines
 * stays fully present, never half-faded. `canClose` is asked before any exit
 * starts, so a pointer dismissal declined while busy never fades either, and
 * an action settling inside the would-be exit cannot close it unseen.
 * `onLeaving` runs when an accepted pointer dismissal starts its exit, so an
 * owner can claim the answer before `onClose`. The X, an outside press and
 * the dialog's own buttons play the exit before calling `onClose`; `instant`
 * skips both transitions, and `useDialogClose()` gives the dialog's own
 * buttons the same exit. A
 * caller that unmounts the dialog itself (an action button's `setOpen(false)`)
 * closes at once. `palette` is the command dialog (`rounded-2xl`, raised by
 * `sm:pb-[15vh]`).
 */
const DialogClose = createContext<((after?: () => void) => void) | null>(null)
/**
 * Close the enclosing `Dialog` the way its X button does: the exit plays, then `after` (default: the dialog's `onClose`) runs. `null` outside a `Dialog`.
 */
export function useDialogClose(): ((after?: () => void) => void) | null {
  return useContext(DialogClose)
}
const DialogLeaving = createContext(false)
/**
 * The enclosing `Dialog` has started its exit: a button, the X, or an outside
 * press answered, and the children stay mounted while it plays. Speech that
 * was still pending on open checks this so it cannot land after the answer.
 */
export function useDialogLeaving(): boolean {
  return useContext(DialogLeaving)
}

export function Dialog({
  onClose,
  canClose,
  onLeaving,
  width = 512,
  children,
  testId,
  variant = 'dialog',
  instant = false,
  pinTop,
  radius,
  dim = 0.6,
  finalFocus,
}: {
  onClose: () => void
  /** Asked at press time, before the exit: false keeps the dialog fully present (busy). */
  canClose?: () => boolean
  /** An accepted pointer dismissal is starting its exit; `onClose` runs after it. */
  onLeaving?: () => void
  width?: number
  children: ReactNode
  testId?: string
  variant?: 'dialog' | 'palette'
  instant?: boolean
  /** Pin the card's top edge this many px from the window top instead of centring it. */
  pinTop?: number
  radius?: number
  /** Backdrop opacity (black). */
  dim?: number
  /** Override restoration, e.g. focus the opener while preserving its list anchor. */
  finalFocus?: () => void
}) {
  const t = useTheme()
  const size = useWindowSize({ intervalMs: 250 })
  const { renderer } = useGpuix()
  const [returnFocus] = useState(() => renderer?.getFocusedElementId?.())
  useEffect(() => noteDialogOpen(), [])
  const focusTarget = useRef(finalFocus)
  focusTarget.current = finalFocus
  useLayoutEffect(() => () => {
    queueMicrotask(() => {
      try {
        if (focusTarget.current) focusTarget.current()
        else if (returnFocus != null) renderer?.focusElement?.(returnFocus)
      } catch { /* Window closed. */ }
    })
  }, [renderer, returnFocus])
  const palette = variant === 'palette'
  // Decided once: a later change must not restart the entrance.
  const [still] = useState(instant)
  const [leaving, setLeaving] = useState(false)
  const closeNow = useRef(onClose)
  closeNow.current = onClose
  const canCloseNow = useRef(canClose)
  canCloseNow.current = canClose
  const leavingNow = useRef(onLeaving)
  leavingNow.current = onLeaving
  const after = useRef<(() => void) | null>(null)
  /** Play the exit, then `after` or `onClose` (the card's `onLeft`). */
  const closeWithExit = useCallback((then?: () => void) => {
    if (canCloseNow.current && !canCloseNow.current()) return
    if (after.current) return
    leavingNow.current?.()
    if (still) return (then ?? closeNow.current)()
    after.current = then ?? (() => closeNow.current())
    setLeaving(true)
  }, [still])
  // The scrim is the content's own fill (black at `dim`), not the anchored surface's `backing`: it fades with the transform at its
  // true alpha, with no layout tween over the window. The card sits on another layer, its left-centre point placed so the card is
  // centred (palette: raised).
  const cardWidth = Math.min(width, size.width - 32)
  const top = palette ? Math.max(16, size.height * 0.04) : 16
  const bottom = palette ? size.height * 0.15 : 16
  return (
    <>
      <PopupLayer
        still={still}
        material="none"
        appear="scrim"
        materialize={{ origin: [0.5, 0.5] }}
        leaving={leaving}
        position={{ x: 0, y: 0 }}
        priority={3}
        onMouseDown={pointerNav}
        style={{ width: size.width, height: size.height, backgroundColor: `rgba(0, 0, 0, ${dim})` }}
      />
      <PopupLayer
        still={still}
        material="popup"
        appear="dialog"
        materialize={{ origin: [0.5, 0.5] }}
        leaving={leaving}
        onLeft={() => {
          // A busy dialog may decline to close. Restore it if the owner keeps it mounted.
          const finish = after.current
          after.current = null
          setLeaving(false)
          finish?.()
        }}
        position={{ x: Math.round((size.width - cardWidth) / 2), y: pinTop !== undefined ? pinTop : Math.round((top + size.height - bottom) / 2) }}
        anchor={pinTop !== undefined ? 'topLeft' : 'leftCenter'}
        priority={4}
        testId={testId}
        tabIndex={0}
        autoFocus
        onMouseDown={pointerNav}
        // A kit popup open inside the dialog (select, combobox, sheet) takes Escape and outside presses first.
        onMouseDownOutside={() => {
          if (!kitOverlayOpen()) closeWithExit()
        }}
        onKeyDown={(e) => {
          if (e.key === 'escape' && !kitOverlayOpen()) { e.preventDefault(); if (!canCloseNow.current || canCloseNow.current()) closeNow.current() }
        }}
        style={{
          display: 'flex',
          flexDirection: 'column',
          width: cardWidth,
          maxHeight: palette ? 420 : size.height - 32,
          borderRadius: radius ?? (palette ? 16 : 24),
          borderWidth: 1,
          borderColor: t.borderLight,
          backgroundColor: t.popover,
          boxShadow: { offsetX: 0, offsetY: 16, blurRadius: 50, spreadRadius: -12, color: t.variant === 'dark' ? 'rgba(0, 0, 0, 0.7)' : 'rgba(0, 0, 0, 0.34)' },
          overflow: 'hidden',
        }}
      >
        <DialogClose.Provider value={closeWithExit}><DialogLeaving.Provider value={leaving}>{children}</DialogLeaving.Provider></DialogClose.Provider>
      </PopupLayer>
    </>
  )
}

/** `DialogHeader` + `DialogTitle` + `DialogDescription`, with the ghost close button. */
export function DialogHeader({ title, description, onClose }: { title: string; description?: string; onClose: () => void }) {
  const t = useTheme()
  // The X plays the dialog's exit when it can (a pointer press); `onClose` runs when the exit ends.
  const exit = useDialogClose()
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 16, paddingRight: 48, paddingTop: 16, paddingBottom: 8, position: 'relative' }}>
      <Label color={t.text} size={18} weight={600} lineHeight={22}>
        {title}
      </Label>
      {description && (
        <Label color={muted(t, 1)} size={14} lineHeight={19}>
          {description}
        </Label>
      )}
      <div
        testId="dialog-close"
        onClick={() => (exit ? exit(onClose) : onClose())}
        style={{
          position: 'absolute',
          top: 8,
          right: 8,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 32,
          height: 32,
          borderRadius: 10,
          cursor: 'pointer',
          hover: { backgroundColor: t.buttonSecondaryHover },
        }}
      >
        <Icon source={N.x} size={16} color={t.iconSecondary} />
      </div>
    </div>
  )
}
