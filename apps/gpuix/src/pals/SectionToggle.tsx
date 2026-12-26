// The clickable title of the sidebar's Pals and Groups sections. What the reader folds stays folded across restarts.
import { focusVisibleOutline } from '../kit/focusOutline.ts'
import { Chevron } from '../motion/Chevron.tsx'
import { muted } from '../nav/overlay.tsx'
import { setNav, useNav } from '../nav/store.ts'
import { Label, useTheme } from '../ui.tsx'

export type PalSection = 'pals' | 'groups'

export function usePalSectionOpen(section: PalSection): boolean {
  return useNav((s) => !s.palSectionsCollapsed[section])
}

export function SectionToggle({ section, label, color, size }: { section: PalSection; label: string; color: string; size?: number }) {
  const t = useTheme()
  const open = usePalSectionOpen(section)
  const toggle = () => setNav((s) => ({ palSectionsCollapsed: { ...s.palSectionsCollapsed, [section]: open } }))
  return (
    <div
      testId={`${section}-section-toggle`}
      role="button"
      tabIndex={0}
      aria-expanded={open}
      aria-label={`${open ? 'Collapse' : 'Expand'} ${label}`}
      onClick={toggle}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggle() }}
      style={{ display: 'flex', alignItems: 'center', gap: 4, height: 22, borderRadius: 6, cursor: 'pointer', focusVisible: focusVisibleOutline(t.v('--color-border-focus'), false) }}
    >
      <Label color={color} size={size} style={{ pointerEvents: 'none' }}>{label}</Label>
      <Chevron open={open} size={12} color={muted(t, 0.48)} />
    </div>
  )
}
