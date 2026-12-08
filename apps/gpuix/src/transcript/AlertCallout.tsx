// A GitHub-style alert (`> [!WARNING]`) as a labeled callout: an icon, the
// kind's text label (never color alone), and the body as Markdown. The body
// renders through the caller's Markdown element so links behave as they do
// in the surrounding prose.
import type { ReactNode } from 'react'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Label, useTheme } from '../ui.tsx'
import { ALERT_LABELS, type AlertKind } from './mdDialects.ts'

const ALERT_ICONS: Record<AlertKind, string> = {
  note: N.info,
  tip: N.info,
  important: N.alert,
  warning: N.alert,
  caution: N.alert,
}

export function AlertCallout({ kind, children }: { kind: AlertKind; children: ReactNode }) {
  const t = useTheme()
  const label = ALERT_LABELS[kind]
  const color = kind === 'caution' ? t.red : kind === 'warning' ? '#d29922' : kind === 'tip' ? t.green : kind === 'important' ? '#8957e5' : '#2f81f7'
  return (
    <div testId={`md-alert-${kind}`} role="note" aria-label={label} style={{ display: 'flex', flexDirection: 'column', gap: 4, borderLeftWidth: 3, borderColor: color, paddingLeft: 12, paddingTop: 2, paddingBottom: 2, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Icon source={ALERT_ICONS[kind]} size={15} color={color} />
        <Label color={color} size={13} lineHeight={18} weight={600}>{label}</Label>
      </div>
      {children}
    </div>
  )
}
