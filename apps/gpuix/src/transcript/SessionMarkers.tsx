// The two quiet lines between turns from issue #297: "New session" after `/clear` (the hairline row the context refresh
// uses, label between the lines) and "Opus 5.5 · High" when the model or effort changed before the next turn. Both come from
// the shared projection (`session_cleared`, `settings_changed`); they arrive like the refresh row and never move after.
import { memo, useMemo } from 'react'
import { modelDisplayName } from '../../../../packages/koko-client/src/coordinatorSettings.ts'
import { settingsChangeText } from '../../../../packages/koko-client/src/transcript.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import { formatEffort } from '@/lib/format'
import { useComposer } from '../composer/store.ts'
import { enterTransform, lineEnterTransform } from '../motion/kit.tsx'
import { Label, modelLabel, ProviderMark, useTheme } from '../ui.tsx'
import { muted } from './kit.tsx'
import { useFresh } from './motion.tsx'

const LABEL = { size: 12, lineHeight: 16 }

export const SessionClearedRow = memo(function SessionClearedRow({ block }: { block: Extract<Block, { kind: 'session_cleared' }> }) {
  const t = useTheme()
  const fresh = useFresh(block.at)
  const arrival = useMemo(() => fresh ? { left: lineEnterTransform([1, 0.5]), label: enterTransform('label'), right: lineEnterTransform([0, 0.5]) } : null, [fresh])
  return (
    <div testId="session-cleared" role="separator" aria-label="New session" style={{ display: 'flex', alignItems: 'center', gap: 12, paddingTop: 11, paddingBottom: 11 }}>
      <div paintTransform={arrival?.left} style={{ height: 1, flexGrow: 1, backgroundColor: t.border }} />
      <div paintTransform={arrival?.label} style={{ paddingLeft: 8, paddingRight: 8, flexShrink: 0 }}>
        <Label color={muted(t)} size={LABEL.size} lineHeight={LABEL.lineHeight}>New session</Label>
      </div>
      <div paintTransform={arrival?.right} style={{ height: 1, flexGrow: 1, backgroundColor: t.border }} />
    </div>
  )
})

export const SettingsChangedRow = memo(function SettingsChangedRow({ block }: { block: Extract<Block, { kind: 'settings_changed' }> }) {
  const t = useTheme()
  const fresh = useFresh(block.at)
  const arrival = useMemo(() => fresh ? enterTransform('label') : undefined, [fresh])
  const providers = useComposer((d) => d.providers)
  const kind = block.change.provider.kind
  const text = settingsChangeText(block.change, (model) => {
    const named = modelDisplayName(providers, kind, model)
    return named === model ? modelLabel(model) : named
  }, formatEffort)
  return (
    <div testId="settings-changed" paintTransform={arrival} style={{ display: 'flex', alignItems: 'center', gap: 6, paddingTop: 4, paddingBottom: 4, minWidth: 0 }}>
      <ProviderMark kind={kind} size={11} />
      <Label color={muted(t)} size={LABEL.size} lineHeight={LABEL.lineHeight} truncate style={{ flexShrink: 1, minWidth: 0 }}>{text}</Label>
    </div>
  )
})
