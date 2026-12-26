// The one button (ADE-55, Direction C "Tinted state"; `kit/controls.ts` holds the tokens). It replaces the five Buttons the app
// grew (transcript, settings, usage, `KitButton`, `EnvButton`) and the one-off pills.
//
// Variants: `primary` is the one commit action of a surface (accent tint, 600 label), `secondary` the real alternative (ink
// fill), `ghost` the lowest weight (no fill until hover), `destructive` a confirm that removes something. `danger` turns a
// secondary or ghost label red (the macOS "Don't Save" placement). One primary per surface (spec §1.4).
//
// States are native where they can be: `hover`, `active` (pressed) and `focusVisible` (a 2 px accent ring, keyboard focus only; the primary's ring sits 2 px out so it cannot merge into its accent tint, `kit/focusOutline.ts`)
// paint with no React state. The ghost label also lights on hover, which a native hover cannot do to a child, so a ghost tracks
// the pointer itself. A disabled button drops to the disabled fill and label, loses its shadow and never reacts: it no longer
// looks like the primary. `busy` keeps the label, leads it with a 12 px spinner and is disabled.
import type { PublicInstance, StyleDesc } from '@gpuix/react'
import { useState, type ReactNode, type Ref } from 'react'
import { Icon, ICONS, type IconName } from '../icons.tsx'
import { SCALE, SwapOnChange } from '../motion/kit.tsx'
import { useIconMotion, type IconMotion } from '../motion/iconMotion.ts'
import { pressTransform } from '../motion/press.ts'
import { N } from '../nav/glyphs.ts'
import { shortcutLabel } from '../platform/keys.ts'
import { Label, useTheme } from '../ui.tsx'
import { CONTROL, useControls, type ControlSize } from './controls.ts'
import { focusVisibleOutline } from './focusOutline.ts'
import { Spinner } from './Spinner.tsx'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'destructive'

/** A glyph by kit name or raw SVG `source`. */
export const glyphSource = (icon: string) => (icon in ICONS ? ICONS[icon as IconName] : icon)

export interface ButtonProps {
  children?: ReactNode
  variant?: ButtonVariant
  /** Red label on a secondary or ghost button. */
  danger?: boolean
  /** Accent label and glyph on a ghost button (the theme's link blue), for an inline action inside a notice. */
  accent?: boolean
  size?: ControlSize
  /** Leading glyph (a kit icon name or an SVG source). */
  icon?: string
  /** Trailing glyph. */
  iconAfter?: string
  /** Bespoke glyph micro-motion on hover/focus (`motion/iconMotion.ts`); rest is still. */
  motion?: IconMotion | false
  /** A menu trigger: a trailing 12 px chevron (`open` turns it, as `PickerChip` does not need to). */
  chevron?: boolean
  /** A shortcut hint after the label, in the label's colour at 55% (`⌘↵`; `Ctrl+Enter` off macOS). The primary owns ⌘↵. */
  kbd?: string
  busy?: boolean
  /** The busy spinner is visual only when the surface announcer carries the busy line. */
  busySpinnerDecorative?: boolean
  disabled?: boolean
  onClick?: () => void
  /** Called on Enter/Space before `onClick` (keyboard-navigation flags such as `keyboardAnswer`). */
  onKeyboard?: () => void
  /** Focus reporters (a row that keeps its actions showing while one is focused). */
  onFocus?: () => void
  onBlur?: () => void
  /** Accessible name; defaults to a string child. */
  label?: string
  /** A label that reports state ("Send" → "Sending…"): the old text leaves while the new one rises in. */
  swap?: boolean
  /** After the label, before the chevron (a rotating `Chevron`). */
  trailing?: ReactNode
  /** Full width; a full-width button never squashes. */
  block?: boolean
  testId?: string
  style?: StyleDesc
  /** Takes focus when it mounts (a confirmation's Cancel, so Enter cannot confirm by accident). */
  autoFocus?: boolean
  /** The button's element, for returning focus to it after a surface it opened closes. */
  ref?: Ref<PublicInstance>
}

export function Button({ children, variant = 'secondary', danger = false, accent = false, size = 'md', icon, iconAfter, motion, chevron = false, kbd, busy = false, busySpinnerDecorative = false, disabled = false, onClick, onKeyboard, onFocus, onBlur, label, swap = false, trailing, block = false, testId, style, autoFocus, ref }: ButtonProps) {
  const t = useTheme()
  const iconMotionTransform = useIconMotion()
  const c = useControls()
  const g = CONTROL[size]
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const off = disabled || busy
  const filled = variant !== 'ghost'
  const v = variant === 'primary' ? c.primary : variant === 'destructive' ? c.destructive : variant === 'secondary' ? c.secondary : null
  const fg = off ? c.disabled.fg
    : variant === 'primary' ? c.primary.fg
    : variant === 'destructive' ? c.destructive.fg
    : danger ? c.danger
    : accent && variant === 'ghost' ? t.link
    : variant === 'ghost' ? (hover ? t.text : c.ghost.fg)
    : c.secondary.fg
  const rest = off ? (filled ? c.disabled.bg : 'rgba(0, 0, 0, 0)') : v ? v.bg : 'rgba(0, 0, 0, 0)'
  const run = () => { if (!off) onClick?.() }
  const hasIcon = !!icon || busy
  const hasAfter = !!iconAfter || chevron || !!trailing
  const iconSet = variant === 'primary' || variant === 'destructive' ? 'current' : undefined
  const weight = variant === 'primary' || variant === 'destructive' ? 600 : 500
  const labelNode = typeof children === 'string' || typeof children === 'number'
    ? swap && typeof children === 'string'
      ? <SwapOnChange active={children}><Label color={fg} size={g.font} lineHeight={g.line} weight={weight} style={{ whiteSpace: 'nowrap' }}>{children}</Label></SwapOnChange>
      : <Label color={fg} size={g.font} lineHeight={g.line} weight={weight} style={{ whiteSpace: 'nowrap', pointerEvents: 'none' }}>{children}</Label>
    : children
  const only = children == null && !kbd
  return (
    <div
      ref={ref as never}
      testId={testId}
      role="button"
      tabIndex={off || !onClick ? -1 : 0}
      autoFocus={autoFocus && !off && !!onClick ? true : undefined}
      aria-label={label ?? (typeof children === 'string' ? children : undefined)}
      aria-disabled={off || undefined}
      onClick={onClick ? run : undefined}
      onKeyDown={onClick ? (e) => { if (e.key === 'enter' || e.key === 'space') { onKeyboard?.(); run() } } : undefined}
      onFocus={() => { setFocused(true); onFocus?.() }}
      onBlur={() => { setFocused(false); onBlur?.() }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      paintTransform={pressTransform(!off && !!onClick && !block, SCALE.press)}
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: g.gap, flexShrink: 0,
        height: g.height, minWidth: only ? g.height : 0, ...(block ? { width: '100%' } : {}),
        paddingLeft: only ? 0 : hasIcon ? g.iconPad : g.padX, paddingRight: only ? 0 : hasAfter ? g.padX - 3 : g.padX,
        borderRadius: g.radius, backgroundColor: rest, cursor: off ? 'default' : 'pointer',
        ...(off ? {} : {
          hover: { backgroundColor: variant === 'ghost' ? c.ghost.hover : v!.hover },
          active: { backgroundColor: variant === 'ghost' ? c.ghost.press : v!.press },
          focusVisible: focusVisibleOutline(c.focus, variant === 'primary'),
        }),
        ...style,
      }}
    >
      {busy ? <Spinner size={12} decorative={busySpinnerDecorative} /> : icon ? <Icon set={iconSet} source={glyphSource(icon)} size={g.glyph} color={fg} paintTransform={iconMotionTransform?.(motion, !off && (hover || focused), label ?? (typeof children === 'string' ? children : undefined))} style={{ pointerEvents: 'none' }} /> : null}
      {labelNode}
      {kbd && <Label color={fg} size={g.font - 1} lineHeight={g.line} weight={500} style={{ opacity: 0.55, marginLeft: 2, pointerEvents: 'none' }}>{shortcutLabel(kbd)}</Label>}
      {trailing}
      {iconAfter && <Icon set={iconSet} source={glyphSource(iconAfter)} size={13} color={fg} paintTransform={iconMotionTransform?.(motion, !off && (hover || focused), label ?? (typeof children === 'string' ? children : undefined))} style={{ opacity: 0.7, pointerEvents: 'none' }} />}
      {chevron && <Icon set={iconSet} source={N.chevronDown} size={12} color={fg} style={{ opacity: 0.7, pointerEvents: 'none' }} />}
    </div>
  )
}
