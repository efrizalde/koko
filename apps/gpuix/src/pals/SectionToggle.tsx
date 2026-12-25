// The clickable title of the sidebar's Pals and Groups sections. What the reader folds stays folded across restarts.
// A folded section keeps its hidden state on this same control, so waiting or unread work never disappears with the fold.
import { useState, type ReactNode } from 'react'
import { focusVisibleOutline } from '../kit/focusOutline.ts'
import { Chevron } from '../motion/Chevron.tsx'
import { muted } from '../nav/overlay.tsx'
import { setNav, useNav } from '../nav/store.ts'
import { pressRow } from '../shell/motion.ts'
import { Label, useTheme } from '../ui.tsx'

export type PalSection = 'pals' | 'groups'

export function usePalSectionOpen(section: PalSection): boolean {
  return useNav((s) => !s.palSectionsCollapsed[section])
}

/**
 * One control for the fold: the title, its chevron, and, while folded, a passive summary of what the fold hides.
 * `summaryLabel` names that hidden state for assistive tech, since the summary glyphs alone would be icon only.
 * The hit area is the full 28px header height and extends 6px left of the title without moving the title itself,
 * so both section titles stay aligned with the rows under them.
 */
export function SectionToggle({ section, label, color, size, summary, summaryLabel }: {
  section: PalSection
  label: string
  color: string
  size?: number
  summary?: ReactNode
  summaryLabel?: string
}) {
  const t = useTheme()
  const open = usePalSectionOpen(section)
  const [hover, setHover] = useState(false)
  const toggle = () => setNav((s) => ({ palSectionsCollapsed: { ...s.palSectionsCollapsed, [section]: open } }))
  const hoverFill = t.v('--sidebar-accent')
  return (
    <div
      testId={`${section}-section-toggle`}
      role="button"
      tabIndex={0}
      aria-expanded={open}
      aria-label={!open && summaryLabel ? `Expand ${label}, ${summaryLabel}` : `${open ? 'Collapse' : 'Expand'} ${label}`}
      onClick={toggle}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggle() }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 4, height: 28,
        marginLeft: -6, paddingLeft: 6, paddingRight: 6,
        borderRadius: 8, cursor: 'pointer',
        hover: { backgroundColor: hoverFill },
        ...pressRow(t, hoverFill),
        focusVisible: focusVisibleOutline(t.v('--color-border-focus'), false),
      }}
    >
      <Label color={color} size={size} style={{ pointerEvents: 'none' }}>{label}</Label>
      <Chevron open={open} size={12} color={hover ? t.text : muted(t, 0.65)} />
      {!open && summary ? summary : null}
    </div>
  )
}
