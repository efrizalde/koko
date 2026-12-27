import { Spinner } from '../kit/Spinner.tsx'
import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { sections, type Hidden, type Section } from './detailLayout.ts'
import { Icon } from '../icons.tsx'
import { useControls } from '../kit/controls.ts'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { load, save } from '../shell/persist.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'

export const DetailVisibility = createContext<{ hidden: Hidden; reportEmpty(id: Section, value: boolean): void } | null>(null)

export function EmptyDetail({ id, message }: { id: Section; message?: string }) {
  const layout = useContext(DetailVisibility)
  const report = layout?.reportEmpty
  const forced = layout?.hidden[id] === false
  useLayoutEffect(() => {
    if (forced || !report) return
    report(id, true)
    return () => report(id, false)
  }, [id, forced, report])
  return forced ? <DetailRow label={sections[id]} detail={message} /> : null
}

interface RowProps {
  label: string
  icon?: string
  /** A harness kind whose provider logo takes the icon's place, a step smaller than a glyph: a filled logo reads heavier than an outline icon. */
  mark?: string
  testId?: string
  onClick?: () => void
  onHoverChange?: (hover: boolean) => void
  trailing?: ReactNode
  detail?: string
  disabled?: boolean
  decorative?: boolean
  spinning?: boolean
  /** A ready-made 14 px glyph (a Pal avatar) in place of `mark` and `icon`. */
  lead?: ReactNode
  tooltip?: string
  /** A small mark on the icon's corner; hovering the icon names it. */
  iconBadge?: { icon: string; label: string; testId?: string }
}

export function DetailRow({ label, icon, mark, lead, testId, onClick, onHoverChange, trailing, detail, disabled, decorative, spinning, tooltip, iconBadge }: RowProps) {
  const t = useTheme()
  const c = useControls()
  const action = !disabled && !decorative ? onClick : undefined
  const row = <div testId={testId} tabIndex={action ? 0 : -1} role={onClick ? 'button' : undefined} aria-label={onClick ? label : undefined} aria-disabled={disabled || undefined}
    onMouseEnter={onHoverChange && (() => onHoverChange(true))} onMouseLeave={onHoverChange && (() => onHoverChange(false))}
    onClick={action} onKeyDown={action ? e => { if (e.key === 'enter' || e.key === 'space') action() } : undefined}
    style={{ display: 'flex', flexDirection: 'column', minWidth: 0, width: '100%', flexShrink: 0, borderRadius: 6, pointerEvents: decorative && !iconBadge ? 'none' : undefined,
      ...((action || decorative) && { cursor: 'pointer', hover: { backgroundColor: c.ghost.hover }, active: { backgroundColor: c.ghost.press }, focusVisible: { outlineWidth: 2, outlineColor: c.focus } }) }}>
    <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, minHeight: 28, gap: 8, paddingLeft: 8, paddingRight: 6 }}>
      {spinning ? <Spinner size={14} /> : lead ? <div style={{ display: 'flex', flexShrink: 0 }}>{lead}</div> : mark ? <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, flexShrink: 0 }}><ProviderMark kind={mark} size={12} /></div> : icon && (iconBadge
        ? <Tip side="left" size={22} label={iconBadge.label}><div testId={iconBadge.testId} style={{ position: 'relative', display: 'flex', flexShrink: 0, width: 14, height: 14 }}>
            <Icon source={icon} size={14} color={disabled ? c.disabled.fg : t.textSecondary} />
            <div style={{ position: 'absolute', right: -5, bottom: -5, display: 'flex', alignItems: 'center', justifyContent: 'center', width: 11, height: 11, borderRadius: 6, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.popover }}>
              <Icon source={iconBadge.icon} size={8} color={t.textSecondary} />
            </div>
          </div></Tip>
        : <Icon source={icon} size={14} color={disabled ? c.disabled.fg : t.textSecondary} />)}
      <Label color={disabled ? c.disabled.fg : t.text} size={13} lineHeight={18} truncate style={{ flexGrow: 1, minWidth: 0 }}>{label}</Label>
      {trailing && <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>{trailing}</div>}
    </div>
    {detail && <Label color={t.textSecondary} size={12} lineHeight={16} style={{ paddingLeft: icon || mark ? 30 : 8, paddingRight: 6, paddingBottom: 4 }}>{detail}</Label>}
  </div>
  return tooltip ? <Tip side="left" size={28} label={tooltip}>{row}</Tip> : row
}

export function DetailSection({ id, scope, title, summary, actions, defaultOpen = true, children }: {
  id: string; scope: string; title: string; summary?: string; actions?: ReactNode; defaultOpen?: boolean; children: ReactNode
}) {
  const t = useTheme()
  const c = useControls()
  const key = `koko.env.${id}.${scope}`
  const [open, setOpen] = useState(() => load(key, load(`koko.env.${id}`, defaultOpen)))
  const toggle = () => { setOpen(!open); save(key, !open) }
  return <div style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, borderTopWidth: 1, borderColor: t.borderLight, marginTop: 3, paddingTop: 3 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
      <div testId={`environment-${id}-toggle`} role="button" tabIndex={0} aria-expanded={open} aria-label={title} onClick={toggle}
        onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') toggle() }}
        style={{ display: 'flex', alignItems: 'center', minWidth: 0, flexGrow: 1, height: 26, gap: 6, paddingLeft: 6, paddingRight: 6, borderRadius: 6, cursor: 'pointer', hover: { backgroundColor: c.ghost.hover }, focusVisible: { outlineWidth: 2, outlineColor: c.focus } }}>
        <Icon source={open ? N.chevronDown : N.chevronRight} size={12} color={t.textSecondary} />
        <Label color={t.text} weight={600} size={12} lineHeight={16} truncate style={{ flexGrow: 1 }}>{title}</Label>
        {summary && <Label color={t.textSecondary} size={12} truncate style={{ maxWidth: '55%' }}>{summary}</Label>}
      </div>
      {actions}
    </div>
    {open && children}
  </div>
}
