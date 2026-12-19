// A labelled form field for the Pal dialogs: the label, then what is wrong (beside it, in red) or a live counter, then the control.
import type { ReactNode } from 'react'
import { muted } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'

export function PalField({ label, problem, counter, over = false, hint, children, testId }: {
  label: string
  /** What keeps the field from saving ("Add a name"). */
  problem?: string | null
  /** "1,204 / 12,000". */
  counter?: string
  /** The counter is past its limit. */
  over?: boolean
  hint?: string
  children: ReactNode
  testId?: string
}) {
  const t = useTheme()
  return (
    <div testId={testId} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 18 }}>
        <Label color={t.text} size={13} lineHeight={18} weight={500}>{label}</Label>
        <div style={{ flexGrow: 1 }} />
        {problem && <div testId={testId ? `${testId}-problem` : undefined} style={{ display: 'flex', minWidth: 0, flexShrink: 1 }}><Label color={t.red} size={12} lineHeight={16} truncate>{problem}</Label></div>}
        {counter && !problem && (
          <Label color={over ? t.red : muted(t, 0.6)} size={12} lineHeight={16} style={{ fontVariantNumeric: 'tabular-nums' } as never}>{counter}</Label>
        )}
      </div>
      {children}
      {hint && <Label color={muted(t, 0.7)} size={12} lineHeight={17}>{hint}</Label>}
    </div>
  )
}
