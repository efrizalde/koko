// The interaction-mode chip (#111): Default / Plan / Debug, orthogonal to the
// permission chip beside it. Compact at rest like the other composer chips:
// Default is icon-only (today's behavior needs no label), while Plan and
// Debug name themselves in the chip so a steered turn is never a surprise.
// The menu carries the one-line promise of each mode, including that Plan
// refuses approval-gated mutations rather than only asking nicely.
import { Icon } from '../icons.tsx'
import { Label, useTheme } from '../ui.tsx'
import type { InteractionMode } from '../../../../packages/koko-client/src/types.ts'
import { G } from './glyphs.ts'
import { CheckMark, PickerItem, PickerMenu } from './Menu.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { useFooterFit } from './footerWidth.tsx'
import { usePaneCompact } from '../state.ts'
import { A } from '../motion/actionGlyphs.ts'

interface ModeInfo {
  mode: InteractionMode
  label: string
  description: string
  icon: string
}

export const INTERACTION_MODES: ModeInfo[] = [
  { mode: 'default', label: 'Default', description: 'Work as usual, within the permission mode', icon: G.message },
  { mode: 'plan', label: 'Plan', description: 'Inspect and propose a plan; edits and mutating commands are refused', icon: A.planMode },
  { mode: 'debug', label: 'Debug', description: 'Reproduce first, fix the smallest root cause, verify the original symptom', icon: A.debugMode },
]

export function InteractionPicker({
  mode,
  locked,
  onChange,
}: {
  mode: InteractionMode
  locked?: boolean
  onChange: (mode: InteractionMode) => void
}) {
  const t = useTheme()
  const info = INTERACTION_MODES.find((m) => m.mode === mode) ?? INTERACTION_MODES[0]
  // A steered mode names itself; Default stays an icon so the resting
  // composer does not grow a second always-on label.
  const showLabel = mode !== 'default' && useFooterFit().labels && !usePaneCompact()
  const accent = mode === 'default' ? undefined : t.link

  return (
    <PickerMenu
      testId="interaction-picker"
      label="Interaction mode"
      side="top"
      align="start"
      width={416}
      padding={6}
      gap={4}
      disabled={locked}
      trigger={(open) => (
        <PickerChip
          bare
          truncate
          motion="interactionPicker"
          open={open}
          chevron={showLabel}
          label={info.label}
          lead={<Icon source={info.icon} size={16} color={accent ?? t.iconSecondary} />}
        >
          {showLabel ? <Label color={accent ?? t.text} size={13} lineHeight={18} weight={500} truncate>{info.label}</Label> : null}
        </PickerChip>
      )}
    >
      {INTERACTION_MODES.map((m) => {
        const checked = m.mode === mode
        return (
          <PickerItem
            key={m.mode}
            id={m.mode}
            testId={`interaction-${m.mode}`}
            onSelect={() => {
              if (!checked) onChange(m.mode)
            }}
            style={{ minHeight: 44, paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, minWidth: 0 }}>
              <Icon source={m.icon} size={18} color={checked && m.mode !== 'default' ? t.link : t.text} />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flexShrink: 1 }}>
                <Label color={t.text} weight={500} lineHeight={17.5}>
                  {m.label}
                </Label>
                <Label color={t.textSecondary} size={12} lineHeight={16.5}>
                  {m.description}
                </Label>
              </div>
            </div>
            <CheckMark color={t.text} visible={checked} />
          </PickerItem>
        )
      })}
    </PickerMenu>
  )
}
