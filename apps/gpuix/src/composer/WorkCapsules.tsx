// The work capsule row above the composer (#292, second slice). In normal
// flow over the request stack, so it pushes the transcript up instead of
// covering its last row, and it never floats over the editor. Which capsules
// exist is `workCapsules.ts`; this file only draws them. No entrance motion:
// the row is state, not an event, so reduced motion needs no special case.
import { Icon } from '../icons.tsx'
import { useControls } from '../kit/controls.ts'
import { N } from '../nav/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'
import { T } from '../transcript/glyphs.ts'
import { Label, useTheme } from '../ui.tsx'
import type { WorkCapsule } from './workCapsules.ts'

const ICONS = { goal: N.goal, plan: T.listChecks } as const

export function WorkCapsules({ capsules, onOpen }: {
  capsules: readonly WorkCapsule[]
  onOpen: (kind: WorkCapsule['kind']) => void
}) {
  const t = useTheme()
  const c = useControls()
  if (!capsules.length) return null
  return (
    <div testId="work-capsules" style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, marginBottom: 6 }}>
      {capsules.map(capsule => (
        <Tip key={capsule.kind} label={capsule.spoken} side="top">
          <div
            testId={`work-capsule-${capsule.kind}`}
            role="button"
            tabIndex={0}
            aria-label={capsule.spoken}
            onClick={() => onOpen(capsule.kind)}
            onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); onOpen(capsule.kind) } }}
            style={{
              display: 'flex', alignItems: 'center', gap: 6, height: 26, minWidth: 0,
              maxWidth: capsule.kind === 'goal' ? 320 : undefined,
              paddingLeft: 9, paddingRight: 10, borderRadius: 13,
              borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.popover,
              hover: { backgroundColor: t.hover }, cursor: 'pointer',
              focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 },
            }}
          >
            <Icon source={ICONS[capsule.kind]} size={13} color={capsule.muted ? t.textTertiary : t.textSecondary} />
            <Label color={capsule.muted ? t.textTertiary : t.textSecondary} size={12} lineHeight={16} truncate>{capsule.label}</Label>
          </div>
        </Tip>
      ))}
    </div>
  )
}
