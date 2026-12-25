// Shared bottom navigation bar for Steps 1–4: Back on left, concise live summary centered,
// Skip to workspace + primary CTA on right.
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../icons.tsx'
import { SCALE } from '../motion/kit.tsx'
import { pressTransform } from '../motion/press.ts'
import { N } from '../nav/glyphs.ts'
import { Label, useTheme } from '../ui.tsx'
import { finishFlow } from './flow.ts'

export const STEP_FOOTER_H = 70

export function StepFooter({
  backLabel,
  onBack,
  summary,
  primaryLabel,
  primaryTestId,
  primaryDisabled = false,
  showSkip = true,
  onPrimary,
}: {
  backLabel: string
  onBack: () => void
  summary?: string
  primaryLabel: string
  primaryTestId: string
  primaryDisabled?: boolean
  showSkip?: boolean
  onPrimary: () => void
}) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const barBg = dark ? '#0F0F11' : '#EAE9E3'
  const ctaBg = primaryDisabled ? t.buttonSecondary : (dark ? KOKO_COLORS.lime : KOKO_COLORS.carbon)
  const ctaFg = primaryDisabled ? t.textTertiary : (dark ? '#141414' : '#FFFFFF')

  return (
    <div
      style={{
        height: STEP_FOOTER_H,
        flexShrink: 0,
        backgroundColor: barBg,
        borderTopWidth: 1,
        borderColor: t.borderLight,
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        paddingLeft: 28,
        paddingRight: 28,
        gap: 16,
      }}
    >
      <Button testId="onboarding-back" variant="ghost" size="lg" icon={N.arrowLeft} onClick={onBack}>
        {backLabel}
      </Button>

      <div style={{ flexGrow: 1, minWidth: 0, display: 'flex', justifyContent: 'center' }}>
        {summary && (
          <Label color={t.textTertiary} size={12} lineHeight={16} truncate style={{ textAlign: 'center' }}>
            {summary}
          </Label>
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 0 }}>
        {showSkip && (
          <Button testId="onboarding-skip" variant="ghost" size="lg" onClick={() => finishFlow('later', null)}>
            Skip to workspace
          </Button>
        )}

        <div
          testId={primaryTestId}
          role="button"
          tabIndex={primaryDisabled ? -1 : 0}
          aria-disabled={primaryDisabled || undefined}
          onClick={() => { if (!primaryDisabled) onPrimary() }}
          onKeyDown={(e) => { if (!primaryDisabled && (e.key === 'enter' || e.key === 'space')) onPrimary() }}
          paintTransform={pressTransform(!primaryDisabled, SCALE.press)}
          style={{
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            height: 40,
            paddingLeft: 20,
            paddingRight: 16,
            borderRadius: 10,
            backgroundColor: ctaBg,
            cursor: primaryDisabled ? 'default' : 'pointer',
            flexShrink: 0,
            focusVisible: { outlineWidth: 2, outlineColor: t.accentBlue, outlineOffset: 2 },
          }}
        >
          <Label color={ctaFg} size={13.5} lineHeight={20} weight={600} style={{ whiteSpace: 'nowrap', pointerEvents: 'none' }}>
            {primaryLabel}
          </Label>
          <Icon source={N.arrowRight} size={14} color={ctaFg} style={{ pointerEvents: 'none' }} />
        </div>
      </div>
    </div>
  )
}
